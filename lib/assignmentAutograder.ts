/**
 * Shared decision for whether an assignment or submission expects automated checks
 * (GitHub / Forgejo Actions `grader_results`).
 *
 * Used across:
 * - Student Assignments list (#994)
 * - Student Assignment detail page & Submission Results / Grading Summary (#1001)
 * - Instructor Assignment Dashboard statistics & Submissions table (#1057)
 */

export type AssignmentAutograderShape = {
  has_autograder?: boolean | null;
  repo_mode?: string | null;
  submission_mode?: string | null;
};

export type SubmissionAutograderShape = {
  submitted_via?: string | null;
  run_number?: number | null;
};

/**
 * True when the assignment is configured without an Actions-based autograder:
 * - `has_autograder === false` (repo-only / manual assignments, #895)
 * - `repo_mode === "none"` (file-upload / quiz / exam / survey assignments)
 * - `repo_mode === "no_submission"` (manual / oral / presentation assignments)
 * - `submission_mode === "pr"` (PR-mode assignments, graded without Actions)
 *
 * Note: `has_autograder` is mutable mid-assignment, so submission-level callers should
 * prefer `submissionExpectsAutograder`, which checks per-submission channel metadata
 * before falling back to this assignment-level flag (and real `grader_results` always win).
 */
export function assignmentHasNoAutograder(assignment: AssignmentAutograderShape | null | undefined): boolean {
  if (!assignment) return false;
  return (
    assignment.has_autograder === false ||
    assignment.repo_mode === "none" ||
    assignment.repo_mode === "no_submission" ||
    assignment.submission_mode === "pr"
  );
}

/**
 * True when the submission's own channel can never produce Actions `grader_results`:
 * an upload, a manual / "Grade anyway" entry, a PR submission, or a push-direct git
 * submission (`run_number === 0`, no Actions workflow backs it).
 */
export function submissionCannotHaveAutograderResults(
  submission: SubmissionAutograderShape | null | undefined
): boolean {
  if (!submission) return false;
  const via = submission.submitted_via;
  if (via === "upload" || via === "manual" || via === "pr") {
    return true;
  }
  if (via === "git" && (submission.run_number ?? 0) === 0) {
    return true;
  }
  return false;
}

/**
 * Whether an absent autograder result on this submission means "still running / expected"
 * (`true`) versus "automated checks do not apply / manual grading" (`false`).
 *
 * Order matches the submission history and Results tab contract:
 * 1. Channels that never run the autograder (`upload`, `manual`, `pr`, push-direct `git`
 *    with `run_number === 0`) -> `false`, even if `assignment.has_autograder` was later enabled.
 * 2. An Actions-backed submission (`run_number > 0`) -> `true`, even if `assignment.has_autograder`
 *    was disabled after the workflow was dispatched (in-flight runs still finish).
 * 3. Otherwise (legacy/unknown channel) -> `!assignmentHasNoAutograder(assignment)`.
 */
export function submissionExpectsAutograder(
  submission: SubmissionAutograderShape | null | undefined,
  assignment: AssignmentAutograderShape | null | undefined
): boolean {
  if (submissionCannotHaveAutograderResults(submission)) {
    return false;
  }
  if ((submission?.run_number ?? 0) > 0) {
    return true;
  }
  return !assignmentHasNoAutograder(assignment);
}

export type NoAutograderOutputGuidance = {
  /** Leading sentence for the Grading Summary's "Automated Checks" bullet. */
  gradingSummaryText: string;
  /** Leading sentence for the sidebar "Automated Check Results" empty state. */
  testResultsText: string;
  /** Whether the UI should direct the viewer to the Grade tab (manual / no-autograder submissions when not already on a standalone Grade view). */
  directToGradeTab: boolean;
};

/**
 * Copy for the submission sidebar when a submission has no real autograder output yet.
 *
 * - Manual / no-autograder submissions state that automated checks do not apply and direct
 *   viewers to the Grade tab (except on standalone no-submission Grade views, where they are
 *   already looking at the Grade view). They never suggest waiting for an autograder.
 * - Autograded submissions whose results have not arrived yet explain that the autograder may
 *   not have finished, and avoid telling viewers who are already on `/results` to open the
 *   Results / Autograder Detail tab.
 */
export function getNoAutograderOutputGuidance({
  expectsAutograder,
  isOnResultsTab,
  isStandaloneGradeView = false
}: {
  expectsAutograder: boolean;
  isOnResultsTab: boolean;
  isStandaloneGradeView?: boolean;
}): NoAutograderOutputGuidance {
  if (!expectsAutograder) {
    return {
      gradingSummaryText: "Automated checks do not apply to this submission.",
      testResultsText: "Automated checks do not apply to this submission.",
      directToGradeTab: !isStandaloneGradeView
    };
  }
  if (isOnResultsTab) {
    return {
      gradingSummaryText:
        "No automated score recorded for this submission yet (the autograder may not have finished or produced tests).",
      testResultsText:
        "No automated test results for this submission yet. Check the Autograder Detail panel on this page for submission status or any reported errors.",
      directToGradeTab: false
    };
  }
  return {
    gradingSummaryText:
      "No automated score recorded for this submission yet (the autograder may not have finished or produced tests). See the Autograder Detail tab for status.",
    testResultsText:
      "No automated test results for this submission. Open the Autograder Detail tab to see submission status or any reported errors.",
    directToGradeTab: false
  };
}
