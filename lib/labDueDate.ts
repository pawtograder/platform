import { TZDate } from "@date-fns/tz";
import { addMinutes } from "date-fns";

/**
 * The single client-side implementation of the lab-based due date rule.
 *
 * This mirrors `public._calculate_effective_due_date` (latest definition in
 * `supabase/migrations/20261223132000_section_time_zones.sql`):
 * take the most recent non-cancelled meeting of the student's lab section whose END has already
 * passed by the assignment's original deadline, and add `minutes_due_after_lab` to that end.
 * The lab's times are wall-clock times in the lab's own time zone, or the course's when the lab
 * has none; callers get that zone from `sectionTimeZone`.
 *
 * There used to be three hand-rolled copies of this rule -- `useAssignmentDueDate`,
 * `CourseController.calculateEffectiveDueDate`, and the assignment form's Lab Section Due Date
 * Preview -- and all three disagreed with the database and with each other. Two separate defects
 * came out of that, so the rule lives here now and the call sites delegate.
 *
 * Two traps this module exists to contain:
 *
 *  1. The meeting filter has to compare the meeting's *end timestamp in the lab's time zone* to
 *     the deadline. Comparing the meeting's calendar date instead (either as a date-only
 *     `new Date("2026-10-19")`, which is midnight UTC, or as a `YYYY-MM-DD` string) picks a
 *     different meeting whenever the deadline falls on a meeting day: the date-only forms cannot
 *     see whether the lab ends before or after the deadline that day.
 *
 *  2. `new TZDate("2026-10-12T23:59:59", "America/New_York")` does NOT mean "23:59:59 in New
 *     York" -- a timezone-less ISO string is parsed as UTC and then *rendered* in the target
 *     zone, landing on 19:59:59 EDT. Only the numeric-component form,
 *     `new TZDate(year, monthIndex, day, hours, minutes, seconds, timeZone)`, means what it
 *     looks like. Do not "simplify" this back to the string form.
 *
 *  3. A wall clock inside a DST fall-back is ambiguous, and TZDate does not reliably pick the
 *     instant Postgres picks: measured for `2026-11-01 01:30` in America/New_York, TZDate returns
 *     05:30Z (the first, daylight occurrence) and `timestamp AT TIME ZONE` returns 06:30Z (the
 *     second, standard one); east of UTC, TZDate happens to return the second. `wallClockInstant`
 *     resolves it without TZDate's choice; see the note on `labMeetingEndTimestamp`.
 */

/**
 * A lab section with no recorded end time is treated as ending at the end of its meeting day.
 * `lab_sections.end_time` is nullable: the lab-section form used to leave it optional, and SIS
 * import still writes NULL whenever a section's `meeting_times` does not parse. The same default
 * is applied by `calculate_effective_due_date`, so all surfaces agree.
 */
export const DEFAULT_LAB_END_TIME = "23:59:59";

/**
 * The time zone a section's wall-clock times are in: the section's own `time_zone`, or the
 * course's when the section has none. This is `COALESCE(lab_sections.time_zone, classes.time_zone)`
 * in `_calculate_effective_due_date`, and it applies to class sections' `meeting_times` too (#986).
 * Pass the result as `timeZone` below; passing the course zone directly reads an Oakland lab in
 * Boston time.
 */
export function sectionTimeZone(
  section: { time_zone?: string | null } | null | undefined,
  courseTimeZone: string
): string {
  return section?.time_zone || courseTimeZone;
}

