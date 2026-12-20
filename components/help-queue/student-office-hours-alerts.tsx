"use client";

import { toaster } from "@/components/ui/toaster";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { useCourseFeature, useFeatureEnabled } from "@/hooks/useCourseFeatures";
import { useCourseCheckInAlerts } from "@/hooks/useEscalationAlert";
import {
  useHelpRequestStudents,
  useOfficeHoursController,
  useStudentVisibleHelpRequests
} from "@/hooks/useOfficeHoursRealtime";
import { useCourseTurnAlerts } from "@/hooks/useTurnAlert";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import { getWaitingQueuePositionsById, parseOfficeHoursRequestPageId } from "@/lib/helpRequestEscalation";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * Course-wide office hours browser alerts (check-in opened + turn alerts) and private-request
 * membership cache sync for students. Mounted in the course layout alongside
 * EscalationCheckInDialog so students on other course pages receive background alerts and stay
 * synchronized when added to or removed from private group requests.
 */
export function StudentOfficeHoursAlerts() {
  const { role, private_profile_id, isReadOnly } = useClassProfiles();
  const officeHoursEnabled = useFeatureEnabled(COURSE_FEATURES.OFFICE_HOURS);
  const turnAlertsOn = useCourseFeature(COURSE_FEATURES.OFFICE_HOURS_TURN_ALERT, false);
  const escalationAlertsOn = useCourseFeature(COURSE_FEATURES.OFFICE_HOURS_ESCALATION_ALERT, false);

  if (role.role !== "student" || !officeHoursEnabled || isReadOnly || !private_profile_id) {
    return null;
  }
  return (
    <StudentOfficeHoursSyncAndAlerts
      key={`${role.class_id}:${private_profile_id}`}
      classId={role.class_id}
      profileId={private_profile_id}
      turnAlertsOn={turnAlertsOn}
      escalationAlertsOn={escalationAlertsOn}
    />
  );
}

function useTableReady(table: { ready?: boolean; readyPromise?: Promise<void> } | undefined): boolean {
  const [ready, setReady] = useState(() => table?.ready ?? true);
  useEffect(() => {
    if (!table || table.ready !== false) {
      setReady(true);
      return;
    }
    setReady(false);
    let cancelled = false;
    table.readyPromise
      ?.then(() => {
        if (!cancelled) setReady(true);
      })
      .catch(() => {
        // Leave pending on fetch failure.
      });
    return () => {
      cancelled = true;
    };
  }, [table]);
  return ready;
}

