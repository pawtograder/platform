/**
 * The handout-sync worker (docs/operations/handout-sync-worker.md).
 *
 * A long-running `deno run` process, not an edge function: it reads `sync_repo_to_handout`
 * messages from the `handout_sync` queue and runs each through the edge worker's own
 * `processEnvelope`, with `queue_name: "handout_sync"`, which is what sends the handler down the
 * git path (`syncRepositoryToHandoutGit`). Row bookkeeping, retries and the DLQ stay in
 * `processEnvelope`; this file owns only what a long-lived process adds around it:
 *
 * - Concurrency: at most `HANDOUT_SYNC_CONCURRENCY` jobs at once. The loop reads only as many
 *   messages as it has free slots.
 * - The heartbeat: while a job runs, `pgmq_public.set_vt_if_claimed` pushes its message's
 *   visibility timeout out every `HANDOUT_SYNC_HEARTBEAT_SECONDS`, only while the message still has
 *   the `read_ct` this worker's read gave it. A pod that dies stops renewing, so its messages are
 *   visible again within one `HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS`. A renewal that returns
 *   false means the claim is gone (another reader took the message after its VT lapsed, or it was
 *   archived elsewhere or cancelled by an assignment delete), and the job is aborted and fenced.
 *   The `read_ct` check is what stops a stalled worker from extending another pod's lease.
 * - The deadline: each job gets an `AbortController` that fires after
 *   `HANDOUT_SYNC_JOB_DEADLINE_SECONDS`. The engine hands its signal to every git child, so firing
 *   it kills them, and the job fails as retryable through `processEnvelope`'s ordinary error path.
 * - SIGTERM (§3.1): stop reading, wait up to `HANDOUT_SYNC_SHUTDOWN_GRACE_SECONDS` for running
 *   jobs, then fence and abort the rest and exit without archiving them. Their messages come back
 *   after one visibility timeout, and a re-run from scratch converges (§6.1).
 * - Repository seeds (`repository_seed`): the same slots, deadline and drain, run by
 *   `runSeedMessage`. The two queues take turns being read first, so neither can starve the other.
 *   The heartbeat also renews the seed's `repository_git_leases` row, and losing that row stops the
 *   job like a lost message: a roster change may have gone through since.
 * - Seed pull requests: every SEED_PULL_REQUEST_SWEEP_MS, beside the poll loop, the open ones are
 *   checked on GitHub, in case the webhook of a merged or closed one never arrived.
 * - Shadow copies (`envelope.shadow`) never reach `processEnvelope`. They run the
 *   plan only, with read-only tokens, and record the prediction in `handout_sync_shadow_results`.
 * - `/healthz` on `HANDOUT_SYNC_METRICS_PORT`: whether the poll loop is still turning, not whether
 *   any job is making progress, so a 14-minute push is not "unhealthy". `/readyz` also asks GitHub and
 *   Forgejo whether they accept the worker's credentials. `/metrics` on the same
 *   port: the `pawtograder_handout_sync_*` series listed in `metrics.ts`.
 *
 * FENCING. `processEnvelope` cannot be cancelled, and its error path requeues and archives. A job
 * this process gives up on (shutdown, a lost message, a job that outlives its deadline) must
 * not do either, or a message the spec says comes back after one VT would be archived instead.
 * So every job gets its own Supabase client whose fetch refuses all requests once the job is
 * fenced. Fencing comes before the abort, so the error path that the abort triggers finds the
 * database closed to it.
 */
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { GitHubAsyncEnvelope, SyncRepoToHandoutArgs } from "../_shared/GitHubAsyncTypes.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { sweepStaleJobDirs } from "../_shared/gitSync/engine.ts";
import {
  githubCircuitIsOpen,
  REPOSITORY_SEED_QUEUE,
  runSeedMessage,
  type SeedLease,
  type SeedMessage,
  type SeedMessageContext
} from "../_shared/gitSync/seedEntry.ts";
import { assertGitRuntime, type GitLogEntry, type RemoteConfig } from "../_shared/gitSync/runGit.ts";
import {
  configureHandoutSyncGit,
  DEFAULT_MAX_REPO_KIB,
  type GitSyncDeps,
  HANDOUT_SYNC_QUEUE,
  planRepositoryToHandoutGit,
  type ShadowPrediction
} from "../_shared/gitSync/syncEntry.ts";
import { directorySizeBytes, TemplateCache } from "../_shared/gitSync/templateCache.ts";
import { checkForgejoWorkerConfig } from "../_shared/ForgejoWrapper.ts";
import { leaseSafetyMarginMs, renewRepositoryLease } from "../_shared/repositoryGitLease.ts";
import {
  gitHubSeedPullRequests,
  type SeedPullRequestSweepDeps,
  sweepSeedPullRequests
} from "../_shared/seedWebhookReconcile.ts";
import { ackHandoutMessage, processEnvelope } from "../github-async-worker/index.ts";
import { WorkerMetrics } from "./metrics.ts";
import { type ProviderChecks, type ProviderReadiness, ProviderReadinessCache, providersReady } from "./readiness.ts";

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

