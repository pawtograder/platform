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

/**
 * An assignment with self-review enabled, due in three days, and a submission plus a self-review
 * for each of `submitters`; `completed` ones have their review assignment completed.
 */
async function seedSelfReviewAssignment(
  course: Course,
  submitters: { student: TestingUser; completed: boolean }[]
): Promise<number> {
  // Due in the future, so the deadline job never creates self-reviews of its own here.
  const assignment = await insertAssignment({
    class_id: course.id,
    name: "Self review column assignment",
    due_date: addDays(new Date(), 3).toUTCString(),
    release_date: addDays(new Date(), -3).toUTCString()
  });
  if (!assignment.self_review_rubric_id) throw new Error("insertAssignment did not create a self-review rubric");
  // insertAssignment seeds required self-review checks, which block completing the review.
  await supabase.from("rubric_checks").update({ is_required: false }).eq("rubric_id", assignment.self_review_rubric_id);
  await supabase
    .from("rubric_criteria")
    .update({ min_checks_per_submission: null })
    .eq("rubric_id", assignment.self_review_rubric_id);

  for (const { student, completed } of submitters) {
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
    if (completed) {
      const { error } = await supabase
        .from("review_assignments")
        .update({ completed_at: new Date().toISOString(), completed_by: student.private_profile_id })
        .eq("id", ra.id);
      if (error) throw new Error(`completing self-review failed: ${error.message}`);
    }
  }
  return assignment.id;
}

test.describe("Assignment Home: Self Review column", () => {
  // Serial: the second test completes the pending student's self-review.
  test.describe.configure({ mode: "serial", timeout: 180_000 });

  let course: Course;
  let instructor: TestingUser;
  /** [0] completed, [1] pending, [2] no submission. */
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
      [0, 1, 2].map((i) => ({
        name: `Self Review Column Student ${i}`,
        email: `sr-column-student-${i}-${stamp}@pawtograder.net`,
        role: "student" as const,
        class_id: course.id,
        useMagicLink: true
      }))
    );

    selfReviewAssignmentId = await seedSelfReviewAssignment(course, [
      { student: students[0], completed: true },
      { student: students[1], completed: false }
    ]);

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

  test("an assignment without a self-review has no column and no checkbox", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    await loginAsUser(page, instructor, course);
    await page.goto(`/course/${course.id}/manage/assignments/${plainAssignmentId}`);
    await expect(rowFor(page, students[0].private_profile_name)).toBeVisible({ timeout: 60_000 });
    await expect(headers(page).filter({ hasText: /^Self Review/ })).toHaveCount(0);
    await expect(selfReviewToggle(page)).toHaveCount(0);
  });
});

/**
 * On its own class and assignment, so it does not depend on the tests above. Statuses reload every
 * two minutes, so a self-review completed meanwhile still shows Pending; the release call checks
 * the statuses in the database and must refuse.
 */
