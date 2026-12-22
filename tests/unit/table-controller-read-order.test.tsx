/** @jest-environment jsdom */
/**
 * Reads of the same rows (full refetches, realtime id batches, write responses, reconnect
 * recovery) can land in any order, and TableController applies whichever lands last. The two
 * group controllers opt in to `refetchAfterOverlappingReads`: when reads overlap, one full
 * refetch runs after they finish, so the rows on screen come from a read that started after all
 * of them.
 *
 * Each test holds responses at the fake server (which answers with the table as it was when the
 * request arrived) and releases them out of order. The random test does this many times and checks
 * that the cache ends up equal to the server. The last block pins the behavior of a controller
 * that does not opt in, which this option must leave alone.
 */
import { waitFor } from "@testing-library/react";
import {
  fakeGroupsServer,
  fakeRealtime,
  fullReloadMessage,
  groupA,
  groupB,
  groupsMessage,
  makeGroupsController,
  membersOf,
  sleep,
  type GatedRequest,
  type Group
} from "./fixtures/fakeGroupsBackend";

jest.mock("@/lib/bugReport/ingestGate", () => ({
  bugReportIngest: {},
  registerRowSource: jest.fn(),
  unregisterRowSource: jest.fn()
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn(), addBreadcrumb: jest.fn() }));

type Server = ReturnType<typeof fakeGroupsServer>;
type Gate = ReturnType<Server["gateResponses"]>;

const isFullFetch = (request: GatedRequest) => request.method === "GET" && !request.url.searchParams.has("id");
const isIdFetch = (request: GatedRequest) => request.method === "GET" && request.url.searchParams.has("id");
const isPatch = (request: GatedRequest) => request.method === "PATCH";
const fullFetches = (server: Server) => server.requests.filter((url) => !url.searchParams.has("id")).length;

async function releaseWhere(queue: GatedRequest[], match: (request: GatedRequest) => boolean) {
  await waitFor(() => expect(queue.some(match)).toBe(true));
  const index = queue.findIndex(match);
  const [request] = queue.splice(index, 1);
  request.release();
  await sleep(10);
}

/** Stop holding responses and answer everything still held. */
function openGate(gate: Gate) {
  gate.stop();
  gate.queue.splice(0).forEach((request) => request.release());
}

function snapshot(groups: readonly unknown[]) {
  return (groups as Group[])
    .map((g) => ({ id: g.id, name: g.name, members: g.assignment_groups_members.map((m) => m.profile_id).sort() }))
    .sort((x, y) => x.id - y.id);
}

const nameOf = (controller: { rows: readonly unknown[] }, id: number) =>
  (controller.rows as Group[]).find((g) => g.id === id)?.name;

/** A group controller with the option on, tuned so tests need not wait a second between refetches. */
function optedIn(server: Server, realtime: Parameters<typeof makeGroupsController>[1], extra = {}) {
  const controller = makeGroupsController(server, realtime, { refetchAfterOverlappingReads: true, ...extra });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (controller as any)._settleMinIntervalMs = 0;
  return controller;
}

