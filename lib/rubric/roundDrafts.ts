/**
 * Per-review-round draft bookkeeping for the rubric editor (#1424).
 *
 * The editor shows one round at a time, but each round can hold an unsaved draft: the open round's
 * lives in page state, the others in a stash keyed by round. A save is asynchronous and reloads
 * every rubric when it finishes, so by then the user may be on another round with its own draft.
 * These helpers keep that reload from touching anything but the round that was saved.
 */

export type ServerRubricSyncPlan = {
  /** Replace the editor's rubric (and so the GUI draft) with the server's. */
  replaceEditor: boolean;
  /** Replace the saved baseline the unsaved-changes indicator and Reset compare against. */
  replaceBaseline: boolean;
};

/**
 * What to do when the server copy of the open round's rubric changes: after any save (of this
 * round or another), a realtime update, or a background refetch.
 *
 * - No unsaved draft: adopt the server copy as both the editor content and the baseline.
 * - Unsaved draft: keep the draft. Advance the baseline to the server copy so the indicator and
 *   Reset reflect what is saved now. The draft's own base rubric is tracked separately, and a save
 *   refuses to overwrite a rubric the draft did not start from.
 * - Unsaved draft and no server copy: keep both. On a round switch the hydrated rubric is briefly
 *   undefined, and the draft (possibly of a rubric not created yet) must survive that.
 */
export function planServerRubricSync(args: {
  hasServerRubric: boolean;
  hasUnsavedDraft: boolean;
}): ServerRubricSyncPlan {
  if (!args.hasUnsavedDraft) return { replaceEditor: true, replaceBaseline: true };
  return { replaceEditor: false, replaceBaseline: args.hasServerRubric };
}
