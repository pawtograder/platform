import { YamlRubricToHydratedRubric } from "@/lib/rubric/parse";
import { NegativePointsError, type PointsValidationWarning } from "@/lib/rubric/pointsSanitize";
import { resolveYamlReferencesForGui } from "@/lib/rubric/references";
import { HydratedRubricToYamlRubric } from "@/lib/rubric/serialize";
import type { HydratedRubric, YmlRubricType } from "@/utils/supabase/DatabaseTypes";
import * as YAML from "yaml";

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

/** Why a stashed source draft can't be reopened in the GUI editor without losing part of it. */
export type SourceOnlyReason = "unparseable" | "negative_points" | "unresolved_references" | "non_string_names";

export type StashedSourceDraft = {
  /**
   * The rubric the GUI editor renders if the round is reopened in GUI mode: the draft text
   * hydrated, with its cross-round references resolved. When `sourceOnly` is set this is the
   * rubric the draft started from, and the round must reopen in source mode instead.
   */
  activeRubric: HydratedRubric | undefined;
  /** The sidebar preview for the draft text, as the (cancelled) debounced parse would have set it. */
  sidebar: HydratedRubric | undefined;
  /** The source-mode negative-points banner for the draft text. */
  pointsWarnings: PointsValidationWarning[];
  /**
   * Set when the GUI can't represent the draft text, so reopening the round in GUI mode would let
   * the next GUI edit or save overwrite the text with `activeRubric`.
   */
  sourceOnly: SourceOnlyReason | null;
  /** Human-readable detail for `sourceOnly` (the parse error or the unresolved references). */
  sourceOnlyDetail: string[];
};

/**
 * Hydrates a source-mode draft as the round is left, so the stash holds what the user typed in
 * every form the page needs on return (#1424). Source mode edits only the text: `activeRubric` and
 * the sidebar are still whatever they were before the last edit (the sidebar parse runs on a 1s
 * debounce that the round switch cancels).
 *
 * The text is parsed the way switching from source to GUI mode parses it. When the GUI could not
 * show the text faithfully (it does not parse, has negative points the GUI would absolutize, or
 * references a check that does not resolve), `sourceOnly` says so and the caller reopens the round
 * in source mode.
 */
export function hydrateSourceDraftForStash(args: {
  value: string;
  /** The rubric the draft started from (the page's `activeRubric`). */
  baseRubric: HydratedRubric | undefined;
  /** The sidebar as it stood, kept when the text doesn't parse. */
  currentSidebar: HydratedRubric | undefined;
  /** The points warnings as they stood, kept when the text doesn't parse. */
  currentPointsWarnings: PointsValidationWarning[];
  assignmentId: number;
  classId: number;
  reviewRound: NonNullable<HydratedRubric["review_round"]>;
  /** The other rounds' rubrics, which cross-round references resolve against. */
  otherRubrics: HydratedRubric[];
}): StashedSourceDraft {
  if (args.value.trim() === "") {
    // Same as switching an emptied buffer to GUI mode: the rubric was wiped.
    return { activeRubric: undefined, sidebar: undefined, pointsWarnings: [], sourceOnly: null, sourceOnlyDetail: [] };
  }
  let parsed: HydratedRubric;
  let warnings: PointsValidationWarning[];
  try {
    ({ rubric: parsed, warnings } = YamlRubricToHydratedRubric(YAML.parse(args.value) as YmlRubricType, {
      assignment_id: args.assignmentId,
      is_private: false,
      review_round: args.reviewRound
    }));
  } catch (e) {
    return {
      activeRubric: args.baseRubric,
      sidebar: args.currentSidebar,
      pointsWarnings: args.currentPointsWarnings,
      sourceOnly: "unparseable",
      sourceOnlyDetail: [e instanceof Error ? e.message : String(e)]
    };
  }
  parsed.id = args.baseRubric && args.baseRubric.id > 0 ? args.baseRubric.id : 0;
  parsed.assignment_id = args.assignmentId;
  parsed.class_id = args.classId;
  parsed.review_round = args.reviewRound;
  const badNames = nonStringNamePaths(parsed);
  if (badNames.length > 0) {
    return {
      activeRubric: args.baseRubric,
      sidebar: args.currentSidebar,
      pointsWarnings: args.currentPointsWarnings,
      sourceOnly: "non_string_names",
      sourceOnlyDetail: badNames
    };
  }
  if (warnings.length > 0) {
    return {
      activeRubric: args.baseRubric,
      sidebar: parsed,
      pointsWarnings: warnings,
      sourceOnly: "negative_points",
      sourceOnlyDetail: []
    };
  }
  let resolved: HydratedRubric;
  let errors: string[];
  try {
    ({ rubric: resolved, errors } = resolveYamlReferencesForGui(parsed, {
      otherRubrics: args.otherRubrics,
      currentReviewRound: args.reviewRound
    }));
  } catch (e) {
    // A malformed reference the guards above did not anticipate: keep the draft as source rather
    // than letting the throw block the round switch.
    errors = [e instanceof Error ? e.message : String(e)];
    resolved = parsed;
  }
  if (errors.length > 0) {
    return {
      activeRubric: args.baseRubric,
      sidebar: parsed,
      pointsWarnings: [],
      sourceOnly: "unresolved_references",
      sourceOnlyDetail: errors
    };
  }
  return { activeRubric: resolved, sidebar: resolved, pointsWarnings: [], sourceOnly: null, sourceOnlyDetail: [] };
}

