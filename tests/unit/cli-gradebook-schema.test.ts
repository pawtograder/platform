/**
 * @jest-environment node
 */

import {
  planColumnRelease,
  staffOnlySwitchProblem,
  buildGradebookSchemaRpcPlan,
  computeGradebookSchemaDiff,
  GRADEBOOK_SCHEMA_VERSION,
  parseStrictIsoTimestamp,
  preflightGradebookSchemaPlan,
  validateGradebookSchema,
  type CurrentGradebookState,
  type GradebookSchemaDocument
} from "../../supabase/functions/cli/utils/gradebookSchema";
import {
  extractAndValidateDependencies,
  validateRenderExpression
} from "../../supabase/functions/cli/utils/gradebookExpressions";

const tools = { extractDependencies: extractAndValidateDependencies, validateRenderExpression };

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
        dependencies: { gradebook_columns: [2] },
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
        dependencies: { gradebook_columns: [1] },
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

  describe("validation semantics", () => {
    it("#3: final_grade_column accepts a slug or explicit null and rejects other types", () => {
      const base = { schema_version: 1, columns: [{ slug: "final", name: "Final", max_score: 100 }] };
      expect(
        validateGradebookSchema({ ...base, gradebook: { final_grade_column: "final" } }).schema?.gradebook
      ).toEqual({ final_grade_column: "final" });
      expect(validateGradebookSchema({ ...base, gradebook: { final_grade_column: null } }).schema?.gradebook).toEqual({
        final_grade_column: null
      });
      expect(validateGradebookSchema({ ...base, gradebook: {} }).schema?.gradebook).toEqual({});
      for (const bad of [false, true, 0, "", "   ", ["final"], { slug: "final" }]) {
        const res = validateGradebookSchema({ ...base, gradebook: { final_grade_column: bad } });
        expect(res.valid).toBe(false);
        expect(res.errors).toEqual(["gradebook.final_grade_column must be a column slug or null"]);
      }
    });

    it("#3: a boolean final_grade_column never plans clearing the stored pointer", () => {
      const res = validateGradebookSchema({
        schema_version: 1,
        gradebook: { final_grade_column: false },
        columns: [{ slug: "final", name: "Final" }]
      });
      expect(res.valid).toBe(false);
      expect(res.schema).toBeNull();
    });

    it("#20: omitted max_score keeps the stored value; explicit null clears it", () => {
      const current = makeCurrentState();
      const omitted = validateGradebookSchema({
        schema_version: 1,
        columns: [{ slug: "final", name: "Final Grade" }]
      });
      expect(omitted.valid).toBe(true);
      expect("max_score" in omitted.schema!.columns[0]!).toBe(false);
      const keep = computeGradebookSchemaDiff(current, omitted.schema!);
      expect(keep.columns_to_update).toEqual([]);

      const cleared = validateGradebookSchema({
        schema_version: 1,
        columns: [{ slug: "final", name: "Final Grade", max_score: null }]
      });
      expect(cleared.schema!.columns[0]!.max_score).toBeNull();
      const clear = computeGradebookSchemaDiff(current, cleared.schema!);
      expect(clear.columns_to_update).toHaveLength(1);
      expect(clear.columns_to_update[0]!.patch).toEqual({ max_score: null });

      // The RPC plan carries the explicit null; an omitted field is absent from `set`.
      const preflight = preflightGradebookSchemaPlan(current, cleared.schema!, clear, tools);
      const rpc = buildGradebookSchemaRpcPlan(current, cleared.schema!, clear, preflight, 1);
      expect(rpc.columns_update).toEqual([{ id: 4, slug: "final", set: { max_score: null } }]);
    });

    it("keeps omitted vs null distinct for other optional column fields and rejects wrong types", () => {
      const res = validateGradebookSchema({
        schema_version: 1,
        columns: [
          { slug: "a", name: "A", description: null, render_expression: null },
          { slug: "b", name: "B" }
        ]
      });
      expect(res.schema!.columns[0]).toEqual({ slug: "a", name: "A", description: null, render_expression: null });
      expect(res.schema!.columns[1]).toEqual({ slug: "b", name: "B" });

      const bad = validateGradebookSchema({
        schema_version: 1,
        columns: [{ slug: "a", name: "A", released: "yes", description: 5, score_expression: 3 }]
      });
      expect(bad.valid).toBe(false);
      expect(bad.errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining("released must be true or false"),
          expect.stringContaining("description must be a string or null"),
          expect.stringContaining("score_expression must be a string or null")
        ])
      );
    });

    it("rejects a standing_rule without a listed standing column, and unknown or non-boolean features", () => {
      const res = validateGradebookSchema({
        schema_version: 1,
        features: { "gradebook-topics": "yes", "gradebook-what-if": true },
        columns: [{ slug: "q1", name: "Q1" }],
        topics: [{ name: "T", standing_rule: "best", attempts: [{ column: "q1", attempt_number: 1 }] }]
      });
      expect(res.valid).toBe(false);
      expect(res.errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining("needs a standing_column"),
          expect.stringContaining('features."gradebook-topics" must be true or false'),
          expect.stringContaining('features."gradebook-what-if" is not a schema-managed feature')
        ])
      );
    });
  });

  describe("planning", () => {
    function schemaFor(current: CurrentGradebookState): GradebookSchemaDocument {
      return {
        schema_version: 1,
        columns: current.columns.map((c) => ({ slug: c.slug, name: c.name, max_score: c.max_score }))
      };
    }

    it("#6: plans feature flag changes instead of reporting a no-op", () => {
      const current = makeCurrentState();
      current.features["gradebook-topics"] = false;
      const desired = { ...schemaFor(current), features: { "gradebook-topics": true } };
      const diff = computeGradebookSchemaDiff(current, desired);
      expect(diff.feature_changes).toEqual([{ feature: "gradebook-topics", from: false, to: true }]);
      expect(diff.total_operations).toBe(1);

      const same = computeGradebookSchemaDiff(current, {
        ...schemaFor(current),
        features: { "gradebook-topics": false }
      });
      expect(same.feature_changes).toEqual([]);
      expect(same.total_operations).toBe(0);
    });

    it("detects destructive operations with reasons, and nothing else", () => {
      const current = makeCurrentState();
      const desired = schemaFor(current);
      desired.columns = desired.columns.filter((c) => c.slug !== "final");
      const pruned = computeGradebookSchemaDiff(current, desired, { prune: true });
      expect(pruned.has_destructive_changes).toBe(true);
      expect(pruned.destructive_reasons).toEqual(["delete column(s): final"]);
      // Deleting the final grade column clears the pointer, and the plan says so.
      expect(pruned.gradebook_changes.final_grade_column).toEqual({ from: "final", to: null });

      const kept = computeGradebookSchemaDiff(current, desired, { prune: false });
      expect(kept.has_destructive_changes).toBe(false);
      expect(kept.destructive_reasons).toEqual([]);

      const groupsPruned = computeGradebookSchemaDiff(current, { ...schemaFor(current), groups: [] }, { prune: true });
      expect(groupsPruned.destructive_reasons).toEqual(["delete group(s): Homeworks"]);

      const released = schemaFor(current);
      released.columns.find((c) => c.slug === "final")!.released = true;
      expect(computeGradebookSchemaDiff(current, released).has_destructive_changes).toBe(false);

      const unreleased = schemaFor(current);
      unreleased.columns.find((c) => c.slug === "assignment-hw1")!.released = false;
      const unreleaseDiff = computeGradebookSchemaDiff(current, unreleased);
      expect(unreleaseDiff.has_destructive_changes).toBe(true);
      expect(unreleaseDiff.destructive_reasons).toEqual(["unrelease column(s) (hide from students): assignment-hw1"]);
    });

    it("compares group membership as a set (order is the reorder step's job)", () => {
      const current = makeCurrentState();
      current.groups = [{ id: 10, name: "G", column_slugs: ["final", "assignment-hw1"] }];
      const desired = { ...schemaFor(current), groups: [{ name: "G", columns: ["assignment-hw1", "final"] }] };
      expect(computeGradebookSchemaDiff(current, desired).groups_changes).toEqual([]);
    });

    it("skips score_expression edits on a rule-managed standing column", () => {
      const current = makeCurrentState();
      const desired = schemaFor(current);
      desired.columns.find((c) => c.slug === "topic-coupling")!.score_expression = "42";
      const diff = computeGradebookSchemaDiff(current, desired);
      expect(diff.columns_to_update).toEqual([]);
      expect(diff.warnings.some((w) => w.includes("standing_rule"))).toBe(true);
    });

    it("keeps an unlisted, unpruned topic's standing column rule-managed", () => {
      const current = makeCurrentState();
      const desired = { ...schemaFor(current), topics: [] };
      desired.columns.find((c) => c.slug === "topic-coupling")!.score_expression = "42";
      // Without --prune the topic stays (still `best`), so its standing expression is not writable.
      const kept = computeGradebookSchemaDiff(current, desired);
      expect(kept.columns_to_update).toEqual([]);
      expect(kept.warnings.some((w) => w.includes("standing_rule"))).toBe(true);
      // With --prune the topic is deleted, so the expression becomes the schema's to set.
      const pruned = computeGradebookSchemaDiff(current, desired, { prune: true });
      expect(pruned.columns_to_update.map((u) => [u.slug, u.patch.score_expression])).toEqual([
        ["topic-coupling", "42"]
      ]);
      const preflight = preflightGradebookSchemaPlan(current, desired, pruned, tools);
      expect(preflight.errors).toEqual([]);
      expect(preflight.dependencies["topic-coupling"]).toBeNull();
    });

    it("drops an attempt moved out of a retained topic from that topic's rule-managed edges", () => {
      const current = makeCurrentState();
      // "Coupling" is unlisted and kept; its only attempt moves to a new listed topic.
      const desired = {
        ...schemaFor(current),
        topics: [{ name: "Moved", attempts: [{ column: "quiz-1-coupling", attempt_number: 1 }] }]
      };
      // The moved attempt now reads the old standing column. That is only a cycle if the standing
      // column still depended on the attempt, which it no longer does once the attempt moves.
      desired.columns.find((c) => c.slug === "quiz-1-coupling")!.score_expression =
        'gradebook_columns("topic-coupling")';
      const diff = computeGradebookSchemaDiff(current, desired);
      expect(diff.topics_changes.map((t) => [t.action, t.name])).toEqual([["create", "Moved"]]);
      const preflight = preflightGradebookSchemaPlan(current, desired, diff, tools);
      expect(preflight.errors).toEqual([]);
      expect(preflight.dependencies["quiz-1-coupling"]).toEqual({
        gradebook_columns: ["topic-coupling"],
        assignments: []
      });
    });
  });

  describe("prefix reads vs rule-managed standings", () => {
    const docWithPrefix = (current: CurrentGradebookState, prefix: string | null): GradebookSchemaDocument => ({
      schema_version: 1,
      gradebook: {
        name: "CS 2100",
        description: "Main gradebook",
        expression_prefix: prefix,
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
    });

    it("does not warn when the prefix reads a column: the recalculation loads it for every column", () => {
      // Review of ace3cbf4: prefix values are dependencies only of the columns that read them, and
      // prefixReadDependencies loads what the prefix reads for rule-managed standings as well.
      const current = makeCurrentState();
      const desired = docWithPrefix(current, 'x = gradebook_columns("assignment-hw1")');
      const diff = computeGradebookSchemaDiff(current, desired, { prune: false });
      const preflight = preflightGradebookSchemaPlan(current, desired, diff, tools);
      expect(preflight.errors).toEqual([]);
      expect(preflight.warnings.filter((w) => w.includes("expression_prefix"))).toEqual([]);
    });

    it("does not warn for a prefix that reads no columns", () => {
      const current = makeCurrentState();
      const desired = docWithPrefix(current, "scale = 2");
      const diff = computeGradebookSchemaDiff(current, desired, { prune: false });
      const preflight = preflightGradebookSchemaPlan(current, desired, diff, tools);
      expect(preflight.warnings.filter((w) => w.includes("expression_prefix reads"))).toEqual([]);
    });

    it("refuses a new prefix that names no column, naming the standing columns it breaks", () => {
      const current = makeCurrentState();
      const desired = docWithPrefix(current, 'x = gradebook_columns("absent").score');
      const diff = computeGradebookSchemaDiff(current, desired, { prune: false });
      const preflight = preflightGradebookSchemaPlan(current, desired, diff, tools);
      expect(preflight.errors).toContainEqual(
        expect.stringMatching(/expression_prefix does not resolve: .*absent.*"topic-coupling" would fail to calculate/)
      );
    });
  });

  describe("desired-state preflight", () => {
    function calcState(): CurrentGradebookState {
      const current = makeCurrentState();
      current.topics = [];
      current.columns = current.columns.map((c) => ({ ...c, topic_id: null, attempt_number: null }));
      current.assignments = [{ id: 501, slug: "hw1" }];
      // final -> assignment-hw1 ; topic-coupling -> quiz-1-coupling
      current.columns.find((c) => c.slug === "final")!.dependencies = { gradebook_columns: [1] };
      current.columns.find((c) => c.slug === "topic-coupling")!.dependencies = { gradebook_columns: [2] };
      current.columns.find((c) => c.slug === "assignment-hw1")!.dependencies = { assignments: [501] };
      return current;
    }
    const keepAll = (current: CurrentGradebookState): GradebookSchemaDocument => ({
      schema_version: 1,
      columns: current.columns.map((c) => ({ slug: c.slug, name: c.name }))
    });
    const run = (current: CurrentGradebookState, desired: GradebookSchemaDocument, prune = false) => {
      const diff = computeGradebookSchemaDiff(current, desired, { prune });
      return { diff, preflight: preflightGradebookSchemaPlan(current, desired, diff, tools) };
    };

    it("refuses pruning the standing column of a rule-managed topic the schema keeps", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.filter((c) => c.slug !== "topic-coupling").map((c) => ({ slug: c.slug, name: c.name }))
      };
      const { preflight } = run(current, desired, true);
      expect(preflight.errors).toContainEqual(
        expect.stringContaining(
          '"topic-coupling" is the "best" standing column of topic "Coupling" and cannot be deleted'
        )
      );
    });

    it("refuses a rule-managed standing on an assignment-backed column", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) => ({ slug: c.slug, name: c.name })),
        topics: [
          {
            name: "Coupling",
            standing_column: "assignment-hw1",
            standing_rule: "best",
            attempts: [{ column: "quiz-1-coupling", attempt_number: 1 }]
          }
        ]
      };
      const { preflight } = run(current, desired, true);
      expect(preflight.errors).toContainEqual(
        expect.stringContaining('cannot use assignment-backed column "assignment-hw1" as a "best" standing column')
      );
    });

    it("refuses moving an attempt out of a kept topic whose rule-managed standing is assignment-backed", () => {
      const current = makeCurrentState();
      current.topics[0]!.standing_column_slug = "assignment-hw1";
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) => ({ slug: c.slug, name: c.name })),
        topics: [
          {
            name: "Other",
            standing_column: null,
            standing_rule: null,
            attempts: [{ column: "quiz-1-coupling", attempt_number: 1 }]
          }
        ]
      };
      const { preflight } = run(current, desired, false);
      expect(preflight.errors).toContainEqual(
        expect.stringContaining(
          'Moving an attempt out of topic "Coupling" would regenerate its "best" standing column "assignment-hw1"'
        )
      );
    });

    it("refuses pruning an attempt of a kept topic whose rule-managed standing is assignment-backed", () => {
      const current = makeCurrentState();
      current.topics[0]!.standing_column_slug = "assignment-hw1";
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns
          .filter((c) => c.slug !== "quiz-1-coupling")
          .map((c) => ({ slug: c.slug, name: c.name }))
      };
      const { preflight } = run(current, desired, true);
      expect(preflight.errors).toContainEqual(
        expect.stringContaining(
          'Deleting attempt "quiz-1-coupling" of topic "Coupling" would regenerate its current "best" standing column "assignment-hw1"'
        )
      );
    });

    it("refuses pruning an attempt even when the schema clears the assignment-backed standing rule", () => {
      const current = makeCurrentState();
      current.topics[0]!.standing_column_slug = "assignment-hw1";
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns
          .filter((c) => c.slug !== "quiz-1-coupling")
          .map((c) => ({ slug: c.slug, name: c.name })),
        topics: [{ name: "Coupling", standing_column: null, standing_rule: null, attempts: [] }]
      };
      const { preflight } = run(current, desired, true);
      expect(preflight.errors).toContainEqual(
        expect.stringContaining('Deleting attempt "quiz-1-coupling" of topic "Coupling"')
      );
    });

    it("allows pruning an attempt when the topic itself is pruned", () => {
      const current = makeCurrentState();
      current.topics[0]!.standing_column_slug = "assignment-hw1";
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns
          .filter((c) => c.slug !== "quiz-1-coupling")
          .map((c) => ({ slug: c.slug, name: c.name })),
        topics: []
      };
      const { preflight } = run(current, desired, true);
      expect(preflight.errors).not.toContainEqual(expect.stringContaining("Deleting attempt"));
    });

    it("validates the render_expression of a new rule-managed standing column", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: [
          ...current.columns.map((c) => ({ slug: c.slug, name: c.name })),
          { slug: "topic-new", name: "New (best)", render_expression: "letter(score," }
        ],
        topics: [
          {
            name: "Coupling",
            standing_column: "topic-coupling",
            standing_rule: "best",
            attempts: [{ column: "quiz-1-coupling", attempt_number: 1 }]
          },
          { name: "New", standing_column: "topic-new", standing_rule: "best", attempts: [] }
        ]
      };
      const { preflight } = run(current, desired, false);
      expect(preflight.errors).toContainEqual(expect.stringMatching(/Column "topic-new" render_expression:/));
    });

    it("refuses an attempt that is still the standing column of a topic kept without --prune", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) => ({ slug: c.slug, name: c.name })),
        topics: [
          {
            name: "Other",
            standing_column: null,
            standing_rule: null,
            attempts: [{ column: "topic-coupling", attempt_number: 1 }]
          }
        ]
      };
      const kept = run(current, desired, false).preflight;
      expect(kept.errors).toContainEqual(
        expect.stringContaining(
          '"topic-coupling" would be both the standing column of topic "Coupling" and an attempt of topic "Other"'
        )
      );
      const pruned = run(current, desired, true).preflight;
      expect(pruned.errors.filter((e) => e.includes("would be both"))).toEqual([]);
    });

    it("#8: refuses to prune a column a retained expression still needs", () => {
      const current = calcState();
      const desired = keepAll(current);
      desired.columns = desired.columns.filter((c) => c.slug !== "quiz-1-coupling");
      const { preflight } = run(current, desired, true);
      expect(preflight.errors).toEqual([
        expect.stringContaining('Column "topic-coupling" score_expression still uses "quiz-1-coupling"')
      ]);
    });

    it("#8: allows pruning when no retained expression needs the column", () => {
      const current = calcState();
      const desired = keepAll(current);
      desired.columns = desired.columns.filter((c) => c.slug !== "quiz-1-coupling" && c.slug !== "topic-coupling");
      const { preflight } = run(current, desired, true);
      expect(preflight.errors).toEqual([]);
    });

    it("#8: allows pruning when the retained expression is rewritten in the same apply", () => {
      const current = calcState();
      const desired = keepAll(current);
      desired.columns = desired.columns.filter((c) => c.slug !== "quiz-1-coupling");
      desired.columns.find((c) => c.slug === "topic-coupling")!.score_expression = "4";
      const { preflight } = run(current, desired, true);
      expect(preflight.errors).toEqual([]);
      expect(preflight.dependencies["topic-coupling"]).toBeNull();
    });

    it("#8: refreshes stored dependencies when a glob still resolves after a prune", () => {
      const current = calcState();
      current.columns.push({
        ...current.columns.find((c) => c.slug === "quiz-1-coupling")!,
        id: 5,
        slug: "quiz-2-coupling",
        sort_order: 4
      });
      const topic = current.columns.find((c) => c.slug === "topic-coupling")!;
      topic.score_expression = 'max(gradebook_columns("quiz-*"))';
      topic.dependencies = { gradebook_columns: [2, 5] };
      const desired = keepAll(current);
      desired.columns = desired.columns.filter((c) => c.slug !== "quiz-1-coupling");
      const { diff, preflight } = run(current, desired, true);
      expect(preflight.errors).toEqual([]);
      expect(preflight.dependency_refresh).toEqual(["topic-coupling"]);
      const rpc = buildGradebookSchemaRpcPlan(current, desired, diff, preflight, 1);
      expect(rpc.columns_update).toContainEqual({
        id: 3,
        slug: "topic-coupling",
        set: {},
        dependencies: { gradebook_columns: ["quiz-2-coupling"], assignments: [] }
      });
    });

    it("refreshes stored dependencies when a new column joins a retained glob", () => {
      const current = calcState();
      const topic = current.columns.find((c) => c.slug === "topic-coupling")!;
      topic.score_expression = 'max(gradebook_columns("quiz-*"))';
      const desired = keepAll(current);
      desired.columns.push({ slug: "quiz-2-coupling", name: "Quiz 2", max_score: 10 });
      const { diff, preflight } = run(current, desired);
      expect(preflight.errors).toEqual([]);
      expect(preflight.dependency_refresh).toEqual(["topic-coupling"]);
      const rpc = buildGradebookSchemaRpcPlan(current, desired, diff, preflight, 1);
      expect(rpc.columns_update).toContainEqual({
        id: 3,
        slug: "topic-coupling",
        set: {},
        dependencies: { gradebook_columns: ["quiz-1-coupling", "quiz-2-coupling"], assignments: [] }
      });
    });

    it("plans no dependency refresh when the stored set already matches", () => {
      const current = calcState();
      const { preflight } = run(current, keepAll(current));
      expect(preflight.dependency_refresh).toEqual([]);
    });

    it("#14: rejects a new column that references itself", () => {
      const current = calcState();
      const desired = keepAll(current);
      desired.columns.push({ slug: "total", name: "Total", score_expression: 'gradebook_columns("total") + 1' });
      const { preflight } = run(current, desired);
      expect(preflight.errors).toEqual(["Dependency cycle: total -> total"]);
    });

    it("#14: rejects new columns that reference each other", () => {
      const current = calcState();
      const desired = keepAll(current);
      desired.columns.push(
        { slug: "a-new", name: "A", score_expression: 'gradebook_columns("b-new")' },
        { slug: "b-new", name: "B", score_expression: 'gradebook_columns("a-new")' }
      );
      const { preflight } = run(current, desired);
      expect(preflight.errors).toEqual(["Dependency cycle: a-new -> b-new -> a-new"]);
    });

    it("#14: accepts a rewrite where A->B replaces B->A", () => {
      const current = calcState();
      // Currently final depends on assignment-hw1... use topic-coupling (B) -> final (A) as the old edge.
      const b = current.columns.find((c) => c.slug === "topic-coupling")!;
      b.score_expression = 'gradebook_columns("final")';
      b.dependencies = { gradebook_columns: [4] };
      const desired = keepAll(current);
      // New: final (A) -> topic-coupling (B); B no longer depends on A.
      desired.columns.find((c) => c.slug === "final")!.score_expression = 'gradebook_columns("topic-coupling")';
      desired.columns.find((c) => c.slug === "topic-coupling")!.score_expression =
        'gradebook_columns("quiz-1-coupling")';
      const { preflight } = run(current, desired);
      expect(preflight.errors).toEqual([]);
      expect(preflight.dependencies.final).toEqual({ gradebook_columns: ["topic-coupling"], assignments: [] });
    });

    it("#14: still rejects a rewrite that leaves a cycle through a retained column", () => {
      const current = calcState();
      const b = current.columns.find((c) => c.slug === "topic-coupling")!;
      b.score_expression = 'gradebook_columns("final")';
      b.dependencies = { gradebook_columns: [4] };
      const desired = keepAll(current);
      desired.columns.find((c) => c.slug === "final")!.score_expression = 'gradebook_columns("topic-coupling")';
      const { preflight } = run(current, desired);
      expect(preflight.errors).toEqual([
        expect.stringMatching(
          /^Dependency cycle: (final -> topic-coupling -> final|topic-coupling -> final -> topic-coupling)$/
        )
      ]);
    });

    it("#14: accepts a new column that depends on another new column, and creates it second", () => {
      const current = calcState();
      const desired = keepAll(current);
      desired.columns.push(
        { slug: "total", name: "Total", score_expression: 'gradebook_columns("bonus") + gradebook_columns("final")' },
        { slug: "bonus", name: "Bonus", max_score: 5 }
      );
      const { diff, preflight } = run(current, desired);
      expect(preflight.errors).toEqual([]);
      expect(preflight.create_order).toEqual(["bonus", "total"]);
      const rpc = buildGradebookSchemaRpcPlan(current, desired, diff, preflight, 9);
      expect(rpc.columns_create.map((c) => c.slug)).toEqual(["bonus", "total"]);
      expect(rpc.columns_create[1]!.dependencies).toEqual({ gradebook_columns: ["bonus", "final"], assignments: [] });
      expect(rpc.columns_create[0]!.max_score).toBe(5);
    });

    it("#10: validates expression_prefix even when no column expression changes", () => {
      const current = calcState();
      const desired = { ...keepAll(current), gradebook: { expression_prefix: "scale = (" } };
      const { diff, preflight } = run(current, desired);
      expect(diff.columns_to_update).toEqual([]);
      expect(preflight.errors).toEqual(
        expect.arrayContaining([expect.stringContaining("Invalid expression_prefix syntax")])
      );
    });

    it("#10: accepts a valid prefix change and re-checks retained expressions with it", () => {
      const current = calcState();
      const desired = { ...keepAll(current), gradebook: { expression_prefix: "scale = 2" } };
      const { preflight } = run(current, desired);
      expect(preflight.errors).toEqual([]);
    });

    it("reports a retained expression that was already broken as a warning, not a plan error", () => {
      const current = calcState();
      current.columns.find((c) => c.slug === "final")!.score_expression = 'gradebook_columns("gone")';
      const { preflight } = run(current, keepAll(current));
      expect(preflight.errors).toEqual([]);
      expect(preflight.warnings).toEqual([expect.stringContaining('Column "final" score_expression does not resolve')]);
    });
  });

  describe("RPC plan", () => {
    it("sends complete desired groups and topics with existing ids and effective visibility", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) => ({
          slug: c.slug,
          name: c.name,
          ...(c.slug === "topic-coupling" ? { instructor_only: false } : {})
        })),
        groups: [
          { name: "Calc", columns: ["final"] },
          { name: "homeworks", columns: ["assignment-hw1"] }
        ],
        topics: [
          {
            name: "Coupling",
            standing_column: "topic-coupling",
            standing_rule: "best",
            attempts: [{ column: "quiz-1-coupling", attempt_number: 1 }]
          }
        ]
      };
      const diff = computeGradebookSchemaDiff(current, desired);
      const preflight = preflightGradebookSchemaPlan(current, desired, diff, tools);
      const rpc = buildGradebookSchemaRpcPlan(current, desired, diff, preflight, 77);
      expect(rpc.gradebook_id).toBe(77);
      expect(rpc.groups).toEqual({
        desired: [
          { name: "Calc", columns: ["final"] },
          { id: 10, name: "homeworks", columns: ["assignment-hw1"] }
        ],
        delete: []
      });
      expect(rpc.topics!.desired[0]).toEqual({
        id: 20,
        name: "Coupling",
        standing_column: "topic-coupling",
        standing_rule: "best",
        attempts: [{ column: "quiz-1-coupling", attempt_number: 1 }]
      });
      // #18: clearing instructor_only on an unreleased column targets released=false explicitly.
      expect(rpc.columns_update).toEqual([
        { id: 3, slug: "topic-coupling", set: {}, visibility: { released: false, instructor_only: false } }
      ]);
    });

    it("leaves groups and topics alone when the schema omits them", () => {
      const current = makeCurrentState();
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) => ({ slug: c.slug, name: c.name }))
      };
      const diff = computeGradebookSchemaDiff(current, desired);
      const rpc = buildGradebookSchemaRpcPlan(
        current,
        desired,
        diff,
        preflightGradebookSchemaPlan(current, desired, diff, tools),
        1
      );
      expect(rpc.groups).toBeNull();
      expect(rpc.topics).toBeNull();
      expect(rpc.column_order).toBeNull();
      expect(rpc.gradebook).toBeNull();
    });
  });

  describe("groups and order", () => {
    const docFor = (current: CurrentGradebookState, order: string[], groups: GradebookSchemaDocument["groups"]) =>
      ({
        schema_version: 1,
        columns: order.map((slug) => ({ slug, name: current.columns.find((c) => c.slug === slug)!.name })),
        groups
      }) as GradebookSchemaDocument;

    it("plans the order the group compaction will produce, so a split group matches on re-apply", () => {
      const current = makeCurrentState();
      // Group {assignment-hw1, topic-coupling}, stored compacted: hw1, topic, quiz, final.
      current.groups = [{ id: 10, name: "Homeworks", column_slugs: ["assignment-hw1", "topic-coupling"] }];
      const bySlug = (slug: string) => current.columns.find((c) => c.slug === slug)!;
      ["assignment-hw1", "topic-coupling", "quiz-1-coupling", "final"].forEach(
        (slug, i) => (bySlug(slug).sort_order = i)
      );
      const desired = docFor(
        current,
        ["assignment-hw1", "quiz-1-coupling", "topic-coupling", "final"],
        [{ name: "Homeworks", columns: ["assignment-hw1", "topic-coupling"] }]
      );
      const diff = computeGradebookSchemaDiff(current, desired, { prune: false });
      expect(diff.desired_column_order).toEqual(["assignment-hw1", "topic-coupling", "quiz-1-coupling", "final"]);
      expect(diff.reorder_needed).toBe(false);
    });

    it("plans and confirms deleting an unlisted group whose last member moves to a listed group", () => {
      const current = makeCurrentState();
      const desired = docFor(
        current,
        current.columns.map((c) => c.slug),
        [{ name: "Other", columns: ["assignment-hw1"] }]
      );
      const diff = computeGradebookSchemaDiff(current, desired, { prune: false });
      expect(diff.groups_changes).toContainEqual(
        expect.objectContaining({ action: "delete", id: 10, name: "Homeworks" })
      );
      expect(diff.has_destructive_changes).toBe(true);
      expect(diff.destructive_reasons.join("\n")).toMatch(/delete group\(s\): Homeworks/);
    });

    it("keeps an unlisted group that still has a member, without confirmation", () => {
      const current = makeCurrentState();
      current.groups = [{ id: 10, name: "Homeworks", column_slugs: ["assignment-hw1", "final"] }];
      const desired = docFor(
        current,
        current.columns.map((c) => c.slug),
        [{ name: "Other", columns: ["assignment-hw1"] }]
      );
      const diff = computeGradebookSchemaDiff(current, desired, { prune: false });
      expect(diff.groups_changes.filter((g) => g.action === "delete")).toEqual([]);
      expect(diff.has_destructive_changes).toBe(false);
    });
  });

  describe("released + instructor_only exclusivity", () => {
    it("plans setting released: true on an existing instructor_only column as a destructive real release", () => {
      const current = makeCurrentState();
      // topic-coupling is currently { released: false, instructor_only: true } (calculated).
      const desired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) =>
          c.slug === "topic-coupling" ? { slug: c.slug, name: c.name, released: true } : { slug: c.slug, name: c.name }
        )
      };

      const validated = validateGradebookSchema(desired);
      expect(validated.valid).toBe(true);

      const diff = computeGradebookSchemaDiff(current, validated.schema!);
      expect(diff.columns_to_update).toHaveLength(1);
      expect(diff.columns_to_update[0]).toMatchObject({
        id: 3,
        slug: "topic-coupling",
        patch: { released: true, instructor_only: false }
      });
      expect(diff.columns_to_update[0]!.changed_fields).toEqual(["released", "instructor_only"]);
      expect(diff.has_destructive_changes).toBe(true);
      expect(diff.destructive_reasons.join("\n")).toMatch(
        /expose instructor-only column\(s\) to students: topic-coupling/
      );

      const preflight = preflightGradebookSchemaPlan(current, validated.schema!, diff, tools);
      expect(preflight.errors).toEqual([]);

      const rpc = buildGradebookSchemaRpcPlan(current, validated.schema!, diff, preflight, 77);
      expect(rpc.columns_update).toEqual([
        { id: 3, slug: "topic-coupling", set: {}, visibility: { released: true, instructor_only: false } }
      ]);
    });

    it("rejects a new schema column with both released: true and instructor_only: true", () => {
      const current = makeCurrentState();
      const raw: GradebookSchemaDocument = {
        schema_version: 1,
        columns: [
          ...current.columns.map((c) => ({ slug: c.slug, name: c.name })),
          { slug: "bad-col", name: "Bad Col", max_score: 10, released: true, instructor_only: true }
        ]
      };

      const validated = validateGradebookSchema(raw);
      expect(validated.valid).toBe(false);
      expect(validated.errors.join("\n")).toMatch(/bad-col.*cannot be both released and instructor_only/);

      // Even if a caller bypasses validateGradebookSchema, preflight and RPC plan building reject it.
      const diff = computeGradebookSchemaDiff(current, raw);
      const preflight = preflightGradebookSchemaPlan(current, raw, diff, tools);
      expect(preflight.errors.join("\n")).toMatch(/bad-col.*cannot be both released and instructor_only/);
      expect(() => buildGradebookSchemaRpcPlan(current, raw, diff, preflight, 77)).toThrow(
        /cannot be both released and instructor_only/
      );
    });

    it("rejects marking an already-released column instructor_only without unreleasing it, and allows explicit unrelease", () => {
      const current = makeCurrentState();
      // assignment-hw1 is currently { released: true, instructor_only: false }.
      const invalidDesired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) =>
          c.slug === "assignment-hw1"
            ? { slug: c.slug, name: c.name, instructor_only: true }
            : { slug: c.slug, name: c.name }
        )
      };

      const invalidDiff = computeGradebookSchemaDiff(current, invalidDesired);
      const invalidPreflight = preflightGradebookSchemaPlan(current, invalidDesired, invalidDiff, tools);
      expect(invalidPreflight.errors.join("\n")).toMatch(/assignment-hw1.*released.*instructor_only/);
      expect(() => buildGradebookSchemaRpcPlan(current, invalidDesired, invalidDiff, invalidPreflight, 77)).toThrow(
        /cannot be both released and instructor_only/
      );

      // Explicitly unreleasing alongside instructor_only: true is valid and flagged destructive.
      const validDesired: GradebookSchemaDocument = {
        schema_version: 1,
        columns: current.columns.map((c) =>
          c.slug === "assignment-hw1"
            ? { slug: c.slug, name: c.name, released: false, instructor_only: true }
            : { slug: c.slug, name: c.name }
        )
      };
      const validDiff = computeGradebookSchemaDiff(current, validDesired);
      const validPreflight = preflightGradebookSchemaPlan(current, validDesired, validDiff, tools);
      expect(validPreflight.errors).toEqual([]);
      expect(validDiff.has_destructive_changes).toBe(true);
      expect(validDiff.destructive_reasons.join("\n")).toMatch(/unrelease column\(s\).*assignment-hw1/);
      const rpc = buildGradebookSchemaRpcPlan(current, validDesired, validDiff, validPreflight, 77);
      expect(rpc.columns_update).toEqual([
        { id: 1, slug: "assignment-hw1", set: {}, visibility: { released: false, instructor_only: true } }
      ]);
    });

    it("validates, diffs, and plans closes_at on columns", () => {
      const invalid = validateGradebookSchema({
        schema_version: 1,
        columns: [{ slug: "c-1", name: "C1", max_score: 100, closes_at: "not-a-date" }]
      });
      expect(invalid.valid).toBe(false);
      expect(invalid.errors.join(" ")).toMatch(/closes_at/);

      const current = makeCurrentState();
      const timedState = {
        ...current,
        columns: current.columns.map((c, idx) => (idx === 0 ? { ...c, closes_at: "2027-02-18T23:59:59.000Z" } : c))
      };
      // Same instant with different timezone offset produces no diff
      const sameInstantDoc: GradebookSchemaDocument = {
        schema_version: 1,
        columns: timedState.columns.map((c, idx) => ({
          slug: c.slug,
          name: c.name,
          closes_at: idx === 0 ? "2027-02-18T18:59:59-05:00" : (c.closes_at ?? null)
        }))
      };
      expect(computeGradebookSchemaDiff(timedState, sameInstantDoc).columns_to_update).toHaveLength(0);

      // Updating closes_at and adding a new timed column flows through preflight and RPC plan
      const updatedDoc: GradebookSchemaDocument = {
        schema_version: 1,
        columns: [
          ...timedState.columns.map((c, idx) => ({
            slug: c.slug,
            name: c.name,
            closes_at: idx === 0 ? "2027-03-01T00:00:00Z" : (c.closes_at ?? null)
          })),
          { slug: "new-timed", name: "New Timed", max_score: 10, closes_at: "2027-04-01T00:00:00Z" }
        ]
      };
      const diff = computeGradebookSchemaDiff(timedState, updatedDoc);
      expect(diff.columns_to_update).toHaveLength(1);
      expect(diff.columns_to_update[0].changed_fields).toContain("closes_at");
      const preflight = preflightGradebookSchemaPlan(timedState, updatedDoc, diff, tools);
      expect(preflight.errors).toEqual([]);
      const rpc = buildGradebookSchemaRpcPlan(timedState, updatedDoc, diff, preflight, 77);
      expect(rpc.columns_update[0].set.closes_at).toBe("2027-03-01T00:00:00Z");
      expect(rpc.columns_create.find((c) => c.slug === "new-timed")?.closes_at).toBe("2027-04-01T00:00:00Z");
    });

    it("Codex #10: rejects removing grading_policy when a retained column calls grading_policy()", () => {
      const base = makeCurrentState();
      const withPolicy = {
        ...base,
        gradebook: {
          ...base.gradebook,
          grading_policy: {
            version: 1,
            bonus_projection_mode: "assume_available",
            modifiers: [],
            tiers: [
              {
                grade: "A",
                requirements: [
                  {
                    kind: "count_at_least",
                    targets: ["assignment-hw1"],
                    threshold: { op: ">=", value: 90 },
                    min_count: 1
                  }
                ]
              }
            ]
          }
        },
        columns: [
          ...base.columns,
          {
            id: 99,
            slug: "policy-grade",
            name: "Policy Grade",
            description: null,
            max_score: 11,
            score_expression: 'grading_policy("earned")',
            render_expression: "grading_policy_label(score)",
            released: false,
            instructor_only: false,
            show_max_score: false,
            show_calculated_ranges: false,
            sort_order: 99,
            group_id: null,
            topic_id: null,
            attempt_number: null,
            assignment_backed: false,
            dependencies: { gradebook_columns: [1] }
          }
        ]
      };
      const removingPolicy: GradebookSchemaDocument = {
        schema_version: 1,
        gradebook: {
          name: withPolicy.gradebook.name,
          grading_policy: null
        },
        columns: withPolicy.columns.map((c) => ({ slug: c.slug, name: c.name }))
      };
      const diff = computeGradebookSchemaDiff(withPolicy, removingPolicy);
      const preflight = preflightGradebookSchemaPlan(withPolicy, removingPolicy, diff, tools);
      expect(preflight.errors.join("\n")).toMatch(/policy-grade.*grading_policy/i);
    });

    it("#35: parseStrictIsoTimestamp and closes_at validation reject impossible calendar dates while preserving valid offsets and null", () => {
      // Valid timestamps with Z and explicit offsets (including leap day 2028-02-29)
      for (const validTs of [
        "2027-03-19T12:00:00Z",
        "2027-03-19T12:00:00.123Z",
        "2027-03-19T12:00:00+05:00",
        "2027-03-19T12:00:00-04:00",
        "2027-03-19T12:00:00.123456+00:00",
        "2028-02-29T23:59:59Z"
      ]) {
        expect(parseStrictIsoTimestamp(validTs)).not.toBeNull();
        const res = validateGradebookSchema({
          schema_version: 1,
          columns: [{ slug: "c-1", name: "C1", max_score: 100, closes_at: validTs }]
        });
        expect(res.valid).toBe(true);
        expect(res.schema?.columns[0]?.closes_at).toBe(validTs);
      }

      // Explicit null clears closes_at
      const cleared = validateGradebookSchema({
        schema_version: 1,
        columns: [{ slug: "c-1", name: "C1", max_score: 100, closes_at: null }]
      });
      expect(cleared.valid).toBe(true);
      expect(cleared.schema?.columns[0]?.closes_at).toBeNull();

      // Impossible calendar dates (would roll over in JS Date.parse), invalid times/offsets, missing timezone
      for (const badTs of [
        "2027-02-30T12:00:00Z",
        "2027-02-29T12:00:00Z",
        "2027-04-31T00:00:00+00:00",
        "2027-13-01T00:00:00Z",
        "2027-03-19T25:00:00Z",
        "2027-03-19T12:00:00+25:00",
        "2027-03-19T12:00:00",
        "2027-03-19",
        "not-a-date",
        ""
      ]) {
        expect(parseStrictIsoTimestamp(badTs)).toBeNull();
        const res = validateGradebookSchema({
          schema_version: 1,
          columns: [{ slug: "c-1", name: "C1", max_score: 100, closes_at: badTs }]
        });
        expect(res.valid).toBe(false);
        expect(res.errors.join(" ")).toMatch(/closes_at/);
      }
    });
  });
});

