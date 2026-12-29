/**
 * @jest-environment node
 */

/**
 * #1325: `pawtograder exams questions` and `exams scans status`.
 *
 * `questions` is how an operator finds the rubric check id to give `submissions comments import`
 * for each exam question, so a wrong order, a check from the wrong rubric, or a dropped question
 * sends grades to the wrong place without any error. `status` has to say when an upload is short,
 * because enqueue_exam_process_batch refuses such a batch.
 */

import { readFileSync } from "fs";
import { join } from "path";
import {
  questionCheckRows,
  summarizeBatch,
  type ExamQuestionRow,
  type ExamRubricCheckRow
} from "@/supabase/functions/cli/utils/examScans";
import { EXAMS_LIST_COLUMNS, formatExamListRows } from "@/cli/commands/exams";

const GRADING = 10;
const SELF_REVIEW = 11;

function q(id: number, parent_id: number | null, ordinal: number, label: string, level = parent_id ? 2 : 1) {
  return { id, parent_id, level, ordinal, label, points: 1, answer_type: null } satisfies ExamQuestionRow;
}

function check(id: number, exam_question_id: number, rubric_id = GRADING): ExamRubricCheckRow {
  return { id, name: `check ${id}`, points: 1, rubric_id, exam_question_id };
}

describe("questionCheckRows", () => {
  it("lists questions in tree order by ordinal, not by id", () => {
    const questions = [q(5, null, 1, "Q2"), q(1, null, 0, "Q1"), q(7, 1, 1, "b"), q(3, 1, 0, "a"), q(9, 5, 0, "a")];
    expect(questionCheckRows(questions, [], GRADING).map((r) => r.path)).toEqual([
      "Q1",
      "Q1 > a",
      "Q1 > b",
      "Q2",
      "Q2 > a"
    ]);
  });

  it("takes checks from the grading rubric only", () => {
    const rows = questionCheckRows([q(1, null, 0, "Q1")], [check(100, 1, SELF_REVIEW), check(101, 1)], GRADING);
    expect(rows[0].rubric_checks.map((c) => c.id)).toEqual([101]);
  });

  it("keeps a question with no check, with an empty list", () => {
    const rows = questionCheckRows([q(1, null, 0, "Q1"), q(2, 1, 0, "a")], [check(200, 2)], GRADING);
    expect(rows.map((r) => [r.path, r.rubric_checks.map((c) => c.id)])).toEqual([
      ["Q1", []],
      ["Q1 > a", [200]]
    ]);
  });
});

describe("summarizeBatch", () => {
  const batch = { status: "uploaded", error: null, total_pages: 4, pages_per_exam: 2 };

  it.each([
    [4, true],
    [3, false],
    [0, false]
  ])("with %i of 4 pages stored, upload_complete is %s", (stored, complete) => {
    expect(summarizeBatch(batch, stored, []).upload_complete).toBe(complete);
  });
});

describe("exams list output omits meaningless exams.status (#1269 / QA F-5)", () => {
  it("does not include a Status column or render status='draft' even if returned by an older server", () => {
    expect(EXAMS_LIST_COLUMNS).not.toContain("Status");
    expect(EXAMS_LIST_COLUMNS).toEqual(["Exam", "Assignment", "Slug", "Pages", "Mode", "Batches"]);

    const rows = formatExamListRows([
      {
        id: 16,
        assignment_title: "Midterm 1",
        assignment_slug: "midterm-1",
        num_pages: 4,
        status: "draft",
        delivery_mode: "paper",
        batches: 2
      }
    ]);
    expect(rows).toEqual([[16, "Midterm 1", "midterm-1", 4, "paper", 2]]);
    expect(rows.flat()).not.toContain("draft");
  });

  it("edge function handleExamsList does not select or return the unused exams.status column", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "supabase", "functions", "cli", "commands", "exams.ts"),
      "utf8"
    );
    const fnStart = src.indexOf("async function handleExamsList");
    const fnEnd = src.indexOf("async function handleExamsQuestions");
    const body = src.slice(fnStart, fnEnd);
    expect(body).not.toContain("status: e.status");
    expect(body).not.toMatch(/\.select\([^)]*\bstatus\b/);
  });
});
