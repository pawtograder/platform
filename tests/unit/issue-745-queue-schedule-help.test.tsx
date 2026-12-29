/**
 * @jest-environment jsdom
 *
 * #745: instructors looked for a Schedule field on the create queue dialog. Queue schedules come from
 * the office hours calendar, so both queue dialogs say where that calendar is set and how its events
 * are tied to a queue. These tests render the real create and edit dialogs and check the link to the
 * Calendar section of Course Settings → Integrations (still served from /manage/discord), and render
 * that page to check the section the link points at exists.
 *
 * Named tests/unit/issue* so deploy.yml's `--testPathPatterns "tests/unit/issue"` lane runs it.
 */
import { render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import CreateHelpQueueModal from "@/app/course/[course_id]/manage/office-hours/modals/createHelpQueueModal";
import EditHelpQueueModal from "@/app/course/[course_id]/manage/office-hours/modals/editHelpQueueModal";
import IntegrationsPage from "@/app/course/[course_id]/manage/discord/page";
import type { HelpQueue } from "@/utils/supabase/DatabaseTypes";

jest.mock("next/navigation", () => ({
  useParams: () => ({ course_id: "42" }),
  useSearchParams: () => new URLSearchParams()
}));

jest.mock("@refinedev/core", () => ({
  useUpdate: () => ({ mutateAsync: jest.fn() })
}));

jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  useOfficeHoursController: () => ({ helpQueues: { create: jest.fn() } })
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useStaffErrorRole: () => "instructor"
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { success: jest.fn(), error: jest.fn() }
}));

let mockOfficeHoursIcsUrl: string | null = null;
jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => ({
    course: {
      id: 42,
      discord_server_id: null,
      discord_channel_group_id: null,
      office_hours_ics_url: mockOfficeHoursIcsUrl,
      events_ics_url: null
    }
  })
}));

beforeEach(() => {
  mockOfficeHoursIcsUrl = null;
  window.location.hash = "";
});

jest.mock("@/hooks/useClassProfiles", () => ({
  useIsGraderOrInstructor: () => true,
  useIsInstructor: () => true
}));

// The Discord panels fetch their own state; this test is about the page's structure.
jest.mock("@/components/discord/link-account", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/discord/installation-status", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/discord/membership-status-alerts", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/discord/pending-invites", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/discord/sync-roles-button", () => ({ SyncRolesPanel: () => null }));

const LINK_NAME = "Course Settings → Integrations → Calendar";
const LINK_HREF = "/course/42/manage/discord#calendar";

function withChakra(node: React.ReactNode) {
  return render(<ChakraProvider value={defaultSystem}>{node}</ChakraProvider>);
}

function expectScheduleHelp() {
  const link = screen.getByRole("link", { name: LINK_NAME });
  expect(link).toHaveAttribute("href", LINK_HREF);
  expect(link).toHaveAttribute("target", "_blank");
  expect(screen.getByText(/title ends with the queue name in parentheses/)).toBeInTheDocument();
}

describe("queue schedule help (#745)", () => {
  it("is in the create queue dialog", () => {
    withChakra(<CreateHelpQueueModal isOpen onClose={jest.fn()} onSuccess={jest.fn()} />);
    expect(screen.getByRole("dialog", { name: "Create New Help Queue" })).toBeInTheDocument();
    expectScheduleHelp();
  });

  it("is in the edit queue dialog", () => {
    const queue = {
      id: 5,
      class_id: 42,
      name: "Lab queue",
      description: "",
      queue_type: "text",
      available: true,
      is_active: true,
      is_demo: false,
      ordinal: 0,
      max_concurrent_requests: null,
      color: null,
      closing_at: null
    } as unknown as HelpQueue;
    withChakra(<EditHelpQueueModal isOpen onClose={jest.fn()} onSuccess={jest.fn()} queue={queue} />);
    expect(screen.getByRole("dialog", { name: "Edit Help Queue" })).toBeInTheDocument();
    expectScheduleHelp();
  });

  it("links to a section that exists on the Integrations page", () => {
    const { container } = withChakra(<IntegrationsPage />);
    expect(screen.getByRole("heading", { name: "Integrations" })).toBeInTheDocument();
    const calendar = container.querySelector("#calendar");
    expect(calendar).not.toBeNull();
    expect(calendar).toHaveTextContent("Calendar");
    expect(calendar).toHaveTextContent("Office Hours Calendar ICS URL");
  });

  it("starts a configured Calendar section collapsed on a plain visit", () => {
    mockOfficeHoursIcsUrl = "https://calendar.example.edu/oh.ics";
    withChakra(<IntegrationsPage />);
    expect(screen.getByLabelText("Office Hours Calendar ICS URL")).not.toBeVisible();
  });

  it("expands a configured Calendar section when opened from the dialogs' #calendar link", async () => {
    mockOfficeHoursIcsUrl = "https://calendar.example.edu/oh.ics";
    window.location.hash = "#calendar";
    withChakra(<IntegrationsPage />);
    await waitFor(() => expect(screen.getByLabelText("Office Hours Calendar ICS URL")).toBeVisible());
  });
});
