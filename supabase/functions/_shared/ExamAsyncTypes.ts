// Envelope types for the exam_processing pgmq queue (consumed by exam-async-worker).

export type ExamAsyncMethod = "process_page" | "match" | "finalize" | "extract_template";

export type ProcessPageArgs = { scan_page_id: number };
export type MatchArgs = { batch_id: number };
export type FinalizeArgs = { scanned_submission_id: number };
export type ExtractTemplateArgs = { job_id: number };

export type ExamAsyncArgs = ProcessPageArgs | MatchArgs | FinalizeArgs | ExtractTemplateArgs;

// `retry_count` is the dispatcher's transient-error budget (5 attempts, exponential backoff)
// and MUST NOT be spent on anything else. `ocr_waits` is counted separately so a match message
// that legitimately parks itself waiting for the process_page fan-out to finish does not eat
// the error budget it would need if a real transient failure happened afterwards.
type ExamAsyncMeta = {
  class_id: number;
  batch_id: number;
  retry_count?: number;
  ocr_waits?: number;
  debug_id?: string;
};

// Template extraction (#1445) belongs to an exam, not to a scan batch, so it carries no batch_id.
// The field stays declared and optional rather than absent so the shared paths in the worker --
// the Sentry tag and the `if (env.batch_id)` guards before setBatchError -- still typecheck
// against the union without a cast. Those guards already treated it as possibly falsy.
type ExamAsyncMetaNoBatch = Omit<ExamAsyncMeta, "batch_id"> & { batch_id?: undefined };

// Discriminated on `method` so an envelope can't pair the wrong args with a method
// (e.g. method "finalize" with MatchArgs); the worker's dispatch narrows args by method.
export type ExamAsyncEnvelope =
  | ({ method: "process_page"; args: ProcessPageArgs } & ExamAsyncMeta)
  | ({ method: "match"; args: MatchArgs } & ExamAsyncMeta)
  | ({ method: "finalize"; args: FinalizeArgs } & ExamAsyncMeta)
  | ({ method: "extract_template"; args: ExtractTemplateArgs } & ExamAsyncMetaNoBatch);
