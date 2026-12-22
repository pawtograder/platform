import type { ConstantNode, FunctionAssignmentNode, FunctionNode, MathNode, SymbolNode } from "mathjs";
import { minimatch } from "minimatch";

export type ExpressionDependencyCandidate = {
  id: number;
  slug: string | null;
  dependencies?: unknown;
};

/**
 * Parse a column's score expression (together with any reachable helper definitions
 * or eager statements from the gradebook's `expression_prefix`), resolve all
 * `gradebook_columns(...)`, `assignments(...)` and `assignment_released(...)` dependencies, and
 * detect cycles.
 *
 * Only prefix helper functions actually invoked (directly or transitively) by the
 * column's expression or eager prefix statements contribute dependencies, so a
 * prefix helper referencing `gradebook_columns("hw-*")` does not create false
 * dependencies or self-cycles on unrelated columns like `hw-1`.
 */
export function extractAndValidateExpressionDependencies(params: {
  parse: (expr: string) => MathNode;
  expr: string;
  columnId: number;
  columns: readonly ExpressionDependencyCandidate[];
  assignments: readonly ExpressionDependencyCandidate[];
  expressionPrefix?: string | null;
}): Record<string, number[]> | null {
  const { parse, expr, columnId, columns, assignments, expressionPrefix } = params;
  const trimmedExpr = expr.trim();
  if (!trimmedExpr) {
    return null;
  }

  const exprNode = parse(trimmedExpr);
  const helperDefs = new Map<string, MathNode[]>();
  const eagerNodes: MathNode[] = [];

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
        eagerNodes.push(stmt);
      }
    }
  }

  const dependencies: Record<string, Set<number>> = {};
  const errors: string[] = [];
  const availableDependencies = {
    assignments,
    gradebook_columns: columns
  };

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
      const functionName = fnNode.fn.name;
      // assignment_released("slug") reads the same assignment as assignments("slug"), so it records
      // an "assignments" dependency. It takes an exact slug: its key is never expanded as a glob.
      const releaseCheck = functionName === "assignment_released";
      const dependencyKey = releaseCheck ? "assignments" : functionName;
      if (dependencyKey in availableDependencies) {
        const firstArg = fnNode.args[0];
        const literal: unknown = firstArg?.type === "ConstantNode" ? (firstArg as ConstantNode).value : undefined;
        if (typeof literal !== "string") {
          const shown = firstArg ? firstArg.toString() : "";
          errors.push(
            releaseCheck
              ? `${functionName}(${shown}) must name its assignment with a string literal slug, e.g. ${functionName}("hw-1")`
              : `${functionName}(${shown}) must name its dependency with a string literal slug or glob, e.g. ${functionName}("hw-*")`
          );
          return;
        }
        const isGlob = !releaseCheck && literal.includes("*");
        const matching = availableDependencies[dependencyKey as keyof typeof availableDependencies].filter(
          (d) => d.slug !== null && (isGlob ? minimatch(d.slug, literal) : d.slug === literal)
        );
        if (matching.length > 0) {
          if (!(dependencyKey in dependencies)) {
            dependencies[dependencyKey] = new Set();
          }
          matching.forEach((d) => dependencies[dependencyKey].add(d.id));
        } else {
          errors.push(`Invalid dependency: ${literal} for function ${functionName}`);
        }
        // Walk any remaining arguments (e.g. an optional review-round expression) so nested
        // dependencies or helper references inside them are not missed.
        for (const extraArg of fnNode.args.slice(1)) {
          walkNode(extraArg, shadowed);
        }
        return;
      }
      if (!shadowed.has(functionName) && helperDefs.has(functionName) && !visitedHelpers.has(functionName)) {
        visitedHelpers.add(functionName);
        queue.push(...helperDefs.get(functionName)!);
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

  const flattenedDependencies: Record<string, number[]> = {};
  for (const [functionName, ids] of Object.entries(dependencies)) {
    flattenedDependencies[functionName] = Array.from(ids);
  }

  if (flattenedDependencies.gradebook_columns && columnId !== -1) {
    const columnById = new Map<number, ExpressionDependencyCandidate>();
    for (const c of columns) {
      columnById.set(c.id, c);
    }
    const visitedColumns = new Set<number>();
    const checkForCycles = (visitedColumnId: number) => {
      if (errors.length > 0) return;
      if (columnId === visitedColumnId) {
        errors.push("Cycle detected in score expression");
        return;
      }
      if (visitedColumns.has(visitedColumnId)) return;
      visitedColumns.add(visitedColumnId);
      const column = columnById.get(visitedColumnId);
      const deps = column?.dependencies as { gradebook_columns?: number[] } | null | undefined;
      if (deps?.gradebook_columns) {
        for (const dependency of deps.gradebook_columns) {
          checkForCycles(dependency);
        }
      }
    };
    for (const dependentColumn of flattenedDependencies.gradebook_columns) {
      checkForCycles(dependentColumn);
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  if (Object.keys(flattenedDependencies).length === 0) {
    return null;
  }
  return flattenedDependencies;
}
