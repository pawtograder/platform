"use client";

import type { ColumnFiltersState, OnChangeFn, SortingState } from "@tanstack/react-table";
import { useEffect } from "react";

/**
 * Drops the filter and sort of every hidden column.
 *
 * A table that hides optional columns by leaving them out of the rendered headers still lets
 * TanStack apply their filters and sorts. A filter kept on a hidden column then decides which rows
 * a bulk action covers, with no control left on screen to see or clear it. Showing the column
 * again starts it with no filter, which matches its (remounted, empty) filter control.
 */
export function useClearHiddenColumnState(
  hiddenColumnIds: readonly string[],
  table: { setColumnFilters: OnChangeFn<ColumnFiltersState>; setSorting: OnChangeFn<SortingState> }
): void {
  const { setColumnFilters, setSorting } = table;
  const hiddenKey = [...hiddenColumnIds].sort().join("\u0000");

  useEffect(() => {
    if (hiddenKey === "") return;
    const hidden = new Set(hiddenKey.split("\u0000"));
    setColumnFilters((prev) => {
      const next = prev.filter((filter) => !hidden.has(filter.id));
      return next.length === prev.length ? prev : next;
    });
    setSorting((prev) => {
      const next = prev.filter((sort) => !hidden.has(sort.id));
      return next.length === prev.length ? prev : next;
    });
  }, [hiddenKey, setColumnFilters, setSorting]);
}
