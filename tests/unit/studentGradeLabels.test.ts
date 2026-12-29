import { graderResultIndicatesFailure } from "@/lib/graderResultStatus";
import {
  type LatestSubmissionLabelInput,
  type RecordedAutograderScoreInput,
  MANUAL_GRADING_PENDING,
  formatLatestSubmissionLabel,
  formatPointsMaximum,
  formatSubmissionTotalCell,
  hasRecordedAutograderScore,
  isGradingTotalProvisional,
  showsManualGradingPending,
  showsProvisionalTotalBadge,
  shouldShowGradingTotal
} from "@/lib/studentGradeLabels";

function row(overrides: Partial<LatestSubmissionLabelInput>): LatestSubmissionLabelInput {
  return {
    submission_id: 1,
    submission_ordinal: 1,
    submission_is_active: true,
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
 * whatever the rubric mode, and every assignment with hand grading (a grading rubric with checks,
 * from get_assignment_ids_with_hand_grading) says "manual grading pending". The stored totals are
 * what _submission_review_recompute_scores keeps on the review. Before grading, a
 * deduct-from-total criterion counts at full credit, an additive one at 0 and a penalty-only one
 * at 0; the grader then deducts 25, awards 25, or applies a 10-point penalty.
 *
 * The point splits differ per mode on purpose. Penalty-only criteria add no points, so a
 * penalty-only assignment's autograder is worth all of total_points: no points are left for hand
 * grading, and a points-based rule showed no note there.
 */
type RubricMode = "deduct-from-total" | "additive" | "penalty-only";
const MODES: RubricMode[] = ["deduct-from-total", "additive", "penalty-only"];

type Setup = { totalPoints: number; autoScore: number | null; autoMax: number | null };

function setupFor(mode: RubricMode, withAutograder: boolean): Setup {
  if (!withAutograder) {
    return { totalPoints: mode === "penalty-only" ? 0 : 50, autoScore: null, autoMax: null };
  }
  return mode === "penalty-only"
    ? { totalPoints: 100, autoScore: 60, autoMax: 100 }
    : { totalPoints: 100, autoScore: 25, autoMax: 50 };
}

function storedTotals(mode: RubricMode, setup: Setup): { beforeGrading: number; graded: number } {
  const auto = setup.autoScore ?? 0;
  switch (mode) {
    case "deduct-from-total":
      return { beforeGrading: auto + 50, graded: auto + 25 };
    case "additive":
      return { beforeGrading: auto, graded: auto + 25 };
    case "penalty-only":
      return { beforeGrading: auto, graded: Math.max(auto - 10, 0) };
  }
}

describe.each(MODES)("rubric mode %s", (mode) => {
  describe.each([true, false])("with autograder: %s", (withAutograder) => {
    const setup = setupFor(mode, withAutograder);
    const totals = storedTotals(mode, setup);
    const autograder = withAutograder ? { has_autograder: true } : { has_autograder: false, repo_mode: "none" };
    const autoLabel = `${setup.autoScore}/${setup.autoMax}`;

    // The dashboard RPC returns grading_total_score only for a released review, so this input
    // mirrors what a student's assignment list receives.
    function dashboardRow(released: boolean, stored: number): LatestSubmissionLabelInput {
      return row({
        ...autograder,
        total_points: setup.totalPoints,
        has_hand_grading: true,
        grading_total_score: released ? stored : null,
        grader_result_id: withAutograder ? 7 : null,
        grader_result_score: setup.autoScore,
        grader_result_max_score: setup.autoMax
      });
    }

    it.each([
      ["before grading", totals.beforeGrading],
      ["after grading", totals.graded]
    ])("assignment list, unreleased %s: autograder only, manual grading pending", (_stage, stored) => {
      expect(formatLatestSubmissionLabel(dashboardRow(false, stored))).toBe(
        withAutograder ? `#1 (${autoLabel} autograder, manual grading pending)` : "#1 (Manual grading pending)"
      );
    });

    it("assignment list, released: the real total", () => {
      expect(formatLatestSubmissionLabel(dashboardRow(true, totals.graded))).toBe(
        `#1 (${totals.graded}/${setup.totalPoints})`
      );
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
              totalPoints: setup.totalPoints,
              viewerIsStaff: false,
              isActive: true,
              isNotGraded: false,
              hasHandGrading: true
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
          totalPoints: setup.totalPoints,
          viewerIsStaff: false,
          isActive: true,
          isNotGraded: false,
          hasHandGrading: true
        })
      ).toBe(`${totals.graded}/${setup.totalPoints}`);
    });

    it("staff: a completed, unreleased total is marked provisional; a released one is not", () => {
      const base = {
        displayedTotal: totals.graded,
        totalPoints: setup.totalPoints,
        viewerIsStaff: true,
        isActive: true,
        isNotGraded: false,
        hasHandGrading: true
      };
      expect(
        formatSubmissionTotalCell({ ...base, review: { released: false, completed_at: "2026-12-20T10:00:00Z" } })
      ).toBe(`${totals.graded}/${setup.totalPoints} (provisional)`);
      expect(formatSubmissionTotalCell({ ...base, review: { released: true, completed_at: null } })).toBe(
        `${totals.graded}/${setup.totalPoints}`
      );
      expect(isGradingTotalProvisional({ released: false }, true, { is_active: true })).toBe(true);
      expect(isGradingTotalProvisional({ released: true }, true, { is_active: true })).toBe(false);
    });
  });
});

