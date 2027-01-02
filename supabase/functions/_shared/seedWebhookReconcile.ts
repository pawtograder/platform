/**
 * What happens to a repository seed when its pull request closes (docs/adr/group-repo-transitions-semantics.md
 * section 4.B.5). A seed opens one from `import/split-job-<id>` when the default branch doesn't accept direct pushes,
 * and then waits for a person.
 *
 * github-repo-webhook calls this for each closed pull request. The handout-sync worker calls it for the ones whose
 * webhook never arrived. `reconcile_seed_pull_request_closed` decides, once, whoever calls first.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { ExpectedRetryError } from "./ExpectedRetryError.ts";
import { checkFirstParentAncestor, type FirstParentAncestry } from "./firstParentLineage.ts";
import { getDefaultBranchHead, getOctoKit } from "./GitHubWrapper.ts";
import { seedRunFailure } from "./GradingTag.ts";
import { type CommitPullRequest, seedJobOfBranch } from "./RepoPush.ts";
import { holdRepositoryLease } from "./repositoryGitLease.ts";
import type { Database } from "./SupabaseTypes.d.ts";

type Admin = SupabaseClient<Database>;

/** The parts of a pull request that decide what becomes of its seed. */
export interface SeedPullRequestState {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  mergeCommitSha: string | null;
  headRef: string;
  /** Null when the fork it came from is gone. */
  headRepoFullName: string | null;
  base: string;
}

/** GitHub's pull request object, from a webhook or the API. */
interface GitHubPullRequest {
  number: number;
  state: string;
  merged?: boolean | null;
  merged_at?: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; repo: { full_name: string } | null };
  base: { ref: string };
}

export function seedPullRequestState(pr: GitHubPullRequest): SeedPullRequestState {
  return {
    number: pr.number,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.merged ?? Boolean(pr.merged_at),
    mergeCommitSha: pr.merge_commit_sha,
    headRef: pr.head.ref,
    headRepoFullName: pr.head.repo?.full_name ?? null,
    base: pr.base.ref
  };
}

/** What GitHub's list of a commit's pull requests says about one of them. */
export const commitPullRequest = (pr: Omit<GitHubPullRequest, "base">): CommitPullRequest => ({
  number: pr.number,
  mergedAt: pr.merged_at ?? null,
  mergeCommitSha: pr.merge_commit_sha,
  headRef: pr.head.ref,
  headRepoFullName: pr.head.repo?.full_name ?? null
});

export interface SeedReconcileDeps {
  /** The pull request as it is now. Throws when it can't be read. */
  getPullRequest: (repository: string, number: number) => Promise<SeedPullRequestState>;
  /** The tree of a commit in the repository. Throws when it can't be read. */
  getCommitTreeSha: (repository: string, sha: string) => Promise<string>;
  /** The default branch and its head now. Undefined when that can't be known. */
  getDefaultBranchHead: (repository: string) => Promise<{ branch: string; sha: string } | undefined>;
  /** Whether a branch at `head` was once at `base` itself. */
  checkFirstParentAncestor: (repository: string, base: string, head: string) => Promise<FirstParentAncestry>;
  holdLease?: typeof holdRepositoryLease;
  leaseAttempts?: number;
  leaseWaitMs?: number;
}

/** What `reconcile_seed_pull_request_closed` answers. */
type Reconciled = {
  ok: boolean;
  status?: string;
  reason?: string;
  already_reconciled?: boolean;
  should_enqueue_handout_sync?: boolean;
};

export type SeedReconcileOutcome =
  /** Not a closed pull request of a seed of this repository. */
  | { outcome: "ignored"; reason: string }
  | { outcome: "reconciled"; status: string | undefined; alreadyReconciled: boolean };

const retryLater = (message: string) =>
  new ExpectedRetryError(message, { fingerprint: ["seed-pull-request", "reconcile-deferred"] });

