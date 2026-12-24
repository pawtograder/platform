/**
 * Realtime contract for assignment groups (#1279), from
 * supabase/migrations/20261224100000_assignment_groups_realtime.sql:
 *   - a membership UPDATE between two groups that both survive names both groups;
 *   - a membership DELETE names the group;
 *   - one statement naming 10 groups sends their ids; one naming 11 sends a single full-reload
 *     message (BULK_UPDATE, requires_refetch, no ids);
 *   - a publish sends each group once, however many statements touch it, and after 10 groups one
 *     full-reload message instead of the rest, so at most 11 messages;
 *   - every message goes to class:<class_id>:staff and carries ids only: an UPDATE naming groups,
 *     or the full-reload BULK_UPDATE. Realtime refuses a student
 *     that channel as unauthorized, and neither channel a student can join (their user channel
 *     and class:<class_id>:students) gets an assignment_groups message.
 *
 * The client side (tests/unit/table-controller-refetch-after-write.test.tsx) assumes this shape.
 *
 * safe_broadcast() sends nothing to a topic without a live lease in realtime_channel_subscriptions,
 * so each listener registers one, as RealtimeChannelManager does.
 */
import { randomUUID } from "node:crypto";
import { test, expect } from "../global-setup";
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { addDays } from "date-fns";
import {
  createAuthenticatedClient,
  createClass,
  createUserInClass,
  insertAssignment,
  supabase,
  type TestingUser
} from "./TestingUtils";

type GroupsPayload = {
  type: string;
  table: string;
  operation: string;
  row_ids?: number[];
  requires_refetch?: boolean;
  affected_count?: number;
  data?: unknown;
};

type Listener = { messages: GroupsPayload[]; channel: RealtimeChannel; client: SupabaseClient<Database> };

