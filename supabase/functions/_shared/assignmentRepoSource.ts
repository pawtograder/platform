import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { BranchProtectionConfig } from "./branchProtection.ts";
import {
  type AssignmentForRepoCreation,
  type RepoCreationStrategy,
  resolveRepoCreationStrategy
} from "./repoCreationStrategy.ts";
import type { Database } from "./SupabaseTypes.d.ts";

type AssignmentWithRepoConfig = AssignmentForRepoCreation & {
  protect_block_force_push: boolean | null;
  protect_require_pull_request: boolean | null;
  protect_required_reviewers: number | null;
};
type CreateStrategy = Extract<RepoCreationStrategy, { kind: "create" }>;

/**
 * What a group's repository is created from. `skip` means there is nothing to create it from (or the assignment
 * creates none), so the caller must not create or queue anything: it could only fail (#1282).
 *
 * `fork_from_prior_assignment` forks the group with the same name on the source assignment, as
 * create_all_repos_for_assignment_internal() and publish_assignment_group_changes() do in SQL.
 */
export async function resolveGroupRepoStrategy(
  adminSupabase: SupabaseClient<Database>,
  assignment: AssignmentWithRepoConfig,
  groupName: string
): Promise<RepoCreationStrategy> {
  if (!forksPriorAssignment(assignment)) return resolveRepoCreationStrategy(assignment, { group_name: groupName });
  const { data, error } = await adminSupabase
    .from("repositories")
    .select("repository, is_github_ready, creation_error, assignment_groups!inner(name)")
    .eq("assignment_id", assignment.source_assignment_id)
    .eq("assignment_groups.name", groupName);
  if (error) throw error;
  return resolveRepoCreationStrategy(
    assignment,
    { group_name: groupName },
    (data ?? []).map((row) => ({ ...row, group_name: groupName }))
  );
}

/** The same for a student working alone: `fork_from_prior_assignment` forks their repository on the source assignment. */
export async function resolveStudentRepoStrategy(
  adminSupabase: SupabaseClient<Database>,
  assignment: AssignmentWithRepoConfig,
  profileId: string
): Promise<RepoCreationStrategy> {
  if (!forksPriorAssignment(assignment)) return resolveRepoCreationStrategy(assignment, { profile_id: profileId });
  const { data, error } = await adminSupabase
    .from("repositories")
    .select("repository, is_github_ready, creation_error, profile_id")
    .eq("assignment_id", assignment.source_assignment_id)
    .eq("profile_id", profileId);
  if (error) throw error;
  return resolveRepoCreationStrategy(assignment, { profile_id: profileId }, data ?? []);
}

function forksPriorAssignment<T extends AssignmentForRepoCreation>(
  assignment: T
): assignment is T & { source_assignment_id: number } {
  return assignment.repo_mode === "fork_from_prior_assignment" && assignment.source_assignment_id != null;
}

function branchProtection(assignment: AssignmentWithRepoConfig): BranchProtectionConfig {
  return {
    blockForcePush: assignment.protect_block_force_push ?? true,
    requirePullRequest: assignment.protect_require_pull_request ?? false,
    requiredReviewers: assignment.protect_required_reviewers ?? 0
  };
}

/** The createRepo options that depend on the assignment's repository configuration. */
export function createRepoOptions(assignment: AssignmentWithRepoConfig, strategy: CreateStrategy) {
  return { creation_method: strategy.creationMethod, branch_protection: branchProtection(assignment) };
}

/** The enqueue_github_create_repo arguments that depend on the assignment's repository configuration. */
export function repoSourceEnqueueArgs(assignment: AssignmentWithRepoConfig, strategy: CreateStrategy) {
  return {
    p_template_repo: strategy.sourceRepo,
    p_source_repo: strategy.sourceRepo,
    p_creation_method: strategy.creationMethod,
    p_branch_protection: branchProtection(assignment)
  };
}
