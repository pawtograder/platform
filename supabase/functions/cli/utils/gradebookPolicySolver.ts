/**
 * Pure, zero-dependency grading policy solver and canonical TypeScript types.
 *
 * Shared across Next.js UI (`lib/gradebookGradingPolicy.ts`), Jest unit tests,
 * and Supabase Edge Functions (Deno, which has no Zod dependency) so simulation,
 * CLI testing, and browser evaluation execute the exact same solver code.
 *
 * Design record: docs/adr/gradebook-ladders-and-scales.md.
 */
import {
  BUILTIN_TRIAGE_FILTER_IDS,
  INSTRUCTOR_POLICY_COLUMN_IDS,
  SCALE_TONES,
  slugMatchesPattern,
  validateColumnScale,
  type ScaleTone
} from "./gradebookPolicyValidation.ts";

export { BUILTIN_TRIAGE_FILTER_IDS, INSTRUCTOR_POLICY_COLUMN_IDS, SCALE_TONES };
export type { ScaleTone };

/** Tones of a prescription: the scale tones, plus `bonus` for a modifier that lifts a grade. */
export type PrescriptionTone = ScaleTone | "bonus";

export type ModifierState = "earned" | "available" | "forfeited";
export type ProjectionMode = "assume_available" | "base_only";
export type InstructorPolicyColumnId = (typeof INSTRUCTOR_POLICY_COLUMN_IDS)[number];
export type BuiltinTriageFilterId = (typeof BUILTIN_TRIAGE_FILTER_IDS)[number];

export type GradebookColumnScaleEntry = {
  value: number;
  label: string;
  short_label?: string;
  tone: ScaleTone;
};

export type GradebookColumnScaleV1 = {
  version: 1;
  entries: GradebookColumnScaleEntry[];
};

/** The scale, or null when there is none or it is invalid. For display code that must not throw. */
export function columnScaleOrNull(raw: unknown): GradebookColumnScaleV1 | null {
  if (raw === null || raw === undefined) return null;
  const res = validateColumnScale(raw);
  return res.valid ? res.value : null;
}

export function hasUnequalDropWeights(req: { drop_lowest?: number; items: { weight: number }[] }): boolean {
  return (req.drop_lowest ?? 0) > 0 && req.items.some((item) => item.weight !== req.items[0].weight);
}

/**
 * The entry a score shows. An exact match wins; otherwise the entry with the highest value at or
 * below the score, which is what `customLabel(score, [...])` returns for breakpoints listed from
 * highest to lowest. A score below every entry, or no score, has no entry.
 */
export function resolveScaleEntry(
  scale: GradebookColumnScaleV1 | null | undefined,
  score: number | null | undefined
): GradebookColumnScaleEntry | null {
  if (!scale || score === null || score === undefined || Number.isNaN(score)) return null;
  const exact = scale.entries.find((e) => e.value === score);
  if (exact) return exact;
  let best: GradebookColumnScaleEntry | null = null;
  for (const entry of scale.entries) {
    if (entry.value <= score && (best === null || entry.value > best.value)) best = entry;
  }
  return best;
}

export type GradebookThresholdV1 = {
  op: ">=" | "==" | "<=";
  value: number;
};

export type GradebookCountAtLeastRequirementV1 = {
  kind: "count_at_least";
  label?: string;
  targets: string[];
  threshold: GradebookThresholdV1;
  min_count: number;
  retake_budget_id?: string;
};

export type GradebookSharedGroupV1 = {
  label: string;
  slugs: string[];
  fail_op: "==" | "<=";
  fail_value: number;
};

export type GradebookCountAtMostRequirementV1 = {
  kind: "count_at_most";
  label?: string;
  targets: string[];
  shared_groups?: GradebookSharedGroupV1[];
  threshold: GradebookThresholdV1;
  max_count: number;
  retake_budget_id?: string;
};

export type GradebookWeightedAvgAtLeastRequirementV1 = {
  kind: "weighted_avg_at_least";
  label?: string;
  items: { slug: string; weight: number }[];
  drop_lowest?: number;
  min_pct: number;
  rounding?: "none" | "nearest";
  dimension_id?: string;
};

export type GradebookWeightedSumAtLeastRequirementV1 = {
  kind: "weighted_sum_at_least";
  label?: string;
  terms: {
    slug: string;
    points: number;
    when?: { op: ">=" | "=="; value: number };
  }[];
  min_total: number;
  dimension_id?: string;
};

export type GradebookRequirementV1 =
  | GradebookCountAtLeastRequirementV1
  | GradebookCountAtMostRequirementV1
  | GradebookWeightedAvgAtLeastRequirementV1
  | GradebookWeightedSumAtLeastRequirementV1;

type GradebookModifierBaseV1 = {
  id: string;
  label: string;
  description?: string;
  source_column_slug: string;
};

export type GradebookBonusStepModifierV1 = GradebookModifierBaseV1 & {
  kind: "bonus_step";
  steps: number;
  max_grade?: string;
  earned_op?: "==" | ">=" | ">";
  earned_value: number;
  rounding?: "none" | "nearest";
  available_value?: number;
  forfeited_value?: number;
};

export type GradebookBonusDimensionModifierV1 = GradebookModifierBaseV1 & {
  kind: "bonus_dimension";
  target_dimension_id: string;
  delta: number;
  earned_op?: "==" | ">=" | ">";
  earned_value: number;
  rounding?: "none" | "nearest";
  available_value?: number;
  forfeited_value?: number;
};

export type GradebookRescueModifierV1 = GradebookModifierBaseV1 & {
  kind: "rescue";
  target_slug: string;
  lifts_from_op: "<=" | "==";
  lifts_from_value: number;
  lifts_to_value: number;
  earned_value: number;
  forfeited_value?: number;
  eligible_when?: {
    no_unmet_slugs?: string[];
    fail_value?: number;
  };
};

export type GradebookCapModifierV1 = GradebookModifierBaseV1 & {
  kind: "cap";
  max_grade: string;
  threshold_op: ">" | ">=" | "<" | "<=";
  threshold_value: number;
  warn_within?: number;
};

export type GradebookModifierV1 =
  | GradebookBonusStepModifierV1
  | GradebookBonusDimensionModifierV1
  | GradebookRescueModifierV1
  | GradebookCapModifierV1;

export type GradebookTierV1 = {
  grade: string;
  band?: string;
  description?: string;
  requirements: GradebookRequirementV1[];
};

export type GradebookRetakeBudgetV1 = {
  id: string;
  label: string;
  target_slugs: string[];
  max_upgrades: number;
  binding_from?: string;
};

export type GradebookInstructorDisplayV1 = {
  cell_style?: "pill" | "tint" | "text";
  label_style?: "short" | "full";
  row_style?: "borders" | "clean" | "zebra";
  show_header_distributions?: boolean;
  summary_columns?: InstructorPolicyColumnId[];
};

export type GradebookStudentDisplayV1 = {
  show_highest_reachable?: boolean;
  show_completed_standing?: boolean;
  show_earned_so_far?: boolean;
};

export type GradebookTriageColumnConditionV1 =
  | { op: ">=" | "<=" | "==" | ">" | "<"; value: number }
  | { status: "missing" | "blank" | "closed_blank" | "excused" | "scored" }
  | { tone: ScaleTone };

export type GradebookTriageFilterV1 =
  | { kind: "builtin"; id: BuiltinTriageFilterId; label?: string; enabled?: boolean }
  | { kind: "cannot_reach"; id: string; label?: string; grade: string; enabled?: boolean }
  | {
      kind: "column_count";
      id: string;
      label: string;
      targets: string[];
      when: GradebookTriageColumnConditionV1;
      min_count?: number;
      max_count?: number;
      enabled?: boolean;
    }
  | {
      kind: "grade_at_most" | "grade_at_least";
      id: string;
      label: string;
      metric?: "highest_reachable" | "without_bonuses" | "earned_so_far";
      grade: string;
      enabled?: boolean;
    }
  | {
      kind: "modifier_state";
      id: string;
      label: string;
      modifier_id: string;
      state: "earned" | "available" | "forfeited";
      enabled?: boolean;
    };

export type GradebookGradingPolicyV1 = {
  version: 1;
  bonus_projection_mode: "assume_available" | "base_only";
  fallback_grade?: string;
  instructor_display?: GradebookInstructorDisplayV1;
  student_display?: GradebookStudentDisplayV1;
  triage_filters?: GradebookTriageFilterV1[];
  shared_retake_budgets?: GradebookRetakeBudgetV1[];
  modifiers: GradebookModifierV1[];
  tiers: GradebookTierV1[];
};

// =============================================================================================
// Solver inputs and outputs
// =============================================================================================

/** The columns the policy reads. A gradebook_columns row satisfies this. */
export type GradingPolicyColumn = {
  slug: string;
  name?: string | null;
  max_score?: number | null;
  is_locked?: boolean | null;
  /** Optional ISO timestamp after which the column is automatically closed. */
  closes_at?: string | null;
  /** When true, a closed blank does not raise the "Missing work" triage flag. */
  optional_for_completeness?: boolean | null;
  /** Optional DB metadata used to map `gradebook_topics` rows without extra glue. */
  id?: number | null;
  topic_id?: number | null;
  attempt_number?: number | null;
  /**
   * True when this column exists in the gradebook (e.g. matches a policy glob) but its score is
   * hidden from the current viewer (such as a staff-only column in student view). Any requirement
   * matching an unavailable column becomes indeterminate instead of falsely locking in.
   */
  unavailable?: boolean | null;
  scale?: unknown;
};

/**
 * Topic membership linking a standing column to its attempt columns. Accepts either explicit slugs
 * (convenient in tests and CLI inputs) or DB `gradebook_topics` rows paired with `columns` that
 * carry `id` and `topic_id`.
 */
export type GradingPolicyTopic =
  | {
      standing_rule: string | null;
      standing_column_slug: string;
      attempt_slugs: string[];
    }
  | {
      id: number;
      name?: string | null;
      standing_rule: string | null;
      standing_column_id: number | null;
    };

/** One student's value for a column: the effective score (override first), or a bare number. */
export type GradingPolicyStudentValue =
  | {
      score: number | null;
      score_override?: number | null;
      is_missing?: boolean | null;
      is_excused?: boolean | null;
    }
  | number
  | null
  | undefined;

export type EvaluateGradingPolicyOptions = {
  projectionMode?: ProjectionMode;
  modifierOverrides?: Record<string, ModifierState>;
  /** "Now", for `closes_at` deadlines and retake budgets with `binding_from`. Default: current time. */
  now?: Date;
  /** Optional topic definitions (when not already passed to `compileGradingPolicy`). */
  topics?: readonly GradingPolicyTopic[];
};

/** True when a column is closed either manually (`is_locked`) or because `closes_at` has passed. */
export function isColumnClosed(
  column: { is_locked?: boolean | null; closes_at?: string | null } | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!column) return false;
  if (column.is_locked) return true;
  if (column.closes_at) {
    const closesMs = Date.parse(column.closes_at);
    if (Number.isFinite(closesMs) && nowMs >= closesMs) return true;
  }
  return false;
}

export const GRADING_POLICY_EXPR_MODES = ["earned", "highest_reachable", "without_bonuses", "earned_pre_cap"] as const;

export type GradingPolicyExprMode = (typeof GRADING_POLICY_EXPR_MODES)[number];

const STANDARD_LETTER_GRADE_RANKS: Readonly<Record<string, number>> = {
  F: 0,
  "D-": 1,
  D: 2,
  "D+": 3,
  "C-": 4,
  C: 5,
  "C+": 6,
  "B-": 7,
  B: 8,
  "B+": 9,
  "A-": 10,
  A: 11,
  "A+": 12
};

/**
 * Map policy grade labels to deterministic numeric ranks for storage in numeric gradebook columns.
 * Standard letter policies (F..A+) always use fixed canonical indices (F=0 .. A=11, A+=12) so
 * adding or removing a tier never shifts stored scores or manual overrides. Custom label policies
 * assign 0 to `fallback_grade` and 1..N to tiers bottom-to-top.
 */
export function buildPolicyGradeRankTable(policy: GradebookGradingPolicyV1): {
  gradeToRank: Map<string, number>;
  rankToGrade: Map<number, string>;
  maxRank: number;
} {
  const fallback = policy.fallback_grade ?? "F";
  const allLabels = [...policy.tiers.map((t) => t.grade), fallback];
  const allStandard = allLabels.every((g) => Object.prototype.hasOwnProperty.call(STANDARD_LETTER_GRADE_RANKS, g));
  const gradeToRank = new Map<string, number>();
  const rankToGrade = new Map<number, string>();
  if (allStandard) {
    for (const [label, rank] of Object.entries(STANDARD_LETTER_GRADE_RANKS)) {
      gradeToRank.set(label, rank);
      rankToGrade.set(rank, label);
    }
    const maxRank = Math.max(...allLabels.map((g) => STANDARD_LETTER_GRADE_RANKS[g]));
    return { gradeToRank, rankToGrade, maxRank };
  }
  gradeToRank.set(fallback, 0);
  rankToGrade.set(0, fallback);
  const n = policy.tiers.length;
  for (let i = 0; i < n; i++) {
    const rank = n - i;
    const label = policy.tiers[i].grade;
    if (!gradeToRank.has(label)) {
      gradeToRank.set(label, rank);
      rankToGrade.set(rank, label);
    }
  }
  return { gradeToRank, rankToGrade, maxRank: n };
}

export function policyGradeToNumericRank(policy: GradebookGradingPolicyV1, grade: string): number | null {
  return buildPolicyGradeRankTable(policy).gradeToRank.get(grade) ?? null;
}

export function policyNumericRankToGrade(
  policy: GradebookGradingPolicyV1 | null | undefined,
  rank: number | null | undefined
): string {
  if (rank === null || rank === undefined || !Number.isFinite(rank)) return "(N/A)";
  const rounded = Math.round(rank);
  if (policy) {
    const exact = buildPolicyGradeRankTable(policy).rankToGrade.get(rounded);
    if (exact) return exact;
  }
  for (const [label, r] of Object.entries(STANDARD_LETTER_GRADE_RANKS)) {
    if (r === rounded) return label;
  }
  return String(rank);
}

/** Extract every column slug/glob pattern referenced by a grading policy. */
export function collectGradingPolicyPatterns(policy: GradebookGradingPolicyV1): string[] {
  const patterns: string[] = [];
  for (const tier of policy.tiers) {
    for (const req of tier.requirements) {
      patterns.push(...requirementPatterns(req));
    }
  }
  for (const mod of policy.modifiers) {
    patterns.push(mod.source_column_slug);
    if (mod.kind === "rescue") {
      patterns.push(mod.target_slug);
      if (mod.eligible_when?.no_unmet_slugs) {
        patterns.push(...mod.eligible_when.no_unmet_slugs);
      }
    }
  }
  for (const budget of policy.shared_retake_budgets ?? []) {
    patterns.push(...budget.target_slugs);
  }
  return [...new Set(patterns)];
}

/**
 * upcoming: no score and still open. missing: marked missing, or no score and closed.
 * locked: scored and closed. improvable: scored and still open. excused: left out.
 */
export type ItemStatus = "upcoming" | "missing" | "locked" | "improvable" | "excused";

export type Prescription = {
  tone: PrescriptionTone;
  text: string;
  source: "requirement" | "modifier" | "cap" | "retake_budget";
  requirement_index?: number;
  modifier_id?: string;
};

export type RequirementEvaluation = {
  kind: GradebookRequirementV1["kind"];
  label: string;
  /** Attainable with every open item at its best and enough retakes. */
  reachable: boolean;
  /** Met even if every open item ends at its worst. */
  lockedIn: boolean;
  /** Where the measure stands now (upcoming items left out), and its best and worst outcomes. */
  current: number | null;
  best: number;
  worst: number;
  target: number;
  /** Improvements this requirement needs from its retake budget (0 without one). */
  upgradesNeeded: number;
  /** True when `upgradesNeeded` is an upper bound because retake minimization hit its search limit. */
  upgradesNeededApproximate?: boolean;
  retakeBudgetId?: string;
  /** For averages: the lowest score needed on every open item (integer percent). */
  minNeededPct?: number;
  missingClosed: string[];
  unknownSlugs?: string[];
  prescription: Prescription;
};

export type TierStatus = "locked_in" | "reachable" | "reachable_via_modifier" | "unreachable" | "indeterminate";

export type TierEvaluation = {
  grade: string;
  band?: string;
  description?: string;
  index: number;
  status: TierStatus;
  isHeadline: boolean;
  /** Why an unreachable tier is out of reach. */
  blockedBy?: "cap" | "requirements" | "retake_budget";
  /** Modifiers this tier depends on (reachable_via_modifier). */
  via: string[];
  /** Retakes the tier needs, by budget id. */
  retakesNeeded: Record<string, number>;
  requirements: RequirementEvaluation[];
  prescriptions: Prescription[];
};

export type ResolvedModifier = {
  id: string;
  kind: GradebookModifierV1["kind"];
  label: string;
  description?: string;
  state: ModifierState;
  /** True when the state came from `modifierOverrides`. */
  overridden: boolean;
  /** Whether it lifts or caps the grade in the evaluated projection. */
  applied: boolean;
  /** Rescue: the target currently has a score it lifts. Other kinds: always true. */
  applicable: boolean;
  /** Rescue: `eligible_when` holds. Other kinds: always true. */
  eligible: boolean;
  /** Cap: the threshold is crossed (state forfeited). */
  triggered?: boolean;
  /** Cap: steps left before it triggers, while not triggered. */
  stepsUntilTriggered?: number;
  sourceScore: number | null;
};

export type GradingPolicyTriageFlags = {
  /** The top tier cannot be reached, even with bonuses or rescues. */
  topUnreachable: boolean;
  /** The highest reachable grade relies on a bonus or rescue. */
  bonusDependent: boolean;
  /** A cap lowers the highest reachable grade. */
  capped: boolean;
  /** A bonus or rescue was missed/forfeited. */
  bonusMissed: boolean;
  hasUnmet: boolean;
  needsFollowup: boolean;
  /** A column the ladder reads is closed with no score, or marked missing. */
  hasMissingClosed: boolean;
  /** A rescue the student is eligible for is still open and would lift a failed item. */
  rescueEligible: boolean;
  /** At least one uncapped tier could not be proven reachable or unreachable. */
  hasIndeterminate: boolean;
};

export type GradingPolicyEvaluation = {
  projectionMode: ProjectionMode;
  /** Best grade confirmed reachable in the projection (earned modifiers, plus available ones when assumed), after caps. */
  headlineGrade: string;
  /** True when at least one higher uncapped tier is indeterminate, so headlineGrade is a confirmed lower bound. */
  headlineIndeterminate: boolean;
  /** Higher uncapped grades above headlineGrade whose reachability could not be determined. */
  indeterminateAboveHeadline: string[];
  /** Best grade confirmed reachable with no lifting modifier at all, after caps. */
  baseHeadlineGrade: string;
  /** Highest grade already guaranteed: every open item at its worst, earned modifiers only, after caps. */
  earnedGrade: string;
  /** Guaranteed tier before attendance or other caps. */
  earnedPreCapGrade: string;
  /** Projected tier before caps. */
  projectedPreCapGrade: string;
  modifiers: ResolvedModifier[];
  tiers: TierEvaluation[];
  triageFlags: GradingPolicyTriageFlags;
  /** Exact slugs and patterns with no matching visible column. */
  unknownSlugs: string[];
};

// =============================================================================================
// Solver internals
// =============================================================================================

const EPS = 1e-9;

type RescueModifier = GradebookRescueModifierV1;

type ItemValue = {
  slug: string;
  name: string;
  status: ItemStatus;
  /** Effective score (after rescues); null when there is none. */
  score: number | null;
  maxScore: number;
  scale: GradebookColumnScaleV1 | null;
  /**
   * True for topic attempt columns and `optional_for_completeness` columns so a closed blank
   * scores 0 without raising the "Missing work" triage chip.
   */
  suppressMissingTriage?: boolean;
  /**
   * When an item can only improve via budgeted attempt column(s), each entry identifies one
   * alternative available attempt slug and the budget IDs covering that attempt. `attemptBudgetIds`
   * is the union of all budget IDs across options.
   */
  attemptBudgetOptions?: Array<{ attemptSlug: string; budgetIds: string[] }>;
  attemptBudgetIds?: Set<string>;
  /**
   * Floor-only metadata when an earned rescue targets an open `improvable` item: preserves the
   * exact raw score and active rescues so floor evaluators can inspect the full effective score
   * domain rather than collapsing it to a single minimum.
   */
  floorRawScore?: number;
  floorRescues?: RescueModifier[];
  floorMinScore?: number;
};

type LiftingModifier = Exclude<GradebookModifierV1, GradebookCapModifierV1>;

type Scenario = {
  name: "projection" | "base" | "earned";
  activeModifierIds: Set<string>;
  rescues: Set<string>;
  dimensionDeltas: Map<string, number>;
  steps: { id: string; steps: number; maxIndex: number }[];
  /** Active unoverridden lifting modifiers grouped by open source column slug. */
  sourceConstraints: Map<string, LiftingModifier[]>;
  /** Eligible unoverridden rescues excluded from this scenario, grouped by open source slug. */
  sourceExclusions: Map<string, RescueModifier[]>;
  /**
   * Watched open slugs from active rescues' `eligible_when.no_unmet_slugs`, mapped to forbidden
   * `fail_value`s that would disable the rescue if assigned.
   */
  rescueEligibilityConstraints: Map<string, number[]>;
};

