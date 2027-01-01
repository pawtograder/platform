/**
 * The `sync_repo_to_handout` handler picks its engine by queue: `processEnvelope`
 * with `meta.queue_name === "handout_sync"` runs `syncRepositoryToHandoutGit`, and any other queue
 * runs `syncRepositoryToHandout`, untouched.
 *
 * Drives the real `processEnvelope` with a fake Supabase client. Each engine is identified by the
 * first thing it does that the other never does: the git path reads the repository's assignment and
 * class for the grader check (§8.3), and the REST path asks GitHub for the handout diff. The fake
 * fails the git path's read, and `fetch` is replaced with a stub that answers 404, so neither path
 * gets further than that first step and nothing leaves the process. Whether the REST path gets as
 * far as a request depends on whether another test file in the same run has set a usable App key;
 * without one it fails while signing its JWT, before any request.
 *
 * The same harness checks how `processEnvelope` retires a `handout_sync` message: every ack, requeue
 * and dead-letter goes through the claim-checked `pgmq_public.handout_worker_*` functions with the
 * message's `read_ct`, and a `not_owner` answer leaves the message (and the row) to its new holder.
 * Other queues keep the unclaimed `send` / `archive` pair.
 *
 * Lives here rather than beside the handler because `npm run test:functions` runs `_shared/`.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-all _shared/gitSync/handlerRouting.test.ts
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";

Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { deadLetterQueueFor, processEnvelope } = await import("../../github-async-worker/index.ts");

type Query = { table: string; ops: Array<[string, unknown[]]> };
type RpcCall = { name: string; args: Record<string, unknown> };

interface FakeOptions {
  /** What each named RPC answers. Unlisted RPCs answer `{ data: null, error: null }`, and the lease is free. */
  rpcAnswers?: Record<string, { data: unknown; error: unknown }>;
  /** Whether a guarded `repositories` update matches its row. False makes the job lose the race. */
  updatesApply?: boolean;
  /** Called when the job's in_progress marker is written. */
  onMarker?: () => void;
  args?: Record<string, unknown>;
  retryCount?: number;
  /** The `sync_data` of the repository's row when the job starts. */
  syncData?: Record<string, unknown>;
}

const GIT_PATH_READ = "class_id";

/**
 * A Supabase client that records every query. Each builder is thenable, so any chain of filters
 * resolves. Answers: the repository row the handler reads first, one row for every guarded update,
 * an error for the git path's grader-check read, and empty results for everything else.
 */
function fakeSupabase(toSha: string, options: FakeOptions = {}) {
  const queries: Query[] = [];
  const rpcs: RpcCall[] = [];
  const answer = (q: Query) => {
    const select = q.ops.find(([op]) => op === "select")?.[1][0];
    const isUpdate = q.ops.some(([op]) => op === "update");
    if (q.table === "repositories" && !isUpdate && select === GIT_PATH_READ) {
      return { data: null, error: { message: "stop: git path reached its grader-check read" } };
    }
    if (
      q.table === "repositories" &&
      !isUpdate &&
      typeof select === "string" &&
      select.startsWith("synced_handout_sha")
    ) {
      return {
        data: {
          synced_handout_sha: null,
          synced_repo_sha: null,
          desired_handout_sha: toSha,
          sync_data: options.syncData ?? {},
          assignments: { latest_template_sha: toSha }
        },
        error: null
      };
    }
    if (isUpdate) options.onMarker?.();
    if (isUpdate) return { data: options.updatesApply === false ? [] : [{ id: 1 }], error: null };
    return { data: null, error: null };
  };
  const builder = (table: string): unknown => {
    const q: Query = { table, ops: [] };
    queries.push(q);
    const proxy: unknown = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "then") {
            return (resolve: (v: unknown) => void) => resolve(answer(q));
          }
          return (...args: unknown[]) => {
            q.ops.push([String(prop), args]);
            return proxy;
          };
        }
      }
    );
    return proxy;
  };
  const rpc = (name: string, args: Record<string, unknown> = {}) => {
    rpcs.push({ name, args });
    const leased = name === "acquire_repository_git_lease" ? true : null;
    return Promise.resolve(options.rpcAnswers?.[name] ?? { data: leased, error: null });
  };
  const client = { from: builder, rpc, schema: () => ({ from: builder, rpc }) };
  return { client, queries, rpcs };
}

