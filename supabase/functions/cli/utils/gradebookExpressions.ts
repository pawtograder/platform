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

import {
  all,
  create,
  isDenseMatrix,
  type ConstantNode,
  type FunctionAssignmentNode,
  type FunctionNode,
  type MathNode,
  type Matrix,
  type SymbolNode
} from "mathjs";
import { minimatch } from "minimatch";
import {
  assignmentDependencyValues,
  createScoreExpressionEvaluator,
  evaluateScoreExpressionForRow,
  gradebookColumnDependencyValue,
  type AssignmentReviewsByRoundRow,
  type LineTraceEntry,
  type ResolvedDependencyValue
} from "../../gradebook-column-recalculate/expression/rowEvaluation.ts";
import { VALID_GRADING_POLICY_MODES } from "../../gradebook-column-recalculate/expression/commonMathFunctions.ts";
import type { IncompleteValuesAdvice } from "../../gradebook-column-recalculate/expression/shared.ts";
import {
  collectGradingPolicyPatterns,
  expandSlugPatterns,
  policyNumericRankToGrade,
  type GradebookGradingPolicyV1,
  type GradingPolicyTopic
} from "./gradebookPolicySolver.ts";

export type { LineTraceEntry };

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
  topic_id?: number | null;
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
  /** The column's max_score; production reads a null max_score as 0. */
  max_score: number;
  score: number | null;
  score_override: number | null;
  is_missing: boolean;
  is_excused: boolean;
  is_droppable: boolean;
  is_private: boolean;
  is_locked?: boolean;
  closes_at?: string | null;
  instructor_only?: boolean;
  optional_for_completeness?: boolean;
  incomplete_values?: IncompleteValuesAdvice | null;
}

export interface ExpressionEvalResult {
  score: number | null;
  missing_columns: string[];
  incomplete_values?: IncompleteValuesAdvice | null;
  error: string | null;
  line_results?: LineTraceEntry[];
}

export interface StudentEvalOptions {
  class_id?: number;
  student_id?: string;
  is_private?: boolean;
  include_trace?: boolean;
  /** Optional timestamp (ms) used to evaluate `closes_at` deadlines. Default: Date.now(). */
  nowMs?: number;
  /** Optional hook wired when evaluating expressions that call `grading_policy(...)`. */
  evaluateGradingPolicy?: (mode: string) => number | undefined;
  /** Rows of `submissions_with_reviews_by_round_for_assignment` for this student. */
  assignmentRows?: AssignmentReviewsByRoundRow[];
  /** Assignments an `assignments("...*")` glob may expand to. */
  assignments?: AssignmentDependencyCandidate[];
}

export type TopicForDependencyExpansion =
  | GradingPolicyTopic
  | {
      standing_rule: string | null;
      standing_column_slug: string;
      attempt_slugs: string[];
    };

export interface DependencyValidationOptions {
  gradingPolicy?: GradebookGradingPolicyV1 | null;
  topics?: readonly TopicForDependencyExpansion[];
}

/** Functions blocked in previews on top of the production guards (import, createUnit, reviver, resolve). */
const PREVIEW_BLOCKED_FUNCTIONS = ["evaluate", "parse", "simplify", "derivative"] as const;

function createBaseMath() {
  return create(all, {});
}

