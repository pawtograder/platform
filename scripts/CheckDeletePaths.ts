/**
 * Checks that every code path deleting `repositories`, `submissions`, `assignment_groups` or
 * `repository_seed_jobs` rows still handles every table that references them.
 *
 * Foreign keys into these tables are deliberately not ON DELETE CASCADE. A submission carries
 * grades, reviews, comments and regrade requests, and a cascade would delete all of it without
 * anyone deciding to. With NO ACTION, a delete path that misses a new child table raises 23503
 * and rolls back: it fails safe, and someone notices. The cost is that a missed table surfaces
 * as an error in production (dissolving a group whose repo had workflow_events rows did exactly
 * this). This script moves that failure to CI.
 *
 * Errors (exit 1), all read from the catalog of a migrated database:
 *   - a foreign key into one of those tables that FOREIGN_KEYS below does not list, or
 *     lists with a different ON DELETE rule. Decide how each delete path handles the new table,
 *     then add it to FOREIGN_KEYS. A new key should be NO ACTION, not CASCADE.
 *   - an entry in FOREIGN_KEYS that no longer exists.
 *   - a SQL path in SQL_DELETE_PATHS whose body (comments stripped) does not name a table that
 *     references its target with NO ACTION or RESTRICT, unless the path lists it in `leaves`.
 *   - a SQL path that does not name a table in ARRAY_REFERENCES for its target. Those tables hold ids of
 *     the target in an array column, which the catalog does not show as a reference.
 *   - a SQL function, or a file under supabase/functions, app, lib or scripts, that deletes from
 *     one of those tables and is not registered here. Delete repositories through
 *     public.delete_repository_rows, and an emptied group through
 *     public.dissolve_or_archive_empty_assignment_group; register a new submission delete path below.
 *
 * Not checked automatically: the TypeScript paths in TS_DELETE_PATHS. A submission rollback deletes one
 * submission it has just created, so it only clears the child rows the create-submission path
 * itself writes. When that path starts writing a new child table, add the table to the rollback
 * by hand. The rollbacks throw on any delete error, so a missed table fails safe.
 *
 * Usage: npx tsx scripts/CheckDeletePaths.ts
 * Connects to SUPABASE_DB_URL, then DATABASE_URL, then the local Supabase default.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Client } from "pg";

const DB_URL =
  process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

const TARGETS = ["repositories", "submissions", "assignment_groups", "repository_seed_jobs"] as const;
type Target = (typeof TARGETS)[number];
type OnDelete = "no action" | "restrict" | "cascade" | "set null" | "set default";

/**
 * Every foreign key into the target tables, keyed by constraint name. `note` says how
 * the delete paths treat it; CASCADE and SET NULL entries predate this check.
 */
const FOREIGN_KEYS: Record<
  string,
  { table: string; column: string; target: Target; onDelete: OnDelete; note: string }
