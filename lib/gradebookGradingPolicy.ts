/**
 * Gradebook ladders, modifiers and categorical scales.
 *
 * Two versioned JSON documents, stored by 20261214120000_gradebook_ladders_and_scales.sql:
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
  const match = renderExpression.trim().match(/^customLabel\s*\(\s*score\s*,\s*\[([\s\S]*)\]\s*\)$/);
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
  for (let i = 1; i < parsedRows.length; i++) {
    if (parsedRows[i].value >= parsedRows[i - 1].value) return null;
  }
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

function hasUnequalDropWeights(req: { drop_lowest?: number; items: { weight: number }[] }): boolean {
  return (req.drop_lowest ?? 0) > 0 && req.items.some((item) => item.weight !== req.items[0].weight);
}

const WeightedAvgAtLeastSchema = z
  .object({
    kind: z.literal("weighted_avg_at_least"),
    label: nonBlank.optional(),
    items: z.array(z.object({ slug: slugPattern, weight: z.number().finite().positive() })).min(1),
    drop_lowest: z.number().int().min(0).optional(),
    min_pct: z.number().finite().min(0),
    rounding: z.enum(["none", "nearest"]).optional(),
    dimension_id: nonBlank.optional()
  })
  .superRefine((req, ctx) => {
    if (hasUnequalDropWeights(req)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["drop_lowest"],
        message: "Dropping the lowest scores requires equal weights"
      });
    }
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

export const GradebookRequirementV1Schema = z.union([
  z.discriminatedUnion("kind", [CountAtLeastSchema, CountAtMostSchema, WeightedSumAtLeastSchema]),
  WeightedAvgAtLeastSchema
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
  earned_op: z.enum(["==", ">=", ">"]).optional(),
  earned_value: finiteNumber,
  rounding: z.enum(["none", "nearest"]).optional(),
  available_value: finiteNumber.optional(),
  forfeited_value: finiteNumber.optional()
});

const BonusDimensionSchema = z.object({
  ...modifierBase,
  kind: z.literal("bonus_dimension"),
  target_dimension_id: nonBlank,
  delta: finiteNumber.positive(),
  earned_op: z.enum(["==", ">=", ">"]).optional(),
  earned_value: finiteNumber,
  rounding: z.enum(["none", "nearest"]).optional(),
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

export const INSTRUCTOR_POLICY_COLUMN_IDS = [
  "highest_reachable",
  "without_bonuses",
  "earned_so_far",
  "next_step"
] as const;
export type InstructorPolicyColumnId = (typeof INSTRUCTOR_POLICY_COLUMN_IDS)[number];
export const DEFAULT_INSTRUCTOR_SUMMARY_COLUMNS: readonly InstructorPolicyColumnId[] = [
  "highest_reachable",
  "next_step"
];

export const GradebookInstructorDisplayV1Schema = z.object({
  /** How categorical scale cells render in the instructor table. Default `"pill"`. */
  cell_style: z.enum(["pill", "tint", "text"]).optional(),
  /** Label length for categorical scale cells in the instructor table. Default `"short"`. */
  label_style: z.enum(["short", "full"]).optional(),
  /** Row separation in the instructor table. Default `"borders"`. */
  row_style: z.enum(["borders", "clean", "zebra"]).optional(),
  /** Compact scale distribution summary in column headers. Default `true`. */
  show_header_distributions: z.boolean().optional(),
  /**
   * Policy standing summary columns shown frozen next to Student Name in the instructor table.
   * Default `["highest_reachable", "next_step"]`; pass `[]` to hide all synthetic policy columns.
   */
  summary_columns: z.array(z.enum(INSTRUCTOR_POLICY_COLUMN_IDS)).optional()
});

export type GradebookInstructorDisplayV1 = z.infer<typeof GradebookInstructorDisplayV1Schema>;
export type ResolvedInstructorDisplay = Required<GradebookInstructorDisplayV1>;

export function resolveInstructorDisplay(
  policy: GradebookGradingPolicyV1 | null | undefined
): ResolvedInstructorDisplay {
  const rawSummary = policy?.instructor_display?.summary_columns;
  const summary_columns = rawSummary === undefined ? [...DEFAULT_INSTRUCTOR_SUMMARY_COLUMNS] : [...new Set(rawSummary)];
  return {
    cell_style: policy?.instructor_display?.cell_style ?? "pill",
    label_style: policy?.instructor_display?.label_style ?? "short",
    row_style: policy?.instructor_display?.row_style ?? "borders",
    show_header_distributions: policy?.instructor_display?.show_header_distributions ?? true,
    summary_columns
  };
}

