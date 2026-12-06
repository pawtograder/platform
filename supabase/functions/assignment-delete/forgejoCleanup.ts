import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  type CommitSummary,
  deleteRepo,
  type ForgejoConfig,
  listRecentCommits,
  listRefTips,
  type RefTip,
  STALE_CLAIM_MINUTES
} from "../_shared/ForgejoWrapper.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { type GitHubRepoTarget, hasOnlyHandoutCommits, modifiedRepositoryMessage } from "./repositoryCleanup.ts";

export type ForgejoRepositoryRow = { repository: string | null; synced_handout_sha: string | null };

/** What a student repo is compared with: the handout's recent commits and the trees they record. */
export type HandoutBaseline = { shas: Set<string>; trees: Set<string>; oldest: string | undefined };

export function handoutBaseline(commits: CommitSummary[] | null): HandoutBaseline {
  const list = commits ?? [];
  return {
    shas: new Set(list.map((c) => c.sha)),
    trees: new Set(list.flatMap((c) => (c.tree ? [c.tree] : []))),
    oldest: list[list.length - 1]?.sha
  };
}

/**
 * True when a Forgejo student repo holds nothing but the handout. forgejo-reconciler makes student and group repos
 * with Forgejo's generate-from-template, which writes one new commit with the handout's tree: its sha is in no
 * handout history and nothing records it. So a repo with a single commit passes when that commit is a handout
 * commit, the handout commit last synced into it, or has the same tree as a handout commit (the files are exactly
 * the handout's, however the commit was made). A single commit with any other content is not trusted: a student
 * can replace the history. More than one commit is judged by the rule GitHub uses, so a commit on top of the
 * generated one is student work. Gone (null) and empty repos pass.
 */
export function forgejoRepoHasOnlyHandoutCommits(
  commits: CommitSummary[] | null,
  baseline: HandoutBaseline,
  syncedHandoutSha: string | null
): boolean {
  if (!commits || commits.length === 0) return true;
  if (commits.length === 1) {
    const [only] = commits;
    return (
      baseline.shas.has(only.sha) ||
      only.sha === syncedHandoutSha ||
      (only.tree !== null && baseline.trees.has(only.tree))
    );
  }
  return hasOnlyHandoutCommits(
    commits.map((c) => c.sha),
    baseline.oldest,
    syncedHandoutSha
  );
}

/**
 * True when every branch and tag of the repo points at a commit already known to hold no student work: a commit on
 * the default branch that forgejoRepoHasOnlyHandoutCommits just passed, a handout commit, or the handout commit last
 * synced into it. Any other tip is refused, however its files look, because deleting the repo deletes every ref and
 * listRecentCommits reads only the default branch. Gone (null) passes.
 */
export function forgejoRefsHaveOnlyCheckedCommits(
  tips: RefTip[] | null,
  defaultBranch: CommitSummary[],
  baseline: HandoutBaseline,
  syncedHandoutSha: string | null
): boolean {
  if (!tips) return true;
  const known = new Set(defaultBranch.map((c) => c.sha));
  return tips.every(
    (tip) => tip.sha !== "" && (known.has(tip.sha) || baseline.shas.has(tip.sha) || tip.sha === syncedHandoutSha)
  );
}

/**
 * The whole check of one student repo, for the preflight and the recheck before a delete: its default branch holds
 * only the handout (forgejoRepoHasOnlyHandoutCommits), and so do its other branches and its tags
 * (forgejoRefsHaveOnlyCheckedCommits). An empty or gone repo has no refs to read.
 */
export async function forgejoRepoIsUntouched(
  config: ForgejoConfig,
  repository: string,
  baseline: HandoutBaseline,
  syncedHandoutSha: string | null,
  list: typeof listRecentCommits = listRecentCommits,
  refs: typeof listRefTips = listRefTips
): Promise<boolean> {
  const commits = await list(config, repository);
  if (!forgejoRepoHasOnlyHandoutCommits(commits, baseline, syncedHandoutSha)) return false;
  if (!commits || commits.length === 0) return true;
  return forgejoRefsHaveOnlyCheckedCommits(await refs(config, repository), commits, baseline, syncedHandoutSha);
}

