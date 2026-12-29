/**
 * @jest-environment node
 */
import {
  computeRubricGradingCompletion,
  partAssignToStudentUnresolved,
  showAssignToStudentSelector,
  unassignedAssignToStudentMessage,
  unassignedAssignToStudentParts
} from "@/lib/rubricGradingCompletion";
import type { RubricChecks, RubricCriteria, RubricPart } from "@/utils/supabase/DatabaseTypes";

function part(overrides: Partial<RubricPart> = {}): RubricPart {
  return {
    id: 1,
    name: "Part",
    ordinal: 0,
    is_individual_grading: false,
    is_assign_to_student: false,
    ...overrides
  } as RubricPart;
}

const shared = part({ id: 10, name: "Shared design", ordinal: 0 });
const presentation = part({ id: 20, name: "Presentation", ordinal: 2, is_assign_to_student: true });
const demo = part({ id: 30, name: "Demo", ordinal: 1, is_assign_to_student: true });
const parts = [shared, presentation, demo];

describe("unassignedAssignToStudentParts", () => {
  it("blocks an unassigned assign-to-student part on a group submission", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: [shared, presentation],
        rubricPartStudentAssignments: {},
        isGroupSubmission: true,
        rubricPartIdsInScope: null,
        reviewRound: "grading-review",
        gradeTargets: null
      }).map((p) => p.id)
    ).toEqual([20]);
  });

  it("treats a missing map, a missing key and '' as not chosen", () => {
    const maps: (Record<string, string | null> | null | undefined)[] = [null, undefined, {}, { "20": "" }];
    for (const assignments of maps) {
      expect(
        unassignedAssignToStudentParts({
          rubricParts: [presentation],
          rubricPartStudentAssignments: assignments,
          isGroupSubmission: true,
          rubricPartIdsInScope: null,
          reviewRound: "grading-review",
          gradeTargets: null
        })
      ).toHaveLength(1);
    }
  });

  it("does not block an explicit Skip (key present, value null)", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: [presentation],
        rubricPartStudentAssignments: { "20": null },
        isGroupSubmission: true,
        rubricPartIdsInScope: null,
        reviewRound: "grading-review",
        gradeTargets: null
      })
    ).toEqual([]);
  });

  it("does not block once a group member is assigned", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: parts,
        rubricPartStudentAssignments: { "20": "student-a", "30": "student-b" },
        isGroupSubmission: true,
        rubricPartIdsInScope: null,
        reviewRound: "grading-review",
        gradeTargets: ["student-a", "student-b"]
      })
    ).toEqual([]);
  });

  it("never blocks a non-group submission: the part belongs to the sole submitter", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: parts,
        rubricPartStudentAssignments: {},
        isGroupSubmission: false,
        rubricPartIdsInScope: null,
        reviewRound: "grading-review",
        gradeTargets: null
      })
    ).toEqual([]);
  });

  it("only considers parts in the review assignment's scope", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: parts,
        rubricPartStudentAssignments: {},
        isGroupSubmission: true,
        rubricPartIdsInScope: [10, 30],
        reviewRound: "grading-review",
        gradeTargets: null
      }).map((p) => p.id)
    ).toEqual([30]);
    expect(
      unassignedAssignToStudentParts({
        rubricParts: parts,
        rubricPartStudentAssignments: {},
        isGroupSubmission: true,
        rubricPartIdsInScope: [10],
        reviewRound: "grading-review",
        gradeTargets: null
      })
    ).toEqual([]);
  });

  it("returns parts in rubric order", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: parts,
        rubricPartStudentAssignments: {},
        isGroupSubmission: true,
        rubricPartIdsInScope: null,
        reviewRound: "grading-review",
        gradeTargets: null
      }).map((p) => p.name)
    ).toEqual(["Demo", "Presentation"]);
  });
  it("blocks a part assigned to a student who has left the group", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: [presentation, demo],
        rubricPartStudentAssignments: { "20": "departed", "30": "student-b" },
        isGroupSubmission: true,
        rubricPartIdsInScope: null,
        reviewRound: "grading-review",
        gradeTargets: ["student-a", "student-b"]
      }).map((p) => p.id)
    ).toEqual([20]);
  });

  it("keeps an explicit Skip as a decision whatever the membership", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: [presentation],
        rubricPartStudentAssignments: { "20": null },
        isGroupSubmission: true,
        rubricPartIdsInScope: null,
        reviewRound: "grading-review",
        gradeTargets: ["student-a"]
      })
    ).toEqual([]);
  });

  it("takes a stored student at face value while membership is still loading", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: [presentation],
        rubricPartStudentAssignments: { "20": "departed" },
        isGroupSubmission: true,
        rubricPartIdsInScope: null,
        reviewRound: "grading-review",
        gradeTargets: null
      })
    ).toEqual([]);
  });

  it("never blocks a self-review: its student reviewer may not be offered the choice", () => {
    expect(
      unassignedAssignToStudentParts({
        rubricParts: parts,
        rubricPartStudentAssignments: { "20": "departed" },
        isGroupSubmission: true,
        rubricPartIdsInScope: null,
        reviewRound: "self-review",
        gradeTargets: ["student-a"]
      })
    ).toEqual([]);
  });

  it("blocks in every staff round, code walks and meta-grading included", () => {
    for (const reviewRound of ["grading-review", "meta-grading-review", "code-walk", null]) {
      expect(
        unassignedAssignToStudentParts({
          rubricParts: [presentation],
          rubricPartStudentAssignments: {},
          isGroupSubmission: true,
          rubricPartIdsInScope: null,
          reviewRound,
          gradeTargets: ["student-a"]
        })
      ).toHaveLength(1);
    }
  });
});