describe("penalty-only after release", () => {
  it("may show less than the autograder score, as the maintainer chose", () => {
    // Autograder 60/100; a released 10-point penalty.
    expect(
      formatLatestSubmissionLabel(
        row({
          total_points: 100,
          has_hand_grading: true,
          grading_total_score: 50,
          grader_result_score: 60,
          grader_result_max_score: 100
        })
      )
    ).toBe("#1 (50/100)");
  });
});

describe("a failed autograder run in the assignments list", () => {
  // Submission History's Auto Grader Score column reads "Error" for the same run
  // (autograderScoreLabel on the assignment page), so the list must not say Pending.
  const failed = { grader_result_id: 9, grader_result_score: 0, grader_result_max_score: 10, grader_run_failed: true };

  it("reads Error, not Pending, without hand grading", () => {
    expect(formatLatestSubmissionLabel(row({ ...failed, has_hand_grading: false }))).toBe("#1 (Error)");
    expect(formatLatestSubmissionLabel(row(failed))).toBe("#1 (Error)");
  });

  it("names the autograder error beside the manual grading note on the active submission", () => {
    expect(formatLatestSubmissionLabel(row({ ...failed, has_hand_grading: true }))).toBe(
      "#1 (autograder error, manual grading pending)"
    );
    expect(formatLatestSubmissionLabel(row({ ...failed, has_hand_grading: true, submission_is_active: false }))).toBe(
      "#1 (Error)"
    );
  });

  it("still shows a released total over a failed run", () => {
    expect(formatLatestSubmissionLabel(row({ ...failed, has_hand_grading: true, grading_total_score: 42 }))).toBe(
      "#1 (42/100)"
    );
  });

  it("keeps Pending when the run has not failed and has no result yet", () => {
    expect(formatLatestSubmissionLabel(row({ grader_run_failed: false }))).toBe("#1 (Pending)");
  });
});

