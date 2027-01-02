/**
 * The scenarios of the Tier 4 matrix (docs/adr/group-repo-transitions-validation-plan.md) that run on both hosts.
 * Each makes its own assignment, so any one of them can run alone.
 */
import { expect, type Browser, type Page } from "@playwright/test";
import { leftoverRows } from "./cleanup";
import * as h from "./helpers";
import { delay, must } from "./providers";

/** L1: a group that has commits and no submission becomes individuals, and nothing is submitted for them. */
export async function splitToIndividuals(run: h.Run, page: Page, browser: Browser): Promise<void> {
  const [s1, s2, s3] = run.students;
  const assignment = await h.createAssignment(run, "l1", { group_config: "both" });
  const alpha = await h.createGroup(run, assignment, "alpha", [s1, s2]);
  await h.release(run, assignment);
  const source = await h.waitForRepoReady(run, assignment, { group: alpha }, [s1]);

  const content = "first line\nsecond line, with trailing space \n\ttab and no final newline";
  const commits = await h.withGit(run, s1, async (git) => {
    const clone = await git.clone(source.repository);
    const first = await clone.commitFile(s1, "fileA.txt", "first line\n", h.quietMessage(run, "Start fileA"));
    const second = await clone.commitFile(s1, "fileA.txt", content, h.quietMessage(run, "Finish fileA"));
    await clone.push();
    return [first, second];
  });
  await h.assertZeroUnwantedSubmissions(run, assignment);

  const groups = await h.ManageGroups.open(run, page, assignment);
  const dialog = await groups.startSplit("alpha");
  await groups.chooseSplit(dialog);
  await expect(dialog.getByRole("checkbox", { name: "Copy repository contents" })).toBeChecked();
  if ((await groups.gradingCheckbox(dialog).count()) > 0) await groups.setGrading(dialog, false);
  await groups.stageSplit(dialog);
  await groups.publishTransitions(["Archive: alpha"]);

  for (const student of [s1, s2]) {
    const { id } = await h.seedJobTo(run, assignment, { student });
    const job = await h.waitForSeedJobTerminal(run, id);
    expect(job).toMatchObject({
      mode: "seed_main",
      trigger_submission: false,
      submission_dispatch_status: "not_requested"
    });
    const target = await h.waitForRepoReady(run, assignment, { student }, [student]);
    await h.withGit(run, student, async (git) => {
      const clone = await git.clone(target.repository);
      expect(await clone.show("HEAD", "fileA.txt")).toBe(content);
      for (const sha of commits) expect(await clone.isAncestor(sha, "HEAD"), `${sha} is in the history`).toBe(true);
      // A fast-forward of what the repository was created with, as protect_block_force_push requires.
      expect(target.provisioning_base_sha).not.toBeNull();
      expect(await clone.isAncestor(target.provisioning_base_sha!, "HEAD")).toBe(true);
      expect(await clone.head()).toBe(job.result_sha);
      expect(await clone.message("HEAD")).toContain("[skip ci]");
    });
    expect(await h.actionsRunsOf(run, target.repository, job.result_sha!), "Actions runs of the copy").toEqual([]);
    await groups.expectBadge(job.id, "Copied from alpha");
  }
  await h.expectArchived(run, alpha, "split", [s1, s2], source.repository);
  await h.assertZeroUnwantedSubmissions(run, assignment);

  const archived = await groups.archivedGroup(alpha);
  for (const text of ["alpha", s1.name, s2.name, "Split into individuals"]) await expect(archived).toContainText(text);
  await expect(archived.getByRole("link", { name: source.repository })).toHaveAttribute(
    "href",
    new RegExp(`/${source.repository}$`, "i")
  );

  // A student who can still join a group is offered the active one, and not the archived one.
  await h.createGroup(run, assignment, "open-to-all", [s2]);
  const context = await browser.newContext({ baseURL: run.config.appUrl, timezoneId: "America/New_York" });
  try {
    const studentPage = await context.newPage();
    await run.utils.loginAsUser(studentPage, s3.testingUser, undefined, true, {
      navigateTo: `/course/${run.klass.id}/assignments/${assignment.id}`
    });
    await studentPage.getByRole("button", { name: "Join a group" }).filter({ visible: true }).first().click();
    await studentPage.getByRole("dialog").getByRole("combobox").first().click();
    await expect(studentPage.getByRole("option", { name: /open-to-all/ })).toBeVisible();
    await expect(studentPage.getByRole("option", { name: /alpha/ })).toHaveCount(0);
  } finally {
    await context.close();
  }
}

