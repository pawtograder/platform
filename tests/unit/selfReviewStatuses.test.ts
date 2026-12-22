import { act, renderHook, waitFor } from "@testing-library/react";

const rpc = jest.fn();
const listeners: Array<() => void> = [];
// One controller object, as the real course controller is stable across renders.
const mockController = {
  classRealTimeController: {
    subscribeToTable: (_table: string, cb: () => void) => {
      listeners.push(cb);
      return () => {};
    }
  }
};
jest.mock("@/hooks/useCourseController", () => ({ useCourseController: () => mockController }));
jest.mock("@/utils/supabase/client", () => ({ createClient: () => ({ rpc }) }));

import {
  parseSelfReviewStatuses,
  SELF_REVIEW_MAX_AGE_MS,
  selfReviewBulkActionAllowed,
  selfReviewFilterBlocksBulkActions,
  selfReviewStatusLabel,
  useSelfReviewStatuses
} from "@/hooks/useSelfReviewStatuses";

describe("parseSelfReviewStatuses", () => {
  it("reads the RPC's { profile id: status } object", () => {
    const byStudent = parseSelfReviewStatuses({ a: "Completed", b: "Late", c: "In Progress", d: "Pending" });
    expect(Object.fromEntries(byStudent)).toEqual({ a: "Completed", b: "Late", c: "In Progress", d: "Pending" });
  });

  it("keeps every entry of a roster over PostgREST's 1,000-row limit", () => {
    const data = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`student-${i}`, "Pending"]));
    expect(parseSelfReviewStatuses(data).size).toBe(1500);
  });

  it("drops unknown values and ignores anything that is not an object", () => {
    expect(Object.fromEntries(parseSelfReviewStatuses({ a: "Done", b: 3, c: "Late" }))).toEqual({ c: "Late" });
    expect(parseSelfReviewStatuses(null).size).toBe(0);
    expect(parseSelfReviewStatuses([{ student_profile_id: "a", status: "Late" }]).size).toBe(0);
  });
});

describe("selfReviewStatusLabel", () => {
  it("labels a student with no self-review as Not assigned", () => {
    expect(selfReviewStatusLabel(undefined)).toBe("Not assigned");
    expect(selfReviewStatusLabel("Late")).toBe("Late");
  });
});

/** A promise the test resolves by hand, to control the order RPC responses arrive in. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
type RpcResult = { data: unknown; error: { message: string } | null };

async function fireRealtimeRefresh() {
  await act(async () => {
    listeners.forEach((cb) => cb());
    jest.advanceTimersByTime(1000);
  });
}

describe("useSelfReviewStatuses", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    rpc.mockReset();
    listeners.length = 0;
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("a failed refresh keeps the statuses; they go out of date once the last success is too old; Retry clears it", async () => {
    rpc.mockResolvedValueOnce({ data: { a: "Pending", b: "Completed" }, error: null });
    const { result } = renderHook(() => useSelfReviewStatuses(7, true));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.current).toBe(true);

    rpc.mockResolvedValue({ data: null, error: { message: "network down" } });
    await fireRealtimeRefresh();
    await waitFor(() => expect(result.current.error).toBe("network down"));
    await act(async () => {
      jest.advanceTimersByTime(SELF_REVIEW_MAX_AGE_MS);
    });
    expect(result.current.loaded).toBe(true);
    expect(result.current.current).toBe(false);
    // The rows a filter picked stay as they were: the map is not cleared or replaced.
    expect(Object.fromEntries(result.current.byStudent)).toEqual({ a: "Pending", b: "Completed" });

    rpc.mockReset();
    rpc.mockResolvedValueOnce({ data: { a: "Completed", b: "Completed" }, error: null });
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.current).toBe(true));
    expect(result.current.error).toBeNull();
    expect(Object.fromEntries(result.current.byStudent)).toEqual({ a: "Completed", b: "Completed" });
  });

  it("ignores a response that arrives after a newer one", async () => {
    const first = deferred<RpcResult>();
    const second = deferred<RpcResult>();
    rpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useSelfReviewStatuses(7, true));
    await fireRealtimeRefresh();
    expect(rpc).toHaveBeenCalledTimes(2);

    await act(async () => second.resolve({ data: { a: "Completed" }, error: null }));
    await waitFor(() => expect(result.current.byStudent.get("a")).toBe("Completed"));
    await act(async () => first.resolve({ data: { a: "Pending" }, error: null }));
    expect(result.current.byStudent.get("a")).toBe("Completed");
    expect(result.current.current).toBe(true);
  });

  it("a column reopened after the age limit is out of date until its refresh lands", async () => {
    rpc.mockResolvedValueOnce({ data: { a: "Pending" }, error: null });
    const { result, rerender } = renderHook(({ enabled }) => useSelfReviewStatuses(7, enabled), {
      initialProps: { enabled: true }
    });
    await waitFor(() => expect(result.current.current).toBe(true));

    rerender({ enabled: false });
    act(() => {
      jest.advanceTimersByTime(2 * 60_000);
    });
    const refresh = deferred<RpcResult>();
    rpc.mockReturnValueOnce(refresh.promise);
    rerender({ enabled: true });
    expect(result.current.loaded).toBe(true);
    expect(result.current.current).toBe(false);

    await act(async () => refresh.resolve({ data: { a: "Completed" }, error: null }));
    await waitFor(() => expect(result.current.current).toBe(true));
    expect(result.current.byStudent.get("a")).toBe("Completed");
  });
});

/** Sets what `document.visibilityState` reports and, when `fire` is set, dispatches the event. */
function setVisibility(state: "visible" | "hidden", fire = true) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  if (fire) document.dispatchEvent(new Event("visibilitychange"));
}

