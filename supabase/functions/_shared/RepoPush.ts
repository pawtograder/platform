import { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { Json } from "https://esm.sh/@supabase/postgrest-js@1.19.2/dist/cjs/select-query-parser/types.d.ts";
import { CheckRunStatus } from "./FunctionTypes.d.ts";
import { Database } from "./SupabaseTypes.d.ts";

/**
 * Push handling that both providers share (#1109). Each webhook converts its payload into a
 * `RepoPush`, then uses these steps: find the student repository on that provider, drop pushes that
 * are not to the default branch or that the assignment doesn't take, and record each commit in the
 * commit history. What happens after that is the webhook's own: GitHub dispatches grade.yml from
 * github-repo-webhook, Forgejo Actions runs it on its own, and both create push-direct submissions
 * for assignments without an autograder through _shared/PushDirectSubmission.ts.
 */

/** The values of `repositories.git_provider` and `assignments.git_provider`. */
export type GitProviderName = "github" | "forgejo";

type RepositoryRow = Database["public"]["Tables"]["repositories"]["Row"];

/** One pushed commit. The field names are GitHub's, and Forgejo's payload uses the same ones. */
export type RepoPushCommit = {
  id: string;
  message: string;
  timestamp: string;
  author: { name: string };
  removed: string[];
};

export type RepoPush = {
  provider: GitProviderName;
  /** `owner/name`, as stored in `repositories.repository`. */
  repository: string;
  ref: string;
  after: string;
  /** Missing when the payload doesn't say; treated as `main`. */
  defaultBranch?: string | null;
  headCommit: RepoPushCommit | null;
  /** Oldest first. */
  commits: RepoPushCommit[];
  /** How many commits the push had, when the payload says. `commits` can list fewer. */
  totalCommits?: number;
  pusherName: string;
  /** The ref's previous head, all zeros when the push created it. Set for Forgejo pushes. */
  before?: string;
  /** When the host created the repository. Set for Forgejo pushes. */
  repositoryCreatedAt?: string;
  /**
   * When the webhook request arrived, taken before any processing. Set for Forgejo pushes, whose
   * payload has no server-side push time, so the deadline check uses this instead of the moment
   * processing reaches it.
   */
  receivedAt?: Date;
};

/** The parts of GitHub's push payload that `RepoPush` carries. */
export type GitHubPushPayload = {
  ref: string;
  after: string;
  repository: { full_name: string; default_branch?: string | null };
  head_commit: RepoPushCommit | null;
  commits: RepoPushCommit[];
  pusher?: { name: string } | null;
};

export function fromGitHubPush(payload: GitHubPushPayload): RepoPush {
  return {
    provider: "github",
    repository: payload.repository.full_name,
    ref: payload.ref,
    after: payload.after,
    defaultBranch: payload.repository?.default_branch,
    headCommit: payload.head_commit,
    commits: payload.commits,
    // GitHub always sends `pusher`. Not reading it unguarded keeps a malformed payload failing where it
    // did before, in whatever step needs it, rather than here.
    pusherName: payload.pusher?.name ?? ""
  };
}

/**
 * The student repository a push is for, looked up on the push's provider only, so a Forgejo push
 * can never reach a GitHub repository that has the same `owner/name` (or the other way round).
 */
export async function findStudentRepository(
  adminSupabase: SupabaseClient<Database>,
  provider: GitProviderName,
  repository: string,
  scope: Sentry.Scope
): Promise<RepositoryRow | null> {
  if (provider === "forgejo") {
    return await findForgejoStudentRepository(adminSupabase, repository, scope);
  }
  const { data: studentRepo, error: studentRepoError } = await adminSupabase
    .from("repositories")
    .select("*")
    .eq("git_provider", provider)
    .eq("repository", repository)
    .maybeSingle();
  if (studentRepoError) {
    console.error(studentRepoError);
    scope.setTag("error_source", "student_repo_lookup_failed");
    scope.setTag("error_context", "Error getting student repo");
    Sentry.captureException(studentRepoError, scope);
    throw studentRepoError;
  }
  return studentRepo;
}

/** `value` as an ILIKE pattern that matches only itself (ignoring case): `\`, `%` and `_` escaped. */
export function ilikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * Forgejo owner and repository names are case-insensitive, and a push carries the name's current
 * casing, so the stored `owner/name` is matched ignoring case. Repository names can contain `_`,
 * hence the escaping. (They can't contain `*`, which PostgREST would read as `%`.) A name that
 * matches more than one Forgejo row is refused rather than guessed.
 */
async function findForgejoStudentRepository(
  adminSupabase: SupabaseClient<Database>,
  repository: string,
  scope: Sentry.Scope
): Promise<RepositoryRow | null> {
  const { data: studentRepos, error: studentRepoError } = await adminSupabase
    .from("repositories")
    .select("*")
    .eq("git_provider", "forgejo")
    .ilike("repository", ilikeLiteral(repository))
    .limit(2);
  if (studentRepoError) {
    console.error(studentRepoError);
    scope.setTag("error_source", "student_repo_lookup_failed");
    scope.setTag("error_context", "Error getting student repo");
    Sentry.captureException(studentRepoError, scope);
    throw studentRepoError;
  }
  if (studentRepos.length > 1) {
    const message = `${repository} matches more than one Forgejo repository ignoring case (ids ${studentRepos
      .map((r) => r.id)
      .join(", ")}); recording nothing`;
    console.error(message);
    scope.setTag("error_source", "ambiguous_student_repo");
    scope.setTag("error_context", "Repository name matches more than one Forgejo repository");
    Sentry.captureException(new Error(message), scope);
    return null;
  }
  return studentRepos[0] ?? null;
}

/**
 * Compare against the repo's ACTUAL default branch, not a hardcoded "main". For no-autograder
 * assignments the webhook is the only thing that creates submissions, so a repo whose default branch
 * is `master` (or anything else) had every push silently ignored. Actions-backed repos survived the
 * hardcoding because the workflow could still call autograder-create-submission. Falls back to
 * "main" when the payload omits default_branch.
 */
export function isDefaultBranchPush(push: RepoPush, scope: Sentry.Scope): boolean {
  const defaultBranch = push.defaultBranch || "main";
  if (push.ref !== `refs/heads/${defaultBranch}`) {
    scope.setTag("skipped_reason", "not_default_branch");
    scope.setTag("repo_default_branch", defaultBranch);
    return false;
  }
  return true;
}

// Named columns, not `*`: this query runs on EVERY push delivery for every student repo, and
// `assignments` carries an unbounded `description` body that nothing here reads. Naming them also
// keeps the column dependency visible to a rename.
const PUSH_ASSIGNMENT_COLUMNS =
  "id, submission_mode, has_autograder, repo_mode, group_config, allow_not_graded_submissions, permit_empty_submissions, latest_template_sha, max_late_tokens, require_tokens_before_due_date, classes(late_tokens_per_student)";

/** The assignment fields push handling reads. */
export type PushAssignment = {
  id: number;
  submission_mode: string | null;
  has_autograder: boolean | null;
  repo_mode: string | null;
  group_config?: string | null;
  allow_not_graded_submissions: boolean | null;
  permit_empty_submissions: boolean | null;
  latest_template_sha: string | null;
  max_late_tokens: number | null;
  require_tokens_before_due_date: boolean | null;
  classes: { late_tokens_per_student: number | null } | null;
};

/**
 * `repo_mode` must still be a repo mode. Switching an existing assignment to none/no_submission
 * coerces has_autograder=false but leaves the old `repositories` rows behind, and a later push to
 * one of those would otherwise be recorded as a git submission for an upload-only assignment.
 */
export function assignmentHasRepository(assignment: PushAssignment | null): boolean {
  return assignment?.repo_mode !== "none" && assignment?.repo_mode !== "no_submission";
}

/**
 * Decides whether a push to a student repository is one Pawtograder acts on. Returns null (with
 * `skipped_reason` tagged where there is one) when it isn't, otherwise the repository's assignment,
 * which is null when no assignment on this provider matches the row.
 */
export async function acceptStudentRepoPush(
  adminSupabase: SupabaseClient<Database>,
  push: RepoPush,
  studentRepo: RepositoryRow,
  scope: Sentry.Scope
): Promise<{ assignment: PushAssignment | null } | null> {
  scope.setTag("webhook_handler", "push_to_student_repo");
  scope.setTag("repository", push.repository);
  scope.setTag("assignment_id", studentRepo.assignment_id.toString());
  scope.setTag("class_id", studentRepo.class_id.toString());
  scope.setTag("commits_count", push.commits.length.toString());

  console.log(`Handling push to student repo ${push.repository}, ref: ${push.ref}`);

  // pr-mode guard: when this repo's assignment takes submissions as pull requests
  // (submission_mode='pr'), a push to the fork's main is NOT a submission and
  // must not create a check run or dispatch grade.yml — the PR webhook handles
  // submissions. Skip rather than spin up a grading workflow.
  // Also load has_autograder + due-date inputs for the push-mode zero-runner
  // path (a push-mode assignment with no autograder creates the
  // submission directly instead of dispatching grade.yml).
  const { data: pushAssignment, error: pushAssignmentErr } = await adminSupabase
    .from("assignments")
    .select(PUSH_ASSIGNMENT_COLUMNS)
    .eq("git_provider", push.provider)
    .eq("id", studentRepo.assignment_id)
    .maybeSingle<PushAssignment>();
  if (pushAssignmentErr) {
    Sentry.captureException(pushAssignmentErr, scope);
    throw pushAssignmentErr;
  }
  if (pushAssignment?.submission_mode === "pr") {
    scope.setTag("skipped_reason", "pr_mode_assignment");
    console.log(`Skipping push handling for ${push.repository}: assignment is pr-mode`);
    return null;
  }

  if (push.ref.includes("refs/tags/pawtograder-submit/") || push.ref.includes("refs/tags/pawtograder-preview/")) {
    // If we make a #submit commit, create a submission, or dispatch a deadline-regrade preview,
    // creating the tag fires a push webhook — ignore it on both GitHub and Forgejo.
    return null;
  }
  if (!push.headCommit) {
    console.error("No head commit found in payload");
    scope.setTag("error_source", "no_head_commit");
    scope.setTag("error_context", "No head commit found in payload");
    Sentry.captureException(new Error("No head commit found in payload"), scope);
    return null;
  }
  console.log(`Received push for ${push.repository}, message: ${push.headCommit.message}`);

  // A mode with no repository must skip the ACTIONS path as well, not just the
  // push-direct branch. Guarding only the branch meant a `#submit` push to one of those
  // leftover repos fell through, dispatched its stale grade.yml and stamped
  // workflow_triggered_at — which autograder-create-submission reads as a pre-disable
  // in-flight dispatch and therefore admits, producing an Actions-backed submission for an
  // assignment that has neither a repository nor an autograder. `pushAssignment` null (no
  // matching assignment) is left alone: that is a different case with its own handling
  // in the caller.
  if (pushAssignment && !assignmentHasRepository(pushAssignment)) {
    scope.setTag("skipped_reason", "assignment_repo_mode_has_no_repo");
    console.log(
      `Skipping push handling for ${push.repository}@${push.after}: assignment ${pushAssignment.id} is ` +
        `repo_mode=${pushAssignment.repo_mode}, so this repository is a leftover from a previous mode`
    );
    return null;
  }
  return { assignment: pushAssignment };
}

export type RepositoryEnrollmentCheck =
  | { active: true }
  | {
      active: false;
      reason: "owner_inactive" | "group_has_no_members" | "no_active_group_members" | "no_repo_owner";
    };

/**
 * Verifies the repository still has an active (`disabled = false`) course membership in
 * `user_roles`: the individual owner (student or staff test repo) or at least one active member
 * of the assignment group. Used to reject pushes/submissions from dropped students whose Git
 * credentials have not yet been revoked.
 */
export async function hasActiveRepositoryEnrollment(
  adminSupabase: SupabaseClient<Database>,
  studentRepo: Pick<RepositoryRow, "id" | "class_id" | "profile_id" | "assignment_group_id">,
  scope: Sentry.Scope
): Promise<RepositoryEnrollmentCheck> {
  if (studentRepo.profile_id) {
    const { data: activeRole, error } = await adminSupabase
      .from("user_roles")
      .select("id")
      .eq("class_id", studentRepo.class_id)
      .eq("private_profile_id", studentRepo.profile_id)
      .eq("disabled", false)
      .limit(1)
      .maybeSingle();
    if (error) {
      scope.setTag("error_source", "active_enrollment_lookup_failed");
      Sentry.captureException(error, scope);
      throw error;
    }
    return activeRole ? { active: true } : { active: false, reason: "owner_inactive" };
  }
  if (studentRepo.assignment_group_id) {
    const { data: members, error: membersError } = await adminSupabase
      .from("assignment_groups_members")
      .select("profile_id")
      .eq("assignment_group_id", studentRepo.assignment_group_id);
    if (membersError) {
      scope.setTag("error_source", "group_members_lookup_failed");
      Sentry.captureException(membersError, scope);
      throw membersError;
    }
    const profileIds = (members ?? []).map((m) => m.profile_id).filter((id): id is string => Boolean(id));
    if (profileIds.length === 0) {
      return { active: false, reason: "group_has_no_members" };
    }
    const { data: activeRoles, error: rolesError } = await adminSupabase
      .from("user_roles")
      .select("id")
      .eq("class_id", studentRepo.class_id)
      .eq("disabled", false)
      .in("private_profile_id", profileIds)
      .limit(1);
    if (rolesError) {
      scope.setTag("error_source", "active_enrollment_lookup_failed");
      Sentry.captureException(rolesError, scope);
      throw rolesError;
    }
    return (activeRoles ?? []).length > 0 ? { active: true } : { active: false, reason: "no_active_group_members" };
  }
  return { active: false, reason: "no_repo_owner" };
}

/**
 * Record one pushed commit in `repository_check_runs`.
 *
 * These rows are the commit history the student and staff UIs read
 * (`CommitHistoryDialog`, `staff-commit-history`), independently of whether any
 * Actions run is ever attached to them - `check_run_id` stays null until
 * one is. Shared by GitHub's Actions and push-direct paths, so a repo-only assignment
 * still has a commit history, and by Forgejo's webhook.
 *
 * Idempotent: a row already present for this repo+sha is left alone, and a
 * concurrent delivery losing the UNIQUE (repository_id, sha) race is a no-op.
 */
export async function recordCommitCheckRun(
  adminSupabase: SupabaseClient<Database>,
  studentRepo: RepositoryRow,
  push: RepoPush,
  commit: RepoPushCommit,
  scope: Sentry.Scope
): Promise<void> {
  const { data: existing, error: existingErr } = await adminSupabase
    .from("repository_check_runs")
    .select("id")
    .eq("repository_id", studentRepo.id)
    .eq("sha", commit.id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existingErr) {
    console.error(existingErr);
    scope.setTag("error_source", "repository_check_run_lookup_failed");
    scope.setTag("error_context", "Error checking existing repository_check_runs");
    Sentry.captureException(existingErr, scope);
    throw existingErr;
  }
  if (existing && existing.id) {
    return;
  }

  const status: CheckRunStatus = {
    created_at: new Date().toISOString(),
    commit_author: commit.author.name,
    commit_date: commit.timestamp,
    created_by: `${push.provider} push by ${push.pusherName}`
  };
  const { error: checkRunError } = await adminSupabase.from("repository_check_runs").insert({
    repository_id: studentRepo.id,
    check_run_id: null,
    class_id: studentRepo.class_id,
    assignment_group_id: studentRepo.assignment_group_id,
    commit_message: commit.message,
    sha: commit.id,
    profile_id: studentRepo.profile_id,
    status: status as unknown as Json
  });
  if (checkRunError) {
    // 23505 = unique_violation. With UNIQUE (repository_id, sha) the
    // SELECT-then-INSERT pattern above has a race window: concurrent webhook
    // deliveries for the same commit can both pass the SELECT, then one wins
    // the INSERT and the other returns 23505. Treat that as a no-op so we
    // don't throw and force the provider to retry the whole delivery.
    if (checkRunError.code === "23505") {
      scope.setTag("repository_check_run_insert_race", "true");
      return;
    }
    console.error(checkRunError);
    scope.setTag("error_source", "repository_check_run_insert_failed");
    scope.setTag("error_context", "Could not create repository_check_run");
    Sentry.captureException(checkRunError, scope);
    throw checkRunError;
  }
}
