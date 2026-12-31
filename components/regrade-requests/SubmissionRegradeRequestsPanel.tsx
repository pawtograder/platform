"use client";

import { Alert } from "@/components/ui/alert";
import RegradeRequestWrapper from "@/components/ui/regrade-request-wrapper";
import {
  useAssignmentController,
  useRegradeRequestsBySubmission,
  useReviewAssignmentRubricParts,
  useRubricCriteria
} from "@/hooks/useAssignment";
import { useActiveReviewAssignment, useActiveReviewAssignmentId } from "@/hooks/useSubmissionReview";
import {
  useIsOrphanedRegradeRequest,
  useRegradeRequestCheckName,
  useRegradeRequestRubricCheck
} from "@/hooks/useOrphanedRegradeRequest";
import type { RegradeRequest, RegradeStatus, ReviewAssignments } from "@/utils/supabase/DatabaseTypes";
import { Badge, Box, Heading, HStack, Icon, Link as ChakraLink, Text, VStack } from "@chakra-ui/react";
import { formatRelative } from "date-fns";
import { AlertCircle, ArrowUp, CheckCircle, Clock, XCircle } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { usePathname, useSearchParams } from "next/navigation";
import NextLink from "next/link";
import { useMemo, useRef, type MouseEvent } from "react";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { useScrollToHashTarget } from "@/hooks/useScrollToHashTarget";
import { ignoreAssignedReviewParams } from "@/lib/ignoreAssignedReviewParams";
import {
  isRegradeRequestOutsideReviewAssignment,
  regradeRequestAnchorId,
  regradeRequestHrefFromSubmissionView
} from "@/lib/regradeRequestLinks";
import { requestHashTargetScroll } from "@/lib/scrollToHashTarget";

// Mirror of statusConfig used across the regrade request UIs (InstructorRegradeTableShared,
// RegradeRequestsTable). Kept local so this panel renders consistent status badges.
const statusConfig: Record<RegradeStatus, { colorPalette: string; icon: LucideIcon; label: string }> = {
  draft: { colorPalette: "gray", icon: Clock, label: "Draft" },
  opened: { colorPalette: "orange", icon: AlertCircle, label: "Pending" },
  resolved: { colorPalette: "blue", icon: CheckCircle, label: "Resolved" },
  escalated: { colorPalette: "red", icon: ArrowUp, label: "Escalated" },
  closed: { colorPalette: "gray", icon: XCircle, label: "Closed" }
};

const ACTIVE_STATUSES: RegradeStatus[] = ["draft", "opened", "escalated"];

