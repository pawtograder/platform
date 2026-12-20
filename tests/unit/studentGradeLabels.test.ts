import {
  type LatestSubmissionLabelInput,
  formatLatestSubmissionLabel,
  formatPointsMaximum,
  shouldShowGradingTotal
} from "@/lib/studentGradeLabels";

function row(overrides: Partial<LatestSubmissionLabelInput>): LatestSubmissionLabelInput {
  return {
    submission_id: 1,
    submission_ordinal: 1,
    total_points: 100,
    grading_total_score: null,
    grader_result_score: null,
    grader_result_max_score: null,
    ...overrides
  };
}

describe("formatLatestSubmissionLabel", () => {
  it("shows the released hand-grade total even when the review is not marked complete", () => {
    // The RPC returns grading_total_score only for a released review. A released but
    // incomplete review used to fall through to the autograder score: 0/0 on hand-graded work.
    expect(formatLatestSubmissionLabel(row({ grading_total_score: 100 }))).toBe("#1 (100/100)");
  });

  it("keeps a fractional hand-grade total", () => {
    expect(formatLatestSubmissionLabel(row({ grading_total_score: 87.5 }))).toBe("#1 (87.5/100)");
  });

  it("shows a released total with '?' when the assignment has no points maximum", () => {
    expect(formatLatestSubmissionLabel(row({ grading_total_score: 8, total_points: null }))).toBe("#1 (8/?)");
  });

  it("falls back to the autograder score when no grade is released", () => {
    expect(formatLatestSubmissionLabel(row({ grader_result_score: 5, grader_result_max_score: 10 }))).toBe("#1 (5/10)");
  });

  it("preserves a genuine autograder zero score (0/10)", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          grader_result_id: 42,
          grader_result_score: 0,
          grader_result_max_score: 10,
          has_autograder: true
        })
      )
    ).toBe("#1 (0/10)");
  });

  it("preserves a released manual zero score (0/3)", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          total_points: 3,
          grading_total_score: 0,
          grader_result_id: null,
          grader_result_score: null,
          grader_result_max_score: null,
          has_autograder: false,
          repo_mode: "none"
        })
      )
    ).toBe("#1 (0/3)");
  });

  it("shows Pending instead of 0/0 for an ungraded manual submission (#994)", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          total_points: 3,
          grading_total_score: null,
          grader_result_id: null,
          grader_result_score: null,
          grader_result_max_score: null,
          has_autograder: false,
          repo_mode: "none"
        })
      )
    ).toBe("#1 (Pending)");
  });

  it("shows Pending instead of 0/0 when an autograded submission has no grader result yet", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          grading_total_score: null,
          grader_result_id: null,
          grader_result_score: null,
          grader_result_max_score: null,
          has_autograder: true
        })
      )
    ).toBe("#1 (Pending)");
  });

  it("shows Pending for a no-autograder assignment with a 0/0 grader_results shell (e.g. free-response quiz)", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          grading_total_score: null,
          grader_result_id: 7,
          grader_result_score: 0,
          grader_result_max_score: 0,
          has_autograder: false,
          repo_mode: "none"
        })
      )
    ).toBe("#1 (Pending)");
  });

  it("shows Pending for a free-response-only quiz even when has_autograder=true and repo_mode=template_only_staff", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          grading_total_score: null,
          grader_result_id: 8,
          grader_result_score: 0,
          grader_result_max_score: 0,
          has_autograder: true,
          repo_mode: "template_only_staff",
          assignment_type: "quiz"
        })
      )
    ).toBe("#1 (Pending)");
  });

  it("preserves a real objective score on a quiz even though repo_mode is none", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          grading_total_score: null,
          grader_result_id: 7,
          grader_result_score: 0,
          grader_result_max_score: 10,
          has_autograder: false,
          repo_mode: "none"
        })
      )
    ).toBe("#1 (0/10)");
  });

  it("shows Pending when grader_result_id is explicitly null even if score fields are populated", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          grading_total_score: null,
          grader_result_id: null,
          grader_result_score: 0,
          grader_result_max_score: 0
        })
      )
    ).toBe("#1 (Pending)");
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

describe("formatPointsMaximum", () => {
  it("prints the maximum, or '?' when it is unset", () => {
    expect(formatPointsMaximum(100)).toBe("100");
    expect(formatPointsMaximum(0)).toBe("0");
    expect(formatPointsMaximum(null)).toBe("?");
    expect(formatPointsMaximum(undefined)).toBe("?");
  });
});
