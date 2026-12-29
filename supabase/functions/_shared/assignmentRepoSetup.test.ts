/**
 * Unit tests for the staff-repository setup jobs.
 *
 * What these pin is mostly ordering, because ordering is what broke. The solution job used to
 * write autograder.grader_repo before creating the repository, so any failure after that write
 * left an assignment pointing at a repo that did not exist. Now no pointer may be written until
 * the repository exists and its config has been read, and a failure at any earlier step must
 * leave the autograder row untouched. The handout's pointer write also has to precede the
 * workflow-hash update, which matches rows by template_repo.
 *
 * GitHub calls go through the injectable `github` option and Supabase through a small fake that
 * records every write, so nothing here touches the network.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-all _shared/assignmentRepoSetup.test.ts
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";

// GitHubWrapper, which this module imports, builds a GitHub App at import time and needs a
// non-empty private key. Nothing under test authenticates. Set it before the dynamic import.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const {
  setupHandoutRepo,
  setupSolutionRepo,
  runAssignmentRepoSetup,
  claimAssignmentRepoSetup,
  AssignmentSetupConfigError,
  AssignmentRepoConfigChangedError,
  AssignmentRepoOrgChangedError,
  AssignmentRepoClaimLostError
} = await import("./assignmentRepoSetup.ts");
const { NonRetryableGitHubError } = await import("./GitHubWrapper.ts");

type Row = Record<string, unknown>;
type Write = { table: string; op: "update" | "upsert"; values: Row; filters: [string, unknown][] };

/** Assignment row shape the jobs read (`*, classes(slug,github_org,forgejo_org)`). */
function assignmentRow(overrides: Row = {}): Row {
  return {
    id: 7,
    class_id: 3,
    slug: "hw1",
    title: "HW 1",
    repo_mode: "template_only_staff",
    git_provider: "github",
    has_autograder: true,
    source_assignment_id: null,
    template_repo: null,
    latest_template_sha: null,
    submission_mode: "push",
    protect_block_force_push: true,
    classes: { slug: "fa26", github_org: "neu-org", forgejo_org: null },
    ...overrides
  };
}

/**
 * Just enough of SupabaseClient for these jobs: chained select/update/upsert/eq, maybeSingle for
 * reads, a thenable builder for writes, and rpc for the template resolver.
 */