describe("self-review freshness at the moment of a bulk action", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    rpc.mockReset();
    listeners.length = 0;
    setVisibility("visible", false);
  });
  afterEach(() => {
    setVisibility("visible", false);
    jest.useRealTimers();
  });

  /** A Release click while a Self Review filter is on. */
  function clickRelease(ensureCurrent: () => boolean, release: jest.Mock) {
    if (selfReviewBulkActionAllowed({ filterActive: true, ensureCurrent })) release();
  }

  it("a tab hidden for 15 minutes releases nothing on an immediate click, then uses the refreshed rows", async () => {
    rpc.mockResolvedValueOnce({ data: { a: "Pending", b: "Pending" }, error: null });
    const { result } = renderHook(() => useSelfReviewStatuses(7, true));
    await waitFor(() => expect(result.current.current).toBe(true));

    // Hidden: the poll skips, and realtime has disconnected, so nothing refreshes for 15 minutes.
    act(() => setVisibility("hidden"));
    act(() => {
      jest.advanceTimersByTime(15 * 60_000);
    });
    expect(rpc).toHaveBeenCalledTimes(1);

    // Back to the tab: a refresh starts at once, and a click before it lands releases nothing.
    const refresh = deferred<RpcResult>();
    rpc.mockReturnValue(refresh.promise);
    act(() => setVisibility("visible"));
    expect(rpc).toHaveBeenCalledTimes(2);
    const release = jest.fn();
    act(() => clickRelease(result.current.ensureCurrent, release));
    expect(release).not.toHaveBeenCalled();
    expect(result.current.current).toBe(false);
    expect(result.current.byStudent.get("a")).toBe("Pending");

    // Once the refresh lands the updated rows are used, and the next click goes through.
    await act(async () => refresh.resolve({ data: { a: "Completed", b: "Pending" }, error: null }));
    await waitFor(() => expect(result.current.current).toBe(true));
    expect(result.current.byStudent.get("a")).toBe("Completed");
    act(() => clickRelease(result.current.ensureCurrent, release));
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a click checks the age itself, even if no timer has fired since the tab came back", async () => {
    rpc.mockResolvedValueOnce({ data: { a: "Pending" }, error: null });
    const { result } = renderHook(() => useSelfReviewStatuses(7, true));
    await waitFor(() => expect(result.current.current).toBe(true));

    // Background tabs throttle timers: the clock moves on but nothing re-renders.
    rpc.mockReturnValue(new Promise(() => {}));
    jest.setSystemTime(Date.now() + 15 * 60_000);
    expect(result.current.current).toBe(true);
    const release = jest.fn();
    act(() => clickRelease(result.current.ensureCurrent, release));
    expect(release).not.toHaveBeenCalled();
    // The click started a refresh.
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("never blocks in normal use while the one-minute poll succeeds", async () => {
    rpc.mockResolvedValue({ data: { a: "Pending" }, error: null });
    const { result } = renderHook(() => useSelfReviewStatuses(7, true));
    await waitFor(() => expect(result.current.current).toBe(true));
    const release = jest.fn();
    for (let i = 0; i < 30; i++) {
      await act(async () => {
        jest.advanceTimersByTime(15_000);
      });
      expect(result.current.current).toBe(true);
      clickRelease(result.current.ensureCurrent, release);
    }
    expect(release).toHaveBeenCalledTimes(30);
  });

  it("does not check freshness when no Self Review filter is on", () => {
    const ensureCurrent = jest.fn(() => false);
    expect(selfReviewBulkActionAllowed({ filterActive: false, ensureCurrent })).toBe(true);
    expect(ensureCurrent).not.toHaveBeenCalled();
  });
});

describe("selfReviewFilterBlocksBulkActions", () => {
  it("blocks bulk actions only while a Self Review filter is on and its statuses are not current", () => {
    expect(selfReviewFilterBlocksBulkActions({ filterActive: true, current: false })).toBe(true);
    expect(selfReviewFilterBlocksBulkActions({ filterActive: true, current: true })).toBe(false);
    expect(selfReviewFilterBlocksBulkActions({ filterActive: false, current: false })).toBe(false);
  });
});
