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
 * grading layout, and keeps the current query string (`review_assignment_id`, `file_id`, ...) so
 * `useSubmissionReview` does not switch reviews and `router.replace` the URL without the hash.
 * From anywhere else it falls back to {@link regradeRequestFilesHref}.
 *
 * No-submission assignments have no Files tab: the layout renders the rubric (which holds the
 * anchor) on every sub-route except Survey, and the student route redirects everything else to
 * `/grade`. There the link stays on the current page, or goes to `/grade` from Survey.
 */
export function regradeRequestHrefFromSubmissionView(
  currentPathname: string | null | undefined,
  target: Parameters<typeof regradeRequestFilesHref>[0],
  {
    searchParams,
    isNoSubmissionAssignment = false
  }: {
    searchParams?: URLSearchParams | { toString(): string } | null;
    isNoSubmissionAssignment?: boolean;
  } = {}
): string {
  const submissionRoot = currentPathname?.match(
    new RegExp(`^(/course/[^/]+/.*?/submissions/${target.submissionId})(?:/([^/?#]+))?(?:[/?#]|$)`)
  );
  if (!submissionRoot) {
    return regradeRequestFilesHref(target);
  }
  const [, root, currentSubPage] = submissionRoot;
  let subPage = "files";
  if (isNoSubmissionAssignment) {
    // The staff grading route has no /grade page; every one of its sub-routes renders the rubric.
    const isStaffGradeRoute = /^\/course\/[^/]+\/grade\//.test(root);
    if (currentSubPage && currentSubPage !== "survey") subPage = currentSubPage;
    else subPage = isStaffGradeRoute ? "files" : "grade";
  }
  const query = searchParams?.toString() ?? "";
  return `${root}/${subPage}${query ? `?${query}` : ""}#${regradeRequestAnchorId(target.regradeRequestId)}`;
}
