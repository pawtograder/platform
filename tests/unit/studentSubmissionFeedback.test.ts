import {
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
    expect(summary.active).toEqual({ submissionId: 3, ordinal: 3, hasFeedback: false });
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

  it("names the earlier score and says the active submission is ungraded", () => {
    const summary = summarizeStudentSubmissionFeedback(rows, "student").get(10)!;
    expect(priorGradedSubmissionMessage(summary)).toBe(
      "Your earlier submission #1 was graded 77/100, and its feedback is available. The score shown is for your active submission #2, which has not been graded yet."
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
    expect(priorGradedSubmissionMessage(summary)).toBe(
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

  it("uses the assignment total, and drops the active-score sentence while What If is shown", () => {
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
    expect(priorGradedSubmissionMessage(summary, { showingWhatIf: true })).toBe(
      "Your earlier submission #1 was graded 8/10, and its feedback is available."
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
