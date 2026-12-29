/**
 * Static dependency extraction for gradebook score expressions, shared by the web editor
 * (lib/gradebookExpressionDependencies.ts), the CLI (cli/utils/gradebookExpressions.ts) and the
 * gradebook-column-inserted hook, so all three store the same `dependencies` for an expression.
 *
 * Imports mathjs types, minimatch and the dependency-free grading-policy helpers, so Jest, Next.js
 * and Deno all load it.
 */
import type { ConstantNode, FunctionAssignmentNode, FunctionNode, MathNode, SymbolNode } from "mathjs";
import { minimatch } from "minimatch";
import {
  collectGradingPolicyPatterns,
  expandSlugPatterns,
  type GradebookGradingPolicyV1
} from "../../cli/utils/gradebookPolicySolver.ts";
import { VALID_GRADING_POLICY_MODES } from "./commonMathFunctions.ts";

export type ExpressionDependencyCandidate = {
  id: number;
  slug: string | null;
  dependencies?: unknown;
  topic_id?: number | null;
};

/**
 * A topic as `grading_policy(...)` dependency expansion needs it: when the policy names a topic's
 * standing column, the topic's attempt columns are dependencies too, so recalculation runs them
 * first. The CLI's schema files name them by slug; the database rows link them by id.
 */
export type ExpressionDependencyTopic =
  | { standing_column_slug: string; attempt_slugs: readonly string[] }
  | { id: number; standing_column_id: number | null };

/** A dependency call that could not be resolved. Each caller words its own message. */
export type ExpressionDependencyProblem =
  | {
      /** The first argument is not a string literal, so no dependency can be resolved statically. */
      kind: "non_literal";
      functionName: string;
      /** The argument as written. */
      shown: string;
      /** True for assignment_released, which takes an exact slug. */
      releaseCheck: boolean;
    }
  | {
      /** The slug or glob matched nothing. */
      kind: "no_match";
      functionName: string;
      dependencyKey: "assignments" | "gradebook_columns";
      pattern: string;
    }
  | {
      /** A `grading_policy(...)` call with a bad mode argument, or on a gradebook with no policy. */
      kind: "grading_policy";
      message: string;
    };

export type CollectedExpressionDependencies = {
  /** Ids per dependency kind, in first-seen order; a kind with no match is absent. */
  dependencies: { assignments?: number[]; gradebook_columns?: number[] };
  matchedSlugs: { assignments: string[]; gradebook_columns: string[] };
  /**
   * The review rounds each `assignments(...)` / `assignment_released(...)` call reads, per matched
   * assignment id: the second argument when it is a string literal, `grading-review` when there is
   * none, and null when it is computed (so the round can't be known statically).
   */
  assignmentRounds: { assignment_id: number; round: string | null }[];
  /**
   * What the prefix's other top-level statements read: value bindings the expression does not use
   * and bare statements. They run with every column, so the recalculation loads them
   * (prefixReadDependencies), but the column's result does not depend on them.
   */
  prefixOnlyDependencies: { assignments?: number[]; gradebook_columns?: number[] };
  problems: ExpressionDependencyProblem[];
};

/**
 * Parse a column's score expression (together with any reachable helper definitions or eager
 * statements from the gradebook's `expression_prefix`) and resolve all `gradebook_columns(...)`,
 * `assignments(...)` and `assignment_released(...)` dependencies.
 *
 * Only prefix definitions the column's expression uses, directly or transitively, contribute
 * dependencies: helper functions it calls or passes as callbacks, and top-level value bindings
 * (`labs = gradebook_columns("lab-*")`) it reads. A prefix statement runs for every column, but its
 * result only matters to a column that reads it, so `labs` makes `total = sum(labs)` depend on
 * every lab without making each lab depend on the others (or on itself). A self reference the
 * expression does reach, through the prefix or not, is kept, so the cycle check sees it.
 *
 * A name the prefix binds more than once (`f(t) = ...; saved = f(1); f = 4`) contributes the
 * dependencies of every binding, helper or value, wherever it is read. That over-counts on purpose:
 * which binding a read sees depends on statement order, and a missed dependency leaves a grade
 * stale without any error, while an extra one at worst reports a cycle the expression doesn't have
 * (`x = gradebook_columns("lab-1").score; x = 4` on lab-1). The prefix's other top-level statements still run with every
 * column: what they read is returned separately as `prefixOnlyDependencies`, and a call in them
 * that resolves to nothing is still reported in `problems`.
 *
 * `grading_policy(...)` depends on every column the gradebook's grading policy names (`policy`),
 * plus the attempt columns of any topic whose standing column it names (`topics`). Without a
 * policy the call resolves nothing and is reported in `problems`. A call in an eager prefix
 * statement counts even when the expression doesn't read that statement, because it is evaluated
 * with every column.
 *
 * A dependency function name shadowed by a local parameter or assignment is a local function, not
 * a dependency.
 *
 * Throws only when the expression or the prefix fails to parse (the prefix error is prefixed with
 * "Gradebook expression prefix error: ").
 */
