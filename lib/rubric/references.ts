import {
  HydratedRubric,
  HydratedRubricCheck,
  HydratedRubricCheckReference,
  YamlReference
} from "@/utils/supabase/DatabaseTypes";

/**
 * A reference that has been resolved against a known set of rubrics. `id` is the
 * DB row id if this reference already exists; absent means the save flow should
 * create the row.
 */
export type ResolvedReference = {
  referenced_rubric_check_id: number;
  id?: number;
};

export type ResolveContext = {
  /** All other rubrics on the same assignment, hydrated with parts/criteria/checks. */
  otherRubrics: HydratedRubric[];
  /** Existing reference rows for the rubric currently being edited; used to round-trip the `id` field. */
  existingReferences?: HydratedRubricCheckReference[];
  /**
   * The review_round of the rubric whose check owns these references. Used to
   * reject same-round targets (cross-round references only).
   */
  currentReviewRound: HydratedRubric["review_round"];
};

type IndexedCheck = {
  check: HydratedRubricCheck;
  partName: string;
  criterionName: string;
  reviewRound: HydratedRubric["review_round"];
  rubricId: number;
};

function indexChecks(rubrics: HydratedRubric[]): IndexedCheck[] {
  const indexed: IndexedCheck[] = [];
  for (const rubric of rubrics) {
    for (const part of rubric.rubric_parts) {
      for (const crit of part.rubric_criteria) {
        for (const check of crit.rubric_checks) {
          indexed.push({
            check,
            partName: part.name,
            criterionName: crit.name,
            reviewRound: rubric.review_round,
            rubricId: rubric.id
          });
        }
      }
    }
  }
  return indexed;
}

function describeReference(ref: YamlReference): string {
  if (ref.id !== undefined) return `id ${ref.id}`;
  const parts: string[] = [];
  if (ref.review_round) parts.push(ref.review_round);
  if (ref.part) parts.push(`part "${ref.part}"`);
  if (ref.criterion) parts.push(`criterion "${ref.criterion}"`);
  if (ref.check) parts.push(`check "${ref.check}"`);
  return parts.length > 0 ? parts.join(" › ") : "(empty reference)";
}

/**
 * Resolve `references` parsed from YAML against the hydrated trees of the other
 * rubrics on the same assignment. Returns numeric `referenced_rubric_check_id`s
 * plus a list of human-readable error messages for unresolvable references.
 *
 * Resolution rules:
 *  - Prefer `id` when it resolves to a real check.
 *  - Otherwise match on (review_round, part, criterion, check) names.
 *  - Reject targets in the same review_round as the referencing check.
 *  - Each reference must resolve to exactly one target check.
 */
export function resolveReferences(
  refs: YamlReference[] | undefined,
  context: ResolveContext
): { resolved: ResolvedReference[]; errors: string[] } {
  if (refs === undefined || refs === null) return { resolved: [], errors: [] };
  // `references` comes from author-written YAML, so its shape is not guaranteed.
  if (!Array.isArray(refs)) return { resolved: [], errors: ["`references` must be a list of references."] };
  if (refs.length === 0) return { resolved: [], errors: [] };

  const errors: string[] = [];
  const resolved: ResolvedReference[] = [];
  const indexed = indexChecks(context.otherRubrics);
  const existingByTarget = new Map<number, number>();
  for (const ex of context.existingReferences ?? []) {
    if (ex.id !== undefined) existingByTarget.set(ex.referenced_rubric_check_id, ex.id);
  }

  for (const [index, entry] of (refs as unknown[]).entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`Reference ${index + 1} is not a mapping with a check, criterion, part, review_round or id.`);
      continue;
    }
    // Every field of a reference is optional, so any mapping is one.
    const ref = entry as YamlReference;
    let target: IndexedCheck | undefined;

    if (ref.id !== undefined) {
      target = indexed.find((ic) => ic.check.id === ref.id);
    }
    if (!target) {
      const matches = indexed.filter((ic) => {
        if (ref.review_round && ic.reviewRound !== ref.review_round) return false;
        if (ref.part && ic.partName !== ref.part) return false;
        if (ref.criterion && ic.criterionName !== ref.criterion) return false;
        if (ref.check && ic.check.name !== ref.check) return false;
        return ref.review_round || ref.part || ref.criterion || ref.check ? true : false;
      });
      if (matches.length === 1) {
        target = matches[0];
      } else if (matches.length > 1) {
        errors.push(`Reference ${describeReference(ref)} is ambiguous — matches ${matches.length} checks.`);
        continue;
      }
    }

    if (!target) {
      errors.push(`Reference ${describeReference(ref)} did not resolve to a known check.`);
      continue;
    }

    if (target.reviewRound === context.currentReviewRound) {
      errors.push(
        `Reference ${describeReference(ref)} targets the same review round (${target.reviewRound}) — references must be cross-round.`
      );
      continue;
    }

    const resolvedRef: ResolvedReference = { referenced_rubric_check_id: target.check.id };
    const existingRowId = existingByTarget.get(target.check.id);
    if (existingRowId !== undefined) resolvedRef.id = existingRowId;
    resolved.push(resolvedRef);
  }

  return { resolved, errors };
}

