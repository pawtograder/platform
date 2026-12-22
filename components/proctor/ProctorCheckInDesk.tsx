"use client";

/**
 * Window 2 of the two-window CBTF desk (docs/cbtf-proctoring/prd.md): the card reader arming banner,
 * the verification pane, and today's Recent Check-Ins, kept in sync across sibling desks through the
 * private Realtime channel `cbtf-center:<id>`.
 *
 * Layout is split-screen first: one stacked column below 960px (beside PrairieTest), two columns at
 * 960px and up.
 *
 * Card serials go from the scanner hook straight into the lookup request and are not stored. The
 * lookup response (photo included) is held in `session` state only.
 *
 * `activeSessionKeyRef` names the lookup on screen. A lookup or check-in that completes after a
 * newer tap, a cancel, or a room change never replaces what is shown: it refreshes the feed and, for
 * a check-in, opens a dismissible strip with that student's seat so the proctor still seats them.
 *
 * A manual lookup needs the verification reason before it runs: the reason is bound into the
 * lookup's verification tokens, and the check-in sends the same value.
 *
 * Student PII on screen is cleared or hidden when the desk sits idle: the confirmation banner and the
 * superseded strip after `photo_idle_clear_seconds`, and the Recent Check-Ins names and NUIDs after
 * five minutes (or at once with Lock Screen) until the proctor unlocks.
 */
import { resolveCenterActorNames } from "@/app/proctor/[center_id]/actions";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import {
  CBTF_SCAN_INPUT_ATTRIBUTE,
  useHidCardScanner,
  type HidScanInfo,
  type HidScannerStatus
} from "@/hooks/useHidCardScanner";
import {
  actorDisplayName,
  CHECK_IN_EVENT_COLUMNS,
  formatNuid,
  formatTimeInZone,
  MANUAL_VERIFICATION_REASONS,
  manualReasonLabel,
  METHOD_LABELS,
  OUTCOME_COLORS,
  parseHidConfig,
  parseLocations,
  startOfTodayInZone,
  undoableReservationIds,
  type CheckInEventListRow,
  type ManualVerificationReason,
  type TestingCenterRow
} from "@/lib/cbtf/display";
import { RealtimeChannelManager } from "@/lib/RealtimeChannelManager";
import { proctorLookupStudent, proctorUndoCheckIn } from "@/lib/edgeFunctions";
import type {
  ProctorCheckInBroadcast,
  ProctorLookupStudentRequest,
  ProctorLookupStudentResponse
} from "@/supabase/functions/_shared/FunctionTypes";
import { createClient } from "@/utils/supabase/client";
import { REALTIME_SUBSCRIBE_STATES } from "@supabase/realtime-js";
import {
  Badge,
  Box,
  Card,
  Flex,
  Grid,
  HStack,
  Input,
  Link,
  NativeSelect,
  Spinner,
  Text,
  VStack
} from "@chakra-ui/react";
import { ExternalLink, Keyboard, Lock, RefreshCw, Unlock, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckInConfirmationBanner,
  StudentVerificationCard,
  type CheckInConfirmation,
  type ClearReason
} from "./StudentVerificationCard";
import { UndoCheckInButton, type UndoAttemptResult } from "./UndoCheckInButton";

type Session =
  | { key: string; status: "loading" }
  | { key: string; status: "error"; message: string }
  | {
      key: string;
      status: "ready";
      lookup: ProctorLookupStudentResponse;
      /** The reason chosen before a manual lookup; null for a card tap. */
      manualReason: ManualVerificationReason | null;
    };

/** Idle time after which the Recent Check-Ins names and NUIDs are masked. */
export const FEED_IDLE_LOCK_MS = 5 * 60 * 1000;

