/**
 * Direct unit tests for the real `isLineThreadLockedForSelfReview` helper and
 * `useDefaultWritableSubmissionReview` fallback behavior in `hooks/useSubmissionReview.tsx`.
 */
import { act, renderHook } from "@testing-library/react";
import React from "react";
import { useIsSubmissionGroupArchived } from "@/hooks/useArchivedAssignmentGroups";
import {
  isLineThreadLockedForSelfReview,
  SubmissionReviewProvider,
  useDefaultWritableSubmissionReview,
  useReplySubmissionReview,
  useStaffSelfReviewEditLock
} from "@/hooks/useSubmissionReview";

const mockState = {
  role: "instructor" as "student" | "grader" | "instructor",
  selectedReviewId: "201" as string | null,
  group: undefined as { archived_at: string | null } | undefined,
  writableReviews: [
    { id: 101, rubric_id: 10, name: "Grading Review" },
    { id: 201, rubric_id: 20, name: "Self Review" }
  ],
  submissionReviews: [
    { id: 101, rubric_id: 10, name: "Grading Review" },
    { id: 201, rubric_id: 20, name: "Self Review" }
  ],
  rubrics: [
    { id: 10, review_round: "grading-review" },
    { id: 20, review_round: "self-review" },
    { id: 30, review_round: "code-walk" }
  ]
};

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/course/1/assignments/2/submissions/3/files",
  useSearchParams: () =>
    new URLSearchParams(mockState.selectedReviewId ? { selected_review_id: mockState.selectedReviewId } : {})
}));
jest.mock("@/components/ui/navigation-progress", () => ({
  useNavigationProgress: () => ({ startNavigation: jest.fn() })
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useCapabilityOnceLoaded: () => true,
  useIsGraderOrInstructor: () => mockState.role === "grader" || mockState.role === "instructor"
}));
jest.mock("@/hooks/useCourseController", () => ({
  useAssignmentGroupWithMembersLoadState: () => ({ group: mockState.group, loaded: true })
}));
jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({
    isReady: true,
    assignment: { id: 2, grading_rubric_id: 10, self_review_rubric_id: 20 }
  }),
  useMyReviewAssignments: () => [],
  useReviewAssignment: () => undefined,
  useRubricChecksByRubric: () => [],
  useRubricCriteriaByRubric: () => [],
  useRubricById: (id?: number | null) => mockState.rubrics.find((r) => r.id === id),
  useRubricParts: () => [],
  useRubrics: () => mockState.rubrics
}));
jest.mock("@/hooks/useSubmission", () => ({
  useAllCommentsForReview: () => [],
  useSubmission: () => ({ id: 3, grading_review_id: 101, assignment_group_id: null, profile_id: "stu-1" }),
  useSubmissionReviewOrGradingReview: (id?: number) => mockState.submissionReviews.find((r) => r.id === id),
  useSubmissionReviews: () => mockState.submissionReviews,
  useWritableSubmissionReviews: () => mockState.writableReviews
}));

beforeEach(() => {
  mockState.role = "instructor";
  mockState.selectedReviewId = "201";
  mockState.group = undefined;
  mockState.writableReviews = [
    { id: 101, rubric_id: 10, name: "Grading Review" },
    { id: 201, rubric_id: 20, name: "Self Review" }
  ];
  mockState.submissionReviews = [
    { id: 101, rubric_id: 10, name: "Grading Review" },
    { id: 201, rubric_id: 20, name: "Self Review" }
  ];
});

describe("isLineThreadLockedForSelfReview", () => {
  const lockedIds = new Set([201]);

  it("keeps grading-review threads unlocked even when a self-review is locked", () => {
    expect(isLineThreadLockedForSelfReview([{ submission_review_id: 101 }], 101, lockedIds)).toBe(false);
  });

  it("locks threads whose comments all belong to the locked self-review", () => {
    expect(isLineThreadLockedForSelfReview([{ submission_review_id: 201 }], 101, lockedIds)).toBe(true);
  });

  it("locks when the reply target itself is the locked self-review", () => {
    expect(isLineThreadLockedForSelfReview([{ submission_review_id: 101 }], 201, lockedIds)).toBe(true);
  });

  it("unlocks everything when lockedStaffSelfReviewIds is empty", () => {
    expect(isLineThreadLockedForSelfReview([{ submission_review_id: 201 }], 201, new Set())).toBe(false);
  });
});

