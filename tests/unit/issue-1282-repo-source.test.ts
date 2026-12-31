/** @jest-environment node */
/**
 * What a repository is created from (#1282): "Fix GitHub" (github-user-sync) uses the same source as every other
 * path, and `assignments copy` refuses a copy that would be released with nothing to create repositories from.
 * The database half is in tests/e2e/assignment-repo-source-guards-db.spec.ts.
 */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { TZDate } from "@date-fns/tz";
import {
  assignmentProvisionsRepositories,
  resolveRepoCreationStrategy
} from "@/supabase/functions/_shared/repoCreationStrategy";

// Not an import: tsc would follow it to the file's `jsr:` type import, which it can't resolve.
const {
  createRepoOptions,
  currentQueuedRepoSource,
  forkUpstreamColumn,
  markRepositoryReady,
  recordCreatedRepo,
  resolveGroupRepoStrategy,
  resolveStudentRepoStrategy
} = jest.requireActual("@/supabase/functions/_shared/assignmentRepoSource");
const { isReadyForPermissionSync, syncLeasedGroupRepoPermissions, syncLeasedIndividualRepoPermissions } =
  jest.requireActual("@/supabase/functions/_shared/repoPermissionUsernames");
const settledSummary = jest.requireActual("@/supabase/functions/_shared/settledSummary");

/** Runs one top-level function of an edge function file, which Jest can't import because of its Deno imports. */
function load(path: string, name: string, context: object) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  const fn = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)!;
  return runInNewContext(
    `${ts.transpile(fn.getText(source).replace(/^export /, ""), { target: ts.ScriptTarget.ES2022 })}\n${name}`,
    context
  );
}

/** What createRepoWithProvenance answers for a repository whose origin wasn't verified. */
const CREATED = { headSha: "sha", freshlyCreated: true, verifiedHandoutSha: null };

type Row = Record<string, unknown>;
/** Answers a query with the rows that match its `eq` filters. Other filters are ignored. */
function query(rows: Row[], inserted: Row[]) {
  const chain: Record<string, unknown> = {
    then: (done: (result: unknown) => void) => done({ data: rows, error: null }),
    eq: (column: string, value: unknown) => {
      if (!column.startsWith("classes."))
        rows = rows.filter((row) => column.split(".").reduce<unknown>((v, k) => (v as Row)?.[k], row) === value);
      return chain;
    },
    insert: (row: Row) => {
      inserted.push(row);
      rows = [{ id: 1 }];
      return chain;
    },
    single: async () => ({ data: rows[0], error: null }),
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null })
  };
  for (const method of ["select", "not", "is", "in", "lte", "limit", "update"]) chain[method] = () => chain;
  return chain;
}

/** The `user_roles` row that says whose individual repositories are "profile"'s, for the permission syncs. */
const OWNER = {
  class_id: 1,
  private_profile_id: "profile",
  role: "student",
  disabled: false,
  github_org_confirmed: true,
  users: { github_username: "alice" }
};

