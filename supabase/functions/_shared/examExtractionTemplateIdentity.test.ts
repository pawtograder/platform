/**
 * Worker-side template identity checks (#1474).
 *
 * `extractTemplate` verifies that `exam_template_pages` still matches the job's
 * `template_page_ids` before downloading pages, after downloading (before paying for Gemini),
 * and after Gemini returns (before marking the job 'succeeded').
 *
 * Run from supabase/functions:  deno test _shared/examExtractionTemplateIdentity.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import {
  currentTemplateMatchesJob,
  LEGACY_UNPINNED_JOB_ERROR,
  sameTemplatePageIds,
  TEMPLATE_REPLACED_ERROR,
  templateMismatchError
} from "../exam-async-worker/extractionJobFailure.ts";

function fakeAdmin(rows: Array<{ id: number }> | null, error: { message: string } | null = null) {
  let orderCalls = 0;
  const admin = {
    from(_table: string) {
      const chain = {
        select(_cols: string) {
          return chain;
        },
        eq(_col: string, _val: unknown) {
          return chain;
        },
        order(_col: string, _opts: unknown) {
          orderCalls += 1;
          return orderCalls === 2 ? Promise.resolve({ data: rows, error }) : chain;
        }
      };
      return chain;
    }
  };
  // deno-lint-ignore no-explicit-any
  return admin as any;
}

Deno.test("sameTemplatePageIds requires exact non-empty ordered equality", () => {
  assertEquals(sameTemplatePageIds([10, 11], [10, 11]), true);
  // Same page count after template replacement -> different ids.
  assertEquals(sameTemplatePageIds([10, 11], [20, 21]), false);
  // Different order or count.
  assertEquals(sameTemplatePageIds([11, 10], [10, 11]), false);
  assertEquals(sameTemplatePageIds([10], [10, 11]), false);
  // Legacy null or empty arrays never match.
  assertEquals(sameTemplatePageIds(null, [10, 11]), false);
  assertEquals(sameTemplatePageIds(undefined, [10, 11]), false);
  assertEquals(sameTemplatePageIds([], []), false);
});

Deno.test("currentTemplateMatchesJob returns true when current template pages match", async () => {
  const admin = fakeAdmin([{ id: 10 }, { id: 11 }]);
  assertEquals(await currentTemplateMatchesJob(admin, 5, [10, 11]), true);
});

Deno.test("currentTemplateMatchesJob returns false when template was replaced or cleared", async () => {
  assertEquals(await currentTemplateMatchesJob(fakeAdmin([{ id: 20 }, { id: 21 }]), 5, [10, 11]), false);
  assertEquals(await currentTemplateMatchesJob(fakeAdmin([]), 5, [10, 11]), false);
  // Unpinned legacy jobs fail immediately without hitting the DB.
  assertEquals(await currentTemplateMatchesJob(fakeAdmin([{ id: 10 }]), 5, null), false);
});

Deno.test("currentTemplateMatchesJob throws on DB error so the worker releases and retries", async () => {
  const admin = fakeAdmin(null, { message: "connection reset" });
  await assertRejects(
    () => currentTemplateMatchesJob(admin, 5, [10, 11]),
    Error,
    "verify template pages for exam 5 failed: connection reset"
  );
});

Deno.test("templateMismatchError distinguishes pre-deploy unpinned jobs from replaced templates", () => {
  assertEquals(templateMismatchError(null), LEGACY_UNPINNED_JOB_ERROR);
  assertEquals(templateMismatchError(undefined), LEGACY_UNPINNED_JOB_ERROR);
  assertEquals(templateMismatchError([]), LEGACY_UNPINNED_JOB_ERROR);
  assertEquals(templateMismatchError([10, 11]), TEMPLATE_REPLACED_ERROR);
});
