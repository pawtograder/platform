/** Run from supabase/functions: deno test --no-check _shared/syncPullRequestMerge.test.ts */
import { assertEquals } from "jsr:@std/assert@^1";
import {
  confirmSyncMerge,
  deliveredHandoutSha,
  type MergedPullRequest,
  mergedSyncPullRequestUpdate,
  type RecordedSyncPullRequest,
  type SyncedRepositoryRow,
  syncPullRequestOutcome,
  syncStart
} from "./syncPullRequestMerge.ts";

const HANDOUT = "abc1234".padEnd(40, "0");
const HEAD = "f".repeat(40);
/** The commit of the repository that the sync's branch was built on. */
const BASE = "7".repeat(40);
const CONFIRMED = { mergeOnDefaultBranch: true, baseAncestryConfirmed: true };
const recorded: RecordedSyncPullRequest = {
  pr_number: 7,
  branch_name: "sync-to-abc1234",
  base_branch: "main",
  handout_sha: HANDOUT,
  pr_head_sha: HEAD,
  from_repo_sha: BASE,
  from_verified_handout: true,
  verifiable_delivery: true
};
const pr: MergedPullRequest = {
  number: 7,
  head: { ref: "sync-to-abc1234", sha: HEAD, repo: { full_name: "org/hw1-alice" } },
  base: { ref: "main", repo: { full_name: "org/hw1-alice", default_branch: "main" } }
};

/** The same pull request, pointed at `dev` after that became the default branch. */
const retargeted = { ...pr, base: { ref: "dev", repo: { ...pr.base.repo, default_branch: "dev" } } };

Deno.test("the recorded pull request, merged as the sync wrote it, delivers its handout", () => {
  assertEquals(deliveredHandoutSha(pr, recorded, CONFIRMED), HANDOUT);
  assertEquals(deliveredHandoutSha(pr, { ...recorded, unresolved_paths: [] }, CONFIRMED), HANDOUT);
});

for (const [what, merged, data] of [
  ["another pull request", { ...pr, number: 8 }, recorded],
  ["no recorded pull request", pr, {}],
  ["a branch the sync didn't record", { ...pr, head: { ...pr.head, ref: "sync-to-fffffff" } }, recorded],
  ["a branch for another handout commit", pr, { ...recorded, handout_sha: "e".repeat(40) }],
  ["an abbreviated handout commit", pr, { ...recorded, handout_sha: "abc1234" }],
  ["a commit pushed on top of the sync's", { ...pr, head: { ...pr.head, sha: "1".repeat(40) } }, recorded],
  ["an unknown sync commit", pr, { ...recorded, pr_head_sha: undefined }],
  ["changes since a handout that wasn't held in full", pr, { ...recorded, from_verified_handout: false }],
  ["changes since an unknown handout", pr, { ...recorded, from_verified_handout: undefined }],
  ["a commit that lacks a change of mode", pr, { ...recorded, verifiable_delivery: false }],
  ["a record from before that was kept", pr, { ...recorded, verifiable_delivery: undefined }],
  ["files left to the student", pr, { ...recorded, unresolved_paths: ["Main.java"] }],
  ["a branch of a fork", { ...pr, head: { ...pr.head, repo: { full_name: "alice/hw1-alice" } } }, recorded],
  ["a deleted fork", { ...pr, head: { ...pr.head, repo: null } }, recorded],
  ["a merge into another branch", { ...pr, base: { ...pr.base, ref: "dev" } }, recorded],
  ["a merge into another branch that became the default one", retargeted, recorded],
  ["a record without the branch it was judged for", pr, { ...recorded, base_branch: undefined }],
  ["a record with an empty branch", pr, { ...recorded, base_branch: "" }],
  ["a record without the commit it was built on", pr, { ...recorded, from_repo_sha: undefined }],
  ["a record that was built on no known commit", pr, { ...recorded, from_repo_sha: null }],
  ["a record with an abbreviated commit it was built on", pr, { ...recorded, from_repo_sha: BASE.slice(0, 7) }]
] as [string, MergedPullRequest, RecordedSyncPullRequest][]) {
  Deno.test(`not known to deliver its handout: ${what}`, () => {
    assertEquals(deliveredHandoutSha(merged, data, CONFIRMED), null);
  });
}

Deno.test("a merge that isn't known to be in the default branch writes nothing", () => {
  for (const opts of [undefined, {}, { baseAncestryConfirmed: true }, { ...CONFIRMED, mergeOnDefaultBranch: false }]) {
    assertEquals(mergedSyncPullRequestUpdate(mergedPr, row(), NOW, opts), null);
  }
  assertEquals(mergedSyncPullRequestUpdate({ ...mergedPr, merge_commit_sha: null }, row(), NOW, CONFIRMED), null);
});

