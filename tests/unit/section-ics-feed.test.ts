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
import { calculateSectionLabDueDate } from "@/lib/labDueDate";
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
  lab_section_meetings: []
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
