/* eslint-disable no-console */
/**
 * Gradebook command group (`pawtograder gradebook <action>`)
 *
 * Usage:
 *   pawtograder gradebook info -c <class> [--json]
 *   pawtograder gradebook update -c <class> [--name ...] [--description ...] [--expression-prefix ...] [--final-grade-column ...]
 *   pawtograder gradebook features -c <class> [--enable <feature> | --disable <feature>] [--dry-run]
 *   pawtograder gradebook export -c <class> [--format csv|json|ndjson] [--columns ...] [--render-expressions] [-o file]
 *   pawtograder gradebook import -c <class> --file <grades.csv|json|ndjson> [--dry-run] [--wait]
 *   pawtograder gradebook columns <list|get|create|update|delete|release|unrelease|lock|unlock|reorder|move|auto-layout|convert-missing|validate-expression|test-expression>
 *   pawtograder gradebook groups <list|create|update|rename|delete|add-columns|remove-columns|auto-group>
 *   pawtograder gradebook topics <list|create|rename|delete|set-attempt|remove-attempt|set-standing|suggest>
 *   pawtograder gradebook cells <list|set>
 *   pawtograder gradebook policy <get|validate|test|set|clear>
 *   pawtograder gradebook schema <export|simulate|apply>
 *   pawtograder gradebook history -c <class> [--scope all|policy|columns|groups|topics] [--search ...] [--limit 50]
 *   pawtograder gradebook recalc <status|trigger|wait>
 */

import * as fs from "fs";
import type { Writable } from "stream";
import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { streamApiCall } from "@/cli/utils/streamApi";
import { CLIError, handleError, logger } from "@/cli/utils/logger";
import { addJsonOption, emitJson, printTable, truncate } from "@/cli/utils/output";
import { buildColumnsCommands } from "./columns";
import { buildGroupsCommands } from "./groups";
import { buildTopicsCommands } from "./topics";
import { buildCellsCommands } from "./cells";
import { buildPolicyCommands } from "./policy";
import { buildSchemaCommands } from "./schema";
import { buildRecalcCommands } from "./recalc";
import {
  addClassOption,
  addWaitOptions,
  assertNoDuplicatePlanTargets,
  DEFAULT_IMPORT_CHUNK_SIZE,
  exportTempPath,
  formatCsvRow,
  parseColumnMappings,
  parseListArg,
  planCsvImport,
  planStructuredImport,
  readInlineOrFile,
  bulkRecalcMayBePending,
  bulkResultIncomplete,
  describeBulkProblems,
  emptyBulkResult,
  runChunkedBulkUpdate,
  waitForRecalc,
  type BulkCellUpdatePayload,
  type ExistingColumnMeta,
  type RecalcWaitOutcome,
  type RosterEntry
} from "./helpers";

export const command = "gradebook <action>";
export const describe = "Manage gradebook columns, groups, topics, cell scores, schemas, and recalculations";

async function writeChunk(stream: Writable, chunk: string): Promise<void> {
  if (!stream.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        stream.off("drain", onDrain);
        stream.off("error", onError);
      };
      stream.on("drain", onDrain);
      stream.on("error", onError);
    });
  }
}

/**
 * Destroy a write stream and wait until its descriptor is closed. A file stream opens
 * asynchronously, so removing its path right after `destroy()` can race the open and leave
 * the file behind.
 */
async function discardStream(stream: fs.WriteStream): Promise<void> {
  if (stream.closed) return;
  await new Promise<void>((resolve) => {
    stream.once("close", () => resolve());
    stream.on("error", () => {});
    stream.destroy();
  });
}

async function closeStream(stream: fs.WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.on("finish", resolve);
    stream.on("error", reject);
    stream.end();
  });
}

