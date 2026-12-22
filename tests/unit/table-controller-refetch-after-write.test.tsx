/** @jest-environment jsdom */
/**
 * Manage Groups showed stale groups (#1279). These cover the TableController behaviours behind it:
 * - refetchAll() refuses a second call within 3 s, returns an in-flight refetch that read before the
 *   write committed, and swallows errors; refetchAllAfterWrite() does none of these, and also waits
 *   for realtime row refetches in flight.
 * - assignment_groups broadcasts (shaped like broadcast_assignment_groups_statement's; the SQL side
 *   is pinned by tests/e2e/assignment-groups-realtime-db.spec.ts) refetch exactly the named groups,
 *   merge into one batch per publish, and a full-reload request is not dropped mid-refetch.
 * - the two group controllers are wired for this, and recover after a quick reconnect.
 * - useIsTableControllerReady does not report ready for a controller closed during its load.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { createClient } from "@supabase/supabase-js";
import TableController, { useIsTableControllerReady } from "@/lib/TableController";
import { CourseController } from "@/hooks/useCourseController";
import { AssignmentController } from "@/hooks/useAssignment";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { BroadcastMessage, ClassRealTimeController } from "@/lib/ClassRealTimeController";
import type { ConnectionStatus } from "@/lib/PawtograderRealTimeController";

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
 * A fake PostgREST for assignment_groups; other tables are empty. Each response is the table as it
 * was when the request arrived, so holding a response back models a read that happened before a
 * later write committed.
 */
function fakeGroupsServer(initial: Group[]) {
  let groups: Group[] = clone(initial);
  const requests: URL[] = [];
  let hold: Promise<void> | null = null;
  let gated: { url: URL; release: () => void }[] | null = null;
  let failing = false;
  const client = createClient<Database>("http://localhost:54321", "test", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith("/assignment_groups")) return jsonResponse([]);
        requests.push(url);
        if (failing) {
          return { ...jsonResponse({ message: "unavailable" }), ok: false, status: 503 } as unknown as Response;
        }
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
        if (gated) {
          const queue = gated;
          await new Promise<void>((resolve) => queue.push({ url, release: resolve }));
        }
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
    failRequests(fail: boolean) {
      failing = fail;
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
    },
    /** Hold each response until it is released on its own; stop() lets later requests through. */
    gateResponses() {
      const queue: { url: URL; release: () => void }[] = [];
      gated = queue;
      return {
        queue,
        stop() {
          gated = null;
        }
      };
    }
  };
}

/** Realtime stand-in: routes messages by table and lets a test drive channel status. */
function fakeRealtime(profileId = "staff-profile") {
  const receivers = new Map<string, Set<(message: BroadcastMessage) => void>>();
  const statusListeners = new Set<(status: ConnectionStatus) => void>();
  let channels: ConnectionStatus["channels"] = [{ name: "class:1:staff", type: "staff", state: "joined" }];
  const realtime = {
    isClosed: false,
    profileId,
    subscribeToTable: (table: string, callback: (message: BroadcastMessage) => void) => {
      if (!receivers.has(table)) receivers.set(table, new Set());
      receivers.get(table)!.add(callback);
      return () => receivers.get(table)!.delete(callback);
    },
    subscribeToStatus: (listener: (status: ConnectionStatus) => void) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    getConnectionStatus: () => ({ overall: "connected", channels, lastUpdate: new Date() }),
    close: () => {}
  } as unknown as ClassRealTimeController;
  return {
    realtime,
    send(message: BroadcastMessage) {
      const callbacks = receivers.get(message.table as string);
      if (!callbacks || callbacks.size === 0) throw new Error(`nothing subscribed to ${message.table}`);
      callbacks.forEach((callback) => callback(message));
    },
    setStaffChannelState(state: ConnectionStatus["channels"][number]["state"]) {
      channels = [{ name: "class:1:staff", type: "staff", state }];
      const status = { overall: state === "joined" ? "connected" : "disconnected", channels, lastUpdate: new Date() };
      statusListeners.forEach((listener) => listener(status as ConnectionStatus));
    }
  };
}

