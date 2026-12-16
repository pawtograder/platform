/**
 * resolvePusherStanding for both hosts: a GitHub pusher is a `users.github_username`, a Forgejo
 * pusher a `git_accounts` login on the instance. The submission flow itself is exercised by
 * tests/e2e/push-no-autograder.test.tsx (GitHub) and forgejo-repo-webhook/webhook.test.ts (the
 * Forgejo handler around it).
 *
 * Run from supabase/functions:  deno test --no-check --allow-read --allow-env --allow-net _shared/PushDirectSubmission.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { fakeSupabase, repositoryRow } from "./RepoPushFakeClient.ts";

// PushDirectSubmission imports GitHubWrapper, which builds a GitHub App at import time and needs a non-empty key.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const {
  createPushDirectSubmission,
  EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
  EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
  resolvePusherStanding,
  withEmptySubmissionCleanupLease
} = await import("./PushDirectSubmission.ts");

const FORGEJO_URL = "https://git.example.edu";

function tables(): Record<string, Record<string, unknown>[]> {
  return {
    users: [{ user_id: "u-ta", github_username: "ta-jordan" }],
    git_accounts: [
      { user_id: "u-ta", provider: "forgejo", instance_url: FORGEJO_URL, login: "ta_jordan" },
      { user_id: "u-other", provider: "forgejo", instance_url: "https://git.other.edu", login: "ta-sam" }
    ],
    user_roles: [{ user_id: "u-ta", class_id: 10, disabled: false, role: "grader", private_profile_id: "ta-profile" }]
  };
}

const studentRepo = repositoryRow({ git_provider: "forgejo", profile_id: "student-profile" });

Deno.test("resolvePusherStanding: a Forgejo login on this instance resolves to its user, ignoring case", async () => {
  const { client } = fakeSupabase(tables());
  assertEquals(await resolvePusherStanding(client, studentRepo, "TA_Jordan", new Sentry.Scope(), FORGEJO_URL), {
    isForeignStaff: true,
    isOwnerStaff: false
  });
});

Deno.test("resolvePusherStanding: a Forgejo login matches literally, so `_` is not a wildcard", async () => {
  // The only staff account here is ta-jordan. Queried unescaped, ta_jordan would match it through
  // the `_` wildcard and read as foreign staff.
  const { client } = fakeSupabase({
    ...tables(),
    git_accounts: [{ user_id: "u-ta", provider: "forgejo", instance_url: FORGEJO_URL, login: "ta-jordan" }]
  });
  const scope = new Sentry.Scope();
  assertEquals(await resolvePusherStanding(client, studentRepo, "ta_jordan", scope, FORGEJO_URL), {
    isForeignStaff: false,
    isOwnerStaff: false
  });
  assertEquals(scope.getScopeData().tags.pusher_role, "unknown_forgejo_login");
});

Deno.test("resolvePusherStanding: a Forgejo login matches only on this instance", async () => {
  // ta-sam is active staff in this class, but their account is on another instance. Matched
  // across instances, the push would read as foreign staff.
  const fixture = tables();
  fixture.user_roles.push({
    user_id: "u-other",
    class_id: 10,
    disabled: false,
    role: "grader",
    private_profile_id: "other-profile"
  });
  const { client } = fakeSupabase(fixture);
  const scope = new Sentry.Scope();
  assertEquals(await resolvePusherStanding(client, studentRepo, "ta-sam", scope, FORGEJO_URL), {
    isForeignStaff: false,
    isOwnerStaff: false
  });
  assertEquals(scope.getScopeData().tags.pusher_role, "unknown_forgejo_login");
});

Deno.test("resolvePusherStanding: without an instance the pusher is a GitHub username, as before", async () => {
  const { client, queries } = fakeSupabase(tables());
  assertEquals(await resolvePusherStanding(client, studentRepo, "ta-jordan", new Sentry.Scope()), {
    isForeignStaff: true,
    isOwnerStaff: false
  });
  assertEquals(queries[0].table, "users");
});

Deno.test("resolvePusherStanding: staff pushing to their own repository are its owner", async () => {
  const { client } = fakeSupabase(tables());
  const own = repositoryRow({ git_provider: "forgejo", profile_id: "ta-profile" });
  assertEquals(await resolvePusherStanding(client, own, "ta_jordan", new Sentry.Scope(), FORGEJO_URL), {
    isForeignStaff: false,
    isOwnerStaff: true
  });
});

Deno.test(
  "createPushDirectSubmission: rejects redelivery without stripping files while recovery is in progress",
  async () => {
    const repo = repositoryRow({ git_provider: "github", profile_id: "student-profile" });
    let deletedSubmissionFiles = false;
    const baseClient = fakeSupabase({
      submissions: [
        {
          id: 42,
          repository_id: repo.id,
          repository: repo.repository,
          sha: "deadbeef1234567",
          run_number: 0,
          run_attempt: 0,
          submitted_via: "git",
          is_active: false,
          is_not_graded: false,
          ingestion_pending: false,
          created_at: "2026-09-30T00:00:00Z"
        }
      ],
      workflow_run_error: [
        {
          id: "err-1",
          submission_id: 42,
          data: { error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE }
        }
      ]
    }).client;
    const client = {
      rpc: (fn: string) => {
        if (fn === "calculate_final_due_date") {
          return Promise.resolve({ data: "2099-01-01T00:00:00Z", error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
      from: (table: string) => {
        if (table === "submission_files") {
          deletedSubmissionFiles = true;
          throw new Error("must not touch submission_files during recovery");
        }
        // deno-lint-ignore no-explicit-any
        const q = (baseClient as any).from(table);
        // PushDirectSubmission uses `.neq("submitted_via", "pr")` on the idempotency lookup.
        return Object.assign(q, { neq: () => q });
      }
    };
    const scope = new Sentry.Scope();
    await assertRejects(
      () =>
        createPushDirectSubmission(
          // deno-lint-ignore no-explicit-any
          client as any,
          {
            provider: "github",
            repoName: repo.repository,
            sha: "deadbeef1234567",
            headCommitMessage: "work",
            pushedAt: new Date("2026-09-30T00:00:00Z"),
            getHeadSha: () => Promise.resolve("deadbeef1234567")
          },
          repo,
          {
            allowNotGradedSubmissions: false,
            permitEmptySubmissions: false,
            lateTokenPolicy: { maxLateTokens: 0, requireTokensBeforeDueDate: true, classLateTokensPerStudent: 0 },
            scope
          }
        ),
      Error,
      "is currently being recovered"
    );
    assertEquals(deletedSubmissionFiles, false);
    assertEquals(scope.getScopeData().tags.push_direct_submission_skipped, "recovery_in_progress");
  }
);

Deno.test(
  "withEmptySubmissionCleanupLease: serializes cleanup against recovery claim and skips after recovery completes",
  async () => {
    function makeLeaseClient(rows: { id: string; submission_id: number; data: Record<string, unknown> }[]) {
      const state = rows.map((r) => ({ ...r, data: { ...r.data } }));
      const client = {
        from(table: string) {
          if (table === "submission_files") {
            const q = {
              select: () => q,
              eq: () => q,
              limit: () => Promise.resolve({ data: [{ id: 1 }], error: null })
            };
            return q;
          }
          if (table !== "workflow_run_error") throw new Error(`unexpected table ${table}`);
          let mode: "select" | "update" = "select";
          let patch: Record<string, unknown> = {};
          const eqFilters: [string, unknown][] = [];
          const isFilters: [string, unknown][] = [];
          const matchRow = (r: { id: string; submission_id: number; data: Record<string, unknown> }) => {
            for (const [col, val] of eqFilters) {
              if (col.startsWith("data->>")) {
                if (r.data[col.slice("data->>".length)] !== val) return false;
              } else if ((r as Record<string, unknown>)[col] !== val) return false;
            }
            for (const [col, val] of isFilters) {
              if (col.startsWith("data->>")) {
                const k = col.slice("data->>".length);
                if (val === null && r.data[k] !== undefined && r.data[k] !== null) return false;
              }
            }
            return true;
          };
          const q = {
            select() {
              if (mode === "update") {
                const matched = state.filter(matchRow);
                for (const r of matched) Object.assign(r, patch);
                return Promise.resolve({ data: matched.map((r) => ({ id: r.id })), error: null });
              }
              return q;
            },
            update(p: Record<string, unknown>) {
              mode = "update";
              patch = p;
              return q;
            },
            eq(col: string, val: unknown) {
              eqFilters.push([col, val]);
              return q;
            },
            is(col: string, val: unknown) {
              isFilters.push([col, val]);
              return q;
            },
            then(resolve: (v: { data: unknown[]; error: null }) => void) {
              if (mode === "update") {
                const matched = state.filter(matchRow);
                for (const r of matched) Object.assign(r, patch);
                return Promise.resolve({ data: matched, error: null }).then(resolve);
              }
              return Promise.resolve({ data: state.filter(matchRow), error: null }).then(resolve);
            }
          };
          return q;
        }
      };
      // deno-lint-ignore no-explicit-any
      return { client: client as any, state };
    }

    // 1. Recovery already claimed the row -> throws retryable error without running cleanup.
    let ran = false;
    const recovering = makeLeaseClient([
      { id: "err-1", submission_id: 99, data: { error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE } }
    ]);
    await assertRejects(
      () =>
        withEmptySubmissionCleanupLease(recovering.client, 99, async () => {
          ran = true;
        }),
      Error,
      "currently being recovered"
    );
    assertEquals(ran, false);

    // 2. Recovery already finished -> skips cleanup cleanly without touching files.
    const pending = makeLeaseClient([
      { id: "err-1", submission_id: 99, data: { error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE } }
    ]);
    const resPending = await withEmptySubmissionCleanupLease(pending.client, 99, async () => {
      ran = true;
    });
    assertEquals(resPending.ran, false);
    assertEquals(ran, false);

    // 3. Unclaimed empty_submission -> acquires lease during fn and releases afterward.
    const normal = makeLeaseClient([{ id: "err-1", submission_id: 99, data: { error_type: "empty_submission" } }]);
    let leaseDuringFn: unknown = null;
    const resNormal = await withEmptySubmissionCleanupLease(normal.client, 99, async () => {
      leaseDuringFn = normal.state[0].data.cleanup_lease_id;
      return "cleaned";
    });
    assertEquals(resNormal, { ran: true, value: "cleaned" });
    assertEquals(typeof leaseDuringFn, "string");
    assertEquals(normal.state[0].data.cleanup_lease_id, undefined);
  }
);

Deno.test(
  "withEmptySubmissionCleanupLease: retries transient release errors, surfaces persistent failure without masking callback errors, and ignores ownership change",
  async () => {
    function makeReleaseClient(opts: {
      rows: { id: string; submission_id: number; data: Record<string, unknown> }[];
      failReleaseAttempts?: number;
    }) {
      const state = opts.rows.map((r) => ({ ...r, data: { ...r.data } }));
      let updateCalls = 0;
      let releaseAttempts = 0;
      const client = {
        from(table: string) {
          if (table === "submission_files") {
            const q = {
              select: () => q,
              eq: () => q,
              limit: () => Promise.resolve({ data: [{ id: 1 }], error: null })
            };
            return q;
          }
          if (table !== "workflow_run_error") throw new Error(`unexpected table ${table}`);
          let mode: "select" | "update" = "select";
          let patch: Record<string, unknown> = {};
          const eqFilters: [string, unknown][] = [];
          const isFilters: [string, unknown][] = [];
          const matchRow = (r: { id: string; submission_id: number; data: Record<string, unknown> }) => {
            for (const [col, val] of eqFilters) {
              if (col.startsWith("data->>")) {
                if (r.data[col.slice("data->>".length)] !== val) return false;
              } else if ((r as Record<string, unknown>)[col] !== val) return false;
            }
            for (const [col, val] of isFilters) {
              if (col.startsWith("data->>")) {
                const k = col.slice("data->>".length);
                if (val === null && r.data[k] !== undefined && r.data[k] !== null) return false;
              }
            }
            return true;
          };
          const q = {
            select() {
              if (mode === "update") {
                updateCalls++;
                const isRelease = updateCalls > 1;
                if (isRelease) {
                  releaseAttempts++;
                  if (opts.failReleaseAttempts && releaseAttempts <= opts.failReleaseAttempts) {
                    return Promise.resolve({ data: null, error: { message: "transient db blip" } });
                  }
                }
                const matched = state.filter(matchRow);
                for (const r of matched) Object.assign(r, patch);
                return Promise.resolve({ data: matched.map((r) => ({ id: r.id })), error: null });
              }
              return q;
            },
            update(p: Record<string, unknown>) {
              mode = "update";
              patch = p;
              return q;
            },
            eq(col: string, val: unknown) {
              eqFilters.push([col, val]);
              return q;
            },
            is(col: string, val: unknown) {
              isFilters.push([col, val]);
              return q;
            },
            then(resolve: (v: { data: unknown[]; error: null }) => void) {
              return Promise.resolve({ data: state.filter(matchRow), error: null }).then(resolve);
            }
          };
          return q;
        }
      };
      // deno-lint-ignore no-explicit-any
      return { client: client as any, state, getReleaseAttempts: () => releaseAttempts };
    }

    // 1. Transient release failure succeeds on retry while lease ID still matches.
    const transient = makeReleaseClient({
      rows: [{ id: "err-1", submission_id: 99, data: { error_type: "empty_submission" } }],
      failReleaseAttempts: 2
    });
    const resTransient = await withEmptySubmissionCleanupLease(transient.client, 99, () => Promise.resolve("ok"));
    assertEquals(resTransient, { ran: true, value: "ok" });
    assertEquals(transient.getReleaseAttempts(), 3);
    assertEquals(transient.state[0].data.cleanup_lease_id, undefined);

    // 2. Persistent release failure surfaces error instead of silently returning { ran: true }.
    const persistent = makeReleaseClient({
      rows: [{ id: "err-1", submission_id: 99, data: { error_type: "empty_submission" } }],
      failReleaseAttempts: 10
    });
    await assertRejects(
      () => withEmptySubmissionCleanupLease(persistent.client, 99, () => Promise.resolve("ok")),
      Error,
      "transient db blip"
    );
    assertEquals(persistent.getReleaseAttempts(), 3);

    // 3. Persistent release failure never masks an error thrown by the callback.
    const maskedCheck = makeReleaseClient({
      rows: [{ id: "err-1", submission_id: 99, data: { error_type: "empty_submission" } }],
      failReleaseAttempts: 10
    });
    await assertRejects(
      () =>
        withEmptySubmissionCleanupLease(maskedCheck.client, 99, () => {
          return Promise.reject(new Error("callback boom"));
        }),
      Error,
      "callback boom"
    );
    assertEquals(maskedCheck.getReleaseAttempts(), 3);

    // 4. Zero-row release after ownership changed is a no-op and never clears the new owner's lease.
    const stolen = makeReleaseClient({
      rows: [{ id: "err-1", submission_id: 99, data: { error_type: "empty_submission" } }]
    });
    const resStolen = await withEmptySubmissionCleanupLease(stolen.client, 99, () => {
      // Simulate another holder replacing the lease before this callback finishes.
      stolen.state[0].data = {
        error_type: "empty_submission",
        cleanup_lease_id: "new-owner-lease",
        cleanup_leased_at: new Date().toISOString()
      };
      return Promise.resolve("done");
    });
    assertEquals(resStolen, { ran: true, value: "done" });
    assertEquals(stolen.state[0].data.cleanup_lease_id, "new-owner-lease");
  }
);