export const builder = (yargs: Argv) => {
  return yargs
    .command("columns", "Manage gradebook columns (CRUD, ordering, release, expressions)", (y) =>
      buildColumnsCommands(y)
    )
    .command("groups", "Manage gradebook column groups", (y) => buildGroupsCommands(y))
    .command("topics", "Manage gradebook topics, attempts, and standing rules", (y) => buildTopicsCommands(y))
    .command("cells", "Inspect and update individual or filtered gradebook cells", (y) => buildCellsCommands(y))
    .command("policy", "Inspect, validate, test, set, or clear the gradebook grading policy (ladders & triage)", (y) =>
      buildPolicyCommands(y)
    )
    .command("schema", "Declarative YAML/JSON export, simulate, and diff/apply for gradebook structure", (y) =>
      buildSchemaCommands(y)
    )
    .command("recalc", "Inspect, trigger, and wait on background gradebook recalculations", (y) =>
      buildRecalcCommands(y)
    )
    .command(
      "info",
      "Show gradebook settings, feature flags, counts, and pending recalculation status",
      (y) => addJsonOption(addClassOption(y)),
      async (args) => {
        try {
          const data = await apiCall("gradebook.info", { class: args.class as string });
          if (emitJson(args, data)) return;

          const gb = data.gradebook as Record<string, unknown>;
          const features = (data.features ?? {}) as Record<string, boolean>;
          const counts = (data.counts ?? {}) as Record<string, number>;
          const recalc = (data.recalculation ?? {}) as Record<string, unknown>;

          logger.step(`Gradebook: ${gb.name} (${data.class.name})`);
          logger.info(`Gradebook ID: ${gb.id}  |  Class ID: ${data.class.id}`);
          if (gb.description) logger.info(`Description: ${gb.description}`);
          logger.info(
            `Final grade column: ${gb.final_grade_column_slug ? `${gb.final_grade_column_slug} (${gb.final_grade_column_name})` : "(not set)"}`
          );
          logger.info(
            `Expression prefix: ${gb.expression_prefix ? `${String(gb.expression_prefix).length} chars` : "(none)"}`
          );
          const policySummary = gb.grading_policy_summary as Record<string, unknown> | null | undefined;
          logger.info(
            `Grading policy: ${
              policySummary
                ? `${policySummary.tier_count ?? 0} tiers, ${policySummary.modifier_count ?? 0} modifiers (${policySummary.bonus_projection_mode ?? "assume_available"})`
                : "(none)"
            }`
          );
          logger.blank();
          logger.info(
            `Features: column-groups=${features["gradebook-column-groups"] ? "on" : "off"}, topics=${features["gradebook-topics"] ? "on" : "off"}, what-if=${features["gradebook-what-if"] ? "on" : "off"}`
          );
          logger.info(
            `Columns: ${counts.columns} total (${counts.manual_columns} manual, ${counts.calculated_columns} calculated, ${counts.released_columns} released, ${counts.instructor_only_columns} instructor-only, ${counts.scaled_columns ?? 0} scaled, ${counts.locked_columns ?? 0} locked, ${counts.pinned_columns ?? 0} pinned)`
          );
          logger.info(
            `Groups: ${counts.groups}  |  Topics: ${counts.topics}  |  Active students: ${counts.active_students}`
          );
          logger.info(
            `Recalculation: ${recalc.pending_count ?? 0} pending (dirty=${recalc.dirty_count ?? 0}, recalculating=${recalc.recalculating_count ?? 0})`
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "update",
      "Update gradebook metadata (name, description, expression_prefix, final_grade_column)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("name", { describe: "New gradebook name", type: "string" })
            .option("description", { describe: "New gradebook description", type: "string" })
            .option("expression-prefix", { describe: "Shared MathJS expression prefix", type: "string" })
            .option("expression-prefix-file", { describe: "Read expression prefix from file", type: "string" })
            .option("clear-expression-prefix", {
              describe: "Clear expression prefix to null",
              type: "boolean",
              default: false
            })
            .option("final-grade-column", { describe: "Column ID or slug for final_grade_column", type: "string" })
            .option("clear-final-grade-column", {
              describe: "Clear final_grade_column",
              type: "boolean",
              default: false
            })
            .option("dry-run", { describe: "Preview changes without writing", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const exprPrefix = args.clearExpressionPrefix
            ? null
            : readInlineOrFile(
                args.expressionPrefix as string | undefined,
                args.expressionPrefixFile as string | undefined,
                "expression-prefix"
              );

          const payload: Record<string, unknown> = {
            class: args.class as string,
            dry_run: Boolean(args.dryRun)
          };
          if (args.name !== undefined) payload.name = args.name;
          if (args.description !== undefined) payload.description = args.description;
          if (exprPrefix !== undefined) payload.expression_prefix = exprPrefix;
          if (args.clearFinalGradeColumn) payload.clear_final_grade_column = true;
          else if (args.finalGradeColumn !== undefined) payload.final_grade_column = args.finalGradeColumn;

          const data = await apiCall("gradebook.update", payload);
          if (emitJson(args, data)) return;

          const changed = Object.keys((data.changes ?? {}) as Record<string, unknown>);
          if (changed.length === 0) {
            logger.info("No changes detected.");
          } else {
            logger.success(`${args.dryRun ? "Dry run: would update" : "Updated"} ${changed.join(", ")}`);
          }
          const refresh = Array.isArray(data.dependency_refresh) ? (data.dependency_refresh as string[]) : [];
          if (refresh.length > 0) {
            logger.info(`${args.dryRun ? "Would refresh" : "Refreshed"} stored dependencies: ${refresh.join(", ")}`);
          }
          for (const w of Array.isArray(data.warnings) ? (data.warnings as string[]) : []) logger.warning(w);
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "features",
      "Inspect or toggle gradebook course feature flags (instructor only for writes)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("enable", {
              describe: "Enable a gradebook feature",
              choices: ["gradebook-column-groups", "gradebook-topics", "gradebook-what-if"] as const
            })
            .option("disable", {
              describe: "Disable a gradebook feature",
              choices: ["gradebook-column-groups", "gradebook-topics", "gradebook-what-if"] as const
            })
            .option("dry-run", {
              describe: "Preview toggle (including auto-group plan on first enable)",
              type: "boolean",
              default: false
            })
        ),
      async (args) => {
        try {
          if (args.enable && args.disable) {
            throw new CLIError("Pass either --enable or --disable, not both.");
          }
          if (!args.enable && !args.disable) {
            const data = await apiCall("gradebook.info", { class: args.class as string });
            if (emitJson(args, { class: data.class, features: data.features })) return;
            const features = data.features as Record<string, boolean>;
            logger.step(`Gradebook features for ${data.class.name}`);
            for (const [k, v] of Object.entries(features)) {
              logger.info(`${k}: ${v ? "enabled" : "disabled"}`);
            }
            return;
          }

          const feature = (args.enable ?? args.disable) as string;
          const enabled = Boolean(args.enable);
          const data = await apiCall("gradebook.features.set", {
            class: args.class as string,
            feature,
            enabled,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.step(
              `Dry run: ${feature} (${data.from ? "enabled" : "disabled"} -> ${enabled ? "enabled" : "disabled"})`
            );
          } else {
            logger.success(
              `Set ${feature}=${enabled ? "enabled" : "disabled"}${data.groups_created ? ` (auto-created ${data.groups_created} group(s))` : ""}`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "export",
      "Stream-export gradebook contents to CSV, JSON, or NDJSON (handles large gradebooks with bounded memory)",
      (y) =>
        addClassOption(y)
          .option("output", { alias: "o", describe: "Output file path (defaults to stdout)", type: "string" })
          .option("format", { describe: "Output format", choices: ["csv", "json", "ndjson"] as const, default: "csv" })
          .option("columns", { describe: "Column ID(s), slug(s), or glob(s)", type: "array" })
          .option("group", { describe: "Restrict to columns in this group (ID or name)", type: "string" })
          .option("topic", { describe: "Restrict to columns in this topic (ID or name)", type: "string" })
          .option("student", { describe: "Restrict to student(s) by email, SID, or profile UUID", type: "array" })
          .option("section", { describe: "Restrict to class or lab section name/ID", type: "string" })
          .option("view", { describe: "Gradebook view", choices: ["private", "public"] as const, default: "private" })
          .option("include-dropped", { describe: "Include dropped/disabled students", type: "boolean", default: false })
          .option("include-metadata", {
            describe: "Include full cell metadata (score, override, flags, note, incomplete_values) in JSON/NDJSON",
            type: "boolean",
            default: false
          })
          .option("render-expressions", {
            describe: "Evaluate column render expressions and categorical scale labels server-side",
            type: "boolean",
            default: false
          })
          .option("include-policy", {
            describe:
              "Append grading policy summary columns (Policy Earned, Policy Highest Reachable, Policy Without Bonuses, Policy Flags)",
            type: "boolean",
            default: false
          }),
      async (args) => {
        let fileStream: fs.WriteStream | null = null;
        let tempPath: string | null = null;
        try {
          const format = args.format as "csv" | "json" | "ndjson";
          const outputPath = args.output as string | undefined;
          // Write -o exports to a temporary file beside the destination and rename it into place
          // only once the server's end record has arrived and the file is flushed, so a failed or
          // truncated export never replaces a previous complete one.
          if (outputPath) tempPath = exportTempPath(outputPath);
          const out: Writable = tempPath
            ? // Owner-only: grades must not become readable by other local users while written or after the rename.
              (fileStream = fs.createWriteStream(tempPath, { encoding: "utf-8", flags: "wx", mode: 0o600 }))
            : process.stdout;
          const cols = parseListArg(args.columns);
          const students = parseListArg(args.student);

          let exportColumns: Array<{ slug: string; name: string }> = [];
          let includePolicyInExport = false;
          let jsonStarted = false;
          let jsonRowCount = 0;
          let ended = false;
          let endCounts: Record<string, unknown> = {};

          const stream = streamApiCall({
            command: "gradebook.export",
            params: {
              class: args.class as string,
              columns: cols.length > 0 ? cols : undefined,
              group: args.group,
              topic: args.topic,
              students: students.length > 0 ? students : undefined,
              section: args.section,
              view: args.view,
              include_dropped: Boolean(args.includeDropped),
              include_metadata: format !== "csv" && Boolean(args.includeMetadata),
              render_expressions: Boolean(args.renderExpressions),
              include_policy: Boolean(args.includePolicy)
            }
          });

          for await (const record of stream) {
            const kind = record.kind as string;
            if (kind === "warning") {
              console.error(`Warning: ${String(record.message ?? "")}`);
              continue;
            }
            if (kind === "metadata") {
              exportColumns = (record.columns as Array<{ slug: string; name: string }>) ?? [];
              includePolicyInExport = Boolean(record.include_policy);
              if (format === "csv") {
                const header = formatCsvRow([
                  "Name",
                  "Email",
                  "SID",
                  "Course Section",
                  "Lab Section",
                  "Tags",
                  ...exportColumns.map((c) => c.name),
                  ...(includePolicyInExport
                    ? ["Policy Earned", "Policy Highest Reachable", "Policy Without Bonuses", "Policy Flags"]
                    : [])
                ]);
                await writeChunk(out, header + "\n");
              } else if (format === "ndjson") {
                await writeChunk(out, JSON.stringify(record) + "\n");
              } else if (format === "json") {
                await writeChunk(out, `{"metadata":${JSON.stringify(record)},"students":[`);
                jsonStarted = true;
              }
              continue;
            }
            if (kind === "student_row") {
              if (format === "ndjson") {
                await writeChunk(out, JSON.stringify(record) + "\n");
              } else if (format === "json") {
                const prefix = jsonRowCount > 0 ? ",\n" : "\n";
                await writeChunk(
                  out,
                  prefix +
                    JSON.stringify({
                      ...(record.student as object),
                      cells: record.cells,
                      ...(record.policy ? { policy: record.policy } : {})
                    })
                );
                jsonRowCount++;
              } else if (format === "csv") {
                const st = (record.student ?? {}) as Record<string, unknown>;
                const cells = (record.cells ?? {}) as Record<string, unknown>;
                const tags = Array.isArray(st.tags) ? st.tags.join(" ") : "";
                const policy = (record.policy ?? null) as {
                  earned?: string;
                  highest_reachable?: string;
                  without_bonuses?: string;
                  flags?: string[];
                } | null;
                const rowFields = [
                  st.name ?? "",
                  st.email ?? "",
                  st.sid ?? "",
                  st.class_section ?? "",
                  st.lab_section ?? "",
                  tags,
                  ...exportColumns.map((c) => {
                    const val = cells[c.slug];
                    if (val === null || val === undefined) return "";
                    if (typeof val === "object") {
                      const obj = val as Record<string, unknown>;
                      return obj.rendered ?? obj.effective_score ?? "";
                    }
                    return val;
                  }),
                  ...(includePolicyInExport
                    ? [
                        policy?.earned ?? "",
                        policy?.highest_reachable ?? "",
                        policy?.without_bonuses ?? "",
                        Array.isArray(policy?.flags) ? policy.flags.join("; ") : ""
                      ]
                    : [])
                ];
                await writeChunk(out, formatCsvRow(rowFields) + "\n");
              }
              continue;
            }
            if (kind === "end") {
              ended = true;
              endCounts = (record.counts ?? {}) as Record<string, unknown>;
              if (format === "ndjson") {
                await writeChunk(out, JSON.stringify(record) + "\n");
              } else if (format === "json" && jsonStarted) {
                await writeChunk(out, `\n],"counts":${JSON.stringify(endCounts)}}\n`);
              }
            }
          }

          if (!ended) {
            throw new CLIError("Gradebook export stream ended prematurely before completion.");
          }

          if (fileStream && tempPath && outputPath) {
            await closeStream(fileStream);
            fs.renameSync(tempPath, outputPath);
            tempPath = null;
            logger.success(
              `Exported ${endCounts.students ?? 0} student(s) × ${endCounts.columns ?? 0} column(s) (${endCounts.cells ?? 0} cells) to ${outputPath}`
            );
          }
        } catch (error) {
          if (fileStream) {
            await discardStream(fileStream);
          }
          if (tempPath) {
            try {
              fs.rmSync(tempPath, { force: true });
            } catch {
              // Best effort: the destination is untouched either way.
            }
          }
          handleError(error);
        }
      }
    )
    .command(
      "import",
      "Bulk-import gradebook scores or full cell attributes from CSV, JSON, or NDJSON (chunked for large classes)",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addClassOption(y)
              .option("file", {
                alias: "f",
                describe: "Path to CSV, JSON, or NDJSON file",
                type: "string",
                demandOption: true
              })
              .option("format", {
                describe: "Input format (auto-detected from extension if omitted)",
                choices: ["csv", "json", "ndjson"] as const
              })
              .option("id-column", {
                describe:
                  "CSV header name or 0-based index identifying students (default: auto-detect Email/SID/student_id)",
                type: "string"
              })
              .option("id-type", {
                describe: "Student identifier type for CSV",
                choices: ["email", "sid", "student_id"] as const
              })
              .option("map", {
                describe: "Map CSV header to gradebook column slug/ID (or 'ignore'), e.g. --map 'Midterm=midterm-1'",
                type: "array"
              })
              .option("create-missing-columns", {
                describe: "Automatically create new manual columns for unmapped CSV headers",
                type: "boolean",
                default: false
              })
              .option("default-max-score", {
                describe: "Default max_score for newly created CSV columns",
                type: "number",
                default: 100
              })
              .option("clear-blanks", {
                describe: "Treat blank CSV cells as null (default skips blank cells)",
                type: "boolean",
                default: false
              })
              .option("include-dropped", {
                describe: "Allow matching dropped students in roster",
                type: "boolean",
                default: false
              })
              .option("chunk-size", {
                describe: "Cells per bulk RPC chunk (1..2500)",
                type: "number",
                default: DEFAULT_IMPORT_CHUNK_SIZE
              })
              .option("allow-unmatched", {
                describe: "Continue even if some students or columns in the file do not match",
                type: "boolean",
                default: false
              })
              .option("dry-run", {
                describe: "Validate file and compute server-side diff counts without writing",
                type: "boolean",
                default: false
              })
          )
        ),
      async (args) => {
        try {
          const filePath = args.file as string;
          if (!fs.existsSync(filePath)) {
            throw new CLIError(`Import file not found: ${filePath}`);
          }
          const rawContent = fs.readFileSync(filePath, "utf-8");
          const lowerPath = filePath.toLowerCase();
          const format: "csv" | "json" | "ndjson" =
            (args.format as "csv" | "json" | "ndjson" | undefined) ??
            (lowerPath.endsWith(".ndjson") || lowerPath.endsWith(".jsonl")
              ? "ndjson"
              : lowerPath.endsWith(".json")
                ? "json"
                : "csv");

          const rosterData = await apiCall("gradebook.roster", {
            class: args.class as string,
            include_dropped: Boolean(args.includeDropped)
          });
          const roster = (rosterData.students ?? []) as RosterEntry[];
          const existingCols = (rosterData.columns ?? []) as ExistingColumnMeta[];

          let plan;
          if (format === "csv") {
            const rawMappings = parseListArg(args.map);
            const mappings = parseColumnMappings(rawMappings);
            plan = planCsvImport(rawContent, roster, existingCols, {
              idColumn: args.idColumn as string | undefined,
              idType: args.idType as "email" | "sid" | "student_id" | undefined,
              columnMappings: mappings,
              createMissingColumns: Boolean(args.createMissingColumns),
              defaultMaxScore: args.defaultMaxScore as number,
              skipBlank: !args.clearBlanks
            });
          } else {
            let records: Array<Record<string, unknown>>;
            if (format === "ndjson") {
              records = rawContent
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => l.length > 0)
                .map((l, idx) => {
                  try {
                    return JSON.parse(l) as Record<string, unknown>;
                  } catch (err) {
                    throw new CLIError(
                      `Invalid JSON on NDJSON line ${idx + 1}: ${err instanceof Error ? err.message : String(err)}`
                    );
                  }
                });
            } else {
              const parsed = JSON.parse(rawContent);
              if (!Array.isArray(parsed)) {
                throw new CLIError("JSON import file must contain an array of cell update objects.");
              }
              records = parsed as Array<Record<string, unknown>>;
            }
            plan = planStructuredImport(records, roster, existingCols);
          }

          if (plan.parseErrors.length > 0) {
            throw new CLIError(
              `Import file has ${plan.parseErrors.length} error(s):\n  - ${plan.parseErrors.slice(0, 20).join("\n  - ")}`
            );
          }
          if (!args.allowUnmatched && plan.unmappedColumns.length > 0) {
            throw new CLIError(
              `Unmapped column(s): ${plan.unmappedColumns.join(", ")}. Map with --map, ignore with --map 'Col=ignore', pass --create-missing-columns, or pass --allow-unmatched.`
            );
          }
          if (!args.allowUnmatched && plan.unmatchedStudents.length > 0) {
            throw new CLIError(
              `${plan.unmatchedStudents.length} student(s) in file were not found in class roster (e.g. ${plan.unmatchedStudents.slice(0, 5).join(", ")}). Pass --allow-unmatched to skip them.`
            );
          }

          // Check duplicates (new columns by planned slug) before creating anything, in both modes.
          const existingSlugById = new Map<number, string>(existingCols.map((c) => [c.id, c.slug]));
          assertNoDuplicatePlanTargets(plan, (id) => existingSlugById.get(id) ?? `column ${id}`);

          const allUpdates: BulkCellUpdatePayload[] = [...plan.updates];
          const createdColumns: Array<{ id: number; slug: string; name: string }> = [];

          if (!args.dryRun && plan.columnsToCreate.length > 0) {
            const newIdBySlug = new Map<string, number>();
            for (const colSpec of plan.columnsToCreate) {
              const created = await apiCall("gradebook.columns.create", {
                class: args.class as string,
                name: colSpec.name,
                slug: colSpec.slug,
                max_score: colSpec.max_score
              });
              const colId = Number((created.column as Record<string, unknown>).id);
              newIdBySlug.set(colSpec.slug, colId);
              createdColumns.push({ id: colId, slug: colSpec.slug, name: colSpec.name });
            }
            for (const pending of plan.pendingNewColumnCells) {
              const colId = newIdBySlug.get(pending.slug);
              if (colId !== undefined) {
                allUpdates.push({
                  gradebook_column_id: colId,
                  student_id: pending.student_id,
                  score: pending.score,
                  auto_route_score: pending.auto_route_score
                });
              }
            }
          }

          const bulkResult =
            allUpdates.length > 0
              ? await runChunkedBulkUpdate(args.class as string, allUpdates, {
                  chunkSize: args.chunkSize as number,
                  dryRun: Boolean(args.dryRun),
                  quiet: Boolean(args.json)
                })
              : emptyBulkResult();
          // Conflicts or a failed/uncertain chunk mean some cells were not (or may not have been) written.
          const bulkIncomplete = bulkResultIncomplete(bulkResult);
          if (bulkIncomplete) process.exitCode = 1;

          let waitResult: RecalcWaitOutcome | undefined;
          let waitError: string | undefined;
          // An uncertain chunk may have enqueued recalculation its zero count does not show.
          if (!args.dryRun && args.wait && bulkRecalcMayBePending(bulkResult)) {
            // A polling failure must not hide what the import wrote (or may have written).
            try {
              waitResult = await waitForRecalc(args.class as string, {
                timeoutSeconds: args.waitTimeout as number,
                quiet: Boolean(args.json)
              });
            } catch (err) {
              waitError = err instanceof Error ? err.message : String(err);
              process.exitCode = 1;
              // stderr, so `--json` stdout stays parseable.
              logger.error(
                `Waiting for recalculation failed: ${waitError}. Check with \`pawtograder gradebook recalc status\`.`
              );
            }
          }

          const outputPayload = {
            dry_run: Boolean(args.dryRun),
            format,
            rows_read: plan.rowsRead,
            columns_to_create: plan.columnsToCreate,
            created_columns: createdColumns,
            pending_new_column_cells: args.dryRun ? plan.pendingNewColumnCells.length : 0,
            unmatched_students: plan.unmatchedStudents,
            unmapped_columns: plan.unmappedColumns,
            result: bulkResult,
            ...(waitResult ? { wait: waitResult } : {}),
            ...(waitError !== undefined ? { wait_error: waitError } : {})
          };

          if (emitJson(args, outputPayload)) return;

          logger.step(
            args.dryRun
              ? "Gradebook import dry run"
              : bulkIncomplete
                ? "Gradebook import incomplete: some cells were not written"
                : waitError !== undefined
                  ? "Gradebook import wrote grades, but checking recalculation status failed"
                  : waitResult && !waitResult.settled
                    ? "Gradebook import wrote grades, but recalculation timed out"
                    : "Gradebook import complete"
          );
          logger.info(`Rows read: ${plan.rowsRead}  |  Chunks: ${bulkResult.chunks}`);
          if (plan.columnsToCreate.length > 0) {
            logger.info(
              `${args.dryRun ? "Would create" : "Created"} ${plan.columnsToCreate.length} column(s): ${plan.columnsToCreate.map((c) => c.slug).join(", ")}`
            );
          }
          logger.success(
            `Existing column cells: matched=${bulkResult.matched}, changed=${bulkResult.changed}, unchanged=${bulkResult.unchanged}, not_found=${bulkResult.not_found}, conflicts=${bulkResult.conflicts}, enqueued_students=${bulkResult.enqueued}`
          );
          if (bulkResult.replayed_chunks > 0) {
            logger.info(
              `${bulkResult.replayed_chunks} chunk(s) were retried after a lost response; their first attempt had committed and its result is reported.`
            );
          }
          if (bulkIncomplete) {
            const studentLabel = new Map(roster.map((s) => [s.student_id, s.email ?? s.name ?? s.student_id]));
            const columnLabel = new Map<number, string>(existingCols.map((c) => [c.id, c.slug]));
            for (const c of createdColumns) columnLabel.set(c.id, c.slug);
            for (const line of describeBulkProblems(
              bulkResult,
              (row: { gradebook_column_id: number; student_id: string }) =>
                `${columnLabel.get(row.gradebook_column_id) ?? `column ${row.gradebook_column_id}`} / ${studentLabel.get(row.student_id) ?? row.student_id}`
            )) {
              logger.warning(line);
            }
          }
          if (args.dryRun && plan.pendingNewColumnCells.length > 0) {
            logger.info(`New column cells to write after creation: ${plan.pendingNewColumnCells.length}`);
          }
          if (plan.unmatchedStudents.length > 0) {
            logger.warning(`Skipped ${plan.unmatchedStudents.length} unmatched student(s)`);
          }
          if (plan.unmappedColumns.length > 0) {
            logger.warning(
              `Skipped ${plan.unmappedColumns.length} unmapped column(s): ${plan.unmappedColumns.join(", ")}`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "history",
      "Inspect audited gradebook configuration changes (policy, columns, groups, topics)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("scope", {
              describe: "Filter history scope",
              choices: ["all", "policy", "columns", "groups", "topics"] as const,
              default: "all"
            })
            .option("search", { describe: "Filter by slug, name, field, or staff actor", type: "string" })
            .option("limit", { describe: "Maximum rows to return (up to 200)", type: "number", default: 50 })
            .option("before", { describe: "Cursor ISO timestamp for pagination (from previous page)", type: "string" })
            .option("before-id", { describe: "Cursor audit row ID for tie-breaking pagination", type: "number" })
        ),
      async (args) => {
        try {
          if (args.limit !== undefined && (!Number.isInteger(args.limit) || (args.limit as number) <= 0)) {
            throw new CLIError("--limit must be a positive integer");
          }
          if (args.beforeId !== undefined && (!Number.isInteger(args.beforeId) || (args.beforeId as number) <= 0)) {
            throw new CLIError("--before-id must be a positive integer");
          }
          const data = await apiCall("gradebook.history", {
            class: args.class as string,
            scope: args.scope,
            search: args.search,
            limit: args.limit,
            ...(args.before ? { before: args.before } : {}),
            ...(args.beforeId !== undefined ? { before_id: args.beforeId } : {})
          });
          if (emitJson(args, data)) return;

          const entries = (data.entries ?? []) as Array<Record<string, unknown>>;
          const nextCursor = data.next_cursor as { before?: string; before_id?: number } | null | undefined;
          logger.step(
            `Gradebook config history for ${data.class.name} (${entries.length} entries, scope=${data.scope})`
          );
          if (entries.length === 0) {
            logger.info("No matching audit entries in this window.");
            if (data.has_more && nextCursor?.before) {
              logger.info(
                `Older audit entries exist. Continue scanning: --before "${nextCursor.before}"${
                  nextCursor.before_id ? ` --before-id ${nextCursor.before_id}` : ""
                }`
              );
            }
            return;
          }
          printTable(
            ["ID", "When", "Actor", "Table", "Action", "Target", "Changed"],
            entries.map((e) => [
              String(e.id ?? ""),
              String(e.created_at ?? "")
                .slice(0, 19)
                .replace("T", " "),
              truncate((e.actor_name as string | null) ?? "-", 20),
              String(e.table_name ?? ""),
              String(e.action ?? ""),
              truncate(String(e.target_label ?? ""), 32),
              truncate(((e.changed_fields as string[] | undefined) ?? []).join(", "), 36)
            ])
          );
          if (data.has_more && nextCursor?.before) {
            logger.info(
              `More entries available. Next page: --before "${nextCursor.before}"${
                nextCursor.before_id ? ` --before-id ${nextCursor.before_id}` : ""
              }`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "Specify a gradebook action");
};

export const handler = () => {};
