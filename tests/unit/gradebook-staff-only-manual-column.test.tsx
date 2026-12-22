/**
 * Regression tests for H-6: "Staff-only column" (`instructor_only`) checkbox
 * must be persisted for manual columns (no score expression) in both Add Column
 * and Edit Column dialogs, rather than silently dropped by
 * `effectiveInstructorOnlyForSubmit`.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import {
  AddColumnDialog,
  EditColumnDialog,
  effectiveInstructorOnlyForSubmit
} from "@/app/course/[course_id]/manage/gradebook/gradebookTable";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";

const mockCreateColumn = jest.fn();
const mockUpdateColumn = jest.fn();
let mockEditingColumn: GradebookColumn;

const mockGradebookController = {
  class_id: 1,
  gradebook_id: 2,
  columns: [],
  assignments: [],
  gradebook_columns: {
    rows: [],
    create: (...args: unknown[]) => mockCreateColumn(...args)
  },
  extractAndValidateDependencies: () => null
};

jest.mock("@/hooks/useGradebook", () => ({
  useGradebookController: () => mockGradebookController,
  useGradebookColumn: () => mockEditingColumn,
  useGradebookColumns: () => [],
  useGradebookExpressionPrefix: () => ""
}));

jest.mock("@/hooks/useCourseController", () => ({
  useAllStudentRoles: () => []
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useStaffErrorRole: () => "instructor"
}));

jest.mock("@refinedev/core", () => ({
  useUpdate: () => ({ mutateAsync: (...args: unknown[]) => mockUpdateColumn(...args) }),
  useCreate: () => ({ mutateAsync: jest.fn() }),
  useDelete: () => ({ mutateAsync: jest.fn() })
}));

jest.mock("@refinedev/react-hook-form", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const rhf = require("react-hook-form");
  return {
    useForm: rhf.useForm
  };
});

jest.mock("@/app/course/[course_id]/manage/gradebook/columnGroupControls", () => ({
  useColumnGroupsContext: () => ({ enabled: false, groups: [] }),
  useColumnGroupActions: () => ({}),
  applyGroupChoice: jest.fn(),
  groupChoiceFor: () => ({ kind: "none" }),
  isIncompleteGroupChoice: () => false,
  ColumnGroupSelect: () => null,
  MoveToGroupDialog: () => null
}));

jest.mock("@/app/course/[course_id]/manage/gradebook/expressionBuilder", () => ({
  ExpressionBuilder: ({
    expression,
    onExpressionChange
  }: {
    expression: string;
    onExpressionChange: (v: string) => void;
  }) => (
    <textarea aria-label="Score Expression" value={expression} onChange={(e) => onExpressionChange(e.target.value)} />
  ),
  shouldBlockSave: () => false
}));

jest.mock("@/app/course/[course_id]/gradebook/whatIf", () => ({
  WhatIf: () => null
}));

jest.mock("@/app/course/[course_id]/manage/gradebook/importGradebookColumn", () => ({
  __esModule: true,
  default: () => null
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { create: jest.fn(), error: jest.fn(), success: jest.fn(), dismiss: jest.fn() }
}));

beforeEach(() => {
  mockCreateColumn.mockReset().mockResolvedValue({ id: 233 });
  mockUpdateColumn.mockReset().mockResolvedValue({});
  mockEditingColumn = {
    id: 233,
    class_id: 1,
    gradebook_id: 2,
    name: "Manual StaffOnly",
    description: "",
    max_score: 20,
    slug: "manual-staff-only",
    score_expression: null,
    render_expression: null,
    show_calculated_ranges: false,
    instructor_only: false,
    released: false,
    group_id: null
  } as unknown as GradebookColumn;
});

describe("Staff-only manual gradebook columns (H-6)", () => {
  it("effectiveInstructorOnlyForSubmit preserves true/false regardless of score expression", () => {
    expect(effectiveInstructorOnlyForSubmit(true)).toBe(true);
    expect(effectiveInstructorOnlyForSubmit(false)).toBe(false);
    expect(effectiveInstructorOnlyForSubmit(undefined)).toBe(false);
  });

  it("AddColumnDialog saves instructor_only: true on a manual column (empty score expression)", async () => {
    render(
      <ChakraProvider value={defaultSystem}>
        <AddColumnDialog />
      </ChakraProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: /Add Column/i }));

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Column Name")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByPlaceholderText("Column Name"), { target: { value: "Manual StaffOnly" } });
    fireEvent.change(screen.getByPlaceholderText("Max Score"), { target: { value: "20" } });
    fireEvent.change(screen.getByPlaceholderText("Slug"), { target: { value: "manual-staff-only" } });

    const staffOnlyCheckbox = screen.getByRole("checkbox", { name: /Staff-only column/i });
    fireEvent.click(staffOnlyCheckbox);

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mockCreateColumn).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Manual StaffOnly",
          slug: "manual-staff-only",
          score_expression: null,
          instructor_only: true
        })
      );
    });
  });

  it("EditColumnDialog saves instructor_only: true on a manual column", async () => {
    const onClose = jest.fn();
    render(
      <ChakraProvider value={defaultSystem}>
        <EditColumnDialog columnId={233} onClose={onClose} />
      </ChakraProvider>
    );

    const staffOnlyCheckbox = screen.getByRole("checkbox", { name: /Staff-only column/i });
    expect(staffOnlyCheckbox).not.toBeChecked();
    fireEvent.click(staffOnlyCheckbox);

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mockUpdateColumn).toHaveBeenCalledWith(
        expect.objectContaining({
          resource: "gradebook_columns",
          id: 233,
          values: expect.objectContaining({
            score_expression: null,
            instructor_only: true,
            released: false
          })
        })
      );
    });
  });

  it("EditColumnDialog also sets released: false when marking an already-released manual column as staff-only", async () => {
    mockEditingColumn = {
      ...mockEditingColumn,
      released: true,
      instructor_only: false
    };
    const onClose = jest.fn();
    render(
      <ChakraProvider value={defaultSystem}>
        <EditColumnDialog columnId={233} onClose={onClose} />
      </ChakraProvider>
    );

    fireEvent.click(screen.getByRole("checkbox", { name: /Staff-only column/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(mockUpdateColumn).toHaveBeenCalledWith(
        expect.objectContaining({
          values: expect.objectContaining({
            instructor_only: true,
            released: false
          })
        })
      );
    });
  });
});
