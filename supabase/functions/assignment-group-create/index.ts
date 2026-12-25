import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { TZDate } from "npm:@date-fns/tz";
import { AssignmentGroupCreateRequest } from "../_shared/FunctionTypes.d.ts";
import { IllegalArgumentError, SecurityError, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { sanitizeRepoNameComponent } from "../_shared/repoNames.ts";
import { assignmentProvisionsRepositories } from "../_shared/repoCreationStrategy.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

async function createAutograderGroup(req: Request, scope: Sentry.Scope): Promise<{ message: string }> {
  //Get the user
  const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS,
    global: {
      headers: { Authorization: req.headers.get("Authorization")! }
    }
  });
  const { course_id, assignment_id, name, invitees: rawInvitees } = (await req.json()) as AssignmentGroupCreateRequest;
  const invitees = [...new Set(rawInvitees)];
  scope?.setTag("function", "assignment-group-create");
  scope?.setTag("course_id", course_id.toString());
  scope?.setTag("assignment_id", assignment_id.toString());
  // No group name tag: students choose group names, which can contain their names (the privacy
  // classification marks assignment_groups.name free_text). Sentry events carry IDs only.
  scope?.setTag("invitees", invitees.join(","));
  const trimmedName = name.trim();
  if (trimmedName.length === 0) {
    throw new IllegalArgumentError("Group name cannot be empty");
  }
  //Valid group names are alphanumeric, hyphens, or underscore, max 36 characters
  if (!/^[a-zA-Z0-9_-]{1,36}$/.test(trimmedName)) {
    throw new IllegalArgumentError(
      "Group name must consist only of letters, numbers, hyphens, or underscores, and be 36 characters or fewer"
    );
  }
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) {
    throw new SecurityError("User not found");
  }
  //Validate that the user is in the course
  const { data: profile } = await supabase
    .from("user_roles")
    .select("*, classes(*), users(github_username)")
    .eq("user_id", user.id)
    .eq("role", "student")
    .eq("class_id", course_id)
    .single();
  if (!profile) {
    throw new SecurityError("User not found");
  }
  const profile_id = profile.private_profile_id;
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  //Validate that the user does not have an open group request for this assignment
  const { data: pendingGroupRequest } = await adminSupabase
    .from("assignment_group_join_request")
    .select("*")
    .eq("profile_id", profile_id)
    .eq("assignment_id", assignment_id)
    .eq("status", "pending");
  if (pendingGroupRequest && pendingGroupRequest.length > 0) {
    throw new IllegalArgumentError("You already have a pending group request for this assignment");
  }
  scope.setTag("pending_group_request", pendingGroupRequest ? "true" : "false");

  //Validate that the user is not in a group for this assignment
  const { data: existingAssignmentGroup } = await adminSupabase
    .from("assignment_groups_members")
    .select("*")
    .eq("assignment_id", assignment_id)
    .eq("profile_id", profile_id);
  if (existingAssignmentGroup && existingAssignmentGroup.length > 0) {
    throw new IllegalArgumentError("You are already in a group for this assignment");
  }

  //Validate that the group has a unique name for this assignment
  const { data: existingAssignmentGroupWithSameName } = await adminSupabase
    .from("assignment_groups")
    .select("*")
    .eq("assignment_id", assignment_id)
    .eq("name", trimmedName);
  if (existingAssignmentGroupWithSameName && existingAssignmentGroupWithSameName.length > 0) {
    scope.setTag("existing_group_id", existingAssignmentGroupWithSameName[0].id.toString());
    throw new IllegalArgumentError("A group with this name already exists for this assignment");
  }

  if (invitees.length > 0) {
    const { data: inviteeEnrollments, error: inviteeEnrollmentsError } = await adminSupabase
      .from("user_roles")
      .select("private_profile_id")
      .eq("class_id", course_id)
      .eq("role", "student")
      .in("private_profile_id", invitees);
    if (inviteeEnrollmentsError) {
      console.error(inviteeEnrollmentsError);
      Sentry.captureException(inviteeEnrollmentsError, scope);
      const err = inviteeEnrollmentsError as { message?: string; details?: string; hint?: string; code?: string };
      const parts = [err.message, err.details, err.hint, err.code].filter(Boolean);
      throw new UserVisibleError(`Could not verify invitee enrollments for this course. ${parts.join(" — ")}`);
    }
    const enrolled = new Set((inviteeEnrollments ?? []).map((r) => r.private_profile_id));
    if (enrolled.size !== invitees.length) {
      throw new IllegalArgumentError(
        "Every invited student must be enrolled in this course. Remove anyone who is not on the class roster, or ask them to enroll first."
      );
    }

    const { data: inviteesInGroups, error: inviteesInGroupsError } = await adminSupabase
      .from("assignment_groups_members")
      .select("profile_id")
      .eq("assignment_id", assignment_id)
      .in("profile_id", invitees);
    if (inviteesInGroupsError) {
      console.error(inviteesInGroupsError);
      Sentry.captureException(inviteesInGroupsError, scope);
      const err = inviteesInGroupsError as { message?: string; details?: string; hint?: string; code?: string };
      const parts = [err.message, err.details, err.hint, err.code].filter(Boolean);
      throw new UserVisibleError(`Could not verify whether invitees are already in groups. ${parts.join(" — ")}`);
    }
    if (inviteesInGroups && inviteesInGroups.length > 0) {
      throw new IllegalArgumentError(
        "One or more students you invited are already in a group for this assignment. They must leave that group before they can join yours."
      );
    }
  }

  const { data: assignment } = await adminSupabase.from("assignments").select("*").eq("id", assignment_id).single();
  if (!assignment) {
    throw new IllegalArgumentError("Assignment not found");
  }

  //Neither the name rules below nor the repo enqueue further down apply to an assignment that never provisions a
  //repository. Mirrors the repo_mode exemption in validate_assignment_group_name().
  const providesRepositories = assignmentProvisionsRepositories(assignment.repo_mode);
  if (providesRepositories) {
    if (!/[a-zA-Z0-9]/.test(trimmedName)) {
      throw new IllegalArgumentError("Group name must contain at least one letter or number");
    }
    //Two different names can still collide once sanitized for GitHub (e.g. "Team-One" and "Team--One" both become
    //"Team-One"), and the two groups would then fight over the same repository name
    const sanitizedName = sanitizeRepoNameComponent(trimmedName).toLowerCase();
    const { data: assignmentGroups, error: assignmentGroupsError } = await adminSupabase
      .from("assignment_groups")
      .select("id, name")
      .eq("assignment_id", assignment_id);
    if (assignmentGroupsError) {
      console.error(assignmentGroupsError);
      Sentry.captureException(assignmentGroupsError, scope);
      throw new UserVisibleError(
        "We could not check the group name against the other groups for this assignment. Try again in a moment."
      );
    }
    const conflictingGroup = (assignmentGroups ?? []).find(
      //Names stored before this validation existed may sanitize to nothing (which throws); they cannot collide with a
      //name that has at least one letter or number, so skip them
      (group) => /[a-zA-Z0-9]/.test(group.name) && sanitizeRepoNameComponent(group.name).toLowerCase() === sanitizedName
    );
    if (conflictingGroup) {
      scope.setTag("existing_group_id", conflictingGroup.id.toString());
      throw new IllegalArgumentError(
        `Group name is too similar to the existing group "${conflictingGroup.name}": both become "${sanitizedName}" once normalized for GitHub. Choose a more distinct name.`
      );
    }
  }
  const timeZone = profile.classes.time_zone || "America/New_York";
  const groupFormationDeadline = assignment.group_formation_deadline;
  scope.setTag("group_formation_deadline", groupFormationDeadline?.toString() || "unknown");
  if (groupFormationDeadline && new TZDate(groupFormationDeadline, timeZone) < TZDate.tz(timeZone)) {
    throw new SecurityError("Group formation deadline has passed");
  }
  //Create a new group
  const { data: newGroup, error: newGroupError } = await adminSupabase
    .from("assignment_groups")
    .insert({
      name: trimmedName,
      assignment_id: assignment_id,
      class_id: course_id
    })
    .select("id")
    .single();
  scope.setTag("new_group_id", newGroup?.id?.toString() || "unknown");
  if (newGroupError) {
    console.error(newGroupError);
    Sentry.captureException(newGroupError, scope);
    if (newGroupError.code === "23505") {
      throw new IllegalArgumentError(
        "That group name was just taken by someone else. Choose a different name and try again."
      );
    }
    throw new UserVisibleError(
      "We could not create the group in the database. Try again in a moment, or contact your instructor if this keeps happening."
    );
  }
  //Enroll the user in the group
  const { error: enrollmentError } = await adminSupabase.from("assignment_groups_members").insert({
    assignment_group_id: newGroup.id,
    profile_id: profile_id,
    assignment_id: assignment_id,
    class_id: course_id,
    added_by: profile_id
  });
  if (enrollmentError) {
    console.error(enrollmentError);
    Sentry.captureException(enrollmentError, scope);
    if (enrollmentError.code === "23505") {
      throw new IllegalArgumentError("You are already in a group for this assignment.");
    }
    throw new UserVisibleError(
      "We could not add you to the new group. Try again, or contact your instructor if this keeps happening."
    );
  }
  //Add the invitees to the group
  const { error: inviteesError } = await adminSupabase.from("assignment_group_invitations").insert(
    invitees.map((invitee) => ({
      assignment_group_id: newGroup.id,
      invitee: invitee,
      inviter: profile_id,
      class_id: course_id
    }))
  );
  if (inviteesError) {
    console.error(inviteesError);
    Sentry.captureException(inviteesError, scope);
    if (inviteesError.code === "23505") {
      throw new IllegalArgumentError(
        "Could not invite one or more students: they may already have a pending invitation for this group, or there is a duplicate in your selection."
      );
    }
    throw new UserVisibleError(
      "We could not send one or more invitations. Ask each classmate to confirm they are not already in another group for this assignment, then try again."
    );
  }
  console.log(
    `Created group ${newGroup.id} for ${trimmedName} in assignment ${assignment_id}, initial member ${profile_id}, invitations sent to ${invitees.join(", ")}`
  );
  //Deactivate any individual submissions for this assignment for this student
  const { error: deactivateError } = await adminSupabase
    .from("submissions")
    .update({
      is_active: false
    })
    .eq("assignment_id", assignment_id)
    .eq("is_active", true)
    .eq("profile_id", profile_id);
  if (deactivateError) {
    console.error(deactivateError);
    Sentry.captureException(deactivateError, scope);
    throw new UserVisibleError(
      "Your group was created, but we could not update your earlier submissions. Contact your instructor so they can fix your account state."
    );
  }

  //Enqueue async repo creation for the group, unless this assignment never provisions one
  if (providesRepositories) {
    //Sanitize the group-name component the same way every other repo-name derivation does, or this group's repository
    //is named differently here than in github-user-sync and assignment-create-all-repos
    const repoName = `${profile.classes!.slug}-${assignment.slug}-group-${sanitizeRepoNameComponent(trimmedName)}`;
    scope.setTag("repo_name", repoName);
    scope.setTag("repo_org", profile.classes!.github_org!);

    // Gather GitHub usernames for all current members
    const githubUsernames = profile.users.github_username ? [profile.users.github_username] : [];

    // For GitHub assignments, serialize repository row insertion with `leave_github_assignment_group`
    // and `assignment_groups_members` inserts via `insert_github_group_repository_if_member`
    // (`assignments FOR SHARE` -> `assignment_groups FOR UPDATE`). If the creator already left
    // after invitations were sent, `p_park_if_empty: true` durably parks an inert `archive_generation = 1`
    // row without enqueueing creation while empty, so any invitee who joins later automatically
    // triggers `trg_reprovision_archived_github_group_repo_on_member_add`.
    if (assignment.git_provider === "github") {
      const { data: insertedRows, error: insertRepoError } = await adminSupabase.rpc(
        "insert_github_group_repository_if_member",
        {
          p_class_id: assignment.class_id!,
          p_assignment_id: assignment.id,
          p_assignment_group_id: newGroup.id,
          p_profile_id: profile_id,
          p_repository: `${profile.classes!.github_org!}/${repoName}`,
          ...(assignment.latest_template_sha ? { p_synced_handout_sha: assignment.latest_template_sha } : {}),
          p_park_if_empty: true
        }
      );
      if (insertRepoError) {
        console.error(insertRepoError);
        Sentry.captureException(insertRepoError, scope);
        throw new UserVisibleError(
          "Your group was created, but we could not start creating the team GitHub repository. Your instructor may need to check the course GitHub connection or template repository. You can still try again from the assignment page in a few minutes."
        );
      }
      if (!insertedRows || insertedRows.length === 0) {
        console.log(`Skipping repo creation enqueue for group ${newGroup.id}: group has no remaining members (parked)`);
        return {
          message: `Group #${newGroup.id} created successfully`
        };
      }
      if (!insertedRows[0].inserted) {
        // Another concurrent creator (e.g., `github-user-sync` or `autograder-create-repos-for-student`)
        // already inserted and owns provisioning for this group's repository. Enqueue a durable
        // permission sync for the existing row so the newly created group's members are guaranteed
        // access even if the winning creator does not run a collaborator sync after marking ready.
        // function-grants: service-role
        const { error: permSyncError } = await adminSupabase.rpc("enqueue_sync_repo_permissions_for_repo", {
          p_repo_id: insertedRows[0].id
        });
        if (permSyncError) {
          console.error(
            `Failed to enqueue permission sync for concurrently created repo ${insertedRows[0].id}:`,
            permSyncError
          );
          Sentry.captureException(permSyncError, scope);
        }
        console.log(
          `Skipping duplicate repo creation enqueue for group ${newGroup.id}: repo ${insertedRows[0].id} already owned by concurrent creator`
        );
        return {
          message: `Group #${newGroup.id} created successfully`
        };
      }
    }

    // Enqueue the repo creation (this will reuse the repository record inserted above and enqueue the GitHub operations)
    const { data: messageId, error: enqueueError } = await adminSupabase.rpc("enqueue_github_create_repo", {
      p_class_id: assignment.class_id!,
      p_org: profile.classes!.github_org!,
      p_repo_name: repoName,
      p_template_repo: assignment.template_repo!,
      p_course_slug: profile.classes!.slug!,
      p_github_usernames: githubUsernames,
      p_is_template_repo: false,
      p_debug_id: `group-create-${newGroup.id}`,
      p_assignment_id: assignment.id,
      p_profile_id: undefined, // Group repos don't have a profile_id
      p_assignment_group_id: newGroup.id,
      p_latest_template_sha: assignment.latest_template_sha ?? undefined
    });

    if (enqueueError) {
      console.error(enqueueError);
      Sentry.captureException(enqueueError, scope);
      throw new UserVisibleError(
        "Your group was created, but we could not start creating the team GitHub repository. Your instructor may need to check the course GitHub connection or template repository. You can still try again from the assignment page in a few minutes."
      );
    }

    console.log(`Enqueued repo creation for group ${newGroup.id}, message ID: ${messageId}`);
  }
  return {
    message: `Group #${newGroup.id} created successfully`
  };
}

Deno.serve((req) => {
  return wrapRequestHandler(req, createAutograderGroup);
});
