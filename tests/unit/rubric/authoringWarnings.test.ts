import {
  addNoSubmissionPenalty,
  addNoSubmissionPenaltyPart,
  additionalPlainPenaltyCapacity,
  appendNoSubmissionPenaltyPartToYaml,
  appendNoSubmissionPenaltyToYaml,
  buildNoSubmissionPenaltyPart,
  findCriteriaWithTooFewPlainChecks,
  findMissingNoSubmissionPenalty,
  findRequiredAnnotationChecks,
  hasRequiredAnnotationChecks,
  hasTooFewPlainChecks,
  isDeductFromTotalCriterion,
  isRequiredAnnotationCheck,
  maxPointsForCheck,
  minPointsForCheck,
  NO_SUBMISSION_PART_NAME,
  noSubmissionPenaltyPlanFromYaml,
  noSubmissionPenaltyPointsFromYaml,
  noSubmissionPenaltyPointsOrThrow,
  plainCheckCount,
  REQUIRED_ANNOTATION_CHECK_REASON,
  requiredAnnotationChecksMessage,
  TOO_FEW_PLAIN_CHECKS_REASON,
  tooFewPlainChecksFix,
  tooFewPlainChecksMessage,
  tooFewPlainChecksProblem,
  unavoidablePlainDeduction
} from "@/lib/rubric/authoringWarnings";
import { YamlRubricToHydratedRubric } from "@/lib/rubric/parse";
import type {
  HydratedRubric,
  HydratedRubricCheck,
  HydratedRubricCriteria,
  HydratedRubricPart,
  YmlRubricType
} from "@/utils/supabase/DatabaseTypes";
import * as YAML from "yaml";

function check(overrides: Partial<HydratedRubricCheck> = {}): HydratedRubricCheck {
  return {
    id: 1,
    name: "check",
    is_annotation: false,
    points: 1,
    data: null,
    ...overrides
  } as HydratedRubricCheck;
}

function criterion(overrides: Partial<HydratedRubricCriteria> = {}): HydratedRubricCriteria {
  return {
    id: 1,
    name: "criterion",
    is_additive: true,
    is_deduction_only: false,
    total_points: 10,
    min_checks_per_submission: null,
    max_checks_per_submission: null,
    rubric_checks: [check()],
    ...overrides
  } as HydratedRubricCriteria;
}

function part(criteria: HydratedRubricCriteria[], overrides: Partial<HydratedRubricPart> = {}): HydratedRubricPart {
  return { id: 1, name: "Part", rubric_criteria: criteria, ...overrides } as HydratedRubricPart;
}

function rubric(parts: HydratedRubricPart[]): HydratedRubric {
  return { id: 7, class_id: 3, assignment_id: 5, name: "R", rubric_parts: parts } as HydratedRubric;
}

const annotation = (overrides: Partial<HydratedRubricCheck> = {}) =>
  check({ is_annotation: true, max_annotations: 3, ...overrides });

const deductFromTotal = (total: number, checks: HydratedRubricCheck[] = [annotation({ points: 2 })]) =>
  criterion({
    name: `DFT ${total}`,
    is_additive: false,
    is_deduction_only: false,
    total_points: total,
    rubric_checks: checks
  });

const penaltyOnly = (total: number, checks: HydratedRubricCheck[]) =>
  criterion({
    name: "Penalty",
    is_additive: false,
    is_deduction_only: true,
    total_points: total,
    rubric_checks: checks
  });

describe("hasTooFewPlainChecks (#1289)", () => {
  it("flags a required criterion whose checks are all annotations", () => {
    expect(
      hasTooFewPlainChecks(
        criterion({ min_checks_per_submission: 1, rubric_checks: [annotation(), annotation({ id: 2 })] })
      )
    ).toBe(true);
  });

  it("flags a required criterion with no checks at all (zero plain checks)", () => {
    expect(hasTooFewPlainChecks(criterion({ min_checks_per_submission: 2, rubric_checks: [] }))).toBe(true);
  });

  it("does not flag when the plain checks meet the minimum", () => {
    expect(
      hasTooFewPlainChecks(criterion({ min_checks_per_submission: 1, rubric_checks: [annotation(), check({ id: 2 })] }))
    ).toBe(false);
    expect(
      hasTooFewPlainChecks(
        criterion({
          min_checks_per_submission: 2,
          rubric_checks: [check({ id: 1 }), annotation({ id: 2 }), check({ id: 3 })]
        })
      )
    ).toBe(false);
  });

  // Codex P2: one plain check can be applied only once, so it can't make up a minimum of 2.
  it("flags min 2 with one plain check and one annotation", () => {
    const c = criterion({ min_checks_per_submission: 2, rubric_checks: [check({ id: 1 }), annotation({ id: 2 })] });
    expect(plainCheckCount(c)).toBe(1);
    expect(hasTooFewPlainChecks(c)).toBe(true);
  });

  it.each([null, undefined, 0])("does not flag when min_checks_per_submission is %p", (min) => {
    expect(
      hasTooFewPlainChecks(
        criterion({ min_checks_per_submission: min as number | null, rubric_checks: [annotation()] })
      )
    ).toBe(false);
  });
});

