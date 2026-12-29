import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  deleteRepo,
  type ForgejoConfig,
  listRecentCommits,
  listRefTips,
  lockRepo,
  readTopLevelTree,
  type RecentCommit,
  type RefTip,
  revokeCollaborators,
  STALE_CLAIM_MINUTES
} from "../_shared/ForgejoWrapper.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { type GitHubRepoTarget, hasOnlyHandoutCommits, modifiedRepositoryMessage } from "./repositoryCleanup.ts";

export type ForgejoRepositoryRow = { repository: string | null; synced_handout_sha: string | null };

export type ForgejoReads = {
  commits: typeof listRecentCommits;
  refs: typeof listRefTips;
  tree: typeof readTopLevelTree;
};

const forgejoReads: ForgejoReads = { commits: listRecentCommits, refs: listRefTips, tree: readTopLevelTree };

export type HandoutBaseline = {
  shas: string[];
  oldest: string | undefined;
  treeOf: (sha: string) => Promise<string | null>;
};

export function handoutBaseline(
  shas: string[] | null,
  readTree: (sha: string) => Promise<string | null>
): HandoutBaseline {
  const list = shas ?? [];
  const trees = new Map<string, Promise<string | null>>();
  return {
    shas: list,
    oldest: list[list.length - 1],
    treeOf: (sha) => {
      let tree = trees.get(sha);
      if (!tree) {
        tree = readTree(sha);
        trees.set(sha, tree);
      }
      return tree;
    }
  };
}

async function matchesHandoutTree(tree: string, baseline: HandoutBaseline): Promise<boolean> {
  for (const sha of baseline.shas) {
    if ((await baseline.treeOf(sha)) === tree) return true;
  }
  return false;
}

/** Generate-from-template writes one unrecorded root commit with the handout's files, so match it by tree. */
export async function forgejoRepoHasOnlyHandoutCommits(
  config: ForgejoConfig,
  repository: string,
  commits: RecentCommit[] | null,
  baseline: HandoutBaseline,
  syncedHandoutSha: string | null,
  tree: typeof readTopLevelTree = readTopLevelTree
): Promise<boolean> {
  if (!commits || commits.length === 0) return true;
  if (commits.length === 1) {
    const [only] = commits;
    if (baseline.shas.includes(only.sha) || only.sha === syncedHandoutSha) return true;
    // Forgejo may cap the page ([api].MAX_RESPONSE_ITEMS): one commit is the whole history only if it's a root.
    if (!only.root) return false;
    const files = await tree(config, repository, only.sha);
    return files !== null && (await matchesHandoutTree(files, baseline));
  }
  return hasOnlyHandoutCommits(
    commits.map((c) => c.sha),
    baseline.oldest,
    syncedHandoutSha
  );
}

export function forgejoRefsHaveOnlyCheckedCommits(
  tips: RefTip[] | null,
  defaultBranch: string[],
  baseline: HandoutBaseline,
  syncedHandoutSha: string | null
): boolean {
  if (!tips) return true;
  const known = new Set([...defaultBranch, ...baseline.shas]);
  return tips.every((tip) => tip.sha !== "" && (known.has(tip.sha) || tip.sha === syncedHandoutSha));
}

export async function forgejoRepoIsUntouched(
  config: ForgejoConfig,
  repository: string,
  baseline: HandoutBaseline,
  syncedHandoutSha: string | null,
  reads: ForgejoReads = forgejoReads
): Promise<boolean> {
  const commits = await reads.commits(config, repository);
  if (!(await forgejoRepoHasOnlyHandoutCommits(config, repository, commits, baseline, syncedHandoutSha, reads.tree))) {
    return false;
  }
  if (!commits || commits.length === 0) return true;
  const tips = await reads.refs(config, repository);
  return forgejoRefsHaveOnlyCheckedCommits(
    tips,
    commits.map((c) => c.sha),
    baseline,
    syncedHandoutSha
  );
}

/**
 * Forgejo preflight.
 *
 * One difference: GitHub lets the delete go ahead when it can't read a repo. Here only a repo that is gone
 * (or still empty) passes; any other failure refuses, because the repos are deleted next and nothing was checked.
 */
export async function assertForgejoRepositoriesHaveOnlyTemplateCommits(
  config: ForgejoConfig,
  repositories: ForgejoRepositoryRow[],
  templateRepo: string | null,
  reads: ForgejoReads = forgejoReads
): Promise<HandoutBaseline | null> {
  if (!repositories.some((repo) => repo.repository)) return null;
  if (!templateRepo) {
    throw new UserVisibleError(
      "Cannot delete assignment: no Forgejo handout is configured to check student work.",
      400
    );
  }
  let baseline: HandoutBaseline;
  try {
    const commits = await reads.commits(config, templateRepo);
    baseline = handoutBaseline(commits?.map((c) => c.sha) ?? null, (sha) => reads.tree(config, templateRepo, sha));
  } catch (error) {
    console.error("Error reading the Forgejo handout's commits:", error);
    throw new UserVisibleError(
      `Cannot delete assignment: couldn't read the commits of the handout ${templateRepo} on Forgejo. Try again later.`,
      503
    );
  }
  // Bound host load while avoiding one network round trip per student in sequence.
  const check = async (repo: ForgejoRepositoryRow) => {
    if (!repo.repository) return;
    let untouched: boolean;
    try {
      untouched = await forgejoRepoIsUntouched(config, repo.repository, baseline, repo.synced_handout_sha, reads);
    } catch (error) {
      console.error(`Error reading the commits, files or refs of ${repo.repository}:`, error);
      throw new UserVisibleError(
        `Cannot delete assignment: couldn't check ${repo.repository} on Forgejo for student work. Try again later.`,
        503
      );
    }
    if (!untouched) {
      throw new UserVisibleError(modifiedRepositoryMessage(repo.repository), 400);
    }
  };
  for (let start = 0; start < repositories.length; start += 5) {
    await Promise.all(repositories.slice(start, start + 5).map(check));
  }
  return baseline;
}

