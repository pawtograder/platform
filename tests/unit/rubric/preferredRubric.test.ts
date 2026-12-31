/**
 * #1402: When legacy duplicate rubrics exist for the same `(assignment_id, review_round)`,
 * frontend selectors must pick the same canonical keeper as the migration's partial unique index:
 * the assignment-linked rubric (`grading_rubric_id`, `self_review_rubric_id`,
 * `meta_grading_rubric_id`) first, then the oldest matching rubric (lowest `id`).
 */
import { getLinkedRubricIdForRound, pickPreferredRubricForRound } from "@/lib/rubric/preferredRubric";
import type { RubricReviewRound } from "@/utils/supabase/DatabaseTypes";

type StubRubric = {
  id: number;
  name: string;
  review_round: RubricReviewRound | null;
};

describe("getLinkedRubricIdForRound", () => {
  const assignment = {
    grading_rubric_id: 10,
    self_review_rubric_id: 20,
    meta_grading_rubric_id: 30
  };

  test("maps each linked review round to its assignment FK column", () => {
    expect(getLinkedRubricIdForRound(assignment, "grading-review")).toBe(10);
    expect(getLinkedRubricIdForRound(assignment, "self-review")).toBe(20);
    expect(getLinkedRubricIdForRound(assignment, "meta-grading-review")).toBe(30);
    expect(getLinkedRubricIdForRound(assignment, "code-walk")).toBeNull();
  });

  test("returns null when assignment or FK is nullish", () => {
    expect(getLinkedRubricIdForRound(undefined, "grading-review")).toBeNull();
    expect(getLinkedRubricIdForRound(null, "self-review")).toBeNull();
    expect(getLinkedRubricIdForRound({ grading_rubric_id: null }, "grading-review")).toBeNull();
  });
});

describe("pickPreferredRubricForRound", () => {
  test("prefers the newer assignment-linked rubric over an older unlinked duplicate", () => {
    const rubrics: StubRubric[] = [
      { id: 201, name: "older unlinked meta", review_round: "meta-grading-review" },
      { id: 202, name: "newer linked meta", review_round: "meta-grading-review" }
    ];
    const assignment = { meta_grading_rubric_id: 202 };

    expect(pickPreferredRubricForRound(rubrics, assignment, "meta-grading-review")?.id).toBe(202);
    // Order-independent: reversed input still returns the linked rubric.
    expect(pickPreferredRubricForRound([...rubrics].reverse(), assignment, "meta-grading-review")?.id).toBe(202);
  });

  test("prefers assignment-linked rubric for grading-review and self-review duplicates", () => {
    const rubrics: StubRubric[] = [
      { id: 101, name: "old grading", review_round: "grading-review" },
      { id: 105, name: "linked grading", review_round: "grading-review" },
      { id: 110, name: "old self", review_round: "self-review" },
      { id: 112, name: "linked self", review_round: "self-review" }
    ];
    const assignment = { grading_rubric_id: 105, self_review_rubric_id: 112 };

    expect(pickPreferredRubricForRound(rubrics, assignment, "grading-review")?.id).toBe(105);
    expect(pickPreferredRubricForRound(rubrics, assignment, "self-review")?.id).toBe(112);
  });

  test("falls back to the oldest (lowest id) rubric when no FK links the round (e.g. code-walk)", () => {
    const rubrics: StubRubric[] = [
      { id: 302, name: "newer code walk", review_round: "code-walk" },
      { id: 301, name: "older code walk", review_round: "code-walk" },
      { id: 305, name: "newest code walk", review_round: "code-walk" }
    ];

    expect(pickPreferredRubricForRound(rubrics, { grading_rubric_id: 302 }, "code-walk")?.id).toBe(301);
  });

  test("falls back to lowest id when assignment FK is null or points to a missing/other-round rubric", () => {
    const rubrics: StubRubric[] = [
      { id: 405, name: "newer meta", review_round: "meta-grading-review" },
      { id: 401, name: "older meta", review_round: "meta-grading-review" },
      { id: 400, name: "grading rubric", review_round: "grading-review" }
    ];

    expect(pickPreferredRubricForRound(rubrics, { meta_grading_rubric_id: null }, "meta-grading-review")?.id).toBe(401);
    expect(pickPreferredRubricForRound(rubrics, { meta_grading_rubric_id: 999 }, "meta-grading-review")?.id).toBe(401);
    // FK pointing to a rubric in a different round must not pick that other-round rubric.
    expect(pickPreferredRubricForRound(rubrics, { meta_grading_rubric_id: 400 }, "meta-grading-review")?.id).toBe(401);
  });

  test("returns undefined when no rubric matches the round or list is empty", () => {
    expect(pickPreferredRubricForRound([], { grading_rubric_id: 1 }, "grading-review")).toBeUndefined();
    expect(pickPreferredRubricForRound(null, { grading_rubric_id: 1 }, "grading-review")).toBeUndefined();
    expect(
      pickPreferredRubricForRound([{ id: 1, name: "no round", review_round: null }], {}, "grading-review")
    ).toBeUndefined();
  });
});
