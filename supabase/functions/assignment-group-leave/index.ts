import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { TZDate } from "npm:@date-fns/tz";
import {
  IllegalArgumentError,
  SecurityError,
  assertUserIsInCourse,
  wrapRequestHandler
} from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { leaveAssignmentGroupMembership } from "./leaveGroup.ts";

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
    .select("id")
    .eq("assignment_id", assignment_id)
    .eq("profile_id", enrollment.private_profile_id)
    .single();
  if (!membership) {
    throw new IllegalArgumentError("You are not a member of any group for this assignment");
  }

  await leaveAssignmentGroupMembership(adminSupabase, assignment.git_provider, membership.id);
  return {
    message: "You have left the group"
  };
}
Deno.serve((req) => {
  return wrapRequestHandler(req, handleAssignmentGroupLeave);
});
