import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { type LeaseGuard, syncPermissionsUnderLease } from "./repositoryGitLease.ts";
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
 * Who should have access. `accountIds` has the GitHub account id recorded for each login, by the login in lower case.
 * GitHub gives a released login to whoever asks for it, so only the id tells whose login it is now. Every login has an
 * entry. It is null for a student who linked their account before ids were recorded: they get no access until they link
 * it again.
 */
type CurrentAccess = { usernames: string[]; accountIds: Map<string, string | null>; archived: boolean };

type LinkedUser = { github_username: string | null; github_user_id: string | null } | null;

function accessOf(users: LinkedUser[]): Omit<CurrentAccess, "archived"> {
  const accountIds = new Map<string, string | null>();
  const usernames = new Set<string>();
  for (const user of users) {
    if (!user?.github_username) continue;
    usernames.add(user.github_username);
    accountIds.set(user.github_username.toLowerCase(), user.github_user_id ? String(user.github_user_id) : null);
  }
  return { usernames: [...usernames].sort(), accountIds };
}

/** Whether both give access to the same accounts under the same logins. */
function isSameAccess(a: CurrentAccess, b: CurrentAccess): boolean {
  const describe = ({ usernames, accountIds }: CurrentAccess) =>
    usernames.map((username) => `${username} ${accountIds.get(username.toLowerCase()) ?? ""}`).join("\n");
  return describe(a) === describe(b);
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
): Promise<CurrentAccess> {
  const { data: group, error } = await adminSupabase
    .from("assignment_groups")
    .select(
      "archived_at, assignment_groups_members(user_roles(role, disabled, github_org_confirmed, users(github_username, github_user_id)))"
    )
    .eq("id", assignmentGroupId)
    .single();
  if (error) throw error;
  if (group.archived_at !== null) return { ...accessOf([]), archived: true };
  const users = group.assignment_groups_members
    .map((member) => member.user_roles)
    .filter((role) => role?.role === "student" && !role.disabled && role.github_org_confirmed)
    .map((role) => role.users);
  return { ...accessOf(users), archived: false };
}

/**
 * The account of the student an individual repository belongs to, or nobody once they are disabled, no longer a
 * student, or not confirmed in the organization. A rename shows up here too. Confirming a student queues another sync.
 *
 * A student who has since joined a group for the assignment keeps their own repository: it still holds their work.
 */
async function currentIndividualRepoAccess(
  adminSupabase: SupabaseClient<Database>,
  profileId: string,
  classId: number
): Promise<CurrentAccess> {
  const { data, error } = await adminSupabase
    .from("user_roles")
    .select("users(github_username, github_user_id)")
    .eq("private_profile_id", profileId)
    .eq("class_id", classId)
    .eq("role", "student")
    .eq("disabled", false)
    .eq("github_org_confirmed", true);
  if (error) throw error;
  return { ...accessOf(data.map((role) => role.users)), archived: false };
}

/**
 * Applies a list of collaborators on the provider, as GitHubWrapper.syncRepoPermissions() does. It gets the lease the
 * sync runs under, if there is one, and must check it before each write. It also gets the `accountIds` recorded for the
 * logins, and must not give access to a login that is another account by now, or whose id is null. Without `accountIds`
 * the list is of staff, who are trusted by name.
 *
 * With `removalsOnly` it takes access away from everybody else, and gives none to those on the list.
 */
export type SyncCollaborators = (
  usernames: string[],
  lease?: LeaseGuard,
  expectedAccountIds?: ReadonlyMap<string, string | null>,
  options?: { removalsOnly?: boolean }
) => Promise<{ madeChanges: boolean; removalsSkipped: boolean }>;