export interface WorkerConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
  /** `HANDOUT_SYNC_CONCURRENCY`: jobs in flight at once. */
  concurrency: number;
  /** `HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS`: the VT a read sets and every renewal resets. */
  visibilityTimeoutSeconds: number;
  /** `HANDOUT_SYNC_HEARTBEAT_SECONDS`: how often a running job's VT is renewed. */
  heartbeatSeconds: number;
  /** `HANDOUT_SYNC_JOB_DEADLINE_SECONDS`: when a job's git children are killed. */
  jobDeadlineSeconds: number;
  /** `HANDOUT_SYNC_SHUTDOWN_GRACE_SECONDS`: how long SIGTERM waits for running jobs. */
  shutdownGraceSeconds: number;
  /** `HANDOUT_SYNC_MAX_READ_COUNT`: a message read more often than this goes to the DLQ. */
  maxReadCount: number;
  /** `HANDOUT_SYNC_WORK_DIR`: holds `jobs/` and `templates/`. */
  workDir: string;
  /** `HANDOUT_SYNC_WORK_LIMIT_BYTES`: the emptyDir's sizeLimit, for cache eviction. 0 = never evict. */
  workLimitBytes: number;
  /**
   * `HANDOUT_SYNC_WORK_EVICT_PERCENT`: evict cached templates above this share of the limit
   * (§5.1). The default, 60, matches the chart's `handoutSyncWorker.workEvictPercent`.
   */
  workEvictPercent: number;
  /** `HANDOUT_SYNC_MAX_REPO_KIB` (§8.4). */
  maxRepoKib: number;
  /** `HANDOUT_SYNC_MAX_MERGE_BYTES` (§5.5). */
  maxMergeBytes: number;
  /** `HANDOUT_SYNC_METRICS_PORT`: `/healthz`, `/readyz` and `/metrics`. */
  metricsPort: number;
  /** How long the loop sleeps when the queue is empty or every slot is busy. Not an env knob. */
  idlePollMs: number;
  /**
   * Timeout for the worker's own queue calls (`read`, `set_vt_if_claimed`). At most
   * RPC_TIMEOUT_MS, and below the VT's margin over the heartbeat (`validateConfig`), so a hung
   * renewal is given up on while the VT it was renewing still holds. Not an env knob; `configFromEnv` derives it.
   */
  rpcTimeoutMs: number;
  /** DEADLINE_SETTLE_MS in production. Not an env knob. */
  deadlineSettleMs: number;
}

/** The ceiling on `rpcTimeoutMs`. */
export const RPC_TIMEOUT_MS = 15_000;

/** The `rpcTimeoutMs` a VT and heartbeat allow: half the margin, capped at RPC_TIMEOUT_MS. */
export function rpcTimeoutFor(visibilityTimeoutSeconds: number, heartbeatSeconds: number): number {
  return Math.min(RPC_TIMEOUT_MS, Math.floor(((visibilityTimeoutSeconds - heartbeatSeconds) * 1000) / 2));
}

/**
 * How long a job may keep running after its deadline fired before it is fenced. The abort kills
 * git children at once and refuses the job's next GitHub request; this bounds the database and
 * in-flight REST calls after them. Past it, the job's database client is fenced and its renewals
 * stop, so its message comes back after one VT; the job still holds its slot until it returns.
 * The heartbeat runs until then, so a job holds its message for at most the §3.1 deadline plus
 * this.
 */
export const DEADLINE_SETTLE_MS = 30_000;

/**
 * After SIGTERM's grace, how long to wait for aborted jobs to reap their git children: runGit's
 * 2 s SIGTERM-to-SIGKILL escalation, its 2 s pipe drain, and the fenced error path's refused
 * writes. Spec §3.1's budget: HANDOUT_SYNC_SHUTDOWN_GRACE_SECONDS (240) + this (15) stays under
 * terminationGracePeriodSeconds (300), so the kubelet's SIGKILL lands after the cleanup, not in it.
 */
export const SHUTDOWN_ABORT_SETTLE_MS = 15_000;

/** How stale the `/work` size on `/metrics` may get. Two scrapes at the chart's 30 s interval. */
const WORK_BYTES_REFRESH_MS = 60_000;

/**
 * How often open seed pull requests are looked at. Postgres lists only those not looked at for 5
 * minutes, so more pods don't mean more requests to GitHub.
 */
const SEED_PULL_REQUEST_SWEEP_MS = 5 * 60_000;

/** `/healthz` fails once the loop has not turned for this long. */
const HEALTH_STALE_MS = 60_000;

function intFromEnv(name: string, fallback: number, min: number): number {
  const raw = Deno.env.get(name);
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) {
    // Fail at startup: a pod that runs with a setting it did not ask for is harder to notice
    // than one that crashloops.
    throw new Error(`${name}=${JSON.stringify(raw)} must be an integer >= ${min}`);
  }
  return n;
}

/** Reads the environment the chart sets (charts/pawtograder/templates/handout-sync-worker.yaml). */
export function configFromEnv(): WorkerConfig {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
  const visibilityTimeoutSeconds = intFromEnv("HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS", 120, 1);
  const heartbeatSeconds = intFromEnv("HANDOUT_SYNC_HEARTBEAT_SECONDS", 45, 1);
  return validateConfig({
    supabaseUrl,
    serviceRoleKey,
    concurrency: intFromEnv("HANDOUT_SYNC_CONCURRENCY", 2, 1),
    visibilityTimeoutSeconds,
    heartbeatSeconds,
    jobDeadlineSeconds: intFromEnv("HANDOUT_SYNC_JOB_DEADLINE_SECONDS", 900, 1),
    shutdownGraceSeconds: intFromEnv("HANDOUT_SYNC_SHUTDOWN_GRACE_SECONDS", 240, 0),
    maxReadCount: intFromEnv("HANDOUT_SYNC_MAX_READ_COUNT", 5, 1),
    workDir: Deno.env.get("HANDOUT_SYNC_WORK_DIR") || "/work",
    workLimitBytes: intFromEnv("HANDOUT_SYNC_WORK_LIMIT_BYTES", 0, 0),
    workEvictPercent: intFromEnv("HANDOUT_SYNC_WORK_EVICT_PERCENT", 60, 1),
    maxRepoKib: intFromEnv("HANDOUT_SYNC_MAX_REPO_KIB", DEFAULT_MAX_REPO_KIB, 1),
    maxMergeBytes: intFromEnv("HANDOUT_SYNC_MAX_MERGE_BYTES", 8 * 1024 * 1024, 1),
    metricsPort: intFromEnv("HANDOUT_SYNC_METRICS_PORT", 9464, 1),
    idlePollMs: 5_000,
    rpcTimeoutMs: rpcTimeoutFor(visibilityTimeoutSeconds, heartbeatSeconds),
    deadlineSettleMs: DEADLINE_SETTLE_MS
  });
}

/**
 * The one coherence rule the worker cannot run without. The chart enforces the stricter
 * `2 * heartbeat <= VT`; here a renewal must at least come before the VT it renews lapses.
 */
