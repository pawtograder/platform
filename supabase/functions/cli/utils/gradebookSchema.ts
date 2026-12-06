/**
 * Declarative gradebook schema format, validation, and diff planning.
 *
 * Powers `pawtograder gradebook schema export` and `gradebook schema apply`,
 * allowing instructors to version-control a gradebook's structure (settings,
 * columns, groups, topics, and display order) in YAML/JSON and replicate or
 * reconcile it across classes with dry-run previews and no-op suppression.
 *
 * Pure module (zero Deno/Node-specific imports) so both Edge Functions and
 * Jest unit tests share the exact same logic.
 */

export const GRADEBOOK_SCHEMA_VERSION = 1;

export type StandingRule = "best" | "latest" | null;

export interface GradebookSchemaColumn {
  slug: string;
  name: string;
  description?: string | null;
  max_score: number | null;
  score_expression?: string | null;
  render_expression?: string | null;
  released?: boolean;
  instructor_only?: boolean;
  show_max_score?: boolean;
  show_calculated_ranges?: boolean;
  /** Informational on export. On apply, assignment-backed columns never have score_expression overwritten or get deleted. */
  assignment_backed?: boolean;
}

export interface GradebookSchemaGroup {
  name: string;
  columns: string[];
}

export interface GradebookSchemaTopicAttempt {
  column: string;
  attempt_number: number;
}

export interface GradebookSchemaTopic {
  name: string;
  standing_column?: string | null;
  standing_rule?: StandingRule;
  attempts: GradebookSchemaTopicAttempt[];
}

export interface GradebookSchemaDocument {
  schema_version: number;
  gradebook?: {
    name?: string;
    description?: string | null;
    expression_prefix?: string | null;
    final_grade_column?: string | null;
  };
  features?: {
    "gradebook-column-groups"?: boolean;
    "gradebook-topics"?: boolean;
  };
  columns: GradebookSchemaColumn[];
  groups?: GradebookSchemaGroup[];
  topics?: GradebookSchemaTopic[];
}

export interface CurrentGradebookState {
  gradebook: {
    name: string;
    description: string | null;
    expression_prefix: string | null;
    final_grade_column_slug: string | null;
  };
  features: {
    "gradebook-column-groups": boolean;
    "gradebook-topics": boolean;
  };
  columns: Array<{
    id: number;
    slug: string;
    name: string;
    description: string | null;
    max_score: number | null;
    score_expression: string | null;
    render_expression: string | null;
    released: boolean;
    instructor_only: boolean;
    show_max_score: boolean;
    show_calculated_ranges: boolean;
    sort_order: number | null;
    group_id: number | null;
    topic_id: number | null;
    attempt_number: number | null;
    assignment_backed: boolean;
  }>;
  groups: Array<{
    id: number;
    name: string;
    column_slugs: string[];
  }>;
  topics: Array<{
    id: number;
    name: string;
    standing_column_slug: string | null;
    standing_rule: StandingRule;
    attempts: GradebookSchemaTopicAttempt[];
  }>;
}

export interface ColumnUpdatePlan {
  id: number;
  slug: string;
  changed_fields: string[];
  patch: Partial<GradebookSchemaColumn>;
  expression_changed: boolean;
}

export interface GroupChangePlan {
  action: "create" | "update" | "delete";
  id?: number;
  name: string;
  columns: string[];
}

export interface TopicChangePlan {
  action: "create" | "update" | "delete";
  id?: number;
  name: string;
  standing_column: string | null;
  standing_rule: StandingRule;
  attempts: GradebookSchemaTopicAttempt[];
}

export interface GradebookSchemaDiffPlan {
  gradebook_changes: Record<string, { from: unknown; to: unknown }>;
  columns_to_create: GradebookSchemaColumn[];
  columns_to_update: ColumnUpdatePlan[];
  columns_to_delete: Array<{ id: number; slug: string; name: string }>;
  groups_changes: GroupChangePlan[];
  topics_changes: TopicChangePlan[];
  reorder_needed: boolean;
  desired_column_order: string[];
  warnings: string[];
  has_destructive_changes: boolean;
  total_operations: number;
}

function normalizeOptString(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v.trim().length === 0 ? null : v;
}

