/**
 * Declarative gradebook schema format, validation, diff planning, desired-state preflight, and the
 * plan sent to the `cli_gradebook_schema_apply` RPC.
 *
 * Powers `pawtograder gradebook schema export` and `gradebook schema apply`,
 * allowing instructors to version-control a gradebook's structure (settings,
 * columns, groups, topics, and display order) in YAML/JSON and replicate or
 * reconcile it across classes with dry-run previews and no-op suppression.
 *
 * Apply flow (see handleGradebookSchemaApply):
 *   1. validateGradebookSchema: shape and type checks on the document.
 *   2. computeGradebookSchemaDiff: what differs between the live state and the document.
 *   3. preflightGradebookSchemaPlan: build the complete desired column set and dependency graph and
 *      check every expression against it, plus cycles, before anything is written.
 *   4. buildGradebookSchemaRpcPlan: the structural plan the RPC applies in one transaction.
 *
 * Pure module (zero Deno/Node-specific imports) so both Edge Functions and
 * Jest unit tests share the exact same logic. Expression parsing is injected
 * (see PreflightTools) so this module stays free of mathjs.
 */

import {
  canonicalJsonEqual,
  COLLAPSED_MODES,
  findUnknownPolicySlugs,
  validateColumnScale,
  validateGradingPolicy,
  type ColumnScaleV1,
  type GroupCollapsedMode
} from "./gradebookPolicyValidation.ts";

import type { GradebookGradingPolicyV1 } from "./gradebookPolicySolver.ts";

export const GRADEBOOK_SCHEMA_VERSION = 1;

const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

/**
 * Strictly validate an ISO-8601 timestamp with an explicit timezone (`Z` or `±HH:MM`)
 * and verify calendar validity (rejecting impossible dates like `2027-02-30T12:00:00Z`
 * that `Date.parse` would silently roll over to March 2).
 */
export function parseStrictIsoTimestamp(raw: string): Date | null {
  const trimmed = raw.trim();
  const match = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  if (match[8] !== undefined && match[9] !== undefined) {
    const offHour = Number(match[8]);
    const offMin = Number(match[9]);
    if (offHour < 0 || offHour > 23 || offMin < 0 || offMin > 59) return null;
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** Largest value of a Postgres `integer` column (gradebook_columns.attempt_number). */
const PG_INT4_MAX = 2147483647;
/** Largest value of a Postgres `smallint` column (gradebook_columns.pin_order). */
const PG_INT2_MAX = 32767;

export type StandingRule = "best" | "latest" | null;
export type { ColumnScaleV1, GroupCollapsedMode };

export const GRADEBOOK_SCHEMA_FEATURES = ["gradebook-column-groups", "gradebook-topics"] as const;
export type GradebookSchemaFeature = (typeof GRADEBOOK_SCHEMA_FEATURES)[number];

/**
 * A column entry. For every optional field, omitting it means "keep the stored value" on an existing
 * column (and the default on a new one); an explicit `null` clears it.
 */
export interface GradebookSchemaColumn {
  slug: string;
  name: string;
  description?: string | null;
  max_score?: number | null;
  score_expression?: string | null;
  render_expression?: string | null;
  released?: boolean;
  instructor_only?: boolean;
  show_max_score?: boolean;
  show_calculated_ranges?: boolean;
  scale?: ColumnScaleV1 | null;
  optional_for_completeness?: boolean;
  pin_order?: number | null;
  is_locked?: boolean;
  closes_at?: string | null;
  /** Informational on export. On apply, assignment-backed columns never have score_expression overwritten or get deleted. */
  assignment_backed?: boolean;
}

export interface GradebookSchemaGroup {
  name: string;
  columns: string[];
  summary_column?: string | null;
  collapsed_mode?: GroupCollapsedMode;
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
    /** A column slug, or null to clear. Omit to keep the stored value. */
    final_grade_column?: string | null;
    /** Grading policy JSON (GradebookGradingPolicyV1), or null to clear. Omit to keep the stored value. */
    grading_policy?: Record<string, unknown> | null;
  };
  features?: Partial<Record<GradebookSchemaFeature, boolean>>;
  columns: GradebookSchemaColumn[];
  groups?: GradebookSchemaGroup[];
  topics?: GradebookSchemaTopic[];
}

export interface StoredDependencies {
  gradebook_columns?: number[];
  assignments?: number[];
}

export interface CurrentGradebookState {
  gradebook: {
    name: string;
    description: string | null;
    expression_prefix: string | null;
    final_grade_column_slug: string | null;
    grading_policy?: Record<string, unknown> | null;
  };
  features: Record<GradebookSchemaFeature, boolean>;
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
    scale?: ColumnScaleV1 | null;
    optional_for_completeness?: boolean;
    pin_order?: number | null;
    is_locked?: boolean;
    closes_at?: string | null;
    sort_order: number | null;
    group_id: number | null;
    topic_id: number | null;
    attempt_number: number | null;
    assignment_backed: boolean;
    dependencies?: StoredDependencies | null;
  }>;
  groups: Array<{
    id: number;
    name: string;
    column_slugs: string[];
    summary_column_slug?: string | null;
    collapsed_mode?: GroupCollapsedMode;
  }>;
  topics: Array<{
    id: number;
    name: string;
    standing_column_slug: string | null;
    standing_rule: StandingRule;
    attempts: GradebookSchemaTopicAttempt[];
  }>;
  /** The class's assignments, for `assignments("...")` dependency resolution. */
  assignments?: Array<{ id: number; slug: string | null }>;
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
  summary_column?: string | null;
  collapsed_mode?: GroupCollapsedMode;
}

export interface TopicChangePlan {
  action: "create" | "update" | "delete";
  id?: number;
  name: string;
  standing_column: string | null;
  standing_rule: StandingRule;
  attempts: GradebookSchemaTopicAttempt[];
}

export interface FeatureChangePlan {
  feature: GradebookSchemaFeature;
  from: boolean;
  to: boolean;
}

export interface GradebookSchemaDiffPlan {
  gradebook_changes: Record<string, { from: unknown; to: unknown }>;
  feature_changes: FeatureChangePlan[];
  columns_to_create: GradebookSchemaColumn[];
  columns_to_update: ColumnUpdatePlan[];
  columns_to_delete: Array<{ id: number; slug: string; name: string }>;
  groups_changes: GroupChangePlan[];
  topics_changes: TopicChangePlan[];
  reorder_needed: boolean;
  desired_column_order: string[];
  warnings: string[];
  has_destructive_changes: boolean;
  /** Why the plan needs confirmation (deletions, exposing instructor-only columns). Empty when not destructive. */
  destructive_reasons: string[];
  total_operations: number;
}

