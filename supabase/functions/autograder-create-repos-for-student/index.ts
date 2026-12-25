import { createClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { TZDate } from "npm:@date-fns/tz";
import { AutograderCreateReposForStudentRequest } from "../_shared/FunctionTypes.d.ts";
import {
  getDefaultBranchHeadSha,
  isUserInOrg,
  acquireCreateRepoLease,
  type CreateRepoLeaseHandle,
  NonRetryableRepoError,
  persistProvisionedRepoBaselines,
  reinviteToOrgTeam,
  SupersededCreateRepoError
} from "../_shared/GitHubWrapper.ts";
import { forgejoConfig } from "../_shared/ForgejoWrapper.ts";
import { getGitProvider } from "../_shared/GitProvider.ts";
import { isServiceRoleRequest, SecurityError, UserVisibleError, wrapRequestHandler } from "../_shared/HandlerUtils.ts";
import { sanitizeRepoNameComponent } from "../_shared/repoNames.ts";
import { shouldSkipRealGithubForE2eFixture } from "../_shared/e2eGithubGuard.ts";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  resolveRepoCreationStrategy,
  type AssignmentForRepoCreation,
  type SourceRepoRow
} from "../_shared/repoCreationStrategy.ts";
import type { BranchProtectionConfig } from "../_shared/branchProtection.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { createForgejoTestRepo } from "../forgejo-reconciler/testRepo.ts";

function branchProtectionFromAssignment(a: {
  protect_block_force_push?: boolean | null;
  protect_require_pull_request?: boolean | null;
  protect_required_reviewers?: number | null;
}): BranchProtectionConfig {
  return {
    blockForcePush: a.protect_block_force_push ?? true,
    requirePullRequest: a.protect_require_pull_request ?? false,
    requiredReviewers: a.protect_required_reviewers ?? 0
  };
}

async function resolveLiveGroupUsernames(
  adminSupabase: ReturnType<typeof createClient<Database>>,
  assignmentGroupId: number
): Promise<string[]> {
  const { data: members, error } = await adminSupabase
    .from("assignment_groups_members")
    .select(
      "profiles!profile_id(user_roles!user_roles_private_profile_id_fkey(disabled, role, github_org_confirmed, users(github_username)))"
    )
    .eq("assignment_group_id", assignmentGroupId);
  if (error) throw error;
  const usernames = new Set<string>();
  for (const m of members ?? []) {
    const rawRoles = m.profiles?.user_roles;
    const roles = Array.isArray(rawRoles) ? rawRoles : rawRoles ? [rawRoles] : [];
    for (const role of roles) {
      if (
        role &&
        !role.disabled &&
        role.role === "student" &&
        role.github_org_confirmed === true &&
        role.users?.github_username
      ) {
        usernames.add(role.users.github_username);
      }
    }
  }
  return Array.from(usernames);
}

async function fetchSourceAssignmentRepos(
  adminSupabase: ReturnType<typeof createClient<Database>>,
  assignment: { repo_mode?: string | null; source_assignment_id?: number | null }
): Promise<SourceRepoRow[]> {
  if (assignment.repo_mode !== "fork_from_prior_assignment" || !assignment.source_assignment_id) {
    return [];
  }
  const { data, error } = await adminSupabase
    .from("repositories")
    .select("repository, profile_id, assignment_group_id, assignment_groups(name)")
    .eq("assignment_id", assignment.source_assignment_id)
    .limit(2000);
  if (error) {
    throw new Error(`Error fetching source assignment repositories: ${error.message}`);
  }
  return (data ?? []).map((r) => ({
    repository: r.repository,
    profile_id: r.profile_id,
    assignment_group_id: r.assignment_group_id,
    group_name: r.assignment_groups?.name ?? null
  }));
}

