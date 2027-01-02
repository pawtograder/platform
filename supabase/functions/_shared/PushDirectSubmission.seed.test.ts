/**
 * createStaffSeededPushDirectSubmission, and the retry of an ordinary promotion that a seed overtook. Postgres is a
 * fake whose RPCs answer what tests/sql/group-split-grading-continuity.sql checks the real ones for.
 *
 * Run from supabase/functions:  deno test --no-check --allow-all _shared/PushDirectSubmission.seed.test.ts
 */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { fakeSupabase, repositoryRow } from "./RepoPushFakeClient.ts";
import type { Database } from "./SupabaseTypes.d.ts";

Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { createPushDirectSubmission, createStaffSeededPushDirectSubmission, SeedSubmissionBusyError } = await import(
  "./PushDirectSubmission.ts"
);
const { END_TO_END_REPO_PREFIX } = await import("./GitHubWrapper.ts");
const { SubmissionTooLargeError } = await import("./SubmissionIngestion.ts");
const { handleForgejoPush, handleForgejoWebhook } = await import("../forgejo-repo-webhook/webhook.ts");

type Row = Record<string, unknown>;
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const JOB = 12;
const GENERATION = 4;

const job = (overrides: Row = {}): Row => ({
  id: JOB,
  assignment_id: 100,
  target_repository_id: 1,
  dispatch_generation: GENERATION,
  submission_dispatch_status: "reserved",
  submission_dispatch_error: null,
  resulting_submission_id: null,
  status: "completed",
  result_sha: SHA,
  created_at: minutesAgo(60),
  seed_ordered_at: minutesAgo(30),
  ...overrides
});
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const submission = (overrides: Row = {}): Row => ({
  id: 50,
  assignment_id: 100,
  repository_id: 1,
  repository: "cs101/hw1-new",
  assignment_group_id: 7,
  profile_id: null,
  sha: SHA,
  run_number: 0,
  run_attempt: 0,
  is_active: false,
  is_not_graded: false,
  is_staged: false,
  ingestion_pending: false,
  created_at: new Date().toISOString(),
  seed_job_id: null,
  ...overrides
});

interface Setup {
  job?: Row | null;
  hasAutograder?: boolean;
  provider?: string;
  submissions?: Row[];
  errors?: Row[];
  /** When the group last chose a submission. */
  studentPromotedAt?: string;
  /** Answers an RPC instead of the default, by call number from 0. */
  rpc?: Record<string, (args: Row, n: number) => { data?: unknown; error?: unknown }>;
}

function setup(opts: Setup = {}) {
  const tables: Record<string, Row[]> = {
    repository_seed_jobs: opts.job === null ? [] : [opts.job ?? job()],
    repositories: [
      {
        id: 1,
        class_id: 10,
        assignment_id: 100,
        assignment_group_id: 7,
        profile_id: null,
        repository: "cs101/hw1-new",
        git_provider: opts.provider ?? "github"
      }
    ],
    assignments: [{ id: 100, has_autograder: opts.hasAutograder ?? false }],
    submissions: opts.submissions ?? [],
    workflow_run_error: opts.errors ?? [],
    submission_files: [],
    submission_reviews: [],
    review_assignments: [],
    assignment_groups_members: [],
    push_direct_promotion_versions: opts.studentPromotedAt
      ? [{ assignment_id: 100, submitter: "g7", student_promoted_at: opts.studentPromotedAt }]
      : []
  };
  const removedFiles: string[] = [];
  /** Everything that happened, in order: RPC names, "head", "ingest". */
  const events: string[] = [];
  const rpcs: { name: string; args: Row }[] = [];
  const defaults: Record<string, (args: Row) => unknown> = {
    seed_claim_push_direct_ingestion: () => ({ ok: true }),
    // Deletes the row and records the error, as for the holder of the claim.
    cleanup_failed_seed_push_direct_submission: (args) => {
      tables.submissions = tables.submissions.filter((s) => s.id !== args.p_submission_id);
      return { deleted: true, recorded: args.p_error !== undefined, reason: "deleted" };
    },
    // Postgres's own answers are checked in tests/sql/group-split-grading-continuity.sql.
    seed_retire_stale_push_direct_submission: (args) => {
      tables.submissions = tables.submissions.filter((s) => s.id !== args.p_submission_id);
      return { ok: true, reason: "retired", restored_submission_id: null, storage_keys: ["classes/10/a.bin"] };
    },
    create_push_direct_submission_row: (args) => {
      const expected = args.p_expected_promotion_version;
      const current = tables.push_direct_promotion_versions[0]?.version ?? 0;
      if (expected !== undefined && expected !== current) return -1;
      const row = submission({ id: 60, sha: args.p_sha, ingestion_pending: true, seed_job_id: args.p_seed_job_id });
      tables.submissions.push(row);
      return row.id;
    },
    lookup_push_direct_submission_for_event: (args) => findPushed(args).map((row) => ({ ...row })),
    push_direct_promotion_version: () => 3,
    push_direct_student_promotion_version: () => 3,
    activate_seed_push_direct_submission: (args) => ({
      ok: true,
      activated: (args.p_expected_promotion_version as number) >= 3,
      reason: (args.p_expected_promotion_version as number) >= 3 ? "activated" : "superseded_by_newer_submission",
      submission_id: args.p_submission_id
    }),
    seed_mark_grading_dispatch_outcome: () => true,
    submission_promote_to_active: () => "promoted"
  };
  const findPushed = (args: Row) =>
    tables.submissions.filter(
      (s) =>
        s.repository_id === args.p_repository_id &&
        s.repository === args.p_repository &&
        s.sha === args.p_sha &&
        s.run_number === 0 &&
        s.run_attempt === 0
    );
  const from = (table: string) => {
    const filters: ((row: Row) => boolean)[] = [];
    let action: "select" | "update" | "delete" = "select";
    let values: Row = {};
    let newestFirst = false;
    const run = () => {
      const rows = (tables[table] ??= []);
      const matched = rows.filter((row) => filters.every((f) => f(row)));
      if (newestFirst) matched.sort((a, b) => Number(b.id) - Number(a.id));
      if (action === "update") matched.forEach((row) => Object.assign(row, values));
      if (action === "delete") tables[table] = rows.filter((row) => !matched.includes(row));
      return matched;
    };
    const chain = {
      select: () => chain,
      order: (column: string, options?: { ascending?: boolean }) => (
        (newestFirst = column === "id" && options?.ascending === false), chain
      ),
      limit: () => chain,
      range: () => chain,
      eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), chain),
      is: (column: string, value: unknown) => (filters.push((row) => (row[column] ?? null) === value), chain),
      neq: (column: string, value: unknown) => (filters.push((row) => row[column] !== value), chain),
      in: (column: string, list: unknown[]) => (filters.push((row) => list.includes(row[column])), chain),
      update: (v: Row) => ((action = "update"), (values = v), chain),
      delete: () => ((action = "delete"), chain),
      insert: (row: Row) => (tables[table].push(row), Promise.resolve({ error: null })),
      // A copy, as from Postgres: what happens later does not change what was read.
      maybeSingle: () => Promise.resolve({ data: run().map((row) => ({ ...row }))[0] ?? null, error: null }),
      then: (resolve: (r: unknown) => unknown) => Promise.resolve({ data: run(), error: null }).then(resolve)
    };
    return chain;
  };
  const client = {
    from,
    rpc: (name: string, args: Row) => {
      const n = rpcs.filter((c) => c.name === name).length;
      events.push(name);
      rpcs.push({ name, args });
      const answer = opts.rpc?.[name]?.(args, n) ?? { data: defaults[name]?.(args) ?? null };
      return Promise.resolve({ data: null, error: null, ...answer });
    },
    storage: {
      from: () => ({
        remove: (keys: string[]) => {
          events.push("remove files");
          removedFiles.push(...keys);
          return Promise.resolve({ error: null });
        }
      })
    }
  } as unknown as SupabaseClient<Database>;
  const named = (name: string) => rpcs.filter((c) => c.name === name).map((c) => c.args);
  const ids = () => tables.submissions.map((s) => s.id);
  return { client, tables, events, named, ids, removedFiles, findPushed };
}

type World = ReturnType<typeof setup>;
function run(
  world: World,
  opts: {
    head?: string | null;
    ingest?: () => Promise<void>;
    generation?: number;
    duringHead?: () => Promise<void>;
  } = {}
) {
  return createStaffSeededPushDirectSubmission(world.client, JOB, opts.generation ?? GENERATION, new Sentry.Scope(), {
    getHeadSha: async (provider) => {
      world.events.push(`head:${provider}`);
      await opts.duringHead?.();
      return opts.head === null ? undefined : (opts.head ?? SHA);
    },
    ingest: (async (args: Row) => {
      world.events.push(`ingest:${args.gitProvider}`);
      await opts.ingest?.();
      return { combinedHash: "", isEmpty: null };
    }) as never
  });
}
/** What was recorded as the job's error, by either of the two functions that do. */
const failures = (world: World) => [
  ...world.named("cleanup_failed_seed_push_direct_submission").flatMap((a) => (a.p_error ? [a.p_error] : [])),
  ...world.named("seed_mark_grading_dispatch_outcome").map((a) => a.p_error)
];
const claimToken = (world: World) => world.named("seed_claim_push_direct_ingestion")[0]?.p_claim_token;

for (const provider of ["github", "forgejo"]) {
  Deno.test(`seed submission on ${provider}: created inactive, ingested, then activated under the fence`, async () => {
    const world = setup({ provider });
    assertEquals(await run(world), { status: "completed", activated: true, submissionId: 60, reason: "activated" });
    assertEquals(world.events, [
      "seed_claim_push_direct_ingestion",
      "create_push_direct_submission_row",
      `ingest:${provider}`,
      "push_direct_student_promotion_version",
      `head:${provider}`,
      "activate_seed_push_direct_submission"
    ]);
    const [created] = world.named("create_push_direct_submission_row");
    assertEquals(
      [created.p_staff_triggered, created.p_seed_job_id, created.p_bypass_early_finalization, created.p_is_not_graded],
      [true, JOB, true, false]
    );
    assertEquals([created.p_assignment_group_id, created.p_profile_id, created.p_sha], [7, undefined, SHA]);
    const token = claimToken(world);
    assertEquals(typeof token, "string");
    assertEquals([created.p_seed_generation, created.p_seed_claim_token], [GENERATION, token]);
    assertEquals(world.named("activate_seed_push_direct_submission"), [
      {
        p_seed_job_id: JOB,
        p_generation: GENERATION,
        p_submission_id: 60,
        p_expected_promotion_version: 3,
        p_claim_token: token
      }
    ]);
    assertEquals(world.tables.submissions[0].ingestion_pending, true, "only the activation ends the ingestion");
  });
}

