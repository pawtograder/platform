import { Course } from "@/utils/supabase/DatabaseTypes";
import { test, expect } from "../global-setup";
import { addDays } from "date-fns";
import dotenv from "dotenv";
import {
  createClass,
  createUsersInClass,
  insertAssignment,
  insertPreBakedSubmission,
  loginAsUser,
  supabase,
  updateSubmissionReviewWithTargetScore
} from "./TestingUtils";
import { assertStudentPageAccessible } from "./axeStudentA11y";

dotenv.config({ path: ".env.local", quiet: true });

test.describe("Student assignments dashboard score display", () => {
  test("Latest Submission shows autograder while pending, then total after grading completes", async ({ page }) => {
    const course: Course = await createClass();
    const [student] = await createUsersInClass([
      {
        name: "Dashboard Score Student",
        email: "dashboard-score-student@pawtograder.net",
        role: "student",
        class_id: course.id,
        useMagicLink: true
      }
    ]);

    const assignment = await insertAssignment({
      due_date: addDays(new Date(), -2).toUTCString(),
      class_id: course.id,
      name: "Dashboard Score Assignment"
    });

    const { grading_review_id } = await insertPreBakedSubmission({
      student_profile_id: student.private_profile_id,
      assignment_id: assignment.id,
      class_id: course.id
    });

    await loginAsUser(page, student, course);
    await page.goto(`/course/${course.id}/assignments`, { waitUntil: "networkidle", timeout: 30000 });

    await expect(page.getByRole("link", { name: "#1 (5/10)" })).toBeVisible();

    const finalTotal = 88;
    await updateSubmissionReviewWithTargetScore(grading_review_id, finalTotal, {
      completed_at: new Date().toISOString(),
      released: true
    });

    await page.reload({ waitUntil: "networkidle", timeout: 30000 });

    await expect(page.getByRole("link", { name: new RegExp(`#\\d+ \\(${finalTotal}/100\\)`) })).toBeVisible();
    await expect(page.getByRole("link", { name: "#1 (5/10)" })).not.toBeVisible();
    await assertStudentPageAccessible(page, "student assignments dashboard after grading");
  });

  // #1201: with hand-grading points on the assignment, the live total (which counts an ungraded
  // deduct-from-total criterion at full credit) stays hidden until release, and the student sees
  // the autograder score with "manual grading pending".
  test("with hand grading, shows the autograder score and manual grading pending until release", async ({ page }) => {
    const course: Course = await createClass();
    const [student] = await createUsersInClass([
      {
        name: "Pending Manual Grading Student",
        email: "pending-manual-grading-student@pawtograder.net",
        role: "student",
        class_id: course.id,
        useMagicLink: true
      }
    ]);
    const assignment = await insertAssignment({
      due_date: addDays(new Date(), -2).toUTCString(),
      class_id: course.id,
      name: "Pending Manual Grading Assignment"
    });
    // insertAssignment makes every point an autograder point; leave 50 for hand grading.
    const { error: pointsError } = await supabase
      .from("assignments")
      .update({ autograder_points: 50 })
      .eq("id", assignment.id);
    expect(pointsError).toBeNull();

    const { grading_review_id, submission_id } = await insertPreBakedSubmission({
      student_profile_id: student.private_profile_id,
      assignment_id: assignment.id,
      class_id: course.id
    });
    // An unreleased live total, as staff see it mid-grading.
    await updateSubmissionReviewWithTargetScore(grading_review_id, 75);

    await loginAsUser(page, student, course);
    await page.goto(`/course/${course.id}/assignments`, { waitUntil: "networkidle", timeout: 30000 });
    await expect(page.getByRole("link", { name: "#1 (5/10 autograder, manual grading pending)" })).toBeVisible();
    await expect(page.getByText("75/100")).toHaveCount(0);

    await page.goto(`/course/${course.id}/assignments/${assignment.id}`, { waitUntil: "networkidle", timeout: 30000 });
    await expect(page.getByRole("link", { name: "Manual grading pending" })).toBeVisible();
    await expect(page.getByText("75/100")).toHaveCount(0);

    await page.goto(`/course/${course.id}/assignments/${assignment.id}/submissions/${submission_id}/grade`, {
      waitUntil: "networkidle",
      timeout: 30000
    });
    await expect(page.getByTestId("manual-grading-pending")).toBeVisible();

    const finalTotal = 88;
    await updateSubmissionReviewWithTargetScore(grading_review_id, finalTotal, {
      completed_at: new Date().toISOString(),
      released: true
    });
    await page.goto(`/course/${course.id}/assignments`, { waitUntil: "networkidle", timeout: 30000 });
    await expect(page.getByRole("link", { name: new RegExp(`#\\d+ \\(${finalTotal}/100\\)`) })).toBeVisible();
  });
});
