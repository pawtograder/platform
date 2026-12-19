import {
  evaluateScoreExpressionForStudent,
  type StudentCellForEval
} from "@/supabase/functions/cli/utils/gradebookExpressions";
import {
  evaluateExpressionTestCases,
  parseOverrideSpec,
  parseRawCellInput,
  simulateGradebookSchema,
  simulateGradingPolicy,
  synthesizeTopicStandingExpression
} from "@/supabase/functions/cli/utils/gradebookSimulation";
import {
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate
} from "@/supabase/functions/cli/utils/gradebookPolicySolver";

describe("gradebook expression line-by-line tracing and completeness", () => {
  const baseCells: StudentCellForEval[] = [
    {
      column_id: 1,
      column_slug: "hw-1",
      max_score: 100,
      score: 90,
      score_override: null,
      is_missing: false,
      is_excused: false,
      is_droppable: true,
      is_private: true
    },
    {
      column_id: 2,
      column_slug: "hw-2",
      max_score: 100,
      score: 80,
      score_override: null,
      is_missing: false,
      is_excused: false,
      is_droppable: true,
      is_private: true
    },
    {
      column_id: 3,
      column_slug: "oral-check",
      max_score: 10,
      score: null,
      score_override: null,
      is_missing: true,
      is_excused: false,
      is_droppable: true,
      is_private: true,
      optional_for_completeness: true
    },
    {
      column_id: 4,
      column_slug: "exam-1",
      max_score: 100,
      score: null,
      score_override: null,
      is_missing: true,
      is_excused: false,
      is_droppable: true,
      is_private: true,
      optional_for_completeness: false
    }
  ];

  test("produces aligned line-by-line trace values with expression_prefix helpers and comments", () => {
    const prefix = "boost(x) = min(100, x + 5)";
    const expr = [
      "# Compute homework average",
      'hw = mean(gradebook_columns("hw-*"))',
      "boosted = boost(hw)",
      "boosted"
    ].join("\n");

    const res = evaluateScoreExpressionForStudent(expr, baseCells, prefix, { include_trace: true });
    expect(res.error).toBeNull();
    expect(res.score).toBe(90);
    expect(res.line_results).toBeDefined();
    expect(res.line_results).toHaveLength(4);
    expect(res.line_results![0]).toEqual({
      line: 1,
      source: "# Compute homework average",
      kind: "blank"
    });
    expect(res.line_results![1]).toEqual({
      line: 2,
      source: 'hw = mean(gradebook_columns("hw-*"))',
      kind: "value",
      display: "85"
    });
    expect(res.line_results![2]).toEqual({
      line: 3,
      source: "boosted = boost(hw)",
      kind: "value",
      display: "90"
    });
    expect(res.line_results![3]).toEqual({
      line: 4,
      source: "boosted",
      kind: "value",
      display: "90"
    });
  });

  test("records statement-level runtime error on the failing line while preserving prior values", () => {
    const expr = ["a = 10", "b = unknownFn(a)", "b + 1"].join("\n");
    const res = evaluateScoreExpressionForStudent(expr, baseCells, null, { include_trace: true });
    expect(res.score).toBeNull();
    expect(res.error).toMatch(/Undefined function unknownFn/i);
    expect(res.line_results?.[0]).toEqual({ line: 1, source: "a = 10", kind: "value", display: "10" });
    expect(res.line_results?.[1].kind).toBe("error");
    if (res.line_results?.[1].kind === "error") {
      expect(res.line_results[1].error).toMatch(/Undefined function unknownFn/i);
    }
  });

  test("omits optional_for_completeness missing columns from missing_columns while keeping required ones", () => {
    const expr = 'mean([gradebook_columns("hw-1"), gradebook_columns("oral-check"), gradebook_columns("exam-1")])';
    const res = evaluateScoreExpressionForStudent(expr, baseCells, null);
    expect(res.error).toBeNull();
    expect(res.missing_columns).toContain("exam-1");
    expect(res.missing_columns).not.toContain("oral-check");
  });
});

