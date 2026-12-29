"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { hasHandout } from "@/lib/assignmentFormMatrix";
import { formatPlanDate } from "@/lib/assignmentFormPlan";
import { isRepoSetupPending, summarizeRepoReadiness } from "@/lib/assignmentRepoReadiness";
import { createClient } from "@/utils/supabase/client";
import { Assignment } from "@/utils/supabase/DatabaseTypes";
import { Box, Heading, HStack, Icon, Text, VStack } from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import { useCallback, useEffect, useState } from "react";
import { FiCheckCircle, FiCircle, FiXCircle } from "react-icons/fi";
import { RetrySetupButton, useAssignmentRepoSetup } from "../RepoSetupStatus";

/** What `get_assignment_config_health` returns. */
export type AssignmentConfigHealth = {
  missing_repo_source: boolean;
  released: boolean;
  group_count: number;
  repos_ready: number;
  repos_failed: number;
  repos_pending: number;
  submission_count: number;
};

/** Repository and submission counts for the edit page. Null until loaded, or if they can't be read. */
export function useAssignmentConfigHealth(assignmentId: number): {
  health: AssignmentConfigHealth | null;
  refresh: () => void;
} {
  const [health, setHealth] = useState<AssignmentConfigHealth | null>(null);
  const [token, setToken] = useState(0);
  const refresh = useCallback(() => setToken((n) => n + 1), []);
  useEffect(() => {
    if (!Number.isFinite(assignmentId)) return;
    let cancelled = false;
    createClient()
      .rpc("get_assignment_config_health", { p_assignment_id: assignmentId })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          // The form still works without the counts, so report it and carry on.
          Sentry.captureException(error);
          return;
        }
        setHealth(data as unknown as AssignmentConfigHealth);
      });
    return () => {
      cancelled = true;
    };
  }, [assignmentId, token]);
  return { health, refresh };
}

/**
 * Whether an assignment creates repositories but has nothing to create them from. Read from the row
 * the form loaded, so the banner shows even when the counts can't be read.
 */
export function lacksRepoSource(
  assignment: Pick<Assignment, "assignment_type" | "repo_mode" | "template_repo" | "source_assignment_id">
): boolean {
  if ((assignment.assignment_type ?? "code") !== "code") return false;
  switch (assignment.repo_mode) {
    case "template_only_staff":
    case "template_with_student_forks":
      return !hasHandout(assignment);
    case "fork_from_prior_assignment":
      return !assignment.source_assignment_id;
    default:
      return false;
  }
}

/**
 * Shown when an assignment is set to create repositories but has nothing to create them from
 * (#1282). Offers both ways out.
 */
export function MissingRepoSourceBanner({
  assignment,
  health,
  switchPending,
  canSwitch,
  onSwitchToNothing
}: {
  assignment: Assignment;
  health: AssignmentConfigHealth | null;
  /** True once the form has been switched to a kind without repositories, but not saved. */
  switchPending: boolean;
  /** Whether the kind can still change. The same check that locks the picker below the banner. */
  canSwitch: boolean;
  onSwitchToNothing: () => void;
}) {
  const { rows, rowsLoaded } = useAssignmentRepoSetup();
  // Still being created. The alert at the top of the page shows the progress.
  if (!rowsLoaded || isRepoSetupPending(rows.handout?.state)) return null;
  const lastError = rows.handout?.state === "failed" ? rows.handout.last_error : null;
  const unfinished = health ? health.repos_failed + health.repos_pending : 0;
  const released = !assignment.release_date || new Date(assignment.release_date).getTime() <= Date.now();
  const isFork = assignment.repo_mode === "fork_from_prior_assignment";
  if (switchPending) {
    return (
      <Alert status="info" title="Save changes to finish">
        <Text>This assignment will stop creating repositories.</Text>
      </Alert>
    );
  }
  const title =
    unfinished > 0
      ? `${unfinished} ${unfinished === 1 ? "repository" : "repositories"} can't be created`
      : "Repositories can't be created for this assignment";
  return (
    <Alert status={released || unfinished > 0 ? "error" : "warning"} title={title}>
      <Text>
        {isFork
          ? "Students are set to continue a prior assignment, but no usable prior assignment is chosen."
          : "This assignment gives students a copy of a handout, but it has no handout repository."}{" "}
        Choose how to fix it.
        {health?.submission_count === 0 && " No student work is affected."}
      </Text>
      {lastError && (
        <Text mt={2} overflowWrap="anywhere">
          The last attempt to create the handout failed: <ReportBlock>{lastError}</ReportBlock>
        </Text>
      )}
      <HStack mt={3} gap={2} wrap="wrap">
        {!isFork && (
          <RetrySetupButton
            assignmentId={assignment.id}
            classId={assignment.class_id}
            kind="handout"
            gitProvider={assignment.git_provider}
            label="Create the handout"
          />
        )}
        {canSwitch && (
          <Button type="button" size="xs" variant="outline" onClick={onSwitchToNothing}>
            Change to &quot;Nothing to submit&quot;
          </Button>
        )}
      </HStack>
    </Alert>
  );
}

