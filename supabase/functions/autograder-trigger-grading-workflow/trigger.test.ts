import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { ForgejoConfig } from "../_shared/ForgejoWrapper.ts";
import { markPreDispatchError } from "../_shared/GradingTag.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import { repositoryRow } from "../_shared/RepoPushFakeClient.ts";

// trigger.ts imports GitHubWrapper, which initializes an Octokit App from env at import time.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { extractHttpStatus, GRADE_WORKFLOW_PATH, triggerGradingWorkflowForRepository } = await import("./trigger.ts");

const FORGEJO_CONFIG: ForgejoConfig = {
  url: "https://git.example.edu",
  authorization: "Basic eA==",
  authSourceId: 3
};

const FULL_SHA = "d9eb975102fb245857b4b4f7165062854958d9bf";

function fakeAdminSupabase(
  existingCheckRun: Record<string, unknown> | null = null,
  rpcHandler?: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message: string } | null }>
) {
  let row: Record<string, unknown> | null = existingCheckRun ? { ...existingCheckRun } : null;
  const inserts: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const rpcs: Array<{ fn: string; args: Record<string, unknown> }> = [];

  const client = {
    rpc(fn: string, args: Record<string, unknown>) {
      rpcs.push({ fn, args });
      if (rpcHandler) return rpcHandler(fn, args);
      return Promise.resolve({ data: null, error: null });
    },
    from(table: string) {
      if (table !== "repository_check_runs") {
        throw new Error(`Unexpected table ${table}`);
      }
      return {
        select() {
          const chain = {
            eq: () => chain,
            maybeSingle: () => Promise.resolve({ data: row, error: null }),
            single: () => Promise.resolve({ data: row, error: null })
          };
          return chain;
        },
        insert(values: Record<string, unknown>) {
          inserts.push(values);
          row = { id: 42, ...values };
          return {
            select: () => ({
              single: () => Promise.resolve({ data: row, error: null })
            })
          };
        },
        update(values: Record<string, unknown>) {
          updates.push(values);
          row = { ...(row ?? { id: 42 }), ...values };
          const chain = {
            eq: () => chain,
            select: () => ({
              single: () => Promise.resolve({ data: row, error: null })
            }),
            then: (resolve: (value: { data: Record<string, unknown> | null; error: null }) => void) =>
              resolve({ data: row, error: null })
          };
          return chain;
        }
      };
    }
  } as unknown as Parameters<typeof triggerGradingWorkflowForRepository>[0]["adminSupabase"];

  return { client, inserts, updates, rpcs, getRow: () => row };
}

Deno.test("extractHttpStatus reads numeric status properties and ForgejoWrapper error strings", () => {
  assertEquals(extractHttpStatus({ status: 422 }), 422);
  assertEquals(extractHttpStatus(new Error("Forgejo workflow dispatch failed: 404 unrecognized response")), 404);
  assertEquals(extractHttpStatus(new Error("Forgejo commit lookup failed: 404 repository does not exist")), 404);
  assertEquals(extractHttpStatus(new Error("plain error")), null);
});

Deno.test("Forgejo repo missing grade.yml returns UserVisibleError with HTTP 422 (not 500)", async () => {
  const { client, inserts, updates } = fakeAdminSupabase();
  let dispatched = false;
  const err = await assertRejects(
    () =>
      triggerGradingWorkflowForRepository({
        adminSupabase: client,
        repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
        repository: "cs101/hw1-alex",
        sha: FULL_SHA.slice(0, 7),
        triggeredBy: "staff-profile-1",
        scope: new Sentry.Scope(),
        deps: {
          getForgejoConfig: () => FORGEJO_CONFIG,
          getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Fix bug" } }),
          readForgejoFile: () => Promise.resolve(null),
          startForgejoGrading: () => {
            dispatched = true;
            return Promise.resolve();
          }
        }
      }),
    UserVisibleError
  );
  assertEquals(err.status, 422);
  assertEquals(err.details.includes(GRADE_WORKFLOW_PATH), true);
  assertEquals(err.details.includes(FULL_SHA.slice(0, 7)), true);
  assertEquals(dispatched, false);
  assertEquals(inserts, []);
  assertEquals(updates, []);
});

