/**
 * `pawtograder gradebook policy get|set|validate|clear` — manage `gradebooks.grading_policy`
 * (letter ladders, modifiers, retake budgets, display preferences, and custom triage filters).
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
  extractScenarioList,
  formatPolicyFlags,
  parseCliOverrides,
  parseListArg,
  parseYamlOrJsonFile,
  requireConfirmation
} from "./helpers";

function assertOptionalNonNegativeInt(value: unknown, flagName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CLIError(`${flagName} must be a non-negative integer`);
  }
  return value;
}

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
            process.stderr.write(
              `⚠️  Policy references slug(s)/glob(s) matching no columns: ${unknownSlugs.join(", ")}\n`
            );
          }
          if (data.valid === false) {
            for (const err of (data.validation_errors ?? []) as string[]) {
              process.stderr.write(`⚠️  Stored policy validation error: ${err}\n`);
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
          if (policy === null || policy === undefined || typeof policy !== "object" || Array.isArray(policy)) {
            throw new CLIError(
              "Policy file must contain a grading policy object (empty or comment-only files are rejected). To remove an existing policy, run `pawtograder gradebook policy clear --yes`."
            );
          }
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
            dry_run: Boolean(args.dryRun),
            confirm: Boolean(args.yes)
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
    .command(
      "test",
      "Test a draft (or stored) grading policy against real students and/or synthetic sample scenarios without saving (read-only)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("file", {
              alias: "f",
              describe: "Path to draft grading policy JSON/YAML file (omit to test the stored policy)",
              type: "string"
            })
            .option("samples", {
              describe: "Path to YAML/JSON file of synthetic student scenarios ([{ name, cells, expect? }])",
              type: "string"
            })
            .option("columns-file", {
              describe: "Optional YAML/JSON file with draft column definitions (or full schema YAML) for new columns",
              type: "string"
            })
            .option("student", {
              describe: "Test against specific active student(s) (email, SID, or UUID)",
              type: "array"
            })
            .option("sample", {
              describe: "Test against N sample active students from the roster (max 50)",
              type: "number"
            })
            .option("override", {
              describe:
                "What-if cell override <slug>=<val> applied to all tested students (repeatable; e.g. exam-final=2)",
              type: "array"
            })
            .option("projection-mode", {
              describe: "Override bonus_projection_mode for this test run",
              choices: ["assume_available", "base_only"] as const
            })
            .option("now", {
              describe: "ISO timestamp for retake budgets with binding_from",
              type: "string"
            })
            .option("tiers", {
              describe: "Show per-tier status and prescriptions for each tested student",
              type: "boolean",
              default: false
            })
        ),
      async (args) => {
        try {
          const policy = args.file ? parsePolicyFile(args.file as string) : undefined;
          const samples = args.samples
            ? extractScenarioList(parseYamlOrJsonFile(args.samples as string, "Samples"), args.samples as string, [
                "samples",
                "students",
                "scenarios"
              ])
            : [];
          let columns: unknown[] | undefined = undefined;
          let topics: unknown[] | undefined = undefined;
          if (args.columnsFile) {
            const rawCols = parseYamlOrJsonFile(args.columnsFile as string, "Columns");
            columns = extractScenarioList(rawCols, args.columnsFile as string, ["columns"]);
            if (rawCols && typeof rawCols === "object" && !Array.isArray(rawCols)) {
              const rawTopics = (rawCols as Record<string, unknown>).topics;
              if (Array.isArray(rawTopics)) {
                topics = rawTopics;
              }
            }
          }
          const students = parseListArg(args.student);
          const overrides = parseCliOverrides(args.override);
          const sampleNum = assertOptionalNonNegativeInt(args.sample, "--sample");

          const data = await apiCall("gradebook.policy.test", {
            class: args.class as string,
            ...(policy !== undefined ? { policy } : {}),
            ...(samples.length > 0 ? { samples } : {}),
            ...(columns ? { columns } : {}),
            ...(topics ? { topics } : {}),
            ...(students.length > 0 ? { students } : {}),
            ...(sampleNum !== undefined ? { sample: sampleNum } : {}),
            ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
            ...(args.projectionMode ? { projection_mode: args.projectionMode } : {}),
            ...(args.now ? { now: args.now } : {})
          });

          const summary = (data.summary ?? {}) as {
            student_count?: number;
            assertion_checked?: number;
            assertion_failed?: number;
            all_passed?: boolean;
          };

          if (emitJson(args, data)) {
            if (!data.valid || !summary.all_passed) process.exitCode = 1;
            return;
          }

          if (!data.valid) {
            logger.error("Grading policy is invalid:");
            for (const err of (data.errors ?? []) as string[]) logger.error(`  - ${err}`);
            process.exitCode = 1;
            return;
          }

          const unknownSlugs = (data.unknown_slugs ?? []) as string[];
          if (unknownSlugs.length > 0) {
            logger.warning(`Policy references slug(s)/glob(s) matching no columns: ${unknownSlugs.join(", ")}`);
          }

          const tested = (data.students ?? []) as Array<Record<string, unknown>>;
          if (tested.length === 0) {
            logger.info("No students or synthetic samples to evaluate.");
            return;
          }

          printTable(
            [
              "Student",
              "Source",
              "Highest Reachable",
              "Without Bonuses",
              "Earned So Far",
              "Locked In",
              "Flags",
              "Next Step"
            ],
            tested.map((st) => {
              const p = st.policy as Record<string, unknown>;
              const nextSteps = (p.next_steps ?? []) as string[];
              return [
                truncate(String(st.name ?? st.id), 24),
                String(st.source ?? "synthetic"),
                String(p.highest_reachable ?? ""),
                String(p.without_bonuses ?? ""),
                String(p.earned_so_far ?? ""),
                String(p.locked_in ?? ""),
                formatPolicyFlags(p.triage_flags as Record<string, unknown>),
                truncate(nextSteps[0] ?? "", 44)
              ];
            })
          );

          if (args.tiers) {
            for (const st of tested) {
              const p = st.policy as Record<string, unknown>;
              const tiers = (p.tiers ?? []) as Array<{
                grade: string;
                status: string;
                prescriptions: Array<{ text: string }>;
              }>;
              logger.step(`Tier breakdown for ${String(st.name ?? st.id)}:`);
              printTable(
                ["Tier", "Status", "Prescriptions"],
                tiers.map((t) => [t.grade, t.status, truncate(t.prescriptions.map((pr) => pr.text).join(" | "), 80)])
              );
            }
          }

          for (const st of tested) {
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
    .demandCommand(1, "Specify a policy action (get, validate, test, set, or clear)");
}
