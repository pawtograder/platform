/**
 * @jest-environment node
 *
 * The ICS feed (GET /api/calendar/[course_id]) for a lab section in another time zone (#986): a
 * lab meeting must end where the lab-based deadline is computed, DST edges included. Node
 * environment because the route handler needs the Fetch API's Request, which jsdom lacks. The
 * in-app calendar has the same check in tests/unit/section-calendar-times.test.tsx.
 *
 * Cases: the "Fall-back night" fixtures in tests/sql/section-time-zones.cases.json, a lab ending
 * in the hour that repeats when DST ends, in Los Angeles (west of UTC), London (UTC+0) and Berlin
 * (east of UTC). Postgres, and so the deadline, takes the second occurrence. A calendar client
 * reads `TZID=...:<local time>` as the first (RFC 5545), so the feed must write such an end in
 * UTC. TZDate's own choice for a repeated wall clock varies by zone (the first in Los Angeles,
 * the second in London and Berlin), so a serializer that trusts it gets one side wrong.
 */
import { NextRequest } from "next/server";
import { calculateSectionLabDueDate, firstWallClockOccurrence, wallClockInstant } from "@/lib/labDueDate";
import fixture from "../sql/section-time-zones.cases.json";

const COURSE_TZ = "America/New_York";
const fallBackCases = fixture.cases.filter((c) => c.name.startsWith("Fall-back night"));

// Each lab starts an hour before it ends, outside the repeated hour, so its start is unambiguous.
const labSection = (c: (typeof fallBackCases)[number]) => {
  const endTime = c.endTime!; // every fall-back case sets an end time
  const [hours, rest] = [Number(endTime.slice(0, 2)), endTime.slice(2)];
  return {
    id: 7,
    class_id: 1,
    name: "Remote Lab",
    description: null,
    meeting_location: "Room 101",
    day_of_week: "sunday",
    start_time: `${String(hours - 1).padStart(2, "0")}${rest}`,
    end_time: endTime,
    time_zone: c.labTimeZone,
    campus: null,
    meeting_times: null,
    sis_crn: null,
    created_at: "2026-09-01T00:00:00Z",
    updated_at: "2026-09-01T00:00:00Z"
  };
};
// The fall-back meeting: the one the case's deadline is computed from.
const meetingFor = (c: (typeof fallBackCases)[number]) => ({
  id: 70,
  class_id: 1,
  lab_section_id: 7,
  meeting_date: c.expected!.slice(0, 10),
  cancelled: false,
  notes: null,
  created_at: "2026-09-01T00:00:00Z",
  updated_at: "2026-09-01T00:00:00Z"
});

/** "2026-11-01T09:30:00Z" as an ICS UTC date-time, "20261101T093000Z". */
const icsUtc = (iso: string) =>
  new Date(iso)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");

// --- ICS feed ----------------------------------------------------------------------------------
jest.mock("@/lib/routeMetrics", () => ({
  withRouteMetrics: (_route: string, handler: unknown) => handler
}));
const rows: Record<string, unknown> = {
  classes: {
    id: 1,
    name: "CS2000",
    time_zone: COURSE_TZ,
    start_date: "2026-09-01",
    end_date: "2026-12-15"
  },
  calendar_events: [],
  assignments: [],
  lab_sections: null,
  lab_section_meetings: [],
  class_sections: null
};
jest.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      const result = () => ({ data: rows[table], error: null });
      const builder: Record<string, unknown> = {};
      for (const method of ["select", "eq", "is", "or", "order"]) {
        builder[method] = () => builder;
      }
      builder.single = () => Promise.resolve(result());
      builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve);
      return builder;
    }
  })
}));

import { GET } from "@/app/api/calendar/[course_id]/route";

describe("the ICS feed on the fall-back night, in a lab section time zone", () => {
  test("the fixture covers zones west of, on, and east of UTC", () => {
    expect(fallBackCases.map((c) => c.labTimeZone)).toEqual(["America/Los_Angeles", "Europe/London", "Europe/Berlin"]);
  });

  test.each(fallBackCases.map((c) => [c.labTimeZone, c] as const))(
    "%s: the repeated-hour end is written in UTC, at the deadline",
    async (zone, c) => {
      const section = labSection(c);
      const meeting = meetingFor(c);
      rows.lab_sections = section;
      rows.lab_section_meetings = [meeting];

      // The deadline for a lab due 0 minutes after this meeting ends, as the database computes it.
      const deadline = calculateSectionLabDueDate({
        labSection: section,
        courseTimeZone: COURSE_TZ,
        meetings: [meeting],
        assignmentDueDate: new Date(c.dueDate),
        minutesDueAfterLab: 0
      })!;
      expect(deadline.getTime()).toBe(new Date(c.expected!).getTime());

      const request = new NextRequest("http://localhost/api/calendar/1?labSection=7");
      const response = await GET(request, { params: Promise.resolve({ course_id: "1" }) });
      expect(response.status).toBe(200);
      const ics = await response.text();

      expect(ics).toContain(`DTEND:${icsUtc(c.expected!)}`);
      expect(ics).not.toContain(`DTEND;TZID=${zone}:`);
      // The start is not ambiguous, so it keeps the lab's own zone.
      const localDate = meeting.meeting_date.replace(/-/g, "");
      expect(ics).toContain(`DTSTART;TZID=${zone}:${localDate}T${section.start_time.replace(/:/g, "")}`);
    }
  );
});