/**
 * Emit YAML `YamlReference[]` for a set of resolved references, preferring the
 * name-keyed form. Falls back to `{ id }` only when the target name is ambiguous
 * across the hydrated rubrics, or the target check id can't be located at all.
 */
export function serializeReferences(
  refs: HydratedRubricCheckReference[] | ResolvedReference[] | undefined,
  allRubrics: HydratedRubric[]
): YamlReference[] {
  if (!refs || refs.length === 0) return [];
  const indexed = indexChecks(allRubrics);
  const out: YamlReference[] = [];
  for (const ref of refs) {
    const targetId = ref.referenced_rubric_check_id;
    const target = indexed.find((ic) => ic.check.id === targetId);
    if (!target) {
      out.push({ id: targetId });
      continue;
    }
    // Check whether the name path is unambiguous across rubrics.
    const sameName = indexed.filter(
      (ic) =>
        ic.reviewRound === target.reviewRound &&
        ic.partName === target.partName &&
        ic.criterionName === target.criterionName &&
        ic.check.name === target.check.name
    );
    if (sameName.length > 1) {
      out.push({ id: targetId });
      continue;
    }
    out.push({
      review_round: target.reviewRound ?? undefined,
      part: target.partName,
      criterion: target.criterionName,
      check: target.check.name
    });
  }
  return out;
}

/**
 * Moves the `references` a rubric was parsed with (`check.yaml_references`, the name-keyed YAML
 * form) onto `check.references` (target check ids), which is the field the GUI editor reads and
 * `HydratedRubricToYamlRubric` writes back out. A rubric hydrated from YAML carries only
 * `yaml_references`, so handing it to the GUI without this step drops every cross-round reference
 * on the next GUI edit or save.
 *
 * Returns a copy; the input is not mutated. `errors` lists every reference that did not resolve.
 * The copy keeps those checks' resolvable references only, so a caller that must not lose
 * anything should treat a non-empty `errors` as "keep editing the source".
 */
export function resolveYamlReferencesForGui(
  rubric: HydratedRubric,
  context: Omit<ResolveContext, "existingReferences">
): { rubric: HydratedRubric; errors: string[] } {
  const errors: string[] = [];
  const rubric_parts = rubric.rubric_parts.map((part) => ({
    ...part,
    rubric_criteria: part.rubric_criteria.map((criterion) => ({
      ...criterion,
      rubric_checks: criterion.rubric_checks.map((check) => {
        if (check.yaml_references === undefined || check.yaml_references === null) return check;
        if (Array.isArray(check.yaml_references) && check.yaml_references.length === 0) return check;
        const { resolved, errors: checkErrors } = resolveReferences(check.yaml_references, context);
        for (const e of checkErrors) errors.push(`${check.name}: ${e}`);
        const next: HydratedRubricCheck = {
          ...check,
          references: resolved.map((r) => ({ referenced_rubric_check_id: r.referenced_rubric_check_id }))
        };
        delete next.yaml_references;
        return next;
      })
    }))
  }));
  return { rubric: { ...rubric, rubric_parts }, errors };
}

export type DesiredRubricReference = { referenced_rubric_check_id: number };

/**
 * Thrown by the rubric editor's save path when one or more checks have structurally malformed
 * `references` in YAML (a non-list value such as a mapping or scalar, or a list containing null or
 * non-mapping entries). Blocking the save prevents the RPC from wiping previously saved
 * cross-round links on those checks.
 */
export class MalformedReferencesError extends Error {
  constructor(readonly errors: string[]) {
    super(
      "Malformed `references` must be fixed before saving so existing cross-round links are not lost:\n" +
        errors.map((e) => `  \u2022 ${e}`).join("\n")
    );
    this.name = "MalformedReferencesError";
  }
}

