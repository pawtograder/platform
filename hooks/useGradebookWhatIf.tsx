import { LoadingRegion } from "@/components/ui/loading-region";
import { GradebookColumn, GradebookColumnStudent, GradebookColumnWithEntries } from "@/utils/supabase/DatabaseTypes";
import { all, create, FunctionNode, MathNode } from "mathjs";
import { minimatch } from "minimatch";
import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { GradebookController, useGradebookController } from "./useGradebook";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { createClient } from "@/utils/supabase/client";
import { CourseController, useCourseController } from "./useCourseController";
import { Spinner } from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import { toaster } from "@/components/ui/toaster";
import {
  assignmentRoundReleased,
  cellReleasedToStudent,
  dedupeIncompleteValues,
  isOptionalForCompleteness,
  pushMissingDependenciesToContext
} from "@/supabase/functions/gradebook-column-recalculate/expression/shared";
import {
  addCommonExpressionFunctions,
  COMMON_CONTEXT_FUNCTIONS,
  extractFinalScore
} from "@/supabase/functions/gradebook-column-recalculate/expression/commonMathFunctions";
import type { IncompleteValuesAdvice } from "@/supabase/functions/gradebook-column-recalculate/expression/shared";
import {
  evaluateGradingPolicy,
  isColumnClosed,
  policyGradeToNumericRank,
  type GradingPolicyStudentValue
} from "@/lib/gradebookGradingPolicy";
import {
  assignmentPublicScoresBySlug,
  expressionsCallFunction,
  whatIfCellInputs,
  type AssignmentPublicScoresBySlug
} from "@/lib/gradebookReleaseStatus";

const TRACE_WHAT_IF_CALCULATIONS = false;
const MAX_TIMEOUT_MS = 2_147_483_647;

export type ExpressionContext = {
  student_id: string;
  is_private_calculation: boolean;
  incomplete_values: IncompleteValuesAdvice | null;
  incomplete_values_policy: "assume_max" | "assume_zero" | "report_only";
  evaluateGradingPolicy?: (mode: string) => number | undefined;
  scope: Sentry.Scope;
  class_id: number;
};
//These functions should be called with a context object as the first argument
export const ContextFunctions = [
  ...COMMON_CONTEXT_FUNCTIONS,
  "gradebook_columns",
  "assignments",
  "assignment_released"
];

export type { IncompleteValuesAdvice } from "@/supabase/functions/gradebook-column-recalculate/expression/shared";

export type WhatIfGradeValue = {
  what_if: number | undefined;
  report_only: number | undefined;
  assume_max: number | undefined;
  assume_zero: number | undefined;
  gradebook_score: number | undefined;
};
export type GradebookWhatIfGradeMap = Record<number, WhatIfGradeValue | undefined>;
export type GradebookWhatIfIncompleteValuesMap = Record<number, IncompleteValuesAdvice | null>;
export type GradebookColumnStudentWithMaxScore = Omit<GradebookColumnStudent, "score"> & {
  score: number | null;
  max_score: number;
  column_slug: string;
  optional_for_completeness?: boolean;
  /** Actual per-student release flag prior to what-if/override substitutions. See `is_released(...)`. */
  is_released?: boolean;
};

type AssignmentForStudentDashboard =
  Database["public"]["Functions"]["get_assignments_for_student_dashboard"]["Returns"][number];
/** Exported for tests; components use GradebookWhatIfProvider and the hooks below. */
export class GradebookWhatIfController {
  private _grades: GradebookWhatIfGradeMap = {};
  public debugID: string = crypto.randomUUID();
  private _incompleteValues: GradebookWhatIfIncompleteValuesMap = {};
  private _subscribers: (() => void)[] = [];
  // Tracks columns explicitly set by user input (vs derived what-if values).
  private _userSetWhatIfColumns = new Set<number>();
  private _unsubscribes: (() => void)[] = [];
  private _assignments: AssignmentForStudentDashboard[] = [];
  // Per-assignment slug → review round → public (released) score, loaded from
  // submissions_with_reviews_by_round_for_assignment when any column uses assignment_released().
  private _assignmentPublicScoresBySlug: AssignmentPublicScoresBySlug = new Map();
  // Latest release-map request; older responses are dropped.
  private _assignmentReleaseSeq = 0;
  // Pending throttled refresh of the release map (see scheduleAssignmentReleaseRefresh).
  private _assignmentReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  // Track shown errors to avoid spamming the user with duplicate toasts (scoped per controller instance)
  private _shownExpressionErrors = new Set<string>();
  private _closesAtTimer: ReturnType<typeof setTimeout> | null = null;
  private _closedColumnIds = new Set<number>();
  private _cleanedUp = false;

  constructor(
    private gradebookController: GradebookController,
    private private_profile_id: string,
    private courseController: CourseController
  ) {
    this.initializeGradebookGrades();
    this.setupGradebookListener();
  }

