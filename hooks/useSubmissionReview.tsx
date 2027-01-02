import { usePathname, useRouter, useSearchParams } from "next/navigation";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  useAssignmentController,
  useMyReviewAssignments,
  useRegradeRequest,
  useReviewAssignment,
  useReviewAssignmentRubricParts,
  useRubricCheck,
  useRubricChecksByRubric,
  useRubricCriteria,
  useRubricCriteriaByRubric,
  useRubricById,
  useRubricParts,
  useRubrics
} from "./useAssignment";
import {
  useAllCommentsForReview,
  useSubmission,
  useSubmissionReviewOrGradingReview,
  useSubmissionReviews,
  useWritableSubmissionReviews
} from "./useSubmission";
import { useIsOrphanedRegradeRequest, useRegradeRequestRubricCheckId } from "@/hooks/useOrphanedRegradeRequest";
import { useNavigationProgress } from "@/components/ui/navigation-progress";
import { SubmissionGroupArchivedProvider, useIsSubmissionGroupArchived } from "@/hooks/useArchivedAssignmentGroups";
import { useCapabilityOnceLoaded, useIsGraderOrInstructor } from "@/hooks/useClassProfiles";
import { useAssignmentGroupWithMembersLoadState } from "@/hooks/useCourseController";
import {
  computeRubricGradingCompletion,
  gradeTargetsForSubmission,
  perStudentEvaluationBlocked,
  unassignedAssignToStudentParts
} from "@/lib/rubricGradingCompletion";
import { ignoreAssignedReviewParams, RETURN_REVIEW_ASSIGNMENT_PARAM } from "@/lib/ignoreAssignedReviewParams";
import { isRegradeRequestOutsideReviewAssignment, parseRegradeRequestIdFromHash } from "@/lib/regradeRequestLinks";

export type SubmissionReviewContextType = {
  activeReviewAssignmentId: number | undefined;
  setActiveReviewAssignmentId: (id: number | undefined) => void;
  activeSubmissionReviewId: number | undefined;
  setActiveSubmissionReviewId: (id: number | undefined) => void;
  activeRubricId: number | undefined;
  setActiveRubricId: (id: number | undefined) => void;
  scrollToRubricId: number | undefined;
  setScrollToRubricId: (id: number | undefined) => void;
  /** An exam question whose rubric check the sidebar should scroll to, set from its answer crop (#1268). */
  scrollToExamQuestionId: number | undefined;
  setScrollToExamQuestionId: (id: number | undefined) => void;
  ignoreAssignedReview: boolean;
  setIgnoreAssignedReview: (ignore: boolean) => void;
  /** Whether staff have clicked through the warning to edit a student's self-review on this submission (#1029). */
  staffSelfReviewEditUnlocked: boolean;
  setStaffSelfReviewEditUnlocked: (unlocked: boolean) => void;
  /** The assignment's self-review rubric ID, exposed via context so guard consumers stay lightweight. */
  selfReviewRubricId: number | null;
  /** Rubric IDs of the current viewer's review assignments on this submission. */
  myAssignedRubricIds: ReadonlySet<number>;
  /**
   * Submission review IDs currently locked by the staff self-review edit guard (#1029), or every
   * review of an archived group's submission (#1278).
   */
  lockedStaffSelfReviewIds: ReadonlySet<number>;
};

const EMPTY_LOCKED_REVIEW_IDS: ReadonlySet<number> = new Set();

const SubmissionReviewContext = createContext<SubmissionReviewContextType | undefined>(undefined);

export function useActiveRubricId() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) throw new Error("useActiveRubricId must be used within a SubmissionReviewProvider");
  return {
    activeRubricId: ctx.activeRubricId,
    setActiveRubricId: ctx.setActiveRubricId,
    scrollToRubricId: ctx.scrollToRubricId,
    setScrollToRubricId: ctx.setScrollToRubricId
  };
}

export function useScrollToExamQuestion() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) throw new Error("useScrollToExamQuestion must be used within a SubmissionReviewProvider");
  return {
    scrollToExamQuestionId: ctx.scrollToExamQuestionId,
    setScrollToExamQuestionId: ctx.setScrollToExamQuestionId
  };
}

/**
 * Mounted only when the URL targets `#regrade-request-<id>` while a review assignment is active.
 * If that assignment is limited to other rubric parts of the same rubric (so `rubric-sidebar`
 * would hide the target anchor), widens the URL to Full Rubric via `ignore_review=true` while
 * remembering the assignment for the one-click Return button.
 */