/** A sync that skipped the removals did only half of its job, so it fails here and the caller tries again. */
async function syncCompletely(
  usernames: string[],
  sync: SyncCollaborators,
  lease?: LeaseGuard,
  accountIds?: ReadonlyMap<string, string | null>
): Promise<boolean> {
  lease?.assertHeld();
  const { madeChanges, removalsSkipped } = await sync(usernames, lease, accountIds);
  lease?.assertHeld();
  if (removalsSkipped) {
    throw new Error("The staff roster was unavailable, so collaborator removals were skipped");
  }
  return madeChanges;
}

/**
 * Applies the list `read` returns through `sync`, and reads it again afterwards: a change made during the sync has its
 * own message, but another worker may have finished that one before this sync wrote the older list. Throws when the
 * list keeps changing or removals were skipped. `archived` is from the last read.
 */
async function syncUntilCurrent(
  read: () => Promise<CurrentAccess>,
  sync: SyncCollaborators,
  what: string,
  lease?: LeaseGuard
): Promise<CurrentAccess & { madeChanges: boolean }> {
  let access = await read();
  let madeChanges = false;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // A copy, because syncRepoPermissions replaces renamed accounts in the list it is given.
    madeChanges = (await syncCompletely([...access.usernames], sync, lease, access.accountIds)) || madeChanges;
    const latest = await read();
    if (isSameAccess(latest, access)) return { ...latest, madeChanges };
    access = latest;
  }
  throw new Error(`${what} kept changing while its repository permissions were synced`);
}

/**
 * Gives a group's repository its current members. `archived` is from the last read: an archived group's repository
 * must not be marked ready.
 *
 * A caller that isn't itself a queued job passes `requeueRepositoryId`. A failure after the first write then queues
 * a sync, because that write may have given access to somebody who has left.
 */
export async function syncAuthoritativeGroupRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  assignmentGroupId: number,
  sync: SyncCollaborators,
  requeueRepositoryId?: number,
  lease?: LeaseGuard
): Promise<CurrentAccess & { madeChanges: boolean }> {
  const read = () => currentGroupRepoAccess(adminSupabase, assignmentGroupId);
  return await syncOrRequeue(adminSupabase, read, sync, `Group ${assignmentGroupId}`, requeueRepositoryId, lease);
}

/** `syncUntilCurrent`, queueing a sync of `requeueRepositoryId`, if given, when it fails after the first read. */
async function syncOrRequeue(
  adminSupabase: SupabaseClient<Database>,
  readAccess: () => Promise<CurrentAccess>,
  sync: SyncCollaborators,
  what: string,
  requeueRepositoryId?: number,
  lease?: LeaseGuard
): Promise<CurrentAccess & { madeChanges: boolean }> {
  let started = false;
  const read = async () => {
    const access = await readAccess();
    started = true;
    return access;
  };
  try {
    return await syncUntilCurrent(read, sync, what, lease);
  } catch (error) {
    if (started && requeueRepositoryId !== undefined) {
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
 * `syncAuthoritativeGroupRepoPermissions` under the repository's lease, for a caller that isn't a queued job. While
 * another job holds the repository, this queues a sync and throws `RepositoryLeaseBusyError`.
 */
export function syncLeasedGroupRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  assignmentGroupId: number,
  sync: SyncCollaborators,
  repositoryId: number
): ReturnType<typeof syncAuthoritativeGroupRepoPermissions> {
  return syncPermissionsUnderLease(adminSupabase, repositoryId, (lease) =>
    syncAuthoritativeGroupRepoPermissions(adminSupabase, assignmentGroupId, sync, repositoryId, lease)
  );
}

/**
 * Gives a student's own repository its current owner, by the login and enrollment the database has now and not by a
 * name the caller read earlier. `requeueRepositoryId` is as for a group.
 */
export async function syncAuthoritativeIndividualRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  repository: { profile_id: string; class_id: number },
  sync: SyncCollaborators,
  requeueRepositoryId?: number,
  lease?: LeaseGuard
): Promise<CurrentAccess & { madeChanges: boolean }> {
  const { profile_id, class_id } = repository;
  const read = () => currentIndividualRepoAccess(adminSupabase, profile_id, class_id);
  return await syncOrRequeue(adminSupabase, read, sync, "The repository's student", requeueRepositoryId, lease);
}

/** `syncLeasedGroupRepoPermissions` for a student's own repository. */
export function syncLeasedIndividualRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  repository: { profile_id: string; class_id: number },
  sync: SyncCollaborators,
  repositoryId: number
): ReturnType<typeof syncAuthoritativeIndividualRepoPermissions> {
  return syncPermissionsUnderLease(adminSupabase, repositoryId, (lease) =>
    syncAuthoritativeIndividualRepoPermissions(adminSupabase, repository, sync, repositoryId, lease)
  );
}

