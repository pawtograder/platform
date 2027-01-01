/**
 * Classes command group
 *
 * Usage:
 *   pawtograder classes list
 *   pawtograder classes show <identifier>
 *   pawtograder classes roster -c <class> [--role grader|instructor|student] [--include-disabled] [--json]
 */

import type { Argv } from "yargs";
import { apiCall } from "@/cli/utils/api";
import { logger, handleError } from "@/cli/utils/logger";
import { addJsonOption, emitJson, printTable } from "@/cli/utils/output";

export const command = "classes <action>";
export const describe = "Manage classes";

export const builder = (yargs: Argv) => {
  return yargs
    .command(
      "list",
      "List all classes",
      (yargs) => addJsonOption(yargs),
      async (args) => {
        try {
          const data = await apiCall("classes.list");

          if (emitJson(args, data)) return;

          logger.step("Classes");
          const classes = data.classes;

          if (classes.length === 0) {
            logger.info("No classes found.");
            return;
          }

          printTable(
            ["ID", "Slug", "Name", "Term", "GitHub Org"],
            classes.map((c: Record<string, unknown>) => [
              c.id as number,
              c.slug as string,
              c.name as string,
              c.term as number | null,
              c.github_org as string | null
            ])
          );
          logger.blank();
          logger.info(`Total: ${classes.length} classes`);
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "show <identifier>",
      "Show details for a class",
      (yargs) => {
        return yargs.positional("identifier", {
          describe: "Class ID, slug, or name",
          type: "string",
          demandOption: true
        });
      },
      async (args) => {
        try {
          const data = await apiCall("classes.show", { identifier: args.identifier as string });
          const classData = data.class;

          logger.step(`Class: ${classData.name}`);
          logger.info(`ID: ${classData.id}`);
          logger.info(`Slug: ${classData.slug}`);
          logger.info(`Semester: ${classData.semester ?? "(not set)"}`);
          logger.info(`GitHub Org: ${classData.github_org || "(not set)"}`);
          logger.info(`Timezone: ${classData.time_zone || "(not set)"}`);
          logger.info(`Demo: ${classData.is_demo ? "Yes" : "No"}`);
        } catch (error) {
          handleError(error);
        }
      }
    )
    .command(
      "roster",
      "List a class's roster with private profile ids and emails (for reviews assign --file / --csv)",
      (yargs) => {
        return addJsonOption(
          yargs
            .option("class", {
              alias: "c",
              describe: "Class ID, slug, or name",
              type: "string",
              demandOption: true
            })
            .option("role", {
              describe: "Only this role",
              type: "string",
              choices: ["student", "grader", "instructor"]
            })
            .option("include-disabled", {
              describe: "Also list disabled (dropped) enrollments",
              type: "boolean",
              default: false
            })
        );
      },
      async (args) => {
        try {
          const data = await apiCall("classes.roster", {
            class: args.class as string,
            role: args.role as string | undefined,
            include_disabled: args.includeDisabled as boolean
          });

          if (emitJson(args, data)) return;

          logger.step(`Roster: ${data.class.name}`);
          const roster = (data.roster ?? []) as Array<Record<string, unknown>>;
          if (roster.length === 0) {
            logger.info("No one found.");
            return;
          }
          const sectionName = (section: unknown) => (section as { name?: string } | null)?.name ?? null;
          printTable(
            ["Name", "Email", "Role", "Class Section", "Lab Section", "Private Profile ID"],
            roster.map((r) => [
              `${(r.name as string | null) ?? "-"}${r.disabled ? " (disabled)" : ""}`,
              r.email as string | null,
              r.role as string,
              sectionName(r.class_section),
              sectionName(r.lab_section),
              r.private_profile_id as string
            ])
          );
          logger.blank();
          logger.info(`Total: ${roster.length}`);
        } catch (error) {
          handleError(error);
        }
      }
    )
    .demandCommand(1, "You must specify an action");
};

export const handler = () => {};
