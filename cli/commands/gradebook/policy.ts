/**
 * `pawtograder gradebook policy get|set|validate|clear` — manage `gradebooks.grading_policy`
 * (letter ladders, modifiers, retake budgets, display preferences, and custom triage filters).
 */

import * as fs from "fs";
import * as YAML from "yaml";
import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { CLIError, handleError, logger } from "@/cli/utils/logger";
import { addJsonOption, emitJson } from "@/cli/utils/output";
import { addClassOption, addConfirmOption, requireConfirmation } from "./helpers";

function parsePolicyFile(filePath: string): unknown {
  if (!fs.existsSync(filePath)) {
    throw new CLIError(`Policy file not found: ${filePath}`);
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

function formatSummaryLine(summary: Record<string, unknown> | null | undefined): string {
  if (!summary) return "(none)";
  const parts = [`${summary.tier_count ?? 0} tier(s)`, `${summary.modifier_count ?? 0} modifier(s)`];
  if (Number(summary.retake_budget_count ?? 0) > 0) {
    parts.push(`${summary.retake_budget_count} retake budget(s)`);
  }
  if (summary.triage_filter_count !== null && summary.triage_filter_count !== undefined) {
    parts.push(`${summary.triage_filter_count} custom triage filter(s)`);
  }
  if (summary.bonus_projection_mode) {
    parts.push(`mode=${summary.bonus_projection_mode}`);
  }
  return parts.join(", ");
}

export function buildPolicyCommands(yargs: Argv): Argv {
  return yargs
    .command(
      "get",
      "Export or inspect the gradebook's current grading policy (JSON or YAML)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("output", { alias: "o", describe: "Write policy to file (defaults to stdout)", type: "string" })
            .option("format", { describe: "Output format", choices: ["json", "yaml"] as const, default: "json" })
        ),
      async (args) => {
        try {
          const data = await apiCall("gradebook.policy.get", { class: args.class as string });
          if (args.json) {
            emitJson(args, data);
            return;
          }

          if (data.grading_policy == null) {
            logger.info(`No grading policy is configured for ${data.class.name}.`);
            return;
          }

          const serialized =
            args.format === "yaml"
              ? YAML.stringify(data.grading_policy, { lineWidth: 120 })
              : JSON.stringify(data.grading_policy, null, 2) + "\n";

          if (args.output) {
            fs.writeFileSync(args.output as string, serialized, "utf-8");
            logger.success(
              `Exported grading policy for ${data.class.name} to ${args.output} (${formatSummaryLine(data.summary as Record<string, unknown> | null)})`
            );
          } else {
            process.stdout.write(serialized);
          }

          const unknownSlugs = (data.unknown_slugs ?? []) as string[];
          if (unknownSlugs.length > 0) {
            logger.warning(`Policy references slug(s)/glob(s) matching no columns: ${unknownSlugs.join(", ")}`);
          }
          if (data.valid === false) {
            for (const err of (data.validation_errors ?? []) as string[]) {
              logger.warning(`Stored policy validation error: ${err}`);
            }
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "validate",
      "Validate a grading policy JSON/YAML file against the schema and live gradebook columns (read-only)",
      (y) =>
        addJsonOption(
          addClassOption(y).option("file", {
            alias: "f",
            describe: "Path to grading policy JSON or YAML file",
            type: "string",
            demandOption: true
          })
        ),
      async (args) => {
        try {
          const policy = parsePolicyFile(args.file as string);
          const data = await apiCall("gradebook.policy.validate", {
            class: args.class as string,
            policy
          });
          if (emitJson(args, data)) {
            if (!data.valid) process.exitCode = 1;
            return;
          }

          if (!data.valid) {
            logger.error("Grading policy is invalid:");
            for (const err of (data.errors ?? []) as string[]) {
              logger.error(`  - ${err}`);
            }
            process.exitCode = 1;
            return;
          }

          logger.success(`Valid grading policy: ${formatSummaryLine(data.summary as Record<string, unknown> | null)}`);
          const unknownSlugs = (data.unknown_slugs ?? []) as string[];
          if (unknownSlugs.length > 0) {
            logger.warning(
              `Not in this gradebook: ${unknownSlugs.join(", ")}. Requirements on them count nothing until matching columns exist.`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "set",
      "Validate and save a grading policy JSON/YAML file to the gradebook",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("file", {
              alias: "f",
              describe: "Path to grading policy JSON or YAML file",
              type: "string",
              demandOption: true
            })
            .option("dry-run", {
              describe: "Validate and preview changes without saving",
              type: "boolean",
              default: false
            })
        ),
      async (args) => {
        try {
          const policy = parsePolicyFile(args.file as string);
          const data = await apiCall("gradebook.policy.set", {
            class: args.class as string,
            policy,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;

          const summaryStr = formatSummaryLine(data.summary as Record<string, unknown> | null);
          if (!data.changed) {
            logger.info(`No changes detected (${summaryStr}).`);
          } else if (args.dryRun) {
            logger.step(`Dry run: would save grading policy (${summaryStr})`);
          } else {
            logger.success(`Saved grading policy (${summaryStr})`);
          }
          const unknownSlugs = (data.unknown_slugs ?? []) as string[];
          if (unknownSlugs.length > 0) {
            logger.warning(
              `Not in this gradebook: ${unknownSlugs.join(", ")}. Requirements on them count nothing until matching columns exist.`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "clear",
      "Remove the grading policy from the gradebook (requires --yes unless --dry-run)",
      (y) =>
        addJsonOption(
          addConfirmOption(
            addClassOption(y).option("dry-run", {
              describe: "Preview removal without saving",
              type: "boolean",
              default: false
            })
          )
        ),
      async (args) => {
        try {
          requireConfirmation(args, "clear the gradebook grading policy");
          const data = await apiCall("gradebook.policy.set", {
            class: args.class as string,
            policy: null,
            dry_run: Boolean(args.dryRun)
          });
          if (emitJson(args, data)) return;
          if (!data.changed) {
            logger.info("No grading policy is currently set.");
          } else if (args.dryRun) {
            logger.step("Dry run: would clear the grading policy");
          } else {
            logger.success("Cleared grading policy.");
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "Specify a policy action (get, validate, set, or clear)");
}
