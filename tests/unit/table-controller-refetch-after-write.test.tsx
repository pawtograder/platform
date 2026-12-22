/** @jest-environment jsdom */
/**
 * Manage Groups showed stale groups after Publish Changes (#1279). These cover the three
 * TableController behaviours behind it:
 * - refetchAll() refuses a second call within 3 s, and returns an in-flight refetch that read before
 *   the write committed; refetchAllAfterWrite() does neither.
 * - assignment_groups broadcasts carry group ids only (membership changes included), and a
 *   controller with embedded members refetches exactly those groups.
 * - useIsTableControllerReady does not report ready for a controller closed during its load.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { createClient } from "@supabase/supabase-js";
import TableController, { useIsTableControllerReady } from "@/lib/TableController";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { BroadcastMessage, ClassRealTimeController } from "@/lib/ClassRealTimeController";

jest.mock("@/lib/bugReport/ingestGate", () => ({
  bugReportIngest: {},
  registerRowSource: jest.fn(),
  unregisterRowSource: jest.fn()
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn(), addBreadcrumb: jest.fn() }));

type Member = { id: number; assignment_group_id: number; profile_id: string };
type Group = { id: number; assignment_id: number; class_id: number; name: string; assignment_groups_members: Member[] };

const SELECT = "*, assignment_groups_members(*)";

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** jsdom has no fetch Response; postgrest-js reads only these fields. */
function jsonResponse(body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: { get: () => null },
    text: async () => text
  } as unknown as Response;
}

/**
 * A fake PostgREST for assignment_groups. Each response is the table as it was when the request
 * arrived, so holding a response back models a read that happened before a later write committed.
 */
function fakeGroupsServer(initial: Group[]) {
  let groups: Group[] = clone(initial);
  const requests: URL[] = [];
  let hold: Promise<void> | null = null;
  const client = createClient<Database>("http://localhost:54321", "test", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input) => {
        const url = new URL(String(input));
        requests.push(url);
        let rows = clone(groups);
        const ids = url.searchParams.get("id")?.match(/^in\.\((.*)\)$/)?.[1];
        if (ids !== undefined) {
          const wanted = new Set(ids.split(",").map(Number));
          rows = rows.filter((g) => wanted.has(g.id));
        }
        const assignmentId = url.searchParams.get("assignment_id")?.replace(/^eq\./, "");
        if (assignmentId) rows = rows.filter((g) => g.assignment_id === Number(assignmentId));
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? rows.length);
        if (hold) await hold;
        return jsonResponse(rows.slice(offset, offset + limit));
      }
    }
  });
  return {
    client,
    requests,
    commit(next: Group[]) {
      groups = clone(next);
    },
    /** Hold every response until the returned release() is called. */
    holdResponses() {
      let release!: () => void;
      hold = new Promise<void>((resolve) => {
        release = () => {
          hold = null;
          resolve();
        };
      });
      return release;
    }
  };
}

function fakeRealtime() {
  let receive: ((message: BroadcastMessage) => void) | null = null;
  const realtime = {
    isClosed: false,
    subscribeToTable: (_table: string, callback: (message: BroadcastMessage) => void) => {
      receive = callback;
      return () => {
        receive = null;
      };
    },
    subscribeToStatus: () => () => {},
    getConnectionStatus: () => ({ channels: [] })
  } as unknown as ClassRealTimeController;
  return {
    realtime,
    send(message: BroadcastMessage) {
      if (!receive) throw new Error("controller is not subscribed");
      receive(message);
    }
  };
}

const groupA = (memberIds: string[]): Group => ({
  id: 1,
  assignment_id: 10,
  class_id: 1,
  name: "alpha",
  assignment_groups_members: memberIds.map((profile_id, i) => ({ id: 100 + i, assignment_group_id: 1, profile_id }))
});
const groupB = (memberIds: string[]): Group => ({
  id: 2,
  assignment_id: 10,
  class_id: 1,
  name: "beta",
  assignment_groups_members: memberIds.map((profile_id, i) => ({ id: 200 + i, assignment_group_id: 2, profile_id }))
});

