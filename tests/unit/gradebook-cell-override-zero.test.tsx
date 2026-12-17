/**
 * Regression tests for H-2: a `0` score_override (such as the one written by
 * "Convert Missing to 0" from #1433) must remain visible to staff in
 * GradebookCell — showing both the red `*` override indicator (`isSpecial`)
 * and the override tooltip advice (including `score === 0` as the original
 * score rather than `undefined`).
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import GradebookCell from "@/app/course/[course_id]/manage/gradebook/gradebookCell";
import type { GradebookColumn, GradebookColumnStudent } from "@/utils/supabase/DatabaseTypes";
import type { ReactNode } from "react";

const STUDENT_ID = "student-profile-1";

let mockColumn: GradebookColumn;
let mockStudentCell: GradebookColumnStudent | undefined;
let mockCanShowGrade = true;

const mockController = {
  getRendererForColumn:
    () =>
    (params: {
      score?: number | null;
      score_override?: number | null;
      is_missing?: boolean;
      max_score?: number | null;
    }) => {
      if (params.is_missing) return "Missing";
      const val = params.score_override ?? params.score;
      return val == null ? "-" : String(val);
    }
};

jest.mock("@/hooks/useGradebook", () => ({
  useGradebookController: () => mockController,
  useGradebookColumn: () => mockColumn,
  useGradebookColumnStudent: () => mockStudentCell
}));

jest.mock("@/hooks/useCourseController", () => ({
  useCanShowGradeFor: () => mockCanShowGrade
}));

jest.mock("@/app/course/[course_id]/manage/gradebook/GradebookPopoverProvider", () => ({
  useGradebookPopover: () => ({ openAt: jest.fn(), close: jest.fn() })
}));

jest.mock("@/components/ui/color-mode", () => ({
  useColorMode: () => ({ colorMode: "light" })
}));

// Render tooltip content inline when Tooltip is mounted (only when hovered && scoreAdvice is set),
// avoiding Chakra portal timing quirks in jsdom while still asserting exact tooltip text.
jest.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ content, children }: { content: ReactNode; children: ReactNode }) => (
    <>
      {children}
      <div data-testid="gradebook-cell-tooltip">{content}</div>
    </>
  )
}));

function makeColumn(overrides: Partial<GradebookColumn> = {}): GradebookColumn {
  return {
    id: 10,
    name: "HW 1",
    slug: "assignment-hw1",
    max_score: 100,
    score_expression: null,
    render_expression: null,
    released: false,
    instructor_only: false,
    ...overrides
  } as unknown as GradebookColumn;
}

function makeCell(overrides: Partial<GradebookColumnStudent> = {}): GradebookColumnStudent {
  return {
    id: 100,
    class_id: 1,
    gradebook_id: 1,
    gradebook_column_id: 10,
    student_id: STUDENT_ID,
    is_private: true,
    score: null,
    score_override: null,
    score_override_note: null,
    is_missing: false,
    is_excused: false,
    is_droppable: false,
    is_recalculating: false,
    released: false,
    incomplete_values: null,
    ...overrides
  } as unknown as GradebookColumnStudent;
}

function renderCell() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <GradebookCell columnId={10} studentId={STUDENT_ID} />
    </ChakraProvider>
  );
}

beforeEach(() => {
  mockColumn = makeColumn();
  mockStudentCell = makeCell();
  mockCanShowGrade = true;
});

describe("GradebookCell — score_override === 0 and score === 0 handling (H-2)", () => {
  it("shows the override indicator and tooltip when score_override is 0 and score is null (manual column)", () => {
    mockStudentCell = makeCell({
      score: null,
      score_override: 0,
      score_override_note: "Missing value converted to 0"
    });

    renderCell();

    expect(screen.getByText("*")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();

    fireEvent.mouseEnter(screen.getByRole("gridcell"));
    const tooltip = screen.getByTestId("gradebook-cell-tooltip");
    expect(tooltip).toHaveTextContent(
      "This column has been overridden from undefined to 0 with note: Missing value converted to 0"
    );
  });

  it("shows the override indicator and tooltip when score_override is 0 on a calculated column (Convert Missing to 0)", () => {
    mockColumn = makeColumn({ score_expression: "assignments('hw1')" });
    mockStudentCell = makeCell({
      score: null,
      score_override: 0,
      score_override_note: "Missing value converted to 0"
    });

    renderCell();

    expect(screen.getByText("*")).toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();

    fireEvent.mouseEnter(screen.getByRole("gridcell"));
    const tooltip = screen.getByTestId("gradebook-cell-tooltip");
    expect(tooltip).toHaveTextContent("This column is automatically calculated.");
    expect(tooltip).toHaveTextContent(
      "This column has been overridden from undefined to 0 with note: Missing value converted to 0"
    );
  });

  it("shows original score 0 (not undefined) when score is 0 and score_override is 0", () => {
    mockStudentCell = makeCell({ score: 0, score_override: 0 });

    renderCell();

    expect(screen.getByText("*")).toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole("gridcell"));
    expect(screen.getByTestId("gradebook-cell-tooltip")).toHaveTextContent(
      "This column has been overridden from 0 to 0"
    );
  });

  it("shows original score 0 (not undefined) when score is 0 and score_override is non-zero", () => {
    mockStudentCell = makeCell({ score: 0, score_override: 10 });

    renderCell();

    expect(screen.getByText("*")).toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole("gridcell"));
    expect(screen.getByTestId("gradebook-cell-tooltip")).toHaveTextContent(
      "This column has been overridden from 0 to 10"
    );
  });

  it("shows the override indicator and tooltip when score_override is 0 and score is non-zero", () => {
    mockStudentCell = makeCell({ score: 85, score_override: 0 });

    renderCell();

    expect(screen.getByText("*")).toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole("gridcell"));
    expect(screen.getByTestId("gradebook-cell-tooltip")).toHaveTextContent(
      "This column has been overridden from 85 to 0"
    );
  });

  it("does not show the override indicator or override tooltip when score_override is null and not excused", () => {
    mockStudentCell = makeCell({ score: 0, score_override: null, is_excused: false, released: true });

    renderCell();

    expect(screen.queryByText("*")).not.toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole("gridcell"));
    expect(screen.queryByTestId("gradebook-cell-tooltip")).not.toBeInTheDocument();
  });

  it("shows unreleased visibility advice without override indicator or override text when score is 0 and unreleased", () => {
    mockStudentCell = makeCell({ score: 0, score_override: null, is_excused: false, released: false });

    renderCell();

    expect(screen.queryByText("*")).not.toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole("gridcell"));
    const tooltip = screen.getByTestId("gradebook-cell-tooltip");
    expect(tooltip).toHaveTextContent("Students currently see: In Progress (not yet released).");
    expect(tooltip).not.toHaveTextContent(/overridden/i);
  });

  it("keeps the override indicator visible alongside the incomplete-values indicator on calculated cells", () => {
    mockColumn = makeColumn({ score_expression: "mean(gradebook_columns('quiz-*'))" });
    mockStudentCell = makeCell({
      score: null,
      score_override: 0,
      score_override_note: "Missing value converted to 0",
      incomplete_values: { missing: { gradebook_columns: ["quiz-3"] } }
    });

    renderCell();

    expect(screen.getByTestId("override-indicator")).toBeInTheDocument();
    expect(screen.getByTestId("incomplete-indicator")).toBeInTheDocument();

    fireEvent.mouseEnter(screen.getByRole("gridcell"));
    const tooltip = screen.getByTestId("gradebook-cell-tooltip");
    expect(tooltip).toHaveTextContent("This column is automatically calculated.");
    expect(tooltip).toHaveTextContent(
      "This column has been overridden from undefined to 0 with note: Missing value converted to 0"
    );
    expect(tooltip).toHaveTextContent("This calculated column is missing these values: quiz-3");
  });

  it("still shows the special indicator when is_excused is true with score_override null", () => {
    mockStudentCell = makeCell({ score: null, score_override: null, is_excused: true });

    renderCell();

    expect(screen.getByTestId("override-indicator")).toBeInTheDocument();
  });
});
