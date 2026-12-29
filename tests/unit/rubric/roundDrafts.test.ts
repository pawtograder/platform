import { findMissingNoSubmissionPenalty } from "@/lib/rubric/authoringWarnings";
import {
  hydrateSourceDraftForStash,
  nonStringNamePaths,
  planServerRubricSync,
  sourceBufferDiffersFromSaved,
  sourceOnlyRestoreMessage
} from "@/lib/rubric/roundDrafts";
import { YamlRubricToHydratedRubric } from "@/lib/rubric/parse";
import * as YAML from "yaml";
import { HydratedRubricToYamlRubric } from "@/lib/rubric/serialize";
import type { PointsValidationWarning } from "@/lib/rubric/pointsSanitize";
import type { HydratedRubric } from "@/utils/supabase/DatabaseTypes";
import { resolveYamlReferencesForGui } from "@/lib/rubric/references";

// Pass-through, so a test can make reference resolution throw once.
jest.mock("@/lib/rubric/references", () => {
  const actual = jest.requireActual("@/lib/rubric/references");
  return { ...actual, resolveYamlReferencesForGui: jest.fn(actual.resolveYamlReferencesForGui) };
});

/**
 * #1424: saving one round reloads every rubric. The open round's server-sync must not replace
 * its unsaved draft.
 */
describe("planServerRubricSync", () => {
  it("adopts the server rubric as editor and baseline when the round has no draft", () => {
    expect(planServerRubricSync({ hasServerRubric: true, hasUnsavedDraft: false })).toEqual({
      replaceEditor: true,
      replaceBaseline: true
    });
  });

  it("clears editor and baseline when the round has no draft and no server rubric", () => {
    expect(planServerRubricSync({ hasServerRubric: false, hasUnsavedDraft: false })).toEqual({
      replaceEditor: true,
      replaceBaseline: true
    });
  });

  it("keeps an unsaved draft and only advances the baseline when the server rubric reloads", () => {
    expect(planServerRubricSync({ hasServerRubric: true, hasUnsavedDraft: true })).toEqual({
      replaceEditor: false,
      replaceBaseline: true
    });
  });

  it("keeps both draft and baseline while the server rubric is momentarily absent (round switch)", () => {
    expect(planServerRubricSync({ hasServerRubric: false, hasUnsavedDraft: true })).toEqual({
      replaceEditor: false,
      replaceBaseline: false
    });
  });
});

/** A saved self-review rubric for grading-review references to point at. */
const selfReview: HydratedRubric = {
  id: 1,
  class_id: 3,
  assignment_id: 5,
  created_at: "",
  name: "Self review",
  description: null,
  is_private: false,
  review_round: "self-review",
  cap_score_to_assignment_points: false,
  hide_unless_assigned: false,
  rubric_parts: [
    {
      id: 10,
      name: "Self",
      description: null,
      exam_question_id: null,
      ordinal: 0,
      rubric_id: 1,
      class_id: 3,
      created_at: "",
      data: null,
      assignment_id: 5,
      is_individual_grading: false,
      is_assign_to_student: false,
      rubric_criteria: [
        {
          id: 100,
          name: "Reflection",
          description: null,
          exam_question_id: null,
          is_deduction_only: false,
          ordinal: 0,
          rubric_id: 1,
          assignment_id: 5,
          class_id: 3,
          created_at: "",
          data: null,
          rubric_part_id: 10,
          is_additive: true,
          total_points: 5,
          max_checks_per_submission: null,
          min_checks_per_submission: null,
          rubric_checks: [
            {
              id: 11,
              name: "Explained design",
              description: null,
              exam_question_id: null,
              ordinal: 0,
              rubric_id: 1,
              assignment_id: 5,
              class_id: 3,
              created_at: "",
              data: null,
              rubric_criteria_id: 100,
              file: null,
              artifact: null,
              group: null,
              is_annotation: false,
              is_comment_required: false,
              is_required: false,
              max_annotations: null,
              points: 5,
              annotation_target: null,
              student_visibility: "always",
              kpi_category: null
            }
          ]
        }
      ]
    }
  ]
} as HydratedRubric;

