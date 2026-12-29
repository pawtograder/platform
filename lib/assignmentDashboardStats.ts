/**
 * Pure helpers powering the instructor assignment dashboard: grading-progress
 * counts, score histograms, and section/lab filtering. Kept free of React so
 * they can be unit-tested directly.
 */

/** The filter value meaning "no section/lab filter". */
export const ALL_SECTIONS_FILTER = "all";

export type GradingStatusRow = {
  completed_at?: string | null;
  // In submissions_with_grades_for_assignment_nice this is a timestamp (release time),
  // not a boolean — so "released" means a non-null/truthy value.
  released?: boolean | string | null;
};

export type GradingCounts = {
  total: number;
  graded: number;
  released: number;
  notReleased: number;
};

/** Count total / graded (completed) / released / not-released submissions. */
export function computeGradingCounts(rows: readonly GradingStatusRow[]): GradingCounts {
  const total = rows.length;
  const graded = rows.filter((r) => r.completed_at != null).length;
  const released = rows.filter((r) => Boolean(r.released)).length;
  return { total, graded, released, notReleased: total - released };
}

export type HistogramBin = { name: string; value: number };

export type AutograderScoreRow = {
  activesubmissionid?: number | null;
  autograder_score?: number | null;
  is_placeholder?: boolean | null;
  grader_sha?: string | null;
  grader_action_sha?: string | null;
  sha?: string | null;
};

export type EffectiveAutograderScoreOptions = {
  noAutograder: boolean;
  assignmentType?: string | null;
  /**
   * Optional per-submission `grader_results.max_score` lookup for in-app quizzes
   * (`assignmentType === "quiz"`). `quiz_autograde` inserts a 0/0 `grader_results` row even
   * on free-response-only quizzes; `max_score > 0` distinguishes objective quizzes (including
   * genuine 0/N scores) from free-response-only ones without requiring a schema change.
   */
  graderMaxScoreBySubmissionId?: ReadonlyMap<number, number | null>;
};

/**
 * Resolve a roster row's autograder score for statistics, histograms, and table display.
 *
 * Returns `null` (excluded from `computeScoreStats` / `buildScoreHistogram` and displayed as
 * absent/N/A) when:
 * - the student has no active submission (`activesubmissionid == null`),
 * - the active submission is a "Grade anyway" manual placeholder (`is_placeholder === true`),
 *   whose `submission_reviews.total_autograde_score` defaults to numeric `0` despite no
 *   autograder ever running (#1057), or
 * - the assignment has no autograder (`noAutograder === true`) and the row has no historical
 *   Actions autograder metadata (`grader_sha` / `grader_action_sha`).
 *
 * Real autograded results are preserved, including:
 * - In-app objective quiz submissions (`assignmentType === "quiz"` and `sha === "quiz"` with
 *   confirmed `grader_results.max_score > 0`): `quiz_submit` writes `submitted_via = 'manual'`
 *   (setting `is_placeholder = true` in the view) and runs `quiz_autograde` without Git SHAs,
 *   while free-response-only quizzes (`max_score === 0`), unavailable/failed lookups, and
 *   "Grade anyway" placeholders (`sha = null`) remain excluded so stats are never biased.
 * - Genuine numeric zero scores on autograded submissions.
 */
export function effectiveAutograderScore(
  row: AutograderScoreRow,
  options: boolean | EffectiveAutograderScoreOptions
): number | null {
  const { noAutograder, assignmentType, graderMaxScoreBySubmissionId } =
    typeof options === "boolean"
      ? { noAutograder: options, assignmentType: undefined, graderMaxScoreBySubmissionId: undefined }
      : options;
  if (row.activesubmissionid == null) return null;
  const isSubmittedQuizAttempt = assignmentType === "quiz" && row.sha === "quiz";
  if (isSubmittedQuizAttempt) {
    const score =
      typeof row.autograder_score === "number" && Number.isFinite(row.autograder_score) ? row.autograder_score : null;
    if (score === null) return null;
    const maxScore = graderMaxScoreBySubmissionId?.get(row.activesubmissionid);
    // Require confirmed max_score > 0: if the lookup is pending or failed, returning
    // `score > 0 ? score : null` would drop genuine zeros and silently bias the mean upward.
    return maxScore != null && maxScore > 0 ? score : null;
  }
  if (row.is_placeholder) return null;
  if (noAutograder) {
    // Prefer explicit grader_results presence from the dashboard lookup when provided;
    // autograder-submit-feedback allows null grader_sha / grader_action_sha, so Git SHA
    // metadata is only a fallback when no lookup map was supplied.
    const hasRecordedGraderResult =
      graderMaxScoreBySubmissionId !== undefined
        ? graderMaxScoreBySubmissionId.has(row.activesubmissionid)
        : Boolean(row.grader_sha && row.grader_sha.trim().length > 0) ||
          Boolean(row.grader_action_sha && row.grader_action_sha.trim().length > 0);
    if (!hasRecordedGraderResult) return null;
  }
  return typeof row.autograder_score === "number" && Number.isFinite(row.autograder_score)
    ? row.autograder_score
    : null;
}

/** Bucket scores into rounded-integer bins, sorted ascending. Ignores missing values. */
export function buildScoreHistogram(values: readonly (number | null | undefined)[]): HistogramBin[] {
  const buckets = new Map<number, number>();
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const rounded = Math.round(value);
    buckets.set(rounded, (buckets.get(rounded) ?? 0) + 1);
  }
  return Array.from(buckets.entries())
    .sort(([a], [b]) => a - b)
    .map(([score, count]) => ({ name: String(score), value: count }));
}

export type SectionRow = {
  class_section_name?: string | null;
  lab_section_name?: string | null;
};

export type SectionOptions = {
  classSections: string[];
  labSections: string[];
};

/** Distinct, sorted class-section and lab-section names present in the rows. */
export function collectSectionOptions(rows: readonly SectionRow[]): SectionOptions {
  const classSet = new Set<string>();
  const labSet = new Set<string>();
  for (const row of rows) {
    if (row.class_section_name) classSet.add(row.class_section_name);
    if (row.lab_section_name) labSet.add(row.lab_section_name);
  }
  return {
    classSections: Array.from(classSet).sort(),
    labSections: Array.from(labSet).sort()
  };
}

/**
 * Filter rows by a section selector. The selector is either `ALL_SECTIONS_FILTER`
 * or a `"class:<name>"` / `"lab:<name>"` string. Section names may themselves
 * contain ":" so only the first colon is treated as the delimiter.
 */
export function filterRowsBySection<T extends SectionRow>(rows: readonly T[], filter: string): readonly T[] {
  if (filter === ALL_SECTIONS_FILTER) return rows;
  const delimiterIndex = filter.indexOf(":");
  if (delimiterIndex === -1) return rows;
  const kind = filter.slice(0, delimiterIndex);
  const name = filter.slice(delimiterIndex + 1);
  if (kind === "class") return rows.filter((r) => r.class_section_name === name);
  if (kind === "lab") return rows.filter((r) => r.lab_section_name === name);
  return rows;
}
