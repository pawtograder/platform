/**
 * Regression tests for:
 *  - #929: Enable Rubric Descriptions by default for self-reviews (while keeping toggle & keeping
 *    student grading-rubric descriptions collapsed by default).
 *  - #1029: Staff viewing a student's self-review rubric see a read-only lock banner with a
 *    click-through warning dialog before editing is enabled.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import React, { useRef } from "react";
import {
  CommentActions,
  ListOfRubricsInSidebar,
  RubricCheckComment,
  RubricSidebar,
  shouldDefaultShowRubricDescriptions
} from "@/components/ui/rubric-sidebar";
import LineCommentForm from "@/components/ui/line-comments-form";
import { useRubricAnnotationActions } from "@/hooks/useRubricAnnotationActions";
import type {
  SubmissionComments,
  SubmissionFile,
  SubmissionWithGraderResultsAndFiles
} from "@/utils/supabase/DatabaseTypes";

const mockState = {
  role: "student" as "student" | "grader" | "instructor",
  hasSubmission: true,
  isReadOnly: false,
  canGradeSubmissions: false,
  canReleaseGrades: false,
  isLockedByRelease: false,
  writableReviewIds: [101, 201] as number[],
  rubrics: [] as { id: number; name: string; review_round: string; description?: string | null }[],
  partsByRubric: {} as Record<
    number,
    { id: number; name: string; rubric_id: number; ordinal: number; description?: string | null }[]
  >,
  criteriaByPart: {} as Record<
    number,
    {
      id: number;
      name: string;
      rubric_id: number;
      rubric_part_id: number;
      ordinal: number;
      description?: string | null;
      is_additive: boolean;
      is_deduction_only: boolean;
      total_points: number;
      min_checks_per_submission: number | null;
      max_checks_per_submission: number | null;
    }[]
  >,
  checksByCriteria: {} as Record<
    number,
    {
      id: number;
      name: string;
      description?: string | null;
      points: number;
      ordinal: number;
      is_annotation: boolean;
      is_required: boolean;
      is_comment_required: boolean;
      student_visibility: string;
      data: null;
    }[]
  >,
  reviewsByRubric: {} as Record<
    number,
    { id: number; rubric_id: number; released: boolean; completed_at: string | null }
  >,
  activeReviewAssignment: undefined as
    | { id: number; rubric_id: number; submission_review_id: number; completed_at: string | null }
    | undefined,
  activeSubmissionReviewId: 101 as number | undefined,
  ignoreAssignedReview: false,
  staffSelfReviewUnlocked: false,
  commentById: {} as Record<number, Partial<SubmissionComments>>,
  submissionComments: [] as { id: number; submission_review_id?: number | null; author?: string | null }[],
  submissionFileComments: [] as { id: number; submission_review_id?: number | null; author?: string | null }[],
  submissionArtifactComments: [] as { id: number; submission_review_id?: number | null; author?: string | null }[]
};

jest.mock("next/navigation", () => ({
  usePathname: () => "/course/1/assignments/2/submissions/3/files",
  useSearchParams: () => new URLSearchParams()
}));
jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div data-testid="markdown">{children}</div>
}));
jest.mock("@/components/ui/message-input", () => ({
  __esModule: true,
  default: ({ sendButtonText }: { sendButtonText?: string }) => <button>{sendButtonText ?? "Send"}</button>
}));
jest.mock("@/components/ui/code-file", () => ({
  isRubricCheckDataWithOptions: () => false
}));
jest.mock("@/components/TimeZoneAwareDate", () => ({
  TimeZoneAwareDate: ({ date }: { date: Date | string }) => <span>{String(date)}</span>
}));
jest.mock("@/components/bugReport/ReportBlock", () => ({
  ReportBlock: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));
jest.mock("@/components/ui/submission-review-toolbar", () => ({
  CompleteReviewAssignmentButton: () => <button>Complete Review Assignment</button>,
  CompleteReviewButton: () => <button>Complete Review</button>
}));
jest.mock("@/components/ui/person-name", () => ({
  __esModule: true,
  default: () => <span>Person</span>
}));
jest.mock("@/components/ui/RequestRegradeForCheckDialog", () => ({
  __esModule: true,
  default: () => null
}));
jest.mock("@/components/ui/request-regrade-dialog", () => ({
  __esModule: true,
  default: () => null
}));
jest.mock("@/components/ui/regrade-request-wrapper", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));
jest.mock("@/hooks/useClassProfiles", () => ({
  useClassProfiles: () => ({
    private_profile_id: "viewer-1",
    public_profile_id: "viewer-pub-1",
    role: { role: mockState.role }
  }),
  useIsGraderOrInstructor: () => mockState.role === "grader" || mockState.role === "instructor",
  useIsStudent: () => mockState.role === "student",
  useIsReadOnly: () => mockState.isReadOnly
}));
jest.mock("@/hooks/useGradingPermissions", () => ({
  useGradingPermissions: () => ({
    canGradeSubmissions: mockState.canGradeSubmissions,
    canReleaseGrades: mockState.canReleaseGrades,
    isLockedByRelease: (released?: boolean | null) =>
      mockState.isLockedByRelease || (mockState.role === "grader" && !mockState.canReleaseGrades && Boolean(released))
  })
}));
jest.mock("@/hooks/useRubricVisibility", () => ({
  useShouldShowRubricCheck: () => true
}));
jest.mock("@/hooks/useStaffErrorRole", () => ({
  useViewerErrorRole: () => mockState.role
}));
jest.mock("@/hooks/useUserProfiles", () => ({
  useUserProfile: () => ({ name: "Student One" })
}));
jest.mock("@/hooks/useCourseController", () => ({
  useCourseController: () => ({ assignmentGroupsWithMembers: {} }),
  useAssignmentGroupWithMembers: () => undefined
}));
jest.mock("@/lib/TableController", () => ({
  useIsTableControllerReady: () => true
}));
jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({
    assignment: { id: 2, class_id: 1, grading_rubric_id: 10, self_review_rubric_id: 20 }
  }),
  useAssignmentData: () => ({ id: 2, class_id: 1, grading_rubric_id: 10, self_review_rubric_id: 20 }),
  useGraderPseudonymousMode: () => false,
  useMyReviewAssignments: () => (mockState.activeReviewAssignment ? [mockState.activeReviewAssignment] : []),
  useReviewAssignment: (id?: number) =>
    id != null && mockState.activeReviewAssignment?.id === id ? mockState.activeReviewAssignment : undefined,
  useReviewAssignmentRubricParts: () => [],
  useRubrics: () => mockState.rubrics,
  useRubricById: (id?: number | null) => mockState.rubrics.find((r) => r.id === id),
  useRubricParts: (rubricId?: number | null) => (rubricId != null ? (mockState.partsByRubric[rubricId] ?? []) : []),
  useRubricCriteriaByPart: (partId?: number) => (partId != null ? (mockState.criteriaByPart[partId] ?? []) : []),
  useRubricChecksByCriteria: (criteriaId?: number) =>
    criteriaId != null ? (mockState.checksByCriteria[criteriaId] ?? []) : [],
  useRubricCheck: () => undefined,
  useRubricWithParts: (id?: number | null) => {
    const r = mockState.rubrics.find((x) => x.id === id);
    return r ? { ...r, rubric_parts: id != null ? (mockState.partsByRubric[id] ?? []) : [] } : undefined;
  },
  useRubricCriteriaByRubric: (rubricId?: number | null) =>
    rubricId != null
      ? Object.values(mockState.criteriaByPart)
          .flat()
          .filter((c) => c.rubric_id === rubricId)
      : [],
  useRubricChecksByRubric: (rubricId?: number | null) => {
    if (rubricId == null) return [];
    const criteriaIds = new Set(
      Object.values(mockState.criteriaByPart)
        .flat()
        .filter((c) => c.rubric_id === rubricId)
        .map((c) => c.id)
    );
    return Object.entries(mockState.checksByCriteria)
      .filter(([cid]) => criteriaIds.has(Number(cid)))
      .flatMap(([, checks]) => checks);
  }
}));
jest.mock("@/hooks/useSubmission", () => ({
  useSubmissionMaybe: () =>
    mockState.hasSubmission
      ? {
          id: 3,
          class_id: 1,
          assignment_group_id: null,
          submission_files: [],
          submission_artifacts: []
        }
      : undefined,
  useSubmissionController: () => ({
    submission_comments: { create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    submission_file_comments: { update: jest.fn(), delete: jest.fn() },
    submission_artifact_comments: { update: jest.fn(), delete: jest.fn() }
  }),
  useSubmissionReviewsLoaded: () => true,
  useSubmissionReviewForRubric: (rubricId?: number) =>
    mockState.hasSubmission && rubricId != null ? mockState.reviewsByRubric[rubricId] : undefined,
  useSubmissionReviewOrGradingReview: (reviewId?: number) =>
    Object.values(mockState.reviewsByRubric).find((r) => r.id === reviewId),
  useRubricCheckInstances: () => [],
  useRubricCriteriaInstances: () => [],
  useReferencedRubricCheckInstances: () => [],
  useSubmissionCommentByType: (commentId: number) => mockState.commentById[commentId],
  useSubmissionComments: () => mockState.submissionComments,
  useSubmissionFileComments: () => mockState.submissionFileComments,
  useSubmissionArtifactComments: () => mockState.submissionArtifactComments,
  useWritableSubmissionReviews: (rubricId?: number) => {
    if (!mockState.hasSubmission) {
      throw new Error("SubmissionContext not found");
    }
    return Object.values(mockState.reviewsByRubric).filter(
      (r) => mockState.writableReviewIds.includes(r.id) && (rubricId === undefined || r.rubric_id === rubricId)
    );
  }
}));
jest.mock("@/hooks/useSubmissionReview", () => {
  const listeners = new Set<() => void>();
  const setUnlocked = (val: boolean) => {
    mockState.staffSelfReviewUnlocked = val;
    listeners.forEach((fn) => fn());
  };
  return {
    useActiveReviewAssignment: () => mockState.activeReviewAssignment,
    useActiveReviewAssignmentId: () => mockState.activeReviewAssignment?.id,
    useActiveRubricId: () => ({
      activeRubricId: mockState.rubrics[0]?.id,
      setActiveRubricId: jest.fn(),
      scrollToRubricId: undefined,
      setScrollToRubricId: jest.fn()
    }),
    useActiveSubmissionReviewId: () => mockState.activeSubmissionReviewId,
    useIgnoreAssignedReview: () => mockState.ignoreAssignedReview,
    useScrollToExamQuestion: () => ({
      scrollToExamQuestionId: undefined,
      setScrollToExamQuestionId: jest.fn()
    }),
    useDefaultWritableSubmissionReview: () => {
      const locked =
        (mockState.role === "grader" || mockState.role === "instructor") && !mockState.staffSelfReviewUnlocked
          ? new Set([201])
          : new Set<number>();
      const unlockedWritable = Object.values(mockState.reviewsByRubric).filter(
        (r) => mockState.writableReviewIds.includes(r.id) && !locked.has(r.id)
      );
      const active = unlockedWritable.find((r) => r.id === mockState.activeSubmissionReviewId);
      return active ?? unlockedWritable[0];
    },
    useLockedStaffSelfReviewIds: () =>
      (mockState.role === "grader" || mockState.role === "instructor") && !mockState.staffSelfReviewUnlocked
        ? new Set([201])
        : new Set<number>(),
    isLineThreadLockedForSelfReview: (
      comments: readonly { submission_review_id?: number | null }[],
      submissionReviewId: number | undefined,
      lockedIds: ReadonlySet<number>
    ) => {
      if (lockedIds.size === 0) return false;
      if (submissionReviewId != null && lockedIds.has(submissionReviewId)) return true;
      return (
        comments.length > 0 &&
        comments.every((c) => c.submission_review_id != null && lockedIds.has(c.submission_review_id))
      );
    },
    useStaffSelfReviewEditLock: (rubricId?: number | null) => {
      const [, forceUpdate] = React.useState(0);
      React.useEffect(() => {
        const listener = () => forceUpdate((n) => n + 1);
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      }, []);
      const isStaff = mockState.role === "grader" || mockState.role === "instructor";
      const isSelfReview = rubricId === 20;
      const isStaffOnSelfReview = isStaff && isSelfReview;
      const isUnlocked = isStaffOnSelfReview && mockState.staffSelfReviewUnlocked;
      const isLocked = isStaffOnSelfReview && !isUnlocked;
      return {
        isStaffOnSelfReview,
        isLocked,
        isUnlocked,
        unlock: () => setUnlocked(true),
        lock: () => setUnlocked(false)
      };
    }
  };
});

function SidebarHarness() {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={scrollRef}>
      <ListOfRubricsInSidebar scrollRootRef={scrollRef as React.RefObject<HTMLDivElement>} />
    </div>
  );
}

function setupTwoRubrics() {
  mockState.rubrics = [
    { id: 10, name: "Grading Rubric", review_round: "grading-review" },
    { id: 20, name: "Self-Review Rubric", review_round: "self-review" }
  ];
  mockState.partsByRubric = {
    10: [{ id: 100, name: "Grading Part", rubric_id: 10, ordinal: 0, description: "Grading part description" }],
    20: [{ id: 200, name: "Reflection Part", rubric_id: 20, ordinal: 0, description: "Self-review part description" }]
  };
  mockState.criteriaByPart = {
    100: [
      {
        id: 1000,
        name: "Code Quality",
        rubric_id: 10,
        rubric_part_id: 100,
        ordinal: 0,
        description: "Grading criteria description",
        is_additive: true,
        is_deduction_only: false,
        total_points: 10,
        min_checks_per_submission: null,
        max_checks_per_submission: null
      }
    ],
    200: [
      {
        id: 2000,
        name: "Self Reflection",
        rubric_id: 20,
        rubric_part_id: 200,
        ordinal: 0,
        description: "Self-review criteria description",
        is_additive: true,
        is_deduction_only: false,
        total_points: 5,
        min_checks_per_submission: 1,
        max_checks_per_submission: null
      }
    ]
  };
  mockState.checksByCriteria = {
    1000: [
      {
        id: 10000,
        name: "Grading Check A",
        description: "Detailed grading check help",
        points: 10,
        ordinal: 0,
        is_annotation: false,
        is_required: false,
        is_comment_required: false,
        student_visibility: "always",
        data: null
      }
    ],
    2000: [
      {
        id: 20000,
        name: "Self Check A",
        description: "Detailed self-review question prompt",
        points: 5,
        ordinal: 0,
        is_annotation: false,
        is_required: true,
        is_comment_required: false,
        student_visibility: "always",
        data: null
      }
    ]
  };
  mockState.reviewsByRubric = {
    10: { id: 101, rubric_id: 10, released: false, completed_at: null },
    20: { id: 201, rubric_id: 20, released: false, completed_at: null }
  };
}

beforeEach(() => {
  mockState.role = "student";
  mockState.hasSubmission = true;
  mockState.isReadOnly = false;
  mockState.canGradeSubmissions = false;
  mockState.canReleaseGrades = false;
  mockState.isLockedByRelease = false;
  mockState.writableReviewIds = [101, 201];
  mockState.activeReviewAssignment = undefined;
  mockState.activeSubmissionReviewId = 101;
  mockState.ignoreAssignedReview = false;
  mockState.submissionComments = [];
  mockState.submissionFileComments = [];
  mockState.submissionArtifactComments = [];
  mockState.staffSelfReviewUnlocked = false;
  mockState.commentById = {};
  setupTwoRubrics();
});

describe("shouldDefaultShowRubricDescriptions (#929)", () => {
  it("returns true for students with an active assigned review (self-review)", () => {
    expect(
      shouldDefaultShowRubricDescriptions({
        isGraderOrInstructor: false,
        hasActiveReviewAssignment: true,
        ignoreAssignedReview: false,
        selfReviewRubricId: 20,
        activeSubmissionReviewRubricId: 20,
        visibleRubricIds: [20, 10]
      })
    ).toBe(true);
  });

  it("returns true for students when only the self-review rubric is visible", () => {
    expect(
      shouldDefaultShowRubricDescriptions({
        isGraderOrInstructor: false,
        hasActiveReviewAssignment: false,
        ignoreAssignedReview: false,
        selfReviewRubricId: 20,
        activeSubmissionReviewRubricId: undefined,
        visibleRubricIds: [20]
      })
    ).toBe(true);
  });

  it("returns true for students switching to a completed self-review via activeRubricId when both rubrics are visible", () => {
    expect(
      shouldDefaultShowRubricDescriptions({
        isGraderOrInstructor: false,
        hasActiveReviewAssignment: false,
        ignoreAssignedReview: false,
        selfReviewRubricId: 20,
        activeSubmissionReviewRubricId: 10,
        activeRubricId: 20,
        visibleRubricIds: [10, 20]
      })
    ).toBe(true);
  });

  it("returns false for students viewing a released grading rubric without an active self-review", () => {
    expect(
      shouldDefaultShowRubricDescriptions({
        isGraderOrInstructor: false,
        hasActiveReviewAssignment: false,
        ignoreAssignedReview: false,
        selfReviewRubricId: 20,
        activeSubmissionReviewRubricId: 10,
        visibleRubricIds: [10]
      })
    ).toBe(false);
  });

  it("returns true for graders and instructors", () => {
    expect(
      shouldDefaultShowRubricDescriptions({
        isGraderOrInstructor: true,
        hasActiveReviewAssignment: false,
        ignoreAssignedReview: false,
        selfReviewRubricId: 20,
        activeSubmissionReviewRubricId: 10,
        visibleRubricIds: [10, 20]
      })
    ).toBe(true);
  });
});

describe("ListOfRubricsInSidebar rubric descriptions default (#929)", () => {
  it("shows self-review descriptions by default for students taking a self-review and lets them toggle off", async () => {
    mockState.role = "student";
    mockState.rubrics = [{ id: 20, name: "Self-Review Rubric", review_round: "self-review" }];
    mockState.activeReviewAssignment = { id: 77, rubric_id: 20, submission_review_id: 201, completed_at: null };
    mockState.activeSubmissionReviewId = 201;

    render(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );

    expect(screen.getByText("Detailed self-review question prompt")).toBeInTheDocument();
    expect(screen.getByText("Self-review criteria description")).toBeInTheDocument();

    const toggle = screen.getByRole("checkbox", { name: "Show rubric descriptions" }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    fireEvent.click(screen.getByText("Show rubric descriptions"));
    await waitFor(() => expect(toggle.checked).toBe(false));
    expect(screen.queryByText("Detailed self-review question prompt")).not.toBeInTheDocument();
  });

  it("keeps grading rubric descriptions collapsed by default for students viewing released grades", async () => {
    mockState.role = "student";
    mockState.rubrics = [{ id: 10, name: "Grading Rubric", review_round: "grading-review" }];
    mockState.reviewsByRubric = {
      10: { id: 101, rubric_id: 10, released: true, completed_at: "2026-01-01T00:00:00Z" }
    };
    mockState.activeReviewAssignment = undefined;
    mockState.activeSubmissionReviewId = 101;

    render(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );

    const toggle = screen.getByRole("checkbox", { name: "Show rubric descriptions" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.queryByText("Detailed grading check help")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Show rubric descriptions"));
    await waitFor(() => expect(toggle.checked).toBe(true));
    expect(screen.getByText("Detailed grading check help")).toBeInTheDocument();
  });
});

function getCheckboxInput(ariaLabel: string): HTMLInputElement {
  const root = screen.getByLabelText(ariaLabel);
  const input = root.tagName === "INPUT" ? root : root.querySelector("input");
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`Expected checkbox input for ${ariaLabel}`);
  }
  return input;
}

describe("Staff self-review click-through edit guard (#1029)", () => {
  it("locks the self-review rubric for staff by default, keeps grading rubric editable, and unlocks only after clicking through the warning dialog", async () => {
    mockState.role = "grader";
    mockState.canGradeSubmissions = true;
    mockState.canReleaseGrades = false;
    mockState.activeSubmissionReviewId = 101;

    render(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );

    // Warning banner is shown for the self-review rubric and must not contain "completed by"
    // (regression for tests/e2e/grading.test.tsx strict-mode `getByText("Completed by")`).
    expect(screen.getByText("Student self-review (read-only)")).toBeInTheDocument();
    expect(screen.queryByText(/completed by/i)).not.toBeInTheDocument();

    // Grading check is immediately editable; self-review check is disabled while locked.
    expect(getCheckboxInput("Grading Check A (+10)")).not.toBeDisabled();
    expect(getCheckboxInput("Self Check A (+5)")).toBeDisabled();

    // Open the click-through confirmation dialog; dialog copy must also avoid "completed by".
    fireEvent.click(screen.getByRole("button", { name: "Unlock for editing" }));
    expect(await screen.findByText("Edit student's self-review?")).toBeInTheDocument();
    expect(screen.queryByText(/completed by/i)).not.toBeInTheDocument();

    // Cancelling keeps it locked.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Edit student's self-review?")).not.toBeInTheDocument());
    expect(getCheckboxInput("Self Check A (+5)")).toBeDisabled();

    // Confirming unlocks editing on the self-review rubric.
    fireEvent.click(await screen.findByRole("button", { name: "Unlock for editing" }));
    fireEvent.click(await screen.findByRole("button", { name: "Unlock self-review" }));

    await waitFor(() => expect(screen.getByText("Editing student self-review")).toBeInTheDocument());
    expect(getCheckboxInput("Self Check A (+5)")).not.toBeDisabled();

    // Staff can re-lock it.
    fireEvent.click(screen.getByRole("button", { name: "Lock self-review" }));
    await waitFor(() => expect(screen.getByText("Student self-review (read-only)")).toBeInTheDocument());
    expect(getCheckboxInput("Self Check A (+5)")).toBeDisabled();
  });

  it("hides CommentActions on student self-review comments for instructors until unlocked", () => {
    mockState.role = "instructor";
    mockState.canGradeSubmissions = true;
    mockState.canReleaseGrades = true;
    const selfReviewComment = {
      id: 900,
      submission_id: 3,
      submission_review_id: 201,
      author: "student-author",
      comment: "My self-review response"
    } as SubmissionComments;

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <CommentActions comment={selfReviewComment} setIsEditing={jest.fn()} />
      </ChakraProvider>
    );
    expect(screen.queryByRole("button", { name: "Comment options" })).not.toBeInTheDocument();

    mockState.staffSelfReviewUnlocked = true;
    rerender(
      <ChakraProvider value={defaultSystem}>
        <CommentActions comment={selfReviewComment} setIsEditing={jest.fn()} />
      </ChakraProvider>
    );
    expect(screen.getByRole("button", { name: "Comment options" })).toBeInTheDocument();
  });

  it("closes an open RubricCheckComment editor when the self-review is re-locked", async () => {
    mockState.role = "instructor";
    mockState.canGradeSubmissions = true;
    mockState.canReleaseGrades = true;
    mockState.staffSelfReviewUnlocked = true;
    mockState.commentById[901] = {
      id: 901,
      submission_id: 3,
      submission_review_id: 201,
      author: "student-author",
      comment: "Original student reflection",
      points: 5,
      created_at: "2026-01-01T00:00:00Z",
      released: false,
      regrade_request_id: null
    };

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <RubricCheckComment comment_id={901} comment_type="submission" />
      </ChakraProvider>
    );

    // Open CommentActions menu and select Edit while unlocked.
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Comment options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByRole("button", { name: "Save" })).toBeInTheDocument();

    // Re-locking must immediately close the mounted MessageInput editor.
    mockState.staffSelfReviewUnlocked = false;
    rerender(
      <ChakraProvider value={defaultSystem}>
        <RubricCheckComment comment_id={901} comment_type="submission" />
      </ChakraProvider>
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument());
    expect(screen.getByText("Original student reflection")).toBeInTheDocument();
  });

  it("blocks LineCommentForm when targeting a locked self-review and renders once unlocked", () => {
    mockState.role = "instructor";
    mockState.canGradeSubmissions = true;
    mockState.canReleaseGrades = true;
    mockState.staffSelfReviewUnlocked = false;

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <LineCommentForm
          lineNumber={4}
          submission={{ id: 3 } as SubmissionWithGraderResultsAndFiles}
          file={{ id: 1, class_id: 1, name: "Main.java" } as SubmissionFile}
          submissionReviewId={201}
        />
      </ChakraProvider>
    );
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

    mockState.staffSelfReviewUnlocked = true;
    rerender(
      <ChakraProvider value={defaultSystem}>
        <LineCommentForm
          lineNumber={4}
          submission={{ id: 3 } as SubmissionWithGraderResultsAndFiles}
          file={{ id: 1, class_id: 1, name: "Main.java" } as SubmissionFile}
          submissionReviewId={201}
        />
      </ChakraProvider>
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("hides Unlock for editing when a grader has no write path (no capabilities, read-only, released, or annotation-only/empty self-review)", () => {
    mockState.role = "grader";
    mockState.canGradeSubmissions = false;
    mockState.canReleaseGrades = false;
    mockState.writableReviewIds = [];

    const { rerender } = render(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );
    expect(screen.getByText("Student self-review (read-only)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unlock for editing" })).not.toBeInTheDocument();

    // Grader with grade_submissions (not release_grades) on an annotation-only self-review (not in writableReviews)
    // has no write path when they have not authored any comments on that review.
    mockState.canGradeSubmissions = true;
    mockState.writableReviewIds = [101];
    mockState.checksByCriteria[2000] = [{ ...mockState.checksByCriteria[2000][0], is_annotation: true }];
    rerender(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );
    expect(screen.queryByRole("button", { name: "Unlock for editing" })).not.toBeInTheDocument();

    // If that same grader previously authored an unreleased comment on the self-review, they CAN unlock
    // to edit or delete their own comment.
    mockState.submissionFileComments = [{ id: 9001, submission_review_id: 201, author: "viewer-1" }];
    rerender(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );
    expect(screen.getByRole("button", { name: "Unlock for editing" })).toBeInTheDocument();

    // Once that self-review is released, a grader without release_grades can no longer edit even their own comment.
    mockState.reviewsByRubric[20] = { id: 201, rubric_id: 20, released: true, completed_at: null };
    rerender(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );
    expect(screen.queryByRole("button", { name: "Unlock for editing" })).not.toBeInTheDocument();
    mockState.submissionFileComments = [];

    // Grader on a released self-review without release_grades has no write path even with global checks.
    mockState.checksByCriteria[2000] = [{ ...mockState.checksByCriteria[2000][0], is_annotation: false }];
    mockState.reviewsByRubric[20] = { id: 201, rubric_id: 20, released: true, completed_at: null };
    rerender(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );
    expect(screen.queryByRole("button", { name: "Unlock for editing" })).not.toBeInTheDocument();

    // Instructor with release_grades DOES have a write path even on an empty self-review rubric.
    mockState.role = "instructor";
    mockState.canReleaseGrades = true;
    mockState.partsByRubric[20] = [];
    mockState.writableReviewIds = [101, 201];
    rerender(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );
    expect(screen.getByRole("button", { name: "Unlock for editing" })).toBeInTheDocument();
  });

  it("suppresses file annotation actions when only a locked self-review is writable, and falls back to grading review when one is writable", () => {
    mockState.role = "instructor";
    mockState.canGradeSubmissions = true;
    mockState.canReleaseGrades = true;
    mockState.activeSubmissionReviewId = 201;
    mockState.checksByCriteria[1000] = [
      {
        id: 10001,
        name: "Grading Annotation Check",
        description: "Annotate grading issue",
        points: 10,
        ordinal: 0,
        is_annotation: true,
        is_required: false,
        is_comment_required: false,
        student_visibility: "always",
        data: null
      }
    ];
    Object.assign(mockState.checksByCriteria[1000][0], {
      rubric_criteria_id: 1000,
      annotation_target: "file"
    });
    mockState.checksByCriteria[2000] = [
      {
        id: 20001,
        name: "Self Annotation Check",
        description: "Annotate your code",
        points: 5,
        ordinal: 0,
        is_annotation: true,
        is_required: false,
        is_comment_required: false,
        student_visibility: "always",
        data: null
      }
    ];
    Object.assign(mockState.checksByCriteria[2000][0], {
      rubric_criteria_id: 2000,
      annotation_target: "file"
    });

    function AnnotationProbe() {
      const { menuActions } = useRubricAnnotationActions({ id: 1, name: "Main.java" } as SubmissionFile);
      return <div data-testid="action-labels">{menuActions.map((a) => a.label).join(",")}</div>;
    }

    // With BOTH grading (101) and locked self-review (201) writable, active self-review falls back
    // to grading review annotations instead of offering self-review checks or returning empty.
    mockState.writableReviewIds = [101, 201];
    const { rerender } = render(<AnnotationProbe />);
    expect(screen.getByTestId("action-labels").textContent).toContain("Grading Annotation Check");
    expect(screen.getByTestId("action-labels").textContent).not.toContain("Self Annotation Check");

    // When ONLY the locked self-review is writable, no annotation actions are offered while locked.
    mockState.writableReviewIds = [201];
    rerender(<AnnotationProbe />);
    expect(screen.getByTestId("action-labels").textContent).toBe("");

    // Once unlocked, self-review annotation actions become available.
    mockState.staffSelfReviewUnlocked = true;
    rerender(<AnnotationProbe />);
    expect(screen.getByTestId("action-labels").textContent).toContain("Self Annotation Check");
  });

  it("does not lock the self-review rubric for a student taking their own self-review", () => {
    mockState.role = "student";
    mockState.rubrics = [{ id: 20, name: "Self-Review Rubric", review_round: "self-review" }];
    mockState.activeReviewAssignment = { id: 77, rubric_id: 20, submission_review_id: 201, completed_at: null };
    mockState.activeSubmissionReviewId = 201;

    render(
      <ChakraProvider value={defaultSystem}>
        <SidebarHarness />
      </ChakraProvider>
    );

    expect(screen.queryByText("Student self-review (read-only)")).not.toBeInTheDocument();
    expect(getCheckboxInput("Self Check A (+5)")).not.toBeDisabled();
  });

  it("renders RubricSidebar in rubric-editor preview mode without SubmissionContext (does not call useWritableSubmissionReviews)", () => {
    mockState.role = "instructor";
    mockState.hasSubmission = false;
    mockState.canGradeSubmissions = true;
    mockState.canReleaseGrades = true;

    render(
      <ChakraProvider value={defaultSystem}>
        <RubricSidebar rubricId={20} />
      </ChakraProvider>
    );

    expect(screen.getByText("Self-Review Rubric")).toBeInTheDocument();
    expect(screen.queryByText("Student self-review (read-only)")).not.toBeInTheDocument();
  });
});
