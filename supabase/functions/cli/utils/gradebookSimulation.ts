/**
 * Pure, read-only gradebook simulation & expression testing engine.
 *
 * Powers:
 *   - `gradebook.schema.simulate`: cascades a complete draft `GradebookSchemaDocument`
 *     (columns, rule-managed topic standings, render expressions, scales, grading_policy)
 *     across synthetic and/or real student scenarios in topological order, with optional
 *     line-by-line expression tracing and `expect` assertions.
 *   - `gradebook.policy.test`: tests a draft or stored `grading_policy` against real
 *     and/or synthetic student score scenarios without writing anything.
 *   - `gradebook.columns.validate_expression` (with `--override`, `--cases`, `--trace`,
 *     `--scale`, `--score`): standalone expression & render/scale debugging.
 *
 * Zero Node/Deno-specific imports — runs identically in Supabase Edge Functions and Jest.
 */

import type {
  AssignmentReviewsByRoundRow,
  LineTraceEntry
} from "../../gradebook-column-recalculate/expression/rowEvaluation.ts";
import {
  compileRenderExpression,
  evaluateScoreExpressionForStudent,
  extractAndValidateDependencies,
  normalizeExpression,
  validateRenderExpression,
  type AssignmentDependencyCandidate,
  type StudentCellForEval
} from "./gradebookExpressions.ts";
import {
  compileGradingPolicy,
  resolveScaleEntry,
  type GradebookColumnScaleV1,
  type GradebookGradingPolicyV1,
  type GradingPolicyColumn,
  type GradingPolicyEvaluation,
  type GradingPolicyStudentValue,
  type ModifierState,
  type ProjectionMode
} from "./gradebookPolicySolver.ts";
import { findUnknownPolicySlugs, validateColumnScale, validateGradingPolicy } from "./gradebookPolicyValidation.ts";
import {
  validateGradebookSchema,
  type GradebookSchemaColumn,
  type GradebookSchemaDocument,
  type GradebookSchemaTopic
} from "./gradebookSchema.ts";

// ---------------------------------------------------------------------------
// Input types & override parsing
// ---------------------------------------------------------------------------

export interface NormalizedCellOverride {
  score?: number | null;
  score_override?: number | null;
  is_missing?: boolean;
  is_excused?: boolean;
  is_droppable?: boolean;
  released?: boolean;
}

export type RawCellInput = number | string | null | undefined | NormalizedCellOverride;

export type RawAssignmentInput =
  | number
  | null
  | {
      score?: number | null;
      rounds?: Record<string, number | null>;
      individual_scores?: Record<string, number>;
      per_student_grading_totals?: Record<string, number>;
    };

export interface ColumnExpectation {
  score?: number | null;
  rendered?: string | null;
  missing_columns?: string[];
  tolerance?: number;
  error?: boolean;
}

export interface PolicyExpectation {
  highest_reachable?: string;
  without_bonuses?: string;
  earned_so_far?: string;
  locked_in?: string;
  capped?: boolean;
  bonus_dependent?: boolean;
  top_unreachable?: boolean;
  modifier_states?: Record<string, ModifierState>;
}

export interface SimulationExpectation {
  columns?: Record<string, number | string | null | ColumnExpectation>;
  policy?: PolicyExpectation;
}

export interface SimulationScenarioInput {
  id?: string;
  name: string;
  source?: "synthetic" | "roster";
  /** Column slug -> score, shorthand string ("missing", "excused", "override:90"), or cell object. */
  cells?: Record<string, RawCellInput>;
  /** Optional synthetic assignment scores keyed by assignment slug for `assignments("...")` expressions. */
  assignments?: Record<string, RawAssignmentInput>;
  /** Optional preloaded DB assignment rows (used when simulating real roster students). */
  assignment_rows?: AssignmentReviewsByRoundRow[];
  /** Override view ("private" | "public") for this scenario. */
  view?: "private" | "public";
  /** Optional ISO timestamp for retake budgets with `binding_from`. */
  now?: string;
  /** Optional projection mode override for `grading_policy`. */
  projection_mode?: ProjectionMode;
  /** Optional what-if modifier state overrides (`modifier_id -> "earned" | "available" | "forfeited"`). */
  modifier_overrides?: Record<string, ModifierState>;
  /** Optional expected outcomes checked after simulation. */
  expect?: SimulationExpectation;
}

export interface SimulatedColumnCell {
  slug: string;
  name: string;
  kind: "manual" | "calculated" | "topic_standing";
  score: number | null;
  score_override: number | null;
  effective_score: number | null;
  max_score: number | null;
  is_missing: boolean;
  is_excused: boolean;
  is_droppable: boolean;
  is_locked: boolean;
  rendered: string | null;
  scale_label: string | null;
  scale_short_label: string | null;
  scale_tone: string | null;
  missing_columns: string[];
  error: string | null;
  line_results?: LineTraceEntry[];
}

export interface SimulatedPolicySummary {
  highest_reachable: string;
  without_bonuses: string;
  earned_so_far: string;
  earned_so_far_band: string | null;
  locked_in: string;
  projected_pre_cap: string;
  headline_indeterminate: boolean;
  capped: boolean;
  capped_at: string | null;
  bonus_dependent: boolean;
  triage_flags: GradingPolicyEvaluation["triageFlags"];
  modifiers: Array<{
    id: string;
    label: string;
    kind: string;
    state: ModifierState;
    applied: boolean;
    triggered: boolean;
    source_score: number | null;
  }>;
  tiers: Array<{
    grade: string;
    band?: string;
    status: string;
    reachable: boolean;
    locked_in: boolean;
    blocked_by?: string;
    via: string[];
    prescriptions: Array<{ tone: string; text: string; source: string }>;
  }>;
  next_steps: string[];
}

export interface AssertionFailure {
  target: string;
  expected: unknown;
  actual: unknown;
  message: string;
}

export interface SimulatedStudentResult {
  id: string;
  name: string;
  source: "synthetic" | "roster";
  view: "private" | "public";
  columns: Record<string, SimulatedColumnCell>;
  policy: SimulatedPolicySummary | null;
  eval_errors: Array<{ column: string; error: string }>;
  assertions: {
    checked: number;
    passed: boolean;
    failures: AssertionFailure[];
  };
}

