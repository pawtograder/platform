import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { TZDate } from "npm:@date-fns/tz";
import Bottleneck from "npm:bottleneck";
import { AssignmentCreateAllReposRequest, AssignmentGroup } from "../_shared/FunctionTypes.d.ts";
import * as github from "../_shared/GitHubWrapper.ts";
import { getGitProvider } from "../_shared/GitProvider.ts";
import { assertUserIsInstructor, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import { forkUpstreamColumn, markRepositoryReady, recordCreatedRepo } from "../_shared/assignmentRepoSource.ts";
import { isReadyForPermissionSync, syncAuthoritativeGroupRepoPermissions } from "../_shared/repoPermissionUsernames.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { shouldSkipRealGithubForE2eFixture } from "../_shared/e2eGithubGuard.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  resolveRepoCreationStrategy,
  type AssignmentForRepoCreation,
  type RepoCreationStrategy,
  type SourceRepoRow,
  type StudentIdentity
} from "../_shared/repoCreationStrategy.ts";
import type { BranchProtectionConfig } from "../_shared/branchProtection.ts";
import {
  describeSettledSummary,
  emptySettledSummary,
  mergeSettledSummaries,
  summarizeSettled,
  type SettledSummary
} from "../_shared/settledSummary.ts";
import { waitUntilWithSentryFlush } from "../_shared/SentryInit.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

// Declare EdgeRuntime for type safety
declare const EdgeRuntime: {
  waitUntil(promise: Promise<unknown>): void;
};

type RepoToCreate = {
  name: string;
  assignment_group?: AssignmentGroup;
  profile_id?: string;
  student_github_usernames: string[];
};

// Rate limiter to ensure no more than 20 concurrent operations
const rateLimiter = new Bottleneck({
  maxConcurrent: 30,
  minTime: 0 // No minimum time between requests
});

async function ensureRepoCreated({ org, repo, scope }: { org: string; repo: string; scope: Sentry.Scope }) {
  let repoExists = false;
  let attempts = 0;
  const maxAttempts = 10;
  while (!repoExists && attempts < maxAttempts) {
    try {
      scope?.setTag("ensure_repo_created_attempt", attempts.toString());
      const repoName = repo.split("/")[1];
      const repoData = await github.getRepo(org, repoName, scope);
      if (repoData && repoData.size > 0) {
        repoExists = true;
        scope?.setTag("ensure_repo_created_repo_data", JSON.stringify(repoData));
      } else {
        scope?.setTag("ensure_repo_created_repo_data", JSON.stringify(repoData));
        await new Promise((resolve) => setTimeout(resolve, 3000));
        attempts++;
      }
    } catch (e) {
      // A freshly-created repo can 404 briefly until GitHub finishes
      // provisioning it — retry those. Anything else is a real error.
      if (e instanceof Error && e.message.includes("Not Found")) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        attempts++;
      } else {
        throw e;
      }
    }
  }
  if (!repoExists) {
    throw new Error(`Repo ${repo} did not become ready after ${maxAttempts} attempts`);
  }
}

const PAGE_SIZE = 1000;

/** Every row of a query. PostgREST returns at most 1000 at a time, without saying that there are more. */
async function fetchAllRows<T>(
  what: string,
  fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await fetchPage(rows.length, rows.length + PAGE_SIZE - 1);
    if (error) throw new UserVisibleError(`Error fetching ${what}: ${error.message}`);
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}

/**
 * The assignment's repositories, without those of archived groups. They are kept as they were: with no members, the
 * sync below would mark one not ready, and the reconciler would try to create it again.
 */
async function fetchLiveRepositories(adminSupabase: SupabaseClient<Database>, assignmentId: number) {
  const profiles =
    "profiles(user_roles!user_roles_private_profile_id_fkey(users(github_username), github_org_confirmed))";
  const members = "assignment_groups_members(*,user_roles(users(github_username), github_org_confirmed))";
  const [individual, group] = await Promise.all([
    fetchAllRows("the assignment's repositories", (from, to) =>
      adminSupabase
        .from("repositories")
        .select(`*, assignment_groups(name, archived_at, ${members}), ${profiles}`)
        .eq("assignment_id", assignmentId)
        .is("assignment_group_id", null)
        .order("id")
        .range(from, to)
    ),
    fetchAllRows("the assignment's group repositories", (from, to) =>
      adminSupabase
        .from("repositories")
        .select(`*, assignment_groups!inner(name, archived_at, ${members}), ${profiles}`)
        .eq("assignment_id", assignmentId)
        .is("assignment_groups.archived_at", null)
        .order("id")
        .range(from, to)
    )
  ]);
  return [...individual, ...group];
}

