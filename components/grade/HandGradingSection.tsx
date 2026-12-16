"use client";

import Markdown from "@/components/ui/markdown";
import RequestRegradeForCheckDialog from "@/components/ui/RequestRegradeForCheckDialog";
import RequestRegradeDialog from "@/components/ui/request-regrade-dialog";
import { isLineComment, SubmissionFileCommentLink } from "@/components/ui/rubric-sidebar";
import {
  useRegradeRequestsBySubmission,
  useRubricChecksByCriteria,
  useRubricCriteriaByRubric,
  useRubricParts
} from "@/hooks/useAssignment";
import { useClassProfiles, useIsGraderOrInstructor } from "@/hooks/useClassProfiles";
import { useShouldShowRubricCheck } from "@/hooks/useRubricVisibility";
import { useRubricCheckInstances, useSubmission, useSubmissionReviewOrGradingReview } from "@/hooks/useSubmission";
import { earnedPointsForCriterion, maxPointsForCriterion } from "@/lib/rubric/points";
import {
  commentInScope,
  criterionScopeForTarget,
  handGradingHeadline,
  resolveHandGradingTarget,
  scopedHandGradingTotals,
  type CriterionScope
} from "@/lib/rubric/perStudentGradingView";
import type {
  HydratedRubricCheck,
  RegradeRequest,
  RegradeStatus,
  RubricChecks,
  RubricCriteria,
  SubmissionArtifactComment,
  SubmissionComments,
  SubmissionFileComment
} from "@/utils/supabase/DatabaseTypes";
import { SpokenValue } from "@/components/ui/spoken-value";
import { Badge, Box, Heading, HStack, Text, VStack } from "@chakra-ui/react";
import { useEffect, useMemo, useState } from "react";

export type HandGradingSectionProps = {
  reviewId: number | undefined;
  released: boolean;
  /** Show only criteria that have applied checks (used in the Files-tab sidebar for students). */
  appliedOnly?: boolean;
};

// Mirror of statusConfig used in app/course/[course_id]/RegradeRequestsTable.tsx so the
// status badge colors stay consistent with the rest of the regrade UIs.
const statusConfig: Record<RegradeStatus, { colorPalette: string; label: string }> = {
  draft: { colorPalette: "gray", label: "Draft" },
  opened: { colorPalette: "orange", label: "Pending" },
  resolved: { colorPalette: "blue", label: "Resolved" },
  escalated: { colorPalette: "red", label: "Escalated" },
  closed: { colorPalette: "gray", label: "Closed" }
};

// A comment as returned by useRubricCheckInstances: a union of the three comment shapes,
// all of which carry these fields. (File comments additionally carry `line` / `submission_file_id`.)
type CheckComment = {
  id: number;
  points: number | null;
  comment: string;
  rubric_check_id: number | null;
  released: boolean;
  regrade_request_id?: number | null;
  target_student_profile_id?: string | null;
};

// Stable default so a criterion whose scope isn't computed yet doesn't get a new object each render.
const ALL_COMMENTS: CriterionScope = { kind: "all_comments" };

// What a CheckRow reports up to its CriterionBlock.
type CheckResolution = { visible: boolean; appliedSum: number };
// What a CriterionBlock reports up to the section.
// hasChecks: the criterion has at least one check, so the score SQL counts it (see
// scopedHandGradingTotals).
type CriterionResolution = { visible: boolean; earned: number; max: number; hasChecks: boolean };

/**
 * Renders one applied check instance (a grader's comment): the check name, signed points, the
 * comment body, a deep link to the annotated code when it's a file comment, and either a regrade
 * affordance or an existing-request status badge.
 */
