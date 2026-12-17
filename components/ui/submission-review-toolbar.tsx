"use client";

import {
  useAssignmentController,
  useMyReviewAssignments,
  useReviewAssignment,
  useReviewAssignmentRubricParts,
  useRubricById,
  useRubricChecksByRubric,
  useRubricCriteriaByRubric,
  useRubricParts,
  useRubrics,
  useRubricWithParts
} from "@/hooks/useAssignment";
import {
  Box,
  Button,
  Heading,
  HStack,
  Icon,
  List,
  Popover,
  SegmentGroup,
  Skeleton,
  Text,
  VisuallyHidden,
  VStack
} from "@chakra-ui/react";

import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { Tooltip } from "@/components/ui/tooltip";
import { useClassProfiles, useIsGraderOrInstructor, useIsStudent } from "@/hooks/useClassProfiles";
import { useAssignmentGroupWithMembersLoadState } from "@/hooks/useCourseController";
import {
  useAllCommentsForReview,
  useSubmission,
  useSubmissionController,
  useSubmissionReview,
  useSubmissionReviews,
  useWritableSubmissionReviews
} from "@/hooks/useSubmission";
import {
  useActiveReviewAssignmentId,
  useActiveSubmissionReview,
  useActiveSubmissionReviewId,
  useIgnoreAssignedReview,
  useMissingRubricChecksForActiveReview,
  useSetActiveReviewAssignmentId,
  useSetActiveSubmissionReviewId,
  useSetIgnoreAssignedReview
} from "@/hooks/useSubmissionReview";
import { useSubmissionNavigation } from "@/hooks/useNextIncompleteReview";
import {
  computeRubricGradingCompletion,
  gradeTargetsForSubmission,
  perStudentEvaluationBlocked,
  unassignedAssignToStudentMessage,
  unassignedAssignToStudentParts
} from "@/lib/rubricGradingCompletion";
import { useCallback, useMemo, useState } from "react";
import { FaCheck, FaRegCheckCircle } from "react-icons/fa";
import { useRouter } from "next/navigation";
import PersonName from "./person-name";
import { toaster } from "./toaster";

/** "(on Part 1, Part 2) · due Dec 12, 5:00 PM", or "· completed", for one of my review assignments. */
function ReviewAssignmentStatus({ reviewAssignmentId }: { reviewAssignmentId: number }) {
  const reviewAssignment = useReviewAssignment(reviewAssignmentId);
  const assignedRubricParts = useReviewAssignmentRubricParts(reviewAssignmentId);
  const rubric = useRubricWithParts(reviewAssignment?.rubric_id);
  const parts = assignedRubricParts
    .map((part) => rubric?.rubric_parts?.find((p) => p.id === part.rubric_part_id)?.name)
    .filter(Boolean)
    .join(", ");
  if (!reviewAssignment) return null;
  const isPrairieTest = reviewAssignment.deadline_source === "prairietest";
  return (
    <>
      {parts && <span>(on {parts})</span>}
      {reviewAssignment.completed_at ? (
        <span>· {isPrairieTest ? "submitted" : "completed"}</span>
      ) : (
        <span data-visual-test="transparent" data-visual-placeholder="review-status">
          · {isPrairieTest ? "ends" : "due"}{" "}
          <TimeZoneAwareDate date={reviewAssignment.due_date} format="MMM d, h:mm a" />
        </span>
      )}
    </>
  );
}

/**
 * Which review to work on, when there is more than one this viewer can write. Each rubric the
 * viewer is assigned carries its status (pending dot, assigned parts, due date), and picking one
 * makes that assignment the active one, so Complete always acts on the rubric on screen.
 */
function ActiveReviewPicker() {
  const activeSubmissionReviewId = useActiveSubmissionReviewId();
  const writableSubmissionReviews = useWritableSubmissionReviews();
  const setActiveSubmissionReviewId = useSetActiveSubmissionReviewId();
  const setActiveReviewAssignmentId = useSetActiveReviewAssignmentId();
  const submission = useSubmission();
  const myAssignedReviews = useMyReviewAssignments(submission?.id);
  const rubrics = useRubrics();
  if (activeSubmissionReviewId && !writableSubmissionReviews?.find((wr) => wr.id === activeSubmissionReviewId)) {
    return <Skeleton h="32px" w="240px" />;
  }
  return (
    <SegmentGroup.Root
      size="sm"
      aria-label="Review to work on"
      value={activeSubmissionReviewId?.toString() ?? ""}
      onValueChange={(value) => {
        const selectedId = Number(value.value);
        const mine = myAssignedReviews.find((ra) => ra.submission_review_id === selectedId);
        if (mine) setActiveReviewAssignmentId(mine.id);
        else setActiveSubmissionReviewId(selectedId);
      }}
    >
      <SegmentGroup.Indicator />
      {writableSubmissionReviews?.map((review) => {
        const mine = myAssignedReviews.find((ra) => ra.submission_review_id === review.id);
        return (
          <SegmentGroup.Item key={review.id} value={review.id.toString()}>
            <SegmentGroup.ItemText>
              <HStack gap={1} as="span" whiteSpace="nowrap">
                {mine && !mine.completed_at && (
                  <Box as="span" aria-hidden w="7px" h="7px" borderRadius="full" bg="orange.500" flex="none" />
                )}
                <Text as="span" fontWeight="semibold">
                  {rubrics.find((r) => r.id === review.rubric_id)?.name}
                </Text>
                {mine && (
                  <Text as="span" fontWeight="normal" color="fg.muted" display="inline-flex" gap={1}>
                    <ReviewAssignmentStatus reviewAssignmentId={mine.id} />
                  </Text>
                )}
              </HStack>
            </SegmentGroup.ItemText>
            <SegmentGroup.ItemHiddenInput />
          </SegmentGroup.Item>
        );
      })}
    </SegmentGroup.Root>
  );
}

