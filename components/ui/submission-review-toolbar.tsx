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
  useRubricWithParts,
  useSelfReviewSettings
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
  useWritableSubmissionReviews
} from "@/hooks/useSubmission";
import {
  useActiveReviewAssignmentId,
  useActiveSubmissionReview,
  useActiveSubmissionReviewId,
  useIgnoreAssignedReview,
  useMissingRubricChecksForActiveReview,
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
import { FaRegCheckCircle } from "react-icons/fa";
import { useRouter } from "next/navigation";
import PersonName from "./person-name";
import SelfReviewDueDateInformation from "./self-review-due-date-information";
import { toaster } from "./toaster";

function ActiveReviewPicker() {
  const activeSubmissionReviewId = useActiveSubmissionReviewId();
  const writableSubmissionReviews = useWritableSubmissionReviews();
  const setActiveSubmissionReviewId = useSetActiveSubmissionReviewId();
  const rubrics = useRubrics();
  if (activeSubmissionReviewId && !writableSubmissionReviews?.find((wr) => wr.id === activeSubmissionReviewId)) {
    return <Skeleton />;
  }
  return (
    <HStack gap={2}>
      <Text minW="fit-content">Select a review to work on:</Text>
      <SegmentGroup.Root
        value={activeSubmissionReviewId?.toString() ?? ""}
        onValueChange={(value) => {
          const selectedId = Number(value.value);
          setActiveSubmissionReviewId(selectedId);
        }}
      >
        <SegmentGroup.Indicator />
        {writableSubmissionReviews?.map((review) => (
          <SegmentGroup.Item key={review.id} value={review.id.toString()}>
            <SegmentGroup.ItemText>{rubrics.find((r) => r.id === review.rubric_id)?.name}</SegmentGroup.ItemText>
            <SegmentGroup.ItemHiddenInput />
          </SegmentGroup.Item>
        ))}
      </SegmentGroup.Root>
    </HStack>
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
  onComplete
}: {
  canGoToNext: boolean;
  isLoading: boolean;
  onComplete: (goToNext: boolean) => void;
}) {
  return (
    <HStack gap={2} w="100%" flexWrap="wrap">
      <Button
        variant={canGoToNext ? "outline" : "solid"}
        colorPalette="green"
        loading={isLoading}
        onClick={() => onComplete(false)}
      >
        Complete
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
  onCompleted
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
}) {
  const { private_profile_id } = useClassProfiles();
  const { reviewAssignments } = useAssignmentController();

  return (
    <Popover.Content>
      <Popover.Header>
        <Heading size="sm">Complete Review Assignment</Heading>
      </Popover.Header>
      <Popover.Body>
        <VStack alignItems="flex-start" gap={2}>
          {missing_required_checks.length > 0 && (
            <VStack alignItems="flex-start" gap={1}>
              <Text fontSize="sm" fontWeight="medium" color="fg.error">
                Missing Required Checks ({missing_required_checks.length}):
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
                Incomplete Required Criteria ({missing_required_criteria.length}):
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
              You must complete all required checks and criteria before marking this review assignment as complete.
            </Text>
          )}
          {missing_required_checks.length == 0 && missing_required_criteria.length == 0 && (
            <CompleteButtons
              canGoToNext={canGoToNext}
              isLoading={isLoading}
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
                    title: "Review assignment marked as complete",
                    description: "Your review assignment has been marked as complete."
                  });
                  onCompleted?.(goToNext);
                } catch (error) {
                  console.error("Error marking review assignment as complete", error);
                  // Extract error message from Supabase error
                  const errorMessage =
                    error instanceof Error
                      ? error.message
                      : "An error occurred while marking the review assignment as complete. Please double-check that all required checks are completed and try again.";
                  toaster.error({
                    title: "Cannot complete review assignment",
                    description: errorMessage
                  });
                } finally {
                  setIsLoading(false);
                }
              }}
            />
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
export function CompleteReviewAssignmentButton() {
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const reviewAssignment = useReviewAssignment(activeReviewAssignmentId);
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
      <Button variant="surface" loading={!reviewAssignment?.completed_at}>
        {reviewAssignment?.completed_at ? "Review Assignment Completed" : "Complete Review Assignment"}
      </Button>
    );
  }

  // Group submission with an in-scope assign-to-student part nobody was chosen for: the server
  // refuses this completion, and the grader can fix it right here by picking the student.
  if (unassigned_assign_to_student_parts.length > 0) {
    return (
      <Tooltip content={unassignedAssignToStudentMessage(unassigned_assign_to_student_parts)}>
        <Button variant="surface" disabled>
          Complete Review Assignment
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
        <Button variant="surface" disabled>
          Complete Review Assignment
        </Button>
      </Tooltip>
    );
  }

  return (
    <Popover.Root lazyMount>
      <Popover.Trigger asChild>
        <Button variant="solid" colorPalette="green">
          Complete Review Assignment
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

function ReviewAssignmentActions() {
  /**
   * Shows options for the active submission review
   * If there is an ASSIGNED review, it will show the due date, too
   */
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const activeSubmissionReview = useActiveSubmissionReview();

  const ignoreAssignedReview = useIgnoreAssignedReview();
  const activeReviewAssignment = useReviewAssignment(activeReviewAssignmentId);

  const assignedRubricParts = useReviewAssignmentRubricParts(activeReviewAssignmentId);
  const setIgnoreAssignedReview = useSetIgnoreAssignedReview();

  const rubric = useRubricWithParts(activeReviewAssignment?.rubric_id);
  const rubricPartsAdvice = useMemo(() => {
    return assignedRubricParts
      .map((part) => rubric?.rubric_parts?.find((p) => p.id === part.rubric_part_id)?.name)
      .join(", ");
  }, [assignedRubricParts, rubric?.rubric_parts]); // rubric is not needed, but it's a dependency to force a re-render when the rubric changes

  const leaveReviewAssignment = useCallback(() => {
    setIgnoreAssignedReview(true);
  }, [setIgnoreAssignedReview]);
  const returnToReviewAssignment = useCallback(() => {
    setIgnoreAssignedReview(false);
  }, [setIgnoreAssignedReview]);

  const isStudent = useIsStudent();

  // If there's no active review assignment, don't show assignment-specific actions
  if ((!activeReviewAssignment && !ignoreAssignedReview) || !activeSubmissionReview) {
    return <></>;
  }

  // If the review assignment is completed, show completion message instead of actions
  if (isStudent && activeReviewAssignment && activeReviewAssignment.completed_at) {
    return (
      <HStack w="100%" alignItems="center" justifyContent="space-between">
        {activeReviewAssignment.completed_by && rubric && (
          <Text>
            {rubric.name} completed on{" "}
            <span data-visual-test="transparent" data-visual-placeholder="review-status">
              <TimeZoneAwareDate date={activeReviewAssignment.completed_at} format="Pp" />
            </span>{" "}
            by <PersonName uid={activeReviewAssignment.completed_by} showAvatar={false} />
          </Text>
        )}
      </HStack>
    );
  }

  return (
    <HStack w="100%" alignItems="center" justifyContent="space-between">
      {activeReviewAssignment && !activeReviewAssignment.completed_at && (
        <Box>
          <Text textAlign="left">
            Your {rubric?.name} review {rubricPartsAdvice ? `(on ${rubricPartsAdvice})` : ""} is required on this
            submission by{" "}
            <span data-visual-test="transparent" data-visual-placeholder="review-status">
              <TimeZoneAwareDate date={activeReviewAssignment.due_date} format="MMM d, h:mm a" />.
            </span>
          </Text>
          {!ignoreAssignedReview && (
            <Text textAlign="left" fontSize="sm" color="fg.muted">
              When you are done, click &quot;Complete Review Assignment&quot;.
            </Text>
          )}
          {ignoreAssignedReview && (
            <Text textAlign="left" fontSize="sm" color="fg.muted">
              You are ignoring this review assignment, and viewing the full rubric. You can return to your assignment to
              complete it by clicking &quot;Return to Assigned Review&quot;.
            </Text>
          )}
        </Box>
      )}
      {activeReviewAssignment && activeReviewAssignment.completed_at && activeReviewAssignment.completed_by && (
        <Text textAlign="left" fontSize="sm" color="fg.muted">
          Your {rubric?.name} review {rubricPartsAdvice ? `(on ${rubricPartsAdvice})` : ""} was completed on{" "}
          <span data-visual-test="transparent" data-visual-placeholder="review-status">
            <TimeZoneAwareDate date={activeReviewAssignment.completed_at} format="Pp" />
          </span>{" "}
          by <PersonName uid={activeReviewAssignment.completed_by} showAvatar={false} />
        </Text>
      )}
      <HStack gap={2}>
        {activeReviewAssignment && rubricPartsAdvice && !ignoreAssignedReview && (
          <Button variant="ghost" colorPalette="gray" onClick={leaveReviewAssignment}>
            View + Grade Full Rubric
          </Button>
        )}
        {ignoreAssignedReview && (
          <Button variant="surface" colorPalette="blue" onClick={returnToReviewAssignment}>
            Return to Assigned Review
          </Button>
        )}
        {activeSubmissionReview &&
          !ignoreAssignedReview &&
          activeReviewAssignment &&
          !activeReviewAssignment.completed_at && <CompleteReviewAssignmentButton />}
      </HStack>
    </HStack>
  );
}

function AssignedReviewHistory({ review_assignment_id }: { review_assignment_id: number }) {
  const reviewAssignment = useReviewAssignment(review_assignment_id);
  const submissionReview = useSubmissionReview(reviewAssignment?.submission_review_id);
  const rubric = useRubricById(reviewAssignment?.rubric_id);
  if (
    !reviewAssignment ||
    !submissionReview ||
    !submissionReview.completed_at ||
    !rubric ||
    !submissionReview.completed_by
  ) {
    return <></>;
  }
  return (
    <Text>
      {rubric.name} completed on{" "}
      <span data-visual-test="transparent" data-visual-placeholder="review-status">
        <TimeZoneAwareDate date={submissionReview?.completed_at} format="Pp" />
      </span>{" "}
      by <PersonName uid={submissionReview.completed_by} showAvatar={false} />
    </Text>
  );
}

function CompletedReviewHistory({ excludeReviewAssignmentId }: { excludeReviewAssignmentId?: number }) {
  const submission = useSubmission();
  const myAssignedReviews = useMyReviewAssignments(submission?.id);
  return (
    <>
      {myAssignedReviews
        .filter((ra) => ra.id !== excludeReviewAssignmentId)
        .map((ra) => {
          return <AssignedReviewHistory key={ra.id} review_assignment_id={ra.id} />;
        })}
    </>
  );
}

export default function SubmissionReviewToolbar() {
  const writableReviews = useWritableSubmissionReviews();
  const selfReviewSettings = useSelfReviewSettings();
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const isStudent = useIsStudent();
  const ignoreAssignedReview = useIgnoreAssignedReview();
  const canSubmitEarlyForSelfReview = selfReviewSettings.enabled && selfReviewSettings.allow_early && isStudent;

  // Check if there's an active, incomplete review assignment
  const activeReviewAssignment = useReviewAssignment(activeReviewAssignmentId);
  const hasActiveIncompleteReview = activeReviewAssignment && !activeReviewAssignment.completed_at;

  if (
    !ignoreAssignedReview &&
    (!writableReviews || writableReviews.length === 0 || writableReviews.length === 1) &&
    !canSubmitEarlyForSelfReview &&
    !activeReviewAssignmentId
  ) {
    return <></>;
  }

  return (
    <Box w="100%" p={2} borderRadius="md" borderWidth="1px" borderColor="border.info" bg="bg.info">
      <SelfReviewDueDateInformation />
      <VStack w="100%" alignItems="flex-start" gap={2}>
        {writableReviews && writableReviews.length > 1 && <ActiveReviewPicker />}
        <ReviewAssignmentActions />
      </VStack>
      {/* Only show completed history when NOT actively working on another review */}
      {!hasActiveIncompleteReview && (
        <CompletedReviewHistory
          excludeReviewAssignmentId={
            activeReviewAssignment && activeReviewAssignment.completed_at ? activeReviewAssignmentId : undefined
          }
        />
      )}
    </Box>
  );
}