Deno.test("a merge into a branch without the sync's base doesn't deliver its handout, but is recorded", () => {
  for (const opts of [{ mergeOnDefaultBranch: true }, { mergeOnDefaultBranch: true, baseAncestryConfirmed: false }]) {
    assertEquals(deliveredHandoutSha(pr, recorded, opts), null);
    const { deliveredSha, args } = mergedSyncPullRequestUpdate(mergedPr, row(), NOW, opts)!;
    assertEquals([deliveredSha, "p_verified_handout_sha" in args], [null, false]);
    assertEquals([args.p_synced_handout_sha, args.p_synced_repo_sha], [HANDOUT, MERGE]);
    assertEquals((args.p_sync_data as { pr_state: string }).pr_state, "merged");
  }
});

Deno.test("a merge is confirmed by the first parents of the merge and of the default branch", async () => {
  const LATER = "4".repeat(40);
  const DEV = "6".repeat(40);
  const main = { branch: "main", sha: LATER };
  /** GitHub with the parents of each commit. Every other commit is a root. */
  const confirm = async (
    parents: Record<string, string[]>,
    head: typeof main | undefined = main,
    data = recorded,
    merged: Pick<typeof mergedPr, "merge_commit_sha"> | { merge_commit_sha: null } = mergedPr
  ) => {
    let asked = 0;
    const request = () => {
      asked++;
      const commits = Object.entries(parents).map(([sha, of]) => ({
        sha,
        parents: of.map((parent) => ({ sha: parent }))
      }));
      return Promise.resolve({ data: { status: "ahead", total_commits: commits.length, commits } });
    };
    const evidence = await confirmSyncMerge({ request }, { ...pr, ...merged }, data, head);
    return [evidence.mergeOnDefaultBranch, evidence.baseAncestryConfirmed, asked];
  };
  const history = { [LATER]: [MERGE], [MERGE]: [BASE, HEAD], [HEAD]: [BASE] };
  assertEquals(await confirm(history), [true, true, 2]);
  assertEquals(await confirm(history, { branch: "main", sha: MERGE }), [true, true, 1]);
  // The base comes in only through the sync's own commit. The merge itself did arrive.
  assertEquals(await confirm({ ...history, [MERGE]: [DEV, HEAD] }), [true, false, 2]);
  // main doesn't have the merge any more, so what it brought isn't asked.
  assertEquals(await confirm({ ...history, [LATER]: [DEV] }), [false, false, 1]);
  // A merge that can't verify the handout still has to have arrived.
  assertEquals(await confirm(history, main, { ...recorded, verifiable_delivery: false }), [true, false, 1]);
  assertEquals(await confirm(history, main, { ...recorded, from_repo_sha: undefined }), [true, false, 1]);
  // Nothing to ask about.
  assertEquals(await confirm(history, { branch: "dev", sha: LATER }), [false, false, 0]);
  assertEquals(await confirm(history, main, recorded, { merge_commit_sha: null }), [false, false, 0]);
  assertEquals(await confirmSyncMerge({ request: () => Promise.reject() }, mergedPr, recorded, undefined), {
    mergeOnDefaultBranch: false,
    baseAncestryConfirmed: false
  });
});

// ---------------------------------------------------------------------------------------------
// mergedSyncPullRequestUpdate: what the webhook writes when a sync-to-* pull request is merged
// ---------------------------------------------------------------------------------------------

const NOW = new Date("2026-12-31T00:00:00Z");
const MERGE = "9".repeat(40);
const REPO_SHA = "2".repeat(40);
const OLD_HANDOUT = "5".repeat(40);
const mergedPr = {
  ...pr,
  html_url: "https://github.com/org/hw1-alice/pull/7",
  merge_commit_sha: MERGE,
  merged_at: "2026-12-30T00:00:00Z",
  merged_by: { login: "alice" }
};
const row = (overrides: Partial<SyncedRepositoryRow> = {}): SyncedRepositoryRow => ({
  synced_handout_sha: OLD_HANDOUT,
  synced_repo_sha: REPO_SHA,
  desired_handout_sha: HANDOUT,
  sync_data: { ...recorded, pr_state: "open" },
  sync_blocked_at: null,
  ...overrides
});

