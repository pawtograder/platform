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
 * Existing Forgejo student repositories keep their own grade.yml, so a handout change does not
 * reach them. Warns when the sync reports any.
 */
export function toastForgejoRepositoriesUnchanged(count: number | null | undefined, hasAutograder: boolean): void {
  if (!count || count <= 0) return;
  toaster.create({
    title: `${count} existing student repositor${count === 1 ? "y" : "ies"} still ${
      count === 1 ? "has" : "have"
    } the previous setup`,
    description: hasAutograder
      ? "The handout repository was updated, but Forgejo repositories created before now keep their " +
        "own copy of grade.yml, so pushes to them are still not graded. Only repositories created " +
        "from now on get the autograder."
      : "The handout repository was updated, but Forgejo repositories created before now keep their " +
        "live grade.yml, so pushes to them still start a grading run.",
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

/**
 * Why a flag rollback after a failed sync did not apply. `marker-unavailable`: the save's own
 * write marker (`updated_at`) was not returned, so the rollback could not prove the row still held
 * this save's write. `superseded`: the conditional restore matched no row, because another write
 * changed the assignment after this save.
 */
export type AutograderRollbackSkipReason = "marker-unavailable" | "superseded";

/**
 * A sync failed and the flag rollback did not apply. The handout's grade.yml kept its previous
 * state, but the saved flag may still hold this save's value or another save's, so the two can
 * disagree. Says so, instead of claiming the setting was restored, and offers the re-sync, which
 * brings the handout in line with whatever flag is saved now.
 */
export function toastAutograderRollbackUnconfirmed(
  params: {
    detail: string;
    requestedHasAutograder: boolean;
    reason: AutograderRollbackSkipReason;
    /** One sentence about the rest of the save, which differs between the two pages. */
    otherChanges: string;
  },
  target: SyncTarget
): void {
  const why =
    params.reason === "superseded"
      ? "another save changed the assignment after this one"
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

/**
 * The builder subset of a Supabase client the rollback needs. Kept structural (rather than the
 * full `SupabaseClient`) so the guard can be unit-tested against a mock without rendering a page.
 *
 * `restoreAutograderFlag` accepts this alongside the real `SupabaseClient<Database>`: a purely
 * structural parameter makes the type checker deeply instantiate the client's generic `from`
 * ("Type instantiation is excessively deep", TS2589) at the first call site in the program, so
 * production pages pass through the real-client branch and tests use this one.
 */
export type AutograderFlagRollbackBuilder = {
  eq: (column: string, value: unknown) => AutograderFlagRollbackBuilder;
  select: (columns: string) => PromiseLike<{ data: Array<{ id: number }> | null; error: { message: string } | null }>;
};
export type AutograderFlagRollbackClient = {
  from: (table: string) => {
    update: (values: { has_autograder: boolean }) => AutograderFlagRollbackBuilder;
  };
};

/**
 * Restores `assignments.has_autograder` to a prior value after a failed Forgejo sync — but only
 * while the row still holds exactly what this save wrote.
 *
 * Matching on the flag's value alone is not enough. Two saves of the same setting write the same
 * value, so a rollback from a FAILED save would restore the flag over a CONCURRENT save that
 * already synced — re-enabling the autograder while grade.yml is parked (or the reverse). To
 * identify *this* save rather than just its value, the caller takes `assignments.updated_at`
 * (bumped by the trigger on every write) from the response of the flag write itself, and passes it
 * here. Reading it in a separate query afterwards would leave a gap in which another save could
 * write the same value, and this save would then capture that save's marker. The restore is then also conditional on that timestamp still holding, so it fires only if
 * no other write has happened since this save.
 *
 * Returns whether the restore actually applied (false when a concurrent save bumped updated_at, or
 * when nothing matched) and any database error from the conditional update. Callers decide how to
 * report each; an error-free, non-applied rollback means the row is now owned by another save and
 * must be left alone.
 */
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