test.describe("Assignment Home: a release under a Self Review filter checks statuses in the database", () => {
  test.describe.configure({ timeout: 180_000 });

  let course: Course;
  let instructor: TestingUser;
  let completed: TestingUser;
  let pending: TestingUser;
  let assignmentId: number;

  test.beforeAll(async () => {
    course = await createClass({ name: "Self review release check e2e" });
    const stamp = Date.now();
    [instructor] = await createUsersInClass([
      {
        name: "Release Check Instructor",
        email: `sr-check-instructor-${stamp}@pawtograder.net`,
        role: "instructor",
        class_id: course.id,
        useMagicLink: true
      }
    ]);
    [completed, pending] = await createUsersInClass(
      ["Completed", "Pending"].map((label) => ({
        name: `Release Check ${label} Student`,
        email: `sr-check-${label.toLowerCase()}-${stamp}@pawtograder.net`,
        role: "student" as const,
        class_id: course.id,
        useMagicLink: true
      }))
    );
    assignmentId = await seedSelfReviewAssignment(course, [
      { student: completed, completed: true },
      { student: pending, completed: false }
    ]);
  });

  async function pendingGradingReviewReleased(): Promise<boolean> {
    return gradingReviewReleased(assignmentId, { profileId: pending.private_profile_id });
  }

  test("a refused, unclear or mismatched call releases nothing and says which it was", async ({
    page,
    browserName
  }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    const completedName = completed.private_profile_name;
    const pendingName = pending.private_profile_name;
    await loginAsUser(page, instructor, course);
    await page.goto(`/course/${course.id}/manage/assignments/${assignmentId}`);
    await expect(rowFor(page, pendingName)).toBeVisible({ timeout: 60_000 });
    await expect(await cellFor(page, pendingName, "Self Review")).toHaveText("Pending", { timeout: 15_000 });

    await filterSelfReview(page, ["Pending"]);
    await expect(rowFor(page, completedName)).toHaveCount(0);
    await expect(rowFor(page, pendingName)).toBeVisible();
    await page.getByRole("button", { name: "All in view" }).click();
    const release = page.getByRole("button", { name: /^Release 1 selected submission$/ });
    await expect(release).toBeEnabled();

    // The database refuses the call (a lock conflict): the toast says nothing was released, the
    // controls unlock and the rows stay.
    const filteredRelease = "**/rest/v1/rpc/release_grading_reviews_if_self_review_matches*";
    const toastWith = (text: string) =>
      page.locator('[data-scope="toast"][data-part="root"]').filter({ hasText: text });
    await page.route(filteredRelease, (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: '{"code":"55P03","message":"could not obtain lock on row in relation \\"review_assignments\\""}'
      })
    );
    await releaseThroughIncompleteDialog(page, release);
    await expect(toastWith("Nothing was released")).toBeVisible({ timeout: 15_000 });
    await expect(rowFor(page, pendingName)).toBeVisible();
    await expect(release).toBeEnabled();
    expect(await pendingGradingReviewReleased()).toBe(false);
    await expect(toastWith("Nothing was released")).toHaveCount(0, { timeout: 30_000 });

    // A gateway error with no database code does not say whether the call committed, so the
    // toast says the result is unknown rather than that nothing was released.
    await page.unroute(filteredRelease);
    await page.route(filteredRelease, (route) =>
      route.fulfill({ status: 502, contentType: "text/plain", body: "Bad gateway" })
    );
    await releaseThroughIncompleteDialog(page, release);
    await expect(toastWith("Could not confirm the release")).toBeVisible({ timeout: 15_000 });
    await expect(toastWith("Nothing was released")).toHaveCount(0);
    await expect(release).toBeEnabled();
    expect(await pendingGradingReviewReleased()).toBe(false);
    await expect(toastWith("Could not confirm the release")).toHaveCount(0, { timeout: 30_000 });
    await page.unroute(filteredRelease);

    // The student completes their self-review. No reload has run, so the row still reads Pending.
    const { data: ra, error } = await supabase
      .from("review_assignments")
      .update({ completed_at: new Date().toISOString(), completed_by: pending.private_profile_id })
      .eq("assignment_id", assignmentId)
      .eq("assignee_profile_id", pending.private_profile_id)
      .select("id");
    expect(error).toBeNull();
    expect(ra).toHaveLength(1);
    await expect(await cellFor(page, pendingName, "Self Review")).toHaveText("Pending");

    await releaseThroughIncompleteDialog(page, release);
    await expect(page.getByText("Nothing was released", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(`${pendingName} is Completed.`, { exact: false })).toBeVisible();
    // The reload after the refusal takes the row out of the Pending filter, and so out of the
    // selection.
    await expect(rowFor(page, pendingName)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole("button", { name: /^Release \d+ selected submission/ })).toHaveCount(0);
    expect(await pendingGradingReviewReleased()).toBe(false);
  });
});

/**
 * A group submission is released for every member. Under a Self Review filter, a partner whose
 * status is outside the filter blocks the release, and the message names them.
 */
