import type { AssignmentDependencyRelease, AssignmentReleaseCounts } from "@/hooks/useGradebook";
import {
  collectExpressionDependencies,
  type ExpressionDependencyCandidate
} from "@/lib/gradebookExpressionDependencies";
import type { MathNode } from "mathjs";

/** Per assignment id, per review round: the release counts from gradebook_assignment_release_summary. */
export type AssignmentRoundReleaseSummary = ReadonlyMap<number, ReadonlyMap<string, AssignmentReleaseCounts>>;

/**
 * Whether students see the assignment grades a calculated column reads (#524), from the
 * (assignment, review round) pairs its expressions reference and the per-round summary. Only the
 * referenced rounds count, so `assignments("hw-1", "self-review")` follows the self-review round.
 * A round that is computed rather than a string literal can't be known, so the result is unknown,
 * as it is while the summary hasn't loaded. Students with no review in a round don't count.
 */
export function assignmentDependencyReleaseFor(
  rounds: readonly { assignment_id: number; round: string | null }[],
  summary: AssignmentRoundReleaseSummary | null
): AssignmentDependencyRelease {
  if (rounds.length === 0) return { state: "none" };
  if (!summary || rounds.some((r) => r.round === null)) return { state: "unknown" };
  let graded = 0;
  let released = 0;
  for (const { assignment_id, round } of rounds) {
    const counts = summary.get(assignment_id)?.get(round as string);
    if (!counts) continue;
    graded += counts.graded;
    released += counts.released;
  }
  // Nothing reviewed yet: students and staff both see no score, so nothing is hidden.
  if (graded === 0 || released === graded) return { state: "released", released, graded };
  if (released === 0) return { state: "not_released", released, graded };
  return { state: "mixed", released, graded };
}

/** What students see of a calculated column, compared with the staff view. */
export type CalculatedColumnVisibility = "released" | "not_released" | "mixed" | "unknown";

/**
 * Combine the release state of a calculated column's inputs (#524): the gradebook columns it reads
 * and the assignments it reads. `released` when students see every input, `not_released` when they
 * see none of the assignment grades it reads and it reads nothing else, `mixed` otherwise.
 * `unknown` while the assignment summary is not loaded.
 */
export function calculatedColumnVisibility({
  hasColumnDependencies,
  columnDependenciesReleased,
  assignments
}: {
  hasColumnDependencies: boolean;
  /** Every gradebook column it depends on is released to every student. */
  columnDependenciesReleased: boolean;
  assignments: AssignmentDependencyRelease;
}): CalculatedColumnVisibility {
  if (assignments.state === "unknown") return "unknown";
  const parts: ("released" | "not_released" | "mixed")[] = [];
  // A gradebook column that isn't released to everyone may still be released to some students,
  // so it counts as mixed, never as not released.
  if (hasColumnDependencies) parts.push(columnDependenciesReleased ? "released" : "mixed");
  if (assignments.state !== "none") parts.push(assignments.state);
  if (parts.every((p) => p === "released")) return "released";
  if (parts.every((p) => p === "not_released")) return "not_released";
  return "mixed";
}

/** The header tooltip line for a calculated column's visibility. */
export function calculatedColumnVisibilityNote(
  visibility: CalculatedColumnVisibility,
  assignments: AssignmentDependencyRelease
): string {
  const counts =
    assignments.state === "released" || assignments.state === "not_released" || assignments.state === "mixed"
      ? ` Assignment reviews released: ${assignments.released} of ${assignments.graded} students' reviews.`
      : "";
  switch (visibility) {
    case "released":
      return `Students see the same value as you: everything it is calculated from is released.${counts}`;
    case "not_released":
      return `Not released: students can't see the grades it is calculated from yet.${counts}`;
    case "mixed":
      return `Partly released: some of what it is calculated from is not released, so students see a different value than you.${counts}`;
    case "unknown":
      return "Students see this value calculated from released grades only.";
  }
}

/**
 * Whether the staff cell can say "students see a different value than you" (the eye-off marker and
 * the "Students currently see: In Progress" tooltip line). Only a normal (manual or imported)
 * column qualifies: its private row's `released` flag is exactly what decides whether the student
 * sees the score. A calculated column's student value is computed separately on the public row and
 * its private `released` flag is bookkeeping (an assignment column sets it from whether a score
 * exists), so it says nothing about the student view. Staff-only columns have their own header badge.
 */
export function normalCellHiddenFromStudent(
  column: { score_expression: string | null; instructor_only: boolean | null },
  cell: { released: boolean | null; score: number | null; score_override: number | null }
): boolean {
  if (column.score_expression || column.instructor_only) return false;
  return !cell.released && (cell.score != null || cell.score_override != null);
}

/**
 * Whether every leaf gradebook column a calculated column reads (from the transitive dependency
 * graph) is released to every student. Only normal and staff-only columns are leaves here: a
 * calculated dependency's own rows carry bookkeeping `released` flags (an assignment column's row is
 * false wherever the score is missing), and what it is calculated from is already covered by its
 * own dependencies in the graph and by the assignment release summary. A normal or staff-only
 * column counts as released when every per-student row is, or by its column flag when no rows are
 * loaded.
 */
