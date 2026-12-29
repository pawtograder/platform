"use client";

import { useGradebookController, useGradebookTopics } from "@/hooks/useGradebook";
import { useGradebookWhatIf } from "@/hooks/useGradebookWhatIf";
import {
  usePolicyBindingNow,
  useStudentGradebookValues,
  type StudentEffectiveValue
} from "@/hooks/useStudentGradebookValues";
import {
  collectGradingPolicyPatterns,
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
  /** Current clock advancing automatically as `closes_at` / `binding_from` deadlines pass. */
  bindingNow: Date;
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

type HiddenPatternsFetchStatus = "idle" | "loading" | "loaded" | "error";
type HiddenPatternEntry = { pattern: string; hidden_count: number };
type HiddenPatternsState = {
  key: string | null;
  status: HiddenPatternsFetchStatus;
  entries: HiddenPatternEntry[];
};

const HIDDEN_PATTERNS_MAX_AUTO_RETRIES = 3;
const HIDDEN_PATTERNS_RETRY_BASE_MS = 1000;
const SINGLE_CHAR_WILDCARD_POOL = "0123456789abcdefghijklmnopqrstuvwxyz_~";

function isWildcardPattern(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

export function synthesizeHiddenSlug(pattern: string, index: number, existingSlugs: ReadonlySet<string>): string {
  if (!isWildcardPattern(pattern)) return pattern;
  if (pattern.includes("*")) {
    let nonce = index;
    while (true) {
      const base = pattern.replace(/\*/g, `__hidden_${nonce}__`);
      if (!base.includes("?")) {
        if (!existingSlugs.has(base)) return base;
      } else {
        for (let offset = 0; offset < SINGLE_CHAR_WILDCARD_POOL.length; offset++) {
          const ch = SINGLE_CHAR_WILDCARD_POOL[(nonce + offset) % SINGLE_CHAR_WILDCARD_POOL.length];
          const candidate = base.replace(/\?/g, ch);
          if (!existingSlugs.has(candidate)) return candidate;
        }
      }
      nonce++;
    }
  }
  for (let offset = 0; offset < SINGLE_CHAR_WILDCARD_POOL.length; offset++) {
    const ch = SINGLE_CHAR_WILDCARD_POOL[(index + offset) % SINGLE_CHAR_WILDCARD_POOL.length];
    const candidate = pattern.replace(/\?/g, ch);
    if (!existingSlugs.has(candidate)) return candidate;
  }
  // Fallback beyond the ASCII slug pool: any single Unicode code unit matches `?` in glob matching.
  for (let code = 0xe000; code <= 0xf8ff; code++) {
    const candidate = pattern.replace(/\?/g, String.fromCharCode(code));
    if (!existingSlugs.has(candidate)) return candidate;
  }
  return pattern.replace(/\?/g, "_");
}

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
  const wildcardPatterns = useMemo(
    () => (policy ? collectGradingPolicyPatterns(policy).filter(isWildcardPattern) : []),
    [policy]
  );
  const columnsKey = useMemo(() => columns.map((c) => `${c.id}:${c.slug ?? ""}`).join("|"), [columns]);
  const policyKey = useMemo(() => (policy ? JSON.stringify(policy) : ""), [policy]);
  const hiddenFetchKey = policy && gradebookId ? `${gradebookId}:${policyKey}:${columnsKey}` : null;
  const [hiddenPatternsState, setHiddenPatternsState] = useState<HiddenPatternsState>({
    key: null,
    status: "idle",
    entries: []
  });

  // Under student RLS, unreleased instructor_only columns are excluded from gradebook_columns
  // queries. Query the privacy-safe server RPC that returns only policy patterns matching hidden
  // columns (plus count) so partial wildcards mark affected tiers indeterminate without leaking
  // hidden column names, slugs, or scores. While loading or on transient RPC error, keep wildcard
  // patterns unresolved and retry automatically with bounded backoff plus focus/online recovery.
  useEffect(() => {
    if (!hiddenFetchKey || !gradebookId) {
      setHiddenPatternsState({ key: null, status: "idle", entries: [] });
      return;
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let autoRetries = 0;
    let inFlight = false;
    let loaded = false;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleAutoRetry = () => {
      if (cancelled || autoRetries >= HIDDEN_PATTERNS_MAX_AUTO_RETRIES) return;
      const delay = HIDDEN_PATTERNS_RETRY_BASE_MS * Math.pow(2, autoRetries);
      autoRetries += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void fetchHiddenPatterns();
      }, delay);
    };

    const fetchHiddenPatterns = async () => {
      if (cancelled || inFlight || loaded) return;
      inFlight = true;
      clearRetryTimer();
      setHiddenPatternsState((prev) =>
        prev.key === hiddenFetchKey && prev.status === "loading"
          ? prev
          : { key: hiddenFetchKey, status: "loading", entries: [] }
      );
      try {
        const supabase = createClient();
        if (typeof supabase?.rpc !== "function") {
          if (!cancelled) {
            setHiddenPatternsState({ key: hiddenFetchKey, status: "error", entries: [] });
          }
          return;
        }
        const { data, error } = await supabase.rpc("gradebook_policy_hidden_patterns", {
          p_gradebook_id: gradebookId
        });
        if (cancelled) return;
        if (error || !Array.isArray(data)) {
          setHiddenPatternsState({ key: hiddenFetchKey, status: "error", entries: [] });
          scheduleAutoRetry();
          return;
        }
        const parsed = data
          .filter(
            (row): row is HiddenPatternEntry =>
              Boolean(row) &&
              typeof row === "object" &&
              typeof (row as { pattern?: unknown }).pattern === "string" &&
              typeof (row as { hidden_count?: unknown }).hidden_count === "number" &&
              (row as { hidden_count: number }).hidden_count > 0
          )
          .map((row) => ({ pattern: row.pattern, hidden_count: Math.min(row.hidden_count, 100) }));
        loaded = true;
        setHiddenPatternsState({ key: hiddenFetchKey, status: "loaded", entries: parsed });
      } catch {
        if (cancelled) return;
        setHiddenPatternsState({ key: hiddenFetchKey, status: "error", entries: [] });
        scheduleAutoRetry();
      } finally {
        inFlight = false;
      }
    };

    void fetchHiddenPatterns();

    const onRecoveryEvent = () => {
      if (cancelled || loaded || inFlight) return;
      void fetchHiddenPatterns();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onRecoveryEvent);
      window.addEventListener("online", onRecoveryEvent);
    }

    return () => {
      cancelled = true;
      clearRetryTimer();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onRecoveryEvent);
        window.removeEventListener("online", onRecoveryEvent);
      }
    };
  }, [hiddenFetchKey, gradebookId]);

  const hiddenPatternsStatus: HiddenPatternsFetchStatus =
    hiddenFetchKey === null
      ? "idle"
      : hiddenPatternsState.key === hiddenFetchKey
        ? hiddenPatternsState.status
        : "loading";
  const hiddenPatterns = useMemo<HiddenPatternEntry[]>(() => {
    if (hiddenFetchKey === null) return [];
    if (hiddenPatternsStatus === "loaded") {
      return hiddenPatternsState.key === hiddenFetchKey ? hiddenPatternsState.entries : [];
    }
    return wildcardPatterns.map((pattern) => ({ pattern, hidden_count: 1 }));
  }, [hiddenFetchKey, hiddenPatternsStatus, hiddenPatternsState, wildcardPatterns]);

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
    if (hiddenFromCache.length === 0 && hiddenPatterns.length > 0) {
      let synthId = -1;
      for (const entry of hiddenPatterns) {
        for (let i = 0; i < entry.hidden_count; i++) {
          const slug = synthesizeHiddenSlug(entry.pattern, i, existingSlugs);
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
        ? new Set(hiddenPatterns.filter((e) => !isWildcardPattern(e.pattern)).map((e) => e.pattern))
        : new Set<string>();
    const visibleWithUncertainty =
      exactHiddenSlugs.size > 0
        ? columns.map((c) => (exactHiddenSlugs.has(c.slug) ? { ...c, unavailable: true } : c))
        : columns;
    return policyColumnsFrom([...visibleWithUncertainty, ...hiddenFromCache, ...syntheticHidden]);
  }, [columns, allGradebookColumns, hiddenPatterns]);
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
      bindingNow,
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
      bindingNow,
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
