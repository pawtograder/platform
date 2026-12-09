"use client";

import { AssignmentFeedbackSummary, submissionHref } from "@/lib/studentSubmissionFeedback";
import Link from "@/components/ui/link";
import { Box, Heading, Icon, List, Text } from "@chakra-ui/react";
import { LuMessageSquareText } from "react-icons/lu";

/**
 * Lists every submission for this student (or group) that has feedback released to them, so a
 * student who resubmitted can find the graded submission from whichever one they landed on.
 * Renders nothing unless some submission other than the one being viewed has feedback.
 */
export function GradedSubmissionsBanner({
  summary,
  currentSubmissionId,
  courseId,
  totalPoints,
  graderInterface
}: {
  summary: AssignmentFeedbackSummary | undefined;
  currentSubmissionId: number;
  courseId: number;
  totalPoints: number | null | undefined;
  graderInterface: boolean;
}) {
  if (!summary) return null;
  const graded = summary.graded;
  const others = graded.filter((g) => g.submissionId !== currentSubmissionId);
  if (others.length === 0) return null;

  const heading =
    others.length === 1
      ? `Feedback was released on submission #${others[0].ordinal}`
      : `Feedback was released on ${others.length} other submissions`;

  return (
    <Box
      role="region"
      aria-label="Graded submissions"
      data-testid="graded-submissions-banner"
      rounded="sm"
      colorPalette="blue"
      bg="colorPalette.subtle"
      borderWidth="1px"
      borderColor="colorPalette.muted"
      px={4}
      py={2}
      m={0}
    >
      <Heading as="h2" size="sm" display="flex" alignItems="center" gap={2}>
        <Icon as={LuMessageSquareText} aria-hidden="true" />
        {heading}
      </Heading>
      <Text fontSize="xs" color="fg.muted">
        All submissions with released feedback:
      </Text>
      <List.Root ps={5} fontSize="sm">
        {graded.map((g) => {
          const isCurrent = g.submissionId === currentSubmissionId;
          const tags = [g.isActive ? "active" : null, isCurrent ? "viewing now" : null].filter(Boolean);
          const score = g.score != null ? ` — ${g.score}${totalPoints != null ? `/${totalPoints}` : ""}` : "";
          const label = `Submission #${g.ordinal}${score}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}`;
          return (
            <List.Item key={g.submissionId}>
              {isCurrent ? (
                <Text as="span" fontWeight="semibold">
                  {label}
                </Text>
              ) : (
                <Link
                  colorPalette="blue"
                  href={submissionHref(courseId, summary.assignmentId, g.submissionId, graderInterface)}
                >
                  {label}
                </Link>
              )}
            </List.Item>
          );
        })}
      </List.Root>
    </Box>
  );
}
