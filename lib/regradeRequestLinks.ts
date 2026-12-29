/**
 * DOM id that the rubric sidebar (and the orphaned-request panel) put on a regrade request.
 * Deep links target it with `#regrade-request-<id>`.
 */
export function regradeRequestAnchorId(regradeRequestId: number): string {
  return `regrade-request-${regradeRequestId}`;
}

/**
 * Deep link to a regrade request. The anchor only exists on the submission's Files tab, which is
 * the tab that renders the rubric sidebar. The Grade tab does not render it, and the submission
 * index route redirects with `router.replace`, which drops the hash.
 */
export function regradeRequestFilesHref({
  courseId,
  assignmentId,
  submissionId,
  regradeRequestId
}: {
  courseId: number | string;
  assignmentId: number | string;
  submissionId: number | string;
  regradeRequestId: number;
}): string {
  return `/course/${courseId}/assignments/${assignmentId}/submissions/${submissionId}/files#${regradeRequestAnchorId(regradeRequestId)}`;
}

/**
 * Link from inside a submission view to one of its regrade requests. Stays in the route tree the
 * viewer is already in, so staff on `/course/.../grade/assignments/.../submissions/<id>` keep the
 * grading layout; from anywhere else it falls back to {@link regradeRequestFilesHref}.
 */
export function regradeRequestHrefFromSubmissionView(
  currentPathname: string | null | undefined,
  target: Parameters<typeof regradeRequestFilesHref>[0]
): string {
  const submissionRoot = currentPathname?.match(
    new RegExp(`^(/course/[^/]+/.*?/submissions/${target.submissionId})(?:/|$)`)
  );
  if (submissionRoot) {
    return `${submissionRoot[1]}/files#${regradeRequestAnchorId(target.regradeRequestId)}`;
  }
  return regradeRequestFilesHref(target);
}