/**
 * Hook to check missing rubric checks for a specific review assignment.
 * Only checks the rubric parts assigned to the review assignment, not the entire rubric.
 *
 * Comments and the per-student part map come from the review that owns the assignment
 * (`reviewAssignment.submission_review_id`), not the active review: the review picker changes only
 * the selected review and leaves the assignment active, so reading the active review would check
 * one rubric's scope against another review's comments and student assignments.
 */
export function useMissingRubricChecksForReviewAssignment(reviewAssignmentId?: number) {
  const reviewAssignment = useReviewAssignment(reviewAssignmentId);
  const reviewAssignmentRubricParts = useReviewAssignmentRubricParts(reviewAssignmentId);
  const assignmentSubmissionReview = useSubmissionReview(reviewAssignment?.submission_review_id);
  const submission = useSubmission();
  const comments = useAllCommentsForReview(assignmentSubmissionReview?.id);

  const rubricPartsRaw = useRubricParts(reviewAssignment?.rubric_id);
  const rubricPartsList = useMemo(() => rubricPartsRaw ?? [], [rubricPartsRaw]);
  const allCriteriaRaw = useRubricCriteriaByRubric(reviewAssignment?.rubric_id);
  const allCriteriaForRubric = useMemo(() => allCriteriaRaw ?? [], [allCriteriaRaw]);
  const reviewAssignmentRubric = useRubricById(reviewAssignment?.rubric_id);
  const allChecksRaw = useRubricChecksByRubric(reviewAssignment?.rubric_id);
  const allChecksForRubric = useMemo(() => allChecksRaw ?? [], [allChecksRaw]);

  // Memoized for the same reason as groupMemberProfileIds below: a bare `.map()` is a fresh array
  // every render, so the rubricPartIdsInScope memo it feeds never memoized, and neither did the main
  // memo that depends on it — which recomputed computeRubricGradingCompletion on every keystroke and
  // every realtime tick in the review UI.
  const assignedRubricPartIds = useMemo(
    () => reviewAssignmentRubricParts.map((part) => part.rubric_part_id),
    [reviewAssignmentRubricParts]
  );

  const rubricPartIdsInScope = useMemo(() => {
    const partIds = assignedRubricPartIds.length > 0 ? assignedRubricPartIds : rubricPartsList.map((p) => p.id);
    return partIds;
  }, [assignedRubricPartIds, rubricPartsList]);

  // SCOPED parts, not the whole rubric. Blocking on a per-student part the grader was never assigned
  // makes a correctly-scoped review assignment unfinishable: computeRubricGradingCompletion below
  // already narrows to rubricPartIdsInScope, so the block check has to agree with it.
  const rubricPartsInScope = useMemo(
    () => rubricPartsList.filter((p) => rubricPartIdsInScope.includes(p.id)),
    [rubricPartsList, rubricPartIdsInScope]
  );

  const { group: groupRow, loaded: groupLoaded } = useAssignmentGroupWithMembersLoadState({
    assignment_group_id: submission.assignment_group_id ?? undefined
  });
  // Memoized: this was a fresh array every render, so the useMemo below never memoized.
  const groupMemberProfileIds = useMemo(
    () => (groupRow?.assignment_groups_members ?? []).map((m) => m.profile_id),
    [groupRow]
  );

  const gradeTargets = useMemo(
    () =>
      gradeTargetsForSubmission({
        assignmentGroupId: submission.assignment_group_id,
        profileId: submission.profile_id,
        groupMemberProfileIds
      }),
    [submission.assignment_group_id, submission.profile_id, groupMemberProfileIds]
  );

  const rubricPartStudentAssignments =
    (assignmentSubmissionReview?.rubric_part_student_assignments as Record<string, string | null> | null) ?? null;

  const gradeTargetsBlocked = perStudentEvaluationBlocked({
    rubricParts: rubricPartsInScope,
    gradeTargets,
    gradeTargetsLoaded: groupLoaded,
    rubricPartStudentAssignments
  });

  // Same scope as the completion calculation: a group submission's assign-to-student part that this
  // review assignment covers must name its student first. validate_review_assignment_completion
  // refuses the completion otherwise.
  const unassignedAtsParts = useMemo(
    () =>
      unassignedAssignToStudentParts({
        rubricParts: rubricPartsList,
        rubricPartStudentAssignments,
        isGroupSubmission: submission.assignment_group_id != null,
        rubricPartIdsInScope,
        reviewRound: reviewAssignmentRubric?.review_round,
        gradeTargets: groupLoaded ? gradeTargets : null
      }),
    [
      rubricPartsList,
      rubricPartStudentAssignments,
      submission.assignment_group_id,
      rubricPartIdsInScope,
      reviewAssignmentRubric?.review_round,
      groupLoaded,
      gradeTargets
    ]
  );

  return useMemo(() => {
    // See the matching note in useMissingRubricChecksForActiveReview: a rubric with no checks is a
    // steady state (the assignment-creation trigger inserts empty grading and self-review rubrics),
    // so it must not be reported as "cannot evaluate" — callers turn that into a button that is
    // disabled forever.
    if (!reviewAssignment || !assignmentSubmissionReview) {
      return {
        missing_required_checks: [],
        missing_optional_checks: [],
        missing_required_criteria: [],
        missing_optional_criteria: [],
        gradeTargetsBlocked: true,
        gradeTargetsLoaded: groupLoaded,
        unassigned_assign_to_student_parts: unassignedAtsParts
      };
    }

    if (!allChecksForRubric.length) {
      return {
        missing_required_checks: [],
        missing_optional_checks: [],
        missing_required_criteria: [],
        missing_optional_criteria: [],
        gradeTargetsBlocked: false,
        gradeTargetsLoaded: groupLoaded,
        unassigned_assign_to_student_parts: unassignedAtsParts
      };
    }

    // Empty lists here mean "cannot evaluate", NOT "nothing missing" — this early return used to
    // hand the dialog four empty arrays, which rendered an enabled "Mark Review Assignment as
    // Complete" on a review whose per-student checks had never been examined.
    if (gradeTargetsBlocked) {
      return {
        missing_required_checks: [],
        missing_optional_checks: [],
        missing_required_criteria: [],
        missing_optional_criteria: [],
        gradeTargetsBlocked: true,
        gradeTargetsLoaded: groupLoaded,
        unassigned_assign_to_student_parts: unassignedAtsParts
      };
    }

    return {
      ...computeRubricGradingCompletion({
        rubricChecks: allChecksForRubric,
        allCriteria: allCriteriaForRubric,
        rubricParts: rubricPartsList,
        comments,
        rubricPartStudentAssignments,
        isGroupSubmission: submission.assignment_group_id != null,
        gradeTargets,
        rubricPartIdsInScope
      }),
      gradeTargetsBlocked: false,
      gradeTargetsLoaded: groupLoaded,
      unassigned_assign_to_student_parts: unassignedAtsParts
    };
  }, [
    reviewAssignment,
    assignmentSubmissionReview,
    allChecksForRubric,
    allCriteriaForRubric,
    rubricPartsList,
    comments,
    rubricPartStudentAssignments,
    gradeTargets,
    rubricPartIdsInScope,
    gradeTargetsBlocked,
    groupLoaded,
    unassignedAtsParts,
    submission.assignment_group_id
  ]);
}

