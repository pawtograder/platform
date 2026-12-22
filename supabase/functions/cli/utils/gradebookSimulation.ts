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
  compileRenderExpressionWithResult,
  createStudentExpressionEvaluator,
  extractAndValidateDependencies,
  normalizeExpression,
  validateRenderExpression,
  type AssignmentDependencyCandidate,
  type CompiledStudentExpressionEvaluator,
  type RenderEvalResult,
  type StudentCellForEval
} from "./gradebookExpressions.ts";
import {
  compileGradingPolicy,
  isColumnClosed,
  policyGradeToNumericRank,
  resolveScaleEntry,
  type GradebookColumnScaleV1,
  type GradebookGradingPolicyV1,
  type GradingPolicyColumn,
  type GradingPolicyEvaluation,
  type GradingPolicyStudentValue,
  type GradingPolicyTopic,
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
  /**
   * Optional private-view cell inputs (keyed by column slug). When simulating in `public` view,
   * instructor-only calculations read ordinary column inputs from `private_cells` (falling back
   * to `cells`), matching production's two-row model while keeping public outputs strictly from
   * public/released rows.
   */
  private_cells?: Record<string, RawCellInput>;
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
  closes_at?: string | null;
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

  if (expect.modifier_states !== undefined) {
    if (!isPlainObject(expect.modifier_states)) {
      checked++;
      failures.push({
        target: "policy.modifier_states",
        expected: expect.modifier_states,
        actual: typeof expect.modifier_states,
        message: "policy.modifier_states: expected an object mapping modifier IDs to states"
      });
    } else {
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
  }

  return { checked, failures };
}

function checkNumericScoreExpectation(
  target: string,
  expectedScore: unknown,
  actualScore: number | null,
  rawTolerance: unknown,
  failures: AssertionFailure[]
): void {
  const tol =
    typeof rawTolerance === "number" && Number.isFinite(rawTolerance) && rawTolerance >= 0
      ? rawTolerance
      : DEFAULT_SCORE_TOLERANCE;
  if (expectedScore === null) {
    if (actualScore !== null) {
      failures.push({
        target,
        expected: null,
        actual: actualScore,
        message: `${target}: expected null, got ${actualScore}`
      });
    }
    return;
  }
  if (typeof expectedScore !== "number" || !Number.isFinite(expectedScore)) {
    failures.push({
      target,
      expected: expectedScore,
      actual: actualScore,
      message: `${target}: invalid expected score ${JSON.stringify(expectedScore)} (must be a finite number or null)`
    });
    return;
  }
  if (actualScore === null || Math.abs(actualScore - expectedScore) > tol) {
    failures.push({
      target,
      expected: expectedScore,
      actual: actualScore,
      message: `${target}: expected ${expectedScore} (±${tol}), got ${actualScore}`
    });
  }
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

  let spec: ColumnExpectation;
  if (typeof rawExpect === "number" || rawExpect === null) {
    spec = { score: rawExpect };
  } else if (typeof rawExpect === "string") {
    spec = { rendered: rawExpect };
  } else if (isPlainObject(rawExpect)) {
    spec = rawExpect as ColumnExpectation;
  } else {
    return {
      checked: 1,
      failures: [
        {
          target: `columns.${slug}`,
          expected: rawExpect,
          actual: cell.effective_score,
          message: `columns.${slug}: invalid expectation shape (expected number, string, null, or expectation object)`
        }
      ]
    };
  }

  if (
    spec.tolerance !== undefined &&
    (typeof spec.tolerance !== "number" || !Number.isFinite(spec.tolerance) || spec.tolerance < 0)
  ) {
    checked++;
    failures.push({
      target: `columns.${slug}.tolerance`,
      expected: "non-negative finite number",
      actual: spec.tolerance,
      message: `columns.${slug}.tolerance: expected a non-negative finite number, got ${JSON.stringify(spec.tolerance)}`
    });
  }

  if (spec.score !== undefined) {
    checked++;
    checkNumericScoreExpectation(`columns.${slug}.score`, spec.score, cell.effective_score, spec.tolerance, failures);
  }

  if (spec.rendered !== undefined) {
    checked++;
    if (spec.rendered !== null && typeof spec.rendered !== "string") {
      failures.push({
        target: `columns.${slug}.rendered`,
        expected: spec.rendered,
        actual: cell.rendered,
        message: `columns.${slug}.rendered: invalid expected value ${JSON.stringify(spec.rendered)} (must be string or null)`
      });
    } else if (cell.rendered !== spec.rendered) {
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
    if (!Array.isArray(spec.missing_columns) || spec.missing_columns.some((x) => typeof x !== "string")) {
      failures.push({
        target: `columns.${slug}.missing_columns`,
        expected: spec.missing_columns,
        actual: cell.missing_columns,
        message: `columns.${slug}.missing_columns: expected an array of column slug strings`
      });
    } else {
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
  }

  if (spec.error !== undefined) {
    checked++;
    if (typeof spec.error !== "boolean") {
      failures.push({
        target: `columns.${slug}.error`,
        expected: spec.error,
        actual: cell.error,
        message: `columns.${slug}.error: expected a boolean`
      });
    } else {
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

  // Phase 0: Validate grading_policy first so `grading_policy(...)` columns can expand dependencies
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

  const policyTopics: GradingPolicyTopic[] = (schema.topics ?? [])
    .filter((t): t is GradebookSchemaTopic & { standing_column: string } => Boolean(t.standing_column))
    .map((t) => ({
      standing_rule: t.standing_rule ?? null,
      standing_column_slug: t.standing_column,
      attempt_slugs: [...t.attempts].sort((a, b) => a.attempt_number - b.attempt_number).map((a) => a.column)
    }));

  // Phase 1: Validate expressions, extract dependencies, build dependency graph
  const dependencyErrors: Array<{ column: string; errors: string[] }> = [];
  const renderErrors: Array<{ column: string; error: string }> = [];
  const depsByColId = new Map<number, number[]>();
  const hasDepsByColId = new Map<number, boolean>();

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
        expressionPrefix,
        { gradingPolicy: validatedPolicy, topics: policyTopics }
      );
      if (!depRes.valid) {
        const errs: string[] = [];
        if (depRes.parseError) errs.push(`Syntax error: ${depRes.parseError}`);
        errs.push(...depRes.dependencyErrors);
        dependencyErrors.push({ column: m.col.slug, errors: errs });
      } else {
        const colDeps = depRes.dependencies?.gradebook_columns ?? [];
        const assignDeps = depRes.dependencies?.assignments ?? [];
        depsByColId.set(m.id, colDeps);
        hasDepsByColId.set(m.id, colDeps.length > 0 || assignDeps.length > 0);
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

  // Compile score evaluators and render expressions ONCE across all student scenarios
  const allColSlugs = colMeta.map((m) => m.col.slug);
  const scoreEvaluators = new Map<number, CompiledStudentExpressionEvaluator>();
  for (const calcId of orderedCalcIds) {
    const m = colMetaById.get(calcId)!;
    scoreEvaluators.set(
      calcId,
      createStudentExpressionEvaluator(m.score_expression!, allColSlugs, allAssignments, expressionPrefix, 0)
    );
  }

  const renderers = new Map<
    string,
    (cell: {
      score: number | null;
      score_override: number | null;
      is_missing: boolean;
      max_score: number | null;
    }) => RenderEvalResult
  >();
  for (const m of colMeta) {
    if (m.render_expression) {
      renderers.set(
        m.col.slug,
        compileRenderExpressionWithResult(m.render_expression, expressionPrefix, validatedPolicy)
      );
    }
  }

  const makePolicyColumns = (publicView: boolean): GradingPolicyColumn[] =>
    colMeta.map((m) => ({
      slug: m.col.slug,
      name: m.col.name,
      max_score: m.col.max_score ?? null,
      is_locked: Boolean(m.col.is_locked),
      closes_at: m.col.closes_at ?? null,
      optional_for_completeness: Boolean(m.col.optional_for_completeness),
      unavailable: publicView && Boolean(m.col.instructor_only && !m.col.released),
      scale: m.scale
    }));
  const compiledPolicyPrivate = validatedPolicy
    ? compileGradingPolicy(validatedPolicy, makePolicyColumns(false), undefined, policyTopics)
    : null;
  const compiledPolicyPublic = validatedPolicy
    ? compileGradingPolicy(validatedPolicy, makePolicyColumns(true), undefined, policyTopics)
    : null;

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

    // Seed private AND public cells for every column in the schema so chained
    // public -> instructor_only -> ordinary dependencies match production's two-row model.
    const privateCellsBySlug = new Map<string, StudentCellForEval>();
    const publicCellsBySlug = new Map<string, StudentCellForEval>();
    const rawOverridesBySlug = new Map<string, NormalizedCellOverride>();
    const rawPrivateOverridesBySlug = new Map<string, NormalizedCellOverride>();
    const isUnreleasedInPublicBySlug = new Map<string, boolean>();

    for (const [slug, rawInput] of Object.entries(scenario.cells ?? {})) {
      if (!colMetaBySlug.has(slug)) {
        warnings.push(`Scenario "${scenario.name}" sets unknown column "${slug}" (ignored)`);
        continue;
      }
      rawOverridesBySlug.set(slug, parseRawCellInput(rawInput, `${scenario.name}.${slug}`));
    }

    for (const [slug, rawInput] of Object.entries(scenario.private_cells ?? {})) {
      if (!colMetaBySlug.has(slug)) {
        warnings.push(`Scenario "${scenario.name}" sets unknown private column "${slug}" (ignored)`);
        continue;
      }
      rawPrivateOverridesBySlug.set(slug, parseRawCellInput(rawInput, `${scenario.name}.private_cells.${slug}`));
    }

    for (const m of colMeta) {
      const isInstructorOnly = Boolean(m.col.instructor_only);
      const publicOverride = rawOverridesBySlug.get(m.col.slug);
      const privateOverride = rawPrivateOverridesBySlug.get(m.col.slug) ?? publicOverride;
      // Draft schema `released: false` always keeps a column unreleased in public view
      // (even if a live roster row was previously released); otherwise honor per-cell released flag.
      const cellReleased =
        m.col.released === false ? false : publicOverride?.released !== undefined ? publicOverride.released : true;
      const isUnreleasedInPublic = !isPrivate && !isInstructorOnly && !cellReleased;
      isUnreleasedInPublicBySlug.set(m.col.slug, isUnreleasedInPublic);

      const basePrivate: StudentCellForEval = {
        column_id: m.id,
        column_slug: m.col.slug,
        max_score: m.col.max_score ?? 0,
        score: null,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: true,
        is_locked: Boolean(m.col.is_locked),
        closes_at: m.col.closes_at ?? null,
        instructor_only: isInstructorOnly,
        optional_for_completeness: Boolean(m.col.optional_for_completeness),
        incomplete_values: null
      };
      const seededPrivate = privateOverride ? applyOverrideToCell(basePrivate, privateOverride) : basePrivate;
      privateCellsBySlug.set(m.col.slug, seededPrivate);

      if (!isPrivate) {
        if (isInstructorOnly) {
          publicCellsBySlug.set(m.col.slug, seededPrivate);
        } else if (isUnreleasedInPublic) {
          publicCellsBySlug.set(m.col.slug, {
            ...basePrivate,
            is_private: false
          });
        } else {
          const basePublic: StudentCellForEval = {
            ...basePrivate,
            is_private: false
          };
          const seededPublic = publicOverride ? applyOverrideToCell(basePublic, publicOverride) : basePublic;
          publicCellsBySlug.set(m.col.slug, seededPublic);
        }
      }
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

    const nowDate = parseNowOption(scenario.now ?? options.now) ?? new Date();
    const nowMs = nowDate.getTime();
    const makePolicyExprEvaluator =
      (cellsMap: Map<string, StudentCellForEval>, publicView: boolean) => (mode: string) => {
        const compiled = publicView ? compiledPolicyPublic : compiledPolicyPrivate;
        if (!compiled || !validatedPolicy) return undefined;
        const vals: Record<string, GradingPolicyStudentValue> = {};
        for (const m of colMeta) {
          if (publicView && m.col.instructor_only && !m.col.released) continue;
          const c = cellsMap.get(m.col.slug);
          if (!c) continue;
          const isHidden = publicView && (isUnreleasedInPublicBySlug.get(m.col.slug) ?? false);
          vals[m.col.slug] = isHidden
            ? { score: null, score_override: null, is_missing: false, is_excused: false }
            : {
                score: c.score_override ?? c.score,
                score_override: c.score_override,
                is_missing: c.is_missing,
                is_excused: c.is_excused
              };
        }
        const evalRes = compiled(vals, {
          projectionMode: scenario.projection_mode ?? options.projection_mode,
          modifierOverrides: scenario.modifier_overrides,
          now: nowDate,
          topics: policyTopics
        });
        const grade =
          mode === "highest_reachable"
            ? evalRes.headlineGrade
            : mode === "without_bonuses" || mode === "base_highest_reachable"
              ? evalRes.baseHeadlineGrade
              : mode === "earned_pre_cap"
                ? evalRes.earnedPreCapGrade
                : evalRes.earnedGrade;
        const rank = policyGradeToNumericRank(validatedPolicy, grade);
        return rank === null ? undefined : rank;
      };

    // Cascade calculated columns in topological order
    for (const calcId of orderedCalcIds) {
      const m = colMetaById.get(calcId)!;
      const shouldTrace = traceAll || (traceSet !== null && traceSet.has(m.col.slug));
      const evaluator = scoreEvaluators.get(calcId)!;
      const isInstructorOnly = Boolean(m.col.instructor_only);
      const isUnreleasedInPublic = isUnreleasedInPublicBySlug.get(m.col.slug) ?? false;
      const hasDeps = hasDepsByColId.get(calcId) ?? false;

      // Always evaluate the private row (needed directly in private view, and needed in public
      // view whenever an instructor_only column or chain of private columns feeds a public column).
      const privRes = evaluator.evaluate(Array.from(privateCellsBySlug.values()), {
        student_id: studentId,
        is_private: true,
        include_trace: isPrivate ? shouldTrace : isInstructorOnly ? shouldTrace : false,
        nowMs,
        evaluateGradingPolicy: makePolicyExprEvaluator(privateCellsBySlug, false),
        assignmentRows,
        assignments: allAssignments
      });
      const prevPriv = privateCellsBySlug.get(m.col.slug)!;
      const privScore = privRes.error !== null ? null : privRes.score;
      const privMissing =
        prevPriv.score_override !== null ? false : privRes.error !== null ? true : !hasDeps && privScore === null;
      privateCellsBySlug.set(m.col.slug, {
        ...prevPriv,
        score: privScore,
        is_missing: privMissing,
        incomplete_values: privRes.error !== null ? null : (privRes.incomplete_values ?? null)
      });

      if (isPrivate) {
        if (privRes.error) {
          evalErrors.push({ column: m.col.slug, error: privRes.error });
        }
        evalMetaBySlug.set(m.col.slug, {
          missing_columns: privRes.missing_columns,
          error: privRes.error,
          ...(privRes.line_results ? { line_results: privRes.line_results } : {})
        });
      } else if (isInstructorOnly) {
        // Sync updated private result into publicCellsBySlug (with is_private: true) so public
        // dependents can read this instructor_only column just like production selectDependencyValue.
        publicCellsBySlug.set(m.col.slug, privateCellsBySlug.get(m.col.slug)!);
        if (privRes.error) {
          evalErrors.push({ column: m.col.slug, error: privRes.error });
        }
        evalMetaBySlug.set(m.col.slug, {
          missing_columns: privRes.missing_columns,
          error: privRes.error,
          ...(privRes.line_results ? { line_results: privRes.line_results } : {})
        });
      } else {
        const pubRes = evaluator.evaluate(Array.from(publicCellsBySlug.values()), {
          student_id: studentId,
          is_private: false,
          include_trace: shouldTrace,
          nowMs,
          evaluateGradingPolicy: makePolicyExprEvaluator(publicCellsBySlug, true),
          assignmentRows,
          assignments: allAssignments
        });
        if (pubRes.error) {
          evalErrors.push({ column: m.col.slug, error: pubRes.error });
        }
        evalMetaBySlug.set(m.col.slug, {
          missing_columns: pubRes.missing_columns,
          error: pubRes.error,
          ...(pubRes.line_results ? { line_results: pubRes.line_results } : {})
        });

        const prevPub = publicCellsBySlug.get(m.col.slug)!;
        const pubScore = pubRes.error !== null ? null : pubRes.score;
        const pubMissing =
          prevPub.score_override !== null ? false : pubRes.error !== null ? true : !hasDeps && pubScore === null;

        if (isUnreleasedInPublic) {
          publicCellsBySlug.set(m.col.slug, {
            ...prevPub,
            score: null,
            score_override: null,
            is_missing: false,
            is_excused: false,
            incomplete_values: null
          });
        } else {
          publicCellsBySlug.set(m.col.slug, {
            ...prevPub,
            score: pubScore,
            is_missing: pubMissing,
            incomplete_values: pubRes.error !== null ? null : (pubRes.incomplete_values ?? null)
          });
        }
      }
    }

    const cellsBySlug = isPrivate ? privateCellsBySlug : publicCellsBySlug;

    // Build final column outputs + render labels + policy input map
    const columnsOut: Record<string, SimulatedColumnCell> = {};
    const policyValues: Record<string, GradingPolicyStudentValue> = {};

    for (const m of colMeta) {
      const cell = cellsBySlug.get(m.col.slug)!;
      const meta = evalMetaBySlug.get(m.col.slug);
      const isHiddenFromPublicOutput =
        !isPrivate && (Boolean(m.col.instructor_only) || (isUnreleasedInPublicBySlug.get(m.col.slug) ?? false));

      const outScore = isHiddenFromPublicOutput ? null : cell.score;
      const outOverride = isHiddenFromPublicOutput ? null : cell.score_override;
      const outMissing = isHiddenFromPublicOutput ? false : cell.is_missing;
      const outExcused = isHiddenFromPublicOutput ? false : cell.is_excused;
      const effectiveScore = outOverride ?? outScore;

      const scaleEntry = m.scale ? resolveScaleEntry(m.scale, effectiveScore) : null;
      const renderer = renderers.get(m.col.slug);
      let rendered: string | null = null;
      let cellError = meta?.error ?? null;
      if (renderer && !isHiddenFromPublicOutput) {
        const renderOut = renderer({
          score: outScore,
          score_override: outOverride,
          is_missing: outMissing,
          max_score: m.col.max_score ?? null
        });
        rendered = renderOut.rendered;
        if (renderOut.error) {
          evalErrors.push({ column: m.col.slug, error: renderOut.error });
          cellError = cellError ? `${cellError}; ${renderOut.error}` : renderOut.error;
        }
      } else if (scaleEntry) {
        rendered = scaleEntry.label;
      }

      columnsOut[m.col.slug] = {
        slug: m.col.slug,
        name: m.col.name,
        kind: m.kind,
        score: outScore,
        score_override: outOverride,
        effective_score: effectiveScore,
        max_score: m.col.max_score ?? null,
        is_missing: outMissing,
        is_excused: outExcused,
        is_droppable: cell.is_droppable,
        is_locked: Boolean(m.col.is_locked) || isColumnClosed(m.col, nowMs),
        ...(m.col.closes_at ? { closes_at: m.col.closes_at } : {}),
        rendered,
        scale_label: scaleEntry?.label ?? null,
        scale_short_label: scaleEntry?.short_label ?? null,
        scale_tone: scaleEntry?.tone ?? null,
        missing_columns: isHiddenFromPublicOutput ? [] : (meta?.missing_columns ?? []),
        error: cellError,
        ...(meta?.line_results && !isHiddenFromPublicOutput ? { line_results: meta.line_results } : {})
      };

      policyValues[m.col.slug] = {
        score: effectiveScore,
        score_override: outOverride,
        is_missing: outMissing,
        is_excused: outExcused
      };
    }

    // Evaluate grading_policy if present
    let policySummary: SimulatedPolicySummary | null = null;
    const activeCompiledPolicy = isPrivate ? compiledPolicyPrivate : compiledPolicyPublic;
    if (activeCompiledPolicy) {
      const evalRes = activeCompiledPolicy(policyValues, {
        projectionMode: scenario.projection_mode ?? options.projection_mode,
        modifierOverrides: scenario.modifier_overrides,
        now: nowDate,
        topics: policyTopics
      });
      policySummary = summarizePolicyEvaluation(evalRes);
    }

    // Check expectations
    let checked = 0;
    const failures: AssertionFailure[] = [];
    const expectedErrorSlugs = new Set<string>();
    if (scenario.expect?.columns) {
      for (const [slug, exp] of Object.entries(scenario.expect.columns)) {
        const res = checkColumnExpectation(slug, exp, columnsOut[slug]);
        checked += res.checked;
        failures.push(...res.failures);
        if (isPlainObject(exp) && (exp as ColumnExpectation).error === true && columnsOut[slug]?.error !== null) {
          expectedErrorSlugs.add(slug);
        }
      }
    }
    if (scenario.expect?.policy) {
      const res = checkPolicyExpectation(scenario.expect.policy, policySummary);
      checked += res.checked;
      failures.push(...res.failures);
    }

    const unexpectedEvalErrors = evalErrors.filter((e) => !expectedErrorSlugs.has(e.column));
    totalEvalErrors += unexpectedEvalErrors.length;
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
  options: { now?: string; projection_mode?: ProjectionMode; topics?: readonly GradingPolicyTopic[] } = {}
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

  const compiledPolicy = compileGradingPolicy(policy, columns, undefined, options.topics);
  const results: PolicyTestScenarioResult[] = [];
  let totalChecked = 0;
  let totalFailed = 0;

  for (let i = 0; i < scenarios.length; i++) {
    const sc = scenarios[i];
    const studentValues: Record<string, GradingPolicyStudentValue> = {};
    for (const [slug, rawVal] of Object.entries(sc.cells)) {
      const norm = parseRawCellInput(rawVal, `${sc.name}.${slug}`);
      const effectiveScore = norm.score_override ?? norm.score ?? null;
      studentValues[slug] = {
        score: effectiveScore,
        score_override: norm.score_override ?? null,
        is_missing: Boolean(norm.is_missing),
        is_excused: Boolean(norm.is_excused)
      };
    }

    const evalRes = compiledPolicy(studentValues, {
      projectionMode: sc.projection_mode ?? options.projection_mode,
      modifierOverrides: sc.modifier_overrides,
      now: parseNowOption(sc.now ?? options.now),
      topics: options.topics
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
    is_locked?: boolean;
    closes_at?: string | null;
    instructor_only?: boolean;
    optional_for_completeness?: boolean;
    topic_id?: number | null;
    attempt_number?: number | null;
    scale?: unknown;
  }>,
  options: {
    expressionPrefix?: string | null;
    renderExpression?: string | null;
    scale?: GradebookColumnScaleV1 | null;
    gradingPolicy?: GradebookGradingPolicyV1 | null;
    topics?: readonly GradingPolicyTopic[];
    nowMs?: number;
    maxScoreForRender?: number | null;
    includeTrace?: boolean;
    defaultView?: "private" | "public";
    existingAssignments?: AssignmentDependencyCandidate[];
  } = {}
): ExpressionTestCaseResult[] {
  const renderer = options.renderExpression
    ? compileRenderExpressionWithResult(options.renderExpression, options.expressionPrefix, options.gradingPolicy)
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

  const depCheck = extractAndValidateDependencies(
    scoreExpression,
    -1,
    columns.map((c) => ({ id: c.id, slug: c.slug, topic_id: c.topic_id ?? null, dependencies: null })),
    allAssignments,
    options.expressionPrefix,
    { gradingPolicy: options.gradingPolicy, topics: options.topics }
  );
  const exprHasDeps =
    (depCheck.dependencies?.gradebook_columns?.length ?? 0) > 0 ||
    (depCheck.dependencies?.assignments?.length ?? 0) > 0;

  const evaluator = createStudentExpressionEvaluator(
    scoreExpression,
    columns.map((c) => c.slug),
    allAssignments,
    options.expressionPrefix,
    0
  );

  const results: ExpressionTestCaseResult[] = [];
  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const isPrivate = (tc.view ?? options.defaultView ?? "private") === "private";
    const overrides = new Map<string, NormalizedCellOverride>();
    for (const [slug, raw] of Object.entries(tc.inputs ?? {})) {
      overrides.set(slug, parseRawCellInput(raw, `${tc.name}.${slug}`));
    }

    const cells: StudentCellForEval[] = columns.map((col) => {
      const isInstructorOnly = Boolean(col.instructor_only);
      const base: StudentCellForEval = {
        column_id: col.id,
        column_slug: col.slug,
        max_score: col.max_score ?? 0,
        score: null,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: isInstructorOnly ? true : isPrivate,
        is_locked: Boolean(col.is_locked),
        closes_at: col.closes_at ?? null,
        instructor_only: isInstructorOnly,
        optional_for_completeness: Boolean(col.optional_for_completeness)
      };
      const ov = overrides.get(col.slug);
      return ov ? applyOverrideToCell(base, ov) : base;
    });

    const compiledPolicyForCases = options.gradingPolicy
      ? compileGradingPolicy(
          options.gradingPolicy,
          columns.map((c) => ({
            id: c.id,
            slug: c.slug,
            max_score: c.max_score,
            is_locked: c.is_locked,
            closes_at: c.closes_at,
            optional_for_completeness: c.optional_for_completeness,
            topic_id: c.topic_id ?? null,
            attempt_number: c.attempt_number ?? null,
            unavailable: !isPrivate && Boolean(c.instructor_only),
            scale: c.scale ?? null
          })),
          undefined,
          options.topics
        )
      : null;

    const assignmentRows = buildSyntheticAssignmentRows(tc.assignments, assignmentIdBySlug, `case-${i + 1}`);
    const evalRes = evaluator.evaluate(cells, {
      student_id: `case-${i + 1}`,
      is_private: isPrivate,
      include_trace: Boolean(options.includeTrace),
      nowMs: options.nowMs,
      evaluateGradingPolicy:
        compiledPolicyForCases && options.gradingPolicy
          ? (mode: string) => {
              const vals: Record<string, GradingPolicyStudentValue> = {};
              for (const c of cells) {
                vals[c.column_slug] = {
                  score: c.score_override ?? c.score,
                  score_override: c.score_override,
                  is_missing: c.is_missing,
                  is_excused: c.is_excused
                };
              }
              const ev = compiledPolicyForCases(vals, {
                now: options.nowMs !== undefined ? new Date(options.nowMs) : undefined,
                topics: options.topics
              });
              const grade =
                mode === "highest_reachable"
                  ? ev.headlineGrade
                  : mode === "without_bonuses" || mode === "base_highest_reachable"
                    ? ev.baseHeadlineGrade
                    : mode === "earned_pre_cap"
                      ? ev.earnedPreCapGrade
                      : ev.earnedGrade;
              const rank = policyGradeToNumericRank(options.gradingPolicy!, grade);
              return rank === null ? undefined : rank;
            }
          : undefined,
      assignmentRows,
      assignments: allAssignments
    });

    const scaleEntry = options.scale ? resolveScaleEntry(options.scale, evalRes.score) : null;
    let rendered: string | null = null;
    let combinedError = evalRes.error;
    if (renderer) {
      const renderOut = renderer({
        score: evalRes.score,
        score_override: null,
        is_missing: evalRes.error !== null || (!exprHasDeps && evalRes.score === null),
        max_score: options.maxScoreForRender ?? 100
      });
      rendered = renderOut.rendered;
      if (renderOut.error) {
        combinedError = combinedError ? `${combinedError}; ${renderOut.error}` : renderOut.error;
      }
    } else if (scaleEntry) {
      rendered = scaleEntry.label;
    }

    const failures: AssertionFailure[] = [];
    if (
      tc.tolerance !== undefined &&
      (typeof tc.tolerance !== "number" || !Number.isFinite(tc.tolerance) || tc.tolerance < 0)
    ) {
      failures.push({
        target: "tolerance",
        expected: "non-negative finite number",
        actual: tc.tolerance,
        message: `tolerance: expected a non-negative finite number, got ${JSON.stringify(tc.tolerance)}`
      });
    }
    if (tc.expect_score !== undefined) {
      checkNumericScoreExpectation("score", tc.expect_score, evalRes.score, tc.tolerance, failures);
    }
    if (tc.expect_rendered !== undefined) {
      if (tc.expect_rendered !== null && typeof tc.expect_rendered !== "string") {
        failures.push({
          target: "rendered",
          expected: tc.expect_rendered,
          actual: rendered,
          message: `rendered: invalid expected value ${JSON.stringify(tc.expect_rendered)} (must be string or null)`
        });
      } else if (rendered !== tc.expect_rendered) {
        failures.push({
          target: "rendered",
          expected: tc.expect_rendered,
          actual: rendered,
          message: `rendered: expected ${JSON.stringify(tc.expect_rendered)}, got ${JSON.stringify(rendered)}`
        });
      }
    }
    if (tc.expect_missing_columns !== undefined) {
      if (!Array.isArray(tc.expect_missing_columns) || tc.expect_missing_columns.some((x) => typeof x !== "string")) {
        failures.push({
          target: "missing_columns",
          expected: tc.expect_missing_columns,
          actual: evalRes.missing_columns,
          message: "missing_columns: expected an array of column slug strings"
        });
      } else {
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
    }
    if (tc.expect_error !== undefined) {
      if (typeof tc.expect_error !== "boolean") {
        failures.push({
          target: "error",
          expected: tc.expect_error,
          actual: combinedError,
          message: "error: expected a boolean"
        });
      } else if ((combinedError !== null) !== tc.expect_error) {
        failures.push({
          target: "error",
          expected: tc.expect_error,
          actual: combinedError,
          message: `error: expected ${tc.expect_error ? "an error" : "no error"}, got ${JSON.stringify(combinedError)}`
        });
      }
    }

    results.push({
      name: tc.name,
      score: evalRes.score,
      rendered,
      scale_label: scaleEntry?.label ?? null,
      missing_columns: evalRes.missing_columns,
      error: combinedError,
      ...(evalRes.line_results ? { line_results: evalRes.line_results } : {}),
      passed: failures.length === 0 && (tc.expect_error === true ? true : combinedError === null),
      failures
    });
  }

  return results;
}