const SOURCE_REPO_SELECT =
  "repository, profile_id, assignment_group_id, is_github_ready, creation_error, assignment_groups(name, archived_at)";

/**
 * The source assignment's repositories, and separately any other that one of `upstreams` names. The others can belong
 * to an earlier source assignment, so a new repository must never be matched against them.
 */
async function fetchSourceRepos(
  adminSupabase: SupabaseClient<Database>,
  sourceAssignmentId: number,
  upstreams: string[]
): Promise<{ sourceAssignmentRepos: SourceRepoRow[]; recordedUpstreamRepos: SourceRepoRow[] }> {
  const rows = await fetchAllRows("source assignment repositories", (from, to) =>
    adminSupabase
      .from("repositories")
      .select(SOURCE_REPO_SELECT)
      .eq("assignment_id", sourceAssignmentId)
      .order("id")
      .range(from, to)
  );
  const known = new Set(rows.map((r) => r.repository));
  const others = [...new Set(upstreams)].filter((upstream) => !known.has(upstream));
  const recorded: typeof rows = [];
  // In parts, so the request URL stays short.
  for (let i = 0; i < others.length; i += 50) {
    const { data, error } = await adminSupabase
      .from("repositories")
      .select(SOURCE_REPO_SELECT)
      .in("repository", others.slice(i, i + 50));
    if (error) throw new UserVisibleError(`Error fetching recorded fork sources: ${error.message}`);
    recorded.push(...data);
  }
  const toSourceRepo = (r: (typeof rows)[number]): SourceRepoRow => ({
    repository: r.repository,
    profile_id: r.profile_id,
    assignment_group_id: r.assignment_group_id,
    group_name: r.assignment_groups?.name ?? null,
    group_archived_at: r.assignment_groups?.archived_at ?? null,
    is_github_ready: r.is_github_ready,
    creation_error: r.creation_error
  });
  return { sourceAssignmentRepos: rows.map(toSourceRepo), recordedUpstreamRepos: recorded.map(toSourceRepo) };
}