/** L2: after the deadline, subgroups get the submitted commit and not the late one, and are graded. */
export async function splitPostSubmission(run: h.Run, page: Page): Promise<void> {
  const [s1, s2, s3] = run.students;
  const members = [s1, s2, s3];
  const assignment = await h.createAssignment(run, "l2", { group_config: "groups" });
  const beta = await h.createGroup(run, assignment, "beta", members);
  await h.release(run, assignment);
  const source = await h.waitForRepoReady(run, assignment, { group: beta }, [s1, s2]);

  const submitted = await h.pushFile(
    run,
    s1,
    source.repository,
    "work.txt",
    "on time\n",
    h.submitMessage(run, "Finish the work")
  );
  const original = await h.waitForSubmission(run, assignment, { group: beta }, submitted, { graded: true });
  const reviewId = await h.gradeByHand(run, assignment, original);
  const totals = await h.reviewTotals(run, reviewId);

  await h.passDueDate(run, assignment);
  const late = await h.pushFile(
    run,
    s2,
    source.repository,
    "work.txt",
    "late\n",
    h.submitMessage(run, "One more change")
  );
  await h.waitForActionsRun(run, source.repository, late);
  // The run reports to Pawtograder before it ends. Its webhook can still be on the way.
  await delay(30_000);
  const active = (await h.submissionsOf(run, assignment, { group: beta })).filter((row) => row.is_active);
  expect(
    active.map((row) => row.sha),
    "the late commit is not the active submission"
  ).toEqual([submitted]);

  const groups = await h.ManageGroups.open(run, page, assignment);
  const dialog = await groups.startSplit("beta");
  await expect(groups.commitChoice(dialog, "Submitted", submitted)).toBeChecked();
  await expect(groups.commitChoice(dialog, "Latest", late)).not.toBeChecked();
  await expect(groups.gradingCheckbox(dialog)).toBeChecked();
  await groups.chooseSplit(dialog, [
    { name: "beta-1", members: [s1] },
    { name: "beta-2", members: [s2, s3] }
  ]);
  await groups.stageSplit(dialog);
  await groups.publishTransitions(["Archive: beta", submitted.slice(0, 7)]);

  const trees = await h.withGit(run, s1, async (git) => {
    const target = await h.activeGroup(run, assignment, "beta-1");
    await h.waitForRepoReady(run, assignment, { group: target.id }, [s1]);
    const job = await h.waitForSeedJobTerminal(run, (await h.seedJobTo(run, assignment, { group: target.id })).id);
    const clone = await git.clone((await h.findRepository(run, assignment, { group: target.id }))!.repository);
    expect(await clone.head()).toBe(job.result_sha);
    return {
      submitted: await clone.tree(submitted),
      head: await clone.tree("HEAD"),
      work: await clone.show("HEAD", "work.txt")
    };
  });
  expect(trees.head).toBe(trees.submitted);
  expect(trees.work).toBe("on time\n");

  for (const [name, reader] of [
    ["beta-1", s1],
    ["beta-2", s2]
  ] as const) {
    const target = await h.activeGroup(run, assignment, name);
    const job = await h.waitForSeedJobTerminal(run, (await h.seedJobTo(run, assignment, { group: target.id })).id);
    expect(job.source_sha).toBe(submitted);
    const repository = await h.waitForRepoReady(run, assignment, { group: target.id }, [reader]);
    await h.withGit(run, reader, async (git) => {
      const clone = await git.clone(repository.repository);
      expect(await clone.tree("HEAD"), `${name} has the submitted files`).toBe(trees.submitted);
    });
    const submission = await h.waitForSeedSubmissionActive(run, job.id, { graded: true });
    expect(submission.assignment_group_id).toBe(target.id);
    const runs = await h.actionsRunsOf(run, repository.repository, job.result_sha!);
    expect(runs.map((entry) => entry.ref).join(" "), "graded by a staff-triggered Actions run").toContain(
      "pawtograder-seed"
    );
    await groups.expectBadge(job.id, "Grading: Complete");
  }
  await h.expectArchived(run, beta, "split", members, source.repository);

  // The archived group's grade stays as it was, also when the others are released.
  expect(await h.reviewTotals(run, reviewId)).toEqual(totals);
  const { error } = await (
    await h.instructorClient(run)
  ).rpc("release_all_grading_reviews_for_assignment", {
    assignment_id: assignment.id
  });
  expect(error).toBeNull();
  expect(await h.reviewTotals(run, reviewId)).toEqual(totals);

  await run.utils.gotoCourseUrlWhenHeadingVisible(
    page,
    `/course/${run.klass.id}/manage/assignments/${assignment.id}`,
    `Assignment: ${assignment.slug}`
  );
  for (const name of ["beta-1", "beta-2"]) {
    await expect(
      page
        .getByRole("row")
        .filter({ has: page.getByText(name, { exact: true }) })
        .filter({ visible: true })
        .first()
    ).toBeVisible();
  }
}

