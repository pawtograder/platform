/**
 * @jest-environment node
 */

import {
  buildAtomicImportPayload,
  buildPreviewRows,
  buildScoreUpdates,
  buildStudentRosterIndex,
  collectInvalidScoreCells,
  describeAtomicImportError,
  IMPORT_OUTCOME_UNKNOWN,
  isConfirmedServerError,
  makeGradebookColumnSlug,
  numberCsvRows,
  parseGradeScore,
  parseStudentSid,
  resolveCellScoreDecision,
  resolveStudentRows,
  SupabaseRequestError,
  type ImportPreviewStudent,
  type RosterLookupEntry
} from "@/lib/gradebookCsvImport";
import { parse } from "csv-parse/sync";

const roster: Record<string, string> = {
  "alice@example.com": "profile-alice",
  "bob@example.com": "profile-bob"
};
const resolveByEmail = (identifier: string) => roster[identifier.toLowerCase()] ?? null;

/** Builds preview students for one CSV column, the way the dialog does. */
function previewStudents(
  rows: ReturnType<typeof resolveStudentRows>["rows"],
  colIdx: number,
  oldValues: Record<string, number | null> = {}
): ImportPreviewStudent[] {
  return rows.map(({ identifier, privateProfileId, row, rowNumber, ambiguous }) => ({
    identifier,
    privateProfileId,
    oldValue: privateProfileId ? (oldValues[privateProfileId] ?? null) : null,
    newValue: (row[colIdx] ?? "").trim(),
    rowNumber,
    ...(ambiguous ? { ambiguous } : {})
  }));
}

describe("resolveStudentRows (#979)", () => {
  it("keeps one row per student and uses the last row for a duplicated student", () => {
    const dataRows = [
      ["alice@example.com", "80"],
      ["bob@example.com", "70"],
      ["alice@example.com", "95"]
    ];
    const { rows, duplicates, ambiguous } = resolveStudentRows(dataRows, 0, "email", resolveByEmail);

    expect(rows.map((r) => [r.identifier, r.row[1], r.rowNumber])).toEqual([
      ["alice@example.com", "95", 4],
      ["bob@example.com", "70", 3]
    ]);
    expect(duplicates).toEqual([
      { identifier: "alice@example.com", rowNumbers: [2, 4], usedRowNumber: 4, status: "matched" }
    ]);
    expect(ambiguous).toEqual([]);
  });

  it("treats emails that differ only in case as the same student", () => {
    const { rows, duplicates } = resolveStudentRows(
      [
        ["Alice@Example.com", "80"],
        ["alice@example.com", "95"]
      ],
      0,
      "email",
      resolveByEmail
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].row[1]).toBe("95");
    expect(duplicates).toEqual([
      { identifier: "Alice@Example.com", rowNumbers: [2, 3], usedRowNumber: 3, status: "matched" }
    ]);
  });

  it("detects duplicates among identifiers that match no one on the roster", () => {
    const { rows, duplicates } = resolveStudentRows(
      [
        ["ghost@example.com", "1"],
        ["GHOST@example.com", "2"]
      ],
      0,
      "email",
      resolveByEmail
    );
    expect(rows).toEqual([
      { identifier: "GHOST@example.com", privateProfileId: null, row: ["GHOST@example.com", "2"], rowNumber: 3 }
    ]);
    expect(duplicates).toEqual([
      { identifier: "ghost@example.com", rowNumbers: [2, 3], usedRowNumber: 3, status: "unmatched" }
    ]);
  });

  it("groups student IDs that resolve to the same profile even when the text differs", () => {
    const resolveSid = (id: string) => (parseInt(id, 10) === 123 ? "profile-123" : null);
    const { rows, duplicates } = resolveStudentRows(
      [
        ["00123", "50"],
        ["123", "60"]
      ],
      0,
      "sid",
      resolveSid
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ identifier: "123", privateProfileId: "profile-123", rowNumber: 3 });
    expect(duplicates).toEqual([{ identifier: "00123", rowNumbers: [2, 3], usedRowNumber: 3, status: "matched" }]);
  });

  it("keeps rows with a blank identifier and never reports them as duplicates", () => {
    const resolve = jest.fn(resolveByEmail);
    const { rows, duplicates } = resolveStudentRows(
      [
        ["", "1"],
        ["", "2"]
      ],
      0,
      "email",
      resolve
    );
    expect(rows).toHaveLength(2);
    expect(duplicates).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reports nothing when every student appears once", () => {
    const { rows, duplicates } = resolveStudentRows(
      [
        ["alice@example.com", "80"],
        ["bob@example.com", "70"]
      ],
      0,
      "email",
      resolveByEmail
    );
    expect(rows).toHaveLength(2);
    expect(duplicates).toEqual([]);
  });

  it("uses the whole last row, even where its cell is blank", () => {
    // Row 2 has a grade for HW2, row 3 (the one used) leaves it blank.
    const { rows } = resolveStudentRows(
      [
        ["alice@example.com", "80", "90"],
        ["alice@example.com", "95", ""]
      ],
      0,
      "email",
      resolveByEmail
    );
    const hw2 = previewStudents(rows, 2, { "profile-alice": 40 });
    expect(hw2[0].newValue).toBe("");
    // The existing grade is preserved rather than taking the 90 from the ignored row.
    const { updates, preservedGradesCount } = buildScoreUpdates([{ columnId: 2, students: hw2 }]);
    expect(updates).toEqual([]);
    expect(preservedGradesCount).toBe(1);
  });
});

