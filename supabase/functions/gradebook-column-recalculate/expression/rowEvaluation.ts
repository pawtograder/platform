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
import { addCommonExpressionFunctions, COMMON_CONTEXT_FUNCTIONS } from "./commonMathFunctions.ts";
import { pushMissingDependenciesToContext, type IncompleteValuesAdvice } from "./shared.ts";

/** Functions that resolve a key (slug or glob) to dependency values. */
export const DEPENDENCY_FUNCTIONS = ["assignments", "gradebook_columns"] as const;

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
      if ((fn.fn.name === "assignments" || fn.fn.name === "gradebook_columns") && fn.args.length > 0) {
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
export function gradebookColumnDependencyValue<T extends { score: number | null; score_override: number | null }>(
  studentRecord: T,
  column: { slug: string; max_score: number | null; optional_for_completeness?: boolean | null } | undefined
): Omit<T, "score"> & {
  score: number | null;
  max_score: number;
  column_slug: string;
  optional_for_completeness: boolean;
} {
  return {
    ...studentRecord,
    score: studentRecord.score_override ?? studentRecord.score ?? null,
    max_score: column?.max_score ?? 0,
    column_slug: column?.slug ?? "unknown",
    optional_for_completeness: column?.optional_for_completeness ?? false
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

/** `assignments(...)` result for one resolved value: the score of `requestedRound` (default `grading-review`). */
export function assignmentRoundValue(val: unknown, args: unknown[] | undefined): number | undefined {
  const requestedRound = (args && typeof args[0] === "string" ? (args[0] as string) : "grading-review") as string;
  if (val === null || val === undefined) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "object" && val !== null && requestedRound in (val as Record<string, unknown>)) {
    const v = (val as Record<string, unknown>)[requestedRound];
    return v === undefined || v === null ? undefined : (v as number);
  }
  return undefined;
}

export type RowEvaluationContext = {
  student_id: string;
  is_private_calculation: boolean;
  incomplete_values: IncompleteValuesAdvice | null;
  incomplete_values_policy: "assume_max" | "assume_zero" | "report_only";
  class_id: number;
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

/**
 * Map each `\n`-separated line of a mathjs expression to its top-level statement (block) index,
 * matching `lib/gradebookExpressionTester.ts#mapLinesToBlocks`.
 */
export function mapExpressionLinesToBlocks(
  expression: string
): Array<{ kind: "end"; blockIndex: number } | { kind: "mid"; blockIndex: number } | { kind: "blank" }> {
  const lines = expression.split("\n");
  const result: Array<{ kind: "end"; blockIndex: number } | { kind: "mid"; blockIndex: number } | { kind: "blank" }> =
    [];
  let depth = 0;
  let blockIndex = 0;
  let inString = false;
  let stringChar = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let hasContent = false;
    let endedStatement = false;
    let assignedBlock = blockIndex;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (inString) {
        if (ch === "\\") {
          j++;
          continue;
        }
        if (ch === stringChar) inString = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = true;
        stringChar = ch;
        hasContent = true;
        continue;
      }
      if (ch === "#") break;
      if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
        hasContent = true;
        continue;
      }
      if (ch === ")" || ch === "]" || ch === "}") {
        depth--;
        hasContent = true;
        continue;
      }
      if (/\s/.test(ch)) continue;
      if (ch === ";" && depth === 0) {
        assignedBlock = blockIndex;
        blockIndex++;
        endedStatement = true;
        hasContent = true;
        continue;
      }
      hasContent = true;
    }
    if (!hasContent) {
      result.push({ kind: "blank" });
      continue;
    }
    if (depth === 0 && !inString && !endedStatement) {
      assignedBlock = blockIndex;
      blockIndex++;
      endedStatement = true;
    }
    result.push(
      endedStatement ? { kind: "end", blockIndex: assignedBlock } : { kind: "mid", blockIndex: assignedBlock }
    );
  }
  return result;
}

/**
 * Evaluate one score expression for one student row exactly as the recalculation does, against
 * the stored values of its dependencies (no other column in the row is recomputed first).
 */
