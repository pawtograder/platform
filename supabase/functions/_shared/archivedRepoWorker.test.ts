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
import { GitRepoArchivedError } from "./gitSync/errors.ts";

Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { getGitProvider } = await import("./GitProvider.ts");
const { RepositoryMissingError } = await import("./GitHubWrapper.ts");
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
      return {
        data: { is_github_ready: true, creation_error: null, assignment_group_id: null, assignment_groups: null },
        error: null
      };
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

Deno.test({
  name: "processEnvelope: create_repo 403 archived read-only parks repositories.creation_error before acking",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { client, rpcs, queries } = fakeSupabase({
      archive: { data: true, error: null },
      update_api_gateway_call: { data: null, error: null }
    });
    const provider = getGitProvider();
    const originalCreate = provider.createRepoWithProvenance;
    provider.createRepoWithProvenance = () =>
      Promise.reject(requestError(403, "Repository was archived so is read-only."));
    try {
      const returned = await processEnvelope(
        client as unknown as Parameters<typeof processEnvelope>[0],
        {
          method: "create_repo",
          args: {
            org: "my-org",
            repoName: "hw1-alice",
            templateRepo: "my-org/hw1-template",
            courseSlug: "cs101",
            githubUsernames: ["alice"]
          },
          class_id: 7,
          repo_id: 77,
          log_id: 42,
          retry_count: 0
        },
        {
          msg_id: 321,
          enqueued_at: new Date().toISOString(),
          read_ct: 1,
          queue_name: "async_calls"
        },
        new Sentry.Scope()
      );

      assertEquals(returned, false);
      const repoUpdate = queries.find((q) => q.table === "repositories" && q.ops.some(([op]) => op === "update"));
      assertEquals(repoUpdate?.ops.find(([op]) => op === "update")?.[1], [
        { creation_error: "Repository was archived so is read-only." }
      ]);
      const eqOps = repoUpdate?.ops.filter(([op]) => op === "eq").map(([, args]) => args);
      assertEquals(eqOps, [
        ["id", 77],
        ["is_github_ready", false]
      ]);

      const names = rpcNames(rpcs);
      assertEquals(names.filter((n) => n === "archive").length, 1);
      assertEquals(names.includes("open_github_circuit"), false);
      assertEquals(names.includes("record_github_async_error"), false);
      assertEquals(names.includes("send"), false);
    } finally {
      provider.createRepoWithProvenance = originalCreate;
    }
  }
});

Deno.test({
  name: "processEnvelope: setup_handout_repo 403 archived read-only records terminal gave_up event and falls back to claim release on RPC error",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    for (const recordError of [false, true]) {
      const rpcs: RpcCall[] = [];
      const queries: TableOp[] = [];
      const archivedErr = requestError(403, "Repository was archived so is read-only.");
      const builder = (table: string): unknown => {
        const ops: Array<[string, unknown[]]> = [];
        queries.push({ table, ops });
        const proxy: unknown = new Proxy(
          {},
          {
            get(_t, prop) {
              if (prop === "then") {
                return (resolve: (v: unknown) => void) => {
                  const select = ops.find(([op]) => op === "select")?.[1][0];
                  if (table === "assignments") {
                    if (select === "*, classes(slug,github_org,forgejo_org)") {
                      // Inside setupHandoutRepo after claim_assignment_repo_setup has acquired setupClaimToken.
                      resolve({ data: null, error: archivedErr });
                      return;
                    }
                    resolve({ data: { classes: { github_org: "my-org" } }, error: null });
                    return;
                  }
                  resolve({ data: null, error: null });
                };
              }
              return (...args: unknown[]) => {
                ops.push([String(prop), args]);
                return proxy;
              };
            }
          }
        );
        return proxy;
      };
      const rpc = (name: string, args: Record<string, unknown> = {}) => {
        rpcs.push({ name, args });
        if (name === "claim_assignment_repo_setup") return Promise.resolve({ data: "claimed", error: null });
        if (name === "record_assignment_repo_setup_event") {
          return Promise.resolve(
            recordError ? { data: null, error: new Error("db blip") } : { data: "recorded", error: null }
          );
        }
        return Promise.resolve({ data: true, error: null });
      };
      const client = { from: builder, rpc, schema: () => ({ from: builder, rpc }) };

      const returned = await processEnvelope(
        client as unknown as Parameters<typeof processEnvelope>[0],
        {
          method: "setup_handout_repo",
          args: { assignment_id: 55, org: "my-org", generation: 3 },
          class_id: 7,
          log_id: 42,
          retry_count: 0
        },
        {
          msg_id: 456,
          enqueued_at: new Date().toISOString(),
          read_ct: 1,
          queue_name: "async_calls"
        },
        new Sentry.Scope()
      );

      assertEquals(returned, false);
      const eventRpc = rpcs.find((r) => r.name === "record_assignment_repo_setup_event");
      assertEquals(eventRpc?.args.p_assignment_id, 55);
      assertEquals(eventRpc?.args.p_kind, "handout");
      assertEquals(eventRpc?.args.p_event, "gave_up");
      assertEquals(eventRpc?.args.p_expected_generation, 3);
      assertEquals(eventRpc?.args.p_increment_failures, true);
      assertEquals(typeof eventRpc?.args.p_claim_token, "string");

      const releaseUpdate = queries.find(
        (q) => q.table === "assignment_repo_setup" && q.ops.some(([op]) => op === "update")
      );
      assertEquals(Boolean(releaseUpdate), recordError);

      const names = rpcNames(rpcs);
      assertEquals(names.filter((n) => n === "archive").length, 1);
      assertEquals(names.includes("open_github_circuit"), false);
      assertEquals(names.includes("send"), false);
    }
  }
});