describe("tooFewPlainChecks wording", () => {
  it("says all checks are annotations when none are plain", () => {
    expect(tooFewPlainChecksProblem(1, 0, 2)).toBe(
      "requires at least 1 check per submission, but all of its checks are annotations."
    );
  });

  it("says the criterion has no checks when it has none", () => {
    expect(tooFewPlainChecksProblem(2, 0, 0)).toBe("requires at least 2 checks per submission, but it has no checks.");
  });

  it("says how many are plain when some are, but too few", () => {
    expect(tooFewPlainChecksProblem(2, 1, 2)).toBe(
      "requires at least 2 checks per submission, but only 1 of its checks is a plain checkbox (the rest are annotations)."
    );
    expect(tooFewPlainChecksProblem(3, 2, 5)).toBe(
      "requires at least 3 checks per submission, but only 2 of its checks are plain checkboxes (the rest are annotations)."
    );
  });

  it("asks for as many plain checks as the minimum", () => {
    expect(tooFewPlainChecksFix(1)).toMatch(/^Make one check a plain checkbox \(not annotations\)/);
    expect(tooFewPlainChecksFix(3)).toMatch(/^Make at least 3 checks plain checkboxes \(not annotations\)/);
  });

  it("assembles problem, reason and fix into the criterion card message", () => {
    const c = criterion({ min_checks_per_submission: 2, rubric_checks: [check({ id: 1 }), annotation({ id: 2 })] });
    expect(tooFewPlainChecksMessage(c)).toBe(
      `This criterion ${tooFewPlainChecksProblem(2, 1, 2)} ${TOO_FEW_PLAIN_CHECKS_REASON} ${tooFewPlainChecksFix(2)}`
    );
    expect(TOO_FEW_PLAIN_CHECKS_REASON).toMatch(/only once/);
  });
});

describe("findCriteriaWithTooFewPlainChecks", () => {
  it("returns [] for a missing rubric", () => {
    expect(findCriteriaWithTooFewPlainChecks(undefined)).toEqual([]);
    expect(findCriteriaWithTooFewPlainChecks(null)).toEqual([]);
  });

  it("locates each flagged criterion across parts, in rubric order, with its counts", () => {
    const r = rubric([
      part(
        [
          criterion({ name: "ok" }),
          criterion({ name: "A", min_checks_per_submission: 1, rubric_checks: [annotation()] })
        ],
        {
          name: "P1"
        }
      ),
      part(
        [
          criterion({
            name: "B",
            min_checks_per_submission: 3,
            rubric_checks: [annotation(), check({ id: 2 }), check({ id: 3 })]
          })
        ],
        { name: "P2" }
      )
    ]);
    expect(findCriteriaWithTooFewPlainChecks(r)).toEqual([
      {
        partIndex: 0,
        criterionIndex: 1,
        partName: "P1",
        criterionName: "A",
        path: "parts[0].criteria[1]",
        minChecks: 1,
        plainChecks: 0,
        totalChecks: 1
      },
      {
        partIndex: 1,
        criterionIndex: 0,
        partName: "P2",
        criterionName: "B",
        path: "parts[1].criteria[0]",
        minChecks: 3,
        plainChecks: 2,
        totalChecks: 3
      }
    ]);
  });
});

describe("isDeductFromTotalCriterion", () => {
  it("is true only for non-additive, non-deduction-only criteria with positive total", () => {
    expect(isDeductFromTotalCriterion(deductFromTotal(5))).toBe(true);
    expect(isDeductFromTotalCriterion(deductFromTotal(0))).toBe(false);
    expect(isDeductFromTotalCriterion(criterion({ is_additive: true }))).toBe(false);
    expect(isDeductFromTotalCriterion(penaltyOnly(5, [check()]))).toBe(false);
  });
});

describe("maxPointsForCheck", () => {
  it("uses points without options and the largest option otherwise", () => {
    expect(maxPointsForCheck(check({ points: 4 }))).toBe(4);
    expect(maxPointsForCheck(check({ points: null as unknown as number }))).toBe(0);
    expect(
      maxPointsForCheck(
        check({
          points: 1,
          data: {
            options: [
              { label: "a", points: 2 },
              { label: "b", points: 9 }
            ]
          }
        })
      )
    ).toBe(9);
  });
});

