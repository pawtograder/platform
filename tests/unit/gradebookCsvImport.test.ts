/**
 * @jest-environment node
 */

import {
  buildPreviewRows,
  buildScoreUpdates,
  ColumnImportError,
  importColumnsWithRollback,
  isConfirmedServerError,
  numberCsvRows,
  parseStudentSid,
  resolveStudentRows,
  SCORES_OUTCOME_UNKNOWN,
  SupabaseRequestError,
  type ImportPreviewStudent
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

/**
 * In-memory gradebook_columns and gradebook_column_students tables, standing in for Supabase.
 * `scores` holds the non-null imported scores per column.
 */
function fakeGradebook(existing: string[]) {
  let nextId = 100;
  const columns = new Map<number, string>(existing.map((name, i) => [i + 1, name]));
  const scores = new Map<number, number[]>();
  const deleted: number[] = [];
  return {
    columns,
    scores,
    deleted,
    createColumn: jest.fn(async (name: string) => {
      const id = nextId++;
      columns.set(id, name);
      return id;
    }),
    /** Commits scores for a column, as import_gradebook_scores would. */
    commitScores(columnId: number, values: number[]) {
      scores.set(columnId, [...(scores.get(columnId) ?? []), ...values]);
    },
    deleteColumn: jest.fn(async (id: number) => {
      deleted.push(id);
      scores.delete(id);
      columns.delete(id);
    })
  };
}

/** An error response from PostgreSQL, as supabase-js returns it (here, a RAISE EXCEPTION). */
const dbError = (message: string, code = "P0001") => new SupabaseRequestError({ message, code });
/** What supabase-js returns when fetch itself fails: no response, empty code. */
const fetchFailed = () => new SupabaseRequestError({ message: "TypeError: Failed to fetch", code: "" });
/** A gateway timeout: the body is the gateway's, not PostgREST's, so there is no code. */
const gatewayTimeout = () => new SupabaseRequestError({ message: "504 Gateway Timeout" });

describe("isConfirmedServerError", () => {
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
});

describe("importColumnsWithRollback (#1393)", () => {
  it("deletes only the newly created columns when the RPC fails with a confirmed database error", async () => {
    const db = fakeGradebook(["HW1", "HW2"]);
    const rpcError = dbError("import_gradebook_scores failed");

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
      expect(error.rollback).toEqual({ status: "rolled-back" });
      expect(error.outcomeUnknown).toBe(false);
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

  it("deletes the columns created so far when a later column insert fails with a confirmed database error", async () => {
    const db = fakeGradebook(["HW1"]);
    const createColumn = jest.fn(async (name: string) => {
      if (name === "Quiz 2") throw dbError("duplicate key value violates unique constraint", "23505");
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
    ).rejects.toMatchObject({
      createdColumnIds: [100],
      rollback: { status: "rolled-back" },
      outcomeUnknown: false,
      message: expect.stringContaining("duplicate key")
    });

    expect(importScores).not.toHaveBeenCalled();
    expect(createColumn).toHaveBeenCalledTimes(2);
    expect(db.deleted).toEqual([100]);
    expect([...db.columns.values()]).toEqual(["HW1"]);
  });

  it("does not duplicate columns when the import is retried after a confirmed failure", async () => {
    const db = fakeGradebook(["HW1"]);
    let rpcCalls = 0;
    const importScores = async (createdIds: ReadonlyMap<string, number>) => {
      rpcCalls++;
      if (rpcCalls === 1) throw dbError("canceling statement due to statement timeout", "57014");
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

  it("does not delete anything when the import fails with a confirmed error before creating a column", async () => {
    const db = fakeGradebook(["HW1"]);
    const attempt = importColumnsWithRollback({
      newColumns: [] as string[],
      createColumn: db.createColumn,
      deleteColumn: db.deleteColumn,
      importScores: async () => {
        throw dbError("rpc failed");
      }
    });
    await expect(attempt).rejects.toMatchObject({
      createdColumnIds: [],
      rollback: { status: "nothing-created" },
      outcomeUnknown: false,
      message: "rpc failed"
    });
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
        throw dbError("rpc failed");
      }
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ColumnImportError);
    expect(deleteColumn).toHaveBeenCalledTimes(2);
    expect(error.rollback).toEqual({
      status: "partially-rolled-back",
      failures: [{ columnId: 100, error: { message: "permission denied" } }]
    });
    expect(error.message).toContain("rpc failed");
    expect(error.message).toContain("could not be removed");
    expect(error.message).toContain("#100 (permission denied)");
    expect([...db.columns.keys()]).toEqual([100]);
  });
});

describe("importColumnsWithRollback after an ambiguous RPC error (#1393)", () => {
  it.each([
    ["a gateway timeout", gatewayTimeout],
    ["a failed fetch", fetchFailed],
    ["a plain Error", () => new Error("timeout")]
  ])("keeps the new columns after %s, even when no scores are saved yet", async (_label, makeError) => {
    // The client gives up while import_gradebook_scores is still running: at this point the new
    // columns hold no scores, so a count would read 0, but the RPC is about to commit.
    const db = fakeGradebook(["HW1"]);
    let finishRpc: () => void = () => {};
    const error: ColumnImportError = await importColumnsWithRollback({
      newColumns: ["Quiz 1", "Quiz 2"],
      createColumn: db.createColumn,
      deleteColumn: db.deleteColumn,
      importScores: async (ids) => {
        finishRpc = () => db.commitScores(ids.get("Quiz 1")!, [90, 85]);
        throw makeError();
      }
    }).catch((e) => e);
    finishRpc();

    expect(error).toBeInstanceOf(ColumnImportError);
    expect(error.rollback).toEqual({ status: "scores-outcome-unknown" });
    expect(error.outcomeUnknown).toBe(true);
    expect(error.message.startsWith("Import may have finished: refresh and check before retrying.")).toBe(true);
    expect(error.message.startsWith(SCORES_OUTCOME_UNKNOWN)).toBe(true);
    expect(error.message).toContain("#100, #101");
    expect(error.message).toContain("were kept");
    expect(db.deleteColumn).not.toHaveBeenCalled();
    // The grades the RPC committed after the client gave up are still there.
    expect([...db.columns.values()]).toEqual(["HW1", "Quiz 1", "Quiz 2"]);
    expect(db.scores.get(100)).toEqual([90, 85]);
  });

  it("reports an unknown outcome when the RPC times out and the import created no columns", async () => {
    const db = fakeGradebook(["HW1"]);
    const error: ColumnImportError = await importColumnsWithRollback({
      newColumns: [] as string[],
      createColumn: db.createColumn,
      deleteColumn: db.deleteColumn,
      importScores: async () => {
        throw gatewayTimeout();
      }
    }).catch((e) => e);

    expect(error.rollback).toEqual({ status: "scores-outcome-unknown" });
    expect(error.outcomeUnknown).toBe(true);
    expect(error.message).toBe(`${SCORES_OUTCOME_UNKNOWN} (504 Gateway Timeout)`);
    expect(db.deleteColumn).not.toHaveBeenCalled();
  });
});

describe("importColumnsWithRollback after an ambiguous column insert error (#1393)", () => {
  it("removes the confirmed columns and reports the unconfirmed one as unknown", async () => {
    const db = fakeGradebook(["HW1"]);
    // The insert of "Quiz 2" commits, but the response is lost, so its id never reaches the client.
    const createColumn = jest.fn(async (name: string) => {
      const id = await db.createColumn(name);
      if (name === "Quiz 2") throw gatewayTimeout();
      return id;
    });
    const importScores = jest.fn(async () => undefined);

    const error: ColumnImportError = await importColumnsWithRollback({
      newColumns: [{ name: "Quiz 1" }, { name: "Quiz 2" }, { name: "Quiz 3" }].map((c) => c.name),
      createColumn,
      deleteColumn: db.deleteColumn,
      importScores
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ColumnImportError);
    expect(importScores).not.toHaveBeenCalled();
    expect(error.createdColumnIds).toEqual([100]);
    expect(error.rollback).toEqual({ status: "column-outcome-unknown", column: "Quiz 2", failures: [] });
    expect(error.outcomeUnknown).toBe(true);
    expect(error.message).toContain("outcome unknown: refresh and check before retrying");
    expect(error.message).toContain('If "Quiz 2" is in the gradebook, delete it');
    expect(error.message).toContain("504 Gateway Timeout");
    // The message must not claim that every new column was cleaned up.
    expect(error.message).not.toContain("so you can try again");
    expect(error.message).toContain("The other new column(s) #100 were removed.");
    // Quiz 1 was confirmed and empty, so it is gone. Quiz 2 (id 101) is the one to check.
    expect(db.deleted).toEqual([100]);
    expect([...db.columns.entries()]).toEqual([
      [1, "HW1"],
      [101, "Quiz 2"]
    ]);
  });

  it("reports an unknown outcome when the first column insert fails with a network error", async () => {
    const db = fakeGradebook([]);
    const error: ColumnImportError = await importColumnsWithRollback({
      newColumns: [{ name: "Quiz 1" }],
      createColumn: async () => {
        throw fetchFailed();
      },
      deleteColumn: db.deleteColumn,
      importScores: jest.fn(async () => undefined),
      describeColumn: (c) => c.name
    }).catch((e) => e);

    expect(error.rollback).toEqual({ status: "column-outcome-unknown", column: "Quiz 1", failures: [] });
    expect(error.outcomeUnknown).toBe(true);
    expect(error.message).toContain('Creating column "Quiz 1" failed with outcome unknown');
    expect(error.message).not.toContain("were removed");
    expect(db.deleteColumn).not.toHaveBeenCalled();
  });

  it("lists the confirmed columns it could not remove", async () => {
    const db = fakeGradebook([]);
    let calls = 0;
    const error: ColumnImportError = await importColumnsWithRollback({
      newColumns: ["Quiz 1", "Quiz 2"],
      createColumn: async (name) => {
        if (calls++ === 1) throw gatewayTimeout();
        return db.createColumn(name);
      },
      deleteColumn: async () => {
        throw dbError("permission denied", "42501");
      },
      importScores: jest.fn(async () => undefined)
    }).catch((e) => e);

    expect(error.rollback).toMatchObject({ status: "column-outcome-unknown", column: "Quiz 2" });
    expect(error.message).toContain("could not be removed and are still in the gradebook: #100 (permission denied)");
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
    expect(duplicates).toEqual([{ identifier: "alice@example.com", rowNumbers: [3, 7], usedRowNumber: 7 }]);
    expect(resolved.map((r) => r.rowNumber)).toEqual([7, 5]);
  });

  it("counts leading blank lines and a quoted multi-line cell as one row each", () => {
    const csv = '\n\nemail,note\nalice@example.com,"line one\nline two"\nalice@example.com,ok\n';
    const { rows, rowNumbers } = parseCsv(csv);
    expect(rows[0]).toEqual(["email", "note"]);
    expect(rowNumbers).toEqual([3, 4, 5]);
    const { duplicates } = resolveStudentRows(rows.slice(1), 0, "email", resolveByEmail, rowNumbers.slice(1));
    expect(duplicates).toEqual([{ identifier: "alice@example.com", rowNumbers: [4, 5], usedRowNumber: 5 }]);
  });

  it("rejects row numbers that don't line up with the rows", () => {
    expect(() => resolveStudentRows([["alice@example.com"]], 0, "email", resolveByEmail, [2, 3])).toThrow(
      "Expected 1 row numbers"
    );
  });
});