export function collectExpressionDependencies(params: {
  parse: (expr: string) => MathNode;
  expr: string;
  columns: readonly ExpressionDependencyCandidate[];
  assignments: readonly ExpressionDependencyCandidate[];
  expressionPrefix?: string | null;
  policy?: GradebookGradingPolicyV1 | null;
  topics?: readonly ExpressionDependencyTopic[];
}): CollectedExpressionDependencies {
  const { parse, expr, columns, assignments, expressionPrefix, policy, topics } = params;
  const result: CollectedExpressionDependencies = {
    dependencies: {},
    matchedSlugs: { assignments: [], gradebook_columns: [] },
    assignmentRounds: [],
    prefixOnlyDependencies: {},
    problems: []
  };
  const seenRounds = new Set<string>();
  const trimmedExpr = expr.trim();
  if (!trimmedExpr) {
    return result;
  }

  const exprNode = parse(trimmedExpr);
  // Top-level prefix statements that are not helper definitions, in order.
  const eagerStatements: MathNode[] = [];
  const helperDefs = new Map<string, MathNode[]>();
  // Top-level prefix value assignments (`labs = ...`) by the name they bind.
  const valueDefs = new Map<string, MathNode[]>();

  const trimmedPrefix = (expressionPrefix ?? "").trim();
  if (trimmedPrefix) {
    let prefixNode: MathNode;
    try {
      prefixNode = parse(trimmedPrefix);
    } catch (err) {
      throw new Error(`Gradebook expression prefix error: ${err instanceof Error ? err.message : String(err)}`);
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
        eagerStatements.push(stmt);
        if (stmt.type === "AssignmentNode") {
          const obj = (stmt as unknown as { object?: MathNode }).object;
          if (obj?.type === "SymbolNode") {
            const name = (obj as SymbolNode).name;
            valueDefs.set(name, [...(valueDefs.get(name) ?? []), stmt]);
          }
        }
      }
    }
  }

  const usedDependencies = {
    assignments: new Set<number>(),
    gradebook_columns: new Set<number>()
  };
  const prefixOnlyDependencies = {
    assignments: new Set<number>(),
    gradebook_columns: new Set<number>()
  };
  // Where the walk records what it resolves: the expression's own dependencies first, then (once
  // the expression is done) what the unused prefix statements read.
  let dependencies = usedDependencies;
  let recordingUsed = true;
  const matchedSlugs = {
    assignments: new Set<string>(),
    gradebook_columns: new Set<string>()
  };
  const availableDependencies = {
    assignments,
    gradebook_columns: columns
  };

  // The columns grading_policy(...) reads, worked out on the first call that needs them.
  let gradingPolicyColumns: ExpressionDependencyCandidate[] | null = null;
  const resolveGradingPolicyColumns = (gradingPolicy: GradebookGradingPolicyV1): ExpressionDependencyCandidate[] => {
    if (gradingPolicyColumns) return gradingPolicyColumns;
    const matchedSlugSet = new Set(
      expandSlugPatterns(
        collectGradingPolicyPatterns(gradingPolicy),
        columns.map((c) => c.slug).filter((s): s is string => s !== null)
      ).slugs
    );
    for (const topic of topics ?? []) {
      if ("standing_column_slug" in topic) {
        if (matchedSlugSet.has(topic.standing_column_slug)) {
          for (const attemptSlug of topic.attempt_slugs) matchedSlugSet.add(attemptSlug);
        }
      } else if (topic.standing_column_id != null) {
        const standing = columns.find((c) => c.id === topic.standing_column_id);
        if (standing?.slug && matchedSlugSet.has(standing.slug)) {
          for (const col of columns) {
            if (col.topic_id === topic.id && col.slug) matchedSlugSet.add(col.slug);
          }
        }
      }
    }
    gradingPolicyColumns = columns.filter((c) => c.slug !== null && matchedSlugSet.has(c.slug));
    return gradingPolicyColumns;
  };

  const visited = new Set<string>();
  const queue: MathNode[] = [exprNode];
  // Follow a prefix name the walk reaches: every helper and value statement that binds it.
  const followPrefixName = (name: string) => {
    const defs = [...(helperDefs.get(name) ?? []), ...(valueDefs.get(name) ?? [])];
    if (defs.length === 0 || visited.has(name)) return;
    visited.add(name);
    queue.push(...defs);
  };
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
      const functionName = fnNode.fn.name;
      if (functionName === "grading_policy" && !shadowed.has(functionName)) {
        if (fnNode.args.length > 1) {
          result.problems.push({
            kind: "grading_policy",
            message: "grading_policy() accepts at most one optional mode argument"
          });
          return;
        }
        if (fnNode.args.length === 1) {
          const arg0 = fnNode.args[0];
          const modeVal: unknown = arg0?.type === "ConstantNode" ? (arg0 as ConstantNode).value : undefined;
          if (typeof modeVal !== "string" || !(VALID_GRADING_POLICY_MODES as readonly string[]).includes(modeVal)) {
            result.problems.push({
              kind: "grading_policy",
              message: `grading_policy() mode must be one of: ${VALID_GRADING_POLICY_MODES.join(", ")}`
            });
            return;
          }
        }
        if (!policy) {
          result.problems.push({
            kind: "grading_policy",
            message: "grading_policy() requires a grading policy to be configured on this gradebook"
          });
          return;
        }
        // Unlike a gradebook_columns(...) read, a grading_policy() call reached from an unread eager
        // prefix statement is still a real dependency. The whole prefix runs with every column, and
        // the processor evaluates the policy once per row and caches the result. So this column must
        // run after every policy column, and a policy column that runs the prefix is a cycle.
        for (const d of resolveGradingPolicyColumns(policy)) {
          usedDependencies.gradebook_columns.add(d.id);
          if (d.slug !== null) matchedSlugs.gradebook_columns.add(d.slug);
        }
        return;
      }
      // assignment_released("slug") reads the same assignment as assignments("slug"), so it records
      // an "assignments" dependency. It takes an exact slug: its key is never expanded as a glob.
      const releaseCheck = functionName === "assignment_released";
      const dependencyKey = releaseCheck ? "assignments" : functionName;
      if ((dependencyKey === "assignments" || dependencyKey === "gradebook_columns") && !shadowed.has(functionName)) {
        const firstArg = fnNode.args[0];
        const literal: unknown = firstArg?.type === "ConstantNode" ? (firstArg as ConstantNode).value : undefined;
        if (typeof literal !== "string") {
          result.problems.push({
            kind: "non_literal",
            functionName,
            shown: firstArg ? firstArg.toString() : "",
            releaseCheck
          });
          return;
        }
        // Evaluation expands a key only when it contains `*` (instrumentScoreExpression); any other
        // key, including one with `?`, `[...]` or `{...}`, is looked up as an exact slug.
        const isGlob = !releaseCheck && literal.includes("*");
        const matching = availableDependencies[dependencyKey].filter(
          (d) => d.slug !== null && (isGlob ? minimatch(d.slug, literal) : d.slug === literal)
        );
        if (matching.length > 0) {
          const roundArg = fnNode.args[1];
          const roundLiteral: unknown =
            roundArg?.type === "ConstantNode" ? (roundArg as ConstantNode).value : undefined;
          const round =
            dependencyKey !== "assignments"
              ? undefined
              : roundArg === undefined
                ? "grading-review"
                : typeof roundLiteral === "string"
                  ? roundLiteral
                  : null;
          for (const d of matching) {
            dependencies[dependencyKey].add(d.id);
            if (!recordingUsed) continue;
            if (d.slug !== null) matchedSlugs[dependencyKey].add(d.slug);
            if (round !== undefined) {
              const key = `${d.id}:${round ?? ""}:${round === null}`;
              if (!seenRounds.has(key)) {
                seenRounds.add(key);
                result.assignmentRounds.push({ assignment_id: d.id, round });
              }
            }
          }
        } else {
          result.problems.push({ kind: "no_match", functionName, dependencyKey, pattern: literal });
        }
        // Walk any remaining arguments (e.g. an optional review-round expression) so nested
        // dependencies or helper references inside them are not missed.
        for (const extraArg of fnNode.args.slice(1)) {
          walkNode(extraArg, shadowed);
        }
        return;
      }
      if (!shadowed.has(functionName)) followPrefixName(functionName);
      for (const arg of fnNode.args) {
        walkNode(arg, shadowed);
      }
      return;
    }
    // Also follow prefix helpers passed by value as callbacks (e.g. `countif(cols, passes)`) and
    // prefix values (`labs`), unless shadowed by a local parameter or assignment binding.
    if (node.type === "SymbolNode") {
      const symName = (node as SymbolNode).name;
      if (!shadowed.has(symName)) followPrefixName(symName);
      return;
    }
    (node as unknown as { forEach?: (cb: (child: MathNode) => void) => void }).forEach?.((child: MathNode) => {
      walkNode(child, shadowed);
    });
  };
  while (queue.length > 0) {
    walkNode(queue.shift()!, new Set());
  }

  // The prefix statements the expression did not reach, and whatever they reach in turn.
  dependencies = prefixOnlyDependencies;
  recordingUsed = false;
  for (const stmt of eagerStatements) {
    const obj = (stmt as unknown as { object?: MathNode }).object;
    if (stmt.type === "AssignmentNode" && obj?.type === "SymbolNode") {
      const name = (obj as SymbolNode).name;
      if (visited.has(name)) continue;
      visited.add(name);
      queue.push(...(valueDefs.get(name) ?? []));
    } else {
      queue.push(stmt);
    }
    while (queue.length > 0) {
      walkNode(queue.shift()!, new Set());
    }
  }

  for (const key of ["assignments", "gradebook_columns"] as const) {
    if (usedDependencies[key].size > 0) result.dependencies[key] = Array.from(usedDependencies[key]);
    const prefixOnly = [...prefixOnlyDependencies[key]].filter((id) => !usedDependencies[key].has(id));
    if (prefixOnly.length > 0) result.prefixOnlyDependencies[key] = prefixOnly;
  }
  result.matchedSlugs.assignments = Array.from(matchedSlugs.assignments).sort();
  result.matchedSlugs.gradebook_columns = Array.from(matchedSlugs.gradebook_columns).sort();
  return result;
}

