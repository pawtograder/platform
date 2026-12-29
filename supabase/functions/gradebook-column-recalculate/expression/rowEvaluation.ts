/**
 * Pure pieces of the production gradebook score evaluator.
 *
 * `DependencySource.ts` and `GradebookProcessor.ts` (the recalc edge function) build on these,
 * and so does the CLI's `gradebook columns validate-expression` preview. The preview therefore
 * evaluates with the same expression rewrite, the same dependency values and the same math
 * functions (`mean` weighting, `drop_lowest` eligibility, ...) as the recalculation.
 *
 * This module imports only `mathjs`, `minimatch` and the other pure expression modules, so
 * both Deno and Jest can load it.
 */

import {
  all,
  create,
  isDenseMatrix,
  type ConstantNode,
  type FunctionNode,
  type MathJsInstance,
  type MathNode,
  type Matrix
} from "mathjs";
import { minimatch } from "minimatch";
import { addCommonExpressionFunctions, COMMON_CONTEXT_FUNCTIONS, extractFinalScore } from "./commonMathFunctions.ts";
import {
  assignmentRoundReleased,
  cellReleasedToStudent,
  pushMissingDependenciesToContext,
  type IncompleteValuesAdvice
} from "./shared.ts";

/**
 * Functions that resolve a key to dependency values, and so get the evaluation `context` injected
 * as their first argument. `assignment_released` takes a literal slug only: there is no expander
 * registered under its name, so a `*` in its key is never expanded.
 */
export const DEPENDENCY_FUNCTIONS: readonly string[] = ["assignments", "gradebook_columns", "assignment_released"];

/** A dependency value for one student, one key, and one privacy side. */
export type ResolvedDependencyValue = {
  class_id: number;
  key: string | string[];
  student_id: string;
  value: unknown;
  is_private: boolean;
  /** True when the gradebook column is staff-only until released (student view frozen after release). */
  instructor_only?: boolean;
};

type KeyExpander = { expandKey: (params: { key: string; class_id: number }) => string[] };

/**
 * Rewrite a parsed score expression the way the recalculation does before compiling it:
 * context functions and dependency functions get the evaluation `context` as their first
 * argument, and a dependency key containing `*` is expanded into an array of concrete keys
 * using the dependency sources attached to `math` as `_batchDependencySourceMap`.
 */
export function instrumentScoreExpression(math: MathJsInstance, expr: MathNode, class_id: number): MathNode {
  const contextFunctions: readonly string[] = COMMON_CONTEXT_FUNCTIONS;
  return expr.transform((node: MathNode) => {
    if (node.type === "FunctionNode") {
      const fn = node as FunctionNode;
      if (contextFunctions.includes(fn.fn.name)) {
        const newArgs: MathNode[] = [];
        newArgs.push(new math.SymbolNode("context"));
        newArgs.push(...fn.args);
        fn.args = newArgs;
        return node;
      }
      if (DEPENDENCY_FUNCTIONS.includes(fn.fn.name) && fn.args.length > 0) {
        const argType = fn.args[0].type;
        const newArgs: MathNode[] = [];
        newArgs.push(new math.SymbolNode("context"));
        if (argType === "ConstantNode") {
          const argVal = (fn.args[0] as ConstantNode).value;
          if (typeof argVal === "string" && (argVal as string).includes("*")) {
            const batchDependencySourceMap = (math as unknown as Record<string, unknown>)._batchDependencySourceMap as
              | Record<string, KeyExpander>
              | undefined;
            if (batchDependencySourceMap && batchDependencySourceMap[fn.fn.name]) {
              const dependencySource = batchDependencySourceMap[fn.fn.name];
              const expandedKeys = dependencySource.expandKey({ key: argVal, class_id });
              newArgs.push(new math.ArrayNode(expandedKeys.map((key: string) => new math.ConstantNode(key))));
              // Keep any arguments after the key, such as the review round in
              // assignments("lab-*", "self-review").
              newArgs.push(...fn.args.slice(1));
            } else {
              newArgs.push(...fn.args);
            }
          } else {
            newArgs.push(...fn.args);
          }
        } else {
          newArgs.push(...fn.args);
        }
        fn.args = newArgs;
      }
    }
    return node;
  });
}

