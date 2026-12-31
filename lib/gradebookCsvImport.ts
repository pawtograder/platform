/**
 * Pure helpers for the gradebook "Import Columns" dialog
 * (app/course/[course_id]/manage/gradebook/importGradebookColumn.tsx).
 *
 * The preview and the confirmed import both read the rows and normalized cell decisions these
 * helpers return, so they can't disagree about which CSV row a student's grade comes from (#979),
 * which active student an identifier targets, or whether a cell changes a grade. Column creation,
 * existing CSV column provenance updates, and score writes run in a single server-side Postgres
 * transaction (`import_gradebook_columns_and_scores`), so any confirmed database error rolls back
 * everything atomically (#1393).
 */

/**
 * Parses a student ID cell. The trimmed text must be all digits, so `00123` is 123 but `123abc`,
 * `12.5` and `1e3` are not IDs (`parseInt("123abc")` would return 123 and overwrite that
 * student's grade). Returns null for anything that isn't a positive safe integer.
 */
export function parseStudentSid(identifier: string): number | null {
  const trimmed = identifier.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const sid = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(sid) && sid > 0 ? sid : null;
}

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

/** A single roster enrollment used to pre-index active student lookups. */
export type RosterLookupEntry = {
  privateProfileId: string;
  role: string;
  disabled: boolean;
  email: string | null | undefined;
  sisUserId: number | null | undefined;
  name?: string | null;
};

/** Result of resolving a CSV identifier against the active student-only roster index. */
export type RosterResolution =
  | { status: "matched"; privateProfileId: string }
  | { status: "unmatched" }
  | { status: "ambiguous"; matchedProfileIds: string[]; matchedNames: string[] };

/** Pre-indexed lookup tables for active students only. */
export type StudentRosterIndex = {
  byEmail: ReadonlyMap<string, readonly RosterLookupEntry[]>;
  bySid: ReadonlyMap<number, readonly RosterLookupEntry[]>;
  resolve: (identifier: string, idType: "email" | "sid") => RosterResolution;
};

/**
 * Pre-indexes active student enrollments (`role === "student"` and `!disabled`) once so every CSV
 * row resolves in O(1) without picking disabled enrollments or staff roles. When more than one
 * active student shares an email or numeric SID, `resolve` returns `"ambiguous"` so the row is
 * flagged and excluded instead of silently targeting the first enrollment.
 */
export function buildStudentRosterIndex(entries: readonly RosterLookupEntry[]): StudentRosterIndex {
  const byEmail = new Map<string, RosterLookupEntry[]>();
  const bySid = new Map<number, RosterLookupEntry[]>();

  const addUnique = <K>(map: Map<K, RosterLookupEntry[]>, key: K, entry: RosterLookupEntry) => {
    const existing = map.get(key);
    if (!existing) {
      map.set(key, [entry]);
      return;
    }
    if (!existing.some((e) => e.privateProfileId === entry.privateProfileId)) {
      existing.push(entry);
    }
  };

  for (const entry of entries) {
    if (entry.role !== "student" || entry.disabled) continue;

    if (entry.email) {
      const normalizedEmail = entry.email.trim().toLowerCase();
      if (normalizedEmail !== "") {
        addUnique(byEmail, normalizedEmail, entry);
      }
    }

    if (entry.sisUserId != null && Number.isSafeInteger(entry.sisUserId) && entry.sisUserId > 0) {
      addUnique(bySid, entry.sisUserId, entry);
    }
  }

  const toResolution = (matches: readonly RosterLookupEntry[] | undefined): RosterResolution => {
    if (!matches || matches.length === 0) return { status: "unmatched" };
    if (matches.length === 1) return { status: "matched", privateProfileId: matches[0].privateProfileId };
    return {
      status: "ambiguous",
      matchedProfileIds: matches.map((m) => m.privateProfileId),
      matchedNames: matches.map((m) => m.name?.trim() || m.email?.trim() || m.privateProfileId)
    };
  };

  const resolve = (identifier: string, idType: "email" | "sid"): RosterResolution => {
    if (idType === "email") {
      const normalized = identifier.trim().toLowerCase();
      if (normalized === "") return { status: "unmatched" };
      return toResolution(byEmail.get(normalized));
    }
    const sid = parseStudentSid(identifier);
    if (sid === null) return { status: "unmatched" };
    return toResolution(bySid.get(sid));
  };

  return { byEmail, bySid, resolve };
}

