"use client";

import { useCourseController } from "@/hooks/useCourseController";
import { createClient } from "@/utils/supabase/client";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Self-review status per student, from `get_self_review_status_for_assignment`. The labels match
 * the Grading Assignments "Self reviews" tab (ReviewsTable's getReviewStatus).
 */
export type SelfReviewStatus = "Completed" | "In Progress" | "Late" | "Pending";

/** Filter value and label for a student who has no self-review assigned. */
export const SELF_REVIEW_NOT_ASSIGNED = "Not assigned";

export const SELF_REVIEW_STATUS_OPTIONS: readonly (SelfReviewStatus | typeof SELF_REVIEW_NOT_ASSIGNED)[] = [
  "Completed",
  "In Progress",
  "Late",
  "Pending",
  SELF_REVIEW_NOT_ASSIGNED
];

const SELF_REVIEW_STATUSES: ReadonlySet<string> = new Set<SelfReviewStatus>([
  "Completed",
  "In Progress",
  "Late",
  "Pending"
]);

/**
 * The RPC returns one jsonb object, `{ "<student private profile id>": "<status>" }`, so a roster
 * over PostgREST's max_rows (1000) is never cut short. Unknown values are dropped.
 */
export function parseSelfReviewStatuses(data: unknown): Map<string, SelfReviewStatus> {
  const byStudent = new Map<string, SelfReviewStatus>();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return byStudent;
  }
  for (const [studentId, status] of Object.entries(data as Record<string, unknown>)) {
    if (typeof status === "string" && SELF_REVIEW_STATUSES.has(status)) {
      byStudent.set(studentId, status as SelfReviewStatus);
    }
  }
  return byStudent;
}

export function selfReviewStatusColor(status: SelfReviewStatus): string {
  switch (status) {
    case "Completed":
      return "green";
    case "In Progress":
      return "blue";
    case "Late":
      return "red";
    default:
      return "gray";
  }
}

/** The label a row shows and filters on: its status, or "Not assigned" when it has no self-review. */
export function selfReviewStatusLabel(status: SelfReviewStatus | undefined): string {
  return status ?? SELF_REVIEW_NOT_ASSIGNED;
}

/**
 * Whether a Self Review filter must block bulk actions: it is on and the statuses behind it are not
 * current. The filter itself is left alone: clearing it would silently widen a bulk release to
 * every student.
 */
export function selfReviewFilterBlocksBulkActions(params: { filterActive: boolean; current: boolean }): boolean {
  return params.filterActive && !params.current;
}

/**
 * Whether a bulk action may run now. With a Self Review filter on it calls `ensureCurrent`, which
 * checks the statuses' age at the moment of the click (a render can be minutes old in a background
 * tab) and starts a refresh when they are too old.
 */
export function selfReviewBulkActionAllowed(params: { filterActive: boolean; ensureCurrent: () => boolean }): boolean {
  return !params.filterActive || params.ensureCurrent();
}

/** "Late" and "Pending" turn on the due date, which passes without any row changing. */
const PERIODIC_REFRESH_MS = 60_000;

/**
 * Statuses count as current only while the last successful load is at most this old, whatever
 * kept them from refreshing (a failed request, a hidden column, a background tab, a dropped
 * realtime connection). It leaves room for one missed one-minute poll.
 */
export const SELF_REVIEW_MAX_AGE_MS = 90_000;

function isFresh(lastSuccessAt: number | null, now: number): boolean {
  return lastSuccessAt !== null && now - lastSuccessAt <= SELF_REVIEW_MAX_AGE_MS;
}

