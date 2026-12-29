/** @jest-environment node */

import { all, create } from "mathjs";
import { expressionUsesGradingPolicy } from "@/lib/gradebookExpressionDependencies";
import type { GradebookGradingPolicyV1 } from "@/lib/gradebookGradingPolicy";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import type { ClassRealTimeController } from "@/lib/ClassRealTimeController";

const mockRpc = jest.fn();

type MockTableState<Row extends { id: number }> = {
  table: string;
  rows: Row[];
  listeners: Array<(rows: Row[]) => void>;
  refetchByIds: jest.Mock<Promise<void>, [number[]]>;
};

const mockTables = new Map<string, MockTableState<{ id: number }>>();

jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: () => ({
      select: () => ({
        eq: () => ({
          order: () => ({
            limit: () => ({
              maybeSingle: async () => ({ data: null, error: null })
            })
          })
        })
      })
    })
  })
}));

jest.mock("@/lib/TableController", () => {
  class MockTableController<Row extends { id: number }> {
    table: string;
    ready = true;
    readyPromise = Promise.resolve();
    isRefetching = false;
    private _state: MockTableState<Row>;

    constructor(opts: { table: string }) {
      this.table = opts.table;
      const existing = mockTables.get(opts.table) as MockTableState<Row> | undefined;
      if (existing) {
        this._state = existing;
      } else {
        this._state = {
          table: opts.table,
          rows: [],
          listeners: [],
          refetchByIds: jest.fn(async (_ids: number[]) => {})
        };
        mockTables.set(opts.table, this._state as unknown as MockTableState<{ id: number }>);
      }
    }

    get rows() {
      return this._state.rows;
    }

    list(cb?: (rows: Row[]) => void) {
      if (cb) this._state.listeners.push(cb);
      return {
        data: this._state.rows,
        unsubscribe: () => {
          if (cb) {
            this._state.listeners = this._state.listeners.filter((fn) => fn !== cb);
          }
        }
      };
    }

    refetchByIds(ids: number[]) {
      return this._state.refetchByIds(ids);
    }

    subscribeToRefetchStatus() {
      return () => {};
    }

    close() {}
  }

  return {
    __esModule: true,
    default: MockTableController,
    fetchPostgrestAllPages: jest.fn(async () => [])
  };
});

import {
  GradebookController,
  StudentGradebookController,
  loadMathJS,
  type GradebookCellController,
  type GradebookRecordsForStudent
} from "@/hooks/useGradebook";

const math = create(all, {});
const parse = (expr: string) => math.parse(expr);

function makePolicy(tierLabel: string, target: string): GradebookGradingPolicyV1 {
  return {
    version: 1,
    bonus_projection_mode: "assume_available",
    fallback_grade: "Incomplete",
    modifiers: [],
    tiers: [
      {
        grade: tierLabel,
        requirements: [{ kind: "count_at_least", targets: [target], threshold: { op: ">=", value: 70 }, min_count: 1 }]
      }
    ]
  };
}

function setTableRows<Row extends { id: number }>(table: string, rows: Row[]) {
  const existing = mockTables.get(table) as MockTableState<Row> | undefined;
  if (existing) {
    existing.rows = rows;
    for (const listener of existing.listeners) {
      listener(rows);
    }
  } else {
    mockTables.set(table, {
      table,
      rows,
      listeners: [],
      refetchByIds: jest.fn(async (_ids: number[]) => {})
    } as unknown as MockTableState<{ id: number }>);
  }
}

