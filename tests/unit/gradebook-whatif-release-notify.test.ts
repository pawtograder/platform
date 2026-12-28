/**
 * @jest-environment node
 */
import { GradebookWhatIfController } from "@/hooks/useGradebookWhatIf";

jest.mock("@/hooks/useGradebook", () => ({ useGradebookController: jest.fn() }));
jest.mock("@/hooks/useCourseController", () => ({ useCourseController: jest.fn() }));
jest.mock("@/components/ui/toaster", () => ({ toaster: { create: jest.fn(), error: jest.fn() } }));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn(), Scope: class {} }));
jest.mock("@/utils/supabase/client", () => ({
  createClient: () => ({
    rpc: () => ({ then: (cb: (r: { data: unknown[]; error: null }) => void) => cb({ data: [], error: null }) })
  })
}));

// CodeRabbit on #809: a release-only change of a cell with no score recalculates its is_released
// dependents, and the what-if subscribers must hear about it.
describe("GradebookWhatIfController release-only cell change", () => {
  const column = (id: number, slug: string, extra: Record<string, unknown> = {}) => ({
    id,
    slug,
    name: slug,
    class_id: 1,
    max_score: 10,
    score_expression: null,
    render_expression: null,
    instructor_only: false,
    released: false,
    dependencies: null,
    ...extra
  });
  const columns = [
    column(1, "manual"),
    column(2, "dep", {
      score_expression: 'is_released(gradebook_columns("manual")) ? 10 : 0',
      dependencies: { gradebook_columns: [1] }
    })
  ];
  const cell = (gradebook_column_id: number, released: boolean) => ({
    gradebook_column_id,
    student_id: "s1",
    score: null,
    score_override: null,
    is_missing: false,
    is_excused: false,
    is_droppable: true,
    is_private: false,
    released,
    incomplete_values: null
  });

  it("recalculates the dependent and notifies subscribers", () => {
    let manualReleased = false;
    let listener: ((cells: ReturnType<typeof cell>[]) => void) | null = null;
    const gradebookController = {
      class_id: 1,
      columns,
      expressionPrefix: null,
      assignments: [],
      getGradebookColumn: (id: number) => columns.find((c) => c.id === id),
      getGradebookColumnStudent: (id: number) => (id === 1 ? cell(1, manualReleased) : cell(id, false)),
      subscribeColumnsForStudent: (_student: string, cb: (cells: ReturnType<typeof cell>[]) => void) => {
        listener = cb;
        return () => {};
      },
      // The controller also listens for column changes (closes_at, is_locked, optional_for_completeness).
      gradebook_columns: { list: () => ({ unsubscribe: () => {} }) }
    };
    const controller = new GradebookWhatIfController(gradebookController as never, "s1", {} as never);
    expect(controller.getGrade(2)?.report_only).toBe(0);
    // Prime the listener with the cells as they are, so the next call is a release-only change.
    listener!([cell(1, false), cell(2, false)]);
    expect(controller.getGrade(2)?.report_only).toBe(0);

    const subscriber = jest.fn();
    controller.subscribe(subscriber);
    manualReleased = true;
    listener!([cell(1, true), cell(2, false)]);

    expect(controller.getGrade(2)?.report_only).toBe(10);
    expect(subscriber).toHaveBeenCalled();
  });
});