/** L3: a student's earlier solo work is kept on a backup branch when the group's work replaces it. */
export async function splitWithDivergedSolo(run: h.Run, page: Page): Promise<void> {
  const [s1, s2] = run.students;
  const assignment = await h.createAssignment(run, "l3", { group_config: "both" });
  await h.release(run, assignment);
  const solo = await h.waitForRepoReady(run, assignment, { student: s1 }, [s1]);
  await h.waitForRepoReady(run, assignment, { student: s2 }, [s2]);
  const soloSha = await h.pushFile(
    run,
    s1,
    solo.repository,
    "solo.txt",
    "my own work\n",
    h.quietMessage(run, "Work alone")
  );

  const groups = await h.ManageGroups.open(run, page, assignment);
  const gamma = await groups.createGroup("gamma", [s1, s2], false);
  const source = await h.waitForRepoReady(run, assignment, { group: gamma.id }, [s2]);
  await h.pushFile(run, s2, source.repository, "group.txt", "our work\n", h.quietMessage(run, "Work together"));

  await groups.reload();
  const dialog = await groups.startSplit("gamma");
  await groups.chooseSplit(dialog);
  await expect(dialog.getByText("Some of these students already have work in a repository of their own")).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: `Back up and replace the work of ${s1.name}` })).toBeChecked();
  if ((await groups.gradingCheckbox(dialog).count()) > 0) await groups.setGrading(dialog, false);
  await groups.stageSplit(dialog);
  await groups.publishTransitions(["Archive: gamma"]);

  const job = await h.waitForSeedJobTerminal(run, (await h.seedJobTo(run, assignment, { student: s1 })).id);
  expect(job.backup_branch).toBe(`archive/pre-split-job-${job.id}`);
  await h.waitForRepoReady(run, assignment, { student: s1 }, [s1]);
  await h.withGit(run, s1, async (git) => {
    const clone = await git.clone(solo.repository);
    expect(await clone.files("HEAD")).toContain("group.txt");
    expect(await clone.files("HEAD")).not.toContain("solo.txt");
    expect(await clone.isAncestor(soloSha, "HEAD"), "main was fast-forwarded").toBe(true);
    expect(await clone.remoteBranches()).toContain(job.backup_branch);
    expect(await clone.resolve(`origin/${job.backup_branch}`)).toBe(soloSha);
    expect(await clone.show(`origin/${job.backup_branch}`, "solo.txt")).toBe("my own work\n");
  });
  await h.waitForSeedJobTerminal(run, (await h.seedJobTo(run, assignment, { student: s2 })).id);
  await h.expectArchived(run, gamma.id, "split", [s1, s2], source.repository);
}

