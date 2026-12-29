/**
 * Drains pending_storage_deletions, the outbox of Storage objects whose submission_files rows were
 * deleted (20261226110000_submission_ingestion_leases.sql).
 *
 * delete_rejected_submission_with_lease is the only writer. It queues the binary keys in the same
 * transaction that deletes the submission, so a row is visible only once its submission is gone, and
 * every key is scoped to that submission's id (classes/…/submissions/<id>/files/<lease>/…), which is
 * never reused. Removing a queued object therefore can't touch a live submission's files.
 *
 * Two callers:
 *   - autograder-create-submission drains one submission's rows right after deleting it;
 *   - the pending-storage-deletions-drain cron drains whatever that left behind (a Storage error, or
 *     a worker killed between the commit and the drain), oldest first, in bounded batches.
 *
 * Both may run at once on the same rows. Removing an object that is already gone succeeds, and so
 * does deleting a queue row that is already gone, so the second drain does no harm. A row whose
 * submission still exists is left alone and reported, in case a future writer queues keys before
 * the delete commits. Its objects may still be in use, so they are never removed; once the row is
 * older than `dropLiveOlderThanMs` the cron deletes the queue row alone, so it is reported once
 * rather than on every run.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";

export interface PendingStorageDeletionRow {
  id: number;
  bucket: string;
  storage_key: string;
  submission_id_ref: number;
  created_at: string;
}

/** The reads and writes the drain needs; {@link supabasePendingStorageDeletionsStore} backs it with a client. */
export interface PendingStorageDeletionsStore {
  /** Queue rows with id > afterId, oldest id first, at most `limit`. */
  listPending(args: {
    afterId: number;
    limit: number;
    submissionIdRef?: number;
    createdBefore?: string;
  }): Promise<PendingStorageDeletionRow[]>;
  /** Which of these submission ids still exist. */
  existingSubmissionIds(ids: number[]): Promise<Set<number>>;
  /** Removes the objects; an object that is already gone is not an error. */
  removeObjects(bucket: string, keys: string[]): Promise<void>;
  /** Deletes the queue rows. */
  acknowledge(ids: number[]): Promise<void>;
}

export interface DrainPendingStorageDeletionsOptions {
  /** Only this submission's rows. */
  submissionIdRef?: number;
  /** Only rows queued at least this long ago. */
  olderThanMs?: number;
  /**
   * Delete, without removing its objects, the queue row of a submission that still exists once it
   * was queued at least this long ago. Unset: such rows are kept and counted in `skipped_live`.
   */
  dropLiveOlderThanMs?: number;
  /** Stop after looking at this many rows. Default 10,000. */
  maxRows?: number;
  /** Rows per read, and keys per Storage call. Default and maximum 1,000 (Storage's limit per remove). */
  batchSize?: number;
  /** Stop starting new batches once Date.now() passes this. */
  deadline?: number;
  now?: () => number;
}

export interface DrainPendingStorageDeletionsResult {
  /** Rows whose objects were removed and whose queue row was deleted. */
  removed: number;
  /** Rows left because their submission still exists. */
  skipped_live: number;
  /** Queue rows of a submission that still exists, deleted after `dropLiveOlderThanMs`; objects kept. */
  dropped_live: number;
  /** Rows left because the Storage remove or the queue delete failed; a later run retries them. */
  failed: number;
  /** Whether rows may remain past the ones looked at (the row or time budget ran out). */
  more: boolean;
  errors: string[];
}

const DEFAULT_MAX_ROWS = 10_000;
const MAX_BATCH = 1_000;
const ACK_CHUNK = 200;

/**
 * Removes the queued objects and then their queue rows, batch by batch, by ascending id. A batch
 * whose Storage remove or acknowledgement fails is counted in `failed` and skipped, so one bad key
 * can't hold up the rest; it stays queued for the next run. A failed read throws.
 */
