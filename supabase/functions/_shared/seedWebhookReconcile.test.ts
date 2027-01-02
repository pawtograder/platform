/** Run from supabase/functions:  deno test --no-check --allow-all _shared/seedWebhookReconcile.test.ts */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { checkFirstParentAncestor } from "./firstParentLineage.ts";
import type { SeedPullRequestState } from "./seedWebhookReconcile.ts";
import type { Database } from "./SupabaseTypes.d.ts";

Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const {
  commitPullRequest,
  reconcileSeedPullRequest,
  reconcileSeedPullRequestReopened,
  reportSeedRunFailure,
  seedPullRequestState,
  sweepSeedPullRequests
} = await import("./seedWebhookReconcile.ts");
const { ExpectedRetryError } = await import("./ExpectedRetryError.ts");

const TREE = "7".repeat(40);
const MERGE = "9".repeat(40);
const LATER = "e".repeat(40);
const TARGET = { repositoryId: 2, repository: "cs101/hw1-new" };
type Row = Record<string, unknown>;

const pull = (overrides: Partial<SeedPullRequestState> = {}): SeedPullRequestState => ({
  number: 5,
  state: "closed",
  merged: true,
  mergeCommitSha: MERGE,
  headRef: "import/split-job-12",
  headRepoFullName: "CS101/hw1-new",
  base: "main",
  ...overrides
});

interface Setup {
  answer?: Row;
  rpcError?: unknown;
  /** Whether each attempt gets the lease. Afterwards, all do. */
  lease?: boolean[];
  tree?: () => Promise<string>;
  /** The pull request as GitHub has it now. By default, closed without merging. */
  current?: () => Promise<SeedPullRequestState>;
  /** The default branch now. */
  live?: { branch: string; sha: string } | null;
  /** The commits that the default branch went through, oldest first. */
  lineage?: string[];
  /** GitHub's answer to every comparison, in place of `lineage`. */
  comparison?: unknown;
  syncedRepoSha?: string;
  jobs?: Row[];
  listed?: Row[];
}

function setup(opts: Setup = {}) {
  const events: string[] = [];
  const calls: { name: string; args: Row }[] = [];
  const jobs = opts.jobs ?? [
    {
      id: 12,
      target_repository_id: 2,
      planned_tree_sha: TREE,
      target_default_branch: "main",
      status: "pr_opened",
      updated_at: "t0"
    }
  ];
  const repositories = [{ id: 2, synced_repo_sha: opts.syncedRepoSha ?? null }];
  const client = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let values: Row | null = null;
      const rows: Row[] = table === "repositories" ? repositories : jobs;
      const matched = () => rows.filter((row) => filters.every((fn) => fn(row)));
      const chain = {
        select: () => chain,
        eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), chain),
        in: (column: string, list: unknown[]) => (filters.push((row) => list.includes(row[column])), chain),
        update: (v: Row) => ((values = v), chain),
        maybeSingle: () => Promise.resolve({ data: matched()[0] ?? null, error: null }),
        then: (resolve: (r: unknown) => unknown) => {
          const rows = matched();
          rows.forEach((row) => Object.assign(row, values));
          return Promise.resolve({ data: rows, error: null }).then(resolve);
        }
      };
      return chain;
    },
    rpc(name: string, args: Row) {
      events.push(name);
      calls.push({ name, args });
      if (name === "reconcile_seed_pull_request_closed" && opts.rpcError) {
        return Promise.resolve({ data: null, error: opts.rpcError });
      }
      const data =
        name === "list_open_seed_pull_requests_for_reconciliation"
          ? (opts.listed ?? [])
          : name === "reconcile_seed_pull_request_closed"
            ? (opts.answer ?? { ok: true, status: "completed" })
            : name === "reopen_seed_pull_request"
              ? (opts.answer ?? { ok: true, status: "pr_opened" })
              : null;
      return Promise.resolve({ data, error: null });
    }
  } as unknown as SupabaseClient<Database>;
  const attempts = [...(opts.lease ?? [])];
  const lineage = opts.lineage ?? [MERGE];
  const deps = {
    getPullRequest: (repository: string, number: number) => {
      events.push(`pull ${repository} ${number}`);
      return opts.current?.() ?? Promise.resolve(pull({ number, merged: false, mergeCommitSha: null }));
    },
    getDefaultBranchHead: (repository: string) => {
      events.push(`head ${repository}`);
      return Promise.resolve(opts.live === null ? undefined : (opts.live ?? { branch: "main", sha: lineage.at(-1)! }));
    },
    checkFirstParentAncestor: (repository: string, base: string, head: string) =>
      opts.comparison
        ? checkFirstParentAncestor(
            { request: () => Promise.resolve({ data: opts.comparison }) },
            repository,
            base,
            head
          )
        : Promise.resolve(
            lineage.includes(base) && lineage.indexOf(base) <= lineage.indexOf(head)
              ? ("ancestor" as const)
              : ("not_ancestor" as const)
          ),
    getCommitTreeSha: (repository: string, sha: string) => {
      events.push(`tree ${repository} ${sha}`);
      return opts.tree?.() ?? Promise.resolve(TREE);
    },
    holdLease: ((_client: unknown, repositoryId: number, operation: string) => {
      if (attempts.shift() === false) return Promise.resolve(null);
      events.push(`lease ${repositoryId} ${operation}`);
      return Promise.resolve({ ownerToken: "token", release: () => Promise.resolve(void events.push("release")) });
    }) as never,
    leaseWaitMs: 0
  };
  const reconciled = () => calls.filter((c) => c.name === "reconcile_seed_pull_request_closed").map((c) => c.args);
  const reopened = () => calls.filter((c) => c.name === "reopen_seed_pull_request").map((c) => c.args);
  return { client, deps, events, reconciled, reopened, jobs };
}

