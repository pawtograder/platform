/**
 * @jest-environment node
 *
 * Tests real OfficeHoursController + TableController realtime broadcast and sync behavior for:
 * - #1490: group help_request_students co-member INSERTs and private-request ID-only eviction
 *          DELETEs delivered through ClassRealTimeController (class:<class_id>:user:<profile_id>)
 * - #1491: help_request_file_references staff broadcasts delivered through
 *          OfficeHoursRealTimeController (help_queues:<class_id>:staff), and
 *          OfficeHoursController.refreshFileReferencesForHelpRequest() catching up a tab whose
 *          cache loaded before a new request was created
 */
import { createClient, SupabaseClient } from "@supabase/supabase-js";

import { OfficeHoursController } from "@/hooks/useOfficeHoursRealtime";
import type { ClassRealTimeController } from "@/lib/ClassRealTimeController";
import type { OfficeHoursRealTimeController } from "@/lib/OfficeHoursRealTimeController";
import type { ConnectionStatus } from "@/lib/PawtograderRealTimeController";
import type { Database } from "@/utils/supabase/SupabaseTypes";

type BroadcastCallback = (message: Record<string, unknown>) => void;

function makeFakeRealtimeHub() {
  const tableListeners = new Map<string, Set<BroadcastCallback>>();
  const genericListeners = new Set<BroadcastCallback>();

  const waitForLeaseMock = jest.fn(async () => true);
  const isLeasedMock = jest.fn(() => true);

  return {
    isClosed: false,
    isStaff: false,
    profileId: "student-bob",
    isHelpRequestChannelLeased: isLeasedMock,
    waitForHelpRequestChannelLease: waitForLeaseMock,
    subscribe(_filter: unknown, callback: BroadcastCallback) {
      genericListeners.add(callback);
      return () => {
        genericListeners.delete(callback);
      };
    },
    subscribeToTable(table: string, callback: BroadcastCallback) {
      let set = tableListeners.get(table);
      if (!set) {
        set = new Set();
        tableListeners.set(table, set);
      }
      set.add(callback);
      return () => {
        set!.delete(callback);
      };
    },
    subscribeToTableForSubmission(table: string, _submissionId: number, callback: BroadcastCallback) {
      return this.subscribeToTable(table, callback);
    },
    subscribeToStatus() {
      return () => {};
    },
    getConnectionStatus(): ConnectionStatus {
      return { overall: "connected", channels: [], lastUpdate: new Date() };
    },
    close() {
      this.isClosed = true;
    },
    emit(table: string, message: Record<string, unknown>) {
      for (const cb of tableListeners.get(table) ?? []) {
        cb(message);
      }
      for (const cb of genericListeners) {
        cb(message);
      }
    }
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: { "Content-Type": "application/json" }
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("OfficeHoursController realtime roster & file-reference sync (#1490, #1491)", () => {
  it("delivers group co-member inserts and ID-only private eviction deletes via classRealTimeController (#1490)", async () => {
    const classRt = makeFakeRealtimeHub();
    const ohRt = makeFakeRealtimeHub();

    const fetchStub = jest.fn(async () => jsonResponse([]));
    const client = createClient<Database>("http://localhost:54321", "test-anon-key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: fetchStub as unknown as typeof fetch }
    }) as SupabaseClient<Database>;

    const controller = new OfficeHoursController(
      42,
      client,
      classRt as unknown as ClassRealTimeController,
      ohRt as unknown as OfficeHoursRealTimeController
    );

    try {
      const roster = controller.helpRequestStudents;
      await roster.readyPromise;
      expect(roster.rows).toHaveLength(0);

      // Simulate broadcast_help_request_students_to_member delivering Bob's own row (INSERT)
      // and Alice's existing co-member row (UPDATE upsert) onto class:42:user:student-bob.
      const bobRow = {
        id: 202,
        class_id: 42,
        help_request_id: 900,
        profile_id: "student-bob",
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z"
      };
      const aliceRow = {
        id: 201,
        class_id: 42,
        help_request_id: 900,
        profile_id: "student-alice",
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z"
      };

      classRt.emit("help_request_students", {
        type: "table_change",
        operation: "INSERT",
        table: "help_request_students",
        row_id: bobRow.id,
        help_request_id: 900,
        class_id: 42,
        data: bobRow,
        timestamp: "2026-12-20T00:00:01Z"
      });
      classRt.emit("help_request_students", {
        type: "table_change",
        operation: "UPDATE",
        table: "help_request_students",
        row_id: aliceRow.id,
        help_request_id: 900,
        class_id: 42,
        data: aliceRow,
        timestamp: "2026-12-20T00:00:01Z"
      });
      // Duplicate delivery (e.g. if also subscribed to help_request:900) must not create duplicates.
      ohRt.emit("help_request_students", {
        type: "request_change",
        operation: "INSERT",
        table: "help_request_students",
        row_id: bobRow.id,
        help_request_id: 900,
        class_id: 42,
        data: bobRow,
        timestamp: "2026-12-20T00:00:01Z"
      });

      await waitForCondition(() => roster.rows.length === 2);
      expect(roster.rows.map((r) => r.profile_id).sort()).toEqual(["student-alice", "student-bob"]);

      // Simulate staff reassigning row 201 from Alice to Carol via UPDATE: sending operation "UPDATE"
      // upserts row 201 in place even though row 201 is already cached under Alice's profile_id.
      const reassignedRow = {
        ...aliceRow,
        profile_id: "student-carol",
        updated_at: "2026-12-20T00:00:01.500Z"
      };
      classRt.emit("help_request_students", {
        type: "table_change",
        operation: "UPDATE",
        table: "help_request_students",
        row_id: reassignedRow.id,
        help_request_id: 900,
        class_id: 42,
        data: reassignedRow,
        timestamp: "2026-12-20T00:00:01.500Z"
      });

      await waitForCondition(() => roster.rows.some((r) => r.id === 201 && r.profile_id === "student-carol"));
      expect(roster.rows.map((r) => r.profile_id).sort()).toEqual(["student-bob", "student-carol"]);

      // Simulate Bob being removed from a private request: Bob receives DELETE for his own row
      // and an ID-only DELETE (no data) for the co-member row.
      classRt.emit("help_request_students", {
        type: "table_change",
        operation: "DELETE",
        table: "help_request_students",
        row_id: bobRow.id,
        help_request_id: 900,
        class_id: 42,
        data: bobRow,
        timestamp: "2026-12-20T00:00:02Z"
      });
      classRt.emit("help_request_students", {
        type: "table_change",
        operation: "DELETE",
        table: "help_request_students",
        row_id: reassignedRow.id,
        help_request_id: 900,
        class_id: 42,
        timestamp: "2026-12-20T00:00:02Z"
      });

      await waitForCondition(() => roster.rows.length === 0);
      expect(roster.rows).toHaveLength(0);
    } finally {
      controller.close();
    }
  });

  it("receives staff file-reference broadcasts on an already-loaded cache (#1491)", async () => {
    const classRt = makeFakeRealtimeHub();
    const ohRt = makeFakeRealtimeHub();
    ohRt.isStaff = true;

    const existingRef = {
      id: 10,
      class_id: 42,
      help_request_id: 100,
      assignment_id: 7,
      submission_id: 50,
      submission_file_id: 500,
      line_number: 12,
      created_at: "2026-12-20T00:00:00Z"
    };
    const fetchStub = jest.fn(async () => jsonResponse([existingRef]));
    const client = createClient<Database>("http://localhost:54321", "test-anon-key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: fetchStub as unknown as typeof fetch }
    }) as SupabaseClient<Database>;

    const controller = new OfficeHoursController(
      42,
      client,
      classRt as unknown as ClassRealTimeController,
      ohRt as unknown as OfficeHoursRealTimeController
    );

    try {
      const fileRefs = controller.helpRequestFileReferences;
      await fileRefs.readyPromise;
      expect(fileRefs.rows.map((r) => r.id)).toEqual([10]);

      const newRef = {
        id: 11,
        class_id: 42,
        help_request_id: 101,
        assignment_id: 7,
        submission_id: 51,
        submission_file_id: 501,
        line_number: 34,
        created_at: "2026-12-20T00:01:00Z"
      };
      ohRt.emit("help_request_file_references", {
        type: "request_change",
        operation: "INSERT",
        table: "help_request_file_references",
        row_id: newRef.id,
        help_request_id: newRef.help_request_id,
        class_id: 42,
        data: newRef,
        timestamp: "2026-12-20T00:01:01Z"
      });

      await waitForCondition(() => fileRefs.rows.some((r) => r.id === 11));
      expect(fileRefs.rows.map((r) => r.id).sort((a, b) => a - b)).toEqual([10, 11]);
    } finally {
      controller.close();
    }
  });

  it("refreshFileReferencesForHelpRequest loads missing refs, updates edited refs, evicts stale ones, skips no-ops, and deduplicates (#1491)", async () => {
    const classRt = makeFakeRealtimeHub();
    const ohRt = makeFakeRealtimeHub();

    const dbRows: Array<{
      id: number;
      class_id: number;
      help_request_id: number;
      assignment_id: number;
      submission_id: number | null;
      submission_file_id: number | null;
      line_number: number | null;
      created_at: string;
      updated_at: string;
    }> = [
      {
        id: 10,
        class_id: 42,
        help_request_id: 100,
        assignment_id: 7,
        submission_id: 50,
        submission_file_id: 500,
        line_number: 12,
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z"
      }
    ];

    const requestedUrls: string[] = [];
    const fetchStub = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      const parsed = new URL(url);
      const idIn = parsed.searchParams.get("id");
      const reqFilter = parsed.searchParams.get("help_request_id");

      let rows = dbRows;
      if (idIn?.startsWith("in.(") && idIn.endsWith(")")) {
        const ids = new Set(
          idIn
            .slice(4, -1)
            .split(",")
            .map((v) => Number(v))
        );
        rows = rows.filter((r) => ids.has(r.id));
      } else if (reqFilter?.startsWith("eq.")) {
        const reqId = Number(reqFilter.slice(3));
        rows = rows.filter((r) => r.help_request_id === reqId);
      }

      if (parsed.searchParams.get("select")?.includes("line_number")) {
        return jsonResponse(
          rows.map((r) => ({
            id: r.id,
            assignment_id: r.assignment_id,
            submission_id: r.submission_id,
            submission_file_id: r.submission_file_id,
            line_number: r.line_number,
            updated_at: r.updated_at
          }))
        );
      }
      return jsonResponse(rows);
    });

    const client = createClient<Database>("http://localhost:54321", "test-anon-key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: fetchStub as unknown as typeof fetch }
    }) as SupabaseClient<Database>;

    const controller = new OfficeHoursController(
      42,
      client,
      classRt as unknown as ClassRealTimeController,
      ohRt as unknown as OfficeHoursRealTimeController
    );

    try {
      const fileRefs = controller.helpRequestFileReferences;
      await fileRefs.readyPromise;
      expect(fileRefs.rows.map((r) => r.id)).toEqual([10]);

      // A new request #200 is created with file reference #20 while this tab was already loaded.
      dbRows.push({
        id: 20,
        class_id: 42,
        help_request_id: 200,
        assignment_id: 7,
        submission_id: 52,
        submission_file_id: 502,
        line_number: 88,
        created_at: "2026-12-20T00:02:00Z",
        updated_at: "2026-12-20T00:02:00Z"
      });

      requestedUrls.length = 0;
      // Two concurrent calls for the same request should deduplicate, reconcile immediately,
      // and run a post-lease reconciliation once the help_request:200 lease becomes active to
      // catch edits that landed while the channel was still subscribing.
      let resolveLease!: (ready: boolean) => void;
      ohRt.isHelpRequestChannelLeased.mockReturnValueOnce(false);
      ohRt.waitForHelpRequestChannelLease.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveLease = resolve;
          })
      );
      const refreshPromise = Promise.all([
        controller.refreshFileReferencesForHelpRequest(200),
        controller.refreshFileReferencesForHelpRequest(200)
      ]);
      // First pass loads ref #20 immediately without blocking on lease registration.
      await waitForCondition(() => fileRefs.rows.some((r) => r.id === 20));
      expect(requestedUrls.filter((u) => u.includes("help_request_id=eq.200"))).toHaveLength(1);
      expect(requestedUrls.filter((u) => u.includes("id=in."))).toHaveLength(1);

      // An edit lands before the lease is active (so safe_broadcast skipped it).
      dbRows[1] = { ...dbRows[1], line_number: 95, updated_at: "2026-12-20T00:02:30Z" };
      resolveLease(true);
      await refreshPromise;

      expect(ohRt.waitForHelpRequestChannelLease).toHaveBeenCalledWith(200);
      expect(fileRefs.rows.find((r) => r.id === 20)?.line_number).toBe(95);
      expect(requestedUrls.filter((u) => u.includes("help_request_id=eq.200"))).toHaveLength(2);
      expect(requestedUrls.filter((u) => u.includes("id=in."))).toHaveLength(2);

      // Calling again when lease is already active and cached rows match runs one metadata check
      // and zero refetchByIds queries.
      requestedUrls.length = 0;
      await controller.refreshFileReferencesForHelpRequest(200);
      expect(requestedUrls.filter((u) => u.includes("help_request_id=eq.200"))).toHaveLength(1);
      expect(requestedUrls.filter((u) => u.includes("id=in."))).toHaveLength(0);

      // Editing line_number in place while away must trigger refetchByIds and update the cached row.
      dbRows[1] = { ...dbRows[1], line_number: 99, updated_at: "2026-12-20T00:03:00Z" };
      requestedUrls.length = 0;
      await controller.refreshFileReferencesForHelpRequest(200);
      expect(requestedUrls.filter((u) => u.includes("id=in."))).toHaveLength(1);
      expect(fileRefs.rows.find((r) => r.id === 20)?.line_number).toBe(99);

      // Removing ref #20 on the server and refreshing must evict it from cache.
      dbRows.splice(1, 1);
      await controller.refreshFileReferencesForHelpRequest(200);
      expect(fileRefs.rows.filter((r) => r.help_request_id === 200)).toHaveLength(0);
    } finally {
      controller.close();
    }

    // Calling after close() is a safe no-op.
    const callsBeforeClosedRefresh = fetchStub.mock.calls.length;
    await expect(controller.refreshFileReferencesForHelpRequest(200)).resolves.toBeUndefined();
    expect(fetchStub.mock.calls.length).toBe(callsBeforeClosedRefresh);
  });

  it("refreshStudentsForHelpRequest evicts stale deleted roster rows when joining a public request (#1490)", async () => {
    const classRt = makeFakeRealtimeHub();
    const ohRt = makeFakeRealtimeHub();

    const dbRoster = [
      {
        id: 301,
        class_id: 42,
        help_request_id: 500,
        profile_id: "student-alice",
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z"
      },
      {
        id: 302,
        class_id: 42,
        help_request_id: 500,
        profile_id: "student-dave",
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z"
      }
    ];

    const fetchStub = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      const idIn = parsed.searchParams.get("id");
      const reqFilter = parsed.searchParams.get("help_request_id");

      let rows = dbRoster;
      if (idIn?.startsWith("in.(") && idIn.endsWith(")")) {
        const ids = new Set(
          idIn
            .slice(4, -1)
            .split(",")
            .map((v) => Number(v))
        );
        rows = rows.filter((r) => ids.has(r.id));
      } else if (reqFilter?.startsWith("eq.")) {
        const reqId = Number(reqFilter.slice(3));
        rows = rows.filter((r) => r.help_request_id === reqId);
      }

      if (parsed.searchParams.get("select") === "id,profile_id") {
        return jsonResponse(rows.map((r) => ({ id: r.id, profile_id: r.profile_id })));
      }
      return jsonResponse(rows);
    });

    const client = createClient<Database>("http://localhost:54321", "test-anon-key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: fetchStub as unknown as typeof fetch }
    }) as SupabaseClient<Database>;

    const controller = new OfficeHoursController(
      42,
      client,
      classRt as unknown as ClassRealTimeController,
      ohRt as unknown as OfficeHoursRealTimeController
    );

    try {
      const roster = controller.helpRequestStudents;
      await roster.readyPromise;
      expect(roster.rows.map((r) => r.profile_id).sort()).toEqual(["student-alice", "student-dave"]);

      // Dave is removed from public request 500 while Bob isn't subscribed, then Bob is added.
      dbRoster.splice(1, 1);
      dbRoster.push({
        id: 303,
        class_id: 42,
        help_request_id: 500,
        profile_id: "student-bob",
        created_at: "2026-12-20T00:01:00Z",
        updated_at: "2026-12-20T00:01:00Z"
      });

      await controller.refreshStudentsForHelpRequest(500);
      expect(roster.rows.map((r) => r.profile_id).sort()).toEqual(["student-alice", "student-bob"]);
    } finally {
      controller.close();
    }
  });
});
