import {
  buildRepoReadinessItems,
  getAssignmentLifecycleStatus,
  isRepoSetupRetryable,
  shortRepoName,
  summarizeRepoReadiness,
  type RepoSetupChecks,
  type RepoSetupRowLike
} from "@/lib/assignmentRepoReadiness";

function makeChecks(overrides: Partial<RepoSetupChecks> = {}): RepoSetupChecks {
  return {
    repo_mode: "new_template",
    git_provider: "github",
    has_autograder: true,
    release_date: "2026-01-01T00:00:00Z",
    template_repo: "org/cs101-hw1-handout",
    latest_template_sha: "abc1234",
    workflow_sha_set: true,
    grader_repo: "org/cs101-hw1-solution",
    config_present: true,
    graded_parts_count: 3,
    latest_autograder_sha: "def5678",
    handout_hashes_seeded: true,
    ...overrides
  };
}

function makeRow(kind: "handout" | "solution", overrides: Partial<RepoSetupRowLike> = {}): RepoSetupRowLike {
  return {
    kind,
    state: "ready",
    repo_full_name: kind === "handout" ? "org/cs101-hw1-handout" : "org/cs101-hw1-solution",
    last_error: null,
    attempts: 1,
    failures: 0,
    ...overrides
  };
}

describe("getAssignmentLifecycleStatus", () => {
  const now = new Date("2026-05-10T12:00:00Z").getTime();

  it("marks future release dates as Scheduled", () => {
    expect(
      getAssignmentLifecycleStatus({ release_date: "2026-05-12T00:00:00Z", due_date: "2026-05-20T00:00:00Z" }, now)
    ).toEqual({ state: "scheduled", label: "Scheduled", colorPalette: "blue" });
  });

  it("marks released, non-expired assignments as Open", () => {
    expect(
      getAssignmentLifecycleStatus({ release_date: "2026-05-01T00:00:00Z", due_date: "2026-05-20T00:00:00Z" }, now)
    ).toEqual({ state: "open", label: "Open", colorPalette: "green" });
  });

  it("marks expired assignments as Past due", () => {
    expect(
      getAssignmentLifecycleStatus({ release_date: "2026-05-01T00:00:00Z", due_date: "2026-05-09T23:59:00Z" }, now)
    ).toEqual({ state: "past_due", label: "Past due", colorPalette: "gray" });
  });
});

describe("shortRepoName", () => {
  it("strips org prefix while keeping the repo name", () => {
    expect(shortRepoName("pawtograder-org/cs2500-hw3-handout")).toBe("cs2500-hw3-handout");
  });

  it("returns unchanged when there is no slash", () => {
    expect(shortRepoName("standalone-repo")).toBe("standalone-repo");
  });
});

describe("buildRepoReadinessItems", () => {
  it("returns all 7 required checks for GitHub autograded assignments", () => {
    const items = buildRepoReadinessItems({
      checks: makeChecks(),
      hasAutograder: true,
      isForgejo: false
    });
    expect(items).toHaveLength(7);
    expect(items.every((i) => i.required && i.ok)).toBe(true);
  });

  it("returns only 2 handout checks when hasAutograder is false", () => {
    const items = buildRepoReadinessItems({
      checks: makeChecks({ has_autograder: false }),
      hasAutograder: false,
      isForgejo: false
    });
    expect(items.map((i) => i.id)).toEqual(["template_repo", "latest_template_sha"]);
  });

  it("omits handout_hashes_seeded and marks workflow_sha_set non-required on Forgejo", () => {
    const items = buildRepoReadinessItems({
      checks: makeChecks({ git_provider: "forgejo", workflow_sha_set: false, handout_hashes_seeded: false }),
      hasAutograder: true,
      isForgejo: true
    });
    expect(items.some((i) => i.id === "handout_hashes_seeded")).toBe(false);
    const workflowItem = items.find((i) => i.id === "workflow_sha_set");
    expect(workflowItem?.required).toBe(false);
    expect(workflowItem?.pending).toBe(true);
  });
});

