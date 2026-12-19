"use client";

import { TonePill } from "@/components/gradebook/TonePill";
import type { ProjectionMode } from "@/lib/gradebookGradingPolicy";
import {
  modifierBadge,
  modifierSectionHeading,
  nextModifierState,
  projectionAssumeLabel,
  TONE_PALETTE
} from "@/lib/gradebookPolicyDisplay";
import { Box, Button, chakra, Flex, Heading, HStack, Text, VStack } from "@chakra-ui/react";
import { LuRotateCcw } from "react-icons/lu";
import { useStudentGradebook } from "./studentGradebookContext";

/** Two-option segmented control, as pressed toggle buttons. */
export function ProjectionToggle({
  value,
  onChange,
  assumeLabel = "Include open"
}: {
  value: ProjectionMode;
  onChange: (mode: ProjectionMode) => void;
  assumeLabel?: string;
}) {
  const modes: { id: ProjectionMode; label: string; hint: string }[] = [
    { id: "assume_available", label: assumeLabel, hint: "Count bonuses and rescues you can still earn" },
    { id: "base_only", label: "Earned only", hint: "Count bonuses and rescues you have already earned" }
  ];
  return (
    <HStack
      role="group"
      aria-label="Bonus projection"
      gap={0.5}
      p={0.5}
      bg="bg.muted"
      borderWidth="1px"
      borderColor="border.muted"
      borderRadius="md"
    >
      {modes.map((m) => {
        const active = value === m.id;
        return (
          <Button
            key={m.id}
            size="2xs"
            variant={active ? "surface" : "ghost"}
            colorPalette={active ? "blue" : "gray"}
            aria-pressed={active}
            title={m.hint}
            onClick={() => onChange(m.id)}
            fontWeight="semibold"
          >
            {m.label}
          </Button>
        );
      })}
    </HStack>
  );
}

export function ResetSimulationButton() {
  const { hasSimulation, resetSimulation } = useStudentGradebook();
  if (!hasSimulation) return null;
  return (
    <Button size="xs" variant="outline" colorPalette="blue" onClick={resetSimulation}>
      <LuRotateCcw aria-hidden="true" /> Reset What-If
    </Button>
  );
}

/**
 * Bonuses, rescues and caps, each with its state for this student. With What-If on, a bonus or
 * rescue can be clicked through available, earned and forfeited to see what it changes.
 */
export function StudentModifiersBar() {
  const { policy: policyState, whatIfEnabled } = useStudentGradebook();
  if (!policyState || policyState.policy.modifiers.length === 0) return null;
  const { policy, evaluation, projectionMode, setProjectionMode, cycleModifier, modifierOverrides } = policyState;
  const definitions = new Map(policy.modifiers.map((m) => [m.id, m]));

  return (
    <VStack
      as="section"
      aria-labelledby="gradebook-modifiers-heading"
      align="stretch"
      gap={2}
      w="100%"
      bg="bg.panel"
      borderWidth="1px"
      borderColor="border.muted"
      borderRadius="md"
      px={3}
      py={2.5}
    >
      <Flex justify="space-between" align="center" gap={2} wrap="wrap">
        <Heading as="h2" size="xs" id="gradebook-modifiers-heading">
          <chakra.span aria-hidden="true" color={`${TONE_PALETTE.bonus}.fg`} mr={1}>
            ✦
          </chakra.span>
          {modifierSectionHeading(policy.modifiers)}
        </Heading>
        <HStack gap={2}>
          <ProjectionToggle
            value={projectionMode}
            onChange={setProjectionMode}
            assumeLabel={projectionAssumeLabel(policy.modifiers)}
          />
          <ResetSimulationButton />
        </HStack>
      </Flex>
      <Flex gap={2} wrap="wrap">
        {evaluation.modifiers.map((m) => {
          const definition = definitions.get(m.id);
          const badge = modifierBadge(m, projectionMode, definition);
          const effectiveRescue = m.kind !== "rescue" || (m.eligible && m.applicable);
          const clickable = whatIfEnabled && m.kind !== "cap" && effectiveRescue;
          const simulated = clickable && Object.prototype.hasOwnProperty.call(modifierOverrides, m.id);
          const forfeited = m.kind !== "cap" && m.state === "forfeited";
          const name = (
            <Text
              as="span"
              fontWeight="semibold"
              fontSize="sm"
              textDecoration={forfeited ? "line-through" : undefined}
              color={forfeited ? "fg.muted" : undefined}
            >
              {m.label}
            </Text>
          );
          const pill = (
            <TonePill tone={badge.tone} boxShadow={simulated ? "0 0 0 2px var(--chakra-colors-blue-solid)" : undefined}>
              {badge.label}
              {simulated && <chakra.span srOnly> (simulated)</chakra.span>}
            </TonePill>
          );
          return (
            <Box
              key={m.id}
              flex="1 1 240px"
              bg="bg.subtle"
              borderWidth="1px"
              borderColor={simulated ? "blue.muted" : "border.muted"}
              borderRadius="md"
              px={2.5}
              py={1.5}
            >
              <HStack justify="space-between" gap={2} align="center">
                <VStack align="start" gap={0} minW={0}>
                  {name}
                  {m.description && (
                    <Text fontSize="xs" color="fg.muted">
                      {m.description}
                    </Text>
                  )}
                </VStack>
                {clickable ? (
                  <Button
                    variant="plain"
                    size="2xs"
                    p={0}
                    h="auto"
                    minW={0}
                    onClick={() => cycleModifier(m.id)}
                    aria-label={`${m.label}: ${badge.label}${simulated ? " (simulated)" : ""}. Simulate ${nextModifierState(m.state) === "forfeited" ? "missed" : nextModifierState(m.state)}`}
                    title="Click to simulate the next state"
                  >
                    {pill}
                  </Button>
                ) : (
                  pill
                )}
              </HStack>
            </Box>
          );
        })}
      </Flex>
    </VStack>
  );
}