/**
 * Paths of the rubric, part, criterion and check names that are not strings. YAML hydration does
 * not type-check them (`name: 123` or `name: [a]` arrive as a number or a list), and the GUI
 * editor's `validateRubric` calls `.trim()` on each, so such a rubric would crash the GUI. The
 * sidebar renders the same names, so the caller keeps the existing preview too.
 */
export function nonStringNamePaths(rubric: HydratedRubric): string[] {
  const bad: string[] = [];
  const isString = (v: unknown) => typeof v === "string";
  if (!isString(rubric.name)) bad.push("name");
  (rubric.rubric_parts ?? []).forEach((part, p) => {
    if (!isString(part.name)) bad.push(`parts[${p}].name`);
    (part.rubric_criteria ?? []).forEach((criterion, c) => {
      if (!isString(criterion.name)) bad.push(`parts[${p}].criteria[${c}].name`);
      (criterion.rubric_checks ?? []).forEach((check, k) => {
        if (!isString(check.name)) bad.push(`parts[${p}].criteria[${c}].checks[${k}].name`);
      });
    });
  });
  return bad;
}

/**
 * Whether a source-mode buffer differs from the saved rubric, for the unsaved-changes indicator.
 * Both sides are serialized the same way and compared as text.
 *
 * The buffer's references hydrate into `yaml_references`, which the serializer ignores, so they are
 * resolved onto `references` first. Without that, adding a reference to an otherwise unchanged
 * rubric reads as clean and the round switch drops the draft. A reference that does not resolve
 * can't be compared, so it counts as a change. Text that does not parse counts as a change too.
 */
export function sourceBufferDiffersFromSaved(args: {
  value: string;
  saved: HydratedRubric;
  assignmentId: number;
  /** The other rounds' rubrics, which cross-round references resolve against. */
  otherRubrics: HydratedRubric[];
}): boolean {
  const { saved } = args;
  try {
    // Warnings ignored: this is a pure diff. YamlRubricToHydratedRubric absolutizes negatives, so
    // a buffer holding `-5` against a saved `5` reports as unchanged; the source-mode warning
    // banner is what tells the author their buffer needs fixing.
    const { rubric: parsed } = YamlRubricToHydratedRubric(YAML.parse(args.value) as YmlRubricType, {
      assignment_id: args.assignmentId,
      is_private: false,
      review_round: saved.review_round || "grading-review"
    });
    // Ensure consistent fields for comparison
    parsed.review_round = saved.review_round;
    parsed.assignment_id = saved.assignment_id;
    parsed.class_id = saved.class_id;
    parsed.id = saved.id;
    const { rubric: current, errors } = resolveYamlReferencesForGui(parsed, {
      otherRubrics: args.otherRubrics,
      currentReviewRound: saved.review_round
    });
    if (errors.length > 0) return true;
    return YAML.stringify(HydratedRubricToYamlRubric(saved)) !== YAML.stringify(HydratedRubricToYamlRubric(current));
  } catch {
    return true;
  }
}