describe("parseRawCellInput and parseOverrideSpec", () => {
  test("parses numeric, shorthand, override, and not_droppable specs", () => {
    expect(parseOverrideSpec("hw-1=92.5")).toEqual({
      slug: "hw-1",
      value: { score: 92.5, is_missing: false, is_excused: false }
    });
    expect(parseOverrideSpec("hw-2=missing")).toEqual({
      slug: "hw-2",
      value: { score: null, score_override: null, is_missing: true, is_excused: false }
    });
    expect(parseOverrideSpec("hw-3=excused")).toEqual({
      slug: "hw-3",
      value: { score: null, score_override: null, is_missing: false, is_excused: true }
    });
    expect(parseOverrideSpec("hw-4=override:88")).toEqual({
      slug: "hw-4",
      value: { score_override: 88, is_missing: false, is_excused: false }
    });
    expect(parseOverrideSpec("hw-5=not_droppable:40")).toEqual({
      slug: "hw-5",
      value: { score: 40, is_missing: false, is_excused: false, is_droppable: false }
    });
    expect(parseRawCellInput({ score: 75, is_droppable: false })).toEqual({
      score: 75,
      is_droppable: false
    });
  });

  test("throws descriptive errors on malformed specs", () => {
    expect(() => parseOverrideSpec("hw-1")).toThrow(/expected <column-slug>=<value>/i);
    expect(() => parseOverrideSpec("hw-1=override:nope")).toThrow(/invalid override/i);
    expect(() => parseRawCellInput("bogus-status")).toThrow(/unrecognized value/i);
  });
});

describe("synthesizeTopicStandingExpression", () => {
  test("matches SQL best and latest expressions in attempt order", () => {
    expect(
      synthesizeTopicStandingExpression({
        name: "Recursion",
        standing_column: "topic-recursion",
        standing_rule: "best",
        attempts: [
          { column: "rec-2", attempt_number: 2 },
          { column: "rec-1", attempt_number: 1 }
        ]
      })
    ).toBe('max(map([gradebook_columns("rec-1"), gradebook_columns("rec-2")], f(x) = x.is_excused ? null : x.score))');

    expect(
      synthesizeTopicStandingExpression({
        name: "Recursion",
        standing_column: "topic-recursion",
        standing_rule: "latest",
        attempts: [
          { column: "rec-1", attempt_number: 1 },
          { column: "rec-2", attempt_number: 2 }
        ]
      })
    ).toBe(
      '(gradebook_columns("rec-2").score != null and not gradebook_columns("rec-2").is_excused) ? gradebook_columns("rec-2").score : ((gradebook_columns("rec-1").score != null and not gradebook_columns("rec-1").is_excused) ? gradebook_columns("rec-1").score : (null))'
    );
  });
});

