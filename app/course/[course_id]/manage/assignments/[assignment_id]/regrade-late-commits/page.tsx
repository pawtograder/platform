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
  DeadlineRegradeBatch,
  DeadlineRegradeCandidate,
  dismissDeadlineRegradeBatch,
  fetchOpenRegradeBatch,
  fetchRegradeBatchById,
  fetchRegradeCandidates,
  skipDeadlineRegrade,
  stageCandidate
} from "@/lib/deadlineRegrade";
import { createClient } from "@/utils/supabase/client";
import { Badge, Box, Button, Code, Dialog, Heading, HStack, Spinner, Table, Text, VStack } from "@chakra-ui/react";
import { useParams, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type Busy = Record<number, "staging" | "applying" | "skipping" | undefined>;

// A staged workflow that fails before posting a grader result stays in flight.
// After this long (the database's reservation expiry), stop polling for it and
// offer to grade again.
const STALE_GRADING_MS = 30 * 60 * 1000;

/** A preview run is in flight for this candidate, including a retry of one already graded. */
function isActivelyGrading(c: DeadlineRegradeCandidate): boolean {
  if (c.decision !== "pending" || !c.preview_in_flight) return false;
  if (!c.staged_triggered_at) return true;
  return Date.now() - new Date(c.staged_triggered_at).getTime() < STALE_GRADING_MS;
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

export default function RegradeLateCommitsPage() {
  const { course_id, assignment_id } = useParams();
  const isInstructor = useIsInstructor();
  const errorRole = useStaffErrorRole();
  const searchParams = useSearchParams();
  const supabase = useMemo(() => createClient(), []);

  const [batch, setBatch] = useState<DeadlineRegradeBatch | null>(null);
  const [candidates, setCandidates] = useState<DeadlineRegradeCandidate[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>({});
  const [confirmLower, setConfirmLower] = useState<DeadlineRegradeCandidate | null>(null);
  const [stagingAll, setStagingAll] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Each refresh takes a number; only the latest one may write state, so a poll
  // that started before an action's own refresh cannot restore older rows.
  const refreshSeq = useRef(0);

  const batchParam = searchParams.get("batch");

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
    async (b: DeadlineRegradeBatch | null) => {
      if (!b) return;
      const seq = ++refreshSeq.current;
      const isCurrent = () => seq === refreshSeq.current;
      const rows = await fetchRegradeCandidates(supabase, b.id);
      if (!isCurrent()) return;
      setCandidates(rows);
      await loadNames(rows, isCurrent);
    },
    [supabase, loadNames]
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

  // Poll while any candidate is still grading.
  useEffect(() => {
    const anyGrading = candidates.some(isActivelyGrading);
    if (anyGrading && !pollRef.current) {
      pollRef.current = setInterval(() => {
        void refresh(batch);
      }, 5000);
    } else if (!anyGrading && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [candidates, batch, refresh]);

  const nameFor = useCallback(
    (c: DeadlineRegradeCandidate) =>
      c.assignment_group_id
        ? (names[`g:${c.assignment_group_id}`] ?? `Group ${c.assignment_group_id}`)
        : (names[`p:${c.profile_id}`] ?? c.profile_id ?? "Unknown"),
    [names]
  );

  const setRowBusy = (id: number, state: Busy[number]) => setBusy((prev) => ({ ...prev, [id]: state }));

  const handleStage = useCallback(
    async (c: DeadlineRegradeCandidate) => {
      setRowBusy(c.id, "staging");
      try {
        await stageCandidate(supabase, c);
        toaster.create({
          title: "Grading started",
          description: `Grading ${c.sha.slice(0, 7)} for ${nameFor(c)}`,
          type: "info"
        });
        await refresh(batch);
      } catch (e) {
        toaster.error({
          title: "Could not start grading",
          description: getUserFacingErrorMessage(e, { role: errorRole })
        });
        // The dispatch may still have gone out (a later step failed, or the
        // response was lost) with the candidate reserved as grading, so reload
        // rather than trusting the local row: that restarts polling and keeps
        // Finish disabled while the preview is outstanding.
        await refresh(batch).catch(() => undefined);
      } finally {
        setRowBusy(c.id, undefined);
      }
    },
    [supabase, batch, refresh, nameFor, errorRole]
  );

  const doApply = useCallback(
    async (c: DeadlineRegradeCandidate) => {
      setRowBusy(c.id, "applying");
      try {
        const res = await applyDeadlineRegrade(supabase, c);
        if (res.status === "active_changed") {
          toaster.create({
            title: "Scores changed since this page loaded",
            description: `${nameFor(c)}'s active submission or preview changed (now ${scoreText(res.old_score ?? null)} → ${scoreText(res.new_score ?? null)}). Nothing was promoted. Review the updated comparison and promote again if you still want this commit.`,
            type: "warning"
          });
          await refresh(batch);
          return;
        }
        toaster.create({
          title: "Promoted",
          description: `${nameFor(c)}: ${scoreText(res.old_score ?? null)} → ${scoreText(res.new_score ?? null)}. The student was notified.`,
          type: "success"
        });
        await refresh(batch);
      } catch (e) {
        toaster.error({
          title: "Could not promote",
          description: getUserFacingErrorMessage(e, { role: errorRole })
        });
      } finally {
        setRowBusy(c.id, undefined);
      }
    },
    [supabase, batch, refresh, nameFor, errorRole]
  );

  const handleApply = useCallback(
    async (c: DeadlineRegradeCandidate) => {
      // Lower scores are allowed but require an explicit per-row confirmation.
      const lowers = c.current_score !== null && c.staged_score !== null && c.staged_score < c.current_score;
      if (lowers) {
        setConfirmLower(c);
        return;
      }
      await doApply(c);
    },
    [doApply]
  );

  const handleSkip = useCallback(
    async (c: DeadlineRegradeCandidate) => {
      setRowBusy(c.id, "skipping");
      try {
        await skipDeadlineRegrade(supabase, c.id);
        await refresh(batch);
      } catch (e) {
        toaster.error({ title: "Could not skip", description: getUserFacingErrorMessage(e, { role: errorRole }) });
      } finally {
        setRowBusy(c.id, undefined);
      }
    },
    [supabase, batch, refresh, errorRole]
  );

  const handleStageAll = useCallback(async () => {
    const pending = candidates.filter(
      (c) => c.decision === "pending" && c.staged_status !== "graded" && !isActivelyGrading(c)
    );
    setStagingAll(true);
    try {
      for (const c of pending) {
        // Sequential to avoid hammering the workflow-dispatch API.
        await handleStage(c);
      }
    } finally {
      setStagingAll(false);
    }
  }, [candidates, handleStage]);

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
      }
    },
    [supabase, batch, errorRole]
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
  const anyGrading =
    candidates.some(isActivelyGrading) || stagingAll || Object.values(busy).some((b) => b === "staging");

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
          <b>Promote</b>.
        </Text>
      </Box>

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
            <Table.ColumnHeader>Current score</Table.ColumnHeader>
            <Table.ColumnHeader>New score</Table.ColumnHeader>
            <Table.ColumnHeader>Δ</Table.ColumnHeader>
            <Table.ColumnHeader>Actions</Table.ColumnHeader>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {candidates.map((c) => {
            const rowBusy = busy[c.id];
            const isApplied = c.decision === "applied";
            const isSkipped = c.decision === "skipped";
            const graded = c.staged_status === "graded" && c.staged_submission_id !== null;
            const grading = isActivelyGrading(c);
            const failed = c.staged_status === "error" && !grading;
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
                  {c.current_submission_id ? (
                    <ReportBlock>
                      <Link href={`${submissionsBase}/${c.current_submission_id}/files`}>
                        {scoreText(c.current_score)}
                      </Link>
                    </ReportBlock>
                  ) : (
                    <Text color="fg.muted">no submission</Text>
                  )}
                </Table.Cell>
                <Table.Cell>
                  {grading && !graded ? (
                    <HStack gap={1}>
                      <Spinner size="xs" />
                      <Text fontSize="xs" color="fg.muted">
                        grading…
                      </Text>
                    </HStack>
                  ) : failed ? (
                    <Text fontSize="xs" color="fg.error">
                      grading failed
                    </Text>
                  ) : graded ? (
                    <ReportBlock>
                      <Link href={`${submissionsBase}/${c.staged_submission_id}/files`}>
                        {scoreText(c.staged_score)}
                      </Link>
                    </ReportBlock>
                  ) : (
                    <Text color="fg.muted">—</Text>
                  )}
                </Table.Cell>
                <Table.Cell>
                  {graded ? (
                    <ReportBlock>
                      <DeltaBadge current={c.current_score} next={c.staged_score} />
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
                          disabled={stagingAll}
                          onClick={() => handleStage(c)}
                        >
                          {c.staged_status === "none" ? "Grade" : "Retry grading"}
                        </Button>
                      )}
                      {graded && (
                        <Button
                          size="xs"
                          colorPalette="green"
                          loading={rowBusy === "applying"}
                          // A retry is running; its result will replace this one.
                          disabled={grading}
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

      {/* Lower-score confirmation */}
      <Dialog.Root open={confirmLower !== null} onOpenChange={(d) => !d.open && setConfirmLower(null)}>
        <Dialog.Backdrop />
        <Dialog.Positioner>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>Promote a lower score?</Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              {confirmLower && (
                <ReportBlock>
                  <Text>
                    Promoting this commit for <b>{nameFor(confirmLower)}</b> will change their autograder score from{" "}
                    <b>{scoreText(confirmLower.current_score)}</b> down to <b>{scoreText(confirmLower.staged_score)}</b>
                    . The student will be notified. Continue?
                  </Text>
                </ReportBlock>
              )}
            </Dialog.Body>
            <Dialog.Footer>
              <Button variant="ghost" onClick={() => setConfirmLower(null)}>
                Cancel
              </Button>
              <Button
                colorPalette="red"
                onClick={async () => {
                  const c = confirmLower;
                  setConfirmLower(null);
                  if (c) await doApply(c);
                }}
              >
                Promote anyway
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Dialog.Root>
    </VStack>
  );
}
