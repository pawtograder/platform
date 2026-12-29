import {
  activeSubmissionHref,
  AssignmentFeedbackSummary,
  displayedGradingScore,
  displayedScoreIsActiveSubmissions,
  feedbackSummaryForColumn,
  otherSubmissionAdjective,
  priorGradedSubmissionMessage,
  StudentSubmissionFeedbackRow,
  summarizeStudentSubmissionFeedback
} from "@/lib/studentSubmissionFeedback";

function row(overrides: Partial<StudentSubmissionFeedbackRow>): StudentSubmissionFeedbackRow {
  return {
    submission_id: 1,
    assignment_id: 10,
    assignment_group_id: null,
    ordinal: 1,
    is_active: false,
    created_at: "2026-12-01T00:00:00Z",
    grading_review_released: false,
    grading_released_at: null,
    grading_total_score: null,
    grading_per_student_grading_totals: null,
    grading_individual_scores: null,
    has_released_feedback: false,
    assignment_total_points: 100,
    ...overrides
  };
}

describe("summarizeStudentSubmissionFeedback", () => {
  it("finds the newest graded submission that is not the active one", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({
          submission_id: 1,
          ordinal: 1,
          has_released_feedback: true,
          grading_review_released: true,
          grading_total_score: 60
        }),
        row({
          submission_id: 2,
          ordinal: 2,
          has_released_feedback: true,
          grading_review_released: true,
          grading_total_score: 80
        }),
        row({ submission_id: 3, ordinal: 3, is_active: true })
      ],
      "student"
    ).get(10)!;
    expect(summary.active).toEqual({ submissionId: 3, ordinal: 3, hasFeedback: false, assignmentGroupId: null });
    expect(summary.graded.map((g) => g.ordinal)).toEqual([2, 1]);
    expect(summary.latestPriorGraded).toMatchObject({ submissionId: 2, score: 80 });
  });

  it("has no prior graded submission when only the active one has feedback", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({
          submission_id: 5,
          ordinal: 2,
          is_active: true,
          has_released_feedback: true,
          grading_review_released: true,
          grading_total_score: 90
        })
      ],
      "student"
    ).get(10)!;
    expect(summary.active?.hasFeedback).toBe(true);
    expect(summary.latestPriorGraded).toBeNull();
    expect(priorGradedSubmissionMessage(summary)).toBeNull();
  });

  it("reads the per-student total for split-graded reviews", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({
          has_released_feedback: true,
          grading_review_released: true,
          grading_total_score: 100,
          grading_per_student_grading_totals: { student: 92, other: 100 }
        })
      ],
      "student"
    ).get(10)!;
    expect(summary.graded[0].score).toBe(92);
  });

  it("reports no score for feedback that is not a grading release", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [row({ has_released_feedback: true, grading_review_released: false, grading_total_score: null })],
      "student"
    ).get(10)!;
    expect(summary.graded[0].score).toBeNull();
  });
});

describe("priorGradedSubmissionMessage", () => {
  const rows = [
    row({
      submission_id: 1,
      ordinal: 1,
      has_released_feedback: true,
      grading_review_released: true,
      grading_total_score: 77
    }),
    row({ submission_id: 2, ordinal: 2, is_active: true })
  ];

  it("names the earlier score and says the active submission has no released feedback", () => {
    const summary = summarizeStudentSubmissionFeedback(rows, "student").get(10)!;
    expect(priorGradedSubmissionMessage(summary, { scoreIsActiveSubmissions: true })).toBe(
      "Your earlier submission #1 was graded 77/100, and its feedback is available. The score shown is for your active submission #2, which has no released feedback yet."
    );
  });

  it("never says the active submission was not graded, since grading can finish unreleased", () => {
    const summary = summarizeStudentSubmissionFeedback(rows, "student").get(10)!;
    for (const scoreIsActiveSubmissions of [true, false]) {
      expect(priorGradedSubmissionMessage(summary, { scoreIsActiveSubmissions })).not.toMatch(/not been graded/);
    }
  });

  it("does not attribute the shown value to the active submission unless told it is that score", () => {
    const summary = summarizeStudentSubmissionFeedback(rows, "student").get(10)!;
    expect(priorGradedSubmissionMessage(summary)).toBe(
      "Your earlier submission #1 was graded 77/100, and its feedback is available. Your active submission #2 has no released feedback yet."
    );
  });

  it("keeps only the earlier feedback when the active submission has feedback and the score is not its own", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [rows[0], row({ submission_id: 2, ordinal: 2, is_active: true, has_released_feedback: true })],
      "student"
    ).get(10)!;
    expect(priorGradedSubmissionMessage(summary, { scoreIsActiveSubmissions: false })).toBe(
      "Your earlier submission #1 was graded 77/100, and its feedback is available."
    );
  });

  it("omits the score when the earlier feedback has none", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({ submission_id: 1, ordinal: 1, has_released_feedback: true }),
        row({ submission_id: 2, ordinal: 2, is_active: true, has_released_feedback: true })
      ],
      "student"
    ).get(10)!;
    expect(priorGradedSubmissionMessage(summary, { scoreIsActiveSubmissions: true })).toBe(
      "Your earlier submission #1 has feedback available. The score shown is for your active submission #2."
    );
  });
});