Deno.test("GitHub repo missing grade.yml returns UserVisibleError with HTTP 422 (not 500)", async () => {
  const { client, inserts } = fakeAdminSupabase();
  const err = await assertRejects(
    () =>
      triggerGradingWorkflowForRepository({
        adminSupabase: client,
        repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "github" }),
        repository: "cs101/hw1-alex",
        sha: FULL_SHA,
        triggeredBy: "staff-profile-1",
        scope: new Sentry.Scope(),
        deps: {
          getGitHubCommit: () =>
            Promise.resolve({
              sha: FULL_SHA,
              commit: { message: "Fix bug", author: { name: "Alex", date: "2026-12-01T00:00:00Z" } }
            }) as never,
          repoHasGitHubFileAtRef: () => Promise.resolve(false)
        }
      }),
    UserVisibleError
  );
  assertEquals(err.status, 422);
  assertEquals(inserts, []);
});

Deno.test("Forgejo 404 on commit lookup returns UserVisibleError 404", async () => {
  const { client } = fakeAdminSupabase();
  const err = await assertRejects(
    () =>
      triggerGradingWorkflowForRepository({
        adminSupabase: client,
        repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
        repository: "cs101/hw1-alex",
        sha: FULL_SHA,
        triggeredBy: "staff-profile-1",
        deps: {
          getForgejoConfig: () => FORGEJO_CONFIG,
          getForgejoCommit: () => Promise.reject(new Error("Forgejo commit lookup failed: 404 unrecognized response"))
        }
      }),
    UserVisibleError
  );
  assertEquals(err.status, 404);
});

Deno.test("Forgejo 404/422 on workflow dispatch returns UserVisibleError 422 instead of 500", async () => {
  const { client } = fakeAdminSupabase();
  const err = await assertRejects(
    () =>
      triggerGradingWorkflowForRepository({
        adminSupabase: client,
        repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
        repository: "cs101/hw1-alex",
        sha: FULL_SHA,
        triggeredBy: "staff-profile-1",
        deps: {
          getForgejoConfig: () => FORGEJO_CONFIG,
          getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Fix bug" } }),
          readForgejoFile: () => Promise.resolve("name: Grade\non: push\n"),
          startForgejoGrading: () =>
            Promise.reject(new Error("Forgejo workflow dispatch failed: 404 unrecognized response"))
        }
      }),
    UserVisibleError
  );
  assertEquals(err.status, 422);
  assertEquals(err.details.includes("workflow_dispatch"), true);
});

Deno.test(
  "Forgejo repo with grade.yml creates check run, dispatches workflow, and stamps workflow_triggered_at",
  async () => {
    const { client, inserts, updates } = fakeAdminSupabase();
    const dispatched: string[] = [];
    const res = await triggerGradingWorkflowForRepository({
      adminSupabase: client,
      repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
      repository: "cs101/hw1-alex",
      sha: FULL_SHA.slice(0, 7),
      triggeredBy: "staff-profile-1",
      scope: new Sentry.Scope(),
      deps: {
        getForgejoConfig: () => FORGEJO_CONFIG,
        getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Ready" } }),
        readForgejoFile: () => Promise.resolve("name: Grade\non:\n  workflow_dispatch:\n"),
        startForgejoGrading: (_cfg, repo, sha) => {
          dispatched.push(`${repo}@${sha}`);
          return Promise.resolve();
        }
      }
    });
    assertEquals(res, { message: "Workflow triggered", repository_check_run_id: 42 });
    assertEquals(dispatched, [`cs101/hw1-alex@${FULL_SHA}`]);
    assertEquals(inserts.length, 1);
    assertEquals(updates.length, 1);
    assertEquals(typeof (updates[0].status as Record<string, unknown>).workflow_triggered_at, "string");
    // An ordinary manual trigger carries the staff exemption to its run.
    assertEquals(inserts[0].triggered_by, "staff-profile-1");
    assertEquals(updates[0].triggered_by, "staff-profile-1");
  }
);

