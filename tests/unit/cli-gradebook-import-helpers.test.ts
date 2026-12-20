/**
 * @jest-environment node
 */

import {
  assertNoDuplicatePlanTargets,
  escapeCsvField,
  formatCsvRow,
  parseColumnMappings,
  planCsvImport,
  planStructuredImport,
  requireConfirmation,
  slugifyColumnName,
  type ExistingColumnMeta,
  type RosterEntry
} from "../../cli/commands/gradebook/helpers";

describe("gradebook CLI helpers", () => {
  const roster: RosterEntry[] = [
    {
      student_id: "11111111-1111-1111-1111-111111111111",
      name: "Alice Smith",
      email: "alice@example.edu",
      sid: 10001,
      disabled: false
    },
    {
      student_id: "22222222-2222-2222-2222-222222222222",
      name: "Bob Jones",
      email: "bob@example.edu",
      sid: 10002,
      disabled: false
    }
  ];

  const columns: ExistingColumnMeta[] = [
    { id: 10, slug: "hw-1", name: "Homework 1", max_score: 100, is_calculated: false },
    { id: 11, slug: "midterm", name: "Midterm Exam", max_score: 100, is_calculated: true }
  ];

  describe("CSV escaping", () => {
    it("escapes commas, quotes, and newlines per RFC 4180", () => {
      expect(escapeCsvField("plain")).toBe("plain");
      expect(escapeCsvField('a, "b"')).toBe('"a, ""b"""');
      expect(escapeCsvField("line1\nline2")).toBe('"line1\nline2"');
      expect(escapeCsvField(null)).toBe("");
      expect(formatCsvRow(["Alice", 'Note, "1"', 95])).toBe('Alice,"Note, ""1""",95');
    });
  });

  describe("requireConfirmation", () => {
    it("blocks destructive operations unless --yes or --dry-run is set", () => {
      expect(() => requireConfirmation({ dryRun: false, yes: false }, "delete columns")).toThrow(/--yes/);
      expect(() => requireConfirmation({ dryRun: true, yes: false }, "delete columns")).not.toThrow();
      expect(() => requireConfirmation({ dryRun: false, yes: true }, "delete columns")).not.toThrow();
    });
  });

  describe("slugifyColumnName", () => {
    it("generates unique lowercase slugs", () => {
      const taken = new Set(["lab-1"]);
      expect(slugifyColumnName("Lab 1", taken)).toBe("lab-1-2");
      expect(slugifyColumnName("Lab 1", taken)).toBe("lab-1-3");
      expect(slugifyColumnName("Participation (Bonus)!", taken)).toBe("participation-bonus");
    });
  });

  describe("planCsvImport", () => {
    it("strips UTF-8 BOM, auto-detects Email, ignores metadata headers, and maps columns", () => {
      const csv = [
        "\uFEFFName,Email,SID,Course Section,Homework 1,MT Score,Extra",
        "Alice Smith,alice@example.edu,10001,Sec 1,92.5,88,ignoreme",
        "Bob Jones,bob@example.edu,10002,Sec 1,,75,ignoreme"
      ].join("\n");

      const mappings = parseColumnMappings(["MT Score=midterm", "Extra=ignore"]);
      const plan = planCsvImport(csv, roster, columns, { columnMappings: mappings });

      expect(plan.parseErrors).toEqual([]);
      expect(plan.unmappedColumns).toEqual([]);
      expect(plan.unmatchedStudents).toEqual([]);
      expect(plan.rowsRead).toBe(2);
      // Bob's blank Homework 1 is skipped by default
      expect(plan.updates).toEqual([
        { gradebook_column_id: 10, student_id: roster[0]!.student_id, score: 92.5, auto_route_score: true },
        { gradebook_column_id: 11, student_id: roster[0]!.student_id, score: 88, auto_route_score: true },
        { gradebook_column_id: 11, student_id: roster[1]!.student_id, score: 75, auto_route_score: true }
      ]);
    });

    it("supports --create-missing-columns and --clear-blanks", () => {
      const csv = ["SID,Participation", "10001,10", "10002,"].join("\n");
      const plan = planCsvImport(csv, roster, columns, {
        createMissingColumns: true,
        defaultMaxScore: 10,
        skipBlank: false
      });

      expect(plan.parseErrors).toEqual([]);
      expect(plan.columnsToCreate).toEqual([
        { header: "Participation", slug: "participation", name: "Participation", max_score: 10 }
      ]);
      expect(plan.pendingNewColumnCells).toEqual([
        { slug: "participation", student_id: roster[0]!.student_id, score: 10, auto_route_score: true },
        { slug: "participation", student_id: roster[1]!.student_id, score: null, auto_route_score: true }
      ]);
    });

    it("reports unmatched students, unmapped columns, and invalid numbers", () => {
      const csv = ["Email,hw-1,UnknownCol", "alice@example.edu,not-a-num,5", "ghost@example.edu,90,5"].join("\n");
      const plan = planCsvImport(csv, roster, columns);
      expect(plan.unmappedColumns).toEqual(["UnknownCol"]);
      expect(plan.unmatchedStudents).toEqual(["ghost@example.edu"]);
      expect(plan.parseErrors).toHaveLength(1);
      expect(plan.parseErrors[0]).toContain("not-a-num");
    });
  });

  describe("planCsvImport input edge cases", () => {
    const threeCols: ExistingColumnMeta[] = [
      { id: 20, slug: "quiz", name: "Quiz", max_score: 10, is_calculated: false },
      { id: 21, slug: "exam", name: "Exam", max_score: 100, is_calculated: false }
    ];

    it("skips fields absent from a short row, even with --clear-blanks", () => {
      const csv = ["Email,Quiz,Exam", "alice@example.edu,8", "bob@example.edu,7,"].join("\n");
      const plan = planCsvImport(csv, roster, threeCols, { skipBlank: false });
      expect(plan.parseErrors).toEqual([]);
      expect(plan.updates).toEqual([
        // Alice's row stops after Quiz: her Exam is left alone.
        { gradebook_column_id: 20, student_id: roster[0]!.student_id, score: 8, auto_route_score: true },
        { gradebook_column_id: 20, student_id: roster[1]!.student_id, score: 7, auto_route_score: true },
        // Bob's Exam field is present and empty, so --clear-blanks clears it.
        { gradebook_column_id: 21, student_id: roster[1]!.student_id, score: null, auto_route_score: true }
      ]);
    });

    it("requires --map when a header is one column's slug and another column's name", () => {
      const clash: ExistingColumnMeta[] = [
        { id: 30, slug: "quiz", name: "Weekly quizzes", max_score: 10, is_calculated: false },
        { id: 31, slug: "pop-quiz", name: "quiz", max_score: 10, is_calculated: false }
      ];
      const csv = ["Email,quiz", "alice@example.edu,9"].join("\n");
      const plan = planCsvImport(csv, roster, clash);
      expect(plan.updates).toEqual([]);
      expect(plan.parseErrors).toHaveLength(1);
      expect(plan.parseErrors[0]).toMatch(/slug of column "quiz" and the name of column "pop-quiz".*--map/);

      const mapped = planCsvImport(csv, roster, clash, { columnMappings: parseColumnMappings(["quiz=pop-quiz"]) });
      expect(mapped.parseErrors).toEqual([]);
      expect(mapped.updates).toEqual([
        { gradebook_column_id: 31, student_id: roster[0]!.student_id, score: 9, auto_route_score: true }
      ]);
    });

    it("keeps unambiguous slug and name matches automatic", () => {
      // "quiz" is both the slug and (case-insensitively) the name of the same column.
      const csv = ["Email,quiz,Exam", "alice@example.edu,9,88"].join("\n");
      const plan = planCsvImport(csv, roster, threeCols);
      expect(plan.parseErrors).toEqual([]);
      expect(plan.updates.map((u) => u.gradebook_column_id)).toEqual([20, 21]);
    });

    it("reports a row with grades but no identifier, and still skips fully empty rows", () => {
      const csv = ["Email,Quiz", "alice@example.edu,8", ",9", ",", " , "].join("\n");
      const plan = planCsvImport(csv, roster, threeCols);
      expect(plan.unmatchedStudents).toEqual(["row 3 (no student identifier)"]);
      expect(plan.updates).toHaveLength(1);
    });
  });

  describe("planStructuredImport", () => {
    it("supports full cell attributes (override, note, excused, missing, droppable, released)", () => {
      const plan = planStructuredImport(
        [
          {
            email: "alice@example.edu",
            column: "midterm",
            score_override: 98,
            note: "Regrade approved",
            is_excused: false,
            is_droppable: false,
            released: true
          },
          {
            sid: 10002,
            column_slug: "hw-1",
            is_excused: true,
            is_missing: false
          }
        ],
        roster,
        columns
      );

      expect(plan.parseErrors).toEqual([]);
      expect(plan.updates).toEqual([
        {
          gradebook_column_id: 11,
          student_id: roster[0]!.student_id,
          score_override: 98,
          score_override_note: "Regrade approved",
          is_excused: false,
          is_droppable: false,
          released: true
        },
        {
          gradebook_column_id: 10,
          student_id: roster[1]!.student_id,
          is_excused: true,
          is_missing: false
        }
      ]);
    });

    it("resolves explicit column_slug strictly by slug and explicit column_id strictly by id", () => {
      const numericSlugCols: ExistingColumnMeta[] = [
        { id: 42, slug: "hw-42", name: "HW 42", max_score: 100, is_calculated: false },
        { id: 99, slug: "42", name: "Numeric Slug", max_score: 10, is_calculated: false }
      ];
      const plan = planStructuredImport(
        [
          { email: "alice@example.edu", column_slug: "42", score: 8 },
          { email: "bob@example.edu", gradebook_column_id: "42", score: 88 },
          // Explicit column_slug must NOT fall back to numeric column id when slug is absent.
          { email: "alice@example.edu", column_slug: "99", score: 5 },
          // Explicit column_id must NOT fall back to slug when id is absent.
          { email: "bob@example.edu", column_id: "hw-42", score: 77 },
          // Generic `column` keeps heuristic resolution (id then slug).
          { email: "alice@example.edu", column: "42", score: 90 }
        ],
        roster,
        numericSlugCols
      );

      expect(plan.parseErrors).toEqual([]);
      expect(plan.unmappedColumns).toEqual(["99", "hw-42"]);
      expect(plan.updates).toEqual([
        { gradebook_column_id: 99, student_id: roster[0]!.student_id, score: 8, auto_route_score: true },
        { gradebook_column_id: 42, student_id: roster[1]!.student_id, score: 88, auto_route_score: true },
        { gradebook_column_id: 42, student_id: roster[0]!.student_id, score: 90, auto_route_score: true }
      ]);
    });
  });

  describe("assertNoDuplicatePlanTargets", () => {
    it("rejects two rows for one student in a column that would be created", () => {
      const csv = ["SID,Quiz", "10001,5", "10001,7"].join("\n");
      const plan = planCsvImport(csv, roster, columns, { createMissingColumns: true });
      expect(plan.columnsToCreate.map((c) => c.slug)).toEqual(["quiz"]);
      expect(() => assertNoDuplicatePlanTargets(plan)).toThrow(
        /1 cell\(s\) are targeted more than once[\s\S]*new column quiz \/ student 11111111-1111-1111-1111-111111111111 \(2x\)/
      );
    });

    it("rejects duplicates in existing columns, labelled by slug", () => {
      const csv = ["SID,hw-1", "10001,5", "10001,7"].join("\n");
      const plan = planCsvImport(csv, roster, columns);
      expect(() => assertNoDuplicatePlanTargets(plan, (id) => (id === 10 ? "hw-1" : `column ${id}`))).toThrow(
        /hw-1 \/ student 11111111-1111-1111-1111-111111111111 \(2x\)/
      );
    });

    it("accepts one value per student per column, including the same student across columns", () => {
      const csv = ["SID,hw-1,Quiz", "10001,5,1", "10002,7,2"].join("\n");
      const plan = planCsvImport(csv, roster, columns, { createMissingColumns: true });
      expect(() => assertNoDuplicatePlanTargets(plan)).not.toThrow();
    });
  });
});