/** The message broadcast_assignment_groups_statement sends for these group ids. */
function groupsMessage(rowIds: number[]): BroadcastMessage {
  return {
    type: "table_change",
    operation: "UPDATE",
    table: "assignment_groups",
    class_id: 1,
    row_ids: rowIds,
    affected_count: rowIds.length,
    requires_refetch: false,
    timestamp: new Date().toISOString()
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

function makeGroupsController(
  server: ReturnType<typeof fakeGroupsServer>,
  realtime?: ClassRealTimeController,
  options: { trailingReconnectRefetch?: boolean; enableAutoRefetch?: boolean } = {}
) {
  return new TableController({
    ...options,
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

  it("rejects when the fetch fails, so the page can warn that it may be out of date", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    try {
      await controller.readyPromise;
      server.failRequests(true);
      await expect(controller.refetchAllAfterWrite()).rejects.toBeTruthy();
      // And succeeds once the server answers again.
      server.failRequests(false);
      await expect(controller.refetchAllAfterWrite()).resolves.toBeUndefined();
    } finally {
      controller.close();
    }
  });

  it("lets a realtime row refetch that read before the write land first, then fetches", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;

      // A broadcast from an earlier change starts a row refetch, which reads the pre-publish rows.
      const gate = server.gateResponses();
      send(groupsMessage([1, 2]));
      await waitFor(() => expect(gate.queue).toHaveLength(1));
      server.commit([groupA(["s2"]), groupB(["s1"])]);

      const afterWrite = controller.refetchAllAfterWrite();
      // Answer anything else first, then the stale row refetch last.
      await sleep(50);
      gate.queue.slice(1).forEach((request) => request.release());
      gate.stop();
      await sleep(20);
      gate.queue[0].release();
      await afterWrite;
      await sleep(20);

      expect(membersOf(controller, 1)).toEqual(["s2"]);
      expect(membersOf(controller, 2)).toEqual(["s1"]);
    } finally {
      controller.close();
    }
  });
});

describe("assignment_groups broadcasts", () => {
  it("refetch the listed groups with their members, and drop groups that are gone", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB(["s3"])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;

      // A student moves from alpha to beta and both groups survive: both ids are sent.
      server.commit([groupA(["s2"]), groupB(["s3", "s1"])]);
      send(groupsMessage([1, 2]));
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s3", "s1"]));
      expect(membersOf(controller, 1)).toEqual(["s2"]);
      const refetch = server.requests[server.requests.length - 1];
      expect(refetch.searchParams.get("id")).toBe("in.(1,2)");
      expect(refetch.searchParams.get("select")).toBe(SELECT.replace(/\s/g, ""));

      // A member is removed.
      server.commit([groupA([]), groupB(["s3", "s1"])]);
      send(groupsMessage([1]));
      await waitFor(() => expect(membersOf(controller, 1)).toEqual([]));

      // A group is deleted: it comes back missing and is dropped.
      server.commit([groupB(["s3", "s1"])]);
      send(groupsMessage([1]));
      await waitFor(() => expect(membersOf(controller, 1)).toBeNull());

      // A new group is added.
      server.commit([groupB(["s3", "s1"]), { ...groupA(["s2"]), id: 3 }]);
      send(groupsMessage([3]));
      await waitFor(() => expect(membersOf(controller, 3)).toEqual(["s2"]));
    } finally {
      controller.close();
    }
  });

  it("merge the messages of one publish into one batch of refetches", async () => {
    // publish_assignment_group_changes writes one statement per group and per member; the trigger
    // sends each group id once per transaction, here 300 one-id messages.
    const created = Array.from({ length: 300 }, (_, i) => ({ ...groupA([`p${i}`, `q${i}`]), id: 1000 + i }));
    const server = fakeGroupsServer([]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;
      const before = server.requests.length;
      server.commit(created);
      for (const group of created) send(groupsMessage([group.id]));
      // A repeated id is fetched once.
      send(groupsMessage([1000]));
      await waitFor(() => expect(controller.rows).toHaveLength(300));
      await sleep(20);
      expect(server.requests.length - before).toBe(3);
    } finally {
      controller.close();
    }
  });

  it("a requires_refetch message during a refetch in flight is not dropped", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;

      // Another refetch is reading when a statement touching over 500 groups commits.
      const release = server.holdResponses();
      const inFlight = controller.refetchAll();
      await waitFor(() => expect(server.requests).toHaveLength(2));
      server.commit([groupA(["s1"]), groupB(["s2"])]);
      send({
        type: "table_change",
        operation: "UPDATE",
        table: "assignment_groups",
        class_id: 1,
        affected_count: 501,
        requires_refetch: true,
        timestamp: new Date().toISOString()
      });
      release();
      await inFlight;
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s2"]));
      expect(server.requests).toHaveLength(3);
    } finally {
      controller.close();
    }
  });
});