const BANNER: Record<HidScannerStatus, { bg: string; color: string; text: string }> = {
  armed: { bg: "green.solid", color: "green.contrast", text: "CARD READER ARMED — Tap student ID card" },
  paused_input: {
    bg: "blue.solid",
    color: "blue.contrast",
    text: "Scanner paused while typing — press Esc to re-arm"
  },
  window_unfocused: {
    bg: "orange.solid",
    color: "orange.contrast",
    text: "WINDOW UNFOCUSED — Click anywhere in Pawtograder before tapping a card"
  }
};

function newKey() {
  return crypto.randomUUID();
}

export function ProctorCheckInDesk({
  center,
  initialEvents,
  initialActorNames,
  currentUserId
}: {
  center: TestingCenterRow;
  initialEvents: CheckInEventListRow[];
  initialActorNames: Record<string, string>;
  currentUserId: string;
}) {
  const hidConfig = useMemo(() => parseHidConfig(center.hid_config), [center.hid_config]);
  const locations = useMemo(() => parseLocations(center.locations_config), [center.locations_config]);
  const deskCenter = useMemo(
    () => ({
      id: center.id,
      name: center.name,
      time_zone: center.time_zone,
      photo_idle_clear_seconds: center.photo_idle_clear_seconds
    }),
    [center.id, center.name, center.time_zone, center.photo_idle_clear_seconds]
  );

  const [locationId, setLocationId] = useState<string>("");
  const [session, setSession] = useState<Session | null>(null);
  const [confirmation, setConfirmation] = useState<CheckInConfirmation | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualQuery, setManualQuery] = useState("");
  const [manualReason, setManualReason] = useState<ManualVerificationReason | "">("");
  // A check-in that finished after the proctor moved on to the next student.
  const [supersededCheckIn, setSupersededCheckIn] = useState<CheckInConfirmation | null>(null);
  const [feedLocked, setFeedLocked] = useState(false);
  const [events, setEvents] = useState<CheckInEventListRow[]>(initialEvents);
  // Starts from the server render (center staff + today's actors). When an event arrives from someone
  // the page did not know about, such as a proctor added after load, `resolveCenterActorNames` fills
  // the name in.
  const [actorNames, setActorNames] = useState(initialActorNames);
  const requestedNamesFor = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Read through a ref so a refreshed names prop does not re-create the feed callbacks (and with
  // them the Realtime subscription).
  const actorNamesRef = useRef(actorNames);
  actorNamesRef.current = actorNames;
  const [feedLoading, setFeedLoading] = useState(false);
  const [realtimeStatus, setRealtimeStatus] = useState<"connecting" | "live" | "offline">("connecting");
  const activeSessionKeyRef = useRef<string | null>(null);
  // Bumped per Recent Check-Ins request, so a slow, superseded response is dropped.
  const feedReqGenRef = useRef(0);
  // True while the open verification card has a typed, unsubmitted desk note.
  const unsavedNoteRef = useRef(false);
  const onUnsavedNoteChange = useCallback((hasUnsavedNote: boolean) => {
    unsavedNoteRef.current = hasUnsavedNote;
  }, []);
  const scanInputRef = useRef<HTMLInputElement>(null);

  // --- lookups ----------------------------------------------------------------------------------
  const clearSession = useCallback((reason?: ClearReason) => {
    activeSessionKeyRef.current = null;
    unsavedNoteRef.current = false;
    setSession(null);
    if (reason === "idle") toaster.create({ title: "Student photo cleared after inactivity", type: "info" });
  }, []);

  const runLookup = useCallback(async (request: ProctorLookupStudentRequest) => {
    const reasonForSession = request.method === "card_tap" ? null : request.manual_verification_reason;
    if (unsavedNoteRef.current) {
      // The next tap replaces the open card; say so rather than silently dropping the note.
      unsavedNoteRef.current = false;
      toaster.create({
        title: "Replaced unconfirmed verification — unsaved note discarded",
        type: "warning"
      });
    }
    const key = newKey();
    activeSessionKeyRef.current = key;
    setConfirmation(null);
    setSession({ key, status: "loading" });
    try {
      const lookup = await proctorLookupStudent(request, createClient());
      if (activeSessionKeyRef.current !== key) return; // a newer tap or a cancel won
      setSession({ key, status: "ready", lookup, manualReason: reasonForSession });
    } catch (e) {
      if (activeSessionKeyRef.current !== key) return;
      setSession({ key, status: "error", message: getUserFacingErrorMessage(e) });
    }
  }, []);

  const onScan = useCallback(
    (serial: string, info?: HidScanInfo) => {
      if (scanInputRef.current) scanInputRef.current.value = "";
      if (info?.fromTextField) {
        toaster.create({ title: "Card tap detected while typing — routed as card scan", type: "info" });
      }
      void runLookup({
        testing_center_id: center.id,
        method: "card_tap",
        card_serial: serial,
        ...(locationId ? { location_id: locationId } : {})
      });
    },
    [center.id, locationId, runLookup]
  );

  const scanner = useHidCardScanner({ hidConfig, enabled: true, onScan });

  const submitManual = () => {
    const q = manualQuery.trim();
    if (!q) return;
    if (!manualReason) {
      toaster.create({ title: "Choose how you verified identity before looking up", type: "warning" });
      return;
    }
    const base = {
      testing_center_id: center.id,
      manual_verification_reason: manualReason,
      ...(locationId ? { location_id: locationId } : {})
    };
    if (q.includes("@")) {
      void runLookup({ ...base, method: "manual_email", email: q.toLowerCase() });
    } else if (/^[\d\s-]{1,11}$/.test(q)) {
      void runLookup({ ...base, method: "manual_nuid", nuid: q.replace(/[\s-]/g, "") });
    } else {
      toaster.create({ title: "Enter an NUID or an institutional email", type: "warning" });
      return;
    }
    setManualQuery("");
    setManualReason("");
    (document.activeElement as HTMLElement | null)?.blur();
  };

  /** Slow manual entry in the fallback scan input (a fast reader burst is caught by the hook). */
  const submitScanInput = () => {
    const el = scanInputRef.current;
    if (!el) return;
    const raw = el.value;
    el.value = "";
    const trimmed = raw.trim();
    if (trimmed.length < hidConfig.min_length || trimmed.length > hidConfig.max_length) {
      toaster.create({ title: "That is not a valid card number for this reader", type: "warning" });
      return;
    }
    onScan(trimmed);
  };

  // A hidden tab drops the photo (switching to PrairieTest only blurs, and keeps it).
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") clearSession();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [clearSession]);

  // Esc while loading or on an error also clears (the verification card handles its own Esc).
  useEffect(() => {
    if (session?.status === "ready") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      // Esc on an open dropdown closes it; it must not also drop what is on screen.
      if (t?.tagName === "SELECT" || document.activeElement?.tagName === "SELECT") {
        (document.activeElement as HTMLElement | null)?.blur();
        return;
      }
      clearSession();
      setConfirmation(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session?.status, clearSession]);

  // --- recent check-ins + realtime ---------------------------------------------------------------
  const refetchEvents = useCallback(async () => {
    const gen = ++feedReqGenRef.current;
    setFeedLoading(true);
    try {
      const { data, error } = await createClient()
        .from("proctor_check_in_events")
        .select(CHECK_IN_EVENT_COLUMNS)
        .eq("testing_center_id", center.id)
        .in("action", ["check_in", "undo_check_in"])
        .gte("created_at", startOfTodayInZone(center.time_zone))
        .order("created_at", { ascending: false })
        .limit(50);
      if (gen !== feedReqGenRef.current) return; // a newer refresh was started
      if (error) throw error;
      const rows = (data ?? []) as CheckInEventListRow[];
      setEvents(rows);
      const unknown = rows
        .filter((r) => !r.actor_name_snapshot)
        .map((r) => r.actor_user_id)
        .filter(
          (id): id is string =>
            id !== null && id !== currentUserId && !(id in actorNamesRef.current) && !requestedNamesFor.current.has(id)
        );
      const missing = [...new Set(unknown)];
      if (missing.length > 0) {
        missing.forEach((id) => requestedNamesFor.current.add(id));
        resolveCenterActorNames(center.id, missing).then(
          (names) => {
            if (mountedRef.current && Object.keys(names).length > 0) setActorNames((prev) => ({ ...prev, ...names }));
          },
          () => {
            // Allow a later refresh to ask again; the feed shows "another proctor" meanwhile.
            missing.forEach((id) => requestedNamesFor.current.delete(id));
          }
        );
      }
    } catch (e) {
      if (gen !== feedReqGenRef.current) return;
      toaster.create({
        title: "Could not refresh recent check-ins",
        description: getUserFacingErrorMessage(e),
        type: "error"
      });
    } finally {
      if (gen === feedReqGenRef.current) setFeedLoading(false);
    }
  }, [center.id, center.time_zone, currentUserId]);

  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefetch = useCallback(() => {
    if (refetchTimer.current) clearTimeout(refetchTimer.current);
    refetchTimer.current = setTimeout(() => void refetchEvents(), 100);
  }, [refetchEvents]);

  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    let cancelled = false;
    const manager = RealtimeChannelManager.getInstance();
    // subscribe() joins the private channel and registers the subscriber lease that safe_broadcast
    // checks; without the lease the edge functions' delta is never sent.
    void manager
      .subscribe(
        `cbtf-center:${center.id}`,
        createClient(),
        (message) => {
          const payload = message as unknown as Partial<ProctorCheckInBroadcast>;
          if (payload?.type === "check_in_event") scheduleRefetch();
        },
        (_channel, status) => {
          if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) {
            setRealtimeStatus("live");
            // Catch up on anything sent while we were not subscribed.
            scheduleRefetch();
          } else {
            setRealtimeStatus("offline");
          }
        }
      )
      .then((unsub) => {
        if (cancelled) unsub();
        else unsubscribe = unsub;
      });
    // Lease registration also fires after reconnects; refresh then too.
    const offLease = manager.subscribeToChannelLease(`cbtf-center:${center.id}`, () => {
      setRealtimeStatus("live");
      scheduleRefetch();
    });
    return () => {
      cancelled = true;
      offLease();
      unsubscribe?.();
      if (refetchTimer.current) clearTimeout(refetchTimer.current);
    };
  }, [center.id, scheduleRefetch]);

  const undoable = useMemo(() => undoableReservationIds(events), [events]);

  const undo = useCallback(
    async (reservationId: string, reason: string, clientRequestId: string): Promise<UndoAttemptResult> => {
      try {
        const res = await proctorUndoCheckIn(
          {
            testing_center_id: center.id,
            reservation_id: reservationId,
            client_request_id: clientRequestId,
            reason
          },
          createClient()
        );
        if (res.outcome === "success") {
          toaster.create({ title: "Check-in undone", type: "success" });
          setConfirmation((c) => (c?.reservationId === reservationId ? null : c));
          setSupersededCheckIn((c) => (c?.reservationId === reservationId ? null : c));
          scheduleRefetch();
          return "done";
        }
        toaster.create({
          title: res.outcome === "rejected" ? "PrairieTest refused the undo" : "PrairieTest unreachable",
          description: res.message ?? res.error_code ?? "Undo it from the PrairieTest window.",
          type: "error"
        });
        scheduleRefetch();
        return res.outcome === "rejected" ? "rejected" : "retry";
      } catch (e) {
        toaster.create({
          title: "Undo failed",
          description: getUserFacingErrorMessage(e),
          type: "error"
        });
        return "retry";
      }
    },
    [center.id, scheduleRefetch]
  );

  const onCheckedIn = useCallback(
    (originSessionKey: string, c: CheckInConfirmation) => {
      // Always: the feed shows every check-in, including one whose card has since been replaced.
      scheduleRefetch();
      if (activeSessionKeyRef.current !== originSessionKey) {
        // Another student's card is open now; leave it alone, but keep this student's seat on screen
        // until dismissed (a toast is too easy to miss).
        setSupersededCheckIn(c);
        toaster.create({
          title: `${c.alreadyCheckedIn ? "Already checked in" : "Checked in"}: ${c.studentName ?? "previous student"}`,
          description: c.seat ? `Seat ${c.seat}` : undefined,
          type: "success"
        });
        return;
      }
      clearSession("checked_in");
      setConfirmation(c);
    },
    [clearSession, scheduleRefetch]
  );

  /**
   * Changing the room invalidates whatever is on screen: the lookup (and its verification tokens)
   * was made for the previous room filter, so it must not stay confirmable under the new one.
   */
  const changeLocation = useCallback(
    (next: string) => {
      if (next === locationId) return;
      const hadSession = activeSessionKeyRef.current !== null;
      clearSession(); // also cancels an in-flight lookup: its key no longer matches
      setLocationId(next);
      if (hadSession) {
        toaster.create({
          title: "Room changed — please re-tap card or re-run lookup for the selected room.",
          type: "info"
        });
      }
    },
    [clearSession, locationId]
  );

  // --- idle privacy -----------------------------------------------------------------------------
  // The verification card clears its own photo. The banners outside it hold a name and NUID too, so
  // they clear on the same idle cadence; the feed is masked after FEED_IDLE_LOCK_MS.
  const lastActivityRef = useRef(Date.now());
  const hasBanner = confirmation !== null || supersededCheckIn !== null;
  useEffect(() => {
    const bump = () => {
      lastActivityRef.current = Date.now();
    };
    window.addEventListener("pointerdown", bump);
    window.addEventListener("keydown", bump, { capture: true });
    window.addEventListener("wheel", bump, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", bump);
      window.removeEventListener("keydown", bump, { capture: true });
      window.removeEventListener("wheel", bump);
    };
  }, []);
  useEffect(() => {
    // A new banner starts its own idle window.
    if (hasBanner) lastActivityRef.current = Date.now();
  }, [confirmation, supersededCheckIn, hasBanner]);
  useEffect(() => {
    const idleMs = center.photo_idle_clear_seconds * 1000;
    const timer = setInterval(() => {
      const idleFor = Date.now() - lastActivityRef.current;
      if (idleFor >= idleMs) {
        setConfirmation((c) => (c ? null : c));
        setSupersededCheckIn((c) => (c ? null : c));
      }
      if (idleFor >= FEED_IDLE_LOCK_MS) setFeedLocked(true);
    }, 1000);
    return () => clearInterval(timer);
  }, [center.photo_idle_clear_seconds]);
  const unlockFeed = useCallback(() => {
    lastActivityRef.current = Date.now();
    setFeedLocked(false);
  }, []);

  // --- render -----------------------------------------------------------------------------------
  const banner = BANNER[scanner.status];
  const unfocused = scanner.status === "window_unfocused";

  return (
    <Box
      // Frame the whole window while unfocused so it is noticed in peripheral vision.
      outline={unfocused ? "6px solid" : undefined}
      outlineColor={unfocused ? "orange.solid" : undefined}
      outlineOffset="-6px"
      minH="calc(100vh - 64px)"
    >
      <Box
        data-testid="hid-arming-banner"
        data-status={scanner.status}
        role="status"
        aria-live="polite"
        bg={banner.bg}
        color={banner.color}
        px={4}
        py={3}
        rounded="md"
        fontWeight="black"
        fontSize={{ base: "md", md: "lg" }}
        textAlign="center"
        borderWidth={unfocused ? "4px" : "0"}
        borderColor="red.solid"
        mb={2}
      >
        {banner.text}
      </Box>

      <Flex gap={2} wrap="wrap" align="center" mb={3}>
        <NativeSelect.Root size="sm" width="auto" minW="160px">
          <NativeSelect.Field
            aria-label="Room"
            value={locationId}
            onChange={(e) => {
              changeLocation(e.target.value);
              // A focused select pauses the reader; hand focus back so the next tap is captured.
              e.currentTarget.blur();
            }}
          >
            <option value="">All Rooms</option>
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
        <Button size="sm" variant="outline" asChild>
          <a href={center.prairietest_base_url} target="_blank" rel="noopener noreferrer">
            Open PrairieTest <ExternalLink size={14} />
          </a>
        </Button>
        <Button
          size="sm"
          variant={manualOpen ? "solid" : "outline"}
          onClick={() => setManualOpen((o) => !o)}
          aria-expanded={manualOpen}
          data-testid="cbtf-manual-toggle"
        >
          <Keyboard size={14} /> Manual Lookup
        </Button>
        <Badge colorPalette={realtimeStatus === "live" ? "green" : "gray"} variant="subtle" ml="auto">
          {realtimeStatus === "live" ? "Live sync" : realtimeStatus === "connecting" ? "Connecting…" : "Sync offline"}
        </Badge>
      </Flex>

      {manualOpen && (
        <Card.Root mb={3} size="sm">
          <Card.Body>
            <VStack align="stretch" gap={2}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  submitManual();
                }}
              >
                <Flex gap={2} wrap="wrap">
                  <NativeSelect.Root size="sm" width="auto" minW="220px">
                    <NativeSelect.Field
                      aria-label="Manual verification reason"
                      data-testid="cbtf-manual-reason"
                      value={manualReason}
                      onChange={(e) => setManualReason(e.target.value as ManualVerificationReason | "")}
                    >
                      <option value="">How did you verify identity?</option>
                      {MANUAL_VERIFICATION_REASONS.map((r) => (
                        <option key={r.value} value={r.value}>
                          {r.label}
                        </option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                  <Input
                    size="sm"
                    flex="1"
                    minW="200px"
                    aria-label="NUID or email"
                    placeholder="NUID or institutional email"
                    value={manualQuery}
                    onChange={(e) => setManualQuery(e.target.value)}
                    autoComplete="off"
                    data-testid="cbtf-manual-input"
                  />
                  <Button
                    size="sm"
                    type="submit"
                    disabled={!manualQuery.trim() || !manualReason}
                    title={manualReason ? undefined : "Choose how you verified identity first"}
                  >
                    Look up
                  </Button>
                </Flex>
              </form>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  submitScanInput();
                }}
              >
                <HStack gap={2}>
                  <Input
                    ref={scanInputRef}
                    size="sm"
                    aria-label="Card number"
                    placeholder="Card number (click here and tap, or type it)"
                    autoComplete="off"
                    {...{ [CBTF_SCAN_INPUT_ATTRIBUTE]: "true" }}
                    data-testid="cbtf-scan-input"
                  />
                  <Button size="sm" type="submit" variant="outline">
                    Submit card
                  </Button>
                </HStack>
              </form>
            </VStack>
          </Card.Body>
        </Card.Root>
      )}

      <Grid
        templateColumns="1fr"
        gap={3}
        css={{ "@media (min-width: 960px)": { gridTemplateColumns: "minmax(0, 3fr) minmax(0, 2fr)" } }}
      >
        <Card.Root>
          <Card.Body p={{ base: 3, md: 4 }}>
            {supersededCheckIn && (
              <SupersededCheckInBanner checkIn={supersededCheckIn} onDismiss={() => setSupersededCheckIn(null)} />
            )}
            {confirmation && (
              <Box mb={session ? 3 : 0}>
                <CheckInConfirmationBanner
                  confirmation={confirmation}
                  timeZone={center.time_zone}
                  onUndo={undo}
                  onDismiss={() => setConfirmation(null)}
                />
              </Box>
            )}
            {session?.status === "loading" && (
              <HStack py={8} justify="center" data-testid="cbtf-lookup-loading">
                <Spinner />
                <Text>Looking up student…</Text>
              </HStack>
            )}
            {session?.status === "error" && (
              <VStack align="stretch" gap={2} py={4} data-testid="cbtf-lookup-error">
                <Box bg="red.subtle" color="red.fg" borderWidth="1px" borderColor="red.emphasized" rounded="md" p={3}>
                  <Text fontWeight="bold">Lookup failed</Text>
                  <Text fontSize="sm">{session.message}</Text>
                </Box>
                <Button variant="outline" onClick={() => clearSession()}>
                  Clear (Esc)
                </Button>
              </VStack>
            )}
            {session?.status === "ready" && (
              <StudentVerificationCard
                key={session.key}
                sessionKey={session.key}
                center={deskCenter}
                lookup={session.lookup}
                manualReason={session.manualReason}
                locationId={locationId || null}
                isWithinScanGuard={scanner.isWithinScanGuard}
                onClear={clearSession}
                onCheckedIn={onCheckedIn}
                onUnsavedNoteChange={onUnsavedNoteChange}
              />
            )}
            {!session && !confirmation && !supersededCheckIn && (
              <VStack py={10} gap={2} color="fg.muted" data-testid="cbtf-idle">
                <Text fontSize="xl" fontWeight="semibold">
                  Ready for next card tap
                </Text>
                <Text fontSize="sm">Or use Manual Lookup for a forgotten or damaged card.</Text>
              </VStack>
            )}
          </Card.Body>
        </Card.Root>

        <Card.Root>
          <Card.Header pb={0}>
            <Flex justify="space-between" align="center">
              <Card.Title fontSize="md">Recent Check-Ins (today)</Card.Title>
              <HStack gap={1}>
                <Button
                  size="xs"
                  variant={feedLocked ? "solid" : "ghost"}
                  onClick={() => (feedLocked ? unlockFeed() : setFeedLocked(true))}
                  data-testid="cbtf-feed-lock-toggle"
                  aria-pressed={feedLocked}
                >
                  {feedLocked ? <Unlock size={14} /> : <Lock size={14} />}
                  {feedLocked ? "Unlock" : "Lock Screen"}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label="Refresh recent check-ins"
                  onClick={() => void refetchEvents()}
                  loading={feedLoading}
                >
                  <RefreshCw size={14} />
                </Button>
              </HStack>
            </Flex>
          </Card.Header>
          <Card.Body p={{ base: 2, md: 3 }}>
            {feedLocked ? (
              <VStack py={6} gap={2} color="fg.muted" data-testid="cbtf-feed-locked">
                <Lock size={20} />
                <Text fontSize="sm" textAlign="center">
                  Student names and NUIDs are hidden while the desk is unattended.
                </Text>
                <Button size="sm" variant="outline" onClick={unlockFeed}>
                  <Unlock size={14} /> Unlock
                </Button>
              </VStack>
            ) : events.length === 0 ? (
              <Text fontSize="sm" color="fg.muted" py={4} textAlign="center">
                No check-ins yet today.
              </Text>
            ) : (
              <VStack align="stretch" gap={2} data-testid="cbtf-recent-check-ins">
                {events.map((e) => {
                  const nuid = formatNuid(e.student_sis_user_id);
                  const canUndo =
                    e.action === "check_in" &&
                    e.outcome === "success" &&
                    e.prairietest_reservation_id !== null &&
                    undoable.has(e.prairietest_reservation_id);
                  const reasonLabel = manualReasonLabel(e.manual_verification_reason);
                  return (
                    <Box
                      key={e.id}
                      borderWidth="1px"
                      borderColor="border.muted"
                      rounded="md"
                      px={2}
                      py={2}
                      data-testid="cbtf-recent-check-in"
                    >
                      <Flex justify="space-between" gap={2} wrap="wrap" align="flex-start">
                        <Box minW={0}>
                          <Text fontWeight="semibold" fontSize="sm">
                            {e.student_display_name ?? "Unknown student"}
                            {nuid ? <Text as="span" fontFamily="mono" color="fg.muted">{` · ${nuid}`}</Text> : null}
                          </Text>
                          <Text fontSize="xs" color="fg.muted">
                            {[e.course_short_name, e.exam_name].filter(Boolean).join(" · ") || "PrairieTest exam"}
                            {e.location_name ? ` · ${e.location_name}` : ""}
                          </Text>
                          <Text fontSize="xs" color="fg.subtle">
                            {formatTimeInZone(e.created_at, center.time_zone)} · {METHOD_LABELS[e.method]} ·{" "}
                            <Text as="span" data-testid="cbtf-recent-actor">
                              {e.actor_user_id !== null && e.actor_user_id === currentUserId
                                ? "you"
                                : actorDisplayName(e, actorNames)}
                            </Text>
                          </Text>
                          {reasonLabel && (
                            <ReportBlock>
                              <Text fontSize="xs" color="fg.subtle">
                                Verified by: {reasonLabel}
                              </Text>
                            </ReportBlock>
                          )}
                        </Box>
                        <HStack gap={1} wrap="wrap" justify="flex-end">
                          {e.action === "undo_check_in" && <Badge colorPalette="orange">Undone</Badge>}
                          {e.outcome !== "success" && (
                            <Badge colorPalette={OUTCOME_COLORS[e.outcome] ?? "gray"}>
                              {e.outcome}
                              {e.outcome_code ? `: ${e.outcome_code}` : ""}
                            </Badge>
                          )}
                          {e.assigned_seat && (
                            <Badge colorPalette="blue" variant="solid">
                              Seat {e.assigned_seat}
                            </Badge>
                          )}
                          {e.is_paper_exam && (
                            <Badge colorPalette="orange" variant="solid">
                              Paper
                            </Badge>
                          )}
                          {canUndo && (
                            <UndoCheckInButton
                              reservationId={e.prairietest_reservation_id as string}
                              onUndo={undo}
                              label="Undo"
                            />
                          )}
                        </HStack>
                      </Flex>
                    </Box>
                  );
                })}
              </VStack>
            )}
            <Link href={`/proctor/${center.id}/audit`} fontSize="xs" color="blue.fg" mt={2} display="block">
              Full audit log →
            </Link>
          </Card.Body>
        </Card.Root>
      </Grid>
    </Box>
  );
}

