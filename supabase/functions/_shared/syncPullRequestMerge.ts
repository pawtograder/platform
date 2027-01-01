import type * as Sentry from "npm:@sentry/deno@10.10.0";
import { isFirstParentAncestor, type LineageOctokit } from "./firstParentLineage.ts";
import type { SyncResult } from "./GitHubSyncHelpers.ts";

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

/** What a sync records about its open pull request in `repositories.sync_data`, for the webhook that sees the merge. */
export interface RecordedSyncPullRequest {
  pr_number?: number;
  branch_name?: string;
  /**
   * The branch that the pull request merged into when the sync recorded `verifiable_delivery`. Absent on older records,
   * whose merge then verifies nothing.
   */
  base_branch?: string;
  /** The handout commit the pull request delivers, in full. The branch name has only its first 7 characters. */
  handout_sha?: string;
  /** The commit the sync left at the head of the branch. */
  pr_head_sha?: string;
  /** Handout files left to the student. */
  unresolved_paths?: string[];
  /** The handout commit that the pull request's changes start from. For people to read: a running sync reuses the key. */
  from_sha?: string | null;
  /**
   * Whether the repository was known to hold all of `from_sha`. Only then do the changes since `from_sha` add up to the
   * whole of `handout_sha`.
   */
  from_verified_handout?: boolean;
  /**
   * The commit of the repository that the sync's branch was built on. The merge delivers the whole handout only to a
   * branch that was at this commit itself (`isFirstParentAncestor`). Absent on older records, whose merge then verifies
   * nothing.
   */
  from_repo_sha?: string | null;
  /**
   * Whether the merge of `pr_head_sha` into `base_branch` delivers all of `handout_sha`: the changes start from a
   * verified handout that the branch had before the merge, no file was left to the student, and the commit has every
   * change of a file mode. Absent on older records, whose merge then
   * verifies nothing.
   */
  verifiable_delivery?: boolean;
}

/** Where a sync's changes start. */
export type SyncStart = Required<Pick<RecordedSyncPullRequest, "from_sha" | "from_verified_handout">>;

/**
 * The start of a sync onto `row`. The handout a row was last synced to isn't always one it holds in full: a partial
 * delivery moves `synced_handout_sha` and clears `verified_handout_sha`.
 */
export function syncStart(row: { synced_handout_sha: string | null; verified_handout_sha: string | null }): SyncStart {
  const { synced_handout_sha: from_sha, verified_handout_sha: verified } = row;
  return { from_sha, from_verified_handout: verified !== null && verified === from_sha };
}

/** The parts of GitHub's `pull_request` payload that identify what was merged. */
export interface MergedPullRequest {
  number: number;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string; default_branch: string } };
}

/**
 * Whether `pr` is the pull request the last sync recorded, from the branch it recorded in the repository itself, into the
 * default branch. Anybody who can push can open one from a branch named `sync-to-*`, and it says nothing about the handout.
 */
export function isRecordedSyncPullRequest(pr: MergedPullRequest, recorded: RecordedSyncPullRequest): boolean {
  return (
    recorded.pr_number === pr.number &&
    recorded.branch_name === pr.head.ref &&
    pr.head.repo?.full_name.toLowerCase() === pr.base.repo.full_name.toLowerCase() &&
    pr.base.ref === pr.base.repo.default_branch
  );
}

/**
 * The handout commit that the repository is known to hold in full once `pr` is merged, or null when that isn't known.
 *
 * A student can push to the sync's own branch and leave handout changes out while solving a conflict. So this counts
 * only the recorded pull request, merged at the very commit the sync wrote, with no file left to the student. Its
 * changes are only those since the previous handout, so that one must have been held in full. And the sync itself must
 * have recorded that its commit has all of them (`verifiable_delivery`), which the rest of the record can't show.
 *
 * That was found for one base branch, as it was then. Another one, which somebody pointed the pull request at since,
 * needn't have had the previous handout, and neither does the same one once somebody has replaced its history. So the
 * caller has to have confirmed the merge itself (`confirmSyncMerge`).
 */
