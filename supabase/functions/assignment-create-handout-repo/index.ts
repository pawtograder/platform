import { createClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { AssignmentCreateHandoutRepoRequest } from "../_shared/FunctionTypes.d.ts";
import { forgejoConfig } from "../_shared/ForgejoWrapper.ts";
import { publicSupabaseUrl } from "../_shared/GitHubWrapper.ts";
import { assertUserHasCapabilityOrServiceRole, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import {
  AssignmentSetupBusyError,
  AssignmentSetupConfigError,
  runAssignmentRepoSetup
} from "../_shared/assignmentRepoSetup.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { createForgejoHandout } from "./forgejo.ts";

/**
 * Create an assignment's handout repository synchronously.
 *
 * For GitHub assignments, the web app no longer calls this: inserting an assignment queues the
 * same work on github-async-worker (see public.enqueue_assignment_repo_setup), which retries it.
 * This stays for Forgejo handouts (created directly on Forgejo) and for callers that need a
 * GitHub handout before they continue -- the CLI's assignment copy, the seeding scripts and the
 * e2e tests. The work itself lives in _shared/assignmentRepoSetup.ts (and ./forgejo.ts for
 * Forgejo) and reports to public.assignment_repo_setup either way.
 */
async function handleRequest(req: Request, scope: Sentry.Scope) {
  const { assignment_id, class_id, template_repo_override } = (await req.json()) as AssignmentCreateHandoutRepoRequest;
  scope?.setTag("function", "assignment-create-handout-repo");
  scope?.setTag("assignment_id", assignment_id.toString());
  scope?.setTag("class_id", class_id.toString());

  // Allow holders of manage_assignments (instructors, and graders on a role that has it) and service role (for admin scripts)
  await assertUserHasCapabilityOrServiceRole(class_id, "manage_assignments", req.headers.get("Authorization"));

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  try {
    const result = await runAssignmentRepoSetup("handout", {
      adminSupabase,
      assignmentId: assignment_id,
      classId: class_id,
      scope,
      templateRepoOverride: template_repo_override,
      createForgejoHandout: (assignment) =>
        createForgejoHandout(adminSupabase, forgejoConfig(), assignment, publicSupabaseUrl(), scope)
    });
    if (result.skip_reason === "assignment_not_found") {
      throw new UserVisibleError("Assignment not found", 400);
    }
    return result.response;
  } catch (e) {
    if (e instanceof AssignmentSetupConfigError) throw new UserVisibleError(e.message, 400);
    if (e instanceof AssignmentSetupBusyError) throw new UserVisibleError(e.message, 409);
    throw e;
  }
}

Deno.serve(async (req) => {
  return await wrapRequestHandler(req, handleRequest);
});
