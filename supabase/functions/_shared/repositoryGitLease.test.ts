/**
 * The repository lease helpers against a fake of the three lease functions.
 *
 * Run from supabase/functions: deno test --no-check --allow-env _shared/repositoryGitLease.test.ts
 */
import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@^1";
import { FakeTime } from "jsr:@std/testing@^1/time";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  type HeldRepositoryLease,
  leaseRetryDelaySeconds,
  octokitUnderLease,
  RepositoryLeaseBusyError,
  RepositoryLeaseLostError,
  syncPermissionsUnderLease,
  withRepositoryLease,
  writeUnderLease
} from "./repositoryGitLease.ts";
import type { Database } from "./SupabaseTypes.d.ts";

type Answer = { data?: unknown; error?: unknown };

function fakeClient(answers: Record<string, (nth: number) => Answer> = {}) {
  const calls: string[] = [];
  const rpc = (name: string) => {
    calls.push(name);
    const nth = calls.filter((c) => c === name).length;
    const result = Promise.resolve({ data: true, error: null, ...answers[name]?.(nth) });
    return Object.assign(result, { abortSignal: () => result });
  };
  return { client: { rpc } as unknown as SupabaseClient<Database>, calls };
}
const ACQUIRE = "acquire_repository_git_lease";
const RENEW = "renew_repository_git_lease";
const RELEASE = "release_repository_git_lease";
const ENQUEUE = "enqueue_sync_repo_permissions_for_repo";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

Deno.test("withRepositoryLease: runs the work under the lease and releases it, also when the work fails", async () => {
  const { client, calls } = fakeClient();
  assertEquals(await withRepositoryLease(client, 1, "sync_repo_permissions", () => Promise.resolve("done")), "done");
  const failing = () => withRepositoryLease(client, 1, "sync_repo_permissions", () => Promise.reject(new Error("no")));
  await assertRejects(failing, Error, "no");
  assertEquals(calls, [ACQUIRE, RELEASE, ACQUIRE, RELEASE]);
});

Deno.test("withRepositoryLease: a held lease runs nothing, and an error taking it is not taken for one", async () => {
  let ran = false;
  const work = () => {
    ran = true;
    return Promise.resolve();
  };
  const busy = fakeClient({ [ACQUIRE]: () => ({ data: false }) });
  await assertRejects(
    () => withRepositoryLease(busy.client, 1, "sync_repo_permissions", work),
    RepositoryLeaseBusyError
  );
  const down = fakeClient({ [ACQUIRE]: () => ({ data: null, error: new Error("database down") }) });
  await assertRejects(() => withRepositoryLease(down.client, 1, "sync_repo_permissions", work), Error, "database down");
  assertEquals([ran, busy.calls, down.calls], [false, [ACQUIRE], [ACQUIRE]]);
});

Deno.test("withRepositoryLease: renews while the work runs, and ends it when the lease is lost", async () => {
  const { client, calls } = fakeClient({ [RENEW]: (nth) => ({ data: nth < 3 }) });
  // The work ignores the signal and returns normally, which must still not count as success.
  const run = withRepositoryLease(
    client,
    1,
    "sync_repo_to_handout",
    async (lease) => {
      lease.assertHeld();
      await new Promise((resolve) => lease.signal.addEventListener("abort", resolve));
      assertThrows(() => lease.assertHeld(), RepositoryLeaseLostError);
      await sleep(30);
      return "done";
    },
    { renewEveryMs: 5 }
  );
  await assertRejects(() => run, RepositoryLeaseLostError);
  assertEquals(calls.filter((c) => c === RENEW).length, 3, "no renewal after the lease is lost, or after the work");
});

/** Runs until its lease is lost, and tells after how many milliseconds that was. */
const untilLost = (time: FakeTime, startedAt = time.now) => {
  const seen: { lostAfter?: number } = {};
  const work = (lease: HeldRepositoryLease) =>
    new Promise<void>((_resolve, reject) =>
      lease.signal.addEventListener("abort", () => {
        seen.lostAfter = time.now - startedAt;
        reject(new Error("fetch aborted"));
      })
    );
  return { seen, work };
};

Deno.test("withRepositoryLease: renewals that fail or never answer end the work before the lease expires", async () => {
  const never = () => new Promise<never>(() => {});
  for (const renew of [() => Promise.resolve({ data: null, error: new Error("timeout") }), never]) {
    using time = new FakeTime();
    const calls: string[] = [];
    const rpc = (name: string) => {
      calls.push(name);
      const result = name === RENEW ? renew() : Promise.resolve({ data: true, error: null });
      return Object.assign(result, { abortSignal: () => result });
    };
    const { seen, work } = untilLost(time);
    const client = { rpc } as unknown as SupabaseClient<Database>;
    const run = withRepositoryLease(client, 1, "sync_repo_to_handout", work, { ttlSeconds: 120 });
    const failed = assertRejects(() => run, RepositoryLeaseLostError);
    await time.tickAsync(109_999);
    assertEquals(seen.lostAfter, undefined, "a renewal that may still succeed doesn't end the work early");
    await time.tickAsync(1);
    assertEquals(seen.lostAfter, 110_000);
    await failed;
    assertEquals(calls.at(-1), RELEASE);
  }
});

