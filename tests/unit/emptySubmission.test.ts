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

  // Codex P2: the editor's generated check covers all Deduct from total credit, but a hand-written
  // one may not, so the banner must not promise that applying it always zeroes the submission.
  it("says the editor's check removes all the credit and to clear anything that remains", () => {
    const { body } = emptySubmissionGraderNotice("no_files");
    expect(body).toMatch(/added by the rubric editor removes all Deduct from total credit/);
    expect(body).toMatch(/or points remain after it, apply deductions until each Deduct from total criterion is at 0/);
  });
});
