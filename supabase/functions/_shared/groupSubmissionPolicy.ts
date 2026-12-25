/**
 * Policy helpers enforcing `assignments.group_config = 'groups'` (Group Submissions Only)
 * across submission entrypoints (autograder Actions, push-direct webhooks, PR ingest, PR confirm).
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";

export const GROUPS_ONLY_SUBMISSION_ERROR_MESSAGE =
  "Cannot create submission: this assignment requires group submissions. Please form or join a group and submit using your group repository.";

export type GroupsOnlyCheckInput = {
  groupConfig: string | null | undefined;
  assignmentGroupId: number | null | undefined;
  /**
   * True when the submission is explicitly staff-owned or staff-triggered (for example,
   * Instructor Test Assignment, where staff intentionally provision an individual repo on a
   * groups-only assignment, or a staff-triggered rerun).
   */
  isStaffBypass?: boolean;
};

/**
 * Returns true when an individual (non-group) submission attempt must be rejected because
 * the assignment is configured as `group_config = 'groups'`.
 */
export function isGroupsOnlyIndividualSubmissionRejected({
  groupConfig,
  assignmentGroupId,
  isStaffBypass = false
}: GroupsOnlyCheckInput): boolean {
  if (isStaffBypass) {
    return false;
  }
  return groupConfig === "groups" && (assignmentGroupId === null || assignmentGroupId === undefined);
}

/** Roles whose own individual repository may submit on a groups-only assignment (Instructor Test Assignment). */
export const GROUPS_ONLY_EXEMPT_OWNER_ROLES = ["instructor", "grader", "admin"] as const;

export type GroupsOnlyRepositoryRunInput = {
  groupConfig: string | null | undefined;
  repository: { class_id: number; profile_id: string | null; assignment_group_id: number | null };
  /** Staff triggered the run (staff actor, `triggered_by`, or a claimed regrade preview). */
  isStaffTriggered: boolean;
};

/**
 * The groups-only decision for a grading-workflow run (autograder-create-submission).
 *
 * Staff are exempt by who OWNS the repository as well as by who triggered the run, as in the
 * push-direct, PR webhook, pr-link-confirm and ingest_pr_submission paths. The workflow actor alone
 * is not enough: a `#submit` push dispatched as pawtograder[bot] resolves to no user, yet the
 * repository is still an instructor's Instructor Test Assignment repo.
 *
 * `isActiveStaffProfile` answers whether a private profile holds an active
 * {@link GROUPS_ONLY_EXEMPT_OWNER_ROLES} role in the class. It is called only for an individual
 * repository that would otherwise be rejected, so other runs cost no extra query.
 */
export async function isGroupsOnlyRepositoryRunRejected(
  { groupConfig, repository, isStaffTriggered }: GroupsOnlyRepositoryRunInput,
  isActiveStaffProfile: (classId: number, profileId: string) => Promise<boolean>
): Promise<boolean> {
  const input = { groupConfig, assignmentGroupId: repository.assignment_group_id };
  if (!isGroupsOnlyIndividualSubmissionRejected({ ...input, isStaffBypass: isStaffTriggered })) {
    return false;
  }
  const repoOwnerIsStaff =
    repository.profile_id !== null && (await isActiveStaffProfile(repository.class_id, repository.profile_id));
  return isGroupsOnlyIndividualSubmissionRejected({ ...input, isStaffBypass: isStaffTriggered || repoOwnerIsStaff });
}

/**
 * Whether `profileId` holds an active {@link GROUPS_ONLY_EXEMPT_OWNER_ROLES} role in `classId`: the
 * `isActiveStaffProfile` lookup autograder-create-submission passes to
 * {@link isGroupsOnlyRepositoryRunRejected}. Throws the query's error; the caller reports it.
 */
export async function isActiveStaffProfileInClass(
  adminSupabase: SupabaseClient<Database>,
  classId: number,
  profileId: string
): Promise<boolean> {
  const { data, error } = await adminSupabase
    .from("user_roles")
    .select("id")
    .eq("class_id", classId)
    .eq("private_profile_id", profileId)
    .in("role", [...GROUPS_ONLY_EXEMPT_OWNER_ROLES])
    .eq("disabled", false)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}
