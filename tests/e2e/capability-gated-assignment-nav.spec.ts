/**
 * User study 2, finding 1 (#1010): a TA sees only the Manage Assignments pages their role can use.
 * Each assignment side-menu item follows its capability, except the pages every grader can read
 * (Manage Due Date Exceptions, Grading Assignments, Manage Groups). A saved link to a page the role
 * can't use says so instead of redirecting (QA I-7), Grading Assignments opens on a tab the TA can use (QA
 * A-1), Sync Staff Team is for instructors only (QA A-2), and the Manage Assignments tab shows only
 * with at least one of its capabilities. Instructors see every item.
 */
import { expect, test, type Page } from "@playwright/test";
import { addDays } from "date-fns";
import {
  createClass,
  createUserInClass,
  insertAssignment,
  loginAsUser,
  supabase,
  type TestingUser
} from "./TestingUtils";

test.describe.configure({ mode: "serial" });

const NO_ACCESS = "You do not have access to this page";

test.describe("Manage Assignments shows a TA only what their role can use", () => {
  test.describe.configure({ timeout: 180_000 });
  let course: Awaited<ReturnType<typeof createClass>>;
  let instructor: TestingUser;
  let labTa: TestingUser;
  let officeHoursTa: TestingUser;
  let gradingTa: TestingUser;
  let assignmentId: number;
  let assignmentName: string;

  async function putOnNewRole(user: TestingUser, name: string, capabilities: string[]) {
    const { data: role, error } = await supabase
      .from("class_roles")
      .insert({ class_id: course.id, name })
      .select("id")
      .single();
    expect(error).toBeNull();
    // The insert trigger copies the Grader role's capabilities; replace them with exactly these.
    expect((await supabase.from("role_capabilities").delete().eq("role_id", role!.id)).error).toBeNull();
    expect(
      (
        await supabase
          .from("role_capabilities")
          .insert(capabilities.map((capability) => ({ role_id: role!.id, capability })))
      ).error
    ).toBeNull();
    expect(
      (
        await supabase
          .from("user_roles")
          .update({ class_role_id: role!.id })
          .eq("class_id", course.id)
          .eq("user_id", user.user_id)
      ).error
    ).toBeNull();
  }

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    course = await createClass({ name: `E2E Assignment Nav ${suffix}` });
    instructor = await createUserInClass({ role: "instructor", class_id: course.id });
    labTa = await createUserInClass({ role: "grader", class_id: course.id });
    officeHoursTa = await createUserInClass({ role: "grader", class_id: course.id });
    gradingTa = await createUserInClass({ role: "grader", class_id: course.id });
    const assignment = await insertAssignment({
      class_id: course.id,
      due_date: addDays(new Date(), 14).toISOString(),
      name: `E2E Assignment Nav ${suffix}`,
      assignment_slug: `e2e-nav-${suffix}`
    });
    assignmentId = assignment.id;
    assignmentName = assignment.title;
    await putOnNewRole(labTa, "Lab TA", ["manage_rubrics", "manage_review_assignments", "grant_extensions"]);
    await putOnNewRole(officeHoursTa, "Office Hours TA", ["help_students"]);
    await putOnNewRole(gradingTa, "Grading TA", ["grade_submissions"]);
  });

  const listUrl = () => `/course/${course.id}/manage/assignments`;
  const assignmentUrl = () => `${listUrl()}/${assignmentId}`;

  // useCapability is false while loading, so "hidden" only means something once a lookup has
  // succeeded and ClassCapabilitiesProvider has applied it.
  async function gotoLoaded(page: Page, url: string, heading: string | RegExp) {
    const lookup = page.waitForResponse((r) => r.url().includes("/rpc/user_class_capabilities") && r.ok());
    await page.goto(url);
    await expect(page.getByRole("heading", { name: heading }).first()).toBeVisible({ timeout: 60_000 });
    await lookup;
    await expect(page.locator('[data-capabilities-loaded="true"]').first()).toBeAttached();
  }

  const sideMenu = (page: Page) => page.getByRole("navigation", { name: "Assignment management" });

  test("a Lab TA's side menu lists only the pages their capabilities cover", async ({ page }) => {
    await loginAsUser(page, labTa, course, true, { navigateTo: false });
    await gotoLoaded(page, assignmentUrl(), /^Assignment:/);
    await expect(sideMenu(page).getByRole("link")).toHaveText([
      "Assignment Home",
      "Configure Rubric",
      "Manage Due Date Exceptions",
      "Grading Assignments",
      "Manage Groups"
    ]);
    await expect(page.getByRole("link", { name: "Manage Assignments" }).first()).toBeVisible();
  });

  test("a Lab TA who opens a saved link to a page they can't use is told so, with a way back", async ({ page }) => {
    await loginAsUser(page, labTa, course, true, { navigateTo: false });
    for (const subpage of ["edit", "test", "regrade-requests", "repositories", "test-insights"]) {
      await page.goto(`${assignmentUrl()}/${subpage}`);
      await expect(page.getByRole("heading", { name: NO_ACCESS }), subpage).toBeVisible({ timeout: 60_000 });
      await expect(page, subpage).toHaveURL(new RegExp(`${assignmentUrl()}/${subpage}$`));
      await expect(
        page.getByRole("region", { name: NO_ACCESS }).getByText("Contact your instructor if you need access.")
      ).toBeVisible();
    }
    await page.getByRole("link", { name: "Go to Assignment Home" }).click();
    await expect(page).toHaveURL(new RegExp(`${assignmentUrl()}$`));
  });

  test("a TA who can grade can try the assignment, but Test Insights needs Manage assignments", async ({ page }) => {
    await loginAsUser(page, gradingTa, course, true, { navigateTo: false });
    await gotoLoaded(page, assignmentUrl(), /^Assignment:/);
    // Due date exceptions, grading assignments and groups are readable by every grader.
    await expect(sideMenu(page).getByRole("link")).toHaveText([
      "Assignment Home",
      "Test Assignment",
      "Manage Due Date Exceptions",
      "Grading Assignments",
      "Manage Groups"
    ]);
    await page.goto(`${assignmentUrl()}/test-insights`);
    await expect(page.getByRole("heading", { name: NO_ACCESS })).toBeVisible({ timeout: 60_000 });
  });

  test("Grading Assignments opens on a tab a Lab TA can use", async ({ page }) => {
    await loginAsUser(page, labTa, course, true, { navigateTo: false });
    await gotoLoaded(page, `${assignmentUrl()}/reviews`, "Manage Review Assignments");
    await expect(page.getByRole("tab", { name: "All Assignments" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: "Grading Progress Dashboard" })).toHaveCount(0);
  });

  test("the Manage Assignments toolbar hides what a Lab TA can't use", async ({ page }) => {
    await loginAsUser(page, labTa, course, true, { navigateTo: false });
    const lookup = page.waitForResponse((r) => r.url().includes("/rpc/user_class_capabilities") && r.ok());
    await page.goto(listUrl());
    await expect(page.getByRole("link", { name: assignmentName }).first()).toBeVisible({ timeout: 60_000 });
    await lookup;
    await expect(page.locator('[data-capabilities-loaded="true"]').first()).toBeAttached();
    await expect(page.getByRole("button", { name: "Sync Staff Team" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "All regrade requests" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "New Assignment" })).toHaveCount(0);
  });

  test("a TA with no Manage Assignments capability has no tab, and a saved link says why", async ({ page }) => {
    await loginAsUser(page, officeHoursTa, course, true, { navigateTo: false });
    await gotoLoaded(page, assignmentUrl(), NO_ACCESS);
    await expect(page.getByRole("navigation", { name: "Course navigation" }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Manage Assignments" })).toHaveCount(0);
    await expect(sideMenu(page)).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Go to course home" })).toHaveAttribute("href", `/course/${course.id}`);
  });

  test("an instructor still sees every item, the dashboard tab and Sync Staff Team", async ({ page }) => {
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await gotoLoaded(page, assignmentUrl(), /^Assignment:/);
    for (const name of [
      "Edit Assignment",
      "Configure Rubric",
      "Test Assignment",
      "Manage Due Date Exceptions",
      "Grading Assignments",
      "Manage Groups",
      "Manage Regrade Requests",
      "Test Insights"
    ]) {
      await expect(sideMenu(page).getByRole("link", { name, exact: true }), name).toBeVisible();
    }
    await gotoLoaded(page, `${assignmentUrl()}/reviews`, "Manage Review Assignments");
    await expect(page.getByRole("tab", { name: "Grading Progress Dashboard" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await page.goto(listUrl());
    await expect(page.getByRole("button", { name: "Sync Staff Team" })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("link", { name: "All regrade requests" })).toBeVisible();
  });
});
