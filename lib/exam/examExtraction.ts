import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { ExamExtractTemplateResponse } from "@/supabase/functions/_shared/FunctionTypes";

/**
 * Auto-extract is an async job (#1445). It used to run Gemini inside the HTTP request, which Kong
 * cut off at its 60s default, so a slow template produced a bare 504 and the function's own
 * message never reached the instructor. The job row is the source of truth now: it outlives the
 * request, the tab and the worker invocation.
 */
export type ExtractionJobStatus = "queued" | "running" | "succeeded" | "failed";

export type ExtractionJob = {
  id: number;
  exam_id: number;
  status: ExtractionJobStatus;
  groups_total: number | null;
  groups_done: number;
  result: ExamExtractTemplateResponse | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
};

const JOB_COLUMNS = "id, exam_id, status, groups_total, groups_done, result, error, created_at, started_at";

/** A job that has not finished. `succeeded` and `failed` are the only terminal states. */
export function isLive(job: Pick<ExtractionJob, "status">): boolean {
  return job.status === "queued" || job.status === "running";
}

/**
 * Matches `exam_reclaim_stale_extraction_jobs`: ten minutes with no sign of life, measured from
 * when a worker claimed the job, or from when it was queued if nothing ever claimed it.
 */
export const STALE_JOB_MS = 10 * 60 * 1000;

/**
 * A live job that nothing is working on any more. The database reclaims these, but only inside
 * `enqueue_exam_template_extraction`, so it is the instructor pressing Auto-extract again that
 * clears them. That means the editor must not disable the button on `isLive` alone: a worker that
 * died after claiming the job would leave the row live forever, the button disabled forever, and
 * the one call that would fix it unreachable. Letting the click through is safe either way, since
 * a job that is merely slow is returned by the RPC rather than duplicated.
 */
export function isStale(job: Pick<ExtractionJob, "status" | "created_at" | "started_at">, now = Date.now()): boolean {
  if (!isLive(job)) return false;
  const since = Date.parse(job.started_at ?? job.created_at);
  if (Number.isNaN(since)) return false;
  return now - since >= STALE_JOB_MS;
}

/**
 * What to show while a run is going. Page numbers rather than group numbers, because "pages 1-2 of
 * 4 read" is what the instructor is looking at; the grouping is an implementation detail of how
 * many pages go in one Gemini request.
 */
export function progressLabel(job: Pick<ExtractionJob, "status" | "groups_total" | "groups_done">): string {
  if (job.status === "queued") return "Queued…";
  if (job.status !== "running") return "";
  if (!job.groups_total) return "Reading the template…";
  return `Reading the template… ${job.groups_done} of ${job.groups_total} page group(s) done`;
}

/**
 * Start a run, or join the one already going for this exam. The RPC returns the live job's id
 * rather than raising, so a double-click or a second tab follows the first run instead of paying
 * for another.
 */
export async function startTemplateExtraction(supabase: SupabaseClient<Database>, examId: number): Promise<number> {
  const { data, error } = await supabase.rpc("enqueue_exam_template_extraction", { p_exam_id: examId });
  if (error) throw new Error(error.message);
  if (typeof data !== "number") throw new Error("Auto-extract did not return a job id");
  return data;
}

export async function fetchExtractionJob(
  supabase: SupabaseClient<Database>,
  jobId: number
): Promise<ExtractionJob | null> {
  const { data, error } = await supabase
    .from("exam_template_extraction_jobs")
    .select(JOB_COLUMNS)
    .eq("id", jobId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ExtractionJob | null) ?? null;
}

/**
 * The newest job for this exam, whatever its state. Used when the editor opens: a run started in
 * another tab, or before a reload, should still be visible, and a run that finished while the tab
 * was closed should still be importable.
 */
export async function latestExtractionJob(
  supabase: SupabaseClient<Database>,
  examId: number
): Promise<ExtractionJob | null> {
  const { data, error } = await supabase
    .from("exam_template_extraction_jobs")
    .select(JOB_COLUMNS)
    .eq("exam_id", examId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ExtractionJob | null) ?? null;
}
