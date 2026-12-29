/**
 * @jest-environment jsdom
 *
 * The new help request form must not call a staffed queue unstaffed while help_queue_assignments is
 * still loading (#1000). Before the fix an empty assignment list during the initial load produced
 * "This queue is not currently staffed" for every queue. The form now waits for the help_queues and
 * help_queue_assignments TableControllers to be ready, shows a "checking" hint meanwhile, and still
 * flags a queue that is genuinely unstaffed once both have loaded.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import * as React from "react";
import { ChakraProvider } from "@chakra-ui/react";
import { useForm as useReactHookForm } from "react-hook-form";
import HelpRequestForm from "@/app/course/[course_id]/office-hours/[queue_id]/new/newRequestForm";
import { system } from "@/components/ui/theme";

const UNSTAFFED = "This queue is not currently staffed. Please select a queue with active staff members.";
const CHECKING = "Checking whether this queue is staffed…";

type FakeController = {
  ready: boolean;
  readyPromise: Promise<void>;
  resolve: () => void;
  reject: (err: Error) => void;
};

function fakeController(): FakeController {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const readyPromise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Silence the unhandled rejection; the hooks under test attach their own handlers.
  readyPromise.catch(() => {});
  const controller: FakeController = {
    ready: false,
    readyPromise,
    resolve: () => {
      controller.ready = true;
      resolve();
    },
    reject
  };
  return controller;
}

const MOCK_PARAMS = { course_id: "42", queue_id: "7" };
const MOCK_ROUTER = { push: jest.fn(), replace: jest.fn() };
const MOCK_SEARCH_PARAMS = new URLSearchParams();
const MOCK_EMPTY_ARRAY: never[] = [];
const MOCK_TIMEZONE = { timeZone: "America/New_York" };
const MOCK_CLASS_PROFILES = { private_profile_id: "priv-1", public_profile_id: "pub-1" };
const MOCK_COURSE_CONTROLLER = { course: { id: 42, name: "CS 3500", office_hours_description: null } };
const MOCK_STUDENT_PROFILES = [{ id: "priv-1", name: "Ada Lovelace" }];
const MOCK_USE_LIST_RESULT = { data: { data: MOCK_EMPTY_ARRAY } };
const MOCK_REFINE_QUERY = { data: null, error: null };

let mockHelpQueues: { id: number; name: string; description: string; available: boolean; is_demo: boolean }[];
let mockActiveAssignments: { id: number; help_queue_id: number; is_active: boolean }[];
let mockOfficeHoursController: { helpQueues: FakeController; helpQueueAssignments: FakeController };

jest.mock("next/navigation", () => ({
  useParams: () => MOCK_PARAMS,
  useRouter: () => MOCK_ROUTER,
  usePathname: () => "/course/42/office-hours/7/new",
  useSearchParams: () => MOCK_SEARCH_PARAMS
}));

jest.mock("@uiw/react-md-editor", () => ({
  __esModule: true,
  default: function MockMDEditor({ value, onChange }: { value?: string; onChange?: (val?: string) => void }) {
    return <textarea aria-label="Markdown editor" value={value ?? ""} onChange={(e) => onChange?.(e.target.value)} />;
  }
}));
jest.mock("@emoji-mart/data", () => ({ __esModule: true, default: {} }));
jest.mock("@emoji-mart/react", () => ({ __esModule: true, default: () => null }));
jest.mock("@/lib/remark-escape-html", () => ({ __esModule: true, default: () => () => {} }));
jest.mock("remark-math", () => ({ __esModule: true, default: () => {} }));
jest.mock("rehype-katex", () => ({ __esModule: true, default: () => {} }));
jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}));
jest.mock("@/components/ui/giphy-picker", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/mention-dropdown", () => ({ MentionDropdown: () => null }));
jest.mock("@/components/help-queue/office-hours-discussion-browser", () => ({
  OfficeHoursDiscussionBrowser: () => null
}));
jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children?: React.ReactNode }) => <>{children}</>
}));

const MOCK_SUPABASE_CLIENT = {
  from: () => ({
    select: () => ({
      eq: () => ({
        eq: () => ({
          not: () => ({
            order: () => ({ limit: () => Promise.resolve({ data: MOCK_EMPTY_ARRAY, error: null }) })
          })
        })
      })
    })
  })
};
jest.mock("@/utils/supabase/client", () => ({ createClient: () => MOCK_SUPABASE_CLIENT }));
jest.mock("@/lib/TimeZoneProvider", () => ({ useTimeZone: () => MOCK_TIMEZONE }));
jest.mock("@/hooks/useMentions", () => ({
  useMentions: () => ({
    mentionState: { isActive: false, query: "", filteredThreads: [], selectedIndex: 0 },
    selectNext: jest.fn(),
    selectPrevious: jest.fn(),
    selectThread: jest.fn(),
    dismissMentions: jest.fn()
  })
}));
jest.mock("@/hooks/useUserProfiles", () => ({ useUserProfile: () => ({ id: "priv-1", name: "Ada Lovelace" }) }));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => MOCK_CLASS_PROFILES,
  useIsGraderOrInstructor: () => false,
  useIsStudent: () => true,
  useIsReadOnly: () => false
}));
jest.mock("@/hooks/useCourseFeatures", () => ({ useFeatureEnabled: () => false }));
jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => MOCK_COURSE_CONTROLLER,
  useAllStudentProfiles: () => MOCK_STUDENT_PROFILES,
  useAssignmentGroupWithMembers: () => undefined
}));
jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  useHelpQueues: () => mockHelpQueues,
  useHelpRequests: () => MOCK_EMPTY_ARRAY,
  useHelpRequestStudents: () => MOCK_EMPTY_ARRAY,
  useHelpRequestTemplates: () => MOCK_EMPTY_ARRAY,
  useActiveHelpQueueAssignments: () => mockActiveAssignments,
  useOfficeHoursController: () => mockOfficeHoursController
}));
jest.mock("@refinedev/core", () => ({ useList: () => MOCK_USE_LIST_RESULT }));
jest.mock("@refinedev/react-hook-form", () => ({
  useForm: (opts: Parameters<typeof useReactHookForm>[0]) => ({
    ...useReactHookForm(opts),
    refineCore: { query: MOCK_REFINE_QUERY }
  })
}));

function renderForm() {
  return render(
    <ChakraProvider value={system}>
      <HelpRequestForm />
    </ChakraProvider>
  );
}

/** Let the async defaultValues (help_queue = 7) and effects settle. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("new help request form staffing readiness (#1000)", () => {
  beforeEach(() => {
    mockHelpQueues = [{ id: 7, name: "General OH", description: "Main queue", available: true, is_demo: false }];
    mockActiveAssignments = [];
    mockOfficeHoursController = { helpQueues: fakeController(), helpQueueAssignments: fakeController() };
  });

  it("shows a checking hint, not the unstaffed error, while assignments are loading", async () => {
    // Queues are loaded; assignments are not. This is the window that used to produce the error.
    mockOfficeHoursController.helpQueues.resolve();
    renderForm();
    await settle();

    expect(screen.queryByText(UNSTAFFED)).not.toBeInTheDocument();
    expect(screen.getByText(CHECKING)).toBeInTheDocument();
  });

  it("clears the checking hint without an error once a staffed queue's assignments load", async () => {
    mockOfficeHoursController.helpQueues.resolve();
    const { rerender } = renderForm();
    await settle();
    expect(screen.getByText(CHECKING)).toBeInTheDocument();

    // The assignment rows reach the list hook before readyPromise resolves, as in TableController.
    mockActiveAssignments = [{ id: 1, help_queue_id: 7, is_active: true }];
    await act(async () => {
      mockOfficeHoursController.helpQueueAssignments.resolve();
      rerender(
        <ChakraProvider value={system}>
          <HelpRequestForm />
        </ChakraProvider>
      );
    });
    await settle();

    expect(screen.queryByText(CHECKING)).not.toBeInTheDocument();
    expect(screen.queryByText(UNSTAFFED)).not.toBeInTheDocument();
  });

  it("still flags a genuinely unstaffed queue once staffing has loaded", async () => {
    mockOfficeHoursController.helpQueues.resolve();
    renderForm();
    await settle();
    expect(screen.queryByText(UNSTAFFED)).not.toBeInTheDocument();

    await act(async () => {
      mockOfficeHoursController.helpQueueAssignments.resolve();
    });
    await waitFor(() => expect(screen.getByText(UNSTAFFED)).toBeInTheDocument());
    expect(screen.queryByText(CHECKING)).not.toBeInTheDocument();
  });

  it("flags an unstaffed queue immediately when staffing is already loaded at mount", async () => {
    mockOfficeHoursController.helpQueues.resolve();
    mockOfficeHoursController.helpQueueAssignments.resolve();
    mockActiveAssignments = [{ id: 1, help_queue_id: 99, is_active: true }];
    renderForm();
    await waitFor(() => expect(screen.getByText(UNSTAFFED)).toBeInTheDocument());
  });

  it("does not wait on staffing for a demo queue", async () => {
    mockHelpQueues = [{ id: 7, name: "Demo", description: "Try it", available: true, is_demo: true }];
    mockOfficeHoursController.helpQueues.resolve();
    renderForm();
    await settle();
    expect(screen.queryByText(CHECKING)).not.toBeInTheDocument();
    expect(screen.queryByText(UNSTAFFED)).not.toBeInTheDocument();
  });

  it("says staffing could not be checked, rather than unstaffed, when the assignments load fails", async () => {
    mockOfficeHoursController.helpQueues.resolve();
    renderForm();
    await act(async () => {
      mockOfficeHoursController.helpQueueAssignments.reject(new Error("network down"));
    });
    await waitFor(() =>
      expect(
        screen.getByText("Couldn't check whether this queue is staffed. Refresh the page to try again.")
      ).toBeInTheDocument()
    );
    expect(screen.queryByText(UNSTAFFED)).not.toBeInTheDocument();
  });
});
