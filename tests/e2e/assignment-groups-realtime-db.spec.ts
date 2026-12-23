/**
 * Realtime contract for assignment groups (#1279), from
 * supabase/migrations/20261223180000_assignment_groups_realtime.sql:
 *   - a membership UPDATE between two groups that both survive names both groups;
 *   - a membership DELETE names the group;
 *   - one statement over 50 groups sends a single full-reload message (requires_refetch, no ids);
 *   - a publish sends each group once, however many statements touch it, and after 50 groups one
 *     full-reload message instead of the rest;
 *   - every message is an id-only UPDATE on class:<class_id>:staff. Realtime refuses a student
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

const groupMessages = (listener: Listener) => listener.messages.filter((m) => m.table === "assignment_groups");

/** Messages naming any of these group ids. */
const naming = (listener: Listener, ids: number[]) =>
  groupMessages(listener).filter((m) => (m.row_ids ?? []).some((id) => ids.includes(id)));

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
    await new Promise((resolve) => setTimeout(resolve, 500));
    const seen = staffChannel.messages.length;

    const { error } = await supabase
      .from("assignment_groups_members")
      .update({ assignment_group_id: joined })
      .eq("assignment_id", assignmentId)
      .eq("profile_id", a.private_profile_id);
    expect(error).toBeNull();

    await expect
      .poll(() => staffChannel.messages.slice(seen).filter((m) => m.table === "assignment_groups"))
      .toEqual([
        expect.objectContaining({
          type: "table_change",
          operation: "UPDATE",
          row_ids: [left, joined].sort((x, y) => x - y),
          requires_refetch: false
        })
      ]);
    expect(staffChannel.messages.slice(seen)[0].data).toBeUndefined();
  });

  test("a membership DELETE names the group", async () => {
    const [, , , d, e] = students;
    const group = await insertGroup(`del${Date.now().toString(36)}`, [d, e]);
    await expect.poll(() => naming(staffChannel, [group]).length).toBeGreaterThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const seen = staffChannel.messages.length;

    const { error } = await supabase
      .from("assignment_groups_members")
      .delete()
      .eq("assignment_id", assignmentId)
      .eq("profile_id", e.private_profile_id);
    expect(error).toBeNull();

    await expect
      .poll(() => staffChannel.messages.slice(seen).filter((m) => m.table === "assignment_groups"))
      .toEqual([expect.objectContaining({ operation: "UPDATE", row_ids: [group], requires_refetch: false })]);
  });

  test("one statement over 50 groups sends a single full-reload message", async () => {
    const seen = staffChannel.messages.length;
    const tag = Date.now().toString(36);
    const { error } = await supabase.from("assignment_groups").insert(
      Array.from({ length: 51 }, (_, i) => ({
        assignment_id: assignmentId,
        class_id: classId,
        name: `bulk${tag}${i}`
      }))
    );
    expect(error).toBeNull();

    await expect
      .poll(() => staffChannel.messages.slice(seen).filter((m) => m.table === "assignment_groups"))
      .toEqual([expect.objectContaining({ operation: "UPDATE", requires_refetch: true, affected_count: 51 })]);
    expect(staffChannel.messages.slice(seen)[0].row_ids).toBeUndefined();

    const { error: cleanupError } = await supabase
      .from("assignment_groups")
      .delete()
      .eq("assignment_id", assignmentId)
      .like("name", `bulk${tag}%`);
    expect(cleanupError).toBeNull();
  });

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

  test("a publish of 51 groups sends 50 id messages, then one full reload", async () => {
    const instructorClient = await createAuthenticatedClient(instructor);
    const tag = Date.now().toString(36);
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
      p_groups_to_create: Array.from({ length: 51 }, (_, i) => ({ name: `big${tag}${i}`, member_ids: [] })),
      p_moves_to_fulfill: []
    });
    expect(error).toBeNull();
    expect((data as { groups_created: number }).groups_created).toBe(51);

    const sent = () => staffChannel.messages.slice(seen).filter((m) => m.table === "assignment_groups");
    await expect.poll(() => sent().filter((m) => m.requires_refetch).length).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const messages = sent();
    expect(messages).toHaveLength(51);
    expect(messages.filter((m) => m.requires_refetch)).toEqual([
      expect.objectContaining({ operation: "UPDATE", requires_refetch: true, affected_count: 51 })
    ]);
    const ids = messages.flatMap((m) => m.row_ids ?? []);
    expect(new Set(ids).size).toBe(50);
    expect(ids).toHaveLength(50);
  });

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