export interface SchemaSimulationResult {
  valid: boolean;
  schema_errors: string[];
  dependency_errors: Array<{ column: string; errors: string[] }>;
  render_errors: Array<{ column: string; error: string }>;
  policy_errors: string[];
  warnings: string[];
  evaluation_order: string[];
  columns: Array<{
    slug: string;
    name: string;
    kind: "manual" | "calculated" | "topic_standing";
    max_score: number | null;
    is_locked: boolean;
    has_scale: boolean;
    has_render_expression: boolean;
    synthesized_expression?: string;
  }>;
  students: SimulatedStudentResult[];
  summary: {
    student_count: number;
    eval_error_count: number;
    assertion_checked: number;
    assertion_failed: number;
    all_passed: boolean;
  };
}

export interface SchemaSimulationOptions {
  view?: "private" | "public";
  /** `true` traces all calculated columns; string[] traces only the listed column slugs. */
  trace?: boolean | string[];
  /** Default ISO timestamp for `grading_policy` retake budgets with `binding_from`. */
  now?: string;
  /** Default projection mode override for `grading_policy`. */
  projection_mode?: ProjectionMode;
  /** Existing class assignments (used to resolve `assignments("...")` globs alongside synthetic assignments). */
  existing_assignments?: AssignmentDependencyCandidate[];
}

export interface ExpressionTestCaseInput {
  name: string;
  inputs?: Record<string, RawCellInput>;
  assignments?: Record<string, RawAssignmentInput>;
  view?: "private" | "public";
  expect_score?: number | null;
  expect_rendered?: string | null;
  expect_missing_columns?: string[];
  expect_error?: boolean;
  tolerance?: number;
}

export interface ExpressionTestCaseResult {
  name: string;
  score: number | null;
  rendered: string | null;
  scale_label: string | null;
  missing_columns: string[];
  error: string | null;
  line_results?: LineTraceEntry[];
  passed: boolean;
  failures: AssertionFailure[];
}

const DEFAULT_SCORE_TOLERANCE = 1e-4;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Parse a cell value shorthand (`85`, `null`, `"missing"`, `"excused"`, `"override:90"`,
 * `"not_droppable:70"`, or a structured cell object) into a normalized override.
 */
export function parseRawCellInput(raw: RawCellInput, label = "cell"): NormalizedCellOverride {
  if (raw === null || raw === undefined) {
    return { score: null, is_missing: false, is_excused: false };
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new Error(`${label}: score must be a finite number`);
    }
    return { score: raw, is_missing: false, is_excused: false };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();
    if (lower === "" || lower === "null" || lower === "blank" || lower === "upcoming") {
      return { score: null, score_override: null, is_missing: false, is_excused: false };
    }
    if (lower === "missing") {
      return { score: null, score_override: null, is_missing: true, is_excused: false };
    }
    if (lower === "excused") {
      return { score: null, score_override: null, is_missing: false, is_excused: true };
    }
    if (lower.startsWith("override:")) {
      const numStr = trimmed.slice("override:".length).trim();
      const num = Number(numStr);
      if (!numStr || !Number.isFinite(num)) {
        throw new Error(`${label}: invalid override value "${raw}" (expected override:<number>)`);
      }
      return { score_override: num, is_missing: false, is_excused: false };
    }
    if (lower.startsWith("not_droppable:") || lower.startsWith("undroppable:")) {
      const numStr = trimmed.slice(trimmed.indexOf(":") + 1).trim();
      const num = Number(numStr);
      if (!numStr || !Number.isFinite(num)) {
        throw new Error(`${label}: invalid not_droppable value "${raw}" (expected not_droppable:<number>)`);
      }
      return { score: num, is_missing: false, is_excused: false, is_droppable: false };
    }
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return { score: num, is_missing: false, is_excused: false };
    }
    throw new Error(
      `${label}: unrecognized value "${raw}" (use a number, null, missing, excused, override:<n>, or not_droppable:<n>)`
    );
  }
  if (isPlainObject(raw)) {
    const out: NormalizedCellOverride = {};
    if ("score" in raw) {
      if (raw.score === null) {
        out.score = null;
      } else if (typeof raw.score === "number" && Number.isFinite(raw.score)) {
        out.score = raw.score;
      } else {
        throw new Error(`${label}.score must be a finite number or null`);
      }
    }
    if ("score_override" in raw) {
      if (raw.score_override === null) {
        out.score_override = null;
      } else if (typeof raw.score_override === "number" && Number.isFinite(raw.score_override)) {
        out.score_override = raw.score_override;
      } else {
        throw new Error(`${label}.score_override must be a finite number or null`);
      }
    }
    if ("is_missing" in raw) {
      if (typeof raw.is_missing !== "boolean") throw new Error(`${label}.is_missing must be boolean`);
      out.is_missing = raw.is_missing;
    }
    if ("is_excused" in raw) {
      if (typeof raw.is_excused !== "boolean") throw new Error(`${label}.is_excused must be boolean`);
      out.is_excused = raw.is_excused;
    }
    if ("is_droppable" in raw) {
      if (typeof raw.is_droppable !== "boolean") throw new Error(`${label}.is_droppable must be boolean`);
      out.is_droppable = raw.is_droppable;
    }
    if ("released" in raw) {
      if (typeof raw.released !== "boolean") throw new Error(`${label}.released must be boolean`);
      out.released = raw.released;
    }
    return out;
  }
  throw new Error(`${label}: unsupported cell value type`);
}

/**
 * Parse a CLI `--override slug=value` string.
 */
export function parseOverrideSpec(spec: string): { slug: string; value: NormalizedCellOverride } {
  const eqIdx = spec.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(
      `Invalid --override "${spec}": expected <column-slug>=<value> (e.g. hw-1=85, hw-2=missing, hw-3=excused, hw-4=override:90)`
    );
  }
  const slug = spec.slice(0, eqIdx).trim();
  const rawVal = spec.slice(eqIdx + 1).trim();
  if (!slug) {
    throw new Error(`Invalid --override "${spec}": column slug cannot be empty`);
  }
  return { slug, value: parseRawCellInput(rawVal, `override(${slug})`) };
}

