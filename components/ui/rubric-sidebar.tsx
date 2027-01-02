"use client";
import { Button } from "@/components/ui/button";
import {
  HydratedRubricCheck,
  RubricChecks,
  RubricCheck as RubricCheckType,
  RubricCriteria as RubricCriteriaType,
  RubricPart as RubricPartType,
  RubricPartStudentAssignments,
  SubmissionArtifactComment,
  SubmissionComments,
  SubmissionFileComment,
  SubmissionReview
} from "@/utils/supabase/DatabaseTypes";
import {
  Box,
  Dialog,
  Field,
  Fieldset,
  Heading,
  HStack,
  Input,
  Menu,
  NativeSelectField,
  NativeSelectRoot,
  Portal,
  RadioGroup,
  Separator,
  Skeleton,
  Spinner,
  Tag,
  Text,
  VStack
} from "@chakra-ui/react";

import { linkToSubPage } from "@/app/course/[course_id]/assignments/[assignment_id]/submissions/[submissions_id]/utils";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { createClient } from "@/utils/supabase/client";
import { Alert } from "@/components/ui/alert";
import { ArchivedGroupBanner } from "@/components/ui/archived-group-banner";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import Link from "@/components/ui/link";
import Markdown from "@/components/ui/markdown";
import MessageInput from "@/components/ui/message-input";
import { Radio } from "@/components/ui/radio";
import { toaster } from "@/components/ui/toaster";
import {
  useAssignmentController,
  useAssignmentData,
  useGraderPseudonymousMode,
  useMyReviewAssignments,
  useReviewAssignment,
  useReviewAssignmentRubricParts,
  useRubricById,
  useRubricCheck,
  useRubricChecksByCriteria,
  useRubricChecksByRubric,
  useRubricCriteriaByPart,
  useRubricParts,
  useRubrics
} from "@/hooks/useAssignment";
import { useFormerGroupMembers, useIsSubmissionGroupArchived } from "@/hooks/useArchivedAssignmentGroups";
import { useClassProfiles, useIsGraderOrInstructor, useIsReadOnly, useIsStudent } from "@/hooks/useClassProfiles";
import { criterionPointsText } from "@/lib/rubric/criterionPointsText";
import { useAssignmentGroupWithMembers, useCourseController } from "@/hooks/useCourseController";
import { useGradingPermissions } from "@/hooks/useGradingPermissions";
import { useShouldShowRubricCheck } from "@/hooks/useRubricVisibility";
import {
  useReferencedRubricCheckInstances,
  useRubricCheckInstances,
  useRubricCriteriaInstances,
  useSubmissionArtifactComments,
  useSubmissionCommentByType,
  useSubmissionComments,
  useSubmissionController,
  useSubmissionFileComments,
  useSubmissionMaybe,
  useSubmissionReviewForRubric,
  useSubmissionReviewOrGradingReview,
  useSubmissionReviewsLoaded,
  useWritableSubmissionReviews
} from "@/hooks/useSubmission";
import {
  useActiveReviewAssignment,
  useActiveReviewAssignmentId,
  useActiveRubricId,
  useActiveSubmissionReviewId,
  useIgnoreAssignedReview,
  useScrollToExamQuestion,
  useStaffSelfReviewEditLock
} from "@/hooks/useSubmissionReview";
import { useUserProfile } from "@/hooks/useUserProfiles";
import { useViewerErrorRole } from "@/hooks/useStaffErrorRole";
import {
  getStudentFacingErrorMessage,
  getUserFacingErrorMessage,
  GRADING_FEEDBACK_RELEASED_GRADER_MESSAGE
} from "@/lib/studentFacingErrorMessages";
import { useIsTableControllerReady } from "@/lib/TableController";
import { parseAppliedExamPoints } from "@/lib/rubric/pointsSanitize";
import { partAssignToStudentUnresolved, showAssignToStudentSelector } from "@/lib/rubricGradingCompletion";
import { Icon } from "@chakra-ui/react";
import { formatRelative } from "date-fns";
import { usePathname, useSearchParams } from "next/navigation";
import path from "path";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from "react";
import { Switch } from "@/components/ui/switch";
import { BsFileEarmarkCodeFill, BsFileEarmarkImageFill, BsThreeDots } from "react-icons/bs";
import { FaCheckCircle, FaChartLine, FaTimesCircle } from "react-icons/fa";
import { isRubricCheckDataWithOptions, RubricCheckSubOption } from "./code-file";
import { CompleteReviewAssignmentButton, CompleteReviewButton } from "./submission-review-toolbar";
import { GroupMemberSelectOption } from "./group-member-select-option";
import PersonName from "./person-name";
import RegradeRequestWrapper from "./regrade-request-wrapper";
import { useScrollToHashTarget } from "@/hooks/useScrollToHashTarget";
import { regradeRequestAnchorId } from "@/lib/regradeRequestLinks";
import RequestRegradeDialog from "./request-regrade-dialog";
import RequestRegradeForCheckDialog from "@/components/ui/RequestRegradeForCheckDialog";
import { Tooltip } from "./tooltip";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { rubricCommentPointsSource } from "@/lib/rubric/commentPointsSource";

// Module-stable style — see `components/ui/markdown.tsx` for why
// `<Markdown style={{...}}>` literals defeat its `memo` wrapper.
const RUBRIC_DESCRIPTION_STYLE: CSSProperties = { fontSize: "0.8rem" };

// Whether rubric part/criteria/check descriptions are shown in the sidebar. Defaults to true so
// any non-sidebar use is unaffected; the sidebar derives the default per role/review and offers a toggle.
const RubricDescriptionsContext = createContext<boolean>(true);

/**
 * Default state of the "Show rubric descriptions" toggle in the submission sidebar (#929).
 *
 * Shown by default for:
 * - Graders/instructors, who rely on check descriptions while grading.
 * - Students completing or viewing an assigned review (e.g., self-review or peer review) or
 *   viewing a self-review rubric, who expect to see the self-review prompt descriptions without
 *   hunting for a toggle.
 *
 * Collapsed by default for students reading a released grading rubric, keeping the sidebar scannable.
 */
export function shouldDefaultShowRubricDescriptions({
  isGraderOrInstructor,
  hasActiveReviewAssignment,
  ignoreAssignedReview,
  selfReviewRubricId,
  activeSubmissionReviewRubricId,
  activeRubricId,
  visibleRubricIds
}: {
  isGraderOrInstructor: boolean;
  hasActiveReviewAssignment: boolean;
  ignoreAssignedReview: boolean;
  selfReviewRubricId: number | null | undefined;
  activeSubmissionReviewRubricId: number | null | undefined;
  activeRubricId?: number | null | undefined;
  visibleRubricIds: readonly number[];
}): boolean {
  if (isGraderOrInstructor) {
    return true;
  }
  if (!ignoreAssignedReview && hasActiveReviewAssignment) {
    return true;
  }
  if (selfReviewRubricId != null) {
    if (activeSubmissionReviewRubricId === selfReviewRubricId || activeRubricId === selfReviewRubricId) {
      return true;
    }
    if (visibleRubricIds.length === 1 && visibleRubricIds[0] === selfReviewRubricId) {
      return true;
    }
  }
  return false;
}

/** Scrolls the sidebar so `target` sits `offset` px below its top edge. */
function scrollSidebarTo(container: HTMLElement, target: HTMLElement, offset = 30) {
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  container.scrollTo({ top: container.scrollTop + (targetRect.top - containerRect.top) - offset, behavior: "smooth" });
}

/** A rubric description that the sidebar can collapse behind its "Show descriptions" toggle. */
function RubricDescription({ text }: { text: string | null | undefined }) {
  const show = useContext(RubricDescriptionsContext);
  if (!text || !show) {
    return null;
  }
  return <Markdown style={RUBRIC_DESCRIPTION_STYLE}>{text}</Markdown>;
}

const KPI_LABELS: Record<string, string> = {
  commits: "commits",
  prs_opened: "pull requests",
  pr_review_comments: "PR review comments",
  issues_opened: "issues opened",
  issues_closed: "issues closed",
  issue_comments: "issue comments"
};

export function CommentActions({
  comment,
  setIsEditing
}: {
  comment: SubmissionFileComment | SubmissionComments | SubmissionArtifactComment;
  setIsEditing: (isEditing: boolean) => void;
}) {
  const submissionController = useSubmissionController();
  const { private_profile_id, public_profile_id } = useClassProfiles();
  const { canGradeSubmissions, canReleaseGrades, isLockedByRelease } = useGradingPermissions();
  const isStudent = useIsStudent();
  const isStaff = useIsGraderOrInstructor();
  const myReviewAssignments = useMyReviewAssignments(comment.submission_id);

  // Get the submission review to check completion and release (issue #446: no grader edits after release)
  const submissionReview = useSubmissionReviewOrGradingReview(comment.submission_review_id ?? undefined);
  const reviewRubric = useRubricById(submissionReview?.rubric_id);
  const errorRole = useViewerErrorRole();
  const { isLocked: isLockedByStaffSelfReviewGuard } = useStaffSelfReviewEditLock(submissionReview?.rubric_id);

  // Who can edit/delete this comment, as the comment UPDATE policy decides (#1010):
  // 1. release_grades: every comment, released or not
  // 2. grade_submissions: their own comments while the review is not released to students
  // 3. Other staff: their own comments on a review they are assigned to, completed or not, while it
  //    is not released
  // 4. Anyone else (students): their own comments while the review is not completed and not released
  const isCommentAuthor = comment.author === private_profile_id || comment.author === public_profile_id;
  const isReviewCompleted = comment.submission_review_id ? submissionReview?.completed_at != null : false;
  const isReviewReleased = Boolean(submissionReview?.released);
  const isAssignedToReview = myReviewAssignments.some((ra) => ra.submission_review_id === comment.submission_review_id);

  const canEditComment =
    !isLockedByStaffSelfReviewGuard &&
    (canReleaseGrades ||
      (isCommentAuthor &&
        !isReviewReleased &&
        (canGradeSubmissions || (isStaff && comment.submission_review_id ? isAssignedToReview : !isReviewCompleted))));

  // Don't show actions if user can't edit
  if (!canEditComment) {
    return null;
  }

  return (
    <HStack gap={1}>
      <Menu.Root
        onSelect={async (value) => {
          if (value.value === "edit") {
            setIsEditing(true);
          } else if (value.value === "delete") {
            if (comment.id === -1) {
              toaster.error({
                title: "Error",
                description:
                  "You cannot delete a comment that has not been saved yet. Please wait for it to finish saving before trying again, or refresh your browser to see if it was successfully saved."
              });
              return;
            }

            // A delete RLS refuses (review released, or the self-review deadline passed since the
            // page loaded) puts the comment back and rejects; say why instead of failing silently.
            try {
              if (isLineComment(comment)) {
                await submissionController.submission_file_comments.delete(comment.id);
              } else if (isArtifactComment(comment)) {
                await submissionController.submission_artifact_comments.delete(comment.id);
              } else {
                await submissionController.submission_comments.delete(comment.id);
              }
            } catch (error) {
              toaster.error({
                title: "Couldn't delete comment",
                description: getUserFacingErrorMessage(error, {
                  role: errorRole,
                  isStudent,
                  rubricReviewRound: reviewRubric?.review_round ?? null,
                  releasedReviewGraderBlocked: isLockedByRelease(isReviewReleased)
                })
              });
            }
          }
        }}
      >
        <Menu.Trigger asChild>
          <Button aria-label="Comment options" p={0} m={2} colorPalette="blue" variant="ghost" size="2xs">
            <Icon as={BsThreeDots} />
          </Button>
        </Menu.Trigger>
        <Portal>
          <Menu.Positioner>
            <Menu.Content>
              <Menu.Item value="edit">Edit</Menu.Item>
              <Menu.Item value="delete">Delete</Menu.Item>
            </Menu.Content>
          </Menu.Positioner>
        </Portal>
      </Menu.Root>
    </HStack>
  );
}

export function isLineComment(comment: SubmissionFileComment | SubmissionComments): comment is SubmissionFileComment {
  return "line" in comment;
}

