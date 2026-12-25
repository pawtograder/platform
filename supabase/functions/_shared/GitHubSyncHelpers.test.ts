/**
 * Unit tests for the compare-and-swap branch reset.
 *
 * This is the one destructive write in the handout sync: it discards whatever is on the sync
 * branch. `assertSyncBranchSafeToReset` decides whether that is allowed, and everything
 * between that decision and the write is a window where a student's push can be accepted and
 * then thrown away. `resetRefWithExpectedHead` closes the window by handing GitHub the head it
 * was authorized against, as `beforeOid`, so the server does the comparing.
 *
 * What the tests pin is mostly what it does NOT do. It returns false rather than throwing for
 * every failure, because the caller's fallback is the REST path, which re-reads the branch and
 * refuses the write if it moved. A rejected `beforeOid` therefore reaches the same refusal by
 * another route, and an unavailable mutation reaches exactly the behavior this sync had before
 * the mutation was added. That is the property that made it safe to put an untested GraphQL
 * call on this path at all, so it is the property worth a test.
 *
 * It takes an Octokit as a parameter, so a fake with a `graphql` method drives it.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-all _shared/GitHubSyncHelpers.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";

// GitHubWrapper, which this module imports, builds a GitHub App at import time and needs a
// non-empty private key. Nothing under test authenticates. Set it before the dynamic import;
// a static import would hoist above this line.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { updateRefWithExpectedHead, GIT_NULL_OID, applySyncPrMergeUpdate } = await import("./GitHubSyncHelpers.ts");

const EXPECTED = "a".repeat(40);
const TARGET = "b".repeat(40);

type GraphqlCall = { query: string; variables: Record<string, unknown> };

/**
 * An Octokit whose `graphql` answers the repository-id query and then runs `onMutation`.
 * Every call is recorded, because the number of them is part of what is under test.
 */
function fakeOctokit(onMutation: (call: GraphqlCall) => unknown) {
  const calls: GraphqlCall[] = [];
  const octokit = {
    graphql: (query: string, variables: Record<string, unknown>) => {
      calls.push({ query, variables });
      if (query.includes("repository(owner:")) {
        return Promise.resolve({ repository: { id: "R_node_id" } });
      }
      return Promise.resolve(onMutation({ query, variables }));
    }
  };
  // The helper only ever calls `graphql`; the parameter type is the full Octokit.
  return { octokit: octokit as unknown as Parameters<typeof updateRefWithExpectedHead>[0], calls };
}

Deno.test("a successful swap reports done, and tells GitHub the head it was authorized against", async () => {
  const { octokit, calls } = fakeOctokit(() => ({ updateRefs: { clientMutationId: null } }));
  assertEquals(await updateRefWithExpectedHead(octokit, "org/repo-swap-ok", "sync-to-abc1234", EXPECTED, TARGET), true);

  const mutation = calls.find((c) => c.query.includes("updateRefs"));
  const input = mutation?.variables.input as {
    repositoryId: string;
    refUpdates: { name: string; afterOid: string; beforeOid: string; force: boolean }[];
  };
  assertEquals(input.repositoryId, "R_node_id");
  assertEquals(input.refUpdates.length, 1);
  // Fully qualified: GraphQL takes the ref name, not the branch name REST wants.
  assertEquals(input.refUpdates[0].name, "refs/heads/sync-to-abc1234");
  // beforeOid is the whole point. afterOid without it is the racy REST write in a new coat.
  assertEquals(input.refUpdates[0].beforeOid, EXPECTED);
  assertEquals(input.refUpdates[0].afterOid, TARGET);
  assertEquals(input.refUpdates[0].force, true);
});

// The rejection case. GitHub refusing the swap means the branch moved after it was
// authorized, which is precisely the push this exists to protect. Reporting false sends the
// caller to the REST path, which re-reads the ref and raises SyncBranchMovedError: the student
// keeps their commit and the instructor is told why the sync stopped.
Deno.test("a rejected beforeOid reports not-done rather than throwing", async () => {
  const { octokit } = fakeOctokit(() => {
    throw new Error("Reference cannot be updated: expected object does not match");
  });
  assertEquals(
    await updateRefWithExpectedHead(octokit, "org/repo-swap-rejected", "sync-to-abc1234", EXPECTED, TARGET),
    false
  );
});

