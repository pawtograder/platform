import {
  dedupeIncompleteValues,
  type IncompleteValuesAdvice
} from "@/supabase/functions/gradebook-column-recalculate/expression/shared";

/**
 * The incomplete-values advice to show for a column on the student What-If page.
 *
 * `simulated` comes from `GradebookWhatIfController.getWhatIfIncompleteValues`: `undefined` when
 * the column does not reflect any hypothetical value, `null` when it was simulated and nothing is
 * missing. A simulated value, `null` included, replaces the stored advice; only an unsimulated
 * column falls back to `stored`. Repeated entries (one per dependency path) are collapsed, and
 * advice that lists nothing comes back as `null`.
 */
export function resolveDisplayedIncompleteValues(
  simulated: IncompleteValuesAdvice | null | undefined,
  stored: IncompleteValuesAdvice | null | undefined
): IncompleteValuesAdvice | null {
  const advice = dedupeIncompleteValues(simulated === undefined ? stored : simulated);
  if (!advice) return null;
  const hasEntries =
    (advice.missing?.gradebook_columns?.length ?? 0) > 0 || (advice.not_released?.gradebook_columns?.length ?? 0) > 0;
  return hasEntries ? advice : null;
}