/**
 * Pick the value for `key` (or each key of an array/matrix of keys) from one student's resolved
 * dependency values. Instructor-only columns always read the private row; everything else reads
 * the row whose privacy matches the calculation.
 */
export function selectDependencyValue(
  studentValues: readonly ResolvedDependencyValue[] | undefined,
  key: string | string[] | Matrix<string>,
  class_id: number,
  is_private_calculation: boolean
): unknown {
  const matchOne = (k: string) =>
    studentValues?.find((value) => {
      if (value.key !== k || value.class_id !== class_id) return false;
      if (value.instructor_only) {
        return value.is_private === true;
      }
      return value.is_private === is_private_calculation;
    })?.value;
  if (typeof key === "object") {
    if (Array.isArray(key)) {
      return key.map((k) => matchOne(k as string));
    }
    if (isDenseMatrix(key)) {
      return (key as Matrix<string>).toArray().map((k) => matchOne(k as string));
    }
    throw new Error(`Unsupported key type: ${typeof key}`);
  }
  return matchOne(key);
}

/** The value a `gradebook_columns(...)` call yields for one stored cell. */
export function gradebookColumnDependencyValue<
  T extends {
    score: number | null;
    score_override: number | null;
    is_missing?: boolean | null;
    is_excused?: boolean | null;
    released?: boolean | null;
  }
>(
  studentRecord: T,
  column:
    | {
        slug: string;
        max_score: number | null;
        optional_for_completeness?: boolean | null;
        is_locked?: boolean | null;
        closes_at?: string | null;
        score_expression?: string | null;
        instructor_only?: boolean | null;
      }
    | undefined,
  nowMs: number = Date.now()
): Omit<T, "score" | "is_missing"> & {
  score: number | null;
  is_missing: boolean;
  is_closed: boolean;
  max_score: number;
  column_slug: string;
  optional_for_completeness: boolean;
  is_released: boolean;
} {
  const effectiveScore = studentRecord.score_override ?? studentRecord.score ?? null;
  const closesMs = column?.closes_at ? Date.parse(column.closes_at) : Number.NaN;
  const isClosed = Boolean(column?.is_locked) || (Number.isFinite(closesMs) && nowMs >= closesMs);
  const isMissing =
    Boolean(studentRecord.is_missing) || (isClosed && effectiveScore === null && !studentRecord.is_excused);
  return {
    ...studentRecord,
    score: effectiveScore,
    is_missing: isMissing,
    is_closed: isClosed,
    max_score: column?.max_score ?? 0,
    column_slug: column?.slug ?? "unknown",
    optional_for_completeness: column?.optional_for_completeness ?? false,
    is_released: cellReleasedToStudent(studentRecord.released, column)
  };
}

/** One row of `submissions_with_reviews_by_round_for_assignment`, as the assignment source reads it. */
export type AssignmentReviewsByRoundRow = {
  assignment_id: number;
  class_id: number;
  student_private_profile_id: string;
  assignment_slug: string | null;
  scores_by_round_private: Record<string, number | null> | null;
  scores_by_round_public: Record<string, number | null> | null;
  individual_scores: Partial<Record<string, number>> | null;
  per_student_grading_totals: Partial<Record<string, number>> | null;
};

/** Per-round scores (private and public) that `assignments(...)` reads for one submission row. */
export function assignmentScoresByRound(row: AssignmentReviewsByRoundRow): {
  privateByRound: Record<string, number | undefined>;
  publicByRound: Record<string, number | undefined>;
} {
  const privateByRound: Record<string, number | undefined> = {};
  const publicByRound: Record<string, number | undefined> = {};
  if (row.scores_by_round_private) {
    for (const [round, score] of Object.entries(row.scores_by_round_private)) {
      privateByRound[round] = score === null ? undefined : (score as number);
    }
  }
  if (row.scores_by_round_public) {
    for (const [round, score] of Object.entries(row.scores_by_round_public)) {
      publicByRound[round] = score === null ? undefined : (score as number);
    }
  }
  // Prefer per_student_grading_totals (shared hand + autograde + tweak + individual slice).
  // Else fall back to individual_scores (legacy slice only) when present.
  // Other rounds get their per-student scores directly from the view. These two maps
  // come from submissions.grading_review_id and supply the legacy grading-review fallback.
  const profileId = row.student_private_profile_id;
  const combined = row.per_student_grading_totals?.[profileId];
  if (combined !== undefined && combined !== null) {
    const studentScore = Number(combined);
    if (!Number.isNaN(studentScore)) {
      privateByRound["grading-review"] = studentScore;
      if (publicByRound["grading-review"] !== undefined) {
        publicByRound["grading-review"] = studentScore;
      }
    }
  } else if (row.individual_scores && profileId in row.individual_scores) {
    const raw = row.individual_scores[profileId];
    const studentScore = raw !== undefined && raw !== null ? Number(raw) : NaN;
    if (!Number.isNaN(studentScore)) {
      privateByRound["grading-review"] = studentScore;
      if (publicByRound["grading-review"] !== undefined) {
        publicByRound["grading-review"] = studentScore;
      }
    }
  }
  return { privateByRound, publicByRound };
}

