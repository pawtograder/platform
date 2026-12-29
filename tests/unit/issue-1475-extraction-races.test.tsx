/**
 * Three async state races in RegionEditor's extraction panel (#1475):
 *
 *   1. A superseded structure load (e.g. role switch while a load is pending) must not mark the
 *      editor ready/failed or overwrite questions from the newer load.
 *   2. A slow poll resolving after a newer poll must not overwrite the newer job state, and a
 *      hung poll must not stall subsequent polls.
 *   3. A failed status read right after startTemplateExtraction returns a job id must not report
 *      "Auto-extract failed" or lose the job id; polling must retry reading that id instead of
 *      starting another run.
 */
import { render, screen, waitFor, act } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import RegionEditor from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/RegionEditor";
import { mergeExtractionJobUpdate, STALE_JOB_MS, type ExtractionJob } from "@/lib/exam/examExtraction";
import { toaster } from "@/components/ui/toaster";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TEMPLATE_PAGE = {
  id: 101,
  page_number: 1,
  image_path: "classes/1/exams/3/template/page-1.png",
  width: 850,
  height: 1100
};

function makeQuestion(label: string) {
  return {
    id: 1,
    parent_id: null,
    level: 1,
    ordinal: 0,
    label,
    prompt: "",
    answer_type: "short_answer",
    choices: [],
    points: 5,
    correct_answer: "42",
    grading_tolerance: null
  };
}

function makeJob(over: Partial<ExtractionJob> = {}): ExtractionJob {
  return {
    id: 42,
    exam_id: 3,
    status: "running",
    groups_total: 2,
    groups_done: 0,
    result: null,
    error: null,
    created_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    template_page_ids: [101],
    ...over
  };
}

let currentErrorRole: "instructor" | "grader" = "instructor";
let questionLoadHandlers: Array<() => Promise<{ data: unknown[]; error: unknown }>> = [];
let questionLoadCalls = 0;

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useStaffErrorRole: () => currentErrorRole
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { error: jest.fn(), success: jest.fn(), warning: jest.fn(), info: jest.fn() }
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    storage: { from: () => ({ createSignedUrl: async () => ({ data: null, error: null }) }) },
    rpc: async () => ({ data: null, error: null }),
    from: (table: string) => {
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "eq", "order", "in", "limit"]) builder[m] = () => builder;
      builder.single = async () => ({ data: { delivery_mode: "paper" }, error: null });
      builder.maybeSingle = async () => ({ data: null, error: null });
      builder.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        if (table === "exam_template_pages") {
          return Promise.resolve({ data: [TEMPLATE_PAGE], error: null }).then(resolve, reject);
        }
        if (table === "exam_questions") {
          questionLoadCalls += 1;
          const next = questionLoadHandlers.shift();
          const p = next ? next() : Promise.resolve({ data: [makeQuestion("INITIAL QUESTION")], error: null });
          return p.then(resolve, reject);
        }
        return Promise.resolve({ data: [], error: null, count: 0 }).then(resolve, reject);
      };
      return builder;
    }
  })
}));

const mockLatestExtractionJob = jest.fn<Promise<ExtractionJob | null>, unknown[]>();
const mockStartTemplateExtraction = jest.fn<Promise<number>, unknown[]>();
const mockFetchExtractionJob = jest.fn<Promise<ExtractionJob | null>, unknown[]>();

jest.mock("@/lib/exam/examExtraction", () => {
  const actual = jest.requireActual("@/lib/exam/examExtraction");
  return {
    ...actual,
    latestExtractionJob: (...args: unknown[]) => mockLatestExtractionJob(...args),
    startTemplateExtraction: (...args: unknown[]) => mockStartTemplateExtraction(...args),
    fetchExtractionJob: (...args: unknown[]) => mockFetchExtractionJob(...args)
  };
});

describe("mergeExtractionJobUpdate (#1475)", () => {
  it("never regresses a terminal job back to a live state", () => {
    const succeeded = makeJob({ status: "succeeded", groups_done: 2, result: { questions: [], regions: [] } });
    const failed = makeJob({ status: "failed", error: "boom" });
    const running = makeJob({ status: "running", groups_done: 1 });
    const queued = makeJob({ status: "queued", groups_done: 0 });

    expect(mergeExtractionJobUpdate(succeeded, running)).toBe(succeeded);
    expect(mergeExtractionJobUpdate(succeeded, queued)).toBe(succeeded);
    expect(mergeExtractionJobUpdate(failed, running)).toBe(failed);
  });

  it("allows live transitions and switching to a different job id", () => {
    const running = makeJob({ id: 42, status: "running", groups_done: 1 });
    const released = makeJob({ id: 42, status: "queued", groups_done: 1 });
    const succeeded = makeJob({ id: 42, status: "succeeded", groups_done: 2 });
    const nextJob = makeJob({ id: 43, status: "queued", groups_done: 0 });

    expect(mergeExtractionJobUpdate(running, released)).toBe(released);
    expect(mergeExtractionJobUpdate(running, succeeded)).toBe(succeeded);
    expect(mergeExtractionJobUpdate(succeeded, nextJob)).toBe(nextJob);
  });
});

