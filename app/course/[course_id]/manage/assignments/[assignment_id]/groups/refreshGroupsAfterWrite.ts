import { toaster } from "@/components/ui/toaster";
import * as Sentry from "@sentry/nextjs";

type GroupsController = { assignmentGroupsWithMembers: { refetchAllAfterWrite(): Promise<unknown> } };

/**
 * Reloads the groups after a write. `saved` says whether the whole write succeeded; the warning
 * shown when the reload fails says the changes were saved only then.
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
