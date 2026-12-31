import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { BottleneckLimiterSnapshot, collectBottleneckRedisSnapshots } from "../_shared/BottleneckRedisMetrics.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
// Import for side effect: this function makes Sentry calls but does not import HandlerUtils, so
// without this Sentry.init never ran and every capture was a silent no-op.
import { serveWithSentryFlush } from "../_shared/SentryInit.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { coderConfig, getOwnKey } from "../_shared/CoderWrapper.ts";

/**
 * SCOPE: this handler serves only metrics that are cheap AND either per-pod or
 * freshness-sensitive. Global database state does NOT belong here.
 *
 * Prometheus scrapes every pod endpoint behind the functions Service, and prod pins the functions
 * HPA at 32 replicas, so a 30s ServiceMonitor interval means ~1.07 scrapes/sec of this handler.
 * Anything global gets queried 32× and emitted as 32 identical copies of the same series. Over a
 * 42-day pg_stat_statements window that made this function 77.7% of ALL production database
 * execution time:
 *
 *   database_ram_metrics()  3,036,749 calls  360.6 ms mean  77.7% of DB exec time
 *   vacuum_health_check()   3,036,995 calls   32.8 ms mean   7.1%
 *
 * database_ram_metrics() was that expensive because it scans pg_buffercache — 524,288 buffer
 * descriptors at shared_buffers = 4GB, per call, per pod.
 *
 * Both now live in the postgres_exporter's queries.yaml
 * (charts/pawtograder/templates/monitoring.yaml), which is scraped once, from one pod. The vacuum,
 * buffer-cache and dead-tuple metrics kept their exact names and labels. Connections and table
 * sizes did NOT: pawtograder_db_connections{state} is gone, and table sizes are now
 * pawtograder_table_sizes_total_bytes{relation} with a schema-qualified value. See
 * supabase/migrations/20260827120000_drop_database_ram_metrics.sql for the full mapping.
 *
 * What stays here, and why: the queue sizes and circuit breaker states below are ~0.3% of DB exec
 * time combined and drive paging alerts where scrape-interval freshness matters, and the
 * Bottleneck/Upstash snapshots read Redis rather than Postgres. Moving them is a possible follow-up,
 * not a cost problem.
 *
 * WHAT IS NOT HERE, AND MUST NOT BE ADDED HERE: the edge tier's own
 * pawtograder_edge_* series (per-function request counts and durations,
 * user-worker and eszip-cache gauges). Those are produced by the demuxer,
 * charts/pawtograder/images/edge-functions/main.ts, which APPENDS its exposition
 * to this handler's 200 response before it leaves the pod. That is not a
 * stylistic split. This file runs in a USER WORKER: it cannot see the demuxer's
 * request loop, it cannot see the eszip cache, and EdgeRuntime.getRuntimeMetrics()
 * is installed only on the main worker, so it cannot read worker counts or the
 * main isolate's heap either. Anything reimplemented here would be a per-isolate
 * fiction, not a per-pod measurement.
 *
 * The append happens only on a 200, which is what makes authenticateRequest()
 * below the single credential check for the whole endpoint. It also means the
 * 500 this handler returns when its first RPC fails stays a 500 — see
 * charts/pawtograder/templates/prometheus-rules.yaml, where
 * PawtograderPostgresUnavailable exists BECAUSE of that behaviour. Do not soften
 * it into a partial 200.
 */

