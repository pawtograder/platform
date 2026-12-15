"use client";

import { Button } from "@/components/ui/button";
import { Box, Circle, Heading, HStack, IconButton, SimpleGrid, Text } from "@chakra-ui/react";
import { useCallback, useEffect, useState } from "react";
import { FiPlus, FiX } from "react-icons/fi";

// One key for every class: the guide explains the page, not the class. Kept in this browser only.
const DISMISSED_KEY = "pawtograder:staff-roles-guide-dismissed";

const STEPS = [
  [
    "Create a role",
    "Name it after the job, such as Head TA. It starts with the capabilities of the default role: Grader."
  ],
  ["Define what it can do", "Turn capabilities on or off. Select the information button to see what each one allows."],
  ["Add staff members", "Add them now or later in Staff & Roles. Each staff member has one role."],
  [
    "What staff see",
    "Only what their role allows, starting on their next page load. Instructors always have full access."
  ]
] as const;

/**
 * Whether the first-visit guide is open. `undefined` until this browser's choice is read, so the
 * guide doesn't flash for someone who closed it.
 */
export function useStaffRolesGuide(): [boolean | undefined, (open: boolean) => void] {
  const [open, setOpenState] = useState<boolean | undefined>();
  useEffect(() => {
    try {
      setOpenState(window.localStorage.getItem(DISMISSED_KEY) !== "1");
    } catch {
      // Storage can be blocked; then the guide shows each visit and closes for this page.
      setOpenState(true);
    }
  }, []);
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    try {
      if (next) window.localStorage.removeItem(DISMISSED_KEY);
      else window.localStorage.setItem(DISMISSED_KEY, "1");
    } catch {
      // Not remembered; the guide still closes for now.
    }
  }, []);
  return [open, setOpen];
}

/** The first-visit guide on Staff & Roles, shown above the page until "Got it" or the close button. */
export function StaffRolesGuide({ onClose, onCreate }: { onClose: () => void; onCreate: () => void }) {
  return (
    <Box
      as="section"
      aria-labelledby="staff-roles-guide-title"
      position="relative"
      borderWidth="1px"
      borderColor="border.emphasized"
      bg="bg.subtle"
      borderRadius="md"
      px={5}
      py={4}
      mb={5}
    >
      <IconButton
        aria-label="Close guide"
        size="xs"
        variant="ghost"
        position="absolute"
        top={2}
        right={2}
        onClick={onClose}
      >
        <FiX />
      </IconButton>
      <Heading as="h2" size="sm" id="staff-roles-guide-title" mb={1}>
        Welcome to Staff &amp; Roles
      </Heading>
      <Text fontSize="sm" color="fg.muted" mb={4} pr={8}>
        Decide what each member of your course staff can do, with roles that match their responsibilities.
      </Text>
      <SimpleGrid as="ol" listStyleType="none" columns={{ base: 1, md: 2, xl: 4 }} gap={3} m={0} p={0}>
        {STEPS.map(([title, text], index) => (
          <HStack as="li" key={title} align="flex-start" gap={2.5} bg="bg" borderWidth="1px" borderRadius="md" p={3}>
            <Circle size={6} bg="green.solid" color="green.contrast" fontSize="sm" fontWeight="semibold" flex="none">
              {index + 1}
            </Circle>
            <Box>
              <Text fontWeight="semibold" fontSize="sm" color="green.fg">
                {title}
              </Text>
              <Text fontSize="sm" color="fg.muted" mt={1}>
                {text}
              </Text>
            </Box>
          </HStack>
        ))}
      </SimpleGrid>
      <HStack mt={4} gap={3} flexWrap="wrap">
        <Button size="sm" colorPalette="green" onClick={onCreate}>
          <FiPlus aria-hidden="true" />
          Create a role
        </Button>
        <Button size="sm" variant="outline" onClick={onClose}>
          Got it
        </Button>
        <Text fontSize="sm" color="fg.muted">
          Reopen it anytime from &ldquo;How to use Staff &amp; Roles&rdquo;.
        </Text>
      </HStack>
    </Box>
  );
}