describe("findMissingNoSubmissionPenalty (#1290)", () => {
  it("returns null for a missing rubric or one with no Deduct from total criteria", () => {
    expect(findMissingNoSubmissionPenalty(undefined)).toBeNull();
    expect(findMissingNoSubmissionPenalty(rubric([part([criterion()])]))).toBeNull();
  });

  it("reports the combined total of uncovered Deduct from total criteria", () => {
    const r = rubric([part([deductFromTotal(10)]), part([deductFromTotal(5), criterion()])]);
    const result = findMissingNoSubmissionPenalty(r);
    expect(result?.uncoveredPoints).toBe(15);
    expect(result?.penaltyPoints).toBe(15);
    expect(result?.criteria.map((c) => [c.criterionName, c.totalPoints, c.path])).toEqual([
      ["DFT 10", 10, "parts[0].criteria[0]"],
      ["DFT 5", 5, "parts[1].criteria[0]"]
    ]);
  });

  it("is satisfied by a plain penalty-only check large enough to zero the total", () => {
    const r = rubric([part([deductFromTotal(10), deductFromTotal(5), penaltyOnly(15, [check({ points: 15 })])])]);
    expect(findMissingNoSubmissionPenalty(r)).toBeNull();
  });

  it("is not satisfied by a penalty too small to zero the total", () => {
    const r = rubric([part([deductFromTotal(10), deductFromTotal(5), penaltyOnly(20, [check({ points: 14 })])])]);
    expect(findMissingNoSubmissionPenalty(r)?.uncoveredPoints).toBe(15);
  });

  it("caps a penalty check at its criterion's total_points (the penalty floor)", () => {
    const r = rubric([part([deductFromTotal(10), penaltyOnly(5, [check({ points: 50 })])])]);
    expect(findMissingNoSubmissionPenalty(r)?.uncoveredPoints).toBe(10);
  });

  it("ignores annotation penalties, which can't be applied without a file", () => {
    const r = rubric([part([deductFromTotal(10), penaltyOnly(10, [annotation({ points: 10 })])])]);
    expect(findMissingNoSubmissionPenalty(r)).not.toBeNull();
  });

  it("counts option points on a penalty check", () => {
    const optionPenalty = check({
      points: 1,
      data: {
        options: [
          { label: "Some", points: 2 },
          { label: "Nothing submitted", points: 10 }
        ]
      }
    });
    expect(
      findMissingNoSubmissionPenalty(rubric([part([deductFromTotal(10), penaltyOnly(10, [optionPenalty])])]))
    ).toBeNull();
  });

  it("treats a criterion with its own plain check worth its total as covered", () => {
    const selfZeroing = deductFromTotal(10, [annotation({ points: 2 }), check({ id: 9, points: 10 })]);
    expect(findMissingNoSubmissionPenalty(rubric([part([selfZeroing])]))).toBeNull();
    // ...and sizes the needed penalty from the remaining criteria only.
    const result = findMissingNoSubmissionPenalty(rubric([part([selfZeroing, deductFromTotal(4)])]));
    expect(result?.uncoveredPoints).toBe(4);
    expect(result?.criteria).toHaveLength(1);
  });

  // Codex P2: graders are told "No submission" zeroes the submission, so it must cover the
  // self-zeroing criteria too rather than rely on graders also applying their own checks.
  it("sizes the penalty to every Deduct from total criterion, self-zeroing ones included", () => {
    const selfZeroing5 = deductFromTotal(5, [check({ id: 9, points: 5 })]);
    const annotationOnly10 = deductFromTotal(10);
    const result = findMissingNoSubmissionPenalty(
      rubric([part([selfZeroing5]), part([annotationOnly10, criterion()])])
    );
    expect(result?.uncoveredPoints).toBe(10);
    expect(result?.criteria.map((c) => c.criterionName)).toEqual(["DFT 10"]);
    expect(result?.penaltyPoints).toBe(15);
  });

  it("leaves additive and penalty-only criteria out of the penalty size", () => {
    const r = rubric([
      part([deductFromTotal(10), criterion({ total_points: 20 }), penaltyOnly(3, [check({ points: 3 })])])
    ]);
    expect(findMissingNoSubmissionPenalty(r)?.penaltyPoints).toBe(10);
  });

  it("zeroes every Deduct from total criterion with the generated part alone", () => {
    const r = rubric([part([deductFromTotal(5, [check({ id: 9, points: 5 })]), deductFromTotal(10)])]);
    const missing = findMissingNoSubmissionPenalty(r)!;
    const withPenalty = addNoSubmissionPenaltyPart(r, missing.penaltyPoints);
    const added = withPenalty.rubric_parts.at(-1)!.rubric_criteria[0];
    expect(added.total_points).toBe(15);
    expect(added.rubric_checks[0].points).toBe(15);
    expect(findMissingNoSubmissionPenalty(withPenalty)).toBeNull();
  });

  it("does not treat an annotation worth the total as self-zeroing", () => {
    const r = rubric([part([deductFromTotal(10, [annotation({ points: 10 })])])]);
    expect(findMissingNoSubmissionPenalty(r)?.uncoveredPoints).toBe(10);
  });

  it("is cleared by the part addNoSubmissionPenaltyPart adds", () => {
    const r = rubric([part([deductFromTotal(10), deductFromTotal(5)])]);
    const missing = findMissingNoSubmissionPenalty(r)!;
    expect(findMissingNoSubmissionPenalty(addNoSubmissionPenaltyPart(r, missing.penaltyPoints))).toBeNull();
  });
});

