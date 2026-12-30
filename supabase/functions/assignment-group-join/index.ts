import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { TZDate } from "npm:@date-fns/tz";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { AssignmentGroupJoinRequest } from "../_shared/FunctionTypes.d.ts";
import { enqueueSyncRepoPermissions } from "../_shared/GitHubWrapper.ts";
import {
  IllegalArgumentError,
  SecurityError,
  UserVisibleError,
  assertUserIsInCourse,
  wrapRequestHandler
} from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { groupFullMessage, parseAcceptInvitationResult } from "./groupCapacity.ts";
async function handleAssignmentGroupJoin(
  req: Request,
  scope: Sentry.Scope
): Promise<{ message: string; joined_group: boolean }> {
  const { assignment_group_id } = (await req.json()) as AssignmentGroupJoinRequest;
  scope?.setTag("function", "assignment-group-join");
  scope?.setTag("assignment_group_id", assignment_group_id.toString());
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  const { data: assignmentGroup } = await adminSupabase
    .from("assignment_groups")
    .select("*, assignments(*), classes(github_org, slug, time_zone), repositories(*)")
    .eq("id", assignment_group_id)
    .single();
  if (!assignmentGroup) {
    throw new IllegalArgumentError("Assignment group not found");
  }
  console.log(JSON.stringify(assignmentGroup, null, 2));
  const timeZone = assignmentGroup.classes.time_zone || "America/New_York";
  const groupFormationDeadline = assignmentGroup.assignments.group_formation_deadline;
  if (groupFormationDeadline && new TZDate(groupFormationDeadline, timeZone) < TZDate.tz(timeZone)) {
    throw new SecurityError("Group formation deadline has passed");
  }
  //Validate user for this course
  const { enrollment } = await assertUserIsInCourse(assignmentGroup.class_id, req.headers.get("Authorization")!);

  //Ensure not already in group
  const { data: existingMember } = await adminSupabase
    .from("assignment_groups_members")
    .select("*")
    .eq("assignment_group_id", assignment_group_id)
    .eq("profile_id", enrollment.private_profile_id);
  console.log(existingMember);
  if (existingMember && existingMember.length > 0) {
    throw new IllegalArgumentError("You are already in this group");
  }

  //Check for invitation
  const { data: invitation } = await adminSupabase
    .from("assignment_group_invitations")
    .select("*")
    .eq("invitee", enrollment.private_profile_id)
    .eq("assignment_group_id", assignment_group_id);
  if (invitation && invitation.length > 0) {
    //Invitation found, add directly to the group, as long as the group has room. Invitations are not capped when
    //they are sent (like join requests), so accepting one is where max_group_size is enforced. The RPC locks the
    //group row, re-counts members, inserts the membership and deletes the invitation in one transaction, so two
    //accepts racing for the last seat cannot both get in.
    const { data: acceptResult, error: acceptError } = await adminSupabase.rpc("accept_assignment_group_invitation", {
      p_invitation_id: invitation[0].id,
      p_profile_id: enrollment.private_profile_id
    });
    if (acceptError) {
      console.log(acceptError);
      throw new Error("Failed to add to group");
    }
    const outcome = parseAcceptInvitationResult(acceptResult);
    if (!outcome.ok) {
      switch (outcome.error) {
        case "group_full":
          throw new UserVisibleError(
            groupFullMessage(assignmentGroup.name, outcome.member_count, outcome.max_group_size),
            409
          );
        case "already_member":
          throw new IllegalArgumentError("You are already in this group");
        case "already_in_assignment_group":
          throw new UserVisibleError("You are already in a group for this assignment", 409);
        case "invitation_not_found":
          throw new IllegalArgumentError("This invitation is no longer available");
      }
    }
    //Sync repo permissions
    const { data: remaining_members, error: remaining_members_error } = await adminSupabase
      .from("assignment_groups_members")
      .select(
        "*,classes(github_org), profiles!profile_id(user_roles!user_roles_private_profile_id_fkey(users(github_username)))"
      )
      .eq("assignment_group_id", assignment_group_id);
    if (remaining_members && assignmentGroup.repositories[0]?.git_provider === "github") {
      await enqueueSyncRepoPermissions({
        class_id: assignmentGroup.class_id,
        course_slug: assignmentGroup.classes!.slug!,
        org: assignmentGroup.classes!.github_org!,
        repo: assignmentGroup.repositories[0].repository,
        githubUsernames: remaining_members
          .map((m) => m.profiles?.user_roles?.users?.github_username)
          .filter((u): u is string => !!u),
        debug_id: `assignment-group-join-${assignment_group_id}`
      });
    } else if (remaining_members_error) {
      console.log(remaining_members_error);
      throw new UserVisibleError("Failed to get remaining members");
    }
    //Deactivate any submissions for this assignment for this student
    const { error: deactivateError } = await adminSupabase
      .from("submissions")
      .update({
        is_active: false
      })
      .eq("assignment_id", assignmentGroup.assignment_id)
      .eq("is_active", true)
      .eq("profile_id", enrollment.private_profile_id);
    if (deactivateError) {
      console.log(deactivateError);
      throw new Error("Failed to deactivate submissions");
    }
    return {
      joined_group: true,
      message: `Joined group ${assignmentGroup.name}`
    };
  } else {
    //Ensure no join requests
    const { data: joinRequest } = await adminSupabase
      .from("assignment_group_join_request")
      .select("*")
      .eq("assignment_group_id", assignment_group_id)
      .eq("profile_id", enrollment.private_profile_id)
      .eq("status", "pending");
    if (joinRequest && joinRequest.length > 0) {
      throw new IllegalArgumentError(
        "You have already requested to join this group. Please wait for approval from a group members."
      );
    }
    //Create join request
    const { error: createError } = await adminSupabase.from("assignment_group_join_request").insert({
      assignment_group_id,
      profile_id: enrollment.private_profile_id,
      class_id: assignmentGroup.class_id,
      assignment_id: assignmentGroup.assignment_id,
      status: "pending"
    });
    if (createError) {
      console.log(createError);
      throw new Error("Failed to create join request");
    }
    return {
      joined_group: false,
      message: `Requested to join group ${assignmentGroup.name}. Please wait for approval from a current member of the group.`
    };
  }
}

Deno.serve((req) => {
  return wrapRequestHandler(req, handleAssignmentGroupJoin);
});
