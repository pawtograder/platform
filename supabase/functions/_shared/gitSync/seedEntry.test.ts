/**
 * `runSeedMessage` with the production provider and the real git engine, over file:// remotes. Postgres is a stubbed
 * PostgREST, and GitHub and Forgejo are stubbed below the checks this file is about: who can read the target before a
 * student's work is pushed to it.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-all _shared/gitSync/seedEntry.test.ts
 */
import { assert, assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@^1";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { Database } from "../SupabaseTypes.d.ts";
import type { SeedGradingOutcome } from "../gradingDispatch.ts";
import { type FixtureRepo, GitFixture, shouldSkipRealGit, text } from "./testFixtures.ts";

// GitHubWrapper builds a GitHub App at import time and needs a non-empty private key. A static import would hoist
// above this line.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const github = await import("../GitHubWrapper.ts");
const { runSeedMessage, seedLeaseGuard } = await import("./seedEntry.ts");
const { RepositoryLeaseLostError } = await import("../repositoryGitLease.ts");

const SKIP = await shouldSkipRealGit("seedEntry.test.ts");

type Provider = "github" | "forgejo";
type Reader = { login: string; permission: string; id: number };

const JOB_ID = 5;
const SOURCE_ID = 1;
const TARGET_ID = 2;
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const MSG = { msg_id: 77, read_ct: 2 };
const FORGEJO_ENV = {
  FORGEJO_URL: "https://git.example.edu",
  FORGEJO_INTERNAL_URL: "http://forgejo.test:3000",
  FORGEJO_WORKER_USERNAME: "pawtograder-git-worker",
  FORGEJO_WORKER_TOKEN: "token",
  FORGEJO_ADMIN_USERNAME: "site-admin"
};
const ALLOWED: Reader[] = [
  { login: "Alice", permission: "push", id: 11 },
  { login: "prof", permission: "admin", id: 12 }
];

interface Scenario {
  provider: Provider;
  /** The target's collaborators, as listed on the nth read (from 0). */
  readers?: (nth: number) => Reader[];
  /** Teams of the Forgejo repo besides the class's staff. */
  teams?: string[];
  /** Who Postgres says the target's students are, on the nth read (from 0). */
  recipients?: (nth: number) => string[];
  /** The account id of the class's staff team member "prof", as the provider lists it. */
  staffTeamId?: number;
  /** The account id Postgres has for the approved student. */
  recordedStudentId?: number | null;
  /** The account id that the provider's account lookup gives for the approved student's login. Unset, 11. */
  liveStudentId?: number;
  /** Changes the approved student's row in Postgres. Null: no row, as for a student who isn't confirmed in the org. */
  studentAccount?: { login?: string | null } | null;
  /** `permission_sync_exempt_users`, on the nth read from Postgres. Unset, the exemptions are ["course-bot"]. */
  exemptions?: (nth: number) => string[];
  /** The handout the target waits for when the job is loaded. */
  desiredHandoutSha?: string | null;
  sizeKib?: Record<string, number>;
  /** Repositories that the provider reports as archived. */
  archived?: string[];
  /** The source is still the handout, as the target is. */
  untouchedSource?: boolean;
  /** The target has no commit. */
  emptyTarget?: boolean;
  job?: Record<string, unknown>;
  /** The instructor approved the target's head as it is. */
  approveHead?: boolean;
  /** Changes the source's row in `repositories`. */
  sourceRow?: Record<string, unknown>;
  message?: Record<string, unknown>;
  pulls?: Record<string, unknown>[];
  signal?: AbortSignal;
  run?: NonNullable<Parameters<typeof runSeedMessage>[1]["testOnly"]>["run"];
  /** Stands in for `dispatchSeedJobGrading`. */
  grade?: () => Promise<unknown>;
  /** How many times putting the message back fails first. */
  requeueFailures?: number;
  /** HTTP status to fail `enqueue_post_seed_handout_sync` with. */
  enqueueHandoutSyncStatus?: number;
  /** Answers what records a dispatch's outcome. */
  record?: () => { status?: number; body: unknown };
  circuitOpen?: boolean;
  readCt?: number;
}

interface Run {
  outcome: string;
  source: FixtureRepo;
  target: FixtureRepo;
  base: string;
  S: string;
  /** The handout both repositories were made from. */
  h: string;
  job: Record<string, unknown>;
  /** Every update of the job: what it was limited to, and what it wrote. */
  updates: { where: URLSearchParams; body: Record<string, unknown> }[];
  statuses: unknown[];
  synced: string[][];
  removed: string[];
  requests: string[];
  named: (rpc: string) => Record<string, unknown>[];
  /** RPC names in order, with `grade` where the grading was started. */
  order: string[];
}

/** Every ref of the target, or a commit of the source among its objects, would show a push. */
async function assertNothingPushed(run: Run) {
  assertEquals(await run.target.ref("refs/heads/main"), run.base, "the default branch didn't move");
  const refs = text(await run.target.git(["for-each-ref", "--format=%(refname)"]));
  assertEquals(refs.trim(), "refs/heads/main", "no other ref was created");
  assertEquals(run.named("update_repository_metadata_with_lease"), []);
}

async function withEnv(values: Record<string, string>, fn: () => Promise<void>) {
  const before = Object.keys(values).map((name) => [name, Deno.env.get(name)] as const);
  for (const [name, value] of Object.entries(values)) Deno.env.set(name, value);
  try {
    await fn();
  } finally {
    for (const [name, value] of before) value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value);
  }
}

