import { createClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { TZDate } from "npm:@date-fns/tz";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { getOctoKit, NonRetryableRepoError, reinviteToOrgTeam } from "../_shared/GitHubWrapper.ts";
import { getGitProvider } from "../_shared/GitProvider.ts";
import {
  assertUserIsInstructor,
  SecurityError,
  UserVisibleError,
  wrapRequestHandler
} from "../_shared/HandlerUtils.ts";
import type { RepoCreationStrategy } from "../_shared/repoCreationStrategy.ts";
import {
  createRepoOptions,
  forkUpstreamColumn,
  markRepositoryReady,
  recordCreatedRepo,
  resolveGroupRepoStrategy,
  resolveStudentRepoStrategy
} from "../_shared/assignmentRepoSource.ts";
import {
  isReadyForPermissionSync,
  syncLeasedGroupRepoPermissions,
  syncLeasedIndividualRepoPermissions
} from "../_shared/repoPermissionUsernames.ts";
import { shouldSkipRealGithubForE2eFixture } from "../_shared/e2eGithubGuard.ts";
import { isOrgInviteWindowKnownClosed } from "../_shared/orgInviteWindow.ts";
import type {
  GitHubLinkStatus,
  GitHubMembershipStatus,
  InstructorGitHubDiagnoseRequest,
  InstructorGitHubSyncRequest,
  InstructorGitHubUnlinkRequest
} from "../_shared/FunctionTypes.d.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

type InstructorGitHubRequest =
  | InstructorGitHubDiagnoseRequest
  | InstructorGitHubSyncRequest
  | InstructorGitHubUnlinkRequest;

type AdminSupabase = ReturnType<typeof createClient<Database>>;

type TargetStudentEnrollment = {
  id: number;
  user_id: string;
  role: Database["public"]["Enums"]["app_role"];
  github_org_confirmed: boolean;
  users: {
    email: string | null;
    github_username: string | null;
    github_user_id: string | null;
    last_github_user_sync: string | null;
  } | null;
  classes: {
    id: number;
    slug: string | null;
    github_org: string | null;
  } | null;
};

function getAdminSupabase() {
  return createClient<Database>(Deno.env.get("SUPABASE_URL") || "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "", {
    auth: REQUEST_SCOPED_AUTH_OPTIONS
  });
}

/**
 * The distinct kinds of repair a sync can perform.
 *
 * Reported as Sentry tags on "Fix GitHub button made changes" so the event is countable. It used to
 * carry a single boolean across five different repairs, which made the issue unreadable in
 * aggregate: an org invitation that GitHub had expired, a repo that was never created, and ordinary
 * collaborator drift all produced the identical event, and telling them apart meant opening
 * breadcrumbs one event at a time.
 */
type RepairKind =
  | "staff_org_invite"
  | "student_org_invite"
  // reinviteToOrgTeam returns false for two very different outcomes: the user was already in the
  // team (a no-op), or they were already in the ORG and it just added them to the team (a repair,
  // and the one that leaves a staff member able to see the course's repositories). The boolean
  // cannot tell them apart, but our own row can: an enrollment that was unconfirmed before the call
  // and confirmed after it changed, whichever branch did it.
  | "staff_org_confirmed"
  | "student_org_confirmed"
  | "group_repo_create"
  | "individual_repo_create"
  | "repo_permission_sync"
  | "github_username_changed";

async function ensureStaffOrgMembership(userID: string, githubUsername: string, scope: Sentry.Scope) {
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  const { data: staffRoles, error: staffError } = await adminSupabase
    .from("user_roles")
    .select(
      "class_id, role, github_org_confirmed, classes(slug, github_org, start_date, end_date, archived, assignments(git_provider))"
    )
    .eq("disabled", false)
    .in("role", ["instructor", "grader", "admin"])
    .eq("user_id", userID)
    .is("classes.assignments.archived_at", null)
    .not("classes.assignments.repo_mode", "in", "(none,no_submission)");
  if (staffError) {
    Sentry.captureException(staffError, scope);
    return {
      madeChanges: false,
      errorMessages: ["Error fetching staff roles"],
      repairKinds: new Set<RepairKind>()
    };
  }
  if (!staffRoles || staffRoles.length === 0) {
    return { madeChanges: false, errorMessages: [], repairKinds: new Set<RepairKind>() };
  }
  let madeChanges = false;
  const errorMessages: string[] = [];
  const repairKinds = new Set<RepairKind>();
  for (const c of staffRoles) {
    if (!c.classes?.github_org || !c.classes?.slug) {
      continue;
    }
    // The query keeps only live repo-backed assignments, since no-repo ones default to GitHub. Skip a
    // class only when all of those are on Forgejo; a class with none still gets its GitHub org invite.
    if (c.classes.assignments.length && !c.classes.assignments.some((a) => a.git_provider === "github")) {
      continue;
    }
    // Don't mail an invitation to rejoin a course that is demonstrably over (or archived). Only
    // acts on evidence — a class with no term dates still reconciles, because this function is the
    // student- and instructor-facing escape hatch and most classes have no dates set.
    if (isOrgInviteWindowKnownClosed(c.classes)) {
      Sentry.addBreadcrumb({
        category: "github",
        message: `Skipping staff org reconcile for ${c.classes.github_org}/${c.classes.slug}: outside the class term window`,
        level: "info"
      });
      continue;
    }
    const team_slug = `${c.classes.slug}-staff`;
    Sentry.addBreadcrumb({
      category: "github",
      message: `Ensuring staff org/team membership: ${githubUsername} -> ${c.classes.github_org}/${team_slug}`,
      level: "info"
    });
    try {
      const resp = await reinviteToOrgTeam(c.classes.github_org, team_slug, githubUsername, scope, {
        userId: userID
      });
      if (resp) {
        madeChanges = true;
        repairKinds.add("staff_org_invite");
      } else {
        // Either already in the team, or just added directly via PUT. Mark confirmed for this class.
        const { error: confirmError } = await adminSupabase
          .from("user_roles")
          .update({ github_org_confirmed: true })
          .eq("user_id", userID)
          .eq("class_id", c.class_id);
        // supabase-js resolves with { error } rather than throwing, so this write cannot fail into
        // the catch below — it has to be inspected. A silent failure here leaves the "accept your
        // invitation" banner up for a user who is in fact in the team.
        if (confirmError) {
          Sentry.captureException(confirmError, scope);
          errorMessages.push(`Error confirming GitHub organization membership for ${c.classes.github_org}`);
        } else if (c.github_org_confirmed !== true) {
          // Not an invitation, but not nothing either: the role went unconfirmed -> confirmed, which
          // is what clears the banner. Recorded as a repair so the event fires; deliberately NOT
          // folded into madeChanges, which drives the user-facing "repositories were updated" message.
          repairKinds.add("staff_org_confirmed");
        }
      }
    } catch (e) {
      Sentry.captureException(e, scope);
      errorMessages.push(`Error inviting ${githubUsername} to ${c.classes.github_org}/${team_slug}`);
    }
  }
  return { madeChanges, errorMessages, repairKinds };
}

