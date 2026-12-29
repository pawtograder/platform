"use client";

/**
 * The verification pane of the check-in desk: the student's official photo and identity, their
 * PrairieTest reservation(s) here today, and the Confirm Identity & Check In action.
 *
 * The photo arrives in `lookup.student.photo_data_url` and lives only in the desk's React state
 * (this component is keyed by the lookup, so a new tap remounts it). The desk drops it on check-in,
 * Cancel/Esc, the next tap, and when the tab is hidden; this component drops it after
 * `photo_idle_clear_seconds` without activity. Switching to the PrairieTest window keeps it, so the
 * proctor can compare the two side by side.
 *
 * Confirm is never auto-focused. A plain Enter within 500 ms of a card scan is ignored, and the
 * keyboard shortcuts are deliberate chords (Ctrl+Enter, Alt+C). Each confirm attempt gets a UUID
 * `client_request_id`, reused when retrying after an outage so PrairieTest never assigns two seats.
 *
 * A manual lookup's verification reason was chosen before the lookup and is bound into its tokens,
 * so it is shown read-only here and sent unchanged with the check-in.
 *
 * Confirm sends the candidate's signed `verification_token` from the lookup; the server writes the
 * audit row from it. A check-in that completes after this card was replaced (the next tap, a room
 * change) is reported to the desk with its own `sessionKey` and never touches the new card's state.
 *
 * The photo and the whole card are marked `ph-no-capture` so session replay never records them.
 */
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Radio, RadioGroup } from "@/components/ui/radio";
import { toaster } from "@/components/ui/toaster";
import { isTextEntryElement } from "@/hooks/useHidCardScanner";
import { formatTimeInZone, manualReasonLabel, type ManualVerificationReason } from "@/lib/cbtf/display";
import { proctorCheckIn } from "@/lib/edgeFunctions";
import type {
  ProctorCheckInRequest,
  ProctorCheckInResponse,
  ProctorLookupStudentResponse,
  ProctorReservationCandidate
} from "@/supabase/functions/_shared/FunctionTypes";
import { createClient } from "@/utils/supabase/client";
import { Badge, Box, Flex, HStack, Image, Stack, Text, Textarea, VStack } from "@chakra-ui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UndoCheckInButton, type UndoAttemptResult } from "./UndoCheckInButton";

export type DeskCenter = {
  id: number;
  name: string;
  time_zone: string;
  photo_idle_clear_seconds: number;
};

export type CheckInConfirmation = {
  reservationId: string;
  studentName: string | null;
  nuid: string | null;
  examLabel: string | null;
  isPaperExam: boolean;
  seat: string | null;
  canUndo: boolean;
  warnings: ProctorCheckInResponse["warnings"];
  alreadyCheckedIn: boolean;
  auditLogged: boolean;
  checkedInAt: string | null;
};

export type ClearReason = "cancel" | "idle" | "checked_in";

type Tone = "green" | "blue" | "orange" | "red" | "gray";

function Callout({
  tone,
  title,
  children,
  solid,
  testId
}: {
  tone: Tone;
  title: string;
  children?: React.ReactNode;
  solid?: boolean;
  testId?: string;
}) {
  return (
    <Box
      role={tone === "red" || tone === "orange" ? "alert" : "status"}
      data-testid={testId}
      px={3}
      py={2}
      rounded="md"
      borderWidth={solid ? "2px" : "1px"}
      borderColor={`${tone}.emphasized`}
      bg={solid ? `${tone}.solid` : `${tone}.subtle`}
      color={solid ? `${tone}.contrast` : `${tone}.fg`}
    >
      <Text fontWeight="bold" fontSize="sm">
        {title}
      </Text>
      {children && (
        <Box fontSize="sm" mt={1}>
          {children}
        </Box>
      )}
    </Box>
  );
}

function examLabel(c: ProctorReservationCandidate): string {
  const r = c.reservation;
  return [r.course_short_name, r.exam_name].filter(Boolean).join(" · ") || "PrairieTest exam";
}

