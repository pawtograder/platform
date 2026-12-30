const REGRADE_REQUEST_HASH_RE = /^#regrade-request-(\d+)$/;

/**
 * DOM id that the rubric sidebar (and the orphaned-request panel) put on a regrade request.
 * Deep links target it with `#regrade-request-<id>`.
 */
export function regradeRequestAnchorId(regradeRequestId: number): string {
  return `regrade-request-${regradeRequestId}`;
}

/**
 * Extracts the regrade request ID from a `#regrade-request-<id>` URL hash, or returns null.
 */
export function parseRegradeRequestIdFromHash(hash: string | null | undefined): number | null {
  if (!hash) return null;
  const match = hash.match(REGRADE_REQUEST_HASH_RE);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Link from inside a submission view to one of its regrade requests. Stays in the route tree the
 * viewer is already in, so staff on `/course/.../grade/assignments/.../submissions/<id>` keep the
 * grading layout, and keeps the current query string (`review_assignment_id`, `file_id`, ...) so
 * `useSubmissionReview` does not switch reviews and `router.replace` the URL without the hash.
 * From anywhere else it falls back to {@link regradeRequestFilesHref}.
 *
 * The rubric sidebar, which holds the anchor, renders beside every tab except Grade, so on Results,
 * Checks, Files and the rest the link is an in-page anchor and the tab keeps its state. From Grade
 * or the bare submission root it goes to Files.
 *
 * No-submission assignments render the rubric on every sub-route (standalone on `/grade` and the
 * others, beside the survey on `/survey`), so from any sub-page the link stays on the current page.
 * From the bare submission root it goes to `/grade` (or `/files` on the staff grading route, which
 * has no `/grade` page).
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
  const escapedSubmissionId = escapeRegExp(String(target.submissionId));
  const submissionRoot = currentPathname?.match(
    new RegExp(`^(/course/[^/]+/.*?/submissions/${escapedSubmissionId})(?:/([^/?#]+))?(?:[/?#]|$)`)
  );
  if (!submissionRoot) {
    return regradeRequestFilesHref(target);
  }
  const [, root, currentSubPage] = submissionRoot;
  const subPageWithoutRubric = isNoSubmissionAssignment ? null : "grade";
  let subPage: string;
  if (currentSubPage && currentSubPage !== subPageWithoutRubric) {
    subPage = currentSubPage;
  } else if (isNoSubmissionAssignment) {
    // The staff grading route has no /grade page; every one of its sub-routes renders the rubric.
    const isStaffGradeRoute = /^\/course\/[^/]+\/grade\//.test(root);
    subPage = isStaffGradeRoute ? "files" : "grade";
  } else {
    subPage = "files";
  }
  const query = searchParams?.toString() ?? "";
  return `${root}/${subPage}${query ? `?${query}` : ""}#${regradeRequestAnchorId(target.regradeRequestId)}`;
}

/**
 * True when the active review assignment hides the request's rubric check. An assignment limited to
 * some rubric parts shows only those parts of its rubric, so a link that keeps its
 * `review_assignment_id` would land on a page without the anchor.
 */
export function isRegradeRequestOutsideReviewAssignment({
  reviewAssignmentRubricId,
  assignedRubricPartIds,
  checkRubricId,
  checkRubricPartId
}: {
  /** Rubric of the active review assignment; undefined when none is active. */
  reviewAssignmentRubricId: number | null | undefined;
  /** Parts the assignment is limited to; empty when it covers the whole rubric. */
  assignedRubricPartIds: readonly number[];
  checkRubricId: number | null | undefined;
  checkRubricPartId: number | null | undefined;
}): boolean {
  if (reviewAssignmentRubricId == null || assignedRubricPartIds.length === 0) return false;
  // Unknown check or criteria (still loading, or no check): keep the assignment.
  if (checkRubricId == null || checkRubricPartId == null) return false;
  // Other rubrics render in full alongside the assigned one.
  if (checkRubricId !== reviewAssignmentRubricId) return false;
  return !assignedRubricPartIds.includes(checkRubricPartId);
}
