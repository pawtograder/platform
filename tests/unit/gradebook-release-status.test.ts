/**
 * @jest-environment node
 */
import {
  assignmentDependencyReleaseFor,
  assignmentPublicScoresBySlug,
  calculatedColumnVisibility,
  calculatedColumnVisibilityNote,
  expressionsCallFunction,
  leafDependencyColumnsReleased,
  normalCellHiddenFromStudent
} from "@/lib/gradebookReleaseStatus";

// #524: a calculated column's header says whether students see what staff see.
describe("calculatedColumnVisibility", () => {
  const none = { state: "none" } as const;
  const assignments = (state: "released" | "not_released" | "mixed", released: number, graded: number) =>
    ({ state, released, graded }) as const;

  it("follows the assignment state for an assignment column", () => {
    const only = (a: ReturnType<typeof assignments>) =>
      calculatedColumnVisibility({ hasColumnDependencies: false, columnDependenciesReleased: true, assignments: a });
    expect(only(assignments("released", 3, 3))).toBe("released");
    expect(only(assignments("not_released", 0, 3))).toBe("not_released");
    expect(only(assignments("mixed", 1, 3))).toBe("mixed");
  });

  it("follows the gradebook columns when there are no assignments", () => {
    expect(
      calculatedColumnVisibility({ hasColumnDependencies: true, columnDependenciesReleased: true, assignments: none })
    ).toBe("released");
    expect(
      calculatedColumnVisibility({ hasColumnDependencies: true, columnDependenciesReleased: false, assignments: none })
    ).toBe("mixed");
    // A constant expression hides nothing.
    expect(
      calculatedColumnVisibility({ hasColumnDependencies: false, columnDependenciesReleased: true, assignments: none })
    ).toBe("released");
  });

  it("is mixed when columns and assignments disagree", () => {
    expect(
      calculatedColumnVisibility({
        hasColumnDependencies: true,
        columnDependenciesReleased: true,
        assignments: assignments("not_released", 0, 2)
      })
    ).toBe("mixed");
    expect(
      calculatedColumnVisibility({
        hasColumnDependencies: true,
        columnDependenciesReleased: true,
        assignments: assignments("released", 2, 2)
      })
    ).toBe("released");
  });

  it("is unknown until the assignment summary loads", () => {
    expect(
      calculatedColumnVisibility({
        hasColumnDependencies: true,
        columnDependenciesReleased: true,
        assignments: { state: "unknown" }
      })
    ).toBe("unknown");
  });

  it("never claims students see the same value when an assignment is unreleased", () => {
    const note = calculatedColumnVisibilityNote("not_released", assignments("not_released", 0, 2));
    expect(note).not.toMatch(/same value/);
    expect(note).toContain("0 of 2 students' reviews");
    expect(calculatedColumnVisibilityNote("released", assignments("released", 2, 2))).toMatch(/same value/);
    expect(calculatedColumnVisibilityNote("released", none)).not.toContain("reviews released");
  });
});

// Review on #809, item 4: the eye-off marker ("students see a different value") only on normal columns.
describe("normalCellHiddenFromStudent", () => {
  const cell = (released: boolean, score: number | null = 8) => ({ released, score, score_override: null });
  const normal = { score_expression: null, instructor_only: false };

  it("flags an unreleased scored cell of a normal column", () => {
    expect(normalCellHiddenFromStudent(normal, cell(false))).toBe(true);
    expect(normalCellHiddenFromStudent(normal, cell(true))).toBe(false);
    expect(normalCellHiddenFromStudent(normal, cell(false, null))).toBe(false);
  });

  it("never flags a calculated column, whatever its private released flag says", () => {
    // A total built from other columns keeps column.released=false on every row.
    expect(normalCellHiddenFromStudent({ score_expression: "sum(...)", instructor_only: false }, cell(false))).toBe(
      false
    );
    // An assignment column's private row says released=true wherever a score exists.
    expect(
      normalCellHiddenFromStudent({ score_expression: 'assignments("hw-1")', instructor_only: false }, cell(true))
    ).toBe(false);
  });

  it("leaves staff-only columns to their header badge", () => {
    expect(normalCellHiddenFromStudent({ score_expression: null, instructor_only: true }, cell(false))).toBe(false);
  });
});