function isActive(status: RegradeStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

function OrphanedRegradeRequestAlert({ request }: { request: RegradeRequest }) {
  if (request.resolution_reason === "rubric_check_deleted") {
    if (request.status === "escalated") {
      return (
        <Alert status="info" title="Rubric check removed">
          The rubric check this request referenced was removed from the rubric. Your escalated request and discussion
          history are preserved below for the instructor.
        </Alert>
      );
    }
    return (
      <Alert status="warning" title="Rubric check removed">
        The rubric check this request referenced was removed from the rubric. Review your updated grade and escalate if
        you still disagree.
      </Alert>
    );
  }

  if (request.resolution_reason === "comment_deleted") {
    return (
      <Alert status="warning" title="Action needed">
        The grade this request referenced was changed during re-grading — review the updated grade and escalate if you
        still disagree.
      </Alert>
    );
  }

  if (request.status === "escalated") {
    return (
      <Alert status="info" title="Grade updated">
        The grade this request referenced was removed during re-grading. Your escalated request and discussion history
        are preserved below for the instructor.
      </Alert>
    );
  }

  return (
    <Alert status="warning" title="Grade updated">
      The grade this request referenced was removed during re-grading. Review the discussion below and escalate if you
      still disagree.
    </Alert>
  );
}

function OrphanedRegradeRequestPanel({ request }: { request: RegradeRequest }) {
  const checkName = useRegradeRequestCheckName(request);
  const rubricCheck = useRegradeRequestRubricCheck(request);
  const boxRef = useRef<HTMLDivElement>(null);
  // This panel is the only anchor for a request whose comment is gone, and it renders only after
  // the regrade requests load, long after the browser's own anchor jump.
  useScrollToHashTarget(regradeRequestAnchorId(request.id), boxRef);

  return (
    <Box ref={boxRef} id={regradeRequestAnchorId(request.id)} w="100%">
      <RegradeRequestWrapper regradeRequestId={request.id}>
        <Box borderWidth="1px" borderColor="border.warning" borderRadius="md" p={2} w="100%" fontSize="sm">
          <Text fontSize="sm" fontWeight="semibold" mb={1}>
            {checkName}
          </Text>
          {rubricCheck?.description && (
            <Text fontSize="xs" color="fg.muted" mb={2}>
              {rubricCheck.description}
            </Text>
          )}
          <OrphanedRegradeRequestAlert request={request} />
        </Box>
      </RegradeRequestWrapper>
    </Box>
  );
}

/** The review assignment the viewer is working on, and the rubric parts it is limited to. */
type ActiveReviewAssignmentScope = {
  reviewAssignment: ReviewAssignments | undefined;
  assignedRubricPartIds: number[];
};

/**
 * Compact summary row for regrade requests that still have a live anchor in the rubric sidebar.
 */
function AnchoredRegradeRequestRow({
  request,
  reviewAssignmentScope
}: {
  request: RegradeRequest;
  reviewAssignmentScope: ActiveReviewAssignmentScope;
}) {
  const rubricCheck = useRegradeRequestRubricCheck(request);
  const rubricCriteria = useRubricCriteria(rubricCheck?.rubric_criteria_id);
  const checkName = useRegradeRequestCheckName(request);
  const config = statusConfig[request.status as RegradeStatus] ?? statusConfig.opened;
  const StatusIcon = config.icon;

  // Final points: prefer instructor's closed_points, fall back to grader's resolved_points.
  const finalPoints = request.closed_points ?? request.resolved_points;
  // The anchor lives in the rubric sidebar, which every tab but Grade renders (this panel sits in
  // that sidebar too). No-submission assignments render the rubric on /grade and have no Files tab.
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { assignment } = useAssignmentController();
  const { reviewAssignment, assignedRubricPartIds } = reviewAssignmentScope;
  // A part-scoped review assignment hides the rest of its rubric, anchor included. For a request
  // outside it, link to the full rubric the way the sidebar's Full Rubric toggle does; dropping
  // review_assignment_id alone would let the provider auto-select the assignment again.
  const outsideReviewAssignment = isRegradeRequestOutsideReviewAssignment({
    reviewAssignmentRubricId: reviewAssignment?.rubric_id,
    assignedRubricPartIds,
    checkRubricId: rubricCheck?.rubric_id,
    checkRubricPartId: rubricCriteria?.rubric_part_id
  });
  const linkSearchParams =
    outsideReviewAssignment && reviewAssignment
      ? ignoreAssignedReviewParams(new URLSearchParams(searchParams?.toString() ?? ""), true, {
          activeReviewAssignmentId: reviewAssignment.id,
          myAssignedReviews: [reviewAssignment]
        })
      : searchParams;
  const viewHref = regradeRequestHrefFromSubmissionView(
    pathname,
    {
      courseId: request.class_id,
      assignmentId: request.assignment_id,
      submissionId: request.submission_id,
      regradeRequestId: request.id
    },
    { searchParams: linkSearchParams, isNoSubmissionAssignment: assignment?.repo_mode === "no_submission" }
  );

  // When the target anchor is already on the current page, handle the jump in-page: NextLink's
  // client router updates the URL via history.pushState (which does not fire `hashchange`), and a
  // repeat click when the hash already matches will not fire `hashchange` either.
  const handleViewClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    let targetUrl: URL;
    try {
      targetUrl = new URL(viewHref, window.location.href);
    } catch {
      return;
    }
    const isSamePage =
      targetUrl.origin === window.location.origin &&
      targetUrl.pathname === window.location.pathname &&
      targetUrl.search === window.location.search &&
      targetUrl.hash.length > 1;
    if (!isSamePage) {
      return;
    }
    e.preventDefault();
    if (window.location.hash === targetUrl.hash) {
      requestHashTargetScroll(targetUrl.hash.slice(1));
    } else {
      window.location.hash = targetUrl.hash;
    }
  };

  return (
    <Box borderWidth="1px" borderColor="border.subtle" borderRadius="md" p={2} w="100%">
      <HStack justify="space-between" align="start" flexWrap="wrap" gap={2}>
        <VStack align="start" gap={1} flex="1" minW="0">
          <HStack gap={2} flexWrap="wrap">
            <Badge colorPalette={config.colorPalette} size="sm">
              <HStack gap={1}>
                <Icon as={StatusIcon} boxSize={3} />
                <Text>{config.label}</Text>
              </HStack>
            </Badge>
            <Text fontSize="sm" fontWeight="medium">
              {checkName || rubricCheck?.name || "General"}
            </Text>
          </HStack>
          <HStack gap={3} flexWrap="wrap" fontSize="xs" color="fg.muted">
            <Text>
              Initial:{" "}
              <ReportBlock>
                <Text as="span" fontWeight="semibold" color="fg.default">
                  {request.initial_points ?? "-"}
                </Text>
              </ReportBlock>
            </Text>
            <Text>
              Final:{" "}
              <ReportBlock>
                <Text as="span" fontWeight="semibold" color="fg.default">
                  {finalPoints ?? "-"}
                </Text>
              </ReportBlock>
            </Text>
          </HStack>
          <HStack gap={3} flexWrap="wrap" fontSize="xs" color="fg.muted">
            <Text>
              Created{" "}
              <Text as="span" data-visual-test="transparent" data-visual-placeholder="relative-time">
                {formatRelative(new Date(request.created_at), new Date())}
              </Text>
            </Text>
            <Text>
              Updated{" "}
              <Text as="span" data-visual-test="transparent" data-visual-placeholder="relative-time">
                {formatRelative(new Date(request.last_updated_at), new Date())}
              </Text>
            </Text>
          </HStack>
        </VStack>
        <ChakraLink asChild fontSize="sm" colorPalette="blue">
          <NextLink href={viewHref} onClick={handleViewClick}>
            View
          </NextLink>
        </ChakraLink>
      </HStack>
    </Box>
  );
}