export function validateConfig(config: WorkerConfig): WorkerConfig {
  if (config.heartbeatSeconds >= config.visibilityTimeoutSeconds) {
    throw new Error(
      `HANDOUT_SYNC_HEARTBEAT_SECONDS (${config.heartbeatSeconds}) must be below ` +
        `HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS (${config.visibilityTimeoutSeconds}), or a running ` +
        `job's message becomes visible before its first renewal`
    );
  }
  const margin = (config.visibilityTimeoutSeconds - config.heartbeatSeconds) * 1000;
  if (!(config.rpcTimeoutMs > 0 && config.rpcTimeoutMs <= RPC_TIMEOUT_MS && config.rpcTimeoutMs < margin)) {
    throw new Error(
      `the queue-call timeout (${config.rpcTimeoutMs} ms) must be above 0, at most ${RPC_TIMEOUT_MS} ms and below ` +
        `the VT's margin over the heartbeat (${margin} ms), or a hung renewal outlives the VT it renews`
    );
  }
  return config;
}

// ---------------------------------------------------------------------------------------------
// Queue rows
// ---------------------------------------------------------------------------------------------

/**
 * One `pgmq.message_record`, as `pgmq_public.read` returns it. The generated types give it
 * `unknown[]` (a setof composite), so this is the row type the worker reads it as.
 */
export interface PgmqMessageRecord<T = unknown> {
  msg_id: number;
  read_ct: number;
  enqueued_at: string;
  vt: string;
  message: T;
}

type Envelope = GitHubAsyncEnvelope & { original_enqueued_at?: string };

// ---------------------------------------------------------------------------------------------
// The worker
// ---------------------------------------------------------------------------------------------

/** Why a job's AbortController fired. */
export type AbortReason = "deadline" | "lost" | "vt_lapsing" | "lease_lost" | "shutdown";

type QueueName = typeof HANDOUT_SYNC_QUEUE | typeof REPOSITORY_SEED_QUEUE;

/** One structured worker event. Never carries credentials or file content. */
export type WorkerEvent = { msg: string } & Record<string, unknown>;

/** Test seams. The production entry point (`import.meta.main` below) never sets any of these. */
export interface WorkerTestHooks {
  /** Replaces parts of the git path's REST and database edges (`configureHandoutSyncGit`). */
  gitDeps?: Partial<GitSyncDeps>;
  /** `file://` remotes instead of GitHub. */
  remote?: RemoteConfig;
  /** The fetch under every Supabase client the worker builds. A test makes it hang. */
  fetch?: typeof fetch;
  /** Replaces the startup `assertGitRuntime` check in unit tests that do not spawn git. */
  assertGitRuntime?: () => Promise<[number, number, number]>;
  /** Replaces the GitHub and Forgejo calls, or the git engine, of repository seeds. */
  seed?: SeedMessageContext["testOnly"];
  /** Replaces the interval, or the GitHub calls, of the seed pull request sweep. */
  seedPullRequests?: { everyMs?: number } & Partial<SeedPullRequestSweepDeps>;
  /** Replaces the calls to GitHub and Forgejo behind `/readyz`. */
  providers?: Partial<ProviderChecks>;
}

