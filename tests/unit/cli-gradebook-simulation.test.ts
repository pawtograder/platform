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

  test("preserves mathjs block visibility semantics when tracing (suppressed semicolon statements)", () => {
    const expr1 = "10\n20;";
    const plain1 = evaluateScoreExpressionForStudent(expr1, baseCells, null, { include_trace: false });
    const traced1 = evaluateScoreExpressionForStudent(expr1, baseCells, null, { include_trace: true });
    expect(plain1.score).toBe(10);
    expect(traced1.score).toBe(10);
    expect(traced1.line_results).toEqual([
      { line: 1, source: "10", kind: "value", display: "10" },
      { line: 2, source: "20;", kind: "value", display: "20" }
    ]);

    const expr2 = "10;\n20;";
    const plain2 = evaluateScoreExpressionForStudent(expr2, baseCells, null, { include_trace: false });
    const traced2 = evaluateScoreExpressionForStudent(expr2, baseCells, null, { include_trace: true });
    expect(plain2.score).toBeNull();
    expect(traced2.score).toBeNull();
  });

  test("attributes multi-statement semicolon lines and operator continuations accurately", () => {
    const semiExpr = "a = 3; b = 5\na + b";
    const semiRes = evaluateScoreExpressionForStudent(semiExpr, baseCells, null, { include_trace: true });
    expect(semiRes.error).toBeNull();
    expect(semiRes.score).toBe(8);
    expect(semiRes.line_results).toEqual([
      { line: 1, source: "a = 3; b = 5", kind: "value", display: "3; 5" },
      { line: 2, source: "a + b", kind: "value", display: "8" }
    ]);

    const contExpr = "x = 1 +\n2\nx + 4";
    const contRes = evaluateScoreExpressionForStudent(contExpr, baseCells, null, { include_trace: true });
    expect(contRes.error).toBeNull();
    expect(contRes.score).toBe(7);
    expect(contRes.line_results).toEqual([
      { line: 1, source: "x = 1 +", kind: "continuation" },
      { line: 2, source: "2", kind: "value", display: "3" },
      { line: 3, source: "x + 4", kind: "value", display: "7" }
    ]);

    const bitwiseExpr = "x = 1 |\n2\nx + 4";
    const bitwiseRes = evaluateScoreExpressionForStudent(bitwiseExpr, baseCells, null, { include_trace: true });
    expect(bitwiseRes.error).toBeNull();
    expect(bitwiseRes.score).toBe(7);
    expect(bitwiseRes.line_results).toEqual([
      { line: 1, source: "x = 1 |", kind: "continuation" },
      { line: 2, source: "2", kind: "value", display: "3" },
      { line: 3, source: "x + 4", kind: "value", display: "7" }
    ]);

    const transposeExpr = "a = [1, 2] '\n10\n20";
    const transposeRes = evaluateScoreExpressionForStudent(transposeExpr, baseCells, null, { include_trace: true });
    expect(transposeRes.error).toBeNull();
    expect(transposeRes.score).toBe(20);
    expect(transposeRes.line_results?.[1]).toEqual({ line: 2, source: "10", kind: "value", display: "10" });
    expect(transposeRes.line_results?.[2]).toEqual({ line: 3, source: "20", kind: "value", display: "20" });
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

  test("public simulation resolves instructor_only deps privately while hiding unreleased overrides and outputs", () => {
    const schema = {
      schema_version: 1,
      columns: [
        { slug: "raw-manual", name: "Raw Manual", max_score: 100, released: true },
        {
          slug: "secret-calc",
          name: "Secret Calc",
          max_score: 100,
          instructor_only: true,
          score_expression: 'gradebook_columns("raw-manual").score'
        },
        {
          slug: "public-derived",
          name: "Public Derived",
          max_score: 100,
          released: true,
          score_expression: 'gradebook_columns("secret-calc").score'
        },
        {
          slug: "unreleased-calc",
          name: "Unreleased Calc",
          max_score: 100,
          released: false,
          score_expression: 'gradebook_columns("raw-manual").score'
        },
        {
          slug: "downstream",
          name: "Downstream",
          max_score: 100,
          released: true,
          score_expression: 'gradebook_columns("unreleased-calc").score'
        }
      ]
    };

    const res = simulateGradebookSchema(schema, [
      {
        name: "Public student with chained private calc & draft unrelease",
        view: "public",
        cells: {
          "raw-manual": 77,
          // Even if a prior roster cell had released: true, draft released: false hides it in public view
          "unreleased-calc": { score: null, score_override: 99, released: true }
        },
        expect: {
          columns: {
            "secret-calc": { score: null },
            "public-derived": { score: 77 },
            "unreleased-calc": { score: null },
            downstream: { score: null }
          }
        }
      }
    ]);

    expect(res.valid).toBe(true);
    expect(res.students[0].eval_errors).toEqual([]);
    expect(res.students[0].assertions.failures).toEqual([]);
    expect(res.summary.all_passed).toBe(true);
  });

  test("recomputes calculated is_missing flag instead of retaining stale missing state", () => {
    const schema = {
      schema_version: 1,
      columns: [
        { slug: "base", name: "Base", max_score: 100 },
        { slug: "calc-1", name: "Calc 1", max_score: 100, score_expression: 'gradebook_columns("base").score' },
        {
          slug: "calc-2",
          name: "Calc 2",
          max_score: 100,
          score_expression: 'gradebook_columns("calc-1").is_missing ? 0 : gradebook_columns("calc-1").score'
        }
      ]
    };

    const res = simulateGradebookSchema(schema, [
      {
        name: "Previously missing roster row",
        source: "roster",
        cells: {
          base: { score: 42, score_override: null, is_missing: false, is_excused: false },
          "calc-1": { score: null, score_override: null, is_missing: true, is_excused: false }
        },
        expect: {
          columns: {
            "calc-1": 42,
            "calc-2": 42
          }
        }
      }
    ]);

    expect(res.valid).toBe(true);
    expect(res.summary.all_passed).toBe(true);
    expect(res.students[0].columns["calc-1"].is_missing).toBe(false);
  });

  test("fails simulation on render runtime errors and invalid expectation shapes", () => {
    const schema = {
      schema_version: 1,
      columns: [{ slug: "hw-1", name: "HW 1", max_score: 100, render_expression: "unknownRenderHelper(score)" }]
    };

    const renderErrRes = simulateGradebookSchema(schema, [{ name: "Bad Render", cells: { "hw-1": 90 } }]);
    expect(renderErrRes.valid).toBe(true);
    expect(renderErrRes.summary.eval_error_count).toBe(1);
    expect(renderErrRes.summary.all_passed).toBe(false);
    expect(renderErrRes.students[0].columns["hw-1"].error).toMatch(/Render evaluation error/i);

    const badExpectRes = simulateGradebookSchema(
      { schema_version: 1, columns: [{ slug: "hw-1", name: "HW 1", max_score: 100 }] },
      [
        {
          name: "Bad expectation",
          cells: { "hw-1": 42 },
          expect: {
            columns: {
              "hw-1": { score: "oops" as unknown as number }
            }
          }
        },
        {
          name: "Bad tolerance without score",
          cells: { "hw-1": 42 },
          expect: {
            columns: {
              "hw-1": { tolerance: -1 }
            }
          }
        }
      ]
    );
    expect(badExpectRes.summary.all_passed).toBe(false);
    expect(badExpectRes.summary.assertion_failed).toBe(2);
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

  test("preserves ordinary roster scores when score_override is null and normalizes trimmed policy slugs", () => {
    const policyWithWhitespace = {
      version: 1,
      bonus_projection_mode: "assume_available",
      fallback_grade: "F",
      modifiers: [],
      tiers: [
        {
          grade: " A ",
          requirements: [
            {
              kind: "weighted_avg_at_least",
              label: "Homework",
              items: [{ slug: " hw ", weight: 1 }],
              min_pct: 90
            }
          ]
        }
      ]
    };
    const cols = [{ slug: "hw", name: "HW", max_score: 100, is_locked: true }];

    const res = simulateGradingPolicy(policyWithWhitespace, cols, [
      {
        name: "Bare numeric",
        cells: { hw: 95 },
        expect: { highest_reachable: "A" }
      },
      {
        name: "Roster-shaped unoverridden cell",
        source: "roster",
        cells: {
          hw: { score: 95, score_override: null, is_missing: false, is_excused: false }
        },
        expect: { highest_reachable: "A" }
      }
    ]);
    expect(res.valid).toBe(true);
    expect(res.unknown_slugs).toEqual([]);
    expect(res.students.flatMap((s) => s.assertions.failures)).toEqual([]);
    expect(res.summary.all_passed).toBe(true);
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

    // Non-numeric expect_score and render runtime errors must fail cleanly
    const edgeResults = evaluateExpressionTestCases(
      expr,
      [
        {
          name: "Invalid expect_score string",
          inputs: { "att-1": 2, "att-2": 2 },
          expect_score: "oops" as unknown as number
        }
      ],
      cols,
      { renderExpression: "missingHelper(score)" }
    );
    expect(edgeResults[0].passed).toBe(false);
    expect(edgeResults[0].error).toMatch(/Render evaluation error/i);
    expect(edgeResults[0].failures[0].message).toMatch(/invalid expected score/i);
  });

  it("simulates CS 2000 Spring 2027 end-to-end (Appendix A + all 7 Appendix B cases + grading_policy() + bump expressions)", () => {
    const SKILL_SCALE = {
      version: 1,
      entries: [
        { value: 2, label: "Meets expectations", short_label: "Meets", tone: "success" },
        { value: 1, label: "Approaching expectations", short_label: "Approaching", tone: "warning" },
        { value: 0, label: "Doesn't meet expectations", short_label: "Not approaching", tone: "danger" }
      ]
    };
    const ATT_SCALE = { version: 1, entries: [{ value: 1, label: "Participated", tone: "neutral" }] };
    const BUMP_SCALE = {
      version: 1,
      entries: [
        { value: 2, label: "Earned", tone: "success" },
        { value: 1, label: "Still possible", tone: "info" },
        { value: 0, label: "Out of reach", tone: "neutral" }
      ]
    };

    const windowClose = (k: number) =>
      k <= 4 ? "2027-02-18T23:59:59Z" : k <= 8 ? "2027-04-01T23:59:59Z" : "2027-04-24T23:59:59Z";

    const columns: Array<Record<string, unknown>> = [];
    const topics: Array<Record<string, unknown>> = [];
    for (let k = 0; k < 13; k++) {
      columns.push({ slug: `skill-${k}`, name: `Skill ${k}`, max_score: 2, scale: SKILL_SCALE });
      const attempts = [];
      for (let a = 1; a <= 4; a++) {
        columns.push({
          slug: `a${a}-skill-${k}`,
          name: `Skill ${k} Attempt ${a}`,
          max_score: 2,
          closes_at: windowClose(k),
          scale: SKILL_SCALE
        });
        attempts.push({ column: `a${a}-skill-${k}`, attempt_number: a });
      }
      columns.push({
        slug: `final-skill-${k}`,
        name: `Skill ${k} Final`,
        max_score: 2,
        closes_at: "2027-05-01T23:59:59Z",
        scale: SKILL_SCALE
      });
      attempts.push({ column: `final-skill-${k}`, attempt_number: 5 });
      topics.push({
        name: `Skill ${k}`,
        standing_column: `skill-${k}`,
        standing_rule: "best",
        attempts
      });
    }

    const critCloses = [
      "2027-02-08T00:00:00Z",
      "2027-02-22T00:00:00Z",
      "2027-03-08T00:00:00Z",
      "2027-03-22T00:00:00Z",
      "2027-04-12T00:00:00Z",
      "2027-04-26T00:00:00Z"
    ];
    for (let i = 0; i < 6; i++) {
      columns.push({ slug: `crit-${i + 1}`, name: `Crit ${i + 1}`, max_score: 100, closes_at: critCloses[i] });
    }
    const pairingCloses = ["2027-03-01T00:00:00Z", "2027-04-12T00:00:00Z", "2027-04-26T00:00:00Z"];
    for (let i = 0; i < 3; i++) {
      columns.push({ slug: `pairing-${i + 1}`, name: `Pairing ${i + 1}`, max_score: 100, closes_at: pairingCloses[i] });
    }
    // 33 classes spaced so that on Mar 19 (day 78) 12 classes have closed, and on Apr 1 26+ have been held.
    for (let i = 1; i <= 33; i++) {
      const d = new Date(Date.UTC(2027, 0, 15 + (i - 1) * 3));
      columns.push({
        slug: `class-${i}`,
        name: `Class ${i}`,
        max_score: 1,
        closes_at: d.toISOString(),
        optional_for_completeness: true,
        scale: ATT_SCALE
      });
    }
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.UTC(2027, 0, 22 + i * 14));
      columns.push({
        slug: `practice-lab-${i}`,
        name: `Practice Lab ${i}`,
        max_score: 1,
        closes_at: d.toISOString(),
        optional_for_completeness: true,
        scale: ATT_SCALE
      });
    }

    // Computed bump columns using is_scored / is_open!
    columns.push(
      {
        slug: "bump-classes",
        name: "Class Bump",
        max_score: 2,
        scale: BUMP_SCALE,
        score_expression: [
          "attended(x) = is_scored(x) and x >= 1",
          'earned = countif(gradebook_columns("class-*"), attended)',
          'open_cnt = countif(gradebook_columns("class-*"), is_open)',
          "earned >= 26 ? 2 : (earned + open_cnt < 26 ? 0 : 1)"
        ].join("\n")
      },
      {
        slug: "bump-labs",
        name: "Lab Bump",
        max_score: 2,
        scale: BUMP_SCALE,
        score_expression: [
          "attended(x) = is_scored(x) and x >= 1",
          'earned = countif(gradebook_columns("practice-lab-*"), attended)',
          'open_cnt = countif(gradebook_columns("practice-lab-*"), is_open)',
          "earned >= 5 ? 2 : (earned + open_cnt < 5 ? 0 : 1)"
        ].join("\n")
      },
      {
        slug: "final-grade",
        name: "Final Grade",
        max_score: 11,
        score_expression: 'grading_policy("earned")',
        render_expression: "grading_policy_label(score)"
      }
    );

    const skillReqs = (meets: number | null, appMax: number | null, notAppMax: number) => [
      ...(meets !== null
        ? [
            {
              kind: "count_at_least",
              label: "Meets",
              targets: ["skill-*"],
              threshold: { op: ">=", value: 2 },
              min_count: meets,
              retake_budget_id: "finals-reattempts"
            }
          ]
        : []),
      ...(appMax !== null
        ? [
            {
              kind: "count_at_most",
              label: "Approaching",
              targets: ["skill-*"],
              threshold: { op: "==", value: 1 },
              max_count: appMax,
              retake_budget_id: "finals-reattempts"
            }
          ]
        : []),
      {
        kind: "count_at_most",
        label: "Not approaching",
        targets: ["skill-*"],
        threshold: { op: "==", value: 0 },
        max_count: notAppMax,
        retake_budget_id: "finals-reattempts"
      }
    ];

    const schema = {
      schema_version: 1,
      gradebook: {
        name: "CS 2000 Spring 2027",
        final_grade_column: "final-grade",
        grading_policy: {
          version: 1,
          bonus_projection_mode: "assume_available",
          shared_retake_budgets: [
            {
              id: "finals-reattempts",
              label: "Finals-period re-attempts",
              target_slugs: ["final-skill-*"],
              max_upgrades: 2
            }
          ],
          modifiers: [
            {
              id: "class-participation",
              kind: "bonus_step",
              label: "Class participation",
              source_column_slug: "bump-classes",
              steps: 1,
              earned_value: 2,
              available_value: 1,
              forfeited_value: 0
            },
            {
              id: "practice-labs",
              kind: "bonus_step",
              label: "Practice labs",
              source_column_slug: "bump-labs",
              steps: 1,
              earned_value: 2,
              available_value: 1,
              forfeited_value: 0
            }
          ],
          tiers: [
            {
              grade: "A",
              requirements: [
                ...skillReqs(12, 1, 0),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 80 },
                {
                  kind: "weighted_avg_at_least",
                  label: "Pairings",
                  items: [{ slug: "pairing-*", weight: 1 }],
                  min_pct: 70
                }
              ]
            },
            {
              grade: "A-",
              requirements: [
                ...skillReqs(12, 1, 0),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 75 },
                {
                  kind: "weighted_avg_at_least",
                  label: "Pairings",
                  items: [{ slug: "pairing-*", weight: 1 }],
                  min_pct: 65
                }
              ]
            },
            {
              grade: "B+",
              requirements: [
                ...skillReqs(9, 4, 0),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 70 },
                {
                  kind: "weighted_avg_at_least",
                  label: "Pairings",
                  items: [{ slug: "pairing-*", weight: 1 }],
                  min_pct: 55
                }
              ]
            },
            {
              grade: "B",
              requirements: [
                ...skillReqs(9, 4, 0),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 65 },
                {
                  kind: "weighted_avg_at_least",
                  label: "Pairings",
                  items: [{ slug: "pairing-*", weight: 1 }],
                  min_pct: 50
                }
              ]
            },
            {
              grade: "B-",
              requirements: [
                ...skillReqs(9, 4, 0),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 60 },
                {
                  kind: "weighted_avg_at_least",
                  label: "Pairings",
                  items: [{ slug: "pairing-*", weight: 1 }],
                  min_pct: 40
                }
              ]
            },
            {
              grade: "C+",
              requirements: [
                ...skillReqs(7, null, 1),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 55 },
                {
                  kind: "weighted_avg_at_least",
                  label: "Pairings",
                  items: [{ slug: "pairing-*", weight: 1 }],
                  min_pct: 30
                }
              ]
            },
            {
              grade: "C",
              requirements: [
                ...skillReqs(7, null, 1),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 50 },
                {
                  kind: "weighted_avg_at_least",
                  label: "Pairings",
                  items: [{ slug: "pairing-*", weight: 1 }],
                  min_pct: 25
                }
              ]
            },
            {
              grade: "C-",
              requirements: [
                ...skillReqs(7, null, 1),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 45 },
                {
                  kind: "weighted_avg_at_least",
                  label: "Pairings",
                  items: [{ slug: "pairing-*", weight: 1 }],
                  min_pct: 20
                }
              ]
            },
            {
              grade: "D+",
              requirements: [
                ...skillReqs(null, null, 5),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 40 }
              ]
            },
            {
              grade: "D",
              requirements: [
                ...skillReqs(null, null, 5),
                { kind: "weighted_avg_at_least", label: "Crits", items: [{ slug: "crit-*", weight: 1 }], min_pct: 35 }
              ]
            },
            { grade: "D-", requirements: [...skillReqs(null, null, 5)] }
          ]
        }
      },
      columns,
      topics
    };

    const class26: Record<string, number> = {};
    for (let i = 1; i <= 26; i++) class26[`class-${i}`] = 1;
    // Case 2: 8 closed classes blank (classes 1..8 left blank on Mar 19 when classes 1..22 have closed -> 14 attended + 11 open = 25 < 26!)
    const case2Cells: Record<string, number> = { "crit-1": 90, "crit-2": 90, "crit-3": 90, "pairing-1": 90 };
    for (let i = 9; i <= 22; i++) case2Cells[`class-${i}`] = 1;

    const allSkillsMeets: Record<string, number> = {
      "crit-1": 90,
      "crit-2": 90,
      "crit-3": 90,
      "crit-4": 90,
      "crit-5": 90,
      "crit-6": 90,
      "pairing-1": 80,
      "pairing-2": 80,
      "pairing-3": 80
    };
    for (let k = 0; k < 13; k++) allSkillsMeets[`a1-skill-${k}`] = 2;

    const sim = simulateGradebookSchema(schema, [
      {
        name: "Case 2: 8 closed classes blank -> bump-classes forfeited (0)",
        now: "2027-03-19T12:00:00Z",
        cells: case2Cells,
        expect: { columns: { "bump-classes": 0 } }
      },
      {
        name: "Case 3: 26 classes attended -> bump-classes earned (2)",
        now: "2027-04-01T12:00:00Z",
        cells: { ...class26, "crit-1": 90, "crit-2": 90, "crit-3": 90, "crit-4": 90, "pairing-1": 90 },
        expect: { columns: { "bump-classes": 2 } }
      },
      {
        name: "Case 7: skills 0-4 (1M,4A) + 5-8 (2M,2A, 1 att) -> B+ base, A with both bumps",
        now: "2027-03-22T12:00:00Z",
        cells: {
          "crit-1": 90,
          "crit-2": 90,
          "crit-3": 90,
          "crit-4": 90,
          "pairing-1": 90,
          "a1-skill-0": 2,
          "a1-skill-1": 1,
          "a1-skill-2": 1,
          "a1-skill-3": 1,
          "a1-skill-4": 1,
          "a1-skill-5": 2,
          "a1-skill-6": 2,
          "a1-skill-7": 1,
          "a1-skill-8": 1,
          // Keep enough classes & labs attended so both bumps remain available
          ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`class-${i + 1}`, 1])),
          "practice-lab-0": 1,
          "practice-lab-1": 1,
          "practice-lab-2": 1,
          "practice-lab-3": 1
        },
        expect: {
          policy: {
            without_bonuses: "B+",
            highest_reachable: "A"
          }
        }
      },
      {
        name: "Completed term: grading_policy('earned') + grading_policy_label(score) renders A",
        now: "2027-05-05T12:00:00Z",
        cells: allSkillsMeets,
        expect: {
          columns: { "final-grade": { score: 11, rendered: "A" } },
          policy: { earned_so_far: "A", highest_reachable: "A" }
        }
      }
    ]);

    expect(sim.valid).toBe(true);
    expect(sim.summary.eval_error_count).toBe(0);
    expect(sim.summary.all_passed).toBe(true);
    expect(sim.students[0].policy?.modifiers.find((m) => m.id === "class-participation")?.state).toBe("forfeited");
    expect(sim.students[1].policy?.modifiers.find((m) => m.id === "class-participation")?.state).toBe("earned");
    expect(sim.students[3].columns["final-grade"].rendered).toBe("A");
  });
});

