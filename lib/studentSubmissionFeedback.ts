import {
  getDisplayedGradingTotalForStudent,
  SubmissionReviewGradingDisplayFields
} from "@/lib/getDisplayedGradingTotalForStudent";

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

/**
 * When a submission was created relative to the active one. The submission history lets a student
 * reactivate an older submission, so a non-active submission can be newer than the active one.
 * `"other"` means there is no active submission to compare with.
 */
export type SubmissionRelationToActive = "active" | "earlier" | "newer" | "other";

export type GradedSubmissionSummary = {
  submissionId: number;
  ordinal: number;
  isActive: boolean;
  relationToActive: SubmissionRelationToActive;
  /**
   * Whether the grading review is released. False means the feedback is only released comments on
   * another review (a code walk), which the Grade tab does not show.
   */
  gradingReleased: boolean;
  /** Hand-graded total the student sees for this submission, or null when no score is released. */
  score: number | null;
  releasedAt: string | null;
};

export type AssignmentFeedbackSummary = {
  assignmentId: number;
  /** The assignment's point total, the denominator for a submission's grading score. */
  totalPoints: number | null;
  active: { submissionId: number; ordinal: number; hasFeedback: boolean; assignmentGroupId?: number | null } | null;
  /** Every submission with released feedback, newest first by creation time. */
  graded: GradedSubmissionSummary[];
  /**
   * The newest graded submission that is not the active one, if any. Despite the name, it can be
   * newer than the active submission; read `relationToActive` before calling it "earlier".
   */
  latestPriorGraded: GradedSubmissionSummary | null;
};

