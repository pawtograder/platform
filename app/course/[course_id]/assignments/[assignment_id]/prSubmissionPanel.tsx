"use client";
import RepoLink from "@/components/ui/link";
import { repoWebUrl, useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import { Button } from "@/components/ui/button";
import { toaster } from "@/components/ui/toaster";
import { confirmPrLink } from "@/lib/edgeFunctions";
import { createClient } from "@/utils/supabase/client";
import { Assignment, Submission, SubmissionPrLink } from "@/utils/supabase/DatabaseTypes";
import { Alert, Badge, Box, Heading, HStack, Spinner, Stack, Table, Text } from "@chakra-ui/react";
import { CrudFilter, useList } from "@refinedev/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";

type DeferredPendingPrRow = Pick<
  Submission,
  | "id"
  | "ordinal"
  | "head_sha"
  | "repository"
  | "pr_number"
  | "submitted_via"
  | "ingestion_pending"
  | "is_active"
  | "activate_on_ingestion_complete"
  | "activation_expected_active_submission_id"
  | "last_pr_event_updated_at"
  | "created_at"
>;

type HistoricalPendingPrRow = Pick<
  Submission,
  | "id"
  | "ordinal"
  | "head_sha"
  | "repository"
  | "pr_number"
  | "submitted_via"
  | "ingestion_pending"
  | "is_active"
  | "activate_on_ingestion_complete"
>;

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
 */
export default function PrSubmissionPanel({
  assignment,
  assignmentGroupId,
  profileId,
  onConfirmed
}: {
  assignment: Assignment;
  assignmentGroupId?: number;
  profileId?: string;
  onConfirmed?: () => void;
}) {
  const repoHost = useRepoWebHost(assignment.git_provider);
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const confirmingKeyRef = useRef<string | null>(null);
  confirmingKeyRef.current = confirmingKey;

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
    queryOptions: { enabled: !!profileId || !!assignmentGroupId }
  });

  const activeSubmissionFilters = useMemo(() => {
    const f: CrudFilter[] = [
      { field: "assignment_id", operator: "eq", value: assignment.id },
      { field: "is_active", operator: "eq", value: true }
    ];
    if (assignmentGroupId) {
      f.push({ field: "assignment_group_id", operator: "eq", value: assignmentGroupId });
    } else {
      f.push({ field: "profile_id", operator: "eq", value: profileId });
    }
    return f;
  }, [assignment.id, assignmentGroupId, profileId]);

  const {
    data: activeSubmissionData,
    isLoading: isActiveSubmissionLoading,
    isError: isActiveSubmissionError,
    refetch: refetchActiveSubmission
  } = useList<
    Pick<
      Submission,
      | "id"
      | "ordinal"
      | "head_sha"
      | "repository"
      | "pr_number"
      | "submitted_via"
      | "ingestion_pending"
      | "is_active"
      | "activate_on_ingestion_complete"
    >
  >({
    resource: "submissions",
    filters: activeSubmissionFilters,
    meta: {
      select:
        "id, ordinal, head_sha, repository, pr_number, submitted_via, ingestion_pending, is_active, activate_on_ingestion_complete"
    },
    sorters: [{ field: "id", order: "desc" }],
    pagination: { pageSize: 1 },
    queryOptions: { enabled: !!profileId || !!assignmentGroupId }
  });

  const [deferredPendingPrRows, setDeferredPendingPrRows] = useState<DeferredPendingPrRow[]>([]);
  const [historicalPendingPrRows, setHistoricalPendingPrRows] = useState<HistoricalPendingPrRow[]>([]);
  const [isPendingPrLoading, setIsPendingPrLoading] = useState<boolean>(!!profileId || !!assignmentGroupId);
  const [isPendingPrError, setIsPendingPrError] = useState<boolean>(false);
  const pendingFetchSeqRef = useRef<number>(0);

  const fetchPendingPrSubmissions = useCallback(
    async (options?: { background?: boolean }) => {
      if (!profileId && !assignmentGroupId) {
        setDeferredPendingPrRows([]);
        setHistoricalPendingPrRows([]);
        setIsPendingPrLoading(false);
        setIsPendingPrError(false);
        return;
      }

      const fetchSeq = pendingFetchSeqRef.current + 1;
      pendingFetchSeqRef.current = fetchSeq;
      if (!options?.background) {
        setIsPendingPrLoading(true);
      }

      const supabase = createClient();
      const PAGE_SIZE = 1000;

      try {
        const deferredAll: DeferredPendingPrRow[] = [];
        for (let from = 0; ; from += PAGE_SIZE) {
          let query = supabase
            .from("submissions")
            .select(
              "id, ordinal, head_sha, repository, pr_number, submitted_via, ingestion_pending, is_active, activate_on_ingestion_complete, activation_expected_active_submission_id, last_pr_event_updated_at, created_at"
            )
            .eq("assignment_id", assignment.id)
            .eq("submitted_via", "pr")
            .eq("ingestion_pending", true)
            .eq("activate_on_ingestion_complete", true);
          if (assignmentGroupId) {
            query = query.eq("assignment_group_id", assignmentGroupId);
          } else if (profileId) {
            query = query.eq("profile_id", profileId);
          }
          const { data, error } = await query.order("id", { ascending: false }).range(from, from + PAGE_SIZE - 1);
          if (error) {
            throw error;
          }
          const pageRows = (data ?? []) as DeferredPendingPrRow[];
          deferredAll.push(...pageRows);
          if (pageRows.length < PAGE_SIZE) break;
        }

        const historicalAll: HistoricalPendingPrRow[] = [];
        for (let from = 0; ; from += PAGE_SIZE) {
          let query = supabase
            .from("submissions")
            .select(
              "id, ordinal, head_sha, repository, pr_number, submitted_via, ingestion_pending, is_active, activate_on_ingestion_complete"
            )
            .eq("assignment_id", assignment.id)
            .eq("submitted_via", "pr")
            .eq("ingestion_pending", true)
            .eq("is_active", false)
            .eq("activate_on_ingestion_complete", false);
          if (assignmentGroupId) {
            query = query.eq("assignment_group_id", assignmentGroupId);
          } else if (profileId) {
            query = query.eq("profile_id", profileId);
          }
          const { data, error } = await query.order("id", { ascending: false }).range(from, from + PAGE_SIZE - 1);
          if (error) {
            throw error;
          }
          const pageRows = (data ?? []) as HistoricalPendingPrRow[];
          historicalAll.push(...pageRows);
          if (pageRows.length < PAGE_SIZE) break;
        }

        if (pendingFetchSeqRef.current !== fetchSeq) return;
        setDeferredPendingPrRows(deferredAll);
        setHistoricalPendingPrRows(historicalAll);
        setIsPendingPrError(false);
      } catch {
        if (pendingFetchSeqRef.current !== fetchSeq) return;
        setIsPendingPrError(true);
      } finally {
        if (pendingFetchSeqRef.current === fetchSeq) {
          setIsPendingPrLoading(false);
        }
      }
    },
    [assignment.id, assignmentGroupId, profileId]
  );

  useEffect(() => {
    void fetchPendingPrSubmissions();
  }, [fetchPendingPrSubmissions]);

  // Keep PR links, active submission, and pending PR snapshots fresh after webhook-driven pushes
  // or background retries while the panel remains mounted (on window focus, tab return, and a
  // gentle 30s visible-tab poll, without flickering loading state or colliding with local retries).
  useEffect(() => {
    if (!profileId && !assignmentGroupId) return;
    const refreshBackground = () => {
      if (confirmingKeyRef.current !== null) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void Promise.all([refetch(), refetchActiveSubmission(), fetchPendingPrSubmissions({ background: true })]);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshBackground();
      }
    };
    window.addEventListener("focus", refreshBackground);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const intervalId = window.setInterval(refreshBackground, 30_000);
    return () => {
      window.removeEventListener("focus", refreshBackground);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.clearInterval(intervalId);
    };
  }, [profileId, assignmentGroupId, refetch, refetchActiveSubmission, fetchPendingPrSubmissions]);

  const isPendingSubmissionsLoading = isActiveSubmissionLoading || isPendingPrLoading;
  const isPendingSubmissionsError = isActiveSubmissionError || isPendingPrError;

  const links = linksData?.data ?? [];
  const hasConfirmed = links.some((l) => l.confirmed);
  const activeSubmission = activeSubmissionData?.data?.[0] ?? null;
  const { actionablePendingSubmissionsByPrKey, inactivePendingSubmissionsByPrKey } = useMemo(() => {
    const actionable = new Map<string, Array<{ id: number; ordinal: number; head_sha: string | null }>>();
    const inactive = new Map<string, Array<{ id: number; ordinal: number; head_sha: string | null }>>();
    const deferredRows = deferredPendingPrRows;
    // Order deferred-activation heads per PR using event ordering (last_pr_event_updated_at /
    // created_at DESC, then id DESC) before appending a pending active row, while preserving ALL
    // deferred snapshots so if the newest snapshot cannot be downloaded (e.g. force-pushed away),
    // the student can still retry earlier recoverable pending versions individually.
    const sortedDeferredRows = [...deferredRows].sort((a, b) => {
      const aTs = Date.parse(a.last_pr_event_updated_at ?? a.created_at ?? "");
      const bTs = Date.parse(b.last_pr_event_updated_at ?? b.created_at ?? "");
      const aFinite = Number.isFinite(aTs);
      const bFinite = Number.isFinite(bTs);
      if (aFinite && bFinite && aTs !== bTs) {
        return bTs - aTs;
      }
      return b.id - a.id;
    });
    for (const sub of sortedDeferredRows) {
      if (
        sub.submitted_via === "pr" &&
        sub.ingestion_pending &&
        sub.activate_on_ingestion_complete &&
        sub.repository &&
        sub.pr_number != null
      ) {
        const key = `${sub.repository}#${sub.pr_number}`;
        const list = actionable.get(key) ?? [];
        if (!list.some((item) => item.id === sub.id)) {
          list.push({ id: sub.id, ordinal: sub.ordinal, head_sha: sub.head_sha ?? null });
          actionable.set(key, list);
        }
      }
    }
    if (
      activeSubmission &&
      activeSubmission.submitted_via === "pr" &&
      activeSubmission.ingestion_pending &&
      activeSubmission.repository &&
      activeSubmission.pr_number != null
    ) {
      const key = `${activeSubmission.repository}#${activeSubmission.pr_number}`;
      const list = actionable.get(key) ?? [];
      if (!list.some((item) => item.id === activeSubmission.id)) {
        list.push({
          id: activeSubmission.id,
          ordinal: activeSubmission.ordinal,
          head_sha: activeSubmission.head_sha ?? null
        });
        actionable.set(key, list);
      }
    }
    // Preserve every pending historical submission per PR so if one older snapshot was removed
    // by a force-push, the student can still retry earlier recoverable versions individually.
    for (const sub of historicalPendingPrRows) {
      if (sub.submitted_via === "pr" && sub.ingestion_pending && sub.repository && sub.pr_number != null) {
        const key = `${sub.repository}#${sub.pr_number}`;
        const list = inactive.get(key) ?? [];
        list.push({ id: sub.id, ordinal: sub.ordinal, head_sha: sub.head_sha ?? null });
        inactive.set(key, list);
      }
    }
    return {
      actionablePendingSubmissionsByPrKey: actionable,
      inactivePendingSubmissionsByPrKey: inactive
    };
  }, [activeSubmission, deferredPendingPrRows, historicalPendingPrRows]);

  const handleConfirm = async (
    linkId: number,
    retrySubmissionId?: number,
    syncKind: "confirm" | "retry_active" | "sync_historical" = retrySubmissionId !== undefined
      ? "retry_active"
      : "confirm"
  ) => {
    const isRetrySync = retrySubmissionId !== undefined;
    const actionKey = `${linkId}:${retrySubmissionId ?? "confirm"}`;
    setConfirmingKey(actionKey);
    try {
      const supabase = createClient();
      const confirmResult = await confirmPrLink(
        isRetrySync ? { link_id: linkId, submission_id: retrySubmissionId } : { link_id: linkId },
        supabase
      );
      const [, refreshedActive] = await Promise.all([
        refetch(),
        refetchActiveSubmission(),
        fetchPendingPrSubmissions()
      ]);
      onConfirmed?.();

      const targetSubmissionId = confirmResult?.submission_id ?? retrySubmissionId ?? null;
      const activeRefreshFailed = Boolean(refreshedActive?.isError || refreshedActive?.error);
      const refreshedActiveId = !activeRefreshFailed ? (refreshedActive?.data?.data?.[0]?.id ?? null) : null;
      const becameActive =
        !activeRefreshFailed && targetSubmissionId != null && refreshedActiveId === targetSubmissionId;

      if (activeRefreshFailed) {
        toaster.info({
          title:
            syncKind === "sync_historical"
              ? "Older pull request version synced"
              : syncKind === "retry_active"
                ? "Pull request files synced"
                : "Pull request synced",
          description:
            "Files finished syncing, but we could not verify which submission is currently active. Please refresh to confirm."
        });
      } else if (becameActive) {
        if (syncKind === "sync_historical") {
          toaster.success({
            title: "Pull request version synced and active",
            description: "Files finished syncing and this pull request version is now your active submission."
          });
        } else if (syncKind === "retry_active") {
          toaster.success({
            title: "Pull request files synced",
            description: "Your pull request files are now synced and ready for grading."
          });
        } else {
          toaster.success({
            title: "Pull request confirmed",
            description: "This PR is now your submission."
          });
        }
      } else if (syncKind === "sync_historical") {
        toaster.success({
          title: "Older pull request version synced",
          description: "Files for that older version have been synced. Your active submission was not changed."
        });
      } else if (refreshedActiveId != null) {
        toaster.info({
          title: syncKind === "retry_active" ? "Pull request files synced" : "Pull request synced",
          description: "Files finished syncing, but another submission is currently active."
        });
      } else {
        toaster.info({
          title: syncKind === "retry_active" ? "Pull request files synced" : "Pull request synced",
          description:
            "Files finished syncing, but no active submission is currently selected. Refresh or confirm this pull request to make it active."
        });
      }
    } catch (e) {
      await Promise.all([refetch(), refetchActiveSubmission(), fetchPendingPrSubmissions()]);
      // A confirmation can commit the confirmed link and new pending submission before file sync
      // fails (409/502); notify the parent assignment page to refresh its submission list too.
      onConfirmed?.();
      toaster.error({
        title: isRetrySync ? "Could not sync pull request files" : "Could not confirm pull request",
        description: getUserFacingErrorMessage(e)
      });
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

      {isLoading ? (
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
          {hasConfirmed && isPendingSubmissionsError && (
            <Alert.Root status="warning">
              <Alert.Title>Could not verify pull request file sync status</Alert.Title>
              <Alert.Description>
                We could not check whether your pull request files finished syncing. Click &ldquo;Check sync
                status&rdquo; below to refresh.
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
                const prKey = `${link.pr_repo}#${link.pr_number}`;
                const pendingSubmissions = actionablePendingSubmissionsByPrKey.get(prKey) ?? [];
                const inactivePendingSubmissions = inactivePendingSubmissionsByPrKey.get(prKey) ?? [];
                const renderActionableRetryButtons = () =>
                  pendingSubmissions.map((sub, idx) => {
                    const label =
                      pendingSubmissions.length === 1
                        ? "Retry file sync"
                        : idx === 0
                          ? sub.head_sha
                            ? `Retry latest #${sub.ordinal} (${sub.head_sha.slice(0, 7)})`
                            : `Retry latest #${sub.ordinal}`
                          : sub.head_sha
                            ? `Retry #${sub.ordinal} (${sub.head_sha.slice(0, 7)})`
                            : `Retry #${sub.ordinal}`;
                    return (
                      <Button
                        key={sub.id}
                        size="xs"
                        variant="outline"
                        colorPalette="orange"
                        loading={confirmingKey === `${link.id}:${sub.id}`}
                        disabled={confirmingKey !== null}
                        onClick={() => handleConfirm(link.id, sub.id, "retry_active")}
                      >
                        {label}
                      </Button>
                    );
                  });
                const renderHistoricalSyncButtons = () =>
                  inactivePendingSubmissions.map((sub) => {
                    const label =
                      inactivePendingSubmissions.length === 1
                        ? "Sync older version"
                        : sub.head_sha
                          ? `Sync #${sub.ordinal} (${sub.head_sha.slice(0, 7)})`
                          : `Sync #${sub.ordinal}`;
                    return (
                      <Button
                        key={sub.id}
                        size="xs"
                        variant="outline"
                        colorPalette="orange"
                        loading={confirmingKey === `${link.id}:${sub.id}`}
                        disabled={confirmingKey !== null}
                        onClick={() => handleConfirm(link.id, sub.id, "sync_historical")}
                      >
                        {label}
                      </Button>
                    );
                  });
                const isActivePr =
                  activeSubmission?.submitted_via === "pr" &&
                  activeSubmission.repository === link.pr_repo &&
                  activeSubmission.pr_number === link.pr_number;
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
                        isPendingSubmissionsLoading ? (
                          <HStack gap={1.5} color="fg.muted">
                            <Spinner size="xs" />
                            <Text fontSize="xs">Checking sync…</Text>
                          </HStack>
                        ) : isPendingSubmissionsError ? (
                          <Badge colorPalette="yellow">Sync status unknown</Badge>
                        ) : pendingSubmissions.length > 0 ? (
                          <Badge colorPalette="orange">File sync pending</Badge>
                        ) : isActivePr ? (
                          <Badge colorPalette="green">Confirmed submission</Badge>
                        ) : (
                          <Badge colorPalette="yellow">Confirmed (not active)</Badge>
                        )
                      ) : isActivePr ? (
                        pendingSubmissions.length > 0 ? (
                          <Badge colorPalette="orange">Active (file sync pending)</Badge>
                        ) : (
                          <Badge colorPalette="blue">Active submission</Badge>
                        )
                      ) : (
                        <Badge colorPalette="gray">Candidate</Badge>
                      )}
                    </Table.Cell>
                    <Table.Cell textAlign="end">
                      {link.confirmed ? (
                        isPendingSubmissionsLoading ? (
                          <Text fontSize="sm" color="fg.muted">
                            Checking…
                          </Text>
                        ) : isPendingSubmissionsError ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => void Promise.all([refetchActiveSubmission(), fetchPendingPrSubmissions()])}
                          >
                            Check sync status
                          </Button>
                        ) : pendingSubmissions.length > 0 || inactivePendingSubmissions.length > 0 || !isActivePr ? (
                          <HStack justify="flex-end" gap={2} flexWrap="wrap">
                            {renderActionableRetryButtons()}
                            {renderHistoricalSyncButtons()}
                            {!isActivePr && (
                              <Button
                                size="xs"
                                variant="outline"
                                loading={confirmingKey === `${link.id}:confirm`}
                                disabled={confirmingKey !== null}
                                onClick={() => handleConfirm(link.id)}
                              >
                                Make active submission
                              </Button>
                            )}
                          </HStack>
                        ) : (
                          <Text fontSize="sm" color="fg.muted">
                            Active
                          </Text>
                        )
                      ) : (
                        <HStack justify="flex-end" gap={2} flexWrap="wrap">
                          {renderActionableRetryButtons()}
                          {renderHistoricalSyncButtons()}
                          <Button
                            size="xs"
                            variant="outline"
                            loading={confirmingKey === `${link.id}:confirm`}
                            disabled={confirmingKey !== null}
                            onClick={() => handleConfirm(link.id)}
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