async function handleRequest(req: Request, scope: Sentry.Scope) {
  scope?.setTag("function", "autograder-create-repos-for-student");
  // Check for edge function secret authentication
  const edgeFunctionSecret = req.headers.get("x-edge-function-secret");
  const expectedSecret = Deno.env.get("EDGE_FUNCTION_SECRET") || "some-secret-value";
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  let userId: string;
  let githubUsername: string | null;
  let classId: number | undefined;
  let assignmentId: number | undefined;
  let forTestAssignment = false;
  let usedEdgeSecretAuth = false;
  let templateRepoOverride: string | undefined;
  const syncAllPermissions = true;

  if (edgeFunctionSecret && expectedSecret && edgeFunctionSecret === expectedSecret) {
    usedEdgeSecretAuth = true;
    // For reasons that are not clear, we set it up so call_edge_function_internal will send params as GET, even on a POST?
    const url = new URL(req.url);
    const class_id = Number.parseInt(url.searchParams.get("class_id")!);
    console.log("class_id", class_id);
    const user_id = url.searchParams.get("user_id");
    console.log("user_id", user_id);
    const assignment_id_param = url.searchParams.get("assignment_id");
    assignmentId = assignment_id_param ? Number.parseInt(assignment_id_param) : undefined;
    forTestAssignment = url.searchParams.get("for_test_assignment") === "true";
    templateRepoOverride = url.searchParams.get("template_repo_override") ?? undefined;
    console.log("assignment_id", assignmentId);
    // syncAllPermissions = url.searchParams.get("sync_all_permissions") === "true";
    console.log("sync_all_permissions", syncAllPermissions);

    // Edge function secret authentication - get user_id from request body
    if (!user_id) {
      throw new UserVisibleError("user_id is required when using edge function secret authentication", 400);
    }

    userId = user_id;
    classId = class_id;
    console.log("Creating GitHub repos for student with user_id:", userId, "class_id:", classId);
    // Get the user's Github username
    const { data: userData, error: userDataError } = await adminSupabase
      .from("users")
      .select("github_username")
      .eq("user_id", userId)
      .single();
    if (userDataError) {
      console.error(userDataError);
      throw new SecurityError(`Invalid user: ${userId}`);
    }
    if (!userData) {
      throw new SecurityError(`Invalid user: ${userId}`);
    }
    githubUsername = userData.github_username;
    scope?.setTag("Source", "edge-function-secret");
  } else if (isServiceRoleRequest(req.headers.get("Authorization"))) {
    // Service-role JWT path — used by admin scripts (demo provisioning) that need to
    // pass user_id + template_repo_override without minting a real user JWT. Treated as
    // trusted (same as edge-function-secret) since possession of the service role key
    // already implies full admin privileges.
    usedEdgeSecretAuth = true;
    let requestBody: AutograderCreateReposForStudentRequest = {};
    if (req.method === "POST") {
      try {
        requestBody = await req.json();
      } catch {
        console.log("No request body or invalid JSON, using defaults");
      }
    }
    if (!requestBody.user_id) {
      throw new UserVisibleError("user_id is required when calling with the service-role key", 400);
    }
    userId = requestBody.user_id;
    classId = requestBody.class_id;
    assignmentId = requestBody.assignment_id;
    forTestAssignment = requestBody.for_test_assignment === true;
    templateRepoOverride = requestBody.template_repo_override;
    const { data: userData, error: userDataError } = await adminSupabase
      .from("users")
      .select("github_username")
      .eq("user_id", userId)
      .single();
    if (userDataError || !userData) {
      throw new SecurityError(`Invalid user: ${userId}`);
    }
    githubUsername = userData.github_username;
    scope?.setTag("Source", "service-role-jwt");
  } else {
    // JWT authentication - parse request body for parameters
    let requestBody: AutograderCreateReposForStudentRequest = {};
    if (req.method === "POST") {
      try {
        requestBody = await req.json();
      } catch {
        // If no body or invalid JSON, use default empty object
        console.log("No request body or invalid JSON, using defaults");
      }
    }
    // syncAllPermissions = requestBody.sync_all_permissions || false;
    classId = requestBody.class_id;
    assignmentId = requestBody.assignment_id;
    forTestAssignment = requestBody.for_test_assignment === true;
    console.log("sync_all_permissions", syncAllPermissions);
    console.log("assignment_id", assignmentId);

    const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      auth: REQUEST_SCOPED_AUTH_OPTIONS,
      global: {
        headers: { Authorization: req.headers.get("Authorization") || "" }
      }
    });
    // JWT authentication - get user from token
    const { data: user } = await supabase.auth.getUser();
    if (!user) {
      throw new UserVisibleError("User not found");
    }
    userId = user.user!.id;
    console.log("Creating GitHub repos for student ", user.user!.email);

    // Get the user's Github username
    const { data: userData, error: userDataError } = await supabase
      .from("users")
      .select("github_username")
      .eq("user_id", userId)
      .single();
    if (userDataError) {
      console.error(userDataError);
      throw new SecurityError(`Invalid user: ${userId}`);
    }
    if (!userData) {
      throw new SecurityError(`Invalid user: ${userId}`);
    }
    githubUsername = userData.github_username;
    scope?.setTag("Source", "jwt");
  }
  scope?.setTag("class_id", classId?.toString() || "(null)");
  scope?.setTag("user_id", userId);
  scope?.setTag("github_username", githubUsername);
  if (templateRepoOverride !== undefined) {
    if (!usedEdgeSecretAuth) {
      throw new UserVisibleError("template_repo_override requires edge-function-secret or service-role auth", 403);
    }
    if (assignmentId === undefined) {
      throw new UserVisibleError("template_repo_override requires assignment_id", 400);
    }
    scope?.setTag("template_repo_override", templateRepoOverride);
  }

  if (forTestAssignment) {
    if (assignmentId === undefined) {
      throw new UserVisibleError("for_test_assignment requires assignment_id", 400);
    }
    // Do not trust the flag from the browser unless the caller is course staff (or platform admin).
    if (!usedEdgeSecretAuth) {
      const { data: assignmentRow, error: assignmentLookupError } = await adminSupabase
        .from("assignments")
        .select("class_id")
        .eq("id", assignmentId)
        .maybeSingle();
      if (assignmentLookupError || !assignmentRow) {
        throw new UserVisibleError("Assignment not found", 404);
      }
      const { data: staffRow } = await adminSupabase
        .from("user_roles")
        .select("id")
        .eq("user_id", userId)
        .eq("class_id", assignmentRow.class_id)
        .eq("disabled", false)
        .in("role", ["instructor", "grader"])
        .maybeSingle();
      const { data: adminRows } = await adminSupabase
        .from("user_roles")
        .select("id")
        .eq("user_id", userId)
        .eq("role", "admin")
        .eq("disabled", false)
        .limit(1);
      if (!staffRow && (!adminRows || adminRows.length === 0)) {
        throw new UserVisibleError("Only instructors and graders can create test assignment repositories", 403);
      }
    }
  }

  // A Forgejo assignment's test repo is made on Forgejo, which needs no GitHub username.
  if (forTestAssignment && assignmentId !== undefined) {
    const { data: testAssignment, error: testAssignmentError } = await adminSupabase
      .from("assignments")
      .select("id, class_id, slug, template_repo, repo_mode, git_provider, classes(slug, forgejo_org)")
      .eq("id", assignmentId)
      .maybeSingle();
    if (testAssignmentError) throw testAssignmentError;
    if (testAssignment?.git_provider === "forgejo") {
      scope?.setTag("git_provider", "forgejo");
      return await createForgejoTestRepo(adminSupabase, forgejoConfig(), testAssignment, userId);
    }
  }
  if (!githubUsername) {
    throw new UserVisibleError(`User ${userId} has no Github username linked`, 400);
  }

  //Must use adminSupabase because students can't see each others' github usernames
  let classesQuery = adminSupabase
    .from("user_roles")
    .select(
      // "*"
      // "class_id, classes(slug, github_org), profiles!private_profile_id(id, name, sortable_name, repositories(*), assignment_groups_members!assignment_groups_members_profile_id_fkey(*,assignments(*), assignment_groups(*,repositories(*)), user_roles(users(github_username)))))",
      "class_id, github_org_confirmed, classes(slug, github_org, assignments(git_provider)), profiles!private_profile_id(id, name, sortable_name, repositories(*), assignment_groups_members!assignment_groups_members_profile_id_fkey(*, assignments(*), assignment_groups(*, repositories(*), assignment_groups_members(*, user_roles(users(github_username))))))"
    )
    .eq("disabled", false)
    .eq("user_id", userId)
    .is("classes.assignments.archived_at", null)
    .not("classes.assignments.repo_mode", "in", "(none,no_submission)");

  // If class_id is provided, filter to only that class
  if (classId) {
    classesQuery = classesQuery.eq("class_id", classId);
  }

  const { data: classData, error: classesError } = await classesQuery;
  if (classesError) {
    console.error(classesError);
    throw new UserVisibleError("Error fetching classes");
  }
  if (!classData) {
    throw new UserVisibleError("User is not a student", 400);
  }
  // The query keeps only live repo-backed assignments, since no-repo ones default to GitHub. Skip a
  // class only when all of those are on Forgejo; a class with none still gets its GitHub org invite.
  const githubClasses = classData.filter(
    (c) => !c.classes.assignments.length || c.classes.assignments.some((a) => a.git_provider === "github")
  );
  const allClasses = await Promise.all(
    githubClasses.map(async (c) => {
      // Guard against missing github_org
      if (!c.classes.github_org) {
        console.warn(`Class ${c.class_id} has no github_org configured, setting isInOrg to false`);
        Sentry.addBreadcrumb({
          category: "autograder-create-repos-for-student",
          message: `Class ${c.class_id} has no github_org configured`,
          level: "warning",
          data: { class_id: c.class_id }
        });
        return { ...c, isInOrg: false };
      }

      // Guard against missing githubUsername
      if (!githubUsername) {
        console.warn(`User ${userId} has no github_username, setting isInOrg to false`);
        Sentry.addBreadcrumb({
          category: "autograder-create-repos-for-student",
          message: `User ${userId} has no github_username`,
          level: "warning",
          data: { user_id: userId }
        });
        return { ...c, isInOrg: false };
      }

      // Check if user is in org with error handling
      let isInOrg = false;
      try {
        isInOrg = await isUserInOrg(githubUsername, c.classes.github_org);
      } catch (error) {
        console.error(`Error checking if user ${githubUsername} is in org ${c.classes.github_org}:`, error);
        Sentry.captureException(error, {
          tags: {
            operation: "isUserInOrg",
            org: c.classes.github_org,
            github_username: githubUsername
          },
          extra: {
            class_id: c.class_id,
            user_id: userId
          }
        });
        // Fail closed - assume user is not in org
        isInOrg = false;
      }

      return { ...c, isInOrg };
    })
  );
  await Promise.all(
    allClasses
      .filter((c) => !c.isInOrg)
      .map(async (c) => {
        console.log(`User ${userId} is not in org ${c.classes.github_org}, updating user_roles`);
        Sentry.addBreadcrumb({
          category: "autograder-create-repos-for-student",
          message: `User ${userId} is not in org ${c.classes.github_org}, updating user_roles`,
          level: "info"
        });

        // reinviteToOrgTeam returns true when it dispatched a fresh org invite (the user is now a
        // PENDING member) and false when the user is already an active org/team member (in which case
        // it has already marked the role org-confirmed). Track the intended github_org_confirmed value
        // so we don't clobber an already-confirmed member back to unconfirmed. null => leave the row
        // untouched (fatal error), so the student stays eligible for the invitation_date IS NULL backstop.
        let orgConfirmed: boolean | null = null;
        try {
          const inviteSent = await reinviteToOrgTeam(
            c.classes.github_org!,
            c.classes.slug! + "-students",
            githubUsername!,
            undefined,
            { userId }
          );
          // fresh invite dispatched => pending (false); already a member => confirmed (true).
          orgConfirmed = !inviteSent;
        } catch (error) {
          // Check if this is a non-fatal error (HTTP 422 - pending invite)
          const isNonFatalError = error && typeof error === "object" && "status" in error && error.status === 422;

          if (isNonFatalError) {
            // A pending invite already exists (HTTP 422) — a sent invite awaiting acceptance: pending.
            orgConfirmed = false;
            console.log(`Non-fatal error inviting user ${githubUsername} to org ${c.classes.github_org}: ${error}`);
            Sentry.addBreadcrumb({
              category: "autograder-create-repos-for-student",
              message: `Non-fatal error inviting user ${githubUsername} to org ${c.classes.github_org}`,
              level: "warning",
              data: { error: error.message || String(error) }
            });
          } else {
            // Fatal error: leave user_roles untouched so the student stays eligible for automatic
            // re-invite (autograder-sync-student-team filters on invitation_date IS NULL).
            console.error(`Fatal error inviting user ${githubUsername} to org ${c.classes.github_org}:`, error);
            Sentry.captureException(error, {
              tags: {
                operation: "reinvite_to_org_team",
                org: c.classes.github_org,
                github_username: githubUsername
              },
              extra: {
                class_id: c.class_id,
                team_slug: c.classes.slug! + "-students"
              }
            });
          }
        }
        // Persist only when we invited or confirmed membership. Stamp invitation_date in both cases
        // (an invite was sent, or the user is already a member) so the student isn't re-picked by the
        // invitation_date IS NULL backstop; a fatal failure leaves the row untouched for retry.
        if (orgConfirmed !== null) {
          await adminSupabase
            .from("user_roles")
            .update({ github_org_confirmed: orgConfirmed, invitation_date: new Date().toISOString() })
            .eq("class_id", c.class_id)
            .eq("user_id", userId);
        }
      })
  );

  const classes = allClasses.filter((c) => c.isInOrg);

  // Persist confirmed org membership when live GitHub verification succeeded while the DB flag
  // was still false/null so downstream permission syncs and DB-side resyncs see the live state.
  await Promise.all(
    classes
      .filter((c) => c.github_org_confirmed !== true)
      .map(async (c) => {
        const { error: confirmErr } = await adminSupabase
          .from("user_roles")
          .update({ github_org_confirmed: true })
          .eq("class_id", c.class_id)
          .eq("user_id", userId);
        if (confirmErr) {
          console.error(
            `Failed to persist github_org_confirmed for user ${userId} in class ${c.class_id}:`,
            confirmErr
          );
        }
      })
  );

  const existingIndividualRepos = classes.flatMap((c) => c!.profiles!.repositories);
  const existingGroupRepos = classes.flatMap((c) =>
    c!.profiles!.assignment_groups_members!.flatMap((g) => g.assignment_groups.repositories)
  );
  const existingRepos = [...existingIndividualRepos, ...existingGroupRepos];
  //Find all assignments that the student is enrolled in that have been released

  console.log(classes.map((c) => c.classes.github_org + ", Confirmed: " + c.github_org_confirmed));
  scope?.setTag(
    "github_org_confirmed",
    classes.map((c) => c.classes.github_org + ", Confirmed: " + c.github_org_confirmed).join(", ")
  );
  const { data: allAssignments, error: assignmentsError } = await adminSupabase
    .from("assignments")
    .select(
      "*, assignment_groups(*,assignment_groups_members(*,user_roles(users(github_username),profiles!private_profile_id(id, name, sortable_name)))),classes(slug,github_org,time_zone,user_roles(role,users(github_username),profiles!private_profile_id(id, name, sortable_name)))"
    )
    .in(
      "class_id",
      classes!.map((c) => c!.class_id)
    )
    .eq("classes.user_roles.user_id", userId)
    .eq("git_provider", "github")
    .not("template_repo", "is", "null")
    .not("template_repo", "eq", "")
    .limit(1000);
  if (assignmentsError) {
    console.error(assignmentsError);
    throw new UserVisibleError("Error fetching assignments");
  }
  const assignments = allAssignments.filter(
    (a) =>
      a.repo_mode !== "none" &&
      a.repo_mode !== "no_submission" &&
      a.template_repo?.includes("/") &&
      ((a.release_date && new TZDate(a.release_date, a.classes.time_zone!) < TZDate.tz(a.classes.time_zone!)) ||
        a.classes.user_roles.some((r) => r.role === "instructor" || r.role === "grader")) &&
      (assignmentId === undefined || a.id === assignmentId)
  );

  console.log(`Assignments: ${JSON.stringify(assignments, null, 2)}`);
  const errorMessages: string[] = [];
  //For each group repo, sync the permissions
  const createdAsGroupRepos = await Promise.all(
    classes.flatMap((c) =>
      c!.profiles!.assignment_groups_members!.flatMap(async (groupMembership) => {
        const group = groupMembership.assignment_groups;
        const assignment = groupMembership.assignments;
        if (!assignment.template_repo?.includes("/")) {
          return;
        }
        // This assignment comes from the membership embed, not the filtered assignments query.
        if (assignment.git_provider !== "github") {
          return;
        }
        // Skip if assignment_id is specified and this assignment doesn't match
        if (assignmentId !== undefined && assignment.id !== assignmentId) {
          return;
        }
        const repoName = `${c.classes!.slug}-${assignment.slug}-group-${sanitizeRepoNameComponent(group.name)}`;
        // PER-JOB SCOPE. This closure runs concurrently over every group repo (Promise.all above)
        // and the whole function shares ONE request scope across four such fan-outs. Everything
        // below writes repo-specific data to whatever scope it is handed — the captures in this
        // closure, and since the step-timing work a `step_timings_*` context and tag set written by
        // createRepo / syncRepoPermissions on completion — so on a shared object those writes
        // overwrite each other and a capture here can report a SIBLING repository's timings. The
        // per-repository failures here ARE captured, so the clone is threaded into those captures
        // too; cloning without that would move the problem rather than fix it. Same invariant the
        // async worker holds per envelope (github-async-worker/index.ts:613), and Scope.clone()
        // copies tags/contexts by value so inherited request context survives.
        const jobScope = scope?.clone() ?? scope;
        jobScope?.setTag("repository", `${c.classes!.github_org}/${repoName}`);

        console.log(
          `repoName: ${repoName}, template_repo: '${assignment.template_repo}', groupMembership: ${JSON.stringify(groupMembership, null, 2)}, existingRepos: ${JSON.stringify(groupMembership.assignment_groups.repositories, null, 2)}`
        );
        // Row id of the `repositories` row this iteration is provisioning, used by the
        // readiness update below. Resolved from the pre-existing row when there is one,
        // or from the insert when we create it — never reconstructed from `group.name`,
        // which changes when a group is renamed while `repositories.repository` keeps
        // the name it was created with.
        let repoRowId: number | undefined = groupMembership.assignment_groups.repositories[0]?.id;
        // Make sure that the repo exists
        if (groupMembership.assignment_groups.repositories.length === 0) {
          console.log("Creating repo");

          console.log("Repo created");
          //Add the repo to the database
          const adminSupabase = createClient<Database>(
            Deno.env.get("SUPABASE_URL")!,
            Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
            { auth: REQUEST_SCOPED_AUTH_OPTIONS }
          );
          // Atomically insert the repository row ONLY while this student is still a member of the
          // group (serialized with leave_github_assignment_group on assignment_groups) so a last-member
          // leave before row insertion cannot be raced by a stale creation request.
          const { error, data: insertedRows } = await adminSupabase.rpc("insert_github_group_repository_if_member", {
            p_class_id: assignment.class_id!,
            p_assignment_id: assignment.id,
            p_assignment_group_id: group.id,
            p_profile_id: c!.profiles!.id,
            p_repository: `${c.classes!.github_org}/${repoName}`,
            ...(assignment.latest_template_sha ? { p_synced_handout_sha: assignment.latest_template_sha } : {})
          });
          if (error) {
            console.error(error);
            throw new UserVisibleError(`Error creating repo: ${error.message}`);
          }
          const dbRepo = insertedRows?.[0];
          if (!dbRepo || dbRepo.inserted === false) {
            console.log(
              `Skipping synchronous repo creation for group ${group.id}: ${
                !dbRepo
                  ? "group has no remaining members"
                  : "repository row was already inserted by a concurrent creator"
              }`
            );
            return assignment;
          }
          repoRowId = dbRepo.id;
          const createdRepoRef: { id?: number; created?: boolean } = {};
          const compensateOrphanedGroupRepo = async () => {
            if (createdRepoRef.created !== true || typeof createdRepoRef.id !== "number") return;
            const { error: compensateErr } = await adminSupabase.rpc("enqueue_github_archive_repo", {
              p_class_id: assignment.class_id!,
              p_org: c.classes!.github_org!,
              p_repo: repoName,
              p_debug_id: `compensate-student-create-${dbRepo!.id}`,
              p_git_provider: "github",
              p_queue_name: "async_calls",
              p_original_enqueued_at: dbRepo!.created_at,
              p_expected_repo_id: createdRepoRef.id
            });
            if (compensateErr) {
              throw new Error(
                `Repository ${c.classes!.github_org!}/${repoName} lost its DB owner after creation; failed to enqueue compensating archive: ${compensateErr.message}`
              );
            }
          };
          let createLease: CreateRepoLeaseHandle | null = null;
          try {
            const sourceRepos = await fetchSourceAssignmentRepos(adminSupabase, assignment);
            const strategy = resolveRepoCreationStrategy(
              {
                id: assignment.id,
                repo_mode: assignment.repo_mode ?? "template_only_staff",
                template_repo: assignment.template_repo,
                source_assignment_id: assignment.source_assignment_id
              } as AssignmentForRepoCreation,
              {
                assignment_group_id: group.id,
                group_name: group.name,
                display_name: group.name
              },
              sourceRepos
            );
            if (strategy.kind !== "create") {
              throw new UserVisibleError(
                `Cannot create group repo: ${strategy.kind === "skip" && strategy.reason === "missing_source" ? strategy.error : strategy.kind}`
              );
            }
            // E2E fixtures must never hit real GitHub. Skip createRepo + syncRepoPermissions and mark
            // the row ready with a fake SHA so the fixture repo doesn't sit stuck (no webhook will
            // arrive to flip is_github_ready). Stub-record tests still fall through.
            if (
              shouldSkipRealGithubForE2eFixture({
                org: c.classes!.github_org,
                courseSlug: c.classes!.slug,
                repoName
              })
            ) {
              await adminSupabase
                .from("repositories")
                .update({ synced_repo_sha: `e2e-skip-${repoName}`, is_github_ready: true })
                .eq("id", dbRepo!.id);
              return assignment;
            }
            // jobScope (not the shared request scope) so this repo's step timings and github_*
            // tags land on an object only this job writes to.
            createLease = await acquireCreateRepoLease(
              adminSupabase,
              c.classes!.github_org!,
              repoName,
              dbRepo!.created_at
            );
            const isGroupRepoStillOwned = async (): Promise<boolean> => {
              const { data: liveRow, error: liveErr } = await adminSupabase
                .from("repositories")
                .select("id, archive_generation")
                .eq("id", dbRepo!.id)
                .maybeSingle();
              if (liveErr) throw liveErr;
              return Boolean(liveRow && liveRow.archive_generation === 0);
            };
            if (!(await isGroupRepoStillOwned())) {
              return assignment;
            }
            const headSha = await getGitProvider().createRepo(
              c.classes!.github_org!,
              repoName,
              strategy.sourceRepo,
              {
                creation_method: strategy.creationMethod,
                branch_protection: branchProtectionFromAssignment(assignment),
                create_enqueued_at: dbRepo!.created_at,
                created_repo_ref: createdRepoRef,
                ensure_create_lease: () => createLease!.ensureLease(true),
                promote_create_lease: () => createLease!.promoteToActive(),
                create_lease_id: createLease.leaseId,
                create_lease_signal: createLease.signal
              },
              jobScope
            );
            await createLease.ensureLease(true);
            if (!(await isGroupRepoStillOwned())) {
              await compensateOrphanedGroupRepo();
              return assignment;
            }
            const baselineSha =
              headSha || (await getDefaultBranchHeadSha(`${c.classes!.github_org!}/${repoName}`, jobScope));
            if (createdRepoRef.created === true && baselineSha) {
              await persistProvisionedRepoBaselines(
                adminSupabase,
                {
                  repoId: dbRepo!.id,
                  expectedArchiveGeneration: 0,
                  syncedRepoSha: baselineSha,
                  syncedHandoutSha: assignment.latest_template_sha
                },
                jobScope
              );
            }
            // Serialize creation-time member read + collaborator sync with any concurrent
            // `permission_sync` worker so out-of-order snapshots can never overwrite each other.
            const creationPermLease = await acquireCreateRepoLease(
              adminSupabase,
              c.classes!.github_org!,
              repoName,
              undefined,
              { leaseKind: "permission_sync" }
            );
            try {
              const liveGroupUsernames = await resolveLiveGroupUsernames(adminSupabase, group.id);
              await createLease.ensureLease(true);
              await creationPermLease.ensureLease(true);
              if (!(await isGroupRepoStillOwned())) {
                await compensateOrphanedGroupRepo();
                return assignment;
              }
              await getGitProvider().syncRepoPermissions(
                c.classes!.github_org!,
                repoName,
                c.classes!.slug!,
                liveGroupUsernames,
                jobScope,
                { signal: AbortSignal.any([createLease.signal, creationPermLease.signal]) }
              );
            } finally {
              await creationPermLease.release().catch((releaseErr) => {
                console.warn(
                  `Failed to release creation-time permission sync lease for ${c.classes!.github_org!}/${repoName}:`,
                  releaseErr
                );
              });
            }
            // ONE checked write for both fields. They were two writes, and the first was
            // unchecked: if it failed transiently the row still became ready, so the reconciler —
            // which only requeues unready rows — would never revisit it, leaving synced_repo_sha
            // null and later handout syncs with no repo-side merge base. Readiness must not be
            // able to outlive the sha it is supposed to accompany.
            //
            // Which is why `headSha || null` is gone. It wrote the null and marked the row ready
            // in the same statement, so the very row the sentence above rules out was reachable
            // whenever createRepo returned nothing, and the reconciler skips ready rows, so the
            // baseline was never filled in later. The repo exists on GitHub by this point, so
            // read its head; if even that comes back empty, leave the row unready and let the
            // reconciler have another go.
            if (!baselineSha) {
              throw new UserVisibleError(
                `Group repository ${repoName} was created but GitHub reported no head commit for it. ` +
                  `Please retry: syncing the handout into it needs that commit as its baseline.`
              );
            }
            await createLease.ensureLease(true);
            const { data: readyOk, error: readyError } = await adminSupabase.rpc("mark_github_repository_ready", {
              p_repo_id: dbRepo!.id,
              ...(createdRepoRef.created === true ? { p_synced_repo_sha: baselineSha } : {}),
              ...(createdRepoRef.created === true && assignment.latest_template_sha
                ? { p_synced_handout_sha: assignment.latest_template_sha }
                : {}),
              p_expected_archive_generation: 0
            });
            if (readyError) {
              // Propagate, as the individual-repo branch does. Logging alone let this
              // callback return and the whole function report is_ok, while the row stayed
              // is_github_ready=false — so the push-direct guard acknowledged and
              // discarded every group push until the reconciler repaired it, with no
              // replay of what was lost.
              console.error(readyError);
              Sentry.captureException(readyError, jobScope);
              throw new UserVisibleError(
                `Group repository ${repoName} was created but could not be marked ready ` +
                  `(${readyError.message}). Please retry: pushes to it would not be recorded until this is fixed.`
              );
            }
            if (readyOk !== true) {
              await compensateOrphanedGroupRepo();
              return assignment;
            }
          } catch (e) {
            if (e instanceof SupersededCreateRepoError) {
              return assignment;
            }
            if (createdRepoRef.created === true && typeof createdRepoRef.id === "number") {
              const { data: liveRow, error: liveErr } = await adminSupabase
                .from("repositories")
                .select("id, archive_generation")
                .eq("id", dbRepo!.id)
                .maybeSingle();
              if (!liveErr && (!liveRow || liveRow.archive_generation !== 0)) {
                await compensateOrphanedGroupRepo();
                return assignment;
              }
            }
            console.log(`Error creating repo: ${repoName}`);
            console.error(e);
            // Keep the row (is_github_ready stays false) instead of deleting it: deleting only the DB
            // row orphans a possibly-blank GitHub repo, which the next attempt would then adopt.
            // ONLY a terminal (non-retryable) failure records creation_error — that parks the row and
            // surfaces it to the instructor, because the reconciler deliberately skips rows with a
            // creation_error. A transient failure leaves creation_error NULL so the 15-minute
            // reconciler + self-healing createRepo can auto-repair it.
            if (e instanceof NonRetryableRepoError) {
              await adminSupabase
                .from("repositories")
                .update({ creation_error: e.message })
                .eq("id", dbRepo!.id)
                .eq("archive_generation", 0);
            }
            errorMessages.push(
              `Error creating repo: ${repoName}, please ask your instructor to check that this is configured correctly.`
            );
          } finally {
            if (createLease) {
              await createLease.release().catch((releaseErr) => {
                console.warn("Failed to release repository create lease:", releaseErr);
              });
            }
          }
          return assignment;
        }

        // Derive the lease and GitHub target from the stored `repositories.repository` column
        // rather than reconstructing from `group.name`, because renaming a group does not rename
        // its repository. Preserve legacy bare repository names (stored without `org/`) paired
        // with `classes.github_org` so group renames still target the stored repository.
        const storedExistingRepo = groupMembership.assignment_groups.repositories[0]?.repository?.trim();
        const storedSlashIdx = storedExistingRepo?.indexOf("/") ?? -1;
        const syncTargetOrg =
          storedExistingRepo && storedSlashIdx > 0
            ? storedExistingRepo.slice(0, storedSlashIdx).trim()
            : c.classes!.github_org!;
        const syncTargetRepoName =
          storedExistingRepo && storedSlashIdx > 0
            ? storedExistingRepo.slice(storedSlashIdx + 1).trim()
            : storedExistingRepo && storedSlashIdx < 0
              ? storedExistingRepo
              : repoName;
        let permLease: Awaited<ReturnType<typeof acquireCreateRepoLease>> | null = null;
        try {
          permLease = await acquireCreateRepoLease(adminSupabase, syncTargetOrg, syncTargetRepoName, undefined, {
            leaseKind: "permission_sync"
          });
          // Do NOT sync permissions or promote readiness on a retained group repo that was
          // archived (`is_github_ready = false` with `archive_generation > 0` or missing
          // `synced_repo_sha`): otherwise a rejoin arriving before archival finishes could grant
          // access to the old GitHub repository and promote it as ready, retiring the archive.
          let expectedExistingGeneration: number | null = null;
          let liveGroupUsernames: string[] | null = null;
          if (repoRowId !== undefined) {
            const { data: liveExistingRepo, error: liveExistingErr } = await adminSupabase
              .from("repositories")
              .select("id, is_github_ready, archive_generation, synced_repo_sha, assignment_group_id")
              .eq("id", repoRowId)
              .maybeSingle();
            if (liveExistingErr) throw liveExistingErr;
            if (!liveExistingRepo) {
              return assignment;
            }
            if (!liveExistingRepo.is_github_ready && liveExistingRepo.synced_repo_sha === null) {
              if (liveExistingRepo.archive_generation > 0) {
                const { error: reprovErr } = await adminSupabase.rpc("ensure_group_repo_creation_if_archived", {
                  p_repository_id: liveExistingRepo.id
                });
                if (reprovErr) {
                  console.error(reprovErr);
                  Sentry.captureException(reprovErr, jobScope);
                }
              }
              jobScope?.setTag("repo_sync_deferred_pending_creation", String(repoRowId));
              return assignment;
            }
            expectedExistingGeneration = liveExistingRepo.archive_generation;
            if (liveExistingRepo.assignment_group_id) {
              liveGroupUsernames = await resolveLiveGroupUsernames(adminSupabase, liveExistingRepo.assignment_group_id);
              // Revalidate readiness and archive_generation AFTER reading live group membership
              // so a concurrent last-member leave + rejoin cannot grant the new members access
              // to the previous repository before archival finishes.
              const { data: recheckedExistingRepo, error: recheckExistingErr } = await adminSupabase
                .from("repositories")
                .select("id, is_github_ready, archive_generation, synced_repo_sha")
                .eq("id", liveExistingRepo.id)
                .maybeSingle();
              if (recheckExistingErr) throw recheckExistingErr;
              if (
                !recheckedExistingRepo ||
                recheckedExistingRepo.archive_generation !== expectedExistingGeneration ||
                (!recheckedExistingRepo.is_github_ready && recheckedExistingRepo.synced_repo_sha === null)
              ) {
                if (
                  recheckedExistingRepo &&
                  !recheckedExistingRepo.is_github_ready &&
                  recheckedExistingRepo.archive_generation > 0 &&
                  recheckedExistingRepo.synced_repo_sha === null
                ) {
                  const { error: reprovErr } = await adminSupabase.rpc("ensure_group_repo_creation_if_archived", {
                    p_repository_id: recheckedExistingRepo.id
                  });
                  if (reprovErr) {
                    console.error(reprovErr);
                    Sentry.captureException(reprovErr, jobScope);
                  }
                }
                jobScope?.setTag("repo_sync_deferred_pending_creation", String(repoRowId));
                return assignment;
              }
            }
          }
          await permLease.ensureLease(true);
          await getGitProvider().syncRepoPermissions(
            syncTargetOrg,
            syncTargetRepoName,
            c.classes!.slug!,
            liveGroupUsernames ??
              group.assignment_groups_members
                .filter((m) => m.user_roles) // Needed to not barf when a student is removed from the class
                .filter((m) => m.user_roles.users.github_username)
                .map((m) => m.user_roles.users.github_username!),
            jobScope,
            { signal: permLease.signal }
          );
          // Only NOW is the repo genuinely usable: it exists and its members can
          // reach it. Consumers that gate on is_github_ready (including the
          // push-direct submission path for no-autograder assignments) depend on
          // that meaning.
          //
          // Keyed on the row id and with `.select()` so a zero-row match is reported:
          // a bare `.update()` returns error=null when nothing matched, which would
          // leave the repo permanently unusable with no signal.
          if (repoRowId === undefined) {
            const err = new Error(
              `Could not resolve the repositories row for ${c.classes!.github_org!}/${repoName} (assignment ${assignment.id}); is_github_ready not set`
            );
            console.error(err);
            Sentry.captureException(err, jobScope);
          } else {
            // Only promote a row whose repo is known to be FULLY created. This branch runs for
            // an EXISTING is_github_ready=false row, and permission sync can succeed against a
            // repository a previous attempt created but never finished — one whose contents or
            // synced_repo_sha were never recorded. Marking that ready is worse than leaving it
            // alone: is_github_ready=false is exactly what makes the reconciler requeue it, so
            // promoting suppresses the only thing that would finish the job, while opening the
            // repo to push-direct ingestion in its incomplete state. synced_repo_sha is written
            // immediately after createRepo, so its presence is the signal that creation
            // completed.
            //
            // Scoped by synced_repo_sha and archive_generation in the UPDATE itself rather than
            // checked first, so a concurrent creation or archival cannot slip through the gap.
            let promoteQuery = adminSupabase
              .from("repositories")
              .update({ is_github_ready: true })
              .eq("id", repoRowId)
              .not("synced_repo_sha", "is", null);
            if (expectedExistingGeneration !== null) {
              promoteQuery = promoteQuery.eq("archive_generation", expectedExistingGeneration);
            }
            const { data: readyRows, error: readyError } = await promoteQuery.select("id");
            if (!readyError && (readyRows ?? []).length === 0) {
              // Distinguishable from a failure: the row exists, it just is not finished. Leave
              // it unready so the creation worker picks it up, and do NOT report an error to
              // the student — nothing is wrong yet.
              const { data: pendingRow } = await adminSupabase
                .from("repositories")
                .select("id, synced_repo_sha")
                .eq("id", repoRowId)
                .maybeSingle();
              if (pendingRow && pendingRow.synced_repo_sha === null) {
                jobScope?.setTag("repo_not_promoted_incomplete_creation", String(repoRowId));
                console.log(
                  `Not marking ${repoName} ready: creation has not completed (synced_repo_sha is null). ` +
                    `Leaving it for the creation worker.`
                );
                return assignment;
              }
            }
            if (readyError || (readyRows ?? []).length === 0) {
              const failure =
                readyError ?? new Error(`No repositories row matched id=${repoRowId} when marking it ready`);
              console.error(failure);
              Sentry.captureException(failure, jobScope);
              // Propagate, as the newly-created branch does. This branch is reached after
              // permissions have just been repaired on an EXISTING is_github_ready=false
              // row, so logging alone reported success while the row stayed unready — and
              // the push-direct guard then acknowledged and discarded every push to it
              // until a reconciler run, with no replay of what was lost. Throwing lands in
              // the catch below, which keeps the row unready for the reconciler and tells
              // the student to retry.
              throw new Error(
                `${repoName} could not be marked ready (${failure.message}); pushes to it would not be recorded`
              );
            }
          }
        } catch (e) {
          console.log(`Error syncing repo permissions: ${repoName}`);
          console.error(e);
          // is_github_ready stays false so the 15-minute reconciler retries.
          errorMessages.push(
            `Error syncing repo permissions: ${repoName}, please ask your instructor to check that this is configured correctly.`
          );
        } finally {
          if (permLease) {
            await permLease.release().catch((releaseErr) => {
              console.warn(
                `Failed to release permission sync lease for ${syncTargetOrg}/${syncTargetRepoName}:`,
                releaseErr
              );
            });
          }
        }
      })
    )
  );

  // Instructor Test Assignment sends for_test_assignment (after server-side staff check) so we
  // allow an individual repo even for groups-only assignments. Otherwise instructors not in a
  // student group—common after the group-formation deadline—get no repo.
  const allowIndividualRepoDespiteGroupOnly = forTestAssignment && assignmentId !== undefined;

  const requests = assignments!
    .filter(
      (assignment) =>
        !existingRepos.find((repo) => repo.assignment_id === assignment.id) &&
        !createdAsGroupRepos.find((_assignment) => _assignment?.id === assignment.id) &&
        (allowIndividualRepoDespiteGroupOnly || assignment.group_config !== "groups")
    )
    .map(async (assignment) => {
      const userProfileID = classes.find((c) => c && c.class_id === assignment.class_id)?.profiles.id;
      if (!userProfileID) {
        throw new UserVisibleError(`User profile ID not found for class ${assignment.class_id}`);
      }
      if (!assignment.template_repo) {
        console.log(`No template repo for assignment ${assignment.id}`);
        return;
      }
      //Is it a group assignment?
      const courseSlug = assignment.classes!.slug;
      const repoName = `${courseSlug}-${assignment.slug}-${githubUsername}`;
      // PER-JOB SCOPE, for the reason spelled out on the group-repo fan-out above.
      const jobScope = scope?.clone() ?? scope;
      jobScope?.setTag("repository", `${assignment.classes!.github_org}/${repoName}`);
      if (existingRepos.find((repo) => repo.repository === `${assignment.classes!.github_org}/${repoName}`)) {
        console.log(`Repo ${repoName} already exists...`);
        return;
      }
      //Use service role key to insert the repo into the database
      const adminSupabase = createClient<Database>(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
        { auth: REQUEST_SCOPED_AUTH_OPTIONS }
      );
      const { error, data: dbRepo } = await adminSupabase
        .from("repositories")
        .insert({
          profile_id: userProfileID,
          class_id: assignment.class_id!,
          assignment_id: assignment.id,
          repository: `${assignment.classes!.github_org}/${repoName}`
        })
        .select("id, created_at")
        .single();
      if (error) {
        console.error(error);
        throw new UserVisibleError(`Error inserting repo: ${error}`);
      }

      const createdRepoRef: { id?: number; created?: boolean } = {};
      const compensateOrphanedIndividualRepo = async () => {
        if (createdRepoRef.created !== true || typeof createdRepoRef.id !== "number") return;
        const { error: compensateErr } = await adminSupabase.rpc("enqueue_github_archive_repo", {
          p_class_id: assignment.class_id!,
          p_org: assignment.classes!.github_org!,
          p_repo: repoName,
          p_debug_id: `compensate-student-create-${dbRepo!.id}`,
          p_git_provider: "github",
          p_queue_name: "async_calls",
          p_original_enqueued_at: dbRepo!.created_at,
          p_expected_repo_id: createdRepoRef.id
        });
        if (compensateErr) {
          throw new Error(
            `Repository ${assignment.classes!.github_org!}/${repoName} lost its DB owner after creation; failed to enqueue compensating archive: ${compensateErr.message}`
          );
        }
      };

      let createLease: CreateRepoLeaseHandle | null = null;
      try {
        const sourceRepos = await fetchSourceAssignmentRepos(adminSupabase, assignment);
        const strategy = resolveRepoCreationStrategy(
          {
            id: assignment.id,
            repo_mode: assignment.repo_mode ?? "template_only_staff",
            template_repo: assignment.template_repo,
            source_assignment_id: assignment.source_assignment_id
          } as AssignmentForRepoCreation,
          { profile_id: userProfileID, display_name: githubUsername! },
          sourceRepos
        );
        if (strategy.kind !== "create") {
          throw new UserVisibleError(
            `Cannot create individual repo: ${strategy.kind === "skip" && strategy.reason === "missing_source" ? strategy.error : strategy.kind}`
          );
        }
        // Demo provisioning can override the per-student template repo so each real-fleet
        // member starts from a canned submission rather than the blank handout. Already
        // gated above to (edge-secret OR service-role) + matching assignment_id.
        const sourceTemplateRepo =
          templateRepoOverride && assignmentId !== undefined && assignment.id === assignmentId
            ? templateRepoOverride
            : strategy.sourceRepo;
        // E2E fixtures must never hit real GitHub (see group-repo path above).
        if (shouldSkipRealGithubForE2eFixture({ org: assignment.classes!.github_org, courseSlug, repoName })) {
          await adminSupabase
            .from("repositories")
            .update({
              synced_repo_sha: `e2e-skip-${repoName}`,
              synced_handout_sha: assignment.latest_template_sha,
              is_github_ready: true
            })
            .eq("id", dbRepo!.id);
          return `e2e-skip-${repoName}`;
        }
        createLease = await acquireCreateRepoLease(
          adminSupabase,
          assignment.classes!.github_org!,
          repoName,
          dbRepo!.created_at
        );
        const isIndivRepoStillOwned = async (): Promise<boolean> => {
          const { data: liveRow, error: liveErr } = await adminSupabase
            .from("repositories")
            .select("id, archive_generation")
            .eq("id", dbRepo!.id)
            .maybeSingle();
          if (liveErr) throw liveErr;
          return Boolean(liveRow && liveRow.archive_generation === 0);
        };
        if (!(await isIndivRepoStillOwned())) {
          return;
        }
        const new_repo_sha = await getGitProvider().createRepo(
          assignment.classes!.github_org!,
          repoName,
          sourceTemplateRepo,
          {
            creation_method: strategy.creationMethod,
            branch_protection: branchProtectionFromAssignment(assignment),
            create_enqueued_at: dbRepo!.created_at,
            created_repo_ref: createdRepoRef,
            ensure_create_lease: () => createLease!.ensureLease(true),
            promote_create_lease: () => createLease!.promoteToActive(),
            create_lease_id: createLease.leaseId,
            create_lease_signal: createLease.signal
          },
          jobScope
        );
        await createLease.ensureLease(true);
        if (!(await isIndivRepoStillOwned())) {
          await compensateOrphanedIndividualRepo();
          return;
        }
        if (createdRepoRef.created === true && new_repo_sha) {
          await persistProvisionedRepoBaselines(
            adminSupabase,
            {
              repoId: dbRepo!.id,
              expectedArchiveGeneration: 0,
              syncedRepoSha: new_repo_sha,
              syncedHandoutSha: assignment.latest_template_sha
            },
            jobScope
          );
        }
        console.log(`courseSlug: ${courseSlug}`);
        const creationPermLease = await acquireCreateRepoLease(
          adminSupabase,
          assignment.classes!.github_org!,
          repoName,
          undefined,
          { leaseKind: "permission_sync" }
        );
        try {
          await createLease.ensureLease(true);
          await creationPermLease.ensureLease(true);
          if (!(await isIndivRepoStillOwned())) {
            await compensateOrphanedIndividualRepo();
            return;
          }
          await getGitProvider().syncRepoPermissions(
            assignment.classes!.github_org!,
            repoName,
            courseSlug!,
            [githubUsername],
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
        const { data: readyOk, error: readyError } = await adminSupabase.rpc("mark_github_repository_ready", {
          p_repo_id: dbRepo!.id,
          ...(createdRepoRef.created === true ? { p_synced_repo_sha: new_repo_sha } : {}),
          ...(createdRepoRef.created === true && assignment.latest_template_sha
            ? { p_synced_handout_sha: assignment.latest_template_sha }
            : {}),
          p_expected_archive_generation: 0
        });
        if (readyError) {
          // Do NOT report success: the repo exists on GitHub but the row still reads
          // is_github_ready=false, and the push-direct webhook guard skips unready
          // repos — so student pushes would be acknowledged and discarded until the
          // periodic reconciler repairs the row, with no replay of what was lost.
          console.error(readyError);
          Sentry.captureException(readyError, jobScope);
          throw new UserVisibleError(
            `Repository ${repoName} was created but could not be marked ready (${readyError.message}). ` +
              `Please retry: pushes to it would not be recorded until this is fixed.`
          );
        }
        if (readyOk !== true) {
          await compensateOrphanedIndividualRepo();
          return;
        }

        return new_repo_sha;
      } catch (e) {
        if (e instanceof SupersededCreateRepoError) {
          return;
        }
        if (createdRepoRef.created === true && typeof createdRepoRef.id === "number") {
          const { data: liveRow, error: liveErr } = await adminSupabase
            .from("repositories")
            .select("id, archive_generation")
            .eq("id", dbRepo!.id)
            .maybeSingle();
          if (!liveErr && (!liveRow || liveRow.archive_generation !== 0)) {
            await compensateOrphanedIndividualRepo();
            return;
          }
        }
        errorMessages.push(
          `Error creating repo: ${repoName}, please ask your instructor to check that this is configured correctly.`
        );
        console.error(e);
        // Keep the row rather than deleting it (see group-repo path above): deleting orphans a
        // possibly-blank GitHub repo and hides the pending state. Only a terminal (non-retryable)
        // failure records creation_error to park the row for an instructor; a transient failure
        // leaves creation_error NULL so the reconciler + self-healing createRepo can auto-repair it.
        if (e instanceof NonRetryableRepoError) {
          await adminSupabase
            .from("repositories")
            .update({ creation_error: e.message })
            .eq("id", dbRepo!.id)
            .eq("archive_generation", 0);
        }
      } finally {
        if (createLease) {
          await createLease.release().catch((releaseErr) => {
            console.warn("Failed to release repository create lease:", releaseErr);
          });
        }
      }
    });
  await Promise.all(requests);

  // Sync permissions for all existing repos if requested
  if (syncAllPermissions) {
    console.log("Syncing permissions for all existing repos...");

    // Sync permissions for existing individual repos
    const individualRepoSyncPromises = existingIndividualRepos
      .filter((repo) => repo.git_provider === "github")
      .filter((repo) => repo.repository && repo.repository.includes("/"))
      .filter((repo) => assignmentId === undefined || repo.assignment_id === assignmentId)
      .map(async (repo) => {
        // PER-JOB SCOPE, for the reason spelled out on the group-repo fan-out above.
        const jobScope = scope?.clone() ?? scope;
        jobScope?.setTag("repository", repo.repository);
        const [orgName, repoName] = repo.repository.split("/");
        let permLease: Awaited<ReturnType<typeof acquireCreateRepoLease>> | null = null;
        try {
          permLease = await acquireCreateRepoLease(adminSupabase, orgName, repoName, undefined, {
            leaseKind: "permission_sync"
          });
          // Re-check live readiness / archive_generation before syncing permissions so a group
          // repository deferred for pending archival + recreation never grants access to the old repo.
          const { data: liveRepo, error: liveRepoError } = await adminSupabase
            .from("repositories")
            .select("id, is_github_ready, archive_generation, synced_repo_sha")
            .eq("id", repo.id)
            .maybeSingle();
          if (liveRepoError) throw liveRepoError;
          if (!liveRepo || (!liveRepo.is_github_ready && liveRepo.synced_repo_sha === null)) {
            if (liveRepo && liveRepo.archive_generation > 0 && liveRepo.synced_repo_sha === null) {
              const { error: reprovErr } = await adminSupabase.rpc("ensure_group_repo_creation_if_archived", {
                p_repository_id: liveRepo.id
              });
              if (reprovErr) throw reprovErr;
            }
            return;
          }
          const classSlug = classes.find((c) => c.class_id === repo.class_id)?.classes?.slug;
          if (classSlug) {
            await permLease.ensureLease(true);
            await getGitProvider().syncRepoPermissions(orgName, repoName, classSlug, [githubUsername], jobScope, {
              signal: permLease.signal
            });
            console.log(`Synced permissions for individual repo: ${repo.repository}`);
          }
        } catch (e) {
          console.log(`Error syncing permissions for individual repo: ${repo.repository}`);
          console.error(e);
          errorMessages.push(
            `Error syncing permissions for repo: ${repo.repository}, please ask your instructor to check that this is configured correctly.`
          );
        } finally {
          if (permLease) {
            await permLease.release().catch((releaseErr) => {
              console.warn(`Failed to release permission sync lease for ${orgName}/${repoName}:`, releaseErr);
            });
          }
        }
      });

    // Sync permissions for existing group repos
    const groupRepoSyncPromises = existingGroupRepos
      .filter((repo) => repo.git_provider === "github")
      .filter((repo) => repo.repository && repo.repository.includes("/"))
      .filter((repo) => assignmentId === undefined || repo.assignment_id === assignmentId)
      .map(async (repo) => {
        // PER-JOB SCOPE, for the reason spelled out on the group-repo fan-out above.
        const jobScope = scope?.clone() ?? scope;
        jobScope?.setTag("repository", repo.repository);
        const [orgName, repoName] = repo.repository.split("/");
        let permLease: Awaited<ReturnType<typeof acquireCreateRepoLease>> | null = null;
        try {
          permLease = await acquireCreateRepoLease(adminSupabase, orgName, repoName, undefined, {
            leaseKind: "permission_sync"
          });
          // Re-check live readiness / archive_generation before syncing permissions so a group
          // repository deferred for pending archival + recreation never grants access to the old repo.
          const { data: liveRepo, error: liveRepoError } = await adminSupabase
            .from("repositories")
            .select("id, is_github_ready, archive_generation, synced_repo_sha, assignment_group_id")
            .eq("id", repo.id)
            .maybeSingle();
          if (liveRepoError) throw liveRepoError;
          if (!liveRepo || (!liveRepo.is_github_ready && liveRepo.synced_repo_sha === null)) {
            if (liveRepo && liveRepo.archive_generation > 0 && liveRepo.synced_repo_sha === null) {
              const { error: reprovErr } = await adminSupabase.rpc("ensure_group_repo_creation_if_archived", {
                p_repository_id: liveRepo.id
              });
              if (reprovErr) throw reprovErr;
            }
            return;
          }
          const classSlug = classes.find((c) => c.class_id === repo.class_id)?.classes?.slug;

          if (classSlug && liveRepo.assignment_group_id) {
            const groupMemberUsernames = await resolveLiveGroupUsernames(adminSupabase, liveRepo.assignment_group_id);
            // Revalidate readiness and archive_generation AFTER reading live group membership so
            // a concurrent last-member leave + rejoin cannot grant the new group access to the
            // previous repository before archival completes.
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

            await permLease.ensureLease(true);
            await getGitProvider().syncRepoPermissions(orgName, repoName, classSlug, groupMemberUsernames, jobScope, {
              signal: permLease.signal
            });
            console.log(`Synced permissions for group repo: ${repo.repository}`);
          }
        } catch (e) {
          console.log(`Error syncing permissions for group repo: ${repo.repository}`);
          console.error(e);
          errorMessages.push(
            `Error syncing permissions for repo: ${repo.repository}, please ask your instructor to check that this is configured correctly.`
          );
        } finally {
          if (permLease) {
            await permLease.release().catch((releaseErr) => {
              console.warn(`Failed to release permission sync lease for ${orgName}/${repoName}:`, releaseErr);
            });
          }
        }
      });

    await Promise.all([...individualRepoSyncPromises, ...groupRepoSyncPromises]);
  }

  return {
    is_ok: true,
    message: `Repositories created for ${assignments!.length} assignments${assignmentId ? ` (filtered to assignment ${assignmentId})` : ""}.${syncAllPermissions ? ` Synced permissions for all existing repos${assignmentId ? ` for assignment ${assignmentId}` : ""}.` : ""} ${errorMessages.length > 0 ? `\n\n${errorMessages.join("\n")}` : ""}`
  };
}

Deno.serve(async (req) => {
  return await wrapRequestHandler(req, handleRequest);
});