/** L4: individuals bring their work to a new group as branches, which a student merges and submits. */
export async function mergeIndividuals(run: h.Run, page: Page): Promise<void> {
  const [s1, s2, s3] = run.students;
  const assignment = await h.createAssignment(run, "l4", { group_config: "both" });
  await h.release(run, assignment);
  const solo = [];
  for (const student of [s1, s2, s3]) solo.push(await h.waitForRepoReady(run, assignment, { student }, [student]));
  const alice = await h.pushFile(run, s1, solo[0].repository, "alice.txt", "alice\n", h.quietMessage(run, "Add alice"));
  const bob = await h.pushFile(run, s2, solo[1].repository, "bob.txt", "bob\n", h.quietMessage(run, "Add bob"));

  const groups = await h.ManageGroups.open(run, page, assignment);
  const team = await groups.createGroup("merged-team", [s1, s2, s3], true);
  const target = await h.waitForRepoReady(run, assignment, { group: team.id }, [s1]);
  const branches = new Map<string, string>();
  for (const job of await h.seedJobs(run, assignment)) {
    const own = job.source_repository_id === solo[2].id;
    // A copy of an untouched repository has nothing to bring. It is skipped, or never queued.
    const done = await h.waitForSeedJobTerminal(run, job.id, own ? "skipped_unchanged" : "completed");
    expect(done).toMatchObject({ mode: "import_branch", trigger_submission: false });
    if (!own) branches.set(done.target_branch!, done.result_sha!);
  }
  const [first, second] = [s1, s2].map((student) => `import/${student.login.toLowerCase()}`);
  expect([...branches.keys()].sort()).toEqual([first, second].sort());

  const merged = await h.withGit(run, s1, async (git) => {
    const clone = await git.clone(target.repository);
    expect(await clone.head(), "main is still the handout").toBe(target.provisioning_base_sha);
    expect((await clone.remoteBranches()).filter((name) => name.startsWith("import/")).sort()).toEqual(
      [first, second].sort()
    );
    for (const [branch, sha, commit] of [
      [first, branches.get(first), alice],
      [second, branches.get(second), bob]
    ] as const) {
      expect(await clone.resolve(`origin/${branch}`)).toBe(sha);
      expect(await clone.message(`origin/${branch}`)).not.toMatch(/\[(skip ci|ci skip|no ci)\]/i);
      expect(await clone.isAncestor(commit, `origin/${branch}`), `${branch} keeps the student's history`).toBe(true);
    }
    await clone.merge(s1, `origin/${first}`, "not used: this is a fast-forward");
    expect(await clone.head()).toBe(branches.get(first));
    const head = await clone.merge(s1, `origin/${second}`, h.submitMessage(run, "Bring our work together"));
    expect(await clone.files("HEAD")).toEqual(expect.arrayContaining(["alice.txt", "bob.txt"]));
    await clone.push();
    return head;
  });
  await h.waitForSubmission(run, assignment, { group: team.id }, merged, { graded: true });
}

/** L5: a merge into a group that has work keeps that work, also when a handout sync came after it. */
export async function mergeGroups(run: h.Run, page: Page): Promise<void> {
  const [s1, s2, s3] = run.students;
  const assignment = await h.createAssignment(run, "l5", { group_config: "groups" });
  const g1 = await h.createGroup(run, assignment, "g1", [s1]);
  const g2 = await h.createGroup(run, assignment, "g2", [s2, s3]);
  await h.release(run, assignment);
  const target = await h.waitForRepoReady(run, assignment, { group: g1 }, [s1]);
  const source = await h.waitForRepoReady(run, assignment, { group: g2 }, [s2]);
  const submitted = await h.pushFile(
    run,
    s1,
    target.repository,
    "target-only.txt",
    "only g1 has this\n",
    h.submitMessage(run, "Add target-only")
  );
  await h.waitForSubmission(run, assignment, { group: g1 }, submitted, { graded: true });
  if (run.provider === "github") {
    await h.advanceHandout(run, assignment, "HANDOUT-NOTES.md", "Second version of the handout.\n");
    await h.syncToLatestHandout(run, assignment, [target.id, source.id]);
  }
  await h.pushFile(run, s2, source.repository, "g2.txt", "g2's work\n", h.quietMessage(run, "Add g2"));
  const before = await h.withGit(run, s1, async (git) => (await git.clone(target.repository)).head());

  const groups = await h.ManageGroups.open(run, page, assignment);
  const dialog = await groups.startMerge(["g1", "g2"], "g1");
  await expect(dialog.getByText("The target group already has an active submission")).toBeVisible();
  await groups.stageMerge(dialog);
  await groups.publishTransitions(["import/group-g2"]);

  const job = await h.waitForSeedJobTerminal(run, (await h.seedJobTo(run, assignment, { group: g1 })).id);
  expect(job).toMatchObject({ mode: "import_branch", target_branch: "import/group-g2", trigger_submission: false });
  await h.withGit(run, s1, async (git) => {
    const clone = await git.clone(target.repository);
    expect(await clone.head(), "g1's main is as it was").toBe(before);
    expect(await clone.files("HEAD")).toContain("target-only.txt");
    const branch = "origin/import/group-g2";
    // Parented on what the repository was created with. On anything later, this merge would delete target-only.txt.
    expect(await clone.resolve(`${branch}^1`)).toBe(target.provisioning_base_sha);
    expect(await clone.files(branch)).not.toContain("target-only.txt");
    await clone.merge(s1, branch, h.quietMessage(run, "Merge g2"));
    expect(await clone.files("HEAD")).toEqual(
      expect.arrayContaining(["target-only.txt", "g2.txt", ...(run.provider === "github" ? ["HANDOUT-NOTES.md"] : [])])
    );
    await clone.push();
  });
  await h.expectArchived(run, g2, "merged", [s2, s3], source.repository);
  await expect(await groups.archivedGroup(g2)).toContainText("Merged into g1");
}

