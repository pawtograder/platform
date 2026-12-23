/**
 * Lab sections with their own time zone (#986): lib/labDueDate.ts against the same cases as
 * tests/sql/section-time-zones.sql, which runs them through public._calculate_effective_due_date.
 * Both read tests/sql/section-time-zones.cases.json and assert the same expected instant, so a case
 * that passes in both proves the client and the database agree.
 *
 * TZDate overrides toISOString() to render in its own zone, so these compare getTime() values.
 */
import { calculateLabBasedDueDate, sectionTimeZone } from "@/lib/labDueDate";
import { sectionTimeZoneLabel } from "@/lib/timezoneUtils";
import fixture from "../sql/section-time-zones.cases.json";

type Case = {
  name: string;
  courseTimeZone: string;
  labTimeZone: string | null;
  endTime: string | null;
  meetings: string[];
  dueDate: string;
  minutesDueAfterLab: number;
  expected: string | null;
};

const cases = fixture.cases as Case[];

describe("lab-based due dates with a lab section time zone", () => {
  test("the shared case file is the one the SQL test reads", () => {
    expect(cases.length).toBeGreaterThanOrEqual(8);
  });

  test.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const result = calculateLabBasedDueDate({
      meetings: c.meetings.map((meeting_date) => ({ meeting_date })),
      endTime: c.endTime,
      timeZone: sectionTimeZone({ time_zone: c.labTimeZone }, c.courseTimeZone),
      assignmentDueDate: new Date(c.dueDate),
      minutesDueAfterLab: c.minutesDueAfterLab
    });
    if (c.expected === null) {
      expect(result).toBeNull();
    } else {
      expect(result?.getTime()).toBe(Date.parse(c.expected));
    }
  });

  test("an Oakland lab read in the course zone would be three hours early", () => {
    // The #986 bug, kept as a guard: the same inputs with the course zone passed straight through.
    const oakland = cases[0];
    const inCourseZone = calculateLabBasedDueDate({
      meetings: oakland.meetings.map((meeting_date) => ({ meeting_date })),
      endTime: oakland.endTime,
      timeZone: oakland.courseTimeZone,
      assignmentDueDate: new Date(oakland.dueDate),
      minutesDueAfterLab: oakland.minutesDueAfterLab
    });
    expect(Date.parse(oakland.expected!) - inCourseZone!.getTime()).toBe(3 * 60 * 60 * 1000);
  });
});

describe("sectionTimeZone", () => {
  test("uses the section's zone when it has one", () => {
    expect(sectionTimeZone({ time_zone: "America/Los_Angeles" }, "America/New_York")).toBe("America/Los_Angeles");
  });

  test("falls back to the course zone for null, undefined, empty, or a missing section", () => {
    expect(sectionTimeZone({ time_zone: null }, "America/New_York")).toBe("America/New_York");
    expect(sectionTimeZone({}, "America/New_York")).toBe("America/New_York");
    expect(sectionTimeZone({ time_zone: "" }, "America/New_York")).toBe("America/New_York");
    expect(sectionTimeZone(null, "America/New_York")).toBe("America/New_York");
  });
});

describe("sectionTimeZoneLabel", () => {
  test("is null when the section meets in the course zone", () => {
    expect(sectionTimeZoneLabel(null, "America/New_York")).toBeNull();
    expect(sectionTimeZoneLabel("America/New_York", "America/New_York")).toBeNull();
  });

  test("names the zone generically when it differs", () => {
    expect(sectionTimeZoneLabel("America/Los_Angeles", "America/New_York")).toBe("PT");
  });

  test("falls back to the IANA name for a zone Intl does not know", () => {
    expect(sectionTimeZoneLabel("Mars/Olympus", "America/New_York")).toBe("Mars/Olympus");
  });
});
