import { YamlRubricToHydratedRubric } from "@/lib/rubric/parse";
import { hydratedRubricCriteriaToYamlRubric, hydratedRubricPartToYamlRubric } from "@/lib/rubric/serialize";
import * as YAML from "yaml";
import type {
  HydratedRubric,
  HydratedRubricCheck,
  HydratedRubricCriteria,
  HydratedRubricPart,
  YmlRubricType
} from "@/utils/supabase/DatabaseTypes";

/**
 * Non-blocking rubric authoring checks. Nothing here stops a save: each finding describes a rubric
 * that saves and grades fine for ordinary submissions but misbehaves for an empty one (a "Grade
 * anyway" stub, an upload that never finished, or a submission missing the file a check targets).
 */

type CheckShape = Pick<HydratedRubricCheck, "is_annotation" | "points" | "data"> &
  Partial<Pick<HydratedRubricCheck, "name" | "is_required">>;
type CriterionShape = Pick<
  HydratedRubricCriteria,
  "name" | "is_additive" | "is_deduction_only" | "total_points" | "min_checks_per_submission"
> &
  Partial<Pick<HydratedRubricCriteria, "max_checks_per_submission">> & { rubric_checks: CheckShape[] };
type RubricShape = {
  rubric_parts: Array<
    Pick<HydratedRubricPart, "name"> &
      Partial<Pick<HydratedRubricPart, "is_individual_grading" | "is_assign_to_student">> & {
        rubric_criteria: CriterionShape[];
      }
  >;
};

/** A check a grader can apply to a submission with no files: anything that isn't an annotation. */
function isPlainCheck(check: Pick<HydratedRubricCheck, "is_annotation">): boolean {
  return !check.is_annotation;
}

/**
 * True when an annotation check is individually marked `is_required: true`.
 *
 * `computeRubricGradingCompletion` checks `missing_required_checks` independently of
 * `min_checks_per_submission`, so adding a plain checkbox to the same criterion cannot satisfy an
 * individually required annotation check on an empty submission.
 */
export function isRequiredAnnotationCheck(
  check: Pick<HydratedRubricCheck, "is_annotation"> & { is_required?: boolean | null }
): boolean {
  return Boolean(check.is_annotation && check.is_required);
}

/** Individually required annotation checks on a criterion. */
export function requiredAnnotationChecks(criterion: Pick<CriterionShape, "rubric_checks">): CheckShape[] {
  return (criterion.rubric_checks ?? []).filter(isRequiredAnnotationCheck);
}

/** True when a criterion has at least one annotation check independently marked `is_required: true`. */
export function hasRequiredAnnotationChecks(criterion: Pick<CriterionShape, "rubric_checks">): boolean {
  return requiredAnnotationChecks(criterion).length > 0;
}

/** How many checks on the criterion a grader can apply to a submission with no files. */
export function plainCheckCount(criterion: Pick<CriterionShape, "rubric_checks">): number {
  return (criterion.rubric_checks ?? []).filter(isPlainCheck).length;
}

/**
 * True when a criterion requires N >= 1 checks per submission but has fewer than N plain
 * (non-annotation) checks (#1289). Annotations attach to a line of a file or to an artifact, so a
 * submission without that file can't take them, and the grading sidebar disables a plain check
 * once it is applied, so each plain check counts toward the minimum at most once. Such a
 * submission can never satisfy the minimum and its review can never be completed.
 */
