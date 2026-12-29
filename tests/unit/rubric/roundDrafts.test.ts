import { findMissingNoSubmissionPenalty } from "@/lib/rubric/authoringWarnings";
import { hydrateSourceDraftForStash, planServerRubricSync, sourceOnlyRestoreMessage } from "@/lib/rubric/roundDrafts";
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

describe("sourceOnlyRestoreMessage", () => {
  it("names the round and the reason, and says the text is unchanged", () => {
    expect(sourceOnlyRestoreMessage("grading-review", "unparseable", ["bad indent"])).toBe(
      "The 'grading-review' rubric reopened in source mode because its unsaved YAML does not parse (bad indent). Fix it there to keep editing visually; your text is unchanged."
    );
    expect(sourceOnlyRestoreMessage("self-review", "negative_points", [])).toMatch(/negative points/);
    expect(sourceOnlyRestoreMessage("meta-review", "unresolved_references", ["X: did not resolve."])).toMatch(
      /references that don't resolve \(X: did not resolve\.\)/
    );
  });
});