describe("expressionUsesGradingPolicy", () => {
  test("detects direct, transitive helper, callback symbol, and eager prefix calls while respecting shadowing", () => {
    const prefix = [
      'inner() = grading_policy("earned")',
      "outer() = inner()",
      'unused() = grading_policy("highest_reachable")',
      "apply_cb(fn) = fn()"
    ].join("\n");

    expect(expressionUsesGradingPolicy({ parse, expr: 'grading_policy("earned")', expressionPrefix: prefix })).toBe(
      true
    );
    expect(expressionUsesGradingPolicy({ parse, expr: "outer()", expressionPrefix: prefix })).toBe(true);
    expect(expressionUsesGradingPolicy({ parse, expr: "apply_cb(inner)", expressionPrefix: prefix })).toBe(true);
    expect(expressionUsesGradingPolicy({ parse, expr: 'gradebook_columns("hw-1")', expressionPrefix: prefix })).toBe(
      false
    );
    // Local parameter shadowing must not treat `outer` or `grading_policy` as reaching the builtin.
    expect(expressionUsesGradingPolicy({ parse, expr: "f(outer) = outer(); f(1)", expressionPrefix: prefix })).toBe(
      false
    );
    expect(
      expressionUsesGradingPolicy({
        parse,
        expr: "f(grading_policy) = grading_policy(); f(1)",
        expressionPrefix: prefix
      })
    ).toBe(false);
    // Block-level local binding shadowing a prefix helper.
    expect(expressionUsesGradingPolicy({ parse, expr: "outer = 1; outer + 2", expressionPrefix: prefix })).toBe(false);
    // Eager prefix statement invoking grading_policy applies to any non-empty column expression.
    expect(
      expressionUsesGradingPolicy({
        parse,
        expr: "1 + 1",
        expressionPrefix: 'cached = grading_policy("earned")'
      })
    ).toBe(true);
    expect(expressionUsesGradingPolicy({ parse, expr: "   ", expressionPrefix: prefix })).toBe(false);
  });
});

describe("StudentGradebookController flag freshness", () => {
  test("refreshes cached snapshot and notifies subscribers on flag-only changes", () => {
    let studentListener: ((data: GradebookRecordsForStudent | undefined) => void) | null = null;
    let currentData: GradebookRecordsForStudent = {
      private_profile_id: "student-1",
      entries: [
        {
          gcs_id: 101,
          gc_id: 10,
          is_private: true,
          score: 50,
          score_override: null,
          is_missing: false,
          is_excused: false,
          is_droppable: true,
          released: false,
          score_override_note: null,
          is_recalculating: false,
          incomplete_values: null
        }
      ]
    };

    const cellController = {
      getStudentData: () => currentData,
      subscribeToStudent: (_id: string, cb: (data: GradebookRecordsForStudent | undefined) => void) => {
        studentListener = cb;
        return () => {};
      }
    } as unknown as GradebookCellController;

    const studentCtrl = new StudentGradebookController({} as never, cellController, "student-1", true);

    const colListener = jest.fn();
    studentCtrl.subscribeColumnStudent(10, colListener);

    const pushUpdate = (patch: Partial<GradebookRecordsForStudent["entries"][number]>) => {
      currentData = {
        private_profile_id: "student-1",
        entries: [{ ...currentData.entries[0], ...patch }]
      };
      studentListener?.(currentData);
    };

    pushUpdate({ is_excused: true });
    expect(studentCtrl.getGradesForStudent(10)?.is_excused).toBe(true);
    expect(colListener).toHaveBeenCalledTimes(1);

    pushUpdate({ is_missing: true });
    expect(studentCtrl.getGradesForStudent(10)?.is_missing).toBe(true);
    expect(colListener).toHaveBeenCalledTimes(2);

    pushUpdate({ released: true });
    expect(studentCtrl.getGradesForStudent(10)?.released).toBe(true);
    expect(colListener).toHaveBeenCalledTimes(3);

    pushUpdate({ incomplete_values: { missing: { gradebook_columns: ["hw-1"] } } });
    expect(studentCtrl.getGradesForStudent(10)?.incomplete_values).toEqual({
      missing: { gradebook_columns: ["hw-1"] }
    });
    expect(colListener).toHaveBeenCalledTimes(4);

    // Identical snapshot should not trigger a duplicate notification.
    pushUpdate({});
    expect(colListener).toHaveBeenCalledTimes(4);

    studentCtrl.close();
  });
});

