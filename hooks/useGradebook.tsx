"use client";
import { useViewerErrorRole } from "@/hooks/useStaffErrorRole";
import { LoadingRegion } from "@/components/ui/loading-region";
import { ClassRealTimeController } from "@/lib/ClassRealTimeController";
import TableController, {
  fetchPostgrestAllPages,
  useTableControllerTableValues,
  type BroadcastMessage,
  type PossiblyTentativeResult
} from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import {
  Assignment,
  GradebookColumn,
  GradebookColumnGroup,
  GradebookTopic,
  GradebookColumnDependencies,
  GradebookColumnStudent
} from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Heading, HStack, Link, Spinner, Text, VStack } from "@chakra-ui/react";
import { useList } from "@refinedev/core";
import * as Sentry from "@sentry/nextjs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { CourseController, useCourseController } from "./useCourseController";

import type { Json } from "@/utils/supabase/SupabaseTypes";
import { Database } from "@/utils/supabase/SupabaseTypes";
// Dynamic import of mathjs to reduce build memory usage
// Types are imported statically for type checking, but actual library is loaded dynamically
import type { Matrix } from "mathjs";
import {
  expressionUsesGradingPolicy,
  extractAndValidateExpressionDependencies
} from "@/lib/gradebookExpressionDependencies";
import {
  compileGradingPolicy,
  parseGradingPolicy,
  policyNumericRankToGrade,
  type GradebookGradingPolicyV1
} from "@/lib/gradebookGradingPolicy";
import { debounceWithMaxWait } from "@/lib/debounceWithMaxWait";
import {
  ASSIGNMENT_RELEASE_SUMMARY_REFRESH_TABLES,
  assignmentDependencyReleaseFor,
  assignmentRoundsReadByColumns,
  leafDependencyColumnsReleased,
  type AssignmentRoundReleaseSummary
} from "@/lib/gradebookReleaseStatus";
import type { ExpressionDependencyCandidate } from "@/supabase/functions/gradebook-column-recalculate/expression/dependencies";
import {
  filterGradebookColumnsForStudentView,
  filterGradebookEntriesForCaller,
  pickGradebookEntryForCaller
} from "@/lib/viewAsStudentDataMask";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useClassProfiles } from "./useClassProfiles";

// Lazy-loaded MathJS instance cache
let mathjsCache: {
  all: typeof import("mathjs").all;
  create: typeof import("mathjs").create;
  ConstantNode: typeof import("mathjs").ConstantNode;
  FunctionNode: typeof import("mathjs").FunctionNode;
  Matrix: typeof import("mathjs").Matrix;
} | null = null;

export async function loadMathJS() {
  if (mathjsCache) {
    return mathjsCache;
  }
  // Transient chunk-load errors can happen under `next dev` (and occasionally under
  // `next start` after a fresh deploy invalidates cached chunks). Retry with
  // exponential backoff so a flaky first load doesn't permanently wedge the
  // gradebook behind an error screen.
  const maxAttempts = 4;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const mathjs = await import("mathjs");
      mathjsCache = {
        all: mathjs.all,
        create: mathjs.create,
        ConstantNode: mathjs.ConstantNode,
        FunctionNode: mathjs.FunctionNode,
        Matrix: mathjs.Matrix
      };
      return mathjsCache;
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts) break;
      const baseDelayMs = 200 * 2 ** (attempt - 1);
      const jitterMs = Math.random() * 100;
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitterMs));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

// Synchronous accessor that throws if MathJS isn't loaded yet
// This should only be called after ensuring MathJS is loaded
function getMathJS() {
  if (!mathjsCache) {
    throw new Error("MathJS not loaded. Call loadMathJS() first.");
  }
  return mathjsCache;
}

export default function useGradebook() {
  const gradebookController = useGradebookController();

  return gradebookController;
}

export type GradebookRecordsForStudent = {
  private_profile_id: string;
  entries: {
    gcs_id: number;
    gc_id: number;
    is_private: boolean;
    score: number | null;
    score_override: number | null;
    is_missing: boolean;
    is_excused: boolean;
    is_droppable: boolean;
    released: boolean;
    score_override_note: string | null;
    is_recalculating: boolean;
    incomplete_values: Json; // JSONB type
    /** Present when returned from get_gradebook_records_for_all_students (SSR/client fetch); used for incremental watermark. */
    updated_at?: string | null;
  }[];
};
export function useIsGradebookDataReady() {
  const gradebookController = useGradebookController();
  const [isReady, setIsReady] = useState(gradebookController.table.ready);
  useEffect(() => {
    let cleanedUp = false;
    gradebookController.table.readyPromise.then(() => {
      if (cleanedUp) return;
      setIsReady(true);
    });
    return () => {
      cleanedUp = true;
    };
  }, [gradebookController]);
  return isReady;
}
export function useGradebookColumns() {
  const gradebookController = useGradebookController();
  const [columns, setColumns] = useState<GradebookColumn[]>(gradebookController.columns);

  useEffect(() => {
    return gradebookController.gradebook_columns.list((data) => {
      setColumns(gradebookController.isInstructorOrGrader ? data : filterGradebookColumnsForStudentView(data));
    }).unsubscribe;
  }, [gradebookController]);

  return columns;
}

/** Stored column groups for this gradebook, as visible to the current user. */
export function useGradebookColumnGroups() {
  const gradebookController = useGradebookController();
  const [groups, setGroups] = useState<GradebookColumnGroup[]>(() => gradebookController.gradebook_column_groups.rows);

  useEffect(() => {
    return gradebookController.gradebook_column_groups.list((data) => {
      setGroups(data);
    }).unsubscribe;
  }, [gradebookController]);

  return groups;
}

/** Topics for this gradebook, as visible to the current user. */
export function useGradebookTopics() {
  const gradebookController = useGradebookController();
  const [topics, setTopics] = useState<GradebookTopic[]>(() => gradebookController.gradebook_topics.rows);

  useEffect(() => {
    return gradebookController.gradebook_topics.list((data) => {
      setTopics(data);
    }).unsubscribe;
  }, [gradebookController]);

  return topics;
}

/**
 * Subscribes to changes in `gradebooks.expression_prefix` so any component
 * that depends on the prefix (e.g. the Expression Builder's render-expression
 * preview) re-renders when the prefix is edited elsewhere. Without this a
 * component would read `GradebookController.expressionPrefix` on first render
 * and then drift when the value changed, because only the controller's
 * cell-renderer cache listens to the underlying `gradebook_row` updates.
 */
export function useGradebookExpressionPrefix() {
  const gradebookController = useGradebookController();
  const [prefix, setPrefix] = useState<string>(gradebookController.expressionPrefix);
  useEffect(() => {
    const { unsubscribe, data } = gradebookController.gradebook_row.list((rows) => {
      // Read the prefix directly from the freshly-listed rows rather than
      // relying on the controller's cached `_expression_prefix` — subscriber
      // ordering between this callback and the controller's own hydration
      // callback is not guaranteed, and we want to render the newest value
      // either way.
      const row = rows.find((r) => r.id === gradebookController.gradebook_id) ?? rows[0];
      setPrefix(row?.expression_prefix ?? "");
    });
    const row = data.find((r) => r.id === gradebookController.gradebook_id) ?? data[0];
    setPrefix(row?.expression_prefix ?? "");
    return unsubscribe;
  }, [gradebookController]);
  return prefix;
}

export type GradebookGradingPolicyState = {
  /** The parsed ladder, or null when the gradebook has none or it does not validate. */
  policy: GradebookGradingPolicyV1 | null;
  /** `gradebooks.grading_policy` as stored. */
  raw: Json | null;
  /** Why the stored policy did not validate (shown to instructors; students just get no ladder). */
  error: string | null;
};

const NO_GRADING_POLICY: GradebookGradingPolicyState = { policy: null, raw: null, error: null };

function gradingPolicyState(raw: Json | null | undefined): GradebookGradingPolicyState {
  if (raw === null || raw === undefined) return NO_GRADING_POLICY;
  const parsed = parseGradingPolicy(raw);
  return parsed.ok ? { policy: parsed.value, raw, error: null } : { policy: null, raw, error: parsed.error };
}

/**
 * `gradebooks.grading_policy`, parsed, and kept current as the row changes. Every class member can
 * read the gradebook row, so students get the same ladder their What-If page evaluates.
 */
export function useGradebookGradingPolicy(): GradebookGradingPolicyState {
  const gradebookController = useGradebookController();
  const [raw, setRaw] = useState<Json | null>(() => gradebookController.gradingPolicyRaw);
  useEffect(() => {
    const pick = (rows: { id: number; grading_policy: Json | null }[]) =>
      (rows.find((r) => r.id === gradebookController.gradebook_id) ?? rows[0])?.grading_policy ?? null;
    const { unsubscribe, data } = gradebookController.gradebook_row.list((rows) => setRaw(pick(rows)));
    setRaw(pick(data));
    return unsubscribe;
  }, [gradebookController]);
  // Rows are replaced on every realtime tick; parse only when the stored JSON actually changes.
  const key = raw === null ? null : JSON.stringify(raw);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => gradingPolicyState(raw), [key]);
}

export function useGradebookColumn(column_id: number) {
  const gradebookController = useGradebookController();
  const [column, setColumn] = useState<GradebookColumn | undefined>(
    gradebookController.gradebook_columns.rows.find((col) => col.id === column_id)
  );
  useEffect(() => {
    return gradebookController.gradebook_columns.getById(column_id, (data) => {
      setColumn(data);
    }).unsubscribe;
  }, [gradebookController, column_id]);
  if (!column) {
    throw new Error(`Column ${column_id} not found`);
  }
  return column;
}

export function useGradebookColumnGrades(column_id: number) {
  const gradebookController = useGradebookController();
  const [grades, setGrades] = useState<GradebookColumnStudent[]>(gradebookController.getStudentsForColumn(column_id));
  const isRefetching = useGradebookRefetchStatus();
  useEffect(() => {
    return gradebookController.subscribeStudentsForColumn(column_id, setGrades);
  }, [gradebookController, column_id]);

  // Return empty array during refetch to prevent showing partial data
  return isRefetching ? [] : grades;
}

export function useGradebookColumnStudent(column_id: number, student_id: string) {
  const gradebookController = useGradebookController();
  const initialValue = gradebookController.getGradebookColumnStudent(column_id, student_id);
  const [columnStudent, setColumnStudent] = useState<GradebookColumnStudent | undefined>(initialValue);

  useEffect(() => {
    // Use the specialized index for direct access to student/column pair
    const unsubscribe = gradebookController.subscribeStudentColumnPair(student_id, column_id, (newValue) => {
      setColumnStudent(newValue);
    });
    return () => unsubscribe();
  }, [column_id, student_id, gradebookController]);

  return columnStudent;
}

export function getScore(gradebookColumnStudent: GradebookColumnStudent | undefined) {
  return gradebookColumnStudent?.score_override !== null
    ? gradebookColumnStudent?.score_override
    : gradebookColumnStudent?.score;
}
export function useSubmissionIDForColumn(column_id: number, student_id: string) {
  const gradebookController = useGradebookController();
  const submissionID = useMemo(() => {
    const assignment = gradebookController.assignments_table.rows.find((a) => a.gradebook_column_id === column_id);
    if (!assignment) return { status: "not-an-assignment" };
    const submissions = gradebookController.studentSubmissions.get(student_id);
    if (!submissions) return { status: "no-submission" };
    const submission = submissions.find((s) => s.assignment_id === assignment.id);
    if (!submission) return { status: "no-submission" };
    return { status: "found", submission_id: submission.submission_id };
  }, [gradebookController.assignments_table.rows, gradebookController.studentSubmissions, column_id, student_id]);
  return submissionID;
}
/**
 * Assignments a column reports on: its declared assignment dependencies, or else the assignment
 * whose own gradebook column it is. Same resolution order as {@link useLinkToAssignment}.
 */
