import { createClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { TZDate } from "npm:@date-fns/tz";
import Bottleneck from "npm:bottleneck";
import { AssignmentCreateAllReposRequest, AssignmentGroup } from "../_shared/FunctionTypes.d.ts";
import * as github from "../_shared/GitHubWrapper.ts";
import { getGitProvider } from "../_shared/GitProvider.ts";
import { assertUserIsInstructor, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import { sanitizeRepoNameComponent } from "../_shared/repoNames.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { shouldSkipRealGithubForE2eFixture } from "../_shared/e2eGithubGuard.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  resolveRepoCreationStrategy,
  type AssignmentForRepoCreation,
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

async function ensureExistingRepoCreated({
  repo,
  assignment,
  adminSupabase,
  courseId,
  assignmentId,
  scope: requestScope,
  assignmentForStrategy,
  branchProtection,
  sourceAssignmentRepos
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

  // For an unready row with no recorded `synced_repo_sha` (either a newly recreated assignment
  // whose predecessor's low-priority archive may still be pending, OR a gen-0 partial creation /
  // parked row), NEVER trust `getRepo` as proof that provisioning completed: route straight into
  // `createRepo` (which drains any pending archive first, then creates fresh or safely adopts/
  // repairs a genuine partial creation, syncs permissions, and marks the row ready).
  const needsProvisioningOrRepair = !repo.is_github_ready && repo.synced_repo_sha === null;
  let repoMissingOrNeedsProvisioning = needsProvisioningOrRepair;
  if (!needsProvisioningOrRepair) {
    try {
      // Check if the repository exists in GitHub
      await github.getRepo(org, repoName, scope);
      console.log(`Repository ${repo.repository} exists in GitHub`);
    } catch (e) {
      if (e instanceof Error && e.message.includes("Not Found")) {
        repoMissingOrNeedsProvisioning = true;
      } else {
        // Some other error occurred while checking repo existence
        console.error(`Error checking repository ${repo.repository}:`, e);
        scope?.setTag("repo_check_error", "failed_to_check_repo_existence");
        scope?.setTag("repository", repo.repository);
        // Rethrow for the same reason as the creation failure above: a repo whose existence we could
        // not determine has NOT been ensured, and reporting it as ensured is the fail-open this pass
        // exists to close.
        throw e;
      }
    }
  }

  if (repoMissingOrNeedsProvisioning) {
    console.log(
      needsProvisioningOrRepair
        ? `Repository ${repo.repository} is unready with no synced_repo_sha; draining pending archives and provisioning/repairing...`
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
      group_name: repo.assignment_groups?.name ?? undefined
    };
    const strategy = resolveRepoCreationStrategy(assignmentForStrategy, student, sourceAssignmentRepos);
    if (strategy.kind !== "create") {
      console.log(
        `Skipping recreation of ${repo.repository}: ${strategy.kind === "skip" ? strategy.reason : "unknown"}`
      );
      return;
    }

    const createdRepoRef: { id?: number; created?: boolean } = {};
    const ownershipVerifiedAt = new Date().toISOString();
    let expectedArchiveGeneration: number | null = null;
    const isExistingRepoStillOwned = async (): Promise<boolean> => {
      const { data: liveRow, error: liveErr } = await adminSupabase
        .from("repositories")
        .select("id, assignment_group_id, archive_generation, synced_repo_sha")
        .eq("id", repo.id)
        .maybeSingle();
      if (liveErr) throw liveErr;
      if (!liveRow) return false;
      if (expectedArchiveGeneration === null) {
        expectedArchiveGeneration = liveRow.archive_generation;
      } else if (liveRow.archive_generation !== expectedArchiveGeneration) {
        return false;
      }
      if (liveRow.assignment_group_id && liveRow.archive_generation > 0 && liveRow.synced_repo_sha === null) {
        const { count, error: countErr } = await adminSupabase
          .from("assignment_groups_members")
          .select("id", { count: "exact", head: true })
          .eq("assignment_group_id", liveRow.assignment_group_id);
        if (countErr) throw countErr;
        if ((count ?? 0) === 0) return false;
      }
      return true;
    };
    const compensateOrphanedExistingRepo = async () => {
      if (createdRepoRef.created !== true || typeof createdRepoRef.id !== "number") return;
      const { error: compensateErr } = await adminSupabase.rpc("enqueue_github_archive_repo", {
        p_class_id: courseId,
        p_org: org,
        p_repo: repoName,
        p_debug_id: `compensate-sync-create-${repo.id}`,
        p_git_provider: "github",
        p_queue_name: "async_calls",
        p_original_enqueued_at: ownershipVerifiedAt,
        p_expected_repo_id: createdRepoRef.id
      });
      if (compensateErr) {
        throw new Error(
          `Repository ${org}/${repoName} lost its DB owner after creation; failed to enqueue compensating archive: ${compensateErr.message}`
        );
      }
    };

    let createLease: github.CreateRepoLeaseHandle | null = null;
    try {
      if (!(await isExistingRepoStillOwned())) {
        console.log(`Skipping recreation of ${repo.repository}: repository row no longer owned`);
        return;
      }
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
      createLease = await github.acquireCreateRepoLease(adminSupabase, org, repoName, ownershipVerifiedAt);
      // Revalidate ownership & generation AFTER acquiring the lease so a concurrent delete/leave
      // that finished before lease acquisition cannot slip past the archive barrier.
      if (!(await isExistingRepoStillOwned())) {
        console.log(`Skipping recreation of ${repo.repository}: repository row no longer owned after lease`);
        return;
      }
      // Create the repository via template-generate or fork as configured.
      const headSha = await getGitProvider().createRepo(
        org,
        repoName,
        strategy.sourceRepo,
        {
          creation_method: strategy.creationMethod,
          branch_protection: branchProtection,
          create_enqueued_at: ownershipVerifiedAt,
          created_repo_ref: createdRepoRef,
          ensure_create_lease: () => createLease!.ensureLease(true),
          promote_create_lease: () => createLease!.promoteToActive(),
          create_lease_id: createLease.leaseId,
          create_lease_signal: createLease.signal
        },
        scope
      );

      await createLease.ensureLease(true);
      if (!(await isExistingRepoStillOwned())) {
        await compensateOrphanedExistingRepo();
        return;
      }

      if (createdRepoRef.created === true && headSha) {
        await github.persistProvisionedRepoBaselines(
          adminSupabase,
          {
            repoId: repo.id,
            expectedArchiveGeneration: expectedArchiveGeneration ?? 0,
            syncedRepoSha: headSha,
            syncedHandoutSha: assignment.latest_template_sha
          },
          scope
        );
      }

      // Serialize creation-time member read + collaborator sync with any concurrent
      // `permission_sync` worker so out-of-order snapshots can never overwrite each other.
      const creationPermLease = await github.acquireCreateRepoLease(adminSupabase, org, repoName, undefined, {
        leaseKind: "permission_sync"
      });
      try {
        // Refresh live eligible group members right before granting access so a student who left
        // a multi-member group during createRepo is never granted permissions.
        let effectiveUsernames = uniqueUsernames;
        if (repo.assignment_group_id) {
          const { data: liveMembers, error: liveMembersErr } = await adminSupabase
            .from("assignment_groups_members")
            .select(
              "profiles!profile_id(user_roles!user_roles_private_profile_id_fkey(disabled, role, github_org_confirmed, users(github_username)))"
            )
            .eq("assignment_group_id", repo.assignment_group_id);
          if (liveMembersErr) throw liveMembersErr;
          const liveSet = new Set<string>();
          for (const member of liveMembers ?? []) {
            const rawRoles = member.profiles?.user_roles;
            const roles = Array.isArray(rawRoles) ? rawRoles : rawRoles ? [rawRoles] : [];
            for (const role of roles) {
              if (
                role &&
                !role.disabled &&
                role.role === "student" &&
                role.github_org_confirmed === true &&
                role.users?.github_username
              ) {
                liveSet.add(role.users.github_username);
              }
            }
          }
          effectiveUsernames = Array.from(liveSet);
        }
        await createLease.ensureLease(true);
        await creationPermLease.ensureLease(true);
        if (!(await isExistingRepoStillOwned())) {
          await compensateOrphanedExistingRepo();
          return;
        }

        // Sync repository permissions
        const { removalsSkipped } = await getGitProvider().syncRepoPermissions(
          org,
          repoName,
          assignment.classes!.slug!,
          effectiveUsernames,
          scope,
          { signal: AbortSignal.any([createLease.signal, creationPermLease.signal]) }
        );
        // Match the bulk permission pass: if the staff roster was unavailable and collaborator
        // removals were skipped, do not promote `is_github_ready = true` or clear `creation_error`
        // so the reconciler continues retrying the repository.
        if (removalsSkipped) {
          throw new Error(
            `Staff roster unavailable while syncing ${repo.repository}; collaborator removals were skipped`
          );
        }
      } finally {
        await creationPermLease.release().catch((releaseErr) => {
          console.warn(`Failed to release creation-time permission sync lease for ${org}/${repoName}:`, releaseErr);
        });
      }

      // Atomically record readiness. Only establish `p_synced_repo_sha` and `p_synced_handout_sha`
      // when `createRepo` freshly created the repo from `assignment.latest_template_sha` — never
      // on adoption of an existing GitHub repository, which may already contain student commits or
      // an older handout revision that handout sync must preserve.
      await createLease.ensureLease(true);
      const { data: readyOk, error: readyErr } = await adminSupabase.rpc("mark_github_repository_ready", {
        p_repo_id: repo.id,
        ...(createdRepoRef.created === true ? { p_synced_repo_sha: headSha } : {}),
        ...(createdRepoRef.created === true && assignment.latest_template_sha
          ? { p_synced_handout_sha: assignment.latest_template_sha }
          : {}),
        p_expected_archive_generation: expectedArchiveGeneration ?? 0,
        p_overwrite_existing_baselines: createdRepoRef.created === true
      });
      if (readyErr) throw readyErr;
      if (readyOk !== true) {
        await compensateOrphanedExistingRepo();
        return;
      }

      console.log(`Successfully created repository ${repo.repository} with head SHA ${headSha}`);
    } catch (createError) {
      if (createError instanceof github.SupersededCreateRepoError) {
        console.log(`Skipping recreation of ${repo.repository}: superseded by newer archive`);
        return;
      }
      if (createdRepoRef.created === true && typeof createdRepoRef.id === "number") {
        let stillOwned = true;
        try {
          stillOwned = await isExistingRepoStillOwned();
        } catch {
          stillOwned = true;
        }
        if (!stillOwned) {
          await compensateOrphanedExistingRepo();
          return;
        }
      }
      console.error(`Error creating repository ${repo.repository}:`, createError);
      scope?.setTag("repo_creation_error", "failed_to_create_missing_repo");
      scope?.setTag("repository", repo.repository);
      // Rethrow. The per-repo isolation the old comment wanted is what the caller's
      // `Promise.allSettled` already provides, so this no longer stops the other repositories --
      // it only lets summarizeSettled see the failure. Swallowing it meant every settlement was
      // `fulfilled`, so `ensuredSummary.failed` was always 0 and a run where GitHub 5xx'd on
      // every pre-existing repo reported the same "All repository operations succeeded" as a
      // clean one.
      throw createError;
    } finally {
      if (createLease) {
        await createLease.release().catch((releaseErr) => {
          console.warn("Failed to release repository create lease:", releaseErr);
        });
      }
    }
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
  let sourceAssignmentRepos: SourceRepoRow[] = [];
  if (assignment.repo_mode === "fork_from_prior_assignment" && assignment.source_assignment_id) {
    const { data: priorRepos, error: priorReposError } = await adminSupabase
      .from("repositories")
      .select("repository, profile_id, assignment_group_id, assignment_groups(name)")
      .eq("assignment_id", assignment.source_assignment_id)
      .limit(2000);
    if (priorReposError) {
      throw new UserVisibleError(`Error fetching source assignment repositories: ${priorReposError.message}`);
    }
    sourceAssignmentRepos = (priorRepos ?? []).map((r) => ({
      repository: r.repository,
      profile_id: r.profile_id,
      assignment_group_id: r.assignment_group_id,
      group_name: r.assignment_groups?.name ?? null
    }));
    scope.setTag("source_assignment_repo_count", String(sourceAssignmentRepos.length));
  }
  // Select all existing repos for the assignment
  const { data: existingRepos } = await adminSupabase
    .from("repositories")
    .select(
      "*, assignment_groups(name, assignment_groups_members(*,user_roles(users(github_username), github_org_confirmed))), profiles(user_roles!user_roles_private_profile_id_fkey(users(github_username), github_org_confirmed))"
    )
    .eq("assignment_id", assignmentId)
    .limit(1000);
  console.log(`Found ${existingRepos?.length} existing repos`);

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
        !existingRepos?.find((repo) => repo.profile_id === userRole.profiles!.id)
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
      ?.filter((group) => !existingRepos?.find((repo) => repo.assignment_group_id === group.id))
      .map((group) => ({
        name: `${assignment.classes?.slug}-${assignment.slug}-group-${sanitizeRepoNameComponent(group.name)}`,
        assignment_group: group,
        student_github_usernames: group.assignment_groups_members.map(
          (member) => member.user_roles.users.github_username!
        )
      }));
    reposToCreate.push(...groupRepos);
  }

  scope?.setTag("existing_repos_count", existingRepos?.length.toString() || "0");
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
  if (existingRepos && existingRepos.length > 0) {
    console.log(`Checking ${existingRepos.length} existing repositories in GitHub...`);
    ensuredSummary = summarizeSettled(
      await Promise.allSettled(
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
              sourceAssignmentRepos
            })
          )
        )
      ),
      { label: "ensure" }
    );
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
    const repoName = `${assignment.classes?.slug}-${assignment.slug}-${assignmentGroup ? "group-" + sanitizeRepoNameComponent(assignmentGroup.name) : github_username[0]}`;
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
        synced_handout_sha: assignment.latest_template_sha
      })
      .select("id, created_at")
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

    const createdRepoRef: { id?: number; created?: boolean } = {};
    const compensateOrphanedNewRepo = async () => {
      if (createdRepoRef.created !== true || typeof createdRepoRef.id !== "number") return;
      const { error: compensateErr } = await adminSupabase.rpc("enqueue_github_archive_repo", {
        p_class_id: courseId,
        p_org: assignment.classes!.github_org!,
        p_repo: repoName,
        p_debug_id: `compensate-sync-create-${dbRepo.id}`,
        p_git_provider: "github",
        p_queue_name: "async_calls",
        p_original_enqueued_at: dbRepo.created_at,
        p_expected_repo_id: createdRepoRef.id
      });
      if (compensateErr) {
        throw new Error(
          `Repository ${assignment.classes!.github_org!}/${repoName} lost its DB owner after creation; failed to enqueue compensating archive: ${compensateErr.message}`
        );
      }
    };

    let createLease: github.CreateRepoLeaseHandle | null = null;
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
      createLease = await github.acquireCreateRepoLease(
        adminSupabase,
        assignment.classes!.github_org!,
        repoName,
        dbRepo.created_at
      );
      const isNewRepoStillOwned = async (): Promise<boolean> => {
        const { data: liveRow, error: liveErr } = await adminSupabase
          .from("repositories")
          .select("id, archive_generation")
          .eq("id", dbRepo.id)
          .maybeSingle();
        if (liveErr) throw liveErr;
        return Boolean(liveRow && liveRow.archive_generation === 0);
      };
      if (!(await isNewRepoStillOwned())) {
        return;
      }
      const headSha = await getGitProvider().createRepo(
        assignment.classes!.github_org!,
        repoName,
        strategy.sourceRepo,
        {
          creation_method: strategy.creationMethod,
          branch_protection: branchProtection,
          create_enqueued_at: dbRepo.created_at,
          created_repo_ref: createdRepoRef,
          ensure_create_lease: () => createLease!.ensureLease(true),
          promote_create_lease: () => createLease!.promoteToActive(),
          create_lease_id: createLease.leaseId,
          create_lease_signal: createLease.signal
        },
        jobScope
      );
      await createLease.ensureLease(true);
      if (!(await isNewRepoStillOwned())) {
        await compensateOrphanedNewRepo();
        return;
      }
      if (createdRepoRef.created === true && headSha) {
        await github.persistProvisionedRepoBaselines(
          adminSupabase,
          {
            repoId: dbRepo.id,
            expectedArchiveGeneration: 0,
            syncedRepoSha: headSha,
            syncedHandoutSha: assignment.latest_template_sha
          },
          jobScope
        );
      }
      const creationPermLease = await github.acquireCreateRepoLease(
        adminSupabase,
        assignment.classes!.github_org!,
        repoName,
        undefined,
        { leaseKind: "permission_sync" }
      );
      try {
        let effectiveNewUsernames = github_username;
        if (assignmentGroup?.id) {
          const { data: liveMembers, error: liveMembersErr } = await adminSupabase
            .from("assignment_groups_members")
            .select(
              "profiles!profile_id(user_roles!user_roles_private_profile_id_fkey(disabled, role, github_org_confirmed, users(github_username)))"
            )
            .eq("assignment_group_id", assignmentGroup.id);
          if (liveMembersErr) throw liveMembersErr;
          const liveSet = new Set<string>();
          for (const member of liveMembers ?? []) {
            const rawRoles = member.profiles?.user_roles;
            const roles = Array.isArray(rawRoles) ? rawRoles : rawRoles ? [rawRoles] : [];
            for (const role of roles) {
              if (
                role &&
                !role.disabled &&
                role.role === "student" &&
                role.github_org_confirmed === true &&
                role.users?.github_username
              ) {
                liveSet.add(role.users.github_username);
              }
            }
          }
          effectiveNewUsernames = Array.from(liveSet);
        }
        await createLease.ensureLease(true);
        await creationPermLease.ensureLease(true);
        if (!(await isNewRepoStillOwned())) {
          await compensateOrphanedNewRepo();
          return;
        }
        await getGitProvider().syncRepoPermissions(
          assignment.classes!.github_org!,
          repoName,
          assignment.classes!.slug!,
          effectiveNewUsernames,
          jobScope,
          { signal: AbortSignal.any([createLease.signal, creationPermLease.signal]) }
        );
      } finally {
        await creationPermLease.release().catch((releaseErr) => {
          console.warn(
            `Failed to release creation-time permission sync lease for ${assignment.classes!.github_org!}/${repoName}:`,
            releaseErr
          );
        });
      }
      await createLease.ensureLease(true);
      const { data: readyOk, error: readyErr } = await adminSupabase.rpc("mark_github_repository_ready", {
        p_repo_id: dbRepo.id,
        ...(createdRepoRef.created === true ? { p_synced_repo_sha: headSha } : {}),
        ...(createdRepoRef.created === true && assignment.latest_template_sha
          ? { p_synced_handout_sha: assignment.latest_template_sha }
          : {}),
        p_expected_archive_generation: 0,
        p_overwrite_existing_baselines: createdRepoRef.created === true
      });
      if (readyErr) throw readyErr;
      if (readyOk !== true) {
        await compensateOrphanedNewRepo();
        return;
      }
    } catch (e) {
      if (e instanceof github.SupersededCreateRepoError) {
        return;
      }
      if (createdRepoRef.created === true && typeof createdRepoRef.id === "number") {
        const { data: liveRow, error: liveErr } = await adminSupabase
          .from("repositories")
          .select("id, archive_generation")
          .eq("id", dbRepo.id)
          .maybeSingle();
        if (!liveErr && (!liveRow || liveRow.archive_generation !== 0)) {
          await compensateOrphanedNewRepo();
          return;
        }
      }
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
        await adminSupabase
          .from("repositories")
          .update({ creation_error: e.message })
          .eq("id", dbRepo.id)
          .eq("archive_generation", 0);
      }
      throw new UserVisibleError(`Error creating repo ${repoName}: ${e}`);
    } finally {
      if (createLease) {
        await createLease.release().catch((releaseErr) => {
          console.warn("Failed to release repository create lease:", releaseErr);
        });
      }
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
  if (existingRepos) {
    syncedSummary = summarizeSettled(
      await Promise.allSettled(
        existingRepos.map((repo) =>
          rateLimiter.schedule(async () => {
            const [org, repoName] = repo.repository.split("/");
            // Hold a renewable `permission_sync` lease across readiness check + GitHub permission
            // sync so concurrent archival defers until this sync completes and cannot rename +
            // reprovision the repository mid-sync.
            const permLease = await github.acquireCreateRepoLease(adminSupabase, org, repoName, undefined, {
              leaseKind: "permission_sync"
            });
            try {
              // Re-read live repository state before syncing permissions or promoting readiness so a
              // retained group repository awaiting archival + recreation (`is_github_ready = false`
              // with `archive_generation > 0` or `synced_repo_sha IS NULL`) never grants access to
              // the old GitHub repository or gets unconditionally promoted to `is_github_ready = true`.
              const { data: liveRepo, error: liveRepoError } = await adminSupabase
                .from("repositories")
                .select("id, is_github_ready, archive_generation, synced_repo_sha, assignment_group_id")
                .eq("id", repo.id)
                .maybeSingle();
              if (liveRepoError) throw liveRepoError;
              if (!liveRepo) return;
              // `ensureExistingRepoCreated` already routed any unready row with `synced_repo_sha
              // IS NULL` through the archive-draining `createRepo` repair path. If a row STILL has
              // `!is_github_ready && synced_repo_sha === null` here, never adopt the GitHub repo
              // without draining pending archives: reprovision archived groups and otherwise skip.
              if (!liveRepo.is_github_ready && liveRepo.synced_repo_sha === null) {
                if (liveRepo.archive_generation > 0) {
                  const { error: reprovErr } = await adminSupabase.rpc("ensure_group_repo_creation_if_archived", {
                    p_repository_id: liveRepo.id
                  });
                  if (reprovErr) throw reprovErr;
                }
                return;
              }

              let student_github_usernames: (string | null | undefined)[] = [];
              if (liveRepo.assignment_group_id) {
                // Refresh live eligible members instead of relying on the initial existingRepos
                // snapshot so a leave+rejoin or membership change during bulk creation never
                // grants a recreated repository to departed students.
                const { data: liveMembers, error: liveMembersError } = await adminSupabase
                  .from("assignment_groups_members")
                  .select(
                    "profiles!profile_id(user_roles!user_roles_private_profile_id_fkey(disabled, role, github_org_confirmed, users(github_username)))"
                  )
                  .eq("assignment_group_id", liveRepo.assignment_group_id);
                if (liveMembersError) throw liveMembersError;
                for (const member of liveMembers ?? []) {
                  const rawRoles = member.profiles?.user_roles;
                  const roles = Array.isArray(rawRoles) ? rawRoles : rawRoles ? [rawRoles] : [];
                  for (const role of roles) {
                    if (
                      role &&
                      !role.disabled &&
                      role.role === "student" &&
                      role.github_org_confirmed === true &&
                      role.users?.github_username
                    ) {
                      student_github_usernames.push(role.users.github_username);
                    }
                  }
                }
                // Revalidate readiness and archive_generation AFTER reading live group members so a
                // concurrent last-member leave + rejoin between the initial read and liveMembers
                // query cannot combine the old readiness state with the new generation's members.
                const { data: recheckedRepo, error: recheckError } = await adminSupabase
                  .from("repositories")
                  .select("id, is_github_ready, archive_generation, synced_repo_sha")
                  .eq("id", liveRepo.id)
                  .maybeSingle();
                if (recheckError) throw recheckError;
                if (
                  !recheckedRepo ||
                  recheckedRepo.archive_generation !== liveRepo.archive_generation ||
                  (!recheckedRepo.is_github_ready && recheckedRepo.synced_repo_sha === null)
                ) {
                  if (
                    recheckedRepo &&
                    !recheckedRepo.is_github_ready &&
                    recheckedRepo.archive_generation > 0 &&
                    recheckedRepo.synced_repo_sha === null
                  ) {
                    const { error: reprovErr } = await adminSupabase.rpc("ensure_group_repo_creation_if_archived", {
                      p_repository_id: recheckedRepo.id
                    });
                    if (reprovErr) throw reprovErr;
                  }
                  return;
                }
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

              // For individual repositories with no confirmed owner yet, keep the legacy unready
              // skip. For provisioned group repositories (archived incarnations already returned
              // above), still pass the empty eligible roster to `syncRepoPermissions` so disabled
              // or former members are revoked while staff team access is preserved.
              if (uniqueUsernames.length === 0 && !liveRepo.assignment_group_id) {
                console.log(`No valid github usernames for repo ${repo.repository}`);
                await adminSupabase
                  .from("repositories")
                  .update({
                    is_github_ready: false
                  })
                  .eq("id", repo.id)
                  .eq("archive_generation", liveRepo.archive_generation);
                return;
              }

              // Per-job clone, same invariant as the two fan-outs above: syncRepoPermissions writes a
              // `step_timings_sync_repo_permissions` context and tag set to whatever scope it is
              // handed, and this map runs concurrently over every existing repo.
              const jobScope = scope?.clone() ?? scope;
              jobScope?.setTag("repository", repo.repository);
              await permLease.ensureLease(true);
              const { removalsSkipped } = await getGitProvider().syncRepoPermissions(
                org,
                repoName,
                assignment.classes!.slug!,
                uniqueUsernames,
                jobScope,
                { signal: permLease.signal }
              );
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
              await permLease.ensureLease(true);
              // Fence promotion on both archive_generation and non-null synced_repo_sha so a
              // concurrent last-member leave + archival can never be overwritten as ready.
              await adminSupabase
                .from("repositories")
                .update({
                  is_github_ready: true
                })
                .eq("id", repo.id)
                .eq("archive_generation", liveRepo.archive_generation)
                .not("synced_repo_sha", "is", null);
            } finally {
              await permLease.release().catch((releaseErr) => {
                console.warn(`Failed to release permission sync lease for ${org}/${repoName}:`, releaseErr);
              });
            }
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