async function ensureAllReposExist(userID: string, githubUsername: string, scope: Sentry.Scope) {
  const adminSupabase = getAdminSupabase();
  const { data: classRows, error: classesError } = await adminSupabase
    .from("user_roles")
    .select(
      // "*"
      // "class_id, classes(slug, github_org), profiles!private_profile_id(id, name, sortable_name, repositories(*), assignment_groups_members!assignment_groups_members_profile_id_fkey(*,assignments(*), assignment_groups(*,repositories(*)), user_roles(users(github_username)))))",
      // `repositories(*, assignments(archived_at))`: the repo rows carry no assignment data of their
      // own, and both permission-sync fan-outs below have to skip repos whose assignment has been
      // archived. Unambiguous embed — repositories has exactly one FK to assignments
      // (repositories_assignment_id_fkey).
      //
      // The class's term dates and archived flag come along for isOrgInviteWindowKnownClosed below,
      // which decides whether this reconcile may still mail an org invitation.
      "class_id, github_org_confirmed, classes(slug, github_org, time_zone, start_date, end_date, archived, assignments(git_provider)), profiles!private_profile_id(id, name, sortable_name, repositories(*, assignments(archived_at)), assignment_groups_members!assignment_groups_members_profile_id_fkey(*, assignments(*), assignment_groups(*, repositories(*, assignments(archived_at)), assignment_groups_members(*, user_roles(users(github_username))))))"
    )
    .eq("disabled", false)
    .eq("role", "student")
    .eq("user_id", userID)
    .is("classes.assignments.archived_at", null)
    .not("classes.assignments.repo_mode", "in", "(none,no_submission)");
  if (classesError) {
    Sentry.captureException(classesError, scope);
    throw new UserVisibleError("Error fetching classes");
  }
  // The query keeps only live repo-backed assignments, since no-repo ones default to GitHub. Skip a
  // class only when all of those are on Forgejo; a class with none still gets its GitHub org invite.
  const classes = classRows?.filter(
    (c) => !c.classes.assignments.length || c.classes.assignments.some((a) => a.git_provider === "github")
  );
  if (!classes || classes.length === 0) {
    return { madeChanges: false, errorMessages: [], repairKinds: new Set<RepairKind>() };
  }

  let madeChanges = false;
  const errorMessages: string[] = [];
  const repairKinds = new Set<RepairKind>();

  for (const c of classes) {
    // Require both org and slug: the student team name is derived as `${slug}-students`, so a class
    // with github_org set but slug still NULL would reconcile against a bogus `null-students` team.
    // Mirrors the staff loop above and the team-sync migration (20260611120001).
    if (c!.classes.github_org && c!.classes.slug && !isOrgInviteWindowKnownClosed(c!.classes)) {
      Sentry.addBreadcrumb({
        category: "github",
        message: `Reinviting user ${githubUsername} to org ${c!.classes.github_org}, team ${c!.classes.slug + "-students"}`,
        level: "info"
      });
      // Reconcile each enrolled org independently: a failure in one org (broken installation,
      // transient GitHub/DB error) must not abort reconciliation of the user's other orgs. Record
      // and continue rather than throwing out of the whole sync.
      try {
        const resp = await reinviteToOrgTeam(
          c!.classes.github_org,
          c!.classes.slug + "-students",
          githubUsername,
          undefined,
          { userId: userID }
        );
        if (resp) {
          madeChanges = true;
          repairKinds.add("student_org_invite");
        }
        if (!resp) {
          const { error: confirmError } = await adminSupabase
            .from("user_roles")
            .update({ github_org_confirmed: true })
            .eq("user_id", userID)
            .eq("class_id", c!.class_id);
          // Inspected rather than assumed, for the reason given in the staff loop above.
          if (confirmError) {
            Sentry.captureException(confirmError, scope);
            errorMessages.push(`Error confirming GitHub organization membership for ${c!.classes.github_org}`);
          } else if (c!.github_org_confirmed !== true) {
            // Same unconfirmed -> confirmed repair as the staff loop.
            repairKinds.add("student_org_confirmed");
          }
        }
      } catch (e) {
        Sentry.captureException(e, scope);
        errorMessages.push(`Error reconciling org membership for ${c!.classes.github_org}/${c!.classes.slug}-students`);
      }
    }
  }

  const existingIndividualRepos = classes.flatMap((c) => c!.profiles!.repositories);
  const existingGroupRepos = classes.flatMap((c) =>
    c!.profiles!.assignment_groups_members!.flatMap((g) => g.assignment_groups.repositories)
  );

  // An archived assignment is over: its repos need no collaborator reconciliation, and if the
  // instructor deleted them on GitHub when they abandoned the assignment then syncing is not just
  // pointless but noisy — every one 404s, and this is the user-facing "Fix GitHub" path, so the
  // student is shown `Error syncing permissions for <repo>` about something that is not their
  // problem and cannot fix. Two abandoned sp26 assignments left 192 such rows in neu-cs2100.
  // Mirrors the trigger-path filter in
  // 20260909170000_org_join_sync_skips_archived_assignments.sql.
  //
  // Deliberately NOT applied to `existingRepos` below. That list answers "does a repo already
  // exist for this assignment?", which decides whether to CREATE one — a different question, and
  // one where dropping archived rows would conclude "missing" and manufacture a fresh repo for a
  // retired assignment. Existence is unconditional; only syncing is filtered.
  const isLiveGitHubRepo = (repo: { git_provider: string; assignments?: { archived_at: string | null } | null }) =>
    repo.git_provider === "github" && !repo.assignments?.archived_at;
  const individualReposToSync = existingIndividualRepos.filter(isLiveGitHubRepo);
  const groupReposToSync = existingGroupRepos.filter(isLiveGitHubRepo);

  const existingRepos = [...existingIndividualRepos, ...existingGroupRepos];
  //Find all assignments that the student is enrolled in that have been released
  const { data: allAssignments, error: assignmentsError } = await adminSupabase
    .from("assignments")
    .select(
      "*, assignment_groups(*,assignment_groups_members(*,user_roles(users(github_username),profiles!private_profile_id(id, name, sortable_name)))),classes(slug,github_org,time_zone,user_roles(role,users(github_username),profiles!private_profile_id(id, name, sortable_name)))"
    )
    .in(
      "class_id",
      classes!.map((c) => c!.class_id)
    )
    .eq("classes.user_roles.user_id", userID)
    // Never create a repo for a retired assignment. Same reasoning as the sync filter above, and
    // the same predicate the migration adds to create_repos_for_student — this function is the
    // TypeScript twin of that path, so a student pressing "Fix GitHub" must not manufacture repos
    // the instructor has archived.
    .is("archived_at", null)
    .eq("git_provider", "github")
    // No filter on template_repo: fork_from_prior_assignment needs none. What to create from is resolved per
    // assignment below.
    .not("repo_mode", "in", "(none,no_submission)")
    .lte("release_date", TZDate.tz(classes[0].classes.time_zone!).toISOString())
    .limit(1000);
  if (assignmentsError) {
    Sentry.captureException(assignmentsError, scope);
    throw new UserVisibleError("Error fetching assignments");
  }
  const assignments = allAssignments.filter(
    (a) =>
      // Skip assignments in classes that aren't GitHub-ready (no org, or slug still NULL): the repo
      // name is built from `${slug}-...` and the row from `${github_org}/...`, so a partially
      // configured class would produce bogus `null-*` repos. Mirrors the invite-loop guard above.
      a.classes?.github_org &&
      a.classes?.slug &&
      ((a.release_date && new TZDate(a.release_date, a.classes.time_zone!) < TZDate.tz(a.classes.time_zone!)) ||
        a.classes.user_roles.some((r) => r.role === "instructor" || r.role === "grader"))
  );

  //For each group repo, sync the permissions
  const createdAsGroupRepos = await Promise.all(
    classes.flatMap((c) => {
      // Skip classes that aren't GitHub-ready (no org, or slug still NULL): repo names/rows below are
      // built from `${slug}-...` / `${github_org}/...`, so a partially configured class would create
      // bogus `null-*` repositories. Mirrors the invite-loop guard above.
      if (!c!.classes.github_org || !c!.classes.slug) {
        return [];
      }
      return c!.profiles!.assignment_groups_members!.flatMap(async (groupMembership) => {
        const group = groupMembership.assignment_groups;
        const assignment = groupMembership.assignments;
        // This fan-out CREATES a repo whenever the group has none, and it reads its assignment from
        // its own embed rather than from `allAssignments` — so the `archived_at` filter on that
        // query does not reach here. Without this guard, "Fix GitHub" would still manufacture a
        // fresh group repo for an assignment the instructor has retired.
        // An archived group has no members, so its check is only a safeguard.
        if (assignment.archived_at || group.archived_at || assignment.git_provider !== "github") {
          return;
        }
        // What to create the group's repo from, when it has none.
        let strategy: RepoCreationStrategy | null = null;
        if (group.repositories.length === 0) {
          try {
            strategy = await resolveGroupRepoStrategy(adminSupabase, assignment, group.name);
          } catch (e) {
            Sentry.captureException(e, scope);
            errorMessages.push(`Error creating repo for group ${group.name}`);
            return assignment;
          }
          // Nothing to create it from yet (#1282). Returning the assignment keeps the individual pass below from
          // giving a student who works in a group a repository of their own.
          if (strategy.kind === "skip" || !strategy.sourceRepo.includes("/")) {
            return assignment;
          }
        } else if (!assignment.template_repo?.includes("/")) {
          return;
        }
        const repoName = `${c.classes!.slug}-${assignment.slug}-group-${group.repo_slug}`;
        // PER-JOB SCOPE. This closure is one of four fan-outs in this function that share the single
        // request scope, and it runs concurrently over every group repo. Everything below writes
        // repo-specific data to whatever scope it is handed: the captures in this closure, the
        // breadcrumbs, and — since the step-timing work — a `step_timings_*` context and tag set
        // written by createRepo / syncRepoPermissions on completion. On one shared object those
        // writes overwrite each other, so a capture here could report a SIBLING repository's timing
        // breakdown. Unlike assignment-create-all-repos, the per-repository failures here ARE
        // captured (below), so the clone has to be threaded into those captures too — otherwise the
        // problem moves rather than goes away. Same invariant the async worker holds per envelope at
        // github-async-worker/index.ts:613; Scope.clone() copies tags/contexts/breadcrumbs by value,
        // so inherited request context (user_id, github_username, ...) survives.
        const jobScope = scope?.clone() ?? scope;
        jobScope?.setTag("repository", `${c.classes!.github_org}/${repoName}`);

        jobScope?.addBreadcrumb({
          category: "github",
          message: `repoName: ${repoName}, template_repo: '${assignment.template_repo}', groupMembership: ${JSON.stringify(groupMembership, null, 2)}, existingRepos: ${JSON.stringify(groupMembership.assignment_groups.repositories, null, 2)}`,
          level: "info"
        });
        // Make sure that the repo exists
        if (strategy) {
          // madeChanges covers the row we are about to insert, which is a real change even if GitHub
          // then fails. The repair KIND is recorded only once the repository is ready — the catch
          // below turns a failure into an error message, so tagging here would report a successful
          // creation for a repair that did not happen, in the one event this PR adds to make those
          // outcomes countable.
          madeChanges = true;
          jobScope?.addBreadcrumb({
            category: "github",
            message: `Creating repo ${repoName}`,
            level: "info"
          });
          //Add the repo to the database
          const { error, data: dbRepo } = await adminSupabase
            .from("repositories")
            .insert({
              class_id: assignment.class_id!,
              assignment_group_id: group.id,
              assignment_id: assignment.id,
              repository: `${c.classes!.github_org}/${repoName}`,
              synced_handout_sha: assignment.latest_template_sha,
              ...forkUpstreamColumn(strategy)
            })
            .select("id")
            .single();
          if (error) {
            Sentry.captureException(error, jobScope);
            throw new UserVisibleError(`Error creating repo: ${error}`);
          }
          try {
            // E2E fixtures must never hit real GitHub. Skip createRepo + syncRepoPermissions and mark
            // the row ready with a fake SHA. Stub-record tests still fall through.
            if (
              shouldSkipRealGithubForE2eFixture({
                org: c.classes!.github_org,
                courseSlug: c.classes!.slug,
                repoName
              })
            ) {
              const { error: e2eReadyError } = await adminSupabase
                .from("repositories")
                .update({ synced_repo_sha: `e2e-skip-${repoName}`, is_github_ready: true })
                .eq("id", dbRepo!.id);
              if (e2eReadyError) {
                throw e2eReadyError;
              }
              repairKinds.add("group_repo_create");
              return assignment;
            }
            const created = await getGitProvider().createRepoWithProvenance(
              c.classes!.github_org!,
              repoName,
              strategy.sourceRepo,
              createRepoOptions(assignment, strategy),
              jobScope
            );
            // Before the permission sync, which can fail: the fork's upstream must not be lost with it.
            await recordCreatedRepo(adminSupabase, dbRepo!.id, created, strategy, {
              synced_handout_sha: assignment.latest_template_sha
            });
            const { archived } = await syncLeasedGroupRepoPermissions(
              adminSupabase,
              group.id,
              (usernames, lease, expectedAccountIds) =>
                getGitProvider().syncRepoPermissions(
                  c.classes!.github_org!,
                  repoName,
                  c.classes!.slug!,
                  usernames,
                  jobScope,
                  { lease, expectedAccountIds }
                ),
              dbRepo!.id
            );
            // The group was archived meanwhile, so its repository isn't one to mark ready.
            if (archived) return assignment;
            if (!(await markRepositoryReady(adminSupabase, dbRepo!.id))) return assignment;
            repairKinds.add("group_repo_create");
          } catch (e) {
            Sentry.captureException(e, jobScope);
            // Keep the row (is_github_ready stays false) so the reconciler + self-healing createRepo
            // can auto-repair a transient failure; deleting would orphan a possibly-blank GitHub repo
            // and hide it from the reconciler. Only a terminal (non-retryable) failure records
            // creation_error to park the row for an instructor (matches
            // autograder-create-repos-for-student).
            if (e instanceof NonRetryableRepoError) {
              await adminSupabase.from("repositories").update({ creation_error: e.message }).eq("id", dbRepo!.id);
            }
            errorMessages.push(
              `Error creating repo: ${repoName}, please ask your instructor to check that this is configured correctly.`
            );
          }
          return assignment;
        }

        // A parked repository waits for staff to fix it, and an unfinished one for the creation to finish.
        if (!isReadyForPermissionSync(group.repositories[0])) {
          return;
        }

        try {
          jobScope?.addBreadcrumb({
            category: "github",
            message: `Syncing permissions for ${repoName}, group ${group.id}`,
            level: "info"
          });
          const { madeChanges: madeChangesForRepo } = await syncLeasedGroupRepoPermissions(
            adminSupabase,
            group.id,
            (usernames, lease, expectedAccountIds) =>
              getGitProvider().syncRepoPermissions(
                c.classes!.github_org!,
                repoName,
                c.classes!.slug!,
                usernames,
                jobScope,
                { lease, expectedAccountIds }
              ),
            group.repositories[0].id
          );
          if (madeChangesForRepo) {
            madeChanges = true;
            repairKinds.add("repo_permission_sync");
          }
        } catch (e) {
          Sentry.captureException(e, jobScope);
          errorMessages.push(`Error syncing repo permissions for ${repoName}`);
        }
      });
    })
  );

  const requests = assignments!
    .filter(
      (assignment) =>
        !existingRepos.find((repo) => repo.assignment_id === assignment.id) &&
        !createdAsGroupRepos.find((_assignment) => _assignment?.id === assignment.id) &&
        assignment.group_config !== "groups"
    )
    .map(async (assignment) => {
      const userProfileID = classes.find((c) => c && c.class_id === assignment.class_id)?.profiles.id;
      if (!userProfileID) {
        throw new UserVisibleError(`User profile ID not found for class ${assignment.class_id}`);
      }
      //Is it a group assignment?
      const courseSlug = assignment.classes!.slug;
      const repoName = `${courseSlug}-${assignment.slug}-${githubUsername}`;
      // PER-JOB SCOPE, for the reason spelled out on the group-repo fan-out above: shared request
      // scope + concurrent fan-out means this closure's own captures would report another
      // repository's timings.
      const jobScope = scope?.clone() ?? scope;
      jobScope?.setTag("repository", `${assignment.classes!.github_org}/${repoName}`);
      if (existingRepos.find((repo) => repo.repository === `${assignment.classes!.github_org}/${repoName}`)) {
        jobScope?.addBreadcrumb({
          category: "github",
          message: `Repo ${repoName} already exists...`,
          level: "info"
        });
        return;
      }
      let strategy;
      try {
        strategy = await resolveStudentRepoStrategy(adminSupabase, assignment, userProfileID);
      } catch (e) {
        Sentry.captureException(e, jobScope);
        errorMessages.push(`Error creating repo: ${repoName}`);
        return;
      }
      if (strategy.kind === "skip" || !strategy.sourceRepo.includes("/")) {
        jobScope?.addBreadcrumb({
          category: "github",
          message: `No repository to create ${repoName} from`,
          level: "info"
        });
        return;
      }
      // Recorded after the repository is ready, for the reason given on the group path above.
      madeChanges = true;
      //Use service role key to insert the repo into the database
      const { error, data: dbRepo } = await adminSupabase
        .from("repositories")
        .insert({
          profile_id: userProfileID,
          class_id: assignment.class_id!,
          assignment_id: assignment.id,
          repository: `${assignment.classes!.github_org}/${repoName}`,
          ...forkUpstreamColumn(strategy)
        })
        .select("id")
        .single();
      if (error) {
        Sentry.captureException(error, jobScope);
        throw new UserVisibleError(`Error inserting repo: ${error}`);
      }

      try {
        jobScope?.addBreadcrumb({
          category: "github",
          message: `Creating repo and syncing permissions for ${repoName}, githubUsername: ${githubUsername}`,
          level: "info"
        });
        // E2E fixtures must never hit real GitHub (see group-repo path above).
        if (shouldSkipRealGithubForE2eFixture({ org: assignment.classes!.github_org, courseSlug, repoName })) {
          const { error: e2eReadyError } = await adminSupabase
            .from("repositories")
            .update({
              synced_repo_sha: `e2e-skip-${repoName}`,
              synced_handout_sha: assignment.latest_template_sha,
              is_github_ready: true
            })
            .eq("id", dbRepo!.id);
          if (e2eReadyError) {
            throw e2eReadyError;
          }
          repairKinds.add("individual_repo_create");
          return `e2e-skip-${repoName}`;
        }
        const created = await getGitProvider().createRepoWithProvenance(
          assignment.classes!.github_org!,
          repoName,
          strategy.sourceRepo,
          createRepoOptions(assignment, strategy),
          jobScope
        );
        // Before the permission sync, as for a group's repository above.
        await recordCreatedRepo(adminSupabase, dbRepo!.id, created, strategy, {
          synced_handout_sha: assignment.latest_template_sha
        });
        await syncLeasedIndividualRepoPermissions(
          adminSupabase,
          { profile_id: userProfileID, class_id: assignment.class_id! },
          (usernames, lease, expectedAccountIds) =>
            getGitProvider().syncRepoPermissions(
              assignment.classes!.github_org!,
              repoName,
              courseSlug!,
              usernames,
              jobScope,
              { lease, expectedAccountIds }
            ),
          dbRepo!.id
        );
        // The repo exists on GitHub but the row still says otherwise: a real failure, and one the
        // reconciler repairs. Throwing routes it through the same catch as a createRepo failure
        // rather than reporting a completed repair.
        if (!(await markRepositoryReady(adminSupabase, dbRepo!.id))) {
          throw new Error(`${repoName} could not be marked ready`);
        }
        repairKinds.add("individual_repo_create");

        return created.headSha;
      } catch (e) {
        Sentry.captureException(e, jobScope);
        errorMessages.push(`Error creating repo: ${repoName}`);
        // Keep the row so the reconciler + self-healing createRepo can auto-repair a transient
        // failure (deleting would orphan a possibly-blank GitHub repo and hide it from the
        // reconciler). Only a terminal (non-retryable) failure records creation_error to park the
        // row for an instructor (matches the group path above and autograder-create-repos-for-student).
        if (e instanceof NonRetryableRepoError) {
          await adminSupabase.from("repositories").update({ creation_error: e.message }).eq("id", dbRepo!.id);
        }
      }
    });
  await Promise.all(requests);

  // Sync permissions for existing individual repos, except parked and unfinished ones
  const individualRepoSyncPromises = individualReposToSync
    .filter((repo) => repo.repository && repo.repository.includes("/") && isReadyForPermissionSync(repo))
    .map(async (repo) => {
      // PER-JOB SCOPE, for the reason spelled out on the group-repo fan-out above: shared request
      // scope + concurrent fan-out means this closure's own captures would report another
      // repository's timings.
      const jobScope = scope?.clone() ?? scope;
      jobScope?.setTag("repository", repo.repository);
      try {
        const [orgName, repoName] = repo.repository.split("/");
        const classSlug = classes.find((c) => c.class_id === repo.class_id)?.classes?.slug;
        if (classSlug) {
          jobScope?.addBreadcrumb({
            category: "github",
            message: `Syncing permissions for ${repo.repository}, githubUsername: ${githubUsername}`,
            level: "info"
          });
          const { madeChanges: madeChangesForRepo } = await syncLeasedIndividualRepoPermissions(
            adminSupabase,
            { profile_id: repo.profile_id!, class_id: repo.class_id },
            (usernames, lease, expectedAccountIds) =>
              getGitProvider().syncRepoPermissions(orgName, repoName, classSlug, usernames, jobScope, {
                lease,
                expectedAccountIds
              }),
            repo.id
          );
          if (madeChangesForRepo) {
            madeChanges = true;
            repairKinds.add("repo_permission_sync");
          }
        }
      } catch (e) {
        Sentry.captureException(e, jobScope);
        errorMessages.push(`Error syncing permissions for repo: ${repo.repository}`);
      }
    });

  // Sync permissions for existing group repos, except parked and unfinished ones
  const groupRepoSyncPromises = groupReposToSync
    .filter((repo) => repo.repository && repo.repository.includes("/") && isReadyForPermissionSync(repo))
    .map(async (repo) => {
      // PER-JOB SCOPE, for the reason spelled out on the group-repo fan-out above: shared request
      // scope + concurrent fan-out means this closure's own captures would report another
      // repository's timings.
      const jobScope = scope?.clone() ?? scope;
      jobScope?.setTag("repository", repo.repository);
      try {
        const [orgName, repoName] = repo.repository.split("/");
        const classSlug = classes.find((c) => c.class_id === repo.class_id)?.classes?.slug;

        // Find the assignment group for this repo
        const groupMembership = classes
          .flatMap((c) => c!.profiles!.assignment_groups_members!)
          .find((gm) => gm.assignment_groups.repositories.some((r) => r.id === repo.id));

        if (classSlug && groupMembership) {
          jobScope?.addBreadcrumb({
            category: "github",
            message: `Syncing permissions for ${repo.repository}, group ${groupMembership.assignment_groups.id}`,
            level: "info"
          });
          const { madeChanges: madeChangesForRepo } = await syncLeasedGroupRepoPermissions(
            adminSupabase,
            groupMembership.assignment_groups.id,
            (usernames, lease, expectedAccountIds) =>
              getGitProvider().syncRepoPermissions(orgName, repoName, classSlug, usernames, jobScope, {
                lease,
                expectedAccountIds
              }),
            repo.id
          );
          if (madeChangesForRepo) {
            madeChanges = true;
            repairKinds.add("repo_permission_sync");
          }
        }
      } catch (e) {
        Sentry.captureException(e, jobScope);
        errorMessages.push(`Error syncing permissions for repo: ${repo.repository}`);
      }
    });

  await Promise.all([...individualRepoSyncPromises, ...groupRepoSyncPromises]);
  // The capture itself lives in syncGitHubUser: staff-only repairs and a GitHub username change
  // happen outside this function and were invisible in Sentry while the event was emitted here.
  return { madeChanges, errorMessages, repairKinds };
}
async function fetchGitHubUserLogin(
  githubUserId: string | null | undefined,
  githubOrg: string,
  scope: Sentry.Scope
): Promise<{ login: string | null; error?: string }> {
  if (!githubUserId) {
    return { login: null, error: "User has no GitHub user ID" };
  }
  const accountId = Number(githubUserId);
  if (!Number.isFinite(accountId)) {
    return { login: null, error: "User has an invalid GitHub user ID" };
  }
  const octokit = await getOctoKit(githubOrg, scope);
  if (!octokit) {
    throw new UserVisibleError("Error fetching octokit");
  }
  try {
    const gitHubUser = await octokit.request("GET /user/{account_id}", {
      account_id: accountId,
      headers: {
        "X-GitHub-Api-Version": "2022-11-28"
      }
    });
    if (gitHubUser.status !== 200) {
      Sentry.captureException(gitHubUser, scope);
      return { login: null, error: "Error fetching GitHub user" };
    }
    return { login: gitHubUser.data.login };
  } catch (error) {
    Sentry.captureException(error, scope);
    return { login: null, error: "Error fetching GitHub user" };
  }
}

