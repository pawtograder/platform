/**
 * The late-commit regrade review page (regrade-late-commits/page.tsx) and its helpers in
 * lib/deadlineRegrade.ts: what Promote says it replaces, the acknowledgement it sends, a newer
 * submission, a failed preview's reason and link, a superseded review, and "Grade all ungraded".
 */
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import type { DeadlineRegradeBatch, DeadlineRegradeCandidate, RegradeComparison } from "@/lib/deadlineRegrade";

const mockToasterCreate = jest.fn();
const mockToasterError = jest.fn();
jest.mock("@/components/ui/toaster", () => ({
  toaster: {
    create: (...args: unknown[]) => mockToasterCreate(...args),
    error: (...args: unknown[]) => mockToasterError(...args)
  },
  Toaster: () => null
}));

let mockSearch = "batch=7";
jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "5", assignment_id: "9" }),
  useSearchParams: () => new URLSearchParams(mockSearch),
  useRouter: () => ({ push: jest.fn() })
}));
jest.mock("@/hooks/useClassProfiles", () => ({ useIsInstructor: () => true }));
jest.mock("@/hooks/useStaffErrorRole", () => ({ useStaffErrorRole: () => "instructor" }));
jest.mock("@/lib/TimeZoneProvider", () => ({ useTimeZone: () => ({ timeZone: "America/New_York" }) }));
let mockArchivedGroups: { id: number }[] | null = [];
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        in: () =>
          Object.assign(Promise.resolve({ data: [], error: null }), {
            // The page's read of which groups are archived. It fails while there is no list.
            not: () =>
              Promise.resolve({ data: mockArchivedGroups, error: mockArchivedGroups ? null : { message: "offline" } })
          })
      })
    })
  })
}));

const mockApply = jest.fn();
const mockStage = jest.fn();
const mockCancel = jest.fn();
const mockFetchBatch = jest.fn();
const mockFetchOpenBatch = jest.fn();
const mockFetchCandidates = jest.fn();
const mockFetchComparisons = jest.fn();
const mockSkip = jest.fn();
jest.mock("@/lib/deadlineRegrade", () => ({
  ...jest.requireActual("@/lib/deadlineRegrade"),
  applyDeadlineRegrade: (...args: unknown[]) => mockApply(...args),
  stageCandidate: (...args: unknown[]) => mockStage(...args),
  cancelRegradePreview: (...args: unknown[]) => mockCancel(...args),
  fetchRegradeBatchById: (...args: unknown[]) => mockFetchBatch(...args),
  fetchOpenRegradeBatch: (...args: unknown[]) => mockFetchOpenBatch(...args),
  fetchRegradeCandidates: (...args: unknown[]) => mockFetchCandidates(...args),
  fetchRegradeComparisons: (...args: unknown[]) => mockFetchComparisons(...args),
  skipDeadlineRegrade: (...args: unknown[]) => mockSkip(...args),
  dismissDeadlineRegradeBatch: jest.fn()
}));

const lib = jest.requireActual("@/lib/deadlineRegrade") as typeof import("@/lib/deadlineRegrade");
const RegradeLateCommitsPage =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("@/app/course/[course_id]/manage/assignments/[assignment_id]/regrade-late-commits/page")
    .default as React.ComponentType;

function batch(overrides: Partial<DeadlineRegradeBatch> = {}): DeadlineRegradeBatch {
  return {
    id: 7,
    class_id: 5,
    assignment_id: 9,
    created_by: null,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    old_due_date: "2026-12-19T00:00:00Z",
    new_due_date: "2026-12-19T00:00:00Z",
    old_minutes_due_after_lab: null,
    status: "open",
    ...overrides
  } as DeadlineRegradeBatch;
}