/** Ambiguous identifier details for a CSV row that matched multiple active students. */
export type AmbiguousMatchInfo = {
  matchedProfileIds: string[];
  matchedNames: string[];
};

/**
 * One CSV data row chosen for a student. `rowNumber` is the row in the file (1-based), as passed
 * to {@link resolveStudentRows}.
 */
export type ResolvedImportRow = {
  identifier: string;
  privateProfileId: string | null;
  row: string[];
  rowNumber: number;
  ambiguous?: AmbiguousMatchInfo;
};

/**
 * An identifier that appears on more than one CSV row. For `"matched"` students, the last row is
 * imported; `"ambiguous"` and `"unmatched"` duplicates are excluded from import.
 */
export type DuplicateStudentRows = {
  identifier: string;
  rowNumbers: number[];
  usedRowNumber: number;
  status: "matched" | "unmatched" | "ambiguous";
};

/** An identifier in the CSV that matches multiple active students and is excluded from import. */
export type AmbiguousStudentMatch = {
  identifier: string;
  rowNumbers: number[];
  matchedProfileIds: string[];
  matchedNames: string[];
};

export type ResolvedImportRows = {
  rows: ResolvedImportRow[];
  duplicates: DuplicateStudentRows[];
  ambiguous: AmbiguousStudentMatch[];
};

function normalizeResolution(result: string | null | RosterResolution): RosterResolution {
  if (result === null) return { status: "unmatched" };
  if (typeof result === "string") return { status: "matched", privateProfileId: result };
  return result;
}

/**
 * Picks one CSV row per student. When a student appears on several rows, the LAST row wins for
 * every column, and the student is reported in `duplicates`. The last row is the one
 * `import_gradebook_scores` kept before this helper existed, and a later row is usually a
 * correction.
 *
 * Rows are the same student when they resolve to the same private profile, or, for rows that
 * match no single student on the roster, when their normalized identifiers are equal (emails
 * compare case-insensitively; valid numeric SIDs compare by numeric value). Rows that resolve to
 * multiple active students (`status === "ambiguous"`) get `privateProfileId: null` so they are
 * excluded from import, and are reported in `ambiguous`. Rows with an empty identifier are kept
 * as they are and never count as duplicates. The result keeps the order in which each student
 * first appears.
 *
 * @param dataRows CSV rows without the header, already trimmed.
 * @param idCol index of the student identifier column.
 * @param idType how identifiers are compared when they don't resolve to a single profile.
 * @param resolveStudent maps an identifier to a private profile id, null, or a {@link RosterResolution}.
 * @param rowNumbers the 1-based file row of each data row (see {@link numberCsvRows}). Without
 *   it, rows are numbered as if the header were row 1 and the file had no blank rows.
 */
export function resolveStudentRows(
  dataRows: readonly string[][],
  idCol: number,
  idType: "email" | "sid",
  resolveStudent: (identifier: string) => string | null | RosterResolution,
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
    const resolution =
      identifier === "" ? ({ status: "unmatched" } as const) : normalizeResolution(resolveStudent(identifier));
    const resolved: ResolvedImportRow = {
      identifier,
      privateProfileId: resolution.status === "matched" ? resolution.privateProfileId : null,
      row,
      rowNumber: rowNumbers ? rowNumbers[idx] : idx + 2,
      ...(resolution.status === "ambiguous"
        ? {
            ambiguous: {
              matchedProfileIds: resolution.matchedProfileIds,
              matchedNames: resolution.matchedNames
            }
          }
        : {})
    };
    if (identifier === "") {
      order.push(resolved);
      return;
    }
    let key: string;
    if (resolved.privateProfileId) {
      key = `profile:${resolved.privateProfileId}`;
    } else if (idType === "email") {
      key = `identifier:${identifier.toLowerCase()}`;
    } else {
      const parsedSid = parseStudentSid(identifier);
      key = parsedSid !== null ? `sid:${parsedSid}` : `identifier:${identifier}`;
    }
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
  const ambiguous: AmbiguousStudentMatch[] = [];
  for (const entry of order) {
    if (typeof entry !== "string") {
      rows.push(entry);
      continue;
    }
    const group = groups.get(entry)!;
    rows.push(group.last);
    if (group.rowNumbers.length > 1) {
      const status: DuplicateStudentRows["status"] = group.last.privateProfileId
        ? "matched"
        : group.last.ambiguous
          ? "ambiguous"
          : "unmatched";
      duplicates.push({
        identifier: group.first.identifier,
        rowNumbers: group.rowNumbers,
        usedRowNumber: group.last.rowNumber,
        status
      });
    }
    if (group.last.ambiguous) {
      ambiguous.push({
        identifier: group.first.identifier,
        rowNumbers: group.rowNumbers,
        matchedProfileIds: group.last.ambiguous.matchedProfileIds,
        matchedNames: group.last.ambiguous.matchedNames
      });
    }
  }
  return { rows, duplicates, ambiguous };
}