function AppliedCheckRow({
  check,
  comment,
  isAdditive,
  existingRequest
}: {
  check: RubricChecks;
  comment: CheckComment;
  isAdditive: boolean;
  existingRequest?: RegradeRequest;
}) {
  const isGrader = useIsGraderOrInstructor();

  // Points are stored as positive magnitudes; render the sign from the criterion's mode.
  // Use a true minus sign (−) for deductions.
  const points = comment.points ?? 0;
  const signedPoints = points === 0 ? "0" : isAdditive ? `+${points}` : `−${points}`;

  // A student can open a regrade request only on a released, point-bearing applied check that
  // doesn't already have a request. Mirrors `canCreateRegradeRequest` in rubric-sidebar.tsx.
  const canRequestRegrade =
    !isGrader && comment.points !== null && comment.released && !comment.regrade_request_id && !existingRequest;

  const existingStatus = existingRequest ? statusConfig[existingRequest.status as RegradeStatus] : undefined;
  const fileComment = comment as unknown as SubmissionFileComment;

  return (
    <Box borderWidth="1px" borderColor="border.info" borderRadius="md" p={2} w="100%" fontSize="sm">
      <HStack justify="space-between" align="start" gap={2} flexWrap="wrap">
        <Text as="h5" fontWeight="semibold" color="fg.default" wordBreak="break-word">
          {check.name}
        </Text>
        {/* {color}.fg tokens keep AA contrast in both light and dark modes (green/red.600 fail at 14px). */}
        <Text fontWeight="semibold" color={isAdditive ? "green.fg" : "red.fg"} flexShrink={0}>
          <SpokenValue
            spoken={
              points === 0
                ? `0 points for ${check.name}`
                : isAdditive
                  ? `${points} points added for ${check.name}`
                  : `${points} points deducted for ${check.name}`
            }
          >
            {signedPoints}
          </SpokenValue>
        </Text>
      </HStack>
      {check.description && (
        // fg.muted (not fg.subtle) — subtle is below the 4.5:1 AA contrast floor for body text.
        <Box color="fg.muted" fontSize="xs" mt={1}>
          <Markdown>{check.description}</Markdown>
        </Box>
      )}
      <Box color="fg.muted" mt={1}>
        <Markdown>{comment.comment}</Markdown>
      </Box>
      <HStack justify="space-between" align="center" gap={2} mt={1} flexWrap="wrap">
        <Box fontSize="xs">{isLineComment(fileComment) && <SubmissionFileCommentLink comment={fileComment} />}</Box>
        {existingStatus ? (
          <Badge colorPalette={existingStatus.colorPalette} size="sm">
            {existingStatus.label}
          </Badge>
        ) : canRequestRegrade ? (
          <RequestRegradeDialog
            comment={comment as unknown as SubmissionFileComment | SubmissionComments | SubmissionArtifactComment}
            compact
          />
        ) : null}
      </HStack>
    </Box>
  );
}

/**
 * Renders an available rubric check that the student is allowed to see but that was NOT applied to
 * their submission. Shows what the check assesses (description) and what it was worth, so the
 * grading summary conveys the full rubric — not just the checks that happened to be applied. Also
 * carries the un-applied regrade affordance (or a status badge if a request already exists).
 */
function UnappliedCheckRow({
  check,
  reviewId,
  isAdditive,
  isReleased,
  existingRequest
}: {
  check: RubricChecks;
  reviewId: number;
  isAdditive: boolean;
  isReleased: boolean;
  existingRequest?: RegradeRequest;
}) {
  const isGrader = useIsGraderOrInstructor();
  const existingStatus = existingRequest ? statusConfig[existingRequest.status as RegradeStatus] : undefined;

  // What this check would be worth if applied: additive checks add points; deduction checks would
  // subtract them (so "not applied" is good news for the student).
  const points = check.points ?? 0;
  const potentialLabel = points === 0 ? null : isAdditive ? `+${points} available` : `−${points} if applied`;

  return (
    <Box borderWidth="1px" borderColor="border.muted" borderRadius="md" p={2} w="100%" fontSize="sm" bg="bg.subtle">
      <HStack justify="space-between" align="start" gap={2} flexWrap="wrap">
        <VStack align="start" gap={0} minW="0">
          <HStack gap={2} flexWrap="wrap">
            <Text as="h5" fontWeight="semibold" color="fg.default" wordBreak="break-word">
              {check.name}
            </Text>
            <Badge size="sm" variant="surface" colorPalette="gray">
              Not applied
            </Badge>
          </HStack>
          {check.description && (
            <Box color="fg.muted" fontSize="xs" mt={1}>
              <Markdown>{check.description}</Markdown>
            </Box>
          )}
        </VStack>
        <VStack align="end" gap={1} flexShrink={0}>
          {potentialLabel && (
            <Text fontSize="xs" color="fg.muted">
              {potentialLabel}
            </Text>
          )}
          {existingStatus ? (
            <Badge colorPalette={existingStatus.colorPalette} size="sm">
              {existingStatus.label}
            </Badge>
          ) : !isGrader ? (
            <RequestRegradeForCheckDialog
              submissionReviewId={reviewId}
              rubricCheckId={check.id}
              isReleased={isReleased}
              compact
            />
          ) : null}
        </VStack>
      </HStack>
    </Box>
  );
}

/**
 * One check within a criterion. Resolves its applied comment instances (scoped to the student being
 * viewed, see CriterionScope), applies the visibility rules, and renders either an
 * applied row per comment or a single un-applied row. Reports its visibility and applied-point
 * sum up to the criterion so it can roll up the score and decide whether it has anything to show.
 */