describe("buildStudentRosterIndex & ambiguous identity rejection", () => {
  const entries: RosterLookupEntry[] = [
    {
      privateProfileId: "stu-alice",
      role: "student",
      disabled: false,
      email: "Alice@Example.com",
      sisUserId: 1001,
      name: "Alice Active"
    },
    {
      privateProfileId: "stu-alice-disabled",
      role: "student",
      disabled: true,
      email: "alice@example.com",
      sisUserId: 1001,
      name: "Alice Dropped"
    },
    {
      privateProfileId: "stu-dropped-only",
      role: "student",
      disabled: true,
      email: "dropped@example.com",
      sisUserId: 1002,
      name: "Dropped Student"
    },
    {
      privateProfileId: "staff-prof",
      role: "instructor",
      disabled: false,
      email: "prof@example.com",
      sisUserId: 1001,
      name: "Prof One"
    },
    {
      privateProfileId: "staff-only-sid",
      role: "grader",
      disabled: false,
      email: "ta@example.com",
      sisUserId: 9999,
      name: "TA Grader"
    },
    {
      privateProfileId: "stu-dup-1",
      role: "student",
      disabled: false,
      email: "shared@example.com",
      sisUserId: 2002,
      name: "Shared One"
    },
    {
      privateProfileId: "stu-dup-2",
      role: "student",
      disabled: false,
      email: " SHARED@EXAMPLE.COM ",
      sisUserId: 2002,
      name: "Shared Two"
    },
    // Same profile listed twice should not trigger ambiguity with itself.
    {
      privateProfileId: "stu-alice",
      role: "student",
      disabled: false,
      email: "alice@example.com",
      sisUserId: 1001,
      name: "Alice Active"
    }
  ];

  const index = buildStudentRosterIndex(entries);

  it("matches an active student uniquely even when a disabled student or staff shares the email or SID", () => {
    expect(index.resolve("alice@example.com", "email")).toEqual({
      status: "matched",
      privateProfileId: "stu-alice"
    });
    expect(index.resolve("001001", "sid")).toEqual({
      status: "matched",
      privateProfileId: "stu-alice"
    });
  });

  it("ignores disabled students and non-student roles", () => {
    expect(index.resolve("dropped@example.com", "email")).toEqual({ status: "unmatched" });
    expect(index.resolve("1002", "sid")).toEqual({ status: "unmatched" });
    expect(index.resolve("prof@example.com", "email")).toEqual({ status: "unmatched" });
    expect(index.resolve("9999", "sid")).toEqual({ status: "unmatched" });
  });

  it("flags ambiguous emails (>1 active student) and excludes them from import", () => {
    expect(index.resolve("shared@example.com", "email")).toEqual({
      status: "ambiguous",
      matchedProfileIds: ["stu-dup-1", "stu-dup-2"],
      matchedNames: ["Shared One", "Shared Two"]
    });

    const { rows, ambiguous } = resolveStudentRows(
      [
        ["alice@example.com", "92"],
        ["shared@example.com", "88"]
      ],
      0,
      "email",
      (id) => index.resolve(id, "email")
    );

    expect(ambiguous).toEqual([
      {
        identifier: "shared@example.com",
        rowNumbers: [3],
        matchedProfileIds: ["stu-dup-1", "stu-dup-2"],
        matchedNames: ["Shared One", "Shared Two"]
      }
    ]);
    expect(rows[1].privateProfileId).toBeNull();
    expect(rows[1].ambiguous).toEqual({
      matchedProfileIds: ["stu-dup-1", "stu-dup-2"],
      matchedNames: ["Shared One", "Shared Two"]
    });

    const students = previewStudents(rows, 1);
    const { updates } = buildScoreUpdates([{ columnId: 10, students }]);
    expect(updates).toEqual([{ gradebook_column_id: 10, entries: [{ student_id: "stu-alice", score: 92 }] }]);

    const preview = buildPreviewRows(
      [{ privateProfileId: "stu-alice", identifier: "alice@example.com", entry: "Alice" }],
      [
        { isNew: false, students },
        { isNew: true, students }
      ]
    );
    const unmatched = preview.filter((r) => r.roster === null);
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0].identifier).toBe("shared@example.com");
    expect(unmatched[0].hasChange).toBe(false);
    expect(unmatched[0].ambiguous?.matchedNames).toEqual(["Shared One", "Shared Two"]);
  });

  it("marks unmatched rows with numeric grades as hasChange: false in both existing and new columns", () => {
    const { rows } = resolveStudentRows(
      [
        ["ghost@example.com", "99"],
        ["dropped@example.com", "88"],
        ["alice@example.com", "91"]
      ],
      0,
      "email",
      (id) => index.resolve(id, "email")
    );
    const students = previewStudents(rows, 1);
    const preview = buildPreviewRows(
      [{ privateProfileId: "stu-alice", identifier: "alice@example.com", entry: "Alice" }],
      [
        { isNew: false, students },
        { isNew: true, students }
      ]
    );
    const alice = preview.find((r) => r.roster === "Alice")!;
    expect(alice.hasChange).toBe(true);

    const unresolved = preview.filter((r) => r.roster === null);
    expect(unresolved.map((r) => [r.identifier, r.hasChange])).toEqual([
      ["ghost@example.com", false],
      ["dropped@example.com", false]
    ]);
    const { updates } = buildScoreUpdates([{ columnId: 10, students }]);
    expect(updates).toEqual([{ gradebook_column_id: 10, entries: [{ student_id: "stu-alice", score: 91 }] }]);
  });

  it("flags ambiguous numeric SIDs (including leading-zero variants) and excludes them from import", () => {
    const { rows, duplicates, ambiguous } = resolveStudentRows(
      [
        ["002002", "70"],
        ["2002", "80"],
        ["1001", "95"]
      ],
      0,
      "sid",
      (id) => index.resolve(id, "sid")
    );

    expect(ambiguous).toEqual([
      {
        identifier: "002002",
        rowNumbers: [2, 3],
        matchedProfileIds: ["stu-dup-1", "stu-dup-2"],
        matchedNames: ["Shared One", "Shared Two"]
      }
    ]);
    expect(duplicates).toEqual([{ identifier: "002002", rowNumbers: [2, 3], usedRowNumber: 3, status: "ambiguous" }]);

    const students = previewStudents(rows, 1);
    const { updates } = buildScoreUpdates([{ columnId: 10, students }]);
    expect(updates).toEqual([{ gradebook_column_id: 10, entries: [{ student_id: "stu-alice", score: 95 }] }]);
  });
});

