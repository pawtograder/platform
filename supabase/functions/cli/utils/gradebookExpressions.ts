/**
 * Pure gradebook expression utilities shared between the CLI Edge Function
 * handlers and unit tests.
 *
 * Covers:
 *   1. Score expression parsing, `gradebook_columns(...)` / `assignments(...)`
 *      glob dependency extraction, and cycle detection.
 *   2. Render expression validation and server-side evaluation (matching
 *      `hooks/useGradebook.tsx`'s `letter`, `customLabel`, `checkOrX`, `check`,
 *      and security guards).
 *   3. Single-student score expression dry-run evaluation for
 *      `gradebook columns validate-expression`. This delegates to the
 *      production recalculation evaluator (`gradebook-column-recalculate/
 *      expression/rowEvaluation.ts`), so a preview uses the same `mean`
 *      weighting, `drop_lowest` rules and dependency values as recalculation.
 *
 * Imports only `mathjs`, `minimatch` and the pure expression modules, so Jest
 * and Deno both load it.
 */

import { all, create, isDenseMatrix, type Matrix } from "mathjs";
import {
  assignmentDependencyValues,
  evaluateScoreExpressionForRow,
  gradebookColumnDependencyValue,
  type AssignmentReviewsByRoundRow,
  type ResolvedDependencyValue
} from "../../gradebook-column-recalculate/expression/rowEvaluation.ts";
import {
  collectExpressionDependencies,
  dependencyCycleToSelf,
  isReleasedArgumentWarnings,
  type CollectedExpressionDependencies
} from "../../gradebook-column-recalculate/expression/dependencies.ts";

const SECURITY_FUNCTIONS = ["import", "createUnit", "evaluate", "parse", "simplify", "derivative", "resolve"] as const;

const LETTER_BREAKPOINTS = [
  { score: 93, letter: "A" },
  { score: 90, letter: "A-" },
  { score: 87, letter: "B+" },
  { score: 83, letter: "B" },
  { score: 80, letter: "B-" },
  { score: 77, letter: "C+" },
  { score: 73, letter: "C" },
  { score: 70, letter: "C-" },
  { score: 67, letter: "D+" },
  { score: 63, letter: "D" },
  { score: 60, letter: "D-" },
  { score: 0, letter: "F" }
] as const;

const CHECK_BREAKPOINTS = [
  { score: 90, mark: "✔️+" },
  { score: 80, mark: "✔️" },
  { score: 70, mark: "✔️-" },
  { score: 0, mark: "❌" }
] as const;

export interface ColumnDependencyCandidate {
  id: number;
  slug: string;
  dependencies?: { gradebook_columns?: number[]; assignments?: number[] } | null;
  /** For the is_released warning: is_released is always false on calculated and staff-only columns. */
  score_expression?: string | null;
  instructor_only?: boolean | null;
}

export interface AssignmentDependencyCandidate {
  id: number;
  slug: string | null;
}

export interface ExtractedDependencies {
  gradebook_columns?: number[];
  assignments?: number[];
}

export interface DependencyValidationResult {
  valid: boolean;
  dependencies: ExtractedDependencies | null;
  parseError: string | null;
  dependencyErrors: string[];
  matchedColumnSlugs: string[];
  matchedAssignmentSlugs: string[];
  /** Not errors: the expression saves. See isReleasedArgumentWarnings. */
  warnings: string[];
  /**
   * What the prefix's other statements read (collectExpressionDependencies). Not dependencies, but
   * evaluation runs the whole prefix, so a preview must load them as the recalculation does.
   */
  prefixOnlyDependencies: ExtractedDependencies | null;
}

export interface RenderCellInput {
  score: number | null;
  score_override: number | null;
  is_missing: boolean;
  max_score: number | null;
}

export interface StudentCellForEval {
  column_id: number;
  column_slug: string;
  /** The column's max_score; production reads a null max_score as 0. */
  max_score: number;
  score: number | null;
  score_override: number | null;
  is_missing: boolean;
  is_excused: boolean;
  is_droppable: boolean;
  is_private: boolean;
  instructor_only?: boolean;
  /** The column's score_expression; is_released(...) is false for calculated columns. */
  score_expression?: string | null;
  /** The cell's raw `released` flag; is_released(...) reads it only for normal columns. */
  released?: boolean;
}

