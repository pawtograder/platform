import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { TZDate } from "npm:@date-fns/tz";
import { enqueueSyncRepoPermissions } from "../_shared/GitHubWrapper.ts";
import {
  IllegalArgumentError,
  SecurityError,
  assertUserIsInCourse,
  wrapRequestHandler
} from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
async function handleAssignmentGroupLeave(req: Request, scope: Sentry.Scope): Promise<{ message: string }> {
  const { assignment_id } = (await req.json()) as { assignment_id: number };
  scope?.setTag("function", "assignment-group-leave");
  scope?.setTag("assignment_id", assignment_id.toString());
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  const { data: assignment } = await adminSupabase
    .from("assignments")
    .select("*, classes(time_zone)")
    .eq("id", assignment_id)
    .single();
  if (!assignment) {
    throw new IllegalArgumentError("Assignment not found");
  }
  const timeZone = assignment.classes.time_zone || "America/New_York";
  const groupFormationDeadline = assignment.group_formation_deadline;
  if (groupFormationDeadline && new TZDate(groupFormationDeadline, timeZone) < TZDate.tz(timeZone)) {
    throw new SecurityError("Group formation deadline has passed");
  }
  const { enrollment } = await assertUserIsInCourse(assignment.class_id, req.headers.get("Authorization")!);

  const { data: membership } = await adminSupabase
    .from("assignment_groups_members")
    .select("*, assignments(slug), classes(*), assignment_groups(*, repositories(*))")
    .eq("assignment_id", assignment_id)
    .eq("profile_id", enrollment.private_profile_id)
    .single();
  if (!membership) {
    throw new IllegalArgumentError("You are not a member of any group for this assignment");
  }

  if (assignment.git_provider === "forgejo") {
    // Membership removal, readiness, and archive queueing must commit together.
    // function-grants: service-role
    const { data: removed, error } = await adminSupabase.rpc("leave_forgejo_assignment_group", {
      p_membership_id: membership.id
    });
    if (error) {
      console.error(error);
      throw new Error("Failed to remove member from group");
    }
    if (!removed) {
      throw new IllegalArgumentError("You are not a member of any group for this assignment");
    }
    return { message: "You have left the group" };
  }

  // Atomically remove the member and, if the group is now empty, mark its GitHub repository
  // unready and enqueue archival in the same transaction so a concurrent assignment-group-join
  // can never race between readiness update and archive enqueue.
  // function-grants: service-role
  const { data: leaveResultRaw, error: leaveError } = await adminSupabase.rpc("leave_github_assignment_group", {
    p_membership_id: membership.id
  });
  if (leaveError) {
    console.error(leaveError);
    throw new Error("Failed to remove member from group");
  }
  const leaveResult = (leaveResultRaw ?? { removed: false, archived: false }) as {
    removed?: boolean;
    archived?: boolean;
  };
  if (!leaveResult.removed) {
    throw new IllegalArgumentError("You are not a member of any group for this assignment");
  }
  if (leaveResult.archived) {
    return { message: "You have left the group" };
  }

  // Remaining members exist: sync GitHub repository permissions for the remaining group members.
  const { data: remaining_members, error: remaining_members_error } = await adminSupabase
    .from("assignment_groups_members")
    .select("*, profiles!profile_id(user_roles!user_roles_private_profile_id_fkey(users(github_username)))")
    .eq("assignment_group_id", membership!.assignment_group_id);
  if (remaining_members_error) {
    console.error(remaining_members_error);
    throw new Error("Failed to get remaining members");
  }
  if (!remaining_members) {
    throw new Error("Failed to get remaining members");
  }
  const repository = membership.assignment_groups!.repositories[0];
  if (repository?.git_provider === "github" && remaining_members.length > 0) {
    // Preserve and normalize the stored repository owner/name from `repository.repository`
    // (trimming spaces around `/`, matching `enqueue_sync_repo_permissions_for_repo`) so a later
    // change to `classes.github_org` or legacy `Org / repo` spacing never misroutes the sync.
    const trimmedRepo = repository.repository.trim();
    const slashIdx = trimmedRepo.indexOf("/");
    const syncOrg =
      slashIdx > 0 ? trimmedRepo.slice(0, slashIdx).trim() : (membership.classes!.github_org ?? "").trim();
    const syncRepo = slashIdx > 0 ? trimmedRepo.slice(slashIdx + 1).trim() : trimmedRepo;
    if (syncOrg && syncRepo && !syncRepo.includes("/")) {
      await enqueueSyncRepoPermissions({
        class_id: membership.class_id,
        course_slug: membership.classes!.slug!,
        org: syncOrg,
        repo: syncRepo,
        githubUsernames: remaining_members
          .map((m) => m.profiles?.user_roles?.users?.github_username)
          .filter((u): u is string => !!u),
        debug_id: `assignment-group-leave-${membership.assignment_group_id}`
      });
    }
  }
  return {
    message: "You have left the group"
  };
}
Deno.serve((req) => {
  return wrapRequestHandler(req, handleAssignmentGroupLeave);
});
