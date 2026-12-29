import type { Database } from "@/utils/supabase/SupabaseTypes";
import { type AssignmentAutograderShape, assignmentHasNoAutograder } from "@/lib/assignmentAutograder";
import { graderResultIndicatesFailure } from "@/lib/graderResultStatus";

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
  /** grader_results.errors, as the Grade tab loads it. */
  errors?: unknown;
  /**
   * Whether the run failed, already decided from `errors` by the same rule in SQL: the dashboard
   * RPC's `grader_run_failed`, which returns no errors payload. Takes precedence over `errors`.
   */
  run_failed?: boolean | null;
};

/**
 * Whether a grader_results row holds a real autograder score that student pages may show, for
 * example 25/50 or a genuine 0/10. The student dashboard and the Grade tab both call this, with
 * the same `errors` value. Not a score:
 * - a row without both a score and a max score;
 * - a failed run: `errors` holds a failure (graderResultIndicatesFailure), as on the placeholder
 *   that missingGraderResult.ts writes with score 0 and the default max_score of 100. The
 *   assignment page shows such a run as "Error";
 * - the empty 0/0 shell that quiz_autograde creates on a no-autograder assignment or a quiz.
 * A score-only row, with no tests or output, still counts, and so does a preserved result whose
 * `errors` carries only the `is_warning: true` marker.
 */
export function hasRecordedAutograderScore(
  result: RecordedAutograderScoreInput | null | undefined,
  assignment: AssignmentAutograderShape | null | undefined
): boolean {
  if (!result || result.id === null || result.score == null || result.max_score == null) {
    return false;
  }
  if (result.run_failed ?? graderResultIndicatesFailure(result.errors)) {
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

/** The submission fields that say whether it is the one being graded. */
export type SubmissionGradingState = {
  is_active?: boolean | null;
  is_not_graded?: boolean | null;
};

/**
 * Whether this submission is the one hand grading applies to: the active submission. A
 * #NOT-GRADED submission is never graded, and an older submission is no longer graded.
 */
function isSubmissionBeingGraded(submission: SubmissionGradingState | null | undefined): boolean {
  return submission?.is_active === true && submission.is_not_graded !== true;
}

/**
 * Whether the Grade tab says "manual grading pending": the viewer is a student (or staff viewing
 * as one), the assignment has hand grading, the grade is not released, and this is the active
 * submission (#1201). The note is written to the student ("until your grade is released"), so staff
 * never get it.
 */
export function showsManualGradingPending(params: {
  /** From useIsGraderOrInstructor, which is false while staff view as a student. */
  viewerIsStaff: boolean;
  released: boolean;
  /** From useAssignmentIdsWithHandGrading; `undefined` while loading. */
  hasHandGrading: boolean | undefined;
  submission: SubmissionGradingState | null | undefined;
}): boolean {
  return (
    !params.viewerIsStaff &&
    !params.released &&
    params.hasHandGrading === true &&
    isSubmissionBeingGraded(params.submission)
  );
}

/**
 * Whether a hand-grading total is provisional: the assignment has hand grading (a grading rubric
 * with checks, from useAssignmentIdsWithHandGrading), the submission is the active one, and its
 * grading review is not released.
 * Students never see such a total (RLS and the dashboard RPC withhold unreleased reviews); staff
 * see it marked as provisional.
 *
 * Every rubric mode counts. A deduct-from-total criterion starts at full credit, so before the
 * grader deducts anything the live total includes points the student has not earned yet; a
 * penalty-only criterion can still lower the total (#1201).
 */
export function isGradingTotalProvisional(
  review: { released?: boolean | null } | null | undefined,
  hasHandGrading: boolean | undefined,
  submission: SubmissionGradingState | null | undefined
): boolean {
  return hasHandGrading === true && !review?.released && isSubmissionBeingGraded(submission);
}

/**
 * Whether an Assignment Home total gets the staff "Provisional" badge: there is a total and it is
 * provisional (isGradingTotalProvisional). In obfuscated grades mode it is hidden with the score
 * itself, so it does not reveal who has a grade, unless that student's grade has been revealed.
 */
export function showsProvisionalTotalBadge(params: {
  displayedTotal: number | null;
  review: { released?: boolean | null } | null | undefined;
  hasHandGrading: boolean | undefined;
  isActive: boolean;
  isObfuscated: boolean;
  /** From useCanShowGradeFor; false when the row has no student to reveal. */
  canShowGradeFor: boolean;
}): boolean {
  return (
    params.displayedTotal != null &&
    isGradingTotalProvisional(params.review, params.hasHandGrading, { is_active: params.isActive }) &&
    (!params.isObfuscated || params.canShowGradeFor)
  );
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
    return viewerIsStaff &&
      isGradingTotalProvisional(review, hasHandGrading, { is_active: isActive, is_not_graded: isNotGraded })
      ? `${label} (provisional)`
      : label;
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
  /** The RPC falls back to the newest submission when none is active (e.g. only #NOT-GRADED ones). */
  submission_is_active: boolean | null;
  total_points: number | null;
  grading_total_score: number | null;
  grader_result_id?: number | null;
  grader_result_score: number | null;
  grader_result_max_score: number | null;
  /** From the RPC: graderResultIndicatesFailure on grader_results.errors, computed in SQL. */
  grader_run_failed?: boolean | null;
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
 * 3. Failed autograder run (`grader_run_failed`) -> `#n (Error)`, as Submission History reads it.
 * 4. Recorded autograder result (including a genuine 0/max) -> `#n (score/max)`.
 * 5. Otherwise (ungraded manual submission or absent autograder result) -> `#n (Pending)`.
 *
 * When the assignment has hand grading (`has_hand_grading`) and the submission is the active one,
 * cases 3 to 5 say so: `#n (autograder error, manual grading pending)`,
 * `#n (score/max autograder, manual grading pending)` and `#n (Manual grading pending)`. The RPC withholds an unreleased review, so no rubric points reach
 * this label before release, in any rubric mode (#1201).
 */
export function formatLatestSubmissionLabel(assignment: LatestSubmissionLabelInput): string {
  if (assignment.submission_id == null) {
    return "Have not submitted yet";
  }
  const ordinal = assignment.submission_ordinal ?? 0;
  const manualGradingPending = assignment.has_hand_grading === true && assignment.submission_is_active === true;
  const pendingLabel = manualGradingPending ? MANUAL_GRADING_PENDING : "Pending";
  if (assignment.grading_total_score != null) {
    return `#${ordinal} (${assignment.grading_total_score}/${formatPointsMaximum(assignment.total_points)})`;
  }
  if (assignment.grader_run_failed === true) {
    return manualGradingPending
      ? `#${ordinal} (autograder error, ${MANUAL_GRADING_PENDING.toLowerCase()})`
      : `#${ordinal} (Error)`;
  }
  if (
    hasRecordedAutograderScore(
      {
        id: assignment.grader_result_id,
        score: assignment.grader_result_score,
        max_score: assignment.grader_result_max_score,
        run_failed: assignment.grader_run_failed
      },
      assignment
    )
  ) {
    const autograderLabel = `${assignment.grader_result_score}/${assignment.grader_result_max_score}`;
    return manualGradingPending
      ? `#${ordinal} (${autograderLabel} autograder, ${MANUAL_GRADING_PENDING.toLowerCase()})`
      : `#${ordinal} (${autograderLabel})`;
  }
  return `#${ordinal} (${pendingLabel})`;
}