describe("GradebookController policy updates and renderer cache invalidation", () => {
  beforeAll(async () => {
    await loadMathJS();
  });

  beforeEach(() => {
    mockTables.clear();
    mockRpc.mockReset();
    // Initial fetch for GradebookCellController when isStaff=true
    mockRpc.mockResolvedValue({ data: [], error: null });
  });

  function makeController() {
    const realtime = {
      isStaff: true,
      isClosed: false,
      profileId: "staff-1",
      subscribeToGradebookChannel: () => () => {},
      subscribeToTable: () => () => {}
    } as unknown as ClassRealTimeController;
    return new GradebookController(true, 1, 7, realtime, []);
  }

  test("invalidates cached grading_policy_label renderer when a policy tier is renamed", () => {
    const policyV1 = makePolicy("Pass", "hw-1");
    setTableRows("gradebooks", [{ id: 7, expression_prefix: "", grading_policy: policyV1 }]);
    setTableRows("gradebook_columns", [
      {
        id: 20,
        slug: "final",
        render_expression: "grading_policy_label(score)",
        score_expression: null,
        dependencies: null
      }
    ]);

    const controller = makeController();
    const cell = {
      score: 1,
      max_score: 1,
      score_override: null,
      is_missing: false,
      is_excused: false,
      is_droppable: true,
      released: true
    };

    const heldRenderer = controller.getRendererForColumn(20);
    expect(heldRenderer(cell)).toBe("Pass");

    // Rename tier without changing rank (rank 1 is still the sole tier).
    const policyV2 = makePolicy("Meets", "hw-1");
    setTableRows("gradebooks", [{ id: 7, expression_prefix: "", grading_policy: policyV2 }]);

    // Both the newly replaced renderer and a previously memoized renderer reference must reflect "Meets".
    expect(controller.getRendererForColumn(20)(cell)).toBe("Meets");
    expect(heldRenderer(cell)).toBe("Meets");

    controller.close();
  });

  test("updateGradingPolicy detects prefix-helper grading_policy() columns, commits atomically via RPC, and refreshes state", async () => {
    const policyV1 = makePolicy("Pass", "hw-1");
    const policyV2 = makePolicy("Meets", "hw-2");
    setTableRows("gradebooks", [
      { id: 7, expression_prefix: 'compute_ladder() = grading_policy("earned")', grading_policy: policyV1 }
    ]);
    setTableRows("gradebook_columns", [
      { id: 1, slug: "hw-1", score_expression: null, render_expression: null, dependencies: null, topic_id: null },
      { id: 2, slug: "hw-2", score_expression: null, render_expression: null, dependencies: null, topic_id: null },
      {
        id: 3,
        slug: "standing",
        score_expression: "compute_ladder()",
        render_expression: "grading_policy_label(score)",
        dependencies: { gradebook_columns: [1] },
        topic_id: null
      }
    ] as unknown as Array<GradebookColumn & { id: number }>);
    setTableRows("gradebook_topics", []);

    const controller = makeController();
    controller.assignments = [];

    mockRpc.mockResolvedValueOnce({ data: null, error: null });
    await controller.updateGradingPolicy(policyV2);

    expect(mockRpc).toHaveBeenCalledWith("gradebook_update_policy_with_dependencies", {
      p_gradebook_id: 7,
      p_grading_policy: policyV2,
      p_column_dependencies: [{ id: 3, dependencies: { gradebook_columns: [2] } }]
    });
    expect(mockTables.get("gradebooks")!.refetchByIds).toHaveBeenCalledWith([7]);
    expect(mockTables.get("gradebook_columns")!.refetchByIds).toHaveBeenCalledWith([3]);

    // RPC error throws user-facing error and does NOT refresh local tables.
    mockTables.get("gradebooks")!.refetchByIds.mockClear();
    mockTables.get("gradebook_columns")!.refetchByIds.mockClear();
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { code: "42501", message: "permission denied for table gradebooks" }
    });

    await expect(controller.updateGradingPolicy(policyV2)).rejects.toThrow("You don't have permission to do that.");
    expect(mockTables.get("gradebooks")!.refetchByIds).not.toHaveBeenCalled();
    expect(mockTables.get("gradebook_columns")!.refetchByIds).not.toHaveBeenCalled();

    // Post-commit refetch failure (e.g. controller closed in flight) must NOT report a save failure.
    mockRpc.mockResolvedValueOnce({ data: null, error: null });
    mockTables.get("gradebooks")!.refetchByIds.mockRejectedValueOnce(new Error("Controller closed"));
    await expect(controller.updateGradingPolicy(policyV2)).resolves.toBeUndefined();

    controller.close();
  });
});