describe("parseGradeScore & non-finite score rejection", () => {
  it.each(["1e309", "-1e309", "Infinity", "-Infinity", "+Infinity", "NaN", "nan"])(
    "rejects non-finite string %j without returning a numeric score",
    (raw) => {
      expect(parseGradeScore(raw)).toEqual({ status: "invalid", reason: "non-finite", raw });
    }
  );

  it.each([Infinity, -Infinity, Number.NaN])("rejects non-finite number %p", (num) => {
    expect(parseGradeScore(num)).toEqual({ status: "invalid", reason: "non-finite", raw: String(num) });
  });

  it.each(["EX", "abc", "N/A", "85pts"])("classifies non-numeric text %j as invalid (non-numeric)", (raw) => {
    expect(parseGradeScore(raw)).toEqual({ status: "invalid", reason: "non-numeric", raw });
  });

  it("normalizes valid finite numbers including -0 and decimal equivalents", () => {
    expect(parseGradeScore("85.0")).toEqual({ status: "valid", score: 85 });
    expect(parseGradeScore("  -0  ")).toEqual({ status: "valid", score: 0 });
    expect(parseGradeScore(-0)).toEqual({ status: "valid", score: 0 });
    expect(parseGradeScore("-5.5")).toEqual({ status: "valid", score: -5.5 });
    expect(parseGradeScore("")).toEqual({ status: "empty" });
    expect(parseGradeScore("   ")).toEqual({ status: "empty" });
    expect(parseGradeScore(null)).toEqual({ status: "empty" });
  });

  it("never serializes 1e309/Infinity/-Infinity as null or erases an existing grade", () => {
    const students: ImportPreviewStudent[] = [
      {
        identifier: "alice@example.com",
        privateProfileId: "profile-alice",
        oldValue: 85,
        newValue: "1e309",
        rowNumber: 2
      },
      {
        identifier: "bob@example.com",
        privateProfileId: "profile-bob",
        oldValue: 90,
        newValue: "Infinity",
        rowNumber: 3
      },
      {
        identifier: "carol@example.com",
        privateProfileId: "profile-carol",
        oldValue: null,
        newValue: "-Infinity",
        rowNumber: 4
      }
    ];

    const { updates, preservedGradesCount, nonFiniteRejectedCount } = buildScoreUpdates([{ columnId: 7, students }]);
    expect(updates).toEqual([]);
    expect(preservedGradesCount).toBe(2);
    expect(nonFiniteRejectedCount).toBe(3);

    const invalidCells = collectInvalidScoreCells([{ name: "HW1", isNew: false, students }]);
    expect(invalidCells).toEqual([
      {
        identifier: "alice@example.com",
        columnName: "HW1",
        rawValue: "1e309",
        reason: "non-finite",
        rowNumber: 2,
        preservedOldScore: 85
      },
      {
        identifier: "bob@example.com",
        columnName: "HW1",
        rawValue: "Infinity",
        reason: "non-finite",
        rowNumber: 3,
        preservedOldScore: 90
      },
      {
        identifier: "carol@example.com",
        columnName: "HW1",
        rawValue: "-Infinity",
        reason: "non-finite",
        rowNumber: 4,
        preservedOldScore: null
      }
    ]);
  });
});

