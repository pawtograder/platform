import { expect, test } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/utils/supabase/SupabaseTypes";
import { createClass, createUserInClass, getAuthTokenForUser, setCourseFeature, supabase } from "./TestingUtils";

// Database/API coverage only. No Forgejo instance or real GitHub calls are needed.
async function ok<T>(query: PromiseLike<{ data: T; error: unknown }>) {
  const result = await query;
  expect(result.error).toBeNull();
  return result.data!;
}
async function createAssignment(classId: number, provider?: string) {
  const settings = await ok(
    supabase.from("assignment_self_review_settings").insert({ class_id: classId, enabled: false }).select("id").single()
  );
  return supabase
    .from("assignments")
    .insert({
      class_id: classId,
      title: "Provider test",
      slug: `provider-${crypto.randomUUID()}`,
      due_date: new Date(Date.now() + 30 * 86400_000).toISOString(),
      release_date: new Date(Date.now() + 86400_000).toISOString(),
      group_config: "individual",
      self_review_setting_id: settings.id,
      has_autograder: false,
      ...(provider === undefined ? {} : { git_provider: provider })
    })
    .select("*")
    .single();
}
async function fixture(provider: "github" | "forgejo") {
  const course = await createClass({ name: "Provider boundaries" });
  await setCourseFeature(course.id, "cloud-workspaces", true);
  return { course, assignment: await ok(createAssignment(course.id, provider)) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function repository(f: Fixture, extra: Partial<Database["public"]["Tables"]["repositories"]["Insert"]> = {}) {
  return supabase
    .from("repositories")
    .insert({
      class_id: f.course.id,
      assignment_id: f.assignment.id,
      repository: `e2e-ignore/repo-${crypto.randomUUID()}`,
      ...extra
    })
    .select("*")
    .single();
}
const reposFor = (id: number) => supabase.from("repositories").select("id").eq("assignment_id", id);
const switchHost = (id: number, git_provider: string) =>
  supabase.from("assignments").update({ git_provider }).eq("id", id);

test("existing callers default assignments and repositories to GitHub", async () => {
  const course = await createClass({ name: "Provider defaults" });
  expect(course.forgejo_org).toBeNull();
  const assignment = await ok(createAssignment(course.id));
  expect(assignment.git_provider).toBe("github");
  expect((await ok(repository({ course, assignment }))).git_provider).toBe("github");
});
const disabledFlags: [string, Json | null][] = [
  ["missing", null],
  ["empty", []],
  ["non-array", { name: "cloud-workspaces", enabled: true }],
  ["disabled", [{ name: "cloud-workspaces", enabled: false }]],
  ["string boolean", [{ name: "cloud-workspaces", enabled: "true" }]],
  [
    "first entry disabled",
    [
      { name: "cloud-workspaces", enabled: false },
      { name: "cloud-workspaces", enabled: true }
    ]
  ]
];
for (const [name, features] of disabledFlags) {
  test(`Forgejo selection rejects ${name} course flags`, async () => {
    const course = await createClass({ name: "Provider opt in" });
    await ok(supabase.from("classes").update({ features }).eq("id", course.id));
    const result = await createAssignment(course.id, "forgejo");
    expect(result.error?.code).toBe("23514");
    expect(result.error?.message).toContain("cloud-workspaces");
  });
}
for (const kind of ["student", "handout", "grader"]) {
  test(`${kind} repositories lock the provider after provisioning`, async () => {
    const f = await fixture("github");
    const reserve = () =>
      supabase.rpc("reserve_github_staff_repo", {
        p_assignment_id: f.assignment.id,
        p_class_id: f.course.id,
        p_repository: "e2e-ignore/staff",
        p_is_grader: kind === "grader"
      });
    await ok(switchHost(f.assignment.id, "forgejo"));
    // A Forgejo assignment's grader stays on GitHub (D6), so only the handout reservation is refused.
    if (kind === "handout") expect((await reserve()).error?.code).toBe("23514");
    await ok(switchHost(f.assignment.id, "github"));
    if (kind === "student") await ok(repository(f));
    else await ok(reserve());
    const result = await switchHost(f.assignment.id, "forgejo");
    expect(result.error?.code).toBe("23514");
    expect(result.error?.message).toContain("after repositories exist");
  });
}
test("handout reservation writes its SHA and PR target with the pointer", async () => {
  const f = await fixture("github");
  const args = { p_assignment_id: f.assignment.id, p_class_id: f.course.id, p_is_grader: false };
  const fields = "template_repo,latest_template_sha,upstream_repo";
  const read = () => ok(supabase.from("assignments").select(fields).eq("id", f.assignment.id).single());
  const h = "e2e-ignore/h";
  await ok(
    supabase.rpc("reserve_github_staff_repo", {
      ...args,
      p_repository: h,
      p_latest_template_sha: "a1",
      p_upstream_repo: h
    })
  );
  expect(await read()).toEqual({ template_repo: h, latest_template_sha: "a1", upstream_repo: h });
  // Null arguments keep the stored SHA and PR target.
  await ok(supabase.rpc("reserve_github_staff_repo", { ...args, p_repository: "e2e-ignore/h2" }));
  expect(await read()).toEqual({ template_repo: "e2e-ignore/h2", latest_template_sha: "a1", upstream_repo: h });
});
test("a repository must match its assignment on insert and update", async () => {
  const f = await fixture("forgejo");
  expect((await repository(f)).error?.code).toBe("23514");
  const repo = await ok(repository(f, { git_provider: "forgejo" }));
  const changed = await supabase.from("repositories").update({ git_provider: "github" }).eq("id", repo.id);
  expect(changed.error?.code).toBe("23514");
});
test("disabling the flag blocks new selections without rewriting existing assignments", async () => {
  const { course, assignment } = await fixture("forgejo");
  await setCourseFeature(course.id, "cloud-workspaces", false);
  const unchanged = await ok(
    supabase
      .from("assignments")
      .update({ title: "Still on Forgejo", git_provider: "forgejo" })
      .eq("id", assignment.id)
      .select("git_provider")
      .single()
  );
  expect(unchanged.git_provider).toBe("forgejo");
  expect((await createAssignment(course.id, "forgejo")).error?.code).toBe("23514");
});
for (const provider of ["github", "forgejo"] as const) {
  for (const qualified of [false, true]) {
    test(`${provider} queues respect ${qualified ? "owner/name" : "short"} names`, async () => {
      const f = await fixture(provider);
      // Without a handout, a repository that is not ready yet gets no permission sync (#1282).
      const handout = supabase.from("assignments").update({ template_repo: "e2e-ignore/template" });
      await ok(handout.eq("id", f.assignment.id).select("id").single());
      const repoName = `e2e-ignore-${crypto.randomUUID()}`;
      const common = { p_class_id: f.course.id, p_org: "e2e-ignore", p_debug_id: `cw10-${crypto.randomUUID()}` };
      const creation = await ok(
        supabase.rpc("enqueue_github_create_repo", {
          ...common,
          p_repo_name: repoName,
          p_template_repo: "e2e-ignore/template",
          p_course_slug: f.course.slug!,
          p_github_usernames: [],
          p_assignment_id: f.assignment.id
        })
      );
      if (provider === "forgejo") {
        expect(await ok(reposFor(f.assignment.id))).toHaveLength(0);
        await ok(repository(f, { repository: `${common.p_org}/${repoName}`, git_provider: provider }));
      }
      // Group callers pass the stored full name with a different class GitHub org.
      const target = {
        ...common,
        p_org: qualified ? "different-class-org" : common.p_org,
        p_repo: qualified ? `${common.p_org}/${repoName}` : repoName
      };
      const sync = await ok(
        supabase.rpc("enqueue_github_sync_repo_permissions", {
          ...target,
          p_course_slug: f.course.slug!,
          p_github_usernames: []
        })
      );
      const archive = await ok(supabase.rpc("enqueue_github_archive_repo", target));
      for (const value of [creation, sync, archive]) {
        if (provider === "github") expect(value).toBeGreaterThan(0);
        else expect(value).toBeNull();
      }
      const calls = await ok(supabase.from("api_gateway_calls").select("method").eq("debug_id", common.p_debug_id));
      expect(calls.map((c) => c.method).sort()).toEqual(
        provider === "github" ? ["archive_repo_and_lock", "create_repo", "sync_repo_permissions"] : []
      );
    });
  }
  for (const direct of [false, true]) {
    test(`${provider} ${direct ? "repository" : "assignment"} deletion preserves provider boundaries`, async () => {
      const f = await fixture(provider);
      const repo = await ok(repository(f, { git_provider: provider }));
      const result = direct
        ? await supabase.from("repositories").delete().eq("id", repo.id)
        : await supabase.rpc("delete_assignment_with_all_data", {
            p_assignment_id: f.assignment.id,
            p_class_id: f.course.id,
            p_enqueue_github_archives: true
          });
      expect(result.error).toBeNull();
      expect(await ok(reposFor(f.assignment.id))).toHaveLength(0);
      // A Forgejo repo is queued for forgejo-reconciler to archive, and never sent to GitHub.
      const archives = await ok(
        supabase.from("forgejo_repo_archives").select("repository").eq("class_id", f.course.id).is("archived_at", null)
      );
      expect(archives.map((a) => a.repository)).toEqual(provider === "forgejo" ? [repo.repository!.toLowerCase()] : []);
      const githubArchives = await ok(
        supabase
          .from("api_gateway_calls")
          .select("id")
          .eq("class_id", f.course.id)
          .eq("method", "archive_repo_and_lock")
      );
      expect(githubArchives).toHaveLength(provider === "github" && !direct ? 1 : 0);
      if (!direct) {
        const deleted = result.data as { github_repositories: unknown[]; forgejo_repositories: unknown[] };
        const target = [{ kind: "student", full_name: repo.repository!.toLowerCase() }];
        expect(deleted.forgejo_repositories).toEqual(provider === "forgejo" ? target : []);
        expect(deleted.github_repositories).toHaveLength(provider === "github" ? 1 : 0);
      }
    });
  }
  test(`${provider} fork sources stay provider-consistent`, async () => {
    const { course, assignment: source } = await fixture(provider);
    const target = await ok(createAssignment(course.id, provider));
    const other = provider === "github" ? "forgejo" : "github";
    const fork = { repo_mode: "fork_from_prior_assignment", source_assignment_id: source.id } as const;
    await ok(supabase.from("assignments").update(fork).eq("id", target.id));
    for (const id of [source.id, target.id]) {
      const result = await switchHost(id, other);
      expect(result.error?.code).toBe("23514");
      expect(result.error?.message).toContain("same repository host");
    }
    const incompatible = await ok(createAssignment(course.id, other));
    expect((await supabase.from("assignments").update(fork).eq("id", incompatible.id)).error?.code).toBe("23514");
  });
}
test("GitHub retries and reconciliation leave a Forgejo repository untouched", async () => {
  const f = await fixture("forgejo");
  const repo = await ok(
    repository(f, {
      git_provider: "forgejo",
      creation_attempts: 8,
      updated_at: new Date(Date.now() - 3 * 86400_000).toISOString()
    })
  );
  expect(await ok(supabase.rpc("enqueue_create_repo_for_repository", { p_repository_id: repo.id }))).toBeNull();
  await ok(supabase.rpc("reconcile_stuck_repo_creations"));
  expect(await ok(supabase.from("repositories").select("*").eq("id", repo.id).single())).toEqual(repo);
});
test("GitHub enqueue RPCs remain inaccessible to anonymous callers", async () => {
  const anon = createClient<Database>(
    process.env.SUPABASE_URL!,
    (process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)!,
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
  const result = await anon.rpc("enqueue_github_archive_repo", {
    p_class_id: -1,
    p_org: "e2e-ignore",
    p_repo: "must-not-enqueue"
  });
  expect(result.error?.code).toBe("42501");
});
for (const provider of ["github", "forgejo"] as const) {
  test(`deleting a ${provider} assignment outside the RPC queues only a Forgejo handout for archiving`, async () => {
    const { course, assignment } = await fixture(provider);
    const handout = `${provider === "forgejo" ? course.slug : "e2e-ignore"}/Handout-${crypto.randomUUID()}`;
    // Remove rubrics so their restrictive FK does not mask the assignment delete.
    await ok(
      supabase
        .from("assignments")
        .update({
          template_repo: handout,
          grading_rubric_id: null,
          self_review_rubric_id: null,
          meta_grading_rubric_id: null
        })
        .eq("id", assignment.id)
    );
    await ok(supabase.from("rubrics").delete().eq("class_id", course.id));
    // Class deletion still fails on either host: assignment_self_review_settings.class_id references
    // classes with NO ACTION while assignments.self_review_setting_id is NOT NULL. Both hosts fail
    // with 23503 now that the Forgejo-specific assignment delete guard is gone.
    expect((await supabase.from("classes").delete().eq("id", course.id)).error?.code).toBe("23503");
    expect(await ok(supabase.from("classes").select("id").eq("id", course.id))).toHaveLength(1);
    // Deleting the assignment outside the RPC fires its AFTER DELETE trigger with the course still present.
    //
    // Its autograder row is in the way, and so are the autograder's own children: creating an assignment
    // seeds a regression-test row, and `autograder_regression_test.autograder_id` references `autograder`
    // with NO ACTION, so deleting the autograder alone fails with 23503. The restrictive children are
    // whatever this reports, which is where this order comes from:
    //
    //   SELECT conrelid::regclass, confrelid::regclass, confdeltype FROM pg_constraint
    //   WHERE confrelid IN ('public.autograder'::regclass, 'public.assignments'::regclass)
    //     AND contype = 'f' AND confdeltype IN ('a', 'r');
    //
    // The rest of that list (submissions, groups, repositories, and so on) stays empty in this fixture,
    // so clearing the autograder subtree is enough to reach the assignment row.
    await ok(supabase.from("autograder_regression_test").delete().eq("autograder_id", assignment.id));
    await ok(supabase.from("autograder_commits").delete().eq("autograder_id", assignment.id));
    await ok(supabase.from("autograder").delete().eq("id", assignment.id));
    await ok(supabase.from("assignments").delete().eq("id", assignment.id));
    expect(await ok(supabase.from("assignments").select("id").eq("id", assignment.id))).toHaveLength(0);
    const archives = await ok(
      supabase.from("forgejo_repo_archives").select("repository").eq("class_id", course.id).is("archived_at", null)
    );
    expect(archives.map((a) => a.repository)).toEqual(provider === "forgejo" ? [handout.toLowerCase()] : []);
  });
}
for (const endpoint of ["assignment-create-all-repos", "github-repo-configure-webhook"]) {
  test(`${endpoint} rejects a Forgejo assignment`, async () => {
    const { course, assignment } = await fixture("forgejo");
    const instructor = await createUserInClass({ class_id: course.id, role: "instructor" });
    await ok(
      supabase
        .from("assignments")
        .update({ release_date: new Date(Date.now() - 60_000).toISOString(), template_repo: "e2e-ignore/staff" })
        .eq("id", assignment.id)
    );
    const { error } = await supabase.functions.invoke(endpoint, {
      headers: { Authorization: `Bearer ${await getAuthTokenForUser(instructor)}` },
      body: {
        courseId: course.id,
        assignmentId: assignment.id,
        class_id: course.id,
        assignment_id: assignment.id,
        new_repo: "e2e-ignore/staff",
        // github-repo-configure-webhook refuses only the handout for Forgejo; the grader is checked below.
        watch_type: "template_repo"
      }
    });
    expect(error?.context.status).toBe(400);
    expect(await error.context.text()).toContain("This assignment uses Forgejo");
    expect(await ok(reposFor(assignment.id))).toHaveLength(0);
  });
}

test("assignment-create-solution-repo reserves a Forgejo assignment's grader repo on GitHub", async () => {
  const { course, assignment } = await fixture("forgejo");
  const instructor = await createUserInClass({ class_id: course.id, role: "instructor" });
  // The fixture class is an e2e-ignore- class in pawtograder-playground, so the function stops before calling GitHub.
  const { data, error } = await supabase.functions.invoke("assignment-create-solution-repo", {
    headers: { Authorization: `Bearer ${await getAuthTokenForUser(instructor)}` },
    body: { class_id: course.id, assignment_id: assignment.id }
  });
  expect(error).toBeNull();
  expect(data).toMatchObject({ skipped: true });
  const saved = await ok(supabase.from("autograder").select("grader_repo").eq("id", assignment.id).single());
  expect(saved.grader_repo).toBe(`${course.github_org}/${course.slug}-solution-${assignment.slug}`);
});
test("assignment-sync-autograder-workflow takes the Forgejo path instead of refusing the assignment", async () => {
  // CI has no Forgejo settings, so the Forgejo path answers 503 instead of the GitHub refusal.
  const { course, assignment } = await fixture("forgejo");
  const instructor = await createUserInClass({ class_id: course.id, role: "instructor" });
  await ok(
    supabase
      .from("assignments")
      .update({ release_date: new Date(Date.now() - 60_000).toISOString(), template_repo: "e2e-ignore/staff" })
      .eq("id", assignment.id)
  );
  const { error } = await supabase.functions.invoke("assignment-sync-autograder-workflow", {
    headers: { Authorization: `Bearer ${await getAuthTokenForUser(instructor)}` },
    body: { class_id: course.id, assignment_id: assignment.id }
  });
  expect(error?.context.status).toBe(503);
  const body = await error.context.text();
  expect(body).toContain("Forgejo is not set up on this deployment");
  expect(body).not.toContain("This assignment uses Forgejo");
  expect(await ok(reposFor(assignment.id))).toHaveLength(0);
});
test("github-repo-configure-webhook reads a Forgejo assignment's grader repo, which stays on GitHub", async () => {
  const { course, assignment } = await fixture("forgejo");
  const instructor = await createUserInClass({ class_id: course.id, role: "instructor" });
  // A repository that doesn't exist: getting past the Forgejo refusal means failing to read it, with nothing written.
  const { error } = await supabase.functions.invoke("github-repo-configure-webhook", {
    headers: { Authorization: `Bearer ${await getAuthTokenForUser(instructor)}` },
    body: {
      assignment_id: assignment.id,
      new_repo: "pawtograder-e2e-missing/does-not-exist",
      watch_type: "grader_solution"
    }
  });
  expect(error, "reading a missing grader repo fails").toBeTruthy();
  expect(await error.context.text()).not.toContain("This assignment uses Forgejo");
  const saved = await ok(supabase.from("autograder").select("config").eq("id", assignment.id).single());
  expect(saved.config).toBeNull();
});
// assignment-create-handout-repo creates Forgejo handouts (#1253). This lane runs no Forgejo, so only its
// refusals are checked here. The Forgejo calls are unit-tested in ForgejoWrapper.test.ts.
for (const [repoMode, status, message] of [
  ["template_with_student_forks", 400, "Forgejo assignments can only use a template handout"],
  ["template_only_staff", 503, "Forgejo is not set up on this deployment"]
] as const) {
  test(`assignment-create-handout-repo refuses a Forgejo ${repoMode} assignment it can't set up`, async () => {
    const { course, assignment } = await fixture("forgejo");
    const instructor = await createUserInClass({ class_id: course.id, role: "instructor" });
    await ok(supabase.from("assignments").update({ repo_mode: repoMode }).eq("id", assignment.id));
    const { error } = await supabase.functions.invoke("assignment-create-handout-repo", {
      headers: { Authorization: `Bearer ${await getAuthTokenForUser(instructor)}` },
      body: { class_id: course.id, assignment_id: assignment.id }
    });
    expect(error?.context.status).toBe(status);
    expect(await error.context.text()).toContain(message);
    const saved = await ok(supabase.from("assignments").select("template_repo").eq("id", assignment.id).single());
    expect(saved.template_repo).toBeNull();
  });
}