export function forgejoUntouchedRecheck(
  config: ForgejoConfig | null,
  baseline: HandoutBaseline | null,
  repositories: ForgejoRepositoryRow[],
  reads: ForgejoReads = forgejoReads
): (target: GitHubRepoTarget) => Promise<boolean> {
  const synced = new Map<string, string | null>();
  for (const repo of repositories) {
    if (repo.repository) synced.set(repo.repository.toLowerCase(), repo.synced_handout_sha);
  }
  return async (target) => {
    if (target.kind !== "student") return true;
    const name = target.fullName.toLowerCase();
    if (!config || !baseline || !synced.has(name)) return false;
    return await forgejoRepoIsUntouched(config, name, baseline, synced.get(name) ?? null, reads);
  };
}

/** Archive first (survives a reconciler re-grant), then revoke (the pre-receive hook ignores the archive flag). */
export async function lockOutStudents(
  config: ForgejoConfig,
  repository: string,
  lock: typeof lockRepo = lockRepo,
  revoke: typeof revokeCollaborators = revokeCollaborators
): Promise<void> {
  await lock(config, repository);
  await revoke(config, repository);
}

export type ForgejoCleanupCounts = { deleted: number; queued: number; skipped: number };

/**
 * Deletes a small batch outright, as deleteGitHubRepositoriesSynchronously does. Runs after the database delete
 * has committed, so it never throws. delete_assignment_with_all_data has already queued every target in
 * forgejo_repo_archives; each one is claimed the way forgejo-reconciler claims it, so a repo the reconciler is
 * archiving (and may already have renamed, freeing its name for a new repo) is never deleted here. Anything not
 * deleted here stays queued, and the reconciler archives it.
 * Forgejo's DELETE is unconditional, so students are locked out before the last check.
 */
export async function deleteForgejoRepositoriesSynchronously(
  supabase: SupabaseClient<Database>,
  config: ForgejoConfig | null,
  targets: GitHubRepoTarget[],
  untouched: (target: GitHubRepoTarget) => Promise<boolean>,
  remove: typeof deleteRepo = deleteRepo,
  lockOut: typeof lockOutStudents = lockOutStudents,
  now: () => Date = () => new Date()
): Promise<ForgejoCleanupCounts> {
  const counts: ForgejoCleanupCounts = { deleted: 0, queued: 0, skipped: 0 };
  for (const target of targets) {
    const name = target.fullName.toLowerCase();
    try {
      if (!config) throw new Error("Forgejo is not configured");
      const { data: job, error } = await supabase
        .from("forgejo_repo_archives")
        .select("id, archived_as")
        .eq("repository", name)
        .is("archived_at", null)
        .maybeSingle();
      if (error) throw error;
      if (!job) {
        // Already archived by the reconciler: nothing is left to delete or queue.
        counts.skipped++;
        continue;
      }
      if (job.archived_as !== null) {
        counts.queued++;
        continue;
      }
      // function-grants: service-role
      const { data: claim, error: claimError } = await supabase.rpc("claim_forgejo_repo_archive", {
        p_id: job.id,
        p_stale_minutes: STALE_CLAIM_MINUTES,
        p_require_no_destination: true
      });
      if (claimError) throw claimError;
      if (!claim) {
        counts.queued++;
        continue;
      }
      let stillUntouched = false;
      try {
        if (target.kind === "student") await lockOut(config, name);
        stillUntouched = await untouched(target);
      } catch (recheckError) {
        console.warn(`Couldn't lock or recheck ${name} for student work before deleting it:`, recheckError);
      }
      if (!stillUntouched) {
        console.warn(`${name} changed since the delete check (or couldn't be rechecked); archiving it instead`);
        const { error: releaseError } = await supabase
          .from("forgejo_repo_archives")
          .update({ claimed_at: null })
          .eq("id", job.id)
          .eq("claimed_at", claim)
          .is("archived_at", null);
        if (releaseError) console.warn(`Couldn't release the claim on ${name}:`, releaseError);
        counts.queued++;
        continue;
      }
      const deleted = await remove(config, name);
      // If this write fails, the stale claim is retried by the reconciler, which finds the repo gone.
      // Filter by the claim so a later pass that took it over cannot be overwritten.
      const { error: saveError } = await supabase
        .from("forgejo_repo_archives")
        .update({ archived_at: now().toISOString() })
        .eq("id", job.id)
        .eq("claimed_at", claim)
        .is("archived_at", null);
      if (saveError) console.warn(`Couldn't mark the archive of ${name} done:`, saveError);
      if (deleted) counts.deleted++;
      else counts.skipped++;
    } catch (error) {
      console.warn(
        `Failed to delete ${target.kind} repository ${name} from Forgejo; it stays queued for archiving:`,
        error
      );
      counts.queued++;
    }
  }
  return counts;
}
