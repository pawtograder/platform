"use client";

import { regradeRequestFilesHref } from "@/lib/regradeRequestLinks";
import type { RegradeStatus } from "@/utils/supabase/DatabaseTypes";
import { Badge, Box, Button, HStack, Icon, Link as ChakraLink, Tag, Text } from "@chakra-ui/react";
import type { LucideIcon } from "lucide-react";
import { AlertCircle, AlertTriangle, ArrowUp, CheckCircle, Clock, XCircle } from "lucide-react";
import { FaCheck, FaExternalLinkAlt, FaTimes } from "react-icons/fa";

export const REMOVED_RUBRIC_CHECK_LABEL = "Removed rubric check";
export const REMOVED_RUBRIC_CHECK_FILTER_VALUE = "__removed_rubric_check__";

type RegradeCommentRef = {
  rubric_check_id?: number | null;
  deleted_at?: string | null;
};

export type RegradeDeletedCheckShape = {
  resolution_reason?: string | null;
  rubric_check_id?: number | null;
  submission_file_comments?: RegradeCommentRef[] | null;
  submission_artifact_comments?: RegradeCommentRef[] | null;
  submission_comments?: RegradeCommentRef[] | null;
};

/**
 * True when a regrade request's target rubric check was deleted.
 * Covers both rows explicitly flagged with resolution_reason = 'rubric_check_deleted'
 * and historical/closed rows whose check FK was cleared on check deletion.
 */
export function isRubricCheckDeletedForRegrade(row: RegradeDeletedCheckShape): boolean {
  if (row.resolution_reason === "rubric_check_deleted") {
    return true;
  }
  // A soft-deleted general (checkless) comment auto-resolves with comment_deleted, not check deletion.
  if (row.resolution_reason === "comment_deleted") {
    return false;
  }
  const backingComment =
    row.submission_file_comments?.[0] ?? row.submission_artifact_comments?.[0] ?? row.submission_comments?.[0];
  const rubricCheckId = backingComment?.rubric_check_id ?? row.rubric_check_id ?? null;
  if (rubricCheckId != null) {
    return false;
  }
  if (!backingComment) {
    return true;
  }
  return (
    backingComment.deleted_at != null && (row.resolution_reason === "grader" || row.resolution_reason === "instructor")
  );
}

export function RubricCheckRemovedBadge() {
  return (
    <Badge colorPalette="orange" size="sm" variant="surface">
      {REMOVED_RUBRIC_CHECK_LABEL}
    </Badge>
  );
}

export const statusConfig: Record<
  RegradeStatus,
  {
    colorPalette: string;
    icon: LucideIcon;
    label: string;
  }
> = {
  draft: {
    colorPalette: "gray",
    icon: Clock,
    label: "Draft"
  },
  opened: {
    colorPalette: "orange",
    icon: AlertCircle,
    label: "Pending"
  },
  resolved: {
    colorPalette: "blue",
    icon: CheckCircle,
    label: "Resolved"
  },
  escalated: {
    colorPalette: "red",
    icon: ArrowUp,
    label: "Escalated"
  },
  closed: {
    colorPalette: "gray",
    icon: XCircle,
    label: "Closed"
  }
};

export function StatusCell({
  status,
  resolutionReason,
  isRubricCheckDeleted
}: {
  status: RegradeStatus;
  resolutionReason?: string | null;
  isRubricCheckDeleted?: boolean;
}) {
  const config = statusConfig[status];
  const StatusIcon = config.icon;
  const needsAction =
    resolutionReason === "rubric_check_deleted" ||
    resolutionReason === "comment_deleted" ||
    (Boolean(isRubricCheckDeleted) && status !== "closed");

  return (
    <HStack gap={1.5} flexWrap="wrap">
      <Tag.Root colorPalette={config.colorPalette} variant="surface">
        <HStack gap={1}>
          <Icon as={StatusIcon} boxSize={3} />
          <Tag.Label>{config.label}</Tag.Label>
        </HStack>
      </Tag.Root>
      {needsAction && (
        <Badge colorPalette="orange" size="sm" variant="surface">
          <HStack gap={1}>
            <Icon as={AlertTriangle} boxSize={3} />
            <Text>Action needed</Text>
          </HStack>
        </Badge>
      )}
    </HStack>
  );
}

export function AppealGrantedCell({
  status,
  closedPoints,
  resolvedPoints
}: {
  status: RegradeStatus;
  closedPoints: number | null;
  resolvedPoints: number | null;
}) {
  const isAppealGranted =
    status === "closed" && closedPoints !== null && resolvedPoints !== null && closedPoints !== resolvedPoints;

  if (status !== "closed") {
    return <Text color="fg.muted">N/A</Text>;
  }

  return (
    <HStack gap={1}>
      <Icon as={isAppealGranted ? FaCheck : FaTimes} boxSize={3} color={isAppealGranted ? "green.500" : "red.500"} />
      <Text color={isAppealGranted ? "green.500" : "red.500"}>{isAppealGranted ? "Yes" : "No"}</Text>
    </HStack>
  );
}

/**
 * Opens the submission files view with the regrade request anchor (same deep link as notifications).
 */
export function RegradeRequestContextLink({
  courseId,
  assignmentId,
  submissionId,
  regradeRequestId
}: {
  courseId: number;
  assignmentId: number;
  submissionId: number;
  regradeRequestId: number;
}) {
  const href = regradeRequestFilesHref({ courseId, assignmentId, submissionId, regradeRequestId });

  return (
    <HStack>
      <Button variant="ghost" size="sm" asChild>
        <a href={href} target="_blank" rel="noopener noreferrer">
          <HStack gap={1}>
            <Text fontSize="sm">Open</Text>
            <Icon as={FaExternalLinkAlt} boxSize={3} />
          </HStack>
        </a>
      </Button>
    </HStack>
  );
}

export function StudentOrGroupLabel({
  assignmentGroupsMembers,
  profileName
}: {
  assignmentGroupsMembers?: { profiles: { name: string | null } | null }[] | null;
  profileName?: string | null;
}) {
  if (assignmentGroupsMembers?.length) {
    return (
      <Text>
        Group:{" "}
        {assignmentGroupsMembers
          .map((member) => member.profiles?.name)
          .filter(Boolean)
          .join(", ")}
      </Text>
    );
  }
  return <Text>{profileName || "Unknown"}</Text>;
}

/**
 * Student/Group column cell shared by the course-wide and per-assignment regrade tables: the
 * student or group name followed by an Open link to the request. Centered vertically so a
 * single-line name lines up with the Open button and the rest of the row.
 */
export function StudentOrGroupCell({
  assignmentGroupsMembers,
  profileName,
  link
}: {
  assignmentGroupsMembers?: { profiles: { name: string | null } | null }[] | null;
  profileName?: string | null;
  /** Omit to render the name without an Open link. */
  link?: { courseId: number; assignmentId: number; submissionId: number; regradeRequestId: number };
}) {
  return (
    <HStack align="center">
      <StudentOrGroupLabel assignmentGroupsMembers={assignmentGroupsMembers} profileName={profileName} />
      {link && <RegradeRequestContextLink {...link} />}
    </HStack>
  );
}

export function AssignmentTitleCell({ title, href }: { title: string; href: string }) {
  return (
    <Box maxW="220px">
      <ChakraLink href={href} target="_blank" rel="noopener noreferrer" fontSize="sm" colorPalette="blue">
        {title}
      </ChakraLink>
    </Box>
  );
}
