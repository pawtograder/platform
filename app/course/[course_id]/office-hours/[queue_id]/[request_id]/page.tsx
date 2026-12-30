"use client";

import { LoadingRegion } from "@/components/ui/loading-region";
import { useParams, useRouter } from "next/navigation";
import CurrentRequest from "../currentRequest";
import { useQueueData } from "@/hooks/useQueueData";
import { useEffect, useMemo, useState } from "react";
import { Box, Flex, Spinner, Text, useBreakpointValue } from "@chakra-ui/react";
import { HelpRequestSidebar } from "@/components/help-queue/help-request-sidebar";
import { useHelpRequest, useHelpRequestStudents, useOfficeHoursController } from "@/hooks/useOfficeHoursRealtime";
import { useViewAsStudentDataMask } from "@/hooks/useViewAsStudentDataMask";
import { useCourseFeature } from "@/hooks/useCourseFeatures";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { createClient } from "@/utils/supabase/client";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import { getWaitingQueuePosition } from "@/lib/helpRequestEscalation";
import { markFocusedHelpRequest } from "@/lib/notifications/officeHoursAlertSync";
import { TurnAlertBanner, TurnAlertPrompt, useTurnAlert } from "@/hooks/useTurnAlert";
import { CheckInAlertBanner, useCheckInAlert } from "@/hooks/useEscalationAlert";

type LoadState = "pending" | "loaded" | "not_found" | "error";