/** The resolved private and public values for one submission row. */
export function assignmentDependencyValues(
  row: AssignmentReviewsByRoundRow,
  fallbackSlug: string | null | undefined
): ResolvedDependencyValue[] {
  const slug = row.assignment_slug ?? fallbackSlug ?? "";
  const { privateByRound, publicByRound } = assignmentScoresByRound(row);
  return [
    {
      key: slug,
      student_id: row.student_private_profile_id,
      value: privateByRound,
      class_id: row.class_id,
      is_private: true
    },
    {
      key: slug,
      student_id: row.student_private_profile_id,
      value: publicByRound,
      class_id: row.class_id,
      is_private: false
    }
  ];
}

/** The review round named by the optional argument after the key, defaulting to `grading-review`. */
function requestedReviewRound(args: unknown[] | undefined): string {
  return args && typeof args[0] === "string" ? args[0] : "grading-review";
}

/** `assignments(...)` result for one resolved value: the score of `requestedRound` (default `grading-review`). */
export function assignmentRoundValue(val: unknown, args: unknown[] | undefined): number | undefined {
  const requestedRound = requestedReviewRound(args);
  if (val === null || val === undefined) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "object" && val !== null && requestedRound in (val as Record<string, unknown>)) {
    const v = (val as Record<string, unknown>)[requestedRound];
    return v === undefined || v === null ? undefined : (v as number);
  }
  return undefined;
}

/**
 * `assignment_released(key, round?)` for one student: whether the student can see that round of
 * the assignment, true exactly when its public (student-visible) score is present. It reads the
 * public value whichever side is being calculated, so the staff calculation and the student
 * calculation take the same branch.
 */
export function assignmentReleasedResult(
  studentValues: readonly ResolvedDependencyValue[] | undefined,
  key: string | string[] | Matrix<string>,
  class_id: number,
  args: unknown[] | undefined
): boolean | boolean[] {
  const round = requestedReviewRound(args);
  const publicValues = selectDependencyValue(studentValues, key, class_id, false);
  const released = (value: unknown) =>
    assignmentRoundReleased(value as Record<string, number | undefined> | undefined, round);
  return Array.isArray(publicValues) ? publicValues.map(released) : released(publicValues);
}

export type RowEvaluationContext = {
  student_id: string;
  is_private_calculation: boolean;
  incomplete_values: IncompleteValuesAdvice | null;
  incomplete_values_policy: "assume_max" | "assume_zero" | "report_only";
  class_id: number;
  evaluateGradingPolicy?: (mode: string) => number | undefined;
  scope?: unknown;
};

export type LineTraceEntry =
  | { line: number; source: string; kind: "value"; display: string }
  | { line: number; source: string; kind: "continuation" }
  | { line: number; source: string; kind: "blank" }
  | { line: number; source: string; kind: "error"; error: string };

export type ScoreExpressionRowInput = {
  /** The column's score expression (without the gradebook prefix). */
  expression: string;
  /** The gradebook's expression_prefix, if any. */
  expressionPrefix?: string | null;
  class_id: number;
  student_id: string;
  is_private_calculation: boolean;
  /** Resolved `gradebook_columns` values for this student (see `gradebookColumnDependencyValue`). */
  columnValues: ResolvedDependencyValue[];
  /** Resolved `assignments` values for this student (see `assignmentDependencyValues`). */
  assignmentValues: ResolvedDependencyValue[];
  /** Gradebook columns a `*` glob may expand to. */
  columnsForExpansion: { slug: string; class_id: number }[];
  /** Assignments a `*` glob may expand to. */
  assignmentsForExpansion: { slug: string | null; class_id: number }[];
  /** Extra function names to block, on top of the production security guards. */
  blockedFunctions?: readonly string[];
  /** When true, evaluate statements one-by-one and return per-line trace annotations. */
  includeTrace?: boolean;
  /** Optional evaluator hook for `grading_policy(...)` calls in score expressions. */
  evaluateGradingPolicy?: (mode: string) => number | undefined;
};

