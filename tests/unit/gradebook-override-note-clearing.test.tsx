/**
 * Regression tests for H-4: "Missing value converted to 0" note must not stick
 * on `score_override_note` after a real grade is entered or the override is reset.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import { OverrideScoreForm } from "@/app/course/[course_id]/manage/gradebook/overrideScoreForm";
import type { GradebookColumn, GradebookColumnStudent } from "@/utils/supabase/DatabaseTypes";

const mockUpdateGradebookColumnStudent = jest.fn();
let mockColumn: GradebookColumn;

const mockController = {
  updateGradebookColumnStudent: (...args: unknown[]) => mockUpdateGradebookColumnStudent(...args),
  getGradebookColumn: () => mockColumn,
  getRendererForColumn: () => undefined
};

jest.mock("@/hooks/useGradebook", () => ({
  useGradebookController: () => mockController,
  useLinkToAssignment: () => undefined
}));

jest.mock("@/hooks/useStaffErrorRole", () => ({
  useStaffErrorRole: () => "instructor"
}));

jest.mock("@/components/ui/toaster", () => ({
  toaster: { error: jest.fn(), create: jest.fn(), dismiss: jest.fn() }
}));

function makeCell(overrides: Partial<GradebookColumnStudent> = {}): GradebookColumnStudent {
  return {
    id: 501,
    class_id: 1,
    gradebook_id: 1,
    gradebook_column_id: 227,
    student_id: "student-s5",
    is_private: true,
    score: null,
    score_override: null,
    score_override_note: null,
    is_missing: false,
    is_excused: false,
    is_droppable: true,
    is_recalculating: false,
    released: false,
    incomplete_values: null,
    ...overrides
  } as unknown as GradebookColumnStudent;
}

function renderForm(props: {
  cell: GradebookColumnStudent;
  isAutoCalculated?: boolean;
  showWarning?: boolean;
  onSuccess?: () => void;
}) {
  return render(
    <ChakraProvider value={defaultSystem}>
      <OverrideScoreForm
        studentGradebookColumn={props.cell}
        isAutoCalculated={props.isAutoCalculated}
        showWarning={props.showWarning}
        onSuccess={props.onSuccess}
      />
    </ChakraProvider>
  );
}

beforeEach(() => {
  mockUpdateGradebookColumnStudent.mockReset().mockResolvedValue(undefined);
  mockColumn = {
    id: 227,
    name: "Quiz 3",
    slug: "qa-quiz-3",
    max_score: 20,
    score_expression: null
  } as unknown as GradebookColumn;
});

describe("OverrideScoreForm — clearing stale score_override_note (H-4)", () => {
  it("clears both score_override and score_override_note when Reset is clicked", async () => {
    const onSuccess = jest.fn();
    renderForm({
      cell: makeCell({
        id: 707,
        score: null,
        score_override: 0,
        score_override_note: "Missing value converted to 0"
      }),
      isAutoCalculated: true,
      showWarning: true,
      onSuccess
    });

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(707, {
        score_override: null,
        score_override_note: null
      });
    });
    expect(onSuccess).toHaveBeenCalled();
  });

  it("clears the auto-generated note when replacing a converted 0 override with a real score", async () => {
    renderForm({
      cell: makeCell({
        id: 708,
        score: null,
        score_override: 0,
        score_override_note: "Missing value converted to 0"
      }),
      isAutoCalculated: true,
      showWarning: true
    });

    const scoreInput = screen.getByLabelText("Score");
    fireEvent.change(scoreInput, { target: { value: "14.4" } });
    fireEvent.click(screen.getByRole("button", { name: "Override" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        708,
        expect.objectContaining({
          score_override: 14.4,
          score_override_note: null
        })
      );
    });
  });

  it("keeps a new custom note when staff replaces a converted 0 override and edits the Note field", async () => {
    renderForm({
      cell: makeCell({
        id: 709,
        score: null,
        score_override: 0,
        score_override_note: "Missing value converted to 0"
      }),
      isAutoCalculated: true,
      showWarning: true
    });

    fireEvent.change(screen.getByLabelText("Score"), { target: { value: "14.4" } });
    fireEvent.change(screen.getByLabelText("Note"), { target: { value: "Approved makeup quiz" } });
    fireEvent.click(screen.getByRole("button", { name: "Override" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        709,
        expect.objectContaining({
          score_override: 14.4,
          score_override_note: "Approved makeup quiz"
        })
      );
    });
  });

  it("preserves an existing custom note when changing the override score without touching Note", async () => {
    renderForm({
      cell: makeCell({
        id: 710,
        score: 12,
        score_override: 15,
        score_override_note: "Regrade adjustment"
      }),
      isAutoCalculated: true,
      showWarning: true
    });

    fireEvent.change(screen.getByLabelText("Score"), { target: { value: "16" } });
    fireEvent.click(screen.getByRole("button", { name: "Override" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        710,
        expect.objectContaining({
          score_override: 16,
          score_override_note: "Regrade adjustment"
        })
      );
    });
  });

  it("clears score_override_note when clearing the override input on an auto-calculated column", async () => {
    renderForm({
      cell: makeCell({
        id: 711,
        score: 10,
        score_override: 15,
        score_override_note: "Custom override note"
      }),
      isAutoCalculated: true,
      showWarning: true
    });

    fireEvent.change(screen.getByLabelText("Score"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Override" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        711,
        expect.objectContaining({
          score_override: null,
          score_override_note: null
        })
      );
    });
  });

  it("clears the converted-to-0 note on a manual column when a real score is entered", async () => {
    renderForm({
      cell: makeCell({
        id: 712,
        score: 0,
        score_override: null,
        score_override_note: "Missing value converted to 0"
      }),
      isAutoCalculated: false,
      showWarning: false
    });

    fireEvent.change(screen.getByLabelText("Score"), { target: { value: "14.4" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        712,
        expect.objectContaining({
          score: 14.4,
          score_override_note: null
        })
      );
    });
  });

  it("explicitly sends score_override_note: null when entering a score on an empty manual cell (prevents concurrent Convert Missing to 0 race)", async () => {
    renderForm({
      cell: makeCell({
        id: 713,
        score: null,
        is_missing: true,
        score_override: null,
        score_override_note: null
      }),
      isAutoCalculated: false,
      showWarning: false
    });

    fireEvent.change(screen.getByLabelText("Score"), { target: { value: "14.4" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        713,
        expect.objectContaining({
          score: 14.4,
          is_missing: false,
          score_override_note: null
        })
      );
    });
  });

  it("clears a stale converted-to-0 note on a manual column that already has a non-zero score", async () => {
    renderForm({
      cell: makeCell({
        id: 714,
        score: 14.4,
        score_override: null,
        score_override_note: "Missing value converted to 0"
      }),
      isAutoCalculated: false,
      showWarning: false
    });

    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        714,
        expect.objectContaining({
          score: 14.4,
          score_override_note: null
        })
      );
    });
  });

  it("allows saving a new staff note on an auto-calculated column without setting a score override", async () => {
    renderForm({
      cell: makeCell({
        id: 715,
        score: 15,
        score_override: null,
        score_override_note: null,
        is_excused: false
      }),
      isAutoCalculated: true,
      showWarning: true
    });

    fireEvent.change(screen.getByLabelText("Note"), { target: { value: "Medical excuse" } });
    fireEvent.click(screen.getByRole("button", { name: "Override" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        715,
        expect.objectContaining({
          score_override: null,
          score_override_note: "Medical excuse"
        })
      );
    });
  });

  it("preserves an existing standalone staff note when saving without an override on an auto-calculated column", async () => {
    renderForm({
      cell: makeCell({
        id: 716,
        score: 15,
        score_override: null,
        score_override_note: "Medical excuse",
        is_excused: true,
        is_droppable: true
      }),
      isAutoCalculated: true,
      showWarning: true
    });

    fireEvent.click(screen.getByRole("button", { name: "Override" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        716,
        expect.objectContaining({
          score_override: null,
          score_override_note: "Medical excuse"
        })
      );
    });
  });

  it("clears a stale converted-to-0 note on an auto-calculated column when saving with no override", async () => {
    renderForm({
      cell: makeCell({
        id: 717,
        score: 15,
        score_override: null,
        score_override_note: "Missing value converted to 0"
      }),
      isAutoCalculated: true,
      showWarning: true
    });

    fireEvent.click(screen.getByRole("button", { name: "Override" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        717,
        expect.objectContaining({
          score_override: null,
          score_override_note: null
        })
      );
    });
  });

  it("preserves a custom staff note on a manual column (e.g. set via CLI) when saving without touching notes", async () => {
    renderForm({
      cell: makeCell({
        id: 718,
        score: null,
        is_missing: true,
        score_override: null,
        score_override_note: "Approved extension"
      }),
      isAutoCalculated: false,
      showWarning: false
    });

    fireEvent.change(screen.getByLabelText("Score"), { target: { value: "18" } });
    fireEvent.click(screen.getByRole("button", { name: "Update" }));

    await waitFor(() => {
      expect(mockUpdateGradebookColumnStudent).toHaveBeenCalledWith(
        718,
        expect.objectContaining({
          score: 18,
          is_missing: false
        })
      );
    });
    const payload = mockUpdateGradebookColumnStudent.mock.calls[0][1] as Record<string, unknown>;
    expect(payload).not.toHaveProperty("score_override_note");
  });

  it("disables Reset on an auto-calculated cell with only a standalone staff note and no override", () => {
    renderForm({
      cell: makeCell({
        id: 719,
        score: 15,
        score_override: null,
        score_override_note: "Medical excuse",
        is_excused: true
      }),
      isAutoCalculated: true,
      showWarning: true
    });

    const resetBtn = screen.getByRole("button", { name: "Reset" });
    expect(resetBtn).toBeDisabled();
    fireEvent.click(resetBtn);
    expect(mockUpdateGradebookColumnStudent).not.toHaveBeenCalled();
  });
});
