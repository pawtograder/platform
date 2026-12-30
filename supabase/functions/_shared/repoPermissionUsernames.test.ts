import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { syncAuthoritativeGroupRepoPermissions, syncCurrentRepoPermissions } from "./repoPermissionUsernames.ts";
import type { Database } from "./SupabaseTypes.d.ts";

const student = (github_username: string | null, overrides = {}) => ({
  user_roles: { role: "student", disabled: false, github_org_confirmed: true, users: { github_username }, ...overrides }
});
type Group = { archived_at: string | null; assignment_groups_members: ReturnType<typeof student>[] };

/** Answers each read of the group with the next of `states`, and the last one from then on. */
function database(states: (Group | Error)[], requeued: number[] = []) {
  let reads = 0;
  const query = {
    select: () => query,
    eq: () => query,
    single: () => {
      const state = states[Math.min(reads++, states.length - 1)];
      return Promise.resolve(state instanceof Error ? { data: null, error: state } : { data: state, error: null });
    }
  };
  const rpc = (fn: string, args: { p_repo_id?: number }) => {
    if (fn === "enqueue_sync_repo_permissions_for_repo" && args.p_repo_id !== undefined) {
      requeued.push(args.p_repo_id);
    }
    return Promise.resolve({ data: null, error: null });
  };
  return { from: () => query, rpc } as unknown as SupabaseClient<Database>;
}
const group = (...members: ReturnType<typeof student>[]): Group => ({
  archived_at: null,
  assignment_groups_members: members
});
const archived: Group = { archived_at: "2026-12-29T00:00:00Z", assignment_groups_members: [] };
const synced = { madeChanges: false, removalsSkipped: false };

async function applied(states: (Group | Error)[], queued: string[], assignment_group_id: number | null = 7) {
  const calls: string[][] = [];
  await syncCurrentRepoPermissions(database(states), { assignment_group_id }, queued, (usernames) => {
    calls.push(usernames);
    return Promise.resolve(synced);
  });
  return calls;
}

Deno.test("a message from before the group was archived, delivered after it, gives nobody access", async () => {
  // The archiving queued []. In either order of delivery, both messages apply [].
  assertEquals(await applied([archived], []), [[]]);
  assertEquals(await applied([archived], ["alice", "bob"]), [[]]);
});

Deno.test("an archived group gives nobody access even if a membership row is left", async () => {
  assertEquals(await applied([{ ...archived, assignment_groups_members: [student("alice")] }], ["alice"]), [[]]);
});

Deno.test("an active group's current members replace the queued list", async () => {
  assertEquals(await applied([group(student("carol"), student("bob"))], ["alice", "bob"]), [["bob", "carol"]]);
});

Deno.test("only confirmed, enabled students with a GitHub account count", async () => {
  const members = group(
    student("alice"),
    student("unconfirmed", { github_org_confirmed: false }),
    student("dropped", { disabled: true }),
    student("grader", { role: "grader" }),
    student(null)
  );
  assertEquals(await applied([members], []), [["alice"]]);
});

Deno.test("a group archived during the sync is synced again", async () => {
  assertEquals(await applied([group(student("alice")), archived], ["alice"]), [["alice"], []]);
});

Deno.test("the sync reports a group that was archived by its last read", async () => {
  const sync = () => Promise.resolve(synced);
  for (const [states, archivedNow] of [
    [[group(student("alice"))], false],
    [[group(student("alice")), archived], true],
    // Nobody had access before either, so the list doesn't change.
    [[group(), archived], true],
    [[group()], false]
  ] as [Group[], boolean][]) {
    const result = await syncAuthoritativeGroupRepoPermissions(database(states), 7, sync);
    assertEquals(result.archived, archivedNow);
  }
});

Deno.test("an individual repository keeps the queued list", async () => {
  assertEquals(await applied([new Error("not read")], ["alice"], null), [["alice"]]);
});

Deno.test("a group that can't be read fails the job and changes nothing", async () => {
  let calls = 0;
  await assertRejects(
    () =>
      syncCurrentRepoPermissions(database([new Error("timeout")]), { assignment_group_id: 7 }, ["alice"], () => {
        calls++;
        return Promise.resolve(synced);
      }),
    Error,
    "timeout"
  );
  assertEquals(calls, 0);
});

Deno.test("skipped collaborator removals fail the sync for both group and individual repos", async () => {
  const skipped = () => Promise.resolve({ madeChanges: false, removalsSkipped: true });
  await assertRejects(
    () => syncCurrentRepoPermissions(database([archived]), { assignment_group_id: 7 }, [], skipped),
    Error,
    "collaborator removals were skipped"
  );
  await assertRejects(
    () =>
      syncCurrentRepoPermissions(database([new Error("not read")]), { assignment_group_id: null }, ["alice"], skipped),
    Error,
    "collaborator removals were skipped"
  );
});

Deno.test(
  "direct group sync requeues the repository when removals are skipped or membership keeps changing",
  async () => {
    const requeuedSkipped: number[] = [];
    await assertRejects(
      () =>
        syncAuthoritativeGroupRepoPermissions(
          database([archived], requeuedSkipped),
          7,
          () => Promise.resolve({ madeChanges: false, removalsSkipped: true }),
          42
        ),
      Error,
      "collaborator removals were skipped"
    );
    assertEquals(requeuedSkipped, [42]);

    const requeuedChurn: number[] = [];
    await assertRejects(
      () =>
        syncAuthoritativeGroupRepoPermissions(
          database([group(student("alice")), group(student("bob")), group(student("carol")), archived], requeuedChurn),
          7,
          () => Promise.resolve({ madeChanges: true, removalsSkipped: false }),
          99
        ),
      Error,
      "kept changing"
    );
    assertEquals(requeuedChurn, [99]);
  }
);