Deno.test("commitPullRequest keeps the number, which tells a seed's pull request from a later one", () => {
  const listed = {
    number: 9,
    state: "closed",
    merged_at: "2026-12-01T00:00:00Z",
    merge_commit_sha: MERGE,
    head: { ref: "import/split-job-12", repo: { full_name: "cs101/hw1-new" } }
  };
  assertEquals(commitPullRequest(listed as Parameters<typeof commitPullRequest>[0]), {
    number: 9,
    mergedAt: "2026-12-01T00:00:00Z",
    mergeCommitSha: MERGE,
    headRef: "import/split-job-12",
    headRepoFullName: "cs101/hw1-new"
  });
});

Deno.test("seedPullRequestState reads the webhook's payload and the API's answer alike", () => {
  const pr = {
    number: 5,
    state: "closed",
    merge_commit_sha: MERGE,
    head: { ref: "import/split-job-12", repo: { full_name: "CS101/hw1-new" } },
    base: { ref: "main" }
  };
  assertEquals(seedPullRequestState({ ...pr, merged: true }), pull());
  assertEquals(seedPullRequestState({ ...pr, merged_at: "2026-12-01T00:00:00Z" }), pull());
  assertEquals(seedPullRequestState({ ...pr, merged: false }).merged, false);
  assertEquals(seedPullRequestState({ ...pr, head: { ...pr.head, repo: null } }).headRepoFullName, null);
});

Deno.test(
  "a merge with the planned tree completes the job, and the handout sync is queued after the release",
  async () => {
    const { client, deps, events, reconciled } = setup({
      answer: { ok: true, status: "completed", should_dispatch_grading: true, should_enqueue_handout_sync: true }
    });
    assertEquals(await reconcileSeedPullRequest(client, TARGET, pull(), deps), {
      outcome: "reconciled",
      status: "completed",
      alreadyReconciled: false
    });
    assertEquals(reconciled(), [
      {
        p_seed_job_id: 12,
        p_repository_id: 2,
        p_pr_number: 5,
        p_merged: true,
        p_merge_commit_sha: MERGE,
        p_tree_matches: true,
        p_error: null,
        p_lease_owner_token: "token",
        p_base_branch: "main",
        p_keep_repository_metadata: false,
        p_closed_without_merge: false
      }
    ]);
    assertEquals(events, [
      "lease 2 seed_repo_from_source",
      "head cs101/hw1-new",
      `tree cs101/hw1-new ${MERGE}`,
      "reconcile_seed_pull_request_closed",
      "release",
      "enqueue_post_seed_handout_sync"
    ]);
  }
);

