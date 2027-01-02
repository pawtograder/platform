/**
 * Unit tests for the push handling shared by github-repo-webhook and forgejo-repo-webhook.
 *
 * The GitHub cases pin the queries and the `repository_check_runs` row to what github-repo-webhook
 * produced before the code moved here (#1109): same filters, same row, `created_by` still
 * "github push by <pusher>".
 *
 * Run from supabase/functions:  deno test --no-check --allow-read --allow-env --allow-net _shared/RepoPush.test.ts
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  acceptStudentRepoPush,
  findSeedMergePush,
  findStudentRepository,
  fromGitHubPush,
  hasActiveRepositoryEnrollment,
  ilikeLiteral,
  isDefaultBranchPush,
  isDirectSeedPush,
  forgejoPushEventId,
  pushEventId,
  recordCommitCheckRun,
  recordSeedMergeBranchLeft,
  recordSeedMergePush,
  SEED_MERGE_CREATED_BY,
  SEED_MERGE_PUSH_WINDOW_MS,
  SEED_PUSH_CREATED_BY,
  seedJobOfBranch,
  type CommitPullRequest,
  type GitHubPushPayload,
  type RepoPush
} from "./RepoPush.ts";
import { fakeSupabase, repositoryRow } from "./RepoPushFakeClient.ts";

const SHA = "3f786850e387550fdab836ed7e6dc881de23001b";
const PARENT_SHA = "89e6c98d92887913cadf06b2adb97f26cde4849b";

/** A GitHub push event, trimmed to plain fields, as EventBridge delivers it in `detail`. */
function gitHubPayload(overrides: Partial<GitHubPushPayload> = {}): GitHubPushPayload {
  const commit = {
    id: SHA,
    message: "Finish part 1 #submit",
    timestamp: "2026-11-09T10:00:00-05:00",
    author: { name: "Alex Kim" },
    removed: []
  };
  return {
    ref: "refs/heads/main",
    after: SHA,
    repository: { full_name: "cs101/hw1-alex", default_branch: "main" },
    head_commit: commit,
    commits: [{ ...commit, id: PARENT_SHA, message: "Start part 1" }, commit],
    pusher: { name: "alexkim" },
    ...overrides
  };
}

function tables() {
  return {
    repositories: [
      repositoryRow({ id: 1, git_provider: "github" }),
      repositoryRow({ id: 2, git_provider: "forgejo", profile_id: "other-profile" })
    ],
    assignments: [
      { id: 100, git_provider: "github", submission_mode: "push", has_autograder: true, repo_mode: "individual" }
    ],
    repository_check_runs: [] as Record<string, unknown>[]
  };
}

/** Replaces `status.created_at`, which is the insert time, after checking it is one. */
function withoutCreatedAt(row: Record<string, unknown>) {
  const status = row.status as Record<string, unknown>;
  assert(!Number.isNaN(Date.parse(status.created_at as string)));
  return { ...row, status: { ...status, created_at: "<now>" } };
}

Deno.test("fromGitHubPush carries the payload fields the handler reads", () => {
  const payload = gitHubPayload();
  assertEquals(fromGitHubPush(payload), {
    provider: "github",
    repository: "cs101/hw1-alex",
    ref: "refs/heads/main",
    after: SHA,
    defaultBranch: "main",
    headCommit: payload.head_commit,
    commits: payload.commits,
    pushedAt: null,
    pusherName: "alexkim",
    before: payload.before,
    forced: payload.forced
  });
});

Deno.test("GitHub push: same lookups and the same commit history rows as before the move", async () => {
  const { client, queries, inserts } = fakeSupabase(tables());
  const scope = new Sentry.Scope();
  const push = fromGitHubPush(gitHubPayload());

  const repo = await findStudentRepository(client, "github", push.repository, scope);
  assertEquals(repo?.id, 1);
  assert(isDefaultBranchPush(push, scope));
  const accepted = await acceptStudentRepoPush(client, push, repo!, scope);
  assertEquals(accepted?.assignment?.id, 100);
  for (const commit of push.commits) await recordCommitCheckRun(client, repo!, push, commit, scope);

  assertEquals(
    queries.map((q) => [q.table, q.filters]),
    [
      [
        "repositories",
        [
          ["git_provider", "github"],
          ["repository", "cs101/hw1-alex"]
        ]
      ],
      [
        "assignments",
        [
          ["git_provider", "github"],
          ["id", 100]
        ]
      ],
      [
        "repository_check_runs",
        [
          ["repository_id", 1],
          ["sha", PARENT_SHA]
        ]
      ],
      [
        "repository_check_runs",
        [
          ["repository_id", 1],
          ["sha", SHA]
        ]
      ]
    ]
  );
  const row = (message: string, sha: string) => ({
    repository_id: 1,
    check_run_id: null,
    class_id: 10,
    assignment_group_id: null,
    commit_message: message,
    sha,
    profile_id: "student-profile",
    status: {
      created_at: "<now>",
      commit_author: "Alex Kim",
      commit_date: "2026-11-09T10:00:00-05:00",
      created_by: "github push by alexkim"
    }
  });
  assertEquals(
    inserts.map((i) => [i.table, withoutCreatedAt(i.row)]),
    [
      ["repository_check_runs", row("Start part 1", PARENT_SHA)],
      ["repository_check_runs", row("Finish part 1 #submit", SHA)]
    ]
  );
});

Deno.test("findStudentRepository only matches a repository on the given provider", async () => {
  const name = "cs101/hw1-alex";
  const both = fakeSupabase(tables());
  assertEquals((await findStudentRepository(both.client, "forgejo", name, new Sentry.Scope()))?.id, 2);
  assertEquals((await findStudentRepository(both.client, "github", name, new Sentry.Scope()))?.id, 1);

  const githubOnly = fakeSupabase({ repositories: [repositoryRow({ id: 1, git_provider: "github" })] });
  assertEquals(await findStudentRepository(githubOnly.client, "forgejo", name, new Sentry.Scope()), null);

  const forgejoOnly = fakeSupabase({ repositories: [repositoryRow({ id: 2, git_provider: "forgejo" })] });
  assertEquals(await findStudentRepository(forgejoOnly.client, "github", name, new Sentry.Scope()), null);
});

