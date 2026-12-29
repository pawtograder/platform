/** #1282: the kinds the form offers, what each one writes, and the plan the side panel shows. */
import {
  assertAssignmentRepoSource,
  assignmentColumnsToWrite,
  AssignmentConfigurationError,
  buildAssignmentCreatePayload,
  releasesWithoutHandout,
  resolveAssignmentFormCapabilities,
  type AssignmentFormCapabilityInput
} from "@/lib/assignmentFormMatrix";
import {
  branchRulesSummary,
  buildAssignmentPlan,
  dueDateChange,
  gradingOptionsSummary,
  lateWorkSummary,
  selfEvaluationSummary
} from "@/lib/assignmentFormPlan";
import {
  ASSIGNMENT_KINDS,
  assignmentKindOf,
  assignmentKindUnavailableReason,
  columnsForAssignmentKind,
  type AssignmentKind,
  type AssignmentKindColumns
} from "@/lib/assignmentKinds";

const TZ = "America/New_York";
const KINDS = ASSIGNMENT_KINDS.map((k) => k.kind);

function capabilitiesFor(columns: AssignmentKindColumns, extra: Partial<AssignmentFormCapabilityInput> = {}) {
  return resolveAssignmentFormCapabilities({
    mode: "create",
    assignmentType: columns.assignment_type,
    repoMode: columns.repo_mode,
    submissionMode: columns.submission_mode,
    groupConfig: "individual",
    hasAutograder: true,
    ...extra
  });
}

describe("assignment kinds", () => {
  test.each(KINDS)("choosing %s produces columns that read back as the same kind", (kind) => {
    for (const from of KINDS) {
      const before = columnsForAssignmentKind(from, {});
      expect(assignmentKindOf({ ...before, ...columnsForAssignmentKind(kind, before) })).toBe(kind);
    }
  });

  test("nothing is chosen until the instructor chooses", () => {
    expect(assignmentKindOf({})).toBeNull();
    // A code assignment without a repo_mode must not read as "Code from a handout".
    expect(assignmentKindOf({ assignment_type: "code" })).toBeNull();
  });

  test.each([
    ["handout", "code", "template_only_staff", "push"],
    ["prior", "code", "fork_from_prior_assignment", "push"],
    ["pull_request", "code", "template_with_student_forks", "pr"],
    ["upload", "code", "none", "push"],
    ["nothing", "code", "no_submission", "push"],
    ["quiz", "quiz", "none", "push"],
    ["exam", "exam", "none", "push"],
    ["survey", "survey", "none", "push"]
  ] as [AssignmentKind, string, string, string][])(
    "%s is saved as %s / %s / %s",
    (kind, assignment_type, repo_mode, submission_mode) => {
      const formValues = {
        ...columnsForAssignmentKind(kind, {}),
        title: "T",
        slug: "t",
        group_config: "groups",
        source_assignment_id: 7
      };
      const { assignmentPayload } = buildAssignmentCreatePayload({
        values: { release_date: "2099-01-01T00:00Z", due_date: "2099-01-02T00:00Z" },
        formValues,
        classId: 1,
        cloudWorkspacesOn: false
      });
      expect(assignmentPayload).toMatchObject({ assignment_type, repo_mode, submission_mode });
    }
  );

  test("keeps a handout that students can see when the kind is picked again", () => {
    expect(
      columnsForAssignmentKind("handout", { assignment_type: "code", repo_mode: "template_with_student_forks" })
    ).toMatchObject({ repo_mode: "template_with_student_forks", submission_mode: "push" });
  });

  test("switching to a quiz leaves the repository choice for switching back", () => {
    expect(columnsForAssignmentKind("quiz", {})).toEqual({ assignment_type: "quiz" });
  });
});

describe("assertAssignmentRepoSource", () => {
  test("refuses a code assignment whose kind was never chosen", () => {
    expect(() => assertAssignmentRepoSource({ assignment_type: "code" })).toThrow(AssignmentConfigurationError);
    expect(() =>
      buildAssignmentCreatePayload({ values: {}, formValues: { title: "T" }, classId: 1, cloudWorkspacesOn: false })
    ).toThrow(/Choose what students will turn in/);
  });
  test("refuses continuing a prior assignment without naming one", () => {
    expect(() =>
      assertAssignmentRepoSource({ assignment_type: "code", repo_mode: "fork_from_prior_assignment" })
    ).toThrow(/Choose the prior assignment/);
  });
  test("accepts everything that needs no source", () => {
    expect(() => assertAssignmentRepoSource({ assignment_type: "quiz" })).not.toThrow();
    expect(() => assertAssignmentRepoSource({ assignment_type: "code", repo_mode: "no_submission" })).not.toThrow();
  });
});

