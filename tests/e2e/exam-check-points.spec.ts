import { expect, test, type Page } from "@playwright/test";
import { addDays } from "date-fns";
import {
  createClass,
  createUserInClass,
  insertAssignment,
  insertPreBakedSubmission,
  loginAsUser,
  supabase
} from "./TestingUtils";

/**
 * A graded exam with one 10-point question, an instructor's own 1-point check added to that
 * question's criterion, and a grader on the student's submission. `options`, if given, are set on
 * the question's generated check.
 */
async function openExamSubmission(page: Page, options?: { label: string; points: number }[]) {
  const course = await createClass({ name: "Exam check points E2E" });
  const student = await createUserInClass({ role: "student", class_id: course.id });
  const grader = await createUserInClass({ role: "grader", class_id: course.id });
  const assignment = await insertAssignment({
    class_id: course.id,
    name: "Midterm Exam",
    assignment_type: "exam",
    due_date: addDays(new Date(), 7).toISOString()
  });
  const rubricId = assignment.grading_rubric_id as number;

  const { data: examId, error: examErr } = await supabase.rpc("exam_create", {
    p_assignment_id: assignment.id,
    p_source_type: "pdf",
    p_num_pages: 1
  });
  expect(examErr).toBeNull();
  const { error: structErr } = await supabase.rpc("exam_upsert_questions_and_regions", {
    p_exam_id: examId as number,
    p_questions: [
      { client_id: "p1", parent_client_id: null, level: 1, ordinal: 0, label: "Part A" },
      { client_id: "q1", parent_client_id: "p1", level: 2, ordinal: 0, label: "Q1" },
      {
        client_id: "c1",
        parent_client_id: "q1",
        level: 3,
        ordinal: 0,
        label: "Item 1",
        answer_type: "free_text",
        points: 10
      }
    ],
    p_regions: []
  });
  expect(structErr).toBeNull();
  const { error: syncErr } = await supabase.rpc("exam_sync_rubric_from_questions", {
    p_exam_id: examId as number,
    p_rubric_id: rubricId
  });
  expect(syncErr).toBeNull();

  const { data: criterion } = await supabase
    .from("rubric_criteria")
    .select("id")
    .eq("rubric_id", rubricId)
    .not("exam_question_id", "is", null)
    .single();
  const { error: ownCheckErr } = await supabase.from("rubric_checks").insert({
    class_id: course.id,
    assignment_id: assignment.id,
    rubric_id: rubricId,
    rubric_criteria_id: criterion!.id,
    name: "Showed work",
    ordinal: 1,
    points: 1,
    is_annotation: false,
    is_comment_required: false
  });
  expect(ownCheckErr).toBeNull();
  if (options) {
    const { error: optionsErr } = await supabase
      .from("rubric_checks")
      .update({ data: { options } })
      .eq("rubric_id", rubricId)
      .not("exam_question_id", "is", null);
    expect(optionsErr).toBeNull();
  }

  const submission = await insertPreBakedSubmission({
    student_profile_id: student.private_profile_id,
    assignment_id: assignment.id,
    class_id: course.id
  });
  await loginAsUser(page, grader, course);
  await page.goto(`/course/${course.id}/assignments/${assignment.id}/submissions/${submission.submission_id}/files`);
  return { gradingReviewId: submission.grading_review_id };
}

/**
 * Picks an option of a check's Chakra (Ark UI) RadioGroup the way a grader does: by clicking the
 * option's visible item (the label wrapping the indicator and text). A forced `.check()` on the
 * visually hidden input does not toggle it on WebKit.
 */
async function tickCheck(page: Page, label: RegExp) {
  // Same reason as pickOption: click the check's visible root (its label), not the hidden input.
  await page.locator('[data-scope="checkbox"][data-part="root"]').filter({ hasText: label }).first().click();
  await expect(page.getByRole("checkbox", { name: label })).toBeChecked();
}

async function pickOption(page: Page, label: RegExp) {
  await page.locator('[data-scope="radio-group"][data-part="item"]').filter({ hasText: label }).click();
  await expect(page.getByRole("radio", { name: label })).toBeChecked();
}

test.describe("Exam check points", () => {
  test("a grader can give part of an exam question's points", async ({ page }) => {
    const { gradingReviewId } = await openExamSubmission(page);

    await tickCheck(page, /Item 1/);
    await page.getByLabel("Points for Item 1").fill("6");
    await page.getByRole("button", { name: "Add Check" }).click();

    await expect
      .poll(
        async () => {
          const { data } = await supabase
            .from("submission_reviews")
            .select("total_score, total_autograde_score")
            .eq("id", gradingReviewId)
            .single();
          return Number(data?.total_score) - Number(data?.total_autograde_score);
        },
        { timeout: 30_000 }
      )
      .toBe(6);
    await expect(page.getByText("Q1 6/10")).toBeVisible();
  });

  test.describe("on an exam check with options", () => {
    test.beforeEach(async ({ page }) => {
      await openExamSubmission(page, [
        { label: "Full", points: 10 },
        { label: "Most", points: 7 },
        { label: "Nearly all", points: 7 },
        { label: "Partial credit", points: 3 }
      ]);
    });

    test("picking an option fills the points box", async ({ page }) => {
      await pickOption(page, /Partial credit/);
      await expect(page.getByLabel("Points for Item 1")).toHaveValue("3");
      await page.getByRole("button", { name: "Add Check" }).click();
      await expect(page.getByText("Q1 3/10")).toBeVisible();
    });

    test("a typed amount overrides the option", async ({ page }) => {
      await pickOption(page, /Partial credit/);
      await page.getByLabel("Points for Item 1").fill("4");
      await page.getByRole("button", { name: "Add Check" }).click();
      await expect(page.getByText("Q1 4/10")).toBeVisible();
    });

    test("switching options updates the points box", async ({ page }) => {
      await pickOption(page, /Partial credit/);
      await pickOption(page, /Most/);
      await expect(page.getByLabel("Points for Item 1")).toHaveValue("7");
    });

    test("switching to an option with the same points replaces a typed amount", async ({ page }) => {
      await pickOption(page, /Most/);
      await page.getByLabel("Points for Item 1").fill("4");
      await pickOption(page, /Nearly all/);
      await expect(page.getByLabel("Points for Item 1")).toHaveValue("7");
    });
  });

  test("a check the instructor added has no points box", async ({ page }) => {
    await openExamSubmission(page);

    await tickCheck(page, /Showed work/);
    await expect(page.getByRole("button", { name: "Add Check" })).toBeVisible();
    await expect(page.getByLabel(/Points for/)).toHaveCount(0);
  });
});
