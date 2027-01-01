import type { Json } from "https://esm.sh/@supabase/postgrest-js@1.19.2/dist/cjs/select-query-parser/types.js";
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type {
  ArchiveRepoAndLockArgs,
  CreateRepoArgs,
  FetchRepoAnalyticsArgs,
  GitHubAsyncEnvelope,
  GitHubAsyncMethod,
  RerunAutograderArgs,
  SetupAssignmentRepoArgs,
  SyncRepoPermissionsArgs,
  SyncRepoToHandoutArgs,
  SyncTeamArgs
} from "../_shared/GitHubAsyncTypes.ts";
import * as github from "../_shared/GitHubWrapper.ts";
import {
  PrimaryRateLimitError,
  SecondaryRateLimitError,
  NonRetryableGitHubError,
  isGitHubArchivedRepoError,
  missingRepoSourceMessage,
  NonRetryableRepoError,
  NonRetryableUserError,
  RepositoryMissingError,
  RepositoryUnreadableError,
  getCreateContentLimiter
} from "../_shared/GitHubWrapper.ts";
import { getGitProvider, startGradingOn } from "../_shared/GitProvider.ts";
import { beginWorkerRun } from "../_shared/workerRun.ts";
import { resolveAsyncWorkerTuning } from "../_shared/asyncWorkerTuning.ts";
import {
  beginOrgLeaseRun,
  drainOrgLease,
  isolateStartedAtMs,
  type OrgSlotRow,
  type OrgSlotRpc
} from "../_shared/orgLeaseRun.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { syncRepositoryToHandout, TerminalSyncError } from "../_shared/GitHubSyncHelpers.ts";
import { type RecordedSyncPullRequest, syncPullRequestOutcome, syncStart } from "../_shared/syncPullRequestMerge.ts";
import { HANDOUT_SYNC_QUEUE, handoutSyncEngineFor, syncRepositoryToHandoutGit } from "../_shared/gitSync/syncEntry.ts";
import { shouldSkipRealGithubForE2eFixture } from "../_shared/e2eGithubGuard.ts";
import { shouldSendOrgInvitation, siblingInviteTeamSlugs } from "../_shared/orgInviteWindow.ts";
import { serveWithSentryFlush, waitUntilWithSentryFlush } from "../_shared/SentryInit.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { notReadyRequeuePatch, planRepoNotReadyWait } from "../_shared/repoNotReadyPlan.ts";
import { runQueuedRepoCreation } from "../_shared/queuedRepoCreation.ts";
import { findGitHubRepositoryByName, syncQueuedRepoPermissions } from "../_shared/repoPermissionUsernames.ts";
import {
  holdRepositoryLease,
  type LeaseGuard,
  leaseRetryDelaySeconds,
  RepositoryLeaseBusyError,
  RepositoryLeaseLostError,
  withRepositoryLease
} from "../_shared/repositoryGitLease.ts";
import {
  type AssignmentRepoKind,
  AssignmentRepoClaimLostError,
  AssignmentRepoOrgChangedError,
  claimAssignmentRepoSetup,
  recordAssignmentRepoSetupEvent,
  releaseAssignmentRepoSetupClaim,
  setupHandoutRepo,
  setupSolutionRepo
} from "../_shared/assignmentRepoSetup.ts";
// Declare EdgeRuntime for type safety
declare const EdgeRuntime: {
  waitUntil(promise: Promise<unknown>): void;
};

// Guard to prevent multiple concurrent batch handlers per runtime instance
let started = false;

type QueueMessage<T> = {
  msg_id: number;
  read_ct: number;
  vt: string;
  enqueued_at: string;
  message: T;
};

function toMsLatency(enqueuedAt: string): number {
  try {
    const start = new Date(enqueuedAt).getTime();
    const end = Date.now();
    return Math.max(0, end - start);
  } catch {
    return 0;
  }
}

/**
 * The staff-repository setup jobs, and which public.assignment_repo_setup row each one reports to.
 * Null for every other method.
 */
function assignmentRepoSetupTarget(
  envelope: GitHubAsyncEnvelope
): { assignmentId: number; kind: AssignmentRepoKind; generation?: number } | null {
  if (envelope.method !== "setup_handout_repo" && envelope.method !== "setup_solution_repo") return null;
  const args = envelope.args as SetupAssignmentRepoArgs;
  if (typeof args.assignment_id !== "number") return null;
  return {
    assignmentId: args.assignment_id,
    kind: envelope.method === "setup_handout_repo" ? "handout" : "solution",
    generation: typeof args.generation === "number" ? args.generation : undefined
  };
}

/**
 * Which way the handout moved between the revision a repository is on and the revision this job
 * carries.
 *
 * A sync writes the diff `from → to` into the student's repository, so the direction has to be
 * settled before anything is written. Two things deliver a job whose `to_sha` is OLDER than the
 * revision the row already reached: revisions queued close together and processed out of order,
 * and a redelivery after the pgmq visibility timeout of a job whose successor already merged.
 * The only guard was exact equality of the two shas, and that passes both.
 *
 * Handed a `from` newer than `to`, getChangedFiles returns the REVERSE diff, and every file in
 * it matches the handout at the revision the repository is already on, so the conflict guard
 * reads the whole diff as machine-written, skips nothing, the pull request self-merges, and the
 * student's repository is rolled back to the older handout with synced_handout_sha written
 * backwards to match. Nothing downstream can tell that apart from an ordinary sync.
 *
 * The comparison is its own request rather than reading the one getChangedFiles makes: that
 * one is served from a 12-hour Redis cache, so on a cache hit there is no comparison to read.
 *
 * Everything this cannot settle for good reads as forward ("unknown"), and deliberately so: the
 * handout is unreachable, a sha stopped resolving because its history was rewritten, the E2E
 * stub answered in a shape with no status in it. Those repositories sync as they did before this
 * check existed. A guard for a rare ordering fault that can park every repository in a course
 * when it misreads its own input is worse than the fault, so only an answer that MEANS the
 * handout moved the other way stops a sync.
 *
 * A compare that merely FAILED is different, and is "undetermined" instead: a 5xx, a network
 * error, a rate limit. Those say nothing about the shas, and reading them as forward let a stale
 * job through the one guard against it on nothing more than a bad moment at GitHub -- after
 * which getChangedFiles, served from its cache or succeeding on the next request, hands back the
 * reverse diff described above. The caller decides what an undetermined answer is worth. Only a
 * 404 or 422, which is GitHub saying a revision does not resolve, stays "unknown".
 *
 * Which is why "diverged" is not one of them by itself. An instructor who force-pushes or
 * rebases the handout's default branch leaves every repository's recorded revision on a
 * history the new head does not descend from, and GitHub answers "diverged" for a target that
 * is not stale at all but the very revision the assignment is advertising. Reading that as
 * stale archived the job without touching the repository, and every retry reached the same
 * answer: the repository stayed permanently behind, quietly, for as long as the handout kept
 * that history. So a divergent target is checked against `advertisedSha`, the assignment's
 * `latest_template_sha`. If they are the same commit, the handout's history was rewritten and
 * this job carries the current revision; syncing it is the only way the repository ever
 * catches up.
 *
 * That sync is safe to attempt because `getChangedFiles` compares with `...`, the three-dot
 * form, which diffs from the MERGE BASE of the two revisions. Rewritten history changes which
 * commit that is; it does not make the diff a revert of anything the student has, and paths
 * untouched since the merge base are not in it.
 */
async function classifyHandoutDirection(
  templateRepo: string,
  fromSha: string | null,
  toSha: string,
  advertisedSha: string | null,
  scope: Sentry.Scope
): Promise<"forward" | "identical" | "stale" | "rewritten" | "unknown" | "undetermined"> {
  // No recorded revision: the repository has never been synced, so every revision is forward.
  if (!fromSha) return "forward";
  if (fromSha === toSha) return "identical";
  // An E2E repository name carries a per-run `--<suffix>` that exists only in our database, so
  // asking GitHub to compare two revisions of it is neither possible nor meaningful. Same
  // reasoning as getDefaultBranchHeadSha, which skips these for the same reason.
  if (templateRepo.startsWith(github.END_TO_END_REPO_PREFIX)) return "unknown";
  try {
    const octokit = await github.getOctoKit(templateRepo, scope);
    if (!octokit) return "unknown";
    const [owner, repo] = templateRepo.split("/");
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
      owner,
      repo,
      basehead: `${fromSha}...${toSha}`
    });
    // `status` is relative to the base. "behind" is the one answer that establishes this job's
    // revision is OLDER than the one the repository reached; everything else, including a
    // status GitHub adds later, syncs.
    if (data.status === "behind") return "stale";
    // Neither contains the other. Stale only if this is not the revision the assignment is
    // advertising -- see the note above on a force-pushed handout.
    if (data.status === "diverged") return advertisedSha && toSha === advertisedSha ? "rewritten" : "stale";
    if (data.status === "identical") return "identical";
    return "forward";
  } catch (error) {
    console.error(`Could not compare ${fromSha}...${toSha} on ${templateRepo}:`, error);
    Sentry.addBreadcrumb({
      message: `Handout direction undetermined for ${templateRepo} (${fromSha.substring(0, 7)}...${toSha.substring(0, 7)})`,
      level: "warning"
    });
    const status = (error as { status?: unknown } | null)?.status;
    return status === 404 || status === 422 ? "unknown" : "undetermined";
  }
}

const PGMQ_ARCHIVE_MAX_ATTEMPTS = 3;

/**
 * Moves a processed message from the active queue to PGMQ archive.
 * Retries on transient failures. Returns false if the message could still be in the queue (will redeliver after VT).
 */
export async function archiveMessage(
  adminSupabase: SupabaseClient<Database>,
  msgId: number,
  scope: Sentry.Scope,
  queueName: string = "async_calls"
): Promise<boolean> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= PGMQ_ARCHIVE_MAX_ATTEMPTS; attempt++) {
    try {
      const { error } = await adminSupabase.schema("pgmq_public").rpc("archive", {
        queue_name: queueName,
        message_id: msgId
      });

      if (error) {
        lastError = error;
        console.warn(
          `[pgmq] archive attempt ${attempt}/${PGMQ_ARCHIVE_MAX_ATTEMPTS} failed msg_id=${msgId} queue=${queueName}: ${error.message}`
        );
      } else {
        if (attempt > 1) {
          console.log(`[pgmq] archived msg_id=${msgId} queue=${queueName} (after ${attempt} attempts)`);
        } else {
          console.log(`[pgmq] archived msg_id=${msgId} queue=${queueName}`);
        }
        return true;
      }
    } catch (error) {
      lastError = error;
      console.warn(
        `[pgmq] archive attempt ${attempt}/${PGMQ_ARCHIVE_MAX_ATTEMPTS} threw msg_id=${msgId} queue=${queueName}:`,
        error
      );
    }

    if (attempt < PGMQ_ARCHIVE_MAX_ATTEMPTS) {
      const backoffMs = 150 * Math.pow(3, attempt - 1);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }

  const errMsg = lastError instanceof Error ? lastError.message : String(lastError);
  console.error(
    `[pgmq] archive FAILED after ${PGMQ_ARCHIVE_MAX_ATTEMPTS} attempts msg_id=${msgId} queue=${queueName}: ${errMsg}`
  );
  scope.setContext("archive_error", {
    msg_id: msgId,
    queue_name: queueName,
    attempts: PGMQ_ARCHIVE_MAX_ATTEMPTS,
    error_message: errMsg
  });
  scope.setTag("pgmq_archive_failed", "true");
  Sentry.captureException(lastError instanceof Error ? lastError : new Error(String(lastError)), scope);
  return false;
}

function recordMetric(
  adminSupabase: SupabaseClient<Database>,
  params: {
    method: GitHubAsyncMethod;
    status_code: number;
    class_id?: number;
    debug_id?: string;
    enqueued_at?: string;
    log_id?: number;
  },
  scope: Sentry.Scope
) {
  const latency_ms = params.enqueued_at ? toMsLatency(params.enqueued_at) : undefined;

  // Fire-and-forget metric logging - don't let metric failures affect delivery status
  if (params.log_id) {
    // Update existing log record
    const log_result = adminSupabase.schema("public").rpc("update_api_gateway_call", {
      p_log_id: params.log_id,
      p_status_code: params.status_code,
      p_latency_ms: latency_ms
    });
    // Detached: gateway-call logging must not add latency to the call it logs.
    // Flushed after it settles, since nothing else will be alive to do it.
    waitUntilWithSentryFlush(
      log_result.then((result) => {
        if (result.error) {
          console.error(result.error);
          Sentry.captureException(result.error, scope);
        }
      })
    );
  } else {
    // Create new log record (fallback for backward compatibility)
    const log_result = adminSupabase.schema("public").rpc("log_api_gateway_call", {
      p_method: params.method,
      p_status_code: params.status_code,
      p_class_id: params.class_id,
      p_debug_id: params.debug_id,
      p_message_processed_at: new Date().toISOString(),
      p_latency_ms: latency_ms
    });
    // Detached: gateway-call logging must not add latency to the call it logs.
    // Flushed after it settles, since nothing else will be alive to do it.
    waitUntilWithSentryFlush(
      log_result.then((result) => {
        if (result.error) {
          console.error(result.error);
          Sentry.captureException(result.error, scope);
        }
      })
    );
  }
}

function parseRetryAfterSeconds(error: unknown): number | undefined {
  const err = error as {
    response?: { headers?: Record<string, string> };
    headers?: Record<string, string>;
    message?: string;
  };
  const headers = err?.response?.headers || (err as { headers?: Record<string, string> })?.headers;
  const retryAfter = headers?.["retry-after"] || headers?.["Retry-After"];
  if (retryAfter) {
    const seconds = parseInt(String(retryAfter), 10);
    if (!isNaN(seconds) && seconds >= 0) return seconds;
  }
  // If structured SecondaryRateLimitError with retryAfter, use it
  if (
    (error instanceof SecondaryRateLimitError || error instanceof PrimaryRateLimitError) &&
    typeof (error as { retryAfter?: number }).retryAfter === "number"
  ) {
    return (error as { retryAfter?: number }).retryAfter;
  }
  return undefined;
}

function isSecondaryRateLimit(error: unknown): boolean {
  return error instanceof SecondaryRateLimitError;
}

function isPrimaryRateLimit(error: unknown): boolean {
  return error instanceof PrimaryRateLimitError;
}

function getHeaders(error: unknown): Record<string, string> | undefined {
  const err = error as { response?: { headers?: Record<string, string> } };
  const h = err?.response?.headers;
  if (!h) return undefined;
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) lower[k.toLowerCase()] = String(v);
  return lower;
}

function detectRateLimitType(error: unknown): {
  type: "secondary" | "primary" | "extreme" | null;
  retryAfter?: number;
  installationId?: string;
} {
  if (isSecondaryRateLimit(error)) return { type: "secondary", retryAfter: parseRetryAfterSeconds(error) };
  if (isPrimaryRateLimit(error)) return { type: "primary", retryAfter: parseRetryAfterSeconds(error) };
  const err = error as { status?: number; message?: string; name?: string };
  const status = typeof err?.status === "number" ? err.status : undefined;
  const headers = getHeaders(error);
  const retryAfter = headers ? parseInt(headers["retry-after"] || "", 10) : NaN;
  const remaining = headers ? parseInt(headers["x-ratelimit-remaining"] || "", 10) : NaN;
  const msg = (err?.message || "").toLowerCase();

  // Handle AggregateError from Octokit - "API rate limit exceeded for installation ID XYZ"
  if (
    err?.name === "AggregateError" ||
    (err?.message && err.message.toLowerCase().includes("api rate limit exceeded for installation id"))
  ) {
    const installationMatch = err.message?.match(/installation id (\d+)/i);
    const installationId = installationMatch ? installationMatch[1] : undefined;
    return { type: "secondary", retryAfter: 60, installationId };
  }

  if (status === 429) return { type: "secondary", retryAfter: isNaN(retryAfter) ? undefined : retryAfter };
  if (status === 403) {
    if (
      !isNaN(retryAfter) &&
      (isNaN(remaining) || remaining > 0 || msg.includes("secondary rate limit") || msg.includes("abuse"))
    ) {
      return { type: "secondary", retryAfter };
    }
    if (!isNaN(remaining) && remaining === 0) {
      return { type: "extreme", retryAfter: isNaN(retryAfter) ? undefined : retryAfter };
    }
  }
  return { type: null };
}

function computeBackoffSeconds(baseSeconds: number | undefined, retryCount: number): number {
  const base = Math.max(5, baseSeconds ?? 60);
  const exp = Math.min(6, Math.max(0, retryCount));
  const backoff = Math.min(900, base * Math.pow(2, exp));
  const jitter = Math.floor(Math.random() * Math.floor(backoff / 4));
  return backoff + jitter;
}

/**
 * Options for a requeue that is not a failure retry.
 *
 * `incrementRetryCount` defaults to TRUE so every existing caller keeps its behaviour; only the
 * readiness ladder passes false, because a deferral must not spend the failure budget the
 * circuit-breaker and exception paths share. See `not_ready_count` on GitHubAsyncEnvelope.
 */
interface RequeueOptions {
  incrementRetryCount?: boolean;
  patch?: Partial<GitHubAsyncEnvelope>;
}

/**
 * Retire a message whose REPLACEMENT has already been enqueued: archive it, and if archiving is
 * exhausted, delete it.
 *
 * WHY A FALLBACK AND NOT JUST `archiveMessage`. Once a replacement is on the queue, the original is a
 * duplicate, and leaving it live FORKS THE JOB: it reappears at its visibility timeout carrying the
 * OLD `not_ready_count`, sends a second replacement from that stale count, and now two chains
 * advance independently — each able to fork again. `sync_repo_permissions` is a reconcile so the
 * duplicate GitHub work is not corrupting, but the queue pressure and duplicate DLQ records
 * compound, and the whole point of the ladder is to stop one message multiplying its own cost.
 *
 * `delete` is a genuinely different failure surface from `archive`, not a retry of it: archive INSERTS
 * into the archive table and then removes from the queue, so it fails on anything wrong with that
 * table — bloat, a partition problem, a permission change — while delete only removes. That makes it
 * worth trying when archive has already spent its three attempts, and it is why this is a fallback
 * rather than a fourth attempt at the same call.
 *
 * Losing the archive ROW is an acceptable price for not forking the job: the archive table is
 * forensics, and pgmq.a_async_calls is where this whole investigation's measurements came from, so
 * the loss is recorded loudly rather than swallowed.
 *
 * Returns false only if BOTH failed, in which case the fork is live and the report says so.
 */
async function retireReplacedMessage(
  adminSupabase: SupabaseClient<Database>,
  msgId: number,
  scope: Sentry.Scope,
  queueName: string
): Promise<boolean> {
  if (await archiveMessage(adminSupabase, msgId, scope, queueName)) return true;
  const { error } = await adminSupabase.schema("pgmq_public").rpc("delete", {
    queue_name: queueName,
    message_id: msgId
  });
  if (!error) {
    console.warn(
      `[pgmq] archive exhausted for msg_id=${msgId} queue=${queueName}; DELETED instead to avoid forking the job (archive row lost)`
    );
    const s = scope.clone();
    s.setLevel("warning");
    s.setContext("archive_fallback_delete", { msg_id: msgId, queue_name: queueName });
    Sentry.captureMessage("github-async-worker: archive exhausted, deleted the replaced message instead", s);
    return true;
  }
  console.error(
    `[pgmq] could NOT retire replaced msg_id=${msgId} queue=${queueName} (archive and delete both failed) — its replacement is already queued, so this job is now FORKED`
  );
  const s = scope.clone();
  s.setLevel("error");
  s.setContext("retire_failed_job_forked", {
    msg_id: msgId,
    queue_name: queueName,
    delete_error: error.message
  });
  Sentry.captureMessage("github-async-worker: replaced message could not be retired; job is forked", s);
  return false;
}

/** How often a job that lost its repository's lease runs again before it is dead-lettered. */
const MAX_LEASE_LOST_RETRIES = 5;

/** The copy a requeue sends: the envelope, patched, with `retry_count` bumped unless told not to. */
function replacementEnvelope(envelope: GitHubAsyncEnvelope, opts: RequeueOptions): GitHubAsyncEnvelope {
  return {
    ...envelope,
    ...(opts.patch ?? {}),
    retry_count: (envelope.retry_count ?? 0) + (opts.incrementRetryCount === false ? 0 : 1)
  };
}

/**
 * Send a delayed copy of this envelope, and say whether it actually went.
 *
 * The boolean is load-bearing. Every caller archives the original message after requeueing,
 * which is only correct if a replacement exists: this used to report the send error to Sentry
 * and return normally, so a failed `pgmq_public.send` left the caller archiving the one copy
 * of the work and reporting the message complete. The job was gone -- no retry, no dead
 * letter, nothing on the row to say so. Leaving the original UNARCHIVED instead costs one
 * redelivery after the visibility timeout, which is what the queue is for, and `read_ct`'s
 * poison limit still bounds it.
 */
async function requeueWithDelay(
  adminSupabase: SupabaseClient<Database>,
  envelope: GitHubAsyncEnvelope,
  delaySeconds: number,
  scope: Sentry.Scope,
  queueName: string = "async_calls",
  opts: RequeueOptions = {}
): Promise<boolean> {
  const newEnvelope = replacementEnvelope(envelope, opts);
  const result = await adminSupabase.schema("pgmq_public").rpc("send", {
    queue_name: queueName,
    message: newEnvelope as unknown as Json,
    sleep_seconds: delaySeconds
  });
  if (result.error) {
    scope.setContext("requeue_error", { error_message: result.error.message, delay_seconds: delaySeconds });
    scope.setTag("requeue_failed", "true");
    Sentry.captureException(result.error, scope);
    return false;
  }
  return true;
}

/**
 * The dead-letter queue for a message read from `queueName`. `handout_sync` has its own, so the
 * git worker's poison messages stay with the worker that can replay them (migration
 * 20261222130000). Every other queue, `async_calls_low_priority` included, keeps `async_calls_dlq`.
 */
export function deadLetterQueueFor(queueName: string | undefined): "async_calls_dlq" | "handout_sync_dlq" {
  return queueName === HANDOUT_SYNC_QUEUE ? "handout_sync_dlq" : "async_calls_dlq";
}

/**
 * A `handout_sync` delivery, named by the `read_ct` its read gave it. Every ack, requeue and
 * dead-letter of such a message goes through the claim-checked `pgmq_public.handout_worker_*`
 * functions (migration 20261222130000), which act only while the message still has this
 * `read_ct`. A worker that stalled past its VT and lost the message to another reader therefore
 * cannot archive, requeue or dead-letter the new holder's delivery.
 */
export interface HandoutClaim {
  msg_id: number;
  read_ct: number;
}

/**
 * The claim to check, or null for every other queue (and for a `handout_sync` message without a
 * `read_ct`, which only a caller outside the worker could produce): those keep the unclaimed
 * `archive` / `send` calls exactly as before.
 */
export function handoutClaimFor(queueName: string, meta: { msg_id: number; read_ct?: number }): HandoutClaim | null {
  return queueName === HANDOUT_SYNC_QUEUE && typeof meta.read_ct === "number"
    ? { msg_id: meta.msg_id, read_ct: meta.read_ct }
    : null;
}

function logClaimLost(action: "ack" | "requeue" | "dead-letter", claim: HandoutClaim, scope: Sentry.Scope): void {
  console.warn(
    `[pgmq] ${action} skipped for msg_id=${claim.msg_id} queue=${HANDOUT_SYNC_QUEUE}: read_ct=${claim.read_ct} no ` +
      `longer holds it (another reader claimed it, or it left the queue); leaving it to its holder`
  );
  scope.setTag("handout_claim_lost", action);
}

/**
 * Archives a `handout_sync` message with `pgmq_public.handout_worker_ack`, only while `claim`
 * still holds it. Retried like `archiveMessage` on a failed call; a retry after an ack whose
 * response was lost answers `not_owner`, which is the truth (the message is archived).
 *
 * `"not_owner"` is not an error: another reader holds the message, or it was archived or
 * cancelled elsewhere, and whoever did that owns what happens next.
 */
export async function ackHandoutMessage(
  adminSupabase: SupabaseClient<Database>,
  claim: HandoutClaim,
  scope: Sentry.Scope
): Promise<"acked" | "not_owner" | "failed"> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= PGMQ_ARCHIVE_MAX_ATTEMPTS; attempt++) {
    try {
      const { data, error } = await adminSupabase.schema("pgmq_public").rpc("handout_worker_ack", {
        p_msg_id: claim.msg_id,
        p_read_ct: claim.read_ct
      });
      if (error) {
        lastError = error;
        console.warn(
          `[pgmq] handout_worker_ack attempt ${attempt}/${PGMQ_ARCHIVE_MAX_ATTEMPTS} failed msg_id=${claim.msg_id}: ${error.message}`
        );
      } else if (data === "not_owner") {
        logClaimLost("ack", claim, scope);
        return "not_owner";
      } else {
        console.log(`[pgmq] archived msg_id=${claim.msg_id} queue=${HANDOUT_SYNC_QUEUE} read_ct=${claim.read_ct}`);
        return "acked";
      }
    } catch (error) {
      lastError = error;
      console.warn(
        `[pgmq] handout_worker_ack attempt ${attempt}/${PGMQ_ARCHIVE_MAX_ATTEMPTS} threw msg_id=${claim.msg_id}:`,
        error
      );
    }
    if (attempt < PGMQ_ARCHIVE_MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 150 * Math.pow(3, attempt - 1)));
    }
  }
  const errMsg =
    lastError instanceof Error ? lastError.message : String((lastError as { message?: unknown })?.message ?? lastError);
  console.error(`[pgmq] handout_worker_ack FAILED msg_id=${claim.msg_id}: ${errMsg}`);
  scope.setContext("archive_error", {
    msg_id: claim.msg_id,
    read_ct: claim.read_ct,
    queue_name: HANDOUT_SYNC_QUEUE,
    attempts: PGMQ_ARCHIVE_MAX_ATTEMPTS,
    error_message: errMsg
  });
  scope.setTag("pgmq_archive_failed", "true");
  Sentry.captureException(lastError instanceof Error ? lastError : new Error(errMsg), scope);
  return "failed";
}

/**
 * Archives a message `processEnvelope` is finished with: claim-checked on `handout_sync`
 * (`ackHandoutMessage`), `archiveMessage` everywhere else.
 */
