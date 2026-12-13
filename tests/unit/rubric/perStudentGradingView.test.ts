import {
  assignToStudentPartOwner,
  commentInScope,
  criterionScopeForTarget,
  displayedTotalForTarget,
  gradeLedgerBreakdownFromReview,
  handGradingContributionFromReview,
  isPerStudentLineCapped,
  resolveHandGradingTarget,
  scopedHandGradingTotals
} from "@/lib/rubric/perStudentGradingView";

const ALICE = "alice";
const BOB = "bob";

describe("resolveHandGradingTarget", () => {
  it("shows a student their own slice", () => {
    expect(
      resolveHandGradingTarget({
        isStaffViewer: false,
        viewerProfileId: BOB,
        submissionProfileId: ALICE,
        isGroupSubmission: true
      })
    ).toBe(BOB);
  });

  it("shows staff the submitter on a non-group submission and the aggregate on a group one", () => {
    const staff = { isStaffViewer: true, viewerProfileId: "staff", submissionProfileId: ALICE };
    expect(resolveHandGradingTarget({ ...staff, isGroupSubmission: false })).toBe(ALICE);
    expect(resolveHandGradingTarget({ ...staff, isGroupSubmission: true })).toBeNull();
  });
});

describe("assignToStudentPartOwner", () => {
  it("uses the stored assignment", () => {
    expect(assignToStudentPartOwner(7, { "7": BOB }, true, ALICE)).toBe(BOB);
    expect(assignToStudentPartOwner(7, { "7": BOB }, false, ALICE)).toBe(BOB);
  });

  it("gives an unassigned part to the submitter only on a non-group submission", () => {
    expect(assignToStudentPartOwner(7, null, false, ALICE)).toBe(ALICE);
    expect(assignToStudentPartOwner(7, { "7": "" }, false, ALICE)).toBe(ALICE);
    expect(assignToStudentPartOwner(7, {}, true, ALICE)).toBeNull();
  });
});

describe("criterionScopeForTarget", () => {
  const base = { assignments: { "2": BOB }, isGroupSubmission: true, submissionProfileId: ALICE };
  const shared = { id: 1, is_individual_grading: false, is_assign_to_student: false };
  const assigned = { id: 2, is_individual_grading: false, is_assign_to_student: true };
  const individual = { id: 3, is_individual_grading: true, is_assign_to_student: false };

  it("counts every comment on shared parts", () => {
    expect(criterionScopeForTarget({ ...base, part: shared, target: ALICE })).toEqual({ kind: "all_comments" });
  });

  it("excludes a part assigned to a groupmate and includes one assigned to the viewer", () => {
    expect(criterionScopeForTarget({ ...base, part: assigned, target: ALICE })).toEqual({ kind: "excluded" });
    expect(criterionScopeForTarget({ ...base, part: assigned, target: BOB })).toEqual({ kind: "all_comments" });
  });

  it("excludes an unassigned assign-to-student part on a group submission", () => {
    expect(criterionScopeForTarget({ ...base, assignments: {}, part: assigned, target: ALICE })).toEqual({
      kind: "excluded"
    });
  });

  it("targets individual parts at the viewer", () => {
    expect(criterionScopeForTarget({ ...base, part: individual, target: BOB })).toEqual({
      kind: "targeted_comments",
      target: BOB
    });
  });

  it("shows everything in the aggregate view or when the part is unknown", () => {
    expect(criterionScopeForTarget({ ...base, part: assigned, target: null })).toEqual({ kind: "all_comments" });
    expect(criterionScopeForTarget({ ...base, part: undefined, target: ALICE })).toEqual({ kind: "all_comments" });
  });
});

describe("commentInScope", () => {
  const targeted = { kind: "targeted_comments" as const, target: ALICE };

  it("keeps only the viewer's comments on an individual part of a group submission", () => {
    expect(commentInScope({ target_student_profile_id: ALICE }, targeted, true)).toBe(true);
    expect(commentInScope({ target_student_profile_id: BOB }, targeted, true)).toBe(false);
    expect(commentInScope({ target_student_profile_id: null }, targeted, true)).toBe(false);
  });

  it("keeps untargeted comments on a non-group submission", () => {
    expect(commentInScope({ target_student_profile_id: null }, targeted, false)).toBe(true);
  });

  it("follows the all/excluded scopes regardless of target", () => {
    expect(commentInScope({ target_student_profile_id: BOB }, { kind: "all_comments" }, true)).toBe(true);
    expect(commentInScope({ target_student_profile_id: null }, { kind: "excluded" }, false)).toBe(false);
  });
});

