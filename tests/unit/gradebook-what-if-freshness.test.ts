/** @jest-environment node */

import type { GradebookController } from "@/hooks/useGradebook";
import type { CourseController } from "@/hooks/useCourseController";
import { GradebookWhatIfController } from "@/hooks/useGradebookWhatIf";
import type { GradebookGradingPolicyV1 } from "@/lib/gradebookGradingPolicy";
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

test("What-If does not fill closed blanks with assume_max or assume_zero, while explicit what-if and overrides take precedence", async () => {
  const columns = [
    { id: 1, slug: "quiz-one", max_score: 100, optional_for_completeness: false, is_locked: false },
    { id: 2, slug: "quiz-two", max_score: 100, optional_for_completeness: false, is_locked: true },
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
    // Unreleased blank on a locked (closed) column: must NOT be filled by assume_max (100) or assume_zero.
    { gradebook_column_id: 2, score: null, score_override: null, released: false, is_missing: false, is_excused: false }
  ];
  let notifyGrades: (rows: GradebookColumnStudent[]) => void = () => {};
  const gradebook = {
    columns,
    getGradebookColumn: (id: number) => columns.find((column) => column.id === id),
    getGradebookColumnStudent: (id: number) => rows.find((row) => row.gradebook_column_id === id),
    subscribeColumnsForStudent: (_student: string, cb: typeof notifyGrades) => {
      notifyGrades = cb;
      cb(rows as GradebookColumnStudent[]);
      return jest.fn();
    },
    gradebook_columns: {
      list: () => ({ unsubscribe: jest.fn() })
    }
  } as unknown as GradebookController;

  const controller = new GradebookWhatIfController(gradebook, "student", {} as CourseController);
  await Promise.resolve();

  // Closed blank is treated as missing (0 in mean), NOT assumed to be max_score (100).
  expect(controller.getGrade(3)?.assume_max).toBe(40);
  expect(controller.getGrade(3)?.assume_zero).toBe(40);
  expect(controller.getGrade(3)?.report_only).toBe(40);
  expect(controller.getIncompleteValues(3)?.missing?.gradebook_columns).toEqual(["quiz-two"]);

  // Explicit hypothetical what-if score still takes precedence over closed blank.
  controller.setWhatIfGrade(2, 100, null);
  expect(controller.getGrade(3)?.report_only).toBe(90);
  expect(controller.getGrade(3)?.assume_max).toBe(90);
  expect(controller.getIncompleteValues(3)).toBeNull();

  // Instructor override takes precedence over both closed blank and explicit what-if.
  rows[1] = { ...rows[1], score_override: 60 };
  notifyGrades(rows as GradebookColumnStudent[]);
  expect(controller.getGrade(3)?.report_only).toBe(70);
  expect(controller.getGrade(3)?.assume_max).toBe(70);
  expect(controller.getIncompleteValues(3)).toBeNull();

  controller.cleanup();
});

