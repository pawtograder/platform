import { expect, test } from "@playwright/test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  createAuthenticatedClient,
  createClass,
  createUserInClass,
  insertHelpRequest,
  insertOfficeHoursQueue,
  supabase
} from "@/tests/e2e/TestingUtils";
import type { TestingUser } from "@/tests/e2e/TestingUtils";

// Contract tests for office hours escalation
// (supabase/migrations/20261116150100_help_request_escalation.sql). No browser: these pin the
// guardrails the UI relies on, because the UI only hides buttons and a student can call PostgREST
// directly.
//   * only the staff member currently helping can escalate, and only while in_progress;
//   * staff Resolve opens a check-in window; End ticket closes for good;
//   * a student can escalate only from that window, with a note;
//   * students cannot write escalation fields, reopen a ticket, or read staff notes.
test.describe("help request escalation RPCs", () => {
  test.describe.configure({ timeout: 180_000 });

  let classId: number;
  let ta: TestingUser;
  let otherTa: TestingUser;
  let student: TestingUser;
  let outsider: TestingUser;
  let taClient: SupabaseClient<Database>;
  let otherTaClient: SupabaseClient<Database>;
  let studentClient: SupabaseClient<Database>;
  let outsiderClient: SupabaseClient<Database>;

  // Each ticket gets its own queue. The student is the same in every test, and the
  // one-solo-request-per-queue rule would otherwise make each test depend on tickets the
  // earlier ones left open.
  async function freshRequest(status: "open" | "in_progress" = "in_progress"): Promise<number> {
    const queue = await insertOfficeHoursQueue({ class_id: classId, name: `Escalation queue ${Date.now()}` });
    const { id } = await insertHelpRequest({
      class_id: classId,
      help_queue_id: queue.id,
      student_profile_id: student.private_profile_id,
      request: `Escalation contract ${Date.now()}`
    });
    if (status === "in_progress") {
      const { error } = await supabase
        .from("help_requests")
        .update({ status: "in_progress", assignee: ta.private_profile_id })
        .eq("id", id);
      expect(error).toBeNull();
    }
    return id;
  }

  async function row(id: number) {
    const { data, error } = await supabase.from("help_requests").select("*").eq("id", id).single();
    expect(error).toBeNull();
    return data!;
  }

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const course = await createClass({ name: `E2E Escalation ${suffix}` });
    classId = course.id;
    ta = await createUserInClass({
      role: "grader",
      class_id: classId,
      name: `E2E Escalation TA ${suffix}`,
      email: `e2e-escalation-ta-${suffix}@pawtograder.net`
    });
    otherTa = await createUserInClass({
      role: "grader",
      class_id: classId,
      name: `E2E Escalation TA2 ${suffix}`,
      email: `e2e-escalation-ta2-${suffix}@pawtograder.net`
    });
    student = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Escalation Student ${suffix}`,
      email: `e2e-escalation-student-${suffix}@pawtograder.net`
    });
    outsider = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Escalation Outsider ${suffix}`,
      email: `e2e-escalation-outsider-${suffix}@pawtograder.net`
    });
    [taClient, otherTaClient, studentClient, outsiderClient] = await Promise.all(
      [ta, otherTa, student, outsider].map((u) => createAuthenticatedClient(u))
    );
  });

  test("assigned TA escalates: ticket reopens flagged and the note is recorded", async () => {
    const id = await freshRequest();
    const { error } = await taClient.rpc("escalate_help_request", {
      p_help_request_id: id,
      p_note: "  Successor's right child is dropped  "
    });
    expect(error).toBeNull();

    const r = await row(id);
    expect(r.status).toBe("open");
    expect(r.assignee).toBeNull();
    expect(r.escalation_count).toBe(1);

    const { data: notes } = await otherTaClient.from("help_request_escalations").select("*").eq("help_request_id", id);
    expect(notes).toHaveLength(1);
    expect(notes![0]).toMatchObject({ source: "staff", note: "Successor's right child is dropped" });
    expect(notes![0].previous_assignee).toBe(ta.private_profile_id);
  });

  test("escalation is refused for a waiting ticket, another TA, a student, or an empty note", async () => {
    const waiting = await freshRequest("open");
    expect(
      (await taClient.rpc("escalate_help_request", { p_help_request_id: waiting, p_note: "x" })).error
    ).not.toBeNull();

    const active = await freshRequest();
    expect(
      (await otherTaClient.rpc("escalate_help_request", { p_help_request_id: active, p_note: "x" })).error
    ).not.toBeNull();
    expect(
      (await studentClient.rpc("escalate_help_request", { p_help_request_id: active, p_note: "x" })).error
    ).not.toBeNull();
    expect(
      (await taClient.rpc("escalate_help_request", { p_help_request_id: active, p_note: "   " })).error
    ).not.toBeNull();
    // One-argument btrim strips spaces only, so tabs and newlines need their own check.
    expect(
      (await taClient.rpc("escalate_help_request", { p_help_request_id: active, p_note: "\t\n \r\n" })).error
    ).not.toBeNull();
    expect((await row(active)).escalation_count).toBe(0);
  });

  test("Resolve opens a check-in; 'not fixed' escalates with the student's note", async () => {
    const id = await freshRequest();
    expect(
      (await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: false })).error
    ).toBeNull();
    const resolved = await row(id);
    expect(resolved.status).toBe("resolved");
    expect(new Date(resolved.check_in_expires_at!).getTime()).toBeGreaterThan(Date.now());

    // Not on the ticket, and no note: both refused.
    expect(
      (await outsiderClient.rpc("answer_help_request_check_in", { p_help_request_id: id, p_fixed: false, p_note: "n" }))
        .error
    ).not.toBeNull();
    expect(
      (await studentClient.rpc("answer_help_request_check_in", { p_help_request_id: id, p_fixed: false, p_note: "" }))
        .error
    ).not.toBeNull();

    const { error } = await studentClient.rpc("answer_help_request_check_in", {
      p_help_request_id: id,
      p_fixed: false,
      p_note: "Still lost on the recursion"
    });
    expect(error).toBeNull();
    const reopened = await row(id);
    expect(reopened).toMatchObject({ status: "open", assignee: null, escalation_count: 1, resolved_at: null });
    expect(reopened.check_in_expires_at).toBeNull();

    // A second answer in the same window is refused: the check-in is used up.
    expect(
      (await studentClient.rpc("answer_help_request_check_in", { p_help_request_id: id, p_fixed: true })).error
    ).not.toBeNull();
  });

  test("resolving a ticket nobody picked up opens no check-in", async () => {
    const id = await freshRequest("open");
    expect(
      (await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: false })).error
    ).toBeNull();
    const r = await row(id);
    expect(r.status).toBe("resolved");
    expect(r.check_in_expires_at).toBeNull();
    expect(
      (await studentClient.rpc("answer_help_request_check_in", { p_help_request_id: id, p_fixed: false, p_note: "n" }))
        .error
    ).not.toBeNull();
  });

  test("'not fixed' can't reopen a solo ticket while another is open in the same queue", async () => {
    const first = await freshRequest();
    expect(
      (await taClient.rpc("finish_help_request", { p_help_request_id: first, p_end_ticket: false })).error
    ).toBeNull();

    // The first ticket is resolved with its check-in pending, so it doesn't count against the
    // one-solo-request rule and the student can open a second one in the same queue.
    const second = await insertHelpRequest({
      class_id: classId,
      help_queue_id: (await row(first)).help_queue,
      student_profile_id: student.private_profile_id,
      request: `Second ticket ${Date.now()}`
    });

    const { error } = await studentClient.rpc("answer_help_request_check_in", {
      p_help_request_id: first,
      p_fixed: false,
      p_note: "Still stuck"
    });
    expect(error?.code).toBe("23505");
    // The client shows dedicated copy for this hint instead of the generic "refresh" text.
    expect(error?.hint).toBe("help_request_solo_reopen_conflict");
    // DETAIL names the blocking request so the student knows which one to finish.
    expect(error?.details).toBe(String(second.id));
    const r = await row(first);
    expect(r).toMatchObject({ status: "resolved", escalation_count: 0 });
    expect(r.check_in_expires_at).not.toBeNull();

    // Saying it was fixed still works.
    expect(
      (await studentClient.rpc("answer_help_request_check_in", { p_help_request_id: first, p_fixed: true })).error
    ).toBeNull();
  });

  test("'fixed' clears the check-in and leaves the ticket resolved", async () => {
    const id = await freshRequest();
    await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: false });
    expect(
      (await studentClient.rpc("answer_help_request_check_in", { p_help_request_id: id, p_fixed: true })).error
    ).toBeNull();
    const r = await row(id);
    expect(r.status).toBe("resolved");
    expect(r.check_in_expires_at).toBeNull();
  });

  test("End ticket is final: no check-in, no escalation, no reopening", async () => {
    const id = await freshRequest();
    expect((await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: true })).error).toBeNull();
    const r = await row(id);
    expect(r.status).toBe("closed");
    expect(r.check_in_expires_at).toBeNull();

    expect(
      (await studentClient.rpc("answer_help_request_check_in", { p_help_request_id: id, p_fixed: false, p_note: "n" }))
        .error
    ).not.toBeNull();
    const studentReopen = await studentClient.from("help_requests").update({ status: "open" }).eq("id", id);
    expect(studentReopen.error?.code).toBe("42501");
    expect((await row(id)).status).toBe("closed");

    // Staff can't undo it with a direct update either.
    const staffReopen = await taClient.from("help_requests").update({ status: "open" }).eq("id", id);
    expect(staffReopen.error).not.toBeNull();
    expect((await row(id)).status).toBe("closed");
  });

  test("End ticket withdraws a pending check-in", async () => {
    const id = await freshRequest();
    await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: false });
    expect((await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: true })).error).toBeNull();
    expect((await row(id)).status).toBe("closed");
    expect(
      (await studentClient.rpc("answer_help_request_check_in", { p_help_request_id: id, p_fixed: false, p_note: "n" }))
        .error
    ).not.toBeNull();
  });

  test("End ticket after Resolve logs the resolution once", async () => {
    const id = await freshRequest();
    await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: false });
    expect((await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: true })).error).toBeNull();
    const { data: activity, error } = await supabase
      .from("student_help_activity")
      .select("student_profile_id")
      .eq("help_request_id", id)
      .eq("activity_type", "request_resolved");
    expect(error).toBeNull();
    expect(activity).toEqual([{ student_profile_id: student.private_profile_id }]);
  });

  test("End ticket refuses a resolved ticket whose check-in has lapsed", async () => {
    const id = await freshRequest();
    await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: false });
    await supabase
      .from("help_requests")
      .update({ check_in_expires_at: new Date(Date.now() - 60_000).toISOString() })
      .eq("id", id);
    expect(
      (await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: true })).error
    ).not.toBeNull();
    expect((await row(id)).status).toBe("resolved");
  });

  test("Resolve and End ticket both refuse a ticket with a live video call", async () => {
    const id = await freshRequest();
    await supabase.from("help_requests").update({ is_video_live: true }).eq("id", id);
    expect(
      (await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: true })).error
    ).not.toBeNull();
    expect(
      (await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: false })).error
    ).not.toBeNull();
    expect((await row(id)).status).toBe("in_progress");
  });

  test("an expired check-in is refused", async () => {
    const id = await freshRequest();
    await taClient.rpc("finish_help_request", { p_help_request_id: id, p_end_ticket: false });
    await supabase
      .from("help_requests")
      .update({ check_in_expires_at: new Date(Date.now() - 60_000).toISOString() })
      .eq("id", id);
    expect(
      (await studentClient.rpc("answer_help_request_check_in", { p_help_request_id: id, p_fixed: false, p_note: "n" }))
        .error
    ).not.toBeNull();
  });

  test("students cannot write escalation fields, reopen tickets, or read notes", async () => {
    const id = await freshRequest();
    await taClient.rpc("escalate_help_request", { p_help_request_id: id, p_note: "Staff-only context" });

    const reset = await studentClient.from("help_requests").update({ escalation_count: 0 }).eq("id", id);
    expect(reset.error?.code).toBe("42501");
    const retime = await studentClient
      .from("help_requests")
      .update({ last_escalated_at: new Date().toISOString() })
      .eq("id", id);
    expect(retime.error?.code).toBe("42501");
    const window = await studentClient
      .from("help_requests")
      .update({ check_in_expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      .eq("id", id);
    expect(window.error).not.toBeNull();
    expect((await row(id)).escalation_count).toBe(1);

    const { data: visibleNotes } = await studentClient
      .from("help_request_escalations")
      .select("*")
      .eq("help_request_id", id);
    expect(visibleNotes).toEqual([]);

    const insert = await studentClient.from("help_request_escalations").insert({
      class_id: classId,
      help_request_id: id,
      escalated_by: student.private_profile_id,
      source: "student",
      note: "forged"
    });
    expect(insert.error).not.toBeNull();
  });

  test("students may only move an open or in-progress request to resolved", async () => {
    const id = await freshRequest("open");
    const take = await studentClient.from("help_requests").update({ status: "in_progress" }).eq("id", id);
    expect(take.error?.code).toBe("42501");
    expect((await row(id)).status).toBe("open");
    const resolve = await studentClient.from("help_requests").update({ status: "resolved" }).eq("id", id);
    expect(resolve.error).toBeNull();
    expect((await row(id)).status).toBe("resolved");
    const reopen = await studentClient.from("help_requests").update({ status: "open" }).eq("id", id);
    expect(reopen.error?.code).toBe("42501");
    expect((await row(id)).status).toBe("resolved");
  });

  test("staff cannot write escalation fields directly either", async () => {
    const id = await freshRequest();
    const bump = await taClient.from("help_requests").update({ escalation_count: 5 }).eq("id", id);
    expect(bump.error?.code).toBe("42501");
    const retime = await taClient
      .from("help_requests")
      .update({ last_escalated_at: new Date().toISOString() })
      .eq("id", id);
    expect(retime.error?.code).toBe("42501");
    const window = await taClient
      .from("help_requests")
      .update({ check_in_expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      .eq("id", id);
    expect(window.error).not.toBeNull();
    const r = await row(id);
    expect(r.escalation_count).toBe(0);
    expect(r.check_in_expires_at).toBeNull();

    // Ordinary staff edits to the same row still go through.
    expect(
      (await taClient.from("help_requests").update({ assignee: otherTa.private_profile_id }).eq("id", id)).error
    ).toBeNull();
  });

  test("nobody can create a ticket that already has escalation state", async () => {
    const { help_queue_id } = await insertHelpRequest({
      class_id: classId,
      student_profile_id: student.private_profile_id,
      request: `Escalation insert queue ${Date.now()}`
    });
    const newTicket = (request: string) => ({
      class_id: classId,
      help_queue: help_queue_id,
      created_by: student.private_profile_id,
      request
    });
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();

    // Control: the same insert with default escalation columns is allowed, so the failures
    // below come from the escalation guard, not from the INSERT policy.
    expect((await studentClient.from("help_requests").insert(newTicket("plain"))).error).toBeNull();

    for (const forged of [
      { escalation_count: 1 },
      { last_escalated_at: new Date().toISOString() },
      { check_in_expires_at: inAnHour }
    ]) {
      const { error } = await studentClient.from("help_requests").insert({ ...newTicket("forged"), ...forged });
      expect(error, JSON.stringify(forged)).not.toBeNull();
      expect(error!.message).toContain("starts with no escalation state");
    }

    const staff = await taClient.from("help_requests").insert({ ...newTicket("staff forged"), escalation_count: 1 });
    expect(staff.error).not.toBeNull();
    expect(staff.error!.message).toContain("starts with no escalation state");

    const { data: forgedRows } = await supabase
      .from("help_requests")
      .select("id")
      .eq("class_id", classId)
      .in("request", ["forged", "staff forged"]);
    expect(forgedRows).toEqual([]);
  });

  test("a student can still resolve their own open ticket", async () => {
    const id = await freshRequest("open");
    const { error } = await studentClient
      .from("help_requests")
      .update({ status: "resolved", resolved_by: student.private_profile_id, resolved_at: new Date().toISOString() })
      .eq("id", id);
    expect(error).toBeNull();
    const r = await row(id);
    expect(r.status).toBe("resolved");
    expect(r.check_in_expires_at).toBeNull();
  });

  test("resolved_at comes from the database clock, matching the work session's ended_at", async () => {
    const id = await freshRequest("in_progress");
    // A browser clock 10 minutes fast. Before the stamp trigger this value was stored as-is and
    // landed after the session's ended_at, which the wait-time calculation counted as a wait.
    const fastClientClock = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const { error } = await studentClient
      .from("help_requests")
      .update({ status: "resolved", resolved_by: student.private_profile_id, resolved_at: fastClientClock })
      .eq("id", id);
    expect(error).toBeNull();

    const r = await row(id);
    expect(r.status).toBe("resolved");
    expect(r.resolved_at).not.toBe(fastClientClock);
    const { data: sessions, error: sessionsError } = await supabase
      .from("help_request_work_sessions")
      .select("ended_at")
      .eq("help_request_id", id);
    expect(sessionsError).toBeNull();
    expect(sessions).toHaveLength(1);
    expect(new Date(r.resolved_at!).getTime()).toBe(new Date(sessions![0].ended_at!).getTime());

    // An update that is not a transition into resolved/closed keeps the written value, so a
    // correction to an already-terminal row (the CLI's --force close) is not restamped.
    const backdated = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { error: closeError } = await supabase
      .from("help_requests")
      .update({ status: "closed", resolved_at: backdated })
      .eq("id", id);
    expect(closeError).toBeNull();
    const closed = await row(id);
    expect(closed.status).toBe("closed");
    expect(new Date(closed.resolved_at!).getTime()).toBe(new Date(backdated).getTime());
  });
});
