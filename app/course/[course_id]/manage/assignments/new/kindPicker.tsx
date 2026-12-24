"use client";
import { ASSIGNMENT_KINDS, assignmentKindLabel, type AssignmentKind } from "@/lib/assignmentKinds";
import { Box, HStack, Icon, RadioCard, SimpleGrid, Text } from "@chakra-ui/react";
import type { ElementType } from "react";
import {
  FiCode,
  FiEdit3,
  FiFileText,
  FiGitBranch,
  FiGitPullRequest,
  FiList,
  FiLock,
  FiUpload,
  FiUsers
} from "react-icons/fi";

const KIND_ICONS: Record<AssignmentKind, ElementType> = {
  handout: FiCode,
  prior: FiGitBranch,
  pull_request: FiGitPullRequest,
  upload: FiUpload,
  quiz: FiEdit3,
  exam: FiFileText,
  survey: FiList,
  nothing: FiUsers
};

/** The first question on the form: what kind of assignment this is. */
export function AssignmentKindPicker({
  value,
  onChange,
  unavailableReason,
  labelledBy
}: {
  value: AssignmentKind | null;
  onChange: (kind: AssignmentKind) => void;
  unavailableReason: (kind: AssignmentKind) => string | null;
  labelledBy: string;
}) {
  return (
    <RadioCard.Root
      value={value}
      onValueChange={(e) => e.value && onChange(e.value as AssignmentKind)}
      aria-labelledby={labelledBy}
      colorPalette="gray"
      size="sm"
    >
      <SimpleGrid columns={{ base: 1, sm: 2, lg: 4 }} gap={3}>
        {ASSIGNMENT_KINDS.map(({ kind, label, description }) => {
          const reason = unavailableReason(kind);
          return (
            <RadioCard.Item key={kind} value={kind} disabled={!!reason} data-testid={`assignment-kind-${kind}`}>
              <RadioCard.ItemHiddenInput />
              <RadioCard.ItemControl>
                <RadioCard.ItemContent>
                  <Icon as={KIND_ICONS[kind]} boxSize={5} mb={1.5} aria-hidden="true" />
                  <RadioCard.ItemText>{label}</RadioCard.ItemText>
                  <RadioCard.ItemDescription fontSize="xs">{reason ?? description}</RadioCard.ItemDescription>
                </RadioCard.ItemContent>
                {reason ? <Icon as={FiLock} color="fg.subtle" aria-hidden="true" /> : <RadioCard.ItemIndicator />}
              </RadioCard.ItemControl>
            </RadioCard.Item>
          );
        })}
      </SimpleGrid>
    </RadioCard.Root>
  );
}

/** Replaces the picker once the kind can't change any more. */
export function LockedAssignmentKind({ kind, reason }: { kind: AssignmentKind; reason: string }) {
  return (
    <HStack gap={4} align="center" data-testid="assignment-kind-locked">
      <Icon as={KIND_ICONS[kind]} boxSize={6} aria-hidden="true" />
      <Box flex="1" minW={0}>
        <Text fontWeight="semibold">{assignmentKindLabel(kind)}</Text>
        <Text fontSize="sm" color="fg.muted">
          {reason}
        </Text>
      </Box>
      <Icon as={FiLock} color="fg.muted" aria-hidden="true" />
    </HStack>
  );
}