describe("handGradingContributionFromReview", () => {
  it("takes the student's line minus autograde, shared tweak, and their own per-student tweak", () => {
    expect(
      handGradingContributionFromReview(
        {
          total_score: 150,
          total_autograde_score: 40,
          tweak: 5,
          per_student_tweaks: { [ALICE]: -3, [BOB]: 10 },
          per_student_grading_totals: { [ALICE]: 72, [BOB]: 95 }
        },
        ALICE
      )
    ).toBe(30);
  });

  it("uses total_score minus every per-student tweak for the aggregate view", () => {
    expect(
      handGradingContributionFromReview(
        {
          total_score: 60,
          total_autograde_score: 20,
          tweak: 2,
          per_student_tweaks: { [ALICE]: -3, [BOB]: "1" }
        },
        null
      )
    ).toBe(40);
  });

  it("falls back to total_score when the student has no line", () => {
    expect(handGradingContributionFromReview({ total_score: 50, total_autograde_score: 20 }, ALICE)).toBe(30);
  });

  it("returns an individual_scores slice as-is", () => {
    expect(handGradingContributionFromReview({ total_score: 99, individual_scores: { [ALICE]: 8 } }, ALICE)).toBe(8);
  });

  it("reflects the DB floor rather than going negative past it", () => {
    // Hand deductions of -30 with autograde 10 floor the total at 0, so hand contributes -10.
    expect(handGradingContributionFromReview({ total_score: 0, total_autograde_score: 10 }, null)).toBe(-10);
  });

  it("returns null with no review or no score", () => {
    expect(handGradingContributionFromReview(null, ALICE)).toBeNull();
    expect(handGradingContributionFromReview({ total_score: null }, ALICE)).toBeNull();
  });

  it("rounds float noise", () => {
    expect(handGradingContributionFromReview({ total_score: 0.3, total_autograde_score: 0.1 }, null)).toBe(0.2);
  });
});

describe("isPerStudentLineCapped", () => {
  const base = { capsToAssignmentPoints: true, maxPoints: 100, sharedBase: 90, individual: 20, perStudentTweak: 0 };

  it("is true when the rubric caps and the line was cut to the maximum", () => {
    expect(isPerStudentLineCapped({ ...base, line: 100 })).toBe(true);
  });

  it("is false when the rubric does not cap", () => {
    expect(isPerStudentLineCapped({ ...base, capsToAssignmentPoints: false, line: 100 })).toBe(false);
  });

  it("is false when a negative per-student tweak lowered the line", () => {
    expect(isPerStudentLineCapped({ ...base, individual: 5, perStudentTweak: -10, line: 85 })).toBe(false);
  });

  it("is false when the 0 floor raised a negative line", () => {
    expect(isPerStudentLineCapped({ ...base, sharedBase: -5, individual: 0, line: 0 })).toBe(false);
  });

  it("is false when the line equals the maximum without exceeding it", () => {
    expect(isPerStudentLineCapped({ ...base, sharedBase: 80, individual: 20, line: 100 })).toBe(false);
  });

  it("counts a positive per-student tweak toward the uncapped line", () => {
    expect(isPerStudentLineCapped({ ...base, sharedBase: 80, individual: 15, perStudentTweak: 10, line: 100 })).toBe(
      true
    );
  });
});

describe("scopedHandGradingTotals", () => {
  const all = { kind: "all_comments" } as const;

  it("keeps the maximum in the same scope as the earned total when a criterion's checks are hidden", () => {
    // Two 5-point deduct-from-total criteria: one visible, one whose only checks are unapplied
    // if_applied checks (hidden). The DB counts both (10 earned), so the maximum must be 10, not 5.
    const totals = scopedHandGradingTotals([
      { scope: all, visible: true, hasChecks: true, earned: 5, max: 5 },
      { scope: all, visible: false, hasChecks: true, earned: 5, max: 5 }
    ]);
    expect(totals).toEqual({ totalEarned: 10, totalMax: 10, anyVisible: true });
  });

  it("leaves out another student's assign-to-student part and criteria without checks", () => {
    const totals = scopedHandGradingTotals([
      { scope: all, visible: true, hasChecks: true, earned: 3, max: 4 },
      { scope: { kind: "excluded" }, visible: false, hasChecks: true, earned: 6, max: 6 },
      { scope: all, visible: false, hasChecks: false, earned: 7, max: 7 }
    ]);
    expect(totals).toEqual({ totalEarned: 3, totalMax: 4, anyVisible: true });
  });

  it("reports nothing visible when no criterion is", () => {
    expect(
      scopedHandGradingTotals([{ scope: all, visible: false, hasChecks: true, earned: 2, max: 2 }]).anyVisible
    ).toBe(false);
  });
});