test.describe("Assignment Home: a filtered release of a group submission checks the partner", () => {
  test.describe.configure({ timeout: 180_000 });

  let course: Course;
  let instructor: TestingUser;
  let started: TestingUser;
  let partner: TestingUser;
  let assignmentId: number;

  test.beforeAll(async () => {
    course = await createClass({ name: "Self review group release e2e" });
    const stamp = Date.now();
    [instructor] = await createUsersInClass([
      {
        name: "Group Release Instructor",
        email: `sr-group-instructor-${stamp}@pawtograder.net`,
        role: "instructor",
        class_id: course.id,
        useMagicLink: true
      }
    ]);
    [started, partner] = await createUsersInClass(
      ["Started", "Partner"].map((label) => ({
        name: `Group Release ${label} Student`,
        email: `sr-group-${label.toLowerCase()}-${stamp}@pawtograder.net`,
        role: "student" as const,
        class_id: course.id,
        useMagicLink: true
      }))
    );
    const assignment = await insertAssignment({
      class_id: course.id,
      name: "Self review group release assignment",
      due_date: addDays(new Date(), 3).toUTCString(),
      release_date: addDays(new Date(), -3).toUTCString(),
      group_config: "groups"
    });
    assignmentId = assignment.id;
    const selfRubric = assignment.self_review_rubric_id;
    if (!selfRubric) throw new Error("insertAssignment did not create a self-review rubric");
    const { data: group, error: groupError } = await supabase
      .from("assignment_groups")
      .insert({ class_id: course.id, assignment_id: assignment.id, name: `srgrp${stamp.toString(36)}` })
      .select("id")
      .single();
    if (groupError) throw new Error(`group insert failed: ${groupError.message}`);
    const { error: membersError } = await supabase.from("assignment_groups_members").insert(
      [started, partner].map((m) => ({
        class_id: course.id,
        assignment_id: assignment.id,
        assignment_group_id: group.id,
        profile_id: m.private_profile_id,
        added_by: instructor.private_profile_id
      }))
    );
    if (membersError) throw new Error(`group members insert failed: ${membersError.message}`);
    const sub = await insertPreBakedSubmission({
      assignment_id: assignment.id,
      class_id: course.id,
      assignment_group_id: group.id
    });
    let { data: selfReview } = await supabase
      .from("submission_reviews")
      .select("id")
      .eq("submission_id", sub.submission_id)
      .eq("rubric_id", selfRubric)
      .maybeSingle();
    if (!selfReview) {
      const inserted = await supabase
        .from("submission_reviews")
        .insert({
          class_id: course.id,
          submission_id: sub.submission_id,
          rubric_id: selfRubric,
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
    const { error: raError } = await supabase.from("review_assignments").insert(
      [started, partner].map((m) => ({
        class_id: course.id,
        assignment_id: assignment.id,
        submission_id: sub.submission_id,
        submission_review_id: selfReview!.id,
        rubric_id: selfRubric,
        assignee_profile_id: m.private_profile_id,
        due_date: addDays(new Date(), 5).toISOString()
      }))
    );
    if (raError) throw new Error(`review assignment insert failed: ${raError.message}`);
    // One member opens the shared self-review: In Progress for them, Pending for the partner.
    const { error: graderError } = await supabase
      .from("submission_reviews")
      .update({ grader: started.private_profile_id })
      .eq("id", selfReview!.id);
    if (graderError) throw new Error(`starting the self-review failed: ${graderError.message}`);
  });

  test("a partner outside the filter blocks the release and is named", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    const startedName = started.private_profile_name;
    const partnerName = partner.private_profile_name;
    await loginAsUser(page, instructor, course);
    await page.goto(`/course/${course.id}/manage/assignments/${assignmentId}`);
    await expect(rowFor(page, startedName)).toBeVisible({ timeout: 60_000 });
    await expect(await cellFor(page, startedName, "Self Review")).toHaveText("In Progress", { timeout: 15_000 });
    await expect(await cellFor(page, partnerName, "Self Review")).toHaveText("Pending");

    await filterSelfReview(page, ["In Progress"]);
    await expect(rowFor(page, partnerName)).toHaveCount(0);
    await page.getByRole("button", { name: "All in view" }).click();
    await releaseThroughIncompleteDialog(page, page.getByRole("button", { name: /^Release 1 selected submission$/ }));

    await expect(page.getByText("Nothing was released", { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(`${startedName}'s partner ${partnerName} is Pending.`, { exact: false })).toBeVisible();
    await expect(page.getByText("Include Pending in the Self Review filter", { exact: false })).toBeVisible();
    expect(await gradingReviewReleased(assignmentId, { groupMember: started.private_profile_id })).toBe(false);
  });
});

/**
 * Clicks a Release button and confirms the "Some selected reviews are incomplete" dialog: these
 * fixtures never complete their grading reviews, and the Self Review check runs at release time.
 */
async function releaseThroughIncompleteDialog(page: Page, release: Locator) {
  await release.click();
  await page.getByRole("dialog").getByRole("button", { name: "Continue anyway" }).click();
}

/** Picks `statuses` in the Self Review column's filter. */
async function filterSelfReview(page: Page, statuses: string[]) {
  const filter = headers(page)
    .filter({ hasText: /^Self Review/ })
    .getByRole("combobox");
  for (const status of statuses) {
    await filter.fill(status);
    await filter.press("Enter");
  }
}

/** Whether the grading review of a student's active submission (their own, or their group's) is released. */
async function gradingReviewReleased(
  assignmentId: number,
  who: { profileId: string } | { groupMember: string }
): Promise<boolean> {
  let query = supabase
    .from("submissions")
    .select("grading_review_id")
    .eq("assignment_id", assignmentId)
    .eq("is_active", true);
  if ("profileId" in who) {
    query = query.eq("profile_id", who.profileId);
  } else {
    const { data: membership, error } = await supabase
      .from("assignment_groups_members")
      .select("assignment_group_id")
      .eq("assignment_id", assignmentId)
      .eq("profile_id", who.groupMember)
      .single();
    if (error) throw new Error(`no group: ${error.message}`);
    query = query.eq("assignment_group_id", membership.assignment_group_id);
  }
  const { data, error } = await query.single();
  if (error || !data?.grading_review_id) throw new Error(`no grading review: ${error?.message}`);
  const review = await supabase.from("submission_reviews").select("released").eq("id", data.grading_review_id).single();
  if (review.error) throw new Error(review.error.message);
  return review.data.released;
}