/** Parsed representation of a raw grade cell value. */
export type ParsedGradeScore =
  | { status: "empty" }
  | { status: "valid"; score: number }
  | { status: "invalid"; reason: "non-finite" | "non-numeric"; raw: string };

/**
 * Parses a raw score cell value, requiring a finite number (`Number.isFinite`).
 *
 * Non-finite numeric inputs (`1e309`, `-1e309`, `Infinity`, `-Infinity`, `NaN`) are rejected with
 * `reason: "non-finite"` rather than passing `Infinity` through (which `JSON.stringify` would
 * silently turn into `null` and erase an existing grade). Non-numeric text like `"EX"` or `"N/A"`
 * is rejected with `reason: "non-numeric"`.
 */
export function parseGradeScore(value: string | number | null | undefined): ParsedGradeScore {
  if (value === null || value === undefined) return { status: "empty" };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { status: "invalid", reason: "non-finite", raw: String(value) };
    }
    return { status: "valid", score: value === 0 ? 0 : value };
  }
  const trimmed = value.trim();
  if (trimmed === "") return { status: "empty" };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    const isNonFiniteLiteral = !Number.isNaN(parsed) || trimmed.toLowerCase() === "nan";
    return {
      status: "invalid",
      reason: isNonFiniteLiteral ? "non-finite" : "non-numeric",
      raw: trimmed
    };
  }
  return { status: "valid", score: parsed === 0 ? 0 : parsed };
}

/**
 * Single normalized score decision shared by the preview UI (`hasChange`, cell rendering) and the
 * RPC payload builder (`buildScoreUpdates`, `buildAtomicImportPayload`), so preview and import
 * can never disagree.
 */
export type CellScoreDecision =
  | { kind: "change"; oldScore: number | null; numericValue: number }
  | { kind: "unchanged"; oldScore: number | null; numericValue: number | null; preserved: boolean }
  | {
      kind: "invalid";
      reason: "non-finite" | "non-numeric";
      rawValue: string;
      oldScore: number | null;
      preserved: boolean;
    };

/**
 * Resolves what importing `rawNewValue` over `currentValue` will actually do:
 * - `"change"`: writes `numericValue` (a finite number distinct from `oldScore`).
 * - `"unchanged"`: writes nothing (either blank, preserving `oldScore`, or numerically equal to
 *   `oldScore` such as `"85.0"` over `85`).
 * - `"invalid"`: writes nothing (`reason: "non-finite"` for `1e309`/`Infinity`/`NaN`, or
 *   `reason: "non-numeric"` for `"EX"`/`"abc"`), preserving any existing `oldScore`.
 */
export function resolveCellScoreDecision(
  rawNewValue: string | number | null | undefined,
  currentValue: string | number | null | undefined,
  isNewColumn = false
): CellScoreDecision {
  const oldParsed = isNewColumn ? ({ status: "empty" } as const) : parseGradeScore(currentValue);
  const oldScore = oldParsed.status === "valid" ? oldParsed.score : null;
  const newParsed = parseGradeScore(rawNewValue);

  if (newParsed.status === "empty") {
    return {
      kind: "unchanged",
      oldScore,
      numericValue: oldScore,
      preserved: oldScore !== null
    };
  }

  if (newParsed.status === "invalid") {
    return {
      kind: "invalid",
      reason: newParsed.reason,
      rawValue: newParsed.raw,
      oldScore,
      preserved: oldScore !== null
    };
  }

  if (newParsed.score === oldScore) {
    return {
      kind: "unchanged",
      oldScore,
      numericValue: newParsed.score,
      preserved: false
    };
  }

  return {
    kind: "change",
    oldScore,
    numericValue: newParsed.score
  };
}