describe("preview and import parity (resolveCellScoreDecision)", () => {
  const dataRows = [
    ["alice@example.com", "80"],
    ["alice@example.com", "95"]
  ];

  it("sends the value the preview showed for a duplicated student", () => {
    const { rows } = resolveStudentRows(dataRows, 0, "email", resolveByEmail);
    const students = previewStudents(rows, 1, { "profile-alice": 80 });

    const shown = students.find((s) => s.identifier.toLowerCase() === "alice@example.com");
    expect(shown?.newValue).toBe("95");
    expect(students.filter((s) => s.privateProfileId === "profile-alice")).toHaveLength(1);

    const { updates } = buildScoreUpdates([{ columnId: 7, students }]);
    expect(updates).toEqual([{ gradebook_column_id: 7, entries: [{ student_id: "profile-alice", score: 95 }] }]);
  });

  it("does not mark EX over 85 as a change in preview when a duplicate row wins with EX", () => {
    const { rows } = resolveStudentRows(
      [
        ["alice@example.com", "90"],
        ["alice@example.com", "EX"]
      ],
      0,
      "email",
      resolveByEmail
    );
    const students = previewStudents(rows, 1, { "profile-alice": 85 });

    expect(resolveCellScoreDecision("EX", 85)).toEqual({
      kind: "invalid",
      reason: "non-numeric",
      rawValue: "EX",
      oldScore: 85,
      preserved: true
    });

    const preview = buildPreviewRows(
      [{ privateProfileId: "profile-alice", identifier: "alice@example.com", entry: "alice" }],
      [{ isNew: false, students }]
    );
    expect(preview[0].hasChange).toBe(false);

    const { updates, preservedGradesCount } = buildScoreUpdates([{ columnId: 7, students }]);
    expect(updates).toEqual([]);
    expect(preservedGradesCount).toBe(1);
  });

  it("does not mark 85.0 over 85 as a change in preview or RPC payload", () => {
    const { rows } = resolveStudentRows([["alice@example.com", "85.0"]], 0, "email", resolveByEmail);
    const students = previewStudents(rows, 1, { "profile-alice": 85 });

    expect(resolveCellScoreDecision("85.0", 85)).toEqual({
      kind: "unchanged",
      oldScore: 85,
      numericValue: 85,
      preserved: false
    });

    const preview = buildPreviewRows(
      [{ privateProfileId: "profile-alice", identifier: "alice@example.com", entry: "alice" }],
      [{ isNew: false, students }]
    );
    expect(preview[0].hasChange).toBe(false);
    expect(buildScoreUpdates([{ columnId: 7, students }]).updates).toEqual([]);
  });

  it("keeps buildPreviewRows hasChange strictly equal to whether buildScoreUpdates emits an entry", () => {
    const cases: { oldValue: number | null; newValue: string; isNew: boolean; expectedChange: boolean }[] = [
      { oldValue: 85, newValue: "90", isNew: false, expectedChange: true },
      { oldValue: 85, newValue: "85", isNew: false, expectedChange: false },
      { oldValue: 85, newValue: "85.0", isNew: false, expectedChange: false },
      { oldValue: 85, newValue: " 085.00 ", isNew: false, expectedChange: false },
      { oldValue: 85, newValue: "", isNew: false, expectedChange: false },
      { oldValue: 85, newValue: "EX", isNew: false, expectedChange: false },
      { oldValue: 85, newValue: "1e309", isNew: false, expectedChange: false },
      { oldValue: 85, newValue: "Infinity", isNew: false, expectedChange: false },
      { oldValue: 85, newValue: "-Infinity", isNew: false, expectedChange: false },
      { oldValue: 85, newValue: "NaN", isNew: false, expectedChange: false },
      { oldValue: 0, newValue: "-0", isNew: false, expectedChange: false },
      { oldValue: null, newValue: "0", isNew: false, expectedChange: true },
      { oldValue: null, newValue: "", isNew: false, expectedChange: false },
      { oldValue: null, newValue: "EX", isNew: false, expectedChange: false },
      { oldValue: null, newValue: "1e309", isNew: false, expectedChange: false },
      { oldValue: null, newValue: "95", isNew: true, expectedChange: true },
      { oldValue: null, newValue: "0", isNew: true, expectedChange: true },
      { oldValue: null, newValue: "", isNew: true, expectedChange: false },
      { oldValue: null, newValue: "EX", isNew: true, expectedChange: false },
      { oldValue: null, newValue: "1e309", isNew: true, expectedChange: false }
    ];

    for (const c of cases) {
      const students: ImportPreviewStudent[] = [
        {
          identifier: "alice@example.com",
          privateProfileId: "profile-alice",
          oldValue: c.oldValue,
          newValue: c.newValue
        }
      ];
      const preview = buildPreviewRows(
        [{ privateProfileId: "profile-alice", identifier: "alice@example.com", entry: "alice" }],
        [{ isNew: c.isNew, students }]
      );
      const { updates } = buildScoreUpdates([{ columnId: 1, isNew: c.isNew, students }]);
      expect(preview[0].hasChange).toBe(c.expectedChange);
      expect(updates.length > 0).toBe(c.expectedChange);
    }
  });

  it("sends every payload value straight from a preview cell", () => {
    const { rows } = resolveStudentRows(
      [
        ["alice@example.com", "80", "1"],
        ["bob@example.com", "70", "2"],
        ["alice@example.com", "95", "3"],
        ["bob@example.com", "71", "4"]
      ],
      0,
      "email",
      resolveByEmail
    );
    const cols = [1, 2].map((idx) => ({ columnId: idx * 10, students: previewStudents(rows, idx) }));
    const { updates } = buildScoreUpdates(cols);
    for (const update of updates) {
      const col = cols.find((c) => c.columnId === update.gradebook_column_id)!;
      expect(update.entries).toHaveLength(col.students.length);
      for (const entry of update.entries) {
        const shown = col.students.find((s) => s.privateProfileId === entry.student_id);
        expect(entry.score).toBe(Number(shown?.newValue));
      }
    }
    expect(updates).toEqual([
      {
        gradebook_column_id: 10,
        entries: [
          { student_id: "profile-alice", score: 95 },
          { student_id: "profile-bob", score: 71 }
        ]
      },
      {
        gradebook_column_id: 20,
        entries: [
          { student_id: "profile-alice", score: 3 },
          { student_id: "profile-bob", score: 4 }
        ]
      }
    ]);
  });
});

