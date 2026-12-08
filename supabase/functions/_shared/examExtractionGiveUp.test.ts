/**
 * A give-up on an extract_template message has to reach the job row (#1445).
 *
 * Every other give-up path reports through `batch_id`, and an extract_template envelope has none.
 * Before this, the dispatcher dead-lettered and archived the message while the job row still said
 * 'queued': the editor polled it, showed "Queued...", and ten minutes later the stale reclaim
 * turned that into "stopped responding". The instructor never saw what actually failed, and the
 * only record was in a dead-letter table they cannot read.
 *
 * Run from supabase/functions:  deno test _shared/examExtractionGiveUp.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { failExtractionJobOnGiveUp } from "../exam-async-worker/extractionJobFailure.ts";
import type { ExamAsyncEnvelope } from "./ExamAsyncTypes.ts";

type Call = { table: string; fields: Record<string, unknown>; id: unknown; statuses: unknown };

/** Records what the update chain was asked to do, and answers with `error`. */
function fakeAdmin(error: { message: string } | null = null) {
  const calls: Call[] = [];
  const admin = {
    from(table: string) {
      const call: Call = { table, fields: {}, id: undefined, statuses: undefined };
      const chain = {
        update(fields: Record<string, unknown>) {
          call.fields = fields;
          return chain;
        },
        eq(_col: string, value: unknown) {
          call.id = value;
          return chain;
        },
        in(_col: string, values: unknown) {
          call.statuses = values;
          calls.push(call);
          return Promise.resolve({ error });
        }
      };
      return chain;
    }
  };
  return { admin, calls };
}

const extractEnv = (jobId: number) =>
  ({ method: "extract_template", args: { job_id: jobId }, class_id: 1 }) as unknown as ExamAsyncEnvelope;

Deno.test("a give-up on an extraction marks the job failed with the error", async () => {
  const { admin, calls } = fakeAdmin();
  // deno-lint-ignore no-explicit-any
  await failExtractionJobOnGiveUp(admin as any, extractEnv(7), "Couldn't read pages 1-2");

  assertEquals(calls.length, 1);
  assertEquals(calls[0].table, "exam_template_extraction_jobs");
  assertEquals(calls[0].id, 7);
  assertEquals(calls[0].fields.status, "failed");
  assertEquals(calls[0].fields.error, "Couldn't read pages 1-2");
  // finished_at has to be stamped, or the row reads as still in flight.
  assertEquals(typeof calls[0].fields.finished_at, "string");
});

Deno.test("it will not overwrite a run that already succeeded", async () => {
  // The retry budget belongs to the message, not to the extraction. A later delivery can give up
  // after an earlier one stored a result, and that result is a paid run the instructor can use.
  const { admin, calls } = fakeAdmin();
  // deno-lint-ignore no-explicit-any
  await failExtractionJobOnGiveUp(admin as any, extractEnv(7), "boom");
  assertEquals(calls[0].statuses, ["queued", "running"]);
});

Deno.test("a failed write throws, so the message comes back instead of being archived", async () => {
  // Same convention as setBatchError and deadLetter. Disposing of the message here would lose the
  // failure entirely, which is the bug this function exists to prevent.
  const { admin } = fakeAdmin({ message: "connection reset" });
  await assertRejects(
    // deno-lint-ignore no-explicit-any
    () => failExtractionJobOnGiveUp(admin as any, extractEnv(7), "boom"),
    Error,
    "record extraction failure for job 7 failed: connection reset"
  );
});

Deno.test("it leaves every other method alone", async () => {
  // process_page, match and finalize all carry a batch_id and report through it as they always
  // have. Writing an extraction row for them would be wrong, and there is no job_id to write to.
  for (const method of ["process_page", "match", "finalize"] as const) {
    const { admin, calls } = fakeAdmin();
    const env = { method, args: { batch_id: 3 }, batch_id: 3, class_id: 1 } as unknown as ExamAsyncEnvelope;
    // deno-lint-ignore no-explicit-any
    await failExtractionJobOnGiveUp(admin as any, env, "boom");
    assertEquals(calls.length, 0, `${method} must not touch the extraction job table`);
  }
});

Deno.test("an extract envelope with no job id writes nothing rather than throwing", async () => {
  // A malformed envelope is not worth failing the give-up over: the dead-letter record still
  // carries it, and throwing here would spin the message instead of disposing of it.
  const { admin, calls } = fakeAdmin();
  const env = { method: "extract_template", args: {}, class_id: 1 } as unknown as ExamAsyncEnvelope;
  // deno-lint-ignore no-explicit-any
  await failExtractionJobOnGiveUp(admin as any, env, "boom");
  assertEquals(calls.length, 0);
});