Deno.test("a merge with other files is reported as changed, and queues no handout sync", async () => {
  const { client, deps, events, reconciled } = setup({
    tree: () => Promise.resolve("0".repeat(40)),
    answer: { ok: true, status: "pr_merged_modified" }
  });
  await reconcileSeedPullRequest(client, TARGET, pull(), deps);
  assertEquals([reconciled()[0].p_merged, reconciled()[0].p_tree_matches], [true, false]);
  assertEquals(events.includes("enqueue_post_seed_handout_sync"), false);
});

for (const [label, pr, error] of [
  ["closed without merging", pull({ merged: false, mergeCommitSha: "c".repeat(40) }), "Seed PR closed without merging"],
  ["merged into another branch", pull({ base: "dev" }), "Seed PR was merged into dev, not into the default branch main"]
] as const) {
  Deno.test(`${label}: the seed didn't land`, async () => {
    const { client, deps, events, reconciled } = setup({ answer: { ok: true, status: "failed" } });
    await reconcileSeedPullRequest(client, TARGET, pr, deps);
    const [args] = reconciled();
    assertEquals([args.p_merged, args.p_merge_commit_sha, args.p_error], [false, null, error]);
    assertEquals([events[0], events.at(-1)], ["lease 2 seed_repo_from_source", "release"]);
  });
}

Deno.test("a late closure of a pull request that was reopened since leaves the job open", async () => {
  const { client, deps, events, reconciled } = setup({
    current: () => Promise.resolve(pull({ state: "open", merged: false, mergeCommitSha: null }))
  });
  const closure = pull({ merged: false, mergeCommitSha: null });
  assertEquals(await reconcileSeedPullRequest(client, TARGET, closure, deps), {
    outcome: "ignored",
    reason: "reopened"
  });
  assertEquals(reconciled(), []);
  // Read under the lease, so that the worker can't record the pull request in between.
  assertEquals(events, ["lease 2 seed_repo_from_source", "pull cs101/hw1-new 5", "release"]);
});

Deno.test("a late closure of a pull request that was reopened and merged since is recorded as the merge", async () => {
  const { client, deps, reconciled } = setup({ current: () => Promise.resolve(pull()) });
  // The branch it was for when it was closed isn't the one it was merged into.
  const closure = pull({ merged: false, mergeCommitSha: "c".repeat(40), base: "dev" });
  assertEquals((await reconcileSeedPullRequest(client, TARGET, closure, deps)).outcome, "reconciled");
  assertEquals(
    reconciled().map((a) => [a.p_merged, a.p_merge_commit_sha, a.p_tree_matches, a.p_error, a.p_base_branch]),
    [[true, MERGE, true, null, "main"]]
  );
});

Deno.test("a closure whose pull request can't be read is tried again, and the lease is released", async () => {
  const { client, deps, events, reconciled } = setup({ current: () => Promise.reject(new Error("Bad Gateway")) });
  await assertRejects(
    () => reconcileSeedPullRequest(client, TARGET, pull({ merged: false }), deps),
    Error,
    "Bad Gateway"
  );
  assertEquals([reconciled(), events.at(-1)], [[], "release"]);
});

Deno.test("a retargeted pull request is rejected although the default branch changed to its base", async () => {
  const { client, deps, reconciled } = setup({ live: { branch: "dev", sha: MERGE } });
  await reconcileSeedPullRequest(client, TARGET, pull({ base: "dev" }), deps);
  assertEquals(
    [reconciled()[0].p_merged, reconciled()[0].p_error, reconciled()[0].p_base_branch],
    [false, "Seed PR was merged into dev, not into the default branch main", "dev"]
  );
  // Merged where it was planned, but that is not the default branch any more.
  const moved = setup({ live: { branch: "dev", sha: MERGE } });
  await reconcileSeedPullRequest(moved.client, TARGET, pull(), moved.deps);
  assertEquals(moved.reconciled()[0].p_merged, false);
});

