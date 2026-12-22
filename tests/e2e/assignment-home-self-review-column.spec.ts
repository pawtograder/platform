/**
 * Browser coverage for the "Self Review" column of the instructor submissions table on Assignment
 * Home (assignmentsTable.tsx, #1052).
 *
 * The column reads get_self_review_status_for_assignment and uses the labels of the Grading
 * Assignments "Self reviews" tab. It has a show/hide checkbox like the other optional columns, and
 * an assignment without a self-review gets neither the column nor the checkbox.
 *
 * Chromium only: the suite checks table renders, not browser differences.
 */
import { expect, test } from "@playwright/test";
import { addDays } from "date-fns";
import type { Locator, Page } from "@playwright/test";
import type { Course } from "@/utils/supabase/DatabaseTypes";
import {
  createClass,
  createUsersInClass,
  insertAssignment,
  insertPreBakedSubmission,
  loginAsUser,
  supabase,
  type TestingUser
} from "./TestingUtils";

test.describe.configure({ mode: "serial" });

/** The submissions table; the dashboard renders other tables, but only this one has bulk selection. */
function submissionsTable(page: Page): Locator {
  return page
    .locator("table")
    .filter({ has: page.getByRole("checkbox", { name: "Select all rows matching current filters" }) });
}

function headers(page: Page): Locator {
  return submissionsTable(page).locator("thead th");
}

function rowFor(page: Page, studentName: string): Locator {
  return submissionsTable(page).locator("tbody tr").filter({ hasText: studentName });
}

/** The body cell for `studentName` under the header whose text starts with `headerText`. */
async function cellFor(page: Page, studentName: string, headerText: string): Promise<Locator> {
  const texts = await headers(page).allInnerTexts();
  const index = texts.findIndex((t) => t.trim().startsWith(headerText));
  expect(index, `header "${headerText}" in ${JSON.stringify(texts)}`).toBeGreaterThanOrEqual(0);
  return rowFor(page, studentName).locator("td").nth(index);
}

function selfReviewToggle(page: Page): Locator {
  return page.locator("label").filter({ hasText: /^Self Review$/ });
}