async function runWithQueue(
  queueName: string | undefined,
  metaOverrides: { read_ct?: number; max_read_ct?: number } = {},
  options: FakeOptions & { shadow?: boolean } = {}
) {
  const toSha = "1".repeat(40);
  const { client, queries, rpcs } = fakeSupabase(toSha, options);
  let returned: boolean | undefined;
  const fetched: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Request | URL | string) => {
    fetched.push(String(input instanceof Request ? input.url : input));
    // A 404 rather than a rejection: Octokit retries a network error with backoff, and does not
    // retry a 404, so the REST path stops on its first request.
    return Promise.resolve(
      new Response(JSON.stringify({ message: "Not Found (network disabled in this test)" }), {
        status: 404,
        headers: { "content-type": "application/json" }
      })
    );
  }) as typeof fetch;
  try {
    returned = await processEnvelope(
      client as unknown as Parameters<typeof processEnvelope>[0],
      {
        method: "sync_repo_to_handout",
        args: {
          repository_id: 1,
          repository_full_name: "org/student-a",
          template_repo: "org/handout",
          from_sha: null,
          to_sha: toSha,
          assignment_title: "hw",
          ...options.args
        },
        class_id: 9,
        retry_count: options.retryCount ?? 0,
        ...(options.shadow ? { shadow: true } : {})
      },
      {
        msg_id: 555,
        enqueued_at: new Date().toISOString(),
        read_ct: metaOverrides.read_ct ?? 1,
        queue_name: queueName,
        ...(metaOverrides.max_read_ct !== undefined ? { max_read_ct: metaOverrides.max_read_ct } : {})
      },
      new Sentry.Scope()
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  const gitPathRead = queries.some(
    (q) => q.table === "repositories" && q.ops.some(([op, args]) => op === "select" && args[0] === GIT_PATH_READ)
  );
  // The in_progress marker is the handler's last write before it calls an engine, so seeing it
  // shows the job reached the engine switch.
  const reachedEngine = queries.some((q) =>
    q.ops.some(
      ([op, args]) =>
        op === "update" && (args[0] as { sync_data?: { status?: string } })?.sync_data?.status === "in_progress"
    )
  );
  return { gitPathRead, reachedEngine, fetched, rpcs, queries, returned };
}

const named = (rpcs: RpcCall[], name: string) => rpcs.filter((r) => r.name === name);
const UNCLAIMED = ["send", "archive", "delete"];

Deno.test({
  name: "processEnvelope runs the git engine for a handout_sync message",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { gitPathRead, reachedEngine, fetched } = await runWithQueue("handout_sync");
    assertEquals(fetched, [], "the git path stopped before any GitHub request");
    assert(reachedEngine, "the handler reached the engine switch");
    assert(gitPathRead, "the git path's grader-check read was issued");
  }
});

