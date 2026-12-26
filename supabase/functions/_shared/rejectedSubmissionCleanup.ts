import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";

/** Attempts at the tombstone delete, and the wait before the second (doubled before the third). */
const TOMBSTONE_DELETE_ATTEMPTS = 3;
const TOMBSTONE_RETRY_DELAY_MS = 250;

/**
 * The review-assignment step of a rejected submission's rollback, shared by
 * autograder-create-submission and the push-direct path.
 *
 * Grading automation may have assigned the submission between its insert and the rollback. Review
 * assignments reference submission_reviews with NO ACTION, so they go first. Deleting one records
 * an auto-assign tombstone for the submission (the trigger's suppress setting cannot be set over
 * PostgREST), and tombstones reference the submission with NO ACTION, so they go next.
 *
 * The tombstone delete is retried. If it failed after the review assignments were gone, the
 * rollback would stop with the tombstone in place, and the engine treats a tombstone as covering
 * every later submission by the same student or group: none would be auto-assigned until staff
 * cleared it on the Auto-Assignment tab. (#1543 review L1)
 */
export async function deleteRejectedSubmissionReviewAssignments(
  adminSupabase: SupabaseClient<Database>,
  submissionId: number,
  options: { attempts?: number; retryDelayMs?: number } = {}
): Promise<void> {
  const { error: assignmentsErr } = await adminSupabase
    .from("review_assignments")
    .delete()
    .eq("submission_id", submissionId);
  if (assignmentsErr) {
    throw new Error(`delete review_assignments: ${assignmentsErr.message}`);
  }

  const attempts = options.attempts ?? TOMBSTONE_DELETE_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? TOMBSTONE_RETRY_DELAY_MS;
  let lastMessage = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { error: tombstonesErr } = await adminSupabase
      .from("auto_assign_review_tombstones")
      .delete()
      .eq("submission_id", submissionId);
    if (!tombstonesErr) return;
    lastMessage = tombstonesErr.message;
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
  throw new Error(
    `delete auto_assign_review_tombstones failed after ${attempts} attempts: ${lastMessage}. Its tombstone stops ` +
      "grading automation for this student or group until staff clear it on the assignment's Auto-Assignment tab."
  );
}