// Codex P2: a penalty in a per-student part reduces one student's score, not the shared credit.
describe("findMissingNoSubmissionPenalty part grading modes", () => {
  const coveringPenalty = () => penaltyOnly(10, [check({ id: 9, points: 10 })]);

  it("counts a penalty in a standard part as covering shared Deduct from total credit", () => {
    expect(findMissingNoSubmissionPenalty(rubric([part([deductFromTotal(10)]), part([coveringPenalty()])]))).toBeNull();
  });

  it.each([
    ["is_assign_to_student", { is_assign_to_student: true, is_individual_grading: false }],
    ["is_individual_grading", { is_assign_to_student: false, is_individual_grading: true }]
  ])("does not count a penalty in an %s part", (_mode, modes) => {
    const r = rubric([part([deductFromTotal(10)]), part([coveringPenalty()], { id: 2, ...modes })]);
    const result = findMissingNoSubmissionPenalty(r);
    expect(result?.uncoveredPoints).toBe(10);
    expect(result?.penaltyPoints).toBe(10);
  });

  it("still counts self-zeroing checks inside a per-student part", () => {
    const r = rubric([part([deductFromTotal(10, [check({ id: 9, points: 10 })])], { is_assign_to_student: true })]);
    expect(findMissingNoSubmissionPenalty(r)).toBeNull();
  });

  // Codex P1: summing multiple assign_to_student parts into one shared penalty deducts more than
  // any student starts with (e.g. two 10-pt parts -> 20-pt shared penalty eats 10 autograder pts).
  it("scopes penalties inside each assign_to_student part on a group assignment instead of summing into a shared penalty", () => {
    const r = rubric([
      part([deductFromTotal(10)], { id: 1, name: "Member A", is_assign_to_student: true }),
      part([deductFromTotal(10)], { id: 2, name: "Member B", is_assign_to_student: true })
    ]);
    const missing = findMissingNoSubmissionPenalty(r, { isGroupAssignment: true })!;
    expect(missing).not.toBeNull();
    // Each student starts with at most 10 manual points, never 20.
    expect(missing.uncoveredPoints).toBe(10);
    expect(missing.penaltyPoints).toBe(0);
    expect(missing.assignToStudentPenalties).toEqual([
      { partIndex: 0, partName: "Member A", uncoveredPoints: 10, penaltyPoints: 10 },
      { partIndex: 1, partName: "Member B", uncoveredPoints: 10, penaltyPoints: 10 }
    ]);

    const updated = addNoSubmissionPenalty(r, missing);
    // No shared "No submission" part added; each assigned part gets its own 10-pt criterion.
    expect(updated.rubric_parts).toHaveLength(2);
    expect(updated.rubric_parts[0].rubric_criteria.at(-1)).toMatchObject({
      name: "No submission",
      is_deduction_only: true,
      total_points: 10
    });
    expect(updated.rubric_parts[1].rubric_criteria.at(-1)).toMatchObject({
      name: "No submission",
      is_deduction_only: true,
      total_points: 10
    });
    expect(findMissingNoSubmissionPenalty(updated, { isGroupAssignment: true })).toBeNull();
  });

  it("splits shared + assign_to_student penalties on a mixed group rubric without over-deducting", () => {
    const r = rubric([
      part([deductFromTotal(8)], { id: 1, name: "Shared" }),
      part([deductFromTotal(10)], { id: 2, name: "Member A", is_assign_to_student: true }),
      part([deductFromTotal(4)], { id: 3, name: "Member B", is_assign_to_student: true })
    ]);
    const missing = findMissingNoSubmissionPenalty(r, { isGroupAssignment: true })!;
    expect(missing.uncoveredPoints).toBe(18);
    expect(missing.penaltyPoints).toBe(8);
    expect(missing.assignToStudentPenalties).toEqual([
      { partIndex: 1, partName: "Member A", uncoveredPoints: 10, penaltyPoints: 10 },
      { partIndex: 2, partName: "Member B", uncoveredPoints: 4, penaltyPoints: 4 }
    ]);

    const updated = addNoSubmissionPenalty(r, missing);
    expect(updated.rubric_parts).toHaveLength(4);
    expect(updated.rubric_parts[1].rubric_criteria.at(-1)?.total_points).toBe(10);
    expect(updated.rubric_parts[2].rubric_criteria.at(-1)?.total_points).toBe(4);
    expect(updated.rubric_parts[3]).toMatchObject({ name: NO_SUBMISSION_PART_NAME, is_assign_to_student: false });
    expect(updated.rubric_parts[3].rubric_criteria[0].total_points).toBe(8);
    expect(findMissingNoSubmissionPenalty(updated, { isGroupAssignment: true })).toBeNull();
  });

  it("counts a penalty-only criterion inside an assign_to_student part as covering only that part", () => {
    const r = rubric([
      part([deductFromTotal(10), penaltyOnly(10, [check({ id: 9, points: 10 })])], {
        id: 1,
        name: "Member A",
        is_assign_to_student: true
      }),
      part([deductFromTotal(10)], { id: 2, name: "Member B", is_assign_to_student: true })
    ]);
    const missing = findMissingNoSubmissionPenalty(r, { isGroupAssignment: true })!;
    expect(missing.penaltyPoints).toBe(0);
    expect(missing.assignToStudentPenalties).toEqual([
      { partIndex: 1, partName: "Member B", uncoveredPoints: 10, penaltyPoints: 10 }
    ]);
  });

  it("sums assign_to_student parts into one shared penalty on an individual assignment (sole submitter owns all parts)", () => {
    const r = rubric([
      part([deductFromTotal(10)], { id: 1, name: "Part A", is_assign_to_student: true }),
      part([deductFromTotal(10)], { id: 2, name: "Part B", is_assign_to_student: true })
    ]);
    const missing = findMissingNoSubmissionPenalty(r, { isGroupAssignment: false })!;
    expect(missing.uncoveredPoints).toBe(20);
    expect(missing.penaltyPoints).toBe(20);
    expect(missing.assignToStudentPenalties).toEqual([]);
  });

  it("includes is_individual_grading parts in the shared penalty because every group member starts with them", () => {
    const r = rubric([
      part([deductFromTotal(8)], { id: 1, name: "Shared" }),
      part([deductFromTotal(5)], { id: 2, name: "Individual", is_individual_grading: true })
    ]);
    const missing = findMissingNoSubmissionPenalty(r, { isGroupAssignment: true })!;
    expect(missing.uncoveredPoints).toBe(13);
    expect(missing.penaltyPoints).toBe(13);
    expect(missing.assignToStudentPenalties).toEqual([]);
  });
});