/**
 * Apply a `NormalizedCellOverride` onto a `StudentCellForEval` in place (returns a new object).
 */
export function applyOverrideToCell(cell: StudentCellForEval, override: NormalizedCellOverride): StudentCellForEval {
  return {
    ...cell,
    score: override.score !== undefined ? override.score : cell.score,
    score_override: override.score_override !== undefined ? override.score_override : cell.score_override,
    is_missing: override.is_missing !== undefined ? override.is_missing : cell.is_missing,
    is_excused: override.is_excused !== undefined ? override.is_excused : cell.is_excused,
    is_droppable: override.is_droppable !== undefined ? override.is_droppable : cell.is_droppable
  };
}

/**
 * Synthesize the exact score expression generated by `public.gradebook_topic_standing_expression`
 * in Postgres for a topic with `standing_rule: "best" | "latest"`.
 */
export function synthesizeTopicStandingExpression(topic: GradebookSchemaTopic): string | null {
  if (!topic.standing_rule || !topic.standing_column) return null;
  const sortedAttempts = [...topic.attempts].sort((a, b) => a.attempt_number - b.attempt_number);
  if (sortedAttempts.length === 0) return "null";
  const refs = sortedAttempts.map((a) => `gradebook_columns(${JSON.stringify(a.column)})`);
  if (topic.standing_rule === "best") {
    return `max(map([${refs.join(", ")}], f(x) = x.is_excused ? null : x.score))`;
  }
  // latest: ternary chain from attempt 1 to N
  let expr = "null";
  for (const ref of refs) {
    expr = `(${ref}.score != null and not ${ref}.is_excused) ? ${ref}.score : (${expr})`;
  }
  return expr;
}

/**
 * Build synthetic `AssignmentReviewsByRoundRow[]` from a scenario's `assignments` map.
 */
export function buildSyntheticAssignmentRows(
  assignmentsMap: Record<string, RawAssignmentInput> | undefined,
  assignmentIdBySlug: Map<string, number>,
  studentId: string,
  classId = 0
): AssignmentReviewsByRoundRow[] {
  if (!assignmentsMap) return [];
  const rows: AssignmentReviewsByRoundRow[] = [];
  for (const [slug, rawVal] of Object.entries(assignmentsMap)) {
    const assignmentId = assignmentIdBySlug.get(slug);
    if (assignmentId === undefined || rawVal === null || rawVal === undefined) continue;
    if (typeof rawVal === "number") {
      const rounds = { "grading-review": rawVal };
      rows.push({
        assignment_id: assignmentId,
        class_id: classId,
        student_private_profile_id: studentId,
        assignment_slug: slug,
        scores_by_round_private: rounds,
        scores_by_round_public: rounds,
        individual_scores: null,
        per_student_grading_totals: null
      });
    } else if (isPlainObject(rawVal)) {
      const rounds: Record<string, number> = {};
      if (isPlainObject(rawVal.rounds)) {
        for (const [rk, rv] of Object.entries(rawVal.rounds)) {
          if (typeof rv === "number" && Number.isFinite(rv)) rounds[rk] = rv;
        }
      } else if (typeof rawVal.score === "number" && Number.isFinite(rawVal.score)) {
        rounds["grading-review"] = rawVal.score;
      }
      rows.push({
        assignment_id: assignmentId,
        class_id: classId,
        student_private_profile_id: studentId,
        assignment_slug: slug,
        scores_by_round_private: Object.keys(rounds).length > 0 ? rounds : null,
        scores_by_round_public: Object.keys(rounds).length > 0 ? rounds : null,
        individual_scores: isPlainObject(rawVal.individual_scores)
          ? (rawVal.individual_scores as Record<string, number>)
          : null,
        per_student_grading_totals: isPlainObject(rawVal.per_student_grading_totals)
          ? (rawVal.per_student_grading_totals as Record<string, number>)
          : null
      });
    }
  }
  return rows;
}

/**
 * Format a `GradingPolicyEvaluation` into a clean, JSON-friendly summary for CLI and tool consumers.
 */
export function summarizePolicyEvaluation(evalResult: GradingPolicyEvaluation): SimulatedPolicySummary {
  const highestTier = evalResult.tiers.find((t) => t.grade === evalResult.headlineGrade);
  const earnedTier = evalResult.tiers.find((t) => t.grade === evalResult.earnedGrade);
  const nextSteps = highestTier
    ? highestTier.prescriptions.filter((p) => p.text.trim().length > 0).map((p) => p.text)
    : [];

  return {
    highest_reachable: evalResult.headlineGrade,
    without_bonuses: evalResult.baseHeadlineGrade,
    earned_so_far: evalResult.earnedGrade,
    earned_so_far_band: earnedTier?.band ?? null,
    locked_in: evalResult.earnedGrade,
    projected_pre_cap: evalResult.projectedPreCapGrade,
    headline_indeterminate: evalResult.headlineIndeterminate,
    capped: evalResult.triageFlags.capped,
    capped_at: evalResult.triageFlags.capped ? evalResult.headlineGrade : null,
    bonus_dependent: evalResult.triageFlags.bonusDependent,
    triage_flags: evalResult.triageFlags,
    modifiers: evalResult.modifiers.map((m) => ({
      id: m.id,
      label: m.label,
      kind: m.kind,
      state: m.state,
      applied: m.applied,
      triggered: Boolean(m.triggered),
      source_score: m.sourceScore
    })),
    tiers: evalResult.tiers.map((t) => ({
      grade: t.grade,
      ...(t.band ? { band: t.band } : {}),
      status: t.status,
      reachable: t.status === "locked_in" || t.status === "reachable" || t.status === "reachable_via_modifier",
      locked_in: t.status === "locked_in",
      ...(t.blockedBy ? { blocked_by: t.blockedBy } : {}),
      via: t.via,
      prescriptions: t.prescriptions.map((p) => ({ tone: p.tone, text: p.text, source: p.source }))
    })),
    next_steps: nextSteps
  };
}