/** What a closed pull request means for its seed. `error` says why its work isn't on the default branch. */
type SeedMerge =
  | { landed: false; closedWithoutMerge: boolean; error: string }
  | { landed: true; mergeCommitSha: string; treeMatches: boolean; keepRepositoryMetadata: boolean };

/**
 * Whether the merge put the seed on the branch it was planned for, as that branch is now. The webhook can be late: the
 * default branch may have changed or been reset since. Runs under the repository's lease, so no other job of
 * Pawtograder's moves the branch meanwhile.
 */
async function inspectMerge(
  adminSupabase: Admin,
  target: { repositoryId: number; repository: string },
  job: { planned_tree_sha: string | null; target_default_branch: string | null },
  pr: SeedPullRequestState,
  deps: SeedReconcileDeps
): Promise<SeedMerge> {
  if (!pr.merged) return { landed: false, closedWithoutMerge: true, error: "Seed PR closed without merging" };
  const live = await deps.getDefaultBranchHead(target.repository);
  if (!live) throw retryLater(`The default branch of ${target.repository} can't be read`);
  const planned = job.target_default_branch ?? live.branch;
  if (pr.base !== planned) {
    return {
      landed: false,
      closedWithoutMerge: false,
      error: `Seed PR was merged into ${pr.base}, not into the default branch ${planned}`
    };
  }
  if (live.branch !== planned) {
    return {
      landed: false,
      closedWithoutMerge: false,
      error: `The default branch is ${live.branch} now, not ${planned}, where the seed PR was merged`
    };
  }
  const merge = pr.mergeCommitSha;
  if (!merge) throw retryLater(`Pull request ${pr.number} of ${target.repository} names no merge commit`);
  // Not knowing is no reset: a failed job stays failed, so the caller asks again and the job stays `pr_opened`.
  const wasAt = async (base: string, head: string): Promise<boolean> => {
    const ancestry = await deps.checkFirstParentAncestor(target.repository, base, head);
    if (ancestry === "indeterminate") {
      throw retryLater(
        `GitHub lists too few commits of ${target.repository} to tell whether ${head} is based on ${base}`
      );
    }
    return ancestry === "ancestor";
  };
  if (!(await wasAt(merge, live.sha))) {
    return {
      landed: false,
      closedWithoutMerge: false,
      error: `The merge ${merge} of the seed PR is not on ${planned} any more`
    };
  }
  const tree = await deps.getCommitTreeSha(target.repository, merge);
  const treeMatches = job.planned_tree_sha !== null && tree === job.planned_tree_sha;

  // A handout sync since the merge has recorded a newer handout, which writing the seed's would undo.
  const { data: repo, error } = await adminSupabase
    .from("repositories")
    .select("synced_repo_sha")
    .eq("id", target.repositoryId)
    .maybeSingle();
  if (error) throw error;
  const synced = repo?.synced_repo_sha;
  const keepRepositoryMetadata =
    treeMatches && !!synced && synced !== merge && (await wasAt(merge, synced)) && (await wasAt(synced, live.sha));
  return { landed: true, mergeCommitSha: merge, treeMatches, keepRepositoryMetadata };
}

/**
 * Records a closed pull request on its seed job. Throws when that has to be tried again: an `ExpectedRetryError` while
 * another job holds the repository, and whatever GitHub or Postgres threw otherwise.
 */