export type ResolveForSaveOptions = {
  /** All persisted/hydrated rubrics on the assignment. */
  allRubrics: HydratedRubric[];
  /** The id of the rubric being saved (0 for a new rubric). Excluded from otherRubrics. */
  rubricId: number;
  /** The review_round of the rubric being saved. */
  currentReviewRound: HydratedRubric["review_round"];
  /** Sibling review rounds with unsaved local edits whose targets cannot be resolved yet. */
  unsavedStatusPerTab: Record<string, boolean>;
  /**
   * Optional persisted copy of the rubric being saved (defaults to the entry in `allRubrics`
   * matching `rubricId`). Used to look up each check's persisted `references` by check id when
   * `rubric` was freshly parsed from YAML (where `check.references` is absent and only
   * `check.yaml_references` is populated).
   */
  existingRubric?: HydratedRubric;
};

export type ResolveForSaveResult = {
  refsByPath: Map<string, DesiredRubricReference[]>;
  /** Deduplicated review rounds referenced in YAML that have unsaved edits. */
  unsavedTargetRounds: string[];
  /** Non-structural resolution warnings (e.g. target not found, ambiguous, same-round), prefixed with the check name. */
  errors: string[];
  /**
   * Structural validation errors (non-list `references`, or list entries that are null / not a
   * mapping). Callers saving to the DB should block the save when this is non-empty so malformed
   * YAML cannot wipe previously persisted cross-round links.
   */
  malformedErrors: string[];
};

export function rubricCheckPathKey(partIdx: number, critIdx: number, checkIdx: number): string {
  return `${partIdx}.${critIdx}.${checkIdx}`;
}

/**
 * Resolves cross-rubric references for `saveRubric` against the live sibling rubrics.
 *
 * Handles non-array `yaml_references` (e.g. a mapping, number, boolean, or string written by
 * mistake in YAML) and arrays containing null/non-mapping entries without throwing or silently
 * dropping them: structural problems are reported in `malformedErrors` (so `saveRubric` can refuse
 * the save before touching the DB) and any existing persisted references on a malformed check or
 * targeting a skipped dirty sibling round are preserved in `refsByPath`.
 */
