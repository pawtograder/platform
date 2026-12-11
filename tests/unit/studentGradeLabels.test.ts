import {
  type AssignmentsForStudentDashboard,
  formatLatestSubmissionLabel,
  shouldShowGradingTotal
} from "@/lib/studentGradeLabels";

function row(overrides: Partial<AssignmentsForStudentDashboard>): AssignmentsForStudentDashboard {
  return {
    submission_id: 1,
    submission_ordinal: 1,
    total_points: 100,
    grading_total_score: null,
    grading_submission_review_completed_at: null,
    grader_result_score: null,
    grader_result_max_score: null,
    ...overrides
  } as AssignmentsForStudentDashboard;
}

describe("formatLatestSubmissionLabel", () => {
  it("shows the released hand-grade total even when the review is not marked complete", () => {
    // The RPC returns grading_total_score only for a released review. A released but
    // incomplete review used to fall through to the autograder score: 0/0 on hand-graded work.
    expect(formatLatestSubmissionLabel(row({ grading_total_score: 100 }))).toBe("#1 (100/100)");
  });

  it("shows the hand-grade total for a released, completed review", () => {
    expect(
      formatLatestSubmissionLabel(
        row({ grading_total_score: 87.5, grading_submission_review_completed_at: "2026-12-11T15:53:08Z" })
      )
    ).toBe("#1 (87.5/100)");
  });

  it("falls back to the autograder score when no grade is released", () => {
    expect(formatLatestSubmissionLabel(row({ grader_result_score: 5, grader_result_max_score: 10 }))).toBe("#1 (5/10)");
  });

  it("reports no submission", () => {
    expect(formatLatestSubmissionLabel(row({ submission_id: null }))).toBe("Have not submitted yet");
  });
});

describe("shouldShowGradingTotal", () => {
  it("shows a released review whether or not it is complete", () => {
    expect(shouldShowGradingTotal({ released: true, completed_at: null })).toBe(true);
    expect(shouldShowGradingTotal({ released: true, completed_at: "2026-12-11T15:53:08Z" })).toBe(true);
  });

  it("shows a completed review to staff, who also read unreleased reviews", () => {
    expect(shouldShowGradingTotal({ released: false, completed_at: "2026-12-11T15:53:08Z" })).toBe(true);
  });

  it("hides a review that is neither released nor complete", () => {
    expect(shouldShowGradingTotal({ released: false, completed_at: null })).toBe(false);
    expect(shouldShowGradingTotal(null)).toBe(false);
    expect(shouldShowGradingTotal(undefined)).toBe(false);
  });
});
