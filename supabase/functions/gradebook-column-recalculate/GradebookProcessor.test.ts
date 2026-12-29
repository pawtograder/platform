import { assertEquals } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import {
  processGradebookRowCalculation,
  processGradebookRowsCalculation,
  topoSortColumns
} from "./GradebookProcessor.ts";
import { extractDependenciesFromExpression } from "../gradebook-column-inserted/dependencies.ts";

type MockColumn = {
  id: number;
  class_id: number;
  gradebook_id: number;
  slug: string;
  name: string;
  max_score: number;
  score_expression: string | null;
  dependencies: { gradebook_columns?: number[]; assignments?: number[] } | null;
  released: boolean;
  instructor_only: boolean;
  sort_order: number;
  gradebooks: { expression_prefix: string | null };
};

type MockGcs = {
  id: number;
  class_id: number;
  gradebook_id: number;
  gradebook_column_id: number;
  student_id: string;
  is_private: boolean;
  score: number | null;
  score_override: number | null;
  score_override_note: string | null;
  is_missing: boolean;
  is_excused: boolean;
  is_droppable: boolean;
  released: boolean;
  incomplete_values: Database["public"]["Tables"]["gradebook_column_students"]["Row"]["incomplete_values"];
};

function createMockSupabase(columns: MockColumn[], gcsRows: MockGcs[]): SupabaseClient<Database> {
  const client = {
    from(table: string) {
      if (table === "gradebook_columns") {
        let filtered = [...columns];
        const builder = {
          select(_cols?: string) {
            return builder;
          },
          eq(col: string, val: unknown) {
            filtered = filtered.filter((r) => (r as Record<string, unknown>)[col] === val);
            return builder;
          },
          in(col: string, vals: unknown[]) {
            const set = new Set(vals);
            filtered = filtered.filter((r) => set.has((r as Record<string, unknown>)[col]));
            return builder;
          },
          order(_col: string, _opts?: unknown) {
            return Promise.resolve({ data: filtered, error: null });
          },
          range(from: number, to: number) {
            return Promise.resolve({ data: filtered.slice(from, to + 1), error: null });
          }
        };
        return builder;
      }
      if (table === "assignments" || table === "submissions_with_reviews_by_round_for_assignment") {
        const builder = {
          select() {
            return builder;
          },
          in() {
            return builder;
          },
          eq() {
            return builder;
          },
          order() {
            return builder;
          },
          range() {
            return Promise.resolve({ data: [], error: null });
          },
          then(resolve: (v: { data: unknown[]; error: null }) => void) {
            resolve({ data: [], error: null });
          }
        };
        return builder;
      }
      throw new Error(`Unexpected table: ${table}`);
    },
    rpc(
      name: string,
      args: { p_student_ids: string[]; p_gradebook_column_ids: number[]; p_limit: number; p_offset: number }
    ) {
      if (name === "get_gradebook_column_students_bulk") {
        const studentSet = new Set(args.p_student_ids);
        const colSet = new Set(args.p_gradebook_column_ids);
        const matching = gcsRows.filter((r) => studentSet.has(r.student_id) && colSet.has(r.gradebook_column_id));
        return Promise.resolve({
          data: matching.slice(args.p_offset, args.p_offset + args.p_limit),
          error: null
        });
      }
      throw new Error(`Unexpected rpc: ${name}`);
    }
  };
  return client as unknown as SupabaseClient<Database>;
}

const CLASS_ID = 10;
const GRADEBOOK_ID = 20;

function makeColumns(): MockColumn[] {
  return [
    {
      id: 1,
      class_id: CLASS_ID,
      gradebook_id: GRADEBOOK_ID,
      slug: "qa-quiz-1",
      name: "Quiz 1",
      max_score: 20,
      score_expression: null,
      dependencies: null,
      released: true,
      instructor_only: false,
      sort_order: 0,
      gradebooks: { expression_prefix: "" }
    },
    {
      id: 2,
      class_id: CLASS_ID,
      gradebook_id: GRADEBOOK_ID,
      slug: "qa-quiz-3",
      name: "Quiz 3",
      max_score: 20,
      score_expression: null,
      dependencies: null,
      released: true,
      instructor_only: false,
      sort_order: 1,
      gradebooks: { expression_prefix: "" }
    },
    {
      id: 3,
      class_id: CLASS_ID,
      gradebook_id: GRADEBOOK_ID,
      slug: "q3-direct",
      name: "Q3 Direct",
      max_score: 20,
      score_expression: 'gradebook_columns("qa-quiz-3")',
      dependencies: { gradebook_columns: [2] },
      released: false,
      instructor_only: false,
      sort_order: 2,
      gradebooks: { expression_prefix: "" }
    },
    {
      id: 4,
      class_id: CLASS_ID,
      gradebook_id: GRADEBOOK_ID,
      slug: "q3-sum-single",
      name: "Q3 Sum Single",
      max_score: 20,
      score_expression: 'sum(gradebook_columns("qa-quiz-3"))',
      dependencies: { gradebook_columns: [2] },
      released: false,
      instructor_only: false,
      sort_order: 3,
      gradebooks: { expression_prefix: "" }
    },
    {
      id: 5,
      class_id: CLASS_ID,
      gradebook_id: GRADEBOOK_ID,
      slug: "quiz-sum-glob",
      name: "Quiz Sum Glob",
      max_score: 40,
      score_expression: 'sum(gradebook_columns("qa-quiz-*"))',
      dependencies: { gradebook_columns: [1, 2] },
      released: false,
      instructor_only: false,
      sort_order: 4,
      gradebooks: { expression_prefix: "" }
    }
  ];
}

