"use client";

import { Box, Button, Text } from "@chakra-ui/react";
import { useEffect, useRef, useState } from "react";
import { getNotificationManager } from "@/lib/notifications/NotificationManager";
import {
  claimCrossTabAlert,
  isHelpRequestFocusedInOtherTab,
  runWithCrossTabAlertClaim
} from "@/lib/notifications/officeHoursAlertSync";

// Shared title-marker state so overlapping alerts from the detail page and course-wide hooks
// capture the clean document title once and restore it cleanly without leaving `(!)` behind.
let markedOriginalTitle: string | null = null;
let activeTitleListeners = 0;

function restoreMarkedTitle() {
  if (markedOriginalTitle !== null && !document.hidden && document.hasFocus()) {
    document.title = markedOriginalTitle;
    markedOriginalTitle = null;
  }
}

function markDocumentTitle() {
  if (markedOriginalTitle === null) {
    markedOriginalTitle = document.title;
  }
  document.title = `(!) ${markedOriginalTitle}`;
}

function useTurnTitleRestore(enabled: boolean) {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    if (activeTitleListeners === 0) {
      document.addEventListener("visibilitychange", restoreMarkedTitle);
      window.addEventListener("focus", restoreMarkedTitle);
    }
    activeTitleListeners += 1;
    return () => {
      activeTitleListeners = Math.max(0, activeTitleListeners - 1);
      if (activeTitleListeners === 0) {
        document.removeEventListener("visibilitychange", restoreMarkedTitle);
        window.removeEventListener("focus", restoreMarkedTitle);
        markedOriginalTitle = null;
      }
    };
  }, [enabled]);
}

type TurnAlertInput = {
  /**
   * Who and what the alert is tracking, as one string. The page that uses this hook stays mounted
   * when the student opens a different request from the help drawer, so the remembered state has
   * to be thrown away when this changes. Otherwise request A's "open" would be compared against
   * request B's "in_progress" and the student would be told a TA picked up a request nobody did.
   */
  subject: string;
  /** The student's request status, or undefined while it loads. */
  status: string | undefined;
  /** The TA working on the request, if any. */
  assignee: string | null | undefined;
  /** 1-based place in the queue, or 0 when the request isn't waiting. */
  position: number;
  /** Whether the course has turned the alert on. */
  enabled: boolean;
};

/**
 * Tells a student when their turn comes up, while their tab is in the background:
 * the title gets a marker, and a browser notification shows if the student allowed them.
 *
 * Nothing fires on the first render, so a page that loads with the request already picked up
 * or already next does not alert.
 */
export function useTurnAlert({ subject, status, assignee, position, enabled }: TurnAlertInput): string | null {
  const previous = useRef<{ subject: string; status?: string; assignee?: string | null; position: number } | null>(
    null
  );
  const [inPageMessage, setInPageMessage] = useState<string | null>(null);

  useTurnTitleRestore(enabled);

  useEffect(() => {
    if (!inPageMessage) return;
    const timer = setTimeout(() => setInPageMessage(null), 8000);
    return () => clearTimeout(timer);
  }, [inPageMessage]);

  useEffect(() => {
    if (status === undefined) return;
    // State remembered for a different request, or a different student, says nothing about this
    // one, so it counts as no state at all and this render becomes the new starting point.
    const before = previous.current?.subject === subject ? previous.current : null;
    // While alerts are off, which on this page means the membership check hasn't come back yet,
    // record the first state seen and then leave it alone. Overwriting it would swallow a pickup
    // that happened during that window: once alerts switch on, the request would already look
    // in_progress and read as the state the page started in. Not recording anything would lose
    // the starting state instead, and a request that was picked up before the page opened would
    // alert. With alerts on, every render moves it forward as usual.
    if (enabled || before === null) previous.current = { subject, status, assignee, position };
    if (!enabled || !before) return;

    const pickedUp = before.status === "open" && status === "in_progress" && Boolean(assignee);
    const nextInLine = status === "open" && position === 1 && before.position > 1;
    if (!pickedUp && !nextInLine) return;

    const message = pickedUp ? "A TA picked up your request." : "You're next in line.";
    const requestKey = subject.split(":").pop() ?? subject;
    const requestId = Number(requestKey);
    const eventKey = pickedUp ? `turn-pickup:${requestKey}:${assignee ?? ""}` : `turn-next:${requestKey}`;
    const away = document.hidden || !document.hasFocus();
    if (away) {
      if (Number.isSafeInteger(requestId) && isHelpRequestFocusedInOtherTab(requestId)) return;
      runWithCrossTabAlertClaim(eventKey, () => {
        if (!document.hidden && document.hasFocus()) {
          setInPageMessage(message);
          return;
        }
        // Notify before adding the marker, so the shared manager saves the clean title and restores it.
        // Goes through the shared notification manager, so it gets the same sound, title flash, favicon badge,
        // and preferences as the other office hours alerts.
        getNotificationManager().notify({
          title: "Office hours",
          body: message,
          tag: "office-hours-turn",
          persistent: true
        });
        markDocumentTitle();
      });
    } else {
      claimCrossTabAlert(eventKey);
      setInPageMessage(message);
    }
  }, [enabled, subject, status, assignee, position]);

  // A message about the request the student just left doesn't belong on the one they opened.
  useEffect(() => setInPageMessage(null), [subject]);

  return inPageMessage;
}