// Codex P1: mandatory deductions on Deduct-from-total (or Penalty-only) criteria already reduce
// the manual score when completing a review; the generated penalty must subtract them so applying
// both never drives manual score negative and eats autograder points.
describe("mandatory deductions in findMissingNoSubmissionPenalty (#1290)", () => {
  it("computes minPointsForCheck and unavoidablePlainDeduction accurately", () => {
    expect(minPointsForCheck(check({ points: 3 }))).toBe(3);
    expect(
      minPointsForCheck(
        check({
          points: 5,
          data: {
            options: [
              { label: "minor", points: 2 },
              { label: "major", points: 6 }
            ]
          }
        })
      )
    ).toBe(2);
    expect(
      unavoidablePlainDeduction(
        deductFromTotal(10, [
          check({ id: 1, is_required: true, points: 2 }),
          annotation({ id: 2, is_required: true, points: 5 })
        ])
      )
    ).toBe(2);
    expect(
      unavoidablePlainDeduction(
        criterion({
          is_additive: false,
          is_deduction_only: false,
          total_points: 10,
          min_checks_per_submission: 2,
          rubric_checks: [check({ id: 1, points: 3 }), check({ id: 2, points: 5 }), check({ id: 3, points: 1 })]
        })
      )
    ).toBe(4);
  });

  it("subtracts a required 2-pt plain check on a 10-pt shared Deduct-from-total criterion (penalty = 8, not 10)", () => {
    const c = deductFromTotal(10, [check({ id: 1, is_required: true, points: 2 }), annotation({ id: 2, points: 4 })]);
    const r = rubric([part([c])]);
    const missing = findMissingNoSubmissionPenalty(r)!;
    expect(missing.uncoveredPoints).toBe(8);
    expect(missing.penaltyPoints).toBe(8);
    const updated = addNoSubmissionPenalty(r, missing);
    expect(updated.rubric_parts.at(-1)!.rubric_criteria[0].total_points).toBe(8);
    expect(updated.rubric_parts.at(-1)!.rubric_criteria[0].rubric_checks[0].points).toBe(8);
    expect(findMissingNoSubmissionPenalty(updated)).toBeNull();
  });

  it("subtracts a required 2-pt plain check on a 10-pt assign_to_student Deduct-from-total criterion (scoped penalty = 8)", () => {
    const c = deductFromTotal(10, [check({ id: 1, is_required: true, points: 2 }), annotation({ id: 2, points: 4 })]);
    const r = rubric([part([c], { id: 1, name: "Member A", is_assign_to_student: true })]);
    const missing = findMissingNoSubmissionPenalty(r, { isGroupAssignment: true })!;
    expect(missing.uncoveredPoints).toBe(8);
    expect(missing.penaltyPoints).toBe(0);
    expect(missing.assignToStudentPenalties).toEqual([
      { partIndex: 0, partName: "Member A", uncoveredPoints: 8, penaltyPoints: 8 }
    ]);
    const updated = addNoSubmissionPenalty(r, missing);
    expect(updated.rubric_parts[0].rubric_criteria.at(-1)?.total_points).toBe(8);
    expect(findMissingNoSubmissionPenalty(updated, { isGroupAssignment: true })).toBeNull();
  });

  it("subtracts minimum plain deduction forced by min_checks_per_submission >= 1", () => {
    const c = criterion({
      name: "Style",
      is_additive: false,
      is_deduction_only: false,
      total_points: 10,
      min_checks_per_submission: 1,
      rubric_checks: [check({ id: 1, points: 3 }), check({ id: 2, points: 5 })]
    });
    const r = rubric([part([c])]);
    const missing = findMissingNoSubmissionPenalty(r)!;
    expect(missing.uncoveredPoints).toBe(7);
    expect(missing.penaltyPoints).toBe(7);
    expect(findMissingNoSubmissionPenalty(addNoSubmissionPenalty(r, missing))).toBeNull();
  });

  it("returns null when mandatory plain deductions already zero the criterion", () => {
    const c = criterion({
      name: "Style",
      is_additive: false,
      is_deduction_only: false,
      total_points: 10,
      min_checks_per_submission: 2,
      rubric_checks: [check({ id: 1, points: 5 }), check({ id: 2, points: 6 })]
    });
    expect(findMissingNoSubmissionPenalty(rubric([part([c])]))).toBeNull();
  });

  it("subtracts mandatory plain deductions on a standard penalty-only criterion", () => {
    const r = rubric([part([deductFromTotal(10), penaltyOnly(10, [check({ id: 2, is_required: true, points: 2 })])])]);
    const missing = findMissingNoSubmissionPenalty(r)!;
    expect(missing.uncoveredPoints).toBe(8);
    expect(missing.penaltyPoints).toBe(8);
    expect(findMissingNoSubmissionPenalty(addNoSubmissionPenalty(r, missing))).toBeNull();
  });

  // Codex P1: a single required 5-pt penalty cannot be applied twice; after subtracting its 5
  // unavoidable pts from 10 uncovered pts, the remaining 5 pts are NOT covered by that same check.
  it("does not double-count a required 5-pt penalty as also covering the remaining 5 pts (shared and assign_to_student)", () => {
    const req5 = penaltyOnly(10, [check({ id: 2, is_required: true, points: 5 })]);
    expect(additionalPlainPenaltyCapacity(req5)).toBe(0);

    const sharedRubric = rubric([part([deductFromTotal(10), req5])]);
    const sharedMissing = findMissingNoSubmissionPenalty(sharedRubric)!;
    expect(sharedMissing).not.toBeNull();
    expect(sharedMissing.uncoveredPoints).toBe(5);
    expect(sharedMissing.penaltyPoints).toBe(5);
    expect(findMissingNoSubmissionPenalty(addNoSubmissionPenalty(sharedRubric, sharedMissing))).toBeNull();

    const assignRubric = rubric([
      part([deductFromTotal(10), req5], { id: 1, name: "Member A", is_assign_to_student: true })
    ]);
    const assignMissing = findMissingNoSubmissionPenalty(assignRubric, { isGroupAssignment: true })!;
    expect(assignMissing).not.toBeNull();
    expect(assignMissing.penaltyPoints).toBe(0);
    expect(assignMissing.uncoveredPoints).toBe(5);
    expect(assignMissing.assignToStudentPenalties).toEqual([
      { partIndex: 0, partName: "Member A", uncoveredPoints: 5, penaltyPoints: 5 }
    ]);
    expect(
      findMissingNoSubmissionPenalty(addNoSubmissionPenalty(assignRubric, assignMissing), { isGroupAssignment: true })
    ).toBeNull();
  });

  it("still counts extra capacity from a required options penalty check whose max option exceeds its min", () => {
    const reqOptions = penaltyOnly(10, [
      check({
        id: 2,
        is_required: true,
        points: 1,
        data: {
          options: [
            { label: "minor", points: 2 },
            { label: "no submission", points: 10 }
          ]
        }
      })
    ]);
    expect(additionalPlainPenaltyCapacity(reqOptions)).toBe(8);
    expect(findMissingNoSubmissionPenalty(rubric([part([deductFromTotal(10), reqOptions])]))).toBeNull();
  });

  // Codex P2: mandatory penalties inside is_individual_grading parts apply to every group member,
  // reducing their starting manual score without making optional individual checks shared coverage.
  it("subtracts a required 2-pt penalty inside an is_individual_grading part from the shared penalty (10 -> 8)", () => {
    const r = rubric([
      part([deductFromTotal(10), penaltyOnly(10, [check({ id: 2, is_required: true, points: 2 })])], {
        id: 1,
        name: "Individual",
        is_individual_grading: true
      })
    ]);
    const missing = findMissingNoSubmissionPenalty(r, { isGroupAssignment: true })!;
    expect(missing.uncoveredPoints).toBe(8);
    expect(missing.penaltyPoints).toBe(8);
    expect(missing.assignToStudentPenalties).toEqual([]);
    expect(findMissingNoSubmissionPenalty(addNoSubmissionPenalty(r, missing), { isGroupAssignment: true })).toBeNull();
  });

  // Codex P2: a criterion with max_checks_per_submission: 1, a required 0-pt plain check, and an
  // optional 10-pt plain check cannot apply both checks, so it is NOT self-zeroing.
  it("does not treat a criterion as self-zeroing when max_checks_per_submission + required checks block applying the optional zeroing check", () => {
    const blocked = criterion({
      name: "Blocked",
      is_additive: false,
      is_deduction_only: false,
      total_points: 10,
      max_checks_per_submission: 1,
      rubric_checks: [
        check({ id: 1, name: "Required ack", is_required: true, points: 0 }),
        check({ id: 2, name: "Zero out", is_required: false, points: 10 })
      ]
    });
    const missing = findMissingNoSubmissionPenalty(rubric([part([blocked])]))!;
    expect(missing).not.toBeNull();
    expect(missing.uncoveredPoints).toBe(10);
    expect(missing.penaltyPoints).toBe(10);
    expect(missing.criteria.map((c) => c.criterionName)).toEqual(["Blocked"]);
  });
});