export function isArtifactComment(
  comment: SubmissionFileComment | SubmissionComments
): comment is SubmissionArtifactComment {
  return "submission_artifact_id" in comment;
}

/**
 * Maps a comment returned by `useRubricCheckInstances` (union of file, artifact, and submission
 * comments) to the `comment_type` expected by `useSubmissionCommentByType` / `RubricCheckComment`.
 */
export function getRubricCheckCommentType(
  comment: SubmissionFileComment | SubmissionArtifactComment | SubmissionComments
): "file" | "artifact" | "submission" {
  if ("submission_artifact_id" in comment) {
    return "artifact";
  }
  if ("submission_file_id" in comment) {
    return "file";
  }
  return "submission";
}

export function SubmissionArtifactCommentLink({ comment }: { comment: SubmissionArtifactComment }) {
  const submission = useSubmissionMaybe();
  const pathname = usePathname();
  const artifact = submission?.submission_artifacts.find((artifact) => artifact.id === comment.submission_artifact_id);
  if (!artifact || !submission) {
    return <></>;
  }
  const shortFileName = path.basename(artifact.name);

  const baseUrl = linkToSubPage(pathname, "files");
  const queryParams = new URLSearchParams();
  queryParams.set("artifact_id", comment.submission_artifact_id.toString());

  return (
    <Link
      href={`${baseUrl}?${queryParams.toString()}`}
      prefetch={true}
      onClick={(e) => {
        // If already on files tab, switch client-side without navigation; otherwise allow normal navigation
        if (pathname.includes("/files")) {
          e.preventDefault();
          window.dispatchEvent(
            new CustomEvent("pawto:files-select", {
              detail: { artifactId: comment.submission_artifact_id }
            })
          );
        }
      }}
    >
      @ {shortFileName}
    </Link>
  );
}

export function SubmissionFileCommentLink({ comment }: { comment: SubmissionFileComment }) {
  const submission = useSubmissionMaybe();
  const pathname = usePathname();
  const existingSearchParams = useSearchParams();
  const file = submission?.submission_files.find((file) => file.id === comment.submission_file_id);
  if (!file || !submission) {
    return <></>;
  }
  const shortFileName = path.basename(file.name);
  const queryParams = new URLSearchParams(existingSearchParams.toString());
  queryParams.set("file_id", comment.submission_file_id.toString());

  const baseUrl = linkToSubPage(pathname, "files", queryParams);

  return (
    <Link
      href={`${baseUrl}#L${comment.line}`}
      prefetch={true}
      onClick={(e) => {
        if (pathname.includes("/files")) {
          e.preventDefault();
          window.dispatchEvent(
            new CustomEvent("pawto:files-select", {
              detail: { fileId: comment.submission_file_id, hash: `L${comment.line}` }
            })
          );
        }
      }}
    >
      @ {shortFileName}:{comment.line}
    </Link>
  );
}

export function RubricCheckComment({
  comment_type,
  comment_id,
  criteria,
  check
}: {
  comment_type: "file" | "artifact" | "submission";
  comment_id: number;
  criteria?: RubricCriteriaType;
  check?: RubricCheckType;
}) {
  const comment = useSubmissionCommentByType(comment_id, comment_type);
  const submissionController = useSubmissionController();
  const author = useUserProfile(comment?.author);
  const [isEditing, setIsEditing] = useState(false);
  const messageInputRef = useRef<HTMLTextAreaElement>(null);
  const submission = useSubmissionMaybe();
  const boxRef = useRef<HTMLDivElement>(null);

  const isGraderOrInstructor = useIsGraderOrInstructor();
  const { isLockedByRelease } = useGradingPermissions();
  const pathname = usePathname();
  const submissionReviewForComment = useSubmissionReviewOrGradingReview(comment?.submission_review_id ?? undefined);
  const { isLocked: isLockedByStaffSelfReviewGuard } = useStaffSelfReviewEditLock(
    submissionReviewForComment?.rubric_id
  );

  useEffect(() => {
    if (isLockedByStaffSelfReviewGuard) {
      setIsEditing(false);
    }
  }, [isLockedByStaffSelfReviewGuard]);

  // Deep links (#regrade-request-<id>) usually arrive before this comment has loaded, so wait for it
  // to render and keep it in view while the rest of the page loads.
  useScrollToHashTarget(
    comment?.regrade_request_id ? regradeRequestAnchorId(comment.regrade_request_id) : undefined,
    boxRef
  );

  const rubricForCriteria = useRubricById(criteria?.rubric_id);
  const isStudent = useIsStudent();

  const handleEditComment = useCallback(
    async (message: string) => {
      if (isLockedByStaffSelfReviewGuard) {
        setIsEditing(false);
        return;
      }
      try {
        if (comment_type === "submission") {
          await submissionController.submission_comments.update(comment_id, { comment: message });
        } else if (comment_type === "file") {
          await submissionController.submission_file_comments.update(comment_id, { comment: message });
        } else if (comment_type === "artifact") {
          await submissionController.submission_artifact_comments.update(comment_id, { comment: message });
        }
      } catch (error: unknown) {
        throw new Error(
          getStudentFacingErrorMessage(error, {
            isStudent,
            rubricReviewRound: rubricForCriteria?.review_round ?? null,
            releasedReviewGraderBlocked: isLockedByRelease(submissionReviewForComment?.released)
          })
        );
      }
      setIsEditing(false);
    },
    [
      comment_id,
      comment_type,
      submissionController,
      isStudent,
      rubricForCriteria?.review_round,
      isLockedByRelease,
      submissionReviewForComment?.released,
      isLockedByStaffSelfReviewGuard
    ]
  );

  const linkedFileId =
    check?.file && submission ? submission.submission_files.find((f) => f.name === check.file)?.id : undefined;
  const linkedArtifactId =
    check?.artifact && submission
      ? submission.submission_artifacts.find((a) => a.name === check.artifact)?.id
      : undefined;
  const assignment = useAssignmentData();

  if (!comment) {
    return <Skeleton w="100%" h="100px" />;
  }

  let pointsText = <></>;
  if (comment.points) {
    if (!criteria || criteria.is_additive) {
      pointsText = (
        <>
          <Icon as={FaCheckCircle} color="green.500" /> + <ReportBlock>{comment.points}</ReportBlock>
        </>
      );
    } else {
      pointsText = (
        <>
          <Icon as={FaTimesCircle} color="red.500" /> - <ReportBlock>{comment.points}</ReportBlock>
        </>
      );
    }
  }
  const hasPoints = comment.points !== null;
  const isSelfReviewComment =
    criteria?.rubric_id !== undefined && criteria.rubric_id === assignment.self_review_rubric_id;
  // Check if student can create a regrade request
  const canCreateRegradeRequest =
    !isGraderOrInstructor && hasPoints && !comment.regrade_request_id && comment.released && !isSelfReviewComment;

  return (
    <Box
      ref={boxRef}
      role="region"
      aria-label={`Grading check ${check?.name}`}
      id={comment.regrade_request_id ? regradeRequestAnchorId(comment.regrade_request_id) : undefined}
    >
      <RegradeRequestWrapper regradeRequestId={comment.regrade_request_id}>
        <Box
          border="1px solid"
          borderColor={criteria ? "border.info" : "border.muted"}
          borderRadius="md"
          p={0}
          w="100%"
          fontSize="sm"
        >
          <Box bg={criteria ? "bg.info" : "bg.muted"} pl={1} borderTopRadius="md">
            <HStack justify="space-between">
              {comment.__db_pending && <Spinner size="sm" />}
              <Text fontSize="sm" color="fg.muted">
                {author?.name}
                {isGraderOrInstructor && author?.real_name && (
                  <Text as="span" fontSize="xs">
                    {" "}
                    ({author.real_name})
                  </Text>
                )}{" "}
                {criteria ? "applied" : "commented"}{" "}
                <Text as="span" data-visual-test="transparent" data-visual-placeholder="relative-time">
                  {formatRelative(comment.created_at, new Date())}
                </Text>
              </Text>
              <CommentActions comment={comment} setIsEditing={setIsEditing} />
            </HStack>
          </Box>
          <Box pl={1} pr={1} color="fg.muted">
            {check && (
              <Text fontSize="sm" fontWeight="semibold" mb={1} color="fg.default" wordBreak="break-word">
                {check.name}
              </Text>
            )}
            <HStack gap={1}>
              <Box flexShrink={0}>{pointsText}</Box>{" "}
              {isLineComment(comment) && <SubmissionFileCommentLink comment={comment} />}{" "}
              {isArtifactComment(comment) && <SubmissionArtifactCommentLink comment={comment} />}
              {!isLineComment(comment) && !isArtifactComment(comment) && linkedFileId && submission && check?.file && (
                <Box flexShrink={1}>
                  <Link
                    prefetch={true}
                    href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ file_id: linkedFileId.toString() }).toString()}`}
                  >
                    <Text as="span" fontSize="xs" color="fg.muted" wordWrap={"break-word"} wordBreak={"break-all"}>
                      {check.file}
                    </Text>
                  </Link>
                </Box>
              )}
              {!isLineComment(comment) &&
                !isArtifactComment(comment) &&
                linkedArtifactId &&
                submission &&
                check?.artifact && (
                  <Box flexShrink={1}>
                    <Link
                      prefetch={true}
                      href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ artifact_id: linkedArtifactId.toString() }).toString()}`}
                    >
                      <Text as="span" fontSize="xs" color="fg.muted" wordWrap={"break-word"} wordBreak={"break-all"}>
                        {check.artifact}
                      </Text>
                    </Link>
                  </Box>
                )}
            </HStack>
            {isEditing && !isLockedByStaffSelfReviewGuard ? (
              <MessageInput
                textAreaRef={messageInputRef}
                defaultSingleLine={true}
                value={comment.comment}
                closeButtonText="Cancel"
                onClose={() => {
                  setIsEditing(false);
                }}
                sendButtonText="Save"
                sendMessage={handleEditComment}
              />
            ) : (
              <ReportBlock as="div">
                <Markdown>{comment.comment}</Markdown>
              </ReportBlock>
            )}
          </Box>
          {canCreateRegradeRequest && <RequestRegradeDialog comment={comment} />}
        </Box>
      </RegradeRequestWrapper>
    </Box>
  );
}

function ReferencedFeedbackHeader({ check_id }: { check_id: number }) {
  const rubricCheck = useRubricCheck(check_id);
  return (
    <Tooltip content={rubricCheck?.description || "No description"} showArrow>
      <Text fontSize="xs" fontWeight="bold" wordBreak="break-word">
        {rubricCheck?.name}
      </Text>
    </Tooltip>
  );
}

export function ReviewRoundTag({ submission_review_id }: { submission_review_id: number }) {
  const submissionReview = useSubmissionReviewOrGradingReview(submission_review_id);
  const rubric = useRubricById(submissionReview?.rubric_id);
  if (!submissionReview) {
    return null;
  }
  if (!rubric) {
    return null;
  }
  return (
    <Tag.Root minW="fit-content" flexShrink={0} size="sm" colorPalette="blue" variant="outline">
      <Tag.Label>{rubric.review_round}</Tag.Label>
    </Tag.Root>
  );
}