describe("RegionEditor extraction panel async races (#1475)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    currentErrorRole = "instructor";
    questionLoadHandlers = [];
    questionLoadCalls = 0;
    mockLatestExtractionJob.mockResolvedValue(null);
    mockStartTemplateExtraction.mockResolvedValue(42);
    mockFetchExtractionJob.mockResolvedValue(makeJob());
    jest.spyOn(window, "confirm").mockReturnValue(true);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("Race 1a: a superseded structure load finishing early does not mark the editor ready or hydrate stale data", async () => {
    const load1 = deferred<{ data: unknown[]; error: unknown }>();
    const load2 = deferred<{ data: unknown[]; error: unknown }>();
    questionLoadHandlers = [() => load1.promise, () => load2.promise];

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    // Wait until load 1 is actually awaiting exam_questions before superseding it.
    await waitFor(() => expect(questionLoadCalls).toBe(1));
    expect(screen.getByRole("button", { name: /Save structure/i })).toBeDisabled();

    // Effective role changes while load 1 is still pending, starting load 2.
    currentErrorRole = "grader";
    rerender(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );
    await waitFor(() => expect(questionLoadCalls).toBe(2));

    // Load 1 resolves first (superseded). It must be ignored completely.
    await act(async () => {
      load1.resolve({ data: [makeQuestion("STALE LOAD 1")], error: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: /Save structure/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeDisabled();
    expect(screen.queryByDisplayValue("STALE LOAD 1")).not.toBeInTheDocument();

    // Load 2 resolves: editor hydrates load 2's questions and opens controls.
    await act(async () => {
      load2.resolve({ data: [makeQuestion("FRESH LOAD 2")], error: null });
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByRole("button", { name: /Save structure/i })).toBeEnabled());
    expect(screen.getByDisplayValue("FRESH LOAD 2")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("STALE LOAD 1")).not.toBeInTheDocument();
  });

  it("Race 1b: a superseded structure load failing after the newer load succeeded does not mark the editor failed", async () => {
    const load1 = deferred<{ data: unknown[]; error: unknown }>();
    const load2 = deferred<{ data: unknown[]; error: unknown }>();
    questionLoadHandlers = [() => load1.promise, () => load2.promise];

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(questionLoadCalls).toBe(1));

    currentErrorRole = "grader";
    rerender(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );
    await waitFor(() => expect(questionLoadCalls).toBe(2));

    // Load 2 succeeds first.
    await act(async () => {
      load2.resolve({ data: [makeQuestion("FRESH LOAD 2")], error: null });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /Save structure/i })).toBeEnabled());

    // Load 1 rejects late. It must not flip structureLoad to "failed" or toast an error.
    await act(async () => {
      load1.reject(new Error("stale network failure"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("button", { name: /Save structure/i })).toBeEnabled();
    expect(screen.queryByText(/The saved structure did not load/i)).not.toBeInTheDocument();
    expect(toaster.error).not.toHaveBeenCalled();
  });

  it("Race 2a: a slow poll resolving after a newer succeeded poll does not regress the panel back to running", async () => {
    jest.useFakeTimers();

    const slowPoll = deferred<ExtractionJob | null>();
    const fastPoll = deferred<ExtractionJob | null>();
    mockFetchExtractionJob
      .mockResolvedValueOnce(makeJob({ status: "running", groups_done: 0, groups_total: 2 })) // initial fetch in autoExtract
      .mockImplementationOnce(() => slowPoll.promise) // tick 1 (slow)
      .mockImplementationOnce(() => fastPoll.promise); // tick 2 (fast -> succeeded)

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());

    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });
    expect(screen.getByText(/Auto-extract is running/i)).toBeInTheDocument();

    // Tick 1 fires and stays in flight.
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockFetchExtractionJob).toHaveBeenCalledTimes(2);

    // Tick 2 fires while tick 1 is still pending, and finishes first with succeeded.
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(mockFetchExtractionJob).toHaveBeenCalledTimes(3);

    await act(async () => {
      fastPoll.resolve(
        makeJob({
          status: "succeeded",
          groups_done: 2,
          groups_total: 2,
          result: {
            questions: [{ client_id: "p1", level: 1, ordinal: 0, label: "EXTRACTED Q1" }],
            regions: []
          }
        })
      );
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByDisplayValue("EXTRACTED Q1")).toBeInTheDocument());
    expect(screen.queryByText(/Auto-extract is running/i)).not.toBeInTheDocument();

    // Now the older, slower tick 1 finally resolves with "running". It must be dropped.
    await act(async () => {
      slowPoll.resolve(makeJob({ status: "running", groups_done: 0, groups_total: 2 }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText(/Auto-extract is running/i)).not.toBeInTheDocument();
    // Advancing time must not poll again because the job stayed succeeded.
    const callsAfterSettle = mockFetchExtractionJob.mock.calls.length;
    await act(async () => {
      jest.advanceTimersByTime(6000);
    });
    expect(mockFetchExtractionJob).toHaveBeenCalledTimes(callsAfterSettle);
  });

  it("Race 2b: a poll that never resolves does not stall subsequent polls", async () => {
    jest.useFakeTimers();

    const hungPoll = deferred<ExtractionJob | null>(); // never resolved
    mockFetchExtractionJob
      .mockResolvedValueOnce(makeJob({ status: "running", groups_done: 0, groups_total: 2 }))
      .mockImplementationOnce(() => hungPoll.promise)
      .mockResolvedValueOnce(
        makeJob({
          status: "succeeded",
          groups_done: 2,
          groups_total: 2,
          result: {
            questions: [{ client_id: "p1", level: 1, ordinal: 0, label: "RECOVERED PAST HANG" }],
            regions: []
          }
        })
      );

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());

    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });

    // Tick 1 hangs; tick 2 still fires 2s later and delivers the succeeded result.
    await act(async () => {
      jest.advanceTimersByTime(4000);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByDisplayValue("RECOVERED PAST HANG")).toBeInTheDocument());
  });

  it("Race 3: a failed status read after startTemplateExtraction keeps polling the returned job id without reporting failure", async () => {
    jest.useFakeTimers();

    mockStartTemplateExtraction.mockResolvedValueOnce(42);
    mockFetchExtractionJob
      .mockRejectedValueOnce(new Error("502 Bad Gateway")) // initial read fails transiently
      .mockResolvedValueOnce(makeJob({ id: 42, status: "running", groups_done: 1, groups_total: 2 })) // retry 1
      .mockResolvedValueOnce(
        makeJob({
          id: 42,
          status: "succeeded",
          groups_done: 2,
          groups_total: 2,
          result: {
            questions: [{ client_id: "p1", level: 1, ordinal: 0, label: "RETRIED READ QUESTION" }],
            regions: []
          }
        })
      );

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());

    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });

    // Must NOT report "Auto-extract failed" — the job is running on the server.
    expect(toaster.error).not.toHaveBeenCalled();
    expect(screen.getByText(/Auto-extract is running/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeDisabled();

    // First poll retry recovers the running status for job 42.
    await act(async () => {
      jest.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/1 of 2 page group\(s\) done/i)).toBeInTheDocument());

    // Second poll sees succeeded and auto-imports the proposal without calling startTemplateExtraction again.
    await act(async () => {
      jest.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByDisplayValue("RETRIED READ QUESTION")).toBeInTheDocument());
    expect(mockStartTemplateExtraction).toHaveBeenCalledTimes(1);
    expect(mockFetchExtractionJob).toHaveBeenCalledWith(expect.anything(), 42);
  });

  it("Race 3b: a hung initial status read does not leave Auto-extract stuck loading once polling completes", async () => {
    jest.useFakeTimers();

    const hungInitialRead = deferred<ExtractionJob | null>(); // never resolves
    mockStartTemplateExtraction.mockResolvedValueOnce(42);
    mockFetchExtractionJob
      .mockImplementationOnce(() => hungInitialRead.promise)
      .mockResolvedValueOnce(
        makeJob({
          id: 42,
          status: "succeeded",
          groups_done: 2,
          groups_total: 2,
          result: {
            questions: [{ client_id: "p1", level: 1, ordinal: 0, label: "POLLED PAST HUNG START" }],
            regions: []
          }
        })
      );

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());

    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });

    await act(async () => {
      jest.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByDisplayValue("POLLED PAST HUNG START")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Auto-extract/i })).not.toHaveAttribute("data-loading");
  });

  it("Race 3c: an unreadable pending job expires into the stale recovery state after STALE_JOB_MS", async () => {
    jest.useFakeTimers();

    mockStartTemplateExtraction.mockResolvedValueOnce(42);
    mockFetchExtractionJob.mockResolvedValue(null);

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());

    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });
    expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeDisabled();

    // Advance past the ten-minute stale window so the next poll marks the pending job stale.
    await act(async () => {
      jest.advanceTimersByTime(STALE_JOB_MS + 2000);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByText(/Could not check Auto-extract status/i)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled();

    // Once expired, polling must stop instead of continuing every 2s until unmount.
    const callsAtExpiry = mockFetchExtractionJob.mock.calls.length;
    await act(async () => {
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(mockFetchExtractionJob).toHaveBeenCalledTimes(callsAtExpiry);

    // One-shot "Check status again" recovers a finished run as an explicit offer without paying for a new run.
    mockFetchExtractionJob.mockResolvedValueOnce(
      makeJob({
        id: 42,
        status: "succeeded",
        groups_done: 2,
        groups_total: 2,
        result: { questions: [{ client_id: "p1", level: 1, ordinal: 0, label: "RECOVERED AFTER OUTAGE" }], regions: [] }
      })
    );
    await act(async () => {
      screen.getByRole("button", { name: /Check status again/i }).click();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /Import proposed structure/i })).toBeEnabled());
    expect(mockStartTemplateExtraction).toHaveBeenCalledTimes(1);
  });

  it("Race 3d: a delayed mount lookup resolving while startTemplateExtraction is pending does not restore an obsolete recovered banner", async () => {
    const delayedMountLookup = deferred<ExtractionJob | null>();
    const pendingEnqueue = deferred<number>();
    mockLatestExtractionJob.mockImplementationOnce(() => delayedMountLookup.promise);
    mockStartTemplateExtraction.mockImplementationOnce(() => pendingEnqueue.promise);
    mockFetchExtractionJob.mockResolvedValueOnce(makeJob({ id: 42, status: "running" }));

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());

    // Start Auto-extract; the enqueue RPC is still pending.
    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });

    // Now the delayed mount lookup resolves with an older succeeded run.
    await act(async () => {
      delayedMountLookup.resolve(
        makeJob({
          id: 7,
          status: "succeeded",
          result: { questions: [{ client_id: "old", level: 1, ordinal: 0, label: "OLD RUN" }], regions: [] }
        })
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: /Import proposed structure/i })).not.toBeInTheDocument();

    // Now startTemplateExtraction resolves with the new run 42.
    await act(async () => {
      pendingEnqueue.resolve(42);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByText(/Auto-extract is running/i)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Import proposed structure/i })).not.toBeInTheDocument();
  });

  it("Race 3e: hanging status reads still expire pending jobs after STALE_JOB_MS", async () => {
    jest.useFakeTimers();

    mockStartTemplateExtraction.mockResolvedValueOnce(42);
    mockFetchExtractionJob.mockImplementation(() => new Promise(() => {})); // every status read hangs forever

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled());

    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });
    expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeDisabled();

    await act(async () => {
      jest.advanceTimersByTime(STALE_JOB_MS + 2000);
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByText(/Could not check Auto-extract status/i)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Auto-extract/i })).toBeEnabled();

    // Verify hanging reads stop firing new polls once the pending job has expired.
    const callsAtExpiry = mockFetchExtractionJob.mock.calls.length;
    await act(async () => {
      jest.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(mockFetchExtractionJob).toHaveBeenCalledTimes(callsAtExpiry);
  });

  it("Race 3f: a failed enqueue preserves an existing recovered proposal so the instructor does not lose access to it", async () => {
    mockLatestExtractionJob.mockResolvedValueOnce(
      makeJob({
        id: 7,
        status: "succeeded",
        result: { questions: [{ client_id: "old", level: 1, ordinal: 0, label: "EXISTING PROPOSAL" }], regions: [] }
      })
    );
    mockStartTemplateExtraction.mockRejectedValueOnce(new Error("enqueue failed"));

    render(
      <ChakraProvider value={defaultSystem}>
        <RegionEditor examId={3} assignmentId={9} gradingRubricId={null} />
      </ChakraProvider>
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Import proposed structure/i })).toBeEnabled());

    await act(async () => {
      screen.getByRole("button", { name: /Auto-extract/i }).click();
    });

    await waitFor(() =>
      expect(toaster.error).toHaveBeenCalledWith(expect.objectContaining({ title: "Auto-extract failed" }))
    );
    expect(screen.getByRole("button", { name: /Import proposed structure/i })).toBeEnabled();
  });
});