// --- #1529 review -------------------------------------------------------------------------------
const NORMAL_LAB = {
  ...labSection(fallBackCases[0]),
  start_time: "16:00:00",
  end_time: "17:00:00",
  time_zone: "America/Los_Angeles"
};
const NORMAL_MEETING = { ...meetingFor(fallBackCases[0]), meeting_date: "2026-10-19" };
const ASSIGNMENT = {
  id: 3,
  title: "Homework 3",
  description: null,
  release_date: null,
  due_date: "2026-10-20T03:59:00Z",
  minutes_due_after_lab: null,
  updated_at: "2026-09-01T00:00:00Z",
  created_at: "2026-09-01T00:00:00Z"
};
const CLASS_SECTION = {
  id: 5,
  class_id: 1,
  name: "Lecture (Oakland)",
  meeting_times: "MWF 10:00-11:00",
  meeting_location: "Oakland 201",
  time_zone: "America/Los_Angeles",
  created_at: "2026-08-01T00:00:00Z",
  updated_at: "2026-08-01T00:00:00Z"
};

async function feed(query: string): Promise<{ status: number; ics: string; lastModified: string | null }> {
  const response = await GET(new NextRequest(`http://localhost/api/calendar/1?${query}`), {
    params: Promise.resolve({ course_id: "1" })
  });
  return { status: response.status, ics: await response.text(), lastModified: response.headers.get("Last-Modified") };
}

const lines = (ics: string) => ics.split("\r\n");
const count = (ics: string, line: string) => lines(ics).filter((l) => l === line).length;
/** The zones the feed's DTSTART/DTEND lines name with TZID. */
const tzidsUsed = (ics: string) =>
  new Set(
    lines(ics)
      .map((l) => l.match(/^DT(?:START|END);TZID=([^:]+):/)?.[1])
      .filter((zone): zone is string => !!zone)
  );
/** The VTIMEZONE block for `zone`, as its lines. */
const vtimezone = (ics: string, zone: string) => {
  const all = lines(ics);
  const start = all.findIndex((l, i) => l === "BEGIN:VTIMEZONE" && all[i + 1] === `TZID:${zone}`);
  return start < 0 ? [] : all.slice(start, all.indexOf("END:VTIMEZONE", start) + 1);
};
/** The lines of the VEVENT with `uid`. */
const eventLines = (ics: string, uid: string) => {
  const all = lines(ics);
  const from = all.indexOf(`UID:${uid}`);
  return all.slice(from, all.indexOf("END:VEVENT", from));
};
/**
 * The instant of an event's DTSTART/DTEND line, or null when the event has none: UTC as written,
 * or TZID local time read as its first occurrence, as RFC 5545 reads it.
 */
