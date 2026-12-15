/**
 * Completing an assigned rubric part leaves the rubric sidebar restricted to that part, so staff
 * who revisit the assignment must still be able to leave it for the full rubric (#1486 review).
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import SubmissionReviewToolbar from "@/components/ui/submission-review-toolbar";
import { ignoreAssignedReviewParams } from "@/lib/ignoreAssignedReviewParams";

const mockState = {
  isStudent: false,
  ignore: false,
  activeReviewAssignmentId: 5 as number | undefined,
  writableReviews: [{ id: 11, rubric_id: 9 }] as { id: number; rubric_id: number }[],
  myReviewAssignments: [] as { id: number; rubric_id: number; submission_review_id: number }[],
  submissionReviews: [] as { id: number; completed_at: string | null; completed_by: string | null }[],
  setIgnore: jest.fn((value: boolean) => {
    mockState.ignore = value;
  })
};
const mockReviewAssignment = {
  id: 5,
  rubric_id: 9,
  submission_review_id: 11,
  completed_at: "2026-12-01T12:00:00Z",
  completed_by: "grader-profile",
  due_date: "2026-12-02T12:00:00Z"
};
const mockParts = [{ rubric_part_id: 1 }];
const mockRubric = { id: 9, name: "Grading", rubric_parts: [{ id: 1, name: "Part 1" }] };
const mockActiveReview = { id: 11, rubric_id: 9 };
const mockSubmission = { id: 3 };
const mockNoReviews: never[] = [];

jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({}),
  useMyReviewAssignments: () => mockState.myReviewAssignments,
  useReviewAssignment: (id?: number) =>
    id === 5 ? mockReviewAssignment : mockState.myReviewAssignments.find((ra) => ra.id === id),
  useReviewAssignmentRubricParts: () => mockParts,
  useRubricById: () => mockRubric,
  useRubricChecksByRubric: () => mockNoReviews,
  useRubricCriteriaByRubric: () => mockNoReviews,
  useRubricParts: () => mockNoReviews,
  useRubrics: () => [mockRubric],
  useRubricWithParts: () => mockRubric
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({}),
  useIsGraderOrInstructor: () => !mockState.isStudent,
  useIsStudent: () => mockState.isStudent
}));
jest.mock("@/hooks/useCourseController", () => ({
  useAssignmentGroupWithMembersLoadState: () => ({})
}));
jest.mock("@/hooks/useSubmission", () => ({
  useAllCommentsForReview: () => mockNoReviews,
  useSubmission: () => mockSubmission,
  useSubmissionController: () => ({}),
  useSubmissionReview: (id?: number) => mockState.submissionReviews.find((r) => r.id === id),
  useSubmissionReviews: () => mockState.submissionReviews,
  useWritableSubmissionReviews: () => mockState.writableReviews
}));
jest.mock("@/hooks/useSubmissionReview", () => ({
  useActiveReviewAssignmentId: () => mockState.activeReviewAssignmentId,
  useActiveSubmissionReview: () => mockActiveReview,
  useActiveSubmissionReviewId: () => 11,
  useIgnoreAssignedReview: () => mockState.ignore,
  useMissingRubricChecksForActiveReview: () => ({}),
  useSetActiveReviewAssignmentId: () => jest.fn(),
  useSetActiveSubmissionReviewId: () => jest.fn(),
  useSetIgnoreAssignedReview: () => mockState.setIgnore
}));
jest.mock("@/hooks/useNextIncompleteReview", () => ({ useSubmissionNavigation: () => ({}) }));
jest.mock("@/components/TimeZoneAwareDate", () => ({ TimeZoneAwareDate: () => <span>a date</span> }));
jest.mock("@/components/ui/person-name", () => ({ __esModule: true, default: () => <span>A Grader</span> }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

function renderToolbar() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <SubmissionReviewToolbar />
    </ChakraProvider>
  );
}

beforeEach(() => {
  mockState.isStudent = false;
  mockState.ignore = false;
  mockState.activeReviewAssignmentId = 5;
  mockState.writableReviews = [mockActiveReview];
  mockState.myReviewAssignments = [];
  mockState.submissionReviews = [];
  mockState.setIgnore.mockClear();
});

describe("SubmissionReviewToolbar on a completed part assignment", () => {
  it("keeps Full Rubric for staff beside the completion line", () => {
    renderToolbar();
    expect(screen.getByText(/review was completed on/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View + Grade Full Rubric" }));
    expect(mockState.setIgnore).toHaveBeenCalledWith(true);
  });

  it("lets staff viewing the full rubric return to the assigned parts", () => {
    mockState.ignore = true;
    renderToolbar();
    expect(screen.getByText("Viewing the full rubric.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Return to Assigned Review" }));
    expect(mockState.setIgnore).toHaveBeenCalledWith(false);
  });

  it("shows a student only the completion line", () => {
    mockState.isStudent = true;
    renderToolbar();
    expect(screen.getByTestId("completed-review-chip").textContent).toMatch(/Grading completed on a date by A Grader/);
    expect(screen.queryByRole("button", { name: "View + Grade Full Rubric" })).toBeNull();
  });
});

describe("SubmissionReviewToolbar without review_assignment_id in the URL (#1486 R5)", () => {
  beforeEach(() => {
    // A student back on their submission after completing the self-review: no active assignment,
    // and the completed self-review is no longer writable, so there is no picker.
    mockState.isStudent = true;
    mockState.activeReviewAssignmentId = undefined;
    mockState.writableReviews = [];
  });

  it("still shows the completed self-review", () => {
    mockState.myReviewAssignments = [{ id: 21, rubric_id: 9, submission_review_id: 31 }];
    mockState.submissionReviews = [{ id: 31, completed_at: "2026-12-01T12:00:00Z", completed_by: "student-profile" }];
    renderToolbar();
    expect(screen.getByTestId("submission-review-controls")).toBeTruthy();
    expect(screen.getByTestId("completed-review-chip").textContent).toMatch(/Grading completed on a date by A Grader/);
  });

  it("renders nothing when there is no completed review to show", () => {
    mockState.myReviewAssignments = [{ id: 21, rubric_id: 9, submission_review_id: 31 }];
    mockState.submissionReviews = [{ id: 31, completed_at: null, completed_by: null }];
    renderToolbar();
    expect(screen.queryByTestId("submission-review-controls")).toBeNull();
  });
});

describe("ignoreAssignedReviewParams: the Full Rubric round trip in the URL", () => {
  const myAssignedReviews = [
    { id: 4, completed_at: null },
    { id: 5, completed_at: "2026-12-01T12:00:00Z" }
  ];

  it("returns to the completed assignment the grader picked, not another incomplete one", () => {
    const start = new URLSearchParams("review_assignment_id=5&tab=files");
    const full = ignoreAssignedReviewParams(start, true, { activeReviewAssignmentId: 5, myAssignedReviews });
    expect(full.get("ignore_review")).toBe("true");
    expect(full.get("review_assignment_id")).toBeNull();
    expect(full.get("tab")).toBe("files");

    const back = ignoreAssignedReviewParams(full, false, { activeReviewAssignmentId: undefined, myAssignedReviews });
    expect(back.get("review_assignment_id")).toBe("5");
    expect(back.get("ignore_review")).toBeNull();
    expect(back.get("return_review_assignment_id")).toBeNull();
    expect(back.get("tab")).toBe("files");
  });

  it("falls back to an incomplete assignment when the remembered one is gone or missing", () => {
    const stale = new URLSearchParams("ignore_review=true&return_review_assignment_id=99&selected_review_id=7");
    const back = ignoreAssignedReviewParams(stale, false, { activeReviewAssignmentId: undefined, myAssignedReviews });
    expect(back.get("review_assignment_id")).toBe("4");
    expect(back.get("selected_review_id")).toBeNull();

    const none = ignoreAssignedReviewParams(new URLSearchParams("ignore_review=true"), false, {
      activeReviewAssignmentId: undefined,
      myAssignedReviews: [{ id: 5, completed_at: "2026-12-01T12:00:00Z" }]
    });
    expect(none.get("review_assignment_id")).toBeNull();
    expect(none.get("ignore_review")).toBeNull();
  });

  it("keeps the assigned review selected when two writable reviews exist", () => {
    // Review 30 is the grading review; 31 is an assigned code walk. Both are writable.
    const assigned = [
      { id: 8, completed_at: null, submission_review_id: 30 },
      { id: 9, completed_at: null, submission_review_id: 31 }
    ];
    const start = new URLSearchParams("review_assignment_id=9");
    const full = ignoreAssignedReviewParams(start, true, { activeReviewAssignmentId: 9, myAssignedReviews: assigned });
    expect(full.get("review_assignment_id")).toBeNull();
    expect(full.get("selected_review_id")).toBe("31");
    expect(full.get("return_review_assignment_id")).toBe("9");

    const back = ignoreAssignedReviewParams(full, false, {
      activeReviewAssignmentId: undefined,
      myAssignedReviews: assigned
    });
    expect(back.get("review_assignment_id")).toBe("9");
    expect(back.get("selected_review_id")).toBeNull();
  });
});