function makeGcs(
  id: number,
  colId: number,
  studentId: string,
  score: number | null,
  extra: Partial<MockGcs> = {}
): MockGcs {
  return {
    id,
    class_id: CLASS_ID,
    gradebook_id: GRADEBOOK_ID,
    gradebook_column_id: colId,
    student_id: studentId,
    is_private: true,
    score,
    score_override: null,
    score_override_note: null,
    is_missing: score === null,
    is_excused: false,
    is_droppable: true,
    released: false,
    incomplete_values: null,
    ...extra
  };
}

Deno.test(
  "GradebookProcessor (H-5): bare gradebook_columns('slug') and sum(gradebook_columns('slug')) compute scores cleanly",
  async () => {
    const columns = makeColumns();
    const s1Rows: MockGcs[] = [
      makeGcs(101, 1, "s1", 15),
      makeGcs(102, 2, "s1", 17.75),
      makeGcs(103, 3, "s1", null, { is_missing: false }),
      makeGcs(104, 4, "s1", null, { is_missing: false }),
      makeGcs(105, 5, "s1", null, { is_missing: false })
    ];
    const s2Rows: MockGcs[] = [
      makeGcs(201, 1, "s2", 10),
      makeGcs(202, 2, "s2", null, { is_missing: true }),
      makeGcs(203, 3, "s2", null, { is_missing: false }),
      makeGcs(204, 4, "s2", null, { is_missing: false }),
      makeGcs(205, 5, "s2", null, { is_missing: false })
    ];

    const supabase = createMockSupabase(columns, [...s1Rows, ...s2Rows]);
    const scope = new Sentry.Scope();

    // Test batch row calculation (primary production worker path)
    const batchResult = await processGradebookRowsCalculation(supabase, scope, {
      class_id: CLASS_ID,
      gradebook_id: GRADEBOOK_ID,
      rows: [
        { student_id: "s1", is_private: true, gcsRows: s1Rows },
        { student_id: "s2", is_private: true, gcsRows: s2Rows }
      ]
    });

    const s1Updates = batchResult.get("s1") ?? [];
    assertEquals(
      s1Updates.find((u) => u.gradebook_column_id === 3),
      {
        gradebook_column_id: 3,
        score: 17.75,
        is_missing: false,
        released: false,
        incomplete_values: null
      }
    );
    assertEquals(
      s1Updates.find((u) => u.gradebook_column_id === 4),
      {
        gradebook_column_id: 4,
        score: 17.75,
        is_missing: false,
        released: false,
        incomplete_values: null
      }
    );
    assertEquals(
      s1Updates.find((u) => u.gradebook_column_id === 5),
      {
        gradebook_column_id: 5,
        score: 32.75,
        is_missing: false,
        released: false,
        incomplete_values: null
      }
    );

    // Student 2 is missing Quiz 3: bare lookup stays null (not NaN) with incomplete_values;
    // sum(single) evaluates to 0 with incomplete_values and is_missing=false (not thrown error).
    const s2Updates = batchResult.get("s2") ?? [];
    assertEquals(
      s2Updates.find((u) => u.gradebook_column_id === 3),
      {
        gradebook_column_id: 3,
        score: null,
        is_missing: false,
        released: false,
        incomplete_values: { missing: { gradebook_columns: ["qa-quiz-3"] } }
      }
    );
    assertEquals(
      s2Updates.find((u) => u.gradebook_column_id === 4),
      {
        gradebook_column_id: 4,
        score: 0,
        is_missing: false,
        released: false,
        incomplete_values: { missing: { gradebook_columns: ["qa-quiz-3"] } }
      }
    );
    assertEquals(
      s2Updates.find((u) => u.gradebook_column_id === 5),
      {
        gradebook_column_id: 5,
        score: 10,
        is_missing: false,
        released: false,
        incomplete_values: { missing: { gradebook_columns: ["qa-quiz-3"] } }
      }
    );

    // Also test single-row processor (`processGradebookRowCalculation`)
    const singleUpdates = await processGradebookRowCalculation(supabase, scope, {
      class_id: CLASS_ID,
      gradebook_id: GRADEBOOK_ID,
      student_id: "s1",
      is_private: true,
      gcsRows: s1Rows
    });
    assertEquals(singleUpdates.find((u) => u.gradebook_column_id === 3)?.score, 17.75);
    assertEquals(singleUpdates.find((u) => u.gradebook_column_id === 4)?.score, 17.75);
    assertEquals(singleUpdates.find((u) => u.gradebook_column_id === 4)?.is_missing, false);
    assertEquals(singleUpdates.find((u) => u.gradebook_column_id === 5)?.score, 32.75);
  }
);