describe("Fix GitHub (github-user-sync)", () => {
  const fork = {
    id: 2,
    slug: "hw2",
    class_id: 1,
    git_provider: "github",
    archived_at: null,
    repo_mode: "fork_from_prior_assignment",
    source_assignment_id: 1,
    // Inherited from the source assignment. It used to be cloned instead of the student's own earlier work.
    template_repo: "org/handout",
    release_date: "2020-01-01T00:00:00Z",
    protect_require_pull_request: true
  };
  const classes = { slug: "course", github_org: "org", time_zone: "UTC", user_roles: [], assignments: [] };

  /** Runs the repair. `events` has the created repositories, the row updates and the permission syncs, in order. */
  async function sync(options: {
    assignment: Row;
    group?: string;
    sourceRepositories: Row[];
    onSync?: (group: Row) => void;
    /** Runs when a repository's lease is asked for, with the student's row. */
    onLease?: (owner: Row) => void;
    expectedErrors?: string[];
  }) {
    const { assignment, group, sourceRepositories, onSync, onLease, expectedErrors = [] } = options;
    const inserted: Row[] = [];
    const events: unknown[] = [];
    const student = {
      role: "student",
      disabled: false,
      github_org_confirmed: true,
      users: { github_username: "alice" }
    };
    const groupRow: Row = { id: 7, archived_at: null, assignment_groups_members: [{ user_roles: student }] };
    const repositories = () => {
      const chain = query(sourceRepositories, inserted);
      chain.update = (row: Row) => {
        events.push(row);
        return query([{ id: 1, is_github_ready: false }], []);
      };
      return chain;
    };
    const membership = {
      assignments: assignment,
      assignment_groups: {
        id: 7,
        name: group,
        repo_slug: group,
        archived_at: null,
        repositories: [],
        assignment_groups_members: []
      }
    };
    const enrollment = {
      ...OWNER,
      user_id: "user",
      classes,
      profiles: { id: "profile", repositories: [], assignment_groups_members: group ? [membership] : [] }
    };
    const client = {
      from: (table: string) =>
        table === "repositories"
          ? repositories()
          : query(
              table === "user_roles"
                ? [enrollment]
                : table === "assignments"
                  ? [{ group_config: "both", ...assignment, classes }]
                  : [{ ...groupRow }],
              []
            ),
      rpc: async (name: string) => {
        if (name === "acquire_repository_git_lease") onLease?.(enrollment);
        if (name === "mark_repository_github_ready") events.push("ready");
        return { data: true, error: null };
      }
    };
    const createRepo = jest.fn(async (..._args: unknown[]) => {
      events.push("created");
      return CREATED;
    });
    const syncRepoPermissions = async (_org: string, _repo: string, _course: string, usernames: string[]) => {
      events.push(["synced", ...usernames]);
      onSync?.(groupRow);
      return { madeChanges: false, removalsSkipped: false };
    };
    const invoke = load("supabase/functions/github-user-sync/index.ts", "ensureAllReposExist", {
      getAdminSupabase: () => client,
      getGitProvider: () => ({ createRepoWithProvenance: createRepo, syncRepoPermissions }),
      isReadyForPermissionSync,
      syncLeasedGroupRepoPermissions,
      syncLeasedIndividualRepoPermissions,
      markRepositoryReady,
      recordCreatedRepo,
      reinviteToOrgTeam: async () => true,
      isOrgInviteWindowKnownClosed: () => false,
      shouldSkipRealGithubForE2eFixture: () => false,
      sanitizeRepoNameComponent: (value: string) => value,
      resolveGroupRepoStrategy,
      resolveStudentRepoStrategy,
      createRepoOptions,
      forkUpstreamColumn,
      NonRetryableRepoError: Error,
      UserVisibleError: Error,
      TZDate,
      Sentry: { addBreadcrumb: jest.fn(), captureException: jest.fn() }
    });
    const { errorMessages } = await invoke("user", "alice");
    expect(errorMessages).toEqual(expectedErrors);
    return { created: createRepo.mock.calls.map((call) => call.slice(1, 4)), inserted, events };
  }
  const forkOptions = expect.objectContaining({
    creation_method: "fork",
    branch_protection: { blockForcePush: true, requirePullRequest: true, requiredReviewers: 0 }
  });
  const groupRow = { assignment_id: 1, repository: "org/hw1-blue", assignment_groups: { name: "blue" } };
  const studentRow = { assignment_id: 1, repository: "org/hw1-alice", profile_id: "profile" };

  it("forks the group's and the student's own earlier repositories", async () => {
    const forGroup = await sync({ assignment: fork, group: "blue", sourceRepositories: [groupRow] });
    expect(forGroup.created).toEqual([["course-hw2-group-blue", "org/hw1-blue", forkOptions]]);
    // Also without a handout, which a fork doesn't need.
    const forStudent = await sync({ assignment: { ...fork, template_repo: null }, sourceRepositories: [studentRow] });
    expect(forStudent.created).toEqual([["course-hw2-alice", "org/hw1-alice", forkOptions]]);
    // The row records what it was forked from, so a later regroup can't change the answer (#1278).
    expect(forGroup.inserted).toEqual([expect.objectContaining({ fork_upstream_repository: "org/hw1-blue" })]);
    expect(forStudent.inserted).toEqual([expect.objectContaining({ fork_upstream_repository: "org/hw1-alice" })]);
  });

  it("records the commit and the upstream together, before the permission sync that can fail (#1278)", async () => {
    for (const [group, sourceRepositories, upstream, name] of [
      ["blue", [groupRow], "org/hw1-blue", "course-hw2-group-blue"],
      [undefined, [studentRow], "org/hw1-alice", "course-hw2-alice"]
    ] as [string | undefined, Row[], string, string][]) {
      const untilSync = [
        "created",
        // The upstream again: a change of the source during the creation clears the one the row was inserted with.
        {
          synced_repo_sha: "sha",
          is_github_ready: false,
          fork_upstream_repository: upstream,
          synced_handout_sha: "handout-sha"
        },
        ["synced", "alice"]
      ];
      const assignment = { ...fork, latest_template_sha: "handout-sha" };
      const { events } = await sync({ assignment, group, sourceRepositories });
      expect(events).toEqual([...untilSync, "ready"]);

      const onSync = () => {
        throw new Error("GitHub is down");
      };
      const expectedErrors = [expect.stringContaining(name)];
      const failed = await sync({ assignment, group, sourceRepositories, onSync, expectedErrors });
      // NonRetryableRepoError is every Error here, so the failure also parks the row.
      expect(failed.events).toEqual([...untilSync, { creation_error: "GitHub is down" }]);
    }
  });

  it("doesn't mark a group's repository ready when the group is archived during the permission sync (#1278)", async () => {
    const { events } = await sync({
      assignment: fork,
      group: "blue",
      sourceRepositories: [groupRow],
      onSync: (group) => Object.assign(group, { archived_at: "2026-12-29", assignment_groups_members: [] })
    });
    expect(events.slice(2)).toEqual([["synced", "alice"], ["synced"]]);
  });

  it("gives the repository to the login the student has once the lease is held (#1278)", async () => {
    const { events } = await sync({
      assignment: fork,
      sourceRepositories: [studentRow],
      onLease: (owner) => (owner.users = { github_username: "alice-renamed" })
    });
    expect(events.slice(2)).toEqual([["synced", "alice-renamed"], "ready"]);
  });

  it("creates nothing, and no repositories row, when there is nothing to fork", async () => {
    const failed = { is_github_ready: false, creation_error: "failed" };
    for (const [group, sourceRepositories] of [
      // The student has an earlier repository, but works in a group now.
      ["blue", [studentRow]],
      ["blue", [{ ...groupRow, ...failed }]],
      [undefined, []],
      [undefined, [{ ...studentRow, ...failed }]]
    ] as [string | undefined, Row[]][]) {
      expect(await sync({ assignment: fork, group, sourceRepositories })).toEqual({
        created: [],
        inserted: [],
        events: []
      });
    }
  });

  it("still creates from the handout in the template modes", async () => {
    const assignment = { ...fork, repo_mode: "template_only_staff", source_assignment_id: null };
    const { created } = await sync({ assignment, group: "blue", sourceRepositories: [] });
    expect(created).toEqual([
      ["course-hw2-group-blue", "org/handout", expect.objectContaining({ creation_method: "template" })]
    ]);
    expect(
      (await sync({ assignment: { ...assignment, template_repo: "\t\n" }, sourceRepositories: [] })).created
    ).toEqual([]);
  });
});

