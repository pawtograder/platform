"use client";

import { useGradebookController, useGradebookTopics } from "@/hooks/useGradebook";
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
import { createClient } from "@/utils/supabase/client";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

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
  const gradebookController = useGradebookController();
  const topics = useGradebookTopics();
  const whatIf = useGradebookWhatIf();
  const [projectionChoice, setProjectionMode] = useState<ProjectionMode | null>(null);
  const [modifierOverrides, setModifierOverrides] = useState<Record<string, ModifierState>>(() => Object.create(null));
  const projectionMode: ProjectionMode = projectionChoice ?? policy?.bonus_projection_mode ?? "assume_available";
  const bindingNow = usePolicyBindingNow(policy, true, columns);

  const columnsById = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const allGradebookColumns = gradebookController?.gradebook_columns?.rows;
  const gradebookId = gradebookController?.gradebook_id;
  const [hiddenPatternSummary, setHiddenPatternSummary] = useState<Array<{ pattern: string; hidden_count: number }>>(
    []
  );

  // Under student RLS, unreleased instructor_only columns are excluded from gradebook_columns
  // queries. Query the privacy-safe server RPC that returns only policy patterns matching hidden
  // columns (plus count) so partial wildcards mark affected tiers indeterminate without leaking
  // hidden column names, slugs, or scores.
  useEffect(() => {
    if (!policy || !gradebookId) {
      setHiddenPatternSummary([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const supabase = createClient();
        if (typeof supabase?.rpc !== "function") return;
        const { data, error } = await supabase.rpc("gradebook_policy_hidden_patterns", {
          p_gradebook_id: gradebookId
        });
        if (cancelled || error || !Array.isArray(data)) return;
        const parsed = data
          .filter(
            (row): row is { pattern: string; hidden_count: number } =>
              Boolean(row) &&
              typeof row === "object" &&
              typeof (row as { pattern?: unknown }).pattern === "string" &&
              typeof (row as { hidden_count?: unknown }).hidden_count === "number" &&
              (row as { hidden_count: number }).hidden_count > 0
          )
          .map((row) => ({ pattern: row.pattern, hidden_count: Math.min(row.hidden_count, 100) }));
        setHiddenPatternSummary(parsed);
      } catch {
        // Ignore in offline/mocked environments
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [policy, gradebookId, columns]);

  const solverColumns = useMemo(() => {
    const visibleIds = new Set(columns.map((c) => c.id));
    const visibleSlugs = new Set(columns.map((c) => c.slug));
    const hiddenFromCache = (allGradebookColumns ?? [])
      .filter((c) => !visibleIds.has(c.id))
      .map((c) => ({ ...c, unavailable: true }));
    const existingSlugs = new Set([...visibleSlugs, ...hiddenFromCache.map((c) => c.slug)]);
    const syntheticHidden: Array<{
      id: number;
      slug: string;
      name: string;
      max_score: number | null;
      is_locked: boolean;
      closes_at: string | null;
      optional_for_completeness: boolean;
      scale: null;
      render_expression: null;
      unavailable: boolean;
    }> = [];
    // Only synthesize placeholders when the local controller cache does not already include hidden
    // columns (student view under RLS). Staff preview already sees hidden columns in cache.
    if (hiddenFromCache.length === 0 && hiddenPatternSummary.length > 0) {
      let synthId = -1;
      for (const entry of hiddenPatternSummary) {
        for (let i = 0; i < entry.hidden_count; i++) {
          const slug = entry.pattern.includes("*") ? entry.pattern.replace(/\*/g, `__hidden_${i}__`) : entry.pattern;
          if (existingSlugs.has(slug)) continue;
          existingSlugs.add(slug);
          syntheticHidden.push({
            id: synthId--,
            slug,
            name: slug,
            max_score: null,
            is_locked: false,
            closes_at: null,
            optional_for_completeness: false,
            scale: null,
            render_expression: null,
            unavailable: true
          });
        }
      }
    }
    const exactHiddenSlugs =
      hiddenFromCache.length === 0
        ? new Set(hiddenPatternSummary.filter((e) => !e.pattern.includes("*")).map((e) => e.pattern))
        : new Set<string>();
    const visibleWithUncertainty =
      exactHiddenSlugs.size > 0
        ? columns.map((c) => (exactHiddenSlugs.has(c.slug) ? { ...c, unavailable: true } : c))
        : columns;
    return policyColumnsFrom([...visibleWithUncertainty, ...hiddenFromCache, ...syntheticHidden]);
  }, [columns, allGradebookColumns, hiddenPatternSummary]);
  const evaluate = useMemo(
    () => (policy ? compileGradingPolicy(policy, solverColumns, undefined, topics) : null),
    [policy, solverColumns, topics]
  );
  const values = useMemo(
    () => (evaluate ? policyValuesFrom(columns, valueOf) : {}),
    // valueOf changes with `version`.
    [columns, valueOf, evaluate]
  );

  const activeModifierOverrides = whatIfEnabled ? modifierOverrides : EMPTY_OVERRIDES;

  const evaluation = useMemo(
    () =>
      evaluate?.(values, {
        projectionMode,
        modifierOverrides: activeModifierOverrides,
        now: bindingNow,
        topics
      }) ?? null,
    [evaluate, values, projectionMode, activeModifierOverrides, bindingNow, topics]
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
