"use client";

import { useGradebookTopics, type GradebookController } from "@/hooks/useGradebook";
import { usePolicyBindingNow } from "@/hooks/useStudentGradebookValues";
import {
  compileGradingPolicy,
  isColumnClosed,
  resolveScaleEntry,
  type GradebookColumnScaleV1,
  type GradebookGradingPolicyV1
} from "@/lib/gradebookGradingPolicy";
import {
  cannotReachFiltersFor,
  policyValuesFrom,
  scaleForColumn,
  triageFiltersFor,
  type StudentCellValue,
  type StudentTriage,
  type TriageFilterId
} from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { Button, chakra, HStack, Icon, NativeSelect, Text } from "@chakra-ui/react";
import { useMemo } from "react";
import { LuSlidersHorizontal } from "react-icons/lu";

export type GradebookScales = ReadonlyMap<number, GradebookColumnScaleV1 | null>;

export function useGradebookScales(columns: GradebookColumn[]): GradebookScales {
  return useMemo(() => new Map(columns.map((column) => [column.id, scaleForColumn(column)])), [columns]);
}

export function staffStudentValues(controller: GradebookController, studentId: string): Map<number, StudentCellValue> {
  return new Map(
    controller.getColumnsForStudent(studentId).map((grade) => [
      grade.gradebook_column_id,
      {
        score: grade.score_override ?? grade.score ?? null,
        score_override: grade.score_override ?? null,
        is_missing: grade.is_missing,
        is_excused: grade.is_excused
      }
    ])
  );
}

function sameValues(a: Map<number, StudentCellValue>, b: Map<number, StudentCellValue>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, value] of a) {
    const other = b.get(id);
    if (
      !other ||
      value.score !== other.score ||
      value.is_missing !== other.is_missing ||
      value.is_excused !== other.is_excused
    )
      return false;
  }
  return true;
}

/**
 * Classify columns that are retake attempts on rule-driven ("best" / "latest") topics:
 * - `attemptColumnIds`: leaving one attempt blank after it closes is not Missing Work when other attempts cover the topic.
 * - `supersededAttemptColumnIds`: when a standing column exists for a "best" / "latest" topic, triage and
 *   attention lists read the standing rather than superseded attempts (e.g. a Below Pass or missing earlier
 *   attempt superseded by a later attempt).
 * Recurring milestone topics with a custom/manual standing (`standing_rule == null`) stay out of both sets
 * so each member column remains active.
 */
export function topicAttemptColumnSets(
  columns: ReadonlyArray<Pick<GradebookColumn, "id" | "topic_id">>,
  topics: ReadonlyArray<{ id: number; standing_rule: string | null; standing_column_id: number | null }>
): { attemptColumnIds: Set<number>; supersededAttemptColumnIds: Set<number> } {
  const attemptColumnIds = new Set<number>();
  const supersededAttemptColumnIds = new Set<number>();
  const attemptTopicIds = new Set(
    topics.filter((t) => t.standing_rule === "best" || t.standing_rule === "latest").map((t) => t.id)
  );
  const supersededTopicIds = new Set(
    topics
      .filter((t) => (t.standing_rule === "best" || t.standing_rule === "latest") && t.standing_column_id != null)
      .map((t) => t.id)
  );
  const standingColumnIds = new Set(topics.map((t) => t.standing_column_id).filter((id): id is number => id != null));
  for (const column of columns) {
    if (column.topic_id != null && !standingColumnIds.has(column.id) && attemptTopicIds.has(column.topic_id)) {
      attemptColumnIds.add(column.id);
      if (supersededTopicIds.has(column.topic_id)) supersededAttemptColumnIds.add(column.id);
    }
  }
  return { attemptColumnIds, supersededAttemptColumnIds };
}

