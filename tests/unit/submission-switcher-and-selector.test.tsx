import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import {
  classifySubmissionActivationBroadcast,
  ownerGroupMembershipAllowsActivation,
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

let mockIsGraderOrInstructor = false;
let mockCanGradeSubmissions = false;

jest.mock("@/hooks/useClassProfiles", () => ({
  useCapability: (name: string) => name === "grade_submissions" && mockCanGradeSubmissions,
  useClassProfiles: () => ({ isReadOnly: false }),
  useIsGraderOrInstructor: () => mockIsGraderOrInstructor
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

type MembershipResult = { data: Array<{ id: number }> | null; error: { message: string } | null };
const mockOwnerGroupMemberships = jest.fn(
  async (): Promise<MembershipResult> => ({ data: [] as Array<{ id: number }>, error: null })
);

jest.mock("@/utils/supabase/client", () => ({
  createClient: jest.fn(() => ({
    from: (table: string) => {
      if (table === "assignment_groups_members") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          limit: () => mockOwnerGroupMemberships()
        };
        return builder;
      }
      throw new Error(`Unexpected supabase table in test: ${table}`);
    }
  }))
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
    // Columns the "Make active" gates read.
    for (const column of [
      "ingestion_pending",
      "submitted_via",
      "run_number",
      "workflow_run_error",
      "submission_files"
    ]) {
      expect(SUBMISSION_SWITCHER_SELECT).toContain(column);
    }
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

describe("submission switcher 'Make active' gates (submission ingestion)", () => {
  const row = (overrides: Record<string, unknown>) => ({
    class_id: 3,
    assignment_id: 10,
    is_active: false,
    is_not_graded: false,
    ingestion_pending: false,
    submitted_via: "git",
    run_number: 7,
    created_at: "2026-12-01T10:00:00Z",
    grader_results: null,
    submission_reviews: null,
    workflow_run_error: [],
    submission_files: [{ id: 31 }, { id: 32 }, { id: 33 }],
    ...overrides
  });

  const chipsFor = (sub: Parameters<typeof submissionStatusChips>[0]) =>
    submissionStatusChips(sub, {
      isStaff: mockIsGraderOrInstructor,
      hideUnreleased: false,
      scoreProfileId: "student-1",
      totalPoints: 100
    });

  const renderOpenSwitcher = async () => {
    const view = render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionSwitcher
          submission={baseSubmission}
          hasNewSubmission={false}
          chipsFor={chipsFor}
          graderInterface={mockIsGraderOrInstructor}
        />
      </ChakraProvider>
    );
    fireEvent.click(screen.getByTestId("submission-switcher"));
    await waitFor(() => screen.getByText("#1"));
    return view;
  };

  afterEach(() => {
    mockIsGraderOrInstructor = false;
    mockCanGradeSubmissions = false;
  });

  it("offers 'Make active' only on complete, gradable rows: not while ingesting, not on rejected pushes or fileless uploads", async () => {
    mockUseList.mockReturnValue({
      data: {
        data: [
          row({ id: 9, ordinal: 6, is_active: true }),
          row({ id: 8, ordinal: 5, ingestion_pending: true }),
          row({ id: 7, ordinal: 4, run_number: 0, workflow_run_error: [{ id: "wre-1" }] }),
          row({ id: 6, ordinal: 3, submitted_via: "upload", run_number: 0, submission_files: [] }),
          row({
            id: 5,
            ordinal: 2,
            submitted_via: "upload",
            run_number: 0,
            submission_files: [{ id: 51 }, { id: 52 }]
          }),
          row({ id: 4, ordinal: 1 })
        ]
      },
      isLoading: false
    });

    await renderOpenSwitcher();
    await waitFor(() => expect(screen.getByRole("button", { name: "Make submission #1 active" })).toBeTruthy());

    expect(screen.getByRole("button", { name: "Make submission #2 active" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Make submission #3 active" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Make submission #4 active" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Make submission #5 active" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Make submission #6 active" })).toBeNull();
  });

  it("hides 'Make active' from the student on an individual submission once they have joined an assignment group", async () => {
    mockUseList.mockReturnValue({
      data: { data: [row({ id: 5, ordinal: 2, is_active: true }), row({ id: 4, ordinal: 1 })] },
      isLoading: false
    });
    mockOwnerGroupMemberships.mockResolvedValueOnce({ data: [{ id: 77 }], error: null });

    await renderOpenSwitcher();
    await waitFor(() => expect(mockOwnerGroupMemberships).toHaveBeenCalledTimes(1));

    expect(screen.queryByRole("button", { name: "Make submission #1 active" })).toBeNull();
    expect(screen.queryByText(/Could not check group membership/)).toBeNull();
  });

  it("hides it from staff without grade_submissions too", async () => {
    mockIsGraderOrInstructor = true;
    mockUseList.mockReturnValue({
      data: { data: [row({ id: 5, ordinal: 2, is_active: true }), row({ id: 4, ordinal: 1 })] },
      isLoading: false
    });
    mockOwnerGroupMemberships.mockResolvedValueOnce({ data: [{ id: 77 }], error: null });

    await renderOpenSwitcher();
    await waitFor(() => expect(mockOwnerGroupMemberships).toHaveBeenCalledTimes(1));

    expect(screen.queryByRole("button", { name: "Make submission #1 active" })).toBeNull();
  });

  it("offers it to staff who can grade, without checking group membership (submission_set_active lets them)", async () => {
    mockIsGraderOrInstructor = true;
    mockCanGradeSubmissions = true;
    mockUseList.mockReturnValue({
      data: { data: [row({ id: 5, ordinal: 2, is_active: true }), row({ id: 4, ordinal: 1 })] },
      isLoading: false
    });

    await renderOpenSwitcher();

    await waitFor(() => expect(screen.getByRole("button", { name: "Make submission #1 active" })).toBeTruthy());
    expect(mockOwnerGroupMemberships).not.toHaveBeenCalled();
  });

  it("ownerGroupMembershipAllowsActivation: only a known non-member, unless staff can override", () => {
    expect(ownerGroupMembershipAllowsActivation("not_needed")).toBe(true);
    expect(ownerGroupMembershipAllowsActivation("not_in_group")).toBe(true);
    expect(ownerGroupMembershipAllowsActivation("in_group")).toBe(false);
    expect(ownerGroupMembershipAllowsActivation("checking")).toBe(false);
    expect(ownerGroupMembershipAllowsActivation("error")).toBe(false);
    expect(ownerGroupMembershipAllowsActivation("in_group", { staffOverride: true })).toBe(true);
    expect(ownerGroupMembershipAllowsActivation("checking", { staffOverride: true })).toBe(true);
    expect(ownerGroupMembershipAllowsActivation("in_group", { staffOverride: false })).toBe(false);
  });

  it("explains a failed group membership check and offers a retry instead of silently hiding 'Make active'", async () => {
    mockIsGraderOrInstructor = true;
    mockUseList.mockReturnValue({
      data: { data: [row({ id: 5, ordinal: 2, is_active: true }), row({ id: 4, ordinal: 1 })] },
      isLoading: false
    });
    mockOwnerGroupMemberships.mockResolvedValueOnce({ data: null, error: { message: "network down" } });

    await renderOpenSwitcher();
    await waitFor(() => screen.getByText(/Could not check group membership/));
    expect(screen.queryByRole("button", { name: "Make submission #1 active" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Make submission #1 active" })).toBeTruthy());
    expect(mockOwnerGroupMemberships).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Could not check group membership/)).toBeNull();
  });

  it("skips the group membership check for group submissions", async () => {
    mockUseList.mockReturnValue({
      data: { data: [row({ id: 7, ordinal: 2, is_active: true }), row({ id: 6, ordinal: 1 })] },
      isLoading: false
    });

    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionSwitcher
          submission={
            {
              ...baseSubmission,
              id: 7,
              profile_id: null,
              assignment_group_id: 42
            } as SubmissionWithGraderResultsAndFiles
          }
          hasNewSubmission={false}
          chipsFor={chipsFor}
          graderInterface={false}
        />
      </ChakraProvider>
    );
    fireEvent.click(screen.getByTestId("submission-switcher"));

    await waitFor(() => expect(screen.getByRole("button", { name: "Make submission #1 active" })).toBeTruthy());
    expect(mockOwnerGroupMemberships).not.toHaveBeenCalled();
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