describe.each([
  ["github-user-sync", "ensureAllReposExist"],
  ["autograder-create-repos-for-student", "handleRequest"]
])("permission syncs of existing repositories in %s (#1278)", (file, name) => {
  const unfinished = { is_github_ready: false, synced_repo_sha: null, creation_error: null };

  /** Runs the repair for a student with one existing repository, and returns the collaborators it granted. */
  async function grants(kind: "individual" | "group", state: Row, onLease?: (owner: Row) => void) {
    const repo = {
      id: 5,
      profile_id: kind === "individual" ? "profile" : null,
      assignment_id: 2,
      class_id: 1,
      git_provider: "github",
      repository: `org/course-hw2-${kind}`,
      assignments: { archived_at: null },
      ...state
    };
    const assignment = {
      id: 2,
      slug: "hw2",
      class_id: 1,
      git_provider: "github",
      archived_at: null,
      repo_mode: "template_only_staff",
      group_config: "both",
      template_repo: "org/handout",
      release_date: "2020-01-01T00:00:00Z"
    };
    const classes = { slug: "course", github_org: "org", time_zone: "UTC", user_roles: [], assignments: [] };
    const membership = {
      assignments: assignment,
      assignment_groups: { id: 7, name: "blue", repo_slug: "blue", archived_at: null, repositories: [repo] }
    };
    const enrollment = {
      ...OWNER,
      user_id: "user",
      classes,
      profiles: {
        id: "profile",
        repositories: kind === "individual" ? [repo] : [],
        assignment_groups_members: kind === "group" ? [membership] : []
      }
    };
    const alice = { github_username: "alice" };
    const student = { role: "student", disabled: false, github_org_confirmed: true, users: alice };
    const tables: Record<string, Row[]> = {
      user_roles: [enrollment],
      users: [{ user_id: "user", ...alice }],
      assignments: [{ ...assignment, classes }],
      assignment_groups: [{ id: 7, archived_at: null, assignment_groups_members: [{ user_roles: student }] }],
      repositories: [repo]
    };
    const client = {
      from: (table: string) => query(tables[table], []),
      rpc: async (name: string) => {
        if (name === "acquire_repository_git_lease") onLease?.(enrollment);
        return { data: true, error: null };
      }
    };
    const createRepo = jest.fn();
    const syncRepoPermissions = jest.fn(async (..._args: unknown[]) => ({
      madeChanges: false,
      removalsSkipped: false
    }));
    const invoke = load(`supabase/functions/${file}/index.ts`, name, {
      getAdminSupabase: () => client,
      createClient: () => client,
      Deno: { env: { get: () => "" } },
      REQUEST_SCOPED_AUTH_OPTIONS: {},
      getGitProvider: () => ({ createRepoWithProvenance: createRepo, syncRepoPermissions }),
      isReadyForPermissionSync,
      syncLeasedGroupRepoPermissions,
      syncLeasedIndividualRepoPermissions,
      isServiceRoleRequest: () => true,
      isUserInOrg: async () => true,
      reinviteToOrgTeam: async () => true,
      isOrgInviteWindowKnownClosed: () => false,
      UserVisibleError: Error,
      TZDate,
      Sentry: { addBreadcrumb: jest.fn(), captureException: jest.fn() },
      console: { log: jest.fn(), error: jest.fn() }
    });
    if (name === "ensureAllReposExist") expect((await invoke("user", "alice")).errorMessages).toEqual([]);
    else {
      const request = { headers: new Map(), method: "POST", json: async () => ({ user_id: "user" }) };
      expect((await invoke(request)).message).not.toContain("Error");
    }
    expect(createRepo).not.toHaveBeenCalled();
    return syncRepoPermissions.mock.calls.map((call) => call[3]);
  }

  it.each(["individual", "group"] as const)("grants nothing on a parked or unfinished %s repository", async (kind) => {
    for (const state of [
      { ...unfinished, creation_error: "incorrect parent" },
      unfinished,
      { is_github_ready: true, synced_repo_sha: "sha", creation_error: "incorrect parent" }
    ]) {
      expect(await grants(kind, state)).toEqual([]);
    }
  });

  it.each(["individual", "group"] as const)("still syncs a finished %s repository", async (kind) => {
    for (const state of [
      { ...unfinished, synced_repo_sha: "sha" },
      { ...unfinished, is_github_ready: true }
    ]) {
      const granted = await grants(kind, state);
      expect(granted.length).toBeGreaterThan(0);
      expect(new Set(granted.flat())).toEqual(new Set(["alice"]));
    }
  });

  it("gives a repository to the login the student has once the lease is held", async () => {
    const rename = (owner: Row) => (owner.users = { github_username: "alice-renamed" });
    const granted = await grants("individual", { ...unfinished, is_github_ready: true }, rename);
    expect(granted).toEqual([["alice-renamed"]]);
  });

  it("removes a student who was disabled while the sync waited for the lease", async () => {
    const disable = (owner: Row) => (owner.disabled = true);
    expect(await grants("individual", { ...unfinished, is_github_ready: true }, disable)).toEqual([[]]);
  });
});

const CREATE_ALL_REPOS = "supabase/functions/assignment-create-all-repos/index.ts";

class NonRetryableRepoError extends Error {}

