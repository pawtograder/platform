/**
 * Pure helpers for the gradebook "Import Columns" dialog
 * (app/course/[course_id]/manage/gradebook/importGradebookColumn.tsx).
 *
 * The preview and the confirmed import both read the rows these helpers return, so they can't
 * disagree about which CSV row a student's grade comes from (#979). The rollback orchestration
 * removes the columns an import created when a later step fails, so a retry doesn't create them
 * a second time (#1393).
 */

/** One CSV data row chosen for a student. `rowNumber` counts the header as row 1. */
export type ResolvedImportRow = {
  identifier: string;
  privateProfileId: string | null;
  row: string[];
  rowNumber: number;
};

/** A student who appears on more than one CSV row. The last row is the one imported. */
export type DuplicateStudentRows = {
  identifier: string;
  rowNumbers: number[];
  usedRowNumber: number;
};

export type ResolvedImportRows = {
  rows: ResolvedImportRow[];
  duplicates: DuplicateStudentRows[];
};

/**
 * Picks one CSV row per student. When a student appears on several rows, the LAST row wins for
 * every column, and the student is reported in `duplicates`. The last row is the one
 * `import_gradebook_scores` kept before this helper existed, and a later row is usually a
 * correction.
 *
 * Rows are the same student when they resolve to the same private profile, or, for rows that
 * match no one on the roster, when their normalized identifiers are equal (emails compare
 * case-insensitively). Rows with an empty identifier are kept as they are and never count as
 * duplicates. The result keeps the order in which each student first appears.
 *
 * @param dataRows CSV rows without the header, already trimmed.
 * @param idCol index of the student identifier column.
 * @param idType how identifiers are compared when they don't resolve to a profile.
 * @param resolveStudent maps an identifier to a private profile id, or null.
 */
export function resolveStudentRows(
  dataRows: readonly string[][],
  idCol: number,
  idType: "email" | "sid",
  resolveStudent: (identifier: string) => string | null
): ResolvedImportRows {
  type Group = { first: ResolvedImportRow; last: ResolvedImportRow; rowNumbers: number[] };
  const groups = new Map<string, Group>();
  const order: (string | ResolvedImportRow)[] = [];

  dataRows.forEach((row, idx) => {
    const identifier = (row[idCol] ?? "").trim();
    const resolved: ResolvedImportRow = {
      identifier,
      privateProfileId: identifier === "" ? null : resolveStudent(identifier),
      row,
      rowNumber: idx + 2
    };
    if (identifier === "") {
      order.push(resolved);
      return;
    }
    const key = resolved.privateProfileId
      ? `profile:${resolved.privateProfileId}`
      : `identifier:${idType === "email" ? identifier.toLowerCase() : identifier}`;
    const group = groups.get(key);
    if (group) {
      group.last = resolved;
      group.rowNumbers.push(resolved.rowNumber);
    } else {
      groups.set(key, { first: resolved, last: resolved, rowNumbers: [resolved.rowNumber] });
      order.push(key);
    }
  });

  const rows: ResolvedImportRow[] = [];
  const duplicates: DuplicateStudentRows[] = [];
  for (const entry of order) {
    if (typeof entry !== "string") {
      rows.push(entry);
      continue;
    }
    const group = groups.get(entry)!;
    rows.push(group.last);
    if (group.rowNumbers.length > 1) {
      duplicates.push({
        identifier: group.first.identifier,
        rowNumbers: group.rowNumbers,
        usedRowNumber: group.last.rowNumber
      });
    }
  }
  return { rows, duplicates };
}

/** One student's values in one preview column. */
export type ImportPreviewStudent = {
  identifier: string;
  privateProfileId: string | null;
  oldValue: string | number | null;
  newValue: string | number | null;
};

export type ScoreUpdate = {
  gradebook_column_id: number;
  entries: { student_id: string; score: number | null }[];
};

function toScore(value: string | number | null | undefined): number | null {
  const trimmed = (value ?? "").toString().trim();
  if (trimmed === "" || isNaN(Number(trimmed))) return null;
  return Number(trimmed);
}

