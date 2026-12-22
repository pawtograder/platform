import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type * as Sentry from "npm:@sentry/deno@10.10.0";
import type { CheckRunStatus } from "../_shared/FunctionTypes.d.ts";
import {
  forgejoConfig,
  type ForgejoCommit,
  type ForgejoConfig,
  getCommit as getForgejoCommit,
  readFile as readForgejoFile,
  startGrading as startForgejoGrading
} from "../_shared/ForgejoWrapper.ts";
import { type GetCommitResponse, getCommit, repoHasFileAtRef } from "../_shared/GitHubWrapper.ts";
import { getGitProvider } from "../_shared/GitProvider.ts";
import { SecurityError, UserVisibleError } from "../_shared/HandlerUtils.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";

export type RepositoryRow = Database["public"]["Tables"]["repositories"]["Row"];
export type RepositoryCheckRunRow = Database["public"]["Tables"]["repository_check_runs"]["Row"];

export const GRADE_WORKFLOW_PATH = ".github/workflows/grade.yml";

function statusObject(status: unknown): CheckRunStatus {
  return typeof status === "object" && status !== null && !Array.isArray(status) ? (status as CheckRunStatus) : {};
}

export function extractHttpStatus(err: unknown): number | null {
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && Number.isInteger(status)) return status;
  }
  if (err instanceof Error) {
    const match = err.message.match(/failed:\s*(\d{3})\b/);
    if (match) return Number(match[1]);
  }
  return null;
}

async function markCheckRunRequested({
  adminSupabase,
  checkRun,
  triggeredBy,
  requestedAt
}: {
  adminSupabase: SupabaseClient<Database>;
  checkRun: RepositoryCheckRunRow;
  triggeredBy: string;
  requestedAt: string;
}): Promise<RepositoryCheckRunRow> {
  const { data: updated, error: updateError } = await adminSupabase
    .from("repository_check_runs")
    .update({
      triggered_by: triggeredBy,
      status: {
        ...statusObject(checkRun.status),
        requested_at: requestedAt
      }
    })
    .eq("id", checkRun.id)
    .select("*")
    .single();
  if (updateError) {
    throw new SecurityError(`Failed to update repository check run: ${updateError.message}`);
  }
  return updated;
}

async function upsertManualCheckRun({
  adminSupabase,
  repoData,
  commit,
  triggeredBy
}: {
  adminSupabase: SupabaseClient<Database>;
  repoData: RepositoryRow;
  commit: GetCommitResponse["data"] | ForgejoCommit;
  triggeredBy: string;
}): Promise<RepositoryCheckRunRow> {
  // `commit.sha` is the canonical full lowercase sha returned by the host's API.
  // Always key DB lookups off it so short / mixed-case input from callers does
  // not produce duplicate rows or break race-recovery against the
  // (repository_id, sha) unique constraint.
  const canonicalSha = commit.sha;
  const { data: existing, error: existingError } = await adminSupabase
    .from("repository_check_runs")
    .select("*")
    .eq("repository_id", repoData.id)
    .eq("sha", canonicalSha)
    .maybeSingle();
  if (existingError) {
    throw new SecurityError(`Failed to load repository check run: ${existingError.message}`);
  }
  const now = new Date().toISOString();
  if (existing) {
    return await markCheckRunRequested({ adminSupabase, checkRun: existing, triggeredBy, requestedAt: now });
  }

  const commitDate = commit.commit.author?.date ?? commit.commit.committer?.date ?? null;
  const commitAuthor = commit.commit.author?.name ?? commit.commit.committer?.name ?? null;
  const { data: inserted, error: insertError } = await adminSupabase
    .from("repository_check_runs")
    .insert({
      repository_id: repoData.id,
      check_run_id: null,
      class_id: repoData.class_id,
      assignment_group_id: repoData.assignment_group_id,
      commit_message: commit.commit.message || "No commit message",
      sha: canonicalSha,
      profile_id: repoData.profile_id,
      triggered_by: triggeredBy,
      status: {
        created_at: now,
        commit_author: commitAuthor,
        commit_date: commitDate,
        created_by: `manual trigger by ${triggeredBy}`,
        requested_at: now
      }
    })
    .select("*")
    .single();
  if (!insertError) {
    return inserted;
  }
  if (insertError.code !== "23505") {
    throw new SecurityError(`Failed to create repository check run: ${insertError.message}`);
  }

  const { data: raced, error: racedError } = await adminSupabase
    .from("repository_check_runs")
    .select("*")
    .eq("repository_id", repoData.id)
    .eq("sha", canonicalSha)
    .maybeSingle();
  if (racedError || !raced) {
    throw new SecurityError(
      `Failed to recover raced repository check run insert: ${racedError?.message ?? "not found"}`
    );
  }
  return await markCheckRunRequested({ adminSupabase, checkRun: raced, triggeredBy, requestedAt: now });
}

