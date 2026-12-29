/**
 * Pure checks used by autograder-create-submission around the submission insert (#1288).
 *
 * - autograderSetupProblem: run before create_submission_with_ingestion_lease, so a push to an
 *   assignment whose autograder is not set up is rejected without inserting a submissions row.
 * - shouldDeleteUnfinishedSubmission: decides, in the handler's catch, whether the submission
 *   this run inserted is deleted (terminal errors) or kept, inactive and leased, for a retry
 *   of the same run attempt to reuse (retryable errors).
 *
 * Both live here, free of Deno.serve and Supabase, so they can be unit tested
 * (submissionGuards.test.ts).
 */

/** The autograder columns the guard reads (public.autograder). */
export type AutograderSetupRow = {
  grader_repo: string | null;
  grader_commit_sha?: string | null;
  config: unknown;
};

/** The submissionFiles patterns (files then testFiles) from a pawtograder.yml config, or []. */
export function expectedSubmissionPatterns(config: unknown): string[] {
  if (!config || typeof config !== "object") return [];
  const submissionFiles = (config as { submissionFiles?: unknown }).submissionFiles;
  if (!submissionFiles || typeof submissionFiles !== "object") return [];
  const { files, testFiles } = submissionFiles as { files?: unknown; testFiles?: unknown };
  const asStrings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
  return [...asStrings(files), ...asStrings(testFiles)];
}

/**
 * Returns the instructor-facing reason this assignment's autograder cannot grade a submission,
 * or null when it can. The messages match the checks that run after the insert, so the
 * workflow_run_error an instructor sees is the same as before.
 *
 * `requireGraderRepo` is false for E2E runs, which return before the grader download.
 */
export function autograderSetupProblem(
  row: AutograderSetupRow | null | undefined,
  { requireGraderRepo }: { requireGraderRepo: boolean }
): string | null {
  if (!row) {
    return "Grader config not found";
  }
  const where = `grader repo ${row.grader_repo} at SHA ${row.grader_commit_sha ?? null}`;
  if (!row.config) {
    return `Incorrect instructor setup for assignment: no pawtograder config found for ${where}.`;
  }
  if (expectedSubmissionPatterns(row.config).length === 0) {
    return `Incorrect instructor setup for assignment: no submission files set. Pawtograder.yml MUST include a submissionFiles section. Check ${where}. Include at least one file or glob pattern.`;
  }
  if (requireGraderRepo && !row.grader_repo) {
    return "This assignment is not configured to use an autograder. Please let your instructor know that there is no grader repo configured for this assignment.";
  }
  return null;
}

/**
 * Statuses outside 5xx that a retry of the same run can get past: a timeout, a conflict with a
 * concurrent attempt for the same row (the 409s in index.ts), and rate limiting.
 */
const RETRYABLE_CLIENT_STATUSES = new Set([408, 409, 425, 429]);

/**
 * Whether a retry of the same run attempt could succeed after this error. Unexpected errors
 * (undefined status: a thrown Error from a clone, a storage call or a timeout) and 5xx errors are
 * transient. Other 4xx errors are deterministic for this commit: an invalid config, an empty
 * submission, disallowed files, a closed deadline.
 */
export function isRetryableSubmissionError(errorStatus: number | undefined): boolean {
  if (errorStatus === undefined) return true;
  if (errorStatus >= 500) return true;
  return RETRYABLE_CLIENT_STATUSES.has(errorStatus);
}

/**
 * Whether the catch block deletes the submission this run inserted.
 *
 * The row is inserted inactive (is_active = false) and leased, so keeping it does not show a
 * graded submission to the student. A retry of the same (repository, sha, run_number, run_attempt)
 * reuses it, and that reuse is what keeps three things a new row would lose:
 *  - its ordinal, so a retried push A never lands after a newer push B;
 *  - its created_at, which the deadline check falls back to when there is no check run;
 *  - the submission_id on the workflow_run_error, which a successful retry clears.
 *
 * So the row is deleted only when a retry cannot succeed, and only when all of these hold:
 *  - this run inserted it (a reused row from an earlier attempt is never deleted here);
 *  - this run still holds its ingestion lease and the catch confirmed ownership
 *    (`submissionId` is still the leased id). The lease ends on completion and on the
 *    missing-required-files rejection, so an activated or deliberately recorded row is kept;
 *  - the error is terminal (see isRetryableSubmissionError).
 *
 * Keeping the row on retryable errors also keeps the staff_triggered flag a retry needs when
 * startCheckRun has already consumed the check run's triggered_by marker.
 */
export function shouldDeleteUnfinishedSubmission({
  createdSubmissionId,
  submissionId,
  leaseClaimed,
  leaseSubmissionId,
  errorStatus
}: {
  createdSubmissionId: number | undefined;
  submissionId: number | undefined;
  leaseClaimed: boolean;
  leaseSubmissionId: number | undefined;
  /** HTTP status of the thrown error, or undefined for an unexpected (non-HTTP) error. */
  errorStatus: number | undefined;
}): boolean {
  if (createdSubmissionId === undefined) return false;
  if (!leaseClaimed || leaseSubmissionId !== createdSubmissionId) return false;
  if (submissionId !== createdSubmissionId) return false;
  return !isRetryableSubmissionError(errorStatus);
}