async function seedOnce(scenario: Scenario, check: (run: Run) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const env = { ...FORGEJO_ENV, SUPABASE_URL: "http://stub.invalid", SUPABASE_SERVICE_ROLE_KEY: "service-role" };
  await withEnv(env, () =>
    GitFixture.with(async (fx) => {
      const handout = await fx.createRepo("org/handout");
      const h = await handout.commitOn("main", { "main.py": "start\n" });
      const source = await fx.createRepo("org/hw1-team");
      const sourceBase = await source.commitOn("main", { "main.py": "start\n" });
      const S = scenario.untouchedSource
        ? sourceBase
        : await source.commitOn("main", { "main.py": "start\n", "answer.py": "42\n" }, { message: "work\n" });
      const target = await fx.createRepo("org/hw1-new");
      const base = scenario.emptyTarget
        ? ""
        : await target.commitOn("main", { "main.py": "start\n" }, { message: "Initial commit\n" });

      const job: Record<string, unknown> = {
        id: JOB_ID,
        class_id: 9,
        assignment_id: 3,
        transition_id: 4,
        git_provider: scenario.provider,
        mode: "seed_main",
        import_mode: "merge_base",
        created_at: "2026-12-01T10:20:30.987654+00:00",
        status: "pending",
        attempts: 0,
        source_repository_id: SOURCE_ID,
        target_repository_id: TARGET_ID,
        target_group_id: 8,
        target_profile_id: null,
        approved_recipient_profile_ids: [ALICE],
        source_sha: S,
        source_handout_sha: h,
        effective_handout_sha: null,
        expected_target_sha: scenario.approveHead ? base : null,
        target_branch: null,
        target_default_branch: null,
        planned_result_sha: null,
        planned_tree_sha: null,
        backup_branch: null,
        pr_number: null,
        pr_closed_numbers: [],
        trigger_submission: false,
        submission_dispatch_status: "not_requested",
        ...scenario.job
      };
      const repository = (id: number, name: string, baseSha: string) => ({
        id,
        repository: name,
        profile_id: null,
        assignment_group_id: 6 + id,
        provisioning_base_sha: baseSha,
        provisioning_handout_sha: h,
        verified_handout_sha: h,
        desired_handout_sha: scenario.desiredHandoutSha === undefined ? "d".repeat(40) : scenario.desiredHandoutSha,
        synced_repo_sha: baseSha
      });
      const calls: { rpc: string; body: Record<string, unknown> }[] = [];
      const statuses: unknown[] = [];
      const updates: Run["updates"] = [];
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      let recipientReads = 0;
      let exemptionReads = 0;
      let requeueFailures = scenario.requeueFailures ?? 0;
      const studentId = scenario.recordedStudentId === undefined ? 11 : scenario.recordedStudentId;
      const answers: Record<string, () => unknown> = {
        acquire_repository_git_lease: () => true,
        release_repository_git_lease: () => true,
        update_repository_metadata_with_lease: () => true,
        enqueue_post_seed_handout_sync: () => true,
        get_github_circuit: () => (scenario.circuitOpen ? [{ state: "open", open_until: null }] : []),
        seed_worker_ack: () => "acked",
        seed_worker_requeue: () => "requeued",
        seed_worker_dead_letter: () => "dead_lettered",
        seed_mark_grading_dispatched: () => scenario.record?.().body ?? true,
        _seed_target_recipient_ids: () => scenario.recipients?.(recipientReads++) ?? [ALICE],
        forgejo_staff_teams: () => [{ class_id: 9, org: "org", team: "cs1-staff", logins: ["prof"], repositories: [] }]
      };
      const postgrest: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        const sent = request.method === "GET" ? "" : await request.text();
        const body = sent ? JSON.parse(sent) : {};
        const rpc = pathname.match(/\/rpc\/(\w+)$/)?.[1];
        if (rpc) {
          calls.push({ rpc, body });
          assert(rpc in answers, `unexpected RPC ${rpc}`);
          if (rpc === "seed_worker_requeue" && requeueFailures-- > 0) return json({ message: "down" }, 400);
          if (rpc === "enqueue_post_seed_handout_sync" && scenario.enqueueHandoutSyncStatus) {
            return json({ message: "handout sync enqueue failed" }, scenario.enqueueHandoutSyncStatus);
          }
          const failure = rpc.startsWith("seed_mark_") ? scenario.record?.().status : undefined;
          return json(answers[rpc](), failure);
        }
        switch (pathname.split("/").pop()) {
          case "repository_seed_jobs":
            if (request.method !== "PATCH") return json([job]);
            updates.push({ where: new URL(request.url).searchParams, body });
            // An update that names the status it is for changes no job in another one.
            if (new URL(request.url).searchParams.get("status") === "eq.running" && job.status !== "running") {
              return json([]);
            }
            if ("status" in body) statuses.push(body.status);
            Object.assign(job, body);
            return json([{ id: JOB_ID }]);
          case "repositories": {
            const rows = [
              { ...repository(SOURCE_ID, "org/hw1-team", sourceBase), ...scenario.sourceRow },
              repository(TARGET_ID, "org/hw1-new", base)
            ];
            return json(new URL(request.url).search.includes("id=eq.") ? [rows[1]] : rows);
          }
          case "assignment_groups":
            return json({ name: "Team" });
          case "assignments":
            return json({
              template_repo: "org/handout",
              latest_template_sha: h,
              repo_mode: "template_only_staff",
              classes: { slug: "cs1" }
            });
          case "user_roles": {
            const isStaff = new URL(request.url).searchParams.get("role") !== "eq.student";
            if (isStaff)
              return json([{ user_id: "prof-user", users: { github_username: "prof", github_user_id: "12" } }]);
            // An unconfirmed GitHub account hides the enrollment only from the query that asks for confirmed ones.
            const asksConfirmed = new URL(request.url).searchParams.has("github_org_confirmed");
            if (scenario.provider === "github") assert(asksConfirmed);
            if (scenario.studentAccount === null && asksConfirmed) return json([]);
            const users = {
              github_username: "alice",
              github_user_id: studentId && String(studentId),
              ...(scenario.studentAccount?.login === null ? { github_username: null } : {})
            };
            return json([{ private_profile_id: ALICE, user_id: "alice-user", users }]);
          }
          case "git_accounts": {
            const isStaff = new URL(request.url).searchParams.get("user_id")?.includes("prof-user");
            if (isStaff) return json([{ user_id: "prof-user", login: "prof", remote_user_id: 12 }]);
            if (scenario.studentAccount === null) return json([]);
            return json([
              { user_id: "alice-user", login: "alice", remote_user_id: studentId, ...scenario.studentAccount }
            ]);
          }
          case "github_orgs":
            return json([{ permission_sync_exempt_users: scenario.exemptions!(exemptionReads++) }]);
        }
        throw new Error(`unexpected request ${pathname}`);
      };
      const client = createClient<Database>("http://stub.invalid", "service-role", {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: postgrest }
      });

      const requests: string[] = [];
      const synced: string[][] = [];
      const removed: string[] = [];
      let listings = 0;
      const readers = () => scenario.readers?.(listings++) ?? ALLOWED;
      const size = (name: string) => scenario.sizeKib?.[name] ?? 1;
      const archived = (name: string) => scenario.archived?.includes(name) ?? false;

      const octokit = (() => {
        const call = (route: string, params: Record<string, string | number>): Promise<unknown> => {
          requests.push(route);
          switch (route) {
            case "GET /repos/{owner}/{repo}": {
              const name = `${params.owner}/${params.repo}`;
              return Promise.resolve({
                data: { private: true, visibility: "private", size: size(name), archived: archived(name) }
              });
            }
            case "GET /users/{username}":
              return Promise.resolve({ data: { login: params.username, id: scenario.liveStudentId ?? 11 } });
            case "GET /orgs/{org}/teams/{team_slug}":
              return Promise.resolve({ data: { slug: params.team_slug } });
            case "GET /orgs/{org}/teams/{team_slug}/members":
              return Promise.resolve([{ login: "Prof", id: scenario.staffTeamId ?? 12 }]);
            case "GET /orgs/{org}/members":
              return Promise.resolve([{ login: "org-owner" }]);
            case "GET /repos/{owner}/{repo}/collaborators":
              assertEquals(params.affiliation, "all", "outside and inherited access are listed too");
              return Promise.resolve(readers());
          }
          return Promise.reject(new Error(`unexpected route ${route}`));
        };
        return { request: call, paginate: call } as never;
      })();

      const forgejoFetch: typeof fetch = (input, init) => {
        const { pathname, searchParams } = new URL(String(input));
        const path = pathname.replace("/api/v1", "");
        requests.push(`${init?.method ?? "GET"} ${path}`);
        const page = (rows: unknown[]) => json(Number(searchParams.get("page") ?? 1) > 1 ? [] : rows);
        const collaborator = path.match(/\/collaborators\/([^/]+)$/)?.[1];
        if (collaborator && init?.method === "DELETE") {
          removed.push(collaborator);
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (path.endsWith("/collaborators")) return Promise.resolve(page(readers()));
        if (path.endsWith("/teams")) {
          const names = ["cs1-staff", ...(scenario.teams ?? [])];
          return Promise.resolve(page(names.map((name, i) => ({ id: i + 1, name, permission: "write" }))));
        }
        if (path.endsWith("/members"))
          return Promise.resolve(page([{ login: "prof", id: scenario.staffTeamId ?? 12 }]));
        const user = path.match(/^\/users\/([^/]+)$/)?.[1];
        if (user) return Promise.resolve(json({ login: user, id: scenario.liveStudentId ?? 11 }));
        const repo = path.match(/^\/repos\/([^/]+\/[^/]+)$/)?.[1];
        if (repo)
          return Promise.resolve(json({ private: true, internal: false, size: size(repo), archived: archived(repo) }));
        return Promise.reject(new Error(`unexpected Forgejo request ${path}`));
      };

      if (scenario.exemptions) {
        // The wrapper makes its own client for these.
        globalThis.fetch = postgrest;
        // As the permission sync of any repository in the org would have, less than a minute ago.
        await github.getOrgPermissionSyncExemptions("org");
      }
      const outcome = await runSeedMessage(
        {
          ...MSG,
          read_ct: scenario.readCt ?? MSG.read_ct,
          enqueued_at: new Date().toISOString(),
          message: { method: "seed_repo_from_source", seed_job_id: JOB_ID, args: {}, ...scenario.message } as never
        },
        {
          client,
          admin: client,
          runtime: {
            jobsDir: fx.jobsDir,
            remote: fx.remote(),
            maxRepoKib: 1024,
            gitLog: () => {},
            leaseTtlSeconds: 120,
            maxReadCount: 5
          },
          signal: scenario.signal ?? new AbortController().signal,
          scope: new Sentry.Scope(),
          onLease: () => {},
          beforeSettle: () => {},
          log: () => {},
          testOnly: {
            run: scenario.run,
            dispatchGrading: async (_client, graded) => {
              assertEquals([graded.id, graded.assignment_id], [JOB_ID, 3]);
              calls.push({ rpc: "grade", body: {} });
              return ((await scenario.grade?.()) ?? { outcome: "dispatched" }) as SeedGradingOutcome;
            },
            edges: {
              forgejoFetch,
              github: {
                getScopedInstallationToken: (() => Promise.resolve({ token: "t" })) as never,
                octokitForInstallationToken: (() => octokit) as never,
                verifyApprovedAccounts: (org, students, scope, options) =>
                  github.verifyApprovedAccounts(org, students, scope, { ...options, octokit }),
                // The removals it makes are reported as done. Whether they were is what is checked after it.
                syncRepoPermissions: ((_org: string, _repo: string, _slug: string, logins: string[]) => {
                  synced.push(logins);
                  return Promise.resolve({ madeChanges: true, removalsSkipped: false });
                }) as never,
                confirmRepoReaders: (org, repo, slug, readers, scope, options) =>
                  github.confirmRepoReaders(org, repo, slug, readers, scope, {
                    ...options,
                    octokit,
                    exemptLogins: scenario.exemptions ? undefined : () => Promise.resolve(["course-bot"])
                  })
              }
            }
          }
        }
      );
      await check({
        outcome,
        source,
        target,
        base,
        S,
        h,
        job,
        updates,
        statuses,
        synced,
        removed,
        requests,
        named: (rpc) => calls.filter((c) => c.rpc === rpc).map((c) => c.body),
        order: calls.map((c) => c.rpc)
      });
    }, "seed-entry-")
  ).finally(() => (globalThis.fetch = originalFetch));
}