describe("buildScoreUpdates", () => {
  const student = (overrides: Partial<ImportPreviewStudent>): ImportPreviewStudent => ({
    identifier: "alice@example.com",
    privateProfileId: "profile-alice",
    oldValue: null,
    newValue: null,
    ...overrides
  });

  it("skips unmatched students, no-ops and columns without an id", () => {
    const { updates, preservedGradesCount } = buildScoreUpdates([
      {
        columnId: 1,
        students: [
          student({ privateProfileId: null, newValue: "10" }),
          student({ oldValue: 5, newValue: "5.0" }),
          student({ oldValue: null, newValue: "" }),
          student({ oldValue: 5, newValue: "" })
        ]
      },
      { columnId: undefined, students: [student({ newValue: "10" })] }
    ]);
    expect(updates).toEqual([]);
    expect(preservedGradesCount).toBe(1);
  });

  it("skips non-numeric cells without writing null", () => {
    const { updates } = buildScoreUpdates([{ columnId: 1, students: [student({ newValue: "abc" })] }]);
    expect(updates).toEqual([]);
  });
});

describe("buildAtomicImportPayload (#1393)", () => {
  it("bundles new columns, CSV external_data metadata updates, and score updates into one payload", () => {
    const payload = buildAtomicImportPayload({
      columns: [
        {
          name: "Quiz 1 (Imported 12/30/2026)",
          isNew: true,
          existingCol: null,
          maxScore: 50,
          students: [
            { identifier: "alice@example.com", privateProfileId: "profile-alice", oldValue: null, newValue: "45" },
            { identifier: "bob@example.com", privateProfileId: "profile-bob", oldValue: null, newValue: "1e309" }
          ]
        },
        {
          name: "HW1",
          isNew: false,
          existingCol: { id: 10, external_data: { source: "csv", fileName: "old.csv" } },
          students: [
            { identifier: "alice@example.com", privateProfileId: "profile-alice", oldValue: 80, newValue: "85" },
            { identifier: "bob@example.com", privateProfileId: "profile-bob", oldValue: 90, newValue: "EX" }
          ]
        },
        {
          name: "Midterm",
          isNew: false,
          existingCol: { id: 11, external_data: null },
          students: [
            { identifier: "alice@example.com", privateProfileId: "profile-alice", oldValue: 75, newValue: "75.0" }
          ]
        }
      ],
      fileName: "grades.csv",
      creatorProfileId: "profile-instructor",
      timestampIso: "2026-12-30T03:00:00.000Z",
      generateSlug: (name) => makeGradebookColumnSlug(name, "abcd1234")
    });

    expect(payload.newColumns).toEqual([
      {
        name: "Quiz 1 (Imported 12/30/2026)",
        slug: "quiz-1-imported-12-30-2026-abcd1234",
        max_score: 50,
        external_data: {
          source: "csv",
          fileName: "grades.csv",
          date: "2026-12-30T03:00:00.000Z",
          creator: "profile-instructor"
        },
        entries: [{ student_id: "profile-alice", score: 45 }]
      }
    ]);
    // Only existing column 10 (with source === "csv") gets a metadata update; column 11 does not.
    expect(payload.metadataUpdates).toEqual([
      {
        gradebook_column_id: 10,
        external_data: {
          source: "csv",
          fileName: "grades.csv",
          date: "2026-12-30T03:00:00.000Z",
          creator: "profile-instructor"
        }
      }
    ]);
    // Only column 10 has an actual change; column 11 (75.0 over 75) emits nothing.
    expect(payload.scoreUpdates).toEqual([
      { gradebook_column_id: 10, entries: [{ student_id: "profile-alice", score: 85 }] }
    ]);
    expect(payload.preservedGradesCount).toBe(1);
    expect(payload.nonFiniteRejectedCount).toBe(1);
    expect(payload.existingTouchedColumnIds).toEqual([10]);
  });

  it("rejects non-finite or negative maxScore on new columns", () => {
    for (const badMaxScore of [Infinity, -Infinity, Number.NaN, -1]) {
      expect(() =>
        buildAtomicImportPayload({
          columns: [{ name: "Bad Col", isNew: true, existingCol: null, maxScore: badMaxScore, students: [] }],
          fileName: "grades.csv",
          creatorProfileId: "profile-instructor",
          timestampIso: "2026-12-30T03:00:00.000Z",
          generateSlug: (name) => makeGradebookColumnSlug(name, "abcd1234")
        })
      ).toThrow("finite non-negative");
    }
  });
});

