/**
 * QA F-3: MatchReview warns before confirming when a student already has an active submission
 * for the assignment, so staff can Skip or pick another student before Create refuses the batch.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

type Op = [string, ...unknown[]];
type Result = { data?: unknown; error?: { message: string } | null };
const mockWrites: Op[][] = [];
let mockRows: Record<string, unknown>[] = [];
let mockActiveSubmissions: Array<{ id: number; profile_id: string | null }> = [];
let mockSubmissionsError: { message: string } | null = null;
const mockToastError = jest.fn();

function mockChain(table: string) {
  const ops: Op[] = [];
  const chain: Record<string, unknown> = {};
  for (const method of [
    "select",
    "eq",
    "in",
    "is",
    "order",
    "not",
    "maybeSingle",
    "update",
    "single",
    "limit",
    "range"
  ]) {
    chain[method] = (...args: unknown[]) => {
      ops.push([method, ...args]);
      return chain;
    };
  }
  chain.then = (resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) => {
    let result: Promise<Result>;
    if (ops.some(([m]) => m === "update")) {
      mockWrites.push(ops);
      const updateOp = ops.find(([m]) => m === "update");
      const idOp = ops.find(([m, col]) => m === "eq" && col === "id");
      if (updateOp && idOp) {
        const patch = updateOp[1] as Record<string, unknown>;
        mockRows = mockRows.map((r) => (r.id === idOp[2] ? { ...r, ...patch } : r));
      }
      result = Promise.resolve({ data: [{ id: idOp?.[2] ?? 1 }], error: null });
    } else if (table === "user_roles") {
      result = Promise.resolve({
        data: [
          { private_profile_id: "p5", profiles: { name: "QA F Student 5" } },
          { private_profile_id: "p6", profiles: { name: "QA F Student 6" } }
        ],
        error: null
      });
    } else if (table === "submissions") {
      if (mockSubmissionsError) {
        result = Promise.resolve({ data: null, error: mockSubmissionsError });
      } else if (ops.some(([m]) => m === "maybeSingle")) {
        const idOp = ops.find(([m, col]) => m === "eq" && col === "id");
        const profileOp = ops.find(([m, col]) => m === "eq" && col === "profile_id");
        const found = mockActiveSubmissions.find(
          (s) => s.id === idOp?.[2] && (!profileOp || s.profile_id === profileOp[2])
        );
        result = Promise.resolve({ data: found ?? null, error: null });
      } else {
        const rangeOp = ops.find(([m]) => m === "range");
        if (rangeOp) {
          const from = rangeOp[1] as number;
          const to = rangeOp[2] as number;
          result = Promise.resolve({ data: mockActiveSubmissions.slice(from, to + 1), error: null });
        } else {
          result = Promise.resolve({ data: mockActiveSubmissions, error: null });
        }
      }
    } else {
      result = Promise.resolve({ data: mockRows, error: null });
    }
    return result.then(resolve, reject);
  };
  return chain;
}

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ from: (table: string) => mockChain(table), rpc: jest.fn() })
}));
jest.mock("@/components/ui/toaster", () => ({
  toaster: { success: jest.fn(), error: (...a: unknown[]) => mockToastError(...a) }
}));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));

import MatchReview from "@/app/course/[course_id]/manage/assignments/[assignment_id]/exam/MatchReview";

const wrap = (ui: React.ReactElement) => <ChakraProvider value={defaultSystem}>{ui}</ChakraProvider>;

function row(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    exam_id: 16,
    exam_index: id - 1,
    detected_name: "QA F Student 5",
    detected_sis_id: null,
    matched_profile_id: "p5",
    match_confidence: 1,
    match_status: "suggested",
    submission_id: null,
    finalized_at: null,
    ...overrides
  };
}

beforeEach(() => {
  mockWrites.length = 0;
  mockToastError.mockReset();
  mockSubmissionsError = null;
  mockRows = [
    row(1, { detected_name: "QA F Student 5", matched_profile_id: "p5" }),
    row(2, { detected_name: "QA F Student 6", matched_profile_id: "p6" })
  ];
  mockActiveSubmissions = [{ id: 2085, profile_id: "p5" }];
});

test("shows inline warning and prompts with Skip option when confirming a student who already has an active submission", async () => {
  render(
    wrap(<MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="review" onBatchChanged={jest.fn()} />)
  );

  // Immediately visible inline warning for Student 5 before clicking Confirm.
  expect(await screen.findByText("Already has submission #2085")).toBeInTheDocument();

  // Clicking Confirm on Student 5 opens the warning alert instead of silently confirming.
  const confirmButtons = screen.getAllByRole("button", { name: "Confirm" });
  fireEvent.click(confirmButtons[0]);

  const prompt = await screen.findByRole("alert");
  expect(prompt).toHaveTextContent(/QA F Student 5 already has an active submission \(#2085\)/);
  const buttons = within(prompt).getAllByRole("button");
  expect(buttons.map((b) => b.textContent)).toEqual(["Cancel", "Skip", "Confirm anyway"]);
  expect(document.activeElement).toBe(buttons[0]);
  expect(mockWrites).toHaveLength(0);

  // Skipping straight from the warning resolves the conflict and clears the badge.
  await act(async () => fireEvent.click(within(prompt).getByRole("button", { name: "Skip" })));
  await waitFor(() => expect(mockWrites).toHaveLength(1));
  expect(mockWrites[0]).toEqual(
    expect.arrayContaining([
      ["update", { match_status: "skipped" }],
      ["eq", "id", 1]
    ])
  );
  await waitFor(() => expect(screen.queryByText("Already has submission #2085")).not.toBeInTheDocument());
});

test("confirming anyway shows a top-level warning banner before Create", async () => {
  render(
    wrap(<MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="review" onBatchChanged={jest.fn()} />)
  );

  await screen.findByText("Already has submission #2085");
  fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]);
  const prompt = await screen.findByRole("alert");
  await act(async () => fireEvent.click(within(prompt).getByRole("button", { name: "Confirm anyway" })));

  await waitFor(() =>
    expect(
      screen.getByText(/Exam #1 is confirmed for a student who already has an active submission for this assignment/i)
    ).toBeInTheDocument()
  );
});

test("students without an existing submission confirm in one click, and a row's own submission is not flagged", async () => {
  mockRows = [
    row(1, {
      detected_name: "QA F Student 5",
      matched_profile_id: "p5",
      match_status: "confirmed",
      submission_id: 2085,
      finalized_at: "2026-12-03T00:00:00Z"
    }),
    row(2, { detected_name: "QA F Student 6", matched_profile_id: "p6", match_status: "suggested" })
  ];
  render(
    wrap(<MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="review" onBatchChanged={jest.fn()} />)
  );

  await screen.findByText("QA F Student 6", { selector: "p" });
  expect(screen.queryByText(/Already has submission/)).not.toBeInTheDocument();

  // Wait for roster so names match cleanly without a name-mismatch prompt.
  await waitFor(() => expect(screen.queryByText(/Selected:/)).toBeNull());
  const confirmButtons = screen.getAllByRole("button", { name: "Confirm" });
  await act(async () => fireEvent.click(confirmButtons[1]));
  await waitFor(() => expect(mockWrites).toHaveLength(1));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("Skip inside a stale duplicate prompt refuses to skip if the row's matched student changed underneath", async () => {
  render(
    wrap(<MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="review" onBatchChanged={jest.fn()} />)
  );

  await screen.findByText("Already has submission #2085");
  fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]);
  const prompt = await screen.findByRole("alert");

  // Another reviewer changes row 1 to Student 6 and the instructor refreshes while the prompt is open.
  mockRows = [row(1, { detected_name: "QA F Student 5", matched_profile_id: "p6" })];
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));

  // Clicking Skip from the stale Student 5 prompt must NOT skip the new Student 6 match.
  await act(async () => fireEvent.click(within(prompt).getByRole("button", { name: "Skip" })));
  expect(mockWrites).toHaveLength(0);
  expect(mockToastError).toHaveBeenCalledWith({
    title: "This exam changed before it was skipped. Check it again."
  });
});

test("updates duplicate warnings incrementally when a shared active-submission snapshot updates mid-finalization", async () => {
  const props = { batchId: 13, classId: 156, assignmentId: 110, batchStatus: "review", onBatchChanged: jest.fn() };
  const { rerender } = render(
    wrap(<MatchReview {...props} sharedActiveSubmissions={new Map()} onReloadActiveSubmissions={jest.fn()} />)
  );

  await screen.findByText("QA F Student 5", { selector: "p" });
  expect(screen.queryByText(/Already has submission/)).not.toBeInTheDocument();

  // Sibling batch creates submission #2085 while still finalizing; parent pushes updated snapshot.
  rerender(
    wrap(
      <MatchReview {...props} sharedActiveSubmissions={new Map([["p5", 2085]])} onReloadActiveSubmissions={jest.fn()} />
    )
  );

  expect(await screen.findByText("Already has submission #2085")).toBeInTheDocument();
});

test("suppresses actionable duplicate warnings on completed batches and shows Retry guidance on errored batches", async () => {
  mockRows = [row(1, { detected_name: "QA F Student 5", matched_profile_id: "p5", match_status: "suggested" })];
  const { rerender } = render(
    wrap(
      <MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="completed" onBatchChanged={jest.fn()} />
    )
  );
  await screen.findByText("QA F Student 5", { selector: "p" });
  expect(screen.queryByText(/Already has submission/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Skip this row/)).not.toBeInTheDocument();

  // Errored batch with a confirmed duplicate shows read-only Retry guidance instead of Skip/pick.
  mockRows = [row(1, { detected_name: "QA F Student 5", matched_profile_id: "p5", match_status: "confirmed" })];
  rerender(
    wrap(<MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="error" onBatchChanged={jest.fn()} />)
  );
  expect(await screen.findByText("Already has submission #2085")).toBeInTheDocument();
  expect(screen.getByText(/Retry processing to skip or change this student/)).toBeInTheDocument();
  expect(screen.queryByText(/Skip this row/)).not.toBeInTheDocument();
});

test("surfaces a failed active-submission lookup and retries automatically until it succeeds", async () => {
  jest.useFakeTimers();
  try {
    mockSubmissionsError = { message: "submissions timeout" };
    render(
      wrap(
        <MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="review" onBatchChanged={jest.fn()} />
      )
    );

    expect(await screen.findByText(/Couldn.t check existing submissions \(submissions timeout\)/)).toBeInTheDocument();

    mockSubmissionsError = null;
    await act(async () => jest.advanceTimersByTime(4000));
    expect(await screen.findByText("Already has submission #2085")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn.t check existing submissions/)).not.toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

test("paginates active submissions past the 1,000-row PostgREST limit", async () => {
  mockActiveSubmissions = Array.from({ length: 1005 }, (_, i) => ({
    id: 1000 + i,
    profile_id: i === 1004 ? "p5" : `other-${i}`
  }));
  render(
    wrap(<MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="review" onBatchChanged={jest.fn()} />)
  );

  expect(await screen.findByText("Already has submission #2004")).toBeInTheDocument();
});

test("Confirm stays disabled until the initial active-submission check settles, and Skip refuses if the duplicate disappeared", async () => {
  const props = { batchId: 13, classId: 156, assignmentId: 110, batchStatus: "review", onBatchChanged: jest.fn() };
  const { rerender } = render(
    wrap(
      <MatchReview
        {...props}
        sharedActiveSubmissions={new Map()}
        sharedActiveSubmissionsReady={false}
        onReloadActiveSubmissions={jest.fn()}
      />
    )
  );
  await screen.findByText("QA F Student 5", { selector: "p" });
  expect(screen.getAllByRole("button", { name: "Confirm" })[0]).toBeDisabled();

  // First snapshot settles with Student 5 having #2085.
  rerender(
    wrap(
      <MatchReview
        {...props}
        sharedActiveSubmissions={new Map([["p5", 2085]])}
        sharedActiveSubmissionsReady={true}
        onReloadActiveSubmissions={jest.fn()}
      />
    )
  );
  expect(screen.getAllByRole("button", { name: "Confirm" })[0]).toBeEnabled();
  fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]);
  const prompt = await screen.findByRole("alert");

  // Earlier submission #2085 is removed while the duplicate prompt is open.
  rerender(
    wrap(
      <MatchReview
        {...props}
        sharedActiveSubmissions={new Map()}
        sharedActiveSubmissionsReady={true}
        onReloadActiveSubmissions={jest.fn()}
      />
    )
  );

  // Clicking Skip in the stale duplicate prompt refuses to skip the now-valid exam.
  await act(async () => fireEvent.click(within(prompt).getByRole("button", { name: "Skip" })));
  expect(mockWrites).toHaveLength(0);
  expect(mockToastError).toHaveBeenCalledWith({
    title: "This exam changed before it was skipped. Check it again."
  });
});

test("Confirm anyway inside a stale duplicate prompt refuses to confirm a different student who needs no warning", async () => {
  render(
    wrap(<MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="review" onBatchChanged={jest.fn()} />)
  );

  await screen.findByText("Already has submission #2085");
  fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]);
  const prompt = await screen.findByRole("alert");

  // Row 1 changes underneath to Student 6 (whose name matches and who has no existing submission).
  mockRows = [row(1, { detected_name: "QA F Student 6", matched_profile_id: "p6" })];
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));

  // Clicking "Confirm anyway" from the stale Student 5 prompt must NOT silently confirm Student 6.
  await act(async () => fireEvent.click(within(prompt).getByRole("button", { name: "Confirm anyway" })));
  expect(mockWrites).toHaveLength(0);
  expect(mockToastError).toHaveBeenCalledWith({
    title: "This exam's match changed. Check it again before confirming."
  });
});

test("Skip from the duplicate prompt re-verifies against the DB and refuses if the earlier submission was removed", async () => {
  render(
    wrap(<MatchReview batchId={13} classId={156} assignmentId={110} batchStatus="review" onBatchChanged={jest.fn()} />)
  );

  await screen.findByText("Already has submission #2085");
  fireEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0]);
  const prompt = await screen.findByRole("alert");

  // Earlier submission #2085 is removed in the DB before the next poll runs (cached state still shows it).
  mockActiveSubmissions = [];
  await act(async () => fireEvent.click(within(prompt).getByRole("button", { name: "Skip" })));

  expect(mockWrites).toHaveLength(0);
  expect(mockToastError).toHaveBeenCalledWith({
    title: "This exam changed before it was skipped. Check it again."
  });
});
