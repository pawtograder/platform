import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  type CreateStrategy,
  currentQueuedRepoSource,
  forkUpstreamColumn,
  markRepositoryReady
} from "./assignmentRepoSource.ts";
import { type SyncCollaborators, syncCurrentRepoPermissions } from "./repoPermissionUsernames.ts";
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
  /** Returns the head commit. */
  create: (source: CreateStrategy) => Promise<string>;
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
 * - `group_archived`: every student's access is removed, and the row stays unready.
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
    if (isStaffRepo) return { source: job.source, headSha: await steps.create(job.source) };
    repositoryId ??= await findRepositoryId(adminSupabase, fullName, job.classId);
    if (!repositoryId) return "repo_deleted";
    const source = await currentQueuedRepoSource(adminSupabase, repositoryId, job.source);
    if (source.kind === "create") return { source, headSha: await steps.create(source) };
    if (source.reason === "repo_deleted" || source.reason === "group_archived") return source.reason;
    throw steps.cannotCreate(
      source.reason === "missing_source" ? source.error : "This assignment no longer creates repositories."
    );
  });
  if (created === "repo_deleted") return created;
  if (created === "group_archived") {
    // An earlier attempt can have given members access and then failed, after the archiving's own sync ran.
    await queuePermissionSync(adminSupabase, repositoryId!);
    return created;
  }

  if (isStaffRepo) {
    await syncCurrentRepoPermissions(adminSupabase, { assignment_group_id: null }, [], steps.syncPermissions);
    return "ready";
  }

  // Recorded before the permission sync, which can fail: once a row has a commit,
  // forget_fork_upstreams_on_source_change() keeps its upstream. The same statement reads the row again.
  const { data: row, error: recordError } = await adminSupabase
    .from("repositories")
    .update({ synced_repo_sha: created.headSha, ...forkUpstreamColumn(created.source) })
    .eq("id", repositoryId!)
    // The handout commit comes from the row's own assignment. A lookup by template_repo is ambiguous when
    // assignments share a handout.
    .select("id, assignment_group_id, assignments(latest_template_sha)")
    .maybeSingle();
  if (recordError) throw recordError;

  if (!row) {
    await archiveUntrackedRepo(adminSupabase, fullName, steps.archive);
    return "repo_deleted";
  }
  // For a group this applies its current members, and nobody once it is archived, which can happen during the sync.
  const { archived } = await syncCurrentRepoPermissions(adminSupabase, row, job.githubUsernames, steps.syncPermissions);
  if (archived) return "group_archived";

  // A failure here is thrown, so the job is retried: nothing else queues a repository whose row exists. The retry
  // adopts the repository.
  const { error: handoutError } = await adminSupabase
    .from("repositories")
    .update({ synced_handout_sha: row.assignments?.latest_template_sha ?? null })
    .eq("id", row.id);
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
  // Members confirmed while the sync above ran get access from this one. Not for an individual repository: it would
  // remove an owner who is in the organization but not confirmed in the database yet.
  if (row.assignment_group_id !== null) await queuePermissionSync(adminSupabase, row.id);
  return "ready";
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
