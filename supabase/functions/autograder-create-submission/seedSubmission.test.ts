/**
 * Grading of a group split in autograder-create-submission. The first half tests the decisions in seedSubmission.ts. The
 * second sends real requests through handleRequest, with PostgREST replaced by a fake `fetch` whose RPCs answer what
 * tests/sql/group-split-grading-continuity.sql checks the real ones for. The last part reads the source.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-all autograder-create-submission/seedSubmission.test.ts
 */
import { assert, assertEquals, assertRejects, assertStringIncludes, assertThrows } from "jsr:@std/assert@^1";
import { generateKeyPairSync } from "node:crypto";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { Buffer } from "node:buffer";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { create as createJwt } from "https://deno.land/x/djwt@v3.0.2/mod.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { Open as openZip } from "npm:unzipper";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import {
  claimSeedRun,
  classifyGradingRun,
  completeSeedIngestion,
  endFailedSeedRun,
  isTerminalRejection,
  isUnreadableArchiveError,
  readSeedTag,
  staffAuthorization
} from "./seedSubmission.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const JOB = 12;
const GENERATION = 4;
const SEED_REF = `refs/tags/pawtograder-seed/${JOB}/${GENERATION}/${SHA}`;
const PREVIEW_REF = `refs/tags/pawtograder-preview/3/${SHA}`;
const RUN = { jobId: JOB, generation: GENERATION, runId: 9001, runAttempt: 2 };

const dispatched = (ref: string, overrides = {}) => ({
  isRegressionRerun: false,
  ref,
  event_name: "workflow_dispatch",
  sha: SHA,
  isManualStaff: false,
  ...overrides
});

// ---------------------------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------------------------
Deno.test("precedence: regression_rerun > preview > seed > manual_staff > student", () => {
  for (const isManualStaff of [true, false]) {
    for (const ref of [PREVIEW_REF, SEED_REF, "refs/heads/main"]) {
      const rerun = classifyGradingRun(dispatched(ref, { isManualStaff, isRegressionRerun: true }));
      assertEquals(rerun.kind, "regression_rerun");
    }
    assertEquals(classifyGradingRun(dispatched(PREVIEW_REF, { isManualStaff })), { kind: "preview", generation: 3 });
    assertEquals(classifyGradingRun(dispatched(SEED_REF, { isManualStaff })), {
      kind: "seed",
      jobId: JOB,
      generation: GENERATION
    });
  }
  assertEquals(classifyGradingRun(dispatched("refs/heads/main", { isManualStaff: true })).kind, "manual_staff");
  assertEquals(classifyGradingRun(dispatched("refs/heads/main")).kind, "student");
  assertEquals(classifyGradingRun(dispatched(`refs/tags/pawtograder-submit/${SHA}`)).kind, "student");
});

Deno.test("a seed tag that can't be a dispatched run is refused, also for staff and reruns", () => {
  const refused = [
    dispatched(`refs/tags/pawtograder-seed/${JOB}/${GENERATION}/${OTHER}`),
    dispatched(`refs/tags/pawtograder-seed/${JOB}/${SHA}`),
    dispatched(`refs/tags/pawtograder-seed/0/1/${SHA}`),
    dispatched("refs/tags/pawtograder-seed"),
    dispatched(SEED_REF, { event_name: "push" })
  ];
  for (const run of refused) {
    for (const overrides of [{}, { isManualStaff: true }, { isRegressionRerun: true }]) {
      const error = assertThrows(() => classifyGradingRun({ ...run, ...overrides }), UserVisibleError);
      assertEquals(error.status, 400, run.ref);
    }
  }
  assertEquals(readSeedTag({ ref: SEED_REF, event_name: "workflow_dispatch", sha: SHA.toUpperCase() }), {
    jobId: JOB,
    generation: GENERATION
  });
  assertEquals(readSeedTag({ ref: "refs/heads/pawtograder-seed/1/1/x", event_name: "push", sha: SHA }), null);
  assertEquals(readSeedTag({ ref: undefined, event_name: "push", sha: SHA }), null);
});

Deno.test("a seed run has staff's exemptions and leaves triggered_by for the run it was meant for", () => {
  for (const kind of ["seed", "preview"] as const) {
    for (const hasTrigger of [true, false]) {
      assertEquals(staffAuthorization({ kind, isManualStaff: hasTrigger, hasTrigger }), {
        isStaffTriggered: true,
        consumesTrigger: false
      });
    }
  }
  assertEquals(staffAuthorization({ kind: "manual_staff", isManualStaff: true, hasTrigger: true }), {
    isStaffTriggered: true,
    consumesTrigger: true
  });
  assertEquals(staffAuthorization({ kind: "student", isManualStaff: false, hasTrigger: false }), {
    isStaffTriggered: false,
    consumesTrigger: false
  });
});