async function ackMessage(
  adminSupabase: SupabaseClient<Database>,
  meta: { msg_id: number; read_ct?: number },
  scope: Sentry.Scope,
  queueName: string
): Promise<void> {
  const claim = handoutClaimFor(queueName, meta);
  if (claim) await ackHandoutMessage(adminSupabase, claim, scope);
  else await archiveMessage(adminSupabase, meta.msg_id, scope, queueName);
}

/**
 * Sends a delayed replacement and archives the original, the pattern every retry path uses.
 * Without a claim: `requeueWithDelay`, then `archiveMessage` only if the send went (see
 * `requeueWithDelay`). With one: `pgmq_public.handout_worker_requeue`, which does both in one
 * transaction while the claim still holds the message, and neither otherwise.
 *
 * Either way the original is no longer the caller's to archive, so a `processEnvelope` path that
 * calls this returns false.
 */
async function requeueAndArchive(
  adminSupabase: SupabaseClient<Database>,
  envelope: GitHubAsyncEnvelope,
  delaySeconds: number,
  scope: Sentry.Scope,
  queueName: string,
  meta: { msg_id: number; read_ct?: number },
  opts: RequeueOptions = {}
): Promise<void> {
  const claim = handoutClaimFor(queueName, meta);
  if (!claim) {
    if (await requeueWithDelay(adminSupabase, envelope, delaySeconds, scope, queueName, opts)) {
      await archiveMessage(adminSupabase, meta.msg_id, scope, queueName);
    }
    return;
  }
  const { data, error } = await adminSupabase.schema("pgmq_public").rpc("handout_worker_requeue", {
    p_msg_id: claim.msg_id,
    p_read_ct: claim.read_ct,
    p_message: replacementEnvelope(envelope, opts) as unknown as Json,
    p_delay: delaySeconds
  });
  if (error) {
    // Nothing changed: the original redelivers after its VT, as an unarchived one always has.
    scope.setContext("requeue_error", { error_message: error.message, delay_seconds: delaySeconds });
    scope.setTag("requeue_failed", "true");
    Sentry.captureException(error, scope);
    return;
  }
  if (data === "not_owner") logClaimLost("requeue", claim, scope);
}

/**
 * Dead-letters a message and archives it. Without a claim: `sendToDeadLetterQueue`, then
 * `archiveMessage` only if that worked. With one: `handout_worker_dead_letter`, atomic and
 * claim-checked (see `deadLetter`). Returns `"failed"` only when the original is still on the queue
 * because the dead-letter did not happen; the caller logs that.
 */
async function deadLetterAndArchive(
  adminSupabase: SupabaseClient<Database>,
  envelope: GitHubAsyncEnvelope,
  meta: { msg_id: number; enqueued_at: string; read_ct?: number; queue_name?: string },
  error: unknown,
  scope: Sentry.Scope,
  queueName: string,
  setupFence?: { claimToken?: string | null; expectedGeneration?: number | null; incrementFailures?: boolean }
): Promise<"dead_lettered" | "failed" | "not_owner"> {
  const claim = handoutClaimFor(queueName, meta);
  if (!claim) {
    const dlqSuccess = await sendToDeadLetterQueue(adminSupabase, envelope, meta, error, scope, setupFence);
    if (!dlqSuccess) return "failed";
    await archiveMessage(adminSupabase, meta.msg_id, scope, queueName);
    return "dead_lettered";
  }
  const outcome = await deadLetter(adminSupabase, envelope, meta, error, scope, claim, setupFence);
  return outcome === "sent" ? "dead_lettered" : outcome;
}

async function sendToDeadLetterQueue(
  adminSupabase: SupabaseClient<Database>,
  envelope: GitHubAsyncEnvelope,
  meta: { msg_id: number; enqueued_at: string; queue_name?: string },
  error: unknown,
  scope: Sentry.Scope,
  setupFence?: { claimToken?: string | null; expectedGeneration?: number | null; incrementFailures?: boolean }
): Promise<boolean> {
  return (await deadLetter(adminSupabase, envelope, meta, error, scope, null, setupFence)) === "sent";
}

/**
 * `sendToDeadLetterQueue`'s body. With a `claim` (a `handout_sync` message read by the
 * handout-sync worker), the queue send is `pgmq_public.handout_worker_dead_letter`, which sends to
 * `handout_sync_dlq` AND archives the original in one transaction, and only while the message
 * still has the claim's `read_ct`. So:
 *
 * - `"not_owner"`: another reader holds the message now, or it left the queue. Nothing was sent
 *   or archived, and the tracking row is not written.
 * - `"sent"` with a claim: the message is dead-lettered and already archived. A tracking-row
 *   failure is still reported, but no longer turns the result into `"failed"`: the original is
 *   gone, so leaving it "unarchived" for a retry is no longer possible.
 * - `"failed"`: nothing changed on the queue (or, without a claim, as before: the send or the
 *   tracking row failed and the caller leaves the original unarchived).
 */
async function deadLetter(
  adminSupabase: SupabaseClient<Database>,
  envelope: GitHubAsyncEnvelope,
  meta: { msg_id: number; enqueued_at: string; queue_name?: string },
  error: unknown,
  scope: Sentry.Scope,
  claim: HandoutClaim | null,
  setupFence?: { claimToken?: string | null; expectedGeneration?: number | null; incrementFailures?: boolean }
): Promise<"sent" | "failed" | "not_owner"> {
  const errorMessage = error instanceof Error ? error.message : String(error);
  const errorType = error instanceof Error ? error.constructor.name : "Unknown";
  const retryCount = envelope.retry_count ?? 0;

  // Send to DLQ queue
  try {
    const dlqResult = claim
      ? await adminSupabase.schema("pgmq_public").rpc("handout_worker_dead_letter", {
          p_msg_id: claim.msg_id,
          p_read_ct: claim.read_ct,
          p_message: envelope as unknown as Json
        })
      : await adminSupabase.schema("pgmq_public").rpc("send", {
          queue_name: deadLetterQueueFor(meta.queue_name),
          message: envelope as unknown as Json,
          sleep_seconds: 0
        });
    if (claim && !dlqResult.error && dlqResult.data === "not_owner") {
      logClaimLost("dead-letter", claim, scope);
      return "not_owner";
    }
    if (dlqResult.error) {
      scope.setContext("dlq_send_error", {
        error_message: dlqResult.error.message,
        original_msg_id: meta.msg_id
      });
      Sentry.captureException(dlqResult.error, scope);
      // Log to Sentry with comprehensive context before returning
      scope.setTag("dlq", "true");
      scope.setTag("retry_count", String(retryCount));
      scope.setContext("dead_letter_queue", {
        original_msg_id: meta.msg_id,
        method: envelope.method,
        retry_count: retryCount,
        error_message: errorMessage,
        error_type: errorType,
        enqueued_at: meta.enqueued_at,
        class_id: envelope.class_id,
        debug_id: envelope.debug_id,
        log_id: envelope.log_id
      });
      Sentry.captureMessage(
        `Failed to send message to dead letter queue after ${retryCount} retries: ${envelope.method}`,
        {
          level: "error",
          tags: {
            dlq: "true",
            method: envelope.method,
            retry_count: String(retryCount)
          }
        }
      );
      return "failed";
    }
  } catch (e) {
    scope.setContext("dlq_send_exception", {
      error_message: e instanceof Error ? e.message : String(e),
      original_msg_id: meta.msg_id
    });
    Sentry.captureException(e, scope);
    // Log to Sentry with comprehensive context before returning
    scope.setTag("dlq", "true");
    scope.setTag("retry_count", String(retryCount));
    scope.setContext("dead_letter_queue", {
      original_msg_id: meta.msg_id,
      method: envelope.method,
      retry_count: retryCount,
      error_message: errorMessage,
      error_type: errorType,
      enqueued_at: meta.enqueued_at,
      class_id: envelope.class_id,
      debug_id: envelope.debug_id,
      log_id: envelope.log_id
    });
    Sentry.captureMessage(
      `Failed to send message to dead letter queue after ${retryCount} retries: ${envelope.method}`,
      {
        level: "error",
        tags: {
          dlq: "true",
          method: envelope.method,
          retry_count: String(retryCount)
        }
      }
    );
    return "failed";
  }

  // Record in DLQ tracking table
  try {
    const queryBuilder = adminSupabase.from("async_worker_dlq_messages" as never);
    const { error: insertError } = await queryBuilder.insert({
      original_msg_id: meta.msg_id,
      method: envelope.method,
      envelope: envelope as unknown as Json,
      error_message: errorMessage,
      error_type: errorType,
      retry_count: retryCount,
      last_error_context: {
        error_message: errorMessage,
        error_type: errorType,
        enqueued_at: meta.enqueued_at,
        failed_at: new Date().toISOString()
      } as unknown as Json,
      class_id: envelope.class_id,
      debug_id: envelope.debug_id,
      log_id: envelope.log_id
    });

    if (insertError) {
      scope.setContext("dlq_table_insert_error", {
        error_message: insertError.message,
        original_msg_id: meta.msg_id
      });
      Sentry.captureException(insertError, scope);
      // Log to Sentry with comprehensive context before returning
      scope.setTag("dlq", "true");
      scope.setTag("retry_count", String(retryCount));
      scope.setContext("dead_letter_queue", {
        original_msg_id: meta.msg_id,
        method: envelope.method,
        retry_count: retryCount,
        error_message: errorMessage,
        error_type: errorType,
        enqueued_at: meta.enqueued_at,
        class_id: envelope.class_id,
        debug_id: envelope.debug_id,
        log_id: envelope.log_id
      });
      Sentry.captureMessage(
        `Failed to insert message into DLQ tracking table after ${retryCount} retries: ${envelope.method}`,
        {
          level: "error",
          tags: {
            dlq: "true",
            method: envelope.method,
            retry_count: String(retryCount)
          }
        }
      );
      return claim ? "sent" : "failed";
    }
  } catch (e) {
    scope.setContext("dlq_table_insert_exception", {
      error_message: e instanceof Error ? e.message : String(e),
      original_msg_id: meta.msg_id
    });
    Sentry.captureException(e, scope);
    // Log to Sentry with comprehensive context before returning
    scope.setTag("dlq", "true");
    scope.setTag("retry_count", String(retryCount));
    scope.setContext("dead_letter_queue", {
      original_msg_id: meta.msg_id,
      method: envelope.method,
      retry_count: retryCount,
      error_message: errorMessage,
      error_type: errorType,
      enqueued_at: meta.enqueued_at,
      class_id: envelope.class_id,
      debug_id: envelope.debug_id,
      log_id: envelope.log_id
    });
    Sentry.captureMessage(
      `Failed to insert message into DLQ tracking table after ${retryCount} retries: ${envelope.method}`,
      {
        level: "error",
        tags: {
          dlq: "true",
          method: envelope.method,
          retry_count: String(retryCount)
        }
      }
    );
    return claim ? "sent" : "failed";
  }

  // Log to Sentry with comprehensive context
  scope.setTag("dlq", "true");
  scope.setTag("retry_count", String(retryCount));
  scope.setContext("dead_letter_queue", {
    original_msg_id: meta.msg_id,
    method: envelope.method,
    retry_count: retryCount,
    error_message: errorMessage,
    error_type: errorType,
    enqueued_at: meta.enqueued_at,
    class_id: envelope.class_id,
    debug_id: envelope.debug_id,
    log_id: envelope.log_id
  });

  Sentry.captureMessage(`Message sent to dead letter queue after ${retryCount} retries: ${envelope.method}`, {
    level: "error",
    tags: {
      dlq: "true",
      method: envelope.method,
      retry_count: String(retryCount)
    }
  });

  // A dead-lettered setup job is the end of its automatic retries: put the row in front of the
  // instructor as failed, with the reason, so the Retry button appears. Fenced by per-execution
  // claimToken (when acquired) and setup generation so a pre-claim failure or stale execution
  // never clears another live runner's claim.
  const setupTarget = assignmentRepoSetupTarget(envelope);
  if (setupTarget) {
    const claimToken = setupFence?.claimToken ?? null;
    const outcome = await recordAssignmentRepoSetupEvent(
      adminSupabase,
      {
        assignmentId: setupTarget.assignmentId,
        kind: setupTarget.kind,
        event: "gave_up",
        error: errorMessage,
        claimToken,
        expectedGeneration: setupFence?.expectedGeneration ?? setupTarget.generation ?? null,
        incrementFailures: setupFence?.incrementFailures ?? false
      },
      scope
    );
    if (outcome === "error" && claimToken) {
      // The job is already in the DLQ, so holding the message back would only rerun a job that
      // has finished failing. Release only this execution's claim (by claimToken): with no live
      // claim and the job in the DLQ, reconcile_assignment_repo_setup marks the row failed on its
      // next tick.
      await releaseAssignmentRepoSetupClaim(
        adminSupabase,
        { assignmentId: setupTarget.assignmentId, kind: setupTarget.kind, claimToken },
        scope
      );
    }
  }

  return "sent";
}

async function recordGitHubAsyncError(
  adminSupabase: SupabaseClient<Database>,
  org: string,
  method: GitHubAsyncMethod,
  error: unknown,
  scope: Sentry.Scope
) {
  try {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorData = {
      method,
      error_message: errorMessage,
      error_type: error instanceof Error ? error.constructor.name : "Unknown"
    };

    await adminSupabase.schema("public").rpc("record_github_async_error", {
      p_org: org,
      p_method: method,
      p_error_data: errorData as unknown as Json
    });
  } catch (e) {
    scope.setContext("error_recording_failed", {
      original_error: error instanceof Error ? error.message : String(error),
      recording_error: e instanceof Error ? e.message : String(e)
    });
    Sentry.captureException(e, scope);
  }
}

async function checkAndTripErrorCircuitBreaker(
  adminSupabase: SupabaseClient<Database>,
  org: string,
  method: GitHubAsyncMethod,
  scope: Sentry.Scope
): Promise<boolean> {
  try {
    const result = await adminSupabase.schema("public").rpc("check_github_error_threshold", {
      p_org: org,
      p_threshold: 5,
      p_window_minutes: 5
    });

    if (result.error) {
      Sentry.captureException(result.error, scope);
      return false;
    }

    const errorCount = result.data as number;
    if (errorCount >= 20) {
      // Trip the circuit breaker for 8 hours - scoped to this method
      const circuitKey = `${org}:${method}`;
      const tripResult = await adminSupabase.schema("public").rpc("open_github_circuit", {
        p_scope: "org_method",
        p_key: circuitKey,
        p_event: "error_threshold",
        p_retry_after_seconds: 28800, // 8 hours
        p_reason: `Error threshold exceeded for ${method}: ${errorCount} errors in 5 minutes`
      });
      Sentry.captureMessage(`Opened BIG circuit breaker for ${method}`);

      if (!tripResult.error) {
        // Log special error to Sentry
        scope.setTag("circuit_breaker_reason", "error_threshold");
        scope.setContext("error_threshold_breach", {
          org,
          method,
          error_count: errorCount,
          window_minutes: 5,
          circuit_duration_hours: 8
        });

        Sentry.captureMessage(
          `GitHub async worker circuit breaker tripped for org ${org} method ${method}: error threshold exceeded. Circuit open for 8 hours.`,
          {
            level: "error"
          }
        );

        return true;
      }
    }

    return false;
  } catch (e) {
    scope.setContext("circuit_check_error", {
      org,
      method,
      error_message: e instanceof Error ? e.message : String(e)
    });
    Sentry.captureException(e, scope);
    return false;
  }
}

/**
 * Maximum pgmq `read_ct` (number of times a message has been made visible and consumed)
 * before we treat the message as poison and DLQ it. This is distinct from `retry_count`
 * (which only increments via `requeueWithDelay`); a message that keeps getting read but
 * neither archived nor explicitly requeued — e.g. because the Edge Function isolate is
 * killed mid-handler by a memory limit — has its `read_ct` climb without bound.
 */
const PGMQ_MAX_READ_CT = 10;

/**
 * `onInvitationStillPending` for reinviteToOrgTeam: move this enrollment's `invitation_date` back to
 * the invitation GitHub actually holds.
 *
 * The membership sweep stamps `invitation_date` at enqueue time and reconsiders the role only once
 * that stamp is a staleness period old. When the worker then finds an older invitation still
 * pending and sends nothing, the stamp is a week later than the invitation the student holds, so
 * the sweep would come back a week after that invitation expired. Rewinding it makes the sweep
 * return on the next hourly pass after the real invitation lapses.
 *
 * Only ever moves the date EARLIER (`gt`), so it cannot undo a newer invitation's stamp from the
 * `member_invited` webhook. A failed write is reported and swallowed: the team sync this envelope
 * exists for must still run, and the cost of a miss is the old one-week delay.
 */
function rewindInvitationDate(
  adminSupabase: SupabaseClient<Database>,
  classId: number,
  userId: string,
  roles: Database["public"]["Enums"]["app_role"][],
  scope: Sentry.Scope
): (createdAt: string) => Promise<void> {
  return async (createdAt: string) => {
    const { error } = await adminSupabase
      .from("user_roles")
      .update({ invitation_date: createdAt })
      .eq("class_id", classId)
      .eq("user_id", userId)
      .in("role", roles)
      .gt("invitation_date", createdAt);
    if (error) {
      scope.setContext("invitation_date_rewind", { class_id: classId, user_id: userId, created_at: createdAt });
      Sentry.captureException(error, scope);
    }
  };
}

/**
 * `additionalTeamSlugs` for reinviteToOrgTeam: the teams of this user's other live, unconfirmed,
 * not self-departed enrollments in classes sharing `org`, so a fresh invitation (notably one replacing a lapsed
 * invitation that carried them) does not strand those enrollments. See siblingInviteTeamSlugs.
 *
 * A failed read THROWS, so the envelope retries. Answering "no siblings" would send a partial
 * invitation, and its `member_invited` webhook stamps invitation_date for every class in the org,
 * hiding the omitted enrollments from the sweep for a week.
 *
 * The org is matched case-insensitively, like classes_unique_github_org_slug: GitHub org names are.
 */
function siblingTeamSlugs(
  adminSupabase: SupabaseClient<Database>,
  org: string,
  classId: number,
  userId: string,
  scope: Sentry.Scope
): () => Promise<string[]> {
  return async () => {
    const { data, error } = await adminSupabase
      .from("user_roles")
      .select(
        "role, disabled, github_org_confirmed, github_org_left_at, classes!inner(id, slug, github_org, is_demo, archived, start_date, end_date)"
      )
      .eq("user_id", userId)
      .eq("disabled", false)
      // A sibling the user left themselves stays out, like the per-class lookups in processEnvelope.
      // siblingInviteTeamSlugs checks the same marker, so the rule holds for any caller.
      .is("github_org_left_at", null)
      .ilike("classes.github_org", org)
      .neq("class_id", classId);
    if (error) throw error;
    return siblingInviteTeamSlugs(data ?? [], org, classId);
  };
}

/**
 * The GitHub usernames that should be on a class's student or staff team.
 *
 * One RPC, deliberately, because syncTeam is SUBTRACTIVE — it removes every current team member
 * absent from this list — which makes the read's consistency a correctness property. Reading the
 * roster across several requests, by offset or by key, gives each page its own snapshot: a student
 * who accepts their invitation midway is read as unconfirmed in an early page and missing from the
 * list, while the webhook has since confirmed them and GitHub has added them to the team. syncTeam
 * removes them, and because the role now reads confirmed, neither the sweep nor the alert will ever
 * reconsider it — a silent, permanent loss of access. The function also returns an array rather
 * than rows, which keeps PostgREST's max_rows ceiling from truncating a large class into the same
 * subtractive damage.
 */
async function fetchIntendedTeamUsernames(
  adminSupabase: SupabaseClient<Database>,
  classId: number,
  kind: "student" | "staff"
): Promise<string[]> {
  const { data, error } = await adminSupabase.rpc("class_team_member_usernames", {
    p_class_id: classId,
    p_kind: kind
  });
  if (error) throw error;
  return (data ?? []).filter((u): u is string => Boolean(u));
}

/**
 * Records a dead-lettered `handout_sync` message on its repository row, for the worker's read cap.
 *
 * On this queue the cap is the normal end of a sync that keeps failing locally: each attempt left
 * a guarded error note (`redeliver_kind`) and the message came back by VT. So the row may by now
 * belong to someone else, and the write is a compare-and-swap like `applyRepositoryUpdate`'s:
 *
 * - only while the row still waits for this message's revision (`desired_handout_sha = to_sha`)
 *   and has not reached it, so a newer revision that landed meanwhile keeps its state;
 * - only while `sync_data` is this message's own (its msg_id marker) or nobody's, and unchanged
 *   since it was read;
 * - MERGED into the existing `sync_data`, so the carried pull request, `error_kind` and the last
 *   attempt's error survive.
 *
 * A row that fails any of these is left alone. That is the point: the message being
 * dead-lettered describes a state the row has already left.
 */
async function recordHandoutSyncDeadLetter(
  adminSupabase: SupabaseClient<Database>,
  args: SyncRepoToHandoutArgs,
  meta: { msg_id: number; read_ct?: number; queue_name?: string },
  scope: Sentry.Scope
): Promise<boolean> {
  const { data: row, error } = await adminSupabase
    .from("repositories")
    .select("synced_handout_sha, desired_handout_sha, sync_data")
    .eq("id", args.repository_id)
    .maybeSingle();
  if (error) throw error;
  if (!row) return false;
  const prior = (row.sync_data ?? {}) as Record<string, unknown>;
  const priorMsgId = prior.msg_id === undefined || prior.msg_id === null ? null : String(prior.msg_id);
  const priorAttempt = typeof prior.last_sync_attempt === "string" ? prior.last_sync_attempt : null;
  if (
    row.desired_handout_sha !== args.to_sha ||
    row.synced_handout_sha === args.to_sha ||
    (priorMsgId !== null && priorMsgId !== String(meta.msg_id))
  ) {
    scope.setTag("dead_letter_row_write", "skipped_row_moved_on");
    return false;
  }
  const dlq = deadLetterQueueFor(meta.queue_name);
  const errorKind = typeof prior.error_kind === "string" ? prior.error_kind : null;
  const lastError = typeof prior.last_sync_error === "string" ? prior.last_sync_error : null;
  const lastSyncError = errorKind
    ? `The git sync failed on ${meta.read_ct} reads in a row and was sent to ${dlq}. Last failure (${errorKind}): ${lastError ?? errorKind}`
    : `The git sync was read ${meta.read_ct} times without finishing (the worker stopped mid-job each time, for example killed or out of memory) and was sent to ${dlq}.`;
  const nowIso = new Date().toISOString();
  let guarded = adminSupabase
    .from("repositories")
    .update({
      // Mark retryable for subsequent non-forced assignment-wide syncs (queue_repository_syncs
      // skips repos whose desired_handout_sha already matches unless sync_blocked_at is set).
      sync_blocked_at: nowIso,
      sync_block_reason: lastSyncError,
      sync_data: {
        ...prior,
        status: "error",
        last_sync_error: lastSyncError,
        last_sync_attempt: nowIso,
        msg_id: meta.msg_id,
        dead_letter_queue: dlq
      }
    })
    .eq("id", args.repository_id)
    .eq("desired_handout_sha", args.to_sha);
  guarded =
    row.synced_handout_sha === null
      ? guarded.is("synced_handout_sha", null)
      : guarded.eq("synced_handout_sha", row.synced_handout_sha);
  guarded = priorMsgId === null ? guarded.is("sync_data->>msg_id", null) : guarded.eq("sync_data->>msg_id", priorMsgId);
  guarded =
    priorAttempt === null
      ? guarded.is("sync_data->>last_sync_attempt", null)
      : guarded.eq("sync_data->>last_sync_attempt", priorAttempt);
  const { data, error: updateError } = await guarded.select("id");
  if (updateError) throw updateError;
  const applied = (data?.length ?? 0) > 0;
  scope.setTag("dead_letter_row_write", applied ? "applied" : "lost_race");
  return applied;
}

