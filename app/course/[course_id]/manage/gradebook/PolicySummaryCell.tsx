"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { GRADEBOOK_WARNING_COLOR, TonePill } from "@/components/gradebook/TonePill";
import { Tooltip } from "@/components/ui/tooltip";
import { useCanShowGradeFor } from "@/hooks/useCourseController";
import { useStudentDetailView } from "@/hooks/useGradebook";
import type {
  GradebookGradingPolicyV1,
  GradingPolicyEvaluation,
  InstructorPolicyColumnId
} from "@/lib/gradebookGradingPolicy";
import {
  gradeTone,
  INSTRUCTOR_POLICY_COLUMN_LABELS,
  policyTargetSummary,
  TONE_PALETTE
} from "@/lib/gradebookPolicyDisplay";
import { Box, chakra, HStack, Text } from "@chakra-ui/react";

/**
 * Renders one configurable policy summary cell (Headline, Base, Earned so far, or Target) in the
 * instructor gradebook table. Respects grade masking (`useCanShowGradeFor`), wraps visible grades
 * in `ReportBlock`, and opens the student's progress inspector on click.
 */
export function PolicySummaryCell({
  kind,
  studentId,
  policy,
  evaluation
}: {
  kind: InstructorPolicyColumnId;
  studentId: string;
  policy: GradebookGradingPolicyV1;
  evaluation: GradingPolicyEvaluation | null | undefined;
}) {
  const canShow = useCanShowGradeFor(studentId);
  const { setView } = useStudentDetailView();
  const columnLabel = INSTRUCTOR_POLICY_COLUMN_LABELS[kind];

  if (!canShow) {
    return (
      <Box
        w="100%"
        minH="30px"
        px={2}
        py={1}
        display="flex"
        alignItems="center"
        justifyContent={kind === "next_step" ? "flex-start" : "flex-end"}
        role="gridcell"
        aria-label={`${columnLabel}: Grade not available`}
      >
        <Text fontSize="sm" color="fg.muted" truncate>
          Hidden
        </Text>
      </Box>
    );
  }

  if (!evaluation) {
    return (
      <Box
        w="100%"
        minH="30px"
        px={2}
        py={1}
        display="flex"
        alignItems="center"
        justifyContent={kind === "next_step" ? "flex-start" : "flex-end"}
        role="gridcell"
        aria-label={`${columnLabel}: Not available`}
      >
        <Text fontSize="sm" color="fg.muted">
          —
        </Text>
      </Box>
    );
  }

  let tooltipText = "";
  let ariaValue = "";
  let content: React.ReactNode = null;

  if (kind === "highest_reachable") {
    const grade = evaluation.headlineGrade;
    const isCapped = Boolean(evaluation.projectedPreCapGrade && evaluation.projectedPreCapGrade !== grade);
    const withBonus = grade !== evaluation.baseHeadlineGrade;
    const isUncertain = evaluation.headlineIndeterminate;
    const notes: string[] = [`Highest reachable: ${grade}`];
    if (isCapped) notes.push(`Capped from ${evaluation.projectedPreCapGrade}`);
    if (withBonus) notes.push(`Without bonuses: ${evaluation.baseHeadlineGrade}`);
    if (isUncertain && evaluation.indeterminateAboveHeadline.length > 0) {
      notes.push(`Higher tier unclear: ${evaluation.indeterminateAboveHeadline.join(", ")}`);
    }
    notes.push(`Earned so far: ${evaluation.earnedGrade}`);
    tooltipText = notes.join("\n");
    ariaValue = grade;
    content = (
      <HStack gap={1} justify="flex-end" w="100%" minW={0}>
        {isCapped && (
          <Text as="span" fontSize="2xs" fontWeight="semibold" color={GRADEBOOK_WARNING_COLOR} flexShrink={0}>
            cap
          </Text>
        )}
        {!isCapped && isUncertain && (
          <Text as="span" fontSize="2xs" fontWeight="semibold" color="fg.muted" flexShrink={0}>
            ?
          </Text>
        )}
        {!isCapped && !isUncertain && withBonus && (
          <Text as="span" fontSize="2xs" fontWeight="semibold" color={`${TONE_PALETTE.bonus}.fg`} flexShrink={0}>
            ✦
          </Text>
        )}
        <TonePill tone={gradeTone(policy, grade)} px={1.5} py={0} fontSize="xs">
          {grade}
        </TonePill>
      </HStack>
    );
  } else if (kind === "without_bonuses") {
    const grade = evaluation.baseHeadlineGrade;
    tooltipText = `Without open bonuses/rescues: ${grade}\nHighest reachable: ${evaluation.headlineGrade}`;
    ariaValue = grade;
    content = (
      <TonePill tone={gradeTone(policy, grade)} px={1.5} py={0} fontSize="xs">
        {grade}
      </TonePill>
    );
  } else if (kind === "earned_so_far") {
    const grade = evaluation.earnedGrade;
    const hasBands = policy.tiers.some((t) => t.band);
    const earnedTier = evaluation.tiers.find((t) => t.grade === (hasBands ? evaluation.earnedPreCapGrade : grade));
    const band = hasBands ? earnedTier?.band : undefined;
    tooltipText = band
      ? `Current band: ${band}\nEarned so far: ${grade}\nHighest reachable: ${evaluation.headlineGrade}`
      : `Earned so far: ${grade}\nHighest reachable: ${evaluation.headlineGrade}`;
    ariaValue = band ? `${grade} (${band})` : grade;
    content = (
      <HStack gap={1.5} justify="flex-end" w="100%" minW={0}>
        {band && (
          <Text as="span" fontSize="xs" color="fg.muted" truncate minW={0}>
            {band}
          </Text>
        )}
        <TonePill tone={gradeTone(policy, grade)} px={1.5} py={0} fontSize="xs">
          {grade}
        </TonePill>
      </HStack>
    );
  } else {
    const summary = policyTargetSummary(policy, evaluation);
    tooltipText = `${summary.filterText}\n${summary.detail}`;
    ariaValue = `${summary.filterText}: ${summary.shortReason}`;
    content = (
      <HStack gap={1.5} w="100%" minW={0}>
        <TonePill tone={summary.badge.tone} px={1.5} py={0} fontSize="2xs" flexShrink={0}>
          {summary.grade ?? evaluation.headlineGrade}
        </TonePill>
        <Text as="span" fontSize="xs" color="fg.muted" truncate minW={0}>
          {summary.shortReason}
        </Text>
      </HStack>
    );
  }

  return (
    <ReportBlock as="div">
      <Tooltip
        portalled
        showArrow
        content={
          <ReportBlock>
            <Box whiteSpace="pre-line" maxW="320px" fontSize="xs">
              {tooltipText}
            </Box>
          </ReportBlock>
        }
      >
        <chakra.button
          type="button"
          w="100%"
          minW={0}
          minH="30px"
          px={1.5}
          py={1}
          display="flex"
          alignItems="center"
          justifyContent={kind === "next_step" ? "flex-start" : "flex-end"}
          borderRadius="sm"
          cursor="pointer"
          bg="transparent"
          _hover={{ bg: "bg.emphasized" }}
          _focusVisible={{ outline: "none", boxShadow: "inset 0 0 0 2px var(--chakra-colors-border-info)" }}
          role="gridcell"
          data-policy-column={kind}
          aria-label={`${columnLabel}: ${ariaValue}. Click to inspect student progress.`}
          onClick={() => setView(studentId)}
        >
          {content}
        </chakra.button>
      </Tooltip>
    </ReportBlock>
  );
}
