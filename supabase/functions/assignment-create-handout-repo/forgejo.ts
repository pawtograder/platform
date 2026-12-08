import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { classForgejoOrg, ensureHandoutRepo, type ForgejoConfig } from "../_shared/ForgejoWrapper.ts";
import { forgejoGradeWorkflow } from "../_shared/forgejoGradeWorkflow.ts";
import { recordInitialHandoutCommit } from "../_shared/forgejoHandoutCommits.ts";
import { GRADE_WORKFLOW_PATH } from "../_shared/syncConflictGuard.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { type StaffTeamOps, syncForgejoStaffTeamsForClass } from "../forgejo-reconciler/reconcile.ts";

export type ForgejoHandoutAssignment = {
  id: number;
  class_id: number;
  slug: string | null;
  repo_mode: string;
  has_autograder: boolean | null;
  classes: { slug: string | null; forgejo_org: string | null };
};

/**
 * The Forgejo branch of assignment-create-handout-repo: sets up the handout repo, points the assignment at it,
 * gives the class staff team access to it, and records its first commit. It doesn't import GitHubWrapper.ts,
 * which needs GitHub App credentials to load, so the caller passes `publicSupabaseUrl` for grade.yml.
 */
export async function createForgejoHandout(
  adminSupabase: SupabaseClient<Database>,
  config: ForgejoConfig | null,
  assignment: ForgejoHandoutAssignment,
  publicSupabaseUrl: string,
  scope: Sentry.Scope,
  staffTeamOps?: StaffTeamOps
): Promise<{ repo_name: string; org_name: string; repo_mode: string }> {
  // Student repos are generated from the handout. Forgejo has no fork path yet (FORGEJO_UNSUPPORTED_REPO_MODES).
  if (assignment.repo_mode !== "template_only_staff") {
    throw new UserVisibleError("Forgejo assignments can only use a template handout for now.", 400);
  }
  if (!config) throw new UserVisibleError("Forgejo is not set up on this deployment.", 503);
  // Lowercased like every Forgejo repository Pawtograder stores (#1093), since Forgejo names are case-insensitive.
  const org = classForgejoOrg(assignment.classes);
  const name = `${assignment.classes.slug}-handout-${assignment.slug}`.toLowerCase();
  scope.setTag("handout_repo_name", name);
  scope.setTag("handout_repo_org", org);
  // Without an autograder, grade.yml would fail in every student repo with nothing to report to, so one
  // already in an adopted handout is removed.
  const content = assignment.has_autograder === false ? null : forgejoGradeWorkflow(publicSupabaseUrl);
  const sha = await ensureHandoutRepo(config, `${org}/${name}`, [{ path: GRADE_WORKFLOW_PATH, content }]);
  // The forgejo-reconciler sets autograder.workflow_sha from this handout's grade.yml once it's released.
  // Matching on the provider and mode means an assignment switched to GitHub, or to a mode without a handout,
  // while the repo was set up never points at it.
  const { data: saved, error } = await adminSupabase
    .from("assignments")
    .update({ template_repo: `${org}/${name}`, latest_template_sha: sha })
    .eq("id", assignment.id)
    .eq("git_provider", "forgejo")
    .eq("repo_mode", "template_only_staff")
    .select("id");
  if (error) throw error;
  if (!saved.length)
    throw new UserVisibleError("This assignment's repository host or configuration changed. Try again.", 409);
  // The assignment page links to the handout as soon as this returns, so the class staff team gets it now
  // rather than on the next forgejo-reconciler pass (#1441). It runs after the save above because
  // forgejo_staff_teams finds the handout through template_repo. Best-effort, like the commit record below:
  // the handout and its pointer already exist, and the reconciler's staff-team step grants it on its next pass.
  try {
    await syncForgejoStaffTeamsForClass(adminSupabase, config, assignment.class_id, staffTeamOps);
  } catch (err) {
    scope.setTag("handout_staff_grant_failed", "true");
    console.error(`Failed to give the class staff team access to ${org}/${name}`, err);
    Sentry.captureException(err, scope);
  }
  await recordInitialHandoutCommit(adminSupabase, config, assignment, `${org}/${name}`, sha, scope);
  return { repo_name: name, org_name: org, repo_mode: assignment.repo_mode };
}