export const GradebookStudentDisplayV1Schema = z.object({
  /** Show the "Highest reachable" standing card while tracked items remain open. Default `true`. */
  show_highest_reachable: z.boolean().optional(),
  /** Show the "Current standing" card once all tracked items are closed. Default `true`. */
  show_completed_standing: z.boolean().optional(),
  /** Show the opt-in "Earned so far" (or band) summary from graded work alone. Default `false`. */
  show_earned_so_far: z.boolean().optional()
});

export type GradebookStudentDisplayV1 = z.infer<typeof GradebookStudentDisplayV1Schema>;
export type ResolvedStudentDisplay = Required<GradebookStudentDisplayV1>;

export function resolveStudentDisplay(policy: GradebookGradingPolicyV1 | null | undefined): ResolvedStudentDisplay {
  return {
    show_highest_reachable: policy?.student_display?.show_highest_reachable ?? true,
    show_completed_standing: policy?.student_display?.show_completed_standing ?? true,
    show_earned_so_far: policy?.student_display?.show_earned_so_far ?? false
  };
}

export const BUILTIN_TRIAGE_FILTER_IDS = [
  "cannot_reach_top",
  "relies_on_bonus",
  "capped",
  "bonus_missed",
  "rescue_eligible",
  "has_unmet",
  "needs_followup",
  "missing_work"
] as const;
export type BuiltinTriageFilterId = (typeof BUILTIN_TRIAGE_FILTER_IDS)[number];

const TriageBuiltinFilterSchema = z.object({
  kind: z.literal("builtin"),
  id: z.enum(BUILTIN_TRIAGE_FILTER_IDS),
  label: nonBlank.optional(),
  enabled: z.boolean().optional()
});

const TriageCannotReachFilterSchema = z
  .object({
    kind: z.literal("cannot_reach"),
    id: nonBlank,
    label: nonBlank.optional(),
    grade: nonBlank,
    enabled: z.boolean().optional()
  })
  .superRefine((filter, ctx) => {
    if (filter.id === "all") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: '"all" is reserved' });
    }
  });

const TriageColumnConditionSchema = z.union([
  z.object({ op: z.enum([">=", "<=", "==", ">", "<"]), value: finiteNumber }).strict(),
  z.object({ status: z.enum(["missing", "blank", "closed_blank", "excused", "scored"]) }).strict(),
  z.object({ tone: z.enum(SCALE_TONES) }).strict()
]);

const TriageColumnCountFilterSchema = z
  .object({
    kind: z.literal("column_count"),
    id: nonBlank,
    label: nonBlank,
    targets: z.array(slugPattern).min(1),
    when: TriageColumnConditionSchema,
    min_count: z.number().int().min(0).optional(),
    max_count: z.number().int().min(0).optional(),
    enabled: z.boolean().optional()
  })
  .superRefine((filter, ctx) => {
    if (filter.id === "all") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: '"all" is reserved' });
    }
    if (filter.min_count === undefined && filter.max_count === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["min_count"],
        message: "Provide min_count, max_count, or both"
      });
    }
    if (filter.min_count !== undefined && filter.max_count !== undefined && filter.min_count > filter.max_count) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["min_count"],
        message: "min_count cannot exceed max_count"
      });
    }
  });

const TriageGradeThresholdFilterSchema = z
  .object({
    kind: z.enum(["grade_at_most", "grade_at_least"]),
    id: nonBlank,
    label: nonBlank,
    /** Which evaluated grade to compare. Default `"highest_reachable"`. */
    metric: z.enum(["highest_reachable", "without_bonuses", "earned_so_far"]).optional(),
    grade: nonBlank,
    enabled: z.boolean().optional()
  })
  .superRefine((filter, ctx) => {
    if (filter.id === "all") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: '"all" is reserved' });
    }
  });