Deno.test("seed submission: a job in another state or generation creates nothing", async () => {
  for (const [label, overrides, reason, recorded] of [
    ["an older generation", { dispatch_generation: 5 }, "stale_generation", 0],
    ["a dispatch that failed", { submission_dispatch_status: "failed" }, "not_dispatched", 0],
    ["an unfinished seed", { status: "running" }, "has not finished", 1],
    ["a seed without a commit", { result_sha: null }, "has not finished", 1]
  ] as const) {
    const world = setup({ job: job(overrides) });
    const result = await run(world);
    assertEquals([result.status, result.activated], ["failed", false], label);
    assertStringIncludes(result.reason!, reason, label);
    assertEquals([failures(world).length, world.ids()], [recorded, []], label);
  }
  assertEquals((await run(setup({ job: null }))).reason, "job_not_found");
});

for (const status of ["reserved", "dispatched", "dispatch_uncertain", "ingesting"]) {
  Deno.test(`seed submission: created while the dispatch is ${status}`, async () => {
    assertEquals((await run(setup({ job: job({ submission_dispatch_status: status }) }))).activated, true);
  });
}

Deno.test("seed submission: without the claim, no submission is removed or created", async () => {
  // An abandoned one that this request would replace.
  const left = submission({ ingestion_pending: true, created_at: minutesAgo(20) });
  for (const [reason, recorded] of [
    ["stale_generation", "failed"],
    ["not_dispatched", "failed"],
    ["recipients_changed", "failed"],
    ["claimed_by_another_request", "busy"]
  ]) {
    const world = setup({
      submissions: [{ ...left }],
      rpc: { seed_claim_push_direct_ingestion: () => ({ data: { ok: false, reason } }) }
    });
    if (recorded === "busy") await assertRejects(() => run(world), SeedSubmissionBusyError);
    else assertEquals(await run(world), { status: "failed", activated: false, reason });
    assertEquals([world.events, world.ids(), failures(world)], [["seed_claim_push_direct_ingestion"], [50], []]);
  }
});

Deno.test("seed submission: an instructor's retry before the insert leaves the new attempt alone", async () => {
  const lost = { code: "55000", details: "seed_claim_lost", message: "Another attempt has taken over" };
  const world = setup({ rpc: { create_push_direct_submission_row: () => ({ error: lost }) } });
  assertEquals(await run(world), { status: "failed", activated: false, reason: "stale_generation" });
  assertEquals(failures(world), []);
  const moved = setup({
    rpc: { create_push_direct_submission_row: () => ({ error: { ...lost, details: "recipients_changed" } }) }
  });
  assertEquals((await run(moved)).reason, "target_membership_changed");
});

Deno.test("seed submission: refused when the assignment has an autograder now", async () => {
  const world = setup({ hasAutograder: true });
  assertEquals((await run(world)).status, "failed");
  assertStringIncludes(String(failures(world)[0]), "has an autograder now");
  assertEquals(world.ids(), []);
});

Deno.test("seed submission: a repeated request for a completed job answers as before", async () => {
  const done = { submission_dispatch_status: "completed", resulting_submission_id: 60 };
  assertEquals(await run(setup({ job: job(done) })), {
    status: "completed",
    activated: true,
    submissionId: 60,
    reason: undefined
  });
  const superseded = setup({ job: job({ ...done, submission_dispatch_error: "superseded_by_newer_submission" }) });
  assertEquals((await run(superseded)).activated, false);
  assertEquals(superseded.events, []);
});

Deno.test("seed submission: a commit that already has a push-direct submission keeps it", async () => {
  const world = setup({ submissions: [submission({ is_active: true })] });
  assertEquals(await run(world), { status: "completed", activated: true, submissionId: 50, reason: "activated" });
  assertEquals(world.events, [
    "seed_claim_push_direct_ingestion",
    "push_direct_student_promotion_version",
    "head:github",
    "activate_seed_push_direct_submission"
  ]);
});

Deno.test("seed submission: an Actions submission of the same commit is not reused", async () => {
  const world = setup({ submissions: [submission({ run_number: 991, run_attempt: 1 })] });
  assertEquals((await run(world)).submissionId, 60);
});

Deno.test("seed submission: one that another request is still creating is left to it", async () => {
  const world = setup({ submissions: [submission({ ingestion_pending: true, created_at: minutesAgo(2) })] });
  await assertRejects(() => run(world), SeedSubmissionBusyError);
  assertEquals([failures(world), world.ids()], [[], [50]]);
  const raced = setup({ rpc: { create_push_direct_submission_row: () => ({ error: { code: "23505" } }) } });
  await assertRejects(() => run(raced), SeedSubmissionBusyError);
  assertEquals(failures(raced), []);
});

Deno.test(
  "seed submission: what an earlier request of a seed left is replaced at once, if Postgres lets it go",
  async () => {
    for (const seedJob of [JOB, 11]) {
      const left = { ingestion_pending: true, created_at: minutesAgo(1), seed_job_id: seedJob };
      const world = setup({ submissions: [submission(left)] });
      assertEquals((await run(world)).submissionId, 60);
      assertEquals(world.named("cleanup_failed_seed_push_direct_submission"), [
        {
          p_seed_job_id: seedJob,
          p_generation: GENERATION,
          p_claim_token: claimToken(world),
          p_submission_id: 50,
          p_error: undefined
        }
      ]);
      const held = setup({
        submissions: [submission(left)],
        rpc: {
          cleanup_failed_seed_push_direct_submission: () => ({
            data: { deleted: false, recorded: false, reason: "claim_lost" }
          })
        }
      });
      await assertRejects(() => run(held), SeedSubmissionBusyError);
      assertEquals([held.ids(), failures(held)], [[50], []]);
    }
  }
);

for (const [label, row, error] of [
  ["an abandoned submission", { ingestion_pending: true, created_at: minutesAgo(20) }, null],
  ["a late push's rejection", {}, "after_due_date"],
  ["an early finalization's rejection", {}, "finalized_early"],
  ["an empty push's rejection", {}, "empty_submission"]
] as const) {
  Deno.test(`seed submission: ${label} is replaced, since staff asked for this one`, async () => {
    const world = setup({
      submissions: [submission(row)],
      errors: error ? [{ submission_id: 50, data: { error_type: error } }] : []
    });
    assertEquals(await run(world), { status: "completed", activated: true, submissionId: 60, reason: "activated" });
    assertEquals(world.ids(), [60]);
    // In one transaction that checks the claim, and the files only once it has committed.
    assertEquals(world.named("seed_retire_stale_push_direct_submission"), [
      { p_seed_job_id: JOB, p_generation: GENERATION, p_claim_token: claimToken(world), p_submission_id: 50 }
    ]);
    assertEquals(world.events.slice(0, 4), [
      "seed_claim_push_direct_ingestion",
      "seed_retire_stale_push_direct_submission",
      "remove files",
      "create_push_direct_submission_row"
    ]);
    assertEquals(world.removedFiles, ["classes/10/a.bin"]);
  });
}

for (const [reason, status, recorded] of [
  ["claim_lost", "failed", []],
  ["stale_generation", "failed", []],
  ["not_dispatched", "failed", []],
  ["recipients_changed", "failed", ["target_membership_changed"]],
  ["ingestion_in_progress", "busy", []],
  ["submission_active", "failed", ["never finished or was rejected"]],
  ["submission_finished", "failed", ["can't be replaced"]]
] as const) {
  Deno.test(`seed submission: ${reason} between the lookup and the retirement changes no row and no file`, async () => {
    const world = setup({
      submissions: [submission({ ingestion_pending: true, created_at: minutesAgo(20) })],
      rpc: { seed_retire_stale_push_direct_submission: () => ({ data: { ok: false, reason } }) }
    });
    const before = structuredClone(world.tables);
    if (status === "busy") await assertRejects(() => run(world), SeedSubmissionBusyError);
    else assertEquals((await run(world)).status, status);
    assertEquals([world.tables, world.removedFiles], [before, []]);
    assertEquals(world.named("create_push_direct_submission_row"), []);
    assertEquals(failures(world).length, recorded.length);
    recorded.forEach((text, i) => assertStringIncludes(String(failures(world)[i]), text));
  });
}

for (const [label, row, error, reason] of [
  ["an oversized rejection", {}, "submission_too_large", "too large"],
  ["a #NOT-GRADED submission", { is_not_graded: true }, null, "#NOT-GRADED"]
] as const) {
  Deno.test(`seed submission: ${label} of the commit fails the job and stays`, async () => {
    const world = setup({
      submissions: [submission(row)],
      errors: error ? [{ submission_id: 50, data: { error_type: error } }] : []
    });
    assertEquals((await run(world)).status, "failed");
    assertStringIncludes(String(failures(world)[0]), reason);
    assertEquals(world.ids(), [50]);
  });
}

for (const [label, error, reason] of [
  ["an oversized repository", new SubmissionTooLargeError("download", 500, 120), "too large"],
  ["an unreadable archive", new Error("FILE_ENDED"), "archive could not be read"],
  ["a missing commit", Object.assign(new Error("Not Found"), { status: 404 }), "could not be found"]
] as const) {
  Deno.test(`seed submission: ${label} deletes the row and fails the job`, async () => {
    const world = setup();
    assertEquals((await run(world, { ingest: () => Promise.reject(error) })).status, "failed");
    assertStringIncludes(String(failures(world)[0]), reason);
    assertEquals(world.ids(), []);
    assertEquals(world.named("activate_seed_push_direct_submission"), []);
  });
}

Deno.test("seed submission: a download that may work later deletes the row and doesn't fail the job", async () => {
  const world = setup();
  const down = Object.assign(new Error("Bad Gateway"), { status: 502 });
  await assertRejects(() => run(world, { ingest: () => Promise.reject(down) }), Error, "Bad Gateway");
  assertEquals([failures(world), world.ids()], [[], []]);
});

Deno.test("seed submission: the student's older submission stays active after they pushed back to it", async () => {
  const back = submission({ id: 40, sha: OTHER, is_active: true, created_at: minutesAgo(90) });
  const world = setup({ submissions: [back] });
  assertEquals(await run(world, { head: OTHER }), {
    status: "completed",
    activated: false,
    submissionId: 60,
    reason: "superseded_by_newer_submission"
  });
  assertEquals(failures(world), [], "leaving the student's work active is a success");
});

Deno.test(
  "seed submission: activated although the branch moved, when the newer push is no active submission",
  async () => {
    for (const active of [
      // A late push that was rejected left the older submission active.
      submission({ id: 40, sha: "c".repeat(40), is_active: true }),
      // Another seed's, which the student didn't go back to.
      submission({ id: 40, sha: OTHER, is_active: true, seed_job_id: 11 })
    ]) {
      const world = setup({ submissions: [active] });
      assertEquals((await run(world, { head: OTHER })).activated, true);
      // Postgres still decides about anything newer, from the version read before the head.
      assertEquals(world.named("activate_seed_push_direct_submission")[0].p_expected_promotion_version, 3);
    }
  }
);