export function evaluateScoreExpressionForRow(input: ScoreExpressionRowInput): ScoreExpressionRowResult {
  const math = create(all, {});
  // Bound before the imports so a blocked in-expression `parse` cannot shadow it.
  const parse = math.parse.bind(math);
  const { class_id } = input;

  (math as unknown as Record<string, unknown>)._batchDependencySourceMap = {
    gradebook_columns: {
      expandKey: ({ key, class_id: cid }: { key: string; class_id: number }) =>
        input.columnsForExpansion.filter((c) => c.class_id === cid && minimatch(c.slug, key)).map((c) => c.slug)
    },
    assignments: {
      expandKey: ({ key, class_id: cid }: { key: string; class_id: number }) =>
        input.assignmentsForExpansion
          .filter((a) => a.class_id === cid && a.slug !== null && minimatch(a.slug, key))
          .map((a) => a.slug ?? "ERROR")
    }
  } satisfies Record<string, KeyExpander>;

  type ImportFunction = (...args: never[]) => unknown;
  const imports: Record<string, ImportFunction> = {};
  imports["gradebook_columns"] = ((context: RowEvaluationContext, ...args: unknown[]) => {
    const ret = selectDependencyValue(
      input.columnValues,
      args[0] as string | string[],
      context.class_id,
      context.is_private_calculation
    );
    pushMissingDependenciesToContext(context, ret as Parameters<typeof pushMissingDependenciesToContext>[1]);
    return ret;
  }) as ImportFunction;
  imports["assignments"] = ((context: RowEvaluationContext, ...args: unknown[]) => {
    const raw = selectDependencyValue(
      input.assignmentValues,
      args[0] as string | string[],
      context.class_id,
      context.is_private_calculation
    );
    const rest = args.slice(1);
    if (Array.isArray(raw)) return raw.map((v) => assignmentRoundValue(v, rest));
    return assignmentRoundValue(raw, rest);
  }) as ImportFunction;
  addCommonExpressionFunctions(imports, { enforcePrivateCalculationMatch: true, includeSecurityGuards: true });
  for (const fnName of input.blockedFunctions ?? []) {
    imports[fnName] = (() => {
      throw new Error(`${fnName} is not allowed`);
    }) as ImportFunction;
  }
  math.import(imports, { override: true });

  const context: RowEvaluationContext = {
    student_id: input.student_id,
    incomplete_values: {},
    is_private_calculation: input.is_private_calculation,
    incomplete_values_policy: "report_only",
    class_id
  };

  const incomplete = () =>
    context.incomplete_values && Object.keys(context.incomplete_values).length === 0 ? null : context.incomplete_values;

  try {
    if (input.includeTrace) {
      const scope: Record<string, unknown> = { context };
      if (input.expressionPrefix && input.expressionPrefix.trim()) {
        const prefixAst = parse(input.expressionPrefix);
        instrumentScoreExpression(math, prefixAst, class_id).compile().evaluate(scope);
      }

      const bodyAst = parse(input.expression);
      const blockNodes: MathNode[] =
        bodyAst.type === "BlockNode" &&
        Array.isArray((bodyAst as unknown as { blocks?: Array<{ node: MathNode }> }).blocks)
          ? (bodyAst as unknown as { blocks: Array<{ node: MathNode }> }).blocks.map((b) => b.node)
          : [bodyAst];

      const blockOutcomes: Array<{ ok: true; value: unknown; display: string } | { ok: false; error: string }> = [];
      let evalError: string | null = null;
      let last: unknown = undefined;

      for (const node of blockNodes) {
        if (evalError !== null) break;
        try {
          const val = instrumentScoreExpression(math, node.clone(), class_id).compile().evaluate(scope);
          last = val;
          blockOutcomes.push({ ok: true, value: val, display: formatValueForTrace(val) });
        } catch (err) {
          evalError = err instanceof Error ? err.message : String(err);
          blockOutcomes.push({ ok: false, error: evalError });
        }
      }

      const rawLines = input.expression.split("\n");
      const lineMap = mapExpressionLinesToBlocks(input.expression);
      const lineResults: LineTraceEntry[] = lineMap.map((entry, idx) => {
        const source = rawLines[idx] ?? "";
        const line = idx + 1;
        if (entry.kind === "blank") return { line, source, kind: "blank" };
        if (entry.kind === "mid") return { line, source, kind: "continuation" };
        const outcome = blockOutcomes[entry.blockIndex];
        if (!outcome) return { line, source, kind: "continuation" };
        if (!outcome.ok) return { line, source, kind: "error", error: outcome.error };
        return { line, source, kind: "value", display: outcome.display };
      });

      if (evalError !== null) {
        return { score: null, incomplete_values: incomplete(), error: evalError, line_results: lineResults };
      }
      if (last === undefined || last === null) {
        return { score: null, incomplete_values: incomplete(), error: null, line_results: lineResults };
      }
      const score = Number(last);
      if (!Number.isFinite(score)) {
        return {
          score: null,
          incomplete_values: incomplete(),
          error: `Expression evaluated to a non-numeric value: ${typeof last === "object" ? JSON.stringify(last) : String(last)}`,
          line_results: lineResults
        };
      }
      return { score, incomplete_values: incomplete(), error: null, line_results: lineResults };
    }

    const expr = parse((input.expressionPrefix ?? "") + "\n" + input.expression);
    const compiled = instrumentScoreExpression(math, expr, class_id).compile();
    const resultVal = compiled.evaluate({ context });
    let last: unknown = resultVal;
    if (typeof resultVal === "object" && resultVal !== null && "entries" in (resultVal as Record<string, unknown>)) {
      const entries = (resultVal as { entries: unknown[] }).entries;
      last = entries[entries.length - 1];
    }
    if (last === undefined || last === null) {
      return { score: null, incomplete_values: incomplete(), error: null };
    }
    const score = Number(last);
    if (!Number.isFinite(score)) {
      return {
        score: null,
        incomplete_values: incomplete(),
        error: `Expression evaluated to a non-numeric value: ${typeof last === "object" ? JSON.stringify(last) : String(last)}`
      };
    }
    return { score, incomplete_values: incomplete(), error: null };
  } catch (err) {
    return { score: null, incomplete_values: null, error: err instanceof Error ? err.message : String(err) };
  }
}