const TriageModifierStateFilterSchema = z
  .object({
    kind: z.literal("modifier_state"),
    id: nonBlank,
    label: nonBlank,
    modifier_id: nonBlank,
    state: z.enum(["earned", "available", "forfeited"]),
    enabled: z.boolean().optional()
  })
  .superRefine((filter, ctx) => {
    if (filter.id === "all") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: '"all" is reserved' });
    }
  });

export const GradebookTriageFilterV1Schema = z.union([
  TriageBuiltinFilterSchema,
  TriageCannotReachFilterSchema,
  TriageColumnCountFilterSchema,
  TriageGradeThresholdFilterSchema,
  TriageModifierStateFilterSchema
]);

export type GradebookTriageFilterV1 = z.infer<typeof GradebookTriageFilterV1Schema>;

export const GradebookGradingPolicyV1Schema = z
  .object({
    version: z.literal(1),
    bonus_projection_mode: z.enum(["assume_available", "base_only"]),
    /** Grade shown when no tier is reachable. Default "F". */
    fallback_grade: nonBlank.optional(),
    /** Optional instructor table presentation preferences. */
    instructor_display: GradebookInstructorDisplayV1Schema.optional(),
    /** Optional student standing summary visibility preferences. */
    student_display: GradebookStudentDisplayV1Schema.optional(),
    /**
     * Optional instructor triage chip configuration. When omitted, chips derive automatically
     * from the policy's modifiers and the gradebook's column scales.
     */
    triage_filters: z.array(GradebookTriageFilterV1Schema).optional(),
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
    const fallbackGrade = policy.fallback_grade ?? "F";
    const triageIds = new Set<string>();
    (policy.triage_filters ?? []).forEach((filter, i) => {
      if (triageIds.has(filter.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["triage_filters", i, "id"], message: "duplicate id" });
      }
      triageIds.add(filter.id);
      if (filter.kind === "cannot_reach" && !grades.has(filter.grade)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["triage_filters", i, "grade"],
          message: `"${filter.grade}" is not a tier grade`
        });
      }
      if (
        (filter.kind === "grade_at_most" || filter.kind === "grade_at_least") &&
        !grades.has(filter.grade) &&
        filter.grade !== fallbackGrade
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["triage_filters", i, "grade"],
          message: `"${filter.grade}" is not a tier grade or fallback grade`
        });
      }
      if (filter.kind === "modifier_state" && !modifierIds.has(filter.modifier_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["triage_filters", i, "modifier_id"],
          message: `unknown modifier "${filter.modifier_id}"`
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

type RescueModifier = z.infer<typeof RescueSchema>;

type ItemValue = {
  slug: string;
  name: string;
  status: ItemStatus;
  /** Effective score (after rescues); null when there is none. */
  score: number | null;
  maxScore: number;
  scale: GradebookColumnScaleV1 | null;
  /**
   * Floor-only metadata when an earned rescue targets an open `improvable` item: preserves the
   * exact raw score and active rescues so floor evaluators can inspect the full effective score
   * domain rather than collapsing it to a single minimum.
   */
  floorRawScore?: number;
  floorRescues?: RescueModifier[];
  floorMinScore?: number;
};

type LiftingModifier = Exclude<GradebookModifierV1, z.infer<typeof CapSchema>>;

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
};

type Context = {
  policy: GradebookGradingPolicyV1;
  expand: (patterns: string[]) => { slugs: string[]; unknown: string[] };
  baseItems: Map<string, ItemValue>;
  budgets: Map<string, { budget: GradebookRetakeBudgetV1; capacity: number; targets: Set<string> }>;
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

/** Expand exact slugs and `*` globs against a list of known column slugs. */
export function expandSlugPatterns(
  patterns: readonly string[],
  knownSlugs: readonly string[]
): { slugs: string[]; unknown: string[] } {
  const known = new Set(knownSlugs);
  const slugs = new Set<string>();
  const unknown = new Set<string>();
  for (const pattern of patterns) {
    const matching = isGlob(pattern)
      ? knownSlugs.filter((slug) => globToRegExp(pattern).test(slug))
      : known.has(pattern)
        ? [pattern]
        : [];
    for (const slug of matching) slugs.add(slug);
    if (!matching.length) unknown.add(pattern);
  }
  return { slugs: [...slugs], unknown: [...unknown] };
}

function makeSlugExpander(columns: GradingPolicyColumn[]): Context["expand"] {
  const known = new Set(columns.map((column) => column.slug));
  const matches = new Map<string, string[]>();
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
          const re = globToRegExp(pattern);
          matching = columns.filter((column) => re.test(column.slug)).map((column) => column.slug);
        } else {
          matching = known.has(pattern) ? [pattern] : [];
        }
        matches.set(pattern, matching);
      }
      for (const slug of matching) slugs.add(slug);
      if (!matching.length) unknown.add(pattern);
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

function canRescueApplyToItem(item: ItemValue | undefined, modifier: RescueModifier): boolean {
  if (!item || item.status === "excused" || item.status === "missing") return false;
  if (item.status === "locked") {
    return item.score !== null && compare(item.score, modifier.lifts_from_op, modifier.lifts_from_value);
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
  req: z.infer<typeof CountAtLeastSchema>,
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
  const budgetTargets = req.retake_budget_id ? ctx.budgets.get(req.retake_budget_id)?.targets : undefined;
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
        missingClosed.push(slug);
        break;
      case "upcoming":
        if (canMeet()) upcoming++;
        break;
      case "locked":
        if (meets) lockedMeets++;
        break;
      case "improvable":
        if (meets) {
          improvableMeets++;
          if (alwaysMeets()) guaranteedImprovableMeets++;
        } else if (canMeet()) {
          if (budgetTargets?.has(slug)) budgetedUpgrades.push(slug);
          else freeUpgrades++;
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
  req: z.infer<typeof CountAtMostSchema>,
  index: number
): RequirementResult {
  const label = req.label ?? "Unmet";
  const groups = (req.shared_groups ?? []).map((g) => ({ ...g, members: ctx.expand(g.slugs).slugs }));
  const grouped = new Set(groups.flatMap((g) => g.members));
  const singles = ctx.expand(req.targets).slugs.filter((s) => !grouped.has(s));
  const budgetTargets = req.retake_budget_id ? ctx.budgets.get(req.retake_budget_id)?.targets : undefined;

  const memberSlot = (slugs: string[], name: string, op: string, value: number): Slot => {
    const slot: Slot = { label: name, fixedFail: false, fixable: false, upgrades: [], pending: false, missing: [] };
    let improvableFails = 0;
    let open = 0;
    for (const slug of slugs) {
      const item = items.get(slug)!;
      if (item.status === "excused") continue;
      if (item.status === "missing") {
        slot.fixedFail = true;
        slot.missing.push(slug);
        continue;
      }
      const scores = () => effectiveImprovableScores(item, [value]);
      if (item.status === "upcoming") {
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
      if (item.status === "locked" || scores().every((score) => compare(score, op, value))) slot.fixedFail = true;
      else {
        improvableFails++;
        if (budgetTargets?.has(slug)) slot.upgrades.push(slug);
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
  req: z.infer<typeof WeightedAvgAtLeastSchema>,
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
        switch (item.status) {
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
    (e) => e.item.status === "upcoming" || (e.item.status === "improvable" && pct(e.item) < 100 - EPS)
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
  const missingClosed = entries.filter((e) => e.item.status === "missing").map((e) => e.item.slug);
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
  req: z.infer<typeof WeightedSumAtLeastSchema>,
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
    const open = item.status === "upcoming" || item.status === "improvable";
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
  const missingClosed = contributions.filter((t) => t.item.status === "missing").map((t) => t.item.slug);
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

type JointAssignmentResult = "ok" | "impossible" | "budget_exceeded" | "indeterminate_limit" | "indeterminate_sample";

type JointAssignmentOutcome = {
  status: JointAssignmentResult;
  retakesNeeded?: Record<string, number>;
  approximateBudgets?: Set<string>;
};

/**
 * When multiple requirements (or active lifting modifiers + requirements) in one tier constrain
 * the same open item and at least one constraint is non-monotone (e.g. `== 1` and `== 2`),
 * verify that a single score assignment per contested item satisfies every requirement, active
 * modifier source predicate, and retake budget simultaneously, and compute the minimum retakes
 * required across feasible joint assignments.
 */
function checkJointScoreAssignment(
  ctx: Context,
  tier: GradebookTierV1,
  items: Map<string, ItemValue>,
  scenario: Scenario,
  baseRetakesNeeded: Record<string, number>,
  baseApproximateBudgets: ReadonlySet<string>
): JointAssignmentOutcome {
  const refCounts = new Map<string, number>();
  const tierAllSlugs = new Set<string>();
  const nonMonotone = new Set<string>();
  const slugThresholds = new Map<string, number[]>();
  const slugReqs = new Map<string, GradebookRequirementV1[]>();
  const slugBudgets = new Map<string, Set<string>>();
  const tierBudgetIds = new Set<string>();
  const continuousAggregateSlugs = new Set<string>();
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
      refCounts.set(slug, (refCounts.get(slug) ?? 0) + (groupRefs.get(slug) ?? 1));
      const reqs = slugReqs.get(slug) ?? [];
      reqs.push(req);
      slugReqs.set(slug, reqs);
      if (reqBudgetId && reqBudget?.targets.has(slug)) {
        const set = slugBudgets.get(slug) ?? new Set<string>();
        set.add(reqBudgetId);
        slugBudgets.set(slug, set);
      }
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

  for (const [slug, modifiers] of scenario.sourceConstraints) {
    if ((refCounts.get(slug) ?? 0) === 0) continue;
    const baseItem = ctx.baseItems.get(slug);
    if (!baseItem || (baseItem.status !== "upcoming" && baseItem.status !== "improvable")) continue;
    refCounts.set(slug, (refCounts.get(slug) ?? 0) + modifiers.length);
    const maxVal = itemMaxScore(baseItem);
    for (const modifier of modifiers) {
      for (const threshold of modifierThresholdsFor(modifier)) addThreshold(slug, threshold);
      if (!modifierMatchesScore(modifier, maxVal)) nonMonotone.add(slug);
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
    if ((refCounts.get(slug) ?? 0) === 0) continue;
    const relevant = excluded.filter((modifier) => tierAllSlugs.has(modifier.target_slug));
    if (relevant.length === 0) continue;
    const baseItem = ctx.baseItems.get(slug);
    if (!baseItem || (baseItem.status !== "upcoming" && baseItem.status !== "improvable")) continue;
    activeSourceExclusions.set(slug, relevant);
    refCounts.set(slug, (refCounts.get(slug) ?? 0) + relevant.length);
    const maxVal = itemMaxScore(baseItem);
    for (const modifier of relevant) {
      for (const threshold of modifierThresholdsFor(modifier)) addThreshold(slug, threshold);
      if (modifierMatchesScore(modifier, maxVal)) nonMonotone.add(slug);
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
  const contested = [...nonMonotone].filter((slug) => (refCounts.get(slug) ?? 0) >= 2);
  if (contested.length === 0) return { status: "ok" };

  const pinnedByExactModifier = (slug: string): boolean =>
    (scenario.sourceConstraints.get(slug) ?? []).some(
      (m) =>
        (m.kind === "rescue" || (m.earned_op ?? "==") === "==") &&
        (m.kind === "rescue" || (m.rounding ?? "none") === "none")
    );

  const candidateLists = contested.map((slug) => {
    const item = items.get(slug)!;
    const baseItem = ctx.baseItems.get(slug) ?? item;
    const sourceMods = scenario.sourceConstraints.get(slug) ?? [];
    const excludedMods = activeSourceExclusions.get(slug) ?? [];
    const targetRescues = scenarioRescuesByTarget.get(slug) ?? [];
    const thresholds = [
      ...(slugThresholds.get(slug) ?? []),
      ...targetRescues.flatMap((r) => [r.lifts_from_value, r.lifts_to_value])
    ];
    const hasSourceMod = sourceMods.length > 0 || excludedMods.length > 0;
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
        sourceMods.every((m) => modifierMatchesScore(m, v)) && excludedMods.every((m) => !modifierMatchesScore(m, v))
    );
    const uniqueRaw = [...new Set(filtered)].sort((a, b) => b - a);
    const options = uniqueRaw.map((rawVal) => ({ rawVal, effectiveVal: effectiveForScenario(slug, rawVal) }));
    return { slug, item, baseItem, options };
  });
  if (candidateLists.some((entry) => entry.options.length === 0)) return { status: "impossible" };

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
  const hitsAllLowerBounds = (): boolean => {
    if (!boundedState.found) return false;
    for (const budgetId of tierBudgetIds) {
      const lb = baseRetakesNeeded[budgetId] ?? 0;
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
    const used = new Map<string, number>();
    let allHaveShared = true;
    for (const { slug, item, baseItem, options } of candidateLists) {
      let shared: { rawVal: number; effectiveVal: number } | undefined;
      if (preferNoUpgrade && baseItem.status === "improvable" && baseItem.score !== null && slugBudgets.has(slug)) {
        shared = options.find((o) => o.rawVal <= baseItem.score! + EPS && satisfiesAllPredicates(slug, o.effectiveVal));
      }
      if (shared === undefined) shared = options.find((o) => satisfiesAllPredicates(slug, o.effectiveVal));
      if (shared !== undefined) {
        preferred.set(slug, { ...item, status: "locked", score: shared.effectiveVal });
        if (baseItem.status === "improvable" && baseItem.score !== null && shared.rawVal > baseItem.score + EPS) {
          for (const budgetId of slugBudgets.get(slug) ?? []) {
            used.set(budgetId, (used.get(budgetId) ?? 0) + 1);
          }
        }
      } else {
        allHaveShared = false;
      }
    }
    if (!allHaveShared) return;
    const res = evaluateAssignment(preferred, used, true);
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
    let done = false;
    const search = (idx: number, usedByBudget: Map<string, number>): void => {
      if (done) return;
      if (idx === candidateLists.length) {
        const res = evaluateAssignment(assigned, usedByBudget, enforceBudget);
        if (res.ok) {
          recordFeasible(res.totals, res.approx, state);
          if (tierBudgetIds.size === 0 || (enforceBudget && hitsAllLowerBounds())) done = true;
        }
        return;
      }
      const { slug, item, baseItem, options } = candidateLists[idx];
      for (const { rawVal, effectiveVal } of options) {
        if (done) break;
        assigned.set(slug, { ...item, status: "locked", score: effectiveVal });
        const upgraded = baseItem.status === "improvable" && baseItem.score !== null && rawVal > baseItem.score + EPS;
        let budgetOverflow = false;
        const nextUsed = upgraded ? new Map(usedByBudget) : usedByBudget;
        if (upgraded) {
          for (const budgetId of slugBudgets.get(slug) ?? []) {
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
        search(idx + 1, nextUsed);
      }
      assigned.set(slug, item);
    };
    search(0, new Map());
  };

  const hasContinuousAggregate = contested.some(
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
      return toOutcome("budget_exceeded", unboundedState.best, unboundedState.approxSet, sawIndeterminate);
    }
  }
  return { status: "impossible" };
}

function evaluateTierInScenario(
  ctx: Context,
  tier: GradebookTierV1,
  items: Map<string, ItemValue>,
  scenario: Scenario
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
    ? checkJointScoreAssignment(ctx, tier, items, scenario, retakesNeeded, approximateBudgets)
    : { status: "ok" };
  if ((joint.status === "ok" || joint.status === "budget_exceeded") && joint.retakesNeeded) {
    for (const [budgetId, needed] of Object.entries(joint.retakesNeeded)) {
      if (needed > 0 || Object.prototype.hasOwnProperty.call(retakesNeeded, budgetId)) {
        retakesNeeded[budgetId] = Math.max(retakesNeeded[budgetId] ?? 0, needed);
      }
    }
    for (const budgetId of joint.approximateBudgets ?? []) {
      approximateBudgets.add(budgetId);
    }
  }
  const budgetOk = rawBudgetOk && joint.status !== "budget_exceeded";
  const budgetDefinitivelyExceeded = rawBudgetDefinitivelyExceeded || joint.status === "budget_exceeded";
  const requirementsOk = rawRequirementsOk && joint.status !== "impossible";
  const jointIndeterminate = joint.status === "indeterminate_limit" || joint.status === "indeterminate_sample";
  return {
    requirements: requirements.map(({ retakes: _retakes, ...result }) => result),
    retakesNeeded,
    budgetOk,
    budgetDefinitivelyExceeded,
    indeterminateBudgets,
    approximateBudgets,
    requirementsOk,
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

function runScenario(ctx: Context, scenario: Scenario, useLockedIn: boolean): ScenarioResult {
  const items = applyRescues(ctx, scenario.rescues, useLockedIn);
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
  return compileGradingPolicy(policy, columns)(studentValues, options);
}

/** Prepare shared policy and column metadata once for a roster or live student view. */
export function compileGradingPolicy(
  policy: GradebookGradingPolicyV1,
  columns: GradingPolicyColumn[],
  parsedScales?: ReadonlyMap<string, GradebookColumnScaleV1 | null>
): (
  studentValues: Record<string, GradingPolicyStudentValue>,
  options?: EvaluateGradingPolicyOptions
) => GradingPolicyEvaluation {
  const columnBySlug = new Map(columns.map((c) => [c.slug, c]));
  const expand = makeSlugExpander(columns);
  const tierIndex = new Map(policy.tiers.map((t, i) => [t.grade, i]));
  const budgetInputs = (policy.shared_retake_budgets ?? []).map((budget) => ({
    budget,
    targets: new Set(expand(budget.target_slugs).slugs),
    bindingFrom: budget.binding_from ? new Date(budget.binding_from).getTime() : -Infinity
  }));
  const itemInputs = columns.map((col) => ({
    slug: col.slug,
    name: col.name?.trim() || col.slug,
    maxScore: col.max_score ?? 0,
    locked: Boolean(col.is_locked),
    scale: parsedScales?.has(col.slug) ? parsedScales.get(col.slug)! : columnScaleOrNull(col.scale)
  }));
  return (studentValues, options = {}) => {
    const baseItems = new Map<string, ItemValue>();
    for (const { locked, ...item } of itemInputs) {
      const v = normalizeValue(studentValues[item.slug]);
      baseItems.set(item.slug, {
        ...item,
        status: classify(v.score, locked, v.is_missing, v.is_excused),
        score: v.score
      });
    }
    const now = (options.now ?? new Date()).getTime();
    const budgets = new Map(
      budgetInputs.map(({ budget, targets, bindingFrom }) => [
        budget.id,
        { budget, targets, capacity: now >= bindingFrom ? budget.max_upgrades : Infinity }
      ])
    );
    return evaluateStudentPolicy(
      { policy, expand, baseItems, budgets, unknown: new Set() },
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
        !sourceColumn?.is_locked &&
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
        !sourceHasBounds ||
        improvableScores(source!, modifierThresholds).some((s) => modifierMatchesScore(modifier, s));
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
        else if (earnedOp !== "==" && source && !sourceClosed && !sourceColumn?.is_locked && sourceCanReachEarned)
          state = "available";
        else state = "forfeited";
      } else {
        state = sourceClosed || !sourceCanReachEarned ? "forfeited" : "available";
      }
      sourceRemainsEarned =
        state === "earned" &&
        (!source ||
          source.status !== "improvable" ||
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
        rescuePotentiallyApplicableById.set(modifier.id, applicable || canRescueApplyToItem(target, modifier));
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
      sourceExclusions: new Map()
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

  const { scenarios: projectionScenarioSpecs, truncated: modifierSearchTruncated } = buildProjectionScenarios();
  const projectionResults = projectionScenarioSpecs.map((spec) => runScenario(ctx, spec, false));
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
    false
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

  // ---- caps
  const caps = policy.modifiers
    .filter((m): m is z.infer<typeof CapSchema> => m.kind === "cap")
    .map((m) => ({ modifier: m, resolved: resolvedById.get(m.id)!, index: tierIndex.get(m.max_grade) ?? 0 }));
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
          return !evaluateTierInScenario(ctx, sourceTier, applyRescues(ctx, without.rescues), without).direct;
        });
        if (via.length === 0) via = scenarioNonStepLiftIds;
      }
    } else if (modifierSearchTruncated || scenarioIndeterminateForTier(pScenario, j)) {
      status = "indeterminate";
    } else {
      status = "unreachable";
      blockedBy = p.requirementsOk ? "retake_budget" : "requirements";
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
        prescriptions.push({
          tone:
            uncertainBudget || approxBudget ? "info" : n > capacity ? "danger" : n === capacity ? "warning" : "info",
          text: uncertainBudget
            ? `${budget.budget.label}: retake feasibility search limit reached (at most ${n} needed; budget ${capacity})`
            : approxBudget
              ? `${budget.budget.label}: uses at most ${n} of ${capacity}`
              : n > capacity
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