type Answer = { data?: unknown; error?: unknown };
function rpcClient(answer: Answer) {
  const calls: { name: string; args: unknown }[] = [];
  const client = {
    rpc: (name: string, args: unknown) => {
      calls.push({ name, args });
      return Promise.resolve({ data: null, error: null, ...answer });
    }
  } as unknown as SupabaseClient<Database>;
  return { client, calls };
}
const claim = (answer: Answer) => claimSeedRun(rpcClient(answer).client, RUN, { repositoryId: 7, sha: SHA });

Deno.test("claimSeedRun names the exact run, and goes on or returns the finished submission", async () => {
  const { client, calls } = rpcClient({ data: { ok: true, already_completed: false } });
  assertEquals(await claimSeedRun(client, RUN, { repositoryId: 7, sha: SHA }), { completedSubmissionId: null });
  assertEquals(calls, [
    {
      name: "seed_claim_dispatch_run",
      args: {
        p_seed_job_id: JOB,
        p_generation: GENERATION,
        p_repository_id: 7,
        p_sha: SHA,
        p_run_id: 9001,
        p_run_attempt: 2
      }
    }
  ]);
  assertEquals(await claim({ data: { ok: true, already_completed: true, submission_id: 50 } }), {
    completedSubmissionId: 50
  });
});

const CLAIM_REFUSALS = [
  "stale_generation",
  "recipients_changed",
  "claimed_by_another_run",
  "not_dispatched",
  "repository_or_commit_mismatch",
  "job_not_found",
  "a_reason_added_later"
];

Deno.test("claimSeedRun: a refusal is terminal, a database error is not", async () => {
  for (const data of [
    ...CLAIM_REFUSALS.map((reason) => ({ ok: false, reason })),
    null,
    {},
    { ok: true, already_completed: true, submission_id: null }
  ]) {
    const error = await assertRejects(() => claim({ data }), UserVisibleError);
    assertEquals([error.status, isTerminalRejection(error)], [400, true], JSON.stringify(data));
  }
  const error = await assertRejects(() => claim({ error: { message: "timeout" } }), UserVisibleError);
  assertEquals([error.status, isTerminalRejection(error)], [500, false]);
});

const complete = (answer: Answer) => completeSeedIngestion(rpcClient(answer).client, RUN, 50, "token");

Deno.test("completeSeedIngestion: activated, or finished behind newer work", async () => {
  assertEquals(await complete({ data: { lease_completed: true, activated: true, reason: "activated" } }), {
    outcome: "completed",
    activated: true,
    reason: "activated"
  });
  for (const reason of ["superseded_by_newer_submission", "superseded_by_manual_choice"]) {
    assertEquals(await complete({ data: { lease_completed: true, activated: false, reason } }), {
      outcome: "completed",
      activated: false,
      reason
    });
  }
});

Deno.test("completeSeedIngestion: everything else is refused", async () => {
  const cases: [unknown, { recorded: boolean; status: number }][] = [
    [
      { lease_completed: true, activated: false, reason: "recipients_changed" },
      { recorded: true, status: 400 }
    ],
    [
      { lease_completed: true, activated: false, reason: "not_gradable" },
      { recorded: true, status: 400 }
    ],
    [
      { lease_completed: false, activated: false, reason: "lease_lost" },
      { recorded: false, status: 409 }
    ],
    [
      { lease_completed: false, activated: false, reason: "stale_run" },
      { recorded: false, status: 400 }
    ],
    [
      { lease_completed: false, activated: false, reason: "submission_mismatch" },
      { recorded: false, status: 400 }
    ],
    // Not a success without lease_completed, whatever else it says.
    [
      { lease_completed: false, activated: true, reason: "superseded_by_newer_submission" },
      { recorded: false, status: 400 }
    ],
    [null, { recorded: false, status: 400 }]
  ];
  for (const [data, expected] of cases) {
    const result = await complete({ data });
    assert(result.outcome === "rejected", JSON.stringify(data));
    assertEquals({ recorded: result.recorded, status: result.error.status }, expected, JSON.stringify(data));
  }
  const error = await assertRejects(() => complete({ error: { message: "timeout" } }), UserVisibleError);
  assertEquals(isTerminalRejection(error), false);
});

async function end(
  error: unknown,
  opts: {
    holdsLease?: boolean;
    renew?: () => Promise<boolean>;
    recorded?: "recorded" | "not_current" | "unrecorded";
  } = {}
) {
  const steps: string[] = [];
  const outcome = await endFailedSeedRun(error, {
    holdsLease: () => opts.holdsLease ?? true,
    renewLease: opts.renew ?? (() => Promise.resolve(true)),
    withdrawSubmission: () => Promise.resolve(void steps.push("withdraw")),
    markFailed: (reason, options) => {
      assertEquals(options, { onlyIfUnclaimedSubmission: true });
      steps.push(`failed: ${reason}`);
      return Promise.resolve(opts.recorded ?? "recorded");
    }
  });
  return { outcome, steps };
}

Deno.test("a terminal rejection withdraws the submission, then marks the dispatch failed", async () => {
  const error = new UserVisibleError("too large", 400);
  assertEquals(await end(error), { outcome: "failed", steps: ["withdraw", "failed: too large"] });
  assertEquals(await end(error, { holdsLease: false }), { outcome: "failed", steps: ["failed: too large"] });
});

