// Follow this setup guide to integrate the Deno language server with your editor:
// https://deno.land/manual/getting_started/setup_your_environment
// This enables autocomplete, go to definition, etc.

// Setup type definitions for built-in Supabase Runtime APIs
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { consumeStaffTrigger, startCheckRun } from "./startCheckRun.ts";
import {
  guardAutograderSetupBeforeInsert,
  runFailureCleanupAndRecordError,
  validateReloadedAutograderConfig
} from "./submissionGuards.ts";
import {
  claimSeedRun,
  classifyGradingRun,
  completeSeedIngestion,
  endFailedSeedRun,
  isUnreadableArchiveError,
  readSeedTag,
  type SeedRun,
  staffAuthorization
} from "./seedSubmission.ts";
import { createHash } from "node:crypto";
import { TZDate } from "npm:@date-fns/tz";
import { addSeconds, format, isAfter } from "npm:date-fns@4";
import micromatch from "npm:micromatch";
import { Open as openZip } from "npm:unzipper";
import { CheckRunStatus } from "../_shared/FunctionTypes.d.ts";
import {
  assertJobTokenMatchesRepository,
  findActorUserId,
  getRepoTarballURL,
  getRepoToCloneConsideringE2E,
  validateOIDCTokenOrAllowE2E,
  END_TO_END_REPO_PREFIX,
  PrimaryRateLimitError,
  SecondaryRateLimitError
} from "../_shared/GitHubWrapper.ts";
import { getGitProvider } from "../_shared/GitProvider.ts";
import {
  GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE,
  isActiveStaffProfileInClass,
  isGroupsOnlyRepositoryRunRejected
} from "../_shared/groupSubmissionPolicy.ts";
import { previewFailureReason } from "../_shared/GradingTag.ts";
import { recordSeedDispatchOutcome } from "../_shared/gradingDispatch.ts";
import { hasActiveRepositoryEnrollment } from "../_shared/RepoPush.ts";
import {
  ArchiveTooLargeError,
  downloadArchive,
  forgejoConfig,
  pawtograderForgejoLogins
} from "../_shared/ForgejoWrapper.ts";
import { SecurityError, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import { attachWorkflowRunLink, workflowRunUrl } from "../_shared/workflowRunUrl.ts";
import {
  ingestSubmissionFilesFromZip,
  SubmissionFileTooLargeError,
  SubmissionTooLargeError
} from "../_shared/SubmissionIngestion.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { indexSubmission } from "../_shared/CodeSymbolIndexer.ts";
import { Buffer } from "node:buffer";
import { Json } from "https://esm.sh/@supabase/postgrest-js@1.19.2/dist/cjs/select-query-parser/types.js";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import {
  drainPendingStorageDeletions,
  supabasePendingStorageDeletionsStore
} from "../_shared/pendingStorageDeletions.ts";
import {
  INGESTION_SCHEMA_UPDATING_MESSAGE,
  isIngestionSchemaNotReadyError,
  reportIngestionSchemaNotReady
} from "../_shared/ingestionSchema.ts";

const GRADE_WORKFLOW_PATH = ".github/workflows/grade.yml";
// Submission ingestion lease: considered abandoned 120 s after its last renewal (the SQL
// default), renewed every 30 s while a worker holds it.
const INGESTION_LEASE_STALE_SECONDS = 120;
const INGESTION_LEASE_HEARTBEAT_MS = 30_000;
const STAFF_ROLES = new Set(["admin", "instructor", "grader"]);
/** Shown when a push arrives after the submitter finalized early and no instructor has reopened it. */
const FINALIZED_EARLY_SUBMISSION_ERROR_MESSAGE =
  "You have already finalized your submission for this assignment. You cannot submit additional code after finalization.";

// Safety guards for the in-memory repo unzip further below. create-submission
// downloads the student repo as a zipball and unzips it inside the edge isolate,
// whose heap is capped (256MB, matching supabase.com). A repo with committed
// build artifacts/caches (.gradle/, build/, target/, node_modules/, bin/, a
// Gradle/Maven cache) can blow that cap and get the worker killed mid-request,
// which surfaces to the student as an opaque failure. Real code submissions are
// a few MB; these limits reject the pathological case early with an actionable
// message instead of OOMing the isolate. Both are env-tunable so an instructor
// with genuinely large (e.g. data-heavy) assignments can raise them.
const MAX_SUBMISSION_ZIP_MB = Number(Deno.env.get("MAX_SUBMISSION_ZIP_MB")) || 120;
const MAX_SUBMISSION_UNZIPPED_MB = Number(Deno.env.get("MAX_SUBMISSION_UNZIPPED_MB")) || 300;
const MAX_SUBMISSION_ZIP_BYTES = MAX_SUBMISSION_ZIP_MB * 1024 * 1024;
const MAX_SUBMISSION_UNZIPPED_BYTES = MAX_SUBMISSION_UNZIPPED_MB * 1024 * 1024;

/**
 * User-facing explanation when the student's workflow file hash does not match the course handout.
 * Same text is shown to students (API error) and recorded for instructors (workflow_run_error).
 */
function formatGradeYmlWorkflowMismatchMessage(syncedRepoSha: string | null): string {
  const restoreOneLiner = syncedRepoSha?.trim()
    ? `git checkout ${syncedRepoSha.trim()} -- ${GRADE_WORKFLOW_PATH}`
    : `git checkout $(git rev-list --max-parents=0 HEAD | tail -n 1) -- ${GRADE_WORKFLOW_PATH}`;
  return [
    `Your ${GRADE_WORKFLOW_PATH} file does not match the expected contents for this assignment (it may have been edited, or your copy may differ from the handout).`,
    "Restore the file from your repository's initial commit, then commit and push. From your assignment repo:",
    restoreOneLiner
  ].join(" ");
}

/**
 * User-facing explanation when the submission repository is too large to safely
 * unzip in the grading isolate. Shown to students (API error) so the fix is
 * self-serve. `kind` is "download" (compressed zipball) or "extracted" (sum of
 * uncompressed entry sizes).
 */
function formatSubmissionTooLargeMessage(observedMb: number, limitMb: number, kind: "download" | "extracted"): string {
  return [
    `Your submission repository is too large to process (${observedMb} MB ${kind}, limit ${limitMb} MB).`,
    "This usually means build artifacts or caches were committed to the repository",
    "(for example .gradle/, build/, target/, node_modules/, bin/, or a Gradle/Maven cache).",
    "Add a .gitignore that excludes them, remove them from the repo with",
    "`git rm -r --cached <dir>` and commit, then push to resubmit — only your source files need to be committed."
  ].join(" ");
}

function sha256Hex(buf: Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(buf);
  return hash.digest("hex");
}

/** Combined empty-submission hash from per-file SHA-256 hex strings (sorted by path). */
function combinedHashFromPerFileHexHashes(file_hashes: Record<string, string>): string {
  const combinedInput = Object.keys(file_hashes)
    .sort()
    .map((name) => `${name}\0${file_hashes[name]}\n`)
    .join("");
  return sha256Hex(Buffer.from(combinedInput, "utf-8"));
}

// Path sanitization, binary detection, the per-file write loop, the size
// guards and the combined empty-submission hash now live in the shared
// `_shared/SubmissionIngestion.ts` core (one writer for autograder + pr-mode +
// push-direct). `sha256Hex` / `combinedHashFromPerFileHexHashes` are kept above
// because the E2E_MOCK_GITHUB fast path still computes the empty hash inline.

// Deletes a submission this path just created and then rejected (empty, too large, no matching
// files). delete_rejected_submission_with_lease does the database part in one transaction while
// this worker still holds the ingestion lease: it clears only the child rows the create path
// writes (the grading review, any review assignments grading automation made meanwhile and their
// tombstones, submission_files, the lease) and queues the binary Storage keys in
// pending_storage_deletions. Any other child row is a NO ACTION foreign key, so the delete fails
// instead of discarding it; see "Deleting repositories and submissions" in AGENTS.md and
// scripts/CheckDeletePaths.ts.
//
// Throws only when the database delete did not happen. Once it has (onDbDeleted fired), a Storage
// failure is reported to Sentry and the keys stay queued: the student still gets the real
// rejection reason, not a "please retry".
async function safeCleanupRejectedSubmission(params: {
  adminSupabase: SupabaseClient<Database>;
  submissionId: number;
  leaseToken: string;
  onDbDeleted?: () => void;
  scope?: Sentry.Scope;
}) {
  const { adminSupabase, submissionId, leaseToken, onDbDeleted, scope } = params;

  const { error: deleteErr } = await adminSupabase.rpc("delete_rejected_submission_with_lease", {
    p_submission_id: submissionId,
    p_lease_token: leaseToken
  });
  if (deleteErr) {
    throw new Error(
      `Cleanup failed (delete_rejected_submission_with_lease): submission_id=${submissionId}: ${deleteErr.message}`
    );
  }
  onDbDeleted?.();

  // Whatever this leaves queued, the pending-storage-deletions-drain cron removes later.
  try {
    const drained = await drainPendingStorageDeletions(supabasePendingStorageDeletionsStore(adminSupabase), {
      submissionIdRef: submissionId
    });
    if (drained.errors.length > 0) {
      throw new Error(
        `Cleanup failed (storage): submission_id=${submissionId}: ${drained.failed} object(s) left queued: ${drained.errors.join("; ")}`
      );
    }
  } catch (drainErr) {
    console.error(drainErr);
    Sentry.captureException(drainErr, scope);
  }
}

// Retry helper with exponential backoff
async function retryWithExponentialBackoff<T>(
  operation: () => Promise<T>,
  maxRetries: number = 5,
  baseDelay: number = 1000
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error as Error;

      // If this is the last attempt, throw the error
      if (attempt === maxRetries) {
        throw lastError;
      }

      // Calculate delay with exponential backoff (baseDelay * 2^attempt)
      const delay = baseDelay * Math.pow(2, attempt);
      console.log(`Attempt ${attempt + 1} failed, retrying in ${delay}ms: ${lastError.message}`);

      // Wait before retrying
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  // This should never be reached, but TypeScript requires it
  throw lastError!;
}
function formatSeconds(seconds: number) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts = [];
  if (days > 0) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  return parts.join(" ");
}

// Circuit breaker utility functions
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
  const resetHeader = headers?.["x-ratelimit-reset"];
  const untilResetSec = resetHeader
    ? Math.max(0, parseInt(resetHeader, 10) - Math.floor(Date.now() / 1000))
    : undefined;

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
      const computed =
        typeof untilResetSec === "number" && !isNaN(untilResetSec)
          ? untilResetSec
          : isNaN(retryAfter)
            ? undefined
            : retryAfter;
      return { type: "primary", retryAfter: computed };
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

async function recordGitHubAsyncError(
  adminSupabase: SupabaseClient<Database>,
  org: string,
  method: string,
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

    const { error: recordError } = await adminSupabase.schema("public").rpc("record_github_async_error", {
      p_org: org,
      p_method: method,
      p_error_data: errorData as unknown as Json
    });
    if (recordError) {
      scope.setContext("error_recording_failed_rpc", { rpc_error: recordError.message });
      Sentry.captureException(recordError, scope);
    }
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
      // Trip the circuit breaker for 8 hours
      const tripResult = await adminSupabase.schema("public").rpc("open_github_circuit", {
        p_scope: "org",
        p_key: org,
        p_event: "error_threshold",
        p_retry_after_seconds: 28800, // 8 hours
        p_reason: `Error threshold exceeded: ${errorCount} errors in 5 minutes`
      });

      if (!tripResult.error) {
        // Log special error to Sentry
        scope.setTag("circuit_breaker_reason", "error_threshold");
        scope.setContext("error_threshold_breach", {
          org,
          error_count: errorCount,
          window_minutes: 5,
          circuit_duration_hours: 8
        });

        Sentry.captureMessage(
          `Autograder circuit breaker tripped for org ${org}: ${errorCount} errors in 5 minutes. Circuit open for 8 hours.`,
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
      error_message: e instanceof Error ? e.message : String(e)
    });
    Sentry.captureException(e, scope);
    return false;
  }
}

