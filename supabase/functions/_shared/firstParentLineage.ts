import type * as Sentry from "npm:@sentry/deno@10.10.0";

/** The part of an Octokit that `checkFirstParentAncestor` calls. */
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

/** `indeterminate`: GitHub left out the commits that would tell. */
export type FirstParentAncestry = "ancestor" | "not_ancestor" | "indeterminate";

/**
 * Whether following only the first parent of each commit leads from `headSha` to `baseSha`. For a branch's head, that
 * says the branch itself was once at `baseSha`.
 *
 * A sync's commit is built on the commit of the last sync, so merging it makes that one an ancestor of any branch, even
 * of one that never had its files. It comes in through the merge's second parent, which this doesn't follow.
 *
 * GitHub lists at most 250 commits of a comparison. The ones it lists can be enough to get to `baseSha`. When they are
 * not, and it left some out, the answer is `indeterminate`. A commit that the repository doesn't have is no ancestor.
 */
export async function checkFirstParentAncestor(
  octokit: LineageOctokit,
  repoFullName: string,
  baseSha: string | null | undefined,
  headSha: string | null | undefined,
  scope?: Sentry.Scope
): Promise<FirstParentAncestry> {
  if (!baseSha || !headSha) return "not_ancestor";
  const base = baseSha.toLowerCase();
  const head = headSha.toLowerCase();
  if (base === head) return "ancestor";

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
    if ((error as { status?: number }).status === 404) return "not_ancestor";
    throw error;
  }
  if (comparison.status !== "ahead" && comparison.status !== "identical") return "not_ancestor";
  const commits = comparison.commits ?? [];
  const isTruncated = (comparison.total_commits ?? commits.length) > commits.length;

  const parentsOf = new Map(commits.map((c) => [c.sha.toLowerCase(), c.parents]));
  const seen = new Set<string>();
  let current = head;
  while (current !== base) {
    if (seen.has(current)) return "not_ancestor";
    seen.add(current);
    const parents = parentsOf.get(current);
    if (!parents) {
      if (!isTruncated) return "not_ancestor";
      scope?.setTag("first_parent_lineage_truncated", "true");
      return "indeterminate";
    }
    // The first commit of a history has none.
    const parent = parents[0]?.sha?.toLowerCase();
    if (!parent) return "not_ancestor";
    current = parent;
  }
  return "ancestor";
}

/**
 * `checkFirstParentAncestor` for callers to whom not knowing is the same as no: only a comparison of the whole trees can
 * then tell what the branch holds.
 */
export async function isFirstParentAncestor(...args: Parameters<typeof checkFirstParentAncestor>): Promise<boolean> {
  return (await checkFirstParentAncestor(...args)) === "ancestor";
}