describe("simulateGradebookSchema (whole-config cascade + policy + expectations)", () => {
  const masteryScale = {
    version: 1 as const,
    entries: [
      { value: 2, label: "Meets Expectations", short_label: "Meets", tone: "success" as const },
      { value: 1, label: "Approaching", short_label: "Appr", tone: "warning" as const },
      { value: 0, label: "Not Yet", short_label: "Not Yet", tone: "danger" as const }
    ]
  };

  test("cascades multi-hop calculated columns, topic standings, scales, renderers, and grading_policy", () => {
    const schema = {
      schema_version: 1,
      gradebook: {
        name: "Simulated Course",
        expression_prefix: "pct(val, maxv) = (val / maxv) * 100",
        final_grade_column: "final-score",
        grading_policy: {
          version: 1,
          bonus_projection_mode: "assume_available",
          fallback_grade: "F",
          modifiers: [
            {
              id: "participation-bonus",
              kind: "bonus_step",
              label: "Participation +1 step",
              source_column_slug: "bonus-flag",
              steps: 1,
              max_grade: "A",
              earned_value: 1,
              forfeited_value: 0
            }
          ],
          tiers: [
            {
              grade: "A",
              requirements: [
                {
                  kind: "count_at_least",
                  label: "Topic mastery",
                  targets: ["topic-1"],
                  threshold: { op: ">=", value: 2 },
                  min_count: 1
                },
                {
                  kind: "weighted_avg_at_least",
                  label: "Final score",
                  items: [{ slug: "final-score", weight: 1 }],
                  min_pct: 90
                }
              ]
            },
            {
              grade: "B",
              requirements: [
                {
                  kind: "count_at_least",
                  label: "Topic mastery",
                  targets: ["topic-1"],
                  threshold: { op: ">=", value: 1 },
                  min_count: 1
                },
                {
                  kind: "weighted_avg_at_least",
                  label: "Final score",
                  items: [{ slug: "final-score", weight: 1 }],
                  min_pct: 80
                }
              ]
            },
            {
              grade: "C",
              requirements: [
                {
                  kind: "weighted_avg_at_least",
                  label: "Final score",
                  items: [{ slug: "final-score", weight: 1 }],
                  min_pct: 70
                }
              ]
            }
          ]
        }
      },
      columns: [
        { slug: "hw-1", name: "HW 1", max_score: 100, is_locked: true },
        { slug: "hw-2", name: "HW 2", max_score: 100, is_locked: true },
        { slug: "hw-3", name: "HW 3", max_score: 100, is_locked: true },
        {
          slug: "homework-avg",
          name: "HW Avg (drop 1)",
          max_score: 100,
          score_expression: 'mean(drop_lowest(gradebook_columns("hw-*"), 1))'
        },
        { slug: "t1-a1", name: "Topic 1 Attempt 1", max_score: 2, scale: masteryScale, is_locked: true },
        { slug: "t1-a2", name: "Topic 1 Attempt 2", max_score: 2, scale: masteryScale, is_locked: true },
        {
          slug: "topic-1",
          name: "Topic 1 Standing",
          max_score: 2,
          scale: masteryScale,
          is_locked: true
        },
        {
          slug: "final-score",
          name: "Final Score",
          max_score: 100,
          is_locked: true,
          score_expression: [
            'hw = gradebook_columns("homework-avg").score',
            't1 = pct(gradebook_columns("topic-1").score, 2)',
            "0.7 * hw + 0.3 * t1"
          ].join("\n"),
          render_expression: "letter(score, max_score)"
        },
        { slug: "bonus-flag", name: "Participation Bonus", max_score: 1, is_locked: true }
      ],
      topics: [
        {
          name: "Topic 1",
          standing_column: "topic-1",
          standing_rule: "best",
          attempts: [
            { column: "t1-a1", attempt_number: 1 },
            { column: "t1-a2", attempt_number: 2 }
          ]
        }
      ]
    };

    const result = simulateGradebookSchema(
      schema,
      [
        {
          name: "Alice (strong + retakes)",
          cells: {
            "hw-1": 40, // dropped
            "hw-2": 90,
            "hw-3": 100,
            "t1-a1": 1,
            "t1-a2": 2,
            "bonus-flag": 0
          },
          expect: {
            columns: {
              "homework-avg": { score: 95 },
              "topic-1": { score: 2, rendered: "Meets Expectations" },
              "final-score": { score: 96.5, rendered: "A" }
            },
            policy: {
              highest_reachable: "A",
              without_bonuses: "A",
              bonus_dependent: false
            }
          }
        },
        {
          name: "Bob (bonus lifts B -> A)",
          cells: {
            "hw-1": 80,
            "hw-2": 80,
            "hw-3": 80,
            "t1-a1": 1,
            "t1-a2": "excused",
            "bonus-flag": 1
          },
          expect: {
            columns: {
              "homework-avg": 80,
              "topic-1": { score: 1, rendered: "Approaching" },
              "final-score": { score: 71, rendered: "C-" }
            },
            policy: {
              highest_reachable: "B",
              without_bonuses: "C",
              bonus_dependent: true
            }
          }
        },
        {
          name: "Carol (not_droppable zero)",
          cells: {
            "hw-1": "not_droppable:0",
            "hw-2": 100,
            "hw-3": 100,
            "t1-a1": 2,
            "bonus-flag": 0
          },
          expect: {
            columns: {
              // hw-1 cannot be dropped, so one of the 100s is dropped: mean(0, 100) = 50
              "homework-avg": 50
            }
          }
        }
      ],
      { trace: ["final-score"] }
    );

    expect(result.schema_errors).toEqual([]);
    expect(result.dependency_errors).toEqual([]);
    expect(result.render_errors).toEqual([]);
    expect(result.policy_errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.summary.all_passed).toBe(true);
    expect(result.summary.eval_error_count).toBe(0);
    expect(result.summary.assertion_failed).toBe(0);

    // Evaluation order must place homework-avg and topic-1 before final-score
    expect(result.evaluation_order.indexOf("homework-avg")).toBeLessThan(
      result.evaluation_order.indexOf("final-score")
    );
    expect(result.evaluation_order.indexOf("topic-1")).toBeLessThan(result.evaluation_order.indexOf("final-score"));

    // Trace was requested only for final-score
    const alice = result.students[0];
    expect(alice.columns["final-score"].line_results).toHaveLength(3);
    expect(alice.columns["final-score"].line_results?.[0]).toMatchObject({ kind: "value", display: "95" });
    expect(alice.columns["final-score"].line_results?.[1]).toMatchObject({ kind: "value", display: "100" });
    expect(alice.columns["final-score"].line_results?.[2]).toMatchObject({ kind: "value", display: "96.5" });
    expect(alice.columns["homework-avg"].line_results).toBeUndefined();
  });

  test("supports synthetic assignments(...) round scores and public vs private visibility", () => {
    const schema = {
      schema_version: 1,
      columns: [
        { slug: "secret-note", name: "Secret", max_score: 10, instructor_only: true },
        { slug: "unreleased-hw", name: "Draft HW", max_score: 100, released: false },
        {
          slug: "assign-avg",
          name: "Assignment Avg",
          max_score: 100,
          score_expression: 'sum(assignments("lab-*")) / 2'
        },
        {
          slug: "visible-check",
          name: "Visible Check",
          max_score: 100,
          score_expression: 'gradebook_columns("unreleased-hw").score'
        }
      ]
    };

    const res = simulateGradebookSchema(schema, [
      {
        name: "Student Private",
        view: "private",
        cells: { "secret-note": 10, "unreleased-hw": 88 },
        assignments: { "lab-1": 90, "lab-2": 100 },
        expect: {
          columns: {
            "assign-avg": 95,
            "visible-check": 88
          }
        }
      },
      {
        name: "Student Public",
        view: "public",
        cells: { "secret-note": 10, "unreleased-hw": 88 },
        assignments: { "lab-1": 90, "lab-2": 100 },
        expect: {
          columns: {
            "assign-avg": 95,
            "visible-check": { score: null }
          }
        }
      }
    ]);

    expect(res.valid).toBe(true);
    expect(res.students.flatMap((s) => s.eval_errors)).toEqual([]);
    expect(res.students.flatMap((s) => s.assertions.failures)).toEqual([]);
    expect(res.summary.all_passed).toBe(true);
    expect(res.students[0].columns["secret-note"].effective_score).toBe(10);
    expect(res.students[1].columns["secret-note"].effective_score).toBeNull();
  });

  test("detects multi-column dependency cycles in draft schema", () => {
    const cyclicSchema = {
      schema_version: 1,
      columns: [
        { slug: "col-a", name: "A", max_score: 100, score_expression: 'gradebook_columns("col-b").score' },
        { slug: "col-b", name: "B", max_score: 100, score_expression: 'gradebook_columns("col-a").score' }
      ]
    };

    const res = simulateGradebookSchema(cyclicSchema, [{ name: "Test", cells: {} }]);
    expect(res.valid).toBe(false);
    expect(res.dependency_errors.length).toBeGreaterThanOrEqual(2);
    expect(res.dependency_errors[0].errors[0]).toMatch(/Circular dependency/i);
  });

  test("reports structured assertion failures when expectations do not match", () => {
    const schema = {
      schema_version: 1,
      columns: [
        { slug: "hw-1", name: "HW 1", max_score: 100 },
        { slug: "total", name: "Total", max_score: 100, score_expression: 'gradebook_columns("hw-1").score' }
      ]
    };

    const res = simulateGradebookSchema(schema, [
      {
        name: "Mismatch",
        cells: { "hw-1": 72 },
        expect: { columns: { total: 80 } }
      }
    ]);

    expect(res.valid).toBe(true);
    expect(res.summary.all_passed).toBe(false);
    expect(res.summary.assertion_checked).toBe(1);
    expect(res.summary.assertion_failed).toBe(1);
    expect(res.students[0].assertions.failures[0].target).toBe("columns.total.score");
  });
});

