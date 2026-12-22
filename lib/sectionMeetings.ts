import { TZDate } from "@date-fns/tz";

/** The calendar date ("YYYY-MM-DD") at `instant` in `timeZone`. */
export function localDateInZone(instant: Date, timeZone: string): string {
  const local = new TZDate(instant.getTime(), timeZone);
  return [
    local.getFullYear(),
    String(local.getMonth() + 1).padStart(2, "0"),
    String(local.getDate()).padStart(2, "0")
  ].join("-");
}

/**
 * A lab section's meetings from today on, soonest first, skipping cancelled ones. "Today" is the
 * date where the section meets (`timeZone`, from `sectionTimeZone`), not in the browser's zone: at
 * 20:00 in Oakland it is already tomorrow in London and in UTC, and that evening's Oakland lab is
 * still today's.
 */
export function upcomingLabMeetings<T extends { meeting_date: string; cancelled?: boolean | null }>(
  meetings: T[],
  timeZone: string,
  now: Date = new Date()
): T[] {
  const today = localDateInZone(now, timeZone);
  return meetings
    .filter((meeting) => meeting.meeting_date >= today && !meeting.cancelled)
    .sort((a, b) => a.meeting_date.localeCompare(b.meeting_date));
}

const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/**
 * The dates ("YYYY-MM-DD") from `startDate` to `endDate` inclusive that fall on one of `days`
 * ("monday", ...), at most `limit` of them. Pure calendar arithmetic in UTC, so the result does not
 * depend on the server's time zone: `new Date("2026-09-01")` is UTC midnight, and reading it with
 * local getters on a server west of UTC gave Monday, August 31.
 */
export function meetingDatesInTerm(startDate: string, endDate: string, days: string[], limit: number): string[] {
  const dates: string[] = [];
  const end = Date.parse(`${endDate.slice(0, 10)}T00:00:00Z`);
  const current = new Date(`${startDate.slice(0, 10)}T00:00:00Z`);
  while (current.getTime() <= end && dates.length < limit) {
    if (days.includes(DAY_NAMES[current.getUTCDay()])) {
      dates.push(current.toISOString().slice(0, 10));
    }
    current.setUTCDate(current.getUTCDate() + 1);
  }
  return dates;
}