describe("CodeRabbit review regressions (#31, #36, #37, #38)", () => {
  test("#31: public view uses private ordinary inputs for instructor-only cascade while keeping public outputs strictly public", () => {
    const schema = {
      schema_version: 1,
      gradebook: { name: "Two-Row Privacy Cascade" },
      columns: [
        { slug: "hw", name: "HW", max_score: 100, released: true },
        { slug: "unreleased-hw", name: "Unreleased HW", max_score: 100, released: false },
        {
          slug: "secret-calc",
          name: "Secret Calc",
          max_score: 100,
          instructor_only: true,
          released: false,
          score_expression: 'gradebook_columns("hw") + gradebook_columns("unreleased-hw")'
        },
        {
          slug: "pub-from-secret",
          name: "Public From Secret",
          max_score: 200,
          released: true,
          score_expression: 'gradebook_columns("secret-calc")'
        },
        {
          slug: "pub-direct",
          name: "Public Direct",
          max_score: 100,
          released: true,
          score_expression: 'gradebook_columns("hw")'
        }
      ]
    };

    const sim = simulateGradebookSchema(
      schema,
      [
        {
          name: "Divergent Private/Public Student",
          source: "roster",
          view: "public",
          cells: {
            hw: { score: 10, released: true },
            "unreleased-hw": { score: 5, released: false }
          },
          private_cells: {
            hw: { score: 77, released: true },
            "unreleased-hw": { score: 23, released: false }
          }
        }
      ],
      { view: "public" }
    );

    expect(sim.valid).toBe(true);
    expect(sim.summary.all_passed).toBe(true);
    const cols = sim.students[0].columns;
    // Public ordinary outputs must strictly reflect public/released views (never leaking private 77 or unreleased 23)
    expect(cols["hw"].effective_score).toBe(10);
    expect(cols["unreleased-hw"].effective_score).toBeNull();
    // Instructor-only column remains hidden in public output
    expect(cols["secret-calc"].effective_score).toBeNull();
    // Public column depending on instructor-only calc receives the private cascade result (77 + 23 = 100)
    expect(cols["pub-from-secret"].effective_score).toBe(100);
    // Public column directly reading ordinary `hw` still receives the public score (10)
    expect(cols["pub-direct"].effective_score).toBe(10);
  });

  test("#36: expected column evaluation errors pass without failing summary while unexpected errors remain fatal", () => {
    const schema = {
      schema_version: 1,
      gradebook: { name: "Expected Error Suite" },
      columns: [
        { slug: "hw", name: "HW", max_score: 100 },
        { slug: "bad", name: "Bad", max_score: 100, score_expression: "nonexistent_fn()" },
        { slug: "ok", name: "OK", max_score: 100, score_expression: 'gradebook_columns("hw")' }
      ]
    };

    // Explicitly expecting the error on `bad` must NOT increment eval_error_count or fail all_passed
    const expectedPass = simulateGradebookSchema(schema, [
      {
        name: "Expected error passes",
        cells: { hw: 90 },
        expect: { columns: { bad: { error: true }, ok: 90 } }
      }
    ]);
    expect(expectedPass.valid).toBe(true);
    expect(expectedPass.summary.eval_error_count).toBe(0);
    expect(expectedPass.summary.assertion_failed).toBe(0);
    expect(expectedPass.summary.all_passed).toBe(true);

    // Unexpected error (no error: true expectation on `bad`) remains fatal
    const unexpectedFail = simulateGradebookSchema(schema, [
      {
        name: "Unexpected error fails",
        cells: { hw: 90 },
        expect: { columns: { ok: 90 } }
      }
    ]);
    expect(unexpectedFail.valid).toBe(true);
    expect(unexpectedFail.summary.eval_error_count).toBe(1);
    expect(unexpectedFail.summary.all_passed).toBe(false);

    // Expecting an error on a column that succeeds still fails the assertion
    const unmetExpectedErr = simulateGradebookSchema(schema, [
      {
        name: "Missing expected error fails",
        cells: { hw: 90 },
        expect: { columns: { bad: { error: true }, ok: { error: true } } }
      }
    ]);
    expect(unmetExpectedErr.summary.eval_error_count).toBe(0);
    expect(unmetExpectedErr.summary.assertion_failed).toBe(1);
    expect(unmetExpectedErr.summary.all_passed).toBe(false);
  });

  test("#37: evaluateExpressionTestCases preserves input-column scale for grading_policy()", () => {
    const discreteScale = {
      version: 1 as const,
      entries: [
        { value: 2, label: "Meets", tone: "success" as const },
        { value: 0, label: "Not Yet", tone: "danger" as const }
      ]
    };

    // With discrete scale {0, 2} and max_score=2, a score of 1 is impossible so `== 1` is unreachable ("F" -> rank 0).
    // Without preserving `scale`, the column would be treated as continuous [0, 2] and `== 1` would be reachable ("A" -> rank 1).
    const policy = {
      version: 1 as const,
      bonus_projection_mode: "assume_available" as const,
      fallback_grade: "F",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least" as const,
              targets: ["skill-1"],
              threshold: { op: "==" as const, value: 1 },
              min_count: 1
            }
          ]
        }
      ]
    };

    const withScale = evaluateExpressionTestCases(
      'grading_policy("highest_reachable")',
      [{ name: "open discrete skill cannot hit 1", inputs: {}, expect_score: 0, expect_rendered: "F" }],
      [{ id: 1, slug: "skill-1", max_score: 2, scale: discreteScale }],
      { gradingPolicy: policy, renderExpression: "grading_policy_label(score)" }
    );
    expect(withScale[0].passed).toBe(true);
    expect(withScale[0].score).toBe(0);
    expect(withScale[0].rendered).toBe("F");

    // And when max_score is null, the discrete scale's max entry (2) still makes `>= 2` reachable ("A" -> rank 1).
    const nullMaxPolicy = {
      ...policy,
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least" as const,
              targets: ["skill-1"],
              threshold: { op: ">=" as const, value: 2 },
              min_count: 1
            }
          ]
        }
      ]
    };
    const withNullMaxAndScale = evaluateExpressionTestCases(
      'grading_policy("highest_reachable")',
      [
        {
          name: "scale supplies max entry when max_score is null",
          inputs: {},
          expect_score: 11,
          expect_rendered: "A"
        }
      ],
      [{ id: 1, slug: "skill-1", max_score: null, scale: discreteScale }],
      { gradingPolicy: nullMaxPolicy, renderExpression: "grading_policy_label(score)" }
    );
    expect(withNullMaxAndScale[0].passed).toBe(true);
    expect(withNullMaxAndScale[0].score).toBe(11);
    expect(withNullMaxAndScale[0].rendered).toBe("A");
  });

  test("#38: evaluateExpressionTestCases derives is_missing consistently with schema simulation when rendering", () => {
    const cols = [{ id: 1, slug: "hw-1", max_score: 100 }];

    // Dependency-free null expression renders "Missing"
    const depFreeNull = evaluateExpressionTestCases(
      "1 > 2 ? 10 : null",
      [{ name: "dep-free null", inputs: {}, expect_score: null, expect_rendered: "Missing" }],
      cols,
      { renderExpression: "letter(score, max_score)", maxScoreForRender: 100 }
    );
    expect(depFreeNull[0].passed).toBe(true);
    expect(depFreeNull[0].rendered).toBe("Missing");

    // Runtime-error expression renders "Missing"
    const runtimeErr = evaluateExpressionTestCases("unknown_fn()", [{ name: "runtime error", inputs: {} }], cols, {
      renderExpression: "letter(score, max_score)",
      maxScoreForRender: 100
    });
    expect(runtimeErr[0].error).toBeTruthy();
    expect(runtimeErr[0].rendered).toBe("Missing");

    // Expression with dependencies returning null renders "-"
    const depBearingNull = evaluateExpressionTestCases(
      'gradebook_columns("hw-1")',
      [{ name: "dep-bearing blank", inputs: {}, expect_score: null, expect_rendered: "-" }],
      cols,
      { renderExpression: "letter(score, max_score)", maxScoreForRender: 100 }
    );
    expect(depBearingNull[0].passed).toBe(true);
    expect(depBearingNull[0].rendered).toBe("-");
  });
});