describe("an assignment without hand grading", () => {
  it("keeps the plain labels and gets no provisional mark", () => {
    expect(
      formatLatestSubmissionLabel(
        row({ total_points: 50, has_hand_grading: false, grader_result_score: 25, grader_result_max_score: 50 })
      )
    ).toBe("#1 (25/50)");
    expect(formatLatestSubmissionLabel(row({ has_hand_grading: false }))).toBe("#1 (Pending)");
    expect(isGradingTotalProvisional({ released: false }, false, { is_active: true })).toBe(false);
    expect(
      formatSubmissionTotalCell({
        review: null,
        displayedTotal: null,
        totalPoints: 50,
        viewerIsStaff: false,
        isActive: true,
        isNotGraded: false,
        hasHandGrading: false
      })
    ).toBe("Pending");
    expect(
      formatSubmissionTotalCell({
        review: { released: false, completed_at: "2026-12-20T10:00:00Z" },
        displayedTotal: 40,
        totalPoints: 50,
        viewerIsStaff: true,
        isActive: true,
        isNotGraded: false,
        hasHandGrading: false
      })
    ).toBe("40/50");
  });

  it("adds no note while hand grading is still loading", () => {
    expect(formatLatestSubmissionLabel(row({ grader_result_score: 25, grader_result_max_score: 50 }))).toBe(
      "#1 (25/50)"
    );
    expect(isGradingTotalProvisional({ released: false }, undefined, { is_active: true })).toBe(false);
  });
});

describe("hasRecordedAutograderScore", () => {
  const autograded = { has_autograder: true };
  // A full grader_results row, with tests and output the rule does not read.
  const fullRow = (r: RecordedAutograderScoreInput & Record<string, unknown>): RecordedAutograderScoreInput => r;

  it("counts a score-only row with no tests or output", () => {
    expect(hasRecordedAutograderScore({ id: 1, score: 25, max_score: 50 }, autograded)).toBe(true);
    expect(
      hasRecordedAutograderScore(
        fullRow({ id: 1, score: 25, max_score: 50, errors: null, grader_result_tests: [], grader_result_output: [] }),
        autograded
      )
    ).toBe(true);
  });

  it("counts a genuine zero", () => {
    expect(hasRecordedAutograderScore({ id: 1, score: 0, max_score: 10 }, autograded)).toBe(true);
    expect(hasRecordedAutograderScore({ id: 1, score: 0, max_score: 10 }, { repo_mode: "none" })).toBe(true);
  });

  it("does not count an errors-only placeholder", () => {
    expect(
      hasRecordedAutograderScore(
        fullRow({ id: 1, score: 0, max_score: 100, errors: { error: "workflow ended" }, grader_result_tests: [] }),
        autograded
      )
    ).toBe(false);
  });

  it("does not count any failed run, with or without tests, as the assignment page reads it as Error", () => {
    expect(
      hasRecordedAutograderScore(
        fullRow({ id: 1, score: 3, max_score: 100, errors: { error: "x" }, grader_result_tests: [{}] }),
        autograded
      )
    ).toBe(false);
    expect(
      hasRecordedAutograderScore(
        fullRow({ id: 1, score: 0, max_score: 100, errors: { error: "x" }, lint_output: "boom" }),
        autograded
      )
    ).toBe(false);
  });

  it("counts a preserved result whose errors carry only the is_warning marker, even with no tests", () => {
    const warning = { is_warning: true, user_visible_message: "Your previous results for this submission were kept." };
    expect(hasRecordedAutograderScore({ id: 1, score: 25, max_score: 50, errors: warning }, autograded)).toBe(true);
    expect(
      hasRecordedAutograderScore(
        fullRow({
          id: 1,
          score: 25,
          max_score: 50,
          errors: warning,
          grader_result_tests: [],
          grader_result_output: []
        }),
        autograded
      )
    ).toBe(true);
  });

  it("does not count the empty 0/0 shell on a no-autograder assignment or a quiz", () => {
    expect(hasRecordedAutograderScore({ id: 1, score: 0, max_score: 0 }, { has_autograder: false })).toBe(false);
    expect(hasRecordedAutograderScore({ id: 1, score: 0, max_score: 0 }, { assignment_type: "quiz" })).toBe(false);
  });

  it("does not count a missing row or missing numbers", () => {
    expect(hasRecordedAutograderScore(null, autograded)).toBe(false);
    expect(hasRecordedAutograderScore({ id: null, score: 5, max_score: 10 }, autograded)).toBe(false);
    expect(hasRecordedAutograderScore({ score: null, max_score: 10 }, autograded)).toBe(false);
    expect(hasRecordedAutograderScore({ score: 5, max_score: null }, autograded)).toBe(false);
  });
});

