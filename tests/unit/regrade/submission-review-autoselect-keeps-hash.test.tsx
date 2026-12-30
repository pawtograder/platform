/**
 * #985:
 * - A student opening `/files#regrade-request-<id>` with an incomplete self-review assignment has
 *   that review auto-selected by SubmissionReviewProvider, which rewrites the URL with `router.replace`.
 *   The rewrite must keep the `#regrade-request-<id>` fragment so the rubric can still scroll to it.
 * - A grader opening a direct `/files#regrade-request-<id>` link while holding an incomplete
 *   part-scoped review assignment on other parts of the same rubric would otherwise have the target
 *   part filtered out by `rubric-sidebar`. SubmissionReviewProvider widens to Full Rubric
 *   (`ignore_review=true`, remembering the assignment) while keeping the hash.
 */
import React from "react";
import { act, render } from "@testing-library/react";

const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockPathname = "/course/7/assignments/42/submissions/99/files";
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockSearch)
}));

type MockReviewAssignment = { id: number; rubric_id: number; submission_review_id: number; completed_at: null };
type MockRegradeRequest = {
  id: number;
  submission_id: number;
  rubric_check_id: number | null;
  submission_file_comment_id?: number | null;
  submission_comment_id?: number | null;
  submission_artifact_comment_id?: number | null;
  resolution_reason?: string | null;
};

let mockAssignedReviews: MockReviewAssignment[] = [
  { id: 12, rubric_id: 5, submission_review_id: 300, completed_at: null }
];
let mockAssignedPartIds: number[] = [];
let mockRegradeRequests: Record<number, MockRegradeRequest> = {};
const mockChecks: Record<number, { id: number; rubric_id: number; rubric_criteria_id: number }> = {
  3: { id: 3, rubric_id: 1, rubric_criteria_id: 300 },
  4: { id: 4, rubric_id: 1, rubric_criteria_id: 400 },
  5: { id: 5, rubric_id: 2, rubric_criteria_id: 500 }
};
const mockCriteria: Record<number, { id: number; rubric_id: number; rubric_part_id: number }> = {
  300: { id: 300, rubric_id: 1, rubric_part_id: 30 },
  400: { id: 400, rubric_id: 1, rubric_part_id: 40 },
  500: { id: 500, rubric_id: 2, rubric_part_id: 50 }
};
let staleCriteriaOverride: { id: number; rubric_id: number; rubric_part_id: number } | undefined;
let mockFileComments: Record<number, { id: number; rubric_check_id: number | null; deleted_at: string | null }> = {};

jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({
    isReady: true,
    assignment: { grading_rubric_id: 1, self_review_rubric_id: 5 }
  }),
  useMyReviewAssignments: () => mockAssignedReviews,
  useRegradeRequest: (id: number | null | undefined) => (id == null ? undefined : mockRegradeRequests[id]),
  useReviewAssignment: (id: number | undefined) => mockAssignedReviews.find((ra) => ra.id === id),
  useReviewAssignmentRubricParts: (id: number | null | undefined) =>
    id == null ? [] : mockAssignedPartIds.map((rubric_part_id) => ({ review_assignment_id: id, rubric_part_id })),
  useRubricCheck: (id: number | null | undefined) => (id == null ? undefined : mockChecks[id]),
  useRubricCriteria: (id: number | null | undefined) =>
    staleCriteriaOverride ?? (id == null ? undefined : mockCriteria[id]),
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
  useWritableSubmissionReviews: () => [],
  useSubmissionFileComment: (id: number | null | undefined) => (id == null ? undefined : mockFileComments[id]),
  useSubmissionComment: () => undefined,
  useSubmissionArtifactComment: () => undefined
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
    mockAssignedReviews = [{ id: 12, rubric_id: 5, submission_review_id: 300, completed_at: null }];
    mockAssignedPartIds = [];
    mockRegradeRequests = {};
    mockFileComments = {};
    staleCriteriaOverride = undefined;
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

  describe("direct regrade links with a part-scoped review assignment", () => {
    beforeEach(() => {
      mockAssignedReviews = [{ id: 12, rubric_id: 1, submission_review_id: 88, completed_at: null }];
      mockAssignedPartIds = [30];
    });

    it("widens to Full Rubric when a direct #regrade-request link targets an unassigned part (bare check)", () => {
      mockRegradeRequests = { 555: { id: 555, submission_id: 99, rubric_check_id: 4 } };
      window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);

      render(
        <SubmissionReviewProvider>
          <div />
        </SubmissionReviewProvider>
      );

      expect(mockReplace).toHaveBeenCalledTimes(1);
      const url = new URL(mockReplace.mock.calls[0][0], "http://localhost");
      expect(url.pathname).toBe(mockPathname);
      expect(url.hash).toBe("#regrade-request-555");
      expect(url.searchParams.has("review_assignment_id")).toBe(false);
      expect(url.searchParams.get("ignore_review")).toBe("true");
      expect(url.searchParams.get("return_review_assignment_id")).toBe("12");
      expect(url.searchParams.get("selected_review_id")).toBe("88");
    });

    it("widens to Full Rubric for a comment-backed request whose rubric_check_id is null on an unassigned part", () => {
      mockRegradeRequests = {
        555: { id: 555, submission_id: 99, rubric_check_id: null, submission_file_comment_id: 701 }
      };
      mockFileComments = { 701: { id: 701, rubric_check_id: 4, deleted_at: null } };
      window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);

      render(
        <SubmissionReviewProvider>
          <div />
        </SubmissionReviewProvider>
      );

      expect(mockReplace).toHaveBeenCalledTimes(1);
      const url = new URL(mockReplace.mock.calls[0][0], "http://localhost");
      expect(url.hash).toBe("#regrade-request-555");
      expect(url.searchParams.get("ignore_review")).toBe("true");
      expect(url.searchParams.get("return_review_assignment_id")).toBe("12");
      expect(url.searchParams.get("selected_review_id")).toBe("88");
    });

    it("widens to Full Rubric once review assignment parts finish loading after initial auto-select", () => {
      mockAssignedPartIds = [];
      mockRegradeRequests = { 555: { id: 555, submission_id: 99, rubric_check_id: 4 } };
      window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);

      const { rerender } = render(
        <SubmissionReviewProvider>
          <div />
        </SubmissionReviewProvider>
      );

      // Before parts load, auto-select adds review_assignment_id=12 while keeping the hash.
      expect(mockReplace).toHaveBeenCalledTimes(1);
      expect(mockReplace).toHaveBeenCalledWith(`${mockPathname}?review_assignment_id=12#regrade-request-555`);

      // Once parts load ([30]) and URL reflects review_assignment_id=12, guard widens to Full Rubric.
      mockReplace.mockClear();
      mockSearch = "review_assignment_id=12";
      mockAssignedPartIds = [30];
      rerender(
        <SubmissionReviewProvider>
          <div />
        </SubmissionReviewProvider>
      );

      expect(mockReplace).toHaveBeenCalledTimes(1);
      const url = new URL(mockReplace.mock.calls[0][0], "http://localhost");
      expect(url.hash).toBe("#regrade-request-555");
      expect(url.searchParams.has("review_assignment_id")).toBe(false);
      expect(url.searchParams.get("ignore_review")).toBe("true");
      expect(url.searchParams.get("return_review_assignment_id")).toBe("12");
      expect(url.searchParams.get("selected_review_id")).toBe("88");
    });

    it("keeps auto-selecting the review assignment when the direct regrade link is in an assigned part", () => {
      mockRegradeRequests = { 555: { id: 555, submission_id: 99, rubric_check_id: 3 } };
      window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);

      render(
        <SubmissionReviewProvider>
          <div />
        </SubmissionReviewProvider>
      );

      expect(mockReplace).toHaveBeenCalledTimes(1);
      expect(mockReplace).toHaveBeenCalledWith(`${mockPathname}?review_assignment_id=12#regrade-request-555`);
    });

    it("keeps auto-selecting the review assignment when the target request is orphaned (rendered in the panel)", () => {
      mockRegradeRequests = {
        555: {
          id: 555,
          submission_id: 99,
          rubric_check_id: null,
          submission_file_comment_id: 701,
          resolution_reason: "comment_deleted"
        }
      };
      mockFileComments = { 701: { id: 701, rubric_check_id: 4, deleted_at: "2026-12-01T00:00:00Z" } };
      window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);

      render(
        <SubmissionReviewProvider>
          <div />
        </SubmissionReviewProvider>
      );

      expect(mockReplace).toHaveBeenCalledTimes(1);
      expect(mockReplace).toHaveBeenCalledWith(`${mockPathname}?review_assignment_id=12#regrade-request-555`);
    });

    it("does not spuriously widen when switching requests with stale intermediate criterion lookups", () => {
      // Request 554 is on another rubric (rubric 2, criterion 500, part 50); request 555 is on the
      // assigned part (rubric 1, criterion 300, part 30). Even if useRubricCriteria temporarily
      // returns the previous criterion (500, part 50) for a render after switching to #555,
      // keying the guard and verifying rubricCriteria.id === rubricCheck.rubric_criteria_id
      // prevents pairing rubric 1 with part 50 and spuriously widening to Full Rubric.
      mockSearch = "review_assignment_id=12";
      mockRegradeRequests = {
        554: { id: 554, submission_id: 99, rubric_check_id: 5 },
        555: { id: 555, submission_id: 99, rubric_check_id: 3 }
      };
      window.history.replaceState(null, "", `${mockPathname}?${mockSearch}#regrade-request-554`);

      render(
        <SubmissionReviewProvider>
          <div />
        </SubmissionReviewProvider>
      );
      expect(mockReplace).not.toHaveBeenCalled();

      // Switch to #555 while useRubricCriteria still returns stale criterion 500 (part 50).
      staleCriteriaOverride = mockCriteria[500];
      window.history.replaceState(null, "", `${mockPathname}?${mockSearch}#regrade-request-555`);
      act(() => {
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
      expect(mockReplace).not.toHaveBeenCalled();
    });
  });
});
