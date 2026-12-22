/**
 * @jest-environment node
 */

import {
  createCS2000PolicyTemplate,
  createCS2100PolicyTemplate,
  createCS4130PolicyTemplate,
  parseColumnScale,
  parseGradingPolicy
} from "@/lib/gradebookGradingPolicy";
import {
  canonicalJsonEqual,
  findUnknownPolicySlugs,
  lookupScaleLabel,
  summarizeGradingPolicy,
  validateColumnScale,
  validateGradingPolicy
} from "../../supabase/functions/cli/utils/gradebookPolicyValidation";
import {
  buildGradebookSchemaRpcPlan,
  computeGradebookSchemaDiff,
  GRADEBOOK_SCHEMA_VERSION,
  preflightGradebookSchemaPlan,
  validateGradebookSchema,
  type CurrentGradebookState,
  type GradebookSchemaDocument
} from "../../supabase/functions/cli/utils/gradebookSchema";
import {
  expressionUsesGradingPolicy,
  extractAndValidateDependencies,
  validateRenderExpression
} from "../../supabase/functions/cli/utils/gradebookExpressions";

const preflightTools = { extractDependencies: extractAndValidateDependencies, validateRenderExpression };

const SKILL_SCALE = {
  version: 1 as const,
  entries: [
    { value: 2, label: "Meets Expectations", short_label: "Meets", tone: "success" as const },
    { value: 1, label: "Approaching Expectations", short_label: "Appr", tone: "warning" as const },
    { value: 0, label: "Not Approaching", short_label: "Not yet", tone: "danger" as const }
  ]
};

