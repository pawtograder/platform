/**
 * The client callers of lib/labDueDate must pass the lab section's time zone (#986). The lab
 * helpers are covered by lab-due-date-section-time-zone.test.ts, but a caller that went back to
 * the course zone, or read the assignment deadline in the wrong zone, would still pass those. These
 * tests drive the three callers that show a lab-based deadline:
 *
 * - the assignment form's preview (LabDueDatePreview),
 * - the student's deadline (useAssignmentDueDate),
 * - the due-date-exceptions preview (CourseController.calculateEffectiveDueDate).
 *
 * Fixture: a Boston course (America/New_York) with an Oakland lab (America/Los_Angeles) that meets
 * Mondays 16:00-17:00 Pacific, on 2026-10-12 and 2026-10-19. The deadline is 21:00 Eastern on
 * 2026-10-19, which is 2026-10-20T01:00Z, and the assignment is due 60 minutes after lab.
 *
 * - Read in Pacific, the 2026-10-19 lab ends at 2026-10-20T00:00Z, before the cutoff, so it
 *   qualifies: due 2026-10-20T01:00Z.
 * - Read in Eastern (the zone dropped), it ends at 21:00Z: due 2026-10-19T22:00Z.
 * - With the cutoff read as 21:00 in a UTC browser (the preview bug), the 2026-10-19 lab no longer
 *   qualifies, and the preview falls back to the 2026-10-12 meeting: due 2026-10-13T01:00Z.
 */
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { render, renderHook, screen } from "@testing-library/react";
import type { UseFormReturnType } from "@refinedev/react-hook-form";
import type { Assignment } from "@/utils/supabase/DatabaseTypes";

const COURSE_TZ = "America/New_York";
const DUE_INPUT = "2026-10-19T21:00"; // datetime-local value, course zone
const DUE_ISO = "2026-10-20T01:00:00.000Z"; // the same deadline as stored
const EXPECTED = "2026-10-20T01:00:00.000Z";
const IF_ZONE_DROPPED = "2026-10-19T22:00:00.000Z";

const OAKLAND_LAB = {
  id: 7,
  class_id: 1,
  name: "Oakland Lab",
  description: null,
  meeting_location: "Oakland 101",
  day_of_week: "monday",
  start_time: "16:00:00",
  end_time: "17:00:00",
  time_zone: "America/Los_Angeles",
  campus: "Oakland",
  meeting_times: null,
  sis_crn: null,
  created_at: "2026-09-01T00:00:00Z",
  updated_at: "2026-09-01T00:00:00Z"
};
const meeting = (id: number, meeting_date: string) => ({
  id,
  class_id: 1,
  lab_section_id: 7,
  meeting_date,
  cancelled: false,
  notes: null,
  created_at: "2026-09-01T00:00:00Z",
  updated_at: "2026-09-01T00:00:00Z"
});
const MEETINGS = [meeting(70, "2026-10-12"), meeting(71, "2026-10-19")];

// The lab section rows the mocked controller hands out; a test swaps in the null-zone row.
let labSectionRows: (typeof OAKLAND_LAB | (Omit<typeof OAKLAND_LAB, "time_zone"> & { time_zone: null }))[] = [
  OAKLAND_LAB
];

type FakeTable = { key: string };
const fakeController = {
  labSections: { key: "labSections" },
  labSectionMeetings: { key: "labSectionMeetings" },
  userRolesWithProfiles: { key: "userRolesWithProfiles" },
  assignmentDueDateExceptions: { key: "assignmentDueDateExceptions" },
  assignmentGroupsWithMembers: { key: "assignmentGroupsWithMembers" },
  getStudentLabSectionId: () => 7
};
const tableRows = (table: FakeTable): unknown[] =>
  table.key === "labSections" ? labSectionRows : table.key === "labSectionMeetings" ? MEETINGS : [];

jest.mock("@/lib/TableController", () => ({
  ...jest.requireActual("@/lib/TableController"),
  useTableControllerTableValues: (table: FakeTable) => tableRows(table),
  useListTableControllerValues: () => [],
  useIsTableControllerReady: () => true
}));
jest.mock("@/utils/supabase/client", () => ({ createClient: () => ({}) }));
jest.mock("next/navigation", () => ({ useParams: () => ({ course_id: "1" }), useRouter: () => ({}) }));
// The preview's table cell shows the computed instant; print it as ISO so the test reads it.
jest.mock("@/components/TimeZoneAwareDate", () => ({
  TimeZoneAwareDate: ({ date }: { date: Date }) => <span data-testid="lab-due">{new Date(date).toISOString()}</span>
}));

