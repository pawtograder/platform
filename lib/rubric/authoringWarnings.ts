import { YamlRubricToHydratedRubric } from "@/lib/rubric/parse";
import { hydratedRubricPartToYamlRubric } from "@/lib/rubric/serialize";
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

type CheckShape = Pick<HydratedRubricCheck, "is_annotation" | "points" | "data">;
type CriterionShape = Pick<
  HydratedRubricCriteria,
  "name" | "is_additive" | "is_deduction_only" | "total_points" | "min_checks_per_submission"
> & { rubric_checks: CheckShape[] };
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

export type MissingNoSubmissionPenalty = {
  /** The deduct-from-total criteria no plain check can zero, so an empty submission keeps them. */
  criteria: Array<CriterionLocation & { totalPoints: number }>;
  /** Their combined `total_points`. */
  uncoveredPoints: number;
  /**
   * The size of the "No submission" check to add: the combined `total_points` of EVERY Deduct
   * from total criterion, including ones a plain check on the criterion could zero. Graders are
   * told that applying "No submission" zeroes an empty submission, so it must not rely on them
   * also finding and applying each criterion's own zeroing check.
   */
  penaltyPoints: number;
};

/**
 * Detects a rubric where an empty submission keeps full manual credit (#1290).
 *
 * A "Deduct from total" criterion starts every submission at its `total_points`, so unless a
 * grader applies something, an empty submission scores full marks on it. A grader can zero one out
 * on an empty submission in two ways, both with a plain (non-annotation) check, since an empty
 * submission has nothing to annotate:
 *
 * - a check on the criterion itself worth at least its `total_points`; or
 * - a "Penalty only" check worth at least the combined total of the criteria not covered above,
 *   on a criterion whose `total_points` (the penalty floor) is at least as large too, in a standard
 *   part. A check in an `is_assign_to_student` part only counts against the one student it is
 *   assigned to, and one in an `is_individual_grading` part against the one student it is applied
 *   for, so on a group submission neither zeroes the credit every member shares.
 *
 * Returns null when there is nothing to cover or the rubric already covers it. When it doesn't,
 * `penaltyPoints` sizes the check to add to all Deduct from total credit, so that one check alone
 * zeroes an empty submission (CS 3100 A4 uses a single 66-point "No submission" check). The submission
 * review score is floored at 0 server-side, so a penalty larger than needed is harmless. Summing
 * every part, whatever its grading mode, sizes the penalty for the worst case.
 */
export function findMissingNoSubmissionPenalty(
  rubric: RubricShape | undefined | null
): MissingNoSubmissionPenalty | null {
  if (!rubric) return null;
  const uncovered: MissingNoSubmissionPenalty["criteria"] = [];
  const penaltyCapacities: number[] = [];
  let deductFromTotalPoints = 0;
  locate(rubric, (criterion, loc, part) => {
    const plainChecks = (criterion.rubric_checks ?? []).filter(isPlainCheck);
    const totalPoints = criterion.total_points ?? 0;
    if (isDeductFromTotalCriterion(criterion)) {
      deductFromTotalPoints += totalPoints;
      const selfZeroing = plainChecks.some((check) => maxPointsForCheck(check) >= totalPoints);
      if (!selfZeroing) uncovered.push({ ...loc, totalPoints });
    } else if (criterion.is_deduction_only && !part.is_assign_to_student && !part.is_individual_grading) {
      for (const check of plainChecks) {
        penaltyCapacities.push(Math.min(maxPointsForCheck(check), totalPoints));
      }
    }
  });
  if (uncovered.length === 0) return null;
  const uncoveredPoints = uncovered.reduce((sum, c) => sum + c.totalPoints, 0);
  if (penaltyCapacities.some((capacity) => capacity >= uncoveredPoints)) return null;
  return { criteria: uncovered, uncoveredPoints, penaltyPoints: deductFromTotalPoints };
}

/**
 * Sizes the "No submission" penalty from rubric YAML as the source editor holds it right now, so a
 * click that lands before the editor's debounced parse settles can't insert a stale amount.
 * Throws when the YAML does not parse or no longer needs the penalty.
 */
export function noSubmissionPenaltyPointsFromYaml(yamlSource: string): number {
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
  return noSubmissionPenaltyPointsOrThrow(rubric);
}

/** `penaltyPoints` for `rubric`, or throws when it no longer needs the penalty. */
export function noSubmissionPenaltyPointsOrThrow(rubric: RubricShape): number {
  const missing = findMissingNoSubmissionPenalty(rubric);
  if (!missing) {
    throw new Error(
      "The rubric no longer has Deduct from total credit that an empty submission would keep, so it needs no penalty."
    );
  }
  return missing.penaltyPoints;
}

export const NO_SUBMISSION_PART_NAME = "No submission";

/**
 * A new standard part holding one "Penalty only" criterion with a single plain "No submission"
 * check worth `points`, sized by `findMissingNoSubmissionPenalty` (`penaltyPoints`) to zero out all
 * of the rubric's "Deduct from total" credit. Ids are placeholders (<= 0), which the save RPC treats as new rows.
 */
export function buildNoSubmissionPenaltyPart(points: number, ordinal: number): HydratedRubricPart {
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
  const criterion: HydratedRubricCriteria = {
    id: -1,
    name: "No submission",
    description: null,
    exam_question_id: null,
    is_deduction_only: true,
    ordinal: 0,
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
    rubric_criteria: [criterion]
  };
}

/** Returns a copy of `rubric` with the "No submission" penalty part appended. */
export function addNoSubmissionPenaltyPart(rubric: HydratedRubric, points: number): HydratedRubric {
  const part = buildNoSubmissionPenaltyPart(points, rubric.rubric_parts.length);
  // Keep placeholder ids unique within the draft, as the GUI's add-part/add-check handlers do.
  const minPartId = rubric.rubric_parts.reduce((m, p) => Math.min(m, p.id), 0);
  part.id = minPartId - 1;
  part.rubric_id = rubric.id;
  part.class_id = rubric.class_id;
  part.assignment_id = rubric.assignment_id;
  for (const criterion of part.rubric_criteria) {
    criterion.rubric_id = rubric.id;
    criterion.class_id = rubric.class_id;
    criterion.assignment_id = rubric.assignment_id;
    criterion.rubric_part_id = part.id;
    for (const check of criterion.rubric_checks) {
      check.rubric_id = rubric.id;
      check.class_id = rubric.class_id;
      check.assignment_id = rubric.assignment_id;
      check.rubric_criteria_id = criterion.id;
    }
  }
  return { ...rubric, rubric_parts: [...rubric.rubric_parts, part] };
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
  const doc = YAML.parseDocument(yamlSource);
  if (doc.errors.length > 0) throw new Error(`The rubric YAML does not parse. Fix it first: ${doc.errors[0].message}`);
  if (!YAML.isMap(doc.contents)) throw new Error("The rubric YAML must be a mapping with a `parts` list.");
  const [partYaml] = hydratedRubricPartToYamlRubric([buildNoSubmissionPenaltyPart(points, 0)]);
  const node = doc.createNode(stripIdsAndNulls(partYaml));
  const parts = doc.get("parts");
  if (YAML.isSeq(parts)) {
    // An empty `parts: []` is a flow sequence, which would print the whole new part in flow style.
    if (parts.items.length === 0) parts.flow = false;
    parts.add(node);
  } else if (parts === undefined || parts === null) {
    doc.set("parts", doc.createNode([node]));
  } else {
    throw new Error("`parts` must be a list of parts. Fix it, then add the penalty.");
  }
  return doc.toString();
}
