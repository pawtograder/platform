/**
 * #1278: an instructor splits and merges groups on Manage Groups, and sees the repository copies that follow.
 *
 * Nothing here reaches GitHub. The assignments are released next week, so publishing creates no repository and every
 * copy waits for one. The commits that the page previews come from a stand-in for repository-head-info.
 */
import type { Course } from "@/utils/supabase/DatabaseTypes";
import type { Page } from "@playwright/test";
import { addDays } from "date-fns";
import { expect, test } from "../global-setup";
import {
  createClass,
  createUserInClass,
  gotoCourseUrlWhenHeadingVisible,
  insertAssignment,
  loginAsUser,
  supabase,
  type TestingUser
} from "./TestingUtils";

const SUBMITTED_SHA = "a1".repeat(20);
const LATEST_SHA = "b2".repeat(20);
const SETTING = "group_repo_transitions_enabled";

test.describe("splitting and merging groups", () => {
  // One at a time: they share the site setting. Only the chromium project has this file (SHARED_SETTING_TEST_PATTERNS),
  // so no other browser turns the setting off meanwhile.
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let course: Course;
  let instructor: TestingUser;
  let grader: TestingUser;
  let students: TestingUser[];
  let settingBefore: string | undefined;
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  test.beforeAll(async () => {
    const { data: setting, error } = await supabase.from("system_settings").select("value").eq("key", SETTING).single();
    expect(error).toBeNull();
    settingBefore = JSON.stringify(setting!.value);
    expect((await supabase.from("system_settings").update({ value: true }).eq("key", SETTING)).error).toBeNull();

    course = await createClass({ name: `E2E Group Transitions ${suffix}` });
    instructor = await createUserInClass({ role: "instructor", class_id: course.id });
    grader = await createUserInClass({ role: "grader", class_id: course.id });
    students = [];
    for (let i = 0; i < 4; i++) students.push(await createUserInClass({ role: "student", class_id: course.id }));

    // This class's graders can manage and publish groups. That doesn't let them split or merge.
    const { data: role, error: roleError } = await supabase
      .from("class_roles")
      .select("id")
      .eq("class_id", course.id)
      .eq("default_for", "grader")
      .single();
    expect(roleError).toBeNull();
    const { error: capabilityError } = await supabase.from("role_capabilities").insert([
      { role_id: role!.id, capability: "manage_groups" },
      { role_id: role!.id, capability: "publish_groups" }
    ]);
    expect(capabilityError).toBeNull();
  });

  test.afterAll(async () => {
    if (settingBefore === undefined) return;
    const { error } = await supabase
      .from("system_settings")
      .update({ value: JSON.parse(settingBefore) })
      .eq("key", SETTING);
    expect(error).toBeNull();
  });

  const must = async <T>(query: PromiseLike<{ data: T; error: unknown }>): Promise<NonNullable<T>> => {
    const { data, error } = await query;
    expect(error).toBeNull();
    return data!;
  };

  /** An assignment with groups red (students 0 and 1) and blue (2 and 3). Red has a repository and a submission. */
  async function setUp(name: string) {
    const assignment = await insertAssignment({
      class_id: course.id,
      due_date: addDays(new Date(), 14).toISOString(),
      release_date: addDays(new Date(), 7).toISOString(),
      name: `${name} ${suffix}`,
      assignment_slug: `${name}-${suffix}`,
      repo_mode: "template_only_staff",
      group_config: "both",
      min_group_size: 1,
      max_group_size: 4
    });
    const assignment_id = assignment.id;
    const class_id = course.id;
    const names = { red: `${name}-red`, blue: `${name}-blue` };
    const groups = await must(
      supabase
        .from("assignment_groups")
        .insert([
          { assignment_id, class_id, name: names.red },
          { assignment_id, class_id, name: names.blue }
        ])
        .select("id, name")
    );
    const red = groups.find((g) => g.name === names.red)!.id;
    const blue = groups.find((g) => g.name === names.blue)!.id;
    await must(
      supabase
        .from("assignment_groups_members")
        .insert(
          students.map((student, i) => ({
            assignment_id,
            class_id,
            assignment_group_id: i < 2 ? red : blue,
            profile_id: student.private_profile_id,
            added_by: instructor.private_profile_id
          }))
        )
        .select("id")
    );
    const repository = await must(
      supabase
        .from("repositories")
        .insert({
          assignment_id,
          class_id,
          assignment_group_id: red,
          repository: `e2e-not-a-real-org/${names.red}-${suffix}`,
          is_github_ready: true
        })
        .select("id, repository")
        .single()
    );
    await must(
      supabase
        .from("submissions")
        .insert({
          assignment_id,
          class_id,
          assignment_group_id: red,
          repository_id: repository.id,
          repository: repository.repository,
          sha: SUBMITTED_SHA,
          run_number: 1,
          run_attempt: 1
        })
        .select("id")
        .single()
    );
    return { assignment_id, red, blue, names, repository };
  }

  /** Answers repository-head-info: every repository is at LATEST_SHA. */
  async function mockHeads(page: Page) {
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    await page.route("**/functions/v1/repository-head-info", async (route) => {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      const { repository_ids } = route.request().postDataJSON() as { repository_ids: number[] };
      await route.fulfill({
        headers,
        json: {
          repositories: repository_ids.map((repository_id) => ({
            repository_id,
            repository: "e2e",
            git_provider: "github",
            is_github_ready: true,
            default_branch: "main",
            head_sha: LATEST_SHA,
            head_commit_message: null,
            head_committed_at: null,
            is_diverged_from_handout: true,
            metadata_warning: null,
            error: null
          }))
        }
      });
    });
  }

  async function openByGroup(page: Page, user: TestingUser, assignmentId: number, groupName: string) {
    await mockHeads(page);
    await loginAsUser(page, user, course);
    await gotoCourseUrlWhenHeadingVisible(
      page,
      `/course/${course.id}/manage/assignments/${assignmentId}/groups`,
      "Configure Groups"
    );
    await page
      .locator("label")
      .filter({ has: page.getByRole("checkbox", { name: "View by group" }) })
      .click();
    await expect(groupRow(page, groupName)).toBeVisible();
  }
  const groupRow = (page: Page, name: string) => page.getByRole("row").filter({ hasText: name });

  const jobsOf = (assignmentId: number) =>
    must(
      supabase
        .from("repository_seed_jobs")
        .select("id, mode, status, source_sha, target_group_id, trigger_submission")
        .eq("assignment_id", assignmentId)
        .order("id")
    );

  let splitAssignment: Awaited<ReturnType<typeof setUp>>;

  test("splits a group into subgroups and shows the copies as they progress", async ({ page }) => {
    splitAssignment = await setUp("split");
    const { assignment_id, red, names } = splitAssignment;
    await openByGroup(page, instructor, assignment_id, names.red);

    await groupRow(page, names.red).getByRole("button", { name: "Split Group" }).click();
    const split = page.getByRole("dialog");
    await split.getByText("Split into subgroups").click();
    await split.getByRole("button", { name: "Add another new group" }).click();
    for (const i of [0, 1]) {
      await split.getByLabel(`Name of new group ${i + 1}`).fill(`split-part-${i + 1}`);
      await split
        .getByRole("combobox", { name: `Destination of ${students[i].private_profile_name}` })
        .selectOption({ label: `split-part-${i + 1}` });
    }
    await expect(split.getByRole("checkbox", { name: "Copy repository contents" })).toBeChecked();
    await expect(split.getByText(`Submitted commit (${SUBMITTED_SHA.slice(0, 7)})`)).toBeVisible();
    await split.getByRole("button", { name: "Stage split" }).click();

    await page.getByTestId("staged-transitions").getByRole("button", { name: "Publish Changes" }).click();
    const publish = page.getByRole("dialog");
    const summary = publish.getByTestId("transition-summary");
    await expect(summary).toContainText(`Archive: ${names.red}`);
    await expect(summary).toContainText(SUBMITTED_SHA.slice(0, 7));
    await publish.getByRole("button", { name: "Confirm and publish" }).click();

    await expect(page.getByTestId("staged-transitions")).toHaveCount(0, { timeout: 30_000 });
    await expect(groupRow(page, "split-part-1")).toContainText("Waiting for repo…");
    await expect(groupRow(page, "split-part-2")).toContainText("Waiting for repo…");

    const transitions = await must(
      supabase
        .from("assignment_group_transitions")
        .select("transition_type, source_group_ids, target_group_ids")
        .eq("assignment_id", assignment_id)
    );
    expect(transitions).toEqual([
      { transition_type: "split_to_groups", source_group_ids: [red], target_group_ids: expect.any(Array) }
    ]);
    const jobs = await jobsOf(assignment_id);
    expect(jobs).toHaveLength(2);
    for (const job of jobs) expect(job).toMatchObject({ mode: "seed_main", source_sha: SUBMITTED_SHA });
    expect(jobs.map((j) => j.target_group_id).sort()).toEqual([...transitions[0].target_group_ids].sort());

    // The worker's progress arrives without a reload.
    const { data: target } = await supabase
      .from("assignment_groups")
      .select("name")
      .eq("id", jobs[0].target_group_id!)
      .single();
    await must(
      supabase
        .from("repository_seed_jobs")
        .update({ status: "failed", error: "The source could not be read" })
        .eq("id", jobs[0].id)
        .select("id")
    );
    await expect(groupRow(page, target!.name)).toContainText("Transfer failed", { timeout: 30_000 });
    await expect(groupRow(page, target!.name)).toContainText("The source could not be read");

    await page.getByRole("tab", { name: "Archived Groups (1)" }).click();
    const archived = page.getByTestId(`archived-group-${red}`);
    await expect(archived).toContainText("Split into split-part-1, split-part-2");
    await expect(archived).toContainText("Transfer failed");
  });

  test("asks before it mixes a split with moves that are staged", async ({ page }) => {
    const { assignment_id, names, blue } = await setUp("mixed");
    await openByGroup(page, instructor, assignment_id, names.red);
    // Anyone can leave a group: this stages an ordinary change.
    await groupRow(page, names.blue).getByRole("button", { name: "Edit Group" }).click();
    const edit = page.getByRole("dialog");
    // The icon that removes a member has no name. It is the one in the member's row.
    await edit
      .locator("div")
      .filter({ hasText: students[2].private_profile_name })
      .filter({ has: page.locator("svg") })
      .last()
      .locator("svg")
      .click();
    await edit.getByRole("button", { name: "Stage changes" }).click();
    await expect(page.getByRole("heading", { name: "Pending Changes" })).toBeVisible();

    await groupRow(page, names.red).getByRole("button", { name: "Split Group" }).click();
    const prompt = page.getByRole("alertdialog");
    await expect(prompt.getByRole("button", { name: "Publish staged changes" })).toBeVisible();
    await prompt.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("heading", { name: "Pending Changes" })).toBeVisible();

    await groupRow(page, names.red).getByRole("button", { name: "Split Group" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Clear staged changes" }).click();
    await expect(page.getByRole("heading", { name: "Pending Changes" })).toHaveCount(0);
    await page.getByRole("dialog").getByRole("button", { name: "Stage split" }).click();
    await expect(page.getByTestId("staged-transitions")).toContainText(`Split ${names.red} into individuals`);

    const members = await must(supabase.from("assignment_groups_members").select("id").eq("assignment_group_id", blue));
    expect(members).toHaveLength(2);
  });

  test("merges one group into another and imports its repository", async ({ page }) => {
    const { assignment_id, red, blue, names } = await setUp("merge");
    await openByGroup(page, instructor, assignment_id, names.red);
    for (const name of [names.red, names.blue]) {
      await groupRow(page, name).locator("label").filter({ hasText: name }).click();
    }
    await page.getByRole("button", { name: "Merge Selected Groups" }).click();
    const merge = page.getByRole("dialog");
    await merge.getByLabel("Merge into").selectOption({ label: names.blue });
    await merge.getByText(/^Latest commit/).click();
    await merge.getByRole("button", { name: "Stage merge" }).click();

    await page.getByTestId("staged-transitions").getByRole("button", { name: "Publish Changes" }).click();
    const publish = page.getByRole("dialog");
    await expect(publish.getByTestId("transition-summary")).toContainText(
      `latest commit ${LATEST_SHA.slice(0, 7)} to branch import/group-${names.red}`
    );
    await publish.getByRole("button", { name: "Confirm and publish" }).click();
    await expect(page.getByTestId("staged-transitions")).toHaveCount(0, { timeout: 30_000 });
    await expect(groupRow(page, names.blue)).toContainText("Waiting for repo…");
    for (const student of students) {
      await expect(groupRow(page, names.blue)).toContainText(student.private_profile_name);
    }

    const transitions = await must(
      supabase
        .from("assignment_group_transitions")
        .select("transition_type, source_group_ids, target_group_ids")
        .eq("assignment_id", assignment_id)
    );
    expect(transitions).toEqual([
      { transition_type: "merge_to_group", source_group_ids: [red], target_group_ids: [blue] }
    ]);
    expect(await jobsOf(assignment_id)).toEqual([
      expect.objectContaining({
        mode: "import_branch",
        source_sha: LATEST_SHA,
        target_group_id: blue,
        trigger_submission: false
      })
    ]);
    await page.getByRole("tab", { name: "Archived Groups (1)" }).click();
    await expect(page.getByTestId(`archived-group-${red}`)).toContainText(`Merged into ${names.blue}`);
  });

  test("offers a grader with manage_groups no split, merge or retry", async ({ page, browser }) => {
    const { assignment_id } = splitAssignment;
    const [job] = (await jobsOf(assignment_id)).filter((j) => j.status === "failed");
    // A copy can be retried once the target has a repository.
    const repository = await must(
      supabase
        .from("repositories")
        .insert({
          assignment_id,
          class_id: course.id,
          assignment_group_id: job.target_group_id,
          repository: `e2e-not-a-real-org/split-target-${suffix}`,
          is_github_ready: false
        })
        .select("id")
        .single()
    );
    await must(
      supabase
        .from("repository_seed_jobs")
        .update({ target_repository_id: repository.id })
        .eq("id", job.id)
        .select("id")
    );

    await openByGroup(page, grader, assignment_id, "split-part-1");
    await expect(page.getByText("Transfer failed").filter({ visible: true }).first()).toBeVisible();
    // The grader's own controls are there, so these are missing and not late.
    await expect(groupRow(page, "split-part-1").getByRole("button", { name: "Edit Group" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Split Group" })).toHaveCount(0);
    await expect(page.getByRole("checkbox", { name: /^Select .* to merge$/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Retry (Transfer|Grading)$/ })).toHaveCount(0);

    const context = await browser.newContext();
    const instructorPage = await context.newPage();
    await openByGroup(instructorPage, instructor, assignment_id, "split-part-1");
    await expect(instructorPage.getByRole("button", { name: "Retry Transfer" })).toBeVisible();
    await expect(instructorPage.getByRole("button", { name: "Split Group" }).first()).toBeVisible();
    await gotoCourseUrlWhenHeadingVisible(
      instructorPage,
      `/course/${course.id}/manage/assignments/${assignment_id}/repositories`,
      "Handout Commit History"
    );
    await expect(instructorPage.getByRole("cell", { name: "Repository copy" })).toBeVisible();
    await expect(instructorPage.getByRole("button", { name: "Retry Transfer" })).toBeVisible();
    await context.close();
  });
});