/** Prepare once per policy or column change and reuse evaluations for students whose scores did not change. */
export function useStudentTriage({
  controller,
  studentIds,
  columns,
  scales,
  policy,
  epoch,
  enabled
}: {
  controller: GradebookController;
  studentIds: string[];
  columns: GradebookColumn[];
  scales: GradebookScales;
  policy: GradebookGradingPolicyV1 | null;
  epoch: number;
  enabled: boolean;
}): Map<string, StudentTriage> {
  const topics = useGradebookTopics();
  const bindingNow = usePolicyBindingNow(policy, enabled, columns);
  const evaluateRoster = useMemo(() => {
    const cache = new Map<string, { values: Map<number, StudentCellValue>; triage: StudentTriage }>();
    const policyColumns = columns
      .filter((column) => column.slug)
      .map((column) => ({ ...column, scale: scales.get(column.id) }));
    const parsedScales = new Map(policyColumns.map((column) => [column.slug, column.scale ?? null]));
    const evaluate = policy ? compileGradingPolicy(policy, policyColumns, parsedScales, topics) : null;
    const { attemptColumnIds, supersededAttemptColumnIds } = topicAttemptColumnSets(columns, topics);
    const deadlineDates = [
      ...(policy?.shared_retake_budgets?.flatMap((budget) =>
        budget.binding_from ? [Date.parse(budget.binding_from)] : []
      ) ?? []),
      ...columns.flatMap((c) => (c.closes_at ? [Date.parse(c.closes_at)] : []))
    ].filter(Number.isFinite);
    let bindingCount = 0;
    return (ids: string[], now: Date) => {
      const result = new Map<string, StudentTriage>();
      const nowMs = now.getTime();
      const currentBindingCount = deadlineDates.filter((date) => date <= nowMs).length;
      if (currentBindingCount !== bindingCount) cache.clear();
      bindingCount = currentBindingCount;
      for (const sid of ids) {
        const values = staffStudentValues(controller, sid);
        const cached = cache.get(sid);
        if (cached && sameValues(values, cached.values)) {
          result.set(sid, cached.triage);
          continue;
        }
        const evaluation =
          evaluate?.(
            policyValuesFrom(columns, (id) => values.get(id)),
            { now, topics }
          ) ?? null;
        let scaledDanger = false;
        let scaledWarning = false;
        let missing = false;
        const valuesBySlug = new Map<string, StudentCellValue>();
        for (const column of columns) {
          const value = values.get(column.id);
          if (column.slug && value) valuesBySlug.set(column.slug, value);
          if (value?.is_excused) continue;
          if (supersededAttemptColumnIds.has(column.id)) continue;
          const closedBlank = isColumnClosed(column, nowMs) && value?.score == null;
          if (
            value?.is_missing ||
            (closedBlank && !column.optional_for_completeness && !attemptColumnIds.has(column.id))
          ) {
            missing = true;
            continue;
          }
          const tone = resolveScaleEntry(scales.get(column.id), value?.score ?? null)?.tone;
          if (tone === "danger") scaledDanger = true;
          if (tone === "warning") scaledWarning = true;
        }
        const triage = { evaluation, scaledDanger, scaledWarning, missing, valuesBySlug };
        cache.set(sid, { values, triage });
        result.set(sid, triage);
      }
      for (const sid of cache.keys()) {
        if (!result.has(sid)) cache.delete(sid);
      }
      return result;
    };
  }, [controller, columns, policy, scales, topics]);
  return useMemo(
    () => evaluateRoster(enabled ? studentIds : [], bindingNow),
    // The epoch invalidates the result when the mutable controller receives new grades.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [evaluateRoster, enabled, studentIds, epoch, bindingNow]
  );
}

/**
 * Quick filters over the instructor table: students whose top grade needs a modifier, who are
 * capped, who have an unmet item, and so on, each with a live count. Picking one filters the rows.
 */
export function InstructorTriageBar({
  triage,
  hasPolicy,
  policy,
  columns,
  active,
  onChange,
  onConfigure
}: {
  triage: Map<string, StudentTriage>;
  hasPolicy: boolean;
  /** When supplied, hides modifier-specific chips absent from the policy or uses `policy.triage_filters`. */
  policy?: GradebookGradingPolicyV1 | null;
  columns?: GradebookColumn[];
  active: TriageFilterId;
  onChange: (id: TriageFilterId) => void;
  /** When provided (gradebook managers), renders a Configure button to edit triage filter JSON. */
  onConfigure?: () => void;
}) {
  const filters = triageFiltersFor(policy !== undefined ? policy : hasPolicy, columns);
  const cannotReachFilters = policy ? cannotReachFiltersFor(policy) : [];
  const activeCannotReach = cannotReachFilters.some((f) => f.id === active) ? active : "";
  const all = [...triage.values()];
  return (
    <HStack role="group" aria-label="Triage filters" gap={1.5} flexWrap="wrap" py={2} px={2}>
      <Text fontSize="xs" fontWeight="bold" color="fg.muted" textTransform="uppercase" letterSpacing="wider" mr={1}>
        Triage
      </Text>
      {filters.map((f) => {
        const count = all.filter(f.test).length;
        const isActive = active === f.id;
        return (
          <Button
            key={f.id}
            size="xs"
            borderRadius="full"
            variant={isActive ? "solid" : "outline"}
            colorPalette={isActive ? "blue" : "gray"}
            aria-pressed={isActive}
            onClick={() => onChange(f.id)}
            data-triage-filter={f.id}
          >
            {f.label}
            <chakra.span fontFamily="mono" fontSize="2xs" ms={1}>
              {count}
            </chakra.span>
          </Button>
        );
      })}
      {cannotReachFilters.length > 0 && (
        <NativeSelect.Root size="xs" w="auto" maxW="240px">
          <NativeSelect.Field
            aria-label="Filter by unreachable grade tier"
            data-triage-cannot-reach=""
            value={activeCannotReach}
            borderRadius="full"
            borderColor={activeCannotReach ? "blue.solid" : undefined}
            bg={activeCannotReach ? "blue.subtle" : undefined}
            fontWeight={activeCannotReach ? "semibold" : undefined}
            onChange={(e) => onChange(e.target.value ? (e.target.value as TriageFilterId) : "all")}
          >
            <option value="">Cannot reach tier…</option>
            {cannotReachFilters.map((f) => {
              const count = all.filter(f.test).length;
              return (
                <option key={f.id} value={f.id}>
                  {f.label} ({count})
                </option>
              );
            })}
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
      )}
      {onConfigure && (
        <Button
          size="2xs"
          variant="ghost"
          colorPalette="gray"
          ms="auto"
          onClick={onConfigure}
          aria-label="Configure gradebook display and triage"
        >
          <Icon as={LuSlidersHorizontal} mr={1} />
          Configure
        </Button>
      )}
    </HStack>
  );
}
