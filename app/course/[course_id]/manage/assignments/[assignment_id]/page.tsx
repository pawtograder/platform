"use client";

import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { CourseFeatureGate } from "@/components/course/course-feature-gate";
import { useAssignmentController, useMyReviewAssignments } from "@/hooks/useAssignment";
import { useIsInstructor } from "@/hooks/useClassProfiles";
import { useCourseController } from "@/hooks/useCourseController";
import { getAssignmentLifecycleStatus, NO_REPO_MODES } from "@/lib/assignmentRepoReadiness";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import TableController from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import { Badge, CardBody, CardRoot, HStack, Separator, Tabs, Text, VStack } from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";
import AssignmentDashboard from "./assignmentDashboard";
import { AssignmentExportControls } from "./assignmentsTable";
import CreateSubmissionForStudentDialog from "./createSubmissionForStudentDialog";
import ReviewAssignmentsTable from "./reviewAssignmentsTable";
import { AssignmentReposAndReadinessBar } from "./RepoSetupStatus";

const VALID_TABS = ["dashboard", "assigned-grading"] as const;

function AssignmentHomeTabs({
  hasReviewAssignments,
  tableController
}: {
  hasReviewAssignments: boolean;
  tableController: TableController<"submissions"> | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get("tab");
  const tabFromUrl = VALID_TABS.includes(tabParam as (typeof VALID_TABS)[number])
    ? (tabParam as (typeof VALID_TABS)[number])
    : null;

  return (
    <Tabs.Root
      value={tabFromUrl ?? (hasReviewAssignments ? "assigned-grading" : "dashboard")}
      onValueChange={(details) => {
        const tab = details.value as (typeof VALID_TABS)[number];
        if (VALID_TABS.includes(tab)) {
          const params = new URLSearchParams(searchParams.toString());
          params.set("tab", tab);
          router.replace(`${pathname}?${params.toString()}`);
        }
      }}
      variant="enclosed"
      lazyMount
      unmountOnExit
    >
      <Tabs.List>
        <Tabs.Trigger value="dashboard">Dashboard</Tabs.Trigger>
        <Tabs.Trigger value="assigned-grading">Grading assigned to me</Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="dashboard">
        <AssignmentDashboard tableController={tableController} />
      </Tabs.Content>
      <Tabs.Content value="assigned-grading">
        <ReviewAssignmentsTable />
      </Tabs.Content>
    </Tabs.Root>
  );
}

/** Isolated leaf so its 60-second clock tick only re-renders the badge, not AssignmentHome or AssignmentsTable. */
function AssignmentLifecycleBadge({
  releaseDate,
  dueDate
}: {
  releaseDate: string | null | undefined;
  dueDate: string | null | undefined;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const lifecycle = getAssignmentLifecycleStatus({ release_date: releaseDate, due_date: dueDate }, nowMs);
  return (
    <Badge colorPalette={lifecycle.colorPalette} variant="subtle">
      {lifecycle.label}
    </Badge>
  );
}

function ScheduleItem({ label, date }: { label: string; date: string | null | undefined }) {
  return (
    <HStack gap={1.5} align="baseline">
      <Text fontSize="xs" fontWeight="medium" color="fg.muted">
        {label}:
      </Text>
      <Text fontSize="sm">
        {date ? (
          <TimeZoneAwareDate date={date} format="Pp" />
        ) : (
          <Text as="span" color="fg.muted">
            N/A
          </Text>
        )}
      </Text>
    </HStack>
  );
}

export default function AssignmentHome() {
  const controller = useAssignmentController();
  const assignment = controller.assignment;
  const myReviewAssignments = useMyReviewAssignments();
  const hasReviewAssignments = myReviewAssignments.length > 0;
  const { classRealTimeController } = useCourseController();
  const { assignment_id } = useParams();
  const isInstructor = useIsInstructor();
  const supabase = useMemo(() => createClient(), []);

  const [tableController, setTableController] = useState<TableController<"submissions"> | null>(null);

  useEffect(() => {
    if (!assignment_id) return;

    Sentry.addBreadcrumb({
      category: "tableController",
      message: "Creating TableController for submissions_with_grades_for_assignment_nice",
      level: "info"
    });

    const query = supabase
      .from("submissions_with_grades_for_assignment_nice")
      .select("*")
      .eq("assignment_id", Number(assignment_id));

    const tc = new TableController({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      query: query as any,
      client: supabase,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      table: "submissions_with_grades_for_assignment_nice" as any
    });

    setTableController(tc);

    return () => {
      tc.close();
    };
  }, [supabase, assignment_id, classRealTimeController]);

  if (!assignment) {
    return <div>Assignment not found</div>;
  }

  const hasRepoSection = !NO_REPO_MODES.has(assignment.repo_mode ?? "");

  return (
    <VStack align="stretch" gap={4} mt={3}>
      <CardRoot variant="outline">
        <CardBody py={3} px={4}>
          <VStack align="stretch" gap={3}>
            <HStack justify="space-between" align="center" wrap="wrap" gap={3}>
              <HStack gap={3} wrap="wrap" align="center">
                <AssignmentLifecycleBadge releaseDate={assignment.release_date} dueDate={assignment.due_date} />
                {assignment.git_provider === "forgejo" && (
                  <Badge colorPalette="orange" variant="subtle">
                    Forgejo
                  </Badge>
                )}
                <ScheduleItem label="Released" date={assignment.release_date} />
                {/* Mastery-grading courses start grading at the suggested date rather than the
                    hard deadline (#894). "Due" keeps meaning the enforced deadline for staff, so
                    nobody has to guess which date the autograder actually applies. */}
                {assignment.suggested_due_date && (
                  <CourseFeatureGate feature={COURSE_FEATURES.SUGGESTED_DUE_DATE}>
                    <>
                      <Separator orientation="vertical" height="3.5" display={{ base: "none", sm: "block" }} />
                      <ScheduleItem label="Suggested due" date={assignment.suggested_due_date} />
                    </>
                  </CourseFeatureGate>
                )}
                <Separator orientation="vertical" height="3.5" display={{ base: "none", sm: "block" }} />
                <ScheduleItem label="Due" date={assignment.due_date} />
              </HStack>

              <HStack gap={2} wrap="wrap">
                {assignment.repo_mode === "none" && (
                  <CreateSubmissionForStudentDialog
                    assignmentId={assignment.id}
                    groupConfig={(assignment.group_config ?? "individual") as "individual" | "groups" | "both"}
                    onSubmissionCreated={async () => {
                      // Pull the just-created submission into the table cache; without
                      // this the new row only appears after a full page reload.
                      try {
                        await tableController?.refetchAll();
                      } catch (e) {
                        Sentry.captureException(e);
                      }
                    }}
                  />
                )}
                {isInstructor && (
                  <AssignmentExportControls assignment_id={assignment.id} class_id={assignment.class_id} />
                )}
              </HStack>
            </HStack>

            {hasRepoSection && (
              <>
                <Separator />
                <AssignmentReposAndReadinessBar />
              </>
            )}
          </VStack>
        </CardBody>
      </CardRoot>

      <Suspense fallback={null}>
        <AssignmentHomeTabs hasReviewAssignments={hasReviewAssignments} tableController={tableController} />
      </Suspense>
    </VStack>
  );
}
