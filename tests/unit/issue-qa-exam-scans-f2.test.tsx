/**
 * F-2: Stale Scans page refresh on concurrent staff actions, error reloads on refused mutations,
 * and client/helper alignment with enqueue_exam_process_batch's status allow-list ('uploaded', 'error').
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

type Result = { data?: unknown; error?: { code?: string; message: string } | null; count?: number | null };
const mockResults: Record<string, () => Result | Promise<Result>> = {};
const mockUpdateResults: Record<string, () => Result | Promise<Result>> = {};
const mockQueries: string[] = [];
const mockRpc = jest.fn();
const mockToastError = jest.fn();
const mockToastSuccess = jest.fn();

function mockChain(table: string) {
  let isUpdate = false;
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "eq", "in", "is", "order", "not", "maybeSingle", "limit", "range"]) {
    chain[method] = () => chain;
  }
  chain.update = () => {
    isUpdate = true;
    return chain;
  };
  chain.then = (resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) => {
    mockQueries.push(isUpdate ? `${table}:update` : table);
    const handler = isUpdate ? (mockUpdateResults[table] ?? mockResults[table]) : mockResults[table];
    return Promise.resolve(handler ? handler() : { data: [], error: null }).then(resolve, reject);
  };
  return chain;
}

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ from: (table: string) => mockChain(table), rpc: (...args: unknown[]) => mockRpc(...args) })
}));
jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args)
  }
}));
jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "7", assignment_id: "9" }) }));
jest.mock("@/lib/exam/examClient", () => ({ uploadExamScanBatch: jest.fn() }));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));
jest.mock("@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/ExamFeatureGate", () => ({
  ExamFeatureGate: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));

import ExamScansPage from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/scans/page";
import MatchReview from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/MatchReview";
import {
  ACTIVE_SCAN_POLL_MS,
  IDLE_SCAN_POLL_MS,
  canProcessScanBatch,
  isIncompleteScanUpload,
  scanBatchPollIntervalMs
} from "@/lib/exam/scanBatchStatus";

const count = (table: string) => mockQueries.filter((t) => t === table).length;
let visibility: DocumentVisibilityState = "visible";

function batch(status: string, error: string | null = null) {
  return { id: 5, status, total_pages: 2, pages_per_exam: 1, error };
}

function scannedRow(matchStatus = "suggested") {
  return {
    id: 11,
    exam_id: 1,
    exam_index: 0,
    detected_name: "Ada Lovelace",
    detected_sis_id: "12345",
    matched_profile_id: "p-ada",
    match_confidence: 1,
    match_status: matchStatus,
    submission_id: null,
    finalized_at: null
  };
}

const wrap = (ui: React.ReactElement) => <ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>;

beforeAll(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});

beforeEach(() => {
  jest.useFakeTimers();
  visibility = "visible";
  mockQueries.length = 0;
  mockRpc.mockReset();
  mockToastError.mockReset();
  mockToastSuccess.mockReset();
  for (const k of Object.keys(mockUpdateResults)) delete mockUpdateResults[k];
  mockResults.exams = () => ({ data: { id: 1, num_pages: 1 }, error: null });
  mockResults.exam_scan_batches = () => ({ data: [batch("uploaded")], error: null });
  mockResults.exam_scan_pages = () => ({ count: 0, error: null });
  mockResults.exam_scanned_submissions = () => ({ data: [scannedRow()], error: null });
  mockResults.submissions = () => ({ data: [], error: null });
  mockResults.user_roles = () => ({
    data: [{ private_profile_id: "p-ada", profiles: { name: "Ada Lovelace", sortable_name: "Lovelace, Ada" } }],
    error: null
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe("scanBatchStatus polling & processability helpers", () => {
  it("uses fast polling when working or recovering from a refresh failure, and idle polling otherwise", () => {
    expect(scanBatchPollIntervalMs({ working: true, refreshFailed: false })).toBe(ACTIVE_SCAN_POLL_MS);
    expect(scanBatchPollIntervalMs({ working: false, refreshFailed: true })).toBe(ACTIVE_SCAN_POLL_MS);
    expect(scanBatchPollIntervalMs({ working: true, refreshFailed: true })).toBe(ACTIVE_SCAN_POLL_MS);
    expect(scanBatchPollIntervalMs({ working: false, refreshFailed: false })).toBe(IDLE_SCAN_POLL_MS);
    expect(IDLE_SCAN_POLL_MS).toBeGreaterThan(ACTIVE_SCAN_POLL_MS);
  });

  it("only allows processing uploaded batches and complete errored batches (never review or completed)", () => {
    expect(canProcessScanBatch("uploaded", null)).toBe(true);
    expect(canProcessScanBatch("error", "OCR failed")).toBe(true);
    expect(canProcessScanBatch("error", null)).toBe(true);
    expect(canProcessScanBatch("error", "incomplete upload: network")).toBe(false);
    expect(isIncompleteScanUpload("error", "incomplete upload: network")).toBe(true);
    expect(isIncompleteScanUpload("uploaded", "incomplete upload: network")).toBe(false);
    for (const status of ["ocr", "matching", "review", "finalizing", "completed"]) {
      expect(canProcessScanBatch(status, null)).toBe(false);
    }
  });
});

describe("ExamScansPage error reloads on refused Process/Retry", () => {
  it("reloads batches and clears the stale Process button when RPC refuses a review batch", async () => {
    const reviewMsg =
      "This batch has already been processed and is ready for review. Reload the page to inspect matches.";
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { code: "P0001", message: reviewMsg }
    });

    render(wrap(<ExamScansPage />));
    const processBtn = await screen.findByRole("button", { name: "Process (OCR + match)" });
    expect(screen.getByText("Uploaded")).toBeInTheDocument();

    // Another staff member finished processing the batch into review while this tab sat stale.
    mockResults.exam_scan_batches = () => ({ data: [batch("review")], error: null });

    await act(async () => {
      fireEvent.click(processBtn);
    });

    expect(mockToastError).toHaveBeenCalledWith({
      title: "Process failed",
      description: reviewMsg
    });
    expect(await screen.findByText("Needs review")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Process (OCR + match)" })).not.toBeInTheDocument();
  });

  it("reloads batches and releases the lock if the RPC throws unexpectedly", async () => {
    mockRpc.mockRejectedValueOnce(new Error("Network error"));
    render(wrap(<ExamScansPage />));
    const processBtn = await screen.findByRole("button", { name: "Process (OCR + match)" });
    const before = count("exam_scan_batches");

    await act(async () => {
      fireEvent.click(processBtn);
    });

    expect(mockToastError).toHaveBeenCalledWith({
      title: "Process failed",
      description: "Network error"
    });
    expect(count("exam_scan_batches")).toBe(before + 1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Process (OCR + match)" })).toBeEnabled());
  });

  it("reloads batches when Retry processing is refused because another staff member started finalizing", async () => {
    mockResults.exam_scan_batches = () => ({ data: [batch("error", "previous failure")], error: null });
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { code: "P0001", message: "Batch 5 is already being processed (status finalizing)" }
    });

    render(wrap(<ExamScansPage />));
    const retryBtn = await screen.findByRole("button", { name: "Retry processing" });

    mockResults.exam_scan_batches = () => ({ data: [batch("finalizing")], error: null });

    await act(async () => {
      fireEvent.click(retryBtn);
    });

    expect(mockToastError).toHaveBeenCalledWith({
      title: "Process failed",
      description: "Batch 5 is already being processed (status finalizing)"
    });
    expect(await screen.findByText("Creating submissions")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry processing" })).not.toBeInTheDocument();
  });
});

describe("ExamScansPage idle stale-UI prevention", () => {
  it("refreshes an idle batch on window focus and visibilitychange, and cleans up on unmount", async () => {
    const { unmount } = render(wrap(<ExamScansPage />));
    expect(await screen.findByText("Uploaded")).toBeInTheDocument();
    const afterInitial = count("exam_scan_batches");

    // Another staff member moved the batch to review; focusing this browser window refreshes it.
    mockResults.exam_scan_batches = () => ({ data: [batch("review")], error: null });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(count("exam_scan_batches")).toBe(afterInitial + 1);
    expect(await screen.findByText("Needs review")).toBeInTheDocument();

    // Switching back from a hidden tab also triggers a refresh.
    visibility = "hidden";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(count("exam_scan_batches")).toBe(afterInitial + 1);

    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(count("exam_scan_batches")).toBe(afterInitial + 2);

    // After unmount, neither timers nor focus/visibility events query again.
    unmount();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      jest.advanceTimersByTime(IDLE_SCAN_POLL_MS * 2);
    });
    expect(count("exam_scan_batches")).toBe(afterInitial + 2);
  });

  it("polls idle batches at IDLE_SCAN_POLL_MS while visible, skips while hidden, and speeds up when work starts", async () => {
    render(wrap(<ExamScansPage />));
    expect(await screen.findByText("Uploaded")).toBeInTheDocument();
    const afterInitial = count("exam_scan_batches");

    // No active poll at 4s while idle.
    await act(async () => {
      jest.advanceTimersByTime(ACTIVE_SCAN_POLL_MS);
    });
    expect(count("exam_scan_batches")).toBe(afterInitial);

    // Hidden tab skips the idle poll tick too.
    visibility = "hidden";
    await act(async () => {
      jest.advanceTimersByTime(IDLE_SCAN_POLL_MS);
    });
    expect(count("exam_scan_batches")).toBe(afterInitial);

    // Visible again, then another staff member starts OCR before the next idle tick.
    visibility = "visible";
    mockResults.exam_scan_batches = () => ({ data: [batch("ocr")], error: null });
    await act(async () => {
      jest.advanceTimersByTime(IDLE_SCAN_POLL_MS);
    });
    expect(await screen.findByText("Reading pages")).toBeInTheDocument();
    const afterTransition = count("exam_scan_batches");

    // Once working, polling switches to ACTIVE_SCAN_POLL_MS (4s).
    await act(async () => {
      jest.advanceTimersByTime(ACTIVE_SCAN_POLL_MS);
    });
    expect(count("exam_scan_batches")).toBe(afterTransition + 1);
  });
});

describe("MatchReview error reloads parent batch state", () => {
  it("reloads rows and calls onBatchChanged when Confirm is refused by the database", async () => {
    const onBatchChanged = jest.fn();
    mockUpdateResults.exam_scanned_submissions = () => ({
      data: null,
      error: { code: "P0001", message: "Batch 5 is finalizing; matches can no longer be changed" }
    });

    render(wrap(<MatchReview batchId={5} classId={7} batchStatus="review" onBatchChanged={onBatchChanged} />));
    const confirmBtn = await screen.findByRole("button", { name: "Confirm" });
    const rowsBefore = count("exam_scanned_submissions");

    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    expect(mockToastError).toHaveBeenCalledWith({
      title: "Confirm failed",
      description: "Batch 5 is finalizing; matches can no longer be changed"
    });
    expect(onBatchChanged).toHaveBeenCalledTimes(1);
    expect(count("exam_scanned_submissions")).toBe(rowsBefore + 1);
  });

  it("reloads rows and calls onBatchChanged when Skip is refused by the database", async () => {
    const onBatchChanged = jest.fn();
    mockUpdateResults.exam_scanned_submissions = () => ({
      data: null,
      error: { code: "P0001", message: "Batch 5 is completed; matches can no longer be changed" }
    });

    render(wrap(<MatchReview batchId={5} classId={7} batchStatus="review" onBatchChanged={onBatchChanged} />));
    const skipBtn = await screen.findByRole("button", { name: "Skip" });
    const rowsBefore = count("exam_scanned_submissions");

    await act(async () => {
      fireEvent.click(skipBtn);
    });

    expect(mockToastError).toHaveBeenCalledWith({
      title: "Skip failed",
      description: "Batch 5 is completed; matches can no longer be changed"
    });
    expect(onBatchChanged).toHaveBeenCalledTimes(1);
    expect(count("exam_scanned_submissions")).toBe(rowsBefore + 1);
  });
});
