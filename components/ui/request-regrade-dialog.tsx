import {
  DialogActionTrigger,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle,
  DialogTrigger
} from "@/components/ui/dialog";
import { useAssignmentData, useRubricCheck, useRubricCriteria } from "@/hooks/useAssignment";
import { useIsSubmissionGroupArchived } from "@/hooks/useArchivedAssignmentGroups";
import { useClassProfiles, useIsReadOnly } from "@/hooks/useClassProfiles";
import { useSubmission, useSubmissionController } from "@/hooks/useSubmission";
import { SubmissionArtifactComment, SubmissionComments, SubmissionFileComment } from "@/utils/supabase/DatabaseTypes";
import { Box, Button, Text, VStack } from "@chakra-ui/react";
import { useCreate } from "@refinedev/core";
import { useCallback, useMemo, useState } from "react";
import { getStudentFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { toaster } from "./toaster";
import { Alert } from "@/components/ui/alert";
import { format, formatDistanceToNow } from "date-fns";

export default function RequestRegradeDialog({
  comment,
  compact = false
}: {
  comment: SubmissionFileComment | SubmissionComments | SubmissionArtifactComment;
  /** Render a low-emphasis trigger (small ghost link) instead of the full-width button. */
  compact?: boolean;
}) {
  const [isRegradeDialogOpen, setIsRegradeDialogOpen] = useState(false);
  const submission = useSubmission();
  const submissionController = useSubmissionController();
  const { private_profile_id } = useClassProfiles();
  const isReadOnly = useIsReadOnly();
  const isGroupArchived = useIsSubmissionGroupArchived();
  const assignment = useAssignmentData();

  const isGroupSubmission = submission.assignment_group_id !== null;
  const rubricCheck = useRubricCheck(comment?.rubric_check_id);
  const rubricCriteria = useRubricCriteria(rubricCheck?.rubric_criteria_id);
  const { mutateAsync: createRegradeRequest } = useCreate({
    resource: "rpc/create_regrade_request"
  });

  // Calculate regrade deadline status
  const regradeDeadlineInfo = useMemo(() => {
    const regradeDeadline = assignment.regrade_deadline;

    // If no deadline is set, regrades are always allowed
    if (!regradeDeadline) {
      return { hasDeadline: false, isPastDeadline: false, deadline: null };
    }

    const deadline = new Date(regradeDeadline);
    const now = new Date();
    const isPastDeadline = now > deadline;

    return { hasDeadline: true, isPastDeadline, deadline };
  }, [assignment.regrade_deadline]);
  const handleConfirmCreateRegradeRequest = useCallback(async () => {
    try {
      if ("submission_file_id" in comment) {
        await createRegradeRequest({
          values: {
            private_profile_id: private_profile_id,
            submission_file_comment_id: comment.id
          }
        });
        await submissionController.submission_file_comments.invalidate(comment.id);
      } else if ("submission_id" in comment && "artifact_id" in comment) {
        await createRegradeRequest({
          values: {
            private_profile_id: private_profile_id,
            submission_artifact_comment_id: comment.id
          }
        });
        await submissionController.submission_artifact_comments.invalidate(comment.id);
      } else if ("submission_id" in comment && !("artifact_id" in comment) && !("submission_file_id" in comment)) {
        await createRegradeRequest({
          values: {
            private_profile_id: private_profile_id,
            submission_comment_id: comment.id
          }
        });
        await submissionController.submission_comments.invalidate(comment.id);
      } else {
        throw new Error("Unknown comment type for regrade request");
      }

      // Close dialog and show inline form
      setIsRegradeDialogOpen(false);

      toaster.success({
        title: "Regrade Request Created",
        description: "Now explain your reasoning in the comment below."
      });
    } catch (error) {
      toaster.error({
        title: "Error Creating Regrade Request",
        description: getStudentFacingErrorMessage(error)
      });
    }
  }, [comment, private_profile_id, createRegradeRequest, submissionController]);

  const pointsText = rubricCriteria?.is_additive ? `+${comment?.points}` : `-${comment?.points}`;

  // Read-only: an instructor viewing as a student cannot open regrade requests, and nobody can on an
  // archived group's submission.
  if (isReadOnly || isGroupArchived) {
    return null;
  }

  // If deadline has passed, show a disabled button with explanation
  if (regradeDeadlineInfo.isPastDeadline && regradeDeadlineInfo.deadline) {
    if (compact) {
      return (
        <Text fontSize="xs" color="fg.subtle" title="Regrade deadline has passed">
          Regrade deadline passed
        </Text>
      );
    }
    return (
      <Box pl={2} pb={2} w="100%">
        <Button size="sm" colorPalette="gray" variant="outline" w="100%" disabled title="Regrade deadline has passed">
          Regrade deadline passed
        </Button>
        <Text fontSize="xs" color="fg.muted" mt={1}>
          The deadline was {format(regradeDeadlineInfo.deadline, "MMM d, yyyy 'at' h:mm a")}
        </Text>
      </Box>
    );
  }

  return (
    <Box pl={compact ? 0 : 2} pb={compact ? 0 : 2} w={compact ? "auto" : "100%"}>
      <DialogRoot open={isRegradeDialogOpen} onOpenChange={(e) => setIsRegradeDialogOpen(e.open)}>
        <DialogTrigger asChild>
          {compact ? (
            <Button size="xs" variant="ghost" colorPalette="gray" color="fg.muted" px={1} h="auto" py={0.5}>
              Request regrade
            </Button>
          ) : (
            <Button size="sm" colorPalette="orange" variant="outline" w="100%">
              Request regrade for this check
            </Button>
          )}
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Request a Regrade</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <VStack gap={4} align="start">
              <Text>
                You are about to request a regrade for this comment that affected your score by{" "}
                <strong>{pointsText} points</strong>.
              </Text>

              {regradeDeadlineInfo.hasDeadline && regradeDeadlineInfo.deadline && (
                <Alert status="warning" title="Regrade Request Deadline">
                  Regrade requests must be submitted by{" "}
                  <strong>{format(regradeDeadlineInfo.deadline, "MMM d, yyyy 'at' h:mm a")}</strong> (
                  {formatDistanceToNow(regradeDeadlineInfo.deadline, { addSuffix: true })}).
                </Alert>
              )}

              {isGroupSubmission && (
                <Box bg="bg.info" p={3} borderRadius="md" w="100%">
                  <Text fontWeight="semibold" mb={2}>
                    📝 Group Submission
                  </Text>
                  <VStack gap={1} align="start">
                    <Text fontSize="sm">
                      • This regrade request will apply to <strong>all group members</strong>
                    </Text>
                    <Text fontSize="sm">• All group members will be able to see this request and any responses</Text>
                    <Text fontSize="sm">• If the grade is changed, it will affect the entire group&apos;s score</Text>
                  </VStack>
                </Box>
              )}

              <Text>
                <strong>What happens next:</strong>
              </Text>
              <VStack gap={2} align="start" pl={4}>
                <Text>• You&apos;ll explain your reasoning in a comment below</Text>
                <Text>• Your request will be reviewed by the original grader</Text>
                <Text>• You&apos;ll receive a notification when the grader responds</Text>
                <Text>• If you disagree with the response, you can escalate to an instructor</Text>
                <Text>• The instructor&apos;s decision will be final</Text>
              </VStack>
              <Text color="fg.muted" fontSize="sm">
                <strong>Note:</strong> Regrade requests should only be submitted if you believe there was an error in
                grading. Please make sure you understand the rubric criteria before submitting.
              </Text>
            </VStack>
          </DialogBody>
          <DialogFooter>
            <DialogActionTrigger asChild>
              <Button variant="outline">Cancel</Button>
            </DialogActionTrigger>
            <Button colorPalette="orange" onClick={handleConfirmCreateRegradeRequest}>
              Draft Regrade Request
            </Button>
          </DialogFooter>
        </DialogContent>
      </DialogRoot>
    </Box>
  );
}