/** An error response from PostgreSQL, as supabase-js returns it (here, a RAISE EXCEPTION). */
const dbError = (message: string, code = "P0001") => new SupabaseRequestError({ message, code });
/** What supabase-js returns when fetch itself fails: no response, empty code. */
const fetchFailed = () => new SupabaseRequestError({ message: "TypeError: Failed to fetch", code: "" });
/** A gateway timeout: the body is the gateway's, not PostgREST's, so there is no code. */
const gatewayTimeout = () => new SupabaseRequestError({ message: "504 Gateway Timeout" });

describe("isConfirmedServerError & describeAtomicImportError", () => {
  it.each(["P0001", "23505", "23514", "42501", "57014", "40001", "XX000", "PGRST116", "PGRST301"])(
    "treats %s as a confirmed database error",
    (code) => {
      expect(isConfirmedServerError({ message: "x", code })).toBe(true);
      expect(isConfirmedServerError(dbError("x", code))).toBe(true);
    }
  );

  it.each([
    ["no code", { message: "504 Gateway Timeout" }],
    ["an empty code (failed fetch)", { message: "TypeError: Failed to fetch", code: "" }],
    ["an OS error code", { message: "socket hang up", code: "ECONNRESET" }],
    ["a 5-letter OS error code", { message: "broken pipe", code: "EPIPE" }],
    ["a connection-exception SQLSTATE", { message: "connection failure", code: "08006" }],
    ["PGRST001", { message: "internal connection error", code: "PGRST001" }],
    ["a numeric code", { message: "x", code: 23505 }],
    ["a lowercase code", { message: "x", code: "p0001" }],
    ["a plain Error", new Error("Failed to fetch")],
    ["null", null],
    ["a string", "timeout"]
  ])("treats an error with %s as ambiguous", (_label, error) => {
    expect(isConfirmedServerError(error)).toBe(false);
  });

  it("reports a clean rollback for confirmed database errors", () => {
    const described = describeAtomicImportError(dbError("duplicate key value violates unique constraint", "23505"));
    expect(described.outcomeUnknown).toBe(false);
    expect(described.title).toBe("Import failed");
    expect(described.description).toContain("duplicate key");
    expect(described.description).toContain("No columns or scores were changed");
  });

  it.each([
    ["a gateway timeout", gatewayTimeout()],
    ["a failed fetch", fetchFailed()],
    ["a plain Error", new Error("timeout")]
  ])("reports an unknown outcome for %s", (_label, error) => {
    const described = describeAtomicImportError(error);
    expect(described.outcomeUnknown).toBe(true);
    expect(described.title).toBe("Import may have finished: refresh and check");
    expect(described.description.startsWith(IMPORT_OUTCOME_UNKNOWN)).toBe(true);
  });
});