function RegradeHashReviewScopeGuard({
  regradeRequestId,
  submissionId,
  activeReviewAssignment,
  myAssignedReviews,
  isReady,
  pathname,
  searchParams,
  wideningRef
}: {
  regradeRequestId: number;
  submissionId: number;
  activeReviewAssignment: {
    id: number;
    rubric_id: number;
    completed_at: string | null;
    submission_review_id?: number | null;
  };
  myAssignedReviews: readonly {
    id: number;
    rubric_id: number;
    completed_at: string | null;
    submission_review_id?: number | null;
  }[];
  isReady: boolean;
  pathname: string;
  searchParams: ReturnType<typeof useSearchParams>;
  wideningRef: React.MutableRefObject<boolean>;
}) {
  const router = useRouter();
  const regradeRequest = useRegradeRequest(regradeRequestId);
  // Guard every hop against stale intermediate values from `useTableControllerValueById` across renders.
  const targetRequest =
    regradeRequest?.id === regradeRequestId && regradeRequest.submission_id === submissionId
      ? regradeRequest
      : undefined;
  const isOrphaned = useIsOrphanedRegradeRequest(targetRequest);
  const resolvedCheckId = useRegradeRequestRubricCheckId(targetRequest);
  const rubricCheckRaw = useRubricCheck(resolvedCheckId);
  const rubricCheck = resolvedCheckId != null && rubricCheckRaw?.id === resolvedCheckId ? rubricCheckRaw : undefined;
  const rubricCriteriaRaw = useRubricCriteria(rubricCheck?.rubric_criteria_id);
  const rubricCriteria =
    rubricCheck?.rubric_criteria_id != null && rubricCriteriaRaw?.id === rubricCheck.rubric_criteria_id
      ? rubricCriteriaRaw
      : undefined;
  const assignedRubricParts = useReviewAssignmentRubricParts(activeReviewAssignment.id);
  const matchingAssignedPartIds = assignedRubricParts
    .filter((part) => part.review_assignment_id === activeReviewAssignment.id)
    .map((part) => part.rubric_part_id);

  const shouldWiden =
    isReady &&
    !isOrphaned &&
    isRegradeRequestOutsideReviewAssignment({
      reviewAssignmentRubricId: activeReviewAssignment.rubric_id,
      assignedRubricPartIds: matchingAssignedPartIds,
      checkRubricId: rubricCheck?.rubric_id,
      checkRubricPartId: rubricCriteria?.rubric_part_id
    });

  useEffect(() => {
    if (!shouldWiden || parseRegradeRequestIdFromHash(window.location.hash) !== regradeRequestId) {
      wideningRef.current = false;
      return;
    }
    wideningRef.current = true;
    const nextParams = ignoreAssignedReviewParams(new URLSearchParams(searchParams.toString()), true, {
      activeReviewAssignmentId: activeReviewAssignment.id,
      myAssignedReviews
    });
    const qs = nextParams.toString();
    router.replace(`${qs ? `${pathname}?${qs}` : pathname}${window.location.hash}`);
    return () => {
      wideningRef.current = false;
    };
  }, [
    shouldWiden,
    regradeRequestId,
    activeReviewAssignment.id,
    myAssignedReviews,
    pathname,
    searchParams,
    router,
    wideningRef
  ]);

  return null;
}

