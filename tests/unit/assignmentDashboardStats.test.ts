import {
  ALL_SECTIONS_FILTER,
  buildScoreHistogram,
  collectSectionOptions,
  computeGradingCounts,
  effectiveAutograderScore,
  filterRowsBySection
} from "@/lib/assignmentDashboardStats";
import { computeScoreStats } from "@/lib/scoreStats";

describe("computeGradingCounts", () => {
  it("returns all-zero counts for no rows", () => {
    expect(computeGradingCounts([])).toEqual({ total: 0, graded: 0, released: 0, notReleased: 0 });
  });

  it("counts graded as rows with a non-null completed_at", () => {
    const rows = [
      { completed_at: "2026-01-01T00:00:00Z", released: true },
      { completed_at: null, released: false },
      { completed_at: "2026-01-02T00:00:00Z", released: false },
      {} // missing completed_at => not graded
    ];
    expect(computeGradingCounts(rows)).toEqual({ total: 4, graded: 2, released: 1, notReleased: 3 });
  });

  it("treats only released === true as released (null/undefined are not released)", () => {
    const rows = [{ released: true }, { released: false }, { released: null }, {}];
    const counts = computeGradingCounts(rows);
    expect(counts.released).toBe(1);
    expect(counts.notReleased).toBe(3);
  });

  it("counts a timestamp release value (the real view shape) as released", () => {
    // submissions_with_grades_for_assignment_nice.released is a timestamp, not a boolean.
    const rows = [{ released: "2026-01-01T00:00:00Z" }, { released: null }, { released: "2026-02-02T00:00:00Z" }];
    const counts = computeGradingCounts(rows);
    expect(counts.released).toBe(2);
    expect(counts.notReleased).toBe(1);
  });
});

describe("buildScoreHistogram", () => {
  it("returns an empty array when there are no numeric values", () => {
    expect(buildScoreHistogram([null, undefined, NaN, Infinity])).toEqual([]);
  });

  it("buckets by rounded integer and sorts ascending", () => {
    expect(buildScoreHistogram([90.4, 90.6, 80, 80, 100])).toEqual([
      { name: "80", value: 2 },
      { name: "90", value: 1 },
      { name: "91", value: 1 },
      { name: "100", value: 1 }
    ]);
  });

  it("ignores missing values but keeps zero", () => {
    expect(buildScoreHistogram([0, null, 0, undefined])).toEqual([{ name: "0", value: 2 }]);
  });
});

describe("collectSectionOptions", () => {
  it("returns distinct, sorted class and lab names, ignoring nullish", () => {
    const rows = [
      { class_section_name: "B", lab_section_name: "Lab 2" },
      { class_section_name: "A", lab_section_name: null },
      { class_section_name: "B", lab_section_name: "Lab 1" },
      { class_section_name: null, lab_section_name: "Lab 1" }
    ];
    expect(collectSectionOptions(rows)).toEqual({
      classSections: ["A", "B"],
      labSections: ["Lab 1", "Lab 2"]
    });
  });

  it("returns empty arrays when no sections are present", () => {
    expect(collectSectionOptions([{}, {}])).toEqual({ classSections: [], labSections: [] });
  });
});

describe("filterRowsBySection", () => {
  const rows = [
    { class_section_name: "A", lab_section_name: "Lab 1" },
    { class_section_name: "B", lab_section_name: "Lab 1" },
    { class_section_name: "A", lab_section_name: "Lab 2" }
  ];

  it("returns all rows for the ALL filter", () => {
    expect(filterRowsBySection(rows, ALL_SECTIONS_FILTER)).toBe(rows);
  });

  it("filters by class section", () => {
    expect(filterRowsBySection(rows, "class:A")).toEqual([
      { class_section_name: "A", lab_section_name: "Lab 1" },
      { class_section_name: "A", lab_section_name: "Lab 2" }
    ]);
  });

  it("filters by lab section", () => {
    expect(filterRowsBySection(rows, "lab:Lab 1")).toEqual([
      { class_section_name: "A", lab_section_name: "Lab 1" },
      { class_section_name: "B", lab_section_name: "Lab 1" }
    ]);
  });

  it("handles section names that contain a colon (only the first colon delimits)", () => {
    const colonRows = [{ class_section_name: "Section: Honors" }, { class_section_name: "Regular" }];
    expect(filterRowsBySection(colonRows, "class:Section: Honors")).toEqual([
      { class_section_name: "Section: Honors" }
    ]);
  });

  it("returns all rows for an unrecognized filter kind", () => {
    expect(filterRowsBySection(rows, "bogus:value")).toEqual(rows);
    expect(filterRowsBySection(rows, "no-delimiter")).toEqual(rows);
  });
});

