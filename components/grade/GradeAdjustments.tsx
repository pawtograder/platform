"use client";

import { Badge, Box, Heading, HStack, Text, VStack } from "@chakra-ui/react";

export type GradeAdjustmentsProps = {
  tweak: number;
  tweakNote: string | null;
  /**
   * The individual adjustment for the student being viewed (per_student_tweaks). It is part of the
   * total, so it is listed here, apart from the shared adjustment, for the ledger to add up.
   */
  individualTweak?: number;
};

function signed(n: number): string {
  return `${n < 0 ? "−" : "+"}${Math.abs(n)}`;
}

/**
 * A small card surfacing manual grade adjustments: the shared tweak with its optional reason, and
 * an individual (per-student) adjustment. Renders nothing when there is no adjustment.
 */
export default function GradeAdjustments({ tweak, tweakNote, individualTweak = 0 }: GradeAdjustmentsProps) {
  if (tweak === 0 && individualTweak === 0) {
    return null;
  }

  return (
    <Box borderWidth="1px" borderColor="border.subtle" borderRadius="md" bg="bg.subtle" p={4} w="100%">
      <VStack align="stretch" gap={2}>
        {tweak !== 0 && (
          <>
            <HStack justify="space-between" align="center" gap={2}>
              <Heading as="h3" size="sm">
                Adjustments
              </Heading>
              <Badge colorPalette={tweak < 0 ? "red" : "green"} size="sm">
                {signed(tweak)}
              </Badge>
            </HStack>
            {tweakNote && (
              <Text fontSize="sm" color="fg.muted">
                {tweakNote}
              </Text>
            )}
          </>
        )}
        {individualTweak !== 0 && (
          <HStack justify="space-between" align="center" gap={2}>
            <Heading as="h3" size="sm">
              Individual adjustment
            </Heading>
            <Badge colorPalette={individualTweak < 0 ? "red" : "green"} size="sm">
              {signed(individualTweak)}
            </Badge>
          </HStack>
        )}
      </VStack>
    </Box>
  );
}
