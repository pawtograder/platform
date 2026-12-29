/**
 * `pawtograder gradebook groups ...` subcommands.
 */

import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { CLIError, handleError, logger } from "@/cli/utils/logger";
import { addJsonOption, emitJson, printTable, truncate } from "@/cli/utils/output";
import { addClassOption, addConfirmOption, parseListArg, requireConfirmation } from "./helpers";

export function buildGroupsCommands(yargs: Argv): Argv {
  return yargs
    .command(
      "list",
      "List gradebook column groups and their columns",
      (y) => addJsonOption(addClassOption(y)),
      async (args) => {
        try {
          const data = await apiCall("gradebook.groups.list", { class: args.class as string });
          if (emitJson(args, data)) return;

          const groups = (data.groups ?? []) as Array<Record<string, unknown>>;
          logger.step(`Column groups for ${data.class.name} (${groups.length}, ungrouped: ${data.ungrouped_count})`);
          if (!data.feature_enabled) {
            logger.warning("The gradebook-column-groups feature is currently disabled for this class.");
          }
          if (groups.length === 0) {
            logger.info("No column groups defined.");
            return;
          }
          printTable(
            ["ID", "Name", "Count", "Summary", "Collapsed", "Columns"],
            groups.map((g) => [
              g.id as number,
              g.name as string,
              g.column_count as number,
              (g.summary_column_slug as string | null) ?? "-",
              (g.collapsed_mode as string | null) ?? "auto",
              truncate(((g.columns as Array<{ slug: string }>) ?? []).map((c) => c.slug).join(", "), 50)
            ])
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "create",
      "Create a column group with one or more columns",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("name", {
              describe: "Group display name (case-insensitive unique)",
              type: "string",
              demandOption: true
            })
            .option("columns", { describe: "Initial column IDs, slugs, or globs", type: "array", demandOption: true })
            .option("summary-column", {
              describe: "Column ID, slug, or name shown when the group is collapsed",
              type: "string"
            })
            .option("collapsed-mode", {
              describe: "How a collapsed group summarizes its items",
              choices: ["auto", "summary_column", "counts", "latest"] as const
            })
            .option("dry-run", { describe: "Preview without creating", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.groups.create", {
            class: args.class as string,
            name: args.name,
            columns: cols,
            ...(args.summaryColumn !== undefined ? { summary_column: args.summaryColumn } : {}),
            ...(args.collapsedMode !== undefined ? { collapsed_mode: args.collapsedMode } : {}),
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.step(
              `Dry run: would create group "${args.name}" with ${(data.columns as unknown[]).length} column(s)`
            );
          } else {
            const g = data.group as Record<string, unknown>;
            logger.success(`Created group "${g.name}" (id=${g.id}) with ${(g.columns as unknown[]).length} column(s)`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "rename <group>",
      "Rename an existing column group",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .positional("group", { describe: "Group ID or current name", type: "string", demandOption: true })
            .option("name", { describe: "New group name", type: "string", demandOption: true })
            .option("dry-run", { describe: "Preview without renaming", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.groups.rename", {
            class: args.class as string,
            group: args.group as string,
            name: args.name as string,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          logger.success(
            args.dryRun
              ? `Dry run: would rename group "${data.from}" -> "${data.to}"`
              : `Renamed group to "${(data.group as Record<string, unknown>).name}"`
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "update <group>",
      "Update a column group's name, summary column, or collapsed display mode",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .positional("group", { describe: "Group ID or current name", type: "string", demandOption: true })
            .option("name", { describe: "New group name", type: "string" })
            .option("summary-column", {
              describe: "Column ID, slug, or name shown when the group is collapsed",
              type: "string"
            })
            .option("clear-summary-column", {
              describe: "Clear the collapsed summary column",
              type: "boolean",
              default: false
            })
            .option("collapsed-mode", {
              describe: "How a collapsed group summarizes its items",
              choices: ["auto", "summary_column", "counts", "latest"] as const
            })
            .option("dry-run", { describe: "Preview changes without saving", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          if (args.clearSummaryColumn && args.summaryColumn !== undefined) {
            throw new CLIError("Cannot combine --clear-summary-column with --summary-column.");
          }
          const payload: Record<string, unknown> = {
            class: args.class as string,
            group: args.group as string,
            dry_run: Boolean(args.dryRun)
          };
          if (args.name !== undefined) payload.name = args.name;
          if (args.clearSummaryColumn) payload.clear_summary_column = true;
          else if (args.summaryColumn !== undefined) payload.summary_column = args.summaryColumn;
          if (args.collapsedMode !== undefined) payload.collapsed_mode = args.collapsedMode;

          const data = await apiCall("gradebook.groups.update", payload);
          if (emitJson(args, data)) return;
          const changedKeys = Object.keys((data.changes ?? {}) as Record<string, unknown>);
          if (changedKeys.length === 0) {
            logger.info("No changes detected.");
          } else {
            logger.success(
              `${args.dryRun ? "Dry run: would update" : "Updated"} ${changedKeys.join(", ")} on group "${args.group}"`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "delete <group>",
      "Delete a column group (ungroups its columns without affecting grades)",
      (y) =>
        addJsonOption(
          addConfirmOption(
            addClassOption(y)
              .positional("group", { describe: "Group ID or name", type: "string", demandOption: true })
              .option("dry-run", { describe: "Preview without deleting", type: "boolean", default: false })
          )
        ),
      async (args) => {
        try {
          requireConfirmation(args, `delete column group "${args.group}"`);
          const data = await apiCall("gradebook.groups.delete", {
            class: args.class as string,
            group: args.group as string,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.step(
              `Dry run: would delete group "${(data.group as Record<string, unknown>).name}" and ungroup ${(data.would_ungroup as unknown[]).length} column(s)`
            );
          } else {
            logger.success(
              `Deleted group "${(data.deleted as Record<string, unknown>).name}" (ungrouped ${(data.ungrouped as unknown[]).length} column(s))`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      ["add-columns <group>", "set-columns <group>"],
      "Move column(s) into a group (keeping group members contiguous)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .positional("group", { describe: "Target group ID or name", type: "string", demandOption: true })
            .option("columns", { describe: "Column IDs, slugs, or globs", type: "array", demandOption: true })
            .option("dry-run", { describe: "Preview without modifying", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.groups.set_columns", {
            class: args.class as string,
            group: args.group as string,
            columns: cols,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          const group = data.group as Record<string, unknown>;
          logger.success(
            args.dryRun
              ? `Dry run: would move ${(data.columns as unknown[]).length} column(s) into "${group.name}"`
              : `Moved ${(data.columns as unknown[]).length} column(s) into group "${group.name}"`
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "remove-columns",
      "Remove column(s) from their current group (empty groups auto-delete)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("columns", {
              describe: "Column IDs, slugs, or globs to ungroup",
              type: "array",
              demandOption: true
            })
            .option("dry-run", { describe: "Preview without modifying", type: "boolean", default: false })
        ),
      async (args) => {
        try {
          const cols = parseListArg(args.columns);
          const data = await apiCall("gradebook.groups.set_columns", {
            class: args.class as string,
            group: null,
            ungroup: true,
            columns: cols,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          logger.success(
            args.dryRun
              ? `Dry run: would ungroup ${(data.columns as unknown[]).length} column(s)`
              : `Ungrouped ${(data.columns as unknown[]).length} column(s)`
          );
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "auto-group",
      "Preview (--dry-run) or apply automatic column grouping by slug family",
      (y) =>
        addJsonOption(
          addClassOption(y).option("dry-run", {
            describe: "Preview the auto-group plan without modifying columns",
            type: "boolean",
            default: false
          })
        ),
      async (args) => {
        try {
          if (args.dryRun) {
            const data = await apiCall("gradebook.groups.auto_group_preview", { class: args.class as string });
            if (emitJson(args, data)) return;
            const plan = (data.plan ?? {}) as { groups?: Array<{ name: string; column_ids: number[] }> };
            const plannedGroups = plan.groups ?? [];
            logger.step(`Auto-group preview: ${plannedGroups.length} group(s) proposed`);
            if (plannedGroups.length > 0) {
              printTable(
                ["Group Name", "Columns"],
                plannedGroups.map((g) => [g.name, g.column_ids.length])
              );
            }
          } else {
            const data = await apiCall("gradebook.groups.auto_group", { class: args.class as string });
            if (emitJson(args, data)) return;
            logger.success(`Auto-grouped columns: created ${data.groups_created} group(s)`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "Specify a groups action");
}
