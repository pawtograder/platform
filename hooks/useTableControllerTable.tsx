import {
  ColumnDef,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  TableOptions,
  Row,
  RowSelectionState,
  Updater
} from "@tanstack/react-table";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Sentry from "@sentry/react";
import TableController, { PossiblyTentativeResult } from "@/lib/TableController";
import { Database } from "@/supabase/functions/_shared/SupabaseTypes";

type DatabaseTableTypes = Database["public"]["Tables"];
type TablesThatHaveAnIDField = {
  [K in keyof DatabaseTableTypes]: DatabaseTableTypes[K]["Row"] extends { id: number | string } ? K : never;
}[keyof DatabaseTableTypes];

export interface UseTableControllerTableProps<
  RelationName extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = DatabaseTableTypes[RelationName]["Row"]["id"],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  TData = any
> {
  columns: ColumnDef<TData>[];
  tableController?: TableController<RelationName, Query, IDType, TData>;
  initialState?: Partial<TableOptions<TData>["initialState"]>;
  enableRowSelection?: boolean | ((row: Row<TData>) => boolean);
  getRowId?: (originalRow: TData, index: number) => string;
  rowSelection?: RowSelectionState;
  onRowSelectionChange?: (updater: Updater<RowSelectionState>) => void;
  /** Optional revision token; changing it refreshes TanStack Table's memoized row models without resetting table state. */
  dataRevision?: unknown;
}

/**
 * Custom table hook that combines TanStack Table with TableController for real-time updates
 *
 * This hook provides:
 * - Real-time data updates via TableController subscriptions
 * - Client-side filtering, sorting, and pagination via TanStack Table
 * - Automatic state management when rows are added, updated, or removed
 * - Loading states and error handling
 *
 * @example
 * ```tsx
 * // ✅ CORRECT: Memoized dependencies
 * const columns = useMemo<ColumnDef<UserRole>[]>(() => [
 *   { id: "name", accessorKey: "name", header: "Name" },
 *   // ... other columns
 * ], []);
 *
 * const { getRowModel, getHeaderGroups, isLoading } = useTableControllerTable({
 *   columns,
 *   tableController: myTableController
 * });
 * ```
 *
 * ## Features
 *
 * ### Real-time Updates
 * - Automatically subscribes to TableController changes
 * - Updates table when rows are inserted, updated, or deleted
 * - Handles tentative states for optimistic updates
 *
 * ### Performance
 * - No manual refetching needed - updates happen automatically
 * - Efficient subscription management with automatic cleanup
 * - Client-side filtering and sorting for responsive UX
 *
 * @param props - Configuration object for the table
 * @returns TanStack Table instance plus data loading state and manual refetch function
 */
export function useTableControllerTable<
  RelationName extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = DatabaseTableTypes[RelationName]["Row"]["id"],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  TData = any
