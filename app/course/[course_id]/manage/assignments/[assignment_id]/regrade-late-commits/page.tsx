"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import Link from "@/components/ui/link";
import { toaster, Toaster } from "@/components/ui/toaster";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { useIsInstructor } from "@/hooks/useClassProfiles";
import { useStaffErrorRole } from "@/hooks/useStaffErrorRole";
import { getUserFacingErrorMessage } from "@/lib/studentFacingErrorMessages";
import {
  applyDeadlineRegrade,
  cancelRegradePreview,
  DeadlineRegradeBatch,
  DeadlineRegradeCandidate,
  describeReplacedGrade,
  dismissDeadlineRegradeBatch,
  fetchOpenRegradeBatch,
  fetchRegradeBatchById,
  fetchRegradeCandidates,
  fetchRegradeComparisons,
  isReviewReplacedError,
  lostPreview,
  previewProgress,
  REVIEW_REPLACED_MESSAGE,
  RegradeComparison,
  skipDeadlineRegrade,
  stageAll,
  stageCandidate
} from "@/lib/deadlineRegrade";
import { useTimeZone } from "@/lib/TimeZoneProvider";
import { createClient } from "@/utils/supabase/client";
import { Badge, Box, Button, Code, Dialog, Heading, HStack, Spinner, Table, Text, VStack } from "@chakra-ui/react";
import { formatInTimeZone } from "date-fns-tz";
import { useParams, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type Busy = Record<number, "staging" | "applying" | "skipping" | "cancelling" | undefined>;

// While a preview is queued or running, poll for its result. Otherwise poll
// slowly, so an open page notices when a newer deadline change replaces this
// review.
const GRADING_POLL_MS = 5000;
const IDLE_POLL_MS = 30000;

/** A preview run is queued or running for this candidate, including a retry of one already graded. */
function isActivelyGrading(c: DeadlineRegradeCandidate): boolean {
  return previewProgress(c) !== "idle";
}

/** What the Promote confirmation is about: hand grading it replaces, a lower score, or both. */
type PromoteConfirmation = { candidate: DeadlineRegradeCandidate; comparison: RegradeComparison };

const LOST_PREVIEW_TEXT = { timed_out: "timed out", never_started: "never started" } as const;

/** A failed row action's toast text: the replaced-review explanation when that is why it failed. */
function rowErrorText(e: unknown, message: string): string {
  return isReviewReplacedError(e instanceof Error ? e.message : "") || isReviewReplacedError(message)
    ? REVIEW_REPLACED_MESSAGE
    : message;
}

function scoreText(s: number | null): string {
  return s === null || s === undefined ? "—" : `${s}`;
}

function DeltaBadge({ current, next }: { current: number | null; next: number | null }) {
  if (current === null || current === undefined || next === null || next === undefined) {
    return <Badge colorPalette="gray">n/a</Badge>;
  }
  const delta = next - current;
  if (delta > 0) return <Badge colorPalette="green">+{delta}</Badge>;
  if (delta < 0) return <Badge colorPalette="red">{delta}</Badge>;
  return <Badge colorPalette="gray">0</Badge>;
}

const ARCHIVED_GROUP_TEXT = "Archived groups' submissions are frozen";
const UNVERIFIED_GROUP_TEXT = "Could not check whether this group is archived. The page tries again shortly.";

export default function RegradeLateCommitsPage() {
  const { course_id, assignment_id } = useParams();
  const isInstructor = useIsInstructor();
  const errorRole = useStaffErrorRole();
  const searchParams = useSearchParams();
  const supabase = useMemo(() => createClient(), []);
  const { timeZone } = useTimeZone();

  const [batch, setBatch] = useState<DeadlineRegradeBatch | null>(null);
  // The open review that replaced this one, when it was superseded.
  const [replacement, setReplacement] = useState<DeadlineRegradeBatch | null>(null);
  const [candidates, setCandidates] = useState<DeadlineRegradeCandidate[]>([]);
  const [comparisons, setComparisons] = useState<Map<number, RegradeComparison>>(new Map());
  const [names, setNames] = useState<Record<string, string>>({});
  const [archivedGroupIds, setArchivedGroupIds] = useState<Set<number>>(new Set());
  // False until a check for archived groups succeeds. Until then no group can be graded or promoted.
  const [archivedStatusLoaded, setArchivedStatusLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>({});
  const [confirmPromote, setConfirmPromote] = useState<PromoteConfirmation | null>(null);
  const [stagingAll, setStagingAll] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Each refresh takes a number; only the latest one may write state, so a poll
  // that started before an action's own refresh cannot restore older rows.
  const refreshSeq = useRef(0);

  const batchParam = searchParams.get("batch");

  const formatTime = useCallback(
    (iso: string | null | undefined) => (iso ? formatInTimeZone(new Date(iso), timeZone, "MMM d, h:mm a zzz") : "—"),
    [timeZone]
  );

  // A group can be archived while the page is open, so every refresh reads this. Names need only one read.
  const loadArchivedGroupIds = useCallback(
    async (rows: DeadlineRegradeCandidate[], isCurrent: () => boolean) => {
      const groupIds = Array.from(new Set(rows.map((r) => r.assignment_group_id).filter(Boolean))) as number[];
      const archived = new Set<number>();
      const CHUNK = 200;
      for (let i = 0; i < groupIds.length; i += CHUNK) {
        const { data, error } = await supabase
          .from("assignment_groups")
          .select("id")
          .in("id", groupIds.slice(i, i + CHUNK))
          .not("archived_at", "is", null);
        // Keep what the last refresh found. The database refuses to promote for an archived group anyway.
        if (error) return;
        data.forEach((g) => archived.add(g.id));
      }
      if (!isCurrent()) return;
      setArchivedGroupIds(archived);
      setArchivedStatusLoaded(true);
    },
    [supabase]
  );

  const loadNames = useCallback(
    async (rows: DeadlineRegradeCandidate[], isCurrent: () => boolean) => {
      const profileIds = Array.from(new Set(rows.map((r) => r.profile_id).filter(Boolean))) as string[];
      const groupIds = Array.from(new Set(rows.map((r) => r.assignment_group_id).filter(Boolean))) as number[];
      const map: Record<string, string> = {};
      const CHUNK = 200;
      for (let i = 0; i < profileIds.length; i += CHUNK) {
        const { data } = await supabase
          .from("profiles")
          .select("id, name")
          .in("id", profileIds.slice(i, i + CHUNK));
        (data ?? []).forEach((p) => {
          if (p.id) map[`p:${p.id}`] = p.name ?? p.id;
        });
      }
      for (let i = 0; i < groupIds.length; i += CHUNK) {
        const { data } = await supabase
          .from("assignment_groups")
          .select("id, name")
          .in("id", groupIds.slice(i, i + CHUNK));
        (data ?? []).forEach((g) => {
          map[`g:${g.id}`] = g.name ?? `Group ${g.id}`;
        });
      }
      if (isCurrent()) setNames(map);
    },
    [supabase]
  );

  const refresh = useCallback(
    async (b: DeadlineRegradeBatch | null, opts: { names?: boolean } = {}) => {
      if (!b) return;
      const seq = ++refreshSeq.current;
      const isCurrent = () => seq === refreshSeq.current;
      // Re-read the batch too: a deadline change elsewhere supersedes it, and
      // its actions then fail or land on the newer review.
      const [latest, rows, cmp] = await Promise.all([
        fetchRegradeBatchById(supabase, b.id),
        fetchRegradeCandidates(supabase, b.id),
        fetchRegradeComparisons(supabase, b.id)
      ]);
      if (!isCurrent()) return;
      if (latest && latest.status !== b.status) {
        setBatch(latest);
        if (latest.status === "superseded") {
          const open = await fetchOpenRegradeBatch(supabase, latest.assignment_id);
          if (isCurrent()) setReplacement(open && open.id !== latest.id ? open : null);
        }
      }
      setCandidates(rows);
      setComparisons(cmp);
      await Promise.all([
        loadArchivedGroupIds(rows, isCurrent),
        opts.names !== false ? loadNames(rows, isCurrent) : undefined
      ]);
    },
    [supabase, loadArchivedGroupIds, loadNames]
  );

  // Initial load: resolve the batch (from ?batch= or the latest open batch).
  useEffect(() => {
    if (!isInstructor) {
      setBatch(null);
      setCandidates([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      setReplacement(null);
      setArchivedStatusLoaded(false);
      try {
        let b: DeadlineRegradeBatch | null = null;
        if (batchParam) {
          b = await fetchRegradeBatchById(supabase, Number(batchParam));
          // A batch id from another assignment must not render under this route.
          if (b && b.assignment_id !== Number(assignment_id)) {
            b = null;
          }
        } else {
          b = await fetchOpenRegradeBatch(supabase, Number(assignment_id));
        }
        if (cancelled) return;
        setBatch(b);
        if (b?.status === "superseded") {
          const open = await fetchOpenRegradeBatch(supabase, b.assignment_id);
          if (!cancelled) setReplacement(open && open.id !== b.id ? open : null);
        }
        await refresh(b);
      } catch (e) {
        if (!cancelled) setError(getUserFacingErrorMessage(e, { role: errorRole }));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [supabase, assignment_id, batchParam, refresh, isInstructor, errorRole]);

  // Poll: quickly while a preview is queued or running, slowly while the
  // review is open (to notice a superseding change), not at all once closed.
  const anyInFlight = candidates.some(isActivelyGrading);
  const pollMs = batch?.status !== "open" ? null : anyInFlight ? GRADING_POLL_MS : IDLE_POLL_MS;
  useEffect(() => {
    if (pollMs === null || stagingAll) return;
    pollRef.current = setInterval(() => {
      void refresh(batch, { names: false }).catch(() => undefined);
    }, pollMs);
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [pollMs, batch, refresh, stagingAll]);

  const isArchived = useCallback(
    (c: DeadlineRegradeCandidate) => c.assignment_group_id !== null && archivedGroupIds.has(c.assignment_group_id),
    [archivedGroupIds]
  );

  /** Why the commit can't be graded or promoted, or undefined when it can. */
  const frozenReason = useCallback(
    (c: DeadlineRegradeCandidate) => {
      if (isArchived(c)) return ARCHIVED_GROUP_TEXT;
      return c.assignment_group_id !== null && !archivedStatusLoaded ? UNVERIFIED_GROUP_TEXT : undefined;
    },
    [isArchived, archivedStatusLoaded]
  );

  // The group can be archived while the confirmation is open.
  useEffect(() => {
    if (!confirmPromote || !isArchived(confirmPromote.candidate)) return;
    setConfirmPromote(null);
    toaster.create({ title: "Nothing was promoted", description: `${ARCHIVED_GROUP_TEXT}.`, type: "warning" });
  }, [confirmPromote, isArchived]);

  // An archived group's commits stay in the batch as history, so it is named, not hidden.
  const nameFor = useCallback(
    (c: DeadlineRegradeCandidate) =>
      c.assignment_group_id
        ? `${names[`g:${c.assignment_group_id}`] ?? `Group ${c.assignment_group_id}`}${isArchived(c) ? " (archived)" : ""}`
        : (names[`p:${c.profile_id}`] ?? c.profile_id ?? "Unknown"),
    [names, isArchived]
  );

  const setRowBusy = (id: number, state: Busy[number]) => setBusy((prev) => ({ ...prev, [id]: state }));

  const handleStage = useCallback(
    async (c: DeadlineRegradeCandidate) => {
      setRowBusy(c.id, "staging");
      try {
        try {
          await stageCandidate(supabase, c);
          toaster.create({
            title: "Grading started",
            description: `Grading ${c.sha.slice(0, 7)} for ${nameFor(c)}`,
            type: "info"
          });
        } catch (e) {
          toaster.error({
            title: "Could not start grading",
            description: rowErrorText(e, getUserFacingErrorMessage(e, { role: errorRole }))
          });
        }
        // Reload whatever happened. After a failure the dispatch may still have
        // gone out (a later step failed, or the response was lost) with the
        // candidate reserved as grading, so reload rather than trusting the
        // local row: that restarts polling and keeps Finish disabled while the
        // preview is outstanding. A failed reload is not a failed start; the
        // next poll loads the row again.
        await refresh(batch, { names: false }).catch(() => undefined);
      } finally {
        setRowBusy(c.id, undefined);
      }
    },
    [supabase, batch, refresh, nameFor, errorRole]
  );

  const doApply = useCallback(
    async (c: DeadlineRegradeCandidate, comparison: RegradeComparison, acknowledgeHandGrading: boolean) => {
      setRowBusy(c.id, "applying");
      try {
        try {
          const res = await applyDeadlineRegrade(supabase, c.id, comparison, { acknowledgeHandGrading });
          if (res.status === "active_changed") {
            toaster.create({
              title: "Scores changed since this page loaded",
              description: `${nameFor(c)}'s active submission or preview changed (now ${scoreText(res.old_score ?? null)} → ${scoreText(res.new_score ?? null)}). Nothing was promoted. Review the updated comparison and promote again if you still want this commit.`,
              type: "warning"
            });
          } else if (res.status === "newer_submission") {
            toaster.create({
              title: "A newer submission is active",
              description: `${nameFor(c)} pushed the active submission at ${formatTime(res.current_pushed_at)}, after this commit (${formatTime(res.candidate_pushed_at)}). Nothing was promoted.`,
              type: "warning"
            });
          } else if (res.status === "needs_acknowledgement") {
            // The active submission was graded after this page loaded. Ask with the fresh numbers.
            const fresh = (await fetchRegradeComparisons(supabase, c.batch_id)).get(c.id);
            if (fresh) setConfirmPromote({ candidate: c, comparison: fresh });
          } else if (res.status === "applied") {
            const notified =
              res.notified === 0
                ? "No enrolled student was notified."
                : `${res.notified} ${res.notified === 1 ? "student was" : "students were"} notified.`;
            toaster.create({
              title: "Promoted",
              description: `${nameFor(c)}: ${scoreText(res.old_score ?? null)} → ${scoreText(res.new_score ?? null)}. ${notified}`,
              type: "success"
            });
          }
        } catch (e) {
          toaster.error({
            title: "Could not promote",
            description: getUserFacingErrorMessage(e, { role: errorRole })
          });
        }
        // Reload whatever happened. A failed reload is not a failed promotion;
        // the next poll loads the rows again.
        await refresh(batch, { names: false }).catch(() => undefined);
      } finally {
        setRowBusy(c.id, undefined);
      }
    },
    [supabase, batch, refresh, nameFor, errorRole, formatTime]
  );

  const handleApply = useCallback(
    async (c: DeadlineRegradeCandidate) => {
      const comparison = comparisons.get(c.id);
      if (!comparison) return;
      // Replacing hand grading or a released grade, or a lower score, needs an
      // explicit per-row confirmation. The database enforces the first.
      const lowers =
        comparison.current_score !== null &&
        comparison.staged_score !== null &&
        comparison.staged_score < comparison.current_score;
      if (comparison.needs_acknowledgement || lowers) {
        setConfirmPromote({ candidate: c, comparison });
        return;
      }
      await doApply(c, comparison, false);
    },
    [comparisons, doApply]
  );

  const handleSkip = useCallback(
    async (c: DeadlineRegradeCandidate) => {
      setRowBusy(c.id, "skipping");
      try {
        try {
          await skipDeadlineRegrade(supabase, c.id);
        } catch (e) {
          toaster.error({ title: "Could not skip", description: getUserFacingErrorMessage(e, { role: errorRole }) });
        }
        // A failed reload is not a failed skip; the next poll loads the rows again.
        await refresh(batch, { names: false }).catch(() => undefined);
      } finally {
        setRowBusy(c.id, undefined);
      }
    },
    [supabase, batch, refresh, errorRole]
  );

  // A preview whose run never started (an ambiguous dispatch error kept its reservation) would hold
  // the row for up to a day; cancelling frees it, and the database ignores a run that starts later.
  const handleCancelPreview = useCallback(
    async (c: DeadlineRegradeCandidate) => {
      setRowBusy(c.id, "cancelling");
      try {
        try {
          const res = await cancelRegradePreview(supabase, c);
          if (res.status === "cancelled") {
            toaster.create({
              title: "Preview cancelled",
              description: `${nameFor(c)}: grade the commit again to start a new preview.`,
              type: "info"
            });
          } else if (res.status === "started") {
            toaster.create({
              title: "The preview is already running",
              description: `${nameFor(c)}'s preview run has started. It finishes, or times out after 30 minutes.`,
              type: "warning"
            });
          }
        } catch (e) {
          toaster.error({
            title: "Could not cancel the preview",
            description: rowErrorText(e, getUserFacingErrorMessage(e, { role: errorRole }))
          });
        }
        // Reload whatever happened (cancelled, already started, or the review replaced). A failed
        // reload is not a failed cancel; the next poll loads the row again.
        await refresh(batch, { names: false }).catch(() => undefined);
      } finally {
        setRowBusy(c.id, undefined);
      }
    },
    [supabase, batch, refresh, nameFor, errorRole]
  );

  const handleStageAll = useCallback(async () => {
    const pending = candidates.filter(
      (c) => c.decision === "pending" && c.staged_status !== "graded" && !isActivelyGrading(c) && !frozenReason(c)
    );
    setStagingAll(true);
    try {
      // One at a time; the edge function also queues each preview's GitHub
      // requests behind the organization's content-creation limit.
      const summary = await stageAll(
        pending,
        async (c) => {
          setRowBusy(c.id, "staging");
          try {
            await stageCandidate(supabase, c);
          } finally {
            setRowBusy(c.id, undefined);
          }
        },
        (e) => getUserFacingErrorMessage(e, { role: errorRole })
      );
      const parts = [`Started ${summary.started.length} of ${pending.length}.`];
      if (summary.failed.length > 0) {
        const examples = summary.failed
          .slice(0, 3)
          .map((f) => `${nameFor(f.item)}: ${f.message}`)
          .join("; ");
        parts.push(`${summary.failed.length} could not start (${examples}${summary.failed.length > 3 ? "; …" : ""}).`);
      }
      if (summary.reviewReplaced) {
        parts.push(`Stopped with ${summary.notAttempted.length} not tried. ${summary.stoppedBecause}`);
      } else if (summary.stoppedBecause) {
        parts.push(
          `Stopped with ${summary.notAttempted.length} not tried, because this error would repeat for every row: ${summary.stoppedBecause}`
        );
      }
      toaster.create({
        title: summary.reviewReplaced
          ? "Grading stopped"
          : summary.failed.length === 0
            ? "Grading started"
            : "Some previews did not start",
        description: parts.join(" "),
        type: summary.failed.length === 0 && !summary.reviewReplaced ? "info" : "warning"
      });
    } finally {
      setStagingAll(false);
      // A failed request may still have reserved its candidate, so reload once.
      await refresh(batch, { names: false }).catch(() => undefined);
    }
  }, [candidates, frozenReason, supabase, errorRole, nameFor, refresh, batch]);

  const handleFinish = useCallback(
    async (status: "dismissed" | "applied") => {
      if (!batch) return;
      try {
        await dismissDeadlineRegradeBatch(supabase, batch.id, status);
        toaster.create({ title: status === "applied" ? "Review completed" : "Dismissed", type: "info" });
        setBatch({ ...batch, status });
      } catch (e) {
        toaster.error({
          title: "Could not close batch",
          description: getUserFacingErrorMessage(e, { role: errorRole })
        });
        await refresh(batch, { names: false }).catch(() => undefined);
      }
    },
    [supabase, batch, errorRole, refresh]
  );

  const submissionsBase = `/course/${course_id}/assignments/${assignment_id}/submissions`;

  if (!isInstructor) {
    return (
      <Box p={6}>
        <Heading size="md" mb={2}>
          Re-grade late commits
        </Heading>
        <Text color="fg.muted">Only instructors can review and promote late commits after a deadline extension.</Text>
      </Box>
    );
  }

  if (loading) {
    return (
      <Box p={6}>
        <Spinner /> <Text as="span">Loading late commits…</Text>
      </Box>
    );
  }

  if (error) {
    return (
      <Box p={6}>
        <Text color="fg.error">{error}</Text>
      </Box>
    );
  }

  if (!batch) {
    return (
      <Box p={6}>
        <Heading size="md" mb={2}>
          Re-grade late commits
        </Heading>
        <Text color="fg.muted">
          There is no open review for this assignment. Extend the deadline in the assignment editor, or grant a due date
          exception, to start one.
        </Text>
      </Box>
    );
  }

  const pendingCount = candidates.filter((c) => c.decision === "pending").length;
  // Closing the batch stops the backfill trigger from attaching results, so a
  // preview that finishes afterwards could never be promoted. That includes a
  // request still on its way: the candidate is not in flight until the edge
  // function reserves it.
  const anyGrading = anyInFlight || stagingAll || Object.values(busy).some((b) => b === "staging");
  const confirming = confirmPromote?.comparison;
  const confirmingLowers =
    !!confirming &&
    confirming.current_score !== null &&
    confirming.staged_score !== null &&
    confirming.staged_score < confirming.current_score;

  return (
    <VStack align="stretch" gap={4} p={4}>
      <Toaster />
      <Box>
        <Heading size="md">Re-grade late commits after deadline extension</Heading>
        <Text fontSize="sm" color="fg.muted">
          {batch.old_due_date !== batch.new_due_date && (
            <>
              Class deadline moved from <TimeZoneAwareDate date={batch.old_due_date} /> to{" "}
              <TimeZoneAwareDate date={batch.new_due_date} />.{" "}
            </>
          )}
          {candidates.length} student
          {candidates.length === 1 ? "" : "s"}/group(s) pushed a commit after their old deadline and before their
          extended one. Grading a commit creates a preview score; nothing changes a real grade until you press{" "}
          <b>Promote</b>. Scores are grade totals, hand grading included.
        </Text>
      </Box>

      {batch.status === "superseded" && (
        <Box role="status" borderWidth="1px" borderColor="border.warning" bg="bg.warning" p={3} borderRadius="md">
          <Text fontSize="sm">
            A later deadline change replaced this review, and its commits moved to the new one. Nothing can be graded or
            promoted here.{" "}
            {replacement ? (
              <Link
                href={`/course/${course_id}/manage/assignments/${assignment_id}/regrade-late-commits?batch=${replacement.id}`}
              >
                Open the current review
              </Link>
            ) : (
              "No newer review is open."
            )}
          </Text>
        </Box>
      )}

      <HStack>
        <Button
          size="sm"
          variant="subtle"
          onClick={handleStageAll}
          disabled={batch.status !== "open" || stagingAll}
          loading={stagingAll}
        >
          Grade all ungraded
        </Button>
        <Button
          size="sm"
          variant="outline"
          colorPalette="green"
          onClick={() => handleFinish("applied")}
          disabled={batch.status !== "open" || anyGrading}
          title={anyGrading ? "Wait for preview grading to finish" : undefined}
        >
          Finish review
        </Button>
        <Button size="sm" variant="ghost" onClick={() => handleFinish("dismissed")} disabled={batch.status !== "open"}>
          Dismiss
        </Button>
        {batch.status !== "open" && <Badge colorPalette="gray">{batch.status}</Badge>}
        <Text fontSize="sm" color="fg.muted">
          {pendingCount} pending
        </Text>
      </HStack>

      <Table.Root size="sm" variant="outline">
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeader>Student / Group</Table.ColumnHeader>
            <Table.ColumnHeader>Candidate commit</Table.ColumnHeader>
            <Table.ColumnHeader>Pushed</Table.ColumnHeader>
            <Table.ColumnHeader>Current grade</Table.ColumnHeader>
            <Table.ColumnHeader>New score</Table.ColumnHeader>
            <Table.ColumnHeader>Δ</Table.ColumnHeader>
            <Table.ColumnHeader>Actions</Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {candidates.map((c) => {
            const cmp = comparisons.get(c.id);
            const rowBusy = busy[c.id];
            const isApplied = c.decision === "applied";
            const isSkipped = c.decision === "skipped";
            const progress = previewProgress(c);
            const grading = progress !== "idle";
            const lost = lostPreview(c);
            const stagedId = cmp?.staged_submission_id ?? c.staged_submission_id;
            const graded = c.staged_status === "graded" && stagedId !== null;
            const failed = c.staged_status === "error" && !grading;
            const currentId = isApplied ? c.current_submission_id : (cmp?.current_submission_id ?? null);
            const currentScore = isApplied ? c.current_score : (cmp?.current_score ?? null);
            const newScore = cmp?.staged_score ?? c.staged_score;
            const newer = !isApplied && !!cmp?.newer_than_candidate;
            const frozen = frozenReason(c);
            return (
              <Table.Row key={c.id} opacity={isSkipped ? 0.5 : 1}>
                <Table.Cell>{nameFor(c)}</Table.Cell>
                <Table.Cell>
                  <VStack align="start" gap={0}>
                    <Code fontSize="xs">{c.sha.slice(0, 7)}</Code>
                    <ReportBlock>
                      <Text fontSize="xs" color="fg.muted" lineClamp={1} maxW="260px">
                        {c.commit_message ?? ""}
                      </Text>
                    </ReportBlock>
                  </VStack>
                </Table.Cell>
                <Table.Cell>
                  {/* The window is judged on push time; the commit's own timestamp can predate the old deadline. */}
                  {(c.pushed_at ?? c.commit_date) ? <TimeZoneAwareDate date={(c.pushed_at ?? c.commit_date)!} /> : "—"}
                </Table.Cell>
                <Table.Cell>
                  {currentId ? (
                    <VStack align="start" gap={0}>
                      <ReportBlock>
                        <Link href={`${submissionsBase}/${currentId}/files`}>{scoreText(currentScore)}</Link>
                      </ReportBlock>
                      {!isApplied && cmp && (
                        <ReportBlock>
                          <Text fontSize="xs" color="fg.muted">
                            {cmp.current_released ? "released" : cmp.current_completed ? "completed" : "not released"}
                            {Number(cmp.current_hand_points ?? 0) !== 0
                              ? `, ${cmp.current_hand_points} hand-graded`
                              : ""}
                            {cmp.current_pushed_at ? `, pushed ${formatTime(cmp.current_pushed_at)}` : ""}
                          </Text>
                        </ReportBlock>
                      )}
                      {newer && (
                        <Badge colorPalette="orange" size="sm">
                          newer than this commit
                        </Badge>
                      )}
                    </VStack>
                  ) : (
                    <Text color="fg.muted">no submission</Text>
                  )}
                </Table.Cell>
                <Table.Cell>
                  {grading && !graded ? (
                    <HStack gap={1}>
                      <Spinner size="xs" />
                      <Text fontSize="xs" color="fg.muted">
                        {progress === "queued" ? "waiting for a runner…" : "grading…"}
                      </Text>
                    </HStack>
                  ) : failed ? (
                    <VStack align="start" gap={0}>
                      <Text fontSize="xs" color="fg.error">
                        grading failed
                      </Text>
                      {c.staged_error && (
                        <ReportBlock>
                          <Text fontSize="xs" color="fg.muted" maxW="260px">
                            {c.staged_error}
                          </Text>
                        </ReportBlock>
                      )}
                      {c.staged_run_url && (
                        <Link href={c.staged_run_url} target="_blank" rel="noopener noreferrer" fontSize="xs">
                          Open the workflow run
                        </Link>
                      )}
                    </VStack>
                  ) : graded ? (
                    <VStack align="start" gap={0}>
                      <ReportBlock>
                        <Link href={`${submissionsBase}/${stagedId}/files`}>{scoreText(newScore)}</Link>
                      </ReportBlock>
                      {/* A retry of a graded preview was lost; the earlier result above is still the one Promote uses. */}
                      {lost && (
                        <Text fontSize="xs" color="fg.muted">
                          grading again {LOST_PREVIEW_TEXT[lost]}
                        </Text>
                      )}
                      {/* A retry of a graded preview failed; the earlier result above is still the one Promote uses. */}
                      {c.staged_error && !grading && (
                        <>
                          <Text fontSize="xs" color="fg.error">
                            grading again failed
                          </Text>
                          <ReportBlock>
                            <Text fontSize="xs" color="fg.muted" maxW="260px">
                              {c.staged_error}
                            </Text>
                          </ReportBlock>
                          {c.staged_run_url && (
                            <Link href={c.staged_run_url} target="_blank" rel="noopener noreferrer" fontSize="xs">
                              Open the workflow run
                            </Link>
                          )}
                        </>
                      )}
                    </VStack>
                  ) : lost ? (
                    <VStack align="start" gap={0}>
                      <Text color="fg.muted">—</Text>
                      <Text fontSize="xs" color="fg.muted">
                        preview run {LOST_PREVIEW_TEXT[lost]}
                      </Text>
                    </VStack>
                  ) : (
                    <Text color="fg.muted">—</Text>
                  )}
                </Table.Cell>
                <Table.Cell>
                  {graded ? (
                    <ReportBlock>
                      <DeltaBadge current={currentScore} next={newScore} />
                    </ReportBlock>
                  ) : null}
                </Table.Cell>
                <Table.Cell>
                  {isApplied ? (
                    <Badge colorPalette="green">promoted</Badge>
                  ) : isSkipped ? (
                    <Badge colorPalette="gray">skipped</Badge>
                  ) : batch.status !== "open" ? (
                    <Text fontSize="xs" color="fg.muted">
                      closed
                    </Text>
                  ) : (
                    <HStack gap={2}>
                      {!graded && (
                        <Button
                          size="xs"
                          variant="subtle"
                          loading={rowBusy === "staging" || grading}
                          disabled={stagingAll || !!frozen}
                          title={frozen}
                          onClick={() => handleStage(c)}
                        >
                          {c.staged_status === "none" ? "Grade" : "Retry grading"}
                        </Button>
                      )}
                      {progress === "queued" && (
                        <Button
                          size="xs"
                          variant="ghost"
                          loading={rowBusy === "cancelling"}
                          disabled={stagingAll}
                          title="Stop waiting for this preview's run. A run that starts later is ignored."
                          onClick={() => handleCancelPreview(c)}
                        >
                          Cancel preview
                        </Button>
                      )}
                      {graded && (
                        <Button
                          size="xs"
                          colorPalette="green"
                          loading={rowBusy === "applying"}
                          // A retry is running; its result will replace this one.
                          // A newer push or archived group is never replaced (the database refuses too).
                          disabled={grading || newer || !cmp || !!frozen}
                          title={frozen ?? (newer ? "The active submission was pushed after this commit" : undefined)}
                          onClick={() => handleApply(c)}
                        >
                          Promote
                        </Button>
                      )}
                      <Button size="xs" variant="ghost" loading={rowBusy === "skipping"} onClick={() => handleSkip(c)}>
                        Skip
                      </Button>
                    </HStack>
                  )}
                </Table.Cell>
              </Table.Row>
            );
          })}
          {candidates.length === 0 && (
            <Table.Row>
              <Table.Cell colSpan={7}>
                <Text color="fg.muted" p={2}>
                  No students pushed a commit between the old and new deadline.
                </Text>
              </Table.Cell>
            </Table.Row>
          )}
        </Table.Body>
      </Table.Root>

      {/* Promote confirmation: replaced hand grading or release, or a lower score */}
      <Dialog.Root open={confirmPromote !== null} onOpenChange={(d) => !d.open && setConfirmPromote(null)}>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>
                {confirming?.needs_acknowledgement ? "Replace this grade?" : "Promote a lower score?"}
              </Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              {confirmPromote && confirming && (
                <ReportBlock>
                  <VStack align="stretch" gap={2}>
                    <Text>
                      <b>{nameFor(confirmPromote.candidate)}</b>: {describeReplacedGrade(confirming)}.
                    </Text>
                    {confirming.needs_acknowledgement && (
                      <Text>
                        Promoting makes this commit the graded submission. Its grading review starts empty and
                        unreleased. The hand grading, comments and adjustments stay on the old submission and are not
                        copied over.
                      </Text>
                    )}
                    {confirmingLowers && <Text>The score goes down.</Text>}
                    <Text>The student will be notified. Continue?</Text>
                  </VStack>
                </ReportBlock>
              )}
            </Dialog.Body>
            <Dialog.Footer>
              <Button variant="ghost" onClick={() => setConfirmPromote(null)}>
                Cancel
              </Button>
              <Button
                colorPalette="red"
                onClick={async () => {
                  const pending = confirmPromote;
                  setConfirmPromote(null);
                  if (pending)
                    await doApply(pending.candidate, pending.comparison, !!pending.comparison.needs_acknowledgement);
                }}
              >
                {confirming?.needs_acknowledgement ? "Replace and promote" : "Promote anyway"}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Dialog.Root>
    </VStack>
  );
}
