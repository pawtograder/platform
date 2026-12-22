/**
 * `pawtograder gradebook schema export|apply` — declarative YAML/JSON sync for
 * gradebook settings, columns, groups, topics, and display order.
 */

import * as fs from "fs";
import * as YAML from "yaml";
import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { CLIError, handleError, logger } from "@/cli/utils/logger";
import { addJsonOption, emitJson, printTable, truncate } from "@/cli/utils/output";
import {
  addClassOption,
  addConfirmOption,
  addWaitOptions,
  extractScenarioList,
  formatPolicyFlags,
  parseListArg,
  parseYamlOrJsonFile,
  printLineTrace,
  type CliLineTraceEntry,
  waitForRecalc
} from "./helpers";

function assertOptionalNonNegativeInt(value: unknown, flagName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CLIError(`${flagName} must be a non-negative integer`);
  }
  return value;
}

function parseSchemaFile(filePath: string): unknown {
  if (!fs.existsSync(filePath)) {
    throw new CLIError(`Schema file not found: ${filePath}`);
  }
  const content = fs.readFileSync(filePath, "utf-8");
  if (filePath.toLowerCase().endsWith(".json")) {
    return JSON.parse(content);
  }
  return YAML.parse(content);
}

export function buildSchemaCommands(yargs: Argv): Argv {
  return yargs
    .command(
      "export",
      "Export gradebook structure (settings, columns, groups, topics, order) as YAML or JSON",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("output", { alias: "o", describe: "Write schema to file (defaults to stdout)", type: "string" })
            .option("format", { describe: "Output format", choices: ["yaml", "json"] as const, default: "yaml" })
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.schema.export", { class: args.class as string });
          if (args.json) {
            emitJson(args, data);
            return;
          }

          const serialized =
            args.format === "json"
              ? JSON.stringify(data.schema, null, 2) + "\n"
              : YAML.stringify(data.schema, { lineWidth: 120 });

          if (args.output) {
            fs.writeFileSync(args.output as string, serialized, "utf-8");
            logger.success(`Exported gradebook schema for ${data.class.name} to ${args.output}`);
          } else {
            process.stdout.write(serialized);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "apply",
      "Apply a declarative gradebook schema YAML/JSON file with diffing and no-op suppression",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addConfirmOption(
              addClassOption(y)
                .option("file", {
                  alias: "f",
                  describe: "Path to YAML or JSON schema file",
                  type: "string",
                  demandOption: true
                })
                .option("prune", {
                  describe: "Delete extra non-assignment columns, groups, and topics not present in the schema",
                  type: "boolean",
                  default: false
                })
                .option("dry-run", {
                  describe: "Compute and display the diff plan without writing",
                  type: "boolean",
                  default: false
                })
            )
          )
        ),
      async (args) => {
        try {
          const schema = parseSchemaFile(args.file as string);

          // The server recomputes the plan from live state and refuses a destructive one (deletions,
          // exposing instructor-only columns) unless this request carries the confirmation.
          const data = await apiCall("gradebook.schema.apply", {
            class: args.class as string,
            schema,
            prune: Boolean(args.prune),
            dry_run: Boolean(args.dryRun),
            confirm: Boolean(args.yes)
          });

          const diff = (data.diff ?? {}) as {
            gradebook_changes?: Record<string, unknown>;
            feature_changes?: Array<{ feature: string; from: boolean; to: boolean }>;
            columns_to_create?: Array<{ slug: string; name: string }>;
            columns_to_update?: Array<{ slug: string; changed_fields: string[] }>;
            columns_to_delete?: Array<{ slug: string; name: string }>;
            groups_changes?: Array<{ action: string; name: string; columns: string[] }>;
            topics_changes?: Array<{ action: string; name: string }>;
            reorder_needed?: boolean;
            warnings?: string[];
            has_destructive_changes?: boolean;
            destructive_reasons?: string[];
            total_operations?: number;
          };

          if (!args.dryRun && args.wait && data.applied) {
            // The apply has committed; a polling failure must not hide its result.
            try {
              data.wait = await waitForRecalc(args.class as string, {
                timeoutSeconds: args.waitTimeout as number,
                quiet: Boolean(args.json)
              });
            } catch (err) {
              data.wait_error = err instanceof Error ? err.message : String(err);
              process.exitCode = 1;
              // stderr, so `--json` stdout stays parseable.
              logger.error(
                `The schema was applied, but waiting for recalculation failed: ${data.wait_error}. ` +
                  "Check with `pawtograder gradebook recalc status`."
              );
            }
          }

          if (emitJson(args, data)) return;

          const refresh = Array.isArray(data.dependency_refresh) ? (data.dependency_refresh as string[]) : [];
          const autoGroup = data.auto_group === true;
          if ((diff.total_operations ?? 0) === 0 && (refresh.length > 0 || autoGroup)) {
            // No schema difference, but stored dependencies are stale or groups will be auto-created.
            logger.step(`${args.dryRun ? "Dry run: would" : "Applied:"} bring the gradebook in line with its schema`);
            if (refresh.length > 0) logger.info(`Refresh stored dependencies: ${refresh.join(", ")}`);
            if (autoGroup) logger.info("Auto-create column groups");
            for (const w of diff.warnings ?? []) logger.warning(w);
            return;
          }

          if ((diff.total_operations ?? 0) === 0) {
            // A requested edit the planner skips (e.g. a score_expression on a rule-managed standing
            // column) yields zero operations plus a warning; that is not "already matches".
            const warnings = diff.warnings ?? [];
            if (warnings.length === 0) {
              logger.success("Gradebook already matches schema (0 operations).");
              return;
            }
            for (const w of warnings) logger.warning(w);
            logger.warning(
              `No changes were ${args.dryRun ? "planned" : "applied"} (0 operations). Any edit skipped in the warning(s) above was not made.`
            );
            return;
          }

          logger.step(
            `${args.dryRun ? "Dry run schema plan" : "Applied gradebook schema"} (${diff.total_operations} operation(s))`
          );

          const gbKeys = Object.keys(diff.gradebook_changes ?? {});
          if (gbKeys.length > 0) logger.info(`Gradebook settings: update ${gbKeys.join(", ")}`);
          for (const f of diff.feature_changes ?? []) {
            logger.info(`Feature ${f.feature}: ${f.from} -> ${f.to}`);
          }
          // Independent of the operation count: enabling groups counts as an operation, but the
          // grouping it triggers is not in the diff.
          if (autoGroup) logger.info("Auto-create column groups (no groups listed; groups are being enabled)");
          if ((diff.columns_to_create?.length ?? 0) > 0) {
            logger.info(
              `Columns to create (${diff.columns_to_create!.length}): ${diff.columns_to_create!.map((c) => c.slug).join(", ")}`
            );
          }
          if ((diff.columns_to_update?.length ?? 0) > 0) {
            logger.info(`Columns to update (${diff.columns_to_update!.length}):`);
            for (const u of diff.columns_to_update!) {
              logger.info(`  ~ ${u.slug}: ${u.changed_fields.join(", ")}`);
            }
          }
          if ((diff.columns_to_delete?.length ?? 0) > 0) {
            logger.warning(
              `Columns to delete (${diff.columns_to_delete!.length}): ${diff.columns_to_delete!.map((c) => c.slug).join(", ")}`
            );
          }
          if ((diff.groups_changes?.length ?? 0) > 0) {
            logger.info(`Groups (${diff.groups_changes!.length}):`);
            for (const g of diff.groups_changes!) {
              const extra: string[] = [];
              const gMeta = g as { summary_column?: string | null; collapsed_mode?: string };
              if (gMeta.summary_column) extra.push(`summary=${gMeta.summary_column}`);
              if (gMeta.collapsed_mode && gMeta.collapsed_mode !== "auto") extra.push(`mode=${gMeta.collapsed_mode}`);
              const suffix = extra.length > 0 ? ` [${extra.join(", ")}]` : "";
              logger.info(
                `  ${g.action === "create" ? "+" : g.action === "delete" ? "-" : "~"} ${g.name} (${g.columns.length} cols)${suffix}`
              );
            }
          }
          if ((diff.topics_changes?.length ?? 0) > 0) {
            logger.info(`Topics (${diff.topics_changes!.length}):`);
            for (const t of diff.topics_changes!) {
              logger.info(`  ${t.action === "create" ? "+" : t.action === "delete" ? "-" : "~"} ${t.name}`);
            }
          }
          if (diff.reorder_needed) {
            logger.info("Column order: will reorder columns to match schema.");
          }
          for (const w of diff.warnings ?? []) {
            logger.warning(w);
          }
          if (args.dryRun && diff.has_destructive_changes) {
            logger.warning(`Applying this plan needs --yes: ${(diff.destructive_reasons ?? []).join("; ")}`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "simulate",
      "Simulate a draft (or live) gradebook schema across synthetic and/or real student scenarios without saving (read-only)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("file", {
              alias: "f",
              describe: "Path to draft YAML/JSON schema file (omit to simulate the live gradebook schema)",
              type: "string"
            })
            .option("samples", {
              describe:
                "Path to YAML/JSON file of synthetic student scenarios ([{ name, cells, assignments?, expect? }])",
              type: "string"
            })
            .option("student", {
              describe: "Also simulate specific real roster student(s) against the draft schema",
              type: "array"
            })
            .option("sample", {
              describe: "Also simulate N sample active students from the roster (max 25)",
              type: "number"
            })
            .option("view", {
              describe: "Simulate instructor (private) or student (public) visibility",
              choices: ["private", "public"] as const,
              default: "private"
            })
            .option("trace", {
              describe: "Print line-by-line statement traces for all calculated columns",
              type: "boolean",
              default: false
            })
            .option("trace-columns", {
              describe: "Print line-by-line traces only for specific calculated column slug(s)",
              type: "array"
            })
            .option("columns", {
              describe: "Limit table output to specific column slug(s)",
              type: "array"
            })
            .option("projection-mode", {
              describe: "Override grading_policy bonus projection mode",
              choices: ["assume_available", "base_only"] as const
            })
            .option("now", {
              describe: "ISO timestamp for grading_policy retake budgets with binding_from",
              type: "string"
            })
        ),
      async (args) => {
        try {
          const schema = args.file ? parseSchemaFile(args.file as string) : undefined;
          const samples = args.samples
            ? extractScenarioList(parseYamlOrJsonFile(args.samples as string, "Samples"), args.samples as string, [
                "samples",
                "students",
                "scenarios"
              ])
            : [];
          const students = parseListArg(args.student);
          const traceColumns = parseListArg(args.traceColumns);
          const traceOpt: boolean | string[] = traceColumns.length > 0 ? traceColumns : Boolean(args.trace);
          const displayCols = parseListArg(args.columns);
          const sampleNum = assertOptionalNonNegativeInt(args.sample, "--sample");

          const data = await apiCall("gradebook.schema.simulate", {
            class: args.class as string,
            ...(schema !== undefined ? { schema } : {}),
            ...(samples.length > 0 ? { samples } : {}),
            ...(students.length > 0 ? { students } : {}),
            ...(sampleNum !== undefined ? { sample: sampleNum } : {}),
            view: args.view,
            trace: traceOpt,
            ...(args.projectionMode ? { projection_mode: args.projectionMode } : {}),
            ...(args.now ? { now: args.now } : {})
          });

          const summary = (data.summary ?? {}) as {
            student_count?: number;
            eval_error_count?: number;
            assertion_checked?: number;
            assertion_failed?: number;
            all_passed?: boolean;
          };

          if (emitJson(args, data)) {
            if (!data.valid || !summary.all_passed) process.exitCode = 1;
            return;
          }

          if (!data.valid) {
            logger.error("Draft gradebook schema validation failed:");
            for (const err of (data.schema_errors ?? []) as string[]) logger.error(`  - Schema: ${err}`);
            for (const dep of (data.dependency_errors ?? []) as Array<{ column: string; errors: string[] }>) {
              for (const err of dep.errors) logger.error(`  - Column "${dep.column}": ${err}`);
            }
            for (const ren of (data.render_errors ?? []) as Array<{ column: string; error: string }>) {
              logger.error(`  - Render "${ren.column}": ${ren.error}`);
            }
            for (const pe of (data.policy_errors ?? []) as string[]) logger.error(`  - Policy: ${pe}`);
            process.exitCode = 1;
            return;
          }

          const evalOrder = (data.evaluation_order ?? []) as string[];
          logger.success(
            `Simulated schema for ${data.class.name} (${viewLabel(data.view)} view, ${evalOrder.length} calculated column(s), ${summary.student_count ?? 0} student scenario(s))`
          );
          if (evalOrder.length > 0) {
            logger.info(`Evaluation order: ${evalOrder.join(" -> ")}`);
          }
          for (const w of (data.warnings ?? []) as string[]) logger.warning(w);

          const allCols = (data.columns ?? []) as Array<{ slug: string; name: string; kind: string }>;
          const shownCols = displayCols.length > 0 ? allCols.filter((c) => displayCols.includes(c.slug)) : allCols;
          const simStudents = (data.students ?? []) as Array<Record<string, unknown>>;

          if (simStudents.length > 0 && shownCols.length > 0) {
            const headers = ["Student", ...shownCols.map((c) => c.slug)];
            const rows = simStudents.map((st) => {
              const colMap = (st.columns ?? {}) as Record<string, Record<string, unknown>>;
              return [
                truncate(String(st.name ?? st.id), 24),
                ...shownCols.map((c) => {
                  const cell = colMap[c.slug];
                  if (!cell) return null;
                  if (cell.error) return `ERR: ${truncate(String(cell.error), 20)}`;
                  if (cell.is_excused) return "excused";
                  if (cell.is_missing && cell.effective_score === null) return "missing";
                  const scoreStr =
                    cell.effective_score === null || cell.effective_score === undefined
                      ? "—"
                      : typeof cell.effective_score === "number"
                        ? Number(cell.effective_score.toFixed(2)).toString()
                        : String(cell.effective_score);
                  if (cell.rendered && String(cell.rendered) !== scoreStr) {
                    return `${scoreStr} (${cell.rendered})`;
                  }
                  return scoreStr;
                })
              ];
            });
            printTable(headers, rows);
          }

          const policyStudents = simStudents.filter((st) => st.policy != null);
          if (policyStudents.length > 0) {
            logger.step("Grading policy standing:");
            printTable(
              ["Student", "Highest Reachable", "Without Bonuses", "Earned So Far", "Locked In", "Flags", "Next Step"],
              policyStudents.map((st) => {
                const p = st.policy as Record<string, unknown>;
                const nextSteps = (p.next_steps ?? []) as string[];
                return [
                  truncate(String(st.name ?? st.id), 24),
                  String(p.highest_reachable ?? ""),
                  String(p.without_bonuses ?? ""),
                  String(p.earned_so_far ?? ""),
                  String(p.locked_in ?? ""),
                  formatPolicyFlags(p.triage_flags as Record<string, unknown>),
                  truncate(nextSteps[0] ?? "", 48)
                ];
              })
            );
          }

          // Print line traces if requested
          for (const st of simStudents) {
            const colMap = (st.columns ?? {}) as Record<string, Record<string, unknown>>;
            for (const c of allCols) {
              const cell = colMap[c.slug];
              const lines = cell?.line_results as CliLineTraceEntry[] | undefined;
              if (lines && lines.length > 0) {
                printLineTrace(`Trace [${String(st.name ?? st.id)}] -> ${c.slug}:`, lines);
              }
            }
          }

          // Print eval errors & assertion results
          for (const st of simStudents) {
            const evalErrs = (st.eval_errors ?? []) as Array<{ column: string; error: string }>;
            for (const err of evalErrs) {
              logger.error(`[${String(st.name ?? st.id)}] ${err.column}: ${err.error}`);
            }
            const assertions = st.assertions as
              | { checked: number; passed: boolean; failures: Array<{ message: string }> }
              | undefined;
            if (assertions && assertions.failures.length > 0) {
              for (const f of assertions.failures) {
                logger.error(`FAIL [${String(st.name ?? st.id)}] ${f.message}`);
              }
            }
          }

          if ((summary.assertion_checked ?? 0) > 0) {
            if ((summary.assertion_failed ?? 0) === 0) {
              logger.success(`All ${summary.assertion_checked} expectation(s) passed.`);
            } else {
              logger.error(`${summary.assertion_failed} of ${summary.assertion_checked} expectation(s) failed.`);
            }
          }

          if (!summary.all_passed) process.exitCode = 1;
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "Specify a schema action (export, simulate, or apply)");
}

function viewLabel(v: unknown): string {
  return v === "public" ? "public" : "private";
}
