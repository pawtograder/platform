/**
 * Gradebook ladders, modifiers and categorical scales.
 *
 * Two versioned JSON documents, stored by 20261212120000_gradebook_ladders_and_scales.sql:
 *
 * - `gradebook_columns.scale` (GradebookColumnScaleV1): what a column's scores mean, such as
 *   2 = "Verified", 1 = "Needs follow-up", 0 = "Unmet".
 * - `gradebooks.grading_policy` (GradebookGradingPolicyV1): the letter ladder. Each tier is a
 *   letter with requirements over columns; modifiers lift a letter (bonus steps, bonus points on
 *   one dimension, rescues of a failed item) or cap it; shared retake budgets limit how many scored
 *   items can still be improved.
 *
 * `evaluateGradingPolicy` is a pure solver over one student's scores. For every tier it says
 * whether the tier is locked in, reachable, reachable only through a modifier, or unreachable,
 * and what the student still has to do. It never reads the database and never writes a grade:
 * the course's own computed columns stay the grade of record.
 *
 * Design record: docs/adr/gradebook-ladders-and-scales.md.
 */
import { z } from "zod";

// =============================================================================================
// Shared vocabulary
// =============================================================================================

export const SCALE_TONES = ["success", "warning", "danger", "info", "neutral"] as const;
export type ScaleTone = (typeof SCALE_TONES)[number];

/** Tones of a prescription: the scale tones, plus `bonus` for a modifier that lifts a grade. */
export type PrescriptionTone = ScaleTone | "bonus";

export type ModifierState = "earned" | "available" | "forfeited";
export type ProjectionMode = "assume_available" | "base_only";

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("; ");
}

// =============================================================================================
// Column scales
// =============================================================================================

const finiteNumber = z.number().finite();
const nonBlank = z.string().trim().min(1);

export const GradebookColumnScaleEntrySchema = z.object({
  value: finiteNumber,
  label: nonBlank,
  short_label: nonBlank.optional(),
  tone: z.enum(SCALE_TONES)
});

export const GradebookColumnScaleV1Schema = z
  .object({
    version: z.literal(1),
    entries: z.array(GradebookColumnScaleEntrySchema).min(1)
  })
  .superRefine((scale, ctx) => {
    const seen = new Set<number>();
    scale.entries.forEach((entry, i) => {
      if (seen.has(entry.value)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", i, "value"], message: "duplicate value" });
      }
      seen.add(entry.value);
    });
  });

export type GradebookColumnScaleEntry = z.infer<typeof GradebookColumnScaleEntrySchema>;
export type GradebookColumnScaleV1 = z.infer<typeof GradebookColumnScaleV1Schema>;

/**
 * Validate `gradebook_columns.scale`. NULL (no scale, a numeric column) parses to `value: null`.
 * Entries come back sorted by value, highest first.
 */
export function parseColumnScale(raw: unknown): ParseResult<GradebookColumnScaleV1 | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const parsed = GradebookColumnScaleV1Schema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: formatZodError(parsed.error) };
  return { ok: true, value: { ...parsed.data, entries: [...parsed.data.entries].sort((a, b) => b.value - a.value) } };
}

