import type { Submission } from "@/utils/supabase/DatabaseTypes";

/**
 * An ingestion lease is live for 120 s after its last heartbeat (the TTL of
 * claim_submission_ingestion_lease); `submissions.ingestion_leased_at` mirrors that heartbeat.
 */
export const INGESTION_LEASE_TTL_MS = 120_000;

/** The PR panel's view of a submission: the submitter's active one, and each one still pending. */
export type PrPanelSubmission = Pick<
  Submission,
  | "id"
  | "ordinal"
  | "head_sha"
  | "repository"
  | "pr_number"
  | "submitted_via"
  | "is_active"
  | "ingestion_pending"
  | "ingestion_leased_at"
  | "activate_on_ingestion_complete"
  | "created_at"
>;

/** A pending version of a pull request, as the panel shows it. */
export type PendingPrVersion = { id: number; ordinal: number; head_sha: string | null; syncing: boolean };

/** The sync state of one pull request's pending versions. */
export interface PrSyncState {
  /** A version that will become (or already is) the active submission is still syncing. */
  syncing: boolean;
  /** A version that will become (or already is) the active submission is pending, and nobody is syncing it. */
  unsynced: boolean;
  /**
   * The version "Retry file sync" retries: the newest pending version that will become (or already
   * is) the active submission, when no worker is syncing it. Null otherwise.
   */
  retryTarget: PendingPrVersion | null;
}

/**
 * Whether a worker is still writing this pending submission's files, as of `asOfMs`: its lease
 * heartbeat is younger than the lease TTL, or no worker has claimed it yet and it was created less
 * than the TTL ago. `failedSyncIds` holds rows whose sync from the panel just failed, which nobody
 * is syncing however new they are. Otherwise the sync failed or stalled, and the panel offers a retry.
 */
export function isPrVersionSyncing(
  row: Pick<PrPanelSubmission, "id" | "ingestion_leased_at" | "created_at">,
  asOfMs: number,
  failedSyncIds: ReadonlySet<number>
): boolean {
  if (row.ingestion_leased_at) {
    return asOfMs - Date.parse(row.ingestion_leased_at) < INGESTION_LEASE_TTL_MS;
  }
  return !failedSyncIds.has(row.id) && asOfMs - Date.parse(row.created_at) < INGESTION_LEASE_TTL_MS;
}

export function isPendingPrRow(row: PrPanelSubmission): boolean {
  return row.submitted_via === "pr" && row.ingestion_pending && !!row.repository && row.pr_number != null;
}

/** Newest first by `created_at`, then by id. */
function byNewest(a: PrPanelSubmission, b: PrPanelSubmission): number {
  const diff = Date.parse(b.created_at) - Date.parse(a.created_at);
  return Number.isFinite(diff) && diff !== 0 ? diff : b.id - a.id;
}

/** `repo#number`, the key the panel uses for a pull request. */
export function prKey(repository: string | null, prNumber: number | null): string {
  return `${repository}#${prNumber}`;
}

/**
 * The sync state of each pull request's pending versions, keyed by {@link prKey}.
 *
 * Only versions that will become (or already are) the active submission count: a deferred
 * replacement (`activate_on_ingestion_complete`) or a pending active row. Each new version is
 * deferred only while an older one is active, so the newest of them is the one whose activation
 * wins. A superseded pending version, such as an old fileless row the ingestion backfill marked
 * pending, is ignored: syncing it would never change the active submission, so the panel offers no
 * button for it.
 */
export function summarizePendingPrVersions(
  rows: ReadonlyArray<PrPanelSubmission>,
  asOfMs: number,
  failedSyncIds: ReadonlySet<number>
): Map<string, PrSyncState> {
  const byPr = new Map<string, PrPanelSubmission[]>();
  for (const row of rows) {
    if (!isPendingPrRow(row) || !(row.is_active || row.activate_on_ingestion_complete)) continue;
    const key = prKey(row.repository, row.pr_number);
    const list = byPr.get(key) ?? [];
    list.push(row);
    byPr.set(key, list);
  }
  const result = new Map<string, PrSyncState>();
  for (const [key, list] of byPr) {
    const versions = [...list].sort(byNewest).map((row) => ({
      id: row.id,
      ordinal: row.ordinal,
      head_sha: row.head_sha ?? null,
      syncing: isPrVersionSyncing(row, asOfMs, failedSyncIds)
    }));
    const newest = versions[0];
    result.set(key, {
      syncing: versions.some((v) => v.syncing),
      unsynced: versions.some((v) => !v.syncing),
      retryTarget: newest && !newest.syncing ? newest : null
    });
  }
  return result;
}
