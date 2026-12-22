import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import {
  classifySubmissionActivationBroadcast,
  SUBMISSION_HEADER_SELECT,
  SUBMISSION_SWITCHER_SELECT,
  SubmissionSwitcher,
  submissionStatusChips,
  useSubmissionHistory
} from "@/components/submissions/submission-switcher";
import { SubmissionSelector } from "@/components/ui/assignment-grading-toolbar";
import type { BroadcastMessage } from "@/lib/TableController";
import type { SubmissionWithGraderResultsAndFiles } from "@/utils/supabase/DatabaseTypes";

const BLOCK = "[data-report-block]";

const mockUseList = jest.fn();
const mockInvalidate = jest.fn();
const mockPush = jest.fn();
const mockUseParams = jest.fn();
const mockUseGroupedSubmissionOptions = jest.fn();
const mockUseSubmissionMaybe = jest.fn();
const mockUseUserProfile = jest.fn();
const mockUseAssignmentGroup = jest.fn();

type SubHandler = (message: BroadcastMessage) => void;
let submissionsBroadcastHandler: SubHandler | null = null;
const mockSubscribe = jest.fn((filter: { table: string }, handler: SubHandler) => {
  if (filter.table === "submissions") {
    submissionsBroadcastHandler = handler;
  }
  return jest.fn();
});
const mockSubscribeToTableForSubmission = jest.fn(() => jest.fn());

jest.mock("@refinedev/core", () => ({
  useList: (...args: unknown[]) => mockUseList(...args),
  useInvalidate: () => mockInvalidate
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useParams: () => mockUseParams()
}));

jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => ({
    classRealTimeController: {
      subscribe: mockSubscribe,
      subscribeToTableForSubmission: mockSubscribeToTableForSubmission
    }
  }),
  useCourse: () => ({ time_zone: "UTC" }),
  useAssignmentDueDate: () => ({ dueDate: null })
}));

jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({ assignment: { id: 10, repo_mode: "git", total_points: 100 } }),
  useAssignmentGroup: (...args: unknown[]) => mockUseAssignmentGroup(...args),
  useMyReviewAssignments: () => []
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ isReadOnly: false }),
  useIsGraderOrInstructor: () => false
}));

jest.mock("@/hooks/useSubmission", () => ({
  useSubmissionMaybe: () => mockUseSubmissionMaybe()
}));

jest.mock("@/hooks/useUserProfiles", () => ({
  useUserProfile: (...args: unknown[]) => mockUseUserProfile(...args)
}));

jest.mock("@/hooks/useNextIncompleteReview", () => ({
  useGroupedSubmissionOptions: () => mockUseGroupedSubmissionOptions(),
  useMyReviewSubmissionOptions: () => [],
  useSubmissionNavigation: () => ({ previousUrl: null, nextUrl: null, urlFor: (id: number) => `/s/${id}` })
}));

jest.mock("@/components/ui/navigation-progress", () => ({
  useNavigationProgress: () => ({ startNavigation: jest.fn() })
}));

jest.mock("@/app/course/[course_id]/assignments/[assignment_id]/submissions/submission-author-names", () => ({
  __esModule: true,
  default: ({ submission_id }: { submission_id: number }) => <span>Author {submission_id}</span>
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { create: jest.fn() }
}));

jest.mock("@/lib/edgeFunctions", () => ({
  activateSubmission: jest.fn()
}));

jest.mock("@/utils/supabase/client", () => ({
  createClient: jest.fn()
}));

const baseSubmission = {
  id: 5,
  class_id: 3,
  assignment_id: 10,
  ordinal: 2,
  is_active: false,
  is_not_graded: false,
  profile_id: "student-1",
  assignment_group_id: null,
  created_at: "2026-12-01T12:00:00Z"
} as unknown as SubmissionWithGraderResultsAndFiles;

beforeAll(() => {
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  jest.clearAllMocks();
  submissionsBroadcastHandler = null;
  mockUseList.mockReturnValue({ data: { data: [] }, isLoading: false });
  mockUseParams.mockReturnValue({});
  mockUseGroupedSubmissionOptions.mockReturnValue([]);
  mockUseSubmissionMaybe.mockReturnValue(undefined);
  mockUseUserProfile.mockReturnValue(undefined);
  mockUseAssignmentGroup.mockReturnValue(undefined);
});

