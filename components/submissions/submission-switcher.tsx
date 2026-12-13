"use client";

import { ReportBlock } from "@/components/bugReport/ReportBlock";
import { Button } from "@/components/ui/button";
import Link from "@/components/ui/link";
import { PopoverBody, PopoverContent, PopoverRoot, PopoverTrigger } from "@/components/ui/popover";
import { toaster } from "@/components/ui/toaster";
import { useAssignmentController } from "@/hooks/useAssignment";
import { useClassProfiles, useIsGraderOrInstructor } from "@/hooks/useClassProfiles";
import { useAssignmentDueDate, useCourse, useCourseController } from "@/hooks/useCourseController";
import { activateSubmission } from "@/lib/edgeFunctions";
import { graderResultIndicatesFailure } from "@/lib/graderResultStatus";
import { displayedGradingScore, submissionHref } from "@/lib/studentSubmissionFeedback";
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
import { useEffect, useMemo, useState } from "react";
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

type SubmissionLike = Pick<SubmissionWithGraderResultsAndReview, "id" | "is_active" | "is_not_graded"> & {
  submission_reviews?: SubmissionWithGraderResultsAndReview["submission_reviews"] | null;
};

/**
 * The status chips for one submission: whether it is active, whether it can be graded, and its
 * grading state. A student only ever receives released reviews (RLS), so a completed review means
 * a released grade; staff also see completed reviews that are not released yet. An instructor
 * viewing as a student reads through staff RLS, so `hideUnreleased` withholds those the same way.
 */