const seedTest = (name: string, scenario: Scenario, check: (run: Run) => Promise<void>) =>
  Deno.test({ name, ignore: SKIP, fn: () => seedOnce(scenario, check) });

for (const provider of ["github", "forgejo"] as const) {
  seedTest(
    `${provider}: the work is pushed when only approved students and staff can read`,
    { provider },
    async (r) => {
      assertEquals(r.outcome, "completed", String(r.job.error));
      assertEquals(await r.target.ref("refs/heads/main"), r.job.result_sha);
      const files = text(await r.target.git(["ls-tree", "--name-only", "refs/heads/main"]));
      assertStringIncludes(files, "answer.py");
    }
  );

  const stranger = (permission: string): Reader => ({ login: "eve", permission, id: 13 });
  // Forgejo's client removes an extra collaborator and lists again, so there every case is also a stale listing.
  for (const [label, scenario] of [
    ["a read-only collaborator who was left in place", { readers: () => [...ALLOWED, stranger("pull")] }],
    [
      "access that comes from the organization",
      provider === "github" ? { readers: () => [...ALLOWED, stranger("read")] } : { teams: ["other-class-staff"] }
    ],
    ["a removal that succeeded but still shows in the list", { readers: () => [...ALLOWED, stranger("push")] }]
  ] as [string, Partial<Scenario>][]) {
    seedTest(`${provider}: nothing is pushed: ${label}`, { provider, ...scenario }, async (r) => {
      await assertNothingPushed(r);
      assertEquals(r.outcome, "retry", "access may be corrected, so it is tried again");
      assertEquals(r.job.status, "pending");
      if (provider === "github") {
        assertEquals(r.synced, [["alice"]], "the ordinary permission sync ran first, and said it was done");
        assertStringIncludes(String(r.job.error), "eve");
      } else if (!scenario.teams) {
        assertEquals(r.removed, ["eve"], "Forgejo accepted the removal");
      }
    });
  }

  // Somebody else took a login that its owner had given up. The name is still the approved one.
  for (const [label, scenario] of [
    ["the approved student's login", { readers: () => [{ ...ALLOWED[0], id: 666 }, ALLOWED[1]] }],
    ["a staff member's login", { readers: () => [ALLOWED[0], { ...ALLOWED[1], id: 666 }], staffTeamId: 666 }],
    ["the login of a student whose account id isn't recorded", { recordedStudentId: null }]
  ] as [string, Partial<Scenario>][]) {
    seedTest(`${provider}: nothing is pushed to a recycled account: ${label}`, { provider, ...scenario }, async (r) => {
      await assertNothingPushed(r);
      assertEquals([r.outcome, r.job.status], ["retry", "pending"]);
      assertStringIncludes(String(r.job.error), scenario.recordedStudentId === null ? "recorded" : "another");
    });
  }

  // Every approved student needs an account that can be told from others, or the work goes to fewer people than approved.
  for (const [label, scenario] of [
    ["no login", { studentAccount: { login: null } }],
    ["no account id", { recordedStudentId: null }],
    [provider === "github" ? "no confirmed enrollment" : "no account row", { studentAccount: null }],
    [
      "no account, next to one that has",
      { job: { approved_recipient_profile_ids: [ALICE, BOB] }, recipients: () => [ALICE, BOB] }
    ]
  ] as [string, Partial<Scenario>][]) {
    seedTest(`${provider}: an approved student with ${label} stops the seed`, { provider, ...scenario }, async (r) => {
      await assertNothingPushed(r);
      assertEquals([r.outcome, r.job.status], ["retry", "pending"]);
      assertStringIncludes(String(r.job.error), scenario.job ? BOB : ALICE);
      assertEquals([r.synced, r.removed], [[], []], "nobody's access was changed");
    });
  }

  seedTest(
    `${provider}: a login that another account has now gets no access and no push`,
    // Not among the readers yet, so only the account lookup can tell.
    { provider, liveStudentId: 22, readers: () => [ALLOWED[1]] },
    async (r) => {
      await assertNothingPushed(r);
      assertEquals([r.outcome, r.job.status], ["retry", "pending"]);
      assertStringIncludes(String(r.job.error), "another");
      assertEquals(r.synced, [], "no collaborator was granted access");
    }
  );

  for (const [label, recipients] of [
    // The lease is taken before the first read here, so every one of these happened after it.
    ["a disabled member was enabled again", () => [ALICE, BOB]],
    [
      "a member was enabled again while collaborators were being checked",
      (nth) => (nth === 0 ? [ALICE] : [ALICE, BOB])
    ],
    ["a member was enabled again after collaborators were confirmed", (nth) => (nth < 2 ? [ALICE] : [ALICE, BOB])],
    ["the approved member was disabled, or the group archived", () => []],
    ["one member was swapped for another", () => [BOB]]
  ] as [string, (nth: number) => string[]][]) {
    seedTest(`${provider}: nothing is pushed: ${label}`, { provider, recipients }, async (r) => {
      await assertNothingPushed(r);
      assertEquals([r.outcome, r.job.status, r.job.error], ["cancelled", "cancelled", "target_membership_changed"]);
      if (label === "a disabled member was enabled again") {
        assertEquals(r.synced, [], "and nobody was granted access");
        assert(!r.requests.some((q) => q.includes("collaborators")));
      }
      assertEquals(r.named("seed_worker_ack").length, 1, "it ends without a retry or a dead letter");
      assertEquals(r.named("enqueue_post_seed_handout_sync"), []);
    });
  }

  seedTest(
    `${provider}: a repository over the size limit is refused before it is fetched`,
    { provider, sizeKib: { "org/hw1-team": 1025 } },
    async (r) => {
      await assertNothingPushed(r);
      assertEquals(r.outcome, "dead_lettered");
      const [dead] = r.named("seed_worker_dead_letter");
      assertStringIncludes(String(dead.p_error), "org/hw1-team is over the git worker's limit of 1 MiB");
    }
  );

  seedTest(
    `${provider}: a repository at the size limit is seeded`,
    { provider, sizeKib: { "org/hw1-team": 1024 } },
    (r) => Promise.resolve(assertEquals(r.outcome, "completed"))
  );

  // Neither has anything to push, so the host would never refuse it.
  for (const [label, holds, otherwise] of [
    ["already has the source's files", { untouchedSource: true }, "skipped_unchanged"],
    ["is empty", { emptyTarget: true }, "retry"]
  ] as const) {
    const scenario: Scenario = { provider, ...holds, job: { trigger_submission: true } };
    seedTest(
      `${provider}: an archived target that ${label} is dead-lettered on the first attempt and not graded`,
      { ...scenario, archived: ["org/hw1-new"] },
      async (r) => {
        assertEquals([r.outcome, r.named("seed_worker_requeue"), r.named("grade")], ["dead_lettered", [], []]);
        const [dead] = r.named("seed_worker_dead_letter");
        assertStringIncludes(String(dead.p_error), "org/hw1-new was archived so is read-only");
        assertEquals(await r.target.ref("refs/heads/main"), r.base || null);
      }
    );
    seedTest(`${provider}: (control) one that isn't archived ends as ${otherwise}`, scenario, (r) =>
      Promise.resolve(assertEquals(r.outcome, otherwise))
    );
  }

  seedTest(
    `${provider}: an archived source still seeds a target that can be written to`,
    { provider, archived: ["org/hw1-team"] },
    async (r) => {
      assertEquals(r.outcome, "completed", String(r.job.error));
      assertEquals(await r.target.ref("refs/heads/main"), r.job.result_sha);
    }
  );
}