// Review on #809, item 2: `gradebook columns release` decides by the private cells for normal columns.
describe("planColumnRelease", () => {
  const col = (
    id: number,
    extra: { released?: boolean; instructor_only?: boolean; score_expression?: string } = {}
  ) => ({
    id,
    released: extra.released ?? false,
    instructor_only: extra.instructor_only ?? false,
    score_expression: extra.score_expression ?? null
  });
  const ids = (cols: { id: number }[]) => cols.map((c) => c.id);

  it("unreleases a partly released normal column whose flag is already false", () => {
    // Section A was released per student; the column flag stayed false.
    const plan = planColumnRelease([col(1)], false, new Set([1]));
    expect(ids(plan.toChange)).toEqual([1]);
  });

  it("releases a partly unreleased normal column whose flag is already true", () => {
    const plan = planColumnRelease([col(1, { released: true })], true, new Set([1]));
    expect(ids(plan.toChange)).toEqual([1]);
  });

  it("leaves a normal column whose cells all match", () => {
    const plan = planColumnRelease([col(1, { released: true })], true, new Set());
    expect(ids(plan.unchanged)).toEqual([1]);
  });

  it("goes by the column flag for calculated columns and always releases staff-only ones", () => {
    const plan = planColumnRelease(
      [
        col(2, { score_expression: "1" }),
        col(3, { score_expression: "1", released: true }),
        col(4, { instructor_only: true })
      ],
      true,
      new Set([2, 3, 4])
    );
    expect(ids(plan.toChange)).toEqual([2, 4]);
    expect(ids(plan.unchanged)).toEqual([3]);
  });
});