/**
 * What happens after a review is saved as complete. Graders get both "Complete" (stay here) and
 * "Complete and go to next": one grading a whole submission at a time, or wanting to look back over
 * what they just finished, must not be pushed off the page. Students (who complete self-reviews with
 * these same buttons) only ever stay.
 */
function useAfterCompletion(completingSubmissionReviewId?: number) {
  const router = useRouter();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const { nextUrl, isReviewMode } = useSubmissionNavigation({ completingSubmissionReviewId });
  const canGoToNext = isGraderOrInstructor && Boolean(nextUrl);
  const afterCompletion = useCallback(
    (goToNext: boolean) => {
      if (!isGraderOrInstructor) return;
      if (nextUrl) {
        if (goToNext) router.push(nextUrl);
      } else if (isReviewMode) {
        toaster.success({
          title: "All of your assigned reviews are complete",
          description: "There are no more incomplete reviews assigned to you on this assignment."
        });
      }
    },
    [isGraderOrInstructor, isReviewMode, nextUrl, router]
  );
  return { canGoToNext, afterCompletion };
}

/** "Complete" and, when there is somewhere to go, "Complete and go to next" side by side. */
function CompleteButtons({
  canGoToNext,
  isLoading,
  onComplete,
  completeLabel = "Complete"
}: {
  canGoToNext: boolean;
  isLoading: boolean;
  onComplete: (goToNext: boolean) => void;
  completeLabel?: string;
}) {
  return (
    <HStack gap={2} w="100%" flexWrap="wrap">
      <Button
        variant={canGoToNext ? "outline" : "solid"}
        colorPalette="green"
        loading={isLoading}
        onClick={() => onComplete(false)}
      >
        {completeLabel}
      </Button>
      {canGoToNext && (
        <Button variant="solid" colorPalette="green" loading={isLoading} onClick={() => onComplete(true)}>
          Complete and go to next
        </Button>
      )}
    </HStack>
  );
}

/**
 * Dialog content for completing a review assignment.
 */