function candidate(id: number, overrides: Partial<DeadlineRegradeCandidate> = {}): DeadlineRegradeCandidate {
  return {
    id,
    batch_id: 7,
    class_id: 5,
    assignment_id: 9,
    profile_id: `profile-${id}`,
    assignment_group_id: null,
    repository_id: 100 + id,
    repository: `org/repo-${id}`,
    sha: `abcdef${id}000000`,
    commit_message: "late fix",
    commit_date: "2026-12-19T01:00:00Z",
    pushed_at: "2026-12-19T01:00:00Z",
    current_submission_id: 500 + id,
    current_score: 85,
    staged_submission_id: 600 + id,
    staged_score: 90,
    staged_status: "graded",
    staged_triggered_at: null,
    staged_started_at: null,
    staged_error: null,
    staged_run_url: null,
    preview_in_flight: false,
    reservation_generation: 3,
    decision: "pending",
    window_start: "2026-12-19T00:00:00Z",
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides
  } as DeadlineRegradeCandidate;
}

function comparison(candidateId: number, overrides: Partial<RegradeComparison> = {}): RegradeComparison {
  return {
    candidate_id: candidateId,
    current_submission_id: 500 + candidateId,
    current_score: 95,
    current_autograder_score: 85,
    current_released: true,
    current_completed: true,
    current_hand_points: 10,
    current_comment_count: 1,
    current_pushed_at: "2026-12-18T23:00:00Z",
    current_student_tweak_count: 0,
    current_state: `state-${candidateId}`,
    staged_submission_id: 600 + candidateId,
    staged_score: 90,
    needs_acknowledgement: true,
    newer_than_candidate: false,
    ...overrides
  };
}

function setRows(rows: DeadlineRegradeCandidate[], cmps: RegradeComparison[], b = batch()) {
  mockFetchBatch.mockResolvedValue(b);
  mockFetchCandidates.mockResolvedValue(rows);
  mockFetchComparisons.mockResolvedValue(new Map(cmps.map((c) => [c.candidate_id, c])));
}

function renderPage() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <RegradeLateCommitsPage />
    </ChakraProvider>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSearch = "batch=7";
  mockArchivedGroups = [];
  mockFetchOpenBatch.mockResolvedValue(null);
});

