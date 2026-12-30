import { YamlRubricToHydratedRubric } from "@/lib/rubric/parse";
import {
  MalformedReferencesError,
  resolveReferences,
  resolveRubricReferencesForSave,
  resolveYamlReferencesForGui,
  rubricCheckPathKey,
  serializeReferences
} from "@/lib/rubric/references";
import { HydratedRubricToYamlRubric } from "@/lib/rubric/serialize";
import { HydratedRubric, HydratedRubricCheck, YmlRubricType } from "@/utils/supabase/DatabaseTypes";
import * as YAML from "yaml";

function makeCheck(id: number, name: string): HydratedRubricCheck {
  return {
    id,
    name,
    description: null,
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
    points: 1,
    annotation_target: null,
    student_visibility: "always",
    kpi_category: null
  };
}

function makeRubric(
  id: number,
  reviewRound: HydratedRubric["review_round"],
  partName: string,
  critName: string,
  checks: HydratedRubricCheck[]
): HydratedRubric {
  return {
    id,
    class_id: 0,
    created_at: "",
    name: `Rubric ${id}`,
    description: null,
    assignment_id: 1,
    is_private: false,
    review_round: reviewRound,
    cap_score_to_assignment_points: false,
    hide_unless_assigned: false,
    rubric_parts: [
      {
        id: id * 10,
        name: partName,
        description: null,
        exam_question_id: null,
        ordinal: 0,
        rubric_id: id,
        class_id: 0,
        created_at: "",
        assignment_id: 1,
        is_individual_grading: false,
        is_assign_to_student: false,
        rubric_criteria: [
          {
            id: id * 100,
            name: critName,
            description: null,
            exam_question_id: null,
            is_deduction_only: false,
            ordinal: 0,
            rubric_id: id,
            assignment_id: 1,
            class_id: 0,
            created_at: "",
            data: null,
            rubric_part_id: id * 10,
            is_additive: false,
            total_points: 0,
            max_checks_per_submission: null,
            min_checks_per_submission: null,
            rubric_checks: checks
          }
        ]
      }
    ]
  };
}

describe("resolveReferences", () => {
  // Three small rubrics across three review rounds. Generic names only.
  const selfReview = makeRubric(1, "self-review", "Alpha", "Beta", [makeCheck(101, "Foo")]);
  const meta = makeRubric(3, "meta-grading-review", "Gamma", "Delta", [
    makeCheck(301, "Bar"),
    makeCheck(302, "Bar") // duplicate name within same criterion
  ]);

  it("resolves a name-keyed cross-round reference", () => {
    const { resolved, errors } = resolveReferences(
      [{ review_round: "self-review", part: "Alpha", criterion: "Beta", check: "Foo" }],
      { otherRubrics: [selfReview, meta], currentReviewRound: "grading-review" }
    );
    expect(errors).toEqual([]);
    expect(resolved).toEqual([{ referenced_rubric_check_id: 101 }]);
  });

  it("returns an error on ambiguous name → caller can fall back to id form", () => {
    const { resolved, errors } = resolveReferences(
      [{ review_round: "meta-grading-review", part: "Gamma", criterion: "Delta", check: "Bar" }],
      { otherRubrics: [meta], currentReviewRound: "grading-review" }
    );
    expect(resolved).toEqual([]);
    expect(errors.join("\n")).toMatch(/ambiguous/i);
  });

  it("resolves by numeric id when name is ambiguous", () => {
    const { resolved, errors } = resolveReferences([{ id: 302 }], {
      otherRubrics: [meta],
      currentReviewRound: "grading-review"
    });
    expect(errors).toEqual([]);
    expect(resolved).toEqual([{ referenced_rubric_check_id: 302 }]);
  });

  it("emits an error when no target matches", () => {
    const { resolved, errors } = resolveReferences(
      [{ review_round: "self-review", part: "Missing", criterion: "Beta", check: "Foo" }],
      { otherRubrics: [selfReview], currentReviewRound: "grading-review" }
    );
    expect(resolved).toEqual([]);
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatch(/did not resolve/i);
  });

  it("emits an error when target is in the same review round", () => {
    const sameRoundOther = makeRubric(99, "grading-review", "Other", "Other", [makeCheck(990, "Sibling")]);
    const { resolved, errors } = resolveReferences(
      [{ review_round: "grading-review", part: "Other", criterion: "Other", check: "Sibling" }],
      { otherRubrics: [sameRoundOther], currentReviewRound: "grading-review" }
    );
    expect(resolved).toEqual([]);
    expect(errors.join("\n")).toMatch(/cross-round/i);
  });

  it("attaches existing DB row id when reference already exists", () => {
    const { resolved } = resolveReferences(
      [{ review_round: "self-review", part: "Alpha", criterion: "Beta", check: "Foo" }],
      {
        otherRubrics: [selfReview],
        currentReviewRound: "grading-review",
        existingReferences: [{ id: 555, referenced_rubric_check_id: 101 }]
      }
    );
    expect(resolved).toEqual([{ referenced_rubric_check_id: 101, id: 555 }]);
  });
});

