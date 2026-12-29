import type { RubricChecks, RubricCriteria, RubricPart } from "@/utils/supabase/DatabaseTypes";

/** Comment shape needed for completion heuristics (matches file / submission / artifact comments). */
export type RubricGradingComment = {
  rubric_check_id: number | null | undefined;
  target_student_profile_id?: string | null;
};

/**
 * No student gets this part's points: the grader chose "Skip" (key present, value null) or has not
 * chosen yet (key missing, or ''). Either way its checks are not required.
 */
function partHasNoAssignedStudent(
  partId: number,
  assignments: Record<string, string | null> | null | undefined
): boolean {
  const v = assignments?.[String(partId)];
  return v == null || v === "";
}

/**
 * The grader has not made a choice for this part yet: the key is missing (or ''). An explicit
 * "Skip" is stored as the key with a null value and is a choice. Mirrors
 * `_unassigned_assign_to_student_parts` on the server.
 */
export function partAssignToStudentUnchosen(
  partId: number,
  assignments: Partial<Record<string, string | null>> | null | undefined
): boolean {
  const key = String(partId);
  if (!assignments || !Object.prototype.hasOwnProperty.call(assignments, key)) {
    return true;
  }
  return assignments[key] === "";
}

/**
 * The grader's choice for this part is not a valid decision: no choice yet (key missing, or ''), or
 * a student who is no longer one of `gradeTargets` (they left the group, so the part would award
 * nobody in it). An explicit "Skip" (key present, value null) is always a decision. Pass
 * `gradeTargets: null` when membership is not known yet; a stored student is then taken at face
 * value rather than reported as unresolved. Mirrors `_unassigned_assign_to_student_parts`.
 */
export function partAssignToStudentUnresolved(
  partId: number,
  assignments: Partial<Record<string, string | null>> | null | undefined,
  gradeTargets: string[] | null
): boolean {
  if (partAssignToStudentUnchosen(partId, assignments)) {
    return true;
  }
  const value = assignments![String(partId)];
  if (value == null) {
    return false;
  }
  return gradeTargets !== null && !gradeTargets.includes(value);
}

/**
 * Whether the grading sidebar renders the assign-to-student selector (group members plus "Skip")
 * for this part. On a group submission it is shown as soon as membership has loaded, even when the
 * group has no members left: `unassignedAssignToStudentParts` and the server still require a
 * decision there, and an explicit Skip is the one the grader can make. On a solo submission the part
 * belongs to the submitter, so it renders as an ordinary part.
 */
export function showAssignToStudentSelector(input: {
  part: Pick<RubricPart, "is_assign_to_student">;
  isGroupSubmission: boolean;
  groupMembersLoaded: boolean;
}): boolean {
  return Boolean(input.part.is_assign_to_student) && input.isGroupSubmission && input.groupMembersLoaded;
}

/**
 * Assign-to-student parts that block completion: on a GROUP submission, in a staff review round
 * (anything but `self-review`), every `is_assign_to_student` part in scope where the grader has
 * neither chosen a current group member nor chosen "Skip" (see `partAssignToStudentUnresolved`).
 * An unnoticed part would otherwise silently award its points to no one; an explicit Skip says the
 * part applies to no one, so it does not block. On a non-group submission the part belongs to the
 * sole submitter, so nothing blocks. A self-review's reviewer is a student who is not necessarily
 * offered the choice, so that round never blocks on it. Mirrors `_unassigned_assign_to_student_parts`
 * on the server, which `validate_review_assignment_completion`, `_submission_review_is_completable`,
 * the auto-complete trigger and the submission_reviews completion trigger all consult.
 *
 * On a group submission the completion calculation below skips an unchosen part's checks: they are
 * not listed as missing, because the grader has to pick the student first and this list says so.
 */