Deno.test(
  "seed submission: an earlier seed's submission stays active once the student has gone back to it",
  async () => {
    const seedA = submission({ id: 40, sha: OTHER, is_active: true, seed_job_id: 11, created_at: minutesAgo(90) });
    for (const [label, studentPromotedAt, head, activated] of [
      ["after this seed was ordered", minutesAgo(5), OTHER, false],
      ["after it, and the head is unknown", minutesAgo(5), null, false],
      ["before this seed was ordered", minutesAgo(45), OTHER, true],
      ["after it, but the branch is at another commit", minutesAgo(5), "c".repeat(40), true]
    ] as const) {
      const world = setup({ submissions: [{ ...seedA }], studentPromotedAt });
      const result = await run(world, { head });
      assertEquals([result.status, result.activated], ["completed", activated], label);
      if (!activated) assertEquals(result.reason, "superseded_by_newer_submission", label);
    }
  }
);

Deno.test("seed submission: A is active, B is ingested, and the student force-pushes back to A meanwhile", async () => {
  const seedA = submission({ id: 40, sha: OTHER, is_active: true, seed_job_id: 11, created_at: minutesAgo(90) });
  const world = setup({
    submissions: [seedA],
    rpc: {
      calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }),
      // What the two real functions do. Only a recorded choice says that B may not replace A.
      promote_push_direct_submission: () => {
        world.tables.push_direct_promotion_versions = [
          { assignment_id: 100, submitter: "g7", student_promoted_at: new Date().toISOString() }
        ];
        return { data: "promoted" };
      },
      activate_seed_push_direct_submission: (args) => {
        const activated = (args.p_expected_promotion_version as number) >= 3;
        world.tables.submissions.forEach((s) => {
          s.is_active = activated ? s.id === args.p_submission_id : s.is_active;
        });
        const reason = activated ? "activated" : "superseded_by_newer_submission";
        return { data: { ok: true, activated, reason, submission_id: args.p_submission_id } };
      }
    }
  });
  const result = await run(world, { head: OTHER, ingest: () => pushBack(world, OTHER) });
  assertEquals(
    world.named("promote_push_direct_submission").map((a) => a.p_submission_id),
    [40]
  );
  assertEquals(
    [result.status, result.activated, result.reason],
    ["completed", false, "superseded_by_newer_submission"]
  );
  assertEquals(
    world.tables.submissions.map((s) => [s.id, s.is_active]),
    [
      [40, true],
      [60, false]
    ]
  );
});

Deno.test("seed submission: an unknown branch head never lets a seed replace a student's submission", async () => {
  const own = setup({ submissions: [submission({ id: 40, sha: OTHER, is_active: true })] });
  assertEquals((await run(own, { head: null })).activated, false);
  // Another seed's, or none at all.
  for (const submissions of [[submission({ id: 40, sha: OTHER, is_active: true, seed_job_id: 11 })], []]) {
    assertEquals((await run(setup({ submissions }), { head: null })).activated, true);
  }
});

for (const [reason, recorded] of [
  // Postgres records this one when it refuses.
  ["recipients_changed", ["target_membership_changed"]],
  ["rejected_or_empty", ["The repository has no files to submit"]],
  // Another attempt has the job. Its outcome is its own.
  ["stale_generation", []],
  ["not_dispatched", []],
  ["claim_lost", []]
] as const) {
  Deno.test(`seed submission: an activation refused with ${reason} cleans up under the claim`, async () => {
    const answer = { ok: false, activated: false, reason, submission_id: 60 };
    const world = setup({ rpc: { activate_seed_push_direct_submission: () => ({ data: answer }) } });
    const result = await run(world);
    assertEquals([result.status, result.activated], ["failed", false]);
    assertEquals(failures(world), [...recorded]);
    const [cleanup] = world.named("cleanup_failed_seed_push_direct_submission");
    assertEquals([cleanup.p_generation, cleanup.p_claim_token], [GENERATION, claimToken(world)]);
    assertEquals(world.ids(), []);
  });
}

Deno.test("seed submission: a retry that took the row over between the refusal and the cleanup keeps it", async () => {
  const world = setup({
    rpc: {
      activate_seed_push_direct_submission: () => ({
        data: { ok: false, activated: false, reason: "stale_generation" }
      }),
      cleanup_failed_seed_push_direct_submission: () => ({
        data: { deleted: false, recorded: false, reason: "claim_lost" }
      })
    }
  });
  assertEquals((await run(world)).reason, "stale_generation");
  // Nothing deletes it outside that one transaction.
  assertEquals([world.ids(), failures(world)], [[60], []]);
});

Deno.test("seed submission: a failed cleanup still records why the ingestion failed", async () => {
  const world = setup({
    rpc: { cleanup_failed_seed_push_direct_submission: () => ({ error: new Error("deadlock") }) }
  });
  const missing = Object.assign(new Error("Not Found"), { status: 404 });
  assertEquals((await run(world, { ingest: () => Promise.reject(missing) })).status, "failed");
  assertStringIncludes(String(world.named("seed_mark_grading_dispatch_outcome")[0].p_error), "could not be found");
});

Deno.test(
  "seed submission: a database error during the activation keeps the finished row and fails nothing",
  async () => {
    const world = setup({ rpc: { activate_seed_push_direct_submission: () => ({ error: new Error("deadlock") }) } });
    await assertRejects(() => run(world), Error, "deadlock");
    assertEquals([failures(world), world.ids()], [[], [60]]);
  }
);

// ---------------------------------------------------------------------------------------------
// An ordinary force-push back to a recorded commit
// ---------------------------------------------------------------------------------------------

/** An ordinary push of the student's, whose commit is the branch head. */
function pushBack(
  world: World,
  sha: string,
  getHeadSha = () => Promise.resolve<string | undefined>(sha),
  event: { pushedAt: Date | null; eventId: string | null } = { pushedAt: null, eventId: null }
) {
  const push = {
    provider: "github" as const,
    repoName: world.tables.repositories[0].repository as string,
    sha,
    headCommitMessage: "back",
    ...event,
    getHeadSha
  };
  return createPushDirectSubmission(world.client, push, world.tables.repositories[0] as never, {
    allowNotGradedSubmissions: false,
    permitEmptySubmissions: false,
    lateTokenPolicy: { maxLateTokens: 0, requireTokensBeforeDueDate: false, classLateTokensPerStudent: 0 },
    scope: new Sentry.Scope()
  });
}

/**
 * A push whose webhook has read the version, and waits for the branch head. `finish` answers with the pushed commit, and
 * `laterHead` if it asks again.
 */
async function heldPush(world: World, sha: string, event: { pushedAt: Date | null; eventId: string | null }) {
  const isReady = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  let later = sha;
  let checks = 0;
  const done = pushBack(
    world,
    sha,
    async () => {
      if (checks++ > 0) return later;
      isReady.resolve();
      await answer.promise;
      return sha;
    },
    event
  );
  await isReady.promise;
  const finish = (laterHead = sha) => {
    later = laterHead;
    answer.resolve();
    return done;
  };
  return { finish };
}

/** The version that each call of create_push_direct_submission_row passed. */
const createdVersions = (world: World) =>
  world.named("create_push_direct_submission_row").map((args) => args.p_expected_promotion_version);

function promotion(outcomes: string[], heads: string[]) {
  const world = setup({
    submissions: [submission()],
    rpc: {
      calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }),
      promote_push_direct_submission: (_args, n) => ({ data: outcomes[n] }),
      push_direct_promotion_version: (_args, n) => ({ data: 3 + n })
    }
  });
  const reads = [...heads];
  const done = pushBack(world, SHA, () => Promise.resolve(reads.shift()));
  return done.then(() => world.named("promote_push_direct_submission").map((a) => a.p_expected_promotion_version));
}

Deno.test("promotion: one that a seed's activation overtook is tried again with the new version", async () => {
  assertEquals(await promotion(["superseded", "promoted"], [SHA, SHA]), [3, 4]);
});

Deno.test("promotion: not tried again once the branch has moved, nor more than twice", async () => {
  assertEquals(await promotion(["superseded", "promoted"], [SHA, OTHER]), [3]);
  assertEquals(await promotion(["superseded", "superseded", "promoted"], [SHA, SHA, SHA]), [3, 4]);
  assertEquals(await promotion(["archived_group"], [SHA]), [3]);
});

Deno.test(
  "promotion: a push to an active submission is recorded if a seed made it or the push has an id, in time",
  async () => {
    const unstamped = `unstamped:${OTHER}:${SHA}:time`;
    const stamped = `${OTHER}:${SHA}:time`;
    for (const [label, row, due, head, calls, eventId = null] of [
      ["a seed's submission", { seed_job_id: 11 }, "2099-01-01T00:00:00Z", SHA, 1],
      ["an unstamped push", {}, "2099-01-01T00:00:00Z", SHA, 1, unstamped],
      ["an unstamped push, after the due date", {}, "2020-01-01T00:00:00Z", SHA, 0, unstamped],
      ["an unstamped push, when the branch has moved on", {}, "2099-01-01T00:00:00Z", OTHER, 0, unstamped],
      ["a stamped push", {}, "2099-01-01T00:00:00Z", SHA, 1, stamped],
      ["a stamped push, after the due date", {}, "2020-01-01T00:00:00Z", SHA, 0, stamped],
      ["a stamped push, when the branch has moved on", {}, "2099-01-01T00:00:00Z", OTHER, 0, stamped],
      ["a push without an id", {}, "2099-01-01T00:00:00Z", SHA, 0],
      ["a seed's, after the due date", { seed_job_id: 11 }, "2020-01-01T00:00:00Z", SHA, 0],
      ["a seed's, when the branch has moved on", { seed_job_id: 11 }, "2099-01-01T00:00:00Z", OTHER, 0]
    ] as const) {
      const world = setup({
        submissions: [submission({ is_active: true, ...row })],
        rpc: {
          calculate_final_due_date: () => ({ data: due }),
          promote_push_direct_submission: () => ({ data: "promoted" })
        }
      });
      await pushBack(world, SHA, () => Promise.resolve(head), { pushedAt: null, eventId });
      assertEquals(world.named("promote_push_direct_submission").length, calls, label);
      assertEquals(world.tables.submissions[0].is_active, true, label);
    }
  }
);

Deno.test("promotion: a push to the submission that staff chose can't undo their next choice", async () => {
  // The branch is at A, and staff chose B by hand.
  const a = submission({ id: 40, sha: OTHER, is_active: false });
  const b = submission({ id: 41, sha: SHA, is_active: true });
  const recorded = new Set<unknown>();
  const answers: string[] = [];
  const world = setup({
    submissions: [a, b],
    rpc: {
      calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }),
      // As the real function.
      promote_push_direct_submission: (args) => {
        answers.push(recorded.has(args.p_push_event_id) ? "duplicate" : "promoted");
        if (answers.at(-1) === "promoted") {
          recorded.add(args.p_push_event_id);
          activate(Number(args.p_submission_id));
        }
        return { data: answers.at(-1) };
      }
    }
  });
  const activate = (id: number) => world.tables.submissions.forEach((row) => (row.is_active = row.id === id));
  const active = () => world.tables.submissions.filter((row) => row.is_active).map((row) => row.id);
  const event = { pushedAt: new Date(minutesAgo(5)), eventId: `${OTHER}:${SHA}:time` };
  await pushBack(world, SHA, undefined, event);
  assertEquals([answers, active()], [["promoted"], [41]]);
  activate(40);
  await pushBack(world, SHA, undefined, event);
  assertEquals([answers, active()], [["promoted", "duplicate"], [40]]);
});