export function deliveredHandoutSha(
  pr: MergedPullRequest,
  recorded: RecordedSyncPullRequest,
  opts: { baseAncestryConfirmed?: boolean } = {}
): string | null {
  const { handout_sha: handoutSha } = recorded;
  if (opts.baseAncestryConfirmed !== true || !FULL_SHA_RE.test(recorded.from_repo_sha ?? "")) return null;
  if (!handoutSha || !FULL_SHA_RE.test(handoutSha)) return null;
  const isUnchanged = pr.head.ref === `sync-to-${handoutSha.slice(0, 7)}` && recorded.pr_head_sha === pr.head.sha;
  const isWhole =
    recorded.verifiable_delivery === true &&
    recorded.from_verified_handout === true &&
    !recorded.unresolved_paths?.length;
  const isSameBase = Boolean(recorded.base_branch) && pr.base.ref === recorded.base_branch;
  return isRecordedSyncPullRequest(pr, recorded) && isSameBase && isUnchanged && isWhole ? handoutSha : null;
}

/** What GitHub's history says about a merge. Two separate questions: whether it arrived, and what it brought. */
export interface SyncMergeEvidence {
  /**
   * Whether the default branch has the merge now. Somebody can have reset the branch since, or made another one the
   * default. Without this the merge moves no commit of the row at all.
   */
  mergeOnDefaultBranch: boolean;
  /**
   * Whether the merge went into a branch that had what the sync's changes start from, so that it can have delivered the
   * whole handout. Never true without `mergeOnDefaultBranch`.
   */
  baseAncestryConfirmed: boolean;
}

/**
 * Checks the merge of `pr` against `defaultHead`, the default branch's head now. The merge has to be in its first-parent
 * history, and the commit that the sync's branch was built on in that of the merge. Asks GitHub about the second only
 * when that decides whether the handout counts as delivered.
 */
export async function confirmSyncMerge(
  octokit: LineageOctokit,
  pr: MergedPullRequest & { merge_commit_sha: string | null },
  recorded: RecordedSyncPullRequest,
  defaultHead: { branch: string; sha: string } | undefined,
  scope?: Sentry.Scope
): Promise<SyncMergeEvidence> {
  const { full_name: repo, default_branch: defaultBranch } = pr.base.repo;
  const mergeOnDefaultBranch =
    defaultHead !== undefined &&
    defaultHead.branch === defaultBranch &&
    defaultHead.branch === pr.base.ref &&
    (await isFirstParentAncestor(octokit, repo, pr.merge_commit_sha, defaultHead.sha, scope));
  const baseAncestryConfirmed =
    mergeOnDefaultBranch &&
    deliveredHandoutSha(pr, recorded, { baseAncestryConfirmed: true }) !== null &&
    (await isFirstParentAncestor(octokit, repo, recorded.from_repo_sha, pr.merge_commit_sha, scope));
  return { mergeOnDefaultBranch, baseAncestryConfirmed };
}

/** Whether `pr` is the pull request that the row still waits for: the recorded one, whose merge isn't recorded yet. */
export function isPendingSyncPullRequest(
  pr: MergedPullRequest,
  recorded: RecordedSyncPullRequest & { pr_state?: string }
): boolean {
  return isRecordedSyncPullRequest(pr, recorded) && recorded.pr_state !== "merged";
}

/** The `repositories` columns that a merged sync pull request is judged by, read under the repository's lease. */
export interface SyncedRepositoryRow {
  synced_handout_sha: string | null;
  synced_repo_sha: string | null;
  desired_handout_sha: string | null;
  sync_data: unknown;
  sync_blocked_at: string | null;
}

type MergedPullRequestDetails = MergedPullRequest & {
  html_url: string;
  merge_commit_sha: string | null;
  merged_at: string | null;
  merged_by?: { login: string } | null;
};

