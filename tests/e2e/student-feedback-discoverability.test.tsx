import { Course } from "@/utils/supabase/DatabaseTypes";
import { test, expect } from "../global-setup";
import type { Page } from "@playwright/test";
import { addDays } from "date-fns";
import {
  createClass,
  createUsersInClass,
  insertAssignment,
  insertPreBakedSubmission,
  loginAsUser,
  supabase,
  TestingUser
} from "./TestingUtils";

// A student who resubmits after grading ends up with an ungraded active submission. The gradebook
// score and "View Submission" link follow the active one, so the graded submission and its
// feedback must be reachable from both the gradebook card and the submission page.

let course: Course;
let student: TestingUser;
let instructor: TestingUser;
let assignmentId: number;
let assignmentName: string;
let gradedSubmissionId: number;
let activeSubmissionId: number;
let activeGradingReviewId: number;

const RELEASED_GRADE = 77;

async function releaseGrading(gradingReviewId: number, score: number) {
  // Set tweak relative to the recomputed baseline (e.g. pre-baked autograder points) so
  // score recomputation triggers on completion/release preserve the exact target score.
  const { error: baseErr } = await supabase.from("submission_reviews").update({ tweak: 0 }).eq("id", gradingReviewId);
  if (baseErr) throw new Error(`Failed to initialize score for review ${gradingReviewId}: ${baseErr.message}`);
  const { data: baseRow, error: readErr } = await supabase
    .from("submission_reviews")
    .select("total_score")
    .eq("id", gradingReviewId)
    .single();
  if (readErr || !baseRow) {
    throw new Error(
      `Failed to read baseline score for review ${gradingReviewId}: ${readErr?.message ?? "missing row"}`
    );
  }
  const tweak = Math.round((score - Number(baseRow.total_score ?? 0)) * 1e6) / 1e6;
  const { error } = await supabase
    .from("submission_reviews")
    .update({
      completed_at: new Date().toISOString(),
      completed_by: instructor.private_profile_id,
      released: true,
      tweak
    })
    .eq("id", gradingReviewId);
  if (error) throw new Error(`Failed to release grading review ${gradingReviewId}: ${error.message}`);
}

function gradeCard(page: Page) {
  return page.getByRole("article", { name: `Grade for ${assignmentName}` });
}

async function gotoGradebook(page: Page) {
  await loginAsUser(page, student, course);
  await page.goto(`/course/${course.id}/gradebook`);
  await expect(page.getByRole("region", { name: "Student Gradebook" })).toBeVisible();
}

