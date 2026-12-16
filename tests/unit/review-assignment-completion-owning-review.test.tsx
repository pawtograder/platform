/**
 * The review picker changes only the selected review and leaves the review assignment active. The
 * "Complete Review Assignment" check must still read comments and the per-student part map from the
 * review that owns the assignment (`review_assignments.submission_review_id`), not from whichever
 * review the picker selected; otherwise completion is blocked or allowed based on another rubric's
 * review.
 */
import { renderHook } from "@testing-library/react";
import type { RubricChecks, RubricCriteria, RubricPart } from "@/utils/supabase/DatabaseTypes";

const OWNING_REVIEW_ID = 100;
const OTHER_REVIEW_ID = 200;
const RUBRIC_ID = 7;
const ALICE = "alice-profile";
const BOB = "bob-profile";

const presentation = {
  id: 20,
  name: "Presentation",
  ordinal: 0,
  rubric_id: RUBRIC_ID,
  is_individual_grading: false,
  is_assign_to_student: true
} as unknown as RubricPart;
const criterion = {
  id: 30,
  name: "Delivery",
  rubric_id: RUBRIC_ID,
  rubric_part_id: presentation.id,
  min_checks_per_submission: null,
  max_checks_per_submission: null
} as unknown as RubricCriteria;
const requiredCheck = {
  id: 40,
  name: "Spoke clearly",
  rubric_criteria_id: criterion.id,
  is_required: true,
  points: 5
} as unknown as RubricChecks;

type Review = { id: number; rubric_part_student_assignments: Record<string, string | null> | null; released: boolean };
const reviews = new Map<number, Review>();
const commentsByReview = new Map<number, { rubric_check_id: number; target_student_profile_id: string | null }[]>();
const reviewRequests: (number | undefined)[] = [];
const commentRequests: (number | undefined)[] = [];

jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({ reviewAssignments: { update: jest.fn() } }),
  useMyReviewAssignments: () => [],
  useReviewAssignment: (id: number | undefined) =>
    id === 1 ? { id: 1, rubric_id: RUBRIC_ID, submission_review_id: OWNING_REVIEW_ID, completed_at: null } : undefined,
  useReviewAssignmentRubricParts: () => [{ rubric_part_id: presentation.id }],
  useRubricById: () => ({ id: RUBRIC_ID, review_round: "grading-review" }),
  useRubricChecksByRubric: () => [requiredCheck],
  useRubricCriteriaByRubric: () => [criterion],
  useRubricParts: () => [presentation],
  useRubrics: () => [],
  useRubricWithParts: () => undefined,
  useSelfReviewSettings: () => undefined
}));

jest.mock("@/hooks/useSubmission", () => ({
  useSubmission: () => ({ id: 9, assignment_group_id: 3, profile_id: null }),
  useSubmissionReview: (id: number | undefined) => {
    reviewRequests.push(id);
    return id === undefined ? undefined : reviews.get(id);
  },
  useAllCommentsForReview: (id: number | undefined) => {
    commentRequests.push(id);
    return id === undefined ? [] : (commentsByReview.get(id) ?? []);
  },
  useSubmissionController: () => ({}),
  useWritableSubmissionReviews: () => []
}));

jest.mock("@/hooks/useSubmissionReview", () => ({
  // The picker has selected a different review than the one the assignment completes.
  useActiveSubmissionReview: () => reviews.get(OTHER_REVIEW_ID),
  useActiveSubmissionReviewId: () => OTHER_REVIEW_ID,
  useActiveReviewAssignmentId: () => 1,
  useIgnoreAssignedReview: () => false,
  useMissingRubricChecksForActiveReview: () => ({}),
  useSetActiveSubmissionReviewId: () => jest.fn(),
  useSetIgnoreAssignedReview: () => jest.fn()
}));

jest.mock("@/hooks/useCourseController", () => ({
  useAssignmentGroupWithMembersLoadState: () => ({
    group: { assignment_groups_members: [{ profile_id: ALICE }, { profile_id: BOB }] },
    loaded: true
  })
}));

jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({ private_profile_id: "grader" }),
  useIsGraderOrInstructor: () => true,
  useIsStudent: () => false
}));

jest.mock("@/hooks/useNextIncompleteReview", () => ({
  useSubmissionNavigation: () => ({ nextUrl: undefined, isReviewMode: false })
}));

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/components/TimeZoneAwareDate", () => ({ TimeZoneAwareDate: () => null }));
jest.mock("@/components/ui/person-name", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/self-review-due-date-information", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/ui/toaster", () => ({ toaster: {} }));
jest.mock("@/components/ui/tooltip", () => ({ Tooltip: () => null }));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { useMissingRubricChecksForReviewAssignment } = require("@/components/ui/submission-review-toolbar");

beforeEach(() => {
  reviews.clear();
  commentsByReview.clear();
  reviewRequests.length = 0;
  commentRequests.length = 0;
});

describe("useMissingRubricChecksForReviewAssignment reads the review that owns the assignment", () => {
  it("allows completion when the owning review is done even though the selected review is not", () => {
    // Owning review: Presentation assigned to Alice and her required check applied.
    // Selected review: nothing assigned and no comments. Reading the selected review reports the
    // part as unassigned and the check as missing, blocking a finished assignment.
    reviews.set(OWNING_REVIEW_ID, {
      id: OWNING_REVIEW_ID,
      rubric_part_student_assignments: { [presentation.id]: ALICE },
      released: false
    });
    reviews.set(OTHER_REVIEW_ID, { id: OTHER_REVIEW_ID, rubric_part_student_assignments: {}, released: false });
    commentsByReview.set(OWNING_REVIEW_ID, [{ rubric_check_id: requiredCheck.id, target_student_profile_id: ALICE }]);

    const { result } = renderHook(() => useMissingRubricChecksForReviewAssignment(1));

    expect(reviewRequests).toContain(OWNING_REVIEW_ID);
    expect(commentRequests).toContain(OWNING_REVIEW_ID);
    expect(commentRequests).not.toContain(OTHER_REVIEW_ID);
    expect(result.current.unassigned_assign_to_student_parts).toEqual([]);
    expect(result.current.gradeTargetsBlocked).toBe(false);
    expect(result.current.missing_required_checks).toEqual([]);
  });

  it("blocks completion when the owning review is unfinished even though the selected review is done", () => {
    // The reverse: the selected review has the part assigned and the check applied, the owning
    // review has neither. Reading the selected review would let an unfinished assignment complete.
    reviews.set(OWNING_REVIEW_ID, { id: OWNING_REVIEW_ID, rubric_part_student_assignments: {}, released: false });
    reviews.set(OTHER_REVIEW_ID, {
      id: OTHER_REVIEW_ID,
      rubric_part_student_assignments: { [presentation.id]: ALICE },
      released: false
    });
    commentsByReview.set(OTHER_REVIEW_ID, [{ rubric_check_id: requiredCheck.id, target_student_profile_id: ALICE }]);

    const { result } = renderHook(() => useMissingRubricChecksForReviewAssignment(1));

    expect(result.current.unassigned_assign_to_student_parts.map((p: RubricPart) => p.id)).toEqual([presentation.id]);
  });

  it("finds the applied check missing when only the selected review has the comment", () => {
    // Both reviews assign the part to Alice, so only the comments differ.
    for (const id of [OWNING_REVIEW_ID, OTHER_REVIEW_ID]) {
      reviews.set(id, { id, rubric_part_student_assignments: { [presentation.id]: ALICE }, released: false });
    }
    commentsByReview.set(OTHER_REVIEW_ID, [{ rubric_check_id: requiredCheck.id, target_student_profile_id: ALICE }]);

    const { result } = renderHook(() => useMissingRubricChecksForReviewAssignment(1));

    expect(result.current.unassigned_assign_to_student_parts).toEqual([]);
    expect(result.current.missing_required_checks.map((c: RubricChecks) => c.id)).toEqual([requiredCheck.id]);
  });
});