describe("assignmentKindUnavailableReason", () => {
  const reason = (
    kind: AssignmentKind,
    current: AssignmentKindColumns,
    over: Partial<Parameters<typeof assignmentKindUnavailableReason>[0]> & {
      edit?: boolean;
      submissions?: boolean;
    } = {}
  ) => {
    const { edit, submissions, ...rest } = over;
    return assignmentKindUnavailableReason({
      kind,
      current,
      capabilities: capabilitiesFor(current, {
        mode: edit ? "edit" : "create",
        hasSubmissions: submissions,
        submissionLockStatus: "loaded"
      }),
      provider: "github",
      saved: undefined,
      examsEnabled: true,
      released: false,
      githubOrg: "org",
      handoutSetupState: undefined,
      ...rest
    });
  };
  const handout = columnsForAssignmentKind("handout", {});
  const nothing = columnsForAssignmentKind("nothing", {});

  test("a new assignment can be any kind", () => {
    for (const kind of KINDS) expect(reason(kind, {})).toBeNull();
  });
  test("paper exams need the course setting", () => {
    expect(reason("exam", {}, { examsEnabled: false })).toMatch(/Feature flags/);
    expect(reason("quiz", {}, { examsEnabled: false })).toBeNull();
  });
  test("Forgejo can't fork or take pull requests", () => {
    expect(reason("prior", {}, { provider: "forgejo" })).toBeTruthy();
    expect(reason("pull_request", {}, { provider: "forgejo" })).toBeTruthy();
    expect(reason("handout", {}, { provider: "forgejo" })).toBeNull();
  });
  test("on edit, code kinds can switch but not become a quiz", () => {
    expect(reason("nothing", handout, { edit: true })).toBeNull();
    expect(reason("quiz", handout, { edit: true })).toMatch(/new assignment/);
  });
  test("submissions lock the kind", () => {
    expect(reason("nothing", handout, { edit: true, submissions: true })).toBeTruthy();
    expect(reason("handout", handout, { edit: true, submissions: true })).toBeNull();
  });
  test("without a GitHub organization, a released assignment can't start creating repositories", () => {
    // No job would create the handout.
    const saved = { repo_mode: "no_submission", template_repo: null };
    const over = { edit: true, saved, githubOrg: null };
    expect(reason("handout", nothing, { ...over, released: true })).toMatch(/release date/);
    expect(reason("handout", nothing, { ...over, released: false })).toBeNull();
    expect(reason("upload", nothing, { ...over, released: true })).toBeNull();
    // Continuing a prior assignment brings its own source, and a saved handout is enough on its own.
    expect(reason("prior", nothing, { ...over, released: true })).toBeNull();
    expect(
      reason("handout", nothing, { ...over, saved: { ...saved, template_repo: "org/h" }, released: true })
    ).toBeNull();
  });
  test("a released assignment without repositories can switch to a handout that follows the save", () => {
    for (const [repo_mode, from] of [
      ["none", columnsForAssignmentKind("upload", {})],
      ["no_submission", nothing]
    ] as const) {
      const saved = { repo_mode, template_repo: null, skip_repo_setup: false };
      // GitHub: the same update queues the handout job.
      expect(reason("handout", from, { edit: true, saved, released: true })).toBeNull();
      expect(reason("pull_request", from, { edit: true, saved, released: true })).toBeNull();
      // Forgejo: the Retry button creates the handout.
      const forgejo = {
        edit: true,
        saved: { ...saved, git_provider: "forgejo" },
        provider: "forgejo",
        githubOrg: null
      };
      expect(reason("handout", from, { ...forgejo, released: true })).toBeNull();
    }
  });
  test("still refuses the switch when nothing would create the handout", () => {
    const saved = { repo_mode: "no_submission", template_repo: null, skip_repo_setup: false };
    const over = { edit: true, saved, released: true };
    expect(reason("handout", nothing, { ...over, saved: { ...saved, skip_repo_setup: true } })).toMatch(/release date/);
    expect(reason("handout", nothing, { ...over, githubOrg: "" })).toMatch(/release date/);
    // The repository-mode trigger skips a handout row that is already ready, so no job is queued.
    expect(reason("handout", nothing, { ...over, handoutSetupState: "ready" })).toMatch(/release date/);
    const forgejo = { ...over, saved: { ...saved, git_provider: "forgejo" }, provider: "forgejo" };
    expect(reason("handout", nothing, { ...forgejo, handoutSetupState: "ready" })).toMatch(/release date/);
    // Only from no repositories: a switch from continuing a prior assignment queues no handout.
    const prior = { repo_mode: "fork_from_prior_assignment", source_assignment_id: 1, template_repo: null };
    expect(reason("handout", columnsForAssignmentKind("prior", {}), { ...over, saved: prior })).toMatch(/release date/);
  });
});

