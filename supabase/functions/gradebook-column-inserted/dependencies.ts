import { all, create } from "mathjs";
import { collectExpressionDependencies } from "../gradebook-column-recalculate/expression/dependencies.ts";

/**
 * The stored dependencies for one calculated column: the same prefix-aware extraction the web
 * editor and the CLI use (collectExpressionDependencies), so a dependency that lives in an
 * `expression_prefix` helper is kept. Unresolvable references are skipped, as before. Returns
 * undefined when the expression or prefix does not parse, so the caller keeps what is stored.
 * `columnId` is the column the expression belongs to: a top-level prefix glob that matches it is
 * not a dependency (see collectExpressionDependencies).
 */
export function extractDependenciesFromExpression(
  expr: string,
  expressionPrefix: string | null,
  availableAssignments: Array<{ id: number; slug: string }>,
  availableColumns: Array<{ id: number; slug: string }>,
  columnId?: number
): { assignments?: number[]; gradebook_columns?: number[] } | null | undefined {
  if (!expr) return null;
  const math = create(all);
  try {
    const { dependencies } = collectExpressionDependencies({
      parse: (e) => math.parse(e),
      expr,
      columns: availableColumns,
      assignments: availableAssignments,
      expressionPrefix,
      columnId
    });
    return Object.keys(dependencies).length === 0 ? null : dependencies;
  } catch (err) {
    console.warn(`Skipping dependency refresh: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