function ClassificationCallout({ candidate, timeZone }: { candidate: ProctorReservationCandidate; timeZone: string }) {
  const r = candidate.reservation;
  const start = formatTimeInZone(r.session_start, timeZone);
  switch (candidate.classification) {
    case "eligible_now":
      return candidate.is_late_arrival ? (
        <Callout tone="orange" title="Late arrival" testId="cbtf-late-arrival">
          Session started {Math.abs(candidate.minutes_until_start)}m ago; no automatic extra time.
        </Callout>
      ) : (
        <Callout tone="green" title="Eligible now">
          Session starts at {start}.
        </Callout>
      );
    case "wrong_location":
      return (
        <Callout
          tone="orange"
          title={`Wrong room: scheduled for ${r.location_name ?? r.location_id ?? "another room"}`}
          testId="cbtf-wrong-room"
        >
          Send the student to the right room, or change the room filter if this desk serves it.
        </Callout>
      );
    case "too_early":
      return <Callout tone="blue" title={`Too early: starts at ${start}`} testId="cbtf-too-early" />;
    case "already_checked_in":
      return (
        <Callout tone="blue" title="Already checked in" testId="cbtf-already-checked-in">
          {r.checked_in_at ? `Checked in at ${formatTimeInZone(r.checked_in_at, timeZone)}. ` : ""}
          {r.seat ? `Seat ${r.seat}.` : ""}
        </Callout>
      );
    case "in_progress":
      return <Callout tone="orange" title="Exam already in progress" />;
    case "completed":
      return <Callout tone="gray" title="Exam completed" />;
    case "missed":
      return <Callout tone="red" title="Reservation marked missed in PrairieTest" />;
    case "identity_mismatch":
      return (
        <Callout tone="red" solid title="BLOCKED: identity mismatch" testId="cbtf-identity-mismatch">
          The Khoury Admin NUID/email conflicts with this PrairieTest reservation. Do not check in; resolve it in
          PrairieTest.
        </Callout>
      );
    case "session_ended":
      return <Callout tone="gray" title="Session has ended" />;
    case "late_check_in_disabled":
      return <Callout tone="orange" title="Session started; this center does not allow late check-in" />;
    default:
      return <Callout tone="orange" title="Unknown PrairieTest status: check in from the PrairieTest window" />;
  }
}

function ReservationDetails({ candidate, timeZone }: { candidate: ProctorReservationCandidate; timeZone: string }) {
  const r = candidate.reservation;
  return (
    <VStack align="stretch" gap={2}>
      {r.is_paper_exam === true && (
        <Box
          data-testid="cbtf-paper-exam"
          role="alert"
          bg="orange.solid"
          color="orange.contrast"
          px={3}
          py={2}
          rounded="md"
          fontWeight="black"
          letterSpacing="wide"
        >
          PAPER EXAM NEEDED — HAND PRINTED PACKET
        </Box>
      )}
      <Text fontSize="sm" color="fg.muted">
        {formatTimeInZone(r.session_start, timeZone)}–{formatTimeInZone(r.session_end, timeZone)}
        {r.location_name ? ` · ${r.location_name}` : ""}
        {r.seat ? ` · Seat ${r.seat}` : ""}
      </Text>
      {(r.accommodations?.length || r.time_extension_perc) && (
        <ReportBlock>
          <HStack gap={1} wrap="wrap" data-testid="cbtf-accommodations">
            {r.time_extension_perc ? (
              <Badge colorPalette="purple" variant="solid">
                +{r.time_extension_perc}% time
              </Badge>
            ) : null}
            {(r.accommodations ?? []).map((a, i) => (
              <Badge key={i} colorPalette="purple" variant="subtle" title={a.name}>
                {a.abbreviation ?? a.name}
              </Badge>
            ))}
          </HStack>
        </ReportBlock>
      )}
      {r.proctor_instructions && (
        <ReportBlock>
          <Box bg="yellow.subtle" borderColor="yellow.emphasized" borderWidth="1px" rounded="md" px={3} py={2}>
            <Text fontSize="xs" fontWeight="bold" color="yellow.fg">
              Proctor instructions
            </Text>
            <Text fontSize="sm" whiteSpace="pre-wrap">
              {r.proctor_instructions}
            </Text>
          </Box>
        </ReportBlock>
      )}
      <ClassificationCallout candidate={candidate} timeZone={timeZone} />
    </VStack>
  );
}

