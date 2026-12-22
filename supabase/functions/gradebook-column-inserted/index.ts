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

  let updated = 0;
  const rowsToRecalculate = new Map<
    string,
    {
      class_id: number;
      gradebook_id: number;
      student_id: string;
      is_private: boolean;
      source: string;
      source_column_id: null;
    }
  >();
  for (const col of targetColumns) {
    const expr = col.score_expression as string;
    const deps = extractDependenciesFromExpression(expr, expressionPrefix, validAssignments, validColumns);
    if (deps === undefined) continue;
    const current = normalized(col.dependencies);
    const next = normalized(deps);
    const changed = JSON.stringify(current) !== JSON.stringify(next);
    if (changed) {
      console.log(
        `Updating dependencies for column ${col.id} (${col.slug}): ${JSON.stringify(current)} -> ${JSON.stringify(next)}`
      );
      const { error: updateError } = await admin
        .from("gradebook_columns")
        .update({ dependencies: next })
        .eq("id", col.id);
      if (updateError) {
        return new Response(JSON.stringify({ error: `Failed to update dependencies for column ${col.id}` }), {
          headers: { "Content-Type": "application/json" },
          status: 500
        });
      }
      updated++;

      // Recalculate every student row of this column once the dependencies are stored. This
      // handles the race where scores were set on the new dependent column BEFORE the
      // dependencies were updated: those scores would have been left out of the calculation.
      // Every column has the same student rows, so the rows are collected here and queued once
      // after the loop rather than once per changed column.
      const { data: studentRows, error: studentRowsError } = await admin
        .from("gradebook_column_students")
        .select("class_id, gradebook_id, student_id, is_private")
        .eq("gradebook_column_id", col.id);
      if (studentRowsError) {
        return new Response(JSON.stringify({ error: `Failed to load rows for column ${col.id}` }), {
          headers: { "Content-Type": "application/json" },
          status: 500
        });
      }
      for (const r of studentRows ?? []) {
        rowsToRecalculate.set(`${r.class_id}:${r.gradebook_id}:${r.student_id}:${r.is_private}`, {
          class_id: r.class_id,
          gradebook_id: r.gradebook_id,
          student_id: r.student_id,
          is_private: r.is_private,
          source: "deps_update",
          source_column_id: null
        });
      }
    }
  }

  if (rowsToRecalculate.size > 0) {
    const { error: enqueueError } = await admin.rpc("enqueue_gradebook_row_recalculation_batch", {
      p_rows: [...rowsToRecalculate.values()]
    });
    if (enqueueError) {
      return new Response(JSON.stringify({ error: "Failed to enqueue recalculation for the updated columns" }), {
        headers: { "Content-Type": "application/json" },
        status: 500
      });
    }
  }

  return new Response(JSON.stringify({ updated }), {
    headers: { "Content-Type": "application/json" }
  });
});