type CompiledBudget = {
  budget: GradebookRetakeBudgetV1;
  capacity: number;
  targets: Set<string>;
  isAttemptBudget: boolean;
  takenCount: number;
};

type BestTopicInfo = {
  standingSlug: string;
  attemptSlugs: string[];
  availableSlugs: string[];
  hasOverride: boolean;
  standingClosed: boolean;
  standingExcused: boolean;
};

type Context = {
  policy: GradebookGradingPolicyV1;
  expand: (patterns: string[]) => { slugs: string[]; unknown: string[] };
  baseItems: Map<string, ItemValue>;
  budgets: Map<string, CompiledBudget>;
  bestTopics: Map<string, BestTopicInfo>;
  attemptToBestStandings: Map<string, string[]>;
  unknown: Set<string>;
  nowMs: number;
};

function isGlob(pattern: string) {
  return pattern.includes("*") || pattern.includes("?");
}

/** Expand exact slugs and `*`/`?` globs against a list of known column slugs. */
export function expandSlugPatterns(
  patterns: readonly string[],
  knownSlugs: readonly string[]
): { slugs: string[]; unknown: string[] } {
  const known = new Set(knownSlugs);
  const slugs = new Set<string>();
  const unknown = new Set<string>();
  for (const pattern of patterns) {
    const matching = isGlob(pattern)
      ? knownSlugs.filter((slug) => slugMatchesPattern(slug, pattern))
      : known.has(pattern)
        ? [pattern]
        : [];
    for (const slug of matching) slugs.add(slug);
    if (!matching.length) unknown.add(pattern);
  }
  return { slugs: [...slugs], unknown: [...unknown] };
}

function makeSlugExpander(columns: GradingPolicyColumn[]): Context["expand"] {
  const visibleColumns = columns.filter((column) => !column.unavailable);
  const unavailableColumns = columns.filter((column) => Boolean(column.unavailable));
  const knownVisible = new Set(visibleColumns.map((column) => column.slug));
  const knownUnavailable = new Set(unavailableColumns.map((column) => column.slug));
  const matches = new Map<string, { visible: string[]; unavailable: string[] }>();
  const expansions = new Map<string, { slugs: string[]; unknown: string[] }>();
  return (patterns) => {
    const key = JSON.stringify(patterns);
    const cached = expansions.get(key);
    if (cached) return cached;
    const slugs = new Set<string>();
    const unknown = new Set<string>();
    for (const pattern of patterns) {
      let matching = matches.get(pattern);
      if (!matching) {
        if (isGlob(pattern)) {
          matching = {
            visible: visibleColumns
              .filter((column) => slugMatchesPattern(column.slug, pattern))
              .map((column) => column.slug),
            unavailable: unavailableColumns
              .filter((column) => slugMatchesPattern(column.slug, pattern))
              .map((column) => column.slug)
          };
        } else {
          matching = {
            visible: knownVisible.has(pattern) ? [pattern] : [],
            unavailable: knownUnavailable.has(pattern) ? [pattern] : []
          };
        }
        matches.set(pattern, matching);
      }
      for (const slug of matching.visible) slugs.add(slug);
      for (const slug of matching.unavailable) unknown.add(slug);
      if (!matching.visible.length && !matching.unavailable.length) unknown.add(pattern);
    }
    const result = { slugs: [...slugs], unknown: [...unknown] };
    expansions.set(key, result);
    return result;
  };
}

function requirementPatterns(req: GradebookRequirementV1): string[] {
  switch (req.kind) {
    case "count_at_least":
      return req.targets;
    case "count_at_most":
      return [...req.targets, ...(req.shared_groups ?? []).flatMap((group) => group.slugs)];
    case "weighted_avg_at_least":
      return req.items.map((item) => item.slug);
    case "weighted_sum_at_least":
      return req.terms.map((term) => term.slug);
  }
}

function compare(score: number, op: string, value: number): boolean {
  switch (op) {
    case ">=":
      return score >= value - EPS;
    case ">":
      return score > value + EPS;
    case "<=":
      return score <= value + EPS;
    case "<":
      return score < value - EPS;
    case "==":
      return Math.abs(score - value) <= EPS;
    default:
      return false;
  }
}

function normalizeValue(raw: GradingPolicyStudentValue): {
  score: number | null;
  score_override: number | null;
  is_missing: boolean;
  is_excused: boolean;
} {
  if (raw === null || raw === undefined) {
    return { score: null, score_override: null, is_missing: false, is_excused: false };
  }
  if (typeof raw === "number") {
    return {
      score: Number.isFinite(raw) ? raw : null,
      score_override: null,
      is_missing: false,
      is_excused: false
    };
  }
  const score = raw.score === null || raw.score === undefined || !Number.isFinite(raw.score) ? null : raw.score;
  const score_override =
    raw.score_override === null || raw.score_override === undefined || !Number.isFinite(raw.score_override)
      ? null
      : raw.score_override;
  return { score, score_override, is_missing: Boolean(raw.is_missing), is_excused: Boolean(raw.is_excused) };
}

function itemUsesBudget(ctx: Context, item: ItemValue, slug: string, budgetId: string | undefined): boolean {
  if (!budgetId) return false;
  const budget = ctx.budgets.get(budgetId);
  if (!budget) return false;
  if (budget.isAttemptBudget) {
    return Boolean(item.attemptBudgetIds?.has(budgetId));
  }
  return budget.targets.has(slug);
}

function hasAttemptBudget(item: ItemValue): boolean {
  return Boolean(item.attemptBudgetOptions && item.attemptBudgetOptions.length > 0);
}

/** True when an item's only remaining attempts are exhausted by 0-capacity attempt budgets. */
function isBlockedByExhaustedAttemptBudget(ctx: Context, item: ItemValue): boolean {
  if (item.attemptBudgetOptions && item.attemptBudgetOptions.length > 0) {
    return item.attemptBudgetOptions.every((opt) =>
      opt.budgetIds.some((budgetId) => {
        const budget = ctx.budgets.get(budgetId);
        return budget !== undefined && budget.capacity <= 0;
      })
    );
  }
  if (!item.attemptBudgetIds || item.attemptBudgetIds.size === 0) return false;
  for (const budgetId of item.attemptBudgetIds) {
    const budget = ctx.budgets.get(budgetId);
    if (!budget || budget.capacity > 0) return false;
  }
  return true;
}

/**
 * Canonical slot identity for retake deduplication. When a topic standing has a single remaining
 * budgeted attempt `att-0`, deduplicate it with direct requirements on `att-0` so taking that
 * one attempt is never charged twice against the same budget.
 */
function budgetSlotKey(item: ItemValue, slug: string): string {
  if (item.attemptBudgetOptions && item.attemptBudgetOptions.length === 1) {
    return item.attemptBudgetOptions[0].attemptSlug;
  }
  return slug;
}

function classify(score: number | null, locked: boolean, isMissing: boolean, isExcused: boolean): ItemStatus {
  if (isExcused) return "excused";
  if (isMissing) return "missing";
  if (score === null) return locked ? "missing" : "upcoming";
  return locked ? "locked" : "improvable";
}

