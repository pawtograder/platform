/**
 * Pure helpers for the gradebook "Import Columns" dialog
 * (app/course/[course_id]/manage/gradebook/importGradebookColumn.tsx).
 *
 * The preview and the confirmed import both read the rows these helpers return, so they can't
 * disagree about which CSV row a student's grade comes from (#979), and the preview table matches
 * rows to students by the profile id the import writes to. The rollback orchestration removes the
 * columns an import created when a later step fails, so a retry doesn't create them a second time
 * (#1393), but keeps them when the database shows the scores were saved anyway.
 */

/**
 * Numbers parsed CSV records by their 1-based row in the file, then drops blank rows. Parse with
 * `skip_empty_lines` off so every spreadsheet row, blank or not, is one record; a quoted cell
 * that spans lines stays one row, as it does in a spreadsheet. Cells are trimmed.
 *
 * @returns the non-blank rows (the first is the header) and, for each, its row in the file.
 */
export function numberCsvRows(records: readonly (readonly (string | null | undefined)[] | null | undefined)[]): {
  rows: string[][];
  rowNumbers: number[];
} {
  const rows: string[][] = [];
  const rowNumbers: number[] = [];
  records.forEach((record, idx) => {
    if (!record) return;
    const row = record.map((cell) => (cell ?? "").trim());
    if (!row.some((cell) => cell.length > 0)) return;
    rows.push(row);
    rowNumbers.push(idx + 1);
  });
  return { rows, rowNumbers };
}

/**
 * One CSV data row chosen for a student. `rowNumber` is the row in the file (1-based), as passed
 * to {@link resolveStudentRows}.
 */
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
 * @param rowNumbers the 1-based file row of each data row (see {@link numberCsvRows}). Without
 *   it, rows are numbered as if the header were row 1 and the file had no blank rows.
 */
