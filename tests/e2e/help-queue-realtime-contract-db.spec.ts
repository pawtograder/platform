/**
 * Realtime routing and channel-authorization contract for office hours broadcasts:
 *   - broadcast_help_queue_data_change()
 *     (supabase/migrations/20261119200000_restore_class_scoped_help_queue_broadcast.sql)
 *   - broadcast_help_request_data_change() & check_unified_realtime_authorization()
 *     (supabase/migrations/20250929004834_realtime-broadcast-optimization.sql)
 *   - broadcast_help_request_students_to_staff()
 *     (supabase/migrations/20261112020000_help_request_students_staff_broadcast.sql)
 *   - broadcast_help_request_students_to_member() & broadcast_help_request_file_references_to_staff()
 *     (supabase/migrations/20261220010000_office_hours_realtime_roster_and_file_refs.sql)
 *
 * 20250929004834 rewrote broadcast_help_queue_data_change() on top of an older copy and silently
 * changed which topics it sends to. Queue edits stopped reaching help_queues:<class_id> (#1082),
 * and private help requests started going to help_queue:<id>, which any class member may join.
 * Neither showed up as an error. This spec subscribes real clients to the topics and pins both
 * routing and channel access (#1162, #1382, #1490, #1491):
 *   - a queue edit reaches staff on help_queues:<class_id>;
 *   - a public help request reaches students on help_queue:<id> and help_queues:<class_id>, while
 *     a private one reaches help_queues:<class_id>:staff and never those two student topics;
 *   - a public request switched to private sends its full row to help_queues:<class_id>:staff and
 *     only an ID-only event ({ id }) to the two student topics, so students who loaded the public
 *     copy refetch and drop it (#1310,
 *     supabase/migrations/20261229120100_help_request_private_transition_broadcast.sql); when the
 *     same update also moves the request to another queue, the ID-only event goes to the old
 *     queue's topic, where students hold the public copy;
 *   - a student cannot join help_queues:<class_id>:staff;
 *   - help_request:<id> for a private request admits staff and a student on the request, and
 *     blocks an unrelated student in the same class;
 *   - adding/removing a student on a private request and sending a chat message send nothing to
 *     help_queue:<id>, help_queues:<class_id>, or an unrelated student's user channel, while
 *     delivering roster updates to help_queues:<class_id>:staff, help_request:<id>, and every
 *     member's class:<class_id>:user:<profile_id> channel (including existing co-members' rows
 *     for newly added group members and ID-only eviction when removed from a private request);
 *   - inserting a help_request_file_references row on a private request reaches
 *     help_queues:<class_id>:staff and help_request:<id>, and never student queue topics.
 *
 * safe_broadcast() sends nothing to a topic without a live lease in
 * realtime_channel_subscriptions, so every listener here registers one, the same way
 * RealtimeChannelManager does.
 *
 * Lives at tests/e2e/ root, NOT in a subdirectory, so playwright.config.ts's testIgnore does not
 * skip it.
 */
import { randomUUID } from "node:crypto";
import { test, expect } from "../global-setup";
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  createAuthenticatedClient,
  createClass,
  createUsersInClass,
  insertAssignment,
  insertHelpRequest,
  insertOfficeHoursQueue,
  supabase,
  type TestingUser
} from "./TestingUtils";

type BroadcastPayload = {
  type: string;
  table: string;
  row_id: number;
  operation: string;
  help_request_id?: number;
  data?: Record<string, unknown> | null;
};

type Listener = {
  messages: BroadcastPayload[];
  channel: RealtimeChannel;
  client: SupabaseClient<Database>;
};

