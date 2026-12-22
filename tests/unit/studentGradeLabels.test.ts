import {
  type LatestSubmissionLabelInput,
  MANUAL_GRADING_PENDING,
  assignmentHasManualGrading,
  formatLatestSubmissionLabel,
  formatPointsMaximum,
  formatSubmissionTotalCell,
  isGradingTotalProvisional,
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

/**
 * #1201: until the grading review is released, no rubric contribution reaches a student's total,
 * whatever the rubric mode. The stored totals below are what _submission_review_recompute_scores
 * keeps on the review for a 100-point assignment: a 50-point rubric criterion, plus an autograder
 * worth 50 (scoring 25) when there is one. Before grading, a deduct-from-total criterion counts at
 * full credit, an additive one at 0 and a penalty-only one at 0; the grader then deducts 25, awards
 * 25, or applies a 10-point penalty.
 */
type RubricMode = "deduct-from-total" | "additive" | "penalty-only";
const MODES: RubricMode[] = ["deduct-from-total", "additive", "penalty-only"];

function storedTotals(mode: RubricMode, withAutograder: boolean): { beforeGrading: number; graded: number } {
  const auto = withAutograder ? 25 : 0;
  switch (mode) {
    case "deduct-from-total":
      return { beforeGrading: auto + 50, graded: auto + 25 };
    case "additive":
      return { beforeGrading: auto, graded: auto + 25 };
    case "penalty-only":
      return { beforeGrading: auto, graded: Math.max(auto - 10, 0) };
  }
}

function assignmentFor(withAutograder: boolean) {
  return withAutograder
    ? { total_points: 100, autograder_points: 50, has_autograder: true }
    : { total_points: 100, autograder_points: null, has_autograder: false };
}

describe.each(MODES)("rubric mode %s", (mode) => {
  describe.each([true, false])("with autograder: %s", (withAutograder) => {
    const totals = storedTotals(mode, withAutograder);
    const assignment = assignmentFor(withAutograder);

    // The dashboard RPC returns grading_total_score only for a released review, so this input
    // mirrors what a student's assignment list receives.
    function dashboardRow(released: boolean, stored: number): LatestSubmissionLabelInput {
      return row({
        ...assignment,
        grading_total_score: released ? stored : null,
        grader_result_id: withAutograder ? 7 : null,
        grader_result_score: withAutograder ? 25 : null,
        grader_result_max_score: withAutograder ? 50 : null
      });
    }

    it.each([
      ["before grading", totals.beforeGrading],
      ["after grading", totals.graded]
    ])("assignment list, unreleased %s: autograder only, manual grading pending", (_stage, stored) => {
      expect(formatLatestSubmissionLabel(dashboardRow(false, stored))).toBe(
        withAutograder ? "#1 (25/50 autograder, manual grading pending)" : "#1 (Manual grading pending)"
      );
    });

    it("assignment list, released: the real total", () => {
      expect(formatLatestSubmissionLabel(dashboardRow(true, totals.graded))).toBe(`#1 (${totals.graded}/100)`);
    });

    it("assignment page, student, unreleased: never the live total, even for a completed review", () => {
      for (const review of [
        { released: false, completed_at: null },
        { released: false, completed_at: "2026-12-20T10:00:00Z" }
      ]) {
        for (const stored of [totals.beforeGrading, totals.graded]) {
          expect(
            formatSubmissionTotalCell({
              review,
              displayedTotal: stored,
              totalPoints: 100,
              viewerIsStaff: false,
              isActive: true,
              isNotGraded: false,
              assignment
            })
          ).toBe(MANUAL_GRADING_PENDING);
        }
      }
    });

    it("assignment page, student, released: the real total", () => {
      expect(
        formatSubmissionTotalCell({
          review: { released: true, completed_at: "2026-12-20T10:00:00Z" },
          displayedTotal: totals.graded,
          totalPoints: 100,
          viewerIsStaff: false,
          isActive: true,
          isNotGraded: false,
          assignment
        })
      ).toBe(`${totals.graded}/100`);
    });

    it("staff: a completed, unreleased total is marked provisional; a released one is not", () => {
      const base = {
        displayedTotal: totals.graded,
        totalPoints: 100,
        viewerIsStaff: true,
        isActive: true,
        isNotGraded: false,
        assignment
      };
      expect(
        formatSubmissionTotalCell({ ...base, review: { released: false, completed_at: "2026-12-20T10:00:00Z" } })
      ).toBe(`${totals.graded}/100 (provisional)`);
      expect(formatSubmissionTotalCell({ ...base, review: { released: true, completed_at: null } })).toBe(
        `${totals.graded}/100`
      );
      expect(isGradingTotalProvisional({ released: false }, assignment)).toBe(true);
      expect(isGradingTotalProvisional({ released: true }, assignment)).toBe(false);
    });
  });
});

describe("penalty-only after release", () => {
  it("may show less than the autograder score, as the maintainer chose", () => {
    // Autograder 25/50; a released 10-point penalty.
    expect(
      formatLatestSubmissionLabel(
        row({
          total_points: 100,
          autograder_points: 50,
          grading_total_score: 15,
          grader_result_score: 25,
          grader_result_max_score: 50
        })
      )
    ).toBe("#1 (15/100)");
  });
});

describe("assignmentHasManualGrading", () => {
  it("is true when total_points exceeds autograder_points", () => {
    expect(assignmentHasManualGrading({ total_points: 100, autograder_points: 50 })).toBe(true);
  });

  it("counts every point as hand grading when there is no autograder", () => {
    expect(assignmentHasManualGrading({ total_points: 20, autograder_points: null, has_autograder: false })).toBe(true);
  });

  it("is false when the split is unknown", () => {
    expect(assignmentHasManualGrading({ total_points: 100 })).toBe(false);
    expect(assignmentHasManualGrading({ total_points: 100, autograder_points: null, has_autograder: true })).toBe(
      false
    );
    expect(assignmentHasManualGrading({ total_points: null, autograder_points: 0 })).toBe(false);
    expect(assignmentHasManualGrading(null)).toBe(false);
  });

  it("leaves an autograder-only assignment with the plain labels and no provisional mark", () => {
    const assignment = { total_points: 50, autograder_points: 50, has_autograder: true };
    expect(assignmentHasManualGrading(assignment)).toBe(false);
    expect(
      formatLatestSubmissionLabel(row({ ...assignment, grader_result_score: 25, grader_result_max_score: 50 }))
    ).toBe("#1 (25/50)");
    expect(isGradingTotalProvisional({ released: false }, assignment)).toBe(false);
    expect(
      formatSubmissionTotalCell({
        review: null,
        displayedTotal: null,
        totalPoints: 50,
        viewerIsStaff: false,
        isActive: true,
        isNotGraded: false,
        assignment
      })
    ).toBe("Pending");
  });
});

describe("formatSubmissionTotalCell without a grade", () => {
  const base = {
    review: null,
    displayedTotal: null,
    totalPoints: 100,
    viewerIsStaff: false,
    assignment: { total_points: 100, autograder_points: 50 }
  };
  it("marks a not-for-grading submission", () => {
    expect(formatSubmissionTotalCell({ ...base, isActive: false, isNotGraded: true })).toBe("Not for grading");
  });
  it("shows a dash for an older, inactive submission", () => {
    expect(formatSubmissionTotalCell({ ...base, isActive: false, isNotGraded: false })).toBe("—");
  });
});