test("What-If invalidates cached results and notifies subscribers when a closes_at deadline passes", async () => {
  jest.useFakeTimers();
  try {
    const startMs = Date.parse("2026-06-01T12:00:00.000Z");
    jest.setSystemTime(startMs);
    const closesAt = new Date(startMs + 5_000).toISOString();

    const columns = [
      { id: 1, slug: "quiz-one", max_score: 100, optional_for_completeness: false, is_locked: false, closes_at: null },
      {
        id: 2,
        slug: "quiz-two",
        max_score: 100,
        optional_for_completeness: false,
        is_locked: false,
        closes_at: closesAt
      },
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
      {
        gradebook_column_id: 2,
        score: null,
        score_override: null,
        released: false,
        is_missing: false,
        is_excused: false
      }
    ];
    let notifyColumns: (cols: GradebookColumn[]) => void = () => {};
    const gradebook = {
      columns,
      getGradebookColumn: (id: number) => columns.find((column) => column.id === id),
      getGradebookColumnStudent: (id: number) => rows.find((row) => row.gradebook_column_id === id),
      subscribeColumnsForStudent: (_student: string, cb: (r: GradebookColumnStudent[]) => void) => {
        cb(rows as GradebookColumnStudent[]);
        return jest.fn();
      },
      gradebook_columns: {
        list: (cb: typeof notifyColumns) => {
          notifyColumns = cb;
          return { unsubscribe: jest.fn() };
        }
      }
    } as unknown as GradebookController;

    const controller = new GradebookWhatIfController(gradebook, "student", {} as CourseController);
    await Promise.resolve();

    const listener = jest.fn();
    controller.subscribe(listener);

    // Before closes_at: quiz-two is open and unreleased, so assume_max fills 100 -> (80 + 100) / 2 = 90.
    expect(controller.getGrade(3)?.assume_max).toBe(90);
    expect(controller.getIncompleteValues(3)).toEqual({ not_released: { gradebook_columns: ["quiz-two"] } });

    // Advance past closes_at: timer fires, quiz-two becomes a closed blank -> assume_max drops to 40.
    jest.advanceTimersByTime(5_000);
    expect(controller.getGrade(3)?.assume_max).toBe(40);
    expect(controller.getIncompleteValues(3)?.missing?.gradebook_columns).toEqual(["quiz-two"]);
    expect(listener).toHaveBeenCalledTimes(1);

    // Extending closes_at via column update schedules a new timer; cleanup cancels it.
    const nextClosesAt = new Date(Date.now() + 10_000).toISOString();
    columns[1] = { ...columns[1], closes_at: nextClosesAt };
    notifyColumns(columns);
    expect(controller.getGrade(3)?.assume_max).toBe(90);
    expect(listener).toHaveBeenCalledTimes(2);

    controller.cleanup();
    jest.advanceTimersByTime(15_000);
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

test("What-If grading_policy() respects instructor score_override and is_excused over hypothetical what-if scores", async () => {
  const policy: GradebookGradingPolicyV1 = {
    version: 1,
    bonus_projection_mode: "assume_available",
    fallback_grade: "F",
    modifiers: [],
    tiers: [
      {
        grade: "A",
        requirements: [{ kind: "count_at_least", targets: ["hw-*"], threshold: { op: ">=", value: 90 }, min_count: 1 }]
      },
      {
        grade: "C",
        requirements: [{ kind: "count_at_least", targets: ["hw-*"], threshold: { op: ">=", value: 50 }, min_count: 1 }]
      }
    ]
  };
  const columns = [
    { id: 1, slug: "hw-1", max_score: 100, optional_for_completeness: false, is_locked: false },
    {
      id: 2,
      slug: "final-grade",
      max_score: 12,
      score_expression: 'grading_policy("earned")',
      dependencies: { gradebook_columns: [1] }
    }
  ] as unknown as GradebookColumn[];
  const rows: Pick<
    GradebookColumnStudent,
    "gradebook_column_id" | "score" | "score_override" | "released" | "is_missing" | "is_excused"
  >[] = [
    // Instructor explicitly overrode hw-1 to 60 (C = rank 5).
    { gradebook_column_id: 1, score: 20, score_override: 60, released: true, is_missing: false, is_excused: false }
  ];
  let notifyGrades: (rows: GradebookColumnStudent[]) => void = () => {};
  const gradebook = {
    columns,
    gradingPolicy: policy,
    gradebook_topics: { rows: [] },
    getGradebookColumn: (id: number) => columns.find((column) => column.id === id),
    getGradebookColumnStudent: (id: number) => rows.find((row) => row.gradebook_column_id === id),
    subscribeColumnsForStudent: (_student: string, cb: typeof notifyGrades) => {
      notifyGrades = cb;
      cb(rows as GradebookColumnStudent[]);
      return jest.fn();
    },
    gradebook_columns: {
      list: () => ({ unsubscribe: jest.fn() })
    }
  } as unknown as GradebookController;

  const controller = new GradebookWhatIfController(gradebook, "student", {} as CourseController);
  await Promise.resolve();

  // Baseline: override=60 earns C (canonical rank 5).
  expect(controller.getGrade(2)?.report_only).toBe(5);

  // Student tries to set a hypothetical what_if=100 on an overridden cell: instructor override wins (still C = 5).
  controller.setWhatIfGrade(1, 100, null);
  expect(controller.getGrade(2)?.report_only).toBe(5);

  // If cell is excused (no override), a high hypothetical what_if=100 must NOT override excusal.
  rows[0] = { ...rows[0], score: null, score_override: null, is_excused: true };
  notifyGrades(rows as GradebookColumnStudent[]);
  controller.setWhatIfGrade(1, 100, null);
  expect(controller.getGrade(2)?.report_only).toBe(0);

  // Once neither overridden nor excused, what_if=95 applies and earns A (rank 11).
  rows[0] = { ...rows[0], score: 60, score_override: null, is_excused: false };
  notifyGrades(rows as GradebookColumnStudent[]);
  controller.setWhatIfGrade(1, 95, null);
  expect(controller.getGrade(2)?.report_only).toBe(11);

  controller.cleanup();
});

test("recalculates and notifies when a column-list update arrives after closes_at before the timer fires", async () => {
  jest.useFakeTimers();
  try {
    jest.setSystemTime(new Date("2027-03-01T11:59:50Z"));
    const columns = [
      {
        id: 1,
        slug: "q1",
        max_score: 100,
        optional_for_completeness: false,
        is_locked: false,
        closes_at: "2027-03-01T12:00:00Z"
      },
      {
        id: 2,
        slug: "closed-flag",
        max_score: 1,
        score_expression: 'is_closed(gradebook_columns("q1")) ? 1 : 0',
        dependencies: { gradebook_columns: [1] }
      }
    ] as unknown as GradebookColumn[];
    const rows: Pick<GradebookColumnStudent, "gradebook_column_id" | "score" | "released" | "is_missing">[] = [
      { gradebook_column_id: 1, score: null, released: false, is_missing: false }
    ];
    let notifyColumns: (cols: GradebookColumn[]) => void = () => {};
    const gradebook = {
      columns,
      getGradebookColumn: (id: number) => columns.find((column) => column.id === id),
      getGradebookColumnStudent: (id: number) => rows.find((row) => row.gradebook_column_id === id),
      subscribeColumnsForStudent: (_student: string, cb: (r: GradebookColumnStudent[]) => void) => {
        cb(rows as GradebookColumnStudent[]);
        return jest.fn();
      },
      gradebook_columns: {
        list: (cb: typeof notifyColumns) => {
          notifyColumns = cb;
          return { unsubscribe: jest.fn() };
        }
      }
    } as unknown as GradebookController;

    const controller = new GradebookWhatIfController(gradebook, "student", {} as CourseController);
    await Promise.resolve();
    expect(controller.getGrade(2)?.report_only).toBe(0);

    const listener = jest.fn();
    controller.subscribe(listener);

    // Move system clock past closes_at WITHOUT firing pending timers yet, then emit an unrelated
    // column-list update (no column state key changed).
    jest.setSystemTime(new Date("2027-03-01T12:00:05Z"));
    notifyColumns(columns);

    expect(controller.getGrade(2)?.report_only).toBe(1);
    expect(listener).toHaveBeenCalled();

    controller.cleanup();
  } finally {
    jest.useRealTimers();
  }
});
