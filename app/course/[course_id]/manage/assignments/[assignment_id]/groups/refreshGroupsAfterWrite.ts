import { toaster } from "@/components/ui/toaster";
import * as Sentry from "@sentry/nextjs";

type GroupsController = { assignmentGroupsWithMembers: { refetchAllAfterWrite(): Promise<unknown> } };

/**
 * Reload the course's groups after Publish Changes or Copy Groups, whether or not the write
 * succeeded. A failed reload gets its own warning, separate from the write's result. `saved` says
 * whether the whole write succeeded; only then does the warning say the changes were saved.
 *
 * Not refetchAll(): it refuses a second call within 3 s and can return a fetch that read before
 * the write committed, which left moved students in their old group (#1279). Only the groups are
 * reloaded: the page reads membership from them, not from the members embedded in
 * userRolesWithProfiles.
 */
export async function refreshGroupsAfterWrite(courseController: GroupsController, saved: boolean) {
  try {
    await courseController.assignmentGroupsWithMembers.refetchAllAfterWrite();
  } catch (error) {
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
