/**
 * Pure checks used by autograder-create-submission around the submission insert (#1288).
 *
 * - autograderSetupProblem: run before create_submission_with_ingestion_lease, so a push to an
 *   assignment whose autograder is not set up is rejected without inserting a submissions row.
 * - shouldDeleteUnfinishedSubmission: decides, in the handler's catch, whether the submission
 *   this run inserted is deleted rather than left inactive and ingestion_pending.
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
 * Whether the catch block deletes the submission this run inserted.
 *
 * Deleted when all of these hold:
 *  - this run inserted it (a reused row from an earlier attempt is never deleted here);
 *  - this run still holds its ingestion lease and the catch confirmed ownership
 *    (`submissionId` is still the leased id). The lease ends on completion and on the
 *    missing-required-files rejection, so an activated or deliberately recorded row is kept;
 *  - the row does not carry a staff authorization a retry needs. startCheckRun consumes the check
 *    run's triggered_by marker once the row exists, and the row's staff_triggered flag is then the
 *    only record of it. A retry of the same run attempt reuses the row and keeps the bypass. So a
 *    row authorized only by that marker is kept when the error is retryable (not a 4xx), as
 *    before #1288. A terminal 4xx error deletes it: a retry would fail the same way.
 */
export function shouldDeleteUnfinishedSubmission({
  createdSubmissionId,
  submissionId,
  leaseClaimed,
  leaseSubmissionId,
  authorizedOnlyByConsumedTrigger,
  errorStatus
}: {
  createdSubmissionId: number | undefined;
  submissionId: number | undefined;
  leaseClaimed: boolean;
  leaseSubmissionId: number | undefined;
  authorizedOnlyByConsumedTrigger: boolean;
  /** HTTP status of the thrown error, or undefined for an unexpected (non-HTTP) error. */
  errorStatus: number | undefined;
}): boolean {
  if (createdSubmissionId === undefined) return false;
  if (!leaseClaimed || leaseSubmissionId !== createdSubmissionId) return false;
  if (submissionId !== createdSubmissionId) return false;
  const terminal = errorStatus !== undefined && errorStatus >= 400 && errorStatus < 500;
  if (authorizedOnlyByConsumedTrigger && !terminal) return false;
  return true;
}
