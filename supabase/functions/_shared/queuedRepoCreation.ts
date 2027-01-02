import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  type CreateStrategy,
  currentQueuedRepoSource,
  forkUpstreamColumn,
  markRepositoryReady,
  provenanceColumns
} from "./assignmentRepoSource.ts";
import { type RepositoryOwner, type SyncCollaborators, syncCurrentRepoPermissions } from "./repoPermissionUsernames.ts";
import type { CreatedRepo, CreateRepoOptions } from "./GitHubWrapper.ts";
import { type LeaseGuard, withRepositoryLease } from "./repositoryGitLease.ts";
import type { Database } from "./SupabaseTypes.d.ts";

type QueuedRepoCreation = {
  /** Jobs from before repo_id existed don't have it; their row is found by name. */
  repositoryId?: number;
  classId?: number;
  /** `org/name` */
  fullName: string;
  githubUsernames: string[];
  /** With no usernames and no repositoryId, a staff repository, which has no repositories row. */
  isTemplateRepo?: boolean;
  source: CreateStrategy;
};

/** The provider calls a creation makes. */
type RepoCreationSteps = {
  /** Runs its argument once the organization's content-creation limit allows it. */
  schedule: <T>(create: () => Promise<T>) => Promise<T>;
  /** `handout` is what the assignment's repositories start from now. A staff repository has none. */
  create: (source: CreateStrategy, handout?: CreateRepoOptions["handout"]) => Promise<CreatedRepo>;
  syncPermissions: SyncCollaborators;
  archive: () => Promise<void>;
  /** The error for a repository that can't be created; it parks the row, where staff see the reason. */
  cannotCreate: (reason: string) => Error;
};

/**
 * Creates a queued job's repository, gives it its collaborators, and marks its row ready. The row can be deleted or
 * its group archived while the job waits and while GitHub creates the repository, so it is read before and after
 * (#1278). Every outcome but "ready" is obsolete work that is finished:
 * - `repo_deleted`: nobody gets access. A repository created meanwhile is archived, unless another row tracks it.
 * - `group_archived`: every student's access to a repository that was created is removed, and the row stays unready.
 *
 * Throws `RepositoryLeaseBusyError` when another job holds the repository once it exists. The caller queues the job
 * again, and the retry adopts the repository.
 */
export async function runQueuedRepoCreation(
  adminSupabase: SupabaseClient<Database>,
  job: QueuedRepoCreation,
  steps: RepoCreationSteps
): Promise<"ready" | "repo_deleted" | "group_archived"> {
  const { fullName } = job;
  let repositoryId = job.repositoryId;
  const isStaffRepo = !repositoryId && job.isTemplateRepo === true && job.githubUsernames.length === 0;
  const created = await steps.schedule(async () => {
    // Read after the wait for a slot, right before creating: the assignment's source may have changed since the job
    // was queued.
    if (isStaffRepo) return { source: job.source, repo: await steps.create(job.source) };
    repositoryId ??= await findRepositoryId(adminSupabase, fullName, job.classId);
    if (!repositoryId) return "repo_deleted";
    const source = await currentQueuedRepoSource(adminSupabase, repositoryId, job.source);
    if (source.kind === "create") {
      const { data: row, error } = await adminSupabase
        .from("repositories")
        .select("assignments(template_repo, latest_template_sha)")
        .eq("id", repositoryId)
        .maybeSingle();
      if (error) throw error;
      const handout = {
        repository: row?.assignments?.template_repo ?? null,
        sha: row?.assignments?.latest_template_sha ?? null
      };
      return { source, repo: await steps.create(source, handout) };
    }
    if (source.reason === "repo_deleted" || source.reason === "group_archived") return source.reason;
    throw steps.cannotCreate(
      source.reason === "missing_source" ? source.error : "This assignment no longer creates repositories."
    );
  });
  if (created === "repo_deleted") return created;
  if (created === "group_archived") {
    // An earlier attempt can have given members access and then failed, after the archiving's own sync ran. When none
    // recorded a commit, the sync leaves the repository of this name alone (`syncQueuedRepoPermissions`).
    await queuePermissionSync(adminSupabase, repositoryId!);
    return created;
  }

  if (isStaffRepo) {
    await syncCurrentRepoPermissions(adminSupabase, null, [], steps.syncPermissions);
    return "ready";
  }

  // Recorded before the permission sync, which can fail: once a row has a commit,
  // forget_fork_upstreams_on_source_change() keeps its upstream.
  //
  // Only the first delivery records. A later one can arrive after the repository was seeded or synced, when its
  // head is no longer the commit it started from, and must not move the row back.
  const { headSha } = created.repo;
  // The handout commit comes from the row's own assignment. A lookup by template_repo is ambiguous when
  // assignments share a handout.
  const rowColumns =
    "id, class_id, profile_id, assignment_group_id, verified_handout_sha, assignments(latest_template_sha)";
  const { data: recorded, error: recordError } = await adminSupabase
    .from("repositories")
    .update({
      synced_repo_sha: headSha,
      ...forkUpstreamColumn(created.source),
      ...provenanceColumns(created.repo)
    })
    .eq("id", repositoryId!)
    .eq("is_github_ready", false)
    .is("synced_repo_sha", null)
    .select(rowColumns)
    .maybeSingle();
  if (recordError) throw recordError;
  let row = recorded;
  if (!row) {
    // Recorded by an earlier delivery, or deleted. A row that isn't ready yet still has to be finished below.
    const { data, error } = await adminSupabase
      .from("repositories")
      .select(rowColumns)
      .eq("id", repositoryId!)
      .maybeSingle();
    if (error) throw error;
    row = data;
  }

  if (!row) {
    await archiveUntrackedRepo(adminSupabase, fullName, steps.archive);
    return "repo_deleted";
  }
  // This applies the group's current members or the current owner, and nobody once the group is archived, which can
  // happen during the sync. They are read under the lease, so a seed that holds it never pushes code to somebody this
  // adds.
  const { archived } = await withRepositoryLease(adminSupabase, row.id, "sync_repo_permissions", (lease) =>
    syncNewRepoPermissions(adminSupabase, row, job.githubUsernames, steps.syncPermissions, lease)
  );
  if (archived) return "group_archived";

  // A failure here is thrown, so the job is retried: nothing else queues a repository whose row exists. The retry
  // adopts the repository.
  const { error: handoutError } = await adminSupabase
    .from("repositories")
    // The verified commit when there is one: the template can have moved on since the repository was made.
    .update({
      synced_handout_sha:
        created.repo.verifiedHandoutSha ?? row.verified_handout_sha ?? row.assignments?.latest_template_sha ?? null
    })
    .eq("id", row.id)
    // As above: a seed or a sync may have recorded another handout since. Checked by the statement itself, because
    // another delivery can have made the row ready during the permission sync.
    .eq("is_github_ready", false)
    .eq("synced_repo_sha", headSha);
  if (handoutError) throw handoutError;
  if (!(await markRepositoryReady(adminSupabase, row.id))) {
    // The group ended after the sync above. Its archiving queues the removal of access.
    const { data: remaining, error } = await adminSupabase
      .from("repositories")
      .select("id, assignment_groups(archived_at)")
      .eq("id", row.id)
      .maybeSingle();
    if (error) throw error;
    if (!remaining) {
      await archiveUntrackedRepo(adminSupabase, fullName, steps.archive);
      return "repo_deleted";
    }
    if (remaining.assignment_groups?.archived_at != null) return "group_archived";
    throw new Error(`Repository ${fullName} could not be marked ready`);
  }
  // Members or an owner confirmed between the sync above and now get access from this one: confirming somebody queues
  // a sync only for repositories that were ready by then.
  await queuePermissionSync(adminSupabase, row.id);
  return "ready";
}

