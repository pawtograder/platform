import type { FunctionAssignmentNode, FunctionNode, MathNode, SymbolNode } from "mathjs";

// The extraction lives with the recalculation code so the CLI and the gradebook-column-inserted
// Edge Function share it with the web editor.
export {
  collectExpressionDependencies,
  dependencyCycleToSelf,
  extractAndValidateExpressionDependencies,
  isReleasedArgumentWarnings,
  type CollectedExpressionDependencies,
  type ExpressionDependencyCandidate,
  type ExpressionDependencyProblem,
  type ExpressionDependencyTopic
} from "@/supabase/functions/gradebook-column-recalculate/expression/dependencies";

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
 *
 * Every eager prefix statement counts, read or not: the whole prefix runs with every column, so
 * such a column evaluates grading_policy(). collectExpressionDependencies records the same calls.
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
