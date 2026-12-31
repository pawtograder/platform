/**
 * Rules for office hours ticket escalation shared by the queue views.
 * The database enforces the same rules in
 * supabase/migrations/20261116150100_help_request_escalation.sql; these helpers
 * only decide what to show.
 */

import { getStudentFacingErrorMessage } from "@/lib/studentFacingErrorMessages";

export const ESCALATION_NOTE_MAX_LENGTH = 500;

type QueueOrderFields = { escalation_count: number; created_at: string };
type WaitingQueueRequest = QueueOrderFields & { id: number; status: string; help_queue: number };

export function isEscalated(request: Pick<QueueOrderFields, "escalation_count">): boolean {
  return request.escalation_count > 0;
}

/**
 * Queue order: escalated tickets first, then everything else. Within each group the original
 * `created_at` decides, so an escalated ticket keeps the place it earned when it first joined.
 */
export function compareHelpRequestQueueOrder(a: QueueOrderFields, b: QueueOrderFields): number {
  const escalatedDiff = Number(isEscalated(b)) - Number(isEscalated(a));
  if (escalatedDiff !== 0) return escalatedDiff;
  return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
}

/**
 * 1-based place among currently waiting (`open`) requests in the same queue, ordered by
 * `compareHelpRequestQueueOrder`. Returns 0 when the request is not waiting (e.g. `in_progress`,
 * `resolved`, or `closed`) or is absent from `requests`.
 *
 * Students only see public requests and their own private requests via RLS, so this count reflects
 * visible waiting requests only. Both the displayed queue position and the turn alert use this
 * helper so they always agree.
 */
export function getWaitingQueuePosition(
  request: Pick<WaitingQueueRequest, "id" | "status" | "help_queue"> | null | undefined,
  requests: readonly WaitingQueueRequest[]
): number {
  if (!request || request.status !== "open") return 0;
  const waiting = requests
    .filter((r) => r.help_queue === request.help_queue && r.status === "open")
    .sort(compareHelpRequestQueueOrder);
  const index = waiting.findIndex((r) => r.id === request.id);
  return index >= 0 ? index + 1 : 0;
}

/**
 * Computes 1-based waiting positions for all `open` requests in a single pass by grouping per
 * queue and sorting each queue once (O(N log N) instead of O(N^2 log N)).
 */
export function getWaitingQueuePositionsById(requests: readonly WaitingQueueRequest[]): Map<number, number> {
  const waitingByQueue = new Map<number, WaitingQueueRequest[]>();
  for (const request of requests) {
    if (request.status !== "open") continue;
    const list = waitingByQueue.get(request.help_queue);
    if (list) {
      list.push(request);
    } else {
      waitingByQueue.set(request.help_queue, [request]);
    }
  }
  const positions = new Map<number, number>();
  for (const waiting of waitingByQueue.values()) {
    waiting.sort(compareHelpRequestQueueOrder);
    for (let i = 0; i < waiting.length; i += 1) {
      positions.set(waiting[i].id, i + 1);
    }
  }
  return positions;
}

/**
 * Extracts the request id when the viewer is on the dedicated student request detail page
 * (`/course/:courseId/office-hours/:queueId/:requestId`), which mounts its own turn and
 * check-in alerts. Returns null on all other routes (including `/office-hours/request/:id`
 * and `/manage/office-hours/request/:id`).
 */
