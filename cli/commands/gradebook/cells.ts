/**
 * `pawtograder gradebook cells ...` subcommands.
 */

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

export function buildCellsCommands(yargs: Argv): Argv {
  return yargs
    .command(
      "list",
      "Query gradebook cells with filtering and keyset pagination",
      (y) =>
        addJsonOption(
          addClassOption(y)
            .option("columns", { describe: "Column ID(s), slug(s), or glob(s)", type: "array" })
            .option("student", { describe: "Filter by student email, SID, or profile UUID", type: "array" })
            .option("section", { describe: "Filter by class or lab section name/ID", type: "string" })
            .option("missing", { describe: "Only cells flagged is_missing=true", type: "boolean" })
            .option("excused", { describe: "Only cells flagged is_excused=true", type: "boolean" })
            .option("overridden", { describe: "Only cells with a score_override", type: "boolean" })
            .option("released", { describe: "Filter by released state (true|false)", type: "boolean" })
            .option("view", { describe: "Gradebook view", choices: ["private", "public"] as const, default: "private" })
            .option("include-dropped", {
              describe: "Include dropped/disabled students",
              type: "boolean",
              default: false
            })
            .option("limit", { describe: "Page size (1..1000)", type: "number", default: 200 })
            .option("cursor", { describe: "Keyset cursor from previous page (next_cursor)", type: "number" })
        ),
      async (args) => {
        try {
          const cols = parseListArg(args.columns);
          const students = parseListArg(args.student);
          const data = await apiCall("gradebook.cells.list", {
            class: args.class as string,
            columns: cols.length > 0 ? cols : undefined,
            students: students.length > 0 ? students : undefined,
            section: args.section,
            missing: args.missing,
            excused: args.excused,
            overridden: args.overridden,
            released: args.released,
            view: args.view,
            include_dropped: Boolean(args.includeDropped),
            limit: args.limit,
            cursor: args.cursor
          });
          if (emitJson(args, data)) return;

          const cells = (data.cells ?? []) as Array<Record<string, unknown>>;
          logger.step(`Gradebook cells (${cells.length} shown, view=${data.view})`);
          if (cells.length === 0) {
            logger.info("No matching cells.");
            return;
          }
          printTable(
            ["Column", "Student", "Email", "Score", "Override", "Flags", "Rel", "Note"],
            cells.map((c) => {
              const flags = [
                c.is_missing ? "MISS" : null,
                c.is_excused ? "EXC" : null,
                c.is_droppable === false ? "NODROP" : null,
                c.is_recalculating ? "RECALC" : null
              ]
                .filter(Boolean)
                .join(",");
              return [
                truncate(c.column_slug as string | null, 22),
                truncate(c.student_name as string | null, 20),
                truncate(c.student_email as string | null, 24),
                c.score as number | null,
                c.score_override as number | null,
                flags || null,
                c.released as boolean,
                truncate(c.score_override_note as string | null, 24)
              ];
            })
          );
          if (data.has_more && data.next_cursor != null) {
            logger.blank();
            logger.info(`More rows available. Re-run with --cursor ${data.next_cursor}`);
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "set",
      "Set scores, overrides, notes, or flags on one student, a list of students, or all students in a column",
      (y) =>
        addJsonOption(
          addWaitOptions(
            addConfirmOption(
              addClassOption(y)
                .option("column", {
                  describe: "Target column ID, slug, or exact name",
                  type: "string",
                  demandOption: true
                })
                .option("student", { describe: "Target student(s) by email, SID, or profile UUID", type: "array" })
                .option("all-students", {
                  describe: "Apply to every active student in the class (requires --yes)",
                  type: "boolean",
                  default: false
                })
                .option("only-missing", {
                  describe: "Restrict target students to those currently flagged missing",
                  type: "boolean",
                  default: false
                })
                .option("include-dropped", {
                  describe: "Include dropped students when using --all-students",
                  type: "boolean",
                  default: false
                })
                .option("score", { describe: "Set score (number)", type: "number" })
                .option("clear-score", { describe: "Clear score to null", type: "boolean", default: false })
                .option("score-override", { describe: "Set score_override (number)", type: "number" })
                .option("clear-override", { describe: "Clear score_override to null", type: "boolean", default: false })
                .option("auto-route", {
                  describe: "Route --score to score_override on calculated columns",
                  type: "boolean",
                  default: true
                })
                .option("note", { describe: "Set score_override_note", type: "string" })
                .option("clear-note", {
                  describe: "Clear score_override_note to null",
                  type: "boolean",
                  default: false
                })
                .option("missing", { describe: "Set is_missing (true|false)", type: "boolean" })
                .option("excused", { describe: "Set is_excused (true|false)", type: "boolean" })
                .option("droppable", { describe: "Set is_droppable (true|false)", type: "boolean" })
                .option("released", { describe: "Set cell-level released flag (true|false)", type: "boolean" })
                .option("dry-run", { describe: "Preview diff counts without writing", type: "boolean", default: false })
            )
          )
        ),
      async (args) => {
        try {
          if (args.allStudents) {
            requireConfirmation(args, `bulk-update column "${args.column}" across all students`);
          }

          const patch: Record<string, unknown> = {};
          if (args.clearScore) {
            patch.score = null;
          } else if (args.score !== undefined) {
            if (!Number.isFinite(args.score as number)) throw new CLIError("--score must be a finite number");
            patch.score = args.score;
            if (args.autoRoute && args.scoreOverride === undefined && !args.clearOverride) {
              patch.auto_route_score = true;
            }
          }
          if (args.clearOverride) {
            patch.score_override = null;
          } else if (args.scoreOverride !== undefined) {
            if (!Number.isFinite(args.scoreOverride as number))
              throw new CLIError("--score-override must be a finite number");
            patch.score_override = args.scoreOverride;
          }
          if (args.clearNote) patch.score_override_note = null;
          else if (args.note !== undefined) patch.score_override_note = args.note;
          if (args.missing !== undefined) patch.is_missing = args.missing;
          if (args.excused !== undefined) patch.is_excused = args.excused;
          if (args.droppable !== undefined) patch.is_droppable = args.droppable;
          if (args.released !== undefined) patch.released = args.released;

          if (Object.keys(patch).length === 0) {
            throw new CLIError(
              "Specify at least one field to update (--score, --score-override, --note, --missing, --excused, --droppable, --released)."
            );
          }

          const students = parseListArg(args.student);
          const data = await apiCall("gradebook.cells.bulk_update", {
            class: args.class as string,
            column: args.column as string,
            students: students.length > 0 ? students : undefined,
            all_students: Boolean(args.allStudents),
            only_missing: Boolean(args.onlyMissing),
            include_dropped: Boolean(args.includeDropped),
            patch,
            dry_run: Boolean(args.dryRun)
          });

          const r = (data.result ?? {}) as Record<string, unknown>;
          // A release change queues public recalculation through a trigger, outside `enqueued`.
          const failure = r.incomplete === true ? (r.failure as Record<string, unknown> | undefined) : undefined;
          // An uncertain failed batch may also have queued recalculation.
          if (
            !args.dryRun &&
            args.wait &&
            (Number(r.enqueued ?? 0) > 0 ||
              Number(r.released_changed ?? 0) > 0 ||
              Number(failure?.uncertain_cells ?? 0) > 0)
          ) {
            // The writes have committed; a polling failure must not hide what they did.
            try {
              data.wait = await waitForRecalc(args.class as string, {
                students: !args.allStudents && students.length > 0 ? students : undefined,
                timeoutSeconds: args.waitTimeout as number,
                quiet: Boolean(args.json)
              });
            } catch (err) {
              data.wait_error = err instanceof Error ? err.message : String(err);
              process.exitCode = 1;
              logger.error(
                `Waiting for recalculation failed: ${data.wait_error}. Check with \`pawtograder gradebook recalc status\`.`
              );
            }
          }

          // Cells edited by someone else between the server's read and its write, or missing from the
          // gradebook, are not written.
          const conflicts = Number(r.conflicts ?? 0);
          const notFound = Number(r.not_found ?? 0);
          if (conflicts > 0 || notFound > 0 || failure) process.exitCode = 1;

          if (emitJson(args, data)) return;
          const col = (data.column ?? {}) as Record<string, unknown>;
          const skipped = Number(r.skipped_not_missing ?? 0);
          logger.success(
            `${args.dryRun ? "Dry run" : failure ? (Number(failure.batch) === 1 ? "Update failed" : "Partially updated") : "Updated"} "${col.slug}": matched=${r.matched ?? 0}, changed=${r.changed ?? 0}, unchanged=${r.unchanged ?? 0}, enqueued=${r.enqueued ?? 0}` +
              (skipped > 0 ? `, skipped_not_missing=${skipped}` : "") +
              (notFound > 0 ? `, not_found=${notFound}` : "") +
              (conflicts > 0 ? `, conflicts=${conflicts}` : "")
          );
          if (skipped > 0) {
            logger.info(`${skipped} cell(s) were no longer missing when written and were skipped (--only-missing).`);
          }
          if (failure) {
            logger.error(
              `Batch ${failure.batch} of ${failure.batches} failed: ${failure.error}. ` +
                (Number(failure.batch) === 1
                  ? `No earlier batch was written. `
                  : `The counts above are from the earlier batches, which were written. `) +
                `The failed batch's ${failure.uncertain_cells} cell(s) may or may not have been ` +
                `written, and ${failure.unattempted_cells} later cell(s) were not sent. Check the column before re-running: a re-run reads the ` +
                `cells again, so it shows cells already written as unchanged, but it also overwrites any edit made ` +
                `to these cells since this run, without a conflict.`
            );
          }
          if (notFound > 0) {
            logger.warning(
              `${notFound} cell(s) had no gradebook cell to update (the student or column may have been removed after the roster was read) and were NOT written:`
            );
            for (const row of ((r.not_found_rows ?? []) as Array<Record<string, unknown>>).slice(0, 10)) {
              logger.warning(`  - ${row.student_email ?? row.student_name ?? row.student_id}`);
            }
            if (notFound > 10) {
              logger.warning(`  ... and ${notFound - 10} more (see --json output)`);
            }
          }
          if (conflicts > 0) {
            logger.warning(
              `${conflicts} cell(s) changed while this command ran and were NOT written. Re-run to apply over the new values:`
            );
            for (const row of ((r.conflict_rows ?? []) as Array<Record<string, unknown>>).slice(0, 10)) {
              const cur = (row.current ?? {}) as Record<string, unknown>;
              logger.warning(
                `  - ${row.student_email ?? row.student_name ?? row.student_id}: now score=${cur.score ?? "null"}, override=${cur.score_override ?? "null"}`
              );
            }
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "Specify a cells action");
}