// New component to display referenced feedback
function ReferencedFeedbackDisplay({ referencing_check_id }: { referencing_check_id: number }) {
  const referencedFeedback = useReferencedRubricCheckInstances(referencing_check_id);

  if (!referencedFeedback || referencedFeedback.length === 0) {
    return null;
  }

  return (
    <Box mt={3} p={2} borderTop="1px dashed" borderColor="border.subtle" bg="bg.subtle">
      <Text fontWeight="bold" fontSize="sm" mb={2} color="fg.default">
        Related Feedback from Other Reviews:
      </Text>
      <VStack gap={3} alignItems="stretch">
        {referencedFeedback.map((instance, index) => (
          <Box key={index} p={2} borderWidth="1px" borderRadius="md" borderColor="border.default" bg="bg.canvas">
            <VStack alignItems="flex-start" mb={1.5}>
              <ReferencedFeedbackHeader check_id={instance.rubric_check_id!} />
              {isLineComment(instance) && <SubmissionFileCommentLink comment={instance} />}
              {isArtifactComment(instance) && <SubmissionArtifactCommentLink comment={instance} />}
              <ReviewRoundTag submission_review_id={instance.submission_review_id!} />
            </VStack>
            <HStack gap={1.5} alignItems="center" mb={1.5}>
              <PersonName uid={instance.author} size="2xs" showAvatar={true} />
              <ReportBlock>
                <Text fontSize="xs" color="fg.muted">
                  {instance.points != null && ` (${instance.points > 0 ? "+" : ""}${instance.points} pts)`}
                </Text>
              </ReportBlock>
            </HStack>
            <ReportBlock>
              <Box fontSize="sm">
                <Markdown style={RUBRIC_DESCRIPTION_STYLE}>{instance.comment}</Markdown>
              </Box>
            </ReportBlock>
          </Box>
        ))}
      </VStack>
    </Box>
  );
}

export function StudentVisibilityIndicator({
  check,
  isApplied,
  isReleased
}: {
  check: HydratedRubricCheck;
  isApplied: boolean;
  isReleased: boolean;
}) {
  const isGrader = useIsGraderOrInstructor();

  // Only show indicators to graders/instructors
  if (!isGrader) {
    return null;
  }

  const getVisibilityInfo = () => {
    switch (check.student_visibility) {
      case "never":
        return {
          text: "This will never be visible to students",
          color: "red",
          icon: "🔴"
        };
      case "if_applied":
        return {
          text: isApplied
            ? "This will be visible to the student when released their submission is released"
            : "This will only be visible to the student after it has been applied to their submission and the review is released",
          color: isApplied && isReleased ? "green" : "orange",
          icon: isApplied && isReleased ? "🟢" : isApplied && !isReleased ? "⏳" : "🟠"
        };
      case "if_released":
        return {
          text: isReleased
            ? "This will be visible to the student now that their review is released"
            : "This will only be visible to the student after the review is released",
          color: isReleased ? "green" : "orange",
          icon: isReleased ? "🟢" : "⏳"
        };
      case "always":
      default:
        return {
          text: "This will be visible to all students with this assignment",
          color: "green",
          icon: "🟢"
        };
    }
  };

  const { text, icon } = getVisibilityInfo();

  return (
    <Tooltip content={text}>
      <Badge variant="outline" style={{ fontSize: "10px", padding: "2px 4px" }}>
        {icon}
      </Badge>
    </Tooltip>
  );
}

export function RubricCheckAnnotation({
  check,
  criteria,
  currentRubricId,
  targetStudentProfileId
}: {
  check: RubricCheckType;
  criteria: RubricCriteriaType;
  /** Kept on the parent prop type for back-compat with call sites; unused since reference editing moved into the rubric editor GUI. */
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
  targetStudentProfileId?: string | null;
}) {
  const reviewForThisRubric = useSubmissionReviewForRubric(currentRubricId);
  const rubricCheckComments = useRubricCheckInstances(
    check as RubricChecks,
    reviewForThisRubric?.id,
    targetStudentProfileId
  );
  const isGrader = useIsGraderOrInstructor();
  const assignment = useAssignmentData();
  const isSelfReviewRubric = criteria.rubric_id === assignment.self_review_rubric_id;
  const { isLocked: isLockedByStaffSelfReviewGuard } = useStaffSelfReviewEditLock(criteria.rubric_id);
  const gradingIsRequired =
    isGrader && !isLockedByStaffSelfReviewGuard && check.is_required && rubricCheckComments.length == 0;
  const annotationTarget = check.annotation_target || "file";
  const submission = useSubmissionMaybe();
  const pathname = usePathname();
  const isPreviewMode = !submission;
  const linkedArtifactId = check.artifact
    ? submission?.submission_artifacts?.find((a) => a.name === check.artifact)?.id
    : undefined;
  const activeAssignmentReview = useActiveReviewAssignment();
  const { canGradeSubmissions, canReleaseGrades } = useGradingPermissions();
  // Only shows referenced feedback (read-only), so the release lock doesn't apply here.
  const gradingIsPermitted =
    canGradeSubmissions ||
    canReleaseGrades ||
    (activeAssignmentReview &&
      reviewForThisRubric &&
      activeAssignmentReview.submission_review_id === reviewForThisRubric.id);

  // Check if this check should be visible to the current user
  const shouldShowCheck = useShouldShowRubricCheck({
    check,
    rubricCheckComments,
    reviewForThisRubric,
    isGrader,
    isPreviewMode
  });

  if (!shouldShowCheck) {
    return null;
  }

  const isApplied = rubricCheckComments.length > 0;
  const isReleased = reviewForThisRubric?.released || false;

  return (
    <Box
      border="1px solid"
      borderColor={gradingIsRequired ? "border.error" : "border.emphasized"}
      borderRadius="md"
      p={1}
      w="100%"
    >
      <HStack justify="space-between">
        <HStack>
          <Tooltip
            content={`This check is an annotation, it can only be applied by ${
              annotationTarget === "file" || annotationTarget === null
                ? "clicking on a specific line of code"
                : "clicking on an artifact"
            }`}
          >
            <Icon as={annotationTarget === "file" ? BsFileEarmarkCodeFill : BsFileEarmarkImageFill} size="xs" />
          </Tooltip>
          <Text>{check.name}</Text>
        </HStack>
        <StudentVisibilityIndicator check={check} isApplied={isApplied} isReleased={isReleased} />
      </HStack>
      <RubricDescription text={check.description} />
      {linkedArtifactId && submission && check.artifact && (
        <Box mt={1}>
          <Link
            prefetch={true}
            href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ artifact_id: linkedArtifactId.toString() }).toString()}`}
          >
            <Text as="span" fontSize="xs" color="fg.muted" wordWrap="break-word" wordBreak="break-all">
              In: {check.artifact}
            </Text>
          </Link>
        </Box>
      )}
      {check.kpi_category && submission && (
        <Link href={`${linkToSubPage(pathname, "repo-analytics")}?kpi_category=${check.kpi_category}`}>
          <HStack gap={1} mt={1}>
            <Icon as={FaChartLine} color="blue.fg" boxSize={3} />
            <Text fontSize="xs" color="blue.fg">
              View {KPI_LABELS[check.kpi_category] || "analytics"}
            </Text>
          </HStack>
        </Link>
      )}
      {rubricCheckComments.map((comment) => {
        const commentType = getRubricCheckCommentType(comment);
        return (
          <RubricCheckComment
            key={`${commentType}-${comment.id}`}
            comment_id={comment.id}
            comment_type={commentType}
            criteria={criteria}
            check={check}
          />
        );
      })}

      {/* Bare-check regrade requests render here for students (create) and staff (view/respond). */}
      {!isPreviewMode && !isApplied && !isSelfReviewRubric && reviewForThisRubric && (
        <RequestRegradeForCheckDialog
          submissionReviewId={reviewForThisRubric.id}
          rubricCheckId={check.id}
          check={check}
          isReleased={isReleased}
        />
      )}

      {/* Reference editing is now part of the rubric editor GUI (CheckRow). */}

      {/* Show referenced feedback for grading mode */}
      {!isPreviewMode && gradingIsPermitted && <ReferencedFeedbackDisplay referencing_check_id={check.id} />}
    </Box>
  );
}

export function RubricCheckGlobal({
  check,
  criteria,
  isSelected,
  currentRubricId,
  targetStudentProfileId
}: {
  check: RubricCheckType;
  criteria: RubricCriteriaType;
  isSelected: boolean;
  /** Kept on the parent prop type for back-compat with call sites; unused since reference editing moved into the rubric editor GUI. */
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
  targetStudentProfileId?: string | null;
}) {
  const reviewForThisRubric = useSubmissionReviewForRubric(currentRubricId);
  const rubricCheckComments = useRubricCheckInstances(
    check as RubricChecks,
    reviewForThisRubric?.id,
    targetStudentProfileId
  );
  const criteriaCheckComments = useRubricCriteriaInstances({
    criteria: criteria,
    review_id: reviewForThisRubric?.id,
    target_student_profile_id: targetStudentProfileId
  });

  // Move all useState calls before any early returns
  const [checkboxIsChecked, setCheckboxIsChecked] = useState<boolean>(rubricCheckComments.length > 0);
  const [isEditing, setIsEditing] = useState<boolean>(isSelected && rubricCheckComments.length === 0);
  const hasOptions = isRubricCheckDataWithOptions(check.data) && check.data.options.length > 0;
  const _selectedOptionIndex =
    hasOptions && rubricCheckComments.length == 1 && isRubricCheckDataWithOptions(check.data)
      ? check.data.options.findIndex((option: RubricCheckSubOption) => option.points === rubricCheckComments[0].points)
      : undefined;
  const [selectedOptionIndex, setSelectedOptionIndex] = useState<number | undefined>(_selectedOptionIndex);
  // Names the RadioGroup in the options branch. The check name cannot be a
  // Field.Label: inside a Field.Root every Field.Label takes the *field's*
  // label id, so a second one duplicates it and the aria-labelledby on each
  // control resolves to whichever node the AT reaches first.
  const optionsLabelId = useId();
  useEffect(() => {
    if (_selectedOptionIndex !== undefined) {
      setSelectedOptionIndex(_selectedOptionIndex);
    }
  }, [_selectedOptionIndex]);

  const onCommentSuccess = useCallback(() => {
    setIsEditing(false);
  }, []);

  const submission = useSubmissionMaybe();
  const isGrader = useIsGraderOrInstructor();
  const { canGradeSubmissions, canReleaseGrades, isLockedByRelease } = useGradingPermissions();
  const assignment = useAssignmentData();
  const isSelfReviewRubric = criteria.rubric_id === assignment.self_review_rubric_id;
  const pathname = usePathname();
  const isPreviewMode = !submission;
  const linkedAritfactId = check.artifact
    ? submission?.submission_artifacts?.find((artifact) => artifact.name === check.artifact)?.id
    : undefined;
  const linkedFileId = check.file
    ? submission?.submission_files.find((file) => file.name === check.file)?.id
    : undefined;
  const activeAssignmentReview = useActiveReviewAssignment();
  // Staff without release_grades can't add or change marks on a released review (#1010).
  const taMarksLockedByRelease = isLockedByRelease(reviewForThisRubric?.released);
  // Staff must click through the warning before editing a student's self-review rubric (#1029).
  const { isLocked: isLockedByStaffSelfReviewGuard } = useStaffSelfReviewEditLock(criteria.rubric_id);

  // Check if this check should be visible to the current user
  const shouldShowCheck = useShouldShowRubricCheck({
    check,
    rubricCheckComments,
    reviewForThisRubric,
    isGrader,
    isPreviewMode
  });

  useEffect(() => {
    setCheckboxIsChecked(rubricCheckComments.length > 0);
  }, [rubricCheckComments.length]);
  useEffect(() => {
    if (!checkboxIsChecked) {
      setIsEditing(
        isSelected &&
          rubricCheckComments.length === 0 &&
          criteria.max_checks_per_submission != criteriaCheckComments.length
      );
    }
  }, [
    isSelected,
    rubricCheckComments.length,
    criteria.max_checks_per_submission,
    criteriaCheckComments.length,
    checkboxIsChecked
  ]);

  useEffect(() => {
    if (taMarksLockedByRelease || isLockedByStaffSelfReviewGuard) {
      setIsEditing(false);
      setSelectedOptionIndex(_selectedOptionIndex);
      if (rubricCheckComments.length === 0) {
        setCheckboxIsChecked(false);
      }
    }
  }, [taMarksLockedByRelease, isLockedByStaffSelfReviewGuard, rubricCheckComments.length, _selectedOptionIndex]);

  if (!shouldShowCheck) {
    return null;
  }

  const points = check.points === 0 ? "" : criteria.is_additive ? `+${check.points}` : `-${check.points}`;
  const format = criteria.max_checks_per_submission != 1 ? "checkbox" : "radio";
  const gradingIsRequired =
    !isLockedByStaffSelfReviewGuard && reviewForThisRubric && check.is_required && rubricCheckComments.length == 0;
  const gradingIsPermitted =
    (canGradeSubmissions ||
      canReleaseGrades ||
      (activeAssignmentReview &&
        reviewForThisRubric &&
        activeAssignmentReview.submission_review_id === reviewForThisRubric.id)) &&
    !taMarksLockedByRelease &&
    !isLockedByStaffSelfReviewGuard &&
    reviewForThisRubric &&
    (criteria.max_checks_per_submission === null ||
      criteriaCheckComments.length < (criteria.max_checks_per_submission || 1000));
  const showOptions = (gradingIsPermitted || isPreviewMode || isLockedByStaffSelfReviewGuard) && hasOptions;

  const isApplied = rubricCheckComments.length > 0;
  const isReleased = reviewForThisRubric?.released || false;

  return (
    <Box position="relative" width="100%">
      <Field.Root>
        <HStack justify="space-between" align="flex-start">
          <Box flex="1">
            {showOptions && (
              <VStack
                align="flex-start"
                w="100%"
                gap={0}
                borderColor={gradingIsRequired ? "border.error" : "border.emphasized"}
                borderWidth={gradingIsRequired ? "1px" : "0px"}
                borderRadius="md"
                p={1}
                wordBreak="break-word"
              >
                <HStack justify="space-between" w="100%">
                  <Text fontSize="sm" fontWeight="medium" id={optionsLabelId}>
                    {check.name}
                  </Text>
                  <StudentVisibilityIndicator check={check} isApplied={isApplied} isReleased={isReleased} />
                </HStack>
                <RubricDescription text={check.description} />
                {linkedFileId && submission && (
                  <Link
                    prefetch={true}
                    href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ file_id: linkedFileId.toString() }).toString()}`}
                  >
                    <Text as="span" fontSize="xs" color="fg.muted" wordWrap={"break-word"} wordBreak={"break-all"}>
                      In: {check.file}
                    </Text>
                  </Link>
                )}
                {linkedAritfactId && submission && (
                  <Link
                    prefetch={true}
                    href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ artifact_id: linkedAritfactId.toString() }).toString()}`}
                  >
                    <Text as="span" fontSize="xs" color="fg.muted" wordWrap={"break-word"} wordBreak={"break-all"}>
                      In: {check.artifact}
                    </Text>
                  </Link>
                )}
                {gradingIsRequired && (
                  <Text fontSize="xs" color="fg.error">
                    Select one:
                  </Text>
                )}
                <RadioGroup.Root
                  w="100%"
                  aria-labelledby={optionsLabelId}
                  value={selectedOptionIndex?.toString()}
                  onValueChange={(value) => {
                    if (isRubricCheckDataWithOptions(check.data) && value.value !== null) {
                      const selectedOption = check.data.options[parseInt(value.value)];
                      if (selectedOption) {
                        setSelectedOptionIndex(parseInt(value.value!));
                        if (gradingIsPermitted) {
                          setIsEditing(true);
                        }
                      }
                    }
                  }}
                >
                  {isRubricCheckDataWithOptions(check.data) &&
                    check.data.options.map((option: RubricCheckSubOption, index: number) => (
                      <Radio
                        disabled={rubricCheckComments.length > 0 || !reviewForThisRubric || !gradingIsPermitted}
                        key={option.label + "-" + index}
                        value={index.toString()}
                      >
                        {option.points ? `${criteria.is_additive ? "+" : "-"} ${option.points} ` : ""}
                        {option.label}
                      </Radio>
                    ))}
                </RadioGroup.Root>
              </VStack>
            )}
            {!hasOptions && format == "checkbox" && (
              <VStack
                align="flex-start"
                w="100%"
                borderColor={gradingIsRequired ? "border.error" : "border.emphasized"}
                borderWidth={gradingIsRequired ? "1px" : "0px"}
                borderRadius="md"
              >
                <HStack justify="space-between" w="100%">
                  <Checkbox
                    disabled={rubricCheckComments.length > 0 || !reviewForThisRubric || !gradingIsPermitted}
                    checked={checkboxIsChecked || isSelected}
                    aria-label={`${check.name} (${points})`}
                    onCheckedChange={(newState) => {
                      if (newState.checked) {
                        if (gradingIsPermitted && !taMarksLockedByRelease) {
                          setIsEditing(true);
                        }
                      } else {
                        setIsEditing(false);
                      }
                      setCheckboxIsChecked(newState.checked ? true : false);
                    }}
                  >
                    <Text fontWeight="medium">
                      {points} {check.name}
                    </Text>
                    <RubricDescription text={check.description} />
                  </Checkbox>
                  <StudentVisibilityIndicator check={check} isApplied={isApplied} isReleased={isReleased} />
                </HStack>

                {linkedFileId && submission && (
                  <Link
                    href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ file_id: linkedFileId.toString() }).toString()}`}
                  >
                    <Text as="span" fontSize="xs" color="fg.muted" wordWrap={"break-word"} wordBreak={"break-all"}>
                      In: {check.file}
                    </Text>
                  </Link>
                )}
                {linkedAritfactId && submission && (
                  <Link
                    prefetch={true}
                    href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ artifact_id: linkedAritfactId.toString() }).toString()}`}
                  >
                    <Text as="span" fontSize="xs" color="fg.muted" wordWrap={"break-word"} wordBreak={"break-all"}>
                      In: {check.artifact}
                    </Text>
                  </Link>
                )}
              </VStack>
            )}
            {!hasOptions && format == "radio" && (
              <VStack
                align="flex-start"
                w="100%"
                borderColor={gradingIsRequired ? "border.error" : "border.emphasized"}
                borderWidth={gradingIsRequired ? "1px" : "0px"}
                borderRadius="md"
              >
                <HStack justify="space-between" w="100%">
                  <Radio
                    value={check.id.toString()}
                    disabled={rubricCheckComments.length > 0 || !reviewForThisRubric || !gradingIsPermitted}
                  >
                    <Text fontWeight="medium">
                      {points} {check.name}
                    </Text>
                    <RubricDescription text={check.description} />
                  </Radio>
                  <StudentVisibilityIndicator check={check} isApplied={isApplied} isReleased={isReleased} />
                </HStack>
                {linkedFileId && submission && (
                  <Link
                    prefetch={true}
                    href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ file_id: linkedFileId.toString() }).toString()}`}
                  >
                    <Text as="span" fontSize="xs" color="fg.muted" wordWrap={"break-word"} wordBreak={"break-all"}>
                      In: {check.file}
                    </Text>
                  </Link>
                )}
                {linkedAritfactId && submission && (
                  <Link
                    prefetch={true}
                    href={`${linkToSubPage(pathname, "files")}?${new URLSearchParams({ artifact_id: linkedAritfactId.toString() }).toString()}`}
                  >
                    <Text as="span" fontSize="xs" color="fg.muted" wordWrap={"break-word"} wordBreak={"break-all"}>
                      In: {check.artifact}
                    </Text>
                  </Link>
                )}
              </VStack>
            )}
          </Box>
        </HStack>
      </Field.Root>
      {check.kpi_category && submission && (
        <Link href={`${linkToSubPage(pathname, "repo-analytics")}?kpi_category=${check.kpi_category}`}>
          <HStack gap={1} mt={1}>
            <Icon as={FaChartLine} color="blue.fg" boxSize={3} />
            <Text fontSize="xs" color="blue.fg">
              View {KPI_LABELS[check.kpi_category] || "analytics"}
            </Text>
          </HStack>
        </Link>
      )}
      {isEditing && gradingIsPermitted && !taMarksLockedByRelease && (
        <SubmissionCommentForm
          check={check}
          criteriaRubricId={criteria.rubric_id}
          submissionReview={reviewForThisRubric}
          selectedOptionIndex={selectedOptionIndex}
          linkedArtifactId={linkedAritfactId}
          targetStudentProfileId={targetStudentProfileId}
          onSuccess={onCommentSuccess}
        />
      )}
      {rubricCheckComments.map((comment) => {
        const commentType = getRubricCheckCommentType(comment);
        return (
          <RubricCheckComment
            key={`${commentType}-${comment.id}`}
            comment_id={comment.id}
            comment_type={commentType}
            criteria={criteria}
            check={check}
          />
        );
      })}

      {/* Bare-check regrade requests render here for students (create) and staff (view/respond). */}
      {!isPreviewMode && !isApplied && !isSelfReviewRubric && reviewForThisRubric && (
        <RequestRegradeForCheckDialog
          submissionReviewId={reviewForThisRubric.id}
          rubricCheckId={check.id}
          check={check}
          isReleased={isReleased}
        />
      )}

      {/* Reference editing is now part of the rubric editor GUI (CheckRow). */}

      {/* Show referenced feedback for grading mode */}
      {!isPreviewMode && gradingIsPermitted && <ReferencedFeedbackDisplay referencing_check_id={check.id} />}
    </Box>
  );
}

