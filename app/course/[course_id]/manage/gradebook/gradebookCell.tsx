"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";

import { GRADEBOOK_WARNING_COLOR, TonePill } from "@/components/gradebook/TonePill";
import { useColorMode } from "@/components/ui/color-mode";
import { Tooltip } from "@/components/ui/tooltip";
import { useCanShowGradeFor } from "@/hooks/useCourseController";
import { useGradebookColumn, useGradebookColumnStudent, useGradebookController } from "@/hooks/useGradebook";
import { IncompleteValuesAdvice } from "@/hooks/useGradebookWhatIf";
import { resolveScaleEntry, type GradebookInstructorDisplayV1 } from "@/lib/gradebookGradingPolicy";
import { scaleForColumn, TONE_PALETTE } from "@/lib/gradebookPolicyDisplay";
import { normalCellHiddenFromStudent } from "@/lib/gradebookReleaseStatus";
import { Box, Float, HStack, Heading, Icon, Text, VStack } from "@chakra-ui/react";
import { memo, useCallback, useId, useMemo, useRef, useState } from "react";
import { FaRobot } from "react-icons/fa6";
import { LuCalculator } from "react-icons/lu";
import { TbEyeOff } from "react-icons/tb";
import { useGradebookPopover } from "./GradebookPopoverProvider";

/** Privacy blur; mount only when the cell should be hidden for the current staff view. */
export const GradeCellOverlay = memo(function GradeCellOverlay() {
  const { colorMode } = useColorMode();
  return (
    <Box
      position="absolute"
      top={0}
      left={0}
      w="100%"
      h="100%"
      bg={colorMode === "light" ? "rgba(220,220,220,0.7)" : "rgba(100,100,100,0.7)"}
      style={{ backdropFilter: "blur(8px)" }}
      pointerEvents="auto"
      zIndex={2}
    />
  );
});
export function GradebookColumnExpression() {
  return (
    <VStack gap={1} w="100%" p={1} borderRadius="md" mb={2} align="flex-start">
      <HStack gap={2} w="100%" p={0} borderRadius="md">
        <Icon as={FaRobot} color="fg.info" />
        <Heading size="sm">This column is automatically calculated</Heading>
      </HStack>
      <Text fontSize="sm" color="fg.muted">
        Your override will persist through recalculation
      </Text>
    </VStack>
  );
}

export function IncompleteValuesList(incompleteValues: IncompleteValuesAdvice) {
  const allKeys: string[] = [];
  if (incompleteValues.missing?.gradebook_columns) {
    allKeys.push(...incompleteValues.missing.gradebook_columns);
  }
  if (incompleteValues.not_released?.gradebook_columns) {
    allKeys.push(...incompleteValues.not_released.gradebook_columns);
  }
  return allKeys.join(", ");
}