/** L6: an archived group's name can be used again, and the new group gets a repository of its own. */
export async function reuseArchivedName(run: h.Run, page: Page): Promise<void> {
  const [s1, s2] = run.students;
  const assignment = await h.createAssignment(run, "l6", { group_config: "both" });
  const original = await h.createGroup(run, assignment, "reuse-alpha", [s1, s2]);
  await h.release(run, assignment);
  const old = await h.waitForRepoReady(run, assignment, { group: original }, [s1]);
  await h.pushFile(run, s1, old.repository, "old.txt", "old\n", h.quietMessage(run, "Old work"));

  const groups = await h.ManageGroups.open(run, page, assignment);
  const dialog = await groups.startSplit("reuse-alpha");
  await groups.chooseSplit(dialog);
  await groups.setCheckbox(dialog, "Copy repository contents", false);
  await groups.stageSplit(dialog);
  await groups.publishTransitions(["Archive: reuse-alpha"]);
  expect(await h.seedJobs(run, assignment)).toEqual([]);
  await h.expectArchived(run, original, "split", [s1, s2], old.repository);

  await groups.reload();
  const reused = await groups.createGroup("reuse-alpha", [s1, s2], false);
  expect(reused.id).not.toBe(original);
  expect(reused.repo_slug).toBe(`reuse-alpha-${reused.id}`);
  const fresh = await h.waitForRepoReady(run, assignment, { group: reused.id }, [s1]);
  expect(fresh.repository.toLowerCase()).not.toBe(old.repository.toLowerCase());
  expect(fresh.repository.toLowerCase().endsWith(`-${reused.repo_slug}`)).toBe(true);
  await h.withGit(run, s1, async (git) => {
    expect(await (await git.clone(fresh.repository)).files("HEAD")).not.toContain("old.txt");
  });
  // The archived one is still where it was.
  expect((await h.findRepository(run, assignment, { group: original }))?.repository).toBe(old.repository);

  const second = await h.createAssignment(run, "l6-copy", { group_config: "both" });
  const { error } = await (
    await h.instructorClient(run)
  ).rpc("copy_groups_from_assignment", {
    p_class_id: run.klass.id,
    p_source_assignment_id: assignment.id,
    p_target_assignment_id: second.id
  });
  expect(error).toBeNull();
  const copied = await must(
    "read the copied groups",
    run.db
      .from("assignment_groups")
      .select("name, archived_at, assignment_groups_members(profile_id)")
      .eq("assignment_id", second.id)
  );
  expect(copied).toHaveLength(1);
  expect(copied[0]).toMatchObject({ name: "reuse-alpha", archived_at: null });
  expect(copied[0].assignment_groups_members.map((member) => member.profile_id).sort()).toEqual(
    [s1.profileId, s2.profileId].sort()
  );
}

/** L8: without an autograder, each target's submission is made straight from its commit. */
export async function splitPushDirect(run: h.Run, page: Page): Promise<void> {
  const [s1, s2] = run.students;
  const assignment = await h.createAssignment(run, "l8", { group_config: "groups", has_autograder: false });
  const group = await h.createGroup(run, assignment, "push-only", [s1, s2]);
  await h.release(run, assignment);
  const source = await h.waitForRepoReady(run, assignment, { group }, [s1]);
  const submitted = await h.pushFile(run, s1, source.repository, "essay.txt", "an essay\n", "Write the essay");
  await h.waitForSubmission(run, assignment, { group }, submitted, { graded: false });
  await h.passDueDate(run, assignment);

  const groups = await h.ManageGroups.open(run, page, assignment);
  const dialog = await groups.startSplit("push-only");
  await expect(dialog.getByRole("checkbox", { name: "Create initial submissions", exact: true })).toBeVisible();
  await groups.setGrading(dialog, true);
  await groups.chooseSplit(dialog, [
    { name: "push-1", members: [s1] },
    { name: "push-2", members: [s2] }
  ]);
  await groups.stageSplit(dialog);
  await groups.publishTransitions(["Archive: push-only"]);

  for (const [name, reader] of [
    ["push-1", s1],
    ["push-2", s2]
  ] as const) {
    const target = await h.activeGroup(run, assignment, name);
    await h.waitForRepoReady(run, assignment, { group: target.id }, [reader]);
    const job = await h.waitForSeedJobTerminal(run, (await h.seedJobTo(run, assignment, { group: target.id })).id);
    const submission = await h.waitForSeedSubmissionActive(run, job.id, { graded: false });
    expect(submission).toMatchObject({ assignment_group_id: target.id, ingestion_pending: false });
    const files = await must(
      "read the submission's files",
      run.db.from("submission_files").select("name, contents").eq("submission_id", submission.id)
    );
    expect(files).toContainEqual({ name: "essay.txt", contents: "an essay\n" });
  }
}

