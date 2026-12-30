/**
 * Queued repository creations and permission syncs that are delivered late, or whose row changes while they run
 * (#1278). The database is a small in-memory one and the provider calls are recorded.
 *
 * Run from supabase/functions: deno test --no-check --allow-env --allow-read _shared/queuedRepoCreation.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { currentQueuedRepoSource } from "./assignmentRepoSource.ts";
import { runQueuedRepoCreation } from "./queuedRepoCreation.ts";
import { syncQueuedRepoPermissions } from "./repoPermissionUsernames.ts";
import type { Database } from "./SupabaseTypes.d.ts";

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
const ARCHIVED_AT = "2026-12-29T00:00:00Z";

/** The tables, with the rows a select embeds nested in them. Updates change the rows; results are copies, as from PostgREST. */
function database(
  tables: { repositories: Row[]; assignment_groups?: Row[] },
  /** Runs right before the row is marked ready, after everything else. */
  beforeReady: () => void = () => {}
) {
  const updates: Row[] = [];
  const permissionSyncs: number[] = [];
  const from = (table: "repositories" | "assignment_groups") => {
    const filters: ((row: Row) => boolean)[] = [];
    let patch: Row | undefined;
    const run = () => {
      const rows = (tables[table] ?? []).filter((row) => filters.every((matches) => matches(row)));
      if (patch) {
        updates.push(patch);
        for (const row of rows) Object.assign(row, patch);
      }
      return structuredClone(rows);
    };
    const value = (row: Row, column: string) => column.split(".").reduce<unknown>((v, key) => (v as Row)?.[key], row);
    const query = {
      select: () => query,
      update: (row: Row) => {
        patch = row;
        return query;
      },
      eq: (column: string, expected: unknown) => {
        filters.push((row) => value(row, column) === expected);
        return query;
      },
      is: (column: string, expected: unknown) => {
        filters.push((row) => (value(row, column) ?? null) === expected);
        return query;
      },
      ilike: (column: string, pattern: string) => {
        const regex = new RegExp(`^${pattern.replaceAll("_", ".")}$`, "i");
        filters.push((row) => regex.test(String(value(row, column))));
        return query;
      },
      maybeSingle: () => Promise.resolve({ data: run()[0] ?? null, error: null }),
      single: () => {
        const row = run()[0];
        return Promise.resolve(row ? { data: row, error: null } : { data: null, error: new Error("no rows") });
      },
      then: (done: (result: unknown) => void) => done({ data: run(), error: null })
    };
    return query;
  };
  const rpc = (name: string, args: { p_repo_id: number }) => {
    if (name === "mark_repository_github_ready") {
      beforeReady();
      // What the SQL function does; tests/sql/assignment-group-archival-*.{sql,sh} test the function itself.
      const repo = tables.repositories.find((row) => row.id === args.p_repo_id);
      const ready = Boolean(repo?.synced_repo_sha) && repo?.assignment_groups?.archived_at == null;
      if (ready) Object.assign(repo!, { is_github_ready: true, creation_error: null });
      return Promise.resolve({ data: ready, error: null });
    }
    permissionSyncs.push(args.p_repo_id);
    return Promise.resolve({ error: null });
  };
  return { client: { from, rpc } as unknown as SupabaseClient<Database>, tables, updates, permissionSyncs };
}

const member = (github_username: string) => ({
  user_roles: { role: "student", disabled: false, github_org_confirmed: true, users: { github_username } }
});
const forkAssignment = {
  id: 2,
  repo_mode: "fork_from_prior_assignment",
  template_repo: null,
  source_assignment_id: 1,
  latest_template_sha: "handout-sha"
};

/** A group with one member, "alice", and its repository, which is still to be created. */
function groupRepository(overrides: Row = {}) {
  const group: Row = {
    id: 7,
    name: "blue",
    archived_at: null as string | null,
    assignment_groups_members: [member("alice")]
  };
  const repo: Row = {
    id: 10,
    class_id: 1,
    git_provider: "github",
    repository: "org/hw2-group-blue",
    assignment_id: 2,
    assignment_group_id: 7,
    profile_id: null,
    is_github_ready: false,
    synced_repo_sha: null,
    creation_error: null,
    fork_upstream_repository: "org/original-blue",
    assignment_groups: group,
    assignments: { ...forkAssignment },
    ...overrides
  };
  return { group, repo };
}
const upstream = (repository: string, overrides: Row = {}): Row => ({
  id: 20,
  repository,
  git_provider: "github",
  assignment_id: 1,
  is_github_ready: true,
  creation_error: null,
  assignment_groups: { name: "blue", archived_at: null },
  ...overrides
});
const archive = (group: Row) => Object.assign(group, { archived_at: ARCHIVED_AT, assignment_groups_members: [] });

