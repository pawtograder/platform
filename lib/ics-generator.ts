import { TZDate } from "@date-fns/tz";
import { firstWallClockOccurrence, zoneOffsetMs } from "@/lib/labDueDate";

/**
 * ICS Calendar Event Input
 */
export interface ICSEvent {
  uid: string;
  title: string;
  description?: string | null;
  startTime: Date | string; // ISO string or Date object
  endTime: Date | string; // ISO string or Date object
  location?: string | null;
  allDay?: boolean; // If true, event is all-day
  timezone: string; // IANA timezone identifier (e.g., "America/New_York")
}

/**
 * Escape special characters in ICS text according to RFC 5545
 * Special characters: comma, semicolon, backslash, newline
 */
function escapeICSValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\") // Escape backslashes first
    .replace(/;/g, "\\;") // Escape semicolons
    .replace(/,/g, "\\,") // Escape commas
    .replace(/\n/g, "\\n") // Escape newlines
    .replace(/\r/g, ""); // Remove carriage returns
}

/**
 * Format a date/time for ICS DTSTART/DTEND
 * Returns format: YYYYMMDDTHHMMSS (with timezone if not all-day)
 */
function formatICSDateTime(date: Date | string, timezone: string, allDay: boolean = false): string {
  const dateObj = typeof date === "string" ? new Date(date) : date;

  if (allDay) {
    // All-day events use date-only format: YYYYMMDD
    const year = String(dateObj.getUTCFullYear()).padStart(4, "0");
    const month = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
    const day = String(dateObj.getUTCDate()).padStart(2, "0");
    return `${year}${month}${day}`;
  }

  // Timed events: convert to the specified timezone and format
  const tzDate = new TZDate(dateObj, timezone);

  const year = String(tzDate.getFullYear()).padStart(4, "0");
  const month = String(tzDate.getMonth() + 1).padStart(2, "0");
  const day = String(tzDate.getDate()).padStart(2, "0");
  const hour = String(tzDate.getHours()).padStart(2, "0");
  const minute = String(tzDate.getMinutes()).padStart(2, "0");
  const second = String(tzDate.getSeconds()).padStart(2, "0");

  return `${year}${month}${day}T${hour}${minute}${second}`;
}

type TimeZoneSpan = { earliest: number; latest: number };

/**
 * A timed DTSTART or DTEND line. Normally the local time with a TZID, so clients show it in the
 * event's own zone. Instants outside [windowStart, windowEnd] are written in UTC instead so an
 * extreme date (e.g. 9999-12-31) cannot force generateVTIMEZONE into a multi-millennium daily
 * scan. RFC 5545 also reads a local time that occurs twice (the hour repeated when DST ends) as
 * its first occurrence, so when a client would read the local time back as a different instant,
 * the line is written in UTC instead. A lab ending at 01:30 Pacific on the night DST ends ends at
 * 09:30Z (as the database computes the deadline), not 08:30Z; one ending at 01:30 in London ends
 * at 01:30Z, not 00:30Z.
 */
function timedICSProperty(
  name: "DTSTART" | "DTEND",
  instant: Date | string,
  timezone: string,
  zoneSpans: Map<string, TimeZoneSpan>,
  windowStart: number,
  windowEnd: number
): string {
  const date = typeof instant === "string" ? new Date(instant) : instant;
  const time = date.getTime();
  if (time < windowStart || time > windowEnd) {
    return `${name}:${formatICSDateTime(date, "UTC", false)}Z`;
  }
  // NaN for a zone TZDate does not know, which also differs from the instant: written in UTC.
  const readBack = firstWallClockOccurrence(date, timezone);
  if (readBack.getTime() !== Math.floor(time / 1000) * 1000) {
    return `${name}:${formatICSDateTime(date, "UTC", false)}Z`;
  }
  const existing = zoneSpans.get(timezone);
  if (existing) {
    existing.earliest = Math.min(existing.earliest, time);
    existing.latest = Math.max(existing.latest, time);
  } else {
    zoneSpans.set(timezone, { earliest: time, latest: time });
  }
  return `${name};TZID=${timezone}:${formatICSDateTime(date, timezone, false)}`;
}

