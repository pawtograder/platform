"use client";

import { useCourseController } from "@/hooks/useCourseController";
import {
  AssignmentFeedbackSummary,
  feedbackSummaryForColumn,
  StudentSubmissionFeedbackRow,
  summarizeStudentSubmissionFeedback
} from "@/lib/studentSubmissionFeedback";
import { createClient } from "@/utils/supabase/client";
import * as Sentry from "@sentry/nextjs";
import { createContext, useContext, useEffect, useState } from "react";

const REFETCH_DEBOUNCE_MS = 1000;
/** Fallback poll for releases no broadcast reaches while the tab stays open and focused. */
const VISIBLE_POLL_MS = 2 * 60 * 1000;

/**
 * Loads `get_student_submission_feedback` for one student (optionally one assignment) and keeps it
 * fresh when that student's submissions or reviews change (a new active submission, a review release).
 */
export function useStudentSubmissionFeedback({
  classId,
  privateProfileId,
  assignmentId,
  assignmentGroupId,
  scoreProfileId
}: {
  classId: number | null | undefined;
  /** The student whose submissions to list (their individual and group submissions). */
  privateProfileId: string | null | undefined;
  assignmentId?: number | null;
  /** Also list this group's submissions (a group submission's profile_id can be null). */
  assignmentGroupId?: number | null;
  /** Whose per-student total to read from split-graded reviews; defaults to privateProfileId. */
  scoreProfileId?: string | null;
}): Map<number, AssignmentFeedbackSummary> | undefined {
  const [summary, setSummary] = useState<Map<number, AssignmentFeedbackSummary> | undefined>(undefined);
  const [refreshKey, setRefreshKey] = useState(0);
  const courseController = useCourseController();

  useEffect(() => {
    if (!classId || (!privateProfileId && assignmentGroupId == null)) {
      setSummary(undefined);
      return;
    }
    let cancelled = false;
    const supabase = createClient();
    (async () => {
      let data: unknown;
      let error: unknown;
      try {
        ({ data, error } = await supabase.rpc("get_student_submission_feedback", {
          p_class_id: classId,
          ...(privateProfileId ? { p_student_profile_id: privateProfileId } : {}),
          ...(assignmentId != null ? { p_assignment_id: assignmentId } : {}),
          ...(assignmentGroupId != null ? { p_assignment_group_id: assignmentGroupId } : {})
        }));
      } catch (thrown) {
        error = thrown;
      }
      if (cancelled) return;
      if (error) {
        Sentry.captureException(error);
        // Fail open: callers wait for a result before choosing a landing tab, so report "nothing
        // found" rather than leaving them waiting.
        setSummary((prev) => prev ?? new Map());
        return;
      }
      setSummary(
        summarizeStudentSubmissionFeedback(
          (data ?? []) as StudentSubmissionFeedbackRow[],
          scoreProfileId ?? privateProfileId
        )
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [classId, privateProfileId, assignmentId, assignmentGroupId, scoreProfileId, refreshKey]);

  useEffect(() => {
    const realtime = courseController?.classRealTimeController;
    if (!realtime || !classId || (!privateProfileId && assignmentGroupId == null)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setRefreshKey((k) => k + 1), REFETCH_DEBOUNCE_MS);
    };
    // These broadcasts cover grading-review releases and new active submissions. Some releases
    // (e.g. a bulk code-walk release) reach only the staff channel, so a student would never get
    // an event for them; refetching when the tab regains focus, plus a slow poll while it stays
    // visible, covers that case.
    const onVisible = () => {
      if (document.visibilityState === "visible") schedule();
    };
    const unsubscribers = [
      realtime.subscribe({ table: "submissions" }, schedule),
      realtime.subscribe({ table: "submission_reviews" }, schedule)
    ];
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", schedule);
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") schedule();
    }, VISIBLE_POLL_MS);
    return () => {
      if (timer) clearTimeout(timer);
      clearInterval(poll);
      unsubscribers.forEach((unsubscribe) => unsubscribe());
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", schedule);
    };
  }, [courseController, classId, privateProfileId, assignmentGroupId]);

  return summary;
}

const StudentSubmissionFeedbackContext = createContext<Map<number, AssignmentFeedbackSummary> | undefined>(undefined);

/** Fetches feedback for one student once and shares it with every gradebook card below. */
export function StudentSubmissionFeedbackProvider({
  classId,
  privateProfileId,
  children
}: {
  classId: number | null | undefined;
  privateProfileId: string | null | undefined;
  children: React.ReactNode;
}) {
  const summary = useStudentSubmissionFeedback({ classId, privateProfileId });
  return (
    <StudentSubmissionFeedbackContext.Provider value={summary}>{children}</StudentSubmissionFeedbackContext.Provider>
  );
}

/**
 * Feedback summary for a gradebook column that reports on exactly one of `assignmentIds`, from the
 * nearest provider. A column calculated from several assignments gets none, so its aggregate score
 * is never described as one submission's.
 */
export function useAssignmentFeedbackSummary(assignmentIds: number[]): AssignmentFeedbackSummary | undefined {
  return feedbackSummaryForColumn(useContext(StudentSubmissionFeedbackContext), assignmentIds);
}