describe("grade ledger reconciliation", () => {
  // 8 hand-graded points, a +2 individual tweak for Alice, 5 autograder points, +1 shared tweak.
  const review = {
    total_score: 18,
    total_autograde_score: 5,
    tweak: 1,
    per_student_tweaks: { [ALICE]: 2, [BOB]: -1 },
    per_student_grading_totals: { [ALICE]: 16, [BOB]: 13 }
  };

  /** auto + hand + tweak + individual adjustment, i.e. what the ledger's breakdown line adds up to. */
  function sumOfTerms(b: NonNullable<ReturnType<typeof gradeLedgerBreakdownFromReview>>): number {
    return Math.round(((b.auto ?? 0) + b.hand + b.tweak + b.individualTweak) * 100) / 100;
  }

  it("separates the individual tweak from hand grading, so the terms add up to the total", () => {
    const ledger = gradeLedgerBreakdownFromReview(review, ALICE, 5)!;
    expect(ledger).toEqual({ source: "per_student_line", total: 16, auto: 5, hand: 8, tweak: 1, individualTweak: 2 });
    expect(sumOfTerms(ledger)).toBe(16);
    expect(displayedTotalForTarget(review, ALICE)).toBe(ledger.total);
    expect(handGradingContributionFromReview(review, ALICE, 5)).toBe(ledger.hand);
  });

  it("uses the sum of per-student tweaks for the aggregate view", () => {
    const ledger = gradeLedgerBreakdownFromReview(review, null, 5)!;
    expect(ledger.source).toBe("total_score");
    expect(ledger.individualTweak).toBe(1);
    expect(sumOfTerms(ledger)).toBe(18);
  });

  it("shows a legacy individual_scores slice as hand grading alone, with no autograder or adjustment term", () => {
    // Before, the headline was the slice (8) while the breakdown read 20 autograder + 8 hand grading.
    const legacy = { total_score: 40, total_autograde_score: 20, tweak: 3, individual_scores: { [ALICE]: 8 } };
    const ledger = gradeLedgerBreakdownFromReview(legacy, ALICE, 20)!;
    expect(ledger).toEqual({ source: "individual_slice", total: 8, auto: null, hand: 8, tweak: 0, individualTweak: 0 });
    expect(sumOfTerms(ledger)).toBe(displayedTotalForTarget(legacy, ALICE));
    expect(handGradingContributionFromReview(legacy, ALICE, 20)).toBe(8);
  });

  it("counts every per-student tweak when a student without a line falls back to total_score", () => {
    // total_score carries Alice's +2 and Bob's -1. Before, hand grading subtracted both while the
    // individual adjustment term showed only Alice's +2, so the terms summed to 19, not 18.
    const noLines = { ...review, per_student_grading_totals: null };
    const ledger = gradeLedgerBreakdownFromReview(noLines, ALICE, 5)!;
    expect(ledger.source).toBe("total_score");
    expect(ledger.individualTweak).toBe(1);
    expect(ledger.hand).toBe(11);
    expect(sumOfTerms(ledger)).toBe(18);
    expect(displayedTotalForTarget(noLines, ALICE)).toBe(18);
  });

  it("adds up for every score source", () => {
    const sources = [
      review,
      { ...review, per_student_grading_totals: null, individual_scores: { [ALICE]: 7.5 } },
      { ...review, per_student_grading_totals: null, individual_scores: null }
    ];
    for (const r of sources) {
      for (const target of [ALICE, BOB, null]) {
        const ledger = gradeLedgerBreakdownFromReview(r, target, 5)!;
        expect(sumOfTerms(ledger)).toBe(ledger.total);
        expect(displayedTotalForTarget(r, target)).toBe(ledger.total);
      }
    }
  });

  it("uses the caller's autograder amount when given", () => {
    expect(handGradingContributionFromReview({ ...review, total_autograde_score: null }, ALICE, 5)).toBe(8);
    expect(handGradingContributionFromReview({ ...review, total_autograde_score: null }, ALICE)).toBe(13);
  });

  it("reads nothing from a missing review", () => {
    expect(gradeLedgerBreakdownFromReview(null, ALICE)).toBeNull();
    expect(displayedTotalForTarget(undefined, ALICE)).toBeNull();
  });
});