seedTest(
  "a job without a source commit is dead-lettered before it takes the lease",
  {
    provider: "github",
    job: { source_sha: null }
  },
  async (r) => {
    await assertNothingPushed(r);
    assertEquals(r.outcome, "dead_lettered");
    assertEquals([r.named("acquire_repository_git_lease"), r.requests], [[], []]);
  }
);

seedTest(
  "dead-lettering is what fails the job: no `failed` status is written before it",
  {
    provider: "github",
    sizeKib: { "org/hw1-new": 9999 }
  },
  (r) => {
    assertEquals(r.named("seed_worker_dead_letter").length, 1);
    assertEquals((r.named("seed_worker_dead_letter")[0].p_message as { seed_job_id: number }).seed_job_id, JOB_ID);
    assert(!r.statuses.includes("failed"), `statuses written: ${r.statuses.join(", ")}`);
    return Promise.resolve();
  }
);

seedTest(
  "github: a target archived under the seed is dead-lettered on the first attempt, not retried",
  {
    provider: "github",
    run: () =>
      Promise.reject(Object.assign(new Error("Repository was archived so is read-only."), { status: 403 })) as never
  },
  async (r) => {
    await assertNothingPushed(r);
    assertEquals(r.outcome, "dead_lettered");
    assertEquals(r.named("seed_worker_requeue"), []);
  }
);

