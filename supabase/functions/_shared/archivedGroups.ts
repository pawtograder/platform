import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { UserVisibleError } from "./HandlerUtils.ts";
import type { Database } from "./SupabaseTypes.d.ts";

const ARCHIVED_GROUP_MESSAGE =
  "This group is archived, so no one can join it. Ask your instructor if you think that is a mistake.";

/** What someone sees when they try to join, or approve a join to, an archived group. */
export function groupArchivedError(): UserVisibleError {
  return new UserVisibleError(ARCHIVED_GROUP_MESSAGE, 409);
}

/** Refuses to add anyone to an archived group. */
export function assertGroupIsActive(group: { archived_at: string | null }): void {
  if (group.archived_at !== null) throw groupArchivedError();
}

/**
 * The same refusal for a request or invitation that turned out to be gone: archiving a group deletes them. Returns when
 * the group is active, or when the class has no such group.
 */
export async function assertGroupWasNotArchived(
  adminSupabase: SupabaseClient<Database>,
  assignmentGroupId: number,
  classId: number
): Promise<void> {
  const { data: group, error } = await adminSupabase
    .from("assignment_groups")
    .select("archived_at")
    .eq("id", assignmentGroupId)
    .eq("class_id", classId)
    .maybeSingle();
  if (error) throw error;
  if (group) assertGroupIsActive(group);
}

/**
 * The same refusal for a group archived after that check. The triggers on assignment_groups_members,
 * assignment_group_invitations and assignment_group_join_request raise check_violation then.
 */
export function rethrowIfGroupArchived(error: { code?: string; message?: string }): void {
  if (error.code === "23514" && error.message?.includes("is archived")) {
    throw groupArchivedError();
  }
}
