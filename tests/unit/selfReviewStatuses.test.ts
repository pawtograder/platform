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

  it("a refresh that fails after a success keeps the statuses but marks them out of date; Retry clears it", async () => {
    rpc.mockResolvedValueOnce({ data: { a: "Pending", b: "Completed" }, error: null });
    const { result } = renderHook(() => useSelfReviewStatuses(7, true));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.current).toBe(true);

    rpc.mockResolvedValueOnce({ data: null, error: { message: "network down" } });
    await fireRealtimeRefresh();
    await waitFor(() => expect(result.current.error).toBe("network down"));
    expect(result.current.loaded).toBe(true);
    expect(result.current.current).toBe(false);
    // The rows a filter picked stay as they were: the map is not cleared or replaced.
    expect(Object.fromEntries(result.current.byStudent)).toEqual({ a: "Pending", b: "Completed" });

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

  it("a reopened column's statuses are out of date until its refresh lands", async () => {
    rpc.mockResolvedValueOnce({ data: { a: "Pending" }, error: null });
    const { result, rerender } = renderHook(({ enabled }) => useSelfReviewStatuses(7, enabled), {
      initialProps: { enabled: true }
    });
    await waitFor(() => expect(result.current.current).toBe(true));

    rerender({ enabled: false });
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

describe("selfReviewFilterBlocksBulkActions", () => {
  it("blocks bulk actions only while a Self Review filter is on and its statuses are not current", () => {
    expect(selfReviewFilterBlocksBulkActions({ filterActive: true, current: false })).toBe(true);
    expect(selfReviewFilterBlocksBulkActions({ filterActive: true, current: true })).toBe(false);
    expect(selfReviewFilterBlocksBulkActions({ filterActive: false, current: false })).toBe(false);
  });
});
