import {
  findIneffectivePartModes,
  getRubricPartMode,
  isGroupAssignment,
  rubricPartModeLabel
} from "@/lib/rubric/partModeWarnings";
import type { HydratedRubricPart } from "@/utils/supabase/DatabaseTypes";

function part(
  name: string,
  flags: Partial<Pick<HydratedRubricPart, "is_individual_grading" | "is_assign_to_student">>
) {
  return {
    name,
    is_individual_grading: false,
    is_assign_to_student: false,
    ...flags
  } as HydratedRubricPart;
}

const rubric = {
  rubric_parts: [
    part("Code", {}),
    part("Reflection", { is_individual_grading: true }),
    part("Section A", { is_assign_to_student: true })
  ]
};

describe("getRubricPartMode", () => {
  it("maps the part flags to a mode", () => {
    expect(getRubricPartMode(part("x", {}))).toBe("standard");
    expect(getRubricPartMode(part("x", { is_individual_grading: true }))).toBe("is_individual_grading");
    expect(getRubricPartMode(part("x", { is_assign_to_student: true }))).toBe("is_assign_to_student");
  });
});

describe("isGroupAssignment", () => {
  it.each([
    ["individual", false],
    ["groups", true],
    ["both", true],
    [undefined, true],
    [null, true]
  ] as const)("group_config %p -> %p", (config, expected) => {
    expect(isGroupAssignment(config)).toBe(expected);
  });
});

describe("rubricPartModeLabel", () => {
  it("matches the editor's radio labels", () => {
    expect(rubricPartModeLabel("standard")).toBe("Standard");
    expect(rubricPartModeLabel("is_individual_grading")).toBe("Individual grading");
    expect(rubricPartModeLabel("is_assign_to_student")).toBe("Assign to student");
  });
});

describe("findIneffectivePartModes", () => {
  it("returns every non-standard part on an individual assignment", () => {
    expect(findIneffectivePartModes(rubric, "individual")).toEqual([
      { index: 1, name: "Reflection", mode: "is_individual_grading" },
      { index: 2, name: "Section A", mode: "is_assign_to_student" }
    ]);
  });

  it.each(["groups", "both"] as const)("returns nothing when group_config is %p", (config) => {
    expect(findIneffectivePartModes(rubric, config)).toEqual([]);
  });

  it("returns nothing when the assignment or rubric is not loaded", () => {
    expect(findIneffectivePartModes(rubric, undefined)).toEqual([]);
    expect(findIneffectivePartModes(undefined, "individual")).toEqual([]);
  });

  it("returns nothing when every part is standard", () => {
    expect(findIneffectivePartModes({ rubric_parts: [part("A", {}), part("B", {})] }, "individual")).toEqual([]);
  });
});
