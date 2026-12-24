import { renderHook } from "@testing-library/react";
import type { ColumnFiltersState, SortingState, Updater } from "@tanstack/react-table";
import { useClearHiddenColumnState } from "@/hooks/useClearHiddenColumnState";

/**
 * Assignment Home's optional columns are hidden by leaving them out of the rendered headers, so
 * TanStack still applies their filters and sorts. A Pending filter on Self Review that stayed in
 * place after the column was hidden kept choosing the rows a bulk release covers, with no visible
 * control and no status refresh behind it (#1052).
 */
function harness(initialFilters: ColumnFiltersState, initialSorting: SortingState) {
  const state = { columnFilters: initialFilters, sorting: initialSorting };
  const apply = <T,>(prev: T, updater: Updater<T>): T =>
    typeof updater === "function" ? (updater as (old: T) => T)(prev) : updater;
  const setColumnFilters = jest.fn((u: Updater<ColumnFiltersState>) => {
    state.columnFilters = apply(state.columnFilters, u);
  });
  const setSorting = jest.fn((u: Updater<SortingState>) => {
    state.sorting = apply(state.sorting, u);
  });
  return { state, setColumnFilters, setSorting };
}

describe("useClearHiddenColumnState", () => {
  const filters: ColumnFiltersState = [
    { id: "assignment_id", value: "7" },
    { id: "self_review", value: ["Pending"] },
    { id: "cohort_membership", value: [1, 2] }
  ];
  const sorting: SortingState = [
    { id: "self_review", desc: false },
    { id: "name", desc: false }
  ];

  it("drops the filter and sort of a column once it is hidden, and keeps every other one", () => {
    const h = harness(filters, sorting);
    const { rerender } = renderHook(({ hidden }) => useClearHiddenColumnState(hidden, h), {
      initialProps: { hidden: [] as string[] }
    });
    expect(h.state.columnFilters).toEqual(filters);
    expect(h.state.sorting).toEqual(sorting);

    rerender({ hidden: ["self_review"] });
    expect(h.state.columnFilters).toEqual([
      { id: "assignment_id", value: "7" },
      { id: "cohort_membership", value: [1, 2] }
    ]);
    expect(h.state.sorting).toEqual([{ id: "name", desc: false }]);
  });

  it("clears a column that starts hidden, and leaves state untouched when nothing applies", () => {
    const h = harness(filters, sorting);
    renderHook(() => useClearHiddenColumnState(["self_review", "gradername"], h));
    expect(h.state.columnFilters.map((f) => f.id)).toEqual(["assignment_id", "cohort_membership"]);

    const before = h.state.columnFilters;
    const sortBefore = h.state.sorting;
    renderHook(() => useClearHiddenColumnState(["gradername"], h));
    expect(h.state.columnFilters).toBe(before);
    expect(h.state.sorting).toBe(sortBefore);
  });
});