  private initializeGradebookGrades() {
    // Fetch all assignments for the student with their submissions via the SECURITY
    // DEFINER RPC. The function authorizes at the top (caller is either the student
    // themselves or an instructor/grader of the class), so this works for the
    // instructor's read-only view-as path as well — using `this.courseController.userId`
    // here would otherwise be the real signed-in user, not the effective student.
    const client = createClient();
    client
      .rpc("get_assignments_for_student_dashboard", {
        p_class_id: this.gradebookController.class_id,
        p_student_profile_id: this.private_profile_id
      })
      .then(({ data, error }) => {
        if (error) {
          // eslint-disable-next-line no-console
          console.error("Failed to load assignments for what-if dashboard:", error);
          // Don't leave subscribers stuck silently on the initial [] fallback: rerun the
          // dependency pass and notify so any assignments(...) formulas resolve against the
          // (empty) known state rather than appearing to still be loading.
          this._assignments = [];
          this.recalculateDependentColumns();
          this.notify();
          return;
        }
        this._assignments = data ?? [];
        // Formulas using assignments(...) evaluated against [] before this resolved;
        // rerun the dependency pass and notify subscribers so the UI catches up.
        this.recalculateDependentColumns();
        this.notify();
      });
    // Initialize with current grades from the gradebook
    const allColumns = this.gradebookController.columns as GradebookColumnWithEntries[];
    if (this.usesAssignmentReleased()) {
      this.loadAssignmentRelease();
    }
    for (const column of allColumns) {
      const columnStudent = this.gradebookController.getGradebookColumnStudent(column.id, this.private_profile_id);
      // Initialize grade entry for all columns, even if student doesn't have an existing entry
      const gradebookScore = columnStudent ? whatIfCellInputs(columnStudent).score : undefined;

      this._grades[column.id] = {
        what_if: undefined,
        report_only: undefined,
        assume_max: undefined,
        assume_zero: undefined,
        gradebook_score: gradebookScore
      };
    }
    // Recalculate all dependent formula columns (initial full pass)
    this.recalculateDependentColumns();
  }

  private setupGradebookListener() {
    type DependencyGrade = Pick<GradebookColumnStudent, "released" | "is_missing" | "is_excused"> & {
      score: number | undefined;
    };
    let previousGrades = new Map<number, DependencyGrade>();
    this._unsubscribes.push(
      this.gradebookController.subscribeColumnsForStudent(this.private_profile_id, (students) => {
        const grades = new Map<number, DependencyGrade>(
          students.map((student) => [
            student.gradebook_column_id,
            {
              score: student.score_override ?? student.score ?? undefined,
              released: student.released,
              is_missing: student.is_missing,
              is_excused: student.is_excused
            }
          ])
        );
        const changed = new Set<number>();
        for (const [id, grade] of grades) {
          const prev = previousGrades.get(id);
          if (
            !prev ||
            prev.score !== grade.score ||
            prev.released !== grade.released ||
            prev.is_missing !== grade.is_missing ||
            prev.is_excused !== grade.is_excused
          )
            changed.add(id);
        }
        for (const id of previousGrades.keys()) {
          if (!grades.has(id)) changed.add(id);
        }
        previousGrades = grades;
        if (!changed.size) return;
        for (const id of changed) {
          this._grades[id] = {
            what_if: this._grades[id]?.what_if,
            report_only: this._grades[id]?.report_only,
            assume_max: this._grades[id]?.assume_max,
            assume_zero: this._grades[id]?.assume_zero,
            gradebook_score: grades.get(id)?.score
          };
        }
        this.recalculateDependentColumns([...changed]);
        this.notify();
        // A review release reaches the student as a change to an assignment column's cell, so
        // reload what assignment_released(...) reads too.
        if (this.usesAssignmentReleased()) this.scheduleAssignmentReleaseRefresh();
      })
    );

    const columnStateKey = (column: GradebookColumn) =>
      `${Boolean(column.optional_for_completeness)}|${Boolean(column.is_locked)}|${column.closes_at ?? ""}`;
    const stateById = (columns: GradebookColumn[]) =>
      new Map(columns.map((column) => [column.id, columnStateKey(column)]));
    let previousColumnState = stateById(this.gradebookController.columns);
    const initialNowMs = Date.now();
    this._syncClosedColumnIds(this.gradebookController.columns, initialNowMs);
    this._scheduleNextClosesAtTimer(initialNowMs);
    this._unsubscribes.push(
      this.gradebookController.gradebook_columns.list((columns) => {
        const nowMs = Date.now();
        const next = stateById(columns);
        const changed = [...next.keys()].filter(
          (id) => previousColumnState.has(id) && previousColumnState.get(id) !== next.get(id)
        );
        previousColumnState = next;
        const newlyClosed = this._syncClosedColumnIds(columns, nowMs);
        this._scheduleNextClosesAtTimer(nowMs);
        const toRecalc = newlyClosed.length > 0 ? Array.from(new Set([...changed, ...newlyClosed])) : changed;
        if (!toRecalc.length) return;
        this.recalculateDependentColumns(toRecalc);
        this.notify();
      }).unsubscribe
    );
  }