function createRenderMath(gradingPolicy?: GradebookGradingPolicyV1 | null) {
  const math = createBaseMath();
  const safeParse = math.parse.bind(math);
  const imports: Record<string, (...args: never[]) => unknown> = {};

  imports["letter"] = ((score: number | undefined, max_score: number | undefined) => {
    if (score === undefined || score === null) return "(N/A)";
    const normalizedScore = 100 * (score / (max_score ?? 100));
    const letter = LETTER_BREAKPOINTS.find((b) => normalizedScore >= b.score);
    return letter ? letter.letter : "F";
  }) as (...args: never[]) => unknown;

  imports["grading_policy_label"] = ((score: number | undefined) => {
    if (score === undefined || score === null) return "(N/A)";
    return policyNumericRankToGrade(gradingPolicy, score);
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

interface ParsedExpressionWithPrefix {
  exprNode: MathNode;
  helperDefs: Map<string, MathNode[]>;
  eagerNodes: MathNode[];
}

function parseExpressionWithPrefix(
  normalizedExpr: string,
  expressionPrefix?: string | null
): { parsed: ParsedExpressionWithPrefix; parseError: null } | { parsed: null; parseError: string } {
  const math = createBaseMath();
  const helperDefs = new Map<string, MathNode[]>();
  const eagerNodes: MathNode[] = [];

  const trimmedPrefix = (expressionPrefix ?? "").trim();
  if (trimmedPrefix) {
    let prefixNode: MathNode;
    try {
      prefixNode = math.parse(trimmedPrefix);
    } catch (err) {
      return {
        parsed: null,
        parseError: `Gradebook expression prefix error: ${err instanceof Error ? err.message : String(err)}`
      };
    }
    const prefixAny = prefixNode as unknown as {
      type?: string;
      blocks?: Array<{ node: MathNode }>;
    };
    const topLevelNodes =
      prefixAny.type === "BlockNode" && Array.isArray(prefixAny.blocks)
        ? prefixAny.blocks.map((b) => b.node)
        : [prefixNode];
    for (const stmt of topLevelNodes) {
      if (stmt.type === "FunctionAssignmentNode") {
        const fnDef = stmt as FunctionAssignmentNode;
        const list = helperDefs.get(fnDef.name) ?? [];
        // Keep the full FunctionAssignmentNode so its parameter names shadow
        // outer prefix helper names while traversing its body.
        list.push(fnDef);
        helperDefs.set(fnDef.name, list);
      } else {
        eagerNodes.push(stmt);
      }
    }
  }

  let exprNode: MathNode;
  try {
    exprNode = math.parse(normalizedExpr);
  } catch (err) {
    return {
      parsed: null,
      parseError: err instanceof Error ? err.message : String(err)
    };
  }

  return { parsed: { exprNode, helperDefs, eagerNodes }, parseError: null };
}

/**
 * Walk the AST of `parsed.exprNode`, all eager prefix statements, and ONLY the prefix
 * helper definitions reachable (directly or transitively) from them, respecting local
 * parameter and assignment shadowing (mirroring `lib/gradebookExpressionDependencies.ts`).
 *
 * `onFunctionCall` returns `true` when it handles a built-in function call itself (skipping
 * helper-definition lookup and default argument traversal; it may invoke `walkChild` for any
 * remaining arguments it wants walked).
 */
function walkReachableExpressionAst(
  parsed: ParsedExpressionWithPrefix,
  onFunctionCall: (
    fnNode: FunctionNode,
    functionName: string,
    shadowed: ReadonlySet<string>,
    walkChild: (child: MathNode, childShadowed: ReadonlySet<string>) => void
  ) => boolean
): void {
  const { exprNode, helperDefs, eagerNodes } = parsed;
  const visitedHelpers = new Set<string>();
  const queue: MathNode[] = [exprNode, ...eagerNodes];

  const walkNode = (node: MathNode, shadowed: ReadonlySet<string>): void => {
    if (node.type === "FunctionAssignmentNode") {
      const fnDef = node as FunctionAssignmentNode;
      const nextShadowed = new Set(shadowed);
      const rawParams = (fnDef as unknown as { params?: Array<string | { name?: string }> }).params ?? [];
      for (const p of rawParams) {
        const paramName = typeof p === "string" ? p : p?.name;
        if (paramName) nextShadowed.add(paramName);
      }
      walkNode(fnDef.expr, nextShadowed);
      return;
    }
    if (node.type === "BlockNode") {
      const blocks = (node as unknown as { blocks?: Array<{ node: MathNode }> }).blocks ?? [];
      const blockShadowed = new Set(shadowed);
      for (const block of blocks) {
        const stmt = block.node;
        walkNode(stmt, blockShadowed);
        if (stmt.type === "AssignmentNode") {
          const obj = (stmt as unknown as { object?: MathNode }).object;
          if (obj?.type === "SymbolNode") {
            blockShadowed.add((obj as SymbolNode).name);
          }
        } else if (stmt.type === "FunctionAssignmentNode") {
          blockShadowed.add((stmt as FunctionAssignmentNode).name);
        }
      }
      return;
    }
    if (node.type === "AssignmentNode") {
      const assign = node as unknown as { value?: MathNode; index?: MathNode };
      if (assign.index) walkNode(assign.index, shadowed);
      if (assign.value) walkNode(assign.value, shadowed);
      return;
    }
    if (node.type === "FunctionNode") {
      const fnNode = node as FunctionNode;
      const functionName = fnNode.fn?.name;
      if (typeof functionName === "string") {
        if (onFunctionCall(fnNode, functionName, shadowed, walkNode)) {
          return;
        }
        if (!shadowed.has(functionName) && helperDefs.has(functionName) && !visitedHelpers.has(functionName)) {
          visitedHelpers.add(functionName);
          queue.push(...helperDefs.get(functionName)!);
        }
      } else if (fnNode.fn) {
        walkNode(fnNode.fn, shadowed);
      }
      for (const arg of fnNode.args) {
        walkNode(arg, shadowed);
      }
      return;
    }
    // Also follow prefix helpers passed by value as callbacks (e.g. `countif(cols, passes)`),
    // unless shadowed by a local parameter or assignment binding.
    if (node.type === "SymbolNode") {
      const symName = (node as SymbolNode).name;
      if (!shadowed.has(symName) && helperDefs.has(symName) && !visitedHelpers.has(symName)) {
        visitedHelpers.add(symName);
        queue.push(...helperDefs.get(symName)!);
      }
      return;
    }
    (node as unknown as { forEach?: (cb: (child: MathNode) => void) => void }).forEach?.((child: MathNode) => {
      walkNode(child, shadowed);
    });
  };

  while (queue.length > 0) {
    walkNode(queue.shift()!, new Set());
  }
}

/**
 * Return true iff `expr` invokes `grading_policy(...)` directly, through an eager statement
 * in `expressionPrefix`, or transitively through a reachable prefix helper function.
 */
export function expressionUsesGradingPolicy(
  expr: string | null | undefined,
  expressionPrefix?: string | null
): boolean {
  const normalized = normalizeExpression(expr);
  if (normalized === null) return false;
  const parsedRes = parseExpressionWithPrefix(normalized, expressionPrefix);
  if (parsedRes.parseError !== null) {
    return /\bgrading_policy\s*\(/.test(normalized);
  }
  let usesPolicy = false;
  walkReachableExpressionAst(parsedRes.parsed, (_fnNode, functionName, shadowed) => {
    if (functionName === "grading_policy" && !shadowed.has("grading_policy")) {
      usesPolicy = true;
      return true;
    }
    return false;
  });
  return usesPolicy;
}

/**
 * Parse a score expression, resolve all `gradebook_columns("...")` and
 * `assignments("...")` glob dependencies against the class's current columns
 * and assignments, and detect dependency cycles.
 *
 * Only prefix helper functions actually invoked (directly or transitively) by the
 * column's expression or eager prefix statements contribute dependencies, so an
 * unused prefix helper referencing `grading_policy()` or `gradebook_columns(...)`
 * does not create false dependencies or self-cycles on unrelated columns.
 *
 * Pass `currentColumnId = -1` when validating a brand-new column.
 */
export function extractAndValidateDependencies(
  expr: string | null | undefined,
  currentColumnId: number,
  columns: ColumnDependencyCandidate[],
  assignments: AssignmentDependencyCandidate[],
  expressionPrefix?: string | null,
  options?: DependencyValidationOptions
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

  const parsedRes = parseExpressionWithPrefix(normalized, expressionPrefix);
  if (parsedRes.parseError !== null) {
    return {
      valid: false,
      dependencies: null,
      parseError: parsedRes.parseError,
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
  const columnBySlug = new Map(columns.map((c) => [c.slug, c]));

  walkReachableExpressionAst(parsedRes.parsed, (fnNode, functionName, shadowed, walkChild) => {
    if (functionName === "grading_policy" && !shadowed.has("grading_policy")) {
      if (fnNode.args.length > 1) {
        dependencyErrors.push("grading_policy() accepts at most one optional mode argument");
        return true;
      }
      if (fnNode.args.length === 1) {
        const arg0 = fnNode.args[0];
        const modeVal: unknown = arg0?.type === "ConstantNode" ? (arg0 as ConstantNode).value : undefined;
        if (typeof modeVal !== "string" || !(VALID_GRADING_POLICY_MODES as readonly string[]).includes(modeVal)) {
          dependencyErrors.push(`grading_policy() mode must be one of: ${VALID_GRADING_POLICY_MODES.join(", ")}`);
          return true;
        }
      }
      const policy = options?.gradingPolicy;
      if (!policy) {
        dependencyErrors.push("grading_policy() requires a grading policy to be configured on this gradebook");
        return true;
      }
      const patterns = collectGradingPolicyPatterns(policy);
      const { slugs } = expandSlugPatterns(
        patterns,
        columns.map((c) => c.slug)
      );
      const matchedSet = new Set(slugs);
      // Include attempt columns of any referenced best-of topic standing so recalculation runs them first.
      for (const topic of options?.topics ?? []) {
        if ("standing_column_slug" in topic) {
          if (matchedSet.has(topic.standing_column_slug)) {
            for (const aSlug of topic.attempt_slugs) matchedSet.add(aSlug);
          }
        } else if (topic.standing_column_id != null) {
          const standing = columns.find((c) => c.id === topic.standing_column_id);
          if (standing && matchedSet.has(standing.slug)) {
            for (const col of columns as Array<ColumnDependencyCandidate & { topic_id?: number | null }>) {
              if (col.topic_id === topic.id) matchedSet.add(col.slug);
            }
          }
        }
      }
      for (const slug of matchedSet) {
        const col = columnBySlug.get(slug);
        if (!col) continue;
        colDeps.add(col.id);
        matchedColSlugs.add(col.slug);
      }
      return true;
    }
    if ((functionName !== "gradebook_columns" && functionName !== "assignments") || shadowed.has(functionName)) {
      return false;
    }

    // Dependencies are resolved statically from the first argument, so anything other than a
    // string literal (a variable, a computed string, a number) would record no dependency and
    // evaluate against nothing. Reject it rather than persist an expression without its deps.
    const firstArg = fnNode.args?.[0];
    const literal: unknown = firstArg?.type === "ConstantNode" ? (firstArg as ConstantNode).value : undefined;
    if (typeof literal !== "string") {
      const shown = firstArg ? firstArg.toString() : "";
      dependencyErrors.push(
        `${functionName}(${shown}) must name its dependency with a string literal slug or glob, e.g. ${functionName}("hw-*")`
      );
      return true;
    }
    const pattern = literal;

    // Evaluation expands a key only when it contains `*` (instrumentScoreExpression); any other
    // key, including one with `?`, `[...]` or `{...}`, is looked up as an exact slug. Match the
    // same way so a slug such as "quiz-?" can be referenced, and a pattern-looking key that names
    // no column fails with "matched no".
    const isGlob = pattern.includes("*");
    const matches = (slug: string) => (isGlob ? minimatch(slug, pattern) : slug === pattern);

    if (functionName === "gradebook_columns") {
      const matching = columns.filter((c) => matches(c.slug));
      if (matching.length === 0) {
        dependencyErrors.push(`Invalid dependency: "${pattern}" matched no gradebook_columns`);
      } else {
        for (const m of matching) {
          colDeps.add(m.id);
          matchedColSlugs.add(m.slug);
        }
      }
    } else {
      const matching = assignments.filter((a) => a.slug !== null && matches(a.slug));
      if (matching.length === 0) {
        dependencyErrors.push(`Invalid dependency: "${pattern}" matched no assignments`);
      } else {
        for (const m of matching) {
          assignDeps.add(m.id);
          if (m.slug) matchedAssignSlugs.add(m.slug);
        }
      }
    }
    // Walk any remaining arguments (e.g. an optional review-round expression) so nested
    // dependencies or helper references inside them are not missed.
    for (const extraArg of fnNode.args.slice(1)) {
      walkChild(extraArg, shadowed);
    }
    return true;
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
  expressionPrefix?: string | null,
  gradingPolicy?: GradebookGradingPolicyV1 | null
): (cell: RenderCellInput) => string {
  const { parse } = createRenderMath(gradingPolicy);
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

export interface RenderEvalResult {
  rendered: string;
  error: string | null;
}

/**
 * Compile a render expression once, returning both the rendered string and any
 * runtime evaluation error (for simulation & testing workflows that must fail on
 * render errors instead of silently printing an error placeholder).
 */
export function compileRenderExpressionWithResult(
  renderExpr: string,
  expressionPrefix?: string | null,
  gradingPolicy?: GradebookGradingPolicyV1 | null
): (cell: RenderCellInput) => RenderEvalResult {
  const normalized = normalizeExpression(renderExpr);
  if (normalized === null) {
    return (cell) => ({
      rendered:
        cell.score_override !== null ? String(cell.score_override) : cell.score !== null ? String(cell.score) : "",
      error: null
    });
  }

  const { parse } = createRenderMath(gradingPolicy);
  const fullExpr = expressionPrefix?.trim() ? `${expressionPrefix}\n${normalized}` : normalized;
  let compiled: { evaluate: (scope: Record<string, unknown>) => unknown };
  try {
    compiled = parse(fullExpr).compile();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return () => ({ rendered: "Expression parse error", error: `Render parse error: ${msg}` });
  }

  const cache = new Map<string, RenderEvalResult>();
  return (cell: RenderCellInput): RenderEvalResult => {
    if (cell.is_missing) return { rendered: "Missing", error: null };
    const effective = cell.score_override ?? cell.score;
    if (effective === null || effective === undefined) return { rendered: "-", error: null };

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
      const out: RenderEvalResult = { rendered: str, error: null };
      if (cache.size >= MAX_RENDER_CACHE_ENTRIES) {
        cache.clear();
      }
      cache.set(key, out);
      return out;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { rendered: "Expression evaluation error", error: `Render evaluation error: ${msg}` };
    }
  };
}

export interface CompiledStudentExpressionEvaluator {
  evaluate: (cells: StudentCellForEval[], options?: StudentEvalOptions) => ExpressionEvalResult;
}

/**
 * Compile a score expression once for reuse across many students or synthetic test cases.
 */
export function createStudentExpressionEvaluator(
  expr: string,
  columnSlugs: string[],
  assignments: AssignmentDependencyCandidate[],
  expressionPrefix?: string | null,
  classId = 0
): CompiledStudentExpressionEvaluator {
  const normalized = normalizeExpression(expr);
  if (normalized === null) {
    return {
      evaluate: () => ({ score: null, missing_columns: [], error: null })
    };
  }
  const assignmentSlugById = new Map(assignments.map((a) => [a.id, a.slug]));
  const compiled = createScoreExpressionEvaluator({
    expression: normalized,
    expressionPrefix,
    class_id: classId,
    columnsForExpansion: columnSlugs.map((slug) => ({ slug, class_id: classId })),
    assignmentsForExpansion: assignments.map((a) => ({ slug: a.slug, class_id: classId })),
    blockedFunctions: PREVIEW_BLOCKED_FUNCTIONS
  });

  return {
    evaluate(cells: StudentCellForEval[], options: StudentEvalOptions = {}): ExpressionEvalResult {
      const cid = options.class_id ?? classId;
      const student_id = options.student_id ?? "preview-student";
      const isPrivateCalc = options.is_private ?? true;

      const nowMs = options.nowMs ?? Date.now();
      const columnValues: ResolvedDependencyValue[] = cells.map((c) => ({
        class_id: cid,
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
            incomplete_values: c.incomplete_values ?? null
          },
          {
            slug: c.column_slug,
            max_score: c.max_score,
            optional_for_completeness: c.optional_for_completeness ?? false,
            is_locked: c.is_locked ?? false,
            closes_at: c.closes_at ?? null
          },
          nowMs
        )
      }));
      const assignmentValues = (options.assignmentRows ?? [])
        .filter((r) => r.student_private_profile_id === student_id)
        .flatMap((r) => assignmentDependencyValues({ ...r, class_id: cid }, assignmentSlugById.get(r.assignment_id)));

      const res = compiled.evaluate({
        student_id,
        is_private_calculation: isPrivateCalc,
        columnValues,
        assignmentValues,
        includeTrace: options.include_trace,
        evaluateGradingPolicy: options.evaluateGradingPolicy
      });
      const missing = res.incomplete_values?.missing?.gradebook_columns ?? [];
      return {
        score: res.score,
        missing_columns: Array.from(new Set(missing)).sort(),
        ...(res.incomplete_values ? { incomplete_values: res.incomplete_values } : {}),
        error: res.error,
        ...(res.line_results ? { line_results: res.line_results } : {})
      };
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
  const isPrivateCalc = options.is_private ?? true;

  const nowMs = options.nowMs ?? Date.now();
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
        incomplete_values: c.incomplete_values ?? null
      },
      {
        slug: c.column_slug,
        max_score: c.max_score,
        optional_for_completeness: c.optional_for_completeness ?? false,
        is_locked: c.is_locked ?? false,
        closes_at: c.closes_at ?? null
      },
      nowMs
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
    is_private_calculation: isPrivateCalc,
    columnValues,
    assignmentValues,
    columnsForExpansion: cells.map((c) => ({ slug: c.column_slug, class_id })),
    assignmentsForExpansion: (options.assignments ?? []).map((a) => ({ slug: a.slug, class_id })),
    blockedFunctions: PREVIEW_BLOCKED_FUNCTIONS,
    includeTrace: options.include_trace,
    evaluateGradingPolicy: options.evaluateGradingPolicy
  });
  const missing = res.incomplete_values?.missing?.gradebook_columns ?? [];
  return {
    score: res.score,
    missing_columns: Array.from(new Set(missing)).sort(),
    ...(res.incomplete_values ? { incomplete_values: res.incomplete_values } : {}),
    error: res.error,
    ...(res.line_results ? { line_results: res.line_results } : {})
  };
}
