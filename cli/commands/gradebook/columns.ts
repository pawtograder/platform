/* eslint-disable no-console */
/**
 * `pawtograder gradebook columns ...` subcommands.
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
  parseCliOverrides,
  parseListArg,
  parseYamlOrJsonFile,
  printLineTrace,
  type CliLineTraceEntry,
  readInlineOrFile,
  requireConfirmation,
  waitForRecalc
} from "./helpers";

function assertOptionalFiniteNumber(value: unknown, flagName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new CLIError(`${flagName} must be a valid number`);
  }
  return value;
}

function assertOptionalNonNegativeInt(value: unknown, flagName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CLIError(`${flagName} must be a non-negative integer`);
  }
  return value;
}

function parseScaleInput(
  inline: string | undefined,
  filePath: string | undefined,
  clear: boolean | undefined
): unknown {
  if (clear) {
    if (inline !== undefined || filePath !== undefined) {
      throw new CLIError("Cannot combine --clear-scale with --scale or --scale-file.");
    }
    return null;
  }
  const raw = readInlineOrFile(inline, filePath, "scale");
  if (raw === undefined) return undefined;
  try {
    return filePath && !filePath.toLowerCase().endsWith(".json") ? YAML.parse(raw) : JSON.parse(raw);
  } catch (e) {
    throw new CLIError(`Invalid scale JSON/YAML: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function buildColumnsCommands(yargs: Argv): Argv {
  return yargs
    .command(
      "list",
      "List gradebook columns in display order",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("group", { describe: "Filter by column group ID or name", type: "string" })
            .option("topic", { describe: "Filter by topic ID or name", type: "string" })
            .option("columns", {
              describe: "Filter by column id, slug, or glob (comma-separated or repeated)",
              type: "array"
            })
            .option("released", { describe: "Filter by released state (true|false)", type: "boolean" })
            .option("calculated", { describe: "Filter by calculated vs manual (true|false)", type: "boolean" })
            .option("instructor-only", { describe: "Filter by instructor-only state (true|false)", type: "boolean" })
            .option("locked", { describe: "Filter by locked/closed state (true|false)", type: "boolean" })
            .option("pinned", { describe: "Filter by pinned state (true|false)", type: "boolean" })
            .option("scaled", { describe: "Filter by categorical scale presence (true|false)", type: "boolean" })
            .option("optional", { describe: "Filter by optional_for_completeness (true|false)", type: "boolean" })
            .option("stats", {
              describe: "Include aggregate cell statistics per column",
              type: "boolean",
              default: false
            })
        ),
      async (args) => {
        try {
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.columns.list", {
            class: args.class as string,
            group: args.group,
            topic: args.topic,
            columns: cols.length > 0 ? cols : undefined,
            released: args.released,
            calculated: args.calculated,
            instructor_only: args.instructorOnly,
            locked: args.locked,
            pinned: args.pinned,
            scaled: args.scaled,
            optional: args.optional,
            include_stats: Boolean(args.stats)
          });
          if (emitJson(args, data)) return;

          const columns = (data.columns ?? []) as Array<Record<string, unknown>>;
          logger.step(`Gradebook columns for ${data.class.name} (${columns.length})`);
          if (columns.length === 0) {
            logger.info("No matching columns.");
            return;
          }

          if (args.stats) {
            printTable(
              ["#", "Slug", "Name", "Kind", "Max", "Group", "Topic", "Rel", "Graded", "Missing", "Avg"],
              columns.map((c) => {
                const st = (c.stats ?? {}) as Record<string, unknown>;
                return [
                  c.sort_order as number | null,
                  c.slug as string,
                  truncate(c.name as string, 28),
                  c.kind as string,
                  c.max_score as number | null,
                  truncate(c.group_name as string | null, 18),
                  c.topic_name
                    ? `${truncate(c.topic_name as string, 16)} (#${c.attempt_number})`
                    : c.standing_for_topic_name
                      ? `Standing: ${truncate(c.standing_for_topic_name as string, 14)}`
                      : null,
                  c.instructor_only ? "Instr" : c.released ? "Yes" : "No",
                  st.graded_count as number | null,
                  st.missing_count as number | null,
                  st.avg_score as number | null
                ];
              })
            );
          } else {
            printTable(
              ["#", "ID", "Slug", "Name", "Kind", "Max", "Group", "Topic", "Released"],
              columns.map((c) => [
                c.sort_order as number | null,
                c.id as number,
                c.slug as string,
                truncate(c.name as string, 32),
                c.kind as string,
                c.max_score as number | null,
                truncate(c.group_name as string | null, 20),
                c.topic_name
                  ? `${truncate(c.topic_name as string, 18)} (#${c.attempt_number})`
                  : c.standing_for_topic_name
                    ? `Standing (${c.standing_rule ?? "custom"}): ${truncate(c.standing_for_topic_name as string, 14)}`
                    : null,
                c.instructor_only ? "Instructor-only" : c.released ? "Yes" : "No"
              ])
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "get <column>",
      "Show full details, expressions, dependencies, and stats for a column",
      (y) =>
        addJsonOption(
          addClassOption(y).positional("column", {
            describe: "Column ID, slug, or exact name",
            type: "string",
            demandOption: true
          })
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.columns.get", {
            class: args.class as string,
            column: args.column as string
          });
          if (emitJson(args, data)) return;

          const col = data.column as Record<string, unknown>;
          const stats = (data.stats ?? {}) as Record<string, unknown>;
          const dependents = (data.dependents ?? []) as Array<{ id: number; slug: string; name: string }>;

          logger.step(`${col.name} (${col.slug})`);
          logger.info(`ID: ${col.id}  |  Sort order: ${col.sort_order ?? "-"}  |  Kind: ${col.kind}`);
          logger.info(
            `Max score: ${col.max_score ?? "-"}  |  Released: ${col.released ? "Yes" : "No"}  |  Instructor-only: ${col.instructor_only ? "Yes" : "No"}`
          );
          logger.info(
            `Locked: ${col.is_locked ? "Yes" : "No"}  |  Closes at: ${col.closes_at ? String(col.closes_at) : "-"}  |  Pinned: ${col.pin_order != null ? `#${col.pin_order}` : "No"}  |  Optional for completeness: ${col.optional_for_completeness ? "Yes" : "No"}`
          );
          if (data.is_final_grade_column) logger.info("Final grade column: Yes");
          if (
            col.scale &&
            typeof col.scale === "object" &&
            Array.isArray((col.scale as { entries?: unknown[] }).entries)
          ) {
            const entries = (
              col.scale as { entries: Array<{ value: number; label: string; short_label?: string; tone: string }> }
            ).entries;
            logger.info(
              `Scale: ${entries.map((e) => `${e.value}=${e.label}${e.short_label ? ` (${e.short_label})` : ""} [${e.tone}]`).join(", ")}`
            );
          }
          if (col.group_name) logger.info(`Group: ${col.group_name} (id=${col.group_id})`);
          if (col.topic_name) logger.info(`Topic attempt: ${col.topic_name} #${col.attempt_number}`);
          if (col.standing_for_topic_name) {
            logger.info(`Topic standing: ${col.standing_for_topic_name} (rule: ${col.standing_rule ?? "custom"})`);
          }
          if (col.description) logger.info(`Description: ${col.description}`);
          if (col.score_expression) {
            logger.blank();
            logger.info("Score expression:");
            console.log(`   ${String(col.score_expression).replace(/\n/g, "\n   ")}`);
          }
          if (col.render_expression) {
            logger.blank();
            logger.info("Render expression:");
            console.log(`   ${String(col.render_expression).replace(/\n/g, "\n   ")}`);
          }
          if (dependents.length > 0) {
            logger.blank();
            logger.info(`Referenced by: ${dependents.map((d) => d.slug).join(", ")}`);
          }
          if (Object.keys(stats).length > 0) {
            logger.blank();
            logger.info(
              `Active students: ${stats.total_cells ?? 0} total, ${stats.graded_count ?? 0} graded, ${stats.missing_count ?? 0} missing, ${stats.excused_count ?? 0} excused, ${stats.overridden_count ?? 0} overridden`
            );
            if (stats.avg_score !== null && stats.avg_score !== undefined) {
              logger.info(`Score range: min=${stats.min_score}, avg=${stats.avg_score}, max=${stats.max_score}`);
            }
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "create",
      "Create a manual or calculated gradebook column",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addClassOption(y)
              .option("name", { describe: "Display name for the column", type: "string", demandOption: true })
              .option("slug", { describe: "Unique immutable column slug", type: "string", demandOption: true })
              .option("max-score", { describe: "Maximum score (number)", type: "number" })
              .option("description", { describe: "Column description", type: "string" })
              .option("score-expression", { describe: "MathJS score expression (calculated column)", type: "string" })
              .option("score-expression-file", { describe: "Read score expression from file", type: "string" })
              .option("render-expression", { describe: "MathJS render expression", type: "string" })
              .option("render-expression-file", { describe: "Read render expression from file", type: "string" })
              .option("released", { describe: "Release column immediately", type: "boolean", default: false })
              .option("instructor-only", { describe: "Mark column instructor-only", type: "boolean", default: false })
              .option("show-max-score", { describe: "Display max score", type: "boolean", default: true })
              .option("show-calculated-ranges", {
                describe: "Show calculated score ranges",
                type: "boolean",
                default: false
              })
              .option("scale", { describe: "Categorical scale JSON (GradebookColumnScaleV1)", type: "string" })
              .option("scale-file", { describe: "Read categorical scale JSON or YAML from file", type: "string" })
              .option("optional-for-completeness", {
                describe: "Blank/missing cells never mark dependent columns incomplete",
                type: "boolean",
                default: false
              })
              .option("pin-order", {
                describe: "Pin column in summary views (non-negative integer; lower appears first)",
                type: "number"
              })
              .option("locked", {
                describe: "Mark column closed/locked for grading policy math",
                type: "boolean",
                default: false
              })
              .option("closes-at", {
                describe: "Scheduled close timestamp (ISO-8601); blank scores count as missing once reached",
                type: "string"
              })
              .option("group", { describe: "Assign to existing (or create new) column group name", type: "string" })
              .option("topic", { describe: "Assign as an attempt for topic ID or name", type: "string" })
              .option("attempt", { describe: "Topic attempt number (defaults to next available)", type: "number" })
              .option("sort-order", { describe: "Explicit 0-based position", type: "number" })
              .option("dry-run", { describe: "Validate without creating", type: "boolean", default: false })
          )
        ),
      async (args) => {
        try {
          if (args.released && args.instructorOnly) {
            throw new CLIError("Cannot combine --released with --instructor-only.");
          }
          const maxScore = assertOptionalFiniteNumber(args.maxScore, "--max-score");
          const pinOrder = assertOptionalNonNegativeInt(args.pinOrder, "--pin-order");
          const sortOrder = assertOptionalNonNegativeInt(args.sortOrder, "--sort-order");
          const attemptNumber = assertOptionalNonNegativeInt(args.attempt, "--attempt");
          const scoreExpr = readInlineOrFile(
            args.scoreExpression as string | undefined,
            args.scoreExpressionFile as string | undefined,
            "score-expression"
          );
          const renderExpr = readInlineOrFile(
            args.renderExpression as string | undefined,
            args.renderExpressionFile as string | undefined,
            "render-expression"
          );
          const scale = parseScaleInput(args.scale as string | undefined, args.scaleFile as string | undefined, false);

          const data = await apiCall("gradebook.columns.create", {
            class: args.class as string,
            name: args.name,
            slug: args.slug,
            max_score: maxScore,
            description: args.description,
            score_expression: scoreExpr,
            render_expression: renderExpr,
            released: args.released,
            instructor_only: args.instructorOnly,
            show_max_score: args.showMaxScore,
            show_calculated_ranges: args.showCalculatedRanges,
            ...(scale !== undefined ? { scale } : {}),
            optional_for_completeness: args.optionalForCompleteness,
            ...(pinOrder !== undefined ? { pin_order: pinOrder } : {}),
            is_locked: args.locked,
            ...(args.closesAt !== undefined ? { closes_at: args.closesAt } : {}),
            group: args.group,
            topic: args.topic,
            attempt_number: attemptNumber,
            sort_order: sortOrder,
            dry_run: args.dryRun
          });

          if (!args.dryRun && args.wait && scoreExpr) {
            data.wait = await waitForRecalc(args.class as string, {
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }

          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.success(`Dry run valid: would create column "${args.slug}" (${args.name})`);
          } else {
            const col = data.column as Record<string, unknown>;
            logger.success(`Created column "${col.slug}" (id=${col.id})`);
          }
          const deps = (data.matched_column_dependencies ?? []) as string[];
          if (deps.length > 0) logger.info(`Column dependencies: ${deps.join(", ")}`);
          for (const w of (data.warnings ?? []) as string[]) logger.warning(w);
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "update <column>",
      "Update a gradebook column's metadata or expressions",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addClassOption(y)
              .positional("column", { describe: "Column ID, slug, or exact name", type: "string", demandOption: true })
              .option("name", { describe: "New display name", type: "string" })
              .option("description", { describe: "New description", type: "string" })
              .option("max-score", { describe: "New maximum score", type: "number" })
              .option("score-expression", { describe: "New MathJS score expression", type: "string" })
              .option("score-expression-file", { describe: "Read new score expression from file", type: "string" })
              .option("clear-score-expression", {
                describe: "Clear score expression (convert to manual)",
                type: "boolean",
                default: false
              })
              .option("render-expression", { describe: "New MathJS render expression", type: "string" })
              .option("render-expression-file", { describe: "Read new render expression from file", type: "string" })
              .option("clear-render-expression", {
                describe: "Clear render expression",
                type: "boolean",
                default: false
              })
              .option("instructor-only", { describe: "Set instructor-only flag", type: "boolean" })
              .option("show-max-score", { describe: "Show max score", type: "boolean" })
              .option("show-calculated-ranges", { describe: "Show calculated ranges", type: "boolean" })
              .option("scale", { describe: "Categorical scale JSON (GradebookColumnScaleV1)", type: "string" })
              .option("scale-file", { describe: "Read categorical scale JSON or YAML from file", type: "string" })
              .option("clear-scale", {
                describe: "Clear categorical scale (revert to numeric)",
                type: "boolean",
                default: false
              })
              .option("optional-for-completeness", {
                describe: "Set optional_for_completeness flag (true|false)",
                type: "boolean"
              })
              .option("pin-order", {
                describe: "Pin column in summary views (non-negative integer)",
                type: "number"
              })
              .option("unpin", {
                describe: "Clear pin_order (unpin column)",
                type: "boolean",
                default: false
              })
              .option("locked", { describe: "Set closed/locked state (true|false)", type: "boolean" })
              .option("closes-at", {
                describe: "Set scheduled close timestamp (ISO-8601)",
                type: "string"
              })
              .option("clear-closes-at", {
                describe: "Clear scheduled closes_at timestamp",
                type: "boolean",
                default: false
              })
              .option("dry-run", { describe: "Validate and show diff without saving", type: "boolean", default: false })
          )
        ),
      async (args) => {
        try {
          if (args.unpin && args.pinOrder !== undefined) {
            throw new CLIError("Cannot combine --unpin with --pin-order.");
          }
          if (args.clearClosesAt && args.closesAt !== undefined) {
            throw new CLIError("Cannot combine --clear-closes-at with --closes-at.");
          }
          const scoreExpr = args.clearScoreExpression
            ? null
            : readInlineOrFile(
                args.scoreExpression as string | undefined,
                args.scoreExpressionFile as string | undefined,
                "score-expression"
              );
          const renderExpr = args.clearRenderExpression
            ? null
            : readInlineOrFile(
                args.renderExpression as string | undefined,
                args.renderExpressionFile as string | undefined,
                "render-expression"
              );
          const scale = parseScaleInput(
            args.scale as string | undefined,
            args.scaleFile as string | undefined,
            Boolean(args.clearScale)
          );

          const maxScore = assertOptionalFiniteNumber(args.maxScore, "--max-score");
          const pinOrder = assertOptionalNonNegativeInt(args.pinOrder, "--pin-order");

          const payload: Record<string, unknown> = {
            class: args.class as string,
            column: args.column as string,
            dry_run: args.dryRun
          };
          if (args.name !== undefined) payload.name = args.name;
          if (args.description !== undefined) payload.description = args.description;
          if (maxScore !== undefined) payload.max_score = maxScore;
          if (scoreExpr !== undefined) payload.score_expression = scoreExpr;
          if (renderExpr !== undefined) payload.render_expression = renderExpr;
          if (args.instructorOnly !== undefined) payload.instructor_only = args.instructorOnly;
          if (args.showMaxScore !== undefined) payload.show_max_score = args.showMaxScore;
          if (args.showCalculatedRanges !== undefined) payload.show_calculated_ranges = args.showCalculatedRanges;
          if (scale !== undefined) payload.scale = scale;
          if (args.optionalForCompleteness !== undefined) {
            payload.optional_for_completeness = args.optionalForCompleteness;
          }
          if (args.unpin) payload.pin_order = null;
          else if (pinOrder !== undefined) payload.pin_order = pinOrder;
          if (args.locked !== undefined) payload.is_locked = args.locked;
          if (args.clearClosesAt) payload.closes_at = null;
          else if (args.closesAt !== undefined) payload.closes_at = args.closesAt;

          const data = await apiCall("gradebook.columns.update", payload);

          const changedRecord = (data.changes ?? {}) as Record<string, unknown>;
          const triggersRecalc =
            "score_expression" in changedRecord ||
            "max_score" in changedRecord ||
            "optional_for_completeness" in changedRecord ||
            "instructor_only" in changedRecord ||
            "is_locked" in changedRecord ||
            "closes_at" in changedRecord;
          if (!args.dryRun && args.wait && data.updated && triggersRecalc) {
            data.wait = await waitForRecalc(args.class as string, {
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }

          if (emitJson(args, data)) return;
          const changedKeys = Object.keys((data.changes ?? {}) as Record<string, unknown>);
          if (changedKeys.length === 0) {
            logger.info("No changes detected.");
            return;
          }
          if (args.dryRun) {
            logger.step(`Dry run: would update ${changedKeys.join(", ")} on "${args.column}"`);
          } else {
            logger.success(`Updated ${changedKeys.join(", ")} on "${args.column}"`);
          }
          for (const w of (data.warnings ?? []) as string[]) logger.warning(w);
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "delete <columns..>",
      "Delete one or more gradebook columns (by ID, slug, or glob)",
      (y) =>
        addJsonOption(
          addConfirmOption(
            addClassOption(y)
              .positional("columns", {
                describe: "Column ID(s), slug(s), or glob(s)",
                type: "string",
                array: true,
                demandOption: true
              })
              .option("force", {
                describe: "Allow deleting columns referenced by other columns or final_grade_column",
                type: "boolean",
                default: false
              })
              .option("dry-run", {
                describe: "Preview columns to delete without deleting",
                type: "boolean",
                default: false
              })
          )
        ),
      async (args) => {
        try {
          requireConfirmation(args, "delete gradebook column(s)");
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.columns.delete", {
            class: args.class as string,
            columns: cols,
            force: Boolean(args.force),
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            const would = (data.would_delete ?? []) as Array<{ id: number; slug: string; name: string }>;
            logger.step(`Dry run: would delete ${would.length} column(s)`);
            for (const c of would) logger.info(`- ${c.slug} (${c.name}, id=${c.id})`);
          } else {
            const deleted = (data.deleted ?? []) as Array<{ id: number; slug: string; name: string }>;
            logger.success(`Deleted ${deleted.length} column(s): ${deleted.map((c) => c.slug).join(", ")}`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "release <columns..>",
      "Release gradebook column(s) to students",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addConfirmOption(
              addClassOption(y)
                .positional("columns", {
                  describe: "Column ID(s), slug(s), or glob(s)",
                  type: "string",
                  array: true,
                  demandOption: true
                })
                .option("release-instructor-only", {
                  describe: "Permanently convert instructor-only column(s) to student-visible and release",
                  type: "boolean",
                  default: false
                })
                .option("dry-run", {
                  describe: "Preview release changes without saving",
                  type: "boolean",
                  default: false
                })
            )
          )
        ),
      async (args) => {
        try {
          if (args.releaseInstructorOnly) {
            requireConfirmation(args, "permanently convert instructor-only column(s) to student-visible and release");
          }
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.columns.release", {
            class: args.class as string,
            columns: cols,
            released: true,
            release_instructor_only: Boolean(args.releaseInstructorOnly),
            dry_run: Boolean(args.dryRun)
          });
          if (!args.dryRun && args.wait && ((data.changed as unknown[])?.length ?? 0) > 0) {
            data.wait = await waitForRecalc(args.class as string, {
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            const list = (data.would_change ?? []) as Array<{ slug: string; was_instructor_only: boolean }>;
            logger.step(
              `Dry run: would release ${list.length} column(s) (${(data.unchanged as unknown[]).length} already released)`
            );
            for (const c of list) {
              logger.info(`- ${c.slug}${c.was_instructor_only ? " (converting from instructor-only)" : ""}`);
            }
          } else {
            const changed = (data.changed ?? []) as Array<{ slug: string }>;
            logger.success(
              `Released ${changed.length} column(s) (${(data.unchanged as unknown[]).length} already released)`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "unrelease <columns..>",
      "Hide released gradebook column(s) from students",
      (y) =>
        addJsonOption(
          addConfirmOption(
            addClassOption(y)
              .positional("columns", {
                describe: "Column ID(s), slug(s), or glob(s)",
                type: "string",
                array: true,
                demandOption: true
              })
              .option("dry-run", {
                describe: "Preview unrelease changes without saving",
                type: "boolean",
                default: false
              })
          )
        ),
      async (args) => {
        try {
          requireConfirmation(args, "unrelease gradebook column(s)");
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.columns.release", {
            class: args.class as string,
            columns: cols,
            released: false,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            const list = (data.would_change ?? []) as Array<{ slug: string }>;
            logger.step(`Dry run: would unrelease ${list.length} column(s)`);
          } else {
            const changed = (data.changed ?? []) as Array<{ slug: string }>;
            logger.success(
              `Unreleased ${changed.length} column(s) (${(data.unchanged as unknown[]).length} already unreleased)`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "lock <columns..>",
      "Mark gradebook column(s) closed/locked (blank scores count as missing, not upcoming)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .positional("columns", {
              describe: "Column ID(s), slug(s), or glob(s)",
              type: "string",
              array: true,
              demandOption: true
            })
            .option("dry-run", { describe: "Preview lock changes without saving", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.columns.set_locked", {
            class: args.class as string,
            columns: cols,
            locked: true,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          const already = (data.already_in_state as unknown[])?.length ?? 0;
          if (args.dryRun) {
            const list = (data.would_update ?? []) as Array<{ slug: string }>;
            logger.step(`Dry run: would lock ${list.length} column(s) (${already} already locked)`);
            for (const c of list) logger.info(`- ${c.slug}`);
          } else {
            const list = (data.updated ?? []) as Array<{ slug: string }>;
            logger.success(`Locked ${list.length} column(s) (${already} already locked)`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "unlock <columns..>",
      "Clear manual lock on gradebook column(s) (blank scores count as upcoming unless closed by a past closes_at deadline)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .positional("columns", {
              describe: "Column ID(s), slug(s), or glob(s)",
              type: "string",
              array: true,
              demandOption: true
            })
            .option("dry-run", { describe: "Preview unlock changes without saving", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.columns.set_locked", {
            class: args.class as string,
            columns: cols,
            locked: false,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;

          type UnlockCol = { slug: string; closes_at?: string | null };
          const nowMs = Date.now();
          const isScheduledClosed = (c: UnlockCol): boolean => {
            if (!c.closes_at) return false;
            const ms = Date.parse(c.closes_at);
            return Number.isFinite(ms) && ms <= nowMs;
          };

          const alreadyList = (data.already_in_state ?? []) as UnlockCol[];
          const alreadyScheduledClosed = alreadyList.filter(isScheduledClosed);
          const alreadyOpenCount = alreadyList.length - alreadyScheduledClosed.length;

          const alreadyParts: string[] = [];
          if (alreadyOpenCount > 0 || alreadyScheduledClosed.length === 0) {
            alreadyParts.push(`${alreadyOpenCount} already open`);
          }
          if (alreadyScheduledClosed.length > 0) {
            alreadyParts.push(
              `${alreadyScheduledClosed.length} not manually locked (still closed by scheduled closes_at deadline)`
            );
          }
          const alreadySummary = alreadyParts.join(", ");

          const targetList = (args.dryRun ? (data.would_update ?? []) : (data.updated ?? [])) as UnlockCol[];
          const unlockedScheduledClosed = targetList.filter(isScheduledClosed);

          if (args.dryRun) {
            logger.step(`Dry run: would clear manual lock on ${targetList.length} column(s) (${alreadySummary})`);
            for (const c of targetList) logger.info(`- ${c.slug}`);
          } else {
            logger.success(`Cleared manual lock on ${targetList.length} column(s) (${alreadySummary})`);
          }

          if (alreadyScheduledClosed.length > 0) {
            const detail = alreadyScheduledClosed.map((c) => `${c.slug} (closes_at=${c.closes_at})`).join(", ");
            logger.warning(
              `Not manually locked, but currently closed by scheduled closes_at deadline: ${detail}. Use \`pawtograder gradebook columns update <column> --clear-closes-at\` to remove an expired deadline.`
            );
          }
          if (unlockedScheduledClosed.length > 0) {
            const detail = unlockedScheduledClosed.map((c) => `${c.slug} (closes_at=${c.closes_at})`).join(", ");
            logger.warning(
              `${args.dryRun ? "Would remain" : "Still"} closed by scheduled closes_at deadline even without a manual lock: ${detail}. Use \`pawtograder gradebook columns update <column> --clear-closes-at\` to remove an expired deadline.`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "reorder",
      "Reorder gradebook columns (with automatic group compaction)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("order", {
              describe: "Ordered list of column slugs or IDs (comma-separated or repeated)",
              type: "array"
            })
            .option("file", { describe: "File containing one column slug/ID per line", type: "string" })
            .option("strict", {
              describe: "Fail if any existing column is omitted from the order list",
              type: "boolean",
              default: false
            })
            .option("dry-run", {
              describe: "Preview resulting column order without saving",
              type: "boolean",
              default: false
            })
        ),
      async (args) => {
        try {
          let order = parseListArg(args.order);
          if (args.file) {
            if (!fs.existsSync(args.file as string)) throw new CLIError(`Order file not found: ${args.file}`);
            const lines = fs
              .readFileSync(args.file as string, "utf-8")
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((l) => l.length > 0 && !l.startsWith("#"));
            order = [...order, ...lines];
          }
          if (order.length === 0) throw new CLIError("Specify --order <slugs...> or --file <path>");
          const data = await apiCall("gradebook.columns.reorder", {
            class: args.class as string,
            order,
            strict: Boolean(args.strict),
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          const resultOrder = (data.order ?? []) as Array<{ sort_order: number; slug: string; name: string }>;
          logger.success(
            args.dryRun
              ? `Dry run: ${resultOrder.length} column(s) ordered`
              : `Reordered ${resultOrder.length} column(s)`
          );
          printTable(
            ["#", "Slug", "Name"],
            resultOrder.map((c) => [c.sort_order, c.slug, truncate(c.name, 40)])
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "move <column>",
      "Move a single column left, right, before, or after another column",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .positional("column", { describe: "Column ID, slug, or exact name", type: "string", demandOption: true })
            .option("left", { describe: "Move one position left", type: "boolean", default: false })
            .option("right", { describe: "Move one position right", type: "boolean", default: false })
            .option("before", { describe: "Place immediately before this column slug/ID", type: "string" })
            .option("after", { describe: "Place immediately after this column slug/ID", type: "string" })
            .option("dry-run", { describe: "Preview without saving", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const direction = args.left ? "left" : args.right ? "right" : undefined;
          const data = await apiCall("gradebook.columns.move", {
            class: args.class as string,
            column: args.column as string,
            direction,
            before: args.before,
            after: args.after,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          logger.success(args.dryRun ? `Dry run: would move "${args.column}"` : `Moved column "${args.column}"`);
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "auto-layout",
      "Arrange columns topologically by dependencies and compact groups",
      (y) =>
        addJsonOption(
          addClassOption(y).option("dry-run", {
            describe: "Preview without changing order",
            type: "boolean",
            default: false
          })
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.columns.auto_layout", {
            class: args.class as string,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.info(String(data.message ?? "Dry run complete."));
          } else {
            const cols = (data.columns ?? []) as Array<{ sort_order: number; slug: string; name: string }>;
            logger.success(`Auto-layout complete (${cols.length} columns)`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "convert-missing <columns..>",
      "Convert missing/empty scores to 0 (sets override on calculated columns) and recalculate dependents",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addConfirmOption(
              addClassOption(y)
                .positional("columns", {
                  describe: "Column ID(s), slug(s), or glob(s)",
                  type: "string",
                  array: true,
                  demandOption: true
                })
                .option("dry-run", {
                  describe: "Preview affected counts without modifying grades",
                  type: "boolean",
                  default: false
                })
            )
          )
        ),
      async (args) => {
        try {
          requireConfirmation(args, "convert missing grades to 0");
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.columns.convert_missing", {
            class: args.class as string,
            columns: cols,
            dry_run: Boolean(args.dryRun)
          });
          if (!args.dryRun && args.wait && Number(data.total_converted ?? 0) > 0) {
            data.wait = await waitForRecalc(args.class as string, {
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }
          if (emitJson(args, data)) return;
          const rows = (data.columns ?? []) as Array<Record<string, unknown>>;
          if (args.dryRun) {
            logger.step("Dry run: estimated missing cells to convert to 0");
            printTable(
              ["Slug", "Name", "Calculated", "Flagged Missing", "Est. Total"],
              rows.map((r) => [
                r.slug as string,
                truncate(r.name as string, 30),
                r.is_calculated as boolean,
                r.missing_count as number,
                r.estimated_to_convert as number
              ])
            );
          } else {
            logger.success(`Converted ${data.total_converted} missing cell(s) to 0`);
            printTable(
              ["Slug", "Name", "Converted"],
              rows.map((r) => [r.slug as string, truncate(r.name as string, 30), r.converted as number])
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      ["validate-expression", "test-expression"],
      "Parse, validate dependencies/cycles, and test expressions with real students, synthetic overrides, cases, or traces (read-only)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("column", {
              describe: "Existing column to test against (for cycle checks or default expression)",
              type: "string"
            })
            .option("score-expression", { describe: "Score expression to validate", type: "string" })
            .option("score-expression-file", { describe: "Read score expression from file", type: "string" })
            .option("render-expression", { describe: "Render expression to validate", type: "string" })
            .option("render-expression-file", { describe: "Read render expression from file", type: "string" })
            .option("expression-prefix", {
              describe: "Draft gradebook expression_prefix to test helper functions",
              type: "string"
            })
            .option("expression-prefix-file", {
              describe: "Read draft gradebook expression_prefix from file",
              type: "string"
            })
            .option("scale", { describe: "Inline JSON GradebookColumnScaleV1 to validate and preview", type: "string" })
            .option("scale-file", { describe: "Path to JSON/YAML scale file to validate and preview", type: "string" })
            .option("score", {
              describe: "Literal numeric score to test --render-expression or --scale directly",
              type: "number"
            })
            .option("max-score", { describe: "Override max_score used by render expression preview", type: "number" })
            .option("view", {
              describe: "Evaluate using instructor (private) or student (public) cell view",
              choices: ["private", "public"] as const,
              default: "private"
            })
            .option("trace", {
              describe: "Show line-by-line intermediate statement values during evaluation",
              type: "boolean",
              default: false
            })
            .option("override", {
              describe:
                "Synthetic/override cell value as <slug>=<val> (repeatable; supports numbers, missing, excused, null, override:<n>, not_droppable:<n>)",
              type: "array"
            })
            .option("inputs-file", {
              describe: "YAML/JSON file mapping column slugs to synthetic input values",
              type: "string"
            })
            .option("cases", {
              describe:
                "YAML/JSON file of synthetic test cases ([{ name, inputs, assignments?, expect_score?, expect_rendered?, tolerance? }])",
              type: "string"
            })
            .option("student", {
              describe: "Evaluate against specific student(s) (email, SID, or UUID)",
              type: "array"
            })
            .option("sample", { describe: "Evaluate against N sample active students (max 25)", type: "number" })
        ),
      async (args) => {
        try {
          const scoreExpr = readInlineOrFile(
            args.scoreExpression as string | undefined,
            args.scoreExpressionFile as string | undefined,
            "score-expression"
          );
          const renderExpr = readInlineOrFile(
            args.renderExpression as string | undefined,
            args.renderExpressionFile as string | undefined,
            "render-expression"
          );
          const expressionPrefix = readInlineOrFile(
            args.expressionPrefix as string | undefined,
            args.expressionPrefixFile as string | undefined,
            "expression-prefix"
          );
          const scale = parseScaleInput(args.scale as string | undefined, args.scaleFile as string | undefined, false);
          const overrides = parseCliOverrides(args.override, args.inputsFile as string | undefined);
          const cases = args.cases
            ? extractScenarioList(parseYamlOrJsonFile(args.cases as string, "Cases"), args.cases as string, [
                "cases",
                "samples",
                "tests"
              ])
            : undefined;
          const students = parseListArg(args.student);

          const literalScore = assertOptionalFiniteNumber(args.score, "--score");
          const maxScore = assertOptionalFiniteNumber(args.maxScore, "--max-score");
          const sampleNum = assertOptionalNonNegativeInt(args.sample, "--sample");

          const payload: Record<string, unknown> = {
            class: args.class as string,
            column: args.column,
            score_expression: scoreExpr,
            render_expression: renderExpr,
            ...(expressionPrefix !== undefined ? { expression_prefix: expressionPrefix } : {}),
            ...(scale !== undefined ? { scale } : {}),
            ...(literalScore !== undefined ? { score: literalScore } : {}),
            ...(maxScore !== undefined ? { max_score: maxScore } : {}),
            view: args.view,
            trace: Boolean(args.trace),
            ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
            ...(cases ? { cases } : {}),
            students: students.length > 0 ? students : undefined,
            sample: sampleNum
          };

          const data = await apiCall("gradebook.columns.validate_expression", payload);
          const casesSummary = data.cases_summary as
            | { total: number; passed: number; failed: number; all_passed: boolean }
            | undefined;
          const failedCases = Boolean(casesSummary && !casesSummary.all_passed);
          const evals = (data.evaluations ?? []) as Array<Record<string, unknown>>;
          const hasEvalError = evals.some((e) => e.error !== null && e.error !== undefined);
          const renderPreview = data.render_preview as
            | { score: number; rendered: string | null; scale_label: string | null; error?: string | null }
            | undefined;
          const hasRenderPreviewError = Boolean(renderPreview?.error);
          const failed = !data.valid || failedCases || hasEvalError || hasRenderPreviewError;

          if (emitJson(args, data)) {
            if (failed) process.exitCode = 1;
            return;
          }

          const scoreRes = data.score_expression as Record<string, unknown>;
          const renderRes = data.render_expression as Record<string, unknown>;

          if (data.valid) {
            logger.success("Expression is valid.");
          } else {
            logger.error("Expression validation failed.");
          }
          if (scoreRes.parseError) logger.error(`Score parse error: ${scoreRes.parseError}`);
          for (const err of (scoreRes.dependencyErrors ?? []) as string[]) logger.error(`Dependency error: ${err}`);
          for (const w of (scoreRes.warnings ?? []) as string[]) logger.warning(w);
          if (renderRes.error) logger.error(`Render parse error: ${renderRes.error}`);
          for (const err of (data.scale_errors ?? []) as string[]) logger.error(`Scale error: ${err}`);

          const matchedCols = (scoreRes.matchedColumnSlugs ?? []) as string[];
          if (matchedCols.length > 0)
            logger.info(`Matched column dependencies (${matchedCols.length}): ${matchedCols.join(", ")}`);
          const matchedAssigns = (scoreRes.matchedAssignmentSlugs ?? []) as string[];
          if (matchedAssigns.length > 0) {
            logger.info(`Matched assignment dependencies (${matchedAssigns.length}): ${matchedAssigns.join(", ")}`);
          }

          if (renderPreview) {
            if (renderPreview.error) {
              logger.error(`Render preview error for score=${renderPreview.score}: ${renderPreview.error}`);
            } else {
              logger.info(
                `Render preview for score=${renderPreview.score}: rendered=${JSON.stringify(renderPreview.rendered)}${
                  renderPreview.scale_label ? ` (scale: ${renderPreview.scale_label})` : ""
                }`
              );
            }
          }

          if (evals.length > 0) {
            printTable(
              ["Student", "Source", "Score", "Rendered", "Missing Deps", "Error"],
              evals.map((e) => [
                truncate((e.name as string | null) ?? (e.email as string | null) ?? String(e.student_id), 24),
                (e.source as string | undefined) ?? "roster",
                e.score as number | null,
                (e.rendered as string | undefined) ?? null,
                ((e.missing_columns as string[]) ?? []).join(", ") || null,
                e.error as string | null
              ])
            );
            for (const e of evals) {
              const lines = e.line_results as CliLineTraceEntry[] | undefined;
              if (lines && lines.length > 0) {
                printLineTrace(`Trace for ${String(e.name ?? e.student_id)}:`, lines);
              }
            }
          }

          const caseResults = (data.cases ?? []) as Array<Record<string, unknown>>;
          if (caseResults.length > 0) {
            printTable(
              ["Case", "Status", "Score", "Rendered", "Missing Deps", "Details"],
              caseResults.map((c) => {
                const failures = (c.failures ?? []) as Array<{ message: string }>;
                const detail = c.error
                  ? String(c.error)
                  : failures.length > 0
                    ? failures.map((f) => f.message).join("; ")
                    : null;
                return [
                  truncate(String(c.name ?? ""), 28),
                  c.passed ? "PASS" : "FAIL",
                  c.score as number | null,
                  (c.rendered as string | null) ?? null,
                  ((c.missing_columns as string[]) ?? []).join(", ") || null,
                  detail
                ];
              })
            );
            for (const c of caseResults) {
              const lines = c.line_results as CliLineTraceEntry[] | undefined;
              if (lines && lines.length > 0) {
                printLineTrace(`Trace for case "${String(c.name)}":`, lines);
              }
            }
            if (casesSummary) {
              if (casesSummary.all_passed) {
                logger.success(`All ${casesSummary.total} test case(s) passed.`);
              } else {
                logger.error(`${casesSummary.failed} of ${casesSummary.total} test case(s) failed.`);
              }
            }
          }

          if (failed) process.exitCode = 1;
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "Specify a columns action");
}