function checkPolicyExpectation(
  expect: PolicyExpectation,
  actual: SimulatedPolicySummary | null
): { checked: number; failures: AssertionFailure[] } {
  const failures: AssertionFailure[] = [];
  let checked = 0;

  if (!actual) {
    return {
      checked: 1,
      failures: [
        {
          target: "policy",
          expected: expect,
          actual: null,
          message: "Expected grading_policy evaluation, but schema has no valid grading_policy"
        }
      ]
    };
  }

  const checkEq = (field: string, expected: unknown, actualVal: unknown) => {
    if (expected === undefined) return;
    checked++;
    if (actualVal !== expected) {
      failures.push({
        target: `policy.${field}`,
        expected,
        actual: actualVal,
        message: `policy.${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actualVal)}`
      });
    }
  };

  checkEq("highest_reachable", expect.highest_reachable, actual.highest_reachable);
  checkEq("without_bonuses", expect.without_bonuses, actual.without_bonuses);
  checkEq("earned_so_far", expect.earned_so_far, actual.earned_so_far);
  checkEq("locked_in", expect.locked_in, actual.locked_in);
  checkEq("capped", expect.capped, actual.capped);
  checkEq("bonus_dependent", expect.bonus_dependent, actual.bonus_dependent);
  checkEq("top_unreachable", expect.top_unreachable, actual.triage_flags.topUnreachable);

  if (expect.modifier_states) {
    const stateById = new Map(actual.modifiers.map((m) => [m.id, m.state]));
    for (const [modId, expectedState] of Object.entries(expect.modifier_states)) {
      checked++;
      const got = stateById.get(modId) ?? null;
      if (got !== expectedState) {
        failures.push({
          target: `policy.modifier_states.${modId}`,
          expected: expectedState,
          actual: got,
          message: `policy.modifier_states.${modId}: expected "${expectedState}", got ${JSON.stringify(got)}`
        });
      }
    }
  }

  return { checked, failures };
}

function checkColumnExpectation(
  slug: string,
  rawExpect: number | string | null | ColumnExpectation,
  cell: SimulatedColumnCell | undefined
): { checked: number; failures: AssertionFailure[] } {
  const failures: AssertionFailure[] = [];
  let checked = 0;

  if (!cell) {
    return {
      checked: 1,
      failures: [
        {
          target: `columns.${slug}`,
          expected: rawExpect,
          actual: undefined,
          message: `Column "${slug}" does not exist in simulated schema`
        }
      ]
    };
  }

  const spec: ColumnExpectation =
    typeof rawExpect === "number" || rawExpect === null
      ? { score: rawExpect }
      : typeof rawExpect === "string"
        ? { rendered: rawExpect }
        : rawExpect;

  const tol = spec.tolerance ?? DEFAULT_SCORE_TOLERANCE;

  if (spec.score !== undefined) {
    checked++;
    const actualScore = cell.effective_score;
    if (spec.score === null) {
      if (actualScore !== null) {
        failures.push({
          target: `columns.${slug}.score`,
          expected: null,
          actual: actualScore,
          message: `columns.${slug}.score: expected null, got ${actualScore}`
        });
      }
    } else if (actualScore === null || Math.abs(actualScore - spec.score) > tol) {
      failures.push({
        target: `columns.${slug}.score`,
        expected: spec.score,
        actual: actualScore,
        message: `columns.${slug}.score: expected ${spec.score} (±${tol}), got ${actualScore}`
      });
    }
  }

  if (spec.rendered !== undefined) {
    checked++;
    if (cell.rendered !== spec.rendered) {
      failures.push({
        target: `columns.${slug}.rendered`,
        expected: spec.rendered,
        actual: cell.rendered,
        message: `columns.${slug}.rendered: expected ${JSON.stringify(spec.rendered)}, got ${JSON.stringify(cell.rendered)}`
      });
    }
  }

  if (spec.missing_columns !== undefined) {
    checked++;
    const expectedSorted = [...spec.missing_columns].sort();
    const actualSorted = [...cell.missing_columns].sort();
    if (JSON.stringify(expectedSorted) !== JSON.stringify(actualSorted)) {
      failures.push({
        target: `columns.${slug}.missing_columns`,
        expected: expectedSorted,
        actual: actualSorted,
        message: `columns.${slug}.missing_columns: expected ${JSON.stringify(expectedSorted)}, got ${JSON.stringify(actualSorted)}`
      });
    }
  }

  if (spec.error !== undefined) {
    checked++;
    const hasError = cell.error !== null;
    if (hasError !== spec.error) {
      failures.push({
        target: `columns.${slug}.error`,
        expected: spec.error,
        actual: cell.error,
        message: `columns.${slug}.error: expected ${spec.error ? "an error" : "no error"}, got ${JSON.stringify(cell.error)}`
      });
    }
  }

  return { checked, failures };
}

