/**
 * Orderings from the maintainer's review of PR #1531 (items 1 and 3), run against the real
 * TableController with an in-memory PostgREST. Both came from layers an earlier revision added
 * (bulk-refresh jitter, settling reloads); these pin that the groups fix does not bring them back.
 *
 * 1. A bulk change that asks for a refresh must reach every row, even when a single-row refresh
 *    that was already pending lands first and raises the `updated_at` watermark.
 * 3. Steady broadcasts must not chain full reloads.
 *
 * Every controller here uses default options: the ordering applies to all tables.
 */
import { createClient } from "@supabase/supabase-js";
import TableController from "@/lib/TableController";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { BroadcastMessage } from "@/lib/ClassRealTimeController";
import {
  fakeGroupsServer,
  fakeRealtime,
  groupA,
  groupB,
  groupsMessage,
  makeGroupsController,
  sleep,
  type Group
} from "./fixtures/fakeGroupsBackend";

jest.mock("@sentry/nextjs", () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  addBreadcrumb: jest.fn()
}));

jest.setTimeout(30000);

type ReviewAssignment = {
  id: number;
  class_id: number;
  assignee_profile_id: string;
  due_date: string;
  updated_at: string;
};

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

/** A fake PostgREST for review_assignments: id in./eq., class_id eq., updated_at gt., offset/limit. */
function fakeReviewAssignmentsServer(initial: ReviewAssignment[]) {
  let rows = initial.map((r) => ({ ...r }));
  const requests: URL[] = [];
  const client = createClient<Database>("http://localhost:54321", "test", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith("/review_assignments")) return jsonResponse([]);
        requests.push(url);
        let result = rows.map((r) => ({ ...r }));
        const id = url.searchParams.get("id");
        const inIds = id?.match(/^in\.\((.*)\)$/)?.[1];
        if (inIds !== undefined) {
          const wanted = new Set(inIds.split(",").map(Number));
          result = result.filter((r) => wanted.has(r.id));
        } else if (id?.startsWith("eq.")) {
          result = result.filter((r) => r.id === Number(id.slice(3)));
        }
        const classId = url.searchParams.get("class_id")?.replace(/^eq\./, "");
        if (classId) result = result.filter((r) => r.class_id === Number(classId));
        const since = url.searchParams.get("updated_at")?.match(/^gt\.(.*)$/)?.[1];
        if (since) result = result.filter((r) => new Date(r.updated_at).getTime() > new Date(since).getTime());
        result.sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id - b.id);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? result.length);
        // Answer on a later turn of the event loop, as a network round trip would.
        await sleep(5);
        return jsonResponse(result.slice(offset, offset + limit));
      }
    }
  });
  return {
    client,
    requests,
    /** Commit an UPDATE of `ids` in one transaction: every row gets the transaction's now(). */
    update(ids: number[], patch: Partial<ReviewAssignment>, now: Date) {
      const wanted = new Set(ids);
      rows = rows.map((r) => (wanted.has(r.id) ? { ...r, ...patch, updated_at: now.toISOString() } : r));
    }
  };
}

function reviewAssignmentsMessage(fields: Partial<BroadcastMessage>): BroadcastMessage {
  return {
    type: "table_change",
    operation: "UPDATE",
    table: "review_assignments",
    class_id: 1,
    timestamp: new Date().toISOString(),
    ...fields
  } as BroadcastMessage;
}

describe("item 1: a bulk refresh after a pending single-row refresh", () => {
  afterEach(() => jest.restoreAllMocks());

  it("reaches all 50 rows of a 50-row review_assignments update", async () => {
    const t0 = new Date("2026-12-01T12:00:00.000Z");
    const ids = Array.from({ length: 50 }, (_, i) => i + 1);
    const server = fakeReviewAssignmentsServer(
      ids.map((id) => ({
        id,
        class_id: 1,
        assignee_profile_id: `grader-${id}`,
        due_date: "2026-12-10T00:00:00.000Z",
        updated_at: t0.toISOString()
      }))
    );
    const { realtime, send } = fakeRealtime();
    const controller = new TableController({
      client: server.client,
      table: "review_assignments",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: server.client.from("review_assignments").select("*").eq("class_id", 1) as any,
      classRealTimeController: realtime,
      debounceInterval: 50,
      debounceJitter: 100
    });
    await controller.readyPromise;

    // The batch timer draws first (no extra delay), the bulk refresh second (90 ms of its 100).
    const draws = [0, 0.9];
    jest.spyOn(Math, "random").mockImplementation(() => draws.shift() ?? 0.5);

    // A grader's row changes on its own; its single-row refresh is pending in the batch.
    server.update([7], { assignee_profile_id: "grader-7b" }, new Date(t0.getTime() + 10_000));
    send(reviewAssignmentsMessage({ row_ids: [7], affected_count: 1, requires_refetch: false }));
    await sleep(40);
    // Then an instructor extends every review's due date in one statement: 50 rows, one now().
    const newDue = "2026-12-17T00:00:00.000Z";
    server.update(ids, { due_date: newDue }, new Date(t0.getTime() + 20_000));
    send(reviewAssignmentsMessage({ affected_count: 50, requires_refetch: true }));

    await sleep(600);
    const updated = (controller.rows as unknown as ReviewAssignment[]).filter((r) => r.due_date === newDue);
    expect(updated.length).toBe(50);
    controller.close();
  });
});

/** Full reads are GETs without an id filter; id refetches and lookups filter by id. */
const isFullRead = (url: URL, method = "GET") => method === "GET" && !url.searchParams.has("id");

describe("item 3: steady broadcasts after one overlap", () => {
  it("cost at most one full reload beyond the one that overlapped", async () => {
    const server = fakeGroupsServer([groupA(["s1"]), groupB(["s2"])]);
    const rt = fakeRealtime();
    const controller = makeGroupsController(server, rt.realtime);
    await controller.readyPromise;
    const fullReadsBefore = server.requests.filter((u) => isFullRead(u)).length;
    server.delayResponses(150);

    const rename = (id: number, name: string) => {
      server.commit(server.groups.map((g) => (g.id === id ? { ...g, name } : g)));
      rt.send(groupsMessage([id]));
    };

    // One reload that a broadcast's row refetch overlaps.
    void controller.refetchAll();
    rename(1, "alpha-0");
    // Then a broadcast every 100 ms for 5 s, as during a TA's bulk edits.
    for (let i = 1; i <= 50; i++) {
      await sleep(100);
      rename(i % 2 === 0 ? 1 : 2, `name-${i}`);
    }
    await sleep(3000);

    const names = Object.fromEntries((controller.rows as unknown as Group[]).map((g) => [g.id, g.name]));
    expect(names).toEqual(Object.fromEntries(server.groups.map((g) => [g.id, g.name])));
    const fullReloads = server.requests.filter((u) => isFullRead(u)).length - fullReadsBefore;
    expect(fullReloads).toBeLessThanOrEqual(2);
    controller.close();
  });
});