function StudentOfficeHoursSyncAndAlerts({
  classId,
  profileId,
  turnAlertsOn,
  escalationAlertsOn
}: {
  classId: number;
  profileId: string;
  turnAlertsOn: boolean;
  escalationAlertsOn: boolean;
}) {
  const controller = useOfficeHoursController();
  const helpRequests = useStudentVisibleHelpRequests();
  const helpRequestStudents = useHelpRequestStudents();
  const membershipReady = useTableReady(controller?.helpRequestStudents);
  const requestsReady = useTableReady(controller?.helpRequests);

  const classRequests = useMemo(
    () => helpRequests.filter((request) => request.class_id === classId),
    [helpRequests, classId]
  );

  const memberRequestIds = useMemo(
    () =>
      new Set(
        helpRequestStudents
          .filter((student) => student.profile_id === profileId)
          .map((student) => student.help_request_id)
      ),
    [helpRequestStudents, profileId]
  );

  // Keep `helpRequests` synchronized with live user-channel membership changes for private rows
  // and realtime reconnects, independent of opt-in alert flags (also needed by
  // FloatingHelpRequestWidget and EscalationCheckInDialog):
  // - When added to an existing private request (absent from the initial RLS load), refetch it
  //   (retrying transient failures with backoff while membership remains active).
  // - When removed from a cached (or in-flight) private request, refetch it (retrying transient
  //   failures with backoff) so TableController evicts the row if RLS no longer grants visibility.
  // - When `helpRequestStudents` completes a reconnect refetch, refresh all cached member requests
  //   so transitions that occurred while offline still fire alerts and open check-ins.
  const inFlightJoinIds = useRef<Set<number>>(new Set());
  const inFlightEvictionIds = useRef<Set<number>>(new Set());
  const retryAttempts = useRef<Map<number, number>>(new Map());
  const retryTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());
  const prevMemberRequestIds = useRef<Set<number> | null>(null);
  const latestMemberIds = useRef<Set<number>>(memberRequestIds);
  latestMemberIds.current = memberRequestIds;
  const latestLoadedById = useRef<Map<number, (typeof classRequests)[number]>>(new Map());
  latestLoadedById.current = new Map(classRequests.map((request) => [request.id, request]));
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    const timers = retryTimers.current;
    return () => {
      unmountedRef.current = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    const membershipCtrl = controller?.helpRequestStudents;
    const requestsCtrl = controller?.helpRequests;
    if (!membershipReady || !requestsReady || typeof membershipCtrl?.subscribeToRefetchStatus !== "function") {
      return;
    }
    let wasRefetching = false;
    return membershipCtrl.subscribeToRefetchStatus((isRefetching) => {
      if (isRefetching) {
        wasRefetching = true;
        return;
      }
      if (!wasRefetching) return;
      wasRefetching = false;
      // Explicitly revalidate cached member requests (so a newer unrelated public update advancing
      // the watermark cannot skip a missed resolution/pickup on the student's own ticket), and also
      // refresh the visible queue via refetchAll so waiting positions ahead of the student stay accurate.
      if (typeof requestsCtrl?.refetchByIds === "function" && latestMemberIds.current.size > 0) {
        void requestsCtrl.refetchByIds(Array.from(latestMemberIds.current));
      }
      if (typeof requestsCtrl?.refetchAll === "function") {
        void requestsCtrl.refetchAll();
      }
    });
  }, [membershipReady, requestsReady, controller]);

  // Track membership removals as soon as `helpRequestStudents` is ready — even before `helpRequests`
  // finishes its initial load — so a private row returned by an in-flight initial query after
  // removal is still scheduled for RLS eviction once `requestsReady` becomes true.
  const pendingRemovedIds = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (!membershipReady) return;
    if (prevMemberRequestIds.current !== null) {
      for (const prevId of prevMemberRequestIds.current) {
        if (!memberRequestIds.has(prevId)) {
          pendingRemovedIds.current.add(prevId);
        }
      }
      // When the student newly joins a request (e.g. added to an existing public request whose
      // earlier roster was already cached), reconcile that request's roster to evict any stale
      // members removed before this student joined (#1490).
      if (typeof controller?.refreshStudentsForHelpRequest === "function") {
        for (const id of memberRequestIds) {
          if (!prevMemberRequestIds.current.has(id)) {
            void controller.refreshStudentsForHelpRequest(id);
          }
        }
      }
    }
    for (const id of memberRequestIds) {
      pendingRemovedIds.current.delete(id);
    }
    prevMemberRequestIds.current = new Set(memberRequestIds);
  }, [membershipReady, memberRequestIds, controller]);

  useEffect(() => {
    if (!membershipReady || !requestsReady || typeof controller?.helpRequests?.refetchByIds !== "function") return;
    const loadedById = latestLoadedById.current;
    const joinIdsToFetch: number[] = [];
    const evictionIdsToFetch: number[] = [];

    for (const id of memberRequestIds) {
      if (loadedById.has(id)) {
        retryAttempts.current.delete(id);
        const timer = retryTimers.current.get(id);
        if (timer !== undefined) {
          clearTimeout(timer);
          retryTimers.current.delete(id);
        }
        continue;
      }
      if (!inFlightJoinIds.current.has(id) && !retryTimers.current.has(id)) {
        joinIdsToFetch.push(id);
      }
    }

    for (const removedId of Array.from(pendingRemovedIds.current)) {
      pendingRemovedIds.current.delete(removedId);
      retryAttempts.current.delete(removedId);
      const timer = retryTimers.current.get(removedId);
      if (timer !== undefined) {
        clearTimeout(timer);
        retryTimers.current.delete(removedId);
      }
      if (loadedById.get(removedId)?.is_private && !inFlightEvictionIds.current.has(removedId)) {
        evictionIdsToFetch.push(removedId);
      }
    }

    const isCached = (id: number) =>
      latestLoadedById.current.has(id) ||
      Boolean(typeof controller.helpRequests.getById === "function" && controller.helpRequests.getById(id)?.data);

    const evictRemoved = (ids: number[]) => {
      if (ids.length === 0 || unmountedRef.current) return;
      for (const id of ids) inFlightEvictionIds.current.add(id);
      void Promise.resolve(controller.helpRequests.refetchByIds(ids)).finally(() => {
        for (const id of ids) inFlightEvictionIds.current.delete(id);
        if (unmountedRef.current) return;
        for (const id of ids) {
          if (latestMemberIds.current.has(id) || !isCached(id)) {
            retryAttempts.current.delete(id);
            continue;
          }
          // Transient refetch failure left the stale private row in cache: retry with backoff.
          const attempt = retryAttempts.current.get(id) ?? 0;
          if (attempt < 5 && !retryTimers.current.has(id)) {
            retryAttempts.current.set(id, attempt + 1);
            const delayMs = Math.min(30_000, 1_000 * 2 ** attempt);
            const timer = setTimeout(() => {
              retryTimers.current.delete(id);
              if (!latestMemberIds.current.has(id) && latestLoadedById.current.get(id)?.is_private) {
                evictRemoved([id]);
              }
            }, delayMs);
            retryTimers.current.set(id, timer);
          }
        }
      });
    };

    const fetchMissing = (ids: number[]) => {
      if (ids.length === 0 || unmountedRef.current) return;
      for (const id of ids) inFlightJoinIds.current.add(id);
      void Promise.resolve(controller.helpRequests.refetchByIds(ids)).finally(() => {
        for (const id of ids) inFlightJoinIds.current.delete(id);
        if (unmountedRef.current) return;
        const removedWhileInFlight: number[] = [];
        for (const id of ids) {
          if (!latestMemberIds.current.has(id)) {
            // Membership was revoked while this fetch was in flight: revalidate so any row
            // returned just before removal is evicted under RLS (with retry on failure).
            removedWhileInFlight.push(id);
            continue;
          }
          if (isCached(id)) {
            retryAttempts.current.delete(id);
            continue;
          }
          const attempt = retryAttempts.current.get(id) ?? 0;
          if (attempt < 5 && !retryTimers.current.has(id)) {
            retryAttempts.current.set(id, attempt + 1);
            const delayMs = Math.min(30_000, 1_000 * 2 ** attempt);
            const timer = setTimeout(() => {
              retryTimers.current.delete(id);
              if (latestMemberIds.current.has(id) && !latestLoadedById.current.has(id)) {
                fetchMissing([id]);
              }
            }, delayMs);
            retryTimers.current.set(id, timer);
          }
        }
        if (removedWhileInFlight.length > 0) {
          evictRemoved(removedWhileInFlight);
        }
      });
    };

    if (joinIdsToFetch.length > 0) {
      fetchMissing(joinIdsToFetch);
    }
    if (evictionIdsToFetch.length > 0) {
      evictRemoved(evictionIdsToFetch);
    }
  }, [membershipReady, requestsReady, memberRequestIds, classRequests, controller]);

  // Keep watchers mounted so initial baselines are seeded even while opt-in flags are loading;
  // skip queue sorting unless turn alerts are actually enabled.
  return (
    <StudentOfficeHoursAlertWatchers
      classRequests={classRequests}
      memberRequestIds={memberRequestIds}
      membershipPending={!membershipReady}
      turnAlertsOn={turnAlertsOn}
      escalationAlertsOn={escalationAlertsOn}
    />
  );
}

