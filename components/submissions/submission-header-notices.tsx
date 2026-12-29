"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import type { GradedSubmissionSummary } from "@/lib/studentSubmissionFeedback";
import { Box, HStack, Icon, Popover, Portal, Text } from "@chakra-ui/react";
import NextLink from "next/link";
import { FaExclamationTriangle, FaRegCommentDots } from "react-icons/fa";

/**
 * Short parenthetical description of released feedback on another submission. Uses
 * `gradingReleased` (not `score != null`) so a released grade without a single displayable total
 * (e.g., staff viewing a split-graded group submission) is still described as graded rather than
 * released comments.
 */
export function otherFeedbackDetail(
  feedback: Pick<GradedSubmissionSummary, "gradingReleased" | "score">,
  totalPoints: number | null | undefined
): string {
  if (feedback.gradingReleased) {
    return feedback.score != null
      ? `graded ${feedback.score}${totalPoints != null ? `/${totalPoints}` : ""}`
      : "graded";
  }
  return "released comments";
}

/** Sentence form for a single other submission with released feedback. */
export function otherFeedbackSentence(
  feedback: Pick<GradedSubmissionSummary, "ordinal" | "gradingReleased" | "score">,
  totalPoints: number | null | undefined
): string {
  if (feedback.gradingReleased) {
    return `#${feedback.ordinal} was ${otherFeedbackDetail(feedback, totalPoints)}.`;
  }
  return `#${feedback.ordinal} has released comments.`;
}

export type SubmissionHeaderNotice = {
  id: string;
  tone: "warning" | "info";
  title: string;
  /**
   * Detail, such as another submission's grade. Every rendering of it (strip, tooltip, popover)
   * sits under `ReportBlock`, because the bug reporter never string-matches grades. Keep grades
   * out of `title` and `chipLabel`, which recordings keep.
   */
  body?: React.ReactNode;
  action?: { label: string; href: string };
  /**
   * Changes what the whole page means (a previous or not-for-grading submission): shown as a
   * one-line strip under the header row. Everything else is a chip in the header row.
   */
  prominent?: boolean;
  /** Short text for the chip form. Defaults to the title. */
  chipLabel?: string;
};

const TONES = {
  warning: { palette: "orange", icon: FaExclamationTriangle },
  info: { palette: "blue", icon: FaRegCommentDots }
} as const;

/**
 * Notices that change what the page means, as one line each: title, body, and the way out.
 * Callers pass only `prominent` notices, most important first.
 */
export function SubmissionNoticeStrip({ notices }: { notices: SubmissionHeaderNotice[] }) {
  if (notices.length === 0) return null;
  return (
    <Box role="region" aria-label="Submission notice" w="100%">
      {notices.map((notice) => {
        const tone = TONES[notice.tone];
        return (
          <HStack
            key={notice.id}
            data-testid={`submission-notice-${notice.id}`}
            colorPalette={tone.palette}
            bg="colorPalette.subtle"
            borderWidth="1px"
            borderColor="colorPalette.muted"
            borderRadius="md"
            px={3}
            py={1.5}
            gap={2}
            flexWrap="wrap"
            fontSize="sm"
          >
            <Icon as={tone.icon} color="colorPalette.fg" aria-hidden flexShrink={0} />
            <Text as="h2" fontSize="sm" fontWeight="semibold" m={0}>
              {notice.title}
            </Text>
            {notice.body && (
              <ReportBlock>
                <Text flex="1 1 320px" color="colorPalette.fg">
                  {notice.body}
                </Text>
              </ReportBlock>
            )}
            {notice.action && (
              <Button asChild size="xs" variant="outline" colorPalette={tone.palette} bg="bg">
                <NextLink href={notice.action.href}>{notice.action.label}</NextLink>
              </Button>
            )}
          </HStack>
        );
      })}
    </Box>
  );
}

/**
 * The other notices, as chips in the header row. A notice with an action is a link straight to
 * it (its detail in a tooltip); one without opens a popover with the detail.
 */
export function SubmissionNoticeChips({ notices }: { notices: SubmissionHeaderNotice[] }) {
  if (notices.length === 0) return null;
  return (
    <HStack gap={1} flexWrap="wrap" role="group" aria-label="Submission notices">
      {notices.map((notice) => {
        const tone = TONES[notice.tone];
        const label = notice.chipLabel ?? notice.title;
        const chipStyle = {
          size: "xs" as const,
          variant: "subtle" as const,
          colorPalette: tone.palette,
          borderWidth: "1px",
          borderColor: "colorPalette.muted",
          borderRadius: "full",
          fontWeight: "semibold"
        };
        if (notice.action) {
          return (
            <Tooltip
              key={notice.id}
              content={
                <>
                  {notice.title}
                  {notice.body ? (
                    <>
                      {" "}
                      <ReportBlock>{notice.body}</ReportBlock>
                    </>
                  ) : null}
                </>
              }
            >
              <Button asChild {...chipStyle} data-testid={`submission-notice-${notice.id}`}>
                <NextLink href={notice.action.href}>
                  <Icon as={tone.icon} aria-hidden />
                  {label}
                </NextLink>
              </Button>
            </Tooltip>
          );
        }
        return (
          <Popover.Root key={notice.id} positioning={{ placement: "bottom-start" }}>
            <Popover.Trigger asChild>
              <Button {...chipStyle} data-testid={`submission-notice-${notice.id}`}>
                <Icon as={tone.icon} aria-hidden />
                {label}
              </Button>
            </Popover.Trigger>
            <Portal>
              <Popover.Positioner>
                <Popover.Content maxW="360px">
                  <Popover.Arrow>
                    <Popover.ArrowTip />
                  </Popover.Arrow>
                  <Popover.Body fontSize="sm">
                    <Text fontWeight="semibold">{notice.title}</Text>
                    {notice.body && (
                      <ReportBlock>
                        <Text color="fg.muted">{notice.body}</Text>
                      </ReportBlock>
                    )}
                  </Popover.Body>
                </Popover.Content>
              </Popover.Positioner>
            </Portal>
          </Popover.Root>
        );
      })}
    </HStack>
  );
}