describe("submission header & switcher query projections (#1486 R4 #2)", () => {
  it("uses narrow projections that exclude wildcards and lint_output, and omits grader_results from header loads", () => {
    expect(SUBMISSION_HEADER_SELECT).not.toContain("*");
    expect(SUBMISSION_HEADER_SELECT).not.toContain("lint_output");
    expect(SUBMISSION_HEADER_SELECT).not.toContain("errors");
    expect(SUBMISSION_HEADER_SELECT).not.toContain("grader_results");

    expect(SUBMISSION_SWITCHER_SELECT).not.toContain("*");
    expect(SUBMISSION_SWITCHER_SELECT).not.toContain("lint_output");
  });

  it("queries only the viewed and active submission on page load with the narrow header select", () => {
    function Probe() {
      useSubmissionHistory(baseSubmission);
      return null;
    }

    render(<Probe />);

    expect(mockUseList).toHaveBeenCalledTimes(1);
    const call = mockUseList.mock.calls[0][0];
    expect(call.meta.select).toBe(SUBMISSION_HEADER_SELECT);
    expect(call.pagination.pageSize).toBeLessThanOrEqual(10);
    expect(call.filters).toEqual(
      expect.arrayContaining([
        { field: "assignment_id", operator: "eq", value: 10 },
        { field: "profile_id", operator: "eq", value: "student-1" },
        {
          operator: "or",
          value: [
            { field: "id", operator: "eq", value: 5 },
            { field: "is_active", operator: "eq", value: true }
          ]
        }
      ])
    );
  });

  it("defers the full history query until the switcher popover opens, and keeps autograder scores under ReportBlock", async () => {
    mockUseList.mockReturnValue({
      data: {
        data: [
          {
            id: 5,
            class_id: 3,
            assignment_id: 10,
            ordinal: 2,
            is_active: true,
            is_not_graded: false,
            created_at: "2026-12-01T12:00:00Z",
            grader_results: { score: 8, max_score: 10, errors: null },
            submission_reviews: null
          },
          {
            id: 4,
            class_id: 3,
            assignment_id: 10,
            ordinal: 1,
            is_active: false,
            is_not_graded: false,
            created_at: "2026-12-01T10:00:00Z",
            grader_results: { score: 0, max_score: 10, errors: { user_visible_message: "failed" } },
            submission_reviews: null
          }
        ]
      },
      isLoading: false
    });

    const chipsFor = (sub: Parameters<typeof submissionStatusChips>[0]) =>
      submissionStatusChips(sub, {
        isStaff: false,
        hideUnreleased: false,
        scoreProfileId: "student-1",
        totalPoints: 100
      });

    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionSwitcher
          submission={baseSubmission}
          hasNewSubmission={false}
          chipsFor={chipsFor}
          graderInterface={false}
        />
      </ChakraProvider>
    );

    // Closed: full submission history query must not fire on initial page load.
    expect(mockUseList).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("submission-switcher"));

    const scoreText = await waitFor(() => screen.getByText("Autograder 8/10"));
    expect(scoreText.closest(BLOCK)).not.toBeNull();
    expect(screen.getByText("Autograder error").closest(BLOCK)).not.toBeNull();
    expect(mockUseList).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: "submissions",
        meta: { select: SUBMISSION_SWITCHER_SELECT }
      })
    );
  });
});

