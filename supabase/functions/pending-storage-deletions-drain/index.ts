import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { normalizeEventFingerprint } from "../_shared/SentryFingerprint.ts";
import { sentryIdentity } from "../_shared/SentryContext.ts";
// Side effect: keeps console text and URL queries out of this function's Sentry events.
import "../_shared/SentryScrub.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import {
  drainPendingStorageDeletions,
  supabasePendingStorageDeletionsStore
} from "../_shared/pendingStorageDeletions.ts";

/**
 * Removes the Storage objects left in pending_storage_deletions.
 *
 * Invoked every 15 minutes via pg_cron (20261226110000_submission_ingestion_leases.sql, section 10).
 * autograder-create-submission drains a rejected submission's objects as soon as it deletes the
 * submission; this picks up what that left behind, when Storage failed or the worker stopped between
 * the commit and the drain. The rules that make that safe are in _shared/pendingStorageDeletions.ts.
 *
 * Only rows queued at least 10 minutes ago are read, so it doesn't race the worker's own drain, and
 * at most 5,000 per run within a 60-second budget; the rest wait for the next run. Logs and the
 * response carry counts only.
 *
 * A row whose submission still exists is not drained: its objects may be in use. It is kept for a
 * day, then its queue row alone is deleted and reported once. The run answers 502 only when Storage
 * or the queue delete failed, so pg_cron's log shows a real failure.
 *
 * After it drains, the run calls clear_stale_ingestion_pending, which finishes pull-request
 * submissions that have files and were never claimed under an ingestion lease (rows stranded by a
 * worker deployed before 20261226110000, see that migration's deploy note), at most 100 per run.
 *
 * Env: EDGE_FUNCTION_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

if (Deno.env.get("SENTRY_DSN")) {
  Sentry.init({
    beforeSend: normalizeEventFingerprint,
    ...sentryIdentity(),
    dsn: Deno.env.get("SENTRY_DSN")!,
    sendDefaultPii: true,
    integrations: [],
    tracesSampleRate: 0,
    ignoreErrors: ["Deno.core.runMicrotasks() is not supported in this environment"]
  });
}

const LOG = "[pending-storage-deletions-drain]";
const MIN_AGE_MS = 10 * 60 * 1000;
const MAX_ROWS_PER_RUN = 5_000;
const TIME_BUDGET_MS = 60_000;
const DROP_LIVE_AFTER_MS = 24 * 60 * 60 * 1000;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  const scope = new Sentry.Scope();
  scope.setTag("function", "pending-storage-deletions-drain");

  // The pg_cron invoker sends the shared secret via call_edge_function_internal (injected from Vault).
  const secret = req.headers.get("x-edge-function-secret");
  const expectedSecret = Deno.env.get("EDGE_FUNCTION_SECRET");
  if (!expectedSecret || secret !== expectedSecret) {
    console.error(`${LOG} Unauthorized request`);
    return json({ error: "Unauthorized" }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !supabaseKey) {
    console.error(`${LOG} Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY`);
    return json({ error: "Missing required environment variables" }, 500);
  }

  const supabase = createClient<Database>(supabaseUrl, supabaseKey, { auth: REQUEST_SCOPED_AUTH_OPTIONS });

  try {
    const summary = await drainPendingStorageDeletions(supabasePendingStorageDeletionsStore(supabase), {
      olderThanMs: MIN_AGE_MS,
      dropLiveOlderThanMs: DROP_LIVE_AFTER_MS,
      maxRows: MAX_ROWS_PER_RUN,
      deadline: Date.now() + TIME_BUDGET_MS
    });
    const counts =
      `removed=${summary.removed} failed=${summary.failed} skipped_live=${summary.skipped_live} ` +
      `dropped_live=${summary.dropped_live} more=${summary.more}`;
    const failed = summary.failed > 0;
    if (failed || summary.dropped_live > 0) {
      // A failure leaves the row for the next run. A dropped row means something queued keys of a
      // submission that still exists; only delete_rejected_submission_with_lease should queue keys.
      console.error(`${LOG} Run finished with rows left or dropped: ${counts}; ${summary.errors.join("; ")}`);
      scope.setContext("drain_summary", {
        removed: summary.removed,
        failed: summary.failed,
        skipped_live: summary.skipped_live,
        dropped_live: summary.dropped_live,
        more: summary.more,
        errors: summary.errors.slice(0, 5)
      });
      scope.setLevel("warning");
      scope.setFingerprint([
        "pending-storage-deletions-drain-failed",
        summary.failed > 0 ? "storage-failures" : "live-submission"
      ]);
      Sentry.captureMessage("Pending storage deletions drain left rows behind", scope);
    } else {
      console.log(`${LOG} Run finished: ${counts}`);
    }

    // Post-deploy sweep (20261226110000 deploy note): a PR submission whose files older code wrote
    // without a lease. Rows a lease was ever claimed on are left for a retry. A failure is reported
    // and retried on the next run.
    let clearedPending: number | null = null;
    const { data: cleared, error: sweepError } = await supabase.rpc("clear_stale_ingestion_pending", {
      p_limit: 100
    });
    if (sweepError) {
      console.error(`${LOG} clear_stale_ingestion_pending failed: ${sweepError.message}`);
      Sentry.captureException(new Error(`clear_stale_ingestion_pending failed: ${sweepError.message}`), scope);
    } else {
      clearedPending = cleared ?? 0;
      if (clearedPending > 0) console.log(`${LOG} Cleared ingestion_pending on ${clearedPending} submission(s)`);
    }

    await Sentry.flush(2000);
    return json(
      {
        success: !failed,
        removed: summary.removed,
        failed: summary.failed,
        skipped_live: summary.skipped_live,
        dropped_live: summary.dropped_live,
        more: summary.more,
        cleared_pending: clearedPending,
        timestamp: new Date().toISOString()
      },
      failed ? 502 : 200
    );
  } catch (error) {
    console.error(`${LOG} Error:`, error instanceof Error ? error.message : "unknown");
    Sentry.captureException(error, scope);
    await Sentry.flush(2000);
    return json({ error: error instanceof Error ? error.message : "Unknown error" }, 500);
  }
});
