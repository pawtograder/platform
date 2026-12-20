import type { Database } from "@/utils/supabase/SupabaseTypes";
import { assignmentHasNoAutograder } from "@/lib/assignmentAutograder";

export type AssignmentsForStudentDashboard =
  Database["public"]["Functions"]["get_assignments_for_student_dashboard"]["Returns"][number];

/**
 * Whether a submission's hand-grading total should be shown in the submission lists.
 *
 * Releasing a review is the staff action that publishes the grade: the gradebook and the
 * dashboard RPC both key on `released`. Staff may release a review without marking it complete
 * (the release button warns but allows it), so gating on `completed_at` alone showed students
 * "Pending" or the autograder-only 0/0 while their gradebook already held the hand grade.
 * `completed_at` is kept so staff, who also see unreleased reviews, still get the total once
 * grading is done.
 */
export function shouldShowGradingTotal<T extends { released?: boolean | null; completed_at?: string | null }>(
  review: T | null | undefined
): review is T {
  return Boolean(review && (review.released || review.completed_at));
}

/**
 * The fields `formatLatestSubmissionLabel` reads, with the nullability the RPC really has. The
 * generated RPC return type marks columns from its LEFT JOINs (e.g. `submission_id`) as non-null,
 * but they are NULL when the student has not submitted.
 */
export type LatestSubmissionLabelInput = {
  submission_id: number | null;
  submission_ordinal: number | null;
  total_points: number | null;
  grading_total_score: number | null;
  grader_result_id?: number | null;
  grader_result_score: number | null;
  grader_result_max_score: number | null;
  has_autograder?: boolean | null;
  repo_mode?: string | null;
  submission_mode?: string | null;
  assignment_type?: string | null;
};

/** Denominator for a hand-grade total; "?" when the assignment has no points maximum set. */
export function formatPointsMaximum(totalPoints: number | null | undefined): string {
  return totalPoints == null ? "?" : String(totalPoints);
}

/**
 * Label for the student Assignments tab's "latest submission" cell.
 *
 * Precedence:
 * 1. No submission -> "Have not submitted yet".
 * 2. Released grading review (`grading_total_score != null`, including 0) -> `#n (score/total_points)`.
 * 3. Recorded autograder result (including a genuine 0/max) -> `#n (score/max)`.
 * 4. Otherwise (ungraded manual submission or absent autograder result) -> `#n (Pending)`.
 */
export function formatLatestSubmissionLabel(assignment: LatestSubmissionLabelInput): string {
  if (assignment.submission_id == null) {
    return "Have not submitted yet";
  }
  const ordinal = assignment.submission_ordinal ?? 0;
  if (assignment.grading_total_score != null) {
    return `#${ordinal} (${assignment.grading_total_score}/${formatPointsMaximum(assignment.total_points)})`;
  }
  const hasGraderResult =
    assignment.grader_result_score != null &&
    assignment.grader_result_max_score != null &&
    (assignment.grader_result_id === undefined || assignment.grader_result_id != null);
  if (hasGraderResult) {
    // A no-autograder assignment or free-response-only quiz (whose quiz_autograde creates
    // an empty 0/0 grader_results shell regardless of repo_mode/has_autograder defaults)
    // should still read Pending when there are 0 automated points, while preserving
    // genuine 0/N scores (e.g. 0/10).
    if (
      (assignmentHasNoAutograder(assignment) || assignment.assignment_type === "quiz") &&
      assignment.grader_result_score === 0 &&
      assignment.grader_result_max_score === 0
    ) {
      return `#${ordinal} (Pending)`;
    }
    return `#${ordinal} (${assignment.grader_result_score}/${assignment.grader_result_max_score})`;
  }
  return `#${ordinal} (Pending)`;
}
