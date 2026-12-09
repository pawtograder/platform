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
    expect(priorGradedSubmissionMessage(summary, 100)).toBeNull();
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
    expect(priorGradedSubmissionMessage(summary, 100)).toBe(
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
    expect(priorGradedSubmissionMessage(summary, 100)).toBe(
      "Your earlier submission #1 has feedback available. The score shown is for your active submission #2."
    );
  });
});
