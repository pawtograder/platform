"use client";

import { useEffect, useMemo, useState } from "react";
import { useCourse } from "@/hooks/useCourseController";
import {
  useHelpQueueAssignments,
  useHelpQueues,
  useHelpRequests,
  useOfficeHoursController
} from "@/hooks/useOfficeHoursRealtime";
import { computeQueueHealth, type QueueHealth } from "@/lib/queueHealth";
import { parseQueueHealthThresholds, type QueueHealthThresholds } from "@/lib/queueHealthThresholds";

export type { QueueHealth } from "@/lib/queueHealth";
export type { QueueHealthThresholds } from "@/lib/queueHealthThresholds";
export { DEFAULT_QUEUE_HEALTH_THRESHOLDS } from "@/lib/queueHealthThresholds";

/** How often the wait times count up. It only moves the clock; it sends no request. */
const CLOCK_TICK_MS = 15_000;
/** How long to wait before refetching a table whose first load failed. */
const LOAD_RETRY_MS = 15_000;
/**
 * How often a hidden tab catches the queue tables up. A background tab stops renewing its realtime
 * lease after about ten minutes, so broadcasts stop arriving there, and without this the red-queue
 * alert never fires from a hidden tab. 30 s is the interval the old RPC poll used.
 */
export const HIDDEN_CATCH_UP_MS = 30_000;

/**
 * Health numbers for every active queue in the class, keyed by queue id, plus the class's
 * thresholds for the colors. Computed in the browser from the office-hours TableControllers, so
 * the counts change as soon as a realtime broadcast arrives. A visible tab makes no extra database
 * calls for them; a hidden one catches the tables up every 30 s (see HIDDEN_CATCH_UP_MS).
 */
export function useQueueHealth(enabled: boolean = true): {
  byQueue: Record<number, QueueHealth>;
  thresholds: QueueHealthThresholds;
} {
  // The limits come from the course, which the classes realtime update keeps current.
  const course = useCourse();
  const thresholds = useMemo(() => parseQueueHealthThresholds(course?.office_hours_health_thresholds), [course]);
  const queues = useHelpQueues();
  const requests = useHelpRequests();
  const assignments = useHelpQueueAssignments();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const controller = useOfficeHoursController();
  // Wait for all three tables' first load. Otherwise the red-queue alert would take a half-loaded
  // snapshot as its baseline and then announce queues that were already red.
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // A new controller has its own tables to wait for.
    setLoaded(false);
    const tables = [controller.helpQueues, controller.helpRequests, controller.helpQueueAssignments] as const;
    const settle = (pending: readonly Promise<void>[]) => {
      Promise.allSettled(pending).then((results) => {
        if (cancelled) return;
        const failed = results.map((r) => r.status === "rejected");
        if (!failed.includes(true)) {
          setLoaded(true);
          return;
        }
        // A failed first load leaves readyPromise rejected for good, so refetch just the tables
        // that failed and try again.
        retry = setTimeout(() => {
          if (cancelled) return;
          settle(tables.map((table, i) => (failed[i] ? table.refetchAll() : Promise.resolve())));
        }, LOAD_RETRY_MS);
      });
    };
    settle(tables.map((table) => table.readyPromise));
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
    };
  }, [controller, enabled]);

  // While the tab is hidden, fetch the rows that changed since the last one each table holds. A
  // visible tab gets them by realtime, and a tab shown again reconnects and catches up by itself.
  useEffect(() => {
    if (!enabled || !loaded) return;
    let inFlight = false;
    const catchUp = () => {
      if (document.visibilityState !== "hidden" || inFlight) return;
      inFlight = true;
      const tables = [controller.helpQueues, controller.helpRequests, controller.helpQueueAssignments];
      void Promise.allSettled(tables.map((table) => table.catchUpSinceWatermark())).finally(() => {
        inFlight = false;
      });
    };
    const timer = setInterval(catchUp, HIDDEN_CATCH_UP_MS);
    return () => clearInterval(timer);
  }, [controller, enabled, loaded]);

  useEffect(() => {
    if (!enabled) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, [enabled]);

  const byQueue = useMemo(
    () => (enabled && loaded ? computeQueueHealth(queues, requests, assignments, nowMs) : {}),
    [enabled, loaded, queues, requests, assignments, nowMs]
  );

  return useMemo(() => ({ byQueue, thresholds }), [byQueue, thresholds]);
}