/** Runs the queued job for repository 10 and records the provider calls. */
async function run(
  db: ReturnType<typeof database>,
  options: {
    duringCreate?: () => void;
    sync?: (usernames: string[]) => void;
    usernames?: string[];
    job?: Partial<Parameters<typeof runQueuedRepoCreation>[1]>;
  } = {}
) {
  const calls: unknown[][] = [];
  const outcome = await runQueuedRepoCreation(
    db.client,
    {
      repositoryId: 10,
      classId: 1,
      fullName: "org/hw2-group-blue",
      githubUsernames: options.usernames ?? ["former"],
      source: { kind: "create", creationMethod: "fork", sourceRepo: "org/original-blue" },
      ...options.job
    },
    {
      schedule: (create) => create(),
      create: (source) => {
        calls.push(["create", source.creationMethod, source.sourceRepo]);
        options.duringCreate?.();
        return Promise.resolve("head-sha");
      },
      syncPermissions: (usernames) => {
        calls.push(["sync", ...usernames]);
        options.sync?.(usernames);
        return Promise.resolve({ madeChanges: true, removalsSkipped: false });
      },
      archive: () => {
        calls.push(["archive"]);
        return Promise.resolve();
      },
      cannotCreate: (reason) => new Error(reason)
    }
  );
  return { outcome, calls };
}

Deno.test("a creation creates the fork, syncs the current members and marks the row ready", async () => {
  const { repo } = groupRepository();
  const db = database({
    repositories: [repo, upstream("org/original-blue")],
    assignment_groups: [repo.assignment_groups]
  });
  assertEquals(await run(db), {
    outcome: "ready",
    calls: [
      ["create", "fork", "org/original-blue"],
      ["sync", "alice"]
    ]
  });
  assertEquals(
    [repo.is_github_ready, repo.synced_repo_sha, repo.synced_handout_sha, repo.fork_upstream_repository],
    [true, "head-sha", "handout-sha", "org/original-blue"]
  );
  assertEquals(db.permissionSyncs, [10]);
});

Deno.test("an individual repository gets the queued owner and no second sync", async () => {
  const { repo } = groupRepository({ assignment_group_id: null, assignment_groups: null, profile_id: "p" });
  const db = database({ repositories: [repo, upstream("org/original-blue")] });
  const { outcome, calls } = await run(db, { usernames: ["alice"] });
  assertEquals([outcome, calls.at(-1), repo.is_github_ready], ["ready", ["sync", "alice"], true]);
  assertEquals(db.permissionSyncs, []);
});

Deno.test("a creation delivered after its group dissolved does nothing", async () => {
  const db = database({ repositories: [] });
  assertEquals(await run(db), { outcome: "repo_deleted", calls: [] });
  assertEquals([db.updates, db.permissionSyncs], [[], []]);
});

Deno.test("a creation delivered after its group was archived only queues the removal of access", async () => {
  const { group, repo } = groupRepository();
  archive(group);
  const db = database({ repositories: [repo], assignment_groups: [group] });
  assertEquals(await run(db), { outcome: "group_archived", calls: [] });
  assertEquals([db.updates, db.permissionSyncs], [[], [10]]);
});

Deno.test("a row deleted during the creation: nobody gets access and the new repository is archived", async () => {
  const { repo } = groupRepository();
  const db = database({ repositories: [repo, upstream("org/original-blue")] });
  const { outcome, calls } = await run(db, { duringCreate: () => db.tables.repositories.shift() });
  assertEquals([outcome, calls], ["repo_deleted", [["create", "fork", "org/original-blue"], ["archive"]]]);
});

