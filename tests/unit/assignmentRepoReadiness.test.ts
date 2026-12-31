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
  const now = new Date("2026-05-10T12:00:00Z").getTime();

  it("returns applicable=false for no-repo assignment modes", () => {
    const summary = summarizeRepoReadiness({
      rows: {},
      checks: null,
      repoMode: "none",
      hasAutograder: false,
      isForgejo: false,
      hasTemplateRepo: false,
      nowMs: now
    });
    expect(summary.applicable).toBe(false);
  });

  it("reports Ready for students with zero inline banner when all checks pass", () => {
    const summary = summarizeRepoReadiness({
      rows: { handout: makeRow("handout"), solution: makeRow("solution") },
      checks: makeChecks(),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("ready");
    expect(summary.label).toBe("Ready for students");
    expect(summary.passedCount).toBe(7);
    expect(summary.totalCount).toBe(7);
    expect(summary.showInlineBanner).toBe(false);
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
      hasTemplateRepo: true,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("ready");
    expect(summary.passedCount).toBe(5);
    expect(summary.totalCount).toBe(5);
    expect(summary.showInlineBanner).toBe(false);
  });

  it("escalates pending/in_progress repos to error with consequences once released", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout", { state: "in_progress", repo_full_name: null }),
        solution: makeRow("solution", { state: "queued", repo_full_name: null })
      },
      checks: null,
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: false,
      releaseDate: "2026-05-09T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("error");
    expect(summary.label).toBe("Setup not ready");
    expect(summary.showInlineBanner).toBe(true);
    expect(summary.issueTitle).toContain("student repositories have not been created");
    expect(summary.issueTitle).toContain("student submissions cannot be graded");
  });

  it("escalates queued/retrying repos to error once released", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout"),
        solution: makeRow("solution", { state: "queued", repo_full_name: null, last_error: "rate limit" })
      },
      checks: null,
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true,
      releaseDate: "2026-05-09T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("error");
    expect(summary.label).toBe("Retrying setup");
    expect(summary.issueTitle).toContain("student submissions cannot be graded");
  });

  it("escalates pending repos to warning when release is within 24 hours", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout", { state: "in_progress", repo_full_name: null }),
        solution: makeRow("solution")
      },
      checks: null,
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: false,
      releaseDate: "2026-05-11T06:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("warning");
    expect(summary.showInlineBanner).toBe(true);
    expect(summary.issueTitle).toContain("student repositories cannot be created at release");
  });

  it("reports info when pending repos are more than 24 hours ahead of release", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout", { state: "in_progress", repo_full_name: null }),
        solution: makeRow("solution", { state: "queued", repo_full_name: null })
      },
      checks: null,
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: false,
      releaseDate: "2026-05-15T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("info");
    expect(summary.label).toBe("Setting up…");
    expect(summary.showInlineBanner).toBe(true);
  });

  it("reports warning when retrying after an error ahead of release", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout", { state: "queued", repo_full_name: null, last_error: "rate limit" }),
        solution: makeRow("solution")
      },
      checks: null,
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: false,
      releaseDate: "2026-05-15T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("warning");
    expect(summary.label).toBe("Retrying setup");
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
      hasTemplateRepo: true,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("error");
    expect(summary.label).toBe("Setup failed");
    expect(summary.retryableKinds).toEqual(["solution"]);
    expect(summary.issueTitle).toContain("solution repository");
  });

  it("treats skipped Forgejo assignments without template_repo as Setup skipped, not Setup failed", () => {
    const summary = summarizeRepoReadiness({
      rows: {
        handout: makeRow("handout", { state: "skipped", repo_full_name: null, last_error: "Skipped by --skip-repos" }),
        solution: makeRow("solution", { state: "skipped", repo_full_name: null, last_error: "Skipped by --skip-repos" })
      },
      checks: makeChecks({ git_provider: "forgejo", template_repo: null, grader_repo: null }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: true,
      hasTemplateRepo: false,
      releaseDate: "2026-05-15T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("warning");
    expect(summary.label).toBe("Setup skipped");
    expect(summary.retryableKinds).toEqual(["handout", "solution"]);
  });

  it("marks missing non-skipped Forgejo handout as error and retryable", () => {
    const summary = summarizeRepoReadiness({
      rows: { solution: makeRow("solution") },
      checks: makeChecks({ git_provider: "forgejo", template_repo: null, latest_template_sha: null }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: true,
      hasTemplateRepo: false,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("error");
    expect(summary.retryableKinds).toEqual(["handout"]);
    expect(isRepoSetupRetryable({ kind: "handout", row: undefined, missingHandout: true })).toBe(true);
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
      hasTemplateRepo: true,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("ready");
    expect(summary.passedCount).toBe(2);
    expect(summary.totalCount).toBe(2);
  });

  it("resolves out of loading into Readiness unavailable when checks RPC errors", () => {
    const summary = summarizeRepoReadiness({
      rows: { handout: makeRow("handout"), solution: makeRow("solution") },
      checks: null,
      checksError: "RPC timeout",
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("warning");
    expect(summary.label).toBe("Readiness unavailable");
    expect(summary.checksLoadFailed).toBe(true);
    expect(summary.showInlineBanner).toBe(true);
  });

  it("keeps historical missing checks (e.g. handout_hashes_seeded=false) on the pill without a permanent Home banner", () => {
    const summary = summarizeRepoReadiness({
      rows: { handout: makeRow("handout"), solution: makeRow("solution") },
      checks: makeChecks({ handout_hashes_seeded: false }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("warning");
    expect(summary.label).toBe("Setup incomplete");
    expect(summary.showInlineBanner).toBe(false);
    expect(summary.issueMessage).toContain("not complete");
    expect(summary.issueMessage).not.toContain("still pending");
  });

  it("reports warning banner when pawtograder.yml has zero graded parts", () => {
    const summary = summarizeRepoReadiness({
      rows: { handout: makeRow("handout"), solution: makeRow("solution") },
      checks: makeChecks({ graded_parts_count: 0 }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now
    });
    expect(summary.tone).toBe("warning");
    expect(summary.label).toBe("No graded parts");
    expect(summary.missingGradedParts).toBe(true);
    expect(summary.showInlineBanner).toBe(true);
    expect(summary.issueMessage).toContain("no graded parts");
  });
});

describe("an assignment that creates repositories without a handout (#1282)", () => {
  const summarize = (over: Partial<Parameters<typeof summarizeRepoReadiness>[0]> = {}) =>
    summarizeRepoReadiness({
      rows: {},
      rowsLoaded: true,
      checks: makeChecks({ template_repo: null }),
      repoMode: "template_only_staff",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: false,
      releaseDate: "2026-01-01T00:00:00Z",
      ...over
    });

  it("is flagged on Assignment Home, with a way to create the handout", () => {
    expect(summarize()).toMatchObject({
      tone: "error",
      label: "No handout",
      showInlineBanner: true,
      retryableKinds: ["handout"]
    });
  });

  it("is not flagged before the setup rows load, or when setup has a row of its own", () => {
    expect(summarize({ rowsLoaded: false }).label).not.toBe("No handout");
    expect(
      summarize({ rows: { handout: makeRow("handout", { state: "queued", repo_full_name: null }) } }).label
    ).not.toBe("No handout");
  });

  it("is not flagged when repositories come from a prior assignment", () => {
    expect(summarize({ repoMode: "fork_from_prior_assignment" }).label).not.toBe("No handout");
  });
});

describe("an autograded assignment whose autograder is not set up (#1288)", () => {
  const now = new Date("2026-05-10T12:00:00Z").getTime();
  const summarize = (over: Partial<Parameters<typeof summarizeRepoReadiness>[0]> = {}) =>
    summarizeRepoReadiness({
      rows: { handout: makeRow("handout"), solution: makeRow("solution") },
      checks: makeChecks({
        grader_repo: null,
        config_present: false,
        graded_parts_count: 0,
        latest_autograder_sha: null
      }),
      repoMode: "new_template",
      hasAutograder: true,
      isForgejo: false,
      hasTemplateRepo: true,
      releaseDate: "2026-05-01T00:00:00Z",
      nowMs: now,
      ...over
    });

  it("is an error banner once released, with no grader repository (the hw-cyb4 state)", () => {
    const summary = summarize();
    expect(summary).toMatchObject({
      tone: "error",
      label: "Autograder not set up",
      showInlineBanner: true,
      issueTitle: "The autograder is not set up: student submissions cannot be graded."
    });
    expect(summary.issueMessage).toContain("No solution repository is recorded");
  });

  it("is a warning banner before release", () => {
    const summary = summarize({ releaseDate: "2026-06-01T00:00:00Z" });
    expect(summary.tone).toBe("warning");
    expect(summary.showInlineBanner).toBe(true);
    expect(summary.issueTitle).toContain("will not be graded");
  });

  it("names the grader repository when pawtograder.yml was not read from it", () => {
    const summary = summarize({
      checks: makeChecks({ config_present: false, graded_parts_count: 0 })
    });
    expect(summary.label).toBe("Autograder not set up");
    expect(summary.issueMessage).toContain("pawtograder.yml has not been read from org/cs101-hw1-solution");
  });

  it("flags a parsed config with graded parts but no submissionFiles patterns", () => {
    const summary = summarize({
      checks: makeChecks({ graded_parts_count: 3, submission_patterns_count: 0 })
    });
    expect(summary).toMatchObject({
      tone: "error",
      label: "Autograder not set up",
      showInlineBanner: true
    });
    expect(summary.issueMessage).toContain("pawtograder.yml in org/cs101-hw1-solution has no submissionFiles patterns");
    const configItem = summary.items.find((item) => item.id === "config_present");
    expect(configItem).toMatchObject({ ok: false, required: true });
    expect(configItem?.detail).toContain("every submission is rejected");
    expect(summary.passedCount).toBe(summary.totalCount - 1);
  });

  it("is ready when the config has submissionFiles patterns", () => {
    const summary = summarize({ checks: makeChecks({ submission_patterns_count: 2 }) });
    expect(summary.label).toBe("Ready for students");
    expect(summary.items.find((item) => item.id === "config_present")?.ok).toBe(true);
  });

  it("does not check patterns when the RPC response predates submission_patterns_count", () => {
    const checks = makeChecks();
    expect(checks.submission_patterns_count).toBeUndefined();
    expect(summarize({ checks }).label).toBe("Ready for students");
  });

  it("does not report missing patterns as the problem when pawtograder.yml was never read", () => {
    const summary = summarize({
      checks: makeChecks({ config_present: false, graded_parts_count: 0, submission_patterns_count: 0 })
    });
    expect(summary.issueMessage).toContain("pawtograder.yml has not been read from");
  });

  it("does not apply to assignments without an autograder", () => {
    const summary = summarize({
      hasAutograder: false,
      checks: makeChecks({ has_autograder: false, grader_repo: null, config_present: false })
    });
    expect(summary.label).not.toBe("Autograder not set up");
    expect(summary.tone).toBe("ready");
  });

  it("leaves running and failed setup to their own states", () => {
    expect(
      summarize({
        rows: {
          handout: makeRow("handout"),
          solution: makeRow("solution", { state: "in_progress", repo_full_name: null })
        }
      }).label
    ).toBe("Setup not ready");
    expect(
      summarize({
        rows: { handout: makeRow("handout"), solution: makeRow("solution", { state: "failed", repo_full_name: null }) }
      }).label
    ).toBe("Setup failed");
  });

  it("leaves a configured autograder ready", () => {
    expect(summarize({ checks: makeChecks() }).label).toBe("Ready for students");
  });
});