async function getOrgMembershipStatus(
  org: string,
  username: string | null,
  scope: Sentry.Scope
): Promise<GitHubMembershipStatus> {
  if (!username) {
    return { state: "unknown", isMember: false, error: "No GitHub username is linked" };
  }
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new UserVisibleError("Error fetching octokit");
  }
  try {
    const membership = await octokit.request("GET /orgs/{org}/memberships/{username}", {
      org,
      username
    });
    const state =
      membership.data.state === "active" || membership.data.state === "pending" ? membership.data.state : "unknown";
    return { state, isMember: state === "active" };
  } catch (error) {
    if ((error as { status?: number }).status === 404) {
      return { state: "not_found", isMember: false };
    }
    Sentry.captureException(error, scope);
    return { state: "unknown", isMember: false, error: "Error checking organization membership" };
  }
}

async function getTeamMembershipStatus(
  org: string,
  teamSlug: string | null,
  username: string | null,
  scope: Sentry.Scope
): Promise<GitHubMembershipStatus> {
  if (!teamSlug) {
    return { state: "unknown", isMember: false, error: "Course has no student team slug" };
  }
  if (!username) {
    return { state: "unknown", isMember: false, error: "No GitHub username is linked" };
  }
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new UserVisibleError("Error fetching octokit");
  }
  try {
    const membership = await octokit.request("GET /orgs/{org}/teams/{team_slug}/memberships/{username}", {
      org,
      team_slug: teamSlug,
      username
    });
    const state =
      membership.data.state === "active" || membership.data.state === "pending" ? membership.data.state : "unknown";
    return { state, isMember: state === "active" };
  } catch (error) {
    if ((error as { status?: number }).status === 404) {
      return { state: "not_found", isMember: false };
    }
    Sentry.captureException(error, scope);
    return { state: "unknown", isMember: false, error: "Error checking team membership" };
  }
}