async function ensureExistingRepoCreated({
  repo,
  assignment,
  adminSupabase,
  courseId,
  assignmentId,
  scope: requestScope,
  assignmentForStrategy,
  branchProtection,
  sourceAssignmentRepos,
  recordedUpstreamRepos
}: {
  repo: any;
  assignment: any;
  adminSupabase: any;
  courseId: number;
  assignmentId: number;
  scope: Sentry.Scope;
  assignmentForStrategy: AssignmentForRepoCreation;
  branchProtection: BranchProtectionConfig;
  sourceAssignmentRepos: SourceRepoRow[];
  recordedUpstreamRepos: SourceRepoRow[];
}) {
  const [org, repoName] = repo.repository.split("/");
  // PER-JOB SCOPE. The caller fans this function out over every existing repo with
  // `Promise.allSettled` + a rate limiter, up to 30 in flight, and passes the SAME request scope to
  // all of them. Everything below writes repo-specific data to it: the `repository` and
  // `repo_creation_error` tags here, and — since the step-timing work — a
  // `step_timings_create_repo` context and tag set written by github.createRepo /
  // syncRepoPermissions on completion. On one shared object those writes overwrite each other, so
  // whichever job finished last decides what an unrelated capture reports, and a Sentry event for
  // repo N can carry repo M's timings. Cloning per job is the same invariant the async worker
  // already holds at github-async-worker/index.ts:613 (`_scope.clone()` per envelope), and
  // Scope.clone() copies tags/contexts/breadcrumbs by value, so the inherited request-level context
  // (assignment_id, course_id, github_org, ...) is preserved.
  const scope = requestScope?.clone() ?? requestScope;
  scope?.setTag("repository", repo.repository);

  let existingRepo: Awaited<ReturnType<typeof github.getRepo>> | null = null;
  try {
    existingRepo = await github.getRepo(org, repoName, scope);
  } catch (e) {
    if (!(e instanceof Error && e.message.includes("Not Found"))) {
      console.error(`Error checking repository ${repo.repository}:`, e);
      scope?.setTag("repo_check_error", "failed_to_check_repo_existence");
      // Rethrow for the same reason as the creation failure below: a repo whose existence we could
      // not determine has NOT been ensured, and reporting it as ensured is the fail-open this pass
      // exists to close.
      throw e;
    }
  }
  if (existingRepo && isReadyForPermissionSync(repo)) {
    console.log(`Repository ${repo.repository} exists in GitHub`);
    return;
  }
  console.log(
    existingRepo
      ? `Repository ${repo.repository} exists in GitHub, but its creation did not finish; finishing it...`
      : `Repository ${repo.repository} does not exist in GitHub, creating it...`
  );

  // Get student GitHub usernames for this repo
  let student_github_usernames: (string | null | undefined)[] = [];
  if (repo.assignment_groups?.assignment_groups_members) {
    student_github_usernames = repo.assignment_groups.assignment_groups_members
      .map((member: any) => member.user_roles.users.github_username)
      .filter((username: string | null | undefined) => username);
  } else if (repo.profiles?.user_roles?.users.github_username) {
    student_github_usernames = [repo.profiles.user_roles.users.github_username];
  }

  // Filter out falsy values and deduplicate
  const uniqueUsernames = [
    ...new Set(student_github_usernames.filter((username): username is string => Boolean(username)))
  ];

  if (uniqueUsernames.length === 0) {
    console.log(`No valid GitHub usernames found for repo ${repo.repository}, skipping creation`);
    return;
  }

  // Resolve creation strategy using the same logic the synchronous path uses.
  const student: StudentIdentity = {
    profile_id: repo.profile_id ?? undefined,
    assignment_group_id: repo.assignment_group_id ?? undefined,
    group_name: repo.assignment_groups?.name ?? undefined,
    fork_upstream_repository: repo.fork_upstream_repository
  };
  const strategy: RepoCreationStrategy =
    existingRepo && repo.synced_repo_sha && repo.fork_upstream_repository
      ? // The fork was made and recorded, so its parent can't change, whatever the assignment says now.
        { kind: "create", creationMethod: "fork", sourceRepo: repo.fork_upstream_repository }
      : resolveRepoCreationStrategy(assignmentForStrategy, student, sourceAssignmentRepos, recordedUpstreamRepos);
  const park = async (creation_error: string) => {
    const { error: parkError } = await adminSupabase
      .from("repositories")
      .update({ creation_error, is_github_ready: false })
      .eq("id", repo.id);
    if (parkError) throw parkError;
  };
  if (strategy.kind !== "create") {
    if (strategy.reason === "no_repo_mode") {
      console.log(`Skipping recreation of ${repo.repository}: ${strategy.reason}`);
      return;
    }
    // Report it, and when the repository it forks is gone, record that on the row where the instructor sees it.
    if (repo.fork_upstream_repository) await park(strategy.error);
    throw new UserVisibleError(`${repo.repository}: ${strategy.error}`);
  }

  try {
    // E2E fixtures must never hit real GitHub (tripping the org-wide circuit breaker). Skip
    // createRepo + syncRepoPermissions and mark the row ready with a fake SHA, matching every
    // other direct createRepo caller.
    if (shouldSkipRealGithubForE2eFixture({ org, courseSlug: assignment.classes!.slug, repoName })) {
      await adminSupabase
        .from("repositories")
        .update({ synced_repo_sha: `e2e-skip-${repoName}`, is_github_ready: true })
        .eq("id", repo.id);
      return;
    }
    if (existingRepo) {
      if (strategy.creationMethod === "fork") {
        github.assertAdoptedForkMatchesSource(existingRepo, repo.repository, strategy.sourceRepo);
      }
      // Throws while the repository is empty. A worker may still be filling it, and createRepo would delete it.
      await github.getDefaultBranchHeadSha(repo.repository, scope);
    }
    // From here on the repository may exist on GitHub, even if a later step fails. An error recorded by an
    // earlier attempt would let cleanup_unprovisioned_repositories() remove the row as never created. If the
    // request is denied or dies, reconcile_stuck_repo_creations() picks the row up again.
    const { data: marked, error: attemptError } = await adminSupabase
      .from("repositories")
      .update({
        creation_error: null,
        last_creation_attempt_at: new Date().toISOString()
      })
      .eq("id", repo.id)
      .select("id");
    if (attemptError) throw attemptError;
    // That cleanup may also have removed the row since it was read. Nothing would track the repository then.
    if (marked.length === 0) {
      console.log(`Skipping recreation of ${repo.repository}: its row was removed`);
      return;
    }
    // Create the repository via template-generate or fork as configured. One that exists already is verified again
    // and gets the settings that the unfinished attempt may have missed.
    const headSha = await getGitProvider().createRepo(
      org,
      repoName,
      strategy.sourceRepo,
      {
        creation_method: strategy.creationMethod,
        branch_protection: branchProtection
      },
      scope
    );

    await recordCreatedRepo(adminSupabase, repo.id, headSha, strategy);

    // Sync repository permissions
    const sync = (usernames: string[]) =>
      getGitProvider().syncRepoPermissions(org, repoName, assignment.classes!.slug!, usernames, scope);
    if (repo.assignment_group_id == null) {
      await sync(uniqueUsernames);
    } else {
      const { usernames } = await syncAuthoritativeGroupRepoPermissions(
        adminSupabase,
        repo.assignment_group_id,
        sync,
        repo.id
      );
      // The group was emptied or archived since, so its repository isn't one to mark ready.
      if (usernames.length === 0) return;
    }
    // The group can also be archived right here. Then its repository stays unready.
    if (!(await markRepositoryReady(adminSupabase, repo.id))) return;

    console.log(`Successfully created repository ${repo.repository} with head SHA ${headSha}`);
  } catch (createError) {
    console.error(`Error creating repository ${repo.repository}:`, createError);
    scope?.setTag("repo_creation_error", "failed_to_create_missing_repo");
    // Only a terminal failure is recorded, as for a new repository in createAllRepos.
    if (createError instanceof github.NonRetryableRepoError) await park(createError.message);
    // Rethrow. The per-repo isolation the old comment wanted is what the caller's
    // `Promise.allSettled` already provides, so this no longer stops the other repositories --
    // it only lets summarizeSettled see the failure. Swallowing it meant every settlement was
    // `fulfilled`, so `ensuredSummary.failed` was always 0 and a run where GitHub 5xx'd on
    // every pre-existing repo reported the same "All repository operations succeeded" as a
    // clean one.
    throw createError;
  }
}