// Review of #809: `columns update --instructor-only` on a column released per student (column flag
// still false) left those students' public cells holding the score.
describe("staffOnlySwitchProblem", () => {
  it("refuses a column released to some students while the column flag is false", () => {
    expect(staffOnlySwitchProblem({ slug: "quiz", released: false, score_expression: null }, 3)).toBe(
      'Column "quiz" is released to 3 students and cannot be marked instructor-only. Unrelease it first ("gradebook columns unrelease").'
    );
    expect(staffOnlySwitchProblem({ slug: "quiz", released: false, score_expression: null }, 1)).toContain(
      "released to 1 student and"
    );
  });

  it("refuses a column released as a whole, as before", () => {
    expect(staffOnlySwitchProblem({ slug: "quiz", released: true, score_expression: null }, 0)).toContain(
      "is currently released"
    );
  });

  it("ignores a calculated column's cell flags, which only record whether a score exists", () => {
    // CodeRabbit on #809: `gradebook columns unrelease` can't clear them, so refusing would block for good.
    expect(
      staffOnlySwitchProblem({ slug: "total", released: false, score_expression: 'assignments("hw")' }, 12)
    ).toBeNull();
    expect(
      staffOnlySwitchProblem({ slug: "total", released: true, score_expression: 'assignments("hw")' }, 12)
    ).toContain("is currently released");
  });

  it("allows a column released to nobody", () => {
    expect(staffOnlySwitchProblem({ slug: "quiz", released: false, score_expression: null }, 0)).toBeNull();
  });
});
