/**
 * Calendar output for a lab section in another time zone (#986): the in-app calendar
 * (useCalendarEvents) and the ICS feed (GET /api/calendar/[course_id]) must place a lab meeting
 * where the lab-based deadline is computed, DST edges included.
 *
 * The fall-back case is the "Fall-back night" fixture in tests/sql/section-time-zones.cases.json:
 * an Oakland lab ending 01:30 on 2026-11-01, when 01:30 happens twice in Los Angeles. Postgres
 * (and lib/labDueDate.ts) take the second, PST occurrence, 09:30Z. `new TZDate(y, m, d, h, mi, tz)`
 * takes the first, 08:30Z, which put the calendar event's end an hour before the deadline.
 * tests/unit/section-ics-feed.test.ts checks the ICS feed against the same fixture.
 */
import { renderHook, waitFor } from "@testing-library/react";
import { calculateSectionLabDueDate } from "@/lib/labDueDate";
import fixture from "../sql/section-time-zones.cases.json";

const COURSE_TZ = "America/New_York";
const fallBack = fixture.cases.find((c) => c.name.startsWith("Fall-back night"))!;

const LAB_SECTION = {
  id: 7,
  class_id: 1,
  name: "Oakland Lab",
  description: null,
  meeting_location: "Oakland 101",
  day_of_week: "sunday",
  start_time: "00:30:00",
  end_time: fallBack.endTime,
  time_zone: fallBack.labTimeZone,
  campus: "Oakland",
  meeting_times: null,
  sis_crn: null,
  created_at: "2026-09-01T00:00:00Z",
  updated_at: "2026-09-01T00:00:00Z"
};
const MEETING = {
  id: 70,
  class_id: 1,
  lab_section_id: 7,
  meeting_date: "2026-11-01",
  cancelled: false,
  notes: null,
  created_at: "2026-09-01T00:00:00Z",
  updated_at: "2026-09-01T00:00:00Z"
};

// The deadline for a lab due 0 minutes after this meeting ends, as the database computes it.
const DEADLINE = calculateSectionLabDueDate({
  labSection: LAB_SECTION,
  courseTimeZone: COURSE_TZ,
  meetings: [MEETING],
  assignmentDueDate: new Date(fallBack.dueDate),
  minutesDueAfterLab: 0
})!;

// --- In-app calendar ---------------------------------------------------------------------------
const tables: Record<string, unknown[]> = {
  calendarEvents: [],
  assignments: [],
  labSections: [LAB_SECTION],
  labSectionMeetings: [MEETING]
};
jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => ({
    calendarEvents: "calendarEvents",
    assignments: "assignments",
    labSections: "labSections",
    labSectionMeetings: "labSectionMeetings"
  }),
  useCourse: () => ({ id: 1, time_zone: "America/New_York" })
}));
jest.mock("@/lib/TableController", () => ({
  useTableControllerTableValues: (key: string) => tables[key]
}));
jest.mock("@/utils/supabase/client", () => {
  const leaders = { data: [], error: null };
  const client = {
    from: () => ({ select: () => ({ in: () => Promise.resolve(leaders) }) })
  };
  return { createClient: () => client };
});

import { useCalendarEvents } from "@/hooks/useCalendarEvents";

describe("lab meetings on the fall-back night, in a lab section time zone", () => {
  test("the fixture's deadline is the second 01:30, as Postgres computes it", () => {
    expect(new Date(DEADLINE.getTime()).toISOString()).toBe("2026-11-01T09:30:00.000Z");
    expect(new Date(DEADLINE.getTime()).toISOString()).toBe(new Date(fallBack.expected!).toISOString());
  });

  test("the in-app calendar event ends when the lab-based deadline says the lab ends", async () => {
    const { result } = renderHook(() => useCalendarEvents());
    await waitFor(() => expect(result.current).toHaveLength(1));
    const [event] = result.current;
    expect(new Date(event.end_time).getTime()).toBe(DEADLINE.getTime());
    // 00:30 is not ambiguous: PDT, so 07:30Z.
    expect(new Date(event.start_time).toISOString()).toBe("2026-11-01T07:30:00.000Z");
  });
});

describe("lab sections the in-app calendar cannot place (#1529 review)", () => {
  afterEach(() => {
    tables.labSections = [LAB_SECTION];
    tables.labSectionMeetings = [MEETING];
  });

  test.each(fixture.unusableTimeZones.map((zone) => [zone]))(
    "a section stored in %s is skipped; the other sections still show",
    async (zone) => {
      tables.labSections = [LAB_SECTION, { ...LAB_SECTION, id: 8, name: "Broken Lab", time_zone: zone }];
      tables.labSectionMeetings = [MEETING, { ...MEETING, id: 80, lab_section_id: 8 }];
      const { result } = renderHook(() => useCalendarEvents());
      await waitFor(() => expect(result.current).toHaveLength(1));
      expect(result.current[0].title).toBe("Oakland Lab");
    }
  );

  const springGapCases = fixture.cases.filter((c) => c.name.startsWith("Spring gap"));
  test.each(springGapCases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    tables.labSections = [{ ...LAB_SECTION, start_time: c.startTime!, end_time: c.endTime!, time_zone: c.labTimeZone }];
    tables.labSectionMeetings = [{ ...MEETING, meeting_date: c.expected!.slice(0, 10) }];
    const { result } = renderHook(() => useCalendarEvents());
    await waitFor(() => expect(result.current).toHaveLength(1));
    const [event] = result.current;
    // The end is the deadline's anchor, and a start in the gap is the end of the gap.
    expect(new Date(event.end_time).toISOString()).toBe(new Date(c.expected!).toISOString());
    expect(new Date(event.start_time).toISOString()).toBe(new Date(c.expectedStart!).toISOString());
    expect(new Date(event.start_time).getTime()).toBeLessThanOrEqual(new Date(event.end_time).getTime());
  });
});