/** L11: an assignment with everything that could stop a delete is deleted whole, and its repositories are archived. */
export async function teardownAssignment(run: h.Run, page: Page): Promise<void> {
  const [s1, s2, s3] = run.students;
  const isGithub = run.provider === "github";
  const assignment = await h.createAssignment(run, "l11", { group_config: "both" });
  const done = await h.createGroup(run, assignment, "done", [s1, s2]);
  const waiting = await h.createGroup(run, assignment, "waiting", [s3]);
  await h.release(run, assignment);
  const source = await h.waitForRepoReady(run, assignment, { group: done }, [s1]);
  const other = await h.waitForRepoReady(run, assignment, { group: waiting }, [s3]);
  const sha = await h.pushFile(run, s1, source.repository, "done.txt", "done\n", h.submitMessage(run, "Finish"));
  await h.waitForSubmission(run, assignment, { group: done }, sha, { graded: true });
  await h.pushFile(run, s3, other.repository, "waiting.txt", "waiting\n", h.quietMessage(run, "Work on it"));

  const groups = await h.ManageGroups.open(run, page, assignment);
  const split = async (name: string, grading: boolean) => {
    const dialog = await groups.startSplit(name);
    await groups.chooseSplit(dialog);
    if (grading || (await groups.gradingCheckbox(dialog).count()) > 0) await groups.setGrading(dialog, grading);
    await groups.stageSplit(dialog);
    await groups.publishTransitions([`Archive: ${name}`]);
  };
  await split("done", true);
  const job = await h.seedJobTo(run, assignment, { student: s1 });
  await h.waitForSeedJobTerminal(run, job.id);
  const submission = await h.waitForSeedSubmissionActive(run, job.id, { graded: true });
  await h.gradeByHand(run, assignment, submission);
  await must(
    "release the review",
    run.db
      .from("submission_reviews")
      .update({ released: true })
      .eq("id", submission.grading_review_id!)
      .select("id")
      .single()
  );

  // On GitHub this copy stops at an open pull request. On Forgejo it may still be running when the teardown starts.
  if (isGithub) await h.requirePullRequests(run, assignment);
  await groups.reload();
  await split("waiting", false);
  const last = await h.seedJobTo(run, assignment, { student: s3 });
  if (isGithub) {
    const opened = await h.waitForSeedJobTerminal(run, last.id, "pr_opened");
    expect(opened.pr_number).not.toBeNull();
  }

  // The same teardown that every run ends with. An error such as 23503 from the delete fails it.
  await h.teardownOrThrow(run, { assignmentIds: [assignment.id], users: false });
  expect(await leftoverRows(run.db, assignment.id)).toEqual([]);
  const { count, error } = await run.db
    .from("repository_git_leases")
    .select("*", { count: "exact", head: true })
    .in("repository_id", [source.id, other.id]);
  expect(error).toBeNull();
  expect(count).toBe(0);

  const { manifest } = run.store;
  expect(manifest.assignments.find((entry) => entry.assignment_id === assignment.id)?.deleted).toBe(true);
  const remote = [...manifest.remote_github_repos, ...manifest.remote_forgejo_repos].filter(
    (repo) => repo.assignment_slug === assignment.slug
  );
  expect(remote.filter((repo) => repo.role === "student").map((repo) => repo.state)).not.toContain("live");
  expect(remote.filter((repo) => repo.role !== "student").map((repo) => repo.state)).toEqual(
    expect.arrayContaining(["deleted"])
  );
  expect(manifest.open_seed_prs).toEqual([]);
}