function RegradeRequestRow({
  request,
  reviewAssignmentScope
}: {
  request: RegradeRequest;
  reviewAssignmentScope: ActiveReviewAssignmentScope;
}) {
  const isOrphaned = useIsOrphanedRegradeRequest(request);

  if (isOrphaned) {
    return <OrphanedRegradeRequestPanel request={request} />;
  }

  return <AnchoredRegradeRequestRow request={request} reviewAssignmentScope={reviewAssignmentScope} />;
}

/**
 * Lists all regrade requests for a single submission, grouped together independently of
 * whether each request's underlying comment is currently rendered on the page. Active requests
 * (draft/opened/escalated) are shown first, followed by resolved/closed ones. Requests whose
 * backing comment was soft-deleted render their full thread here via RegradeRequestWrapper.
 *
 * Renders nothing when there are no regrade requests for the submission.
 */
export default function SubmissionRegradeRequestsPanel({ submissionId }: { submissionId: number }) {
  const requests = useRegradeRequestsBySubmission(submissionId);
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const activeReviewAssignment = useActiveReviewAssignment();
  const assignedRubricParts = useReviewAssignmentRubricParts(activeReviewAssignmentId);
  const reviewAssignmentScope = useMemo<ActiveReviewAssignmentScope>(
    () => ({
      reviewAssignment: activeReviewAssignment,
      assignedRubricPartIds: assignedRubricParts.map((part) => part.rubric_part_id)
    }),
    [activeReviewAssignment, assignedRubricParts]
  );

  const sortedRequests = useMemo(() => {
    return [...(requests ?? [])].sort((a, b) => {
      const aActive = isActive(a.status as RegradeStatus);
      const bActive = isActive(b.status as RegradeStatus);
      if (aActive !== bActive) {
        // Active requests come first
        return aActive ? -1 : 1;
      }
      // Same category, newest first
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });
  }, [requests]);

  if (!sortedRequests || sortedRequests.length === 0) {
    return null;
  }

  return (
    <Box w="100%">
      <Heading as="h2" size="sm" mb={2}>
        Regrade Requests ({sortedRequests.length})
      </Heading>
      <VStack align="stretch" gap={2}>
        {sortedRequests.map((request) => (
          <RegradeRequestRow key={request.id} request={request} reviewAssignmentScope={reviewAssignmentScope} />
        ))}
      </VStack>
    </Box>
  );
}