async function listen(client: SupabaseClient<Database>, topic: string): Promise<Listener> {
  const { data } = await client.auth.getSession();
  if (!data.session) throw new Error(`listen(${topic}): client has no session`);
  await client.realtime.setAuth(data.session.access_token);

  const messages: GroupsPayload[] = [];
  const channel = client.channel(topic, { config: { private: true } });
  channel.on("broadcast", { event: "broadcast" }, (message) => {
    messages.push(message.payload as GroupsPayload);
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
  // The longest lease allowed (3600 s), not the default 150 s: the serial file can outlast that, and
  // safe_broadcast() would then go silent mid-run.
  const { error } = await client.rpc("register_realtime_subscription", {
    p_channel: topic,
    p_client_id: randomUUID(),
    p_lease_seconds: 3600
  });
  if (error) {
    await client.removeChannel(channel);
    throw new Error(`listen(${topic}): lease registration failed: ${error.message}`);
  }
  return { messages, channel, client };
}

/** assignment_groups messages, from the listener's message number `since` on. */
const groupMessages = (listener: Listener, since = 0) =>
  listener.messages.slice(since).filter((m) => m.table === "assignment_groups");

/** Messages naming any of these group ids, from message number `since` on. */
const naming = (listener: Listener, ids: number[], since = 0) =>
  groupMessages(listener, since).filter((m) => (m.row_ids ?? []).some((id) => ids.includes(id)));

test.describe("assignment groups realtime contract", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let classId: number;
  let assignmentId: number;
  let instructor: TestingUser;
  let students: TestingUser[];
  let staffChannel: Listener;
  let studentUserChannel: Listener;
  let studentsChannel: Listener;
  let studentClient: SupabaseClient<Database>;

  async function insertGroup(name: string, members: TestingUser[]) {
    const { data: group, error } = await supabase
      .from("assignment_groups")
      .insert({ assignment_id: assignmentId, class_id: classId, name })
      .select("id")
      .single();
    expect(error).toBeNull();
    if (members.length > 0) {
      const { error: membersError } = await supabase.from("assignment_groups_members").insert(
        members.map((member) => ({
          assignment_id: assignmentId,
          class_id: classId,
          assignment_group_id: group!.id,
          profile_id: member.private_profile_id,
          added_by: instructor.private_profile_id
        }))
      );
      expect(membersError).toBeNull();
    }
    return group!.id;
  }

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    classId = (await createClass({ name: `E2E Groups Realtime ${suffix}` })).id;
    instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: `E2E Groups RT Instructor ${suffix}`,
      email: `e2e-grp-rt-inst-${suffix}@pawtograder.net`
    });
    students = [];
    for (const letter of ["a", "b", "c", "d", "e"]) {
      students.push(
        await createUserInClass({
          role: "student",
          class_id: classId,
          name: `E2E Groups RT Student ${letter} ${suffix}`,
          email: `e2e-grp-rt-${letter}-${suffix}@pawtograder.net`
        })
      );
    }
    assignmentId = (
      await insertAssignment({
        class_id: classId,
        due_date: addDays(new Date(), 14).toISOString(),
        name: `E2E Groups RT ${suffix}`,
        assignment_slug: `e2e-grp-rt-${suffix}`,
        group_config: "groups",
        min_group_size: 1,
        max_group_size: 4,
        group_formation_deadline: addDays(new Date(), 14).toISOString()
      })
    ).id;

    const instructorClient = await createAuthenticatedClient(instructor);
    studentClient = await createAuthenticatedClient(students[0]);
    staffChannel = await listen(instructorClient, `class:${classId}:staff`);
    studentUserChannel = await listen(studentClient, `class:${classId}:user:${students[0].private_profile_id}`);
    studentsChannel = await listen(studentClient, `class:${classId}:students`);

    // Wait until the staff subscription delivers, so a message sent while the join settles cannot
    // read as a routing failure below.
    await expect(async () => {
      const probe = await insertGroup(`probe${Math.random().toString(36).slice(2, 8)}`, []);
      await expect.poll(() => naming(staffChannel, [probe]).length, { timeout: 5_000 }).toBeGreaterThan(0);
    }).toPass({ timeout: 45_000 });
  });

  test.afterAll(async () => {
    for (const listener of [staffChannel, studentUserChannel, studentsChannel]) {
      if (listener) await listener.client.removeChannel(listener.channel);
    }
  });

  test("a membership UPDATE between two surviving groups names both groups", async () => {
    const [a, b, c] = students;
    const left = await insertGroup(`left${Date.now().toString(36)}`, [a, b]);
    const joined = await insertGroup(`joined${Date.now().toString(36)}`, [c]);
    // Two requests per group (the group, then its members), each its own transaction.
    await expect.poll(() => naming(staffChannel, [left, joined]).length).toBeGreaterThanOrEqual(4);
    const seen = staffChannel.messages.length;

    const { error } = await supabase
      .from("assignment_groups_members")
      .update({ assignment_group_id: joined })
      .eq("assignment_id", assignmentId)
      .eq("profile_id", a.private_profile_id);
    expect(error).toBeNull();

    // Only messages naming these groups: a late one about another group (say, a probe from
    // beforeAll) is not this statement's.
    const sent = () => naming(staffChannel, [left, joined], seen);
    await expect.poll(sent).toEqual([
      expect.objectContaining({
        type: "table_change",
        operation: "UPDATE",
        row_ids: [left, joined].sort((x, y) => x - y),
        requires_refetch: false
      })
    ]);
    expect(sent()[0].data).toBeUndefined();
  });

  test("a membership DELETE names the group", async () => {
    const [, , , d, e] = students;
    const group = await insertGroup(`del${Date.now().toString(36)}`, [d, e]);
    await expect.poll(() => naming(staffChannel, [group]).length).toBeGreaterThanOrEqual(2);
    const seen = staffChannel.messages.length;

    const { error } = await supabase
      .from("assignment_groups_members")
      .delete()
      .eq("assignment_id", assignmentId)
      .eq("profile_id", e.private_profile_id);
    expect(error).toBeNull();

    await expect
      .poll(() => naming(staffChannel, [group], seen))
      .toEqual([expect.objectContaining({ operation: "UPDATE", row_ids: [group], requires_refetch: false })]);
  });

  for (const count of [10, 11]) {
    test(`one statement naming ${count} groups sends ${count > 10 ? "a single full-reload message" : "their ids"}`, async () => {
      const seen = staffChannel.messages.length;
      const tag = Date.now().toString(36);
      const { error } = await supabase.from("assignment_groups").insert(
        Array.from({ length: count }, (_, i) => ({
          assignment_id: assignmentId,
          class_id: classId,
          name: `bulk${tag}${i}`
        }))
      );
      expect(error).toBeNull();
      const sent = () => staffChannel.messages.slice(seen).filter((m) => m.table === "assignment_groups");

      if (count > 10) {
        await expect
          .poll(sent)
          .toEqual([
            expect.objectContaining({ operation: "BULK_UPDATE", requires_refetch: true, affected_count: count })
          ]);
        expect(sent()[0].row_ids).toBeUndefined();
      } else {
        await expect
          .poll(sent)
          .toEqual([expect.objectContaining({ operation: "UPDATE", requires_refetch: false, affected_count: count })]);
        expect(sent()[0].row_ids).toHaveLength(count);
      }
      const inserted = sent()[0];

      const { error: cleanupError } = await supabase
        .from("assignment_groups")
        .delete()
        .eq("assignment_id", assignmentId)
        .like("name", `bulk${tag}%`);
      expect(cleanupError).toBeNull();
      // Wait for the cleanup's own message, so that the next test does not count it: the same ids
      // again, or another full reload.
      await expect
        .poll(() => sent().slice(1))
        .toContainEqual(
          count > 10
            ? expect.objectContaining({ operation: "BULK_UPDATE", requires_refetch: true, affected_count: count })
            : expect.objectContaining({
                operation: "UPDATE",
                requires_refetch: false,
                affected_count: count,
                row_ids: inserted.row_ids
              })
        );
    });
  }

  test("a publish sends each group once, however many statements touch it", async () => {
    const instructorClient = await createAuthenticatedClient(instructor);
    // Fresh assignment: every student is ungrouped there.
    const tag = Date.now().toString(36);
    const fresh = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 21).toISOString(),
      name: `E2E Groups RT publish ${tag}`,
      assignment_slug: `e2e-grp-rt-pub-${tag}`,
      group_config: "groups",
      min_group_size: 1,
      max_group_size: 4,
      group_formation_deadline: addDays(new Date(), 21).toISOString()
    });
    const seen = staffChannel.messages.length;

    // Three groups of up to two: one statement per group and one per member, so seven statements.
    const { data, error } = await instructorClient.rpc("publish_assignment_group_changes", {
      p_class_id: classId,
      p_assignment_id: fresh.id,
      p_groups_to_create: [
        { name: `pubone${tag}`, member_ids: [students[0].private_profile_id, students[1].private_profile_id] },
        { name: `pubtwo${tag}`, member_ids: [students[2].private_profile_id, students[3].private_profile_id] },
        { name: `pubthree${tag}`, member_ids: [students[4].private_profile_id] }
      ],
      p_moves_to_fulfill: []
    });
    expect(error).toBeNull();
    expect((data as { groups_created: number }).groups_created).toBe(3);

    const { data: created } = await supabase.from("assignment_groups").select("id").eq("assignment_id", fresh.id);
    const ids = (created ?? []).map((g) => g.id).sort((x, y) => x - y);
    expect(ids).toHaveLength(3);

    await expect
      .poll(() =>
        staffChannel.messages
          .slice(seen)
          .filter((m) => m.table === "assignment_groups")
          .flatMap((m) => m.row_ids ?? [])
          .sort((x, y) => x - y)
      )
      .toEqual(ids);
    // Nothing more arrives for them later.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const sent = staffChannel.messages.slice(seen).filter((m) => m.table === "assignment_groups");
    expect(sent.flatMap((m) => m.row_ids ?? [])).toHaveLength(3);
    expect(sent.every((m) => m.operation === "UPDATE")).toBe(true);
  });

  for (const count of [10, 11, 49, 300]) {
    test(`a publish of ${count} groups sends ${count > 10 ? "10 id messages, then one full reload" : "its ids"}`, async () => {
      const instructorClient = await createAuthenticatedClient(instructor);
      const tag = `${Date.now().toString(36)}n${count}`;
      const fresh = await insertAssignment({
        class_id: classId,
        due_date: addDays(new Date(), 21).toISOString(),
        name: `E2E Groups RT big publish ${tag}`,
        assignment_slug: `e2e-grp-rt-big-${tag}`,
        group_config: "groups",
        min_group_size: 1,
        max_group_size: 4,
        group_formation_deadline: addDays(new Date(), 21).toISOString()
      });
      const seen = staffChannel.messages.length;

      // One statement per group, all in one transaction.
      const { data, error } = await instructorClient.rpc("publish_assignment_group_changes", {
        p_class_id: classId,
        p_assignment_id: fresh.id,
        p_groups_to_create: Array.from({ length: count }, (_, i) => ({ name: `big${tag}x${i}`, member_ids: [] })),
        p_moves_to_fulfill: []
      });
      expect(error).toBeNull();
      expect((data as { groups_created: number }).groups_created).toBe(count);

      const sent = () => staffChannel.messages.slice(seen).filter((m) => m.table === "assignment_groups");
      const ids = () => sent().flatMap((m) => m.row_ids ?? []);
      if (count > 10) {
        await expect.poll(() => sent().filter((m) => m.requires_refetch).length).toBe(1);
      } else {
        await expect.poll(() => ids().length).toBe(count);
      }
      // Nothing more arrives later.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const messages = sent();
      expect(messages).toHaveLength(Math.min(count, 11));
      expect(new Set(ids()).size).toBe(Math.min(count, 10));
      expect(ids()).toHaveLength(Math.min(count, 10));
      expect(messages.filter((m) => m.requires_refetch)).toEqual(
        count > 10
          ? [expect.objectContaining({ operation: "BULK_UPDATE", requires_refetch: true, affected_count: 11 })]
          : []
      );
    });
  }

  test("realtime refuses a student the staff channel, and the student's channels get no group messages", async () => {
    // Refused for authorization, not a timeout or another error that would pass for one.
    await expect(listen(studentClient, `class:${classId}:staff`)).rejects.toThrow(
      /CHANNEL_ERROR.*(unauthorized|permission)/i
    );

    // Positive controls on the same client: each of its channels does receive messages, so their
    // silence about groups below means something.
    const { error } = await supabase.from("notifications").insert({
      user_id: students[0].user_id,
      class_id: classId,
      subject: { text: "E2E groups realtime control" },
      body: { type: "system", display: "default", message: "E2E groups realtime control" }
    });
    expect(error).toBeNull();
    const { error: classError } = await supabase
      .from("classes")
      .update({ name: `E2E Groups Realtime control ${Date.now().toString(36)}` })
      .eq("id", classId);
    expect(classError).toBeNull();
    await expect
      .poll(() => studentUserChannel.messages.filter((m) => m.table === "notifications").length)
      .toBeGreaterThan(0);
    await expect
      .poll(() => studentsChannel.messages.filter((m) => m.type === "classes_update").length)
      .toBeGreaterThan(0);

    // Every test above changed groups this student was in or could see.
    expect(groupMessages(studentUserChannel)).toHaveLength(0);
    expect(groupMessages(studentsChannel)).toHaveLength(0);
  });
});