Deno.test("a branch that was reset before a late webhook doesn't hold the seed", async () => {
  const { client, deps, events, reconciled } = setup({ lineage: [LATER] });
  await reconcileSeedPullRequest(client, TARGET, pull(), deps);
  const [args] = reconciled();
  assertEquals(
    [args.p_merged, args.p_merge_commit_sha, args.p_error],
    [false, null, `The merge ${MERGE} of the seed PR is not on main any more`]
  );
  assertEquals(events.includes(`tree cs101/hw1-new ${MERGE}`), false, "GitHub still serves the merge commit");
});

/** 251 commits since the merge, of which GitHub lists 250. The first parent of LATER, the head, is `parent`. */
const truncated = (parent: string) => ({
  status: "ahead",
  total_commits: 251,
  commits: [
    ...[...Array(249).keys()].map((n) => ({ sha: (n + 1).toString(16).padStart(40, "0"), parents: [{ sha: MERGE }] })),
    { sha: LATER, parents: [{ sha: parent }] }
  ]
});

Deno.test("251 commits since the merge: it counts when the listed ones lead to it", async () => {
  const { client, deps, reconciled } = setup({
    live: { branch: "main", sha: LATER },
    comparison: truncated(MERGE)
  });
  assertEquals((await reconcileSeedPullRequest(client, TARGET, pull(), deps)).outcome, "reconciled");
  assertEquals([reconciled()[0].p_merged, reconciled()[0].p_merge_commit_sha], [true, MERGE]);
});

Deno.test("251 commits since the merge: when they don't, the job stays open for another try", async () => {
  const { client, deps, events, reconciled } = setup({
    live: { branch: "main", sha: LATER },
    comparison: truncated("c".repeat(40))
  });
  await assertRejects(() => reconcileSeedPullRequest(client, TARGET, pull(), deps), ExpectedRetryError);
  assertEquals([reconciled(), events.at(-1)], [[], "release"]);
});

Deno.test("a student's commit on top of the merge doesn't stop the seed", async () => {
  const { client, deps, reconciled } = setup({ lineage: [MERGE, LATER] });
  assertEquals((await reconcileSeedPullRequest(client, TARGET, pull(), deps)).outcome, "reconciled");
  const [args] = reconciled();
  assertEquals([args.p_merged, args.p_merge_commit_sha, args.p_tree_matches], [true, MERGE, true]);
  assertEquals(args.p_keep_repository_metadata, false);
});

Deno.test("a handout that was synced after the merge is kept", async () => {
  for (const [syncedRepoSha, keep] of [
    [LATER, true],
    [MERGE, false],
    ["a".repeat(40), false]
  ] as const) {
    const { client, deps, reconciled } = setup({ lineage: ["a".repeat(40), MERGE, LATER], syncedRepoSha });
    await reconcileSeedPullRequest(client, TARGET, pull(), deps);
    assertEquals(reconciled()[0].p_keep_repository_metadata, keep, syncedRepoSha);
  }
});

Deno.test("an unreadable default branch is tried again later", async () => {
  const { client, deps, events, reconciled } = setup({ live: null });
  await assertRejects(() => reconcileSeedPullRequest(client, TARGET, pull(), deps), ExpectedRetryError);
  assertEquals([reconciled(), events.at(-1)], [[], "release"]);
});