export function hasTooFewPlainChecks(criterion: CriterionShape): boolean {
  const minChecks = criterion.min_checks_per_submission ?? 0;
  if (minChecks < 1) return false;
  return plainCheckCount(criterion) < minChecks;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What is wrong, in one sentence: "requires at least N checks per submission, but ...". */
export function tooFewPlainChecksProblem(minChecks: number, plainChecks: number, totalChecks: number): string {
  const requirement = `requires at least ${plural(minChecks, "check")} per submission, but`;
  if (totalChecks === 0) return `${requirement} it has no checks.`;
  if (plainChecks === 0) return `${requirement} all of its checks are annotations.`;
  return `${requirement} only ${plainChecks} of its checks ${plainChecks === 1 ? "is a plain checkbox" : "are plain checkboxes"} (the rest are annotations).`;
}

/** Why it matters, shared by the GUI criterion card and the page-level summary. */
export const TOO_FEW_PLAIN_CHECKS_REASON =
  "Annotations need a file to attach to, and a grader can apply each plain checkbox only once, so an empty submission, or one missing the file, can never meet the minimum and its review can't be completed.";

/** How to fix it for a criterion that requires `minChecks`. */
export function tooFewPlainChecksFix(minChecks: number): string {
  const target =
    minChecks === 1 ? "Make one check a plain checkbox" : `Make at least ${minChecks} checks plain checkboxes`;
  return `${target} (not annotations), such as "Not attempted" or "Missing", so a grader can still complete the review of an empty submission or one missing the file.`;
}

export function tooFewPlainChecksMessage(criterion: CriterionShape): string {
  const minChecks = criterion.min_checks_per_submission ?? 0;
  const problem = tooFewPlainChecksProblem(
    minChecks,
    plainCheckCount(criterion),
    (criterion.rubric_checks ?? []).length
  );
  return `This criterion ${problem} ${TOO_FEW_PLAIN_CHECKS_REASON} ${tooFewPlainChecksFix(minChecks)}`;
}

/** Why individually required annotation checks block completion even with plain alternatives. */
export const REQUIRED_ANNOTATION_CHECK_REASON =
  "An individually required annotation check must itself be applied to complete a review, so adding a plain checkbox to the same criterion cannot satisfy it. On an empty submission (or one missing the target file), there is nothing to annotate, so the review can never be completed.";

/** Criterion-card message for individually required annotation checks. */
export function requiredAnnotationChecksMessage(criterion: CriterionShape): string {
  const checks = (criterion.rubric_checks ?? [])
    .map((ch, idx) => ({ ch, idx }))
    .filter(({ ch }) => isRequiredAnnotationCheck(ch));
  const names = checks.map(({ ch, idx }) => `"${ch.name || `Check ${idx + 1}`}"`);
  const lead =
    names.length === 1
      ? `Check ${names[0]} is an annotation marked Required.`
      : `Checks ${names.join(", ")} are annotations marked Required.`;
  return `${lead} ${REQUIRED_ANNOTATION_CHECK_REASON} Make ${names.length === 1 ? "it" : "them"} optional (uncheck Required) or change ${names.length === 1 ? "it" : "them"} to a plain checkbox if empty submissions should be completable.`;
}

export type CriterionLocation = {
  partIndex: number;
  criterionIndex: number;
  partName: string;
  criterionName: string;
  /** Same path format as `validateRubric`, e.g. `parts[0].criteria[1]`. */
  path: string;
};

export type TooFewPlainChecksCriterion = CriterionLocation & {
  minChecks: number;
  plainChecks: number;
  totalChecks: number;
};

export type RequiredAnnotationCheck = CriterionLocation & {
  checkIndex: number;
  checkName: string;
  /** Same path format as `validateRubric`, e.g. `parts[0].criteria[1].checks[0]`. */
  checkPath: string;
};

function locate(
  rubric: RubricShape,
  visit: (criterion: CriterionShape, loc: CriterionLocation, part: RubricShape["rubric_parts"][number]) => void
): void {
  (rubric.rubric_parts ?? []).forEach((part, partIndex) => {
    (part.rubric_criteria ?? []).forEach((criterion, criterionIndex) => {
      visit(
        criterion,
        {
          partIndex,
          criterionIndex,
          partName: part.name,
          criterionName: criterion.name,
          path: `parts[${partIndex}].criteria[${criterionIndex}]`
        },
        part
      );
    });
  });
}

/** Every criterion in the rubric that `hasTooFewPlainChecks` flags, in rubric order. */
export function findCriteriaWithTooFewPlainChecks(
  rubric: RubricShape | undefined | null
): TooFewPlainChecksCriterion[] {
  if (!rubric) return [];
  const found: TooFewPlainChecksCriterion[] = [];
  locate(rubric, (criterion, loc) => {
    if (hasTooFewPlainChecks(criterion)) {
      found.push({
        ...loc,
        minChecks: criterion.min_checks_per_submission ?? 0,
        plainChecks: plainCheckCount(criterion),
        totalChecks: (criterion.rubric_checks ?? []).length
      });
    }
  });
  return found;
}

/** Every annotation check independently marked `is_required: true`, in rubric order. */
export function findRequiredAnnotationChecks(rubric: RubricShape | undefined | null): RequiredAnnotationCheck[] {
  if (!rubric) return [];
  const found: RequiredAnnotationCheck[] = [];
  locate(rubric, (criterion, loc) => {
    (criterion.rubric_checks ?? []).forEach((check, checkIndex) => {
      if (isRequiredAnnotationCheck(check)) {
        found.push({
          ...loc,
          checkIndex,
          checkName: check.name ?? "",
          checkPath: `${loc.path}.checks[${checkIndex}]`
        });
      }
    });
  });
  return found;
}

/** "Deduct from total": students start at `total_points` and applied checks subtract from it. */
export function isDeductFromTotalCriterion(criterion: CriterionShape): boolean {
  return !criterion.is_additive && !criterion.is_deduction_only && (criterion.total_points ?? 0) > 0;
}

/**
 * The most a single application of this check can be worth: the largest option when the check has
 * options (the grader's chosen option sets the points), otherwise its `points`.
 */
export function maxPointsForCheck(check: Pick<HydratedRubricCheck, "points" | "data">): number {
  const data = check.data as { options?: Array<{ points?: number | null }> } | null | undefined;
  const options = data && Array.isArray(data.options) ? data.options : [];
  if (options.length > 0) {
    return Math.max(...options.map((o) => (typeof o.points === "number" ? o.points : 0)));
  }
  return check.points ?? 0;
}

/**
 * The least a single application of this check can deduct: the smallest non-negative option when
 * the check has options, otherwise `Math.max(0, check.points ?? 0)`.
 */
export function minPointsForCheck(check: Pick<HydratedRubricCheck, "points" | "data">): number {
  const data = check.data as { options?: Array<{ points?: number | null }> } | null | undefined;
  const options = data && Array.isArray(data.options) ? data.options : [];
  if (options.length > 0) {
    return Math.min(...options.map((o) => (typeof o.points === "number" ? Math.max(0, o.points) : 0)));
  }
  return Math.max(0, check.points ?? 0);
}

/**
 * Minimum unavoidable deduction a grader MUST apply to this criterion with plain checks in order
 * to complete a review of an empty submission, capped at `criterion.total_points`.
 *
 * Counts every individually required plain check (`is_required: true`) plus, if
 * `min_checks_per_submission` exceeds the required plain check count, the smallest remaining
 * optional plain checks needed to reach that minimum. Used so a generated "No submission" penalty
 * never sums with mandatory deductions to push manual score below 0 and eat autograder credit.
 */
export function unavoidablePlainDeduction(criterion: CriterionShape): number {
  const totalPoints = Math.max(0, criterion.total_points ?? 0);
  if (totalPoints === 0) return 0;
  const plainChecks = (criterion.rubric_checks ?? []).filter(isPlainCheck);
  const requiredPlain = plainChecks.filter((ch) => Boolean(ch.is_required));
  const optionalPlain = plainChecks.filter((ch) => !ch.is_required);
  let minSum = requiredPlain.reduce((sum, ch) => sum + minPointsForCheck(ch), 0);
  const minChecks = Math.max(0, criterion.min_checks_per_submission ?? 0);
  const additionalNeeded = Math.max(0, minChecks - requiredPlain.length);
  if (additionalNeeded > 0 && optionalPlain.length > 0) {
    const smallestOptional = optionalPlain.map(minPointsForCheck).sort((a, b) => a - b);
    for (let i = 0; i < Math.min(additionalNeeded, smallestOptional.length); i++) {
      minSum += smallestOptional[i];
    }
  }
  return Math.min(totalPoints, minSum);
}

/**
 * Maximum *additional* plain-check penalty achievable on a Penalty-only criterion beyond
 * `unavoidablePlainDeduction(criterion)`, using at most one optional plain check (or the
 * minimum optional checks required, if larger) bounded by `max_checks_per_submission` and capped
 * at `total_points`.
 *
 * Subtracting `unavoidablePlainDeduction` prevents double-counting a mandatory penalty check as
 * both an unavoidable reduction and an additional covering check (a single check cannot be applied
 * twice).
 */
export function additionalPlainPenaltyCapacity(criterion: CriterionShape): number {
  const totalPoints = Math.max(0, criterion.total_points ?? 0);
  if (totalPoints === 0) return 0;
  const mandatory = unavoidablePlainDeduction(criterion);
  const plainChecks = (criterion.rubric_checks ?? []).filter(isPlainCheck);
  const requiredPlain = plainChecks.filter((ch) => Boolean(ch.is_required));
  const optionalPlain = plainChecks.filter((ch) => !ch.is_required);
  const minChecks = Math.max(0, criterion.min_checks_per_submission ?? 0);
  const maxChecks =
    criterion.max_checks_per_submission != null ? Math.max(0, criterion.max_checks_per_submission) : null;
  const neededOptional = Math.max(0, minChecks - requiredPlain.length);
  const allowedOptional =
    maxChecks != null ? Math.max(0, maxChecks - requiredPlain.length) : Math.max(1, neededOptional);
  const optionalSlots = Math.min(optionalPlain.length, allowedOptional, Math.max(1, neededOptional));
  const requiredMaxSum = requiredPlain.reduce((sum, ch) => sum + maxPointsForCheck(ch), 0);
  const optionalMaxSum = optionalPlain
    .map(maxPointsForCheck)
    .sort((a, b) => b - a)
    .slice(0, optionalSlots)
    .reduce((sum, pts) => sum + pts, 0);
  const maxAchievable = Math.min(totalPoints, requiredMaxSum + optionalMaxSum);
  return Math.max(0, maxAchievable - mandatory);
}

export type AssignToStudentPartPenalty = {
  partIndex: number;
  partName: string;
  uncoveredPoints: number;
  /** Remaining Deduct from total credit in this assign-to-student part after mandatory deductions. */
  penaltyPoints: number;
};

export type MissingNoSubmissionPenalty = {
  /** The deduct-from-total criteria no plain check can zero, so an empty submission keeps them. */
  criteria: Array<CriterionLocation & { totalPoints: number }>;
  /**
   * Per-student worst-case uncovered Deduct from total points: shared + individual uncovered
   * points plus the largest uncovered `is_assign_to_student` part (or the sum of all parts on an
   * individual assignment), net of mandatory plain deductions that completing the review already
   * requires.
   */
  uncoveredPoints: number;
  /**
   * Size of the shared standard-part "No submission" check to add: the combined remaining credit
   * (net of unavoidable mandatory plain deductions) of every Deduct from total criterion that every
   * student receives (standard + `is_individual_grading` parts, plus `is_assign_to_student` parts
   * on an individual assignment). On a group assignment, `is_assign_to_student` parts are excluded
   * so a shared penalty never deducts more than a single student's manual credit and eats
   * autograder points; they are covered per-part via `assignToStudentPenalties` instead. Zero when
   * only `is_assign_to_student` parts need coverage.
   */
  penaltyPoints: number;
  /**
   * Per-part "No submission" penalty criteria to add inside each uncovered `is_assign_to_student`
   * part on a group assignment, scoped so each penalty deducts only from the student assigned that
   * part.
   */
  assignToStudentPenalties: AssignToStudentPartPenalty[];
};

export type NoSubmissionPenaltyOptions = {
  /**
   * Whether this assignment allows groups (default `true`, matching `computeRubricPointsBreakdown`).
   * On an individual assignment (`false`), the sole submitter owns every `is_assign_to_student`
   * part, so all parts share one penalty scope. On a group assignment (`true`), each
   * `is_assign_to_student` part is scoped to one group member and must not be summed into a single
   * shared penalty (which would deduct more than any member starts with and eat autograder points).
   */
  isGroupAssignment?: boolean;
};

/**
 * Detects a rubric where an empty submission keeps full manual credit (#1290).
 *
 * A "Deduct from total" criterion starts every submission at its `total_points`, so unless a
 * grader applies something, an empty submission scores full marks on it. A grader can zero one out
 * on an empty submission in two ways, both with a plain (non-annotation) check, since an empty
 * submission has nothing to annotate:
 *
 * - a check on the criterion itself worth at least its `total_points` (or mandatory plain
 *   deductions on the criterion already equal `total_points`); or
 * - a "Penalty only" check worth at least the combined remaining uncovered credit in its scope
 *   (net of unavoidable mandatory plain deductions), on a criterion whose `total_points` (the
 *   penalty floor) is at least as large too:
 *   - For standard and `is_individual_grading` parts (which every group member receives in
 *     `_submission_review_recompute_scores`), the covering penalty must live in a standard part.
 *     A check in an `is_assign_to_student` or `is_individual_grading` part only lowers one
 *     student's score, so it cannot cover shared credit.
 *   - On a group assignment, each `is_assign_to_student` part is evaluated in its own scope: a
 *     penalty-only check inside that part covers that part's Deduct from total criteria without
 *     risking over-deducting other group members or eating autograder points. Summing multiple
 *     `is_assign_to_student` parts into one shared penalty would deduct more than any single
 *     member starts with (e.g. two 10-pt assigned parts -> -20 shared penalty against +10 manual
 *     credit per member, eating 10 autograder points).
 *
 * Returns null when there is nothing to cover or every scope is already covered.
 */
export function findMissingNoSubmissionPenalty(
  rubric: RubricShape | undefined | null,
  options: NoSubmissionPenaltyOptions = {}
): MissingNoSubmissionPenalty | null {
  if (!rubric) return null;
  const isGroup = options.isGroupAssignment ?? true;

  const sharedUncovered: MissingNoSubmissionPenalty["criteria"] = [];
  const standardPenaltyCapacities: number[] = [];
  let sharedDftPoints = 0;
  let sharedMandatoryPenalty = 0;

  type AssignPartAccumulator = {
    partIndex: number;
    partName: string;
    dftPoints: number;
    mandatoryPenalty: number;
    uncovered: MissingNoSubmissionPenalty["criteria"];
    penaltyCapacities: number[];
  };
  const assignParts = new Map<number, AssignPartAccumulator>();

  locate(rubric, (criterion, loc, part) => {
    const plainChecks = (criterion.rubric_checks ?? []).filter(isPlainCheck);
    const totalPoints = criterion.total_points ?? 0;
    const isScopedAssignPart = isGroup && Boolean(part.is_assign_to_student);

    if (isScopedAssignPart) {
      let acc = assignParts.get(loc.partIndex);
      if (!acc) {
        acc = {
          partIndex: loc.partIndex,
          partName: part.name,
          dftPoints: 0,
          mandatoryPenalty: 0,
          uncovered: [],
          penaltyCapacities: []
        };
        assignParts.set(loc.partIndex, acc);
      }
      if (isDeductFromTotalCriterion(criterion)) {
        const mandatoryDeduction = unavoidablePlainDeduction(criterion);
        const remainingCredit = Math.max(0, totalPoints - mandatoryDeduction);
        acc.dftPoints += remainingCredit;
        if (remainingCredit > 0) {
          const selfZeroing = plainChecks.some((check) => maxPointsForCheck(check) >= totalPoints);
          if (!selfZeroing) acc.uncovered.push({ ...loc, totalPoints: remainingCredit });
        }
      } else if (criterion.is_deduction_only) {
        acc.mandatoryPenalty += unavoidablePlainDeduction(criterion);
        acc.penaltyCapacities.push(additionalPlainPenaltyCapacity(criterion));
      }
      return;
    }

    if (isDeductFromTotalCriterion(criterion)) {
      const mandatoryDeduction = unavoidablePlainDeduction(criterion);
      const remainingCredit = Math.max(0, totalPoints - mandatoryDeduction);
      sharedDftPoints += remainingCredit;
      if (remainingCredit > 0) {
        const selfZeroing = plainChecks.some((check) => maxPointsForCheck(check) >= totalPoints);
        if (!selfZeroing) sharedUncovered.push({ ...loc, totalPoints: remainingCredit });
      }
    } else if (criterion.is_deduction_only) {
      if (!part.is_assign_to_student && !part.is_individual_grading) {
        sharedMandatoryPenalty += unavoidablePlainDeduction(criterion);
        standardPenaltyCapacities.push(additionalPlainPenaltyCapacity(criterion));
      } else if (part.is_individual_grading) {
        // Every group member receives is_individual_grading criteria independently, so an
        // unavoidable mandatory penalty-only check here lowers every member's starting manual score.
        // Optional checks in an individual-grading part still do not count as shared coverage.
        sharedMandatoryPenalty += unavoidablePlainDeduction(criterion);
      } else if (!isGroup && part.is_assign_to_student) {
        // On an individual assignment, the sole submitter owns assign_to_student parts too.
        sharedMandatoryPenalty += unavoidablePlainDeduction(criterion);
      }
    }
  });

  const sharedUncoveredPoints = Math.max(
    0,
    sharedUncovered.reduce((sum, c) => sum + c.totalPoints, 0) - sharedMandatoryPenalty
  );
  const sharedNetDftPoints = Math.max(0, sharedDftPoints - sharedMandatoryPenalty);
  const sharedNeedsPenalty =
    sharedUncoveredPoints > 0 &&
    sharedNetDftPoints > 0 &&
    !standardPenaltyCapacities.some((capacity) => capacity >= sharedUncoveredPoints);

  const assignToStudentPenalties: AssignToStudentPartPenalty[] = [];
  const uncoveredAssignCriteria: MissingNoSubmissionPenalty["criteria"] = [];
  for (const acc of assignParts.values()) {
    if (acc.uncovered.length === 0) continue;
    const partUncoveredPoints = Math.max(
      0,
      acc.uncovered.reduce((sum, c) => sum + c.totalPoints, 0) - acc.mandatoryPenalty
    );
    const partNetDftPoints = Math.max(0, acc.dftPoints - acc.mandatoryPenalty);
    if (partUncoveredPoints <= 0 || partNetDftPoints <= 0) continue;
    if (acc.penaltyCapacities.some((capacity) => capacity >= partUncoveredPoints)) continue;
    assignToStudentPenalties.push({
      partIndex: acc.partIndex,
      partName: acc.partName,
      uncoveredPoints: partUncoveredPoints,
      penaltyPoints: partNetDftPoints
    });
    uncoveredAssignCriteria.push(...acc.uncovered);
  }

  if (!sharedNeedsPenalty && assignToStudentPenalties.length === 0) return null;

  const criteria = [...(sharedNeedsPenalty ? sharedUncovered : []), ...uncoveredAssignCriteria].sort(
    (a, b) => a.partIndex - b.partIndex || a.criterionIndex - b.criterionIndex
  );

  const maxAssignUncovered =
    assignToStudentPenalties.length > 0 ? Math.max(...assignToStudentPenalties.map((p) => p.uncoveredPoints)) : 0;
  const uncoveredPoints = (sharedNeedsPenalty ? sharedUncoveredPoints : 0) + maxAssignUncovered;

  return {
    criteria,
    uncoveredPoints,
    penaltyPoints: sharedNeedsPenalty ? sharedNetDftPoints : 0,
    assignToStudentPenalties
  };
}

/**
 * Computes the penalty plan from rubric YAML as the source editor holds it right now, so a click
 * that lands before the editor's debounced parse settles can't insert a stale amount.
 * Throws when the YAML does not parse or no longer needs a penalty.
 */
export function noSubmissionPenaltyPlanFromYaml(
  yamlSource: string,
  options: NoSubmissionPenaltyOptions = {}
): MissingNoSubmissionPenalty {
  let rubric: HydratedRubric;
  try {
    ({ rubric } = YamlRubricToHydratedRubric(YAML.parse(yamlSource) as YmlRubricType, {
      assignment_id: 0,
      is_private: false,
      review_round: "grading-review"
    }));
  } catch (e) {
    throw new Error(`The rubric YAML does not parse. Fix it first: ${e instanceof Error ? e.message : String(e)}`);
  }
  return noSubmissionPenaltyPlanOrThrow(rubric, options);
}

/** The penalty plan for `rubric`, or throws when it no longer needs a penalty. */
export function noSubmissionPenaltyPlanOrThrow(
  rubric: RubricShape,
  options: NoSubmissionPenaltyOptions = {}
): MissingNoSubmissionPenalty {
  const missing = findMissingNoSubmissionPenalty(rubric, options);
  if (!missing) {
    throw new Error(
      "The rubric no longer has Deduct from total credit that an empty submission would keep, so it needs no penalty."
    );
  }
  return missing;
}

/**
 * Sizes the shared "No submission" penalty from rubric YAML as the source editor holds it right now.
 * Throws when the YAML does not parse or no longer needs the penalty.
 */
export function noSubmissionPenaltyPointsFromYaml(
  yamlSource: string,
  options: NoSubmissionPenaltyOptions = {}
): number {
  return noSubmissionPenaltyPlanFromYaml(yamlSource, options).penaltyPoints;
}

/** Shared `penaltyPoints` for `rubric`, or throws when it no longer needs the penalty. */
export function noSubmissionPenaltyPointsOrThrow(
  rubric: RubricShape,
  options: NoSubmissionPenaltyOptions = {}
): number {
  return noSubmissionPenaltyPlanOrThrow(rubric, options).penaltyPoints;
}

export const NO_SUBMISSION_PART_NAME = "No submission";

/**
 * A single "Penalty only" criterion with one plain "No submission" check worth `points`.
 * Ids are placeholders (<= 0), which the save RPC treats as new rows.
 */
export function buildNoSubmissionPenaltyCriterion(points: number, ordinal: number): HydratedRubricCriteria {
  const check: HydratedRubricCheck = {
    id: -1,
    name: "No submission",
    description:
      "Apply when the submission is empty or has nothing to grade, so it does not keep the full credit that Deduct from total criteria start with.",
    exam_question_id: null,
    ordinal: 0,
    rubric_id: 0,
    assignment_id: 0,
    class_id: 0,
    created_at: "",
    data: null,
    rubric_criteria_id: 0,
    file: null,
    artifact: null,
    group: null,
    is_annotation: false,
    is_comment_required: false,
    is_required: false,
    max_annotations: null,
    points,
    annotation_target: null,
    student_visibility: "if_applied",
    kpi_category: null
  };
  return {
    id: -1,
    name: "No submission",
    description: null,
    exam_question_id: null,
    is_deduction_only: true,
    ordinal,
    rubric_id: 0,
    assignment_id: 0,
    class_id: 0,
    created_at: "",
    data: null,
    rubric_part_id: 0,
    is_additive: false,
    total_points: points,
    max_checks_per_submission: null,
    min_checks_per_submission: null,
    rubric_checks: [check]
  };
}

/**
 * A new standard part holding one "Penalty only" criterion with a single plain "No submission"
 * check worth `points`, sized by `findMissingNoSubmissionPenalty` (`penaltyPoints`) to zero out all
 * of the rubric's shared/individual "Deduct from total" credit. Ids are placeholders (<= 0), which
 * the save RPC treats as new rows.
 */
export function buildNoSubmissionPenaltyPart(points: number, ordinal: number): HydratedRubricPart {
  return {
    id: -1,
    name: NO_SUBMISSION_PART_NAME,
    description: null,
    exam_question_id: null,
    ordinal,
    rubric_id: 0,
    class_id: 0,
    created_at: "",
    data: undefined,
    assignment_id: 0,
    is_individual_grading: false,
    is_assign_to_student: false,
    rubric_criteria: [buildNoSubmissionPenaltyCriterion(points, 0)]
  };
}

/** Returns a copy of `rubric` with the "No submission" penalty part appended. */
export function addNoSubmissionPenaltyPart(rubric: HydratedRubric, points: number): HydratedRubric {
  return addNoSubmissionPenalty(rubric, { penaltyPoints: points, assignToStudentPenalties: [] });
}

/**
 * Returns a copy of `rubric` with every penalty in `plan` applied:
 * - Each uncovered `is_assign_to_student` part gets a scoped "No submission" penalty-only criterion
 *   inside that part (so it deducts only from the student assigned that part).
 * - If `plan.penaltyPoints > 0`, a standard "No submission" part is appended for shared/individual
 *   Deduct from total credit.
 */
export function addNoSubmissionPenalty(
  rubric: HydratedRubric,
  plan: Pick<MissingNoSubmissionPenalty, "penaltyPoints" | "assignToStudentPenalties">
): HydratedRubric {
  let nextPartId = rubric.rubric_parts.reduce((m, p) => Math.min(m, p.id), 0);
  let nextCriterionId = rubric.rubric_parts.reduce(
    (m, p) => p.rubric_criteria.reduce((cm, c) => Math.min(cm, c.id), m),
    0
  );
  let nextCheckId = rubric.rubric_parts.reduce(
    (m, p) => p.rubric_criteria.reduce((cm, c) => c.rubric_checks.reduce((km, ch) => Math.min(km, ch.id), cm), m),
    0
  );

  const assignByPartIndex = new Map(plan.assignToStudentPenalties.map((p) => [p.partIndex, p.penaltyPoints]));
  const nextParts: HydratedRubricPart[] = rubric.rubric_parts.map((existingPart, partIndex) => {
    const partPenalty = assignByPartIndex.get(partIndex);
    if (!partPenalty || partPenalty <= 0) return existingPart;
    const criterion = buildNoSubmissionPenaltyCriterion(partPenalty, existingPart.rubric_criteria.length);
    nextCriterionId -= 1;
    criterion.id = nextCriterionId;
    criterion.rubric_id = rubric.id;
    criterion.class_id = rubric.class_id;
    criterion.assignment_id = rubric.assignment_id;
    criterion.rubric_part_id = existingPart.id;
    for (const check of criterion.rubric_checks) {
      nextCheckId -= 1;
      check.id = nextCheckId;
      check.rubric_id = rubric.id;
      check.class_id = rubric.class_id;
      check.assignment_id = rubric.assignment_id;
      check.rubric_criteria_id = criterion.id;
    }
    return { ...existingPart, rubric_criteria: [...existingPart.rubric_criteria, criterion] };
  });

  if (plan.penaltyPoints > 0) {
    const part = buildNoSubmissionPenaltyPart(plan.penaltyPoints, nextParts.length);
    nextPartId -= 1;
    part.id = nextPartId;
    part.rubric_id = rubric.id;
    part.class_id = rubric.class_id;
    part.assignment_id = rubric.assignment_id;
    for (const criterion of part.rubric_criteria) {
      nextCriterionId -= 1;
      criterion.id = nextCriterionId;
      criterion.rubric_id = rubric.id;
      criterion.class_id = rubric.class_id;
      criterion.assignment_id = rubric.assignment_id;
      criterion.rubric_part_id = part.id;
      for (const check of criterion.rubric_checks) {
        nextCheckId -= 1;
        check.id = nextCheckId;
        check.rubric_id = rubric.id;
        check.class_id = rubric.class_id;
        check.assignment_id = rubric.assignment_id;
        check.rubric_criteria_id = criterion.id;
      }
    }
    nextParts.push(part);
  }

  return { ...rubric, rubric_parts: nextParts };
}

/** Drops `id` keys and null/undefined values so the snippet reads like hand-written YAML. */
function stripIdsAndNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripIdsAndNulls);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === "id" || v === null || v === undefined) continue;
      out[key] = stripIdsAndNulls(v);
    }
    return out;
  }
  return value;
}