export function unassignedAssignToStudentParts(input: {
  rubricParts: RubricPart[];
  rubricPartStudentAssignments: Record<string, string | null> | null | undefined;
  isGroupSubmission: boolean;
  /** Same convention as `computeRubricGradingCompletion`: null = entire rubric. */
  rubricPartIdsInScope: number[] | null;
  /** `rubrics.review_round` of the review's rubric. `self-review` never blocks. */
  reviewRound: string | null | undefined;
  /** Current group members, or null while membership is still loading. */
  gradeTargets: string[] | null;
}): RubricPart[] {
  if (!input.isGroupSubmission || input.reviewRound === "self-review") {
    return [];
  }
  const scope = input.rubricPartIdsInScope === null ? null : new Set(input.rubricPartIdsInScope);
  return input.rubricParts
    .filter(
      (p) =>
        p.is_assign_to_student &&
        (scope === null || scope.has(p.id)) &&
        partAssignToStudentUnresolved(p.id, input.rubricPartStudentAssignments, input.gradeTargets)
    )
    .sort((a, b) => a.ordinal - b.ordinal || a.id - b.id);
}

/** Tooltip/dialog text for `unassignedAssignToStudentParts`, worded like the server's exception. */
export function unassignedAssignToStudentMessage(parts: Pick<RubricPart, "id" | "name">[]): string {
  const names = parts.map((p) => (p.name?.trim() ? p.name.trim() : `Part #${p.id}`));
  const subject = names.length === 1 ? `part "${names[0]}"` : `parts ${names.map((n) => `"${n}"`).join(", ")}`;
  return `Choose a group member for ${subject}, or choose "Skip" if ${
    names.length === 1 ? "it applies" : "they apply"
  } to no one, before completing.`;
}

function partForCriteria(criteria: RubricCriteria, parts: RubricPart[]): RubricPart | undefined {
  return parts.find((p) => p.id === criteria.rubric_part_id);
}

/** Profile IDs that receive per-student rubric checks (mirrors _grade_targets_for_submission). */
export function gradeTargetsForSubmission(input: {
  assignmentGroupId: number | null | undefined;
  profileId: string | null | undefined;
  groupMemberProfileIds: string[];
}): string[] {
  if (input.assignmentGroupId != null) {
    if (input.groupMemberProfileIds.length > 0) {
      return [...new Set(input.groupMemberProfileIds)];
    }
    return [];
  }
  if (input.profileId) {
    return [input.profileId];
  }
  return [];
}

/**
 * The student a comment counts for. On a submission without a group, a comment with no target
 * belongs to the sole submitter (`soleTarget`), as in `_submission_review_recompute_scores` and the
 * server's completion validators. Legacy rows written while the target triggers were disabled have
 * a NULL target; without this fallback a check would score for the student and still be reported
 * missing. On a group submission `soleTarget` is null and the raw target is used.
 */
function commentTarget(comment: RubricGradingComment, soleTarget: string | null): string | null {
  return comment.target_student_profile_id ?? soleTarget;
}

function checkHasCommentForMode(
  checkId: number,
  comments: RubricGradingComment[],
  part: RubricPart | undefined,
  targets: string[],
  soleTarget: string | null,
  isSkipped: (part: RubricPart) => boolean
): boolean {
  if (!part) {
    return comments.some((c) => c.rubric_check_id === checkId);
  }
  if (part.is_assign_to_student) {
    // No student on a group submission (skipped, or not chosen yet): nothing to check. A part not
    // chosen yet blocks completion through unassignedAssignToStudentParts. On a solo submission the part is the
    // submitter's, so isSkipped is false and its checks apply (as on the server).
    if (isSkipped(part)) {
      return true;
    }
    return comments.some((c) => c.rubric_check_id === checkId);
  }
  if (part.is_individual_grading && targets.length > 0) {
    return targets.every((tid) =>
      comments.some((c) => c.rubric_check_id === checkId && commentTarget(c, soleTarget) === tid)
    );
  }
  if (part.is_individual_grading) {
    return comments.some((c) => c.rubric_check_id === checkId);
  }
  return comments.some((c) => c.rubric_check_id === checkId);
}