function StudentOfficeHoursAlertWatchers({
  classRequests,
  memberRequestIds,
  membershipPending,
  turnAlertsOn,
  escalationAlertsOn
}: {
  classRequests: ReturnType<typeof useStudentVisibleHelpRequests>;
  memberRequestIds: Set<number>;
  membershipPending: boolean;
  turnAlertsOn: boolean;
  escalationAlertsOn: boolean;
}) {
  const pathname = usePathname();
  const suppressedRequestId = useMemo(() => parseOfficeHoursRequestPageId(pathname), [pathname]);

  const checkInWatchItems = useMemo(
    () =>
      classRequests.map((request) => ({
        id: request.id,
        status: request.status,
        check_in_expires_at: request.check_in_expires_at,
        isMember: memberRequestIds.has(request.id)
      })),
    [classRequests, memberRequestIds]
  );

  const waitingPositionsById = useMemo(
    () => (turnAlertsOn ? getWaitingQueuePositionsById(classRequests) : new Map<number, number>()),
    [turnAlertsOn, classRequests]
  );

  const turnWatchItems = useMemo(
    () =>
      classRequests.map((request) => ({
        id: request.id,
        status: request.status,
        assignee: request.assignee,
        position: waitingPositionsById.get(request.id) ?? 0,
        isMember: memberRequestIds.has(request.id)
      })),
    [classRequests, waitingPositionsById, memberRequestIds]
  );

  const handleInPageTurnAlert = useCallback((message: string) => {
    toaster.info({
      title: "Office hours",
      description: message
    });
  }, []);

  useCourseCheckInAlerts({
    requests: checkInWatchItems,
    enabled: escalationAlertsOn,
    membershipPending,
    suppressedRequestId
  });

  useCourseTurnAlerts({
    requests: turnWatchItems,
    enabled: turnAlertsOn,
    membershipPending,
    suppressedRequestId,
    onInPageAlert: handleInPageTurnAlert
  });

  return null;
}