Deno.test("a failure that the database didn't take is reported as unrecorded", async () => {
  const error = new UserVisibleError("too large", 400);
  assertEquals(await end(error, { recorded: "unrecorded" }), {
    outcome: "unrecorded",
    steps: ["withdraw", "failed: too large"]
  });
  // Another delivery or a newer generation has the job: there is nothing to retry.
  for (const holdsLease of [true, false]) {
    assertEquals((await end(error, { holdsLease, recorded: "not_current" })).outcome, "taken_over");
  }
});

Deno.test("a delivery that replaces the submission once it is withdrawn keeps its dispatch", async () => {
  // As Postgres has them. Delivery A holds the lease.
  let lease: "A" | "B" | null = "A";
  let dispatch = "ingesting";
  const endAsA = (afterWithdrawal: () => void) =>
    endFailedSeedRun(new UserVisibleError("too large", 400), {
      holdsLease: () => lease === "A",
      renewLease: () => Promise.resolve(lease === "A"),
      withdrawSubmission: () => {
        lease = null;
        // The stored files are deleted after the commit, which leaves time for another delivery.
        afterWithdrawal();
        return Promise.resolve();
      },
      markFailed: (_reason, { onlyIfUnclaimedSubmission }) => {
        if (dispatch !== "ingesting" || (onlyIfUnclaimedSubmission && lease !== null)) {
          return Promise.resolve("not_current");
        }
        dispatch = "failed";
        return Promise.resolve("recorded");
      }
    });
  assertEquals(await endAsA(() => (lease = "B")), "taken_over");
  assertEquals([lease, dispatch], ["B", "ingesting"]);

  lease = "A";
  assertEquals(await endAsA(() => {}), "failed");
  assertEquals([lease, dispatch], [null, "failed"]);
});

Deno.test("a transient error leaves the dispatch ingesting for the same attempt", async () => {
  const transient = [
    new TypeError("fetch failed"),
    { code: "57014", message: "statement timeout" },
    new UserVisibleError("no status"),
    ...[404, 408, 409, 425, 429, 500, 502, 503].map((status) => new UserVisibleError("again", status))
  ];
  for (const error of transient) assertEquals(await end(error), { outcome: "left_for_retry", steps: [] });
});

Deno.test("a request that lost its lease, or can't tell, doesn't end the other one's dispatch", async () => {
  const error = new UserVisibleError("too large", 400);
  assertEquals(await end(error, { renew: () => Promise.resolve(false) }), { outcome: "taken_over", steps: [] });
  await assertRejects(() => end(error, { renew: () => Promise.reject(new Error("timeout")) }), Error, "timeout");
});

Deno.test("isUnreadableArchiveError knows what unzipper and zlib throw", async () => {
  const garbage = await assertRejects(() => openZip.buffer(Buffer.from("not a zip")));
  assert(isUnreadableArchiveError(garbage));
  const damaged = deflateRawSync(Buffer.from("hello ".repeat(200))).fill(0xff);
  assert(isUnreadableArchiveError(assertThrows(() => inflateRawSync(damaged))));
  assertEquals(isUnreadableArchiveError(new Error("Failed to upload binary file: 503")), false);
  assertEquals(isUnreadableArchiveError({ code: "57014" }), false);
});

// ---------------------------------------------------------------------------------------------
// handleRequest, on the path for end-to-end repositories, which doesn't call GitHub
// ---------------------------------------------------------------------------------------------
const TEST_ENV: Record<string, string> = {
  // The app signs its requests with it, on the path that downloads an archive.
  GITHUB_PRIVATE_KEY_STRING: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem"
  }) as string,
  GITHUB_APP_ID: "1",
  SUPABASE_URL: "http://postgrest.test",
  SUPABASE_SERVICE_ROLE_KEY: "service",
  E2E_ENABLE: "true",
  END_TO_END_SECRET: "e2e-secret",
  E2E_MOCK_GITHUB: "true"
};
/** Other test files run in this process, so the environment is put back. */
async function withTestEnv<T>(body: () => Promise<T>): Promise<T> {
  const before = Object.keys(TEST_ENV).map((name) => [name, Deno.env.get(name)] as const);
  for (const [name, value] of Object.entries(TEST_ENV)) Deno.env.set(name, value);
  try {
    return await body();
  } finally {
    for (const [name, value] of before) value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value);
  }
}
const { handleRequest, repository } = await withTestEnv(async () => {
  const { END_TO_END_REPO_PREFIX } = await import("../_shared/GitHubWrapper.ts");
  return { ...(await import("./index.ts")), repository: `${END_TO_END_REPO_PREFIX}--split` };
});

