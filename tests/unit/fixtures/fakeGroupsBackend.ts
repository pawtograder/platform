/**
 * In-memory PostgREST and realtime stand-ins for TableController tests on assignment_groups.
 * Shared by table-controller-refetch-after-write.test.tsx and table-controller-read-order.test.tsx.
 */
import { createClient } from "@supabase/supabase-js";
import TableController from "@/lib/TableController";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { BroadcastMessage, ClassRealTimeController } from "@/lib/ClassRealTimeController";
import type { ConnectionStatus } from "@/lib/PawtograderRealTimeController";

export type Member = { id: number; assignment_group_id: number; profile_id: string };
export type Group = {
  id: number;
  assignment_id: number;
  class_id: number;
  name: string;
  assignment_groups_members: Member[];
};

export const SELECT = "*, assignment_groups_members(*)";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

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

export type GatedRequest = { url: URL; method: string; body: string; release: () => void };

/**
 * A fake PostgREST for assignment_groups; other tables are empty. Each response is the table as it
 * was when the request arrived, so holding a response back models a read that happened before a
 * later write committed. PATCH applies its body to the matching group when it arrives, when its
 * response is released, or never (see setPatchMode).
 */
export function fakeGroupsServer(initial: Group[]) {
  let groups: Group[] = clone(initial);
  const requests: URL[] = [];
  let hold: Promise<void> | null = null;
  let gated: GatedRequest[] | null = null;
  let failing = false;
  let onPatch: ((groupId: number) => void) | null = null;
  let patchMode: "commit-on-arrival" | "commit-on-release" | "refuse" = "commit-on-arrival";
  let delayMs = 0;
  const client = createClient<Database>("http://localhost:54321", "test", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith("/assignment_groups")) return jsonResponse([]);
        requests.push(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (failing) {
          return { ...jsonResponse({ message: "unavailable" }), ok: false, status: 503 } as unknown as Response;
        }
        const mode = patchMode;
        const applyPatch = () => {
          const id = Number(url.searchParams.get("id")?.replace(/^eq\./, ""));
          const patch = JSON.parse(String(init?.body ?? "{}")) as Partial<Group>;
          groups = groups.map((g) => (g.id === id ? { ...g, ...patch } : g));
          onPatch?.(id);
          return clone(groups).find((g) => g.id === id);
        };
        let patched = method === "PATCH" && mode === "commit-on-arrival" ? applyPatch() : undefined;
        let rows = clone(groups);
        const inIds = url.searchParams.get("id")?.match(/^in\.\((.*)\)$/)?.[1];
        const eqId = url.searchParams.get("id")?.match(/^eq\.(.*)$/)?.[1];
        if (inIds !== undefined) {
          const wanted = new Set(inIds.split(",").map(Number));
          rows = rows.filter((g) => wanted.has(g.id));
        } else if (eqId !== undefined) {
          rows = rows.filter((g) => g.id === Number(eqId));
        }
        const assignmentId = url.searchParams.get("assignment_id")?.replace(/^eq\./, "");
        if (assignmentId) rows = rows.filter((g) => g.assignment_id === Number(assignmentId));
        const classId = url.searchParams.get("class_id")?.replace(/^eq\./, "");
        if (classId) rows = rows.filter((g) => g.class_id === Number(classId));
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? rows.length);
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs * (0.5 + Math.random())));
        if (hold) await hold;
        if (gated) {
          const queue = gated;
          await new Promise<void>((resolve) =>
            queue.push({ url, method, body: String(init?.body ?? ""), release: resolve })
          );
        }
        if (method === "PATCH") {
          if (mode === "refuse") {
            return { ...jsonResponse({ message: "refused" }), ok: false, status: 403 } as unknown as Response;
          }
          if (mode === "commit-on-release") patched = applyPatch();
          return jsonResponse(patched);
        }
        return jsonResponse(rows.slice(offset, offset + limit));
      }
    }
  });
  return {
    client,
    requests,
    get groups() {
      return clone(groups);
    },
    commit(next: Group[]) {
      groups = clone(next);
    },
    failRequests(fail: boolean) {
      failing = fail;
    },
    /** Answer each request after about `ms` (between half and one and a half times it). */
    delayResponses(ms: number) {
      delayMs = ms;
    },
    /** How PATCH requests made from now on behave; the default commits them when they arrive. */
    setPatchMode(mode: typeof patchMode) {
      patchMode = mode;
    },
    /** Called when a PATCH commits, for example to broadcast it as the database trigger would. */
    onPatch(callback: (groupId: number) => void) {
      onPatch = callback;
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
      const queue: GatedRequest[] = [];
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
export function fakeRealtime(profileId = "staff-profile") {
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
export function groupsMessage(rowIds: number[]): BroadcastMessage {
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

/** The message it sends once a transaction has named more than 500 groups. */
export function fullReloadMessage(): BroadcastMessage {
  return {
    type: "table_change",
    operation: "UPDATE",
    table: "assignment_groups",
    class_id: 1,
    affected_count: 501,
    requires_refetch: true,
    timestamp: new Date().toISOString()
  };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const groupA = (memberIds: string[]): Group => ({
  id: 1,
  assignment_id: 10,
  class_id: 1,
  name: "alpha",
  assignment_groups_members: memberIds.map((profile_id, i) => ({ id: 100 + i, assignment_group_id: 1, profile_id }))
});
export const groupB = (memberIds: string[]): Group => ({
  id: 2,
  assignment_id: 10,
  class_id: 1,
  name: "beta",
  assignment_groups_members: memberIds.map((profile_id, i) => ({ id: 200 + i, assignment_group_id: 2, profile_id }))
});

export function makeGroupsController(
  server: ReturnType<typeof fakeGroupsServer>,
  realtime?: ClassRealTimeController,
  options: {
    trailingReconnectRefetch?: boolean;
    enableAutoRefetch?: boolean;
    refetchAfterOverlappingReads?: boolean;
  } = {}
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

export function membersOf(controller: { rows: readonly { id: number }[] }, groupId: number) {
  const row = controller.rows.find((g) => g.id === groupId) as unknown as Group | undefined;
  return row?.assignment_groups_members.map((m) => m.profile_id) ?? null;
}
