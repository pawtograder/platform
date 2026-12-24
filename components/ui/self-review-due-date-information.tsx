"use client";
import FinalizeSubmissionEarly from "@/app/course/[course_id]/assignments/[assignment_id]/finalizeSubmissionEarly";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import {
  useAssignmentController,
  useMyReviewAssignments,
  useRubric,
  useSelfReviewSettings
} from "@/hooks/useAssignment";
import { useClassProfiles, useIsGraderOrInstructor } from "@/hooks/useClassProfiles";
import { useAssignmentDueDate, useAssignmentGroupForUser } from "@/hooks/useCourseController";
import { useSubmissionMaybe, useWritableSubmissionReviews } from "@/hooks/useSubmission";
import { Button, HStack, Skeleton, Text, VStack } from "@chakra-ui/react";
import { addHours } from "date-fns";
import { useState } from "react";

/**
 * The self-review deadline the database schedules (see `auto_assign_self_reviews`): `release_at +
 * deadline_offset` when the instructor set a release time, otherwise the student's effective due
 * date (lab scheduling and their own or their group's extensions) plus the offset.
 */
export function selfReviewDeadline({
  releaseAt,
  effectiveDueDate,
  deadlineOffsetHours
}: {
  releaseAt: string | null | undefined;
  effectiveDueDate: Date | undefined;
  deadlineOffsetHours: number | null | undefined;
}): Date {
  const base = releaseAt ? new Date(releaseAt) : (effectiveDueDate ?? new Date());
  return addHours(base, deadlineOffsetHours || 0);
}

/**
 * When the self review is due and, if the assignment allows it, the button to finalize early.
 * `compact` is the one-line form for the submission header: the due date as a short label beside
 * the button (the button's confirmation still explains that finalizing locks the submission).
 */
