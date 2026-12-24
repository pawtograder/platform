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
const { createRepoOptions, resolveGroupRepoStrategy, resolveStudentRepoStrategy } = jest.requireActual(
  "@/supabase/functions/_shared/assignmentRepoSource"
);

/** Runs one top-level function of an edge function file, which Jest can't import because of its Deno imports. */
function load(path: string, name: string, context: object) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  const fn = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)!;
  return runInNewContext(`${ts.transpile(fn.getText(source), { target: ts.ScriptTarget.ES2022 })}\n${name}`, context);
}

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
    single: async () => ({ data: rows[0], error: null })
  };
  for (const method of ["select", "not", "is", "in", "lte", "limit", "update"]) chain[method] = () => chain;
  return chain;
}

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

  async function sync(options: { assignment: Row; group?: string; sourceRepositories: Row[] }) {
    const { assignment, group, sourceRepositories } = options;
    const inserted: Row[] = [];
    const membership = {
      assignments: assignment,
      assignment_groups: { id: 7, name: group, repositories: [], assignment_groups_members: [] }
    };
    const enrollment = {
      class_id: 1,
      role: "student",
      disabled: false,
      user_id: "user",
      classes,
      profiles: { id: "profile", repositories: [], assignment_groups_members: group ? [membership] : [] }
    };
    const client = {
      from: (table: string) =>
        query(
          table === "user_roles"
            ? [enrollment]
            : table === "assignments"
              ? [{ group_config: "both", ...assignment, classes }]
              : sourceRepositories,
          inserted
        )
    };
    const createRepo = jest.fn(async (..._args: unknown[]) => "sha");
    const invoke = load("supabase/functions/github-user-sync/index.ts", "ensureAllReposExist", {
      getAdminSupabase: () => client,
      getGitProvider: () => ({ createRepo, syncRepoPermissions: async () => ({ madeChanges: false }) }),
      reinviteToOrgTeam: async () => true,
      isOrgInviteWindowKnownClosed: () => false,
      shouldSkipRealGithubForE2eFixture: () => false,
      sanitizeRepoNameComponent: (value: string) => value,
      resolveGroupRepoStrategy,
      resolveStudentRepoStrategy,
      createRepoOptions,
      NonRetryableRepoError: Error,
      UserVisibleError: Error,
      TZDate,
      Sentry: { addBreadcrumb: jest.fn(), captureException: jest.fn() }
    });
    const { errorMessages } = await invoke("user", "alice");
    expect(errorMessages).toEqual([]);
    return { created: createRepo.mock.calls.map((call) => call.slice(1, 4)), inserted };
  }
  const forkOptions = {
    creation_method: "fork",
    branch_protection: { blockForcePush: true, requirePullRequest: true, requiredReviewers: 0 }
  };
  const groupRow = { assignment_id: 1, repository: "org/hw1-blue", assignment_groups: { name: "blue" } };
  const studentRow = { assignment_id: 1, repository: "org/hw1-alice", profile_id: "profile" };

  it("forks the group's and the student's own earlier repositories", async () => {
    const forGroup = await sync({ assignment: fork, group: "blue", sourceRepositories: [groupRow] });
    expect(forGroup.created).toEqual([["course-hw2-group-blue", "org/hw1-blue", forkOptions]]);
    // Also without a handout, which a fork doesn't need.
    const forStudent = await sync({ assignment: { ...fork, template_repo: null }, sourceRepositories: [studentRow] });
    expect(forStudent.created).toEqual([["course-hw2-alice", "org/hw1-alice", forkOptions]]);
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
      expect(await sync({ assignment: fork, group, sourceRepositories })).toEqual({ created: [], inserted: [] });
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

describe("creating an assignment's missing repositories (assignment-create-all-repos)", () => {
  it.each([
    ["creates one whose row is still there", [{ id: 5 }], 1],
    ["creates nothing when the row was removed after it was read", [], 0]
  ])("%s", async (_label, rows, created) => {
    const createRepo = jest.fn(async () => "sha");
    const syncRepoPermissions = jest.fn(async () => ({ madeChanges: true }));
    const ensure = load("supabase/functions/assignment-create-all-repos/index.ts", "ensureExistingRepoCreated", {
      github: { getRepo: () => Promise.reject(new Error("Not Found")) },
      getGitProvider: () => ({ createRepo, syncRepoPermissions }),
      resolveRepoCreationStrategy,
      shouldSkipRealGithubForE2eFixture: () => false,
      Error,
      console: { log: jest.fn(), error: jest.fn() }
    });
    await ensure({
      repo: { id: 5, repository: "org/hw1-alice", profiles: { user_roles: { users: { github_username: "alice" } } } },
      assignment: { classes: { slug: "course" } },
      adminSupabase: { from: () => query(rows, []) },
      assignmentForStrategy: { id: 1, repo_mode: "template_only_staff", template_repo: "org/handout" },
      sourceAssignmentRepos: []
    });
    expect(createRepo).toHaveBeenCalledTimes(created);
    expect(syncRepoPermissions).toHaveBeenCalledTimes(created);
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
