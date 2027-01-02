"use client";
import { ReportBlock } from "@/components/bugReport/ReportBlock";

import { toaster } from "@/components/ui/toaster";
import { useCapability } from "@/hooks/useClassProfiles";
import { useCourse, useCourseController } from "@/hooks/useCourseController";
import { useFormerGroupMembers } from "@/hooks/useArchivedAssignmentGroups";
import { useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import { useTableControllerTable } from "@/hooks/useTableControllerTable";
import { useVirtualizedRowWindow } from "@/hooks/useVirtualizedRowWindow";
import { EdgeFunctionError, resendOrgInvitation } from "@/lib/edgeFunctions";
import TableController, { useListTableControllerValues } from "@/lib/TableController";
import type { AssignmentGroupWithMembersAndMentor } from "@/utils/supabase/DatabaseTypes";
import { createClient } from "@/utils/supabase/client";
import { Database } from "@/utils/supabase/SupabaseTypes";
import {
  Badge,
  Box,
  Button,
  Code,
  FieldLabel,
  FieldRoot,
  Heading,
  HStack,
  Icon,
  Input,
  NativeSelect,
  NativeSelectField,
  Skeleton,
  Table,
  Text,
  VStack
} from "@chakra-ui/react";
import { ColumnDef, flexRender } from "@tanstack/react-table";
import { Select } from "chakra-react-select";
import {
  DialogRoot,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  DialogCloseTrigger
} from "@/components/ui/dialog";
import { CheckIcon, RefreshCw, GitPullRequest, ShieldCheck, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { FaExternalLinkAlt, FaTimes } from "react-icons/fa";
import { useList, useOne } from "@refinedev/core";
import { formatRelative } from "date-fns";
import { TZDate } from "@date-fns/tz";
import { currentJobs, SeedJobList } from "../groups/seedJobStatus";
import { useOwnerNames } from "../groups/transitionFields";
import { type SeedJob, useAssignmentGroupTransitions } from "../groups/useAssignmentGroupTransitions";
import { formerMembersText, RepositoryGroupCell } from "./repositoryGroupCell";
import { SyncReportIssuesLink } from "./SyncReportIssuesLink";
import { computeSyncStatus, type RepositoryRow, type SyncData } from "./sync-status-utils";

function ResendOrgInvitation({ userId, classId }: { userId?: string; classId?: number }) {
  const [isResending, setIsResending] = useState(false);
  const [inviteSent, setInviteSent] = useState(false);
  if (!userId || !classId) {
    return null;
  }
  return (
    <Button
      size="sm"
      variant="ghost"
      loading={isResending}
      disabled={inviteSent}
      onClick={async () => {
        const supabase = createClient();
        try {
          setIsResending(true);
          await resendOrgInvitation({ course_id: classId, user_id: userId }, supabase);
          toaster.success({
            title: "Invitation resent",
            description: "The student should receive an email from GitHub shortly."
          });
          setIsResending(false);
          setInviteSent(true);
        } catch (error) {
          setIsResending(false);
          if (error instanceof EdgeFunctionError) {
            toaster.error({ title: "Error", description: error.message + " " + error.details });
          } else {
            console.error(error);
            toaster.error({ title: "Error", description: "Failed to resend invitation." });
          }
        }
      }}
    >
      Resend invitation
    </Button>
  );
}

const ARCHIVED_GROUP_REPOSITORY = "This repository belongs to an archived group, so it is kept as it is.";
const FORGEJO_SYNC_UNAVAILABLE = "Handout sync isn't available for Forgejo repositories yet.";

function SyncStatusBadge({ row, latestTemplateSha }: { row: RepositoryRow; latestTemplateSha?: string | null }) {
  const syncData = row.sync_data as SyncData;
  const status = computeSyncStatus(row, latestTemplateSha);

  if (status === "Unavailable on Forgejo") {
    return (
      <Badge colorPalette="gray" title={FORGEJO_SYNC_UNAVAILABLE}>
        Unavailable on Forgejo
      </Badge>
    );
  }

  if (status === "No Sync Requested") {
    return <Badge colorPalette="gray">No Sync Requested</Badge>;
  }

  if (status === "Synced") {
    // Synced and up-to-date with PR info if available
    if (syncData?.pr_number && syncData?.pr_url) {
      return (
        <HStack gap={2}>
          <Badge colorPalette="green">Synced</Badge>
          <Link href={syncData.pr_url} target="_blank">
            <HStack gap={1} fontSize="sm" color="blue.600">
              <Icon as={GitPullRequest} boxSize={3} />
              <Text>PR#{syncData.pr_number}</Text>
            </HStack>
          </Link>
        </HStack>
      );
    }
    return <Badge colorPalette="green">Synced</Badge>;
  }

  if (status === "Not Up-to-date") {
    // Synced to desired SHA but template has moved forward
    return (
      <HStack gap={2}>
        <Badge colorPalette="red">Not Up-to-date</Badge>
        {syncData?.pr_number && syncData?.pr_url && (
          <Link href={syncData.pr_url} target="_blank">
            <HStack gap={1} fontSize="sm" color="blue.600">
              <Icon as={GitPullRequest} boxSize={3} />
              <Text>PR#{syncData.pr_number}</Text>
            </HStack>
          </Link>
        )}
      </HStack>
    );
  }

  if (status === "PR Open") {
    return (
      <HStack gap={2}>
        <Badge colorPalette="blue">PR Open</Badge>
        {syncData?.pr_url && syncData?.pr_number && (
          <Link href={syncData.pr_url} target="_blank">
            <HStack gap={1} fontSize="sm" color="blue.600">
              <Icon as={GitPullRequest} boxSize={3} />
              <Text>PR#{syncData.pr_number}</Text>
            </HStack>
          </Link>
        )}
      </HStack>
    );
  }

  if (status === "Sync Finalizing") {
    return (
      <HStack gap={2}>
        <Badge colorPalette="orange">Sync Finalizing</Badge>
        {syncData?.pr_url && syncData?.pr_number && (
          <Link href={syncData.pr_url} target="_blank">
            <HStack gap={1} fontSize="sm" color="blue.600">
              <Icon as={GitPullRequest} boxSize={3} />
              <Text>PR#{syncData.pr_number}</Text>
            </HStack>
          </Link>
        )}
      </HStack>
    );
  }

  if (status === "Sync Blocked") {
    // Nothing was written and no PR exists, so `unresolved_paths` is the only record of why
    // the update did not arrive. Showing it here is what turns "this repo is behind" into
    // something an instructor can act on: these are the files to ask the student about.
    const blockedPaths = syncData?.unresolved_paths ?? [];
    return (
      <VStack gap={2} alignItems="flex-start" width="full">
        <HStack gap={2}>
          <Badge colorPalette="orange">Sync Blocked</Badge>
          {syncData?.pr_number && syncData?.pr_url && (
            <Link href={syncData.pr_url} target="_blank">
              <HStack gap={1} fontSize="sm" color="blue.600">
                <Icon as={GitPullRequest} boxSize={3} />
                <Text>PR#{syncData.pr_number}</Text>
              </HStack>
            </Link>
          )}
        </HStack>
        <Box
          borderWidth="1px"
          borderColor="orange.500"
          bg="orange.50"
          _dark={{ bg: "orange.950", borderColor: "orange.800" }}
          px={3}
          py={2}
          borderRadius="md"
          width="full"
        >
          <Text fontSize="sm" color="orange.700" _dark={{ color: "orange.300" }} wordBreak="break-word">
            {/*
             * Deliberately says what the sync DID, not why. An unresolved path is not always a
             * file the student edited: the guard also leaves a file they deleted, a binary it
             * cannot merge, a path where they have a folder, a path blocked by a file of
             * theirs standing where a folder has to go, and a text patch that would not apply.
             * Naming the student's edits as the cause sent instructors to ask about work that
             * in several of those cases does not exist.
             */}
            {blockedPaths.length > 0
              ? `This update could not be applied safely to these paths, so nothing was written: ${blockedPaths.join(", ")}. Check them against the handout, resolve what is different, then sync again.`
              : "This update could not be applied safely to any of the paths it changes, so nothing was written. Check the repository against the handout, resolve what is different, then sync again."}
          </Text>
        </Box>
      </VStack>
    );
  }

  if (status === "Sync Error") {
    return (
      <VStack gap={2} alignItems="flex-start" width="full">
        <HStack gap={2}>
          <Badge colorPalette="red">Sync Error</Badge>
          {/*
           * The pull request an EARLIER revision opened, which the worker carries into a
           * terminal failure's sync_data because it is still open and still the thing the
           * student has to merge. computeSyncStatus reports the error ahead of "PR Open" so
           * the failure cannot hide behind it, which makes this link the only place the
           * instructor still sees the PR.
           */}
          {syncData?.pr_number && syncData?.pr_url && (
            <Link href={syncData.pr_url} target="_blank">
              <HStack gap={1} fontSize="sm" color="blue.600">
                <Icon as={GitPullRequest} boxSize={3} />
                <Text>PR#{syncData.pr_number}</Text>
              </HStack>
            </Link>
          )}
        </HStack>
        <Box
          borderWidth="1px"
          borderColor="red.500"
          bg="red.50"
          _dark={{ bg: "red.950", borderColor: "red.800" }}
          px={3}
          py={2}
          borderRadius="md"
          width="full"
        >
          <Text fontSize="sm" color="red.700" _dark={{ color: "red.300" }} wordBreak="break-word">
            {syncData?.last_sync_error}
          </Text>
        </Box>
      </VStack>
    );
  }

  return <Badge colorPalette="yellow">Sync in Progress</Badge>;
}

function SyncButton({
  repoId,
  isForgejo,
  isGroupArchived,
  tableController
}: {
  repoId: number;
  isForgejo: boolean;
  isGroupArchived: boolean;
  tableController: TableController<"repositories", typeof joinedSelect, number> | undefined;
}) {
  const [isSyncing, setIsSyncing] = useState(false);

  if (isForgejo) {
    return (
      <Text fontSize="xs" color="fg.muted">
        {FORGEJO_SYNC_UNAVAILABLE}
      </Text>
    );
  }

  const handleSync = async () => {
    const supabase = createClient();
    setIsSyncing(true);

    try {
      // An explicit human press, so it enqueues whatever the row currently says. This is the
      // recovery path for a repo whose sync ended in a state the enqueue condition cannot see:
      // the instructor pressing Sync means "try again now", not "try again if you think it is
      // needed". The assignment-wide sync keeps the default: forcing there would enqueue one
      // job per repository in a 1000-student course on every autograder toggle.
      const { data, error } = await supabase.rpc("queue_repository_syncs", {
        p_repository_ids: [repoId],
        p_force: true
      });

      if (error) throw error;

      const result = data as {
        queued_count: number;
        skipped_count: number;
        skipped_in_flight_count?: number;
        error_count: number;
      };

      if (result.queued_count > 0) {
        toaster.success({
          title: "Sync Queued",
          description: "Repository sync has been queued. This page will automatically update."
        });
        // Invalidate the row to refetch its updated state
        await tableController?.invalidate(repoId);
      } else if ((result.skipped_in_flight_count ?? 0) > 0) {
        // A forced press still declines to queue a SECOND job for a repository whose sync is
        // already running, because two syncs of one repository fight over the same branch and
        // pull request. Reporting that as "already up to date" told the instructor the
        // opposite of what is true, about the repository they had just asked to be fixed.
        toaster.info({
          title: "Sync Already Running",
          description:
            "A sync for this repository is already queued or in progress. This page will update when it finishes."
        });
        await tableController?.invalidate(repoId);
      } else if (result.skipped_count > 0) {
        toaster.info({
          title: "Already Up to Date",
          description: "Repository is already synced to the latest version."
        });
      } else {
        toaster.error({
          title: "Sync Failed",
          description: "Could not queue sync. Please try again."
        });
      }
    } catch (error) {
      console.error(error);
      toaster.error({
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to queue sync"
      });
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <Button
      size="xs"
      variant="ghost"
      onClick={handleSync}
      loading={isSyncing}
      disabled={isSyncing || isGroupArchived}
      title={isGroupArchived ? ARCHIVED_GROUP_REPOSITORY : undefined}
    >
      <Icon as={RefreshCw} />
      Sync
    </Button>
  );
}

function RetryRepoCreationButton({
  repoId,
  isForgejo,
  isGroupArchived,
  tableController
}: {
  repoId: number;
  isForgejo: boolean;
  isGroupArchived: boolean;
  tableController: TableController<"repositories", typeof joinedSelect, number> | undefined;
}) {
  const [isRetrying, setIsRetrying] = useState(false);

  const handleRetry = async () => {
    const supabase = createClient();
    setIsRetrying(true);
    try {
      const { error } = await supabase.rpc("retry_repository_creation", {
        p_repository_id: repoId
      });
      if (error) throw error;
      toaster.success(
        isForgejo
          ? {
              title: "Retry Requested",
              description:
                "Pawtograder will try to create this repository on Forgejo again. This page will automatically update."
            }
          : {
              title: "Creation Re-queued",
              description: "Repository creation has been re-queued. This page will automatically update."
            }
      );
      await tableController?.invalidate(repoId);
    } catch (error) {
      console.error(error);
      toaster.error({
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to re-queue creation"
      });
    } finally {
      setIsRetrying(false);
    }
  };

  return (
    <Button
      size="xs"
      variant="outline"
      colorPalette="orange"
      onClick={handleRetry}
      loading={isRetrying}
      disabled={isGroupArchived}
      title={isGroupArchived ? ARCHIVED_GROUP_REPOSITORY : undefined}
    >
      <Icon as={RefreshCw} />
      Retry creation
    </Button>
  );
}

function FixRepoPermissionsButton({
  courseId,
  assignmentId,
  tableController
}: {
  courseId: number;
  assignmentId: number;
  tableController: TableController<"repositories", typeof joinedSelect, number> | undefined;
}) {
  const [isFixing, setIsFixing] = useState(false);
  const [lastResult, setLastResult] = useState<{
    message: string;
    summary: Record<string, number>;
  } | null>(null);

  const handleFixPermissions = async () => {
    const supabase = createClient();
    setIsFixing(true);
    setLastResult(null);

    try {
      const { data, error } = await (supabase.rpc as CallableFunction)("fix_assignment_repo_permissions", {
        p_class_id: courseId,
        p_assignment_id: assignmentId
      });

      if (error) throw error;

      const result = data as { message: string; summary: Record<string, number> };
      setLastResult({ message: result.message, summary: result.summary });

      if (result.summary.errors > 0) {
        toaster.warning({
          title: "Permissions Fix Completed with Errors",
          description: result.message
        });
      } else {
        toaster.success({
          title: "Permissions Fix Queued",
          description: result.message
        });
      }

      try {
        await tableController?.refetchAll();
      } catch (refetchErr) {
        console.error("refetchAll failed:", refetchErr);
      }
    } catch (error) {
      console.error(error);
      toaster.error({
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to fix repository permissions"
      });
    } finally {
      setIsFixing(false);
    }
  };

  return (
    <VStack alignItems="flex-end" gap={1}>
      <Button size="sm" colorPalette="orange" variant="outline" onClick={handleFixPermissions} loading={isFixing}>
        <Icon as={ShieldCheck} boxSize={3.5} />
        Fix Permissions
      </Button>
      {lastResult && (
        <Box bg="bg.subtle" px={2} py={1.5} borderRadius="md" fontSize="xs">
          <Text fontWeight="medium">{lastResult.message}</Text>
          <HStack gap={2} mt={1} flexWrap="wrap">
            {lastResult.summary.enqueued_sync > 0 && (
              <Badge size="sm" colorPalette="green">
                {lastResult.summary.enqueued_sync} synced
              </Badge>
            )}
            {lastResult.summary.skipped_no_usernames > 0 && (
              <Badge size="sm" colorPalette="gray">
                {lastResult.summary.skipped_no_usernames} no usernames
              </Badge>
            )}
            {lastResult.summary.skipped_not_ready > 0 && (
              <Badge size="sm" colorPalette="yellow">
                {lastResult.summary.skipped_not_ready} not ready
              </Badge>
            )}
            {lastResult.summary.errors > 0 && (
              <Badge size="sm" colorPalette="red">
                {lastResult.summary.errors} errors
              </Badge>
            )}
          </HStack>
        </Box>
      )}
    </VStack>
  );
}

const CLEANUP_CONFIRM_PHRASE = "CLEANUP";
const CLEANUP_CONFIRM_INPUT_ID = "cleanup-individual-repos-confirm-input";

function CleanupIndividualReposButton({
  courseId,
  assignmentId,
  tableController,
  individualRepoCount
}: {
  courseId: number;
  assignmentId: number;
  tableController: TableController<"repositories", typeof joinedSelect, number> | undefined;
  individualRepoCount: number;
}) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const [confirmText, setConfirmText] = useState("");
  const [isRunning, setIsRunning] = useState(false);

  const resetAndClose = () => {
    setOpen(false);
    setStep(1);
    setConfirmText("");
  };

  const handleOpenChange = (details: { open: boolean }) => {
    if (!details.open) {
      setOpen(false);
      setStep(1);
      setConfirmText("");
    }
  };

  const handleCleanup = async () => {
    if (confirmText.trim() !== CLEANUP_CONFIRM_PHRASE) {
      return;
    }
    const supabase = createClient();
    setIsRunning(true);
    try {
      const { data, error } = await supabase.rpc("cleanup_individual_repositories_for_assignment", {
        p_class_id: courseId,
        p_assignment_id: assignmentId
      });
      if (error) throw error;
      const result = data as { message?: string; summary?: Record<string, number> };
      toaster.success({
        title: "Cleanup started",
        description: result.message ?? "Individual repositories were queued for archival."
      });
      resetAndClose();
      await tableController?.refetchAll();
    } catch (error) {
      console.error(error);
      toaster.error({
        title: "Cleanup failed",
        description: error instanceof Error ? error.message : "Could not clean up individual repositories."
      });
    } finally {
      setIsRunning(false);
    }
  };

  const disabledNoIndividuals = individualRepoCount === 0;

  return (
    <>
      <Button
        size="sm"
        colorPalette="red"
        variant="outline"
        disabled={disabledNoIndividuals}
        title={disabledNoIndividuals ? "There are no individual repositories for this assignment." : undefined}
        onClick={() => {
          setStep(1);
          setConfirmText("");
          setOpen(true);
        }}
      >
        <Icon as={Trash2} boxSize={3.5} />
        Cleanup individual repositories
      </Button>

      <DialogRoot open={open} onOpenChange={handleOpenChange}>
        <DialogContent maxW="lg">
          <DialogHeader>
            <DialogTitle>Cleanup individual repositories</DialogTitle>
            <DialogCloseTrigger />
          </DialogHeader>
          <DialogBody>
            {step === 1 ? (
              <VStack alignItems="flex-start" gap={3}>
                <Text fontSize="sm">
                  Use this when students were given both an individual repository and a group repository by mistake (for
                  example, groups were configured after the assignment was released).
                </Text>
                <Text fontSize="sm" fontWeight="semibold">
                  This will:
                </Text>
                <Box as="ul" pl={5} fontSize="sm" style={{ listStyleType: "disc" }}>
                  <li>Queue eligible individual repositories for archiving on GitHub or Forgejo</li>
                  <li>Delete submissions, grades, and workflow data tied to the repositories being cleaned up</li>
                  <li>Remove the eligible individual repository records from Pawtograder</li>
                  <li>
                    On Forgejo, keep the repositories of students who aren&apos;t in a group, since Pawtograder would
                    otherwise give them a new, empty one
                  </li>
                </Box>
                <Text fontSize="sm" color="red.600" _dark={{ color: "red.300" }}>
                  This cannot be undone. Continue only if you are sure.
                </Text>
              </VStack>
            ) : (
              <VStack alignItems="stretch" gap={3}>
                <Text fontSize="sm">
                  Type <Code>{CLEANUP_CONFIRM_PHRASE}</Code> below to confirm. This runs the cleanup immediately.
                </Text>
                <FieldRoot gap={1.5}>
                  <FieldLabel htmlFor={CLEANUP_CONFIRM_INPUT_ID}>{CLEANUP_CONFIRM_PHRASE}</FieldLabel>
                  <Input
                    id={CLEANUP_CONFIRM_INPUT_ID}
                    placeholder={CLEANUP_CONFIRM_PHRASE}
                    value={confirmText}
                    onChange={(e) => setConfirmText(e.target.value)}
                    autoComplete="off"
                  />
                </FieldRoot>
              </VStack>
            )}
          </DialogBody>
          <DialogFooter gap={2}>
            {step === 1 ? (
              <>
                <Button variant="outline" onClick={resetAndClose}>
                  Cancel
                </Button>
                <Button colorPalette="red" onClick={() => setStep(2)}>
                  Continue
                </Button>
              </>
            ) : (
              <>
                <Button variant="outline" onClick={() => setStep(1)} disabled={isRunning}>
                  Back
                </Button>
                <Button
                  colorPalette="red"
                  loading={isRunning}
                  disabled={confirmText.trim() !== CLEANUP_CONFIRM_PHRASE || isRunning}
                  onClick={handleCleanup}
                >
                  Confirm cleanup
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </DialogRoot>
    </>
  );
}

function HandoutCommitHistory({ assignmentId }: { assignmentId: number }) {
  const { time_zone } = useCourse();
  const { data: assignment } = useOne<Database["public"]["Tables"]["assignments"]["Row"]>({
    resource: "assignments",
    id: assignmentId
  });
  const repoHost = useRepoWebHost(assignment?.data?.git_provider);

  const { data: commits, isLoading } = useList<Database["public"]["Tables"]["assignment_handout_commits"]["Row"]>({
    resource: "assignment_handout_commits",
    filters: [{ field: "assignment_id", operator: "eq", value: assignmentId }],
    sorters: [{ field: "created_at", order: "desc" }],
    pagination: { pageSize: 10 }
  });

  if (!assignment?.data?.template_repo) {
    return null;
  }

  return (
    <VStack w="100%" alignItems="flex-start" gap={2} mb={4}>
      <Heading size="sm">Handout Commit History</Heading>
      <Text fontSize="sm" color="fg.muted">
        Template Repository: {assignment.data.template_repo}
        {assignment.data.latest_template_sha && (
          <>
            {" "}
            (Latest: <Code fontSize="xs">{assignment.data.latest_template_sha.substring(0, 7)}</Code>)
          </>
        )}
      </Text>
      <Box w="100%" bg="bg.muted" p={3} borderRadius="md">
        {isLoading && <Skeleton height="100px" />}
        {commits?.data && commits.data.length > 0 ? (
          <Table.Root size="sm">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeader>SHA</Table.ColumnHeader>
                <Table.ColumnHeader>Date</Table.ColumnHeader>
                <Table.ColumnHeader>Author</Table.ColumnHeader>
                <Table.ColumnHeader>Message</Table.ColumnHeader>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {commits.data.map((commit) => {
                const commitDate = new TZDate(commit.created_at, time_zone || "America/New_York");
                return (
                  <Table.Row key={commit.id}>
                    <Table.Cell>
                      {repoHost ? (
                        <Link
                          href={`${repoHost}/${assignment.data.template_repo}/commit/${commit.sha}`}
                          target="_blank"
                        >
                          <Code fontSize="xs">{commit.sha.slice(0, 7)}</Code>
                        </Link>
                      ) : (
                        <Code fontSize="xs">{commit.sha.slice(0, 7)}</Code>
                      )}
                    </Table.Cell>
                    <Table.Cell fontSize="sm">
                      {formatRelative(commitDate, TZDate.tz(time_zone || "America/New_York"))}
                    </Table.Cell>
                    <Table.Cell fontSize="sm">{commit.author || "Unknown"}</Table.Cell>
                    <ReportBlock>
                      <Table.Cell fontSize="sm">{commit.message}</Table.Cell>
                    </ReportBlock>
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Root>
        ) : (
          <Text fontSize="sm" color="fg.muted">
            No commits found for this handout.
          </Text>
        )}
      </Box>
    </VStack>
  );
}

const joinedSelect = "*, assignment_groups(*), profiles(*), user_roles(*)";

export default function RepositoriesPage() {
  const { assignment_id, course_id } = useParams();
  const courseController = useCourseController();
  // Retry creation, Fix Permissions and Cleanup need manage_student_repositories (#1010). The page
  // itself stays open: the table is for anyone on staff to look at.
  const canManageStudentRepositories = useCapability("manage_student_repositories");
  // Sync calls queue_repository_syncs, which checks manage_assignments because Edit Assignment
  // uses it too. Without it, the Sync buttons and the checkboxes that pick rows to sync are hidden.
  const canSync = useCapability("manage_assignments");

  // Get assignment data for latest template SHA
  const { data: assignment } = useOne<Database["public"]["Tables"]["assignments"]["Row"]>({
    resource: "assignments",
    id: Number(assignment_id)
  });
  const isForgejo = assignment?.data?.git_provider === "forgejo";
  const repoHost = useRepoWebHost(assignment?.data?.git_provider);

  const [repositories, setRepositories] = useState<
    TableController<"repositories", typeof joinedSelect, number> | undefined
  >(undefined);

  useEffect(() => {
    const client = createClient();
    const query = client
      .from("repositories")
      .select(joinedSelect)
      .eq("assignment_id", Number(assignment_id))
      .eq("user_roles.disabled", false);
    const controller = new TableController({
      query,
      client: client,
      table: "repositories",
      selectForSingleRow: joinedSelect,
      classRealTimeController: courseController.classRealTimeController,
      realtimeFilter: {
        assignment_id: Number(assignment_id)
      },
      debounceInterval: 500 // Debounce rapid updates during bulk syncs
    });

    setRepositories(controller);

    return () => {
      controller.close();
    };
  }, [assignment_id, courseController.classRealTimeController]);

  const [isBulkSyncing, setIsBulkSyncing] = useState(false);

  const archivedGroupsPredicate = useCallback(
    (g: AssignmentGroupWithMembersAndMentor) => g.assignment_id === Number(assignment_id) && g.archived_at !== null,
    [assignment_id]
  );
  const archivedGroups = useListTableControllerValues(
    courseController.assignmentGroupsWithMembers,
    archivedGroupsPredicate
  );
  const archivedGroupIds = useMemo(() => archivedGroups.map((g) => g.id), [archivedGroups]);
  // Archiving a group doesn't change its repository's row, so the group embedded in that row can be out of date.
  const archivedGroupById = useMemo(() => new Map(archivedGroups.map((g) => [g.id, g])), [archivedGroups]);
  const isArchivedGroupRepository = useCallback(
    (row: RepositoryRow) =>
      row.assignment_groups?.archived_at != null || archivedGroupById.has(row.assignment_group_id ?? -1),
    [archivedGroupById]
  );
  const {
    formerMembersByGroupId,
    loaded: formerMembersLoaded,
    failed: formerMembersFailed
  } = useFormerGroupMembers(archivedGroupIds);

  // Copies of repositories that splits and merges started (#1278).
  const {
    jobs: seedJobs,
    retryEligibility,
    refresh: refreshSeedJobs
  } = useAssignmentGroupTransitions(Number(course_id), Number(assignment_id));
  const assignmentGroupsPredicate = useCallback(
    (g: AssignmentGroupWithMembersAndMentor) => g.assignment_id === Number(assignment_id),
    [assignment_id]
  );
  const assignmentGroups = useListTableControllerValues(
    courseController.assignmentGroupsWithMembers,
    assignmentGroupsPredicate
  );
  const ownerNames = useOwnerNames(assignmentGroups);
  const seedJobsByRepository = useMemo(() => {
    const byRepository = new Map<number | null, SeedJob[]>();
    for (const job of currentJobs(seedJobs)) {
      byRepository.set(job.target_repository_id, [...(byRepository.get(job.target_repository_id) ?? []), job]);
    }
    return byRepository;
  }, [seedJobs]);

  const columns = useMemo<ColumnDef<RepositoryRow>[]>(
    () => [
      {
        id: "select",
        header: ({ table }) => (
          <input
            type="checkbox"
            checked={table.getIsAllRowsSelected()}
            onChange={table.getToggleAllRowsSelectedHandler()}
            aria-label="Select all repositories"
          />
        ),
        cell: ({ row }) => (
          <input
            type="checkbox"
            checked={row.getIsSelected()}
            disabled={!row.getCanSelect()}
            onChange={row.getToggleSelectedHandler()}
            aria-label={`Select repository ${row.original.repository}`}
          />
        ),
        enableSorting: false,
        enableColumnFilter: false
      },
      {
        id: "group_name",
        header: "Group",
        accessorFn: (row) => row.assignment_groups?.name ?? "—",
        cell: ({ row }) => (
          <RepositoryGroupCell
            group={archivedGroupById.get(row.original.assignment_group_id ?? -1) ?? row.original.assignment_groups}
            formerMembers={formerMembersText(
              formerMembersByGroupId.get(row.original.assignment_group_id ?? -1),
              formerMembersLoaded,
              formerMembersFailed
            )}
          />
        ),
        filterFn: (row, _id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const name = (row.original as RepositoryRow).assignment_groups?.name ?? "—";
          return values.includes(name);
        }
      },
      {
        id: "profile_name",
        header: "Student",
        accessorFn: (row) => row.profiles?.name ?? "—",
        cell: ({ row }) => <Text>{row.original.profiles?.name ?? "—"}</Text>,
        filterFn: (row, _id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const name = (row.original as RepositoryRow).profiles?.name ?? "—";
          return values.some((val) => name.toLowerCase().includes(String(val).toLowerCase()));
        }
      },
      {
        id: "repository",
        header: "Repository",
        accessorKey: "repository",
        cell: ({ row }) => (
          <HStack gap={2}>
            {repoHost ? (
              <>
                <Link href={`${repoHost}/${row.original.repository}`} target="_blank">
                  {row.original.repository}
                </Link>
                <Icon as={FaExternalLinkAlt} color="gray.500" />
              </>
            ) : (
              <Text>{row.original.repository}</Text>
            )}
          </HStack>
        ),
        filterFn: (row, _id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const repo = (row.original as RepositoryRow).repository;
          return values.some((val) => repo.toLowerCase().includes(String(val).toLowerCase()));
        }
      },
      {
        id: "is_github_ready",
        header: isForgejo ? "Ready" : "GitHub Ready",
        accessorKey: "is_github_ready",
        cell: ({ row }) => (
          <HStack>
            {row.original.is_github_ready ? (
              <>
                <Icon as={CheckIcon} color="green.500" />
                <Text color="green.600">Ready</Text>
              </>
            ) : row.original.creation_error ? (
              // Deterministic creation failure (e.g. empty/missing template). Surface the reason and
              // let the instructor re-queue after fixing the config.
              <VStack gap={1} alignItems="flex-start">
                <HStack>
                  <Icon as={FaTimes} color="red.500" />
                  <Text color="red.600">Creation failed</Text>
                </HStack>
                <ReportBlock>
                  <Text fontSize="xs" color="fg.muted" maxW="360px" wordBreak="break-word">
                    {row.original.creation_error}
                  </Text>
                </ReportBlock>
                {canManageStudentRepositories && (
                  <RetryRepoCreationButton
                    repoId={row.original.id}
                    isForgejo={isForgejo}
                    isGroupArchived={isArchivedGroupRepository(row.original)}
                    tableController={repositories}
                  />
                )}
              </VStack>
            ) : row.original.assignment_group_id != null ? (
              // Group repo: there is no single student's org membership to read
              // (user_roles is joined via profile_id, which is null for group
              // repos), so the per-student "has not joined" copy doesn't apply.
              <>
                <Icon as={FaTimes} color="red.500" />
                <Text color="fg.muted">
                  {isArchivedGroupRepository(row.original)
                    ? "Not Ready, group is archived"
                    : "Not Ready, pending creation (group)"}
                </Text>
              </>
            ) : (
              <>
                <Icon as={FaTimes} color="red.500" />
                {/* Forgejo repos wait for the reconciler, not a GitHub org invitation. */}
                {isForgejo || row.original.user_roles?.github_org_confirmed ? (
                  <Text color="fg.muted">Not Ready, pending creation</Text>
                ) : (
                  <VStack gap={0} alignItems="flex-start">
                    <Text color="red.600">Not Ready, blocked: student has not joined course org</Text>
                    <ResendOrgInvitation
                      userId={row.original.user_roles?.user_id}
                      classId={row.original.user_roles?.class_id}
                    />
                  </VStack>
                )}
              </>
            )}
          </HStack>
        ),
        filterFn: (row, _id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const val = (row.original as RepositoryRow).is_github_ready ? "Yes" : "No";
          return values.includes(val);
        }
      },
      {
        id: "synced_sha",
        header: "Synced SHA",
        accessorKey: "synced_handout_sha",
        cell: ({ row }) => {
          if (row.original.synced_handout_sha && assignment?.data?.template_repo && repoHost) {
            const sha = row.original.synced_handout_sha;
            const commitUrl = `${repoHost}/${assignment.data.template_repo}/commit/${sha}`;
            return (
              <Link href={commitUrl} target="_blank">
                <Code fontSize="xs" color="blue.600">
                  {sha.substring(0, 7)}
                </Code>
              </Link>
            );
          }
          if (row.original.synced_handout_sha) {
            // Fallback if template_repo or its host isn't available
            return <Code fontSize="xs">{row.original.synced_handout_sha.substring(0, 7)}</Code>;
          }
          return (
            <Text fontSize="sm" color="fg.muted">
              —
            </Text>
          );
        },
        filterFn: (row, _id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const sha = (row.original as RepositoryRow).synced_handout_sha;
          const displayValue = sha ? sha.substring(0, 7) : "(Not Synced)";
          return values.includes(displayValue);
        }
      },
      {
        id: "sync_status",
        header: "Sync Status",
        cell: ({ row }) => (
          <SyncStatusBadge row={row.original} latestTemplateSha={assignment?.data?.latest_template_sha} />
        ),
        filterFn: (row, _id, filterValue) => {
          if (!filterValue || (Array.isArray(filterValue) && filterValue.length === 0)) return true;
          const values = Array.isArray(filterValue) ? filterValue : [filterValue];
          const status = computeSyncStatus(row.original as RepositoryRow, assignment?.data?.latest_template_sha);
          return values.includes(status);
        }
      },
      {
        id: "seed_status",
        header: "Repository copy",
        enableColumnFilter: false,
        cell: ({ row }) => (
          <SeedJobList
            jobs={seedJobsByRepository.get(row.original.id) ?? []}
            names={ownerNames}
            submissionUrl={(id) => `/course/${course_id}/assignments/${assignment_id}/submissions/${id}`}
            eligibility={retryEligibility}
            onRetried={refreshSeedJobs}
          />
        )
      },
      {
        id: "actions",
        header: "Actions",
        cell: ({ row }) => {
          return (
            <HStack gap={2}>
              <SyncButton
                repoId={row.original.id}
                isForgejo={row.original.git_provider === "forgejo"}
                isGroupArchived={isArchivedGroupRepository(row.original)}
                tableController={repositories}
              />
            </HStack>
          );
        }
      }
    ],
    [
      repositories,
      assignment?.data?.template_repo,
      assignment?.data?.latest_template_sha,
      repoHost,
      isForgejo,
      canManageStudentRepositories,
      formerMembersByGroupId,
      formerMembersLoaded,
      formerMembersFailed,
      archivedGroupById,
      isArchivedGroupRepository,
      seedJobsByRepository,
      ownerNames,
      retryEligibility,
      refreshSeedJobs,
      course_id,
      assignment_id
    ]
  );
  const canSelectRow = useCallback(
    (row: { original: RepositoryRow }) => canSync && !isArchivedGroupRepository(row.original),
    [canSync, isArchivedGroupRepository]
  );
  const hasSeedJobs = seedJobs.some((job) => job.target_repository_id !== null);
  const visibleColumns = useMemo(
    () =>
      columns.filter((column) => {
        if (column.id === "select" || column.id === "actions") return canSync;
        return column.id !== "seed_status" || hasSeedJobs;
      }),
    [columns, canSync, hasSeedJobs]
  );

  const {
    getHeaderGroups,
    getRowModel,
    getState,
    setPageIndex,
    getCanPreviousPage,
    getCanNextPage,
    nextPage,
    previousPage,
    setPageSize,
    data,
    getSelectedRowModel,
    toggleAllRowsSelected
  } = useTableControllerTable({
    columns: visibleColumns,
    tableController: repositories,
    enableRowSelection: canSelectRow,
    // Select by repository id, not row position, so a checked row stays the same repository when
    // rows are added or removed.
    getRowId: (row) => String(row.id),
    initialState: {
      pagination: {
        pageIndex: 0,
        pageSize: 1000
      }
    }
  });

  const handleBulkSync = useCallback(async () => {
    const selectedRows = getSelectedRowModel().rows;
    // A group can be archived after its repository was checked.
    const selectedIds = selectedRows
      .filter((row) => !isArchivedGroupRepository(row.original))
      .map((row) => row.original.id)
      .filter((id): id is number => id !== undefined);

    if (selectedIds.length === 0) {
      toaster.error({
        title: "No Selection",
        description: "Please select repositories to sync."
      });
      return;
    }

    const supabase = createClient();
    setIsBulkSyncing(true);

    try {
      // Selected by hand, one repository at a time, so this is as explicit as the single press
      // above and forces for the same reason.
      const { data: result, error } = await supabase.rpc("queue_repository_syncs", {
        p_repository_ids: selectedIds,
        p_force: true
      });

      if (error) throw error;

      const syncResult = result as {
        queued_count: number;
        skipped_count: number;
        skipped_in_flight_count?: number;
        skipped_forgejo_count?: number;
        error_count: number;
      };

      const alreadyRunning = syncResult.skipped_in_flight_count ?? 0;
      const onForgejo = syncResult.skipped_forgejo_count ?? 0;
      toaster.success({
        title: "Sync Queued",
        description:
          `${syncResult.queued_count} repositories queued for sync. ` +
          `${syncResult.skipped_count} skipped (already up to date).` +
          // Counted apart from the others because it is not a repository with nothing to do:
          // it is one whose sync is still running, and it will not be queued twice.
          (alreadyRunning > 0 ? ` ${alreadyRunning} already syncing.` : "") +
          (onForgejo > 0 ? ` ${onForgejo} on Forgejo, where handout sync isn't available yet.` : "")
      });

      toggleAllRowsSelected(false);
      // Invalidate all synced rows to refetch their updated state
      await repositories?.refetchByIds(selectedIds);
    } catch (error) {
      console.error(error);
      toaster.error({
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to queue bulk sync"
      });
    } finally {
      setIsBulkSyncing(false);
    }
  }, [getSelectedRowModel, toggleAllRowsSelected, repositories, isArchivedGroupRepository]);

  const [pageCount, setPageCount] = useState(0);
  const nRows = getRowModel().rows.length;
  const pageSize = getState().pagination.pageSize;
  useEffect(() => {
    setPageCount(Math.ceil(nRows / pageSize) || 1);
  }, [nRows, pageSize]);

  const dataForOptions = useMemo(() => {
    const rows = (data as unknown as RepositoryRow[]) ?? [];
    const groupSet = new Set<string>();
    const studentSet = new Set<string>();
    const repoSet = new Set<string>();
    const syncedShaSet = new Set<string>();
    for (const r of rows) {
      groupSet.add(r.assignment_groups?.name ?? "—");
      studentSet.add(r.profiles?.name ?? "—");
      repoSet.add(r.repository);
      if (r.synced_handout_sha) {
        syncedShaSet.add(r.synced_handout_sha.substring(0, 7));
      } else {
        syncedShaSet.add("(Not Synced)");
      }
    }
    return {
      groups: Array.from(groupSet.values()),
      students: Array.from(studentSet.values()),
      repos: Array.from(repoSet.values()),
      syncedShas: Array.from(syncedShaSet.values()).sort()
    };
  }, [data]);

  const selectedCount = getSelectedRowModel().rows.filter((row) => !isArchivedGroupRepository(row.original)).length;
  // Clear the selection when Sync access goes, so Sync Selected can't act on old checks if it comes
  // back.
  useEffect(() => {
    if (!canSync && selectedCount > 0) toggleAllRowsSelected(false);
  }, [canSync, selectedCount, toggleAllRowsSelected]);
  const tableRows = getRowModel().rows;
  const rowWindow = useVirtualizedRowWindow(tableRows, {
    estimatedRowHeight: 72,
    minRowsForVirtualization: 80
  });

  const individualRepoCount = useMemo(() => {
    const rows = (data as unknown as RepositoryRow[]) ?? [];
    return rows.filter((r) => r.assignment_group_id == null && r.profile_id != null).length;
  }, [data]);

  return (
    <VStack w="100%">
      <VStack paddingBottom="55px" w="100%">
        <Box>
          <Heading size="sm">Repository Status</Heading>
          {isForgejo ? (
            <Text fontSize="sm" color="fg.muted">
              Student repositories are created on Forgejo from the handout when the assignment is released, and for
              students who enroll later. The &quot;Ready&quot; column shows whether each repository exists and every
              student it belongs to can push to it.
            </Text>
          ) : (
            <Text fontSize="sm" color="fg.muted">
              Student repositories are generated from the template repository at the time of assignment release (usually
              created at a rate of about 50 per-minute, as rate-limited by GitHub). The &quot;GitHub Ready&quot; column
              shows the status of the student repository, confirming that the repository has been correctly provisioned
              or show a loading/error state. Student repositories are created as a snapshot of the template repository
              at the time of release, showing students ONLY a single &quot;Initial Commit&quot; of the template
              repository. If you need to make changes to the template repository after release, you can use the
              &quot;Sync&quot; feature, which will create a pull request to the student repository, auto-merging if
              there are no conflicts, which will create a new submission. This procedure is also heavily rate-limited by
              GitHub, working at a rate of no more than 50 pull requests per-minute per-class. The &quot;Sync&quot;
              feature is currently in beta, and may not support all use cases; please do not rely heavily on it, and{" "}
              <SyncReportIssuesLink />.
            </Text>
          )}
        </Box>
        <HandoutCommitHistory assignmentId={Number(assignment_id)} />

        {canSync && selectedCount > 0 && (
          <HStack w="100%" justifyContent="space-between" p={4} bg="bg.subtle" borderRadius="md">
            <Text fontWeight="medium">{selectedCount} repository(ies) selected</Text>
            <Button colorPalette="blue" onClick={handleBulkSync} loading={isBulkSyncing} disabled={isBulkSyncing}>
              <Icon as={RefreshCw} />
              Sync Selected
            </Button>
          </HStack>
        )}
        <Box overflowX="auto" maxW="100vw" w="100%">
          <HStack justifyContent="space-between" alignItems="flex-start" w="100%" mb={2} flexWrap="wrap" gap={2}>
            <Heading size="sm">Repository Status</Heading>
            {canManageStudentRepositories && (
              <HStack flexWrap="wrap" gap={2} justifyContent="flex-end">
                <CleanupIndividualReposButton
                  courseId={Number(course_id)}
                  assignmentId={Number(assignment_id)}
                  tableController={repositories}
                  individualRepoCount={individualRepoCount}
                />
                {isForgejo ? (
                  <Text fontSize="xs" color="fg.muted" maxW="280px">
                    Fix Permissions is for GitHub repositories only. Forgejo access is managed separately.
                  </Text>
                ) : (
                  <FixRepoPermissionsButton
                    courseId={Number(course_id)}
                    assignmentId={Number(assignment_id)}
                    tableController={repositories}
                  />
                )}
              </HStack>
            )}
          </HStack>
          <Box ref={rowWindow.containerRef} onScroll={rowWindow.onScroll} overflowY="auto" maxH="70vh">
            <Table.Root minW="0" w="100%">
              <Table.Header>
                {getHeaderGroups().map((headerGroup) => (
                  <Table.Row key={headerGroup.id} bg="bg.subtle">
                    {headerGroup.headers.map((header) => (
                      <Table.ColumnHeader key={header.id}>
                        {header.isPlaceholder ? null : (
                          <>
                            <Text onClick={header.column.getToggleSortingHandler()}>
                              {flexRender(header.column.columnDef.header, header.getContext())}
                              {{
                                asc: " 🔼",
                                desc: " 🔽"
                              }[header.column.getIsSorted() as string] ?? " 🔄"}
                            </Text>
                            {header.id === "group_name" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={dataForOptions.groups.map((name) => ({ label: name, value: name }))}
                                placeholder="Filter by group..."
                              />
                            )}
                            {header.id === "profile_name" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={dataForOptions.students.map((name) => ({ label: name, value: name }))}
                                placeholder="Filter by student..."
                              />
                            )}
                            {header.id === "repository" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={dataForOptions.repos.map((repo) => ({ label: repo, value: repo }))}
                                placeholder="Filter by repository..."
                              />
                            )}
                            {header.id === "is_github_ready" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  { label: "Yes", value: "Yes" },
                                  { label: "No", value: "No" }
                                ]}
                                placeholder="Filter by readiness..."
                              />
                            )}
                            {header.id === "synced_sha" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={dataForOptions.syncedShas.map((sha) => ({ label: sha, value: sha }))}
                                placeholder="Filter by synced SHA..."
                              />
                            )}
                            {header.id === "sync_status" && (
                              <Select
                                isMulti={true}
                                id={header.id}
                                onChange={(e) => {
                                  const values = Array.isArray(e) ? e.map((item) => item.value) : [];
                                  header.column.setFilterValue(values.length > 0 ? values : undefined);
                                }}
                                options={[
                                  { label: "No Sync Requested", value: "No Sync Requested" },
                                  { label: "Synced", value: "Synced" },
                                  { label: "Not Up-to-date", value: "Not Up-to-date" },
                                  { label: "PR Open", value: "PR Open" },
                                  { label: "Sync Finalizing", value: "Sync Finalizing" },
                                  { label: "Sync in Progress", value: "Sync in Progress" },
                                  { label: "Sync Blocked", value: "Sync Blocked" },
                                  { label: "Sync Error", value: "Sync Error" },
                                  ...(isForgejo
                                    ? [{ label: "Unavailable on Forgejo", value: "Unavailable on Forgejo" }]
                                    : [])
                                ]}
                                placeholder="Filter by sync status..."
                              />
                            )}
                          </>
                        )}
                      </Table.ColumnHeader>
                    ))}
                  </Table.Row>
                ))}
              </Table.Header>
              <Table.Body>
                {rowWindow.shouldVirtualize && rowWindow.paddingTop > 0 ? (
                  <Table.Row>
                    <Table.Cell colSpan={columns.length} p={0} border="none" h={`${rowWindow.paddingTop}px`} />
                  </Table.Row>
                ) : null}
                {rowWindow.visibleRows.map((row) => (
                  <Table.Row key={row.id}>
                    {row.getVisibleCells().map((cell) => (
                      <Table.Cell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</Table.Cell>
                    ))}
                  </Table.Row>
                ))}
                {rowWindow.shouldVirtualize && rowWindow.paddingBottom > 0 ? (
                  <Table.Row>
                    <Table.Cell colSpan={columns.length} p={0} border="none" h={`${rowWindow.paddingBottom}px`} />
                  </Table.Row>
                ) : null}
              </Table.Body>
            </Table.Root>
          </Box>
        </Box>

        <HStack mt={4} gap={2} justifyContent="space-between" alignItems="center" width="100%">
          <HStack gap={2}>
            <Button size="sm" onClick={() => setPageIndex(0)} disabled={!getCanPreviousPage()}>
              {"<<"}
            </Button>
            <Button size="sm" onClick={() => previousPage()} disabled={!getCanPreviousPage()}>
              {"<"}
            </Button>
            <Button size="sm" onClick={() => nextPage()} disabled={!getCanNextPage()}>
              {">"}
            </Button>
            <Button size="sm" onClick={() => setPageIndex(pageCount - 1)} disabled={!getCanNextPage()}>
              {">>"}
            </Button>
          </HStack>

          <HStack gap={2} alignItems="center">
            <Text whiteSpace="nowrap">
              Page{" "}
              <strong>
                {getState().pagination.pageIndex + 1} of {pageCount}
              </strong>
            </Text>
            <Text whiteSpace="nowrap">| Go to page:</Text>
            <Input
              type="number"
              defaultValue={getState().pagination.pageIndex + 1}
              min={1}
              max={pageCount}
              onChange={(e) => {
                const page = e.target.value ? Number(e.target.value) - 1 : 0;
                const newPageIndex = Math.max(0, Math.min(page, pageCount - 1));
                setPageIndex(newPageIndex);
              }}
              width="60px"
              textAlign="center"
            />
          </HStack>

          <NativeSelect.Root title="Select page size" aria-label="Select page size" width="120px">
            <NativeSelectField
              title="Select page size"
              aria-label="Select page size"
              value={getState().pagination.pageSize}
              onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
                setPageSize(Number(e.target.value));
              }}
            >
              {[25, 50, 100, 200, 500, 1000].map((pageSizeOption) => (
                <option key={pageSizeOption} value={pageSizeOption}>
                  Show {pageSizeOption}
                </option>
              ))}
            </NativeSelectField>
          </NativeSelect.Root>
        </HStack>
      </VStack>
    </VStack>
  );
}
