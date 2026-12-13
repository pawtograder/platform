/**
 * Pure helpers for showing one grade target's slice of a grading review, mirroring the per-student
 * branch of `_submission_review_recompute_scores` (see
 * supabase/migrations/20260811120000_restore_per_student_tweaks_in_recompute.sql):
 *   - shared parts (neither individual-grading nor assign-to-student) count every comment for everyone;
 *   - individual-grading parts count only comments targeted at that student;
 *   - assign-to-student parts count every comment on the part, for the assigned student only.
 * These helpers decide what to show; the authoritative numbers stay in the DB.
 */

export type RubricPartMode = {
  id: number;
  is_individual_grading?: boolean | null;
  is_assign_to_student?: boolean | null;
};

/** How a criterion's comments relate to the student being viewed. */
export type CriterionScope =
  /** The criterion belongs to another student (assign-to-student part). Not shown, not counted. */
  | { kind: "excluded" }
  /** Every comment on the criterion counts (shared part, own assigned part, or aggregate view). */
  | { kind: "all_comments" }
  /** Only comments targeted at `target` count (individual-grading part). */
  | { kind: "targeted_comments"; target: string };

/**
 * Which student's slice the hand-grading panel shows, or null for the aggregate (whole-review) view.
 * A student sees their own slice. Staff see the submitter's slice on a non-group submission, and the
 * aggregate on a group submission, matching the "Overall Score" (`total_score`) the submission
 * layout shows staff when there is no single student to pick.
 */
export function resolveHandGradingTarget(input: {
  isStaffViewer: boolean;
  viewerProfileId: string | null | undefined;
  submissionProfileId: string | null | undefined;
  isGroupSubmission: boolean;
}): string | null {
  if (!input.isStaffViewer) return input.viewerProfileId ?? null;
  if (!input.isGroupSubmission) return input.submissionProfileId ?? null;
  return null;
}

/**
 * The student an assign-to-student part belongs to. An unassigned part on a non-group submission
 * belongs to the submitter; on a group submission it belongs to nobody.
 */
export function assignToStudentPartOwner(
  partId: number,
  assignments: unknown,
  isGroupSubmission: boolean,
  submissionProfileId: string | null | undefined
): string | null {
  if (assignments && typeof assignments === "object" && !Array.isArray(assignments)) {
    const v = (assignments as Record<string, unknown>)[String(partId)];
    if (typeof v === "string" && v !== "") return v;
  }
  return isGroupSubmission ? null : (submissionProfileId ?? null);
}

export function criterionScopeForTarget(input: {
  part: RubricPartMode | null | undefined;
  target: string | null;
  assignments: unknown;
  isGroupSubmission: boolean;
  submissionProfileId: string | null | undefined;
}): CriterionScope {
  const { part, target } = input;
  if (!part || target == null) return { kind: "all_comments" };
  if (part.is_individual_grading) return { kind: "targeted_comments", target };
  if (part.is_assign_to_student) {
    const owner = assignToStudentPartOwner(
      part.id,
      input.assignments,
      input.isGroupSubmission,
      input.submissionProfileId
    );
    return owner === target ? { kind: "all_comments" } : { kind: "excluded" };
  }
  return { kind: "all_comments" };
}

/**
 * Whether a comment shows under a criterion scope. On a non-group submission an untargeted comment
 * on an individual-grading part can only be about the submitter, so it is shown too (comments made
 * before such parts were targeted at the submitter carry a null target).
 */
export function commentInScope(
  comment: { target_student_profile_id?: string | null },
  scope: CriterionScope,
  isGroupSubmission: boolean
): boolean {
  switch (scope.kind) {
    case "excluded":
      return false;
    case "all_comments":
      return true;
    case "targeted_comments":
      return (
        comment.target_student_profile_id === scope.target ||
        (!isGroupSubmission && comment.target_student_profile_id == null)
      );
  }
}

/**
 * The hand-grading panel's earned / maximum, over the criteria the score SQL counts for the student
 * being viewed: those with at least one check (the SQL joins rubric_checks) and not excluded (another
 * student's assign-to-student part). Visibility does not narrow the sum: the DB headline counts
 * criteria whose checks are hidden from the viewer, so the maximum must too, or the panel can show
 * more earned than possible. `anyVisible` still reports whether there is anything to show.
 */