/** Best-effort cap for untyped RPCs so a slow DB cannot stall the scrape. */
const RPC_TIMEOUT_MS = 3000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms: ${label}`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/**
 * Shape returned by `get_discord_circuit_breaker_statuses` (not yet on generated `Database` types).
 *
 * Exported as its own metric rather than folded into pawtograder_circuit_breaker_open: that gauge is
 * the GitHub breaker's, the existing alert rules match on its label set, and the two breakers have
 * completely different remediations — a GitHub App installation versus a Discord server admin.
 */
type DiscordCircuitRow = { scope: string; key: string; is_open: boolean; state: string; trip_count: number };

/** One row of metrics_office_hours_queue_health(): office hours queue health for one class. */
type OfficeHoursQueueHealthRow = {
  class_id: number;
  queues_active: number;
  queues_red: number;
  queues_unstaffed: number;
  requests_waiting: number;
  oldest_wait_minutes: number;
};

type RpcRowResult<T> = { data: T | null; error: { message: string } | null };

/** Call RPCs not yet present on generated `Database` / unwrap thenable builders for `withTimeout`. */
function rpcUntyped<T>(client: ReturnType<typeof createClient<Database>>, fnName: string): Promise<RpcRowResult<T>> {
  const sb = client as unknown as { rpc: (name: string) => Promise<RpcRowResult<T>> };
  return sb.rpc(fnName);
}

async function generatePrometheusMetrics(): Promise<Response> {
  const scope = Sentry.getCurrentScope();
  scope?.setTag("function", "metrics");

  try {
    // Create admin client for accessing all data
    const supabase = createClient<Database>(
      Deno.env.get("SUPABASE_URL") || "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
      { auth: REQUEST_SCOPED_AUTH_OPTIONS }
    );

    // Query queue sizes and circuit breaker statuses using RPC functions
    const { data: queueSizes, error: queueError } = await supabase.rpc("get_async_queue_sizes");
    const { data: circuitBreakers, error: circuitBreakerError } = await supabase.rpc("get_circuit_breaker_statuses");

    if (queueError) {
      console.error("Error fetching queue sizes:", queueError);
      throw queueError;
    }

    if (circuitBreakerError) {
      console.error("Error fetching circuit breaker statuses:", circuitBreakerError);
      throw circuitBreakerError;
    }

    // The Discord breaker is read separately and non-fatally. A scrape must keep reporting queue
    // depth and the GitHub breakers even if this RPC is missing — which it is on any deployment that
    // has not yet applied the Discord breaker migration.
    let discordCircuitBreakers: DiscordCircuitRow[] | null = null;
    try {
      // Bounded: this handler answers a Prometheus scrape, so an RPC that hangs does not just lose
      // one gauge -- it stalls the whole response until the scrape times out and every metric in it
      // is lost.
      const d = await withTimeout(
        rpcUntyped<DiscordCircuitRow[]>(supabase, "get_discord_circuit_breaker_statuses"),
        RPC_TIMEOUT_MS,
        "get_discord_circuit_breaker_statuses"
      );
      if (d.error) {
        console.error("Error fetching Discord circuit breaker statuses:", d.error);
      } else {
        discordCircuitBreakers = d.data;
      }
    } catch (e) {
      console.error("Error fetching Discord circuit breaker statuses:", e);
    }

    // Office hours queue health, read the same way as the Discord breaker above and for the same
    // reason: a deployment that has not applied 20261120130100 has no such function, and losing one
    // gauge must not cost the scrape every other metric in it.
    let officeHoursQueueHealth: OfficeHoursQueueHealthRow[] = [];
    try {
      const oh = await withTimeout(
        rpcUntyped<OfficeHoursQueueHealthRow[]>(supabase, "metrics_office_hours_queue_health"),
        RPC_TIMEOUT_MS,
        "metrics_office_hours_queue_health"
      );
      if (oh.error) {
        console.error("Error fetching office hours queue health:", oh.error);
      } else {
        officeHoursQueueHealth = oh.data ?? [];
      }
    } catch (e) {
      console.error("Error fetching office hours queue health:", e);
    }

    let bottleneckSnapshots: BottleneckLimiterSnapshot[] = [];
    try {
      bottleneckSnapshots = await collectBottleneckRedisSnapshots();
    } catch (redisMetricsError) {
      console.error("Error collecting Bottleneck/Upstash metrics:", redisMetricsError);
      Sentry.captureException(redisMetricsError);
    }

    const asyncQueueCount = queueSizes?.[0]?.async_queue_size || 0;
    const asyncLowPriorityQueueCount = queueSizes?.[0]?.async_low_priority_queue_size || 0;
    const dlqQueueCount = queueSizes?.[0]?.dlq_queue_size || 0;
    const gradebookRowRecalculateQueueCount = queueSizes?.[0]?.gradebook_row_recalculate_queue_size || 0;
    const gradebookRowRecalculateDlqCount = queueSizes?.[0]?.gradebook_row_recalculate_dlq_queue_size || 0;
    const discordQueueCount = queueSizes?.[0]?.discord_queue_size || 0;
    const discordDlqQueueCount = queueSizes?.[0]?.discord_dlq_queue_size || 0;
    const notificationEmailsQueueCount = queueSizes?.[0]?.notification_emails_queue_size || 0;
    // The git handout-sync worker's queue and its DLQ (20261222130100). Labelled series only: the
    // chart's handout_sync alerts select on these, and nothing reads an unlabelled name for them.
    const handoutSyncQueueCount = queueSizes?.[0]?.handout_sync_queue_size || 0;
    const handoutSyncDlqQueueCount = queueSizes?.[0]?.handout_sync_dlq_queue_size || 0;

    // Repository seeds, which the same worker runs (20261231140000).
    const seedQueueCount = queueSizes?.[0]?.repository_seed_queue_size || 0;
    const seedDlqQueueCount = queueSizes?.[0]?.repository_seed_dlq_queue_size || 0;
    const seedOldestSeconds = queueSizes?.[0]?.repository_seed_oldest_seconds || 0;
    const seedDlqOldestSeconds = queueSizes?.[0]?.repository_seed_dlq_oldest_seconds || 0;

    // Oldest-message age per queue. Depth alone cannot tell a healthy busy queue from a stalled
    // one, and depth thresholds need retuning every term; age is scale-free.
    const queueOldestSeconds: { queue: string; seconds: number }[] = [
      { queue: "async_calls", seconds: queueSizes?.[0]?.async_oldest_seconds || 0 },
      { queue: "async_calls_dlq", seconds: queueSizes?.[0]?.dlq_oldest_seconds || 0 },
      {
        queue: "gradebook_row_recalculate",
        seconds: queueSizes?.[0]?.gradebook_row_recalculate_oldest_seconds || 0
      },
      {
        queue: "gradebook_row_recalculate_dlq",
        seconds: queueSizes?.[0]?.gradebook_row_recalculate_dlq_oldest_seconds || 0
      },
      { queue: "discord_async_calls", seconds: queueSizes?.[0]?.discord_oldest_seconds || 0 },
      { queue: "discord_async_calls_dlq", seconds: queueSizes?.[0]?.discord_dlq_oldest_seconds || 0 },
      { queue: "async_calls_low_priority", seconds: queueSizes?.[0]?.async_low_priority_oldest_seconds || 0 },
      { queue: "notification_emails", seconds: queueSizes?.[0]?.notification_emails_oldest_seconds || 0 },
      { queue: "handout_sync", seconds: queueSizes?.[0]?.handout_sync_oldest_seconds || 0 },
      { queue: "handout_sync_dlq", seconds: queueSizes?.[0]?.handout_sync_dlq_oldest_seconds || 0 },
      { queue: "repository_seed", seconds: seedOldestSeconds },
      { queue: "repository_seed_dlq", seconds: seedDlqOldestSeconds }
    ];

    // Depth per queue, as a LABELLED series parallel to queueOldestSeconds above.
    //
    // Every queue's depth is already exported below, but as a separate metric NAME
    // (pawtograder_async_queue_size, pawtograder_discord_queue_size, ...) with no `queue` label, so
    // no PromQL expression can join a queue's depth to its age. That join is what
    // PawtograderQueueOldestMessageAging needs: age alone cannot distinguish a stalled queue from a
    // bulk release draining normally, because the oldest message in a batch of N draining at R ages
    // to N/R no matter how healthy the workers are. The rule suppresses itself while
    // deriv(pawtograder_queue_depth) shows the queue emptying.
    //
    // The `queue` label values MUST stay identical to the ones in queueOldestSeconds. `unless` joins
    // on the full label set, so a single renamed string makes the guard match nothing, and it fails
    // quietly — the alert simply goes back to paging on healthy releases.
    //
    // Additive. The unlabelled per-queue names below stay exactly as they are: the dashboards in
    // charts/pawtograder/dashboards (queues-and-workers.json, rate-limiting.json) query them by
    // name, and renaming them would blank those panels.
    const queueDepths: { queue: string; depth: number }[] = [
      { queue: "async_calls", depth: asyncQueueCount },
      { queue: "async_calls_dlq", depth: dlqQueueCount },
      { queue: "gradebook_row_recalculate", depth: gradebookRowRecalculateQueueCount },
      { queue: "gradebook_row_recalculate_dlq", depth: gradebookRowRecalculateDlqCount },
      { queue: "discord_async_calls", depth: discordQueueCount },
      { queue: "discord_async_calls_dlq", depth: discordDlqQueueCount },
      { queue: "async_calls_low_priority", depth: asyncLowPriorityQueueCount },
      { queue: "notification_emails", depth: notificationEmailsQueueCount },
      { queue: "handout_sync", depth: handoutSyncQueueCount },
      { queue: "handout_sync_dlq", depth: handoutSyncDlqQueueCount },
      { queue: "repository_seed", depth: seedQueueCount },
      { queue: "repository_seed_dlq", depth: seedDlqQueueCount }
    ];

    // Generate Prometheus metrics format
    const timestamp = Date.now(); // Unix timestamp in milliseconds

    function escapeLabel(value: string): string {
      // Escape special characters in Prometheus labels
      return value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
    }

    let output = `# HELP pawtograder_info Information about Pawtograder instance