for (const [reason, pr, jobs] of [
  ["not_a_seed_branch", pull({ headRef: "my-work" }), undefined],
  ["still_open", pull({ state: "open", merged: false }), undefined],
  ["from_another_repository", pull({ headRepoFullName: "eve/hw1-new" }), undefined],
  ["from_another_repository", pull({ headRepoFullName: null }), undefined],
  ["job_not_found", pull(), [{ id: 12, target_repository_id: 3, planned_tree_sha: TREE }]]
] as const) {
  Deno.test(`ignored without a lease or a write: ${reason}, ${pr.headRepoFullName}`, async () => {
    const { client, deps, events } = setup({ jobs: jobs as unknown as Row[] });
    assertEquals(await reconcileSeedPullRequest(client, TARGET, pr, deps), { outcome: "ignored", reason });
    assertEquals(events, []);
  });
}

Deno.test("a busy repository is waited for, then left for a retry", async () => {
  const soon = setup({ lease: [false, false] });
  assertEquals((await reconcileSeedPullRequest(soon.client, TARGET, pull(), soon.deps)).outcome, "reconciled");
  const busy = setup({ lease: [false, false, false, false] });
  await assertRejects(() => reconcileSeedPullRequest(busy.client, TARGET, pull(), busy.deps), ExpectedRetryError);
  assertEquals(busy.reconciled(), []);
});

Deno.test("what can't be decided throws, and the lease is released", async () => {
  const lost = setup({ answer: { ok: false, reason: "lease_not_held" } });
  await assertRejects(() => reconcileSeedPullRequest(lost.client, TARGET, pull(), lost.deps), ExpectedRetryError);
  const down = setup({ rpcError: new Error("deadlock") });
  await assertRejects(() => reconcileSeedPullRequest(down.client, TARGET, pull(), down.deps), Error, "deadlock");
  for (const { events } of [lost, down]) assertEquals(events.at(-1), "release");
  const github = setup({ tree: () => Promise.reject(new Error("Bad Gateway")) });
  await assertRejects(() => reconcileSeedPullRequest(github.client, TARGET, pull(), github.deps), Error, "Gateway");
  assertEquals(github.reconciled(), []);
  const unnamed = setup();
  const pr = pull({ mergeCommitSha: null });
  await assertRejects(() => reconcileSeedPullRequest(unnamed.client, TARGET, pr, unnamed.deps), ExpectedRetryError);
});

Deno.test("a repeated delivery asks again for a handout sync that is still wanted", async () => {
  const answer = { ok: true, status: "completed", already_reconciled: true, should_enqueue_handout_sync: true };
  const { client, deps, events } = setup({ answer });
  const result = await reconcileSeedPullRequest(client, TARGET, pull(), deps);
  assertEquals(result, { outcome: "reconciled", status: "completed", alreadyReconciled: true });
  assertEquals(events.at(-1), "enqueue_post_seed_handout_sync");
});

// ---------------------------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------------------------

const openJob = (id: number) => ({
  id,
  target_repository_id: 2,
  planned_tree_sha: TREE,
  status: "pr_opened",
  updated_at: `t${id}`
});
const listing = (id: number) => ({
  seed_job_id: id,
  target_repository_id: 2,
  repository: "cs101/hw1-new",
  pr_number: id + 100,
  updated_at: `t${id}`
});

Deno.test(
  "sweep: closed pull requests are recorded, open ones wait, and each moves to the end of the list",
  async () => {
    const { client, deps, jobs, reconciled } = setup({ jobs: [1, 2, 3].map(openJob), listed: [1, 2, 3].map(listing) });
    const errors: unknown[] = [];
    const counts = await sweepSeedPullRequests(client, {
      ...deps,
      getPullRequest: (repository, number) => {
        assertEquals(repository, "cs101/hw1-new");
        if (number === 101) return Promise.reject(new Error("Not Found"));
        const headRef = `import/split-job-${number - 100}`;
        return Promise.resolve(pull({ number, headRef, ...(number === 102 ? { state: "open", merged: false } : {}) }));
      },
      onError: (e) => errors.push(e)
    });
    assertEquals(counts, { checked: 3, reconciled: 1, failed: 1 });
    assertEquals(
      reconciled().map((args) => args.p_seed_job_id),
      [3]
    );
    assertEquals(errors.length, 1);
    for (const job of jobs) assertEquals(Number.isNaN(Date.parse(job.updated_at as string)), false, `job ${job.id}`);
  }
);