/**
 * Renders a form for adding a comment to a rubric check within a submission review.
 *
 * Focuses the input on mount and constructs the comment text, optionally including the selected option label.
 * Creates a new submission comment when submitted, linking to an artifact if applicable.
 * Invokes the `onSuccess` callback after initiating comment creation.
 *
 * @param check - The rubric check to comment on.
 * @param submissionReview - The current submission review context, if any.
 * @param selectedOptionIndex - Index of the selected option for option-based checks.
 * @param linkedArtifactId - ID of the artifact to link the comment to, if applicable.
 * @param onSuccess - Callback invoked after the comment creation process is initiated.
 */
function SubmissionCommentForm({
  check,
  criteriaRubricId,
  submissionReview,
  selectedOptionIndex,
  linkedArtifactId,
  targetStudentProfileId,
  onSuccess
}: {
  check: HydratedRubricCheck;
  criteriaRubricId: number;
  submissionReview?: SubmissionReview;
  selectedOptionIndex?: number;
  linkedArtifactId?: number;
  targetStudentProfileId?: string | null;
  onSuccess: () => void;
}) {
  const messageInputRef = useRef<HTMLTextAreaElement>(null);
  const submission = useSubmissionMaybe();
  const submissionController = useSubmissionController();
  const rubricForCriteria = useRubricById(criteriaRubricId);
  const isStudent = useIsStudent();
  const { private_profile_id, public_profile_id } = useClassProfiles();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const { isLockedByRelease } = useGradingPermissions();
  const graderPseudonymousMode = useGraderPseudonymousMode();
  // Use public profile (pseudonym) when grader pseudonymous mode is enabled and user is staff
  const authorProfileId = isGraderOrInstructor && graderPseudonymousMode ? public_profile_id : private_profile_id;
  // A check generated from an exam question takes any amount from 0 to its points (#1069).
  const isExamCheck = check.exam_question_id != null;
  const [pointsInput, setPointsInput] = useState(String(check.points));
  // True once the grader types in the points box after the last automatic fill. A typed score is
  // 'custom' even when it equals the fallback or an option (#1403).
  const [pointsManuallyEdited, setPointsManuallyEdited] = useState(false);
  const examPoints = isExamCheck ? parseAppliedExamPoints(pointsInput, check.points) : null;
  const selectedOption =
    selectedOptionIndex !== undefined && isRubricCheckDataWithOptions(check.data)
      ? check.data.options[selectedOptionIndex]
      : undefined;

  // Picking an option fills the points box with its points; the grader can still type over it.
  // Keyed on the index too, so picking another option worth the same points still refills it (#1203).
  const selectedOptionPoints = selectedOption?.points;
  useEffect(() => {
    if (selectedOptionPoints !== undefined) {
      setPointsInput(String(selectedOptionPoints));
      setPointsManuallyEdited(false);
    }
  }, [selectedOptionIndex, selectedOptionPoints]);

  useEffect(() => {
    if (messageInputRef.current) {
      messageInputRef.current.focus();
    }
  }, []);

  if (!submission) {
    return <></>;
  }

  return (
    <Box border="1px solid" borderColor="border.inverted" borderRadius="md" p={0} w="100%" fontSize="sm">
      <Box bg="bg.inverted" pl={1} borderTopRadius="md">
        <Text color="fg.inverted">
          Check not yet applied.{" "}
          {check.is_comment_required ? "A comment is required." : "Comment is optional, enter to add."}
        </Text>
      </Box>
      {isExamCheck && (
        <Field.Root invalid={examPoints === null} px={2} py={1}>
          <HStack gap={2}>
            <Field.Label mb={0}>Points</Field.Label>
            <Input
              aria-label={`Points for ${check.name}`}
              type="number"
              size="xs"
              w="80px"
              min={0}
              max={check.points}
              step="any"
              value={pointsInput}
              onChange={(e) => {
                setPointsInput(e.target.value);
                setPointsManuallyEdited(true);
              }}
            />
            <Text fontSize="xs" color="fg.muted">
              out of {check.points}
            </Text>
          </HStack>
          <Field.ErrorText>Enter a number from 0 to {check.points}.</Field.ErrorText>
        </Field.Root>
      )}
      <MessageInput
        ariaLabel={
          check.is_comment_required
            ? `Required: comment on check ${check.name}`
            : `Optional: comment on check ${check.name}`
        }
        placeholder={"Comment"}
        sendButtonText="Add Check"
        sendMessage={async (message) => {
          let comment = message || "";
          if (selectedOptionIndex !== undefined) {
            comment = selectedOption?.label + "\n" + comment;
          }
          const artifactInfo = check.artifact
            ? {
                submission_artifact_id: linkedArtifactId
              }
            : {};

          const points =
            examPoints !== null
              ? examPoints
              : selectedOption?.points !== undefined
                ? selectedOption.points
                : check.points;
          const values = {
            comment,
            rubric_check_id: check.id,
            class_id: submission.class_id,
            submission_id: submission.id,
            // Use the determined author profile based on grader pseudonymous mode
            author: authorProfileId,
            points,
            // #1403: an option worth the fallback must not follow a later fallback change.
            points_source: rubricCommentPointsSource({
              hasCheck: true,
              checkPoints: check.points,
              points,
              optionPoints: selectedOption?.points,
              manuallyEdited: examPoints !== null && pointsManuallyEdited
            }),
            released: submissionReview?.released ?? true,
            submission_review_id: submissionReview?.id ?? null,
            eventually_visible: true,
            regrade_request_id: null,
            ...(targetStudentProfileId != null ? { target_student_profile_id: targetStudentProfileId } : {}),
            ...artifactInfo
          };
          onSuccess();
          if (check.is_annotation) {
            throw new Error("Not implemented");
          }
          try {
            await submissionController.submission_comments.create(values);
          } catch (error: unknown) {
            throw new Error(
              getStudentFacingErrorMessage(error, {
                isStudent,
                rubricReviewRound: rubricForCriteria?.review_round ?? null,
                releasedReviewGraderBlocked: isLockedByRelease(submissionReview?.released)
              })
            );
          }
        }}
        defaultSingleLine={true}
        allowEmptyMessage={!check.is_comment_required}
        disabled={isExamCheck && examPoints === null}
      />
    </Box>
  );
}