function fakeSupabase(opts: {
  assignment: Row | null;
  /** Other assignment rows, by id (a fork's source). */
  otherAssignments?: Record<number, Row>;
  /** Mutable autograder row; defaults to `{ id: 7, grader_repo: null, config: opts.config ?? null }`. */
  autograder?: Row;
  config?: unknown;
  failUpdateOn?: string;
  /** Successive answers from claim_assignment_repo_setup; true once exhausted. */
  claims?: boolean[];
  /** What a read of assignment_repo_setup returns. */
  setupRow?: Row | null;
}) {
  const autograderRow: Row = opts.autograder ?? {
    id: opts.assignment?.id ?? 7,
    grader_repo: null,
    config: opts.config ?? null,
    latest_autograder_sha: null,
    config_revision: 0
  };
  if (autograderRow.config_revision === undefined) autograderRow.config_revision = 0;
  if (autograderRow.latest_autograder_sha === undefined) autograderRow.latest_autograder_sha = null;
  const rpcCalls: { name: string; args: unknown }[] = [];
  const writes: Write[] = [];
  const log: string[] = [];
  const from = (table: string) => {
    let op: "select" | "update" | "upsert" = "select";
    let values: Row = {};
    let orFilter: string | null = null;
    const filters: [string, unknown][] = [];
    const builder = {
      select: () => builder,
      update: (v: Row) => {
        op = "update";
        values = v;
        return builder;
      },
      upsert: (v: Row) => {
        op = "upsert";
        values = v;
        writes.push({ table, op, values, filters });
        log.push(`upsert:${table}`);
        return Promise.resolve({ error: null });
      },
      eq: (col: string, val: unknown) => {
        filters.push([col, val]);
        return builder;
      },
      or: (expr: string) => {
        orFilter = expr;
        return builder;
      },
      maybeSingle: () => {
        if (table === "assignments") {
          const id = filters.find(([col]) => col === "id")?.[1] as number | undefined;
          const other = id !== undefined ? opts.otherAssignments?.[id] : undefined;
          const row = other ?? opts.assignment;
          const classFilter = filters.find(([col]) => col === "class_id");
          if (row && classFilter && row.class_id !== classFilter[1])
            return Promise.resolve({ data: null, error: null });
          return Promise.resolve({ data: row, error: null });
        }
        if (table === "assignment_repo_setup") return Promise.resolve({ data: opts.setupRow ?? null, error: null });
        if (table === "autograder") return Promise.resolve({ data: { ...autograderRow }, error: null });
        return Promise.resolve({ data: null, error: null });
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        if (op !== "update") return Promise.resolve({ data: null, error: null }).then(resolve, reject);
        const error = opts.failUpdateOn === table ? { message: `update ${table} failed`, code: "XX000" } : null;
        if (error) {
          writes.push({ table, op, values, filters });
          log.push(`update:${table}`);
          return Promise.resolve({ data: null, error }).then(resolve, reject);
        }
        if (table === "autograder" && orFilter) {
          const currentGrader = autograderRow.grader_repo as string | null;
          const match = orFilter.match(/grader_repo\.eq\."([^"]+)"/);
          const expected = match?.[1] ?? null;
          if (currentGrader !== null && currentGrader !== expected) {
            return Promise.resolve({ data: [], error: null }).then(resolve, reject);
          }
          Object.assign(autograderRow, values);
        }
        writes.push({ table, op, values, filters });
        log.push(`update:${table}`);
        return Promise.resolve({ data: [{ id: opts.assignment?.id ?? 7 }], error: null }).then(resolve, reject);
      }
    };
    return builder;
  };
  const rpc = (name: string, args?: unknown) => {
    log.push(`rpc:${name}`);
    rpcCalls.push({ name, args });
    if (name === "claim_assignment_repo_setup") {
      const a = (args ?? {}) as Record<string, unknown>;
      if (
        a.p_skip_if_completed &&
        opts.setupRow &&
        (opts.setupRow.state === "ready" || opts.setupRow.state === "skipped")
      ) {
        return Promise.resolve({ data: "already_completed", error: null });
      }
      const next = opts.claims?.length ? opts.claims.shift() : true;
      if (next && opts.setupRow) {
        opts.setupRow.claim_token = a.p_claim_token ?? a.p_holder;
        opts.setupRow.state = "in_progress";
      }
      return Promise.resolve({ data: next ? "claimed" : "held", error: null });
    }
    if (name === "record_assignment_repo_setup_event") {
      return Promise.resolve({ data: "recorded", error: null });
    }
    if (name === "resolve_class_template_repos") {
      return Promise.resolve({
        data: [{ handout_template_repo: "tpl/handout", solution_template_repo: "tpl/solution" }],
        error: null
      });
    }
    if (name === "commit_assignment_handout_repo") {
      const a = (args ?? {}) as Record<string, unknown>;
      const row = opts.assignment;
      if (!row) return Promise.resolve({ data: { status: "not_found" }, error: null });
      if ((a.p_claim_token || a.p_expected_generation) && opts.setupRow) {
        if (
          (a.p_expected_generation !== undefined &&
            opts.setupRow.generation !== undefined &&
            opts.setupRow.generation !== a.p_expected_generation) ||
          (a.p_claim_token !== undefined &&
            opts.setupRow.claim_token !== undefined &&
            opts.setupRow.claim_token !== a.p_claim_token)
        ) {
          return Promise.resolve({ data: { status: "stale_claim" }, error: null });
        }
      }
      if (row.repo_mode === "none" || row.repo_mode === "no_submission") {
        return Promise.resolve({ data: { status: "disabled" }, error: null });
      }
      const cls = (row.classes ?? {}) as { github_org?: string | null; slug?: string | null };
      if ((cls.github_org ?? "").toLowerCase() !== String(a.p_expected_org ?? "").toLowerCase()) {
        return Promise.resolve({
          data: { status: "org_changed", current_org: cls.github_org ?? null },
          error: null
        });
      }
      if (
        (cls.slug ?? "") !== String(a.p_expected_class_slug ?? "") ||
        (row.slug ?? "") !== String(a.p_expected_assignment_slug ?? "") ||
        row.repo_mode !== a.p_expected_repo_mode ||
        (a.p_expected_submission_mode !== undefined &&
          a.p_expected_submission_mode !== null &&
          (row.submission_mode ?? null) !== a.p_expected_submission_mode)
      ) {
        return Promise.resolve({ data: { status: "config_changed" }, error: null });
      }
      const error =
        opts.failUpdateOn === "assignments"
          ? { message: "commit_assignment_handout_repo failed", code: "XX000" }
          : null;
      if (error) return Promise.resolve({ data: null, error });
      const values: Row = {
        template_repo: a.p_repository,
        ...(a.p_latest_template_sha ? { latest_template_sha: a.p_latest_template_sha } : {}),
        ...(a.p_upstream_repo ? { upstream_repo: a.p_upstream_repo } : {})
      };
      writes.push({ table: "assignments", op: "update", values, filters: [["id", a.p_assignment_id]] });
      log.push("update:assignments");
      return Promise.resolve({ data: { status: "applied" }, error: null });
    }
    if (name === "commit_assignment_solution_repo") {
      const a = (args ?? {}) as Record<string, unknown>;
      const row = opts.assignment;
      if (!row) return Promise.resolve({ data: { status: "not_found" }, error: null });
      if ((a.p_claim_token || a.p_expected_generation) && opts.setupRow) {
        if (
          (a.p_expected_generation !== undefined &&
            opts.setupRow.generation !== undefined &&
            opts.setupRow.generation !== a.p_expected_generation) ||
          (a.p_claim_token !== undefined &&
            opts.setupRow.claim_token !== undefined &&
            opts.setupRow.claim_token !== a.p_claim_token)
        ) {
          return Promise.resolve({ data: { status: "stale_claim" }, error: null });
        }
      }
      if (row.repo_mode === "none" || row.repo_mode === "no_submission") {
        return Promise.resolve({ data: { status: "disabled" }, error: null });
      }
      const cls = (row.classes ?? {}) as { github_org?: string | null; slug?: string | null };
      if (a.p_expected_org && (cls.github_org ?? "").toLowerCase() !== String(a.p_expected_org).toLowerCase()) {
        return Promise.resolve({
          data: { status: "org_changed", current_org: cls.github_org ?? null },
          error: null
        });
      }
      if (
        (a.p_expected_class_slug && (cls.slug ?? "") !== String(a.p_expected_class_slug)) ||
        (a.p_expected_assignment_slug && (row.slug ?? "") !== String(a.p_expected_assignment_slug)) ||
        (a.p_expected_repo_mode && row.repo_mode !== a.p_expected_repo_mode)
      ) {
        return Promise.resolve({ data: { status: "config_changed" }, error: null });
      }
      const currentGrader = autograderRow.grader_repo as string | null;
      if (
        currentGrader !== null &&
        currentGrader !== a.p_grader_repo &&
        (!a.p_allow_replace_repo || currentGrader !== a.p_allow_replace_repo)
      ) {
        return Promise.resolve({
          data: {
            status: "alternate_repo",
            grader_repo: currentGrader,
            has_config: autograderRow.config !== null,
            config_revision: autograderRow.config_revision
          },
          error: null
        });
      }
      if (
        currentGrader === a.p_grader_repo &&
        autograderRow.config !== null &&
        autograderRow.latest_autograder_sha !== null &&
        a.p_latest_autograder_sha &&
        autograderRow.latest_autograder_sha !== a.p_latest_autograder_sha
      ) {
        return Promise.resolve({
          data: {
            status: "superseded",
            config_revision: autograderRow.config_revision,
            latest_autograder_sha: autograderRow.latest_autograder_sha
          },
          error: null
        });
      }
      const error =
        opts.failUpdateOn === "autograder"
          ? { message: "commit_assignment_solution_repo failed", code: "XX000" }
          : null;
      if (error) return Promise.resolve({ data: null, error });
      const nextRev = Number(autograderRow.config_revision ?? 0) + 1;
      const agValues: Row = {
        grader_repo: a.p_grader_repo,
        ...(a.p_config !== null && a.p_config !== undefined ? { config: a.p_config } : {}),
        ...(a.p_latest_autograder_sha ? { latest_autograder_sha: a.p_latest_autograder_sha } : {})
      };
      Object.assign(autograderRow, agValues, { config_revision: nextRev });
      writes.push({ table: "autograder", op: "update", values: agValues, filters: [["id", a.p_assignment_id]] });
      log.push("update:autograder");
      if (a.p_autograder_points !== null && a.p_autograder_points !== undefined) {
        writes.push({
          table: "assignments",
          op: "update",
          values: { autograder_points: a.p_autograder_points },
          filters: [["id", a.p_assignment_id]]
        });
        log.push("update:assignments");
      }
      return Promise.resolve({ data: { status: "applied", config_revision: nextRev }, error: null });
    }
    if (name === "apply_autograder_solution_config") {
      const a = (args ?? {}) as Record<string, unknown>;
      if (autograderRow.grader_repo !== a.p_grader_repo) {
        return Promise.resolve({
          data: { status: "repo_mismatch", grader_repo: autograderRow.grader_repo },
          error: null
        });
      }
      if (
        a.p_expected_config_revision !== undefined &&
        a.p_expected_config_revision !== null &&
        Number(autograderRow.config_revision) !== Number(a.p_expected_config_revision)
      ) {
        return Promise.resolve({
          data: {
            status: "stale_revision",
            config_revision: autograderRow.config_revision,
            latest_autograder_sha: autograderRow.latest_autograder_sha
          },
          error: null
        });
      }
      if (
        a.p_require_expected_sha &&
        (autograderRow.latest_autograder_sha ?? null) !== (a.p_expected_latest_autograder_sha ?? null)
      ) {
        return Promise.resolve({
          data: {
            status: "stale_revision",
            config_revision: autograderRow.config_revision,
            latest_autograder_sha: autograderRow.latest_autograder_sha
          },
          error: null
        });
      }
      const nextRev = Number(autograderRow.config_revision ?? 0) + 1;
      const agValues: Row = {
        config: a.p_config,
        ...(a.p_advance_sha !== false && a.p_latest_autograder_sha
          ? { latest_autograder_sha: a.p_latest_autograder_sha }
          : {})
      };
      Object.assign(autograderRow, agValues, { config_revision: nextRev });
      writes.push({ table: "autograder", op: "update", values: agValues, filters: [["id", a.p_assignment_id]] });
      log.push("update:autograder");
      writes.push({
        table: "assignments",
        op: "update",
        values: { autograder_points: a.p_autograder_points },
        filters: [["id", a.p_assignment_id]]
      });
      log.push("update:assignments");
      return Promise.resolve({ data: { status: "applied", config_revision: nextRev }, error: null });
    }
    return Promise.resolve({ data: null, error: null });
  };
  // deno-lint-ignore no-explicit-any
  return { client: { from, rpc } as any, writes, log, rpcCalls };
}

