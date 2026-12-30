/**
 * @jest-environment node
 *
 * What the course calendar feed (GET /api/calendar/[course_id]) serves. Anyone with a course id
 * can read the feed without signing in, so it serves only what every enrolled student can see in
 * the app: never the staff-only events calendar, and no assignment before its release date. Node
 * environment because the route handler needs the Fetch API's Request, which jsdom lacks.
 *
 * The Supabase mock returns every row whatever filters the query sets, as a query that ignored
 * them would, so the feed tests check the route's own filtering. They also check that the queries
 * ask the database for only the served rows.
 */
import { NextRequest } from "next/server";
import { isAssignmentVisibleToStudents, isFeedCalendarEvent } from "@/lib/calendarFeedVisibility";

const NOW = Date.parse("2026-10-15T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

jest.mock("@/lib/routeMetrics", () => ({
  withRouteMetrics: (_route: string, handler: unknown) => handler
}));
const rows: Record<string, unknown> = {};
const queries: { table: string; method: string; args: unknown[] }[] = [];
jest.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => {
      const result = () => ({ data: rows[table], error: null });
      const builder: Record<string, unknown> = {};
      for (const method of ["select", "eq", "is", "or", "order"]) {
        builder[method] = (...args: unknown[]) => {
          queries.push({ table, method, args });
          return builder;
        };
      }
      builder.single = () => Promise.resolve(result());
      builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve);
      return builder;
    }
  })
}));

import { GET } from "@/app/api/calendar/[course_id]/route";

const calendarEvent = (id: number, calendarType: string, uid: string, title: string) => ({
  id,
  class_id: 1,
  calendar_type: calendarType,
  uid,
  title,
  description: `${title} description`,
  location: `${title} room`,
  start_time: iso(NOW + 2 * DAY_MS),
  end_time: iso(NOW + 2 * DAY_MS + 60 * 60 * 1000),
  created_at: iso(NOW - 30 * DAY_MS),
  updated_at: iso(NOW - 30 * DAY_MS)
});
const OFFICE_HOURS = calendarEvent(1, "office_hours", "oh-1", "Ada Lovelace (General Help)");
const STAFF_EVENT = calendarEvent(2, "events", "staff-1", "Staff meeting about exam 2");

const assignment = (id: number, title: string, releaseDate: string | null) => ({
  id,
  title,
  description: `${title}: instructions`,
  release_date: releaseDate,
  due_date: iso(NOW + 7 * DAY_MS),
  minutes_due_after_lab: null,
  archived_at: null,
  created_at: iso(NOW - 30 * DAY_MS),
  updated_at: iso(NOW - 30 * DAY_MS)
});

async function feed(query: string): Promise<{ status: number; ics: string; lastModified: string | null }> {
  const response = await GET(new NextRequest(`http://localhost/api/calendar/1?${query}`), {
    params: Promise.resolve({ course_id: "1" })
  });
  return { status: response.status, ics: await response.text(), lastModified: response.headers.get("Last-Modified") };
}

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW);
  rows.classes = { id: 1, name: "CS2000", time_zone: "America/New_York", start_date: null, end_date: null };
  rows.calendar_events = [];
  rows.assignments = [];
  rows.lab_sections = null;
  rows.lab_section_meetings = [];
  rows.class_sections = null;
  queries.length = 0;
});
afterEach(() => jest.restoreAllMocks());

describe("isFeedCalendarEvent", () => {
  test("serves office hours unless they are turned off", () => {
    expect(isFeedCalendarEvent({ calendar_type: "office_hours" }, true)).toBe(true);
    expect(isFeedCalendarEvent({ calendar_type: "office_hours" }, false)).toBe(false);
  });

  test("never serves the staff-only events calendar, or any other type", () => {
    expect(isFeedCalendarEvent({ calendar_type: "events" }, true)).toBe(false);
    expect(isFeedCalendarEvent({ calendar_type: "events" }, false)).toBe(false);
    expect(isFeedCalendarEvent({ calendar_type: "something_new" }, true)).toBe(false);
  });
});

describe("isAssignmentVisibleToStudents", () => {
  const visible = (release_date: string | null, archived_at: string | null = null) =>
    isAssignmentVisibleToStudents({ release_date, archived_at }, NOW);

  test("a NULL release date counts as released", () => {
    expect(visible(null)).toBe(true);
  });

  test("released once the release date is now or past", () => {
    expect(visible(iso(NOW - DAY_MS))).toBe(true);
    expect(visible(iso(NOW))).toBe(true);
  });

  test("hidden before the release date", () => {
    expect(visible(iso(NOW + 1))).toBe(false);
    expect(visible(iso(NOW + 30 * DAY_MS))).toBe(false);
  });

  test("hidden when archived, released or not", () => {
    expect(visible(iso(NOW - DAY_MS), iso(NOW - DAY_MS))).toBe(false);
    expect(visible(null, iso(NOW - DAY_MS))).toBe(false);
  });

  test("a release date that does not parse fails closed", () => {
    expect(visible("not a date")).toBe(false);
  });
});

