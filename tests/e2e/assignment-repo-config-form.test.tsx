import type { AssignmentKind } from "@/lib/assignmentKinds";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import { Course } from "@/utils/supabase/DatabaseTypes";
import { TZDate } from "@date-fns/tz";
import { addDays } from "date-fns";
import { expect, test } from "../global-setup";
import {
  chooseKind,
  createButton,
  fillBasics,
  kindCard,
  kindRadio,
  onScreen,
  openNewAssignment,
  openSettingsRow,
  saveButton,
  waitForEditFormLoaded
} from "./assignmentFormHelpers";
import {
  createClass,
  createUserInClass,
  getTestRunPrefix,
  insertAssignment,
  loginAsUser,
  setCourseFeature,
  supabase,
  TestingUser
} from "./TestingUtils";

// The New / Edit Assignment form (#1282): each kind of assignment creates and edits correctly, and the
// settings that depend on the kind appear, validate and save.

const RUN_PREFIX = getTestRunPrefix();
// The prefix is unsafe in emails and short names (it contains / : #), so those use this id.
const SAFE_ID = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const slugFor = (prefix: string) => `${prefix}-${SAFE_ID.slice(-8)}`;

let course: Course;
let instructor: TestingUser | undefined;

// Sibling assignments used by the prior-assignment picker's filtering test.
let priorRepoStaff: { id: number; title: string } | undefined;
let priorRepoForks: { id: number; title: string } | undefined;
let priorNoRepo: { id: number; title: string } | undefined;
let priorNoSubmission: { id: number; title: string } | undefined;

const futureRelease = addDays(new TZDate(new Date(), "America/New_York"), 1);
futureRelease.setHours(9, 0, 0, 0);
const futureDue = addDays(new TZDate(new Date(), "America/New_York"), 14);
futureDue.setHours(9, 0, 0, 0);
const DATES = { release: futureRelease, due: futureDue };

/** Reads the saved row once it exists. Repository setup needs GitHub, so tests don't wait for it. */
async function savedAssignment(title: string) {
  let row: Record<string, unknown> | null = null;
  await expect(async () => {
    const r = await supabase.from("assignments").select("*").eq("class_id", course.id).eq("title", title).maybeSingle();
    expect(r.error).toBeNull();
    expect(r.data).not.toBeNull();
    row = r.data;
  }).toPass({ timeout: 30_000 });
  return row! as Record<string, unknown> & { id: number };
}

