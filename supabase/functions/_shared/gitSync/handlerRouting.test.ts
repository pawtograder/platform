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
  /** What each named RPC answers. Unlisted RPCs answer `{ data: null, error: null }`. */
  rpcAnswers?: Record<string, { data: unknown; error: unknown }>;
  /** Whether a guarded `repositories` update matches its row. False makes the job lose the race. */
  updatesApply?: boolean;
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
      select.includes("synced_handout_sha")
    ) {
      return {
        data: {
          is_github_ready: true,
          archive_generation: 0,
          synced_handout_sha: null,
          synced_repo_sha: null,
          desired_handout_sha: toSha,
          sync_data: {},
          assignments: { latest_template_sha: toSha }
        },
        error: null
      };
    }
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
    return Promise.resolve(options.rpcAnswers?.[name] ?? { data: null, error: null });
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
          assignment_title: "hw"
        },
        class_id: 9,
        retry_count: 0,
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
      for (const url of fetched) assertEquals(url, "https://api.github.com/app/installations");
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