function CheckRow({
  check,
  criteria,
  reviewId,
  scope,
  isGroupSubmission,
  requestsByCheckId,
  appliedOnly,
  onResolved
}: {
  check: RubricChecks;
  criteria: RubricCriteria;
  reviewId: number;
  scope: CriterionScope;
  isGroupSubmission: boolean;
  requestsByCheckId: Map<number, RegradeRequest>;
  appliedOnly?: boolean;
  onResolved: (checkId: number, resolution: CheckResolution) => void;
}) {
  const review = useSubmissionReviewOrGradingReview(reviewId);
  // Don't filter by student in the hook: whole-submission comments carry a null
  // target_student_profile_id and would be dropped. The criterion's scope decides which comments
  // count: all of them on shared / own assigned parts, only this student's on individual parts.
  const allComments = useRubricCheckInstances(check, reviewId) as unknown as CheckComment[];
  const comments = useMemo(
    () => allComments.filter((c) => commentInScope(c, scope, isGroupSubmission)),
    [allComments, scope, isGroupSubmission]
  );
  const isGrader = useIsGraderOrInstructor();

  const baseVisible = useShouldShowRubricCheck({
    check: check as HydratedRubricCheck,
    rubricCheckComments: comments,
    reviewForThisRubric: review,
    isGrader,
    isPreviewMode: false
  });
  // In applied-only mode (the Files-tab sidebar for students) hide un-applied checks entirely,
  // so empty criteria drop out too.
  const visible = baseVisible && scope.kind !== "excluded" && (!appliedOnly || comments.length > 0);

  const appliedSum = useMemo(() => comments.reduce((acc, c) => acc + (c.points ?? 0), 0), [comments]);

  // Report up to the criterion whenever our visibility / applied points change.
  useEffect(() => {
    onResolved(check.id, { visible, appliedSum });
  }, [check.id, visible, appliedSum, onResolved]);

  if (!visible) {
    return null;
  }

  const existingRequest = requestsByCheckId.get(check.id);

  if (comments.length > 0) {
    return (
      <VStack align="stretch" gap={1} w="100%">
        {comments.map((comment) => (
          <AppliedCheckRow
            key={comment.id}
            check={check}
            comment={comment}
            isAdditive={!!criteria.is_additive}
            existingRequest={existingRequest}
          />
        ))}
      </VStack>
    );
  }

  return (
    <UnappliedCheckRow
      check={check}
      reviewId={reviewId}
      isAdditive={!!criteria.is_additive}
      isReleased={Boolean(review?.released)}
      existingRequest={existingRequest}
    />
  );
}

/**
 * One criterion block: header with name and earned/max, then a row per check. Earned points are
 * rolled up from the applied points across the criterion's checks via earnedPointsForCriterion,
 * mirroring the per-criterion score branches in _submission_review_recompute_scores:
 *   - deduction-only: max(-sum of applied deductions, -total_points)  (a non-positive penalty)
 *   - additive:       min(sum of applied points, total_points)
 *   - non-additive:   max(total_points - sum of applied deductions, 0)
 * Renders nothing (but keeps child hooks mounted) when no checks are visible to the current user,
 * including when the criterion belongs to another student (scope "excluded").
 */