// A deployment where the mutation is not available -- GitHub Enterprise Server, the feature
// flag withdrawn, the schema changed under us -- has to degrade to the behavior that shipped
// before it, not park every repository whose sync branch already exists.
Deno.test("an unavailable mutation reports not-done, so the caller falls back", async () => {
  const { octokit } = fakeOctokit(() => {
    throw new Error("Field 'updateRefs' doesn't exist on type 'Mutation'");
  });
  assertEquals(
    await updateRefWithExpectedHead(octokit, "org/repo-swap-unsupported", "sync-to-abc1234", EXPECTED, TARGET),
    false
  );
});

// A repository the id query cannot answer for is not a repository we can mutate by node id.
// Nothing is attempted, and the caller falls back.
Deno.test("no repository id means no mutation is attempted at all", async () => {
  const calls: GraphqlCall[] = [];
  const octokit = {
    graphql: (query: string, variables: Record<string, unknown>) => {
      calls.push({ query, variables });
      return Promise.resolve({ repository: null });
    }
  } as unknown as Parameters<typeof updateRefWithExpectedHead>[0];
  assertEquals(
    await updateRefWithExpectedHead(octokit, "org/repo-swap-no-id", "sync-to-abc1234", EXPECTED, TARGET),
    false
  );
  assertEquals(calls.filter((c) => c.query.includes("updateRefs")).length, 0);
});

// A delete is an update to the null oid, and it is the same guarded operation: the empty-sync
// cleanup used to DELETE the ref unconditionally, which took a student's push with it if one
// landed after the branch was made.
Deno.test("deleting a branch is the same swap, against the null oid", async () => {
  const { octokit, calls } = fakeOctokit(() => ({ updateRefs: { clientMutationId: null } }));
  assertEquals(
    await updateRefWithExpectedHead(octokit, "org/repo-swap-delete", "sync-to-abc1234", EXPECTED, GIT_NULL_OID),
    true
  );
  const input = calls.find((c) => c.query.includes("updateRefs"))?.variables.input as {
    refUpdates: { afterOid: string; beforeOid: string }[];
  };
  assertEquals(input.refUpdates[0].afterOid, "0".repeat(40));
  assertEquals(input.refUpdates[0].beforeOid, EXPECTED);
});

// Node ids are stable for the life of a repository, and a sync that reset two branches would
// otherwise pay for the same lookup twice.
Deno.test("the repository id is looked up once and reused", async () => {
  const { octokit, calls } = fakeOctokit(() => ({ updateRefs: { clientMutationId: null } }));
  const repo = "org/repo-swap-cached";
  assertEquals(await updateRefWithExpectedHead(octokit, repo, "sync-to-abc1234", EXPECTED, TARGET), true);
  assertEquals(await updateRefWithExpectedHead(octokit, repo, "sync-to-def5678", EXPECTED, TARGET), true);
  assertEquals(calls.filter((c) => c.query.includes("repository(owner:")).length, 1);
  assertEquals(calls.filter((c) => c.query.includes("updateRefs")).length, 2);
});

type FakeRepoRow = {
  id: number;
  git_provider: string;
  is_github_ready: boolean | null;
  archive_generation: number;
  synced_repo_sha: string | null;
  synced_handout_sha: string | null;
  desired_handout_sha: string | null;
  sync_data: Record<string, unknown> | null;
  sync_blocked_at: string | null;
  sync_block_reason?: string | null;
};

function matchesPredicates(
  row: FakeRepoRow | null,
  predicates: Array<{ op: "eq" | "is"; col: string; val: unknown }>
): boolean {
  if (!row) return false;
  for (const { op, col, val } of predicates) {
    let actual: unknown;
    if (col.startsWith("sync_data->>")) {
      const key = col.slice("sync_data->>".length);
      const raw = row.sync_data ? row.sync_data[key] : undefined;
      actual = raw === undefined || raw === null ? null : String(raw);
    } else {
      actual = (row as Record<string, unknown>)[col];
    }
    if (op === "is") {
      if (val === null ? actual !== null && actual !== undefined : actual !== val) return false;
    } else {
      if (actual !== val) return false;
    }
  }
  return true;
}