describe("creating an assignment's missing repositories (assignment-create-all-repos)", () => {
  it.each([
    ["creates one whose row is still there", [{ id: 5 }], 1],
    ["creates nothing when the row was removed after it was read", [], 0]
  ])("%s", async (_label, rows, created) => {
    const createRepo = jest.fn(async () => CREATED);
    const syncRepoPermissions = jest.fn(async () => ({ madeChanges: true }));
    const ensure = load(CREATE_ALL_REPOS, "ensureExistingRepoCreated", {
      github: { getRepo: () => Promise.reject(new Error("Not Found")), NonRetryableRepoError },
      getGitProvider: () => ({ createRepoWithProvenance: createRepo, syncRepoPermissions }),
      resolveRepoCreationStrategy,
      markRepositoryReady,
      recordCreatedRepo,
      syncLeasedIndividualRepoPermissions,
      shouldSkipRealGithubForE2eFixture: () => false,
      Error,
      console: { log: jest.fn(), error: jest.fn() }
    });
    await ensure({
      courseId: 1,
      repo: {
        id: 5,
        repository: "org/hw1-alice",
        profile_id: "profile",
        profiles: { user_roles: { users: { github_username: "alice" } } }
      },
      assignment: { classes: { slug: "course" } },
      adminSupabase: {
        // A new row, so the filters on its state match.
        from: (table: string) =>
          query(table === "user_roles" ? [OWNER] : rows.map((row) => ({ ...row, is_github_ready: false })), []),
        rpc: async () => ({ data: true, error: null })
      },
      assignmentForStrategy: { id: 1, repo_mode: "template_only_staff", template_repo: "org/handout" },
      sourceAssignmentRepos: []
    });
    expect(createRepo).toHaveBeenCalledTimes(created);
    expect(syncRepoPermissions).toHaveBeenCalledTimes(created);
  });

  it("records the commit and the upstream once the fork exists, before the permission sync that can fail", async () => {
    const events: unknown[] = [];
    const permissionSync = jest.fn(async () => ({ madeChanges: true }));
    const ensure = load(CREATE_ALL_REPOS, "ensureExistingRepoCreated", {
      github: { getRepo: () => Promise.reject(new Error("Not Found")), NonRetryableRepoError },
      getGitProvider: () => ({
        createRepoWithProvenance: async () => {
          events.push("created");
          return CREATED;
        },
        syncRepoPermissions: () => {
          events.push("synced");
          return permissionSync();
        }
      }),
      resolveRepoCreationStrategy,
      markRepositoryReady,
      recordCreatedRepo,
      syncLeasedIndividualRepoPermissions,
      shouldSkipRealGithubForE2eFixture: () => false,
      Error,
      Date,
      console: { log: jest.fn(), error: jest.fn() }
    });
    const table = (name: string) => {
      if (name === "user_roles") return query([OWNER], []);
      const chain = query([{ id: 5, is_github_ready: false }], []);
      chain.update = (row: Row) => {
        events.push(row);
        return chain;
      };
      return chain;
    };
    const run = () =>
      ensure({
        courseId: 1,
        repo: {
          id: 5,
          repository: "org/hw2-alice",
          profile_id: "profile",
          profiles: { user_roles: { users: { github_username: "alice" } } }
        },
        assignment: { classes: { slug: "course" } },
        adminSupabase: {
          from: table,
          rpc: async (name: string) => {
            if (!name.endsWith("_git_lease")) events.push(name);
            return { data: true, error: null };
          }
        },
        assignmentForStrategy: { id: 2, repo_mode: "fork_from_prior_assignment", source_assignment_id: 1 },
        sourceAssignmentRepos: [{ repository: "org/hw1-alice", profile_id: "profile", is_github_ready: true }]
      });
    const untilSync = [
      // Nothing about the upstream yet: the repository could still turn out to be a fork of something else.
      { creation_error: null, last_creation_attempt_at: expect.any(String) },
      "created",
      { synced_repo_sha: "sha", is_github_ready: false, fork_upstream_repository: "org/hw1-alice" },
      "synced"
    ];
    permissionSync.mockRejectedValueOnce(new Error("GitHub is down"));
    await expect(run()).rejects.toThrow("GitHub is down");
    // The sync may have changed some collaborators before it failed, so another one is queued.
    expect(events).toEqual([...untilSync, "enqueue_sync_repo_permissions_for_repo"]);

    events.length = 0;
    await run();
    expect(events).toEqual([...untilSync, "mark_repository_github_ready"]);
  });
});

describe("creating a repository again that GitHub no longer has (#1278)", () => {
  /** Runs the repair for a row that has a commit, and returns the row. `onCreate` runs while GitHub creates it. */
  async function recreate(onCreate = (_row: Row) => {}) {
    const row: Row = {
      id: 5,
      repository: "org/hw1-alice",
      profile_id: "profile",
      is_github_ready: true,
      synced_repo_sha: "dead",
      provisioning_base_sha: "dead",
      verified_handout_sha: "dead-handout"
    };
    const from = (name: string) => {
      if (name === "user_roles") return query([OWNER], []);
      const chain = query([row], []);
      // The filters are applied before the update, as in Postgres.
      let patch: Row | undefined;
      const filters: [string, unknown][] = [];
      const filter = (column: string, value: unknown) => {
        filters.push([column, value]);
        return chain;
      };
      return Object.assign(chain, {
        update: (values: Row) => {
          patch = values;
          return chain;
        },
        eq: filter,
        is: filter,
        then: (done: (result: unknown) => void) => {
          const matches = filters.every(([column, value]) => row[column] === value);
          if (matches && patch) Object.assign(row, patch);
          done({ data: matches ? [{ id: 5 }] : [], error: null });
        }
      });
    };
    const ensure = load(CREATE_ALL_REPOS, "ensureExistingRepoCreated", {
      github: { getRepo: () => Promise.reject(new Error("Not Found")), NonRetryableRepoError },
      getGitProvider: () => ({
        createRepoWithProvenance: async () => {
          onCreate(row);
          return CREATED;
        },
        syncRepoPermissions: async () => ({ madeChanges: true, removalsSkipped: false })
      }),
      resolveRepoCreationStrategy,
      markRepositoryReady,
      recordCreatedRepo,
      syncLeasedIndividualRepoPermissions,
      shouldSkipRealGithubForE2eFixture: () => false,
      Error,
      Date,
      console: { log: jest.fn(), error: jest.fn() }
    });
    await ensure({
      courseId: 1,
      repo: { ...row, profiles: { user_roles: { users: { github_username: "alice" } } } },
      assignment: { classes: { slug: "course" } },
      adminSupabase: { from, rpc: async () => ({ data: true, error: null }) },
      assignmentForStrategy: { id: 1, repo_mode: "template_only_staff", template_repo: "org/handout" },
      sourceAssignmentRepos: []
    });
    return row;
  }

  it("replaces the commits of the repository that is gone", async () => {
    expect(await recreate()).toMatchObject({ synced_repo_sha: "sha", verified_handout_sha: null });
  });

  it("keeps a commit that another job recorded meanwhile", async () => {
    const row = await recreate((r) => Object.assign(r, { synced_repo_sha: "seed", verified_handout_sha: "h2" }));
    expect(row).toMatchObject({ synced_repo_sha: "seed", verified_handout_sha: "h2" });
  });
});