Deno.test(
  "GradebookProcessor (H-5): non-scalar expression results route through the calculation error handler",
  async () => {
    const columns: MockColumn[] = [
      ...makeColumns().slice(0, 2),
      {
        id: 6,
        class_id: CLASS_ID,
        gradebook_id: GRADEBOOK_ID,
        slug: "bad-bare-glob",
        name: "Bad Bare Glob",
        max_score: 40,
        score_expression: 'gradebook_columns("qa-quiz-*")',
        dependencies: { gradebook_columns: [1, 2] },
        released: true,
        instructor_only: false,
        sort_order: 2,
        gradebooks: { expression_prefix: "" }
      }
    ];
    const s1Rows: MockGcs[] = [
      makeGcs(301, 1, "s1", 15),
      makeGcs(302, 2, "s1", 17.75),
      makeGcs(303, 6, "s1", null, { is_missing: false, released: true })
    ];
    const supabase = createMockSupabase(columns, s1Rows);
    const scope = new Sentry.Scope();

    const batchResult = await processGradebookRowsCalculation(supabase, scope, {
      class_id: CLASS_ID,
      gradebook_id: GRADEBOOK_ID,
      rows: [{ student_id: "s1", is_private: true, gcsRows: s1Rows }]
    });
    const badUpdate = (batchResult.get("s1") ?? []).find((u) => u.gradebook_column_id === 6);
    assertEquals(badUpdate, {
      gradebook_column_id: 6,
      score: null,
      is_missing: true,
      released: false,
      incomplete_values: null
    });
  }
);

// Review of #809: with `labs = gradebook_columns("lab-*")` in the prefix and calculated labs, the
// gradebook-column-inserted hook stored lab-1 -> lab-2 and lab-2 -> lab-1. The cycle made the sort
// fall back to the given order, so a total placed left of the labs was evaluated first, on old
// lab scores. Prefix values now count only for the columns that read them.
Deno.test("topoSortColumns: a prefix glob over calculated labs orders the total after the labs", () => {
  const prefix = 'labs = gradebook_columns("lab-*")';
  const cols = [
    { id: 1, slug: "total" },
    { id: 2, slug: "lab-1" },
    { id: 3, slug: "lab-2" }
  ];
  const assignments = [
    { id: 7, slug: "a1" },
    { id: 8, slug: "a2" }
  ];
  const stored = [
    { id: 1, dependencies: extractDependenciesFromExpression("sum(labs)", prefix, assignments, cols) ?? null },
    { id: 2, dependencies: extractDependenciesFromExpression('assignments("a1")', prefix, assignments, cols) ?? null },
    { id: 3, dependencies: extractDependenciesFromExpression('assignments("a2")', prefix, assignments, cols) ?? null }
  ];
  assertEquals(stored[1].dependencies, { assignments: [7] });
  assertEquals(topoSortColumns(stored), [2, 3, 1]);
  // What the earlier hook stored: the labs depend on each other, and the total goes first.
  const cyclic = [
    stored[0],
    { id: 2, dependencies: { assignments: [7], gradebook_columns: [3] } },
    { id: 3, dependencies: { assignments: [8], gradebook_columns: [2] } }
  ];
  assertEquals(topoSortColumns(cyclic)[0], 1);
});

// Review of ace3cbf4: a prefix value is a dependency only of the columns that read it, but every
// column evaluates the whole prefix. A value no column reads must still be loaded, or dereferencing
// it fails every column.
Deno.test("GradebookProcessor: loads what an unused prefix value reads", async () => {
  const prefix = 'quiz1 = gradebook_columns("qa-quiz-1").score';
  const columns: MockColumn[] = makeColumns()
    .slice(0, 3)
    .map((c) => ({ ...c, gradebooks: { expression_prefix: prefix } }));
  assertEquals(columns[2].dependencies, { gradebook_columns: [2] });
  const s1Rows: MockGcs[] = [makeGcs(401, 1, "s1", 15), makeGcs(402, 2, "s1", 17), makeGcs(403, 3, "s1", null)];
  const supabase = createMockSupabase(columns, s1Rows);
  const batchResult = await processGradebookRowsCalculation(supabase, new Sentry.Scope(), {
    class_id: CLASS_ID,
    gradebook_id: GRADEBOOK_ID,
    rows: [{ student_id: "s1", is_private: true, gcsRows: s1Rows }]
  });
  const update = (batchResult.get("s1") ?? []).find((u) => u.gradebook_column_id === 3);
  assertEquals(update?.score, 17);
});