Deno.test("stageOnly reserves preview candidate and dispatches on preview tagRef", async () => {
  const { client, rpcs, inserts, updates } = fakeAdminSupabase(null, (fn) => {
    if (fn === "regrade_reserve_preview_run") {
      return Promise.resolve({ data: { candidate_id: 99, generation: 3 }, error: null });
    }
    return Promise.resolve({ data: null, error: null });
  });
  const dispatched: Array<{ repo: string; sha: string; tagRef: unknown }> = [];
  const res = await triggerGradingWorkflowForRepository({
    adminSupabase: client,
    repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
    repository: "cs101/hw1-alex",
    sha: FULL_SHA,
    triggeredBy: "staff-profile-1",
    stageOnly: true,
    scope: new Sentry.Scope(),
    deps: {
      getForgejoConfig: () => FORGEJO_CONFIG,
      getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Late commit" } }),
      readForgejoFile: () => Promise.resolve("name: Grade\non:\n  workflow_dispatch:\n"),
      startForgejoGrading: (_cfg, repo, sha, tagRef) => {
        dispatched.push({ repo, sha, tagRef });
        return Promise.resolve();
      }
    }
  });
  assertEquals(res, { message: "Workflow triggered", repository_check_run_id: 42 });
  assertEquals(rpcs, [{ fn: "regrade_reserve_preview_run", args: { p_repository_id: 7, p_sha: FULL_SHA } }]);
  assertEquals(dispatched, [{ repo: "cs101/hw1-alex", sha: FULL_SHA, tagRef: { kind: "preview", generation: 3 } }]);
  // A preview never writes the commit-wide staff marker: its run is exempted by
  // its reservation (regrade_claim_preview_run), not by triggered_by.
  assertEquals(inserts[0].triggered_by, null);
  assertEquals(
    updates.some((u) => "triggered_by" in u),
    false
  );
});

Deno.test("stageOnly on an existing check run leaves its triggered_by untouched", async () => {
  const { client, updates } = fakeAdminSupabase(
    { id: 42, repository_id: 7, sha: FULL_SHA, triggered_by: null, status: { created_by: "github push by alex" } },
    (fn) =>
      Promise.resolve(
        fn === "regrade_reserve_preview_run"
          ? { data: { candidate_id: 99, generation: 5 }, error: null }
          : { data: null, error: null }
      )
  );
  await triggerGradingWorkflowForRepository({
    adminSupabase: client,
    repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
    repository: "cs101/hw1-alex",
    sha: FULL_SHA,
    triggeredBy: "staff-profile-1",
    stageOnly: true,
    scope: new Sentry.Scope(),
    deps: {
      getForgejoConfig: () => FORGEJO_CONFIG,
      getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Late commit" } }),
      readForgejoFile: () => Promise.resolve("name: Grade\non:\n  workflow_dispatch:\n"),
      startForgejoGrading: () => Promise.resolve()
    }
  });
  assertEquals(updates.length, 2);
  assertEquals(
    updates.some((u) => "triggered_by" in u),
    false
  );
});

