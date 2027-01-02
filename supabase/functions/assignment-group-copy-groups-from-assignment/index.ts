import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { AssignmentGroupCopyGroupsFromAssignmentRequest } from "../_shared/FunctionTypes.d.ts";
import {
  IllegalArgumentError,
  SecurityError,
  assertUserIsInstructor,
  wrapRequestHandler
} from "../_shared/HandlerUtils.ts";

async function copyGroupsFromAssignment(req: Request, scope: Sentry.Scope): Promise<void> {
  const { source_assignment_id, class_id, target_assignment_id } =
    (await req.json()) as AssignmentGroupCopyGroupsFromAssignmentRequest;
  scope?.setTag("function", "assignment-group-copy-groups-from-assignment");
  scope?.setTag("source_assignment_id", source_assignment_id.toString());
  scope?.setTag("class_id", class_id.toString());
  scope?.setTag("target_assignment_id", target_assignment_id.toString());
  const { supabase } = await assertUserIsInstructor(class_id, req.headers.get("Authorization")!);

  // As the caller, not the service role: the function checks their capability and records them on the memberships.
  const { error } = await supabase.rpc("copy_groups_from_assignment", {
    p_class_id: class_id,
    p_source_assignment_id: source_assignment_id,
    p_target_assignment_id: target_assignment_id
  });
  if (error) {
    console.error("Failed to copy groups:", error);
    if (error.code === "42501") throw new SecurityError("You do not have permission to copy groups in this course");
    // data_exception: the function's own explanation of what is wrong with the request.
    if (error.code === "22000") throw new IllegalArgumentError(error.message);
    throw new Error("Failed to copy groups");
  }
}

Deno.serve(async (req) => {
  return await wrapRequestHandler(req, copyGroupsFromAssignment);
});