export async function reconcileSeedPullRequest(
  adminSupabase: Admin,
  target: { repositoryId: number; repository: string },
  pr: SeedPullRequestState,
  deps: SeedReconcileDeps
): Promise<SeedReconcileOutcome> {
  const jobId = seedJobOfBranch(pr.headRef);
  if (jobId === null) return { outcome: "ignored", reason: "not_a_seed_branch" };
  if (pr.state !== "closed") return { outcome: "ignored", reason: "still_open" };
  // A fork can have a branch of the same name.
  if (pr.headRepoFullName?.toLowerCase() !== target.repository.toLowerCase()) {
    return { outcome: "ignored", reason: "from_another_repository" };
  }

  const { data: job, error: jobError } = await adminSupabase
    .from("repository_seed_jobs")
    .select("id, planned_tree_sha, target_default_branch")
    .eq("id", jobId)
    .eq("target_repository_id", target.repositoryId)
    .maybeSingle();
  if (jobError) throw jobError;
  if (!job) return { outcome: "ignored", reason: "job_not_found" };

  const lease = await waitForLease(adminSupabase, target.repositoryId, deps);
  let result: Reconciled;
  try {
    // Closing without merging isn't final, and the webhook can be late: the pull request may have been reopened since,
    // and be the job's again. A merge is final.
    const current = pr.merged ? pr : await deps.getPullRequest(target.repository, pr.number);
    if (!current.merged && current.state === "open") return { outcome: "ignored", reason: "reopened" };
    // Somebody can point the pull request at another branch and merge it there. The seed's work is then not on the
    // default branch, just as if the pull request had been closed.
    const merge = await inspectMerge(adminSupabase, target, job, current, deps);
    // function-grants: service-role
    const { data, error: rpcError } = await adminSupabase.rpc("reconcile_seed_pull_request_closed", {
      p_seed_job_id: jobId,
      p_repository_id: target.repositoryId,
      p_pr_number: pr.number,
      p_merged: merge.landed,
      // Null is what Postgres expects for the ones that don't apply. The generated types don't say that it may be.
      p_merge_commit_sha: (merge.landed ? merge.mergeCommitSha : null) as string,
      p_tree_matches: merge.landed && merge.treeMatches,
      p_error: (merge.landed ? null : merge.error) as string,
      p_lease_owner_token: lease.ownerToken,
      p_base_branch: current.base,
      p_keep_repository_metadata: merge.landed && merge.keepRepositoryMetadata,
      p_closed_without_merge: !merge.landed && merge.closedWithoutMerge
    });
    if (rpcError) throw rpcError;
    result = data as unknown as Reconciled;
  } finally {
    await lease.release();
  }

  if (!result.ok) {
    if (result.reason === "lease_not_held") {
      throw retryLater(`Lost repository ${target.repositoryId} before its seed's pull request was recorded`);
    }
    // The worker hasn't recorded this pull request, or has another one for the job. Its own message for the job looks
    // the pull request up again.
    return { outcome: "ignored", reason: result.reason ?? "refused" };
  }
  // Only now: the handout sync that this queues needs the lease that was just released. Grading, if the instructor
  // asked for it, is already queued.
  if (result.should_enqueue_handout_sync) {
    // function-grants: service-role
    const { error: syncError } = await adminSupabase.rpc("enqueue_post_seed_handout_sync", {
      p_repository_id: target.repositoryId
    });
    if (syncError) throw syncError;
  }
  return { outcome: "reconciled", status: result.status, alreadyReconciled: result.already_reconciled === true };
}

/**
 * Restores an unmerged-closed seed job back to active `pr_opened` tracking when its PR is reopened.
 * If the PR has already been closed again (e.g. reopened and quickly merged before this delivery ran),
 * delegates to `reconcileSeedPullRequest` so the merge is not missed.
 */
