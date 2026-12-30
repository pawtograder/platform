import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { IllegalArgumentError, SecurityError } from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";

/**
 * Removes a student from an assignment group atomically through `leave_assignment_group`, for GitHub and Forgejo alike.
 *
 * `studentSupabase` is the student's own client, not the service role: the function checks that the membership is
 * theirs and records who ended the group.
 *
 * The function locks the assignment, then the group, so departures serialize against each other, joins and assignment
 * deletion. In that one transaction it removes the member and then:
 *   - syncs the remaining members' repository access, when there are any;
 *   - archives an emptied group that has submissions or other history (D2): its repository stays as it is, under the
 *     same name, and nobody can push to it;
 *   - deletes an emptied group with no history, with its repository row, and queues the repository for archiving.
 */
export async function leaveAssignmentGroupMembership(
  studentSupabase: SupabaseClient<Database>,
  membershipId: number
): Promise<void> {
  const { error } = await studentSupabase.rpc("leave_assignment_group", { p_membership_id: membershipId });
  if (!error) return;
  // The function repeats the caller's checks under a lock. These are the answers when something changed in between.
  // 42501 alone can also be a privilege that is missing in the database, which is not the student's to fix.
  if (error.code === "42501" && error.hint === "assignment_group_membership_not_found") {
    throw new IllegalArgumentError("You are not a member of any group for this assignment");
  }
  if (error.code === "23514" && error.message.includes("deadline has passed")) {
    throw new SecurityError("Group formation deadline has passed");
  }
  console.error(error);
  throw new Error("Failed to remove member from group");
}
