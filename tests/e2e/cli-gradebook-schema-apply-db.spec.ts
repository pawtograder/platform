import { expect, test } from "@playwright/test";
import { createClass, supabase } from "@/tests/e2e/TestingUtils";
import type { Json } from "@/utils/supabase/SupabaseTypes";

test.describe("cli_gradebook_schema_apply visibility invariants", () => {
  let classId: number;
  let gradebookId: number;
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  test.beforeAll(async () => {
    classId = (await createClass({ name: `E2E CLI Schema Visibility ${suffix}` })).id;
    const { data: gb, error } = await supabase.from("gradebooks").select("id").eq("class_id", classId).single();
    if (error || !gb) throw new Error(`Failed to load gradebook for class ${classId}: ${error?.message}`);
    gradebookId = gb.id;
  });

  async function fingerprint(): Promise<string> {
    const { data, error } = await supabase.rpc("cli_gradebook_schema_fingerprint", {
      p_class_id: classId,
      p_gradebook_id: gradebookId
    });
    if (error || typeof data !== "string") {
      throw new Error(`Failed to fetch fingerprint: ${error?.message}`);
    }
    return data;
  }

  async function applyPlan(plan: Record<string, unknown>) {
    const fp = await fingerprint();
    return supabase.rpc("cli_gradebook_schema_apply", {
      p_class_id: classId,
      p_plan: { gradebook_id: gradebookId, ...plan } as Json,
      p_expected_fingerprint: fp,
      p_dry_run: false
    });
  }

  test("refuses any create or update that would leave released=true AND instructor_only=true", async () => {
    // 1. columns_create with both released=true and instructor_only=true is refused.
    const createBoth = await applyPlan({
      columns_create: [
        {
          slug: `both-${suffix}`,
          name: "Both Flags",
          max_score: 10,
          released: true,
          instructor_only: true
        }
      ]
    });
    expect(createBoth.error?.code).toBe("22023");
    expect(createBoth.error?.message).toMatch(/cannot be both released and instructor_only/i);

    const { data: shouldNotExist } = await supabase
      .from("gradebook_columns")
      .select("id")
      .eq("gradebook_id", gradebookId)
      .eq("slug", `both-${suffix}`)
      .maybeSingle();
    expect(shouldNotExist).toBeNull();

    // Seed one instructor-only column and one released column.
    const ioSlug = `io-${suffix}`;
    const relSlug = `rel-${suffix}`;
    const seedRes = await applyPlan({
      columns_create: [
        { slug: ioSlug, name: "IO Col", max_score: 10, released: false, instructor_only: true },
        { slug: relSlug, name: "Rel Col", max_score: 10, released: true, instructor_only: false }
      ]
    });
    expect(seedRes.error).toBeNull();

    const { data: cols, error: colsErr } = await supabase
      .from("gradebook_columns")
      .select("id, slug, released, instructor_only")
      .eq("gradebook_id", gradebookId)
      .in("slug", [ioSlug, relSlug]);
    expect(colsErr).toBeNull();
    const ioCol = cols!.find((c) => c.slug === ioSlug)!;
    const relCol = cols!.find((c) => c.slug === relSlug)!;

    // 2. Setting released=true on an instructor_only column without clearing instructor_only is refused.
    const releaseIoWithoutClearing = await applyPlan({
      columns_update: [{ id: ioCol.id, slug: ioSlug, set: {}, visibility: { released: true } }]
    });
    expect(releaseIoWithoutClearing.error?.code).toBe("22023");
    expect(releaseIoWithoutClearing.error?.message).toMatch(/cannot be both released and instructor_only/i);

    const { data: ioAfter } = await supabase
      .from("gradebook_columns")
      .select("released, instructor_only")
      .eq("id", ioCol.id)
      .single();
    expect(ioAfter).toEqual({ released: false, instructor_only: true });

    // 3. Setting instructor_only=true on an already-released column without clearing released is refused.
    const markRelIo = await applyPlan({
      columns_update: [{ id: relCol.id, slug: relSlug, set: {}, visibility: { instructor_only: true } }]
    });
    expect(markRelIo.error?.code).toBe("22023");
    expect(markRelIo.error?.message).toMatch(/cannot be both released and instructor_only/i);

    const { data: relAfter } = await supabase
      .from("gradebook_columns")
      .select("released, instructor_only")
      .eq("id", relCol.id)
      .single();
    expect(relAfter).toEqual({ released: true, instructor_only: false });

    // 4. Explicitly unreleasing while marking instructor_only=true succeeds.
    const unreleaseAndMarkIo = await applyPlan({
      columns_update: [
        { id: relCol.id, slug: relSlug, set: {}, visibility: { released: false, instructor_only: true } }
      ]
    });
    expect(unreleaseAndMarkIo.error).toBeNull();

    const { data: relFinal } = await supabase
      .from("gradebook_columns")
      .select("released, instructor_only")
      .eq("id", relCol.id)
      .single();
    expect(relFinal).toEqual({ released: false, instructor_only: true });
  });
});
