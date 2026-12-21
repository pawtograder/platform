/**
 * Links a Khoury Admin student to their PrairieTest reservations and classifies each one for the
 * check-in desk (docs/cbtf-proctoring/adr-architecture.md, decision 2). Pure: no I/O, `now` is an
 * argument.
 *
 * - Primary key: reservation `user_uin` equals the student's NUID.
 * - Fallback key, used only when the reservation has no `user_uin`: `user_uid` equals the email.
 * - Identity-mismatch guard: when a reservation carries both identifiers and either one disagrees
 *   with Khoury Admin, the reservation is flagged and cannot be checked in with one click.
 */
import type {
  PrairieTestReservation,
  ReservationCandidate,
  ReservationClassification,
  ReservationMatchKey,
  ReservationMatchResult
} from "./types.ts";

/**
 * A 9-digit, zero-padded NUID, or null. Whitespace and dashes are removed and leading zeros do not
 * matter, so `"123-456-7"`, `1234567` and `"0001234567"` all become `"001234567"`. Comparing these
 * strings is the same as comparing the numbers.
 */
export function normalizeUin(uin: unknown): string | null {
  let digits: string;
  if (typeof uin === "number") {
    if (!Number.isSafeInteger(uin) || uin < 0) return null;
    digits = String(uin);
  } else if (typeof uin === "string") {
    digits = uin.replace(/[\s-]/g, "");
  } else {
    return null;
  }
  if (!/^\d+$/.test(digits)) return null;
  const significant = digits.replace(/^0+/, "");
  if (significant.length > 9) return null;
  return significant.padStart(9, "0");
}

/** A PrairieTest uid / institutional email, trimmed and lower-cased; null when empty. */
export function normalizeUid(uid: unknown): string | null {
  if (typeof uid !== "string") return null;
  const t = uid.trim().toLowerCase();
  return t.length > 0 ? t : null;
}

/** Who the desk believes the student is. Either field may be unknown (for example when Khoury is down). */
export type StudentIdentity = { nuid?: string | null; email?: string | null };

export type MatchOptions = {
  now: Date;
  check_in_lead_minutes: number;
  allow_late_check_in: boolean;
  /** The room the desk is filtered to (PrairieTest `location_id`), if any. */
  location_id?: string | null;
};

type LinkResult = { matched_on: ReservationMatchKey; identity_mismatch: boolean } | null;

/** Whether the reservation belongs to the student, and whether its identifiers conflict. */
export function linkReservation(reservation: PrairieTestReservation, student: StudentIdentity): LinkResult {
  const studentUin = normalizeUin(student.nuid);
  const studentUid = normalizeUid(student.email);
  const resUin = normalizeUin(reservation.user_uin);
  const resUid = normalizeUid(reservation.user_uid);

  const uinAgrees = resUin !== null && studentUin !== null && resUin === studentUin;
  const uidAgrees = resUid !== null && studentUid !== null && resUid === studentUid;
  const uinConflicts = resUin !== null && studentUin !== null && resUin !== studentUin;
  const uidConflicts = resUid !== null && studentUid !== null && resUid !== studentUid;

  if (uinAgrees) return { matched_on: "uin", identity_mismatch: uidConflicts };
  // The email decides only when the reservation has no UIN. A reservation whose UIN disagrees but
  // whose email agrees still reaches the desk, flagged, so the proctor sees the conflict instead of
  // "no reservation".
  if (uidAgrees) return { matched_on: "uid", identity_mismatch: uinConflicts };
  return null;
}

type ScheduleClassification = Exclude<ReservationClassification, "identity_mismatch">;

function classifySchedule(
  reservation: PrairieTestReservation,
  opts: MatchOptions
): { classification: ScheduleClassification; is_late_arrival: boolean } {
  switch (reservation.status) {
    case "checked_in":
      return { classification: "already_checked_in", is_late_arrival: false };
    case "in_progress":
      return { classification: "in_progress", is_late_arrival: false };
    case "completed":
      return { classification: "completed", is_late_arrival: false };
    case "missed":
      return { classification: "missed", is_late_arrival: false };
    case "unknown":
      return { classification: "unknown_status", is_late_arrival: false };
    case "upcoming":
      break;
  }

  const now = opts.now.getTime();
  const start = Date.parse(reservation.session_start);
  const end = Date.parse(reservation.session_end);
  const opens = start - opts.check_in_lead_minutes * 60_000;

  if (now > end) return { classification: "session_ended", is_late_arrival: false };
  if (now < opens) return { classification: "too_early", is_late_arrival: false };
  const started = now >= start;
  if (started && !opts.allow_late_check_in) {
    return { classification: "late_check_in_disabled", is_late_arrival: true };
  }
  if (opts.location_id && reservation.location_id && reservation.location_id !== opts.location_id) {
    return { classification: "wrong_location", is_late_arrival: started };
  }
  return { classification: "eligible_now", is_late_arrival: started };
}