export async function processEnvelope(
  adminSupabase: SupabaseClient<Database>,
  envelope: GitHubAsyncEnvelope,
  meta: {
    msg_id: number;
    enqueued_at: string;
    read_ct?: number;
    queue_name?: string;
    /**
     * The read cap for this queue: a message read more than this many times goes to the DLQ.
     * The handout-sync worker passes HANDOUT_SYNC_MAX_READ_COUNT (spec §3.1: `read_ct > 5`).
     * Unset keeps the edge worker's `read_ct >= PGMQ_MAX_READ_CT`.
     */
    max_read_ct?: number;
    /**
     * This delivery attempt's abort signal. The handout-sync worker passes the signal of the
     * `AbortController` it made for this one read, and the git path stops on it (§3.1). Unset on
     * the edge worker.
     */
    signal?: AbortSignal;
  },
  _scope: Sentry.Scope
): Promise<boolean> {
  const queueName = meta.queue_name ?? "async_calls";
  const scope = _scope?.clone();
  scope.setTag("msg_id", String(meta.msg_id));
  if (typeof meta.read_ct === "number") scope.setTag("read_ct", String(meta.read_ct));
  scope.setTag("async_api_log_id", envelope.log_id);
  scope.setTag("async_method", envelope.method);
  if (envelope.class_id) scope.setTag("class_id", String(envelope.class_id));
  if (envelope.debug_id) scope.setTag("debug_id", envelope.debug_id);

  // A shadow copy (queue_repository_syncs with handout_sync_engine shadow=true) is a complete,
  // valid sync envelope, sent alongside the real job so the git engine can predict it. Run here, it
  // would be a second real sync of the same revision: the handout-sync worker routes these to a
  // plan-only path and never calls this function with one. This backstop is for any other
  // consumer that reads them: refuse, archive, write nothing.
  if (envelope.shadow === true) {
    console.warn(
      `[shadow] processEnvelope refused shadow message msg_id=${meta.msg_id} queue=${queueName}; archiving without running it`
    );
    scope.setTag("shadow_message_refused", "true");
    const s = scope.clone();
    s.setLevel("warning");
    Sentry.captureMessage("processEnvelope received a shadow message; refused and archived", s);
    await ackMessage(adminSupabase, meta, scope, queueName);
    return false;
  }

  // Seeds run only in the handout-sync worker, from `repository_seed`: this worker has no git and none of that
  // queue's claim checks. One that arrives here was sent to the wrong queue, so keep it where staff look. This comes
  // before the circuit breaker, whose organization a seed has only on GitHub (see seedEntry.ts).
  if (envelope.method === "seed_repo_from_source") {
    const error = new Error(`seed_repo_from_source must be sent to repository_seed, not ${queueName}`);
    Sentry.captureException(error, scope);
    await deadLetterAndArchive(adminSupabase, envelope, meta, error, scope, queueName);
    return false;
  }

  // The handout-sync worker's read cap (spec §3.1: `read_ct > HANDOUT_SYNC_MAX_READ_COUNT`). Its
  // own branch, so the edge path below stays exactly as it was: on this queue the cap is also the
  // normal end of a sync that keeps failing locally (redeliver_kind), and its row write is guarded
  // and merged (recordHandoutSyncDeadLetter) rather than replacing sync_data.
  if (
    queueName === HANDOUT_SYNC_QUEUE &&
    meta.max_read_ct !== undefined &&
    typeof meta.read_ct === "number" &&
    meta.read_ct > meta.max_read_ct
  ) {
    const error = new Error(
      `pgmq read_ct=${meta.read_ct} is over the cap of ${meta.max_read_ct} reads; dead-lettering to ${deadLetterQueueFor(queueName)}`
    );
    scope.setTag("poison_message", "true");
    Sentry.captureException(error, scope);
    // Dead-letter first, and write the row only if this worker's claim did it: a worker that lost
    // the message to another reader must not describe the new holder's delivery on the row.
    const dlqOutcome = await deadLetterAndArchive(adminSupabase, envelope, meta, error, scope, queueName);
    if (dlqOutcome === "dead_lettered" && envelope.method === "sync_repo_to_handout") {
      try {
        await recordHandoutSyncDeadLetter(adminSupabase, envelope.args as SyncRepoToHandoutArgs, meta, scope);
      } catch (e) {
        Sentry.captureException(e, scope);
      }
    }
    return false;
  }
  // Poison-pill protection for queues without an explicit max_read_ct: if this message has been
  // read too many times without ever being archived or successfully requeued, send it to the DLQ
  // so it stops monopolizing worker capacity. Handout-sync worker messages pass meta.max_read_ct
  // and are governed solely by the guarded branch above, even when max_read_ct >= PGMQ_MAX_READ_CT.
  if (
    !(queueName === HANDOUT_SYNC_QUEUE && meta.max_read_ct !== undefined) &&
    typeof meta.read_ct === "number" &&
    meta.read_ct >= PGMQ_MAX_READ_CT
  ) {
    const error = new Error(
      `pgmq read_ct=${meta.read_ct} exceeded max=${PGMQ_MAX_READ_CT} without archive — DLQing as poison message`
    );
    scope.setTag("poison_message", "true");
    Sentry.captureException(error, scope);
    // Best-effort: also surface this on any sync_repo_to_handout row so the UI shows it.
    if (envelope.method === "sync_repo_to_handout") {
      const args = envelope.args as SyncRepoToHandoutArgs;
      try {
        await adminSupabase
          .from("repositories")
          .update({
            sync_data: {
              status: "error",
              last_sync_error: `Sync handler kept failing without leaving a trace (likely Edge Function memory limit). Message was sent to the dead-letter queue after ${meta.read_ct} attempts.`,
              last_sync_attempt: new Date().toISOString(),
              msg_id: meta.msg_id
            }
          })
          .eq("id", args.repository_id);
      } catch (e) {
        Sentry.captureException(e, scope);
      }
    }
    await deadLetterAndArchive(adminSupabase, envelope, meta, error, scope, queueName);
    return false;
  }
  // Resolve course organization changes BEFORE checking circuit breakers for staff-repository
  // setup jobs: if a course moved from org A to org B while this message waited, an open circuit
  // for A would otherwise requeue against A five times and dead-letter the job even when B is
  // healthy. Requeueing immediately under B hands the replacement job B's lease and circuit checks.
  const preSetupTarget = assignmentRepoSetupTarget(envelope);
  if (preSetupTarget) {
    try {
      const queuedOrg = (envelope.args as SetupAssignmentRepoArgs).org;
      const { data: orgRow, error: orgError } = await adminSupabase
        .from("assignments")
        .select("classes(github_org)")
        .eq("id", preSetupTarget.assignmentId)
        .maybeSingle();
      if (orgError) throw orgError;
      const currentOrg = orgRow?.classes?.github_org;
      if (currentOrg && currentOrg.toLowerCase() !== queuedOrg?.toLowerCase()) {
        scope.setTag("assignment_id", String(preSetupTarget.assignmentId));
        scope.setTag("setup_kind", preSetupTarget.kind);
        scope.setContext("setup_org_changed", { queued_org: queuedOrg, current_org: currentOrg });
        if (
          await requeueWithDelay(adminSupabase, envelope, 0, scope, queueName, {
            incrementRetryCount: false,
            patch: { args: { ...(envelope.args as SetupAssignmentRepoArgs), org: currentOrg } }
          })
        ) {
          await archiveMessage(adminSupabase, meta.msg_id, scope, queueName);
        }
        return false;
      }
    } catch (e) {
      // Report transient lookup errors and continue into the main handler, which still binds
      // setup to queuedOrg via expectedOrg before making any GitHub calls.
      Sentry.captureException(e, scope);
    }
  }

  // Circuit breaker: check both org-level and method-specific circuits
  try {
    // THE ALLOCATOR MIRRORS THIS RESOLVER, so the two lists have to stay in step. `v_org_expr` in
    // pgmq_public.claim_org_slot_and_read (latest definition:
    // supabase/migrations/20261221040100_assignment_repo_setup.sql) resolves the same ten methods to
    // the same org, because the per-org slot budget has to be charged to the org the handler below
    // is going to call. Adding a method here, or changing where one of them reads its org from,
    // means editing that expression in a migration too; drift shows up as an '(unknown-method)'
    // bucket in public.async_worker_slots.org.
    const org = ((): string | undefined => {
      if (envelope.method === "create_repo") return (envelope.args as CreateRepoArgs).org;
      if (envelope.method === "sync_student_team" || envelope.method === "sync_staff_team")
        return (envelope.args as SyncTeamArgs).org;
      if (envelope.method === "sync_repo_permissions" || envelope.method === "archive_repo_and_lock")
        return (envelope.args as SyncRepoPermissionsArgs | ArchiveRepoAndLockArgs).org;
      if (envelope.method === "rerun_autograder") {
        const repo = (envelope.args as RerunAutograderArgs).repository;
        return repo.split("/")[0];
      }
      if (envelope.method === "sync_repo_to_handout") {
        const repo = (envelope.args as SyncRepoToHandoutArgs).repository_full_name;
        return repo.split("/")[0];
      }
      if (envelope.method === "fetch_repo_analytics") return (envelope.args as FetchRepoAnalyticsArgs).org;
      if (envelope.method === "setup_handout_repo" || envelope.method === "setup_solution_repo")
        return (envelope.args as SetupAssignmentRepoArgs).org;
      throw new Error(`Unknown method, ignoring circuit breaker, seems dangerous. ${envelope.method}`);
    })();
    if (org) {
      // Check org-level circuit breaker first (highest priority - blocks everything)
      const orgCirc = await adminSupabase.schema("public").rpc("get_github_circuit", {
        p_scope: "org",
        p_key: org
      });
      if (!orgCirc.error && Array.isArray(orgCirc.data) && orgCirc.data.length > 0) {
        const row = orgCirc.data[0] as { state?: string; open_until?: string };
        if (row?.state === "open" && (!row.open_until || new Date(row.open_until) > new Date())) {
          // Check retry count - if >= 5, send to DLQ instead of requeuing
          const currentRetryCount = envelope.retry_count ?? 0;
          if (currentRetryCount >= 5) {
            const error = new Error(`Circuit breaker open for org ${org} after ${currentRetryCount} retries`);
            const dlqOutcome = await deadLetterAndArchive(adminSupabase, envelope, meta, error, scope, queueName);
            if (dlqOutcome === "failed") {
              console.error(`Failed to send message ${meta.msg_id} to DLQ, leaving unarchived`);
              scope.setContext("dlq_archive_skipped", {
                msg_id: meta.msg_id,
                reason: "DLQ send failed"
              });
              Sentry.captureMessage(`Message ${meta.msg_id} not archived due to DLQ failure`, {
                level: "error"
              });
            }
            return false;
          }
          const delaySeconds = 180; // minimum enforced delay while circuit open
          scope.setTag("circuit_state", "open");
          scope.setTag("circuit_scope", "org");
          // Archived only if the replacement really went: see requeueWithDelay. An
          // unarchived original redelivers after the visibility timeout, which is the
          // safe outcome; archiving one that was never replaced loses the job.
          await requeueAndArchive(adminSupabase, envelope, delaySeconds, scope, queueName, meta);
          return false;
        }
      }

      // Check method-specific circuit breaker (only blocks this specific method)
      const circuitKey = `${org}:${envelope.method}`;
      const methodCirc = await adminSupabase.schema("public").rpc("get_github_circuit", {
        p_scope: "org_method",
        p_key: circuitKey
      });
      if (!methodCirc.error && Array.isArray(methodCirc.data) && methodCirc.data.length > 0) {
        const row = methodCirc.data[0] as { state?: string; open_until?: string };
        if (row?.state === "open" && (!row.open_until || new Date(row.open_until) > new Date())) {
          // Check retry count - if >= 5, send to DLQ instead of requeuing
          const currentRetryCount = envelope.retry_count ?? 0;
          if (currentRetryCount >= 5) {
            const error = new Error(`Circuit breaker open for ${envelope.method} after ${currentRetryCount} retries`);
            const dlqOutcome = await deadLetterAndArchive(adminSupabase, envelope, meta, error, scope, queueName);
            if (dlqOutcome === "failed") {
              console.error(`Failed to send message ${meta.msg_id} to DLQ, leaving unarchived`);
              scope.setContext("dlq_archive_skipped", {
                msg_id: meta.msg_id,
                reason: "DLQ send failed"
              });
              Sentry.captureMessage(`Message ${meta.msg_id} not archived due to DLQ failure`, {
                level: "error"
              });
            }
            return false;
          }
          const delaySeconds = 180; // minimum enforced delay while circuit open
          scope.setTag("circuit_state", "open");
          scope.setTag("circuit_scope", "org_method");
          scope.setTag("circuit_method", envelope.method);
          // Archived only if the replacement really went: see requeueWithDelay. An
          // unarchived original redelivers after the visibility timeout, which is the
          // safe outcome; archiving one that was never replaced loses the job.
          await requeueAndArchive(adminSupabase, envelope, delaySeconds, scope, queueName, meta);
          return false;
        }
      }
    }
  } catch (e) {
    // circuit check failure should not break processing; continue
    Sentry.captureException(e, scope);
  }

  // Test DLQ failure injection - throw error if enabled via environment variable
  // When enabled, if a message has been retried at least once, always fail it again
  // to ensure it reaches the DLQ threshold (5 retries)
  // Protected: only enabled in non-production environments with explicit flag
  const nodeEnv = Deno.env.get("NODE_ENV");
  const injectDlqFailure = Deno.env.get("INJECT_DLQ_FAILURE");
  const retryCount = envelope.retry_count ?? 0;
  if (nodeEnv !== "production" && injectDlqFailure === "1") {
    if (retryCount >= 1 || Math.random() < 0.5) {
      const error = new Error(`DLQ test failure injection - simulating processing error (retry ${retryCount})`);
      scope.setTag("dlq_test_injection", "true");
      scope.setContext("dlq_test_injection", {
        retry_count: retryCount,
        method: envelope.method
      });
      throw error;
    }
  }

  // Track whether THIS execution acquired a setup claim, so pre-claim failures (e.g. lookup error
  // before claimAssignmentRepoSetup) never release another live runner's claim, and so terminal
  // failures record failures + error + failed state + claim release in one fenced update.
  let setupClaimToken: string | null = null;
  // The `repositories` row a permission sync is for, so that the catch below parks that one.
  let resolvedRepositoryId: number | undefined;
  try {
    switch (envelope.method) {
      case "sync_student_team": {
        const args = envelope.args as SyncTeamArgs;
        if (shouldSkipRealGithubForE2eFixture({ org: args.org, courseSlug: args.courseSlug })) {
          //No action, no metrics, no logging
          return true;
        }
        Sentry.addBreadcrumb({ message: `Syncing student team for user ${args.userId}`, level: "info" });
        // At most ONE invitation per envelope. The pre- and post-reconcile checks below can match
        // the same row — nothing in-process records that we invited, and the webhook that stamps
        // invitation_date may not have arrived yet — which mails the student twice for one
        // enrollment. Latent until now because both checks required invitation_date IS NULL and
        // were reached almost only on a fresh enrollment; re-invites make the overlap routine.
        let invitedThisRun = false;
        if (args.userId) {
          //Make sure that the student has been invited to the org
          const { data, error } = await adminSupabase
            .from("user_roles")
            .select(
              "invitation_date, users(github_username), classes(slug, github_org, start_date, end_date, archived)"
            )
            .eq("class_id", envelope.class_id || 0)
            .eq("user_id", args.userId)
            .eq("role", "student")
            // Never reinvite a dropped student. The disable-triggered sync routes their id here, and
            // the class-wide reconcile below is what removes them from the team — reinviting would
            // immediately undo that, and an accepted invitation would let the membership webhook mark
            // the disabled role confirmed. Narrow while this gate required invitation_date IS NULL,
            // which excluded any student who had ever been invited; the staleness branch matches
            // precisely those students instead. Matches the staff path.
            .eq("disabled", false)
            // Nor anyone who left the org themselves (user_roles.github_org_left_at). An envelope
            // queued before they left, or a sync from an unrelated role change, would otherwise mail
            // them an invitation they just declined. github-user-sync, which runs only when the user
            // or an instructor asks, is how they come back; confirming again clears the marker.
            .is("github_org_left_at", null)
            .maybeSingle();
          if (error) throw error;
          if (
            data &&
            data.users?.github_username &&
            data.classes?.github_org &&
            data.classes?.slug &&
            shouldSendOrgInvitation({
              invitationDate: data.invitation_date,
              cls: data.classes,
              forceReinvite: args.forceReinvite
            })
          ) {
            await github.reinviteToOrgTeam(
              data.classes.github_org,
              `${data.classes.slug}-students`,
              data.users.github_username,
              scope,
              // Automation: never mail a second invitation when GitHub already has one pending.
              {
                userId: args.userId,
                skipIfInvitationPending: true,
                onInvitationStillPending: rewindInvitationDate(
                  adminSupabase,
                  envelope.class_id || 0,
                  args.userId,
                  ["student"],
                  scope
                ),
                additionalTeamSlugs: siblingTeamSlugs(
                  adminSupabase,
                  data.classes.github_org,
                  envelope.class_id || 0,
                  args.userId,
                  scope
                )
              }
            );
            invitedThisRun = true;
          }
        }

        await github.syncStudentTeam(
          args.org,
          args.courseSlug,
          async () => await fetchIntendedTeamUsernames(adminSupabase, envelope.class_id || 0, "student"),
          scope
        );
        // If an affected user is provided and they haven't been invited yet, ensure org invitation to students team
        if (args.userId && envelope.class_id && !invitedThisRun) {
          const { data: ur, error } = await adminSupabase
            .from("user_roles")
            .select(
              "invitation_date, users(github_username), classes(slug, github_org, start_date, end_date, archived)"
            )
            .eq("class_id", envelope.class_id)
            .eq("user_id", args.userId)
            .eq("role", "student")
            // Same as the pre-reconcile lookup above: a dropped student must not be reinvited.
            .eq("disabled", false)
            // Same as the first student lookup: never re-invite a self-departed member.
            .is("github_org_left_at", null)
            // maybeSingle (not single): with the disabled filter — and on a role DELETE, where the
            // trigger still routes the removed user's id here — no row is the normal case rather
            // than an error. This lookup's errors are swallowed by the `!error &&` guard anyway.
            .maybeSingle();
          if (
            !error &&
            ur &&
            ur.users?.github_username &&
            ur.classes?.github_org &&
            ur.classes?.slug &&
            shouldSendOrgInvitation({
              invitationDate: ur.invitation_date,
              cls: ur.classes,
              forceReinvite: args.forceReinvite
            })
          ) {
            await github.reinviteToOrgTeam(
              ur.classes.github_org,
              `${ur.classes.slug}-students`,
              ur.users.github_username,
              scope,
              // Automation: never mail a second invitation when GitHub already has one pending.
              {
                userId: args.userId,
                skipIfInvitationPending: true,
                onInvitationStillPending: rewindInvitationDate(
                  adminSupabase,
                  envelope.class_id || 0,
                  args.userId,
                  ["student"],
                  scope
                ),
                additionalTeamSlugs: siblingTeamSlugs(
                  adminSupabase,
                  ur.classes.github_org,
                  envelope.class_id || 0,
                  args.userId,
                  scope
                )
              }
            );
          }
        }
        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 200,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        return true;
      }
      case "sync_staff_team": {
        const args = envelope.args as SyncTeamArgs;
        if (shouldSkipRealGithubForE2eFixture({ org: args.org, courseSlug: args.courseSlug })) {
          //No action, no metrics, no logging
          return true;
        }
        Sentry.addBreadcrumb({ message: `Syncing staff team for org ${args.org}`, level: "info" });
        // One invitation per envelope, for the reason spelled out on the student path above.
        let invitedThisRun = false;
        if (args.userId) {
          scope.setTag("user_id", args.userId);
          //Make sure that the student has been invited to the org
          // maybeSingle (not single): on a role DELETE the trigger enqueues this sync with the
          // removed user_id, so the row is already gone. That must NOT throw — the class-wide
          // reconcile below is what removes them from the team and has to run regardless. A missing
          // row simply means "no per-user reinvite to do".
          const { data, error } = await adminSupabase
            .from("user_roles")
            .select(
              "invitation_date, users(github_username), classes(slug, github_org, start_date, end_date, archived)"
            )
            .eq("class_id", envelope.class_id || 0)
            .eq("user_id", args.userId)
            .in("role", ["instructor", "grader", "admin"])
            // Never reinvite a disabled staff member: the disable-triggered sync routes their id here,
            // and reconcile removes them from the team — reinviting would immediately undo that.
            .eq("disabled", false)
            // Same as the first student lookup: never re-invite a self-departed member.
            .is("github_org_left_at", null)
            .maybeSingle();
          if (error) throw error;
          if (
            data &&
            data.users?.github_username &&
            data.classes?.github_org &&
            data.classes?.slug &&
            shouldSendOrgInvitation({
              invitationDate: data.invitation_date,
              cls: data.classes,
              forceReinvite: args.forceReinvite
            })
          ) {
            await github.reinviteToOrgTeam(
              data.classes.github_org,
              `${data.classes.slug}-staff`,
              data.users.github_username,
              scope,
              // Automation: never mail a second invitation when GitHub already has one pending.
              {
                userId: args.userId,
                skipIfInvitationPending: true,
                onInvitationStillPending: rewindInvitationDate(
                  adminSupabase,
                  envelope.class_id || 0,
                  args.userId,
                  ["instructor", "grader", "admin"],
                  scope
                ),
                additionalTeamSlugs: siblingTeamSlugs(
                  adminSupabase,
                  data.classes.github_org,
                  envelope.class_id || 0,
                  args.userId,
                  scope
                )
              }
            );
            invitedThisRun = true;
          }
        }
        await github.syncStaffTeam(
          args.org,
          args.courseSlug,
          async () => await fetchIntendedTeamUsernames(adminSupabase, envelope.class_id || 0, "staff"),
          scope
        );
        if (args.userId && envelope.class_id && !invitedThisRun) {
          const { data: ur, error } = await adminSupabase
            .from("user_roles")
            .select(
              "invitation_date, users(github_username), classes(slug, github_org, start_date, end_date, archived)"
            )
            .eq("class_id", envelope.class_id)
            .eq("user_id", args.userId)
            .in("role", ["instructor", "grader", "admin"])
            // Same as the pre-reconcile lookup: skip disabled staff so we don't reinvite someone the
            // reconcile just removed.
            .eq("disabled", false)
            // Same as the first student lookup: never re-invite a self-departed member.
            .is("github_org_left_at", null)
            .maybeSingle();
          if (
            !error &&
            ur &&
            ur.users?.github_username &&
            ur.classes?.github_org &&
            ur.classes?.slug &&
            shouldSendOrgInvitation({
              invitationDate: ur.invitation_date,
              cls: ur.classes,
              forceReinvite: args.forceReinvite
            })
          ) {
            await github.reinviteToOrgTeam(
              ur.classes.github_org,
              `${ur.classes.slug}-staff`,
              ur.users.github_username,
              scope,
              // Automation: never mail a second invitation when GitHub already has one pending.
              {
                userId: args.userId,
                skipIfInvitationPending: true,
                onInvitationStillPending: rewindInvitationDate(
                  adminSupabase,
                  envelope.class_id || 0,
                  args.userId,
                  ["instructor", "grader", "admin"],
                  scope
                ),
                additionalTeamSlugs: siblingTeamSlugs(
                  adminSupabase,
                  ur.classes.github_org,
                  envelope.class_id || 0,
                  args.userId,
                  scope
                )
              }
            );
          }
        }
        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 200,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        return true;
      }
      case "create_repo": {
        const {
          org,
          repoName,
          templateRepo,
          isTemplateRepo,
          courseSlug,
          githubUsernames,
          creationMethod,
          sourceRepo,
          branchProtection,
          studentTeamPermission
        } = envelope.args as CreateRepoArgs;
        // The e2e-ignore short-circuit avoids hitting real GitHub for the
        // pawtograder-playground org's e2e test fixtures. When the github stub
        // is active we WANT the call to fall through (the stub records it for
        // assertions and returns a fake SHA), so only skip when the stub is
        // disabled — all handled by shouldSkipRealGithubForE2eFixture.
        if (shouldSkipRealGithubForE2eFixture({ org, courseSlug, repoName })) {
          //No action, no metrics, no logging
          return true;
        }
        Sentry.addBreadcrumb({ message: `Creating repo ${repoName} for org ${org}`, level: "info" });
        const limiter = getCreateContentLimiter(org);
        // This one `schedule` wraps the WHOLE repo creation, and the limiter is Redis-backed —
        // fleet-wide per org, `{ reservoir: 40, maxConcurrent: 40, refresh 40/60s }`. A create_repo
        // measured p50 279.5s (prod, 2026-09-07, 58 messages), so each in-flight creation holds one
        // of those 40 slots for ~4.7 minutes, and the SAME pool serves org invitations
        // (`POST /orgs/{org}/invitations`) and sync_repo_to_handout. That is why the worker's drain
        // concurrency is capped at 8 rather than at anything near 40 — see
        // _shared/asyncWorkerTuning.ts.
        //
        // DO NOT move any limiter-scheduled call INSIDE this wrapper. Nothing inside createRepo
        // re-enters this limiter today, which is the only reason the pattern is safe: nest a
        // permission/invitation call in here and, once >= maxConcurrent outer jobs are running,
        // every slot is held by an outer job waiting on an inner job that can never start — a
        // Bottleneck deadlock. If that ever changes, the concurrency ceiling has to come DOWN.
        //
        // createRepo patches repo settings after generate/fork (squash merge on, template flag, branch ruleset, …).
        const effectiveSource = sourceRepo ?? templateRepo;
        // A job queued before enqueue_github_create_repo refused these (#1282). Non-retryable, so the row gets the
        // reason now, without five retries that count against the organization's circuit breaker.
        if (!effectiveSource?.trim()) {
          throw new NonRetryableRepoError(missingRepoSourceMessage(`${org}/${repoName}`));
        }
        const outcome = await runQueuedRepoCreation(
          adminSupabase,
          {
            repositoryId: envelope.repo_id,
            classId: envelope.class_id,
            fullName: `${org}/${repoName}`,
            githubUsernames,
            isTemplateRepo,
            source: { kind: "create", creationMethod: creationMethod ?? "template", sourceRepo: effectiveSource }
          },
          {
            // Besides createRepo, only database reads run inside the slot, so the rule above holds.
            schedule: (create) => limiter.schedule(create),
            create: (source, handout) =>
              getGitProvider().createRepoWithProvenance(
                org,
                repoName,
                source.sourceRepo,
                {
                  is_template_repo: isTemplateRepo,
                  creation_method: source.creationMethod,
                  branch_protection: branchProtection,
                  handout
                },
                scope
              ),
            syncPermissions: (usernames, lease, expectedAccountIds, options) =>
              getGitProvider().syncRepoPermissions(org, repoName, courseSlug, usernames, scope, {
                ...options,
                ...(studentTeamPermission ? { studentTeamPermission } : {}),
                lease,
                expectedAccountIds
              }),
            archive: () => github.archiveRepoAndLock(org, repoName, scope),
            cannotCreate: (reason) => new NonRetryableRepoError(reason)
          }
        );
        scope.setTag("repo_creation_outcome", outcome);
        Sentry.addBreadcrumb({ message: `Repo creation of ${repoName} for org ${org} finished: ${outcome}` });

        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 200,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        return true;
      }
      case "setup_handout_repo":
      case "setup_solution_repo": {
        // An assignment's STAFF repositories, queued by public.enqueue_assignment_repo_setup when
        // the assignment is inserted. The work is shared with the assignment-create-*-repo edge
        // functions (_shared/assignmentRepoSetup.ts); this case adds the retry semantics and the
        // state reports. Failures throw to the handler below like every other method: non-terminal
        // attempts record attempt_failed there, and terminal failures record failures + error +
        // failed state + claim release atomically in sendToDeadLetterQueue.
        const target = assignmentRepoSetupTarget(envelope)!;
        scope.setTag("assignment_id", String(target.assignmentId));
        scope.setTag("setup_kind", target.kind);
        // args.org is the organization that owns this worker's per-org lease slot. If the course's
        // org changed between the pre-circuit check and here (or if that lookup hit a transient
        // error), re-route before taking the claim or making GitHub calls.
        const queuedOrg = (envelope.args as SetupAssignmentRepoArgs).org;
        const { data: orgRow, error: orgError } = await adminSupabase
          .from("assignments")
          .select("classes(github_org)")
          .eq("id", target.assignmentId)
          .maybeSingle();
        if (orgError) throw orgError;
        const currentOrg = orgRow?.classes?.github_org;
        if (currentOrg && currentOrg.toLowerCase() !== queuedOrg?.toLowerCase()) {
          scope.setContext("setup_org_changed", { queued_org: queuedOrg, current_org: currentOrg });
          if (
            await requeueWithDelay(adminSupabase, envelope, 0, scope, queueName, {
              incrementRetryCount: false,
              patch: { args: { ...(envelope.args as SetupAssignmentRepoArgs), org: currentOrg } }
            })
          ) {
            await archiveMessage(adminSupabase, meta.msg_id, scope, queueName);
          }
          return false;
        }
        // Serialize with synchronous edge-function wrappers and overlapping redeliveries. `holder`
        // stays worker:<log_id> so a crash-redelivered message can reclaim its own row without
        // waiting out the TTL, while `claimToken` is unique per execution (including read_ct and a
        // UUID) so an overlapping slow delivery that ran past the visibility timeout cannot
        // overwrite or release a newer execution's claim.
        const holder = `worker:${envelope.log_id ?? `${queueName}:${meta.msg_id}`}`;
        const claimToken = `worker:${envelope.log_id ?? queueName}:${meta.msg_id}:${meta.read_ct}:${crypto.randomUUID()}`;
        const claimOutcome = await claimAssignmentRepoSetup(adminSupabase, {
          assignmentId: target.assignmentId,
          kind: target.kind,
          holder,
          claimToken,
          expectedGeneration: target.generation,
          skipIfCompleted: true
        });
        if (claimOutcome === "stale_generation") {
          scope.setTag("setup_stale_generation", "true");
          return true;
        }
        if (claimOutcome === "already_completed") {
          // Duplicate queue delivery after setup already finalized (e.g. archiveMessage failed):
          // acknowledge/archive without flipping the row back to in_progress or rerunning setup.
          scope.setTag("setup_already_completed", "true");
          return true;
        }
        if (claimOutcome === "held") {
          scope.setTag("setup_claim_held", "true");
          if (await requeueWithDelay(adminSupabase, envelope, 60, scope, queueName, { incrementRetryCount: false })) {
            await archiveMessage(adminSupabase, meta.msg_id, scope, queueName);
          }
          return false;
        }
        setupClaimToken = claimToken;
        const setupOptions = {
          adminSupabase,
          assignmentId: target.assignmentId,
          scope,
          // Keep the setup target bound to the leased organization: if the course moves to another
          // org before GitHub calls or before the pointer write, setup throws
          // AssignmentRepoOrgChangedError rather than spending another org's quota under this lease.
          expectedOrg: queuedOrg,
          // Fence pointer writes (commit_assignment_handout_repo / commit_assignment_solution_repo)
          // with this execution's claim token and setup generation so a replaced delivery cannot
          // overwrite latest_template_sha or grader_repo after a newer execution committed.
          claimToken: setupClaimToken,
          expectedGeneration: target.generation,
          // The same per-org limiter as create_repo, around createRepo only. See the comment in
          // the create_repo case for why nothing else may go inside it.
          scheduleCreate: <T>(createOrg: string, fn: () => Promise<T>) =>
            getCreateContentLimiter(createOrg).schedule(fn)
        };
        let result;
        try {
          result =
            target.kind === "handout" ? await setupHandoutRepo(setupOptions) : await setupSolutionRepo(setupOptions);
        } catch (setupErr) {
          if (setupErr instanceof AssignmentRepoClaimLostError) {
            // Another execution or setup generation took over the claim before our pointer write;
            // archive this superseded delivery without tripping circuits or overwriting the row.
            setupClaimToken = null;
            scope.setTag("setup_claim_lost", "true");
            return true;
          }
          if (setupErr instanceof AssignmentRepoOrgChangedError && setupErr.currentOrg) {
            scope.setContext("setup_org_changed", { queued_org: queuedOrg, current_org: setupErr.currentOrg });
            await releaseAssignmentRepoSetupClaim(
              adminSupabase,
              { assignmentId: target.assignmentId, kind: target.kind, claimToken: setupClaimToken },
              scope
            );
            setupClaimToken = null;
            if (
              await requeueWithDelay(adminSupabase, envelope, 0, scope, queueName, {
                incrementRetryCount: false,
                patch: { args: { ...(envelope.args as SetupAssignmentRepoArgs), org: setupErr.currentOrg } }
              })
            ) {
              await archiveMessage(adminSupabase, meta.msg_id, scope, queueName);
            }
            return false;
          }
          throw setupErr;
        }
        const reportOutcome = await recordAssignmentRepoSetupEvent(
          adminSupabase,
          {
            assignmentId: target.assignmentId,
            kind: target.kind,
            event: result.state === "ready" ? "succeeded" : "skipped",
            repoFullName: result.repo_full_name,
            claimToken: setupClaimToken,
            expectedGeneration: target.generation
          },
          scope
        );
        if (reportOutcome === "error") {
          // The work is done, but the row still says in_progress and still holds the claim: the
          // instructor would see a stuck setup and an alert for 30 minutes. Fail the job instead,
          // so the handler retries it. The retry reclaims under the same holder (log_id), finds
          // the repository already there, and reports again.
          throw new Error("Repository setup succeeded but its result could not be recorded; retrying to record it");
        }
        setupClaimToken = null;
        if (reportOutcome === "stale") {
          // A newer execution or setup generation superseded this delivery; archive without error.
          scope.setTag("setup_report_stale", "true");
          return true;
        }
        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 200,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        return true;
      }
      case "sync_repo_permissions": {
        const { org, repo, courseSlug, githubUsernames } = envelope.args as SyncRepoPermissionsArgs;
        let repoName = repo;
        if (repoName.startsWith(org + "/")) {
          repoName = repoName.substring(org.length + 1);
        }
        if (shouldSkipRealGithubForE2eFixture({ org, courseSlug })) {
          //No action, no metrics, no logging
          return true;
        }
        Sentry.addBreadcrumb({ message: `Syncing repo permissions for ${repoName} in org ${org}`, level: "info" });
        //Make sure that the repo is ready. If not, we will requeue.
        //Otherwise we might race against a createRepo, and end up overwriting to the wrong githubUsernames.
        const repository = await findGitHubRepositoryByName(adminSupabase, {
          org,
          repoName,
          classId: envelope.class_id
        });
        resolvedRepositoryId = repository?.id;
        // The queued list may be from before the group changed or was archived, so this applies the current one.
        const sync = (lease?: LeaseGuard) =>
          syncQueuedRepoPermissions(
            adminSupabase,
            repository,
            githubUsernames,
            (usernames, lease, expectedAccountIds, options) =>
              getGitProvider().syncRepoPermissions(org, repoName, courseSlug, usernames, scope, {
                ...options,
                lease,
                expectedAccountIds
              }),
            (error) => error instanceof RepositoryMissingError,
            lease
          );
        // Under the lease, so that it can't give access to somebody a running seed was not approved for. Without a
        // row there is nothing to sync yet, and nothing to lease.
        const synced = repository
          ? await withRepositoryLease(adminSupabase, repository.id, "sync_repo_permissions", sync)
          : await sync();
        const isParked =
          Boolean(repository?.creation_error) &&
          !repository?.is_github_ready &&
          repository?.assignment_groups?.archived_at == null;
        if (!synced || isParked) {
          // "Not ready" covers two states that deserve opposite answers. With no creation_error the
          // repo is still on its way — requeue and let it land, which is what this gate was written
          // for. With one recorded, the row is parked: creation failed for good, or the repo turned
          // out to be missing (RepositoryMissingError, handled below). Requeueing that is pure
          // waste — nothing will change it, and the message just redelivers every visibility
          // timeout until read_ct trips the poison-pill limit ~50 minutes later. The sync above has
          // taken access away from whoever isn't a member any more, if the repo is known to be ours, and
          // that is all it can do for a parked repo: nobody was given access. Archive it and say why.
          if (repository?.creation_error) {
            console.log(
              `repo is parked, permission sync gave nobody access: ${org}/${repoName} — ${repository.creation_error}`
            );
            scope.setTag("permission_sync_skipped", "repo_parked");
            // Close out the api_gateway_calls row this envelope opened. enqueue_* inserts it with
            // status_code = 0, and archiving the message ends its life — so without this the row
            // stays pending forever and every dropped duplicate inflates the call totals with no
            // completion status or latency. 422: the job was well-formed but can never succeed,
            // matching the non-retryable path below.
            recordMetric(
              adminSupabase,
              {
                method: envelope.method,
                status_code: 422,
                class_id: envelope.class_id,
                debug_id: envelope.debug_id,
                enqueued_at: meta.enqueued_at,
                log_id: envelope.log_id
              },
              scope
            );
            // DLQ before archiving, rather than just dropping the message.
            //
            // The subtle case this protects: when the error path below parks the row but its own
            // sendToDeadLetterQueue call fails, it deliberately leaves the message UNARCHIVED so
            // that write can be retried. That redelivered message arrives back here, and it is
            // indistinguishable from a duplicate — so simply archiving would consume the very
            // retry the error path was preserving, and the terminal failure would vanish from DLQ
            // tracking during exactly the transient outage the retry exists for.
            //
            // Routing every parked message through the DLQ makes both cases correct without having
            // to tell them apart, and matches the handler's convention that terminal work leaves a
            // DLQ record. It does mean a genuine duplicate also lands there, which is the intended
            // trade: a redundant DLQ row is recoverable, a lost one is not.
            const dlqSuccess = await sendToDeadLetterQueue(
              adminSupabase,
              envelope,
              meta,
              new Error(`Repository is parked and cannot be synced: ${repository.creation_error}`),
              scope
            );
            if (!dlqSuccess) {
              // Leave it unarchived so the DLQ write is retried; read_ct's poison limit bounds this.
              console.error(`Failed to DLQ parked permission sync for ${org}/${repoName}, leaving unarchived`);
              return false;
            }
            return true;
          }
          // Still provisioning: wait for it, but wait on an EXPLICIT delay rather than by letting
          // the visibility timeout expire. See _shared/repoNotReadyPlan.ts for why the difference
          // matters and what it cost in production.
          //
          // The counter is `not_ready_count`, NOT `retry_count`. A deferral is not a failure, and retry_count is the
          // failure budget the circuit-breaker (DLQ at >= 5) and exception paths share — spending it
          // on waiting means a repo that needed five polls meets its first real GitHub error with
          // the budget gone and gets DLQ'd instead of retried.
          const notReadyDeferrals = envelope.not_ready_count ?? 0;
          const notReadyPlan = planRepoNotReadyWait(notReadyDeferrals);
          if (notReadyPlan.action === "dlq") {
            // Same shape as the circuit-breaker ceiling above: DLQ, then archive only if the DLQ
            // write landed, so a transient DLQ outage leaves the message to be retried rather than
            // dropping the terminal record on the floor.
            const exhausted = new Error(
              `Repository ${org}/${repoName} was still not marked ready after ${notReadyDeferrals} deferrals`
            );
            scope.setTag("permission_sync_skipped", "repo_never_ready");
            // Close the api_gateway_calls row this job opened. sendToDeadLetterQueue does not touch
            // it and no replacement envelope survives this branch, so without this the row sits at
            // its pending status_code = 0 forever. 422 rather than a new code, matching the parked
            // terminal path a few lines up: same situation — well-formed job, no attempt left that
            // can succeed — and a third status for a near-identical outcome would only make the
            // metric harder to read.
            recordMetric(
              adminSupabase,
              {
                method: envelope.method,
                status_code: 422,
                class_id: envelope.class_id,
                debug_id: envelope.debug_id,
                enqueued_at: meta.enqueued_at,
                log_id: envelope.log_id
              },
              scope
            );
            const dlqSuccess = await sendToDeadLetterQueue(adminSupabase, envelope, meta, exhausted, scope);
            if (dlqSuccess) {
              await archiveMessage(adminSupabase, meta.msg_id, scope, queueName);
            } else {
              console.error(`Failed to DLQ never-ready permission sync for ${org}/${repoName}, leaving unarchived`);
              scope.setContext("dlq_archive_skipped", { msg_id: meta.msg_id, reason: "DLQ send failed" });
              Sentry.captureMessage(`Message ${meta.msg_id} not archived due to DLQ failure`, { level: "error" });
            }
            return false;
          }
          console.log(
            `repo is not ready ${org}/${repoName} — requeueing in ${notReadyPlan.delaySeconds}s ` +
              `(attempt ${notReadyPlan.attempt}/${notReadyPlan.maxAttempts})`
          );
          scope.setTag("permission_sync_deferred", "repo_not_ready");
          // No recordMetric here, matching the circuit-breaker requeue path: the new envelope keeps
          // this one's log_id, so the api_gateway_calls row this job opened is closed by whichever
          // attempt finally succeeds. Recording a status here would close it early and the eventual
          // success would have nothing to write to.
          const requeued = await requeueWithDelay(
            adminSupabase,
            envelope,
            notReadyPlan.delaySeconds,
            scope,
            queueName,
            {
              incrementRetryCount: false,
              patch: notReadyRequeuePatch(envelope, meta.enqueued_at)
            }
          );
          if (!requeued) {
            // The replacement never made it onto the queue, so this message is the only copy left.
            // Leave it UNARCHIVED: it falls back to visibility-timeout redelivery, which is the slow
            // path this change exists to avoid but is still infinitely better than losing the sync.
            // read_ct's poison limit continues to bound it.
            console.error(
              `Failed to requeue not-ready permission sync for ${org}/${repoName}; leaving unarchived for visibility-timeout redelivery`
            );
            scope.setTag("permission_sync_requeue_failed", "true");
            return false;
          }
          // The replacement is live, so the original MUST NOT be: see retireReplacedMessage for what
          // happens if both stay on the queue.
          await retireReplacedMessage(adminSupabase, meta.msg_id, scope, queueName);
          return false;
        }
        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 200,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        return true;
      }
      case "archive_repo_and_lock": {
        // Queue invariant (D3): nothing that can rename, delete or lock a repo by name may run on a
        // different queue from the creates for that name, unless the create path checks for it.
        const { org, repo } = envelope.args as ArchiveRepoAndLockArgs;
        if (shouldSkipRealGithubForE2eFixture({ org, repoName: repo })) {
          //No action, no metrics, no logging
          return true;
        }
        Sentry.addBreadcrumb({ message: `Archiving repo ${repo} for org ${org}`, level: "info" });
        await github.archiveRepoAndLock(org, repo, scope);
        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 200,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        return true;
      }
      case "rerun_autograder": {
        const {
          submission_id,
          repository,
          sha,
          repository_check_run_id,
          triggered_by,
          repository_id,
          grader_sha,
          auto_promote,
          target_submission_id
        } = envelope.args as RerunAutograderArgs;

        // Use safe target_submission_id, falling back to submission_id if not provided
        const safeTargetSubmissionId = target_submission_id ?? submission_id;

        // Early return if neither submission_id nor target_submission_id exists
        if (!safeTargetSubmissionId) {
          throw new Error("Both submission_id and target_submission_id are missing");
        }

        scope.setTag("submission_id", String(submission_id));
        scope.setTag("repository", repository);
        scope.setTag("sha", sha);
        scope.setTag("triggered_by", triggered_by);
        scope.setTag("repository_id", String(repository_id));
        scope.setTag("requested_grader_sha", grader_sha || "(null)");
        scope.setTag("target_submission_id", String(safeTargetSubmissionId));

        Sentry.addBreadcrumb({
          message: `Rerunning autograder for submission ${submission_id} (${repository}@${sha})`,
          level: "info"
        });

        // Update repository_check_runs with rerun metadata
        const { error: updateError } = await adminSupabase
          .from("repository_check_runs")
          .update({
            triggered_by: triggered_by,
            is_regression_rerun: true,
            target_submission_id: safeTargetSubmissionId,
            requested_grader_sha: grader_sha ?? null,
            auto_promote_result: auto_promote ?? true
          })
          .eq("id", repository_check_run_id);

        if (updateError) {
          throw new Error(`Failed to update repository check run: ${updateError.message}`);
        }

        // Trigger the workflow, on Forgejo for a Forgejo repository: the bulk rerun page enqueues both.
        const { data: repoRow, error: repoError } = await adminSupabase
          .from("repositories")
          .select("git_provider")
          .eq("id", repository_id)
          .single();
        if (repoError) {
          throw new Error(`Failed to load repository ${repository_id}: ${repoError.message}`);
        }
        await startGradingOn(repoRow.git_provider, repository, sha, scope);

        // Clear the rerun_queued_at flag on the repository after successful trigger
        const { error: clearError } = await adminSupabase
          .from("repositories")
          .update({
            rerun_queued_at: null
          })
          .eq("id", repository_id);

        if (clearError) {
          // Log the error but don't fail the operation since the workflow was already triggered
          scope.setContext("clear_rerun_flag_error", {
            repository_id,
            error_message: clearError.message
          });
          Sentry.captureException(clearError, scope);
        }

        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 200,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        return true;
      }
      case "sync_repo_to_handout": {
        const {
          repository_id,
          repository_full_name,
          template_repo,
          from_sha,
          to_sha,
          sync_strategy,
          upstream_repo_full_name
        } = envelope.args as SyncRepoToHandoutArgs;

        scope.setTag("repository_id", String(repository_id));
        scope.setTag("repository", repository_full_name);
        scope.setTag("template_repo", template_repo);
        scope.setTag("to_sha", to_sha);
        scope.setTag("sync_strategy", sync_strategy ?? "template_pr");
        if (upstream_repo_full_name) {
          scope.setTag("upstream_repo_full_name", upstream_repo_full_name);
        }

        Sentry.addBreadcrumb({
          message: `Syncing ${repository_full_name} to handout SHA ${to_sha} via ${sync_strategy ?? "template_pr"}`,
          level: "info"
        });

        /**
         * The guarded writer, reachable from the catch below.
         *
         * `applyRepositoryUpdate` is built inside the try, after the row read that gives it its
         * predicates, so the catch cannot see it -- and the catch writes too. That write used to
         * be unguarded: a job that threw after losing the race replaced a live revision's
         * sync_data with its own error, so a repository reading "Sync Blocked" with a list of
         * files became "Sync Error" about a failure in a job whose conclusions had already been
         * discarded. Assigned as soon as the predicates exist; undefined before that, which
         * only a failure in the row read itself can reach, and that one still has to be
         * recorded somehow.
         */
        let applyGuardedRepositoryUpdate:
          | ((update: Database["public"]["Tables"]["repositories"]["Update"]) => Promise<boolean>)
          | undefined;
        /** An earlier revision's open pull request, as the row recorded it. Set once the row is read. */
        let carriedForRetry: Record<string, string | number | boolean | string[] | null | undefined> = {};
        /** This job's hold on the repository, from before its first write until it returns. */
        let lease: Awaited<ReturnType<typeof holdRepositoryLease>> = null;

        try {
          // Check to see if the repo is already up to date. Use full-SHA equality
          // (NOT a 6-char prefix — short prefixes can collide and have caused
          // truncated-SHA false-positives in the past, see FixStuckSyncs `[truncated SHA]`).
          const { data: currentRepo, error: currentRepoError } = await adminSupabase
            .from("repositories")
            .select(
              "synced_handout_sha, synced_repo_sha, verified_handout_sha, desired_handout_sha, sync_data, git_provider, assignments(latest_template_sha)"
            )
            .eq("id", repository_id)
            .maybeSingle();
          if (currentRepoError) {
            throw currentRepoError;
          }
          // No row means the repository was deleted with its assignment after this job was
          // queued. Read as "no baseline", it used to fall through to a full sync: on
          // 2026-10-15, 238 of these would have written sync branches into repositories that
          // assignment-delete was archiving. There is nothing left to sync for.
          if (!currentRepo) {
            Sentry.addBreadcrumb({
              message: `Repository ${repository_id} (${repository_full_name}) no longer exists; dropping handout sync`,
              level: "warning"
            });
            console.log(
              `Dropping sync_repo_to_handout for deleted repository ${repository_id} (${repository_full_name})`
            );
            return true;
          }
          // Handout sync only speaks GitHub, so a Forgejo repository would send every call below to
          // GitHub under a name that exists only on Forgejo. queue_repository_syncs no longer queues
          // these; this catches a message queued before that change, or by anything that bypasses it.
          // Dropped without writing sync_data: the Repository Status page already shows Forgejo rows
          // as unavailable, and a retry could never succeed.
          if (currentRepo.git_provider === "forgejo") {
            Sentry.captureMessage(
              `Refusing sync_repo_to_handout for Forgejo repository ${repository_id} (${repository_full_name}): ` +
                "handout sync isn't available for Forgejo repositories yet",
              scope
            );
            return true;
          }
          // The handout revision this repo is actually on, read in the SAME row as
          // synced_repo_sha just above. The envelope's from_sha was recorded when the job
          // was queued, and a second handout revision queued while the first sync was in
          // flight leaves it stale: classifying with a stale from_sha against a current
          // synced_repo_sha makes the files the FIRST sync installed look like the
          // student's work, so the second sync skips its own machine-written content and
          // can block on it. Both sides of the comparison have to come from one moment.
          //
          // Null is an answer too: a seed left a commit whose handout isn't known. from_sha must not stand in for
          // it, because the repository's files needn't come from that revision any more.
          const currentSyncedHandoutSha = currentRepo.synced_handout_sha;
          const start = syncStart(currentRepo);
          // The revision the row is WAITING for, read in the same breath. It is the only
          // ordering between two revisions available anywhere in this handler -- shas do not
          // compare -- and queueing sets it to the revision it queues, so a job whose to_sha is
          // not this value has been superseded.
          const currentDesiredHandoutSha = currentRepo?.desired_handout_sha ?? null;

          if (currentRepo?.synced_handout_sha === to_sha) {
            Sentry.addBreadcrumb({
              message: `Repository ${repository_full_name} is already up to date`,
              level: "info"
            });
            return true;
          }

          // Establish the direction before anything is written, and before the in_progress marker
          // below: a stale job that rewrote sync_data on its way to doing nothing would overwrite
          // the blocked status a live revision is relying on. A job the handout has moved past is
          // finished work, not failed work: archive it and report success, because requeueing it
          // only redelivers the same stale revision.
          //
          // Only "stale" stops here, and an "undetermined" answer that cannot rule it out.
          // "identical" goes down the ordinary path, which finds no
          // changed files and records the revision: the early return above covers the case
          // where the row already holds to_sha, so what is left is a row holding no revision at
          // all, and skipping that one would leave it holding none.
          // The revision the assignment is advertising right now, which is what tells a
          // force-pushed handout apart from a job the handout has moved past. Read from the
          // same row as everything else above, so it costs no extra query.
          const advertisedHandoutSha = currentRepo?.assignments?.latest_template_sha ?? null;
          const direction = await classifyHandoutDirection(
            template_repo,
            currentSyncedHandoutSha,
            to_sha,
            advertisedHandoutSha,
            scope
          );
          scope.setTag("handout_direction", direction);
          if (direction === "rewritten") {
            Sentry.addBreadcrumb({
              message:
                `Handout ${template_repo} no longer contains ${(currentSyncedHandoutSha ?? "").substring(0, 7)}, ` +
                `but ${to_sha.substring(0, 7)} is the revision the assignment advertises: its history was ` +
                `rewritten, so ${repository_full_name} syncs from the merge base`,
              level: "warning"
            });
          }
          // A compare that failed rather than answered. The one ordering available without
          // GitHub is desired_handout_sha: queueing sets it to the revision it queues, so a job
          // carrying exactly that revision is the newest one there is and cannot be the stale
          // job this check exists to stop. Anything else waits for a compare that answers,
          // without writing to the row -- a stale job's error would replace the status a live
          // revision is relying on. Bounded like the lost-race retry below: past it, this job is
          // dropped and the row is left to the revision that superseded it, which never rolls
          // a repository back.
          if (direction === "undetermined" && to_sha !== currentDesiredHandoutSha) {
            const currentRetryCount = envelope.retry_count ?? 0;
            if (currentRetryCount >= 5) {
              Sentry.captureMessage(
                `Could not establish whether ${to_sha.substring(0, 7)} is newer than the revision ` +
                  `${repository_full_name} is on after ${currentRetryCount} attempts, and it is not the ` +
                  `revision the row is waiting for; dropping this job rather than risking a rollback`,
                scope
              );
              return true;
            }
            const backoffSeconds = computeBackoffSeconds(30, currentRetryCount);
            // On handout_sync the claim-checked requeue also archives the original, so there is
            // nothing left for the caller to ack: false, or it would try to archive it again.
            if (handoutClaimFor(queueName, meta)) {
              await requeueAndArchive(adminSupabase, envelope, backoffSeconds, scope, queueName, meta);
              return false;
            }
            return await requeueWithDelay(adminSupabase, envelope, backoffSeconds, scope, queueName);
          }
          if (direction === "stale") {
            Sentry.addBreadcrumb({
              message:
                `Skipping sync of ${repository_full_name} to ${to_sha.substring(0, 7)}: the repository is ` +
                `on ${(currentSyncedHandoutSha ?? "").substring(0, 7)}, which the handout reached later`,
              level: "warning"
            });
            return true;
          }

          // The pull request an EARLIER revision opened, read from the row that was already
          // fetched above so it costs no extra query. Both outcomes that end without one of
          // their own carry it forward: a blocked revision and a terminal failure. That PR is
          // still open on GitHub and is still the thing the student has to merge, so writing
          // sync_data without it would delete the instructor's only link to it and move the
          // row out of the "PR Open" status into one that says there is nothing to act on.
          //
          // Read BEFORE the in_progress marker is written, and written INTO it, because the
          // marker replaces sync_data wholesale. A job killed after planting the marker leaves
          // the row holding only the marker, so a redelivery read the PR fields out of an
          // object that no longer had them and the link was gone for good -- carried by nothing
          // into the blocked or terminal result that followed.
          const priorSyncData = (currentRepo?.sync_data ?? {}) as RecordedSyncPullRequest & {
            pr_url?: string;
            pr_state?: string;
          };
          const carriedPr: typeof carriedForRetry =
            priorSyncData.pr_state === "open" && priorSyncData.pr_number
              ? {
                  pr_number: priorSyncData.pr_number,
                  pr_url: priorSyncData.pr_url,
                  pr_state: priorSyncData.pr_state,
                  branch_name: priorSyncData.branch_name,
                  // What its merge will deliver (see deliveredHandoutSha). Not when it left files to the student:
                  // those paths are not carried, and without them the merge would look complete.
                  ...(priorSyncData.unresolved_paths?.length
                    ? {}
                    : {
                        handout_sha: priorSyncData.handout_sha,
                        pr_head_sha: priorSyncData.pr_head_sha,
                        base_branch: priorSyncData.base_branch,
                        from_repo_sha: priorSyncData.from_repo_sha,
                        from_verified_handout: priorSyncData.from_verified_handout,
                        verifiable_delivery: priorSyncData.verifiable_delivery
                      })
                }
              : {};
          // The same, with all that is known about the pull request, for the states a retry of this job starts
          // from. It would otherwise find the pull request without knowing which files that left to the student.
          carriedForRetry =
            "pr_number" in carriedPr
              ? {
                  ...carriedPr,
                  handout_sha: priorSyncData.handout_sha,
                  pr_head_sha: priorSyncData.pr_head_sha,
                  base_branch: priorSyncData.base_branch,
                  from_repo_sha: priorSyncData.from_repo_sha,
                  from_verified_handout: priorSyncData.from_verified_handout,
                  verifiable_delivery: priorSyncData.verifiable_delivery,
                  unresolved_paths: priorSyncData.unresolved_paths
                }
              : {};

          // WHAT THIS JOB SAW WHEN IT STARTED, and the price of writing anything after the
          // long GitHub work without checking it is still true.
          //
          // `processBatch` runs a batch of messages concurrently and `queue_repository_syncs`
          // serializes nothing per repository, so two jobs for the same repository -- H2 and
          // H3, or one message and its redelivery after the visibility timeout -- can both
          // read the row at H1 and both classify as forward. The direction check above cannot
          // see that: it runs before the work, and the overlap happens after. Whichever
          // FINISHES second then writes its own outcome over the other's, and the outcomes are
          // not interchangeable: an older merged job regresses synced_handout_sha and
          // desired_handout_sha to its own to_sha, and an older blocked job replaces a live
          // revision's blocked status and unresolved paths with its own.
          //
          // So every terminal write goes through here, and carries TWO predicates.
          //
          // The revision is the first, and on its own it is not enough: the blocked outcome
          // and the terminal-failure outcome deliberately leave synced_handout_sha where it
          // is, so after the first of two overlapping jobs finishes with either of them the
          // column still holds the value BOTH jobs classified against -- and the older job's
          // write matches, and replaces a live revision's blocker with its own. The same holds
          // for two jobs that each end with an open pull request: neither advances the column,
          // and the older one orphans the newer one's PR.
          //
          // The second predicate is the job's own in_progress marker. Each job writes one
          // before it starts the long work, carrying the pgmq message id that only it has, and
          // every write that follows -- by the worker, by this function, by the webhook
          // recording a merge -- replaces sync_data wholesale. So "the marker is still mine"
          // is exactly the question "has anything else touched this repository since I began",
          // which is the question the revision alone could not answer.
          //
          // Postgres decides both. A zero-row result means this job's conclusions describe a
          // repository that no longer exists in that state; they are discarded rather than
          // applied -- see `retireStaleSync` for what happens to the job.
          const applyRepositoryUpdate = async (
            update: Database["public"]["Tables"]["repositories"]["Update"],
            { requireOwnMarker }: { requireOwnMarker: boolean }
          ): Promise<boolean> => {
            let guarded = adminSupabase.from("repositories").update(update).eq("id", repository_id);
            if (!requireOwnMarker) {
              // The row was read before the lease was taken. A seed that finished in between can leave the handout
              // columns alone and still replace the baseline this job would classify against.
              const baseline = currentRepo.synced_repo_sha;
              guarded =
                baseline === null ? guarded.is("synced_repo_sha", null) : guarded.eq("synced_repo_sha", baseline);
            }
            // `.eq` on a null value matches nothing in SQL, so a row that records no revision
            // needs `.is`. Getting this wrong would make every first sync of a repository look
            // stale and discard its own result.
            guarded =
              currentSyncedHandoutSha === null
                ? guarded.is("synced_handout_sha", null)
                : guarded.eq("synced_handout_sha", currentSyncedHandoutSha);
            // And the revision the row was waiting for. Without it, an OLDER job could plant
            // its marker after desired_handout_sha had already advanced to a newer one, finish,
            // write desired back to its own target -- and the newer job, finding the row now
            // waiting for the older revision, would retire itself as superseded. The newest
            // update lost, and every predicate satisfied. Ordering the contenders at CLAIM time
            // is what stops it, which is why this predicate is on the marker write too.
            guarded =
              currentDesiredHandoutSha === null
                ? guarded.is("desired_handout_sha", null)
                : guarded.eq("desired_handout_sha", currentDesiredHandoutSha);
            if (requireOwnMarker) {
              // A JSON-subfield filter, which PostgREST supports directly (`data->>type` is
              // used the same way in github-repo-webhook). The marker writes msg_id as a
              // number, so the text form of it is what `->>` compares.
              guarded = guarded.eq("sync_data->>msg_id", String(meta.msg_id));
            }
            const { data, error } = await guarded.select("id");
            if (error) throw error;
            const applied = (data?.length ?? 0) > 0;
            if (!applied) scope.setTag("sync_write_lost_race", "true");
            return applied;
          };
          applyGuardedRepositoryUpdate = (update) => applyRepositoryUpdate(update, { requireOwnMarker: true });

          /**
           * Records what a finished sync delivered, the status and the commits in one statement. Postgres writes it
           * only while this job holds the lease, its own marker is in place, and the row is still on the handout this
           * job started from. A newer desired_handout_sha stays: the row then reads as behind, which it is. A new
           * syncedRepoSha without a verifiedHandoutSha clears verified_handout_sha: it was verified at another commit.
           */
          const recordSync = async (
            syncData: Json,
            shas: { syncedRepoSha?: string | null; syncedHandoutSha?: string; verifiedHandoutSha?: string }
          ): Promise<boolean> => {
            // function-grants: service-role
            const { data, error } = await adminSupabase.rpc("update_repository_metadata_with_lease", {
              p_repository_id: repository_id,
              p_owner_token: lease!.ownerToken,
              p_check_expected_synced_handout_sha: true,
              p_expected_synced_handout_sha: currentSyncedHandoutSha,
              p_expected_sync_msg_id: meta.msg_id,
              // Whatever blocked an earlier revision is settled by this outcome.
              p_clear_sync_block: true,
              p_sync_data: syncData,
              p_desired_handout_sha: to_sha,
              ...(shas.syncedRepoSha ? { p_synced_repo_sha: shas.syncedRepoSha } : {}),
              ...(shas.syncedHandoutSha ? { p_synced_handout_sha: shas.syncedHandoutSha } : {}),
              ...(shas.verifiedHandoutSha ? { p_verified_handout_sha: shas.verifiedHandoutSha } : {})
            });
            if (error) throw error;
            if (data === true) return true;
            lease!.assertHeld();
            scope.setTag("sync_write_lost_race", "true");
            return false;
          };

          /**
           * What to do with a job whose write found the row already moved on.
           *
           * Not simply "drop it": the job that won the race may be the OLDER revision, in
           * which case this one carries the update the instructor is waiting for and dropping
           * it leaves the repository behind with nothing queued. So the row is re-read, and
           * three answers come out of it.
           *
           * If the row already records this job's own target, the work is accounted for and
           * the message is finished.
           *
           * If the row's desired_handout_sha is some OTHER revision, this job is not carrying
           * the one anyone is waiting for -- queueing raises that column to the revision it
           * queues -- so it is dropped. That is the answer that keeps two overlapping jobs
           * from trading the repository back and forth: without it, each requeue re-ran the
           * full sync and re-planted its own marker, knocking the other one out, five times
           * each before retry_count stopped them. desired_handout_sha is the only ordering
           * between two revisions available here, since shas do not compare.
           *
           * Otherwise this job IS carrying the wanted revision, and it is requeued to run
           * again against the state that is actually there, which is the only way its
           * classification can be correct.
           *
           * Returns true when the message itself is done, because a requeued copy is a new
           * message -- and false when a requeue was needed but its send failed, which leaves
           * the original unarchived so pgmq redelivers it rather than losing the work. On
           * handout_sync a requeue is claim-checked and archives the original itself, so it
           * returns false there too.
           * `retry_count` bounds the requeues at the same 5 the circuit breaker uses, and
           * pgmq's read_ct bounds it again if this path is ever reached without requeueing.
           */
          const retireStaleSync = async (): Promise<boolean> => {
            const { data: fresh } = await adminSupabase
              .from("repositories")
              .select("synced_handout_sha, desired_handout_sha")
              .eq("id", repository_id)
              .maybeSingle();
            if (!fresh) {
              // The repository row is gone -- the assignment was deleted while this ran. There
              // is nothing to write to and nothing a retry could find, so the job is finished.
              scope.setTag("stale_sync_row_missing", "true");
              Sentry.addBreadcrumb({
                message: `Repository ${repository_id} (${repository_full_name}) no longer exists; dropping its sync job`,
                level: "info"
              });
              return true;
            }
            const freshSha = fresh.synced_handout_sha ?? null;
            scope.setTag("stale_sync_row_sha", (freshSha ?? "none").substring(0, 7));
            if (freshSha === to_sha) {
              Sentry.addBreadcrumb({
                message:
                  `Sync of ${repository_full_name} to ${to_sha.substring(0, 7)} finished after another job ` +
                  `already recorded that revision; discarding this job's duplicate bookkeeping`,
                level: "info"
              });
              return true;
            }
            if (fresh.desired_handout_sha && fresh.desired_handout_sha !== to_sha) {
              scope.setTag("stale_sync_superseded_by", fresh.desired_handout_sha.substring(0, 7));
              Sentry.addBreadcrumb({
                message:
                  `Sync of ${repository_full_name} to ${to_sha.substring(0, 7)} lost the write race and the ` +
                  `repository is now waiting for ${fresh.desired_handout_sha.substring(0, 7)}; dropping this job ` +
                  `rather than requeueing a revision nobody is waiting for`,
                level: "info"
              });
              return true;
            }
            const currentRetryCount = envelope.retry_count ?? 0;
            if (currentRetryCount >= 5) {
              Sentry.captureMessage(
                `Sync of ${repository_full_name} to ${to_sha.substring(0, 7)} lost the write race ` +
                  `${currentRetryCount} times; giving up and leaving the row as the winning job left it`,
                scope
              );
              return true;
            }
            Sentry.addBreadcrumb({
              message:
                `Sync of ${repository_full_name} to ${to_sha.substring(0, 7)} was classified against ` +
                `${(currentSyncedHandoutSha ?? "none").substring(0, 7)} but the row now reads ` +
                `${(freshSha ?? "none").substring(0, 7)}; requeueing rather than writing a stale conclusion`,
              level: "warning"
            });
            // False, not true, when the send failed. Returning true archives this message, and
            // archiving the only copy of a job whose replacement never went loses the revision
            // outright -- the row stays on the competing job's state with nothing scheduled to
            // fix it. Unarchived, pgmq redelivers after the visibility timeout.
            //
            // On handout_sync the claim-checked requeue archives the original itself, in the same
            // transaction as the send, so this returns false there: true would have the worker
            // ack a message that is already gone.
            if (handoutClaimFor(queueName, meta)) {
              await requeueAndArchive(adminSupabase, envelope, 30, scope, queueName, meta);
              return false;
            }
            return await requeueWithDelay(adminSupabase, envelope, 30, scope, queueName);
          };

          // Taken before the first write and before anything reaches GitHub. Busy is not an error: the catch below
          // must not record it on a row that the other job is working on.
          lease = await holdRepositoryLease(adminSupabase, repository_id, "sync_repo_to_handout");
          if (lease === null) throw new RepositoryLeaseBusyError(repository_id);
          const signal = meta.signal ? AbortSignal.any([meta.signal, lease.signal]) : lease.signal;

          // Persist an "in_progress" marker BEFORE the long work. This gives us
          // (a) durable evidence of the attempt even if the Edge Function isolate
          // is killed mid-handler (e.g. memory limit exceeded) — without this,
          // sync_data stays at the default `{}` and the repo looks like it was
          // never even tried, and (b) operational visibility (we can spot stuck
          // rows immediately in SQL without scraping pgmq).
          //
          // Guarded like every other write: a job that has already lost the race writes an
          // in_progress marker over a live revision's status and then does minutes of GitHub
          // work whose result is thrown away. Failing here costs nothing and skips all of it.
          //
          // This write is the one that PLANTS the marker, so it cannot require it: only the
          // revision is checked here.
          if (
            !(await applyRepositoryUpdate(
              {
                sync_data: {
                  // Carried through the marker so a redelivery can still find it.
                  ...carriedForRetry,
                  status: "in_progress",
                  started_at: new Date().toISOString(),
                  // The token every write after this one is matched against. pgmq gives each
                  // message its own id, so this is what makes the marker this job's and not
                  // another's.
                  msg_id: meta.msg_id,
                  from_sha,
                  to_sha,
                  sync_strategy: sync_strategy ?? "template_pr"
                }
              },
              { requireOwnMarker: false }
            ))
          ) {
            return await retireStaleSync();
          }

          /** Records why this attempt failed, and leaves the message to come back after its visibility timeout. */
          const leaveForRedelivery = async (kind: string, reason: string): Promise<boolean> => {
            scope.setTag("sync_redeliver_kind", kind);
            const applied = await applyRepositoryUpdate(
              {
                sync_data: {
                  ...carriedForRetry,
                  last_sync_attempt: new Date().toISOString(),
                  last_sync_error: reason,
                  status: "error",
                  error_kind: kind,
                  msg_id: meta.msg_id,
                  from_sha,
                  to_sha
                }
              },
              { requireOwnMarker: true }
            );
            if (!applied) return await retireStaleSync();
            console.warn(`[sync] ${repository_full_name}: ${kind}; leaving msg_id=${meta.msg_id} for redelivery`);
            return false;
          };

          // For fork-based assignments (mode 2 / mode 3) GitHub already knows the
          // upstream — one call to POST /repos/{owner}/{repo}/merge-upstream
          // fast-forwards or merges the fork. Skip the PR-based handout-sync
          // flow entirely on success. Fall back to template_pr if GitHub reports
          // the branch has diverged or the repo is no longer a fork.
          if (sync_strategy === "fork_merge_upstream") {
            const merge = await github.mergeForkUpstream(
              repository_full_name,
              "main",
              upstream_repo_full_name ?? null,
              scope,
              signal
            );
            lease.assertHeld();
            // As when either engine below finds that: nothing is recorded as delivered, and the next attempt works with the
            // new default branch.
            if (merge.kind === "default_branch_moved") {
              return await leaveForRedelivery("branch_moved_before_pr", merge.message);
            }
            if (merge.kind === "synced" || merge.kind === "already_up_to_date") {
              // GitHub merged the upstream itself, so anything that blocked a template_pr
              // attempt on an earlier revision is delivered now.
              const applied = await recordSync(
                {
                  last_sync_attempt: new Date().toISOString(),
                  status: merge.kind === "synced" ? "merged_via_fork_sync" : "no_changes_needed",
                  sync_strategy: "fork_merge_upstream",
                  upstream_repo_full_name: upstream_repo_full_name ?? null,
                  merge_sha: merge.mergedSha,
                  upstream_sha: merge.upstreamSha
                },
                {
                  syncedHandoutSha: to_sha,
                  syncedRepoSha: merge.mergedSha,
                  // Only when GitHub merged this very revision: it merges the upstream's head, which can be another
                  // one. And a fork of a student's earlier repository got that student's work, not the handout.
                  verifiedHandoutSha:
                    merge.upstreamSha === to_sha &&
                    upstream_repo_full_name?.toLowerCase() === template_repo.toLowerCase()
                      ? to_sha
                      : undefined
                }
              );
              if (!applied) return await retireStaleSync();
              recordMetric(
                adminSupabase,
                {
                  method: envelope.method,
                  status_code: 200,
                  class_id: envelope.class_id,
                  debug_id: envelope.debug_id,
                  enqueued_at: meta.enqueued_at,
                  log_id: envelope.log_id
                },
                scope
              );
              return true;
            }
            // dirty / not_a_fork → fall through to the template_pr path so the
            // student can resolve conflicts via PR review.
            scope.setTag("fork_merge_upstream_fallback", merge.kind);
            Sentry.addBreadcrumb({
              message:
                `fork_merge_upstream returned ${merge.kind} for ${repository_full_name}; ` +
                `falling back to template_pr sync`,
              level: "warning"
            });
          }

          // The repo-side commit the last sync produced, and the baseline the conflict guard
          // classifies against: a file that differs from it is the student's own work.
          //
          // A missing baseline is passed through as null rather than replaced with the
          // repository's first commit. That fallback compared two unrelated trees -- the root
          // commit of the student's repo against the handout at from_sha -- so on a repository
          // whose row predates the column, nearly every changed file came back content_differs
          // or only_in_your_repo. Binaries were skipped, text patches failed against stale root
          // content and were skipped too, and a repository where the student had changed nothing
          // reported blocked_by_student_changes. With null, the guard falls back to comparing
          // repository content against the handout at from_sha, which is what a baseline tree
          // approximates in the first place.
          const syncedRepoSha = currentRepo?.synced_repo_sha ?? null;
          if (!syncedRepoSha) {
            Sentry.addBreadcrumb({
              message: `No synced_repo_sha recorded for ${repository_full_name}; classifying against the handout itself`,
              level: "info"
            });
          }

          // Use the shared sync helper
          const syncParams = {
            repositoryFullName: repository_full_name,
            templateRepo: template_repo,
            fromSha: currentSyncedHandoutSha,
            toSha: to_sha,
            fromVerifiedHandout: start.from_verified_handout,
            syncedRepoSha,
            autoMerge: true,
            waitBeforeMerge: 2000,
            adminSupabase,
            scope,
            // A rewritten handout cannot be read with a three-dot compare: it reports only what
            // changed on the new side since the merge base, so a file the rewrite DROPPED, or a
            // change it reverted, is invisible and the sync finds nothing to do. Tree-to-tree
            // is the only diff that describes the state the repository now has to be in.
            diffStrategy: direction === "rewritten" ? ("rewritten" as const) : ("descendant" as const)
          };
          // The queue decides the engine (docs/operations/handout-sync-worker.md): the git worker reads
          // `handout_sync`, and every other queue keeps the REST path. Same `SyncResult` either way.
          const result =
            handoutSyncEngineFor(meta.queue_name) === "git"
              ? await syncRepositoryToHandoutGit({
                  ...syncParams,
                  repositoryId: repository_id,
                  retryCount: envelope.retry_count ?? 0,
                  jobId: String(meta.msg_id),
                  signal
                })
              : await syncRepositoryToHandout({ ...syncParams, recordedPullRequest: priorSyncData, lease });
          // Nothing is reported as delivered by a job that lost the repository on the way.
          if (result.success) lease.assertHeld();

          if (!result.success) {
            // A TERMINAL failure is about this one repository and fails the same way on every
            // attempt: a student pushed their own commits onto the sync branch, the branch moved
            // while it was being checked, or the update needs more per-file reads than one sync
            // is allowed to make. Throwing sent those
            // through the generic error path, which opens a 30-second circuit breaker keyed
            // `<org>:sync_repo_to_handout` and feeds the 8-hour org-wide trip, so one student's
            // branch paused handout syncs for a whole course org, once per attempt, six times
            // over before the job dead-lettered. Record it on the repository and archive the job.
            //
            // `terminal_reason` is the stable code the helper carries across that flattening,
            // because `success: false` is where the error's class is lost.
            const terminalReason = result.terminal_reason;
            if (terminalReason) {
              scope.setTag("terminal_sync_error", terminalReason);
              // Neither sha moves: nothing reached the repository, and the revision it is on is
              // still the revision it is on.
              //
              // sync_blocked_at is set here for the same reason the blocked outcome sets it, and
              // it is the same trap either way. queue_repository_syncs raised
              // desired_handout_sha to the latest sha before this job ran, so the row now reads
              // desired = latest with a sync that delivered nothing. Without the timestamp the
              // only clause that could still reach it is p_force, recoverable from the Sync
              // button, invisible to every other caller, including the autograder toggle, which
              // would then report an assignment fully propagated while this repository still
              // holds the wrong workflow. A state a person has to act on has to be a state the
              // enqueue condition can see.
              //
              // No automated re-enqueue can loop on this: queue_repository_syncs is the only
              // producer of sync_repo_to_handout jobs, and it opens with an auth.uid() check, so
              // every job exists because a person asked for one. A repository that keeps failing
              // this way costs one job per press, which is exactly what pressing Sync means.
              const applied = await applyRepositoryUpdate(
                {
                  sync_blocked_at: new Date().toISOString(),
                  // The code names the case; the message the error class carries names what the
                  // person has to do about it: merge or close the pull request, wait for the
                  // branch to settle, split the handout change. Taking that message as-is keeps
                  // the two from drifting apart.
                  sync_block_reason: `${terminalReason}: ${result.error ?? "no further detail was recorded"}`,
                  sync_data: {
                    // The pull request an earlier revision opened, for the same reason the
                    // blocked outcome carries it: it is still open on GitHub, it is still the
                    // thing the student has to merge, and replacing sync_data wholesale would
                    // delete the instructor's only link to it and drop the row from "PR Open"
                    // into "Sync Error" -- reporting a repository as having nothing to act on
                    // when what it has is a pull request waiting.
                    ...carriedPr,
                    last_sync_attempt: new Date().toISOString(),
                    last_sync_error: result.error ?? terminalReason,
                    status: "error",
                    terminal_reason: terminalReason,
                    // WHICH revision failed, recorded for the same reason the blocked outcome
                    // records it. sync_blocked_at says a person is needed and says nothing
                    // about what for; when the older pull request carried above is merged, the
                    // webhook has to decide whether that merge resolved this failure or is
                    // unrelated to it, and without the revision it cannot tell -- it cleared
                    // the marker and overwrote this state, leaving a repository stuck on the
                    // older revision that non-forced queueing then skipped as up to date.
                    blocked_handout_sha: to_sha
                  }
                },
                { requireOwnMarker: true }
              );
              if (!applied) return await retireStaleSync();
              Sentry.addBreadcrumb({
                message: `Sync of ${repository_full_name} stopped terminally (${terminalReason}); a human has to act on it`,
                level: "warning"
              });
              return true;
            }
            // A failure about this job alone (a deadline, a full disk, a lost lease): nothing
            // here says GitHub is unhealthy, so it must not reach the generic path below, whose
            // requeue opens the `<org>:sync_repo_to_handout` circuit and pauses handout delivery
            // for the whole org over one slow repository. Record why on the row, guarded like
            // every other write and keeping this message's marker, and return false WITHOUT
            // archiving or requeueing: the message comes back after its visibility timeout, and
            // the queue's read cap dead-letters one that keeps failing. The REST path sets
            // redeliver_kind too, when somebody moved its branch (SyncRedeliveryError).
            if (result.redeliver_kind) {
              return await leaveForRedelivery(result.redeliver_kind, result.error ?? result.redeliver_kind);
            }
            throw new Error(result.error || "Sync failed");
          }

          // Update repository with sync status.
          //
          // The handout held something new and none of it could be written, because every
          // changed file is the student's own work. synced_handout_sha deliberately does
          // NOT advance: recording this as synced would mark an update delivered that never
          // reached the repo, permanently, with no PR to point at. Leaving it behind while
          // desired_handout_sha advances is what makes the repo show up as out of date.
          if (result.blocked_by_student_changes) {
            // desired_handout_sha is NOT written here. queue_repository_syncs already set
            // it to the latest template sha before it enqueued this job, so writing it
            // again is a no-op, and leaving it high is what keeps the repo reading as
            // behind the handout. What makes the repo retryable is sync_blocked_at:
            // queue_repository_syncs enqueues a repo carrying that timestamp even when
            // desired_handout_sha already matches. The column holds where sync_data.status
            // could not; 20260913120000 records why.
            //
            // Re-running a blocked sync re-classifies, re-blocks, and overwrites this same
            // object, so repeated attempts accumulate nothing.
            //
            // `carriedPr` keeps the pull request an EARLIER revision opened; see where it is
            // built for why dropping it would cost the instructor their only link to it.
            const blockingPaths = result.unresolved_paths ?? [];
            const namedPaths = blockingPaths.slice(0, 3).join(", ");
            const applied = await applyRepositoryUpdate(
              {
                sync_blocked_at: new Date().toISOString(),
                sync_block_reason:
                  `${blockingPaths.length} file(s) changed in the handout are the student's own work` +
                  (namedPaths
                    ? `: ${namedPaths}${blockingPaths.length > 3 ? ` and ${blockingPaths.length - 3} more` : ""}`
                    : ""),
                sync_data: {
                  ...carriedPr,
                  last_sync_attempt: new Date().toISOString(),
                  status: "blocked_by_student_changes",
                  blocked_handout_sha: to_sha,
                  unresolved_paths: blockingPaths
                }
              },
              { requireOwnMarker: true }
            );
            if (!applied) return await retireStaleSync();
            Sentry.addBreadcrumb({
              message:
                `Handout ${to_sha.substring(0, 7)} not delivered to ${repository_full_name}: ` +
                `${(result.unresolved_paths ?? []).length} changed file(s) are the student's own work`,
              level: "warning"
            });
          } else if (result.no_changes) {
            // The two shas move together or not at all. synced_repo_sha is the baseline the
            // conflict guard classifies against, so advancing synced_handout_sha on its own
            // leaves the baseline describing an older tree. That matters most on the recheck
            // this outcome can come from: someone hand-applied the handout's changes, the repo
            // genuinely holds to_sha's content, and with a stale baseline every hand-applied
            // path reads as the student's own work against content that is already correct,
            // making the repo likelier to block on every revision after this one.
            //
            // The head has to be the one the helper read while it reached that decision.
            // Fetching it here instead would pick up a push the student made in between and
            // record their work as the machine-written baseline, which is the single mistake
            // this guard exists to prevent. So when the helper reports no head, the baseline
            // stays where it is: their work keeps reading as theirs.
            const helperRepoHead = result.repo_head_sha;
            const applied = await recordSync(
              {
                last_sync_attempt: new Date().toISOString(),
                status: "no_changes_needed",
                ...(result.unresolved_paths?.length ? { unresolved_paths: result.unresolved_paths } : {})
              },
              {
                syncedHandoutSha: to_sha,
                syncedRepoSha: helperRepoHead,
                verifiedHandoutSha: result.verified_delivered_handout_sha
              }
            );
            if (!applied) return await retireStaleSync();
          } else {
            // The block is cleared on both shapes. A merge delivered the update; an open pull request is
            // the thing the student has to act on, and the instructor has a link to click.
            // Neither is a repo the Sync button should have to force its way past.
            const { syncData, shas } = syncPullRequestOutcome(result, to_sha, priorSyncData, new Date(), start);
            const applied = await recordSync(syncData as Json, shas);
            if (!applied) return await retireStaleSync();
          }

          recordMetric(
            adminSupabase,
            {
              method: envelope.method,
              status_code: 200,
              class_id: envelope.class_id,
              debug_id: envelope.debug_id,
              enqueued_at: meta.enqueued_at,
              log_id: envelope.log_id
            },
            scope
          );
          return true;
        } catch (error) {
          if (error instanceof RepositoryLeaseBusyError) throw error;
          // Nor may a job that lost the repository write about it: another job may be working on it by now. An aborted
          // request fails with an error of its own, so the lease is what tells.
          if (error instanceof RepositoryLeaseLostError || lease?.signal.aborted) {
            throw error instanceof RepositoryLeaseLostError
              ? error
              : new RepositoryLeaseLostError(repository_id, { cause: error });
          }
          console.trace(error);
          // Update repository with error status -- guarded, so a job that has already lost the
          // race does not replace a live revision's state with its own failure. A zero-row
          // result is that case and is not an error to report: this job's account of the
          // repository is simply not the one that counts any more.
          const errMsg = error instanceof Error ? error.message : String(error);
          const nowIso = new Date().toISOString();
          // The webhook ignores the merge of a pull request that isn't recorded here, so both branches carry it.
          const errorSyncData: Database["public"]["Tables"]["repositories"]["Update"] = isGitHubArchivedRepoError(error)
            ? {
                sync_blocked_at: nowIso,
                sync_block_reason: `repo_archived: ${errMsg}`,
                sync_data: {
                  ...carriedForRetry,
                  last_sync_attempt: nowIso,
                  last_sync_error: errMsg,
                  status: "error",
                  terminal_reason: "repo_archived",
                  blocked_handout_sha: to_sha
                }
              }
            : {
                sync_data: {
                  ...carriedForRetry,
                  last_sync_attempt: nowIso,
                  last_sync_error: errMsg,
                  status: "error"
                }
              };
          try {
            if (applyGuardedRepositoryUpdate) {
              const applied = await applyGuardedRepositoryUpdate(errorSyncData);
              if (!applied) {
                scope.setTag("error_write_lost_race", "true");
                Sentry.addBreadcrumb({
                  message:
                    `Not recording this job's failure on ${repository_full_name}: another job has written to the ` +
                    `repository since this one began, so this error describes a state that is no longer there`,
                  level: "info"
                });
              }
            } else {
              // Only reachable when the read that builds the predicates is itself what failed.
              const { error: updateError } = await adminSupabase
                .from("repositories")
                .update(errorSyncData)
                .eq("id", repository_id);
              if (updateError) throw updateError;
            }
          } catch (updateError) {
            console.error("Failed to update repository with error status:", updateError);
            Sentry.captureException(updateError, scope);
          }
          throw error;
        } finally {
          await lease?.release();
        }
      }
      case "fetch_repo_analytics": {
        const {
          assignment_id,
          org,
          repository_id: singleRepoId,
          repository_ids: repositoryIdBatch
        } = envelope.args as FetchRepoAnalyticsArgs;

        if (envelope.class_id == null) {
          throw new Error("fetch_repo_analytics requires class_id in envelope");
        }
        const classId = envelope.class_id;

        scope.setTag("assignment_id", String(assignment_id));
        scope.setTag("org", org);
        if (singleRepoId != null) scope.setTag("repository_id", String(singleRepoId));
        if (repositoryIdBatch != null && repositoryIdBatch.length > 0) {
          scope.setTag("repository_batch_size", String(repositoryIdBatch.length));
        }

        Sentry.addBreadcrumb({
          message: `Fetching repo analytics for assignment ${assignment_id} in org ${org}${
            singleRepoId != null
              ? ` (repo ${singleRepoId} only)`
              : repositoryIdBatch != null && repositoryIdBatch.length > 0
                ? ` (batch of ${repositoryIdBatch.length} repos)`
                : ""
          }`,
          level: "info"
        });

        let repos: { id: number; repository: string; assignment_id: number; class_id: number }[] = [];
        try {
          // Repos: single (UI), explicit batch (bulk enqueue), or all ready for assignment (legacy)
          const query = adminSupabase
            .from("repositories")
            .select("id, repository, assignment_id, class_id, git_provider")
            .eq("assignment_id", assignment_id)
            .eq("is_github_ready", true);
          if (singleRepoId != null) {
            query.eq("id", singleRepoId);
          } else if (repositoryIdBatch != null && repositoryIdBatch.length > 0) {
            query.in("id", repositoryIdBatch);
          }
          const { data: reposData, error: reposError } = await query;

          if (reposError) throw reposError;
          const fetchedRepos = reposData ?? [];
          repos = fetchedRepos.filter((r) => r.git_provider === "github");
          const skippedNonGitHubCount = fetchedRepos.length - repos.length;
          if (skippedNonGitHubCount > 0) {
            Sentry.addBreadcrumb({
              message: `Skipped ${skippedNonGitHubCount} non-GitHub repository(ies) in fetch_repo_analytics`,
              level: "info"
            });
          }
          if (repos.length === 0) {
            Sentry.addBreadcrumb({ message: "No repositories found for assignment", level: "info" });
            // Single-repo UI refresh sets repository_analytics_fetch_status to "fetching" in
            // enqueue_repo_analytics_fetch; reconcile if the repo is missing from the worker query
            // (e.g. not GitHub-ready or non-GitHub), so the row does not stay stuck in "fetching".
            if (singleRepoId != null) {
              const errMessage =
                skippedNonGitHubCount > 0
                  ? "Repository analytics are only collected from GitHub."
                  : "No GitHub-ready repository matched this request (repository may not be GitHub-ready yet).";
              const { error: reconcileErr } = await adminSupabase.from("repository_analytics_fetch_status").upsert(
                {
                  assignment_id,
                  class_id: classId,
                  repository_id: singleRepoId,
                  last_fetched_at: null,
                  status: "error",
                  error_message: errMessage
                },
                { onConflict: "assignment_id,repository_id" }
              );
              if (reconcileErr) {
                console.error("[repo-analytics] Failed to reconcile fetch status (empty repo list):", reconcileErr);
                Sentry.captureException(reconcileErr, scope);
              } else {
                Sentry.addBreadcrumb({
                  message: "Reconciled repository_analytics_fetch_status after empty repo query (single-repo)",
                  level: "warning",
                  data: {
                    assignment_id,
                    class_id: classId,
                    repository_id: singleRepoId,
                    debug_id: envelope.debug_id,
                    enqueued_at: meta.enqueued_at
                  }
                });
              }
            }
            recordMetric(
              adminSupabase,
              {
                method: envelope.method,
                status_code: 200,
                class_id: classId,
                debug_id: envelope.debug_id,
                enqueued_at: meta.enqueued_at,
                log_id: envelope.log_id
              },
              scope
            );
            return true;
          }

          const octokit = await github.getOctoKit(org, scope);
          if (!octokit) throw new Error(`No octokit found for org ${org}`);

          console.log(`[repo-analytics] Starting: assignment ${assignment_id}, org ${org}, ${repos.length} repo(s)`);

          // Fix 7: Rate limit budget — if remaining core requests fall below a fraction of the installation's limit, requeue
          const RATE_LIMIT_REQUEUE_DELAY_SECONDS = 1800; // 30 minutes
          try {
            const { data: rateLimit } = await octokit.request("GET /rate_limit");
            const core = rateLimit.resources.core;
            const remaining = core.remaining;
            const limit = core.limit;
            const rateLimitBudget = Math.max(Math.floor(limit * 0.2), 1000);
            console.log(
              `[repo-analytics] Rate limit: ${remaining}/${limit} remaining (budget ${rateLimitBudget} = max(20% of limit, 1000))`
            );
            if (remaining < rateLimitBudget) {
              const resetAt = new Date(core.reset * 1000);
              console.log(
                `[repo-analytics] Rate limit below budget: remaining=${remaining}, limit=${limit}, budget=${rateLimitBudget}. Requeuing in ${RATE_LIMIT_REQUEUE_DELAY_SECONDS}s. Core reset at ${resetAt.toISOString()}`
              );
              const requeued = await requeueWithDelay(
                adminSupabase,
                envelope,
                RATE_LIMIT_REQUEUE_DELAY_SECONDS,
                scope,
                queueName
              );
              // See requeueWithDelay: archiving an original whose replacement never went would
              // drop the work entirely. Leaving it unarchived costs one redelivery.
              const archived = requeued ? await archiveMessage(adminSupabase, meta.msg_id, scope, queueName) : false;
              if (!archived) {
                console.error(
                  `[repo-analytics] requeued delayed copy but failed to archive original msg_id=${meta.msg_id} queue=${queueName}`
                );
              }
              return false;
            }
          } catch (e) {
            Sentry.addBreadcrumb({
              message: `Rate limit check failed, proceeding anyway: ${e}`,
              level: "warning"
            });
          }

          const { data: fetchStatuses } = await adminSupabase
            .from("repository_analytics_fetch_status")
            .select("repository_id, last_fetched_at")
            .eq("assignment_id", assignment_id)
            .in(
              "repository_id",
              repos.map((r) => r.id)
            );
          const sinceByRepo = new Map<number, string | null>(
            (fetchStatuses ?? []).map((f) => [f.repository_id, f.last_fetched_at])
          );

          // Fix 0: Per-repo API call counter for audit logging
          class ApiCallCounter {
            private counts: Record<string, number> = {};
            increment(category: string, n = 1) {
              this.counts[category] = (this.counts[category] ?? 0) + n;
            }
            get total() {
              return Object.values(this.counts).reduce((a, b) => a + b, 0);
            }
            summary() {
              return { ...this.counts, total: this.total };
            }
          }
          const assignmentCounter = new ApiCallCounter();

          const logRateLimit = async (
            oct: Awaited<ReturnType<typeof github.getOctoKit>>,
            label: string
          ): Promise<void> => {
            if (!oct) return;
            try {
              const { data: rl } = await oct.request("GET /rate_limit");
              const core = rl.resources.core;
              const resetAt = new Date(core.reset * 1000).toISOString();
              console.log(
                `[repo-analytics] rate_limit ${label}: ${core.remaining}/${core.limit} remaining, resets ${resetAt}`
              );
            } catch {
              // ignore
            }
          };

          const processRepo = async (
            repo: (typeof repos)[0]
          ): Promise<{
            repoFullName: string;
            repoId: number;
            error?: unknown;
            apiCalls?: ApiCallCounter;
          }> => {
            const repoFullName = repo.repository;
            const [repoOwner, repoName] = repoFullName.split("/");
            const sinceIso = sinceByRepo.get(repo.id) ?? null;
            const counter = new ApiCallCounter();
            console.log(
              `[repo-analytics] Processing ${repoFullName}${sinceIso ? ` (incremental since ${sinceIso})` : " (full fetch)"}`
            );
            try {
              // Fix 5: Use paginate.iterator (GitHub throttling via Octokit plugin handles rate limits)
              // Fix 1: Add since param for incremental fetching
              const issuesParams: Record<string, unknown> = {
                owner: repoOwner,
                repo: repoName,
                state: "all",
                per_page: 100
              };
              if (sinceIso) issuesParams.since = sinceIso;
              const issuesIterator = octokit.paginate
                .iterator("GET /repos/{owner}/{repo}/issues", issuesParams)
                [Symbol.asyncIterator]();
              const issues: Awaited<ReturnType<typeof octokit.rest.issues.listForRepo>>["data"] = [];
              console.log(`[repo-analytics] ${repoFullName}: fetching issues...`);
              let iterResult = await issuesIterator.next();
              while (!iterResult.done) {
                counter.increment("issues_pages");
                issues.push(...iterResult.value.data);
                iterResult = await issuesIterator.next();
              }
              console.log(
                `[repo-analytics] ${repoFullName}: issues done (${issues.length} items, ${counter.total} API calls so far)`
              );

              const dailyMap = new Map<
                string,
                {
                  issues_opened: number;
                  issues_closed: number;
                  issue_comments: number;
                  prs_opened: number;
                  pr_review_comments: number;
                  commits: number;
                }
              >();

              const ensureDay = (dateStr: string) => {
                const day = dateStr.substring(0, 10);
                if (!dailyMap.has(day)) {
                  dailyMap.set(day, {
                    issues_opened: 0,
                    issues_closed: 0,
                    issue_comments: 0,
                    prs_opened: 0,
                    pr_review_comments: 0,
                    commits: 0
                  });
                }
                return day;
              };

              const itemUpserts: Array<{
                repository_id: number;
                class_id: number;
                assignment_id: number;
                item_type: string;
                github_id: string;
                title: string | null;
                url: string;
                author: string | null;
                created_date: string;
                state: string | null;
                updated_at: string;
                data?: object | null;
              }> = [];
              const now = new Date().toISOString();

              for (const issue of issues) {
                if (issue.pull_request) continue; // skip PRs in issues list
                const createdDay = ensureDay(issue.created_at);
                dailyMap.get(createdDay)!.issues_opened++;

                if (issue.closed_at) {
                  const closedDay = ensureDay(issue.closed_at);
                  dailyMap.get(closedDay)!.issues_closed++;
                }

                const issueData: {
                  labels?: string[];
                  body_preview?: string | null;
                  assignees?: string[];
                  closed_at?: string | null;
                  state_reason?: string | null;
                } = {
                  labels: (issue.labels as Array<{ name?: string }> | undefined)?.map((l) => l.name ?? String(l)) ?? [],
                  body_preview: issue.body?.substring(0, 400) ?? null,
                  assignees:
                    (issue.assignees as Array<{ login?: string }> | undefined)
                      ?.map((a) => a.login ?? "")
                      .filter(Boolean) ?? [],
                  closed_at: issue.closed_at ?? null,
                  state_reason: (issue as { state_reason?: string }).state_reason ?? null
                };
                itemUpserts.push({
                  repository_id: repo.id,
                  class_id: repo.class_id,
                  assignment_id: repo.assignment_id,
                  item_type: "issue",
                  github_id: String(issue.number),
                  title: issue.title,
                  url: issue.html_url,
                  author: issue.user?.login || null,
                  created_date: createdDay,
                  state: issue.state,
                  updated_at: now,
                  data: issueData
                });
              }

              // Fetch issue comments (Fix 5: iterator, Fix 1: since param)
              try {
                const issueCommentsParams: Record<string, unknown> = {
                  owner: repoOwner,
                  repo: repoName,
                  per_page: 100
                };
                if (sinceIso) issueCommentsParams.since = sinceIso;
                const issueCommentsIterator = octokit.paginate
                  .iterator("GET /repos/{owner}/{repo}/issues/comments", issueCommentsParams)
                  [Symbol.asyncIterator]();
                let issueCommentsIter = await issueCommentsIterator.next();
                while (!issueCommentsIter.done) {
                  counter.increment("issue_comments_pages");
                  for (const comment of issueCommentsIter.value.data) {
                    if (!comment.created_at) continue;
                    const day = ensureDay(comment.created_at);
                    dailyMap.get(day)!.issue_comments++;

                    itemUpserts.push({
                      repository_id: repo.id,
                      class_id: repo.class_id,
                      assignment_id: repo.assignment_id,
                      item_type: "issue_comment",
                      github_id: String(comment.id),
                      title: comment.body?.substring(0, 200) || null,
                      url: comment.html_url,
                      author: comment.user?.login || null,
                      created_date: day,
                      state: null,
                      updated_at: now
                    });
                  }
                  issueCommentsIter = await issueCommentsIterator.next();
                }
              } catch (e) {
                Sentry.addBreadcrumb({
                  message: `Error fetching issue comments for ${repoFullName}: ${e}`,
                  level: "warning"
                });
              }

              // Fix 4: Query existing PR items to skip file fetch for known PRs (keep stored data for upsert)
              type PrCommitFileData = {
                files: Array<{ filename: string; status?: string; additions: number; deletions: number }>;
              };
              const parseStoredFileData = (raw: unknown): PrCommitFileData | null => {
                if (raw && typeof raw === "object" && Array.isArray((raw as { files?: unknown }).files)) {
                  return raw as PrCommitFileData;
                }
                return null;
              };

              const { data: existingPrItems } = await adminSupabase
                .from("repository_analytics_items")
                .select("github_id, data")
                .eq("repository_id", repo.id)
                .eq("item_type", "pr");
              const existingPrDataByGithubId = new Map<string, unknown>(
                (existingPrItems ?? []).map((r) => [r.github_id, r.data])
              );
              const existingPrIds = new Set(existingPrDataByGithubId.keys());

              // Fetch PRs (paginated iterator with early exit when PRs are older than sinceIso)
              try {
                const prsParams = {
                  owner: repoOwner,
                  repo: repoName,
                  state: "all",
                  per_page: 100,
                  sort: "updated" as const,
                  direction: "desc" as const
                };
                const iterator = octokit.paginate
                  .iterator("GET /repos/{owner}/{repo}/pulls", prsParams)
                  [Symbol.asyncIterator]();
                let iterResult = await iterator.next();
                outer: while (!iterResult.done) {
                  counter.increment("prs_pages");
                  const response = iterResult.value;
                  for (const pr of response.data) {
                    if (sinceIso && new Date(pr.updated_at) <= new Date(sinceIso)) break outer;
                    const createdDay = ensureDay(pr.created_at);
                    dailyMap.get(createdDay)!.prs_opened++;
                    let prData: PrCommitFileData | null = null;
                    // Fix 4: Only fetch PR files for new PRs (not already in DB); reuse DB data for existing rows
                    const isNewPr = !existingPrIds.has(String(pr.number));
                    if (isNewPr) {
                      try {
                        counter.increment("pr_files");
                        const filesRes = await octokit.rest.pulls.listFiles({
                          owner: repoOwner,
                          repo: repoName,
                          pull_number: pr.number
                        });
                        prData = {
                          files: (filesRes.data ?? []).map((f) => ({
                            filename: f.filename,
                            status: f.status,
                            additions: f.additions ?? 0,
                            deletions: f.deletions ?? 0
                          }))
                        };
                      } catch {
                        // Continue without file data
                      }
                    } else {
                      prData = parseStoredFileData(existingPrDataByGithubId.get(String(pr.number)));
                    }
                    itemUpserts.push({
                      repository_id: repo.id,
                      class_id: repo.class_id,
                      assignment_id: repo.assignment_id,
                      item_type: "pr",
                      github_id: String(pr.number),
                      title: pr.title,
                      url: pr.html_url,
                      author: pr.user?.login || null,
                      created_date: createdDay,
                      state: pr.state,
                      updated_at: now,
                      data: prData
                    });
                  }
                  iterResult = await iterator.next();
                }
              } catch (e) {
                Sentry.addBreadcrumb({ message: `Error fetching PRs for ${repoFullName}: ${e}`, level: "warning" });
              }

              // Fetch PR review comments (Fix 5: iterator, Fix 1: since param)
              try {
                const reviewCommentsParams: Record<string, unknown> = {
                  owner: repoOwner,
                  repo: repoName,
                  per_page: 100
                };
                if (sinceIso) reviewCommentsParams.since = sinceIso;
                const reviewCommentsIterator = octokit.paginate
                  .iterator("GET /repos/{owner}/{repo}/pulls/comments", reviewCommentsParams)
                  [Symbol.asyncIterator]();
                let reviewCommentsIter = await reviewCommentsIterator.next();
                while (!reviewCommentsIter.done) {
                  counter.increment("pr_review_comments_pages");
                  for (const comment of reviewCommentsIter.value.data) {
                    if (!comment.created_at) continue;
                    const day = ensureDay(comment.created_at);
                    dailyMap.get(day)!.pr_review_comments++;

                    itemUpserts.push({
                      repository_id: repo.id,
                      class_id: repo.class_id,
                      assignment_id: repo.assignment_id,
                      item_type: "pr_review_comment",
                      github_id: String(comment.id),
                      title: comment.body?.substring(0, 200) || null,
                      url: comment.html_url,
                      author: comment.user?.login || null,
                      created_date: day,
                      state: null,
                      updated_at: now
                    });
                  }
                  reviewCommentsIter = await reviewCommentsIterator.next();
                }
              } catch (e) {
                Sentry.addBreadcrumb({
                  message: `Error fetching PR review comments for ${repoFullName}: ${e}`,
                  level: "warning"
                });
              }

              // Fix 2: Single default-branch commit listing (eliminates branches API call)
              // Fix 1: Add since param for incremental fetching
              try {
                const commitsParams: Record<string, unknown> = {
                  owner: repoOwner,
                  repo: repoName,
                  per_page: 100
                };
                if (sinceIso) commitsParams.since = sinceIso;
                const commitsIterator = octokit.paginate
                  .iterator("GET /repos/{owner}/{repo}/commits", commitsParams)
                  [Symbol.asyncIterator]();
                const commitsToProcess: Array<{
                  commit: Awaited<ReturnType<typeof octokit.rest.repos.listCommits>>["data"][number];
                  day: string;
                }> = [];
                let commitsIter = await commitsIterator.next();
                while (!commitsIter.done) {
                  counter.increment("commits_pages");
                  for (const commit of commitsIter.value.data) {
                    const dateStr = commit.commit.author?.date || commit.commit.committer?.date;
                    if (!dateStr) continue;
                    const day = ensureDay(dateStr);
                    dailyMap.get(day)!.commits++;
                    commitsToProcess.push({ commit, day });
                  }
                  commitsIter = await commitsIterator.next();
                }

                // Fix 3: Only fetch commit details for new commits (not already in DB); keep stored data otherwise
                const { data: existingCommitItems } = await adminSupabase
                  .from("repository_analytics_items")
                  .select("github_id, data")
                  .eq("repository_id", repo.id)
                  .eq("item_type", "commit");
                const existingCommitDataBySha = new Map<string, unknown>(
                  (existingCommitItems ?? []).map((r) => [r.github_id, r.data])
                );
                const existingCommitShas = new Set(existingCommitDataBySha.keys());

                for (let i = 0; i < commitsToProcess.length; i++) {
                  const { commit, day } = commitsToProcess[i];

                  let commitData: PrCommitFileData | null = null;
                  const isNewCommit = !existingCommitShas.has(commit.sha);
                  if (isNewCommit) {
                    try {
                      counter.increment("commit_details");
                      const fullCommit = await octokit.rest.repos.getCommit({
                        owner: repoOwner,
                        repo: repoName,
                        ref: commit.sha
                      });
                      commitData = {
                        files: (fullCommit.data.files ?? []).map((f) => ({
                          filename: f.filename,
                          status: f.status,
                          additions: f.additions ?? 0,
                          deletions: f.deletions ?? 0
                        }))
                      };
                      // 50ms spacing between commit-detail calls to avoid secondary rate limits (was 150ms)
                      if (i < commitsToProcess.length - 1) {
                        await new Promise((r) => setTimeout(r, 50));
                      }
                    } catch {
                      // Continue without file data
                    }
                  } else {
                    commitData = parseStoredFileData(existingCommitDataBySha.get(commit.sha));
                  }

                  itemUpserts.push({
                    repository_id: repo.id,
                    class_id: repo.class_id,
                    assignment_id: repo.assignment_id,
                    item_type: "commit",
                    github_id: commit.sha,
                    title: commit.commit.message?.substring(0, 200) || null,
                    url: commit.html_url,
                    author: commit.author?.login || commit.commit.author?.name || null,
                    created_date: day,
                    state: null,
                    updated_at: now,
                    data: commitData
                  });
                }
              } catch (e) {
                Sentry.addBreadcrumb({
                  message: `Error fetching commits for ${repoFullName}: ${e}`,
                  level: "warning"
                });
              }

              // When using incremental PR fetch (sinceIso), dailyMap.prs_opened only contains new PRs
              // since last fetch. Merge existing stored prs_opened so we don't overwrite with partial counts.
              if (sinceIso && dailyMap.size > 0) {
                const days = Array.from(dailyMap.keys());
                const { data: existingRows } = await adminSupabase
                  .from("repository_analytics_daily")
                  .select("date, prs_opened")
                  .eq("repository_id", repo.id)
                  .in("date", days);
                if (existingRows) {
                  for (const row of existingRows) {
                    const day = String(row.date);
                    const existing = Number(row.prs_opened) || 0;
                    const entry = dailyMap.get(day);
                    if (entry) entry.prs_opened += existing;
                  }
                }
              }

              // Upsert daily stats
              for (const [day, stats] of dailyMap.entries()) {
                const { error: dailyErr } = await adminSupabase.from("repository_analytics_daily").upsert(
                  {
                    repository_id: repo.id,
                    class_id: repo.class_id,
                    assignment_id: repo.assignment_id,
                    date: day,
                    ...stats,
                    updated_at: now
                  },
                  { onConflict: "repository_id,date" }
                );
                if (dailyErr) throw dailyErr;
              }

              // Upsert items in batches of 100
              for (let i = 0; i < itemUpserts.length; i += 100) {
                const batch = itemUpserts.slice(i, i + 100);
                const { error: itemsErr } = await adminSupabase
                  .from("repository_analytics_items")
                  .upsert(batch, { onConflict: "repository_id,item_type,github_id" });
                if (itemsErr) throw itemsErr;
              }
            } catch (repoError) {
              const errMsg = repoError instanceof Error ? repoError.message : String(repoError);
              console.error(`[repo-analytics] ERROR ${repoFullName}: ${errMsg}`);
              Sentry.addBreadcrumb({
                message: `Error processing repo ${repoFullName}: ${repoError}`,
                level: "error"
              });
              Sentry.captureException(repoError, scope);
              return { repoFullName, repoId: repo.id, error: repoError };
            }
            return { repoFullName, repoId: repo.id, apiCalls: counter };
          };

          // Sequential processing: one repo at a time for predictable debug output
          const failedByRepoId = new Map<number, string>();
          let repoIndex = 0;
          for (const repo of repos) {
            try {
              const result = await processRepo(repo);
              repoIndex++;
              if (result.error) {
                failedByRepoId.set(
                  result.repoId,
                  result.error instanceof Error ? result.error.message : String(result.error)
                );
              } else if (result.apiCalls) {
                const summary = result.apiCalls.summary();
                console.log(`[repo-analytics] ${result.repoFullName}: ${JSON.stringify(summary)}`);
                for (const [k, v] of Object.entries(summary)) {
                  if (k !== "total") assignmentCounter.increment(k, v);
                }
                if (repoIndex % 20 === 0) {
                  await logRateLimit(octokit, `after repo ${repoIndex}/${repos.length}`);
                }
              }
            } catch (err) {
              Sentry.captureException(err, scope);
            }
          }

          // Fix 0: Log assignment-level aggregate and rate limit remaining
          const totalCalls = assignmentCounter.total;
          if (totalCalls > 0) {
            const avgPerRepo = (totalCalls / repos.length).toFixed(1);
            let rateLimitRemaining = "unknown";
            try {
              const { data: rateLimit } = await octokit.request("GET /rate_limit");
              rateLimitRemaining = `${rateLimit.resources.core.remaining}/${rateLimit.resources.core.limit}`;
            } catch {
              // ignore
            }
            console.log(
              `[repo-analytics] Assignment ${assignment_id} complete: ${repos.length} repos, ${totalCalls} total API calls (avg ${avgPerRepo}/repo), rate_limit remaining: ${rateLimitRemaining}`
            );
            Sentry.addBreadcrumb({
              message: `Repo analytics: ${repos.length} repos, ${totalCalls} API calls, avg ${avgPerRepo}/repo`,
              level: "info",
              data: assignmentCounter.summary()
            });
          }

          // Update fetch status (one row per repository; schema unique is assignment_id, repository_id)
          const nowIso = new Date().toISOString();
          const fetchStatusRows = repos.map((r) => {
            const failedErr = failedByRepoId.get(r.id);
            return {
              assignment_id,
              class_id: classId,
              repository_id: r.id,
              last_fetched_at: failedErr ? null : nowIso,
              status: (failedErr ? "error" : "completed") as const,
              error_message: failedErr ?? null
            };
          });
          const { error: statusErr } = await adminSupabase
            .from("repository_analytics_fetch_status")
            .upsert(fetchStatusRows, { onConflict: "assignment_id,repository_id" });
          if (statusErr) throw statusErr;
        } catch (error) {
          // Update fetch status with error (one row per repository; repos may be undefined if error was before query)
          const errMsg = error instanceof Error ? error.message : String(error);
          const reposForStatus = repos;
          const fetchStatusErrorRows = reposForStatus.map((r) => ({
            assignment_id,
            class_id: classId,
            repository_id: r.id,
            last_fetched_at: new Date().toISOString(),
            status: "error" as const,
            error_message: errMsg
          }));
          if (fetchStatusErrorRows.length > 0) {
            await adminSupabase
              .from("repository_analytics_fetch_status")
              .upsert(fetchStatusErrorRows, { onConflict: "assignment_id,repository_id" });
            // Best-effort; ignore upsert errors
          }
          throw error;
        }

        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 200,
            class_id: classId,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        return true;
      }
      default:
        throw new Error(`Unknown async method: ${(envelope as GitHubAsyncEnvelope).method}`);
    }
  } catch (error) {
    // Narrow terminal handling for GitHub's 403 "Repository was archived so is read-only." response.
    // Because archived repos are permanently read-only (D1), a write that raced an archive or hit a
    // repo archived out-of-band can never succeed on retry and says nothing about GitHub's health.
    // Log it, close the api_gateway_calls row, and retire the message without retrying, DLQ-ing,
    // or tripping the org's circuit breaker.
    if (isGitHubArchivedRepoError(error)) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.warn(
        `[archived-repo] terminal 403 on ${envelope.method} msg_id=${meta.msg_id} queue=${queueName}: ${errMsg}`
      );
      scope.setTag("github_repo_archived", "true");
      scope.setFingerprint(["github-repo-archived", envelope.method]);
      const warnScope = scope.clone();
      warnScope.setLevel("warning");
      Sentry.captureMessage(`Skipped ${envelope.method}: repository is archived (read-only)`, warnScope);
      const archivedSetupTarget = assignmentRepoSetupTarget(envelope);
      if (archivedSetupTarget) {
        const failOutcome = await recordAssignmentRepoSetupEvent(
          adminSupabase,
          {
            assignmentId: archivedSetupTarget.assignmentId,
            kind: archivedSetupTarget.kind,
            event: "gave_up",
            error,
            claimToken: setupClaimToken,
            expectedGeneration: archivedSetupTarget.generation,
            incrementFailures: true
          },
          scope
        );
        if (failOutcome === "error" && setupClaimToken) {
          await releaseAssignmentRepoSetupClaim(
            adminSupabase,
            {
              assignmentId: archivedSetupTarget.assignmentId,
              kind: archivedSetupTarget.kind,
              claimToken: setupClaimToken
            },
            scope
          );
        }
        setupClaimToken = null;
      }
      // Park create_repo rows with creation_error so reconcile_stuck_repo_creations does not keep
      // re-enqueuing create_repo forever and staff can see why provisioning stopped.
      if (envelope.method === "create_repo") {
        try {
          if (envelope.repo_id) {
            const { error: markErr } = await adminSupabase
              .from("repositories")
              .update({ creation_error: errMsg })
              .eq("id", envelope.repo_id)
              .eq("is_github_ready", false);
            if (markErr) throw markErr;
          } else if (envelope.class_id) {
            const { org: eo, repoName: ern } = envelope.args as CreateRepoArgs;
            const { error: markErr } = await adminSupabase
              .from("repositories")
              .update({ creation_error: errMsg })
              .eq("class_id", envelope.class_id)
              .eq("git_provider", "github")
              .eq("repository", `${eo}/${ern}`)
              .eq("is_github_ready", false);
            if (markErr) throw markErr;
          }
        } catch (markErr) {
          console.error("Failed to record creation_error on repository row after archived-repo 403:", markErr);
          Sentry.captureException(markErr, scope);
        }
      }
      recordMetric(
        adminSupabase,
        {
          method: envelope.method,
          status_code: 403,
          class_id: envelope.class_id,
          debug_id: envelope.debug_id,
          enqueued_at: meta.enqueued_at,
          log_id: envelope.log_id
        },
        scope
      );
      await ackMessage(adminSupabase, meta, scope, queueName);
      return false;
    }

    // Another job holds the repository. Nothing failed: no retry is spent and no circuit opens.
    if (error instanceof RepositoryLeaseBusyError) {
      scope.setTag("deferred", "repository_lease_busy");
      await requeueAndArchive(adminSupabase, envelope, leaseRetryDelaySeconds(), scope, queueName, meta, {
        incrementRetryCount: false
      });
      return false;
    }
    // The job stopped because it could no longer prove it was the only writer. That says nothing about GitHub, so no
    // circuit opens. It does cost a retry: a job that loses its lease every time must end in the dead-letter queue.
    if (error instanceof RepositoryLeaseLostError) {
      scope.setTag("deferred", "repository_lease_lost");
      if ((envelope.retry_count ?? 0) < MAX_LEASE_LOST_RETRIES) {
        await requeueAndArchive(adminSupabase, envelope, leaseRetryDelaySeconds(), scope, queueName, meta);
        return false;
      }
      Sentry.captureException(error, scope);
      await deadLetterAndArchive(adminSupabase, envelope, meta, error, scope, queueName);
      return false;
    }
    // Handle GitHub rate limits by re-queueing with a visibility delay
    console.trace(error);
    const rt = detectRateLimitType(error);
    scope.setTag("rate_limit_type", rt.type);

    // Use fingerprinting for rate limit errors to prevent notification storms
    // Don't include installationId in fingerprint - it varies and would create unique errors
    if (rt.type) {
      scope.setFingerprint(["github-rate-limit", rt.type, envelope.method]);
      if (rt.installationId) {
        scope.setContext("rate_limit_installation", {
          installation_id: rt.installationId,
          note: "Installation ID excluded from fingerprint to prevent notification storms"
        });
      }
    }

    // A misconfigured template affects every student in an assignment, which would otherwise
    // create one Sentry issue per repo. Group them into a single issue by method + error type.
    if (error instanceof NonRetryableRepoError) {
      scope.setFingerprint(["github-non-retryable-repo", envelope.method]);
    } else if (error instanceof NonRetryableUserError) {
      // Same reasoning for unresolvable usernames: a class import can turn up several at once, and
      // one issue per method is enough. The offending login is on the tag and in the message.
      scope.setFingerprint(["github-non-retryable-user", envelope.method]);
      scope.setTag("github_username", error.githubUsername);
    } else if (error instanceof RepositoryMissingError) {
      // Deleting an assignment's repos by hand turns up dozens of these at once (146 rows for one
      // sp26 assignment on 2026-09-09). Group them; the repo is on the tag and in the message.
      scope.setFingerprint(["github-repository-missing", envelope.method]);
      scope.setTag("missing_repository", error.fullName);
    } else if (error instanceof RepositoryUnreadableError) {
      // Narrowing an installation's repo selection would produce one of these per affected repo at
      // once, so group them the same way. Kept separate from the missing case because the operator
      // action differs: re-grant access, versus accept that the repo is gone.
      scope.setFingerprint(["github-repository-unreadable", envelope.method]);
      scope.setTag("unreadable_repository", error.fullName);
    }

    const errorId = Sentry.captureException(error, scope);
    console.log(`Recorded error with ID: ${errorId}`);

    // Record failed setup attempts without a claim-release gap:
    //  - If this error is terminal (going straight to DLQ below), do NOT call attempt_failed first;
    //    pass setupDlqFence into sendToDeadLetterQueue so failures, error, terminal `failed` state,
    //    and claim release happen in ONE fenced update.
    //  - Otherwise record attempt_failed fenced by this execution's claimToken (when acquired) and
    //    generation; if this failed before acquiring the claim, claimToken is null so the SQL guard
    //    leaves any other live runner's claim intact.
    const setupTarget = assignmentRepoSetupTarget(envelope);
    const willDeadLetterSetup =
      !!setupTarget &&
      (error instanceof TerminalSyncError ||
        error instanceof NonRetryableGitHubError ||
        (envelope.retry_count ?? 0) >= 5);
    const setupDlqFence = setupTarget
      ? {
          claimToken: setupClaimToken,
          expectedGeneration: setupTarget.generation ?? null,
          incrementFailures: willDeadLetterSetup
        }
      : undefined;
    if (setupTarget && !willDeadLetterSetup) {
      const failOutcome = await recordAssignmentRepoSetupEvent(
        adminSupabase,
        {
          assignmentId: setupTarget.assignmentId,
          kind: setupTarget.kind,
          event: "attempt_failed",
          error,
          claimToken: setupClaimToken,
          expectedGeneration: setupTarget.generation
        },
        scope
      );
      if (failOutcome === "error" && setupClaimToken) {
        await releaseAssignmentRepoSetupClaim(
          adminSupabase,
          { assignmentId: setupTarget.assignmentId, kind: setupTarget.kind, claimToken: setupClaimToken },
          scope
        );
      }
      setupClaimToken = null;
    }

    // Extract org for error tracking and circuit breaker logic
    const org = ((): string | undefined => {
      if (envelope.method === "create_repo") return (envelope.args as CreateRepoArgs).org;
      if (envelope.method === "sync_student_team" || envelope.method === "sync_staff_team")
        return (envelope.args as SyncTeamArgs).org;
      if (envelope.method === "sync_repo_permissions" || envelope.method === "archive_repo_and_lock")
        return (envelope.args as SyncRepoPermissionsArgs | ArchiveRepoAndLockArgs).org;
      if (envelope.method === "sync_repo_to_handout") {
        const repo = (envelope.args as SyncRepoToHandoutArgs).repository_full_name;
        return repo.split("/")[0];
      }
      if (envelope.method === "rerun_autograder") {
        const repo = (envelope.args as RerunAutograderArgs).repository;
        return repo.split("/")[0];
      }
      if (envelope.method === "fetch_repo_analytics") return (envelope.args as FetchRepoAnalyticsArgs).org;
      if (envelope.method === "setup_handout_repo" || envelope.method === "setup_solution_repo")
        return (envelope.args as SetupAssignmentRepoArgs).org;
      return undefined;
    })();

    try {
      // A sync that stopped on the state of one repository: a student pushed onto the sync
      // branch, or the branch standing where the sync needs one was written by someone else.
      // The handler above catches these from the helper's flattened result, so reaching here
      // means one escaped: from outside that result, or from a path the flattening does not
      // cover. Same treatment either way, and for the same reason as the branch below: retrying
      // cannot change the answer, and it says nothing about GitHub's health. It is kept ahead of
      // that branch because the two require different rows written: this one must NOT record
      // creation_error, which describes how a repository was CREATED and would put a red
      // provisioning failure in front of an instructor for a repo that exists and works.
      // sync_data already carries the reason, written by the handler's own catch.
      if (error instanceof TerminalSyncError) {
        scope.setTag("terminal_sync_error", error.name);
        // The same record the handler's own terminal path writes, for the same reason: the row is
        // left behind the handout with desired_handout_sha already raised, and without this only
        // a forcing caller could ever queue it again. Best-effort: the job is going to the DLQ
        // either way, and a write request that fails here is worth knowing about but not worth
        // holding the message for. The handler's catch has already recorded the reason in
        // sync_data.
        if (envelope.repo_id) {
          const { error: hingeError } = await adminSupabase
            .from("repositories")
            .update({
              sync_blocked_at: new Date().toISOString(),
              sync_block_reason: `${error.reason}: ${error.message}`
            })
            .eq("id", envelope.repo_id);
          if (hingeError) {
            console.error("Failed to record sync_blocked_at for a terminal sync error:", hingeError);
            Sentry.captureException(hingeError, scope);
          }
        }
        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 422,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        const dlqOutcome = await deadLetterAndArchive(
          adminSupabase,
          envelope,
          meta,
          error,
          scope,
          queueName,
          setupDlqFence
        );
        if (dlqOutcome === "failed") {
          console.error(`Failed to send terminal sync message ${meta.msg_id} to DLQ, leaving unarchived`);
          Sentry.captureMessage(`Terminal sync message ${meta.msg_id} not archived due to DLQ failure`, {
            level: "error"
          });
        }
        return false;
      }

      // Deterministic failure about one repo or one person (an empty/missing template repo, a
      // GitHub login that no longer exists). Retrying will never succeed and this is not a systemic
      // problem, so record what we can and send the job straight to the DLQ — WITHOUT tripping the
      // shared circuit breaker or feeding the error-threshold counter (which are reserved for rate
      // limits / outages that warrant slowing the whole org down).
      if (error instanceof NonRetryableGitHubError) {
        scope.setTag("non_retryable_error", error.name);
        if (error instanceof NonRetryableRepoError) {
          scope.setTag("non_retryable_repo_error", "true");
        }
        const reason = error.message;
        // A repo that is gone is not just "this job failed" — the ROW is wrong, and every future
        // job derived from it will fail the same way. Clearing is_github_ready parks the row, so
        // the sync_repo_permissions pre-flight gate drops the duplicates already queued for it
        // (see that gate) instead of each one paying for its own discovery, and the row stops
        // silently claiming a working repo.
        //
        // Safe to pair with creation_error and only with it: reconcile_stuck_repo_creations
        // re-enqueues create_repo for rows with `is_github_ready = false AND creation_error IS
        // NULL`, so clearing the flag on its own would hand a deleted repo to the reconciler and
        // have it recreated. Setting both in one update keeps the row parked.
        const repoUpdate =
          error instanceof RepositoryMissingError
            ? { creation_error: reason, is_github_ready: false }
            : { creation_error: reason };
        // Two ways this write can fail without throwing, both of which would leave us believing a
        // row was parked when it was not:
        //
        //   1. postgrest-js RESOLVES with `{ error }` rather than throwing, so a PostgREST or
        //      database failure is invisible to the catch below.
        //   2. An UPDATE that matches ZERO rows is a success in both Postgres and PostgREST. The
        //      by-name fallback is the exposed one: `.eq("repository", ...)` is case-sensitive
        //      while GitHub treats owner/repo case-insensitively, so an envelope whose casing
        //      differs from the stored value silently parks nothing — as would a row already
        //      deleted.
        //
        // Parking is what stops the next job repeating this failure, so "we think we parked it"
        // has to mean a row actually changed. `.select("id")` makes the affected rows observable;
        // zero of them is a failed park, and a failed park means do not archive, because
        // redelivery is the only thing that gets us another attempt.
        let parked = true;
        try {
          if (setupTarget) {
            // A staff repository has no public.repositories row: its state lives on
            // public.assignment_repo_setup, which sendToDeadLetterQueue marks failed below. Falling
            // through would try to park a student repository row by the staff repo's name, match
            // nothing, and (for RepositoryMissingError) hold the message unarchived forever.
            scope.setTag("assignment_repo_setup", setupTarget.kind);
          } else if (error instanceof RepositoryUnreadableError) {
            // Terminal for this job, but it says nothing about the row: the repo may be alive and
            // simply not granted to this installation. Recording a creation_error here would put a
            // failure in front of an instructor for a repo that is fine, and the cause is on our
            // side of the fence. Stop the work, leave the data alone.
            scope.setTag("repository_unreadable", error.fullName);
          } else if (envelope.repo_id) {
            const { data: rows, error: e } = await adminSupabase
              .from("repositories")
              .update(repoUpdate)
              .eq("id", envelope.repo_id)
              .select("id");
            if (e) throw e;
            if (!rows?.length) throw new Error(`no repositories row matched id ${envelope.repo_id}`);
          } else if (envelope.method === "create_repo" && envelope.class_id) {
            const { org: eo, repoName: ern } = envelope.args as CreateRepoArgs;
            const { data: rows, error: e } = await adminSupabase
              .from("repositories")
              .update(repoUpdate)
              .eq("class_id", envelope.class_id)
              .eq("git_provider", "github")
              .eq("repository", `${eo}/${ern}`)
              .select("id");
            if (e) throw e;
            if (!rows?.length)
              throw new Error(`no repositories row matched ${eo}/${ern} in class ${envelope.class_id}`);
          } else if (error instanceof RepositoryMissingError) {
            // sync_repo_permissions envelopes carry no repo_id (enqueue_github_sync_repo_permissions
            // takes org + repo, not a row id), so park the row that the sync looked up. Looking it up
            // again by name could find another class's: a row can be stored without its organization,
            // and then a row elsewhere can have the full name.
            // Without one, match on the full name the error confirmed missing, in the envelope's class.
            // An old envelope has no class. `(git_provider, repository)` is unique, so that still
            // touches at most one row.
            const update = adminSupabase.from("repositories").update(repoUpdate);
            const byName = () => {
              const named = update.eq("git_provider", "github").eq("repository", error.fullName);
              return envelope.class_id ? named.eq("class_id", envelope.class_id) : named;
            };
            const { data: rows, error: e } = await (
              resolvedRepositoryId !== undefined ? update.eq("id", resolvedRepositoryId) : byName()
            ).select("id");
            if (e) throw e;
            if (!rows?.length) {
              // Most likely an owner/repo casing difference between the envelope and the stored
              // value, since GitHub is case-insensitive here and this filter is not. Naming it
              // explicitly beats a silent no-op that reports success.
              throw new Error(
                `no repositories row matched ${error.fullName} (casing mismatch, or row already deleted)`
              );
            }
          }
        } catch (markErr) {
          parked = false;
          console.error("Failed to record creation_error on repository row:", markErr);
          Sentry.captureException(markErr, scope);
        }
        // Only for a missing repo, where the park IS the fix. Every other non-retryable error is
        // already terminal on its own and has always gone to the DLQ regardless of this write —
        // holding those back on a transient DB blip would be a new way to wedge the queue.
        if (!parked && error instanceof RepositoryMissingError) {
          scope.setTag("park_failed", "true");
          Sentry.captureMessage(
            `Could not park ${error.fullName}; leaving msg ${meta.msg_id} unarchived to retry the park`,
            scope
          );
          return false;
        }
        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: 422,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        const dlqOutcome = await deadLetterAndArchive(
          adminSupabase,
          envelope,
          meta,
          error,
          scope,
          queueName,
          setupDlqFence
        );
        if (dlqOutcome === "failed") {
          console.error(`Failed to send non-retryable message ${meta.msg_id} to DLQ, leaving unarchived`);
          Sentry.captureMessage(`Non-retryable message ${meta.msg_id} not archived due to DLQ failure`, {
            level: "error"
          });
        }
        return false;
      }

      if (rt.type === "secondary" || rt.type === "primary" || rt.type === "extreme") {
        const retryAfter = rt.retryAfter;
        // Defaults: primary=60s, secondary=180s, extreme=43200s (12h)
        const baseDefault = rt.type === "primary" ? 60 : rt.type === "secondary" ? 180 : 43200;
        const delay =
          rt.type === "extreme"
            ? baseDefault
            : computeBackoffSeconds(retryAfter ?? baseDefault, envelope.retry_count ?? 0);
        const type = rt.type;
        scope.setTag("rate_limit", type);
        scope.setContext("rate_limit_detail", {
          type,
          retry_after: retryAfter,
          delay_seconds: delay,
          retry_count: envelope.retry_count ?? 0
        });
        recordMetric(
          adminSupabase,
          {
            method: envelope.method,
            status_code: type === "secondary" ? 403 : 429,
            class_id: envelope.class_id,
            debug_id: envelope.debug_id,
            enqueued_at: meta.enqueued_at,
            log_id: envelope.log_id
          },
          scope
        );
        // Open circuit for this org to mass-slowdown (shorter for primary)
        try {
          if (org) {
            const { data: tripCountResult, error: tripErr } = await adminSupabase
              .schema("public")
              .rpc("open_github_circuit", {
                p_scope: "org",
                p_key: org,
                p_event: type,
                p_retry_after_seconds: rt.retryAfter,
                p_reason:
                  type === "secondary"
                    ? "secondary_rate_limit"
                    : type === "primary"
                      ? "primary_rate_limit"
                      : "extreme_rate_limit"
              });
            const tripCount = tripErr ? undefined : tripCountResult;
            if (tripCount) {
              Sentry.addBreadcrumb({ message: `Circuit trip #${tripCount} for ${org} (${type})`, level: "warning" });
              scope.setTag("circuit_trip_count", String(tripCount));
              // A third trip within the 24h decay window usually means a 24h window, but not always: an
              // error_threshold trip counts too and keeps its 8h window. The RPC returns only the count.
              if (tripCount >= 3) {
                Sentry.captureMessage(`Repeated circuit trips for ${org} (trip count ${tripCount})`, {
                  level: "error"
                });
              }
            }
          }
        } catch (e) {
          console.error("error", e);
          Sentry.captureException(e, scope);
        }
        // Check retry count - if >= 5, send to DLQ instead of requeuing
        const currentRetryCount = envelope.retry_count ?? 0;
        if (currentRetryCount >= 5) {
          const dlqOutcome = await deadLetterAndArchive(
            adminSupabase,
            envelope,
            meta,
            error,
            scope,
            queueName,
            setupDlqFence
          );
          if (dlqOutcome === "failed") {
            console.error(`Failed to send message ${meta.msg_id} to DLQ, leaving unarchived`);
            scope.setContext("dlq_archive_skipped", {
              msg_id: meta.msg_id,
              reason: "DLQ send failed"
            });
            Sentry.captureMessage(`Message ${meta.msg_id} not archived due to DLQ failure`, {
              level: "error"
            });
          }
          return false;
        }

        // Check if we should trip the circuit breaker due to error threshold (8 hours)
        const circuitTripped = org
          ? await checkAndTripErrorCircuitBreaker(adminSupabase, org, envelope.method, scope)
          : false;
        if (circuitTripped) {
          // If circuit was tripped, requeue with 8-hour delay
          // Archived only if the replacement really went: see requeueWithDelay. An
          // unarchived original redelivers after the visibility timeout, which is the
          // safe outcome; archiving one that was never replaced loses the job.
          // 8 hours
          await requeueAndArchive(adminSupabase, envelope, 28800, scope, queueName, meta);
          return false;
        }

        // Requeue with computed backoff delay for rate limit
        // Archived only if the replacement really went: see requeueWithDelay. An
        // unarchived original redelivers after the visibility timeout, which is the
        // safe outcome; archiving one that was never replaced loses the job.
        await requeueAndArchive(adminSupabase, envelope, delay, scope, queueName, meta);
        return false;
      }

      // For non-rate-limit errors, record the error and check if we should trip the circuit breaker
      if (org) {
        // Record the error for tracking
        await recordGitHubAsyncError(adminSupabase, org, envelope.method, error, scope);

        // Immediately open circuit breaker for 30 seconds on any error - scoped to this method
        const circuitKey = `${org}:${envelope.method}`;
        try {
          await adminSupabase.schema("public").rpc("open_github_circuit", {
            p_scope: "org_method",
            p_key: circuitKey,
            p_event: "immediate_error",
            p_retry_after_seconds: 30,
            p_reason: `Immediate circuit breaker: ${envelope.method} error - ${error instanceof Error ? error.message : String(error)}`
          });
          Sentry.captureMessage(`Opened immediate circuit breaker for ${envelope.method}`);

          scope.setTag("immediate_circuit_breaker", "30s");
          scope.setTag("circuit_method", envelope.method);
          scope.setContext("immediate_circuit_detail", {
            org,
            method: envelope.method,
            duration_seconds: 30,
            error_message: error instanceof Error ? error.message : String(error)
          });
        } catch (e) {
          console.error("Failed to open immediate circuit breaker:", e);
          Sentry.captureException(e, scope);
        }

        // Check retry count - if >= 5, send to DLQ instead of requeuing
        const currentRetryCount = envelope.retry_count ?? 0;
        if (currentRetryCount >= 5) {
          const dlqOutcome = await deadLetterAndArchive(
            adminSupabase,
            envelope,
            meta,
            error,
            scope,
            queueName,
            setupDlqFence
          );
          if (dlqOutcome === "failed") {
            console.error(`Failed to send message ${meta.msg_id} to DLQ, leaving unarchived`);
            scope.setContext("dlq_archive_skipped", {
              msg_id: meta.msg_id,
              reason: "DLQ send failed"
            });
            Sentry.captureMessage(`Message ${meta.msg_id} not archived due to DLQ failure`, {
              level: "error"
            });
          }
          return false;
        }

        // Check if we should trip the circuit breaker due to error threshold (8 hours)
        const circuitTripped = await checkAndTripErrorCircuitBreaker(adminSupabase, org, envelope.method, scope);
        if (circuitTripped) {
          // If circuit was tripped, requeue with 8-hour delay
          // Archived only if the replacement really went: see requeueWithDelay. An
          // unarchived original redelivers after the visibility timeout, which is the
          // safe outcome; archiving one that was never replaced loses the job.
          // 8 hours
          await requeueAndArchive(adminSupabase, envelope, 28800, scope, queueName, meta);
          return false;
        }

        // For immediate circuit breaker, requeue with 30-second delay
        // Archived only if the replacement really went: see requeueWithDelay. An
        // unarchived original redelivers after the visibility timeout, which is the
        // safe outcome; archiving one that was never replaced loses the job.
        // 30 seconds
        await requeueAndArchive(adminSupabase, envelope, 30, scope, queueName, meta);
        return false;
      }

      const status = ((): number => {
        if (typeof error === "object" && error !== null && "status" in error) {
          const val = (error as { status?: unknown }).status;
          if (typeof val === "number") return val;
        }
        return 500;
      })();
      recordMetric(
        adminSupabase,
        {
          method: envelope.method,
          status_code: status || 500,
          class_id: envelope.class_id,
          debug_id: envelope.debug_id,
          enqueued_at: meta.enqueued_at,
          log_id: envelope.log_id
        },
        scope
      );

      // Check retry count - if >= 5, send to DLQ instead of requeuing
      const currentRetryCount = envelope.retry_count ?? 0;
      if (currentRetryCount >= 5) {
        const dlqOutcome = await deadLetterAndArchive(
          adminSupabase,
          envelope,
          meta,
          error,
          scope,
          queueName,
          setupDlqFence
        );
        if (dlqOutcome === "failed") {
          console.error(`Failed to send message ${meta.msg_id} to DLQ, leaving unarchived`);
          scope.setContext("dlq_archive_skipped", {
            msg_id: meta.msg_id,
            reason: "DLQ send failed"
          });
          Sentry.captureMessage(`Message ${meta.msg_id} not archived due to DLQ failure`, {
            level: "error"
          });
        }
        return false;
      }

      // For any error, requeue with 2-minute delay to prevent immediate retry
      scope.setContext("async_error", {
        method: envelope.method,
        status_code: status,
        error_message: error instanceof Error ? error.message : String(error),
        requeue_delay_seconds: 120
      });
      Sentry.captureException(error, scope);

      // Requeue with 2-minute delay and archive the current message
      // Archived only if the replacement really went: see requeueWithDelay. An
      // unarchived original redelivers after the visibility timeout, which is the
      // safe outcome; archiving one that was never replaced loses the job.
      // 2 minutes
      await requeueAndArchive(adminSupabase, envelope, 120, scope, queueName, meta);
      return false;
    } catch (e) {
      console.error("error", e);
      Sentry.captureMessage("Error occurred when processing an error!", scope);
      Sentry.captureException(e, scope);
      return false;
    }
  }
}