Deno.test({
  name: "processEnvelope: sync_repo_to_handout on handout_sync treats REST 403 and git push GitRepoArchivedError as terminal",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const toSha = "1".repeat(40);
    const errors: unknown[] = [
      requestError(403, "Repository was archived so is read-only."),
      new GitRepoArchivedError(
        "git push: repository was archived so is read-only: remote: Repository was archived so is read-only."
      )
    ];

    for (const archivedErr of errors) {
      const rpcs: RpcCall[] = [];
      const repoUpdates: Array<Record<string, unknown>> = [];
      const openPr = {
        pr_number: 19,
        pr_url: "https://github.com/my-org/hw1-alice/pull/19",
        pr_state: "open",
        branch_name: "sync-to-0000000"
      };
      const builder = (table: string): unknown => {
        const ops: Array<[string, unknown[]]> = [];
        const proxy: unknown = new Proxy(
          {},
          {
            get(_t, prop) {
              if (prop === "then") {
                return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
                  const select = ops.find(([op]) => op === "select")?.[1][0];
                  const updateOp = ops.find(([op]) => op === "update");
                  const isUpdate = Boolean(updateOp);
                  if (table === "repositories" && !isUpdate && select === "class_id") {
                    // First read inside syncRepositoryToHandoutGit: inject the archived-repo 403.
                    reject(archivedErr);
                    return;
                  }
                  if (
                    table === "repositories" &&
                    !isUpdate &&
                    typeof select === "string" &&
                    select.startsWith("synced_handout_sha")
                  ) {
                    resolve({
                      data: {
                        synced_handout_sha: null,
                        synced_repo_sha: null,
                        desired_handout_sha: toSha,
                        sync_data: openPr,
                        assignments: { latest_template_sha: toSha }
                      },
                      error: null
                    });
                    return;
                  }
                  if (isUpdate) {
                    if (table === "repositories" && updateOp?.[1][0]) {
                      repoUpdates.push(updateOp[1][0] as Record<string, unknown>);
                    }
                    resolve({ data: [{ id: 1 }], error: null });
                    return;
                  }
                  resolve({ data: null, error: null });
                };
              }
              return (...args: unknown[]) => {
                ops.push([String(prop), args]);
                return proxy;
              };
            }
          }
        );
        return proxy;
      };
      const rpc = (name: string, args: Record<string, unknown> = {}) => {
        rpcs.push({ name, args });
        if (name === "handout_worker_ack") return Promise.resolve({ data: "acked", error: null });
        return Promise.resolve({ data: true, error: null });
      };
      const client = { from: builder, rpc, schema: () => ({ from: builder, rpc }) };

      const returned = await processEnvelope(
        client as unknown as Parameters<typeof processEnvelope>[0],
        {
          method: "sync_repo_to_handout",
          args: {
            repository_id: 1,
            repository_full_name: "my-org/hw1-alice",
            template_repo: "my-org/hw1-template",
            from_sha: null,
            to_sha: toSha,
            assignment_title: "hw1"
          },
          class_id: 7,
          log_id: 42,
          retry_count: 0
        },
        {
          msg_id: 789,
          enqueued_at: new Date().toISOString(),
          read_ct: 2,
          queue_name: "handout_sync"
        },
        new Sentry.Scope()
      );

      assertEquals(returned, false);
      const names = rpcNames(rpcs);
      assertEquals(names.filter((n) => n === "handout_worker_ack").length, 1);
      assertEquals(rpcs.find((r) => r.name === "handout_worker_ack")?.args, { p_msg_id: 789, p_read_ct: 2 });
      assertEquals(rpcs.find((r) => r.name === "update_api_gateway_call")?.args.p_status_code, 403);
      const errorUpdate = repoUpdates[repoUpdates.length - 1];
      assertEquals(typeof errorUpdate?.sync_blocked_at, "string");
      assertEquals(
        typeof errorUpdate?.sync_block_reason === "string" &&
          errorUpdate.sync_block_reason.startsWith("repo_archived:"),
        true
      );
      const syncData = errorUpdate?.sync_data as Record<string, unknown>;
      assertEquals(syncData?.pr_number, 19);
      assertEquals(syncData?.pr_state, "open");
      assertEquals(syncData?.terminal_reason, "repo_archived");
      assertEquals(syncData?.blocked_handout_sha, toSha);

      assertEquals(names.includes("open_github_circuit"), false);
      assertEquals(names.includes("record_github_async_error"), false);
      assertEquals(names.includes("handout_worker_requeue"), false);
      assertEquals(names.includes("handout_worker_dead_letter"), false);
      assertEquals(names.includes("send"), false);
    }
  }
});