export function SubmissionReviewProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const submission = useSubmission();
  const myAssignedReviews = useMyReviewAssignments(submission?.id);
  const writableReviews = useWritableSubmissionReviews();
  // #1010: writableReviews follows release_grades and grade_submissions. Until both have loaded it
  // uses the app-role rule, which leaves out reviews a Head TA can write (release_grades on a grader
  // role), so checking selected_review_id or selected_rubric_id against it then would drop a valid
  // deep link, and nothing puts it back once the capabilities arrive.
  const releaseGradesLoaded = useCapabilityOnceLoaded("release_grades") !== undefined;
  const gradeSubmissionsLoaded = useCapabilityOnceLoaded("grade_submissions") !== undefined;
  const writableReviewsSettled = releaseGradesLoaded && gradeSubmissionsLoaded;
  const assignmentController = useAssignmentController();
  const [scrollToRubricId, setScrollToRubricId] = useState<number | undefined>(undefined);
  const [scrollToExamQuestionId, setScrollToExamQuestionId] = useState<number | undefined>(undefined);
  const [clientActiveRubricId, setClientActiveRubricId] = useState<number | undefined>(undefined);
  const [staffSelfReviewEditUnlocked, setStaffSelfReviewEditUnlocked] = useState<boolean>(false);
  const [, setHashChangeVersion] = useState(0);
  const wideningForRegradeHashRef = useRef(false);
  const { startNavigation } = useNavigationProgress();

  useEffect(() => {
    const onHashChange = () => setHashChangeVersion((v) => v + 1);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const hashRegradeRequestId =
    typeof window === "undefined" ? null : parseRegradeRequestIdFromHash(window.location.hash);

  // Reset the self-review edit unlock whenever navigating to a different submission so an override
  // on one student's self-review never carries over to another student's submission (#1029).
  useEffect(() => {
    setStaffSelfReviewEditUnlocked(false);
  }, [submission.id]);

  const reviewAssignmentIdParam = searchParams.get("review_assignment_id");
  const selectedReviewIdParam = searchParams.get("selected_review_id");
  const ignoreReviewParam = searchParams.get("ignore_review") === "true";
  const selectedRubricIdParam = searchParams.get("selected_rubric_id");

  const activeReviewAssignmentId: number | undefined = useMemo(() => {
    if (ignoreReviewParam) return undefined;

    // If there's a URL parameter, use it
    if (reviewAssignmentIdParam) {
      const id = parseInt(reviewAssignmentIdParam, 10);
      return Number.isFinite(id) ? id : undefined;
    }

    // If no URL parameter, automatically select an incomplete review assignment
    const incompleteReviewAssignment = myAssignedReviews.find((ra) => !ra.completed_at);
    return incompleteReviewAssignment?.id;
  }, [ignoreReviewParam, reviewAssignmentIdParam, myAssignedReviews]);

  // Validate URL params and clean up if they reference invalid entities
  useEffect(() => {
    // Don't validate URLs until the assignment controller is ready and data has loaded
    if (!assignmentController.isReady) {
      return;
    }

    // Note: We allow validation to proceed even when myAssignedReviews.length === 0
    // This ensures invalid review_assignment_id values are cleaned up even when
    // the user truly has zero assignments, preventing permanent URL pollution

    const params = new URLSearchParams(searchParams.toString());
    let changed = false;

    // Validate review_assignment_id
    if (activeReviewAssignmentId) {
      const exists = myAssignedReviews.some((ra) => ra.id === activeReviewAssignmentId);
      if (!exists) {
        params.delete("review_assignment_id");
        changed = true;
      } else {
        // If we have an active review assignment but no URL parameter for it,
        // add it to the URL to ensure the state is properly reflected — unless
        // RegradeHashReviewScopeGuard just widened to Full Rubric for a hidden regrade target.
        if (!reviewAssignmentIdParam && !ignoreReviewParam && !wideningForRegradeHashRef.current) {
          params.set("review_assignment_id", String(activeReviewAssignmentId));
          changed = true;
        }
      }
    }

    // Validate selected_review_id, once writableReviews has settled
    if (selectedReviewIdParam && writableReviewsSettled) {
      const selectedId = parseInt(selectedReviewIdParam, 10);
      const validReviewIds = writableReviews?.map((wr) => wr.id) || [];
      // Also include grading review id if present
      if (submission.grading_review_id) validReviewIds.push(submission.grading_review_id);
      if (!validReviewIds.includes(selectedId)) {
        params.delete("selected_review_id");
        changed = true;
      }
    }

    // Validate selected_rubric_id, once writableReviews has settled
    if (selectedRubricIdParam && writableReviewsSettled) {
      const selectedRubricId = parseInt(selectedRubricIdParam, 10);
      if (Number.isFinite(selectedRubricId)) {
        const validRubricIds = [];
        // Add rubric IDs from review assignments
        myAssignedReviews.forEach((ra) => {
          if (ra.rubric_id) validRubricIds.push(ra.rubric_id);
        });
        // Add rubric IDs from writable reviews
        writableReviews?.forEach((wr) => {
          if (wr.rubric_id) validRubricIds.push(wr.rubric_id);
        });
        // Add assignment's grading rubric ID
        if (assignmentController.assignment.grading_rubric_id) {
          validRubricIds.push(assignmentController.assignment.grading_rubric_id);
        }
        // Remove duplicates
        const uniqueValidRubricIds = [...new Set(validRubricIds)];
        if (!uniqueValidRubricIds.includes(selectedRubricId)) {
          params.delete("selected_rubric_id");
          changed = true;
        }
      }
    }

    if (changed) {
      const qs = params.toString();
      // Keep the fragment: a `/files#regrade-request-<id>` deep link must survive the auto-selection
      // of an incomplete review assignment, or the rubric never scrolls to the request (#985).
      router.replace(`${qs ? `${pathname}?${qs}` : pathname}${window.location.hash}`);
    }
  }, [
    activeReviewAssignmentId,
    selectedReviewIdParam,
    selectedRubricIdParam,
    myAssignedReviews,
    writableReviews,
    writableReviewsSettled,
    submission.grading_review_id,
    assignmentController.assignment.grading_rubric_id,
    assignmentController.isReady,
    searchParams,
    pathname,
    router,
    reviewAssignmentIdParam,
    ignoreReviewParam
  ]);

  // Derive activeSubmissionReviewId primarily from URL, then RA, then defaults
  const activeSubmissionReviewId: number | undefined = useMemo(() => {
    if (selectedReviewIdParam) {
      const id = parseInt(selectedReviewIdParam, 10);
      return Number.isFinite(id) ? id : undefined;
    }
    if (activeReviewAssignmentId) {
      const ra = myAssignedReviews.find((r) => r.id === activeReviewAssignmentId);
      return ra?.submission_review_id ?? undefined;
    }
    // Fallbacks
    const gradingWritable = writableReviews?.find((wr) => wr.id === submission.grading_review_id);
    if (gradingWritable) return gradingWritable.id;
    return writableReviews && writableReviews.length > 0
      ? writableReviews[0].id
      : (submission.grading_review_id ?? undefined);
  }, [
    selectedReviewIdParam,
    activeReviewAssignmentId,
    myAssignedReviews,
    writableReviews,
    submission.grading_review_id
  ]);

  // Derive activeRubricId - prioritize client state, then URL param, then defaults
  const activeRubricId: number | undefined = useMemo(() => {
    // If we have client state, use that
    if (clientActiveRubricId !== undefined) {
      return clientActiveRubricId;
    }

    // Otherwise fall back to URL param if specified
    if (selectedRubricIdParam) {
      const id = parseInt(selectedRubricIdParam, 10);
      if (Number.isFinite(id)) return id;
    }

    // Then fall back to defaults based on context
    if (activeReviewAssignmentId) {
      const ra = myAssignedReviews.find((r) => r.id === activeReviewAssignmentId);
      if (ra?.rubric_id) return ra.rubric_id;
    }
    if (activeSubmissionReviewId) {
      const wr = writableReviews?.find((r) => r.id === activeSubmissionReviewId);
      if (wr?.rubric_id) return wr.rubric_id;
    }
    return assignmentController.assignment.grading_rubric_id ?? undefined;
  }, [
    clientActiveRubricId,
    selectedRubricIdParam,
    activeReviewAssignmentId,
    myAssignedReviews,
    activeSubmissionReviewId,
    writableReviews,
    assignmentController.assignment.grading_rubric_id
  ]);

  // URL mutators
  const setActiveReviewAssignmentId = (id: number | undefined) => {
    const params = new URLSearchParams(searchParams.toString());
    if (id === undefined || id === null) {
      params.delete("review_assignment_id");
    } else {
      params.set("review_assignment_id", String(id));
    }
    // When selecting a review assignment, clear ignore and selected_review_id to avoid conflicts
    params.delete("ignore_review");
    params.delete(RETURN_REVIEW_ASSIGNMENT_PARAM);
    params.delete("selected_review_id");
    const qs = params.toString();
    startNavigation();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  };

  const setActiveSubmissionReviewId = (id: number | undefined) => {
    const params = new URLSearchParams(searchParams.toString());
    if (id === undefined || id === null) {
      params.delete("selected_review_id");
      const qs = params.toString();
      startNavigation();
      router.push(qs ? `${pathname}?${qs}` : pathname);
      return;
    }

    // Validate that the submission review belongs to the current submission
    const validReviewIds = writableReviews?.map((wr) => wr.id) || [];
    if (submission.grading_review_id) validReviewIds.push(submission.grading_review_id);
    if (!validReviewIds.includes(id)) {
      // Invalid review ID for current submission - don't navigate
      return;
    }

    // If this review maps to an assigned, incomplete review, prefer RA in URL
    const ra = myAssignedReviews.find((r) => r.submission_review_id === id && !r.completed_at);
    if (ra) {
      // Double-check: ensure this review assignment actually belongs to current submission
      // (myAssignedReviews is already scoped to submission, but be explicit)
      params.set("review_assignment_id", String(ra.id));
      params.delete("selected_review_id");
      params.delete("ignore_review");
      params.delete(RETURN_REVIEW_ASSIGNMENT_PARAM);
    } else {
      params.set("selected_review_id", String(id));
      // Only set ignore_review=true if there ARE assigned reviews that we're choosing to ignore
      const hasAssignedReviews = myAssignedReviews.length > 0;
      if (hasAssignedReviews) {
        params.set("ignore_review", "true");
      } else {
        params.delete("ignore_review");
      }
      params.delete("review_assignment_id");
    }
    const qs = params.toString();
    startNavigation();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  };

  const setIgnoreAssignedReview = (ignore: boolean) => {
    const params = ignoreAssignedReviewParams(new URLSearchParams(searchParams.toString()), ignore, {
      activeReviewAssignmentId,
      myAssignedReviews
    });
    const qs = params.toString();
    startNavigation();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  };

  // Simple React state setter - no URL manipulation
  const setActiveRubricId = (id: number | undefined) => {
    setClientActiveRubricId(id);
  };

  const myAssignedRubricIds = useMemo(() => new Set(myAssignedReviews.map((ra) => ra.rubric_id)), [myAssignedReviews]);
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const submissionReviews = useSubmissionReviews();
  const rubrics = useRubrics();
  const selfReviewRubricId = assignmentController.assignment.self_review_rubric_id ?? null;

  const { group: submissionGroup } = useAssignmentGroupWithMembersLoadState({
    assignment_group_id: submission.assignment_group_id
  });
  const isGroupArchived = submissionGroup?.archived_at != null;

  const lockedStaffSelfReviewIds = useMemo<ReadonlySet<number>>(() => {
    // The database refuses every change to an archived group's reviews, whoever makes it (#1278).
    if (isGroupArchived) {
      return new Set((submissionReviews ?? []).map((sr) => sr.id));
    }
    if (!isGraderOrInstructor || staffSelfReviewEditUnlocked) {
      return EMPTY_LOCKED_REVIEW_IDS;
    }
    const rubricsById = new Map(rubrics.map((r) => [r.id, r]));
    const locked = new Set<number>();
    for (const sr of submissionReviews ?? []) {
      const rubric = rubricsById.get(sr.rubric_id);
      const isSelfReviewRubric = sr.rubric_id === selfReviewRubricId || rubric?.review_round === "self-review";
      if (isSelfReviewRubric && !myAssignedRubricIds.has(sr.rubric_id)) {
        locked.add(sr.id);
      }
    }
    return locked.size === 0 ? EMPTY_LOCKED_REVIEW_IDS : locked;
  }, [
    isGroupArchived,
    isGraderOrInstructor,
    staffSelfReviewEditUnlocked,
    rubrics,
    submissionReviews,
    selfReviewRubricId,
    myAssignedRubricIds
  ]);

  const value = {
    activeReviewAssignmentId,
    setActiveReviewAssignmentId,
    activeSubmissionReviewId,
    setActiveSubmissionReviewId,
    activeRubricId,
    setActiveRubricId,
    scrollToRubricId,
    setScrollToRubricId,
    scrollToExamQuestionId,
    setScrollToExamQuestionId,
    ignoreAssignedReview: ignoreReviewParam,
    setIgnoreAssignedReview,
    staffSelfReviewEditUnlocked,
    setStaffSelfReviewEditUnlocked,
    selfReviewRubricId,
    myAssignedRubricIds,
    lockedStaffSelfReviewIds
  };

  const activeReviewAssignmentForGuard = useMemo(
    () =>
      activeReviewAssignmentId !== undefined
        ? myAssignedReviews.find((ra) => ra.id === activeReviewAssignmentId)
        : undefined,
    [activeReviewAssignmentId, myAssignedReviews]
  );

  return (
    <SubmissionGroupArchivedProvider value={isGroupArchived}>
      <SubmissionReviewContext.Provider value={value}>
        {hashRegradeRequestId !== null && activeReviewAssignmentForGuard && submission?.id != null && (
          <RegradeHashReviewScopeGuard
            key={`${hashRegradeRequestId}:${activeReviewAssignmentForGuard.id}`}
            regradeRequestId={hashRegradeRequestId}
            submissionId={submission.id}
            activeReviewAssignment={activeReviewAssignmentForGuard}
            myAssignedReviews={myAssignedReviews}
            isReady={assignmentController.isReady}
            pathname={pathname}
            searchParams={searchParams}
            wideningRef={wideningForRegradeHashRef}
          />
        )}
        {children}
      </SubmissionReviewContext.Provider>
    </SubmissionGroupArchivedProvider>
  );
}

export function useMissingRubricChecksForActiveReview() {
  const activeSubmissionReview = useActiveSubmissionReview();
  const submission = useSubmission();
  const comments = useAllCommentsForReview(activeSubmissionReview?.id);

  const rubricChecks = useRubricChecksByRubric(activeSubmissionReview?.rubric_id);
  const allCriteria = useRubricCriteriaByRubric(activeSubmissionReview?.rubric_id);
  const rubricPartsRaw = useRubricParts(activeSubmissionReview?.rubric_id ?? null);
  const rubricParts = useMemo(() => rubricPartsRaw ?? [], [rubricPartsRaw]);
  const reviewRubric = useRubricById(activeSubmissionReview?.rubric_id);
  const { group: groupRow, loaded: groupLoaded } = useAssignmentGroupWithMembersLoadState({
    assignment_group_id: submission.assignment_group_id ?? undefined
  });
  // Memoized: this was a fresh array on every render, so the useMemo below never actually memoized.
  const groupMemberProfileIds = useMemo(
    () => (groupRow?.assignment_groups_members ?? []).map((m) => m.profile_id),
    [groupRow]
  );

  const gradeTargets = useMemo(
    () =>
      gradeTargetsForSubmission({
        assignmentGroupId: submission.assignment_group_id,
        profileId: submission.profile_id,
        groupMemberProfileIds
      }),
    [submission.assignment_group_id, submission.profile_id, groupMemberProfileIds]
  );

  // Until the group's membership is known, per-student completion cannot be evaluated: the
  // underlying check degrades to "any one member's comment satisfies the whole group", which
  // produces a false all-clear.
  const rubricPartStudentAssignments =
    (activeSubmissionReview?.rubric_part_student_assignments as Record<string, string | null> | null) ?? null;

  const gradeTargetsBlocked = perStudentEvaluationBlocked({
    rubricParts,
    gradeTargets,
    gradeTargetsLoaded: groupLoaded,
    rubricPartStudentAssignments
  });

  // Group submission + assign-to-student part with nobody chosen: not completable (the server
  // refuses it too). Known as soon as the review row is, so it is reported in every branch below.
  const unassignedAtsParts = useMemo(
    () =>
      unassignedAssignToStudentParts({
        rubricParts,
        rubricPartStudentAssignments,
        isGroupSubmission: submission.assignment_group_id != null,
        rubricPartIdsInScope: null,
        reviewRound: reviewRubric?.review_round,
        gradeTargets: groupLoaded ? gradeTargets : null
      }),
    [
      rubricParts,
      rubricPartStudentAssignments,
      submission.assignment_group_id,
      reviewRubric?.review_round,
      groupLoaded,
      gradeTargets
    ]
  );

  return useMemo(() => {
    // `gradeTargetsBlocked` means "completeness cannot be evaluated", and callers turn it into a
    // permanently disabled button. It must therefore NOT be set for a rubric that simply has no
    // checks: the assignment-creation trigger inserts an empty 'Grading Rubric' and an empty
    // 'Self-Review Rubric' (20250721175659_regrading-reviews.sql), so `rubricChecks.length === 0` is
    // the steady state for those, not a loading state. Reporting it as blocked left the grader
    // staring at a spinner that never resolved, on a review with genuinely nothing missing.
    if (!activeSubmissionReview) {
      return {
        missing_required_checks: [],
        missing_optional_checks: [],
        missing_required_criteria: [],
        missing_optional_criteria: [],
        gradeTargetsBlocked: true,
        gradeTargetsLoaded: groupLoaded,
        unassigned_assign_to_student_parts: unassignedAtsParts
      };
    }

    if (!rubricChecks?.length) {
      return {
        missing_required_checks: [],
        missing_optional_checks: [],
        missing_required_criteria: [],
        missing_optional_criteria: [],
        gradeTargetsBlocked: false,
        gradeTargetsLoaded: groupLoaded,
        unassigned_assign_to_student_parts: unassignedAtsParts
      };
    }

    if (gradeTargetsBlocked) {
      // Empty lists here mean "unknown", NOT "nothing missing". Callers must read
      // gradeTargetsBlocked rather than infer completeness from the empty arrays.
      return {
        missing_required_checks: [],
        missing_optional_checks: [],
        missing_required_criteria: [],
        missing_optional_criteria: [],
        gradeTargetsBlocked: true,
        gradeTargetsLoaded: groupLoaded,
        unassigned_assign_to_student_parts: unassignedAtsParts
      };
    }

    const { missing_required_checks, missing_optional_checks, missing_required_criteria, missing_optional_criteria } =
      computeRubricGradingCompletion({
        rubricChecks: rubricChecks ?? [],
        allCriteria: allCriteria ?? [],
        rubricParts: rubricParts ?? [],
        comments,
        rubricPartStudentAssignments,
        isGroupSubmission: submission.assignment_group_id != null,
        gradeTargets,
        rubricPartIdsInScope: null
      });

    return {
      missing_required_checks,
      missing_optional_checks,
      missing_required_criteria,
      missing_optional_criteria,
      gradeTargetsBlocked: false,
      gradeTargetsLoaded: groupLoaded,
      unassigned_assign_to_student_parts: unassignedAtsParts
    };
  }, [
    activeSubmissionReview,
    rubricChecks,
    allCriteria,
    rubricParts,
    comments,
    rubricPartStudentAssignments,
    gradeTargets,
    gradeTargetsBlocked,
    groupLoaded,
    unassignedAtsParts,
    submission.assignment_group_id
  ]);
}

export function useActiveSubmissionReview() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) throw new Error("useActiveSubmissionReview must be used within a SubmissionReviewProvider");

  // Check if we're still loading data that could affect activeSubmissionReviewId
  const submission = useSubmission();
  const myAssignedReviews = useMyReviewAssignments(submission?.id);
  const assignmentController = useAssignmentController();

  // Always call the hook to avoid conditional hook calls
  const submissionReview = useSubmissionReviewOrGradingReview(ctx.activeSubmissionReviewId || -1);

  // If we have an activeReviewAssignmentId but no activeSubmissionReviewId,
  // we might still be loading the review assignment data
  const isLoadingReviewAssignment = !!(
    ctx.activeReviewAssignmentId && !myAssignedReviews.find((ra) => ra.id === ctx.activeReviewAssignmentId)
  );

  // If we don't have an activeSubmissionReviewId and we're potentially still loading,
  // return undefined instead of throwing an error
  if (!ctx.activeSubmissionReviewId) {
    if (isLoadingReviewAssignment || !assignmentController.isReady) {
      return undefined; // Still loading, don't throw error
    }
    throw new Error("No active submission review ID found");
  }

  return submissionReview;
}