describe("unassignedAssignToStudentMessage", () => {
  it("names a single part", () => {
    expect(unassignedAssignToStudentMessage([presentation])).toMatch(
      /^Choose a group member for part "Presentation", or choose "Skip" if it applies to no one/
    );
  });

  it("names several parts and falls back to the id for an unnamed part", () => {
    expect(unassignedAssignToStudentMessage([demo, part({ id: 99, name: " " })])).toMatch(
      /^Choose a group member for parts "Demo", "Part #99", or choose "Skip" if they apply to no one/
    );
  });
});

describe("computeRubricGradingCompletion with an unassigned assign-to-student part", () => {
  const criteria = {
    id: 200,
    rubric_part_id: 20,
    min_checks_per_submission: 1,
    max_checks_per_submission: null
  } as RubricCriteria;
  const check = { id: 2000, rubric_criteria_id: 200, is_required: true, name: "Spoke clearly" } as RubricChecks;
  const run = (isGroupSubmission: boolean, comments: { rubric_check_id: number }[]) =>
    computeRubricGradingCompletion({
      rubricChecks: [check],
      allCriteria: [criteria],
      rubricParts: [presentation],
      comments,
      rubricPartStudentAssignments: {},
      isGroupSubmission,
      gradeTargets: isGroupSubmission ? ["a", "b"] : ["solo"],
      rubricPartIdsInScope: null
    });

  // Group: the grader must pick the student first; unassignedAssignToStudentParts reports that.
  it("group: does not list the part's required check or criterion as missing", () => {
    const result = run(true, []);
    expect(result.missing_required_checks).toEqual([]);
    expect(result.missing_required_criteria).toEqual([]);
  });

  // Solo: the submitter owns the part, so it is graded like an assigned one (server does the same).
  it("solo: lists the required check and min criterion as missing when no comment exists", () => {
    const result = run(false, []);
    expect(result.missing_required_checks.map((c) => c.id)).toEqual([2000]);
    expect(result.missing_required_criteria.map((c) => c.criteria.id)).toEqual([200]);
  });

  it("solo: is complete once the check is applied", () => {
    const result = run(false, [{ rubric_check_id: 2000 }]);
    expect(result.missing_required_checks).toEqual([]);
    expect(result.missing_required_criteria).toEqual([]);
  });
});

describe("empty group: the sidebar offers Skip, and Skip unblocks completion", () => {
  it("shows the selector on a group submission once membership has loaded, even with no members", () => {
    // The sidebar used to render the selector only when the group had members, so an empty group
    // could never record the Skip that the completion gate below requires.
    expect(showAssignToStudentSelector({ part: presentation, isGroupSubmission: true, groupMembersLoaded: true })).toBe(
      true
    );
  });

  it("does not show the selector while membership is loading", () => {
    expect(
      showAssignToStudentSelector({ part: presentation, isGroupSubmission: true, groupMembersLoaded: false })
    ).toBe(false);
  });

  it("does not show the selector on a solo submission or for an ordinary part", () => {
    expect(
      showAssignToStudentSelector({ part: presentation, isGroupSubmission: false, groupMembersLoaded: true })
    ).toBe(false);
    expect(showAssignToStudentSelector({ part: shared, isGroupSubmission: true, groupMembersLoaded: true })).toBe(
      false
    );
  });

  it("blocks an undecided part on an empty group, and accepts Skip there", () => {
    const base = {
      rubricParts: [presentation],
      isGroupSubmission: true,
      rubricPartIdsInScope: null,
      reviewRound: "grading-review",
      gradeTargets: [] as string[]
    };
    expect(unassignedAssignToStudentParts({ ...base, rubricPartStudentAssignments: {} }).map((p) => p.id)).toEqual([
      20
    ]);
    expect(unassignedAssignToStudentParts({ ...base, rubricPartStudentAssignments: { "20": null } })).toEqual([]);
  });

  it("treats a stored student as undecided once the group is empty", () => {
    // The selector then shows "Choose a student…" rather than a departed member, as the server does.
    expect(partAssignToStudentUnresolved(20, { "20": "departed" }, [])).toBe(true);
    expect(partAssignToStudentUnresolved(20, { "20": null }, [])).toBe(false);
  });
});
