/**
 * @jest-environment node
 */

import {
  compileRenderExpression,
  evaluateScoreExpressionForStudent,
  expressionUsesGradingPolicy,
  previewLoadIds,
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

    it("#13: excludes unused prefix helpers (including grading_policy helpers) from dependencies and cycle checks", () => {
      const policy = {
        version: 1 as const,
        bonus_projection_mode: "assume_available" as const,
        modifiers: [],
        tiers: [
          {
            grade: "A",
            requirements: [
              {
                kind: "count_at_least" as const,
                targets: ["hw-1"],
                threshold: { op: ">=" as const, value: 90 },
                min_count: 1
              }
            ]
          }
        ]
      };
      const prefix = ["course_grade() = grading_policy()", "indirect_grade() = course_grade()"].join("\n");

      // Independent column `hw-1` (id=1) is referenced by the policy, but its expression `"10"`
      // never calls `course_grade()`, so it must NOT get a policy dependency or a self-cycle.
      const independent = extractAndValidateDependencies("10", 1, columns, assignments, prefix, {
        gradingPolicy: policy
      });
      expect(independent.valid).toBe(true);
      expect(independent.dependencies).toBeNull();
      expect(independent.dependencyErrors).toEqual([]);
      expect(expressionUsesGradingPolicy("10", prefix)).toBe(false);

      // Even without a grading policy configured, an unrelated column must not fail due to an unused helper.
      const independentNoPolicy = extractAndValidateDependencies("10", 1, columns, assignments, prefix, {
        gradingPolicy: null
      });
      expect(independentNoPolicy.valid).toBe(true);
      expect(independentNoPolicy.dependencies).toBeNull();

      // A column that actually calls `course_grade()` (or calls it transitively via `indirect_grade()`)
      // MUST retain the policy dependencies and report `expressionUsesGradingPolicy === true`.
      const directCall = extractAndValidateDependencies("course_grade()", 5, columns, assignments, prefix, {
        gradingPolicy: policy
      });
      expect(directCall.valid).toBe(true);
      expect(directCall.dependencies).toEqual({ gradebook_columns: [1] });
      expect(expressionUsesGradingPolicy("course_grade()", prefix)).toBe(true);

      const transitiveCall = extractAndValidateDependencies("indirect_grade()", 5, columns, assignments, prefix, {
        gradingPolicy: policy
      });
      expect(transitiveCall.valid).toBe(true);
      expect(transitiveCall.dependencies).toEqual({ gradebook_columns: [1] });
      expect(expressionUsesGradingPolicy("indirect_grade()", prefix)).toBe(true);

      // Local parameter and assignment shadowing must prevent following shadowed prefix helpers.
      const shadowedPrefix = `${prefix}\nsafe_fn(course_grade) = course_grade + 1`;
      const paramShadowed = extractAndValidateDependencies("safe_fn(10)", 1, columns, assignments, shadowedPrefix, {
        gradingPolicy: policy
      });
      expect(paramShadowed.valid).toBe(true);
      expect(paramShadowed.dependencies).toBeNull();
      expect(expressionUsesGradingPolicy("safe_fn(10)", shadowedPrefix)).toBe(false);

      const localShadowedExpr = "course_grade = 5\ncourse_grade + 1";
      const localShadowed = extractAndValidateDependencies(localShadowedExpr, 1, columns, assignments, prefix, {
        gradingPolicy: policy
      });
      expect(localShadowed.valid).toBe(true);
      expect(localShadowed.dependencies).toBeNull();
      expect(expressionUsesGradingPolicy(localShadowedExpr, prefix)).toBe(false);

      // Eager top-level prefix statements ARE evaluated for every expression and must be followed.
      const eagerPrefix = "base_grade = grading_policy()";
      expect(expressionUsesGradingPolicy("base_grade + 1", eagerPrefix)).toBe(true);
      const eagerRes = extractAndValidateDependencies("base_grade + 1", 5, columns, assignments, eagerPrefix, {
        gradingPolicy: policy
      });
      expect(eagerRes.valid).toBe(true);
      expect(eagerRes.dependencies).toEqual({ gradebook_columns: [1] });

      // Even when the expression never reads the eager binding, the prefix still evaluates
      // grading_policy() with this column, so the policy columns stay dependencies...
      const eagerUnread = extractAndValidateDependencies("10", 5, columns, assignments, eagerPrefix, {
        gradingPolicy: policy
      });
      expect(eagerUnread.valid).toBe(true);
      expect(eagerUnread.dependencies).toEqual({ gradebook_columns: [1] });
      // ...and a calculated column the policy names (hw-1, id 1) would read its own stale value: a cycle.
      const eagerUnreadOnPolicyColumn = extractAndValidateDependencies("10", 1, columns, assignments, eagerPrefix, {
        gradingPolicy: policy
      });
      expect(eagerUnreadOnPolicyColumn.valid).toBe(false);
      expect(eagerUnreadOnPolicyColumn.dependencyErrors.join(" ")).toMatch(/[Cc]ycle/);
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

  describe("previewLoadIds", () => {
    // Review of c8d0a93a: `validate-expression` loaded only the expression's dependencies, so a
    // prefix statement reading another column evaluated against nothing and the preview failed.
    const prefix = 'hw = gradebook_columns("hw-1").score';
    const expr = 'gradebook_columns("quiz-1").score';
    const cell = (column_id: number, column_slug: string, score: number): StudentCellForEval => ({
      column_id,
      column_slug,
      max_score: 100,
      score,
      score_override: null,
      is_missing: false,
      is_excused: false,
      is_droppable: true,
      is_private: true
    });
    const cellsById = new Map([
      [1, cell(1, "hw-1", 80)],
      [3, cell(3, "quiz-1", 7)]
    ]);

    it("loads what unused prefix statements read, so the preview evaluates", () => {
      const res = extractAndValidateDependencies(expr, -1, columns, assignments, prefix);
      expect(res.valid).toBe(true);
      expect(res.dependencies).toEqual({ gradebook_columns: [3] });
      expect(res.prefixOnlyDependencies).toEqual({ gradebook_columns: [1] });
      const ids = previewLoadIds(res);
      expect(ids).toEqual({ gradebook_columns: [3, 1], assignments: [] });
      const loaded = ids.gradebook_columns.map((id) => cellsById.get(id)!);
      expect(evaluateScoreExpressionForStudent(expr, loaded, prefix)).toMatchObject({ score: 7, error: null });
      // Loading only the dependencies, as before, fails on the prefix.
      expect(evaluateScoreExpressionForStudent(expr, [cellsById.get(3)!], prefix).error).not.toBeNull();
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
      // Production mean: hw-1 = 80, hw-2 = 90 (override), hw-3 = missing (0/100), hw-4 = excused (excluded).
      const res = evaluateScoreExpressionForStudent('mean(gradebook_columns("hw-*"))', studentCells);
      expect(res.error).toBeNull();
      expect(res.score).toBeCloseTo((100 * (80 + 90 + 0)) / 300, 5);
      // Excused cells (hw-4) are excluded from incomplete_values; only unexcused missing hw-3 is reported.
      expect(res.missing_columns).toEqual(["hw-3"]);
    });

    it("supports drop_lowest and max across attempts with production eligibility", () => {
      // Production drop_lowest ignores cells with no score (hw-3, hw-4), so of [80, 90] it drops 80.
      const dropped = evaluateScoreExpressionForStudent(
        'mean(drop_lowest(gradebook_columns("hw-*"), 1))',
        studentCells
      );
      expect(dropped.error).toBeNull();
      expect(dropped.score).toBeCloseTo(90, 5);

      const best = evaluateScoreExpressionForStudent('max(gradebook_columns("hw-*"))', studentCells);
      expect(best.error).toBeNull();
      expect(best.score).toBe(90);
    });

    const cell = (slug: string, score: number, max_score: number): StudentCellForEval => ({
      column_id: 0,
      column_slug: slug,
      max_score,
      score,
      score_override: null,
      is_missing: false,
      is_excused: false,
      is_droppable: true,
      is_private: true
    });
    const unequal = [cell("q-1", 8, 10), cell("q-2", 50, 100), cell("q-3", 90, 100)];

    it("weights mean by each cell's own max_score", () => {
      const res = evaluateScoreExpressionForStudent('mean(gradebook_columns("q-*"))', unequal.slice(0, 2));
      expect(res.error).toBeNull();
      expect(res.score).toBeCloseTo((100 * 58) / 110, 5); // ~52.73, not (8 + 50) / 2 = 29
    });

    it("drop_lowest drops by score ratio, not raw points", () => {
      // 50/100 (50%) is lower than 8/10 (80%): keep 8/10 and 90/100 -> 100 * 98 / 110.
      const res = evaluateScoreExpressionForStudent('mean(drop_lowest(gradebook_columns("q-*"), 1))', unequal);
      expect(res.error).toBeNull();
      expect(res.score).toBeCloseTo((100 * 98) / 110, 5);
    });

    it("evaluates assignments() from per-round review scores", () => {
      const row = (slug: string, id: number, score: number | null, extra = {}) => ({
        assignment_id: id,
        class_id: 7,
        student_private_profile_id: "s1",
        assignment_slug: slug,
        scores_by_round_private: { "grading-review": score, "self-review": 3 },
        scores_by_round_public: { "grading-review": score },
        individual_scores: null,
        per_student_grading_totals: null,
        ...extra
      });
      const options = {
        class_id: 7,
        student_id: "s1",
        assignments: [
          { id: 10, slug: "lab-1" },
          { id: 11, slug: "lab-2" }
        ],
        assignmentRows: [row("lab-1", 10, 40), row("lab-2", 11, 20, { per_student_grading_totals: { s1: 25 } })]
      };
      const single = evaluateScoreExpressionForStudent('assignments("lab-1")', [], null, options);
      expect(single).toEqual({ score: 40, missing_columns: [], error: null });

      const round = evaluateScoreExpressionForStudent('assignments("lab-1", "self-review")', [], null, options);
      expect(round.score).toBe(3);

      // Glob expands over the assignments; lab-2 prefers per_student_grading_totals.
      const total = evaluateScoreExpressionForStudent('sum(assignments("lab-*"))', [], null, options);
      expect(total.error).toBeNull();
      expect(total.score).toBe(65);

      // The review round after a glob survives the expansion (it used to fall back to grading-review).
      const globRound = evaluateScoreExpressionForStudent(
        'sum(assignments("lab-*", "self-review"))',
        [],
        null,
        options
      );
      expect(globRound.error).toBeNull();
      expect(globRound.score).toBe(6);
    });

    // #339: assignment_released(slug, round?) answers "can the student see this grade yet?", so an
    // instructor can hold an unreleased assignment at full credit in a running total.
    describe("assignment_released", () => {
      const row = (slug: string, id: number, publicScores: Record<string, number | null>) => ({
        assignment_id: id,
        class_id: 7,
        student_private_profile_id: "s1",
        assignment_slug: slug,
        scores_by_round_private: { "grading-review": 40, "self-review": 3 },
        scores_by_round_public: publicScores,
        individual_scores: null,
        per_student_grading_totals: null
      });
      const options = {
        class_id: 7,
        student_id: "s1",
        assignments: [
          { id: 10, slug: "lab-1" },
          { id: 11, slug: "lab-2" },
          { id: 12, slug: "lab-3" }
        ],
        assignmentRows: [
          // lab-1: grading review released.
          row("lab-1", 10, { "grading-review": 40 }),
          // lab-2: graded but nothing released.
          row("lab-2", 11, {}),
          // lab-3: only the self review released.
          row("lab-3", 12, { "self-review": 3 })
        ]
      };
      const evalExpr = (expr: string) => evaluateScoreExpressionForStudent(expr, [], null, options);

      it("is true once the grading review is released, false before", () => {
        expect(evalExpr('assignment_released("lab-1") ? 1 : 0').score).toBe(1);
        expect(evalExpr('assignment_released("lab-2") ? 1 : 0').score).toBe(0);
      });

      it("takes a review round, defaulting to grading-review", () => {
        expect(evalExpr('assignment_released("lab-3") ? 1 : 0').score).toBe(0);
        expect(evalExpr('assignment_released("lab-3", "self-review") ? 1 : 0').score).toBe(1);
      });

      it("is false for a student with no submission row", () => {
        const noRows = evaluateScoreExpressionForStudent('assignment_released("lab-1") ? 1 : 0', [], null, {
          ...options,
          assignmentRows: []
        });
        expect(noRows).toEqual({ score: 0, missing_columns: [], error: null });
      });

      it("reads the student's view even in the staff (private) calculation", () => {
        // The preview evaluates the private row, whose lab-2 score is 40; the student sees nothing
        // yet, so the case_when takes the full-credit branch, as the student calculation would.
        const res = evalExpr('case_when([assignment_released("lab-2"), assignments("lab-2"); true, 100])');
        expect(res).toEqual({ score: 100, missing_columns: [], error: null });
        const released = evalExpr('case_when([assignment_released("lab-1"), assignments("lab-1"); true, 100])');
        expect(released.score).toBe(40);
      });

      // assignment_released is false for a student with no submission (there is no review to
      // release), so `case_when([assignment_released("lab-1"), assignments("lab-1"); true, 100])`
      // keeps a non-submitter at 100 for good. The documented pattern adds a normal column the
      // instructor releases once the reviews are out (per section if needed); after that a student
      // with no released review gets 0.
      it("the documented pattern gives non-submitters 0 once the instructor releases the switch column", () => {
        const pattern =
          'case_when([assignment_released("lab-1"), assignments("lab-1"); is_released(gradebook_columns("lab-1-graded")), 0; true, 100])';
        const switchCell = (released: boolean): StudentCellForEval => ({
          column_id: 50,
          column_slug: "lab-1-graded",
          max_score: 1,
          score: null,
          score_override: null,
          is_missing: false,
          is_excused: false,
          is_droppable: false,
          is_private: true,
          released,
          instructor_only: false,
          score_expression: null
        });
        const forStudent = (released: boolean, rows: typeof options.assignmentRows) =>
          evaluateScoreExpressionForStudent(pattern, [switchCell(released)], null, { ...options, assignmentRows: rows })
            .score;
        const submitted = [row("lab-1", 10, { "grading-review": 40 })];
        const unreleased = [row("lab-1", 10, {})];
        // Released review: the score, whatever the switch says.
        expect(forStudent(false, submitted)).toBe(40);
        expect(forStudent(true, submitted)).toBe(40);
        // Before the switch: full credit, submitted or not.
        expect(forStudent(false, unreleased)).toBe(100);
        expect(forStudent(false, [])).toBe(100);
        // After the switch: a student with no submission gets 0, not 100.
        expect(forStudent(true, [])).toBe(0);
        // The naive form keeps the non-submitter at 100.
        expect(
          evaluateScoreExpressionForStudent(
            'case_when([assignment_released("lab-1"), assignments("lab-1"); true, 100])',
            [],
            null,
            {
              ...options,
              assignmentRows: []
            }
          ).score
        ).toBe(100);
      });

      it("records an assignment dependency and takes an exact slug, not a glob", () => {
        const deps = extractAndValidateDependencies('assignment_released("lab-1")', -1, columns, assignments);
        expect(deps.valid).toBe(true);
        expect(deps.dependencies).toEqual({ assignments: [10] });
        expect(deps.matchedAssignmentSlugs).toEqual(["lab-1"]);

        const glob = extractAndValidateDependencies('assignment_released("lab-*")', -1, columns, assignments);
        expect(glob.valid).toBe(false);
        expect(glob.dependencyErrors[0]).toContain("lab-*");
      });
    });

    it("is_released reads each cell's release flag", () => {
      const cells: StudentCellForEval[] = [
        { ...studentCells[0], released: true },
        { ...studentCells[1], released: false }
      ];
      const one = (expr: string) => evaluateScoreExpressionForStudent(expr, cells).score;
      expect(one('is_released(gradebook_columns("hw-1")) ? 1 : 0')).toBe(1);
      expect(one('is_released(gradebook_columns("hw-2")) ? 1 : 0')).toBe(0);
      expect(one('is_released(gradebook_columns("hw-*")) ? 1 : 0')).toBe(0);
      expect(one('case_when([is_released(gradebook_columns("hw-2")), gradebook_columns("hw-2"); true, 100])')).toBe(
        100
      );
      // A cell without the flag (e.g. an older caller) counts as unreleased.
      expect(
        evaluateScoreExpressionForStudent('is_released(gradebook_columns("hw-1")) ? 1 : 0', studentCells).score
      ).toBe(0);
    });

    it("warns, without failing validation, when is_released reads a calculated or staff-only column", () => {
      // Review of #809: is_released on these columns is always false, so the branch never runs.
      const cols = [
        { id: 1, slug: "hw-1", score_expression: null, instructor_only: false },
        { id: 2, slug: "hw-total", score_expression: 'assignments("hw")', instructor_only: false },
        { id: 3, slug: "secret", score_expression: null, instructor_only: true }
      ];
      const check = (expr: string, prefix?: string) => extractAndValidateDependencies(expr, -1, cols, [], prefix);
      const total = check('is_released(gradebook_columns("hw-total")) ? 1 : 0');
      expect(total.valid).toBe(true);
      expect(total.warnings).toEqual([
        'is_released(gradebook_columns("hw-total")) is always false for hw-total is calculated: it reports only normal (manual or imported) columns that are not staff-only. For an assignment\'s grade, use assignment_released("assignment-slug").'
      ]);
      expect(check('is_released(gradebook_columns("secret")) ? 1 : 0').warnings[0]).toContain("secret is staff-only");
      expect(check('is_released(gradebook_columns("hw-*")) ? 1 : 0').warnings[0]).toContain("hw-total is calculated");
      // Through a prefix helper too.
      expect(check("ok() ? 1 : 0", 'ok() = is_released(gradebook_columns("secret"))').warnings).toHaveLength(1);
      expect(check('is_released(gradebook_columns("hw-1")) ? 1 : 0').warnings).toEqual([]);
      // Through a prefix value bound to the lookup.
      expect(check("is_released(totals) ? 1 : 0", 'totals = gradebook_columns("hw-total")').warnings[0]).toContain(
        "hw-total is calculated"
      );
      expect(check("is_released(manual) ? 1 : 0", 'manual = gradebook_columns("hw-1")').warnings).toEqual([]);
    });

    it("is_released is false for staff-only and calculated cells even when their flag is set", () => {
      // Review on #809, item 1: the preview must take the branch the student calculation takes.
      const cells: StudentCellForEval[] = [
        { ...studentCells[0], released: true, instructor_only: true, score_expression: 'assignments("hw")' },
        { ...studentCells[1], released: true, score_expression: 'assignments("hw")' }
      ];
      const one = (expr: string) => evaluateScoreExpressionForStudent(expr, cells).score;
      expect(one('is_released(gradebook_columns("hw-1")) ? gradebook_columns("hw-1") : 100')).toBe(100);
      expect(one('is_released(gradebook_columns("hw-2")) ? gradebook_columns("hw-2") : 100')).toBe(100);
    });

    it("blocks evaluate() in previews", () => {
      const res = evaluateScoreExpressionForStudent('evaluate("1+1")', []);
      expect(res.score).toBeNull();
      expect(res.error).toMatch(/not allowed/);
    });

    it("unwraps bare single-column gradebook_columns('slug') via extractFinalScore and rejects bare globs", () => {
      const single = evaluateScoreExpressionForStudent('gradebook_columns("hw-1")', studentCells);
      expect(single.error).toBeNull();
      expect(single.score).toBe(80);

      const overridden = evaluateScoreExpressionForStudent('gradebook_columns("hw-2")', studentCells);
      expect(overridden.error).toBeNull();
      expect(overridden.score).toBe(90);

      const missing = evaluateScoreExpressionForStudent('gradebook_columns("hw-3")', studentCells);
      expect(missing.error).toBeNull();
      expect(missing.score).toBeNull();
      expect(missing.missing_columns).toEqual(["hw-3"]);

      const bareGlob = evaluateScoreExpressionForStudent('gradebook_columns("hw-*")', studentCells);
      expect(bareGlob.score).toBeNull();
      expect(bareGlob.error).toMatch(/list of values/i);
      expect(bareGlob.missing_columns).toEqual([]);

      const bareAssignGlob = evaluateScoreExpressionForStudent('assignments("lab-*")', [], null, {
        class_id: 7,
        student_id: "s1",
        assignments: [{ id: 10, slug: "lab-1" }],
        assignmentRows: []
      });
      expect(bareAssignGlob.score).toBeNull();
      expect(bareAssignGlob.error).toMatch(/list of values/i);
    });
  });

  describe("dependency call arguments", () => {
    it("rejects a non-literal gradebook_columns argument", () => {
      const res = extractAndValidateDependencies(
        "sum(gradebook_columns(target))",
        -1,
        columns,
        assignments,
        'target = "hw-1"'
      );
      expect(res.valid).toBe(false);
      expect(res.dependencyErrors.join("\n")).toMatch(/gradebook_columns\(target\) must name its dependency/);
    });

    it("rejects a non-literal assignments argument", () => {
      const res = extractAndValidateDependencies('assignments(concat("lab-", "1"))', -1, columns, assignments);
      expect(res.valid).toBe(false);
      expect(res.dependencyErrors[0]).toMatch(/assignments\(.*\) must name its dependency with a string literal/);
    });

    it("keeps literal slugs and globs working", () => {
      const res = extractAndValidateDependencies(
        'gradebook_columns("hw-1") + mean(gradebook_columns("hw-*")) + assignments("lab-*", "grading-review")',
        -1,
        columns,
        assignments
      );
      expect(res.valid).toBe(true);
      expect(res.dependencies).toEqual({ gradebook_columns: [1, 2, 4], assignments: [10, 11] });
    });

    it.each(['gradebook_columns("hw-?")', 'gradebook_columns("hw-[12]")', 'assignments("lab-{1,2}")'])(
      "treats %s as an exact slug, as evaluation does without *",
      (expr) => {
        const res = extractAndValidateDependencies(`sum(${expr})`, -1, columns, assignments);
        expect(res.valid).toBe(false);
        expect(res.dependencies).toBeNull();
        expect(res.dependencyErrors.join("\n")).toMatch(/matched no/);
      }
    );

    it("resolves a column whose slug contains glob characters", () => {
      const res = extractAndValidateDependencies(
        'gradebook_columns("quiz-?")',
        -1,
        [...columns, { ...columns[0], id: 99, slug: "quiz-?" }],
        assignments
      );
      expect(res.valid).toBe(true);
      expect(res.dependencies).toEqual({ gradebook_columns: [99] });
    });

    it("still expands * globs that also use classes, as evaluation does via minimatch", () => {
      const res = extractAndValidateDependencies('sum(gradebook_columns("hw-[12]*"))', -1, columns, assignments);
      expect(res.valid).toBe(true);
      expect(res.dependencies).toEqual({ gradebook_columns: [1, 2] });
    });

    it("extracts grading_policy() dependencies, validates modes, and rejects cycles", () => {
      const policy = {
        version: 1 as const,
        bonus_projection_mode: "assume_available" as const,
        modifiers: [],
        tiers: [
          {
            grade: "A",
            requirements: [
              {
                kind: "count_at_least" as const,
                targets: ["hw-*"],
                threshold: { op: ">=" as const, value: 90 },
                min_count: 2
              }
            ]
          }
        ]
      };
      const ok = extractAndValidateDependencies('grading_policy("earned")', 999, columns, assignments, null, {
        gradingPolicy: policy
      });
      expect(ok.valid).toBe(true);
      expect(ok.dependencies?.gradebook_columns).toEqual([1, 2, 4]);

      const badMode = extractAndValidateDependencies('grading_policy("bogus")', 999, columns, assignments, null, {
        gradingPolicy: policy
      });
      expect(badMode.valid).toBe(false);
      expect(badMode.dependencyErrors.join(" ")).toMatch(/grading_policy\(\) mode must be one of/);

      // Self-cycle: hw-1 calling grading_policy() when policy references hw-*
      const cyclic = extractAndValidateDependencies('grading_policy("earned")', 1, columns, assignments, null, {
        gradingPolicy: policy
      });
      expect(cyclic.valid).toBe(false);
      expect(cyclic.dependencyErrors.join(" ")).toMatch(/Cycle detected/i);
    });
  });

  describe("closed-blank cells, predicate helpers, drop_lowest, and grading_policy_label", () => {
    const nowMs = Date.parse("2027-03-19T12:00:00Z");
    const classCells: StudentCellForEval[] = [
      // Attended (closed)
      {
        column_id: 1,
        column_slug: "class-1",
        max_score: 1,
        score: 1,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: true,
        closes_at: "2027-02-01T00:00:00Z"
      },
      // Scored 0 (closed)
      {
        column_id: 2,
        column_slug: "class-2",
        max_score: 1,
        score: 0,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: true,
        closes_at: "2027-02-08T00:00:00Z"
      },
      // Closed blank -> missing (0)
      {
        column_id: 3,
        column_slug: "class-3",
        max_score: 1,
        score: null,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: true,
        closes_at: "2027-03-01T00:00:00Z"
      },
      // Open blank -> upcoming
      {
        column_id: 4,
        column_slug: "class-4",
        max_score: 1,
        score: null,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: true,
        closes_at: "2027-04-01T00:00:00Z"
      },
      // Excused (closed)
      {
        column_id: 5,
        column_slug: "class-5",
        max_score: 1,
        score: null,
        score_override: null,
        is_missing: false,
        is_excused: true,
        is_droppable: true,
        is_private: true,
        closes_at: "2027-02-15T00:00:00Z"
      }
    ];

    it("evaluates is_scored, is_missing, is_closed, is_open, is_excused accurately", () => {
      const scored = evaluateScoreExpressionForStudent(
        'countif(gradebook_columns("class-*"), is_scored)',
        classCells,
        null,
        { nowMs }
      );
      expect(scored.error).toBeNull();
      expect(scored.score).toBe(2); // class-1 (1) and class-2 (0)

      const missing = evaluateScoreExpressionForStudent(
        'countif(gradebook_columns("class-*"), is_missing)',
        classCells,
        null,
        { nowMs }
      );
      expect(missing.score).toBe(1); // class-3 closed blank

      const closed = evaluateScoreExpressionForStudent(
        'countif(gradebook_columns("class-*"), is_closed)',
        classCells,
        null,
        { nowMs }
      );
      expect(closed.score).toBe(4); // class-1, 2, 3, 5

      const open = evaluateScoreExpressionForStudent(
        'countif(gradebook_columns("class-*"), is_open)',
        classCells,
        null,
        { nowMs }
      );
      expect(open.score).toBe(1); // class-4

      const excused = evaluateScoreExpressionForStudent(
        'countif(gradebook_columns("class-*"), is_excused)',
        classCells,
        null,
        { nowMs }
      );
      expect(excused.score).toBe(1); // class-5
    });

    it("drop_lowest counts closed-blank cells as 0 (aligned with mean)", () => {
      const quizCells: StudentCellForEval[] = [
        {
          column_id: 10,
          column_slug: "q-1",
          max_score: 100,
          score: 80,
          score_override: null,
          is_missing: false,
          is_excused: false,
          is_droppable: true,
          is_private: true,
          is_locked: true
        },
        {
          column_id: 11,
          column_slug: "q-2",
          max_score: 100,
          score: 90,
          score_override: null,
          is_missing: false,
          is_excused: false,
          is_droppable: true,
          is_private: true,
          is_locked: true
        },
        {
          column_id: 12,
          column_slug: "q-3",
          max_score: 100,
          score: null,
          score_override: null,
          is_missing: false,
          is_excused: false,
          is_droppable: true,
          is_private: true,
          is_locked: true
        }
      ];
      // q-3 is closed and blank -> counts as 0, so drop_lowest(..., 1) drops q-3 (0) and keeps [80, 90] -> mean 85.
      const dropped = evaluateScoreExpressionForStudent('mean(drop_lowest(gradebook_columns("q-*"), 1))', quizCells);
      expect(dropped.error).toBeNull();
      expect(dropped.score).toBeCloseTo(85, 5);
    });

    it("renders grading_policy_label(score) for standard and custom ladders", () => {
      const stdPolicy = {
        version: 1 as const,
        bonus_projection_mode: "assume_available" as const,
        modifiers: [],
        tiers: [
          { grade: "A", requirements: [] },
          { grade: "B+", requirements: [] }
        ]
      };
      const render = compileRenderExpression("grading_policy_label(score)", null, stdPolicy);
      expect(render({ score: 11, score_override: null, is_missing: false, max_score: 11 })).toBe("A");
      expect(render({ score: 9, score_override: null, is_missing: false, max_score: 11 })).toBe("B+");
      expect(render({ score: 0, score_override: null, is_missing: false, max_score: 11 })).toBe("F");
      expect(render({ score: null, score_override: null, is_missing: false, max_score: 11 })).toBe("-");
    });
  });

  // Review on #809, item 7: the CLI resolves dependencies with the same prefix-aware walk as the
  // web editor and gradebook-column-inserted.
  describe("prefix-aware dependency extraction", () => {
    const prefix = 'shown(s) = assignment_released("lab-1")\nunused() = gradebook_columns("quiz-1")';
    it("keeps a dependency that lives in an invoked prefix helper", () => {
      const res = extractAndValidateDependencies("shown(1) ? 1 : 0", -1, columns, assignments, prefix);
      expect(res.valid).toBe(true);
      expect(res.dependencies).toEqual({ assignments: [10] });
    });
    it("does not record dependencies of prefix helpers the expression never calls", () => {
      const res = extractAndValidateDependencies('gradebook_columns("hw-1")', -1, columns, assignments, prefix);
      expect(res.dependencies).toEqual({ gradebook_columns: [1] });
      expect(res.matchedColumnSlugs).toEqual(["hw-1"]);
    });
    it("still reports an unmatched slug with the CLI wording", () => {
      const res = extractAndValidateDependencies('gradebook_columns("nope")', -1, columns, assignments);
      expect(res.valid).toBe(false);
      expect(res.dependencyErrors).toEqual(['Invalid dependency: "nope" matched no gradebook_columns']);
    });
  });
});