/**
 * The review a grader should apply rubric checks to: the active review when it is itself writable
 * and not locked by the staff self-review guard; otherwise the submission's grading review if it is
 * writable and unlocked, or the first remaining unlocked writable review. Returns `undefined` only
 * when no unlocked writable review exists. Single source of truth so the rubric menu's check list
 * and the review a comment is saved to never diverge — applying a check from a rubric the active
 * (read-only) review doesn't belong to would otherwise mis-attribute the comment.
 */
export function useDefaultWritableSubmissionReview() {
  const submission = useSubmission();
  const activeReview = useActiveSubmissionReview();
  const writableReviews = useWritableSubmissionReviews();
  const lockedStaffSelfReviewIds = useLockedStaffSelfReviewIds();
  return useMemo(() => {
    const unlockedWritable = (writableReviews ?? []).filter((r) => !lockedStaffSelfReviewIds.has(r.id));
    if (activeReview && unlockedWritable.some((r) => r.id === activeReview.id)) {
      return activeReview;
    }
    if (submission.grading_review_id != null) {
      const gradingReview = unlockedWritable.find((r) => r.id === submission.grading_review_id);
      if (gradingReview) {
        return gradingReview;
      }
    }
    return unlockedWritable[0];
  }, [submission.grading_review_id, activeReview, writableReviews, lockedStaffSelfReviewIds]);
}