import {
  CourseContext,
  CourseController,
  CourseControllerContext,
  useAssignmentDueDate
} from "@/hooks/useCourseController";
import { LabDueDatePreview } from "@/app/course/[course_id]/manage/assignments/new/form";
import type { Course } from "@/utils/supabase/DatabaseTypes";

const course = { id: 1, time_zone: COURSE_TZ } as unknown as Course;
const Providers = ({ children }: { children: React.ReactNode }) => (
  <ChakraProvider value={defaultSystem}>
    <CourseContext.Provider value={course}>
      <CourseControllerContext.Provider value={fakeController as unknown as CourseController}>
        {children}
      </CourseControllerContext.Provider>
    </CourseContext.Provider>
  </ChakraProvider>
);

// TZDate.toISOString() prints the zone offset; compare instants in UTC.
const iso = (date: Date) => new Date(date.getTime()).toISOString();

const assignment = { id: 1, due_date: DUE_ISO, minutes_due_after_lab: 60 };

beforeEach(() => {
  labSectionRows = [OAKLAND_LAB];
});

function withoutZone() {
  labSectionRows = [{ ...OAKLAND_LAB, time_zone: null }];
}

describe("assignment form preview (LabDueDatePreview)", () => {
  function renderPreview() {
    const values: Record<string, unknown> = { due_date: DUE_INPUT, minutes_due_after_lab: 60 };
    const form = { watch: (name: string) => values[name] } as unknown as UseFormReturnType<Assignment>;
    render(<LabDueDatePreview form={form} timezone={COURSE_TZ} />, { wrapper: Providers });
    return screen.getByTestId("lab-due").textContent;
  }

  test("reads the lab end in the section's zone", () => {
    expect(renderPreview()).toBe(EXPECTED);
    expect(screen.getByText("Oakland Lab (PT)")).toBeInTheDocument();
  });

  test("a section without a zone falls back to the course zone", () => {
    withoutZone();
    expect(renderPreview()).toBe(IF_ZONE_DROPPED);
  });

  // The preview bug only shows when the browser is not in the course zone. CI runs in UTC; on a
  // machine set to Eastern time this case cannot tell the two readings apart, so it is skipped.
  const browserReadsCourseZone = new Date(DUE_INPUT).toISOString() === DUE_ISO;
  (browserReadsCourseZone ? test.skip : test)("reads the edited deadline in the course zone, not the browser's", () => {
    expect(new Date(DUE_INPUT).toISOString()).not.toBe(DUE_ISO);
    expect(renderPreview()).toBe(EXPECTED);
  });
});

describe("student deadline (useAssignmentDueDate)", () => {
  const effectiveDueDate = () =>
    renderHook(() => useAssignmentDueDate(assignment, { studentPrivateProfileId: "student-1" }), {
      wrapper: Providers
    }).result.current.effectiveDueDate;

  test("reads the lab end in the section's zone", () => {
    expect(iso(effectiveDueDate()!)).toBe(EXPECTED);
  });

  test("a section without a zone falls back to the course zone", () => {
    withoutZone();
    expect(iso(effectiveDueDate()!)).toBe(IF_ZONE_DROPPED);
  });
});

describe("due-date-exceptions preview (CourseController.calculateEffectiveDueDate)", () => {
  const calculate = () => {
    const controller = {
      labSections: { list: () => ({ data: labSectionRows }) },
      labSectionMeetings: { list: () => ({ data: MEETINGS }) },
      course,
      getStudentLabSectionId: () => 7
    };
    return CourseController.prototype.calculateEffectiveDueDate.call(
      controller as unknown as CourseController,
      assignment as unknown as Assignment,
      { studentPrivateProfileId: "student-1" }
    );
  };

  test("reads the lab end in the section's zone", () => {
    expect(iso(calculate())).toBe(EXPECTED);
  });

  test("a section without a zone falls back to the course zone", () => {
    withoutZone();
    expect(iso(calculate())).toBe(IF_ZONE_DROPPED);
  });
});
