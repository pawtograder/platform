"use client";

import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { useAssignmentController, useMyReviewAssignments } from "@/hooks/useAssignment";
import { useCourseController } from "@/hooks/useCourseController";
import { useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import { CourseFeatureGate } from "@/components/course/course-feature-gate";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import TableController from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import { Box, DataList, HStack, Link, Tabs, Text, VStack } from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";
import { useIsInstructor } from "@/hooks/useClassProfiles";
import AssignmentDashboard from "./assignmentDashboard";
import { AssignmentExportControls } from "./assignmentsTable";
import CreateSubmissionForStudentDialog from "./createSubmissionForStudentDialog";
import ReviewAssignmentsTable from "./reviewAssignmentsTable";
import { AssignmentRepoSetupPanel, RepoSetupStateBadge, useAssignmentRepoSetup } from "./RepoSetupStatus";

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

export default function AssignmentHome() {
  const controller = useAssignmentController();
  const assignment = controller.assignment;
  const myReviewAssignments = useMyReviewAssignments();
  const hasReviewAssignments = myReviewAssignments.length > 0;
  const { classRealTimeController } = useCourseController();
  const repoSetup = useAssignmentRepoSetup();
  const { assignment_id } = useParams();
  const isInstructor = useIsInstructor();
  const supabase = useMemo(() => createClient(), []);
  const handoutHost = useRepoWebHost(assignment?.git_provider);
  const graderRepo = repoSetup.checks?.grader_repo;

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

  return (
    <Box>
      <Box>
        <HStack justify="space-between">
          <VStack align="flex-start">
            <DataList.Root orientation="horizontal">
              <DataList.Item>
                <DataList.ItemLabel>Released</DataList.ItemLabel>
                <DataList.ItemValue>
                  {assignment.release_date ? <TimeZoneAwareDate date={assignment.release_date} format="Pp" /> : "N/A"}
                </DataList.ItemValue>
              </DataList.Item>
              {/* Mastery-grading courses start grading at the suggested date rather than the
                  hard deadline (#894). "Due" keeps meaning the enforced deadline for staff, so
                  nobody has to guess which date the autograder actually applies. */}
              {assignment.suggested_due_date && (
                <CourseFeatureGate feature={COURSE_FEATURES.SUGGESTED_DUE_DATE}>
                  <DataList.Item>
                    <DataList.ItemLabel>Suggested due</DataList.ItemLabel>
                    <DataList.ItemValue>
                      <TimeZoneAwareDate date={assignment.suggested_due_date} format="Pp" />
                    </DataList.ItemValue>
                  </DataList.Item>
                </CourseFeatureGate>
              )}
              <DataList.Item>
                <DataList.ItemLabel>Due</DataList.ItemLabel>
                <DataList.ItemValue>
                  {assignment.due_date ? <TimeZoneAwareDate date={assignment.due_date} format="Pp" /> : "N/A"}
                </DataList.ItemValue>
              </DataList.Item>
              <DataList.Item>
                <DataList.ItemLabel>Handout repo</DataList.ItemLabel>
                <DataList.ItemValue>
                  {assignment.repo_mode === "fork_from_prior_assignment" ? (
                    <Text fontStyle="italic" color="fg.muted">
                      Copied from a prior assignment
                    </Text>
                  ) : assignment.template_repo ? (
                    handoutHost ? (
                      <Link href={`${handoutHost}/${assignment.template_repo}`} target="_blank">
                        {assignment.template_repo}
                      </Link>
                    ) : (
                      <Text>{assignment.template_repo}</Text>
                    )
                  ) : assignment.repo_mode === "none" || assignment.repo_mode === "no_submission" ? (
                    <Text fontStyle="italic" color="fg.muted">
                      No handout repository
                    </Text>
                  ) : repoSetup.rows.handout ? (
                    <RepoSetupStateBadge row={repoSetup.rows.handout} />
                  ) : (
                    <Text fontStyle="italic" color="fg.muted">
                      No handout repository
                    </Text>
                  )}
                </DataList.ItemValue>
              </DataList.Item>
              {assignment.repo_mode !== "none" && assignment.repo_mode !== "no_submission" && (
                <DataList.Item>
                  <DataList.ItemLabel>Grader repo</DataList.ItemLabel>
                  <DataList.ItemValue>
                    {/* The recorded pointer, not a name built from the naming convention: the
                        convention names a repository whether or not it was ever created, which is
                        how a missing solution repo used to show up only as a GitHub 404.
                        The grader stays on GitHub, for Forgejo assignments too (D6). */}
                    {graderRepo ? (
                      <Link href={`https://github.com/${graderRepo}`} target="_blank">
                        {graderRepo}
                      </Link>
                    ) : (
                      <HStack gap={2}>
                        <Text fontStyle="italic" color="fg.muted">
                          No grader repository
                        </Text>
                        {repoSetup.rows.solution && <RepoSetupStateBadge row={repoSetup.rows.solution} />}
                      </HStack>
                    )}
                  </DataList.ItemValue>
                </DataList.Item>
              )}
            </DataList.Root>
          </VStack>
          <HStack>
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
            {isInstructor && <AssignmentExportControls assignment_id={assignment.id} class_id={assignment.class_id} />}
          </HStack>
        </HStack>
      </Box>
      <AssignmentRepoSetupPanel />
      <Suspense fallback={null}>
        <AssignmentHomeTabs hasReviewAssignments={hasReviewAssignments} tableController={tableController} />
      </Suspense>
    </Box>
  );
}