  private _syncClosedColumnIds(columns: readonly GradebookColumn[], nowMs: number = Date.now()): number[] {
    const nextClosed = new Set<number>();
    const newlyClosed: number[] = [];
    for (const column of columns) {
      if (isColumnClosed(column, nowMs)) {
        nextClosed.add(column.id);
        if (!this._closedColumnIds.has(column.id)) {
          newlyClosed.push(column.id);
        }
      }
    }
    this._closedColumnIds = nextClosed;
    return newlyClosed;
  }

  private _clearClosesAtTimer() {
    if (this._closesAtTimer !== null) {
      clearTimeout(this._closesAtTimer);
      this._closesAtTimer = null;
    }
  }

  private _scheduleNextClosesAtTimer(nowMs: number = Date.now()) {
    this._clearClosesAtTimer();
    if (this._cleanedUp) return;
    let earliestMs: number | null = null;
    for (const column of this.gradebookController.columns) {
      if (column.is_locked || !column.closes_at) continue;
      const closesMs = Date.parse(column.closes_at);
      if (!Number.isFinite(closesMs) || closesMs <= nowMs) continue;
      if (earliestMs === null || closesMs < earliestMs) {
        earliestMs = closesMs;
      }
    }
    if (earliestMs === null) return;
    const remainingMs = earliestMs - nowMs;
    const delayMs = remainingMs > MAX_TIMEOUT_MS ? MAX_TIMEOUT_MS : Math.max(0, remainingMs);
    this._closesAtTimer = setTimeout(() => {
      this._handleClosesAtTick();
    }, delayMs);
  }

  private _handleClosesAtTick() {
    this._closesAtTimer = null;
    if (this._cleanedUp) return;
    const nowMs = Date.now();
    const allColumns = this.gradebookController.columns;
    const newlyClosedIds: number[] = [];
    const nextClosedIds = new Set<number>();
    for (const column of allColumns) {
      if (isColumnClosed(column, nowMs)) {
        nextClosedIds.add(column.id);
        if (!this._closedColumnIds.has(column.id)) {
          newlyClosedIds.push(column.id);
        }
      }
    }
    this._closedColumnIds = nextClosedIds;
    if (newlyClosedIds.length > 0) {
      this.recalculateDependentColumns(newlyClosedIds);
      this.notify();
    }
    this._scheduleNextClosesAtTimer(nowMs);
  }

  /** Whether a score expression or the gradebook expression_prefix calls assignment_released(...). */
  private usesAssignmentReleased(): boolean {
    const allColumns = this.gradebookController.columns as GradebookColumnWithEntries[];
    return expressionsCallFunction("assignment_released", [
      this.gradebookController.expressionPrefix,
      ...allColumns.map((c) => c.score_expression)
    ]);
  }

  /** Load the student's per-round public assignment scores, which assignment_released(...) reads. */
  private loadAssignmentRelease() {
    const seq = ++this._assignmentReleaseSeq;
    createClient()
      .from("submissions_with_reviews_by_round_for_assignment")
      .select("assignment_slug, scores_by_round_public")
      .eq("class_id", this.gradebookController.class_id)
      .eq("student_private_profile_id", this.private_profile_id)
      .then(({ data, error }) => {
        if (seq !== this._assignmentReleaseSeq) return;
        if (error) {
          // eslint-disable-next-line no-console
          console.error("Failed to load per-round assignment release state for what-if:", error);
          this._assignmentPublicScoresBySlug = new Map();
        } else {
          this._assignmentPublicScoresBySlug = assignmentPublicScoresBySlug(data ?? []);
        }
        this.recalculateDependentColumns();
        this.notify();
      });
  }

  /** Reload the release map at most once per second while cell changes keep arriving. */
  private scheduleAssignmentReleaseRefresh() {
    if (this._assignmentReleaseTimer) return;
    this._assignmentReleaseTimer = setTimeout(() => {
      this._assignmentReleaseTimer = null;
      this.loadAssignmentRelease();
    }, 1000);
  }

  private recalculateDependentColumns(startingColumnIds?: number[]) {
    const allColumns = this.gradebookController.columns as GradebookColumnWithEntries[];
    // If specific starting columns provided, recalc only downstream dependents transitively via recalculate()
    if (startingColumnIds && startingColumnIds.length > 0) {
      const started = new Set<number>();
      for (const changedId of startingColumnIds) {
        for (const column of allColumns) {
          if (column.dependencies?.gradebook_columns?.includes(changedId)) {
            if (!started.has(column.id)) {
              started.add(column.id);
              this.recalculate(column.id);
            }
          }
        }
      }
      return;
    }
    // Otherwise, full pass: recalc all formula columns
    for (const column of allColumns) {
      if (column.dependencies?.gradebook_columns) {
        this.recalculate(column.id);
      }
    }
  }

  getGrade(columnId: number): WhatIfGradeValue | undefined {
    return this._grades[columnId];
  }

  getIncompleteValues(columnId: number): IncompleteValuesAdvice | null {
    return this._incompleteValues[columnId] ?? null;
  }

