"use client";
import { useAssignmentController } from "@/hooks/useAssignment";
import { repoWebUrl, useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";

import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import {
  OwnerGroupMembershipCheckFailed,
  ownerGroupMembershipAllowsActivation,
  useOwnerAssignmentGroupMembership
} from "@/components/submissions/submission-switcher";
import { ActiveSubmissionIcon } from "@/components/ui/active-submission-icon";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { PopConfirm } from "@/components/ui/popconfirm";
import { toaster } from "@/components/ui/toaster";
import { useCourseController } from "@/hooks/useCourseController";
import { useCapability } from "@/hooks/useClassProfiles";
import {
  CommitHistoryEntry,
  getCommitHistorySourceLabel,
  getSubmissionAutograderLabel,
  isRejectedPushDirectSubmission,
  mergeCommitHistory,
  RepositoryCheckRunForHistory,
  SubmissionForCommitHistory
} from "@/lib/commitHistory";
import { activateSubmission, repositoryListCommits, triggerWorkflow } from "@/lib/edgeFunctions";
import type { BroadcastMessage } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import { SubmissionWithGraderResultsAndReview } from "@/utils/supabase/DatabaseTypes";
import { Badge, Box, Code, Flex, HStack, Icon, Skeleton, Table, Text } from "@chakra-ui/react";
import { useInvalidate, useList } from "@refinedev/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FaCheckCircle, FaPlay } from "react-icons/fa";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";

const PENDING_ACTIVATION_TIMEOUT_MS = 10 * 60 * 1000;
// Ingestion leases (20261226110000_submission_ingestion_leases.sql): a lease is live for 120 s after
// its last heartbeat, and submissions.ingestion_leased_at mirrors the heartbeat at most every 30 s.
// A pending row whose mirror is older than both together has no live worker.
const INGESTION_LEASE_TTL_MS = 120 * 1000;
const INGESTION_LEASE_MIRROR_LAG_MS = 30 * 1000;
// A pending row with no lease yet: a pull-request row before the webhook claims it, which usually
// happens seconds after the row is created.
const INGESTION_CLAIM_GRACE_MS = 120 * 1000;
// Coalesces a burst of submissions broadcasts (insert, hook updates, claim) into one refetch.
const SUBMISSIONS_REFETCH_DELAY_MS = 1000;

type PendingActivation = {
  timeoutId: number;
  /** The highest submission id already recorded for this sha when the workflow was triggered. */
  baselineMaxSubmissionId: number;
  /** The submission the triggered run created, once its first broadcast arrives. */
  observedSubmissionId: number | null;
};

type SubmissionBroadcastRow = {
  id?: number;
  repository_id?: number;
  sha?: string;
  assignment_id?: number;
  is_active?: boolean | null;
  is_not_graded?: boolean | null;
  ingestion_pending?: boolean | null;
  ingestion_leased_at?: string | null;
};

type IngestionLiveState = {
  nowMs: number;
  /** Rows seen through realtime giving their lease up while still pending: a failed ingest. */
  releasedLeaseSubmissionIds: ReadonlySet<number>;
  /** Lease heartbeats seen through realtime and not refetched, by submission id. */
  leaseHeartbeats: ReadonlyMap<number, string>;
};

function isNonBlockingWorkflowWarning(err: { data?: unknown }): boolean {
  if (!err.data || typeof err.data !== "object" || Array.isArray(err.data)) {
    return false;
  }
  const payload = err.data as { warning_kind?: unknown };
  return payload.warning_kind === "workflow_sha_mismatch";
}

function graderResultErrorMessage(errors: unknown): string | null {
  if (!errors || typeof errors !== "object" || Array.isArray(errors)) {
    return null;
  }
  const message = (errors as Record<string, unknown>).error;
  return typeof message === "string" ? message : null;
}

/**
 * When a pending submission stops counting as syncing: its latest lease heartbeat plus the lease
 * TTL and the mirror lag or, before any lease, its creation plus a short grace. A heartbeat seen
 * through realtime counts only while the fetched row still shows a lease, so a release the fetch
 * already reflects is not undone by an older heartbeat. NaN when the timestamps do not parse.
 */
function ingestionSyncDeadlineMs(submission: SubmissionForCommitHistory, heartbeatAt: string | undefined): number {
  if (submission.ingestion_leased_at) {
    const fetchedMs = Date.parse(submission.ingestion_leased_at);
    const heartbeatMs = heartbeatAt ? Date.parse(heartbeatAt) : Number.NaN;
    const leasedMs = Number.isFinite(heartbeatMs) && heartbeatMs > fetchedMs ? heartbeatMs : fetchedMs;
    return leasedMs + INGESTION_LEASE_TTL_MS + INGESTION_LEASE_MIRROR_LAG_MS;
  }
  return Date.parse(submission.created_at) + INGESTION_CLAIM_GRACE_MS;
}

/**
 * A pending submission whose ingestion failed or stalled: it has a grader result or a blocking
 * workflow error, its lease was released, its own check run completed, or no worker has held its
 * lease recently (see ingestionSyncDeadlineMs). Everything but the release marker comes from the
 * database, so the answer survives a page reload; the marker only shows a release sooner.
 */
function isFailedOrStalePendingSubmission(
  submission: SubmissionForCommitHistory,
  entry: CommitHistoryEntry,
  live: IngestionLiveState
): boolean {
  if (!submission.ingestion_pending) {
    return false;
  }
  const graderResults = Array.isArray(submission.grader_results)
    ? submission.grader_results
    : submission.grader_results
      ? [submission.grader_results]
      : [];
  if (graderResults.length > 0) {
    return true;
  }
  const hasBlockingWorkflowError =
    Array.isArray(submission.workflow_run_error) &&
    submission.workflow_run_error.some((err) => !isNonBlockingWorkflowWarning(err));
  if (hasBlockingWorkflowError) {
    return true;
  }
  if (live.releasedLeaseSubmissionIds.has(submission.id)) {
    return true;
  }
  // Only treat the entry's completed check run as failure evidence when it belongs to THIS
  // pending submission (matching submission_id if recorded, otherwise matching checkRunId);
  // an earlier completed run for the same SHA must not prematurely mark a newer retry failed.
  const checkRunMatchesSubmission =
    entry.status.submission_id != null
      ? entry.status.submission_id === submission.id
      : entry.checkRunId != null &&
        submission.repository_check_run_id != null &&
        entry.checkRunId === submission.repository_check_run_id;
  if (entry.status.completed_at && checkRunMatchesSubmission) {
    return true;
  }
  const deadlineMs = ingestionSyncDeadlineMs(submission, live.leaseHeartbeats.get(submission.id));
  return Number.isFinite(deadlineMs) && live.nowMs > deadlineMs;
}

/** Orders by created_at, parsed (ISO strings with different offsets do not sort as text), then id. */
function compareSubmissionAge(a: SubmissionForCommitHistory, b: SubmissionForCommitHistory): number {
  const aMs = Date.parse(a.created_at);
  const bMs = Date.parse(b.created_at);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  return a.id - b.id;
}

/** Whether a new grading workflow run can retry a failed ingest (autograder rows only). */
function canRerunIngestionFromWorkflow(submission: SubmissionForCommitHistory, hasAutograder: boolean | undefined) {
  return (
    hasAutograder !== false &&
    !(submission.submitted_via === "git" && (submission.run_number ?? 0) === 0) &&
    submission.submitted_via !== "pr" &&
    submission.submitted_via !== "upload"
  );
}

type StaffCommitHistoryProps = {
  courseId: number;
  assignmentId: number;
  repositoryId: number;
  repositoryFullName: string;
  profileId: string | null;
  assignmentGroupId: number | null;
  currentSubmissionId: number;
  /** The live commit list is GitHub's, so a Forgejo repository shows only recorded commits. */
  gitProvider?: string;
};

function sourceBadgeColor(source: CommitHistoryEntry["source"]) {
  if (source === "github") {
    return "blue";
  }
  if (source === "database_and_github") {
    return "green";
  }
  return "purple";
}

function workflowStatusText(status: CommitHistoryEntry["status"]) {
  if (status.completed_at) {
    return status.conclusion ? `Completed: ${status.conclusion}` : "Completed";
  }
  if (status.started_at || status.check_run_marked_in_progress_at) {
    return "In progress";
  }
  if (status.workflow_triggered_at) {
    return "Workflow triggered";
  }
  if (status.requested_at) {
    return "Requested";
  }
  return "Not triggered";
}

function pickActivatableSubmission(submissions: SubmissionForCommitHistory[]): SubmissionForCommitHistory | undefined {
  // Prefer the active submission if one exists for this commit; otherwise the most recent
  // completed gradable one, then the most recent gradable one still ingesting (shown as syncing
  // or failed). NOT-GRADED and rejected push-direct rows can never become active; when a commit
  // has only those, the newest is shown and the row still offers to create a gradable submission.
  const active = submissions.find((s) => s.is_active);
  if (active) return active;
  const gradable = submissions.filter((s) => !s.is_not_graded && !isRejectedPushDirectSubmission(s));
  return gradable.find((s) => !s.ingestion_pending) ?? gradable[0] ?? submissions[0];
}

/** A gradable attempt for the same commit, still ingesting, that is newer than the one shown. */
function pickNewerPendingAttempt(
  submissions: SubmissionForCommitHistory[],
  selected: SubmissionForCommitHistory | undefined
): SubmissionForCommitHistory | undefined {
  if (!selected) return undefined;
  const newestPending = submissions
    .filter((s) => !s.is_not_graded && s.ingestion_pending && !isRejectedPushDirectSubmission(s))
    .reduce<
      SubmissionForCommitHistory | undefined
    >((best, cur) => (!best || compareSubmissionAge(cur, best) > 0 ? cur : best), undefined);
  if (!newestPending || newestPending.id === selected.id) return undefined;
  return compareSubmissionAge(newestPending, selected) > 0 ? newestPending : undefined;
}

function IngestionFailedActions({
  label,
  sha,
  confirmText,
  retry,
  isBusy,
  isPending,
  onRerun
}: {
  label: string;
  sha: string;
  confirmText: string;
  /**
   * "workflow": offer a new grading run; "webhook": only a new push or webhook delivery can retry;
   * "unavailable": a run could retry, but activation is not offered (see the owner group check).
   */
  retry: "workflow" | "webhook" | "unavailable";
  isBusy: boolean;
  isPending: boolean;
  onRerun: () => Promise<void>;
}) {
  return (
    <Flex direction="column" gap={1} align="flex-start">
      <Badge colorPalette="red" size="xs">
        {label}
      </Badge>
      {retry === "workflow" ? (
        <PopConfirm
          triggerLabel={`Re-run and activate ${sha.slice(0, 7)}`}
          confirmHeader="Re-run grading and activate"
          confirmText={confirmText}
          onConfirm={onRerun}
          trigger={
            <Button size="xs" colorPalette="blue" variant="outline" loading={isBusy || isPending}>
              <Icon as={FaPlay} />
              {isPending ? "Waiting for workflow…" : "Re-run and activate"}
            </Button>
          }
        />
      ) : retry === "webhook" ? (
        <Text fontSize="xs" color="fg.muted">
          Re-push or redeliver the repository webhook to retry file ingestion.
        </Text>
      ) : null}
    </Flex>
  );
}

export function StaffCommitHistory({
  courseId,
  assignmentId,
  repositoryId,
  repositoryFullName,
  profileId,
  assignmentGroupId,
  currentSubmissionId,
  gitProvider
}: StaffCommitHistoryProps) {
  const { assignment } = useAssignmentController();
  const repoHost = useRepoWebHost(assignment.git_provider);
  const errorRole = useStaffErrorRole();
  // A new run for an individual submission whose owner has since joined a group would be refused,
  // so Create and Re-run are hidden. Activating an existing one is refused too, except for staff
  // who can grade (submission_set_active). Fails closed while checking and when the check fails.
  const ownerGroup = useOwnerAssignmentGroupMembership({
    assignmentId,
    profileId,
    assignmentGroupId,
    enabled: true
  });
  const canGrade = useCapability("grade_submissions");
  const canActivateSubmissions = ownerGroupMembershipAllowsActivation(ownerGroup.status);
  const canActivateExisting = ownerGroupMembershipAllowsActivation(ownerGroup.status, { staffOverride: canGrade });
  const courseController = useCourseController();
  const invalidate = useInvalidate();
  const [githubCommits, setGithubCommits] = useState<Awaited<ReturnType<typeof repositoryListCommits>>["commits"]>([]);
  const [githubPage, setGithubPage] = useState(0);
  const [hasMoreGitHubCommits, setHasMoreGitHubCommits] = useState(false);
  const [isLoadingGitHubCommits, setIsLoadingGitHubCommits] = useState(false);
  const [githubCommitError, setGithubCommitError] = useState<string | null>(null);
  const [busySha, setBusySha] = useState<string | null>(null);
  // Re-render clock for the syncing -> failed transition of pending rows (see the timer below).
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [releasedLeaseSubmissionIds, setReleasedLeaseSubmissionIds] = useState<ReadonlySet<number>>(() => new Set());
  const [leaseHeartbeats, setLeaseHeartbeats] = useState<ReadonlyMap<number, string>>(() => new Map());
  // SHAs whose grading workflow we triggered and are waiting on, keyed off canonical sha. The ref is
  // the source of truth (realtime callbacks read it synchronously); the state mirrors it for render.
  const [pendingActivations, setPendingActivations] = useState<ReadonlyMap<string, PendingActivation>>(() => new Map());
  const pendingActivationsRef = useRef<ReadonlyMap<string, PendingActivation>>(pendingActivations);
  // The last ingestion_leased_at each submission broadcast carried, to tell a lease release apart
  // from a row that never had a lease.
  const lastSeenLeasedAtRef = useRef(new Map<number, string | null>());
  const submissionsRefetchTimerRef = useRef<number | null>(null);

  const checkRunsQuery = useList<RepositoryCheckRunForHistory>({
    resource: "repository_check_runs",
    filters: [{ field: "repository_id", operator: "eq", value: repositoryId }],
    sorters: [{ field: "created_at", order: "desc" }],
    pagination: { pageSize: 1000 }
  });
  const refetchCheckRunsRef = useRef(checkRunsQuery.refetch);
  refetchCheckRunsRef.current = checkRunsQuery.refetch;
  const invalidateRef = useRef(invalidate);
  invalidateRef.current = invalidate;

  // One refetch of this repository's submissions for a burst of broadcasts.
  const scheduleSubmissionsRefetch = useCallback(() => {
    if (submissionsRefetchTimerRef.current !== null) return;
    submissionsRefetchTimerRef.current = window.setTimeout(() => {
      submissionsRefetchTimerRef.current = null;
      invalidateRef.current({ resource: "submissions", invalidates: ["list"] });
    }, SUBMISSIONS_REFETCH_DELAY_MS);
  }, []);

  const submissionsQuery = useList<SubmissionWithGraderResultsAndReview>({
    resource: "submissions",
    meta: {
      select:
        "*, grader_results!grader_results_submission_id_fkey(*), submission_reviews!submissions_grading_review_id_fkey(*), workflow_run_error!workflow_run_error_submission_id_fkey(id, data)"
    },
    filters: [
      { field: "assignment_id", operator: "eq", value: assignmentId },
      { field: "repository", operator: "eq", value: repositoryFullName }
    ],
    sorters: [{ field: "created_at", order: "desc" }],
    pagination: { pageSize: 1000 }
  });
  const fetchedSubmissions = useMemo(
    () => (submissionsQuery.data?.data ?? []) as SubmissionForCommitHistory[],
    [submissionsQuery.data?.data]
  );
  const fetchedSubmissionsRef = useRef(fetchedSubmissions);
  fetchedSubmissionsRef.current = fetchedSubmissions;

  const loadGitHubCommits = useCallback(
    async (page: number) => {
      setIsLoadingGitHubCommits(true);
      setGithubCommitError(null);
      try {
        const supabase = createClient();
        const response = await repositoryListCommits(
          { course_id: courseId, repo_name: repositoryFullName, page },
          supabase
        );
        setGithubCommits((current) => (page === 1 ? response.commits : [...current, ...response.commits]));
        setHasMoreGitHubCommits(response.has_more);
        setGithubPage(page);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not load GitHub commit history.";
        setGithubCommitError(message);
      } finally {
        setIsLoadingGitHubCommits(false);
      }
    },
    [courseId, repositoryFullName]
  );

  useEffect(() => {
    setGithubCommits([]);
    setGithubPage(0);
    setHasMoreGitHubCommits(false);
    setGithubCommitError(null);
    if (gitProvider === "forgejo") {
      return;
    }
    void loadGitHubCommits(1);
  }, [loadGitHubCommits, gitProvider]);

  // Clear any pending timers on unmount.
  useEffect(() => {
    const pendingRef = pendingActivationsRef;
    const refetchTimerRef = submissionsRefetchTimerRef;
    return () => {
      pendingRef.current.forEach((entry) => clearTimeout(entry.timeoutId));
      if (refetchTimerRef.current !== null) clearTimeout(refetchTimerRef.current);
    };
  }, []);

  const activeRowRef = useRef<HTMLTableRowElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const hasAutoScrolledRef = useRef(false);

  const entries = useMemo(
    () =>
      mergeCommitHistory({
        checkRuns: (checkRunsQuery.data?.data ?? []) as RepositoryCheckRunForHistory[],
        githubCommits,
        submissions: fetchedSubmissions
      }),
    [checkRunsQuery.data?.data, githubCommits, fetchedSubmissions]
  );

  const ingestionLiveState = useMemo<IngestionLiveState>(
    () => ({ nowMs, releasedLeaseSubmissionIds, leaseHeartbeats }),
    [nowMs, releasedLeaseSubmissionIds, leaseHeartbeats]
  );

  // Re-render when the earliest still-syncing submission passes its deadline, so a crashed worker
  // turns "Syncing files…" into "Ingestion failed" and the retry action without a reload. Covers
  // every pending gradable attempt, including newer reruns on commits that already have a
  // completed submission. Heartbeats and refetches move the deadline and reschedule this. The one
  // refetch at the deadline catches a completion whose broadcast was missed.
  useEffect(() => {
    let earliestDeadlineMs = Infinity;
    for (const entry of entries) {
      for (const sub of entry.submissions) {
        if (
          sub.is_not_graded ||
          !sub.ingestion_pending ||
          isRejectedPushDirectSubmission(sub) ||
          isFailedOrStalePendingSubmission(sub, entry, ingestionLiveState)
        ) {
          continue;
        }
        const deadlineMs = ingestionSyncDeadlineMs(sub, ingestionLiveState.leaseHeartbeats.get(sub.id));
        if (Number.isFinite(deadlineMs) && deadlineMs < earliestDeadlineMs) {
          earliestDeadlineMs = deadlineMs;
        }
      }
    }
    if (!Number.isFinite(earliestDeadlineMs)) {
      return;
    }
    const timer = window.setTimeout(
      () => {
        setNowMs(Date.now());
        scheduleSubmissionsRefetch();
      },
      Math.max(0, earliestDeadlineMs - Date.now()) + 1000
    );
    return () => window.clearTimeout(timer);
  }, [entries, ingestionLiveState, scheduleSubmissionsRefetch]);

  // Auto-scroll the active row into view once entries have loaded. Run once
  // per mount — re-running on every entries change would fight the user's
  // scroll if they navigate the list.
  useEffect(() => {
    if (hasAutoScrolledRef.current) return;
    if (entries.length === 0) return;
    if (!activeRowRef.current || !scrollContainerRef.current) return;
    const container = scrollContainerRef.current;
    const row = activeRowRef.current;
    container.scrollTop = Math.max(0, row.offsetTop - container.clientHeight / 2 + row.clientHeight / 2);
    hasAutoScrolledRef.current = true;
  }, [entries]);

  const updatePendingActivations = useCallback(
    (update: (current: ReadonlyMap<string, PendingActivation>) => ReadonlyMap<string, PendingActivation>) => {
      const next = update(pendingActivationsRef.current);
      if (next === pendingActivationsRef.current) return;
      pendingActivationsRef.current = next;
      setPendingActivations(next);
    },
    []
  );

  const clearPending = useCallback(
    (sha: string) => {
      updatePendingActivations((current) => {
        const entry = current.get(sha);
        if (entry === undefined) return current;
        clearTimeout(entry.timeoutId);
        const next = new Map(current);
        next.delete(sha);
        return next;
      });
    },
    [updatePendingActivations]
  );

  const doActivate = useCallback(
    async (submissionId: number) => {
      const supabase = createClient();
      await activateSubmission({ submission_id: submissionId }, supabase);
      invalidate({ resource: "submissions", invalidates: ["list"] });
    },
    [invalidate]
  );

  // Realtime: keep this repository's submissions current, and follow the submission a triggered
  // workflow creates until its files have landed. The server activates it on completion
  // (activate_on_ingestion_complete) unless a newer submission is already active; this only
  // reports the outcome and never overrides it.
  useEffect(() => {
    if (!courseController?.classRealTimeController) return;
    let effectCancelled = false;
    const unsubscribe = courseController.classRealTimeController.subscribe(
      { table: "submissions" },
      (message: BroadcastMessage) => {
        if (message.operation !== "INSERT" && message.operation !== "UPDATE" && message.operation !== "DELETE") return;
        const data = message.data as SubmissionBroadcastRow | undefined;
        if (!data) return;

        // A rejected run's submission is deleted (delete_rejected_submission_with_lease): stop
        // waiting at once rather than timing out after 10 minutes.
        if (message.operation === "DELETE") {
          const deletedId = data.id;
          if (typeof deletedId !== "number") return;
          for (const [pendingSha, entry] of pendingActivationsRef.current.entries()) {
            if (entry.observedSubmissionId === deletedId) {
              clearPending(pendingSha);
              void refetchCheckRunsRef.current();
              toaster.warning({
                title: "Submission rejected",
                description: `The grading run for ${pendingSha.slice(0, 7)} was rejected and did not create a submission.`
              });
              break;
            }
          }
          if (data.repository_id === repositoryId && data.assignment_id === assignmentId) {
            scheduleSubmissionsRefetch();
          }
          return;
        }

        if (!data.sha || data.repository_id !== repositoryId) return;
        if (data.assignment_id !== assignmentId) return;
        const sha = data.sha;
        const submissionId = data.id;
        if (typeof submissionId !== "number") return;

        const fetched = fetchedSubmissionsRef.current.find((s) => s.id === submissionId);
        const leasedAt = data.ingestion_leased_at ?? null;
        const previousLeasedAt = lastSeenLeasedAtRef.current.has(submissionId)
          ? (lastSeenLeasedAtRef.current.get(submissionId) ?? null)
          : (fetched?.ingestion_leased_at ?? null);
        lastSeenLeasedAtRef.current.set(submissionId, leasedAt);
        // release_submission_ingestion_lease clears ingestion_leased_at and leaves the row pending.
        const leaseReleased =
          message.operation === "UPDATE" &&
          data.ingestion_pending === true &&
          leasedAt === null &&
          previousLeasedAt !== null;

        // Lease renewals update the row every 30-60 s while its files sync. Keep their timestamps
        // here instead of refetching every submission of the repository for each one; anything
        // else (insert, claim, release, completion, activation) refetches, debounced.
        const isLeaseHeartbeat =
          message.operation === "UPDATE" &&
          fetched !== undefined &&
          data.ingestion_pending === true &&
          fetched.ingestion_pending === true &&
          leasedAt !== null &&
          Boolean(fetched.ingestion_leased_at) &&
          Boolean(data.is_active) === Boolean(fetched.is_active) &&
          Boolean(data.is_not_graded) === Boolean(fetched.is_not_graded);
        if (isLeaseHeartbeat) {
          setLeaseHeartbeats((prev) =>
            prev.get(submissionId) === leasedAt ? prev : new Map(prev).set(submissionId, leasedAt)
          );
        } else {
          scheduleSubmissionsRefetch();
        }
        setReleasedLeaseSubmissionIds((prev) => {
          if (leaseReleased) {
            return prev.has(submissionId) ? prev : new Set(prev).add(submissionId);
          }
          if (!prev.has(submissionId) || (data.ingestion_pending === true && leasedAt === null)) {
            return prev;
          }
          const next = new Set(prev);
          next.delete(submissionId);
          return next;
        });

        const pendingEntry = pendingActivationsRef.current.get(sha);
        if (!pendingEntry) return;
        // Ignore submissions that already existed when the workflow was triggered (e.g. an
        // unrelated update on an older submission for the same sha).
        if (pendingEntry.observedSubmissionId !== null) {
          if (submissionId !== pendingEntry.observedSubmissionId) return;
        } else if (submissionId <= pendingEntry.baselineMaxSubmissionId) {
          return;
        } else {
          updatePendingActivations((current) => {
            const existing = current.get(sha);
            if (!existing || existing.observedSubmissionId === submissionId) return current;
            const next = new Map(current);
            next.set(sha, { ...existing, observedSubmissionId: submissionId });
            return next;
          });
        }

        if (data.is_not_graded) {
          // A NOT-GRADED submission cannot become active; stop waiting.
          clearPending(sha);
          return;
        }

        if (leaseReleased) {
          // The worker gave its lease up after a failure; the row stays pending until a retry.
          clearPending(sha);
          void (async () => {
            let reason: string | undefined;
            try {
              const { data: wfErrRows } = await createClient()
                .from("workflow_run_error")
                .select("name, data")
                .eq("submission_id", submissionId)
                .order("created_at", { ascending: false })
                .limit(10);
              reason = (wfErrRows ?? []).find((row) => !isNonBlockingWorkflowWarning(row))?.name;
            } catch {
              reason = undefined;
            }
            if (effectCancelled) return;
            void refetchCheckRunsRef.current();
            toaster.error({
              title: "Submission ingestion failed",
              description:
                reason ??
                `File ingestion for ${sha.slice(0, 7)} failed before completion. Use "Re-run and activate" to retry.`
            });
          })();
          return;
        }

        if (data.ingestion_pending) {
          // Wait for the completion update that clears ingestion_pending.
          return;
        }
        clearPending(sha);
        if (data.is_active) {
          // A run missing required files is still activated, so staff can grade it by hand;
          // record_missing_required_files_rejection writes the reason as a ret_code 101 grader
          // result in the same transaction, so it is there by now.
          void (async () => {
            let missingFiles: { message: string | null } | null = null;
            try {
              const { data: graderResult } = await createClient()
                .from("grader_results")
                .select("errors")
                .eq("submission_id", submissionId)
                .eq("ret_code", 101)
                .limit(1)
                .maybeSingle();
              if (graderResult) {
                missingFiles = { message: graderResultErrorMessage(graderResult.errors) };
              }
            } catch {
              missingFiles = null;
            }
            if (effectCancelled) return;
            if (missingFiles) {
              toaster.warning({
                title: "Submission activated, but files are missing",
                description:
                  (missingFiles.message ?? `Submission for ${sha.slice(0, 7)} is missing required files.`) +
                  " It is the active submission and can be graded by hand; its autograder score is 0."
              });
            } else {
              toaster.success({
                title: "Submission created and activated",
                description: `Activated submission for ${sha.slice(0, 7)}.`
              });
            }
          })();
          return;
        }
        // Finished without becoming active: the server kept another (newer) submission active, or
        // the run was refused, e.g. missing required files when a newer submission was active
        // (record_missing_required_files_rejection records the reason as a grader result).
        void (async () => {
          let rejection: { message: string | null } | null = null;
          try {
            const { data: graderResult } = await createClient()
              .from("grader_results")
              .select("errors")
              .eq("submission_id", submissionId)
              .limit(1)
              .maybeSingle();
            if (graderResult?.errors) {
              rejection = { message: graderResultErrorMessage(graderResult.errors) };
            }
          } catch {
            rejection = null;
          }
          if (effectCancelled) return;
          if (rejection) {
            toaster.warning({
              title: "Submission could not be activated",
              description:
                rejection.message ??
                `Submission for ${sha.slice(0, 7)} failed validation (for example, missing required files). Check its grader output for details.`
            });
          } else {
            toaster.info({
              title: "Submission created",
              description: `Submission for ${sha.slice(0, 7)} finished syncing but was not made active, because another submission is active. Activate it manually if needed.`
            });
          }
        })();
      }
    );
    return () => {
      effectCancelled = true;
      unsubscribe();
    };
  }, [
    courseController,
    repositoryId,
    assignmentId,
    clearPending,
    scheduleSubmissionsRefetch,
    updatePendingActivations
  ]);

  const onActivateExisting = useCallback(
    async (sha: string, submissionId: number) => {
      setBusySha(sha);
      try {
        await doActivate(submissionId);
        toaster.success({ title: "Active submission changed" });
      } catch (error) {
        toaster.error({
          title: "Error activating submission",
          description: getUserFacingErrorMessage(error, { role: errorRole })
        });
      } finally {
        setBusySha(null);
      }
    },
    [errorRole, doActivate]
  );

  const onCreateAndActivate = useCallback(
    async (sha: string) => {
      const supabase = createClient();
      setBusySha(sha);
      const baselineMaxSubmissionId = fetchedSubmissionsRef.current.reduce(
        (maxId, sub) => (sub.sha === sha && sub.id > maxId ? sub.id : maxId),
        0
      );
      // Register before dispatching the workflow, so a fast run that broadcasts its submission
      // before triggerWorkflow resolves is not missed.
      const timeoutId = window.setTimeout(() => {
        clearPending(sha);
        toaster.error({
          title: "Submission did not appear",
          description: `Grading was triggered for ${sha.slice(0, 7)} but no submission arrived within ${PENDING_ACTIVATION_TIMEOUT_MS / 60_000} minutes. Activate manually once it appears.`
        });
      }, PENDING_ACTIVATION_TIMEOUT_MS);
      updatePendingActivations((current) => {
        // Cancel any prior pending timer for the same sha to avoid leaks.
        const prior = current.get(sha);
        if (prior !== undefined) clearTimeout(prior.timeoutId);
        const next = new Map(current);
        next.set(sha, { timeoutId, baselineMaxSubmissionId, observedSubmissionId: null });
        return next;
      });
      try {
        await triggerWorkflow({ repository: repositoryFullName, sha, class_id: courseId }, supabase);
        toaster.success({
          title: "Grading workflow triggered",
          description: `Waiting for the submission for ${sha.slice(0, 7)} to appear, then it will be activated.`
        });
      } catch (error) {
        clearPending(sha);
        toaster.error({
          title: "Could not trigger grading",
          description: getUserFacingErrorMessage(error, { role: errorRole })
        });
      } finally {
        await checkRunsQuery.refetch();
        setBusySha(null);
      }
    },
    [errorRole, checkRunsQuery, clearPending, courseId, repositoryFullName, updatePendingActivations]
  );

  return (
    <Box>
      {githubCommitError && (
        <Box bg="bg.warning" borderColor="border.warning" borderWidth="1px" borderRadius="md" p={2} mb={2}>
          <Text fontSize="sm">
            GitHub commits could not be loaded: {githubCommitError}. Showing commits already recorded by Pawtograder.
          </Text>
        </Box>
      )}
      {ownerGroup.status === "error" && (
        <Box borderWidth="1px" borderColor="border.warning" borderRadius="md" overflow="hidden" mb={2}>
          <OwnerGroupMembershipCheckFailed onRetry={ownerGroup.retry} />
        </Box>
      )}
      {(checkRunsQuery.isLoading || submissionsQuery.isLoading) && <Skeleton height="80px" />}
      <Box overflowX="auto" maxHeight="500px" overflowY="auto" ref={scrollContainerRef}>
        <Table.Root size="sm" minW="900px">
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader>Commit</Table.ColumnHeader>
              <Table.ColumnHeader>Date</Table.ColumnHeader>
              <Table.ColumnHeader>Author</Table.ColumnHeader>
              <Table.ColumnHeader>Message</Table.ColumnHeader>
              <Table.ColumnHeader>Status</Table.ColumnHeader>
              <Table.ColumnHeader>Submission</Table.ColumnHeader>
              <Table.ColumnHeader>Action</Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {entries.length === 0 && !checkRunsQuery.isLoading && (
              <Table.Row>
                <Table.Cell colSpan={7}>
                  <Text color="fg.muted">No commits found for this repository.</Text>
                </Table.Cell>
              </Table.Row>
            )}
            {entries.map((entry) => {
              const submission = pickActivatableSubmission(entry.submissions);
              const newerPendingAttempt = pickNewerPendingAttempt(entry.submissions, submission);
              const isCurrentSubmission = submission?.id === currentSubmissionId;
              const isPending = pendingActivations.has(entry.sha);
              const isBusy = busySha === entry.sha;
              const isFromDatabase = entry.source !== "github";
              const isRejectedPushDirect = submission ? isRejectedPushDirectSubmission(submission) : false;
              const isIngesting = Boolean(
                submission && !submission.is_not_graded && !isRejectedPushDirect && submission.ingestion_pending
              );
              const isFailedPending =
                isIngesting && submission
                  ? isFailedOrStalePendingSubmission(submission, entry, ingestionLiveState)
                  : false;
              const isNewerPendingFailed = newerPendingAttempt
                ? isFailedOrStalePendingSubmission(newerPendingAttempt, entry, ingestionLiveState)
                : false;
              // No submission for this commit can become active: there is none, or only NOT-GRADED
              // or rejected ones. A new run can create a gradable one.
              const offersCreate =
                !submission || (!submission.is_active && (Boolean(submission.is_not_graded) || isRejectedPushDirect));
              const retryFor = (attempt: SubmissionForCommitHistory) =>
                !canRerunIngestionFromWorkflow(attempt, assignment.has_autograder)
                  ? "webhook"
                  : canActivateSubmissions
                    ? "workflow"
                    : "unavailable";
              return (
                <Table.Row
                  key={entry.sha}
                  ref={isCurrentSubmission ? activeRowRef : undefined}
                  bg={isCurrentSubmission ? "bg.emphasized" : undefined}
                  data-current={isCurrentSubmission ? "true" : undefined}
                >
                  <Table.Cell>
                    <Link href={repoWebUrl(repoHost, repositoryFullName, `/commit/${entry.sha}`)}>
                      <Code fontSize="xs">{entry.sha.slice(0, 7)}</Code>
                    </Link>
                  </Table.Cell>
                  <Table.Cell>
                    {entry.commitDate ? (
                      <Flex direction="column" gap={0} align="flex-start">
                        <TimeZoneAwareDate date={entry.commitDate} format="Pp" />
                        {isFromDatabase && entry.recordedAt && (
                          <Text fontSize="xs" color="fg.muted">
                            received <TimeZoneAwareDate date={entry.recordedAt} format="Pp" />
                          </Text>
                        )}
                      </Flex>
                    ) : (
                      <Text color="fg.muted">Unknown</Text>
                    )}
                  </Table.Cell>
                  <Table.Cell>{entry.author ?? "Unknown"}</Table.Cell>
                  <Table.Cell maxW="280px">
                    <Text lineClamp={2}>{entry.commitMessage}</Text>
                  </Table.Cell>
                  <Table.Cell>
                    <Flex direction="column" gap={1} align="flex-start">
                      <Badge colorPalette={sourceBadgeColor(entry.source)}>
                        {getCommitHistorySourceLabel(entry.source)}
                      </Badge>
                      <Text fontSize="xs" color="fg.muted">
                        {entry.status.workflow_run_url ? (
                          <Link href={entry.status.workflow_run_url} target="_blank" rel="noopener noreferrer">
                            {workflowStatusText(entry.status)}
                          </Link>
                        ) : (
                          workflowStatusText(entry.status)
                        )}
                      </Text>
                    </Flex>
                  </Table.Cell>
                  <Table.Cell>
                    {submission ? (
                      <Flex direction="column" gap={0.5} align="flex-start">
                        <HStack gap={1} fontSize="sm" flexWrap="wrap">
                          <Link href={`/course/${courseId}/assignments/${assignmentId}/submissions/${submission.id}`}>
                            {submission.is_active ? <ActiveSubmissionIcon /> : null}#
                            {submission.ordinal ?? submission.id}
                          </Link>
                          <Text>{getSubmissionAutograderLabel(submission)}</Text>
                        </HStack>
                        {newerPendingAttempt && (
                          <Text fontSize="xs" color="fg.muted">
                            Latest rerun:{" "}
                            <Link
                              href={`/course/${courseId}/assignments/${assignmentId}/submissions/${newerPendingAttempt.id}`}
                            >
                              #{newerPendingAttempt.ordinal ?? newerPendingAttempt.id}
                            </Link>
                          </Text>
                        )}
                      </Flex>
                    ) : (
                      <Text fontSize="sm" color="fg.muted">
                        None
                      </Text>
                    )}
                  </Table.Cell>
                  <Table.Cell>
                    <Flex direction="column" gap={1} align="flex-start">
                      {isIngesting && submission && !isFailedPending && (
                        <Text fontSize="xs" color="fg.muted">
                          {submission.is_active ? "Active (syncing files…)" : "Syncing files…"}
                        </Text>
                      )}
                      {isIngesting && submission && isFailedPending && (
                        <IngestionFailedActions
                          label={submission.is_active ? "Active (ingestion failed)" : "Ingestion failed"}
                          sha={entry.sha}
                          confirmText="The previous ingestion for this commit did not complete. Trigger a new grading workflow so a complete submission can be created and activated?"
                          retry={retryFor(submission)}
                          isBusy={isBusy}
                          isPending={isPending}
                          onRerun={() => onCreateAndActivate(entry.sha)}
                        />
                      )}
                      {submission && submission.is_active && !submission.ingestion_pending && (
                        <Text fontSize="xs" color="fg.muted">
                          Currently active
                        </Text>
                      )}
                      {canActivateExisting &&
                        submission &&
                        !submission.is_active &&
                        !submission.is_not_graded &&
                        !submission.ingestion_pending &&
                        !isRejectedPushDirect && (
                          <Button
                            size="xs"
                            colorPalette="blue"
                            loading={isBusy}
                            onClick={() => onActivateExisting(entry.sha, submission.id)}
                          >
                            <Icon as={FaCheckCircle} />
                            Activate
                          </Button>
                        )}
                      {submission && isRejectedPushDirect && !submission.is_active && (
                        <Badge colorPalette="red" size="xs">
                          Rejected
                        </Badge>
                      )}
                      {submission && submission.is_not_graded && (
                        <Text fontSize="xs" color="fg.muted">
                          Not for grading
                        </Text>
                      )}
                      {newerPendingAttempt && !isNewerPendingFailed && (
                        <Text fontSize="xs" color="fg.muted">
                          Latest rerun #{newerPendingAttempt.ordinal ?? newerPendingAttempt.id} syncing files…
                        </Text>
                      )}
                      {newerPendingAttempt && isNewerPendingFailed && (
                        <IngestionFailedActions
                          label={`Latest rerun #${newerPendingAttempt.ordinal ?? newerPendingAttempt.id} ingestion failed`}
                          sha={entry.sha}
                          confirmText="The latest ingestion attempt for this commit did not complete. Trigger a new grading workflow so a complete submission can be created and activated?"
                          retry={retryFor(newerPendingAttempt)}
                          isBusy={isBusy}
                          isPending={isPending}
                          onRerun={() => onCreateAndActivate(entry.sha)}
                        />
                      )}
                      {canActivateSubmissions && offersCreate && (
                        <PopConfirm
                          triggerLabel={`Create submission and activate ${entry.sha.slice(0, 7)}`}
                          confirmHeader="Create submission and activate"
                          confirmText="This triggers a grading workflow for this commit; the resulting submission will become active automatically. Staff-triggered grading overrides deadlines and submission limits."
                          onConfirm={() => onCreateAndActivate(entry.sha)}
                          trigger={
                            <Button size="xs" colorPalette="blue" loading={isBusy || isPending}>
                              <Icon as={FaPlay} />
                              {isPending ? "Waiting for workflow…" : "Create submission and activate"}
                            </Button>
                          }
                        />
                      )}
                    </Flex>
                  </Table.Cell>
                </Table.Row>
              );
            })}
          </Table.Body>
        </Table.Root>
      </Box>
      <HStack justify="space-between" mt={3}>
        <Text fontSize="sm" color="fg.muted">
          {entries.length} commit{entries.length === 1 ? "" : "s"} shown
          {profileId ? "" : assignmentGroupId ? " (group)" : ""}
        </Text>
        {hasMoreGitHubCommits && (
          <Button
            size="sm"
            variant="outline"
            loading={isLoadingGitHubCommits}
            onClick={() => loadGitHubCommits(githubPage + 1)}
          >
            Load more commits
          </Button>
        )}
      </HStack>
      <Box mt={2} p={2} borderWidth="1px" borderColor="border.muted" borderRadius="md" bg="bg.subtle">
        <Text fontSize="xs" color="fg.muted">
          <strong>About these timestamps:</strong> the &ldquo;Date&rdquo; column shows the commit&apos;s author date,
          which is set by git on the committer&apos;s machine and can be backdated by adjusting the local clock. For
          commits Pawtograder recorded via a push webhook (&ldquo;Recorded by webhook&rdquo; or &ldquo;Recorded by
          webhook + GitHub&rdquo;), the &ldquo;received&rdquo; line shows when our server first saw the commit — that
          timestamp is trustworthy. For commits sourced only from the GitHub API (&ldquo;From GitHub&rdquo;), no
          server-side receipt exists, so all you have is the author-supplied date.
        </Text>
      </Box>
    </Box>
  );
}