// Review on #809, item 5: calculated dependencies don't make every total "Partly released".
describe("leafDependencyColumnsReleased", () => {
  const col = (
    id: number,
    extra: { score_expression?: string; instructor_only?: boolean; released?: boolean } = {}
  ) => ({
    id,
    score_expression: extra.score_expression ?? null,
    instructor_only: extra.instructor_only ?? false,
    released: extra.released ?? false
  });
  const rows: Record<number, { released: boolean }[]> = {
    1: [{ released: true }, { released: true }],
    // An assignment column: rows are false where the score is missing.
    2: [{ released: true }, { released: false }],
    3: [{ released: true }, { released: false }],
    4: [{ released: false }]
  };
  const rowsFor = (id: number) => rows[id] ?? [];

  it("ignores calculated dependencies", () => {
    expect(leafDependencyColumnsReleased([col(1), col(2, { score_expression: 'assignments("hw")' })], rowsFor)).toBe(
      true
    );
  });

  it("checks normal columns by their rows", () => {
    expect(leafDependencyColumnsReleased([col(1), col(3)], rowsFor)).toBe(false);
  });

  it("checks staff-only columns, calculated or not", () => {
    expect(leafDependencyColumnsReleased([col(4, { score_expression: "1", instructor_only: true })], rowsFor)).toBe(
      false
    );
  });

  it("falls back to the column flag without rows, and a missing column is not released", () => {
    expect(leafDependencyColumnsReleased([col(9, { released: true })], rowsFor)).toBe(true);
    expect(leafDependencyColumnsReleased([undefined], rowsFor)).toBe(false);
  });
});

// Review on #809, item 9: only the referenced review rounds count.
describe("assignmentDependencyReleaseFor", () => {
  const summary = new Map([
    [
      10,
      new Map([
        ["grading-review", { graded: 3, released: 3 }],
        ["self-review", { graded: 3, released: 0 }]
      ])
    ]
  ]);

  it("follows the round the expression reads", () => {
    expect(assignmentDependencyReleaseFor([{ assignment_id: 10, round: "grading-review" }], summary)).toMatchObject({
      state: "released"
    });
    expect(assignmentDependencyReleaseFor([{ assignment_id: 10, round: "self-review" }], summary)).toMatchObject({
      state: "not_released",
      released: 0,
      graded: 3
    });
    expect(
      assignmentDependencyReleaseFor(
        [
          { assignment_id: 10, round: "grading-review" },
          { assignment_id: 10, round: "self-review" }
        ],
        summary
      )
    ).toMatchObject({ state: "mixed", released: 3, graded: 6 });
  });

  it("is unknown for a computed round or before the summary loads, none without assignments", () => {
    expect(assignmentDependencyReleaseFor([{ assignment_id: 10, round: null }], summary)).toEqual({ state: "unknown" });
    expect(assignmentDependencyReleaseFor([{ assignment_id: 10, round: "grading-review" }], null)).toEqual({
      state: "unknown"
    });
    expect(assignmentDependencyReleaseFor([], summary)).toEqual({ state: "none" });
  });

  it("treats a round nobody has a review in as released (nothing is hidden)", () => {
    expect(
      assignmentDependencyReleaseFor([{ assignment_id: 10, round: "meta-grading-review" }], summary)
    ).toMatchObject({ state: "released", graded: 0 });
  });
});

// Review on #809, item 8: the what-if and the expression builder load release data when the
// prefix calls assignment_released, and read it per round.
describe("expressionsCallFunction / assignmentPublicScoresBySlug", () => {
  it("finds assignment_released in the prefix as well as in score expressions", () => {
    expect(expressionsCallFunction("assignment_released", ["shown(s) = assignment_released(s)", 'shown("hw")'])).toBe(
      true
    );
    expect(expressionsCallFunction("assignment_released", [null, 'assignments("hw")', undefined])).toBe(false);
    expect(expressionsCallFunction("assignment_released", ["my_assignment_released(1)"])).toBe(false);
  });

  it("maps public round scores, dropping nulls", () => {
    const map = assignmentPublicScoresBySlug([
      { assignment_slug: "hw", scores_by_round_public: { "grading-review": 7, "self-review": null } },
      { assignment_slug: null, scores_by_round_public: { "grading-review": 1 } }
    ]);
    expect(map.get("hw")).toEqual({ "grading-review": 7, "self-review": undefined });
    expect(map.size).toBe(1);
  });
});
