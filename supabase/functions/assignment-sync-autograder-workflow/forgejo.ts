import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  changeFiles,
  classForgejoOrg,
  type ForgejoConfig,
  type ForgejoFileChange,
  getCommit,
  readFileEntry
} from "../_shared/ForgejoWrapper.ts";
import { forgejoGradeWorkflow, gradeWorkflowSha } from "../_shared/forgejoGradeWorkflow.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";

export const FORGEJO_GRADE_WORKFLOW_PATH = ".github/workflows/grade.yml";
/** Forgejo only runs .github/workflows/*.yml, so the suffix parks the workflow. */
export const FORGEJO_DISABLED_GRADE_WORKFLOW_PATH = `${FORGEJO_GRADE_WORKFLOW_PATH}.disabled`;

export type ForgejoWorkflowOps = { read: typeof readFileEntry; change: typeof changeFiles; head: typeof getCommit };

export type ForgejoWorkflowChange = {
  commitSha: string | null;
  liveWorkflow: string | null;
  headSha: string | null;
};

const ENABLE_COMMIT_MESSAGE = "Enable autograder workflow: this assignment has an autograder";
const DISABLE_COMMIT_MESSAGE = "Disable autograder workflow: this assignment has no autograder";

/** Reads both files at the resolved head, so the content and returned revision match under concurrent pushes. */
export async function syncForgejoGradeWorkflow(
  config: ForgejoConfig,
  templateRepo: string,
  hasAutograder: boolean,
  gradingServer: string,
  ops: ForgejoWorkflowOps = { read: readFileEntry, change: changeFiles, head: getCommit }
): Promise<ForgejoWorkflowChange> {
  const message = hasAutograder ? ENABLE_COMMIT_MESSAGE : DISABLE_COMMIT_MESSAGE;
  let head: { sha: string } | null = null;
  try {
    const commit = await ops.head(config, templateRepo, "main");
    head = { sha: commit.sha };
  } catch {
    // Empty handout or failed lookup: read at the default branch and pin nothing.
  }
  const unchanged = (liveWorkflow: string | null): ForgejoWorkflowChange => ({
    commitSha: null,
    liveWorkflow,
    headSha: head?.sha ?? null
  });
  const read = (path: string) => ops.read(config, templateRepo, path, head?.sha);

  const live = await read(FORGEJO_GRADE_WORKFLOW_PATH);
  if (hasAutograder) {
    if (live) return unchanged(live.content);
    const parked = await read(FORGEJO_DISABLED_GRADE_WORKFLOW_PATH);
    const content = parked?.content ?? forgejoGradeWorkflow(gradingServer);
    const change: ForgejoFileChange = parked
      ? {
          operation: "update",
          path: FORGEJO_GRADE_WORKFLOW_PATH,
          fromPath: FORGEJO_DISABLED_GRADE_WORKFLOW_PATH,
          sha: parked.sha,
          content
        }
      : { operation: "create", path: FORGEJO_GRADE_WORKFLOW_PATH, content };
    const commitSha = await ops.change(config, templateRepo, [change], message);
    return { commitSha, liveWorkflow: content, headSha: commitSha };
  }

  if (!live) return unchanged(null);
  const parked = await read(FORGEJO_DISABLED_GRADE_WORKFLOW_PATH);
  const changes: ForgejoFileChange[] = parked
    ? [
        { operation: "update", path: FORGEJO_DISABLED_GRADE_WORKFLOW_PATH, sha: parked.sha, content: live.content },
        { operation: "delete", path: FORGEJO_GRADE_WORKFLOW_PATH, sha: live.sha }
      ]
    : [
        {
          operation: "update",
          path: FORGEJO_DISABLED_GRADE_WORKFLOW_PATH,
          fromPath: FORGEJO_GRADE_WORKFLOW_PATH,
          sha: live.sha,
          content: live.content
        }
      ];
  const commitSha = await ops.change(config, templateRepo, changes, message);
  return { commitSha, liveWorkflow: null, headSha: commitSha };
}

export type ForgejoHandoutState = { headSha: string | null; liveWorkflow: string | null };

export async function readForgejoHandoutState(
  config: ForgejoConfig,
  templateRepo: string,
  ops: ForgejoWorkflowOps
): Promise<ForgejoHandoutState> {
  let headSha: string | null = null;
  try {
    headSha = (await ops.head(config, templateRepo, "main")).sha;
  } catch {
    // Empty handout or failed lookup: read at the default branch, with no revision to compare.
  }
  const live = await ops.read(config, templateRepo, FORGEJO_GRADE_WORKFLOW_PATH, headSha ?? undefined);
  return { headSha, liveWorkflow: live?.content ?? null };
}

const MAX_RECORD_PASSES = 3;

