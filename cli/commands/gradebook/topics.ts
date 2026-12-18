/**
 * `pawtograder gradebook topics ...` subcommands.
 */

import * as fs from "fs";
import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { CLIError, handleError, logger } from "@/cli/utils/logger";
import { addJsonOption, emitJson, printTable, truncate } from "@/cli/utils/output";
import {
  addClassOption,
  addConfirmOption,
  addWaitOptions,
  parseListArg,
  requireConfirmation,
  waitForRecalc
} from "./helpers";

function parseAttemptSpecs(raw: unknown): Array<{ column: string; attempt_number: number | null }> {
  const items = parseListArg(raw);
  return items.map((entry) => {
    const colonIdx = entry.lastIndexOf(":");
    if (colonIdx > 0 && /^\d+$/.test(entry.slice(colonIdx + 1))) {
      return {
        column: entry.slice(0, colonIdx).trim(),
        attempt_number: Number(entry.slice(colonIdx + 1))
      };
    }
    return { column: entry, attempt_number: null };
  });
}

export function buildTopicsCommands(yargs: Argv): Argv {
  return yargs
    .command(
      "list",
      "List gradebook topics, standings, and attempt columns",
      (y) => addJsonOption(addClassOption(y)),
      async (args) => {
        try {
          const data = await apiCall("gradebook.topics.list", { class: args.class as string });
          if (emitJson(args, data)) return;

          const topics = (data.topics ?? []) as Array<Record<string, unknown>>;
          logger.step(`Gradebook topics for ${data.class.name} (${topics.length})`);
          if (!data.feature_enabled) {
            logger.warning("The gradebook-topics feature is currently disabled for this class.");
          }
          if (topics.length === 0) {
            logger.info("No topics defined.");
            return;
          }
          printTable(
            ["ID", "Name", "Standing Column", "Rule", "Attempts"],
            topics.map((t) => [
              t.id as number,
              truncate(t.name as string, 28),
              (t.standing_column_slug as string | null) ?? "-",
              (t.standing_rule as string | null) ?? (t.standing_column_slug ? "custom" : "-"),
              truncate(
                ((t.attempts as Array<{ slug: string; attempt_number: number }>) ?? [])
                  .map((a) => `#${a.attempt_number}:${a.slug}`)
                  .join(", "),
                48
              )
            ])
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "create",
      "Create a gradebook topic (optionally attaching attempts and a standing column/rule)",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addClassOption(y)
              .option("name", { describe: "Topic name (case-insensitive unique)", type: "string", demandOption: true })
              .option("attempts", {
                describe: "Attempt columns as <slug> or <slug>:<attempt_number> (comma-separated or repeated)",
                type: "array"
              })
              .option("standing-column", {
                describe: "Existing column ID or slug for the topic standing",
                type: "string"
              })
              .option("standing-rule", {
                describe: "Auto-generated standing rule (creates standing column if --standing-column is omitted)",
                choices: ["best", "latest"] as const
              })
              .option("dry-run", { describe: "Preview without creating", type: "boolean", default: false })
          )
        ),
      async (args) => {
        try {
          const attempts = parseAttemptSpecs(args.attempts);
          const data = await apiCall("gradebook.topics.create", {
            class: args.class as string,
            name: args.name,
            attempts: attempts.length > 0 ? attempts : undefined,
            standing_column: args.standingColumn,
            standing_rule: args.standingRule,
            dry_run: Boolean(args.dryRun)
          });
          if (!args.dryRun && args.wait && args.standingRule) {
            data.wait = await waitForRecalc(args.class as string, {
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.step(`Dry run: would create topic "${args.name}"`);
          } else {
            const t = data.topic as Record<string, unknown>;
            logger.success(`Created topic "${t.name}" (id=${t.id})`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "rename <topic>",
      "Rename an existing topic",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .positional("topic", { describe: "Topic ID or current name", type: "string", demandOption: true })
            .option("name", { describe: "New topic name", type: "string", demandOption: true })
            .option("dry-run", { describe: "Preview without renaming", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.topics.rename", {
            class: args.class as string,
            topic: args.topic as string,
            name: args.name as string,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          logger.success(
            args.dryRun
              ? `Dry run: would rename topic "${data.from}" -> "${data.to}"`
              : `Renamed topic to "${(data.topic as Record<string, unknown>).name}"`
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "delete <topic>",
      "Delete a topic (clears attempt links; standing column and its last expression are preserved)",
      (y) =>
        addJsonOption(
          addConfirmOption(
            addClassOption(y)
              .positional("topic", { describe: "Topic ID or name", type: "string", demandOption: true })
              .option("dry-run", { describe: "Preview without deleting", type: "boolean", default: false })
          )
        ),
      async (args) => {
        try {
          requireConfirmation(args, `delete gradebook topic "${args.topic}"`);
          const data = await apiCall("gradebook.topics.delete", {
            class: args.class as string,
            topic: args.topic as string,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.step(
              `Dry run: would delete topic "${(data.topic as Record<string, unknown>).name}" and unlink ${(data.would_clear_attempts as unknown[]).length} attempt(s)`
            );
          } else {
            logger.success(
              `Deleted topic "${(data.deleted as Record<string, unknown>).name}" (unlinked ${(data.cleared_attempts as unknown[]).length} attempt(s))`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "set-attempt <topic>",
      "Assign a column as an attempt at a topic (regenerates managed standing expressions)",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addClassOption(y)
              .positional("topic", { describe: "Topic ID or name", type: "string", demandOption: true })
              .option("column", { describe: "Column ID, slug, or exact name", type: "string", demandOption: true })
              .option("attempt", { describe: "Positive attempt number (defaults to next available)", type: "number" })
              .option("dry-run", { describe: "Preview without modifying", type: "boolean", default: false })
          )
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.topics.set_attempt", {
            class: args.class as string,
            topic: args.topic as string,
            column: args.column as string,
            attempt_number: args.attempt,
            dry_run: Boolean(args.dryRun)
          });
          if (!args.dryRun && args.wait) {
            data.wait = await waitForRecalc(args.class as string, {
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.step(`Dry run: would assign "${args.column}" as attempt on topic "${args.topic}"`);
          } else {
            const c = data.column as Record<string, unknown>;
            logger.success(`Assigned "${c.slug}" as attempt #${c.attempt_number} on topic "${args.topic}"`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "remove-attempt",
      "Detach a column from its topic",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addClassOption(y)
              .option("column", { describe: "Column ID, slug, or exact name", type: "string", demandOption: true })
              .option("dry-run", { describe: "Preview without modifying", type: "boolean", default: false })
          )
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.topics.set_attempt", {
            class: args.class as string,
            column: args.column as string,
            topic: null,
            clear: true,
            dry_run: Boolean(args.dryRun)
          });
          if (!args.dryRun && args.wait) {
            data.wait = await waitForRecalc(args.class as string, {
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }
          if (emitJson(args, data)) return;
          logger.success(
            args.dryRun
              ? `Dry run: would detach "${args.column}" from its topic`
              : `Detached "${args.column}" from its topic`
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "set-standing <topic>",
      "Set or clear a topic's standing column and rule (best, latest, or custom)",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addClassOption(y)
              .positional("topic", { describe: "Topic ID or name", type: "string", demandOption: true })
              .option("column", {
                describe: "Standing column ID or slug (omit with --rule best|latest to auto-create)",
                type: "string"
              })
              .option("rule", {
                describe: "Standing rule: best, latest, or custom (keep instructor's own expression)",
                choices: ["best", "latest", "custom"] as const
              })
              .option("clear", {
                describe: "Clear the topic's standing column and rule",
                type: "boolean",
                default: false
              })
              .option("dry-run", { describe: "Preview without modifying", type: "boolean", default: false })
          )
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.topics.set_standing", {
            class: args.class as string,
            topic: args.topic as string,
            column: args.clear ? null : (args.column ?? null),
            rule: args.clear || args.rule === "custom" ? null : (args.rule ?? null),
            dry_run: Boolean(args.dryRun)
          });
          if (!args.dryRun && args.wait) {
            data.wait = await waitForRecalc(args.class as string, {
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }
          if (emitJson(args, data)) return;
          logger.success(
            args.dryRun
              ? `Dry run: would update standing for topic "${args.topic}"`
              : `Updated standing for topic "${args.topic}" (standing_column_id=${data.standing_column_id ?? "none"}, rule=${data.standing_rule ?? "custom"})`
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "suggest",
      "Preview suggested topics inferred from existing computed columns, or apply a suggestion",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("output", {
              alias: "o",
              describe: "Write suggestion JSON to file (for manual conflict editing)",
              type: "string"
            })
            .option("apply", {
              describe: "Apply the server-generated suggestion immediately (fails if conflicts exist)",
              type: "boolean",
              default: false
            })
            .option("apply-file", { describe: "Apply an edited suggestion JSON file", type: "string" })
        ),
      async (args) => {
        try {
          if (args.apply && args.applyFile) {
            throw new CLIError("Pass either --apply or --apply-file, not both.");
          }

          if (args.apply || args.applyFile) {
            let suggestion: unknown;
            if (args.applyFile) {
              if (!fs.existsSync(args.applyFile as string)) {
                throw new CLIError(`Suggestion file not found: ${args.applyFile}`);
              }
              suggestion = JSON.parse(fs.readFileSync(args.applyFile as string, "utf-8"));
            }
            const data = await apiCall("gradebook.topics.apply_suggestion", {
              class: args.class as string,
              ...(suggestion ? { suggestion } : {})
            });
            if (emitJson(args, data)) return;
            logger.success(`Applied topic suggestions: created ${data.topics_created} topic(s)`);
            return;
          }

          const data = await apiCall("gradebook.topics.suggest", { class: args.class as string });
          if (args.output) {
            fs.writeFileSync(args.output as string, JSON.stringify(data.suggestion, null, 2) + "\n", "utf-8");
            if (!args.json) logger.success(`Wrote topic suggestion to ${args.output}`);
          }
          if (emitJson(args, data)) return;

          const suggestion = (data.suggestion ?? {}) as {
            topics?: Array<{
              name: string;
              standing_column_id: number;
              attempts: Array<{ column_id: number; attempt_number: number; source: string }>;
            }>;
            conflicts?: Array<{ topic: string; attempt_number: number; column_ids: number[] }>;
          };
          const proposed = suggestion.topics ?? [];
          const conflicts = suggestion.conflicts ?? [];
          logger.step(`Suggested topics (${proposed.length}, conflicts: ${conflicts.length})`);
          if (proposed.length > 0) {
            printTable(
              ["Topic", "Standing Col ID", "Attempts"],
              proposed.map((t) => [
                truncate(t.name, 34),
                t.standing_column_id,
                t.attempts.map((a) => `#${a.attempt_number}(col:${a.column_id})`).join(", ")
              ])
            );
          }
          if (conflicts.length > 0) {
            logger.blank();
            logger.warning("Duplicate-attempt conflicts must be resolved before applying:");
            for (const c of conflicts) {
              logger.warning(`  - ${c.topic} attempt #${c.attempt_number}: column IDs ${c.column_ids.join(", ")}`);
            }
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "Specify a topics action");
}