/** GitHub fakes that append to the same log as the database fake, so ordering is checkable. */
function fakeGithub(log: string[], overrides: Record<string, (...args: unknown[]) => unknown> = {}) {
  const calls: { name: string; args: unknown[] }[] = [];
  const wrap =
    (name: string, impl: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
      log.push(`gh:${name}`);
      return Promise.resolve(overrides[name] ? overrides[name](...args) : impl(...args));
    };
  return {
    calls,
    github: {
      createRepo: wrap("createRepo", () => "head-sha-1"),
      syncRepoPermissions: wrap("syncRepoPermissions", () => ({ madeChanges: false, removalsSkipped: false })),
      getFileFromRepo: wrap("getFileFromRepo", () => ({
        content: "grader: overlay\ngradedParts: []\nsubmissionFiles:\n  files: ['src/**/*.java']\n  testFiles: []\n"
      })),
      deleteFileFromRepo: wrap("deleteFileFromRepo", () => ({ deleted: true, commit_sha: "stripped-sha" })),
      getDefaultBranchHeadSha: wrap("getDefaultBranchHeadSha", (repoFullName: unknown) =>
        typeof repoFullName === "string" && repoFullName.includes("-solution-") ? "head-sha-1" : "handout-head"
      ),
      updateAutograderWorkflowHash: wrap("updateAutograderWorkflowHash", () => null)
      // deno-lint-ignore no-explicit-any
    } as any
  };
}

const scope = () => new Sentry.Scope();

// ------------------------------------------------------------------------------------------------
// Solution
// ------------------------------------------------------------------------------------------------

Deno.test("solution: pointers are written once, after the repo exists and its config was read", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log);
  const result = await setupSolutionRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github
  });

  assertEquals(result.state, "ready");
  assertEquals(result.repo_full_name, "neu-org/fa26-solution-hw1");

  const autograderWrites = db.writes.filter((w) => w.table === "autograder");
  assertEquals(autograderWrites.length, 1, "one write, carrying every pointer together");
  const w = autograderWrites[0];
  assertEquals(w.values.grader_repo, "neu-org/fa26-solution-hw1");
  assertEquals(w.values.latest_autograder_sha, "head-sha-1");
  assertEquals((w.values.config as { grader: string }).grader, "overlay");

  const firstAutograderWrite = db.log.indexOf("update:autograder");
  assert(db.log.indexOf("gh:createRepo") < firstAutograderWrite);
  assert(db.log.indexOf("gh:getFileFromRepo") < firstAutograderWrite);
});

Deno.test("solution: the config is read at the commit being recorded, not the moving default branch", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log);
  await setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
  const read = gh.calls.find((c) => c.name === "getFileFromRepo")!;
  assertEquals(read.args[0], "neu-org/fa26-solution-hw1");
  assertEquals(read.args[1], "pawtograder.yml");
  assertEquals(read.args[3], "head-sha-1");
});

for (const failing of ["createRepo", "syncRepoPermissions", "getFileFromRepo"]) {
  Deno.test(`solution: a ${failing} failure leaves the autograder row untouched`, async () => {
    const db = fakeSupabase({ assignment: assignmentRow() });
    const gh = fakeGithub(db.log, {
      [failing]: () => {
        throw new Error(`${failing} exploded`);
      }
    });
    await assertRejects(
      () => setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github }),
      Error,
      `${failing} exploded`
    );
    assertEquals(
      db.writes.filter((w) => w.table === "autograder"),
      [],
      "no grader_repo pointing at a repository that may not exist"
    );
  });
}

Deno.test("solution: a failed pointer write fails the job instead of reporting success", async () => {
  const db = fakeSupabase({ assignment: assignmentRow(), failUpdateOn: "autograder" });
  const gh = fakeGithub(db.log);
  await assertRejects(() =>
    setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github })
  );
});

Deno.test("solution: running twice converges on the same pointers", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log);
  const opts = { adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github };
  await setupSolutionRepo(opts);
  await setupSolutionRepo(opts);
  const [a, b] = db.writes.filter((w) => w.table === "autograder").map((w) => w.values);
  assertEquals(a, b);
});

Deno.test("solution: no-repository modes skip without touching GitHub", async () => {
  for (const repo_mode of ["none", "no_submission"]) {
    const db = fakeSupabase({ assignment: assignmentRow({ repo_mode }) });
    const gh = fakeGithub(db.log);
    const result = await setupSolutionRepo({
      adminSupabase: db.client,
      assignmentId: 7,
      scope: scope(),
      github: gh.github
    });
    assertEquals(result.state, "skipped");
    assertEquals(result.skip_reason, "no_repositories");
    assertEquals(gh.calls, []);
  }
});