async function getTargetStudentEnrollment(
  adminSupabase: AdminSupabase,
  courseId: number,
  userRoleId: number,
  scope: Sentry.Scope
): Promise<TargetStudentEnrollment> {
  const { data, error } = await adminSupabase
    .from("user_roles")
    .select(
      "id, user_id, role, github_org_confirmed, users(email, github_username, github_user_id, last_github_user_sync), classes(id, slug, github_org)"
    )
    .eq("id", userRoleId)
    .eq("class_id", courseId)
    .maybeSingle();
  if (error) {
    Sentry.captureException(error, scope);
    throw new UserVisibleError("Error fetching enrollment");
  }
  if (!data) {
    throw new UserVisibleError("Student enrollment not found");
  }
  if (data.role !== "student") {
    throw new UserVisibleError("GitHub diagnostics are only available for students");
  }
  return data as TargetStudentEnrollment;
}

async function diagnoseGitHubLinkStatus(
  target: TargetStudentEnrollment,
  scope: Sentry.Scope
): Promise<GitHubLinkStatus> {
  const githubOrg = target.classes?.github_org ?? null;
  const studentTeamSlug = target.classes?.slug ? `${target.classes.slug}-students` : null;
  let currentGithubUsername: string | null = null;
  if (githubOrg) {
    const currentUser = await fetchGitHubUserLogin(target.users?.github_user_id, githubOrg, scope);
    currentGithubUsername = currentUser.login;
  }
  const usernameForMembership = currentGithubUsername ?? target.users?.github_username ?? null;
  const orgMembership: GitHubMembershipStatus = githubOrg
    ? await getOrgMembershipStatus(githubOrg, usernameForMembership, scope)
    : { state: "unknown", isMember: false, error: "Course has no GitHub organization" };
  const teamMembership: GitHubMembershipStatus = githubOrg
    ? await getTeamMembershipStatus(githubOrg, studentTeamSlug, usernameForMembership, scope)
    : { state: "unknown", isMember: false, error: "Course has no GitHub organization" };

  return {
    courseId: target.classes?.id ?? 0,
    userRoleId: target.id,
    userId: target.user_id,
    email: target.users?.email ?? null,
    githubUsername: target.users?.github_username ?? null,
    githubUserId: target.users?.github_user_id ?? null,
    currentGithubUsername,
    usernameChanged: Boolean(
      currentGithubUsername &&
        target.users?.github_username &&
        currentGithubUsername.toLowerCase() !== target.users.github_username.toLowerCase()
    ),
    classOrg: githubOrg,
    studentTeamSlug,
    githubOrgConfirmed: target.github_org_confirmed,
    lastGithubUserSync: target.users?.last_github_user_sync ?? null,
    orgMembership,
    teamMembership
  };
}

