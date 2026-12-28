"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { ScalePill, TonePill } from "@/components/gradebook/TonePill";
import { SpokenValue } from "@/components/ui/spoken-value";
import { useGradebookController } from "@/hooks/useGradebook";
import { isColumnClosed, resolveScaleEntry } from "@/lib/gradebookGradingPolicy";
import { scaleForColumn } from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { chakra } from "@chakra-ui/react";
import { useMemo } from "react";
import { useStudentGradebook } from "./studentGradebookContext";

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

/**
 * One column's value for the current student, compact: a scale label as a pill, else the render
 * expression's output, else the score (with "/max" unless the column hides it). Used where a
 * whole card would be too much: KPI cards, collapsed group headers, the topic matrix.
 */
export function StudentColumnValue({ column, size = "sm" }: { column: GradebookColumn; size?: "sm" | "md" | "lg" }) {
  const { valueOf, bindingNow } = useStudentGradebook();
  const renderer = useGradebookController().getRendererForColumn(column.id);
  const scale = useMemo(() => scaleForColumn(column), [column]);
  const v = valueOf(column.id);

  if (v.score === null) {
    const isClosedMissing = !v.is_excused && (v.is_missing || isColumnClosed(column, bindingNow.getTime()));
    const label = v.is_excused ? "Excused" : isClosedMissing ? "Missing" : "Upcoming";
    return (
      <TonePill tone={isClosedMissing ? "danger" : "neutral"} size={size}>
        {label}
      </TonePill>
    );
  }
  const isMissing = !v.is_excused && v.is_missing;
  const entry = resolveScaleEntry(scale, v.score);
  const showMax = column.show_max_score !== false && column.max_score != null;
  const pointsPhrase = showMax ? `${round2(v.score)} of ${column.max_score} points` : `${round2(v.score)} points`;
  if (entry) {
    if (isMissing) {
      return (
        <ReportBlock>
          <TonePill tone="danger" size={size}>
            Missing
          </TonePill>
        </ReportBlock>
      );
    }
    return (
      <ReportBlock>
        <ScalePill
          entry={entry}
          size={size}
          title={v.isWhatIf ? `${pointsPhrase} (simulated)` : pointsPhrase}
          boxShadow={v.isWhatIf ? "0 0 0 2px var(--chakra-colors-blue-solid)" : undefined}
          data-what-if={v.isWhatIf ? "" : undefined}
        >
          {v.isWhatIf && <chakra.span srOnly> (simulated)</chakra.span>}
        </ScalePill>
      </ReportBlock>
    );
  }
  const rendered = column.render_expression
    ? renderer({
        score: v.score,
        score_override: null,
        is_missing: v.is_missing,
        is_excused: v.is_excused,
        is_droppable: false,
        released: v.released,
        max_score: column.max_score ?? 100
      })
    : null;
  const hasRendered = rendered !== null && rendered !== undefined && rendered !== "";
  if (!hasRendered && isMissing) {
    return (
      <ReportBlock>
        <TonePill tone="danger" size={size}>
          Missing
        </TonePill>
      </ReportBlock>
    );
  }
  const text = hasRendered ? rendered : `${round2(v.score)}${showMax ? `/${column.max_score}` : ""}`;
  const spoken =
    hasRendered && (typeof rendered === "string" || typeof rendered === "number")
      ? `${rendered}, ${pointsPhrase}`
      : pointsPhrase;
  return (
    <ReportBlock>
      <chakra.span
        fontWeight="bold"
        fontSize={size === "lg" ? "xl" : size === "md" ? "md" : "sm"}
        whiteSpace="nowrap"
        color={v.isWhatIf ? "fg.info" : undefined}
      >
        <SpokenValue spoken={spoken}>{text}</SpokenValue>
      </chakra.span>
    </ReportBlock>
  );
}
