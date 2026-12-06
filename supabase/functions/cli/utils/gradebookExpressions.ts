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
 *      `gradebook columns validate-expression`.
 *
 * Deliberately imports only `mathjs` and `minimatch` (both present in root
 * `package.json` and `supabase/functions/deno.json`) so Jest and Deno both
 * load it cleanly without relative `.ts` specifier issues.
 */

import { all, create, isDenseMatrix, type ConstantNode, type FunctionNode, type MathNode, type Matrix } from "mathjs";
import { minimatch } from "minimatch";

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
  max_score: number;
  score: number | null;
  score_override: number | null;
  is_missing: boolean;
  is_excused: boolean;
  is_droppable: boolean;
  is_private: boolean;
}

export interface ExpressionEvalResult {
  score: number | null;
  missing_columns: string[];
  error: string | null;
}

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
      matchedAssignmentSlugs: []
    };
  }

  const math = createBaseMath();
  const fullExpr = expressionPrefix?.trim() ? `${expressionPrefix}\n${normalized}` : normalized;
  let exprNode: MathNode;
  try {
    exprNode = math.parse(fullExpr);
  } catch (err) {
    return {
      valid: false,
      dependencies: null,
      parseError: err instanceof Error ? err.message : String(err),
      dependencyErrors: [],
      matchedColumnSlugs: [],
      matchedAssignmentSlugs: []
    };
  }

  const colDeps = new Set<number>();
  const assignDeps = new Set<number>();
  const matchedColSlugs = new Set<string>();
  const matchedAssignSlugs = new Set<string>();
  const dependencyErrors: string[] = [];

  exprNode.traverse((node: MathNode) => {
    if (node.type !== "FunctionNode") return;
    const fnNode = node as FunctionNode;
    const functionName = fnNode.fn?.name;
    if (functionName !== "gradebook_columns" && functionName !== "assignments") return;

    const firstArg = fnNode.args?.[0];
    if (!firstArg || firstArg.type !== "ConstantNode") return;
    const pattern = (firstArg as ConstantNode).value;
    if (typeof pattern !== "string") return;

    if (functionName === "gradebook_columns") {
      const matching = columns.filter((c) => minimatch(c.slug, pattern));
      if (matching.length === 0) {
        dependencyErrors.push(`Invalid dependency: "${pattern}" matched no gradebook_columns`);
      } else {
        for (const m of matching) {
          colDeps.add(m.id);
          matchedColSlugs.add(m.slug);
        }
      }
    } else {
      const matching = assignments.filter((a) => a.slug !== null && minimatch(a.slug, pattern));
      if (matching.length === 0) {
        dependencyErrors.push(`Invalid dependency: "${pattern}" matched no assignments`);
      } else {
        for (const m of matching) {
          assignDeps.add(m.id);
          if (m.slug) matchedAssignSlugs.add(m.slug);
        }
      }
    }
  });

  const columnById = new Map<number, ColumnDependencyCandidate>();
  for (const c of columns) columnById.set(c.id, c);

  if (colDeps.size > 0 && currentColumnId >= 0) {
    const visited = new Set<number>();
    const hasCycleToSelf = (colId: number): boolean => {
      if (colId === currentColumnId) return true;
      if (visited.has(colId)) return false;
      visited.add(colId);
      const col = columnById.get(colId);
      const nextDeps = col?.dependencies?.gradebook_columns ?? [];
      for (const depId of nextDeps) {
        if (hasCycleToSelf(depId)) return true;
      }
      return false;
    };

    for (const depId of colDeps) {
      if (hasCycleToSelf(depId)) {
        dependencyErrors.push("Cycle detected in score expression");
        break;
      }
    }
  }

  const dependencies: ExtractedDependencies = {};
  if (colDeps.size > 0) {
    dependencies.gradebook_columns = Array.from(colDeps).sort((a, b) => a - b);
  }
  if (assignDeps.size > 0) {
    dependencies.assignments = Array.from(assignDeps).sort((a, b) => a - b);
  }

  return {
    valid: dependencyErrors.length === 0,
    dependencies: Object.keys(dependencies).length > 0 ? dependencies : null,
    parseError: null,
    dependencyErrors,
    matchedColumnSlugs: Array.from(matchedColSlugs).sort(),
    matchedAssignmentSlugs: Array.from(matchedAssignSlugs).sort()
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
 * `gradebook columns validate-expression` dry-run testing.
 */
export function evaluateScoreExpressionForStudent(
  expr: string,
  cells: StudentCellForEval[],
  expressionPrefix?: string | null
): ExpressionEvalResult {
  const normalized = normalizeExpression(expr);
  if (normalized === null) {
    return { score: null, missing_columns: [], error: null };
  }

  const math = createBaseMath();
  const safeParse = math.parse.bind(math);
  const missingColumns = new Set<string>();

  type ExprVal = {
    score: number | null;
    score_override: number | null;
    is_missing: boolean;
    is_droppable: boolean;
    is_excused: boolean;
    max_score: number;
    column_slug: string;
    is_private: boolean;
  };

  const toExprVal = (c: StudentCellForEval): ExprVal => ({
    score: c.score_override ?? c.score,
    score_override: c.score_override,
    is_missing: c.is_missing,
    is_droppable: c.is_droppable,
    is_excused: c.is_excused,
    max_score: c.max_score,
    column_slug: c.column_slug,
    is_private: c.is_private
  });

  const isExprVal = (v: unknown): v is ExprVal =>
    typeof v === "object" && v !== null && "column_slug" in v && "is_droppable" in v;

  const extractNumbers = (items: unknown[], treatMissingAsZero = false): number[] => {
    const out: number[] = [];
    for (const item of items) {
      if (item === null || item === undefined) continue;
      if (typeof item === "number") {
        if (Number.isFinite(item)) out.push(item);
      } else if (isExprVal(item)) {
        if (item.is_excused) continue;
        if (item.score !== null && item.score !== undefined) {
          out.push(item.score);
        } else if (treatMissingAsZero) {
          out.push(0);
        }
      } else if (isDenseMatrix(item)) {
        out.push(...extractNumbers(item.toArray(), treatMissingAsZero));
      } else if (Array.isArray(item)) {
        out.push(...extractNumbers(item, treatMissingAsZero));
      }
    }
    return out;
  };

  const unwrapList = (val: unknown): unknown[] => {
    if (isDenseMatrix(val)) return val.toArray();
    if (Array.isArray(val)) return val;
    return [val];
  };

  const imports: Record<string, (...args: never[]) => unknown> = {
    gradebook_columns: ((pattern: string) => {
      const matched = cells.filter((c) => minimatch(c.column_slug, pattern)).map(toExprVal);
      for (const m of matched) {
        if (!m.is_excused && (m.is_missing || m.score === null)) {
          missingColumns.add(m.column_slug);
        }
      }
      if (!pattern.includes("*") && !pattern.includes("?") && matched.length === 1) {
        return matched[0];
      }
      return matched;
    }) as (...args: never[]) => unknown,
    mean: ((...args: unknown[]) => {
      const vals = extractNumbers(args, true);
      if (vals.length === 0) return 0;
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    }) as (...args: never[]) => unknown,
    sum: ((...args: unknown[]) => {
      const vals = extractNumbers(args, true);
      return vals.reduce((a, b) => a + b, 0);
    }) as (...args: never[]) => unknown,
    max: ((...args: unknown[]) => {
      const vals = extractNumbers(args, false);
      return vals.length === 0 ? undefined : Math.max(...vals);
    }) as (...args: never[]) => unknown,
    min: ((...args: unknown[]) => {
      const vals = extractNumbers(args, false);
      return vals.length === 0 ? undefined : Math.min(...vals);
    }) as (...args: never[]) => unknown,
    drop_lowest: ((values: unknown, count: number) => {
      const list = unwrapList(values);
      const droppable: { idx: number; score: number }[] = [];
      list.forEach((item, idx) => {
        if (isExprVal(item)) {
          if (item.is_droppable && !item.is_excused) {
            droppable.push({ idx, score: item.score ?? 0 });
          }
        } else if (typeof item === "number") {
          droppable.push({ idx, score: item });
        }
      });
      droppable.sort((a, b) => a.score - b.score);
      const dropped = new Set(droppable.slice(0, Math.max(0, count)).map((d) => d.idx));
      return list.filter((_, idx) => !dropped.has(idx));
    }) as (...args: never[]) => unknown,
    case_when: ((cases: unknown) => {
      const rows = unwrapList(cases);
      for (const row of rows) {
        const pair = unwrapList(row);
        if (pair.length >= 2 && Boolean(pair[0])) {
          return pair[1];
        }
      }
      return undefined;
    }) as (...args: never[]) => unknown
  };

  for (const fnName of SECURITY_FUNCTIONS) {
    imports[fnName] = () => {
      throw new Error(`${fnName} is not allowed`);
    };
  }

  math.import(imports, { override: true });

  const fullExpr = expressionPrefix?.trim() ? `${expressionPrefix}\n${normalized}` : normalized;
  try {
    const raw = safeParse(fullExpr).compile().evaluate({});
    let value: unknown = raw;
    if (raw && typeof raw === "object" && "entries" in raw && Array.isArray((raw as { entries: unknown[] }).entries)) {
      const entries = (raw as { entries: unknown[] }).entries;
      value = entries[entries.length - 1];
    }
    if (isExprVal(value)) {
      value = value.score;
    }
    if (value === undefined || value === null) {
      return { score: null, missing_columns: Array.from(missingColumns).sort(), error: null };
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return { score: value, missing_columns: Array.from(missingColumns).sort(), error: null };
    }
    return {
      score: null,
      missing_columns: Array.from(missingColumns).sort(),
      error: `Expression evaluated to non-numeric value: ${String(value)}`
    };
  } catch (err) {
    return {
      score: null,
      missing_columns: Array.from(missingColumns).sort(),
      error: err instanceof Error ? err.message : String(err)
    };
  }
}