function isEmptyMap(value: unknown): boolean {
  return value == null || (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
}

/**
 * The grading total to show for a review. With a student, this is that student's total. Without one
 * (staff viewing a group submission whose profile_id is null), only an unsplit review has a single
 * total that applies to everyone; a split-graded review has no one score to show, so this is null.
 */
export function displayedGradingScore(
  review: SubmissionReviewGradingDisplayFields | null | undefined,
  privateProfileId: string | null | undefined
): number | null {
  if (!review) return null;
  if (privateProfileId) return getDisplayedGradingTotalForStudent(review, privateProfileId);
  if (isEmptyMap(review.per_student_grading_totals) && isEmptyMap(review.individual_scores)) {
    return typeof review.total_score === "number" && Number.isFinite(review.total_score) ? review.total_score : null;
  }
  return null;
}

/** The grading total to show for an RPC row, or null while its grading review is unreleased. */
function gradingScore(row: StudentSubmissionFeedbackRow, privateProfileId: string | null | undefined): number | null {
  if (!row.grading_review_released) return null;
  return displayedGradingScore(
    {
      total_score: row.grading_total_score,
      per_student_grading_totals: row.grading_per_student_grading_totals,
      individual_scores: row.grading_individual_scores
    },
    privateProfileId
  );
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
  // The active submission per assignment, so each graded row can say whether it came before or
  // after it. Rows are sorted newest first, so a row seen before the active one is newer.
  const activeByAssignment = new Map<number, StudentSubmissionFeedbackRow>();
  for (const row of sorted) {
    if (row.is_active && !activeByAssignment.has(row.assignment_id)) activeByAssignment.set(row.assignment_id, row);
  }
  const relationToActive = (row: StudentSubmissionFeedbackRow): SubmissionRelationToActive => {
    const active = activeByAssignment.get(row.assignment_id);
    if (!active) return "other";
    if (active.submission_id === row.submission_id) return "active";
    const order = compareTimestamps(row.created_at, active.created_at) || row.submission_id - active.submission_id;
    return order < 0 ? "earlier" : "newer";
  };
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
        hasFeedback: row.has_released_feedback,
        assignmentGroupId: row.assignment_group_id
      };
    }
    if (row.has_released_feedback) {
      const graded: GradedSubmissionSummary = {
        submissionId: row.submission_id,
        ordinal: row.ordinal,
        isActive: row.is_active,
        relationToActive: relationToActive(row),
        gradingReleased: row.grading_review_released,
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
 * How to refer to a non-active submission with feedback: "earlier" or "newer" when it can be
 * placed relative to the active submission, otherwise "other".
 */
export function otherSubmissionAdjective(submission: GradedSubmissionSummary): "earlier" | "newer" | "other" {
  return submission.relationToActive === "earlier" || submission.relationToActive === "newer"
    ? submission.relationToActive
    : "other";
}

/**
 * Feedback summary for a gradebook column, from the summaries of one student's assignments. Only a
 * column that reports on exactly one assignment gets one: a column calculated from several
 * assignments shows an aggregate score that belongs to no single submission.
 */
export function feedbackSummaryForColumn(
  summaries: Map<number, AssignmentFeedbackSummary> | undefined,
  assignmentIds: readonly number[]
): AssignmentFeedbackSummary | undefined {
  if (!summaries || assignmentIds.length !== 1) return undefined;
  return summaries.get(assignmentIds[0]);
}

/**
 * Where "View Submission" should point for a gradebook column. The feedback summary refreshes when a
 * student resubmits or changes the active submission, while the gradebook's submission map is only
 * loaded once, so the summary's active submission wins whenever there is one.
 */
export function activeSubmissionHref(
  courseId: number | string,
  feedback: AssignmentFeedbackSummary | undefined,
  fallback: string | null
): string | null {
  if (feedback?.active) return submissionHref(courseId, feedback.assignmentId, feedback.active.submissionId);
  return fallback;
}

/** What a gradebook cell is showing, as far as it decides whose score that is. */
export type DisplayedScoreProvenance = {
  /** A hypothetical What If value is shown. */
  showingWhatIf: boolean;
  /** An instructor's score override is shown. */
  showingOverride: boolean;
  /** The cell shows a numeric score, not a status such as "Submitted" or "Missing". */
  showingNumericScore: boolean;
  /** The column is calculated from other gradebook columns as well as the assignment. */
  dependsOnOtherColumns: boolean;
};

/**
 * Whether the score a gradebook cell shows is known to be the active submission's: a computed
 * numeric score from a column that reports on the assignment alone.
 */
export function displayedScoreIsActiveSubmissions(provenance: DisplayedScoreProvenance): boolean {
  return (
    !provenance.showingWhatIf &&
    !provenance.showingOverride &&
    provenance.showingNumericScore &&
    !provenance.dependsOnOtherColumns
  );
}

/**
 * Hover text for the gradebook indicator shown when a non-active submission has released
 * feedback. It says what the other submission received and, when the caller knows the shown score
 * is the active submission's, which submission the shown score belongs to.
 *
 * The RPC reports whether feedback was released, not whether grading happened, so an active
 * submission without released feedback is described as such rather than as ungraded.
 */
export function priorGradedSubmissionMessage(
  summary: AssignmentFeedbackSummary,
  { scoreIsActiveSubmissions = false }: { scoreIsActiveSubmissions?: boolean } = {}
): string | null {
  const prior = summary.latestPriorGraded;
  if (!prior) return null;
  // The submission's own point total, not the gradebook column's maximum: a column that depends on
  // an assignment can be scaled to a different maximum.
  const outOf = summary.totalPoints != null ? `/${summary.totalPoints}` : "";
  const which = `Your ${otherSubmissionAdjective(prior)} submission #${prior.ordinal}`;
  const priorPart =
    prior.score != null
      ? `${which} was graded ${prior.score}${outOf}, and its feedback is available.`
      : `${which} has feedback available.`;
  const active = summary.active;
  if (!active) return priorPart;
  let activePart: string | null;
  if (scoreIsActiveSubmissions) {
    activePart = active.hasFeedback
      ? `The score shown is for your active submission #${active.ordinal}.`
      : `The score shown is for your active submission #${active.ordinal}, which has no released feedback yet.`;
  } else {
    // The shown value may be an override, a What If value, a status, or a calculation over other
    // columns, so say nothing about it; the active submission's release state is still accurate.
    activePart = active.hasFeedback ? null : `Your active submission #${active.ordinal} has no released feedback yet.`;
  }
  return activePart ? `${priorPart} ${activePart}` : priorPart;
}