function makeFakeSupabaseForMerge(
  initialRow: FakeRepoRow,
  onBeforeUpdate?: (attempt: number, row: FakeRepoRow) => FakeRepoRow | null
) {
  let currentRow: FakeRepoRow | null = structuredClone(initialRow);
  let updateAttempts = 0;
  let appliedUpdates = 0;

  const client = {
    from: (table: string) => {
      if (table !== "repositories") throw new Error(`Unexpected table ${table}`);
      return {
        update: (payload: Record<string, unknown>) => {
          const predicates: Array<{ op: "eq" | "is"; col: string; val: unknown }> = [];
          const chain = {
            eq: (col: string, val: unknown) => {
              predicates.push({ op: "eq", col, val });
              return chain;
            },
            is: (col: string, val: unknown) => {
              predicates.push({ op: "is", col, val });
              return chain;
            },
            select: async (_cols: string) => {
              updateAttempts++;
              if (onBeforeUpdate && currentRow) {
                currentRow = onBeforeUpdate(updateAttempts, currentRow);
              }
              if (matchesPredicates(currentRow, predicates) && currentRow) {
                appliedUpdates++;
                currentRow = { ...currentRow, ...payload } as FakeRepoRow;
                return { data: [{ id: currentRow.id }], error: null };
              }
              return { data: [], error: null };
            }
          };
          return chain;
        },
        select: (_cols: string) => {
          const predicates: Array<{ op: "eq" | "is"; col: string; val: unknown }> = [];
          const chain = {
            eq: (col: string, val: unknown) => {
              predicates.push({ op: "eq", col, val });
              return chain;
            },
            maybeSingle: async () => {
              if (matchesPredicates(currentRow, predicates) && currentRow) {
                return { data: structuredClone(currentRow), error: null };
              }
              return { data: null, error: null };
            }
          };
          return chain;
        }
      };
    }
  };

  return {
    adminSupabase: client as unknown as Parameters<typeof applySyncPrMergeUpdate>[0]["adminSupabase"],
    getRow: () => currentRow,
    getUpdateAttempts: () => updateAttempts,
    getAppliedUpdates: () => appliedUpdates
  };
}

Deno.test(
  "applySyncPrMergeUpdate advances delivered baseline while preserving a newer open sync PR's metadata",
  async () => {
    const row: FakeRepoRow = {
      id: 42,
      git_provider: "github",
      is_github_ready: true,
      archive_generation: 0,
      synced_repo_sha: "1".repeat(40),
      synced_handout_sha: "a".repeat(40),
      desired_handout_sha: "c".repeat(40),
      sync_blocked_at: null,
      sync_data: {
        pr_number: 11,
        pr_url: "https://github.com/org/repo/pull/11",
        pr_state: "open",
        branch_name: "sync-to-ccccccc",
        last_sync_attempt: "2026-12-25T00:05:00.000Z"
      }
    };
    const fake = makeFakeSupabaseForMerge(row);

    await applySyncPrMergeUpdate({
      adminSupabase: fake.adminSupabase,
      repo: structuredClone(row),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40),
      mergedAt: "2026-12-25T00:01:00.000Z"
    });

    assertEquals(fake.getUpdateAttempts(), 1);
    assertEquals(fake.getAppliedUpdates(), 1);
    assertEquals(fake.getRow()?.synced_handout_sha, "bbbbbbb");
    assertEquals(fake.getRow()?.synced_repo_sha, "2".repeat(40));
    assertEquals(fake.getRow()?.sync_data?.pr_number, 11);
    assertEquals(fake.getRow()?.sync_data?.pr_url, "https://github.com/org/repo/pull/11");
    assertEquals(fake.getRow()?.sync_data?.pr_state, "open");
    assertEquals(fake.getRow()?.sync_data?.branch_name, "sync-to-ccccccc");
  }
);