Deno.test("solution: a course with no GitHub org is a non-retryable configuration error", async () => {
  const db = fakeSupabase({ assignment: assignmentRow({ classes: { slug: "fa26", github_org: null } }) });
  const gh = fakeGithub(db.log);
  const err = await assertRejects(() =>
    setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github })
  );
  assert(err instanceof AssignmentSetupConfigError);
  assert(err instanceof NonRetryableGitHubError, "so the worker dead-letters it without tripping the org circuit");
  assertEquals(gh.calls, []);
});

Deno.test("solution: only createRepo runs inside the per-org limiter", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log);
  const inside: string[] = [];
  await setupSolutionRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github,
    scheduleCreate: async (org, fn) => {
      assertEquals(org, "neu-org", "the limiter is charged to the org the repo is created in");
      const before = gh.calls.length;
      const out = await fn();
      inside.push(...gh.calls.slice(before).map((c) => c.name));
      return out;
    }
  });
  assertEquals(inside, ["createRepo"]);
});

// ------------------------------------------------------------------------------------------------
// Handout
// ------------------------------------------------------------------------------------------------

Deno.test("handout: the pointer is written after creation and before the workflow hash", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log);
  const result = await setupHandoutRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github
  });

  assertEquals(result.state, "ready");
  assertEquals(result.repo_full_name, "neu-org/fa26-handout-hw1");
  const pointer = db.writes.find((w) => w.table === "assignments")!;
  assertEquals(pointer.values.template_repo, "neu-org/fa26-handout-hw1");
  assertEquals(pointer.values.latest_template_sha, "handout-head");

  // updateAutograderWorkflowHash matches autograder rows by template_repo, so it must run after.
  assert(db.log.indexOf("gh:createRepo") < db.log.indexOf("update:assignments"));
  assert(db.log.indexOf("update:assignments") < db.log.indexOf("gh:updateAutograderWorkflowHash"));
  const hash = gh.calls.find((c) => c.name === "updateAutograderWorkflowHash")!;
  assertEquals(hash.args, ["neu-org/fa26-handout-hw1", "handout-head"]);
});

Deno.test("handout: a createRepo failure writes no pointer", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log, {
    createRepo: () => {
      throw new Error("GitHub took too long");
    }
  });
  await assertRejects(() =>
    setupHandoutRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github })
  );
  assertEquals(db.writes, []);
});

Deno.test("handout: a repo-only assignment strips grade.yml and records that commit", async () => {
  const db = fakeSupabase({ assignment: assignmentRow({ has_autograder: false }) });
  const gh = fakeGithub(db.log);
  await setupHandoutRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
  const pointer = db.writes.find((w) => w.table === "assignments")!;
  assertEquals(pointer.values.latest_template_sha, "stripped-sha");
  assertEquals(
    gh.calls.some((c) => c.name === "updateAutograderWorkflowHash"),
    false,
    "no grade.yml to hash"
  );
});

Deno.test("handout: a fork whose autograder setting differs from its source is a configuration error", async () => {
  const db = fakeSupabase({
    assignment: assignmentRow({ repo_mode: "fork_from_prior_assignment", source_assignment_id: 6 }),
    otherAssignments: {
      6: { id: 6, class_id: 3, title: "HW 0", has_autograder: false, template_repo: "neu-org/fa26-handout-hw0" }
    }
  });
  const gh = fakeGithub(db.log);
  const err = await assertRejects(() =>
    setupHandoutRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github })
  );
  assert(err instanceof AssignmentSetupConfigError);
  assertEquals(gh.calls, []);
  assertEquals(db.writes, []);
});

Deno.test("handout: a fork adopts its source's handout without creating a repository", async () => {
  const db = fakeSupabase({
    assignment: assignmentRow({ repo_mode: "fork_from_prior_assignment", source_assignment_id: 6 }),
    otherAssignments: {
      6: {
        id: 6,
        class_id: 3,
        title: "HW 0",
        has_autograder: true,
        template_repo: "neu-org/fa26-handout-hw0",
        latest_template_sha: "src-sha"
      }
    }
  });
  const gh = fakeGithub(db.log);
  const result = await setupHandoutRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github
  });
  assertEquals(result.state, "ready");
  assertEquals(result.repo_full_name, "neu-org/fa26-handout-hw0");
  assertEquals(
    gh.calls.map((c) => c.name),
    ["updateAutograderWorkflowHash"]
  );
  const pointer = db.writes.find((w) => w.table === "assignments")!;
  assertEquals(pointer.values, { template_repo: "neu-org/fa26-handout-hw0", latest_template_sha: "src-sha" });
});

Deno.test("both: a deleted assignment is skipped, not failed", async () => {
  for (const job of [setupHandoutRepo, setupSolutionRepo]) {
    const db = fakeSupabase({ assignment: null });
    const gh = fakeGithub(db.log);
    const result = await job({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
    assertEquals(result.state, "skipped");
    assertEquals(result.skip_reason, "assignment_not_found");
    assertEquals(gh.calls, []);
  }
});

Deno.test("both: E2E fixtures never reach GitHub", async () => {
  const fixture = assignmentRow({ classes: { slug: "e2e-ignore-abc", github_org: "pawtograder-playground" } });
  for (const job of [setupHandoutRepo, setupSolutionRepo]) {
    const db = fakeSupabase({ assignment: fixture });
    const gh = fakeGithub(db.log);
    const result = await job({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
    assertEquals(result.state, "skipped");
    assertEquals(result.skip_reason, "e2e_fixture");
    assertEquals(gh.calls, []);
  }
});

// ------------------------------------------------------------------------------------------------
// The synchronous wrapper path
// ------------------------------------------------------------------------------------------------

Deno.test("wrapper: an assignment outside the authorized class is not claimed or reported on", async () => {
  // Authorized for class 99; the assignment is in class 3.
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log);
  const result = await runAssignmentRepoSetup("solution", {
    adminSupabase: db.client,
    assignmentId: 7,
    classId: 99,
    scope: scope(),
    github: gh.github
  });
  assertEquals(result.skip_reason, "assignment_not_found");
  assertEquals(db.rpcCalls, [], "no claim, no event: another course's row stays as it was");
  assertEquals(gh.calls, []);
});

Deno.test("wrapper: claims, runs, and reports success", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log);
  const result = await runAssignmentRepoSetup("solution", {
    adminSupabase: db.client,
    assignmentId: 7,
    classId: 3,
    scope: scope(),
    github: gh.github
  });
  assertEquals(result.state, "ready");
  assertEquals(db.log.indexOf("rpc:claim_assignment_repo_setup") < db.log.indexOf("gh:createRepo"), true);
  const report = db.rpcCalls.find((c) => c.name === "record_assignment_repo_setup_event");
  assertEquals((report?.args as { p_event: string }).p_event, "succeeded");
});

Deno.test("wrapper: when the worker holds the claim, it waits and returns the worker's result", async () => {
  const db = fakeSupabase({
    assignment: assignmentRow(),
    claims: [false],
    setupRow: { state: "ready", repo_full_name: "neu-org/fa26-solution-hw1" }
  });
  const gh = fakeGithub(db.log);
  const result = await runAssignmentRepoSetup("solution", {
    adminSupabase: db.client,
    assignmentId: 7,
    classId: 3,
    scope: scope(),
    github: gh.github
  });
  assertEquals(result.state, "ready");
  assertEquals(result.response.org_name, "neu-org");
  assertEquals(result.response.repo_name, "fa26-solution-hw1");
  assertEquals(gh.calls, [], "never ran createRepo alongside the worker");
});

Deno.test("solution: an empty or null pawtograder.yml is a configuration error, not a ready repo", async () => {
  for (const content of ["", "null\n", "- just\n- a list\n"]) {
    const db = fakeSupabase({ assignment: assignmentRow() });
    const gh = fakeGithub(db.log, { getFileFromRepo: () => ({ content }) });
    const err = await assertRejects(() =>
      setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github })
    );
    assert(err instanceof AssignmentSetupConfigError, `content ${JSON.stringify(content)}`);
    assertEquals(
      db.writes.filter((w) => w.table === "autograder"),
      []
    );
  }
});