/** A column as isReleasedArgumentWarnings needs it. */
export type ReleaseCheckColumn = {
  slug: string | null;
  score_expression?: string | null;
  instructor_only?: boolean | null;
};

/**
 * Warnings (not errors) for `is_released(gradebook_columns("..."))` calls, in the expression or the
 * prefix, whose argument matches a column for which is_released is always false: a calculated
 * column (assignment-backed ones included) or a staff-only column (cellReleasedToStudent in
 * shared.ts). The expression still saves; the branch on is_released just never runs.
 */
export function isReleasedArgumentWarnings(params: {
  parse: (expr: string) => MathNode;
  expr: string | null | undefined;
  expressionPrefix?: string | null;
  columns: readonly ReleaseCheckColumn[];
}): string[] {
  const warnings: string[] = [];
  const seen = new Set<string>();
  // Prefix values bound to a lookup (`labs = gradebook_columns("lab-*")`), so is_released(labs) is
  // checked like is_released(gradebook_columns("lab-*")). The last binding of a name wins.
  const prefixLookups = new Map<string, MathNode>();
  const roots: MathNode[] = [];
  for (const source of [params.expressionPrefix, params.expr]) {
    if (!source || !source.trim()) continue;
    try {
      roots.push(params.parse(source));
    } catch {
      continue;
    }
    if (source !== params.expressionPrefix) continue;
    const prefixRoot = roots[roots.length - 1] as unknown as { type?: string; blocks?: Array<{ node: MathNode }> };
    const statements =
      prefixRoot.type === "BlockNode" && prefixRoot.blocks ? prefixRoot.blocks.map((b) => b.node) : [roots[0]];
    for (const stmt of statements) {
      const assign = stmt as unknown as { type: string; object?: MathNode; value?: MathNode; name?: string };
      if (assign.type === "AssignmentNode" && assign.object?.type === "SymbolNode" && assign.value) {
        prefixLookups.set((assign.object as SymbolNode).name, assign.value);
      } else if (assign.type === "FunctionAssignmentNode" && assign.name) {
        prefixLookups.delete(assign.name);
      }
    }
  }
  for (const root of roots) {
    root.traverse((node) => {
      if (node.type !== "FunctionNode" || (node as FunctionNode).fn.name !== "is_released") return;
      let arg = (node as FunctionNode).args[0];
      if (arg?.type === "SymbolNode") arg = prefixLookups.get((arg as SymbolNode).name) ?? arg;
      if (arg?.type !== "FunctionNode" || (arg as FunctionNode).fn.name !== "gradebook_columns") return;
      const keyNode = (arg as FunctionNode).args[0];
      const key: unknown = keyNode?.type === "ConstantNode" ? (keyNode as ConstantNode).value : undefined;
      if (typeof key !== "string" || seen.has(key)) return;
      seen.add(key);
      const isGlob = key.includes("*");
      const matched = params.columns.filter(
        (c) => c.slug !== null && (isGlob ? minimatch(c.slug, key) : c.slug === key)
      );
      const calculated = matched.filter((c) => c.score_expression).map((c) => c.slug as string);
      const staffOnly = matched.filter((c) => !c.score_expression && c.instructor_only).map((c) => c.slug as string);
      const reasons: string[] = [];
      if (calculated.length > 0) {
        reasons.push(`${calculated.join(", ")} ${calculated.length === 1 ? "is" : "are"} calculated`);
      }
      if (staffOnly.length > 0) {
        reasons.push(`${staffOnly.join(", ")} ${staffOnly.length === 1 ? "is" : "are"} staff-only`);
      }
      if (reasons.length === 0) return;
      warnings.push(
        `is_released(gradebook_columns("${key}")) is always false for ${reasons.join(" and ")}: ` +
          `it reports only normal (manual or imported) columns that are not staff-only. ` +
          `For an assignment's grade, use assignment_released("assignment-slug").`
      );
    });
  }
  return warnings;
}