export default function RequestDetailPage() {
  const { queue_id, course_id, request_id } = useParams();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const isDesktop = useBreakpointValue({ base: false, lg: true }) ?? false;
  const showFullSidebar = isDesktop && sidebarOpen;

  const { queueRequests, userRequests } = useQueueData({
    courseId: Number(course_id),
    queueId: Number(queue_id)
  });

  const requestIdNum = Number(request_id);

  // Find the specific request - could be from user's requests or queue requests
  const request = useMemo(() => {
    return userRequests.find((req) => req.id === requestIdNum) || queueRequests.find((req) => req.id === requestIdNum);
  }, [userRequests, queueRequests, requestIdNum]);

  // The realtime-backed help_requests controller is populated by an
  // initial query plus realtime INSERT broadcasts. If a user lands here
  // via a deep link, a freshly-created request whose realtime broadcast
  // hasn't arrived yet, or a navigation that races the initial query,
  // `request` is undefined and we used to render a flat "Request not
  // found." — which is wrong for the loading case and surfaces as an
  // e2e flake. Distinguish "not yet loaded" from "definitively missing"
  // by issuing a one-shot single-row fetch on mount; only flip to
  // not_found once that fetch has resolved and the row is still absent.
  // The fetch writes through the controller's cache, so the existing
  // useQueueData / useHelpRequests hooks pick it up via their normal
  // notification path.
  const controller = useOfficeHoursController();
  const [loadState, setLoadState] = useState<LoadState>(request ? "loaded" : "pending");
  useEffect(() => {
    if (request) {
      setLoadState("loaded");
      return;
    }
    let cancelled = false;
    setLoadState("pending");
    controller.helpRequests
      .invalidate(requestIdNum)
      .then(() => {
        if (cancelled) return;
        // `invalidate` resolves successfully both when the row was found
        // (and added to cache — `useQueueData` will pick it up via its
        // listener and the effect will re-run with `request` truthy)
        // AND when the row was not found (single() returned data:null
        // without an explicit error, e.g. RLS filtered it out). Only
        // flip to "not_found" if the row really isn't in cache; never
        // flip a transient "not_found" between the cache write and the
        // re-render, which would cause a flash of the error state.
        if (!controller.helpRequests.getById(requestIdNum).data) {
          setLoadState("not_found");
        }
      })
      .catch(() => {
        // Distinct from "not_found": this fires when the REST round-trip
        // itself fails (network blip, auth glitch, 5xx). Rendering
        // "Request not found." in those cases is misleading — the row
        // may very well exist, we just couldn't fetch it.
        if (!cancelled) setLoadState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [request, controller, requestIdNum]);

  // View-as student: if the masqueraded student isn't a member of this (private) request,
  // `useQueueData` masks it out so `request` stays undefined — but `invalidate` above
  // populates the cache under the instructor's auth, so getById() is truthy and loadState
  // never reaches "not_found". That left the page spinning forever. Detect the masked-out
  // case from the unmasked cached row and render the same placeholder HelpRequestChat uses.
  const rawRequest = useHelpRequest(requestIdNum);
  const allHelpRequestStudents = useHelpRequestStudents();
  const { isMasking, filterHelpRequest } = useViewAsStudentDataMask();
  const memberProfileIds = useMemo(
    () => allHelpRequestStudents.filter((s) => s.help_request_id === requestIdNum).map((s) => s.profile_id),
    [allHelpRequestStudents, requestIdNum]
  );
  const hiddenFromMasquerade = isMasking && rawRequest != null && !filterHelpRequest(rawRequest, memberProfileIds);

  // A user who is enrolled in two courses can put a request id from the other course into this
  // course's URL. useHelpRequest fetches the request by id only, and the invalidate() call above
  // puts that row into this course's cache. If the URL also has the other course's queue id,
  // queueRequests includes the row too, because useQueueData filters on help_queue only. So check
  // the course on whichever row the page found, and treat a request from another course as not
  // found.
  const foundRequest = request ?? rawRequest;
  const inOtherCourse = foundRequest != null && foundRequest.class_id !== Number(course_id);

  // queueRequests leaves out resolved and closed requests, and userRequests only has requests
  // this user is on. So a resolved or closed request can be in neither list, and the page used
  // to spin forever (#1080). In that case, show the cached row instead. Don't show it if view-as
  // hides it from this student.
  const shownRequest = inOtherCourse
    ? undefined
    : (request ?? (hiddenFromMasquerade ? undefined : (rawRequest ?? undefined)));

  // If the URL has the wrong queue id, for example from an old or hand-edited link, go to the
  // same request under its own queue. Otherwise the sidebar and the queue position would use
  // the wrong queue.
  const router = useRouter();
  const correctQueueId = shownRequest && shownRequest.help_queue !== Number(queue_id) ? shownRequest.help_queue : null;
  useEffect(() => {
    if (correctQueueId != null) {
      router.replace(`/course/${course_id}/office-hours/${correctQueueId}/${requestIdNum}`);
    }
  }, [correctQueueId, course_id, requestIdNum, router]);

  // Count only waiting (`open`) requests so the displayed queue position and the turn alert
  // always agree (requests already being helped are no longer waiting in line).
  const waitingPosition = useMemo(
    () => getWaitingQueuePosition(shownRequest, queueRequests),
    [shownRequest, queueRequests]
  );

  const { private_profile_id } = useClassProfiles();
  // Ask the database whether this student is on the request. The realtime membership list can lag behind
  // a request that was just created, so it isn't reliable for this check. Students can read their own rows.
  // The result is stored with the request and profile it was computed for, so it can't be used after either changes.
  // The realtime list is still the signal for rechecking: when it changes its mind about this viewer, someone
  // was added to or removed from the request, so the database answer is read again.
  const realtimeSaysMember = private_profile_id != null && memberProfileIds.includes(private_profile_id);
  const [memberCheck, setMemberCheck] = useState<{ requestId: number; profileId: string; isMember: boolean } | null>(
    null
  );
  const isRequestMember =
    memberCheck !== null &&
    memberCheck.requestId === requestIdNum &&
    memberCheck.profileId === private_profile_id &&
    memberCheck.isMember;
  useEffect(() => {
    if (private_profile_id == null || !Number.isFinite(requestIdNum)) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // A recheck starts from unknown rather than from the last answer. Someone was added to or
    // removed from the request, so the stored answer may be wrong, and if the read fails it would
    // otherwise stand: a student removed from a request would keep getting its alerts.
    setMemberCheck(null);
    const read = async (attempt: number) => {
      const { data, error } = await createClient()
        .from("help_request_students")
        .select("profile_id")
        .eq("help_request_id", requestIdNum)
        .eq("profile_id", private_profile_id);
      if (cancelled) return;
      if (error) {
        // A failed read is not an answer. Recording "not a member" here would turn the alert off
        // for the rest of the visit, because this effect only reruns when the request, the profile
        // or the realtime list changes. Leave membership unknown, which keeps the alert off, and
        // try again with a widening gap.
        retry = setTimeout(() => read(attempt + 1), Math.min(30_000, 1_000 * 2 ** attempt));
        return;
      }
      setMemberCheck({ requestId: requestIdNum, profileId: private_profile_id, isMember: data.length > 0 });
    };
    read(0);
    return () => {
      cancelled = true;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [private_profile_id, requestIdNum, realtimeSaysMember]);
  const turnAlertsOn = useCourseFeature(COURSE_FEATURES.OFFICE_HOURS_TURN_ALERT, false);
  const turnMessage = useTurnAlert({
    // The help drawer moves between requests without remounting this page, so the alert needs to
    // know when it is looking at a different one.
    subject: `${private_profile_id ?? "unknown"}:${requestIdNum}`,
    status: shownRequest?.status,
    assignee: shownRequest?.assignee,
    position: waitingPosition,
    enabled: turnAlertsOn && isRequestMember
  });

  // Same membership gate as the turn alert: only a student on the request hears about its check-in.
  const escalationAlertsOn = useCourseFeature(COURSE_FEATURES.OFFICE_HOURS_ESCALATION_ALERT, false);
  const checkInMessage = useCheckInAlert({
    subject: `${private_profile_id ?? "unknown"}:${requestIdNum}`,
    status: shownRequest?.status,
    checkInExpiresAt: shownRequest?.check_in_expires_at,
    enabled: escalationAlertsOn && isRequestMember
  });

  // Advertise when this detail tab is actively focused so other background course tabs suppress
  // redundant browser notifications and audio for the request the student is already viewing.
  useEffect(() => {
    if (!isRequestMember || !Number.isFinite(requestIdNum) || (!turnAlertsOn && !escalationAlertsOn)) return;
    const syncFocus = () => {
      markFocusedHelpRequest(!document.hidden && document.hasFocus() ? requestIdNum : null);
    };
    syncFocus();
    const heartbeat = setInterval(syncFocus, 30_000);
    document.addEventListener("visibilitychange", syncFocus);
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    return () => {
      clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", syncFocus);
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
      markFocusedHelpRequest(null);
    };
  }, [isRequestMember, requestIdNum, turnAlertsOn, escalationAlertsOn]);

  if (!shownRequest || correctQueueId != null) {
    if (inOtherCourse) {
      return <div>Request not found.</div>;
    }
    if (hiddenFromMasquerade) {
      return (
        <Flex justify="center" align="center" py={12}>
          <Text fontSize="sm" color="fg.muted">
            This help request isn&apos;t visible from the student view.
          </Text>
        </Flex>
      );
    }
    if (loadState === "not_found") {
      return <div>Request not found.</div>;
    }
    if (loadState === "error") {
      return <div>Unable to load this request right now. Please try again in a moment.</div>;
    }
    return (
      <LoadingRegion label="Loading help request…">
        <Flex justify="center" align="center" py={12}>
          <Spinner />
        </Flex>
      </LoadingRegion>
    );
  }

  return (
    <Flex direction="row" gap={{ base: 3, lg: 6 }} align="stretch">
      <Box
        flex={{ lg: showFullSidebar ? 4 : "unset" }}
        width={{ base: "52px", lg: showFullSidebar ? "auto" : "52px" }}
        minW={0}
      >
        <HelpRequestSidebar
          requestId={Number(request_id)}
          isOpen={showFullSidebar}
          onToggle={() => {
            if (!isDesktop) return;
            setSidebarOpen((v) => !v);
          }}
          queueId={Number(queue_id)}
          isManageMode={false}
        />
      </Box>
      <Box flex={{ lg: 8 }} minW={0}>
        <TurnAlertPrompt enabled={turnAlertsOn} />
        <TurnAlertBanner message={turnMessage} />
        <CheckInAlertBanner message={checkInMessage} />
        <CurrentRequest request={shownRequest} position={waitingPosition} />
      </Box>
    </Flex>
  );
}