/**
 * A world whose promotion functions decide as the real ones do, without the locks. `meanwhile` runs once the first
 * push's submission was looked up, before its delivery has the answer, or right after a promotion version was read.
 */
function promotionWorld(
  submissions: Row[],
  meanwhile: { lookedUp?: () => void | Promise<void>; versionRead?: () => void } = {}
) {
  const state = {
    version: 0,
    studentVersion: 0,
    /** Each recorded `unstamped:` push, and the version that recording it produced. */
    unstampedEvents: {} as Record<string, number>,
    eventIds: [] as string[],
    lastManuallySelected: null as unknown,
    lastManuallySelectedAt: null as string | null,
    /** Each noted push, and the version that noting it produced. */
    recordOnlyEvents: {} as Record<string, number>
  };
  const isStamped = (id: string) => !id.startsWith("unstamped:");
  const forgetChoiceByHand = () => Object.assign(state, { lastManuallySelected: null, lastManuallySelectedAt: null });
  const isRecorded = (id: string) => (isStamped(id) ? state.eventIds.includes(id) : id in state.unstampedEvents);
  // The push's own note, and the unstamped notes and records of pushes to other commits that its webhook could know of
  // when it checked the head.
  const forgetLeft = (eventId: string | null, sha: unknown, readVersion: number) => {
    for (const events of [state.recordOnlyEvents, state.unstampedEvents]) {
      for (const [id, version] of Object.entries(events)) {
        const isLeft = !isStamped(id) && id.split(":")[2] !== sha && version <= readVersion;
        if (isLeft || (id === eventId && events === state.recordOnlyEvents)) delete events[id];
      }
    }
  };
  const record = (eventId: string | null, sha: unknown, readVersion: number) => {
    state.version++;
    forgetLeft(eventId, sha, readVersion);
    if (eventId && isStamped(eventId)) state.eventIds = [...state.eventIds.filter((id) => id !== eventId), eventId];
    else if (eventId) state.unstampedEvents[eventId] = state.version;
  };
  const answers: string[] = [];
  const choose = (at: string) => {
    world.tables.push_direct_promotion_versions[0].student_promoted_at = at;
  };
  const promotedAt = () => (world.tables.push_direct_promotion_versions[0]?.student_promoted_at as string) ?? null;
  const activate = (id: unknown) => world.tables.submissions.forEach((row) => (row.is_active = row.id === id));
  const promote = (args: Row) => {
    const eventId = (args.p_push_event_id as string | undefined) ?? null;
    const row = world.tables.submissions.find((s) => s.id === args.p_submission_id)!;
    if (eventId && isRecorded(eventId)) {
      forgetLeft(eventId, row.sha, args.p_expected_promotion_version as number);
      return "duplicate";
    }
    if (args.p_expected_promotion_version !== state.version) return "superseded";
    const isNewer = (s: Row) => Number(s.id) > Number(args.p_newer_than_submission_id) && s !== row;
    if (world.tables.submissions.some(isNewer)) return "superseded";
    const activeId = world.tables.submissions.find((s) => s.is_active)?.id ?? null;
    const isChosenByHand = activeId !== null && activeId === state.lastManuallySelected;
    const isOlderThanChoice =
      !row.is_active &&
      isChosenByHand &&
      args.p_pushed_at !== undefined &&
      String(args.p_pushed_at) < state.lastManuallySelectedAt!;
    const isRecordOnly =
      args.p_record_only || (eventId !== null && eventId in state.recordOnlyEvents) || isOlderThanChoice;
    const shouldActivate = !isRecordOnly || (!row.is_active && !isChosenByHand);
    const isPushToActive = row.is_active === true && row.seed_job_id === null && eventId !== null;
    const isChoice = shouldActivate ? !isPushToActive : row.is_active === true && row.seed_job_id !== null;
    const isActivated = shouldActivate && !row.is_active;
    if (isActivated) {
      activate(row.id);
      forgetChoiceByHand();
    }
    const at = (args.p_pushed_at as string | undefined) ?? new Date().toISOString();
    const isNewest = at >= (promotedAt() ?? "");
    if (isPushToActive || (isChoice && isNewest)) state.studentVersion++;
    if (isChoice && isNewest) choose(at);
    record(eventId, row.sha, args.p_expected_promotion_version as number);
    return "promoted";
  };
  const world = setup({
    submissions,
    rpc: {
      calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }),
      push_direct_promotion_version: () => {
        const data = state.version;
        meanwhile.versionRead?.();
        return { data };
      },
      push_direct_student_promotion_version: () => ({ data: state.studentVersion }),
      lookup_push_direct_submission_for_event: (args) => {
        const [row] = world.findPushed(args);
        if (!row) return { data: [] };
        const eventId = args.p_push_event_id as string | undefined;
        const isRejected = world.tables.workflow_run_error.some((e) => e.submission_id === row.id);
        if (
          args.p_record_intent &&
          eventId &&
          row.is_active &&
          !row.ingestion_pending &&
          !row.is_staged &&
          !isRejected
        ) {
          if (!isRecorded(eventId) && !(eventId in state.recordOnlyEvents)) {
            state.recordOnlyEvents[eventId] = ++state.version;
          }
        }
        return { data: [{ ...row }] };
      },
      create_push_direct_submission_row: (args) => {
        const id = Math.max(...world.tables.submissions.map((row) => Number(row.id))) + 1;
        const isTaken = world.findPushed(args).length > 0;
        if (args.p_seed_job_id) {
          if (isTaken) return { error: { code: "23505" } };
          // Inactive, and no push.
          const seeded = { sha: args.p_sha, ingestion_pending: true, seed_job_id: args.p_seed_job_id };
          world.tables.submissions.push(submission({ id: 60, ...seeded }));
          return { data: 60 };
        }
        const { p_sha, p_push_event_id, p_expected_promotion_version: readVersion } = args;
        // Nothing is written. The caller reads the version and the head again.
        if (readVersion !== undefined && readVersion !== state.version) return { data: -1 };
        if (isTaken) {
          // Another delivery was first. No submission changes. An unstamped push is recorded only if another one to this
          // commit still is, and the version stays.
          const eventId = (p_push_event_id as string | undefined) ?? null;
          const stampedId = eventId && isStamped(eventId) ? eventId : null;
          forgetLeft(stampedId, p_sha, (readVersion as number | undefined) ?? Infinity);
          if (stampedId) state.eventIds = [...state.eventIds.filter((id) => id !== stampedId), stampedId];
          const current = Object.entries(state.unstampedEvents).filter(([id]) => id.split(":")[2] === p_sha);
          if (eventId && !stampedId && current.length > 0 && !isRecorded(eventId)) {
            const versions = current.map(([, version]) => version);
            state.unstampedEvents[eventId] = Math.max(...versions, (readVersion as number | undefined) ?? 0);
          }
          return { data: 0 };
        }
        pushCreates(id, p_sha as string, p_push_event_id as string, readVersion as number | undefined, {
          repository: args.p_repository,
          ingestion_pending: true
        });
        return { data: id };
      },
      promote_push_direct_submission: (args) => {
        answers.push(promote(args));
        return { data: answers.at(-1) };
      },
      activate_seed_push_direct_submission: (args) => {
        const orderedAt = world.tables.repository_seed_jobs[0].seed_ordered_at as string;
        const activated =
          state.studentVersion <= (args.p_expected_promotion_version as number) && !((promotedAt() ?? "") > orderedAt);
        if (activated) seedActivates(args.p_submission_id);
        const reason = activated ? "activated" : "superseded_by_newer_submission";
        return { data: { ok: true, activated, reason, submission_id: args.p_submission_id } };
      }
    }
  });
  world.tables.push_direct_promotion_versions = [
    {
      assignment_id: 100,
      submitter: "g7",
      student_promoted_at: null,
      get version() {
        return state.version;
      }
    }
  ];
  const { rpc } = world.client as unknown as { rpc: (name: string, args: Row) => Promise<unknown> };
  let isLookedUp = false;
  Object.assign(world.client, {
    rpc: async (name: string, args: Row) => {
      const answer = await rpc(name, args);
      if (name === "lookup_push_direct_submission_for_event" && !isLookedUp) {
        isLookedUp = true;
        await meanwhile.lookedUp?.();
      }
      return answer;
    }
  });
  const seedActivates = (id: unknown) => {
    activate(id);
    state.version++;
    forgetChoiceByHand();
  };
  // create_push_direct_submission_row, for the webhook of another push: it records the push, but no choice.
  const pushCreates = (id: number, sha: string, eventId: string, readVersion = Infinity, overrides: Row = {}) => {
    world.tables.submissions.push(submission({ id, sha, ...overrides }));
    activate(id);
    forgetChoiceByHand();
    record(eventId, sha, readVersion);
  };
  // submission_set_active leaves the version.
  const selectByHand = (id: number) => {
    activate(id);
    const at = new Date().toISOString();
    Object.assign(state, { lastManuallySelected: id, lastManuallySelectedAt: at });
    state.studentVersion++;
    choose(at);
  };
  const active = () => world.tables.submissions.filter((row) => row.is_active).map((row) => row.id);
  return { world, state, answers, active, selectByHand, seedActivates, pushCreates, promotedAt };
}

/** Whether the push was recorded and its id still counts. */
const wasRecorded = (state: { eventIds: string[]; unstampedEvents: Record<string, number> }, id: string) =>
  state.eventIds.includes(id) || id in state.unstampedEvents;
const noted = (state: { recordOnlyEvents: Record<string, number> }) => Object.keys(state.recordOnlyEvents);

const pushIds = [
  ["stamped", `${SHA}:${OTHER}:time`],
  ["unstamped", `unstamped:${SHA}:${OTHER}:time`]
] as const;