# TYPE pawtograder_info gauge
pawtograder_info{version="1.0.0"} 1 ${timestamp}

# HELP pawtograder_async_queue_size Current number of messages in the github async worker queue
# TYPE pawtograder_async_queue_size gauge
pawtograder_async_queue_size ${asyncQueueCount} ${timestamp}

# HELP pawtograder_async_low_priority_queue_size Current number of messages in the github async worker low-priority queue (bulk repo analytics)
# TYPE pawtograder_async_low_priority_queue_size gauge
pawtograder_async_low_priority_queue_size ${asyncLowPriorityQueueCount} ${timestamp}

# HELP pawtograder_async_dlq_size Current number of messages in the github async worker dead letter queue
# TYPE pawtograder_async_dlq_size gauge
pawtograder_async_dlq_size ${dlqQueueCount} ${timestamp}

# HELP pawtograder_gradebook_row_recalculate_queue_size Current number of messages in the gradebook row recalculate queue
# TYPE pawtograder_gradebook_row_recalculate_queue_size gauge
pawtograder_gradebook_row_recalculate_queue_size ${gradebookRowRecalculateQueueCount} ${timestamp}

# HELP pawtograder_gradebook_row_recalculate_dlq_size Current number of messages in the gradebook row recalculate dead letter queue
# TYPE pawtograder_gradebook_row_recalculate_dlq_size gauge
pawtograder_gradebook_row_recalculate_dlq_size ${gradebookRowRecalculateDlqCount} ${timestamp}

