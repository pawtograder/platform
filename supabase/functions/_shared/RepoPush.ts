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
  /** The ref's previous head, all zeros when the push created it. */
  before?: string;
  /** Whether it replaced commits instead of adding to them. Set for GitHub pushes. */
  forced?: boolean;
  /** When the host took the push, to the second. Every delivery of the push repeats it. Set for GitHub pushes. */
  pushedAt?: Date | null;
  /** When the host created the repository. Set for Forgejo pushes. */
  repositoryCreatedAt?: string;
  /**
   * When the webhook request arrived, taken before any processing. Set for Forgejo pushes, whose
   * payload has no server-side push time, so the deadline check uses this instead of the moment
   * processing reaches it.
   */
  receivedAt?: Date;
  /** The host says that an app pushed, not a person. */
  isBotPush?: boolean;
  /** `repository.updated_at` of the payload. Only to tell pushes apart: it is not when this push was made. */
  repositoryUpdatedAt?: string;
};

/** The parts of GitHub's push payload that `RepoPush` carries. */
export type GitHubPushPayload = {
  ref: string;
  after: string;
  before?: string;
  forced?: boolean;
  /** `pushed_at` is in Unix seconds in push events. Other payloads have an ISO string there. */
  repository: { full_name: string; default_branch?: string | null; pushed_at?: number | string | null };
  head_commit: RepoPushCommit | null;
  commits: RepoPushCommit[];
  pusher?: { name: string } | null;
  sender?: { type?: string } | null;
};

/**
 * Tells the deliveries of one push from another push of the same commits. `stamp` is a time that every delivery of the
 * push repeats and that a later push changes. Null without one: a student can go from B back to A twice.
 */
export function pushEventId(push: Pick<RepoPush, "before" | "after">, stamp: string | null | undefined): string | null {
  return stamp ? `${push.before ?? ""}:${push.after}:${stamp}` : null;
}

/**
 * `pushEventId` for a Forgejo push, never null. The delivery id in the request's headers can't be used: redelivering
 * from the hook's settings repeats the payload under a new one (`ReplayHookTask` in Forgejo's models/webhook). Without
 * `repository.updated_at`, the id starts with `unstamped:` and the same move of the branch made twice has the same one.
 * `promote_push_direct_submission` therefore takes it for a redelivery only until a push to another commit shows that the
 * branch has moved since.
 * The id is stored, so it holds only commit ids and the head's commit time, and never the repository or branch name.
 */
export function forgejoPushEventId(
  push: Pick<RepoPush, "before" | "after" | "headCommit" | "repositoryUpdatedAt">
): string {
  const head = push.headCommit?.timestamp || push.headCommit?.id || "";
  return pushEventId(push, push.repositoryUpdatedAt) ?? `unstamped:${push.before ?? ""}:${push.after}:${head}`;
}