export function resolveRubricReferencesForSave(
  rubric: HydratedRubric,
  options: ResolveForSaveOptions
): ResolveForSaveResult {
  const otherHydratedRubrics = options.allRubrics.filter((r) => r.id !== options.rubricId);
  const referencesUnsavedNotice: string[] = [];
  const referenceErrors: string[] = [];
  const malformedErrors: string[] = [];
  const refsByPath = new Map<string, DesiredRubricReference[]>();

  // Build a lookup: referenced check id -> its rubric review_round, so we can tell which
  // already-persisted references point at a dirty sibling tab and need to be preserved
  // verbatim (since we can't resolve them against unsaved YAML).
  const roundByCheckId = new Map<number, string | null>();
  for (const r of options.allRubrics) {
    for (const p of r.rubric_parts) {
      for (const cr of p.rubric_criteria) {
        for (const ck of cr.rubric_checks) {
          if (ck.id > 0) roundByCheckId.set(ck.id, r.review_round);
        }
      }
    }
  }

  // Build a lookup: referencing check id -> its DB-persisted references from the saved rubric.
  // A freshly YAML-parsed rubric populates only `yaml_references` (leaving `check.references`
  // undefined), so looking up persisted refs by check id lets us preserve links to dirty sibling
  // rounds and round-trip existing DB row ids.
  const existingRubric =
    options.existingRubric ??
    (options.rubricId > 0 ? options.allRubrics.find((r) => r.id === options.rubricId) : undefined);
  const persistedRefsByCheckId = new Map<number, HydratedRubricCheckReference[]>();
  if (existingRubric) {
    for (const p of existingRubric.rubric_parts) {
      for (const cr of p.rubric_criteria) {
        for (const ck of cr.rubric_checks) {
          if (ck.id > 0 && ck.references && ck.references.length > 0) {
            persistedRefsByCheckId.set(ck.id, ck.references);
          }
        }
      }
    }
  }

  rubric.rubric_parts.forEach((part, partIdx) => {
    part.rubric_criteria.forEach((crit, critIdx) => {
      crit.rubric_checks.forEach((check, checkIdx) => {
        const yamlRefs = check.yaml_references as unknown;
        const inlinePersistedRefs = check.references ?? [];
        const persistedRefs =
          inlinePersistedRefs.length > 0
            ? inlinePersistedRefs
            : check.id > 0
              ? (persistedRefsByCheckId.get(check.id) ?? [])
              : [];

        const hasYamlRefs =
          yamlRefs !== undefined && yamlRefs !== null && !(Array.isArray(yamlRefs) && yamlRefs.length === 0);

        if (hasYamlRefs) {
          if (!Array.isArray(yamlRefs)) {
            malformedErrors.push(`${check.name}: \`references\` must be a list of references.`);
            if (persistedRefs.length > 0) {
              refsByPath.set(
                rubricCheckPathKey(partIdx, critIdx, checkIdx),
                persistedRefs.map((r) => ({ referenced_rubric_check_id: r.referenced_rubric_check_id }))
              );
            }
            return;
          }

          let checkHasMalformed = false;
          const skippedDirtyRoundsForCheck = new Set<string>();
          const mappingRefsToResolve: YamlReference[] = [];
          yamlRefs.forEach((entry, index) => {
            if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
              checkHasMalformed = true;
              malformedErrors.push(
                `${check.name}: Reference ${index + 1} is not a mapping with a check, criterion, part, review_round or id.`
              );
              return;
            }
            const ref = entry as YamlReference;
            const targetRound = ref.review_round;
            if (typeof targetRound === "string" && targetRound && options.unsavedStatusPerTab[targetRound]) {
              referencesUnsavedNotice.push(targetRound);
              skippedDirtyRoundsForCheck.add(targetRound);
              return;
            }
            mappingRefsToResolve.push(ref);
          });

          // Persisted references whose target lives in a dirty sibling round that was skipped
          // above must survive the save even though we can't re-resolve them from unsaved YAML.
          const preservedFromDirty: DesiredRubricReference[] = persistedRefs
            .filter((r) => {
              const targetRound = roundByCheckId.get(r.referenced_rubric_check_id);
              return !!targetRound && skippedDirtyRoundsForCheck.has(targetRound);
            })
            .map((r) => ({ referenced_rubric_check_id: r.referenced_rubric_check_id }));

          const { resolved, errors } = resolveReferences(mappingRefsToResolve, {
            otherRubrics: otherHydratedRubrics,
            currentReviewRound: options.currentReviewRound,
            existingReferences: persistedRefs.map((r) => ({
              id: r.id,
              referenced_rubric_check_id: r.referenced_rubric_check_id
            }))
          });
          for (const e of errors) referenceErrors.push(`${check.name}: ${e}`);

          // Merge: resolved refs from YAML + any persisted refs pointing at skipped dirty tabs
          // (plus all persisted refs on a malformed check as defense-in-depth).
          // Dedupe on referenced_rubric_check_id so we don't double-list the same target.
          const merged: DesiredRubricReference[] = [];
          const seen = new Set<number>();
          for (const r of resolved) {
            if (!seen.has(r.referenced_rubric_check_id)) {
              merged.push({ referenced_rubric_check_id: r.referenced_rubric_check_id });
              seen.add(r.referenced_rubric_check_id);
            }
          }
          for (const r of preservedFromDirty) {
            if (!seen.has(r.referenced_rubric_check_id)) {
              merged.push(r);
              seen.add(r.referenced_rubric_check_id);
            }
          }
          if (checkHasMalformed) {
            for (const r of persistedRefs) {
              if (!seen.has(r.referenced_rubric_check_id)) {
                merged.push({ referenced_rubric_check_id: r.referenced_rubric_check_id });
                seen.add(r.referenced_rubric_check_id);
              }
            }
          }
          refsByPath.set(rubricCheckPathKey(partIdx, critIdx, checkIdx), merged);
        } else if (inlinePersistedRefs.length > 0) {
          // No fresh YAML refs — preserve inline already-resolved DB references (not
          // `persistedRefsByCheckId`, so deliberately removing `references:` in YAML still deletes).
          refsByPath.set(
            rubricCheckPathKey(partIdx, critIdx, checkIdx),
            inlinePersistedRefs.map((r) => ({ referenced_rubric_check_id: r.referenced_rubric_check_id }))
          );
        }
      });
    });
  });

  return {
    refsByPath,
    unsavedTargetRounds: Array.from(new Set(referencesUnsavedNotice)),
    errors: referenceErrors,
    malformedErrors
  };
}