describe("an assignment that already has a handout", () => {
  const reason = (kind: AssignmentKind, current: AssignmentKindColumns, saved: Record<string, unknown>) =>
    assignmentKindUnavailableReason({
      kind,
      current,
      capabilities: capabilitiesFor(current, { mode: "edit", submissionLockStatus: "loaded", saved }),
      provider: "github",
      saved,
      examsEnabled: true,
      released: false,
      githubOrg: "org",
      handoutSetupState: undefined
    });
  const handout = { ...columnsForAssignmentKind("handout", {}), template_repo: "org/h" };
  const prior = { ...columnsForAssignmentKind("prior", {}), template_repo: "org/h", source_assignment_id: 1 };

  test("can't swap its handout for a prior assignment's, or the reverse", () => {
    expect(reason("prior", handout, handout)).toMatch(/already has a handout/);
    expect(reason("handout", prior, prior)).toMatch(/already has a handout/);
    expect(reason("pull_request", prior, prior)).toMatch(/already has a handout/);
    // Decided by what is saved, not by what is picked at the moment.
    expect(reason("prior", columnsForAssignmentKind("upload", {}), handout)).toMatch(/already has a handout/);
    expect(reason("prior", columnsForAssignmentKind("upload", {}), prior)).toBeNull();
  });
  test("can still change to kinds that use the same handout, or none", () => {
    expect(reason("pull_request", handout, handout)).toBeNull();
    expect(reason("nothing", prior, prior)).toBeNull();
  });
  test("a blank handout name counts as none, as it does in the database", () => {
    expect(reason("prior", handout, { ...handout, template_repo: "  " })).toBeNull();
  });
});

