import { getTrustedRequestIp, parseCbtfMiddlewareState } from "@/lib/prairietest/requestIp";
import { createServerClient } from "@supabase/ssr";
import { sessionCookieOptions } from "@/utils/channels";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { Box, Button, CardBody, CardHeader, CardRoot, CardTitle, Flex, Heading, Text, VStack } from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import { cookies, headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

export default async function CbtfLockdownPage() {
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
    redirect("/sign-in?redirect=/cbtf-lockdown");
  }

  let state = null;
  if (clientIp) {
    const { data } = await supabase.rpc("get_cbtf_middleware_state", { p_client_ip: clientIp });
    state = parseCbtfMiddlewareState(data);
  }

  if (!state?.denied) {
    return (
      <Flex minH="100vh" align="center" justify="center" p={6} bg="bg.canvas">
        <CardRoot maxW="lg" w="100%">
          <CardHeader>
            <CardTitle>CBTF Exam Mode Inactive</CardTitle>
          </CardHeader>
          <CardBody>
            <VStack align="start" gap={4}>
              <Text color="fg.muted">
                You are not currently inside a restricted CBTF testing session. You may return to your courses normally.
              </Text>
              <Button asChild colorPalette="blue">
                <Link href="/course">Go to Courses</Link>
              </Button>
            </VStack>
          </CardBody>
        </CardRoot>
      </Flex>
    );
  }

  const activeExams = state.active_exams;
  const assignmentIds = activeExams.map((e) => e.assignment_id);
  const reviewAssignmentIds = activeExams
    .map((e) => e.review_assignment_id)
    .filter((id): id is number => id != null && Number.isFinite(id));

  const [{ data: assignments }, { data: reviewAssignments }] = await Promise.all([
    assignmentIds.length > 0
      ? supabase.from("assignments").select("id, title, class_id").in("id", assignmentIds)
      : Promise.resolve({ data: [] as { id: number; title: string; class_id: number }[] }),
    reviewAssignmentIds.length > 0
      ? supabase
          .from("review_assignments")
          .select("id, assignment_id, submission_id, due_date, completed_at")
          .in("id", reviewAssignmentIds)
      : Promise.resolve({
          data: [] as {
            id: number;
            assignment_id: number;
            submission_id: number;
            due_date: string;
            completed_at: string | null;
          }[]
        })
  ]);

  const titleByAssignment = new Map<number, string>();
  for (const a of assignments ?? []) {
    titleByAssignment.set(a.id, a.title);
  }
  const raById = new Map<number, { id: number; submission_id: number; completed_at: string | null }>();
  for (const ra of reviewAssignments ?? []) {
    raById.set(ra.id, ra);
  }

  // Report missing-submission arrivals to Sentry with student UID, client IP, and assignment ID.
  const waitingExams = activeExams.filter(
    (e) => e.submission_id == null || e.attempt_state === "waiting_for_submission"
  );
  for (const exam of waitingExams) {
    Sentry.captureMessage("PrairieTest CBTF student arrived with missing submission", {
      level: "error",
      tags: {
        feature: "prairietest",
        reason: "missing_submission",
        assignment_id: String(exam.assignment_id),
        class_id: String(exam.class_id)
      },
      extra: {
        user_uid: userData.user.email ?? userData.user.id,
        client_ip: clientIp,
        assignment_id: exam.assignment_id,
        class_id: exam.class_id,
        attempt_id: exam.attempt_id,
        attempt_state: exam.attempt_state
      }
    });
  }

  return (
    <Flex minH="100vh" align="center" justify="center" p={6} bg="bg.canvas">
      <CardRoot maxW="xl" w="100%">
        <CardHeader>
          <Heading size="lg">CBTF Proctored Exam Mode</Heading>
          <Text fontSize="sm" color="fg.muted" mt={1}>
            Pawtograder access is restricted while inside a PrairieTest testing center. Only exams with an active
            check-in are accessible.
          </Text>
        </CardHeader>
        <CardBody>
          <VStack align="stretch" gap={4}>
            {activeExams.length === 0 ? (
              <Box p={4} borderWidth="1px" borderRadius="md" bg="bg.subtle">
                <Text fontWeight="semibold" mb={1}>
                  No active Pawtograder exam found
                </Text>
                <Text fontSize="sm" color="fg.muted">
                  General course pages, discussions, and prior submissions are disabled during CBTF sessions. If you
                  expected a Pawtograder exam here, verify that you have checked in with the proctor in PrairieTest and
                  refresh this page.
                </Text>
              </Box>
            ) : (
              activeExams.map((exam) => {
                const title = titleByAssignment.get(exam.assignment_id) ?? `Exam Assignment #${exam.assignment_id}`;
                const ra = exam.review_assignment_id != null ? raById.get(exam.review_assignment_id) : undefined;
                const missingSubmission = exam.submission_id == null || exam.attempt_state === "waiting_for_submission";

                if (missingSubmission) {
                  return (
                    <Box
                      key={exam.assignment_id}
                      p={4}
                      borderWidth="1px"
                      borderColor="border.error"
                      borderRadius="md"
                      bg="bg.error"
                    >
                      <Text fontWeight="semibold" color="fg.error" mb={1}>
                        {title} — No Submission Available
                      </Text>
                      <Text fontSize="sm" color="fg.error">
                        Your PrairieTest check-in is active, but no submission is available for this exam yet. Please
                        notify your proctor or instructor immediately so they can provision or verify your submission,
                        then refresh this page.
                      </Text>
                    </Box>
                  );
                }

                const query = new URLSearchParams();
                if (exam.review_assignment_id != null) {
                  query.set("review_assignment_id", String(exam.review_assignment_id));
                }
                if (exam.submission_review_id != null) {
                  query.set("selected_review_id", String(exam.submission_review_id));
                }
                const qs = query.toString();
                const href = `/course/${exam.class_id}/assignments/${exam.assignment_id}/submissions/${exam.submission_id}/files${
                  qs ? `?${qs}` : ""
                }`;
                const isCompleted =
                  exam.attempt_state === "submitted" ||
                  exam.attempt_state === "expired" ||
                  exam.attempt_state === "revoked" ||
                  Boolean(ra?.completed_at);

                return (
                  <Box key={exam.assignment_id} p={4} borderWidth="1px" borderRadius="md" bg="bg.subtle">
                    <Flex justify="space-between" align="center" gap={4} flexWrap="wrap">
                      <VStack align="start" gap={0.5}>
                        <Text fontWeight="semibold">{title}</Text>
                        {exam.effective_end && (
                          <Text fontSize="xs" color="fg.muted">
                            Session ends at {new Date(exam.effective_end).toLocaleTimeString()}
                          </Text>
                        )}
                      </VStack>
                      <Button asChild colorPalette="green">
                        <Link href={href}>{isCompleted ? "View Exam Status" : "Enter Exam"}</Link>
                      </Button>
                    </Flex>
                  </Box>
                );
              })
            )}
          </VStack>
        </CardBody>
      </CardRoot>
    </Flex>
  );
}
