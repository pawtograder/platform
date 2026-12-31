import type * as Sentry from "npm:@sentry/deno@10.10.0";

/** The part of an Octokit that `isFirstParentAncestor` calls. */
export interface LineageOctokit {
  request(
    route: "GET /repos/{owner}/{repo}/compare/{basehead}",
    params: { owner: string; repo: string; basehead: string }
  ): Promise<{ data: unknown }>;
}

interface Comparison {
  status?: string;
  total_commits?: number;
  commits?: { sha: string; parents?: { sha?: string }[] }[];
}

/**
 * Whether following only the first parent of each commit leads from `headSha` to `baseSha`. For a branch's head, that
 * says the branch itself was once at `baseSha`.
 *
 * A sync's commit is built on the commit of the last sync, so merging it makes that one an ancestor of any branch, even
 * of one that never had its files. It comes in through the merge's second parent, which this doesn't follow.
 *
 * GitHub lists at most 250 commits of a comparison. When it left some out this is false, and only a comparison of the
 * whole trees can tell what the branch holds. It is false too when the repository doesn't have one of the commits.
 */
export async function isFirstParentAncestor(
  octokit: LineageOctokit,
  repoFullName: string,
  baseSha: string | null | undefined,
  headSha: string | null | undefined,
  scope?: Sentry.Scope
): Promise<boolean> {
  if (!baseSha || !headSha) return false;
  const base = baseSha.toLowerCase();
  const head = headSha.toLowerCase();
  if (base === head) return true;

  const [owner, repo] = repoFullName.split("/");
  let comparison: Comparison;
  try {
    // Not paged: a page of commits has fewer than the 250 that this answer can have.
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
      owner,
      repo,
      basehead: `${base}...${head}`
    });
    comparison = data as Comparison;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return false;
    throw error;
  }
  if (comparison.status !== "ahead" && comparison.status !== "identical") return false;
  const commits = comparison.commits ?? [];
  if ((comparison.total_commits ?? commits.length) > commits.length) {
    scope?.setTag("first_parent_lineage_truncated", "true");
    return false;
  }

  const firstParent = new Map(commits.map((c) => [c.sha.toLowerCase(), c.parents?.[0]?.sha?.toLowerCase()]));
  const seen = new Set<string>();
  let current = head;
  while (current !== base) {
    const parent = firstParent.get(current);
    if (!parent || seen.has(current)) return false;
    seen.add(current);
    current = parent;
  }
  return true;
}