/**
 * Source-mode counterpart of `addNoSubmissionPenaltyPart`: appends the part to the YAML's `parts`
 * list through the document API, so the author's existing text, comments and ordering survive.
 * Throws, leaving the author's text untouched, if the YAML does not parse, is not a mapping, or has
 * a `parts` key that is something other than a list (it creates `parts` only when it is absent or
 * null, so a malformed one is never replaced by a list holding just the penalty).
 */
export function appendNoSubmissionPenaltyPartToYaml(yamlSource: string, points: number): string {
  return appendNoSubmissionPenaltyToYaml(yamlSource, { penaltyPoints: points, assignToStudentPenalties: [] });
}

/**
 * Source-mode counterpart of `addNoSubmissionPenalty`: applies per-part penalties inside uncovered
 * `is_assign_to_student` parts and/or appends a shared standard "No submission" part while keeping
 * existing comments and formatting intact.
 */
export function appendNoSubmissionPenaltyToYaml(
  yamlSource: string,
  plan: Pick<MissingNoSubmissionPenalty, "penaltyPoints" | "assignToStudentPenalties">
): string {
  const doc = YAML.parseDocument(yamlSource);
  if (doc.errors.length > 0) throw new Error(`The rubric YAML does not parse. Fix it first: ${doc.errors[0].message}`);
  if (!YAML.isMap(doc.contents)) throw new Error("The rubric YAML must be a mapping with a `parts` list.");

  const parts = doc.get("parts");
  if (plan.assignToStudentPenalties.length > 0) {
    if (!YAML.isSeq(parts)) {
      throw new Error("`parts` must be a list of parts. Fix it, then add the penalty.");
    }
    for (const entry of plan.assignToStudentPenalties) {
      if (entry.penaltyPoints <= 0) continue;
      const partNode = parts.items[entry.partIndex];
      if (!YAML.isMap(partNode)) {
        throw new Error(`Part ${entry.partIndex + 1} must be a mapping with a \`criteria\` list.`);
      }
      const [critYaml] = hydratedRubricCriteriaToYamlRubric([
        buildNoSubmissionPenaltyCriterion(entry.penaltyPoints, 0)
      ]);
      const critNode = doc.createNode(stripIdsAndNulls(critYaml));
      const criteria = partNode.get("criteria");
      if (YAML.isSeq(criteria)) {
        if (criteria.items.length === 0) criteria.flow = false;
        criteria.add(critNode);
      } else if (criteria === undefined || criteria === null) {
        partNode.set("criteria", doc.createNode([critNode]));
      } else {
        throw new Error(`Part ${entry.partIndex + 1}'s \`criteria\` must be a list.`);
      }
    }
  }

  if (plan.penaltyPoints > 0) {
    const [partYaml] = hydratedRubricPartToYamlRubric([buildNoSubmissionPenaltyPart(plan.penaltyPoints, 0)]);
    const node = doc.createNode(stripIdsAndNulls(partYaml));
    if (YAML.isSeq(parts)) {
      // An empty `parts: []` is a flow sequence, which would print the whole new part in flow style.
      if (parts.items.length === 0) parts.flow = false;
      parts.add(node);
    } else if (parts === undefined || parts === null) {
      doc.set("parts", doc.createNode([node]));
    } else {
      throw new Error("`parts` must be a list of parts. Fix it, then add the penalty.");
    }
  }

  return doc.toString();
}