Deno.test(
  "applySyncPrMergeUpdate advances commit baseline when an older-numbered PR merges after a higher-numbered merged PR",
  async () => {
    const row: FakeRepoRow = {
      id: 48,
      git_provider: "github",
      is_github_ready: true,
      archive_generation: 0,
      synced_repo_sha: "3".repeat(40),
      synced_handout_sha: "c".repeat(40),
      desired_handout_sha: "c".repeat(40),
      sync_blocked_at: null,
      sync_data: {
        pr_number: 11,
        pr_url: "https://github.com/org/repo/pull/11",
        pr_state: "merged",
        branch_name: "sync-to-ccccccc",
        merge_sha: "3".repeat(40),
        merged_at: "2026-12-25T00:02:00.000Z",
        last_sync_attempt: "2026-12-25T00:02:00.000Z"
      }
    };
    const fake = makeFakeSupabaseForMerge(row);
    const octokit = {
      request: () => Promise.resolve({ data: { status: "behind" } })
    } as unknown as NonNullable<Parameters<typeof applySyncPrMergeUpdate>[0]["octokit"]>;

    await applySyncPrMergeUpdate({
      adminSupabase: fake.adminSupabase,
      repo: structuredClone(row),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "4".repeat(40),
      mergedAt: "2026-12-25T00:05:00.000Z",
      octokit,
      repoFullName: "org/repo"
    });

    assertEquals(fake.getAppliedUpdates(), 1);
    assertEquals(fake.getRow()?.synced_repo_sha, "4".repeat(40));
    // Preserve the newer already-synced handout revision rather than regressing to rev B.
    assertEquals(fake.getRow()?.synced_handout_sha, "c".repeat(40));
    assertEquals(fake.getRow()?.sync_data?.pr_number, 11);
    assertEquals(fake.getRow()?.sync_data?.merge_sha, "4".repeat(40));

    // Duplicate delivery of PR #10's webhook is a clean no-op.
    await applySyncPrMergeUpdate({
      adminSupabase: fake.adminSupabase,
      repo: structuredClone(fake.getRow()!),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "4".repeat(40),
      mergedAt: "2026-12-25T00:05:00.000Z",
      octokit,
      repoFullName: "org/repo"
    });
    assertEquals(fake.getAppliedUpdates(), 1);

    // Same-second timestamp tie between PR #11 and PR #10: use Git commit ancestry (not PR number)
    // to advance when PR #10's commit descends from PR #11's, and skip when PR #11 is ahead.
    const fakeTiedDescendant = makeFakeSupabaseForMerge(row);
    await applySyncPrMergeUpdate({
      adminSupabase: fakeTiedDescendant.adminSupabase,
      repo: structuredClone(row),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "5".repeat(40),
      mergedAt: "2026-12-25T00:02:00.000Z",
      octokit,
      repoFullName: "org/repo"
    });
    assertEquals(fakeTiedDescendant.getAppliedUpdates(), 1);
    assertEquals(fakeTiedDescendant.getRow()?.synced_repo_sha, "5".repeat(40));
    assertEquals(fakeTiedDescendant.getRow()?.synced_handout_sha, "c".repeat(40));

    const fakeTiedAhead = makeFakeSupabaseForMerge(row);
    const aheadOctokit = {
      request: () => Promise.resolve({ data: { status: "ahead" } })
    } as unknown as NonNullable<Parameters<typeof applySyncPrMergeUpdate>[0]["octokit"]>;
    await applySyncPrMergeUpdate({
      adminSupabase: fakeTiedAhead.adminSupabase,
      repo: structuredClone(row),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40),
      mergedAt: "2026-12-25T00:02:00.000Z",
      octokit: aheadOctokit,
      repoFullName: "org/repo"
    });
    assertEquals(fakeTiedAhead.getAppliedUpdates(), 0);
    assertEquals(fakeTiedAhead.getRow()?.synced_repo_sha, "3".repeat(40));
  }
);

Deno.test(
  "applySyncPrMergeUpdate retires an older merge after a newer merged_via_fork_sync even when desired advances again",
  async () => {
    const row: FakeRepoRow = {
      id: 45,
      git_provider: "github",
      is_github_ready: true,
      archive_generation: 0,
      synced_repo_sha: "3".repeat(40),
      synced_handout_sha: "c".repeat(40),
      desired_handout_sha: "d".repeat(40),
      sync_blocked_at: null,
      sync_data: {
        status: "merged_via_fork_sync",
        last_sync_attempt: "2026-12-25T00:05:00.000Z"
      }
    };
    const fake = makeFakeSupabaseForMerge(row);

    await applySyncPrMergeUpdate({
      adminSupabase: fake.adminSupabase,
      repo: structuredClone(row),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40),
      mergedAt: "2026-12-25T00:01:00.000Z"
    });

    assertEquals(fake.getUpdateAttempts(), 0);
    assertEquals(fake.getRow()?.synced_handout_sha, "c".repeat(40));
    assertEquals(fake.getRow()?.synced_repo_sha, "3".repeat(40));
    assertEquals(fake.getRow()?.sync_data?.status, "merged_via_fork_sync");
  }
);

