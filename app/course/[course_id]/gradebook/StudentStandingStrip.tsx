"use client";

import { TonePill } from "@/components/gradebook/TonePill";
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
  sub
}: {
  label: string;
  tag?: ReactNode;
  children: ReactNode;
  sub?: ReactNode;
}) {
  return (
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
}

/** One bar segment per tier band, lit up to the headline. */
function BandSteps({ total, reached, blocked }: { total: number; reached: number; blocked: number }) {
  return (
    <HStack gap={0.5} w="100%" aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        <Box
          key={i}
          flex="1"
          h="5px"
          borderRadius="full"
          bg={i < reached ? "green.solid" : i < reached + blocked ? "red.muted" : "bg.emphasized"}
        />
      ))}
    </HStack>
  );
}

/**
 * Pinned summary at the top of the student gradebook: with a ladder, the headline grade, the
 * guaranteed floor and band; then any columns the instructor pinned (`pin_order`), in order.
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
    const { policy, evaluation, uncappedGrade, projectionMode } = policyState;
    const headline = evaluation.headlineGrade;
    const finished = evaluation.earnedGrade === headline;
    const withBonus = evaluation.headlineGrade !== evaluation.baseHeadlineGrade;
    const headlineTier = evaluation.tiers.find((t) => t.grade === headline);
    cards.push(
      <KpiCard
        key="headline"
        label={finished ? "Locked-in letter" : "Best reachable"}
        tag={
          withBonus ? (
            <TonePill tone="bonus" fontSize="2xs" px={1.5}>
              ✦ w/ bonus
            </TonePill>
          ) : undefined
        }
        sub={
          finished
            ? "Locked in: nothing still open can change it"
            : projectionMode === "assume_available"
              ? "Assumes available bonuses and rescues are done"
              : "Without bonuses or rescues still open"
        }
      >
        <TonePill tone={gradeTone(policy, headline)} size="lg" data-testid="standing-headline">
          {headline}
        </TonePill>
        {uncappedGrade && uncappedGrade !== headline && (
          <Text as="span" fontSize="xs" fontWeight="semibold" color="fg.warning">
            cap from {uncappedGrade}
          </Text>
        )}
        {withBonus && (
          <Text as="span" fontSize="xs" fontWeight="semibold" color={`${TONE_PALETTE.bonus}.fg`}>
            base {evaluation.baseHeadlineGrade}
          </Text>
        )}
      </KpiCard>
    );

    const bands = policy.tiers.some((t) => t.band);
    const total = policy.tiers.length;
    const headlineIndex = headlineTier ? headlineTier.index : total;
    const earnedIndex = policy.tiers.findIndex((t) => t.grade === evaluation.earnedGrade);
    cards.push(
      <KpiCard
        key="floor"
        label={bands ? "Band" : "Guaranteed"}
        sub={
          bands
            ? `Guaranteed: ${evaluation.earnedGrade}${earnedIndex >= 0 && policy.tiers[earnedIndex].band ? ` (${policy.tiers[earnedIndex].band})` : ""}`
            : "Even if every open item ends at its worst"
        }
      >
        <VStack align="stretch" gap={1.5} w="100%">
          <chakra.span fontWeight="bold" fontSize="md">
            {bands ? (headlineTier?.band ?? "Below the ladder") : evaluation.earnedGrade}
          </chakra.span>
          <BandSteps
            total={total}
            reached={headlineIndex >= total ? 0 : total - headlineIndex}
            blocked={evaluation.tiers.filter((t) => t.index < headlineIndex && t.status === "unreachable").length}
          />
        </VStack>
      </KpiCard>
    );
  }
  for (const column of pinned) {
    cards.push(
      <KpiCard key={`pin-${column.id}`} label={column.name}>
        <StudentColumnValue column={column} size="md" />
      </KpiCard>
    );
  }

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