export async function reconcileSeedPullRequestReopened(
  adminSupabase: Admin,
  target: { repositoryId: number; repository: string },
  pr: SeedPullRequestState,
  deps: SeedReconcileDeps
): Promise<SeedReconcileOutcome> {
  const jobId = seedJobOfBranch(pr.headRef);
  if (jobId === null) return { outcome: "ignored", reason: "not_a_seed_branch" };
  if (pr.headRepoFullName?.toLowerCase() !== target.repository.toLowerCase()) {
    return { outcome: "ignored", reason: "from_another_repository" };
  }

  const { data: job, error: jobError } = await adminSupabase
    .from("repository_seed_jobs")
    .select("id")
    .eq("id", jobId)
    .eq("target_repository_id", target.repositoryId)
    .maybeSingle();
  if (jobError) throw jobError;
  if (!job) return { outcome: "ignored", reason: "job_not_found" };

  const lease = await waitForLease(adminSupabase, target.repositoryId, deps);
  let current: SeedPullRequestState;
  let result: { ok: boolean; status?: string; reason?: string; already_open?: boolean } | null = null;
  try {
    current = await deps.getPullRequest(target.repository, pr.number);
    if (current.state === "open") {
      // function-grants: service-role
      const { data, error: rpcError } = await adminSupabase.rpc("reopen_seed_pull_request", {
        p_seed_job_id: jobId,
        p_repository_id: target.repositoryId,
        p_pr_number: pr.number
      });
      if (rpcError) throw rpcError;
      result = data as unknown as { ok: boolean; status?: string; reason?: string; already_open?: boolean };
    }
  } finally {
    await lease.release();
  }

  if (current.state === "closed") {
    return await reconcileSeedPullRequest(adminSupabase, target, current, deps);
  }
  if (!result?.ok) {
    return { outcome: "ignored", reason: result?.reason ?? "refused" };
  }
  return { outcome: "reconciled", status: result.status, alreadyReconciled: result.already_open === true };
}

async function waitForLease(adminSupabase: Admin, repositoryId: number, deps: SeedReconcileDeps) {
  const { holdLease = holdRepositoryLease, leaseAttempts = 4, leaseWaitMs = 2000 } = deps;
  for (let attempt = 1; ; attempt++) {
    const lease = await holdLease(adminSupabase, repositoryId, "seed_repo_from_source");
    if (lease !== null) return lease;
    if (attempt >= leaseAttempts) throw retryLater(`Repository ${repositoryId} is being changed by another job`);
    await new Promise((resolve) => setTimeout(resolve, leaseWaitMs));
  }
}

const GITHUB_TIMEOUT_MS = 30_000;

/** The GitHub reads behind a reconciliation, as Pawtograder's app. */
export function gitHubSeedPullRequests(scope?: Sentry.Scope) {
  const connect = async (repository: string) => {
    const octokit = await getOctoKit(repository, scope);
    if (!octokit) throw new Error(`No octokit found for ${repository}`);
    const [owner, repo] = repository.split("/");
    return { octokit, owner, repo };
  };
  return {
    getDefaultBranchHead: (repository: string) => getDefaultBranchHead(repository, scope),
    checkFirstParentAncestor: async (repository: string, base: string, head: string): Promise<FirstParentAncestry> => {
      const { octokit } = await connect(repository);
      return await checkFirstParentAncestor(octokit, repository, base, head, scope);
    },
    listCommitPullRequests: async (repository: string, sha: string): Promise<CommitPullRequest[]> => {
      const { octokit, owner, repo } = await connect(repository);
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls", {
        owner,
        repo,
        commit_sha: sha,
        per_page: 100,
        request: { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) }
      });
      return data.map(commitPullRequest);
    },
    getCommitTreeSha: async (repository: string, sha: string): Promise<string> => {
      const { octokit, owner, repo } = await connect(repository);
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
        owner,
        repo,
        commit_sha: sha,
        request: { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) }
      });
      return data.tree.sha;
    },
    getPullRequest: async (repository: string, number: number): Promise<SeedPullRequestState> => {
      const { octokit, owner, repo } = await connect(repository);
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        owner,
        repo,
        pull_number: number,
        request: { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) }
      });
      return seedPullRequestState(data);
    }
  };
}

export interface SeedPullRequestSweepDeps extends SeedReconcileDeps {
  /** Whether GitHub work for an organization is paused. */
  isPaused?: (org: string) => Promise<boolean>;
  signal?: AbortSignal;
  log?: (event: { msg: string } & Record<string, unknown>) => void;
  onError?: (error: unknown) => void;
}