# HELP pawtograder_discord_queue_size Current number of messages in the discord async worker queue
# TYPE pawtograder_discord_queue_size gauge
pawtograder_discord_queue_size ${discordQueueCount} ${timestamp}

# HELP pawtograder_discord_dlq_size Current number of messages in the discord async worker dead letter queue
# TYPE pawtograder_discord_dlq_size gauge
pawtograder_discord_dlq_size ${discordDlqQueueCount} ${timestamp}

# HELP pawtograder_notification_emails_queue_size Current number of messages in the notification email queue
# TYPE pawtograder_notification_emails_queue_size gauge
pawtograder_notification_emails_queue_size ${notificationEmailsQueueCount} ${timestamp}

# HELP pawtograder_repository_seed_queue_size Current number of messages in the repository seed queue
# TYPE pawtograder_repository_seed_queue_size gauge
pawtograder_repository_seed_queue_size ${seedQueueCount} ${timestamp}

# HELP pawtograder_repository_seed_dlq_queue_size Current number of messages in the repository seed dead letter queue
# TYPE pawtograder_repository_seed_dlq_queue_size gauge
pawtograder_repository_seed_dlq_queue_size ${seedDlqQueueCount} ${timestamp}

# HELP pawtograder_repository_seed_oldest_seconds Age of the oldest message in the repository seed queue
# TYPE pawtograder_repository_seed_oldest_seconds gauge
pawtograder_repository_seed_oldest_seconds ${seedOldestSeconds} ${timestamp}

# HELP pawtograder_repository_seed_dlq_oldest_seconds Age of the oldest message in the repository seed dead letter queue
# TYPE pawtograder_repository_seed_dlq_oldest_seconds gauge
pawtograder_repository_seed_dlq_oldest_seconds ${seedDlqOldestSeconds} ${timestamp}

# HELP pawtograder_queue_oldest_message_seconds Age of the oldest message in each queue, including messages deferred by retry backoff
# TYPE pawtograder_queue_oldest_message_seconds gauge
${queueOldestSeconds
  .map((q) => `pawtograder_queue_oldest_message_seconds{queue="${escapeLabel(q.queue)}"} ${q.seconds} ${timestamp}`)
  .join("\n")}

