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
import { useAssignmentDueDate } from "@/hooks/useCourseController";
import { useWritableSubmissionReviews } from "@/hooks/useSubmission";
import { HStack, Text, VStack } from "@chakra-ui/react";
import { addHours } from "date-fns";
import { useState } from "react";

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
  const dueDate = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: private_profile_id,
    assignmentGroupId: undefined
  });
  const selfReviewDueDate = addHours(dueDate.dueDate || new Date(), settings.deadline_offset || 0);
  const selfReviewAssignment = myReviewAssignments.find((a) => a.rubric_id === selfReviewRubric?.id);
  const [isLoading, setIsLoading] = useState(false);
  const isGrader = useIsGraderOrInstructor();

  if (!settings.enabled || !myReviews || !assignment || isGrader) {
    return <></>;
  }
  if (!selfReviewAssignment && variant === "compact") {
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
  if (!selfReviewAssignment) {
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
              {settings.deadline_offset} hours after the coding assignment due date).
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
        {settings.deadline_offset} hours after the coding assignment due date).
      </Text>
    );
  }
  return <></>;
}
