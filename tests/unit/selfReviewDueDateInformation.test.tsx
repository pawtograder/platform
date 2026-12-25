/**
 * The self-review deadline in the submission header must match the one the database schedules
 * (`check_assignment_deadlines_passed`): release_at + offset when set, otherwise the student's
 * effective due date, with their group's extensions, + offset (#1486 R5). Once the self-review
 * exists the header shows nothing, whether or not the rubrics have loaded.
 */
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import SelfReviewDueDateInformation, { selfReviewDeadline } from "@/components/ui/self-review-due-date-information";

const mockState = {
  settings: { enabled: true, allow_early: false, deadline_offset: 24, release_at: null as string | null },
  submission: { id: 3, assignment_group_id: 42 as number | null } as
    | { id: number; assignment_group_id: number | null }
    | undefined,
  myGroup: { id: 77 } as { id: number } | undefined,
  dueDateOptions: [] as unknown[],
  selfReviewRubricId: 9 as number | null,
  rubric: { id: 9 } as { id: number } | undefined,
  myReviewAssignments: [] as { id: number; rubric_id: number; submission_id: number }[]
};

jest.mock("@/app/course/[course_id]/assignments/[assignment_id]/finalizeSubmissionEarly", () => ({
  __esModule: true,
  default: () => <button>Finalize</button>
}));
jest.mock("@/components/TimeZoneAwareDate", () => ({
  TimeZoneAwareDate: ({ date }: { date: Date }) => <span data-testid="deadline">{date.toISOString()}</span>
}));
jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({
    assignment: {
      id: 1,
      due_date: "2026-12-01T12:00:00Z",
      minutes_due_after_lab: null,
      self_review_rubric_id: mockState.selfReviewRubricId
    }
  }),
  useMyReviewAssignments: () => mockState.myReviewAssignments,
  useRubric: () => mockState.rubric,
  useSelfReviewSettings: () => mockState.settings
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ private_profile_id: "student-1" }),
  useIsGraderOrInstructor: () => false
}));
jest.mock("@/hooks/useCourseController", () => ({
  useAssignmentGroupForUser: () => mockState.myGroup,
  useAssignmentDueDate: (_assignment: unknown, options: unknown) => {
    mockState.dueDateOptions.push(options);
    // A group extension of two days.
    return { dueDate: new Date("2026-12-03T12:00:00Z") };
  }
}));
jest.mock("@/hooks/useSubmission", () => ({
  useSubmissionMaybe: () => mockState.submission,
  useWritableSubmissionReviews: () => []
}));

beforeEach(() => {
  mockState.settings = { enabled: true, allow_early: false, deadline_offset: 24, release_at: null };
  mockState.submission = { id: 3, assignment_group_id: 42 };
  mockState.myGroup = { id: 77 };
  mockState.dueDateOptions = [];
  mockState.selfReviewRubricId = 9;
  mockState.rubric = { id: 9 };
  mockState.myReviewAssignments = [];
});

function renderInfo(variant: "full" | "compact") {
  return render(
    <ChakraProvider value={defaultSystem}>
      <SelfReviewDueDateInformation variant={variant} />
    </ChakraProvider>
  );
}

describe("selfReviewDeadline", () => {
  const effectiveDueDate = new Date("2026-12-03T12:00:00Z");

  it("adds the offset to release_at when set, ignoring the due date", () => {
    expect(
      selfReviewDeadline({ releaseAt: "2026-12-10T00:00:00Z", effectiveDueDate, deadlineOffsetHours: 48 }).toISOString()
    ).toBe("2026-12-12T00:00:00.000Z");
  });

  it("adds the offset to the effective due date otherwise", () => {
    expect(selfReviewDeadline({ releaseAt: null, effectiveDueDate, deadlineOffsetHours: 24 }).toISOString()).toBe(
      "2026-12-04T12:00:00.000Z"
    );
  });
});

describe("SelfReviewDueDateInformation", () => {
  it.each(["compact", "full"] as const)("uses the viewed submission's group in the %s variant", (variant) => {
    renderInfo(variant);
    expect(mockState.dueDateOptions.at(-1)).toEqual({ studentPrivateProfileId: "student-1", assignmentGroupId: 42 });
    expect(screen.getByTestId("deadline").textContent).toBe("2026-12-04T12:00:00.000Z");
  });

  it("falls back to the student's group outside a submission", () => {
    mockState.submission = undefined;
    renderInfo("full");
    expect(mockState.dueDateOptions.at(-1)).toEqual({ studentPrivateProfileId: "student-1", assignmentGroupId: 77 });
  });

  it("uses no group for an individual submission even if a group exists", () => {
    mockState.submission = { id: 3, assignment_group_id: null };
    renderInfo("compact");
    expect(mockState.dueDateOptions.at(-1)).toEqual({
      studentPrivateProfileId: "student-1",
      assignmentGroupId: undefined
    });
  });

  it.each(["compact", "full"] as const)("schedules from release_at in the %s variant", (variant) => {
    mockState.settings = { ...mockState.settings, release_at: "2026-12-10T00:00:00Z" };
    renderInfo(variant);
    expect(screen.getByTestId("deadline").textContent).toBe("2026-12-11T00:00:00.000Z");
    if (variant === "full") expect(screen.getByText(/after the self-review release time/)).toBeTruthy();
  });

  it.each(["compact", "full"] as const)(
    "shows nothing once the self-review exists, before the rubrics load (%s)",
    (variant) => {
      mockState.settings = { ...mockState.settings, allow_early: true };
      mockState.rubric = undefined;
      mockState.myReviewAssignments = [{ id: 5, rubric_id: 9, submission_id: 3 }];
      renderInfo(variant);
      expect(screen.queryByTestId("deadline")).toBeNull();
      expect(screen.queryByText("Finalize")).toBeNull();
    }
  );

  it("falls back to the loaded rubric when the assignment does not name one", () => {
    mockState.selfReviewRubricId = null;
    mockState.myReviewAssignments = [{ id: 5, rubric_id: 9, submission_id: 3 }];
    renderInfo("full");
    expect(screen.queryByTestId("deadline")).toBeNull();
  });

  it("ignores review assignments on other rubrics", () => {
    mockState.myReviewAssignments = [{ id: 6, rubric_id: 10, submission_id: 3 }];
    renderInfo("full");
    expect(screen.getByTestId("deadline").textContent).toBe("2026-12-04T12:00:00.000Z");
  });
});
