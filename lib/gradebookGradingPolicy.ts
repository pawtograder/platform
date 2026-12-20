/**
 * Gradebook ladders, modifiers and categorical scales.
 *
 * Two versioned JSON documents, stored by 20261220130000_gradebook_ladders_and_scales.sql:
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
import {
  BUILTIN_TRIAGE_FILTER_IDS,
  buildPolicyGradeRankTable,
  collectGradingPolicyPatterns,
  columnScaleOrNull,
  compileGradingPolicy,
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  evaluateGradingPolicy,
  expandSlugPatterns,
  formatMaxBelowTarget,
  GRADING_POLICY_EXPR_MODES,
  INSTRUCTOR_POLICY_COLUMN_IDS,
  isColumnClosed,
  policyGradeToNumericRank,
  policyNumericRankToGrade,
  resolveScaleEntry,
  SCALE_TONES,
  type BuiltinTriageFilterId,
  type EvaluateGradingPolicyOptions,
  type GradebookColumnScaleEntry,
  type GradebookColumnScaleV1,
  type GradebookGradingPolicyV1,
  type GradebookInstructorDisplayV1,
  type GradebookModifierV1,
  type GradebookRequirementV1,
  type GradebookRetakeBudgetV1,
  type GradebookStudentDisplayV1,
  type GradebookTierV1,
  type GradebookTriageFilterV1,
  type GradingPolicyColumn,
  type GradingPolicyEvaluation,
  type GradingPolicyExprMode,
  type GradingPolicyStudentValue,
  type GradingPolicyTopic,
  type GradingPolicyTriageFlags,
  type InstructorPolicyColumnId,
  type ItemStatus,
  type ModifierState,
  type Prescription,
  type PrescriptionTone,
  type ProjectionMode,
  type RequirementEvaluation,
  type ResolvedModifier,
  type ScaleTone,
  type TierEvaluation,
  type TierStatus
} from "@/supabase/functions/cli/utils/gradebookPolicySolver";

export {
  BUILTIN_TRIAGE_FILTER_IDS,
  buildPolicyGradeRankTable,
  collectGradingPolicyPatterns,
  columnScaleOrNull,
  compileGradingPolicy,
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  evaluateGradingPolicy,
  expandSlugPatterns,
  formatMaxBelowTarget,
  GRADING_POLICY_EXPR_MODES,
  INSTRUCTOR_POLICY_COLUMN_IDS,
  isColumnClosed,
  policyGradeToNumericRank,
  policyNumericRankToGrade,
  resolveScaleEntry,
  SCALE_TONES
};
export type {
  BuiltinTriageFilterId,
  EvaluateGradingPolicyOptions,
  GradebookColumnScaleEntry,
  GradebookColumnScaleV1,
  GradebookGradingPolicyV1,
  GradebookInstructorDisplayV1,
  GradebookModifierV1,
  GradebookRequirementV1,
  GradebookRetakeBudgetV1,
  GradebookStudentDisplayV1,
  GradebookTierV1,
  GradebookTriageFilterV1,
  GradingPolicyColumn,
  GradingPolicyEvaluation,
  GradingPolicyExprMode,
  GradingPolicyStudentValue,
  GradingPolicyTopic,
  GradingPolicyTriageFlags,
  InstructorPolicyColumnId,
  ItemStatus,
  ModifierState,
  Prescription,
  PrescriptionTone,
  ProjectionMode,
  RequirementEvaluation,
  ResolvedModifier,
  ScaleTone,
  TierEvaluation,
  TierStatus
};

// =============================================================================================
// Shared vocabulary
// =============================================================================================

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

export type ResolvedStudentDisplay = Required<GradebookStudentDisplayV1>;

export function resolveStudentDisplay(policy: GradebookGradingPolicyV1 | null | undefined): ResolvedStudentDisplay {
  return {
    show_highest_reachable: policy?.student_display?.show_highest_reachable ?? true,
    show_completed_standing: policy?.student_display?.show_completed_standing ?? true,
    show_earned_so_far: policy?.student_display?.show_earned_so_far ?? false
  };
}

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

/** Validate `gradebooks.grading_policy`. NULL (no ladder) parses to `value: null`. */
export function parseGradingPolicy(raw: unknown): ParseResult<GradebookGradingPolicyV1 | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const parsed = GradebookGradingPolicyV1Schema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: formatZodError(parsed.error) };
  return { ok: true, value: parsed.data };
}
