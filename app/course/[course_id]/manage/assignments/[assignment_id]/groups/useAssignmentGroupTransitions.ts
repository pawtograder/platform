import { useCourseController } from "@/hooks/useCourseController";
import TableController, { fetchPostgrestAllPages, useTableControllerTableValues } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import * as Sentry from "@sentry/nextjs";
import { useCallback, useEffect, useMemo, useState } from "react";
import { mayBeRetried } from "./seedJobStatus";
import { useCanTransitionGroups } from "./transitionFields";

const SEED_JOB_SELECT =
  "*, source_repository:repositories!repository_seed_jobs_source_repository_id_fkey(id, repository, assignment_group_id, profile_id)";

type Tables = Database["public"]["Tables"];
export type GroupTransition = Tables["assignment_group_transitions"]["Row"];
export type SeedJob = Tables["repository_seed_jobs"]["Row"] & {
  source_repository: Pick<
    Tables["repositories"]["Row"],
    "id" | "repository" | "assignment_group_id" | "profile_id"
  > | null;
};

type EligibilityRow = Database["public"]["Functions"]["get_assignment_seed_job_retry_eligibility"]["Returns"][number];
/** Which retries the database would accept, by job. A job that is missing can't be retried. */
export type RetryEligibility = ReadonlyMap<number, Pick<EligibilityRow, "can_retry_transfer" | "can_retry_dispatch">>;
const NO_RETRIES: RetryEligibility = new Map();

/** Broadcasts come in bursts while a publish is carried out. */
const ASK_DELAY_MS = 300;
/** Members leave, claims expire and grading gets stuck without a change to the job itself. */
const ASK_AGAIN_MS = 60_000;

/**
 * Asks which copies can be retried, for instructors and admins: the database refuses everybody else. It asks when `jobs`
 * change, when `attempt` does, and every minute, as long as there is a job that could be retried. While an answer is
 * missing or failed, no retry is offered.
 */
export function useRetryEligibility(
  courseId: number,
  assignmentId: number,
  jobs: readonly SeedJob[],
  attempt: number
): RetryEligibility {
  const canTransition = useCanTransitionGroups();
  const shouldAsk = canTransition && jobs.some(mayBeRetried);
  const [eligibility, setEligibility] = useState<RetryEligibility>(NO_RETRIES);
  useEffect(() => {
    if (!shouldAsk) return;
    let cancelled = false;
    let latest = 0;
    const ask = async () => {
      const request = ++latest;
      let answer = NO_RETRIES;
      try {
        const rows = await fetchPostgrestAllPages<EligibilityRow>(
          createClient().rpc("get_assignment_seed_job_retry_eligibility", {
            p_class_id: courseId,
            p_assignment_id: assignmentId
          }),
          [{ column: "seed_job_id" }]
        );
        answer = new Map(rows.map(({ seed_job_id, ...allowed }) => [seed_job_id, allowed]));
      } catch (error) {
        Sentry.captureException(error);
      }
      if (!cancelled && request === latest) setEligibility(answer);
    };
    const first = setTimeout(ask, ASK_DELAY_MS);
    const again = setInterval(() => {
      if (document.visibilityState === "visible") void ask();
    }, ASK_AGAIN_MS);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(again);
    };
  }, [courseId, assignmentId, jobs, attempt, shouldAsk]);
  return shouldAsk ? eligibility : NO_RETRIES;
}

/**
 * The published splits and merges of an assignment, and the repository copies they started (#1278). Both stay current
 * through the staff channel that the course controller already listens to.
 */
export function useAssignmentGroupTransitions(courseId: number, assignmentId: number) {
  const { classRealTimeController } = useCourseController();
  const [controllers, setControllers] = useState<{
    transitions: TableController<"assignment_group_transitions">;
    jobs: TableController<"repository_seed_jobs", typeof SEED_JOB_SELECT>;
  }>();

  useEffect(() => {
    const client = createClient();
    const shared = {
      client,
      classRealTimeController,
      realtimeFilter: { assignment_id: assignmentId },
      // The rows are never deleted one by one, but a reconnecting page may have missed any number of changes.
      enableAutoRefetch: true,
      fullRefetchOnReconnect: true
    };
    const transitions = new TableController({
      ...shared,
      table: "assignment_group_transitions",
      query: client.from("assignment_group_transitions").select("*").eq("assignment_id", assignmentId)
    });
    const jobs = new TableController({
      ...shared,
      table: "repository_seed_jobs",
      query: client.from("repository_seed_jobs").select(SEED_JOB_SELECT).eq("assignment_id", assignmentId),
      selectForSingleRow: SEED_JOB_SELECT
    });
    setControllers({ transitions, jobs });
    return () => {
      transitions.close();
      jobs.close();
    };
  }, [assignmentId, classRealTimeController]);

  const transitionRows = useTableControllerTableValues(controllers?.transitions);
  const jobRows = useTableControllerTableValues(controllers?.jobs);
  // A broadcast can name a row of another assignment, because it carries only IDs.
  const transitions = useMemo(
    () => (transitionRows as GroupTransition[]).filter((t) => t.assignment_id === assignmentId),
    [transitionRows, assignmentId]
  );
  const jobs = useMemo(
    () => (jobRows as unknown as SeedJob[]).filter((j) => j.assignment_id === assignmentId),
    [jobRows, assignmentId]
  );
  const [attempt, setAttempt] = useState(0);
  const retryEligibility = useRetryEligibility(courseId, assignmentId, jobs, attempt);
  /** Reloads both after a write, without waiting for the broadcast, and asks again what can be retried. */
  const refresh = useCallback(async () => {
    await Promise.all([controllers?.transitions.refetchAllAfterWrite(), controllers?.jobs.refetchAllAfterWrite()]);
    setAttempt((n) => n + 1);
  }, [controllers]);
  return { transitions, jobs, retryEligibility, refresh };
}