  /**
   * What the simulation says is still incomplete about a column, for display. `undefined` means
   * the column does not reflect any hypothetical value (neither it nor anything it depends on was
   * set by the student), so the stored `incomplete_values` still apply. `null` means the column was
   * simulated and nothing is missing: the stored advice predates the simulation and must not be
   * shown.
   */
  getWhatIfIncompleteValues(columnId: number): IncompleteValuesAdvice | null | undefined {
    if (!this.reflectsUserSetWhatIf(columnId)) return undefined;
    if (!(columnId in this._incompleteValues)) return undefined;
    return this._incompleteValues[columnId] ?? null;
  }

  /** Whether the column, or anything it transitively depends on, has a student-set what-if value. */
  private reflectsUserSetWhatIf(columnId: number, visited = new Set<number>()): boolean {
    if (this._userSetWhatIfColumns.has(columnId)) return true;
    if (visited.has(columnId)) return false;
    visited.add(columnId);
    const allColumns = this.gradebookController.columns as GradebookColumnWithEntries[];
    const column = allColumns.find((c) => c.id === columnId);
    const dependencies = column?.dependencies?.gradebook_columns ?? [];
    return dependencies.some((depId) => this.reflectsUserSetWhatIf(depId, visited));
  }

  // Check if a column depends on other columns that have user-set what-if values
  private hasWhatIfDependencies(columnId: number): boolean {
    const allColumns = this.gradebookController.columns as GradebookColumnWithEntries[];
    const column = allColumns.find((c) => c.id === columnId);

    if (!column?.dependencies?.gradebook_columns) {
      return false;
    }

    // Recursively check if any dependency has user-set what-if values
    const checkDependencies = (depColumnId: number, visited = new Set<number>()): boolean => {
      if (visited.has(depColumnId)) return false; // Prevent cycles
      visited.add(depColumnId);

      const depGrade = this._grades[depColumnId];

      // If this dependency has a user-set what-if value, return true
      if (depGrade?.what_if !== undefined) {
        const depColumn = allColumns.find((c) => c.id === depColumnId);
        // Check if it's a user-editable column (no dependencies) with a what-if value
        // OR if it's a calculated column that depends on user what-if values
        if (!depColumn?.dependencies?.gradebook_columns) {
          // This is a user-editable column with a what-if value
          return true;
        } else {
          // This is a calculated column, check its dependencies recursively
          return depColumn.dependencies.gradebook_columns.some((subDepId) =>
            checkDependencies(subDepId, new Set(visited))
          );
        }
      }

      return false;
    };

    return column.dependencies.gradebook_columns.some((depId) => checkDependencies(depId));
  }

  setWhatIfGrade(columnId: number, value: number | undefined, incompleteValues: IncompleteValuesAdvice | null) {
    if (!this._grades[columnId]) {
      // Create grade entry if it doesn't exist (safety net)
      this._grades[columnId] = {
        what_if: value,
        report_only: undefined,
        assume_max: undefined,
        assume_zero: undefined,
        gradebook_score: undefined
      };
    } else {
      this._grades[columnId] = {
        ...this._grades[columnId],
        what_if: value
      };
    }
    if (value === undefined) {
      this._userSetWhatIfColumns.delete(columnId);
    } else {
      this._userSetWhatIfColumns.add(columnId);
    }
    this._incompleteValues[columnId] = incompleteValues;
    //Find everything that depends on this column
    const allColumns = this.gradebookController.columns as GradebookColumnWithEntries[];
    for (const column of allColumns) {
      if (column.dependencies?.gradebook_columns?.includes(columnId)) {
        this.recalculate(column.id);
      }
    }
    this.notify();
  }

  /** Columns the student set a hypothetical value on (not the values derived from them). */
  getUserSetColumnIds(): number[] {
    return [...this._userSetWhatIfColumns];
  }

  /** Drop every hypothetical value, returning the page to the released grades. */
  clearAll() {
    for (const columnId of [...this._userSetWhatIfColumns]) {
      this.clearGrade(columnId);
    }
  }

  // Clear what-if grades for a column
  clearGrade(columnId: number) {
    const existingGrade = this._grades[columnId];
    if (existingGrade) {
      // Preserve the gradebook score but clear what-if grades
      this._grades[columnId] = {
        what_if: undefined,
        report_only: undefined,
        assume_max: undefined,
        assume_zero: undefined,
        gradebook_score: existingGrade.gradebook_score
      };
    }
    this._userSetWhatIfColumns.delete(columnId);
    delete this._incompleteValues[columnId];
    // Recalculate dependent columns
    const allColumns = this.gradebookController.columns as GradebookColumnWithEntries[];
    for (const column of allColumns) {
      if (column.dependencies?.gradebook_columns?.includes(columnId)) {
        this.recalculate(column.id);
      }
    }
    this.notify();
  }