interface Setup {
  ref?: string;
  checkRun?: Record<string, unknown>;
  existing?: Record<string, unknown>;
  rpc?: Record<string, RpcAnswer | RpcAnswer[]>;
  /** Fails the insert of the submission's file. */
  fileError?: boolean;
  /** Downloads this archive from GitHub and reads the assignment's configuration, as for a real repository. */
  archive?: Uint8Array;
  autograder?: Record<string, unknown>;
  /** The configuration as the request's first lookup saw it. A complete one unless given. */
  firstAutograder?: Record<string, unknown> | null;
}

/** What an RPC answers. A list answers one call after the other, and the last one from then on. */
type RpcAnswer = Answer & { status?: number };

/** Sends one request, and returns its answer or error with every RPC it made. */
async function request(setup: Setup) {
  const rpcs: { name: string; args: Record<string, unknown> }[] = [];
  const patches: string[] = [];
  const posts: string[] = [];
  const answers: NonNullable<Setup["rpc"]> = {
    get_github_circuit: { data: [] },
    regrade_claim_preview_run: { data: true },
    seed_claim_dispatch_run: { data: { ok: true, already_completed: false } },
    create_submission_with_ingestion_lease: { data: 50 },
    claim_submission_ingestion_lease: { data: "claimed" },
    complete_seed_submission_ingestion_lease: { data: { lease_completed: true, activated: true, reason: "activated" } },
    complete_submission_ingestion_lease: { data: true },
    renew_submission_ingestion_lease: { data: true },
    delete_submission_files_with_lease: { data: true },
    delete_rejected_submission_with_lease: { data: true },
    release_submission_ingestion_lease: { data: true },
    insert_submission_file_with_lease: { data: true },
    seed_mark_grading_dispatch_outcome: { data: true },
    seed_fail_workflow_run: { data: true },
    // A student's run is late, so only staff's exemptions let a run through.
    _active_early_finalization_at: { data: null },
    calculate_final_due_date: { data: "2020-01-01T00:00:00Z" },
    ...setup.rpc
  };
  const tables: Record<string, unknown[]> = {
    repositories: [
      {
        id: 7,
        class_id: 10,
        assignment_id: 100,
        assignment_group_id: 5,
        profile_id: null,
        repository,
        git_provider: "github",
        assignments: {
          class_id: 10,
          has_autograder: true,
          submission_mode: "push",
          group_config: "groups",
          autograder: setup.firstAutograder === undefined ? autograder({}) : setup.firstAutograder
        }
      }
    ],
    repository_check_runs: [
      { id: 70, class_id: 10, sha: SHA, commit_message: "work", triggered_by: null, status: {}, ...setup.checkRun }
    ],
    submissions: setup.existing ? [setup.existing] : [],
    assignment_groups_members: [{ id: 1, profile_id: "p1", assignment_group_id: 5 }],
    user_roles: [{ id: 1 }],
    autograder: setup.autograder ? [setup.autograder] : []
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    const json = (body: unknown, status = 200) =>
      new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" }
      });
    if (url.hostname === "api.github.com" && setup.archive) {
      if (url.pathname === "/app/installations") return json([{ id: 5, account: { login: repository.split("/")[0] } }]);
      if (url.pathname.endsWith("/access_tokens")) {
        return json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: {} }, 201);
      }
      if (url.pathname.includes("/zipball/")) {
        return new Response(setup.archive.slice(), { headers: { "Content-Type": "application/zip" } });
      }
    }
    if (url.hostname !== "postgrest.test") return json({}, 404);
    const path = url.pathname.replace("/rest/v1/", "");
    if (path.startsWith("rpc/")) {
      const name = path.slice(4);
      rpcs.push({ name, args: await req.json() });
      const configured = answers[name];
      const calls = rpcs.filter((call) => call.name === name).length;
      const answer = Array.isArray(configured) ? configured[Math.min(calls, configured.length) - 1] : configured;
      if (!answer) return json({ message: `unexpected rpc ${name}`, code: "XX000" }, 500);
      return answer.error ? json(answer.error, answer.status ?? 500) : json(answer.data ?? null);
    }
    if (req.method === "POST" && path === "submission_files" && setup.fileError) {
      return json({ message: "connection reset", code: "08006" }, 500);
    }
    if (req.method === "PATCH") patches.push(path);
    if (req.method === "POST") posts.push(path);
    if (req.method !== "GET") return json([], 201);
    const rows = tables[path] ?? [];
    return req.headers.get("accept")?.includes("vnd.pgrst.object") ? json(rows[0] ?? null) : json(rows);
  };
  try {
    return await withTestEnv(async () => {
      if (setup.archive) Deno.env.delete("E2E_MOCK_GITHUB");
      const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign", "verify"]);
      const token = await createJwt(
        { alg: "HS256", typ: "JWT", kid: TEST_ENV.END_TO_END_SECRET },
        {
          repository,
          sha: SHA,
          ref: setup.ref ?? SEED_REF,
          event_name: "workflow_dispatch",
          workflow_ref: `${repository}/.github/workflows/grade.yml@x`,
          run_id: "9001",
          run_attempt: "2",
          actor: "pawtograder[bot]"
        },
        key
      );
      const req = new Request("http://edge.test/", { method: "POST", headers: { Authorization: token } });
      const result = await handleRequest(req, new Sentry.Scope()).then(
        (response) => ({ response: response as { submission_id?: number }, error: undefined }),
        (error: unknown) => ({ response: undefined, error: error as UserVisibleError })
      );
      return {
        ...result,
        called: (name: string) => rpcs.filter((call) => call.name === name).map((call) => call.args),
        patched: (table: string) => patches.filter((path) => path === table),
        posted: (table: string) => posts.filter((path) => path === table).length
      };
    });
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** A zip archive as GitHub makes them, with every file under one directory. Files are stored uncompressed. */
function archiveOf(files: Record<string, string>): Uint8Array {
  const bodies: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [path, contents] of Object.entries(files)) {
    const name = Buffer.from(`repo-main/${path}`);
    const data = Buffer.from(contents);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(data.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), fields, name, data]);
    const at = Buffer.alloc(14);
    at.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), fields, at, name]));
    bodies.push(local);
    offset += local.length;
  }
  const entries = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(directory.length, 4);
  end.writeUInt16LE(directory.length, 6);
  end.writeUInt32LE(entries.length, 8);
  end.writeUInt32LE(offset, 12);
  return new Uint8Array(Buffer.concat([...bodies, entries, Buffer.from("PK\x05\x06", "latin1"), end]));
}

