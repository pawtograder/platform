/**
 * `pawtograder gradebook schema export|apply` — declarative YAML/JSON sync for
 * gradebook settings, columns, groups, topics, and display order.
 */

import * as fs from "fs";
import * as YAML from "yaml";
import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { CLIError, handleError, logger } from "@/cli/utils/logger";
import { addJsonOption, emitJson } from "@/cli/utils/output";
import { addClassOption, addConfirmOption, addWaitOptions, waitForRecalc } from "./helpers";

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
    .demandCommand(1, "Specify a schema action (export or apply)");
}