export function useAssignmentIdsForColumn(column_id: number): number[] {
  const gradebookController = useGradebookController();
  const column = useGradebookColumn(column_id);
  const dependencies = column?.dependencies as { assignments?: number[] } | null | undefined;
  const rows = gradebookController.assignments_table.rows;
  return useMemo(() => {
    const ids = [...(dependencies?.assignments ?? [])];
    if (ids.length === 0) {
      const row = rows.find((r) => r.gradebook_column_id === column_id);
      if (row?.id != null) ids.push(row.id);
    }
    return ids;
  }, [dependencies, rows, column_id]);
}
export function useLinkToAssignment(column_id: number, student_id: string) {
  const gradebookController = useGradebookController();
  const column = useGradebookColumn(column_id);
  const dependencies = column?.dependencies as { gradebook_columns?: number[]; assignments?: number[] };
  const assignmentLink = useMemo(() => {
    const depAssignmentIds = dependencies?.assignments ?? [];
    const assignmentIdsToTry = [...depAssignmentIds];
    if (assignmentIdsToTry.length === 0) {
      const row = gradebookController.assignments_table.rows.find((r) => r.gradebook_column_id === column_id);
      if (row?.id != null) assignmentIdsToTry.push(row.id);
    }
    if (assignmentIdsToTry.length === 0) {
      return null;
    }
    const gradesForStudent = gradebookController.studentSubmissions.get(student_id);
    let result: string | null | undefined = null;
    for (const assignment_id of assignmentIdsToTry) {
      const assignment = gradesForStudent?.find((s) => s.assignment_id === assignment_id);
      if (assignment?.submission_id) {
        result = `/course/${column?.class_id}/assignments/${assignment.assignment_id}/submissions/${assignment.submission_id}`;
        break;
      }
    }
    return result;
  }, [
    gradebookController,
    gradebookController.studentSubmissions,
    gradebookController.assignments_table.rows,
    column,
    column_id,
    dependencies,
    student_id
  ]);
  return assignmentLink;
}
export function useReferencedContent(
  column_id: number,
  student_id: string,
  inclusions: { assignments?: boolean; gradebook_columns?: boolean } = { assignments: true, gradebook_columns: true }
) {
  const gradebookController = useGradebookController();
  const column = useGradebookColumn(column_id);
  const dependencies = column?.dependencies as { gradebook_columns?: number[]; assignments?: number[] };
  const referencedContent = useMemo(() => {
    if (!dependencies) return null;
    const links: React.ReactNode[] = [];
    if (inclusions.assignments && dependencies.assignments && dependencies.assignments.length > 0) {
      const gradesForStudent = gradebookController.studentSubmissions.get(student_id);
      for (const assignment_id of dependencies.assignments) {
        const assignment = gradesForStudent?.find((s) => s.assignment_id === assignment_id);
        if (assignment) {
          if (assignment.submission_id) {
            links.push(
              <Link
                tabIndex={-1}
                target="_blank"
                key={`assignment-${assignment.assignment_id}`}
                href={`/course/${column?.class_id}/assignments/${assignment.assignment_id}/submissions/${assignment.submission_id}`}
              >
                View Submission
              </Link>
            );
          } else {
            links.push(<Text key={`assignment-${assignment.assignment_id}`}>Assignment not submitted</Text>);
          }
        }
      }
    }
    if (inclusions.gradebook_columns && dependencies.gradebook_columns) {
      for (const column_id of dependencies.gradebook_columns) {
        const column = gradebookController.gradebook_columns.rows.find((col) => col.id === column_id);
        if (column) {
          links.push(<Text key={`gradebook-column-${column_id}`}>Gradebook column {column.name}</Text>);
        }
      }
    }
    return links.length > 0 ? (
      <HStack align="left">
        <Heading size="sm">Referenced values:</Heading>
        <VStack align="left">{links}</VStack>
      </HStack>
    ) : null;
  }, [
    gradebookController,
    gradebookController.studentSubmissions,
    gradebookController.gradebook_columns.rows,
    column,
    student_id,
    dependencies,
    inclusions.assignments,
    inclusions.gradebook_columns
  ]);
  return referencedContent;
}

/**
 * The gradebook columns a column depends on (transitively), and every assignment it or those
 * columns read through assignments(...) or assignment_released(...).
 */
function collectColumnDependencyGraph(
  columnId: number,
  gradebookController: GradebookController
): { columnIds: number[]; assignmentIds: number[] } {
  const visited = new Set<number>();
  const dependencies: number[] = [];
  const assignmentIds = new Set<number>();

  const collectDependencies = (colId: number) => {
    if (visited.has(colId)) return;
    visited.add(colId);

    const col = gradebookController.getGradebookColumn(colId);
    if (!col?.dependencies) return;

    const deps = col.dependencies as GradebookColumnDependencies;
    for (const assignmentId of deps.assignments ?? []) {
      assignmentIds.add(assignmentId);
    }
    if (deps.gradebook_columns) {
      for (const depId of deps.gradebook_columns) {
        dependencies.push(depId);
        collectDependencies(depId);
      }
    }
  };

  collectDependencies(columnId);
  return { columnIds: [...new Set(dependencies)], assignmentIds: [...assignmentIds] };
}

/** For one assignment and review round: students with a review on their active submission, and how
 * many of those reviews are released. */
export type AssignmentReleaseCounts = { graded: number; released: number };

/**
 * Whether students can see the assignment grades a calculated column reads (#524), summed over
 * every assignment it depends on, directly or through other columns. Assignments with no graded
 * submission don't count. `unknown` means the summary hasn't loaded (or failed to).
 */
export type AssignmentDependencyRelease =
  | { state: "none" }
  | { state: "unknown" }
  | { state: "released" | "not_released" | "mixed"; released: number; graded: number };

/** Per-assignment, per-round release counts for the class, refreshed as reviews are released (staff only). */
export function useAssignmentReleaseSummary(): AssignmentRoundReleaseSummary | null {
  const gradebookController = useGradebookController();
  const [summary, setSummary] = useState(gradebookController.assignmentReleaseSummary);
  useEffect(() => {
    const unsubscribe = gradebookController.subscribeToAssignmentReleaseSummary(() =>
      setSummary(gradebookController.assignmentReleaseSummary)
    );
    setSummary(gradebookController.assignmentReleaseSummary);
    return unsubscribe;
  }, [gradebookController]);
  return summary;
}

export function useAssignmentDependencyRelease(columnId: number): AssignmentDependencyRelease {
  const gradebookController = useGradebookController();
  const columns = gradebookController.gradebook_columns.rows;
  const summary = useAssignmentReleaseSummary();
  const expressionPrefix = useGradebookExpressionPrefix();
  // The header can render before the assignments load; recompute when they arrive or change.
  const assignments = useTableControllerTableValues(gradebookController.assignments_table);
  // The (assignment, review round) pairs read by this column and every column it depends on.
  const rounds = useMemo(
    () =>
      gradebookController.assignmentRoundsReadBy(
        [columnId, ...collectColumnDependencyGraph(columnId, gradebookController).columnIds],
        assignments
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columnId, gradebookController, columns, expressionPrefix, assignments]
  );
  return useMemo(() => assignmentDependencyReleaseFor(rounds, summary), [rounds, summary]);
}

/**
 * Whether every gradebook column a column depends on (transitively) is released to every student.
 * Assignment dependencies are reported separately by useAssignmentDependencyRelease.
 */
export function useAreAllDependenciesReleased(columnId: number): boolean {
  const gradebookController = useGradebookController();
  const column = gradebookController.gradebook_columns.rows.find((col) => col.id === columnId);
  const [dependenciesReleased, setDependenciesReleased] = useState(false);

  // Get all dependency column IDs recursively.
  const { columnIds: allDependencyColumnIds } = useMemo(
    () => collectColumnDependencyGraph(columnId, gradebookController),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [columnId, gradebookController, column?.dependencies]
  );

  // Function to check all dependencies
  const checkDependencies = useCallback(() => {
    if (!column?.dependencies) {
      setDependenciesReleased(true);
      return;
    }

    // Only normal and staff-only leaves count (see leafDependencyColumnsReleased). Their per-student
    // rows decide, so per-section release (column.released=false, all rows true) and per-section
    // unrelease (column.released=true, some rows false) are both reflected.
    const allReleased = leafDependencyColumnsReleased(
      allDependencyColumnIds.map((depId) => gradebookController.getGradebookColumn(depId)),
      (depId) => gradebookController.getStudentsForColumn(depId)
    );

    setDependenciesReleased(allReleased);
  }, [column, allDependencyColumnIds, gradebookController]);

  // Initial check
  useEffect(() => {
    checkDependencies();
  }, [checkDependencies]);

  // Set up subscriptions for dependency columns using gradebookController
  useEffect(() => {
    if (allDependencyColumnIds.length === 0) return;

    const unsubscribers: (() => void)[] = [];

    // Subscribe to column changes for each dependency
    allDependencyColumnIds.forEach((depId) => {
      const unsubscribeColumn = gradebookController.gradebook_columns.getById(depId, () => {
        checkDependencies();
      }).unsubscribe;
      unsubscribers.push(unsubscribeColumn);
    });

    // Subscribe to gradebook data changes for dependency checking
    const unsubscribeGradebookData = gradebookController.table.subscribeToData(() => {
      // Any change in gradebook data might affect dependencies
      checkDependencies();
    });
    unsubscribers.push(unsubscribeGradebookData);

    return () => {
      unsubscribers.forEach((unsubscribe) => unsubscribe());
    };
  }, [columnId, allDependencyColumnIds, gradebookController, checkDependencies]);

  return dependenciesReleased;
}
export class StudentGradebookController {
  private _columnsForStudent: GradebookColumnStudent[] = [];
  private _profile_id: string;
  private _columnStudentSubscribers: Map<number, ((item: GradebookColumnStudent | undefined) => void)[]> = new Map();
  private _isInstructorOrGrader: boolean;
  private _unsubscribes: (() => void)[] = [];

  constructor(
    gradebookColumns: TableController<"gradebook_columns">,
    gradebookCellController: GradebookCellController,
    profile_id: string,
    isInstructorOrGrader: boolean
  ) {
    this._profile_id = profile_id;
    this._isInstructorOrGrader = isInstructorOrGrader;

    // Initialize with current data
    const studentData = gradebookCellController.getStudentData(profile_id);
    if (studentData) {
      this._updateColumnsForStudentFromNewFormat(studentData);
    }

    // Subscribe to changes for this specific student
    const unsubscribe = gradebookCellController.subscribeToStudent(profile_id, (studentData) => {
      if (studentData) {
        this._updateColumnsForStudentFromNewFormat(studentData);
      } else {
        this._columnsForStudent = [];
        this._columnStudentSubscribers.forEach((subscribers) => {
          subscribers.forEach((cb) => cb(undefined));
        });
      }
    });
    this._unsubscribes.push(unsubscribe);
  }

  private _incompleteValuesEqual(a: Json, b: Json): boolean {
    if (a === b) return true;
    if (a == null || b == null) return false;
    return JSON.stringify(a) === JSON.stringify(b);
  }

  private _columnStudentSnapshotEqual(a: GradebookColumnStudent, b: GradebookColumnStudent): boolean {
    return (
      a.id === b.id &&
      a.score === b.score &&
      a.score_override === b.score_override &&
      a.gradebook_column_id === b.gradebook_column_id &&
      a.is_recalculating === b.is_recalculating &&
      a.is_missing === b.is_missing &&
      a.is_excused === b.is_excused &&
      a.released === b.released &&
      a.is_droppable === b.is_droppable &&
      a.score_override_note === b.score_override_note &&
      this._incompleteValuesEqual(a.incomplete_values, b.incomplete_values)
    );
  }

  private _updateColumnsForStudentFromNewFormat(studentData: GradebookRecordsForStudent) {
    // Convert entries to GradebookColumnStudent format for backward compatibility
    const newColumns: GradebookColumnStudent[] = filterGradebookEntriesForCaller(
      studentData.entries,
      this._isInstructorOrGrader
    ).map((entry) => ({
      id: entry.gcs_id,
      created_at: "", // Not available in new format
      updated_at: "", // Not available in new format
      class_id: 0, // Will be set by the parent controller
      gradebook_column_id: entry.gc_id,
      gradebook_id: 0, // Will be set by the parent controller
      is_droppable: entry.is_droppable,
      is_excused: entry.is_excused,
      is_missing: entry.is_missing,
      released: entry.released,
      score: entry.score,
      score_override: entry.score_override,
      score_override_note: entry.score_override_note,
      student_id: this._profile_id,
      is_recalculating: entry.is_recalculating,
      is_private: entry.is_private,
      incomplete_values: entry.incomplete_values
    }));

    if (
      newColumns.length !== this._columnsForStudent.length ||
      !this._arraysEqual(newColumns, this._columnsForStudent)
    ) {
      const prevByColId = new Map(this._columnsForStudent.map((c) => [c.gradebook_column_id, c]));
      this._columnsForStudent = newColumns;

      // Notify only subscribers for columns that actually changed (avoids N-column fan-out per update)
      for (const col of newColumns) {
        const prev = prevByColId.get(col.gradebook_column_id);
        if (!prev || !this._columnStudentSnapshotEqual(prev, col)) {
          this._columnStudentSubscribers.get(col.gradebook_column_id)?.forEach((cb) => cb(col));
        }
      }
    }
  }