  // Naive recalculation: just returns the input value for now
  recalculate(columnId: number, history: number[] = []) {
    if (history.includes(columnId)) throw new Error(`Cycle detected: ${history.join(" -> ")} -> ${columnId}`);
    history.push(columnId);
    // In the future, this could recalculate all columns based on dependencies
    // For now, do nothing (tentative grade is just the input)
    const column = this.gradebookController.getGradebookColumn(columnId);
    const allColumns = this.gradebookController.columns as GradebookColumnWithEntries[];
    if (!column) return;
    if (column.score_expression) {
      const math = create(all, {});
      type ImportFunction = (...args: never[]) => unknown;
      const imports: Record<string, ImportFunction> = {};
      imports["gradebook_columns"] = ((context: ExpressionContext, columnSlug: string | string[]) => {
        if (TRACE_WHAT_IF_CALCULATIONS) {
          console.log("context", context);
          console.log("columnSlug", columnSlug);
        }
        const findOne = (slug: string) => {
          const matchingColumns = allColumns.filter((c) => minimatch(c.slug, slug));
          if (!matchingColumns.length) return null;
          if (TRACE_WHAT_IF_CALCULATIONS) {
            console.log("matchingColumns", matchingColumns);
          }
          const scoreForColumnID = (columnId: number) => {
            const whatIfVal = this.getGrade(columnId);
            const columnStudent = this.gradebookController.getGradebookColumnStudent(columnId, this.private_profile_id);
            // No entry means the simulation has no result for this dependency (its evaluation
            // failed, or it was cleared or never simulated), so its stored score is what gets
            // read below. Pair that score with its stored advice; reading `null` here would tell
            // this column the dependency is complete and hide this column's own warning.
            const incompleteValues =
              columnId in this._incompleteValues
                ? this.getIncompleteValues(columnId)
                : ((columnStudent?.incomplete_values as IncompleteValuesAdvice | null | undefined) ?? null);

            const thisColumn = allColumns.find((c) => c.id === columnId);
            if (!thisColumn) {
              throw new Error(`Column ${columnId} not found in allColumns`);
            }
            //Determine which score to use
            let score: number | undefined;
            const actualReleased = columnStudent?.released ?? false;
            let released = actualReleased;
            let is_missing = columnStudent?.is_missing ?? false;
            const isExcused = columnStudent?.is_excused ?? false;
            if (TRACE_WHAT_IF_CALCULATIONS) {
              console.log("===========Getting Score For Column =============");
              console.log("columnStudent", columnStudent);
              console.log("whatIfVal", whatIfVal);
              console.log("incompleteValues", incompleteValues);
              console.log("context", context);
              console.log("columnSlug", columnSlug);
              console.log("================================================");
            }

            const isClosed = isColumnClosed(thisColumn);
            const hasScoreOverride = columnStudent?.score_override != null;
            const hasExplicitWhatIf = whatIfVal?.what_if !== undefined && whatIfVal.what_if !== null;
            const hasStoredScore = columnStudent?.score != null;
            const isClosedBlank = isClosed && !isExcused && !hasScoreOverride && !hasExplicitWhatIf && !hasStoredScore;

            if (isExcused) {
              score = columnStudent?.score_override ?? columnStudent?.score ?? undefined;
            } else if (hasScoreOverride) {
              score = columnStudent.score_override!;
              is_missing = false;
              released = true;
            } else if (hasExplicitWhatIf) {
              score = whatIfVal!.what_if!;
              is_missing = false;
              released = true;
            } else if (isClosedBlank) {
              score = undefined;
              is_missing = true;
            } else if (!released && context.incomplete_values_policy !== "report_only") {
              if (context.incomplete_values_policy === "assume_max") {
                is_missing = false;
                released = true;
                if (whatIfVal?.assume_max !== undefined && whatIfVal.assume_max !== null) {
                  score = whatIfVal.assume_max;
                } else {
                  score = thisColumn.max_score ?? 0;
                }
              } else if (context.incomplete_values_policy === "assume_zero") {
                is_missing = false;
                released = true;
                if (whatIfVal?.assume_zero !== undefined && whatIfVal.assume_zero !== null) {
                  score = whatIfVal.assume_zero;
                } else {
                  score = 0;
                }
              }
            } else if (hasStoredScore) {
              score = columnStudent.score!;
            } else {
              score = undefined;
            }

            const effectiveMissing = is_missing || (isClosed && (score === undefined || score === null) && !isExcused);
            const existingIncompleteValues = columnStudent?.score_override != null ? null : incompleteValues;
            const ret: GradebookColumnStudentWithMaxScore & { is_closed?: boolean } = {
              is_missing: effectiveMissing,
              is_closed: isClosed,
              is_excused: isExcused,
              is_droppable: true,
              score: score ?? null,
              score_override: null,
              class_id: column.class_id,
              created_at: column.created_at,
              gradebook_column_id: column.id,
              gradebook_id: column.gradebook_id,
              id: thisColumn!.id,
              released: released,
              // Same rule as the server: only a released normal column reads as released.
              is_released: cellReleasedToStudent(actualReleased, thisColumn),
              score_override_note: null,
              student_id: this.private_profile_id,
              max_score: thisColumn?.max_score ?? 0,
              incomplete_values: existingIncompleteValues,
              is_private: false,
              is_recalculating: false,
              column_slug: thisColumn!.slug!,
              updated_at: column.updated_at,
              optional_for_completeness: thisColumn.optional_for_completeness ?? false
            };
            // A column marked optional_for_completeness never makes its dependents incomplete:
            // not when it is blank, missing or unreleased, and not through what it depends on.
            const optionalForCompleteness = isOptionalForCompleteness(ret);
            //Find any not released or missing values that this column depends on
            if (existingIncompleteValues && !isExcused && !optionalForCompleteness) {
              if (existingIncompleteValues.missing?.gradebook_columns) {
                if (!context.incomplete_values) {
                  context.incomplete_values = {};
                }
                if (!context.incomplete_values?.missing) {
                  context.incomplete_values.missing = {};
                }
                if (!context.incomplete_values.missing.gradebook_columns) {
                  context.incomplete_values.missing.gradebook_columns = [];
                }
                context.incomplete_values.missing.gradebook_columns.push(
                  ...existingIncompleteValues.missing.gradebook_columns
                );
              }
              if (existingIncompleteValues.not_released?.gradebook_columns) {
                if (!context.incomplete_values) {
                  context.incomplete_values = {};
                }
                if (!context.incomplete_values?.not_released) {
                  context.incomplete_values.not_released = {};
                }
                if (!context.incomplete_values.not_released.gradebook_columns) {
                  context.incomplete_values.not_released.gradebook_columns = [];
                }
                context.incomplete_values.not_released.gradebook_columns.push(
                  ...existingIncompleteValues.not_released.gradebook_columns
                );
              }
            }

            // Track not-released values when the dependency has no score yet.
            if (
              !optionalForCompleteness &&
              !isExcused &&
              !ret.released &&
              !ret.is_private &&
              (score === null || score === undefined)
            ) {
              if (!context.incomplete_values) {
                context.incomplete_values = {};
              }
              if (!context.incomplete_values?.not_released) {
                context.incomplete_values.not_released = {};
              }
              if (!context.incomplete_values.not_released.gradebook_columns) {
                context.incomplete_values.not_released.gradebook_columns = [];
              }
              context.incomplete_values.not_released.gradebook_columns.push(ret.column_slug!);
            }
            // Avoid classifying an unreleased open blank as `missing` (it is already recorded
            // under `not_released` above); only push to `missing` when released, private, explicitly
            // missing, or closed-blank.
            if (ret.released || ret.is_private || ret.is_missing) {
              pushMissingDependenciesToContext(context, ret);
            }
            return ret;
          };
          if (matchingColumns.length === 1 && !slug.includes("*")) {
            return scoreForColumnID(matchingColumns[0].id);
          } else {
            return matchingColumns.map((col) => scoreForColumnID(col.id));
          }
        };
        if (Array.isArray(columnSlug)) {
          const ret = columnSlug.map(findOne);
          return ret;
        } else {
          const ret = findOne(columnSlug);
          if (ret && !columnSlug.includes("*")) {
            return ret;
          }
          if (Array.isArray(ret)) {
            return ret;
          }
          return [ret as GradebookColumnStudent];
        }
      }) as ImportFunction;
      imports["assignments"] = ((_context: ExpressionContext, assignmentSlug: string | string[]) => {
        const findOne = (slug: string) => {
          const matchingAssignments = this.gradebookController.assignments?.filter(
            (a) => a.slug && minimatch(a.slug, slug)
          );
          if (!matchingAssignments.length) return null;
          // To find a temporary what-if, find a column that depends on only this assignment
          const column = allColumns.find((c) => c.dependencies?.assignments?.includes(matchingAssignments[0].id));
          if (column) {
            const whatIfVal = this.getGrade(column.id);
            if (whatIfVal) return whatIfVal;
          }
          const assignment = this._assignments.find((a) => a.id === matchingAssignments[0].id);
          if (!assignment || assignment.total_points === null) return null;
          return assignment.total_points;
        };
        if (Array.isArray(assignmentSlug)) {
          const ret = assignmentSlug.map(findOne);
          return ret;
        } else {
          const ret = findOne(assignmentSlug);
          return ret;
        }
      }) as ImportFunction;
      // assignment_released(slug, round?): resolve real per-round student release from
      // submissions_with_reviews_by_round_for_assignment.scores_by_round_public using the same
      // assignmentRoundReleased helper as server recalculation (DependencySource.ts). Literal-slug
      // match only (no glob), defaulting round to 'grading-review'.
      imports["assignment_released"] = ((
        _context: ExpressionContext,
        assignmentSlug: string | string[],
        round?: unknown
      ) => {
        const requestedRound = typeof round === "string" ? round : "grading-review";
        const releasedFor = (slug: string) =>
          assignmentRoundReleased(this._assignmentPublicScoresBySlug.get(slug), requestedRound);
        if (Array.isArray(assignmentSlug)) return assignmentSlug.map(releasedFor);
        return releasedFor(assignmentSlug);
      }) as ImportFunction;
      // Client what-if runs in the student UI: users only see public-facing grades and
      // is_private_calculation is always false here. Server-side recalculation sets
      // enforcePrivateCalculationMatch: true; keep it false for this path.
      addCommonExpressionFunctions(imports, {
        includeSecurityGuards: false,
        enforcePrivateCalculationMatch: false
      });

      math.import(imports, { override: true });
      if (column.score_expression) {
        const prefix = this.gradebookController.expressionPrefix?.trim();
        const fullExpression = prefix ? `${prefix}\n${column.score_expression}` : column.score_expression;
        const expr = math.parse(fullExpression);
        //instrument the functions that are called with a context object as the first argument
        const instrumented = expr.transform((node: MathNode) => {
          if (node.type === "FunctionNode") {
            const fn = node as FunctionNode;
            if (ContextFunctions.includes(fn.fn.name)) {
              const newArgs: MathNode[] = [];
              newArgs.push(new math.SymbolNode("context"));
              newArgs.push(...fn.args);
              fn.args = newArgs;
              return node;
            }
          }
          return node;
        });

        const scores: WhatIfGradeValue = {
          what_if: undefined,
          report_only: undefined,
          assume_max: undefined,
          assume_zero: undefined,
          gradebook_score: this._grades[columnId]?.gradebook_score
        };
        const evaluateGradingPolicyForWhatIf = (mode: string): number | undefined => {
          const gradingPolicy = this.gradebookController.gradingPolicy;
          if (!gradingPolicy) return undefined;
          const topics = this.gradebookController.gradebook_topics?.rows ?? [];
          const studentValues: Record<string, GradingPolicyStudentValue> = {};
          for (const c of allColumns) {
            const gcs = this.gradebookController.getGradebookColumnStudent(c.id, this.private_profile_id);
            const actual = gcs ? (gcs.score_override ?? gcs.score ?? null) : null;
            const isOverridden = gcs?.score_override != null;
            const isExcused = Boolean(gcs?.is_excused);
            const hypothetical = this._grades[c.id]?.what_if;
            const isWhatIf =
              !isOverridden &&
              !isExcused &&
              hypothetical !== undefined &&
              hypothetical !== null &&
              hypothetical !== actual;
            studentValues[c.slug] = {
              score: isWhatIf ? hypothetical : actual,
              score_override: isWhatIf ? null : (gcs?.score_override ?? null),
              is_missing: isWhatIf ? false : Boolean(gcs?.is_missing),
              is_excused: isExcused
            };
          }
          const ev = evaluateGradingPolicy(gradingPolicy, allColumns, studentValues, { topics });
          const grade =
            mode === "highest_reachable"
              ? ev.headlineGrade
              : mode === "without_bonuses" || mode === "base_highest_reachable"
                ? ev.baseHeadlineGrade
                : mode === "earned_pre_cap"
                  ? ev.earnedPreCapGrade
                  : ev.earnedGrade;
          const rank = policyGradeToNumericRank(gradingPolicy, grade);
          return rank === null ? undefined : rank;
        };

        for (const policy of ["assume_max", "assume_zero", "report_only"]) {
          const context: ExpressionContext = {
            student_id: this.private_profile_id,
            is_private_calculation: false,
            incomplete_values: {},
            incomplete_values_policy: policy as "assume_max" | "assume_zero" | "report_only",
            evaluateGradingPolicy: evaluateGradingPolicyForWhatIf,
            scope: new Sentry.Scope(),
            class_id: this.gradebookController.class_id
          };
          let extractedScore: number | null = null;
          let evalError: Error | null = null;
          try {
            const result = instrumented.evaluate({
              context: context
            });
            const extracted = extractFinalScore(result);
            if (extracted.error) {
              throw new Error(extracted.error);
            }
            extractedScore = extracted.score;
          } catch (err) {
            evalError = err instanceof Error ? err : new Error(String(err));
            // Log to Sentry but don't crash the app
            Sentry.captureException(err, {
              extra: {
                columnId,
                policy,
                columnSlug: column.slug,
                expression: column.score_expression
              }
            });
            // Show toast only once per column to avoid spamming the user
            const errorKey = `${columnId}`;
            if (!this._shownExpressionErrors.has(errorKey)) {
              this._shownExpressionErrors.add(errorKey);
              toaster.create({
                title: "Grade calculation error",
                description: `Unable to calculate "${column.name || column.slug}". We've been notified and are looking into it.`,
                type: "warning",
                duration: 8000
              });
            }
          }
          // If evaluation failed, skip processing this policy
          if (evalError) {
            scores[policy as "report_only" | "assume_max" | "assume_zero"] = undefined;
            // An entry left over from an earlier run would describe a simulation that no longer
            // holds. Drop it so getWhatIfIncompleteValues() falls back to the stored advice.
            if (policy === "report_only") delete this._incompleteValues[columnId];
            continue;
          }
          scores[policy as "report_only" | "assume_max" | "assume_zero"] = extractedScore ?? undefined;
          if (policy === "report_only") {
            const deduped = dedupeIncompleteValues(context.incomplete_values);
            const hasMeaningful =
              (deduped?.missing?.gradebook_columns?.length ?? 0) > 0 ||
              (deduped?.not_released?.gradebook_columns?.length ?? 0) > 0;
            this._incompleteValues[columnId] = hasMeaningful ? deduped! : null;
          }
        }

        // Determine if we should show a what-if value
        const existingWhatIf = this._grades[columnId]?.what_if;
        const hasUserSetWhatIf = this._userSetWhatIfColumns.has(columnId);

        // Check if this column depends on other columns with user-set what-if values
        const hasWhatIfDependencies = this.hasWhatIfDependencies(columnId);

        if (hasUserSetWhatIf) {
          // User has explicitly set a what-if value, preserve it
          scores.what_if = existingWhatIf;
        } else if (
          hasWhatIfDependencies &&
          scores.gradebook_score !== scores.report_only &&
          scores.report_only !== null
        ) {
          // This calculated column depends on other columns with what-if values
          // and the calculated result differs from the gradebook score
          scores.what_if = scores.report_only;
        } else {
          // No user-set what-if value and no what-if dependencies
          scores.what_if = undefined;
        }
        if (Number.isNaN(scores.what_if ?? 0)) {
          scores.what_if = undefined;
        }
        if (Number.isNaN(scores.report_only ?? 0)) {
          scores.report_only = undefined;
        }
        if (Number.isNaN(scores.assume_max ?? 0)) {
          scores.assume_max = undefined;
        }
        if (Number.isNaN(scores.assume_zero ?? 0)) {
          scores.assume_zero = undefined;
        }
        this._grades[columnId] = scores;
      }
      //Find everything that depends on this column
      for (const column of allColumns) {
        if (column.dependencies?.gradebook_columns?.includes(columnId)) {
          this.recalculate(column.id, [...history]);
        }
      }
    }
  }
  subscribe(cb: () => void) {
    this._subscribers.push(cb);
    return () => {
      this._subscribers = this._subscribers.filter((fn) => fn !== cb);
    };
  }

