/**
 * Which help request creation digest items a recipient still wants at send time (#1015).
 *
 * The rule itself (an enabled instructor or grader of the class; per-queue override, else
 * class-wide preference, else the Discord-based default; then the only_active_queue check) lives in
 * SQL, in public.should_notify_help_request_creation(), which create_help_request_notification()
 * also uses when it picks recipients. The digest asks should_notify_help_request_creation_batch()
 * for every (user, class, queue) triple in the batch, where the class is the notification's, and
 * keeps the items it allows, so the email path and the notification path apply one rule. Pure
 * functions here so tests/unit can cover them without a database.
 */

export type DigestQueueItem = { help_queue_id: number };
export type NotifyDecisionRow = { user_id: string; class_id: number; help_queue_id: number; notify: boolean };

/**
 * How long a help request creation email is worth sending: two hours after it was enqueued. Its
 * point is "a student is waiting now"; most requests are picked up or closed well within that, so a
 * later email is noise. The cutoff is absolute, from enqueue time, whether or not delivery was ever
 * attempted: a backlog or outage longer than two hours drops those emails, and nothing guarantees
 * a retry inside the window (a read hides a message for an hour). The in-app notification is not
 * affected. It also bounds retries without counting reads, since read_ct goes up for every failed
 * attempt (SMTP, context fetches, decisions).
 */
export const HELP_REQUEST_EMAIL_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** Whether a help request creation message is too old to send. An unparseable time counts as too old. */
export function isHelpRequestEmailExpired(enqueuedAt: string, nowMs: number): boolean {
  const enqueuedMs = Date.parse(enqueuedAt);
  return !Number.isFinite(enqueuedMs) || nowMs - enqueuedMs >= HELP_REQUEST_EMAIL_MAX_AGE_MS;
}

/**
 * Why should_notify_help_request_creation_batch failed. PGRST202 is PostgREST's "no function with
 * this name and arguments": the functions were deployed before the migration that defines it, and
 * asking again will not help until the migration runs. Anything else may pass on a second try.
 */
export function decisionFailureKind(error: { code?: string; message?: string }): "not_deployed" | "transient" {
  return error.code === "PGRST202" ? "not_deployed" : "transient";
}

function tripleKey(userId: string, classId: number, helpQueueId: number): string {
  return `${userId}|${classId}|${helpQueueId}`;
}

/**
 * The deduplicated (user, class, queue) triples of a batch of digests, as the parallel arrays
 * should_notify_help_request_creation_batch takes. Items without a queue id are left out.
 */
export function digestDecisionPairs(
  digests: Iterable<{ user_id: string; class_id: number; items: readonly DigestQueueItem[] }>
): {
  p_user_ids: string[];
  p_class_ids: number[];
  p_help_queue_ids: number[];
} {
  const seen = new Set<string>();
  const p_user_ids: string[] = [];
  const p_class_ids: number[] = [];
  const p_help_queue_ids: number[] = [];
  for (const { user_id, class_id, items } of digests) {
    for (const { help_queue_id } of items) {
      if (!help_queue_id) continue;
      const key = tripleKey(user_id, class_id, help_queue_id);
      if (seen.has(key)) continue;
      seen.add(key);
      p_user_ids.push(user_id);
      p_class_ids.push(class_id);
      p_help_queue_ids.push(help_queue_id);
    }
  }
  return { p_user_ids, p_class_ids, p_help_queue_ids };
}

/**
 * The triples the batch function allowed. A triple it did not return (the queue is gone, or is not
 * in the notification's class) is not allowed.
 */
export function allowedDigestPairs(rows: readonly NotifyDecisionRow[]): Set<string> {
  const allowed = new Set<string>();
  for (const row of rows) {
    if (row.notify) allowed.add(tripleKey(row.user_id, row.class_id, row.help_queue_id));
  }
  return allowed;
}

/** The items of one recipient's digest in one class whose (recipient, class, queue) the decisions allowed. */
export function filterDigestItems<T extends DigestQueueItem>(
  userId: string,
  classId: number,
  items: readonly T[],
  allowed: ReadonlySet<string>
): T[] {
  return items.filter((item) => !!item.help_queue_id && allowed.has(tripleKey(userId, classId, item.help_queue_id)));
}
