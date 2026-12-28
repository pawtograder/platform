"use client";
import FinalizeSubmissionEarly from "@/app/course/[course_id]/assignments/[assignment_id]/finalizeSubmissionEarly";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import {
  canFinalizeAgain,
  GroupDeadlineUnavailable,
  selfReviewDeadline
} from "@/components/ui/self-review-due-date-information";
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
  const { dueDate, isGroupDueDateLoading, isGroupDueDateError, retryGroupDueDate, hasReopenedFinalization } =
    useAssignmentDueDate(assignment, {
      studentPrivateProfileId: enrollment.private_profile_id,
      assignmentGroupId: ourAssignmentGroup?.id
    });
  // A group's deadline comes from the server (it reads every member's deadline); until it is known
  // the local estimate must not decide whether the student may finalize.
  const groupDeadlinePending = Boolean(ourAssignmentGroup?.id) && isGroupDueDateLoading;
  const groupDeadlineFailed = Boolean(ourAssignmentGroup?.id) && isGroupDueDateError;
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
    // An instructor reopened a finalized submission: the student may change it until the deadline
    // and then finalize again, which keeps this self-review (finalize_submission_early reuses it).
    const finalizeAgain =
      !groupDeadlinePending &&
      !groupDeadlineFailed &&
      canFinalizeAgain({
        hasReopenedFinalization,
        allowEarly: review_settings.allow_early,
        releaseAt: review_settings.release_at,
        dueDate
      });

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
          <Button asChild colorPalette="green" variant="solid">
            <Link href={reviewLink}>Complete Self Review</Link>
          </Button>
        </Flex>
        {hasReopenedFinalization && groupDeadlineFailed && <GroupDeadlineUnavailable onRetry={retryGroupDueDate} />}
        {hasReopenedFinalization && groupDeadlinePending && <Skeleton height="20px" width="160px" />}
        {finalizeAgain && dueDate && (
          <Flex
            mt="2"
            w="100%"
            gap="2"
            justifyContent="space-between"
            alignItems={{ base: "flex-start", md: "center" }}
            flexDir={{ base: "column", md: "row" }}
            data-testid="self-review-reopened"
          >
            <Text fontSize="sm" color="fg.muted">
              Your submission was reopened until <TimeZoneAwareDate date={dueDate} format="MMM d, h:mm a" />. When you
              are done changing it, finalize it again.
            </Text>
            <FinalizeSubmissionEarly
              assignment={assignment}
              private_profile_id={enrollment?.private_profile_id}
              enabled={true}
              setLoading={setIsLoading}
              loading={isLoading}
            />
          </Flex>
        )}
      </VStack>
    );
  }

  if (groupDeadlineFailed) {
    return <GroupDeadlineUnavailable onRetry={retryGroupDueDate} />;
  }
  if (!dueDate || groupDeadlinePending) {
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
