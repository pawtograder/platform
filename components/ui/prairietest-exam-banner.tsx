"use client";

import { useAssignmentController, useMyReviewAssignments, useRubric } from "@/hooks/useAssignment";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { useAssignmentPrairieTestExam } from "@/hooks/usePrairieTestExam";
import { useSubmissionControllerMaybe } from "@/hooks/useSubmission";
import { createClient } from "@/utils/supabase/client";
import { Alert, Badge, Box, Flex, HStack, Text } from "@chakra-ui/react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

function formatRemaining(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

interface StudentExamAttemptPayload {
  id: number;
  state: string;
  submission_id: number | null;
  submission_review_id: number | null;
  review_assignment_id: number | null;
  effective_start: string;
  effective_end: string;
  completed_at: string | null;
  completion_source: string | null;
  reopen_count: number;
}

interface AuthoritativeExamState {
  serverNowMs: number;
  syncedPerfMs: number;
  enabled: boolean;
  hasActiveAccess: boolean;
  attempt: StudentExamAttemptPayload | null;
}

function parseStudentExamState(raw: unknown, syncedPerfMs: number): AuthoritativeExamState | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const serverNowStr = typeof obj.server_now === "string" ? obj.server_now : null;
  const serverNowMs = serverNowStr ? Date.parse(serverNowStr) : NaN;
  if (!Number.isFinite(serverNowMs)) return null;

  let attempt: StudentExamAttemptPayload | null = null;
  if (obj.attempt && typeof obj.attempt === "object") {
    const a = obj.attempt as Record<string, unknown>;
    if (typeof a.state === "string" && typeof a.effective_start === "string" && typeof a.effective_end === "string") {
      attempt = {
        id: Number(a.id),
        state: a.state,
        submission_id: a.submission_id == null ? null : Number(a.submission_id),
        submission_review_id: a.submission_review_id == null ? null : Number(a.submission_review_id),
        review_assignment_id: a.review_assignment_id == null ? null : Number(a.review_assignment_id),
        effective_start: a.effective_start,
        effective_end: a.effective_end,
        completed_at: typeof a.completed_at === "string" ? a.completed_at : null,
        completion_source: typeof a.completion_source === "string" ? a.completion_source : null,
        reopen_count: Number(a.reopen_count ?? 0)
      };
    }
  }

  return {
    serverNowMs,
    syncedPerfMs,
    enabled: Boolean(obj.enabled),
    hasActiveAccess: Boolean(obj.has_active_access),
    attempt
  };
}

const AUTHORITATIVE_POLL_MS = 15_000;

/**
 * Student-facing PrairieTest CBTF exam lifecycle banner (v2 §5.4 / Codex C2, H1, H11).
 *
 * Anchors its countdown on authoritative `server_now` returned by
 * `get_student_prairietest_exam_state`, advances elapsed time monotonically via
 * `performance.now()` (immune to client clock skew), schedules refreshes at both
 * `effective_start` and `effective_end`, polls authoritatively every 15s (covering
 * proctor extensions, reopens, and bulk-batch expiries), and renders explicit states
 * for active (with 10m / 5m / 1m thresholds), waiting, submitted, revoked, expired,
 * and unavailable.
 */