/**
 * Validate a parsed schema document (YAML or JSON) before computing a diff.
 * Throws or returns structured errors.
 */
export function validateGradebookSchema(raw: unknown): {
  valid: boolean;
  schema: GradebookSchemaDocument | null;
  errors: string[];
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, schema: null, errors: ["Schema must be a YAML/JSON object"] };
  }

  const doc = raw as Record<string, unknown>;
  const version = doc.schema_version;
  if (version !== undefined && version !== GRADEBOOK_SCHEMA_VERSION) {
    errors.push(`Unsupported schema_version: ${String(version)} (expected ${GRADEBOOK_SCHEMA_VERSION})`);
  }

  if (!Array.isArray(doc.columns)) {
    errors.push("Schema must contain a `columns` array");
    return { valid: false, schema: null, errors };
  }

  const seenSlugs = new Set<string>();
  const columns: GradebookSchemaColumn[] = [];

  for (let i = 0; i < doc.columns.length; i++) {
    const item = doc.columns[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`columns[${i}] must be an object`);
      continue;
    }
    const c = item as Record<string, unknown>;
    const slug = typeof c.slug === "string" ? c.slug.trim() : "";
    const name = typeof c.name === "string" ? c.name.trim() : "";
    if (!slug) errors.push(`columns[${i}].slug must be a non-empty string`);
    if (!name) errors.push(`columns[${i}].name must be a non-empty string`);
    if (slug && seenSlugs.has(slug)) {
      errors.push(`Duplicate column slug "${slug}"`);
    }
    if (slug) seenSlugs.add(slug);

    let maxScore: number | null = null;
    if (c.max_score !== undefined && c.max_score !== null) {
      if (typeof c.max_score !== "number" || !Number.isFinite(c.max_score)) {
        errors.push(`columns[${i}] ("${slug || i}"): max_score must be a finite number or null`);
      } else {
        maxScore = c.max_score;
      }
    }

    columns.push({
      slug,
      name,
      description: c.description === undefined ? undefined : (c.description as string | null),
      max_score: maxScore,
      score_expression:
        c.score_expression === undefined ? undefined : normalizeOptString(c.score_expression as string | null),
      render_expression:
        c.render_expression === undefined ? undefined : normalizeOptString(c.render_expression as string | null),
      released: typeof c.released === "boolean" ? c.released : undefined,
      instructor_only: typeof c.instructor_only === "boolean" ? c.instructor_only : undefined,
      show_max_score: typeof c.show_max_score === "boolean" ? c.show_max_score : undefined,
      show_calculated_ranges: typeof c.show_calculated_ranges === "boolean" ? c.show_calculated_ranges : undefined,
      assignment_backed: typeof c.assignment_backed === "boolean" ? c.assignment_backed : undefined
    });
  }

  // Validate groups
  const groups: GradebookSchemaGroup[] = [];
  if (doc.groups !== undefined) {
    if (!Array.isArray(doc.groups)) {
      errors.push("`groups` must be an array");
    } else {
      const seenGroupNames = new Set<string>();
      const claimedByGroup = new Map<string, string>();
      for (let i = 0; i < doc.groups.length; i++) {
        const item = doc.groups[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          errors.push(`groups[${i}] must be an object`);
          continue;
        }
        const g = item as Record<string, unknown>;
        const name = typeof g.name === "string" ? g.name.trim() : "";
        if (!name) errors.push(`groups[${i}].name must be a non-empty string`);
        const lower = name.toLowerCase();
        if (name && seenGroupNames.has(lower)) {
          errors.push(`Duplicate group name (case-insensitive): "${name}"`);
        }
        if (name) seenGroupNames.add(lower);

        if (!Array.isArray(g.columns) || g.columns.length === 0) {
          errors.push(`groups[${i}] ("${name || i}") must have at least one column`);
          continue;
        }
        const colSlugs: string[] = [];
        for (const rawSlug of g.columns) {
          if (typeof rawSlug !== "string" || !rawSlug.trim()) {
            errors.push(`groups[${i}] ("${name}") contains an invalid column slug`);
            continue;
          }
          const s = rawSlug.trim();
          if (!seenSlugs.has(s)) {
            errors.push(`groups[${i}] ("${name}") references unknown column slug "${s}"`);
          }
          if (claimedByGroup.has(s)) {
            errors.push(`Column "${s}" is listed in multiple groups ("${claimedByGroup.get(s)}" and "${name}")`);
          } else {
            claimedByGroup.set(s, name);
          }
          colSlugs.push(s);
        }
        groups.push({ name, columns: colSlugs });
      }
    }
  }

  // Validate topics
  const topics: GradebookSchemaTopic[] = [];
  if (doc.topics !== undefined) {
    if (!Array.isArray(doc.topics)) {
      errors.push("`topics` must be an array");
    } else {
      const seenTopicNames = new Set<string>();
      const claimedAsAttempt = new Map<string, string>();
      const claimedAsStanding = new Map<string, string>();

      for (let i = 0; i < doc.topics.length; i++) {
        const item = doc.topics[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          errors.push(`topics[${i}] must be an object`);
          continue;
        }
        const t = item as Record<string, unknown>;
        const name = typeof t.name === "string" ? t.name.trim() : "";
        if (!name) errors.push(`topics[${i}].name must be a non-empty string`);
        const lower = name.toLowerCase();
        if (name && seenTopicNames.has(lower)) {
          errors.push(`Duplicate topic name (case-insensitive): "${name}"`);
        }
        if (name) seenTopicNames.add(lower);

        const standingRule = (t.standing_rule ?? null) as StandingRule;
        if (standingRule !== null && standingRule !== "best" && standingRule !== "latest") {
          errors.push(`topics[${i}] ("${name}"): standing_rule must be "best", "latest", or null`);
        }

        const standingCol =
          typeof t.standing_column === "string" && t.standing_column.trim() ? t.standing_column.trim() : null;
        if (standingCol) {
          if (!seenSlugs.has(standingCol)) {
            errors.push(`topics[${i}] ("${name}"): standing_column "${standingCol}" is not in schema columns`);
          }
          if (claimedAsStanding.has(standingCol)) {
            errors.push(
              `Column "${standingCol}" is standing for multiple topics ("${claimedAsStanding.get(standingCol)}" and "${name}")`
            );
          } else {
            claimedAsStanding.set(standingCol, name);
          }
        }

        const attempts: GradebookSchemaTopicAttempt[] = [];
        if (t.attempts !== undefined) {
          if (!Array.isArray(t.attempts)) {
            errors.push(`topics[${i}] ("${name}").attempts must be an array`);
          } else {
            const seenAttemptNums = new Set<number>();
            for (const rawAtt of t.attempts) {
              if (!rawAtt || typeof rawAtt !== "object" || Array.isArray(rawAtt)) {
                errors.push(`topics[${i}] ("${name}") has invalid attempt entry`);
                continue;
              }
              const a = rawAtt as Record<string, unknown>;
              const col = typeof a.column === "string" ? a.column.trim() : "";
              const num = a.attempt_number;
              if (!col || !seenSlugs.has(col)) {
                errors.push(`topics[${i}] ("${name}") references unknown attempt column "${col}"`);
              }
              if (typeof num !== "number" || !Number.isInteger(num) || num <= 0) {
                errors.push(`topics[${i}] ("${name}") attempt "${col}" must have a positive integer attempt_number`);
              } else if (seenAttemptNums.has(num)) {
                errors.push(`topics[${i}] ("${name}") has duplicate attempt_number ${num}`);
              } else {
                seenAttemptNums.add(num);
              }
              if (col && claimedAsAttempt.has(col)) {
                errors.push(
                  `Column "${col}" is an attempt in multiple topics ("${claimedAsAttempt.get(col)}" and "${name}")`
                );
              } else if (col) {
                claimedAsAttempt.set(col, name);
              }
              if (col && typeof num === "number" && Number.isInteger(num) && num > 0) {
                attempts.push({ column: col, attempt_number: num });
              }
            }
          }
        }
        topics.push({
          name,
          standing_column: standingCol,
          standing_rule: standingRule,
          attempts
        });
      }

      // A topic's standing column cannot also be an attempt (of any topic).
      for (const [col, topicName] of claimedAsStanding.entries()) {
        if (claimedAsAttempt.has(col)) {
          errors.push(
            `Column "${col}" cannot be both standing for topic "${topicName}" and an attempt for topic "${claimedAsAttempt.get(col)}"`
          );
        }
      }
    }
  }

  // Validate gradebook metadata
  let gradebookMeta: GradebookSchemaDocument["gradebook"];
  if (doc.gradebook !== undefined) {
    if (!doc.gradebook || typeof doc.gradebook !== "object" || Array.isArray(doc.gradebook)) {
      errors.push("`gradebook` must be an object");
    } else {
      const gb = doc.gradebook as Record<string, unknown>;
      const finalCol =
        gb.final_grade_column === undefined
          ? undefined
          : typeof gb.final_grade_column === "string" && gb.final_grade_column.trim()
            ? gb.final_grade_column.trim()
            : null;
      if (finalCol && !seenSlugs.has(finalCol)) {
        errors.push(`gradebook.final_grade_column "${finalCol}" is not in schema columns`);
      }
      gradebookMeta = {
        name: typeof gb.name === "string" ? gb.name : undefined,
        description: gb.description === undefined ? undefined : (gb.description as string | null),
        expression_prefix:
          gb.expression_prefix === undefined ? undefined : normalizeOptString(gb.expression_prefix as string | null),
        final_grade_column: finalCol
      };
    }
  }

  if (errors.length > 0) {
    return { valid: false, schema: null, errors };
  }

  return {
    valid: true,
    schema: {
      schema_version: GRADEBOOK_SCHEMA_VERSION,
      gradebook: gradebookMeta,
      features: doc.features as GradebookSchemaDocument["features"],
      columns,
      groups: doc.groups === undefined ? undefined : groups,
      topics: doc.topics === undefined ? undefined : topics
    },
    errors: []
  };
}

