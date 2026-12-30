import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";

/** How many times to apply a list that keeps changing before giving up, so that the job is retried later. */
const MAX_ATTEMPTS = 3;

/**
 * Whether an existing repository may be given collaborators: Pawtograder finished creating it. One without a recorded
 * commit, or parked with an error, can be a fork of another source, so nobody gets access before it is verified (#1278).
 */
export function isReadyForPermissionSync(repo: {
  is_github_ready: boolean;
  synced_repo_sha: string | null;
  creation_error: string | null;
}): boolean {
  return !repo.creation_error && (Boolean(repo.is_github_ready) || repo.synced_repo_sha != null);
}

/**
 * Who may push to a group's repository now: nobody once the group is archived. Queue messages can arrive late or out
 * of order, so the list in one may be from before the group changed (#1278).
 *
 * The same people as _sync_assignment_group_repo_permissions() in SQL. Throws when the group can't be read, because
 * an empty list would remove everyone.
 */
async function currentGroupRepoAccess(
  adminSupabase: SupabaseClient<Database>,
  assignmentGroupId: number
): Promise<{ usernames: string[]; archived: boolean }> {
  const { data: group, error } = await adminSupabase
    .from("assignment_groups")
    .select(
      "archived_at, assignment_groups_members(user_roles(role, disabled, github_org_confirmed, users(github_username)))"
    )
    .eq("id", assignmentGroupId)
    .single();
  if (error) throw error;
  if (group.archived_at !== null) return { usernames: [], archived: true };
  const usernames = group.assignment_groups_members
    .map((member) => member.user_roles)
    .filter((role) => role?.role === "student" && !role.disabled && role.github_org_confirmed)
    .map((role) => role.users?.github_username)
    .filter((username): username is string => Boolean(username));
  return { usernames: [...new Set(usernames)].sort(), archived: false };
}

/** Applies a list of collaborators on the provider, as GitHubWrapper.syncRepoPermissions() does. */
export type SyncCollaborators = (usernames: string[]) => Promise<{ madeChanges: boolean; removalsSkipped: boolean }>;

/** A sync that skipped the removals did only half of its job, so it fails here and the caller tries again. */
async function syncCompletely(usernames: string[], sync: SyncCollaborators): Promise<boolean> {
  const { madeChanges, removalsSkipped } = await sync(usernames);
  if (removalsSkipped) {
    throw new Error("The staff roster was unavailable, so collaborator removals were skipped");
  }
  return madeChanges;
}

/**
 * Gives a group's repository its current members through `sync`, and reads the group again afterwards: a change made
 * during the sync has its own message, but another worker may have finished that one before this sync wrote the older
 * list. Throws when the list keeps changing or removals were skipped. `archived` is from the last read: an archived
 * group's repository must not be marked ready.
 *
 * A caller that isn't itself a queued job passes `requeueRepositoryId`. A failure after the first write then queues
 * a sync, because that write may have given access to somebody who has left.
 */
export async function syncAuthoritativeGroupRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  assignmentGroupId: number,
  sync: SyncCollaborators,
  requeueRepositoryId?: number
): Promise<{ usernames: string[]; madeChanges: boolean; archived: boolean }> {
  let { usernames } = await currentGroupRepoAccess(adminSupabase, assignmentGroupId);
  let madeChanges = false;
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      // A copy, because syncRepoPermissions replaces renamed accounts in the list it is given.
      madeChanges = (await syncCompletely([...usernames], sync)) || madeChanges;
      const latest = await currentGroupRepoAccess(adminSupabase, assignmentGroupId);
      if (latest.usernames.join("\n") === usernames.join("\n")) return { ...latest, madeChanges };
      usernames = latest.usernames;
    }
    throw new Error(`Group ${assignmentGroupId} kept changing while its repository permissions were synced`);
  } catch (error) {
    if (requeueRepositoryId !== undefined) {
      const { error: requeueError } = await adminSupabase.rpc("enqueue_sync_repo_permissions_for_repo", {
        p_repo_id: requeueRepositoryId
      });
      if (requeueError) {
        console.error(`Could not queue a permission sync for repository ${requeueRepositoryId}:`, requeueError);
      }
    }
    throw error;
  }
}

/**
 * Gives a repository's collaborators through `sync`, for a queued job. For a group's repository it ignores
 * `queuedUsernames`. Throws when the sync is incomplete, so that the job is retried. Returns whether the group was
 * archived by the end of the sync.
 */
export async function syncCurrentRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  repository: { assignment_group_id: number | null },
  queuedUsernames: string[],
  sync: SyncCollaborators
): Promise<{ archived: boolean }> {
  if (repository.assignment_group_id === null) {
    await syncCompletely(queuedUsernames, sync);
    return { archived: false };
  }
  const { archived } = await syncAuthoritativeGroupRepoPermissions(adminSupabase, repository.assignment_group_id, sync);
  return { archived };
}

/**
 * The row of a GitHub repository that a queued job names by organization and name. `repositories.repository` is normally
 * `org/name`, but an older row can have the name alone, which is then in its class's own organization. Such a row counts
 * only when that organization is `org`, and only when no row has the full name. SQL resolves the names the same way when
 * it queues the job (`_sync_assignment_group_repo_permissions`).
 *
 * `classId` is missing only from old messages. A full name is unique on GitHub, so it is enough without a class. A bare
 * name isn't.
 */
export async function findGitHubRepositoryByName(
  adminSupabase: SupabaseClient<Database>,
  { org, repoName, classId }: { org: string; repoName: string; classId?: number | null }
) {
  const find = (repository: string) => {
    const query = adminSupabase
      .from("repositories")
      .select(
        "id, class_id, profile_id, is_github_ready, synced_repo_sha, creation_error, assignment_group_id, assignment_groups(archived_at), classes(github_org)"
      )
      .eq("git_provider", "github")
      .eq("repository", repository);
    return (classId == null ? query : query.eq("class_id", classId)).maybeSingle();
  };
  const { data: exact, error } = await find(`${org}/${repoName}`);
  if (error) throw error;
  if (exact || classId == null) return exact;
  const { data: bare, error: bareError } = await find(repoName);
  if (bareError) throw bareError;
  return bare?.classes?.github_org?.toLowerCase() === org.toLowerCase() ? bare : null;
}

/**
 * A queued permission sync. Returns false, and does nothing, while the repository is still to be created: the caller
 * then waits for it. An archived group's repository never becomes ready, so its collaborators are removed without
 * waiting. When it isn't on GitHub (`isRepositoryMissing`), nobody has access and the sync is done.
 */
export async function syncQueuedRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  repository: {
    is_github_ready: boolean;
    assignment_group_id: number | null;
    assignment_groups: { archived_at: string | null } | null;
  } | null,
  queuedUsernames: string[],
  sync: SyncCollaborators,
  isRepositoryMissing: (error: unknown) => boolean
): Promise<boolean> {
  if (repository?.is_github_ready) {
    await syncCurrentRepoPermissions(adminSupabase, repository, queuedUsernames, sync);
    return true;
  }
  if (repository?.assignment_groups?.archived_at == null) return false;
  try {
    await syncCurrentRepoPermissions(adminSupabase, repository, queuedUsernames, sync);
  } catch (error) {
    if (!isRepositoryMissing(error)) throw error;
  }
  return true;
}