export type ForgejoSyncAssignment = {
  id: number;
  class_id: number;
  template_repo: string;
  forgejo_org: string | null;
  class_slug: string;
  latest_template_sha: string | null;
};

export type ForgejoSyncResult = {
  action: "added" | "removed" | "unchanged";
  has_autograder: boolean;
  template_repo: string;
  existing_repositories_unchanged: number;
  /** A hash or revision write failed, or a commit's outcome is unconfirmed; the flag stays and a re-sync repairs it. */
  record_error?: string;
  superseded?: boolean;
};

/** The handout must be in the class's org: the admin credential can write any repo on the instance. */
export async function syncForgejoAssignmentWorkflow(
  supabase: SupabaseClient<Database>,
  config: ForgejoConfig,
  assignment: ForgejoSyncAssignment,
  hasAutograder: boolean,
  gradingServer: string,
  ops: ForgejoWorkflowOps = { read: readFileEntry, change: changeFiles, head: getCommit }
): Promise<ForgejoSyncResult> {
  const org = classForgejoOrg({ forgejo_org: assignment.forgejo_org, slug: assignment.class_slug });
  const owner = assignment.template_repo.split("/")[0]?.toLowerCase();
  if (owner !== org) {
    throw new UserVisibleError("This assignment's handout isn't in the class's Forgejo org.", 400);
  }

  // Forgejo names are case-insensitive, and ilike's `_` is a wildcard, so rows are re-filtered below.
  const sameRepo = assignment.template_repo.toLowerCase();
  const { data: sharerRows, error: sharersError } = await supabase
    .from("assignments")
    .select("id, class_id, has_autograder, submission_mode, repo_mode, template_repo")
    .eq("git_provider", "forgejo")
    .ilike("template_repo", assignment.template_repo)
    .neq("id", assignment.id);
  if (sharersError) throw sharersError;
  const sharers = (sharerRows ?? []).filter((a) => a.template_repo?.toLowerCase() === sameRepo);
  const effective = (a: { has_autograder: boolean | null; submission_mode: string | null; repo_mode: string }) =>
    a.submission_mode !== "pr" &&
    a.repo_mode !== "none" &&
    a.repo_mode !== "no_submission" &&
    a.has_autograder !== false;
  const disagreeing = sharers.filter((a) => effective(a) !== hasAutograder);
  if (disagreeing.length > 0) {
    throw new UserVisibleError(
      `The handout ${assignment.template_repo} is also used by ${disagreeing.length} other assignment` +
        `${disagreeing.length === 1 ? "" : "s"} with a different autograder setting, so it can't be changed ` +
        `from here. Give this assignment its own handout repository first.`,
      409
    );
  }

  const ids = [assignment.id, ...sharers.map((a) => a.id)];
  const classIds = [
    ...new Set([assignment.class_id, ...sharers.map((a) => a.class_id).filter((c): c is number => c != null)])
  ];
  // Counted before any write: counted after, a retry saw the handout already changed and reported nothing.
  const { count: totalRepos, error: repoCountError } = await supabase
    .from("repositories")
    .select("id", { count: "exact", head: true })
    .in("assignment_id", ids)
    .eq("git_provider", "forgejo");
  if (repoCountError) throw repoCountError;
  let existingRepos = totalRepos ?? 0;
  if (existingRepos > 0) {
    // Exclude staff test repositories ("Test Assignment") so staff toggling the autograder
    // before students have repositories aren't warned about their own test repo as a student repo.
    const { data: staffRoles, error: staffRolesError } = await supabase
      .from("user_roles")
      .select("private_profile_id")
      .in("class_id", classIds)
      .in("role", ["admin", "instructor", "grader"]);
    if (staffRolesError) throw staffRolesError;
    const staffProfileIds = [
      ...new Set((staffRoles ?? []).map((r) => r.private_profile_id).filter((id): id is string => Boolean(id)))
    ];
    if (staffProfileIds.length > 0) {
      let staffRepoCount = 0;
      const STAFF_CHUNK_SIZE = 100;
      for (let i = 0; i < staffProfileIds.length; i += STAFF_CHUNK_SIZE) {
        const { count, error: staffRepoCountError } = await supabase
          .from("repositories")
          .select("id", { count: "exact", head: true })
          .in("assignment_id", ids)
          .eq("git_provider", "forgejo")
          .in("profile_id", staffProfileIds.slice(i, i + STAFF_CHUNK_SIZE));
        if (staffRepoCountError) throw staffRepoCountError;
        staffRepoCount += count ?? 0;
      }
      existingRepos = Math.max(0, existingRepos - staffRepoCount);
    }
  }

  let commitSent = false;
  const tracked: ForgejoWorkflowOps = {
    ...ops,
    change: (...args) => {
      commitSent = true;
      return ops.change(...args);
    }
  };
  const attempt = () =>
    syncForgejoGradeWorkflow(config, assignment.template_repo, hasAutograder, gradingServer, tracked);
  let change: ForgejoWorkflowChange;
  try {
    change = await attempt();
  } catch (first) {
    // Concurrent syncs can read the same grade.yml state and Forgejo rejects the second commit; a reread finds the winner's change.
    try {
      change = await attempt();
    } catch {
      const msg = first instanceof Error ? first.message : String(first);
      const failure = new UserVisibleError(
        `Could not ${hasAutograder ? "add" : "disable"} ${FORGEJO_GRADE_WORKFLOW_PATH} in ${assignment.template_repo}. ` +
          `Please try again: ${msg}`,
        502
      );
      if (!commitSent) throw failure;
      // A failed commit may still have landed; throw (so the caller restores the flag) only if the handout is unchanged.
      let now: ForgejoHandoutState;
      try {
        now = await readForgejoHandoutState(config, assignment.template_repo, ops);
      } catch {
        return {
          action: "unchanged",
          has_autograder: hasAutograder,
          template_repo: assignment.template_repo,
          existing_repositories_unchanged: 0,
          record_error: `the Forgejo commit's outcome could not be confirmed (${msg})`
        };
      }
      if ((now.liveWorkflow !== null) !== hasAutograder) throw failure;
      change = { commitSha: now.headSha, liveWorkflow: now.liveWorkflow, headSha: now.headSha };
    }
  }

  // Handout now holds the requested state: return write failures, since a throw makes the caller restore the old flag.
  const wrote = change.commitSha !== null;
  // A commit whose response was lost leaves the retry nothing to change, but it still wrote.
  const mayHaveWritten = wrote || commitSent;
  let hashRepaired = false;
  let recordError: string | undefined;
  let pinned = wrote ? null : assignment.latest_template_sha;
  const record = async (state: ForgejoHandoutState) => {
    const on = state.liveWorkflow !== null;
    // The flag follows the handout: an opposite-setting request saves its flag before its own sync runs.
    const { error: flagError } = await supabase
      .from("assignments")
      .update({ has_autograder: on })
      .in("id", ids)
      .eq("git_provider", "forgejo")
      .eq("has_autograder", !on);
    if (flagError) throw flagError;
    if (state.liveWorkflow !== null) {
      // Grading checks grade.yml against workflow_sha. Compared with the live file rather than
      // inferred from the head commit: a hash write that failed after an earlier commit, or a
      // parked copy edited while parked, leaves it stale however many commits land on top.
      const workflowSha = await gradeWorkflowSha(state.liveWorkflow);
      const { data: repaired, error } = await supabase
        .from("autograder")
        .update({ workflow_sha: workflowSha })
        .in("id", ids)
        .or(`workflow_sha.is.null,workflow_sha.neq.${workflowSha}`)
        .select("id");
      if (error) throw error;
      hashRepaired ||= (repaired ?? []).length > 0;
    }
    if (state.headSha !== null && state.headSha !== pinned) {
      const { error } = await supabase
        .from("assignments")
        .update({ latest_template_sha: state.headSha })
        .in("id", ids)
        .eq("git_provider", "forgejo");
      if (error) throw error;
      pinned = state.headSha;
    }
  };

  let recorded: ForgejoHandoutState = { headSha: change.headSha, liveWorkflow: change.liveWorkflow };
  try {
    // Concurrent syncs are unordered, so re-record while the head moves; the last to finish leaves rows matching the handout.
    for (let pass = 1; ; pass++) {
      await record(recorded);
      if (recorded.headSha === null) break;
      const now = await readForgejoHandoutState(config, assignment.template_repo, ops);
      if (now.headSha === null) {
        recordError = `the head of ${assignment.template_repo} could not be read back to confirm what was recorded`;
        break;
      }
      if (now.headSha === recorded.headSha) break;
      if (pass >= MAX_RECORD_PASSES) {
        recordError = `the handout ${assignment.template_repo} kept changing while its autograder state was recorded`;
        break;
      }
      recorded = now;
    }
  } catch (e) {
    recordError = e instanceof Error ? e.message : ((e as { message?: string })?.message ?? String(e));
  }

  const recordedOn = recorded.liveWorkflow !== null;
  return {
    action: wrote ? (hasAutograder ? "added" : "removed") : "unchanged",
    has_autograder: recordedOn,
    template_repo: assignment.template_repo,
    // A repaired hash means an earlier attempt committed the workflow, so the same repos lack it.
    existing_repositories_unchanged: mayHaveWritten || hashRepaired ? (existingRepos ?? 0) : 0,
    ...(recordError !== undefined ? { record_error: recordError } : {}),
    ...(recordedOn !== hasAutograder ? { superseded: true } : {})
  };
}