export type TriggerGradingWorkflowDeps = {
  getForgejoConfig?: () => ForgejoConfig | null;
  getForgejoCommit?: typeof getForgejoCommit;
  readForgejoFile?: typeof readForgejoFile;
  startForgejoGrading?: typeof startForgejoGrading;
  getGitHubCommit?: typeof getCommit;
  repoHasGitHubFileAtRef?: typeof repoHasFileAtRef;
  startGitHubGrading?: (repository: string, sha: string, scope?: Sentry.Scope) => Promise<void>;
};

export async function triggerGradingWorkflowForRepository({
  adminSupabase,
  repoData,
  repository,
  sha,
  triggeredBy,
  scope,
  deps = {}
}: {
  adminSupabase: SupabaseClient<Database>;
  repoData: RepositoryRow;
  repository: string;
  sha: string;
  triggeredBy: string;
  scope?: Sentry.Scope;
  deps?: TriggerGradingWorkflowDeps;
}): Promise<{ message: string; repository_check_run_id: number }> {
  const resolveForgejoConfig = deps.getForgejoConfig ?? forgejoConfig;
  const loadForgejoCommit = deps.getForgejoCommit ?? getForgejoCommit;
  const loadForgejoFile = deps.readForgejoFile ?? readForgejoFile;
  const dispatchForgejoGrading = deps.startForgejoGrading ?? startForgejoGrading;
  const loadGitHubCommit = deps.getGitHubCommit ?? getCommit;
  const checkGitHubFile = deps.repoHasGitHubFileAtRef ?? repoHasFileAtRef;
  const dispatchGitHubGrading =
    deps.startGitHubGrading ?? ((repo, commitSha, s) => getGitProvider().startGrading(repo, commitSha, s));

  // Resolve any abbreviated / mixed-case sha to the canonical full lowercase
  // sha before touching the DB so SELECT/INSERT/race-recovery all key off the
  // same value as the (repository_id, sha) unique constraint.
  // A Forgejo repo (#1257) takes the same three steps through Forgejo's API.
  const forgejo = repoData.git_provider === "forgejo" ? resolveForgejoConfig() : null;
  if (repoData.git_provider === "forgejo" && !forgejo) {
    throw new UserVisibleError("Forgejo grading isn't configured on this deployment.", 503);
  }
  let commit: GetCommitResponse["data"] | ForgejoCommit;
  try {
    commit = forgejo
      ? await loadForgejoCommit(forgejo, repository, sha)
      : await loadGitHubCommit(repository, sha, scope);
  } catch (err) {
    if (err instanceof UserVisibleError) throw err;
    if (extractHttpStatus(err) === 404) {
      throw new UserVisibleError(`Commit ${sha.slice(0, 7)} was not found in ${repository}.`, 404);
    }
    throw err;
  }
  scope?.setTag("resolved_sha", commit.sha);

  // workflow_dispatch will 404/422 with an unhelpful message if the workflow file
  // does not exist at the target commit. Preflight so we can surface a clear 422
  // error and avoid leaving the check run row half-updated.
  const workflowExists = forgejo
    ? (await loadForgejoFile(forgejo, repository, GRADE_WORKFLOW_PATH, commit.sha)) !== null
    : await checkGitHubFile(repository, GRADE_WORKFLOW_PATH, commit.sha, scope);
  if (!workflowExists) {
    throw new UserVisibleError(
      `Commit ${commit.sha.slice(0, 7)} does not contain ${GRADE_WORKFLOW_PATH}, so the grading workflow cannot be triggered for this repository.`,
      422
    );
  }

  const checkRun = await upsertManualCheckRun({
    adminSupabase,
    repoData,
    commit,
    triggeredBy
  });

  try {
    if (forgejo) {
      await dispatchForgejoGrading(forgejo, repository, commit.sha);
    } else {
      await dispatchGitHubGrading(repository, commit.sha, scope);
    }
  } catch (err) {
    if (err instanceof UserVisibleError) throw err;
    const status = extractHttpStatus(err);
    if (status === 404 || status === 422) {
      throw new UserVisibleError(
        `Could not dispatch ${GRADE_WORKFLOW_PATH} for commit ${commit.sha.slice(0, 7)}: ensure the repository has a grading workflow with a workflow_dispatch trigger.`,
        422
      );
    }
    throw err;
  }

  const triggeredAt = new Date().toISOString();
  const { data: latestCheckRun, error: latestCheckRunError } = await adminSupabase
    .from("repository_check_runs")
    .select("status")
    .eq("id", checkRun.id)
    .single();
  if (latestCheckRunError) {
    throw new SecurityError(`Failed to load workflow trigger status: ${latestCheckRunError.message}`);
  }
  const latestStatus = statusObject(latestCheckRun.status);
  const { error: triggerStatusUpdateError } = await adminSupabase
    .from("repository_check_runs")
    .update({
      triggered_by: triggeredBy,
      status: {
        ...latestStatus,
        requested_at: latestStatus.requested_at ?? triggeredAt,
        workflow_triggered_at: triggeredAt
      }
    })
    .eq("id", checkRun.id);
  if (triggerStatusUpdateError) {
    throw new SecurityError(`Failed to update workflow trigger status: ${triggerStatusUpdateError.message}`);
  }

  return { message: "Workflow triggered", repository_check_run_id: checkRun.id };
}
