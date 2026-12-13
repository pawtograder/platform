/**
 * The feedback indicators added for #1483 render released scores. The bug reporter never
 * string-matches grades (`lib/bugReport/variants.ts`), so every element that shows one must sit
 * under `data-report-block`, which the recorder replaces with an empty placeholder.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { WhatIf } from "@/app/course/[course_id]/gradebook/whatIf";
import {
  SubmissionHeaderNotice,
  SubmissionNoticeChips,
  SubmissionNoticeStrip
} from "@/components/submissions/submission-header-notices";
import { StatusChips, submissionStatusChips } from "@/components/submissions/submission-switcher";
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
const mockController = { class_id: 3, columns: mockColumns, getRendererForColumn: () => () => "" };
const mockWhatIf = { setWhatIfGrade: () => {}, clearGrade: () => {}, getIncompleteValues: () => undefined };
const mockSummary = summary;

jest.mock("@/hooks/useGradebook", () => ({
  useGradebookColumns: () => mockColumns,
  useGradebookColumnGroups: () => mockNone,
  useGradebookTopics: () => mockNone,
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
    const indicator = screen.getByTestId("prior-graded-indicator-1");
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
    fireEvent.focus(screen.getByTestId("prior-graded-indicator-1"));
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
});