Deno.test("withRepositoryLease: a renewal answered late counts from when it was sent", async () => {
  using time = new FakeTime();
  let answer = (_: unknown) => {};
  const rpc = (name: string) => {
    const nth = name === RENEW ? new Promise((r) => (answer = r)) : Promise.resolve({ data: true, error: null });
    return Object.assign(nth, { abortSignal: () => nth });
  };
  const { seen, work } = untilLost(time);
  const client = { rpc } as unknown as SupabaseClient<Database>;
  const run = withRepositoryLease(client, 1, "sync_repo_to_handout", work, { ttlSeconds: 120, renewEveryMs: 40_000 });
  const failed = assertRejects(() => run, RepositoryLeaseLostError);
  await time.tickAsync(50_000);
  answer({ data: true, error: null });
  // Sent at 40 s, so it lasts to 160 s, less the 10 s margin. The next renewals never answer.
  await time.tickAsync(99_999);
  assertEquals(seen.lostAfter, undefined);
  await time.tickAsync(1);
  assertEquals(seen.lostAfter, 150_000);
  await failed;
});

Deno.test("writeUnderLease: no write without the lease, and no success when it is lost during the write", async () => {
  let held = false;
  const writes: string[] = [];
  const lease = {
    signal: new AbortController().signal,
    assertHeld: () => {
      if (!held) throw new RepositoryLeaseLostError(1);
    }
  };
  await assertRejects(
    () => writeUnderLease(lease, () => Promise.resolve(writes.push("never"))),
    RepositoryLeaseLostError
  );
  held = true;
  assertEquals(await writeUnderLease(lease, () => Promise.resolve("written")), "written");
  await assertRejects(
    () =>
      writeUnderLease(lease, () => {
        writes.push("late");
        held = false;
        return Promise.resolve();
      }),
    RepositoryLeaseLostError
  );
  assertEquals(writes, ["late"]);
  assertEquals(await writeUnderLease(undefined, () => Promise.resolve("no lease")), "no lease");
});

Deno.test(
  "octokitUnderLease: stops new requests, aborts the one in flight, and fails a write that outlived it",
  async () => {
    const lost = new AbortController();
    const lease = {
      signal: lost.signal,
      assertHeld: () => {
        if (lost.signal.aborted) throw new RepositoryLeaseLostError(1);
      }
    };
    const sent: string[] = [];
    let onSend = () => {};
    const client = {
      request: (route: string, params: { request: { signal: AbortSignal }; owner?: string }) => {
        sent.push(`${route} ${params.owner} ${params.request.signal === lost.signal}`);
        onSend();
        return Promise.resolve({ data: "ok" });
      },
      graphql: (query: string) => client.request(query, { request: { signal: lost.signal } }),
      auth: () => "token"
    };
    const guarded = octokitUnderLease(client, lease) as unknown as {
      request: (route: string, params?: object) => Promise<unknown>;
      graphql: (query: string) => Promise<unknown>;
      auth: () => string;
    };
    await guarded.request("PATCH /ref", { owner: "org" });
    onSend = () => lost.abort();
    await assertRejects(() => guarded.request("PATCH /ref", { owner: "org" }), RepositoryLeaseLostError);
    for (const request of [() => guarded.request("GET /ref"), () => guarded.graphql("mutation")]) {
      await assertRejects(request, RepositoryLeaseLostError);
    }
    assertEquals([sent, guarded.auth()], [["PATCH /ref org true", "PATCH /ref org true"], "token"]);
    assertEquals(octokitUnderLease(client, undefined), client);
  }
);

Deno.test("withRepositoryLease: a failed release doesn't undo finished work", async () => {
  const { client } = fakeClient({ [RELEASE]: () => ({ error: new Error("database down") }) });
  assertEquals(await withRepositoryLease(client, 1, "sync_repo_permissions", () => Promise.resolve(3)), 3);
});

Deno.test("syncPermissionsUnderLease: waits for a busy repository, then queues the sync and says so", async () => {
  const freed = fakeClient({ [ACQUIRE]: (nth) => ({ data: nth === 2 }) });
  assertEquals(
    await syncPermissionsUnderLease(freed.client, 1, () => Promise.resolve("synced"), { waitMs: 1 }),
    "synced"
  );
  assertEquals(freed.calls, [ACQUIRE, ACQUIRE, RELEASE]);

  const busy = fakeClient({ [ACQUIRE]: () => ({ data: false }) });
  await assertRejects(
    () => syncPermissionsUnderLease(busy.client, 1, () => Promise.resolve(), { waitMs: 1 }),
    RepositoryLeaseBusyError
  );
  assertEquals(busy.calls, [ACQUIRE, ACQUIRE, ACQUIRE, ENQUEUE]);
});

Deno.test("syncPermissionsUnderLease: gives the sync its lease, and queues another when that is lost", async () => {
  const { client, calls } = fakeClient({ [RENEW]: () => ({ data: false }) });
  using time = new FakeTime();
  const run = syncPermissionsUnderLease(client, 1, async (lease) => {
    await new Promise((resolve) => lease.signal.addEventListener("abort", resolve));
    return { madeChanges: true };
  });
  const failed = assertRejects(() => run, RepositoryLeaseLostError);
  await time.tickAsync(40_000);
  await failed;
  assertEquals(calls, [ACQUIRE, RENEW, RELEASE, ENQUEUE]);
});

Deno.test("leaseRetryDelaySeconds: 10 to 30 seconds", () => {
  assertEquals([leaseRetryDelaySeconds(() => 0), leaseRetryDelaySeconds(() => 0.999)], [10, 30]);
});
