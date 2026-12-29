/**
 * @jest-environment node
 */

import {
  buildScoreUpdates,
  ColumnImportError,
  importColumnsWithRollback,
  resolveStudentRows,
  type ImportPreviewStudent
} from "@/lib/gradebookCsvImport";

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
  return rows.map(({ identifier, privateProfileId, row }) => ({
    identifier,
    privateProfileId,
    oldValue: privateProfileId ? (oldValues[privateProfileId] ?? null) : null,
    newValue: (row[colIdx] ?? "").trim()
  }));
}

describe("resolveStudentRows (#979)", () => {
  it("keeps one row per student and uses the last row for a duplicated student", () => {
    const dataRows = [
      ["alice@example.com", "80"],
      ["bob@example.com", "70"],
      ["alice@example.com", "95"]
    ];
    const { rows, duplicates } = resolveStudentRows(dataRows, 0, "email", resolveByEmail);

    expect(rows.map((r) => [r.identifier, r.row[1], r.rowNumber])).toEqual([
      ["alice@example.com", "95", 4],
      ["bob@example.com", "70", 3]
    ]);
    expect(duplicates).toEqual([{ identifier: "alice@example.com", rowNumbers: [2, 4], usedRowNumber: 4 }]);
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
    expect(duplicates).toEqual([{ identifier: "Alice@Example.com", rowNumbers: [2, 3], usedRowNumber: 3 }]);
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
    expect(duplicates).toHaveLength(1);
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
    expect(duplicates).toEqual([{ identifier: "00123", rowNumbers: [2, 3], usedRowNumber: 3 }]);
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

describe("preview and import agree (#979)", () => {
  const dataRows = [
    ["alice@example.com", "80"],
    ["alice@example.com", "95"]
  ];

  it("sends the value the preview showed for a duplicated student", () => {
    const { rows } = resolveStudentRows(dataRows, 0, "email", resolveByEmail);
    const students = previewStudents(rows, 1, { "profile-alice": 80 });

    // What the preview table shows: the dialog looks the student up by identifier.
    const shown = students.find((s) => s.identifier.toLowerCase() === "alice@example.com");
    expect(shown?.newValue).toBe("95");
    expect(students.filter((s) => s.privateProfileId === "profile-alice")).toHaveLength(1);

    const { updates } = buildScoreUpdates([{ columnId: 7, students }]);
    expect(updates).toEqual([{ gradebook_column_id: 7, entries: [{ student_id: "profile-alice", score: 95 }] }]);
  });

  it("sends nothing when the preview shows no change for the duplicated student", () => {
    const { rows } = resolveStudentRows(dataRows, 0, "email", resolveByEmail);
    const students = previewStudents(rows, 1, { "profile-alice": 95 });
    expect(students[0]).toMatchObject({ oldValue: 95, newValue: "95" });
    expect(buildScoreUpdates([{ columnId: 7, students }]).updates).toEqual([]);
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

  it("treats a non-numeric cell as blank", () => {
    const { updates } = buildScoreUpdates([{ columnId: 1, students: [student({ newValue: "abc" })] }]);
    expect(updates).toEqual([]);
  });
});

/** An in-memory gradebook_columns table, standing in for Supabase. */
function fakeGradebook(existing: string[]) {
  let nextId = 100;
  const columns = new Map<number, string>(existing.map((name, i) => [i + 1, name]));
  const deleted: number[] = [];
  return {
    columns,
    deleted,
    createColumn: jest.fn(async (name: string) => {
      const id = nextId++;
      columns.set(id, name);
      return id;
    }),
    deleteColumn: jest.fn(async (id: number) => {
      deleted.push(id);
      columns.delete(id);
    })
  };
}

describe("importColumnsWithRollback (#1393)", () => {
  it("deletes only the newly created columns when the score import fails", async () => {
    const db = fakeGradebook(["HW1", "HW2"]);
    const rpcError = new Error("import_gradebook_scores failed");

    const attempt = importColumnsWithRollback({
      newColumns: ["Quiz 1", "Quiz 2"],
      createColumn: db.createColumn,
      deleteColumn: db.deleteColumn,
      importScores: async () => {
        throw rpcError;
      }
    });

    await expect(attempt).rejects.toBeInstanceOf(ColumnImportError);
    await attempt.catch((error: ColumnImportError) => {
      expect(error.cause).toBe(rpcError);
      expect(error.createdColumnIds).toEqual([100, 101]);
      expect(error.rollbackFailures).toEqual([]);
      expect(error.message).toContain("import_gradebook_scores failed");
      expect(error.message).toContain("were removed");
    });
    expect(db.deleted.sort()).toEqual([100, 101]);
    // The pre-existing columns are untouched and never passed to deleteColumn.
    expect([...db.columns.entries()]).toEqual([
      [1, "HW1"],
      [2, "HW2"]
    ]);
    expect(db.deleteColumn).not.toHaveBeenCalledWith(1);
    expect(db.deleteColumn).not.toHaveBeenCalledWith(2);
  });

  it("deletes the columns created so far when a later column fails to insert", async () => {
    const db = fakeGradebook(["HW1"]);
    const createColumn = jest.fn(async (name: string) => {
      if (name === "Quiz 2") throw new Error("insert failed");
      return db.createColumn(name);
    });
    const importScores = jest.fn();

    await expect(
      importColumnsWithRollback({
        newColumns: ["Quiz 1", "Quiz 2", "Quiz 3"],
        createColumn,
        deleteColumn: db.deleteColumn,
        importScores
      })
    ).rejects.toMatchObject({ createdColumnIds: [100], message: expect.stringContaining("insert failed") });

    expect(importScores).not.toHaveBeenCalled();
    expect(createColumn).toHaveBeenCalledTimes(2);
    expect(db.deleted).toEqual([100]);
    expect([...db.columns.values()]).toEqual(["HW1"]);
  });

  it("does not duplicate columns when the import is retried after a failure", async () => {
    const db = fakeGradebook(["HW1"]);
    let rpcCalls = 0;
    const importScores = async (createdIds: ReadonlyMap<string, number>) => {
      rpcCalls++;
      if (rpcCalls === 1) throw new Error("timeout");
      return Array.from(createdIds.values());
    };
    const run = () =>
      importColumnsWithRollback({
        newColumns: ["Quiz 1"],
        createColumn: db.createColumn,
        deleteColumn: db.deleteColumn,
        importScores
      });

    await expect(run()).rejects.toBeInstanceOf(ColumnImportError);
    expect([...db.columns.values()]).toEqual(["HW1"]);

    await expect(run()).resolves.toEqual([101]);
    expect([...db.columns.values()]).toEqual(["HW1", "Quiz 1"]);
    expect([...db.columns.values()].filter((n) => n === "Quiz 1")).toHaveLength(1);
  });

  it("passes the created id for each new column to importScores", async () => {
    const db = fakeGradebook([]);
    const result = await importColumnsWithRollback({
      newColumns: ["A", "B"],
      createColumn: db.createColumn,
      deleteColumn: db.deleteColumn,
      importScores: async (ids) => [ids.get("A"), ids.get("B")]
    });
    expect(result).toEqual([100, 101]);
    expect(db.deleteColumn).not.toHaveBeenCalled();
  });

  it("does not delete anything when the import fails before creating a column", async () => {
    const db = fakeGradebook(["HW1"]);
    const attempt = importColumnsWithRollback({
      newColumns: [] as string[],
      createColumn: db.createColumn,
      deleteColumn: db.deleteColumn,
      importScores: async () => {
        throw new Error("rpc failed");
      }
    });
    await expect(attempt).rejects.toMatchObject({ createdColumnIds: [], message: "rpc failed" });
    expect(db.deleteColumn).not.toHaveBeenCalled();
    expect([...db.columns.values()]).toEqual(["HW1"]);
  });

  it("keeps rolling back after one delete fails, and names the column that is left", async () => {
    const db = fakeGradebook([]);
    const deleteColumn = jest.fn(async (id: number) => {
      if (id === 100) throw { message: "permission denied" };
      await db.deleteColumn(id);
    });

    const error: ColumnImportError = await importColumnsWithRollback({
      newColumns: ["Quiz 1", "Quiz 2"],
      createColumn: db.createColumn,
      deleteColumn,
      importScores: async () => {
        throw new Error("rpc failed");
      }
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ColumnImportError);
    expect(deleteColumn).toHaveBeenCalledTimes(2);
    expect(error.rollbackFailures).toEqual([{ columnId: 100, error: { message: "permission denied" } }]);
    expect(error.message).toContain("rpc failed");
    expect(error.message).toContain("could not be removed");
    expect(error.message).toContain("#100 (permission denied)");
    expect([...db.columns.keys()]).toEqual([100]);
  });
});