describe("resolveReferences with malformed YAML entries", () => {
  const selfReview = makeRubric(1, "self-review", "Self", "Reflection", [makeCheck(11, "Explained design")]);
  const context = { otherRubrics: [selfReview], currentReviewRound: "grading-review" as const };

  it("reports null and non-mapping entries without throwing, and still resolves the valid ones", () => {
    const refs = [null, 7, "x", ["self-review"], { id: 11 }] as unknown as Parameters<typeof resolveReferences>[0];
    const { resolved, errors } = resolveReferences(refs, context);
    expect(resolved).toEqual([{ referenced_rubric_check_id: 11 }]);
    expect(errors).toEqual(
      [1, 2, 3, 4].map((n) => expect.stringMatching(new RegExp(`^Reference ${n} is not a mapping`)))
    );
  });

  it("reports a references value that is not a list", () => {
    const refs = "self-review" as unknown as Parameters<typeof resolveReferences>[0];
    expect(resolveReferences(refs, context)).toEqual({
      resolved: [],
      errors: ["`references` must be a list of references."]
    });
  });

  it("treats null like no references", () => {
    expect(resolveReferences(null as unknown as undefined, context)).toEqual({ resolved: [], errors: [] });
  });
});

describe("serializeReferences", () => {
  const selfReview = makeRubric(1, "self-review", "Alpha", "Beta", [makeCheck(101, "Foo")]);
  const meta = makeRubric(3, "meta-grading-review", "Gamma", "Delta", [makeCheck(301, "Bar"), makeCheck(302, "Bar")]);

  it("emits the name-keyed form when unambiguous", () => {
    const yaml = serializeReferences([{ referenced_rubric_check_id: 101 }], [selfReview, meta]);
    expect(yaml).toEqual([{ review_round: "self-review", part: "Alpha", criterion: "Beta", check: "Foo" }]);
  });

  it("falls back to id form when names are ambiguous across the target", () => {
    // Both 301 and 302 share the same (round, part, criterion, name) — must emit id.
    const yaml = serializeReferences([{ referenced_rubric_check_id: 302 }], [meta]);
    expect(yaml).toEqual([{ id: 302 }]);
  });

  it("falls back to id form when target check is not in the supplied rubrics", () => {
    const yaml = serializeReferences([{ referenced_rubric_check_id: 9999 }], [selfReview]);
    expect(yaml).toEqual([{ id: 9999 }]);
  });

  it("round-trips a name → id-only → name path when the target re-resolves unambiguously", () => {
    // Start with id-only YAML; resolve; re-serialize. Expect named form back.
    const { resolved } = resolveReferences([{ id: 101 }], {
      otherRubrics: [selfReview],
      currentReviewRound: "grading-review"
    });
    const yaml = serializeReferences(resolved, [selfReview]);
    expect(yaml).toEqual([{ review_round: "self-review", part: "Alpha", criterion: "Beta", check: "Foo" }]);
  });
});