for (const [kind, eventId] of pushIds) {
  for (const seedJobId of [null, 11]) {
    const whose = seedJobId === null ? "the student's own" : "a seed's";
    const event = { pushedAt: null, eventId };
    const a = () => submission({ id: 40, sha: OTHER, is_active: true, seed_job_id: seedJobId });
    const b = () => submission({ id: 41, sha: "c".repeat(40) });

    Deno.test(
      `promotion: what staff choose during the head check of a push to active A stays (${whose}, ${kind})`,
      async () => {
        const { world, state, answers, active, selectByHand, promotedAt } = promotionWorld([a(), b()]);
        let chosen: unknown;
        const headCheck = () => {
          selectByHand(41);
          chosen = [promotedAt(), state.studentVersion];
          return Promise.resolve(OTHER);
        };
        await pushBack(world, OTHER, headCheck, event);
        assertEquals(world.named("promote_push_direct_submission")[0].p_record_only, true);
        assertEquals([answers, active()], [["promoted"], [41]]);
        assertEquals([promotedAt(), state.studentVersion], chosen, "the last choice is that of staff");

        // Finds A inactive, so it asks for a promotion.
        await pushBack(world, OTHER, undefined, event);
        assertEquals(world.named("promote_push_direct_submission")[1].p_record_only, false);
        assertEquals([answers, active()], [["promoted", "duplicate"], [41]]);
      }
    );

    Deno.test(
      `promotion: active A that a seed replaces meanwhile is activated again if the branch is at A (${whose}, ${kind})`,
      async () => {
        // Before the version is read.
        const early = promotionWorld([a(), b()], { lookedUp: () => early.seedActivates(41) });
        await pushBack(early.world, OTHER, undefined, event);
        assertEquals([early.answers, early.active()], [["promoted"], [40]]);
        assertEquals(early.world.named("promote_push_direct_submission")[0].p_record_only, true);

        // After it, so that the first attempt is refused.
        const late = promotionWorld([a(), b()]);
        let checks = 0;
        const headCheck = () => {
          if (checks++ === 0) late.seedActivates(41);
          return Promise.resolve(OTHER);
        };
        await pushBack(late.world, OTHER, headCheck, event);
        assertEquals([late.answers, late.active()], [["superseded", "promoted"], [40]]);
        assertEquals(
          late.world.named("promote_push_direct_submission").map((args) => args.p_record_only),
          [true, true]
        );
        assertEquals(late.state.lastManuallySelected, null);
      }
    );

    // B's webhook checks the branch head, then the student goes back to A. D1, the first delivery of that push, finds A
    // active, and staff choose B. Then B's webhook continues, and D2, another delivery of the push to A, overtakes D1.
    Deno.test(
      `promotion: a delayed push to B doesn't remove the note of a newer one to A (${whose}, ${kind})`,
      async () => {
        const bSha = b().sha as string;
        const bEvent = { pushedAt: null, eventId: kind === "stamped" ? "a:b:t1" : `unstamped:a:${bSha}:t` };
        const { world, state, answers, active, selectByHand } = promotionWorld([a(), b()]);
        const d1Ready = Promise.withResolvers<void>();
        const d1Continues = Promise.withResolvers<void>();
        let d1: Promise<void> | undefined;
        let branch = bSha;
        const headOfB = async () => {
          const head = branch;
          if (!d1) {
            assertEquals(state.version, 0);
            branch = OTHER;
            const headOfA = async () => {
              d1Ready.resolve();
              await d1Continues.promise;
              return branch;
            };
            d1 = pushBack(world, OTHER, headOfA, event);
            await d1Ready.promise;
            assertEquals([noted(state), state.version], [[eventId], 1]);
            selectByHand(41);
          }
          return head;
        };
        await pushBack(world, bSha, headOfB, bEvent);
        // Refused, and the second head check finds the branch at A.
        assertEquals([answers, active(), noted(state)], [["superseded"], [41], [eventId]]);

        await pushBack(world, OTHER, undefined, event);
        assertEquals([answers, active(), noted(state)], [["superseded", "promoted"], [41], []]);
        d1Continues.resolve();
        await d1;
        assertEquals([answers, active()], [["superseded", "promoted", "duplicate"], [41]]);
        assertEquals([state.lastManuallySelected, wasRecorded(state, eventId)], [41, true]);
        assertEquals(
          world.named("promote_push_direct_submission").map((args) => args.p_record_only),
          [false, false, true]
        );
      }
    );

    // D1 notes the push to A, and the branch moves to B before it checks the head. Staff choose B, so the webhook of the
    // push to B finds B active already. Then the student goes back to A, which without a time has the id of the first push.
    Deno.test(
      `promotion: the push back to A counts after one to B that staff had activated before (${whose}, ${kind})`,
      async () => {
        const { world, state, answers, active, selectByHand } = promotionWorld([a(), b()]);
        const bSha = b().sha as string;
        const bEvent = { pushedAt: null, eventId: kind === "stamped" ? "a:b:t1" : `unstamped:a:${bSha}:t` };
        await pushBack(world, OTHER, () => Promise.resolve(bSha), event);
        assertEquals([answers, state.recordOnlyEvents], [[], { [eventId]: 1 }]);
        selectByHand(41);

        await pushBack(world, bSha, undefined, bEvent);
        const [recorded] = world.named("promote_push_direct_submission");
        assertEquals([recorded.p_expected_promotion_version, recorded.p_record_only], [2, true]);
        // A stamped id names one push only, so its note can stay.
        assertEquals([answers, active(), noted(state)], [["promoted"], [41], kind === "stamped" ? [eventId] : []]);

        const again = { pushedAt: null, eventId: kind === "stamped" ? `${SHA}:${OTHER}:later` : eventId };
        await pushBack(world, OTHER, undefined, again);
        assertEquals([answers, active()], [["promoted", "promoted"], [40]]);
        await pushBack(world, OTHER, undefined, again);
        assertEquals([answers.at(-1), active()], ["duplicate", [40]]);
      }
    );

    // B's webhook creates B's submission. The student goes back to A after the webhook's head check, or before it reads
    // the version.
    for (const isDelayed of [true, false]) {
      const what = isDelayed
        ? "a delayed push to B is refused and keeps"
        : "a push that creates B after the note removes";
      Deno.test(`promotion: ${what} the unstamped note of one to A (${whose}, ${kind})`, async () => {
        const mock = Deno.env.get("E2E_MOCK_GITHUB");
        Deno.env.set("E2E_MOCK_GITHUB", "true");
        try {
          const repository = `${END_TO_END_REPO_PREFIX}-alex`;
          const bSha = "d".repeat(40);
          const bEvent = { pushedAt: null, eventId: kind === "stamped" ? "a:b:t1" : `unstamped:a:${bSha}:t` };
          // C is submission 41.
          const { world, state, answers, active, selectByHand } = promotionWorld([
            { ...a(), repository },
            { ...b(), repository }
          ]);
          world.tables.repositories[0].repository = repository;
          const create = () => world.named("create_push_direct_submission_row")[0];

          if (!isDelayed) {
            await pushBack(world, OTHER, () => Promise.resolve(bSha), event);
            assertEquals(state.recordOnlyEvents, { [eventId]: 1 });
            await pushBack(world, bSha, undefined, bEvent);
            assertEquals([create().p_expected_promotion_version, active()], [1, [42]]);
            assertEquals(noted(state), kind === "stamped" ? [eventId] : []);
            if (kind === "stamped") return;
            selectByHand(41);
            await pushBack(world, OTHER, undefined, event);
            assertEquals([answers, active()], [["promoted"], [40]]);
            return;
          }

          const d1Ready = Promise.withResolvers<void>();
          const d1Continues = Promise.withResolvers<void>();
          let d1: Promise<void> | undefined;
          const headOfB = async () => {
            // Tries again, and finds the branch at A.
            if (d1) return OTHER;
            const headOfA = async () => {
              d1Ready.resolve();
              await d1Continues.promise;
              return OTHER;
            };
            d1 = pushBack(world, OTHER, headOfA, event);
            await d1Ready.promise;
            assertEquals([active(), state.recordOnlyEvents], [[40], { [eventId]: 1 }]);
            return bSha;
          };
          await pushBack(world, bSha, headOfB, bEvent);
          assertEquals([createdVersions(world), active()], [[0], [40]]);
          assertEquals(state.recordOnlyEvents, { [eventId]: 1 });

          selectByHand(41);
          await pushBack(world, OTHER, undefined, event);
          assertEquals([answers, active(), noted(state)], [["promoted"], [41], []]);
          d1Continues.resolve();
          await d1;
          // D1 reads the version after D2 was recorded.
          assertEquals([answers, active()], [["promoted", "duplicate"], [41]]);
        } finally {
          if (mock === undefined) Deno.env.delete("E2E_MOCK_GITHUB");
          else Deno.env.set("E2E_MOCK_GITHUB", mock);
        }
      });
    }

    Deno.test(
      `promotion: a delivery that overtakes the first right after its lookup leaves what staff chose (${whose}, ${kind})`,
      async () => {
        const overtaken = promotionWorld([a(), b()], {
          lookedUp: async () => {
            const { world, state, answers, active, selectByHand } = overtaken;
            assertEquals([noted(state), active()], [[eventId], [40]], "noted by the lookup itself");
            selectByHand(41);
            await pushBack(world, OTHER, undefined, event);
            assertEquals([answers, active(), noted(state)], [["promoted"], [41], []]);
          }
        });
        await pushBack(overtaken.world, OTHER, undefined, event);
        assertEquals([overtaken.answers, overtaken.active()], [["promoted", "duplicate"], [41]]);
        assertEquals([overtaken.state.lastManuallySelected, wasRecorded(overtaken.state, eventId)], [41, true]);
        assertEquals(
          overtaken.world.named("promote_push_direct_submission").map((args) => args.p_record_only),
          [false, true]
        );
      }
    );

    Deno.test(`promotion: a push whose submission is no longer active notes nothing (${whose}, ${kind})`, async () => {
      const { world, state, selectByHand } = promotionWorld([a(), b()]);
      selectByHand(41);
      await pushBack(world, OTHER, () => Promise.resolve(SHA), event);
      assertEquals([noted(state), state.version], [[], 0]);
    });

    Deno.test(`promotion: a push is noted once, and a late one is not (${whose}, ${kind})`, async () => {
      const { world, state } = promotionWorld([a(), b()]);
      for (let delivery = 0; delivery < 2; delivery++) {
        await pushBack(world, OTHER, () => Promise.resolve(SHA), event);
        assertEquals([noted(state), state.version], [[eventId], 1]);
      }
      // The due date is in 2099.
      await pushBack(world, OTHER, undefined, { pushedAt: new Date("2100-01-01"), eventId: "x:a:late" });
      assertEquals([noted(state), state.version], [[eventId], 1]);
      assertEquals(
        world.named("lookup_push_direct_submission_for_event").map((args) => args.p_record_intent),
        [true, true, false]
      );
    });

    Deno.test(
      `promotion: a second delivery that overtakes the one that found A active leaves what staff chose (${whose}, ${kind})`,
      async () => {
        const { world, state, answers, active, selectByHand } = promotionWorld([a(), b()]);
        // The second delivery runs during the head check of the first. It has no time that says it is older.
        const headCheck = async () => {
          assertEquals([noted(state), active()], [[eventId], [40]], "noted before the head is checked");
          selectByHand(41);
          await pushBack(world, OTHER, undefined, event);
          assertEquals([answers, active(), noted(state)], [["promoted"], [41], []]);
          return OTHER;
        };
        await pushBack(world, OTHER, headCheck, event);
        assertEquals([answers, active()], [["promoted", "duplicate"], [41]]);
        assertEquals([state.lastManuallySelected, wasRecorded(state, eventId), state.studentVersion], [41, true, 1]);
        assertEquals(
          world.named("promote_push_direct_submission").map((args) => args.p_record_only),
          [false, true]
        );
      }
    );

    Deno.test(`promotion: a push made before staff chose B doesn't undo that (${whose}, ${kind})`, async () => {
      const { world, state, answers, active, selectByHand } = promotionWorld([a(), b()]);
      selectByHand(41);
      const old = { pushedAt: new Date(minutesAgo(5)), eventId };
      await pushBack(world, OTHER, undefined, old);
      assertEquals([answers, active(), wasRecorded(state, eventId)], [["promoted"], [41], true]);
      assertEquals(noted(state), []);
      await pushBack(world, OTHER, undefined, old);
      assertEquals([answers, active()], [["promoted", "duplicate"], [41]]);

      // One made since does.
      await pushBack(world, OTHER, undefined, { pushedAt: new Date(Date.now() + 60_000), eventId: "x:a:later" });
      assertEquals([answers.at(-1), active()], ["promoted", [40]]);
    });

    // The student pushes B and then goes back to A, and B's webhook creates its submission after A's found A active.
    for (const isChosen of [false, true]) {
      const why = isChosen ? "that staff chose before" : "that nobody chose by hand";
      Deno.test(
        `promotion: a late push B that replaces active A ${why} gives way if the branch is at A (${whose}, ${kind})`,
        async () => {
          const lateSha = "c".repeat(40);
          const lateEvent = kind === "stamped" ? `${OTHER}:${lateSha}:earlier` : `unstamped:${OTHER}:${lateSha}:time`;
          // Before the newest submission and the version are read, or during the head check after that.
          for (const [when, expected] of [
            ["lookedUp", ["promoted"]],
            ["headCheck", ["superseded", "promoted"]]
          ] as const) {
            let pending = true;
            const createLate = (at: string) => {
              if (when !== at || !pending) return;
              pending = false;
              assertEquals(pushed.active(), [40]);
              pushed.pushCreates(41, lateSha, lateEvent);
              assertEquals(pushed.active(), [41]);
            };
            const pushed = promotionWorld([a()], { lookedUp: () => createLate("lookedUp") });
            if (isChosen) pushed.selectByHand(40);
            const headCheck = () => {
              createLate("headCheck");
              return Promise.resolve(OTHER);
            };
            await pushBack(pushed.world, OTHER, headCheck, event);
            assertEquals([pending, pushed.answers, pushed.active()], [false, expected, [40]], when);
            assertEquals(
              pushed.world.named("promote_push_direct_submission").map((args) => args.p_record_only),
              expected.map(() => true)
            );
            assertEquals([pushed.state.lastManuallySelected, wasRecorded(pushed.state, eventId)], [null, true]);
            assert(pushed.promotedAt(), "the push back to A is a choice");

            // Neither push delivered again changes that.
            const recorded = structuredClone(pushed.state);
            await pushBack(pushed.world, OTHER, undefined, event);
            await pushBack(pushed.world, lateSha, () => Promise.resolve(OTHER), { pushedAt: null, eventId: lateEvent });
            assertEquals([pushed.answers, pushed.active()], [[...expected, "duplicate"], [40]], when);
            assertEquals(pushed.state, recorded);
          }
        }
      );
    }

    // Each way for staff to choose B, and the answers that the push then gets. B is the student's own or a seed's.
    for (const [when, expected] of [
      ["after the version is read", ["promoted"]],
      ["before the version is read", ["promoted"]],
      ["during the head check, before a seed inserts a submission", ["superseded", "promoted"]],
      ["after a seed activated that same submission", ["superseded", "promoted"]]
    ] as const) {
      for (const chosenSeedJob of [null, 12]) {
        const chosenKind = chosenSeedJob === null ? "own" : "seed's";
        Deno.test(
          `promotion: B (${chosenKind}) that staff choose ${when} stays over active A (${whose}, ${kind})`,
          async () => {
            const chosen = { ...b(), seed_job_id: chosenSeedJob };
            let pending = true;
            const once = (at: string, act: () => void) => {
              if (when !== at || !pending) return;
              pending = false;
              act();
            };
            const { world, state, answers, active, selectByHand, seedActivates, promotedAt } = promotionWorld(
              [a(), chosen],
              {
                lookedUp: () => once("before the version is read", () => selectByHand(41)),
                versionRead: () => once("after the version is read", () => selectByHand(41))
              }
            );
            const headCheck = () => {
              once("during the head check, before a seed inserts a submission", () => {
                selectByHand(41);
                world.tables.submissions.push(submission({ id: 42, sha: "d".repeat(40), seed_job_id: 13 }));
              });
              once("after a seed activated that same submission", () => {
                seedActivates(41);
                selectByHand(41);
              });
              return Promise.resolve(OTHER);
            };
            await pushBack(world, OTHER, headCheck, event);
            assertEquals([pending, answers, active()], [false, expected, [41]]);
            assertEquals(
              world.named("promote_push_direct_submission").map((args) => args.p_record_only),
              expected.map(() => true)
            );
            const recorded = [promotedAt(), state.studentVersion, state.version];
            assertEquals(state.studentVersion, 1, "the last choice is that of staff");

            await pushBack(world, OTHER, undefined, event);
            assertEquals([answers, active()], [[...expected, "duplicate"], [41]]);
            assertEquals([promotedAt(), state.studentVersion, state.version], recorded);
          }
        );
      }
    }
  }

  Deno.test(`seed submission: a push back to the student's active A during the head check wins (${kind})`, async () => {
    const own = submission({ id: 40, sha: OTHER, is_active: true, created_at: minutesAgo(90) });
    const { world, state, answers, active, promotedAt } = promotionWorld([own]);
    const event = { pushedAt: null, eventId };
    const result = await run(world, { duringHead: () => pushBack(world, OTHER, undefined, event) });
    const [activation] = world.named("activate_seed_push_direct_submission");
    assertEquals([activation.p_expected_promotion_version, state.studentVersion], [0, 1]);
    assertEquals(
      [result.status, result.activated, result.reason],
      ["completed", false, "superseded_by_newer_submission"]
    );
    assertEquals([answers, active(), promotedAt()], [["promoted"], [40], null]);
    await pushBack(world, OTHER, undefined, event);
    assertEquals([answers, active(), state.studentVersion], [["promoted", "duplicate"], [40], 1]);
  });

  Deno.test(
    `seed submission: a push to active A recorded before the version is read stops nothing (${kind})`,
    async () => {
      const own = submission({ id: 40, sha: OTHER, is_active: true, created_at: minutesAgo(90) });
      const { world, state, answers, active } = promotionWorld([own]);
      const event = { pushedAt: null, eventId };
      const result = await run(world, { ingest: () => pushBack(world, OTHER, undefined, event) });
      assertEquals([answers, state.studentVersion], [["promoted"], 1]);
      assertEquals([result.activated, active()], [true, [60]]);
    }
  );
}