seedTest(
  "the job id is read only from the top of the message",
  {
    provider: "github",
    message: { seed_job_id: undefined, args: { seed_job_id: JOB_ID } }
  },
  async (r) => {
    await assertNothingPushed(r);
    assertEquals([r.outcome, r.named("acquire_repository_git_lease").length], ["dead_lettered", 0]);
  }
);

seedTest(
  "github: nothing is pushed when a reader's exemption ended within the last minute",
  {
    provider: "github",
    readers: () => [...ALLOWED, { login: "former-bot", permission: "pull", id: 14 }],
    // The first read is the one that is cached.
    exemptions: (nth) => (nth === 0 ? ["former-bot"] : [])
  },
  async (r) => {
    await assertNothingPushed(r);
    assertEquals(r.outcome, "retry");
    assertStringIncludes(String(r.job.error), "former-bot can still read org/hw1-new");
  }
);

for (const [label, sourceRow, derived] of [
  ["what its source was made from", {}, true],
  ["nothing, when its source's handout was never verified", { verified_handout_sha: null }, false],
  ["nothing, when its source was synced after the approved commit", { synced_repo_sha: "5".repeat(40) }, false]
] as const) {
  seedTest(
    `a job without a source handout gets it from ${label}, and saves it with the plan`,
    { provider: "github", job: { source_handout_sha: null }, sourceRow },
    (r) => {
      const handout = derived ? r.h : null;
      assertEquals([r.outcome, r.job.source_handout_sha, r.job.effective_handout_sha], ["completed", handout, handout]);
      const plans = r.updates.filter((u) => "planned_result_sha" in u.body);
      assertEquals(plans.length, 1);
      assertEquals([plans[0].body.source_handout_sha, plans[0].where.get("planned_result_sha")], [handout, "is.null"]);
      const [write] = r.named("update_repository_metadata_with_lease");
      assertEquals(
        [write.p_verified_handout_sha, write.p_clear_verified_handout_sha],
        derived ? [r.h, undefined] : [undefined, true]
      );
      return Promise.resolve();
    }
  );
}

