import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import type { ExamAsyncEnvelope } from "../_shared/ExamAsyncTypes.ts";

export const EXTRACTION_JOBS = "exam_template_extraction_jobs";

type Admin = SupabaseClient<Database>;

/**
 * Record a give-up on the extraction job row (#1445).
 *
 * Every other give-up path reports the failure through `batch_id`, and an extract_template
 * envelope has none: its meta is `ExamAsyncMetaNoBatch`. So without this the message is
 * dead-lettered and archived while the job row still says 'queued'. The editor polls that row,
 * shows "Queued...", and ten minutes later the stale reclaim turns it into "stopped responding".
 * Neither is what went wrong, and the real error only reaches the dead-letter table, which no
 * instructor can see.
 *
 * Extracted from index.ts so it can be tested: index.ts is the edge function entrypoint and
 * exports nothing, the same reason storage.ts and finalizeQueries.ts are their own modules.
 */
export async function failExtractionJobOnGiveUp(admin: Admin, env: ExamAsyncEnvelope, message: string): Promise<void> {
  if (env.method !== "extract_template") return;
  const jobId = env.args?.job_id;
  if (typeof jobId !== "number") return;
  const { error } = await admin
    .from(EXTRACTION_JOBS)
    .update({ status: "failed", error: message, finished_at: new Date().toISOString() })
    .eq("id", jobId)
    // Only a run still waiting or in flight. A delivery can give up after an earlier one already
    // stored a result, because the retry budget belongs to the message and not to the extraction,
    // and overwriting 'succeeded' here would discard a paid run the instructor can still use.
    .in("status", ["queued", "running"]);
  // Same convention as setBatchError and deadLetter: throwing leaves the message to come back and
  // give up again, which beats disposing of it with the failure recorded nowhere.
  if (error) throw new Error(`record extraction failure for job ${jobId} failed: ${error.message}`);
}

/**
 * Hand a claimed job back to the queue so the dispatcher's retry can claim it again (#1445).
 *
 * `started_at` is deliberately not cleared. It is the job's last sign of life, and both stale
 * checks read `coalesce(started_at, created_at)`: `exam_reclaim_stale_extraction_jobs` in the
 * migration, and `isStale` in lib/exam/examExtraction.ts. Clearing it sent a job that had waited
 * out a long backlog before a recent claim straight back to its `created_at`, so the next
 * Auto-extract reclaimed it as stale while its own retry was still pending. The retry then found
 * no queued row and dropped the rest of the extraction. The next claim overwrites `started_at`
 * anyway, so keeping it costs nothing and the clock keeps measuring silence.
 *
 * Returns the error rather than throwing, unlike the give-up above: the caller is already on its
 * way out with the real failure, and a retry that finds 'running' skips the job either way.
 */
export async function releaseExtractionJob(admin: Admin, jobId: number): Promise<{ message: string } | null> {
  const { error } = await admin
    .from(EXTRACTION_JOBS)
    .update({ status: "queued" })
    .eq("id", jobId)
    // Only this worker's own claim. A reclaim may already have failed the row and a second job
    // may exist for the exam; this worker lost, and its release must not revive the old row.
    .eq("status", "running");
  return error ? { message: error.message } : null;
}