/**
 * Drain tuning, resolved ONCE per isolate.
 *
 * Memoized rather than re-read per iteration for two reasons: the values cannot
 * change without a pod roll (they are container env), and the issue reporting
 * below must not repeat on every ~7 min iteration for the life of the lease —
 * that would be a Sentry event every few minutes for a static misconfiguration.
 */
let cachedTuning: ReturnType<typeof resolveAsyncWorkerTuning> | null = null;

/**
 * Tag which drain path this isolate is on, and with what caps.
 *
 * Unconditional, for the same reason the drain tags are: `org_slots_enabled=false` is the
 * interesting case during a rollout, because "this pod is still on the old path" is otherwise
 * indistinguishable from "this pod has not reported yet".
 */
function tagOrgSlots(scope: Sentry.Scope, orgSlots: ReturnType<typeof resolveAsyncWorkerTuning>["orgSlots"]) {
  scope.setTag("org_slots_enabled", String(orgSlots.enabled));
  if (!orgSlots.enabled) return;
  scope.setTag("org_slot_global_cap", String(orgSlots.globalCap));
  scope.setTag("org_slot_max_per_org", String(orgSlots.maxPerOrg));
  scope.setTag("org_slot_lease_ttl_seconds", String(orgSlots.leaseTtlSeconds));
}

