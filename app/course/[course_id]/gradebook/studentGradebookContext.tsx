"use client";

import { useGradebookWhatIf } from "@/hooks/useGradebookWhatIf";
import {
  usePolicyBindingNow,
  useStudentGradebookValues,
  type StudentEffectiveValue
} from "@/hooks/useStudentGradebookValues";
import {
  compileGradingPolicy,
  type GradebookGradingPolicyV1,
  type GradingPolicyEvaluation,
  type ModifierState,
  type ProjectionMode
} from "@/lib/gradebookGradingPolicy";
import { nextModifierState, policyColumnsFrom, policyValuesFrom } from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

export type StudentPolicyState = {
  policy: GradebookGradingPolicyV1;
  evaluation: GradingPolicyEvaluation;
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
const EMPTY_OVERRIDES: Record<string, ModifierState> = Object.freeze(Object.create(null));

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
  const [modifierOverrides, setModifierOverrides] = useState<Record<string, ModifierState>>(() => Object.create(null));
  const projectionMode: ProjectionMode = projectionChoice ?? policy?.bonus_projection_mode ?? "assume_available";
  const bindingNow = usePolicyBindingNow(policy);

  const columnsById = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const evaluate = useMemo(
    () => (policy ? compileGradingPolicy(policy, policyColumnsFrom(columns)) : null),
    [policy, columns]
  );
  const values = useMemo(
    () => (evaluate ? policyValuesFrom(columns, valueOf) : {}),
    // valueOf changes with `version`.
    [columns, valueOf, evaluate]
  );

  const activeModifierOverrides = whatIfEnabled ? modifierOverrides : EMPTY_OVERRIDES;

  const evaluation = useMemo(
    () => evaluate?.(values, { projectionMode, modifierOverrides: activeModifierOverrides, now: bindingNow }) ?? null,
    [evaluate, values, projectionMode, activeModifierOverrides, bindingNow]
  );

  const cycleModifier = useCallback(
    (modifierId: string) => {
      if (!whatIfEnabled) return;
      const current = evaluation?.modifiers.find((m) => m.id === modifierId);
      if (!current || !evaluate) return;
      const next = nextModifierState(current.state);
      // What the modifier would be with no simulation: when the cycle comes back to it, drop the
      // override so the page shows "no simulation" again.
      const withoutId: Record<string, ModifierState> = Object.assign(Object.create(null), modifierOverrides);
      delete withoutId[modifierId];
      const natural = evaluate(values, {
        projectionMode,
        now: bindingNow,
        modifierOverrides: withoutId
      }).modifiers.find((m) => m.id === modifierId)?.state;
      setModifierOverrides((prev) => {
        const copy: Record<string, ModifierState> = Object.assign(Object.create(null), prev);
        if (next === natural) delete copy[modifierId];
        else copy[modifierId] = next;
        return copy;
      });
    },
    [whatIfEnabled, evaluation, evaluate, values, projectionMode, modifierOverrides, bindingNow]
  );

  const hasSimulation =
    whatIfEnabled && (Object.keys(modifierOverrides).length > 0 || whatIf.getUserSetColumnIds().length > 0);
  const resetSimulation = useCallback(() => {
    setModifierOverrides(Object.create(null));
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
              projectionMode,
              setProjectionMode,
              modifierOverrides: activeModifierOverrides,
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
      projectionMode,
      activeModifierOverrides,
      cycleModifier,
      hasSimulation,
      resetSimulation
    ]
  );

  return <StudentGradebookContext.Provider value={value}>{children}</StudentGradebookContext.Provider>;
}