export interface ExpressionEvalResult {
  score: number | null;
  missing_columns: string[];
  error: string | null;
}

export interface StudentEvalOptions {
  class_id?: number;
  student_id?: string;
  /** Rows of `submissions_with_reviews_by_round_for_assignment` for this student. */
  assignmentRows?: AssignmentReviewsByRoundRow[];
  /** Assignments an `assignments("...*")` glob may expand to. */
  assignments?: AssignmentDependencyCandidate[];
}

/** Functions blocked in previews on top of the production guards (import, createUnit, reviver, resolve). */
const PREVIEW_BLOCKED_FUNCTIONS = ["evaluate", "parse", "simplify", "derivative"] as const;

function createBaseMath() {
  return create(all, {});
}

function createRenderMath() {
  const math = createBaseMath();
  const safeParse = math.parse.bind(math);
  const imports: Record<string, (...args: never[]) => unknown> = {};

  imports["letter"] = ((score: number | undefined, max_score: number | undefined) => {
    if (score === undefined || score === null) return "(N/A)";
    const normalizedScore = 100 * (score / (max_score ?? 100));
    const letter = LETTER_BREAKPOINTS.find((b) => normalizedScore >= b.score);
    return letter ? letter.letter : "F";
  }) as (...args: never[]) => unknown;

  imports["customLabel"] = ((value: number | undefined, breakpoints: Matrix<unknown> | unknown[]) => {
    if (value === undefined || value === null) return "(N/A)";
    const breakpointsArray = isDenseMatrix(breakpoints) ? breakpoints.toArray() : breakpoints;
    if (!Array.isArray(breakpointsArray)) return "Error";
    for (const pair of breakpointsArray as [number, string][]) {
      if (Array.isArray(pair) && value >= pair[0]) {
        return pair[1];
      }
    }
    return "Error";
  }) as (...args: never[]) => unknown;

  imports["checkOrX"] = ((score: number | undefined, max_score: number | undefined) => {
    if (score === undefined || score === null) return "(N/A)";
    const normalizedScore = 100 * (score / (max_score ?? 1));
    return normalizedScore > 0 ? "✔️" : "❌";
  }) as (...args: never[]) => unknown;

  imports["check"] = ((score: number | undefined, max_score: number | undefined) => {
    if (score === undefined || score === null) return "(N/A)";
    const normalizedScore = 100 * (score / (max_score ?? 100));
    const check = CHECK_BREAKPOINTS.find((b) => normalizedScore >= b.score);
    return check ? check.mark : "❌";
  }) as (...args: never[]) => unknown;

  for (const fnName of SECURITY_FUNCTIONS) {
    imports[fnName] = () => {
      throw new Error(`${fnName} is not allowed`);
    };
  }

  math.import(imports, { override: true });
  return { math, parse: safeParse };
}

/**
 * Normalize an optional expression string: empty / whitespace-only -> null.
 */
export function normalizeExpression(expr: string | null | undefined): string | null {
  if (expr === null || expr === undefined) return null;
  const trimmed = expr.trim();
  return trimmed.length === 0 ? null : expr;
}

/**
 * Parse a score expression, resolve all `gradebook_columns("...")` and
 * `assignments("...")` glob dependencies against the class's current columns
 * and assignments, and detect dependency cycles.
 *
 * Pass `currentColumnId = -1` when validating a brand-new column.
 */
function sortedDependencies(deps: {
  assignments?: number[];
  gradebook_columns?: number[];
}): ExtractedDependencies | null {
  const out: ExtractedDependencies = {};
  if (deps.gradebook_columns?.length) out.gradebook_columns = [...deps.gradebook_columns].sort((a, b) => a - b);
  if (deps.assignments?.length) out.assignments = [...deps.assignments].sort((a, b) => a - b);
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The column and assignment ids a preview of the expression must load: its dependencies plus what
 * the prefix's other statements read, because evaluation runs the whole prefix (as the
 * recalculation does, see prefixReadDependencies in gradebook-column-recalculate).
 */
export function previewLoadIds(result: Pick<DependencyValidationResult, "dependencies" | "prefixOnlyDependencies">): {
  gradebook_columns: number[];
  assignments: number[];
} {
  const union = (key: "gradebook_columns" | "assignments") => [
    ...new Set([...(result.dependencies?.[key] ?? []), ...(result.prefixOnlyDependencies?.[key] ?? [])])
  ];
  return { gradebook_columns: union("gradebook_columns"), assignments: union("assignments") };
}