function CriterionBlock({
  criteria,
  reviewId,
  scope,
  isGroupSubmission,
  requestsByCheckId,
  appliedOnly,
  onResolved
}: {
  criteria: RubricCriteria;
  reviewId: number;
  scope: CriterionScope;
  isGroupSubmission: boolean;
  requestsByCheckId: Map<number, RegradeRequest>;
  appliedOnly?: boolean;
  onResolved: (criterionId: number, resolution: CriterionResolution) => void;
}) {
  const checks = useRubricChecksByCriteria(criteria.id);
  const [checkState, setCheckState] = useState<Record<number, CheckResolution>>({});

  const handleCheckResolved = useMemo(
    () => (checkId: number, resolution: CheckResolution) => {
      setCheckState((prev) => {
        const existing = prev[checkId];
        if (existing && existing.visible === resolution.visible && existing.appliedSum === resolution.appliedSum) {
          return prev;
        }
        return { ...prev, [checkId]: resolution };
      });
    },
    []
  );

  const max = useMemo(
    () =>
      maxPointsForCriterion({
        is_additive: criteria.is_additive,
        is_deduction_only: criteria.is_deduction_only,
        total_points: criteria.total_points,
        // maxPointsForCriterion only consults check points in the additive branch.
        rubric_checks: (checks ?? []).map((c) => ({ points: c.points }))
      }),
    [criteria.is_additive, criteria.is_deduction_only, criteria.total_points, checks]
  );

  const appliedTotal = useMemo(() => Object.values(checkState).reduce((acc, s) => acc + s.appliedSum, 0), [checkState]);
  const anyVisible = useMemo(() => Object.values(checkState).some((s) => s.visible), [checkState]);

  // Earned points this criterion contributes, by mode (see earnedPointsForCriterion):
  // additive caps the applied sum at total_points; non-additive subtracts applied deductions from
  // total_points (floored at 0); deduction-only contributes a non-positive penalty. Folding
  // deduction-only into the non-additive branch (the prior bug) reported total_points - applied as
  // "earned", which both inflated the criterion line and let the rolled-up earned exceed the max.
  const earned = earnedPointsForCriterion(
    {
      is_additive: criteria.is_additive,
      is_deduction_only: criteria.is_deduction_only,
      total_points: criteria.total_points
    },
    appliedTotal
  );

  // Bubble criterion-level visibility + score up to the section header / emptiness check.
  const hasChecks = (checks ?? []).length > 0;
  useEffect(() => {
    onResolved(criteria.id, { visible: anyVisible, earned, max, hasChecks });
  }, [criteria.id, anyVisible, earned, max, hasChecks, onResolved]);

  const checkRows = (checks ?? []).map((check) => (
    <CheckRow
      key={check.id}
      check={check}
      criteria={criteria}
      reviewId={reviewId}
      scope={scope}
      isGroupSubmission={isGroupSubmission}
      requestsByCheckId={requestsByCheckId}
      appliedOnly={appliedOnly}
      onResolved={handleCheckResolved}
    />
  ));

  // Keep a STABLE tree regardless of visibility — toggle `display`, never swap the structure.
  // Swapping the returned shape would unmount/remount the check rows, resetting their state and
  // causing an infinite visibility-report loop.
  return (
    <Box
      display={anyVisible ? "block" : "none"}
      borderWidth="1px"
      borderColor="border.subtle"
      borderRadius="md"
      p={3}
      w="100%"
    >
      <HStack justify="space-between" align="start" gap={2} flexWrap="wrap" mb={2}>
        <VStack align="start" gap={0} minW="0">
          <Text as="h4" fontWeight="semibold" color="fg.default" wordBreak="break-word">
            {criteria.name}
          </Text>
        </VStack>
        <Text fontWeight="semibold" flexShrink={0}>
          <SpokenValue spoken={`${earned} of ${max} points for ${criteria.name}`}>
            {earned} / {max}
          </SpokenValue>
        </Text>
      </HStack>
      {criteria.description && (
        <Box color="fg.muted" fontSize="xs" mb={2}>
          <Markdown>{criteria.description}</Markdown>
        </Box>
      )}
      <VStack align="stretch" gap={2}>
        {checkRows}
      </VStack>
    </Box>
  );
}

/**
 * Student-facing, read-oriented hand-grading breakdown for a single grading review. Lists each
 * rubric criterion (ordered by ordinal) with its earned/max and the applied + visible-unapplied
 * checks, plus regrade affordances. Visibility (including release gating) is delegated to
 * useShouldShowRubricCheck; if nothing is visible after filtering, renders null.
 */