Deno.test("both: repositories turned off mid-job stop the job before any pointer is written back", async () => {
  for (const job of [setupHandoutRepo, setupSolutionRepo]) {
    const row = assignmentRow();
    const db = fakeSupabase({ assignment: row });
    // The instructor switches to "none" while createRepo is running.
    const gh = fakeGithub(db.log, {
      createRepo: () => {
        row.repo_mode = "none";
        return "head-sha-1";
      }
    });
    const result = await job({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
    assertEquals(result.state, "skipped");
    assertEquals(result.skip_reason, "no_repositories");
    assertEquals(
      db.writes.filter((w) => w.table === "assignments" || w.table === "autograder"),
      [],
      "no pointer written onto an assignment that no longer uses repositories"
    );
  }
});

Deno.test("both: a switch to a different repository mode mid-job is retried with the new plan", async () => {
  for (const job of [setupHandoutRepo, setupSolutionRepo]) {
    const row = assignmentRow();
    const db = fakeSupabase({ assignment: row });
    const gh = fakeGithub(db.log, {
      createRepo: () => {
        row.repo_mode = "template_with_student_forks";
        return "head-sha-1";
      }
    });
    await assertRejects(
      () => job({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github }),
      AssignmentRepoConfigChangedError
    );
    assertEquals(
      db.writes.filter((w) => w.table === "assignments" || w.table === "autograder"),
      [],
      "the stale plan writes nothing"
    );
  }
});

Deno.test("solution: malformed YAML is a configuration error, not a retry", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log, { getFileFromRepo: () => ({ content: "grader: [unterminated\n" }) });
  await assertRejects(
    () => setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github }),
    AssignmentSetupConfigError,
    "not valid YAML"
  );
});

Deno.test("handout: a failed head lookup falls back to the sha createRepo returned", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log, {
    getDefaultBranchHeadSha: () => {
      throw new Error("transient");
    }
  });
  await setupHandoutRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
  const pointer = db.writes.find((w) => w.table === "assignments")!;
  assertEquals(pointer.values.latest_template_sha, "head-sha-1");
});

Deno.test("handout: Forgejo assignment skips in worker without touching GitHub even without a github_org", async () => {
  const db = fakeSupabase({
    assignment: assignmentRow({
      git_provider: "forgejo",
      classes: { slug: "fa26", github_org: null, forgejo_org: "cs3100" }
    })
  });
  const gh = fakeGithub(db.log);
  const result = await setupHandoutRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github
  });
  assertEquals(result.state, "skipped");
  assertEquals(result.skip_reason, "forgejo_handout");
  assertEquals(gh.calls, []);
  assertEquals(db.writes, []);
});

Deno.test("handout: Forgejo assignment delegates to createForgejoHandout callback when provided", async () => {
  const db = fakeSupabase({
    assignment: assignmentRow({
      git_provider: "forgejo",
      classes: { slug: "fa26", github_org: null, forgejo_org: "cs3100" }
    })
  });
  const gh = fakeGithub(db.log);
  let calledWithId: number | null = null;
  const result = await setupHandoutRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github,
    createForgejoHandout: async (assignment) => {
      calledWithId = assignment.id;
      return { org_name: "cs3100", repo_name: "fa26-handout-hw1", repo_mode: assignment.repo_mode };
    }
  });
  assertEquals(calledWithId, 7);
  assertEquals(result.state, "ready");
  assertEquals(result.repo_full_name, "cs3100/fa26-handout-hw1");
  assertEquals(gh.calls, []);
});

Deno.test(
  "handout: switching git_provider to forgejo mid-job retries instead of writing a GitHub pointer",
  async () => {
    const row = assignmentRow();
    const db = fakeSupabase({ assignment: row });
    const gh = fakeGithub(db.log, {
      createRepo: () => {
        row.git_provider = "forgejo";
        return "head-sha-1";
      }
    });
    await assertRejects(
      () => setupHandoutRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github }),
      AssignmentRepoConfigChangedError
    );
    assertEquals(db.writes, []);
  }
);

Deno.test("solution: Forgejo assignment creates GitHub grader repo and skips GitHub handout-hash seeding", async () => {
  const db = fakeSupabase({
    assignment: assignmentRow({
      git_provider: "forgejo",
      template_repo: "cs3100/fa26-handout-hw1",
      latest_template_sha: "forgejo-sha"
    })
  });
  const gh = fakeGithub(db.log);
  const result = await setupSolutionRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github
  });
  assertEquals(result.state, "ready");
  assertEquals(result.repo_full_name, "neu-org/fa26-solution-hw1");
  assertEquals(
    db.writes.filter((w) => w.table === "assignment_handout_file_hashes"),
    [],
    "Forgejo handouts are not fetched through the GitHub API"
  );
});

Deno.test("solution: calculates and persists assignments.autograder_points from pawtograder.yml", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log, {
    getFileFromRepo: () => ({
      content: [
        "grader: overlay",
        "gradedParts:",
        "  - name: Part 1",
        "    gradedUnits:",
        "      - name: Regular",
        "        tests: ['FooTest']",
        "        testCount: 2",
        "        points: 30",
        "      - name: Mutation",
        "        locations: ['src/Foo.java']",
        "        linearScoring:",
        "          points: 20",
        "submissionFiles:",
        "  files: ['src/**/*.java']",
        "  testFiles: []"
      ].join("\n")
    })
  });
  await setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
  const pointsWrite = db.writes.find((w) => w.table === "assignments" && "autograder_points" in w.values);
  assertEquals(pointsWrite?.values.autograder_points, 50);
});

