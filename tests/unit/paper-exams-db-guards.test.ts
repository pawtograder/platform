/**
 * @jest-environment node
 *
 * Static / contract tests for Paper Exams DB/RLS Guards (#1422, #1074, #1423):
 *   - Verifies migration 20261221010000_paper_exams_db_rls_guards.sql preserves all recent
 *     guards (20261216040000 review rejection, 20261207120000 template extraction checks) while
 *     enforcing the `exams` feature flag across all three enqueue RPCs (#1422).
 *   - Verifies ADR 0003 (C + B + F) grants, revokes, bounds CHECK, and trigger on
 *     public.exam_question_regions (#1074).
 *   - Verifies status_changed_at backfill, NOT NULL/DEFAULT, trigger, types parity, and
 *     updated operations playbook (#1423).
 */
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");
const MIGRATION = fs.readFileSync(
  path.join(ROOT, "supabase/migrations/20261221010000_paper_exams_db_rls_guards.sql"),
  "utf8"
);
const PLAYBOOK = fs.readFileSync(path.join(ROOT, "docs/operations/paper-exam-scanning.md"), "utf8");
const WEB_TYPES = fs.readFileSync(path.join(ROOT, "utils/supabase/SupabaseTypes.d.ts"), "utf8");
const FN_TYPES = fs.readFileSync(path.join(ROOT, "supabase/functions/_shared/SupabaseTypes.d.ts"), "utf8");

describe("Paper Exams DB/RLS Guards migration (#1422, #1074, #1423)", () => {
  test("#1422: enforces exams_feature_enabled in all three enqueue RPCs and preserves prior guards", () => {
    expect(MIGRATION).toMatch(/create or replace function public\.exams_feature_enabled\(p_class_id bigint\)/i);
    expect(MIGRATION).toMatch(/jsonb_typeof\(elem\.f -> 'enabled'\) = 'boolean'/i);
    expect(MIGRATION).toMatch(/with ordinality as elem\(f, ord\)/i);

    for (const fnName of ["enqueue_exam_process_batch", "enqueue_exam_finalize", "enqueue_exam_template_extraction"]) {
      const fnStart = MIGRATION.indexOf(`create or replace function public.${fnName}(`);
      expect(fnStart).toBeGreaterThan(-1);
      const fnEnd = MIGRATION.indexOf("$$;", fnStart);
      expect(fnEnd).toBeGreaterThan(fnStart);
      const body = MIGRATION.slice(fnStart, fnEnd);

      const staffIdx = body.indexOf("Access denied: staff only");
      const lockIdx = body.indexOf("from public.classes where id = v_class_id for share");
      const flagIdx = body.indexOf("public.exams_feature_enabled(v_class_id)");
      const sendIdx = body.indexOf("pgmq_public.send(");
      expect(staffIdx).toBeGreaterThan(-1);
      expect(lockIdx).toBeGreaterThan(staffIdx);
      expect(flagIdx).toBeGreaterThan(lockIdx);
      expect(sendIdx).toBeGreaterThan(flagIdx);
      expect(body).toContain("Paper exams are not enabled for this course");
    }

    // Preserves F-2 review rejection from 20261216040000_exam_process_batch_reject_review.sql
    expect(MIGRATION).toContain("if v_status = 'review' then");
    expect(MIGRATION).toContain("if v_status not in ('uploaded', 'error') then");

    // Preserves template extraction stale reclaim and one-live-job check AFTER feature gate
    const extStart = MIGRATION.indexOf("create or replace function public.enqueue_exam_template_extraction(");
    const extEnd = MIGRATION.indexOf("$$;", extStart);
    const extBody = MIGRATION.slice(extStart, extEnd);
    expect(extBody.indexOf("public.exams_feature_enabled(v_class_id)")).toBeLessThan(
      extBody.indexOf("public.exam_reclaim_stale_extraction_jobs(p_exam_id)")
    );
  });

  test("#1074: locks down exam_question_regions (ADR 0003 C + B + F)", () => {
    expect(MIGRATION).toMatch(
      /drop policy if exists exam_question_regions_instructor_write on public\.exam_question_regions/i
    );
    expect(MIGRATION).toMatch(
      /revoke all on table public\.exam_question_regions from public, anon, authenticated, service_role/i
    );
    expect(MIGRATION).toMatch(/grant select on table public\.exam_question_regions to authenticated, service_role/i);
    expect(MIGRATION).toMatch(/add constraint exam_question_regions_bounds_check/i);
    expect(MIGRATION).toMatch(/page_number >= 1/);
    expect(MIGRATION).toMatch(/x >= 0 and y >= 0/);
    expect(MIGRATION).toMatch(/width > 0 and height > 0/);
    expect(MIGRATION).toMatch(/x \+ width <= 1/);
    expect(MIGRATION).toMatch(/y \+ height <= 1/);
    expect(MIGRATION).toMatch(/create trigger trg_exam_question_regions_guard/i);
    expect(MIGRATION).toMatch(/before insert or update or delete on public\.exam_question_regions/i);
    expect(MIGRATION).toMatch(/create trigger trg_exams_guard_regions/i);
    expect(MIGRATION).toMatch(/before update of assignment_id, num_pages or delete on public\.exams/i);
    expect(MIGRATION).toMatch(/new\.width := 1 - new\.x/);
    expect(MIGRATION).toMatch(/\) not valid;/i);
  });

  test("#1423: adds status_changed_at with backfill, trigger, and partial index", () => {
    expect(MIGRATION).toMatch(/add column if not exists status_changed_at timestamptz/i);
    expect(MIGRATION).toMatch(/set status_changed_at = created_at/i);
    expect(MIGRATION).toMatch(/alter column status_changed_at set default now\(\)/i);
    expect(MIGRATION).toMatch(/alter column status_changed_at set not null/i);
    expect(MIGRATION).toMatch(/create trigger trg_exam_scan_batch_status_changed_at/i);
    expect(MIGRATION).toMatch(/before insert or update on public\.exam_scan_batches/i);
    expect(MIGRATION).toMatch(/new\.status is distinct from old\.status/i);
  });

  test("SupabaseTypes.d.ts copies are byte-identical and include new column and helper", () => {
    expect(WEB_TYPES).toBe(FN_TYPES);
    expect(WEB_TYPES).toContain("status_changed_at: string;");
    expect(WEB_TYPES).toContain("exams_feature_enabled:");
  });

  test("operations playbook reflects #1422 RPC enforcement and #1423 status_changed_at query", () => {
    expect(PLAYBOOK).toContain("and status_changed_at < now() - interval '2 hours';");
    expect(PLAYBOOK).not.toContain("and created_at < now() - interval '2 hours';");
    expect(PLAYBOOK).not.toContain("This query is wrong as written");
    expect(PLAYBOOK).toContain("enqueue_exam_template_extraction");
  });
});
