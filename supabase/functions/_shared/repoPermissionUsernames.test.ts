import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  type RepositoryOwner,
  type SyncCollaborators,
  syncAuthoritativeIndividualRepoPermissions,
  syncAuthoritativeGroupRepoPermissions,
  syncCurrentRepoPermissions,
  syncLeasedIndividualRepoPermissions
} from "./repoPermissionUsernames.ts";
import { RepositoryLeaseLostError } from "./repositoryGitLease.ts";
import type { Database } from "./SupabaseTypes.d.ts";

/** A user whose account id was recorded, as linking an account does. */
const linked = (github_username: string | null) => ({ github_username, github_user_id: github_username && "11" });
const student = (github_username: string | null, overrides = {}) => ({
  user_roles: {
    role: "student",
    disabled: false,
    github_org_confirmed: true,
    users: linked(github_username),
    ...overrides
  }
});
type Group = { archived_at: string | null; assignment_groups_members: ReturnType<typeof student>[] };

type Enrollment = Record<string, unknown> & { users: { github_username: string | null } };
const enrollment = (github_username: string | null, overrides = {}): Enrollment => ({
  private_profile_id: "p",
  class_id: 1,
  role: "student",
  disabled: false,
  github_org_confirmed: true,
  users: linked(github_username),
  ...overrides
});

/**
 * Answers each read of the group, or of an individual repository's owner, with the next of `states`, and the last one
 * from then on. The owner's filters are applied, as Postgres would.
 */
function database(
  states: (Group | Enrollment | Error)[],
  requeued: number[] = [],
  acquire: () => Promise<boolean> = () => Promise.resolve(true)
) {
  let reads = 0;
  const next = () => {
    const state = states[Math.min(reads++, states.length - 1)];
    return state instanceof Error ? { data: null, error: state } : { data: state, error: null };
  };
  const from = () => {
    const filters: [string, unknown][] = [];
    const query = {
      select: () => query,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return query;
      },
      single: () => Promise.resolve(next()),
      then: (done: (result: unknown) => void) => {
        const { data, error } = next();
        const row = data as Enrollment | null;
        done({ data: row && filters.every(([column, value]) => row[column] === value) ? [row] : [], error });
      }
    };
    return query;
  };
  const rpc = (fn: string, args: { p_repo_id?: number }) => {
    if (fn === "enqueue_sync_repo_permissions_for_repo" && args.p_repo_id !== undefined) {
      requeued.push(args.p_repo_id);
    }
    if (fn === "acquire_repository_git_lease") return acquire().then((data) => ({ data, error: null }));
    return Promise.resolve({ data: true, error: null });
  };
  return { from, rpc } as unknown as SupabaseClient<Database>;
}
const group = (...members: ReturnType<typeof student>[]): Group => ({
  archived_at: null,
  assignment_groups_members: members
});
const archived: Group = { archived_at: "2026-12-29T00:00:00Z", assignment_groups_members: [] };
const synced = { madeChanges: false, removalsSkipped: false };

const groupRepo = { assignment_group_id: 7, profile_id: null, class_id: 1 };
const soloRepo = { assignment_group_id: null, profile_id: "p", class_id: 1 };
const staffRepo = { assignment_group_id: null, profile_id: null, class_id: 1 };