for (const approved of [true, false]) {
  seedTest(
    `the plan ${approved ? "keeps the commit the instructor approved" : "saves the target's head when none was approved"}`,
    { provider: "github", ...(approved ? { approveHead: true } : {}) },
    async (r) => {
      assertEquals([r.outcome, r.job.expected_target_sha], ["completed", r.base]);
      const [plan] = r.updates.filter((u) => "planned_result_sha" in u.body);
      assertEquals("expected_target_sha" in plan.body, !approved);
      await Promise.resolve();
    }
  );
}

seedTest(
  "an import whose target moved after it was approved stops, and keeps the approved commit",
  {
    provider: "github",
    // The instructor saw T1. The target's members have pushed since.
    job: { mode: "import_branch", expected_target_sha: "7".repeat(40) }
  },
  async (r) => {
    await assertNothingPushed(r);
    assertEquals([r.outcome, r.job.status], ["target_diverged", "target_diverged"]);
    assertEquals([r.job.expected_target_sha, r.job.planned_result_sha], ["7".repeat(40), null]);
    assertEquals(
      r.updates.filter((u) => "expected_target_sha" in u.body),
      []
    );
  }
);

seedTest(
  "a handout that was only recorded as synced, and never verified, is not taken for the source's",
  {
    provider: "github",
    job: { source_handout_sha: null },
    sourceRow: { synced_handout_sha: "a".repeat(40), verified_handout_sha: null, provisioning_handout_sha: null }
  },
  (r) => {
    assertEquals([r.outcome, r.job.source_handout_sha, r.job.effective_handout_sha], ["completed", null, null]);
    return Promise.resolve();
  }
);

seedTest(
  "the metadata write names the handout the target was waiting for when the job was loaded",
  {
    provider: "github"
  },
  (r) => {
    const [write] = r.named("update_repository_metadata_with_lease");
    assertEquals(
      [write.p_check_expected_desired_handout_sha, write.p_expected_desired_handout_sha],
      [true, "d".repeat(40)]
    );
    return Promise.resolve();
  }
);

