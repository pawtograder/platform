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
  assignment_total_points: number | null;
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
  /** The assignment's point total, the denominator for a submission's grading score. */
  totalPoints: number | null;
  active: { submissionId: number; ordinal: number; hasFeedback: boolean } | null;
  /** Every submission with released feedback, newest first by creation time. */
  graded: GradedSubmissionSummary[];
  /** The newest graded submission that is not the active one, if any. */
  latestPriorGraded: GradedSubmissionSummary | null;
};

function isEmptyMap(value: unknown): boolean {
  return value == null || (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
}

/**
 * The grading total to show. With a student, this is that student's total. Without one (staff
 * viewing a group submission whose profile_id is null), only an unsplit review has a single total
 * that applies to everyone; a split-graded review has no one score to show.
 */
function gradingScore(row: StudentSubmissionFeedbackRow, privateProfileId: string | null | undefined): number | null {
  if (!row.grading_review_released) return null;
  const review = {
    total_score: row.grading_total_score,
    per_student_grading_totals: row.grading_per_student_grading_totals,
    individual_scores: row.grading_individual_scores
  };
  if (privateProfileId) return getDisplayedGradingTotalForStudent(review, privateProfileId);
  if (isEmptyMap(review.per_student_grading_totals) && isEmptyMap(review.individual_scores)) {
    return typeof review.total_score === "number" && Number.isFinite(review.total_score) ? review.total_score : null;
  }
  return null;
}

/**
 * Compares two timestamptz strings at microsecond precision. `Date.parse` keeps only milliseconds,
 * which would let this order disagree with the RPC's `ORDER BY created_at` for two submissions
 * created in the same millisecond.
 */
function compareTimestamps(a: string, b: string): number {
  const ms = Date.parse(a) - Date.parse(b);
  if (ms !== 0) return ms;
  return subMillisecondMicros(a) - subMillisecondMicros(b);
}

function subMillisecondMicros(ts: string): number {
  const fraction = /\.(\d+)/.exec(ts)?.[1] ?? "";
  return Number(fraction.padEnd(6, "0").slice(3, 6));
}

/** Groups RPC rows by assignment for one student. */
export function summarizeStudentSubmissionFeedback(
  rows: StudentSubmissionFeedbackRow[],
  privateProfileId: string | null | undefined
): Map<number, AssignmentFeedbackSummary> {
  const byAssignment = new Map<number, AssignmentFeedbackSummary>();
  // Newest first by creation time: individual and group submissions keep separate ordinal
  // counters, so ordinal does not order a history that mixes the two.
  const sorted = [...rows].sort(
    (a, b) =>
      a.assignment_id - b.assignment_id ||
      compareTimestamps(b.created_at, a.created_at) ||
      b.submission_id - a.submission_id
  );
  for (const row of sorted) {
    let summary = byAssignment.get(row.assignment_id);
    if (!summary) {
      summary = {
        assignmentId: row.assignment_id,
        totalPoints: row.assignment_total_points == null ? null : Number(row.assignment_total_points),
        active: null,
        graded: [],
        latestPriorGraded: null
      };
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
        score: gradingScore(row, privateProfileId),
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
  { showingWhatIf = false }: { showingWhatIf?: boolean } = {}
): string | null {
  const prior = summary.latestPriorGraded;
  if (!prior) return null;
  // The submission's own point total, not the gradebook column's maximum: a column that depends on
  // an assignment can be scaled to a different maximum.
  const outOf = summary.totalPoints != null ? `/${summary.totalPoints}` : "";
  const priorPart =
    prior.score != null
      ? `Your earlier submission #${prior.ordinal} was graded ${prior.score}${outOf}, and its feedback is available.`
      : `Your earlier submission #${prior.ordinal} has feedback available.`;
  const active = summary.active;
  // A What If value is hypothetical, so the shown score is not the active submission's.
  if (!active || showingWhatIf) return priorPart;
  const activePart = active.hasFeedback
    ? `The score shown is for your active submission #${active.ordinal}.`
    : `The score shown is for your active submission #${active.ordinal}, which has not been graded yet.`;
  return `${priorPart} ${activePart}`;
}
