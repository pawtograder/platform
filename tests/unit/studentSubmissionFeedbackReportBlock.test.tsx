/**
 * The feedback indicators added for #1483 render released scores. The bug reporter never
 * string-matches grades (`lib/bugReport/variants.ts`), so every element that shows one must sit
 * under `data-report-block`, which the recorder replaces with an empty placeholder.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { WhatIf } from "@/app/course/[course_id]/gradebook/whatIf";
import { GradedSubmissionsBanner } from "@/components/submissions/graded-submissions-banner";
import { AssignmentFeedbackSummary } from "@/lib/studentSubmissionFeedback";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";

const BLOCK = "[data-report-block]";

const summary: AssignmentFeedbackSummary = {
  assignmentId: 7,
  totalPoints: 100,
  active: { submissionId: 2, ordinal: 2, hasFeedback: false },
  graded: [{ submissionId: 1, ordinal: 1, isActive: false, relationToActive: "earlier", score: 77, releasedAt: null }],
  latestPriorGraded: {
    submissionId: 1,
    ordinal: 1,
    isActive: false,
    relationToActive: "earlier",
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
  getIncompleteValues: () => undefined,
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

describe("GradedSubmissionsBanner", () => {
  it("blocks every label that carries a score", () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <GradedSubmissionsBanner summary={summary} currentSubmissionId={2} courseId={3} graderInterface={false} />
      </ChakraProvider>
    );
    const link = within(screen.getByRole("region", { name: "Graded submissions" })).getByRole("link", {
      name: "Submission #1 — 77/100"
    });
    expect(link.closest(BLOCK)).not.toBeNull();
  });
});
