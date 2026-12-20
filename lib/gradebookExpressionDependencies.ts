import type { ConstantNode, FunctionAssignmentNode, FunctionNode, MathNode } from "mathjs";
import { minimatch } from "minimatch";

export type ExpressionDependencyCandidate = {
  id: number;
  slug: string | null;
  dependencies?: unknown;
};

/**
 * Parse a column's score expression (together with any reachable helper definitions
 * or eager statements from the gradebook's `expression_prefix`), resolve all
 * `gradebook_columns(...)` and `assignments(...)` dependencies, and detect cycles.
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
        list.push(fnDef.expr);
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
  while (queue.length > 0) {
    const root = queue.shift()!;
    root.traverse((node: MathNode) => {
      if (node.type !== "FunctionNode") return;
      const fnNode = node as FunctionNode;
      const functionName = fnNode.fn.name;
      if (functionName in availableDependencies) {
        const firstArg = fnNode.args[0];
        if (firstArg && firstArg.type === "ConstantNode") {
          const argName = (firstArg as ConstantNode).value;
          if (typeof argName === "string") {
            const matching = availableDependencies[functionName as keyof typeof availableDependencies].filter(
              (d) => d.slug !== null && minimatch(d.slug, argName)
            );
            if (matching.length > 0) {
              if (!(functionName in dependencies)) {
                dependencies[functionName] = new Set();
              }
              matching.forEach((d) => dependencies[functionName].add(d.id));
            } else {
              errors.push(`Invalid dependency: ${argName} for function ${functionName}`);
            }
          }
        }
      } else if (helperDefs.has(functionName) && !visitedHelpers.has(functionName)) {
        visitedHelpers.add(functionName);
        queue.push(...helperDefs.get(functionName)!);
      }
    });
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