describe("effectiveAutograderScore (#1057)", () => {
  it("excludes Grade anyway manual placeholders on manual-only assignments", () => {
    const beforeGradeAnyway = [{ activesubmissionid: null, autograder_score: null, is_placeholder: false }];
    const afterGradeAnyway = [
      { activesubmissionid: 101, autograder_score: 0, is_placeholder: true, grader_sha: null, grader_action_sha: null }
    ];

    expect(computeScoreStats(beforeGradeAnyway.map((r) => effectiveAutograderScore(r, true)))).toEqual({
      count: 0,
      min: null,
      max: null,
      mean: null
    });
    expect(computeScoreStats(afterGradeAnyway.map((r) => effectiveAutograderScore(r, true)))).toEqual({
      count: 0,
      min: null,
      max: null,
      mean: null
    });
    expect(buildScoreHistogram(afterGradeAnyway.map((r) => effectiveAutograderScore(r, true)))).toEqual([]);
  });

  it("excludes non-placeholder submissions on manual assignments with no historical Actions run", () => {
    const uploadRow = {
      activesubmissionid: 102,
      autograder_score: 0,
      is_placeholder: false,
      grader_sha: null,
      grader_action_sha: null
    };
    expect(effectiveAutograderScore(uploadRow, true)).toBeNull();
  });

  it("preserves historical Actions autograder scores if has_autograder was toggled off mid-assignment", () => {
    const historicalRow = {
      activesubmissionid: 103,
      autograder_score: 85,
      is_placeholder: false,
      grader_sha: "abc1234",
      grader_action_sha: null
    };
    const historicalZeroRow = {
      activesubmissionid: 104,
      autograder_score: 0,
      is_placeholder: false,
      grader_sha: null,
      grader_action_sha: "def5678"
    };
    expect(effectiveAutograderScore(historicalRow, true)).toBe(85);
    expect(effectiveAutograderScore(historicalZeroRow, true)).toBe(0);
  });

  it("preserves historical autograder scores even when both SHA fields are null if grader_results exists", () => {
    const historicalNoShaRow = {
      activesubmissionid: 105,
      autograder_score: 72,
      is_placeholder: false,
      grader_sha: null,
      grader_action_sha: null
    };
    const postTogglePushDirectRow = {
      activesubmissionid: 106,
      autograder_score: 0,
      is_placeholder: false,
      grader_sha: null,
      grader_action_sha: null
    };
    const recordedGraderResults = new Map<number, number | null>([[105, 100]]);

    expect(
      effectiveAutograderScore(historicalNoShaRow, {
        noAutograder: true,
        graderMaxScoreBySubmissionId: recordedGraderResults
      })
    ).toBe(72);
    expect(
      effectiveAutograderScore(postTogglePushDirectRow, {
        noAutograder: true,
        graderMaxScoreBySubmissionId: recordedGraderResults
      })
    ).toBeNull();
  });

  it("keeps genuine zero scores while excluding Grade anyway placeholders on autograded assignments", () => {
    const cohort = [
      {
        activesubmissionid: 1,
        autograder_score: 0,
        is_placeholder: false,
        class_section_name: "Sec A"
      },
      {
        activesubmissionid: 2,
        autograder_score: 100,
        is_placeholder: false,
        class_section_name: "Sec A"
      },
      {
        activesubmissionid: 3,
        autograder_score: 0,
        is_placeholder: true,
        class_section_name: "Sec B"
      },
      {
        activesubmissionid: null,
        autograder_score: null,
        is_placeholder: false,
        class_section_name: "Sec B"
      }
    ];

    const allScores = cohort.map((r) => effectiveAutograderScore(r, false));
    expect(computeScoreStats(allScores)).toEqual({ count: 2, min: 0, max: 100, mean: 50 });
    expect(buildScoreHistogram(allScores)).toEqual([
      { name: "0", value: 1 },
      { name: "100", value: 1 }
    ]);

    // Section B only has a Grade anyway placeholder and a non-submitter -> no data (n=0).
    const secBRows = filterRowsBySection(cohort, "class:Sec B");
    expect(computeScoreStats(secBRows.map((r) => effectiveAutograderScore(r, false)))).toEqual({
      count: 0,
      min: null,
      max: null,
      mean: null
    });

    // Section A has a real 0 and a real 100 -> n=2, mean=50.
    const secARows = filterRowsBySection(cohort, "class:Sec A");
    expect(computeScoreStats(secARows.map((r) => effectiveAutograderScore(r, false)))).toEqual({
      count: 2,
      min: 0,
      max: 100,
      mean: 50
    });
  });

  it("preserves objective quiz scores (including 0/N) while excluding free-response-only quizzes and Grade anyway placeholders", () => {
    const quizRows = [
      {
        // quiz_submit writes submitted_via='manual' (is_placeholder=true) and sha='quiz', with no Git SHA.
        activesubmissionid: 201,
        autograder_score: 8,
        is_placeholder: true,
        sha: "quiz",
        grader_sha: null,
        grader_action_sha: null
      },
      {
        // Genuine zero on an objective quiz attempt (max_score = 10).
        activesubmissionid: 202,
        autograder_score: 0,
        is_placeholder: true,
        sha: "quiz",
        grader_sha: null,
        grader_action_sha: null
      },
      {
        // Empty "Grade anyway" placeholder for a student who never took the quiz (sha=null).
        activesubmissionid: 203,
        autograder_score: 0,
        is_placeholder: true,
        sha: null,
        grader_sha: null,
        grader_action_sha: null
      }
    ];
    const objectiveMaxScores = new Map<number, number | null>([
      [201, 10],
      [202, 10]
    ]);

    const scores = quizRows.map((r) =>
      effectiveAutograderScore(r, {
        noAutograder: true,
        assignmentType: "quiz",
        graderMaxScoreBySubmissionId: objectiveMaxScores
      })
    );
    expect(scores).toEqual([8, 0, null]);
    expect(computeScoreStats(scores)).toEqual({ count: 2, min: 0, max: 8, mean: 4 });

    // Free-response-only quiz: quiz_autograde writes a 0/0 grader_results row (max_score = 0).
    const freeResponseQuizRows = [
      {
        activesubmissionid: 301,
        autograder_score: 0,
        is_placeholder: true,
        sha: "quiz",
        grader_sha: null,
        grader_action_sha: null
      }
    ];
    const freeResponseMaxScores = new Map<number, number | null>([[301, 0]]);
    expect(
      freeResponseQuizRows.map((r) =>
        effectiveAutograderScore(r, {
          noAutograder: true,
          assignmentType: "quiz",
          graderMaxScoreBySubmissionId: freeResponseMaxScores
        })
      )
    ).toEqual([null]);

    // When quiz max_score lookup is unavailable/failed, exclude all quiz rows rather than
    // counting only positive scores and silently biasing the mean upward.
    expect(
      quizRows.map((r) =>
        effectiveAutograderScore(r, {
          noAutograder: true,
          assignmentType: "quiz",
          graderMaxScoreBySubmissionId: new Map()
        })
      )
    ).toEqual([null, null, null]);
  });

  it("ignores non-finite or missing autograder scores", () => {
    expect(
      effectiveAutograderScore({ activesubmissionid: 1, autograder_score: null, is_placeholder: false }, false)
    ).toBeNull();
    expect(
      effectiveAutograderScore({ activesubmissionid: 1, autograder_score: NaN, is_placeholder: false }, false)
    ).toBeNull();
    expect(
      effectiveAutograderScore({ activesubmissionid: 1, autograder_score: Infinity, is_placeholder: false }, false)
    ).toBeNull();
  });
});
