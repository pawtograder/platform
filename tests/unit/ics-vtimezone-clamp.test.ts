/**
 * @jest-environment node
 *
 * VTIMEZONE window clamping in generateICS (lib/ics-generator.ts).
 *
 * generateVTIMEZONE scans daily across each used zone's event span to emit exact DST observances.
 * Without a window clamp, one sentinel date such as 9999-12-31 forces millions of iterations on a
 * public endpoint. Instants outside ±VTIMEZONE_WINDOW_HALF_SPAN_MS around now serialize in UTC
 * (`Z`) instead of TZID, and all-day events never expand VTIMEZONE spans.
 */
import { generateICS, ICSEvent, VTIMEZONE_WINDOW_HALF_SPAN_MS } from "@/lib/ics-generator";

const NOW = Date.parse("2026-10-15T12:00:00Z");

const lines = (ics: string) => ics.split("\r\n");
const eventLines = (ics: string, uid: string) => {
  const all = lines(ics);
  const from = all.indexOf(`UID:${uid}`);
  return all.slice(from, all.indexOf("END:VEVENT", from));
};
const vtimezoneLines = (ics: string, zone: string) => {
  const all = lines(ics);
  const start = all.findIndex((l, i) => l === "BEGIN:VTIMEZONE" && all[i + 1] === `TZID:${zone}`);
  return start < 0 ? [] : all.slice(start, all.indexOf("END:VTIMEZONE", start) + 1);
};

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => jest.restoreAllMocks());

