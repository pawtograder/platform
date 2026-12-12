"use client";

import { useGradebookWhatIf } from "@/hooks/useGradebookWhatIf";
import { useStudentGradebookValues, type StudentEffectiveValue } from "@/hooks/useStudentGradebookValues";
import {
  evaluateGradingPolicy,
  type GradebookGradingPolicyV1,
  type GradingPolicyEvaluation,
  type ModifierState,
  type ProjectionMode
} from "@/lib/gradebookGradingPolicy";
import { nextModifierState, policyColumnsFrom, policyValuesFrom, uncappedHeadline } from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

export type StudentPolicyState = {
  policy: GradebookGradingPolicyV1;
  evaluation: GradingPolicyEvaluation;
  /** The headline with caps cleared, when a cap lowers it ("cap from A"). */
  uncappedGrade: string | null;
  projectionMode: ProjectionMode;
  setProjectionMode: (mode: ProjectionMode) => void;
  modifierOverrides: Record<string, ModifierState>;
  /** Simulate the next state of a lifting modifier (available, earned, forfeited). */
  cycleModifier: (modifierId: string) => void;
};

export type StudentGradebookState = {
  private_profile_id: string;
  whatIfEnabled: boolean;
  /** Visible columns, in no particular order. */
  columns: GradebookColumn[];
  columnsById: Map<number, GradebookColumn>;
  valueOf: (columnId: number) => StudentEffectiveValue;
  /** Changes whenever a grade or a hypothetical value changes. */
  version: number;
  /** Null when the gradebook has no ladder. */
  policy: StudentPolicyState | null;
  /** Some What-If value or modifier simulation is active. */
  hasSimulation: boolean;
  resetSimulation: () => void;
};

const StudentGradebookContext = createContext<StudentGradebookState | null>(null);

export function useStudentGradebook(): StudentGradebookState {
  const ctx = useContext(StudentGradebookContext);
  if (!ctx) throw new Error("useStudentGradebook must be used within StudentGradebookProvider");
  return ctx;
}

/**
 * Everything the redesigned student gradebook shares: the student's effective scores (What-If
 * included), and with a ladder, its evaluation under the chosen projection and simulated
 * modifiers. One evaluation feeds the standing strip, the modifiers bar and the ladder, so they
 * can never disagree.
 */
export function StudentGradebookProvider({
  policy,
  columns,
  private_profile_id,
  whatIfEnabled,
  children
}: {
  policy: GradebookGradingPolicyV1 | null;
  columns: GradebookColumn[];
  private_profile_id: string;
  whatIfEnabled: boolean;
  children: ReactNode;
}) {
  const { valueOf, version } = useStudentGradebookValues(private_profile_id, whatIfEnabled);
  const whatIf = useGradebookWhatIf();
  const [projectionChoice, setProjectionMode] = useState<ProjectionMode | null>(null);
  const [modifierOverrides, setModifierOverrides] = useState<Record<string, ModifierState>>({});
  const projectionMode: ProjectionMode = projectionChoice ?? policy?.bonus_projection_mode ?? "assume_available";

  const columnsById = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const policyColumns = useMemo(() => policyColumnsFrom(columns), [columns]);
  const values = useMemo(
    () => policyValuesFrom(columns, valueOf),
    // valueOf changes with `version`.
    [columns, valueOf]
  );

  const evaluation = useMemo(
    () => (policy ? evaluateGradingPolicy(policy, policyColumns, values, { projectionMode, modifierOverrides }) : null),
    [policy, policyColumns, values, projectionMode, modifierOverrides]
  );
  const uncappedGrade = useMemo(
    () =>
      policy && evaluation?.triageFlags.capped
        ? uncappedHeadline(policy, policyColumns, values, { projectionMode, modifierOverrides })
        : null,
    [policy, evaluation, policyColumns, values, projectionMode, modifierOverrides]
  );

  const cycleModifier = useCallback(
    (modifierId: string) => {
      const current = evaluation?.modifiers.find((m) => m.id === modifierId);
      if (!current || !policy) return;
      const next = nextModifierState(current.state);
      // What the modifier would be with no simulation: when the cycle comes back to it, drop the
      // override so the page shows "no simulation" again.
      const natural = evaluateGradingPolicy(policy, policyColumns, values, {
        projectionMode,
        modifierOverrides: Object.fromEntries(Object.entries(modifierOverrides).filter(([id]) => id !== modifierId))
      }).modifiers.find((m) => m.id === modifierId)?.state;
      setModifierOverrides((prev) => {
        const copy = { ...prev };
        if (next === natural) delete copy[modifierId];
        else copy[modifierId] = next;
        return copy;
      });
    },
    [evaluation, policy, policyColumns, values, projectionMode, modifierOverrides]
  );

  const hasSimulation =
    Object.keys(modifierOverrides).length > 0 || (whatIfEnabled && whatIf.getUserSetColumnIds().length > 0);
  const resetSimulation = useCallback(() => {
    setModifierOverrides({});
    whatIf.clearAll();
  }, [whatIf]);

  const value = useMemo<StudentGradebookState>(
    () => ({
      private_profile_id,
      whatIfEnabled,
      columns,
      columnsById,
      valueOf,
      version,
      policy:
        policy && evaluation
          ? {
              policy,
              evaluation,
              uncappedGrade,
              projectionMode,
              setProjectionMode,
              modifierOverrides,
              cycleModifier
            }
          : null,
      hasSimulation,
      resetSimulation
    }),
    [
      private_profile_id,
      whatIfEnabled,
      columns,
      columnsById,
      valueOf,
      version,
      policy,
      evaluation,
      uncappedGrade,
      projectionMode,
      modifierOverrides,
      cycleModifier,
      hasSimulation,
      resetSimulation
    ]
  );

  return <StudentGradebookContext.Provider value={value}>{children}</StudentGradebookContext.Provider>;
}