for (const [what, merged, data] of [
  ["a student's own, from a branch with the sync's name", { ...mergedPr, number: 8 }, recorded],
  ["one from a fork", { ...mergedPr, head: { ...pr.head, repo: { full_name: "mallory/hw1-alice" } } }, recorded],
  ["one into another branch", { ...mergedPr, base: { ...pr.base, ref: "dev" } }, recorded],
  ["one with the recorded number, from another branch", mergedPr, { ...recorded, branch_name: "sync-to-fffffff" }],
  ["one with the recorded number, when no branch was recorded", mergedPr, { ...recorded, branch_name: undefined }],
  ["any, when no sync recorded one", mergedPr, null]
] as [string, typeof mergedPr, RecordedSyncPullRequest | null][]) {
  Deno.test(`a merged sync-to-* pull request that isn't the recorded one writes nothing: ${what}`, () => {
    // Nor is a blocker cleared.
    for (const sync_blocked_at of [null, "2026-12-29T00:00:00Z"]) {
      assertEquals(
        mergedSyncPullRequestUpdate(merged, row({ sync_data: data, sync_blocked_at }), NOW, CONFIRMED),
        null
      );
    }
  });
}

Deno.test("the recorded pull request, merged as written, verifies its handout on the row that was read", () => {
  const update = mergedSyncPullRequestUpdate(mergedPr, row(), NOW, CONFIRMED)!;
  assertEquals([update.syncedSha, update.mergeSha, update.deliveredSha], [HANDOUT, MERGE, HANDOUT]);
  assertEquals(update.args, {
    p_check_expected_synced_handout_sha: true,
    p_expected_synced_handout_sha: OLD_HANDOUT,
    p_check_expected_synced_repo_sha: true,
    p_expected_synced_repo_sha: REPO_SHA,
    p_synced_handout_sha: HANDOUT,
    p_synced_repo_sha: MERGE,
    p_verified_handout_sha: HANDOUT,
    p_clear_sync_block: true,
    p_sync_data: {
      pr_number: 7,
      pr_url: mergedPr.html_url,
      pr_state: "merged",
      branch_name: "sync-to-abc1234",
      last_sync_attempt: NOW.toISOString(),
      merge_sha: MERGE,
      merged_by: "alice",
      merged_at: mergedPr.merged_at
    }
  });
});

Deno.test("a repository with no synced commit yet is guarded on that too", () => {
  const { args } = mergedSyncPullRequestUpdate(mergedPr, row({ synced_repo_sha: null }), NOW, CONFIRMED)!;
  assertEquals([args.p_check_expected_synced_repo_sha, args.p_expected_synced_repo_sha], [true, null]);
});

for (const [what, merged, data, unresolved] of [
  ["left files to the student", mergedPr, { ...recorded, unresolved_paths: ["Main.java"] }, ["Main.java"]],
  ["lacks a change of mode", mergedPr, { ...recorded, verifiable_delivery: false }, undefined],
  ["was pointed at a new default branch", { ...mergedPr, base: retargeted.base }, recorded, undefined],
  ["was changed before its merge", { ...mergedPr, head: { ...pr.head, sha: "1".repeat(40) } }, recorded, undefined]
] as [string, typeof mergedPr, RecordedSyncPullRequest, string[] | undefined][]) {
  Deno.test(`the recorded pull request, when it ${what}, moves the synced commits without verifying`, () => {
    const update = mergedSyncPullRequestUpdate(merged, row({ sync_data: data }), NOW, CONFIRMED)!;
    assertEquals(update.deliveredSha, null);
    assertEquals("p_verified_handout_sha" in update.args, false);
    assertEquals([update.args.p_synced_handout_sha, update.args.p_synced_repo_sha], [HANDOUT, MERGE]);
    assertEquals((update.args.p_sync_data as RecordedSyncPullRequest).unresolved_paths, unresolved);
  });
}

Deno.test("a merge that the row records already writes nothing", () => {
  // A sync found the pull request merged, and verified the handout at a later commit that corrected it.
  const corrected = "8".repeat(40);
  const found = { success: true, pr_number: 7, pr_url: mergedPr.html_url, merged: true, merge_sha: MERGE };
  const inspected = { ...found, repo_head_sha: corrected, verified_delivered_handout_sha: HANDOUT };
  const start = { from_sha: OLD_HANDOUT, from_verified_handout: true };
  const { syncData, shas } = syncPullRequestOutcome(inspected, HANDOUT, recorded, NOW, start);
  assertEquals([shas.syncedRepoSha, shas.verifiedHandoutSha], [corrected, HANDOUT]);
  const reconciled = row({ synced_handout_sha: HANDOUT, synced_repo_sha: corrected, sync_data: syncData });
  assertEquals(mergedSyncPullRequestUpdate(mergedPr, reconciled, NOW, CONFIRMED), null);

  // Nor does the second delivery of an event that was recorded itself.
  const { args } = mergedSyncPullRequestUpdate(mergedPr, row(), NOW, CONFIRMED)!;
  const recordedMerge = row({ synced_handout_sha: HANDOUT, synced_repo_sha: MERGE, sync_data: args.p_sync_data });
  assertEquals(mergedSyncPullRequestUpdate(mergedPr, recordedMerge, NOW, CONFIRMED), null);
});

