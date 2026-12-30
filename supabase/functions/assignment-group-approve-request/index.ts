import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { TZDate } from "npm:@date-fns/tz";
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
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { groupFullForApprovalMessage, parseApproveJoinRequestResult } from "../assignment-group-join/groupCapacity.ts";

const joinRequestGoneError = () =>
  new UserVisibleError("This join request no longer exists. Reload the page to see the current requests.", 404);

export async function handleAssignmentGroupApproveRequest(
  req: Request,
  scope: Sentry.Scope
): Promise<{ message: string }> {
  // assignment_group_id only says which group a request that is gone was for. Older clients don't send it.
  const { join_request_id, course_id, assignment_group_id } = (await req.json()) as {
    join_request_id: number;
    course_id: number;
    assignment_group_id?: number;
  };
  scope?.setTag("function", "assignment-group-approve-request");
  scope?.setTag("join_request_id", join_request_id.toString());
  scope?.setTag("course_id", course_id.toString());
  const { enrollment } = await assertUserIsInCourse(course_id, req.headers.get("Authorization") || "");

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  const { data, error } = await adminSupabase
    .from("assignment_group_join_request")
    .select("*, assignment_groups(*, assignments(*), classes(github_org, slug), repositories(*))")
    .eq("id", join_request_id)
    .eq("assignment_groups.class_id", course_id)
    .maybeSingle();
  if (error) {
    console.error(error);
    throw new Error("Failed to get join request");
  }
  // The class filter is on the embedded group, so a request of another class comes back without one.
  if (!data?.assignment_groups) {
    if (!data && assignment_group_id) await assertGroupWasNotArchived(adminSupabase, assignment_group_id, course_id);
    throw joinRequestGoneError();
  }
  // Before the membership check: an archived group has no members, so that would fail first with a vaguer error.
  assertGroupIsActive(data.assignment_groups);
  const timeZone = enrollment.classes.time_zone || "America/New_York";
  const groupFormationDeadline = data.assignment_groups.assignments.group_formation_deadline;
  if (groupFormationDeadline && new TZDate(groupFormationDeadline, timeZone) < TZDate.tz(timeZone)) {
    //TODO timezones
    throw new SecurityError("Group formation deadline has passed");
  }
  // The RPC locks the group row (the same lock invitation accepts take), then the join request, then checks that
  // the approver is a member, that the request is still pending and that the group has room under
  // max_group_size, and inserts the member and marks the request approved in one transaction. A concurrent
  // approval or invitation accept for the last seat therefore cannot push the group past max_group_size.
  const { data: approveResult, error: approveError } = await adminSupabase.rpc(
    "approve_assignment_group_join_request",
    {
      p_join_request_id: join_request_id,
      p_class_id: course_id,
      p_decision_maker: enrollment.private_profile_id
    }
  );
  if (approveError) {
    console.log(approveError);
    rethrowIfGroupArchived(approveError);
    throw new Error("Failed to add user to group");
  }
  const outcome = parseApproveJoinRequestResult(approveResult);
  if (!outcome.ok) {
    switch (outcome.error) {
      case "group_full":
        throw new UserVisibleError(
          groupFullForApprovalMessage(data.assignment_groups.name, outcome.member_count, outcome.max_group_size),
          409
        );
      case "not_group_member":
        throw new SecurityError("You are not a member of this group");
      case "already_member":
        throw new IllegalArgumentError("This student is already in the group");
      case "already_in_assignment_group":
        throw new UserVisibleError("This student is already in another group for this assignment", 409);
      case "join_request_not_pending":
        throw new IllegalArgumentError(`This join request was already ${outcome.status}`);
      case "group_archived":
        throw groupArchivedError();
      case "join_request_not_found":
        await assertGroupWasNotArchived(adminSupabase, data.assignment_groups.id, course_id);
        throw joinRequestGoneError();
    }
  }

  //Sync repo permissions so the newly-approved member gets write access to the group's repo.
  //Mirrors the invitation-accept path in assignment-group-join. Without this, students who join
  //via request-and-approval are added to the group but never granted access to the group repo.
  //Best-effort: the approval (member insert, request status) has already
  //committed, so a failure here must NOT fail the request — surfacing an error would report a false
  //failure for a committed approval and a retry could hit the full-group / duplicate-member paths.
  //Log it instead; the worker's other sync paths (and the org-confirm re-sync) reconcile later.
  const group = data.assignment_groups;
  const groupRepo = group.repositories?.[0];
  const repository = groupRepo?.repository;
  // The permission sync acts on GitHub, where a same-named repo may belong to someone else.
  if (group.classes?.github_org && repository && groupRepo.git_provider === "github") {
    try {
      const { data: members, error: members_error } = await adminSupabase
        .from("assignment_groups_members")
        .select("profiles!profile_id(user_roles!user_roles_private_profile_id_fkey(users(github_username)))")
        .eq("assignment_group_id", group.id);
      if (members_error) {
        throw members_error;
      }
      await enqueueSyncRepoPermissions({
        class_id: course_id,
        course_slug: group.classes.slug!,
        org: group.classes.github_org,
        repo: repository,
        githubUsernames: members
          .map((m) => m.profiles?.user_roles?.users?.github_username)
          .filter((u): u is string => !!u),
        debug_id: `approve-request-${group.id}`
      });
    } catch (syncError) {
      console.error("Failed to enqueue repo permission sync after group approval:", syncError);
      Sentry.captureException(syncError, scope);
    }
  }

  return {
    message: `Join request approved for group ${data.assignment_groups.name}`
  };
}
// Imported by tests, which call the handler directly.
if (import.meta.main) {
  Deno.serve((req) => {
    return wrapRequestHandler(req, handleAssignmentGroupApproveRequest);
  });
}