describe("summarizeRepoReadiness", () => {
  it("returns applicable=false for no-repo assignment modes", () => {
    const summary = summarizeRepoReadiness({
      rows: {},
      checks: null,
      repoMode: "none",
      hasAutograder: false,
      isForgejo: false,
      hasTemplateRepo: false
    });
    expect(summary.applicable).toBe(false);
  });

  it("reports Ready for students with zero issueMessage when all checks pass", () => {
    const summary = summarizeRepoReadiness({
      rows: { handout: makeRow("handout"), solution: makeRow("solution") },
      checks: makeChecks(),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true
    });
    expect(summary.tone).toBe("ready");
    expect(summary.label).toBe("Ready for students");
    expect(summary.passedCount).toBe(7);
    expect(summary.totalCount).toBe(7);
    expect(summary.issueMessage).toBeNull();
    expect(summary.retryableKinds).toEqual([]);
  });

  it("reports Ready for students on healthy Forgejo assignments even without workflow_sha_set", () => {
    const summary = summarizeRepoReadiness({
      rows: { handout: makeRow("handout"), solution: makeRow("solution") },
      checks: makeChecks({ git_provider: "forgejo", workflow_sha_set: false, handout_hashes_seeded: false }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: true,
      hasTemplateRepo: true
    });
    expect(summary.tone).toBe("ready");
    expect(summary.passedCount).toBe(5);
    expect(summary.totalCount).toBe(5);
    expect(summary.issueMessage).toBeNull();
  });

  it("reports error and retryable kind when a blocking repository failed", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout"),
        solution: makeRow("solution", { state: "failed", repo_full_name: null, last_error: "GitHub 500" })
      },
      checks: makeChecks({ grader_repo: null, config_present: false, latest_autograder_sha: null }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true
    });
    expect(summary.tone).toBe("error");
    expect(summary.label).toBe("Setup failed");
    expect(summary.retryableKinds).toEqual(["solution"]);
    expect(summary.issueMessage).toContain("solution");
  });

  it("ignores failed solution row when hasAutograder is false", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout"),
        solution: makeRow("solution", { state: "failed", repo_full_name: null, last_error: "unused" })
      },
      checks: makeChecks({ has_autograder: false, grader_repo: null }),
      repoMode: "new_template",
      hasAutograder: false,
      isForgejo: false,
      hasTemplateRepo: true
    });
    expect(summary.tone).toBe("ready");
    expect(summary.passedCount).toBe(2);
    expect(summary.totalCount).toBe(2);
  });

  it("reports warning when pawtograder.yml has zero graded parts", () => {
    const summary = summarizeRepoReadiness({
      rows: { handout: makeRow("handout"), solution: makeRow("solution") },
      checks: makeChecks({ graded_parts_count: 0 }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true
    });
    expect(summary.tone).toBe("warning");
    expect(summary.label).toBe("No graded parts");
    expect(summary.missingGradedParts).toBe(true);
    expect(summary.issueMessage).toContain("no graded parts");
  });

  it("reports info while repositories are actively queued or creating", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout", { state: "in_progress", repo_full_name: null }),
        solution: makeRow("solution", { state: "queued", repo_full_name: null })
      },
      checks: null,
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: false
    });
    expect(summary.tone).toBe("info");
    expect(summary.label).toBe("Setting up…");
  });

  it("reports warning when retrying after an error", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout", { state: "queued", repo_full_name: null, last_error: "rate limit" }),
        solution: makeRow("solution")
      },
      checks: null,
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: false
    });
    expect(summary.tone).toBe("warning");
    expect(summary.label).toBe("Retrying setup");
  });

  it("marks missing Forgejo handout as error and retryable", () => {
    const summary = summarizeRepoReadiness({
      rows: { solution: makeRow("solution") },
      checks: makeChecks({ git_provider: "forgejo", template_repo: null, latest_template_sha: null }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: true,
      hasTemplateRepo: false
    });
    expect(summary.tone).toBe("error");
    expect(summary.retryableKinds).toEqual(["handout"]);
    expect(isRepoSetupRetryable({ kind: "handout", row: undefined, missingForgejoHandout: true })).toBe(true);
  });
});