// Codex P2: individually required annotation checks block completion even when plain checks meet
// min_checks_per_submission (computeRubricGradingCompletion checks missing_required_checks separately).
describe("individually required annotation checks (#1289)", () => {
  it("flags an annotation check marked is_required even with no min_checks_per_submission", () => {
    const reqAnn = annotation({ name: "Cite line", is_required: true });
    const c = criterion({ min_checks_per_submission: null, rubric_checks: [reqAnn] });
    expect(isRequiredAnnotationCheck(reqAnn)).toBe(true);
    expect(hasTooFewPlainChecks(c)).toBe(false);
    expect(hasRequiredAnnotationChecks(c)).toBe(true);
  });

  it("still flags an individually required annotation check even after adding enough plain checks", () => {
    const reqAnn = annotation({ id: 1, name: "Line note", is_required: true });
    const plain = check({ id: 2, name: "Not attempted", is_annotation: false, is_required: false });
    const c = criterion({ min_checks_per_submission: 1, rubric_checks: [reqAnn, plain] });
    expect(hasTooFewPlainChecks(c)).toBe(false);
    expect(hasRequiredAnnotationChecks(c)).toBe(true);
    const msg = requiredAnnotationChecksMessage(c);
    expect(msg).toContain('"Line note"');
    expect(msg).toContain(REQUIRED_ANNOTATION_CHECK_REASON);
    expect(msg).toMatch(/cannot satisfy it/i);
  });

  it("does not flag plain required checks or optional annotation checks", () => {
    const c = criterion({
      rubric_checks: [
        check({ id: 1, is_annotation: false, is_required: true }),
        annotation({ id: 2, is_required: false })
      ]
    });
    expect(hasRequiredAnnotationChecks(c)).toBe(false);
  });

  it("locates every individually required annotation check in rubric order", () => {
    const r = rubric([
      part(
        [
          criterion({
            name: "Style",
            rubric_checks: [
              check({ id: 1, name: "Plain", is_required: true }),
              annotation({ id: 2, name: "Docstring note", is_required: true })
            ]
          })
        ],
        { name: "Code" }
      ),
      part(
        [
          criterion({
            name: "Design",
            rubric_checks: [annotation({ id: 3, name: "", is_required: true })]
          })
        ],
        { name: "Arch" }
      )
    ]);
    expect(findRequiredAnnotationChecks(r)).toEqual([
      {
        partIndex: 0,
        criterionIndex: 0,
        partName: "Code",
        criterionName: "Style",
        path: "parts[0].criteria[0]",
        checkIndex: 1,
        checkName: "Docstring note",
        checkPath: "parts[0].criteria[0].checks[1]"
      },
      {
        partIndex: 1,
        criterionIndex: 0,
        partName: "Arch",
        criterionName: "Design",
        path: "parts[1].criteria[0]",
        checkIndex: 0,
        checkName: "",
        checkPath: "parts[1].criteria[0].checks[0]"
      }
    ]);
    expect(requiredAnnotationChecksMessage(r.rubric_parts[1].rubric_criteria[0])).toContain('"Check 1"');
  });
});

