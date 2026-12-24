import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  type AssignmentForRepoCreation,
  type RepoCreationStrategy,
  resolveRepoCreationStrategy,
  type SourceRepoRow
} from "./repoCreationStrategy.ts";
import type { Database } from "./SupabaseTypes.d.ts";

type AssignmentForGroupRepo = AssignmentForRepoCreation & {
  protect_block_force_push: boolean | null;
  protect_require_pull_request: boolean | null;
  protect_required_reviewers: number | null;
};

/**
 * What a new group's repository is created from. `skip` means there is nothing to create it from (or the
 * assignment creates none), so the caller must not queue a create_repo job: it could only fail (#1282).
 *
 * `fork_from_prior_assignment` forks the group with the same name on the source assignment, as
 * create_all_repos_for_assignment_internal() and publish_assignment_group_changes() do in SQL.
 */
export async function resolveGroupRepoStrategy(
  adminSupabase: SupabaseClient<Database>,
  assignment: AssignmentForGroupRepo,
  groupName: string
): Promise<RepoCreationStrategy> {
  let sourceRepos: SourceRepoRow[] = [];
  if (assignment.repo_mode === "fork_from_prior_assignment" && assignment.source_assignment_id != null) {
    const { data, error } = await adminSupabase
      .from("repositories")
      .select("repository, assignment_groups!inner(name)")
      .eq("assignment_id", assignment.source_assignment_id)
      .eq("assignment_groups.name", groupName)
      .limit(1);
    if (error) throw error;
    sourceRepos = (data ?? []).map((row) => ({ repository: row.repository, group_name: groupName }));
  }
  return resolveRepoCreationStrategy(assignment, { group_name: groupName }, sourceRepos);
}

/** The enqueue_github_create_repo arguments that depend on the assignment's repository configuration. */
export function groupRepoEnqueueArgs(
  assignment: AssignmentForGroupRepo,
  strategy: Extract<RepoCreationStrategy, { kind: "create" }>
) {
  return {
    p_template_repo: strategy.sourceRepo,
    p_source_repo: strategy.sourceRepo,
    p_creation_method: strategy.creationMethod,
    p_branch_protection: {
      blockForcePush: assignment.protect_block_force_push ?? true,
      requirePullRequest: assignment.protect_require_pull_request ?? false,
      requiredReviewers: assignment.protect_required_reviewers ?? 0
    }
  };
}