/**
 * A check-in that finished after the proctor opened the next student. Stays until dismissed (or the
 * desk goes idle) so the seat and paper-exam instruction for that student are not missed.
 */
function SupersededCheckInBanner({ checkIn, onDismiss }: { checkIn: CheckInConfirmation; onDismiss: () => void }) {
  return (
    <Box
      data-testid="cbtf-superseded-check-in-banner"
      role="alert"
      mb={3}
      bg="blue.solid"
      color="blue.contrast"
      borderWidth="2px"
      borderColor="blue.emphasized"
      rounded="md"
      px={3}
      py={2}
      className="ph-no-capture"
    >
      <Flex align="center" gap={3} wrap="wrap">
        <Text fontWeight="bold" flex="1" minW="200px">
          {checkIn.alreadyCheckedIn ? "Already checked in" : "Checked in"}: {checkIn.studentName ?? "previous student"}
        </Text>
        {checkIn.seat && (
          <Badge size="lg" bg="bg" color="fg" fontWeight="black" data-testid="cbtf-superseded-seat">
            SEAT {checkIn.seat}
          </Badge>
        )}
        {checkIn.isPaperExam && (
          <Badge size="lg" colorPalette="orange" variant="solid" fontWeight="black">
            PAPER EXAM
          </Badge>
        )}
        <Button
          size="xs"
          variant="surface"
          onClick={onDismiss}
          aria-label="Dismiss earlier check-in"
          data-testid="cbtf-superseded-dismiss"
        >
          <X size={14} /> Dismiss
        </Button>
      </Flex>
    </Box>
  );
}