export function scopedHandGradingTotals(
  criteria: { scope: CriterionScope; visible: boolean; hasChecks: boolean; earned: number; max: number }[]
): { totalEarned: number; totalMax: number; anyVisible: boolean } {
  let totalEarned = 0;
  let totalMax = 0;
  let anyVisible = false;
  for (const c of criteria) {
    if (c.visible) anyVisible = true;
    if (c.scope.kind === "excluded" || !c.hasChecks) continue;
    totalEarned += c.earned;
    totalMax += c.max;
  }
  return { totalEarned: round2(totalEarned), totalMax: round2(totalMax), anyVisible };
}

function finiteNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function numberMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const n = finiteNumber(v);
    if (n !== null) out[k] = n;
  }
  return out;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type HandGradingReviewFields = {
  total_score: number | null;
  total_autograde_score?: number | null;
  tweak?: number | null;
  per_student_tweaks?: unknown;
  per_student_grading_totals?: unknown;
  per_student_grading_shared_base?: number | null;
  individual_scores?: unknown;
  completed_at?: string | null;
  released?: boolean | null;
};

/** Which stored score the displayed total for a grade target comes from. */
export type GradeLedgerSource =
  /** The student's per_student_grading_totals line: shared base + their slice + their tweak. */
  | "per_student_line"
  /** A legacy individual_scores slice: hand grading only, no autograde and no tweaks. */
  | "individual_slice"
  /** The review's total_score: autograde + all hand grading + shared tweak + every per-student tweak. */
  | "total_score";

/**
 * The displayed total for one grade target and the ledger terms it is made of. The terms always add
 * up to the total (auto + hand + tweak + individualTweak, with auto null counted as 0), because all
 * of them are taken from the same stored score:
 *   - per_student_line: the student's autograde, shared tweak and own per-student tweak; hand
 *     grading is the rest of the line.
 *   - individual_slice: the slice is hand grading alone, so there is no autograder or adjustment
 *     term (auto is null). The gradebook reads the same slice in this case.
 *   - total_score: total_score carries every per-student tweak, so individualTweak is their sum
 *     even when a single student is viewed.
 * Because the stored totals are capped and floored, so is `hand`; it is the remainder that makes the
 * ledger add up.
 */
export type GradeLedgerBreakdown = {
  source: GradeLedgerSource;
  total: number;
  auto: number | null;
  hand: number;
  tweak: number;
  individualTweak: number;
};

/**
 * Picks the score source for `target` (null = aggregate) in the order the gradebook uses
 * (per_student_grading_totals, then individual_scores, then total_score) and derives every ledger
 * term from that one choice. `autoEarned` is the autograder amount the caller shows; it defaults to
 * the review's total_autograde_score.
 */
export function gradeLedgerBreakdownFromReview(
  review: HandGradingReviewFields | null | undefined,
  target: string | null,
  autoEarned?: number | null
): GradeLedgerBreakdown | null {
  if (!review) return null;
  const perStudentTweaks = numberMap(review.per_student_tweaks);
  if (target != null) {
    const line = numberMap(review.per_student_grading_totals)[target];
    if (line !== undefined) {
      const auto = finiteNumber(autoEarned) ?? finiteNumber(review.total_autograde_score) ?? 0;
      const tweak = finiteNumber(review.tweak) ?? 0;
      const individualTweak = perStudentTweaks[target] ?? 0;
      return {
        source: "per_student_line",
        total: line,
        auto,
        hand: round2(line - auto - tweak - individualTweak),
        tweak,
        individualTweak
      };
    }
    const individual = numberMap(review.individual_scores)[target];
    if (individual !== undefined) {
      return {
        source: "individual_slice",
        total: individual,
        auto: null,
        hand: round2(individual),
        tweak: 0,
        individualTweak: 0
      };
    }
  }
  const total = finiteNumber(review.total_score);
  if (total === null) return null;
  const auto = finiteNumber(autoEarned) ?? finiteNumber(review.total_autograde_score) ?? 0;
  const tweak = finiteNumber(review.tweak) ?? 0;
  const individualTweak = round2(Object.values(perStudentTweaks).reduce((x, y) => x + y, 0));
  return {
    source: "total_score",
    total,
    auto,
    hand: round2(total - auto - tweak - individualTweak),
    tweak,
    individualTweak
  };
}

