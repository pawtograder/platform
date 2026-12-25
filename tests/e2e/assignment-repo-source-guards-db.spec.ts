/**
 * #1282: an assignment that creates repositories but has nothing to create them from (no handout, or no source
 * assignment). Covers migration 20261224150000: the trigger that refuses getting into that state, the queueing
 * functions that skip repository work while it lasts, the catch-up once the handout is set, and the two RPCs the
 * assignment form calls.
 *
 * Database coverage only, apart from the group edge functions. What was queued is read from api_gateway_calls
 * (one row per queued job) and repositories, both scoped to a class made for the test, so nothing here depends on
 * the github-async-worker cron.
 */
import { randomBytes } from "node:crypto";
import { Client } from "pg";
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
  setCourseFeature,
  supabase,
  TEST_HANDOUT_REPO,
  type TestingUser
} from "./TestingUtils";

type Mode = Database["public"]["Enums"]["assignment_repo_mode"];
type AssignmentUpdate = Database["public"]["Tables"]["assignments"]["Update"];
type RepositoryInsert = Database["public"]["Tables"]["repositories"]["Insert"];

const DB_URL =
  process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
/** What reconcile_stuck_repo_creations() records on a row whose create_repo job was dead-lettered. */
const DEAD_LETTERED =
  "Repository creation failed and the job was dead-lettered, so automatic retries have stopped. Check the assignment template repository and GitHub org configuration (a private template needs org permission to be forked), then use Retry.";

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
    /** null: no release date. */
    released?: boolean | null;
    mode?: Mode;
    source?: number;
    groups?: "groups" | "individual" | "both";
    /** false: a later switch to a repository mode queues the handout job. */
    skipRepoSetup?: boolean;
    /** forgejo needs the course's cloud-workspaces feature. */
    provider?: "github" | "forgejo";
  } = {}
): Promise<Assignment> {
  const {
    handout = TEST_HANDOUT_REPO,
    released = true,
    mode = "template_only_staff",
    source,
    groups = "groups",
    skipRepoSetup = true,
    provider = "github"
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
        release_date: released === null ? null : released ? past() : future(),
        group_config: groups,
        min_group_size: 1,
        max_group_size: 4,
        self_review_setting_id: settings.id,
        has_autograder: false,
        repo_mode: mode,
        source_assignment_id: source ?? null,
        template_repo: noRepos ? null : handout,
        skip_repo_setup: skipRepoSetup,
        git_provider: provider,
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

/** The worker's record of a create_repo job that ended in the dead-letter queue. */
const deadLetter = (row: { id: number; class_id: number }, templateRepo: string | null, error: string) =>
  supabase
    .from("async_worker_dlq_messages")
    .insert({
      method: "create_repo",
      class_id: row.class_id,
      error_message: error,
      error_type: "TypeError",
      retry_count: 5,
      envelope: { method: "create_repo", class_id: row.class_id, repo_id: row.id, args: { templateRepo } }
    })
    .then(({ error: insertError }) => expect(insertError).toBeNull());

async function jobsQueued(course: Course, method: "create_repo" | "sync_repo_permissions") {
  const rows = await ok(supabase.from("api_gateway_calls").select("id").eq("class_id", course.id).eq("method", method));
  return rows.length;
}

/**
 * Runs `body` in a transaction on a direct connection, as `user` under RLS, then rolls it back. For updates that queue
 * a handout job: rolled back, the job never reaches github-async-worker. `RESET ROLE` inside continues as postgres.
 */
async function rolledBack(user: TestingUser, body: (db: Client) => Promise<void>) {
  const db = new Client({ connectionString: DB_URL });
  await db.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: user.user_id, role: "authenticated" })
    ]);
    await db.query("SET LOCAL ROLE authenticated");
    await body(db);
  } finally {
    await db.query("ROLLBACK").catch(() => undefined);
    await db.end();
  }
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

      for (const blank of [null, "", "   ", "\t\r\n \u00a0"]) {
        const cleared = await update(released.id, { template_repo: blank }, instructorClient);
        expect(cleared.error?.code, `template_repo ${JSON.stringify(blank)}`).toBe("23514");
      }

      // skip_repo_setup is set, so the switch queues no handout job.
      const switched = await update(groupsOnly.id, { repo_mode: "template_only_staff" }, instructorClient);
      expect(switched.error?.code).toBe("23514");
      expect(switched.error?.message).toContain("is already released");
      expect(switched.error?.message).toContain("no handout repository");

      // Nothing was written.
      expect((await ok(supabase.from("assignments").select("*").eq("id", released.id).single())).template_repo).toBe(
        TEST_HANDOUT_REPO
      );
    });

    test("counts an assignment without a release date as released, as the student pages do", async () => {
      const assignment = await makeAssignment(course, { released: false });
      const cleared = await update(assignment.id, { release_date: null, template_repo: null }, instructorClient);
      expect(cleared.error?.code).toBe("23514");
      await ok(update(assignment.id, { template_repo: null }, instructorClient));
      expect((await update(assignment.id, { release_date: null }, instructorClient)).error?.code).toBe("23514");

      // Already in the state, so it stays editable.
      const broken = await makeAssignment(course, { handout: null, released: null });
      await ok(update(broken.id, { release_date: past() }, instructorClient));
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

    test("allows switching a released assignment without repositories to a template mode, which queues its handout", async () => {
      // The edit page's switch: its form has no template_repo field.
      const assignment = await makeAssignment(course, { mode: "none", skipRepoSetup: false });
      const group = await addGroup(assignment);
      await addMember(assignment, group.id, await makeStudent(course));

      await rolledBack(instructor, async (db) => {
        await db.query("UPDATE public.assignments SET repo_mode = 'template_only_staff' WHERE id = $1", [
          assignment.id
        ]);
        await db.query("RESET ROLE");
        const setup = await db.query(
          "SELECT state FROM public.assignment_repo_setup WHERE assignment_id = $1 AND kind = 'handout'",
          [assignment.id]
        );
        expect(setup.rows).toEqual([{ state: "queued" }]);
        const calls = `SELECT method, count(*)::int AS n FROM public.api_gateway_calls
                        WHERE class_id = $1 AND method IN ('setup_handout_repo', 'create_repo') GROUP BY method ORDER BY method`;
        expect((await db.query(calls, [course.id])).rows).toEqual([{ method: "setup_handout_repo", n: 1 }]);

        // The handout job sets template_repo, and the group's repository is queued.
        await db.query("UPDATE public.assignments SET template_repo = $2 WHERE id = $1", [
          assignment.id,
          TEST_HANDOUT_REPO
        ]);
        const repositories = await db.query(
          "SELECT assignment_group_id FROM public.repositories WHERE assignment_id = $1",
          [assignment.id]
        );
        expect(repositories.rows.map((r) => Number(r.assignment_group_id))).toEqual([group.id]);
        expect((await db.query(calls, [course.id])).rows).toEqual([
          { method: "create_repo", n: 1 },
          { method: "setup_handout_repo", n: 1 }
        ]);
      });

      // Still refused when no handout job comes, here because skip_repo_setup is set.
      const noJob = await makeAssignment(course, { mode: "none" });
      const refused = await update(noJob.id, { repo_mode: "template_with_student_forks" }, instructorClient);
      expect(refused.error?.code).toBe("23514");
      expect(refused.error?.message).toContain(
        "This assignment is already released, and after this change it would create student repositories with no handout repository"
      );
      const unchanged = await ok(supabase.from("assignments").select("repo_mode").eq("id", noJob.id).single());
      expect(unchanged.repo_mode).toBe("none");
    });

    test("refuses the switch when no handout job would come: no GitHub organization, or a handout already set up", async () => {
      // skip_repo_setup is off on both, so only the condition under test stops the job.
      const readyHandout = await makeAssignment(course, { mode: "none", skipRepoSetup: false });
      await ok(
        supabase
          .from("assignment_repo_setup")
          .upsert(
            { assignment_id: readyHandout.id, class_id: course.id, kind: "handout", state: "ready" },
            { onConflict: "assignment_id,kind" }
          )
      );
      const withReadyRow = await update(readyHandout.id, { repo_mode: "template_only_staff" }, instructorClient);
      expect(withReadyRow.error?.code, "a ready handout row").toBe("23514");

      const noOrg = await makeAssignment(course, { mode: "none", skipRepoSetup: false });
      await ok(supabase.from("classes").update({ github_org: null }).eq("id", course.id));
      const withoutOrg = await update(noOrg.id, { repo_mode: "template_only_staff" }, instructorClient);
      expect(withoutOrg.error?.code, "no GitHub organization").toBe("23514");

      const modes = await ok(supabase.from("assignments").select("repo_mode").in("id", [readyHandout.id, noOrg.id]));
      expect(modes.map((a) => a.repo_mode)).toEqual(["none", "none"]);
    });

    test("on Forgejo, allows the switch to a template handout, which the Retry button creates", async () => {
      await setCourseFeature(course.id, "cloud-workspaces", true);
      const assignment = await makeAssignment(course, { mode: "none", provider: "forgejo" });
      const switched = await ok(update(assignment.id, { repo_mode: "template_only_staff" }, instructorClient));
      expect(switched.repo_mode).toBe("template_only_staff");
      expect(switched.template_repo).toBeNull();

      // Forgejo makes a handout for template_only_staff only, so nothing would come for forks.
      const forks = await makeAssignment(course, { mode: "none", provider: "forgejo" });
      const refused = await update(forks.id, { repo_mode: "template_with_student_forks" }, instructorClient);
      expect(refused.error?.code).toBe("23514");
      expect(refused.error?.message).toContain("is already released");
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

    test("publishing before release tells a missing handout from a repository that waits for the release", async () => {
      const publish = async (assignment: Assignment) =>
        (await ok(
          instructorClient.rpc("publish_assignment_group_changes", {
            p_class_id: course.id,
            p_assignment_id: assignment.id,
            p_groups_to_create: [{ name: "team", member_ids: [(await makeStudent(course)).private_profile_id] }]
          })
        )) as Record<string, unknown>;
      expect(await publish(await makeAssignment(course, { handout: null, released: false }))).toMatchObject({
        groups_created: 1,
        repos_skipped: 1,
        repos_deferred: 0
      });
      expect(await publish(await makeAssignment(course, { released: false }))).toMatchObject({
        groups_created: 1,
        repos_skipped: 0,
        repos_deferred: 1
      });
    });

    test("publishing in fork mode creates a group that has no repository to fork", async () => {
      const source = await makeAssignment(course);
      const sourceGroup = await addGroup(source, "returning");
      await addRepository(source, { assignment_group_id: sourceGroup.id, is_github_ready: true });
      // Its creation failed, so there is no repository behind the row to fork.
      const failedGroup = await addGroup(source, "failed-before");
      await addRepository(source, { assignment_group_id: failedGroup.id, creation_error: "failed" });
      const target = await makeAssignment(course, {
        mode: "fork_from_prior_assignment",
        source: source.id,
        handout: null
      });
      const [a, b, c] = [await makeStudent(course), await makeStudent(course), await makeStudent(course)];
      const result = (await ok(
        instructorClient.rpc("publish_assignment_group_changes", {
          p_class_id: course.id,
          p_assignment_id: target.id,
          p_groups_to_create: [
            { name: "returning", member_ids: [a.private_profile_id] },
            { name: "brand-new", member_ids: [b.private_profile_id] },
            { name: "failed-before", member_ids: [c.private_profile_id] }
          ]
        })
      )) as Record<string, unknown>;
      expect(result).toMatchObject({ groups_created: 3, repos_skipped: 2, syncs_enqueued: 1, errors: [] });
      expect(await repositoriesOf(target)).toHaveLength(1);
      expect(await jobsQueued(course, "create_repo")).toBe(1);
    });

    // Forks, because that is where the functions themselves decide: they used to pass the assignment's own handout, so
    // a group with nothing to fork got a repository made from the wrong source, and one with a source got none.
    test("the group edge functions fork the group's earlier repository, and queue nothing without one", async () => {
      // Group changes also create repositories for students who have no group, so only group rows count here.
      const groupRepositories = async (assignment: Assignment) =>
        (await repositoriesOf(assignment)).filter((row) => row.assignment_group_id !== null);
      const source = await makeAssignment(course);
      const calls: [string, TestingUser, Record<string, unknown>][] = [
        ["assignment-group-instructor-create", instructor, {}],
        ["assignment-group-create", await makeStudent(course), { invitees: [] }]
      ];
      for (const [name, user, extra] of calls) {
        const create = async (assignment: Assignment, group: string) => {
          const { data, error } = await supabase.functions.invoke(name, {
            headers: { Authorization: `Bearer ${await getAuthTokenForUser(user)}` },
            body: { course_id: course.id, assignment_id: assignment.id, name: group, ...extra }
          });
          expect(error, name).toBeNull();
          expect(data, name).toMatchObject({ message: expect.stringContaining("created successfully") });
        };
        const fork = { mode: "fork_from_prior_assignment", source: source.id } as const;
        const inheritsHandout = await makeAssignment(course, fork);
        await create(inheritsHandout, "brand-new");
        expect(await groupRepositories(inheritsHandout), name).toHaveLength(0);

        const returning = await addGroup(source);
        await addRepository(source, { assignment_group_id: returning.id, is_github_ready: true });
        const noHandout = await makeAssignment(course, { ...fork, handout: null });
        await create(noHandout, returning.name);
        expect(await groupRepositories(noHandout), name).toHaveLength(1);
      }
    });

    test("the group edge functions create the group when there is no handout", async () => {
      const assignment = await makeAssignment(course, { handout: null });
      const { error } = await supabase.functions.invoke("assignment-group-instructor-create", {
        headers: { Authorization: `Bearer ${await getAuthTokenForUser(instructor)}` },
        body: { course_id: course.id, assignment_id: assignment.id, name: "no-handout" }
      });
      expect(error).toBeNull();
      expect(await ok(supabase.from("assignment_groups").select("id").eq("assignment_id", assignment.id))).toHaveLength(
        1
      );
      expect(await repositoriesOf(assignment)).toHaveLength(0);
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
      for (const blank of [null, "", "  ", "\t\n"]) {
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

    test("enqueue_create_repo_for_repository (the reconciler and Retry) parks a stuck repository, and its permission syncs stop", async () => {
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
      creation_error: DEAD_LETTERED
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

  test("setting the handout leaves a row another transaction holds instead of waiting for it", async () => {
    const student = await makeStudent(course);
    const assignment = await makeAssignment(course, { handout: null, groups: "individual" });
    const row = await addRepository(assignment, {
      profile_id: student.private_profile_id,
      creation_error: DEAD_LETTERED
    });

    // The reconciler locks repositories, then the assignment, and the save holds the assignment while
    // requeue_uncreated_repositories() runs, so waiting for the row could deadlock.
    const holder = new Client({ connectionString: DB_URL });
    const save = new Client({ connectionString: DB_URL });
    await holder.connect();
    await save.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("UPDATE public.repositories SET creation_error = creation_error WHERE id = $1", [row.id]);
      await save.query("BEGIN");
      // A wait for the row would fail the save here instead of hanging the test.
      await save.query("SET LOCAL lock_timeout = '5s'");
      await save.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: instructor.user_id, role: "authenticated" })
      ]);
      await save.query("SET LOCAL ROLE authenticated");
      await save.query("UPDATE public.assignments SET template_repo = $2 WHERE id = $1", [
        assignment.id,
        TEST_HANDOUT_REPO
      ]);
      await save.query("COMMIT");
    } finally {
      await save.query("ROLLBACK").catch(() => undefined);
      await holder.query("ROLLBACK").catch(() => undefined);
      await save.end();
      await holder.end();
    }
    // Skipped, so it keeps its error for Retry.
    expect(await repositoriesOf(assignment)).toMatchObject([{ id: row.id, creation_error: DEAD_LETTERED }]);
    expect(await jobsQueued(course, "create_repo")).toBe(0);
  });

  test("the catch-up leaves a student's own row that would no longer get a repository", async () => {
    const assignment = await makeAssignment(course, { handout: null, groups: "both" });
    const [alone, grouped, disabled, nowTa] = [
      await makeStudent(course),
      await makeStudent(course),
      await makeStudent(course),
      await makeStudent(course)
    ];
    // Each student's own row failed for lack of a handout. Then one joined a group, one was disabled and one became a
    // TA, and create_all_repos_for_assignment makes repositories for students only.
    const own = async (target: Assignment, student: TestingUser) =>
      (await addRepository(target, { profile_id: student.private_profile_id, creation_error: DEAD_LETTERED })).id;
    const rows = {
      alone: await own(assignment, alone),
      grouped: await own(assignment, grouped),
      disabled: await own(assignment, disabled),
      nowTa: await own(assignment, nowTa)
    };
    await addMember(assignment, (await addGroup(assignment)).id, grouped);
    await ok(
      supabase
        .from("user_roles")
        .update({ disabled: true })
        .eq("private_profile_id", disabled.private_profile_id)
        .eq("class_id", course.id)
    );
    await ok(
      supabase
        .from("user_roles")
        .update({ role: "grader" })
        .eq("private_profile_id", nowTa.private_profile_id)
        .eq("class_id", course.id)
    );
    // On a groups-only assignment, nobody gets their own repository.
    const groupsOnly = await makeAssignment(course, { handout: null, groups: "groups" });
    const onGroupsOnly = await own(groupsOnly, alone);

    for (const target of [assignment, groupsOnly]) {
      await ok(update(target.id, { template_repo: TEST_HANDOUT_REPO }, instructorClient));
    }
    const errors = async (target: Assignment) =>
      Object.fromEntries((await repositoriesOf(target)).map((r) => [r.id, r.creation_error]));
    expect(await errors(assignment)).toMatchObject({
      [rows.alone]: null,
      [rows.grouped]: DEAD_LETTERED,
      [rows.disabled]: DEAD_LETTERED,
      [rows.nowTa]: DEAD_LETTERED
    });
    expect(await errors(groupsOnly)).toMatchObject({ [onGroupsOnly]: DEAD_LETTERED });
  });

  for (const path of ["the release check", "moving the release date"] as const) {
    test(`groups formed before the handout existed get their repositories at release (${path})`, async () => {
      const assignment = await makeAssignment(course, { mode: "no_submission", released: false });
      const [first, second, third] = [await makeStudent(course), await makeStudent(course), await makeStudent(course)];
      const early = await addGroup(assignment);
      await addMember(assignment, early.id, first);

      // The mode change is saved first. The handout is created by a job that runs after it.
      await ok(update(assignment.id, { repo_mode: "template_only_staff" }, instructorClient));
      const late = await addGroup(assignment);
      await addMember(assignment, late.id, second);
      const failedGroup = await addGroup(assignment);
      await addMember(assignment, failedGroup.id, third);
      const failed = await addRepository(assignment, {
        assignment_group_id: failedGroup.id,
        creation_error: DEAD_LETTERED
      });

      // Creating a repository also gives the group access, so nothing is queued before release.
      await ok(update(assignment.id, { template_repo: TEST_HANDOUT_REPO }));
      expect((await repositoriesOf(assignment)).map((r) => [r.id, r.creation_error])).toEqual([
        [failed.id, DEAD_LETTERED]
      ]);
      expect(await jobsQueued(course, "create_repo")).toBe(0);

      if (path === "the release check") {
        // Too recent for the trigger, which leaves the last minute to the check pg_cron runs.
        await ok(update(assignment.id, { release_date: new Date(Date.now() - 2_000).toISOString() }, instructorClient));
        await ok(supabase.rpc("check_assignment_release_dates"));
      } else {
        await ok(update(assignment.id, { release_date: past() }, instructorClient));
      }
      const repositories = await repositoriesOf(assignment);
      expect(repositories.map((r) => r.assignment_group_id).sort()).toEqual([early.id, late.id, failedGroup.id].sort());
      expect(repositories.find((r) => r.id === failed.id)?.creation_error).toBeNull();
      expect(await jobsQueued(course, "create_repo")).toBe(3);
    });
  }

  test("a handout and then a release date, saved separately on an assignment without one, create the repositories", async () => {
    const assignment = await makeAssignment(course, { handout: null, released: null });
    const group = await addGroup(assignment);
    await addMember(assignment, group.id, await makeStudent(course));
    await ok(update(assignment.id, { template_repo: TEST_HANDOUT_REPO }, instructorClient));
    await ok(update(assignment.id, { release_date: past() }, instructorClient));
    expect((await repositoriesOf(assignment)).map((r) => r.assignment_group_id)).toEqual([group.id]);
    expect(await jobsQueued(course, "create_repo")).toBe(1);
  });

  test("Retry during a release does not deadlock with the release queueing the same repository, or queue it again", async () => {
    const student = await makeStudent(course);
    const assignment = await makeAssignment(course, { released: false, groups: "individual" });
    const row = await addRepository(assignment, {
      profile_id: student.private_profile_id,
      creation_error: DEAD_LETTERED
    });

    // Both on direct connections: PostgREST runs a call again after a deadlock, which would hide one.
    const release = new Client({ connectionString: DB_URL });
    const retry = new Client({ connectionString: DB_URL });
    const deadlocks: string[] = [];
    release.on("notice", (notice) => {
      if (notice.message?.includes("deadlock")) deadlocks.push(notice.message);
    });
    await release.connect();
    await retry.connect();
    try {
      await retry.query("SELECT set_config('request.jwt.claims', $1, false)", [
        JSON.stringify({ sub: instructor.user_id, role: "authenticated" })
      ]);
      // Hold the assignment, as the release does while it creates the other repositories.
      await release.query("BEGIN");
      await release.query("SELECT 1 FROM public.assignments WHERE id = $1 FOR NO KEY UPDATE", [assignment.id]);
      const retried = retry
        .query("SELECT public.retry_repository_creation($1) AS message_id", [row.id])
        .then(({ rows }) => rows[0].message_id as string | null)
        .catch((error: Error) => error.message);
      await expect
        .poll(async () => {
          const { rows } = await release.query(
            "SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))"
          );
          return rows.length;
        })
        .toBe(1);
      await release.query("UPDATE public.assignments SET release_date = $2 WHERE id = $1", [assignment.id, past()]);
      await release.query("COMMIT");
      // The release queued the row while Retry waited, so Retry only clears the error and queues no second job.
      expect(await retried).toBeNull();
      expect(deadlocks).toEqual([]);
    } finally {
      await release.end();
      await retry.end();
    }
    expect(await repositoriesOf(assignment)).toMatchObject([{ id: row.id, creation_error: null }]);
    expect(await jobsQueued(course, "create_repo")).toBe(1);
  });

  test("the reconciler waits for a save that sets the handout instead of parking the row the save queues", async () => {
    const student = await makeStudent(course);
    const assignment = await makeAssignment(course, { handout: null, groups: "individual" });
    // Never created and stale. The reconciler runs below with a staleness no other test's row reaches.
    const row = await addRepository(assignment, {
      profile_id: student.private_profile_id,
      updated_at: addDays(new Date(), -30).toISOString()
    });

    const save = new Client({ connectionString: DB_URL });
    const reconciler = new Client({ connectionString: DB_URL });
    await save.connect();
    await reconciler.connect();
    try {
      // The save holds the assignment, and has queued the row, when the reconciler picks the row up.
      await save.query("BEGIN");
      await save.query("UPDATE public.assignments SET template_repo = $2 WHERE id = $1", [
        assignment.id,
        TEST_HANDOUT_REPO
      ]);
      const reconcilerPid = (await reconciler.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      // In a transaction that is rolled back: the reconciler also looks at other tests' rows.
      await reconciler.query("BEGIN");
      const reconciled = reconciler
        .query("SELECT public.reconcile_stuck_repo_creations($1)", [14 * 24 * 60])
        .then(() => null)
        .catch((error: Error) => error.message);
      await expect
        .poll(async () => {
          const { rows } = await save.query("SELECT pg_backend_pid() = ANY (pg_blocking_pids($1)) AS blocked", [
            reconcilerPid
          ]);
          return rows[0].blocked as boolean;
        })
        .toBe(true);
      await save.query("COMMIT");
      expect(await reconciled).toBeNull();
      const { rows } = await reconciler.query("SELECT creation_error FROM public.repositories WHERE id = $1", [row.id]);
      expect(rows, "the reconciler left the row the save queued").toEqual([{ creation_error: null }]);
    } finally {
      await reconciler.query("ROLLBACK").catch(() => undefined);
      await save.query("ROLLBACK").catch(() => undefined);
      await save.end();
      await reconciler.end();
    }
    expect(await repositoriesOf(assignment)).toMatchObject([{ id: row.id, creation_error: null }]);
    expect(await jobsQueued(course, "create_repo")).toBe(1);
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
      await ok(update(assignment.id, { release_date: null }));
      expect(await ok(health())).toMatchObject({ released: true });
    });

    test("the health check needs manage_assignments and the cleanup manage_student_repositories, in the class", async () => {
      const assignment = await makeAssignment(course, { mode: "none" });
      const otherCourse = await createClass({ name: unique("Other") });
      const outsiders = [
        await makeStudent(course),
        await createUserInClass({ role: "grader", class_id: course.id }),
        await createUserInClass({ role: "instructor", class_id: otherCourse.id })
      ];
      const refused = (result: { error: { code: string; message: string } | null }, label: string) => {
        expect(result.error?.code, label).toBe("42501");
        expect(result.error?.message, label).toContain("Not authorized");
      };
      for (const outsider of outsiders) {
        const client = await createAuthenticatedClient(outsider);
        for (const rpc of ["get_assignment_config_health", "cleanup_unprovisioned_repositories"] as const) {
          refused(await client.rpc(rpc, { p_assignment_id: assignment.id }), rpc);
        }
      }

      // A custom role that may edit assignments but not manage student repositories: it may look, not delete.
      const editor = await createUserInClass({ role: "grader", class_id: course.id });
      const role = await ok(
        supabase
          .from("class_roles")
          .insert({ class_id: course.id, name: unique("Editor") })
          .select("id")
          .single()
      );
      await ok(supabase.from("role_capabilities").insert({ role_id: role.id, capability: "manage_assignments" }));
      await ok(
        supabase
          .from("user_roles")
          .update({ class_role_id: role.id })
          .eq("user_id", editor.user_id)
          .eq("class_id", course.id)
      );
      const client = await createAuthenticatedClient(editor);
      await ok(client.rpc("get_assignment_config_health", { p_assignment_id: assignment.id }));
      refused(
        await client.rpc("cleanup_unprovisioned_repositories", { p_assignment_id: assignment.id }),
        "cleanup_unprovisioned_repositories"
      );
    });

    test("a custom role with manage_student_repositories alone may clean up, but not read the health check", async () => {
      const assignment = await makeAssignment(course, { mode: "none" });
      const row = await addRepository(assignment, { creation_error: DEAD_LETTERED });
      await deadLetter(row, null, "Cannot read properties of null (reading 'split')");
      const repositoryTa = await createUserInClass({ role: "grader", class_id: course.id });
      const role = await ok(
        supabase
          .from("class_roles")
          .insert({ class_id: course.id, name: unique("Repositories") })
          .select("id")
          .single()
      );
      await ok(
        supabase.from("role_capabilities").insert({ role_id: role.id, capability: "manage_student_repositories" })
      );
      await ok(
        supabase
          .from("user_roles")
          .update({ class_role_id: role.id })
          .eq("user_id", repositoryTa.user_id)
          .eq("class_id", course.id)
      );
      const client = await createAuthenticatedClient(repositoryTa);
      const health = await client.rpc("get_assignment_config_health", { p_assignment_id: assignment.id });
      expect(health.error?.code).toBe("42501");
      expect(await ok(client.rpc("cleanup_unprovisioned_repositories", { p_assignment_id: assignment.id }))).toBe(1);
      expect(await repositoriesOf(assignment)).toEqual([]);
    });

    test("cleanup_unprovisioned_repositories removes only rows whose creation never reached GitHub", async () => {
      const assignment = await makeAssignment(course, { groups: "both" });
      const cleanup = () =>
        instructorClient.rpc("cleanup_unprovisioned_repositories", { p_assignment_id: assignment.id });
      const TYPE_ERROR = "Cannot read properties of null (reading 'split')";
      /** A row whose jobs all died because there was nothing to create it from. */
      const sourceless = async (creation_error: string, extra: Partial<RepositoryInsert> = {}) => {
        const row = await addRepository(assignment, { creation_error, last_creation_attempt_at: past(), ...extra });
        await deadLetter(row, null, TYPE_ERROR);
        return row;
      };

      const removable = [
        await sourceless(DEAD_LETTERED),
        await sourceless(
          "This assignment has no handout repository, so there is nothing to create this repository from. Set it."
        ),
        await sourceless("Cannot create org/x: the assignment has no handout or source repository to create it from.")
      ];

      // Everything below may exist on GitHub.
      const reachedGitHub = await addRepository(assignment, {
        creation_error: DEAD_LETTERED,
        last_creation_attempt_at: past()
      });
      await deadLetter(reachedGitHub, TEST_HANDOUT_REPO, "could not record is_github_ready");
      const retriedWithHandout = await sourceless(DEAD_LETTERED);
      await deadLetter(retriedWithHandout, TEST_HANDOUT_REPO, "could not record is_github_ready");
      const keep = [
        reachedGitHub,
        retriedWithHandout,
        // Parked for lack of a handout now, which says nothing about an earlier attempt.
        await addRepository(assignment, {
          creation_error:
            "This assignment has no handout repository, so there is nothing to create this repository from."
        }),
        // "Sync GitHub Repos" started creating it directly and never finished, so it cleared the error.
        await sourceless(DEAD_LETTERED, { creation_error: null }),
        // What a direct creation that died before recording anything looks like.
        await addRepository(assignment, { created_at: past() }),
        await addRepository(assignment, { creation_error: "The template repository is empty" }),
        await sourceless(DEAD_LETTERED, { is_github_ready: true }),
        await sourceless(DEAD_LETTERED, { synced_repo_sha: "a".repeat(40) })
      ];
      // Removable by its history, but a submission points at it.
      const student = await makeStudent(course);
      const submitted = await sourceless(DEAD_LETTERED, { profile_id: student.private_profile_id });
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
      // Removable by its history, but a job is queued for it, as when Retry was clicked before the mode changed.
      const group = await addGroup(assignment);
      const inFlight = await sourceless(DEAD_LETTERED, { assignment_group_id: group.id });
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
      keep.push(submitted, inFlight);

      const refused = await cleanup();
      expect(refused.error?.code).toBe("23514");
      expect(refused.error?.message).toContain("still creates repositories");
      expect(await repositoriesOf(assignment)).toHaveLength(removable.length + keep.length);

      await ok(update(assignment.id, { repo_mode: "none", template_repo: null, ...NO_PROTECTION }));
      expect(await ok(cleanup())).toBe(removable.length);
      expect((await repositoriesOf(assignment)).map((r) => r.id)).toEqual(keep.map((r) => r.id).sort((a, b) => a - b));
      expect(await ok(supabase.from("submissions").select("id").eq("id", submission.id))).toHaveLength(1);
      expect(await ok(cleanup())).toBe(0);
    });

    test("cleanup_unprovisioned_repositories leaves a row another transaction holds instead of waiting for it", async () => {
      const assignment = await makeAssignment(course, { mode: "none" });
      const row = await addRepository(assignment, { creation_error: DEAD_LETTERED });
      await deadLetter(row, null, "Cannot read properties of null (reading 'split')");
      const cleanup = () =>
        instructorClient.rpc("cleanup_unprovisioned_repositories", { p_assignment_id: assignment.id });

      // The reconciler locks repositories, then the assignment. Cleanup holds the assignment, so waiting would deadlock.
      const reconciler = new Client({ connectionString: DB_URL });
      await reconciler.connect();
      try {
        await reconciler.query("BEGIN");
        await reconciler.query("UPDATE public.repositories SET creation_error = creation_error WHERE id = $1", [
          row.id
        ]);
        expect(await ok(cleanup())).toBe(0);
        await reconciler.query("SELECT 1 FROM public.assignments WHERE id = $1 FOR SHARE", [assignment.id]);
        await reconciler.query("ROLLBACK");
      } finally {
        await reconciler.end();
      }
      expect(await ok(cleanup())).toBe(1);
    });
  });
});
