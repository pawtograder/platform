/**
 * Static dependency extraction for gradebook score expressions, shared by the web editor
 * (lib/gradebookExpressionDependencies.ts), the CLI (cli/utils/gradebookExpressions.ts) and the
 * gradebook-column-inserted hook, so all three store the same `dependencies` for an expression.
 *
 * Imports only mathjs types and minimatch, so Jest, Next.js and Deno all load it.
 */
import type { ConstantNode, FunctionAssignmentNode, FunctionNode, MathNode, SymbolNode } from "mathjs";
import { minimatch } from "minimatch";

export type ExpressionDependencyCandidate = {
  id: number;
  slug: string | null;
  dependencies?: unknown;
};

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
 * A name the prefix last binds to a value (`x(t) = ...; x = 4`) is that value in the expression,
 * not the helper of the same name. The prefix's other top-level statements still run with every
 * column: what they read is returned separately as `prefixOnlyDependencies`, and a call in them
 * that resolves to nothing is still reported in `problems`.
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
}): CollectedExpressionDependencies {
  const { parse, expr, columns, assignments, expressionPrefix } = params;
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
  // How the prefix last binds each top-level name: a helper function or a value.
  const prefixBindings = new Map<string, "function" | "value">();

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
        prefixBindings.set(fnDef.name, "function");
      } else {
        eagerStatements.push(stmt);
        if (stmt.type === "AssignmentNode") {
          const obj = (stmt as unknown as { object?: MathNode }).object;
          if (obj?.type === "SymbolNode") {
            const name = (obj as SymbolNode).name;
            prefixBindings.set(name, "value");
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

  const visited = new Set<string>();
  const queue: MathNode[] = [exprNode];
  // Follow a prefix name the walk reaches: the helper or the value statement it was last bound to.
  const followPrefixName = (name: string, asCall: boolean) => {
    const binding = prefixBindings.get(name);
    const defs = binding === "function" ? helperDefs.get(name) : asCall ? undefined : valueDefs.get(name);
    if (!defs || visited.has(name)) return;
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
      // assignment_released("slug") reads the same assignment as assignments("slug"), so it records
      // an "assignments" dependency. It takes an exact slug: its key is never expanded as a glob.
      const releaseCheck = functionName === "assignment_released";
      const dependencyKey = releaseCheck ? "assignments" : functionName;
      if (dependencyKey === "assignments" || dependencyKey === "gradebook_columns") {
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
      if (!shadowed.has(functionName)) followPrefixName(functionName, true);
      for (const arg of fnNode.args) {
        walkNode(arg, shadowed);
      }
      return;
    }
    // Also follow prefix helpers passed by value as callbacks (e.g. `countif(cols, passes)`) and
    // prefix values (`labs`), unless shadowed by a local parameter or assignment binding.
    if (node.type === "SymbolNode") {
      const symName = (node as SymbolNode).name;
      if (!shadowed.has(symName)) followPrefixName(symName, false);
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
}): Record<string, number[]> | null {
  const collected = collectExpressionDependencies(params);
  const errors = collected.problems.map((p) =>
    p.kind === "non_literal"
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