Deno.test("findStudentRepository ignores case for Forgejo only", async () => {
  const both = fakeSupabase(tables());
  assertEquals((await findStudentRepository(both.client, "forgejo", "CS101/HW1-Alex", new Sentry.Scope()))?.id, 2);
  // GitHub's lookup is unchanged: an exact, case-sensitive `eq`.
  assertEquals(await findStudentRepository(both.client, "github", "CS101/HW1-Alex", new Sentry.Scope()), null);
  assertEquals(
    both.queries.map((q) => q.filters),
    [
      [
        ["git_provider", "forgejo"],
        ["repository", { ilike: "CS101/HW1-Alex" }]
      ],
      [
        ["git_provider", "github"],
        ["repository", "CS101/HW1-Alex"]
      ]
    ]
  );
});

Deno.test("ilikeLiteral escapes the ILIKE wildcards and the escape character", () => {
  assertEquals(ilikeLiteral("cs101/hw1-alex"), "cs101/hw1-alex");
  assertEquals(ilikeLiteral("cs_101/100%\\done"), "cs\\_101/100\\%\\\\done");
});

Deno.test("acceptStudentRepoPush ignores an assignment on the other provider", async () => {
  const { client } = fakeSupabase(tables());
  const forgejoPush: RepoPush = { ...fromGitHubPush(gitHubPayload()), provider: "forgejo" };
  assertEquals(await acceptStudentRepoPush(client, forgejoPush, repositoryRow(), new Sentry.Scope()), {
    assignment: null
  });
});

Deno.test("isDefaultBranchPush uses the repository's default branch, or main", () => {
  const scope = new Sentry.Scope();
  const push = fromGitHubPush(gitHubPayload());
  assert(isDefaultBranchPush(push, scope));
  assert(!isDefaultBranchPush({ ...push, ref: "refs/heads/scratch" }, scope));
  assert(isDefaultBranchPush({ ...push, ref: "refs/heads/master", defaultBranch: "master" }, scope));
  assert(!isDefaultBranchPush({ ...push, defaultBranch: "master" }, scope));
  assert(isDefaultBranchPush({ ...push, defaultBranch: undefined }, scope));
  assert(isDefaultBranchPush({ ...push, defaultBranch: null }, scope));
});

Deno.test("acceptStudentRepoPush drops pushes Pawtograder doesn't act on", async () => {
  const push = fromGitHubPush(gitHubPayload());
  const cases: [string, Record<string, unknown>, RepoPush][] = [
    ["pr-mode assignment", { submission_mode: "pr" }, push],
    ["repo_mode none", { repo_mode: "none" }, push],
    ["repo_mode no_submission", { repo_mode: "no_submission" }, push],
    ["submission tag", {}, { ...push, ref: "refs/tags/pawtograder-submit/1" }],
    ["preview tag", {}, { ...push, ref: "refs/tags/pawtograder-preview/2/deadbeef" }],
    ["no head commit", {}, { ...push, headCommit: null }]
  ];
  for (const [label, assignment, input] of cases) {
    const t = tables();
    Object.assign(t.assignments[0], assignment);
    const { client } = fakeSupabase(t);
    assertEquals(await acceptStudentRepoPush(client, input, repositoryRow(), new Sentry.Scope()), null, label);
  }
});

Deno.test("recordCommitCheckRun leaves an existing row alone and treats a lost insert race as done", async () => {
  const push = fromGitHubPush(gitHubPayload());
  const commit = push.commits[1];
  const t = tables();
  t.repository_check_runs.push({ id: 9, repository_id: 1, sha: SHA });
  const existing = fakeSupabase(t);
  await recordCommitCheckRun(existing.client, repositoryRow(), push, commit, new Sentry.Scope());
  assertEquals(existing.inserts, []);

  const race = fakeSupabase(tables(), { insertError: { code: "23505", message: "duplicate key" } });
  await recordCommitCheckRun(race.client, repositoryRow(), push, commit, new Sentry.Scope());

  const failing = fakeSupabase(tables(), { insertError: { code: "42501", message: "permission denied" } });
  await assertRejects(() => recordCommitCheckRun(failing.client, repositoryRow(), push, commit, new Sentry.Scope()));
});

Deno.test("hasActiveRepositoryEnrollment checks active individual, staff, and group memberships", async () => {
  const activeIndividual = fakeSupabase({
    user_roles: [{ id: 1, class_id: 10, private_profile_id: "student-profile", role: "student", disabled: false }]
  });
  assertEquals(await hasActiveRepositoryEnrollment(activeIndividual.client, repositoryRow(), new Sentry.Scope()), {
    active: true
  });

  const droppedIndividual = fakeSupabase({
    user_roles: [{ id: 1, class_id: 10, private_profile_id: "student-profile", role: "student", disabled: true }]
  });
  assertEquals(await hasActiveRepositoryEnrollment(droppedIndividual.client, repositoryRow(), new Sentry.Scope()), {
    active: false,
    reason: "owner_inactive"
  });

  const activeStaff = fakeSupabase({
    user_roles: [{ id: 2, class_id: 10, private_profile_id: "staff-profile", role: "instructor", disabled: false }]
  });
  assertEquals(
    await hasActiveRepositoryEnrollment(
      activeStaff.client,
      repositoryRow({ profile_id: "staff-profile" }),
      new Sentry.Scope()
    ),
    { active: true }
  );

  const groupRepo = repositoryRow({ profile_id: null, assignment_group_id: 42 });
  const mixedGroup = fakeSupabase({
    assignment_groups_members: [
      { assignment_group_id: 42, profile_id: "p1" },
      { assignment_group_id: 42, profile_id: "p2" }
    ],
    user_roles: [
      { id: 1, class_id: 10, private_profile_id: "p1", role: "student", disabled: true },
      { id: 2, class_id: 10, private_profile_id: "p2", role: "student", disabled: false }
    ]
  });
  assertEquals(await hasActiveRepositoryEnrollment(mixedGroup.client, groupRepo, new Sentry.Scope()), { active: true });

  const droppedGroup = fakeSupabase({
    assignment_groups_members: [{ assignment_group_id: 42, profile_id: "p1" }],
    user_roles: [{ id: 1, class_id: 10, private_profile_id: "p1", role: "student", disabled: true }]
  });
  assertEquals(await hasActiveRepositoryEnrollment(droppedGroup.client, groupRepo, new Sentry.Scope()), {
    active: false,
    reason: "no_active_group_members"
  });

  const emptyGroup = fakeSupabase({ assignment_groups_members: [], user_roles: [] });
  assertEquals(await hasActiveRepositoryEnrollment(emptyGroup.client, groupRepo, new Sentry.Scope()), {
    active: false,
    reason: "group_has_no_members"
  });

  const orphanRepo = repositoryRow({ profile_id: null, assignment_group_id: null });
  assertEquals(await hasActiveRepositoryEnrollment(emptyGroup.client, orphanRepo, new Sentry.Scope()), {
    active: false,
    reason: "no_repo_owner"
  });
});