/** One student's values in one preview column. */
export type ImportPreviewStudent = {
  identifier: string;
  privateProfileId: string | null;
  oldValue: string | number | null;
  newValue: string | number | null;
  rowNumber?: number;
  ambiguous?: AmbiguousMatchInfo;
};

export type ScoreUpdate = {
  gradebook_column_id: number;
  entries: { student_id: string; score: number }[];
};

/** An invalid score cell encountered for a matched student during CSV import. */
export type InvalidScoreCell = {
  identifier: string;
  columnName: string;
  rawValue: string;
  reason: "non-finite" | "non-numeric";
  rowNumber?: number;
  preservedOldScore: number | null;
};

/**
 * Collects all invalid score cells (`non-finite` and `non-numeric`) for matched students across
 * preview columns so the UI can visibly flag rejected values (especially non-finite overflows like
 * `1e309` or `Infinity`).
 */
export function collectInvalidScoreCells(
  columns: readonly { name: string; isNew: boolean; students: readonly ImportPreviewStudent[] }[]
): InvalidScoreCell[] {
  const invalid: InvalidScoreCell[] = [];
  for (const col of columns) {
    for (const s of col.students) {
      if (!s.privateProfileId) continue;
      const decision = resolveCellScoreDecision(s.newValue, s.oldValue, col.isNew);
      if (decision.kind === "invalid") {
        invalid.push({
          identifier: s.identifier,
          columnName: col.name,
          rawValue: decision.rawValue,
          reason: decision.reason,
          rowNumber: s.rowNumber,
          preservedOldScore: decision.oldScore
        });
      }
    }
  }
  return invalid;
}

/**
 * Builds the `p_updates` payload for `import_gradebook_scores` from the preview columns, using
 * {@link resolveCellScoreDecision} so the import sends the exact changes the preview showed.
 * Skips unmatched/ambiguous students, no-op/equivalent updates, invalid/non-finite cells, and
 * blank cells over an existing grade (counted in `preservedGradesCount`).
 *
 * @param columns each preview column with the id it will write to (null skips the column).
 */
export function buildScoreUpdates(
  columns: readonly {
    columnId: number | null | undefined;
    isNew?: boolean;
    students: readonly ImportPreviewStudent[];
  }[]
): { updates: ScoreUpdate[]; preservedGradesCount: number; nonFiniteRejectedCount: number } {
  let preservedGradesCount = 0;
  let nonFiniteRejectedCount = 0;
  const updates: ScoreUpdate[] = [];
  for (const { columnId, isNew = false, students } of columns) {
    if (!columnId) continue;
    const entries: ScoreUpdate["entries"] = [];
    for (const s of students) {
      if (!s.privateProfileId) continue;
      const decision = resolveCellScoreDecision(s.newValue, s.oldValue, isNew);
      if (decision.kind === "change") {
        entries.push({ student_id: s.privateProfileId, score: decision.numericValue });
      } else {
        if (decision.preserved) preservedGradesCount++;
        if (decision.kind === "invalid" && decision.reason === "non-finite") nonFiniteRejectedCount++;
      }
    }
    if (entries.length > 0) updates.push({ gradebook_column_id: columnId, entries });
  }
  return { updates, preservedGradesCount, nonFiniteRejectedCount };
}

/** Metadata recorded in `gradebook_columns.external_data` for CSV-imported columns. */
export type CsvColumnExternalData = {
  source: "csv";
  fileName: string | null;
  date: string;
  creator: string;
};

/** New-column payload element for `import_gradebook_columns_and_scores`. */
export type AtomicNewColumnPayload = {
  name: string;
  slug: string;
  max_score: number;
  external_data: CsvColumnExternalData;
  entries: { student_id: string; score: number }[];
};

/** Existing-column metadata update element for `import_gradebook_columns_and_scores`. */
export type AtomicMetadataUpdatePayload = {
  gradebook_column_id: number;
  external_data: CsvColumnExternalData;
};

