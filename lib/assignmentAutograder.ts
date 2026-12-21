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
  assignment_type?: string | null;
};

export type SubmissionAutograderShape = {
  submitted_via?: string | null;
  run_number?: number | null;
};

export type SubmissionCommitShape = {
  sha?: string | null;
  repository?: string | null;
  submitted_via?: string | null;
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
    assignment.submission_mode === "pr" ||
    assignment.assignment_type === "exam" ||
    assignment.assignment_type === "survey"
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
  if (assignment?.assignment_type === "exam" || assignment?.assignment_type === "survey") {
    return false;
  }
  if (submissionCannotHaveAutograderResults(submission)) {
    return false;
  }
  if ((submission?.run_number ?? 0) > 0) {
    return true;
  }
  return !assignmentHasNoAutograder(assignment);
}

/**
 * True when this submission corresponds to a real Git commit and repository URL.
 *
 * Scanned paper exams, in-app quizzes, and required surveys store synthetic `sha` and
 * `repository` values (e.g. `sha: "exam"`, `repository: "exam-scan/<id>"`) alongside
 * `submitted_via: "manual"` to satisfy the submissions unique index. Rendering commit or
 * archive download links for those rows produces dead links and bogus "Commit exam (Download)"
 * copy (#1272).
 */
export function submissionHasGitCommit(
  submission: SubmissionCommitShape | null | undefined,
  assignment?: Pick<AssignmentAutograderShape, "assignment_type"> | null
): boolean {
  if (!submission?.sha || !submission?.repository) return false;
  if (submission.submitted_via === "manual" || submission.submitted_via === "upload") {
    return false;
  }
  if (submission.submitted_via == null && assignment?.assignment_type && assignment.assignment_type !== "code") {
    return false;
  }
  return true;
}

/**
 * True when a student can still create a new submission that would replace the active
 * submission (and therefore lose grading checks before grading completes).
 *
 * - Paper exams (`exam`): staff upload and match scans; students cannot submit (#1272).
 * - Required surveys (`survey`): completion updates a single active submission row in place.
 * - Manual / no-submission (`repo_mode === "no_submission"`): instructors create stub rows;
 *   students cannot submit.
 * - Code (repo-backed push/PR or file-upload `none`) and in-app quizzes (`quiz`): students can
 *   submit a new active submission before the deadline.
 */
export function assignmentSupportsStudentResubmission(
  assignment: Pick<AssignmentAutograderShape, "assignment_type" | "repo_mode"> | null | undefined
): boolean {
  if (!assignment) return true;
  if (assignment.assignment_type === "exam" || assignment.assignment_type === "survey") {
    return false;
  }
  if (assignment.repo_mode === "no_submission") {
    return false;
  }
  return true;
}

/**
 * True when autograder chrome (the empty "Automated Check Results" sidebar block, the
 * "Automated Checks" summary bullet, and the "Autograder Detail" tab) should be omitted
 * entirely because the assignment type never uses an Actions autograder and this submission
 * has no real autograder output (#1272).
 */
export function submissionHidesAutograderChrome(
  assignment: Pick<AssignmentAutograderShape, "assignment_type"> | null | undefined,
  hasRealAutograderOutput: boolean
): boolean {
  if (hasRealAutograderOutput) return false;
  return assignment?.assignment_type === "exam" || assignment?.assignment_type === "survey";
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