async function syncGitHubUser(
  userId: string,
  githubOrg: string,
  force: boolean,
  scope: Sentry.Scope
): Promise<{ success: boolean; message: string }> {
  const adminSupabase = getAdminSupabase();
  const { data: userData, error: userError } = await adminSupabase
    .from("users")
    .select("github_username, github_user_id, last_github_user_sync")
    .eq("user_id", userId)
    .single();
  if (userError) {
    Sentry.captureException(userError, scope);
    throw new SecurityError("Error fetching user");
  }
  if (
    !force &&
    userData?.last_github_user_sync &&
    new Date(userData.last_github_user_sync) > new Date(new Date().getTime() - 1000 * 60 * 60 * 24)
  ) {
    return {
      success: false,
      message: `User has already been synced recently. If you still are struggling with GitHub permissions, please email ${Deno.env.get("SUPPORT_EMAIL") || "(No support email set)"}.`
    };
  }
  if (!userData?.github_user_id) {
    throw new UserVisibleError("User has no github user id");
  }
  const gitHubUser = await fetchGitHubUserLogin(userData.github_user_id, githubOrg, scope);
  if (!gitHubUser.login) {
    throw new UserVisibleError("Error fetching github user");
  }
  const { error: updateError } = await adminSupabase
    .from("users")
    .update({ github_username: gitHubUser.login, last_github_user_sync: new Date().toISOString() })
    .eq("user_id", userId);
  if (updateError) {
    Sentry.captureException(updateError, scope);
    throw new UserVisibleError("Error updating user");
  }

  // Ensure staff org/team membership for any instructor/grader roles this user has.
  // (ensureAllReposExist only operates on student roles.)
  const staffResult = await ensureStaffOrgMembership(userId, gitHubUser.login, scope);

  //For good measure, make sure that all repos for the student exist and have the correct permissions
  const {
    madeChanges: studentMadeChanges,
    errorMessages: studentErrorMessages,
    repairKinds: studentRepairKinds
  } = await ensureAllReposExist(userId, gitHubUser.login, scope);
  const madeChanges = staffResult.madeChanges || studentMadeChanges;
  const errorMessages = [...staffResult.errorMessages, ...studentErrorMessages];
  const changedUsername = userData.github_username !== gitHubUser.login;
  const repairKinds = new Set<RepairKind>([...staffResult.repairKinds, ...studentRepairKinds]);
  if (changedUsername) {
    // A rename is a repair too: the stored login was wrong, and every GitHub call made on the
    // user's behalf between the rename and this sync was made against a login that no longer
    // existed. Tagged, but deliberately not folded into madeChanges, whose meaning ("repositories
    // were updated, refresh the page") the UI depends on.
    repairKinds.add("github_username_changed");
  }
  const messages = [];
  if (changedUsername) {
    Sentry.addBreadcrumb({
      category: "github",
      message: `GitHub username updated from ${userData.github_username} to ${gitHubUser.login}. Please refresh the page.`,
      level: "info"
    });
    messages.push(
      `GitHub username updated from ${userData.github_username} to ${gitHubUser.login}. Please refresh the page.`
    );
  }
  if (madeChanges) {
    messages.push(`Repositories were updated. Please refresh the page.`);
  }
  if (repairKinds.size > 0) {
    // One tag per kind so a Sentry search can count a single repair, plus the sorted join so the
    // combinations are countable too. The message text is unchanged on purpose: it keeps the
    // existing issue's history rather than splitting it in two on the day this ships.
    const kinds = [...repairKinds].sort();
    scope.setTag("repair_kinds", kinds.join(","));
    for (const kind of kinds) {
      scope.setTag(`repair_${kind}`, "true");
    }
    scope.setContext("repairs", { kinds, made_changes: madeChanges, errors: errorMessages.length });
    Sentry.captureMessage("Fix GitHub button made changes", scope);
  }
  messages.push(...errorMessages);
  return {
    success: true,
    message: messages.join("\n")
  };
}

