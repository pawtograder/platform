/** @jest-environment node */

/**
 * Issue #988: the "Incomplete Values" banner stayed up after a What-If value covered every
 * missing grade. A simulation that found nothing missing was stored as `null`, which the card
 * could not tell apart from "not simulated", so it fell back to the stored `incomplete_values`.
 */
import type { GradebookController } from "@/hooks/useGradebook";
import type { CourseController } from "@/hooks/useCourseController";
import { GradebookWhatIfController } from "@/hooks/useGradebookWhatIf";
import { resolveDisplayedIncompleteValues } from "@/lib/gradebookWhatIfIncompleteValues";
import type { GradebookColumn, GradebookColumnStudent } from "@/utils/supabase/DatabaseTypes";

jest.mock("@/hooks/useGradebook", () => ({}));
jest.mock("@/hooks/useCourseController", () => ({}));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn() } }));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({ rpc: async () => ({ data: [], error: null }) })
}));

const STORED = { not_released: { gradebook_columns: ["hw-1", "hw-2"] } };

/**
 * hw-1 and hw-2 are ungraded manual columns. avg-hw averages them; final reads avg-hw and hw-2,
 * so hw-2 reaches final along two dependency paths. The database advice for both calculated
 * columns lists both homeworks as not yet released.
 */
async function setup() {
  const columns = [
    { id: 1, slug: "hw-1", max_score: 100, optional_for_completeness: false },
    { id: 2, slug: "hw-2", max_score: 100, optional_for_completeness: false },
    {
      id: 3,
      slug: "avg-hw",
      max_score: 100,
      score_expression: 'mean(gradebook_columns("hw-*"), false)',
      dependencies: { gradebook_columns: [1, 2] }
    },
    {
      id: 4,
      slug: "final",
      max_score: 100,
      score_expression: 'mean(gradebook_columns("{avg-hw,hw-2}"), false)',
      dependencies: { gradebook_columns: [3, 2] }
    }
  ] as unknown as GradebookColumn[];
  const blank = { score: null, score_override: null, released: false, is_missing: false, is_excused: false };
  const rows = [
    { gradebook_column_id: 1, ...blank, incomplete_values: null },
    { gradebook_column_id: 2, ...blank, incomplete_values: null },
    { gradebook_column_id: 3, ...blank, incomplete_values: STORED },
    { gradebook_column_id: 4, ...blank, incomplete_values: STORED }
  ] as unknown as GradebookColumnStudent[];
  const controller = buildController(columns, rows);
  await Promise.resolve();
  /** What the card would show for a column: the same call whatIf.tsx makes. */
  const shown = (columnId: number) =>
    resolveDisplayedIncompleteValues(controller.getWhatIfIncompleteValues(columnId), STORED);
  return { controller, shown };
}

function buildController(columns: GradebookColumn[], rows: GradebookColumnStudent[]) {
  const gradebook = {
    columns,
    getGradebookColumn: (id: number) => columns.find((column) => column.id === id),
    getGradebookColumnStudent: (id: number) => rows.find((row) => row.gradebook_column_id === id),
    subscribeColumnsForStudent: (_student: string, cb: (rows: GradebookColumnStudent[]) => void) => {
      cb(rows);
      return jest.fn();
    },
    gradebook_columns: { list: () => ({ unsubscribe: jest.fn() }) }
  } as unknown as GradebookController;
  return new GradebookWhatIfController(gradebook, "student", {} as CourseController);
}

describe("What-If incomplete values (#988)", () => {
  test("falls back to the stored advice until the student simulates a dependency", async () => {
    const { controller, shown } = await setup();
    expect(controller.getWhatIfIncompleteValues(3)).toBeUndefined();
    expect(controller.getWhatIfIncompleteValues(4)).toBeUndefined();
    expect(shown(3)).toEqual(STORED);
    expect(shown(4)).toEqual(STORED);
    controller.cleanup();
  });

  test("lists only the still-missing items when some dependencies are simulated", async () => {
    const { controller, shown } = await setup();
    controller.setWhatIfGrade(1, 90, null);
    expect(shown(3)).toEqual({ not_released: { gradebook_columns: ["hw-2"] } });
    // hw-2 reaches final through avg-hw and directly; it is listed once.
    expect(shown(4)).toEqual({ not_released: { gradebook_columns: ["hw-2"] } });
    controller.cleanup();
  });

  test("hides the banner on the column and downstream once every dependency has a What-If value", async () => {
    const { controller, shown } = await setup();
    controller.setWhatIfGrade(1, 90, null);
    controller.setWhatIfGrade(2, 70, null);
    // Simulated and complete: null, not undefined, so the stored advice is not shown.
    expect(controller.getWhatIfIncompleteValues(3)).toBeNull();
    expect(controller.getWhatIfIncompleteValues(4)).toBeNull();
    expect(shown(3)).toBeNull();
    expect(shown(4)).toBeNull();
    expect(controller.getGrade(3)?.what_if).toBe(80);

    // Clearing one value brings back only that item.
    controller.clearGrade(1);
    expect(shown(3)).toEqual({ not_released: { gradebook_columns: ["hw-1"] } });

    // Clearing everything returns to the stored advice.
    controller.clearAll();
    expect(controller.getWhatIfIncompleteValues(3)).toBeUndefined();
    expect(shown(3)).toEqual(STORED);
    controller.cleanup();
  });
});