  notify() {
    this._subscribers.forEach((cb) => cb());
  }

  // Cleanup method to unsubscribe from gradebook listener
  cleanup() {
    this._cleanedUp = true;
    this._clearClosesAtTimer();
    for (const unsubscribe of this._unsubscribes) unsubscribe();
    this._unsubscribes = [];
    if (this._assignmentReleaseTimer) {
      clearTimeout(this._assignmentReleaseTimer);
      this._assignmentReleaseTimer = null;
    }
    // Drop any release-map response still in flight.
    this._assignmentReleaseSeq++;
    // Clear error tracking Set when controller is cleaned up
    this._shownExpressionErrors.clear();
    this._userSetWhatIfColumns.clear();
  }
}

const GradebookWhatIfContext = createContext<GradebookWhatIfController | null>(null);

function GradebookWhatIfProviderInternal({
  children,
  private_profile_id
}: {
  children: React.ReactNode;
  private_profile_id: string;
}) {
  const gradebookController = useGradebookController();
  const courseController = useCourseController();
  const controllerRef = useRef<GradebookWhatIfController | null>(null);

  // Cleanup and reinitialize when private_profile_id changes
  useEffect(() => {
    // If private_profile_id changed, cleanup and create new controller
    if (controllerRef.current) {
      controllerRef.current.cleanup();
      controllerRef.current = new GradebookWhatIfController(gradebookController, private_profile_id, courseController);
    }

    return () => {
      if (controllerRef.current) {
        controllerRef.current.cleanup();
        controllerRef.current = null;
      }
    };
  }, [private_profile_id, gradebookController, courseController]);

  if (!controllerRef.current) {
    controllerRef.current = new GradebookWhatIfController(gradebookController, private_profile_id, courseController);
  }
  return <GradebookWhatIfContext.Provider value={controllerRef.current}>{children}</GradebookWhatIfContext.Provider>;
}

