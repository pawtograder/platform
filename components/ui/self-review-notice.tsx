"use client";
import FinalizeSubmissionEarly from "@/app/course/[course_id]/assignments/[assignment_id]/finalizeSubmissionEarly";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { selfReviewDeadline } from "@/components/ui/self-review-due-date-information";
import { useMyReviewAssignments, useRubric } from "@/hooks/useAssignment";
import { useAssignmentDueDate, useAssignmentGroupForUser } from "@/hooks/useCourseController";
import { Assignment, SelfReviewSettings, Submission, SubmissionReview, UserRole } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Flex, Heading, Icon, Skeleton, Text, VStack } from "@chakra-ui/react";
import { useOne } from "@refinedev/core";
import { differenceInMinutes } from "date-fns";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { FaCheckCircle, FaExclamationTriangle } from "react-icons/fa";

function SelfReviewNoticeInner({
  review_settings,
  assignment,
  enrollment,
  activeSubmission
}: {
  review_settings: SelfReviewSettings;
  assignment: Assignment;
  enrollment: UserRole;
  activeSubmission?: Submission;
}) {
  const { course_id, assignment_id } = useParams();
  const ourAssignmentGroup = useAssignmentGroupForUser({ assignment_id: assignment.id });
  const { dueDate, isFinalizedEarly, isGroupDueDateLoading, isGroupDueDateError, retryGroupDueDate } =
    useAssignmentDueDate(assignment, {
      studentPrivateProfileId: enrollment.private_profile_id,
      assignmentGroupId: ourAssignmentGroup?.id
    });
  const groupDeadlineUnavailable = Boolean(ourAssignmentGroup?.id && (isGroupDueDateLoading || isGroupDueDateError));
  const myReviewAssignments = useMyReviewAssignments();
  const selfReviewRubric = useRubric("self-review");
  const selfReviewRubricId = assignment.self_review_rubric_id ?? selfReviewRubric?.id;
  // Match the dashboard RPC's selection order: filter to this assignment's self-review rubric,
  // prefer the active submission, then pick the newest review assignment by created_at / id.
  const selfReviewAssignment = [...myReviewAssignments]
    .filter((a) => selfReviewRubricId != null && a.rubric_id === selfReviewRubricId)
    .sort((a, b) => {
      const aMatchesActive = Boolean(activeSubmission && a.submission_id === activeSubmission.id);
      const bMatchesActive = Boolean(activeSubmission && b.submission_id === activeSubmission.id);
      if (aMatchesActive !== bMatchesActive) return aMatchesActive ? -1 : 1;
      const aTime = a.created_at ? new Date(a.created_at).getTime() : 0;
      const bTime = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (aTime !== bTime) return bTime - aTime;
      return (b.id ?? 0) - (a.id ?? 0);
    })[0];
  const shouldFetchLinkedReview = Boolean(
    selfReviewAssignment && !selfReviewAssignment.completed_at && selfReviewAssignment.submission_review_id
  );
  const { data: linkedSubmissionReview, isLoading: isLinkedReviewLoading } = useOne<SubmissionReview>({
    resource: "submission_reviews",
    id: selfReviewAssignment?.submission_review_id ?? "",
    queryOptions: {
      enabled: shouldFetchLinkedReview
    }
  });
  const [isLoading, setIsLoading] = useState(false);

  if (!review_settings) {
    return <Skeleton height="20px" width="80px" />;
  }

  if (selfReviewAssignment) {
    if (shouldFetchLinkedReview && isLinkedReviewLoading) {
      return <Skeleton height="60px" width="100%" />;
    }

    const reviewLink = `/course/${course_id}/assignments/${assignment_id}/submissions/${selfReviewAssignment.submission_id}/files?review_assignment_id=${selfReviewAssignment.id}`;
    const completedAt = selfReviewAssignment.completed_at ?? linkedSubmissionReview?.data?.completed_at ?? null;

    if (completedAt) {
      return (
        <VStack gap="1" alignItems="flex-start" w="100%">
          <Flex alignItems="center" gap="2" flexWrap="wrap">
            <Icon as={FaCheckCircle} color="fg.success" aria-hidden />
            <Heading size="md">Self Review Submitted</Heading>
            <Text fontSize="sm" color="fg.muted">
              Submitted <TimeZoneAwareDate date={completedAt} format="MMM d, h:mm a" />
            </Text>
          </Flex>
          <Flex
            mt="2"
            w="100%"
            gap="2"
            justifyContent="space-between"
            alignItems={{ base: "flex-start", md: "center" }}
            flexDir={{ base: "column", md: "row" }}
          >
            <Text fontSize="sm" color="fg.muted">
              You have submitted your self review for this assignment.
            </Text>
            <Button asChild variant="outline" size="sm">
              <Link href={reviewLink}>View Self Review</Link>
            </Button>
          </Flex>
        </VStack>
      );
    }

    const evalDeadline = selfReviewAssignment.due_date
      ? new Date(selfReviewAssignment.due_date)
      : selfReviewDeadline({
          releaseAt: review_settings.release_at,
          effectiveDueDate: dueDate,
          deadlineOffsetHours: review_settings.deadline_offset
        });
    const hasFutureScheduledRelease = Boolean(
      review_settings.release_at && new Date(review_settings.release_at).getTime() > Date.now()
    );
    // When an incomplete self-review already exists while submissions are still open (e.g.
    // reopened via a positive extension OR by deleting the negative finalization exception, or
    // extended after self-review assignment), allow re-finalizing early alongside completing the
    // self-review once the authoritative group deadline (if grouped) has been verified.
    const canRefinalizeReopened = Boolean(
      review_settings.enabled &&
        review_settings.allow_early &&
        activeSubmission &&
        dueDate &&
        !groupDeadlineUnavailable &&
        !isFinalizedEarly &&
        dueDate.getTime() > Date.now() &&
        !hasFutureScheduledRelease
    );

    return (
      <VStack gap="1" alignItems="flex-start" w="100%">
        <Flex alignItems="center" gap="2" flexWrap="wrap">
          <Icon as={FaExclamationTriangle} aria-hidden />
          <Heading size="md">Self Review Now Due</Heading>
          <Text fontSize="sm" color="fg.muted">
            Due by <TimeZoneAwareDate date={evalDeadline} format="MMM d, h:mm a" />
          </Text>
        </Flex>
        <Flex
          mt="2"
          w="100%"
          gap="2"
          justifyContent="space-between"
          alignItems={{ base: "flex-start", md: "center" }}
          flexDir={{ base: "column", md: "row" }}
        >
          <Text fontSize="sm" color="fg.muted">
            To complete your self review assignment, press the button and answer a few short questions about your
            implementation.
          </Text>
          <Flex gap="2" flexWrap="wrap" alignItems="center">
            {ourAssignmentGroup?.id &&
              isGroupDueDateError &&
              review_settings.enabled &&
              review_settings.allow_early &&
              activeSubmission &&
              !isFinalizedEarly &&
              !hasFutureScheduledRelease && (
                <Flex gap="1.5" alignItems="center">
                  <Text fontSize="xs" color="fg.muted">
                    Unable to verify group deadline
                  </Text>
                  <Button size="2xs" variant="outline" onClick={() => retryGroupDueDate?.()}>
                    Retry
                  </Button>
                </Flex>
              )}
            {canRefinalizeReopened && (
              <FinalizeSubmissionEarly
                assignment={assignment}
                private_profile_id={enrollment.private_profile_id}
                enabled={Boolean(review_settings.allow_early)}
                setLoading={setIsLoading}
                loading={isLoading}
              />
            )}
            <Button asChild colorPalette="green" variant="solid">
              <Link href={reviewLink}>Complete Self Review</Link>
            </Button>
          </Flex>
        </Flex>
      </VStack>
    );
  }

  if (ourAssignmentGroup?.id && isGroupDueDateError) {
    return (
      <Flex alignItems="center" gap="2" flexWrap="wrap">
        <Text fontSize="sm" color="fg.muted">
          Unable to verify group deadline for self review.
        </Text>
        <Button size="xs" variant="outline" onClick={() => retryGroupDueDate?.()}>
          Retry
        </Button>
      </Flex>
    );
  }

  if (!dueDate || (ourAssignmentGroup?.id && isGroupDueDateLoading)) {
    return <Skeleton height="20px" width="80px" />;
  }

  const deadlinePassed = differenceInMinutes(Date.now(), dueDate) > 0;
  const hasFutureScheduledRelease = Boolean(
    review_settings.release_at && new Date(review_settings.release_at).getTime() > Date.now()
  );
  const canFinalizeEarly = !deadlinePassed && activeSubmission !== undefined && !hasFutureScheduledRelease;

  if (!review_settings.enabled) {
    return <></>;
  }

  return (
    <VStack gap="1" alignItems="flex-start" w="100%">
      <Flex alignItems="center" gap="2">
        <Icon as={FaExclamationTriangle} aria-hidden />
        <Heading size="md">Self Review Notice</Heading>
      </Flex>
      {review_settings.release_at ? (
        <Text fontSize="sm" color="fg.muted">
          There is a self review scheduled on this assignment which will release at{" "}
          <TimeZoneAwareDate date={review_settings.release_at} format="MMM d, h:mm a" /> and will be{" "}
          <strong>due {review_settings.deadline_offset} hours later.</strong>
        </Text>
      ) : (
        <Text fontSize="sm" color="fg.muted">
          There is a self review scheduled on this assignment which will release immediately after your deadline passes
          and will be <strong>due {review_settings.deadline_offset} hours later.</strong>
        </Text>
      )}
      {review_settings.allow_early && !hasFutureScheduledRelease && (
        <Flex
          mt="2"
          w="100%"
          gap="2"
          justifyContent="space-between"
          alignItems={{ base: "flex-start", md: "center" }}
          flexDir={{ base: "column", md: "row" }}
        >
          <Text fontSize="sm" color="fg.muted">
            If you are done with your submission, you can finalize it early to be able to submit your self-review early.
          </Text>
          <FinalizeSubmissionEarly
            assignment={assignment}
            private_profile_id={enrollment?.private_profile_id}
            enabled={canFinalizeEarly}
            setLoading={setIsLoading}
            loading={isLoading}
          />
        </Flex>
      )}
    </VStack>
  );
}

export default function SelfReviewNotice(props: {
  review_settings: SelfReviewSettings;
  assignment: Assignment;
  enrollment: UserRole;
  activeSubmission?: Submission;
}) {
  if (!props.review_settings.enabled) {
    return <></>;
  }
  return (
    <Box m={4} borderWidth={1} borderColor="bg.emphasized" borderRadius={4} p={4} bg="bg.subtle" maxW="4xl">
      <SelfReviewNoticeInner {...props} />
    </Box>
  );
}
