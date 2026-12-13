/** A submission tab the bare submission URL can open on. */
export type SubmissionLandingTab = "grade" | "results" | "files";

/**
 * The tab a submission's bare URL opens on.
 *
 * Students land on Grade only when the grading review is released, because the Grade tab shows the
 * grading review and nothing else. Feedback that is only released comments on another review (a
 * code walk) lands on Files, which shows line comments and, in the rubric sidebar, the review's
 * other comments. Staff, and students without feedback, land on autograder output if there is
 * any, else Files. No-submission assignments have no files or autograder output, so always Grade.
 */
export function submissionLandingTab({
  isStaff,
  isNoSubmissionAssignment,
  gradingReleased,
  hasReleasedFeedback,
  hasGraderOutput
}: {
  isStaff: boolean;
  isNoSubmissionAssignment: boolean;
  /** The viewed submission's grading review is released to the student. */
  gradingReleased: boolean;
  /** The viewed submission has any released feedback, including comments on non-grading reviews. */
  hasReleasedFeedback: boolean;
  hasGraderOutput: boolean;
}): SubmissionLandingTab {
  if (isNoSubmissionAssignment) return "grade";
  if (!isStaff && gradingReleased) return "grade";
  if (!isStaff && hasReleasedFeedback) return "files";
  return hasGraderOutput ? "results" : "files";
}

const SUBMISSION_INDEX_PATH = /\/submissions\/\d+\/?$/;

/** True for a submission's bare URL, the route whose landing redirect picks the tab. */
export function isSubmissionIndexPath(pathname: string): boolean {
  return SUBMISSION_INDEX_PATH.test(pathname);
}

/**
 * Whether a click starts a navigation that replaces the current page and so should cancel the
 * pending landing redirect. Clicks that leave this tab where it is do not count: a link opened in
 * another tab or window (modifier keys, middle click, `target`), a download, a click a handler
 * already cancelled, or a link to another origin. A link back to this submission's bare URL
 * restarts the same landing rather than overriding it, so it does not count either. A link to a
 * different submission's bare URL does count: that destination runs its own landing redirect, and
 * this one must not override the user's choice if its lookup finishes while the navigation is pending.
 */
export function clickReplacesLanding(
  event: Pick<MouseEvent, "defaultPrevented" | "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "target">,
  location: { href: string; origin: string },
  currentPathname: string
): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!anchor) return false;
  const target = anchor.getAttribute("target");
  if (target && target !== "_self") return false;
  if (anchor.hasAttribute("download")) return false;
  let url: URL;
  try {
    url = new URL(anchor.getAttribute("href") ?? "", location.href);
  } catch {
    return false;
  }
  if (url.origin !== location.origin) return false;
  return !(isSubmissionIndexPath(url.pathname) && trimSlash(url.pathname) === trimSlash(currentPathname));
}

function trimSlash(pathname: string): string {
  return pathname.replace(/\/+$/, "");
}