export function GradebookWhatIfProvider({
  children,
  private_profile_id
}: {
  children: React.ReactNode;
  private_profile_id: string;
}) {
  const gradebookController = useGradebookController();
  const [isReady, setIsReady] = useState(gradebookController.isReady);
  useEffect(() => {
    gradebookController.readyPromise.then(() => setIsReady(true));
  }, [gradebookController]);
  if (!isReady) {
    return (
      <LoadingRegion label="Loading gradebook…">
        <Spinner />
      </LoadingRegion>
    );
  }

  return (
    <GradebookWhatIfProviderInternal private_profile_id={private_profile_id}>
      {children}
    </GradebookWhatIfProviderInternal>
  );
}

export function useWhatIfGrade(columnId: number) {
  const whatIf = useGradebookWhatIf();
  const [value, setValue] = useState<WhatIfGradeValue | undefined>(whatIf.getGrade(columnId));
  useEffect(() => {
    const unsub = whatIf.subscribe(() => setValue(whatIf.getGrade(columnId)));
    return unsub;
  }, [whatIf, columnId]);
  return value;
}
export function useGradebookWhatIf() {
  const ctx = useContext(GradebookWhatIfContext);
  if (!ctx) throw new Error("useGradebookWhatIf must be used within GradebookWhatIfProvider");
  return ctx;
}