function getTuning(scope: Sentry.Scope) {
  // TAGGING IS PER SCOPE, MEMOIZATION IS PER ISOLATE, and the two must not be
  // conflated. runBatchHandler() builds a FRESH Sentry.Scope for every run, and
  // in bounded mode (no Redis: each cron poke drains and returns) there are many
  // runs per isolate. An early `return cachedTuning` before these setTag calls
  // therefore left every run after the first with untagged batch and envelope
  // events — the tags were on a scope that had already been discarded. So tag
  // unconditionally, and memoize only the resolution and the one-time report
  // below, which would otherwise be re-emitted on every poke for a static
  // misconfiguration.
  if (cachedTuning) {
    scope.setTag("drain_concurrency", String(cachedTuning.drainConcurrency));
    scope.setTag("visibility_timeout_seconds", String(cachedTuning.visibilityTimeoutSeconds));
    tagOrgSlots(scope, cachedTuning.orgSlots);
    return cachedTuning;
  }
  const tuning = resolveAsyncWorkerTuning(Deno.env);
  cachedTuning = tuning;

  scope.setTag("drain_concurrency", String(tuning.drainConcurrency));
  scope.setTag("visibility_timeout_seconds", String(tuning.visibilityTimeoutSeconds));
  tagOrgSlots(scope, tuning.orgSlots);

  for (const issue of tuning.issues) {
    console.warn(`[pgmq] worker: ${issue.message}`);
  }
  // Only a rejected/clamped value is worth an event: it means the configured
  // number is NOT the one in force, which is invisible from the outside. That
  // now includes the COHERENCE clamp — someone who sets concurrency 8 through a
  // Helm-bypass path and gets 2 because the visibility timeout only covers 2
  // needs to hear about it, since their throughput change did not happen.
  // `invariant` issues stay log-only: the one that survives enforcement is the
  // shipped legacy pair (4, 300), which is deliberate, so reporting it would
  // page on every deployment.
  const misconfigured = tuning.issues.filter((i) => i.kind !== "invariant");
  if (misconfigured.length > 0) {
    const s = scope.clone();
    s.setLevel("warning");
    s.setTag("async_worker_tuning_rejected", "true");
    s.setContext("async_worker_tuning", {
      drain_concurrency: tuning.drainConcurrency,
      visibility_timeout_seconds: tuning.visibilityTimeoutSeconds,
      issues: misconfigured.map((i) => i.message)
    });
    // The scope goes POSITIONALLY, and the level goes ON the scope. This worker
    // builds its own Sentry.Scope rather than using the SDK's current scope, so
    // an options-object second argument (`{ level: "warning" }`) is applied to
    // the CURRENT scope and silently drops every tag and context set above —
    // the event would arrive with only the count in its message. Same shape as
    // the captureException/captureMessage calls elsewhere in this file.
    Sentry.captureMessage(
      `github-async-worker: rejected ${misconfigured.length} configured drain tuning value(s); running on bounded values`,
      s
    );
  }
  return tuning;
}

