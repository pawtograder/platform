/**
 * Static checks on supabase/migrations/20261229120200_rubric_round_uniqueness_and_comment_points_source.sql
 * (#1402, #1403). Jest has no database here, so the behaviour itself is proved by the SQL harness
 * tests/manual/rubric_db_integrity/run.sh (99 cases on PostgreSQL 16; --baseline and RUBRIC_MIGRATION=
 * run them against earlier function bodies as controls). These checks keep the properties that
 * harness relies on from being lost when the function is next copied forward into a new migration.
 */
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

const MIGRATIONS_DIR = join(process.cwd(), "supabase/migrations");
const MIGRATION = "20261229120200_rubric_round_uniqueness_and_comment_points_source.sql";
const sql = readFileSync(join(MIGRATIONS_DIR, MIGRATION), "utf8");

function functionBody(source: string, name: string): string {
  const start = source.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("$function$;", start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

const rpc = functionBody(sql, "update_rubric_full_with_report");
const phase0 = rpc.indexOf("-- Phase 0: deletes");
const resolveBlock = rpc.slice(0, phase0);
const afterResolve = rpc.slice(phase0);

describe("#1402 update_rubric_full_with_report resolves payload ids once", () => {
  test("this migration holds the newest definition of the function", () => {
    const definers = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .filter((f) =>
        readFileSync(join(MIGRATIONS_DIR, f), "utf8").includes(
          "CREATE OR REPLACE FUNCTION public.update_rubric_full_with_report("
        )
      );
    expect(definers[definers.length - 1]).toBe(MIGRATION);
  });

  test("ids are looked up in the tables only in the resolution pass, before Phase 0", () => {
    expect(phase0).toBeGreaterThan(0);
    for (const table of ["rubric_parts", "rubric_criteria", "rubric_checks"]) {
      expect(resolveBlock).toMatch(
        new RegExp(`FROM public\\.${table}\\s+WHERE id = v_input_\\w+_id AND rubric_id = v_rubric_id`)
      );
    }
    // After resolution no phase reads an input id again; they read v_*_target / v_*_id_map.
    expect(afterResolve).not.toMatch(/v_input_(part|criteria|check)_id/);
  });

  test("every phase keys items by position, not by the input id", () => {
    expect(rpc).not.toContain("'new_part_");
    expect(rpc).not.toContain("'new_crit_");
    expect(rpc).not.toContain("'new_check_");
    expect(afterResolve).toContain("v_part_target->>v_part_map_key");
    expect(afterResolve).toContain("v_criteria_target->>v_criteria_map_key");
    expect(afterResolve).toContain("v_check_target->>v_check_map_key");
  });

  test("an id claims its row once, so a repeated id becomes a new item", () => {
    for (const level of ["part", "criteria", "check"]) {
      expect(resolveBlock).toContain(`IF NOT v_input_${level}_id = ANY(v_kept_${level}_ids)`);
    }
  });

  test("Phase 0 keeps exactly the rows an item resolved to", () => {
    expect(afterResolve).toContain("AND id <> ALL (v_kept_check_ids)");
    expect(afterResolve).toContain("AND id <> ALL (v_kept_criteria_ids)");
    expect(afterResolve).toContain("AND id <> ALL (v_kept_part_ids)");
    expect(afterResolve).not.toContain("input_check_ids");
  });
});

describe("#1402 one rubric per (assignment, review round)", () => {
  test("a create is refused for any round that already has a rubric, linked or not", () => {
    expect(rpc).toMatch(
      /IF v_review_round IS NOT NULL AND EXISTS \(\s*SELECT 1 FROM public\.rubrics r\s*WHERE r\.assignment_id = v_assignment_id AND r\.review_round = v_review_round/
    );
  });

  test("a create that loses the race at the unique index is reported with the round-conflict hint", () => {
    expect(rpc).toContain("EXCEPTION WHEN unique_violation THEN");
    expect(rpc).toContain("IF v_constraint_name = 'rubrics_assignment_id_review_round_key' THEN");
    expect(rpc.match(/HINT = 'rubric_round_conflict'/g)?.length).toBeGreaterThanOrEqual(3);
  });

  test("the unique index is created whether or not legacy duplicates exist, after locking rubrics inside the DO block", () => {
    const doBlockStart = sql.indexOf("DO $$\nDECLARE\n  v_legacy_ids bigint[];");
    const doBlockEnd = sql.indexOf("END;\n$$;", doBlockStart);
    expect(doBlockStart).toBeGreaterThan(0);
    expect(doBlockEnd).toBeGreaterThan(doBlockStart);
    const doBlock = sql.slice(doBlockStart, doBlockEnd);
    const timeout = doBlock.indexOf("SET LOCAL lock_timeout = '5s';");
    const lock = doBlock.indexOf("LOCK TABLE public.rubrics IN SHARE ROW EXCLUSIVE MODE;");
    const create = doBlock.indexOf("CREATE UNIQUE INDEX rubrics_assignment_id_review_round_key");
    expect(timeout).toBeGreaterThan(0);
    expect(lock).toBeGreaterThan(timeout);
    expect(create).toBeGreaterThan(lock);
    // No bare top-level LOCK TABLE outside DO $$ (fails under supabase start autocommit with SQLSTATE 25P01).
    expect(sql.match(/LOCK TABLE public\.rubrics/g)).toHaveLength(1);
    expect(sql).toContain(
      "'CREATE UNIQUE INDEX rubrics_assignment_id_review_round_key ON public.rubrics (assignment_id, review_round) WHERE id <> ALL (%L::bigint[])'"
    );
    // The migration never deletes rubrics to make room for the index.
    expect(sql).not.toMatch(/DELETE FROM public\.rubrics\b/);
  });

  test("a trigger restricts legacy duplicate exclusions to their original groups and sorts after rubrics_keep_place", () => {
    const fn = functionBody(sql, "enforce_rubric_round_uniqueness");
    expect(fn).toContain("SECURITY DEFINER");
    expect(fn).toContain("SET search_path = ''");
    expect(fn).toContain("pg_catalog.pg_advisory_xact_lock(");
    expect(fn).toContain("CONSTRAINT = 'rubrics_assignment_id_review_round_key'");
    const triggerMatch = sql.match(
      /CREATE TRIGGER (\w+)\n {2}BEFORE INSERT OR UPDATE OF assignment_id, review_round ON public\.rubrics\n {2}FOR EACH ROW EXECUTE FUNCTION public\.enforce_rubric_round_uniqueness\(\);/
    );
    expect(triggerMatch).not.toBeNull();
    const triggerName = triggerMatch![1];
    // PostgreSQL runs BEFORE triggers in alphabetical order; must sort strictly after rubrics_keep_place
    // so rubrics_keep_place continues to raise SQLSTATE 23514 for disallowed moves.
    expect(triggerName > "rubrics_keep_place").toBe(true);
  });
});

describe("#1403 points_source and the fallback cascade", () => {
  const TABLES = ["submission_comments", "submission_file_comments", "submission_artifact_comments"];

  test("each comment table gets the column and the trigger", () => {
    for (const table of TABLES) {
      expect(sql).toContain(
        `ALTER TABLE public.${table}\n  ADD COLUMN points_source public.rubric_comment_points_source;`
      );
      expect(sql).toContain(
        `BEFORE INSERT OR UPDATE OF points, rubric_check_id, points_source ON public.${table}\n  FOR EACH ROW EXECUTE FUNCTION public.set_rubric_comment_points_source();`
      );
    }
  });

  test("the cascade moves only scored comments whose points came from the fallback", () => {
    const cascades = afterResolve.split("SET points = rc.points").slice(1);
    expect(cascades).toHaveLength(3);
    for (const statement of cascades) {
      const upToSemicolon = statement.slice(0, statement.indexOf(";"));
      expect(upToSemicolon).toMatch(/points_source = 'check'\s+AND \w+\.points IS NOT NULL$/);
    }
  });

  test("legacy scored comments are classified before the check's points change, skipping NULL points", () => {
    const classify = afterResolve.indexOf("UPDATE public.submission_comments SET points_source = NULL");
    const checkUpdate = afterResolve.indexOf("UPDATE public.rubric_checks");
    expect(classify).toBeGreaterThan(0);
    expect(checkUpdate).toBeGreaterThan(classify);
    for (const table of TABLES) {
      expect(afterResolve).toContain(
        `UPDATE public.${table} SET points_source = NULL\n            WHERE rubric_check_id = v_check_id AND points_source IS NULL AND points IS NOT NULL;`
      );
    }
  });

  test("legacy comments are classified when the options change, not only the fallback", () => {
    expect(afterResolve).toContain("SELECT points, data->'options', rubric_criteria_id");
    const condition =
      "IF v_old_points IS DISTINCT FROM COALESCE((v_check->>'points')::numeric, 0)\n" +
      "             OR v_old_options IS DISTINCT FROM (v_check->'data'->'options') THEN\n" +
      "            UPDATE public.submission_comments SET points_source = NULL";
    expect(afterResolve).toContain(condition);
  });

  test("moving a comment to another check does not discard the source it was sent with", () => {
    const trigger = functionBody(sql, "set_rubric_comment_points_source");
    // The old body cleared points_source on a move whenever NEW matched OLD, which also cleared a
    // source the writer restated.
    expect(trigger).not.toMatch(
      /rubric_check_id IS DISTINCT FROM OLD\.rubric_check_id[\s\S]*?NEW\.points_source := NULL/
    );
  });

  test("the trigger preserves NULL for unscored comments and keeps a stated source only while it holds", () => {
    const trigger = functionBody(sql, "set_rubric_comment_points_source");
    expect(trigger).toContain("SECURITY DEFINER");
    expect(trigger).toContain("SET search_path = ''");
    expect(trigger).toContain("IF NEW.rubric_check_id IS NULL OR NEW.points IS NULL THEN");
    expect(trigger).toContain("NEW.points_source = 'custom'");
    expect(trigger).toContain("(NEW.points_source = 'check' AND NEW.points = v_check_points)");
    expect(trigger).toContain("(NEW.points_source = 'option' AND v_matches_option)");
  });

  test("the trigger recognizes existing adjudicated regrades as custom during inference", () => {
    const trigger = functionBody(sql, "set_rubric_comment_points_source");
    expect(trigger).toContain("FROM public.submission_regrade_requests srr");
    expect(trigger).toContain("srr.status IN ('resolved', 'escalated', 'closed')");
    expect(trigger).toContain("(srr.resolved_points IS NOT NULL OR srr.closed_points IS NOT NULL)");
    expect(trigger).toContain("COALESCE(srr.resolution_reason, '') <> 'comment_deleted'");
    // Adjudicated regrade check runs before inferring 'check' from NEW.points = v_check_points.
    expect(trigger.indexOf("FROM public.submission_regrade_requests srr")).toBeLessThan(
      trigger.indexOf("IF NEW.points = v_check_points THEN")
    );
  });

  test("a points-only change outside the cascade is a person's score, not the fallback", () => {
    const trigger = functionBody(sql, "set_rubric_comment_points_source");
    const rule = trigger.slice(trigger.indexOf("IF TG_OP = 'UPDATE'\n     AND NEW.points IS DISTINCT FROM OLD.points"));
    expect(rule).toMatch(
      /^IF TG_OP = 'UPDATE'\n {5}AND NEW\.points IS DISTINCT FROM OLD\.points\n {5}AND NEW\.rubric_check_id IS NOT DISTINCT FROM OLD\.rubric_check_id\n {5}AND NEW\.points_source IS NOT DISTINCT FROM OLD\.points_source\n {5}AND COALESCE\(pg_catalog\.current_setting\('pawtograder\.rubric_cascade', true\), ''\) <> 'on' THEN/
    );
    expect(rule.slice(0, rule.indexOf("END IF;"))).toContain("ELSE 'custom'");
    // The rule runs before a carried-over source is checked against the new points.
    expect(trigger.indexOf("IF TG_OP = 'UPDATE'\n     AND NEW.points IS DISTINCT FROM OLD.points")).toBeLessThan(
      trigger.indexOf("IF NEW.points_source = 'custom'")
    );
  });

  test("the cascade marks itself while it moves 'check' comments, and clears the mark", () => {
    const on = afterResolve.indexOf("set_config('pawtograder.rubric_cascade', 'on', true)");
    const off = afterResolve.indexOf("set_config('pawtograder.rubric_cascade', 'off', true)");
    const first = afterResolve.indexOf("SET points = rc.points");
    const last = afterResolve.lastIndexOf("SET points = rc.points");
    expect(on).toBeGreaterThan(0);
    expect(first).toBeGreaterThan(on);
    expect(off).toBeGreaterThan(last);
  });

  test("an option label counts only when it is the whole first line", () => {
    const trigger = functionBody(sql, "set_rubric_comment_points_source");
    expect(trigger).not.toContain("starts_with(COALESCE(NEW.comment, ''), o->>'label')");
    expect(trigger).toContain("pg_catalog.btrim(COALESCE(NEW.comment, '')) = o->>'label'");
    expect(trigger).toContain("pg_catalog.starts_with(COALESCE(NEW.comment, ''), (o->>'label') || E'\\n')");
    expect(trigger).toContain("pg_catalog.starts_with(COALESCE(NEW.comment, ''), (o->>'label') || E'\\r\\n')");
    // Legacy option comment whose points were edited to the fallback (another option's label) -> custom.
    expect(trigger).toContain("NEW.points_source := 'custom';\n    ELSE\n      NEW.points_source := 'check';");
  });

  test("a comment materialized by a regrade states custom", () => {
    const definers = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .filter((f) =>
        readFileSync(join(MIGRATIONS_DIR, f), "utf8").includes(
          "CREATE OR REPLACE FUNCTION public._materialize_bare_check_regrade_comment("
        )
      );
    expect(definers[definers.length - 1]).toBe(MIGRATION);
    const materialize = functionBody(sql, "_materialize_bare_check_regrade_comment");
    for (const table of TABLES) {
      const insert = materialize.slice(materialize.indexOf(`insert into public.${table} (`));
      const statement = insert.slice(0, insert.indexOf(";"));
      expect(statement).toMatch(/target_student_profile_id,\n\s+points_source\n\s+\) values \(/);
      expect(statement).toMatch(/v_target_student_profile_id,\n\s+'custom'\n\s+\) returning/);
    }
  });

  test("update_regrade_request_status and update_regrade_request_points are newest and state custom", () => {
    for (const fnName of ["update_regrade_request_status", "update_regrade_request_points"]) {
      const definers = readdirSync(MIGRATIONS_DIR)
        .filter((f) => f.endsWith(".sql"))
        .sort()
        .filter((f) =>
          readFileSync(join(MIGRATIONS_DIR, f), "utf8").includes(`CREATE OR REPLACE FUNCTION public.${fnName}(`)
        );
      expect(definers[definers.length - 1]).toBe(MIGRATION);
      const body = functionBody(sql, fnName);
      for (const table of TABLES) {
        const matches = body.match(
          new RegExp(
            `update public\\.${table}\\s+set points = param_(resolved|closed)_points,\\s+points_source = 'custom'`,
            "g"
          )
        );
        expect(matches).toHaveLength(2);
      }
    }
  });

  test("submissionreviewrecompute is newest and skips points_source-only comment updates (ignoring updated_at)", () => {
    const definers = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .filter((f) =>
        readFileSync(join(MIGRATIONS_DIR, f), "utf8").includes(
          "CREATE OR REPLACE FUNCTION public.submissionreviewrecompute("
        )
      );
    expect(definers[definers.length - 1]).toBe(MIGRATION);
    const body = functionBody(sql, "submissionreviewrecompute");
    expect(body).toContain(
      "IF (to_jsonb(NEW) - 'points_source' - 'updated_at') = (to_jsonb(OLD) - 'points_source' - 'updated_at') THEN"
    );
  });
});

describe("generated types and privacy registry carry points_source", () => {
  const typesPath = join(process.cwd(), "utils/supabase/SupabaseTypes.d.ts");
  const types = readFileSync(typesPath, "utf8");

  test("both SupabaseTypes.d.ts copies are identical", () => {
    expect(readFileSync(join(process.cwd(), "supabase/functions/_shared/SupabaseTypes.d.ts"), "utf8")).toBe(types);
  });

  test("the enum and the column on all three comment tables", () => {
    expect(types).toContain('rubric_comment_points_source: "check" | "option" | "custom";');
    expect(types).toContain('rubric_comment_points_source: ["check", "option", "custom"],');
    const row = 'points_source: Database["public"]["Enums"]["rubric_comment_points_source"] | null;';
    const optional = 'points_source?: Database["public"]["Enums"]["rubric_comment_points_source"] | null;';
    expect(types.split(row).length - 1).toBe(3);
    expect(types.split(optional).length - 1).toBe(6);
  });

  test("privacy.ts classifies the new columns", () => {
    const privacy = readFileSync(join(process.cwd(), "lib/bugReport/privacy.ts"), "utf8");
    for (const table of ["submission_comments", "submission_file_comments", "submission_artifact_comments"]) {
      expect(privacy).toContain(`"${table}.points_source": "none",`);
    }
  });
});
