/**
 * Tag naming and dispatch-error classification shared by GitHub and Forgejo grading triggers.
 *
 * A deadline-regrade preview is dispatched on `refs/tags/pawtograder-preview/<generation>/<sha>`
 * so both `autograder-create-submission` (via the run's OIDC `ref` claim) and
 * `regrade_backfill_staged_result` (via `submissions.staged_generation`) bind the preview result
 * to the exact reservation generation that dispatched it.
 *
 * A group split's staff-triggered grading is dispatched on
 * `refs/tags/pawtograder-seed/<seed job id>/<dispatch generation>/<sha>`, which binds the run to
 * one `repository_seed_jobs` dispatch in the same way.
 */

import { GRADE_WORKFLOW_PATH } from "./syncConflictGuard.ts";

export type SeedTagRef = { kind: "seed"; jobId: number; generation: number };

export type GradingTagRef = { kind: "submit" } | { kind: "preview"; generation: number } | SeedTagRef;

export function gradingTagForSha(sha: string, tagRef: GradingTagRef = { kind: "submit" }): string {
  switch (tagRef.kind) {
    case "preview":
      return `pawtograder-preview/${tagRef.generation}/${sha}`;
    case "seed":
      if (!isPositiveId(tagRef.jobId) || !isPositiveId(tagRef.generation) || !FULL_SHA.test(sha)) {
        throw new Error(`Not a seed grading tag: job ${tagRef.jobId}, generation ${tagRef.generation}, commit ${sha}`);
      }
      return `pawtograder-seed/${tagRef.jobId}/${tagRef.generation}/${sha}`;
    default:
      return `pawtograder-submit/${sha}`;
  }
}

const FULL_SHA = /^[0-9a-f]{40}$/i;
const isPositiveId = (value: number) => Number.isSafeInteger(value) && value > 0;

/** Decimal digits without a leading zero, so that one tag name has one reading. */
const SEED_TAG = /^(?:refs\/tags\/)?pawtograder-seed\/([1-9]\d*)\/([1-9]\d*)\/([0-9a-f]{40})$/i;

/**
 * Reads a seed grading tag, as a full ref (`refs/tags/pawtograder-seed/...`) or as the bare tag name that GitHub's
 * `head_branch` and Forgejo's `prettyref` carry. Null for any other ref, including a malformed seed tag, which
 * `isSeedTagRef` still recognizes.
 */
export function parseGradingTagRef(ref: string | null | undefined): (SeedTagRef & { sha: string }) | null {
  const match = (ref ?? "").match(SEED_TAG);
  if (!match) return null;
  const jobId = Number(match[1]);
  const generation = Number(match[2]);
  if (!isPositiveId(jobId) || !isPositiveId(generation)) return null;
  return { kind: "seed", jobId, generation, sha: match[3].toLowerCase() };
}

/** Whether a full ref is in the seed tag namespace, well formed or not. A malformed one must be refused, not ignored. */
export function isSeedTagRef(ref: string | null | undefined): boolean {
  return /^refs\/tags\/pawtograder-seed(\/|$)/i.test(ref ?? "");
}

export function parsePreviewTagRef(ref: string | null | undefined): { isPreview: boolean; generation: number | null } {
  if (!ref) return { isPreview: false, generation: null };
  const match = ref.match(/^refs\/tags\/pawtograder-preview\/(?:(\d+)\/)?/);
  if (!match) return { isPreview: false, generation: null };
  return {
    isPreview: true,
    generation: match[1] ? Number.parseInt(match[1], 10) : null
  };
}

const PRE_DISPATCH_ERROR = Symbol("pawtograder.preDispatchError");

/**
 * Mark an error thrown before the workflow-dispatch HTTP request was ever sent (for example,
 * missing credentials or tag creation failure). Preserves the original error class and message.
 */
export function markPreDispatchError<T>(err: T): T {
  if (err && typeof err === "object") {
    (err as Record<symbol, unknown>)[PRE_DISPATCH_ERROR] = true;
  }
  return err;
}

/** Throws a pre-dispatch error once `signal` is aborted. Called right before a request that has to be given up then. */
export function assertDispatchNotAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw markPreDispatchError(
    new Error("The grading dispatch was aborted before it was sent", { cause: signal.reason })
  );
}

export function isPreDispatchError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as Record<symbol, unknown>)[PRE_DISPATCH_ERROR] === true);
}