Deno.test("solution: preserves a working manually configured grader_repo and rejects a missing one", async () => {
  // Working manual repo configured before the job starts: verifies pawtograder.yml on GitHub
  // without calling createRepo or overwriting grader_repo.
  const dbBefore = fakeSupabase({
    assignment: assignmentRow({ git_provider: "forgejo" }),
    autograder: { id: 7, grader_repo: "neu-org/custom-grader", config: { grader: "overlay" } }
  });
  const ghBefore = fakeGithub(dbBefore.log);
  const resBefore = await setupSolutionRepo({
    adminSupabase: dbBefore.client,
    assignmentId: 7,
    scope: scope(),
    github: ghBefore.github
  });
  assertEquals(resBefore.state, "ready");
  assertEquals(resBefore.repo_full_name, "neu-org/custom-grader");
  assertEquals(
    ghBefore.calls.map((c) => c.name),
    ["getFileFromRepo"]
  );
  assertEquals(dbBefore.writes, []);

  // Missing alternate repo (e.g. backfilled noncanonical pointer whose repo does not exist):
  // must fail with AssignmentSetupConfigError instead of falsely returning ready or overwriting it.
  const dbMissing = fakeSupabase({
    assignment: assignmentRow(),
    autograder: { id: 7, grader_repo: "neu-org/missing-custom", config: null }
  });
  const ghMissing = fakeGithub(dbMissing.log, {
    getFileFromRepo: () => {
      const err = new Error("Not Found") as Error & { status?: number };
      err.status = 404;
      throw err;
    }
  });
  await assertRejects(
    () =>
      setupSolutionRepo({
        adminSupabase: dbMissing.client,
        assignmentId: 7,
        scope: scope(),
        github: ghMissing.github
      }),
    AssignmentSetupConfigError,
    "missing-custom"
  );
  assertEquals(dbMissing.writes, []);

  // Working manual repo configured mid-job (with config still NULL): verifies and hydrates config
  // without overwriting grader_repo with the canonical repo name.
  const autograderRow: Row = { id: 7, grader_repo: null, config: null, config_revision: 0 };
  const dbDuring = fakeSupabase({
    assignment: assignmentRow({ git_provider: "forgejo" }),
    autograder: autograderRow
  });
  const ghDuring = fakeGithub(dbDuring.log, {
    createRepo: () => {
      autograderRow.grader_repo = "neu-org/manual-grader";
      return "head-sha-1";
    }
  });
  const resDuring = await setupSolutionRepo({
    adminSupabase: dbDuring.client,
    assignmentId: 7,
    scope: scope(),
    github: ghDuring.github
  });
  assertEquals(resDuring.state, "ready");
  assertEquals(resDuring.repo_full_name, "neu-org/manual-grader");
  assertEquals(autograderRow.grader_repo, "neu-org/manual-grader");
  assert(autograderRow.config !== null, "missing config hydrated from manual repo");
});

Deno.test("solution: rejects invalid pawtograder.yml structures before writing any DB pointer", async () => {
  const invalidPayloads = [
    "{}\n",
    "grader: overlay\nsubmissionFiles:\n  files: []\n  testFiles: []\n",
    "grader: overlay\ngradedParts: []\n",
    "grader: overlay\ngradedParts:\n  - null\nsubmissionFiles:\n  files: []\n  testFiles: []\n",
    "grader: overlay\ngradedParts:\n  - name: P1\n    gradedUnits:\n      - null\nsubmissionFiles:\n  files: []\n  testFiles: []\n"
  ];
  for (const content of invalidPayloads) {
    const db = fakeSupabase({ assignment: assignmentRow() });
    const gh = fakeGithub(db.log, { getFileFromRepo: () => ({ content }) });
    await assertRejects(
      () => setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github }),
      AssignmentSetupConfigError
    );
    assertEquals(db.writes, [], `no writes for invalid payload: ${JSON.stringify(content)}`);
  }
});

Deno.test("solution: catches a default-branch push that arrived before grader_repo was saved", async () => {
  const db = fakeSupabase({ assignment: assignmentRow() });
  const gh = fakeGithub(db.log, {
    createRepo: () => "sha-A",
    getDefaultBranchHeadSha: () => "sha-B",
    getFileFromRepo: (_repo: unknown, _path: unknown, _scope: unknown, ref: unknown) => ({
      content:
        ref === "sha-B"
          ? [
              "grader: overlay",
              "gradedParts:",
              "  - name: P1",
              "    gradedUnits:",
              "      - name: T1",
              "        tests: ['T1']",
              "        testCount: 1",
              "        points: 50",
              "submissionFiles:",
              "  files: ['src/**']",
              "  testFiles: []"
            ].join("\n")
          : [
              "grader: overlay",
              "gradedParts:",
              "  - name: P1",
              "    gradedUnits:",
              "      - name: T1",
              "        tests: ['T1']",
              "        testCount: 1",
              "        points: 30",
              "submissionFiles:",
              "  files: ['src/**']",
              "  testFiles: []"
            ].join("\n")
    })
  });
  const result = await setupSolutionRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github
  });
  assertEquals(result.state, "ready");
  const pointsWrites = db.writes
    .filter((w) => w.table === "assignments" && "autograder_points" in w.values)
    .map((w) => w.values.autograder_points);
  assertEquals(pointsWrites, [30, 50]);
  const agWrites = db.writes.filter((w) => w.table === "autograder");
  assertEquals(agWrites.at(-1)?.values.latest_autograder_sha, "sha-B");
});

Deno.test("solution: preserves newer revision metadata when a webhook already advanced the repo", async () => {
  const db = fakeSupabase({
    assignment: assignmentRow(),
    autograder: {
      id: 7,
      grader_repo: "neu-org/fa26-solution-hw1",
      config: { grader: "overlay", gradedParts: [], submissionFiles: { files: [], testFiles: [] } },
      latest_autograder_sha: "sha-B",
      config_revision: 4
    }
  });
  const gh = fakeGithub(db.log, {
    createRepo: () => "sha-A",
    getDefaultBranchHeadSha: () => "sha-B"
  });
  const result = await setupSolutionRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    github: gh.github
  });
  assertEquals(result.state, "ready");
  assertEquals(db.writes, [], "superseded commit A must not overwrite commit B's config or points");
});

