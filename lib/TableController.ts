import { Database } from "@/supabase/functions/_shared/SupabaseTypes";
import { OfficeHoursBroadcastMessage } from "@/utils/supabase/DatabaseTypes";
import { UnstableGetResult as GetResult, PostgrestFilterBuilder } from "@supabase/postgrest-js";
import { SupabaseClient } from "@supabase/supabase-js";
import { useEffect, useMemo, useRef, useState } from "react";
import { ClassRealTimeController } from "./ClassRealTimeController";
import { PawtograderRealTimeController, ConnectionStatus, ChannelStatus } from "./PawtograderRealTimeController";
import * as Sentry from "@sentry/nextjs";
import { bugReportIngest, registerRowSource, unregisterRowSource } from "@/lib/bugReport/ingestGate";
import { refusedWriteError } from "@/lib/refusedWriteError";

type DatabaseTableTypes = Database["public"]["Tables"];
export type TablesThatHaveAnIDField =
  | {
      [K in keyof DatabaseTableTypes]: DatabaseTableTypes[K]["Row"] extends { id: number | string } ? K : never;
    }[keyof DatabaseTableTypes]
  | "role_capabilities"
  | "capabilities";

type ExtractIdType<T extends TablesThatHaveAnIDField> = (DatabaseTableTypes[T]["Row"] & { id: string | number })["id"];

/**
 * Channel types that broadcast table changes.
 * Each channel type corresponds to a realtime broadcast channel pattern in the database:
 * - staff: class:$class_id:staff (instructors/graders for a class)
 * - user: class:$class_id:user:$profile_id (individual user in a class)
 * - students: class:$class_id:students (all students in a class)
 * - submission_graders: submission:$submission_id:graders (graders for a specific submission)
 * - submission_user: submission:$submission_id:profile_id:$profile_id (student for a specific submission)
 * - help_queue: help_queue:$help_queue_id (specific help queue)
 * - help_request: help_request:$help_request_id (specific help request)
 * - discussion_thread_root: discussion_thread:$root_id (specific discussion thread root)
 */
type ChannelType =
  | "staff"
  | "user"
  | "students"
  | "submission_graders"
  | "submission_user"
  | "help_queue"
  | "help_request"
  | "help_request_staff"
  | "help_queues"
  | "class_staff"
  | "discussion_thread_root";

/**
 * Privacy-aware broadcasts send only `{ id }` as `data` (e.g. private help_requests on the class
 * students channel). Matching that against a realtime filter fails on every missing column and
 * drops the row, so such messages are treated as ID-only and the row is refetched under RLS.
 */
function idOnlyRowId(data: unknown): unknown {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const keys = Object.keys(data);
    if (keys.length === 1 && keys[0] === "id") return (data as { id: unknown }).id;
  }
  return undefined;
}

/**
 * Tables that have an updated_at column and support incremental refetching.
 * Tables in this set can use the updated_at watermark optimization for efficient reconnection refetches.
 * Tables NOT in this set will skip refetch on reconnection unless enableAutoRefetch flag is explicitly set.
 */
const TABLES_WITH_UPDATED_AT = new Set<TablesThatHaveAnIDField>([
  "notifications",
  "discussion_topics",
  "discussion_topic_followers",
  "discussion_thread_likes",
  "assignments",
  "assignment_due_date_exceptions",
  "assignment_leaderboard",
  "discussion_thread_read_status",
  "discussion_thread_watchers",
  "discussion_threads",
  "gradebook_column_students",
  "gradebook_columns",
  "gradebook_column_groups",
  "gradebook_topics",
  "help_queue_assignments",
  "help_queues",
  "help_request_feedback",
  "help_request_file_references",
  "help_request_message_read_receipts",
  "help_request_messages",
  "help_request_moderation",
  "help_request_students",
  "help_request_templates",
  "help_requests",
  "lab_section_meetings",
  "lab_sections",
  "notification_preferences",
  "profiles",
  "repositories",
  "review_assignment_rubric_parts",
  "review_assignments",
  "student_deadline_extensions",
  "student_help_activity",
  "student_karma_notes",
  "submission_artifact_comments",
  "submission_comments",
  "submission_file_comments",
  "submission_regrade_request_comments",
  "submission_regrade_requests",
  "submission_reviews",
  "tags",
  "user_roles",
  "workflow_runs"
]);

/**
 * Map of tables to the channel types that broadcast their changes.
 * This allows TableController to only refetch when relevant channels reconnect,
 * preventing unnecessary refetches when unrelated channels (e.g., submission channels)
 * reconnect while viewing data from other tables (e.g., user_roles).
 *
 * Based on the database trigger functions in schema.sql:
 * - broadcast_course_table_change_unified: staff/students channels
 * - broadcast_submission_data_change: submission_graders/submission_user channels
 * - broadcast_help_request_data_change: help_request channel
 * - broadcast_help_queue_data_change: help_queue channel
 * - etc.
 *
 * Tables with empty arrays ([]) have NO realtime broadcasts - they are relatively static
 * and must be explicitly fetched. These should NOT refetch on reconnection since no
 * broadcasts were missed during disconnection. This data architecture should be improved in the future.
 */
const TABLE_TO_CHANNEL_MAP: Partial<Record<TablesThatHaveAnIDField, ChannelType[]>> = {
  // Static tables with no realtime broadcasts - future work might add that!
  submissions: [],
  assignments: [],
  // Membership changes are broadcast as assignment_groups updates (staff only), so controllers
  // that embed members refetch the affected groups. See 20261222190000_assignment_groups_realtime.
  assignment_groups: ["staff"],
  assignment_groups_members: [],
  classes: [],
  notifications: [], // Only triggers email queue, no realtime broadcasts
  // Tables broadcast via class:$class_id:staff channel
  assignment_due_date_exceptions: ["staff"],
  lab_section_leaders: ["staff"],
  lab_section_meetings: ["staff", "students"],
  lab_sections: ["staff", "students"],
  student_deadline_extensions: ["staff"],
  tags: ["staff"],
  user_roles: ["staff"],
  class_roles: ["staff"],
  role_capabilities: ["staff"],
  capabilities: [],
  discussion_threads: ["staff", "students", "discussion_thread_root"],
  discussion_topics: ["staff", "students"],
  gradebook_columns: ["staff", "students"],
  gradebook_column_groups: ["staff", "students"], // Students get id-only messages and refetch through RLS
  gradebook_topics: ["staff", "students"], // Same as gradebook_column_groups
  gradebook_column_students: ["staff", "user"], // Also to individual users when not private
  help_queue_assignments: ["help_queue"],
  help_queues: ["help_queue"],
  help_request_moderation: ["help_request"],
  help_request_templates: ["help_request"],
  student_karma_notes: ["help_request"],
  help_requests: ["staff", "help_queue", "help_request"],
  submission_regrade_requests: ["staff", "user"],
  review_assignments: ["staff", "user"],
  review_assignment_rubric_parts: ["staff", "user"],
  profiles: ["staff", "students"],

  // Tables broadcast only to individual users
  discussion_thread_read_status: ["user"],
  discussion_thread_watchers: ["user"],
  discussion_thread_likes: ["user"],
  discussion_topic_followers: ["user"],

  // Tables broadcast via submission-specific channels
  submission_artifact_comments: ["submission_graders", "submission_user"],
  submission_comments: ["submission_graders", "submission_user"],
  submission_file_comments: ["submission_graders", "submission_user"],
  submission_reviews: ["submission_graders", "submission_user"],
  submission_regrade_request_comments: ["submission_graders", "submission_user"],

  // Help request related tables
  help_request_feedback: ["help_request"],
  help_request_file_references: ["help_request", "class_staff"],
  help_request_message_read_receipts: ["help_request"],
  help_request_messages: ["help_request"],
  help_request_students: ["help_request", "class_staff", "user"],
  student_help_activity: ["help_request"],

  // Discord integration tables (staff-only, broadcast on staff channel)
  discord_channels: ["staff"],
  discord_messages: ["staff"],

  // Live polls related tables
  live_polls: ["staff", "students"], // Poll status broadcasts to all
  live_poll_responses: ["staff"], // Response data only to staff

  // Survey related tables
  surveys: ["staff"], // Survey metadata (staff-only management)
  survey_series: [], // No realtime broadcasts; staff manage via surveys
  survey_responses: ["staff"], // Response data only to staff
  survey_assignments: ["staff"], // Assignment data only to staff

  // Leaderboard table - broadcasts to all class members
  assignment_leaderboard: ["staff", "students"],
  // No unified realtime broadcast today; load via TableController like other static course metadata.
  gradebooks: []
};

/**
 * Type-safe filter for real-time event filtering.
 * Supports basic equality filters that match PostgrestFilterBuilder patterns, or
 * a predicate function for cases where the row's match condition isn't a simple
 * AND over column equalities (e.g. "root threads OR duplicate-marked threads").
 */
export type RealtimeFilterRecord<T extends TablesThatHaveAnIDField> = {
  [K in keyof DatabaseTableTypes[T]["Row"]]?: DatabaseTableTypes[T]["Row"][K] | DatabaseTableTypes[T]["Row"][K][];
};
export type RealtimeFilter<T extends TablesThatHaveAnIDField> =
  | RealtimeFilterRecord<T>
  | ((row: DatabaseTableTypes[T]["Row"]) => boolean);

/**
 * Hook that returns all values from a TableController that match a predicate.
 * Automatically subscribes to real-time updates for each matching item.
 * Uses memoization to prevent unnecessary re-renders.
 *
 * @example
 * ```tsx
 * // Get all unread discussion threads for a user
 * const unreadThreads = useListTableControllerValues(
 *   controller.discussionThreadReadStatus,
 *   useCallback((data) => data.read_at === null && data.user_id === currentUserId, [currentUserId])
 * );
 *
 * // Get all assignments due in the next week
 * const upcomingAssignments = useListTableControllerValues(
 *   controller.assignments,
 *   useCallback((assignment) => {
 *     const dueDate = new Date(assignment.due_at);
 *     const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
 *     return dueDate <= nextWeek;
 *   }, [])
 * );
 * ```
 */
export function useListTableControllerValues<
  T extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = ExtractIdType<T>,
  ResultType = GetResult<
    Database["public"],
    Database["public"]["Tables"][T]["Row"],
    T,
    Database["public"]["Tables"][T]["Relationships"],
    Query
  >