describe("gradebookPolicyValidation parity with lib/gradebookGradingPolicy", () => {
  test("accepts all built-in templates and rich display/triage options identically to Zod", () => {
    const cs4130 = createCS4130PolicyTemplate();
    const cs2000 = createCS2000PolicyTemplate({ retakesBindingFrom: "2026-12-10" });
    const cs2100 = {
      ...createCS2100PolicyTemplate(),
      instructor_display: {
        cell_style: "pill",
        label_style: "short",
        row_style: "zebra",
        show_header_distributions: true,
        summary_columns: ["highest_reachable", "without_bonuses", "earned_so_far", "next_step"]
      },
      student_display: {
        show_highest_reachable: true,
        show_completed_standing: true,
        show_earned_so_far: false
      },
      triage_filters: [
        { kind: "builtin", id: "cannot_reach_top", label: "Off track for A" },
        { kind: "cannot_reach", id: "no-b", grade: "B" },
        {
          kind: "column_count",
          id: "low-topics",
          label: "2+ low topics",
          targets: ["topic-*"],
          when: { op: "<", value: 70 },
          min_count: 2
        },
        {
          kind: "grade_at_most",
          id: "at-risk",
          label: "C or below",
          metric: "highest_reachable",
          grade: "C"
        },
        {
          kind: "modifier_state",
          id: "bump-earned",
          label: "Bump earned",
          modifier_id: "lecture-activity-bump",
          state: "earned"
        }
      ]
    };

    for (const candidate of [cs4130, cs2000, cs2100]) {
      expect(parseGradingPolicy(candidate).ok).toBe(true);
      expect(validateGradingPolicy(candidate).valid).toBe(true);
    }
  });

  test("rejects the same invalid grading policies as Zod", () => {
    const base = createCS2100PolicyTemplate();
    const invalidCases: Array<[string, unknown]> = [
      ["non-object", "nope"],
      ["wrong version", { ...base, version: 2 }],
      ["empty tiers", { ...base, tiers: [] }],
      ["duplicate tier grade", { ...base, tiers: [base.tiers[0], base.tiers[0]] }],
      ["fallback matches tier", { ...base, fallback_grade: "A" }],
      [
        "unknown retake budget",
        {
          ...base,
          tiers: [
            {
              grade: "A",
              requirements: [
                {
                  kind: "count_at_least",
                  targets: ["hw-1"],
                  threshold: { op: ">=", value: 1 },
                  min_count: 1,
                  retake_budget_id: "missing-budget"
                }
              ]
            }
          ]
        }
      ],
      [
        "unequal weights with drop_lowest",
        {
          ...base,
          tiers: [
            {
              grade: "A",
              requirements: [
                {
                  kind: "weighted_avg_at_least",
                  items: [
                    { slug: "hw-1", weight: 1 },
                    { slug: "hw-2", weight: 2 }
                  ],
                  drop_lowest: 1,
                  min_pct: 80
                }
              ]
            }
          ]
        }
      ],
      [
        "bad binding_from date",
        {
          ...base,
          shared_retake_budgets: [
            { id: "b1", label: "B1", target_slugs: ["hw-*"], max_upgrades: 1, binding_from: "2026-02-30" }
          ]
        }
      ],
      [
        "unknown cap max_grade",
        {
          ...base,
          modifiers: [
            {
              id: "c1",
              kind: "cap",
              label: "Cap",
              source_column_slug: "abs",
              max_grade: "Z",
              threshold_op: ">",
              threshold_value: 3
            }
          ]
        }
      ],
      [
        "unknown bonus_dimension target",
        {
          ...base,
          modifiers: [
            {
              id: "d1",
              kind: "bonus_dimension",
              label: "Bonus",
              source_column_slug: "b",
              target_dimension_id: "nope",
              delta: 5,
              earned_value: 1
            }
          ]
        }
      ],
      ["cannot_reach unknown grade", { ...base, triage_filters: [{ kind: "cannot_reach", id: "bad", grade: "Z" }] }],
      ["reserved triage id all", { ...base, triage_filters: [{ kind: "cannot_reach", id: "all", grade: "A" }] }],
      [
        "ambiguous column_count.when",
        {
          ...base,
          triage_filters: [
            {
              kind: "column_count",
              id: "bad-when",
              label: "Bad",
              targets: ["hw-*"],
              when: { status: "missing", tone: "danger" },
              min_count: 1
            }
          ]
        }
      ],
      [
        "min_count > max_count",
        {
          ...base,
          triage_filters: [
            {
              kind: "column_count",
              id: "bad-bounds",
              label: "Bad",
              targets: ["hw-*"],
              when: { status: "missing" },
              min_count: 3,
              max_count: 1
            }
          ]
        }
      ],
      ["unknown summary column id", { ...base, instructor_display: { summary_columns: ["headline"] } }],
      [
        "unknown modifier in modifier_state filter",
        {
          ...base,
          triage_filters: [{ kind: "modifier_state", id: "m1", label: "M1", modifier_id: "ghost", state: "earned" }]
        }
      ]
    ];

    for (const [name, candidate] of invalidCases) {
      expect([name, parseGradingPolicy(candidate).ok]).toEqual([name, false]);
      expect([name, validateGradingPolicy(candidate).valid]).toEqual([name, false]);
    }
  });

  test("validates column scales identically to Zod and resolves labels via lookupScaleLabel", () => {
    expect(parseColumnScale(SKILL_SCALE).ok).toBe(true);
    const parsed = validateColumnScale({
      version: 1,
      entries: [...SKILL_SCALE.entries].reverse()
    });
    expect(parsed.valid).toBe(true);
    expect(parsed.value?.entries.map((e) => e.value)).toEqual([2, 1, 0]);

    for (const bad of [
      { version: 2, entries: SKILL_SCALE.entries },
      { version: 1, entries: [] },
      {
        version: 1,
        entries: [
          { value: 1, label: "A", tone: "success" },
          { value: 1, label: "B", tone: "danger" }
        ]
      },
      { version: 1, entries: [{ value: 1, label: "A", tone: "purple" }] },
      { version: 1, entries: [{ value: 1, label: "   ", tone: "success" }] }
    ]) {
      expect(parseColumnScale(bad).ok).toBe(false);
      expect(validateColumnScale(bad).valid).toBe(false);
    }

    expect(lookupScaleLabel(SKILL_SCALE, 2)).toBe("Meets Expectations");
    expect(lookupScaleLabel(SKILL_SCALE, 1.5)).toBe("Approaching Expectations");
    expect(lookupScaleLabel(SKILL_SCALE, 0)).toBe("Not Approaching");
    expect(lookupScaleLabel(SKILL_SCALE, -1)).toBeNull();
    expect(lookupScaleLabel(SKILL_SCALE, null)).toBeNull();
  });

  test("findUnknownPolicySlugs, canonicalJsonEqual, and summarizeGradingPolicy", () => {
    const policy = createCS2100PolicyTemplate() as unknown as Record<string, unknown>;
    expect(findUnknownPolicySlugs(policy, ["hw-1", "lab-1", "codewalk-1", "topic-1", "lecture-activities"])).toEqual(
      []
    );
    expect(findUnknownPolicySlugs(policy, ["hw-1", "lab-1"])).toEqual(["codewalk-*", "topic-*", "lecture-activities"]);

    expect(canonicalJsonEqual({ a: 1, b: { x: 2, y: 3 } }, { b: { y: 3, x: 2 }, a: 1 })).toBe(true);
    expect(canonicalJsonEqual({ a: 1 }, { a: 2 })).toBe(false);

    expect(summarizeGradingPolicy(policy)).toMatchObject({
      tier_count: 11,
      modifier_count: 1,
      retake_budget_count: 0,
      bonus_projection_mode: "assume_available"
    });
  });

  test("normalizes trimmed policy identifiers identically to Zod parseGradingPolicy", () => {
    const padded = {
      version: 1,
      bonus_projection_mode: "assume_available",
      fallback_grade: " F ",
      shared_retake_budgets: [{ id: " b1 ", label: " Retakes ", target_slugs: [" hw-* "], max_upgrades: 2 }],
      modifiers: [
        {
          id: " m1 ",
          kind: "bonus_step",
          label: " Bonus ",
          description: "  keep leading/trailing description spaces  ",
          source_column_slug: " bonus ",
          steps: 1,
          max_grade: " A ",
          earned_value: 1
        }
      ],
      tiers: [
        {
          grade: " A ",
          band: " Top ",
          requirements: [
            {
              kind: "count_at_least",
              label: " Homework ",
              targets: [" hw "],
              threshold: { op: ">=", value: 90 },
              min_count: 1,
              retake_budget_id: " b1 "
            }
          ]
        }
      ]
    };

    const zodRes = parseGradingPolicy(padded);
    const cliRes = validateGradingPolicy(padded);
    expect(zodRes.ok).toBe(true);
    expect(cliRes.valid).toBe(true);
    if (zodRes.ok) {
      expect(cliRes.value).toEqual(zodRes.value);
    }
  });
});