describe("useDefaultWritableSubmissionReview fallback", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <SubmissionReviewProvider>{children}</SubmissionReviewProvider>
  );

  it("falls back to an unlocked grading review when the active review is a locked self-review", () => {
    // Active review is locked self-review (201), but grading review (101) is writable.
    mockState.selectedReviewId = "201";
    const { result } = renderHook(() => useDefaultWritableSubmissionReview(), { wrapper });
    expect(result.current?.id).toBe(101);
  });

  it("falls back to grading review even when locked self-review sorts first in writableReviews", () => {
    mockState.selectedReviewId = null;
    mockState.writableReviews = [
      { id: 201, rubric_id: 20, name: "A Self Review" },
      { id: 101, rubric_id: 10, name: "Grading Review" }
    ];
    const { result } = renderHook(() => useDefaultWritableSubmissionReview(), { wrapper });
    expect(result.current?.id).toBe(101);
  });

  it("prefers submission.grading_review_id over earlier-sorted reviews like Code Walk when bypassing a locked self-review", () => {
    mockState.selectedReviewId = "201";
    mockState.writableReviews = [
      { id: 301, rubric_id: 30, name: "Code Walk" },
      { id: 101, rubric_id: 10, name: "Grading Review" },
      { id: 201, rubric_id: 20, name: "Self Review" }
    ];
    mockState.submissionReviews = [...mockState.writableReviews];
    const { result } = renderHook(
      () => ({
        defaultWritable: useDefaultWritableSubmissionReview(),
        replyReview: useReplySubmissionReview()
      }),
      { wrapper }
    );
    expect(result.current.defaultWritable?.id).toBe(101);
    expect(result.current.replyReview?.id).toBe(101);
  });

  it("returns undefined when the only writable review is a locked self-review", () => {
    mockState.selectedReviewId = "201";
    mockState.writableReviews = [{ id: 201, rubric_id: 20, name: "Self Review" }];
    const { result } = renderHook(() => useDefaultWritableSubmissionReview(), { wrapper });
    expect(result.current).toBeUndefined();
  });

  it("returns the self-review for students without locking it", () => {
    mockState.role = "student";
    mockState.selectedReviewId = "201";
    mockState.writableReviews = [{ id: 201, rubric_id: 20, name: "Self Review" }];
    const { result } = renderHook(() => useDefaultWritableSubmissionReview(), { wrapper });
    expect(result.current?.id).toBe(201);
  });
});

describe("useReplySubmissionReview", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <SubmissionReviewProvider>{children}</SubmissionReviewProvider>
  );

  it("preserves the active released grading review for students even when writableReviews is empty", () => {
    mockState.role = "student";
    mockState.selectedReviewId = "101";
    mockState.writableReviews = [];
    const { result } = renderHook(() => useReplySubmissionReview(), { wrapper });
    expect(result.current?.id).toBe(101);
  });

  it("preserves the active grading review for students instead of redirecting replies to an unrelated incomplete self-review", () => {
    mockState.role = "student";
    mockState.selectedReviewId = "101";
    mockState.writableReviews = [{ id: 201, rubric_id: 20, name: "Self Review" }];
    const { result } = renderHook(() => useReplySubmissionReview(), { wrapper });
    expect(result.current?.id).toBe(101);
  });

  it("falls back to an unlocked grading review for staff when a locked self-review is selected", () => {
    mockState.role = "instructor";
    mockState.selectedReviewId = "201";
    const { result } = renderHook(() => useReplySubmissionReview(), { wrapper });
    expect(result.current?.id).toBe(101);
  });

  it("keeps the active locked self-review for staff when no unlocked writable review exists (avoids undefined skeleton)", () => {
    mockState.role = "instructor";
    mockState.selectedReviewId = "201";
    mockState.writableReviews = [{ id: 201, rubric_id: 20, name: "Self Review" }];
    const { result } = renderHook(() => useReplySubmissionReview(), { wrapper });
    expect(result.current?.id).toBe(201);
  });

  it("targets the active self-review once staff explicitly unlock it", () => {
    mockState.role = "instructor";
    mockState.selectedReviewId = "201";
    const { result } = renderHook(
      () => ({
        replyReview: useReplySubmissionReview(),
        lock: useStaffSelfReviewEditLock(20)
      }),
      { wrapper }
    );
    expect(result.current.replyReview?.id).toBe(101);
    act(() => {
      result.current.lock.unlock();
    });
    expect(result.current.replyReview?.id).toBe(201);
  });
});

describe("a submission of an archived group (#1278)", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <SubmissionReviewProvider>{children}</SubmissionReviewProvider>
  );
  const useLocks = () => ({
    archived: useIsSubmissionGroupArchived(),
    grading: useStaffSelfReviewEditLock(10),
    selfReview: useStaffSelfReviewEditLock(20),
    noReview: useStaffSelfReviewEditLock(undefined),
    defaultReview: useDefaultWritableSubmissionReview()
  });

  it.each(["student", "grader", "instructor"] as const)("locks every review for a %s", (role) => {
    mockState.role = role;
    mockState.group = { archived_at: "2026-12-20T00:00:00Z" };
    const { result } = renderHook(useLocks, { wrapper });
    expect(result.current.archived).toBe(true);
    expect(result.current.grading.isLocked).toBe(true);
    expect(result.current.selfReview.isLocked).toBe(true);
    expect(result.current.noReview.isLocked).toBe(true);
    // Nothing to write a check or comment to, and no banner that offers to unlock the self-review.
    expect(result.current.defaultReview).toBeUndefined();
    expect(result.current.selfReview.isStaffOnSelfReview).toBe(false);
  });

  it("stays locked after an attempt to unlock", () => {
    mockState.role = "instructor";
    mockState.group = { archived_at: "2026-12-20T00:00:00Z" };
    const { result } = renderHook(useLocks, { wrapper });
    act(() => result.current.selfReview.unlock());
    expect(result.current.selfReview.isLocked).toBe(true);
    expect(result.current.defaultReview).toBeUndefined();
  });

  it("leaves an active group's grading review writable", () => {
    mockState.role = "instructor";
    mockState.group = { archived_at: null };
    const { result } = renderHook(useLocks, { wrapper });
    expect(result.current.archived).toBe(false);
    expect(result.current.grading.isLocked).toBe(false);
    expect(result.current.defaultReview?.id).toBe(101);
  });
});