Deno.test("acceptStudentRepoPush returns assignment group_config for push-direct enforcement", async () => {
  const t = tables();
  t.assignments = [
    {
      id: 100,
      git_provider: "github",
      submission_mode: "push",
      has_autograder: false,
      repo_mode: "template_only_staff",
      group_config: "groups"
    } as unknown as (typeof t.assignments)[number]
  ];
  const { client } = fakeSupabase(t);
  const scope = new Sentry.Scope();
  const accepted = await acceptStudentRepoPush(client, fromGitHubPush(gitHubPayload()), repositoryRow(), scope);
  assertEquals(accepted?.assignment?.group_config, "groups");
});

Deno.test("acceptStudentRepoPush ignores the push of every grading tag", async () => {
  const { client } = fakeSupabase(tables());
  for (const tag of [`pawtograder-submit/${SHA}`, `pawtograder-preview/3/${SHA}`, `pawtograder-seed/12/3/${SHA}`]) {
    const push = fromGitHubPush(gitHubPayload({ ref: `refs/tags/${tag}` }));
    assertEquals(await acceptStudentRepoPush(client, push, repositoryRow(), new Sentry.Scope()), null, tag);
  }
  const push = fromGitHubPush(gitHubPayload());
  assert(await acceptStudentRepoPush(client, push, repositoryRow(), new Sentry.Scope()));
});

Deno.test("seedJobOfBranch reads only a seed's branch", () => {
  assertEquals(seedJobOfBranch("import/split-job-12"), 12);
  for (const branch of [
    "import/split-job-",
    "import/split-job-0",
    "import/split-job-012",
    "import/split-job-12-old",
    "x/import/split-job-12",
    "import/split-job-9007199254740993",
    "sync-to-abc"
  ])
    assertEquals(seedJobOfBranch(branch), null, branch);
});

const TREE = "7".repeat(40);
const PLANNED = "8".repeat(40);
/** What Pawtograder's own record of a seed is before the worker has saved the pull request's number. */
const seedJob = (overrides: Record<string, unknown> = {}) => ({
  id: 12,
  target_repository_id: 1,
  mode: "seed_main",
  status: "running",
  pr_number: null,
  pr_closed_numbers: [],
  planned_result_sha: PLANNED,
  planned_tree_sha: TREE,
  result_sha: null,
  ...overrides
});
const mergedPull = (overrides: Partial<CommitPullRequest> = {}): CommitPullRequest => ({
  number: 5,
  mergedAt: "2026-12-01T00:00:00Z",
  mergeCommitSha: SHA,
  headRef: "import/split-job-12",
  headRepoFullName: "CS101/hw1-alex",
  ...overrides
});
const defaultPush = (overrides: Partial<GitHubPushPayload> = {}) =>
  fromGitHubPush(gitHubPayload({ before: PARENT_SHA, forced: false, ...overrides }));
const withMessage = (message: string) => ({ head_commit: { ...gitHubPayload().head_commit!, message } });

/** `asked` is what GitHub was asked about. */
async function seedMerge(push: RepoPush, pulls: CommitPullRequest[], job: Record<string, unknown> = seedJob()) {
  const asked: string[] = [];
  const found = await findSeedMergePush(
    fakeSupabase({ repository_seed_jobs: [job] }).client,
    push,
    1,
    (repository, sha) => (asked.push(`${repository} ${sha}`), Promise.resolve(pulls)),
    new Sentry.Scope()
  );
  return { found: found?.jobId ?? null, asked };
}

Deno.test("findSeedMergePush recognizes a merge that comes before the pull request's number is recorded", async () => {
  const { found, asked } = await seedMerge(defaultPush(), [mergedPull()]);
  assertEquals([found, asked], [12, [`cs101/hw1-alex ${SHA}`]]);
  for (const status of ["pr_opened", "completed", "pr_merged_modified", "failed"]) {
    assertEquals((await seedMerge(defaultPush(), [mergedPull()], seedJob({ status, pr_number: 5 }))).found, 12, status);
  }
});

Deno.test("findSeedMergePush counts only the pull request that the job has recorded", async () => {
  // Somebody uses the seed's branch again.
  const later = mergedPull({ number: 9 });
  for (const status of ["pr_opened", "completed", "pr_merged_modified", "failed", "cancelled"]) {
    const job = seedJob({ status, pr_number: 4 });
    assertEquals((await seedMerge(defaultPush(), [later], job)).found, null, status);
    assertEquals((await seedMerge(defaultPush(), [later, mergedPull({ number: 4 })], job)).found, 12, status);
  }
});

Deno.test("findSeedMergePush goes by the branch only while an active job has no number yet", async () => {
  for (const [status, found] of [
    ["pending", 12],
    ["running", 12],
    ["pr_opened", 12],
    ["completed", null],
    ["pr_merged_modified", null],
    ["failed", null],
    ["cancelled", null]
  ] as const) {
    // After an instructor's retry, a replacement for pull request 4.
    const job = seedJob({ status, pr_closed_numbers: [4] });
    assertEquals((await seedMerge(defaultPush(), [mergedPull({ number: 9 })], job)).found, found, status);
    // Pull request 4 itself, reopened and merged.
    assertEquals(
      (await seedMerge(defaultPush(), [mergedPull({ number: 4 })], job)).found,
      found,
      `${status}, reopened`
    );
  }
});