describe("a bulk run over repositories that exist on GitHub (#1278)", () => {
  const ALICE = { github_username: "alice" };
  const GROUP = {
    id: 7,
    name: "blue",
    archived_at: null,
    assignment_groups_members: [
      { user_roles: { role: "student", disabled: false, github_org_confirmed: true, users: ALICE } }
    ]
  };

  /** Runs createAllRepos for one group repository, a fork that says it is of org/hw1-B. */
  async function runAll(
    row: Row,
    onGitHub: Row,
    {
      head = true,
      onLease = (_group: Row, _owner: Row, _repo: Row) => {},
      duringSync = (_group: Row) => {},
      beforeReady = (_group: Row) => {},
      enrollment = OWNER as Row
    } = {}
  ) {
    const owner: Row = { ...enrollment };
    const group: Row = { ...GROUP };
    const repo: Row = {
      id: 5,
      assignment_id: 2,
      repository: "org/hw2-blue",
      profile_id: null,
      assignment_group_id: 7,
      assignment_groups: group,
      fork_upstream_repository: "org/hw1-B",
      is_github_ready: false,
      synced_repo_sha: null,
      creation_error: null,
      ...row
    };
    const tables: Record<string, Row[]> = {
      classes: [{ id: 1, time_zone: "UTC" }],
      assignments: [
        {
          id: 2,
          class_id: 1,
          slug: "hw2",
          repo_mode: "fork_from_prior_assignment",
          source_assignment_id: 1,
          git_provider: "github",
          group_config: "groups",
          assignment_groups: [group],
          classes: { slug: "course", github_org: "org", user_roles: [] }
        }
      ],
      assignment_groups: [group],
      user_roles: [owner],
      repositories: [repo, { id: 1, assignment_id: 1, repository: "org/hw1-B", is_github_ready: true }]
    };
    const client = {
      // Copies, as from PostgREST: what a run read earlier doesn't change.
      from: (table: string) => {
        let rows = tables[table];
        let patch: Row | undefined;
        const result = () => {
          if (patch) for (const r of rows) Object.assign(r, patch);
          return structuredClone(rows);
        };
        const chain: Record<string, unknown> = {
          eq: (column: string, value: unknown) => {
            rows = rows.filter((r) => r[column] === value);
            return chain;
          },
          is: (column: string) => {
            // The query for individual repositories. The other `is` filters are on the archived groups.
            if (column === "assignment_group_id") rows = rows.filter((r) => r[column] == null);
            if (table === "repositories" && column === "assignment_groups.archived_at")
              rows = rows.filter((r) => r.assignment_group_id != null);
            return chain;
          },
          update: (row: Row) => {
            patch = row;
            return chain;
          },
          single: async () => ({ data: result()[0], error: null }),
          then: (done: (result: unknown) => void) => done({ data: result(), error: null })
        };
        for (const method of ["select", "order", "range", "lte", "in"]) chain[method] = () => chain;
        return chain;
      },
      rpc: async (name: string) => {
        if (name === "acquire_repository_git_lease") onLease(group, owner, repo);
        if (name !== "mark_repository_github_ready") return { data: true, error: null };
        beforeReady(group);
        const ready = Boolean(repo.synced_repo_sha) && !group.archived_at;
        if (ready) Object.assign(repo, { is_github_ready: true, creation_error: null });
        return { data: ready, error: null };
      }
    };
    const createRepo = jest.fn(async () => CREATED);
    const syncRepoPermissions = jest.fn(async (..._args: unknown[]) => {
      duringSync(group);
      return { madeChanges: true, removalsSkipped: false };
    });
    const context: Record<string, unknown> = {
      ...settledSummary,
      createClient: () => client,
      Deno: { env: { get: () => "" } },
      REQUEST_SCOPED_AUTH_OPTIONS: {},
      TZDate,
      PAGE_SIZE: 1000,
      SOURCE_REPO_SELECT: "",
      rateLimiter: { schedule: (job: () => unknown) => job() },
      github: {
        getRepo: async () => onGitHub,
        getDefaultBranchHeadSha: async () => {
          if (!head) throw new Error("Git Repository is empty.");
          return "sha";
        },
        assertAdoptedForkMatchesSource: load(
          "supabase/functions/_shared/GitHubWrapper.ts",
          "assertAdoptedForkMatchesSource",
          { NonRetryableRepoError }
        ),
        NonRetryableRepoError
      },
      getGitProvider: () => ({ createRepoWithProvenance: createRepo, syncRepoPermissions }),
      resolveRepoCreationStrategy,
      forkUpstreamColumn,
      isReadyForPermissionSync,
      markRepositoryReady,
      recordCreatedRepo,
      syncLeasedGroupRepoPermissions,
      syncLeasedIndividualRepoPermissions,
      shouldSkipRealGithubForE2eFixture: () => false,
      UserVisibleError: Error,
      Error,
      Sentry: { withScope: jest.fn(), captureException: jest.fn() },
      console: { log: jest.fn(), error: jest.fn() }
    };
    for (const name of ["fetchAllRows", "fetchLiveRepositories", "fetchSourceRepos", "ensureExistingRepoCreated"]) {
      context[name] = load(CREATE_ALL_REPOS, name, context);
    }
    const scope = { setTag: jest.fn(), setContext: jest.fn(), clone: () => scope };
    const summary = await load(CREATE_ALL_REPOS, "createAllRepos", context)(1, 2, scope);
    return { repo, summary, createRepo, granted: syncRepoPermissions.mock.calls.map((call) => call[3]) };
  }
  const forkOf = (full_name: string) => ({ fork: true, parent: { full_name } });

  it.each([
    ["parked", { creation_error: "failed" }, forkOf("org/hw1-A")],
    ["unfinished", {}, forkOf("org/hw1-A")],
    ["parked, and not a fork", { creation_error: "failed" }, { fork: false }]
  ])("a fork of another source that is %s gets no collaborators and is not ready", async (_label, row, onGitHub) => {
    const { repo, summary, createRepo, granted } = await runAll(row, onGitHub);
    expect(granted).toEqual([]);
    expect(createRepo).not.toHaveBeenCalled();
    expect(repo).toMatchObject({
      is_github_ready: false,
      synced_repo_sha: null,
      creation_error: expect.stringContaining("can't be used as a fork of org/hw1-B")
    });
    expect(summary).toMatchObject({ failed: 1, succeeded: 0 });
  });

  it.each([
    ["no parent", { fork: true }],
    ["no fork information", {}]
  ])("one that GitHub returns with %s waits, without collaborators or a recorded error", async (_label, onGitHub) => {
    const { repo, summary, createRepo, granted } = await runAll({}, onGitHub);
    expect([granted, createRepo.mock.calls]).toEqual([[], []]);
    // Not parked, so it is tried again.
    expect(repo).toMatchObject({ is_github_ready: false, synced_repo_sha: null, creation_error: null });
    expect(summary).toMatchObject({ failed: 1, succeeded: 0 });
    expect(JSON.stringify(summary.reasons)).toContain("Could not verify fork parent of org/hw2-blue");
  });

  it("an empty repository is left to the worker that may still be filling it", async () => {
    const { repo, summary, createRepo, granted } = await runAll({}, forkOf("org/hw1-B"), { head: false });
    expect([granted, createRepo.mock.calls, repo.is_github_ready, summary.failed]).toEqual([[], [], false, 1]);
  });

  it("an unfinished fork of the right source is finished, then synced", async () => {
    const { repo, summary, createRepo, granted } = await runAll({ creation_error: "failed" }, forkOf("Org/hw1-b"));
    expect(createRepo).toHaveBeenCalledTimes(1);
    expect(granted).toEqual([["alice"], ["alice"]]);
    expect(repo).toMatchObject({
      is_github_ready: true,
      synced_repo_sha: "sha",
      creation_error: null,
      fork_upstream_repository: "org/hw1-B"
    });
    expect(summary.failed).toBe(0);
  });

  it("a finished repository is only synced, whatever the assignment forks from now", async () => {
    for (const row of [{ synced_repo_sha: "sha" }, { is_github_ready: true }]) {
      const { repo, createRepo, granted } = await runAll(row, forkOf("org/renamed"));
      expect([createRepo.mock.calls, granted, repo.is_github_ready]).toEqual([[], [["alice"]], true]);
    }
  });

  describe("when nobody was confirmed as the run began", () => {
    const unconfirmed = { ...OWNER, github_org_confirmed: false };
    const asOwner = { profile_id: "profile", assignment_group_id: null, assignment_groups: null };
    const members = (confirmed: boolean) => [
      { user_roles: { role: "student", disabled: false, github_org_confirmed: confirmed, users: ALICE } }
    ];
    const profiles = { user_roles: unconfirmed };
    const cases: [string, Row][] = [
      ["a group's", { assignment_groups: { ...GROUP, assignment_groups_members: members(false) } }],
      ["a student's", { ...asOwner, profiles }]
    ];

    it.each(cases)(
      "%s repository goes to the student who was confirmed before the lease was taken",
      async (_l, row) => {
        const { repo, granted, summary } = await runAll({ ...row, synced_repo_sha: "sha" }, forkOf("org/hw1-B"), {
          enrollment: unconfirmed,
          // Another job finishes the repository at the same time.
          onLease: (_group, owner, leased) => {
            owner.github_org_confirmed = true;
            leased.is_github_ready = true;
          }
        });
        expect([granted, repo.is_github_ready, summary.failed]).toEqual([[["alice"]], true, 0]);
      }
    );

    it.each([true, false])("a repository that still has nobody keeps its readiness (%s)", async (ready) => {
      const row = { ...asOwner, profiles, synced_repo_sha: "sha", is_github_ready: ready };
      const { repo, granted } = await runAll(row, forkOf("org/hw1-B"), { enrollment: unconfirmed });
      expect([granted, repo.is_github_ready]).toEqual([[[]], ready]);
    });
  });

  it("a group archived during the permission sync loses access again, and its repository is not ready", async () => {
    const duringSync = (group: Row) =>
      Object.assign(group, { archived_at: "2026-12-29", assignment_groups_members: [] });
    const { repo, granted } = await runAll({ synced_repo_sha: "sha" }, forkOf("org/hw1-B"), { duringSync });
    expect([granted, repo.is_github_ready]).toEqual([[["alice"], []], false]);
  });

  it("a group archived right before its repository is marked ready leaves it unready", async () => {
    const beforeReady = (group: Row) => Object.assign(group, { archived_at: "2026-12-29" });
    for (const row of [{ synced_repo_sha: "sha" }, {}]) {
      const { repo } = await runAll(row, forkOf("org/hw1-B"), { beforeReady });
      expect([repo.synced_repo_sha, repo.is_github_ready]).toEqual(["sha", false]);
    }
  });
});