export function PrairieTestExamBanner({ assignmentId }: { assignmentId: number }) {
  const { role } = useClassProfiles();
  const isStudent = role.role === "student";
  const { exam } = useAssignmentPrairieTestExam(isStudent ? assignmentId : undefined);
  const assignmentController = useAssignmentController();
  const submissionController = useSubmissionControllerMaybe();
  const myReviewAssignments = useMyReviewAssignments();
  const selfReviewRubric = useRubric("self-review");
  const router = useRouter();

  const [authState, setAuthState] = useState<AuthoritativeExamState | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [tickPerfMs, setTickPerfMs] = useState(() => (typeof performance !== "undefined" ? performance.now() : 0));

  const prevSignatureRef = useRef<string | null>(null);
  const startBoundaryFiredRef = useRef<string | null>(null);
  const endBoundaryFiredRef = useRef<string | null>(null);

  const selfReviewAssignment = useMemo(
    () =>
      myReviewAssignments.find(
        (ra) =>
          ra.assignment_id === assignmentId &&
          (selfReviewRubric ? ra.rubric_id === selfReviewRubric.id : ra.deadline_source === "prairietest")
      ),
    [myReviewAssignments, assignmentId, selfReviewRubric]
  );

  const refreshControllers = useCallback(() => {
    void assignmentController.refetchAllRubricData();
    void assignmentController.reviewAssignments.refetchAll();
    void assignmentController.submissions.refetchAll();
    void submissionController?.submission_reviews.refetchAll();
    router.refresh();
  }, [assignmentController, submissionController, router]);

  const refreshAuthoritativeState = useCallback(async () => {
    if (!isStudent || !exam?.enabled) return;
    const client = createClient();
    const perfBefore = performance.now();
    const { data, error } = await client.rpc("get_student_prairietest_exam_state", {
      p_assignment_id: assignmentId
    });
    const perfAfter = performance.now();
    const midpointPerf = perfBefore + (perfAfter - perfBefore) / 2;

    if (error) {
      setFetchError(error.message);
      return;
    }
    const parsed = parseStudentExamState(data, midpointPerf);
    if (!parsed) {
      setFetchError("Unable to parse exam state");
      return;
    }

    setFetchError(null);
    setAuthState(parsed);
    setTickPerfMs(perfAfter);

    const nextSig = `${parsed.hasActiveAccess}|${parsed.attempt?.state ?? "none"}|${parsed.attempt?.effective_start ?? ""}|${parsed.attempt?.effective_end ?? ""}|${parsed.attempt?.reopen_count ?? 0}|${parsed.attempt?.submission_id ?? ""}`;
    if (prevSignatureRef.current !== null && prevSignatureRef.current !== nextSig) {
      refreshControllers();
    }
    prevSignatureRef.current = nextSig;
  }, [isStudent, exam?.enabled, assignmentId, refreshControllers]);

  // Initial load, authoritative 15s poll (covers extensions, reopens, bulk expiries),
  // plus immediate refresh on reconnect, tab focus, or review-assignment mutation.
  useEffect(() => {
    if (!isStudent || !exam?.enabled) return;
    void refreshAuthoritativeState();

    const pollInterval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void refreshAuthoritativeState();
      }
    }, AUTHORITATIVE_POLL_MS);

    const onReconnect = () => {
      void refreshAuthoritativeState();
      refreshControllers();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void refreshAuthoritativeState();
      }
    };

    window.addEventListener("online", onReconnect);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(pollInterval);
      window.removeEventListener("online", onReconnect);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isStudent, exam?.enabled, refreshAuthoritativeState, refreshControllers]);

  // Immediately re-sync authoritative attempt state when the student completes their self-review
  // or when review assignment due_date / completion_source updates via Realtime.
  const raSyncKey = `${selfReviewAssignment?.id ?? ""}|${selfReviewAssignment?.completed_at ?? ""}|${selfReviewAssignment?.completion_source ?? ""}|${selfReviewAssignment?.due_date ?? ""}`;
  useEffect(() => {
    if (!isStudent || !exam?.enabled) return;
    void refreshAuthoritativeState();
  }, [isStudent, exam?.enabled, raSyncKey, refreshAuthoritativeState]);

  const attempt = authState?.attempt ?? null;
  const authoritativeNowMs = authState
    ? authState.serverNowMs + Math.max(0, tickPerfMs - authState.syncedPerfMs)
    : null;

  const effectiveStartIso = attempt?.effective_start ?? null;
  const effectiveEndIso = attempt?.effective_end ?? selfReviewAssignment?.due_date ?? null;
  const effectiveStartMs = effectiveStartIso ? Date.parse(effectiveStartIso) : null;
  const effectiveEndMs = effectiveEndIso ? Date.parse(effectiveEndIso) : null;

  const msUntilStart =
    effectiveStartMs != null && authoritativeNowMs != null ? effectiveStartMs - authoritativeNowMs : null;
  const remainingMs = effectiveEndMs != null && authoritativeNowMs != null ? effectiveEndMs - authoritativeNowMs : null;

  // Tick every second while an active or upcoming exam boundary is running, and fire
  // authoritative refreshes at BOTH effective_start and effective_end boundaries.
  useEffect(() => {
    if (!isStudent || !exam?.enabled || !authState) return;
    const shouldTick =
      attempt?.state === "active" ||
      attempt?.state === "waiting_for_submission" ||
      (msUntilStart != null && msUntilStart > 0);
    if (!shouldTick) return;

    const interval = window.setInterval(() => {
      const nowPerf = performance.now();
      setTickPerfMs(nowPerf);
      const currentServerMs = authState.serverNowMs + Math.max(0, nowPerf - authState.syncedPerfMs);

      if (effectiveStartMs != null && currentServerMs >= effectiveStartMs && effectiveStartIso) {
        if (startBoundaryFiredRef.current !== effectiveStartIso) {
          startBoundaryFiredRef.current = effectiveStartIso;
          void refreshAuthoritativeState();
          refreshControllers();
        }
      }

      if (effectiveEndMs != null && currentServerMs >= effectiveEndMs && effectiveEndIso) {
        if (endBoundaryFiredRef.current !== effectiveEndIso) {
          endBoundaryFiredRef.current = effectiveEndIso;
          void refreshAuthoritativeState();
          refreshControllers();
        }
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [
    isStudent,
    exam?.enabled,
    authState,
    attempt?.state,
    msUntilStart,
    effectiveStartMs,
    effectiveStartIso,
    effectiveEndMs,
    effectiveEndIso,
    refreshAuthoritativeState,
    refreshControllers
  ]);

  if (!isStudent || !exam?.enabled) {
    return null;
  }

  if (!authState && fetchError) {
    return (
      <Box px={4} pt={2}>
        <Alert.Root status="warning" size="sm">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>Unable to sync CBTF exam timer</Alert.Title>
            <Alert.Description>Retrying connection to Pawtograder automatically. ({fetchError})</Alert.Description>
          </Alert.Content>
        </Alert.Root>
      </Box>
    );
  }

  if (!authState) {
    return null;
  }

  // Explicit state resolution (Codex H1):
  // - Authoritative `attempt.state` ALWAYS takes precedence over potentially stale client review_assignment caches
  //   (so a reopened attempt with completion_source=null is NEVER masked by an older review_assignment row).
  // - Always check "revoked" BEFORE "expired".
  // - Distinguish upcoming windows (msUntilStart > 0) from active windows.
  let resolvedState:
    | "submitted"
    | "revoked"
    | "expired"
    | "waiting_for_submission"
    | "scheduled"
    | "active"
    | "unavailable";
  if (attempt) {
    const attemptSource = attempt.completion_source;
    if (attempt.state === "submitted") {
      resolvedState = "submitted";
    } else if (attempt.state === "revoked" || attemptSource === "revoked") {
      resolvedState = "revoked";
    } else if (attempt.state === "expired" || attemptSource === "expired") {
      resolvedState = "expired";
    } else if (attempt.state === "waiting_for_submission") {
      resolvedState = "waiting_for_submission";
    } else if (attempt.state === "active") {
      if (msUntilStart != null && msUntilStart > 0) {
        resolvedState = "scheduled";
      } else if (remainingMs != null && remainingMs <= 0) {
        resolvedState = "expired";
      } else {
        resolvedState = "active";
      }
    } else {
      resolvedState = "unavailable";
    }
  } else if (selfReviewAssignment?.completed_at) {
    const raSource = selfReviewAssignment.completion_source;
    if (raSource === "revoked") {
      resolvedState = "revoked";
    } else if (raSource === "expired") {
      resolvedState = "expired";
    } else {
      resolvedState = "submitted";
    }
  } else if (authState.hasActiveAccess) {
    resolvedState = msUntilStart != null && msUntilStart > 0 ? "scheduled" : "active";
  } else {
    resolvedState = "unavailable";
  }

  if (resolvedState === "scheduled") {
    return (
      <Box px={4} pt={2}>
        <Alert.Root status="info" size="sm">
          <Alert.Indicator />
          <Flex w="100%" justify="space-between" align="center" flexWrap="wrap" gap={2}>
            <Text fontWeight="semibold" fontSize="sm">
              PrairieTest CBTF Exam Scheduled
            </Text>
            {msUntilStart != null && (
              <HStack gap={2}>
                <Text fontSize="xs" color="fg.muted">
                  Starts in:
                </Text>
                <Badge colorPalette="blue" fontFamily="mono" size="md">
                  {formatRemaining(msUntilStart)}
                </Badge>
              </HStack>
            )}
          </Flex>
        </Alert.Root>
      </Box>
    );
  }

  if (resolvedState === "unavailable") {
    return (
      <Box px={4} pt={2}>
        <Alert.Root status="info" size="sm">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>PrairieTest CBTF Exam Not Active</Alert.Title>
            <Alert.Description>
              This exam is only accessible during your scheduled PrairieTest CBTF session.
            </Alert.Description>
          </Alert.Content>
        </Alert.Root>
      </Box>
    );
  }

  if (resolvedState === "waiting_for_submission") {
    return (
      <Box px={4} pt={2}>
        <Alert.Root status="error" size="sm">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>CBTF Check-In Active — Waiting for Submission</Alert.Title>
            <Alert.Description>
              Your PrairieTest check-in is active, but no submission is available for this exam yet. Notify your proctor
              or instructor immediately; this page will update automatically once provisioned.
            </Alert.Description>
          </Alert.Content>
        </Alert.Root>
      </Box>
    );
  }

  if (resolvedState === "submitted") {
    return (
      <Box px={4} pt={2}>
        <Alert.Root status="success" size="sm">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>CBTF Exam Submitted</Alert.Title>
            <Alert.Description>
              Your self-review annotations have been submitted and locked for grading.
            </Alert.Description>
          </Alert.Content>
        </Alert.Root>
      </Box>
    );
  }

  if (resolvedState === "revoked") {
    return (
      <Box px={4} pt={2}>
        <Alert.Root status="warning" size="sm">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>CBTF Exam Session Closed</Alert.Title>
            <Alert.Description>
              This exam session is no longer active. Contact your proctor if you believe this is an error.
            </Alert.Description>
          </Alert.Content>
        </Alert.Root>
      </Box>
    );
  }

  if (resolvedState === "expired") {
    return (
      <Box px={4} pt={2}>
        <Alert.Root status="info" size="sm">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>Exam Time Ended — Annotations Saved</Alert.Title>
            <Alert.Description>
              Your CBTF exam window has ended. All annotations you saved before expiry are recorded and will be graded
              by course staff.
            </Alert.Description>
          </Alert.Content>
        </Alert.Root>
      </Box>
    );
  }

  // Active state with 10m / 5m / 1m warning tiers
  const isOneMinUrgent = remainingMs != null && remainingMs <= 60_000;
  const isFiveMinWarning = remainingMs != null && remainingMs <= 5 * 60_000;
  const isTenMinNotice = remainingMs != null && remainingMs <= 10 * 60_000;
  const status = isOneMinUrgent ? "error" : isFiveMinWarning ? "warning" : "info";
  const badgePalette = isOneMinUrgent ? "red" : isFiveMinWarning ? "orange" : isTenMinNotice ? "yellow" : "blue";

  return (
    <Box px={4} pt={2}>
      <Alert.Root status={status} size="sm">
        <Alert.Indicator />
        <Flex w="100%" justify="space-between" align="center" flexWrap="wrap" gap={2}>
          <HStack gap={2}>
            <Text fontWeight="semibold" fontSize="sm">
              PrairieTest CBTF Exam Active
            </Text>
            {(attempt?.reopen_count ?? 0) > 0 && (
              <Badge colorPalette="purple" size="xs">
                Reopened
              </Badge>
            )}
            {isOneMinUrgent ? (
              <Badge colorPalette="red" size="xs">
                Less than 1 min left
              </Badge>
            ) : isFiveMinWarning ? (
              <Badge colorPalette="orange" size="xs">
                Under 5 min left
              </Badge>
            ) : isTenMinNotice ? (
              <Badge colorPalette="yellow" size="xs">
                Under 10 min left
              </Badge>
            ) : null}
          </HStack>
          {remainingMs != null && (
            <HStack gap={2}>
              <Text fontSize="xs" color="fg.muted">
                Time remaining:
              </Text>
              <Badge colorPalette={badgePalette} fontFamily="mono" size="md">
                {formatRemaining(remainingMs)}
              </Badge>
            </HStack>
          )}
        </Flex>
      </Alert.Root>
    </Box>
  );
}