export function extractAndValidateDependencies(
  expr: string | null | undefined,
  currentColumnId: number,
  columns: ColumnDependencyCandidate[],
  assignments: AssignmentDependencyCandidate[],
  expressionPrefix?: string | null
): DependencyValidationResult {
  const normalized = normalizeExpression(expr);
  if (normalized === null) {
    return {
      valid: true,
      dependencies: null,
      parseError: null,
      dependencyErrors: [],
      matchedColumnSlugs: [],
      matchedAssignmentSlugs: [],
      warnings: [],
      prefixOnlyDependencies: null
    };
  }

  const math = createBaseMath();
  const fullExpr = expressionPrefix?.trim() ? `${expressionPrefix}\n${normalized}` : normalized;
  // Parse the prefix and expression together first so a syntax error reads as it always has.
  try {
    math.parse(fullExpr);
  } catch (err) {
    return {
      valid: false,
      dependencies: null,
      parseError: err instanceof Error ? err.message : String(err),
      dependencyErrors: [],
      matchedColumnSlugs: [],
      matchedAssignmentSlugs: [],
      warnings: [],
      prefixOnlyDependencies: null
    };
  }

  // The same prefix-aware extraction the web editor and gradebook-column-inserted use: only prefix
  // helpers the expression (or an eager prefix statement) reaches contribute dependencies.
  let collected: CollectedExpressionDependencies;
  try {
    collected = collectExpressionDependencies({
      parse: (e) => math.parse(e),
      expr: normalized,
      columns,
      assignments,
      expressionPrefix
    });
  } catch (err) {
    return {
      valid: false,
      dependencies: null,
      parseError: err instanceof Error ? err.message : String(err),
      dependencyErrors: [],
      matchedColumnSlugs: [],
      matchedAssignmentSlugs: [],
      warnings: [],
      prefixOnlyDependencies: null
    };
  }

  // Dependencies are resolved statically from the first argument, so anything other than a string
  // literal would record no dependency and evaluate against nothing; it is rejected rather than
  // persisted without its deps. A key matches as a glob only when it contains `*`.
  const dependencyErrors: string[] = collected.problems.map((p) =>
    p.kind === "non_literal"
      ? `${p.functionName}(${p.shown}) must name its dependency with a string literal slug or glob, e.g. ${p.functionName}("hw-*")`
      : `Invalid dependency: "${p.pattern}" matched no ${p.dependencyKey}`
  );

  const colDeps = collected.dependencies.gradebook_columns ?? [];
  if (colDeps.length > 0 && dependencyCycleToSelf(currentColumnId, colDeps, columns)) {
    dependencyErrors.push("Cycle detected in score expression");
  }

  const dependencies: ExtractedDependencies = {};
  if (colDeps.length > 0) {
    dependencies.gradebook_columns = [...colDeps].sort((a, b) => a - b);
  }
  if (collected.dependencies.assignments?.length) {
    dependencies.assignments = [...collected.dependencies.assignments].sort((a, b) => a - b);
  }

  return {
    valid: dependencyErrors.length === 0,
    dependencies: Object.keys(dependencies).length > 0 ? dependencies : null,
    parseError: null,
    dependencyErrors,
    matchedColumnSlugs: collected.matchedSlugs.gradebook_columns,
    matchedAssignmentSlugs: collected.matchedSlugs.assignments,
    warnings: isReleasedArgumentWarnings({
      parse: (e) => math.parse(e),
      expr: normalized,
      expressionPrefix,
      columns
    }),
    prefixOnlyDependencies: sortedDependencies(collected.prefixOnlyDependencies)
  };
}

/**
 * Validate syntax of a render_expression (with optional gradebook expression_prefix).
 */