// Postgres then keeps a handout queued since, which tests/sql/repository-seeding-and-git-leases.sql checks.
for (const [label, desired, clears] of [
  ["cleared", null, true],
  ["set", "e".repeat(40), false]
] as const) {
  for (const loaded of [null, "d".repeat(40)]) {
    Deno.test(
      { name: `the desired handout is only ${label} when it is still the one loaded: ${loaded}`, ignore: SKIP },
      () =>
        seedOnce(
          {
            provider: "github",
            desiredHandoutSha: loaded,
            run: async (_input, deps) => {
              const metadata = {
                syncedRepoSha: "1".repeat(40),
                handoutSha: "2".repeat(40),
                desiredHandoutSha: desired
              };
              await deps.updateMetadata(metadata);
              return { status: "completed" } as never;
            }
          },
          (r) => {
            const [write] = r.named("update_repository_metadata_with_lease");
            assertEquals(write.p_clear_desired_handout_sha === true, clears);
            assertEquals(write.p_desired_handout_sha, clears ? undefined : desired);
            assertEquals(write.p_check_expected_desired_handout_sha, true);
            assertEquals(write.p_expected_desired_handout_sha, loaded);
            return Promise.resolve();
          }
        )
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Grading the finished seed
// ---------------------------------------------------------------------------------------------

const ending = (status: string, more: Record<string, unknown> = {}) => ({
  run: () => Promise.resolve({ status, needsHandoutSync: false, ...more } as never)
});
const graded = (r: Run) => r.named("grade").length;

for (const status of ["completed", "skipped_unchanged"]) {
  seedTest(
    `grading: a seed that ends as ${status} is graded after its lease is released`,
    { provider: "github", job: { trigger_submission: true }, ...ending(status, { needsHandoutSync: true }) },
    (r) => {
      assertEquals([r.outcome, r.job.status], [status, status]);
      const after = r.order.slice(r.order.indexOf("release_repository_git_lease"));
      assertEquals(after, [
        "release_repository_git_lease",
        "enqueue_post_seed_handout_sync",
        "grade",
        "seed_worker_ack"
      ]);
      return Promise.resolve();
    }
  );
}

for (const [label, scenario] of [
  ["one that nobody asked to grade", { job: { trigger_submission: false }, ...ending("completed") }],
  ["an import", { job: { trigger_submission: true, mode: "import_branch" }, ...ending("completed") }],
  [
    "one that waits for its pull request",
    {
      job: { trigger_submission: true },
      ...ending("pr_opened", { pullRequest: { number: 5, url: "https://x.test/5" } })
    }
  ],
  ["a cancelled one", { job: { trigger_submission: true }, ...ending("cancelled") }],
  ["a failed one", { job: { trigger_submission: true }, ...ending("failed", { error: "broken" }) }]
] as [string, Partial<Scenario>][]) {
  seedTest(`grading: not started for ${label}`, { provider: "github", ...scenario }, (r) =>
    Promise.resolve(assertEquals(graded(r), 0))
  );
}

for (const status of ["completed", "skipped_unchanged"]) {
  seedTest(
    `grading: a message for a ${status} job that was never graded only starts the grading, without a lease`,
    { provider: "github", job: { status, trigger_submission: true, submission_dispatch_status: "not_requested" } },
    async (r) => {
      await assertNothingPushed(r);
      assertEquals([r.outcome, graded(r), r.job.status], [status, 1, status]);
      assertEquals([r.named("acquire_repository_git_lease"), r.named("release_repository_git_lease")], [[], []]);
      assertEquals(r.order.at(-1), "seed_worker_ack");
    }
  );
}

const UNRECORDED = {
  kind: "record_dispatch_outcome",
  seed_job_id: JOB_ID,
  dispatch_generation: 4,
  status: "dispatched",
  error: null
};

for (const job of [{}, { status: "completed" }]) {
  seedTest(
    `grading: an outcome that can't be recorded goes back into the queue, ${JSON.stringify(job)}`,
    {
      provider: "github",
      job: { trigger_submission: true, ...job },
      ...ending("completed"),
      grade: () => Promise.resolve({ outcome: "dispatched", unrecorded: UNRECORDED })
    },
    (r) => {
      assertEquals([r.outcome, r.named("seed_worker_ack")], ["outcome_unrecorded", []]);
      const [kept] = r.named("seed_worker_requeue").map((c) => c.p_message as Record<string, unknown>);
      assertEquals([kept.dispatch_outcome, kept.seed_job_id, kept.retry_count], [UNRECORDED, JOB_ID, 0]);
      return Promise.resolve();
    }
  );
}

for (const [label, answer, outcome] of [
  ["recorded", true, "outcome_recorded"],
  ["already past, in Postgres,", false, "outcome_recorded"]
] as const) {
  seedTest(
    `grading: a kept outcome that is ${label} is acked without another dispatch`,
    {
      provider: "github",
      // Even for a job that would be graded.
      job: { status: "completed", trigger_submission: true },
      message: { dispatch_outcome: UNRECORDED },
      record: () => ({ body: answer })
    },
    (r) => {
      assertEquals([r.outcome, graded(r)], [outcome, 0]);
      assertEquals(r.named("seed_mark_grading_dispatched"), [{ p_seed_job_id: JOB_ID, p_generation: 4 }]);
      assertEquals(r.order, ["seed_mark_grading_dispatched", "seed_worker_ack"]);
      return Promise.resolve();
    }
  );
}

for (const [retries, outcome] of [
  [1, "outcome_unrecorded"],
  [5, "dead_lettered"]
] as const) {
  seedTest(
    `grading: a kept outcome that still can't be recorded after ${retries} retries ends as ${outcome}`,
    {
      provider: "github",
      job: { status: "completed", trigger_submission: true },
      message: { dispatch_outcome: UNRECORDED, retry_count: retries },
      record: () => ({ status: 500, body: { message: "down" } })
    },
    (r) => {
      assertEquals([r.outcome, graded(r)], [outcome, 0]);
      const [again] = r.named("seed_worker_requeue").map((c) => c.p_message as Record<string, unknown>);
      if (retries === 1) assertEquals([again.dispatch_outcome, again.retry_count], [UNRECORDED, 2]);
      return Promise.resolve();
    }
  );
}

for (const [label, scenario] of [
  ["after the seed", { job: { trigger_submission: true } }],
  // Neither the job's last retry nor its end may drop the outcome.
  ["on the message's last retry", { job: { trigger_submission: true }, message: { retry_count: 5 } }],
  ["for a finished job", { job: { status: "completed", trigger_submission: true } }]
] as const) {
  seedTest(
    `grading: an unrecorded outcome survives a failure to put the message back, ${label}`,
    {
      provider: "github",
      ...(label === "for a finished job" ? {} : ending("completed")),
      ...scenario,
      grade: () => Promise.resolve({ outcome: "dispatched", unrecorded: UNRECORDED }),
      requeueFailures: 1
    },
    (r) => {
      const messages = r.named("seed_worker_requeue").map((c) => c.p_message as Record<string, unknown>);
      assertEquals(
        messages.map((m) => m.dispatch_outcome),
        [UNRECORDED, UNRECORDED]
      );
      assertEquals([r.outcome, graded(r), r.job.status], ["outcome_unrecorded", 1, "completed"]);
      assertEquals([r.named("seed_worker_ack"), r.named("seed_worker_dead_letter")], [[], []]);
      return Promise.resolve();
    }
  );
}

seedTest(
  "grading: a kept outcome of another job is dead-lettered",
  { provider: "github", message: { dispatch_outcome: { ...UNRECORDED, seed_job_id: 999 } } },
  (r) => Promise.resolve(assertEquals([r.outcome, graded(r)], ["dead_lettered", 0]))
);

for (const job of [
  ...["reserved", "dispatched", "ingesting", "completed", "failed", "dispatch_uncertain"].map((s) => ({
    submission_dispatch_status: s
  })),
  { trigger_submission: false },
  { mode: "import_branch" },
  { status: "cancelled" }
]) {
  seedTest(
    `grading: not started again by a message for a finished job with ${JSON.stringify(job)}`,
    { provider: "github", job: { status: "completed", trigger_submission: true, ...job } },
    (r) => Promise.resolve(assertEquals([graded(r), r.named("seed_worker_ack").length], [0, 1]))
  );
}

seedTest(
  "grading: an error before it started retries the message and leaves the job completed",
  {
    provider: "github",
    job: { trigger_submission: true },
    ...ending("completed"),
    grade: () => Promise.reject({ message: "lock timeout" })
  },
  (r) => {
    assertEquals([r.outcome, r.job.status], ["retry", "completed"]);
    assertEquals([r.named("seed_worker_requeue").length, r.named("seed_worker_ack").length], [1, 0]);
    return Promise.resolve();
  }
);

seedTest(
  "grading: waits while GitHub work for the organization is paused",
  { provider: "github", circuitOpen: true, job: { status: "completed", trigger_submission: true } },
  (r) => Promise.resolve(assertEquals([r.outcome, graded(r)], ["circuit_open", 0]))
);

seedTest(
  "grading: a message read too often is dead-lettered, which leaves the job completed",
  { provider: "github", readCt: 6, job: { status: "completed", trigger_submission: true } },
  (r) => Promise.resolve(assertEquals([r.outcome, graded(r), r.job.status], ["dead_lettered", 0, "completed"]))
);

Deno.test("the lease guard follows renewals, and refuses a write at the margin or once aborted", () => {
  const lease = { repositoryId: 2, ownerToken: "o", expiresAt: Date.now() + 60_000 };
  const abort = new AbortController();
  const guard = seedLeaseGuard(lease, abort.signal, 60);
  guard.assertHeld();
  lease.expiresAt = Date.now() + 1000;
  assertThrows(() => guard.assertHeld(), RepositoryLeaseLostError);
  lease.expiresAt = Date.now() + 60_000;
  guard.assertHeld();
  abort.abort();
  assertThrows(() => guard.assertHeld(), RepositoryLeaseLostError);
});

// ---------------------------------------------------------------------------------------------
// PR #1572 review regressions (Medium #13, Medium #11)
// ---------------------------------------------------------------------------------------------

seedTest(
  "github: completing a seed that needs handout sync sets post_seed_handout_sync_pending atomically even if enqueue fails on the last retry",
  {
    provider: "github",
    message: { retry_count: 5 },
    enqueueHandoutSyncStatus: 500,
    ...ending("completed", {
      resultSha: "1".repeat(40),
      plannedTreeSha: "2".repeat(40),
      needsHandoutSync: true
    })
  },
  (r) => {
    const completion = r.updates.find((u) => u.body.status === "completed");
    assert(completion, "a completion update was written");
    assertEquals(completion.body.post_seed_handout_sync_pending, true);
    assertEquals([r.outcome, r.job.status, r.job.post_seed_handout_sync_pending], ["dead_lettered", "completed", true]);
    assertEquals(r.named("enqueue_post_seed_handout_sync").length, 1);
    assertEquals(r.named("seed_worker_dead_letter").length, 1);
    return Promise.resolve();
  }
);

seedTest(
  "github: completing a seed that does not need handout sync does not set post_seed_handout_sync_pending",
  {
    provider: "github",
    ...ending("completed", {
      resultSha: "1".repeat(40),
      plannedTreeSha: "2".repeat(40),
      needsHandoutSync: false
    })
  },
  (r) => {
    const completion = r.updates.find((u) => u.body.status === "completed");
    assert(completion, "a completion update was written");
    assertEquals(completion.body.post_seed_handout_sync_pending, undefined);
    assertEquals(r.named("enqueue_post_seed_handout_sync"), []);
    return Promise.resolve();
  }
);

seedTest(
  "grading: exhausting retries after reconciling a pr_opened seed dead-letters with failure details instead of acking pr_opened",
  {
    provider: "github",
    job: { status: "pr_opened", trigger_submission: true, submission_dispatch_status: "not_requested" },
    message: { retry_count: 5 },
    ...ending("completed", {
      resultSha: "1".repeat(40),
      plannedTreeSha: "2".repeat(40),
      needsHandoutSync: false
    }),
    grade: () => Promise.reject(new Error("grading reservation db timeout"))
  },
  (r) => {
    assertEquals([r.outcome, r.job.status], ["dead_lettered", "completed"]);
    assertEquals(r.named("seed_worker_ack"), []);
    const [dead] = r.named("seed_worker_dead_letter");
    assert(dead, "dead-letter RPC was called");
    assertStringIncludes(String(dead.p_error), "grading reservation db timeout");
    return Promise.resolve();
  }
);

seedTest(
  "github: worker discovering an already-closed unmerged seed PR persists pr_closed_without_merge=true",
  {
    provider: "github",
    ...ending("failed", {
      error: "Seed PR closed without merging",
      pullRequest: { number: 42, url: "https://github.com/org/repo/pull/42" },
      prClosedWithoutMerge: true,
      needsHandoutSync: false
    })
  },
  (r) => {
    const failedUpdate = r.updates.find((u) => u.body.status === "failed");
    assert(failedUpdate, "a failed update was written");
    assertEquals(failedUpdate.body.pr_number, 42);
    assertEquals(failedUpdate.body.pr_closed_without_merge, true);
    assertEquals([r.outcome, r.job.status], ["failed", "failed"]);
    return Promise.resolve();
  }
);