/** The saved grading rubric a source draft started from. */
const base = { id: 42, class_id: 3, assignment_id: 5, name: "Saved", rubric_parts: [] } as unknown as HydratedRubric;
const staleSidebar = { id: 42, name: "stale preview", rubric_parts: [] } as unknown as HydratedRubric;
const staleWarnings = [{ path: "old", value: -1 }] as unknown as PointsValidationWarning[];

function stash(value: string, otherRubrics: HydratedRubric[] = [selfReview]) {
  return hydrateSourceDraftForStash({
    value,
    baseRubric: base,
    currentSidebar: staleSidebar,
    currentPointsWarnings: staleWarnings,
    assignmentId: 5,
    classId: 3,
    reviewRound: "grading-review",
    otherRubrics
  });
}

/** One Deduct from total criterion and annotation-only checks, so it needs a No submission penalty. */
const draftYaml = (extraCheck = "") => `name: Draft grading
parts:
  - name: Code
    criteria:
      - name: Design
        is_additive: false
        total_points: 12
        checks:
          - name: Unclear naming
            is_annotation: true
            max_annotations: 3
            points: 2
${extraCheck}`;

describe("hydrateSourceDraftForStash", () => {
  it("hydrates valid text into the GUI rubric, keeping the base rubric's id and the page context", () => {
    const result = stash(draftYaml());
    expect(result.sourceOnly).toBeNull();
    expect(result.activeRubric).toMatchObject({
      id: 42,
      class_id: 3,
      assignment_id: 5,
      review_round: "grading-review",
      name: "Draft grading"
    });
  });

  // Codex P2: the round switch cancels the pending debounced parse, and a restored round skips
  // reparsing, so the stash has to carry the preview for the text itself.
  it("stores the parsed draft as the sidebar, replacing the stale preview", () => {
    const result = stash(draftYaml());
    expect(result.sidebar).not.toBe(staleSidebar);
    expect(result.sidebar?.name).toBe("Draft grading");
    expect(result.sidebar?.rubric_parts.map((p) => p.name)).toEqual(["Code"]);
    expect(result.pointsWarnings).toEqual([]);
    // The no-submission nudge and its button read the sidebar rubric.
    expect(findMissingNoSubmissionPenalty(result.sidebar)?.penaltyPoints).toBe(12);
  });

  // Codex P1: unparseable text would be clobbered by the base rubric if restored in GUI mode.
  it("marks unparseable text source-only and keeps the base rubric and the existing preview", () => {
    const result = stash("name: [unclosed");
    expect(result.sourceOnly).toBe("unparseable");
    expect(result.sourceOnlyDetail[0]).toBeTruthy();
    expect(result.activeRubric).toBe(base);
    expect(result.sidebar).toBe(staleSidebar);
    expect(result.pointsWarnings).toBe(staleWarnings);
  });

  it("marks text that parses but isn't a valid rubric source-only", () => {
    expect(
      stash("name: Draft\nparts:\n  - name: P\n    criteria:\n      - name: C\n        checks: []\n").sourceOnly
    ).toBe("unparseable");
  });

  // Codex P1: the GUI would absolutize negative points, overwriting what the author typed.
  it("marks negative-points text source-only but still previews it with its warnings", () => {
    const result = stash(draftYaml().replace("points: 2", "points: -2"));
    expect(result.sourceOnly).toBe("negative_points");
    expect(result.activeRubric).toBe(base);
    expect(result.sidebar?.name).toBe("Draft grading");
    expect(result.pointsWarnings.length).toBeGreaterThan(0);
  });

  // Codex P1: references parse into yaml_references, which the GUI and its serializer ignore.
  const referencingCheck = `          - name: Matches self-review
            is_annotation: false
            points: 1
            references:
              - review_round: self-review
                part: Self
                criterion: Reflection
                check: Explained design
`;

  it("resolves cross-round references so a GUI restore serializes them back out", () => {
    const result = stash(draftYaml(referencingCheck));
    expect(result.sourceOnly).toBeNull();
    const check = result.activeRubric!.rubric_parts[0].rubric_criteria[0].rubric_checks[1];
    expect(check.references).toEqual([{ referenced_rubric_check_id: 11 }]);
    const yaml = HydratedRubricToYamlRubric(result.activeRubric!, { allRubrics: [selfReview] });
    expect(yaml.parts[0].criteria[0].checks[1].references).toEqual([
      { review_round: "self-review", part: "Self", criterion: "Reflection", check: "Explained design" }
    ]);
  });

  it("marks text with references that don't resolve source-only instead of dropping them", () => {
    const result = stash(draftYaml(referencingCheck), []);
    expect(result.sourceOnly).toBe("unresolved_references");
    expect(result.sourceOnlyDetail.join(" ")).toMatch(/Matches self-review: .*did not resolve/);
    expect(result.activeRubric).toBe(base);
    expect(result.sidebar?.name).toBe("Draft grading");
  });

  // Codex P2: a malformed reference entry must stash the draft as source, not throw and block the switch.
  it.each([
    ["a null entry", "              - null\n"],
    ["a scalar entry", "              - 7\n"],
    ["a list entry", "              - [self-review]\n"]
  ])("marks a reference list with %s source-only", (_label, entry) => {
    const result = stash(
      draftYaml(`          - name: Matches self-review
            is_annotation: false
            points: 1
            references:
${entry}`)
    );
    expect(result.sourceOnly).toBe("unresolved_references");
    expect(result.sourceOnlyDetail.join(" ")).toMatch(/Reference 1 is not a mapping/);
    expect(result.activeRubric).toBe(base);
    expect(result.sidebar?.name).toBe("Draft grading");
  });

  it("marks a references value that is not a list source-only", () => {
    const result = stash(
      draftYaml(`          - name: Matches self-review
            is_annotation: false
            points: 1
            references: self-review
`)
    );
    expect(result.sourceOnly).toBe("unresolved_references");
    expect(result.sourceOnlyDetail.join(" ")).toMatch(/must be a list/);
  });

  it("stashes the draft source-only when reference resolution throws", () => {
    jest.mocked(resolveYamlReferencesForGui).mockImplementationOnce(() => {
      throw new TypeError("boom");
    });
    const result = stash(draftYaml());
    expect(result.sourceOnly).toBe("unresolved_references");
    expect(result.sourceOnlyDetail).toEqual(["boom"]);
    expect(result.activeRubric).toBe(base);
    expect(result.sidebar?.name).toBe("Draft grading");
  });

  // Codex P2: YAML lets a name be a number or a list, and the GUI's validateRubric calls .trim() on it.
  it.each([
    ["the rubric", (y: string) => y.replace("name: Draft grading", "name: 2026"), "name"],
    ["a part", (y: string) => y.replace("- name: Code", "- name: [Code]"), "parts[0].name"],
    ["a criterion", (y: string) => y.replace("- name: Design", "- name: 7"), "parts[0].criteria[0].name"],
    [
      "a check",
      (y: string) => y.replace("- name: Unclear naming", "- name: {a: b}"),
      "parts[0].criteria[0].checks[0].name"
    ]
  ])("marks a draft whose %s name is not a string source-only", (_label, edit, path) => {
    const result = stash(edit(draftYaml()));
    expect(result.sourceOnly).toBe("non_string_names");
    expect(result.sourceOnlyDetail).toEqual([path]);
    expect(result.activeRubric).toBe(base);
    expect(result.sidebar).toBe(staleSidebar);
    expect(result.pointsWarnings).toBe(staleWarnings);
  });

  it("treats an emptied buffer as a wiped rubric, as switching it to GUI mode does", () => {
    expect(stash("  \n")).toEqual({
      activeRubric: undefined,
      sidebar: undefined,
      pointsWarnings: [],
      sourceOnly: null,
      sourceOnlyDetail: []
    });
  });

  it("gives a new rubric (base id <= 0) id 0", () => {
    const result = hydrateSourceDraftForStash({
      value: draftYaml(),
      baseRubric: undefined,
      currentSidebar: undefined,
      currentPointsWarnings: [],
      assignmentId: 5,
      classId: 3,
      reviewRound: "grading-review",
      otherRubrics: []
    });
    expect(result.activeRubric?.id).toBe(0);
  });
});

