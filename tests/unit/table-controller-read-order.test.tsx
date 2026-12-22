/** @jest-environment jsdom */
/**
 * TableController runs independent reads of the same rows: the initial load, full and incremental
 * refetches, realtime id batches, single-row fetches and reconnect recovery. Their responses can
 * arrive in any order. A response must never overwrite a row with data read before the row's
 * current data, and a full snapshot must not bring back a row that a later read found deleted.
 *
 * Each test holds responses at the fake server (which answers with the table as it was when the
 * request arrived) and releases them out of order. The last test does this at random, mixing
 * membership changes with the reads they cause and renames through update(), and checks that the
 * cache ends up equal to the server.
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

const isFullFetch = (request: GatedRequest) => request.method === "GET" && !request.url.searchParams.has("id");
const isIdFetch = (request: GatedRequest) => request.method === "GET" && request.url.searchParams.has("id");

async function releaseWhere(queue: GatedRequest[], match: (request: GatedRequest) => boolean) {
  await waitFor(() => expect(queue.some(match)).toBe(true));
  const index = queue.findIndex(match);
  const [request] = queue.splice(index, 1);
  request.release();
  await sleep(10);
}

function snapshot(groups: readonly unknown[]) {
  return (groups as Group[])
    .map((g) => ({ id: g.id, name: g.name, members: g.assignment_groups_members.map((m) => m.profile_id).sort() }))
    .sort((x, y) => x.id - y.id);
}

describe("reads that finish out of order", () => {
  it("a full reload is not overwritten by a row refetch that read before it", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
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

      // The older row refetch lands last.
      await releaseWhere(gate.queue, isIdFetch);
      gate.stop();
      expect(membersOf(controller, 1)).toEqual(["s2"]);
      expect(membersOf(controller, 2)).toEqual(["s1"]);
    } finally {
      controller.close();
    }
  });

  it("a row refetch is not overwritten by a post-write reload that read before it", async () => {
    const server = fakeGroupsServer([groupA(["s1", "s2"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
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
      gate.stop();
      expect(membersOf(controller, 1)).toEqual([]);
      expect(membersOf(controller, 2)).toEqual(["s1", "s2"]);
    } finally {
      controller.close();
    }
  });

  it("a reconnect during a full refetch that has run over 3 s still refetches afterwards", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, setStaffChannelState } = fakeRealtime();
    const controller = makeGroupsController(server, realtime, {
      enableAutoRefetch: true,
      trailingReconnectRefetch: true
    });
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
      gate.stop();
      gate.queue.splice(0).forEach((request) => request.release());
      await waitFor(() => expect(membersOf(controller, 1)).toEqual(["s1", "s2"]), { timeout: 2000 });
    } finally {
      controller.close();
    }
  }, 15_000);

  it("a group deleted after a full reload read it stays deleted", async () => {
    const third: Group = { ...groupB(["s3"]), id: 3, name: "gamma" };
    const server = fakeGroupsServer([groupA(["s1"]), groupB(["s2"]), third]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      send(fullReloadMessage());
      await waitFor(() => expect(gate.queue.some(isFullFetch)).toBe(true));

      // Its only member moves to alpha and gamma is dissolved.
      server.commit([groupA(["s1", "s3"]), groupB(["s2"])]);
      send(groupsMessage([1, 3]));
      await releaseWhere(gate.queue, isIdFetch);
      await waitFor(() => expect(membersOf(controller, 3)).toBeNull());

      await releaseWhere(gate.queue, isFullFetch);
      gate.stop();
      expect(membersOf(controller, 3)).toBeNull();
      expect(membersOf(controller, 1)).toEqual(["s1", "s3"]);
      expect(controller.rows.map((g) => g.id).sort()).toEqual([1, 2]);
    } finally {
      controller.close();
    }
  });

  it("an incremental catch-up is not applied over a row refetch that read after it", async () => {
    const server = fakeGroupsServer([groupA(["s1"]), groupB([])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime, { enableAutoRefetch: true });
    try {
      await controller.readyPromise;
      // Pretend the rows carry updated_at, so catch-ups ask only for rows past the watermark.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (controller as any)._maxUpdatedAtMs = 1;
      const gate = server.gateResponses();
      const catchUp = controller.catchUpSinceWatermark();
      await waitFor(() => expect(gate.queue.some(isFullFetch)).toBe(true));

      server.commit([groupA([]), groupB(["s1"])]);
      send(groupsMessage([1, 2]));
      await releaseWhere(gate.queue, isIdFetch);
      await waitFor(() => expect(membersOf(controller, 2)).toEqual(["s1"]));

      await releaseWhere(gate.queue, isFullFetch);
      await catchUp;
      gate.stop();
      expect(membersOf(controller, 1)).toEqual([]);
      expect(membersOf(controller, 2)).toEqual(["s1"]);
    } finally {
      controller.close();
    }
  });

  it("an optimistic update is not overwritten by a row refetch that read before it", async () => {
    const server = fakeGroupsServer([groupA(["s1"])]);
    const { realtime, send } = fakeRealtime();
    const controller = makeGroupsController(server, realtime);
    try {
      await controller.readyPromise;
      const gate = server.gateResponses();
      send(groupsMessage([1]));
      await waitFor(() => expect(gate.queue.some(isIdFetch)).toBe(true));

      const write = controller.update(1, { name: "renamed" } as never);
      await releaseWhere(gate.queue, (request) => request.method === "PATCH");
      await write;
      expect((controller.rows[0] as unknown as Group).name).toBe("renamed");

      await releaseWhere(gate.queue, isIdFetch);
      gate.stop();
      expect((controller.rows[0] as unknown as Group).name).toBe("renamed");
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

describe("random interleavings", () => {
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
    const controller = makeGroupsController(server, realtime);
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
          // Rename a group through the controller. Its response is a read too, which can reach
          // the server before or after another read started in the same tick.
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