test.describe("Assignment Home: Self Review column", () => {
  test.describe.configure({ timeout: 180_000 });

  let course: Course;
  let instructor: TestingUser;
  /** [0] completed, [1] pending, [2] no submission, [3] pending (for the stale-status test). */
  let students: TestingUser[];
  let selfReviewAssignmentId: number;
  let plainAssignmentId: number;

  test.beforeAll(async () => {
    course = await createClass({ name: "Self review column e2e" });
    const stamp = Date.now();
    [instructor] = await createUsersInClass([
      {
        name: "Self Review Column Instructor",
        email: `sr-column-instructor-${stamp}@pawtograder.net`,
        role: "instructor",
        class_id: course.id,
        useMagicLink: true
      }
    ]);
    students = await createUsersInClass(
      [0, 1, 2, 3].map((i) => ({
        name: `Self Review Column Student ${i}`,
        email: `sr-column-student-${i}-${stamp}@pawtograder.net`,
        role: "student" as const,
        class_id: course.id,
        useMagicLink: true
      }))
    );

    // Due in the future, so the deadline job never creates self-reviews of its own here.
    const assignment = await insertAssignment({
      class_id: course.id,
      name: "Self review column assignment",
      due_date: addDays(new Date(), 3).toUTCString(),
      release_date: addDays(new Date(), -3).toUTCString()
    });
    selfReviewAssignmentId = assignment.id;
    if (!assignment.self_review_rubric_id) throw new Error("insertAssignment did not create a self-review rubric");
    // insertAssignment seeds required self-review checks, which block completing the review.
    await supabase
      .from("rubric_checks")
      .update({ is_required: false })
      .eq("rubric_id", assignment.self_review_rubric_id);
    await supabase
      .from("rubric_criteria")
      .update({ min_checks_per_submission: null })
      .eq("rubric_id", assignment.self_review_rubric_id);

    for (const [i, student] of [students[0], students[1], students[3]].entries()) {
      const sub = await insertPreBakedSubmission({
        assignment_id: assignment.id,
        class_id: course.id,
        student_profile_id: student.private_profile_id
      });
      let { data: selfReview } = await supabase
        .from("submission_reviews")
        .select("id")
        .eq("submission_id", sub.submission_id)
        .eq("rubric_id", assignment.self_review_rubric_id)
        .maybeSingle();
      if (!selfReview) {
        const inserted = await supabase
          .from("submission_reviews")
          .insert({
            class_id: course.id,
            submission_id: sub.submission_id,
            rubric_id: assignment.self_review_rubric_id,
            name: "Self Review",
            total_score: 0,
            released: false,
            tweak: 0
          })
          .select("id")
          .single();
        if (inserted.error) throw new Error(`self-review insert failed: ${inserted.error.message}`);
        selfReview = inserted.data;
      }
      const { data: ra, error: raError } = await supabase
        .from("review_assignments")
        .insert({
          class_id: course.id,
          assignment_id: assignment.id,
          submission_id: sub.submission_id,
          submission_review_id: selfReview.id,
          rubric_id: assignment.self_review_rubric_id,
          assignee_profile_id: student.private_profile_id,
          due_date: addDays(new Date(), 5).toISOString()
        })
        .select("id")
        .single();
      if (raError) throw new Error(`review assignment insert failed: ${raError.message}`);
      if (i === 0) {
        const { error } = await supabase
          .from("review_assignments")
          .update({ completed_at: new Date().toISOString(), completed_by: student.private_profile_id })
          .eq("id", ra.id);
        if (error) throw new Error(`completing self-review failed: ${error.message}`);
      }
    }

    const plain = await insertAssignment({
      class_id: course.id,
      name: "No self review assignment",
      due_date: addDays(new Date(), 3).toUTCString(),
      release_date: addDays(new Date(), -3).toUTCString()
    });
    plainAssignmentId = plain.id;
    if (!plain.self_review_setting_id) throw new Error("insertAssignment did not create self-review settings");
    const { error: disableError } = await supabase
      .from("assignment_self_review_settings")
      .update({ enabled: false })
      .eq("id", plain.self_review_setting_id);
    if (disableError) throw new Error(`disabling self-review failed: ${disableError.message}`);
    await insertPreBakedSubmission({
      assignment_id: plain.id,
      class_id: course.id,
      student_profile_id: students[0].private_profile_id
    });
  });

  test("shows each student's self-review status and hides with its checkbox", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    const [completed, pending, nonSubmitter] = students.map((s) => s.private_profile_name);
    await loginAsUser(page, instructor, course);
    await page.goto(`/course/${course.id}/manage/assignments/${selfReviewAssignmentId}`);
    await expect(rowFor(page, completed)).toBeVisible({ timeout: 60_000 });
    await expect(headers(page).filter({ hasText: /^Self Review/ })).toHaveCount(1);

    await expect(await cellFor(page, completed, "Self Review")).toHaveText("Completed", { timeout: 15_000 });
    await expect(await cellFor(page, pending, "Self Review")).toHaveText("Pending");
    await expect(await cellFor(page, nonSubmitter, "Self Review")).toHaveText("—");

    await selfReviewToggle(page).first().click();
    await expect(headers(page).filter({ hasText: /^Self Review/ })).toHaveCount(0);
    await selfReviewToggle(page).first().click();
    await expect(headers(page).filter({ hasText: /^Self Review/ })).toHaveCount(1);
  });

  // Runs after the test above: it completes the pending student's self-review.
  test("hiding the column drops its filter, so it cannot narrow a bulk action", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    const [completed, pending, nonSubmitter] = students.map((s) => s.private_profile_name);
    await loginAsUser(page, instructor, course);
    await page.goto(`/course/${course.id}/manage/assignments/${selfReviewAssignmentId}`);
    await expect(rowFor(page, pending)).toBeVisible({ timeout: 60_000 });
    await expect(headers(page).filter({ hasText: /^Self Review/ })).toHaveCount(1);
    await expect(await cellFor(page, pending, "Self Review")).toHaveText("Pending", { timeout: 15_000 });

    const filter = headers(page)
      .filter({ hasText: /^Self Review/ })
      .getByRole("combobox");
    await expect(filter).toBeEnabled();
    await filter.fill("Pending");
    await filter.press("Enter");
    await expect(rowFor(page, completed)).toHaveCount(0);
    await expect(rowFor(page, nonSubmitter)).toHaveCount(0);
    await expect(rowFor(page, pending)).toBeVisible();

    await selfReviewToggle(page).first().click();
    await expect(headers(page).filter({ hasText: /^Self Review/ })).toHaveCount(0);
    for (const name of [completed, pending, nonSubmitter]) {
      await expect(rowFor(page, name)).toBeVisible();
    }

    // Completed while the column is hidden, so no status refresh runs.
    const { data: ra, error } = await supabase
      .from("review_assignments")
      .update({ completed_at: new Date().toISOString(), completed_by: students[1].private_profile_id })
      .eq("assignment_id", selfReviewAssignmentId)
      .eq("assignee_profile_id", students[1].private_profile_id)
      .select("id");
    expect(error).toBeNull();
    expect(ra).toHaveLength(1);

    await selfReviewToggle(page).first().click();
    await expect(await cellFor(page, pending, "Self Review")).toHaveText("Completed", { timeout: 15_000 });
    for (const name of [completed, pending, nonSubmitter]) {
      await expect(rowFor(page, name)).toBeVisible();
    }
  });

  test("statuses that fail to refresh keep the filtered rows and block bulk release until a retry", async ({
    page,
    browserName
  }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    // The block starts once the last successful load is 90 s old.
    test.setTimeout(300_000);
    // Student 1 was completed by the test above; student 3 is the one Pending student left.
    const [completed, , nonSubmitter, pending] = students.map((s) => s.private_profile_name);
    const completedEarlier = students[1].private_profile_name;
    await loginAsUser(page, instructor, course);
    await page.goto(`/course/${course.id}/manage/assignments/${selfReviewAssignmentId}`);
    await expect(rowFor(page, pending)).toBeVisible({ timeout: 60_000 });
    await expect(await cellFor(page, pending, "Self Review")).toHaveText("Pending", { timeout: 15_000 });

    const filter = headers(page)
      .filter({ hasText: /^Self Review/ })
      .getByRole("combobox");
    await filter.fill("Pending");
    await filter.press("Enter");
    await expect(rowFor(page, completed)).toHaveCount(0);
    await expect(rowFor(page, completedEarlier)).toHaveCount(0);
    await expect(rowFor(page, nonSubmitter)).toHaveCount(0);
    await expect(rowFor(page, pending)).toBeVisible();
    await page.getByRole("button", { name: "All in view" }).click();
    const release = page.getByRole("button", { name: /^Release 1 selected submission$/ });
    await expect(release).toBeEnabled();

    // Every status refresh now fails. Touch the pending review so a refresh runs (realtime, or the
    // one-minute refresh at the latest).
    await page.route("**/rest/v1/rpc/get_self_review_status_for_assignment*", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"status refresh failed"}' })
    );
    const { error } = await supabase
      .from("review_assignments")
      .update({ due_date: addDays(new Date(), 6).toISOString() })
      .eq("assignment_id", selfReviewAssignmentId)
      .eq("assignee_profile_id", students[3].private_profile_id);
    expect(error).toBeNull();

    await expect(page.getByTestId("self-review-status-error").filter({ visible: true })).toContainText("Out of date", {
      timeout: 90_000
    });
    // Blocked once the last successful load is older than 90 s.
    await expect(page.getByTestId("self-review-bulk-blocked")).toBeVisible({ timeout: 120_000 });
    await expect(release).toBeDisabled();
    // The filter and the rows it picked are unchanged.
    await expect(rowFor(page, pending)).toBeVisible();
    await expect(rowFor(page, completed)).toHaveCount(0);
    await expect(rowFor(page, nonSubmitter)).toHaveCount(0);

    await page.unroute("**/rest/v1/rpc/get_self_review_status_for_assignment*");
    await page
      .getByTestId("self-review-status-error")
      .filter({ visible: true })
      .getByRole("button", { name: "Retry" })
      .click();
    await expect(page.getByTestId("self-review-status-error").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByTestId("self-review-bulk-blocked")).toHaveCount(0);
    await expect(await cellFor(page, pending, "Self Review")).toHaveText("Pending");
    await expect(rowFor(page, completed)).toHaveCount(0);
    await expect(release).toBeEnabled();
  });

  test("an assignment without a self-review has no column and no checkbox", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    await loginAsUser(page, instructor, course);
    await page.goto(`/course/${course.id}/manage/assignments/${plainAssignmentId}`);
    await expect(rowFor(page, students[0].private_profile_name)).toBeVisible({ timeout: 60_000 });
    await expect(headers(page).filter({ hasText: /^Self Review/ })).toHaveCount(0);
    await expect(selfReviewToggle(page)).toHaveCount(0);
  });
});
