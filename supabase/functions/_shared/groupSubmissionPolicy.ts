/**
 * Policy helpers enforcing `assignments.group_config = 'groups'` (Group Submissions Only)
 * across submission entrypoints (autograder Actions, push-direct webhooks, PR ingest, PR confirm).
 */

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
