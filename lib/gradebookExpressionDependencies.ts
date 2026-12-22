import type { ConstantNode, FunctionAssignmentNode, FunctionNode, MathNode, SymbolNode } from "mathjs";
import { minimatch } from "minimatch";
import {
  collectGradingPolicyPatterns,
  expandSlugPatterns,
  type GradebookGradingPolicyV1
} from "./gradebookGradingPolicy";
import { VALID_GRADING_POLICY_MODES } from "@/supabase/functions/gradebook-column-recalculate/expression/commonMathFunctions";

export type ExpressionDependencyCandidate = {
  id: number;
  slug: string | null;
  dependencies?: unknown;
  topic_id?: number | null;
};

function parsePrefixHelpers(
  parse: (expr: string) => MathNode,
  expressionPrefix?: string | null
): { helperDefs: Map<string, MathNode[]>; eagerNodes: MathNode[] } {
  const helperDefs = new Map<string, MathNode[]>();
  const eagerNodes: MathNode[] = [];

  const trimmedPrefix = (expressionPrefix ?? "").trim();
  if (!trimmedPrefix) {
    return { helperDefs, eagerNodes };
  }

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
  return { helperDefs, eagerNodes };
}

function walkReachableExpressionNodes(params: {
  exprNode: MathNode;
  helperDefs: Map<string, MathNode[]>;
  eagerNodes: MathNode[];
  onFunctionCall: (
    fnNode: FunctionNode,
    shadowed: ReadonlySet<string>,
    walkChild: (child: MathNode, childShadowed: ReadonlySet<string>) => void
  ) => boolean | "stop";
}): void {
  const { exprNode, helperDefs, eagerNodes, onFunctionCall } = params;
  const visitedHelpers = new Set<string>();
  const queue: MathNode[] = [exprNode, ...eagerNodes];
  let stopped = false;

  const walkNode = (node: MathNode, shadowed: ReadonlySet<string>): void => {
    if (stopped) return;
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
        if (stopped) return;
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
      const handled = onFunctionCall(fnNode, shadowed, walkNode);
      if (handled === "stop") {
        stopped = true;
        return;
      }
      if (handled) {
        return;
      }
      const functionName = fnNode.fn.name;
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

  while (queue.length > 0 && !stopped) {
    walkNode(queue.shift()!, new Set());
  }
}

/**
 * Returns true when `expr` calls `grading_policy(...)` directly, via an eager
 * `expressionPrefix` statement, or transitively through any reachable prefix
 * helper function (respecting local parameter and assignment shadowing).
 */
export function expressionUsesGradingPolicy(params: {
  parse: (expr: string) => MathNode;
  expr: string;
  expressionPrefix?: string | null;
}): boolean {
  const { parse, expr, expressionPrefix } = params;
  const trimmedExpr = expr.trim();
  if (!trimmedExpr) {
    return false;
  }

  let exprNode: MathNode;
  let helperDefs: Map<string, MathNode[]>;
  let eagerNodes: MathNode[];
  try {
    exprNode = parse(trimmedExpr);
    ({ helperDefs, eagerNodes } = parsePrefixHelpers(parse, expressionPrefix));
  } catch {
    return /\bgrading_policy\s*\(/.test(trimmedExpr);
  }

  let usesGradingPolicy = false;
  walkReachableExpressionNodes({
    exprNode,
    helperDefs,
    eagerNodes,
    onFunctionCall: (fnNode, shadowed) => {
      if (fnNode.fn.name === "grading_policy" && !shadowed.has("grading_policy")) {
        usesGradingPolicy = true;
        return "stop";
      }
      return false;
    }
  });
  return usesGradingPolicy;
}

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
  policy?: GradebookGradingPolicyV1 | null;
  topics?: readonly { id: number; standing_column_id: number | null }[];
}): Record<string, number[]> | null {
  const { parse, expr, columnId, columns, assignments, expressionPrefix, policy, topics } = params;
  const trimmedExpr = expr.trim();
  if (!trimmedExpr) {
    return null;
  }

  const exprNode = parse(trimmedExpr);
  const { helperDefs, eagerNodes } = parsePrefixHelpers(parse, expressionPrefix);

  const dependencies: Record<string, Set<number>> = {};
  const errors: string[] = [];
  const availableDependencies = {
    assignments,
    gradebook_columns: columns
  };

  walkReachableExpressionNodes({
    exprNode,
    helperDefs,
    eagerNodes,
    onFunctionCall: (fnNode, shadowed, walkChild) => {
      const functionName = fnNode.fn.name;
      if (functionName === "grading_policy" && !shadowed.has(functionName)) {
        if (fnNode.args.length > 1) {
          errors.push("grading_policy() accepts at most one optional mode argument");
          return true;
        }
        if (fnNode.args.length === 1) {
          const arg0 = fnNode.args[0];
          const modeVal = arg0?.type === "ConstantNode" ? (arg0 as ConstantNode).value : undefined;
          if (typeof modeVal !== "string" || !(VALID_GRADING_POLICY_MODES as readonly string[]).includes(modeVal)) {
            errors.push(`grading_policy() mode must be one of: ${VALID_GRADING_POLICY_MODES.join(", ")}`);
            return true;
          }
        }
        if (!policy) {
          errors.push("grading_policy() requires a grading policy to be configured on this gradebook");
          return true;
        }
        const patterns = collectGradingPolicyPatterns(policy);
        const matchedSlugs = new Set(
          expandSlugPatterns(
            patterns,
            columns.map((c) => c.slug).filter((s): s is string => s !== null)
          ).slugs
        );
        for (const topic of topics ?? []) {
          if (topic.standing_column_id != null) {
            const standing = columns.find((c) => c.id === topic.standing_column_id);
            if (standing?.slug && matchedSlugs.has(standing.slug)) {
              for (const col of columns) {
                if (col.topic_id === topic.id && col.slug) matchedSlugs.add(col.slug);
              }
            }
          }
        }
        if (!("gradebook_columns" in dependencies)) {
          dependencies["gradebook_columns"] = new Set();
        }
        for (const col of columns) {
          if (col.slug && matchedSlugs.has(col.slug)) dependencies["gradebook_columns"].add(col.id);
        }
        return true;
      }
      if (functionName in availableDependencies && !shadowed.has(functionName)) {
        const firstArg = fnNode.args[0];
        const literal: unknown = firstArg?.type === "ConstantNode" ? (firstArg as ConstantNode).value : undefined;
        if (typeof literal !== "string") {
          const shown = firstArg ? firstArg.toString() : "";
          errors.push(
            `${functionName}(${shown}) must name its dependency with a string literal slug or glob, e.g. ${functionName}("hw-*")`
          );
          return true;
        }
        const isGlob = literal.includes("*");
        const matching = availableDependencies[functionName as keyof typeof availableDependencies].filter(
          (d) => d.slug !== null && (isGlob ? minimatch(d.slug, literal) : d.slug === literal)
        );
        if (matching.length > 0) {
          if (!(functionName in dependencies)) {
            dependencies[functionName] = new Set();
          }
          matching.forEach((d) => dependencies[functionName].add(d.id));
        } else {
          errors.push(`Invalid dependency: ${literal} for function ${functionName}`);
        }
        // Walk any remaining arguments (e.g. an optional review-round expression) so nested
        // dependencies or helper references inside them are not missed.
        for (const extraArg of fnNode.args.slice(1)) {
          walkChild(extraArg, shadowed);
        }
        return true;
      }
      return false;
    }
  });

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