Deno.test(
  "findSeedMergePush: a reopened pull request is the seed's before and after the worker records it",
  async () => {
    const reopened = mergedPull({ number: 4 });
    const beforeWorker = seedJob({ status: "running", pr_closed_numbers: [4] });
    // What recordOutcome (gitSync/seedEntry.ts) makes of it: the number is the job's again, and off the list.
    const afterWorker = seedJob({ status: "completed", pr_number: 4, pr_closed_numbers: [], result_sha: SHA });
    for (const job of [beforeWorker, afterWorker]) {
      assertEquals((await seedMerge(defaultPush(), [reopened], job)).found, 12, String(job.status));
    }
    // Closed and never merged, and a later one from the same branch once the job is over.
    assertEquals(
      (await seedMerge(defaultPush(), [mergedPull({ number: 4, mergedAt: null })], beforeWorker)).found,
      null
    );
    assertEquals((await seedMerge(defaultPush(), [mergedPull({ number: 9 })], afterWorker)).found, null);
  }
);

Deno.test(
  "findSeedMergePush: High #6 does not suppress a push for an unmerged-closed PR superseded by a newer seed job",
  async () => {
    const olderFailed = seedJob({
      id: 12,
      status: "failed",
      pr_number: 4,
      seed_ordered_at: "2026-11-09T10:00:00Z",
      created_at: "2026-11-09T10:00:00Z"
    });
    const newerPending = seedJob({
      id: 13,
      status: "pending",
      pr_number: null,
      seed_ordered_at: "2026-11-09T11:00:00Z",
      created_at: "2026-11-09T11:00:00Z"
    });
    const { client } = fakeSupabase({ repository_seed_jobs: [olderFailed, newerPending] });
    const found = await findSeedMergePush(
      client,
      defaultPush(),
      1,
      () => Promise.resolve([mergedPull({ number: 4 })]),
      new Sentry.Scope()
    );
    assertEquals(found, null);
  }
);

const seedMessage = (job: number) => `Start from cs101/hw1-old [skip ci]\n\nPawtograder-Seed-Job-Id: ${job}\nX: y`;

Deno.test("isDirectSeedPush: the worker's push of a commit that a seed planned or ended with", async () => {
  const bot = { sender: { type: "Bot" } };
  const planned = { planned_result_sha: SHA };
  const ended = { result_sha: SHA };
  for (const [label, payload, job, expected] of [
    ["planned, by the app", bot, planned, true],
    ["ended with, by the app", bot, ended, true],
    ["to the pull request's branch", { ...bot, ref: "refs/heads/import/split-job-12" }, planned, true],
    ["planned, with the worker's message", withMessage(seedMessage(12)), planned, true],
    ["the message of another job", withMessage(seedMessage(13)), planned, false],
    ["the message without [skip ci]", withMessage("Work\n\nPawtograder-Seed-Job-Id: 12"), planned, false],
    ["the message on another commit", withMessage(seedMessage(12)), {}, false],
    ["the app's push of another commit, such as a handout sync", bot, {}, false],
    ["a student's commit that a seed left as it was", {}, ended, false],
    ["another repository's seed", bot, { ...planned, target_repository_id: 2 }, false],
    ["an import", bot, { ...planned, mode: "import_branch" }, false]
  ] as [string, Partial<GitHubPushPayload>, Record<string, unknown>, boolean][]) {
    const { client } = fakeSupabase({ repository_seed_jobs: [seedJob(job)] });
    assertEquals(await isDirectSeedPush(client, defaultPush(payload), 1, new Sentry.Scope()), expected, label);
  }
  // An ordinary push costs no query.
  const { client, queries } = fakeSupabase({ repository_seed_jobs: [seedJob(ended)] });
  await isDirectSeedPush(client, defaultPush(), 1, new Sentry.Scope());
  assertEquals(queries, []);
  assert(SEED_PUSH_CREATED_BY.startsWith("manual trigger"), "what a deadline regrade leaves out");
});

Deno.test("pushEventId is the same for every delivery of a push, and for no other push", () => {
  const push = { before: PARENT_SHA, after: SHA };
  assertEquals(pushEventId(push, "t1"), pushEventId({ ...push }, "t1"));
  for (const other of [
    pushEventId(push, "t2"),
    pushEventId({ ...push, before: PLANNED }, "t1"),
    pushEventId({ ...push, after: PLANNED }, "t1")
  ]) {
    assert(other !== pushEventId(push, "t1"));
  }
  // From B back to A twice looks the same without a time.
  assertEquals(pushEventId(push, null), null);
});

Deno.test("forgejoPushEventId names every push, with or without the time of the repository's update", () => {
  const head = { id: SHA, message: "", timestamp: "2026-11-09T11:53:33-05:00", author: { name: "" }, removed: [] };
  const push = { repository: "cs101/hw1", ref: "refs/heads/main", before: PARENT_SHA, after: SHA, headCommit: head };
  assertEquals(forgejoPushEventId({ ...push, repositoryUpdatedAt: "t1" }), pushEventId(push, "t1"));
  const fallback = `unstamped:${PARENT_SHA}:${SHA}:`;
  assertEquals(forgejoPushEventId(push), fallback + head.timestamp);
  assertEquals(forgejoPushEventId({ ...push, headCommit: { ...head, timestamp: "" } }), fallback + SHA);
  assertEquals(forgejoPushEventId({ ...push, headCommit: null }), fallback);
  // The id is stored, and a repository's name can hold a student's or a group's.
  for (const name of [push.repository, push.ref]) assert(!forgejoPushEventId(push).includes(name), name);
});

Deno.test("recordCommitCheckRun marks a seed merge's commits, and keeps the record of a student's push", async () => {
  const push = defaultPush();
  const commit = push.commits[0];
  const fresh = fakeSupabase({ repository_check_runs: [] });
  await recordCommitCheckRun(fresh.client, repositoryRow(), push, commit, new Sentry.Scope(), SEED_MERGE_CREATED_BY);
  const [{ row }] = fresh.inserts;
  assertEquals((row.status as { created_by: string }).created_by, "manual trigger: group split merge");
  // What the deadline regrade functions leave out: status->>'created_by' LIKE 'manual trigger%'.
  assert(SEED_MERGE_CREATED_BY.startsWith("manual trigger"));

  const pushed = fakeSupabase({ repository_check_runs: [{ id: 1, repository_id: 1, sha: commit.id }] });
  await recordCommitCheckRun(pushed.client, repositoryRow(), push, commit, new Sentry.Scope(), SEED_MERGE_CREATED_BY);
  assertEquals(pushed.inserts, []);
});

Deno.test("findSeedMergePush recognizes a squash with other files and a subject of its own", async () => {
  const push = defaultPush(withMessage("Our starting point\n\nwith some edits"));
  assertEquals((await seedMerge(push, [mergedPull()])).found, 12);
});

