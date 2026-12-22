/**
 * @jest-environment node
 *
 * Static drift guards for GH #1460 (fixed in
 * 20261216010000_fix_release_instructor_only_leak.sql).
 *
 * Releasing a staff-only (instructor_only) calculated column used to copy the
 * staff-side computed score onto student rows (is_private = false) while
 * instructor_only was still true, leaking values computed from unreleased
 * dependencies to students until background recalculation overwrote them.
 *
 * Behavioral coverage against live Postgres lives in
 * tests/e2e/gradebook-release-instructor-only-db.spec.ts. These static guards
 * inspect the NEWEST migration defining each function so a later migration
 * cannot silently reintroduce the leak or drop function grants.
 */
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

const MIGRATIONS_DIR = join(process.cwd(), "supabase/migrations");

function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

function latestMigrationContaining(pattern: RegExp): { file: string; sql: string } {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const match = files.filter((f) => pattern.test(readFileSync(join(MIGRATIONS_DIR, f), "utf8"))).pop();
  if (!match) {
    throw new Error(`No migration matches ${pattern}`);
  }
  return { file: match, sql: readFileSync(join(MIGRATIONS_DIR, match), "utf8") };
}

function latestDefinitionOf(functionName: string): { file: string; body: string; fullFileSql: string } {
  const needle = new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?${functionName}\\s*\\(`, "i");
  const { file, sql } = latestMigrationContaining(needle);
  const start = [...sql.matchAll(new RegExp(needle, "gi"))].pop()!.index;
  const tail = sql.slice(start);
  const endMatch = tail.match(/\$[a-z_]*\$;/i);
  const end = endMatch ? endMatch.index! + endMatch[0].length : tail.length;
  return {
    file,
    body: stripSqlComments(tail.slice(0, end)),
    fullFileSql: stripSqlComments(sql)
  };
}

describe("sync_private_gradebook_column_student — never copies calculated instructor_only scores", () => {
  test("gates every private->public mirror on gc.score_expression IS NULL", () => {
    const { body } = latestDefinitionOf("sync_private_gradebook_column_student");

    // Must not bypass score_expression IS NULL when instructor_only is true.
    expect(body).not.toMatch(/OR\s+COALESCE\s*\(\s*gc\.instructor_only\s*,\s*false\s*\)\s*=\s*true/i);
    expect(body).not.toMatch(/OR\s+gc\.instructor_only\s*=\s*true/i);

    // Every query in the function (guard, release update, unrelease update) must filter to manual columns.
    const manualFilters = body.match(/gc\.score_expression\s+IS\s+NULL/gi) ?? [];
    expect(manualFilters.length).toBeGreaterThanOrEqual(3);
  });

  test("preserves SECURITY DEFINER, pinned search_path, and locked-down trigger grants", () => {
    const { body, fullFileSql } = latestDefinitionOf("sync_private_gradebook_column_student");
    expect(body).toMatch(/SECURITY\s+DEFINER/i);
    expect(body).toMatch(/SET\s+search_path/i);
    expect(fullFileSql).toMatch(
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.sync_private_gradebook_column_student\(\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i
    );
    expect(fullFileSql).toMatch(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.sync_private_gradebook_column_student\(\)\s+TO\s+service_role/i
    );
  });
});

describe("release_instructor_only_gradebook_column — leak-free calculated release", () => {
  test("preserves capability guard, SECURITY DEFINER, pinned search_path, and authenticated grant", () => {
    const { body, fullFileSql } = latestDefinitionOf("release_instructor_only_gradebook_column");
    expect(body).toMatch(/SECURITY\s+DEFINER/i);
    expect(body).toMatch(/SET\s+search_path/i);
    expect(body).toMatch(/user_class_ids_with_capability\(\s*'manage_gradebook'\s*\)/i);
    expect(body).toMatch(/insufficient_privilege/i);
    expect(fullFileSql).toMatch(
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.release_instructor_only_gradebook_column\(\s*p_column_id\s+bigint\s*\)\s+FROM\s+PUBLIC,\s*anon/i
    );
    expect(fullFileSql).toMatch(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.release_instructor_only_gradebook_column\(\s*p_column_id\s+bigint\s*\)\s+TO\s+authenticated,\s*service_role/i
    );
  });

  test("locks the column row, scrubs calculated student rows, carries over explicit overrides, and atomically flips flags", () => {
    const { body } = latestDefinitionOf("release_instructor_only_gradebook_column");

    // Serializes concurrent releases / edits on the column row and its private cells.
    expect(body).toMatch(
      /FROM\s+public\.gradebook_columns[\s\S]*?WHERE\s+id\s*=\s*p_column_id\s+AND\s+instructor_only\s*=\s*true[\s\S]*?FOR\s+UPDATE/i
    );
    expect(body).toMatch(
      /FROM\s+public\.gradebook_column_students[\s\S]*?WHERE\s+gradebook_column_id\s*=\s*p_column_id[\s\S]*?AND\s+is_private\s*=\s*true[\s\S]*?ORDER\s+BY\s+id[\s\S]*?FOR\s+UPDATE/i
    );

    // Calculated branch scrubs staff-derived values on is_private = false rows before release.
    expect(body).toMatch(/IF\s+v_score_expression\s+IS\s+NOT\s+NULL\s+THEN/i);
    expect(body).toMatch(
      /UPDATE\s+public\.gradebook_column_students\s+AS\s+pub[\s\S]*?score\s*=\s*NULL[\s\S]*?incomplete_values\s*=\s*NULL[\s\S]*?is_missing\s*=\s*false[\s\S]*?released\s*=\s*false[\s\S]*?score_override\s*=\s*priv\.score_override/i
    );
    expect(body).not.toMatch(/score\s*=\s*priv\.score/i);

    // Atomically sets released = true and instructor_only = false for calculated columns.
    expect(body).toMatch(
      /UPDATE\s+public\.gradebook_columns\s+SET\s+released\s*=\s*true,\s*instructor_only\s*=\s*false/i
    );
  });
});