/**
 * The submission review a line-thread reply form should target.
 *
 * Preserves `useActiveSubmissionReview()` for students (including students replying on a released
 * grading review where `useWritableSubmissionReviews()` is empty or only contains an unrelated
 * incomplete self-review) and for staff whose active review is unlocked. Only when staff have a
 * locked self-review active does this fall back to an unlocked writable review (e.g. the grading
 * review) so grading-review threads remain replyable while self-review threads stay locked.
 */
export function useReplySubmissionReview() {
  const activeReview = useActiveSubmissionReview();
  const defaultWritableReview = useDefaultWritableSubmissionReview();
  const lockedStaffSelfReviewIds = useLockedStaffSelfReviewIds();
  return useMemo(() => {
    if (activeReview && lockedStaffSelfReviewIds.has(activeReview.id)) {
      return defaultWritableReview ?? activeReview;
    }
    return activeReview;
  }, [activeReview, defaultWritableReview, lockedStaffSelfReviewIds]);
}

/**
 * Submission review IDs currently locked by the staff self-review edit guard (#1029).
 * Safe outside `SubmissionReviewProvider` (returns an empty set).
 */
export function useLockedStaffSelfReviewIds(): ReadonlySet<number> {
  const ctx = useContext(SubmissionReviewContext);
  return ctx?.lockedStaffSelfReviewIds ?? EMPTY_LOCKED_REVIEW_IDS;
}

