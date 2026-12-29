/**
 * #985: a student opening `/files#regrade-request-<id>` with an incomplete self-review assignment has
 * that review auto-selected by SubmissionReviewProvider, which rewrites the URL with `router.replace`.
 * The rewrite must keep the `#regrade-request-<id>` fragment so the rubric can still scroll to it.
 */
import React from "react";
import { render } from "@testing-library/react";

const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockPathname = "/course/7/assignments/42/submissions/99/files";
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockSearch)
}));

const mockAssignedReviews = [{ id: 12, rubric_id: 5, submission_review_id: 300, completed_at: null }];
jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({
    isReady: true,
    assignment: { grading_rubric_id: 1, self_review_rubric_id: 5 }
  }),
  useMyReviewAssignments: () => mockAssignedReviews,
  useReviewAssignment: () => undefined,
  useRubricChecksByRubric: () => [],
  useRubricCriteriaByRubric: () => [],
  useRubricById: () => undefined,
  useRubricParts: () => [],
  useRubrics: () => []
}));

jest.mock("@/hooks/useSubmission", () => ({
  useAllCommentsForReview: () => [],
  useSubmission: () => ({ id: 99, grading_review_id: 200, assignment_group_id: null }),
  useSubmissionReviewOrGradingReview: () => undefined,
  useSubmissionReviews: () => [],
  useWritableSubmissionReviews: () => []
}));

jest.mock("@/components/ui/navigation-progress", () => ({
  useNavigationProgress: () => ({ startNavigation: jest.fn() })
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useCapabilityOnceLoaded: () => true,
  useIsGraderOrInstructor: () => false
}));

jest.mock("@/hooks/useCourseController", () => ({
  useAssignmentGroupWithMembersLoadState: () => ({ group: undefined, loaded: true })
}));

import { SubmissionReviewProvider } from "@/hooks/useSubmissionReview";

describe("SubmissionReviewProvider review auto-selection", () => {
  beforeEach(() => {
    mockReplace.mockClear();
    mockSearch = "";
  });

  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("keeps the #regrade-request fragment when adding review_assignment_id to the URL", () => {
    window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);
    render(
      <SubmissionReviewProvider>
        <div />
      </SubmissionReviewProvider>
    );
    expect(mockReplace).toHaveBeenCalledWith(`${mockPathname}?review_assignment_id=12#regrade-request-555`);
  });

  it("keeps existing query params alongside the fragment", () => {
    mockSearch = "foo=bar";
    window.history.replaceState(null, "", `${mockPathname}?foo=bar#regrade-request-555`);
    render(
      <SubmissionReviewProvider>
        <div />
      </SubmissionReviewProvider>
    );
    expect(mockReplace).toHaveBeenCalledWith(`${mockPathname}?foo=bar&review_assignment_id=12#regrade-request-555`);
  });

  it("adds no fragment when the URL has none", () => {
    window.history.replaceState(null, "", mockPathname);
    render(
      <SubmissionReviewProvider>
        <div />
      </SubmissionReviewProvider>
    );
    expect(mockReplace).toHaveBeenCalledWith(`${mockPathname}?review_assignment_id=12`);
  });
});
