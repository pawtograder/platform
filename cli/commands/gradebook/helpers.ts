/**
 * Shared helpers for `pawtograder gradebook` subcommands.
 *
 * Includes:
 *   - Common yargs option builders (`--class`, `--yes/--confirm`, `--wait`)
 *   - Confirmation guard for destructive / irreversible mutations
 *   - CSV escaping for streaming export
 *   - CSV / JSON / NDJSON bulk import parser & roster/column mapper
 *   - Chunked bulk cell writer with transient retry
 *   - Async recalculation waiter (`waitForRecalc`)
 */

import { randomBytes, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { Argv } from "yargs";
import { parse as parseCsv } from "csv-parse/sync";
import * as YAML from "yaml";
import { apiCall } from "@/cli/utils/api";
import { CLIError, logger } from "@/cli/utils/logger";
import { withTransientRetry } from "@/cli/utils/transientRetry";

export const DEFAULT_IMPORT_CHUNK_SIZE = 1000;
export const MAX_IMPORT_CHUNK_SIZE = 2500;

export function addClassOption<T>(yargs: Argv<T>) {
  return yargs.option("class", {
    alias: "c",
    describe: "Class ID, slug, or name",
    type: "string",
    demandOption: true
  });
}

export function addConfirmOption<T>(yargs: Argv<T>) {
  return yargs.option("yes", {
    alias: ["y", "confirm"],
    describe: "Confirm destructive or irreversible changes without a dry run",
    type: "boolean",
    default: false
  });
}

export function addWaitOptions<T>(yargs: Argv<T>) {
  return yargs
    .option("wait", {
      describe: "Wait for asynchronous gradebook recalculations to settle before exiting",
      type: "boolean",
      default: false
    })
    .option("wait-timeout", {
      describe: "Max seconds to wait for recalculations when --wait is set",
      type: "number",
      default: 180
    });
}

/**
 * Guard destructive/irreversible actions: require `--yes` (or `--confirm`) when not `--dry-run`.
 */
export function requireConfirmation(args: { dryRun?: boolean; yes?: boolean }, actionDescription: string): void {
  if (args.dryRun) return;
  if (!args.yes) {
    throw new CLIError(
      `Refusing to ${actionDescription} without confirmation. Preview with --dry-run or pass --yes / --confirm to proceed.`
    );
  }
}

/**
 * Accepts repeated flags, space-separated args, or comma-separated strings and flattens them.
 */
export function parseListArg(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of arr) {
    for (const part of String(item).split(",")) {
      const trimmed = part.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

/**
 * Read an expression either inline (`--score-expression`) or from a file (`--score-expression-file`).
 */
export function readInlineOrFile(
  inlineValue: string | undefined,
  filePath: string | undefined,
  label: string
): string | undefined {
  if (inlineValue !== undefined && filePath !== undefined) {
    throw new CLIError(`Pass either --${label} or --${label}-file, not both.`);
  }
  if (filePath !== undefined) {
    if (!fs.existsSync(filePath)) {
      throw new CLIError(`${label} file not found: ${filePath}`);
    }
    return fs.readFileSync(filePath, "utf-8");
  }
  return inlineValue;
}

/**
 * RFC 4180 CSV field escaper for streaming gradebook exports.
 */
export function escapeCsvField(value: unknown): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (str.includes('"') || str.includes(",") || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatCsvRow(fields: unknown[]): string {
  return fields.map(escapeCsvField).join(",");
}

/** A unique temporary path in the same directory as `outputPath`, so the final rename is atomic. */
export function exportTempPath(outputPath: string): string {
  const dir = path.dirname(outputPath);
  const base = path.basename(outputPath);
  return path.join(dir, `.${base}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
}

/**
 * Slugify a human column name when auto-creating missing columns during CSV import.
 */
export function slugifyColumnName(name: string, takenSlugs: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "column";
  let candidate = base;
  let suffix = 2;
  while (takenSlugs.has(candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  takenSlugs.add(candidate);
  return candidate;
}

export interface RosterEntry {
  student_id: string;
  name: string | null;
  email: string | null;
  sid: number | null;
  disabled: boolean;
}

export interface ExistingColumnMeta {
  id: number;
  slug: string;
  name: string;
  max_score: number | null;
  is_calculated: boolean;
}

export interface BulkCellUpdatePayload {
  gradebook_column_id: number;
  student_id: string;
  auto_route_score?: boolean;
  score?: number | null;
  score_override?: number | null;
  score_override_note?: string | null;
  is_missing?: boolean;
  is_excused?: boolean;
  is_droppable?: boolean;
  released?: boolean;
  /** Values the planner saw; the server refuses the write (conflict) if any no longer match. */
  expected?: BulkCellValues;
  /** Write only if the cell is still flagged missing when the update runs. */
  only_if_missing?: boolean;
}

export interface ParsedImportPlan {
  updates: BulkCellUpdatePayload[];
  /** Columns referenced in CSV that do not exist yet (when createMissingColumns is true). */
  columnsToCreate: Array<{ header: string; slug: string; name: string; max_score: number }>;
  /** Pending CSV cells targeting columns that will be created first. */
  pendingNewColumnCells: Array<{ slug: string; student_id: string; score: number | null; auto_route_score: boolean }>;
  unmatchedStudents: string[];
  unmappedColumns: string[];
  parseErrors: string[];
  rowsRead: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseOptionalNumber(raw: unknown, context: string, errors: string[]): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      errors.push(`${context}: non-finite number`);
      return undefined;
    }
    return raw;
  }
  const str = String(raw).trim();
  if (str === "" || str.toLowerCase() === "null") return null;
  const n = Number(str);
  if (!Number.isFinite(n)) {
    errors.push(`${context}: "${str}" is not a valid finite number`);
    return undefined;
  }
  return n;
}

function parseOptionalBoolean(raw: unknown, context: string, errors: string[]): boolean | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "boolean") return raw;
  const s = String(raw).trim().toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  errors.push(`${context}: "${String(raw)}" is not a valid boolean`);
  return undefined;
}

function buildStudentLookup(roster: RosterEntry[]) {
  const byId = new Map<string, RosterEntry>();
  const byEmail = new Map<string, RosterEntry>();
  const bySid = new Map<string, RosterEntry>();
  for (const s of roster) {
    byId.set(s.student_id.toLowerCase(), s);
    if (s.email) byEmail.set(s.email.toLowerCase(), s);
    if (s.sid !== null && s.sid !== undefined) bySid.set(String(s.sid), s);
  }
  return {
    resolve(identifier: string, idType?: "email" | "sid" | "student_id"): RosterEntry | undefined {
      const trimmed = identifier.trim();
      if (!trimmed) return undefined;
      const lower = trimmed.toLowerCase();
      if (idType === "student_id") return byId.get(lower);
      if (idType === "email") return byEmail.get(lower);
      if (idType === "sid") return bySid.get(trimmed);
      return (UUID_RE.test(trimmed) ? byId.get(lower) : undefined) ?? byEmail.get(lower) ?? bySid.get(trimmed);
    }
  };
}

/**
 * Parse `--map csv_header=column_slug` arguments into a header -> target map.
 */
export function parseColumnMappings(rawMappings: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of rawMappings) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0 || eqIdx === entry.length - 1) {
      throw new CLIError(`Invalid --map entry "${entry}". Expected format: <input_column>=<gradebook_slug_or_id>`);
    }
    map.set(entry.slice(0, eqIdx).trim(), entry.slice(eqIdx + 1).trim());
  }
  return map;
}

const IGNORED_METADATA_HEADERS = new Set([
  "name",
  "email",
  "sid",
  "sis_user_id",
  "student_id",
  "course section",
  "class_section",
  "lab section",
  "lab_section",
  "section",
  "tags"
]);

/**
 * Build bulk cell update payloads from a CSV string (tabular: one row per student, columns = gradebook columns).
 */
export function planCsvImport(
  csvText: string,
  roster: RosterEntry[],
  existingColumns: ExistingColumnMeta[],
  options: {
    idColumn?: string;
    idType?: "email" | "sid" | "student_id";
    columnMappings?: Map<string, string>;
    createMissingColumns?: boolean;
    defaultMaxScore?: number;
    skipBlank?: boolean;
  } = {}
): ParsedImportPlan {
  // Strip UTF-8 BOM if present (Pawtograder UI CSV exports include BOM)
  const cleanText = csvText.replace(/^\uFEFF/, "");
  const rows = parseCsv(cleanText, {
    skip_empty_lines: true,
    relax_column_count: true
  }) as string[][];

  if (rows.length < 2) {
    return {
      updates: [],
      columnsToCreate: [],
      pendingNewColumnCells: [],
      unmatchedStudents: [],
      unmappedColumns: [],
      parseErrors: ["CSV file must contain a header row and at least one data row."],
      rowsRead: 0
    };
  }

  const headers = rows[0]!.map((h) => h.trim());
  let idColIdx = -1;
  let idType = options.idType;

  if (options.idColumn) {
    if (/^\d+$/.test(options.idColumn)) {
      idColIdx = Number(options.idColumn);
    } else {
      idColIdx = headers.findIndex((h) => h.toLowerCase() === options.idColumn!.toLowerCase());
    }
    if (idColIdx < 0 || idColIdx >= headers.length) {
      return {
        updates: [],
        columnsToCreate: [],
        pendingNewColumnCells: [],
        unmatchedStudents: [],
        unmappedColumns: [],
        parseErrors: [`Identifier column "${options.idColumn}" not found in CSV headers: ${headers.join(", ")}`],
        rowsRead: 0
      };
    }
  } else {
    // Auto-detect identifier column: Email -> SID / SIS -> student_id
    idColIdx = headers.findIndex((h) => h.toLowerCase() === "email");
    if (idColIdx >= 0) idType = idType ?? "email";
    if (idColIdx < 0) {
      idColIdx = headers.findIndex((h) => h.toLowerCase() === "sid" || h.toLowerCase() === "sis_user_id");
      if (idColIdx >= 0) idType = idType ?? "sid";
    }
    if (idColIdx < 0) {
      idColIdx = headers.findIndex((h) => h.toLowerCase() === "student_id");
      if (idColIdx >= 0) idType = idType ?? "student_id";
    }
    if (idColIdx < 0) {
      return {
        updates: [],
        columnsToCreate: [],
        pendingNewColumnCells: [],
        unmatchedStudents: [],
        unmappedColumns: [],
        parseErrors: [
          `Could not auto-detect student identifier column (expected Email, SID, or student_id). Pass --id-column <header>.`
        ],
        rowsRead: 0
      };
    }
  }

  const colBySlug = new Map(existingColumns.map((c) => [c.slug, c]));
  const colByLowerName = new Map<string, ExistingColumnMeta[]>();
  for (const c of existingColumns) {
    const key = c.name.toLowerCase();
    const list = colByLowerName.get(key) ?? [];
    list.push(c);
    colByLowerName.set(key, list);
  }
  const colById = new Map(existingColumns.map((c) => [String(c.id), c]));
  const takenSlugs = new Set(existingColumns.map((c) => c.slug));
  const mappings = options.columnMappings ?? new Map<string, string>();
  const defaultMaxScore = options.defaultMaxScore ?? 100;

  const parseErrors: string[] = [];
  const unmappedColumns: string[] = [];
  const columnsToCreate: Array<{ header: string; slug: string; name: string; max_score: number }> = [];
  const headerTargets = new Map<number, { existing?: ExistingColumnMeta; newSlug?: string; header: string }>();

  for (let i = 0; i < headers.length; i++) {
    if (i === idColIdx) continue;
    const header = headers[i]!;
    if (!header) continue;

    const explicit = mappings.get(header);
    if (explicit !== undefined) {
      if (explicit.toLowerCase() === "ignore") continue;
      const target =
        colBySlug.get(explicit) ??
        colById.get(explicit) ??
        (colByLowerName.get(explicit.toLowerCase())?.length === 1
          ? colByLowerName.get(explicit.toLowerCase())![0]
          : undefined);
      if (!target) {
        parseErrors.push(`--map target "${explicit}" for CSV header "${header}" does not match any existing column`);
      } else {
        headerTargets.set(i, { existing: target, header });
      }
      continue;
    }

    // Skip standard metadata columns from Pawtograder CSV exports unless explicitly mapped
    if (IGNORED_METADATA_HEADERS.has(header.toLowerCase())) continue;

    const bySlug = colBySlug.get(header);
    const byName = colByLowerName.get(header.toLowerCase());
    // Exports write display names, so a header can be one column's name and another
    // column's slug. Neither reading is safe to pick silently.
    const otherByName = bySlug ? (byName ?? []).filter((c) => c.id !== bySlug.id) : [];
    if (bySlug && otherByName.length > 0) {
      parseErrors.push(
        `CSV header "${header}" is the slug of column "${bySlug.slug}" and the name of ${otherByName
          .map((c) => `column "${c.slug}"`)
          .join(", ")}; disambiguate with --map "${header}=<slug>".`
      );
      continue;
    }
    if (bySlug) {
      headerTargets.set(i, { existing: bySlug, header });
      continue;
    }
    if (byName && byName.length === 1) {
      headerTargets.set(i, { existing: byName[0]!, header });
      continue;
    }
    if (byName && byName.length > 1) {
      parseErrors.push(
        `CSV header "${header}" matches multiple gradebook columns (${byName.map((c) => c.slug).join(", ")}); disambiguate with --map "${header}=<slug>".`
      );
      continue;
    }

    if (options.createMissingColumns) {
      const slug = slugifyColumnName(header, takenSlugs);
      columnsToCreate.push({ header, slug, name: header, max_score: defaultMaxScore });
      headerTargets.set(i, { newSlug: slug, header });
    } else {
      unmappedColumns.push(header);
    }
  }

  const lookup = buildStudentLookup(roster);
  const updates: BulkCellUpdatePayload[] = [];
  const pendingNewColumnCells: Array<{
    slug: string;
    student_id: string;
    score: number | null;
    auto_route_score: boolean;
  }> = [];
  const unmatchedStudentsSet = new Set<string>();
  const skipBlank = options.skipBlank !== false;

  for (let rowIdx = 1; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx]!;
    const rawId = (row[idColIdx] ?? "").trim();
    if (!rawId) {
      // A row with grades but no identifier would otherwise vanish while the rest of the
      // import reports success. Count it as unmatched; a fully blank row is still skipped.
      const hasGrade = Array.from(headerTargets.keys()).some((colIdx) => (row[colIdx] ?? "").trim() !== "");
      if (hasGrade) unmatchedStudentsSet.add(`row ${rowIdx + 1} (no student identifier)`);
      continue;
    }

    const student = lookup.resolve(rawId, idType);
    if (!student) {
      unmatchedStudentsSet.add(rawId);
      continue;
    }

    for (const [colIdx, target] of headerTargets.entries()) {
      // A short row (fewer fields than headers) says nothing about the trailing columns; only
      // a field that is present and empty counts as blank (and clears under --clear-blanks).
      if (colIdx >= row.length) continue;
      const rawVal = (row[colIdx] ?? "").trim();
      if (rawVal === "" && skipBlank) continue;

      let parsedScore: number | null;
      if (rawVal === "" || rawVal === "-" || rawVal.toLowerCase() === "null") {
        parsedScore = null;
      } else {
        const n = Number(rawVal);
        if (!Number.isFinite(n)) {
          parseErrors.push(
            `Row ${rowIdx + 1} (${rawId}), column "${target.header}": "${rawVal}" is not a valid number`
          );
          continue;
        }
        parsedScore = n;
      }

      if (target.existing) {
        updates.push({
          gradebook_column_id: target.existing.id,
          student_id: student.student_id,
          score: parsedScore,
          auto_route_score: true
        });
      } else if (target.newSlug) {
        pendingNewColumnCells.push({
          slug: target.newSlug,
          student_id: student.student_id,
          score: parsedScore,
          auto_route_score: true
        });
      }
    }
  }

  return {
    updates,
    columnsToCreate,
    pendingNewColumnCells,
    unmatchedStudents: Array.from(unmatchedStudentsSet),
    unmappedColumns,
    parseErrors,
    rowsRead: rows.length - 1
  };
}

/**
 * Build bulk cell update payloads from JSON array or NDJSON records:
 *   { student / student_id / email / sid, column / column_slug / gradebook_column_id,
 *     score?, score_override?, score_override_note?, is_missing?, is_excused?, is_droppable?, released? }
 */
export function planStructuredImport(
  records: Array<Record<string, unknown>>,
  roster: RosterEntry[],
  existingColumns: ExistingColumnMeta[]
): ParsedImportPlan {
  const lookup = buildStudentLookup(roster);
  const colBySlug = new Map(existingColumns.map((c) => [c.slug, c]));
  const colById = new Map(existingColumns.map((c) => [c.id, c]));

  const updates: BulkCellUpdatePayload[] = [];
  const unmatchedStudentsSet = new Set<string>();
  const unmappedColumnsSet = new Set<string>();
  const parseErrors: string[] = [];

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const ctx = `Record ${i + 1}`;

    const rawStudent =
      rec.student_id ?? rec.student ?? rec.email ?? (rec.sid !== undefined ? String(rec.sid) : undefined);
    if (!rawStudent) {
      parseErrors.push(`${ctx}: missing student identifier (student_id, email, sid, or student)`);
      continue;
    }
    const idType =
      rec.student_id !== undefined
        ? "student_id"
        : rec.email !== undefined
          ? "email"
          : rec.sid !== undefined
            ? "sid"
            : undefined;
    const student = lookup.resolve(String(rawStudent), idType);
    if (!student) {
      unmatchedStudentsSet.add(String(rawStudent));
      continue;
    }

    const hasVal = (v: unknown): boolean => v !== undefined && v !== null && String(v).trim() !== "";
    const explicitId = hasVal(rec.gradebook_column_id)
      ? rec.gradebook_column_id
      : hasVal(rec.column_id)
        ? rec.column_id
        : undefined;
    const explicitSlug = hasVal(rec.column_slug) ? rec.column_slug : undefined;
    const genericCol = hasVal(rec.column) ? rec.column : undefined;
    const rawCol = explicitId ?? explicitSlug ?? genericCol;
    if (rawCol === undefined) {
      parseErrors.push(`${ctx}: missing column identifier (column, column_slug, or gradebook_column_id)`);
      continue;
    }
    let col: ExistingColumnMeta | undefined;
    if (explicitId !== undefined) {
      const idStr = String(explicitId).trim();
      const idNum = typeof explicitId === "number" ? explicitId : /^\d+$/.test(idStr) ? Number(idStr) : NaN;
      col = Number.isInteger(idNum) ? colById.get(idNum) : undefined;
    } else if (explicitSlug !== undefined) {
      col = colBySlug.get(String(explicitSlug).trim());
    } else {
      const genericStr = String(genericCol).trim();
      col =
        typeof genericCol === "number"
          ? colById.get(genericCol)
          : /^\d+$/.test(genericStr)
            ? (colById.get(Number(genericStr)) ?? colBySlug.get(genericStr))
            : colBySlug.get(genericStr);
    }

    if (!col) {
      unmappedColumnsSet.add(String(rawCol));
      continue;
    }

    const payload: BulkCellUpdatePayload = {
      gradebook_column_id: col.id,
      student_id: student.student_id
    };
    let fieldCount = 0;

    if ("score" in rec) {
      const val = parseOptionalNumber(rec.score, `${ctx}.score`, parseErrors);
      if (val !== undefined) {
        payload.score = val;
        if (!("score_override" in rec) && rec.auto_route_score !== false) {
          payload.auto_route_score = true;
        }
        fieldCount++;
      }
    }
    if ("score_override" in rec) {
      const val = parseOptionalNumber(rec.score_override, `${ctx}.score_override`, parseErrors);
      if (val !== undefined) {
        payload.score_override = val;
        fieldCount++;
      }
    }
    if ("score_override_note" in rec || "note" in rec) {
      const rawNote = "score_override_note" in rec ? rec.score_override_note : rec.note;
      payload.score_override_note = rawNote === null ? null : String(rawNote);
      fieldCount++;
    }
    if ("is_missing" in rec || "missing" in rec) {
      const val = parseOptionalBoolean(
        "is_missing" in rec ? rec.is_missing : rec.missing,
        `${ctx}.is_missing`,
        parseErrors
      );
      if (val !== undefined) {
        payload.is_missing = val;
        fieldCount++;
      }
    }
    if ("is_excused" in rec || "excused" in rec) {
      const val = parseOptionalBoolean(
        "is_excused" in rec ? rec.is_excused : rec.excused,
        `${ctx}.is_excused`,
        parseErrors
      );
      if (val !== undefined) {
        payload.is_excused = val;
        fieldCount++;
      }
    }
    if ("is_droppable" in rec || "droppable" in rec) {
      const val = parseOptionalBoolean(
        "is_droppable" in rec ? rec.is_droppable : rec.droppable,
        `${ctx}.is_droppable`,
        parseErrors
      );
      if (val !== undefined) {
        payload.is_droppable = val;
        fieldCount++;
      }
    }
    if ("released" in rec) {
      const val = parseOptionalBoolean(rec.released, `${ctx}.released`, parseErrors);
      if (val !== undefined) {
        payload.released = val;
        fieldCount++;
      }
    }

    if (fieldCount === 0) {
      parseErrors.push(`${ctx}: no mutable cell fields provided`);
      continue;
    }
    updates.push(payload);
  }

  return {
    updates,
    columnsToCreate: [],
    pendingNewColumnCells: [],
    unmatchedStudents: Array.from(unmatchedStudentsSet),
    unmappedColumns: Array.from(unmappedColumnsSet),
    parseErrors,
    rowsRead: records.length
  };
}

/** Cell fields a bulk update can write; also the fields `expected` may pin. */
export const BULK_CELL_FIELDS = [
  "score",
  "score_override",
  "score_override_note",
  "is_missing",
  "is_excused",
  "is_droppable",
  "released"
] as const;
export type BulkCellField = (typeof BULK_CELL_FIELDS)[number];
export type BulkCellValues = Partial<Record<BulkCellField, number | string | boolean | null>>;

/** A cell an update names. */
export interface BulkCellTarget {
  gradebook_column_id: number;
  student_id: string;
}

export interface BulkConflictRow {
  gradebook_column_id: number;
  student_id: string;
  /** The cell's values when the write was refused. */
  current: BulkCellValues;
}

export interface BulkChunkFailure {
  chunk: number;
  cells: number;
  /**
   * `failed`: the server rejected the chunk and nothing in it was written.
   * `uncertain`: the write may have committed, and recalculation may be pending.
   */
  status: "failed" | "uncertain";
  request_id: string | null;
  message: string;
}

export interface AggregatedBulkResult {
  total_input: number;
  matched: number;
  changed: number;
  unchanged: number;
  /** Targets with no private cell at write time; nothing was written for them. */
  not_found: number;
  /** Cells changed by someone else after this run read them; left unwritten. */
  conflicts: number;
  /** Cells skipped by only_if_missing because they were no longer missing at write time. */
  skipped_not_missing: number;
  enqueued: number;
  /** Written cells whose `released` changed; their public rows are queued by a trigger, not counted in `enqueued`. */
  released_changed: number;
  chunks: number;
  chunks_completed: number;
  /** Chunks whose retry returned the stored result of an earlier attempt that had committed. */
  replayed_chunks: number;
  preview: unknown[];
  conflict_rows: BulkConflictRow[];
  /** The first targets counted in `not_found` (servers that predate this field report only the count). */
  not_found_rows: BulkCellTarget[];
  /** At most one entry: processing stops at the first chunk that fails. */
  failures: BulkChunkFailure[];
}

export function emptyBulkResult(chunks = 0): AggregatedBulkResult {
  return {
    total_input: 0,
    matched: 0,
    changed: 0,
    unchanged: 0,
    not_found: 0,
    conflicts: 0,
    skipped_not_missing: 0,
    enqueued: 0,
    released_changed: 0,
    chunks,
    chunks_completed: 0,
    replayed_chunks: 0,
    preview: [],
    conflict_rows: [],
    not_found_rows: [],
    failures: []
  };
}

/**
 * True when some requested cells were not written, or may not have been. Unchanged cells and
 * `only_if_missing` skips are outcomes the caller asked for, so they do not count.
 */
export function bulkResultIncomplete(r: AggregatedBulkResult): boolean {
  return r.conflicts > 0 || r.not_found > 0 || r.failures.length > 0;
}

/**
 * True when recalculation may be pending. An uncertain chunk may have enqueued work that its
 * zero `enqueued` count does not show, so it counts as pending.
 */
export function bulkRecalcMayBePending(r: AggregatedBulkResult): boolean {
  return r.enqueued > 0 || r.released_changed > 0 || r.failures.some((f) => f.status === "uncertain");
}

/** Human-readable lines for conflicts, missing cells, and chunk failures (empty when the run was complete). */
export function describeBulkProblems(
  r: AggregatedBulkResult,
  describeCell?: (row: BulkCellTarget) => string
): string[] {
  const lines: string[] = [];
  const label = (row: BulkCellTarget) =>
    describeCell ? describeCell(row) : `column ${row.gradebook_column_id} / student ${row.student_id}`;
  if (r.conflicts > 0) {
    lines.push(
      `${r.conflicts} cell(s) were changed by someone else after this run read them and were NOT written. Re-run to apply your values over the new ones.`
    );
    for (const row of r.conflict_rows.slice(0, 10)) {
      const cur = row.current;
      lines.push(`  - ${label(row)}: now score=${cur.score ?? "null"}, override=${cur.score_override ?? "null"}`);
    }
    if (r.conflicts > 10) lines.push(`  ... and ${r.conflicts - 10} more (see --json output)`);
  }
  if (r.not_found > 0) {
    lines.push(
      `${r.not_found} cell(s) had no gradebook cell to update (the student or column may have been removed after this run read the roster) and were NOT written.`
    );
    for (const row of r.not_found_rows.slice(0, 10)) lines.push(`  - ${label(row)}`);
    if (r.not_found > 10) lines.push(`  ... and ${r.not_found - 10} more (see --json output)`);
  }
  for (const f of r.failures) {
    const notAttempted = r.chunks - f.chunk;
    lines.push(
      f.status === "uncertain"
        ? `Chunk ${f.chunk}/${r.chunks} (${f.cells} cells): outcome uncertain; its writes may have committed and recalculation may be pending (${f.message})`
        : `Chunk ${f.chunk}/${r.chunks} (${f.cells} cells) failed and was not written: ${f.message}`
    );
    if (notAttempted > 0) lines.push(`${notAttempted} later chunk(s) were not attempted.`);
  }
  return lines;
}

/** Targets that appear more than once; the server refuses them because the outcome would depend on chunking. */
export function findDuplicateTargets(
  updates: Array<Pick<BulkCellUpdatePayload, "gradebook_column_id" | "student_id">>
): Array<{ gradebook_column_id: number; student_id: string; count: number }> {
  const counts = new Map<string, { gradebook_column_id: number; student_id: string; count: number }>();
  for (const u of updates) {
    const key = `${u.gradebook_column_id}:${u.student_id.toLowerCase()}`;
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { gradebook_column_id: u.gradebook_column_id, student_id: u.student_id, count: 1 });
  }
  return Array.from(counts.values()).filter((e) => e.count > 1);
}

/**
 * Refuse an import plan that targets one cell more than once, counting cells of columns it would
 * create (keyed by planned slug). Run before any column is created, so a duplicate fails the
 * import without leaving new columns behind; `runChunkedBulkUpdate` repeats the check for
 * existing columns as a safeguard.
 */
export function assertNoDuplicatePlanTargets(
  plan: Pick<ParsedImportPlan, "updates" | "pendingNewColumnCells">,
  columnLabel: (id: number) => string = (id) => `column ${id}`
): void {
  const counts = new Map<string, { label: string; count: number }>();
  const add = (key: string, label: string) => {
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { label, count: 1 });
  };
  for (const u of plan.updates) {
    add(
      `id:${u.gradebook_column_id}:${u.student_id.toLowerCase()}`,
      `${columnLabel(u.gradebook_column_id)} / student ${u.student_id}`
    );
  }
  for (const p of plan.pendingNewColumnCells) {
    add(`new:${p.slug}:${p.student_id.toLowerCase()}`, `new column ${p.slug} / student ${p.student_id}`);
  }
  const dups = Array.from(counts.values()).filter((e) => e.count > 1);
  if (dups.length === 0) return;
  const sample = dups
    .slice(0, 10)
    .map((d) => `${d.label} (${d.count}x)`)
    .join("\n  - ");
  throw new CLIError(
    `${dups.length} cell(s) are targeted more than once in the input. Merge them into one record per cell:\n  - ${sample}`
  );
}

/** Fields an update can change on a cell, and therefore the ones its `expected` pins. */
export function fieldsTouchedByUpdate(u: BulkCellUpdatePayload): BulkCellField[] {
  const fields = BULK_CELL_FIELDS.filter((f) => u[f] !== undefined);
  // An auto-routed score lands in score_override on calculated columns.
  if (u.auto_route_score && u.score !== undefined && !fields.includes("score_override")) {
    fields.push("score_override");
  }
  // A non-null score or override clears is_missing on the server, so a newer missing mark must
  // be a conflict rather than silently cleared. Null clears and note-only patches leave it alone.
  if (!fields.includes("is_missing") && (isNonNull(u.score) || isNonNull(u.score_override))) {
    fields.push("is_missing");
  }
  return fields;
}

function isNonNull(v: unknown): boolean {
  return v !== undefined && v !== null;
}

/** A 4xx answer: the server refused the request, so nothing in it was written. */
function isDefiniteRejection(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /^(API error|Authentication failed|Permission denied):/.test(message);
}

type BulkApi = (command: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * Send bulk cell updates in bounded chunks with transient retry and progress output.
 *
 * Live chunks are planned and written in two calls. A dry run with `include_current` reads the
 * current values of the chunk's cells; the write then pins every field it changes to those values
 * (`expected`), and the server reports a cell edited in between as a conflict instead of
 * overwriting it. Each write carries a request id generated once per chunk and reused on retry, so
 * a retry after a lost response gets the first attempt's stored result and writes nothing.
 *
 * Processing stops at the first chunk that fails; the failure is returned in `failures`, not
 * thrown, so the caller can still report the chunks that committed.
 */
export async function runChunkedBulkUpdate(
  classIdentifier: string,
  updates: BulkCellUpdatePayload[],
  options: { chunkSize?: number; dryRun?: boolean; quiet?: boolean; api?: BulkApi; retryBaseDelayMs?: number } = {}
): Promise<AggregatedBulkResult> {
  const chunkSize = Math.min(Math.max(options.chunkSize ?? DEFAULT_IMPORT_CHUNK_SIZE, 1), MAX_IMPORT_CHUNK_SIZE);
  const dryRun = Boolean(options.dryRun);
  const api: BulkApi = options.api ?? apiCall;
  const totalChunks = Math.ceil(updates.length / chunkSize);

  const duplicates = findDuplicateTargets(updates);
  if (duplicates.length > 0) {
    const sample = duplicates
      .slice(0, 10)
      .map((d) => `column ${d.gradebook_column_id} / student ${d.student_id} (${d.count}x)`)
      .join("\n  - ");
    throw new CLIError(
      `${duplicates.length} cell(s) are targeted more than once in the input. Merge them into one record per cell:\n  - ${sample}`
    );
  }

  const agg = emptyBulkResult(totalChunks);

  const call = (chunkIdx: number, params: Record<string, unknown>, onTransient?: () => void) =>
    withTransientRetry(() => api("gradebook.cells.bulk_update", { class: classIdentifier, ...params }), {
      attempts: 3,
      baseDelayMs: options.retryBaseDelayMs ?? 500,
      onRetry: (attempt, err, delayMs) => {
        onTransient?.();
        if (!options.quiet) {
          logger.warning(
            `Chunk ${chunkIdx}/${totalChunks} transient error (${err instanceof Error ? err.message : String(err)}); retrying in ${delayMs}ms (attempt ${attempt}/3)`
          );
        }
      }
    });

  for (let i = 0; i < updates.length; i += chunkSize) {
    const chunkIdx = Math.floor(i / chunkSize) + 1;
    const chunk = updates.slice(i, i + chunkSize);
    if (!options.quiet && totalChunks > 1) {
      process.stderr.write(
        `\r   ${dryRun ? "Previewing" : "Uploading"} chunk ${chunkIdx}/${totalChunks} (${Math.min(i + chunk.length, updates.length)}/${updates.length} cells)...`
      );
    }

    let r: Record<string, unknown>;
    if (dryRun) {
      const res = await call(chunkIdx, { updates: chunk, dry_run: true });
      r = (res.result ?? {}) as Record<string, unknown>;
    } else {
      // 1. Read the chunk's current values (no writes).
      let current: Array<{ gradebook_column_id: number; student_id: string; values: BulkCellValues }>;
      try {
        const planned = await call(chunkIdx, { updates: chunk, dry_run: true, include_current: true });
        const pr = (planned.result ?? {}) as Record<string, unknown>;
        current = (pr.current ?? []) as typeof current;
      } catch (err) {
        agg.failures.push({
          chunk: chunkIdx,
          cells: chunk.length,
          status: "failed",
          request_id: null,
          message: err instanceof Error ? err.message : String(err)
        });
        break;
      }
      const currentByTarget = new Map(current.map((c) => [`${c.gradebook_column_id}:${c.student_id}`, c.values]));
      const withExpected = chunk.map((u) => {
        const values = currentByTarget.get(`${u.gradebook_column_id}:${u.student_id}`);
        if (!values) return u;
        const expected: BulkCellValues = {};
        for (const f of fieldsTouchedByUpdate(u)) expected[f] = values[f] ?? null;
        return { ...u, expected };
      });

      // 2. Write, reusing one request id across retries.
      const requestId = randomUUID();
      let sawTransient = false;
      try {
        const res = await call(chunkIdx, { updates: withExpected, dry_run: false, request_id: requestId }, () => {
          sawTransient = true;
        });
        r = (res.result ?? {}) as Record<string, unknown>;
      } catch (err) {
        agg.failures.push({
          chunk: chunkIdx,
          cells: chunk.length,
          status: !sawTransient && isDefiniteRejection(err) ? "failed" : "uncertain",
          request_id: requestId,
          message: err instanceof Error ? err.message : String(err)
        });
        break;
      }
    }

    agg.chunks_completed++;
    if (r.replayed === true) agg.replayed_chunks++;
    agg.total_input += Number(r.total_input ?? 0);
    agg.matched += Number(r.matched ?? 0);
    agg.changed += Number(r.changed ?? 0);
    agg.unchanged += Number(r.unchanged ?? 0);
    agg.not_found += Number(r.not_found ?? 0);
    agg.conflicts += Number(r.conflicts ?? 0);
    agg.skipped_not_missing += Number(r.skipped_not_missing ?? 0);
    agg.enqueued += Number(r.enqueued ?? 0);
    agg.released_changed += Number(r.released_changed ?? 0);
    if (Array.isArray(r.preview) && agg.preview.length < 50) {
      agg.preview.push(...r.preview.slice(0, 50 - agg.preview.length));
    }
    if (Array.isArray(r.conflict_rows) && agg.conflict_rows.length < 200) {
      agg.conflict_rows.push(...(r.conflict_rows as BulkConflictRow[]).slice(0, 200 - agg.conflict_rows.length));
    }
    if (Array.isArray(r.not_found_rows) && agg.not_found_rows.length < 200) {
      agg.not_found_rows.push(...(r.not_found_rows as BulkCellTarget[]).slice(0, 200 - agg.not_found_rows.length));
    }
  }

  if (!options.quiet && totalChunks > 1) {
    process.stderr.write("\n");
  }

  return agg;
}

/** What `waitForRecalc` saw. `timed_out` is true exactly when `settled` is false. */
export interface RecalcWaitOutcome {
  settled: boolean;
  timed_out: boolean;
  elapsed_ms: number;
  status: Record<string, unknown>;
}

/**
 * Poll `gradebook.recalc.status` until pending recalculation rows reach 0 or timeout expires.
 *
 * On timeout the waiter itself reports the outcome, so every mutation command that offers
 * `--wait` gets the same behavior without per-caller code: it prints to stderr that the
 * changes were written but recalculation did not settle, and sets `process.exitCode = 1`.
 * The caller keeps printing its normal result (and its JSON, with `wait.timed_out: true`).
 * Pass `reportTimeout: false` when the caller handles a timeout itself (`recalc wait`).
 */
export async function waitForRecalc(
  classIdentifier: string,
  options: {
    students?: string[];
    timeoutSeconds?: number;
    intervalMs?: number;
    quiet?: boolean;
    reportTimeout?: boolean;
  } = {}
): Promise<RecalcWaitOutcome> {
  const outcome = await pollRecalcStatus(classIdentifier, options);
  if (!outcome.settled && options.reportTimeout !== false) {
    reportRecalcTimeout(outcome);
  }
  return outcome;
}

/** Print the timeout notice to stderr (never pollutes `--json` stdout) and fail the exit status. */
export function reportRecalcTimeout(outcome: RecalcWaitOutcome): void {
  const pending = outcome.status.pending_count ?? "unknown";
  logger.error(
    `Changes were written, but recalculation did not settle within ${(outcome.elapsed_ms / 1000).toFixed(1)}s ` +
      `(${String(pending)} row(s) still pending). Check with \`pawtograder gradebook recalc status\`.`
  );
  process.exitCode = 1;
}

async function pollRecalcStatus(
  classIdentifier: string,
  options: { students?: string[]; timeoutSeconds?: number; intervalMs?: number; quiet?: boolean }
): Promise<RecalcWaitOutcome> {
  const timeoutMs = Math.max(1, (options.timeoutSeconds ?? 180) * 1000);
  const baseIntervalMs = Math.max(250, options.intervalMs ?? 1000);
  const startedAt = Date.now();
  let lastStatus: Record<string, unknown> = {};
  let attempt = 0;

  while (true) {
    const data = await withTransientRetry(() =>
      apiCall("gradebook.recalc.status", {
        class: classIdentifier,
        ...(options.students && options.students.length > 0 ? { students: options.students } : {})
      })
    );
    lastStatus = (data.status ?? {}) as Record<string, unknown>;
    const pending = Number(lastStatus.pending_count ?? 0);
    const elapsedMs = Date.now() - startedAt;

    if (pending === 0) {
      if (!options.quiet && attempt > 0) {
        process.stderr.write("\n");
      }
      return { settled: true, timed_out: false, elapsed_ms: elapsedMs, status: lastStatus };
    }

    if (elapsedMs >= timeoutMs) {
      if (!options.quiet && attempt > 0) {
        process.stderr.write("\n");
      }
      return { settled: false, timed_out: true, elapsed_ms: elapsedMs, status: lastStatus };
    }

    attempt++;
    if (!options.quiet) {
      process.stderr.write(
        `\r   Waiting for recalculation: ${pending} pending row(s) (${Math.round(elapsedMs / 1000)}s elapsed)...`
      );
    }

    // Mild backoff capped at 5s to keep server load low on huge recalculations
    const delay = Math.min(baseIntervalMs * Math.min(attempt, 5), 5000);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

/**
 * Parse a YAML or JSON file from disk with a clear CLIError on missing file or syntax error.
 */
export function parseYamlOrJsonFile(filePath: string, label: string): unknown {
  if (!fs.existsSync(filePath)) {
    throw new CLIError(`${label} file not found: ${filePath}`);
  }
  const content = fs.readFileSync(filePath, "utf-8");
  if (filePath.toLowerCase().endsWith(".json")) {
    try {
      return JSON.parse(content);
    } catch (e) {
      throw new CLIError(`Invalid JSON in ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  try {
    return YAML.parse(content);
  } catch (e) {
    throw new CLIError(`Invalid YAML in ${filePath}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Parse repeatable `--override slug=value` flags (and optional `--inputs-file`) into a map
 * suitable for the CLI Edge Function simulation/validation endpoints.
 */
export function parseCliOverrides(rawOverrides: unknown, inputsFilePath?: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (inputsFilePath) {
    const parsed = parseYamlOrJsonFile(inputsFilePath, "Inputs");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CLIError(
        `Inputs file ${inputsFilePath} must contain a YAML/JSON object mapping column slugs to values`
      );
    }
    const obj = parsed as Record<string, unknown>;
    const cellsMap =
      obj.cells && typeof obj.cells === "object" && !Array.isArray(obj.cells)
        ? (obj.cells as Record<string, unknown>)
        : obj;
    for (const [k, v] of Object.entries(cellsMap)) {
      result[k] = v;
    }
  }

  const items = Array.isArray(rawOverrides) ? rawOverrides : rawOverrides !== undefined ? [rawOverrides] : [];
  for (const item of items) {
    const str = String(item);
    const eqIdx = str.indexOf("=");
    if (eqIdx <= 0) {
      throw new CLIError(
        `Invalid --override "${str}": expected <column-slug>=<value> (e.g. hw-1=85, hw-2=missing, hw-3=excused, hw-4=override:90)`
      );
    }
    const slug = str.slice(0, eqIdx).trim();
    const val = str.slice(eqIdx + 1).trim();
    if (!slug) {
      throw new CLIError(`Invalid --override "${str}": column slug cannot be empty`);
    }
    const num = Number(val);
    if (val !== "" && Number.isFinite(num) && !/^0x/i.test(val)) {
      result[slug] = num;
    } else {
      result[slug] = val;
    }
  }
  return result;
}

/**
 * Accept either a top-level array or `{ samples: [...] }` / `{ students: [...] }` / `{ cases: [...] }`.
 */
export function extractScenarioList(raw: unknown, filePath: string, keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of keys) {
      if (Array.isArray(obj[key])) return obj[key] as unknown[];
    }
  }
  throw new CLIError(`File ${filePath} must contain a YAML/JSON array or an object with one of: ${keys.join(", ")}`);
}

export type CliLineTraceEntry =
  | { line: number; source: string; kind: "value"; display: string }
  | { line: number; source: string; kind: "continuation" }
  | { line: number; source: string; kind: "blank" }
  | { line: number; source: string; kind: "error"; error: string };

/**
 * Format line-by-line expression trace entries for terminal readability.
 */
export function printLineTrace(header: string, lineResults: CliLineTraceEntry[]): void {
  logger.step(header);
  const width = Math.max(1, ...lineResults.map((l) => String(l.line).length));
  const maxTextLen = Math.min(64, Math.max(10, ...lineResults.map((l) => l.source.length)));
  for (const entry of lineResults) {
    const numStr = String(entry.line).padStart(width, " ");
    const padded = entry.source.length <= maxTextLen ? entry.source.padEnd(maxTextLen, " ") : entry.source;
    if (entry.kind === "error") {
      logger.error(`  ${numStr} | ${padded}   !! ${entry.error}`);
    } else if (entry.kind === "value") {
      logger.info(`  ${numStr} | ${padded}   => ${entry.display}`);
    } else {
      logger.info(`  ${numStr} | ${entry.source}`);
    }
  }
}

/**
 * Format active triage flags from a simulated policy result as a compact string.
 */
export function formatPolicyFlags(flags: Record<string, unknown> | undefined | null): string {
  if (!flags) return "";
  const active: string[] = [];
  if (flags.capped) active.push("capped");
  if (flags.topUnreachable) active.push("top-unreachable");
  if (flags.bonusDependent) active.push("bonus-dependent");
  if (flags.bonusMissed) active.push("bonus-missed");
  if (flags.rescueEligible) active.push("rescue-eligible");
  if (flags.hasUnmet) active.push("has-unmet");
  if (flags.needsFollowup) active.push("needs-followup");
  if (flags.hasMissingClosed) active.push("missing-work");
  if (flags.hasIndeterminate) active.push("indeterminate");
  return active.join(", ");
}