describe("simulateGradingPolicy (standalone policy testing)", () => {
  test("evaluates CS 2100 and CS 2000 templates with bonuses, caps, retake budgets, and expectations", () => {
    const cs2100 = createCS2100PolicyTemplate();
    const cols2100 = [
      { slug: "hw-1", name: "HW 1", max_score: 100, is_locked: true },
      { slug: "lab-1", name: "Lab 1", max_score: 100, is_locked: true },
      { slug: "lab-2", name: "Lab 2", max_score: 100, is_locked: true },
      { slug: "codewalk-1", name: "Codewalk 1", max_score: 100, is_locked: true },
      { slug: "topic-1", name: "Topic 1", max_score: 100, is_locked: true },
      { slug: "lecture-activities", name: "Lecture Activities", max_score: 100, is_locked: true }
    ];

    const res2100 = simulateGradingPolicy(cs2100, cols2100, [
      {
        name: "Lecture bump lifts A- -> A",
        cells: {
          "hw-1": 80,
          "lab-1": 20, // dropped lowest lab
          "lab-2": 80,
          "codewalk-1": 80,
          "topic-1": 90,
          "lecture-activities": 75
        },
        expect: {
          highest_reachable: "A",
          without_bonuses: "A-",
          bonus_dependent: true
        }
      }
    ]);
    expect(res2100.valid).toBe(true);
    expect(res2100.students.flatMap((s) => s.assertions.failures)).toEqual([]);
    expect(res2100.summary.all_passed).toBe(true);

    // CS 2000 retake budget binding_from check
    const cs2000 = createCS2000PolicyTemplate({ retakesBindingFrom: "2026-12-01T00:00:00Z" });
    const cols2000 = [
      ...Array.from({ length: 13 }, (_, i) => ({
        slug: `skill-${String(i + 1).padStart(2, "0")}`,
        name: `Skill ${i + 1}`,
        max_score: 2,
        is_locked: false
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        slug: `chat-${String(i + 1).padStart(2, "0")}`,
        name: `Chat ${i + 1}`,
        max_score: 100,
        is_locked: true
      })),
      { slug: "pair-1", name: "Pair 1", max_score: 100, is_locked: true },
      { slug: "pair-2", name: "Pair 2", max_score: 100, is_locked: true },
      { slug: "pair-3", name: "Pair 3", max_score: 100, is_locked: true },
      { slug: "bonus-reflections", name: "Reflections Bonus", max_score: 1, is_locked: true },
      { slug: "bonus-lab-partner", name: "Lab Partner Bonus", max_score: 1, is_locked: true }
    ];

    // 5 skills currently at 0: before binding_from, unlimited retakes -> A reachable;
    // after binding_from (max 3 upgrades), only 3 of 5 can improve (so 2 stay at 0 -> max_count 1 for C+ exceeded -> D+)!
    const strugglingCells: Record<string, number> = {
      "pair-1": 95,
      "pair-2": 95,
      "pair-3": 95,
      "bonus-reflections": 0,
      "bonus-lab-partner": 0
    };
    for (let i = 1; i <= 10; i++) strugglingCells[`chat-${String(i).padStart(2, "0")}`] = 95;
    for (let i = 1; i <= 13; i++) strugglingCells[`skill-${String(i).padStart(2, "0")}`] = i <= 8 ? 2 : 0;

    const res2000 = simulateGradingPolicy(cs2000, cols2000, [
      {
        name: "Before retake cap binds",
        cells: strugglingCells,
        now: "2026-11-15T12:00:00Z",
        expect: { highest_reachable: "A" }
      },
      {
        name: "After retake cap binds",
        cells: strugglingCells,
        now: "2026-12-05T12:00:00Z",
        expect: { highest_reachable: "D+", top_unreachable: true }
      }
    ]);
    expect(res2000.valid).toBe(true);
    expect(res2000.summary.all_passed).toBe(true);
  });

  test("rejects invalid policy cleanly", () => {
    const res = simulateGradingPolicy({ version: 2, tiers: [] }, [], []);
    expect(res.valid).toBe(false);
    expect(res.errors.length).toBeGreaterThan(0);
  });
});