class RunningJob {
  readonly controller = new AbortController();
  fenced = false;
  abortReason: AbortReason | null = null;
  readonly #stopHeartbeat = new AbortController();
  /** Resolves when the job no longer holds a slot: it settled, or it was given up on. */
  readonly released: Promise<void>;
  #release!: () => void;
  /** Resolves when `processEnvelope` (or the shadow plan) has returned. */
  settled: Promise<void> = Promise.resolve();
  /** The target repository's lease, while a seed holds one. `#holdLease` sets it. */
  lease: SeedLease | null = null;
  /** Fires shortly before `lease` expires. */
  leaseDeadline: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly queue: QueueName,
    readonly message: PgmqMessageRecord<Envelope>,
    /** Wall-clock timestamp taken just BEFORE `pgmq_public.read` was issued. */
    readonly readStartedAt: number
  ) {
    this.released = new Promise((resolve) => (this.#release = resolve));
  }

  get heartbeatSignal(): AbortSignal {
    return this.#stopHeartbeat.signal;
  }

  stopHeartbeat(): void {
    this.#stopHeartbeat.abort();
  }

  /** Closes this job's database client. Always before `abort`, see the file comment. */
  fence(): void {
    this.fenced = true;
  }

  abort(reason: AbortReason): void {
    if (this.controller.signal.aborted) return;
    this.abortReason = reason;
    this.controller.abort(new Error(`${this.queue} job ${this.message.msg_id} aborted: ${reason}`));
  }

  release(): void {
    clearTimeout(this.leaseDeadline);
    this.stopHeartbeat();
    this.#release();
  }
}

/** Sleeps `ms`, or less if `signal` fires first. Never rejects. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Waits for `promise`, or stops waiting after `ms` and cancels the timer as soon as `promise` settles. */
async function waitUpTo(promise: Promise<unknown>, ms: number): Promise<void> {
  const cancel = new AbortController();
  try {
    await Promise.race([promise, sleep(ms, cancel.signal)]);
  } finally {
    cancel.abort();
  }
}

export class HandoutSyncWorker {
  readonly #config: WorkerConfig;
  readonly #admin: SupabaseClient<Database>;
  readonly #templateCache: TemplateCache;
  readonly #jobsDir: string;
  readonly #scope: Sentry.Scope;
  /**
   * Every active job attempt, tracked per attempt so a redelivered `msg_id` never overwrites a
   * fenced attempt. Each attempt hands its own `controller.signal` to the git path, so nothing
   * here is keyed by `msg_id`.
   */
  readonly #jobs = new Set<RunningJob>();
  readonly #stop = new AbortController();
  #wake = new AbortController();
  #lastTickMs = 0;
  #started = false;
  /** Which queue is read first. Flips every tick. */
  #seedFirst = false;
  #evicting = false;
  /** Whether the last read of each queue worked. Empty until the first one. */
  readonly #queueReads = new Map<QueueName, boolean>();
  readonly #providers: ProviderReadinessCache;
  readonly metrics = new WorkerMetrics();
  #workBytes: number | null = null;
  #workBytesAtMs = 0;

  constructor(
    config: WorkerConfig,
    private readonly testOnly: WorkerTestHooks = {}
  ) {
    this.#config = validateConfig(config);
    this.#admin = this.#client(() => false);
    this.#jobsDir = `${config.workDir}/jobs`;
    this.#templateCache = new TemplateCache(`${config.workDir}/templates`);
    this.#scope = new Sentry.Scope();
    this.#scope.setTag("function", "handout_sync_worker");
    this.#providers = new ProviderReadinessCache((event) => this.#log(event), this.testOnly.providers);
  }

  /** A service-role client whose every request is refused once `fenced()` is true. */
  #client(fenced: () => boolean): SupabaseClient<Database> {
    const fencedFetch: typeof fetch = (input, init) =>
      fenced()
        ? Promise.reject(new Error("handout-sync-worker: this job is fenced; its database writes are refused"))
        : (this.testOnly.fetch ?? fetch)(input, init);
    return createClient<Database>(this.#config.supabaseUrl, this.#config.serviceRoleKey, {
      auth: REQUEST_SCOPED_AUTH_OPTIONS,
      global: { fetch: fencedFetch }
    });
  }

  /** runGit's own line per call, plus the per-op counters on /metrics. */
  readonly #gitLog = (entry: GitLogEntry): void => {
    this.metrics.gitCall(entry);
    console.log(JSON.stringify({ msg: "git", ...entry }));
  };

  #log(event: WorkerEvent): void {
    console.log(JSON.stringify({ component: "handout-sync-worker", ...event }));
  }

  /**
   * `/metrics`. The size of `/work` is a directory walk, so it is refreshed in the background at
   * most every WORK_BYTES_REFRESH_MS and the scrape reports the last value; it is absent until the
   * first walk finishes.
   */
  renderMetrics(): string {
    if (Date.now() - this.#workBytesAtMs > WORK_BYTES_REFRESH_MS) {
      this.#workBytesAtMs = Date.now();
      directorySizeBytes(this.#config.workDir).then(
        (bytes) => (this.#workBytes = bytes),
        (e) => this.#log({ msg: "work dir size failed", error: e instanceof Error ? e.message : String(e) })
      );
    }
    return this.metrics.render({
      draining: this.#stop.signal.aborted,
      concurrency: this.#config.concurrency,
      inFlight: this.#jobs.size,
      lastTickMs: this.#lastTickMs,
      workBytes: this.#workBytes,
      workLimitBytes: this.#config.workLimitBytes
    });
  }

  /**
   * `/healthz`: started, not stopping, the loop has turned recently, and at least one slot can
   * still take work. A fenced job keeps its slot until it returns (see the deadline in
   * `#startJob`), so a request that never settles holds that slot for good. Once every slot is
   * held that way the pod reads no more messages and never will; failing here lets the liveness
   * probe restart it instead of leaving it healthy and idle.
   */
  healthy(): { ok: boolean; reason: string } {
    if (!this.#started) return { ok: false, reason: "starting" };
    if (this.#stop.signal.aborted) return { ok: false, reason: "shutting down" };
    const age = Date.now() - this.#lastTickMs;
    const limit = Math.max(HEALTH_STALE_MS, 6 * this.#config.idlePollMs);
    if (age > limit) return { ok: false, reason: `poll loop last turned ${Math.round(age / 1000)}s ago` };
    if (this.#jobs.size >= this.#config.concurrency && [...this.#jobs].every((j) => j.fenced)) {
      return {
        ok: false,
        reason: `all ${this.#jobs.size}/${this.#config.concurrency} slots permanently fenced`
      };
    }
    return { ok: true, reason: `ok, ${this.#jobs.size}/${this.#config.concurrency} jobs` };
  }

  /**
   * `/readyz`: whether a seed or sync that is queued now would be picked up, and could sign in to its git host. Unlike
   * `healthy`, it says so when a queue can't be read, and it asks the hosts (at most once a minute, or every 10 seconds
   * while one is not ready). For people and deployment checks, not for a Kubernetes probe: restarting the pod, or taking
   * it out of service, repairs neither a credential nor an outage of GitHub.
   */
  async readiness(): Promise<{ ok: boolean; queue_active: boolean; providers: ProviderReadiness }> {
    const providers = await this.#providers.get();
    // Both by name: a job from the first queue can take the last slot before the second one was ever read.
    const queue_active =
      this.healthy().ok &&
      this.#queueReads.get(HANDOUT_SYNC_QUEUE) === true &&
      this.#queueReads.get(REPOSITORY_SEED_QUEUE) === true;
    return { ok: queue_active && providersReady(providers), queue_active, providers };
  }

  /** Starts SIGTERM's drain. Idempotent. */
  stop(): void {
    if (this.#stop.signal.aborted) return;
    this.#log({ msg: "stop requested; no further reads", in_flight: this.#jobs.size });
    this.#stop.abort();
  }

  /** Startup (§3.1, §8.6): git runtime checks, stale job dirs, the git path's runtime. */
  async start(): Promise<void> {
    if (checkForgejoWorkerConfig() === "unconfigured") {
      this.#log({ msg: "FORGEJO_URL is set but the git worker has no Forgejo account; Forgejo seeds will fail" });
    }
    await Deno.mkdir(this.#jobsDir, { recursive: true });
    await Deno.mkdir(`${this.#config.workDir}/templates`, { recursive: true });
    const version = this.testOnly.assertGitRuntime
      ? await this.testOnly.assertGitRuntime()
      : await assertGitRuntime({ home: this.#jobsDir });
    const swept = await sweepStaleJobDirs(this.#jobsDir);
    configureHandoutSyncGit(
      {
        jobsDir: this.#jobsDir,
        templateCache: this.#templateCache,
        remote: this.testOnly.remote,
        maxMergeBytes: this.#config.maxMergeBytes,
        maxRepoKib: this.#config.maxRepoKib,
        gitLog: this.#gitLog
      },
      { testOnly: this.testOnly.gitDeps ? { deps: this.testOnly.gitDeps } : undefined }
    );
    this.#log({
      msg: "started",
      git_version: version.join("."),
      swept_job_dirs: swept.length,
      concurrency: this.#config.concurrency,
      visibility_timeout_s: this.#config.visibilityTimeoutSeconds,
      heartbeat_s: this.#config.heartbeatSeconds,
      job_deadline_s: this.#config.jobDeadlineSeconds,
      shutdown_grace_s: this.#config.shutdownGraceSeconds,
      max_read_count: this.#config.maxReadCount
    });
    this.#lastTickMs = Date.now();
    this.#started = true;
  }

  /** The poll loop, then the drain. Returns when every job has settled or been given up on. */
  async run(): Promise<void> {
    const sweeping = this.#sweepSeedPullRequests();
    while (!this.#stop.signal.aborted) {
      this.#lastTickMs = Date.now();
      const free = this.#config.concurrency - this.#jobs.size;
      let read = 0;
      const queues: QueueName[] = [HANDOUT_SYNC_QUEUE, REPOSITORY_SEED_QUEUE];
      if (this.#seedFirst) queues.reverse();
      this.#seedFirst = !this.#seedFirst;
      for (const queue of queues) {
        if (read >= free || this.#stop.signal.aborted) break;
        try {
          read += await this.#readAndStart(queue, free - read);
          this.#queueReads.set(queue, true);
        } catch (e) {
          this.#queueReads.set(queue, false);
          // One queue's failure must not stop the other from being read.
          this.#log({ msg: "queue read failed", queue, error: describeError(e) });
          Sentry.captureException(e, this.#scope);
        }
      }
      // A full read means more may be waiting; anything else waits for a slot, the idle interval
      // or SIGTERM, whichever is first.
      if (read > 0 && read === free) continue;
      this.#wake = new AbortController();
      await sleep(this.#config.idlePollMs, AbortSignal.any([this.#wake.signal, this.#stop.signal]));
    }
    await this.#drain();
    // At most one pull request is still being recorded. If that takes longer, the next sweep does it.
    await waitUpTo(sweeping, this.#config.rpcTimeoutMs);
  }

  /** Runs until SIGTERM. Never throws, and nothing in it can hold up the poll loop or `/healthz`. */
  async #sweepSeedPullRequests(): Promise<void> {
    const { everyMs = SEED_PULL_REQUEST_SWEEP_MS, ...overrides } = this.testOnly.seedPullRequests ?? {};
    while (true) {
      await sleep(everyMs, this.#stop.signal);
      if (this.#stop.signal.aborted) return;
      try {
        const counts = await sweepSeedPullRequests(this.#admin, {
          ...gitHubSeedPullRequests(this.#scope.clone()),
          isPaused: (org) => githubCircuitIsOpen(this.#admin, org),
          signal: this.#stop.signal,
          log: (event) => this.#log(event),
          onError: (e) => Sentry.captureException(e, this.#scope),
          ...overrides
        });
        if (counts.checked > 0) this.#log({ msg: "seed pull requests checked", ...counts });
      } catch (e) {
        this.#log({ msg: "seed pull request sweep failed", error: describeError(e) });
        Sentry.captureException(e, this.#scope);
      }
    }
  }

  async #readAndStart(queue: QueueName, free: number): Promise<number> {
    // Capture the time BEFORE issuing `read`: PostgreSQL sets `vt = now() + vt` during the RPC,
    // so `readStartedAt + vtMs` is a conservative lower bound on the true lease expiry with no
    // cross-host clock-skew assumption.
    const readStartedAt = Date.now();
    // Bounded, so a hung read cannot stop the loop (and /healthz) from turning.
    const pgmq = this.#admin.schema("pgmq_public");
    const vt = this.#config.visibilityTimeoutSeconds;
    const timeout = AbortSignal.timeout(this.#config.rpcTimeoutMs);
    const { data, error } =
      queue === REPOSITORY_SEED_QUEUE
        ? await pgmq.rpc("seed_worker_read", { p_vt: vt, p_qty: free }).abortSignal(timeout)
        : await pgmq.rpc("read", { queue_name: queue, sleep_seconds: vt, n: free }).abortSignal(timeout);
    if (error) throw error;
    const messages = (data ?? []) as unknown as PgmqMessageRecord<Envelope>[];
    for (const message of messages) {
      // A SIGTERM that landed during the read: this message was claimed but will not run. It
      // comes back after one VT, exactly like one aborted by the drain.
      if (this.#stop.signal.aborted) {
        this.#log({ msg: "read after stop; leaving message for redelivery", msg_id: message.msg_id });
        continue;
      }
      this.#startJob(queue, message, readStartedAt);
    }
    return messages.length;
  }

  #startJob(queue: QueueName, message: PgmqMessageRecord<Envelope>, readStartedAt: number): void {
    const job = new RunningJob(queue, message, readStartedAt);
    this.#jobs.add(job);
    const shadow = queue === HANDOUT_SYNC_QUEUE && message.message?.shadow === true;
    const kind = queue === REPOSITORY_SEED_QUEUE ? "seed" : shadow ? "shadow" : "sync";
    this.#log({ msg: "job started", queue, msg_id: message.msg_id, read_ct: message.read_ct, shadow });

    const deadline = setTimeout(() => {
      this.#log({ msg: "job deadline reached; killing its git children", msg_id: message.msg_id });
      job.abort("deadline");
      // The abort kills git and refuses the job's next GitHub request; a request already in
      // flight finishes. If the job is still running once deadlineSettleMs has passed, fence its
      // database client and stop renewing, so its message comes back after one VT. The job keeps
      // its slot until it actually returns: releasing it early would let this pod run more jobs
      // than HANDOUT_SYNC_CONCURRENCY while the stuck one still holds memory and a request.
      setTimeout(() => {
        if (!this.#jobs.has(job)) return;
        this.#log({
          msg: "job did not settle after its deadline; fencing it, slot held until it returns",
          msg_id: message.msg_id
        });
        job.fence();
        job.stopHeartbeat();
      }, this.#config.deadlineSettleMs);
    }, this.#config.jobDeadlineSeconds * 1000);

    this.#heartbeat(job).catch((e) => {
      this.#log({
        msg: "heartbeat loop failed",
        msg_id: message.msg_id,
        error: e instanceof Error ? e.message : String(e)
      });
    });
    const client = this.#client(() => job.fenced);
    const scope = this.#scope.clone();
    scope.setTag("queue_name", queue);
    scope.setTag("msg_id", String(message.msg_id));
    scope.setTag("read_ct", String(message.read_ct));
    const startedAt = performance.now();
    const run =
      kind === "seed"
        ? this.#runSeed(job, client, scope)
        : kind === "shadow"
          ? this.#runShadow(job, client, scope)
          : this.#runEnvelope(job, client, scope);
    job.settled = run
      .catch((e): string => {
        this.#log({ msg: "job threw", msg_id: message.msg_id, error: e instanceof Error ? e.message : String(e) });
        Sentry.captureException(e, scope);
        return "error";
      })
      .then((outcome) => {
        const seconds = (performance.now() - startedAt) / 1000;
        this.metrics.jobFinished(kind, job.abortReason ? `aborted_${job.abortReason}` : outcome, seconds);
      })
      .finally(() => {
        clearTimeout(deadline);
        this.#releaseJob(job);
      });
  }

  #releaseJob(job: RunningJob): void {
    this.#jobs.delete(job);
    job.release();
    this.#wake.abort();
    void this.#evictIfNeeded();
  }

  /**
   * Renews the job's VT, and a seed's repository lease, every heartbeat until the job releases its
   * slot. The two calls run side by side, so a slow one uses up none of the other's time, and each
   * acts on a refusal as soon as it has one.
   *
   * A renewal that fails or times out is counted and retried at the next beat, unless the VT or the
   * lease would lapse before that beat could land: then the message or the repository is about to
   * go to somebody else, and this job is fenced and aborted rather than run alongside them.
   */
  async #heartbeat(job: RunningJob): Promise<void> {
    const beatMs = this.#config.heartbeatSeconds * 1000;
    const vtMs = this.#config.visibilityTimeoutSeconds * 1000;
    // The read set the VT when PostgreSQL claimed the message, no earlier than readStartedAt;
    // each successful renewal moves it out from before that renewal RPC was sent.
    let vtExpiresAt = job.readStartedAt + vtMs;
    while (!job.heartbeatSignal.aborted) {
      await sleep(beatMs, job.heartbeatSignal);
      if (job.heartbeatSignal.aborted) return;
      const sentAt = Date.now();
      const [claimed] = await Promise.all([this.#renewClaim(job, sentAt + vtMs), this.#renewLease(job, sentAt + vtMs)]);
      if (job.heartbeatSignal.aborted) return;
      // The next beat starts beatMs from now and may itself take rpcTimeoutMs.
      const nextBeatLandsAt = Date.now() + beatMs + this.#config.rpcTimeoutMs;
      if (claimed) vtExpiresAt = sentAt + vtMs;
      else if (nextBeatLandsAt >= vtExpiresAt) {
        this.#giveUp(job, "vt_lapsing", "visibility timeout lapsing without a renewal; fencing the job");
        return;
      }
      if (job.lease && nextBeatLandsAt >= job.lease.expiresAt) {
        this.#loseLease(job, job.lease);
        return;
      }
    }
  }

  /** Fences the job before aborting it, so that nothing it does on the way out reaches the database. */
  #giveUp(job: RunningJob, reason: AbortReason, msg: string, detail: Record<string, unknown> = {}): void {
    this.#log({ msg, msg_id: job.message.msg_id, ...detail });
    job.fence();
    job.abort(reason);
    job.stopHeartbeat();
  }

  /**
   * One VT renewal, with the `read_ct` of this worker's read. False when it failed. An answer of
   * false means the claim is gone: another reader took the message (its `read_ct` moved on), or it
   * left the queue under us. The job is given up at once, since whoever holds or removed the message
   * owns what happens next.
   */
  async #renewClaim(job: RunningJob, expiresAt: number): Promise<boolean> {
    const { msg_id, read_ct } = job.message;
    const vt = this.#config.visibilityTimeoutSeconds;
    let claimed: boolean;
    try {
      const pgmq = this.#admin.schema("pgmq_public");
      const timeout = AbortSignal.timeout(this.#config.rpcTimeoutMs);
      const { data, error } =
        job.queue === REPOSITORY_SEED_QUEUE
          ? await pgmq
              .rpc("seed_worker_set_vt", { p_msg_id: msg_id, p_read_ct: read_ct, p_vt: vt })
              .abortSignal(timeout)
          : await pgmq.rpc("set_vt_if_claimed", { queue_name: job.queue, msg_id, read_ct, vt }).abortSignal(timeout);
      if (error) throw new Error(error.message || error.code || "set_vt_if_claimed failed");
      claimed = data === true;
    } catch (e) {
      if (job.heartbeatSignal.aborted) return false;
      this.metrics.heartbeat("error");
      this.#log({ msg: "heartbeat failed", msg_id, error: describeError(e) });
      return false;
    }
    if (job.heartbeatSignal.aborted) return false;
    if (!claimed) {
      this.metrics.heartbeat("lost");
      this.#giveUp(job, "lost", "message no longer claimed by this read; aborting its job", { read_ct });
      return false;
    }
    this.metrics.heartbeat("ok");
    this.#log({ msg: "heartbeat", msg_id, read_ct, vt_expires_at: new Date(expiresAt).toISOString() });
    return true;
  }

  /** One renewal of a seed's lease. Only a confirmed one moves the lease's expiry. */
  async #renewLease(job: RunningJob, expiresAt: number): Promise<void> {
    const lease = job.lease;
    if (lease === null) return;
    const ttl = this.#config.visibilityTimeoutSeconds;
    let held: boolean;
    try {
      const timeout = AbortSignal.timeout(this.#config.rpcTimeoutMs);
      held = await renewRepositoryLease(this.#admin, lease.repositoryId, lease.ownerToken, ttl, timeout);
    } catch (e) {
      this.#log({ msg: "lease renewal failed", msg_id: job.message.msg_id, error: describeError(e) });
      return;
    }
    // Released, or given up, while the renewal was in flight: the answer means nothing.
    if (job.lease !== lease || job.fenced) return;
    if (!held) return this.#loseLease(job, lease);
    lease.expiresAt = expiresAt;
    this.#holdLease(job, lease);
  }

  /**
   * Sets the job's lease and the timer that gives the job up shortly before that lease expires.
   * The timer waits for no renewal, so one that hangs can't carry a push past the expiry.
   */
  #holdLease(job: RunningJob, lease: SeedLease | null): void {
    clearTimeout(job.leaseDeadline);
    job.lease = lease;
    if (lease === null) return;
    const giveUpAt = lease.expiresAt - leaseSafetyMarginMs(this.#config.visibilityTimeoutSeconds);
    job.leaseDeadline = setTimeout(() => this.#loseLease(job, lease), Math.max(0, giveUpAt - Date.now()));
  }

  /** The lease is gone or about to lapse, and another job may take the repository. */
  #loseLease(job: RunningJob, lease: SeedLease): void {
    if (job.lease !== lease || job.fenced) return;
    this.metrics.heartbeat("lease_lost");
    this.#giveUp(job, "lease_lost", "repository lease lost; aborting its job", { repository_id: lease.repositoryId });
  }

  async #runSeed(job: RunningJob, client: SupabaseClient<Database>, scope: Sentry.Scope): Promise<string> {
    return await runSeedMessage(job.message as SeedMessage, {
      client,
      admin: this.#admin,
      runtime: {
        jobsDir: this.#jobsDir,
        remote: this.testOnly.remote,
        maxRepoKib: this.#config.maxRepoKib,
        gitLog: this.#gitLog,
        onDiskFull: async () => void (await this.#templateCache.evictAllIdle()),
        leaseTtlSeconds: this.#config.visibilityTimeoutSeconds,
        maxReadCount: this.#config.maxReadCount
      },
      signal: job.controller.signal,
      scope,
      onLease: (lease) => this.#holdLease(job, lease),
      beforeSettle: () => job.stopHeartbeat(),
      log: (event) => this.#log(event),
      testOnly: this.testOnly.seed
    });
  }

  /** Returns the job's `outcome` label for `/metrics`. */
  async #runEnvelope(job: RunningJob, client: SupabaseClient<Database>, scope: Sentry.Scope): Promise<string> {
    const { message } = job;
    const envelope = message.message;
    const ok = await processEnvelope(
      client,
      envelope,
      {
        msg_id: message.msg_id,
        // The job's first enqueue, as the edge worker passes it (processOneQueueMessage).
        enqueued_at: envelope?.original_enqueued_at ?? message.enqueued_at,
        read_ct: message.read_ct,
        queue_name: HANDOUT_SYNC_QUEUE,
        max_read_ct: this.#config.maxReadCount,
        // This attempt's own signal, not one looked up by msg_id: a redelivery of the same message
        // running beside a fenced attempt must not lend it a live signal.
        signal: job.controller.signal
      },
      scope
    );
    this.#log({ msg: "job finished", msg_id: message.msg_id, ok, fenced: job.fenced, aborted: job.abortReason });
    // `false` means processEnvelope already requeued, dead-lettered or left the message; only
    // `true` is ours to archive. A fenced client refuses the archive anyway.
    if (ok && !job.fenced) {
      // No renewal may start (or land) once the archive does: a set_vt_if_claimed that finds the
      // message archived returns false, reads as "lost" and would relabel a finished job aborted.
      job.stopHeartbeat();
      const ack = await this.#ack(job, client, scope);
      if (ack === "not_owner") return "ok_not_owner";
      if (ack === "failed") return "ack_failed";
    }
    return ok ? "ok" : "failed";
  }

  /**
   * Archives the job's message with `pgmq_public.handout_worker_ack`, only while it still has the
   * `read_ct` this worker's read gave it. `not_owner` means another reader claimed it after its VT
   * lapsed (or it was archived or cancelled elsewhere): that holder owns it, so it is logged and
   * left alone, never retried.
   */
  async #ack(
    job: RunningJob,
    client: SupabaseClient<Database>,
    scope: Sentry.Scope
  ): Promise<"acked" | "not_owner" | "failed"> {
    const { msg_id, read_ct } = job.message;
    const result = await ackHandoutMessage(client, { msg_id, read_ct }, scope);
    if (result === "not_owner") {
      this.#log({ msg: "ack skipped: message no longer claimed by this read", msg_id, read_ct });
    }
    return result;
  }

  /**
   * A shadow copy: plan only, record, archive. Recorded once per message
   * (`on conflict (msg_id) do nothing`), so a redelivery after a crash between the insert and the
   * archive adds no second row. A failed plan is recorded as the prediction's error and archived,
   * not retried: shadow runs observe the REST path and must not pile up behind it.
   */
  async #runShadow(job: RunningJob, client: SupabaseClient<Database>, scope: Sentry.Scope): Promise<string> {
    const { message } = job;
    const envelope = message.message;
    const args = (envelope?.args ?? {}) as Partial<SyncRepoToHandoutArgs>;
    scope.setTag("shadow", "true");
    // A copy that cannot be recorded (the row needs repository_id and to_sha) or that is not a
    // sync is refused up front: archived and counted, never retried.
    if (
      envelope?.method !== "sync_repo_to_handout" ||
      typeof args.repository_id !== "number" ||
      typeof args.to_sha !== "string"
    ) {
      this.metrics.shadow("rejected");
      this.#log({ msg: "malformed shadow message; archived without a prediction", msg_id: message.msg_id });
      return (await this.#archiveShadow(job, client, scope)) === "failed" ? "ack_failed" : "rejected";
    }
    let prediction: ShadowPrediction;
    if (args.sync_strategy === "fork_merge_upstream") {
      // The REST job merges the fork's upstream through GitHub and opens no template PR, so there
      // is no git-built tree to compare it with.
      prediction = shadowError("skipped: fork_merge_upstream");
    } else if (message.read_ct > this.#config.maxReadCount) {
      prediction = shadowError(
        `read ${message.read_ct} times without finishing (cap ${this.#config.maxReadCount}); the worker was ` +
          `killed mid-plan each time`
      );
    } else {
      prediction = await planRepositoryToHandoutGit({
        repositoryFullName: String(args.repository_full_name),
        templateRepo: String(args.template_repo),
        fromSha: args.from_sha ?? null,
        toSha: args.to_sha,
        syncedRepoSha: args.synced_repo_sha ?? null,
        adminSupabase: client,
        repositoryId: args.repository_id,
        retryCount: envelope.retry_count ?? 0,
        jobId: String(message.msg_id),
        signal: job.controller.signal,
        scope
      });
    }
    const { error } = await client.from("handout_sync_shadow_results").upsert(
      {
        msg_id: message.msg_id,
        repository_id: args.repository_id,
        to_sha: args.to_sha,
        from_sha: args.from_sha ?? null,
        synced_repo_sha: args.synced_repo_sha ?? null,
        ...prediction
      },
      { onConflict: "msg_id", ignoreDuplicates: true }
    );
    if (error) {
      this.metrics.shadow("record_failed");
      // Below the cap, not archived: the message redelivers and the insert is tried again. Past
      // it, archived anyway, so a prediction that can never be stored does not bounce forever.
      if (message.read_ct <= this.#config.maxReadCount) throw error;
      this.#log({
        msg: "shadow prediction could not be recorded; past the read cap, archiving it anyway",
        msg_id: message.msg_id,
        error: error.message
      });
      return (await this.#archiveShadow(job, client, scope)) === "failed" ? "ack_failed" : "record_failed";
    }
    this.metrics.shadow("recorded");
    this.#log({ msg: "shadow recorded", msg_id: message.msg_id, error: prediction.error });
    return (await this.#archiveShadow(job, client, scope)) === "failed" ? "ack_failed" : "recorded";
  }

  async #archiveShadow(
    job: RunningJob,
    client: SupabaseClient<Database>,
    scope: Sentry.Scope
  ): Promise<"acked" | "not_owner" | "failed" | "fenced"> {
    if (job.fenced) return "fenced";
    job.stopHeartbeat();
    return await this.#ack(job, client, scope);
  }

  /**
   * SIGTERM (§3.1): no more reads (the loop has exited), up to the grace for running jobs, then
   * fence, abort and wait for the git children to be reaped. Fenced jobs archive nothing.
   */
  async #drain(): Promise<void> {
    const running = [...this.#jobs.values()];
    this.#log({ msg: "draining", in_flight: running.length, grace_s: this.#config.shutdownGraceSeconds });
    if (running.length > 0) {
      await waitUpTo(Promise.all(running.map((j) => j.released)), this.#config.shutdownGraceSeconds * 1000);
    }
    const left = [...this.#jobs.values()];
    for (const job of left) {
      this.#log({ msg: "shutdown grace over; aborting job without archiving it", msg_id: job.message.msg_id });
      job.fence();
      job.stopHeartbeat();
      job.abort("shutdown");
    }
    if (left.length > 0) {
      await waitUpTo(Promise.all(left.map((j) => j.settled)), SHUTDOWN_ABORT_SETTLE_MS);
    }
    this.#log({ msg: "drained", aborted: left.length });
  }

  /** LRU eviction of cached templates above the configured share of `/work` (§5.1). */
  async #evictIfNeeded(): Promise<void> {
    if (this.#config.workLimitBytes <= 0 || this.#evicting) return;
    this.#evicting = true;
    try {
      const evicted = await this.#templateCache.evictToFit({
        sizeLimitBytes: this.#config.workLimitBytes,
        highWaterFraction: this.#config.workEvictPercent / 100,
        usageBytes: () => directorySizeBytes(this.#config.workDir)
      });
      if (evicted.length > 0) this.#log({ msg: "template cache evicted", evicted: evicted.length });
    } catch (e) {
      this.#log({ msg: "template cache eviction failed", error: e instanceof Error ? e.message : String(e) });
    } finally {
      this.#evicting = false;
    }
  }
}

/** An Error's message, or a PostgREST error object's, for a log line. */
function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

function shadowError(error: string): ShadowPrediction {
  return { predicted_tree: null, predicted_commit_parent: null, unresolved: null, error };
}

// ---------------------------------------------------------------------------------------------
// Process entry
// ---------------------------------------------------------------------------------------------

/**
 * Runs the worker until SIGTERM or SIGINT has drained it, serving `/healthz`, `/readyz` and `/metrics` meanwhile. Returns
 * the process exit code. Tests call this with `testOnly`; the entry point below never does.
 */
export async function runWorker(config: WorkerConfig, testOnly: WorkerTestHooks = {}): Promise<number> {
  const worker = new HandoutSyncWorker(config, testOnly);
  const onSignal = () => worker.stop();
  Deno.addSignalListener("SIGTERM", onSignal);
  Deno.addSignalListener("SIGINT", onSignal);
  const server = Deno.serve({ port: config.metricsPort, hostname: "0.0.0.0", onListen: () => {} }, async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/healthz") {
      const { ok, reason } = worker.healthy();
      return new Response(`${reason}\n`, { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
    }
    if (pathname === "/readyz") {
      const readiness = await worker.readiness();
      return Response.json(readiness, { status: readiness.ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
    }
    if (pathname === "/metrics") {
      // Prometheus sends Accept-Encoding: gzip. Deno.serve did not compress this response on its
      // own (measured, Deno 2.9.5), so it is done here, with Content-Encoding set to match. A
      // body labelled gzip that is not, or the reverse, fails the scrape with "gzip: invalid
      // header" while curl, which does not ask for gzip, sees nothing wrong.
      const body = worker.renderMetrics();
      const headers: Record<string, string> = {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
        "Cache-Control": "no-store",
        Vary: "Accept-Encoding"
      };
      if (/\bgzip\b/i.test(req.headers.get("accept-encoding") ?? "")) {
        const gzipped = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"));
        return new Response(gzipped, { headers: { ...headers, "Content-Encoding": "gzip" } });
      }
      return new Response(body, { headers });
    }
    return new Response("not found\n", { status: 404 });
  });
  try {
    await worker.start();
    await worker.run();
    return 0;
  } finally {
    Deno.removeSignalListener("SIGTERM", onSignal);
    Deno.removeSignalListener("SIGINT", onSignal);
    await server.shutdown();
  }
}

if (import.meta.main) {
  let code = 1;
  try {
    code = await runWorker(configFromEnv());
  } catch (e) {
    console.error("handout-sync-worker failed:", e instanceof Error ? e.message : String(e));
    Sentry.captureException(e);
  }
  await Sentry.flush(2000);
  // Supabase and Redis clients hold timers and sockets that would keep the process alive.
  Deno.exit(code);
}