function parseNowOption(nowStr: string | undefined): Date | undefined {
  if (!nowStr) return undefined;
  const d = new Date(nowStr);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid ISO timestamp for now: "${nowStr}"`);
  }
  return d;
}

// ---------------------------------------------------------------------------
// 1. Whole-schema simulation (`gradebook.schema.simulate`)
// ---------------------------------------------------------------------------

/**
 * Validate and simulate a complete `GradebookSchemaDocument` over one or more
 * student scenarios. Cascades calculated columns (and rule-managed topic standings)
 * in topological order, evaluates render expressions and categorical scales,
 * runs `grading_policy` (when present), and checks optional `expect` assertions.
 */
export function simulateGradebookSchema(
  rawSchema: unknown,
  scenarios: SimulationScenarioInput[],
  options: SchemaSimulationOptions = {}
): SchemaSimulationResult {
  const schemaCheck = validateGradebookSchema(rawSchema);
  if (!schemaCheck.valid || !schemaCheck.schema) {
    return {
      valid: false,
      schema_errors: schemaCheck.errors,
      dependency_errors: [],
      render_errors: [],
      policy_errors: [],
      warnings: [],
      evaluation_order: [],
      columns: [],
      students: [],
      summary: {
        student_count: scenarios.length,
        eval_error_count: 0,
        assertion_checked: 0,
        assertion_failed: 0,
        all_passed: false
      }
    };
  }

  const schema: GradebookSchemaDocument = schemaCheck.schema;
  const expressionPrefix = schema.gradebook?.expression_prefix ?? null;
  const warnings: string[] = [];

  // Map rule-managed topic standings so their expressions are synthesized identically to Postgres
  const synthesizedBySlug = new Map<string, string>();
  for (const topic of schema.topics ?? []) {
    if (topic.standing_column && topic.standing_rule) {
      const expr = synthesizeTopicStandingExpression(topic);
      if (expr !== null) {
        synthesizedBySlug.set(topic.standing_column, expr);
      }
    }
  }

  // Assign deterministic synthetic IDs to every draft column
  const colMeta = schema.columns.map((col: GradebookSchemaColumn, idx: number) => {
    const id = idx + 1;
    const synthesized = synthesizedBySlug.get(col.slug);
    const effectiveExpr = synthesized !== undefined ? synthesized : normalizeExpression(col.score_expression);
    const kind: "manual" | "calculated" | "topic_standing" =
      synthesized !== undefined ? "topic_standing" : effectiveExpr !== null ? "calculated" : "manual";
    const parsedScale = col.scale ? validateColumnScale(col.scale).value : null;
    return {
      id,
      col,
      kind,
      score_expression: effectiveExpr,
      synthesized_expression: synthesized,
      render_expression: normalizeExpression(col.render_expression),
      scale: parsedScale
    };
  });

  const colMetaBySlug = new Map(colMeta.map((m) => [m.col.slug, m]));
  const colMetaById = new Map(colMeta.map((m) => [m.id, m]));

  // Build unified assignment list (existing class assignments + synthetic assignment slugs from scenarios)
  const assignmentIdBySlug = new Map<string, number>();
  const allAssignments: AssignmentDependencyCandidate[] = [];
  let nextSyntheticAssignId = 100000;
  for (const a of options.existing_assignments ?? []) {
    if (a.slug && !assignmentIdBySlug.has(a.slug)) {
      assignmentIdBySlug.set(a.slug, a.id);
      allAssignments.push(a);
    }
  }
  for (const sc of scenarios) {
    for (const slug of Object.keys(sc.assignments ?? {})) {
      if (!assignmentIdBySlug.has(slug)) {
        const id = nextSyntheticAssignId++;
        assignmentIdBySlug.set(slug, id);
        allAssignments.push({ id, slug });
      }
    }
  }

  // Phase 1: Validate expressions, extract dependencies, build dependency graph
  const dependencyErrors: Array<{ column: string; errors: string[] }> = [];
  const renderErrors: Array<{ column: string; error: string }> = [];
  const depsByColId = new Map<number, number[]>();

  const candidates = colMeta.map((m) => ({
    id: m.id,
    slug: m.col.slug,
    dependencies: null as { gradebook_columns?: number[]; assignments?: number[] } | null
  }));

  for (const m of colMeta) {
    if (m.score_expression !== null) {
      const depRes = extractAndValidateDependencies(
        m.score_expression,
        m.id,
        candidates,
        allAssignments,
        expressionPrefix
      );
      if (!depRes.valid) {
        const errs: string[] = [];
        if (depRes.parseError) errs.push(`Syntax error: ${depRes.parseError}`);
        errs.push(...depRes.dependencyErrors);
        dependencyErrors.push({ column: m.col.slug, errors: errs });
      } else {
        depsByColId.set(m.id, depRes.dependencies?.gradebook_columns ?? []);
      }
    }

    if (m.render_expression !== null) {
      const renderRes = validateRenderExpression(m.render_expression, expressionPrefix);
      if (!renderRes.valid) {
        renderErrors.push({ column: m.col.slug, error: renderRes.error ?? "Invalid render expression" });
      }
    }
  }

  // Phase 2: Kahn's topological sort over calculated/topic_standing columns (catches multi-column cycles!)
  const calcCols = colMeta.filter((m) => m.score_expression !== null);
  const calcIdSet = new Set(calcCols.map((m) => m.id));
  const inDegree = new Map<number, number>();
  const dependents = new Map<number, number[]>();

  for (const m of calcCols) {
    const colDeps = (depsByColId.get(m.id) ?? []).filter((d) => calcIdSet.has(d));
    inDegree.set(m.id, colDeps.length);
    for (const d of colDeps) {
      const list = dependents.get(d) ?? [];
      list.push(m.id);
      dependents.set(d, list);
    }
  }

  const queue: number[] = [];
  for (const m of calcCols) {
    if ((inDegree.get(m.id) ?? 0) === 0) queue.push(m.id);
  }
  const orderedCalcIds: number[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    orderedCalcIds.push(id);
    for (const next of dependents.get(id) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }

  if (orderedCalcIds.length < calcCols.length) {
    const cycleCols = calcCols.filter((m) => !orderedCalcIds.includes(m.id)).map((m) => m.col.slug);
    for (const slug of cycleCols) {
      dependencyErrors.push({
        column: slug,
        errors: [`Circular dependency involving column(s): ${cycleCols.join(", ")}`]
      });
    }
  }

  // Phase 3: Validate grading_policy (if present)
  const policyErrors: string[] = [];
  let validatedPolicy: GradebookGradingPolicyV1 | null = null;
  const rawPolicy = schema.gradebook?.grading_policy;
  if (rawPolicy !== undefined && rawPolicy !== null) {
    const policyCheck = validateGradingPolicy(rawPolicy);
    if (!policyCheck.valid || !policyCheck.value) {
      policyErrors.push(...policyCheck.errors);
    } else {
      validatedPolicy = policyCheck.value as unknown as GradebookGradingPolicyV1;
      const unknownSlugs = findUnknownPolicySlugs(
        policyCheck.value,
        colMeta.map((m) => m.col.slug)
      );
      if (unknownSlugs.length > 0) {
        warnings.push(`grading_policy references column slug(s) not in schema: ${unknownSlugs.join(", ")}`);
      }
    }
  }

  const columnsSummary = colMeta.map((m) => ({
    slug: m.col.slug,
    name: m.col.name,
    kind: m.kind,
    max_score: m.col.max_score ?? null,
    is_locked: Boolean(m.col.is_locked),
    has_scale: m.scale !== null,
    has_render_expression: m.render_expression !== null,
    ...(m.synthesized_expression !== undefined ? { synthesized_expression: m.synthesized_expression } : {})
  }));

  const evaluationOrderSlugs = orderedCalcIds
    .map((id) => colMetaById.get(id)?.col.slug)
    .filter((s): s is string => Boolean(s));

  if (dependencyErrors.length > 0 || renderErrors.length > 0 || policyErrors.length > 0) {
    return {
      valid: false,
      schema_errors: [],
      dependency_errors: dependencyErrors,
      render_errors: renderErrors,
      policy_errors: policyErrors,
      warnings,
      evaluation_order: evaluationOrderSlugs,
      columns: columnsSummary,
      students: [],
      summary: {
        student_count: scenarios.length,
        eval_error_count: 0,
        assertion_checked: 0,
        assertion_failed: 0,
        all_passed: false
      }
    };
  }

  // Compile render expressions once
  const renderers = new Map<
    string,
    (cell: {
      score: number | null;
      score_override: number | null;
      is_missing: boolean;
      max_score: number | null;
    }) => string
  >();
  for (const m of colMeta) {
    if (m.render_expression) {
      renderers.set(m.col.slug, compileRenderExpression(m.render_expression, expressionPrefix));
    }
  }

  const policyColumns: GradingPolicyColumn[] = colMeta.map((m) => ({
    slug: m.col.slug,
    name: m.col.name,
    max_score: m.col.max_score ?? null,
    is_locked: Boolean(m.col.is_locked),
    scale: m.scale
  }));
  const compiledPolicy = validatedPolicy ? compileGradingPolicy(validatedPolicy, policyColumns) : null;

  const traceSet = Array.isArray(options.trace) ? new Set(options.trace) : null;
  const traceAll = options.trace === true;

  // Phase 4: Simulate each student scenario
  const studentResults: SimulatedStudentResult[] = [];
  let totalEvalErrors = 0;
  let totalChecked = 0;
  let totalFailed = 0;

  for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
    const scenario = scenarios[sIdx];
    const studentId = scenario.id ?? `sample-${sIdx + 1}`;
    const view: "private" | "public" = scenario.view ?? options.view ?? "private";
    const isPrivate = view === "private";

    // Seed cells for every column in the schema
    const cellsBySlug = new Map<string, StudentCellForEval>();
    const rawOverridesBySlug = new Map<string, NormalizedCellOverride>();

    for (const [slug, rawInput] of Object.entries(scenario.cells ?? {})) {
      if (!colMetaBySlug.has(slug)) {
        warnings.push(`Scenario "${scenario.name}" sets unknown column "${slug}" (ignored)`);
        continue;
      }
      rawOverridesBySlug.set(slug, parseRawCellInput(rawInput, `${scenario.name}.${slug}`));
    }

    for (const m of colMeta) {
      const baseCell: StudentCellForEval = {
        column_id: m.id,
        column_slug: m.col.slug,
        max_score: m.col.max_score ?? 0,
        score: null,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: isPrivate,
        instructor_only: Boolean(m.col.instructor_only),
        optional_for_completeness: Boolean(m.col.optional_for_completeness),
        incomplete_values: null
      };

      const override = rawOverridesBySlug.get(m.col.slug);
      let seeded = override ? applyOverrideToCell(baseCell, override) : baseCell;

      // In public view, unreleased or instructor_only manual columns do not reveal scores
      const isHiddenInPublic = !isPrivate && (Boolean(m.col.instructor_only) || m.col.released === false);
      if (isHiddenInPublic && m.kind === "manual") {
        seeded = { ...seeded, score: null, score_override: null, is_missing: false, is_excused: false };
      }

      cellsBySlug.set(m.col.slug, seeded);
    }

    const assignmentRows = [
      ...(scenario.assignment_rows ?? []),
      ...buildSyntheticAssignmentRows(scenario.assignments, assignmentIdBySlug, studentId)
    ];
    const evalErrors: Array<{ column: string; error: string }> = [];
    const evalMetaBySlug = new Map<
      string,
      { missing_columns: string[]; error: string | null; line_results?: LineTraceEntry[] }
    >();

    // Cascade calculated columns in topological order
    for (const calcId of orderedCalcIds) {
      const m = colMetaById.get(calcId)!;
      const shouldTrace = traceAll || (traceSet !== null && traceSet.has(m.col.slug));
      const cellsArray = Array.from(cellsBySlug.values());

      const evalRes = evaluateScoreExpressionForStudent(m.score_expression!, cellsArray, expressionPrefix, {
        student_id: studentId,
        is_private: isPrivate,
        include_trace: shouldTrace,
        assignmentRows,
        assignments: allAssignments
      });

      if (evalRes.error) {
        evalErrors.push({ column: m.col.slug, error: evalRes.error });
        totalEvalErrors++;
      }

      evalMetaBySlug.set(m.col.slug, {
        missing_columns: evalRes.missing_columns,
        error: evalRes.error,
        ...(evalRes.line_results ? { line_results: evalRes.line_results } : {})
      });

      const prevCell = cellsBySlug.get(m.col.slug)!;
      const isHiddenInPublic = !isPrivate && (Boolean(m.col.instructor_only) || m.col.released === false);

      cellsBySlug.set(m.col.slug, {
        ...prevCell,
        score: isHiddenInPublic ? null : evalRes.score,
        incomplete_values: evalRes.incomplete_values ?? null
      });
    }

    // Build final column outputs + render labels + policy input map
    const columnsOut: Record<string, SimulatedColumnCell> = {};
    const policyValues: Record<string, GradingPolicyStudentValue> = {};

    for (const m of colMeta) {
      const cell = cellsBySlug.get(m.col.slug)!;
      const meta = evalMetaBySlug.get(m.col.slug);
      const effectiveScore = cell.score_override ?? cell.score;

      const scaleEntry = m.scale ? resolveScaleEntry(m.scale, effectiveScore) : null;
      const renderer = renderers.get(m.col.slug);
      let rendered: string | null = null;
      if (renderer) {
        rendered = renderer({
          score: cell.score,
          score_override: cell.score_override,
          is_missing: cell.is_missing,
          max_score: m.col.max_score ?? null
        });
      } else if (scaleEntry) {
        rendered = scaleEntry.label;
      }

      columnsOut[m.col.slug] = {
        slug: m.col.slug,
        name: m.col.name,
        kind: m.kind,
        score: cell.score,
        score_override: cell.score_override,
        effective_score: effectiveScore,
        max_score: m.col.max_score ?? null,
        is_missing: cell.is_missing,
        is_excused: cell.is_excused,
        is_droppable: cell.is_droppable,
        is_locked: Boolean(m.col.is_locked),
        rendered,
        scale_label: scaleEntry?.label ?? null,
        scale_short_label: scaleEntry?.short_label ?? null,
        scale_tone: scaleEntry?.tone ?? null,
        missing_columns: meta?.missing_columns ?? [],
        error: meta?.error ?? null,
        ...(meta?.line_results ? { line_results: meta.line_results } : {})
      };

      policyValues[m.col.slug] = {
        score: effectiveScore,
        is_missing: cell.is_missing,
        is_excused: cell.is_excused
      };
    }

    // Evaluate grading_policy if present
    let policySummary: SimulatedPolicySummary | null = null;
    if (compiledPolicy) {
      const nowDate = parseNowOption(scenario.now ?? options.now);
      const evalRes = compiledPolicy(policyValues, {
        projectionMode: scenario.projection_mode ?? options.projection_mode,
        modifierOverrides: scenario.modifier_overrides,
        now: nowDate
      });
      policySummary = summarizePolicyEvaluation(evalRes);
    }

    // Check expectations
    let checked = 0;
    const failures: AssertionFailure[] = [];
    if (scenario.expect?.columns) {
      for (const [slug, exp] of Object.entries(scenario.expect.columns)) {
        const res = checkColumnExpectation(slug, exp, columnsOut[slug]);
        checked += res.checked;
        failures.push(...res.failures);
      }
    }
    if (scenario.expect?.policy) {
      const res = checkPolicyExpectation(scenario.expect.policy, policySummary);
      checked += res.checked;
      failures.push(...res.failures);
    }

    totalChecked += checked;
    totalFailed += failures.length;

    studentResults.push({
      id: studentId,
      name: scenario.name,
      source: scenario.source ?? "synthetic",
      view,
      columns: columnsOut,
      policy: policySummary,
      eval_errors: evalErrors,
      assertions: {
        checked,
        passed: failures.length === 0,
        failures
      }
    });
  }

  return {
    valid: true,
    schema_errors: [],
    dependency_errors: [],
    render_errors: [],
    policy_errors: [],
    warnings,
    evaluation_order: evaluationOrderSlugs,
    columns: columnsSummary,
    students: studentResults,
    summary: {
      student_count: studentResults.length,
      eval_error_count: totalEvalErrors,
      assertion_checked: totalChecked,
      assertion_failed: totalFailed,
      all_passed: totalEvalErrors === 0 && totalFailed === 0
    }
  };
}

// ---------------------------------------------------------------------------
// 2. Standalone grading policy simulation (`gradebook.policy.test`)
// ---------------------------------------------------------------------------

export interface PolicyTestScenarioResult {
  id: string;
  name: string;
  source: "synthetic" | "roster";
  policy: SimulatedPolicySummary;
  assertions: {
    checked: number;
    passed: boolean;
    failures: AssertionFailure[];
  };
}

export interface PolicyTestResult {
  valid: boolean;
  errors: string[];
  unknown_slugs: string[];
  students: PolicyTestScenarioResult[];
  summary: {
    student_count: number;
    assertion_checked: number;
    assertion_failed: number;
    all_passed: boolean;
  };
}

export function simulateGradingPolicy(
  rawPolicy: unknown,
  columns: GradingPolicyColumn[],
  scenarios: Array<{
    id?: string;
    name: string;
    source?: "synthetic" | "roster";
    cells: Record<string, RawCellInput>;
    now?: string;
    projection_mode?: ProjectionMode;
    modifier_overrides?: Record<string, ModifierState>;
    expect?: PolicyExpectation;
  }>,
  options: { now?: string; projection_mode?: ProjectionMode } = {}
): PolicyTestResult {
  const check = validateGradingPolicy(rawPolicy);
  if (!check.valid || !check.value) {
    return {
      valid: false,
      errors: check.errors,
      unknown_slugs: [],
      students: [],
      summary: {
        student_count: 0,
        assertion_checked: 0,
        assertion_failed: 0,
        all_passed: false
      }
    };
  }

  const policy = check.value as unknown as GradebookGradingPolicyV1;
  const unknownSlugs = findUnknownPolicySlugs(
    check.value,
    columns.map((c) => c.slug)
  );

  const compiledPolicy = compileGradingPolicy(policy, columns);
  const results: PolicyTestScenarioResult[] = [];
  let totalChecked = 0;
  let totalFailed = 0;

  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    const studentValues: Record<string, GradingPolicyStudentValue> = {};
    for (const [slug, rawVal] of Object.entries(sc.cells)) {
      const norm = parseRawCellInput(rawVal, `${sc.name}.${slug}`);
      const effectiveScore = norm.score_override !== undefined ? norm.score_override : (norm.score ?? null);
      studentValues[slug] = {
        score: effectiveScore,
        is_missing: Boolean(norm.is_missing),
        is_excused: Boolean(norm.is_excused)
      };
    }

    const evalRes = compiledPolicy(studentValues, {
      projectionMode: sc.projection_mode ?? options.projection_mode,
      modifierOverrides: sc.modifier_overrides,
      now: parseNowOption(sc.now ?? options.now)
    });
    const summary = summarizePolicyEvaluation(evalRes);

    let checked = 0;
    const failures: AssertionFailure[] = [];
    if (sc.expect) {
      const res = checkPolicyExpectation(sc.expect, summary);
      checked = res.checked;
      failures.push(...res.failures);
    }

    totalChecked += checked;
    totalFailed += failures.length;

    results.push({
      id: sc.id ?? `sample-${i + 1}`,
      name: sc.name,
      source: sc.source ?? "synthetic",
      policy: summary,
      assertions: {
        checked,
        passed: failures.length === 0,
        failures
      }
    });
  }

  return {
    valid: true,
    errors: [],
    unknown_slugs: unknownSlugs,
    students: results,
    summary: {
      student_count: results.length,
      assertion_checked: totalChecked,
      assertion_failed: totalFailed,
      all_passed: totalFailed === 0
    }
  };
}

// ---------------------------------------------------------------------------
// 3. Single-expression test case runner (`columns validate-expression --cases`)
// ---------------------------------------------------------------------------

export function evaluateExpressionTestCases(
  scoreExpression: string,
  cases: ExpressionTestCaseInput[],
  columns: Array<{
    id: number;
    slug: string;
    max_score: number | null;
    instructor_only?: boolean;
    optional_for_completeness?: boolean;
  }>,
  options: {
    expressionPrefix?: string | null;
    renderExpression?: string | null;
    scale?: GradebookColumnScaleV1 | null;
    maxScoreForRender?: number | null;
    includeTrace?: boolean;
    defaultView?: "private" | "public";
    existingAssignments?: AssignmentDependencyCandidate[];
  } = {}
): ExpressionTestCaseResult[] {
  const renderer = options.renderExpression
    ? compileRenderExpression(options.renderExpression, options.expressionPrefix)
    : null;

  const assignmentIdBySlug = new Map<string, number>();
  const allAssignments: AssignmentDependencyCandidate[] = [];
  let nextSyntheticAssignId = 100000;
  for (const a of options.existingAssignments ?? []) {
    if (a.slug && !assignmentIdBySlug.has(a.slug)) {
      assignmentIdBySlug.set(a.slug, a.id);
      allAssignments.push(a);
    }
  }
  for (const tc of cases) {
    for (const slug of Object.keys(tc.assignments ?? {})) {
      if (!assignmentIdBySlug.has(slug)) {
        const id = nextSyntheticAssignId++;
        assignmentIdBySlug.set(slug, id);
        allAssignments.push({ id, slug });
      }
    }
  }

  const results: ExpressionTestCaseResult[] = [];
  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const isPrivate = (tc.view ?? options.defaultView ?? "private") === "private";
    const overrides = new Map<string, NormalizedCellOverride>();
    for (const [slug, raw] of Object.entries(tc.inputs ?? {})) {
      overrides.set(slug, parseRawCellInput(raw, `${tc.name}.${slug}`));
    }

    const cells: StudentCellForEval[] = columns.map((col) => {
      const base: StudentCellForEval = {
        column_id: col.id,
        column_slug: col.slug,
        max_score: col.max_score ?? 0,
        score: null,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: isPrivate,
        instructor_only: Boolean(col.instructor_only),
        optional_for_completeness: Boolean(col.optional_for_completeness)
      };
      const ov = overrides.get(col.slug);
      return ov ? applyOverrideToCell(base, ov) : base;
    });

    const assignmentRows = buildSyntheticAssignmentRows(tc.assignments, assignmentIdBySlug, `case-${i + 1}`);
    const evalRes = evaluateScoreExpressionForStudent(scoreExpression, cells, options.expressionPrefix, {
      student_id: `case-${i + 1}`,
      is_private: isPrivate,
      include_trace: Boolean(options.includeTrace),
      assignmentRows,
      assignments: allAssignments
    });

    const scaleEntry = options.scale ? resolveScaleEntry(options.scale, evalRes.score) : null;
    let rendered: string | null = null;
    if (renderer) {
      rendered = renderer({
        score: evalRes.score,
        score_override: null,
        is_missing: false,
        max_score: options.maxScoreForRender ?? 100
      });
    } else if (scaleEntry) {
      rendered = scaleEntry.label;
    }

    const failures: AssertionFailure[] = [];
    const tol = tc.tolerance ?? DEFAULT_SCORE_TOLERANCE;
    if (tc.expect_score !== undefined) {
      if (tc.expect_score === null) {
        if (evalRes.score !== null) {
          failures.push({
            target: "score",
            expected: null,
            actual: evalRes.score,
            message: `score: expected null, got ${evalRes.score}`
          });
        }
      } else if (evalRes.score === null || Math.abs(evalRes.score - tc.expect_score) > tol) {
        failures.push({
          target: "score",
          expected: tc.expect_score,
          actual: evalRes.score,
          message: `score: expected ${tc.expect_score} (±${tol}), got ${evalRes.score}`
        });
      }
    }
    if (tc.expect_rendered !== undefined && rendered !== tc.expect_rendered) {
      failures.push({
        target: "rendered",
        expected: tc.expect_rendered,
        actual: rendered,
        message: `rendered: expected ${JSON.stringify(tc.expect_rendered)}, got ${JSON.stringify(rendered)}`
      });
    }
    if (tc.expect_missing_columns !== undefined) {
      const expSorted = [...tc.expect_missing_columns].sort();
      const actSorted = [...evalRes.missing_columns].sort();
      if (JSON.stringify(expSorted) !== JSON.stringify(actSorted)) {
        failures.push({
          target: "missing_columns",
          expected: expSorted,
          actual: actSorted,
          message: `missing_columns: expected ${JSON.stringify(expSorted)}, got ${JSON.stringify(actSorted)}`
        });
      }
    }
    if (tc.expect_error !== undefined && (evalRes.error !== null) !== tc.expect_error) {
      failures.push({
        target: "error",
        expected: tc.expect_error,
        actual: evalRes.error,
        message: `error: expected ${tc.expect_error ? "an error" : "no error"}, got ${JSON.stringify(evalRes.error)}`
      });
    }

    results.push({
      name: tc.name,
      score: evalRes.score,
      rendered,
      scale_label: scaleEntry?.label ?? null,
      missing_columns: evalRes.missing_columns,
      error: evalRes.error,
      ...(evalRes.line_results ? { line_results: evalRes.line_results } : {}),
      passed: failures.length === 0 && (tc.expect_error ? true : evalRes.error === null),
      failures
    });
  }

  return results;
}
