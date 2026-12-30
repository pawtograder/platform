/**
 * @jest-environment node
 *
 * The preview drift reset in the chart migration runner (charts/.../migrate.sh)
 * drops schema public and replays every migration. It must first restore the
 * default privileges a new cluster starts with. Migration 20261015120000 revoked
 * the global EXECUTE default, and DROP SCHEMA does not undo that. Without the
 * restore, `authenticated` cannot run the functions RLS policies call, and the
 * preview refuses signed-in users while its deploy reports success.
 */
import { readFileSync } from "fs";
import { join } from "path";

const script = readFileSync(join(process.cwd(), "charts/pawtograder/images/migrations/migrate.sh"), "utf8");

describe("migrate.sh drift reset restores default privileges", () => {
  const start = script.indexOf("DROP SCHEMA IF EXISTS public CASCADE;");
  const end = script.indexOf("TRUNCATE supabase_migrations.schema_migrations;", start);
  const reset = script.slice(start, end).replace(/\s+/g, " ");

  test("finds the reset block, which recreates schema public", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(reset).toContain("CREATE SCHEMA public;");
  });

  test("restores the global EXECUTE default that DROP SCHEMA leaves revoked", () => {
    expect(reset).toContain("ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;");
  });

  test.each(["FUNCTIONS", "TABLES", "SEQUENCES"])(
    "restores the API-role defaults on %s, after CREATE SCHEMA",
    (kind) => {
      const grant = `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON ${kind} TO postgres, anon, authenticated, service_role;`;
      expect(reset.indexOf(grant)).toBeGreaterThan(reset.indexOf("CREATE SCHEMA public;"));
    }
  );
});