>(
  controller: TableController<T, Query, IDType, ResultType> | undefined,
  predicate: (row: PossiblyTentativeResult<ResultType>) => boolean
) {
  const [matchingIds, setMatchingIds] = useState<Set<ExtractIdType<T>>>(() => {
    const ret = new Set<ExtractIdType<T>>();
    for (const row of controller?.list().data ?? []) {
      if (predicate(row as PossiblyTentativeResult<ResultType>)) {
        ret.add((row as unknown as { id: ExtractIdType<T> }).id);
      }
    }
    return ret;
  });
  const [values, setValues] = useState<Map<ExtractIdType<T>, PossiblyTentativeResult<ResultType>>>(() => {
    const ret = new Map<ExtractIdType<T>, PossiblyTentativeResult<ResultType>>();
    for (const row of controller?.list().data ?? []) {
      if (predicate(row as PossiblyTentativeResult<ResultType>)) {
        ret.set((row as unknown as { id: ExtractIdType<T> }).id, row as PossiblyTentativeResult<ResultType>);
      }
    }
    return ret;
  });

  // Keep track of individual ID subscriptions
  const subscriptionsRef = useRef<Map<ExtractIdType<T>, () => void>>(new Map());

  // Effect to subscribe to the list and detect matching items
  useEffect(() => {
    if (!controller) return;
    const handleDataUpdate = (data: ResultType[]) => {
      // Find all rows that match the predicate
      const matchingRows = data.filter((row) => predicate(row as PossiblyTentativeResult<ResultType>));
      const newMatchingIds = new Set(matchingRows.map((row) => (row as { id: ExtractIdType<T> }).id));

      // Update matching IDs
      setMatchingIds(newMatchingIds);

      // Update values map with current matching rows
      setValues((prevValues) => {
        const newValues = new Map(prevValues);

        // Add/update all matching rows
        matchingRows.forEach((row) => {
          const id = (row as { id: ExtractIdType<T> }).id;
          newValues.set(id, row as PossiblyTentativeResult<ResultType>);
        });

        // Remove rows that no longer match
        for (const [id] of prevValues) {
          if (!newMatchingIds.has(id)) {
            newValues.delete(id);
          }
        }

        return newValues;
      });
    };

    const { unsubscribe, data } = controller.list(handleDataUpdate);

    // Handle initial data
    handleDataUpdate(data);

    return unsubscribe;
  }, [controller, predicate]);

  // Effect to manage individual ID subscriptions
  useEffect(() => {
    if (!controller) return;
    const subscriptions = subscriptionsRef.current;

    // Subscribe to new IDs
    for (const id of matchingIds) {
      if (!subscriptions.has(id)) {
        const { unsubscribe } = controller.getById(id as IDType, (data) => {
          if (data) {
            // Only update if the row still matches the predicate
            if (predicate(data)) {
              setValues((prevValues) => {
                // Don't create new Map if data hasn't changed (prevents unnecessary re-renders)
                const existing = prevValues?.get(id);
                if (existing === data) {
                  return prevValues;
                }
                const newValues = new Map(prevValues || []);
                newValues.set(id, data);
                return newValues;
              });
            } else {
              // Row no longer matches, remove it
              setValues((prevValues) => {
                if (!prevValues) return prevValues;
                const newValues = new Map(prevValues);
                newValues.delete(id);
                return newValues;
              });
              setMatchingIds((prevIds) => {
                if (!prevIds) return prevIds;
                const newIds = new Set(prevIds);
                newIds.delete(id);
                return newIds;
              });
            }
          } else {
            // Row was deleted, remove it
            setValues((prevValues) => {
              if (!prevValues) return prevValues;
              const newValues = new Map(prevValues);
              newValues.delete(id);
              return newValues;
            });
            setMatchingIds((prevIds) => {
              if (!prevIds) return prevIds;
              const newIds = new Set(prevIds);
              newIds.delete(id);
              return newIds;
            });
          }
        });

        subscriptions.set(id, unsubscribe);
      }
    }

    // Unsubscribe from IDs that are no longer matching
    for (const [id, unsubscribe] of subscriptions) {
      if (!matchingIds.has(id)) {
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
  }, [controller, matchingIds, predicate]);

  // Memoize the final result to avoid unnecessary re-renders
  const result = useMemo(() => {
    return Array.from(values.values());
  }, [values]);

  return result;
}

export function useFindTableControllerValue<
  T extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = ExtractIdType<T>,
  ResultType = GetResult<
    Database["public"],
    Database["public"]["Tables"][T]["Row"],
    T,
    Database["public"]["Tables"][T]["Relationships"],
    Query
  >
>(
  controller: TableController<T, Query, IDType, ResultType>,
  predicate: (row: PossiblyTentativeResult<ResultType>) => boolean
) {
  const [id, setID] = useState<ExtractIdType<T> | undefined>(undefined);
  const [value, setValue] = useState<PossiblyTentativeResult<ResultType> | undefined | null>(undefined);

  useEffect(() => {
    // Reset state when controller or predicate changes
    setID(undefined);
    setValue(undefined);

    let unsubscribe: (() => void) | undefined;
    let cleanedUp = false;

    function findValueAndSubscribe() {
      if (cleanedUp) return;

      const { data, unsubscribe: listUnsubscribe } = controller.list((data) => {
        if (cleanedUp) return;

        const row = data.find((row) => predicate(row as PossiblyTentativeResult<ResultType>));
        if (row && typeof row === "object" && row !== null && "id" in row) {
          setID((row as { id: ExtractIdType<T> }).id);
          setValue(row as PossiblyTentativeResult<ResultType>);
        } else {
          setValue(null);
        }
      });
      const foundItem = data.find((row) => predicate(row as PossiblyTentativeResult<ResultType>));
      if (foundItem) {
        setID((foundItem as unknown as { id: ExtractIdType<T> }).id);
        setValue(foundItem as PossiblyTentativeResult<ResultType>);
      } else {
        setValue(null);
      }
      unsubscribe = listUnsubscribe;
    }

    if (!controller.ready) {
      controller.readyPromise.then(() => {
        if (!cleanedUp) {
          findValueAndSubscribe();
        }
      });
    } else {
      findValueAndSubscribe();
    }

    return () => {
      cleanedUp = true;
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, [controller, predicate]);

  useEffect(() => {
    if (id) {
      const { unsubscribe } = controller.getById(id as IDType, (data) => {
        setValue(data);
      });
      return unsubscribe;
    }
  }, [controller, id]);

  return value;
}
export function useTableControllerValueById<
  T extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = ExtractIdType<T> | undefined | null,
  ResultType = GetResult<
    Database["public"],
    Database["public"]["Tables"][T]["Row"],
    T,
    Database["public"]["Tables"][T]["Relationships"],
    Query
  >
>(controller: TableController<T, Query, IDType, ResultType>, id: IDType | undefined | null) {
  const [value, setValue] = useState<PossiblyTentativeResult<ResultType> | undefined | null>(() => {
    if (id === undefined || id === null || id === "") {
      return undefined;
    }
    return controller.getById(id as IDType).data;
  });

  useEffect(() => {
    if (id === undefined || id === null || id === "") {
      return;
    }
    const { unsubscribe, data } = controller.getById(id as IDType, (data) => {
      setValue(data);
    });
    // Guards against race!
    setValue(data);
    return unsubscribe;
  }, [controller, id]);

  return value;
}
export function useIsTableControllerReady<
  T extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = ExtractIdType<T> | undefined | null,
  ResultOne = GetResult<
    Database["public"],
    Database["public"]["Tables"][T]["Row"],
    T,
    Database["public"]["Tables"][T]["Relationships"],
    Query
  >
>(controller?: TableController<T, Query, IDType, ResultOne>): boolean {
  const [ready, setReady] = useState(controller?.ready ?? false);
  useEffect(() => {
    if (!controller) {
      setReady(false);
      return;
    }
    let cleanedUp = false;
    // Reset state when controller changes
    setReady(controller.ready);

    controller.readyPromise
      .then(() => {
        if (!cleanedUp) {
          // readyPromise also resolves, with no rows loaded, when the controller is closed during
          // its initial load. Only report ready if it actually loaded.
          setReady(controller.ready);
        }
      })
      .catch((err) => {
        if (!cleanedUp) {
          setReady(false);
          // Optionally log the error
          Sentry.captureException(err);
        }
      });

    return () => {
      cleanedUp = true;
    };
  }, [controller]);
  return ready;
}

export function useTableControllerTableValues<
  T extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = ExtractIdType<T>,
  ResultType = GetResult<
    Database["public"],
    Database["public"]["Tables"][T]["Row"],
    T,
    Database["public"]["Tables"][T]["Relationships"],
    Query
  >
>(controller?: TableController<T, Query, IDType, ResultType>): PossiblyTentativeResult<ResultType>[] {
  const [values, setValues] = useState<PossiblyTentativeResult<ResultType>[]>(() => {
    if (!controller) return [];
    return controller.list().data.map((row) => row as PossiblyTentativeResult<ResultType>);
  });
  useEffect(() => {
    if (!controller) return;
    const { unsubscribe, data } = controller.list((data) => {
      // Update for any list change (membership or item updates)
      setValues(data.map((row) => row as PossiblyTentativeResult<ResultType>));
    });

    // Set initial data (all items are considered "entered" on first load)
    setValues(data.map((row) => row as PossiblyTentativeResult<ResultType>));
    return unsubscribe;
  }, [controller]);
  return values;
}

export type PossiblyTentativeResult<T> = T & {
  __db_pending?: boolean;
};

/**
 * Indexed-by-field counterpart to `useFindTableControllerValue`. Subscribes
 * to the *first* row in `controller` whose `field === value`, using the
 * controller's `subscribeIndexedSingle` path so a row mutation only
 * notifies subscribers whose `value` actually matches — eliminating the
 * `O(listeners × rows)` predicate-scan that the find-by-predicate path
 * pays.
 *
 * `field` must be a column on the row. Pass a stable string literal
 * (or a value from a typed enum) — anything that changes between renders
 * will tear down and re-register the subscription.
 */
export function useIndexedTableControllerValue<
  T extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = ExtractIdType<T>,
  ResultType = GetResult<
    Database["public"],
    Database["public"]["Tables"][T]["Row"],
    T,
    Database["public"]["Tables"][T]["Relationships"],
    Query
  >
>(
  controller: TableController<T, Query, IDType, ResultType> | undefined,
  field: keyof Database["public"]["Tables"][T]["Row"] & string,
  value: unknown
): PossiblyTentativeResult<ResultType> | undefined {
  const [val, setVal] = useState<PossiblyTentativeResult<ResultType> | undefined>(() => {
    if (!controller || value === undefined || value === null) return undefined;
    // No listener — `subscribeIndexedSingle` short-circuits and returns just
    // the current data with a no-op unsubscribe. Passing `() => {}` here
    // would register a permanent listener whose unsubscribe is discarded.
    return controller.subscribeIndexedSingle(field, value).data as PossiblyTentativeResult<ResultType> | undefined;
  });
  useEffect(() => {
    if (!controller || value === undefined || value === null) {
      setVal(undefined);
      return;
    }
    const { data, unsubscribe } = controller.subscribeIndexedSingle(field, value, (row) => {
      setVal(row as PossiblyTentativeResult<ResultType> | undefined);
    });
    setVal(data as PossiblyTentativeResult<ResultType> | undefined);
    return unsubscribe;
  }, [controller, field, value]);
  return val;
}

/**
 * Indexed-by-field counterpart to `useListTableControllerValues` (with a
 * single field=value predicate). Subscribes to *all* rows where
 * `field === value`. Same scaling properties as
 * `useIndexedTableControllerValue` — only this listener fires when rows
 * matching `value` change.
 *
 * The returned array's identity changes only when the matching set
 * changes (or when one of the rows in the set changes). It does NOT
 * change when an unrelated row in another value-bucket is updated.
 */
export function useIndexedTableControllerValues<
  T extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = ExtractIdType<T>,
  ResultType = GetResult<
    Database["public"],
    Database["public"]["Tables"][T]["Row"],
    T,
    Database["public"]["Tables"][T]["Relationships"],
    Query
  >
>(
  controller: TableController<T, Query, IDType, ResultType> | undefined,
  field: keyof Database["public"]["Tables"][T]["Row"] & string,
  value: unknown
): PossiblyTentativeResult<ResultType>[] {
  const [values, setValues] = useState<PossiblyTentativeResult<ResultType>[]>(() => {
    if (!controller || value === undefined || value === null) return [];
    // See `useIndexedTableControllerValue`: omit the listener so the
    // initializer doesn't register a leaked subscription.
    return controller.subscribeIndexedList(field, value).data as PossiblyTentativeResult<ResultType>[];
  });
  useEffect(() => {
    if (!controller || value === undefined || value === null) {
      setValues([]);
      return;
    }
    const { data, unsubscribe } = controller.subscribeIndexedList(field, value, (rows) => {
      setValues(rows as PossiblyTentativeResult<ResultType>[]);
    });
    setValues(data as PossiblyTentativeResult<ResultType>[]);
    return unsubscribe;
  }, [controller, field, value]);
  return values;
}

//TODO: One day we can make this a union type of all the possible tables (without optional fields, type property will refine the type)
export type GradebookRowRecalcStateBroadcastMessage = {
  type: "gradebook_row_recalc_state";
  operation: "INSERT" | "UPDATE" | "DELETE";
  table: "gradebook_row_recalc_state";
  class_id: number;
  row_id: null;
  data: null;
  timestamp: string;
  affected_count: number;
  affected_rows: Array<{
    student_id: string;
    dirty: boolean;
    is_recalculating: boolean;
  }>; // Array of affected rows with their state (only private rows included)
  requires_refetch: false; // Always false since we include the data
};

export type BroadcastMessage =
  | {
      type: "table_change" | "channel_created" | "system" | "staff_data_change";
      operation?: "INSERT" | "UPDATE" | "DELETE" | "BULK_UPDATE";
      table?: TablesThatHaveAnIDField | "gradebook_row_recalc_state"; // Include gradebook_row_recalc_state which doesn't have an id field
      row_id?: number | string;
      row_ids?: (number | string)[]; // Array of IDs for bulk operations
      data?: Record<string, unknown>;
      submission_id?: number;
      help_request_id?: number;
      help_queue_id?: number;
      class_id: number;
      student_profile_id?: number;
      target_audience?: "user" | "staff";
      timestamp: string;
      affected_count?: number; // Number of rows affected in bulk operation
      requires_refetch?: boolean; // If true, trigger full refetch instead of refetching by IDs
    }
  | GradebookRowRecalcStateBroadcastMessage
  | OfficeHoursBroadcastMessage;

/** Page size for PostgREST `range` pagination (initial full load and {@link fetchPostgrestAllPages}). */
export const POSTGREST_PAGE_SIZE_DEFAULT = 1000;

export default class TableController<
  RelationName extends TablesThatHaveAnIDField,
  Query extends string = "*",
  IDType = ExtractIdType<RelationName>,
  ResultOne = GetResult<
    Database["public"],
    Database["public"]["Tables"][RelationName]["Row"],
    RelationName,
    Database["public"]["Tables"][RelationName]["Relationships"],
    Query
  >
> {
  // Static bookkeeping: track number of active controllers by table type
  private static _controllerCounts: Map<string, number> = new Map();

  /**
   * Get the current count of active TableControllers for each table type.
   * Useful for debugging memory leaks.
   */
  static getControllerCounts(): Record<string, number> {
    return Object.fromEntries(TableController._controllerCounts);
  }

  private _rows: PossiblyTentativeResult<ResultOne>[] = [];
  /**
   * Mirror of `_rows` keyed by `id`. Maintained in lockstep with every
   * `_rows` mutation. Used to make `_resolveIndexedRows` (and any other
   * id-keyed lookup on the hot notification path) O(matches) instead of
   * O(N), which matters because `_notifyIndexedListeners` may invoke the
   * resolver many times per single row mutation.
   */
  private _rowsById: Map<IDType, PossiblyTentativeResult<ResultOne>> = new Map();
  private _client: SupabaseClient;
  private _query: PostgrestFilterBuilder<
    Database["public"],
    Database["public"]["Tables"][RelationName]["Row"],
    ResultOne[],
    RelationName,
    Database["public"]["Tables"][RelationName]["Relationships"]
  >;
  private _ready: boolean = false;
  private _readyPromise: Promise<void>;
  private _table: RelationName;
  private _temporaryIdCounter: number = -1;
  private _classRealTimeController: ClassRealTimeController | null = null;
  private _additionalRealTimeControllers: PawtograderRealTimeController[] = [];
  private _classRealtimeUnsubscribe: (() => void) | null = null;
  private _additionalRealtimeUnsubscribes: (() => void)[] = [];
  private _classStatusUnsubscribe: (() => void) | null = null;
  private _additionalStatusUnsubscribes: (() => void)[] = [];
  private _submissionId: number | null = null;
  private _lastChannelStates: Map<string, string> = new Map(); // Track individual channel states
  private _channelsCompletedInitialConnection: Set<string> = new Set(); // Track which channels have completed their first connection
  private _connectionStatusDebounceTimer: NodeJS.Timeout | null = null;
  private _lastFetchTimestamp: number = 0;
  /**
   * True when this controller hydrated from server-provided `initialData`
   * (skipping the in-browser initial fetch). In that case, rows inserted
   * between the SSR fetch and the realtime channel join are NOT delivered
   * to us — broadcasts only fire for events after the channel is in the
   * "joined" state. We catch up by issuing a since-watermark refetch the
   * first time a relevant channel reaches "joined". Set to false once that
   * catch-up has been kicked off so we don't repeat it.
   */
  private _needsCatchUpAfterInitialDataHydration: boolean = false;
  /**
   * True once the post-SSR catch-up refetch has been kicked off (from either
   * the construction-time "already-joined" branch or the
   * `_handleConnectionStatusChange` first-channel-join branch). Once set, the
   * connection-status path becomes dormant for the rest of this controller's
   * lifetime — it must NOT re-fire on later reconnects/channel rejoins. The
   * catch-up is a one-shot SSR-recovery mechanism, distinct from the
   * periodic-reconnect refetch (which has its own auto-refetch gate further
   * down in `_handleConnectionStatusChange`). Without this gate, lab-sections
   * pages with ~6 controllers would each re-fetch on every status change,
   * cascading into wall-clock that page navigation can't budget for.
   */
  private _postSsrCatchUpDone: boolean = false;
  private _closed: boolean = false;
  private _realtimeFilter: RealtimeFilter<RelationName> | null = null;
  private _shouldRefetchUncachedIdOnly: ((id: IDType) => boolean) | null = null;
  private _fullRefetchOnReconnect: boolean = false;
  /**
   * Optional select clause to use when fetching a single row (e.g., after realtime events).
   * This enables preserving joined columns for controllers initialized with joined selects.
   */
  private _selectForSingleRow: Query | undefined;
  private _isRefetching: boolean = false;
  private _refetchListeners: ((isRefetching: boolean) => void)[] = [];
  private _debounceInterval: number;
  /**
   * Maximum jitter to add to debounce interval (in ms).
   * Used to prevent thundering herd when many clients reconnect simultaneously.
   * Set to 0 for real-time sensitive tables like chat messages.
   */
  private _debounceJitter: number;
  private _listDataListeners: ((
    data: ResultOne[],
    { entered, left }: { entered: ResultOne[]; left: ResultOne[] }
  ) => void)[] = [];
  private _itemDataListeners: Map<IDType, ((data: PossiblyTentativeResult<ResultOne> | undefined) => void)[]> =
    new Map();
  /**
   * Indexed-listener registry for `subscribeIndexedSingle` / `subscribeIndexedList`.
   *
   * Outer key is the field name being indexed (e.g. `"discussion_thread_id"`).
   * For each indexed field we maintain:
   *   - `rowIdsByValue`: forward index from a field value to the set of row
   *     ids currently holding that value.
   *   - `singleListenersByValue` / `listListenersByValue`: subscribers that
   *     only care about rows matching a specific field value, partitioned
   *     by single-row vs list semantics.
   *
   * Lazy: an entry is only created the first time `_ensureIndex(field)` is
   * called. Once created, mutations in `_addRow`/`_updateRow`/`_removeRow`
   * keep it consistent and notify only the listeners whose value matches —
   * eliminating the `O(listeners × rows)` predicate-scan fan-out that the
   * `useFindTableControllerValue` / `useListTableControllerValues` paths
   * pay on every publish.
   */
  private _indexes: Map<
    string,
    {
      rowIdsByValue: Map<unknown, Set<IDType>>;
      singleListenersByValue: Map<unknown, Set<(row: PossiblyTentativeResult<ResultOne> | undefined) => void>>;
      listListenersByValue: Map<unknown, Set<(rows: PossiblyTentativeResult<ResultOne>[]) => void>>;
    }
  > = new Map();
  // Batching state for debounced operations - single queue to maintain order
  private _pendingOperations: BroadcastMessage[] = [];
  private _debounceTimeout: NodeJS.Timeout | null = null;
  private _isProcessingBatch: boolean = false;
  /** Settles when the batch of realtime operations being processed now has been applied. */
  private _batchProcessing: Promise<void> | null = null;
  /** A full refresh queued behind the refetch in flight; see {@link _refetchAllDataAfterInFlight}. */
  private _followUpRefetch: Promise<void> | null = null;
  /** See the `trailingReconnectRefetch` constructor option. */
  private _trailingReconnectRefetch: boolean = false;
  /** See the `refetchAfterOverlappingReads` constructor option and {@link _trackRead}. */
  private _refetchAfterOverlappingReads: boolean = false;
  /** Reads in flight on an opted-in controller: token to start time (ms) and kind. */
  private _trackedReads: Map<number, { startedAt: number; lookup: boolean }> = new Map();
  /** Reads that stalled (see _stalledReadMs) and have not landed yet. */
  private _stalledReads: Set<number> = new Set();
  private _trackedReadCounter: number = 0;
  /** When reads first overlapped since the last settling refetch started; null if they have not. */
  private _overlapSince: number | null = null;
  private _settleTimer: ReturnType<typeof setTimeout> | null = null;
  private _settling: boolean = false;
  /** Set just before the settling refetch starts its read, which is exempt from overlap. */
  private _settleReadStarting: boolean = false;
  /** The last token issued before the latest settling refetch started; see _trackOptedInRead. */
  private _tokenAtLastSettle: number = 0;
  private _lastSettleAt: number = 0;
  /** Waits longest this long after an overlap for in-flight reads to finish before refetching. */
  private _settleMaxWaitMs: number = 5000;
  /** Starts settling refetches at most this often, so steady traffic cannot keep it busy. */
  private _settleMinIntervalMs: number = 1000;
  /** A read in flight this long no longer counts, so one that never finishes cannot block. */
  private _stalledReadMs: number = 30000;
  /** Resolved by close(), for callers waiting on a refetch that this PR added. */
  private _closeWaiters: (() => void)[] = [];
  /** Tracks the maximum updated_at timestamp (ms) of rows currently loaded. Used for incremental refetches. */
  private _maxUpdatedAtMs: number | null = null;
  /**
   * Controls whether this table should auto-refetch on reconnection.
   * If undefined (default), auto-refetch is enabled only if table has updated_at column.
   * If true, always refetch on reconnection.
   * If false, never refetch on reconnection.
   */
  private _enableAutoRefetch: boolean | undefined;

  private _autoFetchMissingRows: boolean = true;
  /** Debug ID for tracking controller instances in logs */
  readonly _debugID: string = Math.random().toString(36).substring(2, 15);
  /** This controller's entry in the bug reporter's row-source registry (see bugReportRows). */
  private _bugReportRef = registerRowSource(this);
  private _bugReportSelectCache: string | null | undefined;

  /**
   * For the bug reporter's taint ingest (lib/bugReport/ingestGate.ts): the rows this controller
   * holds, so a recorder that starts after they loaded can still classify them. Null once closed.
   */
  bugReportRows(): { relation: string; rows: readonly unknown[]; select: string | null } | null {
    if (this._closed) return null;
    return { relation: this._table, rows: this._rows, select: this._bugReportSelect() };
  }

  /** The PostgREST select the rows were read with (query and single-row refetch), for the ingest. */
  private _bugReportSelect(): string | null {
    if (this._bugReportSelectCache !== undefined) return this._bugReportSelectCache;
    let select: string | null = null;
    try {
      const fromQuery = (this._query as unknown as { url?: URL } | undefined)?.url?.searchParams.get("select");
      // A key in both keeps the query's embed (the parser's last one wins); that's what most rows hold.
      const parts = [this._selectForSingleRow, fromQuery].filter((s): s is string => !!s);
      select = parts.length > 0 ? parts.join(",") : null;
    } catch {
      select = null;
    }
    this._bugReportSelectCache = select;
    return select;
  }

  get table() {
    return this._table;
  }

  get ready() {
    return this._ready;
  }
  get readyPromise() {
    return this._readyPromise;
  }
  get isRefetching() {
    return this._isRefetching;
  }

  private async waitForRefetchToComplete(): Promise<void> {
    await this.readyPromise;
    if (this._isRefetching) {
      return new Promise((resolve) => {
        // Self-removing listener: a plain `.push(() => resolve())` would leak
        // because `_refetchListeners` is otherwise only pruned by the
        // unsubscribe closure returned from `subscribeToRefetchStatus`. Every
        // concurrent caller of `refetchAll()`/`update()`/`catchUpSinceWatermark()`
        // hits this path on an in-flight collision, so without removal the
        // listener array grows unboundedly on long-lived controllers (e.g.
        // chatty pages like reviews/lab-sections), permanently fanning out
        // every future refetch-status notification.
        const listener = () => {
          this._refetchListeners = this._refetchListeners.filter((l) => l !== listener);
          resolve();
        };
        this._refetchListeners.push(listener);
      });
    }
    return Promise.resolve();
  }

  /** Settles when `wait` does or when the controller is closed, whichever comes first. */
  private _untilClosed(wait: Promise<unknown>): Promise<void> {
    if (this._closed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this._closeWaiters = this._closeWaiters.filter((waiter) => waiter !== done);
        resolve();
      };
      this._closeWaiters.push(done);
      wait.then(done, done);
    });
  }

  /**
   * Runs a read. On a controller with `refetchAfterOverlappingReads`, it also records the read,
   * and a read that starts while another is in flight schedules one full refetch for after they
   * have finished (see {@link _scheduleSettle}). Overlapping reads can land in any order, so the
   * last to land may hold older rows; the settling refetch starts after both and replaces them.
   * Other controllers get `read()` itself back.
   *
   * `lookup` marks a fetch of one row missing from the cache (getById). Lookups do not count as
   * overlapping each other, so a page that asks for several missing rows at once costs no refetch.
   */
  private _trackRead<T>(read: () => PromiseLike<T>, lookup = false): PromiseLike<T> {
    if (!this._refetchAfterOverlappingReads) return read();
    return this._trackOptedInRead(read, lookup);
  }

  private async _trackOptedInRead<T>(read: () => PromiseLike<T>, lookup: boolean): Promise<T> {
    const isSettle = this._settleReadStarting;
    this._settleReadStarting = false;
    if (!isSettle && this._liveReadCount(lookup) > 0) this._noteOverlap();
    const token = ++this._trackedReadCounter;
    this._trackedReads.set(token, { startedAt: Date.now(), lookup });
    try {
      return await read();
    } finally {
      this._trackedReads.delete(token);
      // A read that stalled, or that started before the latest settling refetch, may land over
      // newer rows: refetch once more.
      if (this._stalledReads.delete(token) || token <= this._tokenAtLastSettle) this._noteOverlap();
      // The caller applies the rows after this returns; the refetch starts on a later timer.
      else if (this._overlapSince !== null) this._scheduleSettle();
    }
  }

  /** Reads in flight that have not stalled, leaving out lookups if `ignoreLookups`. */
  private _liveReadCount(ignoreLookups = false): number {
    const now = Date.now();
    let live = 0;
    for (const [token, read] of this._trackedReads) {
      if (now - read.startedAt >= this._stalledReadMs) {
        this._trackedReads.delete(token);
        this._stalledReads.add(token);
      } else if (!(ignoreLookups && read.lookup)) {
        live++;
      }
    }
    return live;
  }

  /** Records that reads overlapped, or that a change arrived while a read was in flight. */
  private _noteOverlap(): void {
    if (this._closed) return;
    if (this._overlapSince === null) this._overlapSince = Date.now();
    this._scheduleSettle();
  }

  /**
   * Schedules the settling refetch: as soon as no read is in flight, but at most
   * `_settleMaxWaitMs` after the first overlap, and never sooner than `_settleMinIntervalMs` after
   * the previous one started. Calls while one is scheduled or running coalesce into it.
   */
  private _scheduleSettle(): void {
    if (this._closed || this._overlapSince === null || this._settling) return;
    const now = Date.now();
    const earliest = this._lastSettleAt + this._settleMinIntervalMs;
    const deadline = this._overlapSince + this._settleMaxWaitMs;
    const at = this._liveReadCount() === 0 ? Math.max(now, earliest) : Math.max(deadline, earliest);
    if (this._settleTimer) clearTimeout(this._settleTimer);
    this._settleTimer = setTimeout(
      () => {
        this._settleTimer = null;
        void this._settle();
      },
      Math.max(0, at - now)
    );
  }

  private async _settle(): Promise<void> {
    if (this._closed || this._overlapSince === null || this._settling) return;
    this._overlapSince = null;
    this._lastSettleAt = Date.now();
    this._settling = true;
    // Reads still in flight (only when the wait was capped) do not make this read an overlap,
    // which would repeat it at every cap while one hangs; one that lands later asks for another.
    this._tokenAtLastSettle = this._trackedReadCounter;
    this._settleReadStarting = true;
    try {
      // Not _refetchAllData: it skips while a refetch is in flight, and may refetch incrementally.
      await this._refetchAllDataFull();
    } finally {
      this._settleReadStarting = false;
      this._settling = false;
    }
    // Reads that overlapped this one ask for another, no sooner than _settleMinIntervalMs.
    if (this._overlapSince !== null) this._scheduleSettle();
  }

  /** Extract updated_at from a row-like object as epoch ms; returns null if not present/parsable */
  private _extractUpdatedAtMs(rowLike: unknown): number | null {
    try {
      if (!rowLike || typeof rowLike !== "object") return null;
      const value = (rowLike as Record<string, unknown>)["updated_at"];
      if (!value) return null;
      if (typeof value === "string") {
        const t = new Date(value).getTime();
        return isNaN(t) ? null : t;
      }
      if (value instanceof Date) {
        const t = (value as Date).getTime();
        return isNaN(t) ? null : t;
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Update max updated_at marker from a row-like object */
  private _bumpMaxUpdatedAtFrom(rowLike: unknown): void {
    const ts = this._extractUpdatedAtMs(rowLike);
    if (ts != null) {
      this._maxUpdatedAtMs = this._maxUpdatedAtMs == null ? ts + 100 : Math.max(this._maxUpdatedAtMs, ts + 100);
    }
  }

  /**
   * Subscribe to refetch status changes
   * @param listener Callback that receives the current refetch status
   * @returns Unsubscribe function
   */
  subscribeToRefetchStatus(listener: (isRefetching: boolean) => void) {
    this._refetchListeners.push(listener);
    // Immediately call with current status
    listener(this._isRefetching);
    return () => {
      this._refetchListeners = this._refetchListeners.filter((l) => l !== listener);
    };
  }

  private _onError?: (error: unknown) => void;
  private _keyColumns?: string[];

  private _keyedRow<Row>(row: Row): Row {
    if (!this._keyColumns || !row) return row;
    const values = row as Record<string, unknown>;
    return { ...row, id: JSON.stringify(this._keyColumns.map((column) => values[column])) };
  }

  // Keep SQL predicates on real columns; synthetic ids exist only in the cache.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _filterKey(query: any, id: unknown) {
    if (!this._keyColumns) return query.eq("id", id);
    const values = JSON.parse(String(id));
    for (const [index, column] of this._keyColumns.entries()) query = query.eq(column, values[index]);
    return query;
  }

  async _fetchRow(id: IDType): Promise<ResultOne | undefined> {
    const selectClause = (this._selectForSingleRow as string | undefined) ?? "*";
    const { data, error } = await this._filterKey(
      this._client.from(this._table).select(selectClause),
      id
    ).maybeSingle();
    if (error) {
      throw error;
    }
    return this._keyedRow(data) as unknown as ResultOne | undefined;
  }

  /**
   * Allow subclasses to enqueue a broadcast message for debounced processing.
   * Performs basic validation and table-name matching before queueing.
   */
  protected enqueueBroadcast(message: BroadcastMessage): void {
    if (this._keyColumns && message.type !== "gradebook_row_recalc_state" && message.data) {
      message = { ...message, data: this._keyedRow(message.data) };
    }
    if (this._closed) return;
    // Filter by table name if provided
    if (message.table && message.table !== this._table) {
      return;
    }
    if (
      !message.operation ||
      (message.operation !== "INSERT" &&
        message.operation !== "UPDATE" &&
        message.operation !== "DELETE" &&
        message.operation !== "BULK_UPDATE")
    ) {
      return;
    }

    // Handle bulk operations (BULK_UPDATE or large INSERT/DELETE) immediately
    // These already represent batched operations from statement-level triggers
    if (
      message.operation === "BULK_UPDATE" ||
      ("requires_refetch" in message &&
        message.requires_refetch &&
        "affected_count" in message &&
        message.affected_count &&
        message.affected_count >= 50)
    ) {
      this._handleBulkUpdate(message);
      return;
    }

    this._pendingOperations.push(message);
    this._scheduleBatchedOperations();
  }

  /**
   * Schedule batched operations to be processed after debounce interval
   */
  private _scheduleBatchedOperations(): void {
    if (this._debounceTimeout) {
      clearTimeout(this._debounceTimeout);
    }

    // Calculate delay: debounce interval + random jitter (if configured)
    // Jitter helps prevent thundering herd when many clients process events simultaneously
    const jitter = this._debounceJitter > 0 ? Math.random() * this._debounceJitter : 0;
    const delay = this._debounceInterval + jitter;

    this._debounceTimeout = setTimeout(async () => {
      await this._processBatchedOperations();
    }, delay);
  }

  /**
   * Process all pending batched operations in chronological order
   */
  private async _processBatchedOperations(): Promise<void> {
    if (this._closed) return;

    // Prevent concurrent batch processing
    if (this._isProcessingBatch) {
      // If we're already processing, reschedule this batch for later
      if (this._pendingOperations.length > 0) {
        this._scheduleBatchedOperations();
      }
      return;
    }

    if (this._pendingOperations.length === 0) {
      this._debounceTimeout = null;
      return;
    }

    // Set processing flag and take snapshot of pending operations
    this._isProcessingBatch = true;
    let finishBatch!: () => void;
    this._batchProcessing = new Promise<void>((resolve) => {
      finishBatch = resolve;
    });
    const operations = [...this._pendingOperations];
    this._pendingOperations = [];
    this._debounceTimeout = null;

    // Group consecutive operations of the same type to enable batching
    // while preserving overall chronological order
    const batches: { type: "INSERT" | "UPDATE" | "DELETE"; messages: BroadcastMessage[] }[] = [];
    let currentBatch: { type: "INSERT" | "UPDATE" | "DELETE"; messages: BroadcastMessage[] } | null = null;

    for (const operation of operations) {
      if (
        !operation.operation ||
        (operation.operation !== "INSERT" &&
          operation.operation !== "UPDATE" &&
          operation.operation !== "DELETE" &&
          operation.operation !== "BULK_UPDATE")
      ) {
        continue;
      }

      // BULK_UPDATE messages are handled separately and should not be in the batch queue
      if (operation.operation === "BULK_UPDATE") {
        continue;
      }

      if (!currentBatch || currentBatch.type !== operation.operation) {
        // Start a new batch
        currentBatch = { type: operation.operation, messages: [operation] };
        batches.push(currentBatch);
      } else {
        // Add to current batch
        currentBatch.messages.push(operation);
      }
    }

    // Process batches in chronological order, awaiting each batch to complete
    // before moving to the next to prevent race conditions
    try {
      for (const batch of batches) {
        try {
          switch (batch.type) {
            case "INSERT":
              await this._handleInsertBatch(batch.messages);
              break;
            case "UPDATE":
              await this._handleUpdateBatch(batch.messages);
              break;
            case "DELETE":
              await this._handleDeleteBatch(batch.messages);
              break;
          }
        } catch (error) {
          // Log error but continue processing remaining batches
          Sentry.captureException(error);
        }
      }
    } finally {
      // Clear processing flag
      this._isProcessingBatch = false;
      this._batchProcessing = null;
      finishBatch();
    }

    // If more operations arrived while we were processing, schedule another batch
    if (this._pendingOperations.length > 0) {
      this._scheduleBatchedOperations();
    }
  }

  /**
   * Refetch multiple rows by their IDs using IN queries with batching
   */
  /**
   * @param queriedIds when given, receives every id whose batch query succeeded, so a caller can
   * tell "no longer visible" (queried, absent) apart from "query failed" (not queried).
   */
  private async _refetchRowsByIds(ids: IDType[], queriedIds?: Set<IDType>): Promise<Map<IDType, ResultOne>> {
    const results = new Map<IDType, ResultOne>();
    if (this._keyColumns) {
      for (const id of ids) {
        const row = await this._fetchRow(id);
        queriedIds?.add(id);
        if (row) results.set(id, row);
      }
      return results;
    }
    const batchSize = 100;
    const selectClause = (this._selectForSingleRow as string | undefined) ?? "*";

    // Process IDs in batches of 100
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);

      try {
        const { data, error } = await this._client.from(this._table).select(selectClause).in("id", batch);

        if (error) {
          Sentry.captureException(error);
          continue;
        }

        for (const id of batch) queriedIds?.add(id);
        if (data) {
          for (const row of data) {
            const typedRow = row as unknown as ResultOne;
            const id = (typedRow as ResultOne & { id: IDType }).id;
            results.set(id, typedRow);
          }
        }
      } catch (error) {
        Sentry.captureException(error);
      }
    }

    return results;
  }

  /**
   * Return an independent copy of the base query whose URL can be mutated
   * safely.
   *
   * PostgREST builders are NOT immutable: `.order()`, `.gt()`, `.range()`,
   * etc. mutate `this.url.searchParams` (appending in the case of `order`/
   * `gt`) and return `this`. The copy constructor (`new PostgrestFilterBuilder(q)`)
   * copies the `url` *reference* rather than cloning it, so a "derived" query
   * still shares — and mutates — the original's URL. Deriving from `this._query`
   * without cloning therefore leaks clauses back into `this._query`, and across
   * repeated refetches (e.g. a realtime reconnect storm) this accumulates
   * `order=id.asc,id.asc,…` and duplicate `updated_at=gt.…` filters until the
   * request grows large enough that PostgREST rejects it with 400 Bad Request.
   *
   * Cloning the URL here keeps `this._query` pristine for every refetch.
   */
  private _freshQuery(): PostgrestFilterBuilder<
    Database["public"],
    Database["public"]["Tables"][RelationName]["Row"],
    ResultOne[],
    RelationName,
    Database["public"]["Tables"][RelationName]["Relationships"]
  > {
    const fresh = new PostgrestFilterBuilder(this._query);
    (fresh as unknown as { url: URL }).url = new URL((this._query as unknown as { url: URL }).url.toString());
    return fresh as unknown as PostgrestFilterBuilder<
      Database["public"],
      Database["public"]["Tables"][RelationName]["Row"],
      ResultOne[],
      RelationName,
      Database["public"]["Tables"][RelationName]["Relationships"]
    >;
  }

  /**
   * Incremental refetch using updated_at watermark if available.
   * Falls back to no-op if watermark is not set or table lacks updated_at.
   */
  private async _refetchSinceMaxUpdatedAt(): Promise<void> {
    if (this._closed) return;
    if (this._maxUpdatedAtMs == null) {
      return; // No watermark yet
    }

    this._isRefetching = true;
    this._refetchListeners.forEach((listener) => listener(true));

    const sinceIso = new Date(this._maxUpdatedAtMs).toISOString();

    const ourQuery = this._freshQuery()
      .gt("updated_at", sinceIso)
      .order("updated_at", { ascending: true, nullsFirst: false })
      .order("id", { ascending: true });

    try {
      let page = 0;
      const pageSize = POSTGREST_PAGE_SIZE_DEFAULT;
      const changedRows: ResultOne[] = [];

      // Fetch in pages ordered by updated_at to advance watermark monotonically
      // This still drastically reduces transferred data compared to a full refetch.
      for (;;) {
        const rangeStart = page * pageSize;
        const rangeEnd = (page + 1) * pageSize - 1;

        const { data, error } = await ourQuery.range(rangeStart, rangeEnd);

        if (this._closed) return;
        if (error) {
          // If the table has no updated_at or filter failed, abort incremental silently
          throw error;
        }
        if (!data || data.length === 0) {
          break;
        }
        changedRows.push(...(data as unknown as ResultOne[]));
        if (data.length < pageSize) {
          break;
        }
        page++;
      }

      if (changedRows.length === 0) {
        return;
      }

      const entered: ResultOne[] = [];
      const left: ResultOne[] = [];

      // Build quick lookup for current rows by id
      const currentById = new Map<IDType, PossiblyTentativeResult<ResultOne>>(
        this._rows.map((r) => [(r as unknown as ResultOne & { id: IDType }).id as IDType, r])
      );

      for (const row of changedRows) {
        const id = (row as unknown as ResultOne & { id: IDType }).id;
        const matchesFilter = this._matchesRealtimeFilter(row as unknown as Record<string, unknown>);
        const existing = currentById.get(id);

        // Advance watermark as we see rows; ensures subsequent calls continue where we left off
        this._bumpMaxUpdatedAtFrom(row as unknown as Record<string, unknown>);

        if (existing && !matchesFilter) {
          // No longer matches → remove
          this._removeRow(id);
          left.push(existing as unknown as ResultOne);
          currentById.delete(id);
        } else if (existing && matchesFilter) {
          // Update in place
          this._updateRow(id, row as ResultOne & { id: IDType }, false);
          currentById.set(id, row as unknown as PossiblyTentativeResult<ResultOne>);
        } else if (!existing && matchesFilter) {
          // Newly matching / newly created
          this._addRow({ ...(row as ResultOne), __db_pending: false } as PossiblyTentativeResult<ResultOne>);
          entered.push(row);
          currentById.set(id, row as unknown as PossiblyTentativeResult<ResultOne>);
        }
        // else (!existing && !matchesFilter) → ignore
      }

      // Notify list listeners only once for entered/left bundles when there were membership changes
      if (entered.length > 0 || left.length > 0) {
        this._listDataListeners.forEach((listener) =>
          listener(this._rows as unknown as ResultOne[], { entered, left })
        );
      }
    } catch (error) {
      // If incremental fails (e.g., due to missing column), fall back to full refetch on next attempt
      Sentry.captureException(error);
      this._maxUpdatedAtMs = null;
    } finally {
      this._isRefetching = false;
      this._refetchListeners.forEach((listener) => listener(false));
    }
  }

  /**
   * Fetch initial data with pagination
   */
  private async _fetchInitialData(loadEntireTable: boolean): Promise<ResultOne[]> {
    const rows: ResultOne[] = [];
    let page = 0;
    const pageSize = POSTGREST_PAGE_SIZE_DEFAULT;
    let nRows: number | undefined;

    // Order by the primary key to ensure deterministic pagination
    // This prevents rows from being skipped or duplicated across page boundaries
    // when PostgreSQL returns results in non-deterministic order.
    // NOTE: PostgREST builders are mutable and `.order()` appends to the shared
    // URL, so we derive from a cloned query (`_freshQuery`) to avoid leaking
    // `order=id.asc` into `this._query` on every refetch.
    let orderedQuery = this._freshQuery();
    for (const column of this._keyColumns ?? ["id"]) orderedQuery = orderedQuery.order(column, { ascending: true });

    if (loadEntireTable) {
      // Load initial data, do all of the pages.
      // If nRows is specified, only fetch up to nRows, otherwise fetch all pages until no more data
      while (!this._closed) {
        const rangeStart = page * pageSize;
        let rangeEnd = (page + 1) * pageSize - 1;
        if (typeof nRows === "number") {
          if (rangeStart >= nRows) break;
          rangeEnd = Math.min(rangeEnd, nRows - 1);
        }
        const { data, error } = await orderedQuery.range(rangeStart, rangeEnd);
        if (this._closed) {
          return [];
        }
        if (error) {
          throw error;
        }
        if (!data || data.length === 0) {
          break;
        }
        rows.push(...(data as unknown as ResultOne[]).map((row) => this._keyedRow(row)));
        if (data.length < pageSize) {
          break;
        }
        page++;
      }
    } else {
      const { data, error } = await orderedQuery;
      if (error) {
        throw error;
      }
      if (!data || data.length === 0) {
        return [];
      }
      rows.push(...(data as unknown as ResultOne[]).map((row) => this._keyedRow(row)));
    }

    this._lastFetchTimestamp = Date.now();
    return rows;
  }

  /**
   * Refetch all data and notify subscribers of changes (full refresh)
   */
  private async _refetchAllDataFull({ throwOnError = false }: { throwOnError?: boolean } = {}): Promise<void> {
    // Set refetch state to true and notify listeners
    this._isRefetching = true;
    this._refetchListeners.forEach((listener) => listener(true));

    try {
      const oldRows = [...this._rows];
      const newData = await this._trackRead(() => this._fetchInitialData(true));
      if (this._closed) return;

      // Convert new data to our internal format
      const newRows = newData.map((row) => ({
        ...row,
        __db_pending: false
      })) as PossiblyTentativeResult<ResultOne>[];

      // Calculate changes for list listeners
      const oldIds = new Set(oldRows.map((r) => (r as ResultOne & { id: IDType }).id));
      const newIds = new Set(newRows.map((r) => (r as ResultOne & { id: IDType }).id));

      const entered = newRows.filter((r) => !oldIds.has((r as ResultOne & { id: IDType }).id)) as ResultOne[];
      const left = oldRows.filter((r) => !newIds.has((r as ResultOne & { id: IDType }).id)) as ResultOne[];
      // If membership (by id) has not changed, avoid replacing the array and avoid list notifications.
      if (entered.length === 0 && left.length === 0) {
        const nextById = new Map<IDType, PossiblyTentativeResult<ResultOne>>(
          newRows.map((r) => [(r as ResultOne & { id: IDType }).id, r])
        );

        // Update existing rows in place and notify item listeners
        let anyChanges = false;
        for (let i = 0; i < this._rows.length; i++) {
          const current = this._rows[i] as unknown as ResultOne & { id: IDType };
          const updated = nextById.get(current.id);
          if (updated) {
            // Only notify if deeply different
            if (!this._deepEqualObjects(current, updated)) {
              this._rows[i] = updated as PossiblyTentativeResult<ResultOne>;
              this._rowsById.set(current.id, updated as PossiblyTentativeResult<ResultOne>);
              const listeners = this._itemDataListeners.get(current.id);
              if (listeners) {
                listeners.forEach((listener) => listener(this._rows[i]));
              }
              anyChanges = true;
            }
          }
        }
        if (anyChanges) {
          // Optimization opportunity: we should fix it so that no subscriber depends on this behavior
          this._rows = newRows;
          this._rebuildRowsById();
          this._rebuildIndexesAndNotifyListeners();
          this._listDataListeners.forEach((listener) => listener(this._rows, { entered, left }));
        }
      } else {
        // Membership changed: replace rows and notify list + item listeners accordingly
        this._rows = newRows;
        this._rebuildRowsById();
        this._rebuildIndexesAndNotifyListeners();

        // Notify list listeners
        this._listDataListeners.forEach((listener) => listener(this._rows, { entered, left }));

        // Notify item listeners only for newly entered or changed items
        const oldById = new Map<IDType, PossiblyTentativeResult<ResultOne>>(
          oldRows.map((r) => [(r as ResultOne & { id: IDType }).id, r as PossiblyTentativeResult<ResultOne>])
        );
        const enteredIdSet = new Set<IDType>(entered.map((r) => (r as ResultOne & { id: IDType }).id));

        for (const row of newRows) {
          const id = (row as ResultOne & { id: IDType }).id;
          const listeners = this._itemDataListeners.get(id);
          if (!listeners) continue;
          if (enteredIdSet.has(id)) {
            listeners.forEach((listener) => listener(row));
            continue;
          }
          const previous = oldById.get(id);
          if (!this._deepEqualObjects(previous as unknown, row as unknown)) {
            listeners.forEach((listener) => listener(row));
          }
        }

        // Notify item listeners for removed items
        for (const row of left) {
          const id = (row as ResultOne & { id: IDType }).id;
          const listeners = this._itemDataListeners.get(id);
          if (listeners) {
            listeners.forEach((listener) => listener(undefined));
          }
        }
      }
    } catch (error) {
      Sentry.captureException(error);
      this._onError?.(error);
      if (throwOnError) throw error;
    } finally {
      // Set refetch state to false and notify listeners
      this._isRefetching = false;
      this._refetchListeners.forEach((listener) => listener(false));
    }
  }

  /**
   * Run {@link _refetchAllData} after the refetch in flight, instead of skipping it as
   * `_refetchAllData` does. For a signal that rows changed after the in-flight refetch may have
   * read them, such as a bulk broadcast that asks for a full refresh. Callers that arrive while one
   * is already queued share it.
   */
  private _refetchAllDataAfterInFlight(): Promise<void> {
    if (!this._isRefetching) return this._refetchAllData();
    if (!this._followUpRefetch) {
      this._followUpRefetch = (async () => {
        try {
          while (this._isRefetching && !this._closed) {
            await this._untilClosed(this.waitForRefetchToComplete());
          }
        } finally {
          this._followUpRefetch = null;
        }
        if (this._closed) return;
        await this._refetchAllData();
      })();
    }
    return this._followUpRefetch;
  }

  /**
   * Unified refetch that prefers incremental-by-updated_at when available; otherwise full refresh
   */
  private async _refetchAllData(): Promise<void> {
    if (this._isRefetching) {
      return;
    }
    this._lastFetchTimestamp = Date.now();
    if (this._maxUpdatedAtMs != null && !this._fullRefetchOnReconnect) {
      await this._refetchSinceMaxUpdatedAt();
      return;
    }
    await this._refetchAllDataFull();
  }

  private _lastRefetchAllTime = 0;
  /**
   * Public method to refetch all data for this controller's query and notify subscribers.
   * Useful when entries may have been created after the initial fetch but before
   * realtime subscriptions were established by the consumer.
   */
  async refetchAll(): Promise<void> {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call refetchAll(). This indicates a stale reference is being used.`
      );
    }
    // If a refetch is already in flight (e.g. triggered by a realtime
    // reconnection or another caller), don't kick off a duplicate — but DO
    // wait for it to complete. Returning immediately here defeats the whole
    // point of `await refetchAll()` as a "data ready" signal: callers like
    // FinalizeSubmissionEarly rely on the await to gate a success toast that
    // means "the new rows are now in the cache." Without this wait, they
    // race the toast against the still-in-flight refetch, and downstream
    // tests/UI flicker between empty and populated states.
    if (this._isRefetching) {
      await this.waitForRefetchToComplete();
      return;
    }
    if (Date.now() - this._lastRefetchAllTime < 3000) {
      throw new Error("Refetch all called too frequently");
    }
    this._lastRefetchAllTime = Date.now();

    await this._refetchAllData();
  }

  /**
   * Full refetch for a caller that has just committed a write and needs the cache to show it,
   * such as Manage Groups after Publish Changes or Copy Groups.
   *
   * Differs from {@link refetchAll} in four ways. It is not rate-limited, so a second publish a
   * few seconds after the first still refreshes. It never settles for a refetch that was already
   * in flight, because that one may have read before the write committed: it waits for it and
   * then fetches again; the same goes for a batch of realtime row refetches. It always fetches
   * every row, never only rows newer than the `updated_at` watermark, because a write to a joined
   * table does not touch this table's `updated_at`. And it rejects if the fetch fails, so the
   * caller can tell the user that the page may be out of date.
   */
  async refetchAllAfterWrite(): Promise<void> {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call refetchAllAfterWrite(). This indicates a stale reference is being used.`
      );
    }
    // An initial load still in flight may also have read before the write.
    await this.readyPromise;
    // So may a refetch or a batch of realtime row refetches in flight. Let them land first so
    // that their rows cannot overwrite ours afterwards.
    while ((this._isRefetching || this._batchProcessing) && !this._closed) {
      if (this._isRefetching) await this._untilClosed(this.waitForRefetchToComplete());
      else if (this._batchProcessing) await this._untilClosed(this._batchProcessing);
    }
    if (this._closed) return;
    this._lastRefetchAllTime = Date.now();
    this._lastFetchTimestamp = Date.now();
    await this._refetchAllDataFull({ throwOnError: true });
  }

  /**
   * Public method to run an incremental since-watermark catch-up refetch.
   *
   * Useful for consumers that need to guarantee fresh data at a specific
   * UI moment (e.g., a modal opening) without paying the cost of a full
   * refetch. This is much cheaper than `refetchAll()` because it only
   * fetches rows whose `updated_at > _maxUpdatedAtMs`. It is also safe to
   * call frequently: there is no rate limit (unlike `refetchAll`), and
   * concurrent calls are coalesced here by piggybacking on any in-flight
   * refetch via `waitForRefetchToComplete()`.
   *
   * Falls back to no-op if the table has no `updated_at` watermark or if
   * the controller is closed.
   */
  async catchUpSinceWatermark(): Promise<void> {
    if (this._closed) return;
    if (this._maxUpdatedAtMs == null) return;
    if (!this._shouldEnableAutoRefetch()) return;
    // If a refetch is already in flight (e.g. a reconnection-driven
    // `_refetchSinceMaxUpdatedAt` or a `refetchAll`), don't issue a second
    // `gt("updated_at", …)` query against the same watermark. Two concurrent
    // refetches would both call `_addRow`/`_updateRow`/`_bumpMaxUpdatedAtFrom`
    // and double-fire `_listDataListeners`, producing half-applied snapshots
    // and a clobbered watermark. Mirror the guard in `_refetchAllData`:
    // piggyback on the in-flight refetch and return.
    if (this._isRefetching) {
      await this.waitForRefetchToComplete();
      return;
    }
    await this._refetchSinceMaxUpdatedAt();
  }

  /**
   * Public method to refetch specific rows by their IDs and update the controller state.
   * Uses batched IN queries to efficiently fetch multiple rows at once.
   * @param ids Array of row IDs to refetch
   */
  async refetchByIds(ids: IDType[]): Promise<void> {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call refetchByIds(). This indicates a stale reference is being used.`
      );
    }
    if (ids.length === 0) {
      return;
    }

    const queriedIds = new Set<IDType>();
    const refetchedRows = await this._trackRead(() => this._refetchRowsByIds(ids, queriedIds));
    if (this._closed) return;
    for (const id of queriedIds) {
      if (!refetchedRows.has(id)) this._removeRow(id);
    }

    // Mirror the matchesFilter handling in _handleUpdate so that a row whose
    // refetched state no longer matches the realtime filter is evicted from
    // the cache (e.g. a discussion_thread whose root_class_id was nulled out
    // after a duplicate-merge no longer belongs in the teaser list).
    for (const [id, row] of refetchedRows) {
      const existingRow = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === id);
      const matchesFilter = this._matchesRealtimeFilter(row as unknown as Record<string, unknown>);

      if (existingRow && !matchesFilter) {
        this._removeRow(id);
      } else if (existingRow && matchesFilter) {
        this._updateRow(id, row as ResultOne & { id: IDType }, false);
      } else if (!existingRow && matchesFilter) {
        this._addRow({
          ...row,
          __db_pending: false
        });
      }
    }
  }

  /**
   * Get the list of relevant channel types for this table
   */
  private _getRelevantChannelTypes(): ChannelType[] {
    return TABLE_TO_CHANNEL_MAP[this._table] || [];
  }

  /**
   * Check if a channel status is relevant for this table
   */
  private _isChannelRelevantForTable(channelStatus: ChannelStatus): boolean {
    const relevantTypes = this._getRelevantChannelTypes();

    // If table explicitly has no broadcasts (empty array in map), no channels are relevant
    if (this._table in TABLE_TO_CHANNEL_MAP && relevantTypes.length === 0) {
      return false;
    }

    // If table is not in map at all, consider all channels relevant (conservative approach)
    if (!(this._table in TABLE_TO_CHANNEL_MAP)) {
      return true;
    }

    // Check if this channel type is relevant for our table
    if (!relevantTypes.includes(channelStatus.type as ChannelType)) {
      return false;
    }

    // For submission-specific channels, verify the submission ID matches if we're tracking a submission
    if (
      this._submissionId &&
      (channelStatus.type === "submission_graders" || channelStatus.type === "submission_user")
    ) {
      return channelStatus.submissionId === this._submissionId;
    }

    return true;
  }

  /**
   * Check if all relevant channels are currently in a connected state
   */
  private _areRelevantChannelsConnected(): boolean {
    for (const [, state] of this._lastChannelStates) {
      if (state !== "joined") {
        return false;
      }
    }
    return this._lastChannelStates.size > 0; // Must have at least one channel tracked
  }

  /**
   * Handle connection status changes (debounced to avoid thrashing during channel oscillations)
   * Only refetches when channels relevant to this table's data reconnect
   * Does NOT refetch on initial connection, only on subsequent reconnections
   */
  private _handleConnectionStatusChange(status: ConnectionStatus): void {
    // Track which relevant channels have reconnected
    const relevantReconnections: string[] = [];
    // Track whether at least one relevant channel reached "joined" for the
    // first time during this status update. We use this to drive the
    // initial-data catch-up refetch (see _needsCatchUpAfterInitialDataHydration).
    let relevantInitialJoinHappened = false;

    for (const channel of status.channels) {
      if (!this._isChannelRelevantForTable(channel)) {
        continue; // Skip channels not relevant to this table
      }

      const previousState = this._lastChannelStates.get(channel.name);
      const isChannelNowConnected = channel.state === "joined";
      const hadCompletedInitialConnection = this._channelsCompletedInitialConnection.has(channel.name);

      // Only treat as reconnection if:
      // 1. Channel had previously completed an initial connection (not the first time)
      // 2. Channel was disconnected in the previous state
      // 3. Channel is now connected
      const wasChannelDisconnected = previousState !== undefined && previousState !== "joined";
      const isReconnection = hadCompletedInitialConnection && wasChannelDisconnected && isChannelNowConnected;

      if (isReconnection) {
        relevantReconnections.push(channel.name);
      }

      // Mark channel as having completed initial connection once it reaches "joined" state for the first time
      if (isChannelNowConnected && !hadCompletedInitialConnection) {
        this._channelsCompletedInitialConnection.add(channel.name);
        relevantInitialJoinHappened = true;
      }

      // Update tracked state
      this._lastChannelStates.set(channel.name, channel.state);
    }

    // First-time channel join after hydrating from initialData: rows that
    // were INSERTed between the SSR fetch and channel-join are not delivered
    // by realtime broadcasts (those only cover events after we joined). Run
    // a refetch to catch them. For tables with `updated_at`, _refetchAllData
    // does a cheap since-watermark refetch; for tables without (e.g.
    // rubric_checks/rubrics/rubric_criteria), it falls back to a full
    // refetch — which is exactly what's needed when the SSR cache was stale
    // at hydration time. We deliberately bypass `_shouldEnableAutoRefetch()`
    // here because that gate is meant to suppress *periodic reconnect*
    // refetches on tables without watermarks, not the one-shot post-SSR
    // catch-up. Skipping the catch-up for these tables produced a flake:
    // the SSR cache for `rubric_checks:${assignment_id}:staff` could return
    // an empty/stale snapshot if the cache was populated before assignment
    // setup completed, and without catch-up the rubricChecksController stayed
    // empty forever, making `useRubricCriteriaInstances` filter out applied
    // global checks (Self Review Check 2 region never mounted in CI).
    //
    // Crucially this branch is gated by `!_postSsrCatchUpDone` so it fires
    // EXACTLY ONCE per controller lifetime — never on later reconnects or
    // channel rejoins. Pages that mount many SSR-hydrated controllers (e.g.
    // lab-sections w/ ~6) would otherwise stack one full refetch per
    // controller per status change, blowing the navigation wall-clock.
    if (
      relevantInitialJoinHappened &&
      this._needsCatchUpAfterInitialDataHydration &&
      !this._postSsrCatchUpDone &&
      this._ready &&
      !this._closed
    ) {
      this._needsCatchUpAfterInitialDataHydration = false;
      this._postSsrCatchUpDone = true;
      // Fire and forget — _refetchAllData internally guards against
      // overlapping refetches.
      void this._refetchAllData();
    }

    // Only refetch if a relevant channel has reconnected (not initial connection)
    if (relevantReconnections.length > 0 && this._ready) {
      // Determine if auto-refetch should be enabled for this table
      const shouldAutoRefetch = this._shouldEnableAutoRefetch();

      if (!shouldAutoRefetch) {
        // Skip refetch for tables without updated_at (unless explicitly enabled)
        return;
      }

      // Clear any pending refetch
      if (this._connectionStatusDebounceTimer) {
        clearTimeout(this._connectionStatusDebounceTimer);
      }

      // Schedule refetch after a short delay to let connection stabilize
      this._connectionStatusDebounceTimer = setTimeout(() => {
        this._connectionStatusDebounceTimer = null;
        if (!this._closed && this._areRelevantChannelsConnected()) {
          // Skip refetch if we just fetched within the last 3 seconds (e.g., initial load)
          const timeSinceLastFetch = Date.now() - this._lastFetchTimestamp;
          if (timeSinceLastFetch < 3000) {
            // That fetch may have read before changes missed while disconnected. Controllers that
            // opt in refetch once the window has passed instead of skipping.
            if (this._trailingReconnectRefetch) {
              this._connectionStatusDebounceTimer = setTimeout(() => {
                this._connectionStatusDebounceTimer = null;
                if (!this._closed && this._areRelevantChannelsConnected()) {
                  void this._refetchAllDataAfterInFlight();
                }
              }, 3000 - timeSinceLastFetch);
            }
            return;
          }
          // Only refetch if relevant channels are still connected after the debounce period.
          // _refetchAllData skips while a refetch is in flight, which may have read before the
          // changes missed while disconnected; opted-in controllers settle after it instead.
          if (this._refetchAfterOverlappingReads && this._liveReadCount() > 0) this._noteOverlap();
          else this._refetchAllData();
        }
      }, 1000); // 1 second debounce for connection status
    }
  }

  /**
   * Determine if auto-refetch should be enabled for this table.
   * Returns true if:
   * - enableAutoRefetch is explicitly true, OR
   * - enableAutoRefetch is undefined AND table has updated_at column
   * Returns false if:
   * - enableAutoRefetch is explicitly false, OR
   * - enableAutoRefetch is undefined AND table does NOT have updated_at column
   */
  private _shouldEnableAutoRefetch(): boolean {
    if (this._enableAutoRefetch === true) {
      return true;
    }
    if (this._enableAutoRefetch === false) {
      return false;
    }
    // Default behavior: only refetch if table has updated_at
    return TABLES_WITH_UPDATED_AT.has(this._table);
  }

  constructor({
    query,
    onError,
    keyColumns,
    client,
    table,
    classRealTimeController,
    selectForSingleRow,
    submissionId,
    additionalRealTimeControllers,
    realtimeFilter,
    debounceInterval,
    loadEntireTable = true,
    initialData,
    enableAutoRefetch,
    autoFetchMissingRows,
    debounceJitter,
    shouldRefetchUncachedIdOnly,
    fullRefetchOnReconnect,
    trailingReconnectRefetch,
    refetchAfterOverlappingReads
  }: {
    query: PostgrestFilterBuilder<
      Database["public"],
      Database["public"]["Tables"][RelationName]["Row"],
      ResultOne[],
      RelationName,
      Database["public"]["Tables"][RelationName]["Relationships"]
    >;
    /** Reports background full-refresh failures to the caller without changing existing error handling. */
    onError?: (error: unknown) => void;
    /** Natural key columns for read-only caches without id. Cached rows receive a JSON-encoded synthetic id. */
    keyColumns?: (keyof DatabaseTableTypes[RelationName]["Row"] & string)[];
    client: SupabaseClient<Database>;
    table: RelationName;
    classRealTimeController?: ClassRealTimeController;
    /** Additional realtime controllers (e.g., DiscussionThreadRealTimeController, OfficeHoursRealTimeController) */
    additionalRealTimeControllers?: PawtograderRealTimeController[];
    /** Select clause to use for single-row refetches (preserves joins) */
    selectForSingleRow?: Query;
    submissionId?: number;
    /** Optional filter for real-time events to match only rows that would be included in the query */
    realtimeFilter?: RealtimeFilter<RelationName>;
    debounceInterval?: number;
    loadEntireTable?: boolean;
    /** Optional pre-loaded initial data to hydrate the controller without fetching. Query is still required for refetches. */
    initialData?: ResultOne[];
    /**
     * Controls auto-refetch behavior on reconnection.
     * - undefined (default): Auto-refetch only if table has updated_at column
     * - true: Always auto-refetch on reconnection
     * - false: Never auto-refetch on reconnection
     */
    enableAutoRefetch?: boolean;
    /**
     * Controls whether this table should auto-fetch missing rows.
     * If true, auto-fetch missing rows on getById.
     * If false, never auto-fetch missing rows on getById.
     */
    autoFetchMissingRows?: boolean;
    /**
     * Maximum jitter to add to debounce interval (in ms).
     * Used to prevent thundering herd when many clients reconnect simultaneously.
     * Set to 0 for real-time sensitive tables like chat messages.
     * Default: 500ms
     */
    debounceJitter?: number;
    /**
     * For an ID-only UPDATE (`{ id }` as data) about a row this controller doesn't hold, decides
     * whether to fetch it. Without it, every such row is fetched. Privacy-aware broadcasts send
     * every private row to every subscriber as an id, so most of those fetches return nothing:
     * help_requests uses this to fetch only tickets the user is on (#1310). Rows already held are
     * always refetched, so updates and RLS evictions still apply. Inserts are unaffected.
     */
    shouldRefetchUncachedIdOnly?: (id: IDType) => boolean;
    /** When true, reconnect refetches replace the full row set instead of using updated_at watermark so hard deletes while offline are reconciled. */
    fullRefetchOnReconnect?: boolean;
    /**
     * A reconnect within 3 s of the last fetch normally refetches nothing, on the assumption that
     * the fetch is recent enough. It may have read before changes broadcast while disconnected,
     * so with this set the controller refetches once the 3 s have passed instead.
     */
    trailingReconnectRefetch?: boolean;
    /**
     * Reads of the same rows can land in any order, so when two overlap, the one that lands last
     * may hold older rows. With this set, a read that starts while another is in flight, or a
     * reconnect during a read, schedules one full refetch for after they finish; it starts after
     * every overlapping read, so its rows are current. Bursts coalesce into one refetch, at most
     * one starts per second, and one waits no longer than 5 s for reads in flight. Each extra
     * refetch loads the whole table, so this suits small tables that change rarely.
     */
    refetchAfterOverlappingReads?: boolean;
  }) {
    this._onError = onError;
    this._keyColumns = keyColumns;
    this._rows = [];
    this._client = client;
    this._query = query;
    this._table = table;
    this._classRealTimeController = classRealTimeController || null;
    this._additionalRealTimeControllers = additionalRealTimeControllers || [];
    this._submissionId = submissionId || null;
    this._selectForSingleRow = selectForSingleRow;
    this._realtimeFilter = realtimeFilter || null;
    this._shouldRefetchUncachedIdOnly = shouldRefetchUncachedIdOnly ?? null;
    this._fullRefetchOnReconnect = fullRefetchOnReconnect ?? false;
    this._trailingReconnectRefetch = trailingReconnectRefetch ?? false;
    this._refetchAfterOverlappingReads = refetchAfterOverlappingReads ?? false;
    this._debounceInterval = debounceInterval || 500;
    // Default jitter reduced from 5000ms to 500ms to improve perceived responsiveness
    // while still providing some thundering herd protection
    this._debounceJitter = debounceJitter ?? 500;
    this._enableAutoRefetch = enableAutoRefetch;
    this._autoFetchMissingRows = autoFetchMissingRows ?? true;
    // Track controller creation
    const tableName = table as string;
    const currentCount = TableController._controllerCounts.get(tableName) || 0;
    const newCount = currentCount + 1;
    TableController._controllerCounts.set(tableName, newCount);

    // Only log creation if there are more than 10 live controllers for this table
    if (newCount > 10) {
      // eslint-disable-next-line no-console
      console.log(
        `⚠️ TableController created for "${tableName}" (count: ${newCount} - potential leak!)`,
        Object.fromEntries(TableController._controllerCounts)
      );
      Sentry.addBreadcrumb({
        category: "tableController",
        message: `TableController created for "${tableName}" - count exceeds threshold`,
        level: "warning",
        data: {
          table: tableName,
          count: newCount,
          debugId: this._debugID,
          allCounts: Object.fromEntries(TableController._controllerCounts)
        }
      });
      Sentry.captureMessage(`TableController created for "${tableName}" - count exceeds threshold`, {
        level: "warning"
      });
    }
    this._readyPromise = new Promise(async (resolve, reject) => {
      try {
        const messageHandler = (message: BroadcastMessage) => {
          this.enqueueBroadcast(message);
          if (message.type !== "gradebook_row_recalc_state" && message.data) {
            this._bumpMaxUpdatedAtFrom(message.data);
          }
        };

        // Use provided initial data or fetch it
        if (this._closed) {
          resolve();
          return;
        }

        let dataToLoad: ResultOne[];
        if (initialData) {
          // Use pre-loaded data from server (skip initial fetch)
          dataToLoad = initialData.map((row) => this._keyedRow(row));
          // Server-hydrated rows never pass the fetch hook; hand them to the taint ingest.
          const ingest = bugReportIngest.sink;
          if (ingest) ingest.rows(table, initialData, this._bugReportSelect());
          // We did not hit the database from the browser yet, so we have no
          // guarantee that initialData contains rows inserted just before
          // page load (cache invalidation might still be in flight). Schedule
          // a since-watermark catch-up refetch after the realtime channel
          // joins — see _handleConnectionStatusChange.
          this._needsCatchUpAfterInitialDataHydration = true;
        } else {
          // Fetch data from database
          dataToLoad = await this._fetchInitialData(loadEntireTable);
        }

        if (this._closed) {
          resolve();
          return;
        }

        this._rows = dataToLoad.map((row) => ({
          ...row,
          __db_pending: false
        }));
        this._rebuildRowsById();
        // Bring any indexes built before the initial fetch resolved in sync,
        // and notify subscribers (e.g. `useIndexedTableControllerValue`) that
        // were registered against the previously-empty controller.
        this._rebuildIndexesAndNotifyListeners();

        // Initialize watermark
        for (const r of this._rows) {
          this._bumpMaxUpdatedAtFrom(r);
        }

        // Set up realtime subscription if controller is provided.
        //
        // `isClosed` matters as much as our own `_closed`: the initial fetch above is awaited,
        // and a navigation during that fetch closes the class controller without closing this
        // TableController. Subscribing then throws out of this promise executor as an unhandled
        // rejection. A closed controller has torn down its channels and can never be revived, so
        // there is nothing to subscribe to — skip it and leave the fetched rows in place.
        if (!this._closed && this._classRealTimeController && !this._classRealTimeController.isClosed) {
          if (this._submissionId) {
            this._classRealtimeUnsubscribe = this._classRealTimeController.subscribeToTableForSubmission(
              table,
              this._submissionId,
              messageHandler
            );
          } else {
            this._classRealtimeUnsubscribe = this._classRealTimeController.subscribeToTable(table, messageHandler);
          }

          // Subscribe to connection status changes for reconnection handling
          this._classStatusUnsubscribe = this._classRealTimeController.subscribeToStatus((status) => {
            if (this._closed) return;
            this._handleConnectionStatusChange(status);
          });

          // Initialize channel state tracking with current states
          const initialStatus = this._classRealTimeController.getConnectionStatus();
          for (const channel of initialStatus.channels) {
            if (this._isChannelRelevantForTable(channel)) {
              this._lastChannelStates.set(channel.name, channel.state);
            }
          }
        }

        // Subscribe to additional realtime controllers (e.g., per-thread, office hours)
        if (!this._closed && this._additionalRealTimeControllers.length > 0) {
          for (const controller of this._additionalRealTimeControllers) {
            // Same teardown race as the class controller above: skip any that closed while the
            // initial fetch was in flight.
            if (controller.isClosed) {
              continue;
            }
            // Subscribe to table changes
            const unsubscribe = controller.subscribeToTable(table, messageHandler);
            this._additionalRealtimeUnsubscribes.push(unsubscribe);

            // Subscribe to connection status changes
            const statusUnsubscribe = controller.subscribeToStatus((status) => {
              if (this._closed) return;
              this._handleConnectionStatusChange(status);
            });
            this._additionalStatusUnsubscribes.push(statusUnsubscribe);

            // Merge initial channel states (deduplicate by channel.name)
            const initialStatus = controller.getConnectionStatus();
            for (const channel of initialStatus.channels) {
              if (this._isChannelRelevantForTable(channel)) {
                // Only set if not already set by previous controllers
                if (!this._lastChannelStates.has(channel.name)) {
                  this._lastChannelStates.set(channel.name, channel.state);
                }
              }
            }
          }
        }

        if (this._closed) {
          resolve();
          return;
        }

        this._ready = true;
        // Emit a change event
        this._listDataListeners.forEach((listener) => listener(this._rows, { entered: this._rows, left: [] }));
        this._itemDataListeners.forEach((listeners, id) => {
          const row = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === id);
          if (row) {
            listeners.forEach((listener) => listener(row));
          }
          // Don't call listener(undefined) - let the hook keep its initial value if we don't have data yet
        });
        // Mark any relevant channel that was already joined before initial load finished so a
        // subsequent disconnect + reconnect is classified as a reconnection rather than a first-time
        // join (regardless of whether this controller hydrated from SSR initialData or a DB query).
        for (const [name, state] of this._lastChannelStates) {
          if (state === "joined") {
            this._channelsCompletedInitialConnection.add(name);
          }
        }
        // If we hydrated from initialData AND every relevant channel is
        // already joined at construction time (subscribeToStatus only fires
        // on *changes*, so the listener won't be invoked when the channel was
        // pre-joined by another consumer), kick off the catch-up immediately.
        // This covers cases like multiple lab-section controllers in the same
        // page sharing a single class:staff channel — the second/third
        // controllers find the channel already joined. Bypassing
        // `_shouldEnableAutoRefetch()` here matches the rationale in
        // _handleConnectionStatusChange: this is a one-shot post-SSR
        // catch-up, not a periodic reconnect refetch. We also set
        // `_postSsrCatchUpDone` so the connection-status path stays dormant
        // even if a later channel transition would otherwise trigger it.
        if (
          this._needsCatchUpAfterInitialDataHydration &&
          !this._postSsrCatchUpDone &&
          this._lastChannelStates.size > 0 &&
          this._areRelevantChannelsConnected()
        ) {
          this._needsCatchUpAfterInitialDataHydration = false;
          this._postSsrCatchUpDone = true;
          void this._refetchAllData();
        }
        resolve();
      } catch (error) {
        if (!this._closed) {
          reject(error);
        } else {
          resolve();
        }
      }
    });
  }

  close() {
    if (this._closed) {
      // Already closed, don't double-count
      return;
    }
    this._closed = true;
    unregisterRowSource(this._bugReportRef);
    this._bugReportRef = undefined;

    // Track controller closure
    const tableName = this._table as string;
    const currentCount = TableController._controllerCounts.get(tableName) || 0;
    const newCount = Math.max(0, currentCount - 1);

    if (newCount === 0) {
      TableController._controllerCounts.delete(tableName);
    } else {
      TableController._controllerCounts.set(tableName, newCount);
    }

    if (this._classRealtimeUnsubscribe) {
      this._classRealtimeUnsubscribe();
      this._classRealtimeUnsubscribe = null;
    }
    if (this._classStatusUnsubscribe) {
      this._classStatusUnsubscribe();
      this._classStatusUnsubscribe = null;
    }
    // Unsubscribe from all additional controllers
    for (const unsubscribe of this._additionalRealtimeUnsubscribes) {
      unsubscribe();
    }
    this._additionalRealtimeUnsubscribes = [];
    for (const unsubscribe of this._additionalStatusUnsubscribes) {
      unsubscribe();
    }
    this._additionalStatusUnsubscribes = [];
    if (this._debounceTimeout) {
      clearTimeout(this._debounceTimeout);
      this._debounceTimeout = null;
    }
    if (this._connectionStatusDebounceTimer) {
      clearTimeout(this._connectionStatusDebounceTimer);
      this._connectionStatusDebounceTimer = null;
    }
    if (this._settleTimer) {
      clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
    this._overlapSince = null;
    this._trackedReads.clear();
    this._stalledReads.clear();
    // Settle callers waiting for a refetch; the listeners they wait on are cleared below.
    this._closeWaiters.splice(0).forEach((settle) => settle());
    // Clear all listeners and pending operations
    this._refetchListeners = [];
    this._listDataListeners = [];
    this._itemDataListeners.clear();
    // Clear tracked channel states
    this._lastChannelStates.clear();
    this._channelsCompletedInitialConnection.clear();
    this._pendingOperations = [];
    this._isProcessingBatch = false;
  }

  private async _handleInsertBatch(messages: BroadcastMessage[]): Promise<void> {
    if (this._closed) return;

    const messagesWithData: BroadcastMessage[] = [];
    const idsToRefetch: IDType[] = [];

    // Separate messages with data from those requiring refetch
    for (const message of messages) {
      if (message.type !== "gradebook_row_recalc_state") {
        const idOnly = idOnlyRowId(message.data);
        if (message.data && idOnly === undefined) {
          messagesWithData.push(message);
        } else if (message.row_id ?? idOnly) {
          idsToRefetch.push((message.row_id ?? idOnly) as IDType);
        } else if ("row_ids" in message && message.row_ids && message.row_ids.length > 0) {
          // Statement-level triggers send a `row_ids` array (e.g. submission_reviews,
          // gradebook_column_students). Small (< BULK_THRESHOLD) operations arrive here with
          // requires_refetch=false, so we must expand them ourselves or the update is dropped.
          for (const rid of message.row_ids) {
            idsToRefetch.push(rid as IDType);
          }
        }
      }
    }

    // Process messages with full data synchronously first
    for (const message of messagesWithData) {
      this._handleInsert(message);
    }

    // Batch refetch for messages without data and await completion
    if (idsToRefetch.length > 0) {
      try {
        // A burst of messages often names the same row several times; fetch it once.
        const refetchedRows = await this._trackRead(() => this._refetchRowsByIds([...new Set(idsToRefetch)]));
        if (this._closed) return;
        for (const [id, row] of refetchedRows) {
          if (!this._rows.find((r) => (r as ResultOne & { id: IDType }).id === id)) {
            // Check if the fetched row matches our realtime filter
            if (this._matchesRealtimeFilter(row as unknown as Record<string, unknown>)) {
              this._bumpMaxUpdatedAtFrom(row as unknown as Record<string, unknown>);
              // Check for pending tentative rows that might represent the same data
              const pendingRow = this._rows.find((r) => {
                const rowData = r as PossiblyTentativeResult<ResultOne>;
                return (
                  rowData.__db_pending && this._isPotentialMatch(rowData, row as unknown as Record<string, unknown>)
                );
              });

              if (pendingRow) {
                // Update the pending row with the real data instead of adding a duplicate
                const pendingRowWithId = pendingRow as ResultOne & { id: IDType };
                pendingRowWithId.id = id;
                this._updateRow(id, row as ResultOne & { id: IDType }, false);
              } else {
                this._addRow({
                  ...row,
                  __db_pending: false
                });
              }
            }
          }
        }
      } catch (error) {
        Sentry.captureException(error);
      }
    }
  }

  private async _handleUpdateBatch(messages: BroadcastMessage[]): Promise<void> {
    if (this._closed) return;

    const messagesWithData: BroadcastMessage[] = [];
    const idsToRefetch: IDType[] = [];

    // Separate messages with data from those requiring refetch
    for (const message of messages) {
      if (message.type !== "gradebook_row_recalc_state") {
        const idOnly = idOnlyRowId(message.data);
        if (message.data && idOnly === undefined) {
          messagesWithData.push(message);
        } else if (message.row_id ?? idOnly) {
          const id = (message.row_id ?? idOnly) as IDType;
          const held = this._rows.some((r) => (r as ResultOne & { id: IDType }).id === id);
          if (held || !this._shouldRefetchUncachedIdOnly || this._shouldRefetchUncachedIdOnly(id)) {
            idsToRefetch.push(id);
          }
        } else if ("row_ids" in message && message.row_ids && message.row_ids.length > 0) {
          // Statement-level triggers send a `row_ids` array (e.g. submission_reviews,
          // gradebook_column_students). Small (< BULK_THRESHOLD) operations arrive here with
          // requires_refetch=false, so we must expand them ourselves or the update is dropped —
          // this is what left grading totals stale until a manual reload.
          for (const rid of message.row_ids) {
            idsToRefetch.push(rid as IDType);
          }
        }
      }
    }

    // Process messages with full data synchronously first
    for (const message of messagesWithData) {
      this._handleUpdate(message);
    }

    // Batch refetch for messages without data and await completion
    if (idsToRefetch.length > 0) {
      try {
        const queriedIds = new Set<IDType>();
        // A burst of messages often names the same row several times; fetch it once.
        const refetchedRows = await this._trackRead(() =>
          this._refetchRowsByIds([...new Set(idsToRefetch)], queriedIds)
        );
        if (this._closed) return;
        // A successful refetch that returns nothing means the row is no longer visible to this
        // user (e.g. a public help request made private, which non-participants receive as an
        // ID-only payload). Failed batches are not in queriedIds, so errors never evict.
        for (const id of queriedIds) {
          if (!refetchedRows.has(id) && this._rows.some((r) => (r as ResultOne & { id: IDType }).id === id)) {
            this._removeRow(id);
          }
        }
        for (const [id, row] of refetchedRows) {
          const existingRow = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === id);
          const matchesFilter = this._matchesRealtimeFilter(row as unknown as Record<string, unknown>);

          if (existingRow && !matchesFilter) {
            // Row was updated but no longer matches our filter - remove it
            this._removeRow(id);
          } else if (existingRow && matchesFilter) {
            this._bumpMaxUpdatedAtFrom(row as unknown as Record<string, unknown>);
            this._updateRow(id, row as ResultOne & { id: IDType }, false);
          } else if (!existingRow && matchesFilter) {
            this._bumpMaxUpdatedAtFrom(row as unknown as Record<string, unknown>);
            this._addRow({
              ...row,
              __db_pending: false
            });
          }
        }
      } catch (error) {
        Sentry.captureException(error);
      }
    }
  }

  private async _handleDeleteBatch(messages: BroadcastMessage[]): Promise<void> {
    if (this._closed) return;

    const idsToDelete = new Set<IDType>();

    // Collect all IDs to delete
    for (const message of messages) {
      if (message.type !== "gradebook_row_recalc_state") {
        if (message.data) {
          const data = message.data as Record<string, unknown>;
          idsToDelete.add(data.id as IDType);
        } else if (message.row_id) {
          idsToDelete.add(message.row_id as IDType);
        } else if ("row_ids" in message && message.row_ids && message.row_ids.length > 0) {
          // Statement-level triggers send a `row_ids` array; small operations arrive here with
          // requires_refetch=false and must be expanded or the delete is dropped.
          for (const rid of message.row_ids) {
            idsToDelete.add(rid as IDType);
          }
        }
      }
    }

    // Remove all rows in batch (synchronous operation, no async needed)
    for (const id of idsToDelete) {
      this._removeRow(id);
    }
  }

  private _handleInsert(message: BroadcastMessage) {
    if (this._closed) return;
    if (message.type === "gradebook_row_recalc_state") return; // Handled elsewhere
    if (message.data) {
      // Handle full data broadcasts
      const data = message.data as Record<string, unknown>;

      // Check if the row matches our realtime filter
      if (!this._matchesRealtimeFilter(data)) {
        return; // Skip rows that don't match our filter
      }

      // Check for exact ID match first
      const existingRowById = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === data.id);
      this._bumpMaxUpdatedAtFrom(data);
      if (existingRowById) {
        // If we have a custom select for single row (joins), refresh the full row to keep joins in sync
        if (this._selectForSingleRow && (this._selectForSingleRow as string) !== "*") {
          this._fetchRow(data.id as IDType).then((fullRow) => {
            if (fullRow) {
              this._updateRow(data.id as IDType, fullRow as ResultOne & { id: IDType }, false);
            }
          });
        }
        return;
      }

      // Check for pending tentative rows that might represent the same data
      // This prevents duplication when optimistic updates are followed by real-time broadcasts
      const pendingRow = this._rows.find((r) => {
        const row = r as PossiblyTentativeResult<ResultOne>;
        return row.__db_pending && this._isPotentialMatch(row, data);
      });

      if (pendingRow) {
        // Update the pending row with the real data instead of adding a duplicate
        const pendingRowWithId = pendingRow as ResultOne & { id: IDType };
        // Rewrite any indexed-id references from the temp id to the real id
        // BEFORE mutating, so indexed listeners can still resolve this row.
        this._swapIdInIndexes(pendingRowWithId.id, data.id as IDType);
        pendingRowWithId.id = data.id as IDType;
        // If we have a custom select (joins), refetch to get full joined row; otherwise use the payload
        if (this._selectForSingleRow && (this._selectForSingleRow as string) !== "*") {
          this._fetchRow(data.id as IDType).then((fullRow) => {
            if (fullRow) {
              this._bumpMaxUpdatedAtFrom(fullRow as unknown as Record<string, unknown>);
              this._updateRow(data.id as IDType, fullRow as ResultOne & { id: IDType }, false);
            } else {
              this._updateRow(
                data.id as IDType,
                {
                  ...(data as ResultOne),
                  id: data.id
                } as ResultOne & { id: IDType },
                false
              );
            }
          });
        } else {
          this._updateRow(
            data.id as IDType,
            {
              ...data,
              id: data.id
            } as ResultOne & { id: IDType },
            false
          );
        }
      } else {
        // Re-check to avoid duplicates if another concurrent event already added this row
        const isDuplicate = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === (data.id as IDType));
        // If we have a custom select (joins), refetch to get full joined row; otherwise use the payload
        if (this._selectForSingleRow && (this._selectForSingleRow as string) !== "*") {
          this._fetchRow(data.id as IDType).then((fullRow) => {
            // Re-check to avoid duplicates if another concurrent event already added this row
            if (isDuplicate) {
              return;
            }
            if (fullRow) {
              this._bumpMaxUpdatedAtFrom(fullRow as unknown as Record<string, unknown>);
              this._addRow({
                ...(fullRow as ResultOne),
                __db_pending: false
              } as PossiblyTentativeResult<ResultOne>);
            } else {
              this._bumpMaxUpdatedAtFrom(data);
              this._addRow({
                ...(data as ResultOne),
                __db_pending: false
              } as PossiblyTentativeResult<ResultOne>);
            }
          });
        } else {
          // Re-check to avoid duplicates if another concurrent event already added this row
          if (isDuplicate) {
            return;
          }
          this._bumpMaxUpdatedAtFrom(data);
          this._addRow({
            ...data,
            __db_pending: false
          } as PossiblyTentativeResult<ResultOne>);
        }
      }
    } else if (message.row_id) {
      // Handle ID-only broadcasts - fetch the data
      if (!this._rows.find((r) => (r as ResultOne & { id: IDType }).id === message.row_id)) {
        this._fetchRow(message.row_id as IDType).then((row) => {
          if (!row) {
            return;
          }
          this._bumpMaxUpdatedAtFrom(row as unknown as Record<string, unknown>);

          // Check if the fetched row matches our realtime filter
          if (!this._matchesRealtimeFilter(row as Record<string, unknown>)) {
            return; // Skip rows that don't match our filter
          }

          // One last check to see if we already have it
          if (this._rows.find((r) => (r as ResultOne & { id: IDType }).id === message.row_id)) {
            return;
          }

          // Check for pending tentative rows that might represent the same data
          const pendingRow = this._rows.find((r) => {
            const rowData = r as PossiblyTentativeResult<ResultOne>;
            return rowData.__db_pending && this._isPotentialMatch(rowData, row);
          });

          if (pendingRow) {
            // Update the pending row with the real data instead of adding a duplicate
            const pendingRowWithId = pendingRow as ResultOne & { id: IDType };
            pendingRowWithId.id = message.row_id as IDType;

            this._updateRow(message.row_id as IDType, row as ResultOne & { id: IDType }, false);
          } else {
            // Re-check before add in case another event already inserted it
            if (!this._rows.find((r) => (r as ResultOne & { id: IDType }).id === (message.row_id as IDType))) {
              this._addRow({
                ...row,
                __db_pending: false
              });
            }
          }
        });
      }
    }
  }

  /**
   * Check if a pending tentative row potentially represents the same data as an incoming broadcast.
   * This helps prevent duplicates when optimistic updates are followed by real-time broadcasts.
   */
  private _isPotentialMatch(
    pendingRow: PossiblyTentativeResult<ResultOne>,
    incomingData: Record<string, unknown>
  ): boolean {
    // System fields that should be ignored in comparison
    const systemFields = new Set([
      "id",
      "created_at",
      "updated_at",
      "deleted_at",
      "edited_at",
      "edited_by",
      "__db_pending"
    ]);

    const pendingRowData = pendingRow as Record<string, unknown>;

    // First, check if this row has a negative (temporary) ID, which indicates it's likely an optimistic update
    const pendingId = pendingRowData.id;
    if (typeof pendingId === "number" && pendingId > 0) {
      // If pending row has a positive ID, it's already been updated, so don't match
      return false;
    }

    // Count how many non-system fields match between pending and incoming data
    let matchingFields = 0;
    let totalComparableFields = 0;

    for (const [key, value] of Object.entries(incomingData)) {
      if (systemFields.has(key)) {
        continue;
      }

      totalComparableFields++;

      // Handle null/undefined equivalence
      const pendingValue = pendingRowData[key];
      const incomingValue = value;

      // Consider null and undefined as equivalent
      if ((pendingValue == null && incomingValue == null) || pendingValue === incomingValue) {
        matchingFields++;
      }
      // Handle timestamp comparisons more loosely (within 500 milliseconds)
      else if (key.includes("_at") || key.includes("timestamp")) {
        if (this._isTimestampMatch(pendingValue, incomingValue)) {
          matchingFields++;
        }
      }
    }

    // Consider it a match if at least 90% of fields match and we have at least 3 comparable fields
    // This handles cases where there might be minor differences in computed fields
    const matchRatio = totalComparableFields > 0 ? matchingFields / totalComparableFields : 0;
    return totalComparableFields >= 3 && matchRatio >= 0.9;
  }

  /**
   * Helper to check if two timestamp values are close enough to be considered the same
   */
  private _isTimestampMatch(value1: unknown, value2: unknown): boolean {
    try {
      if (typeof value1 === "string" && typeof value2 === "string") {
        const date1 = new Date(value1);
        const date2 = new Date(value2);
        if (isNaN(date1.getTime()) || isNaN(date2.getTime())) {
          return false;
        }
        // Consider timestamps within 500 milliseconds as matching (handles slight timing differences)
        return Math.abs(date1.getTime() - date2.getTime()) <= 500;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Shallow equality check for two plain objects. Returns true if they have
   * the same set of keys and all corresponding values are strictly equal.
   */
  private _shallowEqualObjects(objA: unknown, objB: unknown): boolean {
    if (objA === objB) return true;
    if (!objA || !objB) return false;
    if (typeof objA !== "object" || typeof objB !== "object") return false;

    const a = objA as Record<string, unknown>;
    const b = objB as Record<string, unknown>;

    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (a[key] !== b[key]) return false;
    }
    return true;
  }

  /** Deep equality for JSON-like values (objects/arrays/primitives). */
  private _deepEqualObjects(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a == null || b == null) return false;
    if (typeof a !== typeof b) return false;

    // Dates: compare time value
    if (a instanceof Date && b instanceof Date) {
      return a.getTime() === b.getTime();
    }

    // Arrays
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (!this._deepEqualObjects(a[i], b[i])) return false;
      }
      return true;
    }

    // Objects
    if (typeof a === "object" && typeof b === "object") {
      const aObj = a as Record<string, unknown>;
      const bObj = b as Record<string, unknown>;
      const aKeys = Object.keys(aObj);
      const bKeys = Object.keys(bObj);
      if (aKeys.length !== bKeys.length) return false;
      for (const key of aKeys) {
        if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
        if (!this._deepEqualObjects(aObj[key], bObj[key])) return false;
      }
      return true;
    }

    // Fallback strict equality for primitives and mismatched types
    return false;
  }

  /**
   * Check if a row matches the realtime filter
   */
  private _matchesRealtimeFilter(rowData: Record<string, unknown>): boolean {
    if (!this._realtimeFilter) {
      return true; // No filter means all rows match
    }

    if (typeof this._realtimeFilter === "function") {
      return this._realtimeFilter(rowData as DatabaseTableTypes[RelationName]["Row"]);
    }

    for (const [key, filterValue] of Object.entries(this._realtimeFilter)) {
      const rowValue = rowData[key];

      if (Array.isArray(filterValue)) {
        // Handle array filters (IN clause equivalent)
        if (!filterValue.includes(rowValue as never)) {
          return false;
        }
      } else {
        // Handle single value filters (equality)
        if (rowValue !== filterValue) {
          return false;
        }
      }
    }

    return true;
  }

  private _handleUpdate(message: BroadcastMessage) {
    if (this._closed) return;
    if (message.type === "gradebook_row_recalc_state") return; // Handled elsewhere
    if (message.data) {
      // Handle full data broadcasts
      const data = message.data as Record<string, unknown>;
      const existingRow = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === data.id);

      // Check if the updated row matches our realtime filter
      const matchesFilter = this._matchesRealtimeFilter(data);

      if (existingRow && !matchesFilter) {
        // Row was updated but no longer matches our filter - remove it
        this._removeRow(data.id as IDType);
        return;
      } else if (!existingRow && !matchesFilter) {
        // Row doesn't exist and doesn't match filter - ignore
        return;
      }
      const applyUpdate = (rowLike: Record<string, unknown>) => {
        this._bumpMaxUpdatedAtFrom(rowLike);
        if (existingRow) {
          this._updateRow(
            data.id as IDType,
            { ...(rowLike as ResultOne), id: data.id } as ResultOne & { id: IDType },
            false
          );
        } else {
          this._addRow({
            ...(rowLike as ResultOne),
            __db_pending: false
          } as PossiblyTentativeResult<ResultOne>);
        }
      };

      if (this._selectForSingleRow && (this._selectForSingleRow as string) !== "*") {
        this._fetchRow(data.id as IDType).then((fullRow) => {
          if (fullRow) {
            applyUpdate(fullRow as unknown as Record<string, unknown>);
          } else {
            applyUpdate(data);
          }
        });
      } else {
        applyUpdate(data);
      }
    } else if (message.row_id) {
      // Handle ID-only broadcasts - fetch the data
      this._fetchRow(message.row_id as IDType).then((row) => {
        if (!row) {
          return;
        }
        this._bumpMaxUpdatedAtFrom(row as unknown as Record<string, unknown>);

        const existingRow = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === message.row_id);
        const matchesFilter = this._matchesRealtimeFilter(row as Record<string, unknown>);

        if (existingRow && !matchesFilter) {
          // Row was updated but no longer matches our filter - remove it
          this._removeRow(message.row_id as IDType);
          return;
        } else if (!existingRow && !matchesFilter) {
          // Row doesn't exist and doesn't match filter - ignore
          return;
        }

        if (existingRow) {
          this._updateRow(message.row_id as IDType, row as ResultOne & { id: IDType }, false);
        } else {
          this._addRow({
            ...row,
            __db_pending: false
          });
        }
      });
    }
  }

  private _handleDelete(message: BroadcastMessage) {
    if (this._closed) return;
    if (message.type === "gradebook_row_recalc_state") return; // Handled elsewhere
    if (message.data) {
      const data = message.data as Record<string, unknown>;
      this._removeRow(data.id as IDType);
    } else if (message.row_id) {
      this._removeRow(message.row_id as IDType);
    }
  }

  /**
   * Handle bulk operations (INSERT, UPDATE, DELETE) from statement-level triggers.
   * If requires_refetch is true, triggers a full refetch.
   * Otherwise, refetches only the specified row IDs.
   */
  private async _handleBulkUpdate(message: BroadcastMessage): Promise<void> {
    if (this._closed) return;

    // If refetch is required (large bulk operation), trigger full refetch
    if ("requires_refetch" in message && message.requires_refetch) {
      // Every subscribed tab gets this message at the same moment; spread their refetches out.
      if (this._debounceJitter > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.random() * this._debounceJitter));
      }
      if (this._closed) return;
      // Use incremental refetch if available, otherwise full refetch. A refetch already in flight
      // may have read before this change, so queue one behind it rather than skipping.
      await this._refetchAllDataAfterInFlight();
      return;
    }

    // Handle DELETE operations - remove rows by IDs
    if (message.operation === "DELETE" && "row_ids" in message && message.row_ids && message.row_ids.length > 0) {
      const idsToDelete = message.row_ids.map((id) => id as IDType);
      for (const id of idsToDelete) {
        this._removeRow(id);
      }
      return;
    }

    // Handle INSERT/UPDATE operations - refetch specified row IDs
    if (
      message.type !== "gradebook_row_recalc_state" &&
      "row_ids" in message &&
      message.row_ids &&
      message.row_ids.length > 0
    ) {
      const idsToRefetch = message.row_ids.map((id) => id as IDType);
      try {
        const refetchedRows = await this._trackRead(() => this._refetchRowsByIds(idsToRefetch));
        if (this._closed) return;

        // Update existing rows and add new ones
        for (const [id, row] of refetchedRows) {
          const existingRow = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === id);
          const matchesFilter = this._matchesRealtimeFilter(row as unknown as Record<string, unknown>);

          if (existingRow && !matchesFilter) {
            // Row was updated but no longer matches our filter - remove it
            this._removeRow(id);
          } else if (existingRow && matchesFilter) {
            this._bumpMaxUpdatedAtFrom(row as unknown as Record<string, unknown>);
            this._updateRow(id, row as ResultOne & { id: IDType }, false);
          } else if (!existingRow && matchesFilter) {
            this._bumpMaxUpdatedAtFrom(row as unknown as Record<string, unknown>);
            this._addRow({
              ...row,
              __db_pending: false
            });
          }
        }
      } catch (error) {
        Sentry.captureException(error);
        // Fallback to full refetch on error
        await this._refetchAllData();
      }
    }
  }

  private _nonExistantKeys: Set<IDType> = new Set();
  private async _maybeRefetchKey(id: IDType) {
    if (!this._autoFetchMissingRows) {
      return;
    }
    if (this._nonExistantKeys.has(id)) {
      return;
    }

    // If the controller hasn't completed its initial fetch yet, wait for it.
    // The initial fetch may include this row, in which case we don't need to
    // issue a per-row refetch. Without this wait, callers that arrive before
    // _ready (e.g. a route navigation that mounts a detail page before the
    // course-wide TableController has loaded) silently get `undefined`
    // forever — _maybeRefetchKey used to early-return when !_ready, and the
    // ready-transition only fires listeners for rows already present in
    // _rows. The result was the discussion thread heading would
    // intermittently never paint until reload.
    if (!this._ready) {
      try {
        await this._readyPromise;
      } catch {
        return;
      }
      if (this._closed) return;
      // After the initial fetch, the row may now be present; if so, no
      // single-row refetch is needed. Listeners attached via getById() will
      // have been notified by the ready-transition fan-out (see the
      // _readyPromise resolver).
      const existing = this._rows.find((row) => (row as ResultOne & { id: IDType }).id === id);
      if (existing) {
        return existing as unknown as ResultOne;
      }
    }

    this._nonExistantKeys.add(id);

    const row = await this._trackRead(() => this._fetchRow(id), true);
    if (this._closed) return row;

    if (row) {
      this._addRow({
        ...row,
        __db_pending: false
      });
      this._nonExistantKeys.delete(id);
    }
    return row;
  }

  async getOneByFilters(
    filters: { column: keyof Database["public"]["Tables"][RelationName]["Row"]; operator: string; value: unknown }[]
  ) {
    //Check to see if we already have this row in our cache
    const matcher = (r: ResultOne & { id: ExtractIdType<RelationName> }) => {
      for (const filter of filters) {
        if (r[filter.column as keyof ResultOne] !== filter.value) {
          return false;
        }
      }
      return true;
    };
    const existingRow = this._rows.find(matcher as (r: PossiblyTentativeResult<ResultOne>) => boolean);
    if (existingRow) {
      return existingRow;
    }
    let query = this._client.from(this._table).select("*");
    for (const filter of filters) {
      query = query.filter(filter.column as string, filter.operator, filter.value);
    }
    const { data, error } = await query.maybeSingle();
    if (error) {
      throw error;
    }
    if (!data) {
      return null;
    }
    this._addRow({
      ...data,
      __db_pending: false
    } as PossiblyTentativeResult<ResultOne>);
    return data;
  }

  async getByIdAsync(id: IDType) {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call getByIdAsync(${id}). This indicates a stale reference is being used.`
      );
    }
    if (id === 0) {
      throw new Error("0 is not a valid ID, ever.");
    }
    if (id === undefined) {
      throw new Error("Undefined ID is not a valid ID, ever.");
    }
    if (id === null) {
      throw new Error("Null ID is not a valid ID, ever.");
    }

    const data = this._rows.find(
      (row) => (row as ResultOne & { id: ExtractIdType<RelationName> }).id === id
    ) as PossiblyTentativeResult<ResultOne>;
    if (data) {
      return data;
    }
    return await this._maybeRefetchKey(id);
  }
  getById(id: IDType, listener?: (data: PossiblyTentativeResult<ResultOne> | undefined) => void) {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call getById(${id}). This indicates a stale reference is being used.`
      );
    }
    if (id === 0) {
      throw new Error("0 is not a valid ID, ever.");
    }
    if (id === undefined) {
      throw new Error("Undefined ID is not a valid ID, ever.");
    }
    if (id === null) {
      throw new Error("Null ID is not a valid ID, ever.");
    }
    if (id === "") {
      throw new Error("Empty string ID is not a valid ID, ever.");
    }

    // First try to find the data
    let data = this._rows.find(
      (row) => (row as ResultOne & { id: ExtractIdType<RelationName> }).id === id
    ) as PossiblyTentativeResult<ResultOne>;

    // If not found and we haven't tried refetching this key yet, try refetching
    if (!data && !this._nonExistantKeys.has(id)) {
      this._maybeRefetchKey(id);

      // Try to find it again immediately after triggering refetch
      // This handles the case where the data was already loaded but not in _rows due to timing issues
      data = this._rows.find(
        (row) => (row as ResultOne & { id: ExtractIdType<RelationName> }).id === id
      ) as PossiblyTentativeResult<ResultOne>;
    }

    if (!listener) {
      return {
        data,
        unsubscribe: () => {}
      };
    }
    this._itemDataListeners.set(id, [...(this._itemDataListeners.get(id) || []), listener]);
    return {
      data,
      unsubscribe: () => {
        const listeners = this._itemDataListeners.get(id);
        if (listeners) {
          this._itemDataListeners.set(
            id,
            listeners.filter((l) => l !== listener)
          );
        }
      }
    };
  }

  list(listener?: (data: ResultOne[], { entered, left }: { entered: ResultOne[]; left: ResultOne[] }) => void) {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call list(). This indicates a stale reference is being used.`
      );
    }
    if (!listener) {
      return {
        data: this._rows,
        unsubscribe: () => {}
      };
    }
    this._listDataListeners.push(listener);
    return {
      data: this._rows,
      unsubscribe: () => {
        this._listDataListeners = this._listDataListeners.filter((l) => l !== listener);
      }
    };
  }

  /**
   * Lazily build (and return) the index entry for `field`. The first call
   * for a given field walks every row once to populate the forward index;
   * subsequent calls are O(1). Mutations in `_addRow`/`_updateRow`/
   * `_removeRow` keep already-built indexes in sync.
   */
  private _ensureIndex(field: string) {
    let entry = this._indexes.get(field);
    if (entry) return entry;
    entry = {
      rowIdsByValue: new Map(),
      singleListenersByValue: new Map(),
      listListenersByValue: new Map()
    };
    for (const row of this._rows) {
      const value = (row as unknown as Record<string, unknown>)[field];
      if (value === undefined || value === null) continue;
      const id = (row as ResultOne & { id: IDType }).id;
      let rowIds = entry.rowIdsByValue.get(value);
      if (!rowIds) {
        rowIds = new Set();
        entry.rowIdsByValue.set(value, rowIds);
      }
      rowIds.add(id);
    }
    this._indexes.set(field, entry);
    return entry;
  }

  /**
   * Rebuild the `_rowsById` mirror from the current `_rows`. Called after
   * any wholesale `_rows` reassignment (initial load, refetch catch-up).
   * Per-row mutations keep the map in sync inline and don't need this.
   */
  private _rebuildRowsById() {
    this._rowsById.clear();
    for (const row of this._rows) {
      if ("id" in (row as object)) {
        this._rowsById.set((row as ResultOne & { id: IDType }).id, row);
      }
    }
  }

  /**
   * After a wholesale `_rows` reassignment (initial fetch, full refetch),
   * rebuild every existing index's forward map from the new `_rows` and
   * re-notify every registered indexed listener with its fresh value.
   *
   * Per-row mutations go through `_notifyIndexedListeners`, which keeps the
   * forward map and listeners in sync incrementally. Bulk reassignments
   * bypass that path, so a subscriber that registered against an empty
   * controller (e.g. `useIndexedTableControllerValue` mounted before the
   * initial fetch resolves) would otherwise never receive an update.
   */
  private _rebuildIndexesAndNotifyListeners() {
    if (this._indexes.size === 0) return;
    for (const [field, entry] of this._indexes) {
      entry.rowIdsByValue.clear();
      for (const row of this._rows) {
        const value = (row as unknown as Record<string, unknown>)[field];
        if (value === undefined || value === null) continue;
        const id = (row as ResultOne & { id: IDType }).id;
        let rowIds = entry.rowIdsByValue.get(value);
        if (!rowIds) {
          rowIds = new Set();
          entry.rowIdsByValue.set(value, rowIds);
        }
        rowIds.add(id);
      }
      for (const [value, listeners] of entry.singleListenersByValue) {
        if (listeners.size === 0) continue;
        const matched = this._resolveIndexedRows(entry.rowIdsByValue.get(value));
        const single = matched.length > 0 ? matched[0] : undefined;
        for (const l of listeners) l(single);
      }
      for (const [value, listeners] of entry.listListenersByValue) {
        if (listeners.size === 0) continue;
        const matched = this._resolveIndexedRows(entry.rowIdsByValue.get(value));
        for (const l of listeners) l(matched);
      }
    }
  }

  /**
   * Optimistic create / realtime-dedup swaps a tentative row's id from the
   * negative temp value to the real DB id by mutating the same row object
   * in place. Without rewriting our id-keyed bookkeeping the forward index
   * entries (`rowIdsByValue`) and the `_rowsById` mirror would keep
   * pointing at the temp id, so subsequent lookups couldn't find the row.
   * Walk every index entry plus the row mirror, rewriting any temp id we
   * hold to the new id.
   */
  private _swapIdInIndexes(oldId: IDType, newId: IDType) {
    if (oldId === newId) return;
    const row = this._rowsById.get(oldId);
    if (row !== undefined) {
      this._rowsById.delete(oldId);
      this._rowsById.set(newId, row);
    }
    if (this._indexes.size === 0) return;
    for (const entry of this._indexes.values()) {
      for (const ids of entry.rowIdsByValue.values()) {
        if (ids.delete(oldId)) ids.add(newId);
      }
    }
  }

  /** Resolve the row ids matching `(field, value)` to actual row objects. */
  private _resolveIndexedRows(rowIds: Set<IDType> | undefined): PossiblyTentativeResult<ResultOne>[] {
    if (!rowIds || rowIds.size === 0) return [];
    const out: PossiblyTentativeResult<ResultOne>[] = [];
    // O(matches) via the id-keyed mirror of `_rows`. The previous walk over
    // `_rows` was O(N) per call and is on the hot notification fan-out path.
    const byId = this._rowsById;
    for (const id of rowIds) {
      const row = byId.get(id);
      if (row !== undefined) out.push(row);
    }
    return out;
  }

  /**
   * Subscribe to the *first* row whose `field === value`. Returns the
   * current matching row (or `undefined`) plus an unsubscribe.
   *
   * Designed for "lookup by foreign key" patterns where the existing
   * `useFindTableControllerValue` would re-scan all rows on every list
   * publish. With `subscribeIndexedSingle`, mutations only notify
   * subscribers whose `value` actually matches, so a single row update
   * costs O(1) rather than O(listeners × rows).
   */
  subscribeIndexedSingle(
    field: string,
    value: unknown,
    listener?: (row: PossiblyTentativeResult<ResultOne> | undefined) => void
  ): { data: PossiblyTentativeResult<ResultOne> | undefined; unsubscribe: () => void } {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call subscribeIndexedSingle(${field}, ${String(value)}).`
      );
    }
    const entry = this._ensureIndex(field);

    const matchedRows = this._resolveIndexedRows(entry.rowIdsByValue.get(value));
    const data = matchedRows.length > 0 ? matchedRows[0] : undefined;

    if (!listener) {
      return { data, unsubscribe: () => {} };
    }

    let listeners = entry.singleListenersByValue.get(value);
    if (!listeners) {
      listeners = new Set();
      entry.singleListenersByValue.set(value, listeners);
    }
    listeners.add(listener);

    return {
      data,
      unsubscribe: () => {
        const set = entry.singleListenersByValue.get(value);
        if (!set) return;
        set.delete(listener);
        if (set.size === 0) entry.singleListenersByValue.delete(value);
      }
    };
  }

  /**
   * Subscribe to *all* rows whose `field === value`. Same scaling
   * properties as `subscribeIndexedSingle`. Listener fires on any row
   * change that affects the matching set: a new row entering, an existing
   * row's other-field update, a row leaving (via update or delete).
   */
  subscribeIndexedList(
    field: string,
    value: unknown,
    listener?: (rows: PossiblyTentativeResult<ResultOne>[]) => void
  ): { data: PossiblyTentativeResult<ResultOne>[]; unsubscribe: () => void } {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call subscribeIndexedList(${field}, ${String(value)}).`
      );
    }
    const entry = this._ensureIndex(field);
    const data = this._resolveIndexedRows(entry.rowIdsByValue.get(value));

    if (!listener) {
      return { data, unsubscribe: () => {} };
    }

    let listeners = entry.listListenersByValue.get(value);
    if (!listeners) {
      listeners = new Set();
      entry.listListenersByValue.set(value, listeners);
    }
    listeners.add(listener);

    return {
      data,
      unsubscribe: () => {
        const set = entry.listListenersByValue.get(value);
        if (!set) return;
        set.delete(listener);
        if (set.size === 0) entry.listListenersByValue.delete(value);
      }
    };
  }

  /**
   * Notify indexed listeners after a row mutation. Walks every existing
   * index entry (one per indexed field) and re-derives the matching rows
   * for any value that was affected by this row's old/new state. Designed
   * to be called from `_addRow` / `_updateRow` / `_removeRow`.
   *
   * `oldValueByField` and `newValueByField` distinguish three cases per
   * field:
   *   - both undefined → field unaffected (no notification).
   *   - same value → row content changed but field unchanged → re-notify
   *     listeners for that single value (their row data may have changed).
   *   - different values → row moved between value-buckets → notify
   *     listeners on BOTH the old and new values.
   *
   * `oldValueByField` may be omitted on insert; `newValueByField` may be
   * omitted on delete.
   */
  private _notifyIndexedListeners(
    rowId: IDType,
    operation: "add" | "update" | "remove",
    oldRow?: PossiblyTentativeResult<ResultOne>,
    newRow?: PossiblyTentativeResult<ResultOne>
  ): void {
    if (this._indexes.size === 0) return;
    for (const [field, entry] of this._indexes) {
      const oldValue = oldRow !== undefined ? (oldRow as unknown as Record<string, unknown>)[field] : undefined;
      const newValue = newRow !== undefined ? (newRow as unknown as Record<string, unknown>)[field] : undefined;

      // Maintain forward index based on the actual operation.
      if (operation === "add" && newValue !== undefined && newValue !== null) {
        let ids = entry.rowIdsByValue.get(newValue);
        if (!ids) {
          ids = new Set();
          entry.rowIdsByValue.set(newValue, ids);
        }
        ids.add(rowId);
      } else if (operation === "remove" && oldValue !== undefined && oldValue !== null) {
        const ids = entry.rowIdsByValue.get(oldValue);
        if (ids) {
          ids.delete(rowId);
          if (ids.size === 0) entry.rowIdsByValue.delete(oldValue);
        }
      } else if (operation === "update") {
        // Field-level set/move/clear.
        const moved = oldValue !== newValue;
        if (moved) {
          if (oldValue !== undefined && oldValue !== null) {
            const ids = entry.rowIdsByValue.get(oldValue);
            if (ids) {
              ids.delete(rowId);
              if (ids.size === 0) entry.rowIdsByValue.delete(oldValue);
            }
          }
          if (newValue !== undefined && newValue !== null) {
            let ids = entry.rowIdsByValue.get(newValue);
            if (!ids) {
              ids = new Set();
              entry.rowIdsByValue.set(newValue, ids);
            }
            ids.add(rowId);
          }
        }
      }

      // Determine which values' listeners need to fire.
      const affectedValues = new Set<unknown>();
      if (oldValue !== undefined && oldValue !== null) affectedValues.add(oldValue);
      if (newValue !== undefined && newValue !== null) affectedValues.add(newValue);

      for (const value of affectedValues) {
        const ids = entry.rowIdsByValue.get(value);
        // Single-row listeners.
        const singleListeners = entry.singleListenersByValue.get(value);
        if (singleListeners && singleListeners.size > 0) {
          const matched = this._resolveIndexedRows(ids);
          const single = matched.length > 0 ? matched[0] : undefined;
          for (const l of singleListeners) l(single);
        }
        // List listeners.
        const listListeners = entry.listListenersByValue.get(value);
        if (listListeners && listListeners.size > 0) {
          const matched = this._resolveIndexedRows(ids);
          for (const l of listListeners) l(matched);
        }
      }
    }
  }

  async invalidate(id: IDType) {
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call invalidate(${id}). This indicates a stale reference is being used.`
      );
    }
    const row = await this._fetchRow(id);
    if (!row || !this._matchesRealtimeFilter(row as unknown as Record<string, unknown>)) {
      this._removeRow(id);
    } else if (this._rowsById.has(id)) {
      this._updateRow(id, row as ResultOne & { id: IDType }, false);
    } else {
      this._addRow({ ...row, __db_pending: false });
    }
  }

  private _addRow(row: PossiblyTentativeResult<ResultOne>) {
    row = this._keyedRow(row);
    // Enforce uniqueness by ID. If a row with the same ID already exists, treat this as an update.
    if ("id" in row) {
      const id = (row as { id: IDType }).id;
      if (this._rowsById.has(id)) {
        this._updateRow(
          id,
          row as unknown as ResultOne & { id: IDType },
          !!(row as { __db_pending?: boolean }).__db_pending
        );
        return;
      }
    }

    // Bug reporter taint ingest; null unless a recorder is running.
    const ingest = bugReportIngest.sink;
    if (ingest) ingest.rows(this._table, row, this._bugReportSelect());

    this._rows = [...this._rows, row];
    if ("id" in row) {
      this._rowsById.set((row as ResultOne & { id: IDType }).id, row);
    }
    // Notify indexed listeners FIRST so they see the row in `_rows` when
    // they re-resolve via `_resolveIndexedRows`. Then the broad
    // `_listDataListeners` fan-out runs (the legacy O(N) path).
    if ("id" in row) {
      this._notifyIndexedListeners((row as ResultOne & { id: IDType }).id, "add", undefined, row);
    }
    this._listDataListeners.forEach((listener) => listener(this._rows, { entered: [row], left: [] }));
    if ("id" in row) {
      //Should always be true, fix up types later...
      const listeners = this._itemDataListeners.get(row.id as IDType);
      if (listeners) {
        listeners.forEach((listener) => listener(row));
      }
    }
  }

  private _updateRow(id: IDType, newRow: ResultOne & { id: IDType }, is_pending: boolean = false) {
    const oldRow = this._rowsById.get(id);
    if (oldRow === undefined) {
      throw new Error("Row not found");
    }
    const index = this._rows.indexOf(oldRow);
    if (index === -1) {
      throw new Error("Row not found");
    }
    // Bug reporter taint ingest; null unless a recorder is running.
    const ingest = bugReportIngest.sink;
    if (ingest) ingest.rows(this._table, newRow, this._bugReportSelect());
    const merged = {
      ...this._rows[index],
      ...newRow,
      __db_pending: is_pending
    } as PossiblyTentativeResult<ResultOne>;
    this._rows[index] = merged;
    this._rowsById.set(id, merged);

    const itemListeners = this._itemDataListeners.get(id as IDType);

    if (itemListeners) {
      itemListeners.forEach((listener) => listener(this._rows[index]));
    }

    // Notify indexed listeners against the in-place updated row. We pass
    // both `oldRow` and the freshly merged row so the helper can detect
    // field-value movement (row leaving one bucket and entering another).
    this._notifyIndexedListeners(id, "update", oldRow, this._rows[index]);

    // Create new array reference to ensure React detects the change
    const newRowsArray = [...this._rows];
    this._listDataListeners.forEach((listener) => listener(newRowsArray, { entered: [], left: [] }));

    if (typeof newRow === "object" && "deleted_at" in newRow) {
      if (newRow.deleted_at && (!("deleted_at" in oldRow) || oldRow.deleted_at === null)) {
        const newRowsArrayDeleted = [...this._rows];
        this._listDataListeners.forEach((listener) => listener(newRowsArrayDeleted, { entered: [], left: [] }));
      }
    }
  }

  private _removeRow(id: IDType) {
    const rowToRemove = this._rowsById.get(id);
    if (!rowToRemove) {
      return;
    }
    this._rowsById.delete(id);
    this._rows = this._rows.filter((r) => (r as ResultOne & { id: IDType }).id !== id);
    // Indexed listeners need to see the row gone from the index BEFORE the
    // legacy fan-out runs. The helper handles the index-pruning side.
    this._notifyIndexedListeners(id, "remove", rowToRemove, undefined);
    this._listDataListeners.forEach((listener) =>
      listener(this._rows, { entered: [], left: [rowToRemove as ResultOne] })
    );
    const listeners = this._itemDataListeners.get(id);
    if (listeners) {
      listeners.forEach((listener) => listener(undefined));
    }
  }

  async create(row: Database["public"]["Tables"][RelationName]["Insert"]): Promise<ResultOne> {
    if (this._keyColumns)
      throw new Error("Natural-key controllers require explicit writes followed by invalidate(key).");
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call create(). This indicates a stale reference is being used.`
      );
    }
    const newRow = {
      ...(row as ResultOne),
      created_at: new Date(),
      id: this._temporaryIdCounter--
    };
    const tentativeRow = {
      ...newRow,
      __db_pending: true
    };
    this._addRow(tentativeRow);
    const { data, error } = await this._trackRead(() =>
      this._client.from(this._table).insert(row).select("*").single()
    );
    if (error) {
      this._rows = this._rows.filter((r) => r !== tentativeRow);
      this._removeRow(newRow.id as IDType);
      throw error;
    }

    // Check if the real-time broadcast has already updated this row
    const currentRow = this._rowsById.get(data.id as IDType);
    if (currentRow && !(currentRow as PossiblyTentativeResult<ResultOne>).__db_pending) {
      // Row was already updated by real-time broadcast, just return the data
      return data;
    }

    // If the row hasn't been updated by real-time broadcast yet, update it manually
    // This handles cases where real-time might be slow or disabled
    const tentativeRowStillExists = this._rows.find((r) => r === tentativeRow);
    if (tentativeRowStillExists) {
      // Same temp→real id swap as the realtime-dedup path: keep the index
      // forward map in sync before mutating the row's id in place.
      this._swapIdInIndexes(tentativeRow.id as IDType, data.id as IDType);
      tentativeRow.id = data.id;
      this._updateRow(data.id, data, false);
    }

    return data;
  }

  async hardDelete(id: ExtractIdType<RelationName>): Promise<void> {
    if (this._keyColumns)
      throw new Error("Natural-key controllers require explicit writes followed by invalidate(key).");
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call delete(${id}). This indicates a stale reference is being used.`
      );
    }
    const existingRow = this._rows.find((r) => (r as ResultOne & { id: ExtractIdType<RelationName> }).id === id);
    if (!existingRow) {
      throw new Error("Row not found");
    }
    if (existingRow.__db_pending) {
      throw new Error("Row is pending");
    }
    this._removeRow(id as IDType);
    const restore = () => this._restoreRemovedRow(id as IDType, existingRow);
    const { error, count } = await this._client.from(this._table).delete({ count: "exact" }).eq("id", id);
    if (error) {
      restore();
      throw error;
    }
    await this._throwIfDeleteRefused(id, count, restore);
  }

  /**
   * Puts back a row that `delete` or `hardDelete` removed from the cache before a write that
   * failed or was refused.
   *
   * A realtime broadcast can put the row back first, while the write or the follow-up select in
   * {@link _throwIfDeleteRefused} is in flight. That copy is newer than `snapshot`, so when the id
   * is already in the cache, keep it. Passing the snapshot to `_addRow` would overwrite it, because
   * `_addRow` turns a known id into an update.
   */
  private _restoreRemovedRow(id: IDType, snapshot: PossiblyTentativeResult<ResultOne>): void {
    if (this._rowsById.has(id)) return;
    this._addRow({ ...snapshot, __db_pending: false } as PossiblyTentativeResult<ResultOne>);
  }

  /**
   * After a delete (hard or soft) that RLS may have refused: throws a {@link refusedWriteError}
   * and puts the row back when nothing was changed and the row is still there.
   *
   * RLS doesn't fail a write it refuses. The statement matches 0 rows and PostgREST answers with
   * no error, so before this check a refused delete looked like a success. The delete asks only
   * for the changed-row count (`count: "exact"`), not the rows, so the response stays empty.
   *
   * Asking for the count doesn't change which soft deletes work. On a table whose SELECT policy
   * hides soft-deleted rows, Postgres rejects any `UPDATE ... WHERE id = ...` that hides the row
   * ("new row violates row-level security policy"), with or without RETURNING. That was already
   * true before this change.
   *
   * With 0 rows changed, the row was either refused or already gone (another tab, a realtime
   * race). A follow-up select tells them apart, as `withBlockedDeleteErrors` does for refine:
   * - **still visible:** refused. Restore the row and throw.
   * - **not visible:** this session can't read the row now. Leave it removed and resolve, which is
   *   what a delete did before. Usually the row is gone, but a refused delete also lands here when
   *   the session lost the right to read the row after loading it (a capability removed while the
   *   page was open). That case still reports success; see `withBlockedDeleteErrors`.
   */
  private async _throwIfDeleteRefused(
    id: ExtractIdType<RelationName>,
    count: number | null,
    restore: () => void
  ): Promise<void> {
    // `count` is null only if PostgREST sent no count; keep the old behaviour then.
    if (count !== 0) return;
    const { data, error } = await this._client.from(this._table).select("id").eq("id", id).limit(1);
    if (error) {
      restore();
      throw error;
    }
    if (data && data.length > 0) {
      restore();
      throw refusedWriteError("delete");
    }
  }

  /**
   * Most things are soft-deleted (have a deleted_at, we set to NOW)
   * Use this for those.
   *
   * @param id
   * @returns
   */
  async delete(id: ExtractIdType<RelationName>): Promise<void> {
    if (this._keyColumns)
      throw new Error("Natural-key controllers require explicit writes followed by invalidate(key).");
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call delete(${id}). This indicates a stale reference is being used.`
      );
    }
    const existingRow = this._rows.find((r) => (r as ResultOne & { id: ExtractIdType<RelationName> }).id === id);
    if (!existingRow) {
      throw new Error("Row not found");
    }
    if (existingRow.__db_pending) {
      throw new Error("Row is pending");
    }
    this._removeRow(id as IDType);
    const restore = () => this._restoreRemovedRow(id as IDType, existingRow);
    const { error, count } = await this._client
      .from(this._table)
      .update({ deleted_at: new Date().toISOString() }, { count: "exact" })
      .eq("id", id);
    if (error) {
      restore();
      throw error;
    }
    await this._throwIfDeleteRefused(id, count, restore);
  }
  async update(id: IDType, row: Partial<ResultOne>): Promise<ResultOne> {
    if (this._keyColumns)
      throw new Error("Natural-key controllers require explicit writes followed by invalidate(key).");
    if (this._closed) {
      throw new Error(
        `TableController for table '${this._table}' is closed. Cannot call update(${id}). This indicates a stale reference is being used.`
      );
    }
    await this.waitForRefetchToComplete();
    let oldRow = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === id);
    // If row not found, try to fetch it first (similar to getById behavior)
    if (!oldRow && !this._nonExistantKeys.has(id)) {
      await this._maybeRefetchKey(id);
      oldRow = this._rows.find((r) => (r as ResultOne & { id: IDType }).id === id);
    }
    if (!oldRow) {
      throw new Error("Row not found");
    }
    this._updateRow(id, { ...oldRow, ...row, id, __db_pending: true }, true);
    const { data, error } = await this._trackRead(() =>
      this._client.from(this._table).update(row).eq("id", id).select("*").single()
    );
    if (error) {
      this._updateRow(id, oldRow as ResultOne & { id: IDType }, false);
      // `.single()` on an update that changed 0 rows: RLS refused it (it doesn't raise an error,
      // the UPDATE just matches nothing), or the row is gone. Same error as the refine provider.
      if (error.code === "PGRST116") {
        throw refusedWriteError("update");
      }
      throw error;
    }
    this._updateRow(id, data, false);
    return data;
  }

  get rows() {
    return this._rows;
  }

  get rowCount() {
    return this._rows.length;
  }
}