Deno.test("both: expectedOrg mismatch and mid-run org change throw AssignmentRepoOrgChangedError", async () => {
  for (const job of [setupHandoutRepo, setupSolutionRepo]) {
    // Mismatch before any GitHub call (e.g. course moved between worker pre-check and loadAssignment)
    const dbEarly = fakeSupabase({
      assignment: assignmentRow({ classes: { slug: "fa26", github_org: "org-b", forgejo_org: null } })
    });
    const ghEarly = fakeGithub(dbEarly.log);
    const errEarly = await assertRejects(
      () =>
        job({
          adminSupabase: dbEarly.client,
          assignmentId: 7,
          scope: scope(),
          expectedOrg: "org-a",
          github: ghEarly.github
        }),
      AssignmentRepoOrgChangedError
    );
    assertEquals(errEarly.currentOrg, "org-b");
    assertEquals(ghEarly.calls, [], "must not touch GitHub under another org's lease");

    // Org changes while waiting inside scheduleCreate limiter callback: stops before createRepo
    const row = assignmentRow({ classes: { slug: "fa26", github_org: "org-a", forgejo_org: null } });
    const dbWait = fakeSupabase({ assignment: row });
    const ghWait = fakeGithub(dbWait.log);
    const errWait = await assertRejects(
      () =>
        job({
          adminSupabase: dbWait.client,
          assignmentId: 7,
          scope: scope(),
          expectedOrg: "org-a",
          github: ghWait.github,
          scheduleCreate: async (_org, fn) => {
            (row.classes as { github_org: string }).github_org = "org-b";
            return await fn();
          }
        }),
      AssignmentRepoOrgChangedError
    );
    assertEquals(errWait.currentOrg, "org-b");
    assertEquals(ghWait.calls, [], "recheck inside scheduleCreate prevents createRepo in stale org");
    assertEquals(dbWait.writes, []);
  }
});

Deno.test("solution: stale setup-owned pointer from an old org is replaced under the new org", async () => {
  const autograderRow: Row = {
    id: 7,
    grader_repo: "org-a/fa26-solution-hw1",
    config: { grader: "overlay" },
    latest_autograder_sha: "old-sha",
    config_revision: 1
  };
  const db = fakeSupabase({
    assignment: assignmentRow({ classes: { slug: "fa26", github_org: "org-b", forgejo_org: null } }),
    autograder: autograderRow,
    setupRow: { managed_repo_full_name: "org-a/fa26-solution-hw1" }
  });
  const gh = fakeGithub(db.log);
  const result = await setupSolutionRepo({
    adminSupabase: db.client,
    assignmentId: 7,
    scope: scope(),
    expectedOrg: "org-b",
    github: gh.github
  });
  assertEquals(result.state, "ready");
  assertEquals(result.repo_full_name, "org-b/fa26-solution-hw1");
  assertEquals(autograderRow.grader_repo, "org-b/fa26-solution-hw1");
});

Deno.test(
  "wrapper: records synchronous failure in one holder-fenced gave_up event without releasing claim first",
  async () => {
    const db = fakeSupabase({ assignment: assignmentRow() });
    const gh = fakeGithub(db.log, {
      createRepo: () => {
        throw new Error("boom");
      }
    });
    await assertRejects(
      () =>
        runAssignmentRepoSetup("solution", {
          adminSupabase: db.client,
          assignmentId: 7,
          classId: 3,
          scope: scope(),
          github: gh.github
        }),
      Error,
      "boom"
    );
    const eventCalls = db.rpcCalls.filter((c) => c.name === "record_assignment_repo_setup_event");
    assertEquals(eventCalls.length, 1, "single atomic gave_up report instead of attempt_failed + gave_up");
    const args = eventCalls[0].args as Record<string, unknown>;
    assertEquals(args.p_event, "gave_up");
    assertEquals(args.p_increment_failures, true);
    assert(typeof args.p_claim_token === "string" && args.p_claim_token.startsWith("edge:"));
  }
);

Deno.test("solution: preserves rate-limit 403 errors when verifying an alternate repo", async () => {
  const rateLimitCases: Array<Error & { status?: number; response?: { headers?: Record<string, string> } }> = [
    Object.assign(new Error("API rate limit exceeded"), {
      status: 403,
      response: { headers: { "x-ratelimit-remaining": "0" } }
    }),
    Object.assign(new Error("You have exceeded a secondary rate limit"), {
      status: 403,
      response: { headers: { "retry-after": "60" } }
    })
  ];
  for (const rlErr of rateLimitCases) {
    const db = fakeSupabase({
      assignment: assignmentRow(),
      autograder: { id: 7, grader_repo: "neu-org/custom-grader", config: { grader: "overlay" }, config_revision: 1 }
    });
    const gh = fakeGithub(db.log, {
      getFileFromRepo: () => {
        throw rlErr;
      }
    });
    const caught = await assertRejects(() =>
      setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github })
    );
    assert(
      !(caught instanceof AssignmentSetupConfigError),
      "rate-limited 403 must remain retryable instead of becoming AssignmentSetupConfigError"
    );
  }

  // Genuine 403 access denial still fails with actionable AssignmentSetupConfigError.
  const dbDenied = fakeSupabase({
    assignment: assignmentRow(),
    autograder: { id: 7, grader_repo: "neu-org/custom-grader", config: { grader: "overlay" }, config_revision: 1 }
  });
  const ghDenied = fakeGithub(dbDenied.log, {
    getFileFromRepo: () => {
      const err = new Error("Resource not accessible by integration") as Error & {
        status?: number;
        response?: { headers?: Record<string, string> };
      };
      err.status = 403;
      err.response = { headers: { "x-ratelimit-remaining": "4999" } };
      throw err;
    }
  });
  await assertRejects(
    () =>
      setupSolutionRepo({ adminSupabase: dbDenied.client, assignmentId: 7, scope: scope(), github: ghDenied.github }),
    AssignmentSetupConfigError
  );
});

