"use client";

import { useGradebookController } from "@/hooks/useGradebook";
import { useGradebookWhatIf } from "@/hooks/useGradebookWhatIf";
import type { GradebookGradingPolicyV1 } from "@/lib/gradebookGradingPolicy";
import type { StudentCellValue } from "@/lib/gradebookPolicyDisplay";
import { useCallback, useEffect, useMemo, useState } from "react";

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Returns a `Date` that advances whenever the next `binding_from` timestamp on a policy's
 * shared retake budgets or the next `closes_at` deadline on any gradebook column passes (and
 * rechecks when a hidden tab becomes visible again). When there is no future deadline, schedules
 * no timer or event listener.
 */
export function usePolicyBindingNow(
  policy: GradebookGradingPolicyV1 | null,
  enabled = true,
  columns?: ReadonlyArray<{ closes_at?: string | null }>
): Date {
  const [tick, setTick] = useState(() => Date.now());
  const nextBindingMs = useMemo(() => {
    if (!enabled) return null;
    let earliest: number | null = null;
    for (const budget of policy?.shared_retake_budgets ?? []) {
      if (!budget.binding_from) continue;
      const ts = Date.parse(budget.binding_from);
      if (!Number.isFinite(ts) || ts <= tick) continue;
      if (earliest === null || ts < earliest) earliest = ts;
    }
    for (const col of columns ?? []) {
      if (!col.closes_at) continue;
      const ts = Date.parse(col.closes_at);
      if (!Number.isFinite(ts) || ts <= tick) continue;
      if (earliest === null || ts < earliest) earliest = ts;
    }
    return earliest;
  }, [enabled, policy, columns, tick]);

  useEffect(() => {
    if (nextBindingMs === null) return;
    const delay = Math.min(Math.max(0, nextBindingMs - Date.now()) + 50, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => setTick(Date.now()), delay);
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible" && Date.now() >= nextBindingMs) {
        setTick(Date.now());
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [nextBindingMs, tick]);

  return useMemo(() => new Date(tick), [tick]);
}

export type StudentEffectiveValue = StudentCellValue & {
  /** Score as released (override first), ignoring any hypothetical value. */
  actual: number | null;
  /** `score` is a hypothetical What-If value rather than the released one. */
  isWhatIf: boolean;
  /** Instructor set an explicit score_override on this cell. */
  isOverridden: boolean;
  released: boolean;
  is_missing: boolean;
  is_excused: boolean;
};

/**
 * One student's effective score for any column: the released score (override first), or the
 * What-If value when one is set and the instructor has not overridden or excused the cell. This
 * is the rule the score cells use, so the ladder, rollups and matrix agree with what each card shows.
 *
 * `version` changes whenever a grade or a hypothetical value changes, so callers can memoize on it.
 */
export function useStudentGradebookValues(private_profile_id: string, whatIfEnabled: boolean) {
  const gradebookController = useGradebookController();
  const whatIf = useGradebookWhatIf();
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    const unsubscribeGrades = gradebookController.subscribeColumnsForStudent(private_profile_id, bump);
    const unsubscribeWhatIf = whatIf.subscribe(bump);
    return () => {
      unsubscribeGrades();
      unsubscribeWhatIf();
    };
  }, [gradebookController, whatIf, private_profile_id]);

  const valueOf = useCallback(
    (columnId: number): StudentEffectiveValue => {
      const grade = gradebookController.getGradebookColumnStudent(columnId, private_profile_id);
      const actual = grade ? (grade.score_override ?? grade.score ?? null) : null;
      const isOverridden = grade?.score_override != null;
      const isExcused = grade?.is_excused ?? false;
      const hypothetical = whatIf.getGrade(columnId)?.what_if;
      const isWhatIf =
        whatIfEnabled &&
        !isOverridden &&
        !isExcused &&
        hypothetical !== undefined &&
        hypothetical !== null &&
        hypothetical !== actual;
      return {
        score: isWhatIf ? (hypothetical as number) : actual,
        score_override: isWhatIf ? null : (grade?.score_override ?? null),
        actual,
        isWhatIf,
        isOverridden,
        released: grade?.released ?? false,
        // A hypothetical score stands in for a missing one, as it does in the What-If cells.
        is_missing: isWhatIf ? false : (grade?.is_missing ?? false),
        is_excused: isExcused
      };
    },
    // `version` is the change signal: the controllers are mutable and keep their identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [gradebookController, whatIf, private_profile_id, whatIfEnabled, version]
  );

  return useMemo(() => ({ valueOf, version }), [valueOf, version]);
}
