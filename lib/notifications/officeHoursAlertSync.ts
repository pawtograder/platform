/**
 * Lightweight cross-tab coordination for office hours student alerts.
 *
 * Uses `localStorage` with a per-tab id so:
 * 1. When a student has the request detail page focused in one tab and another course page open in
 *    a background tab, the background tab does not play sound or fire a redundant notification.
 * 2. When multiple background course tabs receive the same realtime transition, only the first tab
 *    fires the browser notification and sound.
 *
 * Same-tab calls share `CURRENT_TAB_ID` and never suppress each other (in-tab deduplication is
 * handled by each hook's `seen` state).
 */

const CLAIM_KEY_PREFIX = "pawtograder_oh_alert_claim:";
const FOCUSED_REQUEST_STORAGE_KEY = "pawtograder_oh_focused_request";
const CLAIM_TTL_MS = 15_000;
const FOCUSED_TTL_MS = 60_000;

export const CURRENT_TAB_ID = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

type ClaimRecord = { tabId: string; at: number };
type FocusedRecord = { requestId: number; tabId: string; at: number };

function safeStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function pruneExpiredClaims(storage: Storage, now: number): void {
  const expiredKeys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key || !key.startsWith(CLAIM_KEY_PREFIX)) continue;
    try {
      const raw = storage.getItem(key);
      if (!raw) continue;
      const entry: ClaimRecord = JSON.parse(raw);
      if (!entry || typeof entry.at !== "number" || now - entry.at >= CLAIM_TTL_MS) {
        expiredKeys.push(key);
      }
    } catch {
      expiredKeys.push(key);
    }
  }
  for (const key of expiredKeys) storage.removeItem(key);
}

/**
 * Claims an alert event key for this tab using an independent per-event storage entry so
 * concurrent claims for different events never overwrite each other. Returns `false` if another
 * tab already claimed the same key within `CLAIM_TTL_MS`.
 */
export function claimCrossTabAlert(
  eventKey: string,
  now: number = Date.now(),
  tabId: string = CURRENT_TAB_ID
): boolean {
  const storage = safeStorage();
  if (!storage) return true;
  try {
    const storageKey = `${CLAIM_KEY_PREFIX}${eventKey}`;
    const raw = storage.getItem(storageKey);
    if (raw) {
      const existing: ClaimRecord = JSON.parse(raw);
      if (
        existing &&
        typeof existing.at === "number" &&
        typeof existing.tabId === "string" &&
        now - existing.at < CLAIM_TTL_MS &&
        existing.tabId !== tabId
      ) {
        return false;
      }
    }
    storage.setItem(storageKey, JSON.stringify({ tabId, at: now } satisfies ClaimRecord));
    pruneExpiredClaims(storage, now);
    return true;
  } catch {
    return true;
  }
}

/**
 * Serializes cross-tab alert claims with the Web Locks API when available so two background tabs
 * receiving the same realtime frame simultaneously cannot both read-before-write and play duplicate
 * notifications/audio. Falls back synchronously to `claimCrossTabAlert` where Web Locks are absent.
 */
export function runWithCrossTabAlertClaim(
  eventKey: string,
  onClaimed: () => void,
  tabId: string = CURRENT_TAB_ID
): void {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks && typeof locks.request === "function") {
    void locks
      .request(`pawtograder-oh-alert:${eventKey}`, async () => {
        if (claimCrossTabAlert(eventKey, Date.now(), tabId)) {
          onClaimed();
        }
      })
      .catch(() => {
        if (claimCrossTabAlert(eventKey, Date.now(), tabId)) {
          onClaimed();
        }
      });
    return;
  }
  if (claimCrossTabAlert(eventKey, Date.now(), tabId)) {
    onClaimed();
  }
}

/** Records (or clears) which help request this tab currently has open and focused. */
export function markFocusedHelpRequest(
  requestId: number | null,
  now: number = Date.now(),
  tabId: string = CURRENT_TAB_ID
): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    if (requestId === null) {
      const raw = storage.getItem(FOCUSED_REQUEST_STORAGE_KEY);
      if (!raw) return;
      const existing: FocusedRecord = JSON.parse(raw);
      if (existing.tabId === tabId) {
        storage.removeItem(FOCUSED_REQUEST_STORAGE_KEY);
      }
      return;
    }
    const record: FocusedRecord = { requestId, tabId, at: now };
    storage.setItem(FOCUSED_REQUEST_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Ignore storage errors (private browsing, quota, etc.)
  }
}

/** True when another browser tab currently has this request's detail page focused. */
export function isHelpRequestFocusedInOtherTab(
  requestId: number,
  now: number = Date.now(),
  tabId: string = CURRENT_TAB_ID
): boolean {
  const storage = safeStorage();
  if (!storage) return false;
  try {
    const raw = storage.getItem(FOCUSED_REQUEST_STORAGE_KEY);
    if (!raw) return false;
    const existing: FocusedRecord = JSON.parse(raw);
    return existing.requestId === requestId && existing.tabId !== tabId && now - existing.at < FOCUSED_TTL_MS;
  } catch {
    return false;
  }
}
