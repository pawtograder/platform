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

  test("ungraded active submission page lists the graded submission", async ({ page }) => {
    await loginAsUser(page, student, course);
    await page.goto(`/course/${course.id}/assignments/${assignmentId}/submissions/${activeSubmissionId}`);
    const banner = page.getByRole("region", { name: "Graded submissions" });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Feedback was released on submission #1");
    await banner.getByRole("link", { name: `Submission #1 — ${RELEASED_GRADE}/100` }).click();

    await expect(page).toHaveURL(new RegExp(`/submissions/${gradedSubmissionId}(/|$)`));
    await expect(page.getByText("Viewing a previous submission.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Go to the active submission (#2)" })).toBeVisible();
    // Only the viewed submission has feedback, so there is nothing else to point at.
    await expect(page.getByRole("region", { name: "Graded submissions" })).toHaveCount(0);
  });

  test("once the active submission is graded, the gradebook says feedback is available", async ({ page }) => {
    await releaseGrading(activeGradingReviewId, 90);
    await gotoGradebook(page);
    const card = gradeCard(page);
    await expect(card.getByText("Feedback available")).toBeVisible();
    // The earlier graded submission is still reachable.
    await expect(card.getByRole("link", { name: /View feedback on earlier submission #1/ })).toBeVisible();

    await page.goto(`/course/${course.id}/assignments/${assignmentId}/submissions/${activeSubmissionId}`);
    const banner = page.getByRole("region", { name: "Graded submissions" });
    await expect(banner.getByText("Submission #2 — 90/100 (active, viewing now)")).toBeVisible();
    await expect(banner.getByRole("link", { name: `Submission #1 — ${RELEASED_GRADE}/100` })).toBeVisible();
  });
});
