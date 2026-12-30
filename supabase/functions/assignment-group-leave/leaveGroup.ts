import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { IllegalArgumentError } from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";

/**
 * Removes a student from an assignment group atomically via the provider-specific SQL RPC.
 *
 * Both RPCs lock `assignments FOR SHARE` then `assignment_groups FOR UPDATE` so departures
 * serialize against each other, concurrent joins (FK `FOR KEY SHARE` on `assignment_groups`),
 * and assignment deletion:
 *   - Forgejo: `leave_forgejo_assignment_group` removes membership and queues Forgejo archival
 *     when the group becomes empty.
 *   - GitHub (D2): `leave_github_assignment_group` dissolves empty groups with no submissions
 *     (deleting repository rows via `delete_repository_rows` and enqueueing `archive_repo_and_lock`),
 *     preserves empty groups with submissions (enqueueing `sync_repo_permissions` with an empty
 *     member list and no archive), and syncs remaining members when non-last members leave.
 */
export async function leaveAssignmentGroupMembership(
  adminSupabase: SupabaseClient<Database>,
  gitProvider: string | null | undefined,
  membershipId: number
): Promise<void> {
  if (gitProvider === "forgejo") {
    // Membership removal, readiness, and archive queueing must commit together.
    // function-grants: service-role
    const { data: removed, error } = await adminSupabase.rpc("leave_forgejo_assignment_group", {
      p_membership_id: membershipId
    });
    if (error) {
      console.error(error);
      throw new Error("Failed to remove member from group");
    }
    if (!removed) {
      throw new IllegalArgumentError("You are not a member of any group for this assignment");
    }
    return;
  }

  // Membership removal, D2 dissolution/preservation, and archive/sync queueing must commit together.
  // function-grants: service-role
  const { data: removed, error } = await adminSupabase.rpc("leave_github_assignment_group", {
    p_membership_id: membershipId
  });
  if (error) {
    console.error(error);
    throw new Error("Failed to remove member from group");
  }
  if (!removed) {
    throw new IllegalArgumentError("You are not a member of any group for this assignment");
  }
}
