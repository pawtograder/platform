import {
  codeWalkColumnPrefix,
  codeWalkExportCell,
  codeWalkStatus,
  CodeWalkReviewState
} from "@/lib/codeWalkExportStatus";

function review(overrides: Partial<CodeWalkReviewState> = {}): CodeWalkReviewState {
  return {
    review_id: 1,
    rubric_id: 10,
    submission_id: 100,
    completed_at: null,
    completed_by: null,
    released: false,
    score: 0,
    comment_count: 0,
    comment_author_ids: [],
    ...overrides
  };
}

describe("codeWalkStatus", () => {
  it("reports students without an active submission", () => {
    expect(codeWalkStatus(null, undefined)).toBe("no_submission");
    expect(codeWalkStatus(undefined, review())).toBe("no_submission");
  });

  it("reports a submission with no code-walk review row", () => {
    expect(codeWalkStatus(100, undefined)).toBe("no_code_walk_review");
  });

  it("separates not started from in progress by rubric comments", () => {
    expect(codeWalkStatus(100, review())).toBe("not_started");
    expect(codeWalkStatus(100, review({ comment_count: 2 }))).toBe("in_progress");
  });

  it("reports completed reviews by release state", () => {
    const completed = { completed_at: "2026-11-30T23:49:46Z", comment_count: 3 };
    expect(codeWalkStatus(100, review(completed))).toBe("completed_not_released");
    expect(codeWalkStatus(100, review({ ...completed, released: true }))).toBe("released");
  });

  it("flags a review released before it was completed", () => {
    expect(codeWalkStatus(100, review({ released: true }))).toBe("released_not_completed");
  });
});

describe("codeWalkExportCell", () => {
  const names = new Map([
    ["p1", "Grader One"],
    ["p2", "Grader Two"]
  ]);
  const name = (id: string) => names.get(id) ?? id;

  it("resolves the completer and dedupes and sorts comment authors", () => {
    const cell = codeWalkExportCell(
      100,
      review({
        completed_at: "2026-11-30T23:49:46Z",
        completed_by: "p2",
        score: 2.6,
        comment_count: 3,
        comment_author_ids: ["p2", "p1", "p2"]
      }),
      name
    );
    expect(cell).toEqual({
      status: "completed_not_released",
      score: 2.6,
      completed_by: "Grader Two",
      completed_at: "2026-11-30T23:49:46Z",
      released: false,
      comment_authors: "Grader One; Grader Two"
    });
  });

  it("leaves review fields empty when there is no review", () => {
    expect(codeWalkExportCell(null, undefined, name)).toEqual({
      status: "no_submission",
      score: null,
      completed_by: "",
      completed_at: "",
      released: null,
      comment_authors: ""
    });
  });
});

describe("codeWalkColumnPrefix", () => {
  it("uses a plain prefix for a single rubric and the rubric name otherwise", () => {
    const rubric = { id: 1, name: "Code Walk A5" };
    expect(codeWalkColumnPrefix(rubric, 1)).toBe("code_walk");
    expect(codeWalkColumnPrefix(rubric, 2)).toBe("code_walk (Code Walk A5)");
  });
});