describe("refetchAfterOverlappingReads: reads that land out of order", () => {
  it("a bulk full reload overtaken by an older row refetch is refetched", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();

      // A broadcast starts a row refetch, which reads the groups as they are now.
      send(groupsMessage([1, 2]));
      await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));

      // A statement over 500 groups commits and asks for a full reload, which reads the new state.
      server.commit([groupA(["s2"]), groupB(["s1"])]);
      send(fullReloadMessage());
      await releaseWhere(gate.queue, isFullFetch);
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s1"]));

      // The older row refetch lands last and puts the old membership back, until the refetch
      // that follows the overlap replaces it.
      const before = fullFetches(server);
      await releaseWhere(gate.queue, isIdFetch);
      openGate(gate);
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s1"]));
      expect(membersOf(controller, 1)).toEqual(["s2"]);
      expect(fullFetches(server) - before).toBe(1);
    } finally {
      controller.close();
    }
  });

  it("a row refetch overtaken by an older post-write reload is refetched", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();

      // Publish commits and the page reloads every group.
      server.commit([groupA(["s2"]), groupB(["s1"])]);
      const afterWrite = controller.refetchAllAfterWrite();
      await waitFor(() => expect(gate.queue.some(isFullFetch)).toBe(true));

      // Meanwhile another change commits and its broadcast refetches both groups.
      server.commit([groupA([]), groupB(["s1", "s2"])]);
      send(groupsMessage([1, 2]));
      await releaseWhere(gate.queue, isIdFetch);
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s1", "s2"]));

      // The reload, which read the earlier state, lands last.
      await releaseWhere(gate.queue, isFullFetch);
      await afterWrite;
      openGate(gate);
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s1", "s2"]));
      expect(membersOf(controller, 1)).toEqual([]);
    } finally {
      controller.close();
    }
  });

  it("a reconnect during a full refetch that has run over 3 s refetches after it", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, setStaffChannelState } = fakeRealtime();
    const controller = optedIn(server, realtime, { enableAutoRefetch: true, trailingReconnectRefetch: true });
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      const slow = controller.refetchAllAfterWrite();
      await waitFor(() => expect(gate.queue.some(isFullFetch)).toBe(true));
      await sleep(3100);

      // The channel drops, a change is broadcast while it is down, and it comes back.
      setStaffChannelState("errored");
      server.commit([groupA(["s1", "s2"])]);
      setStaffChannelState("joined");
      await sleep(1200);

      // The slow refetch read before the change.
      await releaseWhere(gate.queue, isFullFetch);
      await slow;
      openGate(gate);
      await waitFor(() => expect(membersOf(controller, 1)).toEqual(["s1", "s2"]), { timeout: 2000 });
    } finally {
      controller.close();
    }
  }, 15_000);

  it("a group deleted after an older full reload read it ends up deleted", async () => {
    const third: Group = { ...groupB(["s3"]), id: 3, name: "gamma" };
    const server = fakeGroupsServer([groupA(["s1"]), groupB(["s2"]), third]);
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      send(fullReloadMessage());
      await waitFor(() => expect(gate.queue.some(isFullFetch)).toBe(true));

      // Its only member moves to alpha and gamma is dissolved.
      server.commit([groupA(["s1", "s3"]), groupB(["s2"])]);
      send(groupsMessage([1, 3]));
      await releaseWhere(gate.queue, isIdFetch);
      await releaseWhere(gate.queue, isFullFetch);
      openGate(gate);
      await waitFor(() => expect(controller.rows.map((g) => g.id).sort()).toEqual([1, 2]));
      expect(membersOf(controller, 1)).toEqual(["s1", "s3"]);
    } finally {
      controller.close();
    }
  });

  it("an update whose response lands before an older row refetch is refetched", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      send(groupsMessage([1]));
      await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));

      const write = controller.update(1, { name: "renamed" } as never);
      await releaseWhere(gate.queue, isPatch);
      await write;
      await releaseWhere(gate.queue, isIdFetch);
      openGate(gate);
      await waitFor(() => expect(nameOf(controller, 1)).toBe("renamed"));
    } finally {
      controller.close();
    }
  });
});

/** Small seeded PRNG so a failing interleaving can be replayed. */
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("refetchAfterOverlappingReads: random interleavings", () => {
  const students = ["s1", "s2", "s3", "s4", "s5"];

  /** Groups 1 and 2 always exist; group 3 exists only while it has members. */
  function groupsFor(placement: Map<string, number>, current: Group[] = []): Group[] {
    const groups: Group[] = [];
    for (const id of [1, 2, 3]) {
      const members = students
        .filter((s) => placement.get(s) === id)
        .map((profile_id) => ({ id: 100 + students.indexOf(profile_id), assignment_group_id: id, profile_id }));
      if (id === 3 && members.length === 0) continue;
      const name = current.find((g) => g.id === id)?.name ?? `g${id}`;
      groups.push({ id, assignment_id: 10, class_id: 1, name, assignment_groups_members: members });
    }
    return groups;
  }

  async function run(seed: number) {
    const random = mulberry32(seed);
    const pick = <T,>(items: T[]) => items[Math.floor(random() * items.length)];
    const placement = new Map<string, number>([
      ["s1", 1],
      ["s2", 1],
      ["s3", 2]
    ]);
    const server = fakeGroupsServer(groupsFor(placement));
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    // A rename commits when the PATCH arrives, and the trigger broadcasts it.
    server.onPatch((groupId) => setTimeout(() => send(groupsMessage([groupId])), 0));
    const writes: Promise<unknown>[] = [];
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      const releaseOne = () => {
        if (gate.queue.length === 0) return;
        const [request] = gate.queue.splice(Math.floor(random() * gate.queue.length), 1);
        request.release();
      };

      for (let step = 0; step < 6; step++) {
        if (random() < 0.15) {
          // Rename a group through the controller; its response is a read too.
          writes.push(controller.update(pick([1, 2]), { name: `n${step}` } as never).catch(() => undefined));
          await sleep(3);
          continue;
        }
        // Move one student, as a publish, a student join or the instructor-move function would.
        const student = pick(students);
        const from = placement.get(student);
        const to = pick([0, 1, 2, 3].filter((g) => g !== from));
        if (to === 0) placement.delete(student);
        else placement.set(student, to);
        server.commit(groupsFor(placement, server.groups));

        // Each commit is followed by the read that its change causes.
        const trigger = random();
        if (trigger < 0.6) send(groupsMessage([from, to].filter((g): g is number => !!g)));
        else if (trigger < 0.8) send(fullReloadMessage());
        else writes.push(controller.refetchAllAfterWrite().catch(() => undefined));

        await sleep(3);
        if (random() < 0.5) releaseOne();
        await sleep(2);
      }

      // Drain: answer whatever is held, in random order, until nothing more is asked for.
      let quiet = 0;
      while (quiet < 15) {
        if (gate.queue.length > 0) {
          releaseOne();
          quiet = 0;
        } else {
          quiet++;
        }
        await sleep(3);
      }
      gate.stop();
      await Promise.all(writes);
      return { cache: snapshot(controller.rows), server: snapshot(server.groups) };
    } finally {
      controller.close();
    }
  }

  it("end with the cache equal to the server", async () => {
    const mismatches: number[] = [];
    for (let seed = 1; seed <= 40; seed++) {
      const { cache, server } = await run(seed);
      if (JSON.stringify(cache) !== JSON.stringify(server)) mismatches.push(seed);
    }
    expect(mismatches).toEqual([]);
  }, 60_000);
});

