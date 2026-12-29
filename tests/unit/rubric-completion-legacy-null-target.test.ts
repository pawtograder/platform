/**
 * @jest-environment node
 */
import { computeRubricGradingCompletion } from "@/lib/rubricGradingCompletion";
import type { RubricChecks, RubricCriteria, RubricPart } from "@/utils/supabase/DatabaseTypes";

// A comment with a NULL target on a submission without a group belongs to the sole submitter: the
// score recompute counts it for them, so completion must count it too. Mirrors the COALESCE in the
// server's validators (20261213120200).

const individualPart = {
  id: 10,
  name: "Individual",
  ordinal: 0,
  is_individual_grading: true,
  is_assign_to_student: false
} as RubricPart;
const criteria = {
  id: 100,
  name: "Explains code",
  rubric_part_id: 10,
  min_checks_per_submission: 1,
  max_checks_per_submission: 1
} as RubricCriteria;
const check = { id: 1000, rubric_criteria_id: 100, is_required: true, name: "Walked through it" } as RubricChecks;

function evaluate(input: {
  isGroupSubmission: boolean;
  gradeTargets: string[];
  comments: { rubric_check_id: number; target_student_profile_id: string | null }[];
}) {
  return computeRubricGradingCompletion({
    rubricChecks: [check],
    allCriteria: [criteria],
    rubricParts: [individualPart],
    comments: input.comments,
    rubricPartStudentAssignments: {},
    isGroupSubmission: input.isGroupSubmission,
    gradeTargets: input.gradeTargets,
    rubricPartIdsInScope: null
  });
}

describe("computeRubricGradingCompletion with legacy untargeted comments", () => {
  it("counts a NULL-target comment for the sole submitter of a solo submission", () => {
    const result = evaluate({
      isGroupSubmission: false,
      gradeTargets: ["solo"],
      comments: [{ rubric_check_id: 1000, target_student_profile_id: null }]
    });
    expect(result.missing_required_checks).toEqual([]);
    expect(result.missing_required_criteria).toEqual([]);
    expect(result.criteriaEvaluation[0].check_count_applied).toBe(1);
  });

  it("still counts an explicitly targeted comment on a solo submission", () => {
    const result = evaluate({
      isGroupSubmission: false,
      gradeTargets: ["solo"],
      comments: [{ rubric_check_id: 1000, target_student_profile_id: "solo" }]
    });
    expect(result.missing_required_checks).toEqual([]);
    expect(result.criteriaEvaluation[0].check_count_applied).toBe(1);
  });

  it("reports the check missing on a solo submission with no comment", () => {
    const result = evaluate({ isGroupSubmission: false, gradeTargets: ["solo"], comments: [] });
    expect(result.missing_required_checks.map((c) => c.id)).toEqual([1000]);
    expect(result.missing_required_criteria.map((i) => i.criteria.id)).toEqual([100]);
  });

  it("does not attribute a NULL-target comment to any member of a group submission", () => {
    const result = evaluate({
      isGroupSubmission: true,
      gradeTargets: ["a", "b"],
      comments: [{ rubric_check_id: 1000, target_student_profile_id: null }]
    });
    expect(result.missing_required_checks.map((c) => c.id)).toEqual([1000]);
    expect(result.criteriaEvaluation[0].check_count_applied).toBe(0);
  });

  it("does not attribute a NULL-target comment on a one-member group submission", () => {
    // One target, but a group: the server's sole target is NULL here, so the client must agree.
    const result = evaluate({
      isGroupSubmission: true,
      gradeTargets: ["a"],
      comments: [{ rubric_check_id: 1000, target_student_profile_id: null }]
    });
    expect(result.missing_required_checks.map((c) => c.id)).toEqual([1000]);
  });
});