export async function createAllRepos(courseId: number, assignmentId: number, scope: Sentry.Scope) {
  scope.setTag("assignment_id", assignmentId.toString());
  scope.setTag("course_id", courseId.toString());

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  const { data: classData } = await adminSupabase.from("classes").select("time_zone").eq("id", courseId).single();
  const timeZone = classData?.time_zone;
  // Get the assignment from supabase
  const { data: assignment, error: assignmentError } = await adminSupabase
    .from("assignments")
    .select(
      "*, assignment_groups(*,assignment_groups_members(*,user_roles(users(github_username),profiles!private_profile_id(id, name, sortable_name)))), classes(slug,github_org,user_roles(users(github_username), disabled, profiles!private_profile_id(id, name, sortable_name)))"
    ) // , classes(canvas_id), user_roles(user_id)')
    .eq("id", assignmentId)
    .is("assignment_groups.archived_at", null)
    .lte("release_date", TZDate.tz(timeZone || "America/New_York").toISOString())
    .eq("class_id", courseId)
    .single();
  if (assignmentError) {
    scope.setTag("db_error", "assignment_fetch_failed");
    scope.setTag("db_error_message", assignmentError.message);
    throw new UserVisibleError("Error fetching assignment: " + assignmentError.message);
  }
  if (!assignment) {
    scope.setTag("assignment_error", "not_found_or_not_released");
    throw new UserVisibleError("Assignment not found. Please be sure that the release date has passed.", 400);
  }

  scope.setTag("assignment_slug", assignment.slug || "unknown");
  scope.setTag("assignment_group_config", assignment.group_config || "unknown");
  scope.setTag("github_org", assignment.classes?.github_org || "unknown");
  scope.setTag("template_repo", assignment.template_repo || "none");
  scope.setTag("repo_mode", assignment.repo_mode || "template_only_staff");

  // Modes 'none' (upload) and 'no_submission' (manual grading, no artifact)
  // have no per-student repos to create. Return an EMPTY SUMMARY rather than
  // undefined: handleRequest now reads `summary.failed`, so a bare `return`
  // here crashes with a TypeError on exactly the assignments that have no work
  // to do. `deno check` would flag it, but `npm run typecheck:functions` ends
  // in `|| echo`, so a non-zero exit never fails CI.
  if (assignment.repo_mode === "none" || assignment.repo_mode === "no_submission") {
    console.log(`Assignment has repo_mode=${assignment.repo_mode}; skipping per-student repo creation`);
    return emptySettledSummary();
  }

  if (assignment.git_provider !== "github") {
    throw new UserVisibleError(
      "This assignment uses Forgejo. This action only creates GitHub repositories. No repositories were created.",
      400
    );
  }

  const branchProtection: BranchProtectionConfig = {
    blockForcePush: assignment.protect_block_force_push ?? true,
    requirePullRequest: assignment.protect_require_pull_request ?? false,
    requiredReviewers: assignment.protect_required_reviewers ?? 0
  };

  const assignmentForStrategy: AssignmentForRepoCreation = {
    id: assignment.id,
    repo_mode: assignment.repo_mode ?? "template_only_staff",
    template_repo: assignment.template_repo,
    source_assignment_id: assignment.source_assignment_id
  };

  // For mode 3, fetch the source assignment's per-student/group repos so each
  // new repo can fork the right upstream.
  const existingRepos = await fetchLiveRepositories(adminSupabase, assignmentId);
  console.log(`Found ${existingRepos.length} existing repos`);
  let sourceAssignmentRepos: SourceRepoRow[] = [];
  let recordedUpstreamRepos: SourceRepoRow[] = [];
  if (assignment.repo_mode === "fork_from_prior_assignment" && assignment.source_assignment_id) {
    ({ sourceAssignmentRepos, recordedUpstreamRepos } = await fetchSourceRepos(
      adminSupabase,
      assignment.source_assignment_id,
      existingRepos.flatMap((repo) => repo.fork_upstream_repository ?? [])
    ));
    scope.setTag("source_assignment_repo_count", String(sourceAssignmentRepos.length));
  }
  const studentsInAGroup = assignment.assignment_groups?.flatMap((group) =>
    group.assignment_groups_members.map((member) => member.profile_id)
  );
  // Find repos that need to be created
  const reposToCreate: RepoToCreate[] = [];
  if (assignment.group_config === "individual" || assignment.group_config === "both") {
    const individualRepos = assignment.classes!.user_roles.filter(
      (userRole) =>
        userRole.users.github_username &&
        !studentsInAGroup?.includes(userRole.profiles!.id) &&
        !userRole.disabled &&
        !existingRepos.find((repo) => repo.profile_id === userRole.profiles!.id)
    );
    reposToCreate.push(
      ...individualRepos.map((userRole) => ({
        name: `${assignment.classes?.slug}-${assignment.slug}-${userRole.users.github_username}`,
        profile_id: userRole.profiles!.id,
        student_github_usernames: [userRole.users.github_username!]
      }))
    );
  }
  if (assignment.group_config === "groups" || assignment.group_config === "both") {
    const groupRepos = assignment.assignment_groups
      ?.filter((group) => !existingRepos.find((repo) => repo.assignment_group_id === group.id))
      .map((group) => ({
        name: `${assignment.classes?.slug}-${assignment.slug}-group-${group.repo_slug}`,
        assignment_group: group,
        student_github_usernames: group.assignment_groups_members.map(
          (member) => member.user_roles.users.github_username!
        )
      }));
    reposToCreate.push(...groupRepos);
  }

  scope?.setTag("existing_repos_count", existingRepos.length.toString());
  scope?.setTag("repos_to_create_count", reposToCreate.length.toString());
  scope?.setTag("students_in_groups_count", studentsInAGroup?.length.toString() || "0");
  scope?.setTag("assignment_groups_count", assignment.assignment_groups?.length.toString() || "0");

  //Before creating repos, check to make sure template repo exists in GitHub, wait for it to exist
  // (mode 3 has no Pawtograder-owned handout — the per-student forks resolve against the source
  // assignment's per-student repos, which already exist if students reached that assignment).
  if (assignment.repo_mode !== "fork_from_prior_assignment" && assignment.template_repo) {
    await ensureRepoCreated({ org: assignment.classes!.github_org!, repo: assignment.template_repo, scope });
  }

  //Check that all existing repos in DB actually exist in GitHub, create them if they don't
  // Summarized, not discarded: this is the same bare `allSettled` shape that settledSummary.ts was
  // written for, and a run where GitHub 5xx'd on every pre-existing repo reported exactly the same
  // success as a clean one.
  let ensuredSummary: SettledSummary = emptySettledSummary();
  let reposToSync: typeof existingRepos = [];
  if (existingRepos.length > 0) {
    console.log(`Checking ${existingRepos.length} existing repositories in GitHub...`);
    const ensured = await Promise.allSettled(
      existingRepos.map((repo) =>
        rateLimiter.schedule(() =>
          ensureExistingRepoCreated({
            repo,
            assignment,
            adminSupabase,
            courseId,
            assignmentId,
            scope,
            assignmentForStrategy,
            branchProtection,
            sourceAssignmentRepos,
            recordedUpstreamRepos
          })
        )
      )
    );
    ensuredSummary = summarizeSettled(ensured, { label: "ensure" });
    // The sync below gives students access and marks repositories ready, so it leaves out every repository that
    // failed here or is still unfinished. The rows are read again because this pass changes them.
    const finished = new Set(
      (
        await fetchAllRows("the assignment's repositories", (from, to) =>
          adminSupabase
            .from("repositories")
            .select("id, is_github_ready, synced_repo_sha, creation_error")
            .eq("assignment_id", assignmentId)
            .order("id")
            .range(from, to)
        )
      )
        .filter(isReadyForPermissionSync)
        .map((row) => row.id)
    );
    reposToSync = existingRepos.filter((repo, i) => ensured[i].status === "fulfilled" && finished.has(repo.id));
  }

  const createRepo = async (
    name: string,
    github_username: string[],
    profile_id: string | null,
    assignmentGroup: AssignmentGroup | null
  ) => {
    // Group repos MUST carry the `-group-` infix so this name matches every other
    // site that derives it (the SQL enqueue existence-check, autograder-create-repos-for-student,
    // github-user-sync). Omitting it produces a divergent name and a duplicate repo enqueue.
    const repoName = `${assignment.classes?.slug}-${assignment.slug}-${assignmentGroup ? "group-" + assignmentGroup.repo_slug : github_username[0]}`;
    console.log(`Creating repo ${repoName} for ${name}`);

    const strategy = resolveRepoCreationStrategy(
      assignmentForStrategy,
      {
        profile_id: profile_id ?? undefined,
        assignment_group_id: assignmentGroup?.id ?? undefined,
        group_name: assignmentGroup?.name ?? undefined,
        display_name: name
      },
      sourceAssignmentRepos
    );
    if (strategy.kind !== "create") {
      console.log(
        `Skipping repo ${repoName}: ${strategy.kind === "skip" ? `${strategy.reason}${strategy.reason === "missing_source" ? ` (${strategy.error})` : ""}` : "unknown"}`
      );
      return;
    }

    // Per-job clone, for the same reason as ensureExistingRepoCreated above: this closure is fanned
    // out over every repo to create (up to 30 concurrent) with one shared request scope, and both
    // the capture below and the two github.* calls write repo-specific data to whatever scope they
    // are given.
    const jobScope = scope?.clone() ?? scope;
    jobScope?.setTag("repository", `${assignment.classes!.github_org!}/${repoName}`);
    const { error, data: dbRepo } = await adminSupabase
      .from("repositories")
      .insert({
        profile_id: profile_id,
        assignment_group_id: assignmentGroup?.id,
        assignment_id: assignmentId,
        repository: assignment.classes!.github_org! + "/" + repoName,
        class_id: courseId,
        synced_handout_sha: assignment.latest_template_sha,
        ...forkUpstreamColumn(strategy)
      })
      .select("id")
      .single();
    if (error) {
      console.error(error);
      Sentry.captureException(error, jobScope);
      throw new UserVisibleError(`Error creating repo, repo not created: ${error}`);
    }
    if (!dbRepo) {
      throw new UserVisibleError(
        `Error creating repo: No repo created for ${assignment.classes!.github_org! + "/" + repoName}`
      );
    }

    try {
      // E2E fixtures must never hit real GitHub (tripping the org-wide circuit breaker). Skip
      // createRepo + syncRepoPermissions and mark the row ready with a fake SHA, matching every other
      // direct createRepo caller.
      if (
        shouldSkipRealGithubForE2eFixture({
          org: assignment.classes!.github_org,
          courseSlug: assignment.classes!.slug,
          repoName
        })
      ) {
        await adminSupabase
          .from("repositories")
          .update({ synced_repo_sha: `e2e-skip-${repoName}`, is_github_ready: true })
          .eq("id", dbRepo.id);
        return;
      }
      const headSha = await getGitProvider().createRepo(
        assignment.classes!.github_org!,
        repoName,
        strategy.sourceRepo,
        {
          creation_method: strategy.creationMethod,
          branch_protection: branchProtection
        },
        jobScope
      );
      await recordCreatedRepo(adminSupabase, dbRepo.id, headSha, strategy);
      const sync = (usernames: string[]) =>
        getGitProvider().syncRepoPermissions(
          assignment.classes!.github_org!,
          repoName,
          assignment.classes!.slug!,
          usernames,
          jobScope
        );
      if (assignmentGroup) {
        // If this throws, it queues a sync, which also runs when the group is archived and the row stays unready.
        const { archived } = await syncAuthoritativeGroupRepoPermissions(
          adminSupabase,
          assignmentGroup.id,
          sync,
          dbRepo.id
        );
        if (archived) return;
      } else {
        await sync(github_username);
      }
      // Leaves the row unready when the group was archived since.
      await markRepositoryReady(adminSupabase, dbRepo.id);
    } catch (e) {
      console.log(`Error creating repo: ${repoName}`);
      console.error(e);
      // Keep the row. Deleting it orphaned any repo that GitHub had already created, and — because
      // reconcile_stuck_repo_creations only scans rows with is_github_ready = false — it also hid
      // the failure from the one mechanism that would have repaired it.
      //
      // Only a TERMINAL failure records creation_error, matching autograder-create-repos-for-student
      // and github-user-sync: a recorded error parks the row for an instructor and the reconciler
      // deliberately skips it, while NULL leaves it eligible for the 15-minute retry sweep.
      if (e instanceof github.NonRetryableRepoError) {
        await adminSupabase.from("repositories").update({ creation_error: e.message }).eq("id", dbRepo.id);
      }
      throw new UserVisibleError(`Error creating repo ${repoName}: ${e}`);
    }
  };
  const createdSummary = summarizeSettled(
    await Promise.allSettled(
      reposToCreate.map((repo) =>
        rateLimiter.schedule(() =>
          createRepo(repo.name, repo.student_github_usernames, repo.profile_id ?? null, repo.assignment_group ?? null)
        )
      )
    ),
    { label: "create" }
  );
  let syncedSummary: SettledSummary = emptySettledSummary();
  if (reposToSync.length > 0) {
    syncedSummary = summarizeSettled(
      await Promise.allSettled(
        reposToSync.map((repo) =>
          rateLimiter.schedule(async () => {
            const [org, repoName] = repo.repository.split("/");
            let student_github_usernames: (string | null | undefined)[] = [];
            if (repo.assignment_groups?.assignment_groups_members) {
              student_github_usernames = repo.assignment_groups.assignment_groups_members
                .filter((member) => member.user_roles.github_org_confirmed)
                .map((member) => member.user_roles.users.github_username)
                .filter((username) => username); // Filter out falsy values
            } else {
              const github_username = repo.profiles?.user_roles?.users.github_username;
              if (github_username && repo.profiles?.user_roles?.github_org_confirmed) {
                student_github_usernames = [github_username];
              }
            }

            // Deduplicate and filter out any remaining falsy values
            const uniqueUsernames = [
              ...new Set(student_github_usernames.filter((username): username is string => Boolean(username)))
            ];

            // Skip if no valid usernames
            if (uniqueUsernames.length === 0) {
              console.log(`No valid github usernames for repo ${repo.repository}`);
              await adminSupabase
                .from("repositories")
                .update({
                  is_github_ready: false
                })
                .eq("id", repo.id);
              return;
            }

            // Per-job clone, same invariant as the two fan-outs above: syncRepoPermissions writes a
            // `step_timings_sync_repo_permissions` context and tag set to whatever scope it is
            // handed, and this map runs concurrently over every existing repo.
            const jobScope = scope?.clone() ?? scope;
            jobScope?.setTag("repository", repo.repository);
            const sync = (usernames: string[]) =>
              getGitProvider().syncRepoPermissions(org, repoName, assignment.classes!.slug!, usernames, jobScope);
            if (repo.assignment_group_id !== null) {
              // The list above was read when this run began, so the group is read again, before and after the sync.
              // Incomplete removals throw, for the reason below.
              const { usernames } = await syncAuthoritativeGroupRepoPermissions(
                adminSupabase,
                repo.assignment_group_id,
                sync,
                repo.id
              );
              // The group was emptied or archived since, so its repository isn't one to mark ready.
              if (usernames.length === 0) return;
            }
            const removalsSkipped = repo.assignment_group_id === null && (await sync(uniqueUsernames)).removalsSkipped;
            // A sync that could not read the staff roster skipped every removal, so it did only half
            // the job. Leaving is_github_ready = false (with creation_error still NULL) is what keeps
            // the row inside reconcile_stuck_repo_creations' 15-minute sweep; writing `true` here
            // would make a half-done sync indistinguishable from a complete one and let a dropped
            // student keep push access with nothing scheduled to fix it.
            if (removalsSkipped) {
              throw new Error(
                `Staff roster unavailable while syncing ${repo.repository}; collaborator removals were skipped`
              );
            }
            // Leaves the row as it is when the group was archived since, or when it was ready without a recorded
            // commit already.
            await markRepositoryReady(adminSupabase, repo.id);
          })
        )
      ),
      { label: "sync" }
    );
  }

  const summary = mergeSettledSummaries([ensuredSummary, createdSummary, syncedSummary]);
  if (summary.failed > 0) {
    // Was `console.log("All repos created + synced")` unconditionally, which is how a run where
    // every repo failed still reported success.
    console.error(`Repo creation finished with failures: ${describeSettledSummary(summary)}`);
    scope?.setTag("repo_creation_failed_count", String(summary.failed));
    scope?.setContext("repo_creation", {
      attempted: summary.attempted,
      succeeded: summary.succeeded,
      failed: summary.failed,
      reasons: summary.reasons,
      truncated_reasons: summary.truncatedReasons
    });
    Sentry.withScope((s) => {
      s.setFingerprint(["assignment-create-all-repos-partial-failure"]);
      Sentry.captureMessage(`assignment-create-all-repos: ${summary.failed}/${summary.attempted} failed`, s);
    });
  } else {
    console.log(`All repos created + synced (${summary.succeeded}/${summary.attempted})`);
  }
  return summary;
}

