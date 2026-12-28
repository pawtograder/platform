export type IncompleteValuesAdvice = {
  missing?: {
    gradebook_columns?: string[];
  };
  not_released?: {
    gradebook_columns?: string[];
  };
};

export type ExpressionContextWithIncompleteValues = {
  incomplete_values: IncompleteValuesAdvice | null;
};

export type GradebookColumnDependencyValue = {
  score: number | null;
  score_override: number | null;
  is_missing?: boolean | null;
  is_excused?: boolean | null;
  column_slug: string;
  incomplete_values?: unknown | null;
  /**
   * gradebook_columns.optional_for_completeness. When true, a blank, missing or unreleased score
   * in this column never makes the dependent column incomplete, and neither does anything this
   * column was itself waiting on.
   */
  optional_for_completeness?: boolean | null;
};

/** True when a dependency's own completeness must not propagate to the column that reads it. */
export function isOptionalForCompleteness(value: { optional_for_completeness?: boolean | null } | null | undefined) {
  return value?.optional_for_completeness === true;
}

function ensureMissingColumns(context: ExpressionContextWithIncompleteValues): string[] {
  if (!context.incomplete_values) {
    context.incomplete_values = {
      missing: {
        gradebook_columns: []
      }
    };
  }
  if (!context.incomplete_values.missing) {
    context.incomplete_values.missing = {
      gradebook_columns: []
    };
  }
  if (!context.incomplete_values.missing.gradebook_columns) {
    context.incomplete_values.missing.gradebook_columns = [];
  }
  return context.incomplete_values.missing.gradebook_columns;
}

function extractNestedMissingColumns(incompleteValues: unknown): string[] {
  if (!incompleteValues || typeof incompleteValues !== "object" || !("missing" in incompleteValues)) {
    return [];
  }
  const missing = (incompleteValues as { missing?: { gradebook_columns?: string[] } }).missing;
  return missing?.gradebook_columns ?? [];
}

/**
 * Ground-truth behavior for missing dependency propagation.
 * This logic mirrors the edge-function dependency source implementation.
 */
export function pushMissingDependenciesToContext(
  context: ExpressionContextWithIncompleteValues,
  valueOrValues: GradebookColumnDependencyValue | GradebookColumnDependencyValue[] | undefined | null
): void {
  const values = Array.isArray(valueOrValues) ? valueOrValues : [valueOrValues];
  for (const value of values) {
    if (!value || value.is_excused || isOptionalForCompleteness(value)) continue;

    if (value.is_missing || (value.score === null && value.score_override === null)) {
      ensureMissingColumns(context).push(value.column_slug);
    }

    const nestedMissing = extractNestedMissingColumns(value.incomplete_values);
    if (nestedMissing.length > 0) {
      ensureMissingColumns(context).push(...nestedMissing);
    }
  }
}

/**
 * Mirrors edge-function behavior: if a persisted score_override exists,
 * use it as the effective score regardless of an override candidate value.
 */
export function pickPreferredGradebookValue<T extends GradebookColumnDependencyValue>(
  overrideValue: T | undefined,
  baseValue: T | undefined
): T | undefined {
  if (overrideValue && baseValue && baseValue.score_override !== null && baseValue.score_override !== undefined) {
    return {
      ...baseValue,
      score: baseValue.score_override
    };
  }
  return overrideValue ?? baseValue;
}

export function dedupeIncompleteValues(
  incompleteValues: IncompleteValuesAdvice | null | undefined
): IncompleteValuesAdvice | null | undefined {
  if (!incompleteValues) return incompleteValues;

  const dedupe = (arr?: string[]) => (arr ? [...new Set(arr)] : arr);
  return {
    ...incompleteValues,
    missing: incompleteValues.missing
      ? {
          ...incompleteValues.missing,
          gradebook_columns: dedupe(incompleteValues.missing.gradebook_columns)
        }
      : incompleteValues.missing,
    not_released: incompleteValues.not_released
      ? {
          ...incompleteValues.not_released,
          gradebook_columns: dedupe(incompleteValues.not_released.gradebook_columns)
        }
      : incompleteValues.not_released
  };
}

/**
 * What `is_released(...)` reports for one stored cell: true only for a released cell of a normal
 * (manual or imported) column. A staff-only column is hidden from students whatever its flag says,
 * and a calculated column's `released` flag is bookkeeping (an assignment column sets it from
 * `!is_missing`), not something the student sees, so both read as not released. Staff and student
 * calculations therefore take the same branch.
 */
export function cellReleasedToStudent(
  released: boolean | null | undefined,
  column: { score_expression?: string | null; instructor_only?: boolean | null } | null | undefined
): boolean {
  if (!column || column.instructor_only || column.score_expression) return false;
  return released === true;
}

/**
 * Pure release check for an assignment round: a round is "released" to the student exactly when
 * the public (student-visible) score for that round is present. Unreleased rounds are omitted from
 * `scores_by_round_public`, so an undefined/missing public value means not-yet-released.
 */
export function assignmentRoundReleased(
  publicByRound: Record<string, number | undefined> | undefined,
  round: string
): boolean {
  return !!publicByRound && publicByRound[round] !== undefined;
}