export async function drainPendingStorageDeletions(
  store: PendingStorageDeletionsStore,
  options: DrainPendingStorageDeletionsOptions = {}
): Promise<DrainPendingStorageDeletionsResult> {
  const now = options.now ?? Date.now;
  const maxRows = Math.max(0, options.maxRows ?? DEFAULT_MAX_ROWS);
  const batchSize = Math.max(1, Math.min(options.batchSize ?? MAX_BATCH, MAX_BATCH));
  const createdBefore =
    options.olderThanMs !== undefined ? new Date(now() - options.olderThanMs).toISOString() : undefined;
  const dropLiveBefore =
    options.dropLiveOlderThanMs !== undefined ? now() - Math.max(0, options.dropLiveOlderThanMs) : undefined;
  const result: DrainPendingStorageDeletionsResult = {
    removed: 0,
    skipped_live: 0,
    dropped_live: 0,
    failed: 0,
    more: false,
    errors: []
  };

  let afterId = 0;
  let seen = 0;
  for (;;) {
    if (seen >= maxRows || (options.deadline !== undefined && now() >= options.deadline)) {
      result.more = true;
      return result;
    }
    const limit = Math.min(batchSize, maxRows - seen);
    const rows = await store.listPending({ afterId, limit, submissionIdRef: options.submissionIdRef, createdBefore });
    if (rows.length === 0) return result;
    seen += rows.length;
    afterId = rows[rows.length - 1].id;

    const live = await store.existingSubmissionIds([...new Set(rows.map((row) => row.submission_id_ref))]);
    const byBucket = new Map<string, PendingStorageDeletionRow[]>();
    const staleLiveIds: number[] = [];
    for (const row of rows) {
      if (live.has(row.submission_id_ref)) {
        if (dropLiveBefore !== undefined && Date.parse(row.created_at) < dropLiveBefore) staleLiveIds.push(row.id);
        else result.skipped_live++;
        continue;
      }
      const bucketRows = byBucket.get(row.bucket) ?? [];
      bucketRows.push(row);
      byBucket.set(row.bucket, bucketRows);
    }

    for (const [bucket, bucketRows] of byBucket) {
      try {
        await store.removeObjects(
          bucket,
          bucketRows.map((row) => row.storage_key)
        );
        const ids = bucketRows.map((row) => row.id);
        for (let i = 0; i < ids.length; i += ACK_CHUNK) {
          await store.acknowledge(ids.slice(i, i + ACK_CHUNK));
        }
        result.removed += bucketRows.length;
      } catch (err) {
        result.failed += bucketRows.length;
        result.errors.push(`${bucket}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (let i = 0; i < staleLiveIds.length; i += ACK_CHUNK) {
      const ids = staleLiveIds.slice(i, i + ACK_CHUNK);
      try {
        await store.acknowledge(ids);
        result.dropped_live += ids.length;
      } catch (err) {
        result.failed += ids.length;
        result.errors.push(`live rows: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (rows.length < limit) return result;
  }
}

/** The store for the service-role client. */
export function supabasePendingStorageDeletionsStore(client: SupabaseClient<Database>): PendingStorageDeletionsStore {
  return {
    async listPending({ afterId, limit, submissionIdRef, createdBefore }) {
      let query = client
        .from("pending_storage_deletions")
        .select("id, bucket, storage_key, submission_id_ref, created_at")
        .gt("id", afterId);
      if (submissionIdRef !== undefined) query = query.eq("submission_id_ref", submissionIdRef);
      if (createdBefore !== undefined) query = query.lt("created_at", createdBefore);
      const { data, error } = await query.order("id", { ascending: true }).limit(limit);
      if (error) throw new Error(`select pending_storage_deletions failed: ${error.message}`);
      return data ?? [];
    },
    async existingSubmissionIds(ids) {
      const found = new Set<number>();
      for (let i = 0; i < ids.length; i += ACK_CHUNK) {
        const { data, error } = await client
          .from("submissions")
          .select("id")
          .in("id", ids.slice(i, i + ACK_CHUNK));
        if (error) throw new Error(`select submissions failed: ${error.message}`);
        for (const row of data ?? []) found.add(row.id);
      }
      return found;
    },
    async removeObjects(bucket, keys) {
      const { error } = await client.storage.from(bucket).remove(keys);
      if (error) throw new Error(`remove from ${bucket} failed: ${error.message}`);
    },
    async acknowledge(ids) {
      const { error } = await client.from("pending_storage_deletions").delete().in("id", ids);
      if (error) throw new Error(`delete pending_storage_deletions failed: ${error.message}`);
    }
  };
}