function CompleteReviewAssignmentDialog({
  reviewAssignment,
  missing_required_checks,
  missing_required_criteria,
  isReleased,
  isLoading,
  setIsLoading,
  canGoToNext,
  onCompleted,
  isPrairieTestExam = false
}: {
  reviewAssignment: {
    id: number;
  };
  /** Offer "Complete and go to next" alongside "Complete". */
  canGoToNext: boolean;
  /** Runs after the review assignment is saved as complete, with the button the grader chose. */
  onCompleted?: (goToNext: boolean) => void;
  missing_required_checks: {
    id: number;
    name: string;
  }[];
  missing_required_criteria: {
    criteria: {
      id: number;
      name: string;
      min_checks_per_submission: number | null;
    };
    check_count_applied: number;
  }[];
  isReleased: boolean;
  isLoading: boolean;
  setIsLoading: (loading: boolean) => void;
  isPrairieTestExam?: boolean;
}) {
  const { private_profile_id } = useClassProfiles();
  const { reviewAssignments } = useAssignmentController();

  return (
    <Popover.Content>
      <Popover.Header>
        <Heading size="sm">{isPrairieTestExam ? "Submit Proctored Exam" : "Complete Review Assignment"}</Heading>
      </Popover.Header>
      <Popover.Body>
        <VStack alignItems="flex-start" gap={2}>
          {missing_required_checks.length > 0 && (
            <VStack alignItems="flex-start" gap={1}>
              <Text fontSize="sm" fontWeight="medium" color="fg.error">
                {isPrairieTestExam
                  ? `Missing Required Exam Items (${missing_required_checks.length}):`
                  : `Missing Required Checks (${missing_required_checks.length}):`}
              </Text>
              <List.Root variant="plain">
                {missing_required_checks.map((check) => (
                  <List.Item key={check.id}>
                    <List.Indicator asChild>
                      <Icon>
                        <FaRegCheckCircle />
                      </Icon>
                    </List.Indicator>
                    {check.name}
                  </List.Item>
                ))}
              </List.Root>
            </VStack>
          )}
          {missing_required_criteria.length > 0 && (
            <VStack alignItems="flex-start" gap={1}>
              <Text fontSize="sm" fontWeight="medium" color="fg.error">
                {isPrairieTestExam
                  ? `Incomplete Required Exam Sections (${missing_required_criteria.length}):`
                  : `Incomplete Required Criteria (${missing_required_criteria.length}):`}
              </Text>
              <List.Root variant="plain">
                {missing_required_criteria.map((item) => (
                  <List.Item key={item.criteria.id}>
                    <List.Indicator asChild>
                      <Icon>
                        <FaRegCheckCircle />
                      </Icon>
                    </List.Indicator>
                    {item.criteria.name} (need {item.criteria.min_checks_per_submission}, have{" "}
                    {item.check_count_applied})
                  </List.Item>
                ))}
              </List.Root>
            </VStack>
          )}
          {(missing_required_checks.length > 0 || missing_required_criteria.length > 0) && (
            <Text fontSize="sm" color="fg.error">
              {isPrairieTestExam
                ? "Complete all required exam items above before submitting your exam."
                : "You must complete all required checks and criteria before marking this review assignment as complete."}
            </Text>
          )}
          {missing_required_checks.length == 0 && missing_required_criteria.length == 0 && (
            <>
              {isPrairieTestExam && (
                <Text fontSize="sm" color="fg.muted">
                  Once submitted, your exam annotations will be locked for grading.
                </Text>
              )}
              <CompleteButtons
                canGoToNext={canGoToNext}
                isLoading={isLoading}
                completeLabel={isPrairieTestExam ? "Submit Exam" : "Complete"}
                onComplete={async (goToNext) => {
                  try {
                    setIsLoading(true);
                    if (isReleased) {
                      toaster.warning({
                        title: "Grade already released",
                        description:
                          "This grade is already released to students. You can still mark this review complete."
                      });
                    }
                    await reviewAssignments.update(reviewAssignment.id, {
                      completed_at: new Date().toISOString(),
                      completed_by: private_profile_id
                    });

                    toaster.success({
                      title: isPrairieTestExam ? "Exam submitted" : "Review assignment marked as complete",
                      description: isPrairieTestExam
                        ? "Your exam annotations have been submitted and locked for grading."
                        : "Your review assignment has been marked as complete."
                    });
                    onCompleted?.(goToNext);
                  } catch (error) {
                    console.error("Error marking review assignment as complete", error);
                    // Extract error message from Supabase error
                    const errorMessage =
                      error instanceof Error
                        ? error.message
                        : isPrairieTestExam
                          ? "Could not submit your exam. Please verify all required items are completed and try again."
                          : "An error occurred while marking the review assignment as complete. Please double-check that all required checks are completed and try again.";
                    toaster.error({
                      title: isPrairieTestExam ? "Cannot submit exam" : "Cannot complete review assignment",
                      description: errorMessage
                    });
                  } finally {
                    setIsLoading(false);
                  }
                }}
              />
            </>
          )}
        </VStack>
      </Popover.Body>
    </Popover.Content>
  );
}

/**
 * Renders a button and popover interface for marking the active review assignment as complete.
 * Only checks the rubric parts assigned to the review assignment.
 */
