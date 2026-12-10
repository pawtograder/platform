/**
 * `pawtograder gradebook recalc status|trigger|wait` subcommands.
 */

import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { CLIError, handleError, logger } from "@/cli/utils/logger";
import { addJsonOption, emitJson } from "@/cli/utils/output";
import { addClassOption, addWaitOptions, parseListArg, waitForRecalc } from "./helpers";

export function buildRecalcCommands(yargs: Argv): Argv {
  return yargs
    .command(
      "status",
      "Show pending/in-flight recalculation row counts for the gradebook",
      (y) =>
        addJsonOption(
          addClassOption(y).option("student", {
            describe: "Scope status to specific student(s) by email, SID, or profile UUID",
            type: "array"
          })
        ),
      async (args) => {
        try {
          const students = parseListArg(args.student);
          const data = await apiCall("gradebook.recalc.status", {
            class: args.class as string,
            students: students.length > 0 ? students : undefined
          });
          if (emitJson(args, data)) return;

          const st = (data.status ?? {}) as Record<string, unknown>;
          logger.step(`Recalculation status for ${data.class.name}`);
          logger.info(
            `Pending: ${st.pending_count ?? 0} (dirty=${st.dirty_count ?? 0}, recalculating=${st.recalculating_count ?? 0}, private=${st.private_pending_count ?? 0}, public=${st.public_pending_count ?? 0})`
          );
          logger.info(`Tracked state rows: ${st.total_rows ?? 0}`);
          if (st.oldest_pending_updated_at) {
            logger.info(`Oldest pending row updated at: ${st.oldest_pending_updated_at}`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "trigger",
      "Enqueue background recalculation for specific students or the entire class",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addClassOption(y)
              .option("student", { describe: "Student(s) by email, SID, or profile UUID", type: "array" })
              .option("all", {
                describe: "Enqueue recalculation for all active students",
                type: "boolean",
                default: false
              })
              .option("include-dropped", {
                describe: "Include dropped students when using --all",
                type: "boolean",
                default: false
              })
              .option("private-only", {
                describe: "Only enqueue private rows (skip student-facing public rows)",
                type: "boolean",
                default: false
              })
              .option("dry-run", {
                describe: "Preview enqueue count without writing to queue",
                type: "boolean",
                default: false
              })
          )
        ),
      async (args) => {
        try {
          const students = parseListArg(args.student);
          if (!args.all && students.length === 0) {
            throw new CLIError("Specify --student <id|email|sid> or --all");
          }
          const data = await apiCall("gradebook.recalc.trigger", {
            class: args.class as string,
            students: students.length > 0 ? students : undefined,
            all: Boolean(args.all),
            include_dropped: Boolean(args.includeDropped),
            include_public: !args.privateOnly,
            dry_run: Boolean(args.dryRun)
          });

          if (!args.dryRun && args.wait) {
            data.wait = await waitForRecalc(args.class as string, {
              students: !args.all && students.length > 0 ? students : undefined,
              timeoutSeconds: args.waitTimeout as number,
              quiet: Boolean(args.json)
            });
          }

          if (emitJson(args, data)) return;
          if (args.dryRun) {
            logger.step(`Dry run: would enqueue ${data.rows_to_enqueue} row(s) for ${data.students_count} student(s)`);
          } else {
            logger.success(`Enqueued ${data.enqueued_rows} recalculation row(s) for ${data.students_count} student(s)`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "wait",
      "Block until all pending gradebook recalculations settle (or timeout)",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("student", { describe: "Only wait on specific student(s)", type: "array" })
            .option("timeout", { describe: "Timeout in seconds", type: "number", default: 180 })
            .option("interval", { describe: "Initial poll interval in ms", type: "number", default: 1000 })
        ),
      async (args) => {
        try {
          const students = parseListArg(args.student);
          const result = await waitForRecalc(args.class as string, {
            students: students.length > 0 ? students : undefined,
            timeoutSeconds: args.timeout as number,
            intervalMs: args.interval as number,
            quiet: Boolean(args.json),
            // This command is the wait itself: it reports a timeout as its own failure below.
            reportTimeout: false
          });
          if (emitJson(args, result)) {
            if (!result.settled) process.exit(1);
            return;
          }
          if (result.settled) {
            logger.success(`Recalculations settled in ${(result.elapsed_ms / 1000).toFixed(1)}s`);
          } else {
            throw new CLIError(
              `Timed out after ${(result.elapsed_ms / 1000).toFixed(1)}s with ${result.status.pending_count ?? "unknown"} pending row(s).`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "Specify a recalc action (status, trigger, or wait)");
}
