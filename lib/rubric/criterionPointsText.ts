/**
 * The text beside a criterion's name in the rubric sidebar.
 *
 * Staff get the running tally of the applied checks, including in the rubric editor's preview.
 * Additive shows the raw applied sum *uncapped* on purpose, so a grader sees over-cap adjustments
 * (e.g. a +100 regrade tweak → "120.5/20"); the cap is applied only when the score is computed.
 *
 * A student (or staff viewing as one) with no review to tally, because the grade is not released,
 * gets what the criterion is worth: a tally there read as full credit on every deduct-from-total
 * criterion before anyone had graded (#1201). Until the submission's reviews have loaded, that is
 * not known yet, so the text is empty rather than flashing the worth before a released tally.
 */
export function criterionPointsText(params: {
  totalPoints: number | null | undefined;
  isAdditive: boolean | null | undefined;
  isDeductionOnly: boolean | null | undefined;
  /** Sum of the points on the applied checks. */
  appliedPoints: number;
  hasReview: boolean;
  viewerIsStaff: boolean;
  reviewsLoaded: boolean;
}): string {
  const { totalPoints, appliedPoints } = params;
  if (!totalPoints) {
    return "";
  }
  if (!params.hasReview && !params.viewerIsStaff) {
    if (!params.reviewsLoaded) {
      return "";
    }
    return params.isDeductionOnly ? `up to -${totalPoints} pts` : `${totalPoints} pts`;
  }
  if (params.isDeductionOnly) {
    return `-${appliedPoints}/${totalPoints}`;
  }
  if (params.isAdditive) {
    return `${appliedPoints}/${totalPoints}`;
  }
  // Floor the earned tally at 0 so an over-deduction doesn't render a spurious negative
  // (mirrors the non-additive floor in _submission_review_recompute_scores).
  return `${Math.max(totalPoints - appliedPoints, 0)}/${totalPoints}`;
}