function RubricCheck({
  criteria,
  check,
  isSelected,
  assignmentId,
  classId,
  currentRubricId,
  targetStudentProfileId
}: {
  criteria: RubricCriteriaType;
  check: RubricCheckType;
  isSelected: boolean;
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
  targetStudentProfileId?: string | null;
}) {
  // A check generated from an exam question is tagged with it, which is how an answer crop finds the
  // check that grades it (#1268). The sidebar sets data-focused while it shows the check.
  return (
    <Box
      p={0}
      w="100%"
      data-exam-question-id={check.exam_question_id ?? undefined}
      css={{ "&[data-focused]": { outline: "2px solid", outlineColor: "border.info", outlineOffset: "2px" } }}
    >
      {check.is_annotation ? (
        <RubricCheckAnnotation
          check={check}
          criteria={criteria}
          assignmentId={assignmentId}
          classId={classId}
          currentRubricId={currentRubricId}
          targetStudentProfileId={targetStudentProfileId}
        />
      ) : (
        <RubricCheckGlobal
          check={check}
          criteria={criteria}
          isSelected={isSelected}
          assignmentId={assignmentId}
          classId={classId}
          currentRubricId={currentRubricId}
          targetStudentProfileId={targetStudentProfileId}
        />
      )}
    </Box>
  );
}

export function RubricCriteria({
  criteria,
  assignmentId,
  classId,
  currentRubricId,
  targetStudentProfileId
}: {
  criteria: RubricCriteriaType;
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
  targetStudentProfileId?: string | null;
}) {
  const showDescriptions = useContext(RubricDescriptionsContext);
  const reviewForThisRubric = useSubmissionReviewForRubric(currentRubricId);
  const comments = useRubricCriteriaInstances({
    criteria: criteria,
    review_id: reviewForThisRubric?.id,
    target_student_profile_id: targetStudentProfileId
  });
  const totalPoints = comments.reduce((acc, comment) => acc + (comment.points || 0), 0);
  const isAdditive = criteria.is_additive;
  const [selectedCheck, setSelectedCheck] = useState<HydratedRubricCheck>();
  const isGrader = useIsGraderOrInstructor();
  const reviewsLoaded = useSubmissionReviewsLoaded();
  const pointsText = criterionPointsText({
    totalPoints: criteria.total_points,
    isAdditive,
    isDeductionOnly: criteria.is_deduction_only,
    appliedPoints: totalPoints,
    hasReview: reviewForThisRubric !== undefined,
    viewerIsStaff: isGrader,
    reviewsLoaded
  });
  const { isLockedByRelease } = useGradingPermissions();
  const { isLocked: isLockedByStaffSelfReviewGuard } = useStaffSelfReviewEditLock(criteria.rubric_id);
  const gradingIsRequired =
    isGrader &&
    !isLockedByStaffSelfReviewGuard &&
    reviewForThisRubric &&
    comments.length < (criteria.min_checks_per_submission || 0);
  let instructions = "";
  if (criteria.min_checks_per_submission) {
    if (criteria.max_checks_per_submission) {
      if (criteria.min_checks_per_submission === criteria.max_checks_per_submission) {
        instructions = `Select ${criteria.min_checks_per_submission} check${criteria.min_checks_per_submission === 1 ? "" : "s"}`;
      } else {
        instructions = `Select ${criteria.min_checks_per_submission} - ${criteria.max_checks_per_submission} checks`;
      }
    } else {
      instructions = `Select at least ${criteria.min_checks_per_submission} checks`;
    }
  } else if (criteria.max_checks_per_submission) {
    instructions = `Select at most ${criteria.max_checks_per_submission} checks`;
  }
  const singleCheck =
    criteria.max_checks_per_submission === 1 && comments.length === 1
      ? comments[0].rubric_check_id?.toString()
      : undefined;
  const unsortedRubricChecks = useRubricChecksByCriteria(criteria.id);
  const rubricChecks = useMemo(() => {
    return [...unsortedRubricChecks].sort((a, b) => a.ordinal - b.ordinal);
  }, [unsortedRubricChecks]);
  return (
    <Box
      border="1px solid"
      borderColor={gradingIsRequired ? "border.error" : "border.muted"}
      borderRadius="md"
      p={1}
      w="100%"
    >
      <Fieldset.Root>
        <Heading size="sm">
          <HStack gap={1}>
            <Fieldset.Legend>{criteria.name}</Fieldset.Legend> <ReportBlock>{pointsText}</ReportBlock>
          </HStack>
        </Heading>

        {/* An empty helper text still takes the fieldset's gap on each side, which left a blank band in
            every exam question's card, since those have no description (#1268). */}
        {criteria.description && showDescriptions && (
          <Fieldset.HelperText>
            <RubricDescription text={criteria.description} />
          </Fieldset.HelperText>
        )}
        {isLockedByRelease(reviewForThisRubric?.released) && (
          <Alert status="warning" variant="subtle" borderRadius="md" mb={2} title="Grading is locked">
            {GRADING_FEEDBACK_RELEASED_GRADER_MESSAGE}
          </Alert>
        )}
        <Fieldset.Content>
          <VStack align="flex-start" w="100%" gap={0}>
            <Heading size="sm">Checks</Heading>
            <Text fontSize="sm" color={gradingIsRequired ? "fg.error" : "fg.muted"}>
              {instructions}
            </Text>
            <RadioGroup.Root
              w="100%"
              value={singleCheck}
              onValueChange={(value) => {
                setSelectedCheck(rubricChecks?.find((check) => check.id.toString() === value.value));
              }}
            >
              {/* RadioGroup.Root always points aria-labelledby at its Label part, so leaving the
                  part out both dangles the reference and leaves the group unnamed. The visible
                  "Checks" heading above sits outside the Root, and a page shows one group per
                  criteria, so name it after the criteria rather than repeating "Checks". The
                  options group in RubricCheckGlobal solves the same problem the other way, with an
                  explicit aria-labelledby onto its visible check name. */}
              <RadioGroup.Label srOnly>{criteria.name} checks</RadioGroup.Label>
              {rubricChecks?.map((check, index) => (
                <RubricCheck
                  key={`check-${check.id}-${index}`}
                  criteria={criteria}
                  check={check}
                  isSelected={selectedCheck?.id === check.id}
                  assignmentId={assignmentId}
                  classId={classId}
                  currentRubricId={currentRubricId}
                  targetStudentProfileId={targetStudentProfileId}
                />
              ))}
            </RadioGroup.Root>
          </VStack>
        </Fieldset.Content>
      </Fieldset.Root>
    </Box>
  );
}

export function RubricPart({
  part,
  assignmentId,
  classId,
  currentRubricId,
  targetStudentProfileId
}: {
  part: RubricPartType;
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
  targetStudentProfileId?: string | null;
}) {
  const unsortedCriteria = useRubricCriteriaByPart(part?.id);
  const criteria = [...unsortedCriteria].sort((a, b) => a.ordinal - b.ordinal);
  return (
    <Box w="100%" role="region" aria-label={`Rubric Part: ${part.name}`}>
      <Heading size="md">{part.name}</Heading>
      <RubricDescription text={part.description} />
      <VStack align="start" w="100%" gap={2}>
        {criteria.map((criteria, index) => (
          <RubricCriteria
            key={`criteria-${criteria.id}-${index}`}
            criteria={criteria}
            assignmentId={assignmentId}
            classId={classId}
            currentRubricId={currentRubricId}
            targetStudentProfileId={targetStudentProfileId}
          />
        ))}
      </VStack>
    </Box>
  );
}
function RubricMenu() {
  const { activeRubricId, setScrollToRubricId } = useActiveRubricId();
  const rubrics = useRubrics();
  const options = rubrics.map((rubric) => ({ value: rubric.id, label: rubric.name }));
  if (rubrics.length === 1) {
    return <></>;
  }

  return (
    <Box w="100%" position="sticky" top={0} zIndex={1} bg="bg.muted" pb={2} data-visual-test="removed" data-rubric-menu>
      <NativeSelectRoot>
        <NativeSelectField
          aria-label="Select active rubric"
          title="Select active rubric"
          value={activeRubricId}
          onChange={(e) => {
            setScrollToRubricId(Number(e.target.value));
          }}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              Active Rubric: {option.label}
            </option>
          ))}
        </NativeSelectField>
      </NativeSelectRoot>
    </Box>
  );
}
/**
 * Renders a completion button after the rubric being worked on. Mirrors the top toolbar gating:
 *   - active review assignment (partial or full) → CompleteReviewAssignmentButton
 *   - grader/instructor on full submission review (no assignment, or ignoring assignment)
 *     → CompleteReviewButton
 */