describe("recording what a creation made (#1278)", () => {
  /** One `repositories` row, updated as Postgres would. */
  function table(row: Row | null) {
    const from = () => {
      let patch: Row | undefined;
      const filters: [string, unknown][] = [];
      const run = () => {
        const matches = row !== null && filters.every(([column, value]) => row[column] === value);
        if (matches && patch) Object.assign(row, patch);
        return matches ? [{ id: row.id }] : [];
      };
      const filter = (column: string, value: unknown) => {
        filters.push([column, value]);
        return chain;
      };
      const chain: Record<string, unknown> = {
        update: (values: Row) => {
          patch = values;
          return chain;
        },
        select: () => chain,
        eq: filter,
        is: filter,
        maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
        then: (done: (result: unknown) => void) => done({ data: run(), error: null })
      };
      return chain;
    };
    return { from };
  }
  const created = { headSha: "first-head", verifiedHandoutSha: "first-handout" };
  const strategy = { kind: "create", creationMethod: "template", sourceRepo: "org/handout" };
  const fresh = {
    id: 5,
    is_github_ready: false,
    synced_repo_sha: null,
    provisioning_base_sha: null,
    provisioning_handout_sha: null,
    verified_handout_sha: null
  };
  const recorded = {
    synced_repo_sha: "first-head",
    provisioning_base_sha: "first-head",
    provisioning_handout_sha: "first-handout",
    verified_handout_sha: "first-handout"
  };

  it("writes the commit to a fresh row once", async () => {
    const row: Row = { ...fresh };
    expect(await recordCreatedRepo(table(row), 5, created, strategy)).toEqual({ recorded: true });
    expect(row).toMatchObject(recorded);
    const later = { headSha: "later-head", verifiedHandoutSha: null };
    expect(await recordCreatedRepo(table(row), 5, later, strategy)).toEqual({ recorded: false });
    expect(row).toMatchObject(recorded);
  });

  it.each([
    ["seeded", { is_github_ready: true, synced_repo_sha: "seed" }],
    ["seeded but not ready", { synced_repo_sha: "seed" }],
    ["ready without a recorded commit", { is_github_ready: true }]
  ])("a delayed write leaves a row that is %s as it is", async (_label, state) => {
    const row: Row = {
      ...fresh,
      provisioning_base_sha: "base",
      provisioning_handout_sha: "h1",
      verified_handout_sha: "h2",
      ...state
    };
    const before = { ...row };
    const handout = { synced_handout_sha: "h1" };
    expect(await recordCreatedRepo(table(row), 5, created, strategy, handout)).toEqual({ recorded: false });
    expect(row).toEqual(before);
  });

  it("fails when the row is gone, so nobody gets access to an untracked repository", async () => {
    await expect(recordCreatedRepo(table(null), 5, created, strategy)).rejects.toThrow("was deleted while");
  });
});