for (const queue of ["async_calls", undefined]) {
  Deno.test({
    name: `processEnvelope keeps the REST engine for ${queue ?? "a message with no queue name"}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { gitPathRead, reachedEngine, fetched } = await runWithQueue(queue);
      // Only the REST path's first call, the App's installation list, and only to the stub.
      for (const url of fetched) assertEquals(url, "https://api.github.com/app/installations?per_page=100");
      assert(reachedEngine, "the handler reached the engine switch");
      assertEquals(gitPathRead, false, "the git path never ran");
    }
  });
}

Deno.test("a poison message dead-letters to its own queue's DLQ", () => {
  assertEquals(deadLetterQueueFor("handout_sync"), "handout_sync_dlq");
  assertEquals(deadLetterQueueFor("async_calls"), "async_calls_dlq");
  assertEquals(deadLetterQueueFor("async_calls_low_priority"), "async_calls_dlq");
  assertEquals(deadLetterQueueFor(undefined), "async_calls_dlq");
});

Deno.test({
  name: "handout_sync max_read_ct >= 10 replaces the edge PGMQ_MAX_READ_CT cap instead of falling through",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { gitPathRead, reachedEngine } = await runWithQueue("handout_sync", { read_ct: 10, max_read_ct: 12 });
    assert(reachedEngine, "read_ct=10 with max_read_ct=12 must NOT be prematurely DLQ'd by PGMQ_MAX_READ_CT=10");
    assert(gitPathRead, "should reach the git engine");
  }
});

// ---------------------------------------------------------------------------------------------
// Claim-checked retirement of handout_sync messages
// ---------------------------------------------------------------------------------------------

const READ_CT = 4;

Deno.test({
  name: "handout_sync: the generic error path requeues with handout_worker_requeue and returns false",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // The git path's grader-check read fails, which reaches the catch-all requeue.
    const { rpcs, returned } = await runWithQueue(
      "handout_sync",
      { read_ct: READ_CT, max_read_ct: 5 },
      { rpcAnswers: { handout_worker_requeue: { data: "requeued", error: null } } }
    );
    const requeues = named(rpcs, "handout_worker_requeue");
    assertEquals(requeues.length, 1);
    assertEquals(requeues[0].args.p_msg_id, 555);
    assertEquals(requeues[0].args.p_read_ct, READ_CT);
    assertEquals(requeues[0].args.p_delay, 30);
    assertEquals((requeues[0].args.p_message as { retry_count: number }).retry_count, 1);
    for (const name of UNCLAIMED) assertEquals(named(rpcs, name), [], `no unclaimed ${name}`);
    assertEquals(named(rpcs, "handout_worker_ack"), [], "the requeue archived the original; nothing acks it again");
    assertEquals(returned, false, "the worker must not ack a message the requeue already archived");
  }
});

Deno.test({
  name: "handout_sync: a not_owner requeue sends no replacement and archives nothing",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { rpcs, returned } = await runWithQueue(
      "handout_sync",
      { read_ct: READ_CT, max_read_ct: 5 },
      { rpcAnswers: { handout_worker_requeue: { data: "not_owner", error: null } } }
    );
    assertEquals(named(rpcs, "handout_worker_requeue").length, 1);
    for (const name of [...UNCLAIMED, "handout_worker_ack", "handout_worker_dead_letter"]) {
      assertEquals(named(rpcs, name), [], `a lost claim calls no ${name}`);
    }
    assertEquals(returned, false);
  }
});

Deno.test({
  name: "handout_sync: a lost write race requeues with handout_worker_requeue and returns false (retireStaleSync)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // The in_progress marker matches no row, and the re-read says the row still wants this
    // revision: retireStaleSync requeues.
    const { rpcs, returned, gitPathRead } = await runWithQueue(
      "handout_sync",
      { read_ct: READ_CT, max_read_ct: 5 },
      { updatesApply: false, rpcAnswers: { handout_worker_requeue: { data: "requeued", error: null } } }
    );
    assertEquals(gitPathRead, false, "the job stopped at the marker");
    const requeues = named(rpcs, "handout_worker_requeue");
    assertEquals(requeues.length, 1);
    assertEquals(requeues[0].args.p_read_ct, READ_CT);
    assertEquals(requeues[0].args.p_delay, 30);
    for (const name of UNCLAIMED) assertEquals(named(rpcs, name), [], `no unclaimed ${name}`);
    assertEquals(returned, false, "true would have the worker ack a message the requeue already archived");
  }
});

Deno.test({
  name: "async_calls: a lost write race keeps the unclaimed send, returning true for the caller to archive",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { rpcs, returned } = await runWithQueue("async_calls", { read_ct: READ_CT }, { updatesApply: false });
    assertEquals(named(rpcs, "send").length, 1);
    assertEquals(named(rpcs, "send")[0].args.queue_name, "async_calls");
    assertEquals(
      rpcs.filter((r) => r.name.startsWith("handout_worker_")),
      [],
      "other queues never use the claimed functions"
    );
    assertEquals(returned, true);
  }
});

for (const answer of ["dead_lettered", "not_owner"] as const) {
  Deno.test({
    name: `handout_sync: the read cap dead-letters with handout_worker_dead_letter (${answer})`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { rpcs, queries, returned, reachedEngine } = await runWithQueue(
        "handout_sync",
        { read_ct: 6, max_read_ct: 5 },
        { rpcAnswers: { handout_worker_dead_letter: { data: answer, error: null } } }
      );
      assertEquals(reachedEngine, false);
      const dl = named(rpcs, "handout_worker_dead_letter");
      assertEquals(dl.length, 1);
      assertEquals(dl[0].args.p_msg_id, 555);
      assertEquals(dl[0].args.p_read_ct, 6);
      assertEquals((dl[0].args.p_message as { method: string }).method, "sync_repo_to_handout");
      for (const name of [...UNCLAIMED, "handout_worker_ack", "handout_worker_requeue"]) {
        assertEquals(named(rpcs, name), [], `no ${name}`);
      }
      const rowWrites = queries.filter((q) => q.table === "repositories" && q.ops.some(([op]) => op === "update"));
      const trackingRows = queries.filter((q) => q.table === "async_worker_dlq_messages");
      if (answer === "dead_lettered") {
        assertEquals(rowWrites.length, 1, "the holder records the dead letter on the row");
        const updatePayload = rowWrites[0].ops.find(([op]) => op === "update")?.[1]?.[0] as
          | { sync_blocked_at?: string; sync_block_reason?: string }
          | undefined;
        assert(typeof updatePayload?.sync_blocked_at === "string", "marks repo retryable via sync_blocked_at");
        assert(typeof updatePayload?.sync_block_reason === "string", "records sync_block_reason");
        assertEquals(trackingRows.length, 1, "and in the DLQ tracking table");
      } else {
        assertEquals(rowWrites, [], "a lost claim does not describe the new holder's delivery on the row");
        assertEquals(trackingRows, [], "nor add a DLQ tracking row for a message it did not dead-letter");
      }
      assertEquals(returned, false);
    }
  });
}

for (const answer of ["acked", "not_owner"] as const) {
  Deno.test({
    name: `handout_sync: a refused shadow message is acked with handout_worker_ack (${answer})`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { rpcs, returned, reachedEngine } = await runWithQueue(
        "handout_sync",
        { read_ct: READ_CT, max_read_ct: 5 },
        { shadow: true, rpcAnswers: { handout_worker_ack: { data: answer, error: null } } }
      );
      assertEquals(reachedEngine, false);
      const acks = named(rpcs, "handout_worker_ack");
      assertEquals(acks.length, 1, "not_owner is final: no retry");
      assertEquals(acks[0].args, { p_msg_id: 555, p_read_ct: READ_CT });
      for (const name of UNCLAIMED) assertEquals(named(rpcs, name), [], `no unclaimed ${name}`);
      assertEquals(returned, false);
    }
  });
}

Deno.test({
  name: "async_calls: a refused shadow message keeps the unclaimed archive",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { rpcs } = await runWithQueue("async_calls", { read_ct: READ_CT }, { shadow: true });
    assertEquals(named(rpcs, "archive").length, 1);
    assertEquals(named(rpcs, "handout_worker_ack"), []);
  }
});

// ---------------------------------------------------------------------------------------------
// The repository's git lease
// ---------------------------------------------------------------------------------------------

for (const queue of ["handout_sync", "async_calls"]) {
  Deno.test({
    name: `${queue}: a sync takes the lease before its first write and releases it, whatever happens`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { rpcs, reachedEngine } = await runWithQueue(queue, { read_ct: READ_CT, max_read_ct: 5 });
      assert(reachedEngine);
      const [acquire] = named(rpcs, "acquire_repository_git_lease");
      const [release] = named(rpcs, "release_repository_git_lease");
      assertEquals([acquire.args.p_repository_id, acquire.args.p_operation], [1, "sync_repo_to_handout"]);
      assertEquals(release.args, { p_repository_id: 1, p_owner_token: acquire.args.p_owner_token });
    }
  });

  Deno.test({
    name: `${queue}: a busy repository requeues soon, spends no retry, and writes nothing`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { rpcs, queries, returned, fetched } = await runWithQueue(
        queue,
        { read_ct: READ_CT, max_read_ct: 5 },
        { rpcAnswers: { acquire_repository_git_lease: { data: false, error: null } } }
      );
      const claimed = queue === "handout_sync";
      const [requeue] = named(rpcs, claimed ? "handout_worker_requeue" : "send");
      const delay = (claimed ? requeue.args.p_delay : requeue.args.sleep_seconds) as number;
      assert(delay >= 10 && delay <= 30, `delay ${delay}`);
      const message = (claimed ? requeue.args.p_message : requeue.args.message) as { retry_count?: number };
      assertEquals(message.retry_count ?? 0, 0);
      assertEquals(
        queries.filter((q) => q.table === "repositories" && q.ops.some(([op]) => op === "update")),
        []
      );
      assertEquals(
        rpcs.filter((r) => /circuit/.test(r.name) && !r.name.startsWith("get_")),
        [],
        "a busy repository opens no circuit"
      );
      assertEquals([returned, fetched], [false, []]);
    }
  });
}

/** Runs any envelope against the fake client. `rows` answers `repositories` reads. */
async function process(method: string, args: Record<string, unknown>, options: FakeOptions = {}, row: unknown = null) {
  const { client, rpcs, queries } = fakeSupabase("1".repeat(40), options);
  const from = client.from;
  const query = (table: string): unknown => {
    if (table !== "repositories" || row === null) return from(table);
    const chain: Record<string, unknown> = {};
    for (const op of ["select", "eq"]) chain[op] = () => chain;
    chain.maybeSingle = () => Promise.resolve({ data: row, error: null });
    return chain;
  };
  const returned = await processEnvelope(
    { ...client, from: query } as unknown as Parameters<typeof processEnvelope>[0],
    { method, args, class_id: 9, retry_count: 2 } as unknown as Parameters<typeof processEnvelope>[1],
    { msg_id: 556, enqueued_at: new Date().toISOString(), read_ct: 1, queue_name: "async_calls" },
    new Sentry.Scope()
  );
  return { rpcs, queries, returned };
}

Deno.test({
  name: "async_calls: a repository seed is dead-lettered without running or checking a circuit",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { rpcs, returned } = await process("seed_repo_from_source", { seed_job_id: 5 });
    assertEquals(
      named(rpcs, "send").map((r) => r.args.queue_name),
      ["async_calls_dlq"]
    );
    assertEquals(named(rpcs, "archive").length, 1);
    assertEquals([named(rpcs, "get_github_circuit"), named(rpcs, "acquire_repository_git_lease")], [[], []]);
    assertEquals(returned, false);
  }
});

Deno.test({
  name: "async_calls: a permission sync waits for the job that holds the repository",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { rpcs, returned } = await process(
      "sync_repo_permissions",
      { org: "org", repo: "student-a", courseSlug: "cs1", githubUsernames: ["former"] },
      { rpcAnswers: { acquire_repository_git_lease: { data: false, error: null } } },
      {
        id: 7,
        is_github_ready: true,
        creation_error: null,
        class_id: 9,
        assignment_group_id: null,
        profile_id: null,
        assignment_groups: null
      }
    );
    assertEquals(named(rpcs, "acquire_repository_git_lease")[0].args.p_repository_id, 7);
    const [send] = named(rpcs, "send");
    assertEquals(
      [send.args.queue_name, (send.args.message as { retry_count: number }).retry_count],
      ["async_calls", 2]
    );
    assertEquals(returned, false);
  }
});

Deno.test({
  name: "async_calls: a permission sync of a parked repository removes access before it is dead-lettered",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const env = {
      PAWTOGRADER_GITHUB_STUB: "1",
      SUPABASE_URL: "http://supabase.test",
      SUPABASE_SERVICE_ROLE_KEY: "key"
    };
    const before = Object.keys(env).map((name) => [name, Deno.env.get(name)] as const);
    for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
    const realFetch = globalThis.fetch;
    // The stub records each call to GitHub with an insert.
    const calls: { fn: string; args: { options: { removalsOnly?: boolean } } }[] = [];
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url.includes("e2e_github_calls")) calls.push(await request.json());
      return new Response(null, { status: 201 });
    };
    try {
      for (const [creation_error, synced_repo_sha] of [
        ["alice can't be verified", "head"],
        ["the name belongs to another repository", null],
        [null, null]
      ]) {
        const { rpcs } = await process(
          "sync_repo_permissions",
          { org: "org", repo: "student-a", courseSlug: "cs1", githubUsernames: ["former"] },
          {},
          {
            id: 7,
            is_github_ready: false,
            synced_repo_sha,
            creation_error,
            class_id: 9,
            assignment_group_id: null,
            profile_id: null,
            assignment_groups: null
          }
        );
        const synced = calls.splice(0).map((call) => [call.fn, call.args.options.removalsOnly]);
        const [send] = named(rpcs, "send");
        if (creation_error) {
          // Only a repository that Pawtograder is known to have made or adopted.
          const removed = synced_repo_sha ? [["syncRepoPermissions", true]] : [];
          assertEquals([synced, send.args.queue_name], [removed, "async_calls_dlq"]);
        } else {
          assertEquals([synced, send.args.queue_name], [[], "async_calls"], "it waits for the creation");
        }
      }
    } finally {
      globalThis.fetch = realFetch;
      for (const [name, value] of before) {
        if (value === undefined) Deno.env.delete(name);
        else Deno.env.set(name, value);
      }
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Recording what a sync delivered
// ---------------------------------------------------------------------------------------------

/** A sync that finishes: GitHub's own fork merge, answered by the E2E stub. */
async function runForkMerge(options: FakeOptions = {}) {
  const before = Deno.env.get("PAWTOGRADER_GITHUB_STUB");
  Deno.env.set("PAWTOGRADER_GITHUB_STUB", "1");
  try {
    return await runWithQueue(
      "handout_sync",
      { read_ct: READ_CT, max_read_ct: 5 },
      {
        ...options,
        args: { sync_strategy: "fork_merge_upstream", upstream_repo_full_name: "org/handout" }
      }
    );
  } finally {
    if (before === undefined) Deno.env.delete("PAWTOGRADER_GITHUB_STUB");
    else Deno.env.set("PAWTOGRADER_GITHUB_STUB", before);
  }
}
const rowUpdates = (queries: Query[]) =>
  queries.filter((q) => q.table === "repositories" && q.ops.some(([op]) => op === "update"));

Deno.test({
  name: "a finished sync is recorded in one lease-checked call, matched against the revision the job started from",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { rpcs, queries, returned } = await runForkMerge({
      rpcAnswers: { update_repository_metadata_with_lease: { data: true, error: null } }
    });
    assertEquals(returned, true);
    const writes = named(rpcs, "update_repository_metadata_with_lease");
    assertEquals(writes.length, 1);
    const { args } = writes[0];
    assertEquals(args.p_owner_token, named(rpcs, "acquire_repository_git_lease")[0].args.p_owner_token);
    assertEquals(
      [args.p_check_expected_synced_handout_sha, args.p_expected_synced_handout_sha, args.p_expected_sync_msg_id],
      [true, null, 555],
      "a repository that never had a handout is matched as null"
    );
    assertEquals([args.p_synced_handout_sha, args.p_desired_handout_sha], ["1".repeat(40), "1".repeat(40)]);
    assert(typeof args.p_synced_repo_sha === "string");
    assertEquals((args.p_sync_data as { status: string }).status, "merged_via_fork_sync");
    assertEquals("p_verified_handout_sha" in args, false, "GitHub didn't say it merged this revision");
    assertEquals(rowUpdates(queries).length, 1, "only the in_progress marker is written to the row directly");
  }
});

Deno.test({
  name: "a fork merge whose default branch moved records no delivery and leaves the message for redelivery",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    Deno.env.set("PAWTOGRADER_GITHUB_STUB_MERGE_RESULT", "default_branch_moved");
    try {
      const { rpcs, queries, returned, gitPathRead } = await runForkMerge();
      assertEquals([returned, gitPathRead], [false, false], "no engine runs after it");
      assertEquals(named(rpcs, "update_repository_metadata_with_lease"), [], "nothing is recorded as delivered");
      const last = rowUpdates(queries)
        .at(-1)!
        .ops.find(([op]) => op === "update")![1][0] as Record<string, unknown>;
      const { status, error_kind } = last.sync_data as Record<string, unknown>;
      assertEquals([Object.keys(last), status, error_kind], [["sync_data"], "error", "branch_moved_before_pr"]);
      for (const name of [...UNCLAIMED, "handout_worker_ack", "handout_worker_requeue", "handout_worker_dead_letter"]) {
        assertEquals(named(rpcs, name), [], `no ${name}`);
      }
      assertEquals(
        rpcs.filter((r) => /circuit/.test(r.name) && !r.name.startsWith("get_")),
        [],
        "GitHub is not at fault"
      );
    } finally {
      Deno.env.delete("PAWTOGRADER_GITHUB_STUB_MERGE_RESULT");
    }
  }
});

Deno.test({
  name: "a running sync keeps the branch that the recorded pull request was judged for",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const syncData = { pr_number: 7, pr_state: "open", branch_name: "sync-to-abc1234", base_branch: "main" };
    for (const unresolved_paths of [undefined, ["Main.java"]]) {
      const { queries } = await runWithQueue("async_calls", {}, { syncData: { ...syncData, unresolved_paths } });
      const written = rowUpdates(queries).map((q) => {
        const [update] = q.ops.find(([op]) => op === "update")![1] as [{ sync_data: Record<string, unknown> }];
        return [update.sync_data.status, update.sync_data.pr_number, update.sync_data.base_branch];
      });
      // The marker, and the failure that this harness ends the sync with. A retry reads either.
      assertEquals(written, [
        ["in_progress", 7, "main"],
        ["error", 7, "main"]
      ]);
    }
  }
});

for (const [label, retryCount, retired] of [
  ["requeues", 0, "handout_worker_requeue"],
  ["is dead-lettered once its retries run out", 5, "handout_worker_dead_letter"]
] as const) {
  Deno.test({
    name: `a sync that loses its lease on the way reports no success and ${label}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const realNow = Date.now;
      try {
        const { rpcs, returned } = await runForkMerge({
          retryCount,
          // The lease runs out while the job works.
          onMarker: () => (Date.now = () => realNow() + 10 * 60_000),
          rpcAnswers: {
            handout_worker_requeue: { data: "requeued", error: null },
            handout_worker_dead_letter: { data: "dead_lettered", error: null }
          }
        });
        assertEquals(returned, false);
        assertEquals(named(rpcs, "update_repository_metadata_with_lease"), [], "nothing is recorded as delivered");
        assertEquals(named(rpcs, retired).length, 1);
        assertEquals(named(rpcs, "handout_worker_ack"), []);
        assertEquals(
          rpcs.filter((r) => /circuit/.test(r.name) && !r.name.startsWith("get_")),
          [],
          "GitHub is not at fault"
        );
        if (retryCount === 0) {
          const message = named(rpcs, retired)[0].args.p_message as { retry_count: number };
          assertEquals(message.retry_count, 1, "it costs a retry");
        }
      } finally {
        Date.now = realNow;
      }
    }
  });
}