Deno.test("sweep: a pull request that another worker took, or whose job ended, is left alone", async () => {
  const jobs = [
    { ...openJob(1), updated_at: "later" },
    { ...openJob(2), status: "completed" }
  ];
  const { client, deps } = setup({ jobs, listed: [1, 2].map(listing) });
  const getPullRequest = () => Promise.reject(new Error("asked GitHub"));
  assertEquals(await sweepSeedPullRequests(client, { ...deps, getPullRequest }), {
    checked: 0,
    reconciled: 0,
    failed: 0
  });
});

Deno.test("sweep: asks nothing of a paused organization, and a busy repository is no error", async () => {
  const paused = setup({ jobs: [openJob(1)], listed: [listing(1)] });
  const orgs: string[] = [];
  const getPullRequest = (_repository: string, number: number) =>
    Promise.resolve(pull({ number, headRef: "import/split-job-1" }));
  const isPaused = (org: string) => Promise.resolve(orgs.push(org) > 0);
  assertEquals((await sweepSeedPullRequests(paused.client, { ...paused.deps, getPullRequest, isPaused })).checked, 0);
  assertEquals(orgs, ["cs101"]);
  const busy = setup({ jobs: [openJob(1)], listed: [listing(1)], lease: Array(4).fill(false) });
  const errors: unknown[] = [];
  const onError = (e: unknown) => errors.push(e);
  assertEquals((await sweepSeedPullRequests(busy.client, { ...busy.deps, getPullRequest, onError })).failed, 1);
  assertEquals(errors, []);
});

Deno.test("sweep: stops between pull requests when the worker is stopping", async () => {
  const { client, deps } = setup({ jobs: [1, 2].map(openJob), listed: [1, 2].map(listing) });
  const stop = new AbortController();
  const counts = await sweepSeedPullRequests(client, {
    ...deps,
    signal: stop.signal,
    getPullRequest: (_repository, number) => {
      stop.abort();
      return Promise.resolve(pull({ number, state: "open" }));
    }
  });
  assertEquals(counts.checked, 1);
});

Deno.test(
  "sweep: High #6 claims an unmerged-closed (failed) seed PR and reconciles it when reopened and merged",
  async () => {
    const reopenedJob = { ...openJob(4), status: "failed", pr_closed_without_merge: true };
    const stillClosedJob = { ...openJob(5), status: "failed", pr_closed_without_merge: true };
    const { client, deps, reconciled } = setup({
      jobs: [reopenedJob, stillClosedJob],
      listed: [
        { ...listing(4), status: "failed" },
        { ...listing(5), status: "failed" }
      ]
    });
    const counts = await sweepSeedPullRequests(client, {
      ...deps,
      getPullRequest: (_repository, number) => {
        const headRef = `import/split-job-${number - 100}`;
        // PR 104 was reopened and merged; PR 105 is still closed unmerged and should not re-call reconcile.
        return Promise.resolve(
          pull({
            number,
            headRef,
            state: "closed",
            merged: number === 104,
            mergeCommitSha: number === 104 ? MERGE : null
          })
        );
      }
    });
    assertEquals(counts, { checked: 2, reconciled: 1, failed: 0 });
    assertEquals(
      reconciled().map((args) => args.p_seed_job_id),
      [4]
    );
  }
);

// ---------------------------------------------------------------------------------------------
// github-repo-webhook
// ---------------------------------------------------------------------------------------------

const RUN = {
  head_branch: `pawtograder-seed/12/3/${MERGE}`,
  head_sha: MERGE,
  conclusion: "failure",
  path: ".github/workflows/grade.yml",
  event: "workflow_dispatch"
};
function failing(error: unknown = null) {
  const calls: { name: string; args: Row }[] = [];
  const rpc = (name: string, args: Row) => (calls.push({ name, args }), Promise.resolve({ data: true, error }));
  return { client: { rpc } as unknown as SupabaseClient<Database>, calls };
}