export function CompleteReviewAssignmentButton({ size = "md" }: { size?: "sm" | "md" } = {}) {
  const isStudent = useIsStudent();
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const reviewAssignment = useReviewAssignment(activeReviewAssignmentId);
  const isPrairieTestExam = isStudent && reviewAssignment?.deadline_source === "prairietest";
  const actionLabel = isPrairieTestExam ? "Submit Exam" : "Complete Review Assignment";
  const completedLabel = isPrairieTestExam
    ? reviewAssignment?.completion_source === "expired"
      ? "Exam Ended (Saved)"
      : reviewAssignment?.completion_source === "revoked"
        ? "Exam Closed"
        : "Exam Submitted"
    : "Review Assignment Completed";
  // The optional lists are not consumed here — the dialog below renders only the required ones.
  const {
    missing_required_checks,
    missing_required_criteria,
    gradeTargetsBlocked,
    gradeTargetsLoaded,
    unassigned_assign_to_student_parts
  } = useMissingRubricChecksForReviewAssignment(activeReviewAssignmentId);
  // The review this assignment completes, which need not be the one the picker has selected.
  const assignmentSubmissionReview = useSubmissionReview(reviewAssignment?.submission_review_id);
  const [isLoading, setIsLoading] = useState(false);
  const { canGoToNext, afterCompletion } = useAfterCompletion();

  // gradeTargetsBlocked added for the same reason as CompleteReviewButton: the missing_* checks
  // below are always arrays and so never gated anything.
  // Spin only while there is genuinely something to wait for -- see the matching note in
  // CompleteReviewButton.
  if (!reviewAssignment || reviewAssignment.completed_at || (gradeTargetsBlocked && !gradeTargetsLoaded)) {
    // Render a loading state or disabled button if already completed
    return (
      <Button size={size} variant="surface" loading={!reviewAssignment?.completed_at}>
        {reviewAssignment?.completed_at ? completedLabel : actionLabel}
      </Button>
    );
  }

  // Group submission with an in-scope assign-to-student part nobody was chosen for: the server
  // refuses this completion, and the grader can fix it right here by picking the student.
  if (unassigned_assign_to_student_parts.length > 0) {
    return (
      <Tooltip content={unassignedAssignToStudentMessage(unassigned_assign_to_student_parts)}>
        <Button variant="surface" disabled>
          {actionLabel}
        </Button>
      </Tooltip>
    );
  }

  // Settled AND blocked is a different state from still-loading, and it used to render the same
  // spinner — one that never resolved, with nothing telling the grader why. The only way to reach
  // it is an empty assignment group, so say that, in the words the completion trigger uses when it
  // refuses the same review server-side.
  if (gradeTargetsBlocked) {
    return (
      <Tooltip content="This submission has no students to grade (its assignment group is empty), so per-student checks cannot be verified. Add the group's member(s) back to the assignment group, or turn off per-student grading for the rubric part.">
        <Button size={size} variant="surface" disabled>
          {actionLabel}
        </Button>
      </Tooltip>
    );
  }

  return (
    <Popover.Root lazyMount>
      <Popover.Trigger asChild>
        <Button size={size} variant="solid" colorPalette="green">
          {actionLabel}
        </Button>
      </Popover.Trigger>
      <Popover.Positioner>
        <CompleteReviewAssignmentDialog
          reviewAssignment={reviewAssignment}
          missing_required_checks={missing_required_checks}
          missing_required_criteria={missing_required_criteria}
          isReleased={Boolean(assignmentSubmissionReview?.released)}
          isLoading={isLoading}
          setIsLoading={setIsLoading}
          canGoToNext={canGoToNext}
          onCompleted={afterCompletion}
          isPrairieTestExam={isPrairieTestExam}
        />
      </Popover.Positioner>
    </Popover.Root>
  );
}

/**
 * Renders a button and popover interface for marking the active submission review as complete.
 *
 * Displays missing required and optional rubric checks and criteria, and prevents completion until all required checks are addressed. On completion, updates the review status and shows a success or error notification.
 */