/**
 * `syncCurrentRepoPermissions` for a repository that is being created. It applies the members again when they change
 * meanwhile, so it can fail after it gave somebody access. The row then stays unready, and nobody should have access to
 * the repository, so this takes it away again.
 */
async function syncNewRepoPermissions(
  adminSupabase: SupabaseClient<Database>,
  row: RepositoryOwner & { id: number },
  queuedUsernames: string[],
  sync: SyncCollaborators,
  lease: LeaseGuard
) {
  let hasChanged = false;
  const tracked: SyncCollaborators = async (...args) => {
    const result = await sync(...args);
    hasChanged ||= result.madeChanges;
    return result;
  };
  try {
    return await syncCurrentRepoPermissions(adminSupabase, row, queuedUsernames, tracked, lease);
  } catch (error) {
    if (hasChanged) await revokeUnreadyAccess(adminSupabase, row.id, sync, lease);
    throw error;
  }
}

/** Best effort: when it fails, a queued permission sync takes over, which removes whoever has left by then. */
async function revokeUnreadyAccess(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  sync: SyncCollaborators,
  lease: LeaseGuard
) {
  try {
    const { data, error } = await adminSupabase
      .from("repositories")
      .select("is_github_ready")
      .eq("id", repositoryId)
      .maybeSingle();
    if (error) throw error;
    // A creation can be delivered again after the repository is ready and in use.
    if (data?.is_github_ready) return;
    lease.assertHeld();
    const { removalsSkipped } = await sync([], lease, new Map(), { removalsOnly: true });
    if (removalsSkipped) throw new Error("The staff roster was unavailable, so collaborator removals were skipped");
  } catch (cleanupError) {
    console.error(`Could not revoke access to the unready repository ${repositoryId}:`, cleanupError);
    try {
      await queuePermissionSync(adminSupabase, repositoryId);
    } catch (queueError) {
      console.error(`Could not queue a permission sync for repository ${repositoryId}:`, queueError);
    }
  }
}

async function queuePermissionSync(adminSupabase: SupabaseClient<Database>, repositoryId: number) {
  const { error } = await adminSupabase.rpc("enqueue_sync_repo_permissions_for_repo", { p_repo_id: repositoryId });
  if (error) throw error;
}

/** The GitHub repositories with this name, ignoring case as GitHub does. */
async function repositoriesNamed(adminSupabase: SupabaseClient<Database>, fullName: string) {
  const { data, error } = await adminSupabase
    .from("repositories")
    .select("id, class_id, repository")
    .eq("git_provider", "github")
    // `_` matches any character here, so the names are compared again below.
    .ilike("repository", fullName);
  if (error) throw error;
  return data.filter((row) => row.repository.toLowerCase() === fullName.toLowerCase());
}

async function findRepositoryId(adminSupabase: SupabaseClient<Database>, fullName: string, classId?: number) {
  const rows = await repositoriesNamed(adminSupabase, fullName);
  return rows.find((row) => !classId || row.class_id === classId)?.id;
}

/** Best effort: nobody has access to the repository, so a failure only leaves it under its old name. */
async function archiveUntrackedRepo(
  adminSupabase: SupabaseClient<Database>,
  fullName: string,
  archive: () => Promise<void>
) {
  try {
    // In any class.
    if ((await repositoriesNamed(adminSupabase, fullName)).length > 0) return;
    await archive();
  } catch (error) {
    console.error(`Could not archive ${fullName}, whose row was deleted while it was created:`, error);
  }
}