Deno.test(
  "applySyncPrMergeUpdate retains webhook merged_by/merged_at after an automatic merge and skips duplicate webhooks",
  async () => {
    const autoMergedRow: FakeRepoRow = {
      id: 46,
      git_provider: "github",
      is_github_ready: true,
      archive_generation: 0,
      synced_repo_sha: "2".repeat(40),
      synced_handout_sha: "b".repeat(40),
      desired_handout_sha: "b".repeat(40),
      sync_blocked_at: null,
      sync_data: {
        pr_number: 10,
        pr_url: "https://github.com/org/repo/pull/10",
        pr_state: "merged",
        branch_name: "sync-to-bbbbbbb",
        merge_sha: "2".repeat(40),
        last_sync_attempt: "2026-12-25T00:01:00.000Z"
      }
    };
    const fake = makeFakeSupabaseForMerge(autoMergedRow);

    await applySyncPrMergeUpdate({
      adminSupabase: fake.adminSupabase,
      repo: structuredClone(autoMergedRow),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40),
      mergedBy: "pawtograder-bot",
      mergedAt: "2026-12-25T00:01:05.000Z"
    });

    assertEquals(fake.getAppliedUpdates(), 1);
    assertEquals(fake.getRow()?.synced_handout_sha, "b".repeat(40));
    assertEquals(fake.getRow()?.sync_data?.merged_by, "pawtograder-bot");
    assertEquals(fake.getRow()?.sync_data?.merged_at, "2026-12-25T00:01:05.000Z");

    // Duplicate webhook after metadata is recorded is a no-op.
    const populatedRow = structuredClone(fake.getRow()!);
    await applySyncPrMergeUpdate({
      adminSupabase: fake.adminSupabase,
      repo: populatedRow,
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40),
      mergedBy: "pawtograder-bot",
      mergedAt: "2026-12-25T00:01:05.000Z"
    });
    assertEquals(fake.getAppliedUpdates(), 1);
  }
);

Deno.test(
  "updateRefWithExpectedHead propagates abort signal and rethrows cancellation instead of falling back",
  async () => {
    const controller = new AbortController();
    const seenSignals: unknown[] = [];
    const octokit = {
      graphql: (query: string, variables: Record<string, unknown>) => {
        seenSignals.push((variables.request as { signal?: AbortSignal } | undefined)?.signal);
        if (query.includes("repository(owner:")) {
          controller.abort(new Error("lease expired mid-lookup"));
          return Promise.resolve({ repository: { id: "R_abort_id" } });
        }
        return Promise.resolve({ updateRefs: { clientMutationId: null } });
      }
    } as unknown as Parameters<typeof updateRefWithExpectedHead>[0];

    await assertRejects(
      () =>
        updateRefWithExpectedHead(
          octokit,
          "org/repo-swap-abort",
          "sync-to-abc1234",
          EXPECTED,
          TARGET,
          undefined,
          controller.signal
        ),
      Error,
      "lease expired mid-lookup"
    );
    // Lookup ran with signal; mutation never executed because signal aborted right after lookup.
    assertEquals(seenSignals.length, 1);
    assertEquals(seenSignals[0], controller.signal);
  }
);

