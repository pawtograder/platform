"use client";

import type { GradebookController } from "@/hooks/useGradebook";
import { evaluateGradingPolicy, resolveScaleEntry, type GradebookGradingPolicyV1 } from "@/lib/gradebookGradingPolicy";
import {
  policyColumnsFrom,
  policyValuesFrom,
  scaleForColumn,
  triageFiltersFor,
  type StudentCellValue,
  type StudentTriage,
  type TriageFilterId
} from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { Button, chakra, HStack, Text } from "@chakra-ui/react";
import { useMemo } from "react";

/** A staff member's view of one student's cell, as the solver reads it (override first). */
export function staffCellValue(
  controller: GradebookController,
  columnId: number,
  studentId: string
): StudentCellValue | undefined {
  const g = controller.getGradebookColumnStudent(columnId, studentId);
  if (!g) return undefined;
  return { score: g.score_override ?? g.score ?? null, is_missing: g.is_missing, is_excused: g.is_excused };
}

/**
 * Every student's ladder evaluation and scale flags, for the triage chips and the inspector.
 * Recomputed only when the gradebook's data ticks (`epoch`), the columns, or the policy change.
 */
export function useStudentTriage({
  controller,
  studentIds,
  columns,
  policy,
  epoch
}: {
  controller: GradebookController;
  studentIds: string[];
  columns: GradebookColumn[];
  policy: GradebookGradingPolicyV1 | null;
  /** Changes whenever any grade changes. */
  epoch: number;
}): Map<string, StudentTriage> {
  return useMemo(() => {
    const map = new Map<string, StudentTriage>();
    const policyColumns = policy ? policyColumnsFrom(columns) : [];
    const scaled = columns
      .map((c) => ({ column: c, scale: scaleForColumn(c) }))
      .filter(
        (x): x is { column: GradebookColumn; scale: NonNullable<ReturnType<typeof scaleForColumn>> } => !!x.scale
      );
    for (const sid of studentIds) {
      const valueOf = (id: number) => staffCellValue(controller, id, sid);
      const evaluation = policy
        ? evaluateGradingPolicy(policy, policyColumns, policyValuesFrom(columns, valueOf))
        : null;
      let scaledDanger = false;
      let scaledWarning = false;
      for (const { column, scale } of scaled) {
        const tone = resolveScaleEntry(scale, valueOf(column.id)?.score ?? null)?.tone;
        if (tone === "danger") scaledDanger = true;
        if (tone === "warning") scaledWarning = true;
      }
      const missing = columns.some((c) => valueOf(c.id)?.is_missing === true);
      map.set(sid, { evaluation, scaledDanger, scaledWarning, missing });
    }
    return map;
    // `epoch` is the change signal for the controller's mutable data.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, studentIds, columns, policy, epoch]);
}

/**
 * Quick filters over the instructor table: students whose top grade needs a modifier, who are
 * capped, who have an unmet item, and so on, each with a live count. Picking one filters the rows.
 */
export function InstructorTriageBar({
  triage,
  hasPolicy,
  active,
  onChange
}: {
  triage: Map<string, StudentTriage>;
  hasPolicy: boolean;
  active: TriageFilterId;
  onChange: (id: TriageFilterId) => void;
}) {
  const filters = triageFiltersFor(hasPolicy);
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
            opacity={!isActive && count === 0 ? 0.6 : 1}
            data-triage-filter={f.id}
          >
            {f.label}
            <chakra.span fontFamily="mono" fontSize="2xs" opacity={0.8} ms={1}>
              {count}
            </chakra.span>
          </Button>
        );
      })}
    </HStack>
  );
}