/**
 * Forgejo preflight. Returns the handout baseline it checked against (null when there was nothing to check), for
 * the recheck right before a repo is deleted outright.
 *
 * One difference: GitHub lets the delete go ahead when it can't read a repo. Here only a repo that is gone
 * (or still empty) passes; any other failure refuses, because the repos are deleted next and nothing was checked.
 */
export async function assertForgejoRepositoriesHaveOnlyTemplateCommits(
  config: ForgejoConfig,
  repositories: ForgejoRepositoryRow[],
  templateRepo: string | null,
  list: typeof listRecentCommits = listRecentCommits,
  refs: typeof listRefTips = listRefTips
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
    baseline = handoutBaseline(await list(config, templateRepo));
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
      untouched = await forgejoRepoIsUntouched(config, repo.repository, baseline, repo.synced_handout_sha, list, refs);
    } catch (error) {
      console.error(`Error reading the commits or refs of ${repo.repository}:`, error);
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

/**
 * The check deleteForgejoRepositoriesSynchronously runs on a student repo just before deleting it, against the
 * preflight's baseline: a push that landed since the preflight keeps the repo (it gets archived instead). A
 * student repo the preflight never saw, or any repo when there was no baseline, is never deleted outright. Its
 * other branches and tags are checked again too (forgejoRepoIsUntouched). The handout is not rechecked: it is
 * staff's, and the preflight compared students against it.
 */
export function forgejoUntouchedRecheck(
  config: ForgejoConfig | null,
  baseline: HandoutBaseline | null,
  repositories: ForgejoRepositoryRow[],
  list: typeof listRecentCommits = listRecentCommits,
  refs: typeof listRefTips = listRefTips
): (target: GitHubRepoTarget) => Promise<boolean> {
  const synced = new Map<string, string | null>();
  for (const repo of repositories) {
    if (repo.repository) synced.set(repo.repository.toLowerCase(), repo.synced_handout_sha);
  }
  return async (target) => {
    if (target.kind !== "student") return true;
    const name = target.fullName.toLowerCase();
    if (!config || !baseline || !synced.has(name)) return false;
    return await forgejoRepoIsUntouched(config, name, baseline, synced.get(name) ?? null, list, refs);
  };
}

export type ForgejoCleanupCounts = { deleted: number; queued: number; skipped: number };

/**
 * Deletes a small batch outright, as deleteGitHubRepositoriesSynchronously does. Runs after the database delete
 * has committed, so it never throws. delete_assignment_with_all_data has already queued every target in
 * forgejo_repo_archives; each one is claimed the way forgejo-reconciler claims it, so a repo the reconciler is
 * archiving (and may already have renamed, freeing its name for a new repo) is never deleted here. Once claimed,
 * `untouched` (see forgejoUntouchedRecheck) looks at the repo again, and one a student pushed to since the
 * preflight is released to the reconciler to archive rather than deleted. Anything not deleted here stays queued,
 * and the reconciler archives it.
 */
export async function deleteForgejoRepositoriesSynchronously(
  supabase: SupabaseClient<Database>,
  config: ForgejoConfig | null,
  targets: GitHubRepoTarget[],
  untouched: (target: GitHubRepoTarget) => Promise<boolean>,
  remove: typeof deleteRepo = deleteRepo,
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
        stillUntouched = await untouched(target);
      } catch (recheckError) {
        console.warn(`Couldn't recheck ${name} for student work before deleting it:`, recheckError);
      }
      if (!stillUntouched) {
        console.warn(`${name} changed since the delete check (or couldn't be rechecked); archiving it instead`);
        // Release the claim so the reconciler archives it on its next pass rather than once the claim goes stale.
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
