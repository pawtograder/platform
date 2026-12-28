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
 * The self-review deadline the database schedules (see `check_assignment_deadlines_passed`):
 * `release_at + deadline_offset` when the instructor set a release time, otherwise the student's
 * effective due date (lab scheduling and their own or their group's extensions) plus the offset.
 * This is the estimate shown before the self-review exists. Once it does, its own due date is the
 * one that counts: for a submission made on time whose files landed after the deadline, the window
 * starts when the files landed, and later extensions and due date changes move it.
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
 * Shown instead of a self-review estimate or the finalize button while a group's deadline could not
 * be read: the server computes it from every member's deadline, which the student cannot see.
 */
export function GroupDeadlineUnavailable({ onRetry }: { onRetry: () => void }) {
  return (
    <HStack gap={1.5} display="inline-flex" data-testid="group-deadline-unavailable">
      <Text fontSize="sm" color="fg.muted">
        Unable to verify group deadline
      </Text>
      <Button size="2xs" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </HStack>
  );
}

/**
 * Whether an instructor reopened a student (or group) who had finalized early: a finalization
 * exists but a later extension lifted it. The student may change their submission again until the
 * deadline and then finalize again, which reuses their incomplete self-review.
 */
export function canFinalizeAgain({
  hasReopenedFinalization,
  allowEarly,
  releaseAt,
  dueDate
}: {
  hasReopenedFinalization: boolean;
  allowEarly: boolean | null | undefined;
  releaseAt: string | null | undefined;
  dueDate: Date | undefined;
}): boolean {
  if (!hasReopenedFinalization || !allowEarly || !dueDate) return false;
  const now = Date.now();
  if (releaseAt && new Date(releaseAt).getTime() > now) return false;
  return dueDate.getTime() > now;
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
  const assignmentGroupId = (submission ? submission.assignment_group_id : myGroup?.id) ?? undefined;
  const dueDate = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: private_profile_id,
    assignmentGroupId
  });
  const selfReviewDueDate = selfReviewDeadline({
    releaseAt: settings.release_at,
    effectiveDueDate: dueDate.dueDate,
    deadlineOffsetHours: settings.deadline_offset
  });
  const deadlineBasis = settings.release_at ? "the self-review release time" : "the coding assignment due date";
  // The assignment names its self-review rubric, so an existing self-review is found before the
  // rubrics load; matching on useRubric alone showed the estimate and the finalize button until then.
  const selfReviewRubricId = assignment.self_review_rubric_id ?? selfReviewRubric?.id;
  const selfReviewAssignment =
    selfReviewRubricId == null ? undefined : myReviewAssignments.find((a) => a.rubric_id === selfReviewRubricId);
  const [isLoading, setIsLoading] = useState(false);
  const isGrader = useIsGraderOrInstructor();

  if (!settings.enabled || !myReviews || !assignment || isGrader) {
    return <></>;
  }
  // A completed self-review is final; an incomplete one needs nothing here unless an instructor
  // reopened the submission, when the student can finalize again.
  if (selfReviewAssignment && (selfReviewAssignment.completed_at || !dueDate.hasReopenedFinalization)) {
    return <></>;
  }
  // A group's deadline comes from the server; until it is known, show neither an estimate nor the
  // finalize button.
  if (assignmentGroupId && dueDate.isGroupDueDateError) {
    return <GroupDeadlineUnavailable onRetry={dueDate.retryGroupDueDate} />;
  }
  if (assignmentGroupId && dueDate.isGroupDueDateLoading) {
    return <Skeleton height="20px" width="160px" />;
  }
  if (selfReviewAssignment) {
    if (
      !canFinalizeAgain({
        hasReopenedFinalization: dueDate.hasReopenedFinalization,
        allowEarly: settings.allow_early,
        releaseAt: settings.release_at,
        dueDate: dueDate.dueDate
      })
    ) {
      return <></>;
    }
    return (
      <HStack
        gap={2}
        flexWrap={variant === "compact" ? "wrap" : { base: "wrap", md: "nowrap" }}
        data-testid="self-review-reopened"
      >
        <Text fontSize="sm" color="fg.muted" w={variant === "compact" ? undefined : "100%"} minW={0}>
          Your submission was reopened until <TimeZoneAwareDate date={dueDate.dueDate!} format="MMM d, h:mm a" />. When
          you are done changing it, finalize it again.
        </Text>
        <FinalizeSubmissionEarly
          assignment={assignment}
          private_profile_id={private_profile_id}
          enabled={true}
          setLoading={setIsLoading}
          loading={isLoading}
          compact={variant === "compact"}
        />
      </HStack>
    );
  }
  if (variant === "compact") {
    return (
      <HStack gap={2} flexWrap="wrap" data-testid="self-review-header-action">
        <Text fontSize="sm" color="fg.muted">
          Self-review due <TimeZoneAwareDate date={selfReviewDueDate} format="MMM d, h:mm a" />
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
  if (settings.allow_early) {
    return (
      // Wraps so the finalize button drops below the text at narrow/zoomed widths (WCAG 1.4.10).
      // Only below md: at desktop widths the row stays no-wrap and the text column keeps its
      // w=100% flex basis, so the button shrinks into place exactly as it did before — giving
      // the basis to the column instead made it ~20px narrower and broke the sentence early.
      <HStack flexWrap={{ base: "wrap", md: "nowrap" }}>
        <VStack justifyContent="start" alignItems="start" w="100%" minW={0}>
          <Text>
            A self review will be due at <TimeZoneAwareDate date={selfReviewDueDate} format="full" /> (
            {settings.deadline_offset} hours after {deadlineBasis}).
          </Text>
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
      A self-review will be due at <TimeZoneAwareDate date={selfReviewDueDate} format="full" /> (
      {settings.deadline_offset} hours after {deadlineBasis}).
    </Text>
  );
}