/**
 * Whether replying on an inline comment thread should be locked by the staff self-review guard.
 *
 * Scoped to the thread itself and the reply's target review so selecting a locked self-review in
 * the toolbar does NOT hide replies on grading-review threads.
 */
export function isLineThreadLockedForSelfReview(
  comments: readonly { submission_review_id?: number | null }[],
  submissionReviewId: number | undefined,
  lockedStaffSelfReviewIds: ReadonlySet<number>
): boolean {
  if (lockedStaffSelfReviewIds.size === 0) {
    return false;
  }
  if (submissionReviewId != null && lockedStaffSelfReviewIds.has(submissionReviewId)) {
    return true;
  }
  return (
    comments.length > 0 &&
    comments.every((c) => c.submission_review_id != null && lockedStaffSelfReviewIds.has(c.submission_review_id))
  );
}

export function useActiveReviewAssignmentId() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) return undefined;
  return ctx.activeReviewAssignmentId;
}

export function useActiveReviewAssignment() {
  const ctx = useContext(SubmissionReviewContext);
  return useReviewAssignment(ctx?.activeReviewAssignmentId);
}

export function useSetActiveReviewAssignmentId() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) throw new Error("useSetActiveReviewAssignmentId must be used within a SubmissionReviewProvider");
  return ctx.setActiveReviewAssignmentId;
}

