import {
  assignmentHasNoAutograder,
  assignmentSupportsStudentResubmission,
  getNoAutograderOutputGuidance,
  submissionCannotHaveAutograderResults,
  submissionExpectsAutograder,
  submissionHasGitCommit,
  submissionHidesAutograderChrome
} from "@/lib/assignmentAutograder";

describe("assignmentHasNoAutograder", () => {
  it("returns false for null/undefined or a standard autograded assignment", () => {
    expect(assignmentHasNoAutograder(null)).toBe(false);
    expect(assignmentHasNoAutograder(undefined)).toBe(false);
    expect(
      assignmentHasNoAutograder({
        has_autograder: true,
        repo_mode: "template_only_staff",
        submission_mode: "push"
      })
    ).toBe(false);
  });

  it("returns true when has_autograder is false (repo-only / manual assignment)", () => {
    expect(
      assignmentHasNoAutograder({
        has_autograder: false,
        repo_mode: "template_only_staff",
        submission_mode: "push"
      })
    ).toBe(true);
  });

  it("returns true for no-repo, no-submission, PR, paper exam, and survey modes", () => {
    expect(assignmentHasNoAutograder({ has_autograder: true, repo_mode: "none" })).toBe(true);
    expect(assignmentHasNoAutograder({ has_autograder: true, repo_mode: "no_submission" })).toBe(true);
    expect(
      assignmentHasNoAutograder({ has_autograder: true, repo_mode: "template_only_staff", submission_mode: "pr" })
    ).toBe(true);
    expect(
      assignmentHasNoAutograder({ has_autograder: true, repo_mode: "template_only_staff", assignment_type: "exam" })
    ).toBe(true);
    expect(
      assignmentHasNoAutograder({ has_autograder: true, repo_mode: "template_only_staff", assignment_type: "survey" })
    ).toBe(true);
  });
});

describe("submissionCannotHaveAutograderResults", () => {
  it("identifies manual, upload, PR, and push-direct git submissions", () => {
    expect(submissionCannotHaveAutograderResults({ submitted_via: "manual", run_number: null })).toBe(true);
    expect(submissionCannotHaveAutograderResults({ submitted_via: "upload", run_number: null })).toBe(true);
    expect(submissionCannotHaveAutograderResults({ submitted_via: "pr", run_number: 12 })).toBe(true);
    expect(submissionCannotHaveAutograderResults({ submitted_via: "git", run_number: 0 })).toBe(true);
    expect(submissionCannotHaveAutograderResults({ submitted_via: "git", run_number: null })).toBe(true);
  });

  it("returns false for Actions-backed git submissions and unknown legacy channels", () => {
    expect(submissionCannotHaveAutograderResults({ submitted_via: "git", run_number: 42 })).toBe(false);
    expect(submissionCannotHaveAutograderResults({ submitted_via: null, run_number: null })).toBe(false);
    expect(submissionCannotHaveAutograderResults(null)).toBe(false);
  });
});

describe("submissionExpectsAutograder", () => {
  it("returns false for manual/upload/PR/push-direct channels even if the assignment enables autograder", () => {
    const autogradedAssignment = { has_autograder: true, repo_mode: "template_only_staff", submission_mode: "push" };
    expect(submissionExpectsAutograder({ submitted_via: "manual", run_number: null }, autogradedAssignment)).toBe(
      false
    );
    expect(submissionExpectsAutograder({ submitted_via: "upload", run_number: null }, autogradedAssignment)).toBe(
      false
    );
    expect(submissionExpectsAutograder({ submitted_via: "pr", run_number: null }, autogradedAssignment)).toBe(false);
    expect(submissionExpectsAutograder({ submitted_via: "git", run_number: 0 }, autogradedAssignment)).toBe(false);
  });

  it("returns true for an in-flight Actions run even if has_autograder was toggled off later", () => {
    const disabledAssignment = { has_autograder: false, repo_mode: "template_only_staff", submission_mode: "push" };
    expect(submissionExpectsAutograder({ submitted_via: "git", run_number: 99 }, disabledAssignment)).toBe(true);
  });

  it("falls back to assignment config when channel metadata is absent", () => {
    expect(
      submissionExpectsAutograder(
        { submitted_via: null, run_number: null },
        { has_autograder: false, repo_mode: "none" }
      )
    ).toBe(false);
    expect(
      submissionExpectsAutograder(
        { submitted_via: null, run_number: null },
        { has_autograder: true, repo_mode: "none" }
      )
    ).toBe(false);
    expect(
      submissionExpectsAutograder(
        { submitted_via: null, run_number: null },
        { has_autograder: true, repo_mode: "template_only_staff", submission_mode: "push" }
      )
    ).toBe(true);
  });

  it("returns false for paper exam and survey submissions even with legacy null submitted_via and run_number > 0", () => {
    expect(
      submissionExpectsAutograder(
        { submitted_via: null, run_number: 1 },
        { has_autograder: true, repo_mode: "none", assignment_type: "exam" }
      )
    ).toBe(false);
    expect(
      submissionExpectsAutograder(
        { submitted_via: null, run_number: 1 },
        { has_autograder: true, repo_mode: "none", assignment_type: "survey" }
      )
    ).toBe(false);
  });
});