/**
 * What the merge of a `sync-to-*` pull request writes to its repository's row, as arguments of
 * `update_repository_metadata_with_lease`. Null, so that nothing at all is written, for a pull request that isn't the
 * recorded one: its branch name would otherwise mark a handout as delivered, and the real sync would then be skipped.
 *
 * Also null once the row records the merge. A sync that finds the pull request merged records the head it inspected,
 * which can be a later commit than the merge. A late or repeated event must not put the merge commit back next to the
 * handout that was verified at that head.
 *
 * And null unless the caller confirmed that the default branch has the merge now (`mergeOnDefaultBranch`). After a reset
 * of the branch, recording the merge would make every later sync skip a handout that the repository doesn't have.
 *
 * A recorded pull request that left files to the student, or was changed before its merge, moves the synced commits and
 * names no verified handout, which makes the function clear `verified_handout_sha`. The same goes for one whose merge isn't confirmed (`baseAncestryConfirmed`).
 */
export function mergedSyncPullRequestUpdate(
  pr: MergedPullRequestDetails,
  repo: SyncedRepositoryRow,
  now: Date,
  opts: Partial<SyncMergeEvidence> = {}
) {
  const prior = (repo.sync_data ?? {}) as {
    status?: string;
    pr_state?: string;
    blocked_handout_sha?: string;
    last_sync_error?: string;
    terminal_reason?: string;
  } & RecordedSyncPullRequest;
  const mergeSha = pr.merge_commit_sha;
  if (!isPendingSyncPullRequest(pr, prior) || opts.mergeOnDefaultBranch !== true || !mergeSha) return null;

  const branchName = pr.head.ref;
  const shortSha = branchName.replace("sync-to-", "");
  // The branch name has only a prefix. When a later revision has already raised desired_handout_sha, one of the
  // other recorded commits is the one that names this branch's revision in full.
  const syncedSha =
    [prior.handout_sha, repo.desired_handout_sha, repo.synced_handout_sha].find((sha) => sha?.startsWith(shortSha)) ??
    shortSha;

  // WHICH REVISION THIS PULL REQUEST IS FOR, and why the answer decides what survives.
  //
  // A sync that could not be delivered records its status along with the revision it was blocked at, and it carries
  // forward the pull request an EARLIER revision opened, because that PR is still open and still the thing the
  // student has to merge. When they merge it, this runs for the older revision. Replacing sync_data wholesale then
  // deleted a live revision's status and its unresolved paths.
  //
  // The durable COLUMN, not a display status, is what says a person is still needed. Two outcomes set it: the
  // blocked one ("every changed file is the student's own work") and a terminal failure (sync_branch_not_ours,
  // sync_branch_moved, sync_tree_too_large).
  //
  // Only a blocker on a DIFFERENT revision survives. When the merged PR is the blocked revision's own, merging it is
  // what resolved it. A blocker whose revision was not recorded is preserved: an unreadable marker is not a cleared
  // one, and the repository has to stay visibly stuck rather than report itself finished.
  const wasBlocked = repo.sync_blocked_at !== null;
  const blockedRevision = wasBlocked ? prior.blocked_handout_sha : undefined;
  const preservesBlock = wasBlocked && !blockedRevision?.startsWith(shortSha);
  const deliveredSha = deliveredHandoutSha(pr, prior, opts);
  // What the sync that opened this pull request left to the student: the only record that those changes never arrived.
  const undelivered = prior.unresolved_paths?.length ? { unresolved_paths: prior.unresolved_paths } : {};

  return {
    syncedSha,
    mergeSha,
    deliveredSha,
    preservesBlock,
    args: {
      // Only onto the row that was read (ADR 1, section 4.B.6).
      p_check_expected_synced_handout_sha: true,
      p_expected_synced_handout_sha: repo.synced_handout_sha,
      p_check_expected_synced_repo_sha: true,
      p_expected_synced_repo_sha: repo.synced_repo_sha,
      p_synced_handout_sha: syncedSha,
      p_synced_repo_sha: mergeSha,
      // Without it, the new p_synced_repo_sha clears the column: the merge isn't known to have delivered the whole handout.
      ...(deliveredSha ? { p_verified_handout_sha: deliveredSha } : {}),
      p_clear_sync_block: !preservesBlock,
      p_sync_data: {
        // The newer revision's blocker, with its own status: one shape names the files the student has to apply, the
        // other the error class a person has to act on.
        ...(preservesBlock
          ? {
              status: prior.status,
              blocked_handout_sha: blockedRevision,
              unresolved_paths: prior.unresolved_paths,
              last_sync_error: prior.last_sync_error,
              terminal_reason: prior.terminal_reason
            }
          : undelivered),
        pr_number: pr.number,
        pr_url: pr.html_url,
        pr_state: "merged",
        branch_name: branchName,
        last_sync_attempt: now.toISOString(),
        merge_sha: mergeSha,
        merged_by: pr.merged_by?.login,
        merged_at: pr.merged_at
      }
    }
  };
}