Deno.test(
  "promotion: a push to another submission removes the unstamped note, so the next push back counts",
  async () => {
    const eventId = `unstamped:${SHA}:${OTHER}:time`;
    const { world, state, answers, active, selectByHand } = promotionWorld([
      submission({ id: 40, sha: OTHER, is_active: true }),
      submission({ id: 41, sha: SHA })
    ]);
    const back = { pushedAt: null, eventId };
    // The branch has moved to B already, so this delivery leaves only its note.
    await pushBack(world, OTHER, () => Promise.resolve(SHA), back);
    assertEquals([answers, noted(state)], [[], [eventId]]);
    await pushBack(world, SHA, undefined, { pushedAt: null, eventId: `unstamped:${OTHER}:${SHA}:time` });
    assertEquals([active(), noted(state)], [[41], []]);
    selectByHand(41);
    await pushBack(world, OTHER, undefined, back);
    assertEquals([answers, active()], [["promoted", "promoted"], [40]]);
  }
);

// Two pushes to A, from B and from C. The first delivery of each finds A active, and that of C to A waits at its head check.
Deno.test("promotion: recording one unstamped push to A keeps the note of another one to A", async () => {
  const bToA = { pushedAt: null, eventId: `unstamped:${SHA}:${OTHER}:time` };
  const cToA = { pushedAt: null, eventId: `unstamped:${"c".repeat(40)}:${OTHER}:time` };
  const { world, state, answers, active, selectByHand } = promotionWorld([
    submission({ id: 40, sha: OTHER, is_active: true }),
    submission({ id: 41, sha: "d".repeat(40) })
  ]);
  const d1Ready = Promise.withResolvers<void>();
  const d1Continues = Promise.withResolvers<void>();
  let d1: Promise<void> | undefined;
  const headOfBToA = async () => {
    if (!d1) {
      const headOfCToA = async () => {
        d1Ready.resolve();
        await d1Continues.promise;
        return OTHER;
      };
      d1 = pushBack(world, OTHER, headOfCToA, cToA);
      await d1Ready.promise;
      assertEquals(noted(state), [bToA.eventId, cToA.eventId]);
    }
    return OTHER;
  };
  await pushBack(world, OTHER, headOfBToA, bToA);
  // Noting C to A refused the first attempt. The second read a version that is not below that note's.
  assertEquals([answers, active()], [["superseded", "promoted"], [40]]);
  assertEquals(world.named("promote_push_direct_submission")[1].p_expected_promotion_version, 2);
  assertEquals(state.recordOnlyEvents, { [cToA.eventId]: 2 });

  selectByHand(41);
  await pushBack(world, OTHER, undefined, cToA);
  assertEquals(world.named("promote_push_direct_submission")[2].p_record_only, false);
  assertEquals([answers.at(-1), active(), noted(state)], ["promoted", [41], []]);
  d1Continues.resolve();
  await d1;
  assertEquals([answers.at(-1), active()], ["duplicate", [41]]);
});

// B to A and C to A are both recorded while the branch stays at A. Only a push to another commit makes their ids count again.
Deno.test("promotion: each unstamped push to A stays recorded until the branch has left A", async () => {
  const bSha = "d".repeat(40);
  const bToA = { pushedAt: null, eventId: `unstamped:${bSha}:${OTHER}:time` };
  const cToA = { pushedAt: null, eventId: `unstamped:${"c".repeat(40)}:${OTHER}:time` };
  const aToB = { pushedAt: null, eventId: `unstamped:${OTHER}:${bSha}:time` };
  const { world, state, answers, active, selectByHand } = promotionWorld([
    submission({ id: 40, sha: OTHER, is_active: true }),
    submission({ id: 41, sha: SHA }),
    submission({ id: 42, sha: bSha })
  ]);
  await pushBack(world, OTHER, undefined, bToA);
  await pushBack(world, OTHER, undefined, cToA);
  // Each is noted first, then recorded.
  assertEquals([answers, state.unstampedEvents], [["promoted", "promoted"], { [bToA.eventId]: 2, [cToA.eventId]: 4 }]);

  selectByHand(41);
  await pushBack(world, OTHER, undefined, bToA);
  await pushBack(world, OTHER, undefined, cToA);
  assertEquals([answers.slice(2), active()], [["duplicate", "duplicate"], [41]]);

  await pushBack(world, bSha, undefined, aToB);
  assertEquals([active(), state.unstampedEvents], [[42], { [aToB.eventId]: 5 }]);
  await pushBack(world, OTHER, undefined, bToA);
  assertEquals([answers.at(-1), active()], ["promoted", [40]]);
});