describe("review follow-ups", () => {
  it("orders by creation time, not ordinal, when individual and group counters mix", () => {
    // Individual #3 came first; then the student joined a group, graded #1, active ungraded #2.
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({ submission_id: 3, ordinal: 3, created_at: "2026-11-01T00:00:00Z", has_released_feedback: true }),
        row({
          submission_id: 11,
          ordinal: 1,
          assignment_group_id: 7,
          created_at: "2026-11-10T00:00:00Z",
          has_released_feedback: true
        }),
        row({
          submission_id: 12,
          ordinal: 2,
          assignment_group_id: 7,
          created_at: "2026-11-12T00:00:00Z",
          is_active: true
        })
      ],
      "student"
    ).get(10)!;
    expect(summary.latestPriorGraded?.submissionId).toBe(11);
    expect(summary.graded.map((g) => g.submissionId)).toEqual([11, 3]);
  });

  it("shows a shared total when no student is given, but not a split total", () => {
    const rows2 = [
      row({ submission_id: 1, has_released_feedback: true, grading_review_released: true, grading_total_score: 77 }),
      row({
        submission_id: 2,
        assignment_id: 20,
        has_released_feedback: true,
        grading_review_released: true,
        grading_total_score: 100,
        grading_per_student_grading_totals: { a: 90, b: 100 }
      })
    ];
    const summary = summarizeStudentSubmissionFeedback(rows2, null);
    expect(summary.get(10)!.graded[0].score).toBe(77);
    expect(summary.get(20)!.graded[0].score).toBeNull();
  });

  it("uses the assignment total, and drops the active-score attribution while What If is shown", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({
          submission_id: 1,
          ordinal: 1,
          has_released_feedback: true,
          grading_review_released: true,
          grading_total_score: 8,
          assignment_total_points: 10
        }),
        row({
          submission_id: 2,
          ordinal: 2,
          created_at: "2026-12-02T00:00:00Z",
          is_active: true,
          assignment_total_points: 10
        })
      ],
      "student"
    ).get(10)!;
    const scoreIsActiveSubmissions = displayedScoreIsActiveSubmissions({
      showingWhatIf: true,
      showingOverride: false,
      showingNumericScore: true,
      dependsOnOtherColumns: false
    });
    expect(priorGradedSubmissionMessage(summary, { scoreIsActiveSubmissions })).toBe(
      "Your earlier submission #1 was graded 8/10, and its feedback is available. Your active submission #2 has no released feedback yet."
    );
  });

  it("orders two submissions from the same millisecond by microseconds, as the SQL does", () => {
    // The newer submission has the smaller id, so an id tie-break alone would pick the older one.
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({
          submission_id: 9,
          ordinal: 1,
          created_at: "2026-12-01T10:00:00.123100+00:00",
          has_released_feedback: true
        }),
        row({
          submission_id: 8,
          ordinal: 2,
          created_at: "2026-12-01T10:00:00.123900+00:00",
          has_released_feedback: true
        }),
        row({ submission_id: 10, ordinal: 3, created_at: "2026-12-02T00:00:00+00:00", is_active: true })
      ],
      "student"
    ).get(10)!;
    expect(summary.graded.map((g) => g.submissionId)).toEqual([8, 9]);
    expect(summary.latestPriorGraded?.submissionId).toBe(8);
  });
});

describe("submissions newer than the active one", () => {
  // The student switched the active submission back to #1 after #2 was graded.
  const rows = [
    row({ submission_id: 1, ordinal: 1, created_at: "2026-12-01T00:00:00Z", is_active: true }),
    row({
      submission_id: 2,
      ordinal: 2,
      created_at: "2026-12-02T00:00:00Z",
      has_released_feedback: true,
      grading_review_released: true,
      grading_total_score: 85
    })
  ];

  it("marks a graded submission created after the active one as newer, not earlier", () => {
    const summary = summarizeStudentSubmissionFeedback(rows, "student").get(10)!;
    expect(summary.latestPriorGraded).toMatchObject({ submissionId: 2, relationToActive: "newer" });
    expect(otherSubmissionAdjective(summary.latestPriorGraded!)).toBe("newer");
    expect(priorGradedSubmissionMessage(summary, { scoreIsActiveSubmissions: true })).toBe(
      "Your newer submission #2 was graded 85/100, and its feedback is available. The score shown is for your active submission #1, which has no released feedback yet."
    );
  });

  it("marks older submissions earlier and the active one active", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({ submission_id: 1, ordinal: 1, created_at: "2026-12-01T00:00:00Z", has_released_feedback: true }),
        row({
          submission_id: 2,
          ordinal: 2,
          created_at: "2026-12-02T00:00:00Z",
          is_active: true,
          has_released_feedback: true
        }),
        row({ submission_id: 3, ordinal: 3, created_at: "2026-12-03T00:00:00Z", has_released_feedback: true })
      ],
      "student"
    ).get(10)!;
    expect(summary.graded.map((g) => [g.submissionId, g.relationToActive])).toEqual([
      [3, "newer"],
      [2, "active"],
      [1, "earlier"]
    ]);
  });

  it("says other submission when there is no active submission to compare with", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [row({ submission_id: 4, ordinal: 1, has_released_feedback: true })],
      "student"
    ).get(10)!;
    expect(summary.latestPriorGraded?.relationToActive).toBe("other");
    expect(priorGradedSubmissionMessage(summary)).toBe("Your other submission #1 has feedback available.");
  });
});

