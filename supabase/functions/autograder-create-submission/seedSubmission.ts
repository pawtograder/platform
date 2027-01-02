/**
 * The decisions autograder-create-submission makes for the staff-triggered grading of a group split
 * (docs/adr/group-split-grading-continuity.md section 2.3).
 *
 * Such a run is dispatched on `refs/tags/pawtograder-seed/<job>/<generation>/<sha>`. The tag is only a claim, because
 * whoever can write to the repository can create one. `seed_claim_dispatch_run` decides whether the run is the one that
 * was dispatched. A run with a seed tag that isn't is refused: it is never graded as staff's or as a student's.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { isSeedTagRef, parseGradingTagRef, parsePreviewTagRef } from "../_shared/GradingTag.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";

type Admin = SupabaseClient<Database>;
type DbError = { message: string; code?: string | null; details?: string | null };

export type SeedTag = { jobId: number; generation: number };
/** `runId` is the provider's run id, which `submissions.run_number` stores. */
export type SeedRun = SeedTag & { runId: number; runAttempt: number };

/**
 * The seed tag that a run was started on, or null for any other ref. Throws a 400 for a run in the seed namespace that
 * can't be a dispatched one: a malformed tag, another commit's tag, or an event other than `workflow_dispatch`.
 */
export function readSeedTag(run: { ref?: string | null; event_name?: string | null; sha: string }): SeedTag | null {
  if (!isSeedTagRef(run.ref)) return null;
  const tag = parseGradingTagRef(run.ref);
  if (!tag) {
    throw new UserVisibleError("This run's grading tag is malformed, so it was not graded.", 400);
  }
  if (tag.sha !== run.sha.toLowerCase()) {
    throw new UserVisibleError(
      `This run's grading tag names commit ${tag.sha}, but the run is for ${run.sha}, so it was not graded.`,
      400
    );
  }
  if (run.event_name !== "workflow_dispatch") {
    throw new UserVisibleError(
      "Pawtograder starts the grading of copied work itself, so this run of its grading tag was not graded.",
      400
    );
  }
  return { jobId: tag.jobId, generation: tag.generation };
}

export type GradingRunKind =
  | { kind: "regression_rerun" }
  | { kind: "preview"; generation: number | null }
  | ({ kind: "seed" } & SeedTag)
  | { kind: "manual_staff" }
  | { kind: "student" };

/** What a run is. The first that applies: regression rerun, preview, seed, staff's own run, student's run. */
export function classifyGradingRun(run: {
  isRegressionRerun: boolean;
  ref?: string | null;
  event_name?: string | null;
  sha: string;
  isManualStaff: boolean;
}): GradingRunKind {
  const seedTag = readSeedTag(run);
  if (run.isRegressionRerun) return { kind: "regression_rerun" };
  if (run.event_name === "workflow_dispatch") {
    const preview = parsePreviewTagRef(run.ref);
    if (preview.isPreview) return { kind: "preview", generation: preview.generation };
  }
  if (seedTag) return { kind: "seed", ...seedTag };
  return run.isManualStaff ? { kind: "manual_staff" } : { kind: "student" };
}

/**
 * Whether a run skips the enrollment, deadline, late-token and early-finalization checks, and whether it uses up the
 * marker that staff's own "trigger grading" left on the commit's check run. Previews and seeds have a reservation of
 * their own, so the marker stays for the run it was meant for.
 */
export function staffAuthorization(run: { kind: GradingRunKind["kind"]; isManualStaff: boolean; hasTrigger: boolean }) {
  const reserved = run.kind === "preview" || run.kind === "seed";
  return { isStaffTriggered: reserved || run.isManualStaff, consumesTrigger: run.hasTrigger && !reserved };
}

const CLAIM_REFUSALS: Record<string, string> = {
  stale_generation: "A newer grading run has replaced this one.",
  recipients_changed: "The members of the group changed after the instructor approved the copy.",
  claimed_by_another_run: "Another run is already grading this copy.",
  not_dispatched: "This grading run has already ended.",
  repository_or_commit_mismatch: "This grading run is for another repository or commit.",
  job_not_found: "The copy that this grading run belongs to no longer exists."
};

/**
 * Asks for the dispatched run. Returns the submission when this same run attempt has already finished, and null when it
 * is to go on. Throws a 400 when the run may not go on, and a 500 when the database didn't answer, which the same
 * attempt may retry. `onDbError` can throw something else first.
 */
export async function claimSeedRun(
  adminSupabase: Admin,
  run: SeedRun,
  target: { repositoryId: number; sha: string },
  onDbError?: (error: DbError) => void
): Promise<{ completedSubmissionId: number | null }> {
  // function-grants: service-role
  const { data, error } = await adminSupabase.rpc("seed_claim_dispatch_run", {
    p_seed_job_id: run.jobId,
    p_generation: run.generation,
    p_repository_id: target.repositoryId,
    p_sha: target.sha,
    p_run_id: run.runId,
    p_run_attempt: run.runAttempt
  });
  if (error) {
    onDbError?.(error);
    throw new UserVisibleError(`Failed to look up this grading run: ${error.message}`, 500);
  }
  const claim = data as {
    ok?: boolean;
    reason?: string;
    already_completed?: boolean;
    submission_id?: number | null;
  } | null;
  if (claim?.ok !== true) {
    const reason = claim?.reason ?? "no answer";
    throw new UserVisibleError(
      `${CLAIM_REFUSALS[reason] ?? `This grading run was refused (${reason}).`} It was not graded. ` +
        "An instructor can start the grading again from Manage Groups.",
      400
    );
  }
  if (claim.already_completed !== true) return { completedSubmissionId: null };
  if (typeof claim.submission_id !== "number") {
    throw new UserVisibleError("The submission that this grading run created has been deleted.", 400);
  }
  return { completedSubmissionId: claim.submission_id };
}