describe("creating a missing fork again whose recorded upstream can't be used (#1278)", () => {
  it("parks the repository with the reason, and doesn't fork the group that has the name now", async () => {
    const createRepo = jest.fn();
    const updates: Row[] = [];
    const ensure = load(CREATE_ALL_REPOS, "ensureExistingRepoCreated", {
      github: { getRepo: () => Promise.reject(new Error("Not Found")), NonRetryableRepoError },
      getGitProvider: () => ({ createRepoWithProvenance: createRepo }),
      resolveRepoCreationStrategy,
      UserVisibleError: Error,
      Error,
      console: { log: jest.fn(), error: jest.fn() }
    });
    const table = {
      update: (row: Row) => {
        updates.push(row);
        return { eq: async () => ({ error: null }) };
      }
    };
    const members = [{ user_roles: { users: { github_username: "alice" } } }];
    await expect(
      ensure({
        repo: {
          id: 5,
          repository: "org/hw2-group-blue",
          fork_upstream_repository: "org/hw1-group-blue-old",
          assignment_groups: { name: "blue", assignment_groups_members: members }
        },
        assignment: { classes: { slug: "course" } },
        adminSupabase: { from: () => table },
        assignmentForStrategy: { id: 2, repo_mode: "fork_from_prior_assignment", source_assignment_id: 1 },
        sourceAssignmentRepos: [{ repository: "org/hw1-group-blue", group_name: "blue", is_github_ready: true }]
      })
    ).rejects.toThrow("no longer has a record of");
    expect(createRepo).not.toHaveBeenCalled();
    expect(updates).toEqual([
      { creation_error: expect.stringContaining("org/hw1-group-blue-old"), is_github_ready: false }
    ]);
  });
});

describe("fork source", () => {
  const assignment = {
    id: 2,
    repo_mode: "fork_from_prior_assignment",
    template_repo: null,
    source_assignment_id: 1
  } as const;
  const source = { repository: "org/hw1-alice", profile_id: "p" };
  it.each([
    ["is ready", { is_github_ready: true, creation_error: "stale" }, "create"],
    ["is still being created", { is_github_ready: false, creation_error: null }, "create"],
    ["failed to be created", { is_github_ready: false, creation_error: "failed" }, "skip"]
  ])("one that %s", (_label, state, kind) => {
    expect(resolveRepoCreationStrategy(assignment, { profile_id: "p" }, [{ ...source, ...state }]).kind).toBe(kind);
  });
});