>({
  columns,
  tableController,
  initialState = {},
  enableRowSelection = false,
  getRowId,
  rowSelection: controlledRowSelection,
  onRowSelectionChange,
  dataRevision
}: UseTableControllerTableProps<RelationName, Query, IDType, TData>) {
  const [data, setData] = useState<PossiblyTentativeResult<TData>[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  // Subscribe to TableController list changes (for items entering/leaving)
  useEffect(() => {
    if (!tableController) return;
    let unsubscribe: (() => void) | undefined;

    let cleanedUp = false;
    const initializeData = async () => {
      try {
        setIsLoading(true);
        setError(null);

        // Wait for TableController to be ready
        await tableController.readyPromise;
        if (cleanedUp) return;

        // Subscribe to list changes (when items are added or removed)
        const subscription = tableController.list((newData) => {
          setData(newData as PossiblyTentativeResult<TData>[]);
        });

        unsubscribe = subscription.unsubscribe;

        // Set initial data
        setData(subscription.data as PossiblyTentativeResult<TData>[]);
        setIsLoading(false);
      } catch (err) {
        setError(err instanceof Error ? err : new Error("Failed to initialize TableController"));
        setIsLoading(false);
      }
    };

    initializeData();

    // Cleanup subscription on unmount or when tableController changes
    return () => {
      cleanedUp = true;
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, [tableController]);

  // Track subscriptions by ID to prevent cascade re-subscriptions
  const subscriptionsRef = useRef<Map<IDType, () => void>>(new Map());

  // Subscribe to item-level updates for each row in the table
  useEffect(() => {
    if (!tableController) return;

    const subscriptions = subscriptionsRef.current;
    const currentIds = new Set<IDType>();

    // Collect current IDs from data
    for (const row of data) {
      const rowWithId = row as TData & { id: IDType };
      if (rowWithId.id !== undefined && rowWithId.id !== null) {
        currentIds.add(rowWithId.id);
      }
    }

    // Subscribe to new IDs that aren't already subscribed
    for (const id of currentIds) {
      if (!subscriptions.has(id)) {
        try {
          if (typeof id === "number" && id < 0) {
            continue;
          }
          const { unsubscribe } = tableController.getById(id, (updatedRow) => {
            if (updatedRow) {
              // Update only this specific row in the data array
              setData((currentData) => {
                const index = currentData.findIndex((item) => (item as TData & { id: IDType }).id === id);
                if (index !== -1) {
                  const newData = [...currentData];
                  newData[index] = updatedRow as PossiblyTentativeResult<TData>;
                  return newData;
                }
                return currentData;
              });
            }
          });
          subscriptions.set(id, unsubscribe);
        } catch (error) {
          Sentry.captureException(error);
        }
      }
    }

    // Unsubscribe from IDs that are no longer in the data
    for (const [id, unsubscribe] of subscriptions) {
      if (!currentIds.has(id)) {
        unsubscribe();
        subscriptions.delete(id);
      }
    }

    // Cleanup on unmount
    return () => {
      for (const [, unsubscribe] of subscriptions) {
        unsubscribe();
      }
      subscriptions.clear();
    };
  }, [tableController, data]);

  // Manual refetch function - triggers a full refetch from the database
  const refetch = useCallback(async () => {
    if (!tableController) return;
    try {
      setError(null);
      setIsLoading(true);

      // Call refetchAll to fetch the latest data from the database
      // The list subscription will automatically update our data state
      await tableController.refetchAll();

      setIsLoading(false);
    } catch (err) {
      setError(err instanceof Error ? err : new Error("Failed to refetch data"));
      setIsLoading(false);
    }
  }, [tableController]);

  // When external derived-column metadata changes (such as async grader_results lookups),
  // a new dataRevision produces a fresh array reference so TanStack Table invalidates its
  // memoized core, filtered, and sorted row models while keeping filters, sorting, selection,
  // and the current page index intact.
  const prevDataRef = useRef(data);
  const prevRevisionRef = useRef(dataRevision);
  const isMetadataOnlyRefresh =
    dataRevision !== undefined && prevDataRef.current === data && prevRevisionRef.current !== dataRevision;
  useEffect(() => {
    prevDataRef.current = data;
    prevRevisionRef.current = dataRevision;
  }, [data, dataRevision]);

  const tableData = useMemo(() => (dataRevision === undefined ? data : [...data]), [data, dataRevision]);

  const table = useReactTable({
    data: tableData,
    columns,
    ...(getRowId ? { getRowId } : {}),
    autoResetPageIndex: !isMetadataOnlyRefresh,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    manualPagination: false,
    manualFiltering: false,
    manualSorting: false,
    filterFromLeafRows: true,
    enableRowSelection,
    ...(controlledRowSelection !== undefined && onRowSelectionChange !== undefined
      ? {
          state: { rowSelection: controlledRowSelection },
          onRowSelectionChange
        }
      : {}),
    initialState: {
      pagination: {
        pageIndex: 0,
        pageSize: 50
      },
      ...initialState
    }
  });

  return {
    // Spread all TanStack Table methods and properties
    ...table,
    // Additional properties for data management
    /** The raw data array with tentative state indicators */
    data,
    /** Loading state for the current fetch operation */
    isLoading,
    /** Any error that occurred during initialization or updates */
    error,
    /** Function to manually trigger a data refetch */
    refetch,
    /** The underlying TableController instance for direct access if needed */
    tableController
  };
}
