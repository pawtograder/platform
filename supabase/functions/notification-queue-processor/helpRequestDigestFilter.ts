/**
 * Which help request creation digest items a recipient still wants at send time (#1015).
 *
 * The rule itself (an enabled instructor or grader of the class; per-queue override, else
 * class-wide preference, else the Discord-based default; then the only_active_queue check) lives in
 * SQL, in public.should_notify_help_request_creation(), which create_help_request_notification()
 * also uses when it picks recipients. The digest asks should_notify_help_request_creation_batch()
 * for every (user, queue) pair in the batch and keeps the items it allows, so the email path and the
 * notification path apply one rule. Pure functions here so tests/unit can cover them without a
 * database.
 */

export type DigestQueueItem = { help_queue_id: number };
export type NotifyDecisionRow = { user_id: string; help_queue_id: number; notify: boolean };

/**
 * When the decisions cannot be fetched, the digest sends nothing and leaves its messages in the
 * queue; each comes back after the read's one-hour visibility timeout with read_ct one higher. A
 * message read this many times (about a day of hourly retries) is archived unsent instead, so a
 * persistent failure cannot keep it in the queue forever.
 */
export const DIGEST_DECISION_MAX_READS = 24;

function pairKey(userId: string, helpQueueId: number): string {
  return `${userId}|${helpQueueId}`;
}

/**
 * The deduplicated (user, queue) pairs of a batch of digests, as the parallel arrays
 * should_notify_help_request_creation_batch takes. Items without a queue id are left out.
 */
export function digestDecisionPairs(digests: Iterable<{ user_id: string; items: readonly DigestQueueItem[] }>): {
  p_user_ids: string[];
  p_help_queue_ids: number[];
} {
  const seen = new Set<string>();
  const p_user_ids: string[] = [];
  const p_help_queue_ids: number[] = [];
  for (const { user_id, items } of digests) {
    for (const { help_queue_id } of items) {
      if (!help_queue_id) continue;
      const key = pairKey(user_id, help_queue_id);
      if (seen.has(key)) continue;
      seen.add(key);
      p_user_ids.push(user_id);
      p_help_queue_ids.push(help_queue_id);
    }
  }
  return { p_user_ids, p_help_queue_ids };
}

/** The pairs the batch function allowed. A pair it did not return (its queue is gone) is not allowed. */
export function allowedDigestPairs(rows: readonly NotifyDecisionRow[]): Set<string> {
  const allowed = new Set<string>();
  for (const row of rows) {
    if (row.notify) allowed.add(pairKey(row.user_id, row.help_queue_id));
  }
  return allowed;
}

/** The items of one recipient's digest whose (recipient, queue) pair the decisions allowed. */
export function filterDigestItems<T extends DigestQueueItem>(
  userId: string,
  items: readonly T[],
  allowed: ReadonlySet<string>
): T[] {
  return items.filter((item) => !!item.help_queue_id && allowed.has(pairKey(userId, item.help_queue_id)));
}

/**
 * After the decisions failed: which messages to archive unsent (read DIGEST_DECISION_MAX_READS
 * times or more) and which to leave in the queue for the next attempt.
 */
export function partitionAfterDecisionFailure(messages: readonly { msg_id: number; read_ct: number }[]): {
  archive: number[];
  retry: number[];
} {
  const archive: number[] = [];
  const retry: number[] = [];
  for (const { msg_id, read_ct } of messages) {
    (read_ct >= DIGEST_DECISION_MAX_READS ? archive : retry).push(msg_id);
  }
  return { archive, retry };
}