describe("fork source of a regrouped assignment (#1278)", () => {
  const assignment = {
    id: 2,
    repo_mode: "fork_from_prior_assignment",
    template_repo: null,
    source_assignment_id: 1
  } as const;
  const ready = { profile_id: null, is_github_ready: true, creation_error: null };
  const archived = { ...ready, repository: "org/hw1-blue-old", group_name: "blue", group_archived_at: "2026-12-01" };
  const active = { ...ready, repository: "org/hw1-blue", group_name: "blue", group_archived_at: null };

  it("never matches an archived group by name", () => {
    expect(resolveRepoCreationStrategy(assignment, { group_name: "blue" }, [archived]).kind).toBe("skip");
    expect(resolveRepoCreationStrategy(assignment, { group_name: "blue" }, [archived, active])).toMatchObject({
      kind: "create",
      sourceRepo: "org/hw1-blue"
    });
  });

  it("prefers the upstream already recorded for the repository", () => {
    const identity = { group_name: "blue", fork_upstream_repository: "org/hw1-blue-old" };
    expect(resolveRepoCreationStrategy(assignment, identity, [active, archived])).toMatchObject({
      kind: "create",
      sourceRepo: "org/hw1-blue-old"
    });
  });

  it("never matches recorded upstreams from a prior source assignment for a new group by name", () => {
    const fromEarlierSource = {
      ...ready,
      repository: "org/old-source-blue",
      group_name: "blue",
      group_archived_at: null
    };
    expect(resolveRepoCreationStrategy(assignment, { group_name: "blue" }, [], [fromEarlierSource]).kind).toBe("skip");
    expect(
      resolveRepoCreationStrategy(
        assignment,
        { group_name: "blue", fork_upstream_repository: "org/old-source-blue" },
        [],
        [fromEarlierSource]
      )
    ).toMatchObject({
      kind: "create",
      creationMethod: "fork",
      sourceRepo: "org/old-source-blue"
    });
  });

  it("currentQueuedRepoSource tracks changed/cleared templates and re-resolves cleared fork upstreams without mutating DB", async () => {
    const updates: unknown[] = [];
    const makeClient = (repoRow: Row, sourceRows: Row[] = []) => ({
      from: (table: string) => {
        let isRepoById = false;
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: (col: string) => {
            if (col === "id") isRepoById = true;
            return chain;
          },
          is: () => chain,
          update: (payload: unknown) => {
            updates.push({ table, payload });
            return chain;
          },
          maybeSingle: async () => ({ data: isRepoById ? repoRow : null, error: null }),
          then: (done: (result: unknown) => void) => done({ data: sourceRows, error: null })
        };
        return chain;
      }
    });

    const queuedTemplate = {
      kind: "create" as const,
      creationMethod: "template" as const,
      sourceRepo: "org/old-handout"
    };
    // Template changed while queued
    const changedTemplate = await currentQueuedRepoSource(
      makeClient({
        synced_repo_sha: null,
        fork_upstream_repository: null,
        profile_id: null,
        assignment_groups: { name: "blue" },
        assignments: {
          id: 2,
          repo_mode: "template_only_staff",
          template_repo: "org/new-handout",
          source_assignment_id: null
        }
      }),
      10,
      queuedTemplate
    );
    expect(changedTemplate).toEqual({ kind: "create", creationMethod: "template", sourceRepo: "org/new-handout" });

    // Template cleared while queued
    const clearedTemplate = await currentQueuedRepoSource(
      makeClient({
        synced_repo_sha: null,
        fork_upstream_repository: null,
        profile_id: null,
        assignment_groups: { name: "blue" },
        assignments: {
          id: 2,
          repo_mode: "template_only_staff",
          template_repo: null,
          source_assignment_id: null
        }
      }),
      10,
      queuedTemplate
    );
    expect(clearedTemplate).toMatchObject({ kind: "skip", reason: "missing_source" });

    // Source assignment changed (fork_upstream_repository cleared by trigger): resolves new source without writing DB
    const queuedFork = { kind: "create" as const, creationMethod: "fork" as const, sourceRepo: "org/hw1-blue" };
    const reResolvedFork = await currentQueuedRepoSource(
      makeClient(
        {
          synced_repo_sha: null,
          fork_upstream_repository: null,
          profile_id: null,
          assignment_groups: { name: "blue" },
          assignments: {
            id: 3,
            repo_mode: "fork_from_prior_assignment",
            template_repo: null,
            source_assignment_id: 2
          }
        },
        [{ repository: "org/hw2-blue", is_github_ready: true, creation_error: null }]
      ),
      11,
      queuedFork
    );
    expect(reResolvedFork).toEqual({ kind: "create", creationMethod: "fork", sourceRepo: "org/hw2-blue" });
    expect(updates).toEqual([]);
  });

  describe("a queued job for a repository with a recorded upstream", () => {
    const queued = (creationMethod: string) => ({ kind: "create", creationMethod, sourceRepo: "org/handout" });
    const original = { repository: "org/original-blue", is_github_ready: true, creation_error: null };
    const reused = {
      ...original,
      repository: "org/reused-blue",
      assignment_id: 1,
      assignment_groups: { name: "blue" }
    };
    const row = {
      id: 10,
      repository: "org/hw2-group-blue",
      synced_repo_sha: null,
      fork_upstream_repository: "org/original-blue",
      profile_id: null,
      assignment_group_id: 7,
      assignment_groups: { name: "blue", archived_at: null },
      assignments: assignment
    };
    const resolve = (creationMethod: string, rows: Row[]) =>
      currentQueuedRepoSource(
        {
          from: () => {
            const chain = query(rows, []);
            chain.ilike = chain.eq;
            chain.maybeSingle = chain.single;
            return chain;
          }
        },
        10,
        queued(creationMethod)
      );

    it.each(["template", "fork"])(
      "forks it when the job says %s, not the group that has the name now",
      async (method) => {
        expect(await resolve(method, [row, reused, original])).toEqual({
          kind: "create",
          creationMethod: "fork",
          sourceRepo: "org/original-blue"
        });
      }
    );

    it.each([
      ["is gone", []],
      ["could not be created", [{ ...original, is_github_ready: false, creation_error: "failed" }]]
    ])("creates nothing when it %s", async (_label, upstreams) => {
      for (const method of ["template", "fork"]) {
        expect(await resolve(method, [row, reused, ...upstreams])).toMatchObject({
          kind: "skip",
          reason: "missing_source"
        });
      }
    });

    it("is obsolete once the row is gone or the group is archived", async () => {
      expect(await resolve("fork", [original])).toEqual({ kind: "skip", reason: "repo_deleted" });
      const archivedRow = { ...row, assignment_groups: { name: "blue", archived_at: "2026-12-01" } };
      expect(await resolve("fork", [archivedRow, original])).toEqual({ kind: "skip", reason: "group_archived" });
    });
  });

  it.each([
    ["is gone", [active], "no longer has a record of"],
    [
      "could not be created",
      [active, { ...archived, is_github_ready: false, creation_error: "failed" }],
      "could not be created"
    ]
  ])("reports an error when that upstream %s, and doesn't match by name", (_label, repos, reason) => {
    const identity = { group_name: "blue", fork_upstream_repository: "org/hw1-blue-old" };
    expect(resolveRepoCreationStrategy(assignment, identity, repos)).toEqual({
      kind: "skip",
      reason: "missing_source",
      error: expect.stringMatching(new RegExp(`org/hw1-blue-old, which .*${reason}`))
    });
  });
});

describe("assignments copy", () => {
  const HOUR = 3_600_000;
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  const source = {
    slug: "hw1",
    title: "Homework 1",
    git_provider: "github",
    repo_mode: "template_only_staff",
    template_repo: "org/handout",
    release_date: at(-HOUR)
  };
  const check = async (
    specs: { assignment: Row; releaseDateOverride?: string }[],
    { skipRepos = true, existing = [] as string[], github_org = "org" as string | null } = {}
  ) => {
    const assertCopies = load("supabase/functions/cli/commands/assignments.ts", "assertCopiesCanBeReleased", {
      assignmentProvisionsRepositories,
      resolveScheduleDate: (value?: string) => value,
      CLICommandError: Error,
      Date
    });
    const client = {
      from: () =>
        query(
          existing.map((slug) => ({ slug, class_id: 9 })),
          []
        )
    };
    return assertCopies(client, specs, { id: 9, time_zone: "UTC", github_org }, skipRepos);
  };

  it.each([
    ["past", at(-HOUR)],
    ["missing", null]
  ])("refuses the command when a copy has no handout and its release date is %s", async (_label, release_date) => {
    const other = { ...source, slug: "hw2", release_date: at(HOUR) };
    const attempt = check([{ assignment: { ...source, release_date } }, { assignment: other }]);
    await expect(attempt).rejects.toThrow(
      /^Nothing was copied\..*: "hw1"\. .*--schedule, or copy without --skip-repos/
    );
  });

  it("refuses a source without a handout even when repositories are copied", async () => {
    await expect(check([{ assignment: { ...source, template_repo: null } }], { skipRepos: false })).rejects.toThrow(
      /--schedule\.$/
    );
  });

  it.each([
    ["the schedule releases it later", [{ assignment: source, releaseDateOverride: at(HOUR) }], {}],
    ["the copy gets a handout", [{ assignment: source }], { skipRepos: false }],
    ["it creates no repositories", [{ assignment: { ...source, repo_mode: "none", template_repo: null } }], {}],
    ["the target already has it", [{ assignment: source }], { existing: ["hw1"] }]
  ])("allows it when %s", async (_label, specs, options) => {
    await expect(check(specs, options)).resolves.toBeUndefined();
  });
});