function makeGroupsController(server: ReturnType<typeof fakeGroupsServer>, realtime?: ClassRealTimeController) {
  return new TableController({
    client: server.client,
    table: "assignment_groups",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    query: server.client.from("assignment_groups").select(SELECT).eq("class_id", 1) as any,
    selectForSingleRow: SELECT,
    classRealTimeController: realtime,
    debounceInterval: 1,
    debounceJitter: 0
  });
}

function membersOf(controller: { rows: readonly { id: number }[] }, groupId: number) {
  const row = controller.rows.find((g) => g.id === groupId) as unknown as Group | undefined;
  return row?.assignment_groups_members.map((m) => m.profile_id) ?? null;
}

describe("refetchAllAfterWrite", () => {
  it("refreshes after a second publish within 3 s, where refetchAll() refuses", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const controller = makeGroupsController(server);
    try {
      await controller.readyPromise;

      server.commit([groupA(["s2"]), groupB(["s1"])]);
      await controller.refetchAll();
      expect(membersOf(controller, 2)).toEqual(["s1"]);

      // Second publish a moment later. This is the call the page used to make.
      server.commit([groupA(["s1", "s2"]), groupB([])]);
      await expect(controller.refetchAll()).rejects.toThrow("Refetch all called too frequently");
      expect(membersOf(controller, 1)).toEqual(["s2"]);

      await controller.refetchAllAfterWrite();
      expect(membersOf(controller, 1)).toEqual(["s1", "s2"]);
      expect(membersOf(controller, 2)).toEqual([]);
    } finally {
      controller.close();
    }
  });

  it("does not settle for a refetch that read before the write committed", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const controller = makeGroupsController(server);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const allowRefetchAll = () => ((controller as any)._lastRefetchAllTime = 0);
    try {
      await controller.readyPromise;

      // A refetch reads, then a publish commits while its response is still in flight.
      // refetchAll() joins that refetch and leaves the pre-publish groups in place.
      let release = server.holdResponses();
      const inFlight = controller.refetchAll();
      await waitFor(() => expect(server.requests).toHaveLength(2));
      server.commit([groupA(["s2"]), groupB(["s1"])]);
      allowRefetchAll();
      const joined = controller.refetchAll();
      release();
      await Promise.all([inFlight, joined]);
      expect(server.requests).toHaveLength(2);
      expect(membersOf(controller, 2)).toEqual([]);

      // Same race with refetchAllAfterWrite(): it waits for the stale refetch, then fetches again.
      release = server.holdResponses();
      allowRefetchAll();
      const inFlight2 = controller.refetchAll();
      await waitFor(() => expect(server.requests).toHaveLength(3));
      server.commit([groupA([]), groupB(["s1", "s2"])]);
      const afterWrite = controller.refetchAllAfterWrite();
      release();
      await Promise.all([inFlight2, afterWrite]);
      expect(server.requests).toHaveLength(4);
      expect(membersOf(controller, 1)).toEqual([]);
      expect(membersOf(controller, 2)).toEqual(["s1", "s2"]);
    } finally {
      controller.close();
    }
  });

  it("fetches every row even when the table has an updated_at watermark", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    try {
      await controller.readyPromise;
      // Pretend the rows carried updated_at, as user_roles rows do: refetchAll() would then only
      // ask for rows newer than the watermark.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (controller as any)._maxUpdatedAtMs = Date.now();
      await controller.refetchAllAfterWrite();
      const last = server.requests[server.requests.length - 1];
      expect(last.searchParams.has("updated_at")).toBe(false);
    } finally {
      controller.close();
    }
  });

  it("throws on a closed controller, like refetchAll()", async () => {
    const server = fakeGroupsServer([]);
    const controller = makeGroupsController(server);
    await controller.readyPromise;
    controller.close();
    await expect(controller.refetchAllAfterWrite()).rejects.toThrow(/is closed/);
  });
});

