/**
 * @jest-environment jsdom
 *
 * Integration test using the REAL RealtimeChannelManager, ClassRealTimeController,
 * OfficeHoursRealTimeController, OfficeHoursController, and TableController instances.
 *
 * Verifies the complete private-transition eviction flow (#1310):
 *  1. An unrelated student viewing an already-open public help request (#900) holds:
 *       - row #900 in `controller.helpRequests` (fed by `class:<class_id>:students`),
 *       - an active `help_request:900` subscription in `OfficeHoursRealTimeController`,
 *       - loaded `help_request_messages`, `help_request_message_read_receipts`,
 *         `help_request_file_references`, `help_request_students`, and
 *         `help_request_work_sessions` caches.
 *     When #900 flips `is_private = false -> true`:
 *       - `class:<class_id>:students` delivers the ID-only `table_change` UPDATE `{ id: 900 }`
 *         (`broadcast_help_requests_to_class()`),
 *       - `TableController<"help_requests">` refetches id 900 under RLS (empty) and evicts it,
 *       - `OfficeHoursController` unsubscribes `help_request:900` from `RealtimeChannelManager`,
 *         clears & closes per-request message/read-receipt controllers, and evicts all cached
 *         child rows for #900 (leaving unrelated public request #901 intact),
 *       - subsequent private `help_request_file_references`, `help_request_messages`, and
 *         `help_request_students` broadcasts on `help_request:900` are NOT received or cached.
 *  2. A participant student on #900 receiving the exact same broadcasts refetches the private row
 *     under RLS, keeps `help_request:900` subscribed, and continues receiving private related rows.
 *  3. An unrelated student who opened `help_request:900` directly without ever instantiating
 *     `controller.helpRequests` still evicts `help_request:900` and child caches upon receiving
 *     the ID-only `queue_change` UPDATE on `help_queues:<class_id>`
 *     (`broadcast_help_queue_data_change()`, 20261229120100).
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { OfficeHoursController } from "@/hooks/useOfficeHoursRealtime";
import { ClassRealTimeController } from "@/lib/ClassRealTimeController";
import { OfficeHoursRealTimeController } from "@/lib/OfficeHoursRealTimeController";
import { RealtimeChannelManager } from "@/lib/RealtimeChannelManager";
import type { Database } from "@/utils/supabase/SupabaseTypes";

const CLASS_ID = 42;
const QUEUE_ID = 10;
const PUBLIC_TO_PRIVATE_REQUEST_ID = 900;
const OTHER_PUBLIC_REQUEST_ID = 901;

type BroadcastHandler = (envelope: { payload: Record<string, unknown> }) => void;

type FakeChannel = {
  topic: string;
  state: string;
  handlers: BroadcastHandler[];
  on: jest.Mock;
  subscribe: jest.Mock;
  unsubscribe: jest.Mock;
};

function makeFetchResponse(body: unknown, status = 200) {
  const serialized = JSON.stringify(body);
  const headers = {
    get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null),
    has: (name: string) => name.toLowerCase() === "content-type"
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers,
    json: async () => body,
    text: async () => serialized,
    clone: () => makeFetchResponse(body, status)
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

type DbState = {
  helpRequests: Array<Record<string, unknown>>;
  messages: Array<Record<string, unknown>>;
  readReceipts: Array<Record<string, unknown>>;
  fileReferences: Array<Record<string, unknown>>;
  students: Array<Record<string, unknown>>;
  workSessions: Array<Record<string, unknown>>;
};

function createTestEnvironment(viewerProfileId: string, db: DbState) {
  const activeChannels = new Map<string, FakeChannel>();
  const unsubscribedTopics: string[] = [];

  const canSeeRequest = (req: Record<string, unknown>) => {
    if (!req.is_private) return true;
    if (req.created_by === viewerProfileId) return true;
    return db.students.some((s) => s.help_request_id === req.id && s.profile_id === viewerProfileId);
  };

  const canSeeRequestId = (requestId: number) => {
    const req = db.helpRequests.find((r) => r.id === requestId);
    return req ? canSeeRequest(req) : false;
  };

  const filterRowsByParams = (rows: Array<Record<string, unknown>>, url: URL) => {
    let result = rows;
    const idParam = url.searchParams.get("id");
    if (idParam?.startsWith("eq.")) {
      const targetId = Number(idParam.slice(3));
      result = result.filter((r) => r.id === targetId);
    } else if (idParam?.startsWith("in.(") && idParam.endsWith(")")) {
      const ids = new Set(
        idParam
          .slice(4, -1)
          .split(",")
          .map((v) => Number(v))
      );
      result = result.filter((r) => ids.has(Number(r.id)));
    }
    const reqParam = url.searchParams.get("help_request_id");
    if (reqParam?.startsWith("eq.")) {
      const targetReqId = Number(reqParam.slice(3));
      result = result.filter((r) => r.help_request_id === targetReqId);
    }
    return result;
  };

  const fetchStub = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input.toString();
    const url = new URL(urlStr);

    if (url.pathname.includes("/rpc/register_realtime_subscription")) {
      return makeFetchResponse(null, 200);
    }
    if (url.pathname.includes("/rpc/unregister_realtime_subscription")) {
      return makeFetchResponse(null, 200);
    }

    let rows: Array<Record<string, unknown>> = [];
    if (url.pathname.endsWith("/help_requests")) {
      rows = filterRowsByParams(db.helpRequests.filter(canSeeRequest), url);
    } else if (url.pathname.endsWith("/help_request_messages")) {
      rows = filterRowsByParams(
        db.messages.filter((m) => canSeeRequestId(Number(m.help_request_id))),
        url
      );
    } else if (url.pathname.endsWith("/help_request_message_read_receipts")) {
      rows = filterRowsByParams(
        db.readReceipts.filter((r) => canSeeRequestId(Number(r.help_request_id))),
        url
      );
    } else if (url.pathname.endsWith("/help_request_file_references")) {
      rows = filterRowsByParams(
        db.fileReferences.filter((f) => canSeeRequestId(Number(f.help_request_id))),
        url
      );
    } else if (url.pathname.endsWith("/help_request_students")) {
      rows = filterRowsByParams(
        db.students.filter((s) => canSeeRequestId(Number(s.help_request_id))),
        url
      );
    } else if (url.pathname.endsWith("/help_request_work_sessions")) {
      rows = filterRowsByParams(
        db.workSessions.filter((w) => canSeeRequestId(Number(w.help_request_id))),
        url
      );
    }

    const accept =
      init?.headers instanceof Headers
        ? init.headers.get("accept")
        : Array.isArray(init?.headers)
          ? init.headers.find(([k]) => k.toLowerCase() === "accept")?.[1]
          : (init?.headers as Record<string, string> | undefined)?.Accept ||
            (init?.headers as Record<string, string> | undefined)?.accept;
    if (accept?.includes("application/vnd.pgrst.object+json")) {
      return makeFetchResponse(rows[0] ?? null, 200);
    }

    return makeFetchResponse(rows, 200);
  });

  const client = createClient<Database>("http://localhost:54321", "test-anon-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fetchStub as unknown as typeof fetch }
  }) as SupabaseClient<Database>;

  // Stub auth & realtime channel transport on the real Supabase client so
  // RealtimeChannelManager, ClassRealTimeController, and OfficeHoursRealTimeController run
  // against real topic strings (`class:42:students`, `help_queues:42`, `help_request:900`).
  jest.spyOn(client.auth, "getSession").mockResolvedValue({
    data: { session: { access_token: "token-1", user: { id: `auth-${viewerProfileId}` } } },
    error: null
  } as unknown as Awaited<ReturnType<typeof client.auth.getSession>>);
  jest.spyOn(client.auth, "getUser").mockResolvedValue({
    data: { user: { id: `auth-${viewerProfileId}` } },
    error: null
  } as unknown as Awaited<ReturnType<typeof client.auth.getUser>>);
  jest.spyOn(client.auth, "onAuthStateChange").mockReturnValue({
    data: { subscription: { id: "sub", callback: jest.fn(), unsubscribe: jest.fn() } }
  } as unknown as ReturnType<typeof client.auth.onAuthStateChange>);
  jest.spyOn(client.realtime, "setAuth").mockResolvedValue(undefined);
  Object.defineProperty(client.realtime, "accessTokenValue", { value: "token-1", configurable: true });

  jest.spyOn(client, "channel").mockImplementation((topic: string) => {
    const fakeChannel: FakeChannel = {
      topic,
      state: "joined",
      handlers: [],
      on: jest.fn((_type: string, _filter: unknown, cb: BroadcastHandler) => {
        fakeChannel.handlers.push(cb);
        return fakeChannel;
      }),
      subscribe: jest.fn((cb?: (status: string) => void) => {
        fakeChannel.state = "joined";
        cb?.("SUBSCRIBED");
        return fakeChannel;
      }),
      unsubscribe: jest.fn(() => {
        fakeChannel.state = "closed";
        unsubscribedTopics.push(topic);
        if (activeChannels.get(topic) === fakeChannel) {
          activeChannels.delete(topic);
        }
        return Promise.resolve("ok");
      })
    };
    activeChannels.set(topic, fakeChannel);
    return fakeChannel as unknown as ReturnType<typeof client.channel>;
  });

  jest.spyOn(client, "removeChannel").mockImplementation(async (ch) => {
    const topic = (ch as unknown as FakeChannel).topic;
    if (activeChannels.get(topic) === (ch as unknown as FakeChannel)) {
      activeChannels.delete(topic);
    }
    return "ok";
  });

  const emitOnTopic = (topic: string, payload: Record<string, unknown>) => {
    const ch = activeChannels.get(topic);
    if (!ch) return false;
    for (const handler of [...ch.handlers]) {
      handler({ payload });
    }
    return true;
  };

  return { client, activeChannels, unsubscribedTopics, emitOnTopic, fetchStub };
}

function makeInitialDb(): DbState {
  return {
    helpRequests: [
      {
        id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        class_id: CLASS_ID,
        help_queue: QUEUE_ID,
        created_by: "student-owner",
        is_private: false,
        status: "open",
        request: "Public question before adding code",
        created_at: "2026-12-29T10:00:00Z",
        updated_at: "2026-12-29T10:00:00Z"
      },
      {
        id: OTHER_PUBLIC_REQUEST_ID,
        class_id: CLASS_ID,
        help_queue: QUEUE_ID,
        created_by: "student-other",
        is_private: false,
        status: "open",
        request: "Another public request that stays public",
        created_at: "2026-12-29T10:01:00Z",
        updated_at: "2026-12-29T10:01:00Z"
      }
    ],
    messages: [
      {
        id: 1001,
        class_id: CLASS_ID,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        author: "student-owner",
        message: "Initial public message",
        instructors_only: false,
        created_at: "2026-12-29T10:00:05Z"
      }
    ],
    readReceipts: [
      {
        id: 2001,
        class_id: CLASS_ID,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        message_id: 1001,
        viewer_id: "student-owner",
        created_at: "2026-12-29T10:00:06Z"
      }
    ],
    fileReferences: [
      {
        id: 3001,
        class_id: CLASS_ID,
        help_request_id: OTHER_PUBLIC_REQUEST_ID,
        assignment_id: 5,
        submission_id: 55,
        submission_file_id: 555,
        line_number: 10,
        created_at: "2026-12-29T10:01:05Z",
        updated_at: "2026-12-29T10:01:05Z"
      }
    ],
    students: [
      {
        id: 4001,
        class_id: CLASS_ID,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        profile_id: "student-owner",
        created_at: "2026-12-29T10:00:00Z",
        updated_at: "2026-12-29T10:00:00Z"
      },
      {
        id: 4002,
        class_id: CLASS_ID,
        help_request_id: OTHER_PUBLIC_REQUEST_ID,
        profile_id: "student-other",
        created_at: "2026-12-29T10:01:00Z",
        updated_at: "2026-12-29T10:01:00Z"
      }
    ],
    workSessions: [
      {
        id: 5001,
        class_id: CLASS_ID,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        ta_profile_id: "ta-1",
        started_at: "2026-12-29T10:02:00Z",
        ended_at: null
      }
    ]
  };
}

describe("OfficeHoursController real-controller private transition eviction (#1310)", () => {
  afterEach(() => {
    RealtimeChannelManager.getInstance().cleanup();
    jest.restoreAllMocks();
  });

  it("evicts an already-open public request, tears down help_request:<id>, and blocks subsequent private related-row broadcasts for an unrelated student", async () => {
    const db = makeInitialDb();
    const { client, activeChannels, unsubscribedTopics, emitOnTopic } = createTestEnvironment("student-unrelated", db);

    const classRt = new ClassRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    const ohRt = new OfficeHoursRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    await Promise.all([classRt.start(), ohRt.start()]);

    const controller = new OfficeHoursController(CLASS_ID, client, classRt, ohRt);
    try {
      // Unrelated student loads the class queue view and opens public request #900.
      await Promise.all([
        controller.helpRequests.readyPromise,
        controller.helpRequestFileReferences.readyPromise,
        controller.helpRequestStudents.readyPromise,
        controller.helpRequestWorkSessions.readyPromise
      ]);

      await ohRt.ensureHelpRequestChannelReady(PUBLIC_TO_PRIVATE_REQUEST_ID);
      const msgController = controller.loadMessagesForHelpRequest(PUBLIC_TO_PRIVATE_REQUEST_ID);
      const receiptController = controller.loadReadReceiptsForHelpRequest(PUBLIC_TO_PRIVATE_REQUEST_ID);
      await Promise.all([msgController.readyPromise, receiptController.readyPromise]);

      // Observe list updates on the message controller (as useHelpRequestMessages does).
      let observedMessages = msgController.rows;
      msgController.list((rows) => {
        observedMessages = rows;
      });

      expect(activeChannels.has(`class:${CLASS_ID}:students`)).toBe(true);
      expect(activeChannels.has(`help_queues:${CLASS_ID}`)).toBe(true);
      expect(activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`)).toBe(true);
      expect(controller.helpRequests.rows.map((r) => r.id).sort()).toEqual([
        PUBLIC_TO_PRIVATE_REQUEST_ID,
        OTHER_PUBLIC_REQUEST_ID
      ]);
      expect(msgController.rows).toHaveLength(1);
      expect(receiptController.rows).toHaveLength(1);
      expect(controller.helpRequestStudents.rows.some((s) => s.help_request_id === PUBLIC_TO_PRIVATE_REQUEST_ID)).toBe(
        true
      );
      expect(
        controller.helpRequestWorkSessions.rows.some((w) => w.help_request_id === PUBLIC_TO_PRIVATE_REQUEST_ID)
      ).toBe(true);

      // Owner flips request #900 to private in the DB (RLS now denies student-unrelated).
      db.helpRequests[0] = {
        ...db.helpRequests[0],
        is_private: true,
        referenced_submission_id: 77,
        updated_at: "2026-12-29T10:05:00Z"
      };

      // Emit the exact DB trigger broadcasts:
      // 1) broadcast_help_requests_to_class() -> class:<id>:students (ID-only table_change)
      // 2) broadcast_help_queue_data_change() -> help_queues:<id> (ID-only queue_change)
      expect(
        emitOnTopic(`class:${CLASS_ID}:students`, {
          type: "table_change",
          operation: "UPDATE",
          table: "help_requests",
          row_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
          help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
          class_id: CLASS_ID,
          data: { id: PUBLIC_TO_PRIVATE_REQUEST_ID },
          timestamp: "2026-12-29T10:05:00Z"
        })
      ).toBe(true);
      expect(
        emitOnTopic(`help_queues:${CLASS_ID}`, {
          type: "queue_change",
          operation: "UPDATE",
          table: "help_requests",
          row_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
          help_queue_id: QUEUE_ID,
          class_id: CLASS_ID,
          data: { id: PUBLIC_TO_PRIVATE_REQUEST_ID },
          timestamp: "2026-12-29T10:05:00Z"
        })
      ).toBe(true);

      // Row #900 is evicted from helpRequests; #901 remains.
      await waitForCondition(() => !controller.helpRequests.rows.some((r) => r.id === PUBLIC_TO_PRIVATE_REQUEST_ID));
      expect(controller.helpRequests.rows.map((r) => r.id)).toEqual([OTHER_PUBLIC_REQUEST_ID]);

      // Per-request realtime channel help_request:900 is unsubscribed & removed.
      expect(unsubscribedTopics).toContain(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`);
      expect(activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`)).toBe(false);
      expect(ohRt.hasHelpRequestChannel(PUBLIC_TO_PRIVATE_REQUEST_ID)).toBe(false);

      // Message & read-receipt controllers are cleared and closed; child rows for #900 are evicted
      // while rows for #901 remain intact.
      expect(observedMessages).toHaveLength(0);
      expect(controller.getHelpRequestMessagesController(PUBLIC_TO_PRIVATE_REQUEST_ID)).toBeUndefined();
      expect(controller.isHelpRequestLoaded(PUBLIC_TO_PRIVATE_REQUEST_ID)).toBe(false);
      expect(controller.helpRequestStudents.rows.map((s) => s.help_request_id)).toEqual([OTHER_PUBLIC_REQUEST_ID]);
      expect(controller.helpRequestWorkSessions.rows).toHaveLength(0);
      expect(controller.helpRequestFileReferences.rows.map((f) => f.help_request_id)).toEqual([
        OTHER_PUBLIC_REQUEST_ID
      ]);

      // Subsequent private related-row broadcasts emitted on help_request:900 cannot reach the
      // unrelated student because the channel has been unsubscribed.
      const deliveredFileRef = emitOnTopic(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`, {
        type: "request_change",
        operation: "INSERT",
        table: "help_request_file_references",
        row_id: 3099,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        class_id: CLASS_ID,
        data: {
          id: 3099,
          class_id: CLASS_ID,
          help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
          assignment_id: 5,
          submission_id: 77,
          submission_file_id: 777,
          line_number: 42,
          created_at: "2026-12-29T10:05:01Z"
        },
        timestamp: "2026-12-29T10:05:01Z"
      });
      const deliveredMessage = emitOnTopic(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`, {
        type: "request_change",
        operation: "INSERT",
        table: "help_request_messages",
        row_id: 1099,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        class_id: CLASS_ID,
        data: {
          id: 1099,
          class_id: CLASS_ID,
          help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
          author: "student-owner",
          message: "Private secret after adding code ref",
          instructors_only: false,
          created_at: "2026-12-29T10:05:02Z"
        },
        timestamp: "2026-12-29T10:05:02Z"
      });

      expect(deliveredFileRef).toBe(false);
      expect(deliveredMessage).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(controller.helpRequestFileReferences.rows.some((f) => f.id === 3099)).toBe(false);
      expect(observedMessages).toHaveLength(0);
    } finally {
      controller.close();
      classRt.close();
    }
  });

  it("keeps the request, channel, and subsequent private updates alive for a participant student", async () => {
    const db = makeInitialDb();
    const { client, activeChannels, emitOnTopic } = createTestEnvironment("student-owner", db);

    const classRt = new ClassRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-owner",
      isStaff: false
    });
    const ohRt = new OfficeHoursRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-owner",
      isStaff: false
    });
    await Promise.all([classRt.start(), ohRt.start()]);

    const controller = new OfficeHoursController(CLASS_ID, client, classRt, ohRt);
    try {
      await Promise.all([controller.helpRequests.readyPromise, controller.helpRequestFileReferences.readyPromise]);
      await ohRt.ensureHelpRequestChannelReady(PUBLIC_TO_PRIVATE_REQUEST_ID);
      const msgController = controller.loadMessagesForHelpRequest(PUBLIC_TO_PRIVATE_REQUEST_ID);
      await msgController.readyPromise;

      // Owner flips #900 private; RLS still returns #900 to student-owner.
      db.helpRequests[0] = {
        ...db.helpRequests[0],
        is_private: true,
        referenced_submission_id: 77,
        updated_at: "2026-12-29T10:05:00Z"
      };

      emitOnTopic(`class:${CLASS_ID}:students`, {
        type: "table_change",
        operation: "UPDATE",
        table: "help_requests",
        row_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        class_id: CLASS_ID,
        data: { id: PUBLIC_TO_PRIVATE_REQUEST_ID },
        timestamp: "2026-12-29T10:05:00Z"
      });
      emitOnTopic(`help_queues:${CLASS_ID}`, {
        type: "queue_change",
        operation: "UPDATE",
        table: "help_requests",
        row_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        help_queue_id: QUEUE_ID,
        class_id: CLASS_ID,
        data: { id: PUBLIC_TO_PRIVATE_REQUEST_ID },
        timestamp: "2026-12-29T10:05:00Z"
      });

      await waitForCondition(
        () => controller.helpRequests.rows.find((r) => r.id === PUBLIC_TO_PRIVATE_REQUEST_ID)?.is_private === true
      );

      // Channel stays open and subsequent private file references & messages (broadcast as
      // ID-only payloads on help_request:<id> by broadcast_help_request_data_change()) are
      // refetched under RLS and delivered to the participant.
      db.fileReferences.push({
        id: 3099,
        class_id: CLASS_ID,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        assignment_id: 5,
        submission_id: 77,
        submission_file_id: 777,
        line_number: 42,
        created_at: "2026-12-29T10:05:01Z",
        updated_at: "2026-12-29T10:05:01Z"
      });
      db.messages.push({
        id: 1099,
        class_id: CLASS_ID,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        author: "student-owner",
        message: "Follow-up private message",
        instructors_only: false,
        created_at: "2026-12-29T10:05:02Z"
      });

      expect(activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`)).toBe(true);
      expect(ohRt.hasHelpRequestChannel(PUBLIC_TO_PRIVATE_REQUEST_ID)).toBe(true);

      emitOnTopic(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`, {
        type: "request_change",
        operation: "INSERT",
        table: "help_request_file_references",
        row_id: 3099,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        class_id: CLASS_ID,
        data: { id: 3099 },
        timestamp: "2026-12-29T10:05:01Z"
      });
      emitOnTopic(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`, {
        type: "request_change",
        operation: "INSERT",
        table: "help_request_messages",
        row_id: 1099,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        class_id: CLASS_ID,
        data: { id: 1099 },
        timestamp: "2026-12-29T10:05:02Z"
      });

      await waitForCondition(() => controller.helpRequestFileReferences.rows.some((f) => f.id === 3099));
      await waitForCondition(() => msgController.rows.some((m) => m.id === 1099));
      expect(controller.helpRequestFileReferences.rows.some((f) => f.id === 3099)).toBe(true);
      expect(msgController.rows.some((m) => m.id === 1099)).toBe(true);
    } finally {
      controller.close();
      classRt.close();
    }
  });

  it("evicts help_request:<id> via the help_queues:<class_id> ID-only queue_change even when controller.helpRequests was never instantiated", async () => {
    const db = makeInitialDb();
    const { client, activeChannels, unsubscribedTopics, emitOnTopic } = createTestEnvironment("student-unrelated", db);

    const classRt = new ClassRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    const ohRt = new OfficeHoursRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    await Promise.all([classRt.start(), ohRt.start()]);

    const controller = new OfficeHoursController(CLASS_ID, client, classRt, ohRt);
    try {
      // Do NOT access controller.helpRequests — simulate opening chat/file refs directly.
      await ohRt.ensureHelpRequestChannelReady(PUBLIC_TO_PRIVATE_REQUEST_ID);
      const msgController = controller.loadMessagesForHelpRequest(PUBLIC_TO_PRIVATE_REQUEST_ID);
      await msgController.readyPromise;
      expect(msgController.rows).toHaveLength(1);
      expect(activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`)).toBe(true);

      // Request flips private in DB; broadcast_help_queue_data_change() sends ID-only queue_change
      // to help_queues:<class_id>.
      db.helpRequests[0] = {
        ...db.helpRequests[0],
        is_private: true,
        updated_at: "2026-12-29T10:05:00Z"
      };

      expect(
        emitOnTopic(`help_queues:${CLASS_ID}`, {
          type: "queue_change",
          operation: "UPDATE",
          table: "help_requests",
          row_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
          help_queue_id: QUEUE_ID,
          class_id: CLASS_ID,
          data: { id: PUBLIC_TO_PRIVATE_REQUEST_ID },
          timestamp: "2026-12-29T10:05:00Z"
        })
      ).toBe(true);

      await waitForCondition(() => !activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`));
      expect(unsubscribedTopics).toContain(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`);
      expect(controller.getHelpRequestMessagesController(PUBLIC_TO_PRIVATE_REQUEST_ID)).toBeUndefined();
    } finally {
      controller.close();
      classRt.close();
    }
  });

  it("drops queued debounced file-reference broadcasts from _pendingOperations so eviction cannot be undone when debounce timers fire", async () => {
    const db = makeInitialDb();
    const { client, activeChannels, emitOnTopic } = createTestEnvironment("student-unrelated", db);

    const classRt = new ClassRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    const ohRt = new OfficeHoursRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    await Promise.all([classRt.start(), ohRt.start()]);

    const controller = new OfficeHoursController(CLASS_ID, client, classRt, ohRt);
    try {
      await Promise.all([controller.helpRequests.readyPromise, controller.helpRequestFileReferences.readyPromise]);
      await ohRt.ensureHelpRequestChannelReady(PUBLIC_TO_PRIVATE_REQUEST_ID);

      // A debounced file-reference broadcast arrives on help_request:900 BEFORE eviction runs
      // (queued in helpRequestFileReferences._pendingOperations during the 500-1000ms debounce window).
      expect(
        emitOnTopic(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`, {
          type: "request_change",
          operation: "INSERT",
          table: "help_request_file_references",
          row_id: 3099,
          help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
          class_id: CLASS_ID,
          data: {
            id: 3099,
            class_id: CLASS_ID,
            help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
            assignment_id: 5,
            submission_id: 77,
            submission_file_id: 777,
            line_number: 42,
            created_at: "2026-12-29T10:05:00Z"
          },
          timestamp: "2026-12-29T10:05:00Z"
        })
      ).toBe(true);

      // Also queue a file-reference broadcast for unrelated public request #901 to prove
      // eviction only drops entries for #900 and preserves other queued broadcasts.
      expect(
        emitOnTopic(`help_queues:${CLASS_ID}`, {
          type: "request_change",
          operation: "INSERT",
          table: "help_request_file_references",
          row_id: 3098,
          help_request_id: OTHER_PUBLIC_REQUEST_ID,
          class_id: CLASS_ID,
          data: {
            id: 3098,
            class_id: CLASS_ID,
            help_request_id: OTHER_PUBLIC_REQUEST_ID,
            assignment_id: 5,
            submission_id: 55,
            submission_file_id: 556,
            line_number: 99,
            created_at: "2026-12-29T10:05:00Z"
          },
          timestamp: "2026-12-29T10:05:00Z"
        })
      ).toBe(true);

      // Flip #900 private and deliver the class-students ID-only update immediately (debounceInterval: 0).
      db.helpRequests[0] = {
        ...db.helpRequests[0],
        is_private: true,
        updated_at: "2026-12-29T10:05:00Z"
      };
      emitOnTopic(`class:${CLASS_ID}:students`, {
        type: "table_change",
        operation: "UPDATE",
        table: "help_requests",
        row_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        help_request_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        class_id: CLASS_ID,
        data: { id: PUBLIC_TO_PRIVATE_REQUEST_ID },
        timestamp: "2026-12-29T10:05:00Z"
      });

      await waitForCondition(() => !activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`));

      // Wait for the debounce window (500-1000ms) to flush queued operations for #901.
      await waitForCondition(() => controller.helpRequestFileReferences.rows.some((f) => f.id === 3098), 3_000);

      // The queued private file reference #3099 for #900 must NOT have been restored!
      expect(controller.helpRequestFileReferences.rows.some((f) => f.id === 3099)).toBe(false);
      expect(
        controller.helpRequestFileReferences.rows.every((f) => f.help_request_id === OTHER_PUBLIC_REQUEST_ID)
      ).toBe(true);
    } finally {
      controller.close();
      classRt.close();
    }
  });

  it("evicts help_request:<id> via help_queues:<class_id> even when controller.helpRequests is instantiated but lacks the row", async () => {
    const db = makeInitialDb();
    // Simulate controller.helpRequests being instantiated while row #900 is not yet present in its
    // cache (e.g. initial load empty or racing a direct open of help_request:900).
    const initialRequests = db.helpRequests;
    db.helpRequests = [];

    const { client, activeChannels, unsubscribedTopics, emitOnTopic } = createTestEnvironment("student-unrelated", db);

    const classRt = new ClassRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    const ohRt = new OfficeHoursRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    await Promise.all([classRt.start(), ohRt.start()]);

    const controller = new OfficeHoursController(CLASS_ID, client, classRt, ohRt);
    try {
      // Instantiate controller.helpRequests (so this._helpRequests is truthy, but does not hold #900).
      await controller.helpRequests.readyPromise;
      expect(controller.helpRequests.rows).toHaveLength(0);

      // Restore #900 as public in the DB and open help_request:900 directly.
      db.helpRequests = initialRequests;
      await ohRt.ensureHelpRequestChannelReady(PUBLIC_TO_PRIVATE_REQUEST_ID);
      const msgController = controller.loadMessagesForHelpRequest(PUBLIC_TO_PRIVATE_REQUEST_ID);
      await msgController.readyPromise;
      expect(msgController.rows).toHaveLength(1);
      expect(activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`)).toBe(true);

      // Flip #900 private; class:<id>:students won't fire delta.left because helpRequests doesn't
      // hold #900, so the help_queues:<class_id> fallback MUST still check RLS and evict.
      db.helpRequests[0] = {
        ...db.helpRequests[0],
        is_private: true,
        updated_at: "2026-12-29T10:05:00Z"
      };

      expect(
        emitOnTopic(`help_queues:${CLASS_ID}`, {
          type: "queue_change",
          operation: "UPDATE",
          table: "help_requests",
          row_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
          help_queue_id: QUEUE_ID,
          class_id: CLASS_ID,
          data: { id: PUBLIC_TO_PRIVATE_REQUEST_ID },
          timestamp: "2026-12-29T10:05:00Z"
        })
      ).toBe(true);

      await waitForCondition(() => !activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`));
      expect(unsubscribedTopics).toContain(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`);
      expect(controller.getHelpRequestMessagesController(PUBLIC_TO_PRIVATE_REQUEST_ID)).toBeUndefined();
    } finally {
      controller.close();
      classRt.close();
    }
  });

  it("reconciles helpRequests when an in-flight initial load hydrates a stale public row after fallback eviction", async () => {
    const db = makeInitialDb();
    const { client, activeChannels, emitOnTopic, fetchStub } = createTestEnvironment("student-unrelated", db);

    // Pause the initial GET /help_requests snapshot (which read #900 while still public) until
    // after the fallback eviction via help_queues:42 has already fired.
    const originalFetchImpl = fetchStub.getMockImplementation()!;
    let releaseInitialHelpRequestsFetch!: () => void;
    let interceptedInitialList = false;
    fetchStub.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const url = new URL(urlStr);
      if (url.pathname.endsWith("/help_requests") && !url.searchParams.has("id") && !interceptedInitialList) {
        interceptedInitialList = true;
        // Capture pre-flip public snapshot before pausing.
        const staleSnapshot = await originalFetchImpl(input, init);
        await new Promise<void>((resolve) => {
          releaseInitialHelpRequestsFetch = resolve;
        });
        return staleSnapshot;
      }
      return originalFetchImpl(input, init);
    });

    const classRt = new ClassRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    const ohRt = new OfficeHoursRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-unrelated",
      isStaff: false
    });
    await Promise.all([classRt.start(), ohRt.start()]);

    const controller = new OfficeHoursController(CLASS_ID, client, classRt, ohRt);
    try {
      // Kick off helpRequests initial load (stays paused in flight), while opening help_request:900.
      const helpRequests = controller.helpRequests;
      expect(helpRequests.ready).toBe(false);
      await waitForCondition(() => typeof releaseInitialHelpRequestsFetch === "function");

      await ohRt.ensureHelpRequestChannelReady(PUBLIC_TO_PRIVATE_REQUEST_ID);
      const msgController = controller.loadMessagesForHelpRequest(PUBLIC_TO_PRIVATE_REQUEST_ID);
      await msgController.readyPromise;

      // Flip #900 private while initial GET /help_requests is still in flight.
      db.helpRequests[0] = {
        ...db.helpRequests[0],
        is_private: true,
        updated_at: "2026-12-29T10:05:00Z"
      };
      emitOnTopic(`help_queues:${CLASS_ID}`, {
        type: "queue_change",
        operation: "UPDATE",
        table: "help_requests",
        row_id: PUBLIC_TO_PRIVATE_REQUEST_ID,
        help_queue_id: QUEUE_ID,
        class_id: CLASS_ID,
        data: { id: PUBLIC_TO_PRIVATE_REQUEST_ID },
        timestamp: "2026-12-29T10:05:00Z"
      });

      await waitForCondition(() => !activeChannels.has(`help_request:${PUBLIC_TO_PRIVATE_REQUEST_ID}`));

      // Now release the stale initial GET /help_requests response containing both #900 and #901.
      releaseInitialHelpRequestsFetch();
      await helpRequests.readyPromise;

      // readyPromise reconciliation must re-check under RLS and evict stale row #900 while keeping #901.
      await waitForCondition(() => !helpRequests.rows.some((r) => r.id === PUBLIC_TO_PRIVATE_REQUEST_ID));
      expect(helpRequests.rows.map((r) => r.id)).toEqual([OTHER_PUBLIC_REQUEST_ID]);
    } finally {
      controller.close();
      classRt.close();
    }
  });

  it("does not fan out ID-only private chat/receipt broadcasts for ticket #901 into refetches on ticket #900's controllers", async () => {
    const db = makeInitialDb();
    db.helpRequests[0] = { ...db.helpRequests[0], is_private: true };
    db.helpRequests[1] = { ...db.helpRequests[1], created_by: "student-owner", is_private: true };
    db.students.push({
      id: 4003,
      class_id: CLASS_ID,
      help_request_id: OTHER_PUBLIC_REQUEST_ID,
      profile_id: "student-owner",
      created_at: "2026-12-29T10:01:00Z",
      updated_at: "2026-12-29T10:01:00Z"
    });

    const { client, emitOnTopic, fetchStub } = createTestEnvironment("student-owner", db);

    const classRt = new ClassRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-owner",
      isStaff: false
    });
    const ohRt = new OfficeHoursRealTimeController({
      client,
      classId: CLASS_ID,
      profileId: "student-owner",
      isStaff: false
    });
    await Promise.all([classRt.start(), ohRt.start()]);

    const controller = new OfficeHoursController(CLASS_ID, client, classRt, ohRt);
    try {
      await ohRt.ensureHelpRequestChannelReady(PUBLIC_TO_PRIVATE_REQUEST_ID);
      await ohRt.ensureHelpRequestChannelReady(OTHER_PUBLIC_REQUEST_ID);

      const msg900 = controller.loadMessagesForHelpRequest(PUBLIC_TO_PRIVATE_REQUEST_ID);
      const msg901 = controller.loadMessagesForHelpRequest(OTHER_PUBLIC_REQUEST_ID);
      const receipt900 = controller.loadReadReceiptsForHelpRequest(PUBLIC_TO_PRIVATE_REQUEST_ID);
      const receipt901 = controller.loadReadReceiptsForHelpRequest(OTHER_PUBLIC_REQUEST_ID);
      await Promise.all([msg900.readyPromise, msg901.readyPromise, receipt900.readyPromise, receipt901.readyPromise]);

      db.messages.push({
        id: 1901,
        class_id: CLASS_ID,
        help_request_id: OTHER_PUBLIC_REQUEST_ID,
        author: "student-owner",
        message: "Message for ticket 901 only",
        instructors_only: false,
        created_at: "2026-12-29T10:06:00Z"
      });
      db.readReceipts.push({
        id: 2901,
        class_id: CLASS_ID,
        help_request_id: OTHER_PUBLIC_REQUEST_ID,
        message_id: 1901,
        viewer_id: "ta-1",
        created_at: "2026-12-29T10:06:01Z"
      });

      fetchStub.mockClear();

      emitOnTopic(`help_request:${OTHER_PUBLIC_REQUEST_ID}`, {
        type: "request_change",
        operation: "INSERT",
        table: "help_request_messages",
        row_id: 1901,
        help_request_id: OTHER_PUBLIC_REQUEST_ID,
        class_id: CLASS_ID,
        data: { id: 1901 },
        timestamp: "2026-12-29T10:06:00Z"
      });
      emitOnTopic(`help_request:${OTHER_PUBLIC_REQUEST_ID}`, {
        type: "request_change",
        operation: "INSERT",
        table: "help_request_message_read_receipts",
        row_id: 2901,
        help_request_id: OTHER_PUBLIC_REQUEST_ID,
        class_id: CLASS_ID,
        data: { id: 2901 },
        timestamp: "2026-12-29T10:06:01Z"
      });

      await waitForCondition(() => msg901.rows.some((m) => m.id === 1901));
      await waitForCondition(() => receipt901.rows.some((r) => r.id === 2901));
      // Allow enough time for any stray debounced refetch on ticket #900 (debounceInterval 50ms)
      await new Promise((resolve) => setTimeout(resolve, 150));

      const fetchedUrls = fetchStub.mock.calls.map(([input]) => (typeof input === "string" ? input : input.toString()));
      const msgRefetches = fetchedUrls.filter((u) => u.includes("/help_request_messages"));
      const receiptRefetches = fetchedUrls.filter((u) => u.includes("/help_request_message_read_receipts"));

      // Exactly 1 refetch per table (for #901 only), NOT 2 (no refetch from #900's controllers).
      expect(msgRefetches).toHaveLength(1);
      expect(receiptRefetches).toHaveLength(1);
      expect(msg900.rows.some((m) => m.id === 1901)).toBe(false);
      expect(receipt900.rows.some((r) => r.id === 2901)).toBe(false);
    } finally {
      controller.close();
      classRt.close();
    }
  });
});