describe("refetchAfterOverlappingReads: limits", () => {
  it("under steady traffic, refetches at most once per interval and stops when traffic stops", async () => {
    const server = fakeGroupsServer([groupA(["s1"]), groupB([])]);
    server.delayResponses(30);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime, { refetchAfterOverlappingReads: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (controller as any)._settleMinIntervalMs = 200;
    try {
      await controller.readyPromise;
      const start = fullFetches(server);
      // 1.5 s of traffic: a membership change every 20 ms, and a post-write reload every 150 ms,
      // which overlaps the row refetches.
      let reloads = 0;
      for (let tick = 0; tick < 75; tick++) {
        const members = tick % 2 === 0 ? ["s1", "s2"] : ["s1"];
        server.commit([groupA(members), groupB([])]);
        send(groupsMessage([1]));
        if (tick % 8 === 0) {
          reloads++;
          void controller.refetchAllAfterWrite().catch(() => undefined);
        }
        await sleep(20);
      }
      const settles = fullFetches(server) - start - reloads;
      // No more than one per 200 ms over 1.5 s, plus the one after the traffic.
      expect(settles).toBeLessThanOrEqual(9);

      server.commit([groupA(["s1", "s3"]), groupB([])]);
      send(groupsMessage([1]));
      await sleep(1000);
      const settled = server.requests.length;
      await sleep(600);
      expect(server.requests.length).toBe(settled);
      expect(membersOf(controller, 1)).toEqual(["s1", "s3"]);
    } finally {
      controller.close();
    }
  }, 15_000);

  it("a read that never finishes delays the refetch by at most the cap, then stops counting", async () => {
    const server = fakeGroupsServer([groupA(["s1"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = controller as any;
    internals._settleMaxWaitMs = 300;
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      // A full refetch whose response never comes.
      void controller.refetchAll().catch(() => undefined);
      await waitFor(() => expect(gate.queue.filter(isFullFetch)).toHaveLength(1));
      const stuck = gate.queue.find(isFullFetch)!;

      // A change arrives; its row refetch overlaps the stuck one.
      server.commit([groupA(["s1", "s2"]), groupB([])]);
      send(groupsMessage([1]));
      await releaseWhere(gate.queue, isIdFetch);

      // The refetch after the overlap starts within the cap, though the stuck read is in flight.
      await waitFor(() => expect(gate.queue.filter(isFullFetch).length).toBe(2), { timeout: 1000 });
      const settle = gate.queue.find((request) => isFullFetch(request) && request !== stuck)!;
      gate.queue.splice(gate.queue.indexOf(settle), 1);
      settle.release();
      await waitFor(() => expect(membersOf(controller, 1)).toEqual(["s1", "s2"]));

      // Once stalled, it no longer makes every later read an overlap.
      internals._stalledReadMs = 0;
      const before = fullFetches(server);
      send(groupsMessage([1]));
      await releaseWhere(gate.queue, isIdFetch);
      await sleep(400);
      expect(fullFetches(server)).toBe(before);
    } finally {
      controller.close();
    }
  });

  it("a read that stalled and then lands late is followed by a refetch", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (controller as any)._stalledReadMs = 100;
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      // A row refetch reads the old membership and then hangs past the stall limit.
      send(groupsMessage([1, 2]));
      await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));
      await sleep(150);

      // A newer full reload, which no longer counts the stalled read as an overlap, lands first.
      server.commit([groupA(["s2"]), groupB(["s1"])]);
      send(fullReloadMessage());
      await releaseWhere(gate.queue, isFullFetch);
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s1"]));

      await releaseWhere(gate.queue, isIdFetch);
      openGate(gate);
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s1"]));
      expect(membersOf(controller, 1)).toEqual(["s2"]);
    } finally {
      controller.close();
    }
  });

  it("a getById lookup for a missing group that lands after a newer broadcast is refetched", async () => {
    const created = (members: string[]): Group => ({ ...groupB(members), id: 3, name: "gamma" });
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    try {
      await controller.readyPromise;
      // A group is created after the load; a widget asks for it before its broadcast arrives.
      server.commit([groupA(["s1"]), created(["s2"])]);
      const gate = server.gateResponses();
      controller.getById(3);
      await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));

      // Another member joins; the broadcast's refetch lands first, the older lookup last.
      server.commit([groupA(["s1"]), created(["s2", "s3"])]);
      send(groupsMessage([3]));
      await waitFor(() => expect(gate.queue.filter(isIdFetch)).toHaveLength(2));
      const [lookup, refetch] = gate.queue.splice(0, 2);
      refetch.release();
      await waitFor(() => expect(membersOf(controller, 3)).toEqual(["s2", "s3"]));
      lookup.release();
      await sleep(20);
      openGate(gate);
      await waitFor(() => expect(membersOf(controller, 3)).toEqual(["s2", "s3"]));
    } finally {
      controller.close();
    }
  });

  it("getById lookups on page load, with nothing else in flight, cost one request each", async () => {
    const server = fakeGroupsServer([groupA(["s1"]), groupB([])]);
    const { realtime } = fakeRealtime();
    const controller = optedIn(server, realtime);
    try {
      await controller.readyPromise;
      expect(server.requests).toHaveLength(1);
      // Widgets ask for groups this cache does not hold, all at once.
      await Promise.all([7, 8, 9].map((id) => controller.getByIdAsync(id)));
      await sleep(100);
      expect(server.requests).toHaveLength(4);
      expect(fullFetches(server)).toBe(1);
    } finally {
      controller.close();
    }
  });

  it("closing settles callers waiting on a refetch and cancels a pending one", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const controller = optedIn(server, realtime);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = controller as any;
    internals._settleMaxWaitMs = 10_000;
    await controller.readyPromise;
    const gate = server.gateResponses();
    void controller.refetchAll().catch(() => undefined);
    await waitFor(() => expect(gate.queue.some(isFullFetch)).toBe(true));

    // Waiting behind the refetch: a post-write reload, a full reload asked for by a broadcast,
    // and the refetch after an overlap.
    const afterWrite = controller.refetchAllAfterWrite();
    send(fullReloadMessage());
    await waitFor(() => expect(internals._followUpRefetch).not.toBeNull());
    send(groupsMessage([1]));
    await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));
    expect(internals._overlapSince).not.toBeNull();

    controller.close();
    await expect(afterWrite).resolves.toBeUndefined();
    await waitFor(() => expect(internals._followUpRefetch).toBeNull());
    const requests = server.requests.length;
    openGate(gate);
    await sleep(100);
    expect(server.requests.length).toBe(requests);
    expect(internals._settleTimer).toBeNull();
  });

  it("a 300-group publish still costs 3 requests, and 5 with the page's own reload", async () => {
    const created = Array.from({ length: 300 }, (_, i) => ({ ...groupA([`p${i}`, `q${i}`]), id: 1000 + i }));

    // The broadcasts alone: one batch of id refetches, 100 ids per request.
    let server = fakeGroupsServer([]);
    let channel = fakeRealtime();
    let controller = optedIn(server, channel.realtime);
    try {
      await controller.readyPromise;
      const before = server.requests.length;
      server.commit(created);
      for (const group of created) channel.send(groupsMessage([group.id]));
      await waitFor(() => expect(controller.rows).toHaveLength(300));
      await sleep(100);
      expect(server.requests.length - before).toBe(3);
    } finally {
      controller.close();
    }

    // With the page's reload after Publish Changes overlapping them: the reload, the batch, and
    // one refetch after the overlap.
    server = fakeGroupsServer([]);
    server.delayResponses(20);
    channel = fakeRealtime();
    controller = optedIn(server, channel.realtime);
    try {
      await controller.readyPromise;
      const before = server.requests.length;
      server.commit(created);
      const reload = controller.refetchAllAfterWrite();
      for (const group of created) channel.send(groupsMessage([group.id]));
      await reload;
      await waitFor(() => expect(controller.rows).toHaveLength(300));
      await sleep(300);
      expect(server.requests.length - before).toBe(5);
    } finally {
      controller.close();
    }
  });
});

