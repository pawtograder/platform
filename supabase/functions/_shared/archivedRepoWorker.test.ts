/**
 * Verifies that `github-async-worker` treats GitHub's 403 "Repository was archived so is read-only."
 * error as terminal: logged and archived without retrying, dead-lettering, or tripping any org/method
 * circuit breaker, while unrelated 403 errors keep the normal error/circuit-breaker path.
 *
 * Lives in `_shared/` so `npm run test:functions` picks it up automatically (same as
 * `_shared/gitSync/handlerRouting.test.ts`).
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-all _shared/archivedRepoWorker.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import { RequestError } from "npm:octokit";
import * as Sentry from "npm:@sentry/deno@10.10.0";

Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { getGitProvider } = await import("./GitProvider.ts");
const { processEnvelope } = await import("../github-async-worker/index.ts");

type RpcCall = { name: string; args: Record<string, unknown> };
type TableOp = { table: string; ops: Array<[string, unknown[]]> };

function requestError(status: number, message: string, data: unknown = { message }): RequestError {
  return new RequestError(message, status, {
    request: { method: "PUT", url: "https://api.github.com/repos/org/repo/collaborators/alice", headers: {} },
    response: {
      status,
      url: "https://api.github.com/repos/org/repo/collaborators/alice",
      headers: {},
      data
    } as unknown as NonNullable<ConstructorParameters<typeof RequestError>[2]["response"]>
  });
}

function fakeSupabase(rpcAnswers: Record<string, { data: unknown; error: unknown }> = {}) {
  const rpcs: RpcCall[] = [];
  const queries: TableOp[] = [];
  const answer = (q: TableOp) => {
    if (q.table === "repositories") {
      return { data: { is_github_ready: true, creation_error: null }, error: null };
    }
    return { data: null, error: null };
  };
  const builder = (table: string): unknown => {
    const q: TableOp = { table, ops: [] };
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
    return Promise.resolve(rpcAnswers[name] ?? { data: true, error: null });
  };
  const client = { from: builder, rpc, schema: () => ({ from: builder, rpc }) };
  return { client, rpcs, queries };
}

async function runSyncPermissionsWithError(error: unknown, queueName: "async_calls" | "handout_sync" = "async_calls") {
  const { client, rpcs, queries } = fakeSupabase({
    archive: { data: true, error: null },
    handout_worker_ack: { data: "acked", error: null },
    send: { data: 999, error: null }
  });
  const provider = getGitProvider();
  const original = provider.syncRepoPermissions;
  provider.syncRepoPermissions = () => Promise.reject(error);
  try {
    const returned = await processEnvelope(
      client as unknown as Parameters<typeof processEnvelope>[0],
      {
        method: "sync_repo_permissions",
        args: { org: "my-org", repo: "hw1-group-1", courseSlug: "cs101", githubUsernames: ["alice"] },
        class_id: 7,
        log_id: 42,
        retry_count: 0
      },
      {
        msg_id: 123,
        enqueued_at: new Date().toISOString(),
        read_ct: 1,
        queue_name: queueName
      },
      new Sentry.Scope()
    );
    return { returned, rpcs, queries };
  } finally {
    provider.syncRepoPermissions = original;
  }
}

const rpcNames = (rpcs: RpcCall[]) => rpcs.map((r) => r.name);

Deno.test({
  name: "processEnvelope: 403 archived read-only error is terminal on async_calls (no retry, no DLQ, no breaker)",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { returned, rpcs } = await runSyncPermissionsWithError(
      requestError(403, "Repository was archived so is read-only."),
      "async_calls"
    );

    assertEquals(returned, false, "already acked inside processEnvelope; caller must not archive twice");
    const names = rpcNames(rpcs);
    assertEquals(names.filter((n) => n === "archive").length, 1);
    assertEquals(rpcs.find((r) => r.name === "archive")?.args, { queue_name: "async_calls", message_id: 123 });
    assertEquals(
      rpcs.find((r) => r.name === "update_api_gateway_call")?.args.p_status_code,
      403,
      "closes api_gateway_calls row with status 403"
    );
    // Must not open circuit breaker, record async error, requeue, or DLQ.
    assertEquals(names.includes("open_github_circuit"), false);
    assertEquals(names.includes("record_github_async_error"), false);
    assertEquals(names.includes("send"), false);
  }
});

Deno.test({
  name: "processEnvelope: 403 archived read-only error uses claim-checked ack on handout_sync",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { returned, rpcs } = await runSyncPermissionsWithError(
      requestError(403, "Repository was archived so is read-only."),
      "handout_sync"
    );

    assertEquals(returned, false);
    const names = rpcNames(rpcs);
    assertEquals(names.filter((n) => n === "handout_worker_ack").length, 1);
    assertEquals(rpcs.find((r) => r.name === "handout_worker_ack")?.args, { p_msg_id: 123, p_read_ct: 1 });
    assertEquals(names.includes("open_github_circuit"), false);
    assertEquals(names.includes("record_github_async_error"), false);
    assertEquals(names.includes("handout_worker_requeue"), false);
    assertEquals(names.includes("handout_worker_dead_letter"), false);
    assertEquals(names.includes("send"), false);
  }
});

Deno.test({
  name: "processEnvelope: non-archived 403 error is NOT swallowed by the archived-repo branch",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { returned, rpcs } = await runSyncPermissionsWithError(
      requestError(403, "Resource not accessible by integration"),
      "async_calls"
    );

    assertEquals(returned, false);
    const names = rpcNames(rpcs);
    assertEquals(names.includes("open_github_circuit"), true, "generic 403 still opens circuit breaker");
    assertEquals(names.includes("send"), true, "generic 403 still requeues");
  }
});