async function removeUserFromOrg(githubOrg: string, githubUsername: string, scope: Sentry.Scope) {
  const octokit = await getOctoKit(githubOrg, scope);
  if (!octokit) {
    throw new UserVisibleError("Error fetching octokit");
  }
  try {
    await octokit.request("DELETE /orgs/{org}/memberships/{username}", {
      org: githubOrg,
      username: githubUsername
    });
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 404) {
      return false;
    }
    Sentry.captureException(error, scope);
    throw new UserVisibleError("Error removing student from GitHub organization");
  }
}

async function unlinkGitHubIdentityForUser(userEmail: string, scope: Sentry.Scope) {
  const adminSupabase = getAdminSupabase();
  const { data: magicLinkData, error: magicLinkError } = await adminSupabase.auth.admin.generateLink({
    email: userEmail,
    type: "magiclink"
  });
  if (magicLinkError || !magicLinkData.properties?.hashed_token) {
    Sentry.captureException(magicLinkError, scope);
    throw new UserVisibleError("Error generating sign-in link for student");
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? Deno.env.get("NEXT_PUBLIC_SUPABASE_URL");
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new UserVisibleError("Missing Supabase URL or anon key");
  }

  const userSupabase = createClient<Database>(supabaseUrl, supabaseAnonKey, { auth: REQUEST_SCOPED_AUTH_OPTIONS });
  const { data: sessionData, error: sessionError } = await userSupabase.auth.verifyOtp({
    token_hash: magicLinkData.properties.hashed_token,
    type: "magiclink"
  });
  if (sessionError || !sessionData.session) {
    Sentry.captureException(sessionError, scope);
    throw new UserVisibleError("Error signing in as student");
  }

  const { data: identitiesData, error: identitiesError } = await userSupabase.auth.getUserIdentities();
  if (identitiesError) {
    Sentry.captureException(identitiesError, scope);
    throw new UserVisibleError("Error fetching student identities");
  }

  const githubIdentity = identitiesData?.identities.find((identity) => identity.provider === "github");
  if (!githubIdentity) {
    return false;
  }

  const { error: unlinkError } = await userSupabase.auth.unlinkIdentity(githubIdentity);
  if (unlinkError) {
    Sentry.captureException(unlinkError, scope);
    throw new UserVisibleError("Error unlinking GitHub identity");
  }
  await userSupabase.auth.signOut();
  return true;
}

