/**
 * Completing an assigned rubric part leaves the rubric sidebar restricted to that part, so staff
 * who revisit the assignment must still be able to leave it for the full rubric (#1486 review).
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import SubmissionReviewToolbar from "@/components/ui/submission-review-toolbar";

const mockState = {
  isStudent: false,
  ignore: false,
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
  useMyReviewAssignments: () => mockNoReviews,
  useReviewAssignment: (id?: number) => (id === 5 ? mockReviewAssignment : undefined),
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
  useSubmissionReview: () => undefined,
  useWritableSubmissionReviews: () => [mockActiveReview]
}));
jest.mock("@/hooks/useSubmissionReview", () => ({
  useActiveReviewAssignmentId: () => 5,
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
    expect(screen.getByText(/Grading completed on/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "View + Grade Full Rubric" })).toBeNull();
  });
});
