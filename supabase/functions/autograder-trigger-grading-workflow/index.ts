import { createClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { AutograderTriggerGradingWorkflowRequest } from "../_shared/FunctionTypes.d.ts";
import { assertUserIsInstructorOrGrader, SecurityError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { triggerGradingWorkflowForRepository } from "./trigger.ts";

export async function handleRequest(
  req: Request,
  scope: Sentry.Scope
): Promise<{ message: string; repository_check_run_id: number }> {
  const { repository, sha, class_id, stage_only, regrade_batch_id } =
    (await req.json()) as AutograderTriggerGradingWorkflowRequest;
  const stageOnly = stage_only === true;
  if (regrade_batch_id !== undefined && regrade_batch_id !== null) {
    if (!stageOnly || !Number.isSafeInteger(regrade_batch_id) || regrade_batch_id <= 0) {
      throw new SecurityError("Invalid regrade_batch_id");
    }
  }
  if (!repository || typeof repository !== "string" || !repository.includes("/")) {
    throw new SecurityError("Invalid repository");
  }
  if (!sha || typeof sha !== "string" || !/^[0-9a-f]{7,40}$/i.test(sha)) {
    throw new SecurityError("Invalid sha");
  }
  if (!Number.isFinite(class_id) || class_id <= 0) {
    throw new SecurityError("Invalid class_id");
  }

  scope?.setTag("function", "autograder-trigger-grading-workflow");
  scope?.setTag("repository", repository);
  scope?.setTag("sha", sha);
  scope?.setTag("class_id", class_id.toString());
  const { supabase, enrollment } = await assertUserIsInstructorOrGrader(
    class_id,
    req.headers.get("Authorization") || ""
  );
  // A deadline-regrade preview changes what an instructor-only review can
  // promote, so graders may trigger ordinary grading but not previews.
  if (stageOnly && enrollment.role !== "instructor") {
    throw new SecurityError("Only instructors can grade deadline-regrade previews");
  }
  const { data: repoData, error: repoError } = await supabase
    .from("repositories")
    .select("*")
    // Either host: a Forgejo repo reruns through Forgejo's API below. A class with the same owner/name on both
    // hosts gets two rows, and maybeSingle's error refuses the rerun rather than picking one.
    .eq("repository", repository)
    .eq("class_id", class_id)
    .maybeSingle();
  if (repoError) {
    throw new SecurityError(`Failed to load repository ${repository}: ${repoError.message}`);
  }
  if (!repoData) {
    throw new SecurityError(`User does not have access to repository ${repository}`);
  }
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  return await triggerGradingWorkflowForRepository({
    adminSupabase,
    repoData,
    repository,
    sha,
    triggeredBy: enrollment.private_profile_id,
    stageOnly,
    regradeBatchId: regrade_batch_id ?? null,
    scope
  });
}

Deno.serve(async (req) => {
  return await wrapRequestHandler(req, handleRequest);
});
