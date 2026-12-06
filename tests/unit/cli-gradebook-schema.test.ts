/**
 * @jest-environment node
 */

import {
  computeGradebookSchemaDiff,
  GRADEBOOK_SCHEMA_VERSION,
  validateGradebookSchema,
  type CurrentGradebookState,
  type GradebookSchemaDocument
} from "../../supabase/functions/cli/utils/gradebookSchema";

function makeCurrentState(): CurrentGradebookState {
  return {
    gradebook: {
      name: "CS 2100",
      description: "Main gradebook",
      expression_prefix: null,
      final_grade_column_slug: "final"
    },
    features: {
      "gradebook-column-groups": true,
      "gradebook-topics": true
    },
    columns: [
      {
        id: 1,
        slug: "assignment-hw1",
        name: "HW 1",
        description: null,
        max_score: 100,
        score_expression: 'assignments("hw1")',
        render_expression: null,
        released: true,
        instructor_only: false,
        show_max_score: true,
        show_calculated_ranges: false,
        sort_order: 0,
        group_id: 10,
        topic_id: null,
        attempt_number: null,
        assignment_backed: true
      },
      {
        id: 2,
        slug: "quiz-1-coupling",
        name: "Attempt 1: Coupling",
        description: null,
        max_score: 4,
        score_expression: null,
        render_expression: null,
        released: true,
        instructor_only: false,
        show_max_score: true,
        show_calculated_ranges: false,
        sort_order: 1,
        group_id: null,
        topic_id: 20,
        attempt_number: 1,
        assignment_backed: false
      },
      {
        id: 3,
        slug: "topic-coupling",
        name: "Coupling (best)",
        description: null,
        max_score: 4,
        score_expression: 'max(gradebook_columns("quiz-1-coupling"))',
        render_expression: null,
        released: false,
        instructor_only: true,
        show_max_score: true,
        show_calculated_ranges: false,
        sort_order: 2,
        group_id: null,
        topic_id: null,
        attempt_number: null,
        assignment_backed: false
      },
      {
        id: 4,
        slug: "final",
        name: "Final Grade",
        description: null,
        max_score: 100,
        score_expression: 'gradebook_columns("assignment-hw1")',
        render_expression: "letter(score, max_score)",
        released: false,
        instructor_only: false,
        show_max_score: true,
        show_calculated_ranges: false,
        sort_order: 3,
        group_id: null,
        topic_id: null,
        attempt_number: null,
        assignment_backed: false
      }
    ],
    groups: [{ id: 10, name: "Homeworks", column_slugs: ["assignment-hw1"] }],
    topics: [
      {
        id: 20,
        name: "Coupling",
        standing_column_slug: "topic-coupling",
        standing_rule: "best",
        attempts: [{ column: "quiz-1-coupling", attempt_number: 1 }]
      }
    ]
  };
}