async function handleRequest(req: Request, scope: Sentry.Scope) {
  scope?.setTag("function", "assignment-create-all-repos");
  // Check for edge function secret authentication
  const edgeFunctionSecret = req.headers.get("x-edge-function-secret");
  const expectedSecret = Deno.env.get("EDGE_FUNCTION_SECRET") || "some-secret-value";

  let courseId: number;
  let assignmentId: number;

  if (edgeFunctionSecret && expectedSecret && edgeFunctionSecret === expectedSecret) {
    // For reasons that are not clear, we set it up so call_edge_function_internal will send params as GET, even on a POST?
    const url = new URL(req.url);
    const course_id = Number.parseInt(url.searchParams.get("courseId")!);
    const assignment_id = Number.parseInt(url.searchParams.get("assignmentId")!);
    // Edge function secret authentication - get parameters from request body
    courseId = course_id;
    assignmentId = assignment_id;
    scope?.setTag("Source", "edge-function-secret");

    const handler = async () => {
      try {
        await createAllRepos(courseId, assignmentId, scope);
      } catch (error) {
        console.error("Background task failed:", error);
        Sentry.captureException(error, scope);
      }
    };
    waitUntilWithSentryFlush(handler());

    return new Response(
      JSON.stringify({
        message: "Repository creation started in background",
        courseId,
        assignmentId
      }),
      {
        status: 202,
        headers: { "Content-Type": "application/json" }
      }
    );
  } else {
    // JWT authentication - get parameters from request body and validate instructor permissions
    const { courseId: cId, assignmentId: aId } = (await req.json()) as AssignmentCreateAllReposRequest;
    courseId = cId;
    assignmentId = aId;
    await assertUserIsInstructor(courseId, req.headers.get("Authorization")!);
    scope?.setTag("Source", "jwt");

    // Await the task completion
    const summary = await createAllRepos(courseId, assignmentId, scope);

    // This path waits for the work, so the caller is entitled to the real answer. Reporting
    // "All repositories created successfully" while N students have no repo is the failure this
    // fixes: the instructor moves on, and nobody looks again until someone cannot submit.
    //
    // Phrased in OPERATIONS, never "N of M repositories". The merged summary covers three passes
    // (ensure, create, sync) and two of them iterate the same existingRepos, so `attempted` exceeds
    // the number of repositories -- 20 existing + 5 new is 45 attempts over 25 repos. Calling that a
    // repository count is the same lie describeBulkReleaseResult was written to stop telling.
    if (summary.failed > 0) {
      throw new UserVisibleError(
        `${summary.failed} of ${summary.attempted} repository operations failed ` +
          `(${summary.succeeded} succeeded; some repositories may have been created). ` +
          describeSettledSummary(summary)
      );
    }

    return new Response(
      JSON.stringify({
        message: `All repository operations succeeded (${summary.succeeded}/${summary.attempted})`,
        courseId,
        assignmentId,
        attempted: summary.attempted,
        succeeded: summary.succeeded,
        failed: summary.failed
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
}

Deno.serve(async (req) => {
  return await wrapRequestHandler(req, handleRequest);
});