Deno.test(
  "stageOnly releases preview reservation and returns HTTP 422 on definite 404/422 dispatch rejection",
  async () => {
    const { client, rpcs } = fakeAdminSupabase(null, (fn) => {
      if (fn === "regrade_reserve_preview_run") {
        return Promise.resolve({ data: { candidate_id: 99, generation: 4 }, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    });
    const err = await assertRejects(
      () =>
        triggerGradingWorkflowForRepository({
          adminSupabase: client,
          repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
          repository: "cs101/hw1-alex",
          sha: FULL_SHA,
          triggeredBy: "staff-profile-1",
          stageOnly: true,
          scope: new Sentry.Scope(),
          deps: {
            getForgejoConfig: () => FORGEJO_CONFIG,
            getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Late commit" } }),
            readForgejoFile: () => Promise.resolve("name: Grade\non: push\n"),
            startForgejoGrading: () =>
              Promise.reject(
                Object.assign(new Error("Forgejo workflow dispatch failed: 422 no workflow_dispatch"), { status: 422 })
              )
          }
        }),
      UserVisibleError
    );
    assertEquals(err.status, 422);
    assertEquals(rpcs, [
      { fn: "regrade_reserve_preview_run", args: { p_repository_id: 7, p_sha: FULL_SHA } },
      { fn: "regrade_release_preview_run", args: { p_candidate_id: 99, p_generation: 4 } }
    ]);
  }
);

Deno.test("stageOnly keeps preview reservation on ambiguous 5xx dispatch failure", async () => {
  const { client, rpcs } = fakeAdminSupabase(null, (fn) => {
    if (fn === "regrade_reserve_preview_run") {
      return Promise.resolve({ data: { candidate_id: 99, generation: 5 }, error: null });
    }
    return Promise.resolve({ data: null, error: null });
  });
  await assertRejects(
    () =>
      triggerGradingWorkflowForRepository({
        adminSupabase: client,
        repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
        repository: "cs101/hw1-alex",
        sha: FULL_SHA,
        triggeredBy: "staff-profile-1",
        stageOnly: true,
        scope: new Sentry.Scope(),
        deps: {
          getForgejoConfig: () => FORGEJO_CONFIG,
          getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Late commit" } }),
          readForgejoFile: () => Promise.resolve("name: Grade\non:\n  workflow_dispatch:\n"),
          startForgejoGrading: () =>
            Promise.reject(
              Object.assign(new Error("Forgejo workflow dispatch failed: 502 bad gateway"), { status: 502 })
            )
        }
      }),
    Error
  );
  assertEquals(rpcs, [{ fn: "regrade_reserve_preview_run", args: { p_repository_id: 7, p_sha: FULL_SHA } }]);
});

Deno.test("a 404 or 422 while creating the grading tag returns UserVisibleError 422, not the raw error", async () => {
  for (const [stageOnly, status] of [
    [false, 404],
    [false, 422],
    [true, 404],
    [true, 422]
  ] as const) {
    const { client, rpcs } = fakeAdminSupabase(null, (fn) =>
      Promise.resolve(
        fn === "regrade_reserve_preview_run"
          ? { data: { candidate_id: 99, generation: 6 }, error: null }
          : { data: null, error: null }
      )
    );
    const err = await assertRejects(
      () =>
        triggerGradingWorkflowForRepository({
          adminSupabase: client,
          repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
          repository: "cs101/hw1-alex",
          sha: FULL_SHA,
          triggeredBy: "staff-profile-1",
          stageOnly,
          scope: new Sentry.Scope(),
          deps: {
            getForgejoConfig: () => FORGEJO_CONFIG,
            getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Late commit" } }),
            readForgejoFile: () => Promise.resolve("name: Grade\non:\n  workflow_dispatch:\n"),
            startForgejoGrading: () =>
              Promise.reject(
                markPreDispatchError(Object.assign(new Error("Validation Failed: tag object"), { status }))
              )
          }
        }),
      UserVisibleError
    );
    assertEquals(err.status, 422);
    assertEquals(err.details.includes("grading tag"), true);
    assertEquals(err.details.includes(`HTTP ${status}`), true);
    if (stageOnly) {
      assertEquals(rpcs[1], { fn: "regrade_release_preview_run", args: { p_candidate_id: 99, p_generation: 6 } });
    }
  }
});

Deno.test("stageOnly sends the page's review to the reservation, and refuses when it was replaced", async () => {
  const { client, rpcs } = fakeAdminSupabase(null, (fn) =>
    Promise.resolve(
      fn === "regrade_reserve_preview_run"
        ? {
            data: null,
            error: { message: "This regrade review was replaced or closed; open the current review to grade previews" }
          }
        : { data: null, error: null }
    )
  );
  let dispatched = false;
  const err = await assertRejects(
    () =>
      triggerGradingWorkflowForRepository({
        adminSupabase: client,
        repoData: repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo" }),
        repository: "cs101/hw1-alex",
        sha: FULL_SHA,
        triggeredBy: "staff-profile-1",
        stageOnly: true,
        regradeBatchId: 31,
        scope: new Sentry.Scope(),
        deps: {
          getForgejoConfig: () => FORGEJO_CONFIG,
          getForgejoCommit: () => Promise.resolve({ sha: FULL_SHA, commit: { message: "Late commit" } }),
          readForgejoFile: () => Promise.resolve("name: Grade\non:\n  workflow_dispatch:\n"),
          startForgejoGrading: () => {
            dispatched = true;
            return Promise.resolve();
          }
        }
      }),
    UserVisibleError
  );
  assertEquals(err.details.includes("replaced or closed"), true);
  assertEquals(rpcs, [
    { fn: "regrade_reserve_preview_run", args: { p_repository_id: 7, p_sha: FULL_SHA, p_batch_id: 31 } }
  ]);
  assertEquals(dispatched, false);
});