const instantOf = (ics: string, name: "DTSTART" | "DTEND", uid: string) => {
  const line = eventLines(ics, uid).find((l) => l.startsWith(`${name}:`) || l.startsWith(`${name};`));
  if (!line) {
    return null;
  }
  const [, zone, y, mo, d, h, mi, s, z] = line.match(
    /^DT(?:START|END)(?:;TZID=([^:]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/
  )!;
  if (z) {
    return Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  }
  return firstWallClockOccurrence(wallClockInstant(`${y}-${mo}-${d}`, `${h}:${mi}:${s}`, zone), zone).getTime();
};

const FIXED_NOW_MS = new Date("2026-10-15T12:00:00Z").getTime();

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
  rows.calendar_events = [];
  rows.assignments = [];
  rows.lab_sections = null;
  rows.lab_section_meetings = [];
  rows.class_sections = null;
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("calendar-level time zone and VTIMEZONE blocks (review item 3)", () => {
  test("X-WR-TIMEZONE is written once, for the course zone", async () => {
    rows.assignments = [ASSIGNMENT];
    rows.lab_sections = NORMAL_LAB;
    rows.lab_section_meetings = [NORMAL_MEETING];
    rows.class_sections = CLASS_SECTION;
    const { ics } = await feed("labSection=7&classSection=5");
    const values = lines(ics).filter((l) => l.startsWith("X-WR-TIMEZONE"));
    expect(values).toEqual([`X-WR-TIMEZONE:${COURSE_TZ}`]);
  });

  test("each zone a TZID names has exactly one VTIMEZONE, and no other zone has one", async () => {
    rows.assignments = [ASSIGNMENT];
    rows.lab_sections = NORMAL_LAB;
    rows.lab_section_meetings = [NORMAL_MEETING];
    rows.class_sections = CLASS_SECTION;
    const { ics } = await feed("labSection=7&classSection=5");
    const used = tzidsUsed(ics);
    expect([...used].sort()).toEqual(["America/Los_Angeles", "America/New_York"]);
    expect(count(ics, "BEGIN:VTIMEZONE")).toBe(used.size);
    for (const zone of used) {
      expect(count(ics, `TZID:${zone}`)).toBe(1);
    }
    // Every VTIMEZONE comes before the first event.
    const all = lines(ics);
    expect(all.lastIndexOf("END:VTIMEZONE")).toBeLessThan(all.indexOf("BEGIN:VEVENT"));
  });

  test("the VTIMEZONE carries the zone's real transitions", async () => {
    rows.lab_sections = NORMAL_LAB;
    rows.lab_section_meetings = [NORMAL_MEETING, { ...NORMAL_MEETING, id: 71, meeting_date: "2026-11-09" }];
    const { ics } = await feed("labSection=7");
    const block = vtimezone(ics, "America/Los_Angeles");
    // 2026-11-01 02:00 PDT, clocks go back to 01:00 PST.
    const onset = block.indexOf("DTSTART:20261101T020000");
    expect(block[onset - 1]).toBe("BEGIN:STANDARD");
    expect(block.slice(onset, onset + 3)).toEqual([
      "DTSTART:20261101T020000",
      "TZOFFSETFROM:-0700",
      "TZOFFSETTO:-0800"
    ]);
    // The observance in force at the first event: daylight time, -0700.
    expect(block.slice(2, 6)).toEqual([
      "BEGIN:DAYLIGHT",
      expect.stringMatching(/^DTSTART:/),
      "TZOFFSETFROM:-0700",
      "TZOFFSETTO:-0700"
    ]);
  });
});

describe("a stored zone the client cannot use (review item 2)", () => {
  test.each(fixture.unusableTimeZones)(
    "a lab section in %s is skipped, and the rest of the feed is served",
    async (zone) => {
      rows.assignments = [ASSIGNMENT];
      rows.lab_sections = { ...NORMAL_LAB, time_zone: zone };
      rows.lab_section_meetings = [NORMAL_MEETING];
      const { status, ics } = await feed("labSection=7");
      expect(status).toBe(200);
      expect(ics).not.toContain("UID:lab-meeting-");
      expect(ics).toContain("UID:assignment-due-3");
      expect(ics).not.toContain(`TZID:${zone}`);
    }
  );

  test("a class section in an unusable zone is skipped, and the rest of the feed is served", async () => {
    rows.assignments = [ASSIGNMENT];
    rows.class_sections = { ...CLASS_SECTION, time_zone: "Factory" };
    const { status, ics } = await feed("classSection=5");
    expect(status).toBe(200);
    expect(ics).not.toContain("UID:class-meeting-");
    expect(ics).toContain("UID:assignment-due-3");
  });
});

const springGapCases = fixture.cases.filter((c) => c.name.startsWith("Spring gap"));

describe("lab meetings in the spring-forward gap (review item 4)", () => {
  test("the fixture covers zones west and east of UTC, and starts that land on, before and after the end", () => {
    expect(new Set(springGapCases.map((c) => c.labTimeZone))).toEqual(
      new Set(["America/Los_Angeles", "Europe/Berlin"])
    );
    expect(springGapCases.some((c) => c.expectedStart === c.expected)).toBe(true);
    expect(springGapCases.filter((c) => c.startTime === "02:15:00").map((c) => c.endTime)).toEqual([
      "03:15:00",
      "03:45:00",
      "03:00:00"
    ]);
  });

  test.each(springGapCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const section = { ...labSection(c), start_time: c.startTime!, end_time: c.endTime! };
    const meeting = { ...meetingFor(c), meeting_date: c.expected!.slice(0, 10) };
    rows.lab_sections = section;
    rows.lab_section_meetings = [meeting];
    const deadline = calculateSectionLabDueDate({
      labSection: section,
      courseTimeZone: COURSE_TZ,
      meetings: [meeting],
      assignmentDueDate: new Date(c.dueDate),
      minutesDueAfterLab: 0
    })!;
    // The deadline never moves: it is where Postgres puts the end.
    expect(deadline.getTime()).toBe(new Date(c.expected!).getTime());

    const { ics } = await feed("labSection=7");
    const start = instantOf(ics, "DTSTART", "lab-meeting-70");
    const end = instantOf(ics, "DTEND", "lab-meeting-70");
    // A start in the gap is the end of the gap.
    expect(start).toBe(new Date(c.expectedStart!).getTime());
    if (c.expectedStart === c.expected) {
      // No positive length is possible: an instant, written without DTEND (RFC 5545 3.8.2.2
      // requires DTEND to be later than DTSTART).
      expect(end).toBeNull();
    } else {
      // The end is where the deadline is measured from, and it is after the start.
      expect(end).toBe(deadline.getTime());
      expect(start!).toBeLessThan(end!);
    }
  });

  test("02:15-03:15 starts at 03:00 PDT, not at its own end", async () => {
    const c = springGapCases.find((sc) => sc.startTime === "02:15:00" && sc.endTime === "03:15:00")!;
    rows.lab_sections = { ...labSection(c), start_time: c.startTime!, end_time: c.endTime! };
    rows.lab_section_meetings = [{ ...meetingFor(c), meeting_date: "2026-03-08" }];
    const { ics } = await feed("labSection=7");
    expect(ics).toContain("DTSTART;TZID=America/Los_Angeles:20260308T030000");
    expect(ics).toContain("DTEND;TZID=America/Los_Angeles:20260308T031500");
  });

  test("a timed event with no length is written without DTEND", async () => {
    rows.assignments = [ASSIGNMENT];
    const { ics } = await feed("");
    expect(eventLines(ics, "assignment-due-3").filter((l) => l.startsWith("DTEND"))).toEqual([]);
    expect(eventLines(ics, "assignment-due-3").filter((l) => l.startsWith("DTSTART"))).toHaveLength(1);
  });
});

describe("class meetings on a server outside UTC (review item 8)", () => {
  // Make Date's local-time methods behave as on a server at UTC-7, as on a Pacific host. TZDate
  // overrides these methods, so it is unaffected.
  const SHIFT = 7 * 60 * 60 * 1000;
  const shifted = (d: Date) => new Date(d.getTime() - SHIFT);
  beforeEach(() => {
    jest.spyOn(Date.prototype, "getDay").mockImplementation(function (this: Date) {
      return shifted(this).getUTCDay();
    });
    jest.spyOn(Date.prototype, "getDate").mockImplementation(function (this: Date) {
      return shifted(this).getUTCDate();
    });
    jest.spyOn(Date.prototype, "getMonth").mockImplementation(function (this: Date) {
      return shifted(this).getUTCMonth();
    });
    jest.spyOn(Date.prototype, "getFullYear").mockImplementation(function (this: Date) {
      return shifted(this).getUTCFullYear();
    });
    jest.spyOn(Date.prototype, "setDate").mockImplementation(function (this: Date, day: number) {
      const local = shifted(this);
      local.setUTCDate(day);
      return this.setTime(local.getTime() + SHIFT);
    });
  });
  afterEach(() => jest.restoreAllMocks());

  test("the simulated server really is west of UTC", () => {
    // 2026-09-01T00:00Z is still Monday, August 31 at UTC-7.
    expect(new Date("2026-09-01").getDay()).toBe(1);
  });

  test("meetings fall on the section's days within the term, whatever the server's zone", async () => {
    rows.class_sections = CLASS_SECTION;
    // Term: Tuesday 2026-09-01 to Monday 2026-09-07. MWF: the 2nd, 4th and 7th.
    rows.classes = { ...(rows.classes as object), start_date: "2026-09-01", end_date: "2026-09-07" };
    try {
      const { ics } = await feed("classSection=5");
      const uids = lines(ics).filter((l) => l.startsWith("UID:class-meeting-"));
      expect(uids).toEqual([
        "UID:class-meeting-5-2026-09-02",
        "UID:class-meeting-5-2026-09-04",
        "UID:class-meeting-5-2026-09-07"
      ]);
      expect(ics).toContain("DTSTART;TZID=America/Los_Angeles:20260902T100000");
      expect(ics).toContain("DTEND;TZID=America/Los_Angeles:20260907T110000");
    } finally {
      rows.classes = { ...(rows.classes as object), start_date: "2026-09-01", end_date: "2026-12-15" };
    }
  });
});

describe("Last-Modified (review item 9)", () => {
  test("follows a lab section edit, such as a time zone change", async () => {
    rows.lab_sections = { ...NORMAL_LAB, updated_at: "2026-12-01T12:00:00Z" };
    rows.lab_section_meetings = [NORMAL_MEETING];
    const { lastModified } = await feed("labSection=7");
    expect(lastModified).toBe(new Date("2026-12-01T12:00:00Z").toUTCString());
  });

  test("follows a class section edit, not only its creation", async () => {
    rows.class_sections = { ...CLASS_SECTION, updated_at: "2026-12-02T12:00:00Z" };
    const { lastModified } = await feed("classSection=5");
    expect(lastModified).toBe(new Date("2026-12-02T12:00:00Z").toUTCString());
  });
});
