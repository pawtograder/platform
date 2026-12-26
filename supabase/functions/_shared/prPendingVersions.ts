/**
 * Which pending version of a pull request "Retry file sync" may sync: the newest one that is or will
 * become the active submission. The PR panel offers the button on that version only
 * (summarizePendingPrVersions in lib/prSubmissionSync.ts), and pr-link-confirm refuses the others.
 */

/**
 * Whether one of `siblings` (the other pending versions of the same pull request and submitter that
 * are active or waiting to activate) is newer than `target`, by the PR panel's order: `created_at`
 * descending, then id descending.
 */
export function isSupersededPendingPrVersion(
  target: { id: number; created_at: string },
  siblings: ReadonlyArray<{ id: number; created_at: string }>
): boolean {
  const targetMs = Date.parse(target.created_at);
  return siblings.some((row) => {
    if (row.id === target.id) return false;
    const rowMs = Date.parse(row.created_at);
    if (Number.isFinite(rowMs) && Number.isFinite(targetMs) && rowMs !== targetMs) return rowMs > targetMs;
    return row.id > target.id;
  });
}
