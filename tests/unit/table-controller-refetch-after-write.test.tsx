/** @jest-environment jsdom */
/**
 * Manage Groups showed stale groups (#1279). These cover the TableController behaviors behind it:
 * - refetchAll() refuses a second call within 3 s, returns an in-flight refetch that read before the
 *   write committed, and swallows errors. refetchAllAfterWrite() waits for the refetch in flight,
 *   then fetches every row; it rejects on failure or after its time limit and stops waiting when
 *   the controller closes.
 * - assignment_groups broadcasts (shaped like broadcast_assignment_groups_statement's; the SQL side
 *   is pinned by tests/e2e/assignment-groups-realtime-db.spec.ts) refetch exactly the named groups,
 *   and the messages of one publish merge into one batch.
 * - the two group controllers catch up after a staff reconnect; students' do not.
 */
import { waitFor } from "@testing-library/react";
import { CourseController } from "@/hooks/useCourseController";
import { AssignmentController } from "@/hooks/useAssignment";
import {
  SELECT,
  bulkReloadMessage,
  fakeGroupsServer,
  fakeRealtime,
  groupA,
  groupB,
  groupsMessage,
  makeGroupsController,
  membersOf,
  sleep,
  type Group
} from "./fixtures/fakeGroupsBackend";

jest.mock("@/lib/bugReport/ingestGate", () => ({
  bugReportIngest: {},
  registerRowSource: jest.fn(),
  unregisterRowSource: jest.fn()
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn(), addBreadcrumb: jest.fn() }));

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

  it("leaves reporting a failed reload to its caller, while refetchAll() still reports its own", async () => {
    const captureException = jest.requireMock("@sentry/nextjs").captureException as jest.Mock;
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    try {
      await controller.readyPromise;
      server.failRequests(true);
      captureException.mockClear();
      await expect(controller.refetchAllAfterWrite()).rejects.toBeTruthy();
      expect(captureException).not.toHaveBeenCalled();
      await controller.refetchAll();
      expect(captureException).toHaveBeenCalledTimes(1);
    } finally {
      controller.close();
    }
  });

  it("gives up on a stalled refetch after its time limit, and fetches nothing later", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    try {
      await controller.readyPromise;
      const release = server.holdResponses();
      const stalled = controller.refetchAll();
      await waitFor(() => expect(server.requests).toHaveLength(2));
      server.commit([groupA(["s1", "s2"])]);
      await expect(controller.refetchAllAfterWrite(50)).rejects.toThrow(/longer than 50 ms/);
      release();
      await stalled;
      await sleep(20);
      expect(server.requests).toHaveLength(2);
    } finally {
      controller.close();
    }
  });

  it("aborts its own request at the time limit, and the aborted reload applies nothing", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    try {
      await controller.readyPromise;
      server.commit([groupA(["s1", "s2"])]);
      const release = server.holdResponses();
      const reload = controller.refetchAllAfterWrite(300);
      await waitFor(() => expect(server.requests).toHaveLength(2), { interval: 5 });
      const signal = server.signals[1];
      expect(signal?.aborted).toBe(false);
      await expect(reload).rejects.toThrow(/longer than 300 ms/);
      expect(signal?.aborted).toBe(true);
      release();
      await sleep(20);
      expect(membersOf(controller, 1)).toEqual(["s1"]);
      expect(controller.isRefetching).toBe(false);
    } finally {
      controller.close();
    }
  });

  it("aborts its request when the controller closes, resolves, and applies nothing", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    await controller.readyPromise;
    server.commit([groupA(["s1", "s2"])]);
    const release = server.holdResponses();
    const reload = controller.refetchAllAfterWrite();
    await waitFor(() => expect(server.requests).toHaveLength(2));
    controller.close();
    expect(server.signals[1]?.aborted).toBe(true);
    await expect(reload).resolves.toBeUndefined();
    release();
    await sleep(20);
    expect(membersOf(controller, 1)).toEqual(["s1"]);
    expect(server.requests).toHaveLength(2);
  });

  it("resolves when the controller closes while it waits", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    await controller.readyPromise;
    const release = server.holdResponses();
    void controller.refetchAll();
    await waitFor(() => expect(server.requests).toHaveLength(2));
    const afterWrite = controller.refetchAllAfterWrite();
    controller.close();
    await expect(afterWrite).resolves.toBeUndefined();
    release();
    await sleep(20);
    expect(server.requests).toHaveLength(2);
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

  for (const count of [10, 11, 49, 300]) {
    it(`a publish of ${count} groups ends with every group, reloading fully only past 10`, async () => {
      // The trigger names at most 10 groups one by one, then sends one BULK_UPDATE whose
      // affected_count (11) is below the 50 other tables use for bulk messages.
      const created = Array.from({ length: count }, (_, i) => ({ ...groupA([`p${i}`]), id: 1000 + i, name: `g${i}` }));
      const server = fakeGroupsServer([]);
      const { realtime, send } = fakeRealtime();
      const controller = makeGroupsController(server, realtime);
      try {
        await controller.readyPromise;
        const before = server.requests.length;
        server.commit(created);
        for (const group of created.slice(0, 10)) send(groupsMessage([group.id]));
        if (count > 10) send(bulkReloadMessage(11));
        await waitFor(() => expect(controller.rows).toHaveLength(count));
        await sleep(50);
        const reads = server.requests.slice(before);
        const fullReloads = reads.filter((url) => !url.searchParams.has("id")).length;
        expect(fullReloads).toBe(count > 10 ? 1 : 0);
        expect(reads.length).toBeLessThanOrEqual(2);
        expect(membersOf(controller, 1000 + count - 1)).toEqual([`p${count - 1}`]);
      } finally {
        controller.close();
      }
    });
  }

  it("merge the messages of one publish into one batch of refetches", async () => {
    // publish_assignment_group_changes writes one statement per group and per member; the trigger
    // sends each group id once per transaction, up to MAX_IDS (10) one-id messages.
    const created = Array.from({ length: 10 }, (_, i) => ({ ...groupA([`p${i}`, `q${i}`]), id: 1000 + i }));
    const server = fakeGroupsServer([]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;
      const before = server.requests.length;
      server.commit(created);
      for (const group of created) send(groupsMessage([group.id]));
      await waitFor(() => expect(controller.rows).toHaveLength(10));
      await sleep(20);
      expect(server.requests.length - before).toBe(1);
    } finally {
      controller.close();
    }
  });
});