Deno.test("a failed grading run is reported to its seed, and an error reaches the webhook's retry", async () => {
  const known = { id: 2, lookupError: null };
  const { client, calls } = failing();
  await reportSeedRunFailure(client, known, RUN);
  assertEquals(
    calls.map((c) => c.name),
    ["seed_fail_workflow_run"]
  );
  assertEquals([calls[0].args.p_seed_job_id, calls[0].args.p_generation, calls[0].args.p_repository_id], [12, 3, 2]);

  await assertRejects(() => reportSeedRunFailure(failing(new Error("deadlock")).client, known, RUN), Error, "deadlock");
  const unread = { id: null, lookupError: new Error("timeout") };
  await assertRejects(() => reportSeedRunFailure(client, unread, RUN), Error, "timeout");

  // Any other run, or a repository that isn't Pawtograder's: nothing to say, and no reason for a retry.
  await reportSeedRunFailure(client, unread, { ...RUN, head_branch: "main" });
  await reportSeedRunFailure(client, known, { ...RUN, conclusion: "success" });
  await reportSeedRunFailure(client, { id: null, lookupError: null }, RUN);
  assertEquals(calls.length, 1);
});

// The webhook serves as soon as it is imported, so the order of its steps is read from its source.
const WEBHOOK = await Deno.readTextFile(new URL("../github-repo-webhook/index.ts", import.meta.url));
const section = (from: string, to: string) => {
  const start = WEBHOOK.indexOf(from);
  return WEBHOOK.slice(start, WEBHOOK.indexOf(to, start));
};

Deno.test("github-repo-webhook reports a seed's failed run whether or not the event can be logged", () => {
  const handler = section('eventHandler.on("workflow_run"', 'eventHandler.on("deployment_status"');
  const report = handler.indexOf("await reportSeedRunFailure(");
  assertEquals(report > 0 && report < handler.indexOf('.from("workflow_events").insert('), true);
  // After the catch that swallows everything else.
  assertEquals(
    handler.indexOf("if (seedReportError) throw seedReportError;") > handler.indexOf("Don't throw here to avoid"),
    true
  );
});

Deno.test("github-repo-webhook recognizes a seed's merge before it submits or dispatches anything", () => {
  const handler = section("async function handlePushToStudentRepo(", "async function handlePushToGraderSolution(");
  const classified = handler.indexOf("await findSeedMergePush(");
  assertEquals(classified > 0, true);
  for (const step of ["has_autograder === false", "createPushDirectSubmission(", '"#submit"', ".startGrading("]) {
    assertEquals(handler.indexOf(step) > classified, true, step);
  }
});

Deno.test("github-repo-webhook records a seed's merge so that a deadline regrade skips it", () => {
  const suppressed = section("if (isOriginalMerge) {", "return;");
  assertEquals(suppressed.match(/await recordCommitCheckRun\([^)]*\)/g), [
    "await recordCommitCheckRun(adminSupabase, studentRepo, push, commit, scope, SEED_MERGE_CREATED_BY)"
  ]);
});

Deno.test("github-repo-webhook decides whose commits a push has before it records any as a student's", () => {
  const handler = section("async function handlePushToStudentRepo(", "async function handlePushToGraderSolution(");
  const ordinary = handler.slice(handler.indexOf("await isDirectSeedPush("));
  assertEquals(ordinary.match(/await recordCommitCheckRun\([^)]*\)/g), [
    ...Array(3).fill("await recordCommitCheckRun(adminSupabase, studentRepo, push, commit, scope, createdBy)")
  ]);
  assertEquals(handler.match(/await recordCommitCheckRun\(/g)?.length, 4, "the fourth is the seed's merge");
});