/**
 * Compute a deterministic, no-op-suppressing diff plan between the live
 * gradebook state and a validated target schema.
 */
export function computeGradebookSchemaDiff(
  current: CurrentGradebookState,
  desired: GradebookSchemaDocument,
  options: { prune?: boolean } = {}
): GradebookSchemaDiffPlan {
  const prune = Boolean(options.prune);
  const warnings: string[] = [];

  // 1. Gradebook metadata diff
  const gradebookChanges: Record<string, { from: unknown; to: unknown }> = {};
  if (desired.gradebook) {
    if (desired.gradebook.name !== undefined && desired.gradebook.name !== current.gradebook.name) {
      gradebookChanges.name = { from: current.gradebook.name, to: desired.gradebook.name };
    }
    if (
      desired.gradebook.description !== undefined &&
      (desired.gradebook.description ?? null) !== current.gradebook.description
    ) {
      gradebookChanges.description = { from: current.gradebook.description, to: desired.gradebook.description ?? null };
    }
    if (
      desired.gradebook.expression_prefix !== undefined &&
      normalizeOptString(desired.gradebook.expression_prefix) !==
        normalizeOptString(current.gradebook.expression_prefix)
    ) {
      gradebookChanges.expression_prefix = {
        from: current.gradebook.expression_prefix,
        to: normalizeOptString(desired.gradebook.expression_prefix)
      };
    }
    if (
      desired.gradebook.final_grade_column !== undefined &&
      (desired.gradebook.final_grade_column ?? null) !== current.gradebook.final_grade_column_slug
    ) {
      gradebookChanges.final_grade_column = {
        from: current.gradebook.final_grade_column_slug,
        to: desired.gradebook.final_grade_column ?? null
      };
    }
  }

  // 2. Column diffs
  const currentBySlug = new Map(current.columns.map((c) => [c.slug, c]));
  const desiredSlugs = new Set(desired.columns.map((c) => c.slug));
  const columnsToCreate: GradebookSchemaColumn[] = [];
  const columnsToUpdate: ColumnUpdatePlan[] = [];
  const columnsToDelete: Array<{ id: number; slug: string; name: string }> = [];

  for (const target of desired.columns) {
    const existing = currentBySlug.get(target.slug);
    if (!existing) {
      if (target.assignment_backed) {
        warnings.push(
          `Column "${target.slug}" is marked assignment_backed in schema but does not exist in this class; creating as a standalone column.`
        );
      }
      columnsToCreate.push(target);
      continue;
    }

    const patch: Partial<GradebookSchemaColumn> = {};
    const changedFields: string[] = [];
    let expressionChanged = false;

    if (target.name !== existing.name) {
      if (existing.assignment_backed) {
        warnings.push(`Skipping name change on assignment-backed column "${target.slug}" (managed by assignment).`);
      } else {
        patch.name = target.name;
        changedFields.push("name");
      }
    }
    if (target.description !== undefined && (target.description ?? null) !== existing.description) {
      patch.description = target.description ?? null;
      changedFields.push("description");
    }
    if (target.max_score !== undefined && target.max_score !== existing.max_score) {
      if (existing.assignment_backed) {
        warnings.push(
          `Skipping max_score change on assignment-backed column "${target.slug}" (managed by assignment).`
        );
      } else {
        patch.max_score = target.max_score;
        changedFields.push("max_score");
      }
    }
    if (target.score_expression !== undefined) {
      const targetExpr = normalizeOptString(target.score_expression);
      const currentExpr = normalizeOptString(existing.score_expression);
      if (targetExpr !== currentExpr) {
        if (existing.assignment_backed) {
          warnings.push(`Skipping score_expression change on assignment-backed column "${target.slug}".`);
        } else {
          patch.score_expression = targetExpr;
          changedFields.push("score_expression");
          expressionChanged = true;
        }
      }
    }
    if (target.render_expression !== undefined) {
      const targetRender = normalizeOptString(target.render_expression);
      const currentRender = normalizeOptString(existing.render_expression);
      if (targetRender !== currentRender) {
        patch.render_expression = targetRender;
        changedFields.push("render_expression");
      }
    }
    if (target.released !== undefined && target.released !== existing.released) {
      patch.released = target.released;
      changedFields.push("released");
    }
    if (target.instructor_only !== undefined && target.instructor_only !== existing.instructor_only) {
      patch.instructor_only = target.instructor_only;
      changedFields.push("instructor_only");
    }
    if (target.show_max_score !== undefined && target.show_max_score !== existing.show_max_score) {
      patch.show_max_score = target.show_max_score;
      changedFields.push("show_max_score");
    }
    if (
      target.show_calculated_ranges !== undefined &&
      target.show_calculated_ranges !== existing.show_calculated_ranges
    ) {
      patch.show_calculated_ranges = target.show_calculated_ranges;
      changedFields.push("show_calculated_ranges");
    }

    if (changedFields.length > 0) {
      columnsToUpdate.push({
        id: existing.id,
        slug: existing.slug,
        changed_fields: changedFields,
        patch,
        expression_changed: expressionChanged
      });
    }
  }

  if (prune) {
    for (const existing of current.columns) {
      if (!desiredSlugs.has(existing.slug)) {
        if (existing.assignment_backed) {
          warnings.push(`Cannot prune assignment-backed column "${existing.slug}"; delete its assignment instead.`);
        } else {
          columnsToDelete.push({ id: existing.id, slug: existing.slug, name: existing.name });
        }
      }
    }
  }

  // 3. Groups diff (only if schema includes `groups`)
  const groupsChanges: GroupChangePlan[] = [];
  if (desired.groups !== undefined) {
    const currentGroupsByLower = new Map(current.groups.map((g) => [g.name.toLowerCase(), g]));
    const desiredGroupLowers = new Set(desired.groups.map((g) => g.name.toLowerCase()));

    for (const target of desired.groups) {
      const existing = currentGroupsByLower.get(target.name.toLowerCase());
      if (!existing) {
        groupsChanges.push({ action: "create", name: target.name, columns: target.columns });
      } else {
        const sameMembers =
          existing.column_slugs.length === target.columns.length &&
          existing.column_slugs.every((s, idx) => s === target.columns[idx]) &&
          existing.name === target.name;
        if (!sameMembers) {
          groupsChanges.push({ action: "update", id: existing.id, name: target.name, columns: target.columns });
        }
      }
    }

    if (prune) {
      for (const existing of current.groups) {
        if (!desiredGroupLowers.has(existing.name.toLowerCase())) {
          groupsChanges.push({
            action: "delete",
            id: existing.id,
            name: existing.name,
            columns: existing.column_slugs
          });
        }
      }
    }
  }

  // 4. Topics diff (only if schema includes `topics`)
  const topicsChanges: TopicChangePlan[] = [];
  if (desired.topics !== undefined) {
    const currentTopicsByLower = new Map(current.topics.map((t) => [t.name.toLowerCase(), t]));
    const desiredTopicLowers = new Set(desired.topics.map((t) => t.name.toLowerCase()));

    const sortAttempts = (list: GradebookSchemaTopicAttempt[]) =>
      [...list].sort((a, b) => a.attempt_number - b.attempt_number || a.column.localeCompare(b.column));

    for (const target of desired.topics) {
      const existing = currentTopicsByLower.get(target.name.toLowerCase());
      const targetAttempts = sortAttempts(target.attempts);
      const targetStanding = target.standing_column ?? null;
      const targetRule = target.standing_rule ?? null;
      if (!existing) {
        topicsChanges.push({
          action: "create",
          name: target.name,
          standing_column: targetStanding,
          standing_rule: targetRule,
          attempts: targetAttempts
        });
      } else {
        const curAttempts = sortAttempts(existing.attempts);
        const sameAttempts =
          curAttempts.length === targetAttempts.length &&
          curAttempts.every(
            (a, idx) =>
              a.column === targetAttempts[idx]!.column && a.attempt_number === targetAttempts[idx]!.attempt_number
          );
        const sameTopic =
          existing.name === target.name &&
          existing.standing_column_slug === targetStanding &&
          existing.standing_rule === targetRule &&
          sameAttempts;
        if (!sameTopic) {
          topicsChanges.push({
            action: "update",
            id: existing.id,
            name: target.name,
            standing_column: targetStanding,
            standing_rule: targetRule,
            attempts: targetAttempts
          });
        }
      }
    }

    if (prune) {
      for (const existing of current.topics) {
        if (!desiredTopicLowers.has(existing.name.toLowerCase())) {
          topicsChanges.push({
            action: "delete",
            id: existing.id,
            name: existing.name,
            standing_column: existing.standing_column_slug,
            standing_rule: existing.standing_rule,
            attempts: existing.attempts
          });
        }
      }
    }
  }

  // 5. Column order check: desired slugs first, followed by any retained (non-pruned) extra columns
  const deletedSlugs = new Set(columnsToDelete.map((c) => c.slug));
  const currentOrderedSlugs = [...current.columns]
    .sort(
      (a, b) => (a.sort_order ?? Number.MAX_SAFE_INTEGER) - (b.sort_order ?? Number.MAX_SAFE_INTEGER) || a.id - b.id
    )
    .map((c) => c.slug);
  const retainedExtras = currentOrderedSlugs.filter((s) => !desiredSlugs.has(s) && !deletedSlugs.has(s));
  const desiredColumnOrder = [...desired.columns.map((c) => c.slug), ...retainedExtras];
  const reorderNeeded =
    columnsToCreate.length > 0 ||
    columnsToDelete.length > 0 ||
    currentOrderedSlugs.length !== desiredColumnOrder.length ||
    currentOrderedSlugs.some((s, idx) => s !== desiredColumnOrder[idx]);

  const hasDestructiveChanges =
    columnsToDelete.length > 0 ||
    groupsChanges.some((g) => g.action === "delete") ||
    topicsChanges.some((t) => t.action === "delete") ||
    columnsToUpdate.some((u) => u.changed_fields.includes("instructor_only") && u.patch.instructor_only === false);

  const totalOperations =
    Object.keys(gradebookChanges).length +
    columnsToCreate.length +
    columnsToUpdate.length +
    columnsToDelete.length +
    groupsChanges.length +
    topicsChanges.length +
    (reorderNeeded ? 1 : 0);

  return {
    gradebook_changes: gradebookChanges,
    columns_to_create: columnsToCreate,
    columns_to_update: columnsToUpdate,
    columns_to_delete: columnsToDelete,
    groups_changes: groupsChanges,
    topics_changes: topicsChanges,
    reorder_needed: reorderNeeded,
    desired_column_order: desiredColumnOrder,
    warnings,
    has_destructive_changes: hasDestructiveChanges,
    total_operations: totalOperations
  };
}
