/**
 * #1282: an assignment that creates repositories but has nothing to create them from (no handout, or no source
 * assignment). Covers migration 20261223210000: the trigger that refuses getting into that state, the queueing
 * functions that skip repository work while it lasts, the catch-up once the handout is set, and the two RPCs the
 * assignment form calls.
 *
 * Database coverage only, apart from the group edge functions. What was queued is read from api_gateway_calls
 * (one row per queued job) and repositories, both scoped to a class made for the test, so nothing here depends on
 * the github-async-worker cron.
 */
import { randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Assignment, Course } from "@/utils/supabase/DatabaseTypes";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { addDays } from "date-fns";
import { expect, test } from "../global-setup";
import {
  createAuthenticatedClient,
  createClass,
  createUserInClass,
  getAuthTokenForUser,
  insertAssignment,
  supabase,
  TEST_HANDOUT_REPO,
  type TestingUser
} from "./TestingUtils";

type Mode = Database["public"]["Enums"]["assignment_repo_mode"];
type AssignmentUpdate = Database["public"]["Tables"]["assignments"]["Update"];
type RepositoryInsert = Database["public"]["Tables"]["repositories"]["Insert"];

const SAFE = `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
let counter = 0;
const unique = (prefix: string) => `${prefix}-${SAFE}-${(counter++).toString(36)}`;
const past = () => addDays(new Date(), -1).toISOString();
const future = () => addDays(new Date(), 7).toISOString();
const NO_PROTECTION = {
  protect_block_force_push: false,
  protect_require_pull_request: false,
  protect_required_reviewers: 0
};

async function ok<T>(query: PromiseLike<{ data: T; error: { message: string } | null }>) {
  const { data, error } = await query;
  expect(error).toBeNull();
  return data as NonNullable<T>;
}

/**
 * An assignment, optionally without its handout. An insert may be released without one (the creation window), which
 * is how these tests reach the state the trigger otherwise refuses.
 */
async function makeAssignment(
  course: Course,
  opts: {
    handout?: string | null;
    released?: boolean;
    mode?: Mode;
    source?: number;
    groups?: "groups" | "individual" | "both";
  } = {}
): Promise<Assignment> {
  const {
    handout = TEST_HANDOUT_REPO,
    released = true,
    mode = "template_only_staff",
    source,
    groups = "groups"
  } = opts;
  const settings = await ok(
    supabase
      .from("assignment_self_review_settings")
      .insert({ class_id: course.id, enabled: false })
      .select("id")
      .single()
  );
  const noRepos = mode === "none" || mode === "no_submission";
  return (await ok(
    supabase
      .from("assignments")
      .insert({
        class_id: course.id,
        title: unique("Repo source"),
        slug: unique("rs"),
        due_date: addDays(new Date(), 30).toISOString(),
        release_date: released ? past() : future(),
        group_config: groups,
        min_group_size: 1,
        max_group_size: 4,
        self_review_setting_id: settings.id,
        has_autograder: false,
        repo_mode: mode,
        source_assignment_id: source ?? null,
        template_repo: noRepos ? null : handout,
        skip_repo_setup: true,
        ...(noRepos ? NO_PROTECTION : {})
      })
      .select("*")
      .single()
  )) as Assignment;
}

const update = (id: number, values: AssignmentUpdate, client: SupabaseClient<Database> = supabase) =>
  client.from("assignments").update(values).eq("id", id).select("*").single();

async function addGroup(assignment: Assignment, name = unique("g").replaceAll("_", "-").slice(0, 36)) {
  return await ok(
    supabase
      .from("assignment_groups")
      .insert({ assignment_id: assignment.id, class_id: assignment.class_id, name })
      .select("id, name")
      .single()
  );
}

async function addMember(assignment: Assignment, groupId: number, student: TestingUser) {
  await ok(
    supabase.from("assignment_groups_members").insert({
      assignment_group_id: groupId,
      assignment_id: assignment.id,
      class_id: assignment.class_id,
      profile_id: student.private_profile_id,
      added_by: student.private_profile_id
    })
  );
}

async function makeStudent(course: Course): Promise<TestingUser> {
  const student = await createUserInClass({ role: "student", class_id: course.id });
  await ok(
    supabase
      .from("users")
      .update({ github_username: unique("gh").toLowerCase() })
      .eq("user_id", student.user_id)
  );
  return student;
}

const addRepository = (assignment: Assignment, values: Partial<RepositoryInsert>) =>
  ok(
    supabase
      .from("repositories")
      .insert({
        class_id: assignment.class_id,
        assignment_id: assignment.id,
        repository: `pawtograder-playground/${unique("repo")}`,
        ...values
      })
      .select("*")
      .single()
  );

const repositoriesOf = (assignment: Assignment) =>
  ok(supabase.from("repositories").select("*").eq("assignment_id", assignment.id).order("id"));

async function jobsQueued(course: Course, method: "create_repo" | "sync_repo_permissions") {
  const rows = await ok(supabase.from("api_gateway_calls").select("id").eq("class_id", course.id).eq("method", method));
  return rows.length;
}

test.describe("assignments without a repository source (#1282)", () => {
  let course: Course;
  let instructor: TestingUser;
  let instructorClient: SupabaseClient<Database>;

  test.beforeEach(async () => {
    course = await createClass({ name: unique("Repo source") });
    instructor = await createUserInClass({ role: "instructor", class_id: course.id });
    instructorClient = await createAuthenticatedClient(instructor);
  });

  test.describe("the trigger", () => {
    test("refuses an update that newly leaves a released assignment without a handout", async () => {
      const unreleased = await makeAssignment(course, { handout: null, released: false });
      const released = await makeAssignment(course);
      const groupsOnly = await makeAssignment(course, { mode: "none" });

      // As the instructor, so the trigger is shown to work under the page's own permissions.
      const release = await update(unreleased.id, { release_date: past() }, instructorClient);
      expect(release.error?.code).toBe("23514");
      expect(release.error?.message).toContain("has no handout repository, so it can't be released");
      expect(release.error?.message).toContain("move the release date to the future, save, and release");

      for (const blank of [null, "", "   "]) {
        const cleared = await update(released.id, { template_repo: blank }, instructorClient);
        expect(cleared.error?.code, `template_repo ${JSON.stringify(blank)}`).toBe("23514");
      }

      const switched = await update(groupsOnly.id, { repo_mode: "template_only_staff" }, instructorClient);
      expect(switched.error?.code).toBe("23514");
      expect(switched.error?.message).toContain("has no handout repository");

      // Nothing was written.
      expect((await ok(supabase.from("assignments").select("*").eq("id", released.id).single())).template_repo).toBe(
        TEST_HANDOUT_REPO
      );
    });

    test("allows it before release, with or without groups", async () => {
      const assignment = await makeAssignment(course, { released: false });
      await ok(update(assignment.id, { template_repo: null }, instructorClient));
      await addGroup(assignment);
      await ok(update(assignment.id, { template_repo: TEST_HANDOUT_REPO }, instructorClient));
      await ok(update(assignment.id, { template_repo: null }, instructorClient));
      // Releasing it is what gets refused.
      expect((await update(assignment.id, { release_date: past() }, instructorClient)).error?.code).toBe("23514");
    });

    test("allows the same updates when they carry a source, and any assignment without repositories", async () => {
      const groupsOnly = await makeAssignment(course, { mode: "none" });
      await addGroup(groupsOnly);
      await ok(
        update(groupsOnly.id, { repo_mode: "template_only_staff", template_repo: TEST_HANDOUT_REPO }, instructorClient)
      );
      // A fork needs its source assignment, not a handout.
      const source = await makeAssignment(course);
      await ok(
        update(
          groupsOnly.id,
          { repo_mode: "fork_from_prior_assignment", source_assignment_id: source.id, template_repo: null },
          instructorClient
        )
      );
      const noSubmission = await makeAssignment(course, { mode: "no_submission", released: false });
      await ok(update(noSubmission.id, { release_date: past() }, instructorClient));
    });

    test("leaves the creation window open, and an assignment already in the state editable", async () => {
      // The insert itself: released, no handout yet.
      const broken = await makeAssignment(course, { handout: null });
      await addGroup(broken);
      await ok(update(broken.id, { title: "Renamed" }, instructorClient));
      await ok(update(broken.id, { due_date: addDays(new Date(), 60).toISOString() }, instructorClient));
      await ok(update(broken.id, { release_date: addDays(new Date(), -3).toISOString() }, instructorClient));
      await ok(update(broken.id, { repo_mode: "template_with_student_forks" }, instructorClient));
      await ok(update(broken.id, { template_repo: TEST_HANDOUT_REPO }, instructorClient));
      // Repaired, so breaking it again is refused.
      expect((await update(broken.id, { template_repo: null }, instructorClient)).error?.code).toBe("23514");

      const alsoBroken = await makeAssignment(course, { handout: null });
      await ok(update(alsoBroken.id, { repo_mode: "none", ...NO_PROTECTION }, instructorClient));

      // The way out the message gives: unrelease, add the handout, release. Without the handout it stays unreleased.
      const unreleased = await makeAssignment(course, { handout: null });
      await ok(update(unreleased.id, { release_date: future() }, instructorClient));
      expect((await update(unreleased.id, { release_date: past() }, instructorClient)).error?.code).toBe("23514");
      await ok(update(unreleased.id, { template_repo: TEST_HANDOUT_REPO }));
      await ok(update(unreleased.id, { release_date: past() }, instructorClient));
    });
  });

  test.describe("queueing", () => {
    test("publishing groups creates the groups and queues nothing", async () => {
      const assignment = await makeAssignment(course, { handout: null });
      const [a, b] = [await makeStudent(course), await makeStudent(course)];
      const result = (await ok(
        instructorClient.rpc("publish_assignment_group_changes", {
          p_class_id: course.id,
          p_assignment_id: assignment.id,
          p_groups_to_create: [
            { name: "team-one", member_ids: [a.private_profile_id] },
            { name: "team-two", member_ids: [b.private_profile_id] }
          ]
        })
      )) as Record<string, unknown>;
      expect(result).toMatchObject({
        groups_created: 2,
        members_added: 2,
        syncs_enqueued: 0,
        repos_skipped: 2,
        errors: []
      });
      const members = await ok(
        supabase.from("assignment_groups_members").select("profile_id").eq("assignment_id", assignment.id)
      );
      expect(members).toHaveLength(2);
      expect(await repositoriesOf(assignment)).toHaveLength(0);
      expect(await jobsQueued(course, "create_repo")).toBe(0);
    });

    test("publishing in fork mode creates a group that has no repository to fork", async () => {
      const source = await makeAssignment(course);
      const sourceGroup = await addGroup(source, "returning");
      const sourceRepo = await addRepository(source, { assignment_group_id: sourceGroup.id, is_github_ready: true });
      const target = await makeAssignment(course, {
        mode: "fork_from_prior_assignment",
        source: source.id,
        handout: null
      });
      const [a, b] = [await makeStudent(course), await makeStudent(course)];
      const result = (await ok(
        instructorClient.rpc("publish_assignment_group_changes", {
          p_class_id: course.id,
          p_assignment_id: target.id,
          p_groups_to_create: [
            { name: "returning", member_ids: [a.private_profile_id] },
            { name: "brand-new", member_ids: [b.private_profile_id] }
          ]
        })
      )) as Record<string, unknown>;
      expect(result).toMatchObject({ groups_created: 2, repos_skipped: 1, syncs_enqueued: 1, errors: [] });
      expect(sourceRepo.is_github_ready).toBe(true);
      expect(await repositoriesOf(target)).toHaveLength(1);
      expect(await jobsQueued(course, "create_repo")).toBe(1);
    });

    test("the group edge functions create the group and queue nothing", async () => {
      const assignment = await makeAssignment(course, { handout: null });
      const student = await makeStudent(course);
      const calls: [string, TestingUser, Record<string, unknown>][] = [
        ["assignment-group-instructor-create", instructor, {}],
        ["assignment-group-create", student, { invitees: [] }]
      ];
      for (const [name, user, extra] of calls) {
        const { data, error } = await supabase.functions.invoke(name, {
          headers: { Authorization: `Bearer ${await getAuthTokenForUser(user)}` },
          body: { course_id: course.id, assignment_id: assignment.id, name: name.slice(-20), ...extra }
        });
        expect(error, name).toBeNull();
        expect(data, name).toMatchObject({ message: expect.stringContaining("created successfully") });
      }
      const groups = await ok(supabase.from("assignment_groups").select("id").eq("assignment_id", assignment.id));
      expect(groups).toHaveLength(2);
      expect(await repositoriesOf(assignment)).toHaveLength(0);
      expect(await jobsQueued(course, "create_repo")).toBe(0);
    });

    test("a group edge function still queues the repository when there is a handout", async () => {
      const assignment = await makeAssignment(course);
      const { error } = await supabase.functions.invoke("assignment-group-instructor-create", {
        headers: { Authorization: `Bearer ${await getAuthTokenForUser(instructor)}` },
        body: { course_id: course.id, assignment_id: assignment.id, name: "with-handout" }
      });
      expect(error).toBeNull();
      expect(await repositoriesOf(assignment)).toHaveLength(1);
      expect(await jobsQueued(course, "create_repo")).toBe(1);
    });

    test("assignment-wide creation and membership changes skip instead of failing", async () => {
      const assignment = await makeAssignment(course, { handout: null, groups: "both" });
      const student = await makeStudent(course);
      await addMember(assignment, (await addGroup(assignment)).id, student);
      await ok(
        supabase.rpc("create_all_repos_for_assignment_internal", {
          course_id: course.id,
          assignment_id: assignment.id,
          p_force: true
        })
      );
      await ok(
        supabase.rpc("create_repos_for_student", { user_id: student.user_id, class_id: course.id, p_force: true })
      );
      expect(await repositoriesOf(assignment)).toHaveLength(0);
      expect(await jobsQueued(course, "create_repo")).toBe(0);
    });

    test("enqueue_github_create_repo refuses a missing source without writing anything", async () => {
      const assignment = await makeAssignment(course);
      const group = await addGroup(assignment);
      const args = {
        p_class_id: course.id,
        p_org: "pawtograder-playground",
        p_repo_name: unique("direct"),
        p_course_slug: course.slug!,
        p_github_usernames: [],
        p_assignment_id: assignment.id,
        p_assignment_group_id: group.id
      };
      for (const blank of [null, "", "  "]) {
        const queued = await supabase.rpc("enqueue_github_create_repo", {
          ...args,
          p_template_repo: blank as string,
          p_source_repo: blank as string
        });
        expect(queued.error).toBeNull();
        expect(queued.data).toBeNull();
      }
      // An assignment without repositories, whatever source the caller passes.
      const groupsOnly = await makeAssignment(course, { mode: "none" });
      const refused = await supabase.rpc("enqueue_github_create_repo", {
        ...args,
        p_template_repo: TEST_HANDOUT_REPO,
        p_assignment_id: groupsOnly.id
      });
      expect(refused.data).toBeNull();
      expect(await repositoriesOf(assignment)).toHaveLength(0);
      expect(await jobsQueued(course, "create_repo")).toBe(0);

      expect(
        await ok(supabase.rpc("enqueue_github_create_repo", { ...args, p_template_repo: TEST_HANDOUT_REPO }))
      ).toEqual(expect.any(Number));
      expect(await repositoriesOf(assignment)).toHaveLength(1);
    });

    test("the reconciler parks a stuck repository, and its permission syncs stop", async () => {
      const assignment = await makeAssignment(course, { handout: null });
      const group = await addGroup(assignment);
      const stuck = await addRepository(assignment, { assignment_group_id: group.id });
      expect((await supabase.rpc("enqueue_create_repo_for_repository", { p_repository_id: stuck.id })).data).toBeNull();
      const [parked] = await repositoriesOf(assignment);
      expect(parked.creation_error).toContain("has no handout repository");
      expect(parked.creation_attempts).toBe(0);

      const sync = () =>
        supabase.rpc("enqueue_github_sync_repo_permissions", {
          p_class_id: course.id,
          p_org: "pawtograder-playground",
          p_repo: stuck.repository,
          p_course_slug: course.slug!,
          p_github_usernames: []
        });
      expect(await sync()).toMatchObject({ data: null, error: null });
      expect(await jobsQueued(course, "sync_repo_permissions")).toBe(0);
      // One that exists still syncs, so students who leave lose access.
      await ok(supabase.from("repositories").update({ is_github_ready: true }).eq("id", stuck.id));
      expect(await ok(sync())).toEqual(expect.any(Number));
    });
  });

  test("setting the handout on a released assignment creates the repositories that were skipped", async () => {
    const assignment = await makeAssignment(course, { handout: null, groups: "both" });
    const [alone, grouped, failed] = [await makeStudent(course), await makeStudent(course), await makeStudent(course)];
    const group = await addGroup(assignment);
    await addMember(assignment, group.id, grouped);
    // The state #1282 left behind: a row whose creation failed for lack of a handout.
    const stuck = await addRepository(assignment, {
      profile_id: failed.private_profile_id,
      creation_error: "Cannot read properties of null (reading 'split')"
    });
    // Released seconds ago, and the release date moves in the same save: neither may stop the catch-up.
    await ok(
      update(
        assignment.id,
        { template_repo: TEST_HANDOUT_REPO, release_date: new Date(Date.now() - 5_000).toISOString() },
        instructorClient
      )
    );

    const repositories = await repositoriesOf(assignment);
    expect(repositories.map((r) => r.profile_id ?? r.assignment_group_id).sort()).toEqual(
      [alone.private_profile_id, failed.private_profile_id, group.id].sort()
    );
    expect(repositories.find((r) => r.id === stuck.id)?.creation_error).toBeNull();
    expect(await jobsQueued(course, "create_repo")).toBe(3);
  });

  test("groups formed before the assignment had a handout get their repositories at release", async () => {
    const assignment = await makeAssignment(course, { mode: "no_submission", released: false });
    const [first, second] = [await makeStudent(course), await makeStudent(course)];
    const early = await addGroup(assignment);
    await addMember(assignment, early.id, first);

    // The mode change is saved first. The handout is created by a job that runs after it.
    await ok(update(assignment.id, { repo_mode: "template_only_staff" }, instructorClient));
    const late = await addGroup(assignment);
    await addMember(assignment, late.id, second);
    // A row left over from a creation that failed while there was no handout.
    const failedGroup = await addGroup(assignment);
    const failed = await addRepository(assignment, { assignment_group_id: failedGroup.id, creation_error: "failed" });
    expect(await repositoriesOf(assignment)).toHaveLength(1);
    expect(await jobsQueued(course, "create_repo")).toBe(0);

    // Before release, setting the handout queues only the row that already asked for a repository.
    await ok(update(assignment.id, { template_repo: TEST_HANDOUT_REPO }));
    expect((await repositoriesOf(assignment)).map((r) => [r.id, r.creation_error])).toEqual([[failed.id, null]]);
    expect(await jobsQueued(course, "create_repo")).toBe(1);

    await ok(update(assignment.id, { release_date: past() }, instructorClient));
    const groupIds = (await repositoriesOf(assignment)).map((r) => r.assignment_group_id).sort();
    expect(groupIds).toEqual([early.id, late.id, failedGroup.id].sort());
    expect(await jobsQueued(course, "create_repo")).toBe(3);
  });

  test.describe("the form's RPCs", () => {
    test("get_assignment_config_health reports the state to staff who can edit the assignment", async () => {
      const assignment = await makeAssignment(course, { handout: null });
      const student = await makeStudent(course);
      await addGroup(assignment);
      await addRepository(assignment, { is_github_ready: true });
      await addRepository(assignment, { creation_error: "failed" });
      await addRepository(assignment, {});
      await ok(
        supabase.from("submissions").insert({
          assignment_id: assignment.id,
          class_id: course.id,
          profile_id: student.private_profile_id,
          repository: unique("submitted"),
          sha: "c".repeat(40),
          run_number: 1,
          run_attempt: 1
        })
      );
      const health = () => instructorClient.rpc("get_assignment_config_health", { p_assignment_id: assignment.id });
      expect(await ok(health())).toEqual({
        missing_repo_source: true,
        released: true,
        group_count: 1,
        repos_ready: 1,
        repos_failed: 1,
        repos_pending: 1,
        submission_count: 1
      });
      await ok(update(assignment.id, { repo_mode: "none", ...NO_PROTECTION, release_date: future() }));
      expect(await ok(health())).toMatchObject({ missing_repo_source: false, released: false });
    });

    test("both RPCs refuse anyone without manage_assignments in the class", async () => {
      const assignment = await makeAssignment(course, { mode: "none" });
      const otherCourse = await createClass({ name: unique("Other") });
      const outsiders = [
        await makeStudent(course),
        await createUserInClass({ role: "grader", class_id: course.id }),
        await createUserInClass({ role: "instructor", class_id: otherCourse.id })
      ];
      for (const outsider of outsiders) {
        const client = await createAuthenticatedClient(outsider);
        for (const rpc of ["get_assignment_config_health", "cleanup_unprovisioned_repositories"] as const) {
          const { error } = await client.rpc(rpc, { p_assignment_id: assignment.id });
          expect(error?.code, rpc).toBe("42501");
          expect(error?.message, rpc).toContain("Not authorized");
        }
      }
    });

    test("cleanup_unprovisioned_repositories removes only repositories that were never created", async () => {
      const assignment = await makeAssignment(course, { groups: "both" });
      const cleanup = () =>
        instructorClient.rpc("cleanup_unprovisioned_repositories", { p_assignment_id: assignment.id });

      const failed = await addRepository(assignment, { creation_error: "failed" });
      const abandoned = await addRepository(assignment, { last_creation_attempt_at: past() });
      const ready = await addRepository(assignment, { is_github_ready: true });
      // Created once, then lost: the row says so through synced_repo_sha.
      const existed = await addRepository(assignment, { creation_error: "missing", synced_repo_sha: "a".repeat(40) });
      // Just added by an edge function that creates the repository itself.
      const beingCreated = await addRepository(assignment, {});
      // Failed on paper, but a submission points at it.
      const student = await makeStudent(course);
      const submitted = await addRepository(assignment, {
        profile_id: student.private_profile_id,
        creation_error: "failed"
      });
      const submission = await ok(
        supabase
          .from("submissions")
          .insert({
            assignment_id: assignment.id,
            class_id: course.id,
            profile_id: student.private_profile_id,
            repository: submitted.repository,
            repository_id: submitted.id,
            sha: "b".repeat(40),
            run_number: 1,
            run_attempt: 1
          })
          .select("id")
          .single()
      );
      // A job still queued for it, as when the mode changes right after groups were published.
      const group = await addGroup(assignment);
      await ok(
        supabase.rpc("enqueue_github_create_repo", {
          p_class_id: course.id,
          p_org: "e2e-ignore",
          p_repo_name: unique("inflight"),
          p_template_repo: TEST_HANDOUT_REPO,
          p_course_slug: course.slug!,
          p_github_usernames: [],
          p_assignment_id: assignment.id,
          p_assignment_group_id: group.id
        })
      );
      const inFlight = (await repositoriesOf(assignment)).find((r) => r.assignment_group_id === group.id)!;

      const refused = await cleanup();
      expect(refused.error?.code).toBe("23514");
      expect(refused.error?.message).toContain("still creates repositories");
      expect(await repositoriesOf(assignment)).toHaveLength(7);

      await ok(update(assignment.id, { repo_mode: "none", template_repo: null, ...NO_PROTECTION }));
      expect(await ok(cleanup())).toBe(2);
      const left = (await repositoriesOf(assignment)).map((r) => r.id);
      expect(left).not.toContain(failed.id);
      expect(left).not.toContain(abandoned.id);
      expect(left).toEqual([ready.id, existed.id, beingCreated.id, submitted.id, inFlight.id]);
      expect(await ok(supabase.from("submissions").select("id").eq("id", submission.id))).toHaveLength(1);
      expect(await ok(cleanup())).toBe(0);
    });
  });
});