export default function GradebookCell({
  columnId,
  studentId,
  cellStyle = "pill",
  labelStyle = "short"
}: {
  columnId: number;
  studentId: string;
  cellStyle?: GradebookInstructorDisplayV1["cell_style"];
  labelStyle?: GradebookInstructorDisplayV1["label_style"];
}) {
  const gradebookController = useGradebookController();
  const column = useGradebookColumn(columnId);
  const studentGradebookColumn = useGradebookColumnStudent(columnId, studentId);
  const triggerId = useId();
  const contentId = useId();
  const { openAt } = useGradebookPopover();
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState(false);
  const canShowGradeFor = useCanShowGradeFor(studentId);
  const scale = useMemo(() => scaleForColumn(column), [column]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (triggerRef.current) {
          openAt({ targetElement: triggerRef.current, columnId, studentId });
        }
      }
    },
    [openAt, columnId, studentId]
  );

  // Handle case where student doesn't have a gradebook entry yet (normal during imports or new columns)
  if (!studentGradebookColumn) {
    return (
      <Box p={2} minH="40px" display="flex" alignItems="center" justifyContent="center">
        <Text fontSize="sm" color="fg.muted">
          -
        </Text>
      </Box>
    );
  }

  const hasRenderableScore =
    Boolean(
      studentGradebookColumn &&
        (studentGradebookColumn.score !== undefined || studentGradebookColumn.score_override !== undefined)
    ) && canShowGradeFor;
  // A scaled column displays its semantic label in place of the raw number, styled according to
  // the gradebook's `instructor_display.cell_style` ("pill", "tint", or "text") and
  // `instructor_display.label_style` ("short" or "full"). Hidden grades are never styled semantically.
  const scaleEntry =
    hasRenderableScore && !studentGradebookColumn.is_missing
      ? resolveScaleEntry(scale, studentGradebookColumn.score_override ?? studentGradebookColumn.score ?? null)
      : null;
  const scaleDisplayText = scaleEntry
    ? labelStyle === "short"
      ? (scaleEntry.short_label ?? scaleEntry.label)
      : scaleEntry.label
    : null;

  // The instructor view renders the private row. On a normal column its `released` flag is what
  // the student sees (false → "In Progress"); see normalCellHiddenFromStudent for other columns.
  const releasedToStudent = Boolean(studentGradebookColumn.released);
  const hasScoreOverride = studentGradebookColumn.score_override != null;
  // Student view differs from what staff see: a normal column's grade that is not released to this
  // student. Calculated columns are left out because their private `released` flag does not say what
  // the student sees (the header reports their visibility); staff-only columns have their own badge.
  const hiddenFromStudent = normalCellHiddenFromStudent(column, studentGradebookColumn);
  const studentViewDiffers = canShowGradeFor && hiddenFromStudent;

  let scoreAdvice: string | undefined = undefined;
  if (canShowGradeFor) {
    if (column.score_expression) {
      scoreAdvice = `This column is automatically calculated.`;
    }
    if (hasScoreOverride) {
      let overrideAdvice =
        studentGradebookColumn.score != null
          ? `This column has been overridden from ${studentGradebookColumn.score} to ${studentGradebookColumn.score_override}`
          : `This column has been overridden from undefined to ${studentGradebookColumn.score_override}`;
      if (studentGradebookColumn.score_override_note) {
        overrideAdvice += ` with note: ${studentGradebookColumn.score_override_note}`;
      }
      scoreAdvice = scoreAdvice ? `${scoreAdvice}\n${overrideAdvice}` : overrideAdvice;
    }
    if ((column.render_expression || scale) && !scoreAdvice) {
      const rawScore = studentGradebookColumn.score_override ?? studentGradebookColumn.score ?? "Missing";
      scoreAdvice =
        scaleEntry && scaleDisplayText && scaleDisplayText !== scaleEntry.label
          ? `${scaleEntry.label} (Raw score: ${rawScore})`
          : `Raw score: ${rawScore}`;
    }
    if (studentGradebookColumn.incomplete_values) {
      scoreAdvice = `${scoreAdvice ? scoreAdvice + "\n" : ""}This calculated column is missing these values: ${IncompleteValuesList(studentGradebookColumn.incomplete_values as IncompleteValuesAdvice)}`;
    }
    // Clarify student visibility, especially for overrides on calculated columns (issue #499).
    if (column.score_expression && hasScoreOverride) {
      // A staff-only calculated column stays hidden until the column itself is released; a normal
      // calculated column's override syncs straight to the public row and is visible immediately.
      const visibilityNote = column.instructor_only
        ? releasedToStudent
          ? "This override is visible to students now."
          : "This override is hidden from students until this staff-only column is released."
        : "This override is visible to students now (overrides on calculated columns sync directly to the student view).";
      scoreAdvice = `${scoreAdvice ? scoreAdvice + "\n" : ""}${visibilityNote}`;
    } else if (hiddenFromStudent) {
      scoreAdvice = `${scoreAdvice ? scoreAdvice + "\n" : ""}Students currently see: In Progress (not yet released).`;
    }
  }
  const isSpecial = hasScoreOverride || Boolean(studentGradebookColumn.is_excused);

  const palette = scaleEntry ? TONE_PALETTE[scaleEntry.tone] : null;
  const semanticColor = scaleEntry
    ? scaleEntry.tone === "warning"
      ? GRADEBOOK_WARNING_COLOR
      : `${palette}.fg`
    : undefined;
  const useCellTint = Boolean(palette) && cellStyle === "tint";
  const usePill = Boolean(scaleEntry) && cellStyle === "pill";
  const useColoredText = Boolean(palette) && (cellStyle === "tint" || cellStyle === "text");
  const renderedText = hasRenderableScore
    ? scaleDisplayText !== null
      ? scaleDisplayText
      : gradebookController.getRendererForColumn(column.id)({
          ...studentGradebookColumn,
          max_score: column.max_score
        })
    : canShowGradeFor
      ? "(N/A)"
      : "Hidden";
  const hasCornerMarker =
    canShowGradeFor &&
    (isSpecial || studentGradebookColumn?.incomplete_values || studentGradebookColumn?.is_recalculating);

  const cellInner = (
    <Box
      ref={triggerRef}
      cursor="pointer"
      w="100%"
      h="100%"
      py={1}
      px={2}
      minW={0}
      minH="30px"
      display="flex"
      alignItems="center"
      justifyContent="flex-end"
      borderRadius="sm"
      bg={useCellTint ? `${palette}.subtle` : "transparent"}
      color={useColoredText ? semanticColor : undefined}
      fontWeight={useColoredText ? "semibold" : undefined}
      transition="box-shadow 120ms ease"
      _hover={{ boxShadow: "inset 0 0 0 1.5px var(--chakra-colors-border-info)" }}
      _focusVisible={{ outline: "none", boxShadow: "inset 0 0 0 2px var(--chakra-colors-border-info)" }}
      position="relative"
      role="gridcell"
      data-gradebook-cell-trigger=""
      data-cell-style={cellStyle}
      data-label-style={labelStyle}
      data-column-id={String(columnId)}
      data-student-id={studentId}
      aria-label={
        canShowGradeFor
          ? `Grade cell for ${column.name}: ${
              studentGradebookColumn &&
              (studentGradebookColumn.score !== undefined || studentGradebookColumn.score_override !== undefined)
                ? scaleEntry
                  ? `${scaleEntry.label} (${studentGradebookColumn.score_override ?? studentGradebookColumn.score})`
                  : gradebookController.getRendererForColumn(column.id)({
                      ...studentGradebookColumn,
                      max_score: column.max_score
                    })
                : "Not available"
            }`
          : `Grade cell for ${column.name}: Grade not available`
      }
      aria-describedby={canShowGradeFor && scoreAdvice ? contentId : undefined}
      tabIndex={0}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onKeyDown={onKeyDown}
    >
      {canShowGradeFor && (isSpecial || studentGradebookColumn?.incomplete_values) && (
        <Float placement="top-end" offset={3}>
          <HStack gap={0.5} pointerEvents="none">
            {isSpecial && (
              <Box color="red.500" fontWeight="bold" fontSize="lg" data-testid="override-indicator">
                *
              </Box>
            )}
            {studentGradebookColumn?.incomplete_values && (
              <Box color="blue.500" fontWeight="bold" fontSize="lg" data-testid="incomplete-indicator">
                *
              </Box>
            )}
          </HStack>
        </Float>
      )}
      {canShowGradeFor && studentGradebookColumn?.is_recalculating && (
        <Float placement="bottom-end" offset={2}>
          <Box color="fg.info" pointerEvents="none" className="gradebook-cell-pulse">
            <Icon as={LuCalculator} size="sm" />
          </Box>
        </Float>
      )}
      {studentViewDiffers && (
        <Float placement="bottom-start" offset={2}>
          <Box color="fg.muted" pointerEvents="none" title="Students see a different value than you">
            <Icon as={TbEyeOff} size="sm" />
          </Box>
        </Float>
      )}
      {/* One line, truncated: a long label never wraps past the virtualized row height. Leaves room
          for the corner marker, which otherwise sits on the last digit of a right-aligned score. */}
      {usePill && scaleEntry ? (
        <Box maxW="100%" minW={0} pr={hasCornerMarker ? 2.5 : undefined}>
          <TonePill
            tone={scaleEntry.tone}
            maxW="100%"
            overflow="hidden"
            title={scaleEntry.label}
            px={labelStyle === "short" ? 1.5 : 2}
            py={0}
            fontSize="xs"
          >
            <Text as="span" truncate>
              {scaleDisplayText}
            </Text>
          </TonePill>
        </Box>
      ) : (
        <Text
          truncate
          fontSize="sm"
          fontVariantNumeric="tabular-nums"
          title={scaleEntry ? scaleEntry.label : typeof renderedText === "string" ? renderedText : undefined}
          pr={hasCornerMarker ? 2.5 : undefined}
        >
          {renderedText}
        </Text>
      )}
    </Box>
  );

  // Blocked whole: the score is in the text and in the trigger's aria-label. The tooltip is
  // portalled, so its content (which can hold the override note) is blocked separately.
  return (
    <ReportBlock>
      <Box w="100%" textAlign="right" position="relative">
        {hovered && canShowGradeFor && scoreAdvice ? (
          <Tooltip
            content={<ReportBlock>{scoreAdvice}</ReportBlock>}
            positioning={{ placement: "bottom" }}
            showArrow={true}
            ids={{ trigger: triggerId, content: contentId }}
            contentProps={{ style: { zIndex: 10000 } }}
          >
            {cellInner}
          </Tooltip>
        ) : (
          cellInner
        )}
        {!canShowGradeFor ? <GradeCellOverlay /> : null}
      </Box>
    </ReportBlock>
  );
}