Deno.test("github-repo-webhook records a seed's merge, and every other push that may have left one", () => {
  const handler = section("async function handlePushToStudentRepo(", "async function handlePushToGraderSolution(");
  const recorded = handler.indexOf(
    "const isOriginalMerge = seedMerge !== null && (await recordSeedMergePush(adminSupabase, push, seedMerge, scope));"
  );
  const merge = handler.indexOf("if (isOriginalMerge) {");
  const returned = handler.indexOf("return;", merge);
  const left = handler.indexOf("await recordSeedMergeBranchLeft(adminSupabase, push, studentRepo.id, scope);");
  const ordinary = handler.indexOf("await isDirectSeedPush(");
  const order = [recorded, merge, returned, left, ordinary];
  assertEquals(recorded > 0 && order.every((at, i) => i === 0 || at > order[i - 1]), true, String(order));
});

Deno.test("Medium #4: unmerged close vs branch reset/retarget pass distinct p_closed_without_merge", async () => {
  const unmerged = setup({ answer: { ok: true, status: "failed" } });
  await reconcileSeedPullRequest(unmerged.client, TARGET, pull({ merged: false, mergeCommitSha: null }), unmerged.deps);
  assertEquals(unmerged.reconciled()[0].p_merged, false);
  assertEquals(unmerged.reconciled()[0].p_closed_without_merge, true);

  const reset = setup({ lineage: [LATER], answer: { ok: true, status: "failed" } });
  await reconcileSeedPullRequest(reset.client, TARGET, pull(), reset.deps);
  assertEquals(reset.reconciled()[0].p_merged, false);
  assertEquals(reset.reconciled()[0].p_closed_without_merge, false);

  const retargeted = setup({ answer: { ok: true, status: "failed" } });
  await reconcileSeedPullRequest(retargeted.client, TARGET, pull({ base: "dev" }), retargeted.deps);
  assertEquals(retargeted.reconciled()[0].p_merged, false);
  assertEquals(retargeted.reconciled()[0].p_closed_without_merge, false);
});

Deno.test("Medium #5: reopen webhook restores unmerged-closed job to pr_opened", async () => {
  const { client, deps, events, reopened } = setup({
    jobs: [{ ...openJob(12), status: "failed", pr_closed_without_merge: true }],
    current: () => Promise.resolve(pull({ state: "open", merged: false, mergeCommitSha: null }))
  });
  const result = await reconcileSeedPullRequestReopened(
    client,
    TARGET,
    pull({ state: "open", merged: false, mergeCommitSha: null }),
    deps
  );
  assertEquals(result, { outcome: "reconciled", status: "pr_opened", alreadyReconciled: false });
  assertEquals(reopened(), [{ p_seed_job_id: 12, p_repository_id: 2, p_pr_number: 5 }]);
  assertEquals(events, [
    "lease 2 seed_repo_from_source",
    "pull cs101/hw1-new 5",
    "reopen_seed_pull_request",
    "release"
  ]);
});

Deno.test("Medium #5: sweep restores a failed job whose live PR is open back to pr_opened", async () => {
  const reopenedJob = { ...openJob(6), status: "failed", pr_closed_without_merge: true };
  const { client, deps, reopened, reconciled } = setup({
    jobs: [reopenedJob],
    listed: [listing(6)],
    current: () =>
      Promise.resolve(
        pull({ number: 106, headRef: "import/split-job-6", state: "open", merged: false, mergeCommitSha: null })
      )
  });
  const counts = await sweepSeedPullRequests(client, {
    ...deps,
    getPullRequest: (_repository, number) =>
      Promise.resolve(
        pull({ number, headRef: "import/split-job-6", state: "open", merged: false, mergeCommitSha: null })
      )
  });
  assertEquals(counts, { checked: 1, reconciled: 1, failed: 0 });
  assertEquals(reopened(), [{ p_seed_job_id: 6, p_repository_id: 2, p_pr_number: 106 }]);
  assertEquals(reconciled(), []);
});

Deno.test("Medium #5: github-repo-webhook handles reopened seed pull requests", () => {
  const handler = section("async function handleSeedPullRequest", 'eventHandler.on("pull_request"');
  assertEquals(handler.includes('"reopened"'), true, "expected reopened action handling");
  assertEquals(handler.includes("reconcileSeedPullRequestReopened"), true, "expected reopen helper call");
});