export type ScoreExpressionRowResult = {
  score: number | null;
  incomplete_values: IncompleteValuesAdvice | null;
  error: string | null;
  line_results?: LineTraceEntry[];
};

function maybeUnwrapMatrix(value: unknown): unknown {
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.toArray === "function") {
      try {
        return (obj.toArray as () => unknown)();
      } catch {
        /* fall through */
      }
    }
  }
  return value;
}

/** Short, safe stringification for per-line traces (mirrors `lib/gradebookExpressionTester.ts`). */
export function formatValueForTrace(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return String(value);
    if (Number.isInteger(value)) return value.toString();
    return Number(value.toFixed(4)).toString();
  }
  if (typeof value === "string") {
    if (value.length > 40) return JSON.stringify(value.slice(0, 37) + "…");
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  const unwrapped = maybeUnwrapMatrix(value);
  if (Array.isArray(unwrapped)) {
    if (unwrapped.length === 0) return "[]";
    if (unwrapped.length > 4) {
      return `[${unwrapped.slice(0, 4).map(formatValueForTrace).join(", ")}, … ${unwrapped.length - 4} more]`;
    }
    return `[${unwrapped.map(formatValueForTrace).join(", ")}]`;
  }
  if (typeof unwrapped === "object" && unwrapped !== null) {
    const obj = unwrapped as Record<string, unknown>;
    if ("score" in obj && "column_slug" in obj) {
      const scoreStr = formatValueForTrace(obj["score"]);
      const maxStr = obj["max_score"] !== undefined ? `/${formatValueForTrace(obj["max_score"])}` : "";
      return `${obj["column_slug"]}=${scoreStr}${maxStr}`;
    }
    if ("entries" in obj && Array.isArray(obj["entries"]) && obj["entries"].length > 0) {
      return formatValueForTrace(obj["entries"][obj["entries"].length - 1]);
    }
    try {
      const json = JSON.stringify(unwrapped);
      return json.length <= 80 ? json : json.slice(0, 77) + "…";
    } catch {
      return "[object]";
    }
  }
  return String(unwrapped);
}

const TRAILING_CONTINUATION_OP_RE =
  /(?:==|!=|<=|>=|>>>|<<|>>|\.\*|\.\/|\.\^|[+\-*/%^=,?:<>|&]|\b(?:and|or|xor|not|in|to|mod))$/;

/**
 * In mathjs, `'` is the matrix transpose operator when preceded (optionally across spaces/tabs)
 * by a value-ending token (identifier, number, closing delimiter, or another `'`), and a string
 * delimiter otherwise.
 */
function isTransposeQuote(line: string, index: number): boolean {
  let k = index - 1;
  while (k >= 0 && (line[k] === " " || line[k] === "\t")) {
    k--;
  }
  if (k < 0) return false;
  if (!/[A-Za-z0-9_)\]}']/.test(line[k]!)) return false;
  const wordMatch = line.slice(0, k + 1).match(/([A-Za-z_][A-Za-z0-9_]*)$/);
  if (wordMatch && /^(?:and|or|xor|not|in|to|mod)$/.test(wordMatch[1]!)) return false;
  return true;
}

/**
 * Strip inline `#` comments outside string literals to check whether a line ends
 * with a binary/ternary continuation operator.
 */
function stripTrailingComment(line: string, startInString: boolean, startStringChar: string): string {
  let inStr = startInString;
  let strChar = startStringChar;
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < line.length) {
        out += line[++i]!;
        continue;
      }
      if (ch === strChar) inStr = false;
      continue;
    }
    if (ch === '"' || (ch === "'" && !isTransposeQuote(line, i))) {
      inStr = true;
      strChar = ch;
      out += ch;
      continue;
    }
    if (ch === "#") break;
    out += ch;
  }
  return out;
}