function countDistinctChecksAppliedForCriteria(
  checksForCriteria: RubricChecks[],
  comments: RubricGradingComment[],
  part: RubricPart | undefined,
  targets: string[],
  soleTarget: string | null,
  isSkipped: (part: RubricPart) => boolean
): number {
  if (!part) {
    return checksForCriteria.filter((check) => comments.some((c) => c.rubric_check_id === check.id)).length;
  }
  if (isSkipped(part)) {
    return 0;
  }
  if (part.is_individual_grading && targets.length > 0) {
    return Math.min(
      ...targets.map(
        (tid) =>
          checksForCriteria.filter((check) =>
            comments.some((c) => c.rubric_check_id === check.id && commentTarget(c, soleTarget) === tid)
          ).length
      )
    );
  }
  return checksForCriteria.filter((check) => comments.some((c) => c.rubric_check_id === check.id)).length;
}

export type CriteriaEvaluationItem = {
  criteria: RubricCriteria;
  check_count_applied: number;
};

export function computeRubricGradingCompletion(input: {
  rubricChecks: RubricChecks[];
  allCriteria: RubricCriteria[];
  rubricParts: RubricPart[];
  comments: RubricGradingComment[];
  rubricPartStudentAssignments: Record<string, string | null> | null | undefined;
  /**
   * `submissions.assignment_group_id != null`. On a solo submission the submitter owns every
   * assign-to-student part, so an unassigned one is graded like an assigned one (not skipped).
   */
  isGroupSubmission: boolean;
  gradeTargets: string[];
  /**
   * null = entire rubric (e.g. complete submission review).
   * array (possibly empty) = only these rubric part ids (e.g. review assignment); empty means nothing in scope.
   */
  rubricPartIdsInScope: number[] | null;
}): {
  missing_required_checks: RubricChecks[];
  missing_optional_checks: RubricChecks[];
  missing_required_criteria: CriteriaEvaluationItem[];
  missing_optional_criteria: CriteriaEvaluationItem[];
  criteriaEvaluation: CriteriaEvaluationItem[];
} {
  const {
    rubricChecks,
    allCriteria,
    rubricParts,
    comments,
    rubricPartStudentAssignments,
    isGroupSubmission,
    gradeTargets,
    rubricPartIdsInScope
  } = input;

  // Mirrors the server's `is_assign_to_student AND v_is_group AND <unassigned>` skip.
  const isSkipped = (part: RubricPart) =>
    isGroupSubmission && part.is_assign_to_student && partHasNoAssignedStudent(part.id, rubricPartStudentAssignments);

  // A solo submission's grade targets are exactly its submitter (gradeTargetsForSubmission), the
  // student the server's `v_sole_target` names.
  const soleTarget = !isGroupSubmission && gradeTargets.length === 1 ? gradeTargets[0] : null;

  const scope: Set<number> | null = rubricPartIdsInScope === null ? null : new Set(rubricPartIdsInScope);

  const checksInScope =
    scope === null
      ? rubricChecks
      : rubricChecks.filter((ch) => {
          const crit = allCriteria.find((c) => c.id === ch.rubric_criteria_id);
          return crit !== undefined && scope.has(crit.rubric_part_id);
        });

  const criteriaInScope = scope === null ? allCriteria : allCriteria.filter((c) => scope.has(c.rubric_part_id));

  const criteriaEvaluation: CriteriaEvaluationItem[] = criteriaInScope.map((criteria) => {
    const checksForCriteria = rubricChecks.filter((check) => check.rubric_criteria_id === criteria.id);
    const part = partForCriteria(criteria, rubricParts);
    const check_count_applied = countDistinctChecksAppliedForCriteria(
      checksForCriteria,
      comments,
      part,
      gradeTargets,
      soleTarget,
      isSkipped
    );
    return { criteria, check_count_applied };
  });

  const criteriaSkipped = (criteria: RubricCriteria) => {
    const p = partForCriteria(criteria, rubricParts);
    return !!p && isSkipped(p);
  };

  const saturatedCriteria = criteriaEvaluation.filter((item) => {
    if (criteriaSkipped(item.criteria)) return false;
    const max = item.criteria.max_checks_per_submission;
    if (max == null) return false;
    return item.check_count_applied === max;
  });

  const missing_required_checks = checksInScope.filter((check) => {
    if (!check.is_required) return false;
    const criteria = allCriteria.find((c) => c.id === check.rubric_criteria_id);
    const part = criteria ? partForCriteria(criteria, rubricParts) : undefined;
    return !checkHasCommentForMode(check.id, comments, part, gradeTargets, soleTarget, isSkipped);
  });

  const missing_optional_checks = checksInScope.filter((check) => {
    if (check.is_required) return false;
    const criteria = allCriteria.find((c) => c.id === check.rubric_criteria_id);
    if (!criteria) return false;
    const part = partForCriteria(criteria, rubricParts);
    if (part && isSkipped(part)) {
      return false;
    }
    const applied = checkHasCommentForMode(check.id, comments, part, gradeTargets, soleTarget, isSkipped);
    if (applied) return false;
    return !saturatedCriteria.some((item) => item.criteria.id === check.rubric_criteria_id);
  });

  const missing_required_criteria = criteriaEvaluation.filter(
    (item) =>
      !criteriaSkipped(item.criteria) &&
      item.criteria.min_checks_per_submission !== null &&
      item.check_count_applied < item.criteria.min_checks_per_submission
  );

  const missing_optional_criteria = criteriaEvaluation.filter(
    (item) =>
      !criteriaSkipped(item.criteria) &&
      item.criteria.min_checks_per_submission === null &&
      item.check_count_applied === 0
  );

  return {
    missing_required_checks,
    missing_optional_checks,
    missing_required_criteria,
    missing_optional_criteria,
    criteriaEvaluation
  };
}

