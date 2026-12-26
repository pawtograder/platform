"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import { toaster } from "@/components/ui/toaster";
import { useAssignmentController } from "@/hooks/useAssignment";
import { useCapability, useClassProfiles, useIsGraderOrInstructor } from "@/hooks/useClassProfiles";
import { useAssignmentDueDate, useCourse, useCourseController } from "@/hooks/useCourseController";
import { isRejectedPushDirectSubmission } from "@/lib/commitHistory";
import { activateSubmission } from "@/lib/edgeFunctions";
import { graderResultIndicatesFailure } from "@/lib/graderResultStatus";
import { displayedGradingScore, GradedSubmissionSummary, submissionHref } from "@/lib/studentSubmissionFeedback";
import type { BroadcastMessage } from "@/lib/TableController";
import { createClient } from "@/utils/supabase/client";
import {
  SubmissionWithGraderResultsAndFiles,
  SubmissionWithGraderResultsAndReview
} from "@/utils/supabase/DatabaseTypes";
import { Badge, Box, HStack, Icon, Skeleton, Text, VStack } from "@chakra-ui/react";
import { TZDate } from "@date-fns/tz";
import { CrudFilter, useInvalidate, useList } from "@refinedev/core";
import * as Sentry from "@sentry/nextjs";
import { formatRelative } from "date-fns";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FaBell, FaCheckCircle, FaChevronDown } from "react-icons/fa";

export type SubmissionStatusChip = {
  key: string;
  label: string;
  colorPalette: string;
  /**
   * The label carries a grade. The bug reporter never string-matches grades, so `StatusChips`
   * renders such a chip under `ReportBlock`, which keeps it out of recordings.
   */
  hasGrade?: boolean;
};

export type SubmissionHistoryReview = Pick<
  NonNullable<SubmissionWithGraderResultsAndReview["submission_reviews"]>,
  "completed_at" | "released" | "total_score" | "per_student_grading_totals" | "individual_scores"
>;

export type SubmissionHeaderRow = Pick<
  SubmissionWithGraderResultsAndReview,
  "id" | "ordinal" | "is_active" | "is_not_graded"
> & {
  submission_reviews?: SubmissionHistoryReview | null;
};

export type SubmissionSwitcherRow = SubmissionHeaderRow &
  Pick<
    SubmissionWithGraderResultsAndReview,
    "class_id" | "assignment_id" | "created_at" | "ingestion_pending" | "submitted_via" | "run_number"
  > & {
    grader_results?: Pick<
      NonNullable<SubmissionWithGraderResultsAndReview["grader_results"]>,
      "score" | "max_score" | "errors"
    > | null;
    workflow_run_error?: Array<{ id: string }> | null;
    submission_files?: Array<{ id: number }> | null;
  };

/**
 * An upload submission with no files: the upload never finished, so there is nothing to grade.
 * Reads the embedded file ids rather than an embedded `count`, which PostgREST serves only when
 * aggregate functions are enabled.
 */
function isFilelessUploadSubmission(row: SubmissionSwitcherRow): boolean {
  return row.submitted_via === "upload" && Array.isArray(row.submission_files) && row.submission_files.length === 0;
}

/**
 * Narrow column projections for the submission header and switcher. Neither selects `*` or
 * `grader_results.lint_output` (which can be large text blobs); the header query also omits
 * `grader_results` entirely and fetches only the viewed and active rows.
 */
export const SUBMISSION_HEADER_SELECT =
  "id, ordinal, is_active, is_not_graded, submission_reviews!submissions_grading_review_id_fkey(completed_at, released, total_score, per_student_grading_totals, individual_scores)";

export const SUBMISSION_SWITCHER_SELECT =
  "id, class_id, assignment_id, ordinal, is_active, is_not_graded, ingestion_pending, submitted_via, run_number, created_at, grader_results!grader_results_submission_id_fkey(score, max_score, errors), submission_reviews!submissions_grading_review_id_fkey(completed_at, released, total_score, per_student_grading_totals, individual_scores), workflow_run_error!workflow_run_error_submission_id_fkey(id), submission_files!submission_files_submissions_id_fkey(id)";

