/**
 * Row checks for direct `.update()` / `.delete()` calls on CBTF tables.
 *
 * RLS does not fail an UPDATE or DELETE it refuses: the statement matches 0 rows and PostgREST
 * answers `200 []`. Callers append `.select("id")` and pass the rows here. The delete check follows
 * `withBlockedDeleteErrors` in `lib/refineDataProvider.ts`: 0 rows deleted is a refusal only if the
 * row is still readable; otherwise it was already gone and the delete counts as done.
 */
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { SupabaseClient } from "@supabase/supabase-js";

export const REFUSED_UPDATE_MESSAGE = "You no longer have permission to modify this record, or it was removed.";
export const REFUSED_DELETE_MESSAGE = "You don't have permission to delete this record. Nothing was changed.";

/** Thrown for a write RLS refused without a PostgREST error. The message is safe to show as is. */
export class RefusedWriteError extends Error {
  readonly refusedWrite = true as const;
}

/** Throws {@link RefusedWriteError} unless the update returned at least one row. */
export function assertRowsUpdated(rows: unknown[] | null | undefined): void {
  if (!rows || rows.length === 0) throw new RefusedWriteError(REFUSED_UPDATE_MESSAGE);
}

/**
 * After a delete that returned `rows`: resolves when the row is gone (deleted now or earlier),
 * throws {@link RefusedWriteError} when it is still readable.
 */
export async function assertRowDeleted(
  supabase: SupabaseClient<Database>,
  table: "testing_centers" | "testing_center_staff",
  id: number,
  rows: unknown[] | null | undefined
): Promise<void> {
  if (rows && rows.length > 0) return;
  const { data, error } = await supabase.from(table).select("id").eq("id", id).maybeSingle();
  if (error) throw error;
  if (data) throw new RefusedWriteError(REFUSED_DELETE_MESSAGE);
}