describe("submissionHasGitCommit (#1272)", () => {
  test.each([
    {
      label: "paper exam with synthetic sha/repository and submitted_via=manual",
      submission: { sha: "exam", repository: "exam-scan/42", submitted_via: "manual" },
      assignment: { assignment_type: "exam" },
      expected: false
    },
    {
      label: "quiz with synthetic sha/repository and submitted_via=manual",
      submission: { sha: "quiz", repository: "quiz/10/profile", submitted_via: "manual" },
      assignment: { assignment_type: "quiz" },
      expected: false
    },
    {
      label: "survey with synthetic sha/repository and submitted_via=manual",
      submission: { sha: "survey", repository: "survey/10/profile", submitted_via: "manual" },
      assignment: { assignment_type: "survey" },
      expected: false
    },
    {
      label: "legacy exam submission with null submitted_via",
      submission: { sha: "exam", repository: "exam-scan/42", submitted_via: null },
      assignment: { assignment_type: "exam" },
      expected: false
    },
    {
      label: "upload submission",
      submission: { sha: "upload", repository: "upload/1", submitted_via: "upload" },
      assignment: { assignment_type: "code" },
      expected: false
    },
    {
      label: "manual stub with null sha/repository",
      submission: { sha: null, repository: null, submitted_via: "manual" },
      assignment: { assignment_type: "code" },
      expected: false
    },
    {
      label: "git push submission",
      submission: { sha: "abcdef1234567", repository: "org/hw1-student", submitted_via: "git" },
      assignment: { assignment_type: "code" },
      expected: true
    },
    {
      label: "PR submission",
      submission: { sha: "abcdef1234567", repository: "org/hw1-student", submitted_via: "pr" },
      assignment: { assignment_type: "code" },
      expected: true
    },
    {
      label: "legacy code submission with null submitted_via",
      submission: { sha: "abcdef1234567", repository: "org/hw1-student", submitted_via: null },
      assignment: { assignment_type: "code" },
      expected: true
    }
  ])("$label -> $expected", ({ submission, assignment, expected }) => {
    expect(submissionHasGitCommit(submission, assignment)).toBe(expected);
  });
});

describe("assignmentSupportsStudentResubmission (#1272)", () => {
  test.each([
    { label: "paper exam", assignment: { assignment_type: "exam", repo_mode: "none" }, expected: false },
    { label: "survey", assignment: { assignment_type: "survey", repo_mode: "none" }, expected: false },
    {
      label: "no_submission manual",
      assignment: { assignment_type: "code", repo_mode: "no_submission" },
      expected: false
    },
    { label: "code file upload", assignment: { assignment_type: "code", repo_mode: "none" }, expected: true },
    {
      label: "code repo-backed",
      assignment: { assignment_type: "code", repo_mode: "template_only_staff" },
      expected: true
    },
    { label: "quiz", assignment: { assignment_type: "quiz", repo_mode: "none" }, expected: true }
  ])("$label -> $expected", ({ assignment, expected }) => {
    expect(assignmentSupportsStudentResubmission(assignment)).toBe(expected);
  });
});

describe("submissionHidesAutograderChrome (#1272)", () => {
  it("hides empty autograder chrome for paper exams and surveys without real output", () => {
    expect(submissionHidesAutograderChrome({ assignment_type: "exam" }, false)).toBe(true);
    expect(submissionHidesAutograderChrome({ assignment_type: "survey" }, false)).toBe(true);
    expect(submissionHidesAutograderChrome({ assignment_type: "quiz" }, false)).toBe(false);
    expect(submissionHidesAutograderChrome({ assignment_type: "code" }, false)).toBe(false);
    expect(submissionHidesAutograderChrome({ assignment_type: "exam" }, true)).toBe(false);
  });
});

describe("getNoAutograderOutputGuidance (#1001)", () => {
  it("explains that automated checks do not apply and directs to the Grade tab for manual submissions", () => {
    const onResults = getNoAutograderOutputGuidance({
      expectsAutograder: false,
      isOnResultsTab: true,
      isStandaloneGradeView: false
    });
    expect(onResults.gradingSummaryText).toMatch(/do not apply/i);
    expect(onResults.testResultsText).toMatch(/do not apply/i);
    expect(onResults.gradingSummaryText).not.toMatch(/may not have finished/i);
    expect(onResults.testResultsText).not.toMatch(/Results tab/i);
    expect(onResults.directToGradeTab).toBe(true);

    const onFiles = getNoAutograderOutputGuidance({
      expectsAutograder: false,
      isOnResultsTab: false,
      isStandaloneGradeView: false
    });
    expect(onFiles.directToGradeTab).toBe(true);
  });

  it("does not redundantly direct to the Grade tab on a standalone no-submission Grade view", () => {
    const standalone = getNoAutograderOutputGuidance({
      expectsAutograder: false,
      isOnResultsTab: false,
      isStandaloneGradeView: true
    });
    expect(standalone.gradingSummaryText).toMatch(/do not apply/i);
    expect(standalone.testResultsText).toMatch(/do not apply/i);
    expect(standalone.directToGradeTab).toBe(false);
  });

  it("avoids telling users on /results to open the Results/Autograder Detail tab for pending autograded submissions", () => {
    const onResults = getNoAutograderOutputGuidance({
      expectsAutograder: true,
      isOnResultsTab: true
    });
    expect(onResults.gradingSummaryText).toMatch(/may not have finished/i);
    expect(onResults.gradingSummaryText).not.toMatch(/See the .* tab/i);
    expect(onResults.testResultsText).not.toMatch(/Open the .* tab/i);
    expect(onResults.directToGradeTab).toBe(false);
  });

  it("points users on other tabs to the Autograder Detail tab for pending autograded submissions", () => {
    const onFiles = getNoAutograderOutputGuidance({
      expectsAutograder: true,
      isOnResultsTab: false
    });
    expect(onFiles.gradingSummaryText).toMatch(/Autograder Detail tab/i);
    expect(onFiles.testResultsText).toMatch(/Autograder Detail tab/i);
    expect(onFiles.directToGradeTab).toBe(false);
  });
});
