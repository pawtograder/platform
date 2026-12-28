import { assertEquals } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import {
  clearRowOverrideValues,
  DependencySourceMap,
  type ExpressionContext,
  setRowOverrideValues
} from "./expression/DependencySource.ts";
import { dedupeIncompleteValues } from "./expression/shared.ts";
import type { GradebookColumnStudentWithMaxScore } from "./expression/types.d.ts";

// gradebook_columns.optional_for_completeness through the real gradebook_columns dependency
// source, with a stub Supabase client. Run with --no-check by `npm run test:functions`: importing
// DependencySource.ts pulls in the generated SupabaseTypes.d.ts, which Deno's checker rejects
// (`export const Constants` in a .d.ts). The pure tests are in expression/optionalForCompleteness.test.ts.

const missingOf = (ctx: { incomplete_values: { missing?: { gradebook_columns?: string[] } } | null }) =>
  dedupeIncompleteValues(ctx.incomplete_values)?.missing?.gradebook_columns ?? [];

const CLASS_ID = 41;
const STUDENT = "student-1";

type ColRow = { id: number; slug: string; class_id: number; max_score: number; optional_for_completeness: boolean };
type CellRow = {
  id: number;
  gradebook_column_id: number;
  student_id: string;
  class_id: number;
  score: number | null;
  score_override: number | null;
  is_missing: boolean;
  is_private: boolean;
  released: boolean;
  incomplete_values: unknown;
};

function stubSupabase(columns: ColRow[], cells: CellRow[]): SupabaseClient<Database> {
  const client = {
    rpc: (_name: string, args: { p_offset: number }) =>
      Promise.resolve({ data: args.p_offset === 0 ? cells : [], error: null }),
    from: (_table: string) => ({
      select: () => ({
        in: () => ({
          range: (from: number) => Promise.resolve({ data: from === 0 ? columns : [], error: null })
        })
      })
    })
  };
  return client as unknown as SupabaseClient<Database>;
}

function ctx(): ExpressionContext {
  return {
    student_id: STUDENT,
    is_private_calculation: true,
    incomplete_values: {},
    incomplete_values_policy: "report_only",
    scope: new Sentry.Scope(),
    class_id: CLASS_ID
  };
}

async function loadSource(optionalForDistinction: boolean) {
  const columns: ColRow[] = [
    { id: 1, slug: "pass-m1-accepted", class_id: CLASS_ID, max_score: 1, optional_for_completeness: false },
    { id: 2, slug: "dist-ladder", class_id: CLASS_ID, max_score: 1, optional_for_completeness: optionalForDistinction },
    {
      id: 3,
      slug: "dist-red-team",
      class_id: CLASS_ID,
      max_score: 1,
      optional_for_completeness: optionalForDistinction
    }
  ];
  const cell = (id: number, score: number | null, is_missing = false): CellRow => ({
    id: 100 + id,
    gradebook_column_id: id,
    student_id: STUDENT,
    class_id: CLASS_ID,
    score,
    score_override: null,
    is_missing,
    is_private: true,
    released: true,
    incomplete_values: null
  });
  const cells = [cell(1, 1), cell(2, null), cell(3, null, true)];
  // A fresh instance per test: the exported map is shared module state.
  const SourceClass = DependencySourceMap.gradebook_columns
    .constructor as new () => typeof DependencySourceMap.gradebook_columns;
  const source = new SourceClass();
  await source.retrieveValues({
    keys: columns.map((c) => ({ class_id: CLASS_ID, key: String(c.id), student_id: STUDENT })),
    supabase: stubSupabase(columns, cells)
  });
  return source;
}

Deno.test(
  "dependency source: optional_for_completeness false: blank Distinction items make the reader incomplete",
  async () => {
    const source = await loadSource(false);
    const context = ctx();
    source.execute({
      function_name: "gradebook_columns",
      context,
      key: ["pass-m1-accepted", "dist-ladder", "dist-red-team"],
      class_id: CLASS_ID
    });
    assertEquals(missingOf(context).sort(), ["dist-ladder", "dist-red-team"]);
  }
);

Deno.test("dependency source: optional_for_completeness true: blank Distinction items are never recorded", async () => {
  const source = await loadSource(true);
  const context = ctx();
  const values = source.execute({
    function_name: "gradebook_columns",
    context,
    key: ["pass-m1-accepted", "dist-ladder", "dist-red-team"],
    class_id: CLASS_ID
  }) as Array<{ column_slug: string; optional_for_completeness: boolean }>;
  assertEquals(missingOf(context), []);
  assertEquals(
    values.map((v) => [v.column_slug, v.optional_for_completeness]),
    [
      ["pass-m1-accepted", false],
      ["dist-ladder", true],
      ["dist-red-team", true]
    ]
  );
});

Deno.test("dependency source: a computed optional column from the row-override map is not recorded", async () => {
  const source = await loadSource(false);
  const override = new Map<string, GradebookColumnStudentWithMaxScore>();
  override.set("band-distinction", {
    column_slug: "band-distinction",
    score: null as unknown as number,
    score_override: null,
    is_missing: false,
    max_score: 7,
    incomplete_values: { missing: { gradebook_columns: ["dist-ladder"] } },
    optional_for_completeness: true
  } as unknown as GradebookColumnStudentWithMaxScore);
  setRowOverrideValues(CLASS_ID, STUDENT, true, override);
  try {
    const context = ctx();
    source.execute({ function_name: "gradebook_columns", context, key: ["band-distinction"], class_id: CLASS_ID });
    assertEquals(missingOf(context), []);

    // The same computed column, not optional, propagates both itself and what it waited on.
    override.set("band-distinction", {
      ...override.get("band-distinction")!,
      optional_for_completeness: false
    } as unknown as GradebookColumnStudentWithMaxScore);
    const context2 = ctx();
    source.execute({
      function_name: "gradebook_columns",
      context: context2,
      key: ["band-distinction"],
      class_id: CLASS_ID
    });
    assertEquals(missingOf(context2).sort(), ["band-distinction", "dist-ladder"]);
  } finally {
    clearRowOverrideValues(CLASS_ID, STUDENT, true);
  }
});