describe("submission activation realtime refresh (#1486 R4 #3)", () => {
  const viewedIndividual = { id: 5, assignment_id: 10, profile_id: "student-1", assignment_group_id: null };
  const viewedGroup = { id: 7, assignment_id: 10, profile_id: null, assignment_group_id: 42 };

  const msg = (operation: BroadcastMessage["operation"], data: Record<string, unknown>): BroadcastMessage =>
    ({ operation, data }) as unknown as BroadcastMessage;

  it("classifies activating the viewed submission as refresh (without New badge) and another submission as refresh_and_notify", () => {
    expect(
      classifySubmissionActivationBroadcast(
        msg("UPDATE", {
          id: 5,
          assignment_id: 10,
          profile_id: "student-1",
          assignment_group_id: null,
          is_active: true
        }),
        viewedIndividual
      )
    ).toBe("refresh");

    expect(
      classifySubmissionActivationBroadcast(
        msg("UPDATE", { id: 7, assignment_id: 10, profile_id: null, assignment_group_id: 42, is_active: true }),
        viewedGroup
      )
    ).toBe("refresh");

    expect(
      classifySubmissionActivationBroadcast(
        msg("INSERT", {
          id: 6,
          assignment_id: 10,
          profile_id: "student-1",
          assignment_group_id: null,
          is_active: true
        }),
        viewedIndividual
      )
    ).toBe("refresh_and_notify");

    expect(
      classifySubmissionActivationBroadcast(
        msg("UPDATE", {
          id: 5,
          assignment_id: 10,
          profile_id: "student-1",
          assignment_group_id: null,
          is_active: false
        }),
        viewedIndividual
      )
    ).toBe("ignore");

    expect(
      classifySubmissionActivationBroadcast(
        msg("UPDATE", { id: 8, assignment_id: 10, profile_id: "other", assignment_group_id: null, is_active: true }),
        viewedIndividual
      )
    ).toBe("ignore");
  });

  it("invalidates history when the viewed submission becomes active, while restricting the New badge to other submissions", () => {
    let latestHasNew = false;
    function Probe() {
      const { hasNewSubmission } = useSubmissionHistory(baseSubmission);
      latestHasNew = hasNewSubmission;
      return <span data-testid="has-new">{String(hasNewSubmission)}</span>;
    }

    render(<Probe />);
    expect(submissionsBroadcastHandler).not.toBeNull();

    // Activating the currently viewed submission must invalidate history without setting the New badge.
    act(() => {
      submissionsBroadcastHandler!(
        msg("UPDATE", { id: 5, assignment_id: 10, profile_id: "student-1", assignment_group_id: null, is_active: true })
      );
    });
    expect(mockInvalidate).toHaveBeenCalledWith({ resource: "submissions", invalidates: ["list"] });
    expect(latestHasNew).toBe(false);

    mockInvalidate.mockClear();

    // Activating another submission must invalidate history AND set the New badge.
    act(() => {
      submissionsBroadcastHandler!(
        msg("INSERT", { id: 6, assignment_id: 10, profile_id: "student-1", assignment_group_id: null, is_active: true })
      );
    });
    expect(mockInvalidate).toHaveBeenCalledWith({ resource: "submissions", invalidates: ["list"] });
    expect(latestHasNew).toBe(true);

    mockInvalidate.mockClear();

    // Re-activating the viewed submission refreshes and clears the stale New badge.
    act(() => {
      submissionsBroadcastHandler!(
        msg("UPDATE", { id: 5, assignment_id: 10, profile_id: "student-1", assignment_group_id: null, is_active: true })
      );
    });
    expect(mockInvalidate).toHaveBeenCalledWith({ resource: "submissions", invalidates: ["list"] });
    expect(latestHasNew).toBe(false);
  });
});

describe("SubmissionSelector empty-list author fallback (#1486 R4 #4)", () => {
  it("renders the viewed individual author when there are no active submissions", () => {
    mockUseParams.mockReturnValue({ submissions_id: "5" });
    mockUseGroupedSubmissionOptions.mockReturnValue([]);
    mockUseSubmissionMaybe.mockReturnValue({ id: 5, profile_id: "student-1", assignment_group_id: null });
    mockUseUserProfile.mockReturnValue({ name: "Ada Lovelace" });

    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionSelector />
      </ChakraProvider>
    );

    expect(screen.getByText("Ada Lovelace")).toBeTruthy();
    expect(screen.queryByText("No submissions available")).toBeNull();
  });

  it("renders the viewed group author under ReportBlock when there are no active submissions", () => {
    mockUseParams.mockReturnValue({ submissions_id: "7" });
    mockUseGroupedSubmissionOptions.mockReturnValue([]);
    mockUseSubmissionMaybe.mockReturnValue({ id: 7, profile_id: null, assignment_group_id: 42 });
    mockUseAssignmentGroup.mockReturnValue({ id: 42, name: "Team Rocket" });

    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionSelector />
      </ChakraProvider>
    );

    const groupText = screen.getByText("Team Rocket");
    expect(groupText.closest(BLOCK)).not.toBeNull();
    expect(screen.queryByText("No submissions available")).toBeNull();
  });

  it("still renders 'No submissions available' when there is no viewed submission and no active submissions", () => {
    mockUseParams.mockReturnValue({});
    mockUseGroupedSubmissionOptions.mockReturnValue([]);

    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionSelector />
      </ChakraProvider>
    );

    expect(screen.getByText("No submissions available")).toBeTruthy();
  });
});