describe("What-If incomplete values after a failed simulation", () => {
  test("drops the previous result so the card falls back to the stored advice", async () => {
    // gate evaluates to a string, which is not a valid score, once hw-1 is above 50.
    const columns = [
      { id: 1, slug: "hw-1", max_score: 100, optional_for_completeness: false },
      {
        id: 2,
        slug: "gate",
        max_score: 100,
        score_expression:
          'mean(gradebook_columns("hw-1"), false) > 50 ? "not a score" : mean(gradebook_columns("hw-1"), false)',
        dependencies: { gradebook_columns: [1] }
      }
    ] as unknown as GradebookColumn[];
    const blank = { score: null, score_override: null, released: false, is_missing: false, is_excused: false };
    const rows = [
      { gradebook_column_id: 1, ...blank, incomplete_values: null },
      { gradebook_column_id: 2, ...blank, incomplete_values: STORED }
    ] as unknown as GradebookColumnStudent[];
    const controller = buildController(columns, rows);
    await Promise.resolve();
    const shown = () => resolveDisplayedIncompleteValues(controller.getWhatIfIncompleteValues(2), STORED);

    controller.setWhatIfGrade(1, 40, null);
    expect(controller.getWhatIfIncompleteValues(2)).toBeNull();
    expect(shown()).toBeNull();

    controller.setWhatIfGrade(1, 90, null);
    expect(controller.getGrade(2)?.report_only).toBeUndefined();
    expect(controller.getWhatIfIncompleteValues(2)).toBeUndefined();
    expect(shown()).toEqual(STORED);
    controller.cleanup();
  });

  test("a downstream column keeps the failed dependency's stored advice", async () => {
    // gate fails above 50 as in the previous test. It is released with a stored score and stored
    // advice saying hw-1 is unreleased; final reads gate. Once gate fails, final reads gate's
    // stored score, so it must also read gate's stored advice instead of treating gate as complete.
    const GATE_STORED = { not_released: { gradebook_columns: ["hw-1"] } };
    const columns = [
      { id: 1, slug: "hw-1", max_score: 100, optional_for_completeness: false },
      {
        id: 2,
        slug: "gate",
        max_score: 100,
        score_expression:
          'mean(gradebook_columns("hw-1"), false) > 50 ? "not a score" : mean(gradebook_columns("hw-1"), false)',
        dependencies: { gradebook_columns: [1] }
      },
      {
        id: 3,
        slug: "final",
        max_score: 100,
        score_expression: 'mean(gradebook_columns("gate"), false)',
        dependencies: { gradebook_columns: [2] }
      }
    ] as unknown as GradebookColumn[];
    const blank = { score: null, score_override: null, released: false, is_missing: false, is_excused: false };
    const rows = [
      { gradebook_column_id: 1, ...blank, incomplete_values: null },
      { gradebook_column_id: 2, ...blank, score: 0, released: true, incomplete_values: GATE_STORED },
      { gradebook_column_id: 3, ...blank, score: 0, released: true, incomplete_values: GATE_STORED }
    ] as unknown as GradebookColumnStudent[];
    const controller = buildController(columns, rows);
    await Promise.resolve();
    const shown = (columnId: number) =>
      resolveDisplayedIncompleteValues(controller.getWhatIfIncompleteValues(columnId), GATE_STORED);

    controller.setWhatIfGrade(1, 40, null);
    expect(shown(2)).toBeNull();
    expect(shown(3)).toBeNull();
    expect(controller.getGrade(3)?.report_only).toBe(40);

    controller.setWhatIfGrade(1, 90, null);
    expect(controller.getWhatIfIncompleteValues(2)).toBeUndefined();
    // final still evaluates (against gate's stored score), and its advice comes from gate's
    // stored advice rather than an empty list.
    expect(controller.getGrade(3)?.report_only).toBe(0);
    expect(controller.getWhatIfIncompleteValues(3)).toEqual(GATE_STORED);
    expect(shown(3)).toEqual(GATE_STORED);
    controller.cleanup();
  });
});

describe("resolveDisplayedIncompleteValues", () => {
  test("uses the stored advice only when the column was not simulated", () => {
    expect(resolveDisplayedIncompleteValues(undefined, STORED)).toEqual(STORED);
    expect(resolveDisplayedIncompleteValues(null, STORED)).toBeNull();
    expect(resolveDisplayedIncompleteValues(undefined, null)).toBeNull();
    expect(resolveDisplayedIncompleteValues(undefined, undefined)).toBeNull();
  });

  test("prefers the simulated advice over the stored one", () => {
    expect(resolveDisplayedIncompleteValues({ missing: { gradebook_columns: ["hw-2"] } }, STORED)).toEqual({
      missing: { gradebook_columns: ["hw-2"] }
    });
  });

  test("collapses repeated entries from multiple dependency paths", () => {
    expect(
      resolveDisplayedIncompleteValues(undefined, {
        missing: { gradebook_columns: ["hw-1", "hw-1", "hw-3", "hw-1"] },
        not_released: { gradebook_columns: ["hw-2", "hw-2"] }
      })
    ).toEqual({
      missing: { gradebook_columns: ["hw-1", "hw-3"] },
      not_released: { gradebook_columns: ["hw-2"] }
    });
  });

  test("treats advice with empty lists as nothing missing", () => {
    expect(resolveDisplayedIncompleteValues(undefined, {})).toBeNull();
    expect(
      resolveDisplayedIncompleteValues(undefined, { missing: { gradebook_columns: [] }, not_released: {} })
    ).toBeNull();
  });
});
