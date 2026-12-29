import type { Assignment, Submission } from "@/utils/supabase/DatabaseTypes";

/**
 * Why a submission has nothing for a grader to look at:
 *
 * - `no_files`: no submission files at all. A manual stub from "Grade anyway" or Bulk Assign
 *   (`submitted_via = 'manual'`), or an upload that never finished.
 * - `starter_code`: files that match the assignment's handout (`is_empty_submission`, set at
 *   ingestion by comparing against the recorded handout file hashes).
 */
export type EmptySubmissionKind = "no_files" | "starter_code";

/**
 * Classifies the submission being graded, or returns null when it has student work. Assignments
 * with `repo_mode = 'no_submission'` are graded with no artifact by design, so they never count.
 * Returns null while the files are not loaded (`submission_files` undefined).
 */
export function emptySubmissionKind(
  submission: Pick<Submission, "is_empty_submission"> & { submission_files?: readonly unknown[] | null },
  assignment: Pick<Assignment, "repo_mode">
): EmptySubmissionKind | null {
  if (assignment.repo_mode === "no_submission") return null;
  if (Array.isArray(submission.submission_files) && submission.submission_files.length === 0) return "no_files";
  if (submission.is_empty_submission) return "starter_code";
  return null;
}

/** Banner text for graders (#1290). Deduct-from-total criteria give an empty submission full credit. */
export function emptySubmissionGraderNotice(kind: EmptySubmissionKind): { title: string; body: string } {
  return {
    title: kind === "no_files" ? "This submission has no files." : "This submission matches the starter code.",
    body: "There is no student work to grade. Deduct from total criteria start at full credit, so apply the rubric's “No submission” check (or the deductions that zero those criteria) before completing the review."
  };
}