> = {
  // ── into repositories ──
  submissions_repository_id_fkey: {
    table: "submissions",
    column: "repository_id",
    target: "repositories",
    onDelete: "no action",
    note: "delete_repository_rows never deletes submissions, so a repo with submissions cannot be deleted by accident"
  },
  repository_check_run_repository_id_fkey: {
    table: "repository_check_runs",
    column: "repository_id",
    target: "repositories",
    onDelete: "no action",
    note: "deleted by every repository delete path"
  },
  workflow_events_repository_id_fkey: {
    table: "workflow_events",
    column: "repository_id",
    target: "repositories",
    onDelete: "no action",
    note: "deleted by every repository delete path"
  },
  workflow_run_error_repository_id_fkey: {
    table: "workflow_run_error",
    column: "repository_id",
    target: "repositories",
    onDelete: "cascade",
    note: "telemetry"
  },
  repository_analytics_daily_repository_id_fkey: {
    table: "repository_analytics_daily",
    column: "repository_id",
    target: "repositories",
    onDelete: "cascade",
    note: "derived analytics, recomputable"
  },
  repository_analytics_items_repository_id_fkey: {
    table: "repository_analytics_items",
    column: "repository_id",
    target: "repositories",
    onDelete: "cascade",
    note: "derived analytics, recomputable"
  },
  repository_analytics_fetch_status_repository_id_fkey: {
    table: "repository_analytics_fetch_status",
    column: "repository_id",
    target: "repositories",
    onDelete: "cascade",
    note: "derived analytics, recomputable"
  },
  repository_analytics_repo_status_repository_id_fkey: {
    table: "repository_analytics_repo_status",
    column: "repository_id",
    target: "repositories",
    onDelete: "cascade",
    note: "derived analytics, recomputable"
  },
  github_deployments_repository_id_fkey: {
    table: "github_deployments",
    column: "repository_id",
    target: "repositories",
    onDelete: "set null",
    note: "deployment history outlives the repo row"
  },
  deadline_regrade_candidates_repository_id_fkey: {
    table: "deadline_regrade_candidates",
    column: "repository_id",
    target: "repositories",
    onDelete: "no action",
    note: "deleted by delete_repository_rows and delete_assignment_with_all_data"
  },
  repository_seed_jobs_source_repository_id_fkey: {
    table: "repository_seed_jobs",
    column: "source_repository_id",
    target: "repositories",
    onDelete: "no action",
    note: "delete_repository_rows refuses an active job and deletes the others"
  },
  repository_seed_jobs_target_repository_id_fkey: {
    table: "repository_seed_jobs",
    column: "target_repository_id",
    target: "repositories",
    onDelete: "no action",
    note: "delete_repository_rows refuses an active job and deletes the others"
  },
  repository_git_leases_repository_id_fkey: {
    table: "repository_git_leases",
    column: "repository_id",
    target: "repositories",
    onDelete: "no action",
    note: "delete_repository_rows refuses a live lease and deletes an expired one"
  },
  // ── into submissions ──
  grader_results_submission_id_fkey: {
    table: "grader_results",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "grades"
  },
  grader_results_rerun_for_submission_id_fkey: {
    table: "grader_results",
    column: "rerun_for_submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "grades"
  },
  grader_result_tests_submission_id_fkey: {
    table: "grader_result_tests",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "grades"
  },
  submission_files_submissions_id_fkey: {
    table: "submission_files",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "also has storage blobs, which the delete path removes first"
  },
  submission_comments_submissions_id_fkey: {
    table: "submission_comments",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "grading comments"
  },
  submission_file_lcomments_submissions_id_fkey: {
    table: "submission_file_comments",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "grading comments"
  },
  submission_artifact_comments_submission_id_fkey: {
    table: "submission_artifact_comments",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "grading comments"
  },
  submission_artifact_comments_submission_id_fkey1: {
    table: "submission_artifact_comments",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "duplicate of submission_artifact_comments_submission_id_fkey"
  },
  submission_artifacts_submission_id_fkey: {
    table: "submission_artifacts",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "autograder output"
  },
  submission_reviews_submission_id_fkey: {
    table: "submission_reviews",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "grading reviews; submissions.grading_review_id points back, so unlink it first"
  },
  submission_regrade_requests_submission_id_fkey: {
    table: "submission_regrade_requests",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "student regrade requests"
  },
  submission_regrade_request_comments_submission_id_fkey: {
    table: "submission_regrade_request_comments",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "student regrade requests"
  },
  repository_check_runs_target_submission_id_fkey: {
    table: "repository_check_runs",
    column: "target_submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "commit history"
  },
  review_assignments_submission_id_fkey: {
    table: "review_assignments",
    column: "submission_id",
    target: "submissions",
    onDelete: "cascade",
    note: "the delete paths also delete these explicitly"
  },
  workflow_run_error_submission_id_fkey: {
    table: "workflow_run_error",
    column: "submission_id",
    target: "submissions",
    onDelete: "cascade",
    note: "telemetry"
  },
  grader_result_tests_hint_feedback_submission_id_fkey: {
    table: "grader_result_tests_hint_feedback",
    column: "submission_id",
    target: "submissions",
    onDelete: "cascade",
    note: "student feedback on hints"
  },
  llm_inference_usage_submission_id_fkey: {
    table: "llm_inference_usage",
    column: "submission_id",
    target: "submissions",
    onDelete: "cascade",
    note: "usage telemetry"
  },
  error_pin_submission_matches_submission_id_fkey: {
    table: "error_pin_submission_matches",
    column: "submission_id",
    target: "submissions",
    onDelete: "cascade",
    note: "derived, recomputable"
  },
  submission_file_symbol_index_submission_fkey: {
    table: "submission_file_symbol_index",
    column: "submission_id",
    target: "submissions",
    onDelete: "cascade",
    note: "derived, recomputable"
  },
  help_requests_referenced_submission_id_fkey: {
    table: "help_requests",
    column: "referenced_submission_id",
    target: "submissions",
    onDelete: "set null",
    note: "office-hours history outlives the submission"
  },
  help_request_file_references_submission_id_fkey: {
    table: "help_request_file_references",
    column: "submission_id",
    target: "submissions",
    onDelete: "set null",
    note: "office-hours history outlives the submission"
  },
  assignment_leaderboard_submission_id_fkey: {
    table: "assignment_leaderboard",
    column: "submission_id",
    target: "submissions",
    onDelete: "set null",
    note: "leaderboard keeps the score"
  },
  exam_scanned_submissions_submission_id_fkey: {
    table: "exam_scanned_submissions",
    column: "submission_id",
    target: "submissions",
    onDelete: "set null",
    note: "the scanned exam outlives the submission and can be matched again; chosen deliberately, not inherited"
  },
  deadline_regrade_candidates_current_submission_id_fkey: {
    table: "deadline_regrade_candidates",
    column: "current_submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "cleared by cleanup_individual_repositories_for_assignment and deleted by delete_assignment_with_all_data"
  },
  deadline_regrade_candidates_staged_submission_id_fkey: {
    table: "deadline_regrade_candidates",
    column: "staged_submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "cleared by cleanup_individual_repositories_for_assignment and deleted by delete_assignment_with_all_data"
  },
  auto_assign_review_tombstones_submission_id_fkey: {
    table: "auto_assign_review_tombstones",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "deleted by cleanup_individual_repositories_for_assignment, delete_assignment_with_all_data, delete_rejected_submission_with_lease and the push-direct TS rollback after their review_assignments delete, which records the tombstones"
  },
  submission_ingestion_leases_submission_id_fkey: {
    table: "submission_ingestion_leases",
    column: "submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "short-lived file ingestion lease; deleted by cleanup_individual_repositories_for_assignment, delete_assignment_with_all_data and delete_rejected_submission_with_lease"
  },
  repository_seed_jobs_source_submission_id_fkey: {
    table: "repository_seed_jobs",
    column: "source_submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "cleared by cleanup_individual_repositories_for_assignment; delete_assignment_with_all_data deletes the job"
  },
  repository_seed_jobs_resulting_submission_id_fkey: {
    table: "repository_seed_jobs",
    column: "resulting_submission_id",
    target: "submissions",
    onDelete: "no action",
    note: "cleared by cleanup_individual_repositories_for_assignment and delete_rejected_submission_with_lease; delete_assignment_with_all_data deletes the job"
  },
  // ── into assignment_groups ──
  assignment_groups_members_assignment_group_id_fkey: {
    table: "assignment_groups_members",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "a group is dissolved only when it has no members"
  },
  assignment_group_invitation_assignment_group_id_fkey: {
    table: "assignment_group_invitations",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "deleted when the group is deleted or archived"
  },
  assignment_group_join_request_assignment_group_id_fkey: {
    table: "assignment_group_join_request",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "deleted with the group; archiving deletes the pending ones"
  },
  assignment_group_archive_snapshots_assignment_group_id_fkey: {
    table: "assignment_group_archive_snapshots",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "only archived groups have one, and only delete_assignment_with_all_data deletes those"
  },
  assignment_late_exception_assignment_group_id_fkey: {
    table: "assignment_due_date_exceptions",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "a group with one is archived, not deleted"
  },
  repositories_assignment_group_id_fkey: {
    table: "repositories",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "deleted through delete_repository_rows"
  },
  submissions_assignment_group_id_fkey: {
    table: "submissions",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "a group with one is archived, not deleted"
  },
  submission_files_assignment_group_id_fkey: {
    table: "submission_files",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "copied from the submission"
  },
  submission_artifacts_assignment_group_id_fkey: {
    table: "submission_artifacts",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "copied from the submission"
  },
  grader_results_assignment_group_id_fkey: {
    table: "grader_results",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "copied from the submission"
  },
  grader_result_tests_assignment_group_id_fkey: {
    table: "grader_result_tests",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "copied from the submission"
  },
  grader_result_output_assignment_group_id_fkey: {
    table: "grader_result_output",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "copied from the submission"
  },
  repository_check_runs_assignment_group_id_fkey: {
    table: "repository_check_runs",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "copied from the repository; deleted by delete_repository_rows"
  },
  deadline_regrade_candidates_assignment_group_id_fkey: {
    table: "deadline_regrade_candidates",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "copied from the repository; deleted by delete_repository_rows"
  },
  submission_pr_links_assignment_group_id_fkey: {
    table: "submission_pr_links",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "cascade",
    note: "the pull request a group submits from; predates this check"
  },
  submission_file_symbol_index_group_fkey: {
    table: "submission_file_symbol_index",
    column: "assignment_group_id",
    target: "assignment_groups",
    onDelete: "set null",
    note: "derived, recomputable"
  },
  repository_seed_jobs_target_group_id_fkey: {
    table: "repository_seed_jobs",
    column: "target_group_id",
    target: "assignment_groups",
    onDelete: "no action",
    note: "every job has a transition that names its group, and a group with a transition is archived, not deleted"
  },
  // ── into repository_seed_jobs ──
  submissions_seed_job_id_fkey: {
    table: "submissions",
    column: "seed_job_id",
    target: "repository_seed_jobs",
    onDelete: "no action",
    note: "cleared before the job is deleted; repository_seed_jobs.resulting_submission_id points back, so a path that deletes both clears both first"
  }
};