export function resolveStudentRows(
  dataRows: readonly string[][],
  idCol: number,
  idType: "email" | "sid",
  resolveStudent: (identifier: string) => string | null,
  rowNumbers?: readonly number[]
): ResolvedImportRows {
  if (rowNumbers && rowNumbers.length !== dataRows.length) {
    throw new Error(`Expected ${dataRows.length} row numbers, got ${rowNumbers.length}.`);
  }
  type Group = { first: ResolvedImportRow; last: ResolvedImportRow; rowNumbers: number[] };
  const groups = new Map<string, Group>();
  const order: (string | ResolvedImportRow)[] = [];

  dataRows.forEach((row, idx) => {
    const identifier = (row[idCol] ?? "").trim();
    const resolved: ResolvedImportRow = {
      identifier,
      privateProfileId: identifier === "" ? null : resolveStudent(identifier),
      row,
      rowNumber: rowNumbers ? rowNumbers[idx] : idx + 2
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

/** A student on the class roster, as the preview lists them. */
export type PreviewRosterStudent<R> = {
  privateProfileId: string;
  /** What the preview shows in the identifier column, or null if the student has none. */
  identifier: string | null;
  entry: R;
};

/** One line of the preview table. */
export type PreviewRow<S extends ImportPreviewStudent, R> = {
  identifier: string;
  /** The roster student this line is for, or null for a CSV row that matches no one listed. */
  roster: R | null;
  /** This line's value in each preview column, in column order. Null where the CSV has none. */
  cells: (S | null)[];
  inImport: boolean;
  hasChange: boolean;
};

function cellHasChange(student: ImportPreviewStudent, isNew: boolean): boolean {
  if (isNew) return true; // Every row in a new column is a change.
  const oldValue = String(student.oldValue ?? "").trim();
  const newValue = String(student.newValue ?? "").trim();
  return newValue !== "" && oldValue !== newValue;
}

/**
 * Builds the preview table. Matches CSV rows to roster students by the private profile id the
 * import writes to, never by the identifier text, so `00123` matches the student with SID 123
 * and `Alice@Example.com` matches `alice@example.com`, exactly as {@link buildScoreUpdates} does.
 *
 * Returns one line per roster student whose identifier is known or who is in the CSV, then one
 * line per CSV row whose profile isn't on the roster (unresolved rows, and resolved profiles that
 * aren't listed, such as a dropped student).
 *
 * @param columns preview columns. Their `students` arrays must come from the same
 *   {@link resolveStudentRows} result, so index i is the same CSV row in every column.
 */
export function buildPreviewRows<S extends ImportPreviewStudent, R>(
  roster: readonly PreviewRosterStudent<R>[],
  columns: readonly { isNew: boolean; students: readonly S[] }[]
): PreviewRow<S, R>[] {
  const rowCount = columns[0]?.students.length ?? 0;
  if (columns.some((c) => c.students.length !== rowCount)) {
    throw new Error("Every preview column must list the same CSV rows.");
  }
  const cellsAt = (i: number): S[] => columns.map((c) => c.students[i]);
  const toRow = (identifier: string, rosterEntry: R | null, cells: (S | null)[]): PreviewRow<S, R> => ({
    identifier,
    roster: rosterEntry,
    cells,
    inImport: cells.some((c) => c !== null),
    hasChange: cells.some((c, colIdx) => c !== null && cellHasChange(c, columns[colIdx].isNew))
  });

  // CSV row index for each resolved profile. resolveStudentRows keeps one row per profile.
  const importIndexByProfile = new Map<string, number>();
  for (let i = 0; i < rowCount; i++) {
    const profileId = columns[0].students[i].privateProfileId;
    if (profileId) importIndexByProfile.set(profileId, i);
  }

  const rows: PreviewRow<S, R>[] = [];
  const listed = new Set<string>();
  for (const student of roster) {
    listed.add(student.privateProfileId);
    const importIdx = importIndexByProfile.get(student.privateProfileId);
    const cells: (S | null)[] = importIdx === undefined ? columns.map(() => null) : cellsAt(importIdx);
    const identifier =
      student.identifier ?? (importIdx === undefined ? null : columns[0].students[importIdx].identifier);
    if (identifier === null) continue;
    rows.push(toRow(identifier, student.entry, cells));
  }
  for (let i = 0; i < rowCount; i++) {
    const { identifier, privateProfileId } = columns[0].students[i];
    if (privateProfileId && listed.has(privateProfileId)) continue;
    rows.push(toRow(identifier, null, cellsAt(i)));
  }
  return rows;
}

/** What happened to the columns an import created, after it failed. */
export type RollbackOutcome =
  /** The import created no columns, so there was nothing to remove. */
  | { status: "nothing-created" }
  /** Every created column was removed. */
  | { status: "rolled-back" }
  /** Some created columns could not be removed and are still in the gradebook. */
  | { status: "partially-rolled-back"; failures: { columnId: number; error: unknown }[] }
  /**
   * The scores RPC reported an error, but the new columns hold imported scores, so the RPC
   * committed (for example, the response was lost to a timeout). The columns were kept.
   */
  | { status: "kept-scores-committed"; committedScores: number }
  /** Checking whether the RPC committed failed too, so the columns were kept to be safe. */
  | { status: "kept-unverified"; reconcileError: unknown };

/** Thrown when an import fails. `rollback` says what happened to the columns it created. */
export class ColumnImportError extends Error {
  constructor(
    readonly cause: unknown,
    readonly createdColumnIds: number[],
    readonly rollback: RollbackOutcome
  ) {
    super(ColumnImportError.describe(cause, createdColumnIds, rollback));
    this.name = "ColumnImportError";
  }

  /** True when the import may have saved scores, so the instructor must check the gradebook. */
  get outcomeUnknown(): boolean {
    return this.rollback.status === "kept-scores-committed" || this.rollback.status === "kept-unverified";
  }

  private static describe(cause: unknown, createdColumnIds: number[], rollback: RollbackOutcome): string {
    const reason = errorText(cause);
    const ids = createdColumnIds.map((id) => `#${id}`).join(", ");
    switch (rollback.status) {
      case "nothing-created":
        return reason;
      case "rolled-back":
        return `${reason} The ${createdColumnIds.length} new column(s) created by this import were removed, so you can try again.`;
      case "partially-rolled-back": {
        const left = rollback.failures.map((f) => `#${f.columnId} (${errorText(f.error)})`).join(", ");
        return `${reason} Some new columns created by this import could not be removed and are still in the gradebook: ${left}. Delete them before you import again, or they will be duplicated.`;
      }
      case "kept-scores-committed":
        return `${reason} The server saved ${rollback.committedScores} score(s) in the new column(s) ${ids} anyway, so the import probably finished. The columns were kept. Refresh the page and check the imported columns before you import again.`;
      case "kept-unverified":
        return `${reason} Could not check whether the scores were saved (${errorText(rollback.reconcileError)}), so the new column(s) ${ids} were kept. Refresh the page and check them. If they are empty, delete them before you import again.`;
    }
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
 * Creates the new columns, then runs the rest of the import. If creating a later column fails,
 * the columns created so far are deleted. If `importScores` fails, the outcome can be unknown: a
 * lost response or a gateway timeout returns an error after PostgreSQL has committed. So before
 * deleting anything, `countCommittedScores` asks the database how many imported scores the new
 * columns hold. The columns are deleted only when it answers zero. When it finds scores, or the
 * check fails, they are kept. Either way the error is rethrown as a {@link ColumnImportError}.
 * Columns that existed before the call are never passed to `deleteColumn`.
 *
 * If the RPC committed but wrote no scores to the new columns (every new cell was blank), the
 * columns are empty and deleting them loses nothing; a retry recreates them and rewrites the
 * same values to the existing columns.
 *
 * @param newColumns the columns to create, in order.
 * @param createColumn inserts one column and returns its id.
 * @param importScores runs the rest of the import, given the id created for each new column.
 * @param countCommittedScores counts the cells in the given columns with a non-null score or
 *   score override. Should throw when the count can't be read.
 * @param deleteColumn removes one created column (and its cells). Should throw when it fails.
 */
export async function importColumnsWithRollback<C, R>({
  newColumns,
  createColumn,
  importScores,
  countCommittedScores,
  deleteColumn
}: {
  newColumns: readonly C[];
  createColumn: (column: C) => Promise<number>;
  importScores: (createdIds: ReadonlyMap<C, number>) => Promise<R>;
  countCommittedScores: (columnIds: readonly number[]) => Promise<number>;
  deleteColumn: (columnId: number) => Promise<void>;
}): Promise<R> {
  const createdIds = new Map<C, number>();
  let scoresAttempted = false;
  try {
    for (const column of newColumns) {
      createdIds.set(column, await createColumn(column));
    }
    scoresAttempted = true;
    return await importScores(createdIds);
  } catch (error) {
    const created = Array.from(createdIds.values());
    if (created.length === 0) {
      throw new ColumnImportError(error, created, { status: "nothing-created" });
    }
    if (scoresAttempted) {
      let committedScores: number;
      try {
        committedScores = await countCommittedScores(created);
      } catch (reconcileError) {
        throw new ColumnImportError(error, created, { status: "kept-unverified", reconcileError });
      }
      if (committedScores > 0) {
        throw new ColumnImportError(error, created, { status: "kept-scores-committed", committedScores });
      }
    }
    const failures: { columnId: number; error: unknown }[] = [];
    for (const columnId of [...created].reverse()) {
      try {
        await deleteColumn(columnId);
      } catch (deleteError) {
        failures.push({ columnId, error: deleteError });
      }
    }
    throw new ColumnImportError(
      error,
      created,
      failures.length === 0 ? { status: "rolled-back" } : { status: "partially-rolled-back", failures }
    );
  }
}
