"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { TonePill } from "@/components/gradebook/TonePill";
import { useGradebookWhatIf } from "@/hooks/useGradebookWhatIf";
import { columnScaleOrNull, isColumnClosed, resolveScaleEntry } from "@/lib/gradebookGradingPolicy";
import {
  entryGlyph,
  isDiscreteScale,
  nextScaleValue,
  scaleForColumn,
  shortGroupLabel,
  summarizeStatusCounts,
  TONE_PALETTE,
  type TopicMatrix
} from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { Box, chakra, Heading, HStack, Input, Table, Text } from "@chakra-ui/react";
import { useRef, useState } from "react";
import { StudentColumnValue } from "./studentColumnValue";
import { useStudentGradebook } from "./studentGradebookContext";

function hasColumnDependencies(column: GradebookColumn) {
  const deps = column.dependencies as { gradebook_columns?: number[] } | null;
  return !!deps?.gradebook_columns?.length;
}

function MatrixCell({
  column,
  groupName,
  topicName
}: {
  column: GradebookColumn;
  groupName: string;
  topicName: string;
}) {
  const { valueOf, whatIfEnabled } = useStudentGradebook();
  const whatIf = useGradebookWhatIf();
  const [editingNumeric, setEditingNumeric] = useState(false);
  const [draft, setDraft] = useState("");
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const scale = scaleForColumn(column);
  const storedScale = columnScaleOrNull(column.scale);
  const v = valueOf(column.id);
  const entry = resolveScaleEntry(scale, v.score);
  const isClosedMissing = v.score === null && !v.is_excused && (v.is_missing || isColumnClosed(column));
  const tone = entry?.tone ?? (isClosedMissing ? "danger" : "neutral");
  const showMax = column.show_max_score !== false && column.max_score != null;
  const numericLabel = v.score !== null ? (showMax ? `${v.score}/${column.max_score}` : String(v.score)) : null;
  const glyph =
    v.score === null ? (v.is_excused ? "E" : isClosedMissing ? "✗" : "·") : entry ? entryGlyph(entry) : numericLabel!;
  const label =
    entry?.label ??
    (v.score === null ? (v.is_excused ? "Excused" : isClosedMissing ? "Missing" : "Upcoming") : numericLabel!);
  const baseEditable = whatIfEnabled && !hasColumnDependencies(column) && !v.isOverridden && !v.is_excused;
  const discrete = isDiscreteScale(storedScale, column.max_score);
  const editableDiscrete = baseEditable && discrete;
  const editableNumeric = baseEditable && !discrete;
  const palette = TONE_PALETTE[tone];
  const style = {
    minW: "2rem",
    px: 1.5,
    py: 0.5,
    borderRadius: "md",
    fontSize: "xs",
    fontWeight: "bold",
    bg: `${palette}.subtle`,
    color: `${palette}.fg`,
    boxShadow: v.isWhatIf ? "0 0 0 2px var(--chakra-colors-blue-solid)" : undefined
  } as const;
  const name = `${topicName}, ${groupName}: ${label}${v.isWhatIf ? " (simulated)" : ""}`;

  if (editableNumeric) {
    const commit = (raw: string) => {
      setEditingNumeric(false);
      const trimmed = raw.trim();
      if (trimmed === "") {
        whatIf.clearGrade(column.id);
        return;
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) return;
      if (v.actual !== null && parsed === v.actual) {
        whatIf.clearGrade(column.id);
      } else {
        whatIf.setWhatIfGrade(column.id, parsed, null);
      }
    };
    if (editingNumeric) {
      return (
        <ReportBlock>
          <Input
            type="number"
            size="2xs"
            w="4.5rem"
            textAlign="center"
            value={draft}
            autoFocus
            aria-label={`Simulate score for ${topicName}, ${groupName}`}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={(e) => commit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commit(draft);
                requestAnimationFrame(() => triggerButtonRef.current?.focus());
              } else if (e.key === "Escape") {
                e.preventDefault();
                setEditingNumeric(false);
                requestAnimationFrame(() => triggerButtonRef.current?.focus());
              }
            }}
          />
        </ReportBlock>
      );
    }
    return (
      <ReportBlock>
        <chakra.button
          ref={triggerButtonRef}
          type="button"
          cursor="pointer"
          borderWidth="1px"
          borderColor="transparent"
          _hover={{ borderColor: `${palette}.emphasized` }}
          _focusVisible={{ outline: "2px solid", outlineColor: "blue.focusRing", outlineOffset: "1px" }}
          title={`${column.name}: ${label}. Click to simulate a score.`}
          aria-label={`${name}. Click to simulate a score`}
          onClick={() => {
            setDraft(v.score != null ? String(v.score) : "");
            setEditingNumeric(true);
          }}
          {...style}
        >
          <chakra.span aria-hidden="true">{glyph}</chakra.span>
        </chakra.button>
      </ReportBlock>
    );
  }

  if (!editableDiscrete || !scale) {
    return (
      <ReportBlock>
        <chakra.span display="inline-block" textAlign="center" title={column.name} {...style}>
          <chakra.span aria-hidden="true">{glyph}</chakra.span>
          <chakra.span srOnly>{name}</chakra.span>
        </chakra.span>
      </ReportBlock>
    );
  }
  const scaleValues = [...scale.entries].sort((a, b) => b.value - a.value).map((e) => e.value);
  const actualInScale = v.actual !== null && scaleValues.includes(v.actual);
  const actualResolvedEntry = v.actual !== null ? resolveScaleEntry(scale, v.actual) : null;
  const wrapAfter = actualResolvedEntry !== null ? actualResolvedEntry.value : scaleValues[scaleValues.length - 1];
  const next = nextScaleValue(scale, v.score);
  // Landing back on the released value (or wrapping a full cycle when the released value is blank
  // or between scale breakpoints) clears this cell's simulation without resetting other edits.
  const backToActual = actualInScale ? next === v.actual : v.isWhatIf && v.score === wrapAfter;
  const nextLabel = backToActual ? "the released grade" : (resolveScaleEntry(scale, next)?.label ?? String(next));
  return (
    <ReportBlock>
      <chakra.button
        type="button"
        cursor="pointer"
        borderWidth="1px"
        borderColor="transparent"
        _hover={{ borderColor: `${palette}.emphasized` }}
        _focusVisible={{ outline: "2px solid", outlineColor: "blue.focusRing", outlineOffset: "1px" }}
        title={`${column.name}: ${label}. Click to simulate ${nextLabel}.`}
        aria-label={`${name}. Simulate ${nextLabel}`}
        onClick={() => {
          if (backToActual) whatIf.clearGrade(column.id);
          else whatIf.setWhatIfGrade(column.id, next, null);
        }}
        {...style}
      >
        <chakra.span aria-hidden="true">{glyph}</chakra.span>
      </chakra.button>
    </ReportBlock>
  );
}

