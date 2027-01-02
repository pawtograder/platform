import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { TZDate } from "npm:@date-fns/tz";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { AssignmentGroupJoinRequest } from "../_shared/FunctionTypes.d.ts";
import {
  assertGroupIsActive,
  assertGroupWasNotArchived,
  groupArchivedError,
  rethrowIfGroupArchived
} from "../_shared/archivedGroups.ts";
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
export async function handleAssignmentGroupJoin(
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
  const { data: assignmentGroup, error: groupError } = await adminSupabase
    .from("assignment_groups")
    .select("*, assignments(*), classes(github_org, slug, time_zone), repositories(*)")
    .eq("id", assignment_group_id)
    .maybeSingle();
  if (groupError) {
    console.error(groupError);
    throw new Error("Failed to get assignment group");
  }
  if (!assignmentGroup) {
    throw new IllegalArgumentError("Assignment group not found");
  }
  console.log(JSON.stringify(assignmentGroup, null, 2));
  //Validate user for this course
  const { enrollment } = await assertUserIsInCourse(assignmentGroup.class_id, req.headers.get("Authorization")!);
  // Before the deadline, so that an archived group is refused in the same way whenever it is asked for.
  assertGroupIsActive(assignmentGroup);
  const timeZone = assignmentGroup.classes.time_zone || "America/New_York";
  const groupFormationDeadline = assignmentGroup.assignments.group_formation_deadline;
  if (groupFormationDeadline && new TZDate(groupFormationDeadline, timeZone) < TZDate.tz(timeZone)) {
    throw new SecurityError("Group formation deadline has passed");
  }

  //Ensure not already in group
  const { data: existingMember, error: existingMemberError } = await adminSupabase
    .from("assignment_groups_members")
    .select("*")
    .eq("assignment_group_id", assignment_group_id)
    .eq("profile_id", enrollment.private_profile_id);
  if (existingMemberError) {
    console.error(existingMemberError);
    throw new Error("Failed to get group membership");
  }
  console.log(existingMember);
  if (existingMember.length > 0) {
    throw new IllegalArgumentError("You are already in this group");
  }

  //Check for invitation
  const { data: invitation, error: invitationError } = await adminSupabase
    .from("assignment_group_invitations")
    .select("*")
    .eq("invitee", enrollment.private_profile_id)
    .eq("assignment_group_id", assignment_group_id);
  // Without this, a failed read would look like no invitation, and make a join request instead.
  if (invitationError) {
    console.error(invitationError);
    throw new Error("Failed to get invitations");
  }
  if (invitation.length > 0) {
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
      rethrowIfGroupArchived(acceptError);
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
        case "group_archived":
          throw groupArchivedError();
        case "invitation_not_found":
          await assertGroupWasNotArchived(adminSupabase, assignment_group_id, assignmentGroup.class_id);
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
    return {
      joined_group: true,
      message: `Joined group ${assignmentGroup.name}`
    };
  } else {
    //Ensure no join requests
    const { data: joinRequest, error: joinRequestError } = await adminSupabase
      .from("assignment_group_join_request")
      .select("*")
      .eq("assignment_group_id", assignment_group_id)
      .eq("profile_id", enrollment.private_profile_id)
      .eq("status", "pending");
    if (joinRequestError) {
      console.error(joinRequestError);
      throw new Error("Failed to get pending join requests");
    }
    if (joinRequest.length > 0) {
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
      rethrowIfGroupArchived(createError);
      throw new Error("Failed to create join request");
    }
    return {
      joined_group: false,
      message: `Requested to join group ${assignmentGroup.name}. Please wait for approval from a current member of the group.`
    };
  }
}

// Imported by tests, which call the handler directly.
if (import.meta.main) {
  Deno.serve((req) => {
    return wrapRequestHandler(req, handleAssignmentGroupJoin);
  });
}