/**
 * Can per-student completion be evaluated at all right now?
 *
 * When a rubric has per-student parts but the grade targets are unknown — because the group's
 * membership has not loaded, or the group genuinely has no members — `checkHasCommentForMode`
 * falls through to its weakest branch and counts a per-student required check as satisfied if ANY
 * single member has it. The missing-checks lists then come back short or empty, and the toolbar
 * reports "All checks have been applied" on a review where most students have been graded for
 * nothing. Callers should block instead of trusting that answer.
 */
export function perStudentEvaluationBlocked(input: {
  rubricParts: RubricPart[];
  gradeTargets: string[];
  gradeTargetsLoaded: boolean;
  /**
   * The same map `computeRubricGradingCompletion` reads. Required for the two to agree: an
   * `is_assign_to_student` part with nobody assigned has no student to look up, so it must not make
   * this report "membership unknown". On a solo submission the part is the submitter's and its
   * checks are counted submission-wide, which needs no target lookup; on a group submission it
   * blocks completion for a different, actionable reason, reported by
   * `unassignedAssignToStudentParts` ("assign this part"), not by this "cannot evaluate" flag.
   */
  rubricPartStudentAssignments: Record<string, string | null> | null | undefined;
}): boolean {
  // `is_individual_grading` always needs targets — there is no per-part opt-out for it.
  // `is_assign_to_student` only needs them when somebody is actually assigned (an absent or empty
  // assignment is what `partHasNoAssignedStudent` detects); see the note on the map above.
  const hasPerStudentParts = input.rubricParts.some(
    (p) =>
      p.is_individual_grading ||
      (p.is_assign_to_student && !partHasNoAssignedStudent(p.id, input.rubricPartStudentAssignments))
  );
  if (!hasPerStudentParts) {
    return false;
  }
  return !input.gradeTargetsLoaded || input.gradeTargets.length === 0;
}