export function useActiveSubmissionReviewId() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) throw new Error("useActiveSubmissionReviewId must be used within a SubmissionReviewProvider");
  return ctx.activeSubmissionReviewId;
}

export function useSetActiveSubmissionReviewId() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) throw new Error("useSetActiveSubmissionReviewId must be used within a SubmissionReviewProvider");
  return ctx.setActiveSubmissionReviewId;
}

export function useIgnoreAssignedReview() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) throw new Error("useIgnoreAssignedReview must be used within a SubmissionReviewProvider");
  return ctx.ignoreAssignedReview;
}

export function useSetIgnoreAssignedReview() {
  const ctx = useContext(SubmissionReviewContext);
  if (!ctx) throw new Error("useSetIgnoreAssignedReview must be used within a SubmissionReviewProvider");
  return ctx.setIgnoreAssignedReview;
}

/**
 * Click-through edit guard for staff viewing a student's self-review rubric (#1029).
 *
 * On assignments with both a grading rubric and a self-review rubric, staff see both rubrics in
 * the sidebar. Self-reviews are normally filled out by students, so editing is locked by default
 * for staff until they explicitly confirm a warning dialog — while still allowing instructors or
 * TAs to input values on a student's behalf when needed.
 *
 * An archived group's submission is locked for everyone, on every rubric, and can't be unlocked
 * (#1278). `isStaffOnSelfReview` is false there, so the unlock banner doesn't appear.
 */