export function CompleteReviewButton() {
  const submissionController = useSubmissionController();
  const { private_profile_id } = useClassProfiles();
  const {
    missing_required_checks,
    missing_optional_checks,
    missing_required_criteria,
    missing_optional_criteria,
    gradeTargetsBlocked,
    gradeTargetsLoaded,
    unassigned_assign_to_student_parts
  } = useMissingRubricChecksForActiveReview();
  const activeSubmissionReview = useActiveSubmissionReview();
  const [isLoading, setIsLoading] = useState(false);
  const { canGoToNext, afterCompletion } = useAfterCompletion(activeSubmissionReview?.id);

  const markComplete = useCallback(
    async (goToNext: boolean) => {
      if (!activeSubmissionReview) {
        toaster.error({
          title: "Error marking review as complete",
          description: "No active submission review found."
        });
        return;
      }
      try {
        setIsLoading(true);
        if (activeSubmissionReview.released) {
          toaster.warning({
            title: "Grade already released",
            description:
              "This grade is already released to students. Marking complete will update grading after release."
          });
        }
        await submissionController.submission_reviews.update(activeSubmissionReview.id, {
          completed_at: new Date().toISOString(),
          completed_by: private_profile_id
        });

        toaster.success({
          title: "Review marked as complete",
          description: "Your review has been marked as complete."
        });

        afterCompletion(goToNext);
      } catch (error) {
        console.error("Error marking review as complete", error);
        // The completion triggers raise actionable messages (e.g. which part needs a student).
        toaster.error({
          title: "Error marking review as complete",
          description:
            error instanceof Error && error.message
              ? error.message
              : "An error occurred while marking the review as complete."
        });
      } finally {
        setIsLoading(false);
      }
    },
    [activeSubmissionReview, afterCompletion, private_profile_id, submissionController.submission_reviews]
  );

  // The old guard tested the truthiness of `missing_*`, which are always arrays from a useMemo, so
  // it never fired. The real not-ready case is group membership: until it loads we cannot tell an
  // ungraded per-student check from a graded one, and the fallback counts one member's comment as
  // covering the whole group — an all-clear on a review nobody has finished.
  // Spin only while there is genuinely something to wait for. `gradeTargetsBlocked` is false
  // outright for a rubric with no per-student parts, so gating the spinner on `gradeTargetsLoaded`
  // alone would stall the common case behind a group fetch whose result it does not use.
  if (!activeSubmissionReview || (gradeTargetsBlocked && !gradeTargetsLoaded)) {
    return (
      <Button variant="surface" loading disabled>
        Complete Review
      </Button>
    );
  }

  // Same rule as CompleteReviewAssignmentButton, over the whole rubric.
  if (unassigned_assign_to_student_parts.length > 0) {
    return (
      <Tooltip content={unassignedAssignToStudentMessage(unassigned_assign_to_student_parts)}>
        <Button variant="surface" disabled>
          Complete Review
        </Button>
      </Tooltip>
    );
  }

  // Loaded, and still blocked. Same split as CompleteReviewAssignmentButton: this used to render
  // the spinner above, which never resolved because there was nothing left to wait for. The
  // wording matches what the completion trigger raises when it refuses the same review.
  if (gradeTargetsBlocked) {
    return (
      <Tooltip content="This submission has no students to grade (its assignment group is empty), so per-student checks cannot be verified. Add the group's member(s) back to the assignment group, or turn off per-student grading for the rubric part.">
        <Button variant="surface" disabled>
          Complete Review
        </Button>
      </Tooltip>
    );
  }

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button variant="solid" colorPalette="green">
          Complete Review <Icon as={FaRegCheckCircle} />
        </Button>
      </Popover.Trigger>
      <Popover.Positioner>
        <Popover.Content>
          <Popover.Arrow>
            <Popover.ArrowTip />
          </Popover.Arrow>
          <Popover.Body
            bg={
              missing_required_checks.length > 0 || missing_required_criteria.length > 0
                ? "bg.error"
                : missing_optional_checks.length > 0 || missing_optional_criteria.length > 0
                  ? "bg.warning"
                  : "bg.success"
            }
            borderRadius="md"
          >
            <VStack align="start">
              <Box w="100%">
                <Heading size="md">
                  {missing_required_checks.length > 0 || missing_required_criteria.length > 0
                    ? "Required Checks Missing"
                    : missing_optional_checks.length > 0 || missing_optional_criteria.length > 0
                      ? "Confirm that you have carefully reviewed the submission"
                      : "Complete Review"}
                </Heading>
              </Box>
              {(missing_required_checks.length > 0 || missing_required_criteria.length > 0) && (
                <Box>
                  <Heading size="sm">
                    These checks are required. Please apply them before marking the review as done.
                  </Heading>
                  <List.Root as="ol">
                    {missing_required_checks.map((check) => (
                      <List.Item key={check.id}>{check.name}</List.Item>
                    ))}
                    {missing_required_criteria.map((criteria) => (
                      <List.Item key={criteria.criteria.id}>
                        {criteria.criteria.name} (select at least {criteria.criteria.min_checks_per_submission} checks)
                      </List.Item>
                    ))}
                  </List.Root>
                </Box>
              )}
              {(missing_optional_checks.length > 0 || missing_optional_criteria.length > 0) && (
                <Box>
                  <Heading size="sm">
                    These checks were not applied, but not required. Please take a quick look to make sure that you did
                    not miss anything:
                  </Heading>
                  <List.Root as="ol">
                    {missing_optional_checks.map((check) => (
                      <List.Item key={check.id}>{check.name}</List.Item>
                    ))}
                    {missing_optional_criteria.map((criteria) => (
                      <List.Item key={criteria.criteria.id}>
                        {criteria.criteria.name} (select at least {criteria.criteria.min_checks_per_submission} checks)
                      </List.Item>
                    ))}
                  </List.Root>
                </Box>
              )}
              {missing_required_checks.length == 0 && missing_required_criteria.length == 0 && (
                <Text>
                  All required checks have been applied.
                  {canGoToNext ? " Complete and go to next opens your next review on this tab." : ""}
                </Text>
              )}
              {missing_required_checks.length == 0 && missing_required_criteria.length == 0 && (
                <CompleteButtons
                  canGoToNext={canGoToNext}
                  isLoading={isLoading}
                  onComplete={(goToNext) => void markComplete(goToNext)}
                />
              )}
            </VStack>
          </Popover.Body>
        </Popover.Content>
      </Popover.Positioner>
    </Popover.Root>
  );
}

