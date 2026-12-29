"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { GRADEBOOK_WARNING_COLOR, TonePill } from "@/components/gradebook/TonePill";
import { resolveStudentDisplay, type Prescription } from "@/lib/gradebookGradingPolicy";
import {
  gradeTone,
  prescriptionKind,
  projectionAssumeLabel,
  tierBadge,
  TONE_PALETTE,
  type PrescriptionKind
} from "@/lib/gradebookPolicyDisplay";
import { Box, chakra, Grid, Heading, HStack, Icon, Text, VStack } from "@chakra-ui/react";
import { useState } from "react";
import { LuChevronDown, LuChevronRight } from "react-icons/lu";
import { useStudentGradebook } from "./studentGradebookContext";

const KIND_STYLE: Record<PrescriptionKind, { color: string | typeof GRADEBOOK_WARNING_COLOR; fontWeight: string }> = {
  met: { color: "fg.success", fontWeight: "normal" },
  need: { color: "fg", fontWeight: "medium" },
  warn: { color: GRADEBOOK_WARNING_COLOR, fontWeight: "semibold" },
  danger: { color: "fg.error", fontWeight: "semibold" },
  bonus: { color: `${TONE_PALETTE.bonus}.fg`, fontWeight: "semibold" }
};

/** One requirement line, colored by what it asks: met, still needed, at risk, failed, or a bonus. */
function PrescriptionChip({ prescription }: { prescription: Prescription }) {
  const kind = prescriptionKind(prescription.tone);
  const style = KIND_STYLE[kind];
  return (
    <chakra.span
      data-kind={kind}
      display="inline-flex"
      alignItems="baseline"
      gap={1}
      fontSize="sm"
      color={style.color}
      fontWeight={style.fontWeight}
    >
      {kind === "met" && !prescription.text.startsWith("✓") && <chakra.span aria-hidden="true">✓</chakra.span>}
      {prescription.text}
    </chakra.span>
  );
}

/**
 * What it takes for each grade: every tier from the top, with its status and exactly what is
 * left to do. Collapsed by default so the top of the student gradebook stays scannable; expands
 * on click. Reads the shared evaluation, so What-If edits, the projection toggle and simulated
 * modifiers all update it at once.
 */
export function StudentGradeLadder() {
  const { policy: policyState } = useStudentGradebook();
  const [expanded, setExpanded] = useState(false);
  if (!policyState) return null;
  const { policy, evaluation, projectionMode } = policyState;
  const studentDisplay = resolveStudentDisplay(policy);
  const headlineTier = evaluation.tiers.find((t) => t.isHeadline);
  const headlineBadge = headlineTier ? tierBadge(headlineTier, evaluation) : null;
  const headlineFinished = !evaluation.headlineIndeterminate && headlineTier?.status === "locked_in";
  const showCollapsedHeadline = headlineFinished
    ? studentDisplay.show_completed_standing
    : studentDisplay.show_highest_reachable;

  return (
    <Box
      as="section"
      aria-labelledby="gradebook-ladder-heading"
      w="100%"
      bg="bg.panel"
      borderWidth="1px"
      borderColor="border.muted"
      borderRadius="md"
      overflow="hidden"
    >
      <Heading as="h2" size="xs" id="gradebook-ladder-heading" m={0}>
        <chakra.button
          type="button"
          w="100%"
          display="flex"
          alignItems="center"
          justifyContent="space-between"
          gap={2}
          px={3}
          py={2}
          bg="bg.subtle"
          _hover={{ bg: "bg.emphasized" }}
          _focusVisible={{ outline: "2px solid", outlineColor: "blue.focusRing", outlineOffset: "-2px" }}
          borderBottomWidth={expanded ? "1px" : "0"}
          borderColor="border.muted"
          flexWrap="wrap"
          textAlign="left"
          cursor="pointer"
          aria-expanded={expanded}
          aria-controls="gradebook-ladder-list"
          onClick={() => setExpanded((prev) => !prev)}
        >
          <chakra.span display="inline-flex" alignItems="center" gap={1.5} flexWrap="wrap">
            <Icon as={expanded ? LuChevronDown : LuChevronRight} boxSize={4} color="fg.muted" aria-hidden="true" />
            <Text as="span" fontSize="xs" fontWeight="semibold">
              What it takes for each grade
            </Text>
            {!expanded && showCollapsedHeadline && (
              <ReportBlock>
                <chakra.span display="inline-flex" alignItems="center" gap={1.5} ms={1}>
                  <TonePill tone={gradeTone(policy, evaluation.headlineGrade)} fontSize="2xs" px={1.5}>
                    {evaluation.headlineGrade}
                  </TonePill>
                  {headlineBadge && (
                    <Text as="span" fontSize="xs" fontWeight="normal" color="fg.muted">
                      {headlineBadge.label}
                    </Text>
                  )}
                </chakra.span>
              </ReportBlock>
            )}
          </chakra.span>
          <chakra.span
            display="inline-flex"
            alignItems="center"
            gap={2}
            fontSize="xs"
            fontWeight="normal"
            color="fg.muted"
          >
            <Text as="span">
              {projectionMode === "assume_available" ? projectionAssumeLabel(policy.modifiers) : "Earned only"}
            </Text>
            <Text as="span" aria-hidden="true">
              ·
            </Text>
            <Text as="span" fontWeight="medium" color="fg.default">
              {expanded ? "Hide" : `Show all ${evaluation.tiers.length} grades`}
            </Text>
          </chakra.span>
        </chakra.button>
      </Heading>
      {expanded && (
        <ReportBlock as="div">
          <VStack
            as="ol"
            id="gradebook-ladder-list"
            align="stretch"
            gap={0}
            listStyleType="none"
            m={0}
            p={0}
            aria-label="Grade ladder"
          >
            {evaluation.tiers.map((tier) => {
              const badge = tierBadge(tier, evaluation);
              const unreachable = tier.status === "unreachable";
              return (
                <Grid
                  as="li"
                  key={tier.grade}
                  data-grade={tier.grade}
                  data-status={tier.status}
                  templateColumns={{ base: "4rem 1fr", md: "4.5rem 9.5rem 1fr" }}
                  alignItems="center"
                  columnGap={3}
                  rowGap={1}
                  px={3}
                  py={2}
                  borderBottomWidth="1px"
                  borderColor="border.muted"
                  _last={{ borderBottomWidth: 0 }}
                  bg={
                    tier.status === "locked_in"
                      ? "green.subtle"
                      : unreachable
                        ? "bg.subtle"
                        : tier.isHeadline
                          ? "blue.subtle"
                          : undefined
                  }
                  aria-current={tier.isHeadline ? "true" : undefined}
                >
                  <VStack align="start" gap={0} lineHeight="1.15">
                    <Text fontWeight="extrabold" fontSize="md" color={unreachable ? "fg.muted" : undefined}>
                      {tier.grade}
                    </Text>
                    {tier.band && (
                      <Text fontSize="2xs" fontWeight="semibold" color="fg.muted">
                        {tier.band}
                      </Text>
                    )}
                  </VStack>
                  <Box>
                    <TonePill tone={badge.tone}>{badge.label}</TonePill>
                  </Box>
                  <HStack
                    gridColumn={{ base: "1 / -1", md: "auto" }}
                    gap={1}
                    columnGap={3}
                    flexWrap="wrap"
                    align="baseline"
                  >
                    {tier.prescriptions.map((p, i) => (
                      <PrescriptionChip key={i} prescription={p} />
                    ))}
                  </HStack>
                </Grid>
              );
            })}
          </VStack>
        </ReportBlock>
      )}
    </Box>
  );
}