type SubmissionLike = Pick<SubmissionHeaderRow, "id" | "is_active" | "is_not_graded" | "submission_reviews">;

/**
 * The status chips for one submission: whether it is active, whether it can be graded, and its
 * grading state. A grading review can be released even when `completed_at` is null, so released
 * and completed states are checked independently: a student only ever receives released reviews
 * (RLS), while staff also see completed reviews that are not released yet. An instructor viewing
 * as a student reads through staff RLS, so `hideUnreleased` withholds unreleased reviews.
 *
 * `feedback` is the released-feedback lookup, which polls and so can learn of a grading release
 * before the header's query refetches. A released grading review there wins over a stale header
 * row, so the chips never say "Not graded yet" beside "Feedback" for a graded submission.
 */
export function submissionStatusChips(
  sub: SubmissionLike,
  opts: {
    isStaff: boolean;
    hideUnreleased: boolean;
    scoreProfileId: string | null | undefined;
    totalPoints: number | null | undefined;
    /** Submissions with released feedback (grading or comments on any non-self review), by id. */
    feedback?: ReadonlyMap<number, Pick<GradedSubmissionSummary, "gradingReleased" | "score">>;
  }
): SubmissionStatusChip[] {
  const chips: SubmissionStatusChip[] = [];
  if (sub.is_active) chips.push({ key: "active", label: "Active", colorPalette: "green" });
  if (sub.is_not_graded) {
    chips.push({ key: "not-graded", label: "Not for grading", colorPalette: "orange" });
    return chips;
  }
  const rawReview = sub.submission_reviews ?? null;
  const review = opts.hideUnreleased && rawReview && !rawReview.released ? null : rawReview;
  const feedback = opts.feedback?.get(sub.id);
  const releasedPerFeedback = Boolean(feedback?.gradingReleased);
  if ((review && (review.released || review.completed_at)) || releasedPerFeedback) {
    // Staff on a group submission have no one student (profile_id is null): a split-graded review
    // then has no single score, so the chip says "Graded" without one. A header row that has not
    // caught up with a release or score update takes its score from the feedback lookup instead.
    const headerReleased = Boolean(review?.released);
    const headerScore = review ? displayedGradingScore(review, opts.scoreProfileId) : null;
    const score =
      releasedPerFeedback && (!headerReleased || (feedback?.score != null && feedback.score !== headerScore))
        ? (feedback?.score ?? null)
        : headerScore;
    const total = opts.totalPoints ?? null;
    chips.push({
      key: "graded",
      label: score == null ? "Graded" : total == null ? `Graded ${score}` : `Graded ${score}/${total}`,
      colorPalette: "blue",
      hasGrade: true
    });
    if (opts.isStaff && !headerReleased && !releasedPerFeedback) {
      chips.push({ key: "unreleased", label: "Not released", colorPalette: "gray" });
    }
  } else {
    chips.push({ key: "ungraded", label: "Not graded yet", colorPalette: "gray" });
    if (feedback) {
      chips.push({ key: "feedback", label: "Feedback", colorPalette: "purple" });
    }
  }
  return chips;
}

export function StatusChips({ chips, size = "md" }: { chips: SubmissionStatusChip[]; size?: "sm" | "md" }) {
  return (
    <>
      {chips.map((chip) => {
        const badge = (
          <Badge key={chip.key} colorPalette={chip.colorPalette} variant="subtle" size={size} borderRadius="full">
            {chip.label}
          </Badge>
        );
        return chip.hasGrade ? <ReportBlock key={chip.key}>{badge}</ReportBlock> : badge;
      })}
    </>
  );
}

/**
 * Refetches the submission history when the grading review of any of `ids` changes (issue #598).
 * Each id opens its own realtime channels, so callers keep the list short.
 */