/**
 * The student dashboard and the Grade tab decide whether an autograder score is real with the same
 * rule. The Grade tab reads grader_results.errors; the dashboard RPC returns grader_run_failed,
 * computed from errors in SQL (graderRunFailedRule.test.ts checks both rules on shared cases).
 */
describe("dashboard and Grade tab agree on the autograder score", () => {
  // missingGraderResult.ts: a workflow that ended without a grader run.
  const placeholder = { score: 0, max_score: 100, errors: { error: "The autograder did not produce a result." } };
  const preserved = { score: 25, max_score: 50, errors: { is_warning: true, user_visible_message: "kept" } };
  const genuineZero = { score: 0, max_score: 10, errors: null };

  function dashboard(result: { score: number; max_score: number; errors: unknown }, hasHandGrading: boolean) {
    return formatLatestSubmissionLabel(
      row({
        has_autograder: true,
        has_hand_grading: hasHandGrading,
        grader_result_id: 7,
        grader_result_score: result.score,
        grader_result_max_score: result.max_score,
        grader_run_failed: graderResultIndicatesFailure(result.errors)
      })
    );
  }

  it.each([
    [
      "a failed-workflow placeholder",
      placeholder,
      false,
      "#1 (Error)",
      "#1 (autograder error, manual grading pending)"
    ],
    [
      "a preserved result with the warning marker",
      preserved,
      true,
      "#1 (25/50)",
      "#1 (25/50 autograder, manual grading pending)"
    ],
    ["a genuine zero", genuineZero, true, "#1 (0/10)", "#1 (0/10 autograder, manual grading pending)"]
  ])("%s", (_name, result, recorded, withoutHandGrading, withHandGrading) => {
    expect(hasRecordedAutograderScore({ id: 7, ...result }, { has_autograder: true })).toBe(recorded);
    expect(dashboard(result, false)).toBe(withoutHandGrading);
    expect(dashboard(result, true)).toBe(withHandGrading);
  });
});

/**
 * "Manual grading pending" and the staff "Provisional" badge belong to the submission that will be
 * graded: the active one. A #NOT-GRADED submission is never graded, and an older submission is
 * no longer the one being graded.
 */
