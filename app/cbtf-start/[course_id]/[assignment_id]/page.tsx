import {
  buildCbtfExamEntryPath,
  buildCbtfExamStartPath,
  getTrustedRequestIp,
  parseCbtfMiddlewareState
} from "@/lib/prairietest/requestIp";
import { sessionCookieOptions } from "@/utils/channels";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { Box, Button, CardBody, CardHeader, CardRoot, Flex, Heading, HStack, Text, VStack } from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import { createServerClient } from "@supabase/ssr";
import { cookies, headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { CbtfStartClient } from "./CbtfStartClient";

export const dynamic = "force-dynamic";

/**
 * Custom Start URL destination configured in PrairieTest (`/cbtf-start/[course_id]/[assignment_id]`).
 *
 * Placed outside `/course/[course_id]/layout.tsx` so students redirected straight from
 * PrairieTest while under global CBTF `deny_access` lockdown never hit course-level SSR
 * queries before their `allow_access` webhook finishes landing.
 */
export default async function CbtfStartPage({
  params
}: {
  params: Promise<{ course_id: string; assignment_id: string }>;
}) {
  const { course_id, assignment_id } = await params;
  const courseId = Number.parseInt(course_id, 10);
  const assignmentId = Number.parseInt(assignment_id, 10);
  if (!Number.isInteger(courseId) || courseId <= 0 || !Number.isInteger(assignmentId) || assignmentId <= 0) {
    redirect("/cbtf-lockdown");
  }

  const headersList = await headers();
  const cookieStore = await cookies();
  const clientIp = getTrustedRequestIp(headersList);
  const forwardedHeaderName = (process.env.PRAIRIETEST_IP_HEADER || "x-forwarded-for").trim().toLowerCase();
  const forwardedHeaderValue = headersList.get(forwardedHeaderName);

  const supabase = createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      ...sessionCookieOptions(),
      global: forwardedHeaderValue ? { headers: { [forwardedHeaderName]: forwardedHeaderValue } } : undefined,
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll() {
          // Server component: cookies are managed in middleware
        }
      }
    }
  );

  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) {
    const startPath = buildCbtfExamStartPath(courseId, assignmentId);
    redirect(`/sign-in?redirect=${encodeURIComponent(startPath)}`);
  }

  // Check whether the caller is course staff (instructors/graders testing the Start URL)
  const [{ data: staffRoles }, { data: examStateRaw }, { data: mwRaw }] = await Promise.all([
    supabase
      .from("user_roles")
      .select("role")
      .eq("class_id", courseId)
      .eq("user_id", userData.user.id)
      .eq("disabled", false)
      .in("role", ["instructor", "grader"])
      .limit(1),
    supabase.rpc("get_student_prairietest_exam_state", { p_assignment_id: assignmentId }),
    clientIp ? supabase.rpc("get_cbtf_middleware_state", { p_client_ip: clientIp }) : Promise.resolve({ data: null })
  ]);

  const isStaff = (staffRoles ?? []).length > 0;
  if (isStaff) {
    return (
      <Flex minH="100vh" align="center" justify="center" p={6} bg="bg.canvas">
        <CardRoot maxW="xl" w="100%">
          <CardHeader>
            <Heading size="lg">PrairieTest Exam Start URL (Staff View)</Heading>
            <Text fontSize="sm" color="fg.muted" mt={1}>
              You are signed in as course staff. When a student is redirected to this URL by PrairieTest after CBTF
              check-in, Pawtograder launches them straight into their active proctored exam submission.
            </Text>
          </CardHeader>
          <CardBody>
            <VStack align="start" gap={4}>
              <Box p={3} borderWidth="1px" borderRadius="md" bg="bg.subtle" w="100%">
                <Text fontSize="sm">
                  To test the student experience end-to-end, sign in as a student enrolled in this course and open this
                  URL during an active PrairieTest check-in (or DAS manual window).
                </Text>
              </Box>
              <HStack gap={3}>
                <Button asChild colorPalette="blue">
                  <Link href={`/course/${courseId}/manage/assignments/${assignmentId}/prairietest`}>
                    Open PrairieTest Exam Settings
                  </Link>
                </Button>
                <Button asChild variant="outline">
                  <Link href={`/course/${courseId}/manage/assignments/${assignmentId}`}>Assignment Overview</Link>
                </Button>
              </HStack>
            </VStack>
          </CardBody>
        </CardRoot>
      </Flex>
    );
  }

  const mwState = parseCbtfMiddlewareState(mwRaw);
  const mwExam = mwState?.active_exams.find((e) => e.assignment_id === assignmentId);
  const resolvedClassId = mwExam?.class_id ?? courseId;

  const examState =
    examStateRaw && typeof examStateRaw === "object" && !Array.isArray(examStateRaw)
      ? (examStateRaw as Record<string, unknown>)
      : null;

  if (!examState?.enabled) {
    return <CbtfStartClient courseId={resolvedClassId} assignmentId={assignmentId} initialState="not_enabled" />;
  }

  const attempt =
    examState.attempt && typeof examState.attempt === "object" && !Array.isArray(examState.attempt)
      ? (examState.attempt as Record<string, unknown>)
      : null;
  const attemptState = typeof attempt?.state === "string" ? attempt.state : null;
  const submissionId = attempt?.submission_id == null ? null : Number(attempt.submission_id);
  const reviewAssignmentId = attempt?.review_assignment_id == null ? null : Number(attempt.review_assignment_id);
  const submissionReviewId = attempt?.submission_review_id == null ? null : Number(attempt.submission_review_id);
  const hasActiveAccess = Boolean(examState.has_active_access);

  // Fast path: student already has live access + bound submission -> launch directly into exam!
  if (hasActiveAccess && submissionId != null && Number.isFinite(submissionId)) {
    redirect(
      buildCbtfExamEntryPath({
        classId: resolvedClassId,
        assignmentId,
        submissionId,
        reviewAssignmentId,
        submissionReviewId
      })
    );
  }

  if (attemptState === "waiting_for_submission") {
    Sentry.captureMessage("PrairieTest CBTF student arrived at Start URL with missing submission", {
      level: "error",
      tags: {
        feature: "prairietest",
        reason: "missing_submission",
        assignment_id: String(assignmentId),
        class_id: String(resolvedClassId)
      },
      extra: {
        user_uid: userData.user.email ?? userData.user.id,
        client_ip: clientIp,
        assignment_id: assignmentId,
        class_id: resolvedClassId,
        attempt_id: attempt?.id ?? null,
        attempt_state: attemptState
      }
    });
    return (
      <CbtfStartClient courseId={resolvedClassId} assignmentId={assignmentId} initialState="waiting_for_submission" />
    );
  }

  if (attemptState === "submitted" || attemptState === "expired" || attemptState === "revoked") {
    return (
      <CbtfStartClient
        courseId={resolvedClassId}
        assignmentId={assignmentId}
        initialState="completed"
        initialStatusLabel={attemptState}
      />
    );
  }

  return <CbtfStartClient courseId={resolvedClassId} assignmentId={assignmentId} initialState="waiting_for_checkin" />;
}