export function parseOfficeHoursRequestPageId(pathname: string | null | undefined): number | null {
  if (!pathname) return null;
  const match = pathname.match(/^\/course\/[^/]+\/office-hours\/\d+\/(\d+)\/?$/);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * True while the student can still answer "Did your problem get fixed?" after staff resolved the
 * ticket. Staff "End ticket" sets the status to closed and leaves no check-in.
 */
export function isCheckInPending(
  request: { status: string; check_in_expires_at: string | null },
  now: number = Date.now()
): boolean {
  return (
    request.status === "resolved" &&
    request.check_in_expires_at !== null &&
    new Date(request.check_in_expires_at).getTime() > now
  );
}

/**
 * Time spent waiting in line, summed across pickups. The ticket enters the line when it is
 * created, after each escalation, and whenever a work session ends with the ticket going straight
 * back to the queue (Stop helping, or a reassignment), including a Stop helping that the ticket is
 * resolved or closed after without another pickup. Each wait ends at the next work session
 * start. A session that ends in Resolve is not a wait unless the student then escalates, and the
 * escalation, not the Resolve, starts that wait: the check-in window is not time in line.
 *
 * The latest wait may have no pickup. While the ticket is open it runs to `now`; once the ticket is
 * resolved or closed (for example the student resolves it while waiting after an escalation) it
 * ends at `resolved_at`.
 */
export function totalQueueWaitMs(
  request: { created_at: string; status: string; resolved_at?: string | null },
  workSessions: { started_at: string; ended_at?: string | null }[],
  escalations: { created_at: string }[],
  now: number = Date.now()
): number {
  const time = (t: string) => new Date(t).getTime();
  const sessions = workSessions
    .map((s) => ({ start: time(s.started_at), end: s.ended_at ? time(s.ended_at) : null }))
    .sort((a, b) => a.start - b.start);
  const escalatedAt = escalations.map((e) => time(e.created_at)).sort((a, b) => a - b);

  const resolvedAt =
    (request.status === "resolved" || request.status === "closed") && request.resolved_at
      ? time(request.resolved_at)
      : null;

  const waitStarts = [time(request.created_at), ...escalatedAt];
  sessions.forEach((session, i) => {
    if (session.end === null) return;
    const end = session.end;
    const nextStart = sessions[i + 1]?.start ?? null;
    const escalatedBeforeNextPickup = escalatedAt.some((t) => t >= end && (nextStart === null || t <= nextStart));
    if (escalatedBeforeNextPickup) return;
    // The last session put the ticket back in line if it is still open, or if it ended before the
    // ticket was resolved (Stop helping, then a later Resolve or End ticket). A session that ends at
    // or after resolved_at is the Resolve itself and starts no wait.
    const isLastAndBackInLine =
      nextStart === null && (request.status === "open" || (resolvedAt !== null && resolvedAt > end));
    if (nextStart !== null || isLastAndBackInLine) waitStarts.push(end);
  });
  waitStarts.sort((a, b) => a - b);

  const starts = sessions.map((s) => s.start);
  return waitStarts.reduce((total, waitStart, i) => {
    const nextWaitStart = waitStarts[i + 1] ?? Infinity;
    const pickup = starts.find((s) => s >= waitStart && s <= nextWaitStart);
    if (pickup !== undefined) return total + (pickup - waitStart);
    // Only the latest wait can lack a pickup. It is still running while the ticket is in line, and
    // ended when the ticket was resolved or closed without anyone picking it up.
    if (i !== waitStarts.length - 1) return total;
    if (request.status === "open") return total + Math.max(0, now - waitStart);
    if (resolvedAt !== null && resolvedAt >= waitStart) return total + (resolvedAt - waitStart);
    return total;
  }, 0);
}

export function formatWaitDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} hr` : `${hours} hr ${rest} min`;
}

export function isValidEscalationNote(note: string): boolean {
  const trimmed = note.trim();
  return trimmed.length > 0 && trimmed.length <= ESCALATION_NOTE_MAX_LENGTH;
}

/** Most recent escalation note per help request, for queue row previews. */
export function latestEscalationNoteByRequest(
  escalations: { help_request_id: number; note: string; created_at: string }[]
): Map<number, string> {
  const latest = new Map<number, { note: string; at: number }>();
  for (const e of escalations) {
    const at = new Date(e.created_at).getTime();
    const current = latest.get(e.help_request_id);
    if (!current || at >= current.at) latest.set(e.help_request_id, { note: e.note, at });
  }
  return new Map(Array.from(latest, ([id, { note }]) => [id, note]));
}

export function escalationBadgeLabel(escalationCount: number): string | null {
  if (escalationCount <= 0) return null;
  return escalationCount > 1 ? `Escalated ×${escalationCount}` : "Escalated";
}

/** HINT that answer_help_request_check_in sets when "not fixed" would give the student two open solo requests in one queue. */
export const SOLO_REOPEN_CONFLICT_HINT = "help_request_solo_reopen_conflict";

/** HINT that answer_help_request_check_in sets when the check-in was already answered or closed. */
export const CHECK_IN_ALREADY_ANSWERED_HINT = "help_request_check_in_already_answered";

/** HINT that answer_help_request_check_in sets when the check-in window expired before submission. */
export const CHECK_IN_EXPIRED_HINT = "help_request_check_in_expired";

/** Used only if the error arrives without the blocking request's id. */
export const SOLO_REOPEN_CONFLICT_MESSAGE =
  "You already have another open request of your own in this queue. Finish or close it first, then answer this check-in again.";

const LEGACY_CHECK_IN_STALE_RE =
  /no longer waiting for a check-in|check-in has already been answered|check-in window has expired/i;

function readErrorField(error: unknown, key: "code" | "hint" | "details" | "message"): string | undefined {
  if (typeof error !== "object" || error === null || !(key in error)) return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * True when `answer_help_request_check_in` rejected the submission because another group member
 * already answered, staff closed the ticket, or the check-in window lapsed. These are expected
 * concurrency / timing outcomes — not app bugs — so the UI shows an info toast instead of a
 * reportable error.
 */
export function isCheckInNoLongerPendingError(error: unknown): boolean {
  const hint = readErrorField(error, "hint");
  if (hint === CHECK_IN_ALREADY_ANSWERED_HINT || hint === CHECK_IN_EXPIRED_HINT) return true;
  const code = readErrorField(error, "code");
  const message = readErrorField(error, "message");
  return code === "22023" && Boolean(message && LEGACY_CHECK_IN_STALE_RE.test(message));
}

export function isSoloReopenConflictError(error: unknown): boolean {
  return readErrorField(error, "hint") === SOLO_REOPEN_CONFLICT_HINT;
}

/**
 * Student-facing text for a failed check-in answer. The solo-request conflict gets its own copy,
 * because the generic 23505 text says to refresh, and refreshing doesn't close the other request.
 * The blocker is a specific request (same queue and privacy, no other students), and the student
 * may have other open requests in the queue, so the copy names it as "Request #id", the label the
 * office hours header shows. Already-answered and expired check-in races get plain, non-alarmist
 * copy. Every other error goes through getStudentFacingErrorMessage.
 */
export function checkInErrorMessage(error: unknown): string {
  const hint = readErrorField(error, "hint");
  const details = readErrorField(error, "details");

  if (hint === SOLO_REOPEN_CONFLICT_HINT) {
    if (details && /^\d+$/.test(details)) {
      return `Your Request #${details} is still open in this queue. Finish or close it first, then answer this check-in again.`;
    }
    return SOLO_REOPEN_CONFLICT_MESSAGE;
  }
  if (hint === CHECK_IN_EXPIRED_HINT) {
    return "This check-in window has expired, so your request stays resolved.";
  }
  if (hint === CHECK_IN_ALREADY_ANSWERED_HINT) {
    if (details === "closed") {
      return "Course staff already closed this request.";
    }
    if (details === "group") {
      return "A group member already answered this check-in.";
    }
    return "This check-in was already answered.";
  }
  if (isCheckInNoLongerPendingError(error)) {
    return "This check-in was already answered or has expired.";
  }
  return getStudentFacingErrorMessage(error);
}