export async function processBatch(adminSupabase: SupabaseClient<Database>, scope: Sentry.Scope) {
  // `n` is the CONCURRENCY CEILING (the batch below runs under
  // Promise.allSettled inside a single leaseholder isolate), and `sleep_seconds`
  // is the pgmq visibility timeout. Both were hardcoded at 4 / 300 until the
  // 2026-09-07 CS 4530 burst measured what that costs: 58 create_repo messages
  // took 88 MINUTES to drain, 2-4 completing every ~7 min, and 20 of the 58 came
  // back with read_ct > 1 (max 3) because a ~420s batch outlives a 300s VT and
  // pgmq re-served messages that were still in flight.
  //
  // The comment that used to live here claimed 300s was "well above observed
  // p99 handler durations". That is FALSE for create_repo under burst and is why
  // this is now configurable instead of asserted.
  //
  // THE INVARIANT: the VT must exceed the worst case for a whole batch of `n`,
  // NOT for one message — raising `n` without raising the VT makes the
  // redelivery storm worse, not better. The same holds for the isolate lifetime.
  // Both are encoded in _shared/asyncWorkerTuning.ts, which holds the bounds,
  // the calibration and the full incident narrative, and which ENFORCES them:
  // the pair below is coherent by construction, because an incoherent
  // configuration has `n` degraded until it fits (never below 1) rather than
  // being handed through with a warning. The chart refuses the same combinations
  // at render time. Read that file before changing either number, and do NOT put
  // constants back here.
  const tuning = getTuning(scope);

  let result = await adminSupabase.schema("pgmq_public").rpc("read", {
    queue_name: "async_calls",
    sleep_seconds: tuning.visibilityTimeoutSeconds,
    n: tuning.drainConcurrency
  });

  if (result.error) {
    Sentry.captureException(result.error, scope);
    return false;
  }

  let messages = (result.data || []) as QueueMessage<GitHubAsyncEnvelope>[];
  let queueName: "async_calls" | "async_calls_low_priority" = "async_calls";

  if (messages.length === 0) {
    // Same tuning object as the main queue on purpose: these two call sites drifting
    // apart is how the low-priority queue would quietly keep the 300s VT (and the
    // re-read storm) after the main queue was fixed.
    result = await adminSupabase.schema("pgmq_public").rpc("read", {
      queue_name: "async_calls_low_priority",
      sleep_seconds: tuning.visibilityTimeoutSeconds,
      n: tuning.drainConcurrency
    });
    if (result.error) {
      Sentry.captureException(result.error, scope);
      return false;
    }
    messages = (result.data || []) as QueueMessage<GitHubAsyncEnvelope>[];
    queueName = "async_calls_low_priority";
  }

  if (messages.length === 0) return false;

  await processQueueMessages(adminSupabase, messages, queueName, scope);
  return true;
}

