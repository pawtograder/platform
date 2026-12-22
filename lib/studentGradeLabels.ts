import type { Database } from "@/utils/supabase/SupabaseTypes";
import { type AssignmentAutograderShape, assignmentHasNoAutograder } from "@/lib/assignmentAutograder";
import { graderResultsHasAutograderTestsOrOutput } from "@/lib/submissionHasGraderOutput";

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

export type RecordedAutograderScoreInput = {
  /** When present, `null` means there is no grader_results row. */
  id?: number | null;
  score: number | null | undefined;
  max_score: number | null | undefined;
  /** The next four are known only when the caller loaded the full grader_results row. */
  errors?: unknown;
  grader_result_tests?: unknown[] | null;
  lint_output?: string | null;
  grader_result_output?: unknown[] | null;
};

/**
 * Whether a grader_results row holds a real autograder score that student pages may show, for
 * example 25/50 or a genuine 0/10. Not a score:
 * - a row without both a score and a max score;
 * - a placeholder that sets only `errors` when a workflow ended without a grader run (it still
 *   gets the default max_score), per graderResultsHasAutograderTestsOrOutput;
 * - the empty 0/0 shell that quiz_autograde creates on a no-autograder assignment or a quiz.
 * A score-only row, with no tests or output, still counts.
 */
export function hasRecordedAutograderScore(
  result: RecordedAutograderScoreInput | null | undefined,
  assignment: AssignmentAutograderShape | null | undefined
): boolean {
  if (!result || result.id === null || result.score == null || result.max_score == null) {
    return false;
  }
  if (result.errors != null && !graderResultsHasAutograderTestsOrOutput(result)) {
    return false;
  }
  if (
    (assignmentHasNoAutograder(assignment) || assignment?.assignment_type === "quiz") &&
    result.score === 0 &&
    result.max_score === 0
  ) {
    return false;
  }
  return true;
}

/**
 * Whether a hand-grading total is provisional: the assignment has hand grading (a grading rubric
 * with checks, from useAssignmentIdsWithHandGrading) and its grading review is not released.
 * Students never see such a total (RLS and the dashboard RPC withhold unreleased reviews); staff
 * see it marked as provisional.
 *
 * Every rubric mode counts. A deduct-from-total criterion starts at full credit, so before the
 * grader deducts anything the live total includes points the student has not earned yet; a
 * penalty-only criterion can still lower the total (#1201).
 */
export function isGradingTotalProvisional(
  review: { released?: boolean | null } | null | undefined,
  hasHandGrading: boolean | undefined
): boolean {
  return hasHandGrading === true && !review?.released;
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
  /** From useAssignmentIdsWithHandGrading; `undefined` while loading. */
  hasHandGrading: boolean | undefined;
}): string {
  const { review, displayedTotal, totalPoints, viewerIsStaff, isActive, isNotGraded, hasHandGrading } = params;
  const showTotal = viewerIsStaff ? shouldShowGradingTotal(review) : Boolean(review?.released);
  if (showTotal) {
    const label = `${displayedTotal ?? "—"}/${formatPointsMaximum(totalPoints)}`;
    return viewerIsStaff && isGradingTotalProvisional(review, hasHandGrading) ? `${label} (provisional)` : label;
  }
  if (isActive) {
    return hasHandGrading ? MANUAL_GRADING_PENDING : "Pending";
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
  /** From useAssignmentIdsWithHandGrading; omitted means unknown, and the label adds no note. */
  has_hand_grading?: boolean;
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
 * When the assignment has hand grading (`has_hand_grading`), cases 3 and 4 say so: `#n (score/max autograder, manual grading pending)` and `#n (Manual grading pending)`. The
 * RPC withholds an unreleased review, so no rubric points reach this label before release, in any
 * rubric mode (#1201).
 */
export function formatLatestSubmissionLabel(assignment: LatestSubmissionLabelInput): string {
  if (assignment.submission_id == null) {
    return "Have not submitted yet";
  }
  const ordinal = assignment.submission_ordinal ?? 0;
  const pendingLabel = assignment.has_hand_grading ? MANUAL_GRADING_PENDING : "Pending";
  if (assignment.grading_total_score != null) {
    return `#${ordinal} (${assignment.grading_total_score}/${formatPointsMaximum(assignment.total_points)})`;
  }
  if (
    hasRecordedAutograderScore(
      {
        id: assignment.grader_result_id,
        score: assignment.grader_result_score,
        max_score: assignment.grader_result_max_score
      },
      assignment
    )
  ) {
    const autograderLabel = `${assignment.grader_result_score}/${assignment.grader_result_max_score}`;
    return assignment.has_hand_grading
      ? `#${ordinal} (${autograderLabel} autograder, ${MANUAL_GRADING_PENDING.toLowerCase()})`
      : `#${ordinal} (${autograderLabel})`;
  }
  return `#${ordinal} (${pendingLabel})`;
}