/** Whose repository it is. A staff or handout repository has neither a group nor a student. */
export type RepositoryOwner = { assignment_group_id: number | null; profile_id: string | null; class_id: number };

/**
 * Gives a repository's collaborators through `sync`, for a queued job. A group's or a student's repository gets who
 * should have access now. `queuedUsernames` counts only for a staff repository, because the queued list can be from
 * before a student was disabled, renamed or regrouped. Throws when the sync is incomplete, so that the job is retried.
 * Returns whom it gave access, and whether the group was archived by the end of the sync.
 */
export async function syncCurrentRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  repository: RepositoryOwner | null,
  queuedUsernames: string[],
  sync: SyncCollaborators,
  lease?: LeaseGuard
): Promise<{ usernames: string[]; archived: boolean }> {
  if (repository && repository.assignment_group_id !== null) {
    const groupId = repository.assignment_group_id;
    return await syncAuthoritativeGroupRepoPermissions(adminSupabase, groupId, sync, undefined, lease);
  }
  if (repository?.profile_id) {
    const owner = { profile_id: repository.profile_id, class_id: repository.class_id };
    return await syncAuthoritativeIndividualRepoPermissions(adminSupabase, owner, sync, undefined, lease);
  }
  await syncCompletely(queuedUsernames, sync, lease);
  return { usernames: queuedUsernames, archived: false };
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
 * waiting, if Pawtograder made or adopted it.
 *
 * Nor does one whose creation failed become ready by itself, and an attempt to create it can have given access to
 * somebody who has left since. So whoever isn't a current member loses access, and nobody gets any.
 *
 * A row without a commit (`synced_repo_sha`) has no repository that Pawtograder is known to have created or adopted.
 * Its creation gave nobody access, and the name can belong to an unrelated repository. So GitHub isn't asked for
 * anything, whether the creation failed or the group was archived before it ran.
 *
 * When such a repository isn't on GitHub (`isRepositoryMissing`), nobody has access and the sync is done.
 */
export async function syncQueuedRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  repository:
    | (RepositoryOwner & {
        is_github_ready: boolean;
        synced_repo_sha: string | null;
        creation_error: string | null;
        assignment_groups: { archived_at: string | null } | null;
      })
    | null,
  queuedUsernames: string[],
  sync: SyncCollaborators,
  isRepositoryMissing: (error: unknown) => boolean,
  lease?: LeaseGuard
): Promise<boolean> {
  if (repository?.is_github_ready) {
    await syncCurrentRepoPermissions(adminSupabase, repository, queuedUsernames, sync, lease);
    return true;
  }
  const isArchived = repository?.assignment_groups?.archived_at != null;
  if (!repository || (!isArchived && repository.creation_error == null)) return false;
  if (repository.synced_repo_sha == null) return true;
  const revoke: SyncCollaborators = (usernames, lease, accountIds) =>
    sync(usernames, lease, accountIds, { removalsOnly: true });
  try {
    await syncCurrentRepoPermissions(adminSupabase, repository, queuedUsernames, isArchived ? sync : revoke, lease);
  } catch (error) {
    if (!isRepositoryMissing(error)) throw error;
  }
  return true;
}