describe("nonStringNamePaths", () => {
  it("returns nothing for a rubric whose names are all strings", () => {
    expect(nonStringNamePaths(selfReview)).toEqual([]);
  });
});

/**
 * Codex P1: source mode's unsaved-changes check serialized the buffer without its references
 * (they hydrate into yaml_references, which the serializer ignores), so a draft whose only edit
 * added a reference read as clean and was dropped on the round switch.
 */
describe("sourceBufferDiffersFromSaved", () => {
  const savedYaml = draftYaml();
  const saved = (() => {
    const { rubric } = YamlRubricToHydratedRubric(YAML.parse(savedYaml), {
      assignment_id: 5,
      is_private: false,
      review_round: "grading-review"
    });
    return { ...rubric, id: 42, class_id: 3, assignment_id: 5, review_round: "grading-review" } as HydratedRubric;
  })();
  const differs = (value: string, otherRubrics: HydratedRubric[] = [selfReview]) =>
    sourceBufferDiffersFromSaved({ value, saved, assignmentId: 5, otherRubrics });
  const referencingCheck = `          - name: Unclear naming
            is_annotation: true
            max_annotations: 3
            points: 2
            references:
              - review_round: self-review
                part: Self
                criterion: Reflection
                check: Explained design
`;
  const withReference = savedYaml.replace(
    /          - name: Unclear naming\n            is_annotation: true\n            max_annotations: 3\n            points: 2\n/,
    referencingCheck
  );

  it("reports the unchanged buffer as clean", () => {
    expect(withReference).not.toBe(savedYaml);
    expect(differs(savedYaml)).toBe(false);
  });

  it("reports a buffer whose only edit adds a resolvable reference as changed", () => {
    expect(differs(withReference)).toBe(true);
  });

  it("reports a buffer with a reference that does not resolve as changed", () => {
    expect(differs(withReference, [])).toBe(true);
  });

  it("reports a buffer whose references match the saved rubric's as clean", () => {
    const savedWithRef = structuredClone(saved);
    savedWithRef.rubric_parts[0].rubric_criteria[0].rubric_checks[0].references = [
      { id: 900, referenced_rubric_check_id: 11 }
    ] as HydratedRubric["rubric_parts"][number]["rubric_criteria"][number]["rubric_checks"][number]["references"];
    expect(
      sourceBufferDiffersFromSaved({
        value: withReference,
        saved: savedWithRef,
        assignmentId: 5,
        otherRubrics: [selfReview]
      })
    ).toBe(false);
  });

  it("reports unparseable text as changed", () => {
    expect(differs("name: [unclosed")).toBe(true);
  });
});

describe("sourceOnlyRestoreMessage", () => {
  it("names the round and the reason, and says the text is unchanged", () => {
    expect(sourceOnlyRestoreMessage("grading-review", "unparseable", ["bad indent"])).toBe(
      "The 'grading-review' rubric reopened in source mode because its unsaved YAML does not parse (bad indent). Fix it there to keep editing visually; your text is unchanged."
    );
    expect(sourceOnlyRestoreMessage("self-review", "negative_points", [])).toMatch(/negative points/);
    expect(sourceOnlyRestoreMessage("meta-review", "unresolved_references", ["X: did not resolve."])).toMatch(
      /references that don't resolve \(X: did not resolve\.\)/
    );
    expect(sourceOnlyRestoreMessage("grading-review", "non_string_names", ["parts[0].name"])).toMatch(
      /names that are not text \(parts\[0\]\.name\)/
    );
  });
});