Deno.test("a row deleted during the creation: a repository that another row tracks is left alone", async () => {
  const { repo } = groupRepository();
  const db = database({ repositories: [repo, upstream("org/original-blue")] });
  const { outcome, calls } = await run(db, {
    // GitHub ignores case in names.
    duringCreate: () => db.tables.repositories.splice(0, 1, { ...repo, id: 11, repository: "org/hw2-group-Blue" })
  });
  assertEquals([outcome, calls], ["repo_deleted", [["create", "fork", "org/original-blue"]]]);
});

Deno.test(
  "a group archived during the creation: the commit is recorded, access removed, the row not ready",
  async () => {
    const { group, repo } = groupRepository();
    const db = database({ repositories: [repo, upstream("org/original-blue")], assignment_groups: [group] });
    const { outcome, calls } = await run(db, { duringCreate: () => archive(group) });
    assertEquals([outcome, calls.at(-1)], ["group_archived", ["sync"]]);
    assertEquals([repo.synced_repo_sha, repo.is_github_ready], ["head-sha", false]);
  }
);

Deno.test("a group archived during the permission sync: access is removed again and the row is not ready", async () => {
  const { group, repo } = groupRepository();
  const db = database({ repositories: [repo, upstream("org/original-blue")], assignment_groups: [group] });
  const { outcome, calls } = await run(db, { sync: () => archive(group) });
  assertEquals([outcome, calls.slice(1)], ["group_archived", [["sync", "alice"], ["sync"]]]);
  assertEquals([repo.synced_repo_sha, repo.is_github_ready], ["head-sha", false]);
});

Deno.test("a group archived right before the row is marked ready: the row stays unready", async () => {
  const { group, repo } = groupRepository();
  const db = database({ repositories: [repo, upstream("org/original-blue")], assignment_groups: [group] }, () =>
    archive(group)
  );
  const { outcome } = await run(db);
  assertEquals([outcome, repo.synced_repo_sha, repo.is_github_ready], ["group_archived", "head-sha", false]);
  // The archiving queued the removal of access.
  assertEquals(db.permissionSyncs, []);
});

Deno.test("a row deleted right before it is marked ready: the new repository is archived", async () => {
  const { repo } = groupRepository();
  const db = database(
    { repositories: [repo, upstream("org/original-blue")], assignment_groups: [repo.assignment_groups] },
    () => db.tables.repositories.shift()
  );
  const { outcome, calls } = await run(db);
  assertEquals([outcome, calls.at(-1)], ["repo_deleted", ["archive"]]);
});

const legacy = { repositoryId: undefined, isTemplateRepo: false };

Deno.test("a job without a row id does nothing when no repository in its class has the name", async () => {
  assertEquals(await run(database({ repositories: [] }), { job: legacy }), { outcome: "repo_deleted", calls: [] });
  // `_` matches any character in the lookup, and the same name in another class is another repository.
  const { repo } = groupRepository();
  const others = [
    { ...repo, class_id: 2 },
    { ...repo, id: 11, repository: "org/hw2xgroup-blue" }
  ];
  const fullName = "org/hw2_group-blue";
  for (const job of [legacy, { ...legacy, fullName }, { ...legacy, isTemplateRepo: true }]) {
    assertEquals(await run(database({ repositories: others }), { job }), { outcome: "repo_deleted", calls: [] });
  }
});

Deno.test("a job without a row id finds its row by name and follows the same rules", async () => {
  for (const classId of [1, undefined]) {
    const { group, repo } = groupRepository({ repository: "org/HW2-group-blue" });
    const db = database({ repositories: [repo, upstream("org/original-blue")], assignment_groups: [group] });
    const job = { ...legacy, classId };
    assertEquals(await run(db, { job }), {
      outcome: "ready",
      calls: [
        ["create", "fork", "org/original-blue"],
        ["sync", "alice"]
      ]
    });
    assertEquals([repo.is_github_ready, repo.synced_repo_sha], [true, "head-sha"]);
    archive(group);
    assertEquals(await run(db, { job }), { outcome: "group_archived", calls: [] });
  }
});

Deno.test("a staff template repository is created without a row", async () => {
  const db = database({ repositories: [] });
  const source = { kind: "create", creationMethod: "template", sourceRepo: "org/template" } as const;
  const job = { repositoryId: undefined, isTemplateRepo: true, githubUsernames: [], source };
  assertEquals(await run(db, { job }), {
    outcome: "ready",
    calls: [["create", "template", "org/template"], ["sync"]]
  });
  assertEquals(db.updates, []);
});