function RubricSidebarConfirmButton() {
  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const activeReviewAssignment = useActiveReviewAssignment();
  const assignedRubricParts = useReviewAssignmentRubricParts(activeReviewAssignmentId);
  const ignoreAssignedReview = useIgnoreAssignedReview();
  const { canGradeSubmissions, canReleaseGrades } = useGradingPermissions();
  const activeSubmissionReviewId = useActiveSubmissionReviewId();
  const review = useSubmissionReviewOrGradingReview(activeSubmissionReviewId ?? -1);
  const { isLocked: isLockedByStaffSelfReviewGuard } = useStaffSelfReviewEditLock(review?.rubric_id);
  const isGroupArchived = useIsSubmissionGroupArchived();

  if (isGroupArchived) {
    return null;
  }

  if (activeReviewAssignment && !ignoreAssignedReview && !activeReviewAssignment.completed_at) {
    return (
      <Box pt={4} pb={2} w="100%">
        <CompleteReviewAssignmentButton />
      </Box>
    );
  }

  // Completing an incomplete review needs grade_submissions or release_grades (#1010), and staff
  // must unlock a student's self-review before completing it (#1029).
  if (
    isLockedByStaffSelfReviewGuard ||
    !(canGradeSubmissions || canReleaseGrades) ||
    assignedRubricParts.length > 0 ||
    !review ||
    review.completed_at
  ) {
    return null;
  }
  return (
    <Box pt={4} pb={2} w="100%">
      <CompleteReviewButton />
    </Box>
  );
}

export function ListOfRubricsInSidebar({ scrollRootRef }: { scrollRootRef: React.RefObject<HTMLDivElement> }) {
  const unsortedRubrics = useRubrics();
  const submission = useSubmissionMaybe();
  const isGroupArchived = useIsSubmissionGroupArchived();
  const assignmentController = useAssignmentController();
  const activeSubmissionReviewId = useActiveSubmissionReviewId();
  const activeSubmissionReview = useSubmissionReviewOrGradingReview(activeSubmissionReviewId ?? -1);
  const activeReviewAssignment = useActiveReviewAssignment();
  const ignoreAssignedReview = useIgnoreAssignedReview();
  /** Rubric block after which we show the completion button (assigned rubric, or active review rubric). */
  const completeReviewAfterRubricId =
    !ignoreAssignedReview && activeReviewAssignment?.rubric_id
      ? activeReviewAssignment.rubric_id
      : (activeSubmissionReview?.rubric_id ?? assignmentController.assignment.grading_rubric_id ?? undefined);
  // Descriptions are shown by default for graders/instructors and for students taking or viewing
  // a self-review / assigned review (#929), while staying collapsed for students reading a
  // released grading rubric. Derive the default each render (so it picks up role and review state
  // that hydrate after mount) and let a manual toggle override.
  const isGraderOrInstructorForDescriptions = useIsGraderOrInstructor();
  const [descriptionsOverride, setDescriptionsOverride] = useState<boolean | null>(null);
  const { activeRubricId, setActiveRubricId, scrollToRubricId, setScrollToRubricId } = useActiveRubricId();
  const [explicitlySelectedRubricId, setExplicitlySelectedRubricId] = useState<number | undefined>(undefined);
  const [pendingScrollRequest, setPendingScrollRequest] = useState<{ rubricId: number; seq: number } | null>(null);
  const { scrollToExamQuestionId, setScrollToExamQuestionId } = useScrollToExamQuestion();
  const rubrics = useMemo(() => {
    return [...unsortedRubrics].sort((a, b) => {
      if (a.id === activeReviewAssignment?.rubric_id) {
        return -1;
      }
      if (b.id === activeReviewAssignment?.rubric_id) {
        return 1;
      }
      return a.id - b.id;
    });
  }, [unsortedRubrics, activeReviewAssignment]);
  const defaultShowDescriptions = shouldDefaultShowRubricDescriptions({
    isGraderOrInstructor: isGraderOrInstructorForDescriptions,
    hasActiveReviewAssignment: Boolean(activeReviewAssignment),
    ignoreAssignedReview,
    selfReviewRubricId: assignmentController.assignment.self_review_rubric_id,
    activeSubmissionReviewRubricId: activeSubmissionReview?.rubric_id,
    activeRubricId: explicitlySelectedRubricId,
    visibleRubricIds: rubrics.map((r) => r.id)
  });
  const showDescriptions = descriptionsOverride ?? defaultShowDescriptions;
  // Refs for each rubric box
  const rubricRefs = useRef<{ [id: number]: HTMLDivElement | null }>({});
  // Flag to temporarily disable scroll handler during manual selection
  const isManuallySelecting = useRef<boolean>(false);

  // Scroll event logic for active rubric - simplified with hash-based state
  useEffect(() => {
    let scrollTimeout: NodeJS.Timeout | null = null;

    const handleScroll = () => {
      // Clear any existing timeout to debounce the scroll handling
      if (scrollTimeout !== null) {
        clearTimeout(scrollTimeout);
        scrollTimeout = null;
      }

      scrollTimeout = setTimeout(() => {
        if (!scrollRootRef.current) return;

        const container = scrollRootRef.current;
        const containerRect = container.getBoundingClientRect();

        let bestId: number | undefined = undefined;
        let bestTop: number | undefined = undefined;

        for (const rubric of rubrics) {
          const ref = rubricRefs.current[rubric.id];
          if (ref) {
            const boxRect = ref.getBoundingClientRect();
            const relativeTop = boxRect.top - containerRect.top;
            const relativeBottom = boxRect.bottom - containerRect.top;

            // Check if this rubric is at least partially visible in the container
            const isVisible = relativeBottom > 0 && relativeTop < containerRect.height;

            if (isVisible) {
              // For visible rubrics, find the one closest to the top of the container
              if (bestTop === undefined || Math.abs(relativeTop) < Math.abs(bestTop)) {
                bestTop = relativeTop;
                bestId = rubric.id;
              }
            }
          }
        }

        // Only update active rubric if we found a visible one, it's different, and we're not manually selecting
        if (bestId !== undefined && bestId !== activeRubricId && !isManuallySelecting.current) {
          setActiveRubricId(bestId);
        }
      }, 100); // 100ms debounce
    };

    const container = scrollRootRef.current;
    if (container) {
      container.addEventListener("scroll", handleScroll, { passive: true });
      handleScroll();
    }

    return () => {
      if (scrollTimeout !== null) {
        clearTimeout(scrollTimeout);
        scrollTimeout = null;
      }
      if (container) {
        container.removeEventListener("scroll", handleScroll);
      }
    };
  }, [rubrics, setActiveRubricId, scrollRootRef, activeRubricId]);

  // Stage 1: Commit explicit rubric selection (which may toggle rubric descriptions via #929)
  // before measuring and scrolling so expanded/collapsed descriptions above the target do not
  // shift it away from the scrolled offset.
  useEffect(() => {
    if (scrollToRubricId && rubricRefs.current[scrollToRubricId]) {
      setExplicitlySelectedRubricId(scrollToRubricId);
      setActiveRubricId(scrollToRubricId);
      setPendingScrollRequest((prev) => ({ rubricId: scrollToRubricId, seq: (prev?.seq ?? 0) + 1 }));
      setScrollToRubricId(undefined);
    }
  }, [scrollToRubricId, setScrollToRubricId, setActiveRubricId]);

  // Stage 2: Measure and scroll after the selection render (and any description layout change) has committed.
  useEffect(() => {
    if (!pendingScrollRequest) return;
    const container = scrollRootRef.current;
    const target = rubricRefs.current[pendingScrollRequest.rubricId];
    if (!container || !target) return;

    isManuallySelecting.current = true;
    scrollSidebarTo(container, target);

    const manualSelectTimeout = setTimeout(() => {
      isManuallySelecting.current = false;
    }, 1000); // Give time for smooth scroll to complete

    return () => {
      clearTimeout(manualSelectTimeout);
    };
  }, [pendingScrollRequest, scrollRootRef]);

  // Scroll to an exam question's check when its answer crop asks for it (#1268), the same way as to a
  // rubric above, then mark the check briefly so the grader's eye lands on it rather than near it.
  // The mark and its timer live in a ref, not the effect's cleanup: clearing the request re-runs
  // this effect, and a cleanup would cancel the timer before the mark could fade.
  const focused = useRef<{ el: HTMLElement; timeout: NodeJS.Timeout } | null>(null);
  const clearFocus = useCallback(() => {
    if (!focused.current) return;
    clearTimeout(focused.current.timeout);
    delete focused.current.el.dataset.focused;
    focused.current = null;
  }, []);
  useEffect(() => {
    if (scrollToExamQuestionId === undefined) return;
    setScrollToExamQuestionId(undefined);
    const container = scrollRootRef.current;
    const target = container?.querySelector<HTMLElement>(`[data-exam-question-id="${scrollToExamQuestionId}"]`);
    if (!container || !target) return;

    isManuallySelecting.current = true;
    // The scroll handler is held off during the jump and won't run again once it lands, so make the
    // check's rubric active here, as the rubric menu does.
    const rubricId = rubrics.find((r) => rubricRefs.current[r.id]?.contains(target))?.id;
    if (rubricId !== undefined) setActiveRubricId(rubricId);
    // Centered in the space below the sticky rubric menu. A check taller than that space starts just
    // under the menu instead, so its name and first options stay on screen.
    const menuHeight = container.querySelector<HTMLElement>("[data-rubric-menu]")?.offsetHeight ?? 0;
    const room = container.clientHeight - menuHeight;
    const offset = target.offsetHeight > room ? menuHeight + 8 : menuHeight + (room - target.offsetHeight) / 2;
    scrollSidebarTo(container, target, offset);
    clearFocus();
    target.dataset.focused = "true";
    focused.current = {
      el: target,
      timeout: setTimeout(() => {
        isManuallySelecting.current = false;
        clearFocus();
      }, 2000)
    };
  }, [scrollToExamQuestionId, scrollRootRef, setScrollToExamQuestionId, clearFocus, rubrics, setActiveRubricId]);
  useEffect(() => clearFocus, [clearFocus]);

  // Callback to set refs
  const setRubricRef = useCallback(
    (id: number) => (el: HTMLDivElement | null) => {
      rubricRefs.current[id] = el;
    },
    []
  );

  const showCompleteReviewAtListEnd =
    completeReviewAfterRubricId !== undefined && !rubrics.some((r) => r.id === completeReviewAfterRubricId);

  return (
    <RubricDescriptionsContext.Provider value={showDescriptions}>
      <VStack w="100%">
        {isGroupArchived && submission?.assignment_group_id != null && (
          <ArchivedGroupBanner assignmentGroupId={submission.assignment_group_id} />
        )}
        <RubricMenu />
        <Switch
          checked={showDescriptions}
          onCheckedChange={(e) => setDescriptionsOverride(e.checked)}
          size="sm"
          alignSelf="start"
        >
          Show rubric descriptions
        </Switch>
        {rubrics.map((rubric, index) => (
          <Box
            key={rubric.id}
            id={`rubric-${rubric.id}`}
            data-rubric-id={rubric.id}
            ref={setRubricRef(rubric.id)}
            pt="40px"
            w="100%"
            role="region"
            aria-label={`Rubric: ${rubric.name}`}
          >
            <RubricSidebar key={rubric.id} rubricId={rubric.id} />
            {completeReviewAfterRubricId === rubric.id && <RubricSidebarConfirmButton />}
            {index < rubrics.length - 1 && (
              <Separator
                orientation="horizontal"
                borderTopWidth="4px"
                borderColor="border.emphasized"
                my={2}
                mt="50px"
              />
            )}
          </Box>
        ))}
        {showCompleteReviewAtListEnd && <RubricSidebarConfirmButton />}
      </VStack>
    </RubricDescriptionsContext.Provider>
  );
}

const UNDECIDED_CHOICE = "__undecided__";
const SKIP_CHOICE = "__skip__";