function defaultReservationId(lookup: ProctorLookupStudentResponse): string | null {
  return (
    lookup.recommended_reservation_id ??
    lookup.candidates.find((c) => c.classification === "eligible_now")?.reservation.id ??
    lookup.candidates[0]?.reservation.id ??
    null
  );
}

const HANDLED_WARNINGS = new Set([
  "prairietest_unavailable",
  "no_reservation",
  "identity_mismatch",
  "photo_missing",
  "photo_rejected",
  "card_not_active",
  "khoury_unavailable"
]);

export function StudentVerificationCard({
  sessionKey,
  center,
  lookup,
  manualReason = null,
  locationId,
  isWithinScanGuard,
  onClear,
  onCheckedIn,
  onUnsavedNoteChange
}: {
  /** The desk's key for the lookup this card shows; passed back with `onCheckedIn`. */
  sessionKey: string;
  center: DeskCenter;
  lookup: ProctorLookupStudentResponse;
  /** The reason the proctor chose before a manual lookup (bound into its tokens); null for a card tap. */
  manualReason?: ManualVerificationReason | null;
  locationId: string | null;
  isWithinScanGuard: (withinMs?: number) => boolean;
  onClear: (reason: ClearReason) => void;
  /** Called with the `sessionKey` of the card the check-in started on, which may no longer be shown. */
  onCheckedIn: (sessionKey: string, confirmation: CheckInConfirmation) => void;
  /** Whether a typed desk note would be lost if this card were replaced (by the next tap). */
  onUnsavedNoteChange?: (hasUnsavedNote: boolean) => void;
}) {
  const student = lookup.student;
  const isManual = lookup.method !== "card_tap";
  const [selectedId, setSelectedId] = useState<string | null>(() => defaultReservationId(lookup));
  const [note, setNote] = useState("");
  const reason = isManual ? manualReason : null;
  const [physicalIdChecked, setPhysicalIdChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<{ tone: Tone; title: string; message: string | null } | null>(null);
  const attemptRef = useRef<{ reservationId: string; clientRequestId: string } | null>(null);
  const submittingRef = useRef(false);
  // Which session this card shows now, and whether it is still mounted. A check-in started for one
  // session must not write its result into another's card.
  const activeSessionRef = useRef(sessionKey);
  activeSessionRef.current = sessionKey;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasUnsavedNote = note.trim().length > 0;
  useEffect(() => {
    onUnsavedNoteChange?.(hasUnsavedNote);
  }, [hasUnsavedNote, onUnsavedNoteChange]);

  const candidate = lookup.candidates.find((c) => c.reservation.id === selectedId) ?? null;
  const photoShown = Boolean(student?.photo_data_url);
  const cardNotActive =
    lookup.method === "card_tap" && student?.card_status != null && student.card_status !== "active";
  const needsPhysicalId = !photoShown || cardNotActive;
  const blockedByIdentity = lookup.identity_mismatch || candidate?.identity_mismatch === true;

  const disabledReason = useMemo(() => {
    if (lookup.prairietest_unavailable) return "PrairieTest is unreachable: check in from the PrairieTest window";
    if (!candidate) return "No reservation selected";
    if (blockedByIdentity) return "Identity mismatch";
    if (!candidate.can_check_in) return "This reservation cannot be checked in now";
    if (!candidate.verification_token) return "Look the student up again to check in";
    if (isManual && !reason) return "Look the student up again and choose how you verified identity";
    if (needsPhysicalId && !physicalIdChecked) return "Confirm you checked a physical photo ID";
    return null;
  }, [
    lookup.prairietest_unavailable,
    candidate,
    blockedByIdentity,
    isManual,
    reason,
    needsPhysicalId,
    physicalIdChecked
  ]);
  const canConfirm = disabledReason === null && !submitting;

  // --- idle timer -------------------------------------------------------------------------------
  const idleSeconds = center.photo_idle_clear_seconds;
  const lastActivityRef = useRef(Date.now());
  const [remaining, setRemaining] = useState(idleSeconds);
  useEffect(() => {
    const bump = () => {
      lastActivityRef.current = Date.now();
    };
    window.addEventListener("pointerdown", bump);
    window.addEventListener("keydown", bump);
    window.addEventListener("wheel", bump, { passive: true });
    const timer = setInterval(() => {
      const left = Math.max(0, Math.ceil(idleSeconds - (Date.now() - lastActivityRef.current) / 1000));
      setRemaining(left);
      if (left <= 0) onClear("idle");
    }, 1000);
    return () => {
      window.removeEventListener("pointerdown", bump);
      window.removeEventListener("keydown", bump);
      window.removeEventListener("wheel", bump);
      clearInterval(timer);
    };
  }, [idleSeconds, onClear]);

  // --- confirm ----------------------------------------------------------------------------------
  const confirm = useCallback(async () => {
    if (!candidate || !candidate.verification_token || disabledReason !== null || submittingRef.current) return;
    const r = candidate.reservation;
    const originSession = sessionKey;
    const isCurrent = () => mountedRef.current && activeSessionRef.current === originSession;
    if (!attemptRef.current || attemptRef.current.reservationId !== r.id) {
      attemptRef.current = { reservationId: r.id, clientRequestId: crypto.randomUUID() };
    }
    const request: ProctorCheckInRequest = {
      testing_center_id: center.id,
      reservation_id: r.id,
      method: lookup.method,
      client_request_id: attemptRef.current.clientRequestId,
      verification_token: candidate.verification_token,
      ...(locationId ? { location_id: locationId } : {}),
      ...(isManual && reason ? { manual_verification_reason: reason } : {}),
      ...(note.trim() ? { proctor_note: note.trim().slice(0, 500) } : {})
    };
    const studentName = student?.display_name ?? r.user_name;

    submittingRef.current = true;
    setSubmitting(true);
    setResult(null);
    try {
      const res = await proctorCheckIn(request, createClient());
      if (res.outcome === "success") {
        if (isCurrent()) attemptRef.current = null;
        onCheckedIn(originSession, {
          reservationId: res.reservation?.id ?? r.id,
          studentName,
          nuid: student?.nuid ?? r.user_uin,
          examLabel: examLabel(candidate),
          isPaperExam: (res.reservation?.is_paper_exam ?? r.is_paper_exam) === true,
          seat: res.reservation?.seat ?? null,
          canUndo: res.reservation?.can_undo_check_in === true,
          warnings: res.warnings,
          alreadyCheckedIn: res.already_checked_in,
          auditLogged: res.audit_logged,
          checkedInAt: res.reservation?.checked_in_at ?? null
        });
        return;
      }
      if (!isCurrent()) {
        // The card now shows someone else; report the outcome without touching its state.
        toaster.create({
          title: `Check-in for ${studentName ?? "the previous student"} did not complete`,
          description: res.message ?? res.error_code ?? "Check the PrairieTest window.",
          type: "warning"
        });
        return;
      }
      if (res.outcome === "rejected") {
        attemptRef.current = null;
        setResult({
          tone: "orange",
          title: res.already_checked_in ? "Already checked in" : "PrairieTest refused the check-in",
          message:
            [res.message, res.reservation?.seat ? `Seat ${res.reservation.seat}.` : null].filter(Boolean).join(" ") ||
            res.error_code
        });
      } else {
        // Keep the attempt id: retrying the same confirm must reuse the idempotency key.
        setResult({
          tone: "red",
          title: "PrairieTest unreachable — check the student in directly in Window 1",
          message: res.message
        });
      }
    } catch (e) {
      const message = getUserFacingErrorMessage(e);
      if (isCurrent()) setResult({ tone: "red", title: "Check-in failed", message });
      toaster.create({ title: "Check-in failed", description: message, type: "error" });
    } finally {
      if (isCurrent()) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [
    candidate,
    disabledReason,
    sessionKey,
    center.id,
    lookup.method,
    locationId,
    isManual,
    reason,
    note,
    student,
    onCheckedIn
  ]);

  // --- keyboard ---------------------------------------------------------------------------------
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        // In a text field the scanner hook already blurred it; Esc there only re-arms.
        if (isTextEntryElement(e.target)) return;
        e.preventDefault();
        onClear("cancel");
        return;
      }
      const chord = (e.ctrlKey && e.key === "Enter") || (e.altKey && e.code === "KeyC");
      if (!chord) return;
      e.preventDefault();
      if (isWithinScanGuard()) return;
      void confirm();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirm, isWithinScanGuard, onClear]);

  const otherWarnings = lookup.warnings.filter((w) => !HANDLED_WARNINGS.has(w.code));

  return (
    <VStack
      align="stretch"
      gap={3}
      data-testid="cbtf-verification-card"
      className="ph-no-capture"
      data-ph-capture-attribute-ignore="true"
    >
      {lookup.prairietest_unavailable && (
        <Callout tone="orange" title="PrairieTest unreachable" testId="cbtf-prairietest-unavailable">
          Verify the photo here and check the student in directly in Window 1.
        </Callout>
      )}
      {lookup.khoury_status !== "found" && (
        <Callout
          tone={lookup.khoury_status === "unavailable" ? "orange" : "red"}
          title={
            lookup.khoury_status === "card_not_found"
              ? "Card not recognized"
              : lookup.khoury_status === "student_not_found"
                ? "Student not found in Khoury Admin"
                : lookup.khoury_status === "invalid_serial"
                  ? "Card read error — tap again"
                  : "Khoury Admin unreachable"
          }
          testId="cbtf-khoury-status"
        >
          {isManual
            ? "No official photo is available. Inspect a physical photo ID."
            : "Use Manual Lookup by NUID or email and inspect a physical photo ID."}
        </Callout>
      )}

      {(student || isManual) && (
        <Flex gap={4} wrap="wrap" align="flex-start">
          <Box flexShrink={0} w={{ base: "140px", md: "180px" }}>
            {student?.photo_data_url ? (
              <Image
                src={student.photo_data_url}
                alt={`Official photo of ${student.display_name}`}
                w="full"
                aspectRatio={3 / 4}
                objectFit="cover"
                rounded="md"
                borderWidth="1px"
                borderColor="border.emphasized"
                data-testid="cbtf-student-photo"
                className="ph-no-capture"
                data-ph-capture-attribute-ignore="true"
                draggable={false}
              />
            ) : !lookup.photo_withheld_no_reservation ? (
              <Flex
                data-testid="cbtf-no-photo"
                w="full"
                aspectRatio={3 / 4}
                align="center"
                justify="center"
                textAlign="center"
                p={2}
                rounded="md"
                borderWidth="2px"
                borderStyle="dashed"
                borderColor="orange.emphasized"
                bg="orange.subtle"
                color="orange.fg"
                fontSize="sm"
                fontWeight="semibold"
              >
                {student?.photo_rejected
                  ? "Photo could not be displayed — inspect physical photo ID"
                  : "No photo on file — inspect physical photo ID"}
              </Flex>
            ) : null}
            {!student?.photo_data_url && lookup.photo_withheld_no_reservation && (
              <Flex
                data-testid="cbtf-photo-withheld"
                w="full"
                aspectRatio={3 / 4}
                align="center"
                justify="center"
                textAlign="center"
                p={2}
                rounded="md"
                borderWidth="1px"
                borderColor="border.emphasized"
                bg="bg.muted"
                color="fg.muted"
                fontSize="sm"
                fontWeight="semibold"
              >
                Photo withheld — no exam scheduled at this center today.
              </Flex>
            )}
          </Box>
          <VStack align="start" gap={1} flex="1" minW="180px">
            {student ? (
              <>
                <Text fontSize="2xl" fontWeight="bold" lineHeight="short" data-testid="cbtf-student-name">
                  {student.first_name} {student.last_name}
                </Text>
                {student.preferred_name && student.preferred_name !== student.first_name && (
                  <Text fontSize="sm" color="fg.muted">
                    Preferred: {student.preferred_name}
                  </Text>
                )}
                <Text fontFamily="mono" fontSize="lg" data-testid="cbtf-student-nuid">
                  {student.nuid}
                </Text>
                <Text fontSize="sm" color="fg.muted" wordBreak="break-all">
                  {student.email}
                </Text>
                {lookup.method === "card_tap" &&
                  (student.card_status === "active" ? (
                    <Badge colorPalette="green">Card active</Badge>
                  ) : (
                    <Badge colorPalette="red" variant="solid" data-testid="cbtf-card-status">
                      Card {student.card_status ?? "status unknown"} — check physical ID
                    </Badge>
                  ))}
              </>
            ) : (
              <Text fontSize="sm" color="fg.muted">
                Identity from manual lookup only.
              </Text>
            )}
            <Text fontSize="xs" color={remaining <= 10 ? "orange.fg" : "fg.subtle"} data-testid="cbtf-idle-countdown">
              Photo clears in {remaining}s without activity
            </Text>
          </VStack>
        </Flex>
      )}

      {lookup.prairietest_status === "ok" && lookup.candidates.length === 0 && (
        <Callout tone="red" title="No reservation today at this center" testId="cbtf-no-reservation">
          Check the student&apos;s schedule in PrairieTest.
        </Callout>
      )}
      {lookup.identity_mismatch && candidate?.classification !== "identity_mismatch" && (
        <Callout tone="red" solid title="BLOCKED: identity mismatch" testId="cbtf-identity-mismatch">
          The Khoury Admin NUID/email conflicts with a PrairieTest reservation. Resolve it in PrairieTest.
        </Callout>
      )}
      {otherWarnings.map((w) => (
        <Callout key={w.code} tone="orange" title={w.message} />
      ))}

      {lookup.candidates.length > 1 ? (
        <RadioGroup
          value={selectedId ?? ""}
          onValueChange={(e) => {
            setSelectedId(e.value);
            setResult(null);
          }}
          aria-label="Reservation"
        >
          <Stack gap={2}>
            {lookup.candidates.map((c) => (
              <Box
                key={c.reservation.id}
                borderWidth="1px"
                rounded="md"
                p={2}
                borderColor={c.reservation.id === selectedId ? "blue.emphasized" : "border.muted"}
              >
                <Radio value={c.reservation.id}>
                  <Text fontWeight="semibold">{examLabel(c)}</Text>
                </Radio>
                {c.reservation.id === selectedId && (
                  <Box mt={2}>
                    <ReservationDetails candidate={c} timeZone={center.time_zone} />
                  </Box>
                )}
              </Box>
            ))}
          </Stack>
        </RadioGroup>
      ) : candidate ? (
        <Box borderWidth="1px" rounded="md" p={2} borderColor="border.muted">
          <Text fontWeight="semibold" mb={1}>
            {examLabel(candidate)}
          </Text>
          <ReservationDetails candidate={candidate} timeZone={center.time_zone} />
        </Box>
      ) : null}

      {isManual && reason && (
        <HStack gap={2} data-testid="cbtf-manual-reason-badge">
          <Text fontSize="sm" fontWeight="medium">
            Identity verified by:
          </Text>
          <ReportBlock>
            <Badge colorPalette="purple" variant="subtle">
              {manualReasonLabel(reason)}
            </Badge>
          </ReportBlock>
        </HStack>
      )}
      {needsPhysicalId && (
        <Checkbox
          checked={physicalIdChecked}
          onCheckedChange={(e) => setPhysicalIdChecked(e.checked === true)}
          data-testid="cbtf-physical-id-checkbox"
        >
          I inspected a physical photo ID (digital photo unavailable or card not active)
        </Checkbox>
      )}
      <ReportBlock>
        <Textarea
          size="sm"
          rows={2}
          maxLength={500}
          placeholder="Optional desk note (e.g. used passport). Esc re-arms the card reader."
          aria-label="Proctor note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </ReportBlock>

      {result && (
        <Callout tone={result.tone} title={result.title} testId="cbtf-check-in-result">
          {result.message}
        </Callout>
      )}

      <Flex gap={2} wrap="wrap" align="center">
        <Button
          colorPalette="green"
          size="lg"
          flex="1"
          minW="240px"
          disabled={!canConfirm}
          loading={submitting}
          data-testid="cbtf-confirm-check-in"
          title={disabledReason ?? "Ctrl+Enter or Alt+C"}
          onKeyDown={(e) => {
            // A reader's Enter right after a tap must never confirm.
            if (e.key === "Enter" && !e.ctrlKey && isWithinScanGuard()) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onClick={(e) => {
            // detail 0: a keyboard-activated click.
            if (e.detail === 0 && isWithinScanGuard()) return;
            void confirm();
          }}
        >
          {result?.tone === "red" && attemptRef.current ? "Retry Check In" : "Confirm Identity & Check In"}
        </Button>
        <Button variant="outline" size="lg" onClick={() => onClear("cancel")} data-testid="cbtf-cancel">
          Cancel (Esc)
        </Button>
      </Flex>
      {disabledReason && (
        <Text fontSize="xs" color="fg.muted">
          {disabledReason}
        </Text>
      )}
    </VStack>
  );
}

/** Shown after a successful check-in, in place of the (now cleared) photo. */
export function CheckInConfirmationBanner({
  confirmation,
  timeZone,
  onUndo,
  onDismiss
}: {
  confirmation: CheckInConfirmation;
  timeZone: string;
  onUndo: (reservationId: string, reason: string, clientRequestId: string) => Promise<UndoAttemptResult>;
  onDismiss: () => void;
}) {
  return (
    <Box
      data-testid="cbtf-check-in-confirmation"
      role="status"
      bg="green.solid"
      color="green.contrast"
      rounded="lg"
      px={4}
      py={3}
    >
      <Flex justify="space-between" align="flex-start" gap={3} wrap="wrap">
        <Box>
          <Text fontSize="2xl" fontWeight="black">
            {confirmation.alreadyCheckedIn ? "Already Checked In" : "Checked In"}
          </Text>
          <Text fontWeight="semibold">
            {confirmation.studentName ?? "Student"}
            {confirmation.nuid ? ` · ${confirmation.nuid}` : ""}
          </Text>
          {confirmation.examLabel && <Text fontSize="sm">{confirmation.examLabel}</Text>}
          {confirmation.checkedInAt && (
            <Text fontSize="xs">at {formatTimeInZone(confirmation.checkedInAt, timeZone)}</Text>
          )}
        </Box>
        {confirmation.seat && (
          <Box textAlign="center" bg="bg" color="fg" rounded="md" px={4} py={2} data-testid="cbtf-assigned-seat">
            <Text fontSize="xs" fontWeight="bold" letterSpacing="widest">
              SEAT
            </Text>
            <Text fontSize="4xl" fontWeight="black" lineHeight="1">
              {confirmation.seat}
            </Text>
          </Box>
        )}
      </Flex>
      {confirmation.isPaperExam && (
        <Box mt={2} bg="orange.solid" color="orange.contrast" px={3} py={2} rounded="md" fontWeight="black">
          PAPER EXAM — HAND THE STUDENT A PRINTED PACKET
        </Box>
      )}
      {confirmation.warnings.map((w, i) => (
        <Box key={i} mt={2} bg="yellow.subtle" color="yellow.fg" px={3} py={1} rounded="md" fontSize="sm">
          {w.message}
        </Box>
      ))}
      {!confirmation.auditLogged && (
        <Text mt={2} fontSize="xs">
          Checked in, but the audit record could not be saved. Tell a center admin.
        </Text>
      )}
      <HStack mt={3} gap={2} justify="flex-end">
        {confirmation.canUndo && (
          <UndoCheckInButton reservationId={confirmation.reservationId} onUndo={onUndo} size="sm" />
        )}
        <Button size="sm" variant="surface" onClick={onDismiss}>
          Dismiss
        </Button>
      </HStack>
    </Box>
  );
}