/**
 * Loads self-review status for every student on an assignment, keyed by private profile id.
 * Refetches (debounced) when a review assignment or submission review in the class changes, every
 * minute while the tab is visible so a passed due date turns Pending into Late, and at once when
 * the tab becomes visible again. Does nothing while `enabled` is false, so a hidden column costs
 * no query.
 *
 * `loaded` is true once a load succeeded. Until then `byStudent` is empty, and callers must not
 * read a missing student as "Not assigned"; `error` is set when the last load failed and `retry`
 * starts a new one. A failed refresh keeps the previous statuses, so filtered rows do not change
 * under the user.
 *
 * `current` is true while the last successful load is at most SELF_REVIEW_MAX_AGE_MS old, as of
 * the last render. `ensureCurrent()` checks the same at the time of the call and, when the
 * statuses are too old, starts a refresh and returns false. Responses that arrive after a newer
 * request was sent are ignored.
 */
export function useSelfReviewStatuses(assignmentId: number, enabled: boolean) {
  const { classRealTimeController } = useCourseController();
  const [byStudent, setByStudent] = useState<Map<string, SelfReviewStatus>>(() => new Map());
  const [loadedFor, setLoadedFor] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSuccessAt, setLastSuccessAt] = useState<number | null>(null);
  // The time `current` is judged at; moved forward when the age limit passes and on every load.
  const [now, setNow] = useState(() => Date.now());
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const loadedForRef = useRef<number | null>(null);
  const lastSuccessAtRef = useRef<number | null>(null);
  const loadRef = useRef<(() => Promise<void>) | null>(null);
  const latestRequest = useRef(0);

  useEffect(() => {
    if (!enabled || !Number.isFinite(assignmentId)) {
      return;
    }
    const supabase = createClient();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const load = async () => {
      const request = ++latestRequest.current;
      setIsLoading(true);
      const { data, error: rpcError } = await supabase.rpc("get_self_review_status_for_assignment", {
        p_assignment_id: assignmentId
      });
      if (cancelled || request !== latestRequest.current) return;
      const at = Date.now();
      if (rpcError) {
        setError(rpcError.message);
      } else {
        setError(null);
        setByStudent(parseSelfReviewStatuses(data));
        loadedForRef.current = assignmentId;
        lastSuccessAtRef.current = at;
        setLoadedFor(assignmentId);
        setLastSuccessAt(at);
      }
      setNow(at);
      setIsLoading(false);
    };
    loadRef.current = load;
    const scheduleLoad = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 1000);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      setNow(Date.now());
      void load();
    };

    // Statuses kept from before the column was hidden are judged by their age from here on.
    setNow(Date.now());
    void load();
    const unsubscribers = classRealTimeController
      ? [
          classRealTimeController.subscribeToTable("review_assignments", scheduleLoad),
          classRealTimeController.subscribeToTable("submission_reviews", scheduleLoad)
        ]
      : [];
    const interval = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        scheduleLoad();
      }
    }, PERIODIC_REFRESH_MS);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      if (loadRef.current === load) loadRef.current = null;
      if (timer) clearTimeout(timer);
      clearInterval(interval);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
      unsubscribers.forEach((unsubscribe) => unsubscribe());
    };
  }, [assignmentId, enabled, classRealTimeController, attempt]);

  const loaded = loadedFor === assignmentId;
  const current = loaded && isFresh(lastSuccessAt, now);

  // Re-render when the age limit passes, so `current` turns false without waiting for a load.
  useEffect(() => {
    if (!current || lastSuccessAt === null) return;
    const expiry = setTimeout(() => setNow(Date.now()), lastSuccessAt + SELF_REVIEW_MAX_AGE_MS + 1 - Date.now());
    return () => clearTimeout(expiry);
  }, [current, lastSuccessAt]);

  const ensureCurrent = useCallback(() => {
    const at = Date.now();
    if (loadedForRef.current === assignmentId && isFresh(lastSuccessAtRef.current, at)) return true;
    setNow(at);
    if (loadRef.current) void loadRef.current();
    else retry();
    return false;
  }, [assignmentId, retry]);

  return { byStudent: loaded ? byStudent : EMPTY, loaded, current, ensureCurrent, isLoading, error, retry };
}

const EMPTY: ReadonlyMap<string, SelfReviewStatus> = new Map();