function AssignToStudentPart({
  part,
  groupMembers,
  assignmentId,
  classId,
  currentRubricId
}: {
  part: RubricPartType;
  groupMembers: { profile_id: string }[];
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
}) {
  const review = useSubmissionReviewForRubric(currentRubricId);
  const { canGradeSubmissions, canReleaseGrades } = useGradingPermissions();
  const { isLocked: isLockedByStaffSelfReviewGuard } = useStaffSelfReviewEditLock(currentRubricId);
  const myReviewAssignments = useMyReviewAssignments(review?.submission_id);
  const assignedToReview =
    review !== undefined && myReviewAssignments.some((ra) => ra.submission_review_id === review.id);
  // The assignment is saved on the review row (patch_submission_review_rubric_part_assignment runs as
  // the caller), so it follows the submission_reviews UPDATE policy and its triggers (#1010):
  // release_grades always. Otherwise only while the review is unreleased, since changing a released
  // review's mapping changes published per-student totals (submission_reviews_score_needs_capability):
  // grade_submissions, or an assignee while the review is also incomplete.
  const canAssign =
    !isLockedByStaffSelfReviewGuard &&
    (canReleaseGrades || (!review?.released && (canGradeSubmissions || (assignedToReview && !review?.completed_at))));
  const assignments: RubricPartStudentAssignments =
    (review?.rubric_part_student_assignments as RubricPartStudentAssignments) ?? {};
  // Three states, stored in one map key: missing (or '') = no decision yet, which blocks completing a
  // group review outside self-review; null = the grader chose Skip; a profile id = that student.
  const partKey = String(part.id);
  const storedValue = Object.prototype.hasOwnProperty.call(assignments, partKey) ? assignments[partKey] : undefined;
  // A stored student who has since left the group is not a decision either (the server refuses to
  // complete the review until someone picks again), so the dropdown asks for a choice. The sidebar
  // renders this component only once membership has loaded, so an empty list means the group really
  // has no members; Skip is then the only choice offered.
  const assignedChoice: string = partAssignToStudentUnresolved(
    part.id,
    assignments,
    groupMembers.map((m) => m.profile_id)
  )
    ? UNDECIDED_CHOICE
    : (storedValue ?? SKIP_CHOICE);
  const [choice, setChoice] = useState<string>(assignedChoice);
  const choiceRef = useRef(choice);
  choiceRef.current = choice;
  const selectedStudent = choice === UNDECIDED_CHOICE || choice === SKIP_CHOICE ? null : choice;

  useEffect(() => {
    setChoice(assignedChoice);
  }, [assignedChoice]);

  const handleAssign = useCallback(
    async (nextChoice: string) => {
      if (!review || nextChoice === UNDECIDED_CHOICE) return;
      const studentId = nextChoice === SKIP_CHOICE ? null : nextChoice;
      const previous = choiceRef.current;
      setChoice(nextChoice);
      choiceRef.current = nextChoice;

      const supabase = createClient();
      const { error } = await supabase.rpc("patch_submission_review_rubric_part_assignment", {
        p_submission_review_id: review.id,
        p_rubric_part_id: part.id,
        // null stores the key with a JSON null value, which is how Skip is recorded; the generated
        // Args type is non-null.
        p_student_profile_id: studentId as string
      });

      if (error) {
        setChoice(previous);
        choiceRef.current = previous;
        toaster.error({
          title: "Could not update rubric assignment",
          description: error.message
        });
      }
    },
    [review, part.id]
  );

  if (!canAssign) {
    if (!selectedStudent) return null;
    return (
      <Box w="100%" borderLeft="3px solid" borderColor="border.warning" pl={3}>
        <Box mb={1}>
          <Badge variant="outline">
            <PersonName uid={selectedStudent} />
          </Badge>
        </Box>
        <RubricPart part={part} assignmentId={assignmentId} classId={classId} currentRubricId={currentRubricId} />
      </Box>
    );
  }

  return (
    <Box w="100%">
      <HStack mb={2} gap={2} align="center">
        <Heading size="md">{part.name}</Heading>
        <Badge variant="secondary">Assign</Badge>
      </HStack>
      {part.description && <RubricDescription text={part.description} />}
      <Box my={2}>
        <NativeSelectRoot>
          <NativeSelectField
            aria-label={`Assign ${part.name} to student`}
            value={choice}
            onChange={(e) => handleAssign(e.target.value)}
          >
            <option value={UNDECIDED_CHOICE} disabled>
              Choose a student…
            </option>
            <option value={SKIP_CHOICE}>Skip (applies to no one)</option>
            {groupMembers.map((member) => (
              <GroupMemberSelectOption key={member.profile_id} profileId={member.profile_id} />
            ))}
          </NativeSelectField>
        </NativeSelectRoot>
      </Box>
      {selectedStudent && (
        <Box borderLeft="3px solid" borderColor="border.warning" pl={3}>
          <RubricPart part={part} assignmentId={assignmentId} classId={classId} currentRubricId={currentRubricId} />
        </Box>
      )}
    </Box>
  );
}

type RubricSidebarSegment =
  | { type: "individual_run"; parts: RubricPartType[] }
  | { type: "entire_group_run"; parts: RubricPartType[] }
  | { type: "single"; part: RubricPartType };

/**
 * When grading a group, consecutive `is_individual_grading` parts form one run (per-student columns).
 * `is_assign_to_student` parts and non-individual parts break the run so rubric order matches authoring:
 * e.g. individual A,B — assign X — individual C stays A,B then X then C, not one merged A,B,C block.
 */
function segmentRubricSidebarParts(parts: RubricPartType[], hasGroupMembers: boolean): RubricSidebarSegment[] {
  const qualifies = (p: RubricPartType) => Boolean(p.is_individual_grading && hasGroupMembers);
  const segments: RubricSidebarSegment[] = [];
  let currentIndividualRun: RubricPartType[] = [];

  const flushIndividualRun = () => {
    if (currentIndividualRun.length === 0) return;
    segments.push({ type: "individual_run", parts: currentIndividualRun });
    currentIndividualRun = [];
  };

  for (const part of parts) {
    if (part.is_assign_to_student) {
      flushIndividualRun();
      segments.push({ type: "single", part });
      continue;
    }
    if (qualifies(part)) {
      currentIndividualRun.push(part);
      continue;
    }
    flushIndividualRun();
    segments.push({ type: "single", part });
  }
  flushIndividualRun();
  return segments;
}

/**
 * When the rubric mixes individual-graded parts with shared parts, merge consecutive plain (full-group)
 * segments so we show one "Entire Group" banner for each contiguous block of shared criteria.
 */
function withEntireGroupRuns(segments: RubricSidebarSegment[], enabled: boolean): RubricSidebarSegment[] {
  if (!enabled) return segments;
  const out: RubricSidebarSegment[] = [];
  let buffer: RubricPartType[] = [];
  const flushBuffer = () => {
    if (buffer.length === 0) return;
    out.push({ type: "entire_group_run", parts: buffer });
    buffer = [];
  };
  for (const seg of segments) {
    if (seg.type === "individual_run") {
      flushBuffer();
      out.push(seg);
      continue;
    }
    if (seg.type === "entire_group_run") {
      flushBuffer();
      out.push(seg);
      continue;
    }
    if (seg.part.is_assign_to_student) {
      flushBuffer();
      out.push(seg);
    } else {
      buffer.push(seg.part);
    }
  }
  flushBuffer();
  return out;
}

function RubricGradingScopeBanner({ kicker, title }: { kicker: string; title: ReactNode }) {
  return (
    <Box
      position="sticky"
      top="3rem"
      zIndex={2}
      py={2}
      mb={2}
      ml={-3}
      pl={3}
      pr={2}
      bg="bg.muted"
      borderBottomWidth="1px"
      borderColor="border.emphasized"
      shadow="sm"
    >
      <Text
        fontSize="xs"
        fontWeight="semibold"
        color="text.muted"
        textTransform="uppercase"
        letterSpacing="wider"
        mb={1}
      >
        {kicker}
      </Text>
      <Heading size="md">{title}</Heading>
    </Box>
  );
}

function EntireGroupRubricBlock({
  parts,
  assignmentId,
  classId,
  currentRubricId
}: {
  parts: RubricPartType[];
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
}) {
  return (
    <Box
      w="100%"
      borderLeft="3px solid"
      borderColor="border.emphasized"
      pl={3}
      role="region"
      aria-label="Rubric criteria for the entire group"
    >
      <RubricGradingScopeBanner kicker="Applies to" title="Entire Group" />
      <VStack align="stretch" w="100%" gap={4}>
        {parts.map((part) => (
          <RubricPart
            key={part.id}
            part={part}
            assignmentId={assignmentId}
            classId={classId}
            currentRubricId={currentRubricId}
          />
        ))}
      </VStack>
    </Box>
  );
}

function IndividualGradingRunBlock({
  parts,
  groupMembers,
  assignmentId,
  classId,
  currentRubricId
}: {
  parts: RubricPartType[];
  groupMembers: { profile_id: string }[];
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
}) {
  const isGrader = useIsGraderOrInstructor();
  const { private_profile_id } = useClassProfiles();
  const visibleMembers = isGrader ? groupMembers : groupMembers.filter((m) => m.profile_id === private_profile_id);

  return (
    <Box w="100%">
      <HStack mb={2} gap={2} align="center" flexWrap="wrap">
        <Badge variant="secondary">Individual</Badge>
        <Text fontSize="sm" color="text.muted">
          Graded separately for each group member
        </Text>
      </HStack>
      <VStack align="stretch" w="100%" gap={5}>
        {visibleMembers.map((member) => (
          <IndividualGradingStudentBlock
            key={member.profile_id}
            memberProfileId={member.profile_id}
            parts={parts}
            assignmentId={assignmentId}
            classId={classId}
            currentRubricId={currentRubricId}
          />
        ))}
      </VStack>
    </Box>
  );
}

function IndividualGradingStudentBlock({
  memberProfileId,
  parts,
  assignmentId,
  classId,
  currentRubricId
}: {
  memberProfileId: string;
  parts: RubricPartType[];
  assignmentId?: number;
  classId?: number;
  currentRubricId?: number;
}) {
  const profile = useUserProfile(memberProfileId);
  return (
    <Box
      w="100%"
      borderLeft="3px solid"
      borderColor="border.info"
      pl={3}
      role="region"
      aria-label={`Individual grading for ${profile?.name ?? memberProfileId}`}
    >
      <RubricGradingScopeBanner kicker="Grading for" title={<PersonName uid={memberProfileId} />} />
      <VStack align="stretch" w="100%" gap={4}>
        {parts.map((part) => (
          <RubricPart
            key={part.id}
            part={part}
            assignmentId={assignmentId}
            classId={classId}
            currentRubricId={currentRubricId}
            targetStudentProfileId={memberProfileId}
          />
        ))}
      </VStack>
    </Box>
  );
}

/**
 * Warning banner + click-through unlock dialog shown to staff viewing a student's self-review
 * rubric (#1029). Keeps the self-review read-only by default so staff do not accidentally fill it
 * out while grading, while still permitting deliberate edits on a student's behalf.
 */
function StaffSelfReviewLockBanner({
  canUnlock,
  isLocked,
  onUnlock,
  onLock
}: {
  canUnlock: boolean;
  isLocked: boolean;
  onUnlock: () => void;
  onLock: () => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);

  if (isLocked) {
    return (
      <Box w="100%" mb={2}>
        <Alert status="warning" variant="subtle" borderRadius="md" title="Student self-review (read-only)">
          <VStack align="start" gap={2} w="100%">
            <Text fontSize="xs">
              This self-review is for the student to fill out. Editing is disabled by default to prevent accidental
              changes while grading.
            </Text>
            {canUnlock && (
              <Dialog.Root
                role="alertdialog"
                lazyMount
                unmountOnExit
                open={confirmOpen}
                onOpenChange={(details) => setConfirmOpen(details.open)}
              >
                <Dialog.Trigger asChild>
                  <Button size="xs" variant="outline" colorPalette="orange">
                    Unlock for editing
                  </Button>
                </Dialog.Trigger>
                <Portal>
                  <Dialog.Backdrop />
                  <Dialog.Positioner>
                    <Dialog.Content>
                      <Dialog.Header>
                        <Dialog.Title>Edit student&apos;s self-review?</Dialog.Title>
                      </Dialog.Header>
                      <Dialog.Body>
                        <Text fontSize="sm">
                          This is the student&apos;s self-review rubric, not the grading rubric. Self-reviews are
                          normally filled out by students. Continue only if you intend to enter or modify responses on
                          the student&apos;s behalf.
                        </Text>
                      </Dialog.Body>
                      <Dialog.Footer>
                        <HStack gap={2}>
                          <Button size="sm" variant="outline" onClick={() => setConfirmOpen(false)}>
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            colorPalette="orange"
                            onClick={() => {
                              setConfirmOpen(false);
                              onUnlock();
                            }}
                          >
                            Unlock self-review
                          </Button>
                        </HStack>
                      </Dialog.Footer>
                    </Dialog.Content>
                  </Dialog.Positioner>
                </Portal>
              </Dialog.Root>
            )}
          </VStack>
        </Alert>
      </Box>
    );
  }

  return (
    <Box w="100%" mb={2}>
      <Alert status="info" variant="subtle" borderRadius="md" title="Editing student self-review">
        <VStack align="start" gap={2} w="100%">
          <Text fontSize="xs">
            Editing is unlocked for this student&apos;s self-review. Changes will be saved directly to the
            student&apos;s self-review.
          </Text>
          <Button size="xs" variant="outline" onClick={onLock}>
            Lock self-review
          </Button>
        </VStack>
      </Alert>
    </Box>
  );
}