function fmtNumber(n: number): string {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** A maximum below its target, floored to one decimal so it never displays as the target. */
export function formatMaxBelowTarget(max: number, target: number): string {
  if (max >= target - EPS) return fmtNumber(max);
  const floored = Math.floor(max * 10 + EPS) / 10;
  return Number.isInteger(floored) ? String(floored) : floored.toFixed(1);
}

function listNames(names: string[], limit = 2): string {
  if (names.length <= limit) return names.join(", ");
  return `${names.slice(0, limit).join(", ")} and ${names.length - limit} more`;
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function thresholdLabel(item: ItemValue | undefined, op: string, value: number): string {
  const entry = item?.scale ? resolveScaleEntry(item.scale, value) : null;
  const shown = entry && entry.value === value ? entry.label : fmtNumber(value);
  if (op === "==") return shown;
  if (op === ">=") return entry && entry.value === value ? `${shown} or better` : `≥ ${shown}`;
  return `≤ ${shown}`;
}

function dedupeNumbers(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  for (const value of sorted) {
    if (out.length === 0 || value - out[out.length - 1] > EPS) {
      out.push(value);
    }
  }
  return out;
}

/**
 * True when a scaled column's `max_score` extends above its highest scale entry (e.g. a 0–100
 * numeric column with breakpoint labels at 0 and 50), so scores span the numeric range `[0, max_score]`.
 * Discrete scales where `max_score <= max entry` (e.g. 0/1/2 skills) keep their exact entry values.
 */
function isBreakpointScaled(item: ItemValue): boolean {
  if (!item.scale) return false;
  const maxEntry = Math.max(...item.scale.entries.map((entry) => entry.value));
  return item.maxScore > maxEntry + EPS;
}

function isContinuousItem(item: ItemValue): boolean {
  return !item.scale || isBreakpointScaled(item);
}

function itemMaxScore(item: ItemValue): number {
  const baseMax = item.scale
    ? Math.max(item.maxScore, ...item.scale.entries.map((entry) => entry.value))
    : Math.max(0, item.maxScore);
  if (item.status === "improvable" && item.score !== null) return Math.max(baseMax, item.score);
  return baseMax;
}

/**
 * Candidate points for a continuous numeric range `[lower, upper]`: the endpoints,
 * every in-range predicate threshold, and one midpoint per open interval between consecutive
 * boundaries so overlapping exclusions (e.g. `!= 0` and `!= 1` on `[0, 1]`) find interior scores.
 */
function numericDomainCandidates(lower: number, upper: number, thresholds: number[]): number[] {
  if (upper <= lower + EPS) return [lower];
  const deduped = dedupeNumbers([
    lower,
    upper,
    ...thresholds.filter((value) => Number.isFinite(value) && value > lower + EPS && value < upper - EPS)
  ]);
  const result = [...deduped];
  for (let i = 0; i + 1 < deduped.length; i++) {
    const a = deduped[i];
    const b = deduped[i + 1];
    if (b - a > 2 * EPS) result.push((a + b) / 2);
  }
  return result;
}

/**
 * Endpoints, equality boundaries, and interior midpoints for numeric items (including scaled
 * columns whose `max_score` extends above their scale entries); scale entries for discrete scaled items.
 */
function possibleScores(item: ItemValue, thresholds: number[]): number[] {
  if (item.scale && !isBreakpointScaled(item)) {
    return item.scale.entries.map((entry) => entry.value);
  }
  const entryValues = item.scale ? item.scale.entries.map((entry) => entry.value) : [];
  const max = Math.max(0, item.maxScore, ...entryValues);
  const candidates = numericDomainCandidates(0, max, [...thresholds, ...entryValues]);
  const belowZero = entryValues.filter((value) => value < -EPS);
  return belowZero.length > 0 ? dedupeNumbers([...belowZero, ...candidates]) : candidates;
}

/** Candidate scores for an open item: an improvable item keeps its current score at worst. */
function improvableScores(item: ItemValue, thresholds: number[]): number[] {
  if (item.scale && !isBreakpointScaled(item)) {
    const candidates = item.scale.entries.map((entry) => entry.value);
    if (item.status === "improvable" && item.score !== null) {
      const minScore = item.score;
      return dedupeNumbers([minScore, ...candidates.filter((score) => score >= minScore - EPS)]);
    }
    return candidates;
  }
  const entryValues = item.scale ? item.scale.entries.map((entry) => entry.value) : [];
  const max = Math.max(0, item.maxScore, ...entryValues);
  if (item.status === "improvable" && item.score !== null) {
    const minScore = item.score;
    return numericDomainCandidates(minScore, Math.max(minScore, max), [...thresholds, ...entryValues]);
  }
  return possibleScores(item, thresholds);
}

type RetakeConstraint = {
  /** Each slot is satisfied when every slug in it has been upgraded. */
  slots: string[][];
  needed: number;
};

type RequirementResult = RequirementEvaluation & { retakes?: RetakeConstraint };

function remainingRetakeSlots({ slots, needed }: RetakeConstraint, selected: Set<string>): RetakeConstraint {
  const remaining = slots.map((slot) => slot.filter((slug) => !selected.has(slug)));
  return {
    slots: remaining.filter((slot) => slot.length > 0),
    needed: needed - remaining.filter((slot) => slot.length === 0).length
  };
}

function retakeLowerBound({ slots, needed }: RetakeConstraint): number {
  const sizes = slots.map((slot) => slot.length).sort((a, b) => a - b);
  const appearances = new Map<string, number>();
  for (const slot of slots) {
    for (const slug of slot) appearances.set(slug, (appearances.get(slug) ?? 0) + 1);
  }
  const mostSlotsPerUpgrade = Math.max(1, ...appearances.values());
  const smallestSlots = sizes.slice(0, needed).reduce((sum, size) => sum + size, 0);
  return Math.max(sizes[0], Math.ceil(smallestSlots / mostSlotsPerUpgrade));
}

const MAX_RETAKE_SEARCH_NODES = 2048;

type RetakeMinimizationResult = {
  /** Best retake count found (exact when `exact` is true; upper bound when `exact` is false). */
  needed: number;
  /** True when the search proved `needed` is minimal (did not hit the node cap). */
  exact: boolean;
  /** True when the search hit its node cap without deciding whether `capacity` suffices. */
  indeterminate: boolean;
};

function minimumRetakes(
  constraints: RetakeConstraint[],
  capacity = Number.POSITIVE_INFINITY
): RetakeMinimizationResult {
  const greedy = new Set<string>();
  for (const constraint of constraints) {
    for (;;) {
      const { slots, needed } = remainingRetakeSlots(constraint, greedy);
      if (needed <= 0) break;
      const cheapest = slots.reduce((a, b) => (a.length <= b.length ? a : b));
      for (const slug of cheapest) greedy.add(slug);
    }
  }
  let best = greedy.size;
  const seen = new Set<string>();
  let visited = 0;
  let hitLimit = false;
  let minUnexploredLowerBound = Number.POSITIVE_INFINITY;

  function search(selected: Set<string>) {
    if (visited >= MAX_RETAKE_SEARCH_NODES) {
      hitLimit = true;
      return;
    }
    visited++;
    const pending = constraints
      .map((constraint) => remainingRetakeSlots(constraint, selected))
      .filter((c) => c.needed > 0);
    if (!pending.length) {
      best = Math.min(best, selected.size);
      return;
    }
    const covered = new Set<string>();
    let lowerBound = 0;
    const bounds = pending.map((constraint) => ({
      slugs: constraint.slots.flat(),
      bound: retakeLowerBound(constraint)
    }));
    for (const { slugs, bound } of bounds.sort((a, b) => b.bound - a.bound)) {
      if (slugs.some((slug) => covered.has(slug))) continue;
      lowerBound += bound;
      for (const slug of slugs) covered.add(slug);
    }
    if (selected.size + lowerBound >= best) return;
    const key = JSON.stringify([...selected].sort());
    if (seen.has(key)) return;
    seen.add(key);

    // Every solution must complete at least one more slot in this constraint.
    const { slots } = pending.reduce((a, b) => (a.slots.length <= b.slots.length ? a : b));
    for (const slot of slots) {
      if (visited >= MAX_RETAKE_SEARCH_NODES) {
        hitLimit = true;
        minUnexploredLowerBound = Math.min(minUnexploredLowerBound, selected.size + lowerBound);
        return;
      }
      search(new Set([...selected, ...slot]));
    }
  }
  search(new Set());
  const indeterminate = hitLimit && best > capacity && minUnexploredLowerBound <= capacity;
  return { needed: best, exact: !hitLimit, indeterminate };
}

function applyRescuesToRawScore(raw: number, rescues: readonly RescueModifier[]): { score: number; lifted: boolean } {
  let score = raw;
  let lifted = false;
  for (const r of rescues) {
    if (compare(score, r.lifts_from_op, r.lifts_from_value)) {
      score = r.lifts_to_value;
      lifted = true;
    }
  }
  return { score, lifted };
}

/**
 * Attainable effective scores for an item, honoring `floorRescues` when an earned rescue targets
 * an open `improvable` item so floor predicates test the true post-rescue image of every
 * attainable raw score (including open-interval interior samples on continuous columns).
 */
function effectiveImprovableScores(item: ItemValue, thresholds: number[]): number[] {
  if (
    !item.floorRescues?.length ||
    (item.status !== "improvable" && item.status !== "upcoming") ||
    (item.status === "improvable" && item.floorRawScore === undefined)
  ) {
    return improvableScores(item, thresholds);
  }
  const rescues = item.floorRescues;
  const rawScore = item.status === "improvable" ? item.floorRawScore! : null;
  const rawItem: ItemValue = { ...item, score: rawScore, floorRescues: undefined, floorRawScore: undefined };
  const rescueThresholds = rescues.flatMap((r) => [r.lifts_from_value, r.lifts_to_value]);
  const allThresholds = [...thresholds, ...rescueThresholds];
  const rawCandidates = improvableScores(rawItem, allThresholds);
  const out: number[] = rawCandidates.map((v) => applyRescuesToRawScore(v, rescues).score);
  if (isContinuousItem(rawItem)) {
    const upper = itemMaxScore(rawItem);
    const minScore = rawScore ?? 0;
    const entryValues = rawItem.scale ? rawItem.scale.entries.map((entry) => entry.value) : [];
    const boundaries = dedupeNumbers([
      minScore,
      upper,
      ...allThresholds.filter((v) => Number.isFinite(v) && v > minScore + EPS && v < upper - EPS),
      ...entryValues.filter((v) => Number.isFinite(v) && v > minScore + EPS && v < upper - EPS)
    ]);
    for (let i = 0; i + 1 < boundaries.length; i++) {
      const a = boundaries[i];
      const b = boundaries[i + 1];
      if (b - a <= EPS) continue;
      out.push(applyRescuesToRawScore((a + b) / 2, rescues).score);
    }
  }
  return dedupeNumbers(out);
}

function canRescueApplyToItem(ctx: Context, item: ItemValue | undefined, modifier: RescueModifier): boolean {
  if (!item || item.status === "excused" || item.status === "missing") return false;
  if (item.status === "locked") {
    return item.score !== null && compare(item.score, modifier.lifts_from_op, modifier.lifts_from_value);
  }
  if (item.status === "upcoming" && isBlockedByExhaustedAttemptBudget(ctx, item)) {
    return false;
  }
  const candidates = improvableScores(item, [modifier.lifts_from_value]);
  if (candidates.some((score) => compare(score, modifier.lifts_from_op, modifier.lifts_from_value))) {
    return true;
  }
  if (isContinuousItem(item)) {
    const minScore = item.status === "improvable" && item.score !== null ? item.score : 0;
    const upper = itemMaxScore(item);
    const entryValues = item.scale ? item.scale.entries.map((entry) => entry.value) : [];
    const boundaries = dedupeNumbers([
      minScore,
      upper,
      ...[modifier.lifts_from_value, ...entryValues].filter(
        (v) => Number.isFinite(v) && v > minScore + EPS && v < upper - EPS
      )
    ]);
    for (let i = 0; i + 1 < boundaries.length; i++) {
      const a = boundaries[i];
      const b = boundaries[i + 1];
      if (b - a <= EPS) continue;
      if (compare((a + b) / 2, modifier.lifts_from_op, modifier.lifts_from_value)) return true;
    }
  }
  return false;
}

// ---- count_at_least -----------------------------------------------------------------------------

function evalCountAtLeast(
  ctx: Context,
  items: Map<string, ItemValue>,
  req: GradebookCountAtLeastRequirementV1,
  index: number
): RequirementResult {
  const label = req.label ?? "Items";
  const { slugs } = ctx.expand(req.targets);
  let lockedMeets = 0;
  let improvableMeets = 0;
  let guaranteedImprovableMeets = 0;
  let upcoming = 0;
  let freeUpgrades = 0;
  const budgetedUpgrades: string[] = [];
  const missingClosed: string[] = [];
  for (const slug of slugs) {
    const item = items.get(slug)!;
    const meets = item.score !== null && compare(item.score, req.threshold.op, req.threshold.value);
    const scores = () => effectiveImprovableScores(item, [req.threshold.value]);
    const canMeet = () => scores().some((score) => compare(score, req.threshold.op, req.threshold.value));
    const alwaysMeets = () => {
      const candidates = scores();
      return (
        candidates.length > 0 && candidates.every((score) => compare(score, req.threshold.op, req.threshold.value))
      );
    };
    switch (item.status) {
      case "excused":
        break;
      case "missing":
        if (!item.suppressMissingTriage) missingClosed.push(slug);
        break;
      case "upcoming":
        if (canMeet()) {
          if (hasAttemptBudget(item)) {
            if (itemUsesBudget(ctx, item, slug, req.retake_budget_id)) budgetedUpgrades.push(budgetSlotKey(item, slug));
            else if (isBlockedByExhaustedAttemptBudget(ctx, item)) {
              // Only budgeted attempt(s) remain and all of them have 0 remaining capacity.
            } else freeUpgrades++;
          } else {
            upcoming++;
          }
        }
        break;
      case "locked":
        if (meets) lockedMeets++;
        break;
      case "improvable":
        if (meets) {
          improvableMeets++;
          if (alwaysMeets()) guaranteedImprovableMeets++;
        } else if (canMeet()) {
          if (itemUsesBudget(ctx, item, slug, req.retake_budget_id)) budgetedUpgrades.push(budgetSlotKey(item, slug));
          else if (isBlockedByExhaustedAttemptBudget(ctx, item)) {
            // Only budgeted attempt(s) remain and all of them have 0 remaining capacity.
          } else freeUpgrades++;
        }
        break;
    }
  }
  const current = lockedMeets + improvableMeets;
  const worst = lockedMeets + guaranteedImprovableMeets;
  const freeBest = current + upcoming + freeUpgrades;
  const best = freeBest + budgetedUpgrades.length;
  const upgradesNeeded = Math.max(0, req.min_count - freeBest);
  const reachable = best >= req.min_count;
  const lockedIn = worst >= req.min_count;
  const target = req.min_count;
  const meetsLabel = thresholdLabel(items.get(slugs[0]), req.threshold.op, req.threshold.value);
  let prescription: Prescription;
  if (lockedIn) {
    prescription = {
      tone: "success",
      text: `✓ ${label}: ${current} ≥ ${target} at ${meetsLabel}`,
      source: "requirement"
    };
  } else if (!reachable) {
    prescription = {
      tone: "danger",
      text: `✗ ${label}: at most ${best} of ${target} can reach ${meetsLabel}`,
      source: "requirement"
    };
  } else if (current >= target) {
    prescription = {
      tone: "info",
      text: `${label}: ${current}/${target} at ${meetsLabel} (not yet locked)`,
      source: "requirement"
    };
  } else {
    const need = target - current;
    const open = [upcoming ? `${upcoming} upcoming` : null, upgradesNeeded ? plural(upgradesNeeded, "retake") : null]
      .filter(Boolean)
      .join(" + ");
    prescription = {
      tone: "info",
      text: `${label}: ${current}/${target} at ${meetsLabel}, need ${need} more${open ? ` (${open})` : ""}`,
      source: "requirement"
    };
  }
  prescription.requirement_index = index;
  return {
    kind: req.kind,
    label,
    reachable,
    lockedIn,
    current,
    best,
    worst,
    target,
    upgradesNeeded,
    retakes:
      reachable && upgradesNeeded > 0
        ? { needed: upgradesNeeded, slots: budgetedUpgrades.map((slug) => [slug]) }
        : undefined,
    retakeBudgetId: req.retake_budget_id,
    missingClosed,
    prescription
  };
}

// ---- count_at_most ------------------------------------------------------------------------------

type Slot = {
  label: string;
  /** Fails whatever happens next. */
  fixedFail: boolean;
  /** Fails now, but every failing member is improvable: fixing requires these budgeted retakes. */
  fixable: boolean;
  upgrades: string[];
  /** Passes now, but an open member could still fail it. */
  pending: boolean;
  missing: string[];
};

function evalCountAtMost(
  ctx: Context,
  items: Map<string, ItemValue>,
  req: GradebookCountAtMostRequirementV1,
  index: number
): RequirementResult {
  const label = req.label ?? "Unmet";
  const groups = (req.shared_groups ?? []).map((g) => ({ ...g, members: ctx.expand(g.slugs).slugs }));
  const grouped = new Set(groups.flatMap((g) => g.members));
  const singles = ctx.expand(req.targets).slugs.filter((s) => !grouped.has(s));

  const memberSlot = (slugs: string[], name: string, op: string, value: number): Slot => {
    const slot: Slot = { label: name, fixedFail: false, fixable: false, upgrades: [], pending: false, missing: [] };
    let improvableFails = 0;
    let open = 0;
    for (const slug of slugs) {
      const item = items.get(slug)!;
      if (item.status === "excused") continue;
      if (item.status === "missing") {
        slot.fixedFail = true;
        if (!item.suppressMissingTriage) slot.missing.push(slug);
        continue;
      }
      const scores = () => effectiveImprovableScores(item, [value]);
      if (item.status === "upcoming") {
        if (hasAttemptBudget(item)) {
          // Closing a blank budgeted item makes it missing, which always fails the slot; avoiding
          // failure requires taking a budgeted attempt and achieving a non-failing score.
          if (
            scores().every((score) => compare(score, op, value)) ||
            (!itemUsesBudget(ctx, item, slug, req.retake_budget_id) && isBlockedByExhaustedAttemptBudget(ctx, item))
          ) {
            slot.fixedFail = true;
          } else {
            improvableFails++;
            if (itemUsesBudget(ctx, item, slug, req.retake_budget_id)) slot.upgrades.push(budgetSlotKey(item, slug));
          }
          continue;
        }
        // Closing an upcoming item blank makes it missing, which always fails the slot.
        open++;
        if (scores().every((score) => compare(score, op, value))) slot.fixedFail = true;
        continue;
      }
      const fails = compare(item.score!, op, value);
      if (!fails) {
        if (item.status === "improvable" && scores().some((score) => compare(score, op, value))) {
          open++;
        }
        continue;
      }
      if (
        item.status === "locked" ||
        scores().every((score) => compare(score, op, value)) ||
        (!itemUsesBudget(ctx, item, slug, req.retake_budget_id) && isBlockedByExhaustedAttemptBudget(ctx, item))
      ) {
        slot.fixedFail = true;
      } else {
        improvableFails++;
        if (itemUsesBudget(ctx, item, slug, req.retake_budget_id)) slot.upgrades.push(budgetSlotKey(item, slug));
      }
    }
    if (!slot.fixedFail && improvableFails > 0) {
      slot.fixable = true;
    }
    slot.pending = !slot.fixedFail && !slot.fixable && open > 0;
    return slot;
  };

  const slots: Slot[] = [
    ...singles.map((slug) => memberSlot([slug], items.get(slug)!.name, req.threshold.op, req.threshold.value)),
    ...groups.map((g) => memberSlot(g.members, g.label, g.fail_op, g.fail_value))
  ];
  const fixedFails = slots.filter((s) => s.fixedFail);
  const fixable = slots.filter((s) => s.fixable);
  const pending = slots.filter((s) => s.pending);
  const current = fixedFails.length + fixable.length;
  const freeFixable = fixable.filter((s) => s.upgrades.length === 0).length;
  const mustFix = Math.max(0, current - req.max_count);
  const budgetedNeeded = Math.max(0, mustFix - freeFixable);
  const retakes =
    budgetedNeeded > 0 && fixedFails.length <= req.max_count
      ? { needed: budgetedNeeded, slots: fixable.filter((s) => s.upgrades.length > 0).map((s) => s.upgrades) }
      : undefined;
  const retakeResult = retakes ? minimumRetakes([retakes]) : null;
  const upgradesNeeded = retakeResult ? retakeResult.needed : 0;
  const upgradesNeededApproximate = retakeResult ? !retakeResult.exact : false;
  const best = fixedFails.length;
  const worst = current + pending.length;
  const reachable = best <= req.max_count;
  const lockedIn = worst <= req.max_count;
  const missingClosed = slots.flatMap((s) => s.missing);
  const failingNames = [...fixedFails, ...fixable].map((s) => s.label);

  let prescription: Prescription;
  if (lockedIn) {
    prescription = {
      tone: "success",
      text: `✓ ${label}: ${current} ≤ ${req.max_count}${pending.length ? ` with ${pending.length} still open` : ""}`,
      source: "requirement"
    };
  } else if (!reachable) {
    prescription = {
      tone: "danger",
      text: `✗ ${label}: ${best} already (max ${req.max_count}): ${listNames(fixedFails.map((s) => s.label))}`,
      source: "requirement"
    };
  } else if (mustFix > 0) {
    prescription = {
      tone: "warning",
      text: `${label}: ${current} now (max ${req.max_count}); improve ${plural(mustFix, "item")}: ${listNames(failingNames)}`,
      source: "requirement"
    };
  } else {
    const margin = req.max_count - current;
    if (current === 0) {
      prescription = {
        tone: "info",
        text: `${label}: 0 so far (${pending.length} upcoming)`,
        source: "requirement"
      };
    } else if (margin === 0) {
      prescription = {
        tone: "warning",
        text: `${label}: clear all ${pending.length} remaining${current ? ` (${current} already, 0 margin)` : ""}`,
        source: "requirement"
      };
    } else {
      prescription = {
        tone: "info",
        text: `${label}: at most ${margin} more across ${pending.length} remaining${current ? ` (${current} already)` : ""}`,
        source: "requirement"
      };
    }
  }
  prescription.requirement_index = index;
  return {
    kind: req.kind,
    label,
    reachable,
    lockedIn,
    current,
    best,
    worst,
    target: req.max_count,
    upgradesNeeded,
    ...(upgradesNeededApproximate ? { upgradesNeededApproximate: true } : {}),
    retakes,
    retakeBudgetId: req.retake_budget_id,
    missingClosed,
    prescription
  };
}

// ---- weighted_avg_at_least ----------------------------------------------------------------------

function evalWeightedAvg(
  ctx: Context,
  items: Map<string, ItemValue>,
  req: GradebookWeightedAvgAtLeastRequirementV1,
  index: number,
  delta: number
): RequirementEvaluation {
  const label = req.label ?? "Average";
  if (hasUnequalDropWeights(req)) {
    return {
      kind: req.kind,
      label,
      reachable: false,
      lockedIn: false,
      current: null,
      best: 0,
      worst: 0,
      target: req.min_pct,
      upgradesNeeded: 0,
      missingClosed: [],
      prescription: {
        tone: "danger",
        text: `${label}: dropping the lowest scores requires equal weights`,
        source: "requirement",
        requirement_index: index
      }
    };
  }
  const entries: { item: ItemValue; weight: number }[] = [];
  const seen = new Set<string>();
  for (const { slug, weight } of req.items) {
    for (const s of ctx.expand([slug]).slugs) {
      if (seen.has(s)) continue;
      seen.add(s);
      const item = items.get(s)!;
      if (item.status !== "excused") entries.push({ item, weight });
    }
  }
  const pct = (item: ItemValue) => (100 * (item.score ?? 0)) / (item.maxScore > 0 ? item.maxScore : 100);
  const floorPct = (item: ItemValue) =>
    (100 * (item.floorMinScore ?? item.score ?? 0)) / (item.maxScore > 0 ? item.maxScore : 100);
  const upcomingWorstPct = (item: ItemValue) => {
    const scaleMin = item.scale?.entries.reduce((min, e) => Math.min(min, e.value), 0) ?? 0;
    const minScore = item.floorMinScore !== undefined ? Math.min(0, item.floorMinScore) : Math.min(0, scaleMin);
    return (100 * minScore) / (item.maxScore > 0 ? item.maxScore : 100);
  };
  const dropLowest = req.drop_lowest ?? 0;
  const average = (vals: { pct: number; weight: number }[]) => {
    if (vals.length === 0) return null;
    const drop = Math.min(dropLowest, Math.max(0, vals.length - 1));
    const kept = [...vals].sort((a, b) => a.pct - b.pct).slice(drop);
    const w = kept.reduce((a, v) => a + v.weight, 0);
    const raw = w > 0 ? kept.reduce((a, v) => a + v.pct * v.weight, 0) / w : 0;
    const adjusted = Math.min(100, raw + delta);
    return req.rounding === "nearest" ? Math.round(adjusted + EPS) : adjusted;
  };
  const withFill = (fill: number, forWorst = false) =>
    average(
      entries.map(({ item, weight }) => {
        const effectiveStatus = isBlockedByExhaustedAttemptBudget(ctx, item)
          ? item.status === "upcoming"
            ? "missing"
            : item.status === "improvable"
              ? "locked"
              : item.status
          : item.status;
        switch (effectiveStatus) {
          case "upcoming":
            return { pct: forWorst ? upcomingWorstPct(item) : fill, weight };
          case "improvable":
            return { pct: forWorst ? floorPct(item) : Math.max(pct(item), fill), weight };
          case "missing":
            return { pct: 0, weight };
          default:
            return { pct: pct(item), weight };
        }
      })
    ) ?? 0;
  const open = entries.filter(
    (e) =>
      (e.item.status === "upcoming" && !isBlockedByExhaustedAttemptBudget(ctx, e.item)) ||
      (e.item.status === "improvable" && !isBlockedByExhaustedAttemptBudget(ctx, e.item) && pct(e.item) < 100 - EPS)
  ).length;
  const current = average(
    entries
      .filter((e) => e.item.status !== "upcoming")
      .map(({ item, weight }) => ({ pct: item.status === "missing" ? 0 : pct(item), weight }))
  );
  const best = withFill(100);
  const worst = withFill(0, true);
  const target = req.min_pct;
  const reachable = best >= target - EPS;
  const lockedIn = worst >= target - EPS;
  let minNeededPct: number | undefined;
  if (reachable && !lockedIn) {
    // Exact: the smallest whole percent on every open item that reaches the target.
    let lo = 0;
    let hi = 100;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (withFill(mid) >= target - EPS) hi = mid;
      else lo = mid + 1;
    }
    minNeededPct = lo;
  }
  const missingClosed = entries
    .filter((e) => e.item.status === "missing" && !e.item.suppressMissingTriage)
    .map((e) => e.item.slug);
  let prescription: Prescription;
  if (lockedIn) {
    prescription = {
      tone: "success",
      text: `✓ ${label}: ${open ? "floor " : ""}${fmtNumber(open ? worst : (current ?? worst))}% ≥ ${fmtNumber(target)}%`,
      source: "requirement"
    };
  } else if (!reachable) {
    prescription = {
      tone: "danger",
      text: `✗ ${label}: max ${formatMaxBelowTarget(best, target)}% (need ${fmtNumber(target)}%)`,
      source: "requirement"
    };
  } else if (open === 0) {
    prescription = {
      tone: "info",
      text: `${label}: current ${fmtNumber(current ?? worst)}% ≥ ${fmtNumber(target)}% (floor ${fmtNumber(worst)}%)`,
      source: "requirement"
    };
  } else {
    prescription = {
      tone: minNeededPct !== undefined && minNeededPct >= 90 ? "warning" : "info",
      text: `${label}: need ${minNeededPct}% on ${open === 1 ? "the 1 remaining item" : `each of ${open} remaining`} (for ${fmtNumber(target)}%)`,
      source: "requirement"
    };
  }
  prescription.requirement_index = index;
  return {
    kind: req.kind,
    label,
    reachable,
    lockedIn,
    current,
    best,
    worst,
    target,
    upgradesNeeded: 0,
    minNeededPct,
    missingClosed,
    prescription
  };
}

// ---- weighted_sum_at_least ----------------------------------------------------------------------

function evalWeightedSum(
  ctx: Context,
  items: Map<string, ItemValue>,
  req: GradebookWeightedSumAtLeastRequirementV1,
  index: number,
  delta: number
): RequirementEvaluation {
  const label = req.label ?? "Points";
  type Term = (typeof req.terms)[number];
  const bySlug = new Map<string, Term[]>();
  for (const term of req.terms) {
    for (const slug of ctx.expand([term.slug]).slugs) {
      if (items.get(slug)?.status === "excused") continue;
      const terms = bySlug.get(slug) ?? [];
      terms.push(term);
      bySlug.set(slug, terms);
    }
  }
  const contributions = [...bySlug].map(([slug, terms]) => {
    const item = items.get(slug)!;
    const valueOf = (score: number) =>
      terms.reduce((total, term) => {
        if (term.when) return total + (compare(score, term.when.op, term.when.value) ? term.points : 0);
        return total + (term.points * score) / (item.maxScore > 0 ? item.maxScore : 1);
      }, 0);
    const now = item.status === "missing" || item.score === null ? 0 : valueOf(item.score);
    const open =
      (item.status === "upcoming" || item.status === "improvable") && !isBlockedByExhaustedAttemptBudget(ctx, item);
    const thresholds = terms.flatMap((term) => (term.when ? [term.when.value] : []));
    let best = now;
    let worst = now;
    if (open) {
      const candidateValues = effectiveImprovableScores(item, thresholds).map(valueOf);
      best = Math.max(now, ...candidateValues);
      worst = item.status === "upcoming" ? Math.min(0, ...candidateValues) : Math.min(now, ...candidateValues);
      const minRawScore = item.floorRawScore ?? item.score;
      if (item.status === "improvable" && minRawScore !== null && isContinuousItem(item)) {
        // On any open interval (a, b) between sorted boundaries, `==` predicates do not hold and
        // linear terms approach their infimum as score -> a+ (unless lifted by a floor rescue).
        const upper = itemMaxScore(item);
        const rescueThresholds = (item.floorRescues ?? []).flatMap((r) => [r.lifts_from_value, r.lifts_to_value]);
        const entryValues = item.scale ? item.scale.entries.map((entry) => entry.value) : [];
        const boundaries = dedupeNumbers([
          minRawScore,
          upper,
          ...[...thresholds, ...rescueThresholds, ...entryValues].filter(
            (v) => Number.isFinite(v) && v > minRawScore + EPS && v < upper - EPS
          )
        ]);
        for (let i = 0; i + 1 < boundaries.length; i++) {
          const a = boundaries[i];
          const b = boundaries[i + 1];
          if (b - a <= EPS) continue;
          const mid = (a + b) / 2;
          const midRescue = item.floorRescues?.length ? applyRescuesToRawScore(mid, item.floorRescues) : null;
          if (midRescue?.lifted) {
            worst = Math.min(worst, valueOf(midRescue.score));
            continue;
          }
          const rightLimit = terms.reduce((total, term) => {
            if (term.when) {
              if (term.when.op === ">=") return total + (a >= term.when.value - EPS ? term.points : 0);
              return total;
            }
            return total + (term.points * a) / (item.maxScore > 0 ? item.maxScore : 1);
          }, 0);
          worst = Math.min(worst, rightLimit);
        }
      }
    }
    return { item, when: terms.length === 1 ? terms[0].when : undefined, now, worst, gain: best - now };
  });
  const current = contributions.reduce((a, t) => a + t.now, 0) + delta;
  const best = current + contributions.reduce((a, t) => a + t.gain, 0);
  const worst = contributions.reduce((a, t) => a + t.worst, 0) + delta;
  const target = req.min_total;
  const reachable = best >= target - EPS;
  const lockedIn = worst >= target - EPS;
  const missingClosed = contributions
    .filter((t) => t.item.status === "missing" && !t.item.suppressMissingTriage)
    .map((t) => t.item.slug);
  const termName = (t: (typeof contributions)[number]) =>
    t.when ? `${t.item.name} at ${thresholdLabel(t.item, t.when.op, t.when.value)}` : t.item.name;
  let prescription: Prescription;
  if (lockedIn) {
    prescription = {
      tone: "success",
      text: `✓ ${label}: ${fmtNumber(current)} ≥ ${fmtNumber(target)}`,
      source: "requirement"
    };
  } else if (!reachable) {
    prescription = {
      tone: "danger",
      text: `✗ ${label}: max ${formatMaxBelowTarget(best, target)} (need ${fmtNumber(target)})`,
      source: "requirement"
    };
  } else if (current >= target - EPS) {
    prescription = {
      tone: "info",
      text: `${label}: ${fmtNumber(current)}/${fmtNumber(target)} (not yet locked)`,
      source: "requirement"
    };
  } else {
    const need = target - current;
    const remaining = contributions.filter((t) => t.gain > EPS);
    const required = remaining.filter((t) => best - t.gain < target - EPS);
    const shortcuts = remaining.filter((t) => !required.includes(t) && t.gain >= 2 - EPS);
    const parts = [`${label}: ${fmtNumber(current)}/${fmtNumber(target)}, need +${fmtNumber(need)}`];
    if (required.length === remaining.length && remaining.length > 1) {
      parts.push(`(every remaining item: ${listNames(remaining.map(termName), 4)})`);
    } else if (required.length > 0) {
      parts.push(`(requires ${listNames(required.map(termName), 3)})`);
    } else {
      parts.push(`from ${plural(remaining.length, "remaining item")}`);
    }
    if (shortcuts.length > 0 && need > 1 + EPS) {
      parts.push(
        `; ${listNames(
          shortcuts.map((t) => `${termName(t)} counts +${fmtNumber(t.gain)}`),
          2
        )}`
      );
    }
    prescription = {
      tone: required.length > 0 ? "warning" : "info",
      text: parts.join(" ").replace(" ;", ";"),
      source: "requirement"
    };
  }
  prescription.requirement_index = index;
  return {
    kind: req.kind,
    label,
    reachable,
    lockedIn,
    current,
    best,
    worst,
    target,
    upgradesNeeded: 0,
    missingClosed,
    prescription
  };
}

// ---- tiers under one scenario -------------------------------------------------------------------

type TierScenarioResult = {
  requirements: RequirementEvaluation[];
  retakesNeeded: Record<string, number>;
  budgetOk: boolean;
  budgetDefinitivelyExceeded?: boolean;
  indeterminateBudgets?: Set<string>;
  approximateBudgets?: Set<string>;
  requirementsOk: boolean;
  capBlocked?: boolean;
  jointIndeterminate?: boolean;
  jointIndeterminateReason?: "limit" | "sample";
  direct: boolean;
  lockedIn: boolean;
};

function modifierThresholdsFor(modifier: LiftingModifier): number[] {
  const rounding = modifier.kind === "rescue" ? "none" : (modifier.rounding ?? "none");
  return rounding === "nearest"
    ? [modifier.earned_value - 0.5, modifier.earned_value, modifier.earned_value + 0.5]
    : [modifier.earned_value];
}

function modifierMatchesScore(modifier: LiftingModifier, score: number): boolean {
  const earnedOp = modifier.kind === "rescue" ? "==" : (modifier.earned_op ?? "==");
  const rounding = modifier.kind === "rescue" ? "none" : (modifier.rounding ?? "none");
  const normalized = rounding === "nearest" ? Math.round(score + EPS) : score;
  return compare(normalized, earnedOp, modifier.earned_value);
}

function applyRescues(ctx: Context, rescueIds: Set<string>, forFloor = false): Map<string, ItemValue> {
  if (rescueIds.size === 0) return ctx.baseItems;
  const items = new Map(ctx.baseItems);
  const rescuesByTarget = new Map<string, RescueModifier[]>();
  for (const modifier of ctx.policy.modifiers) {
    if (modifier.kind !== "rescue" || !rescueIds.has(modifier.id)) continue;
    const list = rescuesByTarget.get(modifier.target_slug) ?? [];
    list.push(modifier);
    rescuesByTarget.set(modifier.target_slug, list);
  }
  for (const [targetSlug, rescues] of rescuesByTarget) {
    const target = items.get(targetSlug);
    if (!target || target.status === "excused" || target.status === "missing") continue;
    if (target.status !== "improvable" && target.status !== "upcoming") {
      if (target.score === null) continue;
      const { score: currentEffective, lifted: currentLifted } = applyRescuesToRawScore(target.score, rescues);
      if (currentLifted) items.set(targetSlug, { ...target, score: currentEffective });
      continue;
    }
    // For an open target (`improvable` or `upcoming`), retain the raw score and rescue list so
    // count and sum evaluators inspect the exact post-rescue domain (including raw improvements
    // that exit or enter a rescue), and compute the true infimum `floorMinScore` for averages.
    const thresholds = rescues.flatMap((r) => [r.lifts_from_value, r.lifts_to_value]);
    const rawCandidates = improvableScores(target, thresholds);
    let minEffective = Number.POSITIVE_INFINITY;
    let maxEffective = Number.NEGATIVE_INFINITY;
    for (const v of rawCandidates) {
      const eff = applyRescuesToRawScore(v, rescues).score;
      if (eff < minEffective) minEffective = eff;
      if (eff > maxEffective) maxEffective = eff;
    }
    if (isContinuousItem(target)) {
      const upper = itemMaxScore(target);
      const minScore = target.status === "improvable" && target.score !== null ? target.score : 0;
      const entryValues = target.scale ? target.scale.entries.map((entry) => entry.value) : [];
      const boundaries = dedupeNumbers([
        minScore,
        upper,
        ...[...thresholds, ...entryValues].filter((v) => Number.isFinite(v) && v > minScore + EPS && v < upper - EPS)
      ]);
      for (let i = 0; i + 1 < boundaries.length; i++) {
        const a = boundaries[i];
        const b = boundaries[i + 1];
        if (b - a <= EPS) continue;
        const mid = (a + b) / 2;
        const { score: midEffective, lifted } = applyRescuesToRawScore(mid, rescues);
        if (lifted) {
          minEffective = Math.min(minEffective, midEffective);
          maxEffective = Math.max(maxEffective, midEffective);
        } else {
          minEffective = Math.min(minEffective, a);
          maxEffective = Math.max(maxEffective, b);
        }
      }
    }
    if (target.status === "upcoming") {
      items.set(targetSlug, {
        ...target,
        floorRescues: rescues,
        floorMinScore: Number.isFinite(minEffective) ? minEffective : undefined
      });
      continue;
    }
    if (target.score === null) continue;
    const { score: currentEffective } = applyRescuesToRawScore(target.score, rescues);
    if (!Number.isFinite(minEffective)) {
      items.set(targetSlug, {
        ...target,
        score: currentEffective,
        floorRawScore: target.score,
        floorRescues: rescues
      });
      continue;
    }
    if (forFloor && maxEffective - minEffective <= EPS) {
      items.set(targetSlug, { ...target, status: "locked", score: minEffective });
    } else {
      items.set(targetSlug, {
        ...target,
        score: currentEffective,
        floorRawScore: target.score,
        floorRescues: rescues,
        floorMinScore: minEffective
      });
    }
  }
  return items;
}

function evalTierRequirements(
  ctx: Context,
  tier: GradebookTierV1,
  items: Map<string, ItemValue>,
  scenario: Scenario,
  residualCapacity: ReadonlyMap<string, number> = new Map()
) {
  const requirements = tier.requirements.map((req, i): RequirementResult => {
    const delta = "dimension_id" in req && req.dimension_id ? (scenario.dimensionDeltas.get(req.dimension_id) ?? 0) : 0;
    let result: RequirementResult;
    switch (req.kind) {
      case "count_at_least":
        result = evalCountAtLeast(ctx, items, req, i);
        break;
      case "count_at_most":
        result = evalCountAtMost(ctx, items, req, i);
        break;
      case "weighted_avg_at_least":
        result = evalWeightedAvg(ctx, items, req, i, delta);
        break;
      case "weighted_sum_at_least":
        result = evalWeightedSum(ctx, items, req, i, delta);
        break;
    }
    const { unknown } = ctx.expand(requirementPatterns(req));
    if (!unknown.length) return result;
    for (const slug of unknown) ctx.unknown.add(slug);
    return {
      ...result,
      reachable: false,
      lockedIn: false,
      unknownSlugs: unknown,
      retakes: undefined,
      upgradesNeeded: 0,
      prescription: {
        tone: "neutral",
        text: `${result.label}: required evidence is unavailable`,
        source: "requirement",
        requirement_index: i
      }
    };
  });
  const byBudget = new Map<string, RetakeConstraint[]>();
  for (const requirement of requirements) {
    if (!requirement.retakeBudgetId || !requirement.retakes) continue;
    const constraints = byBudget.get(requirement.retakeBudgetId) ?? [];
    constraints.push(requirement.retakes);
    byBudget.set(requirement.retakeBudgetId, constraints);
  }
  const retakesNeeded: Record<string, number> = {};
  const indeterminateBudgets = new Set<string>();
  const approximateBudgets = new Set<string>();
  let budgetDefinitivelyExceeded = false;
  for (const [id, constraints] of byBudget) {
    const capacity = residualCapacity.get(id) ?? ctx.budgets.get(id)?.capacity ?? Number.POSITIVE_INFINITY;
    const result = minimumRetakes(constraints, capacity);
    retakesNeeded[id] = result.needed;
    if (result.indeterminate) indeterminateBudgets.add(id);
    else if (result.needed > capacity) budgetDefinitivelyExceeded = true;
    else if (!result.exact) approximateBudgets.add(id);
  }
  const budgetOk = !budgetDefinitivelyExceeded && indeterminateBudgets.size === 0;
  const requirementsOk = requirements.every((r) => r.reachable);
  return {
    requirements,
    retakesNeeded,
    budgetOk,
    budgetDefinitivelyExceeded,
    indeterminateBudgets,
    approximateBudgets,
    requirementsOk
  };
}

type JointAssignmentResult =
  | "ok"
  | "impossible"
  | "cap_blocked"
  | "budget_exceeded"
  | "indeterminate_limit"
  | "indeterminate_sample";

type JointAssignmentOutcome = {
  status: JointAssignmentResult;
  retakesNeeded?: Record<string, number>;
  approximateBudgets?: Set<string>;
};

/**
 * When multiple requirements (or active lifting modifiers, rescue eligibility guards, caps, or
 * overlapping binding retake budgets) constrain the same open item, verify that a single score
 * assignment per contested item satisfies every requirement, active modifier source predicate,
 * rescue eligibility guard, cap avoidance constraint, and retake budget simultaneously.
 */
function checkJointScoreAssignment(
  ctx: Context,
  tier: GradebookTierV1,
  items: Map<string, ItemValue>,
  scenario: Scenario,
  baseRetakesNeeded: Record<string, number>,
  baseApproximateBudgets: ReadonlySet<string>,
  avoidCaps: readonly GradebookCapModifierV1[] = []
): JointAssignmentOutcome {
  const refCounts = new Map<string, number>();
  const tierAllSlugs = new Set<string>();
  const nonMonotone = new Set<string>();
  const slugThresholds = new Map<string, number[]>();
  const slugReqs = new Map<string, GradebookRequirementV1[]>();
  const slugBudgets = new Map<string, Set<string>>();
  const tierBudgetIds = new Set<string>();
  const continuousAggregateSlugs = new Set<string>();
  const unbudgetedReqEntries: { slug: string; reqBudgetId?: string }[] = [];
  const addThreshold = (slug: string, value: number) => {
    const arr = slugThresholds.get(slug) ?? [];
    arr.push(value);
    slugThresholds.set(slug, arr);
  };
  for (const req of tier.requirements) {
    const reqBudgetId = "retake_budget_id" in req && req.retake_budget_id ? req.retake_budget_id : undefined;
    const reqBudget = reqBudgetId ? ctx.budgets.get(reqBudgetId) : undefined;
    if (reqBudgetId && reqBudget) tierBudgetIds.add(reqBudgetId);
    const slugs = ctx.expand(requirementPatterns(req)).slugs;
    const groupRefs = new Map<string, number>();
    for (const group of req.kind === "count_at_most" ? (req.shared_groups ?? []) : []) {
      for (const slug of ctx.expand(group.slugs).slugs) groupRefs.set(slug, (groupRefs.get(slug) ?? 0) + 1);
    }
    for (const slug of slugs) {
      tierAllSlugs.add(slug);
      const item = items.get(slug);
      if (!item || (item.status !== "upcoming" && item.status !== "improvable")) continue;
      if (reqBudgetId && itemUsesBudget(ctx, item, slug, reqBudgetId)) {
        const set = slugBudgets.get(slug) ?? new Set<string>();
        set.add(reqBudgetId);
        slugBudgets.set(slug, set);
      }
      if (item.attemptBudgetIds) {
        for (const bid of item.attemptBudgetIds) {
          if (ctx.budgets.has(bid)) {
            tierBudgetIds.add(bid);
            const set = slugBudgets.get(slug) ?? new Set<string>();
            set.add(bid);
            slugBudgets.set(slug, set);
          }
        }
        // Multiple distinct alternative attempt-budget choices must be searched jointly so we
        // pick a single available attempt's budget rather than charging every alternative together.
        if (item.attemptBudgetOptions && item.attemptBudgetOptions.length > 1) {
          nonMonotone.add(slug);
          refCounts.set(slug, Math.max(refCounts.get(slug) ?? 0, 2));
        }
      }
      refCounts.set(slug, (refCounts.get(slug) ?? 0) + (groupRefs.get(slug) ?? 1));
      const reqs = slugReqs.get(slug) ?? [];
      reqs.push(req);
      slugReqs.set(slug, reqs);
      unbudgetedReqEntries.push({ slug, reqBudgetId });
      const maxVal = itemMaxScore(item);
      if (req.kind === "count_at_least") {
        addThreshold(slug, req.threshold.value);
        if (req.threshold.op !== ">=" && !compare(maxVal, req.threshold.op, req.threshold.value)) {
          nonMonotone.add(slug);
        }
      } else if (req.kind === "count_at_most") {
        addThreshold(slug, req.threshold.value);
        if (compare(maxVal, req.threshold.op, req.threshold.value)) nonMonotone.add(slug);
        for (const group of req.shared_groups ?? []) {
          addThreshold(slug, group.fail_value);
          if (compare(maxVal, group.fail_op, group.fail_value)) nonMonotone.add(slug);
        }
      } else if (req.kind === "weighted_sum_at_least") {
        for (const term of req.terms) {
          if (term.when) {
            addThreshold(slug, term.when.value);
            if (term.when.op === "==" && !compare(maxVal, "==", term.when.value)) nonMonotone.add(slug);
          } else if (isContinuousItem(item) && item.maxScore > 0 && ctx.expand([term.slug]).slugs.includes(slug)) {
            continuousAggregateSlugs.add(slug);
          }
        }
      } else if (req.kind === "weighted_avg_at_least") {
        if (isContinuousItem(item) && item.maxScore > 0) {
          addThreshold(slug, (req.min_pct / 100) * item.maxScore);
          continuousAggregateSlugs.add(slug);
        }
      }
    }
  }
  // If an unbudgeted requirement (e.g. weighted_sum / weighted_avg or count without that budget)
  // overlaps an improvable item already bound to a finite-capacity budget in this tier (either via
  // another requirement targeting that column with `retake_budget_id` or via attempt-column
  // budgets), check joint assignments even when all predicates are monotone so upgrades forced by
  // the unbudgeted requirement still charge the budget.
  if (tierBudgetIds.size > 0) {
    for (const { slug, reqBudgetId } of unbudgetedReqEntries) {
      const coveredBudgets = slugBudgets.get(slug);
      if (!coveredBudgets) continue;
      for (const budgetId of coveredBudgets) {
        if (budgetId === reqBudgetId) continue;
        const budget = ctx.budgets.get(budgetId);
        if (budget && Number.isFinite(budget.capacity)) {
          nonMonotone.add(slug);
          refCounts.set(slug, Math.max(refCounts.get(slug) ?? 0, 2));
        }
      }
    }
    // When two slugs in the same tier (e.g. a topic standing and its underlying attempt column)
    // share an attemptSlug option, search them jointly so that one attempt is charged at most once.
    const slugsByAttempt = new Map<string, string[]>();
    for (const slug of tierAllSlugs) {
      const it = items.get(slug);
      for (const opt of it?.attemptBudgetOptions ?? []) {
        const list = slugsByAttempt.get(opt.attemptSlug) ?? [];
        if (!list.includes(slug)) list.push(slug);
        slugsByAttempt.set(opt.attemptSlug, list);
      }
    }
    for (const sharedSlugs of slugsByAttempt.values()) {
      if (sharedSlugs.length >= 2) {
        for (const s of sharedSlugs) {
          nonMonotone.add(s);
          refCounts.set(s, Math.max(refCounts.get(s) ?? 0, 2));
        }
      }
    }
  }
  const scenarioRescuesByTarget = new Map<string, RescueModifier[]>();
  for (const modifier of ctx.policy.modifiers) {
    if (modifier.kind !== "rescue" || !scenario.rescues.has(modifier.id)) continue;
    const list = scenarioRescuesByTarget.get(modifier.target_slug) ?? [];
    list.push(modifier);
    scenarioRescuesByTarget.set(modifier.target_slug, list);
  }
  const effectiveForScenario = (slug: string, rawVal: number): number => {
    const targetRescues = scenarioRescuesByTarget.get(slug);
    return targetRescues?.length ? applyRescuesToRawScore(rawVal, targetRescues).score : rawVal;
  };

  const avoidCapSlugs = new Set(avoidCaps.map((c) => c.source_column_slug));
  const anyConstrained = (s: string): boolean =>
    (refCounts.get(s) ?? 0) > 0 ||
    scenario.sourceConstraints.has(s) ||
    scenario.sourceExclusions.has(s) ||
    scenario.rescueEligibilityConstraints.has(s) ||
    avoidCapSlugs.has(s);
  const hasConstrainedBestTopicSibling = (slug: string): boolean => {
    const asStanding = ctx.bestTopics.get(slug);
    if (asStanding && !asStanding.hasOverride && !asStanding.standingClosed && !asStanding.standingExcused) {
      if (asStanding.attemptSlugs.some((a) => anyConstrained(a))) return true;
    }
    for (const standingSlug of ctx.attemptToBestStandings.get(slug) ?? []) {
      const t = ctx.bestTopics.get(standingSlug);
      if (t && !t.hasOverride && !t.standingClosed && !t.standingExcused && anyConstrained(standingSlug)) {
        return true;
      }
    }
    return false;
  };
  for (const [slug, modifiers] of scenario.sourceConstraints) {
    const baseItem = ctx.baseItems.get(slug);
    if (!baseItem || (baseItem.status !== "upcoming" && baseItem.status !== "improvable")) continue;
    const hasFiniteAttemptBudget =
      baseItem.attemptBudgetIds !== undefined &&
      [...baseItem.attemptBudgetIds].some((bid) => Number.isFinite(ctx.budgets.get(bid)?.capacity ?? Infinity));
    const constrainedElsewhere =
      (refCounts.get(slug) ?? 0) > 0 ||
      scenario.sourceExclusions.has(slug) ||
      scenario.rescueEligibilityConstraints.has(slug) ||
      avoidCapSlugs.has(slug) ||
      hasConstrainedBestTopicSibling(slug) ||
      hasFiniteAttemptBudget;
    if (!constrainedElsewhere) continue;
    if (baseItem.attemptBudgetIds) {
      for (const bid of baseItem.attemptBudgetIds) {
        if (ctx.budgets.has(bid)) {
          tierBudgetIds.add(bid);
          const set = slugBudgets.get(slug) ?? new Set<string>();
          set.add(bid);
          slugBudgets.set(slug, set);
        }
      }
    }
    refCounts.set(slug, (refCounts.get(slug) ?? 0) + Math.max(1, modifiers.length));
    if (hasFiniteAttemptBudget) {
      refCounts.set(slug, Math.max(refCounts.get(slug) ?? 0, 2));
      nonMonotone.add(slug);
    }
    const maxVal = itemMaxScore(baseItem);
    for (const modifier of modifiers) {
      for (const threshold of modifierThresholdsFor(modifier)) addThreshold(slug, threshold);
      if (
        !modifierMatchesScore(modifier, maxVal) ||
        avoidCapSlugs.has(slug) ||
        scenario.rescueEligibilityConstraints.has(slug)
      ) {
        nonMonotone.add(slug);
      }
      // Earning a modifier on an improvable budgeted column requires an upgrade that must be
      // charged against the tier's retake budget even when maxVal satisfies both predicates.
      if (
        baseItem.status === "improvable" &&
        baseItem.score !== null &&
        slugBudgets.has(slug) &&
        !modifierMatchesScore(modifier, baseItem.score)
      ) {
        nonMonotone.add(slug);
      }
    }
  }
  const activeSourceExclusions = new Map<string, RescueModifier[]>();
  for (const [slug, excluded] of scenario.sourceExclusions) {
    const relevant = excluded.filter((modifier) => tierAllSlugs.has(modifier.target_slug));
    if (relevant.length === 0) continue;
    const constrainedElsewhere =
      (refCounts.get(slug) ?? 0) > 0 ||
      scenario.rescueEligibilityConstraints.has(slug) ||
      avoidCapSlugs.has(slug) ||
      hasConstrainedBestTopicSibling(slug);
    if (!constrainedElsewhere) continue;
    const baseItem = ctx.baseItems.get(slug);
    if (!baseItem || (baseItem.status !== "upcoming" && baseItem.status !== "improvable")) continue;
    activeSourceExclusions.set(slug, relevant);
    refCounts.set(slug, (refCounts.get(slug) ?? 0) + relevant.length);
    const maxVal = itemMaxScore(baseItem);
    for (const modifier of relevant) {
      for (const threshold of modifierThresholdsFor(modifier)) addThreshold(slug, threshold);
      if (
        modifierMatchesScore(modifier, maxVal) ||
        avoidCapSlugs.has(slug) ||
        scenario.rescueEligibilityConstraints.has(slug)
      ) {
        nonMonotone.add(slug);
      }
      if (
        baseItem.status === "improvable" &&
        baseItem.score !== null &&
        slugBudgets.has(slug) &&
        modifierMatchesScore(modifier, baseItem.score)
      ) {
        nonMonotone.add(slug);
      }
    }
  }
  // Active rescue eligibility guards: register for any open watched column so conflicts with
  // tier requirements, modifier constraints, or cap avoidance (even on columns not directly
  // referenced by tier requirements) are detected jointly.
  const activeRescueGuards = new Map<string, number[]>();
  for (const [slug, failValues] of scenario.rescueEligibilityConstraints) {
    const baseItem = ctx.baseItems.get(slug);
    if (!baseItem || (baseItem.status !== "upcoming" && baseItem.status !== "improvable")) continue;
    activeRescueGuards.set(slug, failValues);
    refCounts.set(slug, (refCounts.get(slug) ?? 0) + 1);
    for (const fv of failValues) addThreshold(slug, fv);
    nonMonotone.add(slug);
  }
  // Cap avoidance: any unoverridden untriggered cap whose max_grade sits below this tier (or below
  // its bonus-stepped landing) must remain untriggered under the same score assignment.
  const activeAvoidCaps = new Map<string, GradebookCapModifierV1[]>();
  for (const cap of avoidCaps) {
    const slug = cap.source_column_slug;
    const baseItem = ctx.baseItems.get(slug);
    if (!baseItem || (baseItem.status !== "upcoming" && baseItem.status !== "improvable")) continue;
    const list = activeAvoidCaps.get(slug) ?? [];
    list.push(cap);
    activeAvoidCaps.set(slug, list);
    addThreshold(slug, cap.threshold_value);
    if (list.length === 1) {
      refCounts.set(slug, (refCounts.get(slug) ?? 0) + 1);
    }
    nonMonotone.add(slug);
  }

  // Whenever a `best` topic standing (without an explicit `score_override`) and at least one of its
  // attempts are both constrained, derive the projected standing from the selected attempt scores
  // rather than choosing an independent score for the standing.
  const derivedStandingInfos: BestTopicInfo[] = [];
  const derivedStandingSet = new Set<string>();
  const coupledAttemptSet = new Set<string>();
  for (const topic of ctx.bestTopics.values()) {
    if (topic.hasOverride || topic.standingClosed || topic.standingExcused) continue;
    const standingItem = items.get(topic.standingSlug);
    if (!standingItem || (standingItem.status !== "upcoming" && standingItem.status !== "improvable")) continue;
    if ((refCounts.get(topic.standingSlug) ?? 0) === 0) continue;
    const hasConstrainedAttempt = topic.attemptSlugs.some((aSlug) => (refCounts.get(aSlug) ?? 0) > 0);
    if (!hasConstrainedAttempt) continue;
    derivedStandingInfos.push(topic);
    derivedStandingSet.add(topic.standingSlug);
    const standingThresholds = [
      ...(slugThresholds.get(topic.standingSlug) ?? []),
      ...(scenarioRescuesByTarget.get(topic.standingSlug) ?? []).flatMap((r) => [r.lifts_from_value, r.lifts_to_value])
    ];
    const seenUnconstrainedSigs = new Set<string>();
    for (const aSlug of topic.attemptSlugs) {
      const aItem = items.get(aSlug);
      const aBase = ctx.baseItems.get(aSlug);
      if (!aItem || !aBase || (aItem.status !== "upcoming" && aItem.status !== "improvable")) continue;
      const directlyConstrained = (refCounts.get(aSlug) ?? 0) > 0;
      if (!directlyConstrained) {
        if (!topic.availableSlugs.includes(aSlug)) continue;
        const budgetSig = aBase.attemptBudgetIds ? [...aBase.attemptBudgetIds].sort().join(",") : "";
        const scaleSig = aBase.scale ? aBase.scale.entries.map((e) => e.value).join(",") : `num:${aBase.maxScore}`;
        const sig = `${aBase.status}|${budgetSig}|${scaleSig}`;
        if (seenUnconstrainedSigs.has(sig)) continue;
        seenUnconstrainedSigs.add(sig);
      }
      coupledAttemptSet.add(aSlug);
      for (const t of standingThresholds) addThreshold(aSlug, t);
      if (aBase.attemptBudgetIds) {
        for (const bid of aBase.attemptBudgetIds) {
          if (ctx.budgets.has(bid)) {
            tierBudgetIds.add(bid);
            const set = slugBudgets.get(aSlug) ?? new Set<string>();
            set.add(bid);
            slugBudgets.set(aSlug, set);
          }
        }
      }
      nonMonotone.add(aSlug);
      refCounts.set(aSlug, Math.max(refCounts.get(aSlug) ?? 0, 2));
    }
  }

  const contested = [...nonMonotone].filter((slug) => !derivedStandingSet.has(slug) && (refCounts.get(slug) ?? 0) >= 2);
  if (contested.length === 0 && derivedStandingInfos.length === 0) return { status: "ok" };

  const pinnedByExactModifier = (slug: string): boolean =>
    (scenario.sourceConstraints.get(slug) ?? []).some(
      (m) =>
        (m.kind === "rescue" || (m.earned_op ?? "==") === "==") &&
        (m.kind === "rescue" || (m.rounding ?? "none") === "none")
    );

  type CandidateOption = { kind: "score"; rawVal: number; effectiveVal: number } | { kind: "missing" };
  const candidateLists = contested.map((slug) => {
    const item = items.get(slug) ?? ctx.baseItems.get(slug)!;
    const baseItem = ctx.baseItems.get(slug) ?? item;
    const sourceMods = scenario.sourceConstraints.get(slug) ?? [];
    const excludedMods = activeSourceExclusions.get(slug) ?? [];
    const guardFailValues = activeRescueGuards.get(slug) ?? [];
    const capsToAvoid = activeAvoidCaps.get(slug) ?? [];
    const targetRescues = scenarioRescuesByTarget.get(slug) ?? [];
    const thresholds = [
      ...(slugThresholds.get(slug) ?? []),
      ...targetRescues.flatMap((r) => [r.lifts_from_value, r.lifts_to_value])
    ];
    const hasSourceMod = sourceMods.length > 0 || excludedMods.length > 0 || capsToAvoid.length > 0;
    const raw =
      !baseItem.scale && baseItem.maxScore <= 0 && hasSourceMod
        ? numericDomainCandidates(
            baseItem.status === "improvable" && baseItem.score !== null ? baseItem.score : 0,
            Math.max(baseItem.status === "improvable" && baseItem.score !== null ? baseItem.score : 0, ...thresholds) +
              1,
            thresholds
          )
        : improvableScores(baseItem, thresholds);
    const filtered = raw.filter(
      (v) =>
        sourceMods.every((m) => modifierMatchesScore(m, v)) &&
        excludedMods.every((m) => !modifierMatchesScore(m, v)) &&
        guardFailValues.every((fv) => !compare(v, "==", fv)) &&
        capsToAvoid.every((cap) => !compare(v, cap.threshold_op, cap.threshold_value))
    );
    const uniqueRaw = [...new Set(filtered)].sort((a, b) => b - a);
    const options: CandidateOption[] = uniqueRaw.map((rawVal) => ({
      kind: "score",
      rawVal,
      effectiveVal: effectiveForScenario(slug, rawVal)
    }));
    const canBeMissing =
      baseItem.status === "upcoming" &&
      (hasAttemptBudget(baseItem) || coupledAttemptSet.has(slug)) &&
      sourceMods.length === 0 &&
      guardFailValues.length === 0;
    if (canBeMissing) {
      options.push({ kind: "missing" });
    }
    return { slug, item, baseItem, options };
  });
  const checkWithoutCapsIfBlocked = (fallbackOutcome: JointAssignmentOutcome): JointAssignmentOutcome => {
    if (activeAvoidCaps.size === 0) return fallbackOutcome;
    const withoutCaps = checkJointScoreAssignment(
      ctx,
      tier,
      items,
      scenario,
      baseRetakesNeeded,
      baseApproximateBudgets,
      []
    );
    if (withoutCaps.status === "ok") return { status: "cap_blocked" };
    return fallbackOutcome;
  };
  if (candidateLists.some((entry) => entry.options.length === 0)) {
    return checkWithoutCapsIfBlocked({ status: "impossible" });
  }

  const satisfiesAllPredicates = (slug: string, val: number): boolean => {
    for (const req of slugReqs.get(slug) ?? []) {
      if (req.kind === "count_at_least" && !compare(val, req.threshold.op, req.threshold.value)) return false;
      if (req.kind === "count_at_most") {
        const grouped = new Set((req.shared_groups ?? []).flatMap((g) => ctx.expand(g.slugs).slugs));
        if (!grouped.has(slug) && compare(val, req.threshold.op, req.threshold.value)) return false;
        for (const g of req.shared_groups ?? []) {
          if (ctx.expand(g.slugs).slugs.includes(slug) && compare(val, g.fail_op, g.fail_value)) return false;
        }
      }
    }
    return true;
  };

  let sawIndeterminate = false;
  let sawBudgetOverflow = false;
  const evaluateAssignment = (
    assigned: Map<string, ItemValue>,
    usedByBudget: Map<string, number>,
    enforceBudget = true
  ): { ok: true; totals: Map<string, number>; approx: Set<string> } | { ok: false } => {
    const residual = new Map<string, number>();
    for (const budgetId of tierBudgetIds) {
      const budget = ctx.budgets.get(budgetId);
      if (!budget) continue;
      if (!enforceBudget) {
        residual.set(budgetId, Number.POSITIVE_INFINITY);
        continue;
      }
      const remaining = budget.capacity - (usedByBudget.get(budgetId) ?? 0);
      if (remaining < 0) {
        sawBudgetOverflow = true;
        return { ok: false };
      }
      residual.set(budgetId, remaining);
    }
    const check = evalTierRequirements(ctx, tier, assigned, scenario, residual);
    if (!check.requirementsOk) return { ok: false };
    if (check.budgetDefinitivelyExceeded) {
      sawBudgetOverflow = true;
      return { ok: false };
    }
    if (check.indeterminateBudgets.size > 0) {
      sawIndeterminate = true;
      return { ok: false };
    }
    if (enforceBudget && !check.budgetOk) {
      sawBudgetOverflow = true;
      return { ok: false };
    }
    const totals = new Map<string, number>();
    for (const budgetId of tierBudgetIds) {
      totals.set(budgetId, (usedByBudget.get(budgetId) ?? 0) + (check.retakesNeeded[budgetId] ?? 0));
    }
    return { ok: true, totals, approx: check.approximateBudgets };
  };

  let totalCombinations = 1;
  let exceedsLimit = false;
  for (const entry of candidateLists) {
    totalCombinations *= entry.options.length;
    if (totalCombinations > 2048) {
      exceedsLimit = true;
      break;
    }
  }

  let foundFeasible = false;
  const bestTotals = new Map<string, number>();
  const bestApprox = new Set<string>();
  const recordFeasible = (
    totals: Map<string, number>,
    approx: Set<string>,
    state: { found: boolean; best: Map<string, number>; approxSet: Set<string> }
  ) => {
    if (!state.found) {
      state.found = true;
      for (const [budgetId, total] of totals) {
        state.best.set(budgetId, total);
        if (approx.has(budgetId)) state.approxSet.add(budgetId);
      }
      return;
    }
    for (const [budgetId, total] of totals) {
      const prev = state.best.get(budgetId) ?? Number.POSITIVE_INFINITY;
      if (total < prev) {
        state.best.set(budgetId, total);
        if (approx.has(budgetId)) state.approxSet.add(budgetId);
        else state.approxSet.delete(budgetId);
      } else if (total === prev && !approx.has(budgetId)) {
        state.approxSet.delete(budgetId);
      }
    }
  };
  const boundedState = { found: false, best: bestTotals, approxSet: bestApprox };
  const applyDerivedStandings = (
    assigned: Map<string, ItemValue>,
    assignedRaw: Map<string, number | null>,
    usedByBudget: Map<string, number>,
    enforceBudget: boolean
  ): { ok: true; usedByBudget: Map<string, number> } | { ok: false } => {
    if (derivedStandingInfos.length === 0) return { ok: true, usedByBudget };
    let nextUsed = usedByBudget;
    let clonedUsed = false;
    for (const topic of derivedStandingInfos) {
      const sSlug = topic.standingSlug;
      const standingItem = items.get(sSlug)!;
      const baseStanding = ctx.baseItems.get(sSlug) ?? standingItem;
      const attemptRawScores: number[] = [];
      for (const aSlug of topic.attemptSlugs) {
        if (assignedRaw.has(aSlug)) {
          const raw = assignedRaw.get(aSlug);
          if (raw !== null && raw !== undefined) attemptRawScores.push(raw);
        } else {
          const aBase = ctx.baseItems.get(aSlug);
          if (!aBase || aBase.status === "excused" || aBase.status === "missing" || aBase.status === "upcoming") {
            continue;
          }
          if (aBase.score !== null) attemptRawScores.push(aBase.score);
        }
      }
      const sourceMods = scenario.sourceConstraints.get(sSlug) ?? [];
      const excludedMods = activeSourceExclusions.get(sSlug) ?? [];
      const guardFailValues = activeRescueGuards.get(sSlug) ?? [];
      const capsToAvoid = activeAvoidCaps.get(sSlug) ?? [];
      if (attemptRawScores.length === 0) {
        if (sourceMods.length > 0 || guardFailValues.length > 0) return { ok: false };
        assigned.set(sSlug, { ...standingItem, status: "missing", score: null });
        continue;
      }
      const rawStanding = Math.max(...attemptRawScores);
      if (
        !sourceMods.every((m) => modifierMatchesScore(m, rawStanding)) ||
        !excludedMods.every((m) => !modifierMatchesScore(m, rawStanding)) ||
        !guardFailValues.every((fv) => !compare(rawStanding, "==", fv)) ||
        !capsToAvoid.every((cap) => !compare(rawStanding, cap.threshold_op, cap.threshold_value))
      ) {
        return { ok: false };
      }
      const effectiveStanding = effectiveForScenario(sSlug, rawStanding);
      assigned.set(sSlug, { ...standingItem, status: "locked", score: effectiveStanding });
      if (
        baseStanding.status === "improvable" &&
        baseStanding.score !== null &&
        rawStanding > baseStanding.score + EPS
      ) {
        const plainBudgetIds = [...(slugBudgets.get(sSlug) ?? [])].filter(
          (bid) => !ctx.budgets.get(bid)?.isAttemptBudget
        );
        for (const budgetId of plainBudgetIds) {
          const budget = ctx.budgets.get(budgetId);
          if (!budget) continue;
          if (!clonedUsed) {
            nextUsed = new Map(usedByBudget);
            clonedUsed = true;
          }
          const count = (nextUsed.get(budgetId) ?? 0) + 1;
          if (enforceBudget && count > budget.capacity) {
            sawBudgetOverflow = true;
            return { ok: false };
          }
          nextUsed.set(budgetId, count);
        }
      }
    }
    return { ok: true, usedByBudget: nextUsed };
  };

  const hitsAllLowerBounds = (): boolean => {
    if (!boundedState.found) return false;
    for (const budgetId of tierBudgetIds) {
      const lb = derivedStandingInfos.length > 0 ? 0 : (baseRetakesNeeded[budgetId] ?? 0);
      if ((bestTotals.get(budgetId) ?? Number.POSITIVE_INFINITY) > lb) return false;
      if (bestApprox.has(budgetId) && !baseApproximateBudgets.has(budgetId)) return false;
    }
    return true;
  };
  const toOutcome = (
    status: "ok" | "budget_exceeded",
    totalsMap: Map<string, number>,
    approxMap: Set<string>,
    markUnprovenApprox = false
  ): JointAssignmentOutcome => {
    const retakesNeeded: Record<string, number> = {};
    const approximateBudgets = new Set(approxMap);
    for (const [budgetId, total] of totalsMap) {
      retakesNeeded[budgetId] = total;
      if (markUnprovenApprox && total > (baseRetakesNeeded[budgetId] ?? 0)) {
        approximateBudgets.add(budgetId);
      }
    }
    return { status, retakesNeeded, approximateBudgets };
  };

  // O(N) fast path: pick a candidate per contested slug that satisfies every predicate on that
  // slug (e.g. `== 0` and `>= 0` over 12+ items both pass at 0 without exponential search).
  const tryPreferred = (preferNoUpgrade: boolean) => {
    const preferred = new Map(items);
    const preferredRaw = new Map<string, number | null>();
    const used = new Map<string, number>();
    const usedAttempts = new Set<string>();
    let allHaveShared = true;
    for (const { slug, item, baseItem, options } of candidateLists) {
      let shared: CandidateOption | undefined;
      if (preferNoUpgrade && slugBudgets.has(slug)) {
        if (baseItem.status === "improvable" && baseItem.score !== null) {
          shared = options.find(
            (o): o is Extract<CandidateOption, { kind: "score" }> =>
              o.kind === "score" && o.rawVal <= baseItem.score! + EPS && satisfiesAllPredicates(slug, o.effectiveVal)
          );
        } else if (baseItem.status === "upcoming" && (slugReqs.get(slug)?.length ?? 0) === 0) {
          shared = options.find((o) => o.kind === "missing");
        }
      }
      if (shared === undefined) {
        shared = options.find(
          (o): o is Extract<CandidateOption, { kind: "score" }> =>
            o.kind === "score" && satisfiesAllPredicates(slug, o.effectiveVal)
        );
      }
      if (shared !== undefined) {
        if (shared.kind === "missing") {
          preferred.set(slug, { ...item, status: "missing", score: null });
          preferredRaw.set(slug, null);
        } else {
          preferred.set(slug, { ...item, status: "locked", score: shared.effectiveVal });
          preferredRaw.set(slug, shared.rawVal);
          const isPlainUpgrade =
            baseItem.status === "improvable" && baseItem.score !== null && shared.rawVal > baseItem.score + EPS;
          const usesAttempt =
            hasAttemptBudget(baseItem) &&
            (baseItem.status === "upcoming" ||
              (baseItem.status === "improvable" && baseItem.score !== null && shared.rawVal > baseItem.score + EPS));
          if (isPlainUpgrade) {
            const plainBudgetIds = [...(slugBudgets.get(slug) ?? [])].filter(
              (bid) => !ctx.budgets.get(bid)?.isAttemptBudget
            );
            for (const budgetId of plainBudgetIds) {
              used.set(budgetId, (used.get(budgetId) ?? 0) + 1);
            }
          }
          if (usesAttempt) {
            const opts = baseItem.attemptBudgetOptions!;
            // Prefer an attempt already paid for in this assignment; otherwise pick the first feasible option.
            const chosen =
              opts.find((o) => usedAttempts.has(o.attemptSlug)) ??
              opts.find((o) =>
                o.budgetIds.every((bid) => (used.get(bid) ?? 0) + 1 <= (ctx.budgets.get(bid)?.capacity ?? Infinity))
              ) ??
              opts[0];
            if (!usedAttempts.has(chosen.attemptSlug)) {
              usedAttempts.add(chosen.attemptSlug);
              for (const budgetId of chosen.budgetIds) {
                used.set(budgetId, (used.get(budgetId) ?? 0) + 1);
              }
            }
          }
        }
      } else {
        allHaveShared = false;
      }
    }
    if (!allHaveShared) return;
    const derived = applyDerivedStandings(preferred, preferredRaw, used, true);
    if (!derived.ok) return;
    const res = evaluateAssignment(preferred, derived.usedByBudget, true);
    if (res.ok) recordFeasible(res.totals, res.approx, boundedState);
  };

  if (tierBudgetIds.size > 0) tryPreferred(true);
  if (!hitsAllLowerBounds()) tryPreferred(false);
  foundFeasible = boundedState.found;
  if (foundFeasible && (tierBudgetIds.size === 0 || hitsAllLowerBounds())) {
    return toOutcome("ok", bestTotals, bestApprox, false);
  }
  if (exceedsLimit) {
    if (foundFeasible) return toOutcome("ok", bestTotals, bestApprox, true);
    return { status: "indeterminate_limit" };
  }

  const runSearch = (
    enforceBudget: boolean,
    state: { found: boolean; best: Map<string, number>; approxSet: Set<string> }
  ) => {
    const assigned = new Map(items);
    const assignedRaw = new Map<string, number | null>();
    let done = false;
    const search = (idx: number, usedByBudget: Map<string, number>, usedAttempts: Set<string>): void => {
      if (done) return;
      if (idx === candidateLists.length) {
        const derived = applyDerivedStandings(assigned, assignedRaw, usedByBudget, enforceBudget);
        if (derived.ok) {
          const res = evaluateAssignment(assigned, derived.usedByBudget, enforceBudget);
          if (res.ok) {
            recordFeasible(res.totals, res.approx, state);
            if (tierBudgetIds.size === 0 || (enforceBudget && hitsAllLowerBounds())) done = true;
          }
        }
        for (const topic of derivedStandingInfos) {
          assigned.set(topic.standingSlug, items.get(topic.standingSlug)!);
        }
        return;
      }
      const { slug, item, baseItem, options } = candidateLists[idx];
      const allSlugBudgetIds = [...(slugBudgets.get(slug) ?? [])];
      const plainBudgetIds = allSlugBudgetIds.filter((bid) => !ctx.budgets.get(bid)?.isAttemptBudget);
      const attemptOptions = hasAttemptBudget(baseItem)
        ? baseItem.attemptBudgetOptions!
        : [{ attemptSlug: null as string | null, budgetIds: [] as string[] }];
      for (const candidate of options) {
        if (done) break;
        if (candidate.kind === "missing") {
          assigned.set(slug, { ...item, status: "missing", score: null });
          assignedRaw.set(slug, null);
          search(idx + 1, usedByBudget, usedAttempts);
          continue;
        }
        const { rawVal, effectiveVal } = candidate;
        assigned.set(slug, { ...item, status: "locked", score: effectiveVal });
        assignedRaw.set(slug, rawVal);
        const isPlainUpgrade =
          baseItem.status === "improvable" && baseItem.score !== null && rawVal > baseItem.score + EPS;
        const usesAttempt =
          hasAttemptBudget(baseItem) &&
          (baseItem.status === "upcoming" ||
            (baseItem.status === "improvable" && baseItem.score !== null && rawVal > baseItem.score + EPS));
        const optionChoices = usesAttempt
          ? attemptOptions
          : [{ attemptSlug: null as string | null, budgetIds: [] as string[] }];
        for (const opt of optionChoices) {
          if (done) break;
          const alreadyChargedAttempt = opt.attemptSlug !== null && usedAttempts.has(opt.attemptSlug);
          const plainToCharge = isPlainUpgrade ? plainBudgetIds : [];
          const attemptToCharge = usesAttempt && !alreadyChargedAttempt ? opt.budgetIds : [];
          const chargeSet =
            plainToCharge.length === 0 && attemptToCharge.length === 0
              ? []
              : [...new Set([...plainToCharge, ...attemptToCharge])];
          let budgetOverflow = false;
          const nextUsed = chargeSet.length > 0 ? new Map(usedByBudget) : usedByBudget;
          for (const budgetId of chargeSet) {
            const budget = ctx.budgets.get(budgetId);
            if (!budget) continue;
            const count = (nextUsed.get(budgetId) ?? 0) + 1;
            if (enforceBudget && count > budget.capacity) {
              sawBudgetOverflow = true;
              budgetOverflow = true;
              break;
            }
            nextUsed.set(budgetId, count);
          }
          if (budgetOverflow) continue;
          if (state.found && tierBudgetIds.size > 0) {
            let canImproveAny = false;
            for (const budgetId of tierBudgetIds) {
              const best = state.best.get(budgetId) ?? Number.POSITIVE_INFINITY;
              if ((nextUsed.get(budgetId) ?? 0) < best || state.approxSet.has(budgetId)) {
                canImproveAny = true;
                break;
              }
            }
            if (!canImproveAny) continue;
          }
          const nextAttempts =
            usesAttempt && opt.attemptSlug !== null && !alreadyChargedAttempt
              ? new Set([...usedAttempts, opt.attemptSlug])
              : usedAttempts;
          search(idx + 1, nextUsed, nextAttempts);
        }
      }
      assigned.set(slug, item);
      assignedRaw.delete(slug);
    };
    search(0, new Map(), new Set());
  };

  const hasContinuousAggregate = [...contested, ...derivedStandingSet].some(
    (slug) => continuousAggregateSlugs.has(slug) && !pinnedByExactModifier(slug)
  );
  runSearch(true, boundedState);
  foundFeasible = boundedState.found;
  if (foundFeasible) {
    return toOutcome("ok", bestTotals, bestApprox, sawIndeterminate || hasContinuousAggregate);
  }
  if (sawIndeterminate) return { status: "indeterminate_limit" };
  // When an unscaled continuous item participates in an average or linear-sum requirement, an
  // unsampled interior score could still satisfy all constraints without exceeding a budget;
  // preserve uncertainty before concluding budget_exceeded or impossible.
  if (hasContinuousAggregate) {
    return { status: "indeterminate_sample" };
  }
  // If every failure was due to retake budget capacity, compute the true minimum retakes needed
  // without capacity cutoffs so the tier reports blockedBy: "retake_budget" with the exact count.
  if (sawBudgetOverflow && tierBudgetIds.size > 0) {
    const unboundedState = { found: false, best: new Map<string, number>(), approxSet: new Set<string>() };
    runSearch(false, unboundedState);
    if (unboundedState.found) {
      return checkWithoutCapsIfBlocked(
        toOutcome("budget_exceeded", unboundedState.best, unboundedState.approxSet, sawIndeterminate)
      );
    }
  }
  return checkWithoutCapsIfBlocked({ status: "impossible" });
}

function evaluateTierInScenario(
  ctx: Context,
  tier: GradebookTierV1,
  items: Map<string, ItemValue>,
  scenario: Scenario,
  avoidCaps: readonly GradebookCapModifierV1[] = []
): TierScenarioResult {
  const {
    requirements,
    retakesNeeded,
    budgetOk: rawBudgetOk,
    budgetDefinitivelyExceeded: rawBudgetDefinitivelyExceeded,
    indeterminateBudgets,
    approximateBudgets,
    requirementsOk: rawRequirementsOk
  } = evalTierRequirements(ctx, tier, items, scenario);
  const joint: JointAssignmentOutcome = rawRequirementsOk
    ? checkJointScoreAssignment(ctx, tier, items, scenario, retakesNeeded, approximateBudgets, avoidCaps)
    : { status: "ok" };
  const jointProvedBudgetOk = joint.status === "ok" && joint.retakesNeeded !== undefined;
  if ((joint.status === "ok" || joint.status === "budget_exceeded") && joint.retakesNeeded) {
    for (const [budgetId, needed] of Object.entries(joint.retakesNeeded)) {
      if (needed > 0 || Object.prototype.hasOwnProperty.call(retakesNeeded, budgetId)) {
        retakesNeeded[budgetId] = jointProvedBudgetOk ? needed : Math.max(retakesNeeded[budgetId] ?? 0, needed);
      }
    }
    for (const budgetId of joint.approximateBudgets ?? []) {
      approximateBudgets.add(budgetId);
    }
  }
  const capBlocked = joint.status === "cap_blocked";
  const budgetOk = (jointProvedBudgetOk ? true : rawBudgetOk) && joint.status !== "budget_exceeded";
  const budgetDefinitivelyExceeded =
    (jointProvedBudgetOk ? false : rawBudgetDefinitivelyExceeded) || joint.status === "budget_exceeded";
  const requirementsOk = rawRequirementsOk && joint.status !== "impossible" && !capBlocked;
  const jointIndeterminate = joint.status === "indeterminate_limit" || joint.status === "indeterminate_sample";
  return {
    requirements: requirements.map(({ retakes: _retakes, ...result }) => result),
    retakesNeeded,
    budgetOk,
    budgetDefinitivelyExceeded,
    indeterminateBudgets,
    approximateBudgets,
    requirementsOk,
    capBlocked,
    jointIndeterminate,
    jointIndeterminateReason:
      joint.status === "indeterminate_sample" ? "sample" : joint.status === "indeterminate_limit" ? "limit" : undefined,
    direct: requirementsOk && budgetOk && !jointIndeterminate,
    lockedIn: requirements.every((r) => r.lockedIn)
  };
}

type ScenarioResult = {
  scenario: Scenario;
  tiers: TierScenarioResult[];
  /** Index of the best tier reachable directly; -1 when none. */
  directIndex: number;
  /** Index after bonus steps; -1 when none. */
  steppedIndex: number;
};

function landingIndex(index: number, steps: Scenario["steps"]): number {
  let i = index;
  for (const step of steps) i = Math.min(i, Math.max(i - step.steps, step.maxIndex));
  return i;
}

function runScenario(
  ctx: Context,
  scenario: Scenario,
  useLockedIn: boolean,
  openUntriggeredCaps: readonly { modifier: GradebookCapModifierV1; index: number }[] = []
): ScenarioResult {
  const items = applyRescues(ctx, scenario.rescues, useLockedIn);
  const tiers = ctx.policy.tiers.map((tier, j) => {
    const avoidCaps = useLockedIn ? [] : openUntriggeredCaps.filter((c) => j < c.index).map((c) => c.modifier);
    return evaluateTierInScenario(ctx, tier, items, scenario, avoidCaps);
  });
  const directIndex = tiers.findIndex((t) => (useLockedIn ? t.lockedIn : t.direct));
  let steppedIndex = directIndex === -1 ? -1 : landingIndex(directIndex, scenario.steps);
  if (!useLockedIn && directIndex !== -1 && scenario.steps.length > 0 && openUntriggeredCaps.length > 0) {
    // Bonus steps can lift a direct tier `j` past an open untriggered cap whose max_grade sits
    // between `landingIndex(j, steps)` and `j`. Check cap avoidance against the final stepped
    // landing for every directly reachable tier so a bonus cannot bypass a cap triggered by the
    // same score assignment.
    let bestStepped = directIndex;
    for (let j = directIndex; j < tiers.length; j++) {
      if (!tiers[j].direct) continue;
      const rawLanding = landingIndex(j, scenario.steps);
      if (rawLanding >= bestStepped) break;
      const relevantCaps = openUntriggeredCaps.filter((c) => rawLanding < c.index && c.index <= j);
      if (relevantCaps.length === 0) {
        bestStepped = rawLanding;
        break;
      }
      const candidates = [rawLanding, ...[...new Set(relevantCaps.map((c) => c.index))].sort((a, b) => a - b)].filter(
        (L) => L < bestStepped
      );
      for (const L of candidates) {
        const avoidForL = openUntriggeredCaps.filter((c) => L < c.index).map((c) => c.modifier);
        const check = evaluateTierInScenario(ctx, ctx.policy.tiers[j], items, scenario, avoidForL);
        if (check.direct) {
          bestStepped = L;
          break;
        }
      }
    }
    steppedIndex = bestStepped;
  }
  return { scenario, tiers, directIndex, steppedIndex };
}

// =============================================================================================
// evaluateGradingPolicy
// =============================================================================================

/**
 * Evaluate a ladder against one student's scores.
 *
 * Item states, from the column's `is_locked` and the student's value: upcoming (no score, open),
 * missing (marked missing, or no score and closed), locked (scored, closed) and improvable
 * (scored, open). Upcoming items can still come out at their best; improvable items keep their
 * score at worst and can reach their best (through the retake budget, when the requirement names
 * one). Missing items count as failed and score 0.
 *
 * Three projections are computed: with no lifting modifier (`baseHeadlineGrade`), with the
 * projection's modifiers (`headlineGrade`: earned ones, plus available ones under
 * `assume_available`), and the guaranteed floor (`earnedGrade`). Caps apply to all three.
 */
export function evaluateGradingPolicy(
  policy: GradebookGradingPolicyV1,
  columns: GradingPolicyColumn[],
  studentValues: Record<string, GradingPolicyStudentValue>,
  options: EvaluateGradingPolicyOptions = {}
): GradingPolicyEvaluation {
  return compileGradingPolicy(policy, columns, undefined, options.topics)(studentValues, options);
}

function resolveTopicTopology(
  columns: readonly GradingPolicyColumn[],
  topics: readonly GradingPolicyTopic[] | undefined
): {
  bestTopicAttempts: Map<string, string[]>;
  attemptSlugSet: Set<string>;
  unavailableStandingSlugs: Set<string>;
} {
  const bestTopicAttempts = new Map<string, string[]>();
  const attemptSlugSet = new Set<string>();
  const unavailableStandingSlugs = new Set<string>();
  const columnById = new Map<number, GradingPolicyColumn>();
  const columnBySlug = new Map<string, GradingPolicyColumn>();
  for (const col of columns) {
    columnBySlug.set(col.slug, col);
    if (col.id !== null && col.id !== undefined) columnById.set(col.id, col);
    if (
      col.topic_id !== null &&
      col.topic_id !== undefined &&
      col.attempt_number !== null &&
      col.attempt_number !== undefined
    ) {
      attemptSlugSet.add(col.slug);
    }
  }
  for (const topic of topics ?? []) {
    let standingSlug: string | undefined;
    let attemptSlugs: string[] = [];
    if ("standing_column_slug" in topic) {
      standingSlug = topic.standing_column_slug;
      attemptSlugs = [...topic.attempt_slugs];
    } else {
      standingSlug = topic.standing_column_id != null ? columnById.get(topic.standing_column_id)?.slug : undefined;
      attemptSlugs = columns
        .filter((c) => c.topic_id === topic.id && c.slug !== standingSlug)
        .sort((a, b) => (a.attempt_number ?? Number.MAX_SAFE_INTEGER) - (b.attempt_number ?? Number.MAX_SAFE_INTEGER))
        .map((c) => c.slug);
    }
    for (const slug of attemptSlugs) attemptSlugSet.add(slug);
    if (topic.standing_rule === "best" && standingSlug && attemptSlugs.length > 0) {
      bestTopicAttempts.set(standingSlug, attemptSlugs);
      if (attemptSlugs.some((slug) => columnBySlug.get(slug)?.unavailable)) {
        unavailableStandingSlugs.add(standingSlug);
      }
    }
  }
  return { bestTopicAttempts, attemptSlugSet, unavailableStandingSlugs };
}

/** Prepare shared policy and column metadata once for a roster or live student view. */
export function compileGradingPolicy(
  policy: GradebookGradingPolicyV1,
  columns: GradingPolicyColumn[],
  parsedScales?: ReadonlyMap<string, GradebookColumnScaleV1 | null>,
  compiledTopics?: readonly GradingPolicyTopic[]
): (
  studentValues: Record<string, GradingPolicyStudentValue>,
  options?: EvaluateGradingPolicyOptions
) => GradingPolicyEvaluation {
  const columnBySlug = new Map(columns.map((c) => [c.slug, c]));
  const tierIndex = new Map(policy.tiers.map((t, i) => [t.grade, i]));
  const itemInputs = columns.map((col) => ({
    col,
    slug: col.slug,
    name: col.name?.trim() || col.slug,
    maxScore: col.max_score ?? 0,
    scale: parsedScales?.has(col.slug) ? parsedScales.get(col.slug)! : columnScaleOrNull(col.scale)
  }));
  const defaultTopology = resolveTopicTopology(columns, compiledTopics);
  const makeEffectiveExpand = (unavailableStandings: ReadonlySet<string>) =>
    makeSlugExpander(
      unavailableStandings.size === 0
        ? columns
        : columns.map((c) => (unavailableStandings.has(c.slug) ? { ...c, unavailable: true } : c))
    );
  const defaultExpand = makeEffectiveExpand(defaultTopology.unavailableStandingSlugs);
  const allColumnsExpand = makeSlugExpander(columns.map((c) => (c.unavailable ? { ...c, unavailable: false } : c)));
  const compileBudgetsForTopology = (attemptSlugSet: ReadonlySet<string>) =>
    (policy.shared_retake_budgets ?? []).map((budget) => {
      const targets = new Set(allColumnsExpand(budget.target_slugs).slugs);
      // Classify attempt budgets over visible targets when any exist so synthetic `unavailable`
      // placeholders (which have no topic metadata under student RLS) cannot flip an attempt
      // budget into a plain-column budget.
      const visibleTargets = [...targets].filter((slug) => !columnBySlug.get(slug)?.unavailable);
      const classificationTargets = visibleTargets.length > 0 ? visibleTargets : [...targets];
      const isAttemptBudget =
        classificationTargets.length > 0 && classificationTargets.every((slug) => attemptSlugSet.has(slug));
      return {
        budget,
        targets,
        isAttemptBudget,
        bindingFrom: budget.binding_from ? new Date(budget.binding_from).getTime() : -Infinity
      };
    });
  const defaultBudgetInputs = compileBudgetsForTopology(defaultTopology.attemptSlugSet);

  return (studentValues, options = {}) => {
    const topology =
      options.topics && options.topics !== compiledTopics
        ? resolveTopicTopology(columns, options.topics)
        : defaultTopology;
    const expand =
      options.topics && options.topics !== compiledTopics
        ? makeEffectiveExpand(topology.unavailableStandingSlugs)
        : defaultExpand;
    const budgetInputs =
      options.topics && options.topics !== compiledTopics
        ? compileBudgetsForTopology(topology.attemptSlugSet)
        : defaultBudgetInputs;

    const nowMs = (options.now ?? new Date()).getTime();
    const budgets = new Map<string, CompiledBudget>();
    const allAttemptBudgetTargets = new Set<string>();
    const attemptBudgetsBySlug = new Map<string, string[]>();
    for (const { budget, targets, isAttemptBudget, bindingFrom } of budgetInputs) {
      if (isAttemptBudget) {
        let takenCount = 0;
        for (const targetSlug of targets) {
          allAttemptBudgetTargets.add(targetSlug);
          const list = attemptBudgetsBySlug.get(targetSlug) ?? [];
          list.push(budget.id);
          attemptBudgetsBySlug.set(targetSlug, list);
          const v = normalizeValue(studentValues[targetSlug]);
          if (!v.is_excused && !v.is_missing && v.score !== null) {
            takenCount++;
          }
        }
        budgets.set(budget.id, {
          budget,
          targets,
          isAttemptBudget: true,
          takenCount,
          capacity: Math.max(0, budget.max_upgrades - takenCount)
        });
      } else {
        budgets.set(budget.id, {
          budget,
          targets,
          isAttemptBudget: false,
          takenCount: 0,
          capacity: nowMs >= bindingFrom ? budget.max_upgrades : Infinity
        });
      }
    }

    const baseItems = new Map<string, ItemValue>();
    const bestTopics = new Map<string, BestTopicInfo>();
    const attemptToBestStandings = new Map<string, string[]>();
    for (const { col, ...item } of itemInputs) {
      if (col.unavailable) continue;
      const v = normalizeValue(studentValues[item.slug]);
      const attemptSlugs = topology.bestTopicAttempts.get(item.slug);
      if (attemptSlugs && attemptSlugs.length > 0) {
        const visibleAttemptSlugs: string[] = [];
        const takenScores: number[] = [];
        const availableSlugs: string[] = [];
        for (const aSlug of attemptSlugs) {
          const aCol = columnBySlug.get(aSlug);
          if (!aCol || aCol.unavailable) continue;
          visibleAttemptSlugs.push(aSlug);
          const av = normalizeValue(studentValues[aSlug]);
          if (av.is_excused) continue;
          if (av.score !== null && !av.is_missing) {
            takenScores.push(av.score);
          } else if (!av.is_missing && !isColumnClosed(aCol, nowMs)) {
            availableSlugs.push(aSlug);
          }
        }
        const standingClosed = isColumnClosed(col, nowMs);
        bestTopics.set(item.slug, {
          standingSlug: item.slug,
          attemptSlugs: visibleAttemptSlugs,
          availableSlugs,
          hasOverride: v.score_override !== null,
          standingClosed,
          standingExcused: v.is_excused
        });
        for (const aSlug of visibleAttemptSlugs) {
          const list = attemptToBestStandings.get(aSlug) ?? [];
          if (!list.includes(item.slug)) list.push(item.slug);
          attemptToBestStandings.set(aSlug, list);
        }
        if (v.is_excused) {
          baseItems.set(item.slug, {
            ...item,
            status: "excused",
            score: null,
            suppressMissingTriage: Boolean(col.optional_for_completeness)
          });
          continue;
        }
        const bestTaken = takenScores.length > 0 ? Math.max(...takenScores) : null;
        const effectiveScore = v.score_override !== null ? v.score_override : bestTaken;
        if (standingClosed || availableSlugs.length === 0) {
          baseItems.set(item.slug, {
            ...item,
            status: effectiveScore !== null ? "locked" : "missing",
            score: effectiveScore,
            suppressMissingTriage: Boolean(col.optional_for_completeness)
          });
        } else {
          const freeAvailable = availableSlugs.filter((a) => !allAttemptBudgetTargets.has(a));
          if (freeAvailable.length > 0) {
            baseItems.set(item.slug, {
              ...item,
              status: effectiveScore !== null ? "improvable" : "upcoming",
              score: effectiveScore,
              suppressMissingTriage: Boolean(col.optional_for_completeness)
            });
          } else {
            // Each available attempt is an alternative way to improve the topic. Prefer attempts
            // whose covering budgets still have remaining capacity so an exhausted alternative
            // budget never blocks an available attempt under another budget.
            const feasibleAvailable = availableSlugs.filter((a) =>
              [...(attemptBudgetsBySlug.get(a) ?? [])].every((bid) => (budgets.get(bid)?.capacity ?? 0) > 0)
            );
            const activeAttempts = feasibleAvailable.length > 0 ? feasibleAvailable : availableSlugs;
            const attemptBudgetOptions: Array<{ attemptSlug: string; budgetIds: string[] }> = [];
            const budgetIds = new Set<string>();
            for (const a of activeAttempts) {
              const opt = [...(attemptBudgetsBySlug.get(a) ?? [])].sort();
              attemptBudgetOptions.push({ attemptSlug: a, budgetIds: opt });
              for (const bid of opt) budgetIds.add(bid);
            }
            baseItems.set(item.slug, {
              ...item,
              status: effectiveScore !== null ? "improvable" : "upcoming",
              score: effectiveScore,
              attemptBudgetOptions,
              attemptBudgetIds: budgetIds,
              suppressMissingTriage: Boolean(col.optional_for_completeness)
            });
          }
        }
        continue;
      }
      const closed = isColumnClosed(col, nowMs);
      const rawStatus = classify(v.score, closed, v.is_missing, v.is_excused);
      const directAttemptBudgets = attemptBudgetsBySlug.get(item.slug);
      if (rawStatus === "upcoming" && directAttemptBudgets && directAttemptBudgets.length > 0) {
        const opt = [...directAttemptBudgets].sort();
        baseItems.set(item.slug, {
          ...item,
          status: "upcoming",
          score: null,
          attemptBudgetOptions: [{ attemptSlug: item.slug, budgetIds: opt }],
          attemptBudgetIds: new Set(opt),
          suppressMissingTriage: Boolean(col.optional_for_completeness) || topology.attemptSlugSet.has(item.slug)
        });
      } else {
        baseItems.set(item.slug, {
          ...item,
          status: rawStatus,
          score: v.score,
          suppressMissingTriage: Boolean(col.optional_for_completeness) || topology.attemptSlugSet.has(item.slug)
        });
      }
    }
    return evaluateStudentPolicy(
      { policy, expand, baseItems, budgets, bestTopics, attemptToBestStandings, unknown: new Set(), nowMs },
      columnBySlug,
      tierIndex,
      options
    );
  };
}

function evaluateStudentPolicy(
  ctx: Context,
  columnBySlug: Map<string, GradingPolicyColumn>,
  tierIndex: Map<string, number>,
  options: EvaluateGradingPolicyOptions
): GradingPolicyEvaluation {
  const { policy, baseItems, budgets } = ctx;
  const projectionMode = options.projectionMode ?? policy.bonus_projection_mode;
  const fallback = policy.fallback_grade ?? "F";
  for (const filter of policy.triage_filters ?? []) {
    if (filter.kind === "column_count") {
      for (const u of ctx.expand(filter.targets).unknown) ctx.unknown.add(u);
    }
  }

  // ---- resolve modifiers
  const earnedGuaranteedById = new Map<string, boolean>();
  const rescuePotentiallyApplicableById = new Map<string, boolean>();
  const resolved: ResolvedModifier[] = policy.modifiers.map((modifier) => {
    const sourceColumn = columnBySlug.get(modifier.source_column_slug);
    if (!sourceColumn) ctx.unknown.add(modifier.source_column_slug);
    const source = baseItems.get(modifier.source_column_slug);
    const sourceScore = source && source.status !== "missing" && source.status !== "excused" ? source.score : null;
    const sourceClosed = !source || source.status === "missing" || source.status === "excused";
    let state: ModifierState;
    let triggered: boolean | undefined;
    let stepsUntilTriggered: number | undefined;
    let applicable = true;
    let eligible = true;
    let earnedEligible = true;
    let sourceRemainsEarned = false;

    if (modifier.kind === "cap") {
      triggered = sourceScore !== null && compare(sourceScore, modifier.threshold_op, modifier.threshold_value);
      const canTrigger =
        source &&
        source.status !== "excused" &&
        !isColumnClosed(sourceColumn, ctx.nowMs) &&
        !isBlockedByExhaustedAttemptBudget(ctx, source) &&
        ((!source.scale && sourceColumn?.max_score == null && modifier.threshold_op.startsWith(">")) ||
          possibleScores(source, [modifier.threshold_value]).some((score) =>
            compare(score, modifier.threshold_op, modifier.threshold_value)
          ));
      state = triggered ? "forfeited" : canTrigger ? "available" : "earned";
      if (!triggered && sourceScore !== null) {
        const v = sourceScore;
        const t = modifier.threshold_value;
        stepsUntilTriggered =
          modifier.threshold_op === ">"
            ? Math.floor(t - v + EPS)
            : modifier.threshold_op === ">="
              ? Math.ceil(t - v - EPS) - 1
              : modifier.threshold_op === "<"
                ? Math.floor(v - t + EPS)
                : Math.ceil(v - t - EPS) - 1;
      }
    } else {
      const earnedOp = modifier.kind === "rescue" ? "==" : (modifier.earned_op ?? "==");
      const rounding = modifier.kind === "rescue" ? "none" : (modifier.rounding ?? "none");
      const normalizeSource = (v: number) => (rounding === "nearest" ? Math.round(v + EPS) : v);
      const sourceHasBounds = Boolean(
        source && (source.scale || (sourceColumn?.max_score != null && sourceColumn.max_score > 0))
      );
      const modifierThresholds = modifierThresholdsFor(modifier);
      const sourceCanReachEarned =
        (!source || !isBlockedByExhaustedAttemptBudget(ctx, source)) &&
        (!sourceHasBounds ||
          improvableScores(source!, modifierThresholds).some((s) => modifierMatchesScore(modifier, s)));
      if (sourceScore !== null) {
        const effectiveSource = normalizeSource(sourceScore);
        if (compare(effectiveSource, earnedOp, modifier.earned_value)) state = "earned";
        else if (
          modifier.kind !== "rescue" &&
          modifier.available_value !== undefined &&
          compare(effectiveSource, "==", modifier.available_value)
        )
          state = "available";
        else if (modifier.forfeited_value !== undefined && compare(effectiveSource, "==", modifier.forfeited_value))
          state = "forfeited";
        else if (
          earnedOp !== "==" &&
          source &&
          !sourceClosed &&
          !isColumnClosed(sourceColumn, ctx.nowMs) &&
          sourceCanReachEarned
        )
          state = "available";
        else state = "forfeited";
      } else {
        state = sourceClosed || !sourceCanReachEarned ? "forfeited" : "available";
      }
      sourceRemainsEarned =
        state === "earned" &&
        (!source ||
          source.status !== "improvable" ||
          isBlockedByExhaustedAttemptBudget(ctx, source) ||
          (!sourceHasBounds
            ? earnedOp !== "=="
            : improvableScores(source, modifierThresholds).every((s) => modifierMatchesScore(modifier, s))));
      if (modifier.kind === "rescue") {
        const target = baseItems.get(modifier.target_slug);
        if (!target) ctx.unknown.add(modifier.target_slug);
        applicable =
          !!target &&
          target.score !== null &&
          target.status !== "excused" &&
          target.status !== "missing" &&
          compare(target.score, modifier.lifts_from_op, modifier.lifts_from_value);
        rescuePotentiallyApplicableById.set(modifier.id, applicable || canRescueApplyToItem(ctx, target, modifier));
        const watch = modifier.eligible_when?.no_unmet_slugs;
        if (watch && watch.length > 0) {
          const failValue = modifier.eligible_when?.fail_value ?? 0;
          const { slugs, unknown } = ctx.expand(watch);
          for (const slug of unknown) ctx.unknown.add(slug);
          eligible =
            unknown.length === 0 &&
            slugs.every((slug) => {
              const item = baseItems.get(slug)!;
              if (item.status === "excused") return true;
              if (item.status === "missing") return false;
              return item.score === null || !compare(item.score, "==", failValue);
            });
          earnedEligible =
            eligible &&
            slugs.every((slug) => {
              const item = baseItems.get(slug)!;
              if (item.status === "upcoming") return false;
              if (item.status !== "improvable") return true;
              return !improvableScores(item, [failValue]).some((s) => compare(s, "==", failValue));
            });
        }
      }
    }
    const override =
      options.modifierOverrides && Object.prototype.hasOwnProperty.call(options.modifierOverrides, modifier.id)
        ? options.modifierOverrides[modifier.id]
        : undefined;
    const overridden = override !== undefined;
    if (override) {
      state = override;
      if (modifier.kind === "cap") triggered = override === "forfeited";
      else sourceRemainsEarned = override === "earned";
    }
    earnedGuaranteedById.set(modifier.id, earnedEligible && sourceRemainsEarned);
    return {
      id: modifier.id,
      kind: modifier.kind,
      label: modifier.label,
      description: modifier.description,
      state,
      overridden,
      applied: false,
      applicable,
      eligible,
      triggered,
      stepsUntilTriggered,
      sourceScore
    };
  });
  const resolvedById = new Map(resolved.map((r) => [r.id, r]));

  const lifts = (r: ResolvedModifier, include: (s: ModifierState) => boolean, forEarned = false) => {
    if (r.kind === "cap" || !include(r.state)) return false;
    if (forEarned && !(earnedGuaranteedById.get(r.id) ?? false)) return false;
    if (r.kind === "rescue") return r.eligible && (rescuePotentiallyApplicableById.get(r.id) ?? r.applicable);
    return true;
  };
  const buildScenarioFromIds = (name: Scenario["name"], ids: ReadonlySet<string>): Scenario => {
    const scenario: Scenario = {
      name,
      activeModifierIds: new Set(ids),
      rescues: new Set(),
      dimensionDeltas: new Map(),
      steps: [],
      sourceConstraints: new Map(),
      sourceExclusions: new Map(),
      rescueEligibilityConstraints: new Map()
    };
    for (const modifier of policy.modifiers) {
      if (modifier.kind === "cap") continue;
      if (!ids.has(modifier.id)) {
        // When a scenario drops an eligible unoverridden rescue whose source is open and whose
        // target can match the rescue trigger now or after improvement, prevent that open source
        // from taking a score that would activate the rescue on tiers that read the target.
        if ((name === "projection" || name === "base") && modifier.kind === "rescue") {
          const r = resolvedById.get(modifier.id);
          if (r && !r.overridden && r.eligible && (rescuePotentiallyApplicableById.get(r.id) ?? r.applicable)) {
            const source = baseItems.get(modifier.source_column_slug);
            if (source && (source.status === "upcoming" || source.status === "improvable")) {
              const list = scenario.sourceExclusions.get(modifier.source_column_slug) ?? [];
              list.push(modifier);
              scenario.sourceExclusions.set(modifier.source_column_slug, list);
            }
          }
        }
        continue;
      }
      if (modifier.kind === "rescue") {
        scenario.rescues.add(modifier.id);
        const watch = modifier.eligible_when?.no_unmet_slugs;
        if (name !== "earned" && watch && watch.length > 0) {
          const failValue = modifier.eligible_when?.fail_value ?? 0;
          for (const slug of ctx.expand(watch).slugs) {
            const watchedItem = baseItems.get(slug);
            if (watchedItem && (watchedItem.status === "upcoming" || watchedItem.status === "improvable")) {
              const list = scenario.rescueEligibilityConstraints.get(slug) ?? [];
              if (!list.includes(failValue)) list.push(failValue);
              scenario.rescueEligibilityConstraints.set(slug, list);
            }
          }
        }
      } else if (modifier.kind === "bonus_dimension") {
        scenario.dimensionDeltas.set(
          modifier.target_dimension_id,
          (scenario.dimensionDeltas.get(modifier.target_dimension_id) ?? 0) + modifier.delta
        );
      } else if (modifier.kind === "bonus_step") {
        scenario.steps.push({
          id: modifier.id,
          steps: modifier.steps,
          maxIndex: modifier.max_grade ? (tierIndex.get(modifier.max_grade) ?? 0) : 0
        });
      }
      if (name === "projection" && !resolvedById.get(modifier.id)?.overridden) {
        const source = baseItems.get(modifier.source_column_slug);
        if (source && (source.status === "upcoming" || source.status === "improvable")) {
          const list = scenario.sourceConstraints.get(modifier.source_column_slug) ?? [];
          list.push(modifier);
          scenario.sourceConstraints.set(modifier.source_column_slug, list);
        }
      }
    }
    return scenario;
  };
  const buildScenario = (name: Scenario["name"], include: (s: ModifierState) => boolean): Scenario => {
    const forEarned = name === "earned";
    const ids = new Set<string>();
    for (const modifier of policy.modifiers) {
      if (lifts(resolvedById.get(modifier.id)!, include, forEarned)) ids.add(modifier.id);
    }
    return buildScenarioFromIds(name, ids);
  };
  const includeProjection = (s: ModifierState) =>
    s === "earned" || (projectionMode === "assume_available" && s === "available");

  // Modifiers sharing a source_column_slug can stack in the projection only when a single
  // attainable score on that source satisfies all of them simultaneously. When an open source
  // column is also referenced by tier requirements, also keep attainable subsets (including
  // dropping the modifier) so requirements and modifiers are evaluated jointly.
  const requirementSlugs = new Set<string>();
  for (const tier of policy.tiers) {
    for (const req of tier.requirements) {
      for (const slug of ctx.expand(requirementPatterns(req)).slugs) requirementSlugs.add(slug);
    }
  }
  const buildProjectionScenarios = (): { scenarios: Scenario[]; truncated: boolean } => {
    const activeLifting = policy.modifiers.filter(
      (modifier): modifier is LiftingModifier =>
        modifier.kind !== "cap" && lifts(resolvedById.get(modifier.id)!, includeProjection, false)
    );
    const bySource = new Map<string, LiftingModifier[]>();
    for (const modifier of activeLifting) {
      const list = bySource.get(modifier.source_column_slug) ?? [];
      list.push(modifier);
      bySource.set(modifier.source_column_slug, list);
    }
    const fixedIds = new Set<string>();
    const choiceGroups: LiftingModifier[][][] = [];
    for (const [sourceSlug, group] of bySource) {
      const sourceColumn = columnBySlug.get(sourceSlug);
      const source = baseItems.get(sourceSlug);
      const sourceIsOpen = Boolean(source && (source.status === "upcoming" || source.status === "improvable"));
      const sourceInReq = sourceIsOpen && requirementSlugs.has(sourceSlug);
      const hasRescue = group.some((m) => m.kind === "rescue");
      const allOverridden = group.every((m) => resolvedById.get(m.id)!.overridden);
      const allNaturallyEarned = group.every((m) => {
        const r = resolvedById.get(m.id)!;
        return !r.overridden && r.state === "earned";
      });
      if (
        allOverridden ||
        (!sourceIsOpen && allNaturallyEarned) ||
        (!sourceInReq && !hasRescue && (group.length === 1 || allNaturallyEarned))
      ) {
        for (const m of group) fixedIds.add(m.id);
        continue;
      }
      const forcedEarned = group.filter((m) => {
        const r = resolvedById.get(m.id)!;
        return r.overridden && r.state === "earned";
      });
      if (!source) {
        for (const m of forcedEarned) fixedIds.add(m.id);
        continue;
      }
      const thresholds = group.flatMap(modifierThresholdsFor);
      const sourceHasBounds = Boolean(source.scale || (sourceColumn?.max_score != null && sourceColumn.max_score > 0));
      const candidates = sourceHasBounds
        ? source.status === "improvable"
          ? improvableScores(source, thresholds)
          : possibleScores(source, thresholds)
        : numericDomainCandidates(
            source.status === "improvable" && source.score !== null ? source.score : 0,
            Math.max(source.status === "improvable" && source.score !== null ? source.score : 0, ...thresholds) + 1,
            thresholds
          );
      const validCandidates =
        forcedEarned.length > 0
          ? candidates.filter((s) => forcedEarned.every((m) => modifierMatchesScore(m, s)))
          : candidates;
      if (validCandidates.length === 0) {
        for (const m of forcedEarned) fixedIds.add(m.id);
        continue;
      }
      const subsetMap = new Map<string, LiftingModifier[]>();
      for (const s of validCandidates) {
        const matched = group.filter((m) => modifierMatchesScore(m, s));
        if (matched.length === 0 && !sourceInReq && !hasRescue) continue;
        const key = matched.map((m) => m.id).join("\0");
        if (!subsetMap.has(key)) subsetMap.set(key, matched);
      }
      if (
        (sourceInReq || hasRescue) &&
        forcedEarned.length > 0 &&
        candidates.some((s) => group.every((m) => forcedEarned.includes(m) || !modifierMatchesScore(m, s)))
      ) {
        const key = forcedEarned.map((m) => m.id).join("\0");
        if (!subsetMap.has(key)) subsetMap.set(key, forcedEarned);
      }
      const subsets = [...subsetMap.values()];
      if (!sourceInReq && !hasRescue && subsets.some((subset) => subset.length === group.length)) {
        for (const m of group) fixedIds.add(m.id);
        continue;
      }
      const pruned =
        hasRescue || sourceInReq
          ? subsets
          : subsets.filter((subset) => {
              const ids = new Set(subset.map((m) => m.id));
              return !subsets.some(
                (other) => other.length > subset.length && [...ids].every((id) => other.some((o) => o.id === id))
              );
            });
      if (pruned.length === 0) {
        for (const m of forcedEarned) fixedIds.add(m.id);
      } else if (pruned.length === 1) {
        for (const m of pruned[0]) fixedIds.add(m.id);
      } else {
        const availCount = (subset: LiftingModifier[]) =>
          subset.filter((m) => resolvedById.get(m.id)?.state === "available").length;
        const firstOrder = (subset: LiftingModifier[]) =>
          subset.length === 0
            ? Infinity
            : Math.min(...subset.map((m) => policy.modifiers.findIndex((p) => p.id === m.id)));
        pruned.sort((a, b) => availCount(a) - availCount(b) || b.length - a.length || firstOrder(a) - firstOrder(b));
        choiceGroups.push(pruned);
      }
    }
    if (choiceGroups.length === 0) {
      return { scenarios: [buildScenarioFromIds("projection", fixedIds)], truncated: false };
    }
    const MAX_MODIFIER_SCENARIOS = 128;
    const scenarioIdSets: Set<string>[] = [];
    let truncated = false;
    const expandChoices = (idx: number, acc: Set<string>) => {
      if (scenarioIdSets.length >= MAX_MODIFIER_SCENARIOS) {
        truncated = true;
        return;
      }
      if (idx === choiceGroups.length) {
        scenarioIdSets.push(new Set(acc));
        return;
      }
      for (const subset of choiceGroups[idx]) {
        if (scenarioIdSets.length >= MAX_MODIFIER_SCENARIOS) {
          truncated = true;
          return;
        }
        const next = new Set(acc);
        for (const m of subset) next.add(m.id);
        expandChoices(idx + 1, next);
      }
    };
    expandChoices(0, fixedIds);
    return {
      scenarios: scenarioIdSets.map((ids) => buildScenarioFromIds("projection", ids)),
      truncated
    };
  };

  // ---- caps (collected before running scenarios so open untriggered caps are checked against
  // the same score assignment that confirms each tier above the cap's max_grade)
  const caps = policy.modifiers
    .filter((m): m is GradebookCapModifierV1 => m.kind === "cap")
    .map((m) => ({ modifier: m, resolved: resolvedById.get(m.id)!, index: tierIndex.get(m.max_grade) ?? 0 }));
  const openUntriggeredCaps = caps.filter((c) => {
    if (c.resolved.triggered || c.resolved.overridden) return false;
    const src = baseItems.get(c.modifier.source_column_slug);
    return Boolean(src && (src.status === "upcoming" || src.status === "improvable"));
  });

  const { scenarios: projectionScenarioSpecs, truncated: modifierSearchTruncated } = buildProjectionScenarios();
  const projectionResults = projectionScenarioSpecs.map((spec) => runScenario(ctx, spec, false, openUntriggeredCaps));
  const availableLiftCount = (result: ScenarioResult) =>
    [...result.scenario.activeModifierIds].filter((id) => resolvedById.get(id)?.state === "available").length;
  const projection = projectionResults.reduce((best, candidate) => {
    const bestIdx = best.steppedIndex === -1 ? Infinity : best.steppedIndex;
    const candIdx = candidate.steppedIndex === -1 ? Infinity : candidate.steppedIndex;
    if (candIdx !== bestIdx) return candIdx < bestIdx ? candidate : best;
    return availableLiftCount(candidate) < availableLiftCount(best) ? candidate : best;
  });
  const base = runScenario(
    ctx,
    buildScenario("base", () => false),
    false,
    openUntriggeredCaps
  );
  const earned = runScenario(
    ctx,
    buildScenario("earned", (s) => s === "earned"),
    true
  );

  for (const r of resolved) {
    r.applied =
      r.kind === "cap" ? r.triggered === true : r.applicable && projection.scenario.activeModifierIds.has(r.id);
  }

  const capIndex = caps.filter((c) => c.resolved.triggered).reduce((acc, c) => Math.max(acc, c.index), 0);
  const earnedCapIndex = caps.reduce((index, cap) => {
    const possible = cap.resolved.state === "available" || !baseItems.has(cap.modifier.source_column_slug);
    return cap.resolved.triggered || (!cap.resolved.overridden && possible) ? Math.max(index, cap.index) : index;
  }, capIndex);
  const capped = (i: number) => i < capIndex;
  const finalIndex = (stepped: number, cap = capIndex) => (stepped === -1 ? -1 : Math.max(stepped, cap));
  const gradeAt = (i: number) => (i === -1 ? fallback : policy.tiers[i].grade);

  const headlineIndex = finalIndex(projection.steppedIndex);
  const baseIndex = finalIndex(base.steppedIndex);
  const earnedIndex = finalIndex(earned.steppedIndex, earnedCapIndex);

  // ---- per-tier status
  const hasDefinitiveFailure = (t: TierScenarioResult): boolean =>
    Boolean(t.budgetDefinitivelyExceeded) ||
    t.requirements.some((requirement) => !requirement.reachable && !requirement.unknownSlugs?.length);
  const tierIsIndeterminate = (t: TierScenarioResult): boolean =>
    !hasDefinitiveFailure(t) &&
    (Boolean(t.jointIndeterminate) ||
      Boolean(t.indeterminateBudgets?.size) ||
      t.requirements.some((requirement) => Boolean(requirement.unknownSlugs?.length)));
  const viaStep = (result: ScenarioResult, j: number, useLockedIn = false): number => {
    if (result.scenario.steps.length === 0) return -1;
    if (!useLockedIn && (result.steppedIndex === -1 || result.steppedIndex > j)) return -1;
    for (let k = j + 1; k < result.tiers.length; k++) {
      const meets = useLockedIn ? result.tiers[k].lockedIn : result.tiers[k].direct;
      if (meets && landingIndex(k, result.scenario.steps) <= j) return k;
    }
    return -1;
  };
  const viaIndeterminateStep = (result: ScenarioResult, j: number): boolean => {
    if (result.scenario.steps.length === 0) return false;
    for (let k = j + 1; k < result.tiers.length; k++) {
      if (tierIsIndeterminate(result.tiers[k]) && landingIndex(k, result.scenario.steps) <= j) return true;
    }
    return false;
  };
  const scenarioIndeterminateForTier = (result: ScenarioResult, j: number): boolean =>
    tierIsIndeterminate(result.tiers[j]) ||
    viaIndeterminateStep(result, j) ||
    (capIndex > 0 &&
      j === capIndex &&
      result.tiers.some((t, k) => k < capIndex && (tierIsIndeterminate(t) || viaIndeterminateStep(result, k))));

  const selectProjectionForTier = (j: number): ScenarioResult => {
    if (projectionResults.length === 1) return projection;
    let best: ScenarioResult | null = null;
    let bestRank = Infinity;
    for (const candidate of projectionResults) {
      const direct = candidate.tiers[j].direct;
      const stepped = !direct && viaStep(candidate, j) !== -1;
      const cappedFrom =
        capIndex > 0 && j === capIndex && candidate.steppedIndex !== -1 && candidate.steppedIndex < capIndex;
      const rank = direct ? 0 : stepped ? 1 : cappedFrom ? 2 : Infinity;
      if (rank === Infinity) continue;
      if (
        best === null ||
        rank < bestRank ||
        (rank === bestRank && availableLiftCount(candidate) < availableLiftCount(best))
      ) {
        best = candidate;
        bestRank = rank;
      }
    }
    if (best) return best;
    const indeterminate = projectionResults.find((candidate) => scenarioIndeterminateForTier(candidate, j));
    return indeterminate ?? projection;
  };

  const tiers: TierEvaluation[] = policy.tiers.map((tier, j) => {
    const pScenario = selectProjectionForTier(j);
    const p = pScenario.tiers[j];
    const b = base.tiers[j];
    const projectedStepFrom = p.direct ? -1 : viaStep(pScenario, j);
    const earnedStepFrom = earned.tiers[j].lockedIn ? -1 : viaStep(earned, j, true);
    const cappedFromProjection =
      capIndex > 0 && j === capIndex && pScenario.steppedIndex !== -1 && pScenario.steppedIndex < capIndex
        ? pScenario.steppedIndex
        : -1;
    const cappedFromBase =
      capIndex > 0 && j === capIndex && base.steppedIndex !== -1 && base.steppedIndex < capIndex
        ? base.steppedIndex
        : -1;
    const cappedFromEarned =
      earnedCapIndex > 0 && j === earnedCapIndex && earned.steppedIndex !== -1 && earned.steppedIndex < earnedCapIndex
        ? earned.steppedIndex
        : -1;
    const ownProjectionReachable = p.direct || projectedStepFrom !== -1;
    const ownEarnedLockedIn = earned.tiers[j].lockedIn || earnedStepFrom !== -1;
    const reachableInProjection = ownProjectionReachable || cappedFromProjection !== -1;
    const reachableInBase = b.direct || viaStep(base, j) !== -1 || cappedFromBase !== -1;
    const isCapped = capped(j);
    let status: TierStatus;
    let blockedBy: TierEvaluation["blockedBy"];
    let via: string[] = [];
    if (isCapped) {
      status = "unreachable";
      blockedBy = "cap";
    } else if (j >= earnedCapIndex && (ownEarnedLockedIn || cappedFromEarned !== -1)) {
      status = "locked_in";
    } else if (reachableInBase) {
      status = "reachable";
    } else if (reachableInProjection) {
      status = "reachable_via_modifier";
      via = pScenario.scenario.steps.map((step) => step.id);
      const sourceIndex = ownProjectionReachable ? j : cappedFromProjection;
      const sourceTier = policy.tiers[sourceIndex];
      if (pScenario.tiers[sourceIndex].direct) {
        const scenarioNonStepLiftIds = [...pScenario.scenario.activeModifierIds].filter((id) => {
          const r = resolvedById.get(id);
          return r && (r.kind === "rescue" || r.kind === "bonus_dimension");
        });
        // Only the lifts this tier needs: those whose removal breaks it.
        via = scenarioNonStepLiftIds.filter((id) => {
          const withoutIds = new Set(pScenario.scenario.activeModifierIds);
          withoutIds.delete(id);
          const without = buildScenarioFromIds("projection", withoutIds);
          const avoidCapsForSource = openUntriggeredCaps.filter((c) => sourceIndex < c.index).map((c) => c.modifier);
          return !evaluateTierInScenario(
            ctx,
            sourceTier,
            applyRescues(ctx, without.rescues),
            without,
            avoidCapsForSource
          ).direct;
        });
        if (via.length === 0) via = scenarioNonStepLiftIds;
      }
    } else if (modifierSearchTruncated || scenarioIndeterminateForTier(pScenario, j)) {
      status = "indeterminate";
    } else {
      status = "unreachable";
      blockedBy = p.capBlocked ? "cap" : p.requirementsOk ? "retake_budget" : "requirements";
    }

    // Prescriptions describe the tier the student would actually work toward: this one, a lower
    // tier lifted here by a bonus step, or a higher tier reduced here by an active cap.
    const effectiveScenario = status === "locked_in" ? earned : pScenario;
    const viaCapSource =
      status === "locked_in"
        ? !ownEarnedLockedIn
          ? cappedFromEarned
          : -1
        : !ownProjectionReachable
          ? cappedFromProjection
          : -1;
    const stepFrom =
      viaCapSource !== -1
        ? effectiveScenario.tiers[viaCapSource][status === "locked_in" ? "lockedIn" : "direct"]
          ? -1
          : viaStep(effectiveScenario, viaCapSource, status === "locked_in")
        : status === "locked_in"
          ? earnedStepFrom
          : projectedStepFrom;
    const effectiveIndex = stepFrom !== -1 ? stepFrom : viaCapSource !== -1 ? viaCapSource : j;
    const effective = effectiveScenario.tiers[effectiveIndex];
    const prescriptions: Prescription[] = [];
    if (isCapped) {
      for (const c of caps.filter((c) => c.resolved.triggered && j < c.index)) {
        prescriptions.push({
          tone: "danger",
          text: `✗ ${c.modifier.label}: capped at ${c.modifier.max_grade} (${columnBySlug.get(c.modifier.source_column_slug)?.name ?? c.modifier.source_column_slug} = ${c.resolved.sourceScore})`,
          source: "cap",
          modifier_id: c.modifier.id
        });
      }
    } else {
      if (viaCapSource !== -1) {
        const activeCapLabels = caps.filter((c) => c.resolved.triggered && c.index === j).map((c) => c.modifier.label);
        prescriptions.push({
          tone: "warning",
          text: `⚠ ${listNames(activeCapLabels.length ? activeCapLabels : ["Cap"])}: ${policy.tiers[viaCapSource].grade} capped at ${tier.grade}`,
          source: "cap"
        });
      }
      if (stepFrom !== -1) {
        const stepIds = effectiveScenario.scenario.steps.map((step) => step.id);
        const names = stepIds.map((id) => resolvedById.get(id)!.label);
        prescriptions.push({
          tone: "bonus",
          text: `✦ Via ${listNames(names)}: ${policy.tiers[stepFrom].grade} lifted to ${policy.tiers[viaCapSource !== -1 ? viaCapSource : j].grade}`,
          source: "modifier",
          modifier_id: stepIds[0]
        });
      }
      for (const id of status === "reachable_via_modifier" &&
      effectiveScenario.tiers[viaCapSource !== -1 ? viaCapSource : j].direct
        ? via
        : []) {
        const r = resolvedById.get(id)!;
        prescriptions.push({
          tone: "bonus",
          text: `✦ ${r.state === "earned" ? "Earned" : "Needs"} ${r.label}${r.description ? `: ${r.description}` : ""}`,
          source: "modifier",
          modifier_id: id
        });
      }
      if (status === "indeterminate" && effective.jointIndeterminate) {
        prescriptions.push({
          tone: "info",
          text:
            effective.jointIndeterminateReason === "sample"
              ? "Overlapping requirements on continuous open items could not be resolved by finite score sampling"
              : "Overlapping requirements on open items exceeded the joint feasibility search limit",
          source: "requirement"
        });
      }
      prescriptions.push(...effective.requirements.map((r) => r.prescription));
      // Before a budget binds, improvement is unlimited and the requirement lines already say
      // what is needed.
      for (const [budgetId, n] of Object.entries(effective.retakesNeeded)) {
        const budget = budgets.get(budgetId)!;
        const capacity = budget.capacity;
        if (!Number.isFinite(capacity)) continue;
        const uncertainBudget = effective.indeterminateBudgets?.has(budgetId) ?? false;
        const approxBudget = effective.approximateBudgets?.has(budgetId) ?? false;
        const usedSuffix =
          budget.isAttemptBudget && budget.takenCount > 0
            ? ` (${budget.takenCount} of ${budget.budget.max_upgrades} already used)`
            : "";
        prescriptions.push({
          tone:
            uncertainBudget || approxBudget ? "info" : n > capacity ? "danger" : n === capacity ? "warning" : "info",
          text: uncertainBudget
            ? `${budget.budget.label}: retake feasibility search limit reached (at most ${n} needed; budget ${capacity})${usedSuffix}`
            : approxBudget
              ? `${budget.budget.label}: uses at most ${n} of ${capacity}${usedSuffix}`
              : n > capacity
                ? `✗ ${budget.budget.label}: needs ${n}, only ${capacity}${usedSuffix}`
                : `${budget.budget.label}: uses ${n} of ${capacity}${usedSuffix}`,
          source: "retake_budget"
        });
      }
      for (const c of caps) {
        if (c.resolved.triggered || j >= c.index) continue;
        const left = c.resolved.stepsUntilTriggered;
        if (c.resolved.state === "available" && left !== undefined && left <= (c.modifier.warn_within ?? 1)) {
          prescriptions.push({
            tone: "warning",
            text: `⚠ ${c.modifier.label}: ${left === 0 ? "the next one" : `${left} more`} before the ${c.modifier.max_grade} cap`,
            source: "cap",
            modifier_id: c.modifier.id
          });
        }
      }
    }

    return {
      grade: tier.grade,
      band: tier.band,
      description: tier.description,
      index: j,
      status,
      isHeadline: j === headlineIndex,
      blockedBy,
      via,
      retakesNeeded: effective.retakesNeeded,
      requirements: effective.requirements,
      prescriptions
    };
  });

  // ---- triage
  const headlineTier = headlineIndex === -1 ? null : tiers[headlineIndex];
  const indeterminateAboveHeadline = tiers
    .filter((t) => t.status === "indeterminate" && (headlineIndex === -1 || t.index < headlineIndex))
    .map((t) => t.grade);
  const headlineIndeterminate = indeterminateAboveHeadline.length > 0;
  const baseIndeterminateAboveOrAtHeadline =
    headlineIndex !== -1 &&
    base.tiers.some((t, idx) => !capped(idx) && idx <= headlineIndex && !t.direct && tierIsIndeterminate(t));
  const baseHasIndeterminate = base.tiers.some(
    (t, idx) => !capped(idx) && (baseIndex === -1 || idx < baseIndex) && !t.direct && tierIsIndeterminate(t)
  );
  const allSlugsRead = new Set(projection.tiers.flatMap((t) => t.requirements.flatMap((r) => r.missingClosed)));
  const liftingKinds = new Set(["bonus_step", "bonus_dimension", "rescue"]);
  const triageFlags: GradingPolicyTriageFlags = {
    topUnreachable: tiers[0]?.status === "unreachable",
    bonusDependent: headlineIndex !== baseIndex && !baseIndeterminateAboveOrAtHeadline,
    capped: projection.steppedIndex !== -1 && capIndex > projection.steppedIndex,
    bonusMissed: resolved.some((r) => liftingKinds.has(r.kind) && r.state === "forfeited" && r.applicable),
    hasUnmet: false,
    needsFollowup: false,
    hasMissingClosed: allSlugsRead.size > 0,
    rescueEligible: resolved.some((r) => r.kind === "rescue" && r.state === "available" && r.applicable && r.eligible),
    hasIndeterminate: tiers.some((t) => t.status === "indeterminate") || baseHasIndeterminate
  };
  triageFlags.hasUnmet =
    (headlineIndex === -1 && !headlineIndeterminate) ||
    triageFlags.capped ||
    triageFlags.hasMissingClosed ||
    (headlineTier?.prescriptions.some((p) => p.tone === "danger") ?? false);
  triageFlags.needsFollowup =
    (headlineTier?.prescriptions.some((p) => p.tone === "warning") ?? false) ||
    (triageFlags.bonusDependent &&
      resolved.some((r) => r.applied && r.state === "available" && liftingKinds.has(r.kind)));

  return {
    projectionMode,
    headlineGrade: gradeAt(headlineIndex),
    headlineIndeterminate,
    indeterminateAboveHeadline,
    baseHeadlineGrade: gradeAt(baseIndex),
    earnedGrade: gradeAt(earnedIndex),
    earnedPreCapGrade: gradeAt(earned.steppedIndex),
    projectedPreCapGrade: gradeAt(projection.steppedIndex),
    modifiers: resolved,
    tiers,
    triageFlags,
    unknownSlugs: [...ctx.unknown].sort()
  };
}

// =============================================================================================
// Templates
// =============================================================================================

/**
 * CS 4130 (Spring 2027) band grading: 13 Pass slots (five single requirements, five code walks,
 * the manifest and the memos as one slot each, and the final exam), Credit items, Distinction
 * units, an oral check that lifts a Below Pass exam to Pass, and an attendance cap at B.
 */
export function createCS4130PolicyTemplate(): GradebookGradingPolicyV1 {
  const passUnmet = (max: number): GradebookRequirementV1 => ({
    kind: "count_at_most",
    label: "Pass requirements unmet",
    targets: ["pass-*", "walk-*", "exam-paper"],
    shared_groups: [
      { label: "Assurance manifest", slugs: ["manifest-*"], fail_op: "==", fail_value: 0 },
      { label: "Milestone memos", slugs: ["memo-*"], fail_op: "==", fail_value: 0 }
    ],
    threshold: { op: "==", value: 0 },
    max_count: max
  });
  const credit = (min: number): GradebookRequirementV1 => ({
    kind: "weighted_sum_at_least",
    label: "Credit items",
    terms: [
      { slug: "credit-*", points: 1, when: { op: "==", value: 1 } },
      { slug: "exam-paper", points: 1, when: { op: ">=", value: 2 } }
    ],
    min_total: min,
    dimension_id: "credit"
  });
  const distinction: GradebookRequirementV1 = {
    kind: "weighted_sum_at_least",
    label: "Distinction units",
    terms: [
      { slug: "dist-*", points: 1, when: { op: "==", value: 1 } },
      { slug: "exam-paper", points: 2, when: { op: ">=", value: 3 } }
    ],
    min_total: 4,
    dimension_id: "distinction"
  };
  return {
    version: 1,
    bonus_projection_mode: "assume_available",
    fallback_grade: "F",
    instructor_display: { cell_style: "pill", label_style: "short", row_style: "borders" },
    student_display: { show_earned_so_far: true },
    modifiers: [
      {
        id: "oral-check",
        kind: "rescue",
        label: "Oral check",
        description: "Passing the oral check lifts a Below Pass exam to Pass, never higher.",
        source_column_slug: "exam-oral",
        target_slug: "exam-paper",
        lifts_from_op: "==",
        lifts_from_value: 0,
        lifts_to_value: 1,
        earned_value: 1,
        forfeited_value: 0,
        eligible_when: { no_unmet_slugs: ["walk-*"], fail_value: 0 }
      },
      {
        id: "attendance-cap",
        kind: "cap",
        label: "Attendance",
        description: "More than four sessions missed caps the letter at B.",
        source_column_slug: "sessions-missed",
        max_grade: "B",
        threshold_op: ">",
        threshold_value: 4
      }
    ],
    tiers: [
      { grade: "A", band: "Distinction", requirements: [passUnmet(0), credit(3), distinction] },
      { grade: "A-", band: "Credit", requirements: [passUnmet(0), credit(3)] },
      { grade: "B+", band: "Pass + 2 Credit", requirements: [passUnmet(0), credit(2)] },
      { grade: "B", band: "Pass", requirements: [passUnmet(0)] },
      { grade: "C+", band: "1–2 unmet", requirements: [passUnmet(2)] },
      { grade: "C", band: "3–4 unmet", requirements: [passUnmet(4)] },
      { grade: "D", band: "5–6 unmet", requirements: [passUnmet(6)] }
    ]
  };
}

/**
 * CS 2000 specs grading: 13 skills (2 Meets, 1 Approaching, 0 Not yet) with three final-day
 * retakes, ten assignment chats averaged after dropping the lowest two, three pairing sessions
 * weighted 10/45/45, a reflections bonus worth one letter step, and a lab-partner bonus of +5 on
 * the chat average.
 */
export function createCS2000PolicyTemplate(options: { retakesBindingFrom?: string } = {}): GradebookGradingPolicyV1 {
  const ladder: { grade: string; minMeets: number; maxNotYet: number; chat: number; pair: number }[] = [
    { grade: "A", minMeets: 12, maxNotYet: 0, chat: 80, pair: 80 },
    { grade: "A-", minMeets: 12, maxNotYet: 0, chat: 70, pair: 70 },
    { grade: "B+", minMeets: 9, maxNotYet: 0, chat: 70, pair: 70 },
    { grade: "B", minMeets: 9, maxNotYet: 0, chat: 60, pair: 60 },
    { grade: "B-", minMeets: 9, maxNotYet: 0, chat: 50, pair: 50 },
    { grade: "C+", minMeets: 7, maxNotYet: 1, chat: 60, pair: 60 },
    { grade: "C", minMeets: 7, maxNotYet: 1, chat: 50, pair: 50 },
    { grade: "C-", minMeets: 7, maxNotYet: 1, chat: 40, pair: 40 },
    { grade: "D+", minMeets: 0, maxNotYet: 5, chat: 50, pair: 0 },
    { grade: "D", minMeets: 0, maxNotYet: 5, chat: 40, pair: 0 },
    { grade: "D-", minMeets: 0, maxNotYet: 5, chat: 0, pair: 0 }
  ];
  return {
    version: 1,
    bonus_projection_mode: "assume_available",
    fallback_grade: "F",
    instructor_display: { cell_style: "pill", label_style: "short", row_style: "borders" },
    shared_retake_budgets: [
      {
        id: "final-retakes",
        label: "Final-day retakes",
        target_slugs: ["skill-*"],
        max_upgrades: 3,
        ...(options.retakesBindingFrom ? { binding_from: options.retakesBindingFrom } : {})
      }
    ],
    modifiers: [
      {
        id: "reflections",
        kind: "bonus_step",
        label: "Reflections bonus",
        description: "Complete every reflection to raise the letter one step.",
        steps: 1,
        source_column_slug: "bonus-reflections",
        earned_value: 1,
        forfeited_value: 0
      },
      {
        id: "lab-partner",
        kind: "bonus_dimension",
        label: "Lab partner bonus",
        description: "+5 on the assignment chat average.",
        target_dimension_id: "chat",
        delta: 5,
        source_column_slug: "bonus-lab-partner",
        earned_value: 1,
        forfeited_value: 0
      }
    ],
    tiers: ladder.map((row) => {
      const requirements: GradebookRequirementV1[] = [];
      if (row.minMeets > 0) {
        requirements.push({
          kind: "count_at_least",
          label: "Skills at Meets",
          targets: ["skill-*"],
          threshold: { op: ">=", value: 2 },
          min_count: row.minMeets,
          retake_budget_id: "final-retakes"
        });
      }
      requirements.push({
        kind: "count_at_most",
        label: "Skills at Not yet",
        targets: ["skill-*"],
        threshold: { op: "==", value: 0 },
        max_count: row.maxNotYet,
        retake_budget_id: "final-retakes"
      });
      if (row.chat > 0) {
        requirements.push({
          kind: "weighted_avg_at_least",
          label: "Assignment chats",
          items: [{ slug: "chat-*", weight: 1 }],
          drop_lowest: 2,
          min_pct: row.chat,
          dimension_id: "chat"
        });
      }
      if (row.pair > 0) {
        requirements.push({
          kind: "weighted_avg_at_least",
          label: "Pairing",
          items: [
            { slug: "pair-1", weight: 10 },
            { slug: "pair-2", weight: 45 },
            { slug: "pair-3", weight: 45 }
          ],
          min_pct: row.pair,
          dimension_id: "pair"
        });
      }
      return { grade: row.grade, requirements };
    })
  };
}

/**
 * CS 2100 (Program Design and Implementation I) threshold grading: equally weighted Homework,
 * Labs (lowest 1 dropped), Codewalks, and Exam Topics (each topic's score is the max of two
 * attempts, kept open until its second attempt closes), all rounded to the nearest percent, plus
 * a Lecture Activity bump (+1 row for >= 70%, never bumping an F).
 */
export function createCS2100PolicyTemplate(): GradebookGradingPolicyV1 {
  const ladder: { grade: string; coursework: number; topics: number }[] = [
    { grade: "A", coursework: 80, topics: 93 },
    { grade: "A-", coursework: 76, topics: 90 },
    { grade: "B+", coursework: 73, topics: 86 },
    { grade: "B", coursework: 70, topics: 83 },
    { grade: "B-", coursework: 66, topics: 80 },
    { grade: "C+", coursework: 63, topics: 76 },
    { grade: "C", coursework: 60, topics: 73 },
    { grade: "C-", coursework: 56, topics: 70 },
    { grade: "D+", coursework: 53, topics: 66 },
    { grade: "D", coursework: 50, topics: 63 },
    { grade: "D-", coursework: 46, topics: 60 }
  ];
  return {
    version: 1,
    bonus_projection_mode: "assume_available",
    fallback_grade: "F",
    instructor_display: { cell_style: "pill", label_style: "short", row_style: "borders" },
    modifiers: [
      {
        id: "lecture-activity-bump",
        kind: "bonus_step",
        label: "Lecture activity bump",
        description: "70% or higher on lecture activities bumps a passing grade up one row (not from F).",
        steps: 1,
        source_column_slug: "lecture-activities",
        earned_op: ">=",
        earned_value: 70,
        rounding: "nearest"
      }
    ],
    tiers: ladder.map((row) => ({
      grade: row.grade,
      requirements: [
        {
          kind: "weighted_avg_at_least",
          label: "Homework",
          items: [{ slug: "hw-*", weight: 1 }],
          min_pct: row.coursework,
          rounding: "nearest",
          dimension_id: "homework"
        },
        {
          kind: "weighted_avg_at_least",
          label: "Labs",
          items: [{ slug: "lab-*", weight: 1 }],
          drop_lowest: 1,
          min_pct: row.coursework,
          rounding: "nearest",
          dimension_id: "labs"
        },
        {
          kind: "weighted_avg_at_least",
          label: "Codewalks",
          items: [{ slug: "codewalk-*", weight: 1 }],
          min_pct: row.coursework,
          rounding: "nearest",
          dimension_id: "codewalks"
        },
        {
          kind: "weighted_avg_at_least",
          label: "Exam topics",
          items: [{ slug: "topic-*", weight: 1 }],
          min_pct: row.topics,
          rounding: "nearest",
          dimension_id: "exam-topics"
        }
      ]
    }))
  };
}