describe("parseStudentSid", () => {
  it.each([
    ["123", 123],
    ["00123", 123],
    ["  456  ", 456]
  ])("parses %j as %d", (input, expected) => {
    expect(parseStudentSid(input)).toBe(expected);
  });

  it.each([
    "123abc",
    "abc123",
    "12 3",
    "12.5",
    "1e3",
    "-5",
    "+5",
    "0",
    "000",
    "",
    "  ",
    "0x1F",
    "99999999999999999999"
  ])("rejects %j", (input) => {
    expect(parseStudentSid(input)).toBeNull();
  });

  it('does not let "123abc" overwrite student 123', () => {
    const profilesBySid = new Map([[123, "profile-123"]]);
    const resolve = (identifier: string) => {
      const sid = parseStudentSid(identifier);
      return sid === null ? null : (profilesBySid.get(sid) ?? null);
    };
    const { rows, duplicates } = resolveStudentRows(
      [
        ["123", "90"],
        ["123abc", "10"]
      ],
      0,
      "sid",
      resolve
    );
    expect(duplicates).toEqual([]);
    expect(rows.map((r) => [r.identifier, r.privateProfileId])).toEqual([
      ["123", "profile-123"],
      ["123abc", null]
    ]);
    const { updates } = buildScoreUpdates([{ columnId: 1, students: previewStudents(rows, 1) }]);
    expect(updates).toEqual([{ gradebook_column_id: 1, entries: [{ student_id: "profile-123", score: 90 }] }]);
  });
});