function useRefetchOnReviewChange(ids: readonly number[]) {
  const invalidate = useInvalidate();
  const courseController = useCourseController();
  const idsKey = ids.join(",");
  useEffect(() => {
    const realtime = courseController?.classRealTimeController;
    const keyIds = idsKey ? idsKey.split(",").map(Number) : [];
    if (!realtime || keyIds.length === 0) return;
    const unsubscribers = keyIds.map((id) =>
      realtime.subscribeToTableForSubmission("submission_reviews", id, (message: BroadcastMessage) => {
        if (message.operation === "INSERT" || message.operation === "UPDATE" || message.operation === "BULK_UPDATE") {
          invalidate({ resource: "submissions", invalidates: ["list"] });
        }
      })
    );
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [courseController, idsKey, invalidate]);
}

function ownerFilterForSubmission(
  submission: Pick<SubmissionWithGraderResultsAndFiles, "assignment_group_id" | "profile_id">
): CrudFilter {
  return submission.assignment_group_id
    ? { field: "assignment_group_id", operator: "eq", value: submission.assignment_group_id }
    : { field: "profile_id", operator: "eq", value: submission.profile_id };
}

/**
 * Classifies a realtime `submissions` broadcast for the currently viewed submission:
 * - `"refresh"`: the viewed submission itself just became active (refresh header state, no New badge).
 * - `"refresh_and_notify"`: a different submission for the same student/group became active (refresh + New badge).
 * - `"ignore"`: unrelated event or deactivation.
 */
export function classifySubmissionActivationBroadcast(
  message: BroadcastMessage,
  viewed: Pick<SubmissionWithGraderResultsAndFiles, "id" | "assignment_id" | "profile_id" | "assignment_group_id">
): "ignore" | "refresh" | "refresh_and_notify" {
  const row = message.data;
  if (
    (message.operation !== "INSERT" && message.operation !== "UPDATE") ||
    !row ||
    typeof row !== "object" ||
    !("is_active" in row) ||
    row.is_active !== true ||
    !("id" in row) ||
    !("assignment_id" in row) ||
    row.assignment_id !== viewed.assignment_id
  ) {
    return "ignore";
  }
  const isSameStudent =
    "profile_id" in row &&
    row.profile_id === viewed.profile_id &&
    !("assignment_group_id" in row && row.assignment_group_id) &&
    !viewed.assignment_group_id;
  const isSameGroup =
    "assignment_group_id" in row &&
    row.assignment_group_id !== null &&
    row.assignment_group_id === viewed.assignment_group_id;
  if (!isSameStudent && !isSameGroup) {
    return "ignore";
  }
  return row.id === viewed.id ? "refresh" : "refresh_and_notify";
}

/**
 * Lightweight header state for the viewed submission and the active submission for the same
 * student/group (at most 2 rows, narrow scalar projection). The full submission list is loaded
 * lazily only when the switcher popover opens. Refetches when the viewed or active submission's
 * review changes (issue #598) or when any matching submission becomes active, and reports when a
 * different submission becomes active (a new push arrived while this page is open).
 */
/**
 * Header rows whose grading review lags the feedback lookup (newly released, or released score
 * updated after a missed realtime message).
 */
export function submissionIdsBehindFeedback(
  rows: readonly Pick<SubmissionHeaderRow, "id" | "submission_reviews">[],
  feedback:
    | ReadonlyMap<number, Pick<GradedSubmissionSummary, "gradingReleased"> & { score?: number | null }>
    | undefined,
  scoreProfileId?: string | null
): number[] {
  if (!feedback) return [];
  return rows
    .filter((row) => {
      const entry = feedback.get(row.id);
      if (!entry?.gradingReleased) return false;
      if (!row.submission_reviews?.released) return true;
      if (entry.score == null) return false;
      return displayedGradingScore(row.submission_reviews, scoreProfileId) !== entry.score;
    })
    .map((row) => row.id);
}

export function useSubmissionHistory(
  submission: SubmissionWithGraderResultsAndFiles,
  feedback?: ReadonlyMap<number, Pick<GradedSubmissionSummary, "gradingReleased" | "score">>,
  options?: {
    scoreProfileId?: string | null;
    feedbackActive?: { submissionId: number; assignmentGroupId?: number | null } | null;
  }
) {
  const groupOrProfileFilter = ownerFilterForSubmission(submission);
  const invalidate = useInvalidate();
  const courseController = useCourseController();
  const [hasNewSubmission, setHasNewSubmission] = useState(false);

  const refetchedForFeedback = useRef(new Set<string>());
  const refetchedForActive = useRef(new Set<number>());

  useEffect(() => {
    setHasNewSubmission(false);
    refetchedForFeedback.current.clear();
    refetchedForActive.current.clear();
  }, [submission.id]);

  const { data, isLoading } = useList<SubmissionHeaderRow>({
    resource: "submissions",
    meta: {
      select: SUBMISSION_HEADER_SELECT
    },
    filters: [
      { field: "assignment_id", operator: "eq", value: submission.assignment_id },
      groupOrProfileFilter,
      {
        operator: "or",
        value: [
          { field: "id", operator: "eq", value: submission.id },
          { field: "is_active", operator: "eq", value: true }
        ]
      }
    ],
    sorters: [{ field: "created_at", order: "desc" }],
    pagination: { pageSize: 10 }
  });
  const rows = useMemo(() => data?.data ?? [], [data?.data]);
  // Only the viewed and the active submission stay live while the switcher is closed. The rest
  // subscribe while it is open (see SubmissionSwitcher), since each subscription opens its own
  // realtime channels and a student can have hundreds of submissions.
  const activeId = rows.find((s) => s.is_active)?.id;
  useRefetchOnReviewChange(
    activeId === undefined || activeId === submission.id ? [submission.id] : [submission.id, activeId]
  );

  // Catch up with a release or score correction the feedback lookup saw first. Once per
  // (submission, score) pair, so a row the refetch still returns stale cannot loop.
  const behindTokens = submissionIdsBehindFeedback(rows, feedback, options?.scoreProfileId)
    .map((id) => `${id}:${feedback?.get(id)?.score ?? "null"}`)
    .join(",");
  useEffect(() => {
    if (!behindTokens) return;
    const pending = behindTokens.split(",").filter((token) => !refetchedForFeedback.current.has(token));
    if (pending.length === 0) return;
    pending.forEach((token) => refetchedForFeedback.current.add(token));
    invalidate({ resource: "submissions", invalidates: ["list"] });
  }, [behindTokens, invalidate]);

  // Catch up when the feedback lookup discovers a different active submission for the same owner
  // after a missed realtime activation broadcast.
  const feedbackActiveSameOwner =
    options?.feedbackActive &&
    (options.feedbackActive.assignmentGroupId ?? null) === (submission.assignment_group_id ?? null)
      ? options.feedbackActive
      : null;
  const feedbackActiveId = feedbackActiveSameOwner?.submissionId;
  useEffect(() => {
    if (isLoading || feedbackActiveId == null) return;
    if (activeId === feedbackActiveId) return;
    if (refetchedForActive.current.has(feedbackActiveId)) return;
    refetchedForActive.current.add(feedbackActiveId);
    if (activeId === submission.id && feedbackActiveId !== submission.id) {
      setHasNewSubmission(true);
    }
    invalidate({ resource: "submissions", invalidates: ["list"] });
  }, [isLoading, feedbackActiveId, activeId, submission.id, invalidate]);

  useEffect(() => {
    if (!courseController?.classRealTimeController) return;
    return courseController.classRealTimeController.subscribe({ table: "submissions" }, (message: BroadcastMessage) => {
      const action = classifySubmissionActivationBroadcast(message, submission);
      if (action === "refresh_and_notify") {
        setHasNewSubmission(true);
        invalidate({ resource: "submissions", invalidates: ["list"] });
      } else if (action === "refresh") {
        setHasNewSubmission(false);
        invalidate({ resource: "submissions", invalidates: ["list"] });
      }
    });
  }, [
    courseController,
    submission.id,
    submission.assignment_id,
    submission.profile_id,
    submission.assignment_group_id,
    invalidate
  ]);

  return { rows, isLoading, hasNewSubmission };
}

export type OwnerGroupMembershipStatus = "not_needed" | "checking" | "not_in_group" | "in_group" | "error";

/**
 * Activation may be offered only once the owner is known not to have joined a group, unless
 * `staffOverride`: staff who can grade in the class (`grade_submissions`) may still make such a
 * submission active, as `submission_set_active` allows. The override covers activating an existing
 * submission only; a new grading run for the owner's individual repository is still refused.
 */
export function ownerGroupMembershipAllowsActivation(
  status: OwnerGroupMembershipStatus,
  options: { staffOverride?: boolean } = {}
): boolean {
  return options.staffOverride === true || status === "not_needed" || status === "not_in_group";
}

/**
 * Whether the owner of an individual submission has since joined an assignment group on its
 * assignment. Their individual submissions are then obsolete, so the UI offers students no way to
 * make one active (staff who can grade still can; see `ownerGroupMembershipAllowsActivation`).
 * Group submissions need no check. Fails closed: callers hide activation while the check runs and
 * when it fails; on failure they show `OwnerGroupMembershipCheckFailed` with `retry`.
 */
export function useOwnerAssignmentGroupMembership({
  assignmentId,
  profileId,
  assignmentGroupId,
  enabled
}: {
  assignmentId: number;
  profileId: string | null | undefined;
  assignmentGroupId: number | null | undefined;
  enabled: boolean;
}): { status: OwnerGroupMembershipStatus; retry: () => void } {
  const needsCheck = enabled && !assignmentGroupId && Boolean(profileId);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; status: "not_in_group" | "in_group" | "error" } | null>(null);
  const key = `${assignmentId}:${profileId ?? ""}:${attempt}`;

  useEffect(() => {
    if (!needsCheck || !profileId) return;
    let cancelled = false;
    void (async () => {
      let status: "not_in_group" | "in_group" | "error";
      try {
        const { data: membershipRows, error } = await createClient()
          .from("assignment_groups_members")
          .select("id")
          .eq("assignment_id", assignmentId)
          .eq("profile_id", profileId)
          .limit(1);
        status = error ? "error" : (membershipRows?.length ?? 0) > 0 ? "in_group" : "not_in_group";
      } catch {
        status = "error";
      }
      if (!cancelled) setResult({ key, status });
    })();
    return () => {
      cancelled = true;
    };
  }, [needsCheck, assignmentId, profileId, key]);

  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  if (!needsCheck) return { status: "not_needed", retry };
  return { status: result?.key === key ? result.status : "checking", retry };
}

export function OwnerGroupMembershipCheckFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <HStack justify="space-between" gap={2} flexWrap="wrap" px={3} py={2} bg="bg.warning">
      <Text fontSize="xs">Could not check group membership, so submissions cannot be activated right now.</Text>
      <Button size="2xs" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </HStack>
  );
}

/**
 * Full submission list rendered only while the switcher popover is open. Keeps the full history
 * query and its extra per-row review channels off the initial page load and closed-state broadcasts.
 */
function SubmissionSwitcherList({
  submission,
  chipsFor,
  graderInterface,
  tz,
  canActivate,
  showAutograder,
  onClose
}: {
  submission: SubmissionWithGraderResultsAndFiles;
  chipsFor: (sub: SubmissionLike) => SubmissionStatusChip[];
  graderInterface: boolean;
  tz: string;
  canActivate: boolean;
  showAutograder: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const invalidate = useInvalidate();
  const [activatingId, setActivatingId] = useState<number | null>(null);
  const { data, isLoading } = useList<SubmissionSwitcherRow>({
    resource: "submissions",
    meta: {
      select: SUBMISSION_SWITCHER_SELECT
    },
    filters: [
      { field: "assignment_id", operator: "eq", value: submission.assignment_id },
      ownerFilterForSubmission(submission)
    ],
    sorters: [{ field: "created_at", order: "desc" }],
    pagination: { pageSize: 1000 },
    queryOptions: { refetchOnMount: "always" }
  });
  const rows = useMemo(() => data?.data ?? [], [data?.data]);
  // Rows the header hook does not already keep live (it covers the viewed and the active one).
  const otherRowIds = useMemo(
    () => rows.filter((r) => r.id !== submission.id && !r.is_active).map((r) => r.id),
    [rows, submission.id]
  );
  useRefetchOnReviewChange(otherRowIds);

  const activate = async (target: SubmissionSwitcherRow, href: string) => {
    setActivatingId(target.id);
    try {
      await activateSubmission({ submission_id: target.id }, createClient());
      invalidate({ resource: "submissions", invalidates: ["list"] });
      toaster.create({ title: "Active submission changed", type: "success" });
      onClose();
      router.push(href);
    } catch (error) {
      const errorId = Sentry.captureException(error);
      toaster.create({
        title: "Error activating submission",
        description: `We have recorded this error with trace ID: ${errorId}`,
        type: "error"
      });
    } finally {
      setActivatingId(null);
    }
  };

  if (isLoading) {
    return <Skeleton height="80px" m={3} />;
  }

  return (
    <VStack as="ul" listStyleType="none" m={0} p={0} gap={0} maxH="400px" overflowY="auto" align="stretch">
      {rows.map((row) => {
        const href = submissionHref(row.class_id, row.assignment_id, row.id, graderInterface);
        const isCurrent = row.id === submission.id;
        return (
          <HStack
            as="li"
            key={row.id}
            px={3}
            py={2}
            gap={3}
            borderBottomWidth="1px"
            bg={isCurrent ? "bg.emphasized" : undefined}
            flexWrap="wrap"
          >
            <Link href={href} fontWeight="semibold" aria-current={isCurrent ? "page" : undefined} onClick={onClose}>
              #{row.ordinal}
            </Link>
            <HStack gap={1} flex="1" flexWrap="wrap">
              <StatusChips chips={chipsFor(row)} size="sm" />
            </HStack>
            <VStack gap={0} align="flex-end">
              <Text fontSize="xs" color="fg.muted">
                {formatRelative(new TZDate(row.created_at || new Date().toUTCString(), tz), TZDate.tz(tz))}
              </Text>
              {showAutograder && (
                <ReportBlock>
                  <Text fontSize="xs" color="fg.muted">
                    {!row.grader_results
                      ? "Autograder running"
                      : graderResultIndicatesFailure(row.grader_results.errors)
                        ? "Autograder error"
                        : `Autograder ${row.grader_results.score}/${row.grader_results.max_score}`}
                  </Text>
                </ReportBlock>
              )}
            </VStack>
            {!row.is_active &&
              !row.is_not_graded &&
              !row.ingestion_pending &&
              !isRejectedPushDirectSubmission(row) &&
              !isFilelessUploadSubmission(row) &&
              canActivate && (
                <Button
                  size="xs"
                  variant="outline"
                  colorPalette="blue"
                  loading={activatingId === row.id}
                  disabled={activatingId !== null}
                  onClick={() => activate(row, href)}
                  aria-label={`Make submission #${row.ordinal} active`}
                >
                  <Icon as={FaCheckCircle} aria-hidden />
                  Make active
                </Button>
              )}
          </HStack>
        );
      })}
    </VStack>
  );
}

/**
 * "Submission #N ▾": names the submission being viewed and opens the list of all of them, with
 * each one's status, to move between them or (before the due date, for students) change which
 * one is active.
 */
export function SubmissionSwitcher({
  submission,
  hasNewSubmission,
  chipsFor,
  graderInterface
}: {
  submission: SubmissionWithGraderResultsAndFiles;
  hasNewSubmission: boolean;
  chipsFor: (sub: SubmissionLike) => SubmissionStatusChip[];
  graderInterface: boolean;
}) {
  const { assignment } = useAssignmentController();
  const { time_zone } = useCourse();
  const tz = time_zone || "America/New_York";
  const isStaff = useIsGraderOrInstructor();
  // Staff who can grade may activate an individual submission of a student who has since joined a
  // group; submission_set_active refuses that only for everyone else.
  const canGrade = useCapability("grade_submissions");
  const staffGroupOverride = isStaff && canGrade;
  const { isReadOnly } = useClassProfiles();
  const [open, setOpen] = useState(false);
  const { dueDate } = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: submission.profile_id || undefined,
    assignmentGroupId: submission.assignment_group_id || undefined
  });
  const pastDue = Boolean(dueDate && TZDate.tz(tz).getTime() > dueDate.getTime());
  // Students choose their graded submission only until the due date; staff can at any time.
  const canActivate = isStaff || (!pastDue && !isReadOnly);
  // An individual submission whose owner has since joined a group can no longer be made active,
  // except by staff who can grade, who need no check.
  const ownerGroup = useOwnerAssignmentGroupMembership({
    assignmentId: submission.assignment_id,
    profileId: submission.profile_id,
    assignmentGroupId: submission.assignment_group_id,
    enabled: open && canActivate && !staffGroupOverride
  });
  const ownerGroupCheckFailed = canActivate && !staffGroupOverride && ownerGroup.status === "error";
  const showAutograder = assignment?.repo_mode !== "none" && assignment?.repo_mode !== "no_submission";

  return (
    <PopoverRoot
      open={open}
      onOpenChange={(e) => setOpen(e.open)}
      positioning={{ placement: "bottom-start" }}
      lazyMount
      unmountOnExit
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="md"
          fontWeight="semibold"
          fontSize="md"
          aria-label={`Submission #${submission.ordinal}. Show all submissions`}
          data-testid="submission-switcher"
        >
          Submission #{submission.ordinal}
          {hasNewSubmission && (
            <Badge colorPalette="yellow" variant="solid" size="sm">
              <Icon as={FaBell} aria-hidden />
              New
            </Badge>
          )}
          <Icon as={FaChevronDown} boxSize={3} aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent minW={{ base: "auto", md: "md" }} maxW="calc(100vw - 2rem)">
        <PopoverBody p={0}>
          <Box px={3} py={2} borderBottomWidth="1px">
            <Text fontWeight="semibold">{isStaff ? "Submissions" : "Your submissions"}</Text>
          </Box>
          {open && (
            <SubmissionSwitcherList
              submission={submission}
              chipsFor={chipsFor}
              graderInterface={graderInterface}
              tz={tz}
              canActivate={
                canActivate &&
                ownerGroupMembershipAllowsActivation(ownerGroup.status, { staffOverride: staffGroupOverride })
              }
              showAutograder={showAutograder}
              onClose={() => setOpen(false)}
            />
          )}
          {ownerGroupCheckFailed && <OwnerGroupMembershipCheckFailed onRetry={ownerGroup.retry} />}
          <Box px={3} py={2} bg="bg.subtle">
            <Text fontSize="xs" color="fg.muted">
              {isStaff
                ? "The active submission is the one that is graded."
                : pastDue
                  ? "The due date has passed, so your active submission can no longer be changed."
                  : "Your active submission is the one that is graded. You can change it until the due date."}
            </Text>
          </Box>
        </PopoverBody>
      </PopoverContent>
    </PopoverRoot>
  );
}