/**
 * Run one batch of messages: handler, archive, and the Sentry bookkeeping around both.
 *
 * Extracted from processBatch so the per-org lease path (runOrgLeasedHandler) runs the IDENTICAL
 * per-message logic. Everything that makes a message safe lives here — the archive-failure report,
 * the poison-pill accounting inside processEnvelope (PGMQ_MAX_READ_CT), the per-message scope — and
 * a second copy of it in the org path is how one of those would quietly diverge.
 */
async function processQueueMessages(
  adminSupabase: SupabaseClient<Database>,
  // `org` is present only on the per-org lease path, where `claim_org_slot_and_read` returns it
  // alongside the pgmq columns. Tagged from the ROW rather than only from the claim so that if the
  // SQL ever returned a mixed batch, a message would still be attributed to its own org.
  messages: (QueueMessage<GitHubAsyncEnvelope> & { org?: string })[],
  queueName: "async_calls" | "async_calls_low_priority",
  scope: Sentry.Scope
) {
  await Promise.allSettled(messages.map((msg) => processOneQueueMessage(adminSupabase, msg, queueName, scope)));
}

/**
 * One message: handler, archive, and the Sentry bookkeeping around both.
 *
 * Split out of `processQueueMessages` because the two drain paths now differ in WHEN a message
 * starts, not in what happens to it. The batch path maps this over a whole read; the continuous
 * refill path starts one of these per claimed message and tops the queue up as each settles. Both
 * run the identical per-message logic, which is the point — the archive-failure report, the
 * poison-pill accounting inside processEnvelope (PGMQ_MAX_READ_CT), the requeue-with-delay and DLQ
 * paths and the per-message scope all live here and there is exactly one copy of them.
 */