describe("releasesWithoutHandout", () => {
  const now = new Date("2027-01-10T00:00:00Z");
  const past = "2027-01-01T00:00:00Z";
  const future = "2027-02-01T00:00:00Z";
  type Context = Pick<Parameters<typeof releasesWithoutHandout>[0], "provider" | "githubOrg" | "handoutSetupState">;
  const GITHUB: Context = { provider: "github", githubOrg: "org", handoutSetupState: undefined };
  const FORGEJO: Context = { provider: "forgejo", githubOrg: null, handoutSetupState: undefined };
  const check = (saved: Record<string, unknown>, repoMode: string, release: string, context: Context = GITHUB) =>
    releasesWithoutHandout({ saved, assignmentType: "code", repoMode, ...context, release: new Date(release), now });
  const HANDOUT = "template_only_staff";
  const FORKS = "template_with_student_forks";

  test("refuses only a save that newly leaves a released assignment without a handout", () => {
    expect(check({ repo_mode: HANDOUT, template_repo: null, release_date: future }, HANDOUT, past)).toBe(true);
    expect(check({ repo_mode: HANDOUT, template_repo: " ", release_date: future }, HANDOUT, past)).toBe(true);
  });
  test("refuses a switch from no repositories when nothing would create the handout", () => {
    const saved = { repo_mode: "none", template_repo: null, release_date: past, skip_repo_setup: false };
    expect(check({ ...saved, skip_repo_setup: true }, HANDOUT, past)).toBe(true);
    expect(check(saved, HANDOUT, past, { ...GITHUB, githubOrg: null })).toBe(true);
    expect(check(saved, HANDOUT, past, { ...GITHUB, githubOrg: "" })).toBe(true);
    // The repository-mode trigger skips a handout row that is already ready, so no job is queued.
    expect(check(saved, HANDOUT, past, { ...GITHUB, handoutSetupState: "ready" })).toBe(true);
    // Forgejo only creates a handout for a fresh copy.
    expect(check(saved, FORKS, past, FORGEJO)).toBe(true);
    expect(check(saved, HANDOUT, past, { ...FORGEJO, handoutSetupState: "ready" })).toBe(true);
    // A switch from continuing a prior assignment queues no handout.
    const prior = { repo_mode: "fork_from_prior_assignment", source_assignment_id: 1, template_repo: null };
    expect(check({ ...prior, release_date: past }, HANDOUT, past)).toBe(true);
  });
  test("allows everything the database allows", () => {
    expect(check({ repo_mode: HANDOUT, template_repo: null, release_date: past }, HANDOUT, past)).toBe(false);
    expect(check({ repo_mode: HANDOUT, template_repo: null, release_date: null }, HANDOUT, past)).toBe(false);
    expect(check({ repo_mode: HANDOUT, template_repo: "org/h", release_date: future }, HANDOUT, past)).toBe(false);
    expect(check({ repo_mode: HANDOUT, template_repo: null, release_date: future }, HANDOUT, future)).toBe(false);
    expect(check({ repo_mode: "none", template_repo: null, release_date: past }, "no_submission", past)).toBe(false);
    for (const repo_mode of ["none", "no_submission"]) {
      const saved = { repo_mode, template_repo: null, release_date: past, skip_repo_setup: false };
      // On GitHub the same update queues the handout job.
      expect(check(saved, HANDOUT, past)).toBe(false);
      expect(check(saved, FORKS, past)).toBe(false);
      expect(check(saved, HANDOUT, past, { ...GITHUB, handoutSetupState: "failed" })).toBe(false);
      // On Forgejo the Retry button creates it.
      expect(check(saved, HANDOUT, past, FORGEJO)).toBe(false);
    }
  });
});

describe("assignmentColumnsToWrite", () => {
  const loaded = { title: "T", template_repo: null, latest_template_sha: "a", upstream_repo: null };
  test("leaves out server-managed columns this save didn't change", () => {
    expect(assignmentColumnsToWrite({ ...loaded, title: "New", repo_mode: "template_only_staff" }, loaded)).toEqual({
      title: "New",
      repo_mode: "template_only_staff"
    });
  });
  test("writes them when the save changes them, or detaches the handout", () => {
    expect(assignmentColumnsToWrite({ ...loaded, upstream_repo: "org/h" }, loaded)).toMatchObject({
      upstream_repo: "org/h"
    });
    expect(assignmentColumnsToWrite({ ...loaded, repo_mode: "none" }, loaded)).toMatchObject({ template_repo: null });
  });
});