export type SeedCompletion =
  /** The ingestion is over and grading goes on. Not `activated` when the target has newer work, which stays active. */
  | { outcome: "completed"; activated: boolean; reason: string }
  /** `recorded`: Postgres has ended the ingestion and marked the dispatch failed. */
  | { outcome: "rejected"; recorded: boolean; error: UserVisibleError };

/** Ends the ingestion of a seed submission, in place of `complete_submission_ingestion_lease`. Throws a 500 when the
 * database didn't answer. */
export async function completeSeedIngestion(
  adminSupabase: Admin,
  run: SeedRun,
  submissionId: number,
  leaseToken: string
): Promise<SeedCompletion> {
  // function-grants: service-role
  const { data, error } = await adminSupabase.rpc("complete_seed_submission_ingestion_lease", {
    p_submission_id: submissionId,
    p_lease_token: leaseToken,
    p_seed_job_id: run.jobId,
    p_generation: run.generation,
    p_run_id: run.runId,
    p_run_attempt: run.runAttempt
  });
  if (error) {
    throw new UserVisibleError(`Internal error: Failed to finalize submission ingestion: ${error.message}`, 500);
  }
  const result = data as { lease_completed?: boolean; activated?: boolean; reason?: string } | null;
  const reason = result?.reason ?? "no answer";
  if (result?.lease_completed !== true) {
    // Another request of the same attempt has the submission now, or it was deleted. The attempt may ask again.
    if (reason === "lease_lost" || reason === "submission_not_found") {
      return {
        outcome: "rejected",
        recorded: false,
        error: new UserVisibleError(
          "This submission is currently being ingested by another attempt. Please retry shortly.",
          409
        )
      };
    }
    return {
      outcome: "rejected",
      recorded: false,
      error: new UserVisibleError(`This grading run was replaced before it finished (${reason}).`, 400)
    };
  }
  if (result.activated === true || reason.startsWith("superseded_by_")) {
    return { outcome: "completed", activated: result.activated === true, reason };
  }
  return {
    outcome: "rejected",
    recorded: true,
    error: new UserVisibleError(
      reason === "recipients_changed"
        ? "The members of the group changed while this submission was being created, so it was not graded."
        : `This submission can't be graded (${reason}).`,
      400
    )
  };
}

/** Client errors that say to try again: 404 is "no longer exists, please retry", 409 another request at work. */
const RETRYABLE_CLIENT_ERRORS = new Set([404, 408, 409, 425, 429]);

/**
 * Whether trying the same commit again would end the same way. Anything else (a 5xx, an error of the network or the
 * database) leaves the dispatch `ingesting`, because a failed one can't be reopened. The same attempt may then retry,
 * and `seed_repair_sweep` recovers a dispatch that nobody retries.
 */
export function isTerminalRejection(error: unknown): error is UserVisibleError {
  return (
    error instanceof UserVisibleError &&
    error.status >= 400 &&
    error.status < 500 &&
    !RETRYABLE_CLIENT_ERRORS.has(error.status)
  );
}

/** Whether an error of unzipper or zlib says that the archive itself is damaged. */
export function isUnreadableArchiveError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return error.message === "FILE_ENDED" || (typeof code === "string" && code.startsWith("Z_"));
}

/**
 * Ends the dispatch of a claimed run that failed. A terminal rejection withdraws the submission, if there still is one,
 * and marks the dispatch failed. Another request of the same attempt that has taken the lease over reports for itself.
 * So does one that has a submission while this request has none: this one was rejected before its insert, or has withdrawn
 * its own, after which another can create a replacement. Postgres checks that in the transaction that marks the failure,
 * and then `markFailed` answers `not_current`, as it does when the dispatch has ended or a newer generation has it.
 * `unrecorded`: the database didn't take the failure, so the dispatch is still `ingesting` and the caller must ask for a
 * retry of the attempt. The same goes when this throws, because the lease can't be checked or the submission not withdrawn.
 */
export async function endFailedSeedRun(
  error: unknown,
  deps: {
    /** Whether this request still has a submission to withdraw. */
    holdsLease: () => boolean;
    /** Asks the database: false when the lease is another request's by now. Throws when it can't tell. */
    renewLease: () => Promise<boolean>;
    withdrawSubmission: () => Promise<void>;
    /** As recordSeedDispatchOutcome answers. */
    markFailed: (
      reason: string,
      options: { onlyIfUnclaimedSubmission: true }
    ) => Promise<"recorded" | "not_current" | "unrecorded">;
  }
): Promise<"left_for_retry" | "taken_over" | "failed" | "unrecorded"> {
  if (!isTerminalRejection(error)) return "left_for_retry";
  if (deps.holdsLease()) {
    if (!(await deps.renewLease())) return "taken_over";
    await deps.withdrawSubmission();
  }
  const marked = await deps.markFailed(error.details, { onlyIfUnclaimedSubmission: true });
  if (marked === "unrecorded") return "unrecorded";
  return marked === "not_current" ? "taken_over" : "failed";
}