Deno.test("merging an earlier revision's pull request keeps a newer revision's block", () => {
  const newer = "e".repeat(40);
  const sync_data = {
    ...recorded,
    status: "blocked_by_student_changes",
    blocked_handout_sha: newer,
    unresolved_paths: ["Main.java"]
  };
  const blocked = row({ sync_data, desired_handout_sha: newer, sync_blocked_at: "2026-12-29T00:00:00Z" });
  const update = mergedSyncPullRequestUpdate(mergedPr, blocked, NOW, CONFIRMED)!;
  assertEquals([update.preservesBlock, update.args.p_clear_sync_block], [true, false]);
  const data = update.args.p_sync_data as Record<string, unknown>;
  assertEquals([data.status, data.unresolved_paths], ["blocked_by_student_changes", ["Main.java"]]);
});

// ---------------------------------------------------------------------------------------------
// syncPullRequestOutcome: what the worker records after a sync
// ---------------------------------------------------------------------------------------------

const START = { from_sha: OLD_HANDOUT, from_verified_handout: true };
const partial: RecordedSyncPullRequest = { ...recorded, unresolved_paths: ["Main.java"] };
const found = { success: true, pr_number: 7, pr_url: mergedPr.html_url, merged: false };

Deno.test("a retry that finds the open pull request keeps the files its first run left to the student", () => {
  const { syncData, shas } = syncPullRequestOutcome(found, HANDOUT, partial, NOW, START);
  assertEquals([syncData.unresolved_paths, syncData.pr_head_sha], [["Main.java"], HEAD]);
  assertEquals(syncData.base_branch, "main", "the branch it was judged for");
  assertEquals(syncData.from_repo_sha, BASE, "the commit it was built on");
  assertEquals(shas, {});
  // So the merge of that pull request doesn't verify the handout.
  assertEquals(mergedSyncPullRequestUpdate(mergedPr, row({ sync_data: syncData }), NOW, CONFIRMED)!.deliveredSha, null);
});

Deno.test("what is recorded about another pull request, or another handout, is not carried over", () => {
  for (const prior of [
    { ...partial, pr_number: 6 },
    { ...partial, handout_sha: "e".repeat(40) }
  ]) {
    const { syncData } = syncPullRequestOutcome(found, HANDOUT, prior, NOW, START);
    assertEquals([syncData.unresolved_paths, syncData.pr_head_sha], [undefined, undefined]);
    // Its head isn't known then, so its merge verifies nothing either.
    assertEquals(
      mergedSyncPullRequestUpdate(mergedPr, row({ sync_data: syncData }), NOW, CONFIRMED)!.deliveredSha,
      null
    );
  }
});

Deno.test("a merge that was only found moves the synced commits without verifying the handout", () => {
  const merged = { ...found, merged: true, merge_sha: MERGE };
  const { syncData, shas } = syncPullRequestOutcome(merged, HANDOUT, partial, NOW, START);
  assertEquals(shas, { syncedHandoutSha: HANDOUT, syncedRepoSha: MERGE, verifiedHandoutSha: undefined });
  assertEquals(syncData.unresolved_paths, ["Main.java"]);
});

Deno.test("only the sync's own evidence verifies the handout, and clears the unresolved files", () => {
  const verified = { ...found, merged: true, merge_sha: MERGE, verified_delivered_handout_sha: HANDOUT };
  const { syncData, shas } = syncPullRequestOutcome(verified, HANDOUT, partial, NOW, START);
  assertEquals([shas.verifiedHandoutSha, syncData.unresolved_paths], [HANDOUT, undefined]);
});

Deno.test("a rebuilt pull request replaces the recorded head and unresolved files", () => {
  const rebuilt = { ...found, pr_head_sha: "3".repeat(40), base_branch: "dev", verifiable_delivery: true };
  const { syncData } = syncPullRequestOutcome(rebuilt, HANDOUT, partial, NOW, START);
  assertEquals([syncData.pr_head_sha, syncData.unresolved_paths], ["3".repeat(40), undefined]);
  assertEquals([syncData.verifiable_delivery, syncData.base_branch], [true, "dev"]);
});