describe("closing any controller", () => {
  it("settles a post-write reload waiting on a batch of row refetches", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    await controller.readyPromise;
    const gate = server.gateResponses();
    send(groupsMessage([1]));
    await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));
    const afterWrite = controller.refetchAllAfterWrite();
    // Let it start waiting on the batch.
    await sleep(20);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((controller as any)._batchProcessing).not.toBeNull();
    controller.close();
    const outcome = await Promise.race([afterWrite.then(() => "settled"), sleep(500).then(() => "waiting")]);
    expect(outcome).toBe("settled");
    openGate(gate);
  });

  it("drops a row refetch that lands after close", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    await controller.readyPromise;
    const gate = server.gateResponses();
    server.commit([groupA(["s1", "s2"])]);
    send(groupsMessage([1]));
    await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));
    controller.close();
    openGate(gate);
    await sleep(50);
    expect(membersOf(controller, 1)).toEqual(["s1"]);
  });
});

describe("a controller without the option keeps its behavior", () => {
  it("keeps a successful edit that a row refetch read before it committed", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      server.setPatchMode("commit-on-release");
      const write = controller.update(1, { name: "edited" } as never);
      await waitFor(() => expect(gate.queue.some(isPatch)).toBe(true));

      // A row refetch reads the row before the edit commits, and lands first.
      send(groupsMessage([1]));
      await releaseWhere(gate.queue, isIdFetch);
      await releaseWhere(gate.queue, isPatch);
      await write;
      openGate(gate);
      expect(nameOf(controller, 1)).toBe("edited");
    } finally {
      controller.close();
    }
  });

  it("shows the saved value after two refused edits, whichever refusal lands first", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const controller = makeGroupsController(server);
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      server.setPatchMode("refuse");
      const first = controller.update(1, { name: "first" } as never);
      const second = controller.update(1, { name: "second" } as never);
      await waitFor(() => expect(gate.queue.filter(isPatch)).toHaveLength(2));
      const patchNaming = (name: string) => gate.queue.find((request) => request.body.includes(name))!;
      const firstPatch = patchNaming("first");
      const secondPatch = patchNaming("second");
      gate.queue.splice(0);
      // The second refusal lands first and restores the first, still unsaved, edit.
      secondPatch.release();
      await expect(second).rejects.toBeTruthy();
      firstPatch.release();
      await expect(first).rejects.toBeTruthy();
      openGate(gate);
      expect(nameOf(controller, 1)).toBe("alpha");
      expect((controller.rows[0] as unknown as { __db_pending: boolean }).__db_pending).toBe(false);
    } finally {
      controller.close();
    }
  });

  it("keeps a getById row outside its query that lands after a full refetch", async () => {
    const otherClass: Group = { ...groupB(["s9"]), id: 9, class_id: 2 };
    const server = fakeGroupsServer([groupA(["s1"]), otherClass]);
    const controller = makeGroupsController(server);
    try {
      await controller.readyPromise;
      expect(controller.rows.map((g) => g.id)).toEqual([1]);
      const gate = server.gateResponses();
      const listener = jest.fn();
      controller.getById(9, listener);
      await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));
      const refetch = controller.refetchAll();
      await releaseWhere(gate.queue, isFullFetch);
      await refetch;
      await releaseWhere(gate.queue, isIdFetch);
      openGate(gate);
      await waitFor(() => expect(listener).toHaveBeenCalledWith(expect.objectContaining({ id: 9 })));
      expect(controller.rows.map((g) => g.id).sort()).toEqual([1, 9]);
    } finally {
      controller.close();
    }
  });
});