export default function SelfReviewDueDateInformation({ variant = "full" }: { variant?: "full" | "compact" } = {}) {
  const settings = useSelfReviewSettings();
  const selfReviewRubric = useRubric("self-review");
  const myReviewAssignments = useMyReviewAssignments();
  const myReviews = useWritableSubmissionReviews();
  const { private_profile_id } = useClassProfiles();
  const { assignment } = useAssignmentController();
  // The header renders this inside the viewed submission, whose group is the one the database
  // uses; outside a submission, fall back to the student's group for the assignment.
  const submission = useSubmissionMaybe();
  const myGroup = useAssignmentGroupForUser({ assignment_id: assignment.id });
  const effectiveGroupId = (submission ? submission.assignment_group_id : myGroup?.id) ?? undefined;
  const dueDate = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: private_profile_id,
    assignmentGroupId: effectiveGroupId
  });
  const isGroupDeadlineLoading = Boolean(effectiveGroupId && dueDate.isGroupDueDateLoading);
  const isGroupDeadlineError = Boolean(effectiveGroupId && dueDate.isGroupDueDateError);
  const selfReviewDueDate = selfReviewDeadline({
    releaseAt: settings.release_at,
    effectiveDueDate: dueDate.dueDate,
    deadlineOffsetHours: settings.deadline_offset
  });
  const deadlineBasis = settings.release_at ? "the self-review release time" : "the coding assignment due date";
  const selfReviewRubricId = assignment.self_review_rubric_id ?? selfReviewRubric?.id;
  const selfReviewAssignment = [...myReviewAssignments]
    .filter((a) => selfReviewRubricId != null && a.rubric_id === selfReviewRubricId)
    .sort((a, b) => {
      const aMatchesCurrent = Boolean(submission && a.submission_id === submission.id);
      const bMatchesCurrent = Boolean(submission && b.submission_id === submission.id);
      if (aMatchesCurrent !== bMatchesCurrent) return aMatchesCurrent ? -1 : 1;
      const aTime = a.created_at ? new Date(a.created_at).getTime() : 0;
      const bTime = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (aTime !== bTime) return bTime - aTime;
      return (b.id ?? 0) - (a.id ?? 0);
    })[0];
  const displayedSelfReviewDueDate = selfReviewAssignment?.due_date
    ? new Date(selfReviewAssignment.due_date)
    : selfReviewDueDate;
  const linkedSelfReview = selfReviewAssignment
    ? myReviews?.find((r) => r.id === selfReviewAssignment.submission_review_id)
    : undefined;
  const selfReviewCompleted = Boolean(selfReviewAssignment?.completed_at || linkedSelfReview?.completed_at);
  const [isLoading, setIsLoading] = useState(false);
  const isGrader = useIsGraderOrInstructor();
  const hasFutureScheduledRelease = Boolean(
    settings?.release_at && new Date(settings.release_at).getTime() > Date.now()
  );
  // Allow early re-finalization whenever an incomplete self-review exists while submissions are
  // still open and not currently finalized early (including after deleting a negative
  // early-finalization exception, not only after adding a positive reopening exception), once
  // any group deadline has been authoritatively verified.
  const canRefinalizeReopened = Boolean(
    selfReviewAssignment &&
      !selfReviewCompleted &&
      settings?.allow_early &&
      dueDate.dueDate &&
      !isGroupDeadlineLoading &&
      !isGroupDeadlineError &&
      !dueDate.isFinalizedEarly &&
      dueDate.dueDate.getTime() > Date.now() &&
      !hasFutureScheduledRelease
  );

  if (!settings.enabled || !myReviews || !assignment || isGrader) {
    return <></>;
  }
  const needsVerifiedGroupDeadline =
    Boolean(effectiveGroupId) &&
    ((!selfReviewAssignment && !settings.release_at) ||
      Boolean(
        selfReviewAssignment &&
          !selfReviewCompleted &&
          settings?.allow_early &&
          !dueDate.isFinalizedEarly &&
          !hasFutureScheduledRelease
      ));
  if (needsVerifiedGroupDeadline && isGroupDeadlineError) {
    return (
      <HStack gap={2} flexWrap="wrap" data-testid="self-review-header-action">
        <Text fontSize="sm" color="fg.muted">
          Unable to verify group deadline for self-review.
        </Text>
        <Button size="2xs" variant="outline" onClick={() => dueDate.retryGroupDueDate?.()}>
          Retry
        </Button>
      </HStack>
    );
  }
  if (needsVerifiedGroupDeadline && isGroupDeadlineLoading) {
    return <Skeleton height="20px" width="160px" />;
  }
  if ((!selfReviewAssignment || canRefinalizeReopened) && variant === "compact") {
    return (
      <HStack gap={2} flexWrap="wrap" data-testid="self-review-header-action">
        <Text fontSize="sm" color="fg.muted">
          Self-review due <TimeZoneAwareDate date={displayedSelfReviewDueDate} format="MMM d, h:mm a" />
        </Text>
        {settings.allow_early && (
          <FinalizeSubmissionEarly
            assignment={assignment}
            private_profile_id={private_profile_id}
            enabled={settings.allow_early}
            setLoading={setIsLoading}
            loading={isLoading}
            compact
          />
        )}
      </HStack>
    );
  }
  if (!selfReviewAssignment || canRefinalizeReopened) {
    if (settings.allow_early) {
      return (
        // Wraps so the finalize button drops below the text at narrow/zoomed widths (WCAG 1.4.10).
        // Only below md: at desktop widths the row stays no-wrap and the text column keeps its
        // w=100% flex basis, so the button shrinks into place exactly as it did before — giving
        // the basis to the column instead made it ~20px narrower and broke the sentence early.
        <HStack flexWrap={{ base: "wrap", md: "nowrap" }}>
          <VStack justifyContent="start" alignItems="start" w="100%" minW={0}>
            {selfReviewAssignment?.due_date ? (
              <Text>
                Your self review is due at <TimeZoneAwareDate date={displayedSelfReviewDueDate} format="full" />.
              </Text>
            ) : (
              <Text>
                A self review will be due at <TimeZoneAwareDate date={displayedSelfReviewDueDate} format="full" /> (
                {settings.deadline_offset} hours after {deadlineBasis}).
              </Text>
            )}
            <Text fontSize="sm" color="fg.muted">
              If you are finished with the programming assignment, you can submit your self review early. However, once
              you begin the self review, you will not be able to change your submission.
            </Text>
          </VStack>
          <FinalizeSubmissionEarly
            assignment={assignment}
            private_profile_id={private_profile_id}
            enabled={settings.allow_early}
            setLoading={setIsLoading}
            loading={isLoading}
          />
        </HStack>
      );
    }
    return (
      <Text>
        A self-review will be due at <TimeZoneAwareDate date={displayedSelfReviewDueDate} format="full" /> (
        {settings.deadline_offset} hours after {deadlineBasis}).
      </Text>
    );
  }
  return <></>;
}