Deno.test("the commit and upstream are recorded before a permission sync that fails", async () => {
  const { group, repo } = groupRepository();
  const db = database({
    repositories: [repo, upstream("org/original-blue"), upstream("org/other-blue", { id: 21, assignment_id: 3 })],
    assignment_groups: [group]
  });
  await assertRejects(
    () =>
      run(db, {
        // What another worker or the trigger can see while the sync runs.
        sync: () => {
          assertEquals(
            [repo.synced_repo_sha, repo.fork_upstream_repository, repo.is_github_ready],
            ["head-sha", "org/original-blue", false]
          );
          throw new Error("GitHub is down");
        }
      }),
    Error,
    "GitHub is down"
  );
  // The source changes. forget_fork_upstreams_on_source_change() keeps the upstream, because the row has a commit.
  repo.assignments.source_assignment_id = 3;
  const { outcome, calls } = await run(db);
  assertEquals([outcome, calls[0]], ["ready", ["create", "fork", "org/original-blue"]]);
  assertEquals(repo.fork_upstream_repository, "org/original-blue");
});

const staleTemplate = { kind: "create", creationMethod: "template", sourceRepo: "org/handout" } as const;

Deno.test("a stale template job uses the recorded upstream, not a group that reuses the name", async () => {
  const { repo } = groupRepository();
  const { client, updates } = database({
    repositories: [repo, upstream("org/Original-Blue"), upstream("org/reused-blue", { id: 21 })]
  });
  assertEquals(await currentQueuedRepoSource(client, 10, staleTemplate), {
    kind: "create",
    creationMethod: "fork",
    sourceRepo: "org/Original-Blue"
  });
  assertEquals(updates, []);
});

for (const creationMethod of ["template", "fork"] as const) {
  for (const [label, rows] of [
    ["is gone", []],
    ["failed", [upstream("org/original-blue", { is_github_ready: false, creation_error: "failed" })]]
  ] as [string, Row[]][]) {
    Deno.test(`a ${creationMethod} job whose recorded upstream ${label} has nothing to fork`, async () => {
      const { repo } = groupRepository();
      const { client } = database({ repositories: [repo, ...rows, upstream("org/reused-blue", { id: 21 })] });
      const source = await currentQueuedRepoSource(client, 10, { ...staleTemplate, creationMethod });
      assertEquals([source.kind, source.kind === "skip" && source.reason], ["skip", "missing_source"]);
    });
  }
}

class Missing extends Error {}

/** Delivers a permission sync with a list from before the group changed. */
async function deliverSync(repository: Row | null, error?: Error) {
  const { client } = database({ repositories: [], assignment_groups: [repository?.assignment_groups ?? {}] });
  const applied: string[][] = [];
  const done = await syncQueuedRepoPermissions(
    client,
    repository as Parameters<typeof syncQueuedRepoPermissions>[1],
    ["former"],
    (usernames) => {
      applied.push(usernames);
      return error ? Promise.reject(error) : Promise.resolve({ madeChanges: true, removalsSkipped: false });
    },
    (e) => e instanceof Missing
  );
  return { done, applied };
}

Deno.test("an archived group's unready repository loses its collaborators without waiting to be ready", async () => {
  for (const creation_error of [null, "failed"]) {
    const { group, repo } = groupRepository({ creation_error });
    archive(group);
    assertEquals(await deliverSync(repo), { done: true, applied: [[]] });
  }
});

Deno.test("an archived group's repository that was never created is done; any other failure is retried", async () => {
  const { group, repo } = groupRepository();
  archive(group);
  assertEquals(await deliverSync(repo, new Missing()), { done: true, applied: [[]] });
  await assertRejects(() => deliverSync(repo, new Error("GitHub is down")), Error, "GitHub is down");
});

Deno.test("an active group's unready repository, and one without a row, still wait", async () => {
  assertEquals(await deliverSync(groupRepository().repo), { done: false, applied: [] });
  assertEquals(await deliverSync(null), { done: false, applied: [] });
});

Deno.test("a ready repository gets its current members, and one missing on GitHub is an error", async () => {
  const { repo } = groupRepository({ is_github_ready: true });
  assertEquals(await deliverSync(repo), { done: true, applied: [["alice"]] });
  await assertRejects(() => deliverSync(repo, new Missing()), Missing);
});