Deno.test(
  "applySyncPrMergeUpdate fences against a concurrent open PR or block change without SHA change and reconciles on re-read",
  async () => {
    const initial: FakeRepoRow = {
      id: 43,
      git_provider: "github",
      is_github_ready: true,
      archive_generation: 0,
      synced_repo_sha: "1".repeat(40),
      synced_handout_sha: "a".repeat(40),
      desired_handout_sha: "b".repeat(40),
      sync_blocked_at: null,
      sync_data: {
        pr_number: 10,
        pr_url: "https://github.com/org/repo/pull/10",
        pr_state: "open",
        branch_name: "sync-to-bbbbbbb",
        last_sync_attempt: "2026-12-25T00:00:00.000Z"
      }
    };

    // Case 1: concurrent worker opens newer PR #11 (still open) without changing synced_handout_sha /
    // synced_repo_sha. Merging older PR #10 must advance the delivered baseline (`synced_handout_sha`
    // and `synced_repo_sha`) while preserving newer open PR #11's `sync_data` metadata, and a
    // duplicate webhook for PR #10 must no-op cleanly.
    const fakeOpenPr = makeFakeSupabaseForMerge(initial, (attempt, current) => {
      if (attempt === 1) {
        return {
          ...current,
          desired_handout_sha: "c".repeat(40),
          sync_data: {
            pr_number: 11,
            pr_url: "https://github.com/org/repo/pull/11",
            pr_state: "open",
            branch_name: "sync-to-ccccccc",
            last_sync_attempt: "2026-12-25T00:02:00.000Z"
          }
        };
      }
      return current;
    });
    let retryChecks = 0;
    await applySyncPrMergeUpdate({
      adminSupabase: fakeOpenPr.adminSupabase,
      repo: structuredClone(initial),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40),
      beforeRetry: async () => {
        retryChecks++;
      }
    });
    assertEquals(fakeOpenPr.getUpdateAttempts(), 2);
    assertEquals(fakeOpenPr.getAppliedUpdates(), 1);
    assertEquals(retryChecks, 1);
    assertEquals(fakeOpenPr.getRow()?.synced_handout_sha, "b".repeat(40));
    assertEquals(fakeOpenPr.getRow()?.synced_repo_sha, "2".repeat(40));
    assertEquals(fakeOpenPr.getRow()?.sync_data?.pr_number, 11);
    assertEquals(fakeOpenPr.getRow()?.sync_data?.pr_url, "https://github.com/org/repo/pull/11");
    assertEquals(fakeOpenPr.getRow()?.sync_data?.pr_state, "open");
    assertEquals(fakeOpenPr.getRow()?.sync_data?.branch_name, "sync-to-ccccccc");

    // Duplicate webhook for PR #10 after advancing under open PR #11 is a clean no-op.
    await applySyncPrMergeUpdate({
      adminSupabase: fakeOpenPr.adminSupabase,
      repo: structuredClone(fakeOpenPr.getRow()!),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40)
    });
    assertEquals(fakeOpenPr.getAppliedUpdates(), 1);

    // Case 1b: if newer PR #11 is already *merged*, replaying older PR #10 is skipped completely.
    const fakeMergedNewerPr = makeFakeSupabaseForMerge({
      ...initial,
      desired_handout_sha: "c".repeat(40),
      synced_handout_sha: "c".repeat(40),
      synced_repo_sha: "3".repeat(40),
      sync_data: {
        pr_number: 11,
        pr_url: "https://github.com/org/repo/pull/11",
        pr_state: "merged",
        branch_name: "sync-to-ccccccc",
        last_sync_attempt: "2026-12-25T00:03:00.000Z"
      }
    });
    await applySyncPrMergeUpdate({
      adminSupabase: fakeMergedNewerPr.adminSupabase,
      repo: structuredClone(fakeMergedNewerPr.getRow()!),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40)
    });
    assertEquals(fakeMergedNewerPr.getUpdateAttempts(), 0);
    assertEquals(fakeMergedNewerPr.getRow()?.synced_handout_sha, "c".repeat(40));
    assertEquals(fakeMergedNewerPr.getRow()?.sync_data?.pr_number, 11);
    assertEquals(fakeMergedNewerPr.getRow()?.sync_data?.pr_state, "merged");

    // Case 2: concurrent worker records a newer blocked revision without changing synced SHAs.
    const fakeBlocked = makeFakeSupabaseForMerge(initial, (attempt, current) => {
      if (attempt === 1) {
        return {
          ...current,
          desired_handout_sha: "c".repeat(40),
          sync_blocked_at: "2026-12-25T00:02:00.000Z",
          sync_block_reason: "conflict on newer revision",
          sync_data: {
            status: "blocked_by_student_changes",
            blocked_handout_sha: "c".repeat(40),
            unresolved_paths: ["src/main.ts"],
            last_sync_attempt: "2026-12-25T00:02:00.000Z"
          }
        };
      }
      return current;
    });
    await applySyncPrMergeUpdate({
      adminSupabase: fakeBlocked.adminSupabase,
      repo: structuredClone(initial),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40)
    });
    assertEquals(fakeBlocked.getUpdateAttempts(), 2);
    assertEquals(fakeBlocked.getAppliedUpdates(), 1);
    assertEquals(fakeBlocked.getRow()?.synced_handout_sha, "b".repeat(40));
    assertEquals(fakeBlocked.getRow()?.sync_blocked_at, "2026-12-25T00:02:00.000Z");
    assertEquals(fakeBlocked.getRow()?.sync_data?.blocked_handout_sha, "c".repeat(40));
    assertEquals(fakeBlocked.getRow()?.sync_data?.pr_number, 10);
    assertEquals(fakeBlocked.getRow()?.sync_data?.pr_state, "merged");
  }
);

