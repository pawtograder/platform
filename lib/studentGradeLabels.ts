import type { Database } from "@/utils/supabase/SupabaseTypes";
import { type AssignmentAutograderShape, assignmentHasNoAutograder } from "@/lib/assignmentAutograder";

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

/** Shown to students in place of a hand-grading total until the grading review is released (#1201). */
export const MANUAL_GRADING_PENDING = "Manual grading pending";

export type ManualGradingShape = {
  total_points?: number | null;
  /** `undefined` means the caller does not know; `null` means the assignment sets no autograder points. */
  autograder_points?: number | null;
} & AssignmentAutograderShape;

/**
 * Whether the assignment has hand-grading points: `total_points` minus `autograder_points` is
 * positive. When `autograder_points` is unknown (`undefined`), or null on an assignment that does
 * have an autograder, the split is unknown and this returns false, as the submission page's
 * Grading Summary does.
 *
 * A rubric made only of penalty-only criteria has no hand-grading points, so it gets no
 * "manual grading pending" note even though releasing it can lower the score.
 */
export function assignmentHasManualGrading(assignment: ManualGradingShape | null | undefined): boolean {
  if (!assignment || assignment.total_points == null || assignment.autograder_points === undefined) {
    return false;
  }
  if (assignment.autograder_points === null && !assignmentHasNoAutograder(assignment)) {
    return false;
  }
  return assignment.total_points - (assignment.autograder_points ?? 0) > 0;
}

/**
 * Whether a hand-grading total is provisional: the assignment has hand grading and its grading
 * review is not released. Students never see such a total (RLS and the dashboard RPC withhold
 * unreleased reviews); staff see it marked as provisional.
 *
 * Every rubric mode counts: a deduct-from-total criterion starts at full credit, so before the
 * grader deducts anything the live total includes points the student has not earned yet (#1201).
 */
export function isGradingTotalProvisional(
  review: { released?: boolean | null } | null | undefined,
  assignment: ManualGradingShape | null | undefined
): boolean {
  return assignmentHasManualGrading(assignment) && !review?.released;
}

/**
 * The "Total Score" cell on the student's assignment page. A student sees a hand-grading total
 * only once its review is released; until then the cell says manual grading is pending (the
 * autograder score has its own column). Staff keep the `shouldShowGradingTotal` rule, which also
 * shows a completed review, and an unreleased total gets " (provisional)".
 */
export function formatSubmissionTotalCell(params: {
  review: { released?: boolean | null; completed_at?: string | null } | null | undefined;
  /** The total to show for this viewer, e.g. from getDisplayedGradingTotalForStudent. */
  displayedTotal: number | null | undefined;
  totalPoints: number | null | undefined;
  viewerIsStaff: boolean;
  isActive: boolean;
  isNotGraded: boolean;
  assignment: ManualGradingShape | null | undefined;
}): string {
  const { review, displayedTotal, totalPoints, viewerIsStaff, isActive, isNotGraded, assignment } = params;
  const showTotal = viewerIsStaff ? shouldShowGradingTotal(review) : Boolean(review?.released);
  if (showTotal) {
    const label = `${displayedTotal ?? "—"}/${formatPointsMaximum(totalPoints)}`;
    return viewerIsStaff && isGradingTotalProvisional(review, assignment) ? `${label} (provisional)` : label;
  }
  if (isActive) {
    return assignmentHasManualGrading(assignment) ? MANUAL_GRADING_PENDING : "Pending";
  }
  return isNotGraded ? "Not for grading" : "—";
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
  /** From the RPC; omitted means unknown, and the label then adds no "manual grading pending" note. */
  autograder_points?: number | null;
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
 *
 * When the assignment has hand-grading points (`assignmentHasManualGrading`), cases 3 and 4 say
 * so: `#n (score/max autograder, manual grading pending)` and `#n (Manual grading pending)`. The
 * RPC withholds an unreleased review, so no rubric points reach this label before release, in any
 * rubric mode (#1201).
 */
export function formatLatestSubmissionLabel(assignment: LatestSubmissionLabelInput): string {
  if (assignment.submission_id == null) {
    return "Have not submitted yet";
  }
  const ordinal = assignment.submission_ordinal ?? 0;
  const pendingLabel = assignmentHasManualGrading(assignment) ? MANUAL_GRADING_PENDING : "Pending";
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
      return `#${ordinal} (${pendingLabel})`;
    }
    const autograderLabel = `${assignment.grader_result_score}/${assignment.grader_result_max_score}`;
    return pendingLabel === MANUAL_GRADING_PENDING
      ? `#${ordinal} (${autograderLabel} autograder, ${MANUAL_GRADING_PENDING.toLowerCase()})`
      : `#${ordinal} (${autograderLabel})`;
  }
  return `#${ordinal} (${pendingLabel})`;
}