export function validateRenderExpression(
  renderExpr: string | null | undefined,
  expressionPrefix?: string | null
): { valid: boolean; error: string | null } {
  const normalized = normalizeExpression(renderExpr);
  if (normalized === null) return { valid: true, error: null };
  const math = createBaseMath();
  const fullExpr = expressionPrefix?.trim() ? `${expressionPrefix}\n${normalized}` : normalized;
  try {
    math.parse(fullExpr);
    return { valid: true, error: null };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const MAX_RENDER_CACHE_ENTRIES = 2000;

/**
 * Compile a column's render expression once for streaming export.
 * Mirrors `hooks/useGradebook.tsx#createRendererForColumn`.
 */
export function compileRenderExpression(
  renderExpr: string | null | undefined,
  expressionPrefix?: string | null
): (cell: RenderCellInput) => string {
  const { parse } = createRenderMath();
  const body = normalizeExpression(renderExpr) ?? "round(score, 2)";
  const fullExpr = expressionPrefix?.trim() ? `${expressionPrefix}\n${body}` : body;

  let compiled: { evaluate: (scope: Record<string, unknown>) => unknown };
  try {
    compiled = parse(fullExpr).compile();
  } catch {
    return () => "Expression parse error";
  }

  const cache = new Map<string, string>();
  return (cell: RenderCellInput): string => {
    if (cell.is_missing) return "Missing";
    const effective = cell.score_override ?? cell.score;
    if (effective === null || effective === undefined) return "-";

    const key = `${effective}|${cell.max_score ?? ""}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    try {
      const ret = compiled.evaluate({
        score: effective,
        max_score: cell.max_score
      });
      let rendered: unknown = ret;
      if (
        ret &&
        typeof ret === "object" &&
        "entries" in ret &&
        Array.isArray((ret as { entries: unknown[] }).entries)
      ) {
        const entries = (ret as { entries: unknown[] }).entries;
        rendered = entries[entries.length - 1];
      }
      const str = rendered === null || rendered === undefined ? "" : String(rendered);
      if (cache.size >= MAX_RENDER_CACHE_ENTRIES) {
        cache.clear();
      }
      cache.set(key, str);
      return str;
    } catch {
      return "Expression evaluation error";
    }
  };
}

/**
 * Evaluate a score expression against one student's current cells for
 * `gradebook columns validate-expression` dry-run testing, using the
 * production recalculation evaluator for a private (instructor-view) row.
 */
export function evaluateScoreExpressionForStudent(
  expr: string,
  cells: StudentCellForEval[],
  expressionPrefix?: string | null,
  options: StudentEvalOptions = {}
): ExpressionEvalResult {
  const normalized = normalizeExpression(expr);
  if (normalized === null) {
    return { score: null, missing_columns: [], error: null };
  }
  const class_id = options.class_id ?? 0;
  const student_id = options.student_id ?? "preview-student";

  const columnValues: ResolvedDependencyValue[] = cells.map((c) => ({
    class_id,
    student_id,
    key: c.column_slug,
    is_private: c.is_private,
    instructor_only: c.instructor_only ?? false,
    value: gradebookColumnDependencyValue(
      {
        score: c.score,
        score_override: c.score_override,
        is_missing: c.is_missing,
        is_excused: c.is_excused,
        is_droppable: c.is_droppable,
        is_private: c.is_private,
        released: c.released ?? false
      },
      {
        slug: c.column_slug,
        max_score: c.max_score,
        score_expression: c.score_expression ?? null,
        instructor_only: c.instructor_only ?? false
      }
    )
  }));
  const assignmentSlugById = new Map((options.assignments ?? []).map((a) => [a.id, a.slug]));
  const assignmentValues = (options.assignmentRows ?? [])
    .filter((r) => r.student_private_profile_id === student_id)
    .flatMap((r) => assignmentDependencyValues({ ...r, class_id }, assignmentSlugById.get(r.assignment_id)));

  const res = evaluateScoreExpressionForRow({
    expression: normalized,
    expressionPrefix,
    class_id,
    student_id,
    is_private_calculation: true,
    columnValues,
    assignmentValues,
    columnsForExpansion: cells.map((c) => ({ slug: c.column_slug, class_id })),
    assignmentsForExpansion: (options.assignments ?? []).map((a) => ({ slug: a.slug, class_id })),
    blockedFunctions: PREVIEW_BLOCKED_FUNCTIONS
  });
  const missing = res.incomplete_values?.missing?.gradebook_columns ?? [];
  return {
    score: res.score,
    missing_columns: Array.from(new Set(missing)).sort(),
    error: res.error
  };
}
