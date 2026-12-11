import type { Database } from "@/utils/supabase/SupabaseTypes";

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
  grader_result_score: number | null;
  grader_result_max_score: number | null;
};

/** Denominator for a hand-grade total; "?" when the assignment has no points maximum set. */
export function formatPointsMaximum(totalPoints: number | null | undefined): string {
  return totalPoints == null ? "?" : String(totalPoints);
}

/**
 * Label for the student Assignments tab's "latest submission" cell. The RPC returns
 * `grading_total_score` only for a released grading review, so a non-null total is the release
 * signal; otherwise fall back to the autograder score.
 */
export function formatLatestSubmissionLabel(assignment: LatestSubmissionLabelInput): string {
  if (assignment.submission_id == null) {
    return "Have not submitted yet";
  }
  const ordinal = assignment.submission_ordinal ?? 0;
  if (assignment.grading_total_score != null) {
    return `#${ordinal} (${assignment.grading_total_score}/${formatPointsMaximum(assignment.total_points)})`;
  }
  const agScore = assignment.grader_result_score ?? 0;
  const agMax = assignment.grader_result_max_score ?? 0;
  return `#${ordinal} (${agScore}/${agMax})`;
}