/**
 * Builds the `p_updates` payload for `import_gradebook_scores` from the preview columns, so the
 * import sends exactly the values the preview showed. Skips students who match no profile,
 * no-op updates, and blank cells over an existing grade (counted in `preservedGradesCount`).
 *
 * @param columns each preview column with the id it will write to (null skips the column).
 */
export function buildScoreUpdates(
  columns: readonly { columnId: number | null | undefined; students: readonly ImportPreviewStudent[] }[]
): { updates: ScoreUpdate[]; preservedGradesCount: number } {
  let preservedGradesCount = 0;
  const updates: ScoreUpdate[] = [];
  for (const { columnId, students } of columns) {
    if (!columnId) continue;
    const entries: ScoreUpdate["entries"] = [];
    for (const s of students) {
      if (!s.privateProfileId) continue;
      const newScore = toScore(s.newValue);
      const oldScore = toScore(s.oldValue);
      // Keep an existing grade when the import has no value for it.
      if (newScore === null && oldScore !== null) {
        preservedGradesCount++;
        continue;
      }
      if (newScore === oldScore) continue;
      entries.push({ student_id: s.privateProfileId, score: newScore });
    }
    if (entries.length > 0) updates.push({ gradebook_column_id: columnId, entries });
  }
  return { updates, preservedGradesCount };
}

/** Thrown when an import fails after creating columns. Says whether they were removed. */
export class ColumnImportError extends Error {
  constructor(
    readonly cause: unknown,
    readonly createdColumnIds: number[],
    readonly rollbackFailures: { columnId: number; error: unknown }[]
  ) {
    super(ColumnImportError.describe(cause, createdColumnIds, rollbackFailures));
    this.name = "ColumnImportError";
  }

  private static describe(
    cause: unknown,
    createdColumnIds: number[],
    rollbackFailures: { columnId: number; error: unknown }[]
  ): string {
    const reason = errorText(cause);
    if (createdColumnIds.length === 0) return reason;
    if (rollbackFailures.length === 0) {
      return `${reason} The ${createdColumnIds.length} new column(s) created by this import were removed, so you can try again.`;
    }
    const left = rollbackFailures.map((f) => `#${f.columnId} (${errorText(f.error)})`).join(", ");
    return `${reason} Some new columns created by this import could not be removed and are still in the gradebook: ${left}. Delete them before you import again, or they will be duplicated.`;
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

/**
 * Creates the new columns, then runs the rest of the import. If anything fails after the first
 * column is created, including creating a later column, every column this call created is
 * deleted before the error is rethrown as a {@link ColumnImportError}. Columns that existed
 * before the call are never passed to `deleteColumn`.
 *
 * @param newColumns the columns to create, in order.
 * @param createColumn inserts one column and returns its id.
 * @param importScores runs the rest of the import, given the id created for each new column.
 * @param deleteColumn removes one created column (and its cells). Should throw when it fails.
 */
export async function importColumnsWithRollback<C, R>({
  newColumns,
  createColumn,
  importScores,
  deleteColumn
}: {
  newColumns: readonly C[];
  createColumn: (column: C) => Promise<number>;
  importScores: (createdIds: ReadonlyMap<C, number>) => Promise<R>;
  deleteColumn: (columnId: number) => Promise<void>;
}): Promise<R> {
  const createdIds = new Map<C, number>();
  try {
    for (const column of newColumns) {
      createdIds.set(column, await createColumn(column));
    }
    return await importScores(createdIds);
  } catch (error) {
    const created = Array.from(createdIds.values());
    const rollbackFailures: { columnId: number; error: unknown }[] = [];
    for (const columnId of [...created].reverse()) {
      try {
        await deleteColumn(columnId);
      } catch (deleteError) {
        rollbackFailures.push({ columnId, error: deleteError });
      }
    }
    throw new ColumnImportError(error, created, rollbackFailures);
  }
}