describe("gradebookSchema ladders, scales, and group rollups", () => {
  function makeLaddersState(): CurrentGradebookState {
    return {
      gradebook: {
        name: "CS 2000",
        description: null,
        expression_prefix: null,
        final_grade_column_slug: null,
        grading_policy: null
      },
      features: {
        "gradebook-column-groups": true,
        "gradebook-topics": true
      },
      columns: [
        {
          id: 1,
          slug: "skill-1",
          name: "Skill 1",
          description: null,
          max_score: 2,
          score_expression: null,
          render_expression: null,
          released: true,
          instructor_only: false,
          show_max_score: false,
          show_calculated_ranges: false,
          scale: SKILL_SCALE,
          optional_for_completeness: false,
          pin_order: null,
          is_locked: false,
          sort_order: 0,
          group_id: 10,
          topic_id: null,
          attempt_number: null,
          assignment_backed: false
        },
        {
          id: 2,
          slug: "skills-meets",
          name: "Skills at Meets",
          description: null,
          max_score: 1,
          score_expression: 'countif(gradebook_columns("skill-*"), f(x) = x.score == 2)',
          dependencies: { gradebook_columns: [1] },
          render_expression: null,
          released: true,
          instructor_only: false,
          show_max_score: true,
          show_calculated_ranges: false,
          scale: null,
          optional_for_completeness: false,
          pin_order: 1,
          is_locked: false,
          sort_order: 1,
          group_id: null,
          topic_id: null,
          attempt_number: null,
          assignment_backed: false
        }
      ],
      groups: [
        {
          id: 10,
          name: "Skills",
          column_slugs: ["skill-1"],
          summary_column_slug: "skills-meets",
          collapsed_mode: "summary_column"
        }
      ],
      topics: []
    };
  }

  test("suppresses no-ops for matching scales (even with reordered keys), policy, and group rollups", () => {
    const current = makeLaddersState();
    const policy = createCS2100PolicyTemplate() as unknown as Record<string, unknown>;
    current.gradebook.grading_policy = policy;

    const desiredDoc: GradebookSchemaDocument = {
      schema_version: GRADEBOOK_SCHEMA_VERSION,
      gradebook: {
        name: "CS 2000",
        description: null,
        expression_prefix: null,
        final_grade_column: null,
        grading_policy: JSON.parse(JSON.stringify(policy))
      },
      features: { "gradebook-column-groups": true, "gradebook-topics": true },
      columns: [
        {
          slug: "skill-1",
          name: "Skill 1",
          max_score: 2,
          released: true,
          instructor_only: false,
          show_max_score: false,
          show_calculated_ranges: false,
          scale: {
            entries: SKILL_SCALE.entries.map((e) => ({
              tone: e.tone,
              label: e.label,
              short_label: e.short_label,
              value: e.value
            })),
            version: 1
          },
          optional_for_completeness: false,
          pin_order: null,
          is_locked: false
        },
        {
          slug: "skills-meets",
          name: "Skills at Meets",
          max_score: 1,
          score_expression: 'countif(gradebook_columns("skill-*"), f(x) = x.score == 2)',
          released: true,
          instructor_only: false,
          show_max_score: true,
          show_calculated_ranges: false,
          scale: null,
          optional_for_completeness: false,
          pin_order: 1,
          is_locked: false
        }
      ],
      groups: [
        {
          name: "Skills",
          columns: ["skill-1"],
          summary_column: "skills-meets",
          collapsed_mode: "summary_column"
        }
      ],
      topics: []
    };

    const validated = validateGradebookSchema(desiredDoc);
    expect(validated.valid).toBe(true);
    const diff = computeGradebookSchemaDiff(current, validated.schema!);
    expect(diff.total_operations).toBe(0);
  });

  test("plans column scale/lock/pin/optional, group rollup, and grading_policy changes into RPC plan", () => {
    const current = makeLaddersState();
    const policy = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["skill-*", "missing-slug"],
              threshold: { op: ">=", value: 2 },
              min_count: 1
            }
          ]
        }
      ]
    };

    const validated = validateGradebookSchema({
      schema_version: 1,
      gradebook: { grading_policy: policy },
      columns: [
        {
          slug: "skill-1",
          name: "Skill 1",
          is_locked: true,
          pin_order: 2,
          optional_for_completeness: true,
          scale: null
        },
        {
          slug: "skills-meets",
          name: "Skills at Meets",
          pin_order: null
        },
        {
          slug: "skill-2",
          name: "Skill 2",
          max_score: 2,
          scale: SKILL_SCALE,
          optional_for_completeness: true,
          pin_order: 3,
          is_locked: true
        }
      ],
      groups: [
        {
          name: "Skills",
          columns: ["skill-1", "skill-2"],
          summary_column: null,
          collapsed_mode: "counts"
        }
      ]
    });
    expect(validated.valid).toBe(true);

    const diff = computeGradebookSchemaDiff(current, validated.schema!);
    expect(Object.keys(diff.gradebook_changes)).toEqual(["grading_policy"]);
    expect(diff.columns_to_update.find((u) => u.slug === "skill-1")?.changed_fields).toEqual([
      "scale",
      "optional_for_completeness",
      "pin_order",
      "is_locked"
    ]);
    expect(diff.columns_to_update.find((u) => u.slug === "skills-meets")?.changed_fields).toEqual(["pin_order"]);
    expect(diff.groups_changes).toEqual([
      {
        action: "update",
        id: 10,
        name: "Skills",
        columns: ["skill-1", "skill-2"],
        summary_column: null,
        collapsed_mode: "counts"
      }
    ]);

    const preflight = preflightGradebookSchemaPlan(current, validated.schema!, diff, preflightTools);
    expect(preflight.errors).toEqual([]);
    expect(preflight.warnings.some((w) => w.includes("missing-slug"))).toBe(true);

    const rpcPlan = buildGradebookSchemaRpcPlan(current, validated.schema!, diff, preflight, 42);
    expect(rpcPlan.gradebook).toEqual({ grading_policy: policy });
    expect(rpcPlan.columns_create).toEqual([
      expect.objectContaining({
        slug: "skill-2",
        scale: SKILL_SCALE,
        optional_for_completeness: true,
        pin_order: 3,
        is_locked: true
      })
    ]);
    expect(rpcPlan.columns_update.find((u) => u.slug === "skill-1")?.set).toEqual({
      scale: null,
      optional_for_completeness: true,
      pin_order: 2,
      is_locked: true
    });
    expect(rpcPlan.groups?.desired).toEqual([
      {
        id: 10,
        name: "Skills",
        columns: ["skill-1", "skill-2"],
        summary_column: null,
        collapsed_mode: "counts"
      }
    ]);
  });

  test("rejects invalid scale, pin_order, group summary_column/collapsed_mode, and grading_policy in schema validation", () => {
    const res = validateGradebookSchema({
      schema_version: 1,
      gradebook: { grading_policy: { version: 2 } },
      columns: [
        {
          slug: "c1",
          name: "Col 1",
          pin_order: -1,
          scale: { version: 1, entries: [] }
        }
      ],
      groups: [
        {
          name: "G1",
          columns: ["c1"],
          summary_column: "does-not-exist",
          collapsed_mode: "bogus"
        }
      ]
    });
    expect(res.valid).toBe(false);
    expect(res.errors.join("\n")).toContain("pin_order");
    expect(res.errors.join("\n")).toContain("invalid scale");
    expect(res.errors.join("\n")).toContain("summary_column");
    expect(res.errors.join("\n")).toContain("collapsed_mode");
    expect(res.errors.join("\n")).toContain("grading_policy");
  });

  test("classifies clearing grading_policy as destructive and clears pruned group summary_column references", () => {
    const state = makeLaddersState();
    state.gradebook.grading_policy = createCS2100PolicyTemplate() as unknown as Record<string, unknown>;

    // Schema clears grading_policy and prunes `skills-meets` (currently group 10's summary_column)
    const desired = validateGradebookSchema({
      schema_version: 1,
      gradebook: { grading_policy: null },
      columns: [
        {
          slug: "skill-1",
          name: "Skill 1",
          max_score: 2,
          released: true,
          show_max_score: false,
          scale: SKILL_SCALE
        }
      ],
      groups: [
        {
          name: "Skills",
          columns: ["skill-1"]
          // summary_column intentionally omitted while `skills-meets` is being pruned
        }
      ]
    });
    expect(desired.valid).toBe(true);

    const diff = computeGradebookSchemaDiff(state, desired.schema!, { prune: true });
    expect(diff.has_destructive_changes).toBe(true);
    expect(diff.destructive_reasons).toContain("clear grading_policy");
    expect(diff.columns_to_delete.map((c) => c.slug)).toEqual(["skills-meets"]);

    const preflight = preflightGradebookSchemaPlan(state, desired.schema!, diff, {
      extractDependencies: extractAndValidateDependencies,
      validateRenderExpression
    });
    expect(preflight.errors).toEqual([]);

    const rpcPlan = buildGradebookSchemaRpcPlan(state, desired.schema!, diff, preflight, 99);
    expect(rpcPlan.groups?.desired).toEqual([
      {
        id: 10,
        name: "Skills",
        columns: ["skill-1"],
        summary_column: null,
        collapsed_mode: "summary_column"
      }
    ]);
  });

  test("#13 & #32: prefix grading_policy() helper does not cycle independent columns and blocks clearing policy when called", () => {
    const policy = {
      version: 1,
      bonus_projection_mode: "assume_available",
      modifiers: [],
      tiers: [
        {
          grade: "A",
          requirements: [
            {
              kind: "count_at_least",
              targets: ["hw"],
              threshold: { op: ">=", value: 8 },
              min_count: 1
            }
          ]
        }
      ]
    };
    const prefix = "course_grade() = grading_policy()";

    expect(expressionUsesGradingPolicy("10", prefix)).toBe(false);
    expect(expressionUsesGradingPolicy("course_grade()", prefix)).toBe(true);

    const state: CurrentGradebookState = {
      gradebook: {
        name: "Prefix Policy Course",
        description: null,
        expression_prefix: prefix,
        final_grade_column_slug: "final",
        grading_policy: policy
      },
      features: { "gradebook-column-groups": true, "gradebook-topics": true },
      columns: [
        {
          id: 1,
          slug: "hw",
          name: "HW",
          description: null,
          max_score: 10,
          score_expression: "10",
          render_expression: null,
          released: true,
          instructor_only: false,
          show_max_score: true,
          show_calculated_ranges: false,
          sort_order: 0,
          group_id: null,
          topic_id: null,
          attempt_number: null,
          assignment_backed: false,
          dependencies: null
        },
        {
          id: 2,
          slug: "final",
          name: "Final",
          description: null,
          max_score: 11,
          score_expression: "course_grade()",
          render_expression: "grading_policy_label(score)",
          released: false,
          instructor_only: false,
          show_max_score: false,
          show_calculated_ranges: false,
          sort_order: 1,
          group_id: null,
          topic_id: null,
          attempt_number: null,
          assignment_backed: false,
          dependencies: { gradebook_columns: [1] }
        }
      ],
      groups: [],
      topics: []
    };

    // Validating with policy intact succeeds (no false self-cycle on `hw`).
    const keepDoc = validateGradebookSchema({
      schema_version: GRADEBOOK_SCHEMA_VERSION,
      gradebook: { name: "Prefix Policy Course", expression_prefix: prefix, grading_policy: policy },
      columns: [
        { slug: "hw", name: "HW", max_score: 10, score_expression: "10" },
        { slug: "final", name: "Final", max_score: 11, score_expression: "course_grade()" }
      ]
    });
    expect(keepDoc.valid).toBe(true);
    const keepDiff = computeGradebookSchemaDiff(state, keepDoc.schema!);
    const keepPreflight = preflightGradebookSchemaPlan(state, keepDoc.schema!, keepDiff, preflightTools);
    expect(keepPreflight.errors).toEqual([]);

    // Clearing the policy fails preflight because `final` calls `grading_policy()` through `course_grade()`.
    const clearDoc = validateGradebookSchema({
      schema_version: GRADEBOOK_SCHEMA_VERSION,
      gradebook: { name: "Prefix Policy Course", expression_prefix: prefix, grading_policy: null },
      columns: [
        { slug: "hw", name: "HW", max_score: 10, score_expression: "10" },
        { slug: "final", name: "Final", max_score: 11, score_expression: "course_grade()" }
      ]
    });
    expect(clearDoc.valid).toBe(true);
    const clearDiff = computeGradebookSchemaDiff(state, clearDoc.schema!);
    const clearPreflight = preflightGradebookSchemaPlan(state, clearDoc.schema!, clearDiff, preflightTools);
    expect(clearPreflight.errors.join("\n")).toMatch(/final.*grading_policy/i);
  });
});