/** Join a private broadcast topic and hold a lease on it so safe_broadcast() delivers to it. */
async function listen(client: SupabaseClient<Database>, topic: string): Promise<Listener> {
  const { data } = await client.auth.getSession();
  if (!data.session) throw new Error(`listen(${topic}): client has no session`);
  await client.realtime.setAuth(data.session.access_token);

  const messages: BroadcastPayload[] = [];
  const channel = client.channel(topic, { config: { private: true } });
  channel.on("broadcast", { event: "broadcast" }, (message) => {
    messages.push(message.payload as BroadcastPayload);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      channel.subscribe((status, err) => {
        if (status === "SUBSCRIBED") resolve();
        else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          reject(new Error(`listen(${topic}): ${status}${err ? ` ${err.message}` : ""}`));
        }
      });
    });
  } catch (err) {
    await client.removeChannel(channel);
    throw err;
  }

  const { error } = await client.rpc("register_realtime_subscription", {
    p_channel: topic,
    p_client_id: randomUUID()
  });
  if (error) {
    await client.removeChannel(channel);
    throw new Error(`listen(${topic}): lease registration failed: ${error.message}`);
  }
  return { messages, channel, client };
}

function received(listener: Listener, table: string, rowId: number) {
  return listener.messages.filter((m) => m.type === "queue_change" && m.table === table && m.row_id === rowId);
}

function receivedMatching(
  listener: Listener,
  predicate: {
    type?: string;
    table: string;
    rowId?: number;
    operation?: string;
    helpRequestId?: number;
  }
) {
  return listener.messages.filter(
    (m) =>
      (predicate.type === undefined || m.type === predicate.type) &&
      m.table === predicate.table &&
      (predicate.rowId === undefined || m.row_id === predicate.rowId) &&
      (predicate.operation === undefined || m.operation === predicate.operation) &&
      (predicate.helpRequestId === undefined || m.help_request_id === predicate.helpRequestId)
  );
}

