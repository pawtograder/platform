/**
 * Whether a queued Discord message about a discussion thread may still be sent or updated (#1010).
 *
 * The database only queues messages for public, published questions, but an envelope can sit in the
 * queue while the thread changes: made private, turned back into a draft, merged into another thread
 * (it then has a parent), or deleted. The worker reads the thread again right before the Discord call
 * and drops the envelope unless this says yes. A thread made private also gets its message deleted
 * (the delete_message envelope), so it never stays on Discord.
 */
export type DiscussionThreadDeliveryRow = {
  instructors_only: boolean;
  draft: boolean;
  parent: number | null;
};

export function discussionThreadStillPostable(row: DiscussionThreadDeliveryRow | null | undefined): boolean {
  if (!row) return false;
  return row.instructors_only === false && row.draft === false && row.parent === null;
}

/**
 * Whether a thread changed after its message was first queued (#1010): an edit, or a change of the
 * shown author, made while the first message waited found no message to update. `updated_at` moves
 * on any change, so this can queue an update that changes nothing, which is harmless.
 */
export function discussionThreadChangedSince(updatedAt: string | null | undefined, enqueuedAt: string): boolean {
  if (!updatedAt) return false;
  const updated = Date.parse(updatedAt);
  const enqueued = Date.parse(enqueuedAt);
  if (Number.isNaN(updated) || Number.isNaN(enqueued)) return false;
  return updated > enqueued;
}

/**
 * What happens to a discussion thread's message right after it is sent (#1010), given the thread read
 * again then (null if the message couldn't be recorded as the thread's own: another send got there
 * first, or the insert failed). "keep": nothing changed. "update": kept, and queued again because
 * the thread was edited after the message was first queued. "delete": the thread is no longer a
 * public question, or the message isn't its own.
 */
export function discussionMessageAfterSend(
  thread: { postable: boolean; updated_at: string | null } | null,
  queuedAt: string
): "keep" | "update" | "delete" {
  if (!thread?.postable) return "delete";
  return discussionThreadChangedSince(thread.updated_at, queuedAt) ? "update" : "keep";
}