export default function HandGradingSection({ reviewId, appliedOnly }: HandGradingSectionProps) {
  const review = useSubmissionReviewOrGradingReview(reviewId);
  const submission = useSubmission();
  const { private_profile_id } = useClassProfiles();
  const isStaffViewer = useIsGraderOrInstructor();
  const criteriaList = useRubricCriteriaByRubric(review?.rubric_id);
  const rubricParts = useRubricParts(review?.rubric_id);
  const regradeRequests = useRegradeRequestsBySubmission(submission?.id);

  const [criterionState, setCriterionState] = useState<Record<number, CriterionResolution>>({});
  const handleCriterionResolved = useMemo(
    () => (criterionId: number, resolution: CriterionResolution) => {
      setCriterionState((prev) => {
        const existing = prev[criterionId];
        if (
          existing &&
          existing.visible === resolution.visible &&
          existing.earned === resolution.earned &&
          existing.max === resolution.max &&
          existing.hasChecks === resolution.hasChecks
        ) {
          return prev;
        }
        return { ...prev, [criterionId]: resolution };
      });
    },
    []
  );

  // Index existing regrade requests for THIS review by the check they reference, so a check can
  // show its request's status badge instead of a fresh request button.
  const requestsByCheckId = useMemo(() => {
    const map = new Map<number, RegradeRequest>();
    for (const req of regradeRequests ?? []) {
      if (req.submission_review_id === reviewId && req.rubric_check_id != null) {
        map.set(req.rubric_check_id, req);
      }
    }
    return map;
  }, [regradeRequests, reviewId]);

  const isGroupSubmission = submission?.assignment_group_id != null;
  const submissionProfileId = submission?.profile_id ?? null;
  // Whose slice this panel shows (null = the whole review, for staff on a group submission).
  const target = resolveHandGradingTarget({
    isStaffViewer,
    viewerProfileId: private_profile_id,
    submissionProfileId,
    isGroupSubmission
  });

  const rubricPartStudentAssignments = review?.rubric_part_student_assignments;
  const scopeByCriterionId = useMemo(() => {
    const partsById = new Map((rubricParts ?? []).map((p) => [p.id, p]));
    const map = new Map<number, CriterionScope>();
    for (const c of criteriaList ?? []) {
      map.set(
        c.id,
        criterionScopeForTarget({
          part: partsById.get(c.rubric_part_id),
          target,
          assignments: rubricPartStudentAssignments,
          isGroupSubmission,
          submissionProfileId
        })
      );
    }
    return map;
  }, [criteriaList, rubricParts, target, rubricPartStudentAssignments, isGroupSubmission, submissionProfileId]);

  const sortedCriteria = useMemo(
    () => [...(criteriaList ?? [])].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0)),
    [criteriaList]
  );

  // Earned and maximum over the same criteria: every criterion the score SQL counts for this view
  // (it has a check, and it is not another student's assign-to-student part), visible or not. The
  // DB headline below includes criteria whose checks are all hidden, so a visible-only maximum
  // could read e.g. "10 / 5".
  const { totalEarned, totalMax, anyVisible } = useMemo(
    () =>
      scopedHandGradingTotals(
        sortedCriteria.map((c) => {
          const state = criterionState[c.id];
          return {
            scope: scopeByCriterionId.get(c.id) ?? ALL_COMMENTS,
            visible: state?.visible ?? false,
            hasChecks: state?.hasChecks ?? false,
            earned: state?.earned ?? 0,
            max: state?.max ?? 0
          };
        })
      ),
    [sortedCriteria, criterionState, scopeByCriterionId]
  );

  // Headline from the DB, so autograde, tweaks, the cap and the 0 floor are accounted for exactly
  // as in the gradebook. The per-criterion sum is only a fallback before the first recompute.
  const isSplitRubric = (rubricParts ?? []).some((p) => p.is_individual_grading || p.is_assign_to_student);
  const headlineEarned = handGradingHeadline({ review, target, isSplitRubric, calculatedEarned: totalEarned });

  if (!reviewId || !review) {
    return null;
  }

  const criterionBlocks = sortedCriteria.map((criteria) => (
    <CriterionBlock
      key={criteria.id}
      criteria={criteria}
      reviewId={reviewId}
      scope={scopeByCriterionId.get(criteria.id) ?? ALL_COMMENTS}
      isGroupSubmission={isGroupSubmission}
      requestsByCheckId={requestsByCheckId}
      appliedOnly={appliedOnly}
      onResolved={handleCriterionResolved}
    />
  ));

  // When the review is released but nothing is visible for hand grading (no applied checks and no
  // available checks to show), say so explicitly instead of rendering an empty void.
  const showEmptyNote = !anyVisible && Boolean(review?.released);

  // Stable tree regardless of visibility — toggle `display` only, and keep the criterion blocks
  // mounted at a fixed position. Swapping the returned shape when `anyVisible` flips would
  // unmount/remount the check rows, resetting their state and triggering an infinite
  // visibility-report loop.
  return (
    <Box display={anyVisible || showEmptyNote ? "block" : "none"} borderWidth="1px" borderRadius="md" p={4} w="100%">
      <HStack justify="space-between" align="center" mb={anyVisible ? 3 : 2} flexWrap="wrap" gap={2}>
        <Heading as="h3" size="sm">
          Hand grading
        </Heading>
        {anyVisible && (
          <Text fontWeight="semibold">
            <SpokenValue spoken={`${headlineEarned} of ${totalMax} points from hand grading`}>
              {headlineEarned} / {totalMax}
            </SpokenValue>
          </Text>
        )}
      </HStack>
      {showEmptyNote && (
        <Text fontSize="sm" color="fg.muted">
          No rubric checks were applied to your submission.
        </Text>
      )}
      <VStack align="stretch" gap={3} display={anyVisible ? "flex" : "none"}>
        {criterionBlocks}
      </VStack>
    </Box>
  );
}
