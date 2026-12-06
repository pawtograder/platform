/**
 * @jest-environment node
 */

import {
  compileRenderExpression,
  evaluateScoreExpressionForStudent,
  extractAndValidateDependencies,
  normalizeExpression,
  validateRenderExpression,
  type AssignmentDependencyCandidate,
  type ColumnDependencyCandidate,
  type StudentCellForEval
} from "../../supabase/functions/cli/utils/gradebookExpressions";

describe("gradebookExpressions", () => {
  const columns: ColumnDependencyCandidate[] = [
    { id: 1, slug: "hw-1", dependencies: null },
    { id: 2, slug: "hw-2", dependencies: null },
    { id: 3, slug: "quiz-1", dependencies: null },
    { id: 4, slug: "hw-avg", dependencies: { gradebook_columns: [1, 2] } },
    { id: 5, slug: "final", dependencies: { gradebook_columns: [3, 4] } }
  ];

  const assignments: AssignmentDependencyCandidate[] = [
    { id: 10, slug: "lab-1" },
    { id: 11, slug: "lab-2" }
  ];

  describe("normalizeExpression", () => {
    it("normalizes empty and whitespace-only expressions to null", () => {
      expect(normalizeExpression(null)).toBeNull();
      expect(normalizeExpression(undefined)).toBeNull();
      expect(normalizeExpression("")).toBeNull();
      expect(normalizeExpression("   \n\t ")).toBeNull();
      expect(normalizeExpression("mean(gradebook_columns('hw-*'))")).toBe("mean(gradebook_columns('hw-*'))");
    });
  });

  describe("extractAndValidateDependencies", () => {
    it("extracts glob column and assignment dependencies", () => {
      const res = extractAndValidateDependencies(
        'mean(gradebook_columns("hw-*")) * 0.7 + mean(assignments("lab-*")) * 0.3',
        -1,
        columns,
        assignments
      );
      expect(res.valid).toBe(true);
      expect(res.parseError).toBeNull();
      expect(res.dependencyErrors).toEqual([]);
      expect(res.dependencies).toEqual({
        gradebook_columns: [1, 2, 4],
        assignments: [10, 11]
      });
      expect(res.matchedColumnSlugs).toEqual(["hw-1", "hw-2", "hw-avg"]);
      expect(res.matchedAssignmentSlugs).toEqual(["lab-1", "lab-2"]);
    });

    it("returns null dependencies for manual/empty expressions", () => {
      const res = extractAndValidateDependencies("   ", -1, columns, assignments);
      expect(res.valid).toBe(true);
      expect(res.dependencies).toBeNull();
    });

    it("reports syntax parse errors", () => {
      const res = extractAndValidateDependencies("mean(gradebook_columns('hw-1'", -1, columns, assignments);
      expect(res.valid).toBe(false);
      expect(res.parseError).toBeTruthy();
    });

    it("rejects unmatched column and assignment globs", () => {
      const res = extractAndValidateDependencies(
        'gradebook_columns("nonexistent-*") + assignments("missing-lab")',
        -1,
        columns,
        assignments
      );
      expect(res.valid).toBe(false);
      expect(res.dependencyErrors).toHaveLength(2);
      expect(res.dependencyErrors[0]).toContain("nonexistent-*");
      expect(res.dependencyErrors[1]).toContain("missing-lab");
    });

    it("detects direct self-cycles", () => {
      const res = extractAndValidateDependencies('gradebook_columns("hw-avg") + 1', 4, columns, assignments);
      expect(res.valid).toBe(false);
      expect(res.dependencyErrors).toContain("Cycle detected in score expression");
    });

    it("detects transitive dependency cycles", () => {
      // hw-1 (id=1) -> final (id=5) -> hw-avg (id=4) -> hw-1 (id=1)
      const res = extractAndValidateDependencies('gradebook_columns("final")', 1, columns, assignments);
      expect(res.valid).toBe(false);
      expect(res.dependencyErrors).toContain("Cycle detected in score expression");
    });

    it("supports multi-line gradebook expression_prefix", () => {
      const res = extractAndValidateDependencies('W * gradebook_columns("hw-1")', -1, columns, assignments, "W = 0.5");
      expect(res.valid).toBe(true);
      expect(res.dependencies).toEqual({ gradebook_columns: [1] });
    });
  });

  describe("validateRenderExpression and compileRenderExpression", () => {
    it("validates render expression syntax", () => {
      expect(validateRenderExpression("letter(score, max_score)").valid).toBe(true);
      expect(validateRenderExpression("letter(score,").valid).toBe(false);
    });

    it("evaluates built-in letter, check, checkOrX, and customLabel functions", () => {
      const letterRenderer = compileRenderExpression("letter(score, max_score)");
      expect(letterRenderer({ score: 95, score_override: null, is_missing: false, max_score: 100 })).toBe("A");
      expect(letterRenderer({ score: 85, score_override: 91, is_missing: false, max_score: 100 })).toBe("A-");
      expect(letterRenderer({ score: null, score_override: null, is_missing: true, max_score: 100 })).toBe("Missing");
      expect(letterRenderer({ score: null, score_override: null, is_missing: false, max_score: 100 })).toBe("-");

      const checkRenderer = compileRenderExpression("check(score, max_score)");
      expect(checkRenderer({ score: 92, score_override: null, is_missing: false, max_score: 100 })).toBe("✔️+");
      expect(checkRenderer({ score: 50, score_override: null, is_missing: false, max_score: 100 })).toBe("❌");

      const checkOrXRenderer = compileRenderExpression("checkOrX(score, max_score)");
      expect(checkOrXRenderer({ score: 1, score_override: null, is_missing: false, max_score: 1 })).toBe("✔️");
      expect(checkOrXRenderer({ score: 0, score_override: null, is_missing: false, max_score: 1 })).toBe("❌");

      const customRenderer = compileRenderExpression('customLabel(score, [[90, "Pass+"], [70, "Pass"], [0, "Retry"]])');
      expect(customRenderer({ score: 75, score_override: null, is_missing: false, max_score: 100 })).toBe("Pass");
    });

    it("supports expression_prefix helpers and blocks disallowed security functions", () => {
      const prefixed = compileRenderExpression("round(scale * score, 1)", "scale = 2");
      expect(prefixed({ score: 12.34, score_override: null, is_missing: false, max_score: 100 })).toBe("24.7");

      const blocked = compileRenderExpression('evaluate("1+1")');
      expect(blocked({ score: 50, score_override: null, is_missing: false, max_score: 100 })).toBe(
        "Expression evaluation error"
      );
    });
  });

  describe("evaluateScoreExpressionForStudent", () => {
    const studentCells: StudentCellForEval[] = [
      {
        column_id: 1,
        column_slug: "hw-1",
        max_score: 100,
        score: 80,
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
        score: 60,
        score_override: 90,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: true
      },
      {
        column_id: 3,
        column_slug: "hw-3",
        max_score: 100,
        score: null,
        score_override: null,
        is_missing: true,
        is_excused: false,
        is_droppable: true,
        is_private: true
      },
      {
        column_id: 4,
        column_slug: "hw-4",
        max_score: 100,
        score: null,
        score_override: null,
        is_missing: true,
        is_excused: true,
        is_droppable: true,
        is_private: true
      }
    ];

    it("respects score_override, excludes excused cells, and tracks missing dependencies", () => {
      // hw-1 = 80, hw-2 = 90 (override), hw-3 = missing (0 in mean), hw-4 = excused (excluded)
      const res = evaluateScoreExpressionForStudent('mean(gradebook_columns("hw-*"))', studentCells);
      expect(res.error).toBeNull();
      expect(res.score).toBeCloseTo((80 + 90 + 0) / 3, 5);
      expect(res.missing_columns).toEqual(["hw-3"]);
    });

    it("supports drop_lowest and max across attempts", () => {
      // Drop lowest of [80, 90, 0] -> drops hw-3 (0), mean of [80, 90] = 85
      const dropped = evaluateScoreExpressionForStudent(
        'mean(drop_lowest(gradebook_columns("hw-*"), 1))',
        studentCells
      );
      expect(dropped.error).toBeNull();
      expect(dropped.score).toBeCloseTo(85, 5);

      const best = evaluateScoreExpressionForStudent('max(gradebook_columns("hw-*"))', studentCells);
      expect(best.error).toBeNull();
      expect(best.score).toBe(90);
    });
  });
});