describe("deadline regrade helpers", () => {
  it("describes the grade Promote replaces", () => {
    expect(lib.describeReplacedGrade(comparison(1, { current_comment_count: 0 }))).toBe(
      "95, released, includes 10 hand-graded points, becomes 90, unreleased"
    );
    expect(
      lib.describeReplacedGrade(
        comparison(1, {
          current_score: 40,
          current_released: false,
          current_completed: false,
          current_hand_points: 0,
          current_comment_count: 2,
          staged_score: null
        })
      )
    ).toBe("40, not released, 2 grading comments, becomes no score, unreleased");
    expect(
      lib.describeReplacedGrade(
        comparison(1, {
          current_score: 75,
          current_released: false,
          current_completed: false,
          current_hand_points: 5,
          current_comment_count: 0,
          current_student_tweak_count: 1
        })
      )
    ).toBe(
      "75, not released, includes 5 hand-graded points (counting 1 individual adjustment for group members), becomes 90, unreleased"
    );
    // Adjustments that add up to nothing still change the members' lines.
    expect(
      lib.describeReplacedGrade(
        comparison(1, {
          current_score: 70,
          current_released: true,
          current_hand_points: 0,
          current_comment_count: 0,
          current_student_tweak_count: 2
        })
      )
    ).toBe("70, released, 2 individual adjustments for group members, becomes 90, unreleased");
  });

  it("tells a queued preview from a running one by the database's limits", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const base = { decision: "pending" as const, preview_in_flight: true };
    expect(
      lib.previewProgress({ ...base, staged_triggered_at: "2026-12-20T09:00:00Z", staged_started_at: null }, now)
    ).toBe("queued");
    expect(
      lib.previewProgress({ ...base, staged_triggered_at: "2026-12-19T11:00:00Z", staged_started_at: null }, now)
    ).toBe("idle");
    expect(
      lib.previewProgress(
        { ...base, staged_triggered_at: "2026-12-20T09:00:00Z", staged_started_at: "2026-12-20T11:45:00Z" },
        now
      )
    ).toBe("running");
    expect(
      lib.previewProgress(
        { ...base, staged_triggered_at: "2026-12-20T09:00:00Z", staged_started_at: "2026-12-20T11:00:00Z" },
        now
      )
    ).toBe("idle");
    expect(
      lib.previewProgress(
        { ...base, preview_in_flight: false, staged_triggered_at: null, staged_started_at: null },
        now
      )
    ).toBe("idle");
  });

  it("says why a preview still marked in flight no longer counts", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const base = { decision: "pending" as const, preview_in_flight: true };
    expect(
      lib.lostPreview(
        { ...base, staged_triggered_at: "2026-12-20T09:00:00Z", staged_started_at: "2026-12-20T11:00:00Z" },
        now
      )
    ).toBe("timed_out");
    expect(
      lib.lostPreview({ ...base, staged_triggered_at: "2026-12-19T11:00:00Z", staged_started_at: null }, now)
    ).toBe("never_started");
    // Still within its limits, finished, or decided: nothing is lost.
    expect(
      lib.lostPreview(
        { ...base, staged_triggered_at: "2026-12-20T09:00:00Z", staged_started_at: "2026-12-20T11:45:00Z" },
        now
      )
    ).toBeNull();
    expect(
      lib.lostPreview(
        { ...base, preview_in_flight: false, staged_triggered_at: "2026-12-19T11:00:00Z", staged_started_at: null },
        now
      )
    ).toBeNull();
    expect(
      lib.lostPreview(
        { ...base, decision: "skipped", staged_triggered_at: "2026-12-19T11:00:00Z", staged_started_at: null },
        now
      )
    ).toBeNull();
  });

  it("stages all rows, stopping at an error that would repeat for every row", async () => {
    const stage = jest.fn(async (n: number) => {
      if (n === 2) throw new Error("GitHub API secondary rate limit exceeded");
    });
    const summary = await lib.stageAll([1, 2, 3, 4], stage, (e) => (e as Error).message);
    expect(stage).toHaveBeenCalledTimes(2);
    expect(summary.started).toEqual([1]);
    expect(summary.failed).toEqual([{ item: 2, message: "GitHub API secondary rate limit exceeded" }]);
    expect(summary.stoppedBecause).toBe("GitHub API secondary rate limit exceeded");
    expect(summary.notAttempted).toEqual([3, 4]);
  });

  it("stops at once, without counting a failure, when the review was replaced", async () => {
    const stage = jest.fn(async (n: number) => {
      if (n === 2) {
        throw new Error(
          "Could not start a regrade preview: This regrade review was replaced or closed; open the current review to grade previews"
        );
      }
    });
    const summary = await lib.stageAll([1, 2, 3], stage, () => "Something went wrong");
    expect(stage).toHaveBeenCalledTimes(2);
    expect(summary.started).toEqual([1]);
    expect(summary.failed).toEqual([]);
    expect(summary.reviewReplaced).toBe(true);
    expect(summary.stoppedBecause).toBe(lib.REVIEW_REPLACED_MESSAGE);
    expect(summary.notAttempted).toEqual([2, 3]);
  });

  it("stops after three identical failures in a row, and keeps going past a one-off", async () => {
    const stage = jest.fn(async (n: number) => {
      if (n === 1) throw new Error("Commit has no grade.yml");
      if (n >= 3) throw new Error("Something unexpected");
    });
    const summary = await lib.stageAll([1, 2, 3, 4, 5, 6, 7], stage, (e) => (e as Error).message);
    expect(summary.started).toEqual([2]);
    expect(summary.failed.map((f) => f.item)).toEqual([1, 3, 4, 5]);
    expect(summary.notAttempted).toEqual([6, 7]);
  });
});