# HELP pawtograder_queue_depth Current number of messages in each queue, labelled by queue so depth can be joined to pawtograder_queue_oldest_message_seconds. Same values as the per-queue *_queue_size gauges above, which are kept for the dashboards.
# TYPE pawtograder_queue_depth gauge
${queueDepths.map((q) => `pawtograder_queue_depth{queue="${escapeLabel(q.queue)}"} ${q.depth} ${timestamp}`).join("\n")}

# HELP pawtograder_circuit_breaker_open Whether a circuit breaker is currently open (1 = open, 0 = closed)
# TYPE pawtograder_circuit_breaker_open gauge
`;

    // Add circuit breaker metrics
    if (circuitBreakers && circuitBreakers.length > 0) {
      for (const cb of circuitBreakers) {
        const isOpen = cb.is_open ? 1 : 0;
        const labels = `scope="${escapeLabel(cb.scope)}",key="${escapeLabel(cb.key)}",state="${escapeLabel(cb.state)}"`;
        output += `pawtograder_circuit_breaker_open{${labels}} ${isOpen} ${timestamp}\n`;
      }
    }

    // Discord breaker, as its own gauge. An open one means a guild's work is being deferred, and
    // because one bot token serves every course, it is also the signal that one misconfigured server
    // was about to consume the platform's whole Discord rate limit.
    output += `
# HELP pawtograder_discord_circuit_breaker_open Whether a Discord per-guild circuit breaker is currently open (1 = open, 0 = closed)
# TYPE pawtograder_discord_circuit_breaker_open gauge
`;
    if (discordCircuitBreakers && discordCircuitBreakers.length > 0) {
      for (const cb of discordCircuitBreakers) {
        const isOpen = cb.is_open ? 1 : 0;
        const labels = `scope="${escapeLabel(cb.scope)}",key="${escapeLabel(cb.key)}",state="${escapeLabel(cb.state)}"`;
        output += `pawtograder_discord_circuit_breaker_open{${labels}} ${isOpen} ${timestamp}\n`;
      }
    }

    if (bottleneckSnapshots.length > 0) {
      output += `
# HELP pawtograder_bottleneck_running Total running job weight for a Bottleneck limiter (Upstash Redis)
# TYPE pawtograder_bottleneck_running gauge
# HELP pawtograder_bottleneck_concurrent_clients Number of Bottleneck clients with active running work (Redis ZSET score greater than zero)
# TYPE pawtograder_bottleneck_concurrent_clients gauge
# HELP pawtograder_bottleneck_queued Total queued jobs for a Bottleneck limiter (valid clients; matches Bottleneck queued.lua)
# TYPE pawtograder_bottleneck_queued gauge
`;

      for (const snap of bottleneckSnapshots) {
        const lid = escapeLabel(snap.limiter_id);
        const labels = `limiter_id="${lid}"`;
        output += `pawtograder_bottleneck_running{${labels}} ${snap.running} ${timestamp}\n`;
        output += `pawtograder_bottleneck_concurrent_clients{${labels}} ${snap.concurrent_clients} ${timestamp}\n`;
        output += `pawtograder_bottleneck_queued{${labels}} ${snap.queued} ${timestamp}\n`;
      }
    }

    // Global database state (pawtograder_vacuum_alert, pawtograder_db_buffer_cache*,
    // pawtograder_db_dead_tuples, pawtograder_db_connections, pawtograder_db_table_total_bytes) is
    // deliberately NOT emitted here — see the scope note at the top of this file. It comes from the
    // postgres_exporter's queries.yaml in charts/pawtograder/templates/monitoring.yaml, scraped once
    // instead of once per functions pod. Connections and table sizes were already exported there as
    // pawtograder_db_connections_{used,max,reserved} and pawtograder_table_sizes_{total,heap}_bytes.

    // Office hours queue health. queues_red is the one to alert on: it is the same condition the
    // staff dashboard paints red, evaluated against each class's own thresholds, so a page nobody
    // has open still reports. The rest are here to make a red queue diagnosable without a login.
    if (officeHoursQueueHealth.length > 0) {
      output += `