describe("feedbackSummaryForColumn", () => {
  const summaries = new Map<number, AssignmentFeedbackSummary>(
    [10, 20].map((assignmentId) => [
      assignmentId,
      { assignmentId, totalPoints: 100, active: null, graded: [], latestPriorGraded: null }
    ])
  );

  it("returns the summary for a column that reports on one assignment", () => {
    expect(feedbackSummaryForColumn(summaries, [20])?.assignmentId).toBe(20);
  });

  it("returns nothing for a column calculated from several assignments", () => {
    expect(feedbackSummaryForColumn(summaries, [10, 20])).toBeUndefined();
    expect(feedbackSummaryForColumn(summaries, [30, 20])).toBeUndefined();
  });

  it("returns nothing for a column with no assignment, or before the summaries load", () => {
    expect(feedbackSummaryForColumn(summaries, [])).toBeUndefined();
    expect(feedbackSummaryForColumn(undefined, [10])).toBeUndefined();
  });
});

describe("displayedScoreIsActiveSubmissions", () => {
  const own = {
    showingWhatIf: false,
    showingOverride: false,
    showingNumericScore: true,
    dependsOnOtherColumns: false
  };

  it("is true for a computed score from a column that reports on the assignment alone", () => {
    expect(displayedScoreIsActiveSubmissions(own)).toBe(true);
  });

  it.each([
    ["a What If value", { showingWhatIf: true }],
    ["an instructor override", { showingOverride: true }],
    ["a status such as Submitted", { showingNumericScore: false }],
    ["a calculation that also reads other gradebook columns", { dependsOnOtherColumns: true }]
  ])("is false when the cell shows %s", (_label, change) => {
    expect(displayedScoreIsActiveSubmissions({ ...own, ...change })).toBe(false);
  });
});

describe("activeSubmissionHref", () => {
  const summary: AssignmentFeedbackSummary = {
    assignmentId: 10,
    totalPoints: 100,
    active: { submissionId: 2, ordinal: 2, hasFeedback: false },
    graded: [],
    latestPriorGraded: null
  };

  it("links to the refreshed active submission rather than the one loaded with the gradebook", () => {
    expect(activeSubmissionHref(5, summary, "/course/5/assignments/10/submissions/1")).toBe(
      "/course/5/assignments/10/submissions/2"
    );
  });

  it("falls back to the gradebook's link with no feedback summary or no active submission", () => {
    const fallback = "/course/5/assignments/10/submissions/1";
    expect(activeSubmissionHref(5, undefined, fallback)).toBe(fallback);
    expect(activeSubmissionHref(5, { ...summary, active: null }, fallback)).toBe(fallback);
    expect(activeSubmissionHref(5, undefined, null)).toBeNull();
  });
});

describe("gradingReleased", () => {
  it("tells a released grade apart from feedback that is only comments on another review", () => {
    const summary = summarizeStudentSubmissionFeedback(
      [
        row({ submission_id: 2, ordinal: 2, has_released_feedback: true, grading_review_released: false }),
        row({
          submission_id: 1,
          ordinal: 1,
          created_at: "2026-11-01T00:00:00Z",
          has_released_feedback: true,
          grading_review_released: true,
          grading_total_score: 80
        })
      ],
      "student"
    ).get(10)!;
    expect(summary.graded.map((g) => [g.submissionId, g.gradingReleased])).toEqual([
      [2, false],
      [1, true]
    ]);
  });
});

describe("displayedGradingScore", () => {
  const split = { total_score: 90, per_student_grading_totals: { a: 90, b: 70 }, individual_scores: null };

  it("shows each student their own total from a split review", () => {
    expect(displayedGradingScore(split, "b")).toBe(70);
  });

  it("shows no score for a split review when there is no one student", () => {
    expect(displayedGradingScore(split, null)).toBeNull();
    expect(
      displayedGradingScore({ ...split, per_student_grading_totals: {}, individual_scores: { a: 3 } }, null)
    ).toBeNull();
  });

  it("shows the shared total of an unsplit review when there is no one student", () => {
    expect(
      displayedGradingScore({ total_score: 85, per_student_grading_totals: {}, individual_scores: null }, null)
    ).toBe(85);
  });
});