/** Complete atomic RPC payload built from preview columns. */
export type AtomicImportPayload = {
  newColumns: AtomicNewColumnPayload[];
  metadataUpdates: AtomicMetadataUpdatePayload[];
  scoreUpdates: ScoreUpdate[];
  preservedGradesCount: number;
  nonFiniteRejectedCount: number;
  existingTouchedColumnIds: number[];
};

export function isCsvExternalData(externalData: unknown): boolean {
  return (
    externalData !== null &&
    typeof externalData === "object" &&
    "source" in externalData &&
    (externalData as { source?: unknown }).source === "csv"
  );
}

export function makeGradebookColumnSlug(name: string, randomSuffix: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return `${base || "column"}-${randomSuffix}`;
}

/**
 * Builds the single-transaction payload for `import_gradebook_columns_and_scores`, combining new
 * columns (with their initial score entries), existing CSV-imported column `external_data`
 * metadata updates, and existing column score updates using {@link resolveCellScoreDecision}.
 */
export function buildAtomicImportPayload({
  columns,
  fileName,
  creatorProfileId,
  timestampIso,
  generateSlug
}: {
  columns: readonly {
    name: string;
    isNew: boolean;
    existingCol: { id: number; external_data: unknown } | null;
    maxScore?: number;
    students: readonly ImportPreviewStudent[];
  }[];
  fileName: string | null | undefined;
  creatorProfileId: string;
  timestampIso: string;
  generateSlug: (name: string) => string;
}): AtomicImportPayload {
  const newColumns: AtomicNewColumnPayload[] = [];
  const metadataUpdates: AtomicMetadataUpdatePayload[] = [];
  const scoreUpdates: ScoreUpdate[] = [];
  const existingTouchedSet = new Set<number>();
  let preservedGradesCount = 0;
  let nonFiniteRejectedCount = 0;

  const externalData: CsvColumnExternalData = {
    source: "csv",
    fileName: fileName ?? null,
    date: timestampIso,
    creator: creatorProfileId
  };

  for (const col of columns) {
    const entries: { student_id: string; score: number }[] = [];
    for (const s of col.students) {
      if (!s.privateProfileId) continue;
      const decision = resolveCellScoreDecision(s.newValue, s.oldValue, col.isNew);
      if (decision.kind === "change") {
        entries.push({ student_id: s.privateProfileId, score: decision.numericValue });
      } else {
        if (decision.preserved) preservedGradesCount++;
        if (decision.kind === "invalid" && decision.reason === "non-finite") nonFiniteRejectedCount++;
      }
    }

    if (col.isNew) {
      const maxScore = col.maxScore === undefined ? 100 : col.maxScore;
      if (!Number.isFinite(maxScore) || maxScore < 0) {
        throw new Error(`Max score for "${col.name}" must be a finite non-negative number.`);
      }
      newColumns.push({
        name: col.name,
        slug: generateSlug(col.name),
        max_score: maxScore,
        external_data: externalData,
        entries
      });
    } else if (col.existingCol) {
      if (entries.length > 0) {
        scoreUpdates.push({ gradebook_column_id: col.existingCol.id, entries });
        existingTouchedSet.add(col.existingCol.id);
      }
      if (isCsvExternalData(col.existingCol.external_data)) {
        metadataUpdates.push({
          gradebook_column_id: col.existingCol.id,
          external_data: externalData
        });
        existingTouchedSet.add(col.existingCol.id);
      }
    }
  }

  return {
    newColumns,
    metadataUpdates,
    scoreUpdates,
    preservedGradesCount,
    nonFiniteRejectedCount,
    existingTouchedColumnIds: Array.from(existingTouchedSet)
  };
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
  /** The roster student this line is for, or null for a CSV row that matches no single listed student. */
  roster: R | null;
  /** This line's value in each preview column, in column order. Null where the CSV has none. */
  cells: (S | null)[];
  inImport: boolean;
  hasChange: boolean;
  ambiguous?: AmbiguousMatchInfo;
};

function cellHasChange(student: ImportPreviewStudent, isNew: boolean): boolean {
  if (!student.privateProfileId) return false;
  return resolveCellScoreDecision(student.newValue, student.oldValue, isNew).kind === "change";
}

