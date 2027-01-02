import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { AssignmentGroupInstructorMoveStudentRequest } from "../_shared/FunctionTypes.d.ts";
import { IllegalArgumentError, SecurityError } from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";

export type MoveStudentDeps = {
  /** The calling instructor's client. The move runs as them, so the database checks and records who did it. */
  supabase: SupabaseClient<Database>;
  /** Only looks up which assignment the groups belong to. */
  adminSupabase: SupabaseClient<Database>;
};

/**
 * Moves a student out of `old_assignment_group_id` (if any) and into `new_assignment_group_id` (if any).
 *
 * instructor_move_student_between_groups does the move in one transaction: membership, repository access, and
 * archiving or deleting a group left empty. If it fails, nothing has changed. The checks here only give the specific
 * messages callers already get; the database repeats them.
 */
export async function moveStudentBetweenGroups(
  {
    new_assignment_group_id,
    old_assignment_group_id,
    profile_id,
    class_id
  }: AssignmentGroupInstructorMoveStudentRequest,
  { supabase, adminSupabase }: MoveStudentDeps
): Promise<void> {
  const groupIds = [old_assignment_group_id, new_assignment_group_id].filter((id): id is number => id != null);
  // From no group to no group.
  if (groupIds.length === 0) return;
  if (old_assignment_group_id === new_assignment_group_id) {
    throw new IllegalArgumentError("Student is already in that group");
  }

  // The admin client bypasses RLS, so the class filter keeps another class's groups out.
  const { data: groups, error: groupsError } = await adminSupabase
    .from("assignment_groups")
    .select("id, assignment_id, archived_at")
    .eq("class_id", class_id)
    .in("id", groupIds);
  if (groupsError) {
    console.error(groupsError);
    throw new Error("Failed to look up the groups");
  }
  const oldGroup = groups.find((g) => g.id === old_assignment_group_id);
  const newGroup = groups.find((g) => g.id === new_assignment_group_id);
  if (new_assignment_group_id != null && !newGroup) throw new IllegalArgumentError("New group not found");
  if (old_assignment_group_id != null && !oldGroup) throw new IllegalArgumentError("Student not in group");
  if (oldGroup && newGroup && oldGroup.assignment_id !== newGroup.assignment_id) {
    throw new IllegalArgumentError("New group belongs to a different assignment");
  }
  if (groups.some((g) => g.archived_at !== null)) {
    throw new IllegalArgumentError("That group is archived, so its members can't change");
  }

  const { error } = await supabase.rpc("instructor_move_student_between_groups", {
    p_class_id: class_id,
    p_assignment_id: (newGroup ?? oldGroup)!.assignment_id,
    p_profile_id: profile_id,
    p_old_group_id: old_assignment_group_id ?? null,
    p_new_group_id: new_assignment_group_id ?? null
  });
  if (!error) return;
  console.error(error);
  switch (error.code) {
    case "42501": // insufficient_privilege
      throw new SecurityError("Only instructors can move students between groups");
    case "22023": // invalid_parameter_value: raised with a message for the instructor
      throw new IllegalArgumentError(error.message);
    case "23505": // unique_violation: one membership per assignment
      throw new IllegalArgumentError("Student is already in another group for this assignment");
    case "23514": // check_violation: archived after the check above
      if (error.message.includes("is archived")) {
        throw new IllegalArgumentError("That group is archived, so its members can't change");
      }
  }
  throw new Error("Failed to move student");
}