for (const isStale of [false, true]) {
  const what = isStale
    ? "keeps a note that is newer than its head check"
    : "removes the note of a push that the branch left";
  Deno.test(`promotion: an unstamped duplicate ${what}`, async () => {
    const bSha = "d".repeat(40);
    const aToB = { pushedAt: null, eventId: `unstamped:${OTHER}:${bSha}:time` };
    const bToA = { pushedAt: null, eventId: `unstamped:${bSha}:${OTHER}:time` };
    const { world, state, answers, active, selectByHand } = promotionWorld([
      submission({ id: 40, sha: OTHER, is_active: true }),
      submission({ id: 41, sha: bSha })
    ]);
    await pushBack(world, bSha, undefined, aToB);
    assertEquals([active(), state.unstampedEvents], [[41], { [aToB.eventId]: 1 }]);
    selectByHand(40);
    // The branch is at B again before this delivery checks the head, so it leaves only its note.
    const noteBToA = () => pushBack(world, OTHER, () => Promise.resolve(bSha), bToA);

    if (isStale) {
      await pushBack(
        world,
        bSha,
        async () => {
          await noteBToA();
          return bSha;
        },
        aToB
      );
      assertEquals(world.named("promote_push_direct_submission").at(-1)!.p_expected_promotion_version, 1);
      assertEquals([answers, state.recordOnlyEvents], [["promoted", "duplicate"], { [bToA.eventId]: 2 }]);
      return;
    }

    await noteBToA();
    assertEquals(state.recordOnlyEvents, { [bToA.eventId]: 2 });
    selectByHand(41);
    const before = structuredClone(state);
    await pushBack(world, bSha, undefined, aToB);
    assertEquals(world.named("promote_push_direct_submission").at(-1)!.p_expected_promotion_version, 2);
    assertEquals([answers, active()], [["promoted", "duplicate"], [41]]);
    assertEquals(state, { ...before, recordOnlyEvents: {} });

    await pushBack(world, OTHER, undefined, bToA);
    assertEquals([answers.at(-1), active()], ["promoted", [40]]);
  });
}

// B's webhook checks the head, then the student goes back to active A, and that push is recorded before B is inserted.
// isBack: the branch is at B again when the webhook tries again.
for (const isBack of [false, true]) {
  const what = isBack
    ? "creates B once the branch is back, and removes the record"
    : "creates nothing if the branch is at A, and keeps the record";
  Deno.test(`promotion: a delayed push to B ${what} of a newer unstamped one to A`, async () => {
    const mock = Deno.env.get("E2E_MOCK_GITHUB");
    Deno.env.set("E2E_MOCK_GITHUB", "true");
    try {
      const repository = `${END_TO_END_REPO_PREFIX}-alex`;
      const bSha = "d".repeat(40);
      const aToB = { pushedAt: null, eventId: `unstamped:${OTHER}:${bSha}:time` };
      const bToA = { pushedAt: null, eventId: `unstamped:${bSha}:${OTHER}:time` };
      const { world, state, answers, active, selectByHand } = promotionWorld([
        submission({ id: 40, sha: OTHER, is_active: true, repository }),
        submission({ id: 41, sha: SHA, repository })
      ]);
      world.tables.repositories[0].repository = repository;
      let checks = 0;
      const headOfB = async () => {
        if (checks++ > 0) return isBack ? bSha : OTHER;
        await pushBack(world, OTHER, undefined, bToA);
        assertEquals([answers, state.unstampedEvents], [["promoted"], { [bToA.eventId]: 2 }]);
        return bSha;
      };
      await pushBack(world, bSha, headOfB, aToB);
      assertEquals([checks, createdVersions(world)], [2, isBack ? [0, 2] : [0]]);
      assertEquals(active(), [isBack ? 42 : 40]);
      assertEquals(state.unstampedEvents, isBack ? { [aToB.eventId]: 3 } : { [bToA.eventId]: 2 });

      selectByHand(41);
      await pushBack(world, OTHER, undefined, bToA);
      assertEquals([answers.at(-1), active()], isBack ? ["promoted", [40]] : ["duplicate", [41]]);
    } finally {
      if (mock === undefined) Deno.env.delete("E2E_MOCK_GITHUB");
      else Deno.env.set("E2E_MOCK_GITHUB", mock);
    }
  });
}

// Two deliveries of pushes from A to B find no submission of B. The student goes back to A, and then to B again, after the
// first has read the version. isStale: after the second has too.
for (const isStale of [false, true]) {
  const when = isStale ? "after" : "before";
  Deno.test(`promotion: two pushes race to create B, and one to A was recorded ${when} the second came`, async () => {
    const mock = Deno.env.get("E2E_MOCK_GITHUB");
    Deno.env.set("E2E_MOCK_GITHUB", "true");
    try {
      const repository = `${END_TO_END_REPO_PREFIX}-alex`;
      const bSha = "d".repeat(40);
      const aToB = { pushedAt: null, eventId: `unstamped:${OTHER}:${bSha}:time` };
      const bToA = { pushedAt: null, eventId: `unstamped:${bSha}:${OTHER}:time` };
      const { world, state, answers, active, promotedAt } = promotionWorld([
        submission({ id: 40, sha: OTHER, is_active: true, repository })
      ]);
      world.tables.repositories[0].repository = repository;
      const recordBToA = async () => {
        await pushBack(world, OTHER, undefined, bToA);
        assertEquals([answers, state.unstampedEvents], [["promoted"], { [bToA.eventId]: 2 }]);
      };

      const b1 = await heldPush(world, bSha, aToB);
      if (!isStale) await recordBToA();
      const b2 = await heldPush(world, bSha, aToB);
      if (isStale) await recordBToA();

      await b1.finish();
      assertEquals([active(), state.unstampedEvents], [[41], { [aToB.eventId]: 3 }]);
      const before = [structuredClone(world.tables.submissions), state.studentVersion, promotedAt()];
      await b2.finish();
      // Each is refused once. The second then loses.
      assertEquals(createdVersions(world), [0, 2, isStale ? 0 : 2, 3]);
      assertEquals([world.tables.submissions, state.studentVersion, promotedAt()], before);
      // The loser ingested nothing.
      assertEquals(world.tables.submission_files.length, 1);
      assertEquals([state.version, state.unstampedEvents], [3, { [aToB.eventId]: 3 }]);

      await pushBack(world, OTHER, undefined, bToA);
      assertEquals([answers, active()], [["promoted", "promoted"], [40]]);
    } finally {
      if (mock === undefined) Deno.env.delete("E2E_MOCK_GITHUB");
      else Deno.env.set("E2E_MOCK_GITHUB", mock);
    }
  });
}

// Two deliveries of one push from A to B. The second has checked the head, and the student goes back to A before it
// inserts. isBack: and to B again before it tries again.
for (const isBack of [false, true]) {
  const where = isBack ? "at B again" : "at A";
  Deno.test(`promotion: a late push to B does not bring back a removed record if the branch is ${where}`, async () => {
    const mock = Deno.env.get("E2E_MOCK_GITHUB");
    Deno.env.set("E2E_MOCK_GITHUB", "true");
    try {
      const repository = `${END_TO_END_REPO_PREFIX}-alex`;
      const bSha = "d".repeat(40);
      const aToB = { pushedAt: null, eventId: `unstamped:${OTHER}:${bSha}:time` };
      const bToA = { pushedAt: null, eventId: `unstamped:${bSha}:${OTHER}:time` };
      const { world, state, answers, active, promotedAt } = promotionWorld([
        submission({ id: 40, sha: OTHER, is_active: true, repository })
      ]);
      world.tables.repositories[0].repository = repository;

      const late = await heldPush(world, bSha, aToB);
      await pushBack(world, bSha, undefined, aToB);
      assertEquals([active(), state.unstampedEvents], [[41], { [aToB.eventId]: 1 }]);
      await pushBack(world, OTHER, undefined, bToA);
      assertEquals([answers, active(), state.unstampedEvents], [["promoted"], [40], { [bToA.eventId]: 2 }]);
      const before = structuredClone([world.tables.submissions, state, promotedAt()]);
      await late.finish(isBack ? bSha : OTHER);
      assertEquals(createdVersions(world), isBack ? [0, 0, 2] : [0, 0]);
      if (isBack) {
        // It loses. The record of B to A goes, and no push to B is recorded that it could join.
        assertEquals([state.version, state.unstampedEvents, active()], [2, {}, [40]]);
      } else {
        assertEquals([world.tables.submissions, state, promotedAt()], before);
      }

      await pushBack(world, bSha, undefined, aToB);
      assertEquals([answers, active()], [["promoted", "promoted"], [41]]);
      assertEquals(state.unstampedEvents, { [aToB.eventId]: 3 });
    } finally {
      if (mock === undefined) Deno.env.delete("E2E_MOCK_GITHUB");
      else Deno.env.set("E2E_MOCK_GITHUB", mock);
    }
  });
}

// A to B, C to B and B to C all read version 0, and none finds a submission. A to B inserts B, so B to C is refused and
// tries again. If it were created with version 0, the record of A to B would stay, and the next C to B would be a duplicate.
for (const [label, isFirst, laterHead] of [
  ["before C is created", true, "b"],
  ["after C is created, with the branch at C", false, "c"],
  ["after C is created, with the branch at B again", false, "b"]
] as const) {
  Deno.test(`promotion: C to B makes B active again if an earlier one came ${label}`, async () => {
    const mock = Deno.env.get("E2E_MOCK_GITHUB");
    Deno.env.set("E2E_MOCK_GITHUB", "true");
    try {
      const repository = `${END_TO_END_REPO_PREFIX}-alex`;
      const bSha = "d".repeat(40);
      const cSha = "c".repeat(40);
      const aToB = { pushedAt: null, eventId: `unstamped:${OTHER}:${bSha}:time` };
      const cToB = { pushedAt: null, eventId: `unstamped:${cSha}:${bSha}:time` };
      const bToC = { pushedAt: null, eventId: `unstamped:${bSha}:${cSha}:time` };
      const { world, state, answers, active } = promotionWorld([
        submission({ id: 40, sha: OTHER, is_active: true, repository })
      ]);
      world.tables.repositories[0].repository = repository;

      const fromA = await heldPush(world, bSha, aToB);
      const fromC = await heldPush(world, bSha, cToB);
      const toC = await heldPush(world, cSha, bToC);
      await fromA.finish();
      assertEquals([active(), state.unstampedEvents], [[41], { [aToB.eventId]: 1 }]);

      if (isFirst) {
        await fromC.finish();
        assertEquals([state.version, state.unstampedEvents], [1, { [aToB.eventId]: 1, [cToB.eventId]: 1 }]);
      }
      await toC.finish();
      assertEquals([active(), state.version, state.unstampedEvents], [[42], 2, { [bToC.eventId]: 2 }]);
      if (!isFirst) {
        await fromC.finish(laterHead === "b" ? bSha : cSha);
        // At B it loses, and is not recorded, because no push to B is.
        assertEquals(state.unstampedEvents, laterHead === "b" ? {} : { [bToC.eventId]: 2 });
      }
      // A to B, then two attempts of each of the others, unless C to B found the branch at C.
      assertEquals(createdVersions(world), isFirst ? [0, 0, 1, 0, 1] : [0, 0, 1, 0, ...(laterHead === "b" ? [2] : [])]);
      assertEquals([active(), state.version], [[42], 2]);

      await pushBack(world, bSha, undefined, cToB);
      assertEquals([answers, active()], [["promoted"], [41]]);
      assertEquals(state.unstampedEvents, { [cToB.eventId]: 3 });
    } finally {
      if (mock === undefined) Deno.env.delete("E2E_MOCK_GITHUB");
      else Deno.env.set("E2E_MOCK_GITHUB", mock);
    }
  });
}

