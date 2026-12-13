/** The URL param that remembers which review assignment Full Rubric left, for the way back. */
export const RETURN_REVIEW_ASSIGNMENT_PARAM = "return_review_assignment_id";

/**
 * The search params after a grader toggles between their assigned review and the full rubric.
 *
 * Leaving for the full rubric drops `review_assignment_id` (an active assignment restricts the
 * sidebar to its parts) but remembers it in `return_review_assignment_id`, so returning restores
 * the exact assignment the grader came from, even a completed one picked in the review picker.
 * Without a remembered one that still belongs to this submission, returning falls back to an
 * incomplete assignment, if any.
 */
export function ignoreAssignedReviewParams(
  current: URLSearchParams,
  ignore: boolean,
  {
    activeReviewAssignmentId,
    myAssignedReviews
  }: {
    activeReviewAssignmentId: number | undefined;
    myAssignedReviews: readonly { id: number; completed_at: string | null }[];
  }
): URLSearchParams {
  const params = new URLSearchParams(current.toString());
  if (ignore) {
    params.set("ignore_review", "true");
    params.delete("review_assignment_id");
    if (activeReviewAssignmentId !== undefined) {
      params.set(RETURN_REVIEW_ASSIGNMENT_PARAM, String(activeReviewAssignmentId));
    } else {
      params.delete(RETURN_REVIEW_ASSIGNMENT_PARAM);
    }
    return params;
  }
  params.delete("ignore_review");
  const rememberedId = Number(params.get(RETURN_REVIEW_ASSIGNMENT_PARAM));
  params.delete(RETURN_REVIEW_ASSIGNMENT_PARAM);
  const restore =
    myAssignedReviews.find((r) => r.id === rememberedId) ?? myAssignedReviews.find((r) => !r.completed_at);
  if (restore) {
    params.set("review_assignment_id", String(restore.id));
    params.delete("selected_review_id");
  }
  return params;
}