Deno.test("a delivery is verifiable only from a verified handout, with every file and every mode in its commit", () => {
  const opened = { ...found, pr_head_sha: HEAD, base_branch: "main", from_repo_sha: BASE, verifiable_delivery: true };
  for (const [result, start, expected] of [
    [opened, START, true],
    [{ ...opened, verifiable_delivery: undefined }, START, false],
    [{ ...opened, unresolved_paths: ["Main.java"] }, START, false],
    [opened, { ...START, from_verified_handout: false }, false]
  ] as const) {
    const outcome = syncPullRequestOutcome(result as typeof opened, HANDOUT, {}, NOW, start);
    assertEquals(outcome.syncData.verifiable_delivery, expected);
    const update = mergedSyncPullRequestUpdate(mergedPr, row({ sync_data: outcome.syncData }), NOW, CONFIRMED)!;
    assertEquals(update.deliveredSha, expected ? HANDOUT : null);
  }
  // A retry that only finds the pull request keeps what the first run recorded.
  for (const verifiable_delivery of [true, false, undefined]) {
    const { syncData } = syncPullRequestOutcome(found, HANDOUT, { ...recorded, verifiable_delivery }, NOW, START);
    assertEquals(syncData.verifiable_delivery, verifiable_delivery);
  }
});

Deno.test("a merged pull request that no sync recorded moves no commit", () => {
  const merged = { ...found, merged: true, merge_sha: MERGE };
  for (const prior of [{}, { ...recorded, pr_number: 6 }, { ...recorded, branch_name: "sync-to-fffffff" }]) {
    assertEquals(syncPullRequestOutcome(merged, HANDOUT, prior, NOW, START).shas, {});
  }
  // One that is known to be at the sync's own commit does.
  const ours = { ...merged, pr_head_sha: HEAD, unresolved_paths: ["Main.java"] };
  assertEquals(syncPullRequestOutcome(ours, HANDOUT, {}, NOW, START).shas.syncedHandoutSha, HANDOUT);
});

Deno.test("a delivery on top of a partial one moves the synced handout but doesn't verify it", () => {
  const [H1, H2, H3] = ["a1", "b2", "c3"].map((sha) => sha.padEnd(40, "0"));
  const repo = { ...row(), synced_handout_sha: H1, verified_handout_sha: H1 as string | null };
  /** Opens a pull request for `to`, and merges it as it was written. */
  const deliver = (to: string, unresolved_paths?: string[]) => {
    const start = syncStart(repo);
    const verifiable_delivery = !unresolved_paths;
    const opened = {
      ...found,
      pr_head_sha: HEAD,
      base_branch: "main",
      from_repo_sha: BASE,
      unresolved_paths,
      verifiable_delivery
    };
    const { syncData } = syncPullRequestOutcome(opened, to, {}, NOW, start);
    const branch = `sync-to-${to.slice(0, 7)}`;
    const update = mergedSyncPullRequestUpdate(
      { ...mergedPr, head: { ...pr.head, ref: branch } },
      { ...repo, sync_data: syncData, desired_handout_sha: to },
      NOW,
      CONFIRMED
    )!;
    repo.synced_handout_sha = update.args.p_synced_handout_sha;
    // As update_repository_metadata_with_lease: the merge is a new commit, so no verified handout clears the old one.
    repo.verified_handout_sha = update.args.p_verified_handout_sha ?? null;
    return start.from_verified_handout;
  };
  assertEquals(deliver(H2, ["A.java"]), true);
  assertEquals([repo.synced_handout_sha, repo.verified_handout_sha], [H2, null]);
  assertEquals(deliver(H3), false, "H2 isn't held in full");
  assertEquals([repo.synced_handout_sha, repo.verified_handout_sha], [H3, null]);
});

Deno.test("a clean delivery on top of a verified handout verifies the next", () => {
  const { syncData } = syncPullRequestOutcome(
    { ...found, pr_head_sha: HEAD, base_branch: "main", from_repo_sha: BASE, verifiable_delivery: true },
    HANDOUT,
    {},
    NOW,
    START
  );
  assertEquals([syncData.from_sha, syncData.from_verified_handout], [OLD_HANDOUT, true]);
  assertEquals(
    mergedSyncPullRequestUpdate(mergedPr, row({ sync_data: syncData }), NOW, CONFIRMED)!.deliveredSha,
    HANDOUT
  );
});