async function processOneQueueMessage(
  adminSupabase: SupabaseClient<Database>,
  msg: QueueMessage<GitHubAsyncEnvelope> & { org?: string },
  queueName: "async_calls" | "async_calls_low_priority",
  scope: Sentry.Scope
): Promise<void> {
  // ONE SCOPE PER MESSAGE, because `n` of these run CONCURRENTLY and
  // Sentry.Scope is a mutable bag. `archiveMessage` writes to whatever scope
  // it is handed — setContext("archive_error", { msg_id, … }) and
  // setTag("pgmq_archive_failed", "true") — so handing it processBatch's
  // shared scope let four concurrent archives scribble over each other:
  // a capture could report a FOREIGN msg_id, and pgmq_archive_failed=true
  // stuck on the shared object for the rest of the batch, so a later event
  // for a message that archived cleanly still claimed an archive failure.
  //
  // NOT the same thing as processEnvelope's scope handling, and do not
  // "fix" that by analogy: processEnvelope already clones per envelope (see
  // `_scope?.clone()` at its top), and Scope.clone() copies context and tags
  // BY VALUE, so its two archiveMessage call sites are already isolated and
  // the step-timings snapshot attached inside it is already private. Adding
  // another clone there would be harmful — see the comment on
  // attachStepTimingsToScope in _shared/GitHubWrapper.ts. Only THIS call
  // site was reading through to the shared object.
  //
  // Cloning rather than constructing fresh keeps the batch- and run-level
  // context the shared scope carries (function, worker_run_mode, the drain
  // tuning tags), which a `new Sentry.Scope()` would silently drop.
  const msgScope = scope.clone();
  msgScope.setTag("msg_id", String(msg.msg_id));
  msgScope.setTag("queue_name", queueName);
  if (msg.org) msgScope.setTag("github_org", msg.org);

  const ok = await processEnvelope(
    adminSupabase,
    msg.message,
    {
      msg_id: msg.msg_id,
      // THE JOB'S ENQUEUE TIME, NOT THIS HOP'S. `meta.enqueued_at` has exactly one consumer —
      // recordMetric's `latency_ms` (and the DLQ metadata built from it) — and the api_gateway_calls
      // row it writes is keyed on `log_id`, so it is opened once for the whole job and overwritten by
      // whichever delivery finishes it. A readiness deferral sends a NEW pgmq message, so taking this
      // message's own timestamp would report only the final hop and under-report every job that ever
      // waited: precisely the jobs whose latency the deferral ladder exists to shorten.
      //
      // Resolved HERE rather than at each recordMetric call because there are twenty of them across
      // the handler and its DLQ helpers, and the terminal ones — parked repo, NonRetryableGitHubError,
      // the generic catch — are exactly the paths a per-branch fix keeps missing (it missed them on
      // the first pass of #999). One substitution at the single construction site makes the property
      // hold everywhere and stay holding. `read_ct` deliberately stays per-message: it bounds THIS
      // delivery, not the job.
      enqueued_at: (msg.message as GitHubAsyncEnvelope | null)?.original_enqueued_at ?? msg.enqueued_at,
      read_ct: msg.read_ct,
      queue_name: queueName
    },
    msgScope
  );
  if (ok) {
    const archived = await archiveMessage(adminSupabase, msg.msg_id, msgScope, queueName);
    if (!archived) {
      console.error(
        `[pgmq] worker: handler returned OK but archive failed msg_id=${msg.msg_id} queue=${queueName} — message will redeliver after VT`
      );
      // This message's scope, positionally — not an options object. The
      // options-object form is applied to the SDK's CURRENT scope, which is
      // not this manually-built one, so the event would arrive without the
      // worker's own tags; and the scope it does report must be the one only
      // this message has written to.
      const s = msgScope.clone();
      s.setLevel("error");
      s.setContext("archive_failed", { msg_id: msg.msg_id, queue_name: queueName });
      Sentry.captureMessage(
        "github-async-worker: processed message but failed to archive after retries; expect redelivery",
        s
      );
    }
  }
}

/**
 * The pgmq queues this worker drains, in priority order. Shared by both drain paths so the
 * low-priority fallback cannot be added to one and forgotten in the other.
 *
 * EVERY QUEUE IN THIS LIST NEEDS A SEEDED SLOT POOL. `async_worker_slots` is seeded per queue and
 * `claim_org_slot_and_read` picks its free slot with `where s.queue_name = ...`, so a queue with no
 * pool can never be claimed. That used to surface as zero rows forever — indistinguishable here
 * from an empty queue, with every liveness signal green — which is why the SQL now RAISES on an
 * unseeded pool instead, and why `claimOnce` treats that as fatal on the first occurrence. Adding a
 * queue here without seeding its pool in a migration is therefore a loud, immediate failure rather
 * than a silent one. Both queues in this list are seeded today (64 and 16 slots).
 */
const ASYNC_QUEUE_NAMES = ["async_calls", "async_calls_low_priority"] as const;

/**
 * Adapter from the pinned SQL contract to the RPC interface orgLeaseRun.ts wants.
 *
 * It lives here rather than in _shared/orgLeaseRun.ts so that module stays free of the generated
 * `Database` type and testable under `deno test` with no client — the same split asyncWorkerTuning.ts
 * uses with its `EnvReader`. Everything still goes through PostgREST: there is no direct pg
 * connection anywhere in this worker, which is also why the lease is a server-side table and not an
 * advisory lock.
 */
function orgSlotRpc(adminSupabase: SupabaseClient<Database>): OrgSlotRpc {
  const pgmq = adminSupabase.schema("pgmq_public");
  return {
    claim: async (args) => {
      // Rows come back either as messages (`status = 'claimed'`) or as a single status row saying
      // why nothing was claimed. orgLeaseRun.ts does the discrimination; this only forwards.
      const { data, error } = await pgmq.rpc("claim_org_slot_and_read", args);
      return { data: (data ?? []) as OrgSlotRow<GitHubAsyncEnvelope>[], error };
    },
    // `queue_name` leads on all three. Renewal and release are scoped to ONE pool: a run that
    // rotates queues can hold a lease in each for a moment, and renewing the pool it is draining
    // must not extend the one it walked away from — that lease is meant to lapse at its TTL.
    renew: async (args) => {
      const { data, error } = await pgmq.rpc("renew_org_slot", args);
      return { data: data as boolean | null, error };
    },
    release: async (args) => {
      const { data, error } = await pgmq.rpc("release_org_slot", args);
      return { data, error };
    }
  };
}

/**
 * Drain as a PER-ORG leaseholder.
 *
 * The difference from the single-leaseholder path below is entirely in WHO this isolate competes
 * with. There, one Redis lease per deployment picked one drainer and every other poke went idle, so
 * several classes in different GitHub orgs releasing at once queued behind one FIFO drain while the
 * per-org GitHub content limiter (40 concurrent / 40 per minute PER ORG) sat mostly idle for all but
 * one of them. Here each isolate claims a slot for ONE org and drains only that org's messages, so
 * the orgs proceed in parallel and each one's limiter is the only thing bounding it.
 *
 * WHY THIS PATH HAS A WALL-CLOCK BUDGET AND THE REDIS-LEASED ONE BELOW DOES NOT. `beginWorkerRun`'s
 * bounded mode already returns on a wall-clock budget, and its LEASED mode keeps exactly ONE
 * resident drainer per deployment, so a retirement there costs one isolate's in-flight batch per
 * deployment. This path runs `globalCap` leaseholders at once, all of them resident for as long as
 * they keep finding work, so the same retirement costs `globalCap x n` messages — which is what the
 * 2026-09-15 redelivery numbers are. Same defect in kind, two orders of magnitude apart in scale,
 * and this is the path where it was measured.
 *
 * `tuning.drainConcurrency` and `tuning.visibilityTimeoutSeconds` are UNCHANGED by this path and
 * deliberately so: both ceilings in asyncWorkerTuning.ts are per-leaseholder, each leaseholder is
 * its own isolate, and concurrency here comes from more isolates rather than a bigger batch. See the
 * 2026-09-13 update in that file.
 *
 * WHAT `drainConcurrency` MEANS ON THIS PATH depends on the kill switch. With continuous refill on
 * (the default) it is messages IN FLIGHT: `drainOrgLease` tops the in-flight set back up to `n` as
 * each message settles rather than re-reading a whole batch once all `n` have. The ceiling is
 * identical either way (no claim may ever ask for more than `n`), but the 2026-09-13 burst spent
 * ~27% of every claimed slot-second waiting on the slowest message of its batch, and that is what
 * refill recovers. With the switch off it is messages per read, and the loop is the pre-refill one.
 * The Redis-leased path (`processBatch`, below) is untouched by all of this and always
 * batch-at-a-time.
 */
async function runOrgLeasedHandler(
  adminSupabase: SupabaseClient<Database>,
  scope: Sentry.Scope,
  tuning: ReturnType<typeof resolveAsyncWorkerTuning>
) {
  // The lease and the driver share this set: the driver adds and removes, and the lease reads its
  // size to decide whether it may give a slot back, whether it must keep renewing past the end of
  // the run, whether the idle budget has started, and whether a claim must be pinned to the org it
  // is already draining. See `inFlightCount` in orgLeaseRun.ts.
  //
  // It is wired up on BOTH shapes on purpose. The batch driver never puts anything in it, so with
  // the kill switch off this reads 0 for the life of the run and every one of those decisions
  // reverts to its pre-refill answer — the rollback is the whole state machine, not just the loop.
  const inFlight = new Set<Promise<void>>();
  const run = beginOrgLeaseRun({
    name: "github_async_worker",
    scope,
    rpc: orgSlotRpc(adminSupabase),
    queueNames: ASYNC_QUEUE_NAMES,
    drainConcurrency: tuning.drainConcurrency,
    visibilityTimeoutSeconds: tuning.visibilityTimeoutSeconds,
    maxPerOrg: tuning.orgSlots.maxPerOrg,
    globalCap: tuning.orgSlots.globalCap,
    leaseTtlMs: tuning.orgSlots.leaseTtlSeconds * 1000,
    idleSleepMs: 15000,
    errorSleepMs: 5000,
    // THE WALL-CLOCK CLAIM BUDGET, and note there is no `isolateStartedAt` alongside it: the anchor
    // is orgLeaseRun.ts's module-level capture, so this isolate's SECOND and THIRD runs inherit what
    // the first one spent. That matters here specifically — `started` is reset in the `.finally()`
    // below, the cron pokes twice a minute, and an idle run returns after 50s, so an isolate really
    // does take poke after poke across its life. Passing a per-run anchor would give each of those a
    // fresh allowance while the wall clock the runtime kills on kept running down.
    runBudgetMs: tuning.orgSlots.runBudgetSeconds * 1000,
    inFlightCount: () => inFlight.size
  });
  scope.setTag("worker_run_mode", run.mode);
  scope.setTag("org_slot_drain", tuning.orgSlots.continuousRefill ? "continuous_refill" : "batch");
  scope.setTag("org_slot_run_budget_seconds", String(tuning.orgSlots.runBudgetSeconds));
  // How much of THIS ISOLATE was already gone when this run started. The tag a triage needs is not
  // the budget (which is the same on every event) but the remainder, because a run that claims
  // nothing and returns in milliseconds is indistinguishable from a broken one without it.
  scope.setTag("isolate_age_ms_at_run_start", String(Date.now() - isolateStartedAtMs()));

  try {
    await drainOrgLease<GitHubAsyncEnvelope>({
      run,
      inFlight,
      // THE KILL SWITCH, read as the boolean asyncWorkerTuning.ts already resolved. Not re-parsed
      // here: that file reads GITHUB_ASYNC_WORKER_ORG_SLOT_CONTINUOUS_REFILL as a bounded INTEGER so
      // a typo is reported instead of silently becoming truthy, and a second reading of the same env
      // var in this file is how the two would eventually disagree about what "0" means.
      continuousRefill: tuning.orgSlots.continuousRefill,
      // The same `n` the run was built with, and `drainOrgLease` now REFUSES any other value rather
      // than trusting these two call sites to stay in step. Both directions are wrong and only one
      // of them is obvious: a smaller target strands part of the leaseholder's allowance, and a
      // larger one is reachable by accumulation even though a single claim is capped — four, then
      // four more — putting handlers in flight that the allocator's `max_per_org x drainConcurrency`
      // budget never counted, against the per-org GitHub limiter this feature exists to respect.
      maxInFlight: tuning.drainConcurrency,
      // No per-claim scope clone any more, because there is no longer a per-claim batch to attribute
      // — `processOneQueueMessage` clones per message and tags `github_org` from the message's own
      // row, which is where the org belongs once several claims can be in flight at once. Writing it
      // onto the shared run scope here would leave a stale org on every event captured afterwards.
      process: (message, context) =>
        processOneQueueMessage(
          adminSupabase,
          { ...message, org: context.org },
          context.queueName as "async_calls" | "async_calls_low_priority",
          scope
        ),
      onError: (e) => Sentry.captureException(e, scope)
    });
  } finally {
    // AFTER the driver's drain, never before it: `drainWithContinuousRefill` does not return while
    // messages are still running, so by here the slot has nothing left running under it.
    await run.release();
  }
}

export async function runBatchHandler() {
  const scope = new Sentry.Scope();
  scope.setTag("function", "github_async_worker");

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  // WHICH DRAIN PATH, and why the default is the old one.
  //
  // `orgSlots.enabled` is false unless GITHUB_ASYNC_WORKER_ORG_SLOT_GLOBAL_CAP is set to something
  // above 0, which is the same inertness property the drain tuning already has: deploying this
  // changes nothing until an operator opts in. The two paths are mutually exclusive on purpose --
  // per-org mode does NOT take the Redis lease, because the slot table is already the mutual
  // exclusion AND the concurrency cap, and holding both would mean one Redis leaseholder per
  // deployment claiming org slots one at a time, i.e. the FIFO drain this change exists to remove.
  const tuning = getTuning(scope);
  if (tuning.orgSlots.enabled) {
    await runOrgLeasedHandler(adminSupabase, scope, tuning);
    return;
  }

  // Leased when Redis is configured, bounded otherwise -- see _shared/workerRun.ts for why the old
  // module-level `started` flag could not work under `edgeFunctions.policy: per_request`.
  const run = await beginWorkerRun({
    name: "github_async_worker",
    scope,
    idleSleepMs: 15000,
    errorSleepMs: 5000
  });
  scope.setTag("worker_run_mode", run.mode);

  try {
    while (run.shouldContinue()) {
      await run.heartbeat();
      if (!run.shouldContinue()) break;
      try {
        const hasWork = await processBatch(adminSupabase, scope);
        if (!hasWork) {
          if (!(await run.onIdle())) break;
        }
      } catch (e) {
        Sentry.captureException(e, scope);
        await run.onError();
      }
    }
  } finally {
    await run.release();
  }
}

if (import.meta.main) {
  serveWithSentryFlush((req) => {
    const secret = req.headers.get("x-edge-function-secret");
    const expectedSecret = Deno.env.get("EDGE_FUNCTION_SECRET");

    if (!expectedSecret) {
      return new Response(JSON.stringify({ error: "EDGE_FUNCTION_SECRET is not configured" }), {
        status: 500,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
      });
    }

    if (secret !== expectedSecret) {
      return new Response(JSON.stringify({ error: "Invalid or missing secret" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "WWW-Authenticate": 'Bearer realm="github_async_worker", error="invalid_token"'
        }
      });
    }

    const already_running = started;

    if (!started) {
      started = true;
      // Reset on exit so the flag does not stay true for the isolate's whole life, which would
      // stop the worker restarting even once the underlying fault cleared. Unlike the notification
      // and gradebook processors, this loop has no consecutive-error cap: batch errors are
      // captured, delayed 5s, and retried indefinitely. `.catch` is what makes an exit visible --
      // nothing consumes the promise handed to waitUntil, so a rejection here would otherwise be
      // an unhandled rejection that never reaches Sentry.
      waitUntilWithSentryFlush(
        runBatchHandler()
          .catch((e) => {
            const scope = new Sentry.Scope();
            scope.setTag("function", "github_async_worker");
            scope.setTag("error_source", "run_batch_handler_startup");
            Sentry.captureException(e, scope);
            console.error("[serve] Batch handler exited with an error:", e);
          })
          .finally(() => {
            started = false;
          })
      );
    }

    return new Response(
      JSON.stringify({
        message: "GitHub async worker started",
        already_running: already_running,
        timestamp: new Date().toISOString()
      }),
      {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store"
        }
      }
    );
  });
}
