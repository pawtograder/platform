/**
 * Group splits and merges on live GitHub repositories, in an isolated staging class (#1278, Tier 4).
 *
 * Run it with scripts/validate-group-repo-transitions-staging.sh. Students push with their own tokens: a push by the
 * GitHub App counts as a bot's, and is never a submission.
 */
import { expect, test } from "@playwright/test";
import * as h from "./helpers";
import * as scenarios from "./scenarios";

const MINUTE = 60_000;
let run: h.Run;

test.beforeAll(async () => {
  test.setTimeout(15 * MINUTE);
  run = await h.startRun("github");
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

test("L5 merge-groups: a merge into a group with a submission and a later handout sync keeps its work", async ({
  page
}) => {
  test.setTimeout(60 * MINUTE);
  await scenarios.mergeGroups(run, page);
});

test("L6 archived-name-reuse: a new group can take an archived group's name", async ({ page }) => {
  test.setTimeout(45 * MINUTE);
  await scenarios.reuseArchivedName(run, page);
});

test("L7 protected-branch-pr: the copy waits in a pull request, and only an unedited one is graded", async ({
  page
}) => {
  test.setTimeout(75 * MINUTE);
  const [s1, s2] = run.students;
  const assignment = await h.createAssignment(run, "l7", { group_config: "groups" });
  const group = await h.createGroup(run, assignment, "pr-group", [s1, s2]);
  await h.release(run, assignment);
  const source = await h.waitForRepoReady(run, assignment, { group }, [s1]);
  const submitted = await h.pushFile(run, s1, source.repository, "work.txt", "work\n", h.submitMessage(run, "Finish"));
  await h.waitForSubmission(run, assignment, { group }, submitted, { graded: true });
  // After the submission: nobody, the App included, can push to a protected main.
  await h.requirePullRequests(run, assignment);

  const groups = await h.ManageGroups.open(run, page, assignment);
  const dialog = await groups.startSplit("pr-group");
  await groups.setGrading(dialog, true);
  await groups.chooseSplit(dialog, [
    { name: "pr-1", members: [s1] },
    { name: "pr-2", members: [s2] }
  ]);
  await groups.stageSplit(dialog);
  await groups.publishTransitions(["Archive: pr-group"]);

  const openPull = async (name: string, member: h.Student) => {
    const target = await h.activeGroup(run, assignment, name);
    const repository = await h.waitForRepoReady(run, assignment, { group: target.id }, [member]);
    const { id } = await h.seedJobTo(run, assignment, { group: target.id });
    const job = await h.waitForSeedJobTerminal(run, id, "pr_opened");
    run.store.update((draft) =>
      draft.open_seed_prs.push({
        repository: repository.repository,
        number: job.pr_number!,
        branch: `import/split-job-${job.id}`,
        seed_job_id: job.id
      })
    );
    const pull = await run.app.pull(repository.repository, job.pr_number!);
    expect(pull).toMatchObject({ state: "open", head: { ref: `import/split-job-${job.id}` }, base: { ref: "main" } });
    const badge = await groups.expectBadge(job.id, "PR opened — merge required");
    await expect(badge.getByRole("link")).toHaveAttribute("href", pull.html_url);
    expect(job.submission_dispatch_status).toBe("not_requested");
    return { owner: { group: target.id }, repository, job, pull };
  };
  const unedited = await openPull("pr-1", s1);
  const edited = await openPull("pr-2", s2);
  const owners = [unedited.owner, edited.owner];
  await h.assertZeroUnwantedSubmissions(run, assignment, { owners, settleMs: 30_000 });
  const settle = (jobId: number) =>
    run.store.update((draft) => {
      draft.open_seed_prs = draft.open_seed_prs.filter((pr) => pr.seed_job_id !== jobId);
    });

  await test.step("an unedited pull request is merged and graded", async () => {
    await h.mergeSeedPull(run, s1, unedited.job, unedited.pull.head.sha);
    const job = await h.waitForSeedPrSettled(run, unedited.job.id, "completed");
    settle(job.id);
    await h.withGit(run, s1, async (git) => {
      const clone = await git.clone(unedited.repository.repository);
      expect(await clone.tree("HEAD")).toBe(job.planned_tree_sha);
    });
    await h.waitForSeedSubmissionActive(run, job.id, { graded: true });
  });

  await test.step("an edited pull request is merged and left for a person to grade", async () => {
    const headSha = await h.withGit(run, s2, async (git) => {
      const clone = await git.clone(edited.repository.repository);
      await clone.git(["checkout", "--quiet", edited.pull.head.ref]);
      const sha = await clone.commitFile(s2, "extra.txt", "one more thing\n", "Add one more thing");
      await clone.push(`HEAD:refs/heads/${edited.pull.head.ref}`);
      return sha;
    });
    await h.mergeSeedPull(run, s2, edited.job, headSha);
    const job = await h.waitForSeedPrSettled(run, edited.job.id, "pr_merged_modified");
    settle(job.id);
    await h.assertZeroUnwantedSubmissions(run, assignment, { owners: [edited.owner] });
    expect((await h.seedJob(run, job.id)).submission_dispatch_status).toBe("not_requested");
    await groups.expectBadge(job.id, "PR merged with edits — manual grading review needed");
  });
});

test("L8 split-push-direct: without an autograder each target gets a submission from its commit", async ({ page }) => {
  test.setTimeout(45 * MINUTE);
  await scenarios.splitPushDirect(run, page);
});

test("L9 handout-mismatch: a newer handout follows the copy, and a conflicting import stops", async ({ page }) => {
  test.setTimeout(60 * MINUTE);
  const [s1, s2, s3] = run.students;
  const assignment = await h.createAssignment(run, "l9", { group_config: "both" });
  await h.release(run, assignment);
  // Every one of these repositories is made from the first handout.
  const solo = await h.waitForRepoReady(run, assignment, { student: s1 }, [s1]);
  await h.waitForRepoReady(run, assignment, { student: s2 }, [s2]);
  const conflicting = await h.waitForRepoReady(run, assignment, { student: s3 }, [s3]);
  const groups = await h.ManageGroups.open(run, page, assignment);
  const group = await groups.createGroup("old-handout", [s1, s2], false);
  const source = await h.waitForRepoReady(run, assignment, { group: group.id }, [s1]);
  await h.pushFile(run, s1, source.repository, "work.txt", "work\n", "Work on the first handout");
  await h.pushFile(run, s3, conflicting.repository, "README.md", "# My own notes\n", "Rewrite the README");
  const readme = "# Second handout\n\nEverything here is new.\n";
  const newest = await h.advanceHandout(run, assignment, "README.md", readme);

  await test.step("the newer handout is synced after the copy", async () => {
    await groups.reload();
    const dialog = await groups.startSplit("old-handout");
    await groups.chooseSplit(dialog);
    if ((await groups.gradingCheckbox(dialog).count()) > 0) await groups.setGrading(dialog, false);
    await groups.stageSplit(dialog);
    await groups.publishTransitions(["Archive: old-handout"]);
    await h.waitForSeedJobTerminal(run, (await h.seedJobTo(run, assignment, { student: s1 })).id);
    await h.waitForSeedJobTerminal(run, (await h.seedJobTo(run, assignment, { student: s2 })).id);
    // desired_handout_sha is set when the sync is queued and stays, so this doesn't depend on catching it in between.
    await expect
      .poll(async () => (await h.handoutState(run, solo.id)).desired_handout_sha, { timeout: 5 * MINUTE })
      .toBe(newest);
    await expect
      .poll(
        async () => {
          const state = await h.handoutState(run, solo.id);
          const pull = (state.sync_data as { pr_number?: number } | null)?.pr_number;
          return state.synced_handout_sha === newest || pull !== undefined;
        },
        { timeout: h.REPO_TIMEOUT_MS, intervals: [10_000] }
      )
      .toBe(true);
    await h.withGit(run, s1, async (git) => {
      const clone = await git.clone(solo.repository);
      const refs = (await clone.remoteBranches()).map((name) => `origin/${name}`);
      const delivered = await Promise.all(refs.map(async (ref) => (await clone.show(ref, "README.md")) === readme));
      expect(delivered, "a branch has the new handout").toContain(true);
      expect(await clone.files("HEAD")).toContain("work.txt");
    });
  });

  await test.step("an import that conflicts with the newer handout stops", async () => {
    await groups.reload();
    const team = await groups.createGroup("conflict-team", [s3], true);
    const target = await h.waitForRepoReady(run, assignment, { group: team.id }, [s3]);
    const { id } = await h.seedJobTo(run, assignment, { group: team.id });
    await h.waitForSeedJobTerminal(run, id, "handout_conflict");
    await h.withGit(run, s3, async (git) => {
      const clone = await git.clone(target.repository);
      expect(await clone.show("HEAD", "README.md"), "the group keeps the new handout").toBe(readme);
      expect((await clone.remoteBranches()).filter((name) => name.startsWith("import/"))).toEqual([]);
    });
    await groups.expectBadge(id, "Handout mismatch — sync source/target first");
  });
});

test("L11 teardown: a deleted assignment leaves no rows, and its repositories are archived", async ({ page }) => {
  test.skip(process.env.STAGING_KEEP_ARTIFACTS === "1", "--keep-artifacts removes nothing");
  test.setTimeout(90 * MINUTE);
  await scenarios.teardownAssignment(run, page);
});