/**
 * Map each 1-indexed line of a multi-statement mathjs expression to the top-level
 * BlockNode statement index(es) that end on that line, handling semicolon-separated
 * statements (`a = 3; b = 5`), parenthesized multiline calls, and trailing binary/
 * ternary operator continuations (`x = 1 +\n2`).
 */
export function mapExpressionLinesToBlocks(
  expression: string
): Array<{ kind: "end"; blockIndices: number[] } | { kind: "mid"; blockIndex: number } | { kind: "blank" }> {
  const lines = expression.split("\n");
  const result: Array<
    { kind: "end"; blockIndices: number[] } | { kind: "mid"; blockIndex: number } | { kind: "blank" }
  > = [];
  let depth = 0;
  let blockIndex = 0;
  let inString = false;
  let stringChar = "";
  let hasPendingToken = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineStartInString = inString;
    const lineStartStringChar = stringChar;
    let hasContentOnLine = false;
    const endedBlocks: number[] = [];

    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (inString) {
        hasContentOnLine = true;
        hasPendingToken = true;
        if (ch === "\\") {
          j++;
          continue;
        }
        if (ch === stringChar) inString = false;
        continue;
      }
      if (ch === '"' || (ch === "'" && !isTransposeQuote(line, j))) {
        inString = true;
        stringChar = ch;
        hasContentOnLine = true;
        hasPendingToken = true;
        continue;
      }
      if (ch === "#") break;
      if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
        hasContentOnLine = true;
        hasPendingToken = true;
        continue;
      }
      if (ch === ")" || ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
        hasContentOnLine = true;
        hasPendingToken = true;
        continue;
      }
      if (/\s/.test(ch)) continue;
      if (ch === ";" && depth === 0) {
        if (hasPendingToken) {
          endedBlocks.push(blockIndex);
          blockIndex++;
          hasPendingToken = false;
        }
        hasContentOnLine = true;
        continue;
      }
      hasContentOnLine = true;
      hasPendingToken = true;
    }

    if (!hasContentOnLine) {
      result.push({ kind: "blank" });
      continue;
    }

    const codeOnly = stripTrailingComment(line, lineStartInString, lineStartStringChar).trimEnd();
    const endsWithContinuation = !inString && TRAILING_CONTINUATION_OP_RE.test(codeOnly);

    if (depth === 0 && !inString && hasPendingToken && !endsWithContinuation) {
      endedBlocks.push(blockIndex);
      blockIndex++;
      hasPendingToken = false;
    }

    if (endedBlocks.length > 0) {
      result.push({ kind: "end", blockIndices: endedBlocks });
    } else {
      result.push({ kind: "mid", blockIndex });
    }
  }
  return result;
}

export type CompiledScoreExpressionConfig = {
  /** The column's score expression (without the gradebook prefix). */
  expression: string;
  /** The gradebook's expression_prefix, if any. */
  expressionPrefix?: string | null;
  class_id: number;
  /** Gradebook columns a `*` glob may expand to. */
  columnsForExpansion: { slug: string; class_id: number }[];
  /** Assignments a `*` glob may expand to. */
  assignmentsForExpansion: { slug: string | null; class_id: number }[];
  /** Extra function names to block, on top of the production security guards. */
  blockedFunctions?: readonly string[];
};

export type CompiledScoreExpressionRowInput = {
  student_id: string;
  is_private_calculation: boolean;
  columnValues: ResolvedDependencyValue[];
  assignmentValues: ResolvedDependencyValue[];
  includeTrace?: boolean;
  evaluateGradingPolicy?: (mode: string) => number | undefined;
};

export interface CompiledScoreExpressionEvaluator {
  evaluate: (row: CompiledScoreExpressionRowInput) => ScoreExpressionRowResult;
}

type BlockEntry = { node: MathNode; visible: boolean };

function extractBlocks(ast: MathNode): BlockEntry[] {
  if (ast.type === "BlockNode" && Array.isArray((ast as unknown as { blocks?: BlockEntry[] }).blocks)) {
    return (ast as unknown as { blocks: BlockEntry[] }).blocks.map((b) => ({
      node: b.node,
      visible: b.visible !== false
    }));
  }
  return [{ node: ast, visible: true }];
}

