import { assertEquals } from "jsr:@std/assert@^1";
import {
  evaluateScoreExpressionForRow,
  gradebookColumnDependencyValue,
  type ResolvedDependencyValue
} from "./rowEvaluation.ts";

// is_released(gradebook_columns(...)) must report what the student sees, and the staff (private)
// and student (public) calculations must take the same branch. The cells below are the stored
// rows the recalculation reads for one student.

const class_id = 1;
const student_id = "s1";

type Column = { slug: string; max_score: number; score_expression: string | null; instructor_only: boolean };

function cell(column: Column, is_private: boolean, score: number, released: boolean): ResolvedDependencyValue {
  return {
    class_id,
    student_id,
    key: column.slug,
    is_private,
    instructor_only: column.instructor_only,
    value: gradebookColumnDependencyValue(
      {
        score,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private,
        released
      },
      column
    )
  };
}

function evaluate(expression: string, columnValues: ResolvedDependencyValue[], is_private_calculation: boolean) {
  return evaluateScoreExpressionForRow({
    expression,
    class_id,
    student_id,
    is_private_calculation,
    columnValues,
    assignmentValues: [],
    columnsForExpansion: columnValues.map((v) => ({ slug: v.key as string, class_id })),
    assignmentsForExpansion: []
  });
}

const CHAIN = 'is_released(gradebook_columns("hidden")) ? gradebook_columns("hidden") : 100';

Deno.test("is_released chain: staff-only calculated column reads as unreleased on both sides", () => {
  // hidden = assignments("hw"), staff-only. hw's grading review is unreleased, but the private
  // calculation reads the private review score, so the stored private row has score 85 and
  // released=true (an assignment-backed column sets released from !is_missing). Staff-only
  // columns are always read from the private row, in public calculations too.
  const hidden: Column = {
    slug: "hidden",
    max_score: 100,
    score_expression: 'assignments("hw")',
    instructor_only: true
  };
  const values = [cell(hidden, true, 85, true)];
  const student = evaluate(CHAIN, values, false);
  const staff = evaluate(CHAIN, values, true);
  assertEquals(student.error, null);
  assertEquals(student.score, 100);
  assertEquals(staff.score, 100);
});

Deno.test("is_released chain: released calculated (not staff-only) column is not release-aware", () => {
  const total: Column = {
    slug: "hidden",
    max_score: 100,
    score_expression: 'assignments("hw")',
    instructor_only: false
  };
  const values = [cell(total, true, 85, true), cell(total, false, 85, true)];
  assertEquals(evaluate(CHAIN, values, false).score, 100);
  assertEquals(evaluate(CHAIN, values, true).score, 100);
});

Deno.test("is_released chain: staff-only manual column reads as unreleased even when its flag is set", () => {
  const manual: Column = { slug: "hidden", max_score: 100, score_expression: null, instructor_only: true };
  const values = [cell(manual, true, 85, true)];
  assertEquals(evaluate(CHAIN, values, false).score, 100);
  assertEquals(evaluate(CHAIN, values, true).score, 100);
});

Deno.test("is_released chain: released normal column takes the score branch on both sides", () => {
  const manual: Column = { slug: "hidden", max_score: 100, score_expression: null, instructor_only: false };
  const released = [cell(manual, true, 85, true), cell(manual, false, 85, true)];
  assertEquals(evaluate(CHAIN, released, false).score, 85);
  assertEquals(evaluate(CHAIN, released, true).score, 85);
  const unreleased = [cell(manual, true, 85, false), cell(manual, false, 0, false)];
  assertEquals(evaluate(CHAIN, unreleased, false).score, 100);
  assertEquals(evaluate(CHAIN, unreleased, true).score, 100);
});