describe("evaluateExpressionTestCases (columns test-expression --cases)", () => {
  test("evaluates multiple synthetic cases with scale rendering, trace, and pass/fail checks", () => {
    const scale = {
      version: 1 as const,
      entries: [
        { value: 2, label: "Verified", tone: "success" as const },
        { value: 1, label: "Needs follow-up", tone: "warning" as const },
        { value: 0, label: "Unmet", tone: "danger" as const }
      ]
    };

    const cols = [
      { id: 1, slug: "att-1", max_score: 2 },
      { id: 2, slug: "att-2", max_score: 2 }
    ];

    const expr = [
      's1 = gradebook_columns("att-1").score',
      's2 = gradebook_columns("att-2").score',
      "max(s1 == null ? 0 : s1, s2 == null ? 0 : s2)"
    ].join("\n");

    const results = evaluateExpressionTestCases(
      expr,
      [
        {
          name: "Improves on retake",
          inputs: { "att-1": 1, "att-2": 2 },
          expect_score: 2,
          expect_rendered: "Verified"
        },
        {
          name: "Intentionally failing assertion",
          inputs: { "att-1": 0, "att-2": 1 },
          expect_score: 2
        }
      ],
      cols,
      { scale, includeTrace: true }
    );

    expect(results).toHaveLength(2);
    expect(results[0].passed).toBe(true);
    expect(results[0].scale_label).toBe("Verified");
    expect(results[0].line_results).toHaveLength(3);
    expect(results[1].passed).toBe(false);
    expect(results[1].failures[0].target).toBe("score");
  });
});
