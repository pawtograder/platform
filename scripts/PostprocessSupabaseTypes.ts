import fs from "fs";
import path from "path";
import { COLUMNS } from "../lib/bugReport/privacy";
import { brandPiiColumns } from "./bugReport/brandPiiColumns";
import { runBugReportPostprocess } from "./bugReport/privacyArtifacts";

const AUDIT_PARTITION_KEY_PATTERN = /^\s{6}audit_\d{8}:\s\{$/;

function getBraceDelta(line: string) {
  const openBraces = (line.match(/\{/g) ?? []).length;
  const closeBraces = (line.match(/\}/g) ?? []).length;
  return openBraces - closeBraces;
}

function stripAuditPartitions(content: string) {
  const lines = content.split("\n");
  const filtered: string[] = [];

  let skippingPartitionBlock = false;
  let braceDepth = 0;

  for (const line of lines) {
    if (!skippingPartitionBlock && AUDIT_PARTITION_KEY_PATTERN.test(line)) {
      skippingPartitionBlock = true;
      braceDepth = getBraceDelta(line);
      continue;
    }

    if (skippingPartitionBlock) {
      braceDepth += getBraceDelta(line);
      if (braceDepth <= 0) {
        skippingPartitionBlock = false;
      }
      continue;
    }

    filtered.push(line);
  }

  return filtered.join("\n");
}

// Columns that a BEFORE INSERT trigger always fills. They are NOT NULL with no default, so the
// generator marks them required on Insert; callers may leave them out.
const TRIGGER_FILLED_INSERT_COLUMNS: Record<string, string[]> = {
  user_roles: ["class_role_id"] // trg_user_roles_set_default_class_role
};

const TABLE_KEY_PATTERN = /^\s{6}(\w+):\s\{$/;
const INSERT_KEY_PATTERN = /^\s{8}Insert:\s\{$/;
const SECTION_END_PATTERN = /^\s{8}\}$/;
const COLUMN_PATTERN = /^(\s{10})(\w+):\s(.*)$/;

function makeTriggerFilledColumnsOptional(content: string) {
  const lines = content.split("\n");
  let columns: string[] | undefined;
  let inInsert = false;

  const updated = lines.map((line) => {
    const tableMatch = line.match(TABLE_KEY_PATTERN);
    if (tableMatch) {
      columns = TRIGGER_FILLED_INSERT_COLUMNS[tableMatch[1]];
      inInsert = false;
      return line;
    }
    if (INSERT_KEY_PATTERN.test(line)) {
      inInsert = true;
      return line;
    }
    if (SECTION_END_PATTERN.test(line)) {
      inInsert = false;
      return line;
    }

    const columnMatch = inInsert && columns ? line.match(COLUMN_PATTERN) : null;
    if (columnMatch && columns?.includes(columnMatch[2])) {
      return `${columnMatch[1]}${columnMatch[2]}?: ${columnMatch[3]}`;
    }
    return line;
  });

  return updated.join("\n");
}

// Columns of a set-returning function that can be NULL. The generator marks every column a
// function returns as non-null, whatever the SQL does.
const NULLABLE_FUNCTION_RETURN_COLUMNS: Record<string, string[]> = {
  // LEFT JOIN LATERAL on the active submission (a candidate may have none), and no preview yet
  deadline_regrade_comparisons: [
    "current_submission_id",
    "current_score",
    "current_autograder_score",
    "current_released",
    "current_completed",
    "current_hand_points",
    "current_comment_count",
    "current_pushed_at",
    "current_student_tweak_count",
    "current_state",
    "staged_submission_id",
    "staged_score"
  ],
  forgejo_group_repo_revocations_needed: ["repository_id"], // returns the nullable table column
  lookup_push_direct_submission_for_event: ["seed_job_id"], // null unless a repository seed made the submission
  // NULL for an unreleased grading review (CASE ... END), and LEFT JOINed assignment / group columns
  get_student_submission_feedback: [
    "assignment_group_id",
    "assignment_total_points",
    "grading_released_at",
    "grading_total_score"
  ],
  list_live_deferred_replacement_submissions: ["assignment_group_id", "profile_id"], // a submission has one or the other
  office_hours_queue_health: ["unstaffed_seconds"], // NULL while a shift is running (CASE ... ELSE NULL)
  gradebook_config_audit_history: ["user_id", "actor_name", "old", "new"] // NULL on system actions, LEFT JOINs, or INSERT/DELETE audit rows
};

const RETURNS_KEY_PATTERN = /^\s{8}Returns:\s\{$/;
const RETURNS_END_PATTERN = /^\s{8}\}/;

function makeFunctionReturnColumnsNullable(content: string) {
  const lines = content.split("\n");
  let columns: string[] | undefined;
  let inReturns = false;

  const updated = lines.map((line) => {
    const functionMatch = line.match(TABLE_KEY_PATTERN);
    if (functionMatch) {
      columns = NULLABLE_FUNCTION_RETURN_COLUMNS[functionMatch[1]];
      inReturns = false;
      return line;
    }
    if (RETURNS_KEY_PATTERN.test(line)) {
      inReturns = true;
      return line;
    }
    if (RETURNS_END_PATTERN.test(line)) {
      inReturns = false;
      return line;
    }

    const columnMatch = inReturns && columns ? line.match(COLUMN_PATTERN) : null;
    if (columnMatch && columns?.includes(columnMatch[2])) {
      const [, indent, name, rest] = columnMatch;
      const type = rest.replace(/;$/, "");
      if (/\|\s*null$/.test(type)) return line;
      return `${indent}${name}: ${type} | null${rest.endsWith(";") ? ";" : ""}`;
    }
    return line;
  });

  return updated.join("\n");
}

// Arguments of a function that callers may pass as NULL. The generator types every argument as non-null, and one
// without a default as required, whatever the SQL accepts.
const NULLABLE_FUNCTION_ARGS: Record<string, string[]> = {
  acquire_repository_git_lease: ["p_seed_job_id"], // NULL when the lease is not for a seed job
  apply_autograder_solution_config: ["p_autograder_points"], // NULL leaves the points as they are
  commit_assignment_solution_repo: ["p_autograder_points", "p_config"], // NULL when the solution repo has no config
  instructor_move_student_between_groups: ["p_old_group_id", "p_new_group_id"], // NULL is "in no group"
  // NULL leaves the column as it is. For the p_expected_ shas it is a value to expect.
  update_repository_metadata_with_lease: [
    "p_desired_handout_sha",
    "p_expected_desired_handout_sha",
    "p_expected_sync_msg_id",
    "p_expected_synced_handout_sha",
    "p_expected_synced_repo_sha",
    "p_sync_block_reason",
    "p_sync_blocked_at",
    "p_sync_data",
    "p_synced_handout_sha",
    "p_synced_repo_sha",
    "p_verified_handout_sha"
  ]
};

const FUNCTIONS_SECTION_PATTERN = /^\s{4}Functions:\s\{$/;
const FUNCTIONS_SECTION_END_PATTERN = /^\s{4}\}/;
const ARGS_KEY_PATTERN = /^\s{8}Args:\s\{$/;
const INLINE_ARGS_PATTERN = /^(\s{8}Args:\s\{)(.+)(\};?)$/;
const ARG_PATTERN = /(\b\w+)(\??):\s([^;]+)/g;

/** Throws when a listed argument is gone, so the list can't silently stop applying. */
function makeFunctionArgsNullable(content: string) {
  const found = new Set<string>();
  let functionName = "";
  let inFunctions = false;
  let inArgs = false;

  const addNull = (args: string) =>
    args.replace(ARG_PATTERN, (match, name: string, optional: string, type: string) => {
      if (!NULLABLE_FUNCTION_ARGS[functionName]?.includes(name)) return match;
      found.add(`${functionName}.${name}`);
      const trimmed = type.trimEnd();
      if (/\|\s*null$/.test(trimmed)) return match;
      return `${name}${optional}: ${trimmed} | null${type.slice(trimmed.length)}`;
    });

  const updated = content.split("\n").map((line) => {
    if (FUNCTIONS_SECTION_PATTERN.test(line)) inFunctions = true;
    else if (FUNCTIONS_SECTION_END_PATTERN.test(line)) inFunctions = false;
    if (!inFunctions) return line;

    const functionMatch = line.match(TABLE_KEY_PATTERN);
    if (functionMatch) {
      functionName = functionMatch[1];
      inArgs = false;
      return line;
    }
    if (ARGS_KEY_PATTERN.test(line)) {
      inArgs = true;
      return line;
    }
    if (SECTION_END_PATTERN.test(line) || RETURNS_KEY_PATTERN.test(line)) inArgs = false;
    const inline = line.match(INLINE_ARGS_PATTERN);
    if (inline) return `${inline[1]}${addNull(inline[2])}${inline[3]}`;
    return inArgs ? addNull(line) : line;
  });

  const missing = Object.entries(NULLABLE_FUNCTION_ARGS)
    .flatMap(([name, args]) => args.map((arg) => `${name}.${arg}`))
    .filter((key) => !found.has(key));
  if (missing.length > 0) {
    throw new Error(
      `NULLABLE_FUNCTION_ARGS lists arguments that are not in the generated types: ${missing.join(", ")}`
    );
  }
  return updated.join("\n");
}

async function run() {
  const targets = process.argv.slice(2);
  if (targets.length === 0) {
    throw new Error("Usage: npx tsx scripts/PostprocessSupabaseTypes.ts <file-path> [more-file-paths...]");
  }

  for (const target of targets) {
    const resolvedPath = path.resolve(target);
    const original = fs.readFileSync(resolvedPath, "utf8");
    const stripped = stripAuditPartitions(original);
    if (stripped !== original) {
      // eslint-disable-next-line no-console
      console.log(`Removed rotating audit partition types from ${target}`);
    } else {
      // eslint-disable-next-line no-console
      console.log(`No rotating audit partition types found in ${target}`);
    }

    let updated = makeTriggerFilledColumnsOptional(stripped);
    if (updated !== stripped) {
      // eslint-disable-next-line no-console
      console.log(`Marked trigger-filled Insert columns optional in ${target}`);
    }

    const beforeNullable = updated;
    updated = makeFunctionReturnColumnsNullable(updated);
    if (updated !== beforeNullable) {
      // eslint-disable-next-line no-console
      console.log(`Marked nullable function return columns in ${target}`);
    }

    const beforeNullableArgs = updated;
    updated = makeFunctionArgsNullable(updated);
    if (updated !== beforeNullableArgs) {
      // eslint-disable-next-line no-console
      console.log(`Marked nullable function arguments in ${target}`);
    }

    // Brand classified Row columns as Pii<kind, T> for the pii-render lint rule (bug reporter, package 4b).
    if (path.basename(resolvedPath) === "SupabaseTypes.d.ts") {
      const branded = brandPiiColumns(updated, (key) => COLUMNS[key]);
      updated = branded.source;
      // eslint-disable-next-line no-console
      console.log(`Branded ${branded.branded} classified Row columns as Pii<kind, T> in ${target}`);
    }
    if (updated !== original) fs.writeFileSync(resolvedPath, updated, "utf8");

    // The bug reporter's privacy classification must cover the public schema (lib/bugReport/privacy.ts).
    if (path.basename(resolvedPath) === "SupabaseTypes.d.ts") {
      const error = await runBugReportPostprocess(updated);
      if (error) {
        // eslint-disable-next-line no-console
        console.error(error);
        process.exitCode = 1;
      }
    }
  }
}

run().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});