export function leafDependencyColumnsReleased(
  dependencyColumns: readonly (
    | {
        id: number;
        score_expression: string | null;
        instructor_only: boolean | null;
        released: boolean | null;
      }
    | undefined
  )[],
  rowsFor: (columnId: number) => readonly { released: boolean | null }[]
): boolean {
  return dependencyColumns.every((col) => {
    if (!col) return false;
    if (col.score_expression && !col.instructor_only) return true;
    const rows = rowsFor(col.id);
    if (rows.length > 0) return rows.every((r) => Boolean(r.released));
    return Boolean(col.released);
  });
}

/** Per assignment slug, the student-visible (public) score of each review round. A round is
 * released to the student exactly when its public score is present (assignmentRoundReleased). */
export type AssignmentPublicScoresBySlug = ReadonlyMap<string, Record<string, number | undefined>>;

/** Build the per-slug map from submissions_with_reviews_by_round_for_assignment rows. */
export function assignmentPublicScoresBySlug(
  rows: readonly { assignment_slug: string | null; scores_by_round_public: unknown }[]
): Map<string, Record<string, number | undefined>> {
  const bySlug = new Map<string, Record<string, number | undefined>>();
  for (const row of rows) {
    if (!row.assignment_slug) continue;
    const raw = row.scores_by_round_public as Record<string, number | null> | null;
    const publicByRound: Record<string, number | undefined> = {};
    if (raw && typeof raw === "object") {
      for (const [round, score] of Object.entries(raw)) {
        publicByRound[round] = score === null ? undefined : Number(score);
      }
    }
    bySlug.set(row.assignment_slug, publicByRound);
  }
  return bySlug;
}

/** Whether any of `sources` (score expressions, the gradebook expression_prefix) calls `functionName`. */
export function expressionsCallFunction(
  functionName: string,
  sources: readonly (string | null | undefined)[]
): boolean {
  const call = new RegExp(`\\b${functionName}\\s*\\(`);
  return sources.some((src) => Boolean(src && call.test(src)));
}

/** The inputs the what-if view reads from a gradebook cell: its score and the release flag is_released(...) reads. */
export type WhatIfCellInputs = { score: number | undefined; released: boolean };

export function whatIfCellInputs(cell: {
  score: number | null;
  score_override: number | null;
  released: boolean | null;
}): WhatIfCellInputs {
  return {
    score: cell.score_override !== null ? cell.score_override : (cell.score ?? undefined),
    released: cell.released === true
  };
}

/** Whether a cell update changes what the what-if view computes from it. A release with no score still counts. */
export function whatIfCellInputsChanged(previous: WhatIfCellInputs | undefined, next: WhatIfCellInputs): boolean {
  return !previous || previous.score !== next.score || previous.released !== next.released;
}

/**
 * The (assignment, review round) pairs the score expressions of `columnIds` read, with the
 * gradebook prefix. A column whose expression doesn't parse reads its stored assignment
 * dependencies in an unknown round. Pass the class's current assignments: an assignment slug that
 * isn't in the list yet resolves to nothing, so the header would miss an unreleased assignment.
 */
export function assignmentRoundsReadByColumns(params: {
  parse: (source: string) => MathNode;
  columnIds: readonly number[];
  columns: readonly (ExpressionDependencyCandidate & { score_expression: string | null })[];
  assignments: readonly ExpressionDependencyCandidate[];
  expressionPrefix?: string | null;
}): { assignment_id: number; round: string | null }[] {
  const columnById = new Map(params.columns.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const rounds: { assignment_id: number; round: string | null }[] = [];
  const add = (assignment_id: number, round: string | null) => {
    const key = `${assignment_id}:${round ?? "\u0000"}`;
    if (seen.has(key)) return;
    seen.add(key);
    rounds.push({ assignment_id, round });
  };
  for (const id of new Set(params.columnIds)) {
    const column = columnById.get(id);
    if (!column?.score_expression) continue;
    try {
      const collected = collectExpressionDependencies({
        parse: params.parse,
        expr: column.score_expression,
        columns: params.columns,
        assignments: params.assignments,
        expressionPrefix: params.expressionPrefix
      });
      for (const r of collected.assignmentRounds) add(r.assignment_id, r.round);
    } catch {
      const stored = (column.dependencies as { assignments?: number[] } | null | undefined)?.assignments ?? [];
      for (const assignmentId of stored) add(assignmentId, null);
    }
  }
  return rounds;
}

/**
 * Broadcast tables whose changes can change gradebook_assignment_release_summary: reviews (a
 * release), recalculation state (what a release triggers), and enrollments (the summary counts
 * only enrolled students, so disabling or re-enabling one changes the counts).
 */
export const ASSIGNMENT_RELEASE_SUMMARY_REFRESH_TABLES = [
  "submission_reviews",
  "gradebook_row_recalc_state",
  "user_roles"
] as const;
