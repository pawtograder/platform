/**
 * Regression tests for H-5 and GH #841:
 * - Collapsed (normal) editor must run lightweight runtime validation so invalid
 *   expressions like `sum(5)` or bare multi-column `gradebook_columns("qa-quiz-*")`
 *   are flagged and block Save, while valid expressions keep `expression-ok-syntax`.
 * - Expanded Expression Builder previews bare `gradebook_columns("qa-quiz-3")`
 *   with the exact numeric score (17.75) and rendered value (B+) that the server stores.
 */
import * as mathjs from "mathjs";
import { minimatch } from "minimatch";
import { render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { ExpressionBuilder, shouldBlockSave } from "@/app/course/[course_id]/manage/gradebook/expressionBuilder";
import type { ValidationResult } from "@/lib/gradebookExpressionTester";

jest.mock("next/dynamic", () => () => {
  const MockMonaco = () => <div data-testid="mock-monaco" />;
  return MockMonaco;
});

jest.mock("@/components/ui/color-mode", () => ({
  useColorMode: () => ({ colorMode: "light" })
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useStaffErrorRole: () => "instructor"
}));

const COLUMNS = [
  { id: 1, slug: "qa-quiz-1", name: "Quiz 1", max_score: 20 },
  { id: 2, slug: "qa-quiz-3", name: "Quiz 3", max_score: 20 }
];

const STUDENTS = [
  {
    private_profile_id: "student-1",
    profiles: { name: "Student One", short_name: "S1" },
    users: { email: "s1@example.edu" }
  }
];

const mockController = {
  class_id: 1,
  columns: COLUMNS,
  assignments: [],
  getGradebookColumnStudent(colId: number, studentId: string) {
    if (studentId !== "student-1") return undefined;
    if (colId === 1) {
      return {
        id: 11,
        score: 15,
        score_override: null,
        is_missing: false,
        is_droppable: true,
        is_excused: false,
        is_private: true,
        released: true,
        incomplete_values: null
      };
    }
    if (colId === 2) {
      return {
        id: 12,
        score: 17.75,
        score_override: null,
        is_missing: false,
        is_droppable: true,
        is_excused: false,
        is_private: true,
        released: true,
        incomplete_values: null
      };
    }
    return undefined;
  },
  extractAndValidateDependencies(expr: string) {
    const parsed = mathjs.parse(expr);
    const deps: number[] = [];
    parsed.traverse((node) => {
      if (node.type !== "FunctionNode") return;
      const fn = node as mathjs.FunctionNode;
      if (fn.fn.name !== "gradebook_columns") return;
      const arg = fn.args[0];
      if (!arg || arg.type !== "ConstantNode") return;
      const slug = (arg as mathjs.ConstantNode).value;
      if (typeof slug !== "string") return;
      const matches = COLUMNS.filter((c) => minimatch(c.slug, slug));
      if (matches.length === 0) throw new Error(`Invalid dependency: ${slug}`);
      deps.push(...matches.map((m) => m.id));
    });
    return deps.length ? { gradebook_columns: deps } : null;
  }
};

let mockExpressionPrefix = "";

jest.mock("@/hooks/useGradebook", () => ({
  useGradebookController: () => mockController,
  useGradebookColumns: () => COLUMNS,
  useGradebookExpressionPrefix: () => mockExpressionPrefix
}));

jest.mock("@/hooks/useCourseController", () => ({
  useAllStudentRoles: () => STUDENTS
}));

function renderBuilder(props: {
  expression: string;
  isExpanded: boolean;
  renderExpression?: string;
  maxScore?: number;
  onValidationChange?: (v: ValidationResult) => void;
}) {
  return render(
    <ChakraProvider value={defaultSystem}>
      <ExpressionBuilder
        expression={props.expression}
        onExpressionChange={jest.fn()}
        editingColumnId={null}
        isExpanded={props.isExpanded}
        onExpandToggle={jest.fn()}
        math={mathjs}
        renderExpression={props.renderExpression}
        maxScore={props.maxScore}
        onValidationChange={props.onValidationChange}
      />
    </ChakraProvider>
  );
}

describe("ExpressionBuilder UI validation (H-5 & GH #841)", () => {
  beforeEach(() => {
    mockExpressionPrefix = "";
  });

  it("flags sum(5) and blocks Save even in the collapsed modal (#841)", async () => {
    let latestValidation: ValidationResult | null = null;
    renderBuilder({
      expression: "sum(5)",
      isExpanded: false,
      onValidationChange: (v) => {
        latestValidation = v;
      }
    });

    await waitFor(() => {
      expect(screen.getByTestId("expression-eval-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("expression-eval-error")).toHaveTextContent(/Sum called with non-array value/i);
    expect(shouldBlockSave(latestValidation, "sum(5)")).toBe(true);
  });

  it("flags bare multi-column glob gradebook_columns('qa-quiz-*') and blocks Save in collapsed mode", async () => {
    let latestValidation: ValidationResult | null = null;
    renderBuilder({
      expression: 'gradebook_columns("qa-quiz-*")',
      isExpanded: false,
      onValidationChange: (v) => {
        latestValidation = v;
      }
    });

    await waitFor(() => {
      expect(screen.getByTestId("expression-eval-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("expression-eval-error")).toHaveTextContent(/list of values/i);
    expect(shouldBlockSave(latestValidation, 'gradebook_columns("qa-quiz-*")')).toBe(true);
  });

  it("allows bare single-column gradebook_columns('qa-quiz-3') and sum(gradebook_columns('qa-quiz-3')) in collapsed mode", async () => {
    let latestValidation: ValidationResult | null = null;
    const { rerender } = renderBuilder({
      expression: 'gradebook_columns("qa-quiz-3")',
      isExpanded: false,
      onValidationChange: (v) => {
        latestValidation = v;
      }
    });

    await waitFor(() => {
      expect(screen.getByTestId("expression-ok-syntax")).toBeInTheDocument();
    });
    expect(shouldBlockSave(latestValidation, 'gradebook_columns("qa-quiz-3")')).toBe(false);

    rerender(
      <ChakraProvider value={defaultSystem}>
        <ExpressionBuilder
          expression='sum(gradebook_columns("qa-quiz-3"))'
          onExpressionChange={jest.fn()}
          editingColumnId={null}
          isExpanded={false}
          onExpandToggle={jest.fn()}
          math={mathjs}
          onValidationChange={(v) => {
            latestValidation = v;
          }}
        />
      </ChakraProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("expression-ok-syntax")).toBeInTheDocument();
    });
    expect(shouldBlockSave(latestValidation, 'sum(gradebook_columns("qa-quiz-3"))')).toBe(false);
  });

  it("previews numeric score 17.75 and rendered grade B+ for bare gradebook_columns('qa-quiz-3') in expanded mode", async () => {
    renderBuilder({
      expression: 'gradebook_columns("qa-quiz-3")',
      isExpanded: true,
      renderExpression: "letter(score, max_score)",
      maxScore: 20
    });

    await waitFor(() => {
      expect(screen.getByTestId("expression-ok")).toHaveTextContent("Evaluates to 17.75 for the selected student.");
    });
    expect(screen.getByTestId("expression-builder-result-badges")).toHaveTextContent(/Score\s*17\.75/);
    // 17.75 / 20 = 88.75% -> B+
    expect(screen.getByTestId("expression-builder-rendered-badge")).toHaveTextContent(/Rendered\s*B\+/);
  });

  it("does not block Save in collapsed mode when expression_prefix defines helpers using drop_lowest/mean", async () => {
    mockExpressionPrefix = "hw_avg(c) = mean(drop_lowest(c, 1))";
    let latestValidation: ValidationResult | null = null;
    renderBuilder({
      expression: 'hw_avg(gradebook_columns("qa-quiz-*"))',
      isExpanded: false,
      onValidationChange: (v) => {
        latestValidation = v;
      }
    });

    await waitFor(() => {
      expect(screen.getByTestId("expression-ok-syntax")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("expression-eval-error")).not.toBeInTheDocument();
    expect(shouldBlockSave(latestValidation, 'hw_avg(gradebook_columns("qa-quiz-*"))')).toBe(false);
    expect(latestValidation?.evaluation?.rawResult).toBeCloseTo(88.75, 5);
  });
});