/**
 * What a finished sync with a pull request records: its `sync_data`, and the commits it moved.
 *
 * A retry that only finds the pull request doesn't know which commit it was opened with or which files were left to the
 * student. Those stay as `prior`, the row's record of the same pull request, has them. Without them, a merge of a
 * partial pull request would look like a complete delivery.
 *
 * `start` is where this sync's changes start (`syncStart`).
 */
export function syncPullRequestOutcome(
  result: SyncResult,
  toSha: string,
  prior: RecordedSyncPullRequest,
  now: Date,
  start: SyncStart
): {
  syncData: RecordedSyncPullRequest & Record<string, string | number | boolean | string[] | null | undefined>;
  shas: { syncedRepoSha?: string; syncedHandoutSha?: string; verifiedHandoutSha?: string };
} {
  const branchName = `sync-to-${toSha.substring(0, 7)}`;
  const isRecorded = result.pr_number !== undefined && prior.pr_number === result.pr_number;
  const known = isRecorded && prior.handout_sha === toSha ? prior : {};
  const onlyFound = result.pr_head_sha === undefined;
  // The merge of a pull request that was only found by its branch says nothing, unless a sync recorded it or the
  // repository was seen to hold the handout.
  const isDelivery =
    !onlyFound ||
    result.pr_number === undefined ||
    result.verified_delivered_handout_sha !== undefined ||
    (isRecorded && prior.branch_name === branchName);
  const unresolved = result.unresolved_paths ?? (onlyFound ? known.unresolved_paths : undefined);
  return {
    syncData: {
      pr_number: result.pr_number,
      pr_url: result.pr_url,
      pr_state: result.merged ? "merged" : "open",
      branch_name: branchName,
      // A pull request that was only found can have been pointed at another branch since it was judged.
      base_branch: onlyFound ? known.base_branch : result.base_branch,
      // What the webhook compares a merge of this pull request with.
      handout_sha: toSha,
      pr_head_sha: result.pr_head_sha ?? known.pr_head_sha,
      from_repo_sha: onlyFound ? known.from_repo_sha : result.from_repo_sha,
      from_sha: onlyFound ? known.from_sha : start.from_sha,
      from_verified_handout: onlyFound ? known.from_verified_handout : start.from_verified_handout,
      verifiable_delivery: onlyFound
        ? known.verifiable_delivery
        : start.from_verified_handout && result.verifiable_delivery === true && !unresolved?.length,
      last_sync_attempt: now.toISOString(),
      merge_sha: result.merge_sha,
      // Recorded so the instructor can name them after the PR is merged and the row goes back to reading "Synced".
      // Absent once the sync has seen the whole handout in the repository.
      unresolved_paths: result.verified_delivered_handout_sha ? undefined : unresolved
    },
    // An open pull request has delivered nothing yet, so it moves no commit.
    shas:
      result.merged && isDelivery
        ? {
            syncedHandoutSha: toSha,
            // A sync that saw the handout's files at a later head than the merge saw them there, and only there.
            syncedRepoSha: result.repo_head_sha ?? result.merge_sha,
            verifiedHandoutSha: result.verified_delivered_handout_sha
          }
        : {}
  };
}