// Wrapper function to handle GitHub API calls with circuit breaker logic
async function handleGitHubApiCall<T>(
  operation: () => Promise<T>,
  org: string,
  method: string,
  adminSupabase: SupabaseClient<Database>,
  scope: Sentry.Scope,
  retryCount: number = 0
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    console.trace(error);
    const rt = detectRateLimitType(error);
    scope.setTag("rate_limit_type", rt.type);
    scope.setTag("github_api_method", method);

    // Use fingerprinting for rate limit errors to prevent notification storms
    // Don't include installationId in fingerprint - it varies and would create unique errors
    if (rt.type) {
      scope.setFingerprint(["github-rate-limit", rt.type, org, method]);
      if (rt.installationId) {
        scope.setContext("rate_limit_installation", {
          installation_id: rt.installationId,
          note: "Installation ID excluded from fingerprint to prevent notification storms"
        });
      }
    }
    Sentry.captureException(error, scope);

    // Handle rate limits with circuit breaker logic
    if (rt.type === "secondary" || rt.type === "primary" || rt.type === "extreme") {
      const retryAfter = rt.retryAfter;
      // Defaults: primary=60s, secondary=180s, extreme=43200s (12h)
      const baseDefault = rt.type === "primary" ? 60 : rt.type === "secondary" ? 180 : 43200;
      const delay = rt.type === "extreme" ? baseDefault : computeBackoffSeconds(retryAfter ?? baseDefault, retryCount);
      const type = rt.type;
      scope.setTag("rate_limit", type);
      scope.setContext("rate_limit_detail", {
        type,
        retry_after: retryAfter,
        delay_seconds: delay,
        retry_count: retryCount
      });

      // Open circuit for this org
      try {
        const { data: tripCountResult, error: tripErr } = await adminSupabase
          .schema("public")
          .rpc("open_github_circuit", {
            p_scope: "org",
            p_key: org,
            p_event: type,
            p_retry_after_seconds: retryAfter || delay,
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
      } catch (e) {
        console.error("error", e);
        Sentry.captureException(e, scope);
      }

      // Check if we should trip the circuit breaker due to error threshold (8 hours)
      const circuitTripped = await checkAndTripErrorCircuitBreaker(adminSupabase, org, scope);
      if (circuitTripped) {
        throw new UserVisibleError(
          `GitHub operations temporarily unavailable due to repeated errors. Please try again in 8 hours.`
        );
      }

      // Throw rate limit error with user-friendly message
      const retryTime = new Date(Date.now() + delay * 1000).toLocaleString();
      throw new UserVisibleError(
        `GitHub API rate limit reached. Please try again after ${retryTime}. Rate limit type: ${type}`
      );
    }

    // For non-rate-limit errors, record the error and check circuit breaker
    await recordGitHubAsyncError(adminSupabase, org, method, error, scope);

    // Immediately open circuit breaker for 30 seconds on any error
    try {
      await adminSupabase.schema("public").rpc("open_github_circuit", {
        p_scope: "org",
        p_key: org,
        p_event: "immediate_error",
        p_retry_after_seconds: 30,
        p_reason: `Immediate circuit breaker: ${method} error - ${error instanceof Error ? error.message : String(error)}`
      });

      scope.setTag("immediate_circuit_breaker", "30s");
      scope.setContext("immediate_circuit_detail", {
        org,
        method: method,
        duration_seconds: 30,
        error_message: error instanceof Error ? error.message : String(error)
      });
    } catch (e) {
      console.error("Failed to open immediate circuit breaker:", e);
      Sentry.captureException(e, scope);
    }

    // Check if we should trip the circuit breaker due to error threshold (8 hours)
    const circuitTripped = await checkAndTripErrorCircuitBreaker(adminSupabase, org, scope);
    if (circuitTripped) {
      throw new UserVisibleError(
        `GitHub operations temporarily unavailable due to repeated errors. Please try again in 8 hours.`
      );
    }

    // Re-throw the original error
    throw error;
  }
}

const NO_GRADER_REPO_MESSAGE =
  "This assignment is not configured to use an autograder. Please let your instructor know that there is no grader repo configured for this assignment.";

export async function handleRequest(req: Request, scope: Sentry.Scope) {
  scope?.setTag("function", "autograder-create-submission");
  const token = req.headers.get("Authorization");
  if (!token) {
    throw new UserVisibleError("No token provided", 400);
  }
  // Check if this is part of an
  // Either host. assertJobTokenMatchesRepository below ties the token to a repository on its own host.
  const decoded = await validateOIDCTokenOrAllowE2E(token, ["github", "forgejo"]);
  const { repository, sha, workflow_ref, run_id, run_attempt } = decoded;
  const isE2ERun = repository.startsWith(END_TO_END_REPO_PREFIX); //Don't write back to GitHub for E2E runs, just pull
  const isPawtograderTriggered = decoded.actor === "pawtograder[bot]" || decoded.actor === "pawtograder-next[bot]";
  scope?.setTag("actor", decoded.actor);
  scope?.setTag("repository", repository);
  scope?.setTag("sha", sha);
  scope?.setTag("workflow_ref", workflow_ref);
  scope?.setTag("run_id", run_id);
  scope?.setTag("run_attempt", run_attempt);
  scope?.setTag("is_e2e_run", isE2ERun.toString());
  // One click from any event this request reports to the run that caused it.
  // The link is GitHub's Actions URL; a Forgejo run gets none rather than a link to the wrong host.
  if (decoded.provider === "github") attachWorkflowRunLink(scope, { repository, run_id, run_attempt });

  // Circuit breaker: check if org-level circuit is open for GitHub API calls
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  await assertJobTokenMatchesRepository(adminSupabase, decoded, scope);

  const org = repository.split("/")[0];
  scope?.setTag("org", org);

  // Find the corresponding student and assignment
  console.log("Creating submission for", repository, sha, workflow_ref);
  // const checkRunID = await GitHubController.getInstance().createCheckRun(repository, sha, workflow_ref);
  const { data: repoData, error: repoError } = await adminSupabase
    .from("repositories")
    .select(
      "*, assignments(class_id, due_date, has_autograder, submission_mode, group_config, allow_not_graded_submissions, permit_empty_submissions, max_late_tokens, require_tokens_before_due_date, autograder(*), classes(time_zone, late_tokens_per_student))"
    )
    .eq("repository", repository)
    .eq("git_provider", decoded.provider)
    .maybeSingle();
  if (repoError) {
    Sentry.captureException(repoError, scope);
    throw new UserVisibleError(`Failed to query repositories: ${repoError.message}`);
  }

  // Circuit-breaker gate, deliberately AFTER the repository lookup above.
  //
  // It used to run first, which meant a leftover grade.yml in a migrated PR-mode fork produced a
  // FAILING check during any GitHub outage — even though the response for that case does no GitHub
  // work at all: it is a no-op that exists precisely so those runs stop showing students a red X.
  // Nothing between the two points calls GitHub (this is one database read), so moving the gate
  // costs nothing and lets the exemption be expressed.
  const isPrModeLeftoverRun =
    repoData?.assignments?.submission_mode === "pr" && repoData?.assignments?.has_autograder === false;
  if (isPrModeLeftoverRun) {
    scope?.setTag("circuit_exempt", "pr_mode_leftover_workflow");
  }
  // A Forgejo submission's only GitHub call is fetching the grader (D6), so it waits on the grader org's circuit.
  const circuitOrg =
    repoData?.git_provider === "forgejo" ? (repoData.assignments?.autograder?.grader_repo?.split("/")[0] ?? org) : org;
  try {
    const circ = await adminSupabase.schema("public").rpc("get_github_circuit", { p_scope: "org", p_key: circuitOrg });
    if (!circ.error && Array.isArray(circ.data) && circ.data.length > 0) {
      const row = circ.data[0] as { state?: string; open_until?: string; reason?: string };
      if (!isPrModeLeftoverRun && row?.state === "open" && (!row.open_until || new Date(row.open_until) > new Date())) {
        scope.setTag("circuit_state", "open");
        scope.setContext("circuit_breaker_active", {
          org: circuitOrg,
          reason: row.reason || "Circuit breaker active",
          open_until: row.open_until
        });

        // Circuit breaker is open - fail fast with user-visible error
        const openUntil = row.open_until ? new Date(row.open_until) : new Date(Date.now() + 3600000); // 1 hour default
        throw new UserVisibleError(
          `GitHub operations are temporarily unavailable for organization ${org} due to rate limiting or errors. Please try again after ${openUntil.toLocaleString()}. Reason: ${row.reason || "Circuit breaker active"}`
        );
      }
    }
  } catch (e) {
    // If it's already a UserVisibleError from circuit breaker, re-throw it
    if (e instanceof UserVisibleError) {
      throw e;
    }
    // Circuit check failure should not break processing; log and continue
    scope.setContext("circuit_check_warning", {
      org,
      error_message: e instanceof Error ? e.message : String(e)
    });
    Sentry.captureException(e, scope);
  }

  if (repoData) {
    scope?.setTag("assignment_id", repoData.assignment_id.toString());
    scope?.setTag("class_id", repoData.assignments.class_id?.toString() || "unknown");
    scope?.setTag("profile_id", repoData.profile_id || "none");
    scope?.setTag("assignment_group_id", repoData.assignment_group_id?.toString() || "none");
  }

  // Pawtograder's own push to a Forgejo student repository (its creation, a staff file edit, a seed) starts grade.yml
  // like a student's push does, but it isn't a submission. forgejo-repo-webhook drops the same pushes. A seed that
  // should be graded is dispatched on purpose, which arrives here as `workflow_dispatch`.
  if (
    repoData &&
    decoded.provider === "forgejo" &&
    decoded.event_name === "push" &&
    pawtograderForgejoLogins().some((login) => login.toLowerCase() === decoded.actor.toLowerCase())
  ) {
    scope?.setTag("skipped_reason", "pawtograder_push");
    console.log(`Ignoring the workflow run for Pawtograder's own push to ${repository}@${sha}`);
    // The response the action treats as finished without a submission or an error.
    return {
      grader_url: "",
      grader_sha: "",
      handout_notice: {
        message: "Pawtograder made this push, so it is not graded as a submission. There is nothing to do here.",
        assignments: []
      }
    };
  }

  // If repository isn't a student repo, check if it's a handout (template) repo for any assignment(s)
  if (!repoData) {
    const { data: handoutAssignments, error: handoutLookupError } = await adminSupabase
      .from("assignments")
      .select("id, title, slug, classes(name, term)")
      .eq("template_repo", repository);
    if (handoutLookupError) {
      Sentry.captureException(handoutLookupError, scope);
      throw new UserVisibleError(`Failed to check handout repository: ${handoutLookupError.message}`);
    }
    if (handoutAssignments && handoutAssignments.length > 0) {
      // Return special handout notice response; autograder action should treat this as terminal
      return {
        grader_url: "",
        grader_sha: "",
        handout_notice: {
          message:
            "Detected this is a handout repository. The grader will not run on handout repos. It will run on the corresponding student repositories for the assignment(s) below.",
          assignments: handoutAssignments.map((a) => ({
            id: a.id,
            title: a.title,
            slug: a.slug,
            class_name: a.classes?.name,
            semester: a.classes?.term
          }))
        }
      };
    }
  }

  // Begin code where we might report an error to the user.
  let submission_id: number | undefined;
  // The submission this run inserted (create_submission_with_ingestion_lease), as opposed to one it
  // reused. If the run fails with a terminal error before ingestion completes, the catch below
  // deletes it rather than leaving an inactive ingestion_pending row behind (#1288); a retryable
  // error keeps it for the retry to reuse. See shouldDeleteUnfinishedSubmission.
  let createdSubmissionIdThisRun: number | undefined;
  // Ingestion lease on the submission this run writes (submission_ingestion_leases). It lives
  // 120 s after its last renewal; the heartbeat renews it every 30 s while it is held, so a
  // retry can take over from a worker the runtime killed within about two minutes.
  const ingestionLeaseToken = crypto.randomUUID();
  let ingestionLeaseClaimed = false;
  let ingestionLeaseSubmissionId: number | undefined;
  let ingestionLeaseHeartbeat: ReturnType<typeof setInterval> | undefined;
  const endIngestionLease = () => {
    ingestionLeaseClaimed = false;
    if (ingestionLeaseHeartbeat !== undefined) {
      clearInterval(ingestionLeaseHeartbeat);
      ingestionLeaseHeartbeat = undefined;
    }
  };
  const beginIngestionLease = (leasedSubmissionId: number) => {
    ingestionLeaseClaimed = true;
    ingestionLeaseSubmissionId = leasedSubmissionId;
    if (ingestionLeaseHeartbeat !== undefined) {
      clearInterval(ingestionLeaseHeartbeat);
    }
    ingestionLeaseHeartbeat = setInterval(() => {
      void (async () => {
        try {
          const { data: renewed, error: renewError } = await adminSupabase.rpc("renew_submission_ingestion_lease", {
            p_submission_id: leasedSubmissionId,
            p_lease_token: ingestionLeaseToken
          });
          if (renewError) {
            Sentry.captureException(renewError, scope);
          } else if (renewed === false && ingestionLeaseHeartbeat !== undefined) {
            // Lost or completed: later lease-fenced writes fail on their own.
            clearInterval(ingestionLeaseHeartbeat);
            ingestionLeaseHeartbeat = undefined;
          }
        } catch (renewErr) {
          Sentry.captureException(renewErr, scope);
        }
      })();
    }, INGESTION_LEASE_HEARTBEAT_MS);
  };
  let skipWorkflowRunError = false;
  // Deploy window of 20261226110000 (_shared/ingestionSchema.ts): the lease RPCs or the new
  // submissions columns are not there yet. 503, which the action retries, and no workflow error.
  const throwIfIngestionSchemaNotReady = (error: { code?: string | null } | null | undefined) => {
    if (!isIngestionSchemaNotReadyError(error)) return;
    skipWorkflowRunError = true;
    scope?.setTag("ingestion_schema_not_ready", "true");
    console.error(`Ingestion schema not ready (${error?.code}); answering 503`);
    // A Sentry warning, throttled: expected for a few minutes in a deploy, a bug if it persists.
    reportIngestionSchemaNotReady(error, "autograder-create-submission", scope);
    throw new UserVisibleError(INGESTION_SCHEMA_UPDATING_MESSAGE, 503);
  };
  // Deletes a rejected submission (see safeCleanupRejectedSubmission). A failed cleanup is
  // reported to Sentry and the caller still throws the student's rejection reason; the row then
  // stays inactive and ingestion_pending, so it is never graded. For a group split's run it throws
  // instead (see throwForSeedRetry).
  const cleanUpRejectedSubmission = async (rejectedSubmissionId: number) => {
    try {
      await safeCleanupRejectedSubmission({
        adminSupabase,
        submissionId: rejectedSubmissionId,
        leaseToken: ingestionLeaseToken,
        onDbDeleted: () => {
          submission_id = undefined;
          endIngestionLease();
        },
        scope
      });
    } catch (cleanupErr) {
      console.error(cleanupErr);
      Sentry.captureException(cleanupErr, scope);
      throwForSeedRetry();
    }
  };
  // The database didn't end a rejected submission. A group split's dispatch must then stay
  // `ingesting`: once it is marked failed, the same attempt can't come back to end the submission.
  // A 503 is no terminal rejection, so nothing marks it, and the action retries.
  const throwForSeedRetry = () => {
    if (!openSeedRun) return;
    throw new UserVisibleError("This submission was rejected, but Pawtograder could not save that. Please retry.", 503);
  };
  // A run attempt whose submission failed required-files validation (ret_code 101) is final.
  const assertNotMissingFilesRejection = async (candidateSubmissionId: number) => {
    const { data: rejection, error: rejectionError } = await adminSupabase
      .from("grader_results")
      .select("id")
      .eq("submission_id", candidateSubmissionId)
      .eq("ret_code", 101)
      .limit(1)
      .maybeSingle();
    if (rejectionError) {
      Sentry.captureException(rejectionError, scope);
      throw new UserVisibleError(`Failed to verify existing submission status: ${rejectionError.message}`, 500);
    }
    if (rejection) {
      scope?.setTag("db_error", "duplicate_submission_terminal_rejection");
      throw new UserVisibleError(
        "This workflow run attempt already failed required-files validation. Re-trigger the workflow to create a new submission attempt.",
        409
      );
    }
  };
  // Set once this run is confirmed as an in-flight regrade preview; a failure
  // after that ends the reservation (see the catch below).
  let claimedPreview: { repositoryId: number; sha: string; generation: number } | null = null;
  let preserveExistingGradingData = false;
  // A file repair of a submission that is active or already has grading data
  // (preserveExistingGradingData) never deletes, rejects or deactivates it. When a rejection check
  // stops the repair, it still ends the lease the way a finished repair does, so the row is not
  // left ingestion_pending with no way to finish. claim_submission_ingestion_lease does not mark
  // such a row pending, but one that was pending before this run (backfilled, or left by an older
  // run) still is. Best effort: on failure the lease is released in `finally` instead.
  // Edge case: if an earlier crashed run left partial files and this run's cleanup removed them
  // before the rejection, the row completes with no files. It keeps the grading data it already
  // had (that is why it was preserved), the grading view shows no files, and the student's next
  // push replaces it. That is preferred to leaving a graded row pending with no way to finish.
  // For a group split's run, a failure throws instead (see throwForSeedRetry).
  const finishPreservedRepair = async (repairedSubmissionId: number | undefined) => {
    if (
      repairedSubmissionId === undefined ||
      !ingestionLeaseClaimed ||
      ingestionLeaseSubmissionId !== repairedSubmissionId
    ) {
      return;
    }
    const { data: completed, error: completeError } = await adminSupabase.rpc("complete_submission_ingestion_lease", {
      p_submission_id: repairedSubmissionId,
      p_lease_token: ingestionLeaseToken,
      p_activate_if_latest: false
    });
    if (completeError) {
      Sentry.captureException(completeError, scope);
      throwForSeedRetry();
      return;
    }
    if (completed) endIngestionLease();
  };
  // The group split grading (refs/tags/pawtograder-seed/...) this run has claimed, until its outcome is recorded. A
  // terminal failure meanwhile has to end it: see the catch below.
  let openSeedRun: SeedRun | null = null;
  async function recordWorkflowRunError({ name, data, is_private }: { name: string; data: Json; is_private: boolean }) {
    if (!repoData) {
      throw new SecurityError(
        `Repository not found for run_number: ${run_id}, run_attempt: ${run_attempt}, repository: ${repository}, sha: ${sha}`
      );
    }
    if (!name) {
      throw new Error("No name provided to recordWorkflowRunError");
    }
    const insertWorkflowRunError = (submissionId: number | null) =>
      adminSupabase.from("workflow_run_error").insert({
        run_number: Number.parseInt(run_id),
        run_attempt: Number.parseInt(run_attempt),
        class_id: repoData.assignments.class_id!,
        submission_id: submissionId,
        repository_id: repoData.id,
        name: name.length > 500 ? name.slice(0, 500) : name,
        data,
        is_private
      });

    let { error: workflowRunErrorError } = await insertWorkflowRunError(submission_id ?? null);
    if (workflowRunErrorError?.code === "23503" && workflowRunErrorError.details?.includes("submission_id")) {
      // FK violation on submission_id: the submission was deleted after we captured its id (a
      // rejected submission is cleaned up before the error is recorded). The error itself still
      // belongs in the instructors' workflow error list, so re-record it unattached rather than
      // dropping it.
      console.log(`Recording workflow run error without a submission: ${workflowRunErrorError.message}`);
      ({ error: workflowRunErrorError } = await insertWorkflowRunError(null));
    }
    if (workflowRunErrorError) {
      // Ignore duplicate workflow run errors (constraint: workflow_run_error_repo_run_attempt_name_key)
      // This can happen when GitHub retries the workflow run
      if (workflowRunErrorError.code === "23505") {
        console.log(`Workflow run error already exists, ignoring duplicate: ${name}`);
      } else {
        console.error(workflowRunErrorError);
        Sentry.captureException(workflowRunErrorError, scope);
        throw new Error(`Internal error: Failed to insert workflow run error: ${workflowRunErrorError.message}`);
      }
    }
  }
  try {
    if (repoData) {
      //It's a student repo
      const assignment_id = repoData.assignment_id;
      if (!workflow_ref.includes(`.github/workflows/grade.yml`)) {
        throw new Error(`Invalid workflow, got ${workflow_ref}`);
      }
      // Refuses a seed tag that is malformed or names another commit, before anything else looks at the run.
      readSeedTag(decoded);
      // A stale grade.yml can still be running in a student repo whose assignment
      // no longer uses an autograder (the repo keeps its copy until the next
      // handout sync). github-repo-webhook records that push directly, so letting
      // the workflow through would add a SECOND submission for the same commit —
      // and would run grading the instructor explicitly turned off.
      //
      // Gated on the flag alone, deliberately. An earlier revision also required a
      // push-direct submission to already exist, which made this a race: the
      // Actions job can reach this function before the webhook finishes cloning and
      // inserting, and then the stale workflow proceeded anyway. Checking the flag
      // is race-free.
      //
      // This is only safe because has_autograder is now trustworthy: it used to
      // default to FALSE, so assignments with working autograders had it unset and
      // rejecting on the flag broke them (it took out every e2e fixture). The
      // backfill + default flip in 20260805170500 means FALSE now genuinely means
      // "the instructor turned the autograder off".
      if (repoData.assignments.has_autograder === false) {
        // ...unless this run was DISPATCHED while the autograder was still on. The push
        // webhook records a check run and stamps workflow_triggered_at when it dispatches
        // grade.yml, and it creates no direct submission on that path — so if an
        // instructor disables the autograder while an Actions job is already in flight,
        // rejecting it here loses the student's work entirely: nothing else recorded that
        // push. A stamped trigger time is proof the dispatch predates the toggle, so let
        // those runs finish. Leftover-workflow runs on a repo that was never dispatched
        // to have no such row and are still rejected below.
        const { data: dispatched, error: dispatchedError } = await adminSupabase
          .from("repository_check_runs")
          .select("id, status")
          .eq("repository_id", repoData.id)
          .eq("sha", sha)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (dispatchedError) {
          // A transient failure here is indistinguishable from "no dispatch" if only
          // `data` is read, and falling through means the terminal 400 below — losing a
          // pre-toggle push that has no direct submission either. Throw so the run is
          // retried instead of rejected on a guess.
          Sentry.captureException(dispatchedError, scope);
          throw new Error(
            `Could not determine whether the workflow run for ${repository}@${sha} predates the autograder being ` +
              `disabled: ${dispatchedError.message}`
          );
        }
        const dispatchedStatus = (dispatched?.status ?? null) as CheckRunStatus | null;
        const triggeredAt = dispatchedStatus?.workflow_triggered_at;
        // The exception belongs to ONE in-flight run, not to the commit. Keyed on the sha
        // alone it never expired: `workflow_triggered_at` stays stamped forever, so
        // re-running that workflow days after the toggle (same sha and run number, new
        // attempt) was admitted too — and while a student repo still carries a leftover
        // grade.yml, GitHub's "Re-run jobs" button was therefore enough to run grading the
        // instructor had turned off and add another Actions-backed submission.
        //
        // So claim it: the first run to use the exception records its identity, and
        // afterwards only that same run/attempt is honored. Same-run retries (a transient
        // failure inside this function) still pass, since they carry the same identity.
        // Does an Actions-backed submission already exist for this commit?
        //
        // Scoped to THIS run and attempt.
        //
        // A first version asked whether ANY Actions-backed submission existed for the sha, which
        // rejected a genuinely in-flight RERUN: attempt 1 completes while the assignment is enabled,
        // someone starts attempt 2, the instructor disables the autograder before attempt 2 reports,
        // and the earlier attempt's submission then looked like proof that this work was already
        // recorded. It is not — it is proof that a DIFFERENT attempt finished. Discarding a rerun's
        // grading is exactly what the surrounding exception exists to prevent.
        //
        // So this now only rejects a true duplicate: this same run and attempt already recorded a
        // submission. The claim below is what bounds the remaining case (a rerun genuinely started
        // AFTER the disable) to one submission per commit; telling that apart from a pre-disable
        // rerun would need the disable time persisted, which nothing currently records.
        const { data: priorActionsSubmission, error: priorActionsError } = await adminSupabase
          .from("submissions")
          .select("id, run_number, run_attempt, ingestion_pending")
          .eq("repository_id", repoData.id)
          .eq("sha", sha)
          .eq("run_number", Number.parseInt(decoded.run_id))
          .eq("run_attempt", Number.parseInt(decoded.run_attempt))
          .limit(1)
          .maybeSingle();
        if (priorActionsError) {
          Sentry.captureException(priorActionsError, scope);
          throw new Error(
            `Could not determine whether ${repository}@${sha} already has an Actions-backed submission: ` +
              `${priorActionsError.message}`
          );
        }
        // Only reject completed submissions as duplicates; if this exact in-flight run/attempt
        // previously created an inactive pending submission and failed mid-ingestion, allow its
        // retry through the dispatch-identity check below so the lease-recovery path can finish it.
        if (priorActionsSubmission && !priorActionsSubmission.ingestion_pending) {
          scope?.setTag("rejected_reason", "duplicate_run_attempt_after_disable");
          throw new UserVisibleError(
            "This assignment no longer uses an autograder, and this grading run has already been recorded, so it " +
              "was ignored. " +
              "Instructor: this repository still has a leftover .github/workflows/grade.yml; sync it with the " +
              "handout (which no longer has one) to stop these runs.",
            400
          );
        }
        const claim = dispatchedStatus?.autograder_disabled_exception;
        const claimedByThisRun = claim
          ? claim.run_id === decoded.run_id && claim.run_attempt === decoded.run_attempt
          : false;
        if (triggeredAt && claim && !claimedByThisRun) {
          scope?.setTag("rejected_reason", "disable_exception_already_claimed");
          throw new UserVisibleError(
            "This assignment no longer uses an autograder. The grading run that was already in flight when it was " +
              "turned off has already been recorded, so this re-run was ignored. " +
              "Instructor: this repository still has a leftover .github/workflows/grade.yml; sync it with the " +
              "handout (which no longer has one) to stop these runs.",
            400
          );
        }
        if (triggeredAt) {
          scope?.setTag("allowed_in_flight_dispatch", "true");
          console.log(
            `Allowing in-flight workflow run for ${repository}@${sha}: dispatched at ${triggeredAt}, before the ` +
              `autograder was disabled`
          );
          if (!claim && dispatched) {
            // Claiming is read-then-write rather than atomic, so two runs starting at the
            // same instant could both claim. That is the pre-existing behaviour for
            // concurrent runs on one commit and is bounded by the run itself; what matters
            // here is closing the unbounded re-run window.
            //
            // Retried, then FAILED CLOSED. The first version logged and continued, which left
            // workflow_triggered_at present with no claim — so the very re-run window the
            // claim exists to close stayed open for this commit, and the mechanism failed
            // open on its own write.
            //
            // I had reasoned that rejecting was worse because it discards a pre-toggle push
            // with no direct submission behind it. That undervalued the other side: an
            // unclaimed exception admits a LATER re-run, and because the trigger promotes the
            // newest submission, that duplicate becomes the ACTIVE one — silently replacing
            // whatever the instructor was grading. A rejection, by contrast, is visible: the
            // run fails, and since the assignment is now has_autograder=false the student's
            // next push is recorded directly by the webhook.
            const claimStatus = {
              ...dispatchedStatus,
              autograder_disabled_exception: {
                run_id: decoded.run_id,
                run_attempt: decoded.run_attempt,
                claimed_at: new Date().toISOString()
              }
            } as unknown as Json;
            // Two extra attempts, because the common failure here is a statement timeout or a
            // momentarily exhausted pool rather than anything about this row.
            let claimError: { message: string } | null = null;
            for (let attempt = 1; attempt <= 3; attempt++) {
              const { error } = await adminSupabase
                .from("repository_check_runs")
                .update({ status: claimStatus })
                .eq("id", dispatched.id);
              claimError = error;
              if (!error) break;
              scope?.setTag("disable_exception_claim_retry", String(attempt));
              if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
            }
            if (claimError) {
              scope?.setTag("disable_exception_claim_failed", "true");
              Sentry.captureException(claimError, scope);
              throw new Error(
                `Could not record that this run is the in-flight dispatch for ${repository}@${sha} ` +
                  `(${claimError.message}); rejecting it so the run can be retried rather than leaving the ` +
                  `post-disable re-run window open`
              );
            }
          }
        } else if (repoData.assignments.submission_mode === "pr") {
          // A PR-mode assignment is a special case of "no autograder", and it must not fail.
          //
          // The 20260805170500 backfill flips existing repository-backed PR assignments to
          // has_autograder=false, but a migration cannot edit GitHub — so their handout and the
          // student forks made from it still contain grade.yml until an instructor saves the
          // assignment (which now reconciles it). Rejecting those runs with an error would put a
          // red X on every student's PR in the meantime, for a workflow that is not theirs and
          // whose absence changes nothing: their submissions are ingested from the pull request
          // itself, not from Actions.
          //
          // So exit successfully having done nothing. The run is a no-op, not a failure.
          scope?.setTag("skipped_reason", "pr_mode_leftover_workflow");
          console.log(
            `Ignoring leftover grading workflow run for ${repository}@${sha}: assignment ` +
              `${repoData.assignment_id} submits by pull request, so Actions results are not used`
          );
          // Returned in the shape the handout-repo case already uses. That is the one response
          // this function has which the action treats as TERMINAL-but-not-failed, which is
          // exactly what is needed: no submission, no error, no red X.
          return {
            grader_url: "",
            grader_sha: "",
            handout_notice: {
              message:
                "This assignment is submitted by pull request, so its grading workflow does not run. Your " +
                "submission is taken from the pull request itself — there is nothing to do here. Instructor: this " +
                "repository still has a leftover .github/workflows/grade.yml; saving the assignment removes it from " +
                "the handout.",
              assignments: []
            }
          };
        } else {
          scope?.setTag("rejected_reason", "assignment_has_no_autograder");
          throw new UserVisibleError(
            "This assignment does not use an autograder, so this grading workflow run was ignored. " +
              "Your push was recorded as a submission directly — there is nothing else to do. " +
              "Instructor: this repository still has a leftover .github/workflows/grade.yml; sync it with the " +
              "handout (which no longer has one) to stop these runs.",
            // Expected terminal condition, not a server fault: 400 so the action does
            // not retry (UserVisibleError defaults to 500).
            400
          );
        }
      }
      // Helper to fetch active user roles by the actor's username and class ID (works with or without check run)
      const fetchUserRolesForActor = async (
        classId: number | null
      ): Promise<{ userId: string | null; role: Database["public"]["Tables"]["user_roles"]["Row"] | undefined }> => {
        if (classId == null || isPawtograderTriggered) return { userId: null, role: undefined };
        let userId: string | null;
        try {
          userId = await findActorUserId(adminSupabase, decoded, forgejoConfig()?.url);
        } catch (userError) {
          Sentry.captureException(userError, scope);
          throw new UserVisibleError(`Failed to lookup user: ${(userError as { message?: string }).message}`);
        }
        if (!userId) return { userId: null, role: undefined };
        const { data: userRolesData, error: userRolesError } = await adminSupabase
          .from("user_roles")
          .select("*")
          .eq("user_id", userId)
          .eq("class_id", Number(classId))
          .eq("disabled", false)
          .limit(1)
          .maybeSingle();
        if (userRolesError) {
          Sentry.captureException(userRolesError, scope);
          throw new UserVisibleError(`Failed to lookup user role: ${userRolesError.message}`);
        }
        return { userId, role: userRolesData ?? undefined };
      };

      // Fetch check run with retry logic for race conditions
      const fetchCheckRun = async () => {
        const { data: initialCheckRun, error: checkRunError } = await adminSupabase
          .from("repository_check_runs")
          .select("*, classes(time_zone), commit_message")
          .eq("repository_id", repoData.id)
          .eq("sha", sha)
          .order("created_at", { ascending: false }) // Order by most recent first
          .limit(1)
          .maybeSingle();

        if (checkRunError) {
          Sentry.captureException(checkRunError, scope);
          throw new UserVisibleError(`Failed to find check run for ${repoData.id}@${sha}: ${checkRunError.message}`);
        }

        if (!initialCheckRun) {
          scope?.setTag("check_run_db_found", "false");
          throw new Error("CHECK_RUN_NOT_FOUND_YET");
        }

        const classId = initialCheckRun.class_id ?? repoData.assignments.class_id;
        const actorRole = await fetchUserRolesForActor(classId as number);
        return {
          ...initialCheckRun,
          user_roles: actorRole.role,
          actor_user_id: actorRole.userId,
          hasRealCheckRun: true
        };
      };

      const CHECK_RUN_NOT_FOUND_MSG = "CHECK_RUN_NOT_FOUND_YET";
      let rawCheckRun: Awaited<ReturnType<typeof fetchCheckRun>> | null;
      try {
        rawCheckRun = await retryWithExponentialBackoff(fetchCheckRun, 5, 1000);
      } catch (err) {
        if (err instanceof Error && err.message === CHECK_RUN_NOT_FOUND_MSG) {
          rawCheckRun = null;
        } else {
          throw err;
        }
      }

      // Fallback when no push record exists: construct minimal check run data from alternative sources
      let checkRun: NonNullable<Awaited<ReturnType<typeof fetchCheckRun>>>;
      if (rawCheckRun) {
        checkRun = rawCheckRun;
      } else {
        scope?.setTag("submission_without_check_run", "true");
        Sentry.addBreadcrumb({
          message: "Creating submission without check run record",
          level: "warning",
          data: { repository, sha }
        });
        const classId = repoData.assignments.class_id as number;
        const actorRole = await fetchUserRolesForActor(classId);
        const timeZoneFromClass = (repoData.assignments as { classes?: { time_zone?: string } | null })?.classes
          ?.time_zone;
        checkRun = {
          id: null,
          class_id: classId,
          assignment_group_id: repoData.assignment_group_id,
          profile_id: repoData.profile_id,
          check_run_id: null,
          repository_id: repoData.id,
          sha,
          auto_promote_result: null,
          triggered_by: null,
          classes: { time_zone: timeZoneFromClass ?? "America/New_York" },
          user_roles: actorRole.role,
          actor_user_id: actorRole.userId,
          hasRealCheckRun: false
        } as unknown as NonNullable<Awaited<ReturnType<typeof fetchCheckRun>>> & { hasRealCheckRun: boolean };
      }

      const timeZone = checkRun.classes?.time_zone || "America/New_York";
      const hasRealCheckRun = (checkRun as { hasRealCheckRun?: boolean }).hasRealCheckRun ?? true;
      const isRegressionRerun =
        hasRealCheckRun && Boolean(checkRun.is_regression_rerun && checkRun.target_submission_id);
      const rerunTargetSubmissionId = hasRealCheckRun ? (checkRun.target_submission_id ?? null) : null;
      const actorIsStaff = checkRun.user_roles?.role ? STAFF_ROLES.has(checkRun.user_roles.role) : false;
      const staffTriggeredBy = hasRealCheckRun ? (checkRun.triggered_by ?? null) : null;
      // Look up any existing submission for this exact (repository, sha, run_number, run_attempt)
      // BEFORE enrollment/deadline/late-token validation so a retry of an instructor-triggered
      // pending submission retains its persisted `staff_triggered` authorization even after
      // `startCheckRun` has already consumed `repository_check_runs.triggered_by` (without
      // granting staff authorization to subsequent distinct workflow runs for the same SHA).
      let existingSubmission: {
        id: number;
        created_at: string;
        is_active: boolean;
        ingestion_pending: boolean;
        class_id: number;
        profile_id: string | null;
        assignment_group_id: number | null;
        staff_triggered: boolean;
      } | null = null;
      if (!isRegressionRerun) {
        const { data: existingSubRow, error: existingSubError } = await adminSupabase
          .from("submissions")
          .select(
            "id, created_at, is_active, ingestion_pending, class_id, profile_id, assignment_group_id, staff_triggered"
          )
          // The same owner/name can exist on GitHub and on Forgejo; only this provider's repository counts.
          .eq("repository_id", repoData.id)
          .eq("repository", repository)
          .eq("sha", sha)
          .eq("run_number", Number.parseInt(decoded.run_id))
          .eq("run_attempt", Number.parseInt(decoded.run_attempt))
          .maybeSingle();
        if (existingSubError) {
          throwIfIngestionSchemaNotReady(existingSubError);
          Sentry.captureException(existingSubError, scope);
          throw new UserVisibleError(`Failed to look up existing submission: ${existingSubError.message}`, 500);
        }
        existingSubmission = existingSubRow;
      }

      // A retry of the same run attempt keeps the staff bypasses: startCheckRun consumed the check
      // run's triggered_by marker on the first attempt, so the persisted staff_triggered flag
      // carries it.
      const isManualStaffRun =
        actorIsStaff || staffTriggeredBy !== null || Boolean(existingSubmission?.staff_triggered);
      const run = classifyGradingRun({
        isRegressionRerun,
        ref: decoded.ref,
        event_name: decoded.event_name,
        sha,
        isManualStaff: isManualStaffRun
      });
      scope?.setTag("grading_run_kind", run.kind);
      const overriddenSeedTag = run.kind === "regression_rerun" ? readSeedTag(decoded) : null;
      if (overriddenSeedTag) {
        // The commit's check run is marked as a rerun, so this run grades that submission and never claims the split's
        // dispatch. Say so on the split instead of leaving it to time out.
        scope?.setTag("seed_overridden_by_rerun", "true");
        // function-grants: service-role
        const { error: overrideError } = await adminSupabase.rpc("seed_fail_workflow_run", {
          p_seed_job_id: overriddenSeedTag.jobId,
          p_generation: overriddenSeedTag.generation,
          p_repository_id: repoData.id,
          p_sha: sha,
          p_error: `This commit is marked as an autograder rerun of submission ${rerunTargetSubmissionId}, so no submission was created for the copy.`
        });
        if (overrideError) Sentry.captureException(overrideError, scope);
      }

      // Check if this is a NOT-GRADED submission (only when we have a real check run with commit message)
      // Not for a group split: the instructor asked for the grading, whatever the student wrote (as PushDirectSubmission).
      const isNotGradedSubmission =
        (hasRealCheckRun &&
          run.kind !== "seed" &&
          checkRun.commit_message &&
          checkRun.commit_message.toUpperCase().includes("#NOT-GRADED")) ||
        false;

      // A deadline-regrade preview is graded but never auto-activated. It is
      // dispatched on its own tag (refs/tags/pawtograder-preview/<generation>/<sha>)
      // by autograder-trigger-grading-workflow after an instructor reserved the
      // pending candidate, and the run's OIDC token carries that ref. The tag is
      // only a claim: a repository writer could create one. The run is a
      // preview, and exempt from the student checks below, only if the
      // reservation it names is still in flight for this commit. That binds the
      // exemption to this run and to staging, instead of to a marker on the
      // commit's shared check run that any other run of the commit would read.
      if (run.kind === "preview") {
        const claimedCandidate =
          run.generation === null
            ? null
            : await adminSupabase.rpc("regrade_claim_preview_run", {
                p_repository_id: repoData.id,
                p_sha: sha,
                p_generation: run.generation
              });
        if (claimedCandidate?.error) {
          Sentry.captureException(claimedCandidate.error, scope);
          throw new UserVisibleError(`Failed to look up the regrade preview: ${claimedCandidate.error.message}`);
        }
        if (!claimedCandidate?.data) {
          scope?.setTag("skipped_reason", "unreserved_preview_run");
          // 400: terminal, so the action does not retry.
          throw new UserVisibleError(
            "This preview run does not match a regrade preview an instructor started, or that preview has ended. " +
              "Start it again from the regrade review.",
            400
          );
        }
        claimedPreview = { repositoryId: repoData.id, sha, generation: run.generation! };
      }
      const isStagedSubmission = claimedPreview !== null;
      const stagedGeneration = claimedPreview?.generation ?? null;
      // The grading of a group split, which an instructor asked for. seedCompletedSubmissionId: this same run attempt
      // has already finished, and the response that said so was lost.
      let seedRun: SeedRun | null = null;
      let seedCompletedSubmissionId: number | null = null;
      if (run.kind === "seed") {
        seedRun = {
          jobId: run.jobId,
          generation: run.generation,
          runId: Number.parseInt(run_id),
          runAttempt: Number.parseInt(run_attempt)
        };
        scope?.setTag("seed_job_id", seedRun.jobId.toString());
        scope?.setTag("seed_dispatch_generation", seedRun.generation.toString());
        const claim = await claimSeedRun(adminSupabase, seedRun, { repositoryId: repoData.id, sha }, (error) => {
          throwIfIngestionSchemaNotReady(error);
          Sentry.captureException(error, scope);
        });
        seedCompletedSubmissionId = claim.completedSubmissionId;
        if (seedCompletedSubmissionId === null) openSeedRun = seedRun;
      }
      // Must stay before #1537's groups-only check below, which reads it.
      const { isStaffTriggered: isStaffTriggeredSubmission, consumesTrigger } = staffAuthorization({
        kind: run.kind,
        isManualStaff: isManualStaffRun,
        hasTrigger: staffTriggeredBy !== null
      });
      scope?.setTag("is_staged", isStagedSubmission.toString());
      if (stagedGeneration !== null) {
        scope?.setTag("staged_generation", stagedGeneration.toString());
      }

      scope?.setTag("time_zone", timeZone);
      scope?.setTag("is_not_graded", isNotGradedSubmission.toString());
      scope?.setTag("user_role", checkRun.user_roles?.role || "unknown");
      scope?.setTag("is_regression_rerun", isRegressionRerun.toString());
      scope?.setTag("staff_triggered_submission", isStaffTriggeredSubmission.toString());
      scope?.setTag("triggered_by", staffTriggeredBy || "(null)");
      if (rerunTargetSubmissionId) {
        scope?.setTag("rerun_target_submission_id", rerunTargetSubmissionId.toString());
      }

      // Group assignment: once a student is on a team, personal-repo pushes must not create submissions.
      // For a student's run this is checked before the deadline and the automatic late-token spend,
      // so a run it rejects never spends a token (apply_late_token_extension also refuses an
      // individual token to a group member, reason "in_group"); a staff-triggered run is checked
      // where it always was, after the existing-submission lookup.
      const rejectPersonalRepoRunOfTeamMember = async () => {
        if (
          !repoData.profile_id ||
          (repoData.assignment_group_id !== null && repoData.assignment_group_id !== undefined)
        ) {
          return;
        }
        const { data: teamMembership, error: teamMembershipError } = await adminSupabase
          .from("assignment_groups_members")
          .select("assignment_group_id, assignment_groups(name)")
          .eq("assignment_id", assignment_id)
          .eq("profile_id", repoData.profile_id)
          .maybeSingle();
        if (teamMembershipError) {
          Sentry.captureException(teamMembershipError, scope);
          throw new UserVisibleError(`Internal error: ${teamMembershipError.message}`);
        }
        if (teamMembership) {
          const groupName = teamMembership.assignment_groups?.name ?? `group ${teamMembership.assignment_group_id}`;
          throw new UserVisibleError(
            `Your assignment is now being submitted as a group. Please push to your group repository instead of your personal repository. (assignment: ${assignment_id}, group: ${groupName}) If the group repository is not ready yet, wait for it to be provisioned or ask your instructor or TA.`
          );
        }
      };

      // Validate that the submission can be created
      if (!isRegressionRerun && !isStaffTriggeredSubmission) {
        const enrollmentCheck = await hasActiveRepositoryEnrollment(adminSupabase, repoData, scope);
        if (!enrollmentCheck.active) {
          scope?.setTag("skipped_reason", "dropped_student_submission");
          scope?.setTag("enrollment_check_reason", enrollmentCheck.reason);
          console.log(
            `[autograder-create-submission] Rejecting submission for ${repository}@${sha}: no active course enrollment ` +
              `for repository ${repoData.id} (${enrollmentCheck.reason})`
          );
          throw new UserVisibleError(
            "Cannot create submission: your enrollment in this course is no longer active.",
            403
          );
        }
        if (checkRun.actor_user_id && !checkRun.user_roles) {
          scope?.setTag("skipped_reason", "dropped_student_submission");
          scope?.setTag("enrollment_check_reason", "actor_inactive");
          console.log(
            `[autograder-create-submission] Rejecting submission for ${repository}@${sha}: actor has no active ` +
              `enrollment in class ${repoData.class_id}`
          );
          throw new UserVisibleError(
            "Cannot create submission: your enrollment in this course is no longer active.",
            403
          );
        }
        if (checkRun.user_roles?.role === "student") {
          if (repoData.assignment_group_id) {
            const { data: membership, error: membershipError } = await adminSupabase
              .from("assignment_groups_members")
              .select("id")
              .eq("assignment_group_id", repoData.assignment_group_id)
              .eq("profile_id", checkRun.user_roles.private_profile_id)
              .limit(1)
              .maybeSingle();
            if (membershipError) {
              Sentry.captureException(membershipError, scope);
              throw new UserVisibleError(`Failed to verify group membership: ${membershipError.message}`);
            }
            if (!membership) {
              scope?.setTag("skipped_reason", "dropped_student_submission");
              scope?.setTag("enrollment_check_reason", "actor_not_in_group");
              console.log(
                `[autograder-create-submission] Rejecting submission for ${repository}@${sha}: student actor ` +
                  `is not a member of group ${repoData.assignment_group_id}`
              );
              throw new UserVisibleError(
                "Cannot create submission: you are no longer a member of this assignment group.",
                403
              );
            }
          } else if (repoData.profile_id && checkRun.user_roles.private_profile_id !== repoData.profile_id) {
            scope?.setTag("skipped_reason", "dropped_student_submission");
            scope?.setTag("enrollment_check_reason", "actor_not_repo_owner");
            console.log(
              `[autograder-create-submission] Rejecting submission for ${repository}@${sha}: student actor ` +
                `does not own repository ${repoData.id}`
            );
            throw new UserVisibleError("Cannot create submission: you do not have access to this repository.", 403);
          }
        }
        // Groups-only assignments reject submissions from individual student repositories
        // before due-date / late-token checks so ungrouped students cannot submit via a stray
        // individual repo or burn late tokens on a push that cannot be graded (#1195).
        // Staff-triggered runs skip this whole block (the enclosing `!isStaffTriggeredSubmission`
        // guard). A repository owned by course staff is exempt too, whoever ran the workflow: an
        // Instructor Test Assignment `#submit` push dispatched as pawtograder[bot] has no staff
        // actor, but it is still the instructor's own test repository.
        if (
          await isGroupsOnlyRepositoryRunRejected(
            {
              groupConfig: repoData.assignments.group_config,
              repository: repoData,
              isStaffTriggered: isStaffTriggeredSubmission
            },
            async (classId, profileId) => {
              try {
                return await isActiveStaffProfileInClass(adminSupabase, classId, profileId);
              } catch (ownerStaffRoleError) {
                Sentry.captureException(ownerStaffRoleError, scope);
                throw new UserVisibleError(
                  `Failed to look up the repository owner's role: ${(ownerStaffRoleError as { message?: string })?.message}`
                );
              }
            }
          )
        ) {
          scope?.setTag("skipped_reason", "groups_only_individual_repo");
          if (repoData.profile_id) {
            const { data: teamMembership, error: teamMembershipError } = await adminSupabase
              .from("assignment_groups_members")
              .select("assignment_group_id, assignment_groups(name)")
              .eq("assignment_id", assignment_id)
              .eq("profile_id", repoData.profile_id)
              .maybeSingle();
            if (teamMembershipError) {
              Sentry.captureException(teamMembershipError, scope);
              throw new UserVisibleError(`Internal error: ${teamMembershipError.message}`);
            }
            if (teamMembership) {
              const groupName = teamMembership.assignment_groups?.name ?? `group ${teamMembership.assignment_group_id}`;
              throw new UserVisibleError(
                `Your assignment is now being submitted as a group. Please push to your group repository instead of your personal repository. (assignment: ${assignment_id}, group: ${groupName}) If the group repository is not ready yet, wait for it to be provisioned or ask your instructor or TA.`,
                403
              );
            }
          }
          console.log(
            `[autograder-create-submission] Rejecting submission for ${repository}@${sha}: assignment ` +
              `${assignment_id} has group_config='groups', but repository ${repoData.id} is an individual repo`
          );
          throw new UserVisibleError(GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE, 403);
        }
        await rejectPersonalRepoRunOfTeamMember();
        // Check if it's too late to submit using the lab-aware due date calculation
        console.log(`Timezone: ${timeZone}`);
        console.log(`Assignment ID: ${repoData.assignment_id}`);
        console.log(`Profile ID: ${repoData.profile_id}`);
        console.log(`Assignment Group ID: ${repoData.assignment_group_id}`);

        let profileId = repoData.profile_id;
        if (!profileId) {
          // Use the first profile ID for a user in the assignment group
          const { data: assignmentGroupmembers, error: assignmentGroupmembersError } = await adminSupabase
            .from("assignment_groups_members")
            .select("profile_id")
            .eq("assignment_group_id", repoData.assignment_group_id!)
            .limit(1)
            .maybeSingle();
          if (assignmentGroupmembersError) {
            throw new UserVisibleError(
              `Failed to find assignment group members: ${assignmentGroupmembersError.message}`
            );
          }
          if (assignmentGroupmembers) {
            profileId = assignmentGroupmembers.profile_id;
          }
        }
        // A submitter who finalized early keeps the submission they finalized: a graded run that
        // reaches here afterwards is refused even when its push was made before they finalized
        // (a delayed delivery is on time, yet must not displace the finalized submission), as
        // push-direct refuses. Checked before the deadline so it is reported as finalized, not
        // late. NOT-GRADED practice runs are still recorded, and never become active.
        // _active_early_finalization_at is the database's definition: the latest exception
        // finalize_submission_early flagged, unless staff reopened it with a later positive
        // exception (a student's own late token never reopens); a group is finalized only by a
        // group-scoped exception.
        // create_submission_with_ingestion_lease checks again under the submitter's counter lock.
        if (!isNotGradedSubmission) {
          if (!repoData.assignment_group_id && !repoData.profile_id) {
            throw new UserVisibleError("No assignment group or profile ID found for submission.");
          }
          const { data: activeFinalizedAt, error: activeFinalizationError } = await adminSupabase.rpc(
            "_active_early_finalization_at",
            {
              p_assignment_id: repoData.assignment_id,
              // Exactly one is set; the SQL parameters are nullable but the generated types mark them required.
              p_profile_id: (repoData.assignment_group_id ? null : repoData.profile_id) as string,
              p_assignment_group_id: (repoData.assignment_group_id ?? null) as number
            }
          );
          if (activeFinalizationError) {
            Sentry.captureException(activeFinalizationError, scope);
            throw new UserVisibleError(
              `Internal error: Failed to check early finalization status: ${activeFinalizationError.message}`
            );
          }
          if (activeFinalizedAt != null) {
            scope?.setTag("skipped_reason", "finalized_early");
            throw new UserVisibleError(FINALIZED_EARLY_SUBMISSION_ERROR_MESSAGE, 400);
          }
        }

        // Use the database function to calculate the final due date (includes lab scheduling + extensions).
        // For a group it is the latest of the members' deadlines; the profile only stands in when no
        // member is active. With no profile at all, pass null (as PushDirectSubmission does): a
        // non-UUID string makes Postgres reject the call.
        const { data: finalDueDateResult, error: dueDateError } = await adminSupabase.rpc("calculate_final_due_date", {
          assignment_id_param: repoData.assignment_id,
          student_profile_id_param: (profileId || null) as string,
          assignment_group_id_param: repoData.assignment_group_id || undefined
        });

        if (dueDateError) {
          throw new UserVisibleError(`Failed to calculate due date: ${dueDateError.message}`);
        }

        const finalDueDate = new TZDate(finalDueDateResult);
        //Convert to course time zone for display purposes
        const finalDueDateInCourseTimeZone = new TZDate(finalDueDateResult, timeZone);
        console.log(`Final due date in course time zone: ${finalDueDateInCourseTimeZone.toLocaleString()}`);
        // Use push timestamp (when webhook received the push) for late detection when available;
        // when retrying an existing submission for this exact attempt without a check run (whether
        // pending recovery or a completed retry within the idempotency window), preserve that
        // submission's original persisted creation time instead of penalizing it with now().
        const pushTime =
          hasRealCheckRun && checkRun.created_at
            ? new TZDate(checkRun.created_at, timeZone)
            : existingSubmission?.created_at
              ? new TZDate(existingSubmission.created_at, timeZone)
              : TZDate.tz(timeZone);

        if (isAfter(pushTime, finalDueDate)) {
          // Check if this is a NOT-GRADED submission and if the assignment allows it
          if (isNotGradedSubmission && repoData.assignments.allow_not_graded_submissions) {
            // Allow NOT-GRADED submissions after deadline
          } else if (isNotGradedSubmission && !repoData.assignments.allow_not_graded_submissions) {
            throw new UserVisibleError(
              "This assignment does not allow NOT-GRADED submissions. Please contact your instructor if you need an extension.",
              400
            );
          } else {
            //Fail the check run
            // (An early finalization in force was refused above, before the deadline check.)
            const errorMessage = `You cannot submit after the due date. Your due date: ${finalDueDateInCourseTimeZone.toLocaleString()}, push time: ${pushTime.toLocaleString()}`;

            // Auto-apply a late token if the assignment allows it
            if (
              !repoData.assignments.require_tokens_before_due_date &&
              (repoData.assignments.max_late_tokens ?? 0) > 0
            ) {
              const minutesLate = Math.ceil((pushTime.getTime() - finalDueDate.getTime()) / 60000);
              const hoursLate = Math.max(1, Math.ceil(minutesLate / 60));
              const tokensNeeded = Math.ceil(hoursLate / 24);
              const hoursToGrant = tokensNeeded * 24;

              // Atomically check token balance and insert extension in one DB transaction.
              const { data: result, error: rpcError } = await adminSupabase.rpc("apply_late_token_extension", {
                p_assignment_id: repoData.assignment_id,
                p_student_id: repoData.assignment_group_id ? null : profileId,
                p_assignment_group_id: repoData.assignment_group_id ?? null,
                p_class_id: repoData.assignments.class_id!,
                p_creator_id: profileId!,
                p_hours_late: hoursToGrant,
                p_tokens_needed: tokensNeeded
              });

              if (rpcError) {
                Sentry.captureException(rpcError, scope);
                throw new UserVisibleError(`Failed to auto-apply late token: ${rpcError.message}`);
              }

              const lateTokenResult = result as {
                success?: boolean;
                reason?: string;
                tokens_needed?: number;
                tokens_remaining?: number;
              } | null;
              if (!lateTokenResult?.success) {
                // Finalized after the check above: apply_late_token_extension checks under the lock.
                if (lateTokenResult?.reason === "finalized_early") {
                  throw new UserVisibleError(FINALIZED_EARLY_SUBMISSION_ERROR_MESSAGE, 400);
                }
                // Joined a group after the check above: no individual token, and the run is refused
                // as rejectPersonalRepoRunOfTeamMember refuses it.
                if (lateTokenResult?.reason === "in_group") {
                  await rejectPersonalRepoRunOfTeamMember();
                }
                // A course with no allotment makes every assignment-level allowance moot; saying
                // "only 0 remaining" reads as though the student spent tokens they never had.
                if ((repoData.assignments.classes?.late_tokens_per_student ?? 0) <= 0) {
                  throw new UserVisibleError(
                    `${errorMessage}. This course does not give late tokens, so none could be applied. Contact your instructor if you need an extension.`,
                    400
                  );
                }
                throw new UserVisibleError(
                  `You don't have enough late tokens to submit. You need ${lateTokenResult?.tokens_needed} token(s) but only have ${lateTokenResult?.tokens_remaining} remaining.`,
                  400
                );
              }
              // Fall through — submission will proceed normally
            } else {
              throw new UserVisibleError(errorMessage, 400);
            }
          }
        }
        // Check the max submissions per-time
        if (
          repoData.assignments.autograder?.max_submissions_period_secs &&
          repoData.assignments.autograder?.max_submissions_count
        ) {
          const ownershipFilter = repoData.assignment_group_id
            ? `assignment_group_id.eq.${repoData.assignment_group_id}`
            : `profile_id.eq.${repoData.profile_id}`;
          // Keep this projection minimal: only the fields needed for rate-limiting and
          // excluding retries of this exact workflow attempt (either still pending or within
          // the 3-minute idempotent reuse window after a transient grader-download failure).
          const currentRunNumber = Number.parseInt(decoded.run_id);
          const currentRunAttempt = Number.parseInt(decoded.run_attempt);
          const { data: submissions, error: submissionsError } = await adminSupabase
            .from("submissions")
            .select(
              "created_at, repository_id, sha, run_number, run_attempt, ingestion_pending, grader_results!grader_results_submission_id_fkey(score)"
            )
            .or(ownershipFilter)
            .eq("assignment_id", repoData.assignment_id)
            // An instructor's staged regrade preview is not a student attempt.
            .eq("is_staged", false)
            .gte(
              "created_at",
              addSeconds(new Date(), 0 - repoData.assignments.autograder.max_submissions_period_secs).toISOString()
            )
            .order("created_at", { ascending: false });
          if (submissionsError || !submissions) {
            throw new UserVisibleError(
              `Internal error: Failed to find submissions for rate limiting: ${submissionsError.message}`
            );
          }
          const threeMinutesAgoMs = Date.now() - 3 * 60 * 1000;
          const submissionsInPeriod = submissions.filter((s) => {
            const isSameWorkflowAttempt =
              s.repository_id === repoData.id &&
              s.sha === sha &&
              s.run_number === currentRunNumber &&
              s.run_attempt === currentRunAttempt;
            if (
              isSameWorkflowAttempt &&
              (s.ingestion_pending || new Date(s.created_at).getTime() >= threeMinutesAgoMs)
            ) {
              return false;
            }
            return !s.grader_results || (s.grader_results && s.grader_results.score > 0);
          });
          if (submissionsInPeriod.length >= repoData.assignments.autograder.max_submissions_count) {
            //Calculate when the next submission is allowed
            const numSubmissionsOverLimit =
              1 + submissionsInPeriod.length - repoData.assignments.autograder.max_submissions_count;
            const oldestSubmission = submissionsInPeriod[submissionsInPeriod.length - numSubmissionsOverLimit];
            const nextAllowedSubmission = addSeconds(
              new TZDate(oldestSubmission.created_at, timeZone),
              repoData.assignments.autograder.max_submissions_period_secs
            );

            throw new UserVisibleError(
              `Submission limit reached (max ${repoData.assignments.autograder.max_submissions_count} submissions per ${formatSeconds(repoData.assignments.autograder.max_submissions_period_secs)}). Please wait until ${format(nextAllowedSubmission, "MM/dd/yyyy HH:mm")} to submit again.`,
              400
            );
          }
        }
      }

      let reusedCompletedSubmission = false;
      if (!isRegressionRerun) {
        // Students' runs were checked before the deadline and the late-token spend.
        // A group split's claim has checked its members, and completing it checks them again.
        if (isStaffTriggeredSubmission && !seedRun) {
          await rejectPersonalRepoRunOfTeamMember();
        }
        if (seedCompletedSubmissionId !== null) {
          reusedCompletedSubmission = true;
        } else if (existingSubmission) {
          // Completed submissions can only be reused idempotently within 3 minutes; crashed pending
          // submissions remain recoverable once their ingestion lease expires.
          const createdAt = new Date(existingSubmission.created_at);
          const threeMinutesAgo = new Date(Date.now() - 3 * 60 * 1000);

          if (!existingSubmission.ingestion_pending && createdAt < threeMinutesAgo) {
            scope?.setTag("db_error", "duplicate_submission_too_old");
            throw new UserVisibleError(
              `A submission with the same run number and attempt already exists and was created more than 3 minutes ago. Cannot recreate this submission. Re-trigger the action to make a new submission.`,
              409
            );
          }

          // A run attempt that already failed required-files validation stays rejected: retrying
          // it must neither re-ingest nor hand the action a grader for it.
          await assertNotMissingFilesRejection(existingSubmission.id);

          // Atomically check completion or claim the ingestion lease, so a completed submission
          // is never wiped or marked pending again by a duplicate workflow request.
          const { data: reuseLeaseStatus, error: reuseLeaseError } = await adminSupabase.rpc(
            "claim_submission_ingestion_lease",
            {
              p_submission_id: existingSubmission.id,
              p_lease_token: ingestionLeaseToken,
              p_stale_after_seconds: INGESTION_LEASE_STALE_SECONDS
            }
          );
          if (reuseLeaseError) {
            throwIfIngestionSchemaNotReady(reuseLeaseError);
            console.error("Failed to claim ingestion lease for reused submission:", reuseLeaseError);
            Sentry.captureException(reuseLeaseError, scope);
            throw new UserVisibleError(
              `Failed to prepare submission for re-ingestion: ${reuseLeaseError.message}`,
              500
            );
          }
          // already_complete: a concurrent request of this attempt finished the split's submission after our claim. The
          // retry's claim returns it.
          if (reuseLeaseStatus === "in_progress" || (seedRun && reuseLeaseStatus === "already_complete")) {
            // Lease contention is a retryable concurrent delivery; return 409 without recording a
            // persistent workflow_run_error (which would have submission_id=NULL and survive even
            // after the winning worker succeeds).
            skipWorkflowRunError = true;
            throw new UserVisibleError(
              "This submission is currently being ingested by another attempt. Please retry shortly.",
              409
            );
          }
          if (reuseLeaseStatus === "missing") {
            throw new UserVisibleError("Existing submission no longer exists. Please retry.", 404);
          }

          if (reuseLeaseStatus === "already_complete") {
            if (createdAt < threeMinutesAgo) {
              scope?.setTag("db_error", "duplicate_submission_too_old");
              throw new UserVisibleError(
                `A submission with the same run number and attempt already exists and was created more than 3 minutes ago. Cannot recreate this submission. Re-trigger the action to make a new submission.`,
                409
              );
            }
            console.log(`Reusing already-completed submission ${existingSubmission.id} idempotently`);
            scope?.addBreadcrumb({
              category: "duplicate_submission",
              level: "info",
              message: `Reusing already-completed submission ${existingSubmission.id} idempotently`,
              data: { submission_id: existingSubmission.id }
            });
            reusedCompletedSubmission = true;
            submission_id = existingSubmission.id;
          } else {
            // Only incomplete/crashed pending attempts (or legacy pre-migration fileless rows) reach
            // cleanup; completed snapshots with files are preserved above.
            console.log(`Reusing incomplete submission ${existingSubmission.id}, cleaning up partial data`);
            scope?.addBreadcrumb({
              category: "duplicate_submission",
              level: "info",
              message: `Reusing incomplete submission ${existingSubmission.id}, cleaning up partial data`,
              data: { submission_id: existingSubmission.id }
            });

            beginIngestionLease(existingSubmission.id);
            submission_id = existingSubmission.id;

            // Inspect existing grading data while holding the lease, before changing any rows.
            // claim_submission_ingestion_lease also claims a fileless submission that is not
            // pending (written before PR rows were marked pending, or a failed clone), and such a
            // row may already carry autograder results, artifacts, review assignments or hand
            // grading, or be active. Then repair its files only: never wipe its grading data,
            // never delete it, and never change which submission is active.
            {
              const [
                existingGraderRes,
                existingArtifactRes,
                existingReviewAssignmentRes,
                existingSubmissionReviewsRes
              ] = await Promise.all([
                adminSupabase
                  .from("grader_results")
                  .select("id, ret_code")
                  .eq("submission_id", existingSubmission.id)
                  .limit(50),
                adminSupabase
                  .from("submission_artifacts")
                  .select("id")
                  .eq("submission_id", existingSubmission.id)
                  .limit(1)
                  .maybeSingle(),
                adminSupabase
                  .from("review_assignments")
                  .select("id")
                  .eq("submission_id", existingSubmission.id)
                  .limit(1)
                  .maybeSingle(),
                adminSupabase
                  .from("submission_reviews")
                  .select(
                    "id, completed_at, completed_by, checked_at, checked_by, released, grader, meta_grader, tweak, tweak_note, total_score, total_autograde_score, per_student_tweaks, per_student_tweak_notes, individual_scores, per_student_grading_totals, per_student_grading_shared_base, rubric_part_student_assignments"
                  )
                  .eq("submission_id", existingSubmission.id)
                  .limit(50)
              ]);
              if (existingGraderRes.error) {
                Sentry.captureException(existingGraderRes.error, scope);
                throw new UserVisibleError(
                  `Failed to verify existing submission status: ${existingGraderRes.error.message}`,
                  500
                );
              }
              if (existingArtifactRes.error) {
                Sentry.captureException(existingArtifactRes.error, scope);
                throw new UserVisibleError(
                  `Failed to verify existing submission artifacts: ${existingArtifactRes.error.message}`,
                  500
                );
              }
              if (existingReviewAssignmentRes.error) {
                Sentry.captureException(existingReviewAssignmentRes.error, scope);
                throw new UserVisibleError(
                  `Failed to verify existing submission review assignments: ${existingReviewAssignmentRes.error.message}`,
                  500
                );
              }
              if (existingSubmissionReviewsRes.error) {
                Sentry.captureException(existingSubmissionReviewsRes.error, scope);
                throw new UserVisibleError(
                  `Failed to verify existing submission reviews: ${existingSubmissionReviewsRes.error.message}`,
                  500
                );
              }
              const existingGraderRows = existingGraderRes.data ?? [];
              const hasNonEmptyJson = (val: unknown): boolean => {
                if (val === null || val === undefined) return false;
                if (typeof val === "object") {
                  return Array.isArray(val) ? val.length > 0 : Object.keys(val as Record<string, unknown>).length > 0;
                }
                if (typeof val === "string") return val.trim().length > 0;
                return true;
              };
              const hasHandGradingData = (existingSubmissionReviewsRes.data ?? []).some(
                (sr) =>
                  sr.completed_at !== null ||
                  sr.completed_by !== null ||
                  sr.checked_at !== null ||
                  sr.checked_by !== null ||
                  sr.released === true ||
                  sr.grader !== null ||
                  sr.meta_grader !== null ||
                  (sr.tweak ?? 0) !== 0 ||
                  (typeof sr.tweak_note === "string" && sr.tweak_note.trim().length > 0) ||
                  (sr.total_score ?? 0) !== 0 ||
                  (sr.total_autograde_score ?? 0) !== 0 ||
                  sr.per_student_grading_shared_base !== null ||
                  hasNonEmptyJson(sr.per_student_tweaks) ||
                  hasNonEmptyJson(sr.per_student_tweak_notes) ||
                  hasNonEmptyJson(sr.individual_scores) ||
                  hasNonEmptyJson(sr.per_student_grading_totals) ||
                  hasNonEmptyJson(sr.rubric_part_student_assignments)
              );
              if (
                existingGraderRows.length > 0 ||
                existingArtifactRes.data !== null ||
                existingReviewAssignmentRes.data !== null ||
                hasHandGradingData ||
                existingSubmission.is_active === true
              ) {
                preserveExistingGradingData = true;
                scope?.setTag("historical_file_repair", "true");
              }
            }

            const { data: existingFiles, error: existingFilesError } = await adminSupabase
              .from("submission_files")
              .select("storage_key")
              .eq("submission_id", existingSubmission.id)
              .eq("is_binary", true);
            if (existingFilesError) {
              console.error("Failed to fetch existing binary files for storage cleanup:", existingFilesError);
              scope?.setTag("db_error", "existing_files_select_failed");
              scope?.setContext("existing_files_select_failed", {
                submission_id: existingSubmission.id,
                error: existingFilesError.message
              });
              Sentry.captureException(existingFilesError, scope);
              throw new UserVisibleError(`Failed to prepare cleanup of previous submission files. Please retry.`, 500);
            }

            const storageKeysSet = new Set<string>(
              (existingFiles ?? [])
                .map((f: { storage_key: string | null }) => f.storage_key)
                .filter((k: string | null): k is string => k !== null)
            );

            // Walk the submission-scoped Storage prefix BEFORE mutating PostgreSQL so retries
            // following a prior failed storage removal discover and clean up any remaining binary
            // objects left by the crashed incomplete attempt.
            const storageProfileKey = existingSubmission.profile_id || existingSubmission.assignment_group_id;
            if (storageProfileKey) {
              const rootPrefix = `classes/${existingSubmission.class_id}/profiles/${storageProfileKey}/submissions/${existingSubmission.id}/files`;
              const pendingDirs: string[] = [rootPrefix];
              try {
                while (pendingDirs.length > 0) {
                  const dir = pendingDirs.pop()!;
                  let offset = 0;
                  const pageSize = 1000;
                  while (true) {
                    const { data: listed, error: listErr } = await adminSupabase.storage
                      .from("submission-files")
                      .list(dir, { limit: pageSize, offset });
                    if (listErr) {
                      throw listErr;
                    }
                    if (!listed || listed.length === 0) {
                      break;
                    }
                    for (const item of listed) {
                      const fullPath = `${dir}/${item.name}`;
                      if (item.id === null) {
                        pendingDirs.push(fullPath);
                      } else {
                        storageKeysSet.add(fullPath);
                      }
                    }
                    if (listed.length < pageSize) {
                      break;
                    }
                    offset += listed.length;
                  }
                }
              } catch (listPrefixErr) {
                console.error("Failed to list submission-scoped binary files for storage cleanup:", listPrefixErr);
                scope?.setTag("storage_cleanup_error", "list_failed");
                scope?.setContext("storage_list_failed", {
                  submission_id: existingSubmission.id,
                  prefix: rootPrefix,
                  error: listPrefixErr instanceof Error ? listPrefixErr.message : String(listPrefixErr)
                });
                Sentry.captureException(
                  listPrefixErr instanceof Error ? listPrefixErr : new Error(String(listPrefixErr)),
                  scope
                );
                throw new UserVisibleError(
                  `Failed to list previous submission files in storage for cleanup. Please retry.`,
                  500
                );
              }
            }

            // Delete the partial submission_files (and, only when there is no grading data, the
            // stale workflow_run_error rows) under the lease token, so a stalled worker whose
            // lease was reclaimed can never erase a replacement's files. The SQL rechecks the
            // grading data under lock.
            const { data: deletedFilesWithLease, error: deleteSubmissionFilesError } = await adminSupabase.rpc(
              "delete_submission_files_with_lease",
              {
                p_submission_id: existingSubmission.id,
                p_lease_token: ingestionLeaseToken,
                p_clear_workflow_run_errors: !preserveExistingGradingData
              }
            );
            if (deleteSubmissionFilesError) {
              console.error(deleteSubmissionFilesError);
              Sentry.captureException(deleteSubmissionFilesError, scope);
              throw new UserVisibleError(`Failed to delete submission files: ${deleteSubmissionFilesError.message}`);
            }
            if (!deletedFilesWithLease) {
              skipWorkflowRunError = true;
              throw new UserVisibleError(
                "This submission is currently being ingested by another attempt. Please retry shortly.",
                409
              );
            }
            const storageKeys = Array.from(storageKeysSet);
            if (storageKeys.length > 0) {
              try {
                const batchSize = 1000;
                for (let i = 0; i < storageKeys.length; i += batchSize) {
                  const { data: stillOwned, error: renewErr } = await adminSupabase.rpc(
                    "renew_submission_ingestion_lease",
                    {
                      p_submission_id: existingSubmission.id,
                      p_lease_token: ingestionLeaseToken
                    }
                  );
                  if (renewErr || !stillOwned) {
                    skipWorkflowRunError = true;
                    throw new UserVisibleError(
                      "This submission is currently being ingested by another attempt. Please retry shortly.",
                      409
                    );
                  }
                  const batch = storageKeys.slice(i, i + batchSize);
                  const { error: storageRemoveError } = await adminSupabase.storage
                    .from("submission-files")
                    .remove(batch);
                  if (storageRemoveError) {
                    throw storageRemoveError;
                  }
                }
              } catch (storageErr) {
                if (storageErr instanceof UserVisibleError) {
                  throw storageErr;
                }
                console.error("Failed to remove binary files from storage:", storageErr);
                scope?.setTag("storage_cleanup_error", "remove_failed");
                scope?.setContext("storage_remove_failed", {
                  submission_id: existingSubmission.id,
                  storage_keys: storageKeys,
                  error: storageErr instanceof Error ? storageErr.message : String(storageErr)
                });
                Sentry.captureException(
                  storageErr instanceof Error ? storageErr : new Error(String(storageErr)),
                  scope
                );
                throw new UserVisibleError(
                  `Failed to clean up previous submission files from storage. Please retry.`,
                  500
                );
              }
            }
          }
        }

        // Create or reuse submission
        if (seedCompletedSubmissionId !== null) {
          submission_id = seedCompletedSubmissionId;
        } else if (existingSubmission) {
          // Reuse the existing submission ID
          submission_id = existingSubmission.id;
        } else {
          // Refuse before inserting when the autograder cannot grade this run (#1288): no
          // pawtograder config, no submissionFiles patterns, or no grader repository. These used
          // to be checked only after the insert and the clone, which left a submission row behind
          // for every push to an assignment released before its autograder was set up. The same
          // checks still run after the insert, in case the configuration changes meanwhile. The
          // E2E_MOCK_GITHUB fast path never reads the config, and E2E runs return before the
          // grader download, so they skip the config and the grader-repository check respectively.
          const setupCheck = await guardAutograderSetupBeforeInsert({
            row: repoData.assignments.autograder,
            isE2ERun,
            e2eMockGithub: Deno.env.get("E2E_MOCK_GITHUB") === "true",
            isRegressionRerun,
            isStagedSubmission,
            checkRunId: checkRun?.id,
            // A group split's run leaves the marker for the staff run it was set for, as startCheckRun does below.
            staffTriggeredBy: consumesTrigger ? staffTriggeredBy : null,
            refreshRow: async () => {
              const { data, error } = await adminSupabase
                .from("autograder")
                .select("id, grader_repo, grader_commit_sha, config")
                .eq("id", assignment_id)
                .maybeSingle();
              return { row: data, error };
            },
            onRejected: () => scope?.setTag("skipped_reason", "autograder_not_configured"),
            consumeTrigger: async (id, triggeredBy) => {
              try {
                await consumeStaffTrigger(adminSupabase, id, triggeredBy);
              } catch (error) {
                scope?.setTag("staff_trigger_consume_failed", "true");
                Sentry.captureException(error, scope);
                throw error;
              }
            }
          });
          if (!setupCheck.ok) {
            throw new UserVisibleError(setupCheck.message, setupCheck.status);
          }
          // Atomically insert the new pending submission (with is_active=false until all
          // ingestion and rejection checks succeed) and create its initial ingestion lease in one
          // DB transaction so rejected or crashed attempts never displace the prior active
          // submission or disturb completed/released grades.
          const { error, data: createdSubmissionId } = await adminSupabase.rpc(
            "create_submission_with_ingestion_lease",
            {
              p_assignment_id: repoData.assignment_id,
              p_class_id: repoData.assignments.class_id!,
              p_repository: repository,
              p_repository_id: repoData.id,
              p_sha: sha,
              p_run_number: Number.parseInt(decoded.run_id),
              p_run_attempt: Number.parseInt(decoded.run_attempt),
              p_lease_token: ingestionLeaseToken,
              p_profile_id: repoData?.profile_id ?? undefined,
              p_assignment_group_id: repoData?.assignment_group_id ?? undefined,
              p_repository_check_run_id: checkRun?.id ?? undefined,
              p_is_not_graded: isNotGradedSubmission,
              p_staff_triggered: isStaffTriggeredSubmission,
              p_is_staged: isStagedSubmission,
              p_staged_generation: stagedGeneration ?? undefined,
              p_seed_job_id: seedRun?.jobId
            }
          );

          if (error || !createdSubmissionId) {
            if (error?.code === "23505") {
              // Concurrent delivery of the same workflow attempt won the INSERT race. Resolve
              // the existing submission and either reuse it idempotently (if already completed)
              // or return 409 lease contention without recording a spurious workflow_run_error.
              const { data: racedExisting, error: racedLookupError } = await adminSupabase
                .from("submissions")
                .select("id, created_at, ingestion_pending, is_not_graded")
                // The same owner/name can exist on GitHub and on Forgejo; only this provider's repository counts.
                .eq("repository_id", repoData.id)
                .eq("repository", repository)
                .eq("sha", sha)
                .eq("run_number", Number.parseInt(decoded.run_id))
                .eq("run_attempt", Number.parseInt(decoded.run_attempt))
                .maybeSingle();

              if (!racedLookupError && racedExisting) {
                if (!racedExisting.ingestion_pending && !isRegressionRerun && !seedRun) {
                  await assertNotMissingFilesRejection(racedExisting.id);
                  submission_id = racedExisting.id;
                  reusedCompletedSubmission = true;
                  scope?.setTag("submission_create_race", "reused_completed");
                } else {
                  skipWorkflowRunError = true;
                  scope?.setTag("submission_create_race", "in_progress_contention");
                  throw new UserVisibleError(
                    "This submission is currently being ingested by another attempt. Please retry shortly.",
                    409
                  );
                }
              } else {
                skipWorkflowRunError = true;
                scope?.setTag("submission_create_race", "unresolved_conflict");
                throw new UserVisibleError(
                  "This submission is currently being ingested by another attempt. Please retry shortly.",
                  409
                );
              }
            } else if (error?.details === "finalized_early") {
              // create_submission_with_ingestion_lease refused under the counter lock: the submitter
              // finalized early after the check above.
              scope?.setTag("skipped_reason", "finalized_early");
              throw new UserVisibleError(FINALIZED_EARLY_SUBMISSION_ERROR_MESSAGE, 400);
            } else if (seedRun && error?.details === "seed_job_mismatch") {
              // Another request of this same attempt may have finished since the claim. Asking again tells: it returns
              // that request's submission, or throws a 400 when the run was really replaced or has failed.
              const again = await claimSeedRun(adminSupabase, seedRun, { repositoryId: repoData.id, sha }, (dbError) =>
                Sentry.captureException(dbError, scope)
              );
              if (again.completedSubmissionId === null) {
                skipWorkflowRunError = true;
                scope?.setTag("submission_create_race", "seed_in_progress");
                throw new UserVisibleError(
                  "This submission is currently being ingested by another attempt. Please retry shortly.",
                  409
                );
              }
              // The dispatch is completed, so this request has nothing left to end.
              openSeedRun = null;
              submission_id = again.completedSubmissionId;
              reusedCompletedSubmission = true;
              scope?.setTag("submission_create_race", "seed_reused_completed");
            } else {
              throwIfIngestionSchemaNotReady(error);
              scope?.setTag("db_error", "submission_creation_failed");
              if (error) {
                scope?.setTag("db_error_message", error.message);
                Sentry.captureException(error, scope);
                console.error(error);
              }
              throw new UserVisibleError(
                `Failed to create submission for repository ${repository}: ${error?.message ?? "no submission row returned"}`
              );
            }
          } else {
            submission_id = createdSubmissionId;
            createdSubmissionIdThisRun = createdSubmissionId;
            beginIngestionLease(createdSubmissionId);
          }
        }
      }

      if (submission_id) {
        scope?.setTag("submission_id", submission_id.toString());
      }

      console.log(`Created submission ${submission_id} for repository ${repository}`);
      if (checkRun?.id && !isE2ERun && !isRegressionRerun) {
        // Consume `triggered_by` once a submission has been created from this
        // manual trigger. Without this, a future workflow run for the same
        // (repo, sha) — e.g. a student force-pushing the sha back after the
        // instructor triggered it — would inherit the deadline bypass via
        // `staffTriggeredBy !== null`. An instructor re-trigger re-sets
        // `triggered_by` via the manual trigger function, so retry still works.
        try {
          // A preview or a group split did not set triggered_by, so it must not consume one that
          // an ordinary staff trigger of the same commit set for its own run.
          await startCheckRun(adminSupabase, checkRun.id, consumesTrigger);
        } catch (error) {
          scope?.setTag("check_run_start_failed", "true");
          Sentry.captureException(error, scope);
          throw error;
        }
      }

      // Ends the ingestion under the lease. Throws unless this run finished it.
      const completeIngestion = async (finishedSubmissionId: number, activateIfLatest: boolean) => {
        if (seedRun) {
          const completion = await completeSeedIngestion(
            adminSupabase,
            seedRun,
            finishedSubmissionId,
            ingestionLeaseToken
          );
          if (completion.outcome === "rejected") {
            scope?.setTag("rejected_reason", "seed_ingestion_not_completed");
            if (completion.recorded) {
              openSeedRun = null;
              endIngestionLease();
            }
            // Another request of this attempt goes on, so this isn't an error of the run.
            if (completion.error.status === 409) skipWorkflowRunError = true;
            throw completion.error;
          }
          scope?.setTag("seed_completion", completion.reason);
          openSeedRun = null;
          endIngestionLease();
          return;
        }
        const { data: completedLease, error: finalizePendingError } = await adminSupabase.rpc(
          "complete_submission_ingestion_lease",
          {
            p_submission_id: finishedSubmissionId,
            p_lease_token: ingestionLeaseToken,
            p_activate_if_latest: activateIfLatest
          }
        );
        if (finalizePendingError || !completedLease) {
          const errToReport =
            finalizePendingError ??
            new Error(`Lost ingestion lease before completion for submission ${finishedSubmissionId}`);
          Sentry.captureException(errToReport, scope);
          throw new UserVisibleError(`Internal error: Failed to finalize submission ingestion: ${errToReport.message}`);
        }
        endIngestionLease();
      };
      // A damaged archive stays damaged, so it ends a group split's dispatch. Other runs report the error as it is.
      const rejectUnreadableArchive = (error: unknown): never => {
        if (!seedRun) throw error;
        Sentry.captureException(error, scope);
        throw new UserVisibleError("The archive of the submitted commit could not be read.", 400);
      };

      try {
        // E2E load-test fast path: bypass GitHub entirely. When E2E_MOCK_GITHUB is set
        // and this is an E2E repo, skip cloneRepository/zip-extraction/getRepoTarballURL
        // and insert one canned submission_files row so submit-feedback can still
        // resolve file_name lookups for synthetic line comments.
        const e2eMockGithub = isE2ERun && Deno.env.get("E2E_MOCK_GITHUB") === "true";

        // Idempotent reuse of an already-completed submission within the 3-minute window:
        // keep all validated files, storage objects, and active state completely intact, clear
        // any stale workflow_run_error recorded by a prior transient post-ingestion failure (e.g.
        // grader tarball download) once the retry succeeds, and return the grader download URL.
        if (reusedCompletedSubmission && !isRegressionRerun) {
          const clearResolvedWorkflowErrors = async () => {
            if (submission_id === undefined) {
              return;
            }
            // Only remove transient creation errors tagged by this function (e.g. failed grader
            // tarball download), preserving intentional non-blocking workflow validation warnings
            // (grade.yml SHA mismatch) as well as any errors recorded by autograder-submit-feedback.
            const { data: existingErrors, error: selectErrorsError } = await adminSupabase
              .from("workflow_run_error")
              .select("id, data")
              .eq("submission_id", submission_id);
            if (selectErrorsError) {
              console.error(selectErrorsError);
              Sentry.captureException(selectErrorsError, scope);
              throw new UserVisibleError(`Failed to inspect workflow run errors: ${selectErrorsError.message}`);
            }
            const resolvedErrorIds = (existingErrors ?? [])
              .filter((row) => {
                const payload = row.data as { source?: string; warning_kind?: string } | null;
                return (
                  payload?.source === "autograder_create_submission" &&
                  payload?.warning_kind !== "workflow_sha_mismatch"
                );
              })
              .map((row) => row.id);
            if (resolvedErrorIds.length === 0) {
              return;
            }
            const { error: deleteWorkflowRunErrorsError } = await adminSupabase
              .from("workflow_run_error")
              .delete()
              .in("id", resolvedErrorIds);
            if (deleteWorkflowRunErrorsError) {
              console.error(deleteWorkflowRunErrorsError);
              Sentry.captureException(deleteWorkflowRunErrorsError, scope);
              throw new UserVisibleError(
                `Failed to clear resolved workflow run errors: ${deleteWorkflowRunErrorsError.message}`
              );
            }
          };

          if (e2eMockGithub) {
            await clearResolvedWorkflowErrors();
            return {
              grader_url: "e2e-mock-grader-url",
              grader_sha: "e2e-mock-grader-sha",
              submission_id
            };
          }
          if (isE2ERun && submission_id !== undefined) {
            await clearResolvedWorkflowErrors();
            return {
              grader_url: "not-a-real-url",
              grader_sha: "not-a-real-sha",
              submission_id
            };
          }
          const { data: config } = await adminSupabase.from("autograder").select("*").eq("id", assignment_id).single();
          if (!config) {
            throw new UserVisibleError("Grader config not found");
          }
          if (!config.grader_repo) {
            throw new UserVisibleError(NO_GRADER_REPO_MESSAGE, 400);
          }
          const { download_link: grader_url, sha: grader_sha } = await handleGitHubApiCall(
            () => getRepoTarballURL(config.grader_repo!, undefined),
            repoData.git_provider === "forgejo" ? config.grader_repo!.split("/")[0] : org,
            "getRepoTarballURL",
            adminSupabase,
            scope
          );
          await clearResolvedWorkflowErrors();
          const patchedURL = grader_url.replace("http://kong:8000", "https://khoury-classroom-dev.ngrok.pizza");
          return {
            grader_url: patchedURL,
            grader_sha
          };
        }

        if (e2eMockGithub && !isRegressionRerun) {
          if (submission_id === undefined) {
            throw new UserVisibleError("Internal error: submission id missing while saving E2E mock files", 500);
          }
          // Mirror the real handout's signature file (`package
          // com.pawtograder.example.java`) so E2E assertions on the rendered
          // submission files hold without a real GitHub clone.
          const mockContents =
            "package com.pawtograder.example.java;\n\n" +
            "public class Main {\n" +
            "    public static void main(String[] args) {\n" +
            '        System.out.println("Hello, world!");\n' +
            "    }\n" +
            "}\n";
          const { error: textFileError } = await adminSupabase.from("submission_files").insert({
            submission_id,
            name: "Main.java",
            profile_id: repoData.profile_id,
            assignment_group_id: repoData.assignment_group_id,
            contents: mockContents,
            class_id: repoData.assignments.class_id!,
            is_binary: false,
            file_size: mockContents.length
          });
          if (textFileError) {
            Sentry.captureException(textFileError, scope);
            throw new UserVisibleError(
              `Internal error: Failed to insert mock submission file: ${textFileError.message}`
            );
          }

          // Replicate the real clone path's empty-submission detection so the
          // is_empty_submission / permit_empty_submissions flows stay covered
          // under E2E_MOCK_GITHUB. The combined hash is computed identically to
          // computeCombinedHashFromSubmissionFiles in the test helper, so a
          // submission whose files match a recorded handout fingerprint is
          // flagged empty (and rejected when the assignment prohibits it).
          const file_hashes: Record<string, string> = {
            "Main.java": sha256Hex(Buffer.from(mockContents, "utf-8"))
          };
          const submissionCombinedHash = combinedHashFromPerFileHexHashes(file_hashes);
          const { data: handoutMatch, error: handoutMatchError } = await adminSupabase
            .from("assignment_handout_file_hashes")
            .select("id")
            .eq("assignment_id", repoData.assignment_id)
            .eq("combined_hash", submissionCombinedHash)
            .limit(1)
            .maybeSingle();
          // Mirror the real clone path: a failed handout-hash lookup leaves emptiness unknown
          // (null) rather than downgrading to "not empty", so a strict no-empty policy isn't
          // silently disabled when the check is unavailable.
          let isEmpty: boolean | null = null;
          if (handoutMatchError) {
            Sentry.captureException(handoutMatchError, scope);
          } else {
            isEmpty = !!handoutMatch;
          }
          const { error: emptyUpdateError } = await adminSupabase
            .from("submissions")
            .update({ is_empty_submission: isEmpty ?? false })
            .eq("id", submission_id);
          if (emptyUpdateError) {
            Sentry.captureException(emptyUpdateError, scope);
          }
          const isGraderOrInstructor = actorIsStaff || isStaffTriggeredSubmission;
          if (
            repoData.assignments.permit_empty_submissions === false &&
            !isGraderOrInstructor &&
            (isEmpty === null || isEmpty)
          ) {
            if (!preserveExistingGradingData) {
              await cleanUpRejectedSubmission(submission_id);
            } else {
              await finishPreservedRepair(submission_id);
            }
            throw new UserVisibleError(
              isEmpty === null
                ? "Could not verify whether this submission is empty. Please try submitting again."
                : "Empty submissions are not permitted for this assignment. Please commit your changes before submitting.",
              isEmpty === null ? 503 : 400
            );
          }

          await completeIngestion(submission_id, true);

          return {
            grader_url: "e2e-mock-grader-url",
            grader_sha: "e2e-mock-grader-sha",
            submission_id
          };
        }

        // Clone the repository. A Forgejo clone stays outside handleGitHubApiCall, so its failures never
        // open the GitHub circuit for an org that happens to share the Forgejo org's name.
        let repo: Buffer;
        // Set when a Forgejo archive passed the limit: its size, for the rejection below.
        let oversizedZipBytes: number | undefined;
        if (repoData.git_provider === "forgejo") {
          const forgejo = forgejoConfig();
          if (!forgejo) {
            throw new UserVisibleError("Forgejo grading isn't configured on this deployment.", 503);
          }
          try {
            const archive = await downloadArchive(forgejo, repository, sha, MAX_SUBMISSION_ZIP_BYTES);
            repo = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
          } catch (e) {
            if (!(e instanceof ArchiveTooLargeError)) {
              // The student only sees the message; the status and reason go to Sentry.
              Sentry.captureException(e, scope);
              const timedOut = e instanceof DOMException && e.name === "TimeoutError";
              throw new UserVisibleError(
                `${timedOut ? "Forgejo took too long to return the submission" : "Forgejo didn't return the submission"}. Try again. If it keeps failing, tell staff.`,
                502
              );
            }
            oversizedZipBytes = e.bytesRead;
            repo = Buffer.alloc(0);
          }
        } else {
          const repoToClone = getRepoToCloneConsideringE2E(repository);
          repo = await handleGitHubApiCall(
            () => getGitProvider().cloneRepository(repoToClone, isE2ERun ? "HEAD" : sha),
            org,
            "cloneRepository",
            adminSupabase,
            scope
          );
        }

        // Reject + clean up a submission that's too large to safely unzip in the
        // isolate (see MAX_SUBMISSION_* above). Mirrors the no-matching-files
        // rejection path: drop the just-created submission row, then surface an
        // actionable 400 to the student.
        const rejectOversizedSubmission = async (
          tag: string,
          observedMb: number,
          limitMb: number,
          kind: "download" | "extracted"
        ): Promise<never> => {
          scope.setTag("submission_rejected", tag);
          scope.setTag("submission_size_mb", String(observedMb));
          if (submission_id !== undefined && !preserveExistingGradingData) {
            await cleanUpRejectedSubmission(submission_id);
          } else {
            await finishPreservedRepair(submission_id);
          }
          throw new UserVisibleError(formatSubmissionTooLargeMessage(observedMb, limitMb, kind), 400);
        };

        // First guard: reject an oversized zipball BEFORE unzipping it into the
        // heap (openZip.buffer holds the whole compressed buffer + parsed graph).
        const zipBytes = oversizedZipBytes ?? repo.length;
        if (zipBytes > MAX_SUBMISSION_ZIP_BYTES) {
          await rejectOversizedSubmission(
            "zip_too_large",
            Math.ceil(zipBytes / (1024 * 1024)),
            MAX_SUBMISSION_ZIP_MB,
            "download"
          );
        }

        const zip = await openZip.buffer(repo).catch(rejectUnreadableArchive);

        // Second guard (zip-bomb / expansion): sum the central-directory
        // uncompressed sizes — no decompression — and reject before buffering
        // any file contents.
        const totalUncompressedBytes = zip.files.reduce(
          (sum: number, f: { uncompressedSize?: number }) => sum + (f.uncompressedSize ?? 0),
          0
        );
        if (totalUncompressedBytes > MAX_SUBMISSION_UNZIPPED_BYTES) {
          await rejectOversizedSubmission(
            "unzipped_too_large",
            Math.ceil(totalUncompressedBytes / (1024 * 1024)),
            MAX_SUBMISSION_UNZIPPED_MB,
            "extracted"
          );
        }
        const stripTopDir = (str: string) => str.split("/").slice(1).join("/");

        // Check the SHA
        const workflowFile = zip.files.find(
          (file: { path: string }) => stripTopDir(file.path) === ".github/workflows/grade.yml"
        );
        const contents = await workflowFile?.buffer().catch(rejectUnreadableArchive);
        if (!contents) {
          throw new UserVisibleError(
            "Failed to read workflow file in repository. Instructor: please be sure that the .github/workflows/grade.yml file is present and readable.",
            400
          );
        }
        const contentsStr = contents.toString("utf-8");
        // Calculate hash with original contents
        const hash = createHash("sha256");
        hash.update(contentsStr);
        const hashStr = hash.digest("hex");

        // Calculate hash with all whitespace removed
        const contentsNoWhitespace = contentsStr.replace(/\s+/g, "");
        const hashNoWhitespace = createHash("sha256");
        hashNoWhitespace.update(contentsNoWhitespace);
        const hashStrNoWhitespace = hashNoWhitespace.digest("hex");

        // Retrieve the autograder config
        const { data: config, error: configError } = await adminSupabase
          .from("autograder")
          .select("*")
          .eq("id", assignment_id)
          .maybeSingle();
        if (configError) {
          throw new UserVisibleError(`Failed to load grader config: ${configError.message}`, 500);
        }
        // Re-validate the reloaded config (including grader_repo and submissionFiles patterns)
        // immediately after reload and BEFORE file ingestion / submission activation so a config
        // change after preflight never activates an ungradeable submission.
        // A group split's run needs its grader even in an E2E run: completing it makes its submission the active one and
        // its dispatch `completed`, which nobody can retry.
        const reloadedConfigCheck = validateReloadedAutograderConfig(config, {
          isRegressionRerun,
          isE2ERun: isE2ERun && !seedRun
        });
        if (!reloadedConfigCheck.ok || !config) {
          // The catch below withdraws a group split's submission, after it has checked the lease.
          if (!seedRun) {
            if (submission_id !== undefined && !preserveExistingGradingData) {
              // Only delete a row inserted by this run; a reused pending submission keeps its
              // ordinal, created_at, and staff_triggered flag for a later retry after config is fixed.
              if (createdSubmissionIdThisRun === submission_id) {
                await cleanUpRejectedSubmission(submission_id);
              }
            } else {
              await finishPreservedRepair(submission_id);
            }
          }
          throw new UserVisibleError(
            reloadedConfigCheck.ok ? "Grader config not found" : reloadedConfigCheck.problem,
            400
          );
        }

        // Allow graders and instructors to submit even if the workflow SHA doesn't match, but show a warning.
        const isGraderOrInstructor = actorIsStaff || isStaffTriggeredSubmission;
        scope.setTag("check_run_profile_id", checkRun.profile_id);
        scope.setTag("check_run_assignment_group_id", checkRun.assignment_group_id);
        scope.setTag("check_run_user_role", checkRun.user_roles?.role);
        if (
          hashStrNoWhitespace !== config.workflow_sha &&
          hashStr !== config.workflow_sha &&
          !isE2ERun &&
          !isNotGradedSubmission
        ) {
          scope.setTag("hash_in_db", config.workflow_sha);
          scope.setTag("hash_in_student_repo", hashStr);
          const mismatchMessage = formatGradeYmlWorkflowMismatchMessage(repoData.synced_repo_sha);
          Sentry.captureMessage("workflow sha mismatch", scope);
          if (isGraderOrInstructor) {
            await recordWorkflowRunError({
              name: mismatchMessage,
              data: {
                type: "user_visible_error",
                source: "autograder_create_submission",
                warning_kind: "workflow_sha_mismatch"
              },
              is_private: false
            });
          } else {
            throw new UserVisibleError(mismatchMessage, 400);
          }
        }
        if (!isRegressionRerun) {
          const expectedFiles = reloadedConfigCheck.expectedFiles;
          const submittedFiles = zip.files.filter(
            (file: { path: string; type: string }) =>
              file.type === "File" && // Do not submit directories
              expectedFiles.some((pattern) => micromatch.isMatch(stripTopDir(file.path), pattern))
          );
          if (submittedFiles.length === 0) {
            if (submission_id !== undefined && !preserveExistingGradingData) {
              await cleanUpRejectedSubmission(submission_id);
            } else {
              await finishPreservedRepair(submission_id);
            }
            throw new UserVisibleError(
              `No files in the repository matched the assignment's submissionFiles patterns (${expectedFiles.join(", ")}). ` +
                `Instructor: check pawtograder.yml in grader repo ${config.grader_repo} at SHA ${config.grader_commit_sha} — the patterns appear not to match any file in the student repository.`,
              400
            );
          }
          if (submission_id === undefined) {
            throw new UserVisibleError("Internal error: submission id missing while saving files", 500);
          }
          // Make sure that all files that are NOT glob patterns are present
          const nonGlobFiles = expectedFiles.filter((pattern) => !pattern.includes("*"));
          const allNonGlobFilesPresent = nonGlobFiles.every((file) =>
            submittedFiles.some((submittedFile: { path: string }) => stripTopDir(submittedFile.path) === file)
          );
          if (!allNonGlobFilesPresent) {
            const missingFilesMessage = `Missing required files: ${nonGlobFiles.filter((file) => !submittedFiles.some((submittedFile: { path: string }) => stripTopDir(submittedFile.path) === file)).join(", ")}`;
            // Do not overwrite an already-graded historical submission with a ret_code=101
            // rejection row during file repair; preserve its existing grading data instead.
            if (!preserveExistingGradingData) {
              // In one transaction, under the lease: finish ingestion as a successful run would
              // (the submission becomes active unless a newer one already is) and record the
              // placeholder grader result (ret_code 101), so staff can still grade it by hand, as
              // before ingestion leases. If it fails, abort with a retryable 500.
              const { error: recordRejectError } = await adminSupabase.rpc("record_missing_required_files_rejection", {
                p_submission_id: submission_id,
                p_lease_token: ingestionLeaseToken,
                p_error_message: missingFilesMessage
              });
              if (recordRejectError) {
                Sentry.captureException(recordRejectError, scope);
                throw new UserVisibleError(
                  `Internal error: Failed to record missing-required-files validation result. Please retry: ${recordRejectError.message}`,
                  500
                );
              }
              // The RPC ended the lease; the rejection below is still recorded against this submission.
              // It also marked a group split's dispatch failed.
              openSeedRun = null;
              endIngestionLease();
            } else {
              await finishPreservedRepair(submission_id);
            }
            throw new UserVisibleError(missingFilesMessage, 400);
          }

          // Write the matched files via the unified ingestion core (the single
          // writer shared with pr-mode + push-direct). We pass the same glob
          // matcher used to compute `submittedFiles` above as `fileFilter`, so
          // the core ingests exactly that set; behavior (path sanitization,
          // binary set, storage keys, per-file 50 MB cap, combined empty hash)
          // is byte-for-byte identical to the previous inline loop. The two
          // pre-unzip size guards already ran above on the same buffer, so the
          // core's redundant guards never fire differently.
          let isEmpty: boolean | null;
          try {
            const ingestResult = await ingestSubmissionFilesFromZip({
              adminSupabase,
              zipBuffer: repo,
              submissionId: submission_id,
              classId: repoData.assignments.class_id!,
              profileId: repoData.profile_id,
              groupId: repoData.assignment_group_id,
              fileFilter: (rel) => expectedFiles.some((pattern) => micromatch.isMatch(rel, pattern)),
              detectEmptyForAssignmentId: repoData.assignment_id,
              leaseToken: ingestionLeaseClaimed ? ingestionLeaseToken : undefined,
              scope
            });
            // isEmpty is null when the handout-hash lookup failed (unknown); the rejection gate
            // below fails closed on null rather than silently allowing a possibly-empty submission.
            isEmpty = ingestResult.isEmpty;
          } catch (ingestErr) {
            if (ingestErr instanceof SubmissionFileTooLargeError) {
              throw new UserVisibleError(
                `File "${ingestErr.fileName}" exceeds the 50 MB size limit (${(ingestErr.fileSize / (1024 * 1024)).toFixed(1)} MB).`,
                400
              );
            }
            if (ingestErr instanceof SubmissionTooLargeError) {
              await rejectOversizedSubmission(
                ingestErr.kind === "download" ? "zip_too_large" : "unzipped_too_large",
                ingestErr.observedMb,
                ingestErr.limitMb,
                ingestErr.kind
              );
            }
            if (isUnreadableArchiveError(ingestErr)) rejectUnreadableArchive(ingestErr);
            // Storage/DB write failures from the core surface as plain Errors;
            // wrap them as the same user-visible internal error the inline loop
            // used to throw so the workflow_run_error path is unchanged.
            const message = ingestErr instanceof Error ? ingestErr.message : String(ingestErr);
            throw new UserVisibleError(`Internal error: ${message}`);
          }

          if (submission_id !== undefined) {
            const { error: updateError } = await adminSupabase
              .from("submissions")
              .update({ is_empty_submission: isEmpty ?? false })
              .eq("id", submission_id);
            if (updateError) {
              Sentry.captureException(updateError, scope);
            }
          }

          // If the assignment prohibits empty submissions, reject after determining emptiness.
          // (Allow graders/instructors to bypass to avoid breaking staff workflows.)
          const isGraderOrInstructor = actorIsStaff || isStaffTriggeredSubmission;
          // Fail closed when empties are prohibited: reject confirmed-empty submissions, and also
          // reject when emptiness couldn't be determined (isEmpty === null — the handout-hash lookup
          // failed) rather than silently letting a possibly-empty submission through.
          if (
            repoData.assignments.permit_empty_submissions === false &&
            !isGraderOrInstructor &&
            (isEmpty === null || isEmpty)
          ) {
            if (submission_id === undefined) {
              throw new Error("submission_id is undefined during empty submission rejection");
            }
            if (!preserveExistingGradingData) {
              await cleanUpRejectedSubmission(submission_id);
            } else {
              await finishPreservedRepair(submission_id);
            }
            throw new UserVisibleError(
              isEmpty === null
                ? "Could not verify whether this submission is empty. Please try submitting again."
                : "Empty submissions are not permitted for this assignment. Please commit your changes before submitting.",
              isEmpty === null ? 503 : 400
            );
          }
          // Mark ingestion complete once files are saved and all rejection checks have passed,
          // verifying we still own the ingestion lease and promoting the deferred submission to active.
          if (submission_id !== undefined) {
            await completeIngestion(submission_id, !preserveExistingGradingData);
          }

          // Best-effort: build the code-symbol index that powers go-to-definition in the grading
          // viewer. Indexing failures must never fail the submission — the reindex backfill closes
          // any gaps.
          if (submission_id !== undefined) {
            try {
              const { indexed } = await indexSubmission(adminSupabase, submission_id);
              scope?.setTag("symbols_indexed_files", indexed.toString());
            } catch (indexErr) {
              Sentry.captureException(indexErr, scope);
            }
          }

          if (isE2ERun && submission_id !== undefined) {
            return {
              grader_url: "not-a-real-url",
              grader_sha: "not-a-real-sha",
              submission_id
            };
          }
        }
        if (!config.grader_repo) {
          throw new UserVisibleError(NO_GRADER_REPO_MESSAGE, 400);
        }
        const requestedGraderSha = isRegressionRerun ? (checkRun.requested_grader_sha ?? undefined) : undefined;
        const { download_link: grader_url, sha: grader_sha } = await handleGitHubApiCall(
          () => getRepoTarballURL(config.grader_repo!, requestedGraderSha),
          // The grader stays on GitHub for Forgejo assignments (D6), so its own org is the circuit key.
          repoData.git_provider === "forgejo" ? config.grader_repo!.split("/")[0] : org,
          "getRepoTarballURL",
          adminSupabase,
          scope
        );
        //Debug-only hack... TODO cleanup
        const patchedURL = grader_url.replace("http://kong:8000", "https://khoury-classroom-dev.ngrok.pizza");
        return {
          grader_url: patchedURL,
          grader_sha
        };
      } catch (err) {
        console.error(err);
        throw err;
      }
    } else {
      throw new SecurityError(`Repository not found: ${repository}`);
    }
  } catch (err) {
    if (claimedPreview) {
      // The preview failed (no matching files, an oversized archive, ...).
      // End its reservation now so the instructor can retry or finish the
      // review, instead of waiting out the 30-minute expiry. A later result
      // for the same generation still attaches.
      const { error: failError } = await adminSupabase.rpc("regrade_fail_preview_run", {
        p_repository_id: claimedPreview.repositoryId,
        p_sha: claimedPreview.sha,
        p_generation: claimedPreview.generation,
        p_reason: previewFailureReason(err),
        p_run_url: decoded.provider === "github" ? workflowRunUrl({ repository, run_id, run_attempt }) : undefined
      });
      if (failError) {
        Sentry.captureException(failError, scope);
      }
    }
    let seedFailureUnrecorded = false;
    if (openSeedRun) {
      const failedSeedRun: SeedRun = openSeedRun;
      try {
        // Before the error is recorded: a withdrawn submission can't have one attached.
        const ended = await endFailedSeedRun(err, {
          holdsLease: () => ingestionLeaseClaimed && submission_id !== undefined,
          renewLease: async () => {
            const { data, error } = await adminSupabase.rpc("renew_submission_ingestion_lease", {
              p_submission_id: submission_id!,
              p_lease_token: ingestionLeaseToken
            });
            if (error) throw error;
            return data === true;
          },
          withdrawSubmission: async () => {
            if (submission_id !== undefined && !preserveExistingGradingData) {
              await cleanUpRejectedSubmission(submission_id);
            } else {
              await finishPreservedRepair(submission_id);
            }
          },
          markFailed: (reason, { onlyIfUnclaimedSubmission }) =>
            recordSeedDispatchOutcome(
              adminSupabase,
              {
                kind: "record_dispatch_outcome",
                seed_job_id: failedSeedRun.jobId,
                dispatch_generation: failedSeedRun.generation,
                status: "failed",
                error: reason
              },
              { scope, onlyIfUnclaimedSubmission }
            )
        });
        scope?.setTag("seed_dispatch_ended", ended);
        seedFailureUnrecorded = ended === "unrecorded";
        // The request that took over reports for the run, and can't clear an error that this one leaves.
        if (ended === "taken_over") skipWorkflowRunError = true;
      } catch (seedError) {
        // Only a terminal rejection gets this far, and nothing has recorded it: the lease could not be checked, or the
        // submission not withdrawn. The dispatch is still `ingesting`, so this must not be answered as terminal.
        seedFailureUnrecorded = true;
        console.error(seedError);
        Sentry.captureException(seedError, scope);
      }
    }
    // Record workflow_run_error WHILE still holding the ingestion lease (verifying lease ownership
    // first so a timed-out worker cannot attach a stale error to a newer retry's submission),
    // deleting a newly inserted unfinished submission first on terminal 4xx errors (#1288), and
    // releasing the lease in `finally` afterwards so a retry cannot claim the lease, wipe old
    // errors, and finish before this error insert lands.
    const errorStatus = err instanceof UserVisibleError || err instanceof SecurityError ? err.status : undefined;
    await runFailureCleanupAndRecordError({
      // While a group split's dispatch is open, endFailedSeedRun above has decided: it withdrew the submission, or left
      // it for the retry of this attempt.
      createdSubmissionId: openSeedRun ? undefined : createdSubmissionIdThisRun,
      errorStatus,
      initialSkipWorkflowRunError: skipWorkflowRunError,
      getSubmissionId: () => submission_id,
      clearSubmissionId: () => {
        submission_id = undefined;
      },
      isLeaseClaimed: () => ingestionLeaseClaimed,
      getLeaseSubmissionId: () => ingestionLeaseSubmissionId,
      endLease: endIngestionLease,
      renewLease: async (leasedSubmissionId) => {
        const { data: stillOwned, error: renewErr } = await adminSupabase.rpc("renew_submission_ingestion_lease", {
          p_submission_id: leasedSubmissionId,
          p_lease_token: ingestionLeaseToken
        });
        return { stillOwned: Boolean(stillOwned), error: renewErr };
      },
      onBeforeCleanup: () => scope?.setTag("unfinished_submission_cleanup", "true"),
      cleanUpRejectedSubmission,
      recordError: async () => {
        if (err instanceof UserVisibleError) {
          await recordWorkflowRunError({
            name: err.details,
            data: { type: "user_visible_error", source: "autograder_create_submission" },
            is_private: false
          });
        } else if (err instanceof SecurityError) {
          await recordWorkflowRunError({
            name: err.details,
            data: { type: "security_error", source: "autograder_create_submission" },
            is_private: true
          });
        } else if (err instanceof Error) {
          await recordWorkflowRunError({
            name: err.message,
            data: { error: JSON.parse(JSON.stringify(err)), source: "autograder_create_submission" },
            is_private: true
          });
        } else {
          await recordWorkflowRunError({
            name: "Internal error",
            data: { error: JSON.parse(JSON.stringify(err)), source: "autograder_create_submission" },
            is_private: true
          });
        }
      },
      releaseLease: async (leasedSubmissionId) => {
        try {
          const { error: releaseError } = await adminSupabase.rpc("release_submission_ingestion_lease", {
            p_submission_id: leasedSubmissionId,
            p_lease_token: ingestionLeaseToken
          });
          if (releaseError) {
            console.error(
              `Failed to release autograder ingestion lease for submission ${leasedSubmissionId}:`,
              releaseError
            );
            Sentry.captureException(releaseError, scope);
          }
        } catch (releaseErr) {
          console.error(
            `Exception releasing autograder ingestion lease for submission ${leasedSubmissionId}:`,
            releaseErr
          );
          Sentry.captureException(releaseErr, scope);
        }
      }
    });
    if (seedFailureUnrecorded) {
      // The dispatch is still `ingesting`, so the same attempt may claim it again, fail the same way and record that.
      throw new UserVisibleError(
        `This submission was rejected, but Pawtograder could not save that. Please retry. ${(err as UserVisibleError).details}`,
        503
      );
    }
    throw err;
  }
}
// Imported by tests, which call handleRequest directly.
if (import.meta.main) {
  Deno.serve(async (req) => {
    return await wrapRequestHandler(req, handleRequest, {
      recordUserVisibleErrors: false,
      recordSecurityErrors: false
    });
  });
}