function ReviewAssignmentActions({ showsPicker }: { showsPicker: boolean }) {
  /**
   * Actions for the active review assignment, inline at the end of the tab row. Shown only while
   * that assignment's review is the one selected, so Complete never acts on a rubric off screen.
   */
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const activeSubmissionReview = useActiveSubmissionReview();

  const ignoreAssignedReview = useIgnoreAssignedReview();
  const activeReviewAssignment = useReviewAssignment(activeReviewAssignmentId);

  const assignedRubricParts = useReviewAssignmentRubricParts(activeReviewAssignmentId);
  const setIgnoreAssignedReview = useSetIgnoreAssignedReview();

  const rubric = useRubricWithParts(activeReviewAssignment?.rubric_id);

  const leaveReviewAssignment = useCallback(() => {
    setIgnoreAssignedReview(true);
  }, [setIgnoreAssignedReview]);
  const returnToReviewAssignment = useCallback(() => {
    setIgnoreAssignedReview(false);
  }, [setIgnoreAssignedReview]);

  const isStudent = useIsStudent();

  if ((!activeReviewAssignment && !ignoreAssignedReview) || !activeSubmissionReview) {
    return null;
  }

  // Leave the assigned parts to see or grade the whole rubric, and come back. Completing an assigned
  // part does not lift that restriction (the rubric sidebar still shows only the assigned parts), so
  // staff keep this after completion too.
  const fullRubricToggle = (
    <>
      {ignoreAssignedReview && (
        <Text fontSize="sm" color="fg.muted">
          Viewing the full rubric.
        </Text>
      )}
      {activeReviewAssignment && assignedRubricParts.length > 0 && !ignoreAssignedReview && (
        <Tooltip content="Ignore your assigned parts and grade the whole rubric">
          <Button
            size="sm"
            variant="ghost"
            colorPalette="gray"
            onClick={leaveReviewAssignment}
            aria-label="View + Grade Full Rubric"
          >
            Full Rubric
          </Button>
        </Tooltip>
      )}
      {ignoreAssignedReview && (
        <Button size="sm" variant="surface" colorPalette="blue" onClick={returnToReviewAssignment}>
          Return to Assigned Review
        </Button>
      )}
    </>
  );

  // A completed assignment has nothing left to complete, so its completion line shows whichever
  // review is on screen: a student reading their grading results still sees the self-review done.
  if (activeReviewAssignment && activeReviewAssignment.completed_at) {
    const isPrairieTest = isStudent && activeReviewAssignment.deadline_source === "prairietest";
    if (isStudent) {
      return activeReviewAssignment.completed_by || activeReviewAssignment.completion_source ? (
        <CompletedReviewChip
          rubricName={isPrairieTest ? "Exam" : (rubric?.name ?? "Review")}
          completedAt={activeReviewAssignment.completed_at}
          completedBy={activeReviewAssignment.completed_by}
          completionSource={activeReviewAssignment.completion_source}
          isPrairieTestExam={isPrairieTest}
        />
      ) : null;
    }
    const completion =
      activeReviewAssignment.completed_by || activeReviewAssignment.completion_source ? (
        <Text fontSize="sm" color="fg.muted">
          {activeReviewAssignment.completion_source === "expired"
            ? `${rubric?.name ?? "Review"} expired on `
            : activeReviewAssignment.completion_source === "revoked"
              ? `${rubric?.name ?? "Review"} closed on `
              : `Your ${rubric?.name ?? ""} review was completed on `}
          <span data-visual-test="transparent" data-visual-placeholder="review-status">
            <TimeZoneAwareDate date={activeReviewAssignment.completed_at} format="Pp" />
          </span>
          {activeReviewAssignment.completed_by ? (
            <>
              {" "}
              by <PersonName uid={activeReviewAssignment.completed_by} showAvatar={false} />
            </>
          ) : null}
        </Text>
      ) : null;
    return (
      <HStack gap={2} flexWrap="wrap" justifyContent="flex-end">
        {completion}
        {fullRubricToggle}
      </HStack>
    );
  }

  if (
    activeReviewAssignment &&
    !ignoreAssignedReview &&
    activeReviewAssignment.submission_review_id !== activeSubmissionReview.id
  ) {
    return null;
  }

  const isPrairieTestToolbar = isStudent && activeReviewAssignment?.deadline_source === "prairietest";

  return (
    <HStack gap={2} flexWrap="wrap" justifyContent="flex-end">
      {activeReviewAssignment && !showsPicker && (
        <Text fontSize="sm" display="inline-flex" gap={1} flexWrap="wrap" aria-label="Your review">
          <Text as="span" fontWeight="semibold">
            {isPrairieTestToolbar ? "Proctored Exam" : rubric?.name}
          </Text>
          <Text as="span" color="fg.muted" display="inline-flex" gap={1}>
            <ReviewAssignmentStatus reviewAssignmentId={activeReviewAssignment.id} />
          </Text>
        </Text>
      )}
      {fullRubricToggle}
      {!ignoreAssignedReview && activeReviewAssignment && <CompleteReviewAssignmentButton size="sm" />}
    </HStack>
  );
}

/**
 * A student's note that a review is done. It sits in the tab row beside the deadlines, so the
 * visible part is a short chip; when and by whom go in its tooltip and, for screen readers, in
 * hidden text inside it.
 */