describe("buildPreviewRows matches by profile id", () => {
  type Info = { name: string };
  const sidRoster = [
    { privateProfileId: "profile-123", identifier: "123", entry: { name: "Alice" } },
    { privateProfileId: "profile-456", identifier: "456", entry: { name: "Bob" } }
  ];
  const resolveSid = (id: string) => {
    const sid = parseStudentSid(id);
    return sid === 123 ? "profile-123" : sid === 456 ? "profile-456" : null;
  };

  it("shows a leading-zero SID row against the enrolled student, with the value the import sends", () => {
    // "00123" is the last row for SID 123, so it wins (#979).
    const { rows } = resolveStudentRows(
      [
        ["123", "50"],
        ["00123", "60"],
        ["999", "70"]
      ],
      0,
      "sid",
      resolveSid
    );
    expect(rows.map((r) => r.identifier)).toEqual(["00123", "999"]);
    const column = { isNew: false, students: previewStudents(rows, 1, { "profile-123": 40 }) };
    const preview = buildPreviewRows<ImportPreviewStudent, Info>(sidRoster, [column]);

    const alice = preview.find((r) => r.roster?.name === "Alice")!;
    expect(alice).toMatchObject({ identifier: "123", inImport: true, hasChange: true });
    expect(alice.cells[0]).toMatchObject({ identifier: "00123", newValue: "60", oldValue: 40 });

    // Bob isn't in the file; 999 matches no one. Nothing else is reported as unmatched.
    expect(preview.find((r) => r.roster?.name === "Bob")).toMatchObject({ inImport: false, cells: [null] });
    expect(preview.filter((r) => r.roster === null).map((r) => r.identifier)).toEqual(["999"]);

    // The import writes the same value to the same student.
    const { updates } = buildScoreUpdates([{ columnId: 1, students: column.students }]);
    expect(updates).toEqual([{ gradebook_column_id: 1, entries: [{ student_id: "profile-123", score: 60 }] }]);
  });

  it("matches a differently cased email to the roster student", () => {
    const { rows } = resolveStudentRows([["ALICE@Example.com", "95"]], 0, "email", resolveByEmail);
    const preview = buildPreviewRows(
      [
        { privateProfileId: "profile-alice", identifier: "alice@example.com", entry: "alice" },
        { privateProfileId: "profile-bob", identifier: "bob@example.com", entry: "bob" }
      ],
      [{ isNew: true, students: previewStudents(rows, 1) }]
    );
    expect(preview).toEqual([
      expect.objectContaining({ identifier: "alice@example.com", roster: "alice", inImport: true, hasChange: true }),
      expect.objectContaining({ identifier: "bob@example.com", roster: "bob", inImport: false, hasChange: false })
    ]);
    expect(preview[0].cells[0]?.newValue).toBe("95");
  });

  it("lists a resolved profile that isn't on the roster as unmatched, and uses the CSV identifier when the roster has none", () => {
    const { rows } = resolveStudentRows(
      [
        ["123", "1"],
        ["456", "2"]
      ],
      0,
      "sid",
      resolveSid
    );
    const preview = buildPreviewRows(
      [{ privateProfileId: "profile-123", identifier: null, entry: "alice" }],
      [{ isNew: false, students: previewStudents(rows, 1) }]
    );
    expect(preview.map((r) => [r.identifier, r.roster, r.inImport])).toEqual([
      ["123", "alice", true],
      ["456", null, true]
    ]);
  });

  it("reads each column's cell for the same student, and flags changes per column", () => {
    const { rows } = resolveStudentRows([["00123", "10", ""]], 0, "sid", resolveSid);
    const old = { "profile-123": 10 };
    const preview = buildPreviewRows<ImportPreviewStudent, Info>(sidRoster, [
      { isNew: false, students: previewStudents(rows, 1, old) },
      { isNew: false, students: previewStudents(rows, 2, old) }
    ]);
    const alice = preview[0];
    expect(alice.cells.map((c) => c?.newValue)).toEqual(["10", ""]);
    // Same value in one column, blank (preserved) in the other: no change.
    expect(alice).toMatchObject({ inImport: true, hasChange: false });
  });

  it("rejects columns built from different CSV rows", () => {
    const { rows } = resolveStudentRows([["123", "1"]], 0, "sid", resolveSid);
    expect(() =>
      buildPreviewRows(sidRoster, [
        { isNew: false, students: previewStudents(rows, 1) },
        { isNew: false, students: [] }
      ])
    ).toThrow("same CSV rows");
  });
});

describe("CSV row numbers (#979 duplicate warning)", () => {
  const parseCsv = (text: string) => numberCsvRows(parse(text, { relax_column_count: true, skip_empty_lines: false }));

  it("reports the file's row numbers for duplicates when the CSV has blank lines", () => {
    // Row 1 header, row 2 blank, row 3 alice, row 4 whitespace only, row 5 bob, row 6 blank, row 7 alice.
    const csv = "email,hw\n\nalice@example.com,80\n , \nbob@example.com,70\n\nalice@example.com,95\n";
    const { rows, rowNumbers } = parseCsv(csv);
    expect(rows).toEqual([
      ["email", "hw"],
      ["alice@example.com", "80"],
      ["bob@example.com", "70"],
      ["alice@example.com", "95"]
    ]);
    expect(rowNumbers).toEqual([1, 3, 5, 7]);

    const { rows: resolved, duplicates } = resolveStudentRows(
      rows.slice(1),
      0,
      "email",
      resolveByEmail,
      rowNumbers.slice(1)
    );
    expect(duplicates).toEqual([
      { identifier: "alice@example.com", rowNumbers: [3, 7], usedRowNumber: 7, status: "matched" }
    ]);
    expect(resolved.map((r) => r.rowNumber)).toEqual([7, 5]);
  });

  it("counts leading blank lines and a quoted multi-line cell as one row each", () => {
    const csv = '\n\nemail,note\nalice@example.com,"line one\nline two"\nalice@example.com,ok\n';
    const { rows, rowNumbers } = parseCsv(csv);
    expect(rows[0]).toEqual(["email", "note"]);
    expect(rowNumbers).toEqual([3, 4, 5]);
    const { duplicates } = resolveStudentRows(rows.slice(1), 0, "email", resolveByEmail, rowNumbers.slice(1));
    expect(duplicates).toEqual([
      { identifier: "alice@example.com", rowNumbers: [4, 5], usedRowNumber: 5, status: "matched" }
    ]);
  });

  it("rejects row numbers that don't line up with the rows", () => {
    expect(() => resolveStudentRows([["alice@example.com"]], 0, "email", resolveByEmail, [2, 3])).toThrow(
      "Expected 1 row numbers"
    );
  });
});