/**
 * True only when `err` proves the host definitely did NOT accept a workflow dispatch:
 * - failed before the dispatch request was sent (`isPreDispatchError`), or
 * - the host returned a non-timeout HTTP 4xx rejection (e.g. 401/403/404/422).
 *
 * Network errors, aborted requests, HTTP 408 timeouts, and HTTP 5xx responses are ambiguous
 * (the host may have accepted the dispatch before the response was lost) and return false.
 */
export function isDefiniteDispatchRejection(err: unknown): boolean {
  if (isPreDispatchError(err)) return true;
  if (err && typeof err === "object" && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500 && status !== 408) {
      return true;
    }
  }
  return false;
}

/**
 * The reason a deadline-regrade preview failed, as the instructor sees it on the review page.
 * Prefers the error's user-facing `details` (UserVisibleError, SecurityError) over its message.
 */
export function previewFailureReason(err: unknown): string {
  const details = err && typeof err === "object" ? (err as { details?: unknown }).details : undefined;
  if (typeof details === "string" && details.trim()) return details.trim();
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return "The preview run failed before it reported a result.";
}

const FAILED_RUN_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "startup_failure", "action_required"]);

/** A preview tag as a run reports it in `head_branch`: `pawtograder-preview/<generation>/<full sha>`. */
const PREVIEW_HEAD_BRANCH = /^(?:refs\/tags\/)?pawtograder-preview\/(\d+)\/([0-9a-f]{40})$/i;

/**
 * A completed workflow run that was a deadline-regrade preview and ended without success, as
 * `regrade_fail_preview_run` arguments. Only the grading workflow dispatched on the preview tag
 * counts: `GRADE_WORKFLOW_PATH`, event `workflow_dispatch`, and a `head_branch` naming the full
 * preview tag whose SHA is the run's `head_sha`. Creating the tag can also start a repository's own
 * tag-triggered workflow; its failure must not end the preview. Returns null for any other run,
 * including a preview that succeeded: its result (or create-submission's own failure report) has
 * already settled the reservation.
 *
 * Not bound to one run or attempt: a failed earlier attempt of the same dispatched run, reported
 * late, ends the reservation for that generation too.
 */
export function previewRunFailure(
  run: CompletedRun
): { generation: number; sha: string; reason: string; runUrl: string | null } | null {
  if (!isFailedGradingDispatch(run)) return null;
  const match = (run.head_branch ?? "").match(PREVIEW_HEAD_BRANCH);
  if (!match || !run.head_sha) return null;
  const generation = Number.parseInt(match[1], 10);
  if (!isPositiveId(generation)) return null;
  if (match[2].toLowerCase() !== run.head_sha.toLowerCase()) return null;
  return {
    generation,
    sha: run.head_sha,
    reason: `The preview's grading workflow ended with "${conclusionText(run)}" before it reported a result.`,
    runUrl: run.html_url ?? null
  };
}

/**
 * The same for a seed grading tag, as `seed_fail_workflow_run` arguments. Postgres ignores the report once the run
 * has claimed the dispatch, because autograder-create-submission then reports how it ended.
 */
export function seedRunFailure(
  run: CompletedRun
): { jobId: number; generation: number; sha: string; reason: string } | null {
  if (!isFailedGradingDispatch(run)) return null;
  const tag = parseGradingTagRef(run.head_branch);
  if (!tag || tag.sha !== run.head_sha?.toLowerCase()) return null;
  return {
    jobId: tag.jobId,
    generation: tag.generation,
    sha: tag.sha,
    reason: `The grading workflow ended with "${conclusionText(run)}" before it started a submission.`
  };
}

/** The fields of GitHub's `workflow_run` that say what a run was and how it ended. */
type CompletedRun = {
  head_branch?: string | null;
  head_sha?: string | null;
  conclusion?: string | null;
  html_url?: string | null;
  path?: string | null;
  event?: string | null;
};

const conclusionText = (run: CompletedRun) => (run.conclusion ?? "").replace(/_/g, " ");

function isFailedGradingDispatch(run: CompletedRun): boolean {
  if (!run.conclusion || !FAILED_RUN_CONCLUSIONS.has(run.conclusion)) return false;
  if (run.event !== "workflow_dispatch") return false;
  // GitHub reports the workflow file's path, sometimes followed by "@<ref>".
  return (run.path ?? "").split("@")[0] === GRADE_WORKFLOW_PATH;
}