async function handleInstructorGitHubRequest(req: Request, body: InstructorGitHubRequest, scope: Sentry.Scope) {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    throw new SecurityError("Missing Authorization header");
  }
  await assertUserIsInstructor(body.courseId, authHeader);
  const adminSupabase = getAdminSupabase();
  const target = await getTargetStudentEnrollment(adminSupabase, body.courseId, body.userRoleId, scope);

  if (body.action === "diagnose") {
    return { status: await diagnoseGitHubLinkStatus(target, scope) };
  }

  if (body.action === "sync") {
    scope.setTag("sync_trigger", "instructor");
    if (!target.classes?.github_org) {
      throw new UserVisibleError("Course has no GitHub organization configured");
    }
    const syncResult = await syncGitHubUser(target.user_id, target.classes.github_org, true, scope);
    const refreshedTarget = await getTargetStudentEnrollment(adminSupabase, body.courseId, body.userRoleId, scope);
    return {
      message: syncResult.message || "GitHub permissions synced.",
      status: await diagnoseGitHubLinkStatus(refreshedTarget, scope)
    };
  }

  if (!target.users?.email) {
    throw new UserVisibleError("Student has no email address");
  }
  let removedFromOrg = false;
  if (target.classes?.github_org) {
    const currentUser = await fetchGitHubUserLogin(target.users.github_user_id, target.classes.github_org, scope);
    const usernameForRemoval = currentUser.login ?? target.users.github_username;
    if (usernameForRemoval) {
      removedFromOrg = await removeUserFromOrg(target.classes.github_org, usernameForRemoval, scope);
    }
  }
  const unlinkedIdentity = await unlinkGitHubIdentityForUser(target.users.email, scope);
  const { error: updateUserError } = await adminSupabase
    .from("users")
    .update({ github_username: null, github_user_id: null, last_github_user_sync: null })
    .eq("user_id", target.user_id);
  if (updateUserError) {
    Sentry.captureException(updateUserError, scope);
    throw new UserVisibleError("Error clearing GitHub link from student");
  }
  const { error: updateRoleError } = await adminSupabase
    .from("user_roles")
    .update({ github_org_confirmed: false })
    .eq("id", target.id);
  if (updateRoleError) {
    Sentry.captureException(updateRoleError, scope);
    throw new UserVisibleError("Error clearing GitHub organization status");
  }

  const refreshedTarget = await getTargetStudentEnrollment(adminSupabase, body.courseId, body.userRoleId, scope);
  return {
    message: unlinkedIdentity
      ? "GitHub identity unlinked and organization membership removed."
      : "No GitHub identity was linked; organization membership was checked.",
    removedFromOrg,
    unlinkedIdentity,
    status: await diagnoseGitHubLinkStatus(refreshedTarget, scope)
  };
}

