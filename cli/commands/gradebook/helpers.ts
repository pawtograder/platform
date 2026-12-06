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

import * as fs from "fs";
import type { Argv } from "yargs";
import { parse as parseCsv } from "csv-parse/sync";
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
    if (bySlug) {
      headerTargets.set(i, { existing: bySlug, header });
      continue;
    }
    const byName = colByLowerName.get(header.toLowerCase());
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
    if (!rawId) continue;

    const student = lookup.resolve(rawId, idType);
    if (!student) {
      unmatchedStudentsSet.add(rawId);
      continue;
    }

    for (const [colIdx, target] of headerTargets.entries()) {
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

    const rawCol = rec.gradebook_column_id ?? rec.column_id ?? rec.column_slug ?? rec.column;
    if (rawCol === undefined || rawCol === null || String(rawCol).trim() === "") {
      parseErrors.push(`${ctx}: missing column identifier (column, column_slug, or gradebook_column_id)`);
      continue;
    }
    const col =
      typeof rawCol === "number"
        ? colById.get(rawCol)
        : /^\d+$/.test(String(rawCol).trim())
          ? (colById.get(Number(rawCol)) ?? colBySlug.get(String(rawCol).trim()))
          : colBySlug.get(String(rawCol).trim());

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

export interface AggregatedBulkResult {
  total_input: number;
  matched: number;
  changed: number;
  unchanged: number;
  not_found: number;
  enqueued: number;
  chunks: number;
  preview: unknown[];
}

/**
 * Send bulk cell updates in bounded chunks with transient retry and progress output.
 */
export async function runChunkedBulkUpdate(
  classIdentifier: string,
  updates: BulkCellUpdatePayload[],
  options: { chunkSize?: number; dryRun?: boolean; quiet?: boolean } = {}
): Promise<AggregatedBulkResult> {
  const chunkSize = Math.min(Math.max(options.chunkSize ?? DEFAULT_IMPORT_CHUNK_SIZE, 1), MAX_IMPORT_CHUNK_SIZE);
  const dryRun = Boolean(options.dryRun);
  const totalChunks = Math.ceil(updates.length / chunkSize);

  const agg: AggregatedBulkResult = {
    total_input: 0,
    matched: 0,
    changed: 0,
    unchanged: 0,
    not_found: 0,
    enqueued: 0,
    chunks: totalChunks,
    preview: []
  };

  for (let i = 0; i < updates.length; i += chunkSize) {
    const chunkIdx = Math.floor(i / chunkSize) + 1;
    const chunk = updates.slice(i, i + chunkSize);
    if (!options.quiet && totalChunks > 1) {
      process.stderr.write(
        `\r   ${dryRun ? "Previewing" : "Uploading"} chunk ${chunkIdx}/${totalChunks} (${Math.min(i + chunk.length, updates.length)}/${updates.length} cells)...`
      );
    }

    const res = await withTransientRetry(
      () =>
        apiCall("gradebook.cells.bulk_update", {
          class: classIdentifier,
          updates: chunk,
          dry_run: dryRun
        }),
      {
        attempts: 3,
        baseDelayMs: 500,
        onRetry: (attempt, err, delayMs) => {
          if (!options.quiet) {
            logger.warning(
              `Chunk ${chunkIdx}/${totalChunks} transient error (${err instanceof Error ? err.message : String(err)}); retrying in ${delayMs}ms (attempt ${attempt}/3)`
            );
          }
        }
      }
    );

    const r = (res.result ?? {}) as Record<string, unknown>;
    agg.total_input += Number(r.total_input ?? 0);
    agg.matched += Number(r.matched ?? 0);
    agg.changed += Number(r.changed ?? 0);
    agg.unchanged += Number(r.unchanged ?? 0);
    agg.not_found += Number(r.not_found ?? 0);
    agg.enqueued += Number(r.enqueued ?? 0);
    if (Array.isArray(r.preview) && agg.preview.length < 50) {
      agg.preview.push(...r.preview.slice(0, 50 - agg.preview.length));
    }
  }

  if (!options.quiet && totalChunks > 1) {
    process.stderr.write("\n");
  }

  return agg;
}

/**
 * Poll `gradebook.recalc.status` until pending recalculation rows reach 0 or timeout expires.
 */
export async function waitForRecalc(
  classIdentifier: string,
  options: { students?: string[]; timeoutSeconds?: number; intervalMs?: number; quiet?: boolean } = {}
): Promise<{ settled: boolean; elapsed_ms: number; status: Record<string, unknown> }> {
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
      return { settled: true, elapsed_ms: elapsedMs, status: lastStatus };
    }

    if (elapsedMs >= timeoutMs) {
      if (!options.quiet && attempt > 0) {
        process.stderr.write("\n");
      }
      return { settled: false, elapsed_ms: elapsedMs, status: lastStatus };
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