/**
 * Builds the preview table. Matches CSV rows to roster students by the private profile id the
 * import writes to, never by the identifier text, so `00123` matches the student with SID 123
 * and `Alice@Example.com` matches `alice@example.com`, exactly as {@link buildScoreUpdates} does.
 * `hasChange` uses {@link resolveCellScoreDecision}, so a row is flagged as changed if and only if
 * at least one cell will actually write a score in the RPC payload.
 *
 * Returns one line per roster student whose identifier is known or who is in the CSV, then one
 * line per CSV row whose profile isn't on the roster (unresolved rows, ambiguous rows, and
 * resolved profiles that aren't listed, such as a dropped student).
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
  const toRow = (
    identifier: string,
    rosterEntry: R | null,
    cells: (S | null)[],
    ambiguous?: AmbiguousMatchInfo
  ): PreviewRow<S, R> => ({
    identifier,
    roster: rosterEntry,
    cells,
    inImport: cells.some((c) => c !== null),
    hasChange: cells.some((c, colIdx) => c !== null && cellHasChange(c, columns[colIdx].isNew)),
    ...(ambiguous ? { ambiguous } : {})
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
    const { identifier, privateProfileId, ambiguous } = columns[0].students[i];
    if (privateProfileId && listed.has(privateProfileId)) continue;
    rows.push(toRow(identifier, null, cellsAt(i), ambiguous));
  }
  return rows;
}

/**
 * A PostgreSQL SQLSTATE: a 5-character code whose class (first two characters) is one PostgreSQL
 * defines. Classes are a digit followed by a digit or letter, or one of F0, HV, P0, XX. This keeps
 * out 5-letter OS error codes such as `EPIPE` that a failed fetch can carry.
 */
const SQLSTATE = /^(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/;
const POSTGREST_CODE = /^PGRST\d{3}$/;

/**
 * True when `error` is an error response from PostgREST or PostgreSQL, which means the request's
 * transaction has ended and rolled back. A network error, a timeout, or a 502/503/504 from the
 * gateway has no such code (supabase-js reports a failed fetch with an empty or OS-level `code`),
 * and the server may still be running, or may have committed, the request.
 *
 * Connection-exception codes (SQLSTATE class 08) and PGRST001 (internal database connection
 * error) count as ambiguous, because a connection can drop while a COMMIT is in flight.
 */
export function isConfirmedServerError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const { code } = error as { code: unknown };
  if (typeof code !== "string") return false;
  if (POSTGREST_CODE.test(code)) return code !== "PGRST001";
  return SQLSTATE.test(code) && !code.startsWith("08");
}

/** An Error that keeps the PostgREST/PostgreSQL `code`, so {@link isConfirmedServerError} can read it. */
export class SupabaseRequestError extends Error {
  readonly code: string | undefined;
  constructor(error: { message: string; code?: string | null }) {
    super(error.message);
    this.name = "SupabaseRequestError";
    this.code = error.code ?? undefined;
  }
}

/** Prefix used when the atomic import RPC failed without a confirmed database error. */
export const IMPORT_OUTCOME_UNKNOWN = "Import may have finished: refresh and check before retrying.";

export type AtomicImportErrorDescription = {
  outcomeUnknown: boolean;
  title: string;
  description: string;
};

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

/**
 * Formats an error returned by the atomic `import_gradebook_columns_and_scores` RPC.
 *
 * - Confirmed database/PostgREST error: PostgreSQL rolled back the entire transaction atomically,
 *   so no columns, metadata, or scores changed and the instructor can safely retry.
 * - Ambiguous error (timeout, lost connection, 502/503/504): the transaction may still be running
 *   or may have committed, so the instructor must refresh and check before retrying.
 */
export function describeAtomicImportError(error: unknown): AtomicImportErrorDescription {
  const reason = errorText(error);
  if (isConfirmedServerError(error)) {
    return {
      outcomeUnknown: false,
      title: "Import failed",
      description: `${reason} No columns or scores were changed, so you can try again.`
    };
  }
  return {
    outcomeUnknown: true,
    title: "Import may have finished: refresh and check",
    description: `${IMPORT_OUTCOME_UNKNOWN} (${reason})`
  };
}