// Codex P1: a rubric hydrated from YAML carries its references as yaml_references, which the GUI
// and HydratedRubricToYamlRubric ignore. resolveYamlReferencesForGui moves them onto references.
describe("resolveYamlReferencesForGui", () => {
  const selfReview = makeRubric(1, "self-review", "Self", "Reflection", [makeCheck(11, "Explained design")]);

  function gradingWithYamlRefs(yamlRefs: HydratedRubricCheck["yaml_references"]): HydratedRubric {
    const r = makeRubric(2, "grading-review", "Code", "Design", [makeCheck(21, "Matches self-review")]);
    r.rubric_parts[0].rubric_criteria[0].rubric_checks[0].yaml_references = yamlRefs;
    return r;
  }

  it("resolves name-keyed references to check ids and keeps them through serialization", () => {
    const input = gradingWithYamlRefs([
      { review_round: "self-review", part: "Self", criterion: "Reflection", check: "Explained design" }
    ]);
    const { rubric, errors } = resolveYamlReferencesForGui(input, {
      otherRubrics: [selfReview],
      currentReviewRound: "grading-review"
    });
    expect(errors).toEqual([]);
    const resolvedCheck = rubric.rubric_parts[0].rubric_criteria[0].rubric_checks[0];
    expect(resolvedCheck.references).toEqual([{ referenced_rubric_check_id: 11 }]);
    expect(resolvedCheck.yaml_references).toBeUndefined();
    // Without the resolution step the serialized check would have no references at all.
    const yamlCheck = HydratedRubricToYamlRubric(rubric, { allRubrics: [selfReview, rubric] }).parts[0].criteria[0]
      .checks[0];
    expect(yamlCheck.references).toEqual([
      { review_round: "self-review", part: "Self", criterion: "Reflection", check: "Explained design" }
    ]);
    expect(
      HydratedRubricToYamlRubric(input, { allRubrics: [selfReview, input] }).parts[0].criteria[0].checks[0].references
    ).toBeUndefined();
  });

  it("does not mutate the input", () => {
    const input = gradingWithYamlRefs([{ id: 11 }]);
    const before = JSON.parse(JSON.stringify(input));
    resolveYamlReferencesForGui(input, { otherRubrics: [selfReview], currentReviewRound: "grading-review" });
    expect(input).toEqual(before);
  });

  it("reports references that don't resolve, prefixed with the check name", () => {
    const input = gradingWithYamlRefs([{ review_round: "self-review", check: "Nope" }]);
    const { errors } = resolveYamlReferencesForGui(input, {
      otherRubrics: [selfReview],
      currentReviewRound: "grading-review"
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^Matches self-review: Reference .* did not resolve/);
  });

  it("leaves checks without yaml_references untouched", () => {
    const input = makeRubric(2, "grading-review", "Code", "Design", [makeCheck(21, "Plain")]);
    const { rubric, errors } = resolveYamlReferencesForGui(input, {
      otherRubrics: [selfReview],
      currentReviewRound: "grading-review"
    });
    expect(errors).toEqual([]);
    expect(rubric.rubric_parts[0].rubric_criteria[0].rubric_checks[0]).toBe(
      input.rubric_parts[0].rubric_criteria[0].rubric_checks[0]
    );
  });
});

describe("resolveRubricReferencesForSave", () => {
  const selfReview = makeRubric(1, "self-review", "Self", "Reflection", [makeCheck(11, "Explained design")]);
  const metaReview = makeRubric(3, "meta-grading-review", "Meta", "Quality", [makeCheck(31, "Fair grading")]);

  function gradingCheck(yamlRefs: unknown, persistedRefs?: HydratedRubricCheck["references"]): HydratedRubric {
    const check = makeCheck(21, "Matches self-review");
    if (yamlRefs !== undefined) {
      check.yaml_references = yamlRefs as HydratedRubricCheck["yaml_references"];
    }
    if (persistedRefs !== undefined) {
      check.references = persistedRefs;
    }
    return makeRubric(2, "grading-review", "Code", "Design", [check]);
  }

  function runSaveResolve(rubric: HydratedRubric, unsavedStatusPerTab: Record<string, boolean> = {}) {
    return resolveRubricReferencesForSave(rubric, {
      allRubrics: [selfReview, rubric, metaReview],
      rubricId: rubric.id,
      currentReviewRound: "grading-review",
      unsavedStatusPerTab
    });
  }

  it("resolves valid cross-round YAML references keyed by path", () => {
    const rubric = gradingCheck([
      { review_round: "self-review", part: "Self", criterion: "Reflection", check: "Explained design" }
    ]);
    const result = runSaveResolve(rubric);
    expect(result.errors).toEqual([]);
    expect(result.malformedErrors).toEqual([]);
    expect(result.unsavedTargetRounds).toEqual([]);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([{ referenced_rubric_check_id: 11 }]);
  });

  it("reports non-structural missing targets in errors without flagging malformedErrors", () => {
    const rubric = gradingCheck([{ review_round: "self-review", check: "Does not exist" }]);
    const result = runSaveResolve(rubric);
    expect(result.malformedErrors).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/did not resolve/);
  });

  it("preserves persisted references when yaml_references is absent", () => {
    const rubric = gradingCheck(undefined, [{ id: 500, referenced_rubric_check_id: 11 }]);
    const result = runSaveResolve(rubric);
    expect(result.errors).toEqual([]);
    expect(result.malformedErrors).toEqual([]);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([{ referenced_rubric_check_id: 11 }]);
  });

  it("skips targets in dirty sibling rounds, reports them once, and preserves persisted dirty references", () => {
    const rubric = gradingCheck(
      [
        { review_round: "self-review", part: "Self", criterion: "Reflection", check: "Explained design" },
        { review_round: "meta-grading-review", part: "Meta", criterion: "Quality", check: "Fair grading" }
      ],
      [{ id: 500, referenced_rubric_check_id: 11 }]
    );
    const result = runSaveResolve(rubric, { "self-review": true });
    expect(result.errors).toEqual([]);
    expect(result.malformedErrors).toEqual([]);
    expect(result.unsavedTargetRounds).toEqual(["self-review"]);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([
      { referenced_rubric_check_id: 31 },
      { referenced_rubric_check_id: 11 }
    ]);
  });

  it.each([
    ["a mapping", { check: "Correctness" }],
    ["a positive number", 7],
    ["zero", 0],
    ["false", false],
    ["an empty string", ""],
    ["a non-empty string", "self-review"]
  ])(
    "flags malformedErrors (blocking save) and preserves persisted refs when yaml_references is %s",
    (_label, badRefs) => {
      const rubric = gradingCheck(badRefs, [{ id: 500, referenced_rubric_check_id: 11 }]);
      const result = runSaveResolve(rubric);
      expect(result.malformedErrors).toEqual(["Matches self-review: `references` must be a list of references."]);
      expect(result.errors).toEqual([]);
      expect(result.unsavedTargetRounds).toEqual([]);
      expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([{ referenced_rubric_check_id: 11 }]);
    }
  );

  it("flags malformedErrors without throwing and preserves persisted refs when yaml_references is [null]", () => {
    const rubric = gradingCheck([null], [{ id: 500, referenced_rubric_check_id: 11 }]);
    const result = runSaveResolve(rubric);
    expect(result.malformedErrors).toEqual([
      "Matches self-review: Reference 1 is not a mapping with a check, criterion, part, review_round or id."
    ]);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([{ referenced_rubric_check_id: 11 }]);
  });

  it("reports null entries in malformedErrors and still resolves valid sibling entries in the same list", () => {
    const rubric = gradingCheck([
      null,
      { review_round: "self-review", part: "Self", criterion: "Reflection", check: "Explained design" }
    ]);
    const result = runSaveResolve(rubric);
    expect(result.malformedErrors).toEqual([
      "Matches self-review: Reference 1 is not a mapping with a check, criterion, part, review_round or id."
    ]);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([{ referenced_rubric_check_id: 11 }]);
  });

  it("preserves original 1-based entry index when a dirty-round reference precedes a null entry", () => {
    const rubric = gradingCheck(
      [{ review_round: "self-review", part: "Self", criterion: "Reflection", check: "Explained design" }, null],
      [{ id: 500, referenced_rubric_check_id: 11 }]
    );
    const result = runSaveResolve(rubric, { "self-review": true });
    expect(result.unsavedTargetRounds).toEqual(["self-review"]);
    expect(result.malformedErrors).toEqual([
      "Matches self-review: Reference 2 is not a mapping with a check, criterion, part, review_round or id."
    ]);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([{ referenced_rubric_check_id: 11 }]);
  });

  // Codex P1: saveRubric passes a freshly YAML-parsed rubric where `check.references` is undefined
  // (only `yaml_references` is populated). Persisted links to a dirty sibling round must be looked
  // up by check id from the saved rubric so saving an unrelated edit does not delete them.
  it("preserves persisted references from the saved rubric when saving YAML-parsed check with a dirty sibling round", () => {
    const savedGrading = gradingCheck(undefined, [
      { id: 500, referenced_rubric_check_id: 11 },
      { id: 501, referenced_rubric_check_id: 31 }
    ]);
    const yamlText = `name: Grading
parts:
  - id: 20
    name: Code
    criteria:
      - id: 200
        name: Design
        checks:
          - id: 21
            name: Matches self-review
            is_annotation: false
            points: 1
            references:
              - review_round: self-review
                part: Self
                criterion: Reflection
                check: Explained design
              - review_round: meta-grading-review
                part: Meta
                criterion: Quality
                check: Fair grading
`;
    const { rubric: parsedFromYaml } = YamlRubricToHydratedRubric(YAML.parse(yamlText) as YmlRubricType, {
      assignment_id: 1,
      is_private: false,
      review_round: "grading-review"
    });
    // Confirm the YAML parser left `check.references` undefined, matching real saveRubric input.
    expect(parsedFromYaml.rubric_parts[0].rubric_criteria[0].rubric_checks[0].references).toBeUndefined();

    const result = resolveRubricReferencesForSave(parsedFromYaml, {
      allRubrics: [selfReview, savedGrading, metaReview],
      rubricId: savedGrading.id,
      currentReviewRound: "grading-review",
      unsavedStatusPerTab: { "self-review": true }
    });
    expect(result.errors).toEqual([]);
    expect(result.malformedErrors).toEqual([]);
    expect(result.unsavedTargetRounds).toEqual(["self-review"]);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([
      { referenced_rubric_check_id: 31 },
      { referenced_rubric_check_id: 11 }
    ]);
  });

  it("does not resurrect references deliberately deleted from YAML even when saved rubric has them", () => {
    const savedGrading = gradingCheck(undefined, [{ id: 500, referenced_rubric_check_id: 11 }]);
    const yamlWithoutRefs = `name: Grading
parts:
  - id: 20
    name: Code
    criteria:
      - id: 200
        name: Design
        checks:
          - id: 21
            name: Matches self-review
            is_annotation: false
            points: 1
`;
    const { rubric: parsedFromYaml } = YamlRubricToHydratedRubric(YAML.parse(yamlWithoutRefs) as YmlRubricType, {
      assignment_id: 1,
      is_private: false,
      review_round: "grading-review"
    });
    const result = resolveRubricReferencesForSave(parsedFromYaml, {
      allRubrics: [selfReview, savedGrading],
      rubricId: savedGrading.id,
      currentReviewRound: "grading-review",
      unsavedStatusPerTab: {}
    });
    expect(result.errors).toEqual([]);
    expect(result.malformedErrors).toEqual([]);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toBeUndefined();
  });

  it("preserves persisted references from the saved rubric on malformed YAML-parsed references too", () => {
    const savedGrading = gradingCheck(undefined, [{ id: 500, referenced_rubric_check_id: 11 }]);
    const malformedYaml = `name: Grading
parts:
  - id: 20
    name: Code
    criteria:
      - id: 200
        name: Design
        checks:
          - id: 21
            name: Matches self-review
            is_annotation: false
            points: 1
            references:
              check: Correctness
`;
    const { rubric: parsedFromYaml } = YamlRubricToHydratedRubric(YAML.parse(malformedYaml) as YmlRubricType, {
      assignment_id: 1,
      is_private: false,
      review_round: "grading-review"
    });
    const result = resolveRubricReferencesForSave(parsedFromYaml, {
      allRubrics: [selfReview, savedGrading],
      rubricId: savedGrading.id,
      currentReviewRound: "grading-review",
      unsavedStatusPerTab: {}
    });
    expect(result.malformedErrors).toHaveLength(1);
    expect(result.refsByPath.get(rubricCheckPathKey(0, 0, 0))).toEqual([{ referenced_rubric_check_id: 11 }]);
  });

  it.each([
    ["a mapping", "references:\n              check: Correctness", /must be a list/],
    ["a number", "references: 42", /must be a list/],
    ["a non-empty string", "references: self-review", /must be a list/],
    ["an empty string", 'references: ""', /must be a list/],
    ["a list with null", "references:\n              - null", /Reference 1 is not a mapping/]
  ])(
    "end-to-end YAML parse -> save resolution blocks save via malformedErrors for %s",
    (_label, refsYaml, expectedError) => {
      const yamlText = `name: Grading
parts:
  - name: Code
    criteria:
      - name: Design
        checks:
          - name: Matches self-review
            is_annotation: false
            points: 1
            ${refsYaml}
`;
      const { rubric } = YamlRubricToHydratedRubric(YAML.parse(yamlText) as YmlRubricType, {
        assignment_id: 1,
        is_private: false,
        review_round: "grading-review"
      });
      const result = resolveRubricReferencesForSave(rubric, {
        allRubrics: [selfReview],
        rubricId: 0,
        currentReviewRound: "grading-review",
        unsavedStatusPerTab: {}
      });
      expect(result.malformedErrors).toHaveLength(1);
      expect(result.malformedErrors[0]).toMatch(expectedError);
      const err = new MalformedReferencesError(result.malformedErrors);
      expect(err.name).toBe("MalformedReferencesError");
      expect(err.message).toMatch(/Malformed `references`/);
      expect(err.message).toMatch(expectedError);
    }
  );
});
