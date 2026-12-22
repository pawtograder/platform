/**
 * Releasing a claimed extraction job must not reset its clock (#1445).
 *
 * `release()` hands a job back so the dispatcher's retry can claim it again. It used to clear
 * `started_at` as it did so, which sent the row's clock back to `created_at`. Both stale checks
 * read `coalesce(started_at, created_at)`, so a job that had waited out a long backlog before a
 * recent claim was then reclaimed as stale while its own retry was still pending: the retry found
 * no queued row, and the rest of the extraction was dropped.
 *
 * Run from supabase/functions:  deno test _shared/examExtractionRelease.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import { releaseExtractionJob } from "../exam-async-worker/extractionJobFailure.ts";

type Call = { table: string; fields: Record<string, unknown>; eqs: Array<[string, unknown]> };

/** Records what the update chain was asked to do, and answers with `error` on the last eq(). */
function fakeAdmin(error: { message: string } | null = null) {
  const calls: Call[] = [];
  const admin = {
    from(table: string) {
      const call: Call = { table, fields: {}, eqs: [] };
      calls.push(call);
      const chain = {
        update(fields: Record<string, unknown>) {
          call.fields = fields;
          return chain;
        },
        eq(col: string, value: unknown) {
          call.eqs.push([col, value]);
          // The second eq() is the terminal one in releaseExtractionJob.
          return call.eqs.length === 2 ? Promise.resolve({ error }) : chain;
        }
      };
      return chain;
    }
  };
  // deno-lint-ignore no-explicit-any
  return { admin: admin as any, calls };
}

Deno.test("a release does not write started_at, so the stale clock keeps running from the last claim", async () => {
  const { admin, calls } = fakeAdmin();
  const err = await releaseExtractionJob(admin, 42);

  assertEquals(err, null);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].table, "exam_template_extraction_jobs");
  // The whole point: status goes back, the clock is untouched.
  assertEquals(calls[0].fields, { status: "queued" });
  assertEquals("started_at" in calls[0].fields, false);
});

Deno.test("a release is fenced on this worker's own claim", async () => {
  const { admin, calls } = fakeAdmin();
  await releaseExtractionJob(admin, 7);

  // A reclaim may already have failed the row and a second job may exist for the exam. This
  // worker lost, and its release must not revive the old row.
  assertEquals(calls[0].eqs, [
    ["id", 7],
    ["status", "running"]
  ]);
});

Deno.test("a failed release is handed back rather than thrown", async () => {
  // The caller is already on its way out with the real error, and a retry that finds 'running'
  // skips the job either way, so throwing here would replace a useful error with a useless one.
  const { admin } = fakeAdmin({ message: "connection reset" });
  const err = await releaseExtractionJob(admin, 1);

  assertEquals(err?.message, "connection reset");
});
