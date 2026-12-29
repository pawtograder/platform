"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { GRADEBOOK_WARNING_COLOR, TonePill } from "@/components/gradebook/TonePill";
import { resolveStudentDisplay } from "@/lib/gradebookGradingPolicy";
import { gradeTone, TONE_PALETTE } from "@/lib/gradebookPolicyDisplay";
import type { GradebookColumn } from "@/utils/supabase/DatabaseTypes";
import { Box, chakra, HStack, SimpleGrid, Text, VStack } from "@chakra-ui/react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { StudentColumnValue } from "./studentColumnValue";
import { useStudentGradebook } from "./studentGradebookContext";

function KpiCard({
  label,
  tag,
  children,
  sub,
  block = false
}: {
  label: string;
  tag?: ReactNode;
  children: ReactNode;
  sub?: ReactNode;
  block?: boolean;
}) {
  const card = (
    <VStack
      align="stretch"
      gap={1}
      bg="bg.panel"
      borderWidth="1px"
      borderColor="border.muted"
      borderRadius="md"
      px={3}
      py={2.5}
      minW={0}
      role="group"
      aria-label={label}
    >
      <HStack justify="space-between" gap={1} minW={0}>
        <Text
          fontSize="2xs"
          fontWeight="bold"
          textTransform="uppercase"
          letterSpacing="wider"
          color="fg.muted"
          truncate
          title={label}
        >
          {label}
        </Text>
        {tag}
      </HStack>
      <HStack gap={2} flexWrap="wrap" minH={7}>
        {children}
      </HStack>
      {sub && (
        <Text fontSize="xs" color="fg.muted">
          {sub}
        </Text>
      )}
    </VStack>
  );
  return block ? <ReportBlock>{card}</ReportBlock> : card;
}

/** One bar segment per tier, lit up to the earned tier. */
function BandSteps({ total, reached, blocked }: { total: number; reached: number; blocked: number }) {
  return (
    <HStack gap={0.5} w="100%" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <Box
          key={i}
          flex="1"
          h="5px"
          borderRadius="full"
          data-earned={i < reached ? "" : undefined}
          bg={i < reached ? "green.solid" : i < reached + blocked ? "red.muted" : "bg.emphasized"}
        />
      ))}
    </HStack>
  );
}

/**
 * Pinned summary at the top of the student gradebook: with a ladder, the configured standing
 * summary cards (highest reachable / current standing, optional earned-so-far / band); then any
 * columns the instructor pinned (`pin_order`), in order.
 */
export function StudentStandingStrip() {
  const { columns, policy: policyState } = useStudentGradebook();
  const pinned = useMemo(
    () =>
      columns
        .filter((c): c is GradebookColumn & { pin_order: number } => c.pin_order != null)
        .sort((a, b) => a.pin_order - b.pin_order || a.id - b.id),
    [columns]
  );
  if (!policyState && pinned.length === 0) return null;

  const cards: ReactNode[] = [];
  if (policyState) {
    const { policy, evaluation, projectionMode } = policyState;
    const studentDisplay = resolveStudentDisplay(policy);
    const headline = evaluation.headlineGrade;
    const headlineTier = evaluation.tiers.find((t) => t.isHeadline);
    const uncertain = evaluation.headlineIndeterminate;
    const finished = !uncertain && headlineTier?.status === "locked_in";
    const withBonus = evaluation.headlineGrade !== evaluation.baseHeadlineGrade;
    const uncappedGrade = evaluation.projectedPreCapGrade;
    const higherGrades = evaluation.indeterminateAboveHeadline;
    const showHeadlineCard = finished ? studentDisplay.show_completed_standing : studentDisplay.show_highest_reachable;
    if (showHeadlineCard) {
      cards.push(
        <KpiCard
          key="headline"
          block
          label={uncertain ? "Confirmed reachable" : finished ? "Current standing" : "Highest reachable"}
          tag={
            uncertain ? (
              <TonePill tone="neutral" fontSize="2xs" px={1.5}>
                {higherGrades.length === 1 ? `${higherGrades[0]} unclear` : "Higher tier unclear"}
              </TonePill>
            ) : withBonus ? (
              <TonePill tone="bonus" fontSize="2xs" px={1.5}>
                ✦ with bonus
              </TonePill>
            ) : undefined
          }
          sub={
            uncertain
              ? `Higher ${higherGrades.length === 1 ? "tier" : "tiers"} (${higherGrades.join(", ")}) could not be determined`
              : finished
                ? "Based on graded work so far; subject to course policies"
                : projectionMode === "assume_available"
                  ? "Includes open bonuses and rescues you can still earn"
                  : "Without open bonuses or rescues"
          }
        >
          <TonePill tone={gradeTone(policy, headline)} size="lg" data-testid="standing-headline">
            {headline}
          </TonePill>
          {uncappedGrade && uncappedGrade !== headline && (
            <Text as="span" fontSize="xs" fontWeight="semibold" color={GRADEBOOK_WARNING_COLOR}>
              capped from {uncappedGrade}
            </Text>
          )}
          {withBonus && (
            <Text as="span" fontSize="xs" fontWeight="semibold" color={`${TONE_PALETTE.bonus}.fg`}>
              {evaluation.baseHeadlineGrade} without bonus
            </Text>
          )}
        </KpiCard>
      );
    }

    if (studentDisplay.show_earned_so_far) {
      const bands = policy.tiers.some((t) => t.band);
      const total = policy.tiers.length;
      const earnedIndex = evaluation.tiers.findIndex(
        (t) => t.grade === (bands ? evaluation.earnedPreCapGrade : evaluation.earnedGrade)
      );
      const earnedBand = evaluation.tiers[earnedIndex]?.band;
      const projectedBand = evaluation.tiers.find((t) => t.grade === uncappedGrade)?.band;
      const projectedRescue = headlineTier?.via
        .map((id) => evaluation.modifiers.find((m) => m.id === id))
        .find((m) => m?.kind === "rescue" && m.state === "available");
      const bandDetail = evaluation.triageFlags.capped
        ? `Capped at ${headline}`
        : projectedRescue && projectedBand && projectedBand !== earnedBand
          ? `${projectedBand} via ${projectedRescue.label.toLowerCase()}`
          : `Earned so far: ${evaluation.earnedGrade}`;
      cards.push(
        <KpiCard
          key="floor"
          block
          label={bands ? "Current band" : "Earned so far"}
          sub={bands ? bandDetail : "Based on graded work so far"}
        >
          <VStack align="stretch" gap={1.5} w="100%">
            <chakra.span fontWeight="bold" fontSize="md">
              {bands ? (earnedBand ?? "Below the ladder") : evaluation.earnedGrade}
            </chakra.span>
            <BandSteps
              total={total}
              reached={earnedIndex < 0 ? 0 : total - earnedIndex}
              blocked={
                evaluation.tiers.filter(
                  (t) => t.index < (earnedIndex < 0 ? total : earnedIndex) && t.status === "unreachable"
                ).length
              }
            />
          </VStack>
        </KpiCard>
      );
    }
  }
  for (const column of pinned) {
    cards.push(
      <KpiCard key={`pin-${column.id}`} label={column.name}>
        <StudentColumnValue column={column} size="md" />
      </KpiCard>
    );
  }
  if (cards.length === 0) return null;

  return (
    <SimpleGrid
      columns={{ base: 2, md: Math.min(4, Math.max(2, cards.length)) }}
      gap={2}
      w="100%"
      role="region"
      aria-label="Standing summary"
    >
      {cards}
    </SimpleGrid>
  );
}