/** The scale, or null when there is none or it is invalid. For display code that must not throw. */
export function columnScaleOrNull(raw: unknown): GradebookColumnScaleV1 | null {
  const parsed = parseColumnScale(raw);
  return parsed.ok ? parsed.value : null;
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

const DANGER_LABEL = /\b(un ?met|not|below|fail(ed|ing)?|missing|missed|no[- ]show|absent|incomplete|insufficient)\b/i;
const WARNING_LABEL =
  /\b(follow[- ]?up|approach(ing)?|partial(ly)?|developing|revis(e|ion)|pending|almost|progress)\b/i;
const SUCCESS_LABEL =
  /\b(met|meets|pass(ed)?|verified|complete(d)?|credit|distinction|mastery|mastered|exceeds|proficient|excellent|yes|done|accepted|approved)\b/i;

function inferTone(label: string, index: number, count: number): ScaleTone {
  if (DANGER_LABEL.test(label)) return "danger";
  if (WARNING_LABEL.test(label)) return "warning";
  if (SUCCESS_LABEL.test(label)) return "success";
  if (count === 1) return "neutral";
  if (index === 0) return "success";
  if (index === count - 1) return "danger";
  return count === 3 ? "warning" : "info";
}

/**
 * Infer a scale from an existing `customLabel(score, [v1, "Label 1"; v2, "Label 2"; ...])` render
 * expression, so a course that wrote its labels into render expressions gets a scale without
 * retyping them. Tones come from the label's words ("Unmet" is danger, "Needs follow-up" is
 * warning, "Verified" is success), then from position (highest success, lowest danger). Returns
 * null for any other render expression.
 */
export function inferScaleFromRenderExpression(
  renderExpression: string | null | undefined
): GradebookColumnScaleV1 | null {
  if (!renderExpression) return null;
  const match = renderExpression.match(/customLabel\s*\(\s*score\s*,\s*\[([\s\S]*)\]\s*\)/);
  if (!match) return null;
  const rows = match[1]
    .split(";")
    .map((row) => row.trim())
    .filter((row) => row.length > 0);
  const parsedRows: { value: number; label: string }[] = [];
  for (const row of rows) {
    const cell = row.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')$/);
    if (!cell) return null;
    const label = (cell[2] ?? cell[3] ?? "").replace(/\\(.)/g, "$1").trim();
    if (!label) return null;
    parsedRows.push({ value: Number(cell[1]), label });
  }
  if (parsedRows.length === 0) return null;
  const sorted = [...parsedRows].sort((a, b) => b.value - a.value);
  if (new Set(sorted.map((r) => r.value)).size !== sorted.length) return null;
  return {
    version: 1,
    entries: sorted.map((r, i) => ({ value: r.value, label: r.label, tone: inferTone(r.label, i, sorted.length) }))
  };
}

// =============================================================================================
// Grading policy schema
// =============================================================================================

const slugPattern = nonBlank;
const comparisonOp = z.enum([">=", "==", "<="]);

const ThresholdSchema = z.object({ op: comparisonOp, value: finiteNumber });

const CountAtLeastSchema = z.object({
  kind: z.literal("count_at_least"),
  label: nonBlank.optional(),
  targets: z.array(slugPattern).min(1),
  threshold: ThresholdSchema,
  min_count: z.number().int().min(0),
  retake_budget_id: nonBlank.optional()
});

const SharedGroupSchema = z.object({
  label: nonBlank,
  slugs: z.array(slugPattern).min(1),
  fail_op: z.enum(["==", "<="]),
  fail_value: finiteNumber
});

const CountAtMostSchema = z.object({
  kind: z.literal("count_at_most"),
  label: nonBlank.optional(),
  targets: z.array(slugPattern),
  shared_groups: z.array(SharedGroupSchema).optional(),
  threshold: ThresholdSchema,
  max_count: z.number().int().min(0),
  retake_budget_id: nonBlank.optional()
});

const WeightedAvgAtLeastSchema = z.object({
  kind: z.literal("weighted_avg_at_least"),
  label: nonBlank.optional(),
  items: z.array(z.object({ slug: slugPattern, weight: z.number().finite().positive() })).min(1),
  drop_lowest: z.number().int().min(0).optional(),
  min_pct: z.number().finite().min(0),
  dimension_id: nonBlank.optional()
});

const WeightedSumAtLeastSchema = z.object({
  kind: z.literal("weighted_sum_at_least"),
  label: nonBlank.optional(),
  terms: z
    .array(
      z.object({
        slug: slugPattern,
        points: z.number().finite().positive(),
        when: z.object({ op: z.enum([">=", "=="]), value: finiteNumber }).optional()
      })
    )
    .min(1),
  min_total: z.number().finite().min(0),
  dimension_id: nonBlank.optional()
});

export const GradebookRequirementV1Schema = z.discriminatedUnion("kind", [
  CountAtLeastSchema,
  CountAtMostSchema,
  WeightedAvgAtLeastSchema,
  WeightedSumAtLeastSchema
]);

const modifierBase = {
  id: nonBlank,
  label: nonBlank,
  description: z.string().optional(),
  source_column_slug: nonBlank
};

const BonusStepSchema = z.object({
  ...modifierBase,
  kind: z.literal("bonus_step"),
  steps: z.number().int().positive(),
  max_grade: nonBlank.optional(),
  earned_value: finiteNumber,
  available_value: finiteNumber.optional(),
  forfeited_value: finiteNumber.optional()
});

const BonusDimensionSchema = z.object({
  ...modifierBase,
  kind: z.literal("bonus_dimension"),
  target_dimension_id: nonBlank,
  delta: finiteNumber,
  earned_value: finiteNumber,
  available_value: finiteNumber.optional(),
  forfeited_value: finiteNumber.optional()
});

const RescueSchema = z.object({
  ...modifierBase,
  kind: z.literal("rescue"),
  target_slug: nonBlank,
  lifts_from_op: z.enum(["<=", "=="]),
  lifts_from_value: finiteNumber,
  lifts_to_value: finiteNumber,
  earned_value: finiteNumber,
  forfeited_value: finiteNumber.optional(),
  eligible_when: z
    .object({
      no_unmet_slugs: z.array(slugPattern).optional(),
      fail_value: finiteNumber.optional()
    })
    .optional()
});

const CapSchema = z.object({
  ...modifierBase,
  kind: z.literal("cap"),
  max_grade: nonBlank,
  threshold_op: z.enum([">", ">=", "<", "<="]),
  threshold_value: finiteNumber,
  /** Warn while the source is at most this many steps from triggering the cap. Default 1. */
  warn_within: z.number().int().min(0).optional()
});

export const GradebookModifierV1Schema = z.discriminatedUnion("kind", [
  BonusStepSchema,
  BonusDimensionSchema,
  RescueSchema,
  CapSchema
]);

const TierSchema = z.object({
  grade: nonBlank,
  band: nonBlank.optional(),
  description: z.string().optional(),
  requirements: z.array(GradebookRequirementV1Schema)
});

const RetakeBudgetSchema = z.object({
  id: nonBlank,
  label: nonBlank,
  target_slugs: z.array(slugPattern).min(1),
  max_upgrades: z.number().int().min(0),
  /**
   * ISO date from which the budget binds. Before it, improvement is unlimited (regular
   * reassessments are still running); from it, only `max_upgrades` more items can improve.
   * Absent = always binding.
   */
  binding_from: z.string().datetime({ offset: true }).or(z.string().date()).optional()
});

export const GradebookGradingPolicyV1Schema = z
  .object({
    version: z.literal(1),
    bonus_projection_mode: z.enum(["assume_available", "base_only"]),
    /** Grade shown when no tier is reachable. Default "F". */
    fallback_grade: nonBlank.optional(),
    shared_retake_budgets: z.array(RetakeBudgetSchema).optional(),
    modifiers: z.array(GradebookModifierV1Schema),
    tiers: z.array(TierSchema).min(1)
  })
  .superRefine((policy, ctx) => {
    const grades = new Set<string>();
    policy.tiers.forEach((tier, i) => {
      if (grades.has(tier.grade)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tiers", i, "grade"], message: "duplicate grade" });
      }
      grades.add(tier.grade);
    });
    if (policy.fallback_grade && grades.has(policy.fallback_grade)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["fallback_grade"], message: "fallback grade is also a tier" });
    }
    const budgetIds = new Set<string>();
    (policy.shared_retake_budgets ?? []).forEach((budget, i) => {
      if (budgetIds.has(budget.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["shared_retake_budgets", i, "id"],
          message: "duplicate id"
        });
      }
      budgetIds.add(budget.id);
    });
    const dimensions = new Set<string>();
    policy.tiers.forEach((tier, ti) =>
      tier.requirements.forEach((req, ri) => {
        if ("retake_budget_id" in req && req.retake_budget_id && !budgetIds.has(req.retake_budget_id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["tiers", ti, "requirements", ri, "retake_budget_id"],
            message: `unknown retake budget "${req.retake_budget_id}"`
          });
        }
        if ("dimension_id" in req && req.dimension_id) dimensions.add(req.dimension_id);
      })
    );
    const modifierIds = new Set<string>();
    policy.modifiers.forEach((modifier, i) => {
      if (modifierIds.has(modifier.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["modifiers", i, "id"], message: "duplicate id" });
      }
      modifierIds.add(modifier.id);
      if ((modifier.kind === "cap" || modifier.kind === "bonus_step") && modifier.max_grade) {
        if (!grades.has(modifier.max_grade)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["modifiers", i, "max_grade"],
            message: `"${modifier.max_grade}" is not a tier grade`
          });
        }
      }
      if (modifier.kind === "bonus_dimension" && !dimensions.has(modifier.target_dimension_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["modifiers", i, "target_dimension_id"],
          message: `no requirement has dimension_id "${modifier.target_dimension_id}"`
        });
      }
    });
  });