  private _arraysEqual(a: GradebookColumnStudent[], b: GradebookColumnStudent[]): boolean {
    if (a.length !== b.length) return false;

    for (let i = 0; i < a.length; i++) {
      if (!this._columnStudentSnapshotEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }

  close() {
    this._unsubscribes.forEach((unsubscribe) => unsubscribe());
    this._unsubscribes = [];
  }
  setColumnForStudent(updatedColumn: GradebookColumnStudent) {
    if (updatedColumn.student_id !== this._profile_id) {
      throw new Error("Column is not for this student");
    }
    // Accept the column since the data already comes from the appropriate is_private filtered query
    const index = this._columnsForStudent.findIndex((s) => s.id === updatedColumn.id);
    if (index === -1) {
      this._columnsForStudent.push(updatedColumn);
    } else {
      this._columnsForStudent[index] = updatedColumn;
    }
    this._columnStudentSubscribers.get(updatedColumn.gradebook_column_id)?.forEach((cb) => cb(updatedColumn));
  }
  getColumnForStudent(column_id: number, cb?: (item: GradebookColumnStudent | undefined) => void) {
    const item = this._columnsForStudent.find((s) => s.gradebook_column_id === column_id);
    if (cb) {
      const unsubscribe = this.subscribeColumnStudent(column_id, cb);
      return {
        item,
        unsubscribe
      };
    }
    return {
      item,
      unsubscribe: () => {}
    };
  }

  subscribeColumnStudent(column_id: number, cb: (item: GradebookColumnStudent | undefined) => void) {
    const arr = this._columnStudentSubscribers.get(column_id) || [];
    this._columnStudentSubscribers.set(column_id, [...arr, cb]);
    return () => {
      const arr = this._columnStudentSubscribers.get(column_id) || [];
      this._columnStudentSubscribers.set(
        column_id,
        arr.filter((fn) => fn !== cb)
      );
    };
  }

  public getGradesForStudent(column_id: number) {
    return this._columnsForStudent.find((s) => s.gradebook_column_id === column_id);
  }

  public filter(column_id: number, filterValue: string) {
    const item = this._columnsForStudent.find((s) => s.gradebook_column_id === column_id);
    if (!item) return false;
    return String(item.score_override ?? item.score ?? "") === filterValue;
  }
}

/**
 * Efficient controller for managing gradebook cell data using streaming fetch function.
 * Uses a single fetch function to load all data, and subscribes to real-time updates.
 */
export class GradebookCellController {
  private _data: GradebookRecordsForStudent[] = [];
  private _ready: boolean = false;
  private _readyPromise: Promise<void>;
  private _client: SupabaseClient<Database>;
  private _classRealTimeController: ClassRealTimeController;
  private _class_id: number;
  private _unsubscribes: (() => void)[] = [];
  private _closed: boolean = false;

  // Debounce management for refresh
  private _refreshDataDebounceTimer: NodeJS.Timeout | null = null;
  private _refreshDataDebounceDelay: number = 3000; // 3 seconds
  private _lastRefreshCallTime: number = 0;

  // Rate limiting tracking for Sentry alerts
  private _reloadTimestamps: number[] = [];
  private readonly _rateLimitWindow = 5 * 60 * 1000; // 5 minutes
  private readonly _rateLimitThreshold = 100; // 100 reloads in 5 minutes

  // Subscriber management
  private _dataListeners: ((data: GradebookRecordsForStudent[]) => void)[] = [];
  private _studentListeners: Map<string, ((data: GradebookRecordsForStudent | undefined) => void)[]> = new Map();
  /** Keys `${studentId}\n${columnId}\n${preferPrivate}` -> listeners receiving raw student row for that student */
  private _cellListeners: Map<string, Set<(data: GradebookRecordsForStudent | undefined) => void>> = new Map();

  private _pendingCellNotificationKeys: Set<string> = new Set();
  private _cellNotificationFlushScheduled = false;

  /** High-water mark for incremental refresh after large bulk updates (staff grid only). */
  private _maxUpdatedAt: string | null = null;

  constructor(
    class_id: number,
    classRealTimeController: ClassRealTimeController,
    client: SupabaseClient,
    initialStaffRecords?: GradebookRecordsForStudent[] | null
  ) {
    this._class_id = class_id;
    this._classRealTimeController = classRealTimeController;
    this._client = client;

    this._readyPromise = this._initialize(initialStaffRecords);
  }

  private async _fetchEntireGradebookForAllStudents(): Promise<GradebookRecordsForStudent[]> {
    const { data, error } = await this._client.rpc("get_gradebook_records_for_all_students", {
      p_class_id: this._class_id
    });

    if (this._closed) {
      return this._data;
    }
    if (error) {
      throw new Error(`Failed to load gradebook data: ${error.message}`);
    }
    return (data as GradebookRecordsForStudent[]) || [];
  }

  private async _fetchGradebookForThisStudent(): Promise<GradebookRecordsForStudent[]> {
    const { data, error } = await this._client
      .from("gradebook_column_students")
      .select("*")
      .eq("class_id", this._class_id)
      .eq("student_id", this._classRealTimeController.profileId)
      .eq("is_private", false);
    if (this._closed) {
      return this._data;
    }

    if (error) {
      throw new Error(`Failed to load gradebook data: ${error.message}`);
    }
    const rows = data ?? [];
    let maxAt: string | null = null;
    for (const item of rows) {
      if (item.updated_at && (!maxAt || item.updated_at > maxAt)) {
        maxAt = item.updated_at;
      }
    }
    if (maxAt) {
      this._maxUpdatedAt = maxAt;
    }

    return [
      {
        private_profile_id: this._classRealTimeController.profileId,
        entries: rows.map((item) => ({
          gcs_id: item.id,
          gc_id: item.gradebook_column_id,
          is_private: item.is_private,
          score: item.score,
          score_override: item.score_override,
          is_missing: item.is_missing,
          is_excused: item.is_excused,
          is_droppable: item.is_droppable,
          released: item.released,
          score_override_note: item.score_override_note,
          is_recalculating: item.is_recalculating,
          incomplete_values: item.incomplete_values
        }))
      }
    ];
  }

  /** Set watermark from DB (max updated_at for this class). */
  private async _syncMaxUpdatedAtWatermark(): Promise<void> {
    const { data, error } = await this._client
      .from("gradebook_column_students")
      .select("updated_at")
      .eq("class_id", this._class_id)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!error && data?.updated_at) {
      this._maxUpdatedAt = data.updated_at;
    }
  }

  private _bumpWatermarkFromRow(row: { updated_at?: string | null }): void {
    if (row.updated_at && row.updated_at > (this._maxUpdatedAt ?? "")) {
      this._maxUpdatedAt = row.updated_at;
    }
  }

  /** Max entry updated_at across the staff grid payload (SSR seed or full RPC fetch). */
  private _maxUpdatedAtFromStaffRecords(records: GradebookRecordsForStudent[]): string | null {
    let maxAt: string | null = null;
    for (const student of records) {
      for (const entry of student.entries) {
        const u = entry.updated_at;
        if (u && (!maxAt || u > maxAt)) {
          maxAt = u;
        }
      }
    }
    return maxAt;
  }

  /**
   * After hydrating from SSR seed (or a full fetch), pull rows newer than the snapshot watermark
   * so writes between snapshot and realtime subscription are not skipped. If the payload has no
   * updated_at fields (pre-migration RPC), fall back to a full reload.
   */
  private async _catchUpAfterStaffSeed(): Promise<void> {
    if (this._closed || !this._classRealTimeController.isStaff) return;
    if (!this._maxUpdatedAt) {
      const now = Date.now();
      this._trackReload(now);
      this._data = await this._fetchEntireGradebookForAllStudents();
      return;
    }
    await this._refetchSinceWatermarkAfterBulk();
  }

  private async _initialize(initialStaffRecords?: GradebookRecordsForStudent[] | null): Promise<void> {
    try {
      if (this._classRealTimeController.isStaff) {
        if (initialStaffRecords && initialStaffRecords.length > 0) {
          this._data = initialStaffRecords;
        } else {
          const now = Date.now();
          this._trackReload(now);
          this._data = await this._fetchEntireGradebookForAllStudents();
        }
        this._maxUpdatedAt = this._maxUpdatedAtFromStaffRecords(this._data);
        // Client full fetch without per-entry updated_at (pre-migration RPC): align watermark once before subscribe.
        // Do not do this for SSR seed — live DB max can skip rows newer than the snapshot but <= that max.
        if (!this._maxUpdatedAt && !(initialStaffRecords && initialStaffRecords.length > 0)) {
          await this._syncMaxUpdatedAtWatermark();
        }
      } else {
        this._data = await this._fetchGradebookForThisStudent();
      }

      // The class controller can be closed by a navigation while the fetch above is in flight,
      // leaving this gradebook controller open but with nothing to subscribe to (its subscribe
      // methods throw once closed, which would surface here as an unhandled rejection).
      if (this._closed || this._classRealTimeController.isClosed) {
        return;
      }

      // Subscribe before aligning staff watermark to live DB so broadcasts during catch-up are handled.
      this._setupRealTimeSubscriptions();

      if (this._classRealTimeController.isStaff) {
        await this._catchUpAfterStaffSeed();
        await this._syncMaxUpdatedAtWatermark();
      }

      this._ready = true;

      // Notify all data listeners
      this._dataListeners.forEach((listener) => listener(this._data));

      // Notify student-specific listeners
      this._data.forEach((student) => {
        const listeners = this._studentListeners.get(student.private_profile_id);
        if (listeners) {
          listeners.forEach((listener) => listener(student));
        }
      });

      this._notifyAllCellListeners();
    } catch (error) {
      if (!this._closed) {
        throw error;
      }
    }
  }

  private _setupRealTimeSubscriptions(): void {
    // Subscribe to gradebook-specific channels (gradebook_column_students)
    // Note: gradebook_row_recalc_state broadcasts are handled directly by callers, not via triggers
    const unsubscribeGradebook = this._classRealTimeController.subscribeToGradebookChannel((message) => {
      if (this._closed) return;

      // Route messages to appropriate handlers
      if (message.table === "gradebook_column_students") {
        this._handleGradebookColumnStudentChange(message);
      } else if (message.table === "gradebook_row_recalc_state") {
        // Still handle these messages if callers broadcast them directly
        this._handleRowRecalcStateChange(message);
      }
    });
    this._unsubscribes.push(unsubscribeGradebook);

    // Subscribe to gradebook_columns changes (for column additions/deletions)
    // This still uses subscribeToTable since it's not part of the gradebook-specific channels
    const unsubscribeColumns = this._classRealTimeController.subscribeToTable("gradebook_columns", (message) => {
      if (this._closed) return;
      this._handleGradebookColumnChange(message);
    });
    this._unsubscribes.push(unsubscribeColumns);
  }

  private _handleGradebookColumnStudentChange(message: BroadcastMessage): void {
    if (message.table !== "gradebook_column_students") return;
    if (message.class_id !== this._class_id) return;

    // DELETE: remove locally when we have ids; bulk deletes (50+) omit row_ids → full refresh.
    if (message.operation === "DELETE") {
      if ("requires_refetch" in message && message.requires_refetch) {
        this._refreshData();
        return;
      }
      const ids: number[] = [];
      if ("row_ids" in message && message.row_ids && message.row_ids.length > 0) {
        for (const id of message.row_ids as (number | string)[]) {
          ids.push(Number(id));
        }
      } else if (message.row_id != null) {
        ids.push(Number(message.row_id));
      }
      for (const id of ids) {
        this._removeStudentEntry(id);
      }
      return;
    }

    // Large bulk INSERT/UPDATE: incremental by updated_at when possible.
    if (message.operation === "BULK_UPDATE" || ("requires_refetch" in message && message.requires_refetch)) {
      void this._refetchSinceWatermarkAfterBulk().catch(() => {
        this._refreshData();
      });
      return;
    }

    // 1–49 row INSERT/UPDATE: fetch those rows only (statement-level trigger sends row_ids).
    if ("row_ids" in message && message.row_ids && message.row_ids.length > 0) {
      const ids = (message.row_ids as (number | string)[]).map((id) => Number(id));
      void this._refetchByIds(ids).catch(() => {
        this._refreshData();
      });
      return;
    }

    // Legacy path: full row in message.data (older row-level broadcasts).
    const data = message.data as GradebookColumnStudent | undefined;
    if (!data) return;

    switch (message.operation) {
      case "INSERT":
      case "UPDATE":
        this._updateStudentEntry(data);
        this._bumpWatermarkFromRow(data);
        break;
    }
  }

  private _handleGradebookColumnChange(message: BroadcastMessage): void {
    if (message.table !== "gradebook_columns") return;

    Sentry.addBreadcrumb({
      category: "Gradebook",
      message: "Gradebook column change"
    });
    // INSERT/DELETE (and unknown ops) change cell rows; UPDATE is column metadata only.
    if (message.operation !== "UPDATE") {
      this._refreshData();
    }
  }

  private _handleRowRecalcStateChange(message: BroadcastMessage): void {
    if (message.table !== "gradebook_row_recalc_state") return;
    if (message.class_id !== this._class_id) return;

    // Handle specialized gradebook_row_recalc_state message type
    if (message.type === "gradebook_row_recalc_state") {
      // TypeScript now knows this is GradebookRowRecalcStateBroadcastMessage
      let anyChanged = false;

      for (const row of message.affected_rows) {
        const studentId = row.student_id;
        const isRecalculating = row.is_recalculating;

        if (!studentId || typeof isRecalculating !== "boolean") {
          continue;
        }

        // Find the student record
        const studentRecord = this._data.find((s) => s.private_profile_id === studentId);
        if (!studentRecord) continue;

        // Update all entries for this student (only private entries since only private rows are broadcast)
        let changed = false;
        const recalcTouchedColumnIds = new Set<number>();
        for (let i = 0; i < studentRecord.entries.length; i++) {
          const entry = studentRecord.entries[i];
          if (entry.is_private === true && entry.is_recalculating !== isRecalculating) {
            studentRecord.entries[i] = { ...entry, is_recalculating: isRecalculating };
            changed = true;
            recalcTouchedColumnIds.add(entry.gc_id);
          }
        }

        if (changed) {
          anyChanged = true;
          // Notify listeners for the specific student
          const studentListeners = this._studentListeners.get(studentId);
          if (studentListeners) {
            studentListeners.forEach((listener) => listener(studentRecord));
          }
          for (const columnId of recalcTouchedColumnIds) {
            this._scheduleCellNotification(studentId, columnId);
          }
        }
      }

      if (anyChanged) {
        // Notify listeners for overall data
        this._dataListeners.forEach((listener) => listener(this._data));
      }
      return;
    } else {
      throw new Error(`Invalid gradebook_row_recalc_state message: ${JSON.stringify(message)}`);
    }
  }

  private _updateStudentEntry(columnStudent: GradebookColumnStudent): void {
    // Non-staff (real students and instructors viewing as student) can only ever observe
    // their own public rows. Drop both private rows and any classmate's public row that
    // an _refetchByIds / legacy row broadcast might try to merge in.
    if (
      !this._classRealTimeController.isStaff &&
      (columnStudent.is_private || columnStudent.student_id !== this._classRealTimeController.profileId)
    ) {
      return;
    }
    const studentId = columnStudent.student_id;

    // Find or create student record
    let studentRecord = this._data.find((s) => s.private_profile_id === studentId);

    if (!studentRecord) {
      studentRecord = {
        private_profile_id: studentId,
        entries: []
      };
      this._data.push(studentRecord);
    }

    // Update or add the entry for this column
    const entryIndex = studentRecord.entries.findIndex(
      (e) => e.gc_id === columnStudent.gradebook_column_id && e.is_private === columnStudent.is_private
    );

    const newEntry = {
      gcs_id: columnStudent.id,
      gc_id: columnStudent.gradebook_column_id,
      is_private: columnStudent.is_private,
      score: columnStudent.score,
      score_override: columnStudent.score_override,
      is_missing: columnStudent.is_missing,
      is_excused: columnStudent.is_excused,
      is_droppable: columnStudent.is_droppable,
      released: columnStudent.released,
      score_override_note: columnStudent.score_override_note,
      is_recalculating: columnStudent.is_recalculating,
      incomplete_values: columnStudent.incomplete_values
    };

    if (entryIndex >= 0) {
      studentRecord.entries[entryIndex] = newEntry;
    } else {
      studentRecord.entries.push(newEntry);
    }

    // Notify listeners
    this._dataListeners.forEach((listener) => listener(this._data));

    const studentListeners = this._studentListeners.get(studentId);
    if (studentListeners) {
      studentListeners.forEach((listener) => listener(studentRecord));
    }

    this._scheduleCellNotification(studentId, columnStudent.gradebook_column_id);
  }

  private _removeStudentEntry(gradebookColumnStudentId: number): void {
    Sentry.addBreadcrumb({
      category: "Gradebook",
      message: "Gradebook column student delete"
    });
    for (const student of this._data) {
      const idx = student.entries.findIndex((e) => e.gcs_id === gradebookColumnStudentId);
      if (idx >= 0) {
        const entry = student.entries[idx];
        const studentId = student.private_profile_id;
        const columnId = entry.gc_id;
        student.entries.splice(idx, 1);
        const listeners = this._studentListeners.get(studentId);
        if (listeners) {
          listeners.forEach((listener) => listener(student));
        }
        this._dataListeners.forEach((listener) => listener(this._data));
        this._scheduleCellNotification(studentId, columnId);
        return;
      }
    }
  }

  /** Fetch specific gradebook_column_students rows and merge into the grid. */
  private async _refetchByIds(ids: number[]): Promise<void> {
    if (ids.length === 0 || this._closed) return;
    // In non-staff mode the broadcast may include ids for classmates' rows (the realtime
    // filter is class-scoped). Constrain the actual fetch to this caller's own public
    // rows so we never pull them over the wire — _updateStudentEntry is the backstop.
    let query = this._client.from("gradebook_column_students").select("*").in("id", ids);
    if (!this._classRealTimeController.isStaff) {
      query = query.eq("student_id", this._classRealTimeController.profileId).eq("is_private", false);
    }
    const { data, error } = await query;
    if (this._closed) return;
    if (error) {
      throw error;
    }
    for (const row of data ?? []) {
      this._updateStudentEntry(row as GradebookColumnStudent);
      this._bumpWatermarkFromRow(row as GradebookColumnStudent);
    }
  }

  /** After a large non-DELETE bulk, pull rows newer than our watermark. */
  private async _refetchSinceWatermarkAfterBulk(): Promise<void> {
    if (!this._maxUpdatedAt) {
      this._refreshData();
      return;
    }
    let query = this._client
      .from("gradebook_column_students")
      .select("*")
      .eq("class_id", this._class_id)
      .gt("updated_at", this._maxUpdatedAt)
      .order("updated_at", { ascending: true });
    if (!this._classRealTimeController.isStaff) {
      query = query.eq("student_id", this._classRealTimeController.profileId).eq("is_private", false);
    }
    const { data, error } = await query;

    if (this._closed) return;
    if (error) {
      throw error;
    }
    const rows = data ?? [];
    for (const row of rows) {
      this._updateStudentEntry(row as GradebookColumnStudent);
      this._bumpWatermarkFromRow(row);
    }
  }

  private _refreshData(): void {
    const now = Date.now();
    const timeSinceLastCall = now - this._lastRefreshCallTime;

    // Clear any existing debounce timer
    if (this._refreshDataDebounceTimer) {
      clearTimeout(this._refreshDataDebounceTimer);
      this._refreshDataDebounceTimer = null;
    }

    this._lastRefreshCallTime = now;

    // If more than 3 seconds have passed since the last call, execute immediately
    if (timeSinceLastCall >= this._refreshDataDebounceDelay) {
      this._refreshDataImmediate();
    } else {
      // Otherwise, debounce for the remaining time
      this._refreshDataDebounceTimer = setTimeout(() => {
        this._refreshDataImmediate();
        this._refreshDataDebounceTimer = null;
      }, this._refreshDataDebounceDelay);
    }
  }

  private async _refreshDataImmediate(): Promise<void> {
    try {
      const now = Date.now();

      // Track reload for rate limiting
      this._trackReload(now);

      if (this._classRealTimeController.isStaff) {
        this._data = await this._fetchEntireGradebookForAllStudents();
        await this._syncMaxUpdatedAtWatermark();
      } else {
        this._data = await this._fetchGradebookForThisStudent();
      }

      if (this._closed) {
        return;
      }

      // Notify all listeners
      this._dataListeners.forEach((listener) => listener(this._data));

      this._data.forEach((student) => {
        const listeners = this._studentListeners.get(student.private_profile_id);
        if (listeners) {
          listeners.forEach((listener) => listener(student));
        }
      });

      this._notifyAllCellListeners();
    } catch {
      // Silent failure for refresh operations to avoid disrupting the UI
    }
  }

  /**
   * Track reload timestamps for rate limiting detection
   * Logs to Sentry if more than threshold reloads occur within the time window
   */
  private _trackReload(timestamp: number): void {
    // Remove timestamps outside the window
    this._reloadTimestamps = this._reloadTimestamps.filter((ts) => timestamp - ts < this._rateLimitWindow);

    // Add current timestamp
    this._reloadTimestamps.push(timestamp);

    // Check if we've exceeded the threshold
    if (this._reloadTimestamps.length > this._rateLimitThreshold) {
      const reloadsInWindow = this._reloadTimestamps.length;
      const windowStart = timestamp - this._rateLimitWindow;
      const windowEnd = timestamp;

      Sentry.captureMessage(
        `Gradebook excessive reloads detected: ${reloadsInWindow} reloads in ${this._rateLimitWindow / 1000}s window`,
        {
          level: "warning",
          tags: {
            category: "Gradebook",
            issue: "excessive_reloads"
          },
          extra: {
            reloadCount: reloadsInWindow,
            windowMs: this._rateLimitWindow,
            threshold: this._rateLimitThreshold,
            windowStart: new Date(windowStart).toISOString(),
            windowEnd: new Date(windowEnd).toISOString(),
            class_id: this._class_id
          }
        }
      );

      // eslint-disable-next-line no-console
      console.warn(
        `[Gradebook] Excessive reloads detected: ${reloadsInWindow} reloads in ${this._rateLimitWindow / 1000}s (threshold: ${this._rateLimitThreshold})`
      );
    }
  }

  // Public API methods

  get ready(): boolean {
    return this._ready;
  }

  get readyPromise(): Promise<void> {
    return this._readyPromise;
  }

  get data(): GradebookRecordsForStudent[] {
    return this._data;
  }

  /**
   * Subscribe to all gradebook data changes
   */
  subscribeToData(listener: (data: GradebookRecordsForStudent[]) => void): () => void {
    this._dataListeners.push(listener);

    // Immediately call with current data if ready
    if (this._ready) {
      listener(this._data);
    }

    return () => {
      this._dataListeners = this._dataListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Subscribe to a specific student's gradebook data
   */
  subscribeToStudent(studentId: string, listener: (data: GradebookRecordsForStudent | undefined) => void): () => void {
    const listeners = this._studentListeners.get(studentId) || [];
    listeners.push(listener);
    this._studentListeners.set(studentId, listeners);

    // Immediately call with current data if ready
    if (this._ready) {
      const studentData = this._data.find((s) => s.private_profile_id === studentId);
      listener(studentData);
    }

    return () => {
      const currentListeners = this._studentListeners.get(studentId) || [];
      const filteredListeners = currentListeners.filter((l) => l !== listener);
      if (filteredListeners.length > 0) {
        this._studentListeners.set(studentId, filteredListeners);
      } else {
        this._studentListeners.delete(studentId);
      }
    };
  }

  private _cellListenerKey(studentId: string, columnId: number, preferPrivate: boolean): string {
    return `${studentId}\n${columnId}\n${preferPrivate ? "1" : "0"}`;
  }

  /**
   * Subscribe to updates for one student/column pair (raw student record; caller maps to GradebookColumnStudent).
   */
  subscribeToCellPair(
    studentId: string,
    columnId: number,
    preferPrivate: boolean,
    listener: (data: GradebookRecordsForStudent | undefined) => void
  ): () => void {
    const key = this._cellListenerKey(studentId, columnId, preferPrivate);
    let set = this._cellListeners.get(key);
    if (!set) {
      set = new Set();
      this._cellListeners.set(key, set);
    }
    set.add(listener);
    if (this._ready) {
      listener(this.getStudentData(studentId));
    }
    return () => {
      const current = this._cellListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this._cellListeners.delete(key);
      }
    };
  }

  private _scheduleCellNotification(studentId: string, columnId: number): void {
    this._pendingCellNotificationKeys.add(`${studentId}\n${columnId}`);
    if (this._cellNotificationFlushScheduled) return;
    this._cellNotificationFlushScheduled = true;
    queueMicrotask(() => {
      this._cellNotificationFlushScheduled = false;
      const keys = [...this._pendingCellNotificationKeys];
      this._pendingCellNotificationKeys.clear();
      for (const k of keys) {
        const [sid, cidStr] = k.split("\n");
        const columnId = Number(cidStr);
        this._emitCellNotificationsFor(sid, columnId);
      }
    });
  }

  private _emitCellNotificationsFor(studentId: string, columnId: number): void {
    const data = this.getStudentData(studentId);
    for (const [key, listeners] of this._cellListeners) {
      const parts = key.split("\n");
      const sid = parts[0];
      const cid = Number(parts[1]);
      if (sid === studentId && cid === columnId) {
        listeners.forEach((l) => l(data));
      }
    }
  }

  private _notifyAllCellListeners(): void {
    for (const [key, listeners] of this._cellListeners) {
      const studentId = key.split("\n")[0];
      const data = this.getStudentData(studentId);
      listeners.forEach((l) => l(data));
    }
  }

  /**
   * Get gradebook data for a specific student
   */
  getStudentData(studentId: string): GradebookRecordsForStudent | undefined {
    return this._data.find((s) => s.private_profile_id === studentId);
  }

  /**
   * Get a specific cell value for a student and column
   */
  getCellData(studentId: string, columnId: number) {
    const studentData = this.getStudentData(studentId);
    if (!studentData) return undefined;

    return studentData.entries.find((e) => e.gc_id === columnId);
  }

  /**
   * Force a refresh of all data from the database (debounced)
   */
  refresh(): void {
    this._refreshData();
  }

  /**
   * Update a gradebook cell entry
   * Uses the RPC function to update and enqueue dependent recalculations
   */
  async updateGradebookEntry(
    gcs_id: number,
    updates: Partial<{
      score: number | null;
      score_override: number | null;
      is_missing: boolean;
      is_excused: boolean;
      is_droppable: boolean;
      score_override_note: string | null;
      is_recalculating: boolean;
      incomplete_values: Json;
    }>
  ): Promise<void> {
    // Build JSONB payload for the RPC function
    const updatesJsonb: Record<string, unknown> = {};

    if (updates.score !== undefined) updatesJsonb.score = updates.score;
    if (updates.score_override !== undefined) updatesJsonb.score_override = updates.score_override;
    if (updates.is_missing !== undefined) updatesJsonb.is_missing = updates.is_missing;
    if (updates.is_excused !== undefined) updatesJsonb.is_excused = updates.is_excused;
    if (updates.is_droppable !== undefined) updatesJsonb.is_droppable = updates.is_droppable;
    if (updates.score_override_note !== undefined) updatesJsonb.score_override_note = updates.score_override_note;
    if (updates.incomplete_values !== undefined) updatesJsonb.incomplete_values = updates.incomplete_values;

    const { error } = await this._client.rpc("update_gradebook_column_student_with_recalc", {
      p_id: gcs_id,
      p_updates: updatesJsonb as unknown as Json
    });

    if (error) {
      throw error;
    }

    // Note: Real-time updates will handle refreshing the local data
  }

  /**
   * Clean up resources and subscriptions
   */
  close(): void {
    this._closed = true;

    // Clear any pending debounce timer
    if (this._refreshDataDebounceTimer) {
      clearTimeout(this._refreshDataDebounceTimer);
      this._refreshDataDebounceTimer = null;
    }

    this._unsubscribes.forEach((unsubscribe) => unsubscribe());
    this._unsubscribes = [];
    this._dataListeners = [];
    this._studentListeners.clear();
    this._cellListeners.clear();
  }
}

// --- Controller ---

type RendererParams = {
  score: number | null;
  max_score: number | null;
  score_override: number | null;
  is_missing: boolean;
  is_excused: boolean;
  is_droppable: boolean;
  released: boolean;
};
export class GradebookController {
  private _studentDetailView: string | null = null;
  private studentDetailViewSubscribers: ((view: string | null) => void)[] = [];

  private studentGradebookControllers: Map<string, StudentGradebookController> = new Map();

  private cellRenderersByColumnId: Map<number, (cell: RendererParams) => React.ReactNode> = new Map();
  private cellRendererSourceKeysByColumnId: Map<number, string> = new Map();

  // Refetch tracking
  private _isAnyTableRefetching: boolean = false;
  /** Per-assignment release counts (#524); null until the first fetch succeeds. */
  private _assignmentReleaseSummary: AssignmentRoundReleaseSummary | null = null;
  private _assignmentReleaseListeners = new Set<() => void>();
  private _assignmentReleaseUnsubscribes: (() => void)[] = [];
  // Refetches the summary 3 s after the last review, recalc-state or enrollment change, and at
  // least every 15 s while they keep coming (a bulk recalculation would otherwise hold a plain
  // debounce off).
  private _assignmentReleaseRefresh = debounceWithMaxWait(
    () => void this._fetchAssignmentReleaseSummary(),
    3000,
    15000
  );
  private _assignmentReleaseFetchSeq = 0;
  private _refetchStatusListeners: ((isRefetching: boolean) => void)[] = [];
  private _tableRefetchUnsubscribes: (() => void)[] = [];

  // --- TableController instances ---
  /** Single-row controller for this gradebook (hydrates expression_prefix, etc.). */
  readonly gradebook_row: TableController<"gradebooks">;
  readonly gradebook_columns: TableController<"gradebook_columns">;
  /** Stored column groups (read only when the course has the gradebook-column-groups feature). */
  readonly gradebook_column_groups: TableController<"gradebook_column_groups">;
  /** Topics (read only when the course has the gradebook-topics feature). */
  readonly gradebook_topics: TableController<"gradebook_topics">;
  readonly table: GradebookCellController;
  readonly assignments_table: TableController<"assignments">;

  readonly readyPromise: Promise<[void, void, void, void, void, void]>;

  public studentSubmissions: Map<string, Database["public"]["Views"]["active_submissions_for_class"]["Row"][]> =
    new Map();

  private _client: SupabaseClient<Database>;
  private _assignments?: Assignment[];
  private _isInstructorOrGrader: boolean;
  /** Full prefix string prepended to every column render expression (from gradebooks.expression_prefix). */
  private _expression_prefix: string = "";
  private _cachedGradingPolicyRaw: Json | null | undefined = undefined;
  private _cachedGradingPolicy: GradebookGradingPolicyV1 | null = null;
  private _cachedGradingPolicyLabelKey: string = "";
  readonly gradebook_id: number;
  readonly class_id: number;

  private _unsubscribes: (() => void)[] = [];
  private _classRealTimeController: ClassRealTimeController;
  // One MathJS instance for all renderers + dependency parsing (was: create(all) per column)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _sharedMath: any = null;

  public constructor(
    isInstructorOrGrader: boolean,
    class_id: number,
    gradebook_id: number,
    classRealTimeController: ClassRealTimeController,
    initialGradebookRecords?: GradebookRecordsForStudent[] | null
  ) {
    const client = createClient();
    this._client = client;
    this._isInstructorOrGrader = isInstructorOrGrader;
    this.gradebook_id = gradebook_id;
    this.class_id = class_id;
    this._classRealTimeController = classRealTimeController;
    this.gradebook_row = new TableController({
      client,
      table: "gradebooks",
      query: client.from("gradebooks").select("*").eq("id", gradebook_id),
      classRealTimeController,
      enableAutoRefetch: true
    });
    this.gradebook_columns = new TableController({
      client,
      table: "gradebook_columns",
      query: client.from("gradebook_columns").select("*").eq("gradebook_id", gradebook_id),
      classRealTimeController
    });
    this.gradebook_column_groups = new TableController({
      client,
      table: "gradebook_column_groups",
      query: client.from("gradebook_column_groups").select("*").eq("gradebook_id", gradebook_id),
      classRealTimeController
    });
    this.gradebook_topics = new TableController({
      client,
      table: "gradebook_topics",
      query: client.from("gradebook_topics").select("*").eq("gradebook_id", gradebook_id),
      classRealTimeController
    });
    // A student only receives a group row once one of its columns is visible to them (RLS), and
    // gets an id-only broadcast for it. A column arriving with a group id we don't hold means the
    // group just became visible (or was created): fetch it.
    const { unsubscribe: missingGroupUnsubscribe } = this.gradebook_columns.list((cols) => {
      this._refetchMissing(
        this.gradebook_column_groups,
        cols.map((c) => c.group_id)
      );
      this._refetchMissing(
        this.gradebook_topics,
        cols.map((c) => c.topic_id)
      );
    });
    this._unsubscribes.push(missingGroupUnsubscribe);

    const { unsubscribe: gradebookRowUnsubscribe } = this.gradebook_row.list(() => {
      // Prefix lives on gradebooks.expression_prefix; recompute renderers when the row updates.
      this.syncCellRenderersFromColumns(this.gradebook_columns.rows);
    });
    this._unsubscribes.push(gradebookRowUnsubscribe);

    const { unsubscribe: updateRendererUnsubscribe, data: gradebookColumns } = this.gradebook_columns.list((data) => {
      this.syncCellRenderersFromColumns(data);
    });
    this._unsubscribes.push(updateRendererUnsubscribe);
    this.syncCellRenderersFromColumns(gradebookColumns);

    this.table = new GradebookCellController(class_id, classRealTimeController, client, initialGradebookRecords);

    this.assignments_table = new TableController({
      client,
      table: "assignments",
      query: client.from("assignments").select("*").eq("class_id", class_id),
      classRealTimeController
    });

    this.readyPromise = Promise.all([
      this.gradebook_row.readyPromise,
      this.gradebook_columns.readyPromise,
      this.gradebook_column_groups.readyPromise,
      this.gradebook_topics.readyPromise,
      this.table.readyPromise,
      this.assignments_table.readyPromise
    ]);

    // Set up refetch status tracking
    this._setupRefetchTracking();
  }

  private _requestedIds = new Map<string, Set<number>>();

  /** Fetch rows that columns reference but this controller doesn't hold (a group or topic that just became visible). */
  private _refetchMissing(
    controller: TableController<"gradebook_column_groups"> | TableController<"gradebook_topics">,
    referencedIds: (number | null)[]
  ) {
    if (!controller) return;
    const requested = this._requestedIds.get(controller.table) ?? new Set<number>();
    this._requestedIds.set(controller.table, requested);
    const known = new Set(controller.rows.map((r) => r.id));
    const missing = [
      ...new Set(referencedIds.filter((id): id is number => id != null && !known.has(id) && !requested.has(id)))
    ];
    if (missing.length === 0) return;
    missing.forEach((id) => requested.add(id));
    void controller.readyPromise
      .then(() => {
        const stillMissing = missing.filter((id) => !controller.rows.some((r) => r.id === id));
        if (stillMissing.length > 0) return controller.refetchByIds(stillMissing);
      })
      .catch(() => {
        // Not visible to this user yet; a later column change retries.
      })
      .finally(() => missing.forEach((id) => requested.delete(id)));
  }

  private fullRenderExpressionForColumn(column: GradebookColumn): string {
    return this._expression_prefix + "\n" + (column.render_expression ?? "round(score, 2)");
  }

  private _hydrateExpressionPrefixFromGradebookRows(
    rows: PossiblyTentativeResult<Database["public"]["Tables"]["gradebooks"]["Row"]>[]
  ) {
    const row = rows.find((r) => r.id === this.gradebook_id) ?? rows[0];
    this._expression_prefix = row?.expression_prefix ?? "";
  }

  private _ensureGradingPolicyCache(): {
    policy: GradebookGradingPolicyV1 | null;
    labelKey: string;
  } {
    const raw = this.gradingPolicyRaw;
    if (raw !== this._cachedGradingPolicyRaw) {
      this._cachedGradingPolicyRaw = raw;
      if (raw === null || raw === undefined) {
        this._cachedGradingPolicy = null;
        this._cachedGradingPolicyLabelKey = "";
      } else {
        const parsed = parseGradingPolicy(raw);
        this._cachedGradingPolicy = parsed.ok ? parsed.value : null;
        this._cachedGradingPolicyLabelKey =
          parsed.ok && parsed.value
            ? JSON.stringify({
                tiers: parsed.value.tiers.map((t) => t.grade),
                fallback_grade: parsed.value.fallback_grade ?? null
              })
            : "";
      }
    }
    return {
      policy: this._cachedGradingPolicy,
      labelKey: this._cachedGradingPolicyLabelKey
    };
  }

  private _gradingPolicyLabelKey(): string {
    return this._ensureGradingPolicyCache().labelKey;
  }

  private syncCellRenderersFromColumns(columns: GradebookColumn[]) {
    this._hydrateExpressionPrefixFromGradebookRows(this.gradebook_row.rows);
    this._cachedGradingPolicyRaw = undefined;
    const policyLabelKey = this._gradingPolicyLabelKey();
    const idSet = new Set(columns.map((c) => c.id));
    for (const id of this.cellRenderersByColumnId.keys()) {
      if (!idSet.has(id)) {
        this.cellRenderersByColumnId.delete(id);
        this.cellRendererSourceKeysByColumnId.delete(id);
      }
    }
    for (const col of columns) {
      const sourceKey = `${this.fullRenderExpressionForColumn(col)}\0${policyLabelKey}`;
      if (this.cellRendererSourceKeysByColumnId.get(col.id) !== sourceKey) {
        this.cellRendererSourceKeysByColumnId.set(col.id, sourceKey);
        this.cellRenderersByColumnId.set(col.id, this.createRendererForColumn(col));
      }
    }
  }

  private _setupRefetchTracking() {
    // Track refetch status for tables (GradebookCellController doesn't expose refetch status)
    const tables = [this.gradebook_row, this.gradebook_columns, this.assignments_table];

    tables.forEach((table) => {
      const unsubscribe = table.subscribeToRefetchStatus(() => {
        this._updateRefetchStatus();
      });
      this._tableRefetchUnsubscribes.push(unsubscribe);
    });
  }

  private _updateRefetchStatus() {
    // Check if any table is currently refetching
    const isAnyRefetching =
      this.gradebook_row.isRefetching || this.gradebook_columns.isRefetching || this.assignments_table.isRefetching;

    if (this._isAnyTableRefetching !== isAnyRefetching) {
      this._isAnyTableRefetching = isAnyRefetching;
      this._refetchStatusListeners.forEach((listener) => listener(isAnyRefetching));
    }
  }

  public get assignmentReleaseSummary(): AssignmentRoundReleaseSummary | null {
    return this._assignmentReleaseSummary;
  }

  /**
   * Listen for changes to the per-assignment release counts. The first listener starts loading
   * them (staff only), and they are refetched a few seconds after reviews change or gradebook rows
   * are recalculated, which is what releasing a grading review does. The last listener stops it.
   */
  public subscribeToAssignmentReleaseSummary(listener: () => void): () => void {
    this._assignmentReleaseListeners.add(listener);
    if (this._assignmentReleaseListeners.size === 1) {
      this._startAssignmentReleaseSummary();
    }
    return () => {
      this._assignmentReleaseListeners.delete(listener);
      if (this._assignmentReleaseListeners.size === 0) {
        this._stopAssignmentReleaseSummary();
      }
    };
  }

  private _startAssignmentReleaseSummary() {
    if (!this._isInstructorOrGrader) return;
    void this._fetchAssignmentReleaseSummary();
    const schedule = () => this._assignmentReleaseRefresh.schedule();
    this._assignmentReleaseUnsubscribes = ASSIGNMENT_RELEASE_SUMMARY_REFRESH_TABLES.map((table) =>
      this._classRealTimeController.subscribeToTable(table, schedule)
    );
  }

  private _stopAssignmentReleaseSummary() {
    this._assignmentReleaseUnsubscribes.forEach((unsubscribe) => unsubscribe());
    this._assignmentReleaseUnsubscribes = [];
    this._assignmentReleaseRefresh.cancel();
    // A response still in flight is dropped.
    this._assignmentReleaseFetchSeq++;
  }

  private async _fetchAssignmentReleaseSummary() {
    const seq = ++this._assignmentReleaseFetchSeq;
    const { data, error } = await createClient().rpc("gradebook_assignment_release_summary", {
      p_class_id: this.class_id
    });
    if (seq !== this._assignmentReleaseFetchSeq) return;
    if (error) {
      // Keep the last good summary; the header falls back to its generic note while it is null.
      Sentry.captureException(error);
      return;
    }
    const summary = new Map<number, Map<string, AssignmentReleaseCounts>>();
    for (const row of data ?? []) {
      const byRound = summary.get(row.assignment_id) ?? new Map<string, AssignmentReleaseCounts>();
      byRound.set(row.review_round, { graded: row.graded_count, released: row.released_count });
      summary.set(row.assignment_id, byRound);
    }
    this._assignmentReleaseSummary = summary;
    this._assignmentReleaseListeners.forEach((listener) => listener());
  }

  close() {
    this._stopAssignmentReleaseSummary();
    this._assignmentReleaseListeners.clear();
    this.gradebook_row.close();
    this.gradebook_columns.close();
    this.gradebook_column_groups.close();
    this.gradebook_topics.close();
    this.table.close();
    this.assignments_table.close();
    this._unsubscribes.forEach((unsubscribe) => unsubscribe());
    this._unsubscribes = [];

    // Clean up refetch subscriptions
    this._tableRefetchUnsubscribes.forEach((unsubscribe) => unsubscribe());
    this._tableRefetchUnsubscribes = [];
    this._refetchStatusListeners = [];

    // Close all student controllers
    this.studentGradebookControllers.forEach((controller) => {
      controller.close();
    });
    this.studentGradebookControllers.clear();
  }

  public get assignments() {
    if (!this._assignments) throw new Error("Assignments not loaded");
    return this._assignments;
  }

  public set assignments(assignments: Assignment[]) {
    this._assignments = assignments;
  }

  /** Expression prefix from `gradebooks.expression_prefix`, prepended to every column's render expression. */
  public get expressionPrefix() {
    return this._expression_prefix;
  }

  /** `gradebooks.grading_policy` as stored (unparsed); see `useGradebookGradingPolicy`. */
  public get gradingPolicyRaw(): Json | null {
    const rows = this.gradebook_row.rows;
    return (rows.find((r) => r.id === this.gradebook_id) ?? rows[0])?.grading_policy ?? null;
  }

  /** Parsed `gradebooks.grading_policy`, or null when unset or invalid. */
  public get gradingPolicy(): GradebookGradingPolicyV1 | null {
    return this._ensureGradingPolicyCache().policy;
  }

  /**
   * Replace `gradebooks.grading_policy` (null clears it). The policy is validated first, so an
   * invalid ladder never reaches the database. Writing needs manage_gradebook: RLS refuses
   * everyone else, and the refusal comes back as an error.
   */
  public async updateGradingPolicy(policy: GradebookGradingPolicyV1 | null): Promise<void> {
    const parsed = parseGradingPolicy(policy);
    if (!parsed.ok) throw new Error(`Invalid grading policy: ${parsed.error}`);
    const nextPolicy = parsed.value;
    // Validate and refresh stored dependencies for any column calling `grading_policy(...)`
    // directly or through a reachable expression_prefix helper so changing or clearing the
    // policy cannot introduce a cycle or leave stale DB deps.
    const math = this._getSharedMath();
    const policyExprCols = this.gradebook_columns.rows.filter(
      (c) =>
        c.score_expression &&
        expressionUsesGradingPolicy({
          parse: (source) => math.parse(source),
          expr: c.score_expression,
          expressionPrefix: this._expression_prefix
        })
    );
    const depUpdates: Array<{ id: number; dependencies: Json }> = [];
    for (const col of policyExprCols) {
      let extracted: Record<string, number[]> | null;
      try {
        extracted = this.extractAndValidateDependencies(col.score_expression!, col.id, undefined, nextPolicy);
      } catch (err) {
        const msg = getUserFacingErrorMessage(err);
        throw new Error(`Grading policy conflicts with column "${col.slug}": ${msg}`);
      }
      const nextDeps = (extracted ?? {}) as Json;
      if (JSON.stringify(nextDeps) !== JSON.stringify(col.dependencies ?? {})) {
        depUpdates.push({ id: col.id, dependencies: nextDeps });
      }
    }
    const { error } = await this._client.rpc("gradebook_update_policy_with_dependencies", {
      p_gradebook_id: this.gradebook_id,
      p_grading_policy: (nextPolicy ?? null) as Json,
      p_column_dependencies: depUpdates.map((u) => ({ id: u.id, dependencies: u.dependencies })) as unknown as Json
    });
    if (error) {
      throw new Error(getUserFacingErrorMessage(error));
    }
    // The database transaction has already committed; keep post-commit refresh failures separate
    // from save failures (e.g. if the controller closes while the RPC is in flight).
    try {
      await Promise.all([
        this.gradebook_row.refetchByIds([this.gradebook_id]),
        depUpdates.length > 0 ? this.gradebook_columns.refetchByIds(depUpdates.map((u) => u.id)) : Promise.resolve()
      ]);
      this.syncCellRenderersFromColumns(this.gradebook_columns.rows);
    } catch {
      // Server save succeeded; realtime or next load will resync local cache.
    }
  }

  // Removed old subscription methods - use TableController directly

  // Subscribe to a specific student/column pair using the new controller
  subscribeStudentColumnPair(
    student_id: string,
    column_id: number,
    cb: (item: GradebookColumnStudent | undefined) => void,
    preferPrivate: boolean = this._isInstructorOrGrader // If true, prefer private records, otherwise prefer non-private
  ) {
    const mapEntryToRow = (studentData: GradebookRecordsForStudent | undefined) => {
      if (!studentData) {
        cb(undefined);
        return;
      }
      const entry = pickGradebookEntryForCaller(studentData.entries, column_id, preferPrivate);
      if (entry) {
        cb({
          id: entry.gcs_id,
          created_at: "",
          updated_at: "",
          class_id: this.class_id,
          gradebook_column_id: entry.gc_id,
          gradebook_id: this.gradebook_id,
          is_droppable: entry.is_droppable,
          is_excused: entry.is_excused,
          is_missing: entry.is_missing,
          released: entry.released,
          score: entry.score,
          score_override: entry.score_override,
          score_override_note: entry.score_override_note,
          student_id: student_id,
          is_recalculating: entry.is_recalculating,
          is_private: entry.is_private,
          incomplete_values: entry.incomplete_values
        });
      } else {
        cb(undefined);
      }
    };
    return this.table.subscribeToCellPair(student_id, column_id, preferPrivate, mapEntryToRow);
  }

  // Get all students for a specific column using the new controller
  getStudentsForColumn(column_id: number): GradebookColumnStudent[] {
    const students: GradebookColumnStudent[] = [];

    // Iterate through all students in the new controller
    for (const studentData of this.table.data) {
      const entry = pickGradebookEntryForCaller(studentData.entries, column_id, this._isInstructorOrGrader);
      if (entry) {
        // Convert to GradebookColumnStudent format for backward compatibility
        const gradebookColumnStudent: GradebookColumnStudent = {
          id: entry.gcs_id,
          created_at: "", // Not available in new format
          updated_at: "", // Not available in new format
          class_id: this.class_id,
          gradebook_column_id: entry.gc_id,
          gradebook_id: this.gradebook_id,
          is_droppable: entry.is_droppable,
          is_excused: entry.is_excused,
          is_missing: entry.is_missing,
          released: entry.released,
          score: entry.score,
          score_override: entry.score_override,
          score_override_note: entry.score_override_note,
          student_id: studentData.private_profile_id,
          is_recalculating: entry.is_recalculating,
          is_private: entry.is_private,
          incomplete_values: entry.incomplete_values
        };
        students.push(gradebookColumnStudent);
      }
    }
    return students;
  }

  // Subscribe to all students for a specific column
  subscribeStudentsForColumn(column_id: number, cb: (items: GradebookColumnStudent[]) => void) {
    // Get initial value
    const initialStudents = this.getStudentsForColumn(column_id);
    cb(initialStudents);

    // Subscribe to changes in the table data
    return this.table.subscribeToData(() => {
      const updatedStudents = this.getStudentsForColumn(column_id);
      cb(updatedStudents);
    });
  }

  // Get all columns for a specific student using the new controller
  getColumnsForStudent(student_id: string): GradebookColumnStudent[] {
    const studentData = this.table.getStudentData(student_id);
    if (!studentData) {
      return [];
    }

    const columns: GradebookColumnStudent[] = [];
    for (const entry of filterGradebookEntriesForCaller(studentData.entries, this._isInstructorOrGrader)) {
      // Convert to GradebookColumnStudent format for backward compatibility
      const gradebookColumnStudent: GradebookColumnStudent = {
        id: entry.gcs_id,
        created_at: "", // Not available in new format
        updated_at: "", // Not available in new format
        class_id: this.class_id,
        gradebook_column_id: entry.gc_id,
        gradebook_id: this.gradebook_id,
        is_droppable: entry.is_droppable,
        is_excused: entry.is_excused,
        is_missing: entry.is_missing,
        released: entry.released,
        score: entry.score,
        score_override: entry.score_override,
        score_override_note: entry.score_override_note,
        student_id: student_id,
        is_recalculating: entry.is_recalculating,
        is_private: entry.is_private,
        incomplete_values: entry.incomplete_values
      };
      columns.push(gradebookColumnStudent);
    }
    return columns;
  }

  // Subscribe to all columns for a specific student
  subscribeColumnsForStudent(student_id: string, cb: (items: GradebookColumnStudent[]) => void) {
    // Get initial value
    const initialColumns = this.getColumnsForStudent(student_id);
    cb(initialColumns);

    // Subscribe to changes for this specific student
    return this.table.subscribeToStudent(student_id, () => {
      const updatedColumns = this.getColumnsForStudent(student_id);
      cb(updatedColumns);
    });
  }

  getGradebookColumn(id: number) {
    return this.gradebook_columns.rows.find((col) => col.id === id);
  }

  getGradebookColumnStudent(column_id: number, student_id: string): GradebookColumnStudent | undefined {
    const studentData = this.table.getStudentData(student_id);
    if (!studentData) {
      return undefined;
    }

    const entry = pickGradebookEntryForCaller(studentData.entries, column_id, this._isInstructorOrGrader);
    if (!entry) {
      return undefined;
    }

    // Convert to GradebookColumnStudent format for backward compatibility
    return {
      id: entry.gcs_id,
      created_at: "", // Not available in new format
      updated_at: "", // Not available in new format
      class_id: this.class_id,
      gradebook_column_id: entry.gc_id,
      gradebook_id: this.gradebook_id,
      is_droppable: entry.is_droppable,
      is_excused: entry.is_excused,
      is_missing: entry.is_missing,
      released: entry.released,
      score: entry.score,
      score_override: entry.score_override,
      score_override_note: entry.score_override_note,
      student_id: student_id,
      is_recalculating: entry.is_recalculating,
      is_private: entry.is_private,
      incomplete_values: entry.incomplete_values
    };
  }

  public getRendererForColumn(column_id: number) {
    const ret = this.cellRenderersByColumnId.get(column_id);
    if (!ret) {
      throw new Error(`No renderer found for column ${column_id}`);
    }
    return ret;
  }

  private _getSharedMath() {
    if (!this._sharedMath) {
      const { create, all } = getMathJS();
      const math = create(all);
      const securityFunctions = ["import", "createUnit", "reviver", "resolve"];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const imports: Record<string, (...args: any[]) => any> = {};
      const letterBreakpoints = [
        { score: 93, letter: "A" },
        { score: 90, letter: "A-" },
        { score: 87, letter: "B+" },
        { score: 83, letter: "B" },
        { score: 80, letter: "B-" },
        { score: 77, letter: "C+" },
        { score: 73, letter: "C" },
        { score: 70, letter: "C-" },
        { score: 67, letter: "D+" },
        { score: 63, letter: "D" },
        { score: 60, letter: "D-" },
        { score: 0, letter: "F" }
      ];
      imports["letter"] = (score: number | undefined, max_score: number | undefined) => {
        if (score === undefined) return "(N/A)";
        const normalizedScore = 100 * (score / (max_score ?? 100));
        const letter = letterBreakpoints.find((b) => normalizedScore >= b.score);
        return letter ? letter.letter : "F";
      };
      imports["customLabel"] = (value: number | undefined, breakpoints: Matrix<unknown>) => {
        if (value === undefined) return "(N/A)";
        const breakpointsArray = breakpoints.toArray();
        for (const [score, letter] of breakpointsArray as [number, string][]) {
          if (value >= score) {
            return letter;
          }
        }
        return "Error";
      };
      imports["grading_policy_label"] = (score: number | undefined) => {
        if (score === undefined) return "(N/A)";
        return policyNumericRankToGrade(this.gradingPolicy, score);
      };
      const checkBreakpoints = [
        { score: 90, mark: "✔️+" },
        { score: 80, mark: "✔️" },
        { score: 70, mark: "✔️-" },
        { score: 0, mark: "❌" }
      ];
      imports["checkOrX"] = (score: number | undefined, max_score: number | undefined) => {
        if (score === undefined) return "(N/A)";
        const normalizedScore = 100 * (score / (max_score ?? 1));
        return normalizedScore > 0 ? "✔️" : "❌";
      };
      imports["check"] = (score: number | undefined, max_score: number | undefined) => {
        if (score === undefined) return "(N/A)";
        const normalizedScore = 100 * (score / (max_score ?? 100));
        const check = checkBreakpoints.find((b) => normalizedScore >= b.score);
        return check ? check.mark : "❌";
      };
      for (const functionName of securityFunctions) {
        imports[functionName] = () => {
          throw new Error(`${functionName} is not allowed`);
        };
      }
      math.import(imports, { override: true });
      this._sharedMath = math;
    }
    return this._sharedMath;
  }

  /**
   * The (assignment, review round) pairs the score expressions of `columnIds` read; see
   * assignmentRoundsReadByColumns. Pass `assignments` from a subscription to assignments_table so
   * the result follows the assignments as they load and change.
   */
  public assignmentRoundsReadBy(
    columnIds: readonly number[],
    assignments: readonly ExpressionDependencyCandidate[] = this.assignments_table.rows
  ): { assignment_id: number; round: string | null }[] {
    const math = this._getSharedMath();
    return assignmentRoundsReadByColumns({
      parse: (source) => math.parse(source),
      columnIds,
      columns: this.gradebook_columns.rows,
      assignments,
      expressionPrefix: this._expression_prefix
    });
  }

  public extractAndValidateDependencies(
    expr: string,
    column_id: number,
    expressionPrefix?: string,
    policyOverride?: GradebookGradingPolicyV1 | null
  ) {
    const math = this._getSharedMath();
    return extractAndValidateExpressionDependencies({
      parse: (source) => math.parse(source),
      expr,
      columnId: column_id,
      columns: this.gradebook_columns.rows,
      assignments: this._assignments || [],
      expressionPrefix: expressionPrefix ?? this._expression_prefix,
      policy: policyOverride !== undefined ? policyOverride : this.gradingPolicy,
      topics: this.gradebook_topics.rows
    });
  }

  createRendererForColumn(column: GradebookColumn): (cell: RendererParams) => React.ReactNode {
    const math = this._getSharedMath();
    try {
      const theRenderExpression = this.fullRenderExpressionForColumn(column);
      const expr = math.parse(theRenderExpression);
      const compiled = expr.compile();
      const cache = new Map<string, string>();
      let cachedPolicyKey = this._gradingPolicyLabelKey();
      const Renderer = (cell: RendererParams) => {
        try {
          if (cell.is_missing) {
            return "Missing";
          }
          if ((cell.score_override ?? cell.score) === null || (cell.score_override ?? cell.score) === undefined) {
            return "-";
          }
          const policyKey = this._gradingPolicyLabelKey();
          if (policyKey !== cachedPolicyKey) {
            cache.clear();
            cachedPolicyKey = policyKey;
          }
          const key = JSON.stringify(cell);
          if (cache.has(key)) {
            return cache.get(key)!;
          }
          const ret = compiled.evaluate({
            score: cell.score_override ?? cell.score,
            max_score: cell.max_score
          });
          let renderedVal: string;
          if (typeof ret === "object" && "entries" in ret) {
            //Return just the last result
            renderedVal = ret.entries[ret.entries.length - 1];
          } else {
            renderedVal = ret;
          }
          cache.set(key, renderedVal);
          return renderedVal;
        } catch {
          return "Expression evaluation error";
        }
      };
      return Renderer;
    } catch {
      return () => {
        return "Expression parse error";
      };
    }
  }

  getStudentGradebookController(student_id: string) {
    if (!this.studentGradebookControllers.has(student_id)) {
      this.studentGradebookControllers.set(
        student_id,
        new StudentGradebookController(this.gradebook_columns, this.table, student_id, this._isInstructorOrGrader)
      );
    }
    return this.studentGradebookControllers.get(student_id)!;
  }

  // Removed get gradebook() method - use new GradebookCellController data directly instead
  get isReady() {
    return this.gradebook_row.ready && this.gradebook_columns.ready && this.table.ready && this.assignments_table.ready;
  }

  get isAnyTableRefetching() {
    return this._isAnyTableRefetching;
  }

  /**
   * Subscribe to refetch status changes across all tables
   * @param listener Callback that receives the current refetch status
   * @returns Unsubscribe function
   */
  subscribeToRefetchStatus(listener: (isRefetching: boolean) => void) {
    this._refetchStatusListeners.push(listener);
    // Immediately call with current status
    listener(this._isAnyTableRefetching);
    return () => {
      this._refetchStatusListeners = this._refetchStatusListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Update a gradebook cell entry (backward compatibility method)
   */
  async updateGradebookColumnStudent(
    gcs_id: number,
    updates: Partial<{
      score: number | null;
      score_override: number | null;
      is_missing: boolean;
      is_excused: boolean;
      is_droppable: boolean;
      score_override_note: string | null;
      is_recalculating: boolean;
      incomplete_values: Json;
    }>
  ): Promise<void> {
    return this.table.updateGradebookEntry(gcs_id, updates);
  }
  async exportGradebook(
    courseController: CourseController,
    options?: { useRenderExpressions?: boolean; includePolicySummary?: boolean }
  ) {
    const useRenderExpressions = options?.useRenderExpressions ?? false;
    const includePolicySummary = Boolean(options?.includePolicySummary);
    // Staff pages get no SSR prefetch, and the gradebook table loads class sections through its own
    // query, so these controllers can be created by this very call. Reading list() before they are
    // ready returns no rows, which exported an empty section for every student (#1465).
    await Promise.all([
      courseController.userRolesWithProfiles.readyPromise,
      courseController.profiles.readyPromise,
      courseController.classSections.readyPromise,
      courseController.labSections.readyPromise,
      courseController.tags.readyPromise
    ]);
    const roster = courseController.getRosterWithUserInfo().data;
    const columns = [...this.gradebook_columns.rows];
    columns.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

    const classSectionNames = new Map(courseController.classSections.list().data.map((s) => [s.id, s.name]));
    const labSectionNames = new Map(courseController.labSections.list().data.map((s) => [s.id, s.name]));
    const tagNamesByProfile = new Map<string, string[]>();
    for (const tag of courseController.tags.list().data) {
      const names = tagNamesByProfile.get(tag.profile_id) ?? [];
      names.push(tag.name);
      tagNamesByProfile.set(tag.profile_id, names);
    }

    const activePolicy = includePolicySummary ? this.gradingPolicy : null;
    const topics = activePolicy ? this.gradebook_topics.rows : [];
    const compiledPolicy = activePolicy
      ? compileGradingPolicy(
          activePolicy,
          columns.map((c) => ({
            id: c.id,
            slug: c.slug,
            name: c.name,
            max_score: c.max_score,
            is_locked: c.is_locked,
            closes_at: c.closes_at,
            optional_for_completeness: c.optional_for_completeness,
            topic_id: c.topic_id,
            attempt_number: c.attempt_number,
            scale: c.scale
          })),
          undefined,
          topics
        )
      : null;
    const exportNow = new Date();

    const result = [];
    result.push([
      "Name",
      "Email",
      "SID",
      "Class Section",
      "Lab Section",
      "Tags",
      ...columns.map((col) => col.name),
      ...(compiledPolicy ? ["Policy Earned", "Policy Highest Reachable", "Policy Without Bonuses", "Policy Flags"] : [])
    ]);
    roster.forEach((student) => {
      if (student.disabled) return; //Skip dropped students
      const studentGradebookController = this.getStudentGradebookController(student.private_profile_id);
      const userProfile = courseController.profiles.getById(student.private_profile_id);

      const classSectionName =
        student.class_section_id != null ? (classSectionNames.get(student.class_section_id) ?? "") : "";
      const labSectionName = student.lab_section_id != null ? (labSectionNames.get(student.lab_section_id) ?? "") : "";
      const tagNames = (tagNamesByProfile.get(student.private_profile_id) ?? []).join(" ");

      const gradesForStudent = columns.map((col) => {
        const gradebookEntry = studentGradebookController.getGradesForStudent(col.id);
        if (!useRenderExpressions || !col.render_expression || !gradebookEntry) {
          return getScore(gradebookEntry);
        }
        const rendered = this.getRendererForColumn(col.id)({
          ...gradebookEntry,
          max_score: col.max_score
        });
        if (typeof rendered === "number" || typeof rendered === "string") {
          return rendered;
        }
        if (rendered === null || rendered === undefined) {
          return "";
        }
        return String(rendered);
      });

      const policyCols: string[] = [];
      if (compiledPolicy) {
        const studentVals: Record<
          string,
          { score: number | null; score_override?: number | null; is_missing?: boolean; is_excused?: boolean }
        > = {};
        for (const col of columns) {
          const entry = studentGradebookController.getGradesForStudent(col.id);
          if (entry) {
            studentVals[col.slug] = {
              score: entry.score_override ?? entry.score ?? null,
              score_override: entry.score_override ?? null,
              is_missing: Boolean(entry.is_missing),
              is_excused: Boolean(entry.is_excused)
            };
          }
        }
        const ev = compiledPolicy(studentVals, { now: exportNow, topics });
        const flags: string[] = [];
        if (ev.triageFlags.topUnreachable) flags.push("top_unreachable");
        if (ev.triageFlags.bonusDependent) flags.push("bonus_dependent");
        if (ev.triageFlags.capped) flags.push("capped");
        if (ev.triageFlags.bonusMissed) flags.push("bonus_missed");
        if (ev.triageFlags.hasMissingClosed) flags.push("missing_work");
        if (ev.triageFlags.rescueEligible) flags.push("rescue_eligible");
        if (ev.triageFlags.hasUnmet) flags.push("has_unmet");
        if (ev.triageFlags.needsFollowup) flags.push("needs_followup");
        if (ev.triageFlags.hasIndeterminate) flags.push("indeterminate");
        policyCols.push(ev.earnedGrade, ev.headlineGrade, ev.baseHeadlineGrade, flags.join("; "));
      }

      const row = [
        userProfile.data.name ?? "Unknown",
        student.users.email ?? "Unknown",
        student.users.sis_user_id,
        classSectionName,
        labSectionName,
        tagNames,
        ...gradesForStudent,
        ...policyCols
      ];
      result.push(row);
    });

    return result;
  }
  get columns() {
    if (this._isInstructorOrGrader) {
      return this.gradebook_columns.rows;
    }
    return filterGradebookColumnsForStudentView(this.gradebook_columns.rows);
  }

  get isInstructorOrGrader() {
    return this._isInstructorOrGrader;
  }

  get studentDetailView() {
    return this._studentDetailView;
  }

  setStudentDetailView(view: string | null) {
    this._studentDetailView = view;
    this.studentDetailViewSubscribers.forEach((cb) => cb(view));
  }

  subscribeStudentDetailView(cb: (view: string | null) => void) {
    this.studentDetailViewSubscribers.push(cb);
    return () => {
      this.studentDetailViewSubscribers = this.studentDetailViewSubscribers.filter((fn) => fn !== cb);
    };
  }
}

// --- Context ---
type GradebookContextType = {
  gradebookController: GradebookController;
  /** Bumps when `studentSubmissions` is replaced so consumers re-render (controller reference is stable). */
  studentSubmissionsEpoch: number;
};
const GradebookContext = createContext<GradebookContextType | null>(null);
export function useGradebookController() {
  const ctx = useContext(GradebookContext);
  if (!ctx) throw new Error("useGradebookController must be used within GradebookProvider");
  return ctx.gradebookController;
}

function LoadingScreen() {
  return (
    <LoadingRegion label="Loading gradebook…">
      <Box w="100vh" h="100vh">
        <Spinner size="xl" />
      </Box>
    </LoadingRegion>
  );
}

// --- Provider ---
export function GradebookProvider({
  children,
  initialGradebookRecords
}: {
  children: React.ReactNode;
  /** Optional SSR/hydration seed for staff gradebook grid (skipped for students). */
  initialGradebookRecords?: GradebookRecordsForStudent[] | null;
}) {
  const { role: classRole } = useClassProfiles();
  const course = classRole.classes;
  const courseController = useCourseController();
  const gradebook_id = course.gradebook_id;
  const class_id = course.id;
  const isInstructorOrGrader = classRole.role === "instructor" || classRole.role === "grader";
  const controller = useRef<GradebookController | null>(null);
  const [ready, setReady] = useState(false);
  const [mathjsLoaded, setMathjsLoaded] = useState(false);
  const [mathjsError, setMathjsError] = useState<Error | null>(null);
  /** Increments each time `controller.current` is assigned a new `GradebookController` (avoids stale context when a boolean dep fails to change). */
  const [controllerGeneration, setControllerGeneration] = useState(0);
  const [studentSubmissionsEpoch, setStudentSubmissionsEpoch] = useState(0);
  // The raw error, wrapped so a rejection with a falsy value still shows. The message is built where
  // it is shown, with the viewer's role.
  const [submissionsLoadError, setSubmissionsLoadError] = useState<{ error: unknown } | null>(null);
  const errorRole = useViewerErrorRole();
  const [submissionsFetchNonce, setSubmissionsFetchNonce] = useState(0);
  const onStudentSubmissionsHydrated = useCallback(() => {
    setStudentSubmissionsEpoch((e) => e + 1);
  }, []);
  const retrySubmissionsFetch = useCallback(() => {
    setSubmissionsLoadError(null);
    setSubmissionsFetchNonce((n) => n + 1);
  }, []);

  // Load MathJS first, then create controller
  useEffect(() => {
    let cancelled = false;
    loadMathJS()
      .then((cache) => {
        if (!cancelled && cache) {
          // Only set loaded if MathJS cache is actually populated
          setMathjsLoaded(true);
          setMathjsError(null);
        }
      })
      .catch((error) => {
        console.error("Failed to load MathJS:", error);
        Sentry.captureException(error);
        if (!cancelled) {
          setMathjsError(error as Error);
          // Don't set mathjsLoaded to true on error - this will prevent controller creation
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (controller.current) {
        controller.current.close();
        controller.current = null;
      }
    };
  }, []);

  // Create controller after MathJS is loaded and verified
  useEffect(() => {
    if (!mathjsLoaded || !gradebook_id || isNaN(Number(gradebook_id))) return;

    // Double-check that MathJS cache is actually populated before creating controller
    if (!mathjsCache) {
      console.error("MathJS cache is not populated despite mathjsLoaded being true");
      return;
    }

    // If controller exists but class_id, gradebook_id, or staff/student mode changed, recreate it
    if (
      controller.current &&
      (controller.current.class_id !== class_id ||
        controller.current.gradebook_id !== gradebook_id ||
        controller.current.isInstructorOrGrader !== isInstructorOrGrader)
    ) {
      controller.current.close();
      controller.current = null;
      setReady(false);
    }

    // Create controller if it doesn't exist
    if (controller.current === null) {
      controller.current = new GradebookController(
        isInstructorOrGrader,
        class_id,
        gradebook_id,
        courseController.classRealTimeController,
        isInstructorOrGrader ? (initialGradebookRecords ?? null) : null
      );
      setControllerGeneration((g) => g + 1);
    }
  }, [
    mathjsLoaded,
    class_id,
    gradebook_id,
    isInstructorOrGrader,
    courseController.classRealTimeController,
    initialGradebookRecords
  ]);

  const gradebookContextValue = useMemo((): GradebookContextType => {
    const c = controller.current;
    return {
      gradebookController: c as GradebookController,
      studentSubmissionsEpoch
    };
  }, [studentSubmissionsEpoch, controllerGeneration]);

  if (!gradebook_id || isNaN(Number(gradebook_id))) {
    return <Text>Error: Gradebook is not enabled for this course.</Text>;
  }

  // Show error if MathJS failed to load
  if (mathjsError) {
    return (
      <Box p={4}>
        <VStack gap={4}>
          <Heading size="md" color="red.500">
            Failed to Load Gradebook
          </Heading>
          <Text>MathJS library failed to load. This is required for gradebook calculations.</Text>
          <Text fontSize="sm" color="text.subtle">
            Error: {mathjsError.message}
          </Text>
          <Button
            onClick={() => {
              setMathjsError(null);
              setMathjsLoaded(false);
              // Retry loading MathJS
              loadMathJS()
                .then(() => {
                  if (mathjsCache) {
                    setMathjsLoaded(true);
                  }
                })
                .catch((error) => {
                  setMathjsError(error as Error);
                  Sentry.captureException(error);
                });
            }}
          >
            Retry
          </Button>
        </VStack>
      </Box>
    );
  }

  // Show loading screen while MathJS is loading or controller is not ready
  // Note: controllerGeneration toggles whenever a new GradebookController is installed (including replacements).
  if (!mathjsLoaded || !controller.current || controllerGeneration === 0) {
    return <LoadingScreen />;
  }

  return (
    <GradebookContext.Provider value={gradebookContextValue}>
      <GradebookControllerCreator
        class_id={class_id}
        setReady={setReady}
        controller={controller.current}
        onStudentSubmissionsHydrated={onStudentSubmissionsHydrated}
        submissionsFetchNonce={submissionsFetchNonce}
        onSubmissionsLoadError={setSubmissionsLoadError}
      />
      {submissionsLoadError ? (
        <Box p={4}>
          <VStack gap={4}>
            <Heading size="md" color="red.500">
              Failed to Load Submissions
            </Heading>
            <Text>Could not load submission data for the gradebook.</Text>
            <Text fontSize="sm" color="text.subtle">
              Error: {getUserFacingErrorMessage(submissionsLoadError.error, { role: errorRole })}
            </Text>
            <Button onClick={retrySubmissionsFetch}>Retry</Button>
          </VStack>
        </Box>
      ) : (
        <>
          {!ready && <LoadingScreen />}
          {ready && children}
        </>
      )}
    </GradebookContext.Provider>
  );
}

function GradebookControllerCreator({
  class_id,
  setReady,
  controller,
  onStudentSubmissionsHydrated,
  submissionsFetchNonce,
  onSubmissionsLoadError
}: {
  class_id: number;
  setReady: (ready: boolean) => void;
  controller: GradebookController;
  onStudentSubmissionsHydrated: () => void;
  submissionsFetchNonce: number;
  onSubmissionsLoadError: (error: { error: unknown } | null) => void;
}) {
  const [controllerIsReady, setControllerIsReady] = useState(controller.isReady);
  useEffect(() => {
    controller.readyPromise.then(() => {
      setControllerIsReady(true);
    });
  }, [controller]);
  //Fetch assignments, needed for calculating dependencies
  const { data: assignments, isLoading: assignmentsLoading } = useList<Assignment>({
    resource: "assignments",
    filters: [{ field: "class_id", operator: "eq", value: class_id }],
    pagination: { pageSize: 10000 },
    queryOptions: { enabled: !!class_id }
  });
  useEffect(() => {
    if (assignments && !assignmentsLoading) {
      controller.assignments = assignments.data;
    }
  }, [assignments, assignmentsLoading, controller]);

  /**
   * Load all `active_submissions_for_class` rows via the same multi-page strategy as {@link TableController}
   * (`fetchPostgrestAllPages`). We cannot use a TableController for this view: group submissions repeat
   * `submission_id` per member, and TableController coalesces rows by `id`.
   */
  const [submissionsLoading, setSubmissionsLoading] = useState(Boolean(class_id));
  useEffect(() => {
    if (!class_id) {
      setSubmissionsLoading(false);
      onSubmissionsLoadError(null);
      return;
    }
    let cancelled = false;
    setSubmissionsLoading(true);
    onSubmissionsLoadError(null);
    const supabase = createClient();

    (async () => {
      try {
        const combined = await fetchPostgrestAllPages<
          Database["public"]["Views"]["active_submissions_for_class"]["Row"]
        >(
          supabase.from("active_submissions_for_class").select("*").eq("class_id", class_id),
          [
            { column: "submission_id", ascending: true },
            { column: "student_private_profile_id", ascending: true }
          ],
          { isCancelled: () => cancelled }
        );
        if (cancelled) return;
        const next = new Map<string, Database["public"]["Views"]["active_submissions_for_class"]["Row"][]>();
        for (const submission of combined) {
          if (!submission.student_private_profile_id) continue;
          const sid = submission.student_private_profile_id;
          if (!next.has(sid)) next.set(sid, []);
          next.get(sid)!.push(submission);
        }
        controller.studentSubmissions = next;
        onStudentSubmissionsHydrated();
        setSubmissionsLoading(false);
      } catch (err) {
        if (!cancelled) {
          Sentry.captureException(err);
          onSubmissionsLoadError({ error: err });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [class_id, controller, onStudentSubmissionsHydrated, submissionsFetchNonce, onSubmissionsLoadError]);

  useEffect(() => {
    if (!submissionsLoading && controllerIsReady) {
      setReady(true);
    }
  }, [submissionsLoading, setReady, controllerIsReady]);
  return null;
}

export function useStudentDetailView() {
  const gradebookController = useGradebookController();
  const [view, setView] = useState<string | null>(gradebookController.studentDetailView);

  useEffect(() => {
    return gradebookController.subscribeStudentDetailView(setView);
  }, [gradebookController]);

  return {
    view,
    setView: (newView: string | null) => gradebookController.setStudentDetailView(newView)
  };
}

export function useGradebookRefetchStatus() {
  const gradebookController = useGradebookController();
  const [isRefetching, setIsRefetching] = useState(gradebookController.isAnyTableRefetching);

  useEffect(() => {
    return gradebookController.subscribeToRefetchStatus(setIsRefetching);
  }, [gradebookController]);

  return isRefetching;
}