describe("regrade-late-commits page", () => {
  it("names what Promote replaces and sends the acknowledgement only after the instructor confirms", async () => {
    setRows([candidate(1)], [comparison(1)]);
    mockApply.mockResolvedValue({
      status: "applied",
      old_submission_id: 501,
      new_submission_id: 601,
      old_score: 95,
      new_score: 90,
      notified: 1
    });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Promote" }));
    expect(
      await screen.findByText(/95, released, includes 10 hand-graded points, 1 grading comment, becomes 90, unreleased/)
    ).toBeTruthy();
    expect(screen.getByText(/are not copied over/)).toBeTruthy();
    expect(mockApply).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Replace and promote" }));
    await waitFor(() => expect(mockApply).toHaveBeenCalledTimes(1));
    expect(mockApply.mock.calls[0][1]).toBe(1);
    expect(mockApply.mock.calls[0][2]).toMatchObject({
      current_submission_id: 501,
      current_score: 95,
      current_state: "state-1",
      staged_score: 90
    });
    expect(mockApply.mock.calls[0][3]).toEqual({ acknowledgeHandGrading: true });
    await waitFor(() =>
      expect(mockToasterCreate).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Promoted", description: expect.stringContaining("1 student was notified.") })
      )
    );
  });

  it("promotes an ungraded, unreleased submission without asking, and reports when nobody was notified", async () => {
    setRows(
      [candidate(1)],
      [
        comparison(1, {
          current_score: 85,
          current_released: false,
          current_completed: false,
          current_hand_points: 0,
          current_comment_count: 0,
          needs_acknowledgement: false
        })
      ]
    );
    mockApply.mockResolvedValue({ status: "applied", old_score: 85, new_score: 90, notified: 0 });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Promote" }));
    await waitFor(() => expect(mockApply).toHaveBeenCalledTimes(1));
    expect(mockApply.mock.calls[0][3]).toEqual({ acknowledgeHandGrading: false });
    await waitFor(() =>
      expect(mockToasterCreate).toHaveBeenCalledWith(
        expect.objectContaining({ description: expect.stringContaining("No enrolled student was notified.") })
      )
    );
  });

  it("shows when the current submission was pushed and blocks replacing a newer one", async () => {
    setRows([candidate(1)], [comparison(1, { newer_than_candidate: true, current_pushed_at: "2026-12-19T08:00:00Z" })]);
    renderPage();
    expect(await screen.findByText("newer than this commit")).toBeTruthy();
    expect(screen.getByText(/pushed Dec 19, 3:00 AM EST/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Promote" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a failed preview's reason and a link to its run", async () => {
    setRows(
      [
        candidate(1, {
          staged_status: "error",
          staged_submission_id: null,
          staged_error: 'The preview\'s grading workflow ended with "cancelled" before it reported a result.',
          staged_run_url: "https://github.com/org/repo-1/actions/runs/55"
        })
      ],
      [comparison(1, { staged_submission_id: null, staged_score: null })]
    );
    renderPage();
    expect(await screen.findByText(/ended with "cancelled"/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the workflow run" }).getAttribute("href")).toBe(
      "https://github.com/org/repo-1/actions/runs/55"
    );
  });

  it("keeps a graded preview's score and shows that grading it again failed", async () => {
    setRows(
      [
        candidate(1, {
          staged_error: 'The preview\'s grading workflow ended with "failure" before it reported a result.',
          staged_run_url: "https://github.com/org/repo-1/actions/runs/56"
        })
      ],
      [comparison(1)]
    );
    renderPage();
    expect(await screen.findByText("grading again failed")).toBeTruthy();
    expect(screen.getByText(/ended with "failure"/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "90" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the workflow run" }).getAttribute("href")).toBe(
      "https://github.com/org/repo-1/actions/runs/56"
    );
  });

  it("names a group member's individual adjustment in the confirmation", async () => {
    setRows(
      [candidate(1)],
      [
        comparison(1, {
          current_score: 75,
          current_released: false,
          current_completed: false,
          current_hand_points: 5,
          current_comment_count: 0,
          current_student_tweak_count: 1
        })
      ]
    );
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Promote" }));
    // The adjustment is part of the 5 hand-graded points, not more on top of them.
    expect(
      await screen.findByText(
        /75, not released, includes 5 hand-graded points \(counting 1 individual adjustment for group members\), becomes 90, unreleased/
      )
    ).toBeTruthy();
    expect(mockApply).not.toHaveBeenCalled();
  });

  it("says a queued preview is waiting for a runner", async () => {
    setRows(
      [
        candidate(1, {
          staged_status: "grading",
          staged_submission_id: null,
          preview_in_flight: true,
          staged_triggered_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
        })
      ],
      [comparison(1, { staged_submission_id: null, staged_score: null })]
    );
    renderPage();
    expect(await screen.findByText("waiting for a runner…")).toBeTruthy();
  });

  it("cancels a preview that is waiting for a runner, bound to the reservation it shows", async () => {
    const queued = candidate(1, {
      staged_status: "grading",
      staged_submission_id: null,
      preview_in_flight: true,
      reservation_generation: 41,
      staged_triggered_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
    });
    setRows([queued], [comparison(1, { staged_submission_id: null, staged_score: null })]);
    mockCancel.mockResolvedValue({ status: "cancelled" });
    renderPage();
    expect(await screen.findByText("waiting for a runner…")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Finish review" }) as HTMLButtonElement).disabled).toBe(true);
    // After the cancel the row is no longer in flight.
    mockFetchCandidates.mockResolvedValue([
      { ...queued, staged_status: "none", preview_in_flight: false, reservation_generation: 42 }
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel preview" }));
    await waitFor(() => expect(mockCancel).toHaveBeenCalledTimes(1));
    expect(mockCancel.mock.calls[0][1]).toMatchObject({ id: 1, reservation_generation: 41 });
    await waitFor(() =>
      expect(mockToasterCreate).toHaveBeenCalledWith(expect.objectContaining({ title: "Preview cancelled" }))
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel preview" })).toBeNull());
    expect((screen.getByRole("button", { name: "Finish review" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not report a cancel as failed when only the reload after it failed", async () => {
    const queued = candidate(1, {
      staged_status: "grading",
      staged_submission_id: null,
      preview_in_flight: true,
      staged_triggered_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
    });
    setRows([queued], [comparison(1, { staged_submission_id: null, staged_score: null })]);
    mockCancel.mockResolvedValue({ status: "cancelled" });
    renderPage();
    expect(await screen.findByText("waiting for a runner…")).toBeTruthy();
    mockFetchCandidates.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel preview" }));
    await waitFor(() =>
      expect(mockToasterCreate).toHaveBeenCalledWith(expect.objectContaining({ title: "Preview cancelled" }))
    );
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Cancel preview" }) as HTMLButtonElement).disabled).toBe(false)
    );
    expect(mockToasterError).not.toHaveBeenCalled();
  });

  it("says a cancel failed because the review was replaced, and reloads", async () => {
    const queued = candidate(1, {
      staged_status: "grading",
      staged_submission_id: null,
      preview_in_flight: true,
      staged_triggered_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
    });
    setRows([queued], [comparison(1, { staged_submission_id: null, staged_score: null })]);
    mockCancel.mockRejectedValue(new Error("This regrade review was replaced or closed; open the current review"));
    renderPage();
    expect(await screen.findByText("waiting for a runner…")).toBeTruthy();
    const loads = mockFetchCandidates.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Cancel preview" }));
    await waitFor(() =>
      expect(mockToasterError).toHaveBeenCalledWith({
        title: "Could not cancel the preview",
        description: lib.REVIEW_REPLACED_MESSAGE
      })
    );
    await waitFor(() => expect(mockFetchCandidates.mock.calls.length).toBeGreaterThan(loads));
  });

  it("does not report grading as failed to start when only the reload after it failed", async () => {
    setRows(
      [candidate(1, { staged_status: "none", staged_submission_id: null, staged_score: null })],
      [comparison(1, { staged_submission_id: null, staged_score: null })]
    );
    mockStage.mockResolvedValue(undefined);
    renderPage();
    const grade = await screen.findByRole("button", { name: "Grade" });
    mockFetchCandidates.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(grade);
    await waitFor(() =>
      expect(mockToasterCreate).toHaveBeenCalledWith(expect.objectContaining({ title: "Grading started" }))
    );
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Grade" }) as HTMLButtonElement).disabled).toBe(false)
    );
    expect(mockToasterError).not.toHaveBeenCalled();
  });

  it("does not report a promotion as failed when only the reload after it failed", async () => {
    setRows(
      [candidate(1)],
      [
        comparison(1, {
          current_score: 85,
          current_released: false,
          current_completed: false,
          current_hand_points: 0,
          current_comment_count: 0,
          needs_acknowledgement: false
        })
      ]
    );
    mockApply.mockResolvedValue({ status: "applied", old_score: 85, new_score: 90, notified: 1 });
    renderPage();
    const promote = await screen.findByRole("button", { name: "Promote" });
    mockFetchCandidates.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(promote);
    await waitFor(() => expect(mockToasterCreate).toHaveBeenCalledWith(expect.objectContaining({ title: "Promoted" })));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Promote" }) as HTMLButtonElement).disabled).toBe(false)
    );
    expect(mockToasterError).not.toHaveBeenCalled();
  });

  it("does not report a skip as failed when only the reload after it failed", async () => {
    setRows([candidate(1)], [comparison(1)]);
    mockSkip.mockResolvedValue(undefined);
    renderPage();
    const skip = await screen.findByRole("button", { name: "Skip" });
    const loads = mockFetchCandidates.mock.calls.length;
    mockFetchCandidates.mockRejectedValueOnce(new Error("Failed to fetch"));
    fireEvent.click(skip);
    await waitFor(() => expect(mockSkip).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockFetchCandidates.mock.calls.length).toBeGreaterThan(loads));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Skip" }) as HTMLButtonElement).disabled).toBe(false)
    );
    expect(mockToasterError).not.toHaveBeenCalled();
  });

  it("says a skip failed, and reloads", async () => {
    setRows([candidate(1)], [comparison(1)]);
    mockSkip.mockRejectedValue(new Error("This regrade review was replaced or closed; open the current review"));
    renderPage();
    const skip = await screen.findByRole("button", { name: "Skip" });
    const loads = mockFetchCandidates.mock.calls.length;
    fireEvent.click(skip);
    await waitFor(() =>
      expect(mockToasterError).toHaveBeenCalledWith(expect.objectContaining({ title: "Could not skip" }))
    );
    await waitFor(() => expect(mockFetchCandidates.mock.calls.length).toBeGreaterThan(loads));
  });

  it("says when a preview run timed out or never started, and offers grading it again", async () => {
    const lostRow = { staged_status: "grading" as const, staged_submission_id: null, preview_in_flight: true };
    setRows(
      [
        candidate(1, {
          ...lostRow,
          staged_triggered_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
          staged_started_at: null
        }),
        candidate(2, {
          ...lostRow,
          staged_triggered_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
          staged_started_at: new Date(Date.now() - 45 * 60 * 1000).toISOString()
        })
      ],
      [1, 2].map((id) => comparison(id, { staged_submission_id: null, staged_score: null }))
    );
    renderPage();
    expect(await screen.findByText("preview run never started")).toBeTruthy();
    expect(screen.getByText("preview run timed out")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Retry grading" })).toHaveLength(2);
    expect((screen.getByRole("button", { name: "Finish review" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("offers no cancel once a preview's run has started", async () => {
    setRows(
      [
        candidate(1, {
          staged_status: "grading",
          staged_submission_id: null,
          preview_in_flight: true,
          staged_triggered_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          staged_started_at: new Date(Date.now() - 5 * 60 * 1000).toISOString()
        })
      ],
      [comparison(1, { staged_submission_id: null, staged_score: null })]
    );
    renderPage();
    expect(await screen.findByText("grading…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel preview" })).toBeNull();
  });

  it("notices on its next poll that a newer deadline change replaced the review", async () => {
    jest.useFakeTimers();
    try {
      setRows([candidate(1)], [comparison(1)]);
      renderPage();
      expect(await screen.findByRole("button", { name: "Promote" })).toBeTruthy();
      mockFetchBatch.mockResolvedValue(batch({ status: "superseded" }));
      mockFetchOpenBatch.mockResolvedValue(batch({ id: 8 }));
      await act(async () => {
        jest.advanceTimersByTime(30000);
      });
      expect(await screen.findByText(/A later deadline change replaced this review/)).toBeTruthy();
      expect(screen.getByRole("link", { name: "Open the current review" }).getAttribute("href")).toBe(
        "/course/5/manage/assignments/9/regrade-late-commits?batch=8"
      );
      expect(screen.queryByRole("button", { name: "Promote" })).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("notices on its next poll that a group was archived, and offers no grading or promotion for it", async () => {
    jest.useFakeTimers();
    try {
      const ungraded = { staged_status: "none" as const, staged_submission_id: null, staged_score: null };
      const group = { profile_id: null, assignment_group_id: 70 };
      setRows(
        [candidate(1, group), candidate(2, { ...group, ...ungraded }), candidate(3, ungraded)],
        [comparison(1), ...[2, 3].map((id) => comparison(id, { staged_submission_id: null, staged_score: null }))]
      );
      mockStage.mockResolvedValue(undefined);
      renderPage();
      const disabled = (name: string) =>
        screen.getAllByRole("button", { name }).map((button) => (button as HTMLButtonElement).disabled);
      await screen.findByRole("button", { name: "Promote" });
      expect([disabled("Promote"), disabled("Grade")]).toEqual([[false], [false, false]]);

      mockArchivedGroups = [{ id: 70 }];
      await act(async () => {
        jest.advanceTimersByTime(30000);
      });
      await waitFor(() => expect(disabled("Promote")).toEqual([true]));
      expect(disabled("Grade")).toEqual([true, false]);
      expect(screen.getByRole("button", { name: "Promote" }).title).toBe("Archived groups' submissions are frozen");
      expect(screen.getAllByText("Group 70 (archived)")).toHaveLength(2);

      fireEvent.click(screen.getByRole("button", { name: "Grade all ungraded" }));
      await waitFor(() => expect(mockToasterCreate).toHaveBeenCalledTimes(1));
      expect(mockStage.mock.calls.map((call) => (call[1] as DeadlineRegradeCandidate).id)).toEqual([3]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("offers no grading or promotion for a group until it is known not to be archived", async () => {
    jest.useFakeTimers();
    try {
      const ungraded = { staged_status: "none" as const, staged_submission_id: null, staged_score: null };
      const failed = { ...ungraded, staged_status: "error" as const };
      const group = { profile_id: null, assignment_group_id: 70 };
      setRows(
        [candidate(1, group), candidate(2, { ...group, ...ungraded }), candidate(3, { ...group, ...failed })].concat(
          candidate(4, ungraded)
        ),
        [comparison(1), ...[2, 3, 4].map((id) => comparison(id, { staged_submission_id: null, staged_score: null }))]
      );
      mockStage.mockResolvedValue(undefined);
      mockArchivedGroups = null;
      renderPage();
      const disabled = (name: string) =>
        screen.getAllByRole("button", { name }).map((button) => (button as HTMLButtonElement).disabled);
      await screen.findByRole("button", { name: "Promote" });
      expect([disabled("Promote"), disabled("Grade"), disabled("Retry grading")]).toEqual([
        [true],
        [true, false],
        [true]
      ]);
      expect(screen.getByRole("button", { name: "Promote" }).title).toContain("Could not check");
      fireEvent.click(screen.getByRole("button", { name: "Grade all ungraded" }));
      await waitFor(() => expect(mockToasterCreate).toHaveBeenCalledTimes(1));
      expect(mockStage.mock.calls.map((call) => (call[1] as DeadlineRegradeCandidate).id)).toEqual([4]);

      mockArchivedGroups = [];
      await act(async () => {
        jest.advanceTimersByTime(30000);
      });
      await waitFor(() => expect(disabled("Promote")).toEqual([false]));
      expect([disabled("Grade"), disabled("Retry grading")]).toEqual([[false, false], [false]]);

      // A later check that fails keeps the last answer.
      mockArchivedGroups = null;
      await act(async () => {
        jest.advanceTimersByTime(30000);
      });
      expect(disabled("Promote")).toEqual([false]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("closes an open Promote confirmation when a poll finds that its group was archived", async () => {
    jest.useFakeTimers();
    try {
      setRows([candidate(1, { profile_id: null, assignment_group_id: 70 })], [comparison(1)]);
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Promote" }));
      await screen.findByRole("button", { name: "Replace and promote" });

      mockArchivedGroups = [{ id: 70 }];
      await act(async () => {
        jest.advanceTimersByTime(30000);
      });
      await waitFor(() => expect(screen.queryByRole("button", { name: "Replace and promote" })).toBeNull());
      expect(mockToasterCreate).toHaveBeenCalledWith(expect.objectContaining({ title: "Nothing was promoted" }));
      expect(mockApply).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("Grade all ungraded stops at a repeating error and shows one summary", async () => {
    const ungraded = { staged_status: "none" as const, staged_submission_id: null, staged_score: null };
    setRows(
      [candidate(1, ungraded), candidate(2, ungraded), candidate(3, ungraded)],
      [1, 2, 3].map((id) => comparison(id, { staged_submission_id: null, staged_score: null }))
    );
    mockStage.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("The GitHub App is not installed"));
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Grade all ungraded" }));
    await waitFor(() => expect(mockToasterCreate).toHaveBeenCalledTimes(1));
    expect(mockStage).toHaveBeenCalledTimes(2);
    const toast = mockToasterCreate.mock.calls[0][0] as { title: string; description: string };
    expect(toast.title).toBe("Some previews did not start");
    expect(toast.description).toContain("Started 1 of 3.");
    expect(toast.description).toContain("Stopped with 1 not tried");
    expect(mockToasterError).not.toHaveBeenCalled();
  });

  it("Grade all ungraded stops at once when the review was replaced, and says so", async () => {
    const ungraded = { staged_status: "none" as const, staged_submission_id: null, staged_score: null };
    setRows(
      [candidate(1, ungraded), candidate(2, ungraded), candidate(3, ungraded)],
      [1, 2, 3].map((id) => comparison(id, { staged_submission_id: null, staged_score: null }))
    );
    mockStage.mockRejectedValueOnce(
      new Error("This regrade review was replaced or closed; open the current review to grade previews")
    );
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Grade all ungraded" }));
    await waitFor(() => expect(mockToasterCreate).toHaveBeenCalledTimes(1));
    expect(mockStage).toHaveBeenCalledTimes(1);
    expect(mockStage.mock.calls[0][1]).toMatchObject({ batch_id: 7 });
    const toast = mockToasterCreate.mock.calls[0][0] as { title: string; description: string };
    expect(toast.title).toBe("Grading stopped");
    expect(toast.description).toContain("Started 0 of 3.");
    expect(toast.description).toContain("Stopped with 3 not tried.");
    expect(toast.description).toContain(lib.REVIEW_REPLACED_MESSAGE);
  });
});
