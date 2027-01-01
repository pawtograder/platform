import { toaster } from "@/components/ui/toaster";
import * as Sentry from "@sentry/nextjs";

type GroupsController = { assignmentGroupsWithMembers: { refetchAllAfterWrite(): Promise<unknown> } };

/**
 * Reload the course's groups after Publish Changes or Copy Groups, whether or not the write
 * succeeded. A failed reload gets its own warning, separate from the write's result. `saved` says
 * whether the whole write succeeded; only then does the warning say the changes were saved.
 *
 * `pageIsOpen` says whether Manage Groups is still on screen. A write can outlast the page: once
 * the user has moved on, or left the course and so closed the controller, a failed reload is
 * neither shown nor reported, so no warning appears on whatever page they are on now.
 *
 * Not refetchAll(): it refuses a second call within 3 s and can return a fetch that read before
 * the write committed, which left moved students in their old group (#1279). Only the groups are
 * reloaded: the page reads membership from them, not from the members embedded in
 * userRolesWithProfiles. `refreshTransitions` reloads the splits, merges and repository copies along
 * with them, on a page that shows those (#1278).
 */
export async function refreshGroupsAfterWrite(
  courseController: GroupsController,
  saved: boolean,
  pageIsOpen: () => boolean,
  refreshTransitions?: () => Promise<unknown>
) {
  try {
    await Promise.all([courseController.assignmentGroupsWithMembers.refetchAllAfterWrite(), refreshTransitions?.()]);
  } catch (error) {
    if (!pageIsOpen()) return;
    Sentry.captureException(error);
    toaster.create({
      title: "Groups may be out of date",
      description: saved
        ? "Your changes were saved, but this page could not reload the groups. Reload the page to see the current groups."
        : "This page could not reload the groups. Reload the page to see the current groups.",
      type: "warning"
    });
  }
}
