"use client";

import { useCourseController } from "@/hooks/useCourseController";
import { createClient } from "@/utils/supabase/client";
import { useEffect, useState } from "react";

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

export type SelfReviewStatusRow = {
  student_profile_id: string;
  review_assignment_id: number;
  submission_id: number;
  due_date: string | null;
  completed_at: string | null;
  status: SelfReviewStatus;
};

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
export function selfReviewStatusLabel(row: SelfReviewStatusRow | undefined): string {
  return row?.status ?? SELF_REVIEW_NOT_ASSIGNED;
}

/**
 * Loads self-review status for every student on an assignment, keyed by private profile id.
 * Refetches (debounced) when a review assignment or submission review in the class changes.
 * Does nothing while `enabled` is false, so a hidden column costs no query.
 */
export function useSelfReviewStatuses(assignmentId: number, enabled: boolean) {
  const { classRealTimeController } = useCourseController();
  const [byStudent, setByStudent] = useState<Map<string, SelfReviewStatusRow>>(() => new Map());
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        setByStudent(new Map((data ?? []).map((row) => [row.student_profile_id, row as SelfReviewStatusRow])));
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
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribers.forEach((unsubscribe) => unsubscribe());
    };
  }, [assignmentId, enabled, classRealTimeController]);

  return { byStudent, isLoading, error };
}
