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
