import type { Database } from "@/utils/supabase/SupabaseTypes";

/**
 * Where a rubric comment's points came from (#1403). Stored in `points_source` on
 * submission_comments, submission_file_comments and submission_artifact_comments.
 *
 *  - `check`: the check's fallback points (`rubric_checks.points`). These follow a later change to
 *    the fallback: update_rubric_full_with_report copies the new fallback onto them.
 *  - `option`: one of the check's `data.options`. These keep their points when the fallback changes.
 *  - `custom`: a person set them (an exam check's points box, a score edit, a regrade). Also kept.
 */
export type RubricCommentPointsSource = Database["public"]["Enums"]["rubric_comment_points_source"];

/**
 * The source to send with a comment the grading UI writes.
 *
 * The database trigger `set_rubric_comment_points_source` infers the source when it is not sent,
 * and corrects a stated one that does not match the row. It cannot tell an option apart from the
 * fallback when they are worth the same, so the UI states it: when the grader picked an option,
 * the comment is option-sourced even if the option is worth the fallback.
 *
 * Points the grader typed are `custom` even when they equal the fallback or an option: a typed 5 on
 * a check whose fallback is 5 is still a hand-set score and must not follow a later fallback
 * change. Forms with a points box pass `manuallyEdited` when the grader edited it after the last
 * automatic fill (from the check or a picked option).
 *
 * Returns `undefined` (leave it to the trigger) when the comment has no rubric check or no points.
 *
 * @param checkPoints - the check's fallback points (`rubric_checks.points`)
 * @param points - the points the comment is written with
 * @param optionPoints - the points of the option the grader picked, if they picked one
 * @param manuallyEdited - the grader typed the points after the form last filled them in
 */
export function rubricCommentPointsSource({
  hasCheck,
  checkPoints,
  points,
  optionPoints,
  manuallyEdited = false
}: {
  hasCheck: boolean;
  checkPoints: number | null | undefined;
  points: number | null | undefined;
  optionPoints?: number | null;
  manuallyEdited?: boolean;
}): RubricCommentPointsSource | undefined {
  if (!hasCheck || points === null || points === undefined) return undefined;
  if (manuallyEdited) return "custom";
  if (optionPoints !== null && optionPoints !== undefined && points === optionPoints) return "option";
  if (checkPoints !== null && checkPoints !== undefined && points === checkPoints) return "check";
  return "custom";
}
