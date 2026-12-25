import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { TZDate } from "npm:@date-fns/tz";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { AssignmentGroupJoinRequest } from "../_shared/FunctionTypes.d.ts";
import {
  IllegalArgumentError,
  SecurityError,
  UserVisibleError,
  assertUserIsInCourse,
  wrapRequestHandler
} from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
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
    //Invitation found, add directly to the group
    const { error } = await adminSupabase.from("assignment_groups_members").insert({
      assignment_group_id,
      profile_id: enrollment.private_profile_id,
      assignment_id: assignmentGroup.assignment_id,
      class_id: assignmentGroup.class_id,
      added_by: invitation[0].inviter
    });
    if (error) {
      console.log(error);
      throw new Error("Failed to add to group");
    }
    //Delete invitation
    const { error: deleteError } = await adminSupabase
      .from("assignment_group_invitations")
      .delete()
      .eq("id", invitation[0].id);
    if (deleteError) {
      console.log(deleteError);
      throw new Error("Failed to delete invitation");
    }
    // Complete all membership-related database updates (including deactivating the student's
    // individual submissions) BEFORE best-effort repository provisioning/permission enqueue so a
    // transient repository-setup error never aborts submission deactivation or reports a failed
    // join after membership and invitation consumption have already committed.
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

    // Re-read the repository row AFTER inserting into assignment_groups_members (which takes
    // FOR KEY SHARE on assignment_groups, linearizing with leave_github_assignment_group's
    // FOR UPDATE lock). The membership trigger already isolates provisioning failures for the
    // reconciler, so handle repository setup errors here without rolling back / failing the join.
    try {
      if (assignmentGroup.repositories[0]?.git_provider === "github") {
        const { data: latestRepo, error: latestRepoError } = await adminSupabase
          .from("repositories")
          .select("id, repository, is_github_ready, git_provider, archive_generation, synced_repo_sha")
          .eq("id", assignmentGroup.repositories[0].id)
          .maybeSingle();
        if (latestRepoError) {
          console.error("Failed to re-read group repository state on group join:", latestRepoError);
          Sentry.captureException(latestRepoError, scope);
        }
        const groupRepo = latestRepo ?? {
          ...assignmentGroup.repositories[0],
          synced_repo_sha: null
        };
        const isArchivedIncarnation =
          !groupRepo.is_github_ready && (groupRepo.archive_generation ?? 0) > 0 && groupRepo.synced_repo_sha === null;
        if (isArchivedIncarnation) {
          // Best-effort retry of `ensure_group_repo_creation_if_archived` in case the membership
          // insert trigger's isolated block hit a transient error. `trg_reprovision_archived_github_group_repo_on_member_add`
          // already durably enqueued a transactional `sync_repo_permissions` job (for archived,
          // provisioning, and ready repositories alike), so no duplicate permission enqueue is needed.
          // function-grants: service-role
          const { error: enqueueCreateError } = await adminSupabase.rpc("ensure_group_repo_creation_if_archived", {
            p_repository_id: groupRepo.id
          });
          if (enqueueCreateError) {
            console.error("Failed to re-enqueue repository creation on group join:", enqueueCreateError);
            Sentry.captureException(enqueueCreateError, scope);
          }
        }
      }
    } catch (repoSetupError) {
      console.error("Joined group but failed to schedule repository sync/reprovisioning:", repoSetupError);
      Sentry.captureException(repoSetupError, scope);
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
