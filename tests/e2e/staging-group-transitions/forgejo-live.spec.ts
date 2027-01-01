/**
 * Group splits and merges on live Forgejo repositories, in an isolated staging class (#1278, Tier 4).
 *
 * Run it with scripts/validate-group-repo-transitions-staging.sh. The three students are made for the run.
 * forgejo-reconciler gives them accounts, and each pushes with a token of their own, never the administrator's.
 */
import { expect, test } from "@playwright/test";
import * as h from "./helpers";
import * as scenarios from "./scenarios";

const MINUTE = 60_000;
let run: h.Run;

test.beforeAll(async () => {
  test.setTimeout(30 * MINUTE);
  run = await h.startRun("forgejo");
});

test.afterAll(async () => {
  test.setTimeout(60 * MINUTE);
  await h.finishRun(run);
});

test("L1 split-individuals: a group without a submission becomes individuals with its full history", async ({
  page,
  browser
}) => {
  test.setTimeout(40 * MINUTE);
  await scenarios.splitToIndividuals(run, page, browser);
});

test("L2 split-post-submission: subgroups get the submitted commit after the deadline, and are graded", async ({
  page
}) => {
  test.setTimeout(75 * MINUTE);
  await scenarios.splitPostSubmission(run, page);
});

test("L3 split-diverged-solo: earlier solo work is backed up before the group's work replaces it", async ({ page }) => {
  test.setTimeout(45 * MINUTE);
  await scenarios.splitWithDivergedSolo(run, page);
});

test("L4 merge-individuals: solo work arrives as branches, which a student merges and submits", async ({ page }) => {
  test.setTimeout(60 * MINUTE);
  await scenarios.mergeIndividuals(run, page);
});

test("L5 merge-groups: a merge into a group with a submission keeps its work", async ({ page }) => {
  test.setTimeout(60 * MINUTE);
  await scenarios.mergeGroups(run, page);
});

test("L6 archived-name-reuse: a new group can take an archived group's name", async ({ page }) => {
  test.setTimeout(45 * MINUTE);
  await scenarios.reuseArchivedName(run, page);
});

test("L8 split-push-direct: without an autograder each target gets a submission from its commit", async ({ page }) => {
  test.setTimeout(45 * MINUTE);
  await scenarios.splitPushDirect(run, page);
});

test("L10 lazy-provisioning: a copy waits for its target's repository, then runs by itself", async ({ page }) => {
  test.setTimeout(45 * MINUTE);
  const [s1, s2] = run.students;
  const assignment = await h.createAssignment(run, "l10", { group_config: "groups" });
  const group = await h.createGroup(run, assignment, "before", [s1, s2]);
  await h.release(run, assignment);
  const source = await h.waitForRepoReady(run, assignment, { group }, [s1]);
  await h.pushFile(run, s1, source.repository, "work.txt", "work\n", h.quietMessage(run, "Work"));

  const groups = await h.ManageGroups.open(run, page, assignment);
  const dialog = await groups.startSplit("before");
  await groups.chooseSplit(dialog, [
    { name: "lazy-1", members: [s1] },
    { name: "lazy-2", members: [s2] }
  ]);
  if ((await groups.gradingCheckbox(dialog).count()) > 0) await groups.setGrading(dialog, false);
  await groups.stageSplit(dialog);
  await groups.publishTransitions(["Archive: before"]);

  for (const [name, member] of [
    ["lazy-1", s1],
    ["lazy-2", s2]
  ] as const) {
    const target = await h.activeGroup(run, assignment, name);
    const queued = await h.seedJobTo(run, assignment, { group: target.id });
    const repository = await h.waitForRepoReady(run, assignment, { group: target.id }, [member]);
    // The wait itself can be over before anyone looks. That the job is older than its target's row can't be missed.
    expect(Date.parse(queued.created_at)).toBeLessThan(Date.parse(repository.created_at));
    // Nothing here starts the copy. The repository becoming ready does.
    const job = await h.waitForSeedJobTerminal(run, queued.id);
    expect(job.target_repository_id).toBe(repository.id);
    await h.withGit(run, member, async (git) => {
      expect(await (await git.clone(repository.repository)).show("HEAD", "work.txt")).toBe("work\n");
    });
  }
});

test("L11 teardown: a deleted assignment leaves no rows, and its repositories are archived", async ({ page }) => {
  test.skip(process.env.STAGING_KEEP_ARTIFACTS === "1", "--keep-artifacts removes nothing");
  test.setTimeout(90 * MINUTE);
  await scenarios.teardownAssignment(run, page);
});
