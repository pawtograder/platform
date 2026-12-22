/**
 * What each exam_scan_batches.status means to an instructor (#1262, #1269). The values are the
 * column's check constraint (20261107120000_exam_grading.sql). `working` marks the states the
 * worker moves on by itself, which the Scan & Match page shows as in progress and polls.
 */
export type ScanBatchStatus = "uploaded" | "ocr" | "matching" | "review" | "finalizing" | "completed" | "error";

type StatusInfo = { label: string; colorPalette: string; working: boolean };

const SCAN_BATCH_STATUS: Record<ScanBatchStatus, StatusInfo> = {
  uploaded: { label: "Uploaded", colorPalette: "gray", working: false },
  ocr: { label: "Reading pages", colorPalette: "blue", working: true },
  matching: { label: "Matching names", colorPalette: "blue", working: true },
  review: { label: "Needs review", colorPalette: "yellow", working: false },
  finalizing: { label: "Creating submissions", colorPalette: "blue", working: true },
  completed: { label: "Submissions created", colorPalette: "green", working: false },
  error: { label: "Failed", colorPalette: "red", working: false }
};

export const ACTIVE_SCAN_POLL_MS = 4000;
export const IDLE_SCAN_POLL_MS = 15000;

export function scanBatchStatus(status: string): StatusInfo {
  // An unknown value (a status added later) still renders, as itself, and is not polled.
  return SCAN_BATCH_STATUS[status as ScanBatchStatus] ?? { label: status, colorPalette: "gray", working: false };
}

/**
 * Polling cadence for the Scan & Match page: fast while the worker is actively progressing a batch
 * or recovering from a failed refresh, and a slower background cadence while idle so side-by-side
 * staff browsers stay in sync on concurrent Process/Retry/Create actions.
 */
export function scanBatchPollIntervalMs({
  working,
  refreshFailed
}: {
  working: boolean;
  refreshFailed: boolean;
}): number {
  return working || refreshFailed ? ACTIVE_SCAN_POLL_MS : IDLE_SCAN_POLL_MS;
}

/** exam_scan_batches.error as lib/exam/examClient.ts writes it when pages failed to upload. */
export function isIncompleteScanUpload(status: string, error: string | null | undefined): boolean {
  return status === "error" && (error ?? "").startsWith("incomplete upload");
}

/**
 * True when a batch may be passed to enqueue_exam_process_batch (first run or retry of a complete
 * upload). Mirrors the RPC and CLI status guard: 'review' and 'completed' cannot be reprocessed.
 */
export function canProcessScanBatch(status: string, error: string | null | undefined): boolean {
  return status === "uploaded" || (status === "error" && !isIncompleteScanUpload(status, error));
}
