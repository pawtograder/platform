import type { RubricReviewRound } from "@/utils/supabase/DatabaseTypes";

/**
 * Assignment foreign-key columns linking canonical rubrics per review round.
 * Matches the keeper order used by the `rubrics_assignment_id_review_round_key`
 * partial unique index in `20261229120200_rubric_round_uniqueness_and_comment_points_source.sql`.
 */
export type AssignmentRubricLinks = {
  grading_rubric_id?: number | null;
  self_review_rubric_id?: number | null;
  meta_grading_rubric_id?: number | null;
};

/**
 * Returns the rubric ID linked on the assignment for the given review round, if any.
 */
export function getLinkedRubricIdForRound(
  assignment: AssignmentRubricLinks | null | undefined,
  reviewRound: RubricReviewRound
): number | null {
  if (!assignment) return null;
  switch (reviewRound) {
    case "grading-review":
      return assignment.grading_rubric_id ?? null;
    case "self-review":
      return assignment.self_review_rubric_id ?? null;
    case "meta-grading-review":
      return assignment.meta_grading_rubric_id ?? null;
    default:
      return null;
  }
}

/**
 * Selects the canonical rubric for `(assignment, reviewRound)` when legacy duplicate
 * rubrics exist for the same round.
 *
 * Selection order matches the migration's keeper order:
 *  1. The matching rubric whose `id` equals the assignment's linked rubric ID for `reviewRound`
 *     (`grading_rubric_id`, `self_review_rubric_id`, or `meta_grading_rubric_id`).
 *  2. Otherwise, the oldest matching rubric (lowest `id`).
 */
export function pickPreferredRubricForRound<T extends { id: number; review_round: RubricReviewRound | null }>(
  rubrics: readonly T[] | null | undefined,
  assignment: AssignmentRubricLinks | null | undefined,
  reviewRound: RubricReviewRound
): T | undefined {
  if (!rubrics || rubrics.length === 0) return undefined;
  const matching = rubrics.filter((r) => r.review_round === reviewRound);
  if (matching.length === 0) return undefined;

  const linkedId = getLinkedRubricIdForRound(assignment, reviewRound);
  if (linkedId != null) {
    const linked = matching.find((r) => r.id === linkedId);
    if (linked) return linked;
  }

  return matching.reduce((oldest, candidate) => (candidate.id < oldest.id ? candidate : oldest));
}