Deno.test("a push that creates a submission is refused while the version keeps changing, and then fails", async () => {
  const mock = Deno.env.get("E2E_MOCK_GITHUB");
  Deno.env.set("E2E_MOCK_GITHUB", "true");
  try {
    const repository = `${END_TO_END_REPO_PREFIX}-alex`;
    for (const [changes, creates] of [
      [3, true],
      [4, false]
    ] as const) {
      const { world, state, active } = promotionWorld([
        submission({ id: 40, sha: OTHER, is_active: true, repository })
      ]);
      world.tables.repositories[0].repository = repository;
      let checks = 0;
      const head = () => {
        if (checks++ < changes) state.version++;
        return Promise.resolve(SHA);
      };
      const pushed = pushBack(world, SHA, head);
      if (creates) await pushed;
      else await assertRejects(() => pushed, Error, "promotion version kept advancing");
      assertEquals([checks, createdVersions(world)], [4, [0, 1, 2, 3]]);
      assertEquals([active(), world.ids()], creates ? [[41], [40, 41]] : [[40], [40]]);
      assertEquals(world.tables.submission_files.length, creates ? 1 : 0);
    }
  } finally {
    if (mock === undefined) Deno.env.delete("E2E_MOCK_GITHUB");
    else Deno.env.set("E2E_MOCK_GITHUB", mock);
  }
});

// A to B and C to B both find no submission of B. A to B creates it, and staff choose A before or after C to B comes second.
for (const isChosenFirst of [false, true]) {
  const when = isChosenFirst ? "before" : "after";
  Deno.test(`promotion: a push from C that loses the race to one from A can't undo a choice made ${when}`, async () => {
    const mock = Deno.env.get("E2E_MOCK_GITHUB");
    Deno.env.set("E2E_MOCK_GITHUB", "true");
    try {
      const repository = `${END_TO_END_REPO_PREFIX}-alex`;
      const bSha = "d".repeat(40);
      const cSha = "c".repeat(40);
      const aToB = { pushedAt: null, eventId: `unstamped:${OTHER}:${bSha}:time` };
      const cToB = { pushedAt: null, eventId: `unstamped:${cSha}:${bSha}:time` };
      const bToC = { pushedAt: null, eventId: `unstamped:${bSha}:${cSha}:time` };
      const { world, state, answers, active, selectByHand } = promotionWorld([
        submission({ id: 39, sha: cSha, repository }),
        submission({ id: 40, sha: OTHER, is_active: true, repository })
      ]);
      world.tables.repositories[0].repository = repository;

      const fromC = await heldPush(world, bSha, cToB);
      await pushBack(world, bSha, undefined, aToB);
      assertEquals([active(), state.unstampedEvents], [[41], { [aToB.eventId]: 1 }]);
      if (isChosenFirst) selectByHand(40);
      await fromC.finish();
      // It is refused, tries again and loses.
      assertEquals(createdVersions(world), [0, 0, 1]);
      assertEquals([state.version, state.unstampedEvents], [1, { [aToB.eventId]: 1, [cToB.eventId]: 1 }]);
      assertEquals(active(), [isChosenFirst ? 40 : 41]);
      if (!isChosenFirst) selectByHand(40);

      await pushBack(world, bSha, undefined, cToB);
      assertEquals([answers, active(), state.lastManuallySelected], [["duplicate"], [40], 40]);

      await pushBack(world, cSha, undefined, bToC);
      assertEquals([active(), state.unstampedEvents], [[39], { [bToC.eventId]: 2 }]);
      await pushBack(world, bSha, undefined, cToB);
      assertEquals([answers, active()], [["duplicate", "promoted", "promoted"], [41]]);
    } finally {
      if (mock === undefined) Deno.env.delete("E2E_MOCK_GITHUB");
      else Deno.env.set("E2E_MOCK_GITHUB", mock);
    }
  });
}

Deno.test("a push that creates a submission fails before the head check if the version can't be read", async () => {
  const world = setup({ rpc: { calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }) } });
  const client = world.client as unknown as { from: (table: string) => Row };
  const { from } = client;
  client.from = (table) =>
    Object.assign(from(table), {
      ...(table === "push_direct_promotion_versions" && {
        maybeSingle: () => Promise.resolve({ data: null, error: new Error("timeout") })
      })
    });
  const head = () => Promise.reject(new Error("the head was read"));
  await assertRejects(() => pushBack(world, SHA, head), Error, "timeout");
  assertEquals([world.named("create_push_direct_submission_row"), world.ids()], [[], []]);
});

Deno.test("promotion: if the note can't be written, the delivery fails before the branch head is checked", async () => {
  const world = setup({
    submissions: [submission({ is_active: true })],
    rpc: {
      calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }),
      lookup_push_direct_submission_for_event: () => ({ error: new Error("deadlock") })
    }
  });
  const event = { pushedAt: null, eventId: "b:a:t1" };
  await assertRejects(() => pushBack(world, SHA, undefined, event), Error, "deadlock");
  assertEquals(world.named("promote_push_direct_submission"), []);
});

Deno.test("promotion: every delivery of a push names the same push and when it was made", async () => {
  const world = setup({
    submissions: [submission({ is_active: true, seed_job_id: 11 })],
    rpc: {
      calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }),
      promote_push_direct_submission: (_args, n) => ({ data: n === 0 ? "promoted" : "duplicate" })
    }
  });
  const event = { pushedAt: new Date(minutesAgo(45)), eventId: "before:after:time" };
  for (let delivery = 0; delivery < 2; delivery++) await pushBack(world, SHA, undefined, event);
  assertEquals(
    world.named("promote_push_direct_submission").map((a) => [a.p_pushed_at, a.p_push_event_id]),
    Array(2).fill([event.pushedAt.toISOString(), event.eventId])
  );
  assertEquals(world.tables.submissions[0].is_active, true);
});

Deno.test("seed submission: a second delivery of an old push back to seed A doesn't stop seed B", async () => {
  // Seed A is active, the student went back to it 45 minutes ago, and seed B was ordered 30 minutes ago.
  const seedA = submission({ id: 40, sha: OTHER, is_active: true, seed_job_id: 11, created_at: minutesAgo(90) });
  const recorded = new Set<string>();
  const world = setup({
    submissions: [seedA],
    rpc: {
      calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }),
      // As the real function records it.
      promote_push_direct_submission: (args) => {
        if (recorded.has(String(args.p_push_event_id))) return { data: "duplicate" };
        recorded.add(String(args.p_push_event_id));
        world.tables.push_direct_promotion_versions = [
          { assignment_id: 100, submitter: "g7", student_promoted_at: args.p_pushed_at ?? new Date().toISOString() }
        ];
        return { data: "promoted" };
      }
    }
  });
  const event = { pushedAt: new Date(minutesAgo(45)), eventId: "before:after:time" };
  await pushBack(world, OTHER, undefined, event);
  await pushBack(world, OTHER, undefined, event);
  assertEquals(world.tables.push_direct_promotion_versions[0].student_promoted_at, event.pushedAt.toISOString());
  assertEquals((await run(world, { head: OTHER })).activated, true);
});

Deno.test(
  "Forgejo: a redelivery without updated_at is the same push, and doesn't stop a seed ordered since",
  async () => {
    const seedA = submission({ id: 40, sha: OTHER, is_active: true, seed_job_id: 11, created_at: minutesAgo(90) });
    const ids: unknown[] = [];
    const answers: string[] = [];
    const world = setup({
      provider: "forgejo",
      submissions: [seedA],
      rpc: {
        calculate_final_due_date: () => ({ data: "2099-01-01T00:00:00Z" }),
        // As the real function: a push without an id is never a duplicate.
        promote_push_direct_submission: (args) => {
          const duplicate = args.p_push_event_id !== undefined && ids.includes(args.p_push_event_id);
          ids.push(args.p_push_event_id);
          answers.push(duplicate ? "duplicate" : "promoted");
          if (!duplicate) {
            world.tables.push_direct_promotion_versions = [
              { assignment_id: 100, submitter: "g7", student_promoted_at: args.p_pushed_at }
            ];
          }
          return { data: answers.at(-1) };
        }
      }
    });
    const secret = "test-webhook-secret";
    const forgejoUrl = "http://127.0.0.1:3100";
    const commit = { id: OTHER, message: "back", timestamp: "2026-11-09T11:53:33-05:00" };
    const body = JSON.stringify({
      ref: "refs/heads/main",
      before: SHA,
      after: OTHER,
      commits: [commit],
      head_commit: commit,
      repository: { full_name: "cs101/hw1-new", html_url: `${forgejoUrl}/cs101/hw1-new`, default_branch: "main" },
      pusher: { login: "alex" }
    });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
    const signature = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
    const { client } = fakeSupabase({
      repositories: [repositoryRow({ id: 1, repository: "cs101/hw1-new", git_provider: "forgejo" })],
      assignments: [{ id: 100, git_provider: "forgejo", submission_mode: "push", has_autograder: false }],
      user_roles: [
        { id: 1, user_id: "u1", class_id: 10, private_profile_id: "student-profile", role: "student", disabled: false }
      ],
      repository_check_runs: []
    });
    const deliver = async () => {
      const headers = {
        "X-Forgejo-Event": "push",
        "X-Forgejo-Signature": signature,
        // Redelivering from the hook's settings makes a new one.
        "X-Forgejo-Delivery": crypto.randomUUID()
      };
      const response = await handleForgejoWebhook(new Request("http://edge.test/", { method: "POST", headers, body }), {
        secret,
        forgejoUrl,
        handleActionRun: () => Promise.reject(new Error("not a run")),
        handlePush: (push, scope) =>
          handleForgejoPush(client, push, scope, {
            forgejo: { url: forgejoUrl, token: "t" } as never,
            adminLogin: "pawtograder-admin",
            workerLogin: "pawtograder-git",
            getHeadSha: () => Promise.resolve(OTHER),
            resolvePusherStanding: () => Promise.resolve({ isForeignStaff: false, isOwnerStaff: false }),
            createSubmission: (_client, converted, _repo, options) =>
              createPushDirectSubmission(world.client, converted, world.tables.repositories[0] as never, options)
          })
      });
      assertEquals(response.status, 200);
      await response.body?.cancel();
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
    await deliver();
    const chosenAt = world.tables.push_direct_promotion_versions[0].student_promoted_at;
    await tick();
    world.tables.repository_seed_jobs[0].seed_ordered_at = new Date().toISOString();
    await tick();
    await deliver();
    assertEquals(answers, ["promoted", "duplicate"]);
    assertEquals([typeof ids[0], ids[1]], ["string", ids[0]]);
    assertEquals(world.tables.push_direct_promotion_versions[0].student_promoted_at, chosenAt);
    assertEquals((await run(world, { head: OTHER })).activated, true);
  }
);
