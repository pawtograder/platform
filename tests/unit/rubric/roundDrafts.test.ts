import { planServerRubricSync } from "@/lib/rubric/roundDrafts";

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