export function useStaffSelfReviewEditLock(rubricId?: number | null) {
  const ctx = useContext(SubmissionReviewContext);
  const isGraderOrInstructor = useIsGraderOrInstructor();
  const rubric = useRubricById(rubricId);

  const isSelfReviewRubric = Boolean(
    ctx && rubricId != null && (rubricId === ctx.selfReviewRubricId || rubric?.review_round === "self-review")
  );
  const isAssignedToThisRubric = Boolean(ctx && rubricId != null && ctx.myAssignedRubricIds.has(rubricId));
  const isGroupArchived = useIsSubmissionGroupArchived();
  const isStaffOnSelfReview = Boolean(
    ctx && isGraderOrInstructor && isSelfReviewRubric && !isAssignedToThisRubric && !isGroupArchived
  );
  const isUnlocked = isStaffOnSelfReview && Boolean(ctx?.staffSelfReviewEditUnlocked);
  const isLocked = isGroupArchived || (isStaffOnSelfReview && !isUnlocked);

  const unlock = useCallback(() => {
    ctx?.setStaffSelfReviewEditUnlocked(true);
  }, [ctx]);

  const lock = useCallback(() => {
    ctx?.setStaffSelfReviewEditUnlocked(false);
  }, [ctx]);

  return {
    isStaffOnSelfReview,
    isLocked,
    isUnlocked,
    unlock,
    lock
  };
}