/**
 * Generate a VEVENT entry for ICS format
 */
function generateVEVENT(
  event: ICSEvent,
  zoneSpans: Map<string, TimeZoneSpan>,
  windowStart: number,
  windowEnd: number
): string {
  const lines: string[] = [];

  lines.push("BEGIN:VEVENT");

  // UID (required)
  lines.push(`UID:${event.uid}`);

  // DTSTAMP (required) - current time in UTC
  const now = new Date();
  const dtstamp = formatICSDateTime(now, "UTC", false);
  lines.push(`DTSTAMP:${dtstamp}Z`);

  // DTSTART
  if (event.allDay) {
    const dtstart = formatICSDateTime(event.startTime, event.timezone, true);
    lines.push(`DTSTART;VALUE=DATE:${dtstart}`);
  } else {
    lines.push(timedICSProperty("DTSTART", event.startTime, event.timezone, zoneSpans, windowStart, windowEnd));
  }

  // DTEND. A timed event with no length is written without one: RFC 5545 3.8.2.2 requires DTEND
  // to be later than DTSTART, and a DTSTART alone is an event that takes no time.
  const hasLength = new Date(event.endTime).getTime() > new Date(event.startTime).getTime();
  if (event.allDay) {
    // For all-day events, DTEND is exclusive (day after)
    const endDate = typeof event.endTime === "string" ? new Date(event.endTime) : event.endTime;
    const nextDay = new Date(endDate);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const dtend = formatICSDateTime(nextDay, event.timezone, true);
    lines.push(`DTEND;VALUE=DATE:${dtend}`);
  } else if (hasLength) {
    lines.push(timedICSProperty("DTEND", event.endTime, event.timezone, zoneSpans, windowStart, windowEnd));
  }

  // SUMMARY (title)
  lines.push(`SUMMARY:${escapeICSValue(event.title)}`);

  // DESCRIPTION (optional)
  if (event.description) {
    // ICS lines should be max 75 chars, but we'll let clients handle wrapping
    const escapedDesc = escapeICSValue(event.description);
    lines.push(`DESCRIPTION:${escapedDesc}`);
  }

  // LOCATION (optional)
  if (event.location) {
    lines.push(`LOCATION:${escapeICSValue(event.location)}`);
  }

  lines.push("END:VEVENT");

  return lines.join("\r\n");
}