function normalizeOptString(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v.trim().length === 0 ? null : v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Validate a parsed schema document (YAML or JSON) before computing a diff.
 * Returns structured errors. Optional fields keep the difference between "omitted" (undefined) and
 * an explicit null; a value of the wrong type is an error, never silently dropped or coerced.
 */
export function validateGradebookSchema(raw: unknown): {
  valid: boolean;
  schema: GradebookSchemaDocument | null;
  errors: string[];
} {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { valid: false, schema: null, errors: ["Schema must be a YAML/JSON object"] };
  }

  const doc = raw;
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
    if (!isPlainObject(item)) {
      errors.push(`columns[${i}] must be an object`);
      continue;
    }
    const c = item;
    const slug = typeof c.slug === "string" ? c.slug.trim() : "";
    const name = typeof c.name === "string" ? c.name.trim() : "";
    if (!slug) errors.push(`columns[${i}].slug must be a non-empty string`);
    if (!name) errors.push(`columns[${i}].name must be a non-empty string`);
    if (slug && seenSlugs.has(slug)) {
      errors.push(`Duplicate column slug "${slug}"`);
    }
    if (slug) seenSlugs.add(slug);
    const label = `columns[${i}] ("${slug || i}")`;

    const optString = (field: string): string | null | undefined => {
      const v = c[field];
      if (v === undefined || v === null) return v as undefined | null;
      if (typeof v !== "string") {
        errors.push(`${label}: ${field} must be a string or null`);
        return undefined;
      }
      return v;
    };
    const optBool = (field: string): boolean | undefined => {
      const v = c[field];
      if (v === undefined) return undefined;
      if (typeof v !== "boolean") {
        errors.push(`${label}: ${field} must be true or false`);
        return undefined;
      }
      return v;
    };

    // Omitted max_score keeps the stored value; explicit null clears it.
    let maxScore: number | null | undefined = undefined;
    if (c.max_score === null) {
      maxScore = null;
    } else if (c.max_score !== undefined) {
      if (typeof c.max_score !== "number" || !Number.isFinite(c.max_score)) {
        errors.push(`${label}: max_score must be a finite number or null`);
      } else {
        maxScore = c.max_score;
      }
    }

    const description = optString("description");
    const scoreExpression = optString("score_expression");
    const renderExpression = optString("render_expression");

    const column: GradebookSchemaColumn = { slug, name };
    if (description !== undefined) column.description = description;
    if (maxScore !== undefined) column.max_score = maxScore;
    if (scoreExpression !== undefined) column.score_expression = normalizeOptString(scoreExpression);
    if (renderExpression !== undefined) column.render_expression = normalizeOptString(renderExpression);
    for (const field of [
      "released",
      "instructor_only",
      "show_max_score",
      "show_calculated_ranges",
      "optional_for_completeness",
      "is_locked",
      "assignment_backed"
    ] as const) {
      const v = optBool(field);
      if (v !== undefined) column[field] = v;
    }
    if (c.pin_order === null) {
      column.pin_order = null;
    } else if (c.pin_order !== undefined) {
      if (
        typeof c.pin_order !== "number" ||
        !Number.isInteger(c.pin_order) ||
        c.pin_order < 0 ||
        c.pin_order > PG_INT2_MAX
      ) {
        errors.push(`${label}: pin_order must be a non-negative integer (at most ${PG_INT2_MAX}) or null`);
      } else {
        column.pin_order = c.pin_order;
      }
    }
    if (c.closes_at === null) {
      column.closes_at = null;
    } else if (c.closes_at !== undefined) {
      if (typeof c.closes_at !== "string" || !parseStrictIsoTimestamp(c.closes_at)) {
        errors.push(`${label}: closes_at must be a valid ISO timestamp string or null`);
      } else {
        column.closes_at = c.closes_at.trim();
      }
    }
    if (c.scale === null) {
      column.scale = null;
    } else if (c.scale !== undefined) {
      const scaleCheck = validateColumnScale(c.scale);
      if (!scaleCheck.valid || !scaleCheck.value) {
        errors.push(`${label}: invalid scale (${scaleCheck.errors.join("; ")})`);
      } else {
        column.scale = scaleCheck.value;
      }
    }
    if (column.released === true && column.instructor_only === true) {
      errors.push(`${label}: a column cannot be both released and instructor_only`);
    }
    columns.push(column);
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
        if (!isPlainObject(item)) {
          errors.push(`groups[${i}] must be an object`);
          continue;
        }
        const g = item;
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
        const groupOut: GradebookSchemaGroup = { name, columns: colSlugs };
        if (g.summary_column === null) {
          groupOut.summary_column = null;
        } else if (g.summary_column !== undefined) {
          if (typeof g.summary_column !== "string" || !g.summary_column.trim()) {
            errors.push(`groups[${i}] ("${name}"): summary_column must be a column slug or null`);
          } else {
            const summarySlug = g.summary_column.trim();
            if (!seenSlugs.has(summarySlug)) {
              errors.push(`groups[${i}] ("${name}"): summary_column "${summarySlug}" is not in schema columns`);
            }
            groupOut.summary_column = summarySlug;
          }
        }
        if (g.collapsed_mode !== undefined) {
          if (
            typeof g.collapsed_mode !== "string" ||
            !(COLLAPSED_MODES as readonly string[]).includes(g.collapsed_mode)
          ) {
            errors.push(`groups[${i}] ("${name}"): collapsed_mode must be one of ${COLLAPSED_MODES.join(", ")}`);
          } else {
            groupOut.collapsed_mode = g.collapsed_mode as GroupCollapsedMode;
          }
        }
        groups.push(groupOut);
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
        if (!isPlainObject(item)) {
          errors.push(`topics[${i}] must be an object`);
          continue;
        }
        const t = item;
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

        if (t.standing_column !== undefined && t.standing_column !== null && typeof t.standing_column !== "string") {
          errors.push(`topics[${i}] ("${name}"): standing_column must be a column slug or null`);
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
        } else if (standingRule === "best" || standingRule === "latest") {
          // The UI creates a standing column on the fly; a schema must list it so the next apply
          // (or --prune) does not treat it as an extra column.
          errors.push(
            `topics[${i}] ("${name}"): standing_rule "${standingRule}" needs a standing_column listed in schema columns`
          );
        }

        const attempts: GradebookSchemaTopicAttempt[] = [];
        if (t.attempts !== undefined) {
          if (!Array.isArray(t.attempts)) {
            errors.push(`topics[${i}] ("${name}").attempts must be an array`);
          } else {
            const seenAttemptNums = new Set<number>();
            for (const rawAtt of t.attempts) {
              if (!isPlainObject(rawAtt)) {
                errors.push(`topics[${i}] ("${name}") has invalid attempt entry`);
                continue;
              }
              const a = rawAtt;
              const col = typeof a.column === "string" ? a.column.trim() : "";
              const num = a.attempt_number;
              if (!col || !seenSlugs.has(col)) {
                errors.push(`topics[${i}] ("${name}") references unknown attempt column "${col}"`);
              }
              if (typeof num !== "number" || !Number.isInteger(num) || num <= 0 || num > PG_INT4_MAX) {
                errors.push(
                  `topics[${i}] ("${name}") attempt "${col}" must have a positive integer attempt_number (at most ${PG_INT4_MAX})`
                );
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
              if (col && typeof num === "number" && Number.isInteger(num) && num > 0 && num <= PG_INT4_MAX) {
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
    if (!isPlainObject(doc.gradebook)) {
      errors.push("`gradebook` must be an object");
    } else {
      const gb = doc.gradebook;
      gradebookMeta = {};
      if (gb.name !== undefined) {
        if (typeof gb.name !== "string" || !gb.name.trim()) {
          errors.push("gradebook.name must be a non-empty string");
        } else {
          gradebookMeta.name = gb.name.trim();
        }
      }
      if (gb.description !== undefined) {
        if (gb.description !== null && typeof gb.description !== "string") {
          errors.push("gradebook.description must be a string or null");
        } else {
          gradebookMeta.description = gb.description;
        }
      }
      if (gb.expression_prefix !== undefined) {
        if (gb.expression_prefix !== null && typeof gb.expression_prefix !== "string") {
          errors.push("gradebook.expression_prefix must be a string or null");
        } else {
          gradebookMeta.expression_prefix = normalizeOptString(gb.expression_prefix);
        }
      }
      // A slug sets the final grade column, explicit null clears it; anything else is an error
      // (never read as "clear").
      if (gb.final_grade_column !== undefined) {
        if (gb.final_grade_column === null) {
          gradebookMeta.final_grade_column = null;
        } else if (typeof gb.final_grade_column === "string" && gb.final_grade_column.trim()) {
          const finalCol = gb.final_grade_column.trim();
          if (!seenSlugs.has(finalCol)) {
            errors.push(`gradebook.final_grade_column "${finalCol}" is not in schema columns`);
          }
          gradebookMeta.final_grade_column = finalCol;
        } else {
          errors.push("gradebook.final_grade_column must be a column slug or null");
        }
      }
      if (gb.grading_policy !== undefined) {
        if (gb.grading_policy === null) {
          gradebookMeta.grading_policy = null;
        } else {
          const policyCheck = validateGradingPolicy(gb.grading_policy);
          if (!policyCheck.valid || !policyCheck.value) {
            errors.push(`gradebook.grading_policy is invalid: ${policyCheck.errors.join("; ")}`);
          } else {
            gradebookMeta.grading_policy = policyCheck.value;
          }
        }
      }
    }
  }

  // Validate feature flags
  let features: GradebookSchemaDocument["features"];
  if (doc.features !== undefined) {
    if (!isPlainObject(doc.features)) {
      errors.push("`features` must be an object");
    } else {
      features = {};
      for (const [key, value] of Object.entries(doc.features)) {
        if (!(GRADEBOOK_SCHEMA_FEATURES as readonly string[]).includes(key)) {
          errors.push(
            `features."${key}" is not a schema-managed feature (valid: ${GRADEBOOK_SCHEMA_FEATURES.join(", ")})`
          );
        } else if (typeof value !== "boolean") {
          errors.push(`features."${key}" must be true or false`);
        } else {
          features[key as GradebookSchemaFeature] = value;
        }
      }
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
      features,
      columns,
      groups: doc.groups === undefined ? undefined : groups,
      topics: doc.topics === undefined ? undefined : topics
    },
    errors: []
  };
}

/**
 * Topics as they will stand after apply, mirroring cli_gradebook_schema_apply. Without `topics` in
 * the schema, the current topics are untouched. With it, every schema topic ends exactly as listed,
 * and a current topic the schema does not list is deleted when `isPruned` says so; otherwise it is
 * kept with its standing column and rule, minus any attempt the schema moves into a listed topic.
 */
function desiredTopicList(
  current: CurrentGradebookState,
  desired: GradebookSchemaDocument,
  isPruned: (topicId: number) => boolean
) {
  const fromCurrent = (t: CurrentGradebookState["topics"][number], movedOut: Set<string>) => ({
    name: t.name,
    standing_column: t.standing_column_slug,
    standing_rule: t.standing_rule,
    attempts: t.attempts.filter((a) => !movedOut.has(a.column))
  });
  if (desired.topics === undefined) {
    return current.topics.map((t) => fromCurrent(t, new Set()));
  }
  const listed = desired.topics.map((t) => ({
    name: t.name,
    standing_column: t.standing_column ?? null,
    standing_rule: t.standing_rule ?? null,
    attempts: t.attempts
  }));
  const listedNames = new Set(desired.topics.map((t) => t.name.toLowerCase()));
  const listedAttempts = new Set(desired.topics.flatMap((t) => t.attempts.map((a) => a.column)));
  const retained = current.topics
    .filter((t) => !listedNames.has(t.name.toLowerCase()) && !isPruned(t.id))
    .map((t) => fromCurrent(t, listedAttempts));
  return [...listed, ...retained];
}

/**
 * Standing columns whose expression the database generates from the topic's attempts (a non-null
 * standing_rule), mapped to their attempt slugs, as of the final topic membership. Their
 * score_expression is not schema-managed.
 */
function ruleManagedStandingColumns(
  current: CurrentGradebookState,
  desired: GradebookSchemaDocument,
  isPruned: (topicId: number) => boolean
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const t of desiredTopicList(current, desired, isPruned)) {
    if (t.standing_rule && t.standing_column) {
      out.set(
        t.standing_column,
        t.attempts.map((a) => a.column)
      );
    }
  }
  return out;
}

/**
 * Each column's group after apply, as a group key, mirroring cli_gradebook_schema_apply: listed
 * groups get exactly their listed columns; an unlisted group that is not deleted keeps its members
 * minus those moved into a listed group. Without `groups` in the schema, membership is unchanged.
 */
function finalGroupKeys(
  current: CurrentGradebookState,
  desired: GradebookSchemaDocument,
  groupsChanges: GroupChangePlan[]
): Map<string, string> {
  const out = new Map<string, string>();
  if (desired.groups === undefined) {
    for (const g of current.groups) for (const slug of g.column_slugs) out.set(slug, `id:${g.id}`);
    return out;
  }
  const deletedIds = new Set(groupsChanges.filter((g) => g.action === "delete").map((g) => g.id));
  const listedLowers = new Set(desired.groups.map((g) => g.name.toLowerCase()));
  for (const g of current.groups) {
    if (listedLowers.has(g.name.toLowerCase()) || deletedIds.has(g.id)) continue;
    for (const slug of g.column_slugs) out.set(slug, `id:${g.id}`);
  }
  for (const g of desired.groups) {
    for (const slug of g.columns) out.set(slug, `name:${g.name.toLowerCase()}`);
  }
  return out;
}

/** Same rule as gradebook_columns_compact_groups: each group's members follow its first member. */
function compactGroupOrder(order: string[], groupOf: Map<string, string>): string[] {
  const firstPos = new Map<string, number>();
  order.forEach((slug, idx) => {
    const key = groupOf.get(slug);
    if (key !== undefined && !firstPos.has(key)) firstPos.set(key, idx);
  });
  const anchor = (slug: string, idx: number) => {
    const key = groupOf.get(slug);
    return key === undefined ? idx : firstPos.get(key)!;
  };
  return order
    .map((slug, idx) => ({ slug, idx, anchor: anchor(slug, idx) }))
    .sort((a, b) => a.anchor - b.anchor || a.idx - b.idx)
    .map((x) => x.slug);
}

const sameSet = (a: string[], b: string[]) => {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
};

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
  // --prune deletes every topic the schema does not list (only when the schema lists topics).
  const ruleManaged = ruleManagedStandingColumns(current, desired, () => prune);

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
      desired.gradebook.final_grade_column !== current.gradebook.final_grade_column_slug
    ) {
      gradebookChanges.final_grade_column = {
        from: current.gradebook.final_grade_column_slug,
        to: desired.gradebook.final_grade_column
      };
    }
    if (
      desired.gradebook.grading_policy !== undefined &&
      !canonicalJsonEqual(desired.gradebook.grading_policy, current.gradebook.grading_policy ?? null)
    ) {
      gradebookChanges.grading_policy = {
        from: current.gradebook.grading_policy ?? null,
        to: desired.gradebook.grading_policy
      };
    }
  }

  // 2. Feature flags
  const featureChanges: FeatureChangePlan[] = [];
  for (const feature of GRADEBOOK_SCHEMA_FEATURES) {
    const target = desired.features?.[feature];
    if (target !== undefined && target !== current.features[feature]) {
      featureChanges.push({ feature, from: current.features[feature], to: target });
    }
  }

  // 3. Column diffs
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
    // Omitted max_score keeps the stored value; only an explicit number or null is a change.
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
        } else if (ruleManaged.has(target.slug)) {
          warnings.push(
            `Skipping score_expression change on "${target.slug}": it is a topic standing column with a standing_rule, so its expression is generated from the topic's attempts.`
          );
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
    } else if (existing.instructor_only && target.released === true && target.instructor_only === undefined) {
      // Setting released: true on an existing instructor-only column is a real release:
      // clear instructor_only so the apply RPC runs the #1500 scrub-then-flip path and
      // step 7 marks the plan destructive.
      patch.instructor_only = false;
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
    if (target.scale !== undefined && !canonicalJsonEqual(target.scale, existing.scale ?? null)) {
      patch.scale = target.scale;
      changedFields.push("scale");
    }
    if (
      target.optional_for_completeness !== undefined &&
      target.optional_for_completeness !== (existing.optional_for_completeness ?? false)
    ) {
      patch.optional_for_completeness = target.optional_for_completeness;
      changedFields.push("optional_for_completeness");
    }
    if (target.pin_order !== undefined && target.pin_order !== (existing.pin_order ?? null)) {
      patch.pin_order = target.pin_order;
      changedFields.push("pin_order");
    }
    if (target.is_locked !== undefined && target.is_locked !== (existing.is_locked ?? false)) {
      patch.is_locked = target.is_locked;
      changedFields.push("is_locked");
    }
    if (target.closes_at !== undefined) {
      const existingMs = existing.closes_at ? Date.parse(existing.closes_at) : null;
      const targetMs = target.closes_at ? Date.parse(target.closes_at) : null;
      const differs =
        (existingMs === null) !== (targetMs === null) ||
        (existingMs !== null && targetMs !== null && existingMs !== targetMs);
      if (differs) {
        patch.closes_at = target.closes_at;
        changedFields.push("closes_at");
      }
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
  const deletedSlugs = new Set(columnsToDelete.map((c) => c.slug));

  // Deleting the final grade column clears the pointer; say so in the plan.
  if (
    gradebookChanges.final_grade_column === undefined &&
    current.gradebook.final_grade_column_slug !== null &&
    deletedSlugs.has(current.gradebook.final_grade_column_slug)
  ) {
    gradebookChanges.final_grade_column = { from: current.gradebook.final_grade_column_slug, to: null };
  }

  // 4. Groups diff (only if schema includes `groups`). Order inside a group is display order,
  //    handled by the reorder step, so membership compares as a set.
  const groupsChanges: GroupChangePlan[] = [];
  if (desired.groups !== undefined) {
    const currentGroupsByLower = new Map(current.groups.map((g) => [g.name.toLowerCase(), g]));
    const desiredGroupLowers = new Set(desired.groups.map((g) => g.name.toLowerCase()));

    for (const target of desired.groups) {
      const existing = currentGroupsByLower.get(target.name.toLowerCase());
      if (!existing) {
        groupsChanges.push({
          action: "create",
          name: target.name,
          columns: target.columns,
          summary_column: target.summary_column ?? null,
          collapsed_mode: target.collapsed_mode ?? "auto"
        });
      } else {
        const inheritedSummary =
          existing.summary_column_slug && !deletedSlugs.has(existing.summary_column_slug)
            ? existing.summary_column_slug
            : null;
        const nextSummary = target.summary_column !== undefined ? target.summary_column : inheritedSummary;
        const nextMode =
          target.collapsed_mode !== undefined ? target.collapsed_mode : (existing.collapsed_mode ?? "auto");
        const summaryChanged = nextSummary !== (existing.summary_column_slug ?? null);
        const modeChanged = nextMode !== (existing.collapsed_mode ?? "auto");
        if (
          existing.name !== target.name ||
          !sameSet(existing.column_slugs, target.columns) ||
          summaryChanged ||
          modeChanged
        ) {
          groupsChanges.push({
            action: "update",
            id: existing.id,
            name: target.name,
            columns: target.columns,
            summary_column: nextSummary,
            collapsed_mode: nextMode
          });
        }
      }
    }

    // An unlisted group is deleted with --prune. Without it the group is kept, but if every one of
    // its members moves into a listed group, the empty-group trigger deletes it anyway; plan that
    // as a delete too, so it shows in the diff and needs confirmation.
    const listedColumns = new Set(desired.groups.flatMap((g) => g.columns));
    for (const existing of current.groups) {
      if (desiredGroupLowers.has(existing.name.toLowerCase())) continue;
      const emptiedByMoves =
        existing.column_slugs.length > 0 && existing.column_slugs.every((slug) => listedColumns.has(slug));
      if (prune || emptiedByMoves) {
        groupsChanges.push({
          action: "delete",
          id: existing.id,
          name: existing.name,
          columns: existing.column_slugs
        });
      }
    }
  }

  // 5. Topics diff (only if schema includes `topics`)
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

  // 6. Column order check: desired slugs first, followed by any retained (non-pruned) extra columns
  const currentOrderedSlugs = [...current.columns]
    .sort(
      (a, b) => (a.sort_order ?? Number.MAX_SAFE_INTEGER) - (b.sort_order ?? Number.MAX_SAFE_INTEGER) || a.id - b.id
    )
    .map((c) => c.slug);
  const retainedExtras = currentOrderedSlugs.filter((s) => !desiredSlugs.has(s) && !deletedSlugs.has(s));
  // The apply writes this order and then compacts every group behind its first member
  // (gradebook_columns_compact_groups), so plan the compacted order: otherwise a schema that lists
  // a group's columns apart is reordered on every apply and never matches.
  const desiredColumnOrder = compactGroupOrder(
    [...desired.columns.map((c) => c.slug), ...retainedExtras],
    finalGroupKeys(current, desired, groupsChanges)
  );
  const reorderNeeded =
    columnsToCreate.length > 0 ||
    columnsToDelete.length > 0 ||
    currentOrderedSlugs.length !== desiredColumnOrder.length ||
    currentOrderedSlugs.some((s, idx) => s !== desiredColumnOrder[idx]);

  // 7. What needs confirmation (enforced server-side against this live plan).
  const destructiveReasons: string[] = [];
  if (columnsToDelete.length > 0) {
    destructiveReasons.push(`delete column(s): ${columnsToDelete.map((c) => c.slug).join(", ")}`);
  }
  const groupDeletes = groupsChanges.filter((g) => g.action === "delete");
  if (groupDeletes.length > 0) {
    destructiveReasons.push(`delete group(s): ${groupDeletes.map((g) => g.name).join(", ")}`);
  }
  const topicDeletes = topicsChanges.filter((t) => t.action === "delete");
  if (topicDeletes.length > 0) {
    destructiveReasons.push(`delete topic(s): ${topicDeletes.map((t) => t.name).join(", ")}`);
  }
  const exposed = columnsToUpdate.filter((u) => u.patch.instructor_only === false);
  if (exposed.length > 0) {
    destructiveReasons.push(`expose instructor-only column(s) to students: ${exposed.map((u) => u.slug).join(", ")}`);
  }
  const unreleased = columnsToUpdate.filter((u) => u.patch.released === false);
  if (unreleased.length > 0) {
    destructiveReasons.push(`unrelease column(s) (hide from students): ${unreleased.map((u) => u.slug).join(", ")}`);
  }
  if (
    gradebookChanges.grading_policy &&
    gradebookChanges.grading_policy.from != null &&
    gradebookChanges.grading_policy.to == null
  ) {
    destructiveReasons.push("clear grading_policy");
  }

  const totalOperations =
    Object.keys(gradebookChanges).length +
    featureChanges.length +
    columnsToCreate.length +
    columnsToUpdate.length +
    columnsToDelete.length +
    groupsChanges.length +
    topicsChanges.length +
    (reorderNeeded ? 1 : 0);

  return {
    gradebook_changes: gradebookChanges,
    feature_changes: featureChanges,
    columns_to_create: columnsToCreate,
    columns_to_update: columnsToUpdate,
    columns_to_delete: columnsToDelete,
    groups_changes: groupsChanges,
    topics_changes: topicsChanges,
    reorder_needed: reorderNeeded,
    desired_column_order: desiredColumnOrder,
    warnings,
    has_destructive_changes: destructiveReasons.length > 0,
    destructive_reasons: destructiveReasons,
    total_operations: totalOperations
  };
}

// ---------------------------------------------------------------------------------------------
// Desired-state preflight
// ---------------------------------------------------------------------------------------------

/** Dependencies by slug, so columns created in the same apply can be referenced before they have ids. */
export interface SlugDependencies {
  gradebook_columns: string[];
  assignments: number[];
}

/** Matches `extractAndValidateDependencies` in gradebookExpressions.ts. */
export type DependencyExtractor = (
  expr: string | null | undefined,
  currentColumnId: number,
  columns: Array<{ id: number; slug: string; dependencies?: StoredDependencies | null }>,
  assignments: Array<{ id: number; slug: string | null }>,
  expressionPrefix?: string | null,
  options?: {
    gradingPolicy?: GradebookGradingPolicyV1 | null;
    topics?: ReadonlyArray<{
      standing_rule: string | null;
      standing_column_slug: string;
      attempt_slugs: string[];
    }>;
  }
) => {
  valid: boolean;
  dependencies: StoredDependencies | null;
  parseError: string | null;
  dependencyErrors: string[];
};

/** Matches `validateRenderExpression` in gradebookExpressions.ts. */
export type RenderExpressionValidator = (
  expr: string | null | undefined,
  expressionPrefix?: string | null
) => { valid: boolean; error: string | null };

export interface PreflightTools {
  extractDependencies: DependencyExtractor;
  validateRenderExpression: RenderExpressionValidator;
}

export interface GradebookSchemaPreflight {
  errors: string[];
  warnings: string[];
  /** Dependencies the RPC writes, by column slug: created columns, expression-patched columns, refreshed columns. */
  dependencies: Record<string, SlugDependencies | null>;
  /** Retained columns (expression unchanged) whose stored dependencies must be rewritten because a dependency is pruned. */
  dependency_refresh: string[];
  /** Created columns in dependency order: a new column's new dependencies come first. */
  create_order: string[];
}

interface Resolution {
  ok: boolean;
  error: string | null;
  deps: SlugDependencies | null;
}

/**
 * Build the complete desired column set and dependency graph (existing columns after patches, new
 * columns by slug, pruned columns removed) and validate it before any write:
 *   - every score expression that will exist after apply resolves against the desired column set
 *     (new, patched, and retained ones; pruning is refused while a retained expression needs the column);
 *   - the desired dependency graph has no cycles (including new columns that reference themselves or
 *     each other); the check is on the final graph, so a rewrite that replaces B->A with A->B passes;
 *   - expression_prefix parses whenever the schema sets it, and render expressions parse with the
 *     prefix that will be in effect.
 * A retained expression that already fails to resolve before this apply is reported as a warning,
 * not blamed on the plan.
 */
export function preflightGradebookSchemaPlan(
  current: CurrentGradebookState,
  desired: GradebookSchemaDocument,
  plan: GradebookSchemaDiffPlan,
  tools: PreflightTools
): GradebookSchemaPreflight {
  const errors: string[] = [];
  const warnings: string[] = [];
  const assignments = current.assignments ?? [];

  // Block mutually exclusive visibility states (released=true AND instructor_only=true)
  // even when a caller constructs a schema document without going through validateGradebookSchema.
  for (const col of plan.columns_to_create) {
    if (col.released === true && col.instructor_only === true) {
      errors.push(`Column "${col.slug}" cannot be both released and instructor_only`);
    }
  }
  const currentBySlugForVis = new Map(current.columns.map((c) => [c.slug, c]));
  for (const upd of plan.columns_to_update) {
    const existing = currentBySlugForVis.get(upd.slug);
    if (!existing) continue;
    const nextReleased = upd.patch.released ?? existing.released;
    const nextInstructorOnly = upd.patch.instructor_only ?? existing.instructor_only;
    if (nextReleased && nextInstructorOnly) {
      if (existing.released && upd.patch.instructor_only === true && upd.patch.released === undefined) {
        errors.push(
          `Column "${upd.slug}" is already released and cannot be marked instructor_only without also setting released: false`
        );
      } else {
        errors.push(`Column "${upd.slug}" cannot be both released and instructor_only`);
      }
    }
  }

  // Prefix in effect before and after.
  const currentPrefix = normalizeOptString(current.gradebook.expression_prefix);
  const prefixChange = plan.gradebook_changes.expression_prefix;
  const effectivePrefix = prefixChange ? (prefixChange.to as string | null) : currentPrefix;
  const schemaPrefix = desired.gradebook?.expression_prefix;
  let prefixSyntaxReported = false;
  if (schemaPrefix !== undefined && schemaPrefix !== null) {
    // Same check as `gradebook update --expression-prefix`.
    const check = tools.validateRenderExpression("0", schemaPrefix);
    if (!check.valid) {
      errors.push(`Invalid expression_prefix syntax: ${check.error}`);
      prefixSyntaxReported = true;
    }
  }

  // Column universes. Existing columns keep their ids; new columns get synthetic negative ids.
  const deletedIds = new Set(plan.columns_to_delete.map((c) => c.id));
  const currentById = new Map(current.columns.map((c) => [c.id, c]));
  const createdSlugs = new Set(plan.columns_to_create.map((c) => c.slug));
  const updatesBySlug = new Map(plan.columns_to_update.map((u) => [u.slug, u]));
  const currentUniverse = current.columns.map((c) => ({ id: c.id, slug: c.slug }));
  let syntheticId = -1000;
  const desiredUniverse = [
    ...current.columns.filter((c) => !deletedIds.has(c.id)).map((c) => ({ id: c.id, slug: c.slug })),
    ...plan.columns_to_create.map((c) => ({ id: syntheticId--, slug: c.slug }))
  ];
  const desiredSlugById = new Map(desiredUniverse.map((c) => [c.id, c.slug]));
  const currentSlugById = new Map(currentUniverse.map((c) => [c.id, c.slug]));

  const prunedTopicIds = new Set(
    plan.topics_changes.filter((t) => t.action === "delete" && t.id !== undefined).map((t) => t.id as number)
  );
  const finalTopicsForPolicy = desiredTopicList(current, desired, (id) => prunedTopicIds.has(id))
    .filter((t) => t.standing_column)
    .map((t) => ({
      standing_rule: t.standing_rule,
      standing_column_slug: t.standing_column!,
      attempt_slugs: t.attempts.map((a) => a.column)
    }));
  const rawPolicyForDeps =
    desired.gradebook?.grading_policy !== undefined
      ? desired.gradebook.grading_policy
      : (current.gradebook.grading_policy ?? null);
  const parsedPolicyForDeps = rawPolicyForDeps ? validateGradingPolicy(rawPolicyForDeps) : null;
  const resolvedPolicyForDeps =
    parsedPolicyForDeps?.valid && parsedPolicyForDeps.value
      ? (parsedPolicyForDeps.value as unknown as GradebookGradingPolicyV1)
      : null;

  const currentTopicsForPolicy = current.topics
    .filter((t) => t.standing_column_slug)
    .map((t) => ({
      standing_rule: t.standing_rule,
      standing_column_slug: t.standing_column_slug!,
      attempt_slugs: t.attempts.map((a) => a.column)
    }));
  const parsedCurrentPolicy = current.gradebook.grading_policy
    ? validateGradingPolicy(current.gradebook.grading_policy)
    : null;
  const currentPolicyForDeps =
    parsedCurrentPolicy?.valid && parsedCurrentPolicy.value
      ? (parsedCurrentPolicy.value as unknown as GradebookGradingPolicyV1)
      : null;

  const resolve = (
    expr: string,
    universe: Array<{ id: number; slug: string }>,
    slugById: Map<number, string>,
    prefix: string | null,
    policyForDeps: GradebookGradingPolicyV1 | null = resolvedPolicyForDeps,
    topicsForPolicy: typeof finalTopicsForPolicy = finalTopicsForPolicy
  ): Resolution => {
    // currentColumnId -1: cycle detection happens below on the whole desired graph.
    const res = tools.extractDependencies(expr, -1, universe, assignments, prefix, {
      gradingPolicy: policyForDeps,
      topics: topicsForPolicy
    });
    if (!res.valid) {
      return { ok: false, error: res.parseError ?? res.dependencyErrors.join("; "), deps: null };
    }
    const colSlugs = (res.dependencies?.gradebook_columns ?? [])
      .map((id) => slugById.get(id))
      .filter((s): s is string => s !== undefined);
    const assignmentIds = res.dependencies?.assignments ?? [];
    return {
      ok: true,
      error: null,
      deps:
        colSlugs.length === 0 && assignmentIds.length === 0
          ? null
          : { gradebook_columns: [...colSlugs].sort(), assignments: [...assignmentIds].sort((a, b) => a - b) }
    };
  };

  const ruleManaged = ruleManagedStandingColumns(current, desired, (id) => prunedTopicIds.has(id));

  // Document validation sees only the listed topics. A topic kept because --prune is off still
  // owns its standing column, so check column roles across the final topic list, as the RPC does.
  {
    const finalTopics = desiredTopicList(current, desired, (id) => prunedTopicIds.has(id));
    const standingOf = new Map<string, string>();
    for (const t of finalTopics) {
      if (!t.standing_column) continue;
      const other = standingOf.get(t.standing_column);
      if (other !== undefined) {
        errors.push(
          `Column "${t.standing_column}" would be the standing column of both topic "${other}" and topic "${t.name}"`
        );
      } else {
        standingOf.set(t.standing_column, t.name);
      }
    }
    const deletedColumnSlugs = new Set(plan.columns_to_delete.map((c) => c.slug));
    const assignmentBacked = new Set(current.columns.filter((c) => c.assignment_backed).map((c) => c.slug));
    const listedTopicLowers = new Set((desired.topics ?? []).map((t) => t.name.toLowerCase()));
    for (const t of finalTopics) {
      if (!t.standing_column || !t.standing_rule) continue;
      // Deleting a kept topic's standing column clears the link (ON DELETE SET NULL) but not its
      // rule, which leaves a topic the schema validator rejects on the next export.
      if (deletedColumnSlugs.has(t.standing_column)) {
        errors.push(
          `Column "${t.standing_column}" is the "${t.standing_rule}" standing column of topic "${t.name}" and cannot be deleted while the topic keeps it` +
            (listedTopicLowers.has(t.name.toLowerCase())
              ? ""
              : ` (list the topic with another standing column, or delete it with --prune)`)
        );
      }
      // Applying a listed topic regenerates its standing expression, which would replace an
      // assignment-backed column's formula and dependencies. So does moving an attempt out of a
      // kept, unlisted topic (the attempt-change trigger regenerates that topic's standing).
      const listed = listedTopicLowers.has(t.name.toLowerCase());
      const keptLosesAttempt =
        !listed &&
        (current.topics.find((c) => c.name.toLowerCase() === t.name.toLowerCase())?.attempts.length ?? 0) !==
          t.attempts.length;
      if ((listed || keptLosesAttempt) && assignmentBacked.has(t.standing_column)) {
        errors.push(
          (listed
            ? `Topic "${t.name}" cannot use assignment-backed column "${t.standing_column}" as a "${t.standing_rule}" standing column: `
            : `Moving an attempt out of topic "${t.name}" would regenerate its "${t.standing_rule}" standing column "${t.standing_column}", which is assignment-backed: `) +
            `the rule would overwrite the column's assignment formula. Use a separate standing column, or standing_rule: null.`
        );
      }
    }
    // Column deletes run before topics are reconciled (and after pruned topics are deleted), so
    // deleting an attempt regenerates its topic's standing under the topic's CURRENT rule, even
    // when this schema lists the topic with a new standing column or standing_rule: null.
    for (const ct of current.topics) {
      if (prunedTopicIds.has(ct.id) || !ct.standing_rule || !ct.standing_column_slug) continue;
      if (!assignmentBacked.has(ct.standing_column_slug)) continue;
      const deletedAttempts = ct.attempts.filter((a) => deletedColumnSlugs.has(a.column)).map((a) => a.column);
      if (deletedAttempts.length > 0) {
        errors.push(
          `Deleting attempt ${deletedAttempts.map((s) => `"${s}"`).join(", ")} of topic "${ct.name}" would regenerate its current "${ct.standing_rule}" standing column "${ct.standing_column_slug}", which is assignment-backed: ` +
            `the rule would overwrite the column's assignment formula. First apply a schema that gives the topic a separate standing column or standing_rule: null, then delete the attempt.`
        );
      }
    }
    for (const t of finalTopics) {
      for (const a of t.attempts) {
        const standingTopic = standingOf.get(a.column);
        if (standingTopic !== undefined) {
          errors.push(
            `Column "${a.column}" would be both the standing column of topic "${standingTopic}" and an attempt of topic "${t.name}"` +
              (desired.topics?.some((d) => d.name.toLowerCase() === standingTopic.toLowerCase())
                ? ""
                : ` (topic "${standingTopic}" is kept because it is not in the schema; list it with another standing column, or use --prune)`)
          );
        }
      }
    }
  }

  const dependencies: Record<string, SlugDependencies | null> = {};
  const dependencyRefresh: string[] = [];
  const edges = new Map<string, string[]>();

  // The prefix is evaluated with every expression, rule-managed standing columns included. The
  // recalculation loads whatever its top-level statements read for every column
  // (prefixReadDependencies in gradebook-column-recalculate), but a prefix that names nothing fails
  // them all, and preflight skips rule-managed standings, so check the prefix on its own.
  if (effectivePrefix && effectivePrefix.trim() !== "" && !prefixSyntaxReported) {
    const prefixOnly = resolve("0", desiredUniverse, desiredSlugById, effectivePrefix);
    const standingList = [...ruleManaged.keys()].map((s) => `"${s}"`).join(", ");
    if (!prefixOnly.ok) {
      // Computed columns that are re-resolved report this too, but rule-managed standings are
      // skipped by preflight, so without this a prefix they cannot evaluate would pass silently.
      const msg =
        `expression_prefix does not resolve: ${prefixOnly.error}` +
        (ruleManaged.size > 0 ? ` (rule-managed standing column(s) ${standingList} would fail to calculate)` : "");
      if (prefixChange) errors.push(msg);
      else if (ruleManaged.size > 0) warnings.push(msg);
    }
  }

  // Created columns.
  for (const col of plan.columns_to_create) {
    if (ruleManaged.has(col.slug)) {
      // The topic generates its score_expression; its render_expression is still the schema's.
      edges.set(col.slug, ruleManaged.get(col.slug)!);
    } else if (col.score_expression) {
      const r = resolve(col.score_expression, desiredUniverse, desiredSlugById, effectivePrefix);
      if (!r.ok) {
        errors.push(`Column "${col.slug}" score_expression: ${r.error}`);
      } else {
        dependencies[col.slug] = r.deps;
        edges.set(col.slug, r.deps?.gradebook_columns ?? []);
      }
    }
    if (col.render_expression) {
      const r = tools.validateRenderExpression(col.render_expression, effectivePrefix);
      if (!r.valid) errors.push(`Column "${col.slug}" render_expression: ${r.error}`);
    }
  }

  // Existing columns that remain.
  for (const col of current.columns) {
    if (deletedIds.has(col.id)) continue;
    const upd = updatesBySlug.get(col.slug);

    if (ruleManaged.has(col.slug)) {
      edges.set(col.slug, ruleManaged.get(col.slug)!);
    } else if (upd?.expression_changed) {
      const expr = upd.patch.score_expression ?? null;
      if (expr) {
        const r = resolve(expr, desiredUniverse, desiredSlugById, effectivePrefix);
        if (!r.ok) {
          errors.push(`Column "${col.slug}" score_expression: ${r.error}`);
        } else {
          dependencies[col.slug] = r.deps;
          edges.set(col.slug, r.deps?.gradebook_columns ?? []);
        }
      } else {
        dependencies[col.slug] = null;
      }
    } else if (col.score_expression) {
      // Retained expression: it must still resolve once pruned columns are gone and the new prefix
      // is in effect.
      const after = resolve(col.score_expression, desiredUniverse, desiredSlugById, effectivePrefix);
      const storedIds = col.dependencies?.gradebook_columns ?? [];
      const storedSlugs = storedIds.map((id) => desiredSlugById.get(id)).filter((s): s is string => s !== undefined);
      const losesDependency = storedIds.some((id) => deletedIds.has(id));
      if (after.ok) {
        edges.set(col.slug, after.deps?.gradebook_columns ?? []);
        // Recalculation loads dependency sources from the stored ids and expands globs only over
        // those, so the stored set must match what the expression resolves to after this apply:
        // a deleted column, a new column matching a glob, or a prefix change can all alter it.
        const resolvedSlugs = after.deps?.gradebook_columns ?? [];
        const resolvedAssignments = after.deps?.assignments ?? [];
        const storedAssignments = [...(col.dependencies?.assignments ?? [])].sort((a, b) => a - b);
        const sameSet = <T>(a: T[], b: T[]) => {
          if (a.length !== b.length) return false;
          const sa = [...a].sort();
          const sb = [...b].sort();
          return sa.every((v, i) => v === sb[i]);
        };
        const resolvedChanged =
          !sameSet(storedSlugs, resolvedSlugs) || !sameSet(storedAssignments, resolvedAssignments);
        if (losesDependency || resolvedChanged) {
          dependencies[col.slug] = after.deps;
          dependencyRefresh.push(col.slug);
        }
      } else {
        const before = resolve(
          col.score_expression,
          currentUniverse,
          currentSlugById,
          currentPrefix,
          currentPolicyForDeps,
          currentTopicsForPolicy
        );
        if (before.ok) {
          const prunedNeeded = storedIds
            .filter((id) => deletedIds.has(id))
            .map((id) => currentById.get(id)?.slug)
            .filter(Boolean);
          errors.push(
            prunedNeeded.length > 0
              ? `Column "${col.slug}" score_expression still uses ${prunedNeeded.map((s) => `"${s}"`).join(", ")}, which this apply would delete: ${after.error}`
              : `Column "${col.slug}" score_expression would no longer resolve after this apply: ${after.error}`
          );
        } else {
          warnings.push(
            `Column "${col.slug}" score_expression does not resolve even before this apply: ${before.error}`
          );
        }
        edges.set(col.slug, storedSlugs);
      }
    }

    // Render expressions: the patched one, or every retained one when the prefix changes.
    const patchedRender = upd?.patch.render_expression;
    if (patchedRender) {
      const r = tools.validateRenderExpression(patchedRender, effectivePrefix);
      if (!r.valid) errors.push(`Column "${col.slug}" render_expression: ${r.error}`);
    } else if (patchedRender === undefined && prefixChange && col.render_expression) {
      const r = tools.validateRenderExpression(col.render_expression, effectivePrefix);
      if (!r.valid && tools.validateRenderExpression(col.render_expression, currentPrefix).valid) {
        errors.push(
          `Column "${col.slug}" render_expression would not parse with the new expression_prefix: ${r.error}`
        );
      }
    }
  }

  // Cycle detection on the desired graph.
  const WHITE = 0,
    GREY = 1,
    BLACK = 2;
  const color = new Map<string, number>();
  const reportedCycles = new Set<string>();
  const stack: string[] = [];
  const visit = (node: string) => {
    color.set(node, GREY);
    stack.push(node);
    for (const dep of edges.get(node) ?? []) {
      const c = color.get(dep) ?? WHITE;
      if (c === GREY) {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep];
        const key = [...new Set(cycle)].sort().join(",");
        if (!reportedCycles.has(key)) {
          reportedCycles.add(key);
          errors.push(`Dependency cycle: ${cycle.join(" -> ")}`);
        }
      } else if (c === WHITE) {
        visit(dep);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  };
  for (const node of [...edges.keys()].sort()) {
    if ((color.get(node) ?? WHITE) === WHITE) visit(node);
  }

  // Created columns in dependency order (new dependencies first).
  const createOrder: string[] = [];
  const placed = new Set<string>();
  const place = (slug: string, seen: Set<string>) => {
    if (placed.has(slug) || seen.has(slug)) return;
    seen.add(slug);
    for (const dep of edges.get(slug) ?? []) {
      if (createdSlugs.has(dep)) place(dep, seen);
    }
    placed.add(slug);
    createOrder.push(slug);
  };
  for (const col of plan.columns_to_create) place(col.slug, new Set());

  // Check grading_policy slug references against the desired column set and warn on unknown globs.
  const effectivePolicy =
    desired.gradebook?.grading_policy !== undefined
      ? desired.gradebook.grading_policy
      : (current.gradebook.grading_policy ?? null);
  if (effectivePolicy) {
    const unknownPolicySlugs = findUnknownPolicySlugs(
      effectivePolicy,
      desiredUniverse.map((c) => c.slug)
    );
    if (unknownPolicySlugs.length > 0) {
      warnings.push(
        `grading_policy references column slug(s)/glob(s) matching no columns in this gradebook: ${unknownPolicySlugs.join(", ")}`
      );
    }
  }

  return {
    errors,
    warnings,
    dependencies,
    dependency_refresh: dependencyRefresh,
    create_order: createOrder
  };
}

// ---------------------------------------------------------------------------------------------
// RPC plan
// ---------------------------------------------------------------------------------------------

export interface GradebookSchemaRpcPlan {
  gradebook_id: number;
  gradebook: {
    name?: string;
    description?: string | null;
    expression_prefix?: string | null;
    final_grade_column?: string | null;
    grading_policy?: Record<string, unknown> | null;
  } | null;
  columns_delete: number[];
  columns_create: Array<{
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
    scale: ColumnScaleV1 | null;
    optional_for_completeness: boolean;
    pin_order: number | null;
    is_locked: boolean;
    closes_at: string | null;
    dependencies: SlugDependencies | null;
  }>;
  columns_update: Array<{
    id: number;
    slug: string;
    set: Partial<
      Pick<
        GradebookSchemaColumn,
        | "name"
        | "description"
        | "max_score"
        | "score_expression"
        | "render_expression"
        | "show_max_score"
        | "show_calculated_ranges"
        | "scale"
        | "optional_for_completeness"
        | "pin_order"
        | "is_locked"
        | "closes_at"
      >
    >;
    dependencies?: SlugDependencies | null;
    visibility?: { released: boolean; instructor_only: boolean };
  }>;
  groups: {
    desired: Array<{
      id?: number;
      name: string;
      columns: string[];
      summary_column?: string | null;
      collapsed_mode?: GroupCollapsedMode;
    }>;
    delete: number[];
  } | null;
  topics: {
    desired: Array<{
      id?: number;
      name: string;
      standing_column: string | null;
      standing_rule: StandingRule;
      attempts: GradebookSchemaTopicAttempt[];
    }>;
    delete: number[];
  } | null;
  column_order: string[] | null;
  /**
   * Auto-group the gradebook in the same transaction when no column is grouped yet (what
   * gradebook_enable_column_groups does on first enable). Set by the caller when the schema turns
   * column groups on and does not list `groups`; the RPC ignores it when `groups` is present.
   */
  auto_group?: boolean;
  /** Feature flag values the plan was computed from; the RPC rejects the plan (PT409) if they changed. */
  expected_features?: Record<string, boolean>;
  set_features?: Record<string, boolean>;
}

/** True when the RPC has structural work to do (everything except feature flags). */
export function rpcPlanHasWork(plan: GradebookSchemaDiffPlan, preflight: GradebookSchemaPreflight): boolean {
  return plan.total_operations - plan.feature_changes.length > 0 || preflight.dependency_refresh.length > 0;
}

/**
 * The structural plan for `cli_gradebook_schema_apply`. Groups and topics are sent as the complete
 * desired list (not deltas), so the RPC reconciles membership as desired state.
 */
export function buildGradebookSchemaRpcPlan(
  current: CurrentGradebookState,
  desired: GradebookSchemaDocument,
  plan: GradebookSchemaDiffPlan,
  preflight: GradebookSchemaPreflight,
  gradebookId: number
): GradebookSchemaRpcPlan {
  const currentBySlug = new Map(current.columns.map((c) => [c.slug, c]));
  const createdBySlug = new Map(plan.columns_to_create.map((c) => [c.slug, c]));

  let gradebook: GradebookSchemaRpcPlan["gradebook"] = null;
  const gbKeys = Object.keys(plan.gradebook_changes);
  if (gbKeys.length > 0) {
    gradebook = {};
    for (const key of gbKeys) {
      (gradebook as Record<string, unknown>)[key] = plan.gradebook_changes[key]!.to;
    }
  }

  const columnsCreate = preflight.create_order.map((slug) => {
    const c = createdBySlug.get(slug)!;
    const released = c.released ?? false;
    const instructorOnly = c.instructor_only ?? false;
    if (released && instructorOnly) {
      throw new Error(`Column "${c.slug}" cannot be both released and instructor_only`);
    }
    return {
      slug: c.slug,
      name: c.name,
      description: c.description ?? null,
      max_score: c.max_score ?? null,
      score_expression: normalizeOptString(c.score_expression),
      render_expression: normalizeOptString(c.render_expression),
      released,
      instructor_only: instructorOnly,
      show_max_score: c.show_max_score ?? true,
      show_calculated_ranges: c.show_calculated_ranges ?? false,
      scale: c.scale ?? null,
      optional_for_completeness: c.optional_for_completeness ?? false,
      pin_order: c.pin_order ?? null,
      is_locked: c.is_locked ?? false,
      closes_at: c.closes_at ?? null,
      dependencies: preflight.dependencies[c.slug] ?? null
    };
  });

  const columnsUpdate: GradebookSchemaRpcPlan["columns_update"] = [];
  for (const upd of plan.columns_to_update) {
    const existing = currentBySlug.get(upd.slug)!;
    const set: GradebookSchemaRpcPlan["columns_update"][number]["set"] = {};
    for (const field of [
      "name",
      "description",
      "max_score",
      "render_expression",
      "show_max_score",
      "show_calculated_ranges",
      "scale",
      "optional_for_completeness",
      "pin_order",
      "is_locked",
      "closes_at"
    ] as const) {
      if (upd.patch[field] !== undefined) (set as Record<string, unknown>)[field] = upd.patch[field];
    }
    const entry: GradebookSchemaRpcPlan["columns_update"][number] = { id: upd.id, slug: upd.slug, set };
    if (upd.expression_changed) {
      set.score_expression = upd.patch.score_expression ?? null;
      entry.dependencies = preflight.dependencies[upd.slug] ?? null;
    }
    if (upd.patch.released !== undefined || upd.patch.instructor_only !== undefined) {
      // The effective target; the RPC applies both flags together.
      const released = upd.patch.released ?? existing.released;
      const instructorOnly = upd.patch.instructor_only ?? existing.instructor_only;
      if (released && instructorOnly) {
        throw new Error(`Column "${upd.slug}" cannot be both released and instructor_only`);
      }
      entry.visibility = {
        released,
        instructor_only: instructorOnly
      };
    }
    columnsUpdate.push(entry);
  }
  for (const slug of preflight.dependency_refresh) {
    const deps = preflight.dependencies[slug] ?? null;
    const entry = columnsUpdate.find((u) => u.slug === slug);
    if (entry) {
      entry.dependencies = deps;
    } else {
      columnsUpdate.push({ id: currentBySlug.get(slug)!.id, slug, set: {}, dependencies: deps });
    }
  }

  const currentGroupByLower = new Map(current.groups.map((g) => [g.name.toLowerCase(), g]));
  const topicIdByLower = new Map(current.topics.map((t) => [t.name.toLowerCase(), t.id]));
  const deletedSlugs = new Set(plan.columns_to_delete.map((c) => c.slug));

  return {
    gradebook_id: gradebookId,
    gradebook,
    columns_delete: plan.columns_to_delete.map((c) => c.id),
    columns_create: columnsCreate,
    columns_update: columnsUpdate,
    groups:
      desired.groups === undefined
        ? null
        : {
            desired: desired.groups.map((g) => {
              const existingGroup = currentGroupByLower.get(g.name.toLowerCase());
              const id = existingGroup?.id;
              const inheritedSummary =
                existingGroup?.summary_column_slug && !deletedSlugs.has(existingGroup.summary_column_slug)
                  ? existingGroup.summary_column_slug
                  : null;
              const summaryColumn = g.summary_column !== undefined ? g.summary_column : inheritedSummary;
              const summaryClearedByPrune =
                g.summary_column === undefined &&
                existingGroup?.summary_column_slug != null &&
                deletedSlugs.has(existingGroup.summary_column_slug);
              const collapsedMode =
                g.collapsed_mode !== undefined ? g.collapsed_mode : (existingGroup?.collapsed_mode ?? "auto");
              const entry: {
                id?: number;
                name: string;
                columns: string[];
                summary_column?: string | null;
                collapsed_mode?: GroupCollapsedMode;
              } = {
                ...(id === undefined ? {} : { id }),
                name: g.name,
                columns: g.columns,
                ...(summaryColumn !== null || g.summary_column !== undefined || summaryClearedByPrune
                  ? { summary_column: summaryColumn }
                  : {}),
                ...(collapsedMode !== "auto" || g.collapsed_mode !== undefined ? { collapsed_mode: collapsedMode } : {})
              };
              return entry;
            }),
            delete: plan.groups_changes.filter((g) => g.action === "delete").map((g) => g.id!)
          },
    topics:
      desired.topics === undefined
        ? null
        : {
            desired: desired.topics.map((t) => {
              const base = {
                name: t.name,
                standing_column: t.standing_column ?? null,
                standing_rule: t.standing_rule ?? null,
                attempts: t.attempts
              };
              const id = topicIdByLower.get(t.name.toLowerCase());
              return id === undefined ? base : { id, ...base };
            }),
            delete: plan.topics_changes.filter((t) => t.action === "delete").map((t) => t.id!)
          },
    column_order: plan.reorder_needed ? plan.desired_column_order : null
  };
}

/** A column as `gradebook columns release` sees it. */
export interface ReleaseTargetColumn {
  id: number;
  released: boolean;
  instructor_only: boolean;
  score_expression: string | null;
}

/** True for a normal (manual or imported) column, the only kind with per-student release. */
export function isNormalGradebookColumn(column: Pick<ReleaseTargetColumn, "instructor_only" | "score_expression">) {
  return !column.score_expression && !column.instructor_only;
}

/**
 * Which columns `gradebook columns release` must write. A normal column can be partly released
 * (set_gradebook_column_students_released changes only some private cells and leaves the column
 * flag alone), so for normal columns the private cells decide: the column is written when any of its
 * private cells differs from the requested state, even if the column flag already matches.
 * `differingNormalColumnIds` holds the normal columns with at least one such cell. Calculated
 * columns go by the column flag (their cells' flags are set by the recalculation), and a release of
 * a staff-only column always goes through release_instructor_only_gradebook_column.
 */
export function planColumnRelease<T extends ReleaseTargetColumn>(
  targets: readonly T[],
  released: boolean,
  differingNormalColumnIds: ReadonlySet<number>
): { toChange: T[]; unchanged: T[] } {
  const toChange: T[] = [];
  const unchanged: T[] = [];
  for (const c of targets) {
    const write =
      c.released !== released ||
      (released && c.instructor_only) ||
      (isNormalGradebookColumn(c) && differingNormalColumnIds.has(c.id));
    (write ? toChange : unchanged).push(c);
  }
  return { toChange, unchanged };
}

/**
 * Why `columns update --instructor-only` can't make this column staff-only, or null if it can. A
 * column released to anyone must be unreleased first: the whole column (the column flag) or, for a
 * normal column, the students it was released to one at a time (`releasedCellCount`, the private
 * cells with released = true). The database unreleases those anyway (trigger
 * gradebook_column_staff_only_unrelease_cells); this makes the CLI say so before it happens. A
 * calculated column's private `released` is bookkeeping (set from whether a score exists), not
 * what students see, so only its column flag counts.
 */
export function staffOnlySwitchProblem(
  column: { slug: string; released: boolean | null; score_expression: string | null },
  releasedCellCount: number
): string | null {
  if (column.released) {
    return `Column "${column.slug}" is currently released and cannot be marked instructor-only. Unrelease it first.`;
  }
  if (!column.score_expression && releasedCellCount > 0) {
    return (
      `Column "${column.slug}" is released to ${releasedCellCount} student${releasedCellCount === 1 ? "" : "s"} ` +
      `and cannot be marked instructor-only. Unrelease it first ("gradebook columns unrelease").`
    );
  }
  return null;
}
