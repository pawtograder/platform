/**
 * @jest-environment node
 *
 * The ICS feed (GET /api/calendar/[course_id]) for a lab section in another time zone (#986): a
 * lab meeting must end where the lab-based deadline is computed, DST edges included. Node
 * environment because the route handler needs the Fetch API's Request, which jsdom lacks. The
 * in-app calendar has the same check in tests/unit/section-calendar-times.test.tsx.
 *
 * The fall-back case is the "Fall-back night" fixture in tests/sql/section-time-zones.cases.json:
 * an Oakland lab ending 01:30 on 2026-11-01, when 01:30 happens twice in Los Angeles. Postgres
 * (and lib/labDueDate.ts) take the second, PST occurrence, 09:30Z. `new TZDate(y, m, d, h, mi, tz)`
 * takes the first, 08:30Z, which put the calendar event's end an hour before the deadline.
 */
import { NextRequest } from "next/server";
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
  lab_sections: LAB_SECTION,
  lab_section_meetings: [MEETING]
};
jest.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      const result = () => ({ data: rows[table], error: null });
      const builder: Record<string, unknown> = {};
      for (const method of ["select", "eq", "is", "order"]) {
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
  test("the ICS feed writes the ambiguous end in UTC and the unambiguous start in the lab's zone", async () => {
    const request = new NextRequest("http://localhost/api/calendar/1?labSection=7");
    const response = await GET(request, { params: Promise.resolve({ course_id: "1" }) });
    expect(response.status).toBe(200);
    const ics = await response.text();
    // A TZID form of 01:30 would be read as the FIRST 01:30 (RFC 5545), 08:30Z: an hour early.
    expect(ics).toContain("DTEND:20261101T093000Z");
    expect(ics).not.toContain("DTEND;TZID=America/Los_Angeles:20261101T013000");
    expect(ics).toContain("DTSTART;TZID=America/Los_Angeles:20261101T003000");
  });
});