test.describe("help queue realtime routing contract", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let classId: number;
  let queueId: number;
  let assignmentId: number;
  let privateRequestId: number;
  let publicRequestId: number;
  let studentRosterRowId: number;
  let grader: TestingUser;
  let student: TestingUser;
  let coMemberStudent: TestingUser;
  let unrelatedStudent: TestingUser;
  let graderClient: SupabaseClient<Database>;
  let studentClient: SupabaseClient<Database>;
  let coMemberClient: SupabaseClient<Database>;
  let unrelatedStudentClient: SupabaseClient<Database>;
  const listeners: Listener[] = [];

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const course = await createClass({ name: `E2E Help Queue RT Contract ${suffix}` });
    classId = course.id;
    [grader, student, coMemberStudent, unrelatedStudent] = await createUsersInClass([
      {
        name: `E2E HQ Contract Grader ${suffix}`,
        email: `e2e-hq-contract-grader-${suffix}@pawtograder.net`,
        role: "grader",
        class_id: classId,
        useMagicLink: true
      },
      {
        name: `E2E HQ Contract Student ${suffix}`,
        email: `e2e-hq-contract-student-${suffix}@pawtograder.net`,
        role: "student",
        class_id: classId,
        useMagicLink: true
      },
      {
        name: `E2E HQ Contract CoMember ${suffix}`,
        email: `e2e-hq-contract-comember-${suffix}@pawtograder.net`,
        role: "student",
        class_id: classId,
        useMagicLink: true
      },
      {
        name: `E2E HQ Contract Unrelated ${suffix}`,
        email: `e2e-hq-contract-unrelated-${suffix}@pawtograder.net`,
        role: "student",
        class_id: classId,
        useMagicLink: true
      }
    ]);
    queueId = (await insertOfficeHoursQueue({ class_id: classId, name: `HQ Contract Queue ${suffix}` })).id;

    const assignment = await insertAssignment({
      class_id: classId,
      due_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      name: `HQ Contract Assignment ${suffix}`,
      assignment_slug: `hq-contract-${suffix}`
    });
    assignmentId = assignment.id;

    const request = await insertHelpRequest({
      class_id: classId,
      help_queue_id: queueId,
      student_profile_id: student.private_profile_id,
      request: `Private request ${suffix}`
    });
    privateRequestId = request.id;
    const { error } = await supabase.from("help_requests").update({ is_private: true }).eq("id", privateRequestId);
    if (error) throw new Error(`make request private failed: ${error.message}`);

    const { data: rosterRow, error: rosterError } = await supabase
      .from("help_request_students")
      .select("id")
      .eq("help_request_id", privateRequestId)
      .eq("profile_id", student.private_profile_id)
      .single();
    if (rosterError || !rosterRow) {
      throw new Error(`lookup initial student roster row failed: ${rosterError?.message ?? "not found"}`);
    }
    studentRosterRowId = rosterRow.id;

    publicRequestId = (
      await insertHelpRequest({
        class_id: classId,
        help_queue_id: queueId,
        student_profile_id: student.private_profile_id,
        request: `Public request ${suffix}`
      })
    ).id;

    graderClient = await createAuthenticatedClient(grader);
    studentClient = await createAuthenticatedClient(student);
    coMemberClient = await createAuthenticatedClient(coMemberStudent);
    unrelatedStudentClient = await createAuthenticatedClient(unrelatedStudent);
  });

  test.afterEach(async () => {
    while (listeners.length > 0) {
      const listener = listeners.pop()!;
      await listener.client.removeChannel(listener.channel);
    }
  });

  test("a queue edit reaches staff on help_queues:<class_id>", async () => {
    const staffOnClassTopic = await listen(graderClient, `help_queues:${classId}`);
    listeners.push(staffOnClassTopic);

    // Re-apply the edit until it lands, so a broadcast sent while the join is still settling
    // retries instead of flaking. With the routing regressed, no edit ever arrives.
    let attempt = 0;
    await expect(async () => {
      attempt += 1;
      const { error } = await supabase
        .from("help_queues")
        .update({ name: `HQ Contract Queue renamed ${attempt}` })
        .eq("id", queueId);
      expect(error).toBeNull();
      await expect
        .poll(() => received(staffOnClassTopic, "help_queues", queueId).length, { timeout: 5_000 })
        .toBeGreaterThan(0);
    }).toPass({ timeout: 45_000 });
  });

  test("a public help request reaches students, a private one reaches staff only", async () => {
    const staffChannel = await listen(graderClient, `help_queues:${classId}:staff`);
    const studentOnQueueTopic = await listen(unrelatedStudentClient, `help_queue:${queueId}`);
    const studentOnClassTopic = await listen(unrelatedStudentClient, `help_queues:${classId}`);
    listeners.push(staffChannel, studentOnQueueTopic, studentOnClassTopic);

    // Two positive controls make the students' silence about the private request meaningful:
    // the public request reaching both student topics proves those subscriptions deliver, and
    // the private request reaching staff proves its trigger fired.
    await expect(async () => {
      const now = new Date().toISOString();
      const { error } = await supabase
        .from("help_requests")
        .update({ updated_at: now })
        .in("id", [publicRequestId, privateRequestId]);
      expect(error).toBeNull();
      await expect
        .poll(
          () =>
            Math.min(
              received(studentOnQueueTopic, "help_requests", publicRequestId).length,
              received(studentOnClassTopic, "help_requests", publicRequestId).length,
              received(staffChannel, "help_requests", privateRequestId).length
            ),
          { timeout: 5_000 }
        )
        .toBeGreaterThan(0);
    }).toPass({ timeout: 45_000 });

    // Give any misrouted copy time to arrive before asserting that none did.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(received(studentOnQueueTopic, "help_requests", privateRequestId)).toHaveLength(0);
    expect(received(studentOnClassTopic, "help_requests", privateRequestId)).toHaveLength(0);
  });

  test("a student cannot join help_queues:<class_id>:staff", async () => {
    await expect(listen(studentClient, `help_queues:${classId}:staff`)).rejects.toThrow(/CHANNEL_ERROR|TIMED_OUT/);
  });

  test("help_request:<id> for a private request allows its student and staff, and blocks an unrelated student", async () => {
    // Unrelated classmate in the same course must be rejected by check_unified_realtime_authorization
    // -> can_access_help_request.
    await expect(listen(unrelatedStudentClient, `help_request:${privateRequestId}`)).rejects.toThrow(
      /CHANNEL_ERROR|TIMED_OUT/
    );

    // The student on the private request and class staff must both be allowed to join.
    const studentOnPrivateRequest = await listen(studentClient, `help_request:${privateRequestId}`);
    const staffOnPrivateRequest = await listen(graderClient, `help_request:${privateRequestId}`);
    listeners.push(studentOnPrivateRequest, staffOnPrivateRequest);
  });

  test("private request roster changes and chat messages stay off student queue topics while syncing staff and group members", async () => {
    const staffChannel = await listen(graderClient, `help_queues:${classId}:staff`);
    const staffOnRequest = await listen(graderClient, `help_request:${privateRequestId}`);
    const studentUserChannel = await listen(studentClient, `class:${classId}:user:${student.private_profile_id}`);
    const coMemberUserChannel = await listen(
      coMemberClient,
      `class:${classId}:user:${coMemberStudent.private_profile_id}`
    );
    const unrelatedUserChannel = await listen(
      unrelatedStudentClient,
      `class:${classId}:user:${unrelatedStudent.private_profile_id}`
    );
    const unrelatedOnQueueTopic = await listen(unrelatedStudentClient, `help_queue:${queueId}`);
    const unrelatedOnClassTopic = await listen(unrelatedStudentClient, `help_queues:${classId}`);
    listeners.push(
      staffChannel,
      staffOnRequest,
      studentUserChannel,
      coMemberUserChannel,
      unrelatedUserChannel,
      unrelatedOnQueueTopic,
      unrelatedOnClassTopic
    );

    // 1. Add a co-member student to the private request (#1382 + #1490).
    // Retry until all positive-control channels are settled and receive the insert.
    let coMemberRowId = 0;
    await expect(async () => {
      if (coMemberRowId > 0) {
        await supabase.from("help_request_students").delete().eq("id", coMemberRowId);
        coMemberRowId = 0;
      }
      const { data: insertedRow, error } = await supabase
        .from("help_request_students")
        .insert({
          class_id: classId,
          help_request_id: privateRequestId,
          profile_id: coMemberStudent.private_profile_id
        })
        .select("id")
        .single();
      expect(error).toBeNull();
      expect(insertedRow).toBeTruthy();
      coMemberRowId = insertedRow!.id;

      await expect
        .poll(
          () =>
            Math.min(
              // Staff receives the roster row on both the staff channel and help_request:<id>.
              receivedMatching(staffChannel, {
                type: "request_change",
                table: "help_request_students",
                rowId: coMemberRowId,
                operation: "INSERT"
              }).length,
              receivedMatching(staffOnRequest, {
                type: "request_change",
                table: "help_request_students",
                rowId: coMemberRowId,
                operation: "INSERT"
              }).length,
              // Existing member receives the new co-member's row on their user channel (#1490).
              receivedMatching(studentUserChannel, {
                type: "table_change",
                table: "help_request_students",
                rowId: coMemberRowId,
                operation: "INSERT"
              }).length,
              // Newly added co-member receives BOTH their own row (INSERT) AND the existing member's
              // row (UPDATE upsert so stale cached rows on public requests update in place) (#1490).
              receivedMatching(coMemberUserChannel, {
                type: "table_change",
                table: "help_request_students",
                rowId: coMemberRowId,
                operation: "INSERT"
              }).length,
              receivedMatching(coMemberUserChannel, {
                type: "table_change",
                table: "help_request_students",
                rowId: studentRosterRowId,
                operation: "UPDATE"
              }).length
            ),
          { timeout: 5_000 }
        )
        .toBeGreaterThan(0);
    }).toPass({ timeout: 45_000 });

    // 2. Send a chat message on the private request (#1382).
    let chatAttempt = 0;
    await expect(async () => {
      chatAttempt += 1;
      const { data: insertedMsg, error } = await supabase
        .from("help_request_messages")
        .insert({
          class_id: classId,
          help_request_id: privateRequestId,
          author: student.private_profile_id,
          message: `Private chat contract check ${chatAttempt}`
        })
        .select("id")
        .single();
      expect(error).toBeNull();
      expect(insertedMsg).toBeTruthy();

      await expect
        .poll(
          () =>
            receivedMatching(staffOnRequest, {
              type: "request_change",
              table: "help_request_messages",
              rowId: insertedMsg!.id,
              operation: "INSERT"
            }).length,
          { timeout: 5_000 }
        )
        .toBeGreaterThan(0);
    }).toPass({ timeout: 45_000 });

    // Give any misrouted copies time to arrive before asserting silence on student topics.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(receivedMatching(unrelatedOnQueueTopic, { table: "help_request_students" })).toHaveLength(0);
    expect(receivedMatching(unrelatedOnClassTopic, { table: "help_request_students" })).toHaveLength(0);
    expect(receivedMatching(unrelatedUserChannel, { table: "help_request_students" })).toHaveLength(0);
    expect(receivedMatching(unrelatedOnQueueTopic, { table: "help_request_messages" })).toHaveLength(0);
    expect(receivedMatching(unrelatedOnClassTopic, { table: "help_request_messages" })).toHaveLength(0);
    expect(receivedMatching(unrelatedUserChannel, { table: "help_request_messages" })).toHaveLength(0);

    // 3. Remove the co-member from the private request and confirm cleanup broadcasts.
    const { error: deleteError } = await supabase.from("help_request_students").delete().eq("id", coMemberRowId);
    expect(deleteError).toBeNull();

    await expect
      .poll(
        () =>
          Math.min(
            receivedMatching(staffChannel, {
              type: "request_change",
              table: "help_request_students",
              rowId: coMemberRowId,
              operation: "DELETE"
            }).length,
            receivedMatching(studentUserChannel, {
              type: "table_change",
              table: "help_request_students",
              rowId: coMemberRowId,
              operation: "DELETE"
            }).length,
            receivedMatching(coMemberUserChannel, {
              type: "table_change",
              table: "help_request_students",
              rowId: coMemberRowId,
              operation: "DELETE"
            }).length,
            receivedMatching(coMemberUserChannel, {
              type: "table_change",
              table: "help_request_students",
              rowId: studentRosterRowId,
              operation: "DELETE"
            }).length
          ),
        { timeout: 10_000 }
      )
      .toBeGreaterThan(0);

    // Eviction DELETE for the remaining co-member row must be ID-only (no row data serialized).
    const evictionMessages = receivedMatching(coMemberUserChannel, {
      type: "table_change",
      table: "help_request_students",
      rowId: studentRosterRowId,
      operation: "DELETE"
    });
    expect(evictionMessages.every((m) => m.data == null)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(receivedMatching(unrelatedOnQueueTopic, { table: "help_request_students" })).toHaveLength(0);
    expect(receivedMatching(unrelatedOnClassTopic, { table: "help_request_students" })).toHaveLength(0);
    expect(receivedMatching(unrelatedUserChannel, { table: "help_request_students" })).toHaveLength(0);
  });

  test("help_request_file_references reach staff and help_request:<id>, never student queue topics", async () => {
    const staffChannel = await listen(graderClient, `help_queues:${classId}:staff`);
    const staffOnRequest = await listen(graderClient, `help_request:${privateRequestId}`);
    const unrelatedOnQueueTopic = await listen(unrelatedStudentClient, `help_queue:${queueId}`);
    const unrelatedOnClassTopic = await listen(unrelatedStudentClient, `help_queues:${classId}`);
    const unrelatedUserChannel = await listen(
      unrelatedStudentClient,
      `class:${classId}:user:${unrelatedStudent.private_profile_id}`
    );
    listeners.push(staffChannel, staffOnRequest, unrelatedOnQueueTopic, unrelatedOnClassTopic, unrelatedUserChannel);

    let attempt = 0;
    await expect(async () => {
      attempt += 1;
      const { data: insertedRef, error } = await supabase
        .from("help_request_file_references")
        .insert({
          class_id: classId,
          help_request_id: privateRequestId,
          assignment_id: assignmentId,
          line_number: attempt
        })
        .select("id")
        .single();
      expect(error).toBeNull();
      expect(insertedRef).toBeTruthy();

      await expect
        .poll(
          () =>
            Math.min(
              receivedMatching(staffChannel, {
                type: "request_change",
                table: "help_request_file_references",
                rowId: insertedRef!.id,
                operation: "INSERT"
              }).length,
              receivedMatching(staffOnRequest, {
                type: "request_change",
                table: "help_request_file_references",
                rowId: insertedRef!.id,
                operation: "INSERT"
              }).length
            ),
          { timeout: 5_000 }
        )
        .toBeGreaterThan(0);
    }).toPass({ timeout: 45_000 });

    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(receivedMatching(unrelatedOnQueueTopic, { table: "help_request_file_references" })).toHaveLength(0);
    expect(receivedMatching(unrelatedOnClassTopic, { table: "help_request_file_references" })).toHaveLength(0);
    expect(receivedMatching(unrelatedUserChannel, { table: "help_request_file_references" })).toHaveLength(0);
  });

  test("a public request switched to private sends the row to staff and only its id to student topics", async () => {
    const switchRequest = await insertHelpRequest({
      class_id: classId,
      help_queue_id: queueId,
      student_profile_id: student.private_profile_id,
      request: "Public request before privacy switch"
    });
    const switchRequestId = switchRequest.id;

    const staffChannel = await listen(graderClient, `help_queues:${classId}:staff`);
    const unrelatedOnQueueTopic = await listen(unrelatedStudentClient, `help_queue:${queueId}`);
    const unrelatedOnClassTopic = await listen(unrelatedStudentClient, `help_queues:${classId}`);
    listeners.push(staffChannel, unrelatedOnQueueTopic, unrelatedOnClassTopic);

    // Warm all three listeners before the one-shot switch: the public request reaching both
    // student topics proves they are live for switchRequestId, and a touch on privateRequestId
    // proves staffChannel is live.
    await expect(async () => {
      const now = new Date().toISOString();
      const { error } = await supabase
        .from("help_requests")
        .update({ updated_at: now })
        .in("id", [switchRequestId, privateRequestId]);
      expect(error).toBeNull();
      await expect
        .poll(
          () =>
            Math.min(
              received(unrelatedOnQueueTopic, "help_requests", switchRequestId).length,
              received(unrelatedOnClassTopic, "help_requests", switchRequestId).length,
              received(staffChannel, "help_requests", privateRequestId).length
            ),
          { timeout: 5_000 }
        )
        .toBeGreaterThan(0);
    }).toPass({ timeout: 45_000 });

    const beforeQueueCount = received(unrelatedOnQueueTopic, "help_requests", switchRequestId).length;
    const beforeClassCount = received(unrelatedOnClassTopic, "help_requests", switchRequestId).length;

    const { error: switchError } = await supabase
      .from("help_requests")
      .update({ is_private: true, request: "Switched to private secret" })
      .eq("id", switchRequestId);
    expect(switchError).toBeNull();

    // Positive control: the switch update lands on help_queues:<class_id>:staff with is_private=true.
    await expect
      .poll(
        () =>
          received(staffChannel, "help_requests", switchRequestId).filter(
            (m) => m.operation === "UPDATE" && m.data?.is_private === true
          ).length,
        { timeout: 15_000 }
      )
      .toBeGreaterThan(0);

    // Both student topics get exactly one new event for the switch, and it carries only the id, so
    // clients holding the public copy refetch it (empty under RLS) and evict it.
    await expect
      .poll(
        () =>
          Math.min(
            received(unrelatedOnQueueTopic, "help_requests", switchRequestId).length - beforeQueueCount,
            received(unrelatedOnClassTopic, "help_requests", switchRequestId).length - beforeClassCount
          ),
        { timeout: 15_000 }
      )
      .toBeGreaterThan(0);

    // Give any extra copy time to arrive before asserting on the full set.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    for (const [listener, before] of [
      [unrelatedOnQueueTopic, beforeQueueCount],
      [unrelatedOnClassTopic, beforeClassCount]
    ] as const) {
      const switchMessages = received(listener, "help_requests", switchRequestId).slice(before);
      expect(switchMessages).toHaveLength(1);
      expect(switchMessages[0].operation).toBe("UPDATE");
      expect(switchMessages[0].data).toEqual({ id: switchRequestId });
      expect(JSON.stringify(switchMessages[0])).not.toContain("Switched to private secret");
    }
  });

  test("a public request moved to another queue and switched to private evicts it from the old queue topic", async () => {
    const otherQueueId = (
      await insertOfficeHoursQueue({ class_id: classId, name: `HQ Contract Move Target ${Date.now()}` })
    ).id;
    const moveRequestId = (
      await insertHelpRequest({
        class_id: classId,
        help_queue_id: queueId,
        student_profile_id: student.private_profile_id,
        request: "Public request before move and privacy switch"
      })
    ).id;

    const staffChannel = await listen(graderClient, `help_queues:${classId}:staff`);
    const unrelatedOnOldQueueTopic = await listen(unrelatedStudentClient, `help_queue:${queueId}`);
    const unrelatedOnNewQueueTopic = await listen(unrelatedStudentClient, `help_queue:${otherQueueId}`);
    const unrelatedOnClassTopic = await listen(unrelatedStudentClient, `help_queues:${classId}`);
    listeners.push(staffChannel, unrelatedOnOldQueueTopic, unrelatedOnNewQueueTopic, unrelatedOnClassTopic);

    // Warm the listeners: the public request reaches the old queue and class topics, a public
    // request touched on the new queue reaches that topic, and privateRequestId reaches staff.
    const newQueueProbeId = (
      await insertHelpRequest({
        class_id: classId,
        help_queue_id: otherQueueId,
        student_profile_id: coMemberStudent.private_profile_id,
        request: "Public probe on the move target queue"
      })
    ).id;
    await expect(async () => {
      const now = new Date().toISOString();
      const { error } = await supabase
        .from("help_requests")
        .update({ updated_at: now })
        .in("id", [moveRequestId, newQueueProbeId, privateRequestId]);
      expect(error).toBeNull();
      await expect
        .poll(
          () =>
            Math.min(
              received(unrelatedOnOldQueueTopic, "help_requests", moveRequestId).length,
              received(unrelatedOnClassTopic, "help_requests", moveRequestId).length,
              received(unrelatedOnNewQueueTopic, "help_requests", newQueueProbeId).length,
              received(staffChannel, "help_requests", privateRequestId).length
            ),
          { timeout: 5_000 }
        )
        .toBeGreaterThan(0);
    }).toPass({ timeout: 45_000 });

    const beforeOldQueueCount = received(unrelatedOnOldQueueTopic, "help_requests", moveRequestId).length;
    const beforeClassCount = received(unrelatedOnClassTopic, "help_requests", moveRequestId).length;

    const { error: switchError } = await supabase
      .from("help_requests")
      .update({ help_queue: otherQueueId, is_private: true, request: "Moved and switched secret" })
      .eq("id", moveRequestId);
    expect(switchError).toBeNull();

    // Positive control: staff get the full row, now on the new queue and private.
    await expect
      .poll(
        () =>
          received(staffChannel, "help_requests", moveRequestId).filter(
            (m) => m.operation === "UPDATE" && m.data?.is_private === true && m.data?.help_queue === otherQueueId
          ).length,
        { timeout: 15_000 }
      )
      .toBeGreaterThan(0);

    // The old queue's topic is where students hold the public copy, so the eviction goes there.
    await expect
      .poll(
        () =>
          Math.min(
            received(unrelatedOnOldQueueTopic, "help_requests", moveRequestId).length - beforeOldQueueCount,
            received(unrelatedOnClassTopic, "help_requests", moveRequestId).length - beforeClassCount
          ),
        { timeout: 15_000 }
      )
      .toBeGreaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 3_000));
    for (const [listener, before] of [
      [unrelatedOnOldQueueTopic, beforeOldQueueCount],
      [unrelatedOnClassTopic, beforeClassCount]
    ] as const) {
      const switchMessages = received(listener, "help_requests", moveRequestId).slice(before);
      expect(switchMessages).toHaveLength(1);
      expect(switchMessages[0].operation).toBe("UPDATE");
      expect(switchMessages[0].data).toEqual({ id: moveRequestId });
      expect(JSON.stringify(switchMessages[0])).not.toContain("Moved and switched secret");
    }
    // Nothing about the request reaches the new queue's student topic: it was never public there.
    expect(received(unrelatedOnNewQueueTopic, "help_requests", moveRequestId)).toHaveLength(0);
  });
});