describe("only the active submission is pending manual grading", () => {
  const active = { is_active: true, is_not_graded: false };
  const inactive = { is_active: false, is_not_graded: false };
  const notGraded = { is_active: false, is_not_graded: true };

  it("Grade tab: the note shows for the active, unreleased submission only", () => {
    expect(
      showsManualGradingPending({ viewerIsStaff: false, released: false, hasHandGrading: true, submission: active })
    ).toBe(true);
    expect(
      showsManualGradingPending({ viewerIsStaff: false, released: false, hasHandGrading: true, submission: inactive })
    ).toBe(false);
    expect(
      showsManualGradingPending({ viewerIsStaff: false, released: false, hasHandGrading: true, submission: notGraded })
    ).toBe(false);
    expect(
      showsManualGradingPending({ viewerIsStaff: false, released: true, hasHandGrading: true, submission: active })
    ).toBe(false);
    expect(
      showsManualGradingPending({ viewerIsStaff: false, released: false, hasHandGrading: false, submission: active })
    ).toBe(false);
    expect(
      showsManualGradingPending({
        viewerIsStaff: false,
        released: false,
        hasHandGrading: undefined,
        submission: active
      })
    ).toBe(false);
    expect(
      showsManualGradingPending({ viewerIsStaff: false, released: false, hasHandGrading: true, submission: null })
    ).toBe(false);
  });

  it("Grade tab: staff never get the student's note, which says 'until your grade is released'", () => {
    expect(
      showsManualGradingPending({ viewerIsStaff: true, released: false, hasHandGrading: true, submission: active })
    ).toBe(false);
  });

  it("staff: only the active submission's unreleased total is provisional", () => {
    expect(isGradingTotalProvisional({ released: false }, true, active)).toBe(true);
    expect(isGradingTotalProvisional({ released: false }, true, inactive)).toBe(false);
    expect(isGradingTotalProvisional({ released: false }, true, notGraded)).toBe(false);
    expect(
      formatSubmissionTotalCell({
        review: { released: false, completed_at: "2026-12-20T10:00:00Z" },
        displayedTotal: 40,
        totalPoints: 100,
        viewerIsStaff: true,
        isActive: false,
        isNotGraded: false,
        hasHandGrading: true
      })
    ).toBe("40/100");
  });

  it("dashboard: no note when the fallback submission is inactive, e.g. only #NOT-GRADED history", () => {
    expect(
      formatLatestSubmissionLabel(
        row({
          submission_is_active: false,
          has_hand_grading: true,
          grader_result_id: 7,
          grader_result_score: 5,
          grader_result_max_score: 10
        })
      )
    ).toBe("#1 (5/10)");
    expect(formatLatestSubmissionLabel(row({ submission_is_active: false, has_hand_grading: true }))).toBe(
      "#1 (Pending)"
    );
  });

  it("dashboard: a released total still shows when the student switches the active submission away", () => {
    expect(
      formatLatestSubmissionLabel(row({ submission_is_active: false, has_hand_grading: true, grading_total_score: 88 }))
    ).toBe("#1 (88/100)");
    expect(
      formatLatestSubmissionLabel(row({ submission_is_active: true, has_hand_grading: true, grading_total_score: 88 }))
    ).toBe("#1 (88/100)");
  });
});

describe("formatSubmissionTotalCell without a grade", () => {
  const base = {
    review: null,
    displayedTotal: null,
    totalPoints: 100,
    viewerIsStaff: false,
    hasHandGrading: true
  };
  it("marks a not-for-grading submission", () => {
    expect(formatSubmissionTotalCell({ ...base, isActive: false, isNotGraded: true })).toBe("Not for grading");
  });
  it("shows a dash for an older, inactive submission", () => {
    expect(formatSubmissionTotalCell({ ...base, isActive: false, isNotGraded: false })).toBe("—");
  });
});

describe("showsProvisionalTotalBadge on Assignment Home", () => {
  const provisionalRow = {
    displayedTotal: 40,
    review: { released: false },
    hasHandGrading: true,
    isActive: true,
    isObfuscated: false,
    canShowGradeFor: false
  };

  it("marks an unreleased total on the active submission", () => {
    expect(showsProvisionalTotalBadge(provisionalRow)).toBe(true);
  });

  it("is hidden with the score in obfuscated grades mode, so it does not reveal who has a grade", () => {
    expect(showsProvisionalTotalBadge({ ...provisionalRow, isObfuscated: true })).toBe(false);
  });

  it("shows in obfuscated mode for a student whose grade was revealed", () => {
    expect(showsProvisionalTotalBadge({ ...provisionalRow, isObfuscated: true, canShowGradeFor: true })).toBe(true);
  });

  it("is absent without a total, after release, without hand grading, or for an inactive submission", () => {
    expect(showsProvisionalTotalBadge({ ...provisionalRow, displayedTotal: null })).toBe(false);
    expect(showsProvisionalTotalBadge({ ...provisionalRow, review: { released: true } })).toBe(false);
    expect(showsProvisionalTotalBadge({ ...provisionalRow, hasHandGrading: false })).toBe(false);
    expect(showsProvisionalTotalBadge({ ...provisionalRow, hasHandGrading: undefined })).toBe(false);
    expect(showsProvisionalTotalBadge({ ...provisionalRow, isActive: false })).toBe(false);
  });
});