Deno.test("findSeedMergePush recognizes a squash that carries a commit's #submit", async () => {
  const push = defaultPush(withMessage("Start from cs101/hw1-old (#5)\n\n* finish part 1 #submit"));
  assertEquals((await seedMerge(push, [mergedPull()])).found, 12);
});

Deno.test("findSeedMergePush leaves a student's own commit with the planned files alone", async () => {
  // The message says so too, but GitHub names no pull request for the commit.
  const push = defaultPush(withMessage("Merge pull request #5 from cs101/import/split-job-12"));
  assertEquals((await seedMerge(push, [])).found, null);
});

Deno.test("findSeedMergePush leaves a push back to a merge that was already there alone", async () => {
  const done = seedJob({ status: "completed", pr_number: 5, result_sha: SHA });
  for (const push of [defaultPush({ forced: true }), defaultPush({ before: SHA })]) {
    assertEquals(await seedMerge(push, [mergedPull()], done), { found: null, asked: [] });
  }
});

Deno.test("findSeedMergePush counts only the merged pull request of this repository's own seed", async () => {
  for (const [label, pull] of [
    ["not merged", { mergedAt: null }],
    // GitHub also lists a pull request for the commits it contains.
    ["merged as another commit", { mergeCommitSha: PARENT_SHA }],
    ["a student's branch", { headRef: "my-branch" }],
    ["another job's branch", { headRef: "import/split-job-13" }],
    ["a fork", { headRepoFullName: "eve/hw1-alex" }],
    ["a fork that is gone", { headRepoFullName: null }]
  ] as [string, Partial<CommitPullRequest>][]) {
    assertEquals((await seedMerge(defaultPush(), [mergedPull(pull)])).found, null, label);
  }
});

Deno.test("findSeedMergePush asks GitHub only about a repository that a seed was planned for", async () => {
  for (const job of [{ target_repository_id: 2 }, { mode: "import_branch" }, { planned_result_sha: null }]) {
    assertEquals(await seedMerge(defaultPush(), [mergedPull()], seedJob(job)), { found: null, asked: [] });
  }
  const forgejo = { ...defaultPush(), provider: "forgejo" as const };
  assertEquals((await seedMerge(forgejo, [mergedPull()])).asked, []);
  // Not knowing is no answer: the delivery is retried.
  await assertRejects(
    () =>
      findSeedMergePush(
        fakeSupabase({ repository_seed_jobs: [seedJob()] }).client,
        defaultPush(),
        1,
        () => Promise.reject(new Error("Bad Gateway")),
        new Sentry.Scope()
      ),
    Error,
    "Bad Gateway"
  );
});

const MERGED_AT = "2026-12-01T00:00:00Z";
const MERGED_MS = Date.parse(MERGED_AT);
/** `seconds` after the merge. */
const after = (seconds: number) => new Date(MERGED_MS + seconds * 1000).toISOString();
const pushedAfter = (seconds: number) => ({
  repository: { full_name: "cs101/hw1-alex", default_branch: "main", pushed_at: MERGED_MS / 1000 + seconds }
});
/** A is `PARENT_SHA`, and M is `SHA`, the merge of pull request 5. */
const aToM = (seconds: number) => defaultPush(pushedAfter(seconds));
const mToA = (seconds: number) =>
  defaultPush({ before: SHA, after: PARENT_SHA, forced: true, ...pushedAfter(seconds) });

/** Any commit that is neither the merge nor its parent. */
const OTHER_SHA = "9".repeat(40);
/** A force push that has nothing to do with the merge. */
const unrelated = (seconds: number) =>
  defaultPush({ before: TREE, after: OTHER_SHA, forced: true, ...pushedAfter(seconds) });

/**
 * The fake client with in-memory versions of `record_seed_merge_branch_left` and `claim_seed_merge_push`, without the limit
 * on the number of commits. The SQL itself is tested in tests/sql/group-split-grading-continuity.sql.
 */
function seedClient(job: Record<string, unknown>) {
  const { client } = fakeSupabase({ repository_seed_jobs: [job] });
  const left = () => job.pr_merge_left_by_sha as Record<string, string>;
  const functions: Record<string, (args: Record<string, unknown>) => void> = {
    record_seed_merge_branch_left: ({ p_repository_id, p_before_sha, p_left_at, p_forced }) => {
      const sha = p_before_sha as string;
      const active = ["pending", "running", "pr_opened", "completed", "pr_merged_modified"];
      if (job.target_repository_id !== p_repository_id || job.mode !== "seed_main" || !job.planned_result_sha) return;
      const canHaveMerge = job.pr_number != null || active.includes(job.status as string);
      if (job.pr_merge_sha !== sha && job.result_sha !== sha && !(p_forced && canHaveMerge)) return;
      const earliest = Math.min(Date.parse(left()[sha] ?? "") || Infinity, Date.parse(p_left_at as string));
      job.pr_merge_left_by_sha = { ...left(), [sha]: new Date(earliest).toISOString() };
    },
    claim_seed_merge_push: ({ p_job_id, p_merge_sha, p_pushed_at }) => {
      const leftAt = left()[p_merge_sha as string];
      if (job.id !== p_job_id) return;
      if (leftAt && !(Date.parse((p_pushed_at as string | undefined) ?? "") < Date.parse(leftAt))) return;
      job.pr_merge_sha ??= p_merge_sha;
      job.pr_merge_pushed_at ??= p_pushed_at ?? null;
    }
  };
  const rpc = (name: string, args: Record<string, unknown>) => {
    functions[name](args);
    return Promise.resolve({ data: null, error: null });
  };
  return Object.assign(client, { rpc }) as typeof client;
}