test.setTimeout(180_000);
test.describe("Finding feedback after a resubmission", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    course = await createClass({ name: `E2E Feedback Discoverability ${suffix}` });
    [student, instructor] = await createUsersInClass([
      { name: "Feedback Student", role: "student", class_id: course.id, useMagicLink: true },
      { name: "Feedback Instructor", role: "instructor", class_id: course.id, useMagicLink: true }
    ]);
    assignmentName = `Feedback Assignment ${suffix}`;
    const assignment = await insertAssignment({
      class_id: course.id,
      due_date: addDays(new Date(), 1).toISOString(),
      name: assignmentName,
      assignment_slug: `feedback-${suffix}`
    });
    assignmentId = assignment.id;
    const { error: columnError } = await supabase
      .from("gradebook_columns")
      .update({ released: true })
      .eq("id", assignment.gradebook_column_id!);
    if (columnError) throw new Error(`Failed to release gradebook column: ${columnError.message}`);

    const graded = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: course.id,
      student_profile_id: student.private_profile_id,
      repositorySuffix: `feedback-ui-graded-${course.id}`
    });
    gradedSubmissionId = graded.submission_id;
    await releaseGrading(graded.grading_review_id, RELEASED_GRADE);

    const later = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: course.id,
      student_profile_id: student.private_profile_id,
      repositorySuffix: `feedback-ui-later-${course.id}`
    });
    activeSubmissionId = later.submission_id;
    activeGradingReviewId = later.grading_review_id;
  });

  test("gradebook card links to the earlier graded submission and shows its score on hover", async ({ page }) => {
    await gotoGradebook(page);
    const card = gradeCard(page);
    await expect(card).toBeVisible();

    const priorLink = card.getByRole("link", { name: /View feedback on earlier submission #1/ });
    await expect(priorLink).toBeVisible();
    await expect(priorLink).toHaveAttribute(
      "href",
      `/course/${course.id}/assignments/${assignmentId}/submissions/${gradedSubmissionId}`
    );
    await expect(card.getByRole("link", { name: `View submission for ${assignmentName}` })).toHaveAttribute(
      "href",
      `/course/${course.id}/assignments/${assignmentId}/submissions/${activeSubmissionId}`
    );

    const indicator = card.getByRole("button", { name: /Your earlier submission #1 was graded 77\/100/ });
    await expect(indicator).toBeVisible();
    await indicator.hover();
    await expect(page.getByRole("tooltip")).toContainText("has no released feedback yet");

    // The active submission has no feedback yet.
    await expect(card.getByText("Feedback available")).toHaveCount(0);
  });

  test("ungraded active submission page points at the graded submission", async ({ page }) => {
    await loginAsUser(page, student, course);
    await page.goto(`/course/${course.id}/assignments/${assignmentId}/submissions/${activeSubmissionId}`);
    // Nothing on #2 is released, so the page keeps landing on autograder output.
    await expect(page).toHaveURL(new RegExp(`/submissions/${activeSubmissionId}/(results|files)`));
    await expect(page.getByTestId("submission-status-chips")).toContainText("Active");
    await expect(page.getByTestId("submission-status-chips")).toContainText("Not graded yet");

    // Pointing elsewhere is a chip in the header row; its detail is in the tooltip.
    const chips = page.getByRole("group", { name: "Submission notices" });
    const feedbackChip = chips.getByRole("link", { name: "Feedback on #1" });
    await feedbackChip.hover();
    await expect(page.getByRole("tooltip")).toContainText("Feedback was released on submission #1");
    await expect(page.getByRole("tooltip")).toContainText(`#1 was graded ${RELEASED_GRADE}/100.`);
    await feedbackChip.click();

    await expect(page).toHaveURL(new RegExp(`/submissions/${gradedSubmissionId}(/|$)`));
    // Viewing a previous submission changes what the page means, so it is a strip, not a chip.
    const strip = page.getByRole("region", { name: "Submission notice" });
    await expect(strip).toContainText("Viewing a previous submission.");
    await expect(strip).toContainText("Your active submission is #2.");
    await expect(page.getByRole("link", { name: "Go to the active submission (#2)" })).toBeVisible();
    await expect(page.getByTestId("submission-status-chips")).toContainText(`Graded ${RELEASED_GRADE}/100`);
  });

  test("a submission with released feedback opens on the Grade tab", async ({ page }) => {
    await loginAsUser(page, student, course);
    await page.goto(`/course/${course.id}/assignments/${assignmentId}/submissions/${gradedSubmissionId}`);
    await expect(page).toHaveURL(new RegExp(`/submissions/${gradedSubmissionId}/grade`));
  });

  test("the submission switcher lists every submission with its status", async ({ page }) => {
    await loginAsUser(page, student, course);
    await page.goto(`/course/${course.id}/assignments/${assignmentId}/submissions/${activeSubmissionId}/files`);
    await page.getByTestId("submission-switcher").click();
    const list = page.locator('[data-scope="popover"][data-part="content"]').filter({ hasText: "Your submissions" });
    await expect(list).toBeVisible();
    await expect(list.getByRole("listitem")).toHaveCount(2);
    await expect(list.getByRole("listitem").nth(0)).toContainText("Not graded yet");
    await expect(list.getByRole("listitem").nth(1)).toContainText(`Graded ${RELEASED_GRADE}/100`);
    // Before the due date a student may still choose which submission is graded.
    await expect(list.getByRole("button", { name: "Make submission #1 active" })).toBeVisible();
    await expect(list).toContainText("You can change it until the due date.");
  });

  test("once the active submission is graded, the gradebook says feedback is available", async ({ page }) => {
    await releaseGrading(activeGradingReviewId, 90);
    await gotoGradebook(page);
    const card = gradeCard(page);
    await expect(card.getByText("Feedback available")).toBeVisible();
    // The earlier graded submission is still reachable.
    await expect(card.getByRole("link", { name: /View feedback on earlier submission #1/ })).toBeVisible();

    await page.goto(`/course/${course.id}/assignments/${assignmentId}/submissions/${activeSubmissionId}`);
    // Now that #2 has released feedback, it opens on Grade.
    await expect(page).toHaveURL(new RegExp(`/submissions/${activeSubmissionId}/grade`));
    await expect(page.getByTestId("submission-status-chips")).toContainText("Graded 90/100");
    // #1's feedback is still pointed at.
    await expect(
      page.getByRole("group", { name: "Submission notices" }).getByRole("link", { name: "Feedback on #1" })
    ).toBeVisible();
  });
});