/** Toast text for a round reopened in source mode because its draft is `sourceOnly`. */
export function sourceOnlyRestoreMessage(round: string, reason: SourceOnlyReason, detail: string[]): string {
  const why =
    reason === "unparseable"
      ? `its unsaved YAML does not parse${detail[0] ? ` (${detail[0]})` : ""}`
      : reason === "negative_points"
        ? "its unsaved YAML has negative points, which the visual editor would change"
        : reason === "non_string_names"
          ? `its unsaved YAML has names that are not text${detail.length > 0 ? ` (${detail.join(", ")})` : ""}`
          : `its unsaved YAML has references that don't resolve${detail.length > 0 ? ` (${detail.join(" ")})` : ""}`;
  return `The '${round}' rubric reopened in source mode because ${why}. Fix it there to keep editing visually; your text is unchanged.`;
}

export type PrepareSourceYamlForGuiResult =
  | { ok: true; rubric: HydratedRubric | undefined }
  | { ok: false; reason: SourceOnlyReason; message: string; detail: string[] };

/**
 * Parses and validates live YAML source text before switching the rubric editor from source mode
 * to GUI mode. Refuses the switch whenever the GUI would crash (unparseable YAML, non-string
 * names) or silently alter/drop what the author typed (negative points, unresolved or malformed
 * references).
 */
export function prepareSourceYamlForGui(args: {
  liveValue: string;
  assignmentId: number;
  classId?: number;
  reviewRound: NonNullable<HydratedRubric["review_round"]>;
  existingRubricId?: number;
  otherRubrics: HydratedRubric[];
}): PrepareSourceYamlForGuiResult {
  if (!args.liveValue || args.liveValue.trim() === "") {
    return { ok: true, rubric: undefined };
  }
  let parsedHydrated: HydratedRubric;
  let switchWarnings: PointsValidationWarning[];
  try {
    const parsed = YAML.parse(args.liveValue) as YmlRubricType;
    ({ rubric: parsedHydrated, warnings: switchWarnings } = YamlRubricToHydratedRubric(parsed, {
      assignment_id: args.assignmentId,
      is_private: false,
      review_round: args.reviewRound
    }));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      reason: "unparseable",
      message: `YAML must be valid before switching: ${msg}`,
      detail: [msg]
    };
  }
  const badNames = nonStringNamePaths(parsedHydrated);
  if (badNames.length > 0) {
    return {
      ok: false,
      reason: "non_string_names",
      message: `Names must be text before switching to GUI: ${badNames.join(", ")}`,
      detail: badNames
    };
  }
  if (switchWarnings.length > 0) {
    // Refuse rather than switch. Switching materializes the absolutized values into the
    // GUI draft, and the next GUI -> source flush would then overwrite the user's own `-5`
    // with `5` in their buffer — silently changing what they wrote.
    return {
      ok: false,
      reason: "negative_points",
      message: new NegativePointsError(switchWarnings).message,
      detail: []
    };
  }
  // The GUI edits check.references; the YAML's references arrive as yaml_references and
  // would be dropped by the next GUI -> YAML sync unless resolved here.
  let withReferences: HydratedRubric;
  let referenceErrors: string[];
  try {
    ({ rubric: withReferences, errors: referenceErrors } = resolveYamlReferencesForGui(parsedHydrated, {
      otherRubrics: args.otherRubrics,
      currentReviewRound: args.reviewRound
    }));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      reason: "unresolved_references",
      message: `Fix these references first, or the GUI would drop them: ${msg}`,
      detail: [msg]
    };
  }
  if (referenceErrors.length > 0) {
    return {
      ok: false,
      reason: "unresolved_references",
      message: `Fix these references first, or the GUI would drop them: ${referenceErrors.join(" ")}`,
      detail: referenceErrors
    };
  }
  const hydrated = withReferences;
  hydrated.assignment_id = args.assignmentId;
  if (args.classId !== undefined) {
    hydrated.class_id = args.classId;
  }
  hydrated.review_round = args.reviewRound;
  if (args.existingRubricId && args.existingRubricId > 0) {
    hydrated.id = args.existingRubricId;
  }
  return { ok: true, rubric: hydrated };
}