describe("buildAssignmentPlan", () => {
  const values = {
    slug: "hw4",
    total_points: 100,
    release_date: "2027-01-25T09:00",
    due_date: "2027-02-05T23:59",
    max_late_tokens: 2
  };
  const plan = (kind: AssignmentKind, extra: Partial<AssignmentFormCapabilityInput> = {}, v = {}, course = {}) =>
    buildAssignmentPlan({
      kind,
      capabilities: capabilitiesFor(columnsForAssignmentKind(kind, {}), extra),
      values: { ...values, ...v },
      timeZone: TZ,
      courseSlug: "cs200",
      studentCount: 142,
      createsSolutionRepo: true,
      ...course
    });
  const text = (p: ReturnType<typeof plan>) => p.steps.flatMap((s) => s.items).join("\n");

  test("names the repositories the way they are really created", () => {
    const p = plan("handout");
    expect(p.steps[0]).toMatchObject({
      when: "When you save",
      items: ["Creates cs200-handout-hw4", "Creates cs200-solution-hw4", "Adds a gradebook column worth 100 points"]
    });
    expect(p.steps[1].when).toMatch(/Mon, Jan 25.*9:00/);
    expect(p.steps[1].items).toContain("Creates 142 student repositories");
    expect(p.steps[2].items).toEqual(["Submissions close", "Up to 2 days later with late tokens"]);
  });

  test("doesn't promise a repository for every student when they continue earlier work", () => {
    expect(text(plan("prior"))).toMatch(/Creates a repository for each student with earlier work to continue/);
    expect(text(plan("prior", { groupConfig: "groups" }))).toMatch(/for each group with earlier work/);
    expect(text(plan("prior"))).not.toMatch(/142/);
  });

  test("promises no repositories in a course with no GitHub organization, and says what to do", () => {
    const p = plan("handout", {}, {}, { missingGitHubOrg: true });
    expect(text(p)).not.toMatch(/Creates/);
    expect(p.todo[0]).toMatch(/GitHub organization/);
    expect(plan("upload", {}, {}, { missingGitHubOrg: true }).todo.join()).not.toMatch(/GitHub/);
  });

  test("lab-based due dates: the date only decides which lab meeting counts", () => {
    const p = plan("handout", { withLabDueDate: true }, { minutes_due_after_lab: 60 });
    expect(p.steps[2].items[0]).toMatch(/last lab before this/);
  });

  test("groups only: says that no repositories are created", () => {
    const p = plan("nothing", { groupConfig: "groups" }, { allow_student_formed_groups: true });
    expect(text(p)).not.toMatch(/repositor/i);
    expect(text(p)).toMatch(/Students can form groups/);
    expect(p.notIncluded.join()).toMatch(/No repositories are created, even when groups are published/);
  });

  test.each(["upload", "quiz", "exam", "survey"] as const)("%s never mentions creating a repository", (kind) => {
    expect(text(plan(kind))).not.toMatch(/Creates .*repositor/i);
  });

  test("orders dates, and puts missing ones where they belong", () => {
    const p = plan("handout", { groupConfig: "groups" }, { group_formation_deadline: "2027-01-28T12:00" });
    expect(p.steps.map((s) => s.id)).toEqual(["save", "release", "groups", "due"]);
    const undated = plan("handout", {}, { release_date: null, due_date: null });
    expect(undated.steps.map((s) => s.when)).toEqual(["When you save", "On the release date", "On the due date"]);
  });

  test("a stored date with an offset reads in the course time zone", () => {
    const p = plan("handout", {}, { release_date: "2027-01-25T14:00:00+00:00" });
    expect(p.steps[1].when).toMatch(/9:00/);
  });
});

describe("one-line summaries", () => {
  const caps = capabilitiesFor(columnsForAssignmentKind("handout", {}));
  test("late work", () => {
    expect(lateWorkSummary({ max_late_tokens: 0 }, caps)).toBe("No late tokens.");
    expect(lateWorkSummary({ max_late_tokens: 1, require_tokens_before_due_date: false }, caps)).toBe(
      "Up to 1 late token, applied automatically."
    );
  });
  test("branch rules", () => {
    expect(branchRulesSummary({ protect_require_pull_request: true, protect_required_reviewers: 2 }, false)).toBe(
      "Force pushes blocked. Pull requests required, with 2 reviews."
    );
  });
  test("self-evaluation says when it is still loading instead of saying it is off", () => {
    expect(selfEvaluationSummary({}, caps, false)).toBe("Loading…");
    expect(selfEvaluationSummary({}, caps, true)).toBe("Off.");
  });
  test("grading options leave out what the kind doesn't have", () => {
    const quiz = capabilitiesFor({ assignment_type: "quiz" });
    expect(gradingOptionsSummary({}, quiz, TZ)).toBe("Grader names shown. No regrade deadline.");
  });
});

describe("dueDateChange", () => {
  test("describes the move, across a form value and a stored value", () => {
    expect(dueDateChange("2027-02-06T04:59:00+00:00", "2027-02-07T23:59", TZ)).toMatchObject({
      title: "The due date moves 2 days later"
    });
    expect(dueDateChange("2027-02-06T04:59:00+00:00", "2027-02-05T21:59", TZ)?.title).toBe(
      "The due date moves 2 hours earlier"
    );
  });
  test("is silent when nothing changed, including seconds the input can't show", () => {
    expect(dueDateChange("2027-02-06T04:59:00+00:00", "2027-02-05T23:59", TZ)).toBeNull();
    expect(dueDateChange("2027-02-06T04:59:20+00:00", "2027-02-05T23:59", TZ)).toBeNull();
  });
});