async function parseRequestBody(req: Request): Promise<Record<string, unknown>> {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

async function handleStudentGitHubSync(req: Request, source: string, scope: Sentry.Scope) {
  // "login" or "button" — the two callers are indistinguishable in production otherwise, and the
  // repairs recorded here were mostly the login-time reconcile rather than a student pressing
  // anything. Normalized to those two values rather than passed through: the label is
  // client-supplied, and an unbounded tag would be a cardinality hole in Sentry.
  scope.setTag("sync_trigger", source === "login" ? "login" : "button");
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    throw new SecurityError("Missing Authorization header");
  }
  const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS,
    global: {
      headers: { Authorization: authHeader }
    }
  });
  const token = authHeader.replace("Bearer ", "");
  const {
    data: { user }
  } = await supabase.auth.getUser(token);
  if (!user) {
    throw new SecurityError("User not found");
  }
  const { data: classRows, error: classError } = await supabase
    .from("classes")
    .select("github_org, start_date, end_date, archived, user_roles!inner(user_id, disabled, github_org_confirmed)")
    .eq("user_roles.user_id", user.id)
    .eq("user_roles.disabled", false)
    .not("github_org", "is", "null");
  if (classError) {
    Sentry.captureException(classError, scope);
    throw new UserVisibleError("Error fetching class");
  }
  const orgs = [...new Set((classRows ?? []).map((c) => c.github_org).filter((o): o is string => Boolean(o)))];
  if (orgs.length === 0) {
    throw new UserVisibleError("User not in any classes");
  }

  // Force past syncGitHubUser's 24h recent-sync throttle when the user still has an unconfirmed
  // org enrollment. syncGitHubUser stamps last_github_user_sync before reconciling, so a run that
  // failed part-way (e.g. a transient error in ensureAllReposExist) would otherwise leave the user
  // throttled with github_org_confirmed = false — the "accept your invitation" banner stuck for 24h.
  // Deciding force server-side from github_org_confirmed (not a client flag) keeps the throttle's
  // anti-spam guarantee for already-reconciled users while letting a stuck user retry each login.
  // Treat NULL github_org_confirmed as unconfirmed too (the column is nullable): the invitation
  // banner shows whenever github_org_confirmed is falsy, so `!== true` keeps this force decision
  // aligned with the banner instead of skipping NULL rows that still show the stuck banner.
  //
  // A class whose window is provably closed does NOT count, because nothing will ever confirm that
  // enrollment again: this function skips reconciling a closed class, and so does the hourly
  // reconciler. Leaving it in would make an enrollment that ends unconfirmed — a user who left the
  // org after the course finished, which the member_removed webhook now records — force a full
  // reconciliation, GitHub calls included, on every login the user ever makes.
  const hasUnconfirmedEnrollment = (classRows ?? []).some(
    (c) => !isOrgInviteWindowKnownClosed(c) && (c.user_roles ?? []).some((r) => r.github_org_confirmed !== true)
  );

  // syncGitHubUser reconciles ALL of the user's enrolled orgs/teams internally (see
  // ensureAllReposExist + ensureStaffOrgMembership), so a single successful call covers every org.
  // The org argument only selects which org's GitHub App installation resolves the login from the
  // github_user_id — so try each until one succeeds, ensuring one mis-installed org doesn't block
  // reconciliation of the rest.
  let lastError: unknown;
  for (let i = 0; i < orgs.length; i++) {
    const org = orgs[i];
    // The first attempt respects the throttle decision (hasUnconfirmedEnrollment). RETRIES force
    // past it: syncGitHubUser stamps last_github_user_sync before reconciling, so a first attempt
    // that throws mid-reconcile would leave a retry hitting the 24h recent-sync gate — which returns
    // a benign "synced recently" response that would mask the real failure and report a repair that
    // never happened. Forcing retries makes them actually run (and surface a real error if they too
    // fail).
    const force = i > 0 || hasUnconfirmedEnrollment;
    try {
      return await syncGitHubUser(user.id, org, force, scope);
    } catch (e) {
      lastError = e;
      Sentry.captureException(e, scope);
      scope?.addBreadcrumb({
        category: "github",
        level: "warning",
        message: `GitHub sync via org ${org} failed, trying next org if any: ${e}`
      });
    }
  }
  throw lastError instanceof Error ? lastError : new UserVisibleError("Error syncing GitHub account");
}

async function handleRequest(req: Request, scope: Sentry.Scope) {
  const body = await parseRequestBody(req);
  if (body.action === "diagnose" || body.action === "sync" || body.action === "unlink") {
    return await handleInstructorGitHubRequest(req, body as InstructorGitHubRequest, scope);
  }
  return await handleStudentGitHubSync(req, typeof body.source === "string" ? body.source : "button", scope);
}
Deno.serve(async (req) => {
  return await wrapRequestHandler(req, handleRequest);
});