/**
 * Tables that hold ids of a target in an array column, so no foreign key exists to read from the catalog.
 * Every SQL path for the target must name them, or list them in `leaves`.
 */
const ARRAY_REFERENCES: Partial<Record<Target, string[]>> = {
  // source_group_ids and target_group_ids
  assignment_groups: ["assignment_group_transitions"]
};

/**
 * SQL functions allowed to delete from the target tables. Each must name every table
 * that references each of its `targets` with NO ACTION/RESTRICT, except the ones in `leaves` for that
 * target: tables it relies on to block the delete instead of clearing them. Callers that delegate
 * repository deletion to delete_repository_rows only list submissions here.
 */
const SQL_DELETE_PATHS: Record<string, { targets: Target[]; leaves?: Partial<Record<Target, string[]>> }> = {
  delete_repository_rows: {
    targets: ["repositories", "repository_seed_jobs"],
    leaves: { repositories: ["submissions"] }
  },
  cleanup_individual_repositories_for_assignment: { targets: ["submissions"] },
  delete_assignment_with_all_data: { targets: ["submissions", "assignment_groups", "repository_seed_jobs"] },
  // Deletes a group only when it has no members, submissions, due date exceptions or transitions, and archives it
  // otherwise. The first five tables in `leaves` are filled from a submission, so such a group has none.
  // delete_repository_rows clears the next two, and a seed job's transition names its group.
  dissolve_or_archive_empty_assignment_group: {
    targets: ["assignment_groups"],
    leaves: {
      assignment_groups: [
        "submission_files",
        "submission_artifacts",
        "grader_results",
        "grader_result_tests",
        "grader_result_output",
        "repository_check_runs",
        "deadline_regrade_candidates",
        "repository_seed_jobs"
      ]
    }
  },
  // Deletes one submission autograder-create-submission just rejected. It clears only what the
  // create path writes (the grading review, files and lease), its link from a seed job, and what grading automation may have
  // added meanwhile (review assignments and their tombstones); anything else blocks the delete.
  delete_rejected_submission_with_lease: {
    targets: ["submissions"],
    leaves: {
      submissions: [
        "grader_results",
        "grader_result_tests",
        "submission_comments",
        "submission_file_comments",
        "submission_artifact_comments",
        "submission_artifacts",
        "submission_regrade_requests",
        "submission_regrade_request_comments",
        "repository_check_runs",
        "deadline_regrade_candidates"
      ]
    }
  }
};