function StandingCell({ standing, attempts }: { standing: GradebookColumn | null; attempts: GradebookColumn[] }) {
  const { valueOf } = useStudentGradebook();
  if (standing) return <StudentColumnValue column={standing} />;
  const summary = summarizeStatusCounts(
    attempts.map((c) => {
      const val = valueOf(c.id);
      return {
        scale: scaleForColumn(c),
        score: val.score,
        is_excused: val.is_excused,
        is_missing: val.is_missing,
        is_closed: isColumnClosed(c)
      };
    })
  );
  if (!summary) return null;
  return (
    <ReportBlock>
      <TonePill tone={summary.tone}>{summary.text}</TonePill>
    </ReportBlock>
  );
}

/**
 * Topics that recur across groups (e.g. a code walk at every milestone, or exam attempts across
 * sessions), as one compact table: a row per topic, a column per group/attempt, and the topic's
 * standing last. With What-If on, both scaled and numeric attempt cells can be simulated directly.
 */
export function StudentTopicMatrix({ matrix }: { matrix: TopicMatrix<GradebookColumn> }) {
  const { whatIfEnabled } = useStudentGradebook();
  const hasScaledAttempt = matrix.rows.some((r) => r.attempts.some((a) => scaleForColumn(a) !== null));
  const heading = hasScaledAttempt ? "Recurring requirements" : "Topic attempts";
  const subtitle = hasScaledAttempt ? "Topic × milestone" : "Topic × attempt";
  return (
    <Box
      as="section"
      aria-labelledby="gradebook-topic-matrix-heading"
      w="100%"
      bg="bg.panel"
      borderWidth="1px"
      borderColor="border.muted"
      borderRadius="md"
      overflow="hidden"
    >
      <HStack
        justify="space-between"
        gap={2}
        px={3}
        py={2}
        bg="bg.subtle"
        borderBottomWidth="1px"
        borderColor="border.muted"
        flexWrap="wrap"
      >
        <Heading as="h2" size="xs" id="gradebook-topic-matrix-heading">
          {heading}
        </Heading>
        <Text fontSize="xs" color="fg.muted">
          {subtitle}
          {whatIfEnabled ? " · click a cell to simulate" : ""}
        </Text>
      </HStack>
      <Box overflowX="auto">
        <Table.Root size="sm" variant="line" aria-labelledby="gradebook-topic-matrix-heading">
          <Table.Header>
            <Table.Row bg="bg.panel">
              <Table.ColumnHeader scope="col" color="fg.muted" fontSize="xs" ps={3}>
                Topic
              </Table.ColumnHeader>
              {matrix.groups.map((g) => (
                <Table.ColumnHeader
                  key={g.id}
                  scope="col"
                  textAlign="center"
                  color="fg.muted"
                  fontSize="xs"
                  title={g.name}
                >
                  <chakra.abbr title={g.name} textDecoration="none">
                    {shortGroupLabel(g.name)}
                  </chakra.abbr>
                </Table.ColumnHeader>
              ))}
              <Table.ColumnHeader scope="col" textAlign="end" color="fg.muted" fontSize="xs" pe={3}>
                Standing
              </Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {matrix.rows.map((row) => (
              <Table.Row key={row.topicId} bg="bg.panel">
                <Table.Cell as="th" scope="row" fontWeight="semibold" fontSize="sm" ps={3} whiteSpace="nowrap">
                  {row.name}
                </Table.Cell>
                {matrix.groups.map((g) => {
                  const cells = row.cells.get(g.id) ?? [];
                  return (
                    <Table.Cell key={g.id} textAlign="center">
                      {cells.length === 0 ? (
                        <>
                          <chakra.span color="fg.muted" aria-hidden="true">
                            —
                          </chakra.span>
                          <chakra.span srOnly>
                            {hasScaledAttempt ? "Not part of this milestone" : "Not part of this group"}
                          </chakra.span>
                        </>
                      ) : (
                        <HStack gap={1} justify="center">
                          {cells.map((c) => (
                            <MatrixCell key={c.id} column={c} groupName={g.name} topicName={row.name} />
                          ))}
                        </HStack>
                      )}
                    </Table.Cell>
                  );
                })}
                <Table.Cell textAlign="end" pe={3}>
                  <StandingCell standing={row.standing} attempts={row.attempts} />
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Root>
      </Box>
    </Box>
  );
}