Deno.test(
  "applySyncPrMergeUpdate retries on zero-row CAS miss when an older merge commits first, and throws if retries exhaust",
  async () => {
    const baseline: FakeRepoRow = {
      id: 44,
      git_provider: "github",
      is_github_ready: true,
      archive_generation: 0,
      synced_repo_sha: "1".repeat(40),
      synced_handout_sha: "a".repeat(40),
      desired_handout_sha: "c".repeat(40),
      sync_blocked_at: null,
      sync_data: {}
    };

    // Older PR #9 commits first between SELECT and UPDATE; PR #10 must re-read and apply on attempt 2.
    const fakeRetry = makeFakeSupabaseForMerge(baseline, (attempt, current) => {
      if (attempt === 1) {
        return {
          ...current,
          synced_repo_sha: "2".repeat(40),
          synced_handout_sha: "b".repeat(40),
          sync_data: {
            pr_number: 9,
            pr_state: "merged",
            last_sync_attempt: "2026-12-25T00:01:00.000Z",
            merged_at: "2026-12-25T00:01:00.000Z"
          }
        };
      }
      return current;
    });
    await applySyncPrMergeUpdate({
      adminSupabase: fakeRetry.adminSupabase,
      repo: structuredClone(baseline),
      branchName: "sync-to-ccccccc",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "3".repeat(40),
      mergedAt: "2026-12-25T00:02:00.000Z"
    });
    assertEquals(fakeRetry.getUpdateAttempts(), 2);
    assertEquals(fakeRetry.getAppliedUpdates(), 1);
    assertEquals(fakeRetry.getRow()?.synced_handout_sha, "c".repeat(40));
    assertEquals(fakeRetry.getRow()?.synced_repo_sha, "3".repeat(40));
    assertEquals(fakeRetry.getRow()?.sync_data?.pr_number, 10);

    // Sustained contention on every attempt throws so the caller retries durably.
    const fakeContended = makeFakeSupabaseForMerge(baseline, (attempt, current) => ({
      ...current,
      sync_data: {
        last_sync_attempt: `2026-12-25T00:00:0${attempt}.000Z`
      }
    }));
    await assertRejects(
      () =>
        applySyncPrMergeUpdate({
          adminSupabase: fakeContended.adminSupabase,
          repo: structuredClone(baseline),
          branchName: "sync-to-ccccccc",
          prNumber: 10,
          prUrl: "https://github.com/org/repo/pull/10",
          effectiveMergeSha: "3".repeat(40)
        }),
      Error,
      "concurrent CAS attempts"
    );
    assertEquals(fakeContended.getUpdateAttempts(), 4);
  }
);

