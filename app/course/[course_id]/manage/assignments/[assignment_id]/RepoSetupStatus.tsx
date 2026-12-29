"use client";

/**
 * Live state of an assignment's STAFF repositories (handout and solution).
 *
 * Both are created by github-async-worker after the assignment is inserted, not by the browser, so
 * this is where an instructor finds out whether that worked. One provider in the assignment layout
 * owns a TableController on public.assignment_repo_setup (broadcast to the class staff channel, so
 * it updates as the job runs) and the readiness checklist from get_assignment_repo_setup_checks.
 *
 * - AssignmentRepoSetupAlert shows on assignment sub-tabs (Edit, Autograder, Rubric, …) with a
 *   direct link back to Assignment Home; it is suppressed on Assignment Home itself where the
 *   compact summary card + drawer already surface escalated status and retry controls directly.
 * - AssignmentReposAndReadinessBar sits inside the Assignment Home summary card, showing both
 *   staff repository links alongside a compact readiness pill that opens the setup details drawer.
 */
import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { TimeZoneAwareDate } from "@/components/TimeZoneAwareDate";
import { Alert } from "@/components/ui/alert";
import {
  DrawerBackdrop,
  DrawerBody,
  DrawerCloseTrigger,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerRoot,
  DrawerTitle
} from "@/components/ui/drawer";
import { toaster } from "@/components/ui/toaster";
import { Tooltip } from "@/components/ui/tooltip";
import { useAssignmentController } from "@/hooks/useAssignment";
import { useCapability } from "@/hooks/useClassProfiles";
import { useCourseController } from "@/hooks/useCourseController";
import { useRepoWebHost } from "@/hooks/useForgejoInstanceUrl";
import {
  isHandoutMissing,
  isRepoSetupPending,
  isRepoSetupRetryable,
  NO_REPO_MODES,
  repoKindMatters,
  shortRepoName,
  summarizeRepoReadiness,
  type ReadinessCheckItem,
  type ReadinessTone,
  type RepoSetupChecks
} from "@/lib/assignmentRepoReadiness";
import { hasHandout } from "@/lib/assignmentFormMatrix";
import { assignmentCreateHandoutRepo } from "@/lib/edgeFunctions";
import TableController, { useIsTableControllerReady, useTableControllerTableValues } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  Alert as ChakraAlert,
  Badge,
  Box,
  Button,
  Heading,
  HStack,
  Icon,
  Link,
  Separator,
  Spinner,
  Text,
  VStack
} from "@chakra-ui/react";
import * as Sentry from "@sentry/nextjs";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Circle,
  ExternalLink,
  GitBranch,
  RefreshCw,
  XCircle
} from "lucide-react";
import NextLink from "next/link";
import { useParams, usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

type SetupRow = Database["public"]["Tables"]["assignment_repo_setup"]["Row"];
type SetupKind = Database["public"]["Enums"]["assignment_repo_kind"];

export type { RepoSetupChecks };

type RepoSetupContextValue = {
  controller: TableController<"assignment_repo_setup"> | undefined;
  rows: Partial<Record<SetupKind, SetupRow>>;
  /** Whether `rows` has finished loading, so that an absent row means there is none. */
  rowsLoaded: boolean;
  checks: RepoSetupChecks | null;
  checksError: string | null;
  refreshChecks: () => void;
};

const RepoSetupContext = createContext<RepoSetupContextValue | null>(null);

const KINDS: SetupKind[] = ["handout", "solution"];
const KIND_LABEL: Record<SetupKind, string> = { handout: "Handout repository", solution: "Solution repository" };

export function AssignmentRepoSetupProvider({
  assignmentId,
  children
}: {
  assignmentId: number;
  children: React.ReactNode;
}) {
  const { classRealTimeController } = useCourseController();
  const [controller, setController] = useState<TableController<"assignment_repo_setup"> | undefined>(undefined);

  useEffect(() => {
    const client = createClient();
    const tc = new TableController({
      query: client.from("assignment_repo_setup").select("*").eq("assignment_id", assignmentId),
      client,
      table: "assignment_repo_setup",
      classRealTimeController,
      realtimeFilter: { assignment_id: assignmentId },
      // A transition broadcast while the staff channel was disconnected would otherwise be lost
      // until reload; the table is two rows per assignment, so refetching on reconnect is cheap.
      enableAutoRefetch: true
    });
    setController(tc);
    return () => tc.close();
  }, [assignmentId, classRealTimeController]);

  const values = useTableControllerTableValues(controller);
  const rowsLoaded = useIsTableControllerReady(controller);
  const rows = useMemo(() => {
    const byKind: Partial<Record<SetupKind, SetupRow>> = {};
    for (const row of values) byKind[row.kind] = row;
    return byKind;
  }, [values]);

  // The checklist reads pointers and derived config (assignments, autograder, handout hashes).
  // Re-read it whenever a setup row changes (including updated_at bumps emitted when
  // autograder.config / latest_autograder_sha / workflow_sha / latest_template_sha change on an
  // already-ready row), AND whenever refreshChecks() is invoked (e.g. after saving on the
  // Autograder tab or returning to the Overview panel).
  const rowsVersion = values.map((r) => `${r.kind}:${r.state}:${r.updated_at}`).join("|");
  const [checks, setChecks] = useState<RepoSetupChecks | null>(null);
  const [checksError, setChecksError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const refreshChecks = useCallback(() => {
    setRefreshToken((n) => n + 1);
  }, []);
  useEffect(() => {
    let cancelled = false;
    setChecksError(null);
    const client = createClient();
    client.rpc("get_assignment_repo_setup_checks", { p_assignment_id: assignmentId }).then(({ data, error }) => {
      if (cancelled) return;
      if (error) {
        // Record the error so the readiness trigger resolves out of its loading spinner and offers Refresh.
        Sentry.captureException(error);
        setChecksError(error.message || "Could not load readiness checks");
        return;
      }
      setChecks(data as unknown as RepoSetupChecks);
    });
    return () => {
      cancelled = true;
    };
  }, [assignmentId, rowsVersion, refreshToken]);

  const value = useMemo(
    () => ({ controller, rows, rowsLoaded, checks, checksError, refreshChecks }),
    [controller, rows, rowsLoaded, checks, checksError, refreshChecks]
  );
  return <RepoSetupContext.Provider value={value}>{children}</RepoSetupContext.Provider>;
}

export function useAssignmentRepoSetup(): RepoSetupContextValue {
  const ctx = useContext(RepoSetupContext);
  if (!ctx) throw new Error("useAssignmentRepoSetup must be used inside AssignmentRepoSetupProvider");
  return ctx;
}

export function RepoSetupStateBadge({ row }: { row: SetupRow | undefined }) {
  if (!row) return <Badge colorPalette="gray">Unknown</Badge>;
  switch (row.state) {
    case "ready":
      return <Badge colorPalette="green">Ready</Badge>;
    case "skipped":
      // Skipped with a note means a caller opted out at creation (CLI copy --skip-repos); without
      // one, the assignment needs no repository of this kind.
      return <Badge colorPalette="gray">{row.last_error ? "Skipped" : "Not needed"}</Badge>;
    case "in_progress":
      return <Badge colorPalette="blue">Creating…</Badge>;
    case "queued":
      return row.last_error ? <Badge colorPalette="orange">Retrying</Badge> : <Badge colorPalette="blue">Queued</Badge>;
    case "failed":
      return <Badge colorPalette="red">Failed</Badge>;
  }
}

export function RetrySetupButton({
  assignmentId,
  classId,
  kind,
  gitProvider,
  label = "Retry"
}: {
  assignmentId: number;
  classId: number;
  kind: SetupKind;
  gitProvider?: string | null;
  label?: string;
}) {
  const { controller, refreshChecks } = useAssignmentRepoSetup();
  const [busy, setBusy] = useState(false);
  const isForgejoHandout = gitProvider === "forgejo" && kind === "handout";
  const retry = useCallback(async () => {
    setBusy(true);
    try {
      const client = createClient();
      if (isForgejoHandout) {
        // Forgejo handouts are created directly on Forgejo rather than queued on github-async-worker.
        await assignmentCreateHandoutRepo({ assignment_id: assignmentId, class_id: classId }, client);
        toaster.success({
          title: "Handout repository created",
          description: "The handout repository has been created on Forgejo."
        });
      } else {
        const { data: msgId, error } = await client.rpc("retry_assignment_repo_setup", {
          p_assignment_id: assignmentId,
          p_kind: kind
        });
        if (error) throw error;
        if (msgId === null) {
          toaster.create({
            title: "Setup was not queued",
            description: `The ${KIND_LABEL[kind].toLowerCase()} could not be queued. Check the status message in setup details for the reason.`,
            type: "warning"
          });
        } else {
          toaster.success({
            title: "Setup re-queued",
            description: `The ${KIND_LABEL[kind].toLowerCase()} will be created in the background. Status updates automatically.`
          });
        }
      }
      await controller?.refetchAll();
      refreshChecks();
    } catch (e) {
      toaster.error({
        title: "Could not retry",
        description: e instanceof Error ? e.message : "Failed to queue repository setup"
      });
    } finally {
      setBusy(false);
    }
  }, [assignmentId, classId, kind, isForgejoHandout, controller, refreshChecks]);
  return (
    <Button type="button" size="xs" variant="outline" colorPalette="orange" onClick={retry} loading={busy}>
      <Icon as={RefreshCw} aria-hidden="true" />
      {label}
    </Button>
  );
}

/**
 * Shown above assignment sub-tabs while a repository that students depend on is missing.
 * Suppressed on Assignment Home itself, where the summary card already surfaces release-escalated
 * repository status and actionable retry controls directly.
 */
export function AssignmentRepoSetupAlert() {
  const { assignment } = useAssignmentController();
  const { rows } = useAssignmentRepoSetup();
  const pathname = usePathname();
  const { course_id, assignment_id } = useParams();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  if (!assignment || NO_REPO_MODES.has(assignment.repo_mode ?? "")) return null;

  const overviewHref = `/course/${course_id}/manage/assignments/${assignment_id}`;
  const isAssignmentHome = pathname?.replace(/\/$/, "") === overviewHref;
  if (isAssignmentHome) return null;

  const hasAutograder = assignment.has_autograder !== false;
  // The edit form explains a missing handout itself, with ways to fix it (#1282).
  const explainedByEditForm =
    pathname?.replace(/\/$/, "") === `${overviewHref}/edit` &&
    assignment.repo_mode !== "fork_from_prior_assignment" &&
    !hasHandout(assignment) &&
    !isRepoSetupPending(rows.handout?.state);
  const blocking = KINDS.filter((k) => {
    if (k === "handout" && explainedByEditForm) return false;
    const row = rows[k];
    return row && row.state !== "ready" && row.state !== "skipped" && repoKindMatters(k, hasAutograder);
  });
  if (blocking.length === 0) return null;

  const release = assignment.release_date ? new Date(assignment.release_date).getTime() : null;
  const released = release === null || release <= now;
  const releasingSoon = release !== null && release > now && release - now <= 24 * 60 * 60 * 1000;
  const anyFailed = blocking.some((k) => rows[k]?.state === "failed");
  const allPending = blocking.every((k) => isRepoSetupPending(rows[k]?.state));

  const consequences = blocking.map((k) =>
    k === "handout"
      ? released
        ? "student repositories have not been created"
        : "student repositories cannot be created at release"
      : released
        ? "student submissions cannot be graded"
        : "student submissions will not be graded"
  );
  const what = blocking.map((k) => KIND_LABEL[k].toLowerCase()).join(" and ");
  const status: "error" | "warning" | "info" = released ? "error" : anyFailed || releasingSoon ? "warning" : "info";

  if (status === "info" && allPending) {
    return (
      <Alert status="info" title={`Setting up the ${what}`} mt={3} mb={2}>
        <Text fontSize="sm">
          {assignment.git_provider === "forgejo"
            ? "The solution repository is being created on GitHub in the background. This updates on its own."
            : "GitHub repositories are being created in the background. This updates on its own."}
        </Text>
      </Alert>
    );
  }

  return (
    <Alert
      status={status}
      title={`The ${what} ${blocking.length > 1 ? "are" : "is"} not ready: ${consequences.join(", and ")}.`}
      mt={3}
      mb={2}
    >
      <Text fontSize="sm">
        {anyFailed ? "Automatic retries have stopped. Open " : "Setup is still being retried automatically. Open "}
        <Link asChild fontWeight="medium" textDecoration="underline">
          <NextLink href={overviewHref}>Assignment Home</NextLink>
        </Link>
        {anyFailed ? " to inspect the error and retry." : " to view repository setup progress."}
      </Text>
    </Alert>
  );
}

function CheckItem({ item }: { item: ReadinessCheckItem }) {
  return (
    <HStack align="flex-start" gap={2.5} py={1}>
      <Icon
        as={item.ok ? CheckCircle2 : item.pending || !item.required ? Circle : XCircle}
        color={item.ok ? "green.fg" : item.pending || !item.required ? "fg.muted" : "red.fg"}
        boxSize={4}
        mt="2px"
        flexShrink={0}
        aria-hidden="true"
      />
      <VStack align="flex-start" gap={0}>
        <Text fontSize="sm" color={item.ok ? "fg" : "fg.muted"} fontWeight={item.ok ? "normal" : "medium"}>
          {item.label}
        </Text>
        {item.detail && (
          <Text fontSize="xs" color="fg.muted">
            {item.detail}
          </Text>
        )}
      </VStack>
    </HStack>
  );
}

function DrawerRepoCard({
  assignmentId,
  classId,
  kind,
  canRetry,
  gitProvider,
  repoHost,
  repoFullName,
  missingHandout
}: {
  assignmentId: number;
  classId: number;
  kind: SetupKind;
  canRetry: boolean;
  gitProvider?: string | null;
  repoHost: string | undefined;
  repoFullName: string | null | undefined;
  missingHandout?: boolean;
}) {
  const { rows } = useAssignmentRepoSetup();
  const row = rows[kind];
  const showRetry = canRetry && isRepoSetupRetryable({ kind, row, missingHandout });
  const effectiveRepoName =
    repoFullName || (row?.state === "ready" || row?.state === "skipped" ? row.repo_full_name : null);

  return (
    <VStack
      align="stretch"
      gap={1.5}
      p={3}
      borderWidth="1px"
      borderColor="border.muted"
      borderRadius="md"
      bg="bg.subtle"
    >
      <HStack justify="space-between" gap={2}>
        <HStack gap={2} wrap="wrap">
          <Text fontSize="sm" fontWeight="semibold">
            {KIND_LABEL[kind]}
          </Text>
          <RepoSetupStateBadge row={row} />
        </HStack>
        {showRetry && (
          <RetrySetupButton assignmentId={assignmentId} classId={classId} kind={kind} gitProvider={gitProvider} />
        )}
      </HStack>
      {effectiveRepoName ? (
        repoHost ? (
          <Link
            href={`${repoHost}/${effectiveRepoName}`}
            target="_blank"
            rel="noopener noreferrer"
            fontSize="sm"
            display="inline-flex"
            alignItems="center"
            gap={1}
            wordBreak="break-all"
          >
            {effectiveRepoName}
            <Icon as={ExternalLink} boxSize={3} aria-hidden="true" />
          </Link>
        ) : (
          <Text fontSize="sm" wordBreak="break-all">
            {effectiveRepoName}
          </Text>
        )
      ) : (
        <Text fontSize="xs" color="fg.muted" fontStyle="italic">
          No repository linked yet
        </Text>
      )}
      {row && (row.attempts > 0 || row.failures > 0) && (
        <Text fontSize="xs" color="fg.muted">
          {row.attempts} job{row.attempts === 1 ? "" : "s"} queued · {row.failures} failed attempt
          {row.failures === 1 ? "" : "s"}
          {row.last_attempt_at && (
            <>
              {" · last queued "}
              <TimeZoneAwareDate date={row.last_attempt_at} format="Pp" />
            </>
          )}
          {row.completed_at && row.state === "ready" && (
            <>
              {" · ready "}
              <TimeZoneAwareDate date={row.completed_at} format="Pp" />
            </>
          )}
        </Text>
      )}
      {row?.last_error && row.state === "skipped" && (
        <ReportBlock>
          <Text fontSize="xs" color="fg.muted">
            {row.last_error}
          </Text>
        </ReportBlock>
      )}
      {row?.last_error && row.state !== "ready" && row.state !== "skipped" && (
        <ReportBlock>
          <Text fontSize="xs" color={row.state === "failed" ? "red.fg" : "orange.fg"} whiteSpace="pre-wrap">
            {row.state === "failed" ? "" : "Last attempt failed: "}
            {row.last_error}
          </Text>
        </ReportBlock>
      )}
    </VStack>
  );
}

function InlineRepoLink({
  label,
  repoFullName,
  repoHost,
  row,
  emptyLabel
}: {
  label: string;
  repoFullName: string | null | undefined;
  repoHost: string | undefined;
  row: SetupRow | undefined;
  emptyLabel: string;
}) {
  const showNonReadyBadge = row && row.state !== "ready" && !(row.state === "skipped" && !row.last_error);

  return (
    <HStack gap={1.5} minW={0}>
      <Icon as={GitBranch} boxSize={3.5} color="fg.muted" flexShrink={0} aria-hidden="true" />
      <Text fontSize="xs" fontWeight="medium" color="fg.muted" flexShrink={0}>
        {label}:
      </Text>
      {repoFullName ? (
        <Tooltip content={repoFullName} openDelay={300}>
          {repoHost ? (
            <Link
              href={`${repoHost}/${repoFullName}`}
              target="_blank"
              rel="noopener noreferrer"
              title={repoFullName}
              aria-label={`${label} repository ${repoFullName}`}
              fontSize="sm"
              fontWeight="medium"
              display="inline-flex"
              alignItems="center"
              gap={1}
              minW={0}
            >
              <Text as="span" truncate maxW="240px">
                {shortRepoName(repoFullName)}
              </Text>
              <Icon as={ExternalLink} boxSize={3} flexShrink={0} color="fg.muted" aria-hidden="true" />
            </Link>
          ) : (
            <Text
              as="span"
              tabIndex={0}
              title={repoFullName}
              aria-label={`${label} repository ${repoFullName}`}
              fontSize="sm"
              fontWeight="medium"
              truncate
              maxW="240px"
            >
              {shortRepoName(repoFullName)}
            </Text>
          )}
        </Tooltip>
      ) : (
        <Text fontSize="sm" fontStyle="italic" color="fg.muted">
          {emptyLabel}
        </Text>
      )}
      {showNonReadyBadge && <RepoSetupStateBadge row={row} />}
    </HStack>
  );
}

function toneColorPalette(tone: ReadinessTone): "green" | "blue" | "orange" | "red" | "gray" {
  switch (tone) {
    case "ready":
      return "green";
    case "info":
      return "blue";
    case "warning":
      return "orange";
    case "error":
      return "red";
    case "loading":
      return "gray";
  }
}

function ReadinessToneIcon({ tone }: { tone: ReadinessTone }) {
  switch (tone) {
    case "ready":
      return <Icon as={CheckCircle2} boxSize={3.5} aria-hidden="true" />;
    case "error":
      return <Icon as={XCircle} boxSize={3.5} aria-hidden="true" />;
    case "warning":
      return <Icon as={AlertTriangle} boxSize={3.5} aria-hidden="true" />;
    case "info":
    case "loading":
      return <Spinner size="xs" />;
  }
}

/**
 * Compact staff repository & student-readiness strip for the Assignment Home header card.
 * Keeps healthy assignments to a single clean row while placing full repository telemetry,
 * readiness checks, and error logs inside an on-demand slide-over drawer.
 */
export function AssignmentReposAndReadinessBar() {
  const { assignment } = useAssignmentController();
  const { controller, rows, rowsLoaded, checks, checksError, refreshChecks } = useAssignmentRepoSetup();
  const canManageAssignments = useCapability("manage_assignments");
  const handoutHost = useRepoWebHost(assignment?.git_provider);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  // Refresh the checklist whenever Assignment Home mounts (the provider lives in the shared
  // assignment layout, so switching from the Autograder tab back here does not remount it) or
  // when the assignment's own repo/autograder fields update.
  const assignmentReadinessKey = assignment
    ? `${assignment.id}:${assignment.repo_mode}:${assignment.has_autograder}:${assignment.template_repo ?? ""}:${assignment.latest_template_sha ?? ""}:${assignment.autograder_points ?? ""}`
    : "";
  useEffect(() => {
    if (!assignmentReadinessKey) return;
    refreshChecks();
  }, [assignmentReadinessKey, refreshChecks]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await controller?.refetchAll();
      refreshChecks();
    } finally {
      setRefreshing(false);
    }
  }, [controller, refreshChecks]);

  if (!assignment || NO_REPO_MODES.has(assignment.repo_mode ?? "")) return null;

  const isForgejo = assignment.git_provider === "forgejo";
  const hasAutograder = assignment.has_autograder !== false;
  const graderRepo = checks?.grader_repo ?? null;
  const isForkFromPrior = assignment.repo_mode === "fork_from_prior_assignment";
  const missingHandout = isHandoutMissing({
    repoMode: assignment.repo_mode,
    isForgejo,
    hasTemplateRepo: !!assignment.template_repo,
    handoutRow: rows.handout,
    rowsLoaded
  });

  const summary = summarizeRepoReadiness({
    rows,
    checks,
    checksError,
    repoMode: assignment.repo_mode,
    hasAutograder,
    isForgejo,
    hasTemplateRepo: !!assignment.template_repo,
    releaseDate: assignment.release_date,
    rowsLoaded,
    nowMs
  });

  const palette = toneColorPalette(summary.tone);
  const handoutItems = summary.items.filter((i) => i.group === "handout");
  const solutionItems = summary.items.filter((i) => i.group === "solution");
  const showSolutionInline = hasAutograder || !!graderRepo || !!rows.solution?.last_error;
  const showCount = summary.totalCount > 0 && !summary.missingGradedParts;
  const visiblePillText = `${summary.label}${showCount ? ` ${summary.passedCount}/${summary.totalCount}` : ""}`;

  const alertStatus: "error" | "warning" | "info" =
    summary.tone === "error" ? "error" : summary.tone === "warning" ? "warning" : "info";

  return (
    <Box>
      <HStack justify="space-between" align="center" wrap="wrap" gap={3}>
        <HStack gap={4} wrap="wrap" align="center" minW={0}>
          {isForkFromPrior ? (
            <HStack gap={1.5}>
              <Icon as={GitBranch} boxSize={3.5} color="fg.muted" aria-hidden="true" />
              <Text fontSize="xs" fontWeight="medium" color="fg.muted">
                Handout:
              </Text>
              <Text fontSize="sm" fontStyle="italic" color="fg.muted">
                Copied from a prior assignment
              </Text>
              {rows.handout &&
                rows.handout.state !== "ready" &&
                !(rows.handout.state === "skipped" && !rows.handout.last_error) && (
                  <RepoSetupStateBadge row={rows.handout} />
                )}
            </HStack>
          ) : (
            <InlineRepoLink
              label="Handout"
              repoFullName={assignment.template_repo}
              repoHost={handoutHost}
              row={rows.handout}
              emptyLabel="Not linked"
            />
          )}

          {showSolutionInline && (
            <>
              <Separator orientation="vertical" height="4" display={{ base: "none", sm: "block" }} />
              <InlineRepoLink
                label="Solution"
                repoFullName={graderRepo}
                repoHost="https://github.com"
                row={rows.solution}
                emptyLabel="Not linked"
              />
            </>
          )}
        </HStack>

        <Button
          size="xs"
          variant={summary.tone === "ready" ? "subtle" : "surface"}
          colorPalette={palette}
          onClick={() => setDrawerOpen(true)}
          aria-label={`${visiblePillText} — open repository setup and readiness details`}
        >
          <ReadinessToneIcon tone={summary.tone} />
          <Text as="span" fontWeight="medium">
            {summary.label}
          </Text>
          {showCount && (
            <Text as="span" fontVariantNumeric="tabular-nums">
              {summary.passedCount}/{summary.totalCount}
            </Text>
          )}
          <Icon as={ChevronRight} boxSize={3.5} aria-hidden="true" />
        </Button>
      </HStack>

      {summary.showInlineBanner && (summary.issueTitle || summary.issueMessage) && (
        <ChakraAlert.Root
          status={alertStatus}
          role={alertStatus === "error" || alertStatus === "warning" ? "alert" : "status"}
          aria-live={alertStatus === "error" ? "assertive" : "polite"}
          mt={2.5}
          px={3}
          py={2}
          borderRadius="md"
          alignItems="center"
        >
          <ChakraAlert.Indicator />
          <ChakraAlert.Content flex="1" minW={0}>
            {summary.issueTitle && (
              <ChakraAlert.Title fontSize="xs" fontWeight="semibold">
                {summary.issueTitle}
              </ChakraAlert.Title>
            )}
            {summary.issueMessage && (
              <ChakraAlert.Description fontSize="xs">{summary.issueMessage}</ChakraAlert.Description>
            )}
          </ChakraAlert.Content>
          <HStack gap={2} flexShrink={0} wrap="wrap">
            {summary.checksLoadFailed && (
              <Button size="xs" variant="outline" onClick={handleRefresh} loading={refreshing}>
                <Icon as={RefreshCw} aria-hidden="true" />
                Refresh
              </Button>
            )}
            {canManageAssignments &&
              summary.retryableKinds.map((kind) => (
                <RetrySetupButton
                  key={kind}
                  assignmentId={assignment.id}
                  classId={assignment.class_id}
                  kind={kind}
                  gitProvider={assignment.git_provider}
                  label={summary.retryableKinds.length > 1 ? `Retry ${kind}` : "Retry"}
                />
              ))}
            <Button size="xs" variant="ghost" onClick={() => setDrawerOpen(true)}>
              View details
            </Button>
          </HStack>
        </ChakraAlert.Root>
      )}

      <DrawerRoot open={drawerOpen} onOpenChange={(e) => setDrawerOpen(e.open)} placement="end" size="md">
        <DrawerBackdrop />
        <DrawerContent>
          <DrawerHeader borderBottomWidth="1px" borderColor="border.muted">
            <HStack justify="space-between" pr={8} gap={2} wrap="wrap">
              <DrawerTitle>Repository setup &amp; readiness</DrawerTitle>
              <Badge colorPalette={palette} variant="subtle">
                {summary.label}
                {showCount ? ` (${summary.passedCount}/${summary.totalCount})` : ""}
              </Badge>
            </HStack>
            <DrawerCloseTrigger />
          </DrawerHeader>
          <DrawerBody py={4}>
            <VStack align="stretch" gap={5}>
              <Box>
                <Heading
                  as="h3"
                  fontSize="xs"
                  fontWeight="semibold"
                  textTransform="uppercase"
                  letterSpacing="wider"
                  color="fg.muted"
                  mb={2.5}
                >
                  Staff repositories
                </Heading>
                <VStack align="stretch" gap={3}>
                  <DrawerRepoCard
                    assignmentId={assignment.id}
                    classId={assignment.class_id}
                    kind="handout"
                    canRetry={canManageAssignments}
                    gitProvider={assignment.git_provider}
                    repoHost={handoutHost}
                    repoFullName={assignment.template_repo}
                    missingHandout={missingHandout}
                  />
                  <DrawerRepoCard
                    assignmentId={assignment.id}
                    classId={assignment.class_id}
                    kind="solution"
                    canRetry={canManageAssignments}
                    gitProvider={assignment.git_provider}
                    repoHost="https://github.com"
                    repoFullName={graderRepo}
                  />
                </VStack>
              </Box>

              <Separator />

              <Box>
                <HStack justify="space-between" mb={2.5}>
                  <Heading
                    as="h3"
                    fontSize="xs"
                    fontWeight="semibold"
                    textTransform="uppercase"
                    letterSpacing="wider"
                    color="fg.muted"
                  >
                    Ready for students
                  </Heading>
                  {summary.totalCount > 0 && (
                    <Text fontSize="xs" color="fg.muted" fontVariantNumeric="tabular-nums">
                      {summary.passedCount} of {summary.totalCount} required checks
                    </Text>
                  )}
                </HStack>

                {!checks ? (
                  checksError ? (
                    <Alert status="warning" title="Could not load readiness checks">
                      <Text fontSize="sm">{checksError}</Text>
                    </Alert>
                  ) : (
                    <HStack gap={2} py={2}>
                      <Spinner size="xs" />
                      <Text fontSize="sm" color="fg.muted">
                        Loading readiness checks…
                      </Text>
                    </HStack>
                  )
                ) : (
                  <VStack align="stretch" gap={3}>
                    <Box>
                      <Heading as="h4" fontSize="xs" fontWeight="semibold" color="fg.muted" mb={1}>
                        Handout
                      </Heading>
                      <VStack align="stretch" gap={0.5}>
                        {handoutItems.map((item) => (
                          <CheckItem key={item.id} item={item} />
                        ))}
                      </VStack>
                    </Box>

                    {solutionItems.length > 0 && (
                      <Box>
                        <Heading as="h4" fontSize="xs" fontWeight="semibold" color="fg.muted" mb={1}>
                          Solution &amp; autograder
                        </Heading>
                        <VStack align="stretch" gap={0.5}>
                          {solutionItems.map((item) => (
                            <CheckItem key={item.id} item={item} />
                          ))}
                        </VStack>
                      </Box>
                    )}

                    {summary.missingGradedParts && (
                      <Alert status="warning" title="No graded parts configured">
                        <Text fontSize="sm">
                          The solution repository&apos;s <code>pawtograder.yml</code> has no graded parts yet. Push the
                          grader to {checks.grader_repo} before students submit.
                        </Text>
                      </Alert>
                    )}
                  </VStack>
                )}
              </Box>
            </VStack>
          </DrawerBody>
          <DrawerFooter borderTopWidth="1px" borderColor="border.muted">
            <HStack justify="space-between" w="100%" wrap="wrap" gap={2}>
              <HStack gap={3} wrap="wrap">
                <Button size="sm" variant="ghost" onClick={handleRefresh} loading={refreshing}>
                  <Icon as={RefreshCw} aria-hidden="true" />
                  Refresh status
                </Button>
                <Link
                  href="https://docs.pawtograder.com/staff/assignments/assignment-dashboard#repository-setup-and-readiness"
                  target="_blank"
                  rel="noopener noreferrer"
                  fontSize="xs"
                  color="fg.info"
                  variant="underline"
                >
                  Repository setup documentation
                  <Icon as={ExternalLink} boxSize={3} aria-hidden="true" />
                </Link>
              </HStack>
              <Button size="sm" variant="outline" onClick={() => setDrawerOpen(false)}>
                Close
              </Button>
            </HStack>
          </DrawerFooter>
        </DrawerContent>
      </DrawerRoot>
    </Box>
  );
}

/** Backwards-compatible alias for the overview repository setup strip. */
export const AssignmentRepoSetupPanel = AssignmentReposAndReadinessBar;
