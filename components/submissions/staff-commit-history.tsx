"use client";
import { useAssignmentController } from "@/hooks/useAssignment";
import { repoWebUrl, useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";

import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { ActiveSubmissionIcon } from "@/components/ui/active-submission-icon";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { PopConfirm } from "@/components/ui/popconfirm";
import { toaster } from "@/components/ui/toaster";
import { useCourseController } from "@/hooks/useCourseController";
import {
  CommitHistoryEntry,
  getCommitHistorySourceLabel,
  getSubmissionAutograderLabel,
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
import { useCapability, useClassProfiles, useIsAdmin } from "@/hooks/useClassProfiles";

const PENDING_ACTIVATION_TIMEOUT_MS = 10 * 60 * 1000;
const INGESTION_STALE_MS = 15 * 60 * 1000;

function isNonBlockingWorkflowWarning(err: { data?: unknown }): boolean {
  if (!err.data || typeof err.data !== "object" || Array.isArray(err.data)) {
    return false;
  }
  const payload = err.data as { warning_kind?: unknown };
  return payload.warning_kind === "workflow_sha_mismatch";
}

function isFailedOrStalePendingSubmission(
  submission: SubmissionForCommitHistory,
  entry: CommitHistoryEntry,
  nowMs: number,
  releasedFailedSubmissionIds?: ReadonlySet<number>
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
  if (releasedFailedSubmissionIds?.has(submission.id)) {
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
  // Base the staleness window on the active ingestion lease timestamp when present (reclaiming
  // or renewing a lease on an older pending submission updates ingestion_leased_at without
  // changing created_at), falling back to created_at when no active lease is recorded.
  const referenceTimestamp = submission.ingestion_leased_at ?? submission.created_at;
  const referenceMs = Date.parse(referenceTimestamp);
  return Number.isFinite(referenceMs) && nowMs - referenceMs > INGESTION_STALE_MS;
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

function isRejectedPushDirectSubmission(submission: SubmissionForCommitHistory): boolean {
  return (
    submission.submitted_via === "git" &&
    (submission.run_number ?? 0) === 0 &&
    Array.isArray(submission.workflow_run_error) &&
    submission.workflow_run_error.length > 0
  );
}

function pickActivatableSubmission(submissions: SubmissionForCommitHistory[]): SubmissionForCommitHistory | undefined {
  // Prefer the active submission if one exists for this commit; otherwise the
  // most recent completed gradable, non-rejected one (skip is_not_graded,
  // rejected push-direct rows, and still-ingesting ones since they cannot become active).
  const active = submissions.find((s) => s.is_active);
  if (active) return active;
  const completedGradable = submissions.find(
    (s) => !s.is_not_graded && !s.ingestion_pending && !isRejectedPushDirectSubmission(s)
  );
  if (completedGradable) return completedGradable;
  return submissions.find((s) => !s.is_not_graded && !isRejectedPushDirectSubmission(s)) ?? submissions[0];
}

function pickNewerPendingAttempt(
  submissions: SubmissionForCommitHistory[],
  selected: SubmissionForCommitHistory | undefined
): SubmissionForCommitHistory | undefined {
  const pendingGradable = submissions.filter(
    (s) => !s.is_not_graded && s.ingestion_pending && !isRejectedPushDirectSubmission(s)
  );
  if (pendingGradable.length === 0) return undefined;
  const newestPending = pendingGradable.reduce((best, cur) => {
    const bestTime = Date.parse(best.created_at);
    const curTime = Date.parse(cur.created_at);
    if (Number.isFinite(curTime) && Number.isFinite(bestTime) && curTime !== bestTime) {
      return curTime > bestTime ? cur : best;
    }
    return cur.id > best.id ? cur : best;
  });
  if (!selected || newestPending.id === selected.id) {
    return undefined;
  }
  const selTime = Date.parse(selected.created_at);
  const pendTime = Date.parse(newestPending.created_at);
  const isNewer =
    Number.isFinite(pendTime) && Number.isFinite(selTime) && pendTime !== selTime
      ? pendTime > selTime
      : newestPending.id > selected.id;
  return isNewer ? newestPending : undefined;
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
  const canGradeSubmissions = useCapability("grade_submissions");
  const isAdmin = useIsAdmin();
  const { isReadOnly } = useClassProfiles();
  // Individual submissions owned by a student who has since joined an assignment group
  // cannot be activated (submission_set_active rejects them). Fail closed until verified.
  const needsOwnerGroupCheck = !assignmentGroupId && Boolean(profileId);
  const [ownerInAssignmentGroup, setOwnerInAssignmentGroup] = useState<boolean>(needsOwnerGroupCheck);

  useEffect(() => {
    if (!needsOwnerGroupCheck || !profileId) {
      setOwnerInAssignmentGroup(false);
      return;
    }
    let cancelled = false;
    setOwnerInAssignmentGroup(true);
    void (async () => {
      try {
        const { data: membershipRows, error } = await createClient()
          .from("assignment_groups_members")
          .select("id")
          .eq("assignment_id", assignmentId)
          .eq("profile_id", profileId)
          .limit(1);
        if (cancelled) return;
        setOwnerInAssignmentGroup(Boolean(error) || (membershipRows?.length ?? 0) > 0);
      } catch {
        if (!cancelled) setOwnerInAssignmentGroup(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [needsOwnerGroupCheck, assignmentId, profileId]);

  const canActivateSubmissions = !isReadOnly && (canGradeSubmissions || isAdmin) && !ownerInAssignmentGroup;
  const courseController = useCourseController();
  const invalidate = useInvalidate();
  const [githubCommits, setGithubCommits] = useState<Awaited<ReturnType<typeof repositoryListCommits>>["commits"]>([]);
  const [githubPage, setGithubPage] = useState(0);
  const [hasMoreGitHubCommits, setHasMoreGitHubCommits] = useState(false);
  const [isLoadingGitHubCommits, setIsLoadingGitHubCommits] = useState(false);
  const [githubCommitError, setGithubCommitError] = useState<string | null>(null);
  const [busySha, setBusySha] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [releasedFailedSubmissionIds, setReleasedFailedSubmissionIds] = useState<Set<number>>(() => new Set());
  // SHAs whose grading workflow we triggered and are waiting to activate when
  // the resulting submission lands. Keyed off canonical sha; we track the timeout
  // id, the max submission id already recorded for this sha when triggered, and
  // the newly created submission id once observed so unrelated UPDATEs on older
  // submissions for the same sha never prematurely report completion.
  const [pendingActivations, setPendingActivations] = useState<
    Map<string, { timeoutId: number; baselineMaxSubmissionId: number; observedSubmissionId: number | null }>
  >(() => new Map());
  const pendingActivationsRef = useRef(pendingActivations);
  pendingActivationsRef.current = pendingActivations;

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
    return () => {
      pendingActivationsRef.current.forEach((entry) => clearTimeout(entry.timeoutId));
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
        submissions: (submissionsQuery.data?.data ?? []) as SubmissionForCommitHistory[]
      }),
    [checkRunsQuery.data?.data, githubCommits, submissionsQuery.data?.data]
  );

  // Schedule a single re-render when the earliest still-syncing submission crosses the stale
  // threshold so crashed ingestion workers automatically transition from "Syncing files…" to
  // "Ingestion failed" + retry action without requiring a manual page refresh. Check all pending
  // gradable attempts (including newer reruns on commits that already have a completed submission).
  useEffect(() => {
    let earliestStaleAt = Infinity;
    for (const entry of entries) {
      for (const sub of entry.submissions) {
        if (
          sub.is_not_graded ||
          !sub.ingestion_pending ||
          isRejectedPushDirectSubmission(sub) ||
          isFailedOrStalePendingSubmission(sub, entry, nowMs, releasedFailedSubmissionIds)
        ) {
          continue;
        }
        const referenceMs = Date.parse(sub.ingestion_leased_at ?? sub.created_at);
        if (Number.isFinite(referenceMs)) {
          const staleAt = referenceMs + INGESTION_STALE_MS + 1000;
          if (staleAt < earliestStaleAt) {
            earliestStaleAt = staleAt;
          }
        }
      }
    }
    if (!Number.isFinite(earliestStaleAt)) {
      return;
    }
    const delayMs = Math.max(0, earliestStaleAt - Date.now());
    const timer = window.setTimeout(() => {
      invalidate({ resource: "submissions", invalidates: ["list"] });
      setNowMs(Date.now());
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [entries, nowMs, invalidate, releasedFailedSubmissionIds]);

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

  const clearPending = useCallback((sha: string) => {
    setPendingActivations((current) => {
      const entry = current.get(sha);
      if (entry === undefined) return current;
      clearTimeout(entry.timeoutId);
      const next = new Map(current);
      next.delete(sha);
      return next;
    });
  }, []);

  const doActivate = useCallback(
    async (submissionId: number) => {
      const supabase = createClient();
      await activateSubmission({ submission_id: submissionId }, supabase);
      invalidate({ resource: "submissions", invalidates: ["list"] });
    },
    [invalidate]
  );

  // Realtime: when a new submission for a pending-activation sha appears,
  // activate it automatically. We listen on the submissions broadcast and
  // gate by repository_id + sha match.
  useEffect(() => {
    if (!courseController?.classRealTimeController) return;
    let effectCancelled = false;
    const unsubscribe = courseController.classRealTimeController.subscribe(
      { table: "submissions" },
      (message: BroadcastMessage) => {
        if (message.operation !== "INSERT" && message.operation !== "UPDATE" && message.operation !== "DELETE") return;
        const data = message.data as
          | {
              id?: number;
              repository_id?: number;
              sha?: string;
              assignment_id?: number;
              is_active?: boolean | null;
              is_not_graded?: boolean | null;
              ingestion_pending?: boolean | null;
              ingestion_leased_at?: string | null;
              activate_on_ingestion_complete?: boolean | null;
            }
          | undefined;
        if (!data) return;

        // If a rejected pending submission is deleted (delete_rejected_submission_with_lease),
        // clear the waiting state immediately rather than timing out after 10 minutes.
        if (message.operation === "DELETE") {
          const deletedId = data.id;
          if (typeof deletedId !== "number") return;
          let matchedPending = false;
          for (const [pendingSha, entry] of pendingActivationsRef.current.entries()) {
            if (entry.observedSubmissionId === deletedId) {
              matchedPending = true;
              clearPending(pendingSha);
              invalidateRef.current({ resource: "submissions", invalidates: ["list"] });
              void refetchCheckRunsRef.current();
              toaster.warning({
                title: "Submission rejected",
                description: `The grading run for ${pendingSha.slice(0, 7)} was rejected and did not create a submission.`
              });
              break;
            }
          }
          if (!matchedPending && data.repository_id === repositoryId && data.assignment_id === assignmentId) {
            invalidateRef.current({ resource: "submissions", invalidates: ["list"] });
          }
          return;
        }

        if (!data.sha || data.repository_id !== repositoryId) return;
        if (data.assignment_id !== assignmentId) return;
        const sha = data.sha;
        // Refresh cached submissions on every INSERT and UPDATE for this repository/assignment
        // (including pending INSERTs, lease updates/releases, and completions) so newly started
        // runs immediately enter submissionsQuery and the stale-ingestion timer can transition
        // crashed workers to the retry state without a manual refresh.
        invalidateRef.current({ resource: "submissions", invalidates: ["list"] });
        // Track live lease releases on pending submissions (release_pr_submission_ingestion_lease
        // clears ingestion_leased_at to NULL while leaving ingestion_pending=true) so the row
        // immediately exposes the retry action without waiting for the 15-minute stale fallback.
        if (typeof data.id === "number") {
          const updatedSubId = data.id;
          if (message.operation === "UPDATE" && data.ingestion_pending && data.ingestion_leased_at === null) {
            setReleasedFailedSubmissionIds((prev) => {
              if (prev.has(updatedSubId)) return prev;
              const next = new Set(prev);
              next.add(updatedSubId);
              return next;
            });
          } else if (!data.ingestion_pending || data.ingestion_leased_at !== null) {
            setReleasedFailedSubmissionIds((prev) => {
              if (!prev.has(updatedSubId)) return prev;
              const next = new Set(prev);
              next.delete(updatedSubId);
              return next;
            });
          }
        }
        const pendingEntry = pendingActivationsRef.current.get(sha);
        if (!pendingEntry) return;
        const submissionId = data.id;
        if (typeof submissionId !== "number") return;

        // Ignore broadcasts for pre-existing submissions that already existed before this workflow
        // was triggered (e.g. an unrelated UPDATE on an older submission for the same SHA).
        if (pendingEntry.observedSubmissionId !== null) {
          if (submissionId !== pendingEntry.observedSubmissionId) return;
        } else if (submissionId <= pendingEntry.baselineMaxSubmissionId) {
          return;
        } else {
          pendingEntry.observedSubmissionId = submissionId;
          setPendingActivations((current) => {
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
        // Handle both terminal validation rejections (grader_results recorded with
        // activate_on_ingestion_complete=false while ingestion_pending=true) and failed
        // ingestion runs that release their lease (ingestion_leased_at=NULL while
        // ingestion_pending=true, including runs whose auto-activation was previously cleared
        // by a manual selection). Merely superseded healthy runs (activate_on_ingestion_complete
        // =false with an active lease and no grader_results) continue waiting for completion.
        if (
          message.operation === "UPDATE" &&
          data.ingestion_pending &&
          (data.activate_on_ingestion_complete === false || data.ingestion_leased_at === null)
        ) {
          const checkGraderResult = data.activate_on_ingestion_complete === false;
          const leaseReleased = data.ingestion_leased_at === null;
          void (async () => {
            try {
              const supabase = createClient();
              if (checkGraderResult) {
                const { data: graderResult, error } = await supabase
                  .from("grader_results")
                  .select("id, ret_code, errors")
                  .eq("submission_id", submissionId)
                  .limit(1)
                  .maybeSingle();
                if (effectCancelled) return;
                if (!error && graderResult) {
                  const currentPending = pendingActivationsRef.current.get(sha);
                  if (!currentPending || currentPending.observedSubmissionId !== submissionId) {
                    return;
                  }
                  clearPending(sha);
                  invalidateRef.current({ resource: "submissions", invalidates: ["list"] });
                  void refetchCheckRunsRef.current();
                  const errorText =
                    graderResult.errors &&
                    typeof graderResult.errors === "object" &&
                    !Array.isArray(graderResult.errors) &&
                    typeof (graderResult.errors as Record<string, unknown>).error === "string"
                      ? ((graderResult.errors as Record<string, unknown>).error as string)
                      : null;
                  toaster.warning({
                    title: "Submission could not be activated",
                    description:
                      errorText ??
                      `Submission for ${sha.slice(0, 7)} failed validation (for example, missing required files). Check its grader output for details.`
                  });
                  return;
                }
              }
              if (!leaseReleased) {
                return;
              }
              const { data: wfErrRows } = await supabase
                .from("workflow_run_error")
                .select("name, data")
                .eq("submission_id", submissionId)
                .order("created_at", { ascending: false })
                .limit(10);
              const wfErr = (wfErrRows ?? []).find((row) => !isNonBlockingWorkflowWarning(row));
              if (effectCancelled) return;
              const currentPending = pendingActivationsRef.current.get(sha);
              if (!currentPending || currentPending.observedSubmissionId !== submissionId) {
                return;
              }
              clearPending(sha);
              invalidateRef.current({ resource: "submissions", invalidates: ["list"] });
              void refetchCheckRunsRef.current();
              toaster.error({
                title: "Submission ingestion failed",
                description:
                  wfErr?.name ??
                  `File ingestion for ${sha.slice(0, 7)} failed before completion. Use "Re-run and activate" to retry.`
              });
            } catch {
              if (effectCancelled || !leaseReleased) return;
              const currentPending = pendingActivationsRef.current.get(sha);
              if (!currentPending || currentPending.observedSubmissionId !== submissionId) {
                return;
              }
              clearPending(sha);
              invalidateRef.current({ resource: "submissions", invalidates: ["list"] });
              void refetchCheckRunsRef.current();
              toaster.error({
                title: "Submission ingestion failed",
                description: `File ingestion for ${sha.slice(0, 7)} failed before completion. Use "Re-run and activate" to retry.`
              });
            }
          })();
          return;
        }
        if (data.ingestion_pending) {
          // Wait for the completion UPDATE that clears ingestion_pending before activating;
          // submission_set_active rejects incomplete submissions.
          return;
        }
        clearPending(sha);
        // Treat the server's completion decision (data.is_active) as authoritative: deferred
        // submissions auto-activate on completion unless a manual selection or newer submission
        // superseded them while downloading. Never override an explicit manual selection.
        if (data.is_active) {
          toaster.success({
            title: "Submission created and activated",
            description: `Activated submission for ${sha.slice(0, 7)}.`
          });
        } else {
          toaster.info({
            title: "Submission created",
            description: `Submission for ${sha.slice(0, 7)} finished syncing, but another submission is active. Activate it manually if needed.`
          });
        }
      }
    );
    return () => {
      effectCancelled = true;
      unsubscribe();
    };
  }, [courseController, repositoryId, assignmentId, clearPending]);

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
      const baselineMaxSubmissionId = (submissionsQuery.data?.data ?? []).reduce((maxId, sub) => {
        if (sub.sha === sha && typeof sub.id === "number" && sub.id > maxId) {
          return sub.id;
        }
        return maxId;
      }, 0);
      // Register pending activation BEFORE dispatching triggerWorkflow so a fast workflow that
      // broadcasts its submission insert/completion before triggerWorkflow resolves is never missed.
      const timeoutId = window.setTimeout(() => {
        clearPending(sha);
        toaster.error({
          title: "Submission did not appear",
          description: `Grading was triggered for ${sha.slice(0, 7)} but no submission arrived within ${PENDING_ACTIVATION_TIMEOUT_MS / 60_000} minutes. Activate manually once it appears.`
        });
      }, PENDING_ACTIVATION_TIMEOUT_MS);
      const pendingEntry = { timeoutId, baselineMaxSubmissionId, observedSubmissionId: null };
      const priorSync = pendingActivationsRef.current.get(sha);
      if (priorSync !== undefined) clearTimeout(priorSync.timeoutId);
      pendingActivationsRef.current.set(sha, pendingEntry);
      setPendingActivations((current) => {
        const next = new Map(current);
        next.set(sha, pendingEntry);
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
    [errorRole, checkRunsQuery, clearPending, courseId, repositoryFullName, submissionsQuery.data]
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
              const isFailedPending = submission
                ? isFailedOrStalePendingSubmission(submission, entry, nowMs, releasedFailedSubmissionIds)
                : false;
              const isNewerPendingFailed = newerPendingAttempt
                ? isFailedOrStalePendingSubmission(newerPendingAttempt, entry, nowMs, releasedFailedSubmissionIds)
                : false;
              const isRejectedPushDirect = submission ? isRejectedPushDirectSubmission(submission) : false;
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
                      {submission && !submission.is_not_graded && submission.ingestion_pending && !isFailedPending && (
                        <Text fontSize="xs" color="fg.muted">
                          {submission.is_active ? "Active (syncing files…)" : "Syncing files…"}
                        </Text>
                      )}
                      {submission && !submission.is_not_graded && submission.ingestion_pending && isFailedPending && (
                        <Flex direction="column" gap={1} align="flex-start">
                          <Badge colorPalette="red" size="xs">
                            {submission.is_active ? "Active (ingestion failed)" : "Ingestion failed"}
                          </Badge>
                          {canActivateSubmissions &&
                          assignment.has_autograder !== false &&
                          !(submission.submitted_via === "git" && (submission.run_number ?? 0) === 0) &&
                          submission.submitted_via !== "pr" &&
                          submission.submitted_via !== "upload" ? (
                            <PopConfirm
                              triggerLabel={`Re-run and activate ${entry.sha.slice(0, 7)}`}
                              confirmHeader="Re-run grading and activate"
                              confirmText="The previous ingestion for this commit did not complete. Trigger a new grading workflow so a complete submission can be created and activated?"
                              onConfirm={() => onCreateAndActivate(entry.sha)}
                              trigger={
                                <Button size="xs" colorPalette="blue" variant="outline" loading={isBusy || isPending}>
                                  <Icon as={FaPlay} />
                                  {isPending ? "Waiting for workflow…" : "Re-run and activate"}
                                </Button>
                              }
                            />
                          ) : (
                            <Text fontSize="xs" color="fg.muted">
                              Re-push or redeliver the repository webhook to retry file ingestion.
                            </Text>
                          )}
                        </Flex>
                      )}
                      {submission && submission.is_active && !submission.ingestion_pending && (
                        <Text fontSize="xs" color="fg.muted">
                          Currently active
                        </Text>
                      )}
                      {canActivateSubmissions &&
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
                      {submission && isRejectedPushDirect && !submission.is_active && !submission.ingestion_pending && (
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
                        <Flex direction="column" gap={1} align="flex-start">
                          <Badge colorPalette="red" size="xs">
                            Latest rerun #{newerPendingAttempt.ordinal ?? newerPendingAttempt.id} ingestion failed
                          </Badge>
                          {canActivateSubmissions &&
                          assignment.has_autograder !== false &&
                          !(
                            newerPendingAttempt.submitted_via === "git" && (newerPendingAttempt.run_number ?? 0) === 0
                          ) &&
                          newerPendingAttempt.submitted_via !== "pr" &&
                          newerPendingAttempt.submitted_via !== "upload" ? (
                            <PopConfirm
                              triggerLabel={`Re-run and activate ${entry.sha.slice(0, 7)}`}
                              confirmHeader="Re-run grading and activate"
                              confirmText="The latest ingestion attempt for this commit did not complete. Trigger a new grading workflow so a complete submission can be created and activated?"
                              onConfirm={() => onCreateAndActivate(entry.sha)}
                              trigger={
                                <Button size="xs" colorPalette="blue" variant="outline" loading={isBusy || isPending}>
                                  <Icon as={FaPlay} />
                                  {isPending ? "Waiting for workflow…" : "Re-run and activate"}
                                </Button>
                              }
                            />
                          ) : (
                            <Text fontSize="xs" color="fg.muted">
                              Re-push or redeliver the repository webhook to retry file ingestion.
                            </Text>
                          )}
                        </Flex>
                      )}
                      {canActivateSubmissions && !submission && (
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
