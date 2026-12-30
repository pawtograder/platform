import { emptySubmissionGraderNotice, emptySubmissionKind } from "@/lib/emptySubmission";

const codeAssignment = { repo_mode: "template_with_student_forks" } as const;
const noSubmissionAssignment = { repo_mode: "no_submission" } as const;

describe("emptySubmissionKind (#1290)", () => {
  it("flags a submission with zero files (manual stub or unfinished upload)", () => {
    expect(emptySubmissionKind({ is_empty_submission: false, submission_files: [] }, codeAssignment)).toBe("no_files");
  });

  it("flags a submission that matches the starter code", () => {
    expect(emptySubmissionKind({ is_empty_submission: true, submission_files: [{}] }, codeAssignment)).toBe(
      "starter_code"
    );
  });

  it("prefers no_files when both apply", () => {
    expect(emptySubmissionKind({ is_empty_submission: true, submission_files: [] }, codeAssignment)).toBe("no_files");
  });

  it("does not flag a submission with student files", () => {
    expect(emptySubmissionKind({ is_empty_submission: false, submission_files: [{}] }, codeAssignment)).toBeNull();
  });

  it("does not flag while files are not loaded", () => {
    expect(emptySubmissionKind({ is_empty_submission: false, submission_files: undefined }, codeAssignment)).toBeNull();
  });

  it("never flags no-submission assignments, which have no files by design", () => {
    expect(emptySubmissionKind({ is_empty_submission: true, submission_files: [] }, noSubmissionAssignment)).toBeNull();
  });
});

// Codex P1: quizzes and surveys store answers in submission_artifacts and have no submission files.
describe("emptySubmissionKind by assignment type", () => {
  it.each(["quiz", "survey", "exam"] as const)("never flags a %s submission", (assignment_type) => {
    const assignment = { repo_mode: "none" as const, assignment_type };
    expect(emptySubmissionKind({ is_empty_submission: false, submission_files: [] }, assignment)).toBeNull();
    expect(emptySubmissionKind({ is_empty_submission: true, submission_files: [{}] }, assignment)).toBeNull();
  });

  it("flags a code assignment, and treats a missing type as code", () => {
    const code = { repo_mode: "template_with_student_forks" as const, assignment_type: "code" as const };
    expect(emptySubmissionKind({ is_empty_submission: false, submission_files: [] }, code)).toBe("no_files");
    expect(emptySubmissionKind({ is_empty_submission: false, submission_files: [] }, codeAssignment)).toBe("no_files");
  });

  it("still exempts a code assignment with repo_mode no_submission", () => {
    const assignment = { repo_mode: "no_submission" as const, assignment_type: "code" as const };
    expect(emptySubmissionKind({ is_empty_submission: false, submission_files: [] }, assignment)).toBeNull();
  });
});

describe("emptySubmissionGraderNotice", () => {
  it("titles each kind and tells graders to apply the No submission check", () => {
    expect(emptySubmissionGraderNotice("no_files").title).toMatch(/no files/);
    expect(emptySubmissionGraderNotice("starter_code").title).toMatch(/starter code/);
    for (const kind of ["no_files", "starter_code"] as const) {
      const { body } = emptySubmissionGraderNotice(kind);
      expect(body).toMatch(/Deduct from total/);
      expect(body).toMatch(/No submission/);
    }
  });

  // Codex P2: penalty-only checks offset the manual score total without changing each criterion's
  // displayed score, and split/mandatory-check rubrics may have scoped checks, so tell graders to
  // apply the relevant check(s) and verify the manual score total instead of double-deducting.
  it("tells graders to apply relevant penalty check(s), avoid double-deducting, and verify the manual score total", () => {
    const { body } = emptySubmissionGraderNotice("no_files");
    expect(body).toMatch(/No submission.*penalty check\(s\)/);
    expect(body).toMatch(/don't deduct the same points twice/);
    expect(body).toMatch(/manual score total is 0/);
  });

  // Codex P1: starter_code only compares configured submissionFiles globs against the handout
  // (artifacts or unconfigured files may still exist), so its copy must be conditional.
  it("phrases starter_code conditionally instead of asserting unconditionally there is nothing to grade", () => {
    const { body } = emptySubmissionGraderNotice("starter_code");
    expect(body).not.toMatch(/^There is no student work to grade/);
    expect(body).toMatch(/The submitted files match the starter code\. If there is no other student work to grade/);
  });
});

// Codex P1: a code submission with no files can still have imported grading artifacts.
describe("emptySubmissionKind with submission artifacts", () => {
  it("does not flag a fileless submission that has artifacts", () => {
    expect(
      emptySubmissionKind({ is_empty_submission: false, submission_files: [] }, codeAssignment, { artifactCount: 2 })
    ).toBeNull();
  });

  it("still flags a fileless submission with zero artifacts", () => {
    expect(
      emptySubmissionKind({ is_empty_submission: false, submission_files: [] }, codeAssignment, { artifactCount: 0 })
    ).toBe("no_files");
  });

  it("still reports starter code when ingestion set is_empty_submission", () => {
    expect(
      emptySubmissionKind({ is_empty_submission: true, submission_files: [] }, codeAssignment, { artifactCount: 1 })
    ).toBe("starter_code");
  });
});