/** One student request as far as the course-wide turn alert is concerned. */
export type TurnAlertWatchItem = {
  id: number;
  status: string;
  assignee: string | null;
  position: number;
  /** Whether the viewer is confirmed as a member of this request (defaults to true). */
  isMember?: boolean;
};

type CourseTurnAlertsInput = {
  /** Requests visible to the student; non-member rows seed baseline without alerting. */
  requests: readonly TurnAlertWatchItem[];
  /** Whether the course has turned the turn alert on. */
  enabled: boolean;
  /** True while the initial membership table fetch is still in flight. */
  membershipPending?: boolean;
  /** Request id currently open on the request detail page (which mounts its own turn alert). */
  suppressedRequestId?: number | null;
  /** Called when an alert fires while the student is actively looking at another course page. */
  onInPageAlert?: (message: string) => void;
};

/**
 * Course-wide version of `useTurnAlert`: watches visible requests from the course layout so
 * background notifications and tab-title markers still fire while browsing other pages.
 * Holds the initial baseline while the feature flag or membership lookup for a request is still
 * loading so transitions during that window still alert once confirmed, while advancing the
 * baseline for confirmed non-members so joining an existing request later never replays historical
 * pickups. Skips alerts for `suppressedRequestId` (while still updating its baseline) to avoid
 * duplicates when the student is already viewing that request's dedicated page.
 */
export function useCourseTurnAlerts({
  requests,
  enabled,
  membershipPending = false,
  suppressedRequestId = null,
  onInPageAlert
}: CourseTurnAlertsInput): void {
  const seen = useRef<Map<number, { status: string; assignee: string | null; position: number }>>(new Map());
  const onInPageAlertRef = useRef(onInPageAlert);
  onInPageAlertRef.current = onInPageAlert;

  useTurnTitleRestore(enabled);

  useEffect(() => {
    const previous = seen.current;
    const triggered: { id: number; priority: number; message: string; eventKey: string }[] = [];
    for (const request of requests) {
      const isSuppressed = request.id === suppressedRequestId;
      const isMember = request.isMember ?? true;
      const active = enabled && isMember;
      const holdBaseline = !enabled || (membershipPending && !isMember);
      const before = previous.get(request.id);
      if (!holdBaseline || isSuppressed || before === undefined) {
        previous.set(request.id, {
          status: request.status,
          assignee: request.assignee,
          position: request.position
        });
      }
      if (!active || isSuppressed || before === undefined) continue;

      const pickedUp = before.status === "open" && request.status === "in_progress" && Boolean(request.assignee);
      const nextInLine = request.status === "open" && request.position === 1 && before.position > 1;
      if (pickedUp) {
        triggered.push({
          id: request.id,
          priority: 2,
          message: "A TA picked up your request.",
          eventKey: `turn-pickup:${request.id}:${request.assignee ?? ""}`
        });
      } else if (nextInLine) {
        triggered.push({
          id: request.id,
          priority: 1,
          message: "You're next in line.",
          eventKey: `turn-next:${request.id}`
        });
      }
    }
    if (previous.size > requests.length) {
      const live = new Set(requests.map((r) => r.id));
      for (const id of previous.keys()) if (!live.has(id)) previous.delete(id);
    }
    if (!enabled || triggered.length === 0) return;

    triggered.sort((a, b) => b.priority - a.priority);
    const away = document.hidden || !document.hasFocus();
    if (away) {
      const eligible = triggered.filter((item) => !isHelpRequestFocusedInOtherTab(item.id));
      for (const item of eligible) {
        runWithCrossTabAlertClaim(item.eventKey, () => {
          if (!document.hidden && document.hasFocus()) {
            onInPageAlertRef.current?.(item.message);
            return;
          }
          getNotificationManager().notify({
            title: "Office hours",
            body: item.message,
            tag: `office-hours-turn-${item.id}`,
            persistent: true
          });
          markDocumentTitle();
        });
      }
    } else {
      const shownMessages = new Set<string>();
      for (const item of triggered) {
        claimCrossTabAlert(item.eventKey);
        if (!shownMessages.has(item.message)) {
          shownMessages.add(item.message);
          onInPageAlertRef.current?.(item.message);
        }
      }
    }
  }, [requests, enabled, membershipPending, suppressedRequestId]);
}

/** Shows the turn alert on the page itself, for a student who is already looking at it. */
export function TurnAlertBanner({ message }: { message: string | null }) {
  // Same live region as CheckInAlertBanner, mounted for the same reason.
  return (
    <Box role="status" mb={message ? 3 : 0}>
      {message && (
        <Text fontSize="sm" fontWeight="semibold" color="fg" bg="bg.emphasized" px={3} py={2} borderRadius="md">
          {message}
        </Text>
      )}
    </Box>
  );
}

/** Offers the student the browser notification permission the turn alert uses. */
export function TurnAlertPrompt({ enabled }: { enabled: boolean }) {
  const [permission, setPermission] = useState<NotificationPermission | "unsupported" | null>(null);

  useEffect(() => {
    setPermission(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
  }, []);

  if (!enabled || permission === null || permission === "unsupported" || permission === "granted") return null;

  if (permission === "denied") {
    return (
      <Text fontSize="sm" color="fg.muted" mb={3}>
        Browser alerts are blocked for this site. Turn them on in your browser&apos;s site settings to get a
        notification when your turn comes up.
      </Text>
    );
  }

  return (
    <Button
      size="sm"
      variant="outline"
      mb={3}
      onClick={async () => setPermission(await Notification.requestPermission())}
    >
      Turn on browser alerts for my turn
    </Button>
  );
}