Deno.test(
  "applySyncPrMergeUpdate preserves a newer commit baseline via git ancestry even after a later blocker overwrites sync_data",
  async () => {
    // Sequence: H2 PR #10 merged at commit 222...; H3 synced directly via fork sync to commit 333...;
    // H4 then recorded a conflict blocker (replacing sync_data with status='blocked_by_student_changes'
    // and no PR metadata). Replaying H2 PR #10 must check git ancestry and retire without regressing.
    const blockedAfterForkSync: FakeRepoRow = {
      id: 47,
      git_provider: "github",
      is_github_ready: true,
      archive_generation: 0,
      synced_repo_sha: "3".repeat(40),
      synced_handout_sha: "c".repeat(40),
      desired_handout_sha: "d".repeat(40),
      sync_blocked_at: "2026-12-25T00:08:00.000Z",
      sync_data: {
        status: "blocked_by_student_changes",
        blocked_handout_sha: "d".repeat(40),
        unresolved_paths: ["src/main.ts"],
        last_sync_attempt: "2026-12-25T00:08:00.000Z"
      }
    };
    const fake = makeFakeSupabaseForMerge(blockedAfterForkSync);
    const compareCalls: string[] = [];
    const octokit = {
      request: (_route: string, params: { basehead?: string }) => {
        compareCalls.push(params.basehead ?? "");
        return Promise.resolve({ data: { status: "ahead" } });
      }
    } as unknown as NonNullable<Parameters<typeof applySyncPrMergeUpdate>[0]["octokit"]>;

    await applySyncPrMergeUpdate({
      adminSupabase: fake.adminSupabase,
      repo: structuredClone(blockedAfterForkSync),
      branchName: "sync-to-bbbbbbb",
      prNumber: 10,
      prUrl: "https://github.com/org/repo/pull/10",
      effectiveMergeSha: "2".repeat(40),
      mergedAt: "2026-12-25T00:01:00.000Z",
      octokit,
      repoFullName: "org/repo"
    });

    assertEquals(compareCalls, [`${"2".repeat(40)}...${"3".repeat(40)}`]);
    assertEquals(fake.getUpdateAttempts(), 0);
    assertEquals(fake.getRow()?.synced_handout_sha, "c".repeat(40));
    assertEquals(fake.getRow()?.synced_repo_sha, "3".repeat(40));
    assertEquals(fake.getRow()?.sync_blocked_at, "2026-12-25T00:08:00.000Z");
  }
);

Deno.test(
  "updateRefWithExpectedHead scopes cached node IDs by archiveGeneration and refreshes a stale cached node ID on failure",
  async () => {
    const repo = "org/repo-gen-cache-test";
    const mutatedIds: string[] = [];
    let currentNodeId = "R_gen0";
    let lookupCalls = 0;

    const octokit = {
      graphql: (query: string, vars: { input?: { repositoryId?: string } }) => {
        if (query.includes("repository(owner:")) {
          lookupCalls += 1;
          return Promise.resolve({ repository: { id: currentNodeId } });
        }
        const targetId = vars.input?.repositoryId ?? "";
        mutatedIds.push(targetId);
        if (targetId !== currentNodeId) {
          return Promise.reject(new Error("Repository was archived"));
        }
        return Promise.resolve({ updateRefs: { clientMutationId: null } });
      }
    } as unknown as Parameters<typeof updateRefWithExpectedHead>[0];

    // Generation 0 caches R_gen0.
    assertEquals(
      await updateRefWithExpectedHead(octokit, repo, "sync-a", EXPECTED, TARGET, undefined, undefined, 0),
      true
    );
    assertEquals(lookupCalls, 1);

    // Generation 1 looks up fresh node ID R_gen1 immediately without targeting R_gen0.
    currentNodeId = "R_gen1";
    assertEquals(
      await updateRefWithExpectedHead(octokit, repo, "sync-b", EXPECTED, TARGET, undefined, undefined, 1),
      true
    );
    assertEquals(lookupCalls, 2);
    assertEquals(mutatedIds, ["R_gen0", "R_gen1"]);

    // Even under the same generation (1), if the repo is externally recreated (R_gen1 -> R_gen1_recreated),
    // the failed mutation evicts the stale cached node ID, re-fetches, and succeeds on the new node ID.
    currentNodeId = "R_gen1_recreated";
    assertEquals(
      await updateRefWithExpectedHead(octokit, repo, "sync-c", EXPECTED, TARGET, undefined, undefined, 1),
      true
    );
    assertEquals(lookupCalls, 3);
    assertEquals(mutatedIds, ["R_gen0", "R_gen1", "R_gen1", "R_gen1_recreated"]);
  }
);
