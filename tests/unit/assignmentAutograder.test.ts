import {
  assignmentHasNoAutograder,
  getNoAutograderOutputGuidance,
  submissionCannotHaveAutograderResults,
  submissionExpectsAutograder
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

  it("returns true for no-repo, no-submission, and PR submission modes", () => {
    expect(assignmentHasNoAutograder({ has_autograder: true, repo_mode: "none" })).toBe(true);
    expect(assignmentHasNoAutograder({ has_autograder: true, repo_mode: "no_submission" })).toBe(true);
    expect(
      assignmentHasNoAutograder({ has_autograder: true, repo_mode: "template_only_staff", submission_mode: "pr" })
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