/**
 * Whether any of `dependencyColumnIds` leads back (through the stored `dependencies` of `columns`)
 * to `columnId`. Pass -1 for a column that does not exist yet.
 */
export function dependencyCycleToSelf(
  columnId: number,
  dependencyColumnIds: readonly number[],
  columns: readonly ExpressionDependencyCandidate[]
): boolean {
  if (columnId < 0) return false;
  const columnById = new Map<number, ExpressionDependencyCandidate>();
  for (const c of columns) columnById.set(c.id, c);
  const visited = new Set<number>();
  const reachesSelf = (id: number): boolean => {
    if (id === columnId) return true;
    if (visited.has(id)) return false;
    visited.add(id);
    const deps = columnById.get(id)?.dependencies as { gradebook_columns?: number[] } | null | undefined;
    return (deps?.gradebook_columns ?? []).some(reachesSelf);
  };
  return dependencyColumnIds.some(reachesSelf);
}

/**
 * The web editor's form: resolve the dependencies (see collectExpressionDependencies) and detect
 * cycles, throwing one Error that lists every problem. Returns null when there are none.
 */
export function extractAndValidateExpressionDependencies(params: {
  parse: (expr: string) => MathNode;
  expr: string;
  columnId: number;
  columns: readonly ExpressionDependencyCandidate[];
  assignments: readonly ExpressionDependencyCandidate[];
  expressionPrefix?: string | null;
  policy?: GradebookGradingPolicyV1 | null;
  topics?: readonly ExpressionDependencyTopic[];
}): Record<string, number[]> | null {
  const collected = collectExpressionDependencies(params);
  const errors = collected.problems.map((p) =>
    p.kind === "grading_policy"
      ? p.message
      : p.kind === "non_literal"
        ? p.releaseCheck
          ? `${p.functionName}(${p.shown}) must name its assignment with a string literal slug, e.g. ${p.functionName}("hw-1")`
          : `${p.functionName}(${p.shown}) must name its dependency with a string literal slug or glob, e.g. ${p.functionName}("hw-*")`
        : `Invalid dependency: ${p.pattern} for function ${p.functionName}`
  );
  const columnDeps = collected.dependencies.gradebook_columns;
  if (errors.length === 0 && columnDeps && dependencyCycleToSelf(params.columnId, columnDeps, params.columns)) {
    errors.push("Cycle detected in score expression");
  }
  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  if (Object.keys(collected.dependencies).length === 0) {
    return null;
  }
  return collected.dependencies;
}