export type GradebookRequirementV1 = z.infer<typeof GradebookRequirementV1Schema>;
export type GradebookModifierV1 = z.infer<typeof GradebookModifierV1Schema>;
export type GradebookTierV1 = z.infer<typeof TierSchema>;
export type GradebookRetakeBudgetV1 = z.infer<typeof RetakeBudgetSchema>;
export type GradebookGradingPolicyV1 = z.infer<typeof GradebookGradingPolicyV1Schema>;

/** Validate `gradebooks.grading_policy`. NULL (no ladder) parses to `value: null`. */
export function parseGradingPolicy(raw: unknown): ParseResult<GradebookGradingPolicyV1 | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const parsed = GradebookGradingPolicyV1Schema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: formatZodError(parsed.error) };
  return { ok: true, value: parsed.data };
}

// =============================================================================================
// Solver inputs and outputs
// =============================================================================================

/** The columns the policy reads. A gradebook_columns row satisfies this. */
export type GradingPolicyColumn = {
  slug: string;
  name?: string | null;
  max_score?: number | null;
  is_locked?: boolean | null;
  scale?: unknown;
};

/** One student's value for a column: the effective score (override first), or a bare number. */
export type GradingPolicyStudentValue =
  | { score: number | null; is_missing?: boolean | null; is_excused?: boolean | null }
  | number
  | null
  | undefined;

export type EvaluateGradingPolicyOptions = {
  projectionMode?: ProjectionMode;
  modifierOverrides?: Record<string, ModifierState>;
  /** "Now", for retake budgets with `binding_from`. Default: the current time. */
  now?: Date;
};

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
  retakeBudgetId?: string;
  /** For averages: the lowest score needed on every open item (integer percent). */
  minNeededPct?: number;
  missingClosed: string[];
  prescription: Prescription;
};

export type TierStatus = "locked_in" | "reachable" | "reachable_via_modifier" | "unreachable";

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
  /** The top tier is out of reach without any lifting modifier. */
  baseTopUnreachable: boolean;
  /** The headline grade differs from the grade without lifting modifiers. */
  modifierDependent: boolean;
  /** A cap lowers the headline grade. */
  capped: boolean;
  /** A lifting modifier is forfeited. */
  modifierForfeited: boolean;
  hasDanger: boolean;
  hasWarning: boolean;
  /** A column the ladder reads is closed with no score, or marked missing. */
  hasMissingClosed: boolean;
  /** A rescue the student is eligible for is still open and would lift a failed item. */
  rescueAvailable: boolean;
};

export type GradingPolicyEvaluation = {
  projectionMode: ProjectionMode;
  /** Best grade reachable in the projection (earned modifiers, plus available ones when assumed), after caps. */
  headlineGrade: string;
  /** Best grade reachable with no lifting modifier at all, after caps. */
  baseHeadlineGrade: string;
  /** Highest grade already guaranteed: every open item at its worst, earned modifiers only, after caps. */
  earnedGrade: string;
  modifiers: ResolvedModifier[];
  tiers: TierEvaluation[];
  triageFlags: GradingPolicyTriageFlags;
  /** Non-glob slugs the policy names that no column has. */
  unknownSlugs: string[];
};