function parseGitHubPushedAt(value: number | string | null | undefined): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(typeof value === "number" ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function fromGitHubPush(payload: GitHubPushPayload): RepoPush {
  return {
    provider: "github",
    repository: payload.repository.full_name,
    ref: payload.ref,
    after: payload.after,
    before: payload.before,
    forced: payload.forced,
    pushedAt: parseGitHubPushedAt(payload.repository?.pushed_at),
    defaultBranch: payload.repository?.default_branch,
    headCommit: payload.head_commit,
    commits: payload.commits,
    // GitHub always sends `pusher`. Not reading it unguarded keeps a malformed payload failing where it
    // did before, in whatever step needs it, rather than here.
    pusherName: payload.pusher?.name ?? "",
    ...(payload.sender?.type === "Bot" ? { isBotPush: true } : {})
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

/** The refs of `gradingTagForSha` (GradingTag.ts). */
const GRADING_TAG_PREFIXES = [
  "refs/tags/pawtograder-submit/",
  "refs/tags/pawtograder-preview/",
  "refs/tags/pawtograder-seed/"
];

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

  if (GRADING_TAG_PREFIXES.some((prefix) => push.ref.includes(prefix))) {
    // If we make a #submit commit, create a submission, dispatch a deadline-regrade preview, or
    // grade a seeded repository, creating the tag fires a push webhook. Ignore it on both GitHub
    // and Forgejo.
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
 *
 * `createdBy` replaces the push as the row's provenance.
 */
export async function recordCommitCheckRun(
  adminSupabase: SupabaseClient<Database>,
  studentRepo: RepositoryRow,
  push: RepoPush,
  commit: RepoPushCommit,
  scope: Sentry.Scope,
  createdBy = `${push.provider} push by ${push.pusherName}`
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
    created_by: createdBy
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

/** A pull request that GitHub lists for a commit. */
export interface CommitPullRequest {
  number: number;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  headRef: string;
  /** Null when the fork it came from is gone. */
  headRepoFullName: string | null;
}

/**
 * `created_by` of the commits that a seed's pull request put on the default branch. The deadline regrade functions skip
 * a row that starts with "manual trigger": no student pushed these commits as their work.
 */
export const SEED_MERGE_CREATED_BY = "manual trigger: group split merge";

/** The same for the commits that a seed pushed itself. `seed_reserve_grading_dispatch` writes it too. */
export const SEED_PUSH_CREATED_BY = "manual trigger: group split";

/** The seed job of an `import/split-job-<id>` branch, or null for any other branch. */
export function seedJobOfBranch(branch: string): number | null {
  const id = Number(branch.match(/^import\/split-job-([1-9]\d*)$/)?.[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/** Statuses in which the worker may have opened a pull request whose number it hasn't recorded. */
const MAY_HAVE_UNRECORDED_PR = new Set(["pending", "running", "pr_opened"]);

/**
 * How long before a pull request's `merged_at` GitHub can have made the push that merged it. GitHub moves the branch
 * first and sets `merged_at` after that, so the push is never the later one. Both are in whole seconds.
 */
export const SEED_MERGE_PUSH_WINDOW_MS = 15_000;

/** A seed job whose pull request was merged, GitHub's time of that merge, and the commit it made. */
export interface SeedMerge {
  jobId: number;
  mergedAt: string;
  mergeCommitSha: string;
}

/** What the job has recorded about the merge of its pull request. */
type RecordedSeedMerge = Pick<
  Database["public"]["Tables"]["repository_seed_jobs"]["Row"],
  "pr_merge_pushed_at" | "pr_merge_left_by_sha"
>;
const RECORDED_SEED_MERGE_COLUMNS = "pr_merge_pushed_at, pr_merge_left_by_sha";

/**
 * Whether its time allows this push to be the merge's own, and not a push back to it. It must be from
 * `[mergedAt - SEED_MERGE_PUSH_WINDOW_MS, mergedAt]`, and agree with the times recorded for the merge. The first
 * condition needs no record, so a push from a later second than the merge is turned down in any order of deliveries.
 *
 * The branch can only have left the merge commit after the merge made it, so a time under that commit counts even when it
 * is before `mergedAt`. Times under other commits say nothing about the merge. A push without a time can only be turned
 * down because the branch has left.
 */
function canBeSeedMergePush(
  push: RepoPush,
  { mergedAt, mergeCommitSha }: Pick<SeedMerge, "mergedAt" | "mergeCommitSha">,
  recorded: RecordedSeedMerge | null
): boolean {
  const pushedMs = push.pushedAt?.getTime() ?? NaN;
  const mergedMs = Date.parse(mergedAt);
  if (pushedMs > mergedMs || mergedMs - pushedMs > SEED_MERGE_PUSH_WINDOW_MS) return false;
  const recordedMs = Date.parse(recorded?.pr_merge_pushed_at ?? "");
  if (Number.isFinite(pushedMs) && Number.isFinite(recordedMs) && pushedMs !== recordedMs) return false;
  const leftBySha = recorded?.pr_merge_left_by_sha as Record<string, string> | undefined;
  const leftMs = Date.parse(leftBySha?.[mergeCommitSha] ?? "");
  return !Number.isFinite(leftMs) || pushedMs < leftMs;
}

/**
 * The seed job whose pull request (`import/split-job-<id>`, ADR 1 section 4.B.5) this push to the default branch
 * merged, or null. Neither webhook path may turn that push into the merging student's submission: the job grades it
 * itself if the instructor asked for that, by its own rules on deadlines and late tokens.
 *
 * GitHub says which pull request the commit merged. Somebody can use the seed's branch again for a pull request of their
 * own, so once the job has a number only that one counts. The push can come before the worker has recorded the number.
 * Until then, and only while the job is active, the branch is enough. That includes a pull request in
 * `pr_closed_numbers`: one that is merged was reopened since the retry, and the worker takes it too (`#findPr` in
 * gitSync/seedRepo.ts), so the answer is the same before and after it has. The
 * files and the message prove nothing: a student can commit the planned files, and whoever merges can edit both. A force
 * push back to the merge is the student's own choice, not the merge.
 *
 * So is a fast-forward back to it, after a force push to its parent. GitHub names the same pull request for that push,
 * and only the time tells them apart. It is not the merge if it was made after the pull request's `merged_at`, or more
 * than `SEED_MERGE_PUSH_WINDOW_MS` before it. That holds in whatever order the deliveries arrive. For a push back that is
 * not later than `merged_at`, the recorded times decide: it is not the merge if the merge's push is recorded with another
 * time (`recordSeedMergePush`), or from the first time that the branch left the merge (`recordSeedMergeBranchLeft`), also
 * if that was before `merged_at`. A late delivery of the merge itself repeats the merge's time, from before the branch
 * left. Within one second the two look the same, and once the branch has left, the push then counts as the student's: an
 * extra submission can be put right, a missing one is not noticed.
 *
 * The recorded times are read after GitHub answers, because another delivery can save them while this one waits. One can
 * still save them after that, so the answer is final only once `recordSeedMergePush` confirms it.
 *
 * `listPullRequests` is only called for a repository that a seed was planned for.
 */
export async function findSeedMergePush(
  adminSupabase: SupabaseClient<Database>,
  push: RepoPush,
  repositoryId: number,
  listPullRequests: (repository: string, sha: string) => Promise<CommitPullRequest[]>,
  scope: Sentry.Scope
): Promise<SeedMerge | null> {
  if (push.provider !== "github" || push.forced || push.before === push.after) return null;
  const { data: jobs, error } = await adminSupabase
    .from("repository_seed_jobs")
    .select("id, status, planned_result_sha, pr_number, seed_ordered_at, created_at")
    .eq("target_repository_id", repositoryId)
    .eq("mode", "seed_main");
  if (error) {
    // Thrown, so that the delivery is retried. Guessing "no" would create the submission this prevents.
    scope.setTag("error_source", "seed_merge_lookup_failed");
    throw error;
  }
  const allJobs = jobs ?? [];
  const jobOrderKey = (j: { id: number; seed_ordered_at?: string | null; created_at?: string | null }) => {
    const raw = j.seed_ordered_at ?? j.created_at ?? null;
    const ms = raw ? Date.parse(raw) : Number.NaN;
    return [Number.isFinite(ms) ? ms : 0, j.id] as const;
  };
  const isSupersededFailed = (j: (typeof allJobs)[number]) => {
    if (j.status !== "failed") return false;
    const [jMs, jId] = jobOrderKey(j);
    return allJobs.some((other) => {
      if (other.id === j.id || other.status === "cancelled") return false;
      const [oMs, oId] = jobOrderKey(other);
      return oMs > jMs || (oMs === jMs && oId > jId);
    });
  };
  // The plan is saved before anything is pushed.
  const planned = new Map(
    allJobs.filter((j) => j.planned_result_sha !== null && !isSupersededFailed(j)).map((j) => [j.id, j])
  );
  if (planned.size === 0) return null;
  for (const pr of await listPullRequests(push.repository, push.after)) {
    const job = planned.get(seedJobOfBranch(pr.headRef) ?? 0);
    if (
      job &&
      (job.pr_number === null ? MAY_HAVE_UNRECORDED_PR.has(job.status) : job.pr_number === pr.number) &&
      pr.mergedAt !== null &&
      pr.mergeCommitSha === push.after &&
      pr.headRepoFullName?.toLowerCase() === push.repository.toLowerCase()
    ) {
      const merge: SeedMerge = { jobId: job.id, mergedAt: pr.mergedAt, mergeCommitSha: pr.mergeCommitSha };
      const { data: times, error: timesError } = await adminSupabase
        .from("repository_seed_jobs")
        .select(RECORDED_SEED_MERGE_COLUMNS)
        .eq("id", job.id)
        .maybeSingle();
      if (timesError) {
        scope.setTag("error_source", "seed_merge_times_lookup_failed");
        throw timesError;
      }
      if (!canBeSeedMergePush(push, merge, times)) continue;
      return merge;
    }
  }
  return null;
}

/**
 * Saves the push that merged the seed's pull request: its time for `findSeedMergePush`, and its commit for
 * `recordSeedMergeBranchLeft`. Each is saved once, so a redelivery or a push back to the merge can't replace it.
 *
 * Returns whether the push is the merge's own, and so must not become a submission. A push from after the merge never
 * is, and saves nothing. Between `findSeedMergePush` and this, another delivery can save the merge's time or that the
 * branch left, so both are read before anything is saved and again at the end, also for a push without a time. A
 * redelivery of the saved push gets true again.
 */
export async function recordSeedMergePush(
  adminSupabase: SupabaseClient<Database>,
  push: RepoPush,
  merge: SeedMerge,
  scope: Sentry.Scope
): Promise<boolean> {
  const fail = (error: unknown): never => {
    // Thrown, so that the delivery is retried.
    scope.setTag("error_source", "seed_merge_record_failed");
    throw error;
  };
  const canBeMerge = async () => {
    const { data: recorded, error } = await adminSupabase
      .from("repository_seed_jobs")
      .select(RECORDED_SEED_MERGE_COLUMNS)
      .eq("id", merge.jobId)
      .maybeSingle();
    if (error) fail(error);
    return canBeSeedMergePush(push, merge, recorded);
  };
  if (!(await canBeMerge())) return false;

  // Saves nothing if the branch has left the merge by now: the time of a push back would make the merge's own push look
  // like a student's when that arrives.
  // function-grants: service-role
  const { error: claimError } = await adminSupabase.rpc("claim_seed_merge_push", {
    p_job_id: merge.jobId,
    p_merge_sha: merge.mergeCommitSha,
    p_pushed_at: push.pushedAt?.toISOString()
  });
  if (claimError) fail(claimError);
  return await canBeMerge();
}

/**
 * Saves when this push moved the default branch off the commit it was on, so that `findSeedMergePush` can tell a push
 * back to a seed's merge from the merge. Call it for a push to the default branch that is not a seed's merge.
 *
 * Deliveries can be out of order: a force push off the merge can come before anything has recorded the merge commit.
 * Any force push is therefore saved, under the commit it left. One that left another commit than the merge is never
 * looked up. Each commit keeps its earliest time, because a later one would let a push back from before it pass for the
 * merge.
 */
export async function recordSeedMergeBranchLeft(
  adminSupabase: SupabaseClient<Database>,
  push: RepoPush,
  repositoryId: number,
  scope: Sentry.Scope
): Promise<void> {
  if (push.provider !== "github" || !push.before || push.before === push.after) return;
  // function-grants: service-role
  const { error } = await adminSupabase.rpc("record_seed_merge_branch_left", {
    p_repository_id: repositoryId,
    p_before_sha: push.before,
    p_left_at: (push.pushedAt ?? new Date()).toISOString(),
    p_forced: push.forced === true
  });
  if (error) {
    scope.setTag("error_source", "seed_merge_left_record_failed");
    throw error;
  }
}

/**
 * Whether the worker pushed these commits for a seed of the repository, to the default branch or to the branch of the
 * seed's pull request. Its commits bring the source's history with them, and none of them is a push of the target's.
 *
 * The commit must be one that a job planned or ended with, and either an app pushed it or its message is the one that
 * the worker gives that job's commit. The commit alone is not enough: a seed that had nothing to change ends with a
 * commit that the students pushed.
 */
export async function isDirectSeedPush(
  adminSupabase: SupabaseClient<Database>,
  push: RepoPush,
  repositoryId: number,
  scope: Sentry.Scope
): Promise<boolean> {
  const message = push.headCommit?.message ?? "";
  const namedJob = message.split("\n", 1)[0].includes("[skip ci]")
    ? Number(message.match(/^Pawtograder-Seed-Job-Id: (\d+)$/m)?.[1])
    : NaN;
  if (!push.isBotPush && Number.isNaN(namedJob)) return false;
  const { data: jobs, error } = await adminSupabase
    .from("repository_seed_jobs")
    .select("id, planned_result_sha, result_sha")
    .eq("target_repository_id", repositoryId)
    .eq("mode", "seed_main");
  if (error) {
    // Thrown, so that the delivery is retried: the row that is written next is never changed afterwards.
    scope.setTag("error_source", "seed_push_lookup_failed");
    throw error;
  }
  return (jobs ?? []).some(
    (job) =>
      (job.planned_result_sha === push.after || job.result_sha === push.after) &&
      (push.isBotPush || job.id === namedJob)
  );
}