/** An offset in ms as an ICS UTC offset, "-0700". */
function formatICSOffset(offsetMs: number): string {
  const minutes = Math.round(offsetMs / 60_000);
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(abs % 60).padStart(2, "0")}`;
}

/** `instant` shifted by `offsetMs`, as an ICS local date-time. */
function formatICSLocal(instant: number, offsetMs: number): string {
  return formatICSDateTime(new Date(instant + offsetMs), "UTC", false);
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const YEAR_MS = 365 * DAY_MS;

/**
 * Half-span around `now` for which events receive a TZID and a VTIMEZONE block (±5 years).
 * Timed instants outside this window serialize in UTC (`Z`), keeping `generateVTIMEZONE` bounded.
 */
export const VTIMEZONE_WINDOW_HALF_SPAN_MS = 5 * YEAR_MS;

/**
 * A VTIMEZONE for `timezone` covering [from, to]: the observance in force at `from`, then one
 * observance per offset change up to `to`, each with its exact onset, found by scanning daily and
 * bisecting to the millisecond. Built from the same zone data the events were converted with, so a
 * client that honours the block reads each TZID time as the feed meant it. An observance is
 * DAYLIGHT when its offset is ahead of the year's lower offset (the January and July offsets).
 */
function generateVTIMEZONE(timezone: string, from: number, to: number): string {
  const kind = (instant: number, offset: number) => {
    const year = new Date(instant).getUTCFullYear();
    const standard = Math.min(
      zoneOffsetMs(Date.UTC(year, 0, 1), timezone),
      zoneOffsetMs(Date.UTC(year, 6, 1), timezone)
    );
    return offset > standard ? "DAYLIGHT" : "STANDARD";
  };
  const observance = (onset: number, offsetFrom: number, offsetTo: number) => [
    `BEGIN:${kind(onset, offsetTo)}`,
    // The onset as a local time in the offset that was in force until then (RFC 5545 3.6.5).
    `DTSTART:${formatICSLocal(onset, offsetFrom)}`,
    `TZOFFSETFROM:${formatICSOffset(offsetFrom)}`,
    `TZOFFSETTO:${formatICSOffset(offsetTo)}`,
    `END:${kind(onset, offsetTo)}`
  ];

  const lines = ["BEGIN:VTIMEZONE", `TZID:${timezone}`];
  let offset = zoneOffsetMs(from, timezone);
  lines.push(...observance(from, offset, offset));
  for (let day = from; day < to; day += DAY_MS) {
    const next = Math.min(day + DAY_MS, to);
    const nextOffset = zoneOffsetMs(next, timezone);
    if (nextOffset === offset) {
      continue;
    }
    let before = day;
    let after = next;
    while (after - before > 1) {
      const mid = Math.floor((before + after) / 2);
      if (zoneOffsetMs(mid, timezone) === offset) {
        before = mid;
      } else {
        after = mid;
      }
    }
    lines.push(...observance(after, offset, nextOffset));
    offset = nextOffset;
  }
  lines.push("END:VTIMEZONE");
  return lines.join("\r\n");
}

/**
 * Generate a complete ICS calendar file
 * @param events Array of calendar events
 * @param calendarName Name of the calendar (X-WR-CALNAME)
 * @param calendarTimeZone The course's time zone, written once as X-WR-TIMEZONE. It is a single,
 *   calendar-level property; sections that meet elsewhere carry their own zone in each event's
 *   TZID, defined by a VTIMEZONE block.
 * @returns ICS formatted string
 */
export function generateICS(
  events: ICSEvent[],
  calendarName: string = "Pawtograder Calendar",
  calendarTimeZone?: string
): string {
  // Events first, so the header knows which zones their TZIDs name and what span to cover.
  const now = Date.now();
  const windowStart = now - VTIMEZONE_WINDOW_HALF_SPAN_MS;
  const windowEnd = now + VTIMEZONE_WINDOW_HALF_SPAN_MS;
  const zoneSpans = new Map<string, TimeZoneSpan>();
  const vevents: string[] = [];
  for (const event of events) {
    const start = new Date(event.startTime).getTime();
    const end = new Date(event.endTime).getTime();
    // One event that cannot be written is left out; it must not take the whole feed down with it.
    if (Number.isNaN(start) || Number.isNaN(end)) {
      continue;
    }
    const eventZoneSpans = new Map<string, TimeZoneSpan>();
    try {
      vevents.push(generateVEVENT(event, eventZoneSpans, windowStart, windowEnd));
    } catch {
      continue;
    }
    for (const [zone, span] of eventZoneSpans) {
      const existing = zoneSpans.get(zone);
      if (existing) {
        existing.earliest = Math.min(existing.earliest, span.earliest);
        existing.latest = Math.max(existing.latest, span.latest);
      } else {
        zoneSpans.set(zone, { ...span });
      }
    }
  }

  const lines: string[] = [];

  // ICS Header
  lines.push("BEGIN:VCALENDAR");
  lines.push("VERSION:2.0");
  lines.push("PRODID:-//Pawtograder//Course Calendar//EN");
  lines.push("CALSCALE:GREGORIAN");
  lines.push(`X-WR-CALNAME:${escapeICSValue(calendarName)}`);
  if (calendarTimeZone) {
    lines.push(`X-WR-TIMEZONE:${calendarTimeZone}`);
  }

  // One VTIMEZONE per zone a TZID names, covering a day either side of that zone's events.
  for (const [zone, span] of zoneSpans) {
    lines.push(generateVTIMEZONE(zone, span.earliest - DAY_MS, span.latest + DAY_MS));
  }

  lines.push(...vevents);

  // ICS Footer
  lines.push("END:VCALENDAR");

  return lines.join("\r\n");
}