// Codex P2: the Add button re-sizes the penalty from the live draft, not the debounced banner value.
describe("noSubmissionPenaltyPointsFromYaml / noSubmissionPenaltyPointsOrThrow", () => {
  const dft = (name: string, total: number) => `      - name: ${name}
        is_additive: false
        total_points: ${total}
        checks:
          - name: Bad
            is_annotation: true
            max_annotations: 3
            points: 2
`;
  const yamlWith = (criteria: string) => `name: Graded
parts:
  - name: Code
    criteria:
${criteria}`;

  it("sizes the penalty from the YAML as typed, not an earlier parse", () => {
    // The banner was computed when only Style (8) existed; the author has since added Tests (7).
    expect(noSubmissionPenaltyPointsFromYaml(yamlWith(dft("Style", 8)))).toBe(8);
    expect(noSubmissionPenaltyPointsFromYaml(yamlWith(dft("Style", 8) + dft("Tests", 7)))).toBe(15);
  });

  it("throws when the YAML does not parse", () => {
    expect(() => noSubmissionPenaltyPointsFromYaml("name: [unclosed")).toThrow(/does not parse/);
  });

  it("throws when the draft no longer has uncovered Deduct from total credit", () => {
    const additiveOnly = `name: Graded
parts:
  - name: Code
    criteria:
      - name: Style
        is_additive: true
        total_points: 8
        checks:
          - name: Good
            is_annotation: false
            points: 8
`;
    expect(() => noSubmissionPenaltyPointsFromYaml(additiveOnly)).toThrow(/needs no penalty/);
  });

  it("sizes from a flushed GUI draft and throws once it is already covered", () => {
    const draft = rubric([part([deductFromTotal(10), deductFromTotal(5)])]);
    expect(noSubmissionPenaltyPointsOrThrow(draft)).toBe(15);
    expect(() => noSubmissionPenaltyPointsOrThrow(addNoSubmissionPenaltyPart(draft, 15))).toThrow(/needs no penalty/);
  });
});

describe("buildNoSubmissionPenaltyPart / addNoSubmissionPenaltyPart", () => {
  it("builds a standard part with one penalty-only criterion and one plain check", () => {
    const p = buildNoSubmissionPenaltyPart(12, 3);
    expect(p.name).toBe(NO_SUBMISSION_PART_NAME);
    expect(p.ordinal).toBe(3);
    expect(p.is_individual_grading).toBe(false);
    expect(p.is_assign_to_student).toBe(false);
    expect(p.rubric_criteria).toHaveLength(1);
    const [c] = p.rubric_criteria;
    expect(c).toMatchObject({ is_additive: false, is_deduction_only: true, total_points: 12 });
    expect(c.rubric_checks).toHaveLength(1);
    expect(c.rubric_checks[0]).toMatchObject({
      name: "No submission",
      is_annotation: false,
      is_required: false,
      points: 12,
      student_visibility: "if_applied"
    });
  });

  it("appends without mutating the input, with a fresh placeholder id and the rubric's ids", () => {
    const original = rubric([part([deductFromTotal(10)], { id: -4 }), part([criterion()], { id: 22 })]);
    const snapshot = JSON.parse(JSON.stringify(original));
    const next = addNoSubmissionPenaltyPart(original, 10);
    expect(original).toEqual(snapshot);
    expect(next.rubric_parts).toHaveLength(3);
    const added = next.rubric_parts[2];
    expect(added.id).toBe(-5);
    expect(added.ordinal).toBe(2);
    expect(added).toMatchObject({ rubric_id: 7, class_id: 3, assignment_id: 5 });
    expect(added.rubric_criteria[0]).toMatchObject({ rubric_id: 7, rubric_part_id: -5 });
    expect(added.rubric_criteria[0].rubric_checks[0]).toMatchObject({ class_id: 3, rubric_id: 7 });
  });
});