describe("VTIMEZONE window clamp", () => {
  const NORMAL_EVENT: ICSEvent = {
    uid: "normal-1",
    title: "Normal Assignment",
    startTime: "2026-10-20T16:00:00Z",
    endTime: "2026-10-20T17:00:00Z",
    timezone: "America/New_York"
  };

  test("a far-future timed event finishes fast, serializes in UTC, and does not expand VTIMEZONE", () => {
    const farFuture: ICSEvent = {
      uid: "sentinel-9999",
      title: "Far Future Sentinel",
      startTime: "9999-12-31T23:59:59Z",
      endTime: "9999-12-31T23:59:59Z",
      timezone: "America/New_York"
    };

    const started = performance.now();
    const ics = generateICS([NORMAL_EVENT, farFuture], "CS2000", "America/New_York");
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(500);
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.endsWith("\r\nEND:VCALENDAR")).toBe(true);

    // Far-future event is written in UTC with Z.
    expect(eventLines(ics, "sentinel-9999")).toContain("DTSTART:99991231T235959Z");
    expect(eventLines(ics, "sentinel-9999").some((l) => l.includes("TZID="))).toBe(false);

    // Normal event still uses TZID and gets a compact VTIMEZONE covering only its span.
    expect(eventLines(ics, "normal-1")).toContain("DTSTART;TZID=America/New_York:20261020T120000");
    expect(eventLines(ics, "normal-1")).toContain("DTEND;TZID=America/New_York:20261020T130000");
    const vtz = vtimezoneLines(ics, "America/New_York");
    expect(vtz.length).toBeGreaterThan(0);
    // Only the initial observance for the 3-day window around 2026-10-20 (no DST transition).
    expect(vtz.filter((l) => l.startsWith("BEGIN:STANDARD") || l.startsWith("BEGIN:DAYLIGHT"))).toHaveLength(1);
  });

  test("a far-future timed event alone writes UTC and emits no VTIMEZONE", () => {
    const farFuture: ICSEvent = {
      uid: "only-9999",
      title: "Far Future Window",
      startTime: "9999-12-31T20:00:00Z",
      endTime: "9999-12-31T21:00:00Z",
      timezone: "America/Los_Angeles"
    };

    const started = performance.now();
    const ics = generateICS([farFuture], "CS2000", "America/New_York");
    expect(performance.now() - started).toBeLessThan(500);

    expect(eventLines(ics, "only-9999")).toContain("DTSTART:99991231T200000Z");
    expect(eventLines(ics, "only-9999")).toContain("DTEND:99991231T210000Z");
    expect(ics).not.toContain("BEGIN:VTIMEZONE");
  });

  test("a far-past timed event finishes fast and serializes in UTC", () => {
    const farPast: ICSEvent = {
      uid: "past-1900",
      title: "Ancient Event",
      startTime: "1900-01-01T12:00:00Z",
      endTime: "1900-01-01T13:00:00Z",
      timezone: "America/New_York"
    };

    const started = performance.now();
    const ics = generateICS([farPast, NORMAL_EVENT], "CS2000", "America/New_York");
    expect(performance.now() - started).toBeLessThan(500);

    expect(eventLines(ics, "past-1900")).toContain("DTSTART:19000101T120000Z");
    expect(eventLines(ics, "past-1900")).toContain("DTEND:19000101T130000Z");
    const vtz = vtimezoneLines(ics, "America/New_York");
    expect(vtz.filter((l) => l.startsWith("BEGIN:STANDARD") || l.startsWith("BEGIN:DAYLIGHT"))).toHaveLength(1);
  });

  test("a far-future all-day event does not expand VTIMEZONE", () => {
    const farFutureAllDay: ICSEvent = {
      uid: "allday-9999",
      title: "Released: Far Future",
      startTime: "9999-12-30T00:00:00Z",
      endTime: "9999-12-30T00:00:00Z",
      allDay: true,
      timezone: "America/New_York"
    };

    const started = performance.now();
    const ics = generateICS([NORMAL_EVENT, farFutureAllDay], "CS2000", "America/New_York");
    expect(performance.now() - started).toBeLessThan(500);

    expect(eventLines(ics, "allday-9999")).toContain("DTSTART;VALUE=DATE:99991230");
    expect(eventLines(ics, "allday-9999")).toContain("DTEND;VALUE=DATE:99991231");
    const vtz = vtimezoneLines(ics, "America/New_York");
    expect(vtz.filter((l) => l.startsWith("BEGIN:STANDARD") || l.startsWith("BEGIN:DAYLIGHT"))).toHaveLength(1);
  });

  test("an event spanning from in-window to far-future keeps TZID on start, writes end in UTC, and stays fast", () => {
    const spanning: ICSEvent = {
      uid: "span-9999",
      title: "Spanning Event",
      startTime: "2026-10-20T16:00:00Z",
      endTime: "9999-12-31T23:59:59Z",
      timezone: "America/New_York"
    };

    const started = performance.now();
    const ics = generateICS([spanning], "CS2000", "America/New_York");
    expect(performance.now() - started).toBeLessThan(500);

    expect(eventLines(ics, "span-9999")).toContain("DTSTART;TZID=America/New_York:20261020T120000");
    expect(eventLines(ics, "span-9999")).toContain("DTEND:99991231T235959Z");
    const vtz = vtimezoneLines(ics, "America/New_York");
    expect(vtz.filter((l) => l.startsWith("BEGIN:STANDARD") || l.startsWith("BEGIN:DAYLIGHT"))).toHaveLength(1);
  });

  test("events at both edges of the clamped window still complete fast with a valid VTIMEZONE", () => {
    const earliestInWindow: ICSEvent = {
      uid: "edge-start",
      title: "Window Start",
      startTime: new Date(NOW - VTIMEZONE_WINDOW_HALF_SPAN_MS).toISOString(),
      endTime: new Date(NOW - VTIMEZONE_WINDOW_HALF_SPAN_MS + 3600_000).toISOString(),
      timezone: "America/New_York"
    };
    const latestInWindow: ICSEvent = {
      uid: "edge-end",
      title: "Window End",
      startTime: new Date(NOW + VTIMEZONE_WINDOW_HALF_SPAN_MS - 3600_000).toISOString(),
      endTime: new Date(NOW + VTIMEZONE_WINDOW_HALF_SPAN_MS).toISOString(),
      timezone: "America/New_York"
    };

    const started = performance.now();
    const ics = generateICS([earliestInWindow, latestInWindow], "CS2000", "America/New_York");
    expect(performance.now() - started).toBeLessThan(1000);

    expect(eventLines(ics, "edge-start").some((l) => l.startsWith("DTSTART;TZID=America/New_York:"))).toBe(true);
    expect(eventLines(ics, "edge-end").some((l) => l.startsWith("DTEND;TZID=America/New_York:"))).toBe(true);
    expect(vtimezoneLines(ics, "America/New_York").length).toBeGreaterThan(0);
  });
});