Deno.test("solution: alternate-repo hydration reads pawtograder.yml at the resolved head SHA", async () => {
  const db = fakeSupabase({
    assignment: assignmentRow(),
    autograder: { id: 7, grader_repo: "neu-org/custom-grader", config: null, config_revision: 2 }
  });
  const gh = fakeGithub(db.log, {
    getDefaultBranchHeadSha: () => "alt-sha-99"
  });
  const res = await setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
  assertEquals(res.state, "ready");
  assertEquals(
    gh.calls.map((c) => c.name),
    ["getDefaultBranchHeadSha", "getFileFromRepo"]
  );
  assertEquals(gh.calls[1].args[3], "alt-sha-99", "getFileFromRepo must be pinned to the resolved head SHA");
  const applyCall = db.rpcCalls.find((c) => c.name === "apply_autograder_solution_config")!;
  assertEquals((applyCall.args as Record<string, unknown>).p_latest_autograder_sha, "alt-sha-99");
  assertEquals((applyCall.args as Record<string, unknown>).p_advance_sha, true);
  assertEquals((applyCall.args as Record<string, unknown>).p_expected_config_revision, 2);

  // When no head SHA is available, do not advance latest_autograder_sha from an unpinned read.
  const dbNoSha = fakeSupabase({
    assignment: assignmentRow(),
    autograder: { id: 7, grader_repo: "neu-org/custom-grader", config: null, config_revision: 3 }
  });
  const ghNoSha = fakeGithub(dbNoSha.log, {
    getDefaultBranchHeadSha: () => undefined
  });
  await setupSolutionRepo({ adminSupabase: dbNoSha.client, assignmentId: 7, scope: scope(), github: ghNoSha.github });
  const applyNoSha = dbNoSha.rpcCalls.find((c) => c.name === "apply_autograder_solution_config")!;
  assertEquals((applyNoSha.args as Record<string, unknown>).p_latest_autograder_sha, undefined);
  assertEquals((applyNoSha.args as Record<string, unknown>).p_advance_sha, false);
});

Deno.test(
  "solution: alternate-repo fallback fences hydration on config_revision and re-reads on stale_revision",
  async () => {
    const autograderRow: Row = {
      id: 7,
      grader_repo: null,
      config: null,
      latest_autograder_sha: null,
      config_revision: 5
    };
    const db = fakeSupabase({
      assignment: assignmentRow({ git_provider: "forgejo" }),
      autograder: autograderRow
    });
    const gh = fakeGithub(db.log, {
      createRepo: () => {
        // Instructor points at a manual repo with no config yet while createRepo runs.
        autograderRow.grader_repo = "neu-org/manual-grader";
        autograderRow.config_revision = 6;
        return "head-sha-1";
      },
      getFileFromRepo: (repo: unknown) => {
        // While the fallback reads GitHub for the manual repo, a webhook hydrates it first!
        if (repo === "neu-org/manual-grader") {
          autograderRow.config = { grader: "overlay", from: "webhook" };
          autograderRow.config_revision = 7;
        }
        return {
          content: "grader: overlay\ngradedParts: []\nsubmissionFiles:\n  files: ['src/**']\n  testFiles: []\n"
        };
      }
    });
    const res = await setupSolutionRepo({
      adminSupabase: db.client,
      assignmentId: 7,
      scope: scope(),
      github: gh.github
    });
    assertEquals(res.state, "ready");
    assertEquals(res.repo_full_name, "neu-org/manual-grader");
    const applyCall = db.rpcCalls.find((c) => c.name === "apply_autograder_solution_config")!;
    assertEquals((applyCall.args as Record<string, unknown>).p_expected_config_revision, 6);
    // The webhook's config (revision 7) must be preserved instead of overwritten.
    assertEquals((autograderRow.config as { from?: string }).from, "webhook");
  }
);

Deno.test("solution: reconciles current GitHub head after a superseded commit when stored SHA is older", async () => {
  const autograderRow: Row = {
    id: 7,
    grader_repo: "neu-org/fa26-solution-hw1",
    config: { grader: "overlay", gradedParts: [], submissionFiles: { files: [], testFiles: [] } },
    latest_autograder_sha: "sha-A",
    config_revision: 2
  };
  const db = fakeSupabase({ assignment: assignmentRow(), autograder: autograderRow });
  const gh = fakeGithub(db.log, {
    createRepo: () => "sha-B",
    getDefaultBranchHeadSha: () => "sha-B",
    getFileFromRepo: () => ({
      content: [
        "grader: overlay",
        "gradedParts:",
        "  - name: P1",
        "    gradedUnits:",
        "      - name: T1",
        "        tests: ['T1']",
        "        testCount: 1",
        "        points: 45",
        "submissionFiles:",
        "  files: ['src/**']",
        "  testFiles: []"
      ].join("\n")
    })
  });
  const res = await setupSolutionRepo({ adminSupabase: db.client, assignmentId: 7, scope: scope(), github: gh.github });
  assertEquals(res.state, "ready");
  assertEquals(autograderRow.latest_autograder_sha, "sha-B");
  const applyCall = db.rpcCalls.find((c) => c.name === "apply_autograder_solution_config")!;
  assertEquals((applyCall.args as Record<string, unknown>).p_expected_config_revision, 2);
  assertEquals((applyCall.args as Record<string, unknown>).p_expected_latest_autograder_sha, "sha-A");
  assertEquals((applyCall.args as Record<string, unknown>).p_require_expected_sha, true);
  const pointsWrite = db.writes.find((w) => w.table === "assignments" && "autograder_points" in w.values);
  assertEquals(pointsWrite?.values.autograder_points, 45);
});

Deno.test(
  "handout & solution: stale claim_token rejects pointer commit with AssignmentRepoClaimLostError",
  async () => {
    for (const job of [setupHandoutRepo, setupSolutionRepo]) {
      const setupRow: Row = { state: "in_progress", generation: 2, claim_token: "tok-1" };
      const db = fakeSupabase({ assignment: assignmentRow(), setupRow });
      const gh = fakeGithub(db.log, {
        createRepo: () => {
          // Another execution reclaimed the row while createRepo was running.
          setupRow.claim_token = "tok-2";
          return "head-sha-1";
        }
      });
      await assertRejects(
        () =>
          job({
            adminSupabase: db.client,
            assignmentId: 7,
            scope: scope(),
            claimToken: "tok-1",
            expectedGeneration: 2,
            github: gh.github
          }),
        AssignmentRepoClaimLostError
      );
      assertEquals(db.writes, [], "stale execution must not commit template_repo/latest_template_sha or grader_repo");
    }
  }
);

Deno.test("claim: duplicate worker delivery for an already-ready row returns already_completed", async () => {
  const setupRow: Row = { state: "ready", generation: 1, claim_token: null };
  const db = fakeSupabase({ assignment: assignmentRow(), setupRow });
  const outcome = await claimAssignmentRepoSetup(db.client, {
    assignmentId: 7,
    kind: "handout",
    holder: "worker:123",
    claimToken: "tok-dup",
    expectedGeneration: 1,
    skipIfCompleted: true
  });
  assertEquals(outcome, "already_completed");
  assertEquals(setupRow.state, "ready", "finalized row must not revert to in_progress");

  // Explicit Retry sets the row back to queued, making it claimable again.
  setupRow.state = "queued";
  const retryOutcome = await claimAssignmentRepoSetup(db.client, {
    assignmentId: 7,
    kind: "handout",
    holder: "worker:124",
    claimToken: "tok-retry",
    expectedGeneration: 1,
    skipIfCompleted: true
  });
  assertEquals(retryOutcome, "claimed");
  assertEquals(setupRow.state, "in_progress");
});
