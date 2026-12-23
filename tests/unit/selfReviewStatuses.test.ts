import { act, render, renderHook } from "@testing-library/react";
import { createElement, useRef } from "react";

const rpc = jest.fn();
const subscribeToTable = jest.fn();
const realtimeListeners: Array<(message: { assignment_id?: number }) => void> = [];
// A course controller whose realtime broadcasts the test can fire. The hook must not listen to it.
jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => ({
    classRealTimeController: {
      subscribeToTable: (table: string, cb: (message: { assignment_id?: number }) => void) => {
        subscribeToTable(table);
        realtimeListeners.push(cb);
        return () => {};
      }
    }
  })
}));
jest.mock("@/utils/supabase/client", () => ({ createClient: () => ({ rpc }) }));

import {
  parseSelfReviewStatuses,
  SELF_REVIEW_MAX_IDS_PER_CALL,
  SELF_REVIEW_POLL_MS,
  SelfReviewStatusStore,
  selfReviewStatusLabel,
  useSelfReviewStatus,
  useSelfReviewStatuses,
  useSelfReviewVersion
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

type RpcResult = { data: unknown; error: { message: string } | null };

/** A promise the test resolves by hand, to control the order replies arrive in. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const ok = (data: Record<string, string>): RpcResult => ({ data, error: null });

/** A store whose fetcher replies with whatever the test queues, in call order. */
function storeWithReplies() {
  const calls: Array<{ ids: string[] | null; reply: ReturnType<typeof deferred<RpcResult>> }> = [];
  const store = new SelfReviewStatusStore(7, (_assignmentId, ids) => {
    const reply = deferred<RpcResult>();
    calls.push({ ids, reply });
    return reply.promise;
  });
  return { store, calls };
}

function counters(store: SelfReviewStatusStore, studentIds: string[]) {
  const counts: Record<string, number> = { meta: 0, version: 0 };
  for (const id of studentIds) {
    counts[id] = 0;
    store.subscribeStudent(id, () => (counts[id] += 1));
  }
  store.subscribeMeta(() => (counts.meta += 1));
  store.subscribeVersion(() => (counts.version += 1));
  return counts;
}

describe("SelfReviewStatusStore", () => {
  it("is unknown, not Not assigned, until the first load", async () => {
    const { store, calls } = storeWithReplies();
    expect(store.labelFor("a")).toBe("");
    const load = store.load();
    calls[0].reply.resolve(ok({ b: "Late" }));
    await load;
    expect(store.labelFor("a")).toBe("Not assigned");
    expect(store.labelFor("b")).toBe("Late");
    expect(store.getMeta()).toEqual({ loaded: true, error: null });
  });

  it("a reply that changes nothing notifies no one", async () => {
    const { store, calls } = storeWithReplies();
    let load = store.load();
    calls[0].reply.resolve(ok({ a: "Pending", b: "Completed" }));
    await load;
    const counts = counters(store, ["a", "b"]);
    load = store.load();
    calls[1].reply.resolve(ok({ a: "Pending", b: "Completed" }));
    await load;
    expect(counts).toEqual({ meta: 0, version: 0, a: 0, b: 0 });
  });

  it("a reply that changes one student notifies that student and the version only", async () => {
    const { store, calls } = storeWithReplies();
    let load = store.load();
    calls[0].reply.resolve(ok({ a: "Pending", b: "Pending" }));
    await load;
    const counts = counters(store, ["a", "b"]);
    load = store.load();
    calls[1].reply.resolve(ok({ a: "Completed", b: "Pending" }));
    await load;
    expect(counts).toEqual({ meta: 0, version: 1, a: 1, b: 0 });
    expect(store.getStatus("a")).toBe("Completed");
  });

  it("shares a load already in flight instead of sending another", async () => {
    const { store, calls } = storeWithReplies();
    const first = store.load();
    const second = store.load();
    expect(calls).toHaveLength(1);
    calls[0].reply.resolve(ok({}));
    await Promise.all([first, second]);
    void store.load();
    expect(calls).toHaveLength(2);
  });

  it("a slow full load does not undo a newer click-time check", async () => {
    const { store, calls } = storeWithReplies();
    const load = store.load();
    const verify = store.verify(["a"], ["Pending"]);
    calls[1].reply.resolve(ok({ a: "Completed" }));
    await expect(verify).resolves.toEqual({ status: "changed", changedStudentIds: ["a"] });
    calls[0].reply.resolve(ok({ a: "Pending", b: "Late" }));
    await load;
    expect(store.getStatus("a")).toBe("Completed");
    expect(store.getStatus("b")).toBe("Late");
  });

  it("a slow click-time check does not undo a newer full load", async () => {
    const { store, calls } = storeWithReplies();
    const verify = store.verify(["a"], ["Pending"]);
    const load = store.load();
    calls[1].reply.resolve(ok({ a: "Completed" }));
    await load;
    calls[0].reply.resolve(ok({ a: "Pending" }));
    await verify;
    expect(store.getStatus("a")).toBe("Completed");
  });

  it("a failed reload keeps the statuses shown and reports the error until a load succeeds", async () => {
    const { store, calls } = storeWithReplies();
    let load = store.load();
    calls[0].reply.resolve(ok({ a: "Pending" }));
    await load;
    load = store.load();
    calls[1].reply.resolve({ data: null, error: { message: "timeout" } });
    await load;
    expect(store.getMeta()).toEqual({ loaded: true, error: "timeout" });
    expect(store.getStatus("a")).toBe("Pending");
    load = store.load();
    calls[2].reply.resolve(ok({ a: "Pending" }));
    await load;
    expect(store.getMeta()).toEqual({ loaded: true, error: null });
  });

  describe("verify", () => {
    it("asks only for the selected students and passes when they all still match", async () => {
      const { store, calls } = storeWithReplies();
      const verify = store.verify(["a", "b", "a"], ["Pending", "Not assigned"]);
      expect(calls[0].ids).toEqual(["a", "b"]);
      calls[0].reply.resolve(ok({ a: "Pending" }));
      await expect(verify).resolves.toEqual({ status: "ok" });
    });

    it("reports the students that no longer match and stores their fresh status", async () => {
      const { store, calls } = storeWithReplies();
      const load = store.load();
      calls[0].reply.resolve(ok({ a: "Pending", b: "Pending" }));
      await load;
      const counts = counters(store, ["a", "b"]);
      const verify = store.verify(["a", "b"], ["Pending"]);
      calls[1].reply.resolve(ok({ a: "Pending", b: "In Progress" }));
      await expect(verify).resolves.toEqual({ status: "changed", changedStudentIds: ["b"] });
      expect(store.getStatus("b")).toBe("In Progress");
      expect(counts).toEqual({ meta: 0, version: 1, a: 0, b: 1 });
    });

    it("fails closed when the check itself fails", async () => {
      const { store, calls } = storeWithReplies();
      const verify = store.verify(["a"], ["Pending"]);
      calls[0].reply.resolve({ data: null, error: { message: "network" } });
      await expect(verify).resolves.toEqual({ status: "error", message: "network" });
      const thrown = new SelfReviewStatusStore(7, () => Promise.reject(new Error("offline")));
      await expect(thrown.verify(["a"], ["Pending"])).resolves.toMatchObject({ status: "error" });
    });

    it("has nothing to check for an empty selection", async () => {
      const { store, calls } = storeWithReplies();
      await expect(store.verify([], ["Pending"])).resolves.toEqual({ status: "ok" });
      expect(calls).toHaveLength(0);
    });

    it("falls back to one full load for a selection over the RPC's cap", async () => {
      const { store, calls } = storeWithReplies();
      const ids = Array.from({ length: SELF_REVIEW_MAX_IDS_PER_CALL + 1 }, (_, i) => `s${i}`);
      const verify = store.verify(ids, ["Not assigned"]);
      expect(calls[0].ids).toBeNull();
      calls[0].reply.resolve(ok({ s3: "Late" }));
      await expect(verify).resolves.toEqual({ status: "changed", changedStudentIds: ["s3"] });
    });
  });
});

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

describe("useSelfReviewStatuses", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    rpc.mockReset();
    rpc.mockResolvedValue(ok({ a: "Pending" }));
    subscribeToTable.mockReset();
    realtimeListeners.length = 0;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("sends nothing while disabled, whatever the clock or the tab does", async () => {
    renderHook(() => useSelfReviewStatuses(7, false));
    await advance(10 * 60_000);
    act(() => setVisibility("hidden"));
    act(() => setVisibility("visible"));
    expect(rpc).not.toHaveBeenCalled();
  });

  it("loads once when enabled, with the assignment id only", async () => {
    renderHook(() => useSelfReviewStatuses(7, true));
    await advance(0);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("get_self_review_status_for_assignment", { p_assignment_id: 7 });
  });

  it("does not listen to realtime, so another assignment's broadcast causes no fetch", async () => {
    renderHook(() => useSelfReviewStatuses(7, true));
    await advance(0);
    const before = rpc.mock.calls.length;
    await act(async () => {
      realtimeListeners.forEach((cb) => cb({ assignment_id: 8 }));
      realtimeListeners.forEach((cb) => cb({}));
    });
    await advance(5_000);
    expect(subscribeToTable).not.toHaveBeenCalled();
    expect(rpc.mock.calls.length).toBe(before);
  });

  it("20 visible tabs over 10 minutes send 120 requests; hidden tabs send only their first", async () => {
    const tabs = Array.from({ length: 20 }, () => renderHook(() => useSelfReviewStatuses(7, true)));
    await advance(10 * 60_000);
    expect(SELF_REVIEW_POLL_MS).toBe(120_000);
    expect(rpc).toHaveBeenCalledTimes(120);
    tabs.forEach((tab) => tab.unmount());

    rpc.mockClear();
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    Array.from({ length: 20 }, () => renderHook(() => useSelfReviewStatuses(7, true)));
    await advance(10 * 60_000);
    expect(rpc).toHaveBeenCalledTimes(20);
  });

  it("reloads at once when the tab becomes visible again", async () => {
    renderHook(() => useSelfReviewStatuses(7, true));
    await advance(0);
    act(() => setVisibility("hidden"));
    await advance(30 * 60_000);
    expect(rpc).toHaveBeenCalledTimes(1);
    await act(async () => setVisibility("visible"));
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("an unchanged reply re-renders neither the table nor any cell", async () => {
    const renders = { table: 0, a: 0 };
    function Cell({ store }: { store: SelfReviewStatusStore }) {
      renders.a += 1;
      return createElement("span", null, useSelfReviewStatus(store, "a") ?? "");
    }
    function Table() {
      renders.table += 1;
      const { store } = useSelfReviewStatuses(7, true);
      return createElement(Cell, { store });
    }
    render(createElement(Table));
    await advance(0);
    const after = { ...renders };
    await advance(SELF_REVIEW_POLL_MS);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(renders).toEqual(after);
  });

  it("a reply that changes one student re-renders only that student's cell", async () => {
    rpc
      .mockResolvedValueOnce(ok({ a: "Pending", b: "Pending" }))
      .mockResolvedValue(ok({ a: "Completed", b: "Pending" }));
    const renders: Record<string, number> = { table: 0, a: 0, b: 0 };
    function Cell({ store, id }: { store: SelfReviewStatusStore; id: string }) {
      renders[id] += 1;
      return createElement("span", { "data-testid": id }, useSelfReviewStatus(store, id) ?? "");
    }
    function Table() {
      renders.table += 1;
      const { store } = useSelfReviewStatuses(7, true);
      return createElement(
        "div",
        null,
        createElement(Cell, { store, id: "a" }),
        createElement(Cell, { store, id: "b" })
      );
    }
    const view = render(createElement(Table));
    await advance(0);
    const after = { ...renders };
    await advance(SELF_REVIEW_POLL_MS);
    expect(view.getByTestId("a").textContent).toBe("Completed");
    expect(renders).toEqual({ table: after.table, a: after.a + 1, b: after.b });
  });

  it("the table hears about changes only while a Self Review filter or sort is on", async () => {
    rpc
      .mockResolvedValueOnce(ok({ a: "Pending" }))
      .mockResolvedValueOnce(ok({ a: "Late" }))
      .mockResolvedValue(ok({ a: "Completed" }));
    const { result, rerender } = renderHook(
      ({ active }) => {
        const renders = useRef(0);
        renders.current += 1;
        const { store } = useSelfReviewStatuses(7, true);
        return { version: useSelfReviewVersion(store, active), renders: renders.current, store };
      },
      { initialProps: { active: false } }
    );
    await advance(0);
    const before = result.current.renders;
    await advance(SELF_REVIEW_POLL_MS);
    expect(result.current.store.getStatus("a")).toBe("Late");
    expect(result.current.renders).toBe(before);
    expect(result.current.version).toBe(0);

    rerender({ active: true });
    const version = result.current.version;
    expect(version).toBeGreaterThan(0);
    await advance(SELF_REVIEW_POLL_MS);
    expect(result.current.store.getStatus("a")).toBe("Completed");
    expect(result.current.version).toBe(version + 1);
  });

  it("a late reply for the previous assignment does not reach the current one", async () => {
    const first = deferred<RpcResult>();
    rpc.mockImplementationOnce(() => first.promise).mockResolvedValue(ok({ b: "Late" }));
    const { result, rerender } = renderHook(({ id }) => useSelfReviewStatuses(id, true), {
      initialProps: { id: 7 }
    });
    const firstStore = result.current.store;
    rerender({ id: 8 });
    await advance(0);
    expect(result.current.store).not.toBe(firstStore);
    expect(result.current.store.assignmentId).toBe(8);
    await act(async () => first.resolve(ok({ a: "Completed" })));
    expect(result.current.store.getStatus("a")).toBeUndefined();
    expect(result.current.store.getStatus("b")).toBe("Late");
  });

  it("asks only for the given students on a click-time check", async () => {
    const { result } = renderHook(() => useSelfReviewStatuses(7, true));
    await advance(0);
    rpc.mockResolvedValueOnce(ok({ a: "Pending" }));
    await act(async () => {
      await result.current.store.verify(["a"], ["Pending"]);
    });
    expect(rpc).toHaveBeenLastCalledWith("get_self_review_status_for_assignment", {
      p_assignment_id: 7,
      p_student_profile_ids: ["a"]
    });
  });
});
