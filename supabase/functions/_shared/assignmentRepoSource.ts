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
  latest_template_sha?: string | null;
};
export type CreateStrategy = Extract<RepoCreationStrategy, { kind: "create" }>;
/** A queued create_repo job whose repository must not be created any more. Nothing is wrong, so nothing is parked. */
export type ObsoleteRepoCreation = { kind: "skip"; reason: "repo_deleted" | "group_archived" };

/**
 * What a group's repository is created from. `skip` means there is nothing to create it from (or the assignment
 * creates none), so the caller must not create or queue anything: it could only fail (#1282).
 *
 * `fork_from_prior_assignment` forks the active group with the same name on the source assignment, as
 * create_all_repos_for_assignment_internal() and publish_assignment_group_changes() do in SQL. This is for a group
 * that has no repository yet; an existing fork keeps the upstream in repositories.fork_upstream_repository.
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
    .eq("assignment_groups.name", groupName)
    .is("assignment_groups.archived_at", null);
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
  return {
    creation_method: strategy.creationMethod,
    branch_protection: branchProtection(assignment),
    handout: { repository: assignment.template_repo, sha: assignment.latest_template_sha ?? null }
  };
}

/**
 * The provenance columns of a repository that was just created. They say that the repository started
 * from exactly this handout commit, so they are written only when that was verified. Otherwise nothing
 * is written: an adopted repository keeps what its own creation recorded.
 */
export function provenanceColumns(created: { headSha: string; verifiedHandoutSha: string | null }) {
  if (created.verifiedHandoutSha === null) return {};
  return {
    provisioning_base_sha: created.headSha,
    provisioning_handout_sha: created.verifiedHandoutSha,
    verified_handout_sha: created.verifiedHandoutSha
  };
}

/** The repositories column that records what a fork was made from; enqueue_github_create_repo sets it in SQL. */
export function forkUpstreamColumn(strategy: CreateStrategy) {
  return strategy.creationMethod === "fork" ? { fork_upstream_repository: strategy.sourceRepo } : {};
}

/**
 * Records a repository createRepo just made, before its permissions are synced. The commit and the upstream go in
 * one statement: a change of the assignment's source while GitHub made the fork can have cleared the upstream, and
 * once the row has a commit forget_fork_upstreams_on_source_change() leaves it alone (#1278).
 *
 * Only the first write counts. `recorded` is false, and the row is untouched, when another creation, a seed or a sync
 * has recorded a commit since: its head is no longer the one this creation saw. Throws when the row is gone, so the
 * caller doesn't give anybody access to an untracked repository.
 */
export async function recordCreatedRepo(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  created: { headSha: string | undefined; verifiedHandoutSha: string | null },
  strategy: CreateStrategy,
  handout: { synced_handout_sha?: string | null } = {}
): Promise<{ recorded: boolean }> {
  const { headSha, verifiedHandoutSha } = created;
  if (!headSha) throw new Error(`Repository ${repositoryId} was created, but GitHub reported no head commit for it`);
  const { data, error } = await adminSupabase
    .from("repositories")
    .update({
      synced_repo_sha: headSha,
      is_github_ready: false,
      ...forkUpstreamColumn(strategy),
      ...handout,
      ...provenanceColumns({ headSha, verifiedHandoutSha })
    })
    .eq("id", repositoryId)
    .eq("is_github_ready", false)
    .is("synced_repo_sha", null)
    .select("id");
  if (error) throw error;
  if (data.length > 0) return { recorded: true };
  const { data: existing, error: existingError } = await adminSupabase
    .from("repositories")
    .select("id")
    .eq("id", repositoryId)
    .maybeSingle();
  if (existingError) throw existingError;
  if (!existing) throw new Error(`Repository ${repositoryId} was deleted while it was created`);
  return { recorded: false };
}

/**
 * Marks a created repository ready, in one transaction with the check that its group is still active (#1278). Returns
 * false, and leaves the row alone, when the group is archived, the row is gone, or no commit is recorded.
 */
export async function markRepositoryReady(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number
): Promise<boolean> {
  const { data, error } = await adminSupabase.rpc("mark_repository_github_ready", { p_repo_id: repositoryId });
  if (error) throw error;
  return data;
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

/**
 * What a queued create_repo job creates its repository from now. The assignment can get another source, another
 * template, or another way to create repositories while the job waits. forget_fork_upstreams_on_source_change()
 * clears the upstream of a repository that doesn't exist yet, and the job's own source must not be used: it can be
 * another group's work or an outdated template.
 *
 * A job whose row is gone (its group dissolved) or whose group is archived is obsolete: creating the repository
 * would give former members a repository again.
 *
 * Read-only: the resolved fork upstream is written only after createRepo succeeds (alongside synced_repo_sha),
 * so a concurrent source_assignment_id change can never have its cleared upstream overwritten by an in-flight read.
 */
export async function currentQueuedRepoSource(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  queued: CreateStrategy
): Promise<RepoCreationStrategy | ObsoleteRepoCreation> {
  const { data: repo, error } = await adminSupabase
    .from("repositories")
    .select(
      "synced_repo_sha, fork_upstream_repository, profile_id, assignment_group_id, assignment_groups(name, archived_at), assignments(id, repo_mode, template_repo, source_assignment_id, protect_block_force_push, protect_require_pull_request, protect_required_reviewers)"
    )
    .eq("id", repositoryId)
    .maybeSingle();
  if (error) throw error;
  if (!repo) return { kind: "skip", reason: "repo_deleted" };
  if (repo.assignment_groups?.archived_at != null) return { kind: "skip", reason: "group_archived" };
  if (!repo.assignments) return queued;
  const assignment = repo.assignments;
  const recorded = repo.fork_upstream_repository;
  // It exists already, so its parent can't change.
  if (repo.synced_repo_sha) {
    return recorded ? { kind: "create", creationMethod: "fork", sourceRepo: recorded } : queued;
  }
  // In fork_from_prior_assignment, queueing records the upstream and forget_fork_upstreams_on_source_change()
  // clears it on source/mode change. In every other mode (including template_only_staff and
  // template_with_student_forks) or after clearing, always resolve from the assignment's current settings.
  // The recorded upstream decides alone, whatever the job says: the job can be from before the mode changed, and a
  // match by name can find another group that reuses the name.
  if (assignment.repo_mode === "fork_from_prior_assignment" && recorded) {
    const { data: recordedRows, error: recordedError } = await adminSupabase
      .from("repositories")
      .select("repository, is_github_ready, creation_error")
      // Ignores case, as _fork_upstream_problem() does. `_` matches any character here, so this can return other
      // rows too; the resolver compares the names exactly.
      .ilike("repository", recorded);
    if (recordedError) throw recordedError;
    return resolveRepoCreationStrategy(
      assignment,
      {
        profile_id: repo.profile_id,
        group_name: repo.assignment_groups?.name,
        fork_upstream_repository: recorded
      },
      [],
      recordedRows ?? []
    );
  }
  return repo.assignment_groups
    ? await resolveGroupRepoStrategy(adminSupabase, assignment, repo.assignment_groups.name)
    : await resolveStudentRepoStrategy(adminSupabase, assignment, repo.profile_id ?? "");
}
