"use client";

import { Button } from "@/components/ui/button";
import { Box, HStack, Icon, Text, VStack } from "@chakra-ui/react";
import NextLink from "next/link";
import { useState } from "react";
import { FaExclamationCircle, FaRegCommentDots } from "react-icons/fa";

export type SubmissionHeaderNotice = {
  id: string;
  tone: "warning" | "info";
  title: string;
  body?: React.ReactNode;
  action?: { label: string; href: string };
};

const TONES = {
  warning: { palette: "orange", icon: FaExclamationCircle },
  info: { palette: "blue", icon: FaRegCommentDots }
} as const;

function NoticeRow({ notice }: { notice: SubmissionHeaderNotice }) {
  const tone = TONES[notice.tone];
  return (
    <HStack gap={3} align="center" flexWrap="wrap" w="100%" data-testid={`submission-notice-${notice.id}`}>
      <Icon as={tone.icon} color="colorPalette.fg" aria-hidden flexShrink={0} />
      <Box flex="1 1 320px" minW={0}>
        <Text as="h2" fontSize="sm" fontWeight="semibold" m={0}>
          {notice.title}
        </Text>
        {notice.body && (
          <Text fontSize="sm" color="colorPalette.fg">
            {notice.body}
          </Text>
        )}
      </Box>
      {notice.action && (
        <Button asChild size="sm" variant="outline" colorPalette={tone.palette} bg="bg">
          <NextLink href={notice.action.href}>{notice.action.label}</NextLink>
        </Button>
      )}
    </HStack>
  );
}

/**
 * The submission header's single notice slot. Callers pass every notice that applies, most
 * important first; only the first is shown, and the rest sit behind a "+N more" toggle so the
 * header never stacks a banner per condition.
 */
export function SubmissionHeaderNotices({ notices }: { notices: SubmissionHeaderNotice[] }) {
  const [expanded, setExpanded] = useState(false);
  if (notices.length === 0) return null;
  const [first, ...rest] = notices;
  const tone = TONES[first.tone];
  return (
    <VStack
      role="region"
      aria-label="Submission notices"
      colorPalette={tone.palette}
      bg="colorPalette.subtle"
      borderWidth="1px"
      borderColor="colorPalette.muted"
      borderRadius="md"
      px={4}
      py={3}
      gap={3}
      align="stretch"
      w="100%"
    >
      <NoticeRow notice={first} />
      {expanded &&
        rest.map((notice) => (
          <Box
            key={notice.id}
            borderTopWidth="1px"
            borderColor="colorPalette.muted"
            pt={3}
            colorPalette={TONES[notice.tone].palette}
          >
            <NoticeRow notice={notice} />
          </Box>
        ))}
      {rest.length > 0 && (
        <Button
          variant="plain"
          size="xs"
          alignSelf="flex-start"
          textDecoration="underline"
          px={0}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "Show fewer notices" : `+${rest.length} more ${rest.length === 1 ? "notice" : "notices"}`}
        </Button>
      )}
    </VStack>
  );
}
