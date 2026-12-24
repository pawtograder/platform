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
  T extends { score: number | null; score_override: number | null; released?: boolean | null }
>(
  studentRecord: T,
  column:
    | { slug: string; max_score: number | null; score_expression?: string | null; instructor_only?: boolean | null }
    | undefined
): Omit<T, "score"> & { score: number | null; max_score: number; column_slug: string; is_released: boolean } {
  return {
    ...studentRecord,
    score: studentRecord.score_override ?? studentRecord.score ?? null,
    max_score: column?.max_score ?? 0,
    column_slug: column?.slug ?? "unknown",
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
  scope?: unknown;
};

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
};

export type ScoreExpressionRowResult = {
  score: number | null;
  incomplete_values: IncompleteValuesAdvice | null;
  error: string | null;
};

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
  imports["assignment_released"] = ((context: RowEvaluationContext, ...args: unknown[]) =>
    assignmentReleasedResult(
      input.assignmentValues,
      args[0] as string | string[],
      context.class_id,
      args.slice(1)
    )) as ImportFunction;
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
    const expr = parse((input.expressionPrefix ?? "") + "\n" + input.expression);
    const compiled = instrumentScoreExpression(math, expr, class_id).compile();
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
  }
}
