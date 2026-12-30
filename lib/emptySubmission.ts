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
 * Classifies the submission being graded, or returns null when it has student work. Only code
 * assignments count: quizzes and surveys keep their answers in `submission_artifacts` with no
 * submission files, and a paper exam's scanned pages arrive by batch upload with the OCR result in an
 * artifact, so zero files says nothing about whether the student did the work. Code assignments
 * with `repo_mode = 'no_submission'` are graded with no artifact by design, so they never count
 * either. Returns null while the files are not loaded (`submission_files` undefined).
 *
 * `artifactCount` is the number of `submission_artifacts` rows. A code submission with no files can
 * still carry artifacts (for example from `submissions artifacts import`), and those are work a
 * grader can look at, so such a submission is not `no_files`. It is still `starter_code` when
 * ingestion set `is_empty_submission`.
 */
export function emptySubmissionKind(
  submission: Pick<Submission, "is_empty_submission"> & { submission_files?: readonly unknown[] | null },
  assignment: Pick<Assignment, "repo_mode"> & Partial<Pick<Assignment, "assignment_type">>,
  { artifactCount = 0 }: { artifactCount?: number } = {}
): EmptySubmissionKind | null {
  if ((assignment.assignment_type ?? "code") !== "code") return null;
  if (assignment.repo_mode === "no_submission") return null;
  if (Array.isArray(submission.submission_files) && submission.submission_files.length === 0 && artifactCount === 0)
    return "no_files";
  if (submission.is_empty_submission) return "starter_code";
  return null;
}

/**
 * Banner text for graders (#1290). Deduct-from-total criteria give an empty submission full credit.
 * A "No submission" penalty-only check offsets those points at the review/part total level without
 * changing each individual criterion's displayed score, and split or mandatory-check rubrics may
 * have more than one penalty check to apply. For `starter_code`, `is_empty_submission` only
 * compares configured `submissionFiles` globs against the handout (and artifacts or unconfigured
 * files may still exist), so the wording is conditional rather than asserting there is nothing to
 * grade.
 */
export function emptySubmissionGraderNotice(kind: EmptySubmissionKind): { title: string; body: string } {
  const lead =
    kind === "no_files"
      ? "There is no student work to grade, but every Deduct from total criterion starts at full credit, so this submission keeps those points until you remove them."
      : "The submitted files match the starter code. If there is no other student work to grade (such as imported artifacts or unconfigured files), remember that every Deduct from total criterion starts at full credit, so this submission keeps those points until you remove them.";
  return {
    title: kind === "no_files" ? "This submission has no files." : "This submission matches the starter code.",
    body: `${lead} Apply the rubric's “No submission” penalty check(s) if it has any (a split rubric may have one per assigned part, alongside any required checks), then check the manual score total — a penalty-only check offsets the total without changing each criterion's displayed score, so don't deduct the same points twice. If no penalty check exists, or manual credit still remains, apply deductions until the manual score total is 0, then complete the review.`
  };
}
