/**
 * Run from supabase/functions:  deno test --no-check _shared/cbtf/matchReservation.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import { centerDayWindow, linkReservation, matchReservations, normalizeUid, normalizeUin } from "./matchReservation.ts";
import type { PrairieTestReservation } from "./types.ts";

const NOW = new Date("2026-12-17T15:00:00Z");
const min = (m: number) => new Date(NOW.getTime() + m * 60_000).toISOString();

function res(overrides: Partial<PrairieTestReservation> = {}): PrairieTestReservation {
  return {
    id: "res_1",
    session_start: min(10),
    session_end: min(60),
    status: "upcoming",
    user_uid: "husky.j@northeastern.edu",
    user_uin: "001234567",
    course_short_name: "CS 2510",
    exam_name: "Midterm 2",
    session_id: null,
    session_status: null,
    location_id: "loc_wvh_102",
    location_name: "WVH 102",
    user_name: null,
    exam_uuid: null,
    is_paper_exam: null,
    checked_in_at: null,
    allowed_duration_minutes: null,
    time_extension_perc: null,
    seat: null,
    seat_group_name: null,
    accommodations: null,
    proctor_instructions: null,
    can_check_in: null,
    can_undo_check_in: null,
    prairietest_session_url: null,
    ...overrides
  };
}

const JANE = { nuid: "001234567", email: "husky.j@northeastern.edu" };
const OPTS = { now: NOW, check_in_lead_minutes: 30, allow_late_check_in: true };

function classify(r: PrairieTestReservation, opts: Partial<typeof OPTS & { location_id: string }> = {}) {
  return matchReservations([r], JANE, { ...OPTS, ...opts }).candidates[0];
}

Deno.test("normalizeUin strips spaces and dashes and zero-pads to 9 digits", () => {
  assertEquals(normalizeUin("001234567"), "001234567");
  assertEquals(normalizeUin("123-456-7"), "001234567");
  assertEquals(normalizeUin(" 1234567 "), "001234567");
  assertEquals(normalizeUin(1234567), "001234567");
  assertEquals(normalizeUin("0001234567"), "001234567", "leading zeros do not count (numeric comparison)");
  assertEquals(normalizeUin("1234567890"), null, "more than 9 significant digits");
  assertEquals(normalizeUin("12a4567"), null);
  assertEquals(normalizeUin(""), null);
  assertEquals(normalizeUin(null), null);
  assertEquals(normalizeUin(-1), null);
  assertEquals(normalizeUin(1.5), null);
});

Deno.test("normalizeUid trims and lower-cases", () => {
  assertEquals(normalizeUid("  Husky.J@NorthEastern.edu "), "husky.j@northeastern.edu");
  assertEquals(normalizeUid("   "), null);
  assertEquals(normalizeUid(undefined), null);
});

Deno.test("links on user_uin first, regardless of format", () => {
  assertEquals(linkReservation(res({ user_uin: "1234567", user_uid: null }), JANE), {
    matched_on: "uin",
    identity_mismatch: false
  });
});

Deno.test("falls back to user_uid when the reservation has no user_uin", () => {
  assertEquals(linkReservation(res({ user_uin: null, user_uid: "HUSKY.J@northeastern.edu" }), JANE), {
    matched_on: "uid",
    identity_mismatch: false
  });
});

Deno.test("drops a reservation that matches neither identifier", () => {
  assertEquals(linkReservation(res({ user_uin: "009999999", user_uid: "someone@northeastern.edu" }), JANE), null);
  assertEquals(linkReservation(res({ user_uin: "009999999", user_uid: null }), JANE), null);
  assertEquals(matchReservations([res({ user_uin: "009999999", user_uid: null })], JANE, OPTS).candidates, []);
});

Deno.test("identity mismatch: UIN agrees but uid conflicts", () => {
  const c = classify(res({ user_uid: "other@northeastern.edu" }));
  assertEquals(c.identity_mismatch, true);
  assertEquals(c.classification, "identity_mismatch");
  assertEquals(c.schedule_classification, "eligible_now");
  assertEquals(c.can_check_in, false);
});

Deno.test("identity mismatch: uid agrees but UIN conflicts", () => {
  const c = classify(res({ user_uin: "009999999" }));
  assertEquals(c.matched_on, "uid");
  assertEquals(c.identity_mismatch, true);
  assertEquals(c.can_check_in, false);
});

Deno.test("no mismatch when only one side knows an identifier (Khoury down, manual NUID)", () => {
  const r = matchReservations([res({ user_uid: "other@northeastern.edu" })], { nuid: "001234567" }, OPTS);
  assertEquals(r.candidates[0].identity_mismatch, false);
  assertEquals(r.candidates[0].classification, "eligible_now");
  assertEquals(r.identity_mismatch, false);
});

Deno.test("eligible inside the lead window, not late", () => {
  const c = classify(res({ session_start: min(25) }));
  assertEquals(c.classification, "eligible_now");
  assertEquals(c.is_late_arrival, false);
  assertEquals(c.minutes_until_start, 25);
  assertEquals(c.can_check_in, true);
});

Deno.test("eligible exactly at the window opening", () => {
  assertEquals(classify(res({ session_start: min(30), session_end: min(80) })).classification, "eligible_now");
});

Deno.test("too early before the lead window", () => {
  const c = classify(res({ session_start: min(31), session_end: min(90) }));
  assertEquals(c.classification, "too_early");
  assertEquals(c.can_check_in, false);
  assertEquals(classify(res({ session_start: min(180), session_end: min(230) })).classification, "too_early");
});

Deno.test("late arrival after start when late check-in is allowed", () => {
  const c = classify(res({ session_start: min(-8), session_end: min(42) }));
  assertEquals(c.classification, "eligible_now");
  assertEquals(c.is_late_arrival, true);
  assertEquals(c.minutes_until_start, -8);
});

Deno.test("late check-in disabled after start", () => {
  const c = classify(res({ session_start: min(-8), session_end: min(42) }), { allow_late_check_in: false });
  assertEquals(c.classification, "late_check_in_disabled");
  assertEquals(c.can_check_in, false);
});

Deno.test("session ended", () => {
  assertEquals(classify(res({ session_start: min(-60), session_end: min(-1) })).classification, "session_ended");
});

Deno.test("wrong location only when the desk is filtered and the room differs", () => {
  const r = res({ location_id: "loc_wvh_108" });
  assertEquals(classify(r, { location_id: "loc_wvh_102" }).classification, "wrong_location");
  assertEquals(classify(r).classification, "eligible_now", "no room filter");
  assertEquals(classify(res({ location_id: null }), { location_id: "loc_wvh_102" }).classification, "eligible_now");
  assertEquals(classify(res(), { location_id: "loc_wvh_102" }).classification, "eligible_now");
  // A future exam in another room is too early, not wrong room.
  assertEquals(
    classify(res({ location_id: "loc_wvh_108", session_start: min(120), session_end: min(170) }), {
      location_id: "loc_wvh_102"
    }).classification,
    "too_early"
  );
});

Deno.test("status classifications", () => {
  assertEquals(classify(res({ status: "checked_in" })).classification, "already_checked_in");
  assertEquals(classify(res({ status: "in_progress" })).classification, "in_progress");
  assertEquals(classify(res({ status: "completed" })).classification, "completed");
  assertEquals(classify(res({ status: "missed" })).classification, "missed");
  assertEquals(classify(res({ status: "unknown" })).classification, "unknown_status");
});

Deno.test("PrairieTest can_check_in: false blocks one-click check-in", () => {
  const c = classify(res({ can_check_in: false }));
  assertEquals(c.classification, "eligible_now");
  assertEquals(c.can_check_in, false);
});

Deno.test("sorts eligible, wrong room, checked in / in progress, too early, finished", () => {
  const reservations = [
    res({ id: "done", status: "completed", session_start: min(-120), session_end: min(-70) }),
    res({ id: "early", session_start: min(180), session_end: min(230) }),
    res({ id: "progress", status: "in_progress", session_start: min(-10), session_end: min(40) }),
    res({ id: "wrong", location_id: "loc_wvh_108" }),
    res({ id: "missed", status: "missed", session_start: min(-300), session_end: min(-250) }),
    res({ id: "now" }),
    res({ id: "checked", status: "checked_in" })
  ];
  const r = matchReservations(reservations, JANE, { ...OPTS, location_id: "loc_wvh_102" });
  assertEquals(
    r.candidates.map((c) => c.reservation.id),
    ["now", "wrong", "checked", "progress", "early", "done", "missed"]
  );
  assertEquals(r.recommended_reservation_id, "now");
});

Deno.test("a mismatched reservation sorts with its schedule tier, ahead of unflagged ones", () => {
  const r = matchReservations(
    [
      res({ id: "ok" }),
      res({ id: "bad", user_uid: "other@northeastern.edu" }),
      res({ id: "old", status: "completed", user_uid: "other@northeastern.edu" })
    ],
    JANE,
    OPTS
  );
  assertEquals(
    r.candidates.map((c) => c.reservation.id),
    ["bad", "ok", "old"]
  );
  assertEquals(r.identity_mismatch, true);
  assertEquals(r.recommended_reservation_id, "ok");
});

Deno.test("nearest session first within a tier", () => {
  const r = matchReservations(
    [
      res({ id: "later", session_start: min(300), session_end: min(350) }),
      res({ id: "sooner", session_start: min(90), session_end: min(140) })
    ],
    JANE,
    OPTS
  );
  assertEquals(
    r.candidates.map((c) => c.reservation.id),
    ["sooner", "later"]
  );
  assertEquals(r.recommended_reservation_id, null);
});

Deno.test("centerDayWindow spans the center's local day", () => {
  // 10:00 EST on Dec 17 -> local midnight is 05:00Z.
  assertEquals(centerDayWindow(new Date("2026-12-17T15:00:00Z"), "America/New_York"), {
    from: "2026-12-17T05:00:00Z",
    to: "2026-12-18T05:00:00Z"
  });
  // 22:30 EST on Dec 17 is already Dec 18 in UTC.
  assertEquals(centerDayWindow(new Date("2026-12-18T03:30:00Z"), "America/New_York"), {
    from: "2026-12-17T05:00:00Z",
    to: "2026-12-18T05:00:00Z"
  });
  // DST starts on 2026-03-08: the day is 23 hours long.
  assertEquals(centerDayWindow(new Date("2026-03-08T15:00:00Z"), "America/New_York"), {
    from: "2026-03-08T05:00:00Z",
    to: "2026-03-09T04:00:00Z"
  });
  assertEquals(centerDayWindow(new Date("2026-12-17T15:00:00Z"), "UTC"), {
    from: "2026-12-17T00:00:00Z",
    to: "2026-12-18T00:00:00Z"
  });
});

Deno.test("centerDayWindow falls back to ±24h for an unknown time zone", () => {
  assertEquals(centerDayWindow(NOW, "Not/AZone"), { from: "2026-12-16T15:00:00Z", to: "2026-12-18T15:00:00Z" });
});