describe("reconnect within 3 s of the last fetch", () => {
  async function reconnectSoonAfterLoad(trailingReconnectRefetch: boolean) {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, setStaffChannelState } = fakeRealtime();
    const controller = makeGroupsController(server, realtime, { enableAutoRefetch: true, trailingReconnectRefetch });
    await controller.readyPromise;
    const before = server.requests.length;
    // A change is broadcast while the channel is down, so this tab never hears of it.
    setStaffChannelState("errored");
    server.commit([groupA(["s1", "s2"])]);
    setStaffChannelState("joined");
    await sleep(4300);
    const requests = server.requests.length - before;
    const members = membersOf(controller, 1);
    controller.close();
    return { requests, members };
  }

  it("refetches once the window has passed when trailingReconnectRefetch is set", async () => {
    const { requests, members } = await reconnectSoonAfterLoad(true);
    expect(requests).toBe(1);
    expect(members).toEqual(["s1", "s2"]);
  }, 10_000);

  it("refetches nothing without it (the behaviour of every other table)", async () => {
    const { requests, members } = await reconnectSoonAfterLoad(false);
    expect(requests).toBe(0);
    expect(members).toEqual(["s1"]);
  }, 10_000);
});

describe("group controller wiring", () => {
  it("the course groups controller embeds members and recovers from staff reconnects", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const course = new CourseController("instructor", 1, server.client, realtime, "user-1");
    try {
      const groups = course.assignmentGroupsWithMembers;
      await groups.readyPromise;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internals = groups as any;
      expect(internals._enableAutoRefetch).toBe(true);
      expect(internals._trailingReconnectRefetch).toBe(true);

      server.commit([groupA(["s1", "s2"])]);
      send(groupsMessage([1]));
      await waitFor(() => expect(membersOf(groups, 1)).toEqual(["s1", "s2"]), { timeout: 3000 });
      const refetch = server.requests[server.requests.length - 1];
      expect(refetch.searchParams.get("select")).toContain("assignment_groups_members(*)");
    } finally {
      course.close();
    }
  });

  it("a student's course groups controller does not opt in", () => {
    const server = fakeGroupsServer([]);
    const { realtime } = fakeRealtime("student-profile");
    const course = new CourseController("student", 1, server.client, realtime, "user-2");
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internals = course.assignmentGroupsWithMembers as any;
      expect(internals._enableAutoRefetch).toBe(false);
      expect(internals._trailingReconnectRefetch).toBe(false);
    } finally {
      course.close();
    }
  });

  it("the assignment groups controller keeps its own assignment's groups only", async () => {
    const otherAssignmentGroup: Group = { ...groupB([]), id: 5, assignment_id: 99 };
    const server = fakeGroupsServer([groupA([]), otherAssignmentGroup]);
    const { realtime, send } = fakeRealtime();
    const assignment = new AssignmentController({
      client: server.client,
      assignment_id: 10,
      classRealTimeController: realtime
    });
    try {
      const groups = assignment.assignmentGroups;
      await groups.readyPromise;
      expect(groups.rows.map((g) => g.id)).toEqual([1]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((groups as any)._trailingReconnectRefetch).toBe(true);

      server.commit([groupA([]), otherAssignmentGroup, { ...groupB([]), id: 6 }]);
      send(groupsMessage([5, 6]));
      await waitFor(() => expect(groups.rows.map((g) => g.id).sort()).toEqual([1, 6]), { timeout: 3000 });
      await sleep(20);
      expect(groups.rows.map((g) => g.id).sort()).toEqual([1, 6]);
    } finally {
      assignment.close();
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