/** Handles pushes one after the other on one job, in the order that github-repo-webhook calls these functions. */
function seedRepo(overrides: Record<string, unknown> = {}) {
  const job: Record<string, unknown> = seedJob({
    status: "pr_opened",
    pr_number: 5,
    pr_merge_sha: null,
    pr_merge_pushed_at: null,
    pr_merge_left_by_sha: {},
    ...overrides
  });
  const client = seedClient(job);
  const scope = new Sentry.Scope();
  /** When the branch first left the merge. */
  const leftMerge = () => (job.pr_merge_left_by_sha as Record<string, string>)[SHA] ?? null;
  /** `meanwhile` runs while the push waits for GitHub, and `beforeRecord` once it has been classified. */
  const deliver = async (push: RepoPush, meanwhile?: () => Promise<unknown>, beforeRecord?: () => Promise<unknown>) => {
    const listPullRequests = async () => {
      await meanwhile?.();
      return push.after === SHA ? [mergedPull()] : [];
    };
    const found = await findSeedMergePush(client, push, 1, listPullRequests, scope);
    await beforeRecord?.();
    if (found !== null && (await recordSeedMergePush(client, push, found, scope))) return found.jobId;
    await recordSeedMergeBranchLeft(client, push, 1, scope);
    return null;
  };
  return { job, client, deliver, leftMerge };
}

Deno.test("fromGitHubPush reads repository.pushed_at", () => {
  const pushedAt = (pushed_at?: number | string | null) =>
    fromGitHubPush(gitHubPayload({ repository: { full_name: "cs101/hw1-alex", pushed_at } })).pushedAt;
  assertEquals(pushedAt(MERGED_MS / 1000), new Date(MERGED_AT));
  assertEquals(pushedAt(MERGED_AT), new Date(MERGED_AT));
  for (const missing of [undefined, null, "", "yesterday", NaN]) assertEquals(pushedAt(missing), null, String(missing));
});

Deno.test("findSeedMergePush recognizes the merge only in the window that ends at the merge's time", async () => {
  const limit = SEED_MERGE_PUSH_WINDOW_MS / 1000;
  for (const [seconds, found] of [
    [0, 12],
    [-1, 12],
    [-limit, 12],
    [1, null],
    [limit, null],
    [-limit - 1, null]
  ] as const) {
    assertEquals(await seedRepo().deliver(aToM(seconds)), found, `${seconds}s`);
  }
});

Deno.test(
  "findSeedMergePush recognizes a late delivery of the merge, before and after the branch left it",
  async () => {
    const { job, deliver, leftMerge } = seedRepo();
    assertEquals(await deliver(aToM(0)), 12);
    assertEquals(await deliver(aToM(0)), 12);
    assertEquals(job.pr_merge_sha, SHA);
    assertEquals(await deliver(mToA(7200)), null);
    assertEquals(leftMerge(), after(7200));
    assertEquals(await deliver(aToM(0)), 12);
  }
);

Deno.test(
  "findSeedMergePush leaves a fast-forward back to the merge alone, with no record that it was left",
  async () => {
    const { deliver, leftMerge } = seedRepo();
    assertEquals(await deliver(aToM(60)), null);
    assertEquals(leftMerge(), null);
  }
);

Deno.test("findSeedMergePush leaves a fast-forward back to the merge alone within seconds", async () => {
  for (const [left, back] of [
    [2, 4],
    [2, 2],
    [0, 0]
  ]) {
    const label = `left after ${left}s, back after ${back}s`;
    const { job, deliver, leftMerge } = seedRepo();
    assertEquals(await deliver(aToM(0)), 12, label);
    assertEquals(await deliver(mToA(left)), null, label);
    assertEquals([job.pr_merge_sha, leftMerge()], [SHA, after(left)], label);
    assertEquals(await deliver(aToM(back)), null, label);
  }
});

Deno.test("findSeedMergePush: a push back without a time counts as the student's once the branch left", async () => {
  const { deliver } = seedRepo();
  assertEquals(await deliver(aToM(0)), 12);
  await deliver(mToA(2));
  assertEquals(await deliver(defaultPush()), null);
});

Deno.test("findSeedMergePush: the force push off the merge can arrive before the merge", async () => {
  const { job, deliver, leftMerge } = seedRepo();
  assertEquals(await deliver(mToA(2)), null);
  assertEquals([job.pr_merge_sha, leftMerge()], [null, after(2)]);
  assertEquals(await deliver(aToM(0)), 12);
  assertEquals(await deliver(aToM(4)), null);
});

Deno.test("findSeedMergePush tells the merge from a push back in every order of deliveries", async () => {
  const pushes = { M: aToM(0), D: mToA(2), R: aToM(4) };
  const expected = { M: 12, D: null, R: null };
  for (const order of ["MDR", "MRD", "DMR", "DRM", "RMD", "RDM"]) {
    const { job, deliver, leftMerge } = seedRepo();
    for (const name of [...order] as (keyof typeof pushes)[]) {
      assertEquals(await deliver(pushes[name]), expected[name], `${name} of ${order}`);
    }
    assertEquals([job.pr_merge_pushed_at, leftMerge()], [after(0), after(2)], order);
    assertEquals(await deliver(pushes.M), 12, `M again after ${order}`);
    assertEquals(await deliver(pushes.R), null, `R again after ${order}`);
  }
});

Deno.test("findSeedMergePush: the push back to the merge can arrive before the force push off it", async () => {
  const { job, deliver, leftMerge } = seedRepo();
  assertEquals(await deliver(aToM(0)), 12);
  assertEquals(job.pr_merge_pushed_at, after(0));
  assertEquals(await deliver(aToM(4)), null);
  assertEquals([job.pr_merge_pushed_at, leftMerge()], [after(0), null]);
  assertEquals(await deliver(aToM(0)), 12, "the merge again, after the push back");
  assertEquals(await deliver(mToA(2)), null);
  assertEquals(leftMerge(), after(2));
  assertEquals(await deliver(aToM(0)), 12, "the merge again, after the force push");
  assertEquals(await deliver(aToM(4)), null, "the push back again");
});

Deno.test("findSeedMergePush sees a force push that is recorded while it waits for GitHub", async () => {
  // In the merge's second, only the force push tells the push back from the merge.
  const sameSecond = seedRepo();
  assertEquals(await sameSecond.deliver(aToM(0)), 12);
  assertEquals(await sameSecond.deliver(aToM(0), () => sameSecond.deliver(mToA(0))), null);
  assertEquals(sameSecond.leftMerge(), after(0));

  // The same while the merge's own push hasn't arrived.
  const mergeLate = seedRepo();
  assertEquals(await mergeLate.deliver(aToM(4), () => mergeLate.deliver(mToA(2))), null);
  assertEquals([mergeLate.job.pr_merge_pushed_at, mergeLate.leftMerge()], [null, after(2)]);
  assertEquals(await mergeLate.deliver(aToM(0)), 12);
});