function StatusItem({ state, children }: { state: "ok" | "bad" | "waiting"; children: React.ReactNode }) {
  const icon = state === "ok" ? FiCheckCircle : state === "bad" ? FiXCircle : FiCircle;
  const color = state === "ok" ? "fg.success" : state === "bad" ? "fg.error" : "fg.muted";
  return (
    <HStack as="li" align="flex-start" gap={2.5}>
      <Icon
        as={icon}
        boxSize={3.5}
        mt="3px"
        color={color}
        aria-label={state === "ok" ? "Done:" : state === "bad" ? "Problem:" : "Not done:"}
        role="img"
      />
      <Text fontSize="sm">{children}</Text>
    </HStack>
  );
}

/** Side panel for an existing assignment: where it stands, and what setup is left. */
export function AssignmentStatusSummary({
  assignment,
  health,
  timeZone
}: {
  assignment: Assignment;
  health: AssignmentConfigHealth | null;
  timeZone: string;
}) {
  const { rows, rowsLoaded, checks, checksError } = useAssignmentRepoSetup();
  const now = Date.now();
  const release = assignment.release_date ? new Date(assignment.release_date) : null;
  const due = assignment.due_date ? new Date(assignment.due_date) : null;
  const released = !!release && release.getTime() <= now;
  const readiness = summarizeRepoReadiness({
    rows,
    checks,
    checksError,
    repoMode: assignment.repo_mode,
    hasAutograder: assignment.has_autograder !== false,
    isForgejo: assignment.git_provider === "forgejo",
    hasTemplateRepo: !!assignment.template_repo,
    releaseDate: assignment.release_date,
    rowsLoaded
  });
  const repoTotal = health ? health.repos_ready + health.repos_failed + health.repos_pending : 0;
  const required = readiness.items.filter((item) => item.required);

  return (
    <>
      <Box p={5}>
        <Heading as="h3" fontSize="md" fontWeight="semibold" mb={3}>
          Status
        </Heading>
        <VStack align="stretch" gap={3}>
          {release && (
            <Box>
              <Text fontSize="sm" fontWeight="semibold">
                {released ? "Released" : "Releases"} {formatPlanDate(release, timeZone)}
              </Text>
              {health && readiness.applicable && (released || repoTotal > 0) && (
                <Text fontSize="sm" color={health.repos_failed > 0 ? "fg.error" : "fg.muted"}>
                  {repoTotal === 0
                    ? "No student repositories yet"
                    : `${health.repos_ready} of ${repoTotal} student repositories created`}
                </Text>
              )}
              {health && health.submission_count > 0 && (
                <Text fontSize="sm" color="fg.muted">
                  {health.submission_count} {health.submission_count === 1 ? "submission" : "submissions"}
                </Text>
              )}
            </Box>
          )}
          {due && (
            <Text fontSize="sm" fontWeight="semibold">
              {due.getTime() <= now ? "Was due" : "Due"} {formatPlanDate(due, timeZone)}
            </Text>
          )}
        </VStack>
      </Box>
      {readiness.applicable && (required.length > 0 || checksError) && (
        <Box p={5} borderTopWidth="1px" borderColor="border">
          <Heading as="h4" fontSize="sm" fontWeight="semibold" mb={2.5}>
            Setup
          </Heading>
          {required.length > 0 ? (
            <VStack as="ul" align="stretch" gap={2} listStyleType="none">
              {required.map((item) => (
                <StatusItem key={item.id} state={item.ok ? "ok" : item.pending ? "waiting" : "bad"}>
                  {item.label}
                </StatusItem>
              ))}
            </VStack>
          ) : (
            <Text fontSize="sm" color="fg.muted">
              Could not load the setup checks.
            </Text>
          )}
        </Box>
      )}
    </>
  );
}