/** The run neither created a submission nor finished one. */
function assertNothingGraded(run: Awaited<ReturnType<typeof request>>) {
  assert(run.error, "the run was accepted");
  assertEquals(run.called("create_submission_with_ingestion_lease"), []);
  assertEquals(run.called("complete_submission_ingestion_lease"), []);
}

Deno.test("request: a seed run creates its submission and finishes it as the claimed run", async () => {
  const run = await request({});
  assertEquals(run.error, undefined);
  assertEquals(run.response?.submission_id, 50);
  const [created] = run.called("create_submission_with_ingestion_lease");
  assertEquals(
    [created.p_seed_job_id, created.p_staff_triggered, created.p_is_staged, created.p_run_number],
    [JOB, true, false, 9001]
  );
  const [completed] = run.called("complete_seed_submission_ingestion_lease");
  assertEquals(completed, {
    p_submission_id: 50,
    p_lease_token: created.p_lease_token,
    p_seed_job_id: JOB,
    p_generation: GENERATION,
    p_run_id: 9001,
    p_run_attempt: 2
  });
  assertEquals(run.called("complete_submission_ingestion_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
});

Deno.test(
  "request: the same commit without the tag is a late student's run, and with triggered_by staff's",
  async () => {
    const student = await request({ ref: "refs/heads/main" });
    assertStringIncludes(student.error?.details ?? "", "after the due date");
    assertEquals(student.called("seed_claim_dispatch_run"), []);

    const staff = await request({ ref: "refs/heads/main", checkRun: { triggered_by: "staff" } });
    assertEquals(staff.error, undefined);
    assertEquals("p_seed_job_id" in staff.called("create_submission_with_ingestion_lease")[0], false);
    assertEquals(staff.called("complete_submission_ingestion_lease").length, 1);
  }
);

Deno.test("request: a #NOT-GRADED commit is graded when it is a split's", async () => {
  const run = await request({ checkRun: { commit_message: "wip #not-graded" } });
  assertEquals(run.called("create_submission_with_ingestion_lease")[0].p_is_not_graded, false);
});

Deno.test("request: a tag for another commit is refused before any claim, even with triggered_by set", async () => {
  const run = await request({
    ref: `refs/tags/pawtograder-seed/${JOB}/${GENERATION}/${OTHER}`,
    checkRun: { triggered_by: "staff" }
  });
  assertNothingGraded(run);
  assertEquals(run.error?.status, 400);
  assertEquals(run.called("seed_claim_dispatch_run"), []);
});

Deno.test("request: a refused claim is never graded as staff's or a student's run", async () => {
  for (const reason of CLAIM_REFUSALS) {
    const run = await request({
      checkRun: { triggered_by: "staff" },
      rpc: { seed_claim_dispatch_run: { data: { ok: false, reason } } }
    });
    assertNothingGraded(run);
    assertEquals(run.error?.status, 400, reason);
    // The dispatch isn't this run's to end.
    assertEquals(run.called("seed_mark_grading_dispatch_outcome"), [], reason);
  }
});

Deno.test("request: a finished attempt gets its submission back, however old", async () => {
  const run = await request({
    existing: { id: 50, created_at: "2020-01-01T00:00:00Z", ingestion_pending: false, staff_triggered: true },
    rpc: { seed_claim_dispatch_run: { data: { ok: true, already_completed: true, submission_id: 50 } } }
  });
  assertEquals(run.error, undefined);
  assertEquals(run.response?.submission_id, 50);
  for (const name of [
    "create_submission_with_ingestion_lease",
    "claim_submission_ingestion_lease",
    "complete_seed_submission_ingestion_lease",
    "seed_mark_grading_dispatch_outcome"
  ]) {
    assertEquals(run.called(name), [], name);
  }
});

Deno.test("request: a submission that newer work superseded still finishes", async () => {
  const data = { lease_completed: true, activated: false, reason: "superseded_by_newer_submission" };
  const run = await request({ rpc: { complete_seed_submission_ingestion_lease: { data } } });
  assertEquals(run.error, undefined);
  assertEquals(run.response?.submission_id, 50);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
});

Deno.test("request: changed recipients end the run; Postgres has recorded it and keeps the submission", async () => {
  const data = { lease_completed: true, activated: false, reason: "recipients_changed" };
  const run = await request({ rpc: { complete_seed_submission_ingestion_lease: { data } } });
  assertEquals(run.error?.status, 400);
  assertEquals(run.called("delete_rejected_submission_with_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
});

Deno.test("request: a reclaimed lease is a retryable conflict that ends nothing", async () => {
  const data = { lease_completed: false, activated: false, reason: "lease_lost" };
  const run = await request({
    rpc: {
      complete_seed_submission_ingestion_lease: { data },
      renew_submission_ingestion_lease: { data: false }
    }
  });
  assertEquals(run.error?.status, 409);
  assertEquals(run.called("delete_rejected_submission_with_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
});

Deno.test("request: a terminal rejection deletes the submission under its lease and fails the dispatch", async () => {
  const data = { lease_completed: false, activated: false, reason: "submission_mismatch" };
  const run = await request({ rpc: { complete_seed_submission_ingestion_lease: { data } } });
  assertEquals(run.error?.status, 400);
  const [created] = run.called("create_submission_with_ingestion_lease");
  assertEquals(run.called("delete_rejected_submission_with_lease"), [
    { p_submission_id: 50, p_lease_token: created.p_lease_token }
  ]);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), [
    {
      p_seed_job_id: JOB,
      p_generation: GENERATION,
      p_status: "failed",
      p_error: run.error?.details,
      p_only_if_unclaimed_submission: true
    }
  ]);
  assertEquals(run.posted("workflow_run_error"), 1);
});

Deno.test("request: a delivery that replaced the withdrawn submission keeps the dispatch", async () => {
  const data = { lease_completed: false, activated: false, reason: "submission_mismatch" };
  const run = await request({
    rpc: {
      complete_seed_submission_ingestion_lease: { data },
      // Postgres: the other delivery holds a live lease.
      seed_mark_grading_dispatch_outcome: { data: false }
    }
  });
  // A 503 would make the run try again, although the rejection is final.
  assertEquals(run.error?.status, 400);
  assertEquals(run.called("delete_rejected_submission_with_lease").length, 1);
  assertEquals(
    run.called("seed_mark_grading_dispatch_outcome").map((args) => args.p_only_if_unclaimed_submission),
    [true]
  );
  assertEquals(run.posted("workflow_run_error"), 0, "the other delivery could not clear it");
});

const ARCHIVE = archiveOf({ ".github/workflows/grade.yml": "on: push", "Main.java": "class Main {}" });
const autograder = (overrides: Record<string, unknown>) => ({
  id: 100,
  grader_repo: "cs101/hw1-grader",
  workflow_sha: "x",
  config: { submissionFiles: { files: ["Main.java"] } },
  ...overrides
});
/** Requests that talk to GitHub leave the timers of its client running. */
const archiveTest = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });

archiveTest("request: with a complete configuration, a split's archive is ingested and its run finished", async () => {
  const run = await request({ archive: ARCHIVE, autograder: autograder({}) });
  assertEquals([run.error, run.response?.submission_id], [undefined, 50]);
  assertEquals(run.called("complete_seed_submission_ingestion_lease").length, 1);
});

for (const [label, overrides, message] of [
  ["no grader repository", { grader_repo: null }, "no grader repo configured"],
  ["no configuration", { config: null }, "no pawtograder config found"],
  ["no submission files", { config: { submissionFiles: { files: [] } } }, "no submission files set"]
] as const) {
  archiveTest(`request: ${label} fails a split's run before anything becomes active`, async () => {
    const run = await request({ archive: ARCHIVE, autograder: autograder(overrides) });
    assertEquals(run.error?.status, 400);
    assertStringIncludes(run.error?.details ?? "", message);
    // The target keeps the submission it had, and an instructor can retry a failed dispatch.
    assertEquals(run.called("complete_seed_submission_ingestion_lease"), []);
    const [created] = run.called("create_submission_with_ingestion_lease");
    assertEquals(run.called("delete_rejected_submission_with_lease"), [
      { p_submission_id: 50, p_lease_token: created.p_lease_token }
    ]);
    assertEquals(run.called("seed_mark_grading_dispatch_outcome"), [
      {
        p_seed_job_id: JOB,
        p_generation: GENERATION,
        p_status: "failed",
        p_error: run.error?.details,
        p_only_if_unclaimed_submission: true
      }
    ]);
  });
}

archiveTest("request: an autograder that isn't set up fails a split's run before it has a submission", async () => {
  const notSetUp = autograder({ config: null });
  const run = await request({
    archive: ARCHIVE,
    firstAutograder: notSetUp,
    autograder: notSetUp,
    checkRun: { triggered_by: "staff" }
  });
  assertEquals(run.error?.status, 400);
  assertStringIncludes(run.error?.details ?? "", "no pawtograder config found");
  assertNothingGraded(run);
  assertEquals(run.called("delete_rejected_submission_with_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), [
    {
      p_seed_job_id: JOB,
      p_generation: GENERATION,
      p_status: "failed",
      p_error: run.error?.details,
      p_only_if_unclaimed_submission: true
    }
  ]);
  assertEquals(run.posted("workflow_run_error"), 1);
  // The marker is for the staff run it was set for.
  assertEquals(run.patched("repository_check_runs"), []);
});

archiveTest(
  "request: a rejection before the insert leaves the dispatch to a delivery that has a submission",
  async () => {
    const notSetUp = autograder({ config: null });
    const run = await request({
      archive: ARCHIVE,
      firstAutograder: notSetUp,
      autograder: notSetUp,
      checkRun: { triggered_by: "staff" },
      // Postgres: the other delivery holds a live lease.
      rpc: { seed_mark_grading_dispatch_outcome: { data: false } }
    });
    // A 503 would make the run try again, although the rejection is final.
    assertEquals(run.error?.status, 400);
    assertNothingGraded(run);
    assertEquals(
      run.called("seed_mark_grading_dispatch_outcome").map((args) => args.p_only_if_unclaimed_submission),
      [true]
    );
    assertEquals(run.posted("workflow_run_error"), 0, "the other delivery could not clear it");
  }
);

const MISMATCH = { error: { code: "22023", message: "Seed job 12", details: "seed_job_mismatch" }, status: 400 };
const CLAIMED = { data: { ok: true, already_completed: false } };

Deno.test("request: another request of the attempt finished first, so its submission is returned", async () => {
  const run = await request({
    rpc: {
      create_submission_with_ingestion_lease: MISMATCH,
      seed_claim_dispatch_run: [CLAIMED, { data: { ok: true, already_completed: true, submission_id: 51 } }]
    }
  });
  assertEquals([run.error, run.response?.submission_id], [undefined, 51]);
  const [first, second] = run.called("seed_claim_dispatch_run");
  assertEquals(second, first);
  assertEquals(run.called("complete_seed_submission_ingestion_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
});

Deno.test("request: another request of the attempt is still at work, so this one is to retry", async () => {
  const run = await request({
    rpc: { create_submission_with_ingestion_lease: MISMATCH, seed_claim_dispatch_run: [CLAIMED, CLAIMED] }
  });
  assertEquals(run.error?.status, 409);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
});

Deno.test("request: a run that was replaced before its insert is refused for good", async () => {
  for (const reason of ["stale_generation", "not_dispatched"]) {
    const run = await request({
      rpc: {
        create_submission_with_ingestion_lease: MISMATCH,
        seed_claim_dispatch_run: [CLAIMED, { data: { ok: false, reason } }]
      }
    });
    assertEquals(run.error?.status, 400, reason);
    assertEquals(run.called("complete_seed_submission_ingestion_lease"), [], reason);
  }
});

Deno.test("request: a rejection that can't be saved is answered with a 503, so the attempt retries", async () => {
  const run = await request({
    rpc: {
      complete_seed_submission_ingestion_lease: {
        data: { lease_completed: false, activated: false, reason: "submission_mismatch" }
      },
      // A 500 is not retried by the client itself.
      seed_mark_grading_dispatch_outcome: { error: { message: "down", code: "57P03" }, status: 500 }
    }
  });
  assertEquals(run.error?.status, 503);
  assertStringIncludes(run.error?.details ?? "", "submission_mismatch");
  assertEquals(run.called("seed_mark_grading_dispatch_outcome").length > 1, true);
});

const DB_DOWN = { error: { message: "down", code: "57P03" }, status: 500 };

archiveTest("request: a rejection whose lease can't be checked is answered with a 503, not as final", async () => {
  const run = await request({
    archive: ARCHIVE,
    autograder: autograder({ grader_repo: null }),
    // The next call, for the workflow error, gets through again.
    rpc: { renew_submission_ingestion_lease: [DB_DOWN, { data: true }] }
  });
  assertEquals(run.error?.status, 503);
  assertStringIncludes(run.error?.details ?? "", "no grader repo configured");
  // Nothing was ended, so the same attempt can claim the dispatch again.
  assertEquals(run.called("delete_rejected_submission_with_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
  assertEquals(run.called("release_submission_ingestion_lease").length, 1);
});

archiveTest("request: a rejected submission that can't be deleted is answered with a 503, not as final", async () => {
  const run = await request({
    archive: ARCHIVE,
    autograder: autograder({ grader_repo: null }),
    rpc: { delete_rejected_submission_with_lease: DB_DOWN }
  });
  assertEquals(run.error?.status, 503);
  assertStringIncludes(run.error?.details ?? "", "no grader repo configured");
  assertEquals(run.called("delete_rejected_submission_with_lease").length, 1);
  // The dispatch is still `ingesting`, so the same attempt can claim it and the submission again.
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
  assertEquals(run.called("release_submission_ingestion_lease").length, 1);
});

archiveTest("request: the same goes for a rejection that deletes the submission where it is found", async () => {
  const run = await request({
    archive: archiveOf({ ".github/workflows/grade.yml": "on: push", "README.md": "" }),
    autograder: autograder({}),
    rpc: { delete_rejected_submission_with_lease: DB_DOWN }
  });
  assertEquals(run.error?.status, 503);
  assertEquals(run.called("delete_rejected_submission_with_lease").length, 1);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
  assertEquals(run.called("release_submission_ingestion_lease").length, 1);
});

archiveTest("request: a rejected repair that can't be finished is answered with a 503, not as final", async () => {
  const run = await request({
    archive: ARCHIVE,
    autograder: autograder({ grader_repo: null }),
    // Active, so it is kept.
    existing: { id: 50, created_at: new Date().toISOString(), ingestion_pending: true, is_active: true },
    rpc: { complete_submission_ingestion_lease: DB_DOWN }
  });
  assertEquals(run.error?.status, 503);
  assertEquals(run.called("complete_submission_ingestion_lease").length, 1);
  assertEquals(run.called("delete_rejected_submission_with_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
  assertEquals(run.called("release_submission_ingestion_lease").length, 1);
});

archiveTest("request: a rejection after the lease was lost stays a 400 and leaves the dispatch alone", async () => {
  const run = await request({
    archive: ARCHIVE,
    autograder: autograder({ grader_repo: null }),
    rpc: { renew_submission_ingestion_lease: { data: false } }
  });
  assertEquals(run.error?.status, 400);
  assertEquals(run.called("delete_rejected_submission_with_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
});

Deno.test("request: a transient failure keeps the submission and the dispatch for the same attempt", async () => {
  const run = await request({ fileError: true });
  assertEquals(run.error?.status, 500);
  assertEquals(run.called("delete_rejected_submission_with_lease"), []);
  assertEquals(run.called("seed_mark_grading_dispatch_outcome"), []);
  assertEquals(run.called("release_submission_ingestion_lease").length, 1);
});

Deno.test("request: a rerun's mark on the commit wins, and the split says why it has no submission", async () => {
  const run = await request({ checkRun: { is_regression_rerun: true, target_submission_id: 40 } });
  assertEquals(run.called("seed_claim_dispatch_run"), []);
  assertEquals(run.called("create_submission_with_ingestion_lease"), []);
  const [failed] = run.called("seed_fail_workflow_run");
  assertEquals([failed.p_seed_job_id, failed.p_generation, failed.p_repository_id], [JOB, GENERATION, 7]);
});

// ---------------------------------------------------------------------------------------------
// The exits that need a real archive: read from the source, as preservedRepairExits.test.ts does
// ---------------------------------------------------------------------------------------------
Deno.test("source: every rejection after the claim passes the catch that ends the dispatch", async () => {
  const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  const claimAt = source.indexOf("openSeedRun = seedRun;");
  const catchAt = source.indexOf("if (openSeedRun) {");
  assert(claimAt > 0 && catchAt > claimAt);
  assert(catchAt < source.indexOf("await recordWorkflowRunError({", catchAt));
  assert(catchAt < source.indexOf('"release_submission_ingestion_lease"'), "the lease is released too early");
  const block = source.slice(catchAt, source.indexOf("// Record workflow_run_error WHILE", catchAt));
  for (const part of ["endFailedSeedRun(err", "cleanUpRejectedSubmission(submission_id)", 'status: "failed"']) {
    assertStringIncludes(block, part);
  }

  // Only where Postgres has recorded the outcome may a run stop being open: another request of the attempt completed it,
  // the two ends of complete_seed_submission_ingestion_lease, and record_missing_required_files_rejection.
  const closes = [...source.matchAll(/openSeedRun = null;/g)].map((match) => match.index!);
  assertEquals(closes.length, 4);
  assertStringIncludes(source.slice(closes[0] - 700, closes[0]), "if (again.completedSubmissionId === null) {");
  assertStringIncludes(source.slice(closes[1] - 200, closes[1]), "if (completion.recorded) {");
  assertStringIncludes(source.slice(closes[2] - 200, closes[2]), "seed_completion");
  assertStringIncludes(source.slice(closes[3] - 1500, closes[3]), '"record_missing_required_files_rejection"');

  // The terminal rejections of an archive have a status that isTerminalRejection takes for one.
  for (const rejection of [
    "formatSubmissionTooLargeMessage(observedMb, limitMb, kind), 400)",
    "throw new UserVisibleError(missingFilesMessage, 400)",
    'could not be read.", 400)'
  ]) {
    assertStringIncludes(source, rejection);
  }
  assertEquals(source.match(/\.catch\(rejectUnreadableArchive\)/g)?.length, 2);
});