function CompletedReviewChip({
  rubricName,
  completedAt,
  completedBy,
  completionSource,
  isPrairieTestExam = false
}: {
  rubricName: string;
  completedAt: string;
  completedBy: string | null;
  completionSource?: string | null;
  isPrairieTestExam?: boolean;
}) {
  const isExpired = completionSource === "expired";
  const isRevoked = completionSource === "revoked";
  const when = (
    <>
      <span data-visual-test="transparent" data-visual-placeholder="review-status">
        <TimeZoneAwareDate date={completedAt} format="Pp" />
      </span>
      {completedBy ? (
        <>
          {" "}
          by <PersonName uid={completedBy} showAvatar={false} />
        </>
      ) : null}
    </>
  );
  const label = isExpired
    ? isPrairieTestExam
      ? "Exam ended (annotations saved)"
      : `${rubricName} expired (saved)`
    : isRevoked
      ? isPrairieTestExam
        ? "Exam session closed"
        : `${rubricName} closed`
      : isPrairieTestExam
        ? "Exam submitted"
        : `${rubricName} completed`;
  return (
    <Tooltip
      content={
        <>
          {isExpired ? "Exam window ended" : isRevoked ? "Session closed" : "Completed"} {when}
        </>
      }
    >
      <HStack
        as="span"
        tabIndex={0}
        gap={1}
        px={2}
        py={0.5}
        borderRadius="md"
        bg={isExpired || isRevoked ? "bg.info" : "bg.success"}
        color={isExpired || isRevoked ? "fg.info" : "fg.success"}
        fontSize="sm"
        whiteSpace="nowrap"
        data-testid="completed-review-chip"
      >
        <Icon as={FaCheck} boxSize={3} aria-hidden />
        {label}
        <VisuallyHidden> on {when}</VisuallyHidden>
      </HStack>
    </Tooltip>
  );
}

function AssignedReviewHistory({ review_assignment_id }: { review_assignment_id: number }) {
  const reviewAssignment = useReviewAssignment(review_assignment_id);
  const submissionReview = useSubmissionReview(reviewAssignment?.submission_review_id);
  const rubric = useRubricById(reviewAssignment?.rubric_id);
  const isStudent = useIsStudent();
  if (
    !reviewAssignment ||
    !submissionReview ||
    !submissionReview.completed_at ||
    !rubric ||
    (!submissionReview.completed_by && !reviewAssignment.completion_source)
  ) {
    return <></>;
  }
  if (isStudent) {
    const isPrairieTest = reviewAssignment.deadline_source === "prairietest";
    return (
      <CompletedReviewChip
        rubricName={isPrairieTest ? "Exam" : rubric.name}
        completedAt={submissionReview.completed_at}
        completedBy={submissionReview.completed_by}
        completionSource={reviewAssignment.completion_source}
        isPrairieTestExam={isPrairieTest}
      />
    );
  }
  return (
    <Text fontSize="sm" color="fg.muted">
      {reviewAssignment.completion_source === "expired"
        ? `${rubric.name} expired on `
        : reviewAssignment.completion_source === "revoked"
          ? `${rubric.name} closed on `
          : `${rubric.name} completed on `}
      <span data-visual-test="transparent" data-visual-placeholder="review-status">
        <TimeZoneAwareDate date={submissionReview?.completed_at} format="Pp" />
      </span>
      {submissionReview.completed_by ? (
        <>
          {" "}
          by <PersonName uid={submissionReview.completed_by} showAvatar={false} />
        </>
      ) : null}
    </Text>
  );
}

/**
 * The viewer's review assignments on this submission whose reviews are complete. Students lose a
 * completed self-review from the writable reviews, so without `review_assignment_id` in the URL
 * this is the only thing left for the toolbar to show.
 */
function useCompletedReviewAssignmentIds(): number[] {
  const submission = useSubmission();
  const myAssignedReviews = useMyReviewAssignments(submission?.id);
  const submissionReviews = useSubmissionReviews();
  return useMemo(() => {
    const completedReviewIds = new Set((submissionReviews ?? []).filter((r) => r.completed_at).map((r) => r.id));
    return myAssignedReviews
      .filter((ra) => completedReviewIds.has(ra.submission_review_id) || Boolean(ra.completed_at))
      .map((ra) => ra.id);
  }, [myAssignedReviews, submissionReviews]);
}

function CompletedReviewHistory({ reviewAssignmentIds }: { reviewAssignmentIds: number[] }) {
  return (
    <>
      {reviewAssignmentIds.map((id) => (
        <AssignedReviewHistory key={id} review_assignment_id={id} />
      ))}
    </>
  );
}

/**
 * Review controls for the right end of the submission tab row: the review picker (when there is
 * more than one review to write), the active assignment's actions, or a note of reviews already
 * completed. Renders nothing when there is nothing to choose or do.
 */
export default function SubmissionReviewToolbar() {
  const writableReviews = useWritableSubmissionReviews();
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const ignoreAssignedReview = useIgnoreAssignedReview();

  const activeReviewAssignment = useReviewAssignment(activeReviewAssignmentId);
  const hasActiveIncompleteReview = activeReviewAssignment && !activeReviewAssignment.completed_at;
  const showsPicker = Boolean(writableReviews && writableReviews.length > 1);
  const completedReviewAssignmentIds = useCompletedReviewAssignmentIds();
  const historyIds = hasActiveIncompleteReview
    ? []
    : completedReviewAssignmentIds.filter(
        (id) => !(activeReviewAssignment?.completed_at && id === activeReviewAssignmentId)
      );

  if (!ignoreAssignedReview && !showsPicker && !activeReviewAssignmentId && historyIds.length === 0) {
    return null;
  }

  return (
    <HStack gap={3} flexWrap="wrap" justifyContent="flex-end" data-testid="submission-review-controls">
      {showsPicker && <ActiveReviewPicker />}
      <ReviewAssignmentActions showsPicker={showsPicker} />
      <CompletedReviewHistory reviewAssignmentIds={historyIds} />
    </HStack>
  );
}
