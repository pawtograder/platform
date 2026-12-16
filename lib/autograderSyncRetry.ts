import { toaster } from "@/components/ui/toaster";
import { assignmentSyncAutograderWorkflow } from "@/lib/edgeFunctions";
import { Database } from "@/utils/supabase/SupabaseTypes";
import { SupabaseClient } from "@supabase/supabase-js";

type SyncTarget = { assignmentId: number; classId: number; supabase: SupabaseClient<Database> };

/**
 * Runs the handout workflow sync again for the flag already saved on the assignment. The sync is
 * idempotent: it commits nothing when the handout already matches, and it rewrites a hash or
 * revision that an earlier attempt failed to record.
 */
export async function retryAutograderSync(target: SyncTarget): Promise<void> {
  try {
    const result = await assignmentSyncAutograderWorkflow(
      { assignment_id: target.assignmentId, class_id: target.classId },
      target.supabase
    );
    if (result?.forgejo_workflow_record_failed) {
      toastAutograderNotRecorded(result.forgejo_workflow_record_failed, target);
      return;
    }
    toaster.create({
      title: "Autograder workflow synced",
      description: `The handout's grade.yml matches the saved setting (autograder ${result?.has_autograder ? "on" : "off"}).`,
      type: "success"
    });
    toastForgejoRepositoriesUnchanged(result?.forgejo_existing_repositories_unchanged, Boolean(result?.has_autograder));
  } catch (error) {
    toastAutograderSyncFailed(error instanceof Error ? error.message : String(error), target);
  }
}

/**
 * Existing Forgejo student repositories cannot yet receive handout syncs, so a toggle on the
 * handout does not add or remove grade.yml in them. Warns when the sync reports any.
 */
export function toastForgejoRepositoriesUnchanged(count: number | null | undefined, hasAutograder: boolean): void {
  if (!count || count <= 0) return;
  toaster.create({
    title: `${count} existing student repositor${count === 1 ? "y" : "ies"} still ${
      count === 1 ? "has" : "have"
    } the previous setup`,
    description: hasAutograder
      ? "The handout repository now has grade.yml, which newly created student repositories will " +
        "receive. Because Forgejo cannot yet sync handout changes into existing repositories, any " +
        "existing repository created without grade.yml still lacks it and will create submissions " +
        "for manual grading on push instead of running the autograder."
      : "The grading workflow was removed from the handout repository for newly created student " +
        "repositories. Because Forgejo cannot yet sync handout changes into existing repositories, " +
        "any existing repository that already has grade.yml keeps it: pushes to it create " +
        "submissions directly, though Forgejo Actions will still run and fail until grade.yml is " +
        "removed.",
    type: "warning"
  });
}

const retryAction = (target: SyncTarget) => ({
  label: "Retry sync",
  onClick: () => {
    void retryAutograderSync(target);
  }
});

/** The handout holds the requested state, but its hash or revision was not written. */
export function toastAutograderNotRecorded(detail: string, target: SyncTarget): void {
  toaster.create({
    title: "Autograder setting saved, but not fully recorded",
    description:
      `The autograder setting is saved, but the handout's grade.yml state was not fully recorded (${detail}). ` +
      "Submissions may be rejected for a workflow mismatch until the sync is retried.",
    type: "warning",
    duration: Infinity,
    action: retryAction(target)
  });
}

/** The saved flag and the handout disagree, and only a sync brings them back together. */
export function toastAutograderSyncFailed(detail: string, target: SyncTarget): void {
  toaster.create({
    title: "Autograder workflow not synced",
    description:
      `The autograder setting is saved, but the handout's grade.yml could not be updated (${detail}). ` +
      "Retry the sync to bring the handout in line with the setting.",
    type: "error",
    duration: Infinity,
    action: retryAction(target)
  });
}

export type AutograderRollbackSkipReason = "marker-unavailable" | "superseded" | "prior-unknown";

export function toastAutograderRollbackUnconfirmed(
  params: {
    detail: string;
    requestedHasAutograder: boolean;
    reason: AutograderRollbackSkipReason;
    otherChanges: string;
  },
  target: SyncTarget
): void {
  const why =
    params.reason === "superseded"
      ? "another save changed the assignment after this one"
      : params.reason === "prior-unknown"
        ? "the previous setting is not known on this page"
        : "this save's write could not be identified";
  toaster.create({
    title: "Autograder setting not confirmed",
    description:
      `${params.otherChanges} The autograder was not turned ${params.requestedHasAutograder ? "on" : "off"} ` +
      `(${params.detail}), and the previous setting was not restored because ${why}. The saved setting and ` +
      "the handout's grade.yml may disagree. Retry the sync to bring the handout in line with the setting " +
      "saved now.",
    type: "warning",
    duration: Infinity,
    action: retryAction(target)
  });
}

// Test-only structural client; restoreAutograderFlag also takes SupabaseClient<Database> because a purely structural param hits TS2589.
export type AutograderFlagRollbackBuilder = {
  eq: (column: string, value: unknown) => AutograderFlagRollbackBuilder;
  select: (columns: string) => PromiseLike<{ data: Array<{ id: number }> | null; error: { message: string } | null }>;
};
export type AutograderFlagRollbackClient = {
  from: (table: string) => {
    update: (values: { has_autograder: boolean }) => AutograderFlagRollbackBuilder;
  };
};

// Matches updated_at too: matching the flag value alone would overwrite a concurrent save of the same value.
export async function restoreAutograderFlag(
  supabase: SupabaseClient<Database> | AutograderFlagRollbackClient,
  params: {
    assignmentId: number;
    restoreHasAutograder: boolean;
    expectHasAutograder: boolean;
    expectRowUpdatedAt: string;
  }
): Promise<{ rolledBack: boolean; error: { message: string } | null }> {
  const { data, error } = await supabase
    .from("assignments")
    .update({ has_autograder: params.restoreHasAutograder })
    .eq("id", params.assignmentId)
    .eq("has_autograder", params.expectHasAutograder)
    .eq("updated_at", params.expectRowUpdatedAt)
    .select("id");
  return { rolledBack: (data ?? []).length > 0, error };
}