async function applied(
  states: (Group | Enrollment | Error)[],
  queued: string[],
  repository = groupRepo as RepositoryOwner
) {
  const calls: string[][] = [];
  await syncCurrentRepoPermissions(database(states), repository, queued, (usernames) => {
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

Deno.test("a staff repository keeps the queued list", async () => {
  assertEquals(await applied([new Error("not read")], ["alice"], staffRepo), [["alice"]]);
});

Deno.test("an individual repository gets its current owner, whatever the queued list says", async () => {
  assertEquals(await applied([enrollment("alice")], ["alice"], soloRepo), [["alice"]]);
  assertEquals(await applied([enrollment("alice-renamed")], ["alice"], soloRepo), [["alice-renamed"]]);
  // Queued before the student was confirmed.
  assertEquals(await applied([enrollment("alice")], [], soloRepo), [["alice"]]);
  for (const change of [
    { disabled: true },
    { github_org_confirmed: false },
    { role: "grader" },
    { private_profile_id: "other" },
    { class_id: 2 },
    { users: { github_username: null } }
  ]) {
    assertEquals(await applied([enrollment("alice", change)], ["alice"], soloRepo), [[]], JSON.stringify(change));
  }
});

Deno.test("an owner disabled or renamed during the sync is synced again", async () => {
  const [alice, disabled] = [enrollment("alice"), enrollment("alice", { disabled: true })];
  assertEquals(await applied([alice, disabled], ["alice"], soloRepo), [["alice"], []]);
  assertEquals(await applied([alice, enrollment("al")], ["alice"], soloRepo), [["alice"], ["al"]]);
});

Deno.test("an owner that can't be read fails the job and changes nothing", async () => {
  await assertRejects(() => applied([new Error("timeout")], ["alice"], soloRepo), Error, "timeout");
});

Deno.test("a sync gets its lease, and a lease lost during it is not a success", async () => {
  for (const repository of [groupRepo, soloRepo, staffRepo]) {
    let held = true;
    const lease = {
      signal: new AbortController().signal,
      assertHeld: () => {
        if (!held) throw new RepositoryLeaseLostError(1);
      }
    };
    const state = repository === groupRepo ? group(student("alice")) : enrollment("alice");
    const seen: unknown[] = [];
    const run = () =>
      syncCurrentRepoPermissions(
        database([state]),
        repository,
        ["alice"],
        (_usernames, given) => {
          seen.push(given);
          held = false;
          return Promise.resolve(synced);
        },
        lease
      );
    await assertRejects(run, RepositoryLeaseLostError);
    await assertRejects(run, RepositoryLeaseLostError);
    assertEquals(seen, [lease], "the second run writes nothing");
  }
});

Deno.test("a group that can't be read fails the job and changes nothing", async () => {
  let calls = 0;
  await assertRejects(
    () =>
      syncCurrentRepoPermissions(database([new Error("timeout")]), groupRepo, ["alice"], () => {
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
    () => syncCurrentRepoPermissions(database([archived]), groupRepo, [], skipped),
    Error,
    "collaborator removals were skipped"
  );
  await assertRejects(
    () => syncCurrentRepoPermissions(database([enrollment("alice")]), soloRepo, ["alice"], skipped),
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

Deno.test("a student renamed while the sync waits for the lease gets access under the new login only", async () => {
  const states = [enrollment("alice")];
  // The student is renamed while another job holds the repository.
  const acquire = () => {
    states[0] = enrollment("alice-renamed");
    return Promise.resolve(true);
  };
  const granted: string[][] = [];
  await syncLeasedIndividualRepoPermissions(
    database(states, [], acquire),
    { profile_id: "p", class_id: 1 },
    (usernames, lease) => {
      lease?.assertHeld();
      granted.push(usernames);
      return Promise.resolve(synced);
    },
    5
  );
  assertEquals(granted, [["alice-renamed"]]);
});

Deno.test("a sync gets the account ids recorded for the logins, and runs again when one changes", async () => {
  const withId = (login: string, id: string | null) => ({ github_username: login, github_user_id: id });
  const runs: [string, string | null][][] = [];
  const sync: SyncCollaborators = (_usernames, _lease, accountIds) => {
    runs.push([...accountIds!]);
    return Promise.resolve(synced);
  };
  const members = group(
    student("Alice", { users: withId("Alice", "11") }),
    student("legacy", { users: withId("legacy", null) })
  );
  await syncAuthoritativeGroupRepoPermissions(database([members]), 7, sync);
  // One without an id is named as such, and not left out: it would pass for a login that needs no check.
  const expected: [string, string | null][] = [
    ["alice", "11"],
    ["legacy", null]
  ];
  assertEquals(runs.splice(0), [expected]);

  const states = [enrollment("a", { users: withId("a", "11") }), enrollment("a", { users: withId("a", "12") })];
  await syncAuthoritativeIndividualRepoPermissions(database(states), { profile_id: "p", class_id: 1 }, sync);
  assertEquals(runs, [[["a", "11"]], [["a", "12"]]]);
});

Deno.test(
  "a group with a member who can't be verified is synced once without who left, and fails as the sync did",
  async () => {
    const withId = (login: string, id: string | null) => ({ users: { github_username: login, github_user_id: id } });
    const [bob, carol] = [student("Bob", withId("Bob", "12")), student("Carol", withId("Carol", "33"))];
    for (const [aliceId, others, expected] of [
      [null, [], [["alice", null]]],
      ["11", [], [["alice", "11"]]],
      [
        null,
        [carol],
        [
          ["alice", null],
          ["carol", "33"]
        ]
      ]
    ] as [string | null, ReturnType<typeof student>[], [string, string | null][]][]) {
      // Bob has access and left before the group was read.
      const access = new Set([bob.user_roles.users.github_username]);
      const unverified = new Error("alice can't be verified");
      const runs: [string, string | null][][] = [];
      // As GitHubWrapper.syncRepoPermissions() does it: the removals, then the failure, and no grants.
      const sync: SyncCollaborators = (usernames, _lease, accountIds) => {
        runs.push([...accountIds!]);
        for (const login of access) if (!usernames.includes(login!)) access.delete(login);
        return Promise.reject(unverified);
      };
      const requeued: number[] = [];
      const members = group(student("Alice", withId("Alice", aliceId)), ...others);
      const error = await assertRejects(() =>
        syncAuthoritativeGroupRepoPermissions(database([members], requeued), 7, sync, 42)
      );
      assertEquals([error, runs, requeued], [unverified, [expected], [42]]);
      assertEquals([...access], []);
    }
  }
);

Deno.test("a direct individual sync requeues the repository when it fails after its first read", async () => {
  const run = (states: (Enrollment | Error)[], requeued: number[]) =>
    syncAuthoritativeIndividualRepoPermissions(
      database(states, requeued),
      { profile_id: "p", class_id: 1 },
      () => Promise.reject(new Error("GitHub is down")),
      42
    );
  const requeued: number[] = [];
  await assertRejects(() => run([enrollment("alice")], requeued), Error, "GitHub is down");
  assertEquals(requeued, [42]);
  const untouched: number[] = [];
  await assertRejects(() => run([new Error("timeout")], untouched), Error, "timeout");
  assertEquals(untouched, [], "nothing was changed, so there is nothing to repair");
});
