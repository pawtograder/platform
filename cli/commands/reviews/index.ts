/**
 * Reviews command group
 *
 * Usage:
 *   pawtograder reviews list --assignment <identifier> --class <identifier> [--status pending] [--json]
 *   pawtograder reviews assign --assignment <identifier> --class <identifier> --due-date 2026-09-01 [--by-part]
 *   pawtograder reviews assign --assignment <identifier> --class <identifier> --due-date 2026-09-01 --file drafts.json
 *   pawtograder reviews assign --assignment <identifier> --class <identifier> --due-date 2026-09-01 --csv graders.csv [--dry-run]
 */

import * as fs from "fs";
import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { logger, handleError, CLIError } from "@/cli/utils/logger";
import { addJsonOption, emitJson, printTable, formatDateTime, formatZoneLabel, truncate } from "@/cli/utils/output";
import { normalizeDate } from "@/cli/utils/schedule";
import { MAX_CSV_FILE_BYTES } from "@/supabase/functions/_shared/csvReviewAssignment";

export const command = "reviews <action>";
export const describe = "Manage submission reviews and review assignments";

/** Reads and parses a `--file` draft manifest. */
function readDraftManifest(filePath: string): unknown {
  if (!fs.existsSync(filePath)) {
    throw new CLIError(`Draft manifest not found: ${filePath}`);
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CLIError(`Failed to read ${filePath}: ${msg}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CLIError(
      `${filePath} is not valid JSON: ${msg}\n` +
        '   Expected an array of {"assignee_profile_id": "...", "submission_id": 1, "rubric_part_id": null}'
    );
  }
}

/** Reads a `--csv` file. Parsing and resolution happen on the server, shared with the web page. */
function readCsvFile(filePath: string): string {
  if (!fs.existsSync(filePath)) {
    throw new CLIError(`CSV file not found: ${filePath}`);
  }
  let size: number;
  try {
    size = fs.statSync(filePath).size;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CLIError(`Failed to inspect ${filePath}: ${msg}`);
  }
  if (size > MAX_CSV_FILE_BYTES) {
    throw new CLIError(
      `CSV file ${filePath} is too large (${(size / (1024 * 1024)).toFixed(2)} MB); ` +
        `maximum size is ${Math.round(MAX_CSV_FILE_BYTES / (1024 * 1024))} MB`
    );
  }
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CLIError(`Failed to read ${filePath}: ${msg}`);
  }
}

/**
 * Planned drafts `bulk_assign_reviews` skipped when it wrote them: a grading conflict, grading
 * automation, concurrent slot coverage, an unready submission, or a submission superseded while
 * the command ran.
 */
export function countSkippedDrafts(data: {
  skipped_conflicts?: number;
  skipped_auto_assigned?: number;
  skipped_already_covered?: number;
  skipped_unready?: number;
  skipped_retargets?: number;
}): number {
  return (
    (data.skipped_conflicts ?? 0) +
    (data.skipped_auto_assigned ?? 0) +
    (data.skipped_already_covered ?? 0) +
    (data.skipped_unready ?? 0) +
    (data.skipped_retargets ?? 0)
  );
}

/**
 * Sends `reviews assign` to the server: a CSV to `reviews.assign_csv`, anything else to
 * `reviews.assign`.
 *
 * The CSV has its own command because this CLI is published independently of the Edge Function.
 * A deployment from before CSV support ignored an unknown `csv` parameter on reviews.assign and ran
 * round-robin allocation over the whole class; it rejects reviews.assign_csv as an unknown command
 * before writing anything.
 */
export async function assignReviews(params: Record<string, unknown>) {
  if (params.csv === undefined) return apiCall("reviews.assign", params);
  try {
    return await apiCall("reviews.assign_csv", params);
  } catch (err) {
    if (err instanceof CLIError && err.message.includes("Unknown command: reviews.assign_csv")) {
      throw new CLIError(
        "This Pawtograder server does not support --csv yet (it has no reviews.assign_csv command). " +
          "Nothing was assigned. Use the CSV import on the Bulk Assign Grading page, or ask an admin " +
          "to update the server."
      );
    }
    throw err;
  }
}

interface CsvRowReport {
  line: number;
  student_email: string;
  grader_email: string;
  rubric_part: string | null;
  status: "ready" | "duplicate" | "already_assigned" | "stale_assignment" | "error";
  errors: string[];
  warnings: string[];
  submission_id: number | null;
  rubric_part_name: string | null;
  updates_existing_review?: boolean;
  reopens_completed_review?: boolean;
  existing_due_date?: string | null;
}

/** Prints the per-row outcome of a `--csv` run. Returns whether any row had an error. */
function printCsvReport(csv: {
  rows: CsvRowReport[];
  summary: {
    rows: number;
    ready: number;
    duplicate: number;
    already_assigned: number;
    stale_assignment?: number;
    error: number;
  };
  ignored_columns: string[];
}): boolean {
  if (csv.ignored_columns.length > 0) {
    logger.warning(`Ignored column(s): ${csv.ignored_columns.join(", ")}`);
  }
  const label: Record<CsvRowReport["status"], string> = {
    ready: "assign",
    duplicate: "duplicate",
    already_assigned: "already assigned",
    stale_assignment: "STALE",
    error: "ERROR"
  };
  printTable(
    ["Line", "Student", "Grader", "Part", "Submission", "Outcome", "Details"],
    csv.rows.map((row) => [
      row.line,
      row.student_email,
      row.grader_email,
      row.rubric_part_name ?? row.rubric_part ?? "(whole rubric)",
      row.submission_id,
      label[row.status],
      truncate([...row.errors, ...row.warnings].join("; "), 100)
    ])
  );
  logger.blank();
  const { summary } = csv;
  logger.info(
    `CSV rows: ${summary.rows} — to assign: ${summary.ready}, already assigned: ${summary.already_assigned}, ` +
      `duplicates: ${summary.duplicate}, on a superseded submission: ${summary.stale_assignment ?? 0}, ` +
      `errors: ${summary.error}`
  );
  const updatingExisting = csv.rows.filter((row) => row.status === "ready" && row.updates_existing_review);
  if (updatingExisting.length > 0) {
    const reopenedCount = updatingExisting.filter((row) => row.reopens_completed_review).length;
    logger.warning(
      `${updatingExisting.length} row(s) add a rubric part to an existing review assignment and will update its ` +
        `due date${reopenedCount > 0 ? ` (${reopenedCount} will reopen completed work)` : ""}:`
    );
    for (const row of updatingExisting) {
      for (const message of row.warnings) logger.info(`  line ${row.line}: ${message}`);
    }
  }
  const failed = csv.rows.filter((row) => row.status === "error" || row.status === "stale_assignment");
  if (failed.length > 0) {
    logger.warning(`${failed.length} row(s) were not assigned:`);
    for (const row of failed) {
      for (const message of row.errors) logger.info(`  line ${row.line}: ${message}`);
    }
  }
  return failed.length > 0;
}

export const builder = (yargs: Argv) => {
  return yargs
    .command(
      "list",
      "List review assignments for an assignment",
      (yargs) => {
        return addJsonOption(
          yargs
            .option("class", {
              alias: "c",
              describe: "Class ID, slug, or name",
              type: "string",
              demandOption: true
            })
            .option("assignment", {
              alias: "a",
              describe: "Assignment ID or slug",
              type: "string",
              demandOption: true
            })
            .option("rubric", {
              describe: "Restrict to one rubric: grading, self_review, meta, or a rubric ID (default: all rounds)",
              type: "string"
            })
            .option("assignee", {
              describe: "Filter by assignee profile ID or name substring",
              type: "string"
            })
            .option("status", {
              describe: "Filter by completion state",
              type: "string",
              choices: ["pending", "completed", "all"],
              default: "all"
            })
            .option("limit", {
              describe: "Maximum review assignments to return (max 5000; use --offset to read past that)",
              type: "number",
              default: 1000
            })
            .option("offset", {
              describe: "Skip this many review assignments before listing",
              type: "number",
              default: 0
            })
        );
      },
      async (args) => {
        try {
          const data = await apiCall("reviews.list", {
            class: args.class as string,
            assignment: args.assignment as string,
            rubric: args.rubric as string | undefined,
            assignee: args.assignee as string | undefined,
            status: args.status as string,
            limit: args.limit as number,
            offset: args.offset as number
          });

          if (emitJson(args, data)) return;

          const tz = data.class.time_zone as string | null;
          logger.step(`Review assignments for ${data.assignment.title} (${data.class.name})${formatZoneLabel(tz)}`);

          const reviews = data.reviews ?? [];
          if (reviews.length === 0) {
            logger.info("No review assignments found.");
            return;
          }

          printTable(
            ["ID", "Assignee", "Submission", "Rubric Parts", "Due", "Completed", "Score"],
            reviews.map((r: Record<string, unknown>) => [
              r.id as number,
              (r.assignee_name as string | null) ?? (r.assignee_profile_id as string),
              r.submission_id as number,
              truncate((r.rubric_part_names as string[]).join(", ") || "(whole rubric)", 32),
              // Date *and* time: --due-date takes a wall-clock time or an explicit
              // offset, so a date alone made 09:00 and 17:00 deadlines identical in
              // this table and sent the operator to --json to see what they had set.
              formatDateTime(r.due_date as string | null, tz),
              // The composite rule: the assignment itself, or the linked review
              // completed by this assignee. Matching the web reviews table.
              r.review_completed_by_assignee
                ? formatDateTime((r.completed_at as string | null) ?? (r.review_completed_at as string | null), tz)
                : "-",
              r.review_total_score as number | null
            ])
          );

          logger.blank();
          logger.info(
            `Showing ${data.summary.total} of ${data.summary.matching} matching ` +
              `(${data.summary.completed} completed, ${data.summary.pending} pending across the assignment)`
          );
          if (data.summary.truncated) {
            logger.warning(
              `Output truncated at --limit ${args.limit}. Continue with --offset ${data.summary.next_offset}.`
            );
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "assign",
      "Create review assignments, balanced round-robin across graders or from a manifest",
      (yargs) => {
        return addJsonOption(
          yargs
            .option("class", {
              alias: "c",
              describe: "Class ID, slug, or name",
              type: "string",
              demandOption: true
            })
            .option("assignment", {
              alias: "a",
              describe: "Assignment ID or slug",
              type: "string",
              demandOption: true
            })
            .option("rubric", {
              describe: "Rubric to assign: grading, self_review, meta, or a rubric ID",
              type: "string",
              default: "grading"
            })
            .option("due-date", {
              describe:
                "Due date for the created assignments. A bare date (YYYY-MM-DD or MM/DD/YYYY) means " +
                "end of that day in the class's time zone; append T17:00 for a specific time, or " +
                "pass a timestamp with an offset to be explicit.",
              type: "string",
              demandOption: true
            })
            .option("grader", {
              describe: "Restrict the pool to these grader profile IDs (repeatable; default: all class staff)",
              type: "string",
              array: true
            })
            .option("by-part", {
              describe: "Create one assignment per rubric part instead of one per submission",
              type: "boolean",
              default: false
            })
            .option("include-non-submitters", {
              describe:
                "Also assign manual placeholder stubs (students who did not submit). Excluded by default, " +
                "matching the web bulk-assign page.",
              type: "boolean",
              default: false
            })
            .option("file", {
              alias: "f",
              describe: "JSON manifest of explicit assignments, instead of round-robin allocation",
              type: "string"
            })
            .option("csv", {
              describe:
                "CSV of student_email,grader_email[,rubric_part] rows (header required; rubric_part is a part " +
                "name or id, omitted for the whole rubric). Group submissions are assigned once.",
              type: "string"
            })
            .option("dry-run", {
              describe: "Show what would be assigned without writing anything",
              type: "boolean",
              default: false
            })
            .check((argv) => {
              // A bare `--csv` or `--file` parses as "", which is falsy: without this it fell
              // through to round-robin allocation across the whole class.
              for (const [flag, value] of [
                ["--csv", argv.csv],
                ["--file", argv.file]
              ] as const) {
                if (value !== undefined && (typeof value !== "string" || value.trim() === "")) {
                  throw new Error(`${flag} needs a file path`);
                }
              }
              if (argv.file && argv.csv) {
                throw new Error("--file and --csv cannot be combined; pass one or the other");
              }
              if (argv.file && (argv.grader || argv.byPart || argv.includeNonSubmitters)) {
                throw new Error(
                  "--file supplies explicit assignments; it cannot be combined with --grader, --by-part, " +
                    "or --include-non-submitters"
                );
              }
              if (argv.csv && (argv.grader || argv.byPart)) {
                throw new Error(
                  "--csv supplies explicit assignments; it cannot be combined with --grader or --by-part"
                );
              }
              return true;
            })
        );
      },
      async (args) => {
        try {
          // A timestamp that already carries an offset is passed through untouched;
          // the server interprets bare dates and times in the class's time zone.
          const rawDueDate = String(args.dueDate);
          const dueDate = /(?:Z|[+-]\d{2}:?\d{2})$/.test(rawDueDate)
            ? rawDueDate
            : normalizeDate(rawDueDate, "--due-date");

          const params: Record<string, unknown> = {
            class: args.class as string,
            assignment: args.assignment as string,
            rubric: args.rubric as string,
            due_date: dueDate,
            dry_run: args.dryRun as boolean
          };

          if (args.file !== undefined) {
            params.drafts = readDraftManifest(args.file as string);
          } else if (args.csv !== undefined) {
            params.csv = readCsvFile(args.csv as string);
            if (args.includeNonSubmitters) params.include_non_submitters = true;
          } else {
            if (args.grader) params.graders = args.grader as string[];
            params.by_part = args.byPart as boolean;
            params.include_non_submitters = args.includeNonSubmitters as boolean;
          }

          // A CSV goes to its own command. A deployment from before CSV support ignored an unknown
          // `csv` parameter on reviews.assign and ran round-robin allocation over the whole class;
          // it rejects reviews.assign_csv as an unknown command instead.
          const data = await assignReviews(params);

          // A CSV row that could not be assigned fails the command (exit code 1) even though the
          // valid rows are still assigned, so a script notices. So does a planned draft that
          // bulk_assign_reviews skipped at write time (a conflict, automation or an unready
          // submission that appeared after the plan was built): the file was only partly written.
          const csvHadErrors = Boolean(
            data.csv && (data.csv.summary.error > 0 || (data.csv.summary.stale_assignment ?? 0) > 0)
          );
          const csvSkippedAtWrite = data.csv && !data.dry_run ? countSkippedDrafts(data) : 0;
          if (csvHadErrors || csvSkippedAtWrite > 0) process.exitCode = 1;

          if (emitJson(args, data)) return;

          const drafts = data.drafts ?? [];

          if (data.dry_run) {
            logger.step("DRY RUN - No review assignments will be created");
          }
          logger.info(`Assignment: ${data.assignment.title} (${data.assignment.slug})`);
          logger.info(`Rubric ID: ${data.rubric_id}`);
          logger.info(`Due: ${data.due_date}`);
          logger.blank();

          if (data.csv) {
            printCsvReport(data.csv);
            logger.blank();
          }

          // `load` and this count cover new assignments only; the repointed ones are
          // reported separately below, because a grader keeping work they already had
          // is not new load on them.
          const load = (data.load ?? []) as Array<{ assignee_profile_id: string; count: number }>;
          const newCount = load.reduce((sum, entry) => sum + entry.count, 0);

          if (drafts.length === 0) {
            logger.info(data.message ?? "Nothing to assign.");
          } else if (newCount === 0) {
            logger.info("Planned: no new review assignments.");
          } else {
            printTable(
              ["Grader", "New reviews"],
              load.map((entry) => [entry.assignee_profile_id, entry.count])
            );
            logger.blank();
            logger.info(`Planned: ${newCount} new review assignment(s)`);
          }

          const excluded = data.submissions_excluded;
          if (
            excluded &&
            (excluded.stubs > 0 ||
              excluded.dropped_students > 0 ||
              (excluded.ingestion_pending ?? 0) > 0 ||
              (excluded.archived_groups ?? 0) > 0)
          ) {
            if (excluded.stubs > 0) {
              logger.info(
                `Skipped ${excluded.stubs} placeholder stub(s) with no submission ` +
                  "(pass --include-non-submitters to grade them)"
              );
            }
            if (excluded.dropped_students > 0) {
              logger.info(`Skipped ${excluded.dropped_students} submission(s) whose students are no longer enrolled`);
            }
            if ((excluded.archived_groups ?? 0) > 0) {
              logger.info(`Skipped ${excluded.archived_groups} submission(s) of archived groups`);
            }
            if ((excluded.ingestion_pending ?? 0) > 0) {
              logger.info(
                `Skipped ${excluded.ingestion_pending} submission(s) whose files are still being ingested ` +
                  "(or ingestion failed); run again once ingestion finishes"
              );
            }
          }

          if (data.skipped_already_assigned > 0) {
            logger.info(`Already assigned, left alone: ${data.skipped_already_assigned}`);
          }

          if (data.stale_collisions > 0) {
            logger.warning(
              `${data.stale_collisions} assignment(s) still point at a superseded submission whose ` +
                "replacement is already assigned. Retargeting them would collide or duplicate the work — " +
                "delete the stale ones on the assignment's Manage Review Assignments page (All Assignments tab) " +
                "instead; the CLI has no command for it."
            );
          }

          if (data.retargeted_stale > 0) {
            logger.info(
              `Repointed to current submissions: ${data.retargeted_stale} ` +
                "(existing assignments that referenced a superseded submission)"
            );
          }

          const staleSkipped = (data.stale_skipped ?? []) as Array<{
            review_assignment_id: number;
            assignee_profile_id: string;
            stale_submission_id: number;
            submission_id: number;
            reason:
              | "grading_conflict"
              | "assignee_ineligible"
              | "auto_assigned"
              | "current_submission_assigned"
              | "submission_not_ready";
          }>;
          // A row whose current submission is not ready to grade is repaired by a later run, so it is
          // not listed for deletion.
          const staleNotReady = staleSkipped.filter((entry) => entry.reason === "submission_not_ready");
          if (staleNotReady.length > 0) {
            logger.warning(
              `${staleNotReady.length} assignment(s) still point at a superseded submission because the current ` +
                "submission is not ready to grade (its files are still syncing, missing or rejected, its exam scan " +
                "is not finalized, or a newer submission is syncing). Run again once it is ready " +
                `(review assignment ${staleNotReady
                  .slice(0, 10)
                  .map((entry) => entry.review_assignment_id)
                  .join(", ")}${staleNotReady.length > 10 ? ", …" : ""}).`
            );
          }
          const staleToClear = staleSkipped.filter((entry) => entry.reason !== "submission_not_ready");
          if (staleToClear.length > 0) {
            logger.warning(
              `${staleToClear.length} assignment(s) still point at a superseded submission and were not repointed, ` +
                "because their grader must not have the current one or another grader already has it. " +
                "Delete these stale assignments on the assignment's Manage Review Assignments page " +
                "(All Assignments tab); the current submissions go to other graders (run again if any is still " +
                "unassigned)."
            );
            for (const entry of staleToClear.slice(0, 10)) {
              const why =
                entry.reason === "grading_conflict"
                  ? "grading conflict or self-review"
                  : entry.reason === "auto_assigned"
                    ? "grading automation assigned the submission to another grader while the command ran"
                    : entry.reason === "current_submission_assigned"
                      ? "the current submission already has a review of this work, likely from grading automation " +
                        "while the command ran"
                      : "grader can no longer be given reviews (disabled, or role lacks grade_submissions)";
              logger.info(
                `  review assignment ${entry.review_assignment_id}: ${entry.assignee_profile_id} on submission ` +
                  `${entry.stale_submission_id} (current ${entry.submission_id}): ${why}`
              );
            }
            if (staleToClear.length > 10) {
              logger.info(`  … and ${staleToClear.length - 10} more`);
            }
          }

          const unassignable = data.unassignable ?? [];
          if (unassignable.length > 0) {
            logger.warning(
              `${unassignable.length} submission(s) had no eligible grader after grading conflicts and ` +
                "self-review exclusions; they were not assigned."
            );
            for (const entry of unassignable.slice(0, 10)) {
              logger.info(
                `  submission ${entry.submission_id}${entry.rubric_part_id ? ` part ${entry.rubric_part_id}` : ""}`
              );
            }
            if (unassignable.length > 10) {
              logger.info(`  … and ${unassignable.length - 10} more`);
            }
          }

          if (data.dry_run) {
            logger.blank();
            logger.info("Re-run without --dry-run to create these assignments.");
            return;
          }

          if (data.result) {
            logger.blank();
            logger.success("Review assignments written");
            logger.info(`Created: ${data.result.assignments_created}`);
            logger.info(`Updated: ${data.result.assignments_updated}`);
            if (data.result.assignments_retargeted) {
              logger.info(`Retargeted to newer submissions: ${data.result.assignments_retargeted}`);
            }
            if (data.result.assignments_reopened) {
              logger.info(`Reopened (new part added to completed work): ${data.result.assignments_reopened}`);
            }
            logger.info(`Rubric parts linked: ${data.result.parts_created}`);
            logger.info(`Submission reviews created: ${data.result.submission_reviews_created}`);
            if (data.skipped_conflicts > 0) {
              logger.warning(
                `${data.skipped_conflicts} draft(s) were skipped because a grading conflict was recorded while ` +
                  "the command ran. Run it again to assign that work to someone else."
              );
            }
            if (data.skipped_auto_assigned > 0) {
              const ids = (data.skipped_auto_assigned_submission_ids ?? []) as number[];
              logger.warning(
                `${data.skipped_auto_assigned} draft(s) were skipped because grading automation assigned their ` +
                  `submission to another grader while the command ran (submission ${ids.slice(0, 10).join(", ")}` +
                  `${ids.length > 10 ? ", …" : ""}). Another grader has that work; assignments that could not be ` +
                  "repointed for this reason are listed above."
              );
            }
            if (data.skipped_already_covered > 0) {
              const ids = (data.skipped_already_covered_submission_ids ?? []) as number[];
              logger.warning(
                `${data.skipped_already_covered} draft(s) were skipped because another staff member assigned that ` +
                  `submission or rubric part concurrently (submission ${ids.slice(0, 10).join(", ")}` +
                  `${ids.length > 10 ? ", …" : ""}). Review the current assignments and re-run if needed.`
              );
            }
            if (data.skipped_unready > 0) {
              const ids = (data.skipped_unready_submission_ids ?? []) as number[];
              logger.warning(
                `${data.skipped_unready} draft(s) were skipped because their submission is not ready to grade ` +
                  "(its files are still syncing, missing or rejected, its exam scan is not finalized, or a newer " +
                  `submission is syncing) (submission ${ids.slice(0, 10).join(", ")}${ids.length > 10 ? ", …" : ""}). ` +
                  "Run again once they are ready."
              );
            }
            if (data.skipped_retargets > 0) {
              logger.warning(
                `${data.skipped_retargets} assignment(s) were not moved to the student's current submission, which ` +
                  "already had a review of the same work, likely from grading automation while the command ran. " +
                  "Repairs among them are listed above; new assignments drafted for a submission superseded " +
                  "during the run were not created. Run again to assign any work still unassigned."
              );
            }
            if (csvSkippedAtWrite > 0) {
              logger.error(
                `${csvSkippedAtWrite} planned CSV assignment(s) were skipped when written (see above); ` +
                  "the file was not fully applied"
              );
            }
            const unverified = (data.retarget_unverified ?? []) as number[];
            if (unverified.length > 0) {
              logger.warning(
                `Could not confirm whether ${unverified.length} assignment(s) on a superseded submission were ` +
                  `repointed (review assignment ${unverified.slice(0, 10).join(", ")}` +
                  `${unverified.length > 10 ? ", …" : ""}). Run the command again to check them.`
              );
            }
          }
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "You must specify an action");
};

export const handler = () => {};