// =============================================================================================
// Solver internals
// =============================================================================================

const EPS = 1e-9;

type ItemValue = {
  slug: string;
  name: string;
  status: ItemStatus;
  /** Effective score (after rescues); null when there is none. */
  score: number | null;
  maxScore: number;
  scale: GradebookColumnScaleV1 | null;
};

type Scenario = {
  name: "projection" | "base" | "earned";
  rescues: Set<string>;
  dimensionDeltas: Map<string, number>;
  steps: { id: string; steps: number; maxIndex: number }[];
};

type Context = {
  policy: GradebookGradingPolicyV1;
  columns: GradingPolicyColumn[];
  columnBySlug: Map<string, GradingPolicyColumn>;
  baseItems: Map<string, ItemValue>;
  budgets: Map<string, { budget: GradebookRetakeBudgetV1; capacity: number }>;
  unknown: Set<string>;
};

function isGlob(pattern: string) {
  return /[*?[]/.test(pattern);
}

function globToRegExp(pattern: string): RegExp {
  let re = "";
  for (const ch of pattern) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function expandSlugs(ctx: Context, patterns: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const pattern of patterns) {
    if (isGlob(pattern)) {
      const re = globToRegExp(pattern);
      for (const col of ctx.columns) {
        if (re.test(col.slug) && !seen.has(col.slug)) {
          seen.add(col.slug);
          out.push(col.slug);
        }
      }
    } else if (ctx.columnBySlug.has(pattern)) {
      if (!seen.has(pattern)) {
        seen.add(pattern);
        out.push(pattern);
      }
    } else {
      ctx.unknown.add(pattern);
    }
  }
  return out;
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
  is_missing: boolean;
  is_excused: boolean;
} {
  if (raw === null || raw === undefined) return { score: null, is_missing: false, is_excused: false };
  if (typeof raw === "number")
    return { score: Number.isFinite(raw) ? raw : null, is_missing: false, is_excused: false };
  const score = raw.score === null || raw.score === undefined || !Number.isFinite(raw.score) ? null : raw.score;
  return { score, is_missing: Boolean(raw.is_missing), is_excused: Boolean(raw.is_excused) };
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

function budgetCost(ctx: Context, budgetId: string | undefined, slug: string): { budgeted: boolean } {
  if (!budgetId) return { budgeted: false };
  const budget = ctx.budgets.get(budgetId);
  if (!budget) return { budgeted: false };
  const inBudget = budget.budget.target_slugs.some((p) => (isGlob(p) ? globToRegExp(p).test(slug) : p === slug));
  return { budgeted: inBudget };
}

// ---- count_at_least -----------------------------------------------------------------------------

function evalCountAtLeast(
  ctx: Context,
  items: Map<string, ItemValue>,
  req: z.infer<typeof CountAtLeastSchema>,
  index: number
): RequirementEvaluation {
  const label = req.label ?? "Items";
  const slugs = expandSlugs(ctx, req.targets);
  let lockedMeets = 0;
  let improvableMeets = 0;
  let upcoming = 0;
  let freeUpgrades = 0;
  let budgetedUpgrades = 0;
  const missingClosed: string[] = [];
  for (const slug of slugs) {
    const item = items.get(slug)!;
    const meets = item.score !== null && compare(item.score, req.threshold.op, req.threshold.value);
    switch (item.status) {
      case "excused":
        break;
      case "missing":
        missingClosed.push(slug);
        break;
      case "upcoming":
        upcoming++;
        break;
      case "locked":
        if (meets) lockedMeets++;
        break;
      case "improvable":
        if (meets) improvableMeets++;
        else if (budgetCost(ctx, req.retake_budget_id, slug).budgeted) budgetedUpgrades++;
        else freeUpgrades++;
        break;
    }
  }
  const current = lockedMeets + improvableMeets;
  const worst = current;
  const freeBest = current + upcoming + freeUpgrades;
  const best = freeBest + budgetedUpgrades;
  const upgradesNeeded = Math.max(0, req.min_count - freeBest);
  const reachable = best >= req.min_count;
  const lockedIn = worst >= req.min_count;
  const target = req.min_count;
  const meetsLabel = thresholdLabel(items.get(slugs[0]), req.threshold.op, req.threshold.value);
  let prescription: Prescription;
  if (lockedIn) {
    prescription = {
      tone: "success",
      text: `✓ ${label}: ${current}/${target} at ${meetsLabel}`,
      source: "requirement"
    };
  } else if (!reachable) {
    prescription = {
      tone: "danger",
      text: `✗ ${label}: at most ${best} of ${target} can reach ${meetsLabel}`,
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
  /** Fails now, but every failing member is improvable: fixing costs `cost` budgeted retakes. */
  fixable: boolean;
  cost: number;
  /** Passes now, but an open member could still fail it. */
  pending: boolean;
  missing: string[];
};

function evalCountAtMost(
  ctx: Context,
  items: Map<string, ItemValue>,
  req: z.infer<typeof CountAtMostSchema>,
  index: number
): RequirementEvaluation {
  const label = req.label ?? "Unmet";
  const groups = (req.shared_groups ?? []).map((g) => ({ ...g, members: expandSlugs(ctx, g.slugs) }));
  const grouped = new Set(groups.flatMap((g) => g.members));
  const singles = expandSlugs(ctx, req.targets).filter((s) => !grouped.has(s));

  const memberSlot = (slugs: string[], name: string, op: string, value: number): Slot => {
    const slot: Slot = { label: name, fixedFail: false, fixable: false, cost: 0, pending: false, missing: [] };
    let improvableFails = 0;
    let budgetedFails = 0;
    let open = 0;
    for (const slug of slugs) {
      const item = items.get(slug)!;
      if (item.status === "excused") continue;
      if (item.status === "missing") {
        slot.fixedFail = true;
        slot.missing.push(slug);
        continue;
      }
      if (item.status === "upcoming") {
        open++;
        continue;
      }
      const fails = compare(item.score!, op, value);
      if (!fails) {
        continue;
      }
      if (item.status === "locked") slot.fixedFail = true;
      else {
        improvableFails++;
        if (budgetCost(ctx, req.retake_budget_id, slug).budgeted) budgetedFails++;
      }
    }
    if (!slot.fixedFail && improvableFails > 0) {
      slot.fixable = true;
      slot.cost = budgetedFails;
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
  // Fewest failures: every free fix made, and the cheapest budgeted fixes.
  const freeFixable = fixable.filter((s) => s.cost === 0).length;
  const failsAfterFree = current - freeFixable;
  const mustFix = Math.max(0, failsAfterFree - req.max_count);
  const budgetedCosts = fixable
    .filter((s) => s.cost > 0)
    .map((s) => s.cost)
    .sort((a, b) => a - b);
  const upgradesNeeded = budgetedCosts.slice(0, mustFix).reduce((a, b) => a + b, 0);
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
    if (margin === 0) {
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
    retakeBudgetId: req.retake_budget_id,
    missingClosed,
    prescription
  };
}

// ---- weighted_avg_at_least ----------------------------------------------------------------------

function evalWeightedAvg(
  ctx: Context,
  items: Map<string, ItemValue>,
  req: z.infer<typeof WeightedAvgAtLeastSchema>,
  index: number,
  delta: number
): RequirementEvaluation {
  const label = req.label ?? "Average";
  const entries: { item: ItemValue; weight: number }[] = [];
  const seen = new Set<string>();
  for (const { slug, weight } of req.items) {
    for (const s of expandSlugs(ctx, [slug])) {
      if (seen.has(s)) continue;
      seen.add(s);
      const item = items.get(s)!;
      if (item.status !== "excused") entries.push({ item, weight });
    }
  }
  const pct = (item: ItemValue) => (100 * (item.score ?? 0)) / (item.maxScore > 0 ? item.maxScore : 100);
  const dropLowest = req.drop_lowest ?? 0;
  const average = (vals: { pct: number; weight: number }[]) => {
    if (vals.length === 0) return null;
    const drop = Math.min(dropLowest, Math.max(0, vals.length - 1));
    const kept = [...vals].sort((a, b) => a.pct - b.pct).slice(drop);
    const w = kept.reduce((a, v) => a + v.weight, 0);
    const raw = w > 0 ? kept.reduce((a, v) => a + v.pct * v.weight, 0) / w : 0;
    return Math.min(100, raw + delta);
  };
  const withFill = (fill: number) =>
    average(
      entries.map(({ item, weight }) => {
        switch (item.status) {
          case "upcoming":
            return { pct: fill, weight };
          case "improvable":
            return { pct: Math.max(pct(item), fill), weight };
          case "missing":
            return { pct: 0, weight };
          default:
            return { pct: pct(item), weight };
        }
      })
    ) ?? 0;
  const open = entries.filter((e) => e.item.status === "upcoming" || e.item.status === "improvable").length;
  const current = average(
    entries
      .filter((e) => e.item.status !== "upcoming")
      .map(({ item, weight }) => ({ pct: item.status === "missing" ? 0 : pct(item), weight }))
  );
  const best = withFill(100);
  const worst = withFill(0);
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
  const missingClosed = entries.filter((e) => e.item.status === "missing").map((e) => e.item.slug);
  let prescription: Prescription;
  if (lockedIn) {
    prescription = {
      tone: "success",
      text: `✓ ${label}: ${fmtNumber(open ? worst : (current ?? worst))}% ≥ ${fmtNumber(target)}%`,
      source: "requirement"
    };
  } else if (!reachable) {
    prescription = {
      tone: "danger",
      text: `✗ ${label}: max ${formatMaxBelowTarget(best, target)}% (need ${fmtNumber(target)}%)`,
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
  req: z.infer<typeof WeightedSumAtLeastSchema>,
  index: number,
  delta: number
): RequirementEvaluation {
  const label = req.label ?? "Points";
  type Term = { item: ItemValue; points: number; when?: { op: string; value: number }; now: number; gain: number };
  const terms: Term[] = [];
  for (const term of req.terms) {
    for (const slug of expandSlugs(ctx, [term.slug])) {
      const item = items.get(slug)!;
      if (item.status === "excused") continue;
      const valueOf = (score: number | null) => {
        if (score === null) return 0;
        if (term.when) return compare(score, term.when.op, term.when.value) ? term.points : 0;
        return (term.points * score) / (item.maxScore > 0 ? item.maxScore : 1);
      };
      const now = item.status === "missing" ? 0 : valueOf(item.score);
      const open = item.status === "upcoming" || item.status === "improvable";
      terms.push({ item, points: term.points, when: term.when, now, gain: open ? Math.max(0, term.points - now) : 0 });
    }
  }
  const current = terms.reduce((a, t) => a + t.now, 0) + delta;
  const best = current + terms.reduce((a, t) => a + t.gain, 0);
  const worst = current;
  const target = req.min_total;
  const reachable = best >= target - EPS;
  const lockedIn = worst >= target - EPS;
  const missingClosed = terms.filter((t) => t.item.status === "missing").map((t) => t.item.slug);
  const termName = (t: Term) =>
    t.when ? `${t.item.name} at ${thresholdLabel(t.item, t.when.op, t.when.value)}` : t.item.name;
  let prescription: Prescription;
  if (lockedIn) {
    prescription = {
      tone: "success",
      text: `✓ ${label}: ${fmtNumber(current)}/${fmtNumber(target)}`,
      source: "requirement"
    };
  } else if (!reachable) {
    prescription = {
      tone: "danger",
      text: `✗ ${label}: max ${formatMaxBelowTarget(best, target)} (need ${fmtNumber(target)})`,
      source: "requirement"
    };
  } else {
    const need = target - current;
    const remaining = terms.filter((t) => t.gain > EPS);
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
  requirementsOk: boolean;
  direct: boolean;
  lockedIn: boolean;
};

function applyRescues(ctx: Context, rescueIds: Set<string>): Map<string, ItemValue> {
  if (rescueIds.size === 0) return ctx.baseItems;
  const items = new Map(ctx.baseItems);
  for (const modifier of ctx.policy.modifiers) {
    if (modifier.kind !== "rescue" || !rescueIds.has(modifier.id)) continue;
    const target = items.get(modifier.target_slug);
    if (!target || target.score === null || target.status === "excused") continue;
    if (compare(target.score, modifier.lifts_from_op, modifier.lifts_from_value)) {
      items.set(modifier.target_slug, { ...target, score: modifier.lifts_to_value });
    }
  }
  return items;
}

function evaluateTierInScenario(
  ctx: Context,
  tier: GradebookTierV1,
  items: Map<string, ItemValue>,
  scenario: Scenario
): TierScenarioResult {
  const requirements = tier.requirements.map((req, i) => {
    const delta = "dimension_id" in req && req.dimension_id ? (scenario.dimensionDeltas.get(req.dimension_id) ?? 0) : 0;
    switch (req.kind) {
      case "count_at_least":
        return evalCountAtLeast(ctx, items, req, i);
      case "count_at_most":
        return evalCountAtMost(ctx, items, req, i);
      case "weighted_avg_at_least":
        return evalWeightedAvg(ctx, items, req, i, delta);
      case "weighted_sum_at_least":
        return evalWeightedSum(ctx, items, req, i, delta);
    }
  });
  // An improvement lifts an item to its best score, which satisfies every requirement on that
  // item at once, so requirements sharing a budget need the largest of their counts, not the sum.
  const retakesNeeded: Record<string, number> = {};
  for (const r of requirements) {
    if (r.retakeBudgetId && r.upgradesNeeded > 0) {
      retakesNeeded[r.retakeBudgetId] = Math.max(retakesNeeded[r.retakeBudgetId] ?? 0, r.upgradesNeeded);
    }
  }
  const budgetOk = Object.entries(retakesNeeded).every(
    ([id, n]) => n <= (ctx.budgets.get(id)?.capacity ?? Number.POSITIVE_INFINITY)
  );
  const requirementsOk = requirements.every((r) => r.reachable);
  return {
    requirements,
    retakesNeeded,
    budgetOk,
    requirementsOk,
    direct: requirementsOk && budgetOk,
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
  for (const step of steps) i = Math.max(i - step.steps, step.maxIndex);
  return Math.min(i, index);
}

function runScenario(ctx: Context, scenario: Scenario, useLockedIn: boolean): ScenarioResult {
  const items = applyRescues(ctx, scenario.rescues);
  const tiers = ctx.policy.tiers.map((tier) => evaluateTierInScenario(ctx, tier, items, scenario));
  const directIndex = tiers.findIndex((t) => (useLockedIn ? t.lockedIn : t.direct));
  const steppedIndex = directIndex === -1 ? -1 : landingIndex(directIndex, scenario.steps);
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
  const projectionMode = options.projectionMode ?? policy.bonus_projection_mode;
  const fallback = policy.fallback_grade ?? "F";
  const now = options.now ?? new Date();
  const columnBySlug = new Map(columns.map((c) => [c.slug, c]));

  const baseItems = new Map<string, ItemValue>();
  for (const col of columns) {
    const v = normalizeValue(studentValues[col.slug]);
    baseItems.set(col.slug, {
      slug: col.slug,
      name: col.name?.trim() || col.slug,
      status: classify(v.score, Boolean(col.is_locked), v.is_missing, v.is_excused),
      score: v.score,
      maxScore: col.max_score ?? 0,
      scale: columnScaleOrNull(col.scale)
    });
  }

  const budgets = new Map<string, { budget: GradebookRetakeBudgetV1; capacity: number }>();
  for (const budget of policy.shared_retake_budgets ?? []) {
    const binding = !budget.binding_from || now.getTime() >= new Date(budget.binding_from).getTime();
    budgets.set(budget.id, { budget, capacity: binding ? budget.max_upgrades : Number.POSITIVE_INFINITY });
  }

  const ctx: Context = { policy, columns, columnBySlug, baseItems, budgets, unknown: new Set() };
  const tierIndex = new Map(policy.tiers.map((t, i) => [t.grade, i]));

  // ---- resolve modifiers
  const resolved: ResolvedModifier[] = policy.modifiers.map((modifier) => {
    if (!columnBySlug.has(modifier.source_column_slug)) ctx.unknown.add(modifier.source_column_slug);
    const source = baseItems.get(modifier.source_column_slug);
    const sourceScore = source && source.status !== "missing" && source.status !== "excused" ? source.score : null;
    const sourceClosed =
      !source || source.status === "missing" || (source.status === "locked" && source.score === null);
    const sourceLocked = !source || source.status === "missing" || source.status === "locked";
    let state: ModifierState;
    let triggered: boolean | undefined;
    let stepsUntilTriggered: number | undefined;
    let applicable = true;
    let eligible = true;

    if (modifier.kind === "cap") {
      triggered = sourceScore !== null && compare(sourceScore, modifier.threshold_op, modifier.threshold_value);
      state = triggered ? "forfeited" : sourceLocked ? "earned" : "available";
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
      if (sourceScore !== null) {
        if (compare(sourceScore, "==", modifier.earned_value)) state = "earned";
        else if (
          modifier.kind !== "rescue" &&
          modifier.available_value !== undefined &&
          compare(sourceScore, "==", modifier.available_value)
        )
          state = "available";
        else state = "forfeited";
      } else {
        state = sourceClosed ? "forfeited" : "available";
      }
      if (modifier.kind === "rescue") {
        const target = baseItems.get(modifier.target_slug);
        if (!target) ctx.unknown.add(modifier.target_slug);
        applicable =
          !!target &&
          target.score !== null &&
          target.status !== "excused" &&
          target.status !== "missing" &&
          compare(target.score, modifier.lifts_from_op, modifier.lifts_from_value);
        const watch = modifier.eligible_when?.no_unmet_slugs;
        if (watch && watch.length > 0) {
          const failValue = modifier.eligible_when?.fail_value ?? 0;
          eligible = expandSlugs(ctx, watch).every((slug) => {
            const item = baseItems.get(slug)!;
            if (item.status === "missing") return false;
            return item.score === null || !compare(item.score, "==", failValue);
          });
        }
      }
    }
    const override = options.modifierOverrides?.[modifier.id];
    const overridden = override !== undefined;
    if (override) {
      state = override;
      if (modifier.kind === "cap") triggered = override === "forfeited";
    }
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

  const lifts = (r: ResolvedModifier, include: (s: ModifierState) => boolean) => {
    if (r.kind === "cap" || !include(r.state)) return false;
    if (r.kind === "rescue") return r.applicable && (r.state === "earned" || r.eligible);
    return true;
  };
  const buildScenario = (name: Scenario["name"], include: (s: ModifierState) => boolean): Scenario => {
    const scenario: Scenario = { name, rescues: new Set(), dimensionDeltas: new Map(), steps: [] };
    for (const modifier of policy.modifiers) {
      const r = resolvedById.get(modifier.id)!;
      if (!lifts(r, include)) continue;
      if (modifier.kind === "rescue") scenario.rescues.add(modifier.id);
      else if (modifier.kind === "bonus_dimension") {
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
    }
    return scenario;
  };
  const includeProjection = (s: ModifierState) =>
    s === "earned" || (projectionMode === "assume_available" && s === "available");

  const projection = runScenario(ctx, buildScenario("projection", includeProjection), false);
  const base = runScenario(
    ctx,
    buildScenario("base", () => false),
    false
  );
  const earned = runScenario(
    ctx,
    buildScenario("earned", (s) => s === "earned"),
    true
  );

  for (const r of resolved) {
    r.applied = r.kind === "cap" ? r.triggered === true : lifts(r, includeProjection);
  }

  // ---- caps
  const caps = policy.modifiers
    .filter((m): m is z.infer<typeof CapSchema> => m.kind === "cap")
    .map((m) => ({ modifier: m, resolved: resolvedById.get(m.id)!, index: tierIndex.get(m.max_grade) ?? 0 }));
  const capIndex = caps.filter((c) => c.resolved.triggered).reduce((acc, c) => Math.max(acc, c.index), 0);
  const capped = (i: number) => i < capIndex;
  const finalIndex = (stepped: number) => (stepped === -1 ? -1 : Math.max(stepped, capIndex));
  const gradeAt = (i: number) => (i === -1 ? fallback : policy.tiers[i].grade);

  const headlineIndex = finalIndex(projection.steppedIndex);
  const baseIndex = finalIndex(base.steppedIndex);
  const earnedIndex = finalIndex(earned.steppedIndex);

  // ---- per-tier status
  const reachableViaStep = (result: ScenarioResult, j: number): number => {
    if (result.scenario.steps.length === 0) return -1;
    for (let k = j + 1; k < result.tiers.length; k++) {
      if (result.tiers[k].direct && landingIndex(k, result.scenario.steps) <= j) return k;
    }
    return -1;
  };
  const lockedViaStep = (j: number): boolean => {
    for (let k = j; k < earned.tiers.length; k++) {
      if (earned.tiers[k].lockedIn && landingIndex(k, earned.scenario.steps) <= j) return true;
    }
    return false;
  };
  const stepIds = projection.scenario.steps.map((s) => s.id);
  const nonStepLiftIds = resolved
    .filter((r) => r.applied && (r.kind === "rescue" || r.kind === "bonus_dimension"))
    .map((r) => r.id);

  const tiers: TierEvaluation[] = policy.tiers.map((tier, j) => {
    const p = projection.tiers[j];
    const b = base.tiers[j];
    const stepFrom = p.direct ? -1 : reachableViaStep(projection, j);
    const reachableInProjection = p.direct || stepFrom !== -1;
    const reachableInBase = b.direct || reachableViaStep(base, j) !== -1;
    const isCapped = capped(j);
    let status: TierStatus;
    let blockedBy: TierEvaluation["blockedBy"];
    let via: string[] = [];
    if (isCapped) {
      status = "unreachable";
      blockedBy = "cap";
    } else if (lockedViaStep(j)) {
      status = "locked_in";
    } else if (reachableInBase) {
      status = "reachable";
    } else if (reachableInProjection) {
      status = "reachable_via_modifier";
      via = stepIds;
      if (p.direct) {
        // Only the lifts this tier needs: those whose removal breaks it.
        via = nonStepLiftIds.filter((id) => {
          const without = buildScenario("projection", includeProjection);
          without.rescues.delete(id);
          const mod = policy.modifiers.find((m) => m.id === id);
          if (mod?.kind === "bonus_dimension") {
            without.dimensionDeltas.set(
              mod.target_dimension_id,
              (without.dimensionDeltas.get(mod.target_dimension_id) ?? 0) - mod.delta
            );
          }
          return !evaluateTierInScenario(ctx, tier, applyRescues(ctx, without.rescues), without).direct;
        });
        if (via.length === 0) via = nonStepLiftIds;
      }
    } else {
      status = "unreachable";
      blockedBy = p.requirementsOk ? "retake_budget" : "requirements";
    }

    // Prescriptions describe the tier the student would actually work toward: this one, or for a
    // tier reached through a bonus step, the tier below it that the step lifts.
    const effective = stepFrom !== -1 ? projection.tiers[stepFrom] : p;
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
      if (stepFrom !== -1) {
        const names = stepIds.map((id) => resolvedById.get(id)!.label);
        prescriptions.push({
          tone: "bonus",
          text: `✦ Via ${listNames(names)}: ${policy.tiers[stepFrom].grade} lifted to ${tier.grade}`,
          source: "modifier",
          modifier_id: stepIds[0]
        });
      }
      for (const id of status === "reachable_via_modifier" && p.direct ? via : []) {
        const r = resolvedById.get(id)!;
        prescriptions.push({
          tone: "bonus",
          text: `✦ ${r.state === "earned" ? "Earned" : "Needs"} ${r.label}${r.description ? `: ${r.description}` : ""}`,
          source: "modifier",
          modifier_id: id
        });
      }
      prescriptions.push(...effective.requirements.map((r) => r.prescription));
      // Before a budget binds, improvement is unlimited and the requirement lines already say
      // what is needed.
      for (const [budgetId, n] of Object.entries(effective.retakesNeeded)) {
        const budget = budgets.get(budgetId)!;
        const capacity = budget.capacity;
        if (!Number.isFinite(capacity)) continue;
        prescriptions.push({
          tone: n > capacity ? "danger" : n === capacity ? "warning" : "info",
          text:
            n > capacity
              ? `✗ ${budget.budget.label}: needs ${n}, only ${capacity}`
              : `${budget.budget.label}: uses ${n} of ${capacity}`,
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
  const allSlugsRead = new Set(projection.tiers.flatMap((t) => t.requirements.flatMap((r) => r.missingClosed)));
  const liftingKinds = new Set(["bonus_step", "bonus_dimension", "rescue"]);
  const triageFlags: GradingPolicyTriageFlags = {
    baseTopUnreachable: !(base.tiers[0].direct && !capped(0)),
    modifierDependent: headlineIndex !== baseIndex,
    capped: projection.steppedIndex !== -1 && capIndex > projection.steppedIndex,
    modifierForfeited: resolved.some((r) => liftingKinds.has(r.kind) && r.state === "forfeited" && r.applicable),
    hasDanger: false,
    hasWarning: false,
    hasMissingClosed: allSlugsRead.size > 0,
    rescueAvailable: resolved.some((r) => r.kind === "rescue" && r.state === "available" && r.applicable && r.eligible)
  };
  triageFlags.hasDanger =
    headlineIndex === -1 ||
    triageFlags.capped ||
    triageFlags.hasMissingClosed ||
    (headlineTier?.prescriptions.some((p) => p.tone === "danger") ?? false);
  triageFlags.hasWarning =
    (headlineTier?.prescriptions.some((p) => p.tone === "warning") ?? false) ||
    (triageFlags.modifierDependent &&
      resolved.some((r) => r.applied && r.state === "available" && liftingKinds.has(r.kind)));

  return {
    projectionMode,
    headlineGrade: gradeAt(headlineIndex),
    baseHeadlineGrade: gradeAt(baseIndex),
    earnedGrade: gradeAt(earnedIndex),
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
