/**
 * Instructor group management (issue #404): RPC publish flow, TableController-backed UI,
 * and GitHub async work when template_repo is set (asserted via repositories row).
 *
 * Chromium only: member picker uses chakra-react-select (flaky in WebKit in CI).
 *
 * Requires: local Supabase (`npx supabase start`), `.env.local` with service role keys,
 * and `npm run dev` on port 3000 (or set BASE_URL for deployed E2E).
 */
import { expect, test, type Page } from "@playwright/test";
import { addDays } from "date-fns";
import {
  createClass,
  createUserInClass,
  dismissTimeZonePreferenceModal,
  ensureTimeZonePreferenceInitialized,
  gotoCourseUrlWhenHeadingVisible,
  insertAssignment,
  insertPreBakedSubmission,
  supabase
} from "./TestingUtils";

test.describe.configure({ mode: "serial" });

test.describe("Instructor group management", () => {
  test.describe.configure({ timeout: 180_000 });
  let classId: number;
  let assignmentId: number;
  let instructorEmail: string;
  let instructorPassword: string;
  let instructorProfileId: string;
  let instructorUserId: string;
  let studentAName: string;
  let studentBName: string;
  let studentCName: string;
  let studentAProfileId: string;
  let studentBProfileId: string;
  let studentCProfileId: string;

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const course = await createClass({ name: `E2E Group Mgmt ${suffix}` });
    classId = course.id;

    const instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: `E2E Instructor ${suffix}`,
      email: `e2e-inst-grp-${suffix}@pawtograder.net`
    });
    instructorEmail = instructor.email;
    instructorPassword = instructor.password;
    instructorProfileId = instructor.private_profile_id;
    instructorUserId = instructor.user_id;

    const studentA = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Student A ${suffix}`,
      email: `e2e-stu-a-${suffix}@pawtograder.net`
    });
    studentAName = studentA.private_profile_name;
    studentAProfileId = studentA.private_profile_id;
    const studentB = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Student B ${suffix}`,
      email: `e2e-stu-b-${suffix}@pawtograder.net`
    });
    studentBName = studentB.private_profile_name;
    studentBProfileId = studentB.private_profile_id;
    const studentC = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Student C ${suffix}`,
      email: `e2e-stu-c-${suffix}@pawtograder.net`
    });
    studentCProfileId = studentC.private_profile_id;
    studentCName = studentC.private_profile_name;

    const assignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 14).toISOString(),
      name: `E2E Groups Assignment ${suffix}`,
      assignment_slug: `e2e-grp-${suffix}`,
      group_config: "groups",
      min_group_size: 1,
      max_group_size: 4,
      group_formation_deadline: addDays(new Date(), 14).toISOString()
    });
    assignmentId = assignment.id;
  });

  test("publish group changes (RPC + queue) and move student in same session", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only (chakra-react-select member picker is flaky in WebKit)");

    test.setTimeout(180_000);

    await ensureTimeZonePreferenceInitialized(page, "course");

    await page.goto("/sign-in");
    await page.getByLabel("Sign in email").fill(instructorEmail);
    await page.getByLabel("Sign in password").fill(instructorPassword);
    await page.getByRole("button", { name: "Sign in with email" }).click();
    await page.waitForURL((url) => !url.pathname.includes("/sign-in"), { timeout: 30_000 });
    await dismissTimeZonePreferenceModal(page, 15_000);

    await gotoCourseUrlWhenHeadingVisible(
      page,
      `/course/${classId}/manage/assignments/${assignmentId}/groups`,
      "Configure Groups"
    );

    const groupName = `e2egrp${Date.now().toString(36)}`;

    await page.getByRole("button", { name: "Create New Group" }).click();
    const createDialog = page.getByRole("dialog");
    await expect(createDialog.getByRole("heading", { name: "Create New Group" })).toBeVisible();
    await createDialog.locator('input[name="name"]').fill(groupName);

    const memberCombo = createDialog.getByRole("combobox").first();
    await memberCombo.click();
    await memberCombo.fill(studentAName.slice(0, 24));
    await page.getByRole("option", { name: new RegExp(studentAName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).click();
    await createDialog.getByRole("button", { name: "Save" }).click();

    await expect(page.getByText("Pending Changes")).toBeVisible();
    await page.getByRole("button", { name: "Publish Changes" }).click();

    await expect(page.getByText(/Changes published/i).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/permission sync\(s\) queued|group\(s\) created/i).first()).toBeVisible({
      timeout: 15_000
    });
    await expect(page.getByText("Moving students and updating GitHub permissions...")).toBeHidden({
      timeout: 120_000
    });

    let targetGroupId = "";
    await expect(async () => {
      const { data, error } = await supabase
        .from("assignment_groups")
        .select("id")
        .eq("assignment_id", assignmentId)
        .eq("name", groupName)
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBeDefined();
      targetGroupId = String(data!.id);
    }).toPass({ timeout: 60_000 });

    // Proves create_repo / async path ran (template_repo set); more reliable than queue depth in CI.
    await expect(async () => {
      const { data, error } = await supabase
        .from("repositories")
        .select("id")
        .eq("assignment_group_id", Number(targetGroupId))
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBeDefined();
    }).toPass({ timeout: 45_000 });

    await expect(async () => {
      const { data, error } = await supabase
        .from("assignment_groups_members")
        .select("id")
        .eq("assignment_id", assignmentId)
        .eq("profile_id", studentAProfileId)
        .eq("assignment_group_id", Number(targetGroupId))
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBeDefined();
    }).toPass({ timeout: 60_000 });

    const rowB = page.getByRole("row").filter({ hasText: studentBName });
    await rowB.getByRole("button", { name: /Move Student/i }).click();

    const moveDialog = page.getByRole("dialog");
    await expect(moveDialog.getByText(/Move student/i)).toBeVisible();

    const groupSelect = moveDialog.locator("select").first();
    await expect(async () => {
      await expect(groupSelect.locator(`option[value="${targetGroupId}"]`)).toBeAttached();
    }).toPass({ timeout: 60_000 });

    await groupSelect.selectOption(targetGroupId);
    await moveDialog.getByRole("button", { name: "Stage Changes" }).click();

    await expect(page.getByText("Pending Changes")).toBeVisible();
    await page.getByRole("button", { name: "Publish Changes" }).click();
    await expect(page.getByText(/Changes published/i).first()).toBeVisible({ timeout: 30_000 });
    // Toast can show before TableController refetch finishes; wait for publish overlay to clear.
    await expect(page.getByText("Moving students and updating GitHub permissions...")).toBeHidden({
      timeout: 120_000
    });

    await expect(async () => {
      const { data, error } = await supabase
        .from("assignment_groups_members")
        .select("id")
        .eq("assignment_id", assignmentId)
        .eq("profile_id", studentBProfileId)
        .eq("assignment_group_id", Number(targetGroupId))
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBeDefined();
    }).toPass({ timeout: 60_000 });
  });

  test("overwrite target groups from a prior assignment", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only (chakra-react-select member picker is flaky in WebKit)");

    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const sourceAssignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 7).toISOString(),
      name: `E2E Source Groups ${suffix}`,
      assignment_slug: `e2e-copy-source-${suffix}`,
      group_config: "groups",
      min_group_size: 1,
      max_group_size: 4,
      group_formation_deadline: addDays(new Date(), 7).toISOString()
    });
    const targetAssignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 21).toISOString(),
      name: `E2E Target Groups ${suffix}`,
      assignment_slug: `e2e-copy-target-${suffix}`,
      group_config: "groups",
      min_group_size: 1,
      max_group_size: 4,
      group_formation_deadline: addDays(new Date(), 21).toISOString()
    });

    const { data: sourceGroups, error: sourceGroupsError } = await supabase
      .from("assignment_groups")
      .insert([
        { assignment_id: sourceAssignment.id, class_id: classId, name: `copyalpha${suffix.slice(0, 4)}` },
        { assignment_id: sourceAssignment.id, class_id: classId, name: `copybeta${suffix.slice(0, 4)}` }
      ])
      .select("id, name");
    expect(sourceGroupsError).toBeNull();
    expect(sourceGroups).toHaveLength(2);

    const alphaGroup = sourceGroups!.find((group) => group.name.startsWith("copyalpha"));
    const betaGroup = sourceGroups!.find((group) => group.name.startsWith("copybeta"));
    expect(alphaGroup?.id).toBeDefined();
    expect(betaGroup?.id).toBeDefined();

    const { error: sourceMembersError } = await supabase.from("assignment_groups_members").insert([
      {
        assignment_id: sourceAssignment.id,
        class_id: classId,
        assignment_group_id: alphaGroup!.id,
        profile_id: studentAProfileId,
        added_by: instructorProfileId
      },
      {
        assignment_id: sourceAssignment.id,
        class_id: classId,
        assignment_group_id: betaGroup!.id,
        profile_id: studentBProfileId,
        added_by: instructorProfileId
      }
    ]);
    expect(sourceMembersError).toBeNull();

    const { data: staleGroup, error: staleGroupError } = await supabase
      .from("assignment_groups")
      .insert({
        assignment_id: targetAssignment.id,
        class_id: classId,
        name: `stale${suffix.slice(0, 6)}`
      })
      .select("id")
      .single();
    expect(staleGroupError).toBeNull();
    expect(staleGroup?.id).toBeDefined();

    const { data: submittedStaleGroup, error: submittedStaleGroupError } = await supabase
      .from("assignment_groups")
      .insert({
        assignment_id: targetAssignment.id,
        class_id: classId,
        name: `submittedstale${suffix.slice(0, 6)}`
      })
      .select("id")
      .single();
    expect(submittedStaleGroupError).toBeNull();
    expect(submittedStaleGroup?.id).toBeDefined();

    const { error: staleMembersError } = await supabase.from("assignment_groups_members").insert([
      {
        assignment_id: targetAssignment.id,
        class_id: classId,
        assignment_group_id: staleGroup!.id,
        profile_id: studentAProfileId,
        added_by: instructorProfileId
      },
      {
        assignment_id: targetAssignment.id,
        class_id: classId,
        assignment_group_id: staleGroup!.id,
        profile_id: studentBProfileId,
        added_by: instructorProfileId
      },
      {
        assignment_id: targetAssignment.id,
        class_id: classId,
        assignment_group_id: submittedStaleGroup!.id,
        profile_id: studentCProfileId,
        added_by: instructorProfileId
      }
    ]);
    expect(staleMembersError).toBeNull();

    const staleSubmission = await insertPreBakedSubmission({
      assignment_id: targetAssignment.id,
      class_id: classId,
      assignment_group_id: submittedStaleGroup!.id,
      student_profile_id: studentCProfileId,
      repositorySuffix: `copy-stale-${suffix}`
    });

    await ensureTimeZonePreferenceInitialized(page, "course");
    await page.goto("/sign-in");
    await page.getByLabel("Sign in email").fill(instructorEmail);
    await page.getByLabel("Sign in password").fill(instructorPassword);
    await page.getByRole("button", { name: "Sign in with email" }).click();
    await page.waitForURL((url) => !url.pathname.includes("/sign-in"), { timeout: 30_000 });
    await dismissTimeZonePreferenceModal(page, 15_000);

    await gotoCourseUrlWhenHeadingVisible(
      page,
      `/course/${classId}/manage/assignments/${targetAssignment.id}/groups`,
      "Configure Groups"
    );

    await page.getByRole("button", { name: "Copy Groups from Prior Assignment" }).click();
    const copyDialog = page.getByRole("alertdialog");
    await expect(
      copyDialog.getByRole("heading", { name: "Copy groups immediately from prior assignment" })
    ).toBeVisible();
    await expect(copyDialog.getByText(/This action is not staged/)).toBeVisible();
    await expect(copyDialog.getByText(/does not wait for the page's Publish Changes button/)).toBeVisible();
    await copyDialog.getByLabel("Prior assignment").selectOption(String(sourceAssignment.id));
    await copyDialog.getByRole("button", { name: "Overwrite Groups Now" }).click();

    await expect(page.getByText(/Groups copied/i).first()).toBeVisible({ timeout: 30_000 });

    await expect(async () => {
      const { data, error } = await supabase
        .from("assignment_groups_members")
        .select("profile_id, assignment_groups!inner(name)")
        .eq("assignment_id", targetAssignment.id)
        .in("profile_id", [studentAProfileId, studentBProfileId]);
      expect(error).toBeNull();
      expect(data).toHaveLength(2);

      const groupsByProfile = new Map(
        data!.map((membership) => [
          membership.profile_id,
          Array.isArray(membership.assignment_groups)
            ? membership.assignment_groups[0]?.name
            : membership.assignment_groups?.name
        ])
      );
      expect(groupsByProfile.get(studentAProfileId)).toBe(alphaGroup!.name);
      expect(groupsByProfile.get(studentBProfileId)).toBe(betaGroup!.name);
    }).toPass({ timeout: 60_000 });

    await expect(async () => {
      const { data, error } = await supabase
        .from("assignment_groups")
        .select("id")
        .eq("id", staleGroup!.id)
        .maybeSingle();
      expect(error).toBeNull();
      expect(data).toBeNull();
    }).toPass({ timeout: 60_000 });

    await expect(async () => {
      const { data, error } = await supabase
        .from("assignment_groups_members")
        .select("id")
        .eq("assignment_id", targetAssignment.id)
        .eq("profile_id", studentCProfileId)
        .maybeSingle();
      expect(error).toBeNull();
      expect(data).toBeNull();
    }).toPass({ timeout: 60_000 });

    // A group that has submissions is archived when it is emptied, not deleted (#1278). Its submission stays active,
    // so that its grade still counts, and is frozen with the group.
    await expect(async () => {
      const { data, error } = await supabase
        .from("assignment_groups")
        .select("archived_at, submissions(id, is_active)")
        .eq("id", submittedStaleGroup!.id)
        .single();
      expect(error).toBeNull();
      expect(data?.archived_at).not.toBeNull();
      expect(data?.submissions).toEqual([{ id: staleSubmission.submission_id, is_active: true }]);
    }).toPass({ timeout: 60_000 });
    const { error: frozenError } = await supabase
      .from("submission_reviews")
      .update({ tweak: 1 })
      .eq("submission_id", staleSubmission.submission_id);
    expect(frozenError?.message).toMatch(/belongs to an archived group/);
  });

  // #1279: Manage Groups showed groups as they were when the course first loaded them, and a
  // publish shortly after another could leave the page on pre-publish membership.

  async function signInAsInstructor(page: Page) {
    await ensureTimeZonePreferenceInitialized(page, "course");
    await page.goto("/sign-in");
    await page.getByLabel("Sign in email").fill(instructorEmail);
    await page.getByLabel("Sign in password").fill(instructorPassword);
    await page.getByRole("button", { name: "Sign in with email" }).click();
    await page.waitForURL((url) => !url.pathname.includes("/sign-in"), { timeout: 30_000 });
    await dismissTimeZonePreferenceModal(page, 15_000);
  }

  async function createGroupsAssignment(label: string, minSize: number, maxSize: number) {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 30).toISOString(),
      name: `E2E ${label} ${suffix}`,
      assignment_slug: `e2e-${label.toLowerCase().replace(/[^a-z]+/g, "-")}-${suffix}`,
      group_config: "groups",
      min_group_size: minSize,
      max_group_size: maxSize,
      group_formation_deadline: addDays(new Date(), 30).toISOString()
    });
  }

  /** Inserts a group with members directly, as another tab, a student or an edge function would. */
  async function insertGroup(assignment_id: number, name: string, profileIds: string[]) {
    const { data: group, error } = await supabase
      .from("assignment_groups")
      .insert({ assignment_id, class_id: classId, name })
      .select("id")
      .single();
    expect(error).toBeNull();
    if (profileIds.length > 0) {
      const { error: membersError } = await supabase.from("assignment_groups_members").insert(
        profileIds.map((profile_id) => ({
          assignment_id,
          class_id: classId,
          assignment_group_id: group!.id,
          profile_id,
          added_by: instructorProfileId
        }))
      );
      expect(membersError).toBeNull();
    }
    return group!.id;
  }

  /**
   * Waits until `tabs` browser tabs opened since `since` hold a lease on the class staff channel.
   * safe_broadcast skips channels without one, so a change made earlier would never be sent.
   */
  async function waitForStaffChannelLeases(since: Date, tabs: number) {
    await expect
      .poll(
        async () => {
          const { data } = await supabase
            .from("realtime_channel_subscriptions")
            .select("client_id")
            .eq("channel", `class:${classId}:staff`)
            .eq("user_id", instructorUserId)
            .gte("updated_at", since.toISOString())
            .gt("lease_expires_at", new Date().toISOString());
          return new Set((data ?? []).map((row) => row.client_id)).size;
        },
        { timeout: 30_000 }
      )
      .toBeGreaterThanOrEqual(tabs);
  }

  function studentRow(page: Page, studentName: string) {
    return page.getByRole("row").filter({ hasText: studentName });
  }

  async function stageMove(page: Page, studentName: string, groupId: number) {
    await studentRow(page, studentName)
      .getByRole("button", { name: /Move Student/i })
      .click();
    const moveDialog = page.getByRole("dialog");
    const groupSelect = moveDialog.locator("select").first();
    await expect(groupSelect.locator(`option[value="${groupId}"]`)).toBeAttached();
    await groupSelect.selectOption(String(groupId));
    await moveDialog.getByRole("button", { name: "Stage Changes" }).click();
    await expect(page.getByText("Pending Changes")).toBeVisible();
  }

  async function publish(page: Page) {
    await page.getByRole("button", { name: "Publish Changes" }).click();
    // The staged changes clear only when the publish succeeds (an earlier publish's toast may
    // still be showing), and the overlay stays up until the page has refetched the groups.
    await expect(page.getByText("Pending Changes")).toBeHidden({ timeout: 30_000 });
    await expect(page.getByText(/Changes published/i).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Moving students and updating GitHub permissions...")).toBeHidden({
      timeout: 120_000
    });
  }

  test("groups formed elsewhere show after navigating away and back, without a reload", async ({
    page,
    browserName
  }) => {
    test.skip(browserName !== "chromium", "Chromium only, like the rest of this serial file");

    const assignment = await createGroupsAssignment("Nav Back", 1, 4);
    await signInAsInstructor(page);
    const opened = new Date();
    await gotoCourseUrlWhenHeadingVisible(
      page,
      `/course/${classId}/manage/assignments/${assignment.id}/groups`,
      "Configure Groups"
    );
    // The course now caches this class's groups, none of them for this assignment yet.
    await expect(studentRow(page, studentAName)).toContainText("no group");
    await waitForStaffChannelLeases(opened, 1);

    const groupName = `navback${Date.now().toString(36)}`;
    await insertGroup(assignment.id, groupName, [studentAProfileId, studentBProfileId]);

    // Client-side navigation keeps the course and its cache; only a full reload used to show the group.
    const nav = page.getByRole("navigation", { name: "Assignment management" });
    await nav.getByRole("link", { name: "Manage Due Date Exceptions" }).click();
    await page.waitForURL(/\/due-date-exceptions$/);
    await nav.getByRole("link", { name: "Manage Groups" }).click();
    await expect(page.getByRole("heading", { name: "Configure Groups" })).toBeVisible();

    await expect(studentRow(page, studentAName)).toContainText(groupName, { timeout: 30_000 });
    await expect(studentRow(page, studentBName)).toContainText(groupName);
  });

  test("move, publish, then move back and publish at once: membership and sizes are current", async ({
    page,
    browserName
  }) => {
    test.skip(browserName !== "chromium", "Chromium only, like the rest of this serial file");

    // Groups of exactly two, so a stale view of either move shows a size error.
    const assignment = await createGroupsAssignment("Quick Moves", 2, 2);
    const suffix = Math.random().toString(36).slice(2, 8);
    const studentD = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Student D ${suffix}`,
      email: `e2e-stu-d-${suffix}@pawtograder.net`
    });
    const groupOne = `quickone${suffix}`;
    const groupTwo = `quicktwo${suffix}`;
    const groupOneId = await insertGroup(assignment.id, groupOne, [studentAProfileId, studentBProfileId]);
    const groupTwoId = await insertGroup(assignment.id, groupTwo, [studentCProfileId, studentD.private_profile_id]);

    await signInAsInstructor(page);
    await gotoCourseUrlWhenHeadingVisible(
      page,
      `/course/${classId}/manage/assignments/${assignment.id}/groups`,
      "Configure Groups"
    );
    await expect(studentRow(page, studentAName)).toContainText(groupOne);

    await stageMove(page, studentAName, groupTwoId);
    await publish(page);
    await expect(studentRow(page, studentAName)).toContainText(groupTwo);
    await expect(studentRow(page, studentAName)).toContainText("Group is too large (max: 2, current: 3)");

    // Straight back. Before #1279 this publish's refresh was refused as "too frequent" and the page
    // kept the state above: student A in the wrong group, both groups flagged.
    await stageMove(page, studentAName, groupOneId);
    await publish(page);

    await expect(studentRow(page, studentAName)).toContainText(groupOne);
    await expect(studentRow(page, studentAName)).toContainText("OK");
    await expect(studentRow(page, studentBName)).toContainText("OK");
    await expect(studentRow(page, studentD.private_profile_name)).toContainText("OK");
    await expect(page.getByText(/Group is too (small|large)/)).toHaveCount(0);
  });

  test("a publish in one tab shows in another without a reload", async ({ browser, browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only, like the rest of this serial file");

    // Groups of exactly two. Student A leaves a group that keeps a member, so the old group must be
    // refreshed too: a stale copy would still hold A (and sort first), and would not show C's group
    // as too small.
    const assignment = await createGroupsAssignment("Two Tabs", 2, 2);
    const suffix = Math.random().toString(36).slice(2, 8);
    const groupOne = `tabone${suffix}`;
    const groupTwo = `tabtwo${suffix}`;
    await insertGroup(assignment.id, groupOne, [studentAProfileId, studentCProfileId]);
    const groupTwoId = await insertGroup(assignment.id, groupTwo, [studentBProfileId]);
    const url = `/course/${classId}/manage/assignments/${assignment.id}/groups`;

    const contextOne = await browser.newContext();
    const contextTwo = await browser.newContext();
    try {
      const pageOne = await contextOne.newPage();
      const pageTwo = await contextTwo.newPage();
      await signInAsInstructor(pageOne);
      await signInAsInstructor(pageTwo);
      const opened = new Date();
      await gotoCourseUrlWhenHeadingVisible(pageOne, url, "Configure Groups");
      await gotoCourseUrlWhenHeadingVisible(pageTwo, url, "Configure Groups");
      await expect(studentRow(pageTwo, studentAName)).toContainText(groupOne);
      await waitForStaffChannelLeases(opened, 2);

      await stageMove(pageOne, studentAName, groupTwoId);
      await publish(pageOne);

      await expect(studentRow(pageTwo, studentAName)).toContainText(groupTwo, { timeout: 30_000 });
      await expect(studentRow(pageTwo, studentAName)).toContainText("OK");
      await expect(studentRow(pageTwo, studentBName)).toContainText("OK");
      await expect(studentRow(pageTwo, studentCName)).toContainText(groupOne);
      await expect(studentRow(pageTwo, studentCName)).toContainText("Group is too small (min: 2, current: 1)");
    } finally {
      await contextOne.close();
      await contextTwo.close();
    }
  });
});
