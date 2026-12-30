import { useRubricCheck } from "@/hooks/useAssignment";
import { useSubmissionArtifactComment, useSubmissionComment, useSubmissionFileComment } from "@/hooks/useSubmission";
import type { RegradeRequest } from "@/utils/supabase/DatabaseTypes";

/** Returns the backing grading comment for a regrade request, including soft-deleted rows. */
export function useRegradeRequestBackingComment(request: RegradeRequest | null | undefined) {
  const fileComment = useSubmissionFileComment(request?.submission_file_comment_id ?? null);
  const submissionComment = useSubmissionComment(request?.submission_comment_id ?? null);
  const artifactComment = useSubmissionArtifactComment(request?.submission_artifact_comment_id ?? null);
  const matchingFileComment =
    request?.submission_file_comment_id != null && fileComment?.id === request.submission_file_comment_id
      ? fileComment
      : undefined;
  const matchingSubmissionComment =
    request?.submission_comment_id != null && submissionComment?.id === request.submission_comment_id
      ? submissionComment
      : undefined;
  const matchingArtifactComment =
    request?.submission_artifact_comment_id != null && artifactComment?.id === request.submission_artifact_comment_id
      ? artifactComment
      : undefined;
  return matchingFileComment ?? matchingSubmissionComment ?? matchingArtifactComment;
}

/**
 * Resolves the rubric check ID for a regrade request, falling back to its backing grading comment
 * when `request.rubric_check_id` is null (comment-backed requests store the comment ID rather than
 * copying `rubric_check_id`).
 */
export function useRegradeRequestRubricCheckId(request: RegradeRequest | null | undefined): number | null {
  const backingComment = useRegradeRequestBackingComment(request);
  return request?.rubric_check_id ?? backingComment?.rubric_check_id ?? null;
}

/** Resolves the rubric check for a regrade request via `request.rubric_check_id` or its backing comment. */
export function useRegradeRequestRubricCheck(request: RegradeRequest | null | undefined) {
  const checkId = useRegradeRequestRubricCheckId(request);
  return useRubricCheck(checkId);
}

/**
 * True when the request no longer has a live rubric-sidebar anchor (the backing
 * comment or target rubric check was deleted, or is otherwise unavailable). These
 * requests must render their full thread in SubmissionRegradeRequestsPanel instead.
 */
export function useIsOrphanedRegradeRequest(request: RegradeRequest | null | undefined): boolean {
  const backingComment = useRegradeRequestBackingComment(request);

  if (!request) {
    return false;
  }

  if (request.resolution_reason === "comment_deleted" || request.resolution_reason === "rubric_check_deleted") {
    return true;
  }

  const hasCommentRef =
    request.submission_file_comment_id != null ||
    request.submission_comment_id != null ||
    request.submission_artifact_comment_id != null;

  if (!hasCommentRef) {
    return request.rubric_check_id == null;
  }

  return !backingComment || backingComment.deleted_at != null;
}

export function useRegradeRequestCheckName(request: RegradeRequest): string {
  const rubricCheck = useRegradeRequestRubricCheck(request);
  if (rubricCheck?.name) {
    return rubricCheck.name;
  }
  if (request.resolution_reason === "rubric_check_deleted") {
    return "Removed rubric check";
  }
  return "General";
}
