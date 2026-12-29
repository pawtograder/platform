/**
 * The feedback indicators added for #1483 render released scores. The bug reporter never
 * string-matches grades (`lib/bugReport/variants.ts`), so every element that shows one must sit
 * under `data-report-block`, which the recorder replaces with an empty placeholder.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { WhatIf } from "@/app/course/[course_id]/gradebook/whatIf";
import {
  otherFeedbackDetail,
  otherFeedbackSentence,
  SubmissionHeaderNotice,
  SubmissionNoticeChips,
  SubmissionNoticeStrip
} from "@/components/submissions/submission-header-notices";
import {
  StatusChips,
  submissionIdsBehindFeedback,
  submissionStatusChips
} from "@/components/submissions/submission-switcher";
import { submissionUrl } from "@/app/course/[course_id]/assignments/[assignment_id]/submissions/[submissions_id]/utils";
import { AssignmentFeedbackSummary } from "@/lib/studentSubmissionFeedback";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";

const BLOCK = "[data-report-block]";

type SubmissionStatusChipsReview = NonNullable<Parameters<typeof submissionStatusChips>[0]["submission_reviews"]>;

const summary: AssignmentFeedbackSummary = {
  assignmentId: 7,
  totalPoints: 100,
  active: { submissionId: 2, ordinal: 2, hasFeedback: false },
  graded: [
    {
      submissionId: 1,
      ordinal: 1,
      isActive: false,
      relationToActive: "earlier",
      gradingReleased: true,
      score: 77,
      releasedAt: null
    }
  ],
  latestPriorGraded: {
    submissionId: 1,
    ordinal: 1,
    isActive: false,
    relationToActive: "earlier",
    gradingReleased: true,
    score: 77,
    releasedAt: null
  }
};

// Stable references: `WhatIf` memoizes on these, and a fresh array per call re-renders forever.
const mockColumn = {
  id: 1,
  class_id: 3,
  name: "Assignment 1",
  slug: "assignment-1",
  sort_order: 1,
  max_score: 100,
  render_expression: null,
  description: "",
  dependencies: { assignments: [7] },
  released: true
} as unknown as GradebookColumn;
const mockColumns = [mockColumn];
const mockNone: never[] = [];
const mockAssignmentIds = [7];
const mockGrade = {
  score: 0,
  score_override: null,
  released: true,
  is_missing: false,
  is_excused: false,
  incomplete_values: null
};
const mockStatus = { status: "found" };
const mockController = {
  class_id: 3,
  columns: mockColumns,
  getGradebookColumnStudent: () => mockGrade,
  getColumnsForStudent: () => [{ ...mockGrade, gradebook_column_id: mockColumn.id }],
  subscribeColumnsForStudent: () => () => {},
  getRendererForColumn: () => () => ""
};
const mockWhatIf = {
  setWhatIfGrade: () => {},
  clearGrade: () => {},
  getWhatIfIncompleteValues: () => undefined,
  subscribe: () => () => {},
  getGrade: () => undefined,
  getUserSetColumnIds: () => [],
  clearAll: () => {}
};
const mockPolicy = { policy: null, raw: null, error: null };
const mockSummary = summary;

jest.mock("@/hooks/useGradebook", () => ({
  useGradebookColumns: () => mockColumns,
  useGradebookColumnGroups: () => mockNone,
  useGradebookTopics: () => mockNone,
  useGradebookGradingPolicy: () => mockPolicy,
  useGradebookColumn: () => mockColumn,
  useGradebookColumnStudent: () => mockGrade,
  useGradebookController: () => mockController,
  useAssignmentIdsForColumn: () => mockAssignmentIds,
  useLinkToAssignment: () => null,
  useSubmissionIDForColumn: () => mockStatus
}));

jest.mock("@/hooks/useStudentSubmissionFeedback", () => ({
  StudentSubmissionFeedbackProvider: ({ children }: { children?: unknown }) => children,
  useAssignmentFeedbackSummary: () => mockSummary
}));

jest.mock("@/hooks/useCourseFeatures", () => ({
  useCourseFeature: () => false,
  useGradebookWhatIfFeatureEnabled: () => true
}));

jest.mock("@/hooks/useGradebookWhatIf", () => ({
  GradebookWhatIfProvider: ({ children }: { children: React.ReactNode }) => children,
  useGradebookWhatIf: () => mockWhatIf,
  useWhatIfGrade: () => undefined
}));

jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: string }) => <span>{children ?? ""}</span>
}));

describe("gradebook prior-feedback indicator", () => {
  it("blocks the button whose label carries the earlier score", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <WhatIf private_profile_id="student" whatIfEnabled={false} />
      </ChakraProvider>
    );
    const indicator = screen.getByRole("button", { name: /Your earlier submission #1 was graded 77\/100/ });
    expect(indicator.getAttribute("aria-label")).toContain("77/100");
    expect(indicator.closest(BLOCK)).not.toBeNull();
  });

  it("blocks the tooltip content, which carries the same score", async () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <WhatIf private_profile_id="student" whatIfEnabled={false} />
      </ChakraProvider>
    );
    // Ark opens a tooltip on focus only when focus is keyboard-visible.
    fireEvent.keyDown(document.body, { key: "Tab" });
    fireEvent.focus(screen.getByRole("button", { name: /Your earlier submission #1 was graded 77\/100/ }));
    const tooltip = await waitFor(() => screen.getByRole("tooltip", { hidden: true }));
    const text = within(tooltip).getByText(/77\/100/);
    expect(text.closest(BLOCK)).not.toBeNull();
  });
});

describe("submission header status chips (#1486)", () => {
  const review = {
    completed_at: "2026-12-01T00:00:00Z",
    released: true,
    total_score: 90,
    per_student_grading_totals: { a: 90, b: 70 },
    individual_scores: null
  } as unknown as SubmissionStatusChipsReview;

  it("gives staff no single score for a split-graded group submission", () => {
    const chips = submissionStatusChips(
      { id: 1, is_active: true, is_not_graded: false, submission_reviews: review },
      { isStaff: true, hideUnreleased: false, scoreProfileId: null, totalPoints: 100 }
    );
    expect(chips.find((c) => c.key === "graded")?.label).toBe("Graded");
  });

  it("gives a group member their own total", () => {
    const chips = submissionStatusChips(
      { id: 1, is_active: true, is_not_graded: false, submission_reviews: review },
      { isStaff: false, hideUnreleased: false, scoreProfileId: "b", totalPoints: 100 }
    );
    expect(chips.find((c) => c.key === "graded")?.label).toBe("Graded 70/100");
  });

  it("treats a released review with null completed_at as graded (under ReportBlock) without Not released", () => {
    const releasedWithoutCompletion = {
      completed_at: null,
      released: true,
      total_score: 85,
      per_student_grading_totals: null,
      individual_scores: null
    } as unknown as SubmissionStatusChipsReview;

    for (const opts of [
      { isStaff: false, hideUnreleased: false, scoreProfileId: "a", totalPoints: 100 },
      { isStaff: false, hideUnreleased: true, scoreProfileId: "a", totalPoints: 100 },
      { isStaff: true, hideUnreleased: false, scoreProfileId: "a", totalPoints: 100 }
    ]) {
      const chips = submissionStatusChips(
        { id: 1, is_active: true, is_not_graded: false, submission_reviews: releasedWithoutCompletion },
        opts
      );
      expect(chips.find((c) => c.key === "ungraded")).toBeUndefined();
      expect(chips.find((c) => c.key === "unreleased")).toBeUndefined();
      expect(chips.find((c) => c.key === "graded")).toMatchObject({ label: "Graded 85/100", hasGrade: true });
    }

    const renderedChips = submissionStatusChips(
      { id: 1, is_active: true, is_not_graded: false, submission_reviews: releasedWithoutCompletion },
      { isStaff: false, hideUnreleased: false, scoreProfileId: "a", totalPoints: 100 }
    );
    render(
      <ChakraProvider value={defaultSystem}>
        <StatusChips chips={renderedChips} />
      </ChakraProvider>
    );
    expect(screen.getByText("Graded 85/100").closest(BLOCK)).not.toBeNull();
  });

  it("distinguishes completed-unreleased reviews for staff while hiding them under hideUnreleased", () => {
    const completedUnreleased = {
      completed_at: "2026-12-01T00:00:00Z",
      released: false,
      total_score: 85,
      per_student_grading_totals: null,
      individual_scores: null
    } as unknown as SubmissionStatusChipsReview;

    const staffChips = submissionStatusChips(
      { id: 1, is_active: true, is_not_graded: false, submission_reviews: completedUnreleased },
      { isStaff: true, hideUnreleased: false, scoreProfileId: "a", totalPoints: 100 }
    );
    expect(staffChips.find((c) => c.key === "graded")).toMatchObject({ label: "Graded 85/100", hasGrade: true });
    expect(staffChips.find((c) => c.key === "unreleased")?.label).toBe("Not released");

    const viewAsStudentChips = submissionStatusChips(
      { id: 1, is_active: true, is_not_graded: false, submission_reviews: completedUnreleased },
      { isStaff: false, hideUnreleased: true, scoreProfileId: "a", totalPoints: 100 }
    );
    expect(viewAsStudentChips.find((c) => c.key === "graded")).toBeUndefined();
    expect(viewAsStudentChips.find((c) => c.key === "ungraded")?.label).toBe("Not graded yet");
  });

  it("shows Not graded yet (and Feedback when present) for incomplete unreleased reviews", () => {
    const incompleteUnreleased = {
      completed_at: null,
      released: false,
      total_score: 0,
      per_student_grading_totals: null,
      individual_scores: null
    } as unknown as SubmissionStatusChipsReview;

    const chips = submissionStatusChips(
      { id: 7, is_active: true, is_not_graded: false, submission_reviews: incompleteUnreleased },
      {
        isStaff: true,
        hideUnreleased: false,
        scoreProfileId: "a",
        totalPoints: 100,
        feedback: new Map([[7, { gradingReleased: false, score: null }]])
      }
    );
    expect(chips.find((c) => c.key === "graded")).toBeUndefined();
    expect(chips.find((c) => c.key === "ungraded")?.label).toBe("Not graded yet");
    expect(chips.find((c) => c.key === "feedback")?.label).toBe("Feedback");
  });

  it("trusts a grading release the feedback lookup saw before the header refetched (#1486 R5)", () => {
    const staleUnreleased = {
      completed_at: null,
      released: false,
      total_score: 0,
      per_student_grading_totals: null,
      individual_scores: null
    } as unknown as SubmissionStatusChipsReview;
    const feedback = new Map([[7, { gradingReleased: true, score: 88 }]]);
    const sub = { id: 7, is_active: true, is_not_graded: false, submission_reviews: staleUnreleased };

    const studentChips = submissionStatusChips(sub, {
      isStaff: false,
      hideUnreleased: false,
      scoreProfileId: "a",
      totalPoints: 100,
      feedback
    });
    expect(studentChips.map((c) => c.key)).toEqual(["active", "graded"]);
    expect(studentChips.find((c) => c.key === "graded")).toMatchObject({ label: "Graded 88/100", hasGrade: true });

    const staffChips = submissionStatusChips(
      { ...sub, submission_reviews: { ...staleUnreleased, completed_at: "2026-12-01T00:00:00Z", total_score: 88 } },
      { isStaff: true, hideUnreleased: false, scoreProfileId: "a", totalPoints: 100, feedback }
    );
    expect(staffChips.find((c) => c.key === "unreleased")).toBeUndefined();

    // No header row at all yet (a review the header query hasn't returned).
    const noReviewChips = submissionStatusChips(
      { id: 7, is_active: false, is_not_graded: false, submission_reviews: null },
      { isStaff: false, hideUnreleased: false, scoreProfileId: "a", totalPoints: null, feedback }
    );
    expect(noReviewChips.map((c) => c.label)).toEqual(["Graded 88"]);
  });

  it("lists header rows that lag a release the feedback lookup reports", () => {
    const review = (released: boolean) =>
      ({ released, completed_at: null, total_score: 0 }) as unknown as SubmissionStatusChipsReview;
    const rows = [
      { id: 1, submission_reviews: review(false) },
      { id: 2, submission_reviews: review(true) },
      { id: 3, submission_reviews: null },
      { id: 4, submission_reviews: review(false) }
    ];
    const feedback = new Map([
      [1, { gradingReleased: true }],
      [2, { gradingReleased: true }],
      [3, { gradingReleased: true }],
      [4, { gradingReleased: false }]
    ]);
    expect(submissionIdsBehindFeedback(rows, feedback)).toEqual([1, 3]);
    expect(submissionIdsBehindFeedback(rows, undefined)).toEqual([]);
  });

  it("reconciles a corrected released score when the feedback lookup is newer than the header (#1486 R6)", () => {
    const staleReleased = {
      completed_at: "2026-12-01T00:00:00Z",
      released: true,
      total_score: 70,
      per_student_grading_totals: null,
      individual_scores: null
    } as unknown as SubmissionStatusChipsReview;
    const feedback = new Map([[7, { gradingReleased: true, score: 85 }]]);
    const sub = { id: 7, is_active: true, is_not_graded: false, submission_reviews: staleReleased };

    const chips = submissionStatusChips(sub, {
      isStaff: false,
      hideUnreleased: false,
      scoreProfileId: "a",
      totalPoints: 100,
      feedback
    });
    expect(chips.find((c) => c.key === "graded")).toMatchObject({ label: "Graded 85/100", hasGrade: true });
    expect(submissionIdsBehindFeedback([{ id: 7, submission_reviews: staleReleased }], feedback, "a")).toEqual([7]);

    const matchingFeedback = new Map([[7, { gradingReleased: true, score: 70 }]]);
    expect(submissionIdsBehindFeedback([{ id: 7, submission_reviews: staleReleased }], matchingFeedback, "a")).toEqual(
      []
    );
  });

  it("preserves the staff /grade/assignments route in submissionUrl when graderInterface is true (#1486 R6)", () => {
    expect(
      submissionUrl({
        courseId: 10,
        assignmentId: 20,
        submissionId: 30,
        subPage: "files",
        reviewAssignmentId: 40,
        graderInterface: true
      })
    ).toBe("/course/10/grade/assignments/20/submissions/30/files?review_assignment_id=40");
    expect(
      submissionUrl({
        courseId: 10,
        assignmentId: 20,
        submissionId: 30,
        subPage: null,
        graderInterface: false
      })
    ).toBe("/course/10/assignments/20/submissions/30");
  });

  it("blocks the graded chip and leaves the others readable", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <StatusChips
          chips={[
            { key: "active", label: "Active", colorPalette: "green" },
            { key: "graded", label: "Graded 70/100", colorPalette: "blue", hasGrade: true }
          ]}
        />
      </ChakraProvider>
    );
    expect(screen.getByText("Graded 70/100").closest(BLOCK)).not.toBeNull();
    expect(screen.getByText("Active").closest(BLOCK)).toBeNull();
  });
});

describe("submission header notices (#1486)", () => {
  // jsdom has no ResizeObserver; Chakra's popover positioning uses it (same shim as the survey tests).
  beforeAll(() => {
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  const notice: SubmissionHeaderNotice = {
    id: "feedback-elsewhere",
    tone: "info",
    title: "Feedback was released on submission #1",
    body: "#1 was graded 77/100."
  };

  it("blocks the strip's body, which can carry a grade", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionNoticeStrip notices={[{ ...notice, prominent: true }]} />
      </ChakraProvider>
    );
    expect(screen.getByText("#1 was graded 77/100.").closest(BLOCK)).not.toBeNull();
    expect(screen.getByText(notice.title).closest(BLOCK)).toBeNull();
  });

  it("blocks the body in a chip's portalled popover", async () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionNoticeChips notices={[notice]} />
      </ChakraProvider>
    );
    fireEvent.click(screen.getByTestId("submission-notice-feedback-elsewhere"));
    const body = await waitFor(() => screen.getByText("#1 was graded 77/100."));
    expect(body.closest(BLOCK)).not.toBeNull();
  });

  it("blocks the body in a linked chip's portalled tooltip", async () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionNoticeChips notices={[{ ...notice, action: { label: "View", href: "/x" } }]} />
      </ChakraProvider>
    );
    fireEvent.keyDown(document.body, { key: "Tab" });
    fireEvent.focus(screen.getByTestId("submission-notice-feedback-elsewhere"));
    const tooltip = await waitFor(() => screen.getByRole("tooltip", { hidden: true }));
    expect(within(tooltip).getByText("#1 was graded 77/100.").closest(BLOCK)).not.toBeNull();
  });
  it("lists a link to every other feedback-bearing submission in the popover, under ReportBlock", async () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionNoticeChips
          notices={[
            {
              ...notice,
              title: "Feedback was released on 2 other submissions",
              body: (
                <ul>
                  <li>
                    <a href="/s/1">View feedback on #1 (graded 77/100)</a>
                  </li>
                  <li>
                    <a href="/s/4">View feedback on #4 (released comments)</a>
                  </li>
                </ul>
              )
            }
          ]}
        />
      </ChakraProvider>
    );
    fireEvent.click(screen.getByTestId("submission-notice-feedback-elsewhere"));
    const first = await waitFor(() => screen.getByRole("link", { name: /#1 \(graded 77\/100\)/ }));
    const second = screen.getByRole("link", { name: /#4/ });
    expect(first.getAttribute("href")).toBe("/s/1");
    expect(second.getAttribute("href")).toBe("/s/4");
    expect(first.closest(BLOCK)).not.toBeNull();
  });

  it("distinguishes split-graded group releases from comment-only feedback in both notice variants", () => {
    // Staff viewing a split-graded group submission gets gradingReleased=true with score=null.
    expect(otherFeedbackDetail({ gradingReleased: true, score: null }, 100)).toBe("graded");
    expect(otherFeedbackSentence({ ordinal: 2, gradingReleased: true, score: null }, 100)).toBe("#2 was graded.");

    // Released grade with a displayable score.
    expect(otherFeedbackDetail({ gradingReleased: true, score: 77 }, 100)).toBe("graded 77/100");
    expect(otherFeedbackSentence({ ordinal: 1, gradingReleased: true, score: 77 }, 100)).toBe("#1 was graded 77/100.");
    expect(otherFeedbackDetail({ gradingReleased: true, score: 77 }, null)).toBe("graded 77");
    expect(otherFeedbackSentence({ ordinal: 1, gradingReleased: true, score: 77 }, null)).toBe("#1 was graded 77.");

    // Comment-only released feedback (e.g. a code walk, grading review not released).
    expect(otherFeedbackDetail({ gradingReleased: false, score: null }, 100)).toBe("released comments");
    expect(otherFeedbackSentence({ ordinal: 4, gradingReleased: false, score: null }, 100)).toBe(
      "#4 has released comments."
    );
  });
});