function StaffSelfReviewLockBannerForRubric({
  rubricId,
  reviewForThisRubric,
  isGroupSubmission,
  rubricParts,
  isLocked,
  onUnlock,
  onLock
}: {
  rubricId: number;
  reviewForThisRubric: SubmissionReview | undefined;
  isGroupSubmission: boolean;
  rubricParts: RubricPartType[] | undefined;
  isLocked: boolean;
  onUnlock: () => void;
  onLock: () => void;
}) {
  const isReadOnly = useIsReadOnly();
  const { private_profile_id, public_profile_id } = useClassProfiles();
  const { canGradeSubmissions, canReleaseGrades, isLockedByRelease } = useGradingPermissions();
  const writableReviewsForRubric = useWritableSubmissionReviews(rubricId);
  const allChecksForRubric = useRubricChecksByRubric(rubricId);
  const submissionComments = useSubmissionComments({});
  const submissionFileComments = useSubmissionFileComments({});
  const submissionArtifactComments = useSubmissionArtifactComments({});

  const isReviewWritableInToolbar = Boolean(
    reviewForThisRubric && writableReviewsForRubric?.some((r) => r.id === reviewForThisRubric.id)
  );
  const hasGlobalChecks = allChecksForRubric.some((c) => !c.is_annotation);
  const hasAssignToStudentPart = isGroupSubmission && Boolean(rubricParts?.some((p) => p.is_assign_to_student));
  const hasAuthoredCommentsOnReview = useMemo(() => {
    if (!reviewForThisRubric) return false;
    const isAuthorOnReview = (comment: { submission_review_id?: number | null; author?: string | null }) =>
      comment.submission_review_id === reviewForThisRubric.id &&
      Boolean(comment.author) &&
      (comment.author === private_profile_id || comment.author === public_profile_id);
    return (
      submissionComments.some(isAuthorOnReview) ||
      submissionFileComments.some(isAuthorOnReview) ||
      submissionArtifactComments.some(isAuthorOnReview)
    );
  }, [
    reviewForThisRubric,
    private_profile_id,
    public_profile_id,
    submissionComments,
    submissionFileComments,
    submissionArtifactComments
  ]);
  // Only offer "Unlock for editing" when the staff member actually has a write path to this
  // self-review: release_grades holders always have full write access, while grade_submissions-only
  // graders need an unreleased review with at least one writable surface (toolbar-writable review,
  // global check, assign-to-student part, or an existing comment they authored on this review).
  const canStaffUnlockSelfReview = Boolean(
    !isReadOnly &&
      reviewForThisRubric &&
      !isLockedByRelease(reviewForThisRubric.released) &&
      (canReleaseGrades ||
        (canGradeSubmissions &&
          (isReviewWritableInToolbar || hasGlobalChecks || hasAssignToStudentPart || hasAuthoredCommentsOnReview)))
  );

  return (
    <StaffSelfReviewLockBanner
      canUnlock={canStaffUnlockSelfReview}
      isLocked={isLocked}
      onUnlock={onUnlock}
      onLock={onLock}
    />
  );
}

export function RubricSidebar({ rubricId }: { rubricId: number }) {
  /*
  What this sidebar should show:
    - If we are an instructor, show all rubrics, with a focus on the grading rubric
    - If we are a grader, show the grading rubric, and if we have an assigned rubric, focus on that.
    - If we are a student and have an active (unsubmitted) assigned review, show that. If we have a graded review, show that ALSO
  */

  const activeReviewAssignmentId = useActiveReviewAssignmentId();
  const assignmentController = useAssignmentController();
  const activeAssignmentReview = useReviewAssignment(activeReviewAssignmentId);
  const reviewAssignmentRubricParts = useReviewAssignmentRubricParts(activeReviewAssignmentId);
  const rubric = useRubricById(rubricId);
  const isGrader = useIsGraderOrInstructor();
  const reviewForThisRubric = useSubmissionReviewForRubric(rubricId);
  const {
    isStaffOnSelfReview,
    isLocked: isSelfReviewLocked,
    unlock: unlockSelfReview,
    lock: lockSelfReview
  } = useStaffSelfReviewEditLock(rubricId);
  const viewOnly = !isGrader && !reviewForThisRubric;
  const rubricParts = useRubricParts(rubricId);
  const submission = useSubmissionMaybe();
  const isGroupSubmission = Boolean(submission?.assignment_group_id);
  const { assignmentGroupsWithMembers } = useCourseController();
  const assignmentGroupsTableReady = useIsTableControllerReady(assignmentGroupsWithMembers);
  const assignmentGroupWithMembers = useAssignmentGroupWithMembers({
    assignment_group_id: submission?.assignment_group_id
  });
  // Stable order — assignment_groups_members arrives via realtime in a
  // non-deterministic order across test runs, which would scramble the
  // per-student IndividualGradingStudentBlock rendering in screenshots. Sort
  // by member.id so the order is consistent within a session, and we'll let
  // each child render its own name.
  const currentGroupMembers: { profile_id: string }[] = [
    ...(assignmentGroupWithMembers?.assignment_groups_members ?? [])
  ].sort((a, b) => a.id - b.id);
  // An archived group has no membership rows; its snapshot says whose per-student marks these are.
  const archivedGroupId = assignmentGroupWithMembers?.archived_at != null ? assignmentGroupWithMembers.id : undefined;
  const archivedGroupIds = useMemo(
    () => (isGrader && archivedGroupId !== undefined ? [archivedGroupId] : []),
    [isGrader, archivedGroupId]
  );
  const { formerMembersByGroupId, loaded: formerMembersLoaded } = useFormerGroupMembers(archivedGroupIds);
  const resolvedGroupMembers =
    archivedGroupId !== undefined
      ? (formerMembersByGroupId.get(archivedGroupId) ?? []).map((m) => ({ profile_id: m.id }))
      : currentGroupMembers;
  const hasGroupMembers = isGroupSubmission && resolvedGroupMembers.length > 0;
  /** False only while we might still be loading the group row; avoid treating [] as "no group" during fetch. */
  const groupMembersContextReady = !isGroupSubmission || (assignmentGroupsTableReady && formerMembersLoaded);

  if (!rubric) {
    return (
      <Box p={2} maxW="lg" key="no-rubric-sidebar">
        <Text>No rubric information available.</Text>
      </Box>
    );
  }

  // Determine which parts to display
  let partsToDisplay: RubricPartType[] = [];
  if (
    activeAssignmentReview &&
    activeAssignmentReview.rubric_id === rubricId &&
    reviewAssignmentRubricParts?.length > 0
  ) {
    partsToDisplay =
      rubricParts
        ?.filter((part) => reviewAssignmentRubricParts.some((linkedPart) => linkedPart.rubric_part_id === part.id))
        .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0)) || [];
  } else {
    partsToDisplay = rubricParts ? [...rubricParts].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0)) : [];
  }

  if (partsToDisplay.length === 0) {
    return (
      <Box borderLeftWidth="1px" borderColor="border.emphasized" p={2} ml={0} key="empty-parts-sidebar">
        <VStack align="start" w="100%">
          <Heading size="xl">Grading Rubric</Heading>
          <Text fontSize="lg" fontWeight="semibold">
            {rubric.name}
          </Text>
          {isStaffOnSelfReview && submission && (
            <StaffSelfReviewLockBannerForRubric
              rubricId={rubricId}
              reviewForThisRubric={reviewForThisRubric}
              isGroupSubmission={isGroupSubmission}
              rubricParts={rubricParts}
              isLocked={isSelfReviewLocked}
              onUnlock={unlockSelfReview}
              onLock={lockSelfReview}
            />
          )}
          <RubricDescription text={rubric.description} />
          <Text mt={2}>This rubric is empty.</Text>
        </VStack>
      </Box>
    );
  }

  return (
    <Box p={0} ml={0}>
      <VStack align="start" w="100%">
        <Text fontSize="lg" fontWeight="semibold">
          {rubric.name}
        </Text>
        {isStaffOnSelfReview && submission && (
          <StaffSelfReviewLockBannerForRubric
            rubricId={rubricId}
            reviewForThisRubric={reviewForThisRubric}
            isGroupSubmission={isGroupSubmission}
            rubricParts={rubricParts}
            isLocked={isSelfReviewLocked}
            onUnlock={unlockSelfReview}
            onLock={lockSelfReview}
          />
        )}
        {viewOnly && (
          <Text fontSize="sm" color="text.muted" mb={2}>
            This rubric is informational only. Your submission has not been graded yet. Once it is graded, you will see
            how this rubric was applied to grade your submission.
          </Text>
        )}
        {activeAssignmentReview && (
          <Box fontSize="sm" color="text.muted" mb={2}>
            {activeAssignmentReview.due_date && (
              <Text>
                Due: <TimeZoneAwareDate date={activeAssignmentReview.due_date} format="full" />
              </Text>
            )}
            {activeAssignmentReview.release_date && (
              <Text>
                Grades Release: <TimeZoneAwareDate date={activeAssignmentReview.release_date} format="full" />
              </Text>
            )}
          </Box>
        )}
        {!groupMembersContextReady ? (
          <Skeleton height="220px" width="100%" mt={2} aria-label="Loading group roster for rubric" />
        ) : (
          withEntireGroupRuns(
            segmentRubricSidebarParts(partsToDisplay, hasGroupMembers),
            hasGroupMembers && partsToDisplay.some((p) => p.is_individual_grading)
          ).map((segment) => {
            if (segment.type === "individual_run") {
              return (
                <IndividualGradingRunBlock
                  key={segment.parts.map((p) => p.id).join("-")}
                  parts={segment.parts}
                  groupMembers={resolvedGroupMembers}
                  assignmentId={assignmentController.assignment.id}
                  classId={assignmentController.assignment.class_id}
                  currentRubricId={rubric?.id}
                />
              );
            }
            if (segment.type === "entire_group_run") {
              return (
                <EntireGroupRubricBlock
                  key={segment.parts.map((p) => p.id).join("-")}
                  parts={segment.parts}
                  assignmentId={assignmentController.assignment.id}
                  classId={assignmentController.assignment.class_id}
                  currentRubricId={rubric?.id}
                />
              );
            }
            const part = segment.part;
            // groupMembersContextReady is true in this branch. An empty group still gets the
            // selector: completion needs a decision, and Skip is the one available.
            if (
              showAssignToStudentSelector({ part, isGroupSubmission, groupMembersLoaded: groupMembersContextReady })
            ) {
              return (
                <AssignToStudentPart
                  key={part.name + "-" + part.id}
                  part={part}
                  groupMembers={resolvedGroupMembers}
                  assignmentId={assignmentController.assignment.id}
                  classId={assignmentController.assignment.class_id}
                  currentRubricId={rubric?.id}
                />
              );
            }
            return (
              <RubricPart
                key={part.name + "-" + part.id}
                part={part}
                assignmentId={assignmentController.assignment.id}
                classId={assignmentController.assignment.class_id}
                currentRubricId={rubric?.id}
              />
            );
          })
        )}
      </VStack>
    </Box>
  );
}