test.describe("Assignment repo configuration form", () => {
  // Each test makes its own assignment, so one failure does not skip the rest.
  test.describe.configure({ mode: "default" });

  test.beforeAll(async () => {
    course = await createClass({ name: `Repo Config ${RUN_PREFIX}` });
    // Paper exams are off by default, which disables their card.
    await setCourseFeature(course.id, COURSE_FEATURES.EXAMS, true);
    instructor = await createUserInClass({
      role: "instructor",
      class_id: course.id,
      email: `repo-config-instructor-${SAFE_ID}@pawtograder.net`,
      name: `Repo Config Instructor ${RUN_PREFIX}`,
      useMagicLink: true
    });

    // Scenario 3 fixtures — sibling assignments with all four repo_mode shapes so
    // we can prove the picker's filter includes the two with-repo
    // assignments and excludes the two no-repo ones.
    priorRepoStaff = await insertAssignment({
      class_id: course.id,
      name: `Prior A staff ${RUN_PREFIX}`,
      assignment_slug: `prior-a-${SAFE_ID}`,
      due_date: futureDue.toUTCString(),
      repo_mode: "template_only_staff"
    });
    priorRepoForks = await insertAssignment({
      class_id: course.id,
      name: `Prior B forks ${RUN_PREFIX}`,
      assignment_slug: `prior-b-${SAFE_ID}`,
      due_date: futureDue.toUTCString(),
      repo_mode: "template_with_student_forks"
    });
    priorNoRepo = await insertAssignment({
      class_id: course.id,
      name: `Prior C no repo ${RUN_PREFIX}`,
      assignment_slug: `prior-c-${SAFE_ID}`,
      due_date: futureDue.toUTCString(),
      repo_mode: "none"
    });
    priorNoSubmission = await insertAssignment({
      class_id: course.id,
      name: `Prior D manual ${RUN_PREFIX}`,
      assignment_slug: `prior-d-${SAFE_ID}`,
      due_date: futureDue.toUTCString(),
      repo_mode: "no_submission"
    });
  });

  test.afterEach(async ({ logMagicLinksOnFailure }) => {
    await logMagicLinksOnFailure([instructor]);
  });

  // What each kind is stored as. The columns decide everything downstream, so they are the contract.
  const KINDS: [AssignmentKind, Record<string, unknown>][] = [
    ["handout", { assignment_type: "code", repo_mode: "template_only_staff", submission_mode: "push" }],
    ["prior", { assignment_type: "code", repo_mode: "fork_from_prior_assignment", submission_mode: "push" }],
    ["pull_request", { assignment_type: "code", repo_mode: "template_with_student_forks", submission_mode: "pr" }],
    ["upload", { assignment_type: "code", repo_mode: "none", submission_mode: "push" }],
    ["quiz", { assignment_type: "quiz", repo_mode: "none", submission_mode: "push" }],
    ["exam", { assignment_type: "exam", repo_mode: "none", submission_mode: "push" }],
    ["survey", { assignment_type: "survey", repo_mode: "none", submission_mode: "push" }],
    ["nothing", { assignment_type: "code", repo_mode: "no_submission", submission_mode: "push" }]
  ];
  for (const [kind, columns] of KINDS) {
    test(`${kind}: creates, then edits, without changing kind`, async ({ page }) => {
      const title = `Kind ${kind} ${RUN_PREFIX}`;
      await loginAsUser(page, instructor!, course);
      await openNewAssignment(page, course.id, kind);
      await fillBasics(page, { title, slug: slugFor(kind.slice(0, 3)), ...DATES });
      if (kind === "prior") {
        const source = page.getByLabel(/^Prior assignment/);
        await expect(source.locator("option", { hasText: priorRepoStaff!.title })).toBeAttached({ timeout: 30_000 });
        await source.selectOption({ label: priorRepoStaff!.title });
      }

      const repoBacked = columns.repo_mode !== "none" && columns.repo_mode !== "no_submission";
      const plan = page.getByTestId("assignment-plan");
      await expect(plan.getByText(/^Creates (a repository for each|\d+ student repositor)/)).toHaveCount(
        repoBacked ? 1 : 0
      );

      await createButton(page).click();
      const created = await savedAssignment(title);
      expect(created).toMatchObject({
        ...columns,
        source_assignment_id: kind === "prior" ? priorRepoStaff!.id : null
      });
      // Saving moves on to the new assignment. Leave only after that, or the two navigations collide.
      await expect(page).not.toHaveURL(/\/manage\/assignments\/new$/, { timeout: 60_000 });

      await page.goto(`/course/${course.id}/manage/assignments/${created.id}/edit`);
      await waitForEditFormLoaded(page, title);
      if (columns.assignment_type === "code") {
        await expect(kindRadio(page, kind)).toBeChecked();
      } else {
        await expect(onScreen(page.getByTestId("assignment-kind-locked"))).toContainText(
          "Can't change after creation."
        );
      }
      const renamed = `${title} edited`;
      await onScreen(page.locator('input[name="title"]')).fill(renamed);
      await saveButton(page).click();
      expect(await savedAssignment(renamed)).toMatchObject({
        id: created.id,
        ...columns,
        source_assignment_id: created.source_assignment_id,
        has_autograder: created.has_autograder
      });
    });
  }

  test("nothing is chosen at first, and nothing can be saved until a kind is", async ({ page }) => {
    await loginAsUser(page, instructor!, course);
    await openNewAssignment(page, course.id);
    for (const [kind] of KINDS) await expect(kindRadio(page, kind)).not.toBeChecked();
    await expect(page.getByLabel(/^Title/)).toHaveCount(0);
    await expect(createButton(page)).toBeDisabled();
    await chooseKind(page, "nothing");
    await expect(page.getByLabel(/^Title/)).toBeVisible();
    await expect(createButton(page)).toBeEnabled();
  });

  test("a kind shows only the settings it uses", async ({ page }) => {
    await loginAsUser(page, instructor!, course);
    await openNewAssignment(page, course.id, "handout");
    const repositories = page.getByRole("heading", { name: "Repositories", exact: true });
    const row = (name: string) => page.getByRole("group", { name, exact: true });

    await expect(repositories).toBeVisible();
    await expect(row("Branch rules")).toBeVisible();
    await expect(row("Pull requests")).toHaveCount(0);

    await chooseKind(page, "prior");
    await expect(page.getByLabel(/^Prior assignment/)).toBeVisible();
    await expect(row("Branch rules")).toBeVisible();

    await chooseKind(page, "pull_request");
    await expect(page.getByLabel(/^Prior assignment/)).toHaveCount(0);
    await expect(row("Pull requests")).toBeVisible();

    for (const kind of ["upload", "nothing"] as const) {
      await chooseKind(page, kind);
      await expect(repositories).toHaveCount(0);
      await expect(row("Branch rules")).toHaveCount(0);
      await expect(row("Pull requests")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Working together" })).toBeVisible();
    }
    await chooseKind(page, "exam");
    await expect(page.getByRole("heading", { name: "Working together" })).toHaveCount(0);
    await expect(row("Late work")).toHaveCount(0);
  });

  test("the reviews field appears when pull requests are required, and a closed row opens on its error", async ({
    page
  }) => {
    await loginAsUser(page, instructor!, course);
    await openNewAssignment(page, course.id, "handout");
    await fillBasics(page, { title: `Reviewers ${RUN_PREFIX}`, slug: slugFor("rv"), ...DATES });

    const branch = await openSettingsRow(page, "Branch rules");
    const reviews = page.getByLabel(/^Reviews needed/);
    await expect(reviews).toHaveCount(0);
    await page.getByText("Require a pull request to change it", { exact: true }).click();
    await reviews.fill("7");
    await branch.getByRole("button", { name: "Close Branch rules" }).click();
    await expect(reviews).toBeHidden();

    await createButton(page).click();
    await expect(page.getByText("Must be at most 5")).toBeVisible();
    await expect(reviews).toBeFocused();

    await reviews.fill("-1");
    await createButton(page).click();
    await expect(page.getByText("Must be at least 0")).toBeVisible();
    await reviews.fill("2");
    await expect(page.getByText(/Must be at (most|least)/)).toHaveCount(0);
  });

  test("the prior assignment list leaves out assignments without repositories, and one must be chosen", async ({
    page
  }) => {
    const title = `Prior Missing ${RUN_PREFIX}`;
    await loginAsUser(page, instructor!, course);
    await openNewAssignment(page, course.id, "prior");
    const options = page.getByLabel(/^Prior assignment/).locator("option");
    await expect(options.filter({ hasText: priorRepoStaff!.title })).toHaveCount(1, { timeout: 30_000 });
    await expect(options.filter({ hasText: priorRepoForks!.title })).toHaveCount(1);
    await expect(options.filter({ hasText: priorNoRepo!.title })).toHaveCount(0);
    await expect(options.filter({ hasText: priorNoSubmission!.title })).toHaveCount(0);

    await fillBasics(page, { title, slug: slugFor("fns"), ...DATES });
    await createButton(page).click();
    await expect(page.getByText("Choose the assignment students continue from")).toBeVisible();
    const { data } = await supabase.from("assignments").select("id").eq("class_id", course.id).eq("title", title);
    expect(data ?? []).toHaveLength(0);
  });

  test("a visible handout and branch rules are saved", async ({ page }) => {
    const title = `Create Persistence ${RUN_PREFIX}`;
    await loginAsUser(page, instructor!, course);
    await openNewAssignment(page, course.id, "handout");
    await fillBasics(page, { title, slug: slugFor("cp"), ...DATES });
    await page.getByText("Fork of the handout", { exact: true }).click();

    await openSettingsRow(page, "Branch rules");
    await expect(page.getByRole("checkbox", { name: "Block force pushes" })).toBeChecked();
    await page.getByText("Require a pull request to change it", { exact: true }).click();
    await page.getByLabel(/^Reviews needed/).fill("2");
    await createButton(page).click();

    expect(await savedAssignment(title)).toMatchObject({
      repo_mode: "template_with_student_forks",
      submission_mode: "push",
      protect_block_force_push: true,
      protect_require_pull_request: true,
      protect_required_reviewers: 2,
      source_assignment_id: null
    });
  });

  test("groups only: saves the group settings and creates no repositories", async ({ page }) => {
    const title = `Groups Only ${RUN_PREFIX}`;
    await loginAsUser(page, instructor!, course);
    await openNewAssignment(page, course.id, "nothing");
    await fillBasics(page, { title, slug: slugFor("gnd"), ...DATES });
    await page.getByText("In groups", { exact: true }).click();
    // Staff form the groups unless the instructor says otherwise, and the lock date is optional.
    await expect(page.getByLabel("Who forms groups")).toHaveValue("false");
    await page.getByLabel(/^Smallest group/).fill("2");
    await page.getByLabel(/^Largest group/).fill("4");
    await expect(page.getByText("No repositories are created, even when groups are published.")).toBeVisible();
    await createButton(page).click();

    const saved = await savedAssignment(title);
    expect(saved).toMatchObject({
      repo_mode: "no_submission",
      group_config: "groups",
      allow_student_formed_groups: false,
      group_formation_deadline: null,
      min_group_size: 2,
      max_group_size: 4
    });
    const { count, error } = await supabase
      .from("repositories")
      .select("id", { count: "exact", head: true })
      .eq("assignment_id", saved.id);
    expect(error).toBeNull();
    expect(count).toBe(0);
  });

  test("the edit form shows the saved settings, and the prior assignment list leaves out the assignment itself", async ({
    page
  }) => {
    const seeded = await insertAssignment({
      class_id: course.id,
      name: `Edit Persistence ${RUN_PREFIX}`,
      assignment_slug: `edt-${SAFE_ID}`,
      due_date: futureDue.toUTCString(),
      repo_mode: "template_with_student_forks",
      protect_block_force_push: true,
      protect_require_pull_request: true,
      protect_required_reviewers: 2
    });
    await loginAsUser(page, instructor!, course);
    await page.goto(`/course/${course.id}/manage/assignments/${seeded.id}/edit`);
    await waitForEditFormLoaded(page, seeded.title);
    await expect(kindRadio(page, "handout")).toBeChecked();
    await expect(onScreen(page.getByRole("group", { name: "Branch rules", exact: true }))).toContainText(
      "Force pushes blocked. Pull requests required, with 2 reviews."
    );
    // The kind of a code assignment can change until someone submits, but it can't become a quiz.
    await expect(kindRadio(page, "quiz")).toBeDisabled();
    // Nor can it trade the handout it has for a prior assignment's.
    await expect(kindRadio(page, "prior")).toBeDisabled();

    const noHandout = { template_repo: null, release_date: futureRelease.toUTCString() };
    expect((await supabase.from("assignments").update(noHandout).eq("id", seeded.id)).error).toBeNull();
    await page.reload();
    await waitForEditFormLoaded(page, seeded.title);
    await chooseKind(page, "prior");
    await openSettingsRow(page, "Repositories");
    const options = onScreen(page.getByLabel(/^Prior assignment/)).locator("option");
    await expect(options.filter({ hasText: priorRepoStaff!.title })).toHaveCount(1, { timeout: 30_000 });
    await expect(options.filter({ hasText: seeded.title })).toHaveCount(0);
    await expect(options.filter({ hasText: priorNoRepo!.title })).toHaveCount(0);
  });

  test("switching an existing assignment to a file upload clears the settings that need a repository", async ({
    page
  }) => {
    const seeded = await insertAssignment({
      class_id: course.id,
      name: `Cross Mode ${RUN_PREFIX}`,
      assignment_slug: `xm-${SAFE_ID}`,
      due_date: futureDue.toUTCString(),
      repo_mode: "template_only_staff",
      protect_block_force_push: true
    });
    // No handout, so saving doesn't call GitHub to detach one. Unreleased, so that is allowed.
    expect(
      (
        await supabase
          .from("assignments")
          .update({ release_date: futureRelease.toUTCString(), template_repo: null })
          .eq("id", seeded.id)
      ).error
    ).toBeNull();

    await loginAsUser(page, instructor!, course);
    await page.goto(`/course/${course.id}/manage/assignments/${seeded.id}/edit`);
    await waitForEditFormLoaded(page, seeded.title);
    await chooseKind(page, "upload");
    await saveButton(page).click();
    await expect(async () => {
      expect(await savedAssignment(seeded.title)).toMatchObject({
        repo_mode: "none",
        has_autograder: false,
        protect_block_force_push: false,
        protect_require_pull_request: false,
        protect_required_reviewers: 0
      });
    }).toPass({ timeout: 30_000 });

    // The form must clear them itself: the database refuses branch rules without a repository.
    const bad = await supabase.from("assignments").update({ protect_block_force_push: true }).eq("id", seeded.id);
    expect(bad.error?.message).toMatch(/assignments_no_protection_when_no_repo/);
  });

  test("an assignment that can't create its repositories says so, and can be changed to nothing to submit", async ({
    page
  }) => {
    const seeded = await insertAssignment({
      class_id: course.id,
      name: `Stuck Groups ${RUN_PREFIX}`,
      assignment_slug: `stk-${SAFE_ID}`,
      due_date: futureDue.toUTCString(),
      release_date: futureRelease.toUTCString(),
      group_config: "groups",
      min_group_size: 2,
      max_group_size: 4
    });
    expect((await supabase.from("assignments").update({ template_repo: null }).eq("id", seeded.id)).error).toBeNull();

    await loginAsUser(page, instructor!, course);
    await page.goto(`/course/${course.id}/manage/assignments/${seeded.id}/edit`);
    await waitForEditFormLoaded(page, seeded.title);
    await expect(onScreen(page.getByText("Repositories can't be created for this assignment"))).toBeVisible();
    await expect(kindCard(page, "nothing")).toBeVisible();
    await onScreen(page.getByRole("button", { name: /Change to "Nothing to submit"/ })).click();
    await expect(onScreen(page.getByText("Save changes to finish"))).toBeVisible();
    await saveButton(page).click();
    await expect(async () => {
      expect(await savedAssignment(seeded.title)).toMatchObject({ repo_mode: "no_submission", group_config: "groups" });
    }).toPass({ timeout: 30_000 });
    await expect(onScreen(page.getByText("Save changes to finish"))).toHaveCount(0);
  });

  test("pull request settings are saved", async ({ page }) => {
    const title = `PR Round Trip ${RUN_PREFIX}`;
    await loginAsUser(page, instructor!, course);
    await openNewAssignment(page, course.id, "pull_request");
    await fillBasics(page, { title, slug: slugFor("prr"), ...DATES });
    // Pull requests are graded without the autograder.
    await expect(page.getByRole("checkbox", { name: "Run the autograder" })).not.toBeChecked();
    await expect(page.getByRole("checkbox", { name: "Run the autograder" })).toBeDisabled();

    await openSettingsRow(page, "Pull requests");
    await expect(page.getByText(/handout repository, which is created when you save/)).toBeVisible();
    await page.getByLabel(/^Base branch/).fill("develop");
    await page.getByLabel("How to find a student's pull request").selectOption("branch_convention");
    await page.getByLabel(/^Branch name pattern/).fill("^submission/.+$");
    await page.getByText("Require an open pull request", { exact: true }).click();
    await createButton(page).click();

    expect(await savedAssignment(title)).toMatchObject({
      submission_mode: "pr",
      has_autograder: false,
      upstream_base_branch: "develop",
      pr_identification: "branch_convention",
      pr_branch_convention: "^submission/.+$",
      require_pr_open: true
    });
  });
});