describe("gradebookSchema", () => {
  describe("validateGradebookSchema", () => {
    it("accepts a valid complete schema", () => {
      const res = validateGradebookSchema({
        schema_version: GRADEBOOK_SCHEMA_VERSION,
        gradebook: { name: "CS 2100", final_grade_column: "final" },
        columns: [
          { slug: "hw-1", name: "HW 1", max_score: 100 },
          { slug: "q1", name: "Quiz 1", max_score: 4 },
          { slug: "t1", name: "Topic 1", max_score: 4, score_expression: 'gradebook_columns("q1")' },
          { slug: "final", name: "Final", max_score: 100, score_expression: 'gradebook_columns("hw-1")' }
        ],
        groups: [{ name: "Homeworks", columns: ["hw-1"] }],
        topics: [
          {
            name: "Design",
            standing_column: "t1",
            standing_rule: "best",
            attempts: [{ column: "q1", attempt_number: 1 }]
          }
        ]
      });
      expect(res.valid).toBe(true);
      expect(res.errors).toEqual([]);
      expect(res.schema?.columns).toHaveLength(4);
    });

    it("catches duplicate slugs, case-insensitive duplicate groups, and standing-as-attempt conflicts", () => {
      const res = validateGradebookSchema({
        schema_version: 1,
        gradebook: { final_grade_column: "missing-slug" },
        columns: [
          { slug: "c1", name: "Col 1", max_score: 100 },
          { slug: "c1", name: "Dup Col", max_score: Number.NaN }
        ],
        groups: [
          { name: "HW", columns: ["c1"] },
          { name: "hw", columns: ["c1"] }
        ],
        topics: [
          {
            name: "T1",
            standing_column: "c1",
            standing_rule: "invalid" as unknown as "best",
            attempts: [
              { column: "c1", attempt_number: 1 },
              { column: "unknown", attempt_number: 1 }
            ]
          }
        ]
      });
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes('Duplicate column slug "c1"'))).toBe(true);
      expect(res.errors.some((e) => e.includes("Duplicate group name"))).toBe(true);
      expect(res.errors.some((e) => e.includes("listed in multiple groups"))).toBe(true);
      expect(res.errors.some((e) => e.includes("cannot be both standing"))).toBe(true);
      expect(res.errors.some((e) => e.includes("standing_rule"))).toBe(true);
      expect(res.errors.some((e) => e.includes("final_grade_column"))).toBe(true);
    });
  });

  describe("computeGradebookSchemaDiff", () => {
    it("produces zero operations for an identical schema (no-op suppression)", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        gradebook: {
          name: "CS 2100",
          description: "Main gradebook",
          expression_prefix: null,
          final_grade_column: "final"
        },
        columns: current.columns.map((c) => ({
          slug: c.slug,
          name: c.name,
          description: c.description,
          max_score: c.max_score,
          score_expression: c.score_expression,
          render_expression: c.render_expression,
          released: c.released,
          instructor_only: c.instructor_only,
          show_max_score: c.show_max_score,
          show_calculated_ranges: c.show_calculated_ranges,
          assignment_backed: c.assignment_backed
        })),
        groups: [{ name: "Homeworks", columns: ["assignment-hw1"] }],
        topics: [
          {
            name: "Coupling",
            standing_column: "topic-coupling",
            standing_rule: "best",
            attempts: [{ column: "quiz-1-coupling", attempt_number: 1 }]
          }
        ]
      };

      const diff = computeGradebookSchemaDiff(current, desired, { prune: true });
      expect(diff.total_operations).toBe(0);
      expect(diff.reorder_needed).toBe(false);
      expect(diff.has_destructive_changes).toBe(false);
      expect(diff.warnings).toEqual([]);
    });

    it("protects assignment-backed columns from expression edits and pruning", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: [
          {
            slug: "assignment-hw1",
            name: "Renamed HW",
            max_score: 50,
            score_expression: "100"
          },
          {
            slug: "new-bonus",
            name: "Bonus",
            max_score: 5
          }
        ]
      };

      const diff = computeGradebookSchemaDiff(current, desired, { prune: true });
      expect(diff.columns_to_create.map((c) => c.slug)).toEqual(["new-bonus"]);
      expect(diff.columns_to_update).toEqual([]);
      // quiz-1-coupling, topic-coupling, final pruned; assignment-hw1 NOT pruned
      expect(diff.columns_to_delete.map((c) => c.slug)).toEqual(["quiz-1-coupling", "topic-coupling", "final"]);
      expect(diff.has_destructive_changes).toBe(true);
      expect(diff.warnings.length).toBeGreaterThanOrEqual(3);
    });

    it("flags exposing an instructor-only column as destructive", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) => ({
          slug: c.slug,
          name: c.name,
          max_score: c.max_score,
          instructor_only: c.slug === "topic-coupling" ? false : c.instructor_only
        }))
      };

      const diff = computeGradebookSchemaDiff(current, desired, { prune: false });
      expect(diff.columns_to_update).toHaveLength(1);
      expect(diff.columns_to_update[0]!.changed_fields).toEqual(["instructor_only"]);
      expect(diff.has_destructive_changes).toBe(true);
    });
  });
});