/**
 * Determine whether evaluating `(expressionPrefix ?? "") + "\n" + scoreExpression` can invoke
 * `grading_policy(...)`, either directly, through an eager prefix statement, or via reachable
 * helper functions defined in `expressionPrefix` or earlier in `scoreExpression`.
 * Unused helper definitions in `expressionPrefix` do not trigger a match.
 */
export function expressionCallsGradingPolicy(
  scoreExpression: string | null | undefined,
  expressionPrefix?: string | null,
  parseFn?: (expr: string) => MathNode
): boolean {
  if (!scoreExpression || !scoreExpression.trim()) return false;
  const prefix = expressionPrefix ?? "";
  if (!scoreExpression.includes("grading_policy") && !prefix.includes("grading_policy")) {
    return false;
  }
  const parse = parseFn ?? create(all, {}).parse;
  const combined = prefix + "\n" + scoreExpression;
  let ast: MathNode;
  try {
    ast = parse(combined);
  } catch {
    return /\bgrading_policy\s*\(/.test(scoreExpression);
  }

  const blocks = extractBlocks(ast);
  type FnDef = { params: Set<string>; expr: MathNode };
  const fnDefs = new Map<string, FnDef>();
  const aliasesToPolicy = new Set<string>();
  const eagerRoots: Array<{ node: MathNode; defs: Map<string, FnDef>; policyAliases: Set<string> }> = [];

  for (const { node } of blocks) {
    if (node.type === "FunctionAssignmentNode") {
      const fnAssign = node as unknown as { name: string; params?: string[]; expr: MathNode };
      fnDefs.set(fnAssign.name, { params: new Set(fnAssign.params ?? []), expr: fnAssign.expr });
      aliasesToPolicy.delete(fnAssign.name);
      continue;
    }
    eagerRoots.push({ node, defs: new Map(fnDefs), policyAliases: new Set(aliasesToPolicy) });
    if (node.type === "AssignmentNode") {
      const assign = node as unknown as { object?: MathNode; value?: MathNode };
      const lhsName = assign.object?.type === "SymbolNode" ? (assign.object as unknown as { name: string }).name : null;
      if (lhsName) {
        const rhsName = assign.value?.type === "SymbolNode" ? (assign.value as unknown as { name: string }).name : null;
        if (rhsName === "grading_policy" || (rhsName && aliasesToPolicy.has(rhsName))) {
          aliasesToPolicy.add(lhsName);
          fnDefs.delete(lhsName);
        } else if (rhsName && fnDefs.has(rhsName)) {
          fnDefs.set(lhsName, fnDefs.get(rhsName)!);
          aliasesToPolicy.delete(lhsName);
        } else {
          fnDefs.delete(lhsName);
          aliasesToPolicy.delete(lhsName);
        }
      }
    }
  }

  const reachesPolicy = (
    root: MathNode,
    defs: Map<string, FnDef>,
    policyAliases: Set<string>,
    shadowed: ReadonlySet<string>,
    visiting: Set<string>
  ): boolean => {
    let found = false;
    root.traverse((child: MathNode, path: string, parent: MathNode | null) => {
      if (found) return;
      if (child.type === "FunctionNode") {
        const fnNode = child as FunctionNode;
        const name = fnNode.fn?.name;
        if (name && !shadowed.has(name)) {
          if (name === "grading_policy" || policyAliases.has(name)) {
            found = true;
            return;
          }
          const def = defs.get(name);
          if (def && !visiting.has(name)) {
            visiting.add(name);
            if (reachesPolicy(def.expr, defs, policyAliases, def.params, visiting)) {
              found = true;
            }
            visiting.delete(name);
          }
        }
      } else if (
        child.type === "SymbolNode" &&
        !(parent?.type === "AssignmentNode" && path === "object") &&
        !(parent?.type === "FunctionNode" && path === "fn")
      ) {
        const name = (child as unknown as { name?: string }).name;
        if (name && !shadowed.has(name)) {
          if (name === "grading_policy" || policyAliases.has(name)) {
            found = true;
            return;
          }
          const def = defs.get(name);
          if (def && !visiting.has(name)) {
            visiting.add(name);
            if (reachesPolicy(def.expr, defs, policyAliases, def.params, visiting)) {
              found = true;
            }
            visiting.delete(name);
          }
        }
      }
    });
    return found;
  };

  for (const { node, defs, policyAliases } of eagerRoots) {
    if (reachesPolicy(node, defs, policyAliases, new Set(), new Set())) {
      return true;
    }
  }
  return false;
}

/**
 * Compile a score expression once (initializing mathjs and instrumenting ASTs once) so
 * simulations and batch previews can evaluate many students with isolated per-student scopes.
 */
export function createScoreExpressionEvaluator(
  config: CompiledScoreExpressionConfig
): CompiledScoreExpressionEvaluator {
  const math = create(all, {});
  // Bound before the imports so a blocked in-expression `parse` cannot shadow it.
  const parse = math.parse.bind(math);
  const { class_id } = config;

  (math as unknown as Record<string, unknown>)._batchDependencySourceMap = {
    gradebook_columns: {
      expandKey: ({ key, class_id: cid }: { key: string; class_id: number }) =>
        config.columnsForExpansion.filter((c) => c.class_id === cid && minimatch(c.slug, key)).map((c) => c.slug)
    },
    assignments: {
      expandKey: ({ key, class_id: cid }: { key: string; class_id: number }) =>
        config.assignmentsForExpansion
          .filter((a) => a.class_id === cid && a.slug !== null && minimatch(a.slug, key))
          .map((a) => a.slug ?? "ERROR")
    }
  } satisfies Record<string, KeyExpander>;

  let activeRow: CompiledScoreExpressionRowInput | null = null;

  type ImportFunction = (...args: never[]) => unknown;
  const imports: Record<string, ImportFunction> = {};
  imports["gradebook_columns"] = ((context: RowEvaluationContext, ...args: unknown[]) => {
    const ret = selectDependencyValue(
      activeRow?.columnValues,
      args[0] as string | string[],
      context.class_id,
      context.is_private_calculation
    );
    pushMissingDependenciesToContext(context, ret as Parameters<typeof pushMissingDependenciesToContext>[1]);
    return ret;
  }) as ImportFunction;
  imports["assignments"] = ((context: RowEvaluationContext, ...args: unknown[]) => {
    const raw = selectDependencyValue(
      activeRow?.assignmentValues,
      args[0] as string | string[],
      context.class_id,
      context.is_private_calculation
    );
    const rest = args.slice(1);
    if (Array.isArray(raw)) return raw.map((v) => assignmentRoundValue(v, rest));
    return assignmentRoundValue(raw, rest);
  }) as ImportFunction;
  imports["assignment_released"] = ((context: RowEvaluationContext, ...args: unknown[]) =>
    assignmentReleasedResult(
      activeRow?.assignmentValues,
      args[0] as string | string[],
      context.class_id,
      args.slice(1)
    )) as ImportFunction;
  addCommonExpressionFunctions(imports, { enforcePrivateCalculationMatch: true, includeSecurityGuards: true });
  for (const fnName of config.blockedFunctions ?? []) {
    imports[fnName] = (() => {
      throw new Error(`${fnName} is not allowed`);
    }) as ImportFunction;
  }
  math.import(imports, { override: true });

  // Lazily compile the fast path and traced path at most once each
  let compiledFull: { evaluate: (scope: Record<string, unknown>) => unknown } | null = null;
  let compiledCombinedBlocks: Array<{
    compiled: { evaluate: (scope: Record<string, unknown>) => unknown };
    visible: boolean;
  }> | null = null;
  let cachedLineMap: ReturnType<typeof mapExpressionLinesToBlocks> | null = null;
  let cachedRawLines: string[] | null = null;

  const ensureCompiledFull = () => {
    if (!compiledFull) {
      const expr = parse((config.expressionPrefix ?? "") + "\n" + config.expression);
      compiledFull = instrumentScoreExpression(math, expr, class_id).compile();
    }
    return compiledFull;
  };

  const ensureCompiledTraced = () => {
    if (!compiledCombinedBlocks) {
      const prefix = config.expressionPrefix ?? "";
      const combined = prefix + "\n" + config.expression;
      const prefixLineCount = prefix.split("\n").length;
      compiledCombinedBlocks = extractBlocks(parse(combined)).map((b) => ({
        compiled: instrumentScoreExpression(math, b.node.clone(), class_id).compile(),
        visible: b.visible
      }));
      cachedRawLines = config.expression.split("\n");
      cachedLineMap = mapExpressionLinesToBlocks(combined).slice(prefixLineCount);
    }
    return {
      combinedBlocks: compiledCombinedBlocks!,
      rawLines: cachedRawLines!,
      lineMap: cachedLineMap!
    };
  };

  return {
    evaluate(row: CompiledScoreExpressionRowInput): ScoreExpressionRowResult {
      const context: RowEvaluationContext = {
        student_id: row.student_id,
        incomplete_values: {},
        is_private_calculation: row.is_private_calculation,
        incomplete_values_policy: "report_only",
        class_id,
        evaluateGradingPolicy: row.evaluateGradingPolicy
      };
      const incomplete = () =>
        context.incomplete_values && Object.keys(context.incomplete_values).length === 0
          ? null
          : context.incomplete_values;

      activeRow = row;
      try {
        if (row.includeTrace) {
          const { combinedBlocks, rawLines, lineMap } = ensureCompiledTraced();
          const scope: Record<string, unknown> = { context };
          let lastVisible: unknown = undefined;

          const blockOutcomes: Array<
            { ok: true; value: unknown; display: string; visible: boolean } | { ok: false; error: string }
          > = [];
          let evalError: string | null = null;

          for (const blk of combinedBlocks) {
            if (evalError !== null) break;
            try {
              const val = blk.compiled.evaluate(scope);
              if (blk.visible) lastVisible = val;
              blockOutcomes.push({ ok: true, value: val, display: formatValueForTrace(val), visible: blk.visible });
            } catch (err) {
              evalError = err instanceof Error ? err.message : String(err);
              blockOutcomes.push({ ok: false, error: evalError });
            }
          }

          const lineResults: LineTraceEntry[] = lineMap.map((entry, idx) => {
            const source = rawLines[idx] ?? "";
            const line = idx + 1;
            if (entry.kind === "blank") return { line, source, kind: "blank" };
            if (entry.kind === "mid") return { line, source, kind: "continuation" };
            const outcomes = entry.blockIndices
              .map((bi) => blockOutcomes[bi])
              .filter((o): o is NonNullable<typeof o> => o !== undefined);
            if (outcomes.length === 0) return { line, source, kind: "continuation" };
            const errOutcome = outcomes.find((o): o is { ok: false; error: string } => !o.ok);
            if (errOutcome) return { line, source, kind: "error", error: errOutcome.error };
            const displays = outcomes
              .filter((o): o is { ok: true; value: unknown; display: string; visible: boolean } => o.ok)
              .map((o) => o.display);
            return { line, source, kind: "value", display: displays.join("; ") };
          });

          if (evalError !== null) {
            return { score: null, incomplete_values: incomplete(), error: evalError, line_results: lineResults };
          }
          const extracted = extractFinalScore(lastVisible);
          if (extracted.error) {
            return {
              score: null,
              incomplete_values: incomplete(),
              error: extracted.error,
              line_results: lineResults
            };
          }
          return { score: extracted.score, incomplete_values: incomplete(), error: null, line_results: lineResults };
        }

        const compiled = ensureCompiledFull();
        const resultVal = compiled.evaluate({ context });
        const extracted = extractFinalScore(resultVal);
        if (extracted.error) {
          return {
            score: null,
            incomplete_values: null,
            error: extracted.error
          };
        }
        return { score: extracted.score, incomplete_values: incomplete(), error: null };
      } catch (err) {
        return { score: null, incomplete_values: null, error: err instanceof Error ? err.message : String(err) };
      } finally {
        activeRow = null;
      }
    }
  };
}

/**
 * Evaluate one score expression for one student row exactly as the recalculation does, against
 * the stored values of its dependencies (no other column in the row is recomputed first).
 */
export function evaluateScoreExpressionForRow(input: ScoreExpressionRowInput): ScoreExpressionRowResult {
  const evaluator = createScoreExpressionEvaluator({
    expression: input.expression,
    expressionPrefix: input.expressionPrefix,
    class_id: input.class_id,
    columnsForExpansion: input.columnsForExpansion,
    assignmentsForExpansion: input.assignmentsForExpansion,
    blockedFunctions: input.blockedFunctions
  });
  return evaluator.evaluate({
    student_id: input.student_id,
    is_private_calculation: input.is_private_calculation,
    columnValues: input.columnValues,
    assignmentValues: input.assignmentValues,
    includeTrace: input.includeTrace,
    evaluateGradingPolicy: input.evaluateGradingPolicy
  });
}