describe("appendNoSubmissionPenaltyPartToYaml", () => {
  const source = `# my rubric
name: Graded
parts:
  - name: Code # keep this comment
    criteria:
      - name: Style
        is_additive: false
        total_points: 8
        checks:
          - name: Bad name
            is_annotation: true
            max_annotations: 3
            points: 2
`;

  it("appends the part, keeps the author's text, and parses back to a covered rubric", () => {
    const out = appendNoSubmissionPenaltyPartToYaml(source, 8);
    expect(out).toContain("# my rubric");
    expect(out).toContain("# keep this comment");
    expect(out).not.toMatch(/\bid:/);
    expect(out).not.toContain("null");
    const { rubric: parsed, warnings } = YamlRubricToHydratedRubric(YAML.parse(out) as YmlRubricType, {
      assignment_id: 1,
      is_private: false,
      review_round: "grading-review"
    });
    expect(warnings).toEqual([]);
    expect(parsed.rubric_parts.map((p) => p.name)).toEqual(["Code", NO_SUBMISSION_PART_NAME]);
    expect(findMissingNoSubmissionPenalty(parsed)).toBeNull();
    expect(
      findMissingNoSubmissionPenalty(
        YamlRubricToHydratedRubric(YAML.parse(source), {
          assignment_id: 1,
          is_private: false,
          review_round: "grading-review"
        }).rubric
      )?.uncoveredPoints
    ).toBe(8);
  });

  it("creates the parts list when it is missing", () => {
    const out = appendNoSubmissionPenaltyPartToYaml("name: Empty\n", 3);
    expect(YAML.parse(out).parts).toHaveLength(1);
  });

  it.each(["name: Empty\nparts:\n", "name: Empty\nparts: ~\n", "name: Empty\nparts: null\n"])(
    "creates the parts list when parts is null (%j)",
    (src) => {
      const out = appendNoSubmissionPenaltyPartToYaml(src, 3);
      expect(YAML.parse(out).parts.map((p: { name: string }) => p.name)).toEqual([NO_SUBMISSION_PART_NAME]);
      expect(YAML.parse(out).name).toBe("Empty");
    }
  );

  it("appends to an empty parts list in block style", () => {
    const out = appendNoSubmissionPenaltyPartToYaml("name: Empty\nparts: []\n", 3);
    expect(YAML.parse(out).parts).toHaveLength(1);
    expect(out).toContain("  - name: No submission");
  });

  it("throws on YAML that does not parse or is not a mapping", () => {
    expect(() => appendNoSubmissionPenaltyPartToYaml("name: [unclosed", 3)).toThrow(/does not parse/);
    expect(() => appendNoSubmissionPenaltyPartToYaml("- a\n- b\n", 3)).toThrow(/mapping/);
  });

  // Codex P2: a malformed `parts` used to be replaced by a list holding only the penalty.
  it.each([
    ["a mapping", "name: R\nparts:\n  name: Code\n  criteria: []\n"],
    ["a string", "name: R\nparts: Code\n"],
    ["a number", "name: R\nparts: 3\n"]
  ])("rejects parts that is %s instead of replacing it", (_label, src) => {
    expect(() => appendNoSubmissionPenaltyPartToYaml(src, 3)).toThrow(/`parts` must be a list/);
  });

  it("appends scoped penalties inside each assign_to_student part in YAML and leaves comments intact", () => {
    const splitYaml = `# group split rubric
name: Split
parts:
  - name: Member A # part A comment
    is_assign_to_student: true
    criteria:
      - name: Work A
        is_additive: false
        total_points: 10
        checks:
          - name: Bug A
            is_annotation: true
            max_annotations: 2
            points: 2
  - name: Member B
    is_assign_to_student: true
    criteria:
      - name: Work B
        is_additive: false
        total_points: 10
        checks:
          - name: Bug B
            is_annotation: true
            max_annotations: 2
            points: 2
`;
    const plan = noSubmissionPenaltyPlanFromYaml(splitYaml, { isGroupAssignment: true });
    expect(plan.penaltyPoints).toBe(0);
    expect(plan.assignToStudentPenalties).toHaveLength(2);
    const out = appendNoSubmissionPenaltyToYaml(splitYaml, plan);
    expect(out).toContain("# group split rubric");
    expect(out).toContain("# part A comment");
    const { rubric: parsed, warnings } = YamlRubricToHydratedRubric(YAML.parse(out) as YmlRubricType, {
      assignment_id: 1,
      is_private: false,
      review_round: "grading-review"
    });
    expect(warnings).toEqual([]);
    expect(parsed.rubric_parts).toHaveLength(2);
    expect(parsed.rubric_parts[0].rubric_criteria.map((c) => c.name)).toEqual(["Work A", "No submission"]);
    expect(parsed.rubric_parts[1].rubric_criteria.map((c) => c.name)).toEqual(["Work B", "No submission"]);
    expect(findMissingNoSubmissionPenalty(parsed, { isGroupAssignment: true })).toBeNull();
  });
});
