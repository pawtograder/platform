// Setup type definitions for built-in Supabase Runtime APIs
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { extractDependenciesFromExpression } from "./dependencies.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

type ColumnRow = {
  id: number;
  slug: string | null;
  score_expression: string | null;
  dependencies: { assignments?: number[]; gradebook_columns?: number[] } | null;
  max_score?: number | null;
};

type AssignmentRow = { id: number; slug: string | null };

function normalized(dep: { assignments?: number[]; gradebook_columns?: number[] } | null) {
  if (!dep) return null;
  const copy: { assignments?: number[]; gradebook_columns?: number[] } = {};
  if (dep.assignments) copy.assignments = [...new Set(dep.assignments)].sort((a, b) => a - b);
  if (dep.gradebook_columns) copy.gradebook_columns = [...new Set(dep.gradebook_columns)].sort((a, b) => a - b);
  return copy;
}

Deno.serve(async (req) => {
  const headers = req.headers;
  const secret = headers.get("x-edge-function-secret");
  const expectedSecret = Deno.env.get("EDGE_FUNCTION_SECRET") || "some-secret-value";
  if (secret !== expectedSecret) {
    return new Response(JSON.stringify({ error: "Invalid secret" }), {
      headers: { "Content-Type": "application/json" },
      status: 401
    });
  }

  const body = (await req.json().catch(() => ({}))) as {
    class_id?: number;
    gradebook_id?: number;
    new_column_id?: number;
    exclude_column_id?: number;
  };

  const admin = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS
  });

  let classId = body.class_id as number | undefined;
  let gradebookId = body.gradebook_id as number | undefined;
  const excludeColumnId = body.exclude_column_id ?? body.new_column_id;

  if (!classId || !gradebookId) {
    if (body.new_column_id) {
      const { data: col, error } = await admin
        .from("gradebook_columns")
        .select("id, class_id, gradebook_id")
        .eq("id", body.new_column_id)
        .maybeSingle();
      if (error || !col) {
        return new Response(JSON.stringify({ error: "Unable to load column context" }), {
          headers: { "Content-Type": "application/json" },
          status: 400
        });
      }
      classId = col.class_id;
      gradebookId = col.gradebook_id;
    }
  }

  if (!classId || !gradebookId) {
    return new Response(JSON.stringify({ error: "Missing class_id or gradebook_id" }), {
      headers: { "Content-Type": "application/json" },
      status: 400
    });
  }

  const { data: assignments } = await admin.from("assignments").select("id, slug").eq("class_id", classId);
  const validAssignments: Array<{ id: number; slug: string }> = (assignments || [])
    .filter((a: AssignmentRow) => a.slug !== null)
    .map((a: AssignmentRow) => ({ id: a.id, slug: a.slug as string }));

  const { data: gradebook, error: gradebookError } = await admin
    .from("gradebooks")
    .select("expression_prefix")
    .eq("id", gradebookId)
    .maybeSingle();
  if (gradebookError) {
    return new Response(JSON.stringify({ error: "Failed to load gradebook" }), {
      headers: { "Content-Type": "application/json" },
      status: 500
    });
  }
  const expressionPrefix = gradebook?.expression_prefix ?? null;

  const { data: allColumns, error: columnsError } = await admin
    .from("gradebook_columns")
    .select("id, slug, score_expression, dependencies, max_score")
    .eq("gradebook_id", gradebookId);

  if (columnsError || !allColumns) {
    return new Response(JSON.stringify({ error: "Failed to load gradebook columns" }), {
      headers: { "Content-Type": "application/json" },
      status: 500
    });
  }

  // Log columns with null or zero max_score to help diagnose issues
  const columnsWithInvalidMaxScore = (allColumns as Array<ColumnRow & { max_score: number | null }>).filter(
    (c) => c.max_score === null || c.max_score === 0
  );
  if (columnsWithInvalidMaxScore.length > 0) {
    console.warn(
      `Found ${columnsWithInvalidMaxScore.length} columns with null or zero max_score: ${JSON.stringify(
        columnsWithInvalidMaxScore.map((c) => ({ id: c.id, slug: c.slug, max_score: c.max_score }))
      )}`
    );
  }

  const validColumns: Array<{ id: number; slug: string }> = (allColumns as ColumnRow[])
    .filter((c) => c.slug !== null)
    .map((c) => ({ id: c.id, slug: c.slug as string }));

  const targetColumns = (allColumns as ColumnRow[]).filter(
    (c) => c.score_expression !== null && c.id !== excludeColumnId
  );

  // Work out every changed column first, then store them all and queue their student rows in one
  // transaction (gradebook_columns_set_dependencies_and_recalculate). Queueing after the stored
  // dependencies, in a separate call, could lose the recalculation: if it failed, a retry would see
  // the dependencies unchanged and skip the column, leaving its grades stale. The recalculation
  // covers scores set on a new dependency column before its dependents' dependencies listed it.
  const changes: Array<{ id: number; dependencies: { assignments?: number[]; gradebook_columns?: number[] } | null }> =
    [];
  for (const col of targetColumns) {
    const expr = col.score_expression as string;
    const deps = extractDependenciesFromExpression(expr, expressionPrefix, validAssignments, validColumns);
    if (deps === undefined) continue;
    const current = normalized(col.dependencies);
    const next = normalized(deps);
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      console.log(
        `Updating dependencies for column ${col.id} (${col.slug}): ${JSON.stringify(current)} -> ${JSON.stringify(next)}`
      );
      changes.push({ id: col.id, dependencies: next });
    }
  }

  let updated = 0;
  if (changes.length > 0) {
    const { data, error } = await admin.rpc("gradebook_columns_set_dependencies_and_recalculate", {
      p_gradebook_id: gradebookId,
      p_columns: changes
    });
    if (error) {
      return new Response(JSON.stringify({ error: "Failed to update dependencies for the changed columns" }), {
        headers: { "Content-Type": "application/json" },
        status: 500
      });
    }
    updated = data ?? 0;
  }

  return new Response(JSON.stringify({ updated }), {
    headers: { "Content-Type": "application/json" }
  });
});