Deno.test("findSeedMergePush sees a merge that is recorded while it waits for GitHub", async () => {
  const { job, deliver, leftMerge } = seedRepo();
  let merge: number | null = null;
  // Neither is later than the pull request's merged_at, so only the recorded time tells them apart.
  const back = await deliver(aToM(0), async () => {
    merge = await deliver(aToM(-1));
  });
  assertEquals([merge, back], [12, null]);
  assertEquals([job.pr_merge_pushed_at, leftMerge()], [after(-1), null]);
});

Deno.test("recordSeedMergePush: of a merge and a push back that were both found, only the merge is one", async () => {
  const { client } = seedRepo();
  const scope = new Sentry.Scope();
  const find = (push: RepoPush) => findSeedMergePush(client, push, 1, () => Promise.resolve([mergedPull()]), scope);
  // Neither is later than the pull request's merged_at.
  const [merge, back] = [aToM(-1), aToM(0)];
  const [foundMerge, foundBack] = [await find(merge), await find(back)];
  assertEquals([foundMerge?.jobId, foundBack?.jobId], [12, 12], "both are found before either is recorded");
  assertEquals(await recordSeedMergePush(client, merge, foundMerge!, scope), true, "the merge");
  assertEquals(await recordSeedMergePush(client, back, foundBack!, scope), false, "the push back");
  assertEquals(await recordSeedMergePush(client, merge, foundMerge!, scope), true, "the merge again");
});

Deno.test("recordSeedMergePush: a push back from after the merge can't take the merge's place", async () => {
  const { job, client } = seedRepo();
  const scope = new Sentry.Scope();
  const find = (push: RepoPush) => findSeedMergePush(client, push, 1, () => Promise.resolve([mergedPull()]), scope);
  const [merge, back] = [aToM(0), aToM(4)];
  const foundMerge = await find(merge);
  assertEquals([foundMerge?.jobId, await find(back)], [12, null]);
  // Also when it is recorded first, as if it had been found.
  assertEquals(await recordSeedMergePush(client, back, foundMerge!, scope), false, "the push back");
  assertEquals([job.pr_merge_sha, job.pr_merge_pushed_at], [null, null], "the push back saves nothing");
  assertEquals(await recordSeedMergePush(client, merge, foundMerge!, scope), true, "the merge");
  assertEquals(job.pr_merge_pushed_at, after(0));
});

Deno.test("recordSeedMergePush sees a force push that is recorded after the push back was found", async () => {
  // In the merge's second, only the force push tells the push back from the merge.
  const sameSecond = seedRepo();
  assertEquals(await sameSecond.deliver(aToM(0), undefined, () => sameSecond.deliver(mToA(0))), null);
  assertEquals([sameSecond.job.pr_merge_pushed_at, sameSecond.leftMerge()], [null, after(0)]);

  // So it is for a push back without a time.
  const noTime = seedRepo();
  assertEquals(await noTime.deliver(defaultPush(), undefined, () => noTime.deliver(mToA(2))), null);
  assertEquals([noTime.job.pr_merge_pushed_at, noTime.leftMerge()], [null, after(2)]);
  assertEquals(await noTime.deliver(aToM(0)), 12, "the merge, after both");
  assertEquals(noTime.job.pr_merge_pushed_at, after(0));
});

Deno.test("recordSeedMergePush saves the time of a merge whose first delivery had none", async () => {
  const { job, deliver } = seedRepo();
  assertEquals(await deliver(defaultPush()), 12);
  assertEquals([job.pr_merge_sha, job.pr_merge_pushed_at], [SHA, null]);
  assertEquals(await deliver(aToM(-1)), 12);
  assertEquals(job.pr_merge_pushed_at, after(-1));
});

Deno.test("findSeedMergePush: a force push off another commit says nothing about the merge", async () => {
  for (const seconds of [-10, -1, 0, 5]) {
    const label = `${seconds}s`;
    // Before the merge arrives, and between two deliveries of it.
    const first = seedRepo();
    assertEquals(await first.deliver(unrelated(seconds)), null, label);
    assertEquals(first.job.pr_merge_left_by_sha, { [TREE]: after(seconds) }, label);
    assertEquals(await first.deliver(aToM(0)), 12, label);

    const between = seedRepo();
    assertEquals(await between.deliver(aToM(0)), 12, label);
    assertEquals(await between.deliver(unrelated(seconds)), null, label);
    assertEquals(await between.deliver(aToM(0)), 12, label);
    assertEquals(await between.deliver(defaultPush()), 12, `${label}, a delivery without a time`);
    // The one that does leave the merge counts next to it.
    await between.deliver(mToA(3));
    assertEquals(between.job.pr_merge_left_by_sha, { [TREE]: after(seconds), [SHA]: after(3) }, label);
    assertEquals(await between.deliver(defaultPush()), null, `${label}, a push back without a time`);
  }
});

Deno.test("findSeedMergePush: the branch can leave the merge and come back before merged_at", async () => {
  const pushes = { M: aToM(-2), D: mToA(-1), R: aToM(0) };
  const expected = { M: 12, D: null, R: null };
  for (const order of ["MDR", "MRD", "DMR", "DRM"]) {
    const { job, deliver, leftMerge } = seedRepo();
    for (const name of [...order] as (keyof typeof pushes)[]) {
      assertEquals(await deliver(pushes[name]), expected[name], `${name} of ${order}`);
    }
    assertEquals([job.pr_merge_pushed_at, leftMerge()], [after(-2), after(-1)], order);
    assertEquals(await deliver(pushes.M), 12, `M again after ${order}`);
    assertEquals(await deliver(pushes.R), null, `R again after ${order}`);
  }
});

Deno.test("findSeedMergePush: a second force push off the merge doesn't make a push back the merge", async () => {
  const pushes = { M: aToM(-2), D1: mToA(-1), R: aToM(0), D2: mToA(30) };
  const expected = { M: 12, D1: null, R: null, D2: null };
  for (const order of [
    ["D1", "D2", "R", "M"],
    ["D1", "R", "D2", "R", "M"],
    ["D2", "D1", "R", "M"]
  ] as (keyof typeof pushes)[][]) {
    const { job, deliver, leftMerge } = seedRepo();
    const label = order.join(", ");
    for (const [i, name] of order.entries()) {
      assertEquals(await deliver(pushes[name]), expected[name], `${name}, delivery ${i + 1} of ${label}`);
    }
    assertEquals([job.pr_merge_pushed_at, leftMerge()], [after(-2), after(-1)], label);
    assertEquals(await deliver(pushes.R), null, `R again after ${label}`);
    assertEquals(await deliver(pushes.M), 12, `M again after ${label}`);
  }
});