const SORT_TIER: Record<ScheduleClassification, number> = {
  eligible_now: 0,
  wrong_location: 1,
  already_checked_in: 2,
  in_progress: 2,
  too_early: 3,
  completed: 4,
  missed: 4,
  session_ended: 4,
  late_check_in_disabled: 4,
  unknown_status: 4
};

/**
 * The student's reservations, classified and ordered: eligible now, wrong room, already checked in
 * or in progress, too early, then finished. A mismatched reservation sorts with its schedule tier
 * (ahead of an unflagged one in the same tier) so the block is shown where the proctor looks.
 * Reservations that do not belong to the student are dropped.
 */
export function matchReservations(
  reservations: readonly PrairieTestReservation[],
  student: StudentIdentity,
  opts: MatchOptions
): ReservationMatchResult {
  const now = opts.now.getTime();
  const candidates: ReservationCandidate[] = [];
  for (const reservation of reservations) {
    const link = linkReservation(reservation, student);
    if (!link) continue;
    const schedule = classifySchedule(reservation, opts);
    const classification: ReservationClassification = link.identity_mismatch
      ? "identity_mismatch"
      : schedule.classification;
    const minutes_until_start = Math.round((Date.parse(reservation.session_start) - now) / 60_000);
    candidates.push({
      reservation,
      classification,
      schedule_classification: schedule.classification,
      matched_on: link.matched_on,
      identity_mismatch: link.identity_mismatch,
      is_late_arrival: schedule.is_late_arrival,
      minutes_until_start,
      can_check_in: classification === "eligible_now" && reservation.can_check_in !== false
    });
  }

  candidates.sort((a, b) => {
    const tier = SORT_TIER[a.schedule_classification] - SORT_TIER[b.schedule_classification];
    if (tier !== 0) return tier;
    if (a.identity_mismatch !== b.identity_mismatch) return a.identity_mismatch ? -1 : 1;
    const distance =
      Math.abs(Date.parse(a.reservation.session_start) - now) - Math.abs(Date.parse(b.reservation.session_start) - now);
    if (distance !== 0) return distance;
    return a.reservation.id.localeCompare(b.reservation.id);
  });

  return {
    candidates,
    recommended_reservation_id: candidates.find((c) => c.can_check_in)?.reservation.id ?? null,
    identity_mismatch: candidates.some((c) => c.identity_mismatch)
  };
}

/** Offset of `timeZone` from UTC at `at`, in milliseconds (positive east of UTC). */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The `from`/`to` window for the PrairieTest lookup: the center's calendar day containing `now`
 * (local midnight to the next local midnight, in UTC). Lets the desk tell "later today" apart from
 * "no reservation". Falls back to `now ± 24h` for an unknown time zone.
 */
export function centerDayWindow(now: Date, timeZone: string): { from: string; to: string } {
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  try {
    const local = new Date(now.getTime() + zoneOffsetMs(now, timeZone));
    const localMidnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
    // Resolve each midnight with its own offset so a DST change inside the day is handled.
    const fromGuess = localMidnightAsUtc - zoneOffsetMs(new Date(localMidnightAsUtc), timeZone);
    const from = localMidnightAsUtc - zoneOffsetMs(new Date(fromGuess), timeZone);
    const nextMidnightAsUtc = localMidnightAsUtc + 24 * 3_600_000;
    const toGuess = nextMidnightAsUtc - zoneOffsetMs(new Date(nextMidnightAsUtc), timeZone);
    const to = nextMidnightAsUtc - zoneOffsetMs(new Date(toGuess), timeZone);
    return { from: iso(from), to: iso(to) };
  } catch {
    return { from: iso(now.getTime() - 24 * 3_600_000), to: iso(now.getTime() + 24 * 3_600_000) };
  }
}
