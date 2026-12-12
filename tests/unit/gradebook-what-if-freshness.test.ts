/** @jest-environment node */

import type { GradebookController } from "@/hooks/useGradebook";
import type { CourseController } from "@/hooks/useCourseController";
import { GradebookWhatIfController } from "@/hooks/useGradebookWhatIf";
import type { GradebookColumn, GradebookColumnStudent } from "@/utils/supabase/DatabaseTypes";

jest.mock("@/hooks/useGradebook", () => ({}));
jest.mock("@/hooks/useCourseController", () => ({}));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn() } }));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ rpc: async () => ({ data: [], error: null }) })
}));

test("What-If recalculates when dependency release, excusal or completeness changes without a score edit", async () => {
  const columns = [
    { id: 1, slug: "quiz-one", max_score: 100, optional_for_completeness: false },
    { id: 2, slug: "quiz-two", max_score: 100, optional_for_completeness: false },
    {
      id: 3,
      slug: "average",
      max_score: 100,
      score_expression: 'mean(gradebook_columns("quiz-*"), false)',
      dependencies: { gradebook_columns: [1, 2] }
    }
  ] as unknown as GradebookColumn[];
  const rows: Pick<
    GradebookColumnStudent,
    "gradebook_column_id" | "score" | "score_override" | "released" | "is_missing" | "is_excused"
  >[] = [
    { gradebook_column_id: 1, score: 80, score_override: null, released: true, is_missing: false, is_excused: false },
    { gradebook_column_id: 2, score: 20, score_override: null, released: true, is_missing: false, is_excused: false }
  ];
  let notifyGrades: (rows: GradebookColumnStudent[]) => void = () => {};
  let notifyColumns: (columns: GradebookColumn[]) => void = () => {};
  const unsubscribeGrades = jest.fn();
  const unsubscribeColumns = jest.fn();
  const gradebook = {
    columns,
    getGradebookColumn: (id: number) => columns.find((column) => column.id === id),
    getGradebookColumnStudent: (id: number) => rows.find((row) => row.gradebook_column_id === id),
    subscribeColumnsForStudent: (_student: string, cb: typeof notifyGrades) => {
      notifyGrades = cb;
      cb(rows as GradebookColumnStudent[]);
      return unsubscribeGrades;
    },
    gradebook_columns: {
      list: (cb: typeof notifyColumns) => {
        notifyColumns = cb;
        return { unsubscribe: unsubscribeColumns };
      }
    }
  } as unknown as GradebookController;
  const controller = new GradebookWhatIfController(gradebook, "student", {} as CourseController);
  // Let the initial assignment fetch complete before observing change notifications.
  await Promise.resolve();
  const listener = jest.fn();
  controller.subscribe(listener);
  const incompleteness = () => controller.getIncompleteValues(3);
  const setOptional = (value: boolean) => {
    columns[1] = { ...columns[1], optional_for_completeness: value };
    notifyColumns(columns);
  };
  const updateGrade = (patch: Partial<(typeof rows)[number]>) => {
    rows[1] = { ...rows[1], ...patch };
    notifyGrades(rows as GradebookColumnStudent[]);
  };

  expect(controller.getGrade(3)?.report_only).toBe(50);
  expect(incompleteness()).toBeNull();
  // Release-only transition (score unchanged at 20): assume_max jumps to (80 + 100) / 2 = 90 and notifies listeners.
  updateGrade({ released: false });
  expect(controller.getGrade(3)?.assume_max).toBe(90);
  expect(listener).toHaveBeenCalledTimes(1);
  // Score cleared while still unreleased: now records not_released incompleteness.
  updateGrade({ score: null });
  expect(incompleteness()).toEqual({ not_released: { gradebook_columns: ["quiz-two"] } });
  setOptional(true);
  expect(incompleteness()).toBeNull();
  setOptional(false);
  expect(incompleteness()?.not_released?.gradebook_columns).toEqual(["quiz-two"]);
  // Missing-only transition: marks the dependency missing without changing is_excused.
  updateGrade({ is_missing: true });
  expect(incompleteness()).toEqual({
    missing: { gradebook_columns: ["quiz-two"] },
    not_released: { gradebook_columns: ["quiz-two"] }
  });
  // Excusal-only transition: excuses the dependency while is_missing stays true.
  updateGrade({ is_excused: true });
  expect(incompleteness()).toBeNull();
  expect(controller.getGrade(3)?.report_only).toBe(80);
  expect(controller.getGrade(3)?.assume_max).toBe(80);
  updateGrade({ released: true, score: 20, is_excused: false, is_missing: false });
  expect(controller.getGrade(3)?.report_only).toBe(50);
  expect(incompleteness()).toBeNull();
  expect(listener).toHaveBeenCalledTimes(7);

  controller.cleanup();
  expect(unsubscribeGrades).toHaveBeenCalledTimes(1);
  expect(unsubscribeColumns).toHaveBeenCalledTimes(1);
});