Deno.test("findSeedMergePush: a failed job with a pull request tells a push back from the merge", async () => {
  const { job, deliver, leftMerge } = seedRepo({ status: "failed", pr_number: 5 });
  assertEquals(await deliver(mToA(-1)), null, "the force push");
  assertEquals(leftMerge(), after(-1));
  assertEquals(await deliver(aToM(0)), null, "the push back");
  assertEquals(await deliver(aToM(-2)), 12, "the merge");
  assertEquals(job.pr_merge_pushed_at, after(-2));
});

Deno.test("findSeedMergePush: a push back without a time, after the branch left before merged_at", async () => {
  for (const mergeFirst of [true, false]) {
    const { job, deliver } = seedRepo();
    if (mergeFirst) assertEquals(await deliver(aToM(-2)), 12);
    await deliver(mToA(-1));
    assertEquals(await deliver(defaultPush()), null, `merge first: ${mergeFirst}`);
    assertEquals(await deliver(aToM(-2)), 12, `merge first: ${mergeFirst}`);
    assertEquals(job.pr_merge_pushed_at, after(-2));
  }
  // The force push is recorded while GitHub is asked, or after the push back was found.
  for (const step of ["meanwhile", "beforeRecord"]) {
    const { job, deliver, leftMerge } = seedRepo();
    const leave = () => deliver(mToA(-1));
    const back = step === "meanwhile" ? deliver(defaultPush(), leave) : deliver(defaultPush(), undefined, leave);
    assertEquals(await back, null, step);
    assertEquals([job.pr_merge_sha, job.pr_merge_pushed_at, leftMerge()], [null, null, after(-1)], step);
    assertEquals(await deliver(aToM(-2)), 12, step);
  }
});

Deno.test("recordSeedMergePush: a push back can't claim the merge once the branch left before merged_at", async () => {
  const { job, client, deliver } = seedRepo();
  const scope = new Sentry.Scope();
  const find = (push: RepoPush) => findSeedMergePush(client, push, 1, () => Promise.resolve([mergedPull()]), scope);
  const [merge, back] = [aToM(-2), aToM(0)];
  // Both are found before the force push is recorded.
  const [foundMerge, foundBack] = [await find(merge), await find(back)];
  assertEquals([foundMerge?.jobId, foundBack?.jobId], [12, 12]);
  await deliver(mToA(-1));
  assertEquals(await recordSeedMergePush(client, back, foundBack!, scope), false, "the push back");
  assertEquals([job.pr_merge_sha, job.pr_merge_pushed_at], [null, null], "the push back saves nothing");
  assertEquals(await recordSeedMergePush(client, merge, foundMerge!, scope), true, "the merge");
  assertEquals(job.pr_merge_pushed_at, after(-2));
});

Deno.test("recordSeedMergePush sees a force push that is recorded between its first read and its claim", async () => {
  const { job, client, deliver } = seedRepo();
  const scope = new Sentry.Scope();
  const found = await findSeedMergePush(client, aToM(0), 1, () => Promise.resolve([mergedPull()]), scope);
  const rpcClient = client as unknown as { rpc: (name: string, args: Record<string, unknown>) => Promise<unknown> };
  const rpc = rpcClient.rpc;
  rpcClient.rpc = async (name, args) => {
    rpcClient.rpc = rpc;
    await deliver(mToA(-1));
    return await rpc(name, args);
  };
  assertEquals(await recordSeedMergePush(client, aToM(0), found!, scope), false);
  assertEquals([job.pr_merge_sha, job.pr_merge_pushed_at], [null, null]);
  assertEquals(await deliver(aToM(-2)), 12);
});

Deno.test("recordSeedMergePush keeps the commit it has", async () => {
  const { job, deliver } = seedRepo({ pr_merge_sha: TREE });
  assertEquals(await deliver(aToM(0)), 12);
  assertEquals(job.pr_merge_sha, TREE);
});

Deno.test("recordSeedMergeBranchLeft keeps the earliest time", async () => {
  const { deliver, leftMerge } = seedRepo({ pr_merge_sha: SHA });
  for (const seconds of [5, 9, 2]) await deliver(mToA(seconds));
  assertEquals(leftMerge(), after(2));
});

Deno.test("recordSeedMergeBranchLeft saves only pushes that can have left the merge", async () => {
  const ordinary = (before: string) => defaultPush({ before, after: TREE, ...pushedAfter(30) });
  const forced = { ...ordinary(PARENT_SHA), forced: true };
  for (const [label, push, job, saved] of [
    ["from the recorded merge", ordinary(SHA), { pr_merge_sha: SHA }, true],
    ["from the job's result", ordinary(SHA), { result_sha: SHA }, true],
    ["from another commit", ordinary(PARENT_SHA), { pr_merge_sha: SHA, result_sha: SHA }, false],
    ["a force push", forced, {}, true],
    ["a force push before the pull request is recorded", forced, { pr_number: null, status: "running" }, true],
    ["a force push while the job has failed, with a pull request", forced, { status: "failed" }, true],
    ["a force push while the job has failed, without one", forced, { status: "failed", pr_number: null }, false],
    ["a force push without a plan", forced, { planned_result_sha: null }, false],
    ["another repository's job", forced, { target_repository_id: 2 }, false],
    ["an import branch's job", forced, { mode: "import_branch" }, false],
    ["nothing moved", { ...forced, before: TREE }, {}, false],
    ["a Forgejo push", { ...forced, provider: "forgejo" }, {}, false]
  ] as [string, RepoPush, Record<string, unknown>, boolean][]) {
    const row: Record<string, unknown> = seedJob({
      pr_number: 5,
      pr_merge_sha: null,
      pr_merge_left_by_sha: {},
      ...job
    });
    const client = seedClient(row);
    await recordSeedMergeBranchLeft(client, push, 1, new Sentry.Scope());
    assertEquals(row.pr_merge_left_by_sha, saved ? { [push.before!]: after(30) } : {}, label);
  }
});