# HELP pawtograder_office_hours_queues_red Active office hours queues at or over their class's waiting or oldest-wait threshold
# TYPE pawtograder_office_hours_queues_red gauge
# HELP pawtograder_office_hours_queues_unstaffed Active office hours queues with nobody on shift
# TYPE pawtograder_office_hours_queues_unstaffed gauge
# HELP pawtograder_office_hours_queues_active Active office hours queues
# TYPE pawtograder_office_hours_queues_active gauge
# HELP pawtograder_office_hours_requests_waiting Open office hours requests across a class's active queues
# TYPE pawtograder_office_hours_requests_waiting gauge
# HELP pawtograder_office_hours_oldest_wait_minutes Age in minutes of the oldest open office hours request in a class
# TYPE pawtograder_office_hours_oldest_wait_minutes gauge
`;
      for (const q of officeHoursQueueHealth) {
        const labels = `class_id="${escapeLabel(String(q.class_id))}"`;
        output += `pawtograder_office_hours_queues_red{${labels}} ${q.queues_red} ${timestamp}\n`;
        output += `pawtograder_office_hours_queues_unstaffed{${labels}} ${q.queues_unstaffed} ${timestamp}\n`;
        output += `pawtograder_office_hours_queues_active{${labels}} ${q.queues_active} ${timestamp}\n`;
        output += `pawtograder_office_hours_requests_waiting{${labels}} ${q.requests_waiting} ${timestamp}\n`;
        output += `pawtograder_office_hours_oldest_wait_minutes{${labels}} ${q.oldest_wait_minutes} ${timestamp}\n`;
      }
    }

    // CODER_API_TOKEN (#1448), read per pod: each pod holds the token it started with, and a pod
    // left on a deleted one fails its students' workspace opens. No CODER_URL means no Coder here.
    if (Deno.env.get("CODER_URL")) {
      const config = coderConfig();
      try {
        const key = config ? await withTimeout(getOwnKey(config), RPC_TIMEOUT_MS, "Coder API key lookup") : null;
        output += `
# HELP pawtograder_coder_api_token_authenticated Whether Coder accepts this pod's CODER_API_TOKEN (0 = missing, expired or deleted)
# TYPE pawtograder_coder_api_token_authenticated gauge
pawtograder_coder_api_token_authenticated ${key ? 1 : 0} ${timestamp}
`;
        if (key) {
          output += `# HELP pawtograder_coder_api_token_expires_at_seconds When this pod's CODER_API_TOKEN expires, as a Unix timestamp
# TYPE pawtograder_coder_api_token_expires_at_seconds gauge
pawtograder_coder_api_token_expires_at_seconds{token_name="${escapeLabel(key.token_name)}"} ${Date.parse(key.expires_at) / 1000} ${timestamp}
`;
        }
      } catch (e) {
        // Coder unreachable says nothing about the token, so both gauges go absent rather than 0.
        console.error("Error checking CODER_API_TOKEN:", e);
      }
    }

    output += "\n";

    return new Response(output, {
      headers: {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate"
      }
    });
  } catch (error) {
    console.error("Error generating metrics:", error);
    Sentry.captureException(error);

    return new Response("# Error generating metrics\n", {
      status: 500,
      headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" }
    });
  }
}

// Authentication helper function
async function authenticateRequest(req: Request): Promise<boolean> {
  const metricsToken = Deno.env.get("METRICS_TOKEN");
  if (!metricsToken) return true; // No auth required

  const authHeader = req.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return false;
  }

  const providedToken = authHeader.slice(7);

  // Use constant-time comparison if available
  try {
    const encoder = new TextEncoder();
    const expectedBytes = encoder.encode(metricsToken);
    const providedBytes = encoder.encode(providedToken);

    if (expectedBytes.length !== providedBytes.length) return false;

    const expectedHash = await crypto.subtle.digest("SHA-256", expectedBytes);
    const providedHash = await crypto.subtle.digest("SHA-256", providedBytes);
    return new Uint8Array(expectedHash).every((byte, i) => byte === new Uint8Array(providedHash)[i]);
  } catch {
    return providedToken === metricsToken;
  }
}

serveWithSentryFlush(async (req) => {
  // Only allow GET requests
  if (req.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  // Check authentication
  if (!(await authenticateRequest(req))) {
    return new Response("Unauthorized", { status: 401 });
  }

  // Single endpoint with all metrics
  return await generatePrometheusMetrics();
});