export type LabMeetingLike = {
  meeting_date: string;
  cancelled?: boolean | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Milliseconds east of UTC in `timeZone` at `instant`. NaN for a zone TZDate does not know. */
export function zoneOffsetMs(instant: number, timeZone: string): number {
  // getTimezoneOffset() follows the JS convention (minutes WEST of UTC), so negate it.
  return -new TZDate(instant, timeZone).getTimezoneOffset() * 60_000;
}

/** The local wall clock at `instant`, as a comparable key. */
function wallClockKey(instant: number, timeZone: string): string {
  const d = new TZDate(instant, timeZone);
  return [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()].join(":");
}

/**
 * The instant a lab meeting ends, as a wall-clock time in the lab's time zone (see `sectionTimeZone`).
 * `endTime` is a Postgres `time` ("HH:MM:SS") or an `<input type="time">` value ("HH:MM").
 *
 * Resolves DST edges the way `timestamp AT TIME ZONE` does, which is not the way TZDate does:
 *
 *   - Ambiguous wall clock (fall-back, the hour that repeats): Postgres takes the LATER,
 *     standard-time instant. Measured: `2026-11-01 01:30` in America/New_York is 06:30Z in
 *     Postgres but 05:30Z from TZDate; `2026-04-04 23:59:59` in America/Santiago is 03:59:59Z in
 *     Postgres but 02:59:59Z from TZDate. (East of UTC, TZDate happens to take the later instant,
 *     so it cannot be relied on either way.)
 *   - Nonexistent wall clock (spring-forward, the hour that is skipped): Postgres uses the
 *     pre-transition offset, which shifts the result forward past the gap. TZDate already agrees
 *     here -- `2026-03-08 02:30` in America/New_York is 07:30Z on both sides -- so this branch
 *     changes nothing, but it is derived rather than assumed.
 *
 * How reachable is the ambiguous case? For America/New_York -- the only time zone in the database
 * and the app's hardcoded fallback -- the repeated hour is 01:00-01:59:59, so the 23:59:59 default
 * never lands in it and you would need a lab whose explicit `end_time` falls between 01:00 and
 * 02:00 on the one fall-back Sunday a year. That is effectively unreachable. It is a real case for
 * zones that fall back at midnight, though: `classes.time_zone` is free text, and in
 * America/Santiago local 23:00-23:59:59 repeats, which is exactly where the 23:59:59 default sits.
 * The fix is here because this module's whole contract is parity with the database -- a silent
 * one-hour disagreement between the deadline a student is shown and the one enforcement applies is
 * the class of bug this file exists to prevent -- not because the scenario is common.
 */
export function labMeetingEndTimestamp(
  meetingDate: string,
  endTime: string | null | undefined,
  timeZone: string
): Date {
  return wallClockInstant(meetingDate, endTime || DEFAULT_LAB_END_TIME, timeZone);
}

/**
 * The instant of a wall clock (`date` "YYYY-MM-DD", `time` "HH:MM" or "HH:MM:SS") in `timeZone`,
 * resolved at DST edges the way `timestamp AT TIME ZONE` resolves it; see `labMeetingEndTimestamp`.
 * Use this, not `new TZDate(y, m, d, h, mi, tz)`, for any section time that has to agree with a
 * deadline the database computes, such as a calendar event's end.
 */
export function wallClockInstant(date: string, time: string, timeZone: string): Date {
  return new TZDate(resolveWallClock(date, time, timeZone).instant, timeZone);
}

/**
 * `wallClockInstant`, plus, for a wall clock inside a spring-forward gap, the instant the gap ends
 * (the transition itself, 03:00 PDT for a 02:00-03:00 gap in Los Angeles). `instant` is NaN for a
 * zone TZDate does not know.
 */
function resolveWallClock(date: string, time: string, timeZone: string): { instant: number; gapEnd: number | null } {
  const [year, month, day] = date.split("-").map(Number);
  const [hours = 0, minutes = 0, seconds = 0] = time.split(":").map(Number);
  const { exact, candidates } = wallClockCandidates(
    [year, month - 1, day, hours, minutes, Math.trunc(seconds)],
    timeZone
  );
  // Two exact candidates during a fall-back (take the later, as Postgres does), one normally, and
  // none inside a spring-forward gap -- where the later candidate is the pre-transition reading,
  // again matching Postgres.
  const instant = Math.max(...(exact.length > 0 ? exact : candidates));
  if (exact.length > 0 || candidates.length < 2 || Number.isNaN(instant)) {
    return { instant, gapEnd: null };
  }
  // In a gap the two candidates straddle the transition: the earlier one still has the old
  // offset. Bisect to the first millisecond with the new one.
  let before = Math.min(...candidates);
  let after = instant;
  const oldOffset = zoneOffsetMs(before, timeZone);
  while (after - before > 1) {
    const mid = Math.floor((before + after) / 2);
    if (zoneOffsetMs(mid, timeZone) === oldOffset) {
      before = mid;
    } else {
      after = mid;
    }
  }
  return { instant, gapEnd: after };
}

/**
 * The instant a calendar client reads back from `instant`'s local time in `timeZone`. RFC 5545
 * reads a local time that occurs twice (the hour repeated when DST ends) as its first
 * occurrence, so this is earlier than `instant` exactly when `instant` falls in the second
 * occurrence. Used by the ICS feed to decide when a TZID form would misplace an event.
 */
export function firstWallClockOccurrence(instant: Date, timeZone: string): Date {
  const local = new TZDate(instant.getTime(), timeZone);
  if (Number.isNaN(local.getTime())) {
    return new Date(NaN); // a zone TZDate does not know
  }
  const { exact } = wallClockCandidates(
    [local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes(), local.getSeconds()],
    timeZone
  );
  // `instant` itself reads as this wall clock, so `exact` is never empty; the floor to whole
  // seconds is because a wall clock has no milliseconds.
  return new Date(Math.min(...exact, Math.floor(instant.getTime() / 1000) * 1000));
}

/**
 * The instants that could carry a wall clock ([year, month0, day, hours, minutes, seconds]) in
 * `timeZone`. Treat the wall clock as if it were UTC, then subtract each candidate offset: the
 * ones in force a day either side, which bracket any single transition without ever spanning
 * two. `exact` holds the candidates that round-trip to the requested wall clock: two in the
 * repeated fall-back hour, one normally, none in a spring-forward gap.
 *
 * Deliberately not `new TZDate(y, m, d, ...)`: which occurrence that constructor picks for a
 * repeated wall clock depends on the zone (the first in America/Los_Angeles, the second in
 * Europe/London and Europe/Berlin), and Postgres always takes the second. See
 * `labMeetingEndTimestamp`.
 */
function wallClockCandidates(
  wallClock: [number, number, number, number, number, number],
  timeZone: string
): { exact: number[]; candidates: number[] } {
  const naive = Date.UTC(...wallClock);
  const requested = wallClock.join(":");
  const candidates = Array.from(
    new Set([naive - zoneOffsetMs(naive - DAY_MS, timeZone), naive - zoneOffsetMs(naive + DAY_MS, timeZone)])
  );
  const exact = candidates.filter((instant) => wallClockKey(instant, timeZone) === requested);
  return { exact, candidates };
}

/**
 * The most recent non-cancelled meeting that has already ENDED by `assignmentDueDate`, or null.
 * Callers fall back to the assignment's plain due date when this returns null, matching the
 * `IF most_recent_lab_meeting_date IS NULL THEN RETURN assignment_record.due_date` branch in SQL.
 */
export function selectMostRecentLabMeeting<T extends LabMeetingLike>(
  meetings: T[],
  endTime: string | null | undefined,
  timeZone: string,
  assignmentDueDate: Date
): T | null {
  let best: T | null = null;
  for (const meeting of meetings) {
    if (meeting.cancelled) {
      continue;
    }
    // `<=`, not `<`: a lab that ends exactly at the deadline counts, as it does in SQL. A NaN end
    // (a zone TZDate does not know; the database no longer accepts one) never qualifies.
    const end = labMeetingEndTimestamp(meeting.meeting_date, endTime, timeZone).getTime();
    if (Number.isNaN(end) || end > assignmentDueDate.getTime()) {
      continue;
    }
    if (best === null || meeting.meeting_date > best.meeting_date) {
      best = meeting;
    }
  }
  return best;
}

/**
 * The lab-based effective due date, or null when no meeting qualifies.
 * Does NOT apply due-date exceptions -- that is `calculate_final_due_date`'s job server-side, and
 * `useAssignmentDueDate` adds them on top of this client-side.
 */
export function calculateLabBasedDueDate({
  meetings,
  endTime,
  timeZone,
  assignmentDueDate,
  minutesDueAfterLab
}: {
  meetings: LabMeetingLike[];
  endTime: string | null | undefined;
  timeZone: string;
  assignmentDueDate: Date;
  minutesDueAfterLab: number;
}): Date | null {
  const meeting = selectMostRecentLabMeeting(meetings, endTime, timeZone, assignmentDueDate);
  if (!meeting) {
    return null;
  }
  return addMinutes(labMeetingEndTimestamp(meeting.meeting_date, endTime, timeZone), minutesDueAfterLab);
}

export type LabSectionTimes = {
  start_time?: string | null;
  end_time: string | null;
  time_zone?: string | null;
};

/**
 * `calculateLabBasedDueDate` for a lab section row: resolves the section's time zone itself, so a
 * caller cannot read an Oakland lab in the course's zone by passing the wrong one. The assignment
 * form preview, `CourseController.calculateEffectiveDueDate` and `useAssignmentDueDate` all go
 * through this.
 */
export function calculateSectionLabDueDate({
  labSection,
  courseTimeZone,
  meetings,
  assignmentDueDate,
  minutesDueAfterLab
}: {
  labSection: LabSectionTimes;
  courseTimeZone: string;
  meetings: LabMeetingLike[];
  assignmentDueDate: Date;
  minutesDueAfterLab: number;
}): Date | null {
  return calculateLabBasedDueDate({
    meetings,
    endTime: labSection.end_time,
    timeZone: sectionTimeZone(labSection, courseTimeZone),
    assignmentDueDate,
    minutesDueAfterLab
  });
}

/**
 * When one lab meeting (or class-section meeting) starts and ends, for calendars and the ICS feed,
 * or null when it cannot be placed: the section has no start time, its zone is one TZDate does not
 * know (callers skip the meeting rather than fail the whole calendar), or it ends before it starts.
 *
 * The end goes through the same conversion as the deadline, so when the section has an end time,
 * a lab due 0 minutes after it ends is due exactly when its calendar event ends, DST edges
 * included. A section with no end time is shown as a zero-length event at its start, as the
 * calendars have always shown it, while its deadline is measured from 23:59:59
 * (`DEFAULT_LAB_END_TIME`); there the event's end and the deadline differ.
 *
 * Spring-forward gap (02:00-03:00 in Los Angeles on 2026-03-08):
 *   - The end is read as Postgres reads it, with the offset in force before the change (an end of
 *     02:30 is 03:30 PDT), so it stays exactly where the deadline is measured from.
 *   - A start in the gap is the end of the gap, 03:00 PDT, the first moment that exists. So
 *     02:45-03:15 and 02:15-03:15 are both 03:00-03:15, 02:15-03:45 is 03:00-03:45, and 02:00-02:30
 *     is 03:00-03:30.
 *   - When that leaves no length (02:15-03:00 is 03:00-03:00), start and end are the same instant;
 *     the ICS feed writes such an event without DTEND.
 */
export function labMeetingWindow(
  meetingDate: string,
  labSection: LabSectionTimes,
  courseTimeZone: string
): { start: Date; end: Date; timeZone: string } | null {
  if (!labSection.start_time) {
    return null;
  }
  const timeZone = sectionTimeZone(labSection, courseTimeZone);
  const start = resolveWallClock(meetingDate, labSection.start_time, timeZone);
  const end = resolveWallClock(meetingDate, labSection.end_time || labSection.start_time, timeZone);
  if (Number.isNaN(start.instant) || Number.isNaN(end.instant)) {
    return null;
  }
  const startInstant = start.gapEnd ?? start.instant;
  if (startInstant > end.instant) {
    return null; // ends before it starts (end_time before start_time)
  }
  return { start: new TZDate(startInstant, timeZone), end: new TZDate(end.instant, timeZone), timeZone };
}