/**
 * Delivers one permission sync against these `repositories` rows, which the fake filters as PostgREST would. Returns what
 * the provider was asked for and which rows were updated.
 */
async function syncAgainstRows(
  rows: Array<{ id: number; class_id: number; git_provider: string; repository: string; github_org: string | null }>,
  syncPermissions?: () => Promise<never>
) {
  const rpcs: string[] = [];
  const updated: unknown[] = [];
  const from = (table: string) => {
    let found = rows as Array<Record<string, unknown>>;
    let isUpdate = false;
    let isSingle = false;
    const answer = () => {
      if (table === "assignment_groups") return { archived_at: "2026-12-31T00:00:00Z", assignment_groups_members: [] };
      if (table !== "repositories") return null;
      if (isUpdate) updated.push(...found.map((row) => row.id));
      const data = found.map(({ github_org, ...row }) => ({
        ...row,
        profile_id: null,
        is_github_ready: true,
        synced_repo_sha: "abc",
        creation_error: null,
        assignment_group_id: 5,
        assignment_groups: { archived_at: "2026-12-31T00:00:00Z" },
        classes: { github_org }
      }));
      return isSingle ? (data[0] ?? null) : data;
    };
    const chain: Record<string, unknown> = {
      select: () => chain,
      update: () => ((isUpdate = true), chain),
      eq: (column: string, value: unknown) => {
        if (table === "repositories") found = found.filter((row) => row[column] === value);
        return chain;
      },
      maybeSingle: () => ((isSingle = true), chain),
      single: () => chain,
      insert: () => chain,
      then: (resolve: (v: unknown) => void) => resolve({ data: answer(), error: null })
    };
    return chain;
  };
  const rpc = (name: string) => {
    rpcs.push(name);
    return Promise.resolve({ data: name === "send" ? 999 : true, error: null });
  };
  const provider = getGitProvider();
  const original = provider.syncRepoPermissions;
  const synced: unknown[][] = [];
  provider.syncRepoPermissions = ((...args: unknown[]) => {
    synced.push(args.slice(0, 4));
    return syncPermissions?.() ?? Promise.resolve({ madeChanges: true, removalsSkipped: false });
  }) as typeof provider.syncRepoPermissions;
  try {
    const done = await processEnvelope(
      { from, rpc, schema: () => ({ from, rpc }) } as unknown as Parameters<typeof processEnvelope>[0],
      {
        method: "sync_repo_permissions",
        args: { org: "my-org", repo: "my-repo", courseSlug: "cs101", githubUsernames: ["alice"] },
        class_id: 7,
        log_id: 42,
        retry_count: 0
      },
      { msg_id: 123, enqueued_at: new Date().toISOString(), read_ct: 1, queue_name: "async_calls" },
      new Sentry.Scope()
    );
    return { done, synced, updated, rpcs };
  } finally {
    provider.syncRepoPermissions = original;
  }
}

const BARE = { id: 1, class_id: 7, git_provider: "github", repository: "my-repo", github_org: "My-Org" };

Deno.test({
  name: "sync_repo_permissions: a repository stored without its organization loses an archived group's members",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { done, synced, rpcs } = await syncAgainstRows([BARE]);
    assertEquals(done, true);
    assertEquals(synced, [["my-org", "my-repo", "cs101", []]]);
    assertEquals(rpcs.includes("send"), false, "the job is done, not requeued");
  }
});

Deno.test({
  name: "sync_repo_permissions: a bare name counts only in the class's own organization, on GitHub, in this class",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    for (const change of [
      { github_org: "other-org" },
      { github_org: null },
      { class_id: 8 },
      { git_provider: "forgejo" }
    ]) {
      const { done, synced } = await syncAgainstRows([{ ...BARE, ...change }]);
      assertEquals([done, synced], [false, []], JSON.stringify(change));
    }
  }
});

Deno.test({
  name: "sync_repo_permissions: a row with the full name is preferred, and a missing bare one is the row that is parked",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const missing = () => Promise.reject(new RepositoryMissingError("my-org/my-repo"));
    const both = await syncAgainstRows([BARE, { ...BARE, id: 2, repository: "my-org/my-repo" }], missing);
    assertEquals([both.synced.length, both.updated], [1, [2]]);
    const bare = await syncAgainstRows([BARE], missing);
    assertEquals([bare.synced.length, bare.updated], [1, [1]]);
  }
});

Deno.test({
  name: "sync_repo_permissions: parking a missing bare repository leaves another class's row with the full name alone",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const missing = () => Promise.reject(new RepositoryMissingError("my-org/my-repo"));
    const otherClass = { ...BARE, id: 2, class_id: 8, repository: "my-org/my-repo" };
    for (const rows of [
      [BARE, otherClass],
      [otherClass, BARE]
    ]) {
      const { synced, updated } = await syncAgainstRows(rows, missing);
      assertEquals([synced.length, updated], [1, [BARE.id]]);
    }
  }
});
