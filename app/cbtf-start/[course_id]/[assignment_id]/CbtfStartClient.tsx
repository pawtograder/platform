"use client";

import { buildCbtfExamEntryPath } from "@/lib/prairietest/requestIp";
import { createClient } from "@/utils/supabase/client";
import {
  Box,
  Button,
  CardBody,
  CardHeader,
  CardRoot,
  Flex,
  Heading,
  HStack,
  Spinner,
  Text,
  VStack
} from "@chakra-ui/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

interface CbtfStartClientProps {
  courseId: number;
  assignmentId: number;
  initialState: "waiting_for_submission" | "waiting_for_checkin" | "not_enabled" | "completed";
  initialStatusLabel?: string;
}

const MAX_AUTO_POLLS = 15; // 30s at 2s intervals for webhook delivery lag
const POLL_INTERVAL_MS = 2000;

export function CbtfStartClient({ courseId, assignmentId, initialState, initialStatusLabel }: CbtfStartClientProps) {
  const router = useRouter();
  const [state, setState] = useState(initialState);
  const [statusLabel, setStatusLabel] = useState<string | undefined>(initialStatusLabel);
  const [checking, setChecking] = useState(false);
  const [pollCount, setPollCount] = useState(0);

  const checkAccess = useCallback(async () => {
    setChecking(true);
    try {
      const supabase = createClient();
      const { data, error } = await supabase.rpc("get_student_prairietest_exam_state", {
        p_assignment_id: assignmentId
      });
      if (error || !data || typeof data !== "object" || Array.isArray(data)) {
        return;
      }
      const obj = data as Record<string, unknown>;
      if (!obj.enabled) {
        setState("not_enabled");
        return;
      }
      const attempt =
        obj.attempt && typeof obj.attempt === "object" && !Array.isArray(obj.attempt)
          ? (obj.attempt as Record<string, unknown>)
          : null;
      const attemptState = typeof attempt?.state === "string" ? attempt.state : null;
      const submissionId = attempt?.submission_id == null ? null : Number(attempt.submission_id);
      const reviewAssignmentId = attempt?.review_assignment_id == null ? null : Number(attempt.review_assignment_id);
      const submissionReviewId = attempt?.submission_review_id == null ? null : Number(attempt.submission_review_id);
      const hasActiveAccess = Boolean(obj.has_active_access);

      if (hasActiveAccess && submissionId != null && Number.isFinite(submissionId)) {
        const entryUrl = buildCbtfExamEntryPath({
          classId: courseId,
          assignmentId,
          submissionId,
          reviewAssignmentId,
          submissionReviewId
        });
        router.replace(entryUrl);
        return;
      }

      if (attemptState === "waiting_for_submission") {
        setState("waiting_for_submission");
      } else if (attemptState === "submitted" || attemptState === "expired" || attemptState === "revoked") {
        setState("completed");
        setStatusLabel(attemptState);
      } else {
        setState("waiting_for_checkin");
      }
    } finally {
      setChecking(false);
    }
  }, [assignmentId, courseId, router]);

  useEffect(() => {
    if (state !== "waiting_for_checkin" && state !== "waiting_for_submission") return;
    if (pollCount >= MAX_AUTO_POLLS) return;
    const timer = window.setTimeout(() => {
      setPollCount((c) => c + 1);
      void checkAccess();
    }, POLL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [state, pollCount, checkAccess]);

  const isAutoPolling =
    (state === "waiting_for_checkin" || state === "waiting_for_submission") && pollCount < MAX_AUTO_POLLS;

  return (
    <Flex minH="100vh" align="center" justify="center" p={6} bg="bg.canvas">
      <CardRoot maxW="xl" w="100%">
        <CardHeader>
          <Heading size="lg">PrairieTest CBTF Exam Launcher</Heading>
          <Text fontSize="sm" color="fg.muted" mt={1}>
            Launching your proctored Pawtograder exam session.
          </Text>
        </CardHeader>
        <CardBody>
          <VStack align="stretch" gap={4}>
            {state === "waiting_for_submission" && (
              <Box p={4} borderWidth="1px" borderColor="border.error" borderRadius="md" bg="bg.error">
                <Text fontWeight="semibold" color="fg.error" mb={1}>
                  Check-In Active — No Submission Available
                </Text>
                <Text fontSize="sm" color="fg.error">
                  Your PrairieTest check-in is active, but no submission is available for this exam yet. Please notify
                  your proctor or instructor immediately so they can provision or verify your submission; this page will
                  enter the exam automatically once ready.
                </Text>
              </Box>
            )}

            {state === "waiting_for_checkin" && (
              <Box p={4} borderWidth="1px" borderRadius="md" bg="bg.subtle">
                <HStack gap={2} mb={1}>
                  {isAutoPolling && <Spinner size="sm" />}
                  <Text fontWeight="semibold">
                    {isAutoPolling ? "Waiting for PrairieTest check-in…" : "No Active PrairieTest Check-In Found"}
                  </Text>
                </HStack>
                <Text fontSize="sm" color="fg.muted">
                  {isAutoPolling
                    ? "Checking with Pawtograder for your PrairieTest session. You will be redirected into your exam automatically as soon as check-in completes."
                    : "Your PrairieTest session is not active from this workstation yet. Confirm with your proctor that you are checked in to this exam in PrairieTest, then click Check Again."}
                </Text>
              </Box>
            )}

            {state === "completed" && (
              <Box p={4} borderWidth="1px" borderRadius="md" bg="bg.subtle">
                <Text fontWeight="semibold" mb={1}>
                  Exam Session Closed ({statusLabel ?? "completed"})
                </Text>
                <Text fontSize="sm" color="fg.muted">
                  Your CBTF exam session for this assignment is already {statusLabel ?? "closed"}. If your proctor
                  reopens or extends your session in PrairieTest, click Check Again.
                </Text>
              </Box>
            )}

            {state === "not_enabled" && (
              <Box p={4} borderWidth="1px" borderRadius="md" bg="bg.subtle">
                <Text fontWeight="semibold" mb={1}>
                  PrairieTest Exam Not Enabled
                </Text>
                <Text fontSize="sm" color="fg.muted">
                  This assignment is not currently configured for an active PrairieTest CBTF exam.
                </Text>
              </Box>
            )}

            <HStack gap={3} flexWrap="wrap">
              <Button
                colorPalette="blue"
                loading={checking}
                onClick={() => {
                  setPollCount(0);
                  void checkAccess();
                }}
              >
                Check Again
              </Button>
              <Button asChild variant="outline">
                <Link href="/cbtf-lockdown">View CBTF Exam Status</Link>
              </Button>
            </HStack>
          </VStack>
        </CardBody>
      </CardRoot>
    </Flex>
  );
}