describe("the feed never serves the staff-only events calendar", () => {
  test.each(["", "includeCourseEvents=true", "includeCourseEvents=false", "includeCourseEvents=1"])(
    "query %p: office hours are served, staff events are not",
    async (query) => {
      rows.calendar_events = [OFFICE_HOURS, STAFF_EVENT];
      const { status, ics } = await feed(query);
      expect(status).toBe(200);
      expect(ics).toContain(`UID:${OFFICE_HOURS.uid}`);
      expect(ics).not.toContain(`UID:${STAFF_EVENT.uid}`);
      expect(ics).not.toContain("Staff meeting");
    }
  );

  test("includeOfficeHours=false leaves out office hours, and includeCourseEvents=true adds nothing back", async () => {
    rows.calendar_events = [OFFICE_HOURS, STAFF_EVENT];
    const { ics } = await feed("includeOfficeHours=false&includeCourseEvents=true");
    expect(ics).not.toContain("BEGIN:VEVENT");
  });

  test("the query asks the database for office hours only", async () => {
    await feed("includeCourseEvents=true");
    expect(queries).toContainEqual({
      table: "calendar_events",
      method: "eq",
      args: ["calendar_type", "office_hours"]
    });
  });

  test("Last-Modified does not follow a staff event's edit", async () => {
    rows.calendar_events = [OFFICE_HOURS, { ...STAFF_EVENT, updated_at: iso(NOW - DAY_MS) }];
    const { lastModified } = await feed("");
    expect(lastModified).toBe(new Date(OFFICE_HOURS.updated_at).toUTCString());
  });
});

describe("the feed serves an assignment only once students can see it", () => {
  const UNRELEASED = assignment(41, "Secret Project", iso(NOW + DAY_MS));
  const RELEASED = assignment(42, "Homework 4", iso(NOW - DAY_MS));
  const NO_RELEASE_DATE = assignment(43, "Reading Quiz", null);
  const RELEASED_NOW = assignment(44, "Lab Report", iso(NOW));

  test("an unreleased assignment is absent: no title, no description, no release or due event", async () => {
    rows.assignments = [UNRELEASED, RELEASED];
    const { status, ics } = await feed("");
    expect(status).toBe(200);
    expect(ics).not.toContain("Secret Project");
    expect(ics).not.toContain("UID:assignment-release-41");
    expect(ics).not.toContain("UID:assignment-due-41");
  });

  test("a released assignment has its release and due events, with its title and description", async () => {
    rows.assignments = [UNRELEASED, RELEASED];
    const { ics } = await feed("");
    expect(ics).toContain("UID:assignment-release-42");
    expect(ics).toContain("UID:assignment-due-42");
    expect(ics).toContain("SUMMARY:Released: Homework 4");
    expect(ics).toContain("SUMMARY:Due: Homework 4");
    expect(ics).toContain("DESCRIPTION:Homework 4: instructions");
  });

  test("an assignment with no release date is served, with a due event and no release event", async () => {
    rows.assignments = [NO_RELEASE_DATE];
    const { ics } = await feed("");
    expect(ics).toContain("UID:assignment-due-43");
    expect(ics).not.toContain("UID:assignment-release-43");
  });

  test("an assignment released at this instant is served", async () => {
    rows.assignments = [RELEASED_NOW];
    const { ics } = await feed("");
    expect(ics).toContain("UID:assignment-due-44");
  });

  test("the query applies the same release gate", async () => {
    await feed("");
    expect(queries).toContainEqual({
      table: "assignments",
      method: "or",
      args: [`release_date.is.null,release_date.lte."${iso(NOW)}"`]
    });
    expect(queries).toContainEqual({ table: "assignments", method: "is", args: ["archived_at", null] });
  });

  test("Last-Modified follows the release, not an unreleased assignment's edit", async () => {
    rows.assignments = [
      { ...RELEASED, release_date: iso(NOW - 2 * DAY_MS), updated_at: iso(NOW - 10 * DAY_MS) },
      { ...UNRELEASED, updated_at: iso(NOW - 60 * 60 * 1000) }
    ];
    const { lastModified } = await feed("");
    expect(lastModified).toBe(new Date(NOW - 2 * DAY_MS).toUTCString());
  });
});