/** The hand-grading term of gradeLedgerBreakdownFromReview. */
export function handGradingContributionFromReview(
  review: HandGradingReviewFields | null | undefined,
  target: string | null,
  autoEarned?: number | null
): number | null {
  return gradeLedgerBreakdownFromReview(review, target, autoEarned)?.hand ?? null;
}

/**
 * Whether the review's stored score was never computed. submissions_after_insert_hook creates a
 * review with total_score = 0, not null, so a stored 0 alone does not mean "computed zero".
 *
 * - Split rubric (an individual-grading or assign-to-student part): every recompute stores
 *   per_student_grading_shared_base and per-student lines, so neither being present (nor a legacy
 *   individual_scores map) means no recompute ran yet.
 * - Other rubrics: no column marks a recompute. The review counts as uncomputed while it is not
 *   completed or released and every stored input is still the insert hook's value (0 score, no
 *   autograde, no tweak, no per-student tweak). Any applied comment or autograde result triggers a
 *   recompute, so a computed zero with this shape means the criteria are worth 0 too.
 */
export function isReviewScoreUncomputed(
  review: HandGradingReviewFields | null | undefined,
  isSplitRubric: boolean
): boolean {
  if (!review) return false;
  if (isSplitRubric) {
    return (
      review.per_student_grading_shared_base == null &&
      review.per_student_grading_totals == null &&
      review.individual_scores == null
    );
  }
  if (review.completed_at != null || review.released) return false;
  return (
    (finiteNumber(review.total_score) ?? 0) === 0 &&
    (finiteNumber(review.total_autograde_score) ?? 0) === 0 &&
    (finiteNumber(review.tweak) ?? 0) === 0 &&
    Object.keys(numberMap(review.per_student_tweaks)).length === 0
  );
}

/**
 * The hand-grading headline: the stored score's hand term, so autograde, tweaks, the cap and the
 * 0 floor match the gradebook. Before the first recompute the stored score is the insert hook's
 * placeholder, so the per-criterion sum (`calculatedEarned`) is shown instead.
 */
export function handGradingHeadline(input: {
  review: HandGradingReviewFields | null | undefined;
  target: string | null;
  isSplitRubric: boolean;
  calculatedEarned: number;
}): number {
  const { review, target, isSplitRubric, calculatedEarned } = input;
  if (isReviewScoreUncomputed(review, isSplitRubric)) return calculatedEarned;
  return handGradingContributionFromReview(review, target) ?? calculatedEarned;
}

/** The total of gradeLedgerBreakdownFromReview: the number the gradebook shows for `target`. */
export function displayedTotalForTarget(
  review: HandGradingReviewFields | null | undefined,
  target: string | null
): number | null {
  return gradeLedgerBreakdownFromReview(review, target)?.total ?? null;
}

/**
 * Whether a per-student line was reduced by the assignment cap: only when the rubric caps, the line
 * sits at the assignment total, and its uncapped components (shared base + individual slice +
 * per-student tweak) exceed it. A negative tweak or the 0 floor also make the line smaller than its
 * parts, so "line < parts" alone is not evidence of capping.
 */
export function isPerStudentLineCapped(input: {
  capsToAssignmentPoints: boolean | null | undefined;
  line: number;
  maxPoints: number | null | undefined;
  sharedBase: number | null | undefined;
  individual: number;
  perStudentTweak: number;
}): boolean {
  const { capsToAssignmentPoints, line, maxPoints, sharedBase } = input;
  if (!capsToAssignmentPoints || maxPoints == null || sharedBase == null) return false;
  if (Math.abs(line - maxPoints) > 1e-6) return false;
  return sharedBase + input.individual + input.perStudentTweak > maxPoints + 1e-6;
}
