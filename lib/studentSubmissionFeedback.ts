import { getDisplayedGradingTotalForStudent } from "@/lib/getDisplayedGradingTotalForStudent";

/**
 * One row of `get_student_submission_feedback`: a student's active submission for an assignment, or
 * any of their submissions with feedback released to them. Grading score fields are null unless the
 * grading review is released.
 */
export type StudentSubmissionFeedbackRow = {
  submission_id: number;
  assignment_id: number;
  assignment_group_id: number | null;
  ordinal: number;
  is_active: boolean;
  created_at: string;
  grading_review_released: boolean;
  grading_released_at: string | null;
  grading_total_score: number | null;
  grading_per_student_grading_totals: unknown;
  grading_individual_scores: unknown;
  has_released_feedback: boolean;
};

export type GradedSubmissionSummary = {
  submissionId: number;
  ordinal: number;
  isActive: boolean;
  /** Hand-graded total the student sees for this submission, or null when no score is released. */
  score: number | null;
  releasedAt: string | null;
};

export type AssignmentFeedbackSummary = {
  assignmentId: number;
  active: { submissionId: number; ordinal: number; hasFeedback: boolean } | null;
  /** Every submission with released feedback, newest (highest ordinal) first. */
  graded: GradedSubmissionSummary[];
  /** The newest graded submission that is not the active one, if any. */
  latestPriorGraded: GradedSubmissionSummary | null;
};

/** Groups RPC rows by assignment for one student. */
export function summarizeStudentSubmissionFeedback(
  rows: StudentSubmissionFeedbackRow[],
  privateProfileId: string | null | undefined
): Map<number, AssignmentFeedbackSummary> {
  const byAssignment = new Map<number, AssignmentFeedbackSummary>();
  const sorted = [...rows].sort((a, b) => a.assignment_id - b.assignment_id || b.ordinal - a.ordinal);
  for (const row of sorted) {
    let summary = byAssignment.get(row.assignment_id);
    if (!summary) {
      summary = { assignmentId: row.assignment_id, active: null, graded: [], latestPriorGraded: null };
      byAssignment.set(row.assignment_id, summary);
    }
    if (row.is_active && !summary.active) {
      summary.active = {
        submissionId: row.submission_id,
        ordinal: row.ordinal,
        hasFeedback: row.has_released_feedback
      };
    }
    if (row.has_released_feedback) {
      const graded: GradedSubmissionSummary = {
        submissionId: row.submission_id,
        ordinal: row.ordinal,
        isActive: row.is_active,
        score: row.grading_review_released
          ? getDisplayedGradingTotalForStudent(
              {
                total_score: row.grading_total_score,
                per_student_grading_totals: row.grading_per_student_grading_totals,
                individual_scores: row.grading_individual_scores
              },
              privateProfileId
            )
          : null,
        releasedAt: row.grading_released_at
      };
      summary.graded.push(graded);
      if (!row.is_active && !summary.latestPriorGraded) {
        summary.latestPriorGraded = graded;
      }
    }
  }
  return byAssignment;
}

/** Student-facing (or staff grading) URL for a submission. */
export function submissionHref(
  courseId: number | string,
  assignmentId: number,
  submissionId: number,
  graderInterface = false
): string {
  return graderInterface
    ? `/course/${courseId}/grade/assignments/${assignmentId}/submissions/${submissionId}`
    : `/course/${courseId}/assignments/${assignmentId}/submissions/${submissionId}`;
}

/**
 * Hover text for the gradebook indicator shown when an earlier (non-active) submission has
 * released feedback. The gradebook score always comes from the active submission, so the text says
 * which submission the shown score belongs to and what the earlier one received.
 */
export function priorGradedSubmissionMessage(
  summary: AssignmentFeedbackSummary,
  maxScore: number | null | undefined
): string | null {
  const prior = summary.latestPriorGraded;
  if (!prior) return null;
  const outOf = maxScore != null ? `/${maxScore}` : "";
  const priorPart =
    prior.score != null
      ? `Your earlier submission #${prior.ordinal} was graded ${prior.score}${outOf}, and its feedback is available.`
      : `Your earlier submission #${prior.ordinal} has feedback available.`;
  const active = summary.active;
  if (!active) return priorPart;
  const activePart = active.hasFeedback
    ? `The score shown is for your active submission #${active.ordinal}.`
    : `The score shown is for your active submission #${active.ordinal}, which has not been graded yet.`;
  return `${priorPart} ${activePart}`;
}
