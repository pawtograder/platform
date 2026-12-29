"use client";
import RepoLink from "@/components/ui/link";
import { repoWebUrl, useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import { useClassProfiles } from "@/hooks/useClassProfiles";
import { useCourse } from "@/hooks/useCourseController";
import { confirmPrLink } from "@/lib/edgeFunctions";
import { createClient } from "@/utils/supabase/client";
import { Assignment, SubmissionPrLink } from "@/utils/supabase/DatabaseTypes";
import { Alert, Badge, Box, Heading, HStack, Spinner, Stack, Table, Text } from "@chakra-ui/react";
import { CrudFilter, useList } from "@refinedev/core";
import { useMemo, useState } from "react";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import {
  isPendingPrRow,
  isPrVersionSyncing,
  prKey,
  summarizePendingPrVersions,
  type PrPanelSubmission
} from "@/lib/prSubmissionSync";
import { getGroupsOnlySubmissionGuidance } from "./manageGroupWidget";

/** How often the panel re-checks while files are syncing. The heartbeat mirror moves every 30 s. */
const SYNC_POLL_INTERVAL_MS = 30_000;

const PANEL_SUBMISSION_SELECT =
  "id, ordinal, head_sha, repository, pr_number, submitted_via, is_active, ingestion_pending, ingestion_leased_at, activate_on_ingestion_complete, created_at";

/**
 * Student-facing panel for pr-mode assignments: explains how to submit (open a
 * PR against the upstream/class repo) and shows the student's candidate PRs.
 *
 * The webhook records every PR that matches the assignment's identification
 * rule as a `submission_pr_links` row. When there is exactly one candidate (and
 * identification isn't `manual`) it is auto-confirmed and its pushes ingest as
 * submissions automatically. When there are several candidates — or
 * identification is `manual` — the student picks which PR is their submission
 * here; confirming ingests that PR's current state right away.
 *
 * Each new version starts `ingestion_pending` until its files are synced from the PR. While a
 * worker holds the version's ingestion lease the panel shows it as syncing and re-checks every
 * 30 s; once the lease has gone stale (or was released by a failed sync) it offers "Retry file
 * sync" on the PR's newest pending version, which calls pr-link-confirm with its `submission_id`.
 * Superseded pending versions get no button (see summarizePendingPrVersions).
 */
export default function PrSubmissionPanel({
  assignment,
  assignmentGroupId,
  groupLoaded = true,
  groupLoadFailed = false,
  profileId,
  onConfirmed
}: {
  assignment: Assignment;
  assignmentGroupId?: number;
  /**
   * Whether the viewer's group for this assignment has loaded. Until it has, a missing
   * `assignmentGroupId` does not yet mean the viewer has no group.
   */
  groupLoaded?: boolean;
  /** Whether loading the viewer's group failed, so `groupLoaded` will not become true. */
  groupLoadFailed?: boolean;
  profileId?: string;
  onConfirmed?: () => void;
}) {
  const repoHost = useRepoWebHost(assignment.git_provider);
  const { role } = useClassProfiles();
  const { time_zone } = useCourse();
  // `${link id}:${submission id, or "confirm"}` of the action in flight.
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [failedSyncIds, setFailedSyncIds] = useState<ReadonlySet<number>>(() => new Set());
  // On a groups-only assignment, wait for the viewer's group before deciding anything: until it
  // loads, a grouped student would see the block below, or their individual PR links.
  const awaitingGroup = assignment.group_config === "groups" && !groupLoaded;
  // Ungrouped students on a groups-only assignment cannot submit or confirm individual PRs;
  // staff remain allowed for Instructor Test Assignment.
  const blockedByGroupsOnly =
    assignment.group_config === "groups" && groupLoaded && !assignmentGroupId && role?.role === "student";
  // Submission state is loaded, and refreshed, only for a viewer whose PRs the panel lists.
  const canLoadSubmissions = !awaitingGroup && !blockedByGroupsOnly && (!!profileId || !!assignmentGroupId);

  const filters = useMemo(() => {
    const f: CrudFilter[] = [{ field: "assignment_id", operator: "eq", value: assignment.id }];
    if (assignmentGroupId) {
      f.push({ field: "assignment_group_id", operator: "eq", value: assignmentGroupId });
    } else {
      f.push({ field: "profile_id", operator: "eq", value: profileId });
    }
    return f;
  }, [assignment.id, assignmentGroupId, profileId]);

  const {
    data: linksData,
    isLoading,
    refetch
  } = useList<SubmissionPrLink>({
    resource: "submission_pr_links",
    filters,
    pagination: { pageSize: 100 },
    sorters: [{ field: "created_at", order: "asc" }],
    queryOptions: {
      enabled: !awaitingGroup && (!!profileId || !!assignmentGroupId),
      // Picks up a PR opened on GitHub when the student comes back to this tab.
      refetchOnWindowFocus: canLoadSubmissions
    }
  });

  const submissionFilters = useMemo<CrudFilter[]>(
    () => [
      ...filters,
      {
        operator: "or",
        value: [
          { field: "is_active", operator: "eq", value: true },
          { field: "ingestion_pending", operator: "eq", value: true }
        ]
      }
    ],
    [filters]
  );

  const {
    data: submissionsData,
    dataUpdatedAt: submissionsCheckedAt,
    isLoading: isSubmissionsLoading,
    isError: isSubmissionsError,
    refetch: refetchSubmissions
  } = useList<PrPanelSubmission>({
    resource: "submissions",
    filters: submissionFilters,
    meta: { select: PANEL_SUBMISSION_SELECT },
    sorters: [{ field: "id", order: "desc" }],
    pagination: { pageSize: 1000 },
    queryOptions: {
      enabled: canLoadSubmissions,
      refetchOnWindowFocus: true,
      // Poll only while some PR version is syncing: to show when its files land, or to offer a
      // retry once its lease goes stale. Judged as of the last fetch, like the rows shown.
      refetchInterval: (data, query) =>
        (data?.data ?? []).some(
          (row) => isPendingPrRow(row) && isPrVersionSyncing(row, query.state.dataUpdatedAt, failedSyncIds)
        )
          ? SYNC_POLL_INTERVAL_MS
          : false
    }
  });

  const links = linksData?.data ?? [];
  const hasConfirmed = links.some((l) => l.confirmed);
  const submissionRows = submissionsData?.data;
  const activeSubmission = submissionRows?.find((s) => s.is_active) ?? null;

  // Sync state of each PR's pending versions, and the one version "Retry file sync" retries.
  const syncByPr = useMemo(
    () => summarizePendingPrVersions(submissionRows ?? [], submissionsCheckedAt, failedSyncIds),
    [submissionRows, submissionsCheckedAt, failedSyncIds]
  );

  const handleConfirm = async (link: SubmissionPrLink, sync?: { submissionId: number }) => {
    setConfirmingKey(`${link.id}:${sync?.submissionId ?? "confirm"}`);
    try {
      const supabase = createClient();
      const result = await confirmPrLink(
        sync ? { link_id: link.id, submission_id: sync.submissionId } : { link_id: link.id },
        supabase
      );
      const [, refreshed] = await Promise.all([refetch(), refetchSubmissions()]);
      onConfirmed?.();

      const title = sync ? "Pull request files synced" : "Pull request confirmed";
      const rowsAfter = refreshed?.isError ? undefined : refreshed?.data?.data;
      const targetId = result?.submission_id ?? sync?.submissionId ?? null;
      const activeId = rowsAfter?.find((s) => s.is_active)?.id;
      if (!rowsAfter) {
        toaster.info({
          title,
          description: "We could not check which submission is active now. Refresh the page to see it."
        });
      } else if (targetId != null && activeId === targetId) {
        toaster.success({
          title,
          description: sync
            ? "Your pull request files are synced and ready for grading."
            : "This PR is now your submission."
        });
      } else if (rowsAfter.some((s) => s.id === targetId && s.ingestion_pending)) {
        toaster.info({ title, description: "Its files have not synced yet. Check back in a moment." });
      } else {
        toaster.info({
          title,
          description:
            activeId != null
              ? "Its files are synced, but another submission is still your active one."
              : "Its files are synced, but no submission is active yet. Refresh the page in a moment."
        });
      }
    } catch (e) {
      toaster.error({
        title: !sync ? "Could not confirm pull request" : "Could not sync pull request files",
        description: getUserFacingErrorMessage(e)
      });
      // A confirmation can confirm the link and create a version before its file sync fails, so
      // refresh. This PR's pending versions that no worker holds a lease on are not syncing, however
      // new they are: offer their retry now rather than once the lease TTL has passed.
      const [, refreshed] = await Promise.all([refetch(), refetchSubmissions()]);
      const notSyncing = (refreshed?.data?.data ?? [])
        .filter(
          (s) =>
            isPendingPrRow(s) &&
            !s.ingestion_leased_at &&
            s.repository === link.pr_repo &&
            s.pr_number === link.pr_number
        )
        .map((s) => s.id);
      if (notSyncing.length > 0) {
        setFailedSyncIds((prev) => new Set([...prev, ...notSyncing]));
      }
      onConfirmed?.();
    } finally {
      setConfirmingKey(null);
    }
  };

  const baseBranch = assignment.upstream_base_branch || "main";

  return (
    <Box m={4} borderWidth={1} borderColor="bg.emphasized" borderRadius={4} p={4} bg="bg.subtle" maxW="4xl">
      <Heading size="md" mb={2}>
        Pull request submission
      </Heading>
      {assignment.upstream_repo ? (
        <Text fontSize="sm" color="fg.muted" mb={3}>
          Submit by opening a pull request against{" "}
          <RepoLink href={repoWebUrl(repoHost, assignment.upstream_repo)} target="_blank" rel="noopener noreferrer">
            {assignment.upstream_repo}
          </RepoLink>{" "}
          targeting the <code>{baseBranch}</code> branch
          {assignment.pr_identification === "branch_convention" && assignment.pr_branch_convention ? (
            <>
              {" "}
              from a head branch matching <code>{assignment.pr_branch_convention}</code>
            </>
          ) : null}
          . Each push to your PR is recorded as a new submission version automatically.
        </Text>
      ) : (
        <Alert.Root status="warning" mb={3}>
          <Alert.Title>Upstream repository not configured</Alert.Title>
          <Alert.Description>Your instructor has not set the upstream repository yet.</Alert.Description>
        </Alert.Root>
      )}

      {blockedByGroupsOnly ? (
        <Alert.Root status="info">
          <Alert.Title>Group membership required</Alert.Title>
          <Alert.Description>{getGroupsOnlySubmissionGuidance(assignment, "pr", time_zone)}</Alert.Description>
        </Alert.Root>
      ) : awaitingGroup && groupLoadFailed ? (
        <Alert.Root status="error">
          <Alert.Title>Could not load your group</Alert.Title>
          <Alert.Description>
            This assignment is submitted by groups, and your group for it could not be loaded. Refresh the page to try
            again.
          </Alert.Description>
        </Alert.Root>
      ) : isLoading || awaitingGroup ? (
        <HStack color="fg.muted">
          <Spinner size="sm" /> <Text>Loading your pull requests…</Text>
        </HStack>
      ) : links.length === 0 ? (
        <Alert.Root status="info">
          <Alert.Title>No pull request detected yet</Alert.Title>
          <Alert.Description>
            {assignment.pr_identification === "manual"
              ? "Open your pull request, then ask course staff to link it, or it will appear here to confirm."
              : "Open your pull request as described above. It will appear here within a moment of being opened."}
          </Alert.Description>
        </Alert.Root>
      ) : (
        <Stack gap={3}>
          {!hasConfirmed && links.length > 1 && (
            <Alert.Root status="warning">
              <Alert.Title>Choose your submission pull request</Alert.Title>
              <Alert.Description>
                You have more than one candidate pull request. Confirm which one is your submission — only the confirmed
                PR is graded.
              </Alert.Description>
            </Alert.Root>
          )}
          {hasConfirmed && isSubmissionsError && (
            <Alert.Root status="warning">
              <Alert.Title>Could not verify pull request file sync status</Alert.Title>
              <Alert.Description>
                We could not check whether your pull request files finished syncing. Click &ldquo;Check sync
                status&rdquo; below to try again.
              </Alert.Description>
            </Alert.Root>
          )}
          <Table.Root size="sm">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeader>Pull request</Table.ColumnHeader>
                <Table.ColumnHeader>Status</Table.ColumnHeader>
                <Table.ColumnHeader textAlign="end">Action</Table.ColumnHeader>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {links.map((link) => {
                const prSync = syncByPr.get(prKey(link.pr_repo, link.pr_number));
                const syncing = prSync?.syncing ?? false;
                const unsynced = prSync?.unsynced ?? false;
                const isActivePr =
                  activeSubmission?.submitted_via === "pr" &&
                  activeSubmission.repository === link.pr_repo &&
                  activeSubmission.pr_number === link.pr_number;
                // One button, on the PR's newest pending version, and only when nobody is syncing it
                // (the server refuses one that is, with 409).
                const retryTarget = prSync?.retryTarget ?? null;
                const syncButtons = retryTarget
                  ? [
                      <Button
                        key={retryTarget.id}
                        size="xs"
                        variant="outline"
                        colorPalette="orange"
                        loading={confirmingKey === `${link.id}:${retryTarget.id}`}
                        disabled={confirmingKey !== null}
                        onClick={() => handleConfirm(link, { submissionId: retryTarget.id })}
                      >
                        Retry file sync
                      </Button>
                    ]
                  : [];
                const syncBadge = syncing ? (
                  <Badge colorPalette="blue">Syncing files…</Badge>
                ) : unsynced ? (
                  <Badge colorPalette="orange">Files not synced</Badge>
                ) : null;
                return (
                  <Table.Row key={link.id}>
                    <Table.Cell>
                      <RepoLink
                        href={repoWebUrl(repoHost, link.pr_repo, `/pull/${link.pr_number}`)}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {link.pr_repo}#{link.pr_number}
                      </RepoLink>
                    </Table.Cell>
                    <Table.Cell>
                      {link.confirmed ? (
                        isSubmissionsLoading ? (
                          <HStack gap={1.5} color="fg.muted">
                            <Spinner size="xs" />
                            <Text fontSize="xs">Checking sync…</Text>
                          </HStack>
                        ) : isSubmissionsError ? (
                          <Badge colorPalette="yellow">Sync status unknown</Badge>
                        ) : (
                          (syncBadge ??
                          (isActivePr ? (
                            <Badge colorPalette="green">Confirmed submission</Badge>
                          ) : (
                            <Badge colorPalette="yellow">Confirmed (not active)</Badge>
                          )))
                        )
                      ) : isActivePr ? (
                        syncing ? (
                          <Badge colorPalette="blue">Active (syncing files)</Badge>
                        ) : unsynced ? (
                          <Badge colorPalette="orange">Active (files not synced)</Badge>
                        ) : (
                          <Badge colorPalette="blue">Active submission</Badge>
                        )
                      ) : (
                        <Badge colorPalette="gray">Candidate</Badge>
                      )}
                    </Table.Cell>
                    <Table.Cell textAlign="end">
                      {link.confirmed ? (
                        isSubmissionsLoading ? (
                          <Text fontSize="sm" color="fg.muted">
                            Checking…
                          </Text>
                        ) : isSubmissionsError ? (
                          <Button size="xs" variant="outline" onClick={() => void refetchSubmissions()}>
                            Check sync status
                          </Button>
                        ) : syncButtons.length > 0 || (!isActivePr && !syncing) ? (
                          <HStack justify="flex-end" gap={2} flexWrap="wrap">
                            {syncButtons}
                            {/* A syncing version of this PR becomes active when it lands. */}
                            {!isActivePr && !syncing && (
                              <Button
                                size="xs"
                                variant="outline"
                                loading={confirmingKey === `${link.id}:confirm`}
                                disabled={confirmingKey !== null}
                                onClick={() => handleConfirm(link)}
                              >
                                Make active submission
                              </Button>
                            )}
                          </HStack>
                        ) : (
                          <Text fontSize="sm" color="fg.muted">
                            {syncing ? "Syncing…" : "Active"}
                          </Text>
                        )
                      ) : (
                        <HStack justify="flex-end" gap={2} flexWrap="wrap">
                          {syncButtons}
                          <Button
                            size="xs"
                            variant="outline"
                            loading={confirmingKey === `${link.id}:confirm`}
                            disabled={confirmingKey !== null}
                            onClick={() => handleConfirm(link)}
                          >
                            This is my submission
                          </Button>
                        </HStack>
                      )}
                    </Table.Cell>
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Root>
        </Stack>
      )}
    </Box>
  );
}
