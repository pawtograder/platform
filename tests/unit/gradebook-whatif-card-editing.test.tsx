/**
 * Issue #1008 (re-click reopening the editor) and the card side of #988 (which incomplete-values
 * advice the card shows).
 *
 * The What-If input closes on blur, and the card opens the editor on click. Pressing the card
 * while editing blurs the input (closing it) and the click that follows reopened it; pressing the
 * card while editing must now leave the editor closed.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { WhatIf } from "@/app/course/[course_id]/gradebook/whatIf";
import type { IncompleteValuesAdvice } from "@/hooks/useGradebookWhatIf";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";

const STUDENT_ID = "student-profile-1";

// Stable references: WhatIf memoizes on the arrays these hooks return (see gradebook-score-cell-a11y).
const column = {
  id: 1,
  name: "Quiz One",
  slug: "quiz-one",
  sort_order: 1,
  max_score: 100,
  render_expression: null,
  description: "",
  dependencies: null,
  released: true
} as unknown as GradebookColumn;
const columns = [column];
const noGroups: never[] = [];
const noPolicy = { policy: null, raw: null, error: null };
let studentGrade: {
  score: number | null;
  score_override: number | null;
  released: boolean;
  is_missing: boolean;
  is_excused: boolean;
  incomplete_values: IncompleteValuesAdvice | null;
};
const controller = {
  columns,
  subscribeColumnsForStudent: () => () => {},
  getGradebookColumnStudent: () => studentGrade,
  getRendererForColumn: () => () => "80"
};
let simulatedIncompleteValues: IncompleteValuesAdvice | null | undefined;
const whatIfController = {
  setWhatIfGrade: jest.fn(),
  clearGrade: jest.fn(),
  clearAll: jest.fn(),
  getUserSetColumnIds: () => [],
  getWhatIfIncompleteValues: () => simulatedIncompleteValues,
  subscribe: () => () => {},
  getGrade: () => undefined
};

jest.mock("@/hooks/useGradebook", () => ({
  useGradebookColumns: () => columns,
  useGradebookColumnGroups: () => noGroups,
  useGradebookTopics: () => noGroups,
  useGradebookGradingPolicy: () => noPolicy,
  useGradebookColumn: () => column,
  useGradebookColumnStudent: () => studentGrade,
  useGradebookController: () => controller,
  useAssignmentIdsForColumn: () => [],
  useLinkToAssignment: () => null,
  useSubmissionIDForColumn: () => ({ status: "not-an-assignment" })
}));

jest.mock("@/hooks/useStudentSubmissionFeedback", () => ({
  StudentSubmissionFeedbackProvider: ({ children }: { children?: unknown }) => children,
  useAssignmentFeedbackSummary: () => undefined
}));

jest.mock("@/hooks/useCourseFeatures", () => ({
  useCourseFeature: () => false,
  useGradebookWhatIfFeatureEnabled: () => true
}));

jest.mock("@/hooks/useGradebookWhatIf", () => ({
  GradebookWhatIfProvider: ({ children }: { children: React.ReactNode }) => children,
  useGradebookWhatIf: () => whatIfController,
  useWhatIfGrade: () => undefined
}));

jest.mock("@/components/ui/markdown", () => ({
  __esModule: true,
  default: ({ children }: { children?: string }) => <span>{children ?? ""}</span>
}));

function renderGradebook() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <WhatIf private_profile_id={STUDENT_ID} whatIfEnabled={true} />
    </ChakraProvider>
  );
}

const editor = () => screen.queryByRole("spinbutton", { name: "Hypothetical grade for Quiz One" });
const heading = () => screen.getByRole("heading", { name: "Quiz One" });

beforeEach(() => {
  studentGrade = {
    score: 80,
    score_override: null,
    released: true,
    is_missing: false,
    is_excused: false,
    incomplete_values: null
  };
  simulatedIncompleteValues = undefined;
});

describe("What-If card editing (#1008)", () => {
  it("opens the editor when the card is clicked", async () => {
    const user = userEvent.setup();
    renderGradebook();
    expect(editor()).toBeNull();
    await user.click(heading());
    expect(editor()).toHaveFocus();
  });

  it("closes the editor, and keeps it closed, when the card is clicked while editing", async () => {
    const user = userEvent.setup();
    renderGradebook();
    await user.click(heading());
    expect(editor()).not.toBeNull();
    // mousedown blurs the input (closing it); the click that follows must not reopen it.
    await user.click(heading());
    expect(editor()).toBeNull();
    // The next click opens it again.
    await user.click(heading());
    expect(editor()).not.toBeNull();
  });

  it("closes the editor when the hint text under the input is clicked", async () => {
    const user = userEvent.setup();
    renderGradebook();
    await user.click(heading());
    await user.click(screen.getByText("Simulate your grade based on a hypothetical grade for this item."));
    expect(editor()).toBeNull();
  });

  it("keeps the editor open when the input itself is clicked", async () => {
    const user = userEvent.setup();
    renderGradebook();
    await user.click(heading());
    await user.click(editor()!);
    expect(editor()).toHaveFocus();
  });

  it.each(["{Escape}", "{Enter}"])("closes on %s and the card opens it again", async (key) => {
    const user = userEvent.setup();
    renderGradebook();
    await user.click(heading());
    await user.keyboard(key);
    expect(editor()).toBeNull();
    await user.click(heading());
    expect(editor()).not.toBeNull();
  });

  it("opens from the edit button, and the card click after closing still opens it", async () => {
    const user = userEvent.setup();
    renderGradebook();
    await user.click(screen.getByRole("button", { name: "Edit hypothetical grade for Quiz One" }));
    expect(editor()).toHaveFocus();
    await user.click(heading());
    expect(editor()).toBeNull();
    await user.click(heading());
    expect(editor()).not.toBeNull();
  });
});

describe("What-If card incomplete-values banner (#988)", () => {
  const stored: IncompleteValuesAdvice = { missing: { gradebook_columns: ["hw-1", "hw-1", "hw-1"] } };

  it("shows the stored advice, deduplicated, when the column is not simulated", () => {
    studentGrade = { ...studentGrade, incomplete_values: stored };
    renderGradebook();
    expect(screen.getByText("Incomplete: 1 missing")).toBeInTheDocument();
  });

  it("hides the banner when the simulation finds nothing missing", () => {
    studentGrade = { ...studentGrade, incomplete_values: stored };
    simulatedIncompleteValues = null;
    renderGradebook();
    expect(screen.queryByText(/Incomplete:/)).toBeNull();
    expect(screen.queryByText(/Projected/)).toBeNull();
  });

  it("shows the simulated advice instead of the stored one", () => {
    studentGrade = { ...studentGrade, incomplete_values: stored };
    simulatedIncompleteValues = { missing: { gradebook_columns: ["hw-1", "hw-2", "hw-2"] } };
    renderGradebook();
    expect(screen.getByText("Incomplete: 2 missing")).toBeInTheDocument();
  });
});