/**
 * Moves Date.now ahead, as if the page had been open a while: a controller skips a reconnect
 * refetch within 3 s of its last fetch, and the initial load has only just finished.
 */
function clockAhead(ms: number) {
  const realNow = Date.now.bind(Date);
  return jest.spyOn(Date, "now").mockImplementation(() => realNow() + ms);
}

/**
 * Fakes only the timer functions, so the 1 s reconnect debounce can be run out without waiting
 * for it. Date stays real: clockAhead's spy is what the controller's 3 s check reads.
 */
function fakeTimersOnly() {
  jest.useFakeTimers({
    doNotFake: [
      "Date",
      "hrtime",
      "nextTick",
      "performance",
      "queueMicrotask",
      "setImmediate",
      "clearImmediate",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback"
    ]
  });
}

const fullReads = (requests: URL[]) => requests.filter((url) => !url.searchParams.has("id"));

describe("group controller wiring", () => {
  it("the course groups controller embeds members and reloads every group after a staff reconnect", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send, setChannelState } = fakeRealtime();
    const course = new CourseController("instructor", 1, server.client, realtime, "user-1");
    let clock: jest.SpyInstance | undefined;
    try {
      const groups = course.assignmentGroupsWithMembers;
      await groups.readyPromise;
      setChannelState("joined");

      server.commit([groupA(["s1", "s2"])]);
      send(groupsMessage([1]));
      await waitFor(() => expect(membersOf(groups, 1)).toEqual(["s1", "s2"]), { timeout: 3000 });
      const refetch = server.requests[server.requests.length - 1];
      expect(refetch.searchParams.get("select")).toContain("assignment_groups_members(*)");

      // Changes made while the staff channel is down are never broadcast to this tab.
      setChannelState("closed");
      server.commit([groupA(["s2"]), groupB(["s1"])]);
      clock = clockAhead(10_000);
      const before = server.requests.length;
      setChannelState("joined");
      await waitFor(() => expect(membersOf(groups, 2)).toEqual(["s1"]), { timeout: 3000 });
      expect(membersOf(groups, 1)).toEqual(["s2"]);
      expect(fullReads(server.requests.slice(before))).toHaveLength(1);
    } finally {
      clock?.mockRestore();
      course.close();
    }
  });

  it("a student's course groups controller does not reload when their channels reconnect", async () => {
    const server = fakeGroupsServer([groupA(["student-profile"])]);
    const { realtime, setChannelState } = fakeRealtime("student-profile");
    const course = new CourseController("student", 1, server.client, realtime, "user-2");
    let clock: jest.SpyInstance | undefined;
    try {
      const groups = course.assignmentGroupsWithMembers;
      await groups.readyPromise;
      setChannelState("joined");
      setChannelState("closed");
      server.commit([groupA(["student-profile", "s2"])]);
      clock = clockAhead(10_000);
      const before = server.requests.length;
      fakeTimersOnly();
      setChannelState("joined");
      // Run out the 1 s reconnect debounce: a staff controller has sent its reload by then.
      await jest.advanceTimersByTimeAsync(1100);
      expect(server.requests.slice(before)).toHaveLength(0);
      expect(membersOf(groups, 1)).toEqual(["student-profile"]);
    } finally {
      jest.useRealTimers();
      clock?.mockRestore();
      course.close();
    }
  });

  it("the assignment groups controller keeps its own assignment's groups only, and reloads them after a staff reconnect", async () => {
    const otherAssignmentGroup: Group = { ...groupB([]), id: 5, assignment_id: 99 };
    const server = fakeGroupsServer([groupA([]), otherAssignmentGroup]);
    const { realtime, send, setChannelState } = fakeRealtime();
    const assignment = new AssignmentController({
      client: server.client,
      assignment_id: 10,
      classRealTimeController: realtime
    });
    let clock: jest.SpyInstance | undefined;
    try {
      const groups = assignment.assignmentGroups;
      await groups.readyPromise;
      setChannelState("joined");
      expect(groups.rows.map((g) => g.id)).toEqual([1]);

      server.commit([groupA([]), otherAssignmentGroup, { ...groupB([]), id: 6 }]);
      send(groupsMessage([5, 6]));
      await waitFor(() => expect(groups.rows.map((g) => g.id).sort()).toEqual([1, 6]), { timeout: 3000 });
      await sleep(20);
      expect(groups.rows.map((g) => g.id).sort()).toEqual([1, 6]);

      setChannelState("closed");
      server.commit([groupA(["s1"]), otherAssignmentGroup, { ...groupB([]), id: 6 }]);
      clock = clockAhead(10_000);
      const before = server.requests.length;
      setChannelState("joined");
      await waitFor(() => expect(membersOf(groups, 1)).toEqual(["s1"]), { timeout: 3000 });
      const reloads = fullReads(server.requests.slice(before));
      expect(reloads).toHaveLength(1);
      expect(reloads[0].searchParams.get("assignment_id")).toBe("eq.10");
      expect(groups.rows.map((g) => g.id).sort()).toEqual([1, 6]);
    } finally {
      clock?.mockRestore();
      assignment.close();
    }
  });
});

describe("a student's assignment groups controller", () => {
  it("does not reload when their channels reconnect (students get no assignment_groups broadcasts)", async () => {
    const server = fakeGroupsServer([groupA(["student-profile"])]);
    const { realtime, setChannelState } = fakeRealtime("student-profile");
    const assignment = new AssignmentController({
      client: server.client,
      assignment_id: 10,
      classRealTimeController: realtime
    });
    let clock: jest.SpyInstance | undefined;
    try {
      const groups = assignment.assignmentGroups;
      await groups.readyPromise;
      setChannelState("joined");
      setChannelState("closed");
      server.commit([groupA(["student-profile", "s2"])]);
      clock = clockAhead(10_000);
      const before = server.requests.length;
      fakeTimersOnly();
      setChannelState("joined");
      // Run out the 1 s reconnect debounce: a staff controller has sent its reload by then.
      await jest.advanceTimersByTimeAsync(1100);
      expect(server.requests.slice(before)).toHaveLength(0);
      expect(membersOf(groups, 1)).toEqual(["student-profile"]);
    } finally {
      jest.useRealTimers();
      clock?.mockRestore();
      assignment.close();
    }
  });
});
