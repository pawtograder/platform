import { useGraderPseudonymousMode } from "@/hooks/useAssignment";
import { useClassProfiles, useIsGraderOrInstructor, useIsReadOnly } from "@/hooks/useClassProfiles";
import { useGradingPermissions } from "@/hooks/useGradingPermissions";
import { useSubmissionController, useSubmissionReviewOrGradingReview } from "@/hooks/useSubmission";
import { useStaffSelfReviewEditLock } from "@/hooks/useSubmissionReview";
import {
  SubmissionFile,
  SubmissionFileComment,
  SubmissionWithGraderResultsAndFiles
} from "@/utils/supabase/DatabaseTypes";
import { getStudentFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { Box, Skeleton } from "@chakra-ui/react";
import { useCallback, useState } from "react";
import { Checkbox } from "./checkbox";
import MessageInput from "./message-input";
import { toaster } from "./toaster";

export default function LineCommentForm({
  lineNumber,
  submission,
  file,
  submissionReviewId,
  rubricCheckId,
  defaultText,
  defaultEventuallyVisible,
  defaultPoints,
  onCancel,
  onSubmitted
}: {
  lineNumber: number;
  submission: SubmissionWithGraderResultsAndFiles;
  file: SubmissionFile;
  submissionReviewId?: number;
  rubricCheckId?: number;
  defaultText?: string;
  defaultEventuallyVisible?: boolean;
  defaultPoints?: number;
  onCancel?: () => void;
  onSubmitted?: (comment: SubmissionFileComment) => void;
}) {
  const [isLoading, setIsLoading] = useState(false);
  const submissionController = useSubmissionController();
  const { private_profile_id, public_profile_id } = useClassProfiles();
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const { isLockedByRelease } = useGradingPermissions();
  const isReadOnly = useIsReadOnly();
  const graderPseudonymousMode = useGraderPseudonymousMode();
  // Use public profile (pseudonym) when grader pseudonymous mode is enabled and user is staff
  const authorProfileId = isGraderOrInstructor && graderPseudonymousMode ? public_profile_id : private_profile_id;
  const [eventuallyVisible, setEventuallyVisible] = useState(defaultEventuallyVisible ?? true);

  const fetchedSubmissionReview = useSubmissionReviewOrGradingReview(submissionReviewId);
  const { isLocked: isLockedByStaffSelfReviewGuard } = useStaffSelfReviewEditLock(fetchedSubmissionReview?.rubric_id);
  const isLoadingReviewDetails = submissionReviewId !== undefined && fetchedSubmissionReview === undefined;

  const postComment = useCallback(
    async (message: string) => {
      if (isLockedByStaffSelfReviewGuard) {
        return;
      }
      if (!message && !rubricCheckId) {
        toaster.error({
          title: "Error posting comment",
          description: "Comment cannot be empty."
        });
        return;
      }
      if (submissionReviewId && !fetchedSubmissionReview && isLoadingReviewDetails) {
        toaster.error({ title: "Error posting comment", description: "Review context not fully loaded." });
        return;
      }

      const values: Partial<SubmissionFileComment> = {
        submission_id: submission.id,
        submission_file_id: file.id,
        class_id: file.class_id!,
        author: authorProfileId!,
        line: lineNumber,
        comment: message,
        submission_review_id: submissionReviewId,
        rubric_check_id: rubricCheckId ?? null,
        points: defaultPoints ?? null,
        released: fetchedSubmissionReview?.released ?? true,
        eventually_visible: isGraderOrInstructor ? eventuallyVisible : true
      };
      try {
        setIsLoading(true);
        const created = await submissionController.submission_file_comments.create(
          values as Omit<
            SubmissionFileComment,
            "id" | "created_at" | "updated_at" | "deleted_at" | "edited_at" | "edited_by"
          >
        );

        if (onSubmitted) onSubmitted(created as SubmissionFileComment);
        if (onCancel) onCancel();
        toaster.success({ title: "Comment posted" });
      } catch (err) {
        toaster.error({
          title: "Error posting comment",
          description: getStudentFacingErrorMessage(err, {
            releasedReviewGraderBlocked: isLockedByRelease(fetchedSubmissionReview?.released)
          })
        });
      } finally {
        setIsLoading(false);
      }
    },
    [
      submission,
      file,
      lineNumber,
      submissionController,
      authorProfileId,
      submissionReviewId,
      fetchedSubmissionReview,
      isLoadingReviewDetails,
      eventuallyVisible,
      rubricCheckId,
      defaultPoints,
      isLockedByStaffSelfReviewGuard,
      isGraderOrInstructor,
      isLockedByRelease,
      onSubmitted,
      onCancel
    ]
  );

  if (!submissionReviewId) {
    return <Skeleton height="100px" width="100%" />;
  }

  // Read-only: an instructor viewing as a student cannot post comments.
  if (isReadOnly || isLockedByStaffSelfReviewGuard) {
    return null;
  }

  // Staff without release_grades can't comment on a released review (#1010).
  if (isLockedByRelease(fetchedSubmissionReview?.released)) {
    return null;
  }

  return (
    <Box>
      <MessageInput
        defaultValue={defaultText ?? ""}
        placeholder={rubricCheckId ? "Add an optional comment for this check..." : "Add a comment..."}
        className="w-full p-2 border rounded"
        defaultSingleLine={true}
        sendMessage={postComment}
        sendButtonText="Save"
        enableAnonymousModeToggle={false}
        enableFilePicker={false}
        enableGiphyPicker={false}
        enableEmojiPicker={true}
        allowEmptyMessage={!!rubricCheckId}
        onClose={onCancel}
      />
      {isGraderOrInstructor && (
        <Box mt={2} onClick={(e) => e.stopPropagation()}>
          <Checkbox
            checked={eventuallyVisible}
            onCheckedChange={(details) => setEventuallyVisible(details.checked === true)}
            size="sm"
            disabled={isLoading || (!!submissionReviewId && isLoadingReviewDetails)}
          >
            Visible to student when submission is released
          </Checkbox>
        </Box>
      )}
    </Box>
  );
}
