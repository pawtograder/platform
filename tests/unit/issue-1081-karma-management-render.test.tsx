/**
 * @jest-environment jsdom
 *
 * #1081: after an instructor added a karma note, the karma settings page crashed into the error
 * boundary with "RangeError: Invalid time value". The note had saved; a reload showed it.
 *
 * The first render after `studentKarmaNotes.create(...)` shows the tentative row TableController
 * puts in the cache before the insert returns. That row used to have no `updated_at` and a Date
 * object for `created_at`, and the karma card called `formatDistanceToNow(new Date(undefined))`.
 * TableController now fills both timestamps (tests/unit/issue-1081-table-controller-create-timestamps.test.ts),
 * and the card no longer throws on a missing or unparsable timestamp. These tests render the page
 * with rows of the shape that crashed it.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { formatDistanceToNow } from "date-fns";
import StudentKarmaManagement, {
  formatRelativeTimestamp
} from "@/app/course/[course_id]/manage/office-hours/studentKarmaManagement";

let mockKarmaNotes: Record<string, unknown>[] = [];

jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  useStudentKarmaNotes: () => mockKarmaNotes,
  useConnectionStatus: () => ({ isConnected: true, connectionStatus: { overall: "connected" }, isLoading: false })
}));

jest.mock("@/hooks/useCourseController", () => ({
  useStudentRoster: () => [
    { id: "student-1", name: "Ada Student" },
    { id: "student-2", name: "Grace Student" }
  ]
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useCapability: () => true
}));

jest.mock("@refinedev/core", () => ({
  useDelete: () => ({ mutateAsync: jest.fn() })
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { success: jest.fn(), error: jest.fn() }
}));

jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));

// The modals pull in auth and routing; this test is about the list.
jest.mock("@/app/course/[course_id]/manage/office-hours/modals/createKarmaEntryModal", () => ({
  __esModule: true,
  default: () => null
}));
jest.mock("@/app/course/[course_id]/manage/office-hours/modals/editKarmaEntryModal", () => ({
  __esModule: true,
  default: () => null
}));

function renderPage() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <StudentKarmaManagement />
    </ChakraProvider>
  );
}

const savedNote = {
  id: 1,
  class_id: 42,
  student_profile_id: "student-1",
  karma_score: 3,
  internal_notes: "Already saved before this session",
  created_by_id: "staff-1",
  created_at: "2026-12-01T12:00:00.000Z",
  updated_at: "2026-12-01T12:00:00.000Z",
  last_activity_at: null,
  __db_pending: false
};

beforeEach(() => {
  mockKarmaNotes = [];
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("StudentKarmaManagement with a just-created karma note (#1081)", () => {
  it("the tentative row's old shape is what threw before the fix", () => {
    // Control: the expression the card used to render, on the tentative row's old shape.
    const oldTentativeRow: { updated_at?: string } = {};
    expect(() => formatDistanceToNow(new Date(oldTentativeRow.updated_at as string), { addSuffix: true })).toThrow(
      new RangeError("Invalid time value")
    );
  });

  it("renders a tentative row with no updated_at and a Date created_at", () => {
    const createdAt = new Date();
    mockKarmaNotes = [
      savedNote,
      {
        id: -1,
        class_id: 42,
        student_profile_id: "student-2",
        karma_score: 5,
        internal_notes: "Helped a classmate debug",
        created_by_id: "staff-1",
        last_activity_at: createdAt.toISOString(),
        created_at: createdAt,
        __db_pending: true
      }
    ];

    renderPage();

    expect(screen.getByText("Grace Student")).toBeInTheDocument();
    expect(screen.getByText("Ada Student")).toBeInTheDocument();
    expect(screen.getByText("2 entries found")).toBeInTheDocument();
    // With no updated_at, the card falls back to created_at.
    expect(screen.getAllByText(/^Updated less than a minute ago$/)).toHaveLength(1);
    expect(screen.getByText(/^Last activity less than a minute ago$/)).toBeInTheDocument();
  });

  it("renders a row whose timestamps are null, empty or unparsable", () => {
    mockKarmaNotes = [
      savedNote,
      {
        ...savedNote,
        id: 2,
        student_profile_id: "student-2",
        internal_notes: "Row with broken timestamps",
        created_at: "not a date",
        updated_at: "",
        last_activity_at: "also not a date"
      }
    ];

    renderPage();

    expect(screen.getByText("Grace Student")).toBeInTheDocument();
    // Only the saved note has a time to show.
    expect(screen.getAllByText(/^Updated /)).toHaveLength(1);
    expect(screen.queryByText(/^Last activity /)).not.toBeInTheDocument();
  });

  it("renders the tentative row's new shape, with ISO created_at and updated_at", () => {
    const now = new Date().toISOString();
    mockKarmaNotes = [
      {
        id: -1,
        class_id: 42,
        student_profile_id: "student-2",
        karma_score: 5,
        internal_notes: "Helped a classmate debug",
        created_by_id: "staff-1",
        last_activity_at: now,
        created_at: now,
        updated_at: now,
        __db_pending: true
      }
    ];

    renderPage();

    expect(screen.getByText("1 entry found")).toBeInTheDocument();
    expect(screen.getByText(/^Updated less than a minute ago$/)).toBeInTheDocument();
  });
});

describe("formatRelativeTimestamp", () => {
  it.each([null, undefined, "", "not a date", new Date(Number.NaN)])("returns null for %p", (value) => {
    expect(formatRelativeTimestamp(value)).toBeNull();
  });

  it("formats an ISO string and a Date", () => {
    const iso = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    expect(formatRelativeTimestamp(iso)).toBe("3 days ago");
    expect(formatRelativeTimestamp(new Date(iso))).toBe("3 days ago");
  });
});