/**
 * Loads all rows for a PostgREST query using the same paging strategy as {@link TableController}
 * when `loadEntireTable` is true: apply deterministic `order` columns, then fetch with `range` in
 * chunks (default 1000) until a short page or empty result.
 *
 * Use for views or denormalized result sets where rows must **not** be merged by primary key.
 * For example, `active_submissions_for_class` repeats `submission_id` for each group member;
 * {@link TableController} would treat those as duplicate ids and drop rows.
 */
export async function fetchPostgrestAllPages<Row>(
  // PostgREST builders are generic-heavy; callers pass a fully filtered query before ordering.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  filteredQuery: any,
  orderBy: { column: string; ascending?: boolean }[],
  options?: { pageSize?: number; isCancelled?: () => boolean }
): Promise<Row[]> {
  let orderedQuery = filteredQuery;
  for (const o of orderBy) {
    orderedQuery = orderedQuery.order(o.column, { ascending: o.ascending ?? true });
  }
  const pageSize = options?.pageSize ?? POSTGREST_PAGE_SIZE_DEFAULT;
  const rows: Row[] = [];
  let page = 0;
  for (;;) {
    if (options?.isCancelled?.()) {
      return rows;
    }
    const rangeStart = page * pageSize;
    const rangeEnd = (page + 1) * pageSize - 1;
    const { data, error } = await orderedQuery.range(rangeStart, rangeEnd);
    if (error) {
      throw error;
    }
    if (!data || data.length === 0) {
      break;
    }
    rows.push(...(data as Row[]));
    if (data.length < pageSize) {
      break;
    }
    page++;
  }
  return rows;
}
