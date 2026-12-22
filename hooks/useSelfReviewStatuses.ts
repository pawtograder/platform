"use client";

import { useCourseController } from "@/hooks/useCourseController";
import { createClient } from "@/utils/supabase/client";
import { useCallback, useEffect, useState } from "react";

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

/** "Late" and "Pending" turn on the due date, which passes without any row changing. */
const PERIODIC_REFRESH_MS = 60_000;

/**
 * Loads self-review status for every student on an assignment, keyed by private profile id.
 * Refetches (debounced) when a review assignment or submission review in the class changes, and
 * every minute while the tab is visible so a passed due date turns Pending into Late. Does
 * nothing while `enabled` is false, so a hidden column costs no query.
 *
 * `loaded` is true once a load succeeded. Until then `byStudent` is empty, and callers must not
 * read a missing student as "Not assigned"; `error` is set when the last load failed and `retry`
 * starts a new one.
 */
export function useSelfReviewStatuses(assignmentId: number, enabled: boolean) {
  const { classRealTimeController } = useCourseController();
  const [byStudent, setByStudent] = useState<Map<string, SelfReviewStatus>>(() => new Map());
  const [loadedFor, setLoadedFor] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    if (!enabled || !Number.isFinite(assignmentId)) {
      return;
    }
    const supabase = createClient();
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const load = async () => {
      setIsLoading(true);
      const { data, error: rpcError } = await supabase.rpc("get_self_review_status_for_assignment", {
        p_assignment_id: assignmentId
      });
      if (cancelled) return;
      if (rpcError) {
        setError(rpcError.message);
      } else {
        setError(null);
        setByStudent(parseSelfReviewStatuses(data));
        setLoadedFor(assignmentId);
      }
      setIsLoading(false);
    };
    const scheduleLoad = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 1000);
    };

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
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      clearInterval(interval);
      unsubscribers.forEach((unsubscribe) => unsubscribe());
    };
  }, [assignmentId, enabled, classRealTimeController, attempt]);

  const loaded = loadedFor === assignmentId;
  return { byStudent: loaded ? byStudent : EMPTY, loaded, isLoading, error, retry };
}

const EMPTY: ReadonlyMap<string, SelfReviewStatus> = new Map();