describe("assignment_groups broadcasts", () => {
  it("an id-only UPDATE refetches the listed groups with their members, and drops deleted ones", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;

      // A student moves from alpha to beta: the members trigger sends both group ids.
      server.commit([groupA(["s2"]), groupB(["s1"])]);
      send({
        type: "table_change",
        operation: "UPDATE",
        table: "assignment_groups",
        class_id: 1,
        row_ids: [1, 2],
        affected_count: 2,
        requires_refetch: false,
        timestamp: new Date().toISOString()
      });
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s1"]));
      expect(membersOf(controller, 1)).toEqual(["s2"]);
      const refetch = server.requests[server.requests.length - 1];
      expect(refetch.searchParams.get("id")).toBe("in.(1,2)");
      expect(refetch.searchParams.get("select")).toBe(SELECT.replace(/\s/g, ""));

      // Copy Groups deletes beta; its members' trigger fires for the group before it is gone.
      server.commit([groupA(["s1", "s2"])]);
      send({
        type: "table_change",
        operation: "UPDATE",
        table: "assignment_groups",
        class_id: 1,
        row_ids: [1, 2],
        affected_count: 2,
        requires_refetch: false,
        timestamp: new Date().toISOString()
      });
      await waitFor(() => expect(membersOf(controller, 2)).toBeNull());
      expect(membersOf(controller, 1)).toEqual(["s1", "s2"]);

      // A new group arrives as an INSERT with ids only.
      server.commit([groupA(["s1", "s2"]), { ...groupB(["s3"]), id: 3 }]);
      send({
        type: "table_change",
        operation: "INSERT",
        table: "assignment_groups",
        class_id: 1,
        row_ids: [3],
        affected_count: 1,
        requires_refetch: false,
        timestamp: new Date().toISOString()
      });
      await waitFor(() => expect(membersOf(controller, 3)).toEqual(["s3"]));
    } finally {
      controller.close();
    }
  });

  it("a per-assignment controller ignores groups of other assignments", async () => {
    const otherAssignmentGroup: Group = { ...groupB([]), id: 5, assignment_id: 99 };
    const server = fakeGroupsServer([groupA([]), otherAssignmentGroup]);
    const { realtime, send } = fakeRealtime();
    const controller = new TableController({
      client: server.client,
      table: "assignment_groups",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: server.client.from("assignment_groups").select("*").eq("assignment_id", 10) as any,
      classRealTimeController: realtime,
      realtimeFilter: { assignment_id: 10 },
      debounceInterval: 1,
      debounceJitter: 0
    });
    try {
      await controller.readyPromise;
      expect(controller.rows.map((g) => g.id)).toEqual([1]);
      const requestsBefore = server.requests.length;
      send({
        type: "table_change",
        operation: "UPDATE",
        table: "assignment_groups",
        class_id: 1,
        row_ids: [5],
        affected_count: 1,
        requires_refetch: false,
        timestamp: new Date().toISOString()
      });
      await waitFor(() => expect(server.requests.length).toBe(requestsBefore + 1));
      // Let the batch finish applying.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(controller.rows.map((g) => g.id)).toEqual([1]);
    } finally {
      controller.close();
    }
  });
});

describe("useIsTableControllerReady", () => {
  it("stays false for a controller closed while its initial load was in flight", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const release = server.holdResponses();
    const controller = makeGroupsController(server);
    const { result } = renderHook(() => useIsTableControllerReady(controller));
    expect(result.current).toBe(false);

    controller.close();
    await act(async () => {
      release();
      await controller.readyPromise;
    });
    expect(controller.ready).toBe(false);
    expect(result.current).toBe(false);
  });

  it("turns true once the initial load finishes", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    try {
      const { result } = renderHook(() => useIsTableControllerReady(controller));
      await waitFor(() => expect(result.current).toBe(true));
    } finally {
      controller.close();
    }
  });
});