/**
 * TypeScript files allowed to delete from the target tables directly. Review them by hand when a new
 * child table appears. cleanupPushDirectSubmission removes one submission that the create-submission path
 * just made.
 */
const TS_DELETE_PATHS: Record<string, string> = {
  "supabase/functions/_shared/PushDirectSubmission.ts": "cleanupPushDirectSubmission"
};

const SOURCE_DIRS = ["app", "components", "hooks", "lib", "utils", "scripts", "supabase/functions"];
const TS_DELETE =
  /\.from\(\s*["'](repositories|submissions|assignment_groups|repository_seed_jobs)["']\s*\)\s*\.delete\(/g;
const SQL_DELETE =
  /\bdelete\s+from\s+(?:"?public"?\.)?"?(repositories|submissions|assignment_groups|repository_seed_jobs)"?(?![\w"])/gi;

const ON_DELETE: Record<string, OnDelete> = {
  a: "no action",
  r: "restrict",
  c: "cascade",
  n: "set null",
  d: "set default"
};

const FOREIGN_KEYS_SQL = `
select c.conname as name, c.conrelid::regclass::text as tbl, c.confrelid::regclass::text as target,
       c.confdeltype as deltype,
       (select string_agg(a.attname, ',' order by a.attnum) from pg_attribute a
         where a.attrelid = c.conrelid and a.attnum = any (c.conkey)) as col
from pg_constraint c
where c.contype = 'f' and c.confrelid in (${TARGETS.map((t) => `'public.${t}'::regclass`).join(", ")})
`;

// Every function in public, so unregistered delete sites are found as well as registered ones.
const FUNCTIONS_SQL = `
select p.proname as name, p.prosrc as src
from pg_proc p
where p.pronamespace = 'public'::regnamespace and p.prolang in (
  select oid from pg_language where lanname in ('plpgsql', 'sql'))
`;

function stripSqlComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function bareTable(regclass: string): string {
  return regclass.replace(/^public\./, "").replace(/"/g, "");
}

function sourceFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    if (name === "node_modules" || name.startsWith(".")) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name) ? [path] : [];
  });
}

const DELETE_INSTEAD: Record<Target, string> = {
  repositories: "Call public.delete_repository_rows instead",
  submissions: "Register it in scripts/CheckDeletePaths.ts, and make it fail on any delete error",
  assignment_groups: "Call public.dissolve_or_archive_empty_assignment_group instead",
  repository_seed_jobs: "Delete the repository through public.delete_repository_rows, which deletes its seed jobs"
};

const REVIEW_HINT =
  `review the delete paths: SQL ${Object.keys(SQL_DELETE_PATHS).join(", ")}; ` +
  `TypeScript ${Object.entries(TS_DELETE_PATHS)
    .map(([f, fn]) => `${fn} (${f})`)
    .join(", ")}`;

async function main() {
  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  const errors: string[] = [];
  try {
    // 1. Catalog vs FOREIGN_KEYS.
    const fks = (
      await client.query<{ name: string; tbl: string; target: string; deltype: string; col: string }>(FOREIGN_KEYS_SQL)
    ).rows;
    const seen = new Set<string>();
    for (const fk of fks) {
      seen.add(fk.name);
      const actual = ON_DELETE[fk.deltype] ?? fk.deltype;
      const expected = FOREIGN_KEYS[fk.name];
      const where = `${fk.tbl}.${fk.col} -> ${fk.target} (${fk.name}, ON DELETE ${actual})`;
      if (!expected) {
        errors.push(
          `New foreign key ${where}. ` +
            (actual === "cascade" ? "Make it NO ACTION, not CASCADE, and delete its rows explicitly. " : "") +
            `To decide how each delete path handles it, ${REVIEW_HINT}; then add it to FOREIGN_KEYS in scripts/CheckDeletePaths.ts`
        );
      } else if (expected.onDelete !== actual) {
        errors.push(
          `${where} was ON DELETE ${expected.onDelete}. To check each delete path, ${REVIEW_HINT}; then update FOREIGN_KEYS in scripts/CheckDeletePaths.ts`
        );
      }
    }
    for (const name of Object.keys(FOREIGN_KEYS)) {
      if (!seen.has(name)) errors.push(`FOREIGN_KEYS lists ${name}, which no longer exists; remove it`);
    }

    // 2. Registered SQL paths name every blocking child table; nothing else deletes directly.
    const blocking = new Map<Target, Set<string>>(TARGETS.map((t) => [t, new Set(ARRAY_REFERENCES[t] ?? [])]));
    for (const fk of fks) {
      if (fk.deltype === "a" || fk.deltype === "r") {
        blocking.get(bareTable(fk.target) as Target)?.add(bareTable(fk.tbl));
      }
    }
    const functions = (await client.query<{ name: string; src: string }>(FUNCTIONS_SQL)).rows;
    const bodies = new Map<string, string[]>();
    for (const f of functions) bodies.set(f.name, [...(bodies.get(f.name) ?? []), stripSqlComments(f.src)]);

    for (const [name, path] of Object.entries(SQL_DELETE_PATHS)) {
      const srcs = bodies.get(name);
      if (!srcs) {
        errors.push(`SQL_DELETE_PATHS lists public.${name}, which does not exist; remove it`);
        continue;
      }
      for (const target of path.targets) {
        for (const child of blocking.get(target)!) {
          if (path.leaves?.[target]?.includes(child)) continue;
          if (!srcs.some((src) => new RegExp(`\\b${child}\\b`, "i").test(src))) {
            errors.push(
              ARRAY_REFERENCES[target]?.includes(child)
                ? `public.${name} deletes ${target} but never names ${child}, which holds their ids in an array column. ` +
                    `Handle those rows, or list ${child} in its \`leaves\``
                : `public.${name} deletes ${target} but never touches ${child}, which references it with NO ACTION; ` +
                    `the delete will fail with 23503 once ${child} has a row. Delete those rows first, or list ${child} in its \`leaves\``
            );
          }
        }
      }
    }
    for (const [name, srcs] of bodies) {
      const directDeleteTarget = srcs
        .flatMap((src) => [...src.matchAll(SQL_DELETE)])
        .map((match) => match[1].toLowerCase() as Target)
        .find((target) => !SQL_DELETE_PATHS[name]?.targets.includes(target));
      if (directDeleteTarget) {
        errors.push(
          `public.${name} deletes from ${directDeleteTarget} directly. ${DELETE_INSTEAD[directDeleteTarget]}`
        );
      }
    }

    // 3. No unregistered TypeScript delete sites.
    const root = process.cwd();
    for (const file of SOURCE_DIRS.flatMap((d) => sourceFiles(join(root, d)))) {
      const rel = relative(root, file);
      if (TS_DELETE_PATHS[rel]) continue;
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(TS_DELETE)) {
        const line = text.slice(0, m.index).split("\n").length;
        console.log(`::error file=${rel},line=${line}::Direct delete from ${m[1]}. ${DELETE_INSTEAD[m[1] as Target]}`);
        errors.push(`${rel}:${line} deletes from ${m[1]} directly`);
      }
    }

    for (const e of errors) console.log(`::error::${e}`);
    console.log(
      `Delete paths: ${errors.length} error(s); checked ${fks.length} foreign keys, ` +
        `${Object.keys(SQL_DELETE_PATHS).length} SQL and ${Object.keys(TS_DELETE_PATHS).length} TypeScript delete paths.`
    );
    if (errors.length > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