/**
 * Looks at the seed pull requests that nothing was heard of for a while, longest first, and records the closed ones.
 * One that can't be checked doesn't stop the others.
 */
export async function sweepSeedPullRequests(
  adminSupabase: Admin,
  deps: SeedPullRequestSweepDeps
): Promise<{ checked: number; reconciled: number; failed: number }> {
  // function-grants: service-role
  const { data, error } = await adminSupabase.rpc("list_open_seed_pull_requests_for_reconciliation");
  if (error) throw error;
  const counts = { checked: 0, reconciled: 0, failed: 0 };
  for (const row of data ?? []) {
    if (deps.signal?.aborted) break;
    try {
      // To the end of the list before anything can fail, so that one pull request can't keep the others from their
      // turn. Only from the value that was listed, so that two workers don't check the same one.
      // High #6: also claim unmerged-closed ('failed') seed PRs surfaced by the listing so a reopened-and-merged PR
      // resumes grading automatically.
      const { data: claimed, error: claimError } = await adminSupabase
        .from("repository_seed_jobs")
        .update({ updated_at: new Date().toISOString() })
        .eq("id", row.seed_job_id)
        .in("status", ["pr_opened", "failed"])
        .eq("updated_at", row.updated_at)
        .select("id, status");
      if (claimError) throw claimError;
      const claimedRow = (claimed ?? [])[0] as { id: number; status?: string } | undefined;
      if (!claimedRow) continue;
      if (await deps.isPaused?.(row.repository.split("/")[0])) continue;
      counts.checked++;
      const pr = await deps.getPullRequest(row.repository, row.pr_number);
      const target = { repositoryId: row.target_repository_id, repository: row.repository };
      if (pr.state === "open") {
        // Missed reopen webhook: restore eligible unmerged-closed ('failed') job back to active 'pr_opened' tracking.
        if (claimedRow.status === "failed") {
          const reopened = await reconcileSeedPullRequestReopened(adminSupabase, target, pr, deps);
          if (reopened.outcome === "reconciled") counts.reconciled++;
          deps.log?.({ msg: "seed pull request reopened by sweep", seed_job_id: row.seed_job_id, ...reopened });
        }
        continue;
      }
      // An already-failed (unmerged-closed) job only needs reconciliation if the PR was later merged.
      if (claimedRow.status === "failed" && !pr.merged) continue;
      const result = await reconcileSeedPullRequest(adminSupabase, target, pr, deps);
      if (result.outcome === "reconciled") counts.reconciled++;
      deps.log?.({ msg: "seed pull request swept", seed_job_id: row.seed_job_id, ...result });
    } catch (e) {
      counts.failed++;
      deps.log?.({
        msg: "seed pull request sweep failed",
        seed_job_id: row.seed_job_id,
        error: e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e)
      });
      // A busy repository is no failure: its turn comes again.
      if (!(e instanceof ExpectedRetryError)) deps.onError?.(e);
    }
  }
  return counts;
}

/**
 * Reports a seed's grading run that ended before it claimed its dispatch (`seed_fail_workflow_run`), and does nothing
 * for any other run. Throws when Postgres can't be told, or couldn't say which repository it was, so that the webhook
 * is delivered again: nothing else says that the run is over.
 */
export async function reportSeedRunFailure(
  adminSupabase: Admin,
  repository: { id: number | null; lookupError: unknown },
  run: Parameters<typeof seedRunFailure>[0]
): Promise<void> {
  const failure = seedRunFailure(run);
  if (!failure) return;
  if (repository.lookupError) throw repository.lookupError;
  if (repository.id === null) return;
  // function-grants: service-role
  const { error } = await adminSupabase.rpc("seed_fail_workflow_run", {
    p_seed_job_id: failure.jobId,
    p_generation: failure.generation,
    p_repository_id: repository.id,
    p_sha: failure.sha,
    p_error: failure.reason
  });
  if (error) throw error;
}