export function submissionStatusChips(
  sub: SubmissionLike,
  opts: {
    isStaff: boolean;
    hideUnreleased: boolean;
    scoreProfileId: string | null | undefined;
    totalPoints: number | null | undefined;
    /** Submissions with released feedback (grading or comments on any non-self review). */
    feedbackSubmissionIds?: ReadonlySet<number>;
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
  if (review?.completed_at) {
    // Staff on a group submission have no one student (profile_id is null): a split-graded review
    // then has no single score, so the chip says "Graded" without one.
    const score = displayedGradingScore(review, opts.scoreProfileId);
    const total = opts.totalPoints ?? null;
    chips.push({
      key: "graded",
      label: score == null ? "Graded" : total == null ? `Graded ${score}` : `Graded ${score}/${total}`,
      colorPalette: "blue",
      hasGrade: true
    });
    if (opts.isStaff && !review.released) {
      chips.push({ key: "unreleased", label: "Not released", colorPalette: "gray" });
    }
  } else {
    chips.push({ key: "ungraded", label: "Not graded yet", colorPalette: "gray" });
    if (opts.feedbackSubmissionIds?.has(sub.id)) {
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

/** Keeps the other listed submissions live while the switcher is open, and catches up on opening. */
function HistoryReviewSubscriptions({ ids }: { ids: readonly number[] }) {
  const invalidate = useInvalidate();
  useEffect(() => {
    invalidate({ resource: "submissions", invalidates: ["list"] });
  }, [invalidate]);
  useRefetchOnReviewChange(ids);
  return null;
}

/**
 * Every submission this student (or group) made for the submission's assignment, newest first,
 * with its grading review. Refetches when the viewed or active submission's review changes (issue
 * #598; the switcher covers the rest while it is open) and reports when a different submission becomes active (a new push arrived while this page is open).
 */
export function useSubmissionHistory(submission: SubmissionWithGraderResultsAndFiles) {
  const groupOrProfileFilter: CrudFilter = submission.assignment_group_id
    ? { field: "assignment_group_id", operator: "eq", value: submission.assignment_group_id }
    : { field: "profile_id", operator: "eq", value: submission.profile_id };
  const invalidate = useInvalidate();
  const courseController = useCourseController();
  const [hasNewSubmission, setHasNewSubmission] = useState(false);
  const { data, isLoading } = useList<SubmissionWithGraderResultsAndReview>({
    resource: "submissions",
    meta: {
      select:
        "*, grader_results!grader_results_submission_id_fkey(*), submission_reviews!submissions_grading_review_id_fkey(*)"
    },
    filters: [{ field: "assignment_id", operator: "eq", value: submission.assignment_id }, groupOrProfileFilter],
    sorters: [{ field: "created_at", order: "desc" }],
    pagination: { pageSize: 1000 }
  });
  const rows = useMemo(() => data?.data ?? [], [data?.data]);
  // Only the viewed and the active submission stay live while the switcher is closed. The rest
  // subscribe while it is open (see SubmissionSwitcher), since each subscription opens its own
  // realtime channels and a student can have hundreds of submissions.
  const activeId = rows.find((s) => s.is_active)?.id;
  useRefetchOnReviewChange(
    activeId === undefined || activeId === submission.id ? [submission.id] : [submission.id, activeId]
  );

  useEffect(() => {
    if (!courseController?.classRealTimeController) return;
    return courseController.classRealTimeController.subscribe({ table: "submissions" }, (message: BroadcastMessage) => {
      const row = message.data;
      if (
        (message.operation !== "INSERT" && message.operation !== "UPDATE") ||
        !row ||
        typeof row !== "object" ||
        !("is_active" in row) ||
        row.is_active !== true ||
        !("id" in row) ||
        row.id === submission.id ||
        !("assignment_id" in row) ||
        row.assignment_id !== submission.assignment_id
      ) {
        return;
      }
      const isSameStudent =
        "profile_id" in row &&
        row.profile_id === submission.profile_id &&
        !("assignment_group_id" in row && row.assignment_group_id) &&
        !submission.assignment_group_id;
      const isSameGroup =
        "assignment_group_id" in row &&
        row.assignment_group_id !== null &&
        row.assignment_group_id === submission.assignment_group_id;
      if (isSameStudent || isSameGroup) {
        setHasNewSubmission(true);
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

/**
 * "Submission #N ▾": names the submission being viewed and opens the list of all of them, with
 * each one's status, to move between them or (before the due date, for students) change which
 * one is active.
 */
export function SubmissionSwitcher({
  submission,
  rows,
  isLoading,
  hasNewSubmission,
  chipsFor,
  graderInterface
}: {
  submission: SubmissionWithGraderResultsAndFiles;
  rows: SubmissionWithGraderResultsAndReview[];
  isLoading: boolean;
  hasNewSubmission: boolean;
  chipsFor: (sub: SubmissionLike) => SubmissionStatusChip[];
  graderInterface: boolean;
}) {
  const router = useRouter();
  const invalidate = useInvalidate();
  const { assignment } = useAssignmentController();
  const { time_zone } = useCourse();
  const tz = time_zone || "America/New_York";
  const isStaff = useIsGraderOrInstructor();
  const { isReadOnly } = useClassProfiles();
  const [open, setOpen] = useState(false);
  const [activatingId, setActivatingId] = useState<number | null>(null);
  const { dueDate } = useAssignmentDueDate(assignment, {
    studentPrivateProfileId: submission.profile_id || undefined,
    assignmentGroupId: submission.assignment_group_id || undefined
  });
  // Rows the history hook does not already keep live (it covers the viewed and the active one).
  const otherRowIds = useMemo(
    () => rows.filter((r) => r.id !== submission.id && !r.is_active).map((r) => r.id),
    [rows, submission.id]
  );
  const pastDue = Boolean(dueDate && TZDate.tz(tz).getTime() > dueDate.getTime());
  // Students choose their graded submission only until the due date; staff can at any time.
  const canActivate = isStaff || (!pastDue && !isReadOnly);
  const showAutograder = assignment?.repo_mode !== "none" && assignment?.repo_mode !== "no_submission";

  const activate = async (target: SubmissionWithGraderResultsAndReview, href: string) => {
    setActivatingId(target.id);
    try {
      await activateSubmission({ submission_id: target.id }, createClient());
      invalidate({ resource: "submissions", invalidates: ["list"] });
      toaster.create({ title: "Active submission changed", type: "success" });
      setOpen(false);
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

  return (
    <PopoverRoot
      open={open}
      onOpenChange={(e) => setOpen(e.open)}
      positioning={{ placement: "bottom-start" }}
      lazyMount
    >
      {open && <HistoryReviewSubscriptions ids={otherRowIds} />}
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
          {isLoading ? (
            <Skeleton height="80px" m={3} />
          ) : (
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
                    <Link
                      href={href}
                      fontWeight="semibold"
                      aria-current={isCurrent ? "page" : undefined}
                      onClick={() => setOpen(false)}
                    >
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
                    {!row.is_active && !row.is_not_graded && canActivate && (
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
          )}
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
