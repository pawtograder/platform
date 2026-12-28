/**
 * Gradebook CLI command handlers.
 *
 * Exposes full gradebook management over the CLI:
 *   - Gradebook settings, feature flags, and declarative schema export/apply
 *   - Columns (CRUD, ordering, auto-layout, release/unrelease, convert-missing, expression validation)
 *   - Column groups (CRUD, membership, auto-group preview/apply)
 *   - Topics (CRUD, attempt assignment, standing rules, suggest/apply)
 *   - Cell contents (paginated query, streaming NDJSON export with server-side render expressions,
 *     set-based bulk cell updates for single edits and large CSV/JSON imports)
 *   - Recalculation observability & triggering
 *
 * Authorization:
 *   Every command enforces `manage_gradebook` via `assertUserHasClassCapability`
 *   (matching #1010 DB RLS/RPC policies). Toggling course feature flags additionally
 *   requires `assertUserIsClassInstructor`.
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { Database, Json } from "../../_shared/SupabaseTypes.d.ts";
import { createAuthenticatedSupabaseClient, type MCPAuthContext } from "../../_shared/MCPAuth.ts";
import { registerCommand } from "../router.ts";
import { CLICommandError } from "../errors.ts";
import type { CLIResponse, ClassRow } from "../types.ts";
import { getAdminClient } from "../utils/supabase.ts";
import { resolveClass } from "../utils/resolvers.ts";
import { assertUserHasClassCapability, assertUserIsClassInstructor } from "../utils/auth.ts";
import { pageAll } from "../utils/paging.ts";
import { PAGE_SIZE, UUID_IN_BATCH_SIZE } from "../utils/pagingLimits.ts";
import { resolveSelectors } from "../utils/selectors.ts";
import { streamNdjson } from "../utils/ndjson.ts";
import {
  compileRenderExpression,
  compileRenderExpressionWithResult,
  createStudentExpressionEvaluator,
  evaluateScoreExpressionForStudent,
  expressionUsesGradingPolicy,
  extractAndValidateDependencies,
  previewLoadIds,
  normalizeExpression,
  validateRenderExpression,
  type StudentCellForEval
} from "../utils/gradebookExpressions.ts";
import type {
  AssignmentReviewsByRoundRow,
  LineTraceEntry
} from "../../gradebook-column-recalculate/expression/rowEvaluation.ts";
import {
  buildGradebookSchemaRpcPlan,
  computeGradebookSchemaDiff,
  GRADEBOOK_SCHEMA_VERSION,
  parseStrictIsoTimestamp,
  isNormalGradebookColumn,
  planColumnRelease,
  staffOnlySwitchProblem,
  preflightGradebookSchemaPlan,
  rpcPlanHasWork,
  validateGradebookSchema,
  type ColumnScaleV1,
  type CurrentGradebookState,
  type FeatureChangePlan,
  type GradebookSchemaDiffPlan,
  type GradebookSchemaDocument,
  type GradebookSchemaPreflight,
  type GradebookSchemaRpcPlan,
  type GroupCollapsedMode,
  type StandingRule
} from "../utils/gradebookSchema.ts";
import {
  canonicalJsonEqual,
  COLLAPSED_MODES,
  findUnknownPolicySlugs,
  lookupScaleLabel,
  summarizeGradingPolicy,
  validateColumnScale,
  validateGradingPolicy
} from "../utils/gradebookPolicyValidation.ts";
import {
  applyOverrideToCell,
  evaluateExpressionTestCases,
  parseRawCellInput,
  simulateGradebookSchema,
  simulateGradingPolicy,
  type ExpressionTestCaseInput,
  type NormalizedCellOverride,
  type PolicyExpectation,
  type RawCellInput,
  type SimulationScenarioInput
} from "../utils/gradebookSimulation.ts";
import {
  compileGradingPolicy,
  policyGradeToNumericRank,
  type GradebookGradingPolicyV1,
  type GradingPolicyColumn,
  type GradingPolicyStudentValue,
  type GradingPolicyTopic,
  type ModifierState,
  type ProjectionMode
} from "../utils/gradebookPolicySolver.ts";

type AdminClient = SupabaseClient<Database>;
type GradebookRow = Database["public"]["Tables"]["gradebooks"]["Row"];
type GradebookColumnRow = Database["public"]["Tables"]["gradebook_columns"]["Row"];
type GradebookGroupRow = Database["public"]["Tables"]["gradebook_column_groups"]["Row"];
type GradebookTopicRow = Database["public"]["Tables"]["gradebook_topics"]["Row"];

interface GradebookContext {
  supabase: AdminClient;
  classData: ClassRow;
  gradebook: GradebookRow;
}

interface RosterStudent {
  student_id: string;
  user_id: string;
  name: string | null;
  email: string | null;
  sid: number | null;
  class_section_id: number | null;
  class_section: string | null;
  lab_section_id: number | null;
  lab_section: string | null;
  tags: string[];
  disabled: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STUDENT_EXPORT_BATCH_SIZE = 25;
const MAX_SIMULATION_SAMPLES = 50;
const MAX_SIMULATION_COLUMNS = 250;
const MAX_EXPRESSION_CASES = 50;
const MAX_TRACE_EVALUATIONS = 100;
const MAX_BULK_CELL_UPDATES_PER_CALL = 2500;
const RECALC_ENQUEUE_CHUNK_SIZE = 500;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function parseValidatedPolicy(raw: unknown): GradebookGradingPolicyV1 | null {
  if (raw == null) return null;
  const check = validateGradingPolicy(raw);
  return check.valid && check.value ? (check.value as unknown as GradebookGradingPolicyV1) : null;
}

function toPolicyTopics(topics: GradebookTopicRow[]): GradingPolicyTopic[] {
  return topics.map((t) => ({
    id: t.id,
    name: t.name,
    standing_column_id: t.standing_column_id,
    standing_rule: t.standing_rule
  }));
}

function parseOptionalClosesAt(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") {
    throw new CLICommandError("closes_at must be an ISO-8601 timestamp string or null", 400);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseStrictIsoTimestamp(trimmed);
  if (!parsed) {
    throw new CLICommandError(`Invalid closes_at timestamp "${raw}" (expected ISO-8601 string or null)`, 400);
  }
  return parsed.toISOString();
}

function formatPolicyExportFlags(triageFlags: {
  topUnreachable: boolean;
  bonusDependent: boolean;
  capped: boolean;
  bonusMissed: boolean;
  hasMissingClosed: boolean;
  rescueEligible: boolean;
  hasUnmet: boolean;
  needsFollowup: boolean;
  hasIndeterminate: boolean;
}): string[] {
  const flags: string[] = [];
  if (triageFlags.topUnreachable) flags.push("top_unreachable");
  if (triageFlags.bonusDependent) flags.push("bonus_dependent");
  if (triageFlags.capped) flags.push("capped");
  if (triageFlags.bonusMissed) flags.push("bonus_missed");
  if (triageFlags.hasMissingClosed) flags.push("missing_work");
  if (triageFlags.rescueEligible) flags.push("rescue_eligible");
  if (triageFlags.hasUnmet) flags.push("has_unmet");
  if (triageFlags.needsFollowup) flags.push("needs_followup");
  if (triageFlags.hasIndeterminate) flags.push("indeterminate");
  return flags;
}

function readCourseFeature(featuresJson: Json | null | undefined, featureName: string, defaultValue: boolean): boolean {
  if (!Array.isArray(featuresJson)) return defaultValue;
  const entry = featuresJson.find(
    (item) => typeof item === "object" && item !== null && (item as { name?: unknown }).name === featureName
  ) as { enabled?: unknown } | undefined;
  if (!entry || typeof entry.enabled !== "boolean") return defaultValue;
  return entry.enabled;
}

function getGradebookFeatureFlags(classData: ClassRow) {
  return {
    "gradebook-column-groups": readCourseFeature(classData.features, "gradebook-column-groups", true),
    "gradebook-topics": readCourseFeature(classData.features, "gradebook-topics", true),
    "gradebook-what-if": readCourseFeature(classData.features, "gradebook-what-if", false)
  };
}

function requireClassParam(params: Record<string, unknown>): string | number {
  const value = params.class;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  throw new CLICommandError("class is required", 400);
}

/**
 * Shared context loader for every gradebook handler.
 * Enforces `manage_gradebook` capability on the target class before any gradebook data is touched.
 */
async function loadGradebookContext(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<GradebookContext> {
  const classIdentifier = requireClassParam(params);
  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, classIdentifier);
  await assertUserHasClassCapability(ctx.userId, classData.id, "manage_gradebook");

  let gradebook: GradebookRow | null = null;
  if (classData.gradebook_id != null) {
    const { data, error } = await supabase
      .from("gradebooks")
      .select("*")
      .eq("id", classData.gradebook_id)
      .eq("class_id", classData.id)
      .maybeSingle();
    if (error) throw new CLICommandError(`Failed to load gradebook: ${error.message}`, 500);
    gradebook = data;
  } else {
    const { data, error } = await supabase
      .from("gradebooks")
      .select("*")
      .eq("class_id", classData.id)
      .order("id", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (error) throw new CLICommandError(`Failed to load gradebook: ${error.message}`, 500);
    gradebook = data;
  }

  if (!gradebook) {
    throw new CLICommandError(`Class "${classData.name ?? classData.id}" does not have a gradebook`, 404);
  }

  return { supabase, classData, gradebook };
}

async function fetchGradebookColumns(supabase: AdminClient, gradebookId: number): Promise<GradebookColumnRow[]> {
  return pageAll<GradebookColumnRow>(
    () =>
      supabase
        .from("gradebook_columns")
        .select("*")
        .eq("gradebook_id", gradebookId)
        .order("sort_order", { ascending: true, nullsFirst: false })
        .order("id", { ascending: true }),
    "Failed to load gradebook columns"
  );
}

async function fetchGradebookGroups(supabase: AdminClient, gradebookId: number): Promise<GradebookGroupRow[]> {
  return pageAll<GradebookGroupRow>(
    () =>
      supabase
        .from("gradebook_column_groups")
        .select("*")
        .eq("gradebook_id", gradebookId)
        .order("id", { ascending: true }),
    "Failed to load gradebook column groups"
  );
}

async function fetchGradebookTopics(supabase: AdminClient, gradebookId: number): Promise<GradebookTopicRow[]> {
  return pageAll<GradebookTopicRow>(
    () =>
      supabase.from("gradebook_topics").select("*").eq("gradebook_id", gradebookId).order("id", { ascending: true }),
    "Failed to load gradebook topics"
  );
}

async function fetchClassAssignments(
  supabase: AdminClient,
  classId: number
): Promise<Array<{ id: number; slug: string | null; title: string; gradebook_column_id: number | null }>> {
  return pageAll<{ id: number; slug: string | null; title: string; gradebook_column_id: number | null }>(
    () =>
      supabase
        .from("assignments")
        .select("id, slug, title, gradebook_column_id")
        .eq("class_id", classId)
        .order("id", { ascending: true }),
    "Failed to load assignments"
  );
}

function getAssignmentBackedColumnIds(
  assignments: Array<{ gradebook_column_id: number | null }>,
  columns: GradebookColumnRow[]
): Set<number> {
  const ids = new Set<number>();
  for (const a of assignments) {
    if (a.gradebook_column_id != null) ids.add(a.gradebook_column_id);
  }
  for (const c of columns) {
    const deps = c.dependencies as { assignments?: number[] } | null;
    if (deps && Array.isArray(deps.assignments) && deps.assignments.length > 0 && c.slug.startsWith("assignment-")) {
      ids.add(c.id);
    }
  }
  return ids;
}

function resolveSingleColumn(columns: GradebookColumnRow[], identifier: string | number): GradebookColumnRow {
  const raw = String(identifier).trim();
  if (!raw) throw new CLICommandError("Column identifier is required", 400);

  if (/^\d+$/.test(raw)) {
    const id = Number(raw);
    const byId = columns.find((c) => c.id === id);
    if (byId) return byId;
  }

  const bySlug = columns.find((c) => c.slug === raw);
  if (bySlug) return bySlug;

  const byExactName = columns.filter((c) => c.name.toLowerCase() === raw.toLowerCase());
  if (byExactName.length === 1) return byExactName[0]!;
  if (byExactName.length > 1) {
    throw new CLICommandError(
      `Ambiguous column name "${raw}" (matches slugs: ${byExactName.map((c) => c.slug).join(", ")}). Pass a column slug or id.`,
      400
    );
  }

  throw new CLICommandError(`Gradebook column "${raw}" not found`, 404);
}

function resolveSingleGroup(groups: GradebookGroupRow[], identifier: string | number): GradebookGroupRow {
  const raw = String(identifier).trim();
  if (!raw) throw new CLICommandError("Group identifier is required", 400);

  if (/^\d+$/.test(raw)) {
    const id = Number(raw);
    const byId = groups.find((g) => g.id === id);
    if (byId) return byId;
  }

  const byName = groups.find((g) => g.name.toLowerCase() === raw.toLowerCase());
  if (byName) return byName;

  throw new CLICommandError(`Gradebook column group "${raw}" not found`, 404);
}

function resolveSingleTopic(topics: GradebookTopicRow[], identifier: string | number): GradebookTopicRow {
  const raw = String(identifier).trim();
  if (!raw) throw new CLICommandError("Topic identifier is required", 400);

  if (/^\d+$/.test(raw)) {
    const id = Number(raw);
    const byId = topics.find((t) => t.id === id);
    if (byId) return byId;
  }

  const byName = topics.find((t) => t.name.toLowerCase() === raw.toLowerCase());
  if (byName) return byName;

  throw new CLICommandError(`Gradebook topic "${raw}" not found`, 404);
}

function resolveColumnSelectorsOrThrow(
  columns: GradebookColumnRow[],
  selectors: Array<string | number>
): GradebookColumnRow[] {
  if (!selectors || selectors.length === 0) {
    throw new CLICommandError("At least one column selector is required", 400);
  }
  const { resolved, unmatched } = resolveSelectors(
    selectors,
    columns.map((c) => ({ id: c.id, slug: c.slug }))
  );
  if (unmatched.length > 0) {
    // Allow exact case-insensitive name fallback for non-glob unmatched entries
    const matchedIds = new Set(resolved.map((r) => r.id));
    const stillUnmatched: Array<string | number> = [];
    for (const u of unmatched) {
      const s = String(u).trim();
      if (!s.includes("*") && !s.includes("?")) {
        const byName = columns.filter((c) => c.name.toLowerCase() === s.toLowerCase());
        if (byName.length === 1) {
          matchedIds.add(byName[0]!.id);
          continue;
        }
      }
      stillUnmatched.push(u);
    }
    if (stillUnmatched.length > 0) {
      throw new CLICommandError(`Unknown gradebook column selector(s): ${stillUnmatched.join(", ")}`, 404);
    }
    return columns.filter((c) => matchedIds.has(c.id));
  }
  const idSet = new Set(resolved.map((r) => r.id));
  return columns.filter((c) => idSet.has(c.id));
}

async function fetchClassRoster(
  supabase: AdminClient,
  classId: number,
  options: { includeDropped?: boolean; includeSectionsAndTags?: boolean } = {}
): Promise<RosterStudent[]> {
  const roleRows = await pageAll<{
    id: number;
    user_id: string;
    private_profile_id: string;
    class_section_id: number | null;
    lab_section_id: number | null;
    disabled: boolean;
  }>(() => {
    let q = supabase
      .from("user_roles")
      .select("id, user_id, private_profile_id, class_section_id, lab_section_id, disabled")
      .eq("class_id", classId)
      .eq("role", "student");
    if (!options.includeDropped) {
      q = q.eq("disabled", false);
    }
    return q.order("private_profile_id", { ascending: true }).order("id", { ascending: true });
  }, "Failed to load class roster");

  // Deduplicate by private_profile_id (keeping first row per student)
  const dedupedRoles = new Map<string, (typeof roleRows)[number]>();
  for (const r of roleRows) {
    if (!dedupedRoles.has(r.private_profile_id)) {
      dedupedRoles.set(r.private_profile_id, r);
    }
  }
  const uniqueRoles = Array.from(dedupedRoles.values());

  const userIds = [...new Set(uniqueRoles.map((r) => r.user_id))];
  const profileIds = [...new Set(uniqueRoles.map((r) => r.private_profile_id))];

  const userMap = new Map<string, { email: string | null; name: string | null; sis_user_id: number | null }>();
  for (const batch of chunkArray(userIds, UUID_IN_BATCH_SIZE)) {
    const { data, error } = await supabase
      .from("users")
      .select("user_id, email, name, sis_user_id")
      .in("user_id", batch);
    if (error) throw new CLICommandError(`Failed to load student users: ${error.message}`, 500);
    for (const u of data ?? []) {
      userMap.set(u.user_id, { email: u.email, name: u.name, sis_user_id: u.sis_user_id });
    }
  }

  const profileNameMap = new Map<string, string | null>();
  for (const batch of chunkArray(profileIds, UUID_IN_BATCH_SIZE)) {
    const { data, error } = await supabase.from("profiles").select("id, name").eq("class_id", classId).in("id", batch);
    if (error) throw new CLICommandError(`Failed to load student profiles: ${error.message}`, 500);
    for (const p of data ?? []) {
      profileNameMap.set(p.id, p.name);
    }
  }

  const classSectionNames = new Map<number, string>();
  const labSectionNames = new Map<number, string>();
  const tagsByProfile = new Map<string, string[]>();

  if (options.includeSectionsAndTags) {
    const [classSections, labSections, tagRows] = await Promise.all([
      pageAll<{ id: number; name: string }>(
        () =>
          supabase.from("class_sections").select("id, name").eq("class_id", classId).order("id", { ascending: true }),
        "Failed to load class sections"
      ),
      pageAll<{ id: number; name: string }>(
        () => supabase.from("lab_sections").select("id, name").eq("class_id", classId).order("id", { ascending: true }),
        "Failed to load lab sections"
      ),
      pageAll<{ id: string; profile_id: string; name: string }>(
        () =>
          supabase.from("tags").select("id, profile_id, name").eq("class_id", classId).order("id", { ascending: true }),
        "Failed to load student tags"
      )
    ]);
    for (const s of classSections) classSectionNames.set(s.id, s.name);
    for (const s of labSections) labSectionNames.set(s.id, s.name);
    for (const t of tagRows) {
      const list = tagsByProfile.get(t.profile_id) ?? [];
      list.push(t.name);
      tagsByProfile.set(t.profile_id, list);
    }
  }

  return uniqueRoles.map((r) => {
    const u = userMap.get(r.user_id);
    return {
      student_id: r.private_profile_id,
      user_id: r.user_id,
      name: profileNameMap.get(r.private_profile_id) ?? u?.name ?? null,
      email: u?.email ?? null,
      sid: u?.sis_user_id ?? null,
      class_section_id: r.class_section_id,
      class_section: r.class_section_id != null ? (classSectionNames.get(r.class_section_id) ?? null) : null,
      lab_section_id: r.lab_section_id,
      lab_section: r.lab_section_id != null ? (labSectionNames.get(r.lab_section_id) ?? null) : null,
      tags: tagsByProfile.get(r.private_profile_id) ?? [],
      disabled: r.disabled
    };
  });
}

function matchStudentIdentifiers(
  roster: RosterStudent[],
  identifiers: string[]
): { matched: RosterStudent[]; unmatched: string[] } {
  const byId = new Map(roster.map((s) => [s.student_id.toLowerCase(), s]));
  const byEmail = new Map<string, RosterStudent>();
  const bySid = new Map<string, RosterStudent>();
  for (const s of roster) {
    if (s.email) byEmail.set(s.email.toLowerCase(), s);
    if (s.sid != null) bySid.set(String(s.sid), s);
  }

  const matchedMap = new Map<string, RosterStudent>();
  const unmatched: string[] = [];
  const ambiguous: string[] = [];

  for (const raw of identifiers) {
    const val = raw.trim();
    if (!val) continue;
    const lower = val.toLowerCase();
    let hit = (UUID_RE.test(val) ? byId.get(lower) : undefined) ?? byEmail.get(lower) ?? bySid.get(val) ?? undefined;
    if (!hit) {
      // A name is only a convenience: when two students share it, picking one would write
      // to whichever roster row happens to come first.
      const byName = roster.filter((s) => s.name?.toLowerCase() === lower);
      if (byName.length > 1) {
        const who = byName.map((s) => s.email ?? s.sid ?? s.student_id).join(", ");
        ambiguous.push(`"${val}" matches ${byName.length} students (${who})`);
        continue;
      }
      hit = byName[0];
    }
    if (hit) {
      matchedMap.set(hit.student_id, hit);
    } else {
      unmatched.push(raw);
    }
  }
  if (ambiguous.length > 0) {
    throw new CLICommandError(
      `Ambiguous student name(s): ${ambiguous.join("; ")}. Identify the student by email, SID, or private profile UUID.`,
      400
    );
  }
  return { matched: Array.from(matchedMap.values()), unmatched };
}

function formatColumnSummary(
  col: GradebookColumnRow,
  groupById: Map<number, GradebookGroupRow>,
  topicById: Map<number, GradebookTopicRow>,
  standingTopicByColId: Map<number, GradebookTopicRow>,
  assignmentBackedIds: Set<number>
) {
  const group = col.group_id != null ? groupById.get(col.group_id) : null;
  const topic = col.topic_id != null ? topicById.get(col.topic_id) : null;
  const standingFor = standingTopicByColId.get(col.id) ?? null;
  const isAssignment = assignmentBackedIds.has(col.id);
  return {
    id: col.id,
    slug: col.slug,
    name: col.name,
    description: col.description,
    max_score: col.max_score,
    sort_order: col.sort_order,
    kind: isAssignment ? "assignment" : col.score_expression ? "calculated" : "manual",
    assignment_backed: isAssignment,
    score_expression: col.score_expression,
    render_expression: col.render_expression,
    dependencies: col.dependencies,
    released: col.released,
    instructor_only: col.instructor_only,
    show_max_score: col.show_max_score,
    show_calculated_ranges: col.show_calculated_ranges,
    scale: col.scale,
    optional_for_completeness: col.optional_for_completeness,
    pin_order: col.pin_order,
    is_locked: col.is_locked,
    closes_at: col.closes_at,
    group_id: col.group_id,
    group_name: group?.name ?? null,
    topic_id: col.topic_id,
    topic_name: topic?.name ?? null,
    attempt_number: col.attempt_number,
    standing_for_topic_id: standingFor?.id ?? null,
    standing_for_topic_name: standingFor?.name ?? null,
    standing_rule: standingFor?.standing_rule ?? null
  };
}

async function buildCurrentGradebookState(
  supabase: AdminClient,
  classData: ClassRow,
  gradebook: GradebookRow
): Promise<{
  state: CurrentGradebookState;
  columns: GradebookColumnRow[];
  groups: GradebookGroupRow[];
  topics: GradebookTopicRow[];
  assignments: Array<{ id: number; slug: string | null; title: string; gradebook_column_id: number | null }>;
  assignmentBackedIds: Set<number>;
}> {
  const [columns, groups, topics, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);

  const assignmentBackedIds = getAssignmentBackedColumnIds(assignments, columns);
  const colById = new Map(columns.map((c) => [c.id, c]));
  const finalColSlug =
    gradebook.final_grade_column != null ? (colById.get(gradebook.final_grade_column)?.slug ?? null) : null;

  const features = getGradebookFeatureFlags(classData);

  const state: CurrentGradebookState = {
    gradebook: {
      name: gradebook.name,
      description: gradebook.description,
      expression_prefix: gradebook.expression_prefix,
      final_grade_column_slug: finalColSlug,
      grading_policy: (gradebook.grading_policy as Record<string, unknown> | null) ?? null
    },
    features: {
      "gradebook-column-groups": features["gradebook-column-groups"],
      "gradebook-topics": features["gradebook-topics"]
    },
    columns: columns.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      description: c.description,
      max_score: c.max_score,
      score_expression: c.score_expression,
      render_expression: c.render_expression,
      released: c.released,
      instructor_only: c.instructor_only,
      show_max_score: c.show_max_score,
      show_calculated_ranges: c.show_calculated_ranges,
      scale: (c.scale as ColumnScaleV1 | null) ?? null,
      optional_for_completeness: c.optional_for_completeness,
      pin_order: c.pin_order,
      is_locked: c.is_locked,
      closes_at: c.closes_at,
      sort_order: c.sort_order,
      group_id: c.group_id,
      topic_id: c.topic_id,
      attempt_number: c.attempt_number,
      assignment_backed: assignmentBackedIds.has(c.id),
      dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null
    })),
    groups: groups.map((g) => ({
      id: g.id,
      name: g.name,
      column_slugs: columns.filter((c) => c.group_id === g.id).map((c) => c.slug),
      summary_column_slug: g.summary_column_id != null ? (colById.get(g.summary_column_id)?.slug ?? null) : null,
      collapsed_mode: (g.collapsed_mode as GroupCollapsedMode) ?? "auto"
    })),
    topics: topics.map((t) => ({
      id: t.id,
      name: t.name,
      standing_column_slug: t.standing_column_id != null ? (colById.get(t.standing_column_id)?.slug ?? null) : null,
      standing_rule: (t.standing_rule as StandingRule) ?? null,
      attempts: columns
        .filter((c) => c.topic_id === t.id && c.attempt_number != null)
        .sort((a, b) => (a.attempt_number ?? 0) - (b.attempt_number ?? 0))
        .map((c) => ({ column: c.slug, attempt_number: c.attempt_number! }))
    })),
    assignments: assignments.map((a) => ({ id: a.id, slug: a.slug }))
  };

  return { state, columns, groups, topics, assignments, assignmentBackedIds };
}

// ---------------------------------------------------------------------------
// 1. Gradebook overview, settings, features, roster
// ---------------------------------------------------------------------------

async function handleGradebookInfo(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);

  const [columns, groups, topics, recalcRes, studentCountRes] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id),
    supabase.rpc("cli_gradebook_recalc_status", {
      p_class_id: classData.id,
      p_gradebook_id: gradebook.id
    }),
    supabase
      .from("user_roles")
      .select("id", { count: "exact", head: true })
      .eq("class_id", classData.id)
      .eq("role", "student")
      .eq("disabled", false)
  ]);

  if (recalcRes.error) {
    throw new CLICommandError(`Failed to load recalculation status: ${recalcRes.error.message}`, 500);
  }
  if (studentCountRes.error) {
    throw new CLICommandError(`Failed to count students: ${studentCountRes.error.message}`, 500);
  }

  const finalCol =
    gradebook.final_grade_column != null ? (columns.find((c) => c.id === gradebook.final_grade_column) ?? null) : null;

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook: {
        id: gradebook.id,
        name: gradebook.name,
        description: gradebook.description,
        expression_prefix: gradebook.expression_prefix,
        final_grade_column_id: gradebook.final_grade_column,
        final_grade_column_slug: finalCol?.slug ?? null,
        final_grade_column_name: finalCol?.name ?? null,
        has_grading_policy: gradebook.grading_policy != null,
        grading_policy_summary: summarizeGradingPolicy(gradebook.grading_policy)
      },
      features: getGradebookFeatureFlags(classData),
      counts: {
        columns: columns.length,
        calculated_columns: columns.filter((c) => c.score_expression !== null).length,
        manual_columns: columns.filter((c) => c.score_expression === null).length,
        released_columns: columns.filter((c) => c.released).length,
        instructor_only_columns: columns.filter((c) => c.instructor_only).length,
        scaled_columns: columns.filter((c) => c.scale !== null).length,
        locked_columns: columns.filter((c) => c.is_locked).length,
        pinned_columns: columns.filter((c) => c.pin_order !== null).length,
        optional_columns: columns.filter((c) => c.optional_for_completeness).length,
        groups: groups.length,
        topics: topics.length,
        active_students: studentCountRes.count ?? 0
      },
      recalculation: recalcRes.data
    }
  };
}

async function handleGradebookUpdate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);

  const updates: Partial<Database["public"]["Tables"]["gradebooks"]["Update"]> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};

  if (typeof params.name === "string") {
    const trimmed = params.name.trim();
    if (!trimmed) throw new CLICommandError("Gradebook name cannot be blank", 400);
    if (trimmed !== gradebook.name) {
      updates.name = trimmed;
      changes.name = { from: gradebook.name, to: trimmed };
    }
  }

  if ("description" in params) {
    const desc = params.description === null ? null : String(params.description);
    if (desc !== gradebook.description) {
      updates.description = desc;
      changes.description = { from: gradebook.description, to: desc };
    }
  }

  if ("expression_prefix" in params) {
    const prefix = normalizeExpression(params.expression_prefix as string | null);
    if (prefix !== normalizeExpression(gradebook.expression_prefix)) {
      if (prefix !== null) {
        const check = validateRenderExpression("0", prefix);
        if (!check.valid) {
          throw new CLICommandError(`Invalid expression_prefix syntax: ${check.error}`, 400);
        }
      }
      updates.expression_prefix = prefix;
      changes.expression_prefix = { from: gradebook.expression_prefix, to: prefix };
    }
  }

  if (params.clear_final_grade_column === true) {
    if (gradebook.final_grade_column !== null) {
      updates.final_grade_column = null;
      changes.final_grade_column = { from: gradebook.final_grade_column, to: null };
    }
  } else if (params.final_grade_column !== undefined && params.final_grade_column !== null) {
    const columns = await fetchGradebookColumns(supabase, gradebook.id);
    const target = resolveSingleColumn(columns, params.final_grade_column as string | number);
    if (target.id !== gradebook.final_grade_column) {
      updates.final_grade_column = target.id;
      changes.final_grade_column = { from: gradebook.final_grade_column, to: target.id };
    }
  }

  if (Object.keys(updates).length === 0) {
    return { success: true, data: { dry_run: dryRun, updated: false, changes: {}, gradebook } };
  }

  if ("expression_prefix" in updates) {
    // Every score expression is evaluated as prefix + expression, and recalculation fetches only the
    // dependencies stored on each column. A prefix change therefore goes through the schema planner:
    // it re-validates every expression under the new prefix and refreshes stored dependencies, and
    // the RPC writes those and the prefix in one transaction, guarded by the structural fingerprint.
    const finalSlug = (state: CurrentGradebookState) => {
      if (!("final_grade_column" in updates)) return state.gradebook.final_grade_column_slug;
      if (updates.final_grade_column === null) return null;
      const col = state.columns.find((c) => c.id === updates.final_grade_column);
      if (!col) throw new CLICommandError("final_grade_column no longer exists; re-run the command", 409);
      return col.slug;
    };
    const planning = await planGradebookSchemaApply(
      supabase,
      classData.id,
      gradebook.id,
      (state) => {
        const doc = schemaDocumentFromState(state);
        doc.gradebook = {
          ...doc.gradebook,
          ...("name" in updates ? { name: updates.name as string } : {}),
          ...("description" in updates ? { description: updates.description ?? null } : {}),
          expression_prefix: updates.expression_prefix ?? null,
          final_grade_column: finalSlug(state)
        };
        return doc;
      },
      false
    );
    const dependencyRefresh = planning.preflight.dependency_refresh;
    if (dryRun) {
      return {
        success: true,
        data: {
          dry_run: true,
          updated: false,
          changes,
          dependency_refresh: dependencyRefresh,
          warnings: planning.diff.warnings
        }
      };
    }
    await runSchemaApplyRpc(supabase, classData.id, planning.rpcPlan, planning.fingerprint, "updating the gradebook");
    const { data: refreshed, error: refreshError } = await supabase
      .from("gradebooks")
      .select("*")
      .eq("id", gradebook.id)
      .single();
    if (refreshError)
      throw new CLICommandError(`Gradebook updated, but re-reading it failed: ${refreshError.message}`, 500);
    return {
      success: true,
      data: {
        dry_run: false,
        updated: true,
        changes,
        dependency_refresh: dependencyRefresh,
        warnings: planning.diff.warnings,
        gradebook: refreshed
      }
    };
  }

  if (dryRun) {
    return { success: true, data: { dry_run: true, updated: false, changes } };
  }

  const { data: updated, error } = await supabase
    .from("gradebooks")
    .update(updates)
    .eq("id", gradebook.id)
    .eq("class_id", classData.id)
    .select("*")
    .single();
  if (error) throw new CLICommandError(`Failed to update gradebook: ${error.message}`, 500);

  return { success: true, data: { dry_run: false, updated: true, changes, gradebook: updated } };
}

async function handleGradebookFeaturesSet(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  // Toggling course feature flags is instructor-only (matches Feature flags page & gradebook_enable_column_groups)
  await assertUserIsClassInstructor(supabase, ctx.userId, classData.id);

  const feature = String(params.feature ?? "").trim();
  if (feature !== "gradebook-column-groups" && feature !== "gradebook-topics" && feature !== "gradebook-what-if") {
    throw new CLICommandError(
      `Unsupported gradebook feature "${feature}". Valid values: gradebook-column-groups, gradebook-topics, gradebook-what-if`,
      400
    );
  }
  if (typeof params.enabled !== "boolean") {
    throw new CLICommandError("enabled (boolean) is required", 400);
  }
  const enabled = params.enabled;
  const dryRun = Boolean(params.dry_run);
  const currentFlags = getGradebookFeatureFlags(classData);
  const currentEnabled = currentFlags[feature];

  if (dryRun) {
    let autoGroupPreview: unknown = null;
    if (feature === "gradebook-column-groups" && enabled && !currentEnabled) {
      const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
      const { data, error } = await userClient.rpc("gradebook_columns_auto_group_preview", {
        p_gradebook_id: gradebook.id
      });
      if (error) throw new CLICommandError(`Failed to preview auto-group plan: ${error.message}`, 500);
      autoGroupPreview = data;
    }
    return {
      success: true,
      data: {
        dry_run: true,
        feature,
        from: currentEnabled,
        to: enabled,
        auto_group_preview: autoGroupPreview
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  let groupsCreated = 0;

  if (feature === "gradebook-column-groups" && enabled) {
    const { data, error } = await userClient.rpc("gradebook_enable_column_groups", { p_class_id: classData.id });
    if (error) throw new CLICommandError(`Failed to enable column groups: ${error.message}`, 500);
    groupsCreated = Number(data ?? 0);
  } else {
    const { error } = await userClient.rpc("merge_class_feature", {
      p_class_id: classData.id,
      p_name: feature,
      p_enabled: enabled
    });
    if (error) throw new CLICommandError(`Failed to update course feature: ${error.message}`, 500);
  }

  return {
    success: true,
    data: {
      dry_run: false,
      feature,
      from: currentEnabled,
      to: enabled,
      groups_created: groupsCreated
    }
  };
}

async function handleGradebookRoster(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const includeDropped = Boolean(params.include_dropped);
  const [roster, columns] = await Promise.all([
    fetchClassRoster(supabase, classData.id, { includeDropped, includeSectionsAndTags: false }),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook_id: gradebook.id,
      columns: columns.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        max_score: c.max_score,
        is_calculated: c.score_expression !== null
      })),
      students: roster.map((s) => ({
        student_id: s.student_id,
        name: s.name,
        email: s.email,
        sid: s.sid,
        disabled: s.disabled
      }))
    }
  };
}

// ---------------------------------------------------------------------------
// 2. Streaming Gradebook Export (NDJSON, bounded-memory student batches)
// ---------------------------------------------------------------------------

async function handleGradebookExportStream(
  ctx: MCPAuthContext,
  params: Record<string, unknown>,
  _request: Request
): Promise<Response> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);

  const view = params.view === "public" ? "public" : "private";
  const isPrivate = view === "private";
  const includeDropped = Boolean(params.include_dropped);
  const includeMetadata = Boolean(params.include_metadata);
  const renderExpressions = Boolean(params.render_expressions);
  const includePolicyRequested = Boolean(params.include_policy);
  const parsedPolicy = parseValidatedPolicy(gradebook.grading_policy);
  const includePolicy = includePolicyRequested && parsedPolicy !== null;
  const columnSelectors = Array.isArray(params.columns) ? (params.columns as Array<string | number>) : undefined;
  const groupFilter = typeof params.group === "string" && params.group.trim() ? params.group.trim() : null;
  const topicFilter = typeof params.topic === "string" && params.topic.trim() ? params.topic.trim() : null;
  const studentFilters = Array.isArray(params.students)
    ? (params.students as string[])
    : typeof params.student === "string" && params.student.trim()
      ? [params.student.trim()]
      : undefined;
  const sectionFilter = typeof params.section === "string" && params.section.trim() ? params.section.trim() : null;

  const [allColumns, groups, topics] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id)
  ]);

  let selectedColumns = allColumns;
  const warnings: string[] = [];

  if (groupFilter) {
    const group = resolveSingleGroup(groups, groupFilter);
    selectedColumns = selectedColumns.filter((c) => c.group_id === group.id);
  }
  if (topicFilter) {
    const topic = resolveSingleTopic(topics, topicFilter);
    selectedColumns = selectedColumns.filter((c) => c.topic_id === topic.id || c.id === topic.standing_column_id);
  }
  if (columnSelectors && columnSelectors.length > 0) {
    const { resolved, unmatched } = resolveSelectors(
      columnSelectors,
      selectedColumns.map((c) => ({ id: c.id, slug: c.slug }))
    );
    if (unmatched.length > 0) {
      warnings.push(`Unmatched column selector(s): ${unmatched.join(", ")}`);
    }
    const idSet = new Set(resolved.map((r) => r.id));
    selectedColumns = selectedColumns.filter((c) => idSet.has(c.id));
  }

  let roster = await fetchClassRoster(supabase, classData.id, {
    includeDropped,
    includeSectionsAndTags: true
  });

  if (sectionFilter) {
    const lower = sectionFilter.toLowerCase();
    roster = roster.filter(
      (s) =>
        s.class_section?.toLowerCase() === lower ||
        s.lab_section?.toLowerCase() === lower ||
        String(s.class_section_id ?? "") === sectionFilter ||
        String(s.lab_section_id ?? "") === sectionFilter
    );
  }

  if (studentFilters && studentFilters.length > 0) {
    const { matched, unmatched } = matchStudentIdentifiers(roster, studentFilters);
    if (unmatched.length > 0) {
      warnings.push(`Unmatched student selector(s): ${unmatched.join(", ")}`);
    }
    roster = matched;
  }

  // Compile renderers ONCE per column before streaming student batches.
  const renderers = new Map<
    number,
    (cell: {
      score: number | null;
      score_override: number | null;
      is_missing: boolean;
      max_score: number | null;
    }) => string
  >();
  if (renderExpressions) {
    for (const col of selectedColumns) {
      if (col.render_expression) {
        renderers.set(
          col.id,
          compileRenderExpression(col.render_expression, gradebook.expression_prefix, parsedPolicy)
        );
      }
    }
  }

  const policyTopics = includePolicy ? toPolicyTopics(topics) : [];
  const compiledPolicy =
    includePolicy && parsedPolicy
      ? compileGradingPolicy(
          parsedPolicy,
          allColumns.map((c) => ({
            id: c.id,
            slug: c.slug,
            name: c.name,
            max_score: c.max_score,
            is_locked: c.is_locked,
            closes_at: c.closes_at,
            optional_for_completeness: c.optional_for_completeness,
            topic_id: c.topic_id,
            attempt_number: c.attempt_number,
            scale: c.scale,
            unavailable: !isPrivate && Boolean(c.instructor_only) && !Boolean(c.released)
          })),
          undefined,
          policyTopics
        )
      : null;
  const exportNow = new Date();
  if (includePolicyRequested && !parsedPolicy) {
    warnings.push("Grading policy summary requested, but this gradebook has no valid grading policy configured.");
  }

  const selectedColIds = new Set(selectedColumns.map((c) => c.id));
  const allColById = new Map(allColumns.map((c) => [c.id, c]));
  // Filter by column id in SQL only when selecting a narrow subset (< 40% of columns and <= 50 ids)
  // AND not evaluating the grading policy (which may reference columns outside the selected export subset).
  const pushColumnFilterToSql =
    !compiledPolicy &&
    selectedColumns.length > 0 &&
    selectedColumns.length <= 50 &&
    selectedColumns.length < allColumns.length * 0.4;
  const sqlColIds = pushColumnFilterToSql ? selectedColumns.map((c) => c.id) : null;

  return streamNdjson(async (writer) => {
    await writer.write({
      kind: "metadata",
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook: { id: gradebook.id, name: gradebook.name },
      view,
      render_expressions: renderExpressions,
      include_metadata: includeMetadata,
      include_policy: Boolean(compiledPolicy),
      columns: selectedColumns.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        max_score: c.max_score,
        sort_order: c.sort_order,
        released: c.released,
        instructor_only: c.instructor_only,
        has_render_expression: Boolean(c.render_expression),
        has_scale: c.scale != null,
        is_locked: c.is_locked,
        closes_at: c.closes_at,
        pin_order: c.pin_order,
        optional_for_completeness: c.optional_for_completeness
      })),
      total_students: roster.length
    });

    for (const message of warnings) {
      await writer.write({ kind: "warning", message });
    }

    let exportedStudents = 0;
    let exportedCells = 0;

    if ((selectedColumns.length > 0 || compiledPolicy) && roster.length > 0) {
      for (const studentBatch of chunkArray(roster, STUDENT_EXPORT_BATCH_SIZE)) {
        const studentIds = studentBatch.map((s) => s.student_id);

        // Keyset paginate within this student batch so large column counts never hit max_rows=1000.
        const cellsByStudent = new Map<string, Map<string, unknown>>();
        const policyValuesByStudent = new Map<string, Record<string, GradingPolicyStudentValue>>();
        let cellCursor = 0;
        while (true) {
          let query = supabase
            .from("gradebook_column_students")
            .select(
              "id, gradebook_column_id, student_id, score, score_override, score_override_note, is_missing, is_excused, is_droppable, released, is_recalculating, incomplete_values"
            )
            .eq("class_id", classData.id)
            .eq("is_private", isPrivate)
            .in("student_id", studentIds)
            .gt("id", cellCursor)
            .order("id", { ascending: true })
            .limit(PAGE_SIZE);

          if (sqlColIds) {
            query = query.in("gradebook_column_id", sqlColIds);
          }

          const { data: rows, error } = await query;
          if (error) throw new CLICommandError(`Failed to stream gradebook cells: ${error.message}`, 500);
          if (!rows || rows.length === 0) break;

          for (const row of rows) {
            const col = allColById.get(row.gradebook_column_id);
            if (!col) continue;
            const effectiveScore = row.score_override ?? row.score;
            if (compiledPolicy) {
              let pvals = policyValuesByStudent.get(row.student_id);
              if (!pvals) {
                pvals = {};
                policyValuesByStudent.set(row.student_id, pvals);
              }
              pvals[col.slug] = {
                score: effectiveScore,
                score_override: row.score_override,
                is_missing: row.is_missing,
                is_excused: row.is_excused
              };
            }
            if (!selectedColIds.has(row.gradebook_column_id)) continue;
            let studentMap = cellsByStudent.get(row.student_id);
            if (!studentMap) {
              studentMap = new Map();
              cellsByStudent.set(row.student_id, studentMap);
            }

            const renderer = renderers.get(col.id);
            let rendered: string | undefined;
            if (renderExpressions) {
              if (renderer) {
                rendered = renderer({
                  score: row.score,
                  score_override: row.score_override,
                  is_missing: row.is_missing,
                  max_score: col.max_score
                });
              } else if (col.scale != null) {
                const label = lookupScaleLabel(col.scale, effectiveScore);
                if (label !== null) rendered = label;
              }
            }

            if (includeMetadata) {
              studentMap.set(col.slug, {
                score: row.score,
                score_override: row.score_override,
                effective_score: effectiveScore,
                ...(rendered !== undefined ? { rendered } : {}),
                is_missing: row.is_missing,
                is_excused: row.is_excused,
                is_droppable: row.is_droppable,
                released: row.released,
                is_recalculating: row.is_recalculating,
                score_override_note: row.score_override_note,
                incomplete_values: row.incomplete_values
              });
            } else {
              studentMap.set(col.slug, rendered !== undefined ? rendered : effectiveScore);
            }
            exportedCells += 1;
          }

          if (rows.length < PAGE_SIZE) break;
          cellCursor = rows[rows.length - 1]!.id;
        }

        for (const student of studentBatch) {
          const cellObj: Record<string, unknown> = {};
          const map = cellsByStudent.get(student.student_id);
          if (map) {
            for (const [slug, val] of map.entries()) {
              cellObj[slug] = val;
            }
          }
          let policyObj:
            | { earned: string; highest_reachable: string; without_bonuses: string; flags: string[] }
            | undefined;
          if (compiledPolicy) {
            const ev = compiledPolicy(policyValuesByStudent.get(student.student_id) ?? {}, {
              now: exportNow,
              topics: policyTopics
            });
            policyObj = {
              earned: ev.earnedGrade,
              highest_reachable: ev.headlineGrade,
              without_bonuses: ev.baseHeadlineGrade,
              flags: formatPolicyExportFlags(ev.triageFlags)
            };
          }
          await writer.write({
            kind: "student_row",
            student: {
              student_id: student.student_id,
              name: student.name,
              email: student.email,
              sid: student.sid,
              class_section: student.class_section,
              lab_section: student.lab_section,
              tags: student.tags,
              disabled: student.disabled
            },
            cells: cellObj,
            ...(policyObj ? { policy: policyObj } : {})
          });
          exportedStudents += 1;
        }
      }
    }

    await writer.write({
      kind: "end",
      counts: {
        students: exportedStudents,
        columns: selectedColumns.length,
        cells: exportedCells
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 3. Declarative Schema Export / Apply
// ---------------------------------------------------------------------------

async function handleGradebookSchemaExport(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const { state } = await buildCurrentGradebookState(supabase, classData, gradebook);

  const schema = schemaDocumentFromState(state);

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      schema
    }
  };
}

interface SchemaApplyPlanning {
  fingerprint: string;
  /** The gradebook feature flags as the planner read them (after the fingerprint). */
  features: Record<string, boolean>;
  diff: GradebookSchemaDiffPlan;
  preflight: GradebookSchemaPreflight;
  rpcPlan: GradebookSchemaRpcPlan;
}

/**
 * Plan a schema apply from live state: diff, desired-state preflight, and the RPC plan.
 * The fingerprint is read before the state, so a change that lands after it makes the RPC's
 * fingerprint check fail (PT409) instead of applying a plan computed from stale state.
 */
async function planGradebookSchemaApply(
  supabase: AdminClient,
  classId: number,
  gradebookId: number,
  desiredOrBuilder: GradebookSchemaDocument | ((state: CurrentGradebookState) => GradebookSchemaDocument),
  prune: boolean
): Promise<SchemaApplyPlanning> {
  const { data: fingerprint, error: fpError } = await supabase.rpc("cli_gradebook_schema_fingerprint", {
    p_class_id: classId,
    p_gradebook_id: gradebookId
  });
  if (fpError || typeof fingerprint !== "string") {
    throw new CLICommandError(`Failed to read gradebook state: ${fpError?.message ?? "no fingerprint returned"}`, 500);
  }
  const liveClass = await resolveClass(supabase, classId);
  const { data: liveGradebook, error: gbError } = await supabase
    .from("gradebooks")
    .select("*")
    .eq("id", gradebookId)
    .eq("class_id", classId)
    .single();
  if (gbError) throw new CLICommandError(`Failed to load gradebook: ${gbError.message}`, 500);

  const { state } = await buildCurrentGradebookState(supabase, liveClass, liveGradebook);
  // A builder derives the desired document from this same post-fingerprint state, so a document
  // built from an earlier read can never revert a change that landed in between.
  const desired = typeof desiredOrBuilder === "function" ? desiredOrBuilder(state) : desiredOrBuilder;
  const diff = computeGradebookSchemaDiff(state, desired, { prune });
  const preflight = preflightGradebookSchemaPlan(state, desired, diff, {
    extractDependencies: extractAndValidateDependencies,
    validateRenderExpression
  });
  diff.warnings.push(...preflight.warnings);
  if (preflight.errors.length > 0) {
    throw new CLICommandError(`Schema validation failed:\n  - ${preflight.errors.join("\n  - ")}`, 400);
  }
  return {
    fingerprint,
    features: { ...state.features },
    diff,
    preflight,
    rpcPlan: buildGradebookSchemaRpcPlan(state, desired, diff, preflight, gradebookId)
  };
}

/** The schema document that describes `state` exactly (what `gradebook schema export` prints). */
function schemaDocumentFromState(state: CurrentGradebookState): GradebookSchemaDocument {
  return {
    schema_version: GRADEBOOK_SCHEMA_VERSION,
    gradebook: {
      name: state.gradebook.name,
      description: state.gradebook.description,
      expression_prefix: state.gradebook.expression_prefix,
      final_grade_column: state.gradebook.final_grade_column_slug,
      grading_policy: state.gradebook.grading_policy ?? null
    },
    features: {
      "gradebook-column-groups": state.features["gradebook-column-groups"],
      "gradebook-topics": state.features["gradebook-topics"]
    },
    columns: state.columns.map((c) => ({
      slug: c.slug,
      name: c.name,
      description: c.description,
      max_score: c.max_score,
      score_expression: c.score_expression,
      render_expression: c.render_expression,
      released: c.released,
      instructor_only: c.instructor_only,
      show_max_score: c.show_max_score,
      show_calculated_ranges: c.show_calculated_ranges,
      scale: c.scale ?? null,
      optional_for_completeness: c.optional_for_completeness ?? false,
      pin_order: c.pin_order ?? null,
      is_locked: c.is_locked ?? false,
      closes_at: c.closes_at ?? null,
      ...(c.assignment_backed ? { assignment_backed: true } : {})
    })),
    groups: state.groups.map((g) => ({
      name: g.name,
      columns: g.column_slugs,
      summary_column: g.summary_column_slug ?? null,
      collapsed_mode: g.collapsed_mode ?? "auto"
    })),
    topics: state.topics.map((t) => ({
      name: t.name,
      standing_column: t.standing_column_slug,
      standing_rule: t.standing_rule,
      attempts: t.attempts
    }))
  };
}

/** Run an RPC plan through cli_gradebook_schema_apply, mapping a stale fingerprint to 409. */
async function runSchemaApplyRpc(
  supabase: AdminClient,
  classId: number,
  plan: GradebookSchemaRpcPlan,
  fingerprint: string,
  what: string
): Promise<Json> {
  const { data, error } = await supabase.rpc("cli_gradebook_schema_apply", {
    p_class_id: classId,
    p_plan: plan as unknown as Json,
    p_expected_fingerprint: fingerprint,
    p_dry_run: false
  });
  if (error) {
    if (error.code === "PT409") {
      throw new CLICommandError(`The gradebook changed while ${what}; nothing was written. Re-run the command.`, 409);
    }
    throw new CLICommandError(
      `Failed while ${what}; nothing was written: ${error.message}`,
      error.code === "22023" || error.code === "23505" ? 400 : 500
    );
  }
  return data;
}

/**
 * Confirms that what the planner read was one consistent state, for results that write nothing (a
 * dry run, or "already matches"). The planner reads the fingerprint, then the gradebook, then the
 * flags; a concurrent change between those reads can combine values that never coexisted. This
 * runs the apply RPC's own checks (fingerprint, then the flags on the locked class row) on an
 * empty plan, without writing.
 */
async function assertSchemaPlanBasisCurrent(
  supabase: AdminClient,
  classId: number,
  gradebookId: number,
  planning: { fingerprint: string; features: Record<string, boolean> }
): Promise<void> {
  const { error } = await supabase.rpc("cli_gradebook_schema_apply", {
    p_class_id: classId,
    p_plan: { gradebook_id: gradebookId, expected_features: planning.features } as unknown as Json,
    p_expected_fingerprint: planning.fingerprint,
    p_dry_run: true
  });
  if (error) {
    if (error.code === "PT409") {
      throw new CLICommandError(
        "The gradebook changed while the schema plan was being computed. Re-run the command.",
        409
      );
    }
    throw new CLICommandError(`Failed to confirm the schema plan: ${error.message}`, 500);
  }
}

/**
 * `gradebook.schema.apply`. The plan is always recomputed here from live state; destructive plans
 * need `confirm: true` on this request, checked against that live plan before any write. Every
 * structural change and gradebook setting is applied by `cli_gradebook_schema_apply` in one
 * transaction that refuses to run if the gradebook changed since the plan was computed. Turning
 * column groups on without listing `groups` auto-groups the gradebook inside that same transaction,
 * after the columns are created and ordered. Feature flags (instructor-only, checked here) are
 * written last in the same transaction, so the apply lands as a whole or not at all.
 */
async function handleGradebookSchemaApply(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);
  const prune = Boolean(params.prune);
  const confirm = params.confirm === true;

  const validation = validateGradebookSchema(params.schema);
  if (!validation.valid || !validation.schema) {
    throw new CLICommandError(`Invalid gradebook schema:\n  - ${validation.errors.join("\n  - ")}`, 400);
  }
  const desired = validation.schema;

  const planning = await planGradebookSchemaApply(supabase, classData.id, gradebook.id, desired, prune);
  const diff = planning.diff;
  // Same rule as `gradebook features set`: the first enable of groups auto-groups the gradebook,
  // unless this schema lists its own groups (which the structural apply then sets). The RPC skips
  // it when a column is already grouped.
  const autoGroup =
    desired.groups === undefined && diff.feature_changes.some((f) => f.feature === "gradebook-column-groups" && f.to);
  // A refresh-only plan (stored dependencies that no longer match their expressions) has no
  // counted operations but still needs the RPC.
  const structuralWork = rpcPlanHasWork(diff, planning.preflight);
  const dependencyRefresh = planning.preflight.dependency_refresh;

  if (dryRun || (!structuralWork && diff.feature_changes.length === 0)) {
    await assertSchemaPlanBasisCurrent(supabase, classData.id, gradebook.id, planning);
    return {
      success: true,
      data: {
        dry_run: dryRun,
        applied: false,
        confirmation_required: diff.has_destructive_changes,
        diff,
        dependency_refresh: dependencyRefresh,
        ...(autoGroup ? { auto_group: true } : {})
      }
    };
  }

  if (diff.has_destructive_changes && !confirm) {
    throw new CLICommandError(
      `Refusing to apply destructive schema changes without confirmation:\n  - ${diff.destructive_reasons.join("\n  - ")}\n` +
        `Preview with --dry-run, then pass --yes to proceed.`,
      409
    );
  }

  // Toggling course feature flags is instructor-only; check before writing anything.
  if (diff.feature_changes.length > 0) {
    await assertUserIsClassInstructor(supabase, ctx.userId, classData.id);
  }

  const setFeatures = Object.fromEntries(diff.feature_changes.map((f) => [f.feature, f.to]));
  let result: Json | null = null;
  {
    const rpcPlan: GradebookSchemaRpcPlan = {
      ...planning.rpcPlan,
      ...(autoGroup ? { auto_group: true } : {}),
      expected_features: planning.features,
      ...(diff.feature_changes.length > 0 ? { set_features: setFeatures } : {})
    };
    const { data, error } = await supabase.rpc("cli_gradebook_schema_apply", {
      p_class_id: classData.id,
      p_plan: rpcPlan as unknown as Json,
      p_expected_fingerprint: planning.fingerprint,
      p_dry_run: false
    });
    if (error) {
      if (error.code === "PT409") {
        throw new CLICommandError(
          "The gradebook changed while the schema was being applied; nothing was written. Re-run the apply.",
          409
        );
      }
      throw new CLICommandError(
        `Failed to apply gradebook schema; nothing was written: ${error.message}`,
        error.code === "22023" || error.code === "23505" ? 400 : 500
      );
    }
    result = data;
  }

  const featuresApplied: FeatureChangePlan[] = diff.feature_changes;

  return {
    success: true,
    data: {
      dry_run: false,
      applied: true,
      diff,
      dependency_refresh: dependencyRefresh,
      ...(autoGroup ? { auto_group: true } : {}),
      features_applied: featuresApplied,
      result
    }
  };
}

// ---------------------------------------------------------------------------
// 4. Columns CRUD, ordering, release, convert-missing, expression validation
// ---------------------------------------------------------------------------

async function handleColumnsList(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const [columns, groups, topics, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);

  const assignmentBackedIds = getAssignmentBackedColumnIds(assignments, columns);
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const standingTopicByColId = new Map<number, GradebookTopicRow>();
  for (const t of topics) {
    if (t.standing_column_id != null) standingTopicByColId.set(t.standing_column_id, t);
  }

  let filtered = columns;
  if (typeof params.group === "string" && params.group.trim()) {
    const g = resolveSingleGroup(groups, params.group);
    filtered = filtered.filter((c) => c.group_id === g.id);
  }
  if (typeof params.topic === "string" && params.topic.trim()) {
    const t = resolveSingleTopic(topics, params.topic);
    filtered = filtered.filter((c) => c.topic_id === t.id || c.id === t.standing_column_id);
  }
  if (typeof params.released === "boolean") {
    filtered = filtered.filter((c) => c.released === params.released);
  }
  if (typeof params.calculated === "boolean") {
    filtered = filtered.filter((c) => (c.score_expression !== null) === params.calculated);
  }
  if (typeof params.instructor_only === "boolean") {
    filtered = filtered.filter((c) => c.instructor_only === params.instructor_only);
  }
  if (typeof params.locked === "boolean") {
    filtered = filtered.filter((c) => c.is_locked === params.locked);
  }
  if (typeof params.pinned === "boolean") {
    filtered = filtered.filter((c) => (c.pin_order !== null) === params.pinned);
  }
  if (typeof params.scaled === "boolean") {
    filtered = filtered.filter((c) => (c.scale !== null) === params.scaled);
  }
  if (typeof params.optional === "boolean") {
    filtered = filtered.filter((c) => c.optional_for_completeness === params.optional);
  }
  if (Array.isArray(params.columns) && params.columns.length > 0) {
    filtered = resolveColumnSelectorsOrThrow(filtered, params.columns as Array<string | number>);
  }

  const statsByColId = new Map<number, Record<string, unknown>>();
  if (params.include_stats === true && filtered.length > 0) {
    const { data: statsData, error: statsErr } = await supabase.rpc("cli_gradebook_column_stats", {
      p_class_id: classData.id,
      p_gradebook_id: gradebook.id,
      p_column_ids: filtered.map((c) => c.id)
    });
    if (statsErr) throw new CLICommandError(`Failed to load column stats: ${statsErr.message}`, 500);
    for (const row of (statsData as Array<Record<string, unknown>>) ?? []) {
      statsByColId.set(Number(row.gradebook_column_id), row);
    }
  }

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook_id: gradebook.id,
      columns: filtered.map((c) => ({
        ...formatColumnSummary(c, groupById, topicById, standingTopicByColId, assignmentBackedIds),
        ...(statsByColId.has(c.id) ? { stats: statsByColId.get(c.id) } : {})
      }))
    }
  };
}

async function handleColumnsGet(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  if (params.column === undefined || params.column === null) {
    throw new CLICommandError("column is required", 400);
  }

  const [columns, groups, topics, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);

  const col = resolveSingleColumn(columns, params.column as string | number);
  const assignmentBackedIds = getAssignmentBackedColumnIds(assignments, columns);
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const standingTopicByColId = new Map<number, GradebookTopicRow>();
  for (const t of topics) {
    if (t.standing_column_id != null) standingTopicByColId.set(t.standing_column_id, t);
  }

  const dependents = columns
    .filter((other) => {
      const deps = other.dependencies as { gradebook_columns?: number[] } | null;
      return Array.isArray(deps?.gradebook_columns) && deps.gradebook_columns.includes(col.id);
    })
    .map((c) => ({ id: c.id, slug: c.slug, name: c.name }));

  const { data: statsData, error: statsErr } = await supabase.rpc("cli_gradebook_column_stats", {
    p_class_id: classData.id,
    p_gradebook_id: gradebook.id,
    p_column_ids: [col.id]
  });
  if (statsErr) throw new CLICommandError(`Failed to load column stats: ${statsErr.message}`, 500);
  const stats = Array.isArray(statsData) ? (statsData[0] ?? null) : null;

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      column: formatColumnSummary(col, groupById, topicById, standingTopicByColId, assignmentBackedIds),
      is_final_grade_column: gradebook.final_grade_column === col.id,
      dependents,
      stats
    }
  };
}

async function handleColumnsCreate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);

  const name = typeof params.name === "string" ? params.name.trim() : "";
  const slug = typeof params.slug === "string" ? params.slug.trim() : "";
  if (!name) throw new CLICommandError("name is required", 400);
  if (!slug) throw new CLICommandError("slug is required", 400);

  let maxScore: number | null = null;
  if (params.max_score !== undefined && params.max_score !== null) {
    if (typeof params.max_score !== "number" || !Number.isFinite(params.max_score)) {
      throw new CLICommandError("max_score must be a finite number", 400);
    }
    maxScore = params.max_score;
  }

  const [columns, groups, topics, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);

  if (columns.some((c) => c.slug === slug)) {
    throw new CLICommandError(`A gradebook column with slug "${slug}" already exists in this class`, 409);
  }

  const scoreExpression = normalizeExpression(params.score_expression as string | null | undefined);
  const renderExpression = normalizeExpression(params.render_expression as string | null | undefined);

  const parsedPolicy = parseValidatedPolicy(gradebook.grading_policy);
  const depCheck = extractAndValidateDependencies(
    scoreExpression,
    -1,
    columns.map((c) => ({
      id: c.id,
      slug: c.slug,
      topic_id: c.topic_id,
      dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null,
      score_expression: c.score_expression,
      instructor_only: c.instructor_only
    })),
    assignments.map((a) => ({ id: a.id, slug: a.slug })),
    gradebook.expression_prefix,
    { gradingPolicy: parsedPolicy, topics: toPolicyTopics(topics) }
  );
  if (!depCheck.valid) {
    throw new CLICommandError(
      `Invalid score_expression: ${depCheck.parseError ?? depCheck.dependencyErrors.join("; ")}`,
      400
    );
  }

  const renderCheck = validateRenderExpression(renderExpression, gradebook.expression_prefix);
  if (!renderCheck.valid) {
    throw new CLICommandError(`Invalid render_expression: ${renderCheck.error}`, 400);
  }

  // Optional group & topic resolution before writing
  let targetGroup: GradebookGroupRow | null = null;
  let newGroupName: string | null = null;
  if (typeof params.group === "string" && params.group.trim()) {
    const existing = groups.find(
      (g) =>
        g.name.toLowerCase() === params.group!.toString().trim().toLowerCase() ||
        String(g.id) === params.group!.toString().trim()
    );
    if (existing) targetGroup = existing;
    else newGroupName = params.group.trim();
  }

  let targetTopic: GradebookTopicRow | null = null;
  if (params.topic !== undefined && params.topic !== null && String(params.topic).trim()) {
    targetTopic = resolveSingleTopic(topics, params.topic as string | number);
  }
  const attemptNumber =
    params.attempt_number !== undefined && params.attempt_number !== null ? Number(params.attempt_number) : null;
  if (
    attemptNumber !== null &&
    (!Number.isInteger(attemptNumber) || attemptNumber <= 0 || attemptNumber > 2147483647)
  ) {
    throw new CLICommandError("attempt_number must be a positive integer (at most 2147483647)", 400);
  }

  const sortOrder =
    typeof params.sort_order === "number" && Number.isInteger(params.sort_order) && params.sort_order >= 0
      ? params.sort_order
      : columns.reduce((max, c) => Math.max(max, c.sort_order ?? -1), -1) + 1;

  const released = Boolean(params.released ?? false);
  const instructorOnly = Boolean(params.instructor_only ?? false);
  if (released && instructorOnly) {
    throw new CLICommandError("A gradebook column cannot be both released and instructor_only", 400);
  }

  let scale: ColumnScaleV1 | null = null;
  if (params.scale !== undefined && params.scale !== null) {
    const scaleCheck = validateColumnScale(params.scale);
    if (!scaleCheck.valid || !scaleCheck.value) {
      throw new CLICommandError(`Invalid scale: ${scaleCheck.errors.join("; ")}`, 400);
    }
    scale = scaleCheck.value;
  }

  let pinOrder: number | null = null;
  if (params.pin_order !== undefined && params.pin_order !== null) {
    const po = Number(params.pin_order);
    if (!Number.isInteger(po) || po < 0 || po > 32767) {
      throw new CLICommandError("pin_order must be a non-negative integer (at most 32767) or null", 400);
    }
    pinOrder = po;
  }

  const closesAt = parseOptionalClosesAt(params.closes_at) ?? null;

  const insertPayload = {
    class_id: classData.id,
    gradebook_id: gradebook.id,
    name,
    slug,
    description: typeof params.description === "string" ? params.description : null,
    max_score: maxScore,
    score_expression: scoreExpression,
    render_expression: renderExpression,
    dependencies: depCheck.dependencies as Json,
    released,
    instructor_only: instructorOnly,
    show_max_score: params.show_max_score !== undefined ? Boolean(params.show_max_score) : true,
    show_calculated_ranges: Boolean(params.show_calculated_ranges ?? false),
    scale: scale as unknown as Json,
    optional_for_completeness: Boolean(params.optional_for_completeness ?? false),
    pin_order: pinOrder,
    is_locked: Boolean(params.is_locked ?? false),
    closes_at: closesAt,
    sort_order: sortOrder
  };

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        column: insertPayload,
        matched_column_dependencies: depCheck.matchedColumnSlugs,
        matched_assignment_dependencies: depCheck.matchedAssignmentSlugs,
        warnings: depCheck.warnings,
        group: targetGroup?.name ?? newGroupName,
        topic: targetTopic?.name ?? null,
        attempt_number: attemptNumber
      }
    };
  }

  // The new-column trigger inserts every cell unreleased, and released only propagates to cells on
  // UPDATE OF released. Insert unreleased, then release once the cells exist.
  const { data: created, error } = await supabase
    .from("gradebook_columns")
    .insert({ ...insertPayload, released: false })
    .select("*")
    .single();
  if (error) throw new CLICommandError(`Failed to create gradebook column: ${error.message}`, 500);
  if (insertPayload.released) {
    const { error: relErr } = await supabase.from("gradebook_columns").update({ released: true }).eq("id", created.id);
    if (relErr)
      throw new CLICommandError(`Column created (id=${created.id}), but failed to release it: ${relErr.message}`, 500);
    created.released = true;
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  if (targetGroup) {
    const { error: gErr } = await userClient.rpc("gradebook_columns_set_group", {
      p_column_ids: [created.id],
      p_group_id: targetGroup.id
    });
    if (gErr)
      throw new CLICommandError(`Column created (id=${created.id}), but failed to assign group: ${gErr.message}`, 500);
  } else if (newGroupName) {
    const { error: gErr } = await userClient.rpc("gradebook_column_group_create", {
      p_gradebook_id: gradebook.id,
      p_name: newGroupName,
      p_column_ids: [created.id]
    });
    if (gErr)
      throw new CLICommandError(`Column created (id=${created.id}), but failed to create group: ${gErr.message}`, 500);
  }

  if (targetTopic) {
    const { error: tErr } = await userClient.rpc("gradebook_columns_set_topic", {
      p_column_id: created.id,
      p_topic_id: targetTopic.id,
      p_attempt_number: attemptNumber as unknown as number
    });
    if (tErr)
      throw new CLICommandError(`Column created (id=${created.id}), but failed to assign topic: ${tErr.message}`, 500);
  }

  const { data: refreshed } = await supabase.from("gradebook_columns").select("*").eq("id", created.id).single();

  return {
    success: true,
    data: {
      dry_run: false,
      column: refreshed ?? created,
      matched_column_dependencies: depCheck.matchedColumnSlugs,
      matched_assignment_dependencies: depCheck.matchedAssignmentSlugs,
      warnings: depCheck.warnings
    }
  };
}

async function handleColumnsUpdate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  if (params.column === undefined || params.column === null) {
    throw new CLICommandError("column is required", 400);
  }
  const dryRun = Boolean(params.dry_run);

  const [columns, topics, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);

  const col = resolveSingleColumn(columns, params.column as string | number);
  const assignmentBackedIds = getAssignmentBackedColumnIds(assignments, columns);
  const isAssignmentBacked = assignmentBackedIds.has(col.id);

  if ("slug" in params && params.slug !== col.slug) {
    throw new CLICommandError(`Column slug "${col.slug}" is immutable after creation and cannot be changed`, 400);
  }

  const updates: Partial<Database["public"]["Tables"]["gradebook_columns"]["Update"]> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  let expressionWarnings: string[] = [];

  if (typeof params.name === "string") {
    const name = params.name.trim();
    if (!name) throw new CLICommandError("Column name cannot be blank", 400);
    if (name !== col.name) {
      if (isAssignmentBacked) {
        throw new CLICommandError(
          `Column "${col.slug}" is backed by an assignment; rename the assignment instead.`,
          400
        );
      }
      updates.name = name;
      changes.name = { from: col.name, to: name };
    }
  }

  if ("description" in params) {
    const desc = params.description === null ? null : String(params.description);
    if (desc !== col.description) {
      updates.description = desc;
      changes.description = { from: col.description, to: desc };
    }
  }

  if ("max_score" in params) {
    const ms = params.max_score === null ? null : Number(params.max_score);
    if (ms !== null && !Number.isFinite(ms)) {
      throw new CLICommandError("max_score must be a finite number or null", 400);
    }
    if (ms !== col.max_score) {
      if (isAssignmentBacked) {
        throw new CLICommandError(
          `Column "${col.slug}" is backed by an assignment; update assignment points instead.`,
          400
        );
      }
      updates.max_score = ms;
      changes.max_score = { from: col.max_score, to: ms };
    }
  }

  if ("score_expression" in params) {
    const nextExpr = normalizeExpression(params.score_expression as string | null);
    if (nextExpr !== normalizeExpression(col.score_expression)) {
      if (isAssignmentBacked) {
        throw new CLICommandError(`Cannot modify score_expression on assignment-backed column "${col.slug}"`, 400);
      }
      // A topic rule (best/latest) generates its standing column's expression from the attempts;
      // a direct edit would leave the topic advertising a rule its column no longer follows.
      const { data: managingTopics, error: topicError } = await supabase
        .from("gradebook_topics")
        .select("name, standing_rule")
        .eq("standing_column_id", col.id)
        .not("standing_rule", "is", null);
      if (topicError) {
        throw new CLICommandError(`Failed to check topic standing rules: ${topicError.message}`, 500);
      }
      if ((managingTopics ?? []).length > 0) {
        const t = managingTopics![0]!;
        throw new CLICommandError(
          `Cannot modify score_expression on "${col.slug}": it is the standing column of topic "${t.name}", whose "${t.standing_rule}" rule generates it. ` +
            `Change the topic's rule to custom (standing_rule: null) first, or edit the topic's attempts.`,
          400
        );
      }
      const parsedPolicy = parseValidatedPolicy(gradebook.grading_policy);
      const depCheck = extractAndValidateDependencies(
        nextExpr,
        col.id,
        columns.map((c) => ({
          id: c.id,
          slug: c.slug,
          topic_id: c.topic_id,
          dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null,
          score_expression: c.score_expression,
          instructor_only: c.instructor_only
        })),
        assignments.map((a) => ({ id: a.id, slug: a.slug })),
        gradebook.expression_prefix,
        { gradingPolicy: parsedPolicy, topics: toPolicyTopics(topics) }
      );
      if (!depCheck.valid) {
        throw new CLICommandError(
          `Invalid score_expression: ${depCheck.parseError ?? depCheck.dependencyErrors.join("; ")}`,
          400
        );
      }
      updates.score_expression = nextExpr;
      updates.dependencies = depCheck.dependencies as Json;
      expressionWarnings = depCheck.warnings;
      changes.score_expression = { from: col.score_expression, to: nextExpr };
    }
  }

  if ("render_expression" in params) {
    const nextRender = normalizeExpression(params.render_expression as string | null);
    if (nextRender !== normalizeExpression(col.render_expression)) {
      const check = validateRenderExpression(nextRender, gradebook.expression_prefix);
      if (!check.valid) {
        throw new CLICommandError(`Invalid render_expression: ${check.error}`, 400);
      }
      updates.render_expression = nextRender;
      changes.render_expression = { from: col.render_expression, to: nextRender };
    }
  }

  if (typeof params.show_max_score === "boolean" && params.show_max_score !== col.show_max_score) {
    updates.show_max_score = params.show_max_score;
    changes.show_max_score = { from: col.show_max_score, to: params.show_max_score };
  }

  if (
    typeof params.show_calculated_ranges === "boolean" &&
    params.show_calculated_ranges !== col.show_calculated_ranges
  ) {
    updates.show_calculated_ranges = params.show_calculated_ranges;
    changes.show_calculated_ranges = { from: col.show_calculated_ranges, to: params.show_calculated_ranges };
  }

  if ("scale" in params) {
    let nextScale: ColumnScaleV1 | null = null;
    if (params.scale !== null) {
      const scaleCheck = validateColumnScale(params.scale);
      if (!scaleCheck.valid || !scaleCheck.value) {
        throw new CLICommandError(`Invalid scale: ${scaleCheck.errors.join("; ")}`, 400);
      }
      nextScale = scaleCheck.value;
    }
    if (!canonicalJsonEqual(nextScale, col.scale ?? null)) {
      updates.scale = nextScale as unknown as Json;
      changes.scale = { from: col.scale, to: nextScale };
    }
  }

  if (
    typeof params.optional_for_completeness === "boolean" &&
    params.optional_for_completeness !== col.optional_for_completeness
  ) {
    updates.optional_for_completeness = params.optional_for_completeness;
    changes.optional_for_completeness = {
      from: col.optional_for_completeness,
      to: params.optional_for_completeness
    };
  }

  if ("pin_order" in params) {
    let nextPin: number | null = null;
    if (params.pin_order !== null) {
      const po = Number(params.pin_order);
      if (!Number.isInteger(po) || po < 0 || po > 32767) {
        throw new CLICommandError("pin_order must be a non-negative integer (at most 32767) or null", 400);
      }
      nextPin = po;
    }
    if (nextPin !== col.pin_order) {
      updates.pin_order = nextPin;
      changes.pin_order = { from: col.pin_order, to: nextPin };
    }
  }

  if (typeof params.is_locked === "boolean" && params.is_locked !== col.is_locked) {
    updates.is_locked = params.is_locked;
    changes.is_locked = { from: col.is_locked, to: params.is_locked };
  }

  if ("closes_at" in params) {
    const nextClosesAt = parseOptionalClosesAt(params.closes_at) ?? null;
    const prevMs = col.closes_at ? Date.parse(col.closes_at) : null;
    const nextMs = nextClosesAt ? Date.parse(nextClosesAt) : null;
    if ((prevMs === null) !== (nextMs === null) || (prevMs !== null && nextMs !== null && prevMs !== nextMs)) {
      updates.closes_at = nextClosesAt;
      changes.closes_at = { from: col.closes_at, to: nextClosesAt };
    }
  }

  if (typeof params.instructor_only === "boolean" && params.instructor_only !== col.instructor_only) {
    if (col.instructor_only && params.instructor_only === false) {
      throw new CLICommandError(
        `Column "${col.slug}" is instructor-only. Use "gradebook columns release --release-instructor-only" to make it visible to students.`,
        400
      );
    }
    if (params.instructor_only === true) {
      // A per-student release leaves the column flag false, so count a normal column's released
      // cells too (a calculated column's cell flags are bookkeeping; see staffOnlySwitchProblem).
      const { count, error: releasedError } = col.score_expression
        ? { count: 0, error: null }
        : await supabase
            .from("gradebook_column_students")
            .select("id", { count: "exact", head: true })
            .eq("gradebook_column_id", col.id)
            .eq("is_private", true)
            .eq("released", true);
      if (releasedError) {
        throw new CLICommandError(
          `Failed to read the release state of column "${col.slug}": ${releasedError.message}`,
          500
        );
      }
      const problem = staffOnlySwitchProblem(col, count ?? 0);
      if (problem) throw new CLICommandError(problem, 400);
    }
    updates.instructor_only = params.instructor_only;
    changes.instructor_only = { from: col.instructor_only, to: params.instructor_only };
  }

  if (Object.keys(updates).length === 0) {
    return {
      success: true,
      data: { dry_run: dryRun, updated: false, changes: {}, column: col }
    };
  }

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        updated: false,
        column: { id: col.id, slug: col.slug, name: col.name },
        changes,
        warnings: expressionWarnings
      }
    };
  }

  const { data: updated, error } = await supabase
    .from("gradebook_columns")
    .update(updates)
    .eq("id", col.id)
    .eq("gradebook_id", gradebook.id)
    .select("*")
    .single();
  if (error) throw new CLICommandError(`Failed to update column "${col.slug}": ${error.message}`, 500);

  return {
    success: true,
    data: { dry_run: false, updated: true, changes, column: updated, warnings: expressionWarnings }
  };
}

async function handleColumnsSetLocked(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  const selectors = Array.isArray(params.columns) ? (params.columns as Array<string | number>) : [];
  if (selectors.length === 0) throw new CLICommandError("columns is required", 400);
  if (typeof params.locked !== "boolean") throw new CLICommandError("locked (boolean) is required", 400);
  const locked = params.locked;
  const dryRun = Boolean(params.dry_run);

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const targets = resolveColumnSelectorsOrThrow(columns, selectors);
  const toChange = targets.filter((c) => c.is_locked !== locked);
  const already = targets.filter((c) => c.is_locked === locked);

  if (dryRun || toChange.length === 0) {
    return {
      success: true,
      data: {
        dry_run: dryRun,
        locked,
        updated_count: 0,
        would_update: toChange.map((c) => ({ id: c.id, slug: c.slug, name: c.name, closes_at: c.closes_at })),
        already_in_state: already.map((c) => ({ id: c.id, slug: c.slug, name: c.name, closes_at: c.closes_at }))
      }
    };
  }

  const { error } = await supabase
    .from("gradebook_columns")
    .update({ is_locked: locked })
    .eq("gradebook_id", gradebook.id)
    .in(
      "id",
      toChange.map((c) => c.id)
    );
  if (error) throw new CLICommandError(`Failed to update locked state: ${error.message}`, 500);

  return {
    success: true,
    data: {
      dry_run: false,
      locked,
      updated_count: toChange.length,
      updated: toChange.map((c) => ({ id: c.id, slug: c.slug, name: c.name, closes_at: c.closes_at })),
      already_in_state: already.map((c) => ({ id: c.id, slug: c.slug, name: c.name, closes_at: c.closes_at }))
    }
  };
}

async function handleColumnsDelete(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook: contextGradebook } = await loadGradebookContext(ctx, params);
  const selectors = Array.isArray(params.columns) ? (params.columns as Array<string | number>) : [];
  const dryRun = Boolean(params.dry_run);
  const force = Boolean(params.force);

  // Read the structural fingerprint before the state the checks below use. The delete runs in
  // cli_gradebook_schema_apply, which rejects it (409, nothing written) if anything those checks
  // depend on (final_grade_column, dependencies, assignment links) changed in between.
  const { data: fingerprint, error: fpError } = await supabase.rpc("cli_gradebook_schema_fingerprint", {
    p_class_id: classData.id,
    p_gradebook_id: contextGradebook.id
  });
  if (fpError || typeof fingerprint !== "string") {
    throw new CLICommandError(`Failed to read gradebook state: ${fpError?.message ?? "no fingerprint returned"}`, 500);
  }
  const { data: gradebook, error: gbError } = await supabase
    .from("gradebooks")
    .select("*")
    .eq("id", contextGradebook.id)
    .single();
  if (gbError) throw new CLICommandError(`Failed to load gradebook: ${gbError.message}`, 500);

  const [columns, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);

  const targets = resolveColumnSelectorsOrThrow(columns, selectors);
  const targetIds = new Set(targets.map((t) => t.id));
  const assignmentBackedIds = getAssignmentBackedColumnIds(assignments, columns);

  const blockers: string[] = [];
  for (const t of targets) {
    if (assignmentBackedIds.has(t.id)) {
      blockers.push(`Column "${t.slug}" is backed by an assignment and cannot be deleted directly.`);
    }
    if (gradebook.final_grade_column === t.id && !force) {
      blockers.push(`Column "${t.slug}" is the gradebook's final_grade_column (pass --force to clear and delete).`);
    }
    const dependents = columns.filter((other) => {
      if (targetIds.has(other.id)) return false;
      const deps = other.dependencies as { gradebook_columns?: number[] } | null;
      return Array.isArray(deps?.gradebook_columns) && deps.gradebook_columns.includes(t.id);
    });
    if (dependents.length > 0 && !force) {
      blockers.push(
        `Column "${t.slug}" is referenced by dependent column(s): ${dependents.map((d) => d.slug).join(", ")} (pass --force to delete anyway).`
      );
    }
  }

  if (blockers.length > 0) {
    throw new CLICommandError(`Cannot delete column(s):\n  - ${blockers.join("\n  - ")}`, 409);
  }

  const summary = targets.map((t) => ({ id: t.id, slug: t.slug, name: t.name }));
  if (dryRun) {
    return { success: true, data: { dry_run: true, deleted: [], would_delete: summary } };
  }

  // Cells, the columns and (with --force) the final_grade_column pointer go in one transaction.
  const result = await runSchemaApplyRpc(
    supabase,
    classData.id,
    {
      gradebook_id: gradebook.id,
      gradebook: null,
      columns_delete: targets.map((t) => t.id),
      columns_create: [],
      columns_update: [],
      groups: null,
      topics: null,
      column_order: null
    },
    fingerprint,
    "deleting the column(s)"
  );

  return { success: true, data: { dry_run: false, deleted: summary, result } };
}

async function handleColumnsRelease(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  const selectors = Array.isArray(params.columns) ? (params.columns as Array<string | number>) : [];
  if (typeof params.released !== "boolean") {
    throw new CLICommandError("released (boolean) is required", 400);
  }
  const released = params.released;
  const releaseInstructorOnly = Boolean(params.release_instructor_only);
  const dryRun = Boolean(params.dry_run);

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const targets = resolveColumnSelectorsOrThrow(columns, selectors);

  const instructorOnlyBlocked = released ? targets.filter((c) => c.instructor_only && !releaseInstructorOnly) : [];
  if (instructorOnlyBlocked.length > 0) {
    throw new CLICommandError(
      `Refusing to release instructor-only column(s) without --release-instructor-only: ${instructorOnlyBlocked.map((c) => c.slug).join(", ")}`,
      400
    );
  }

  // Normal columns can be partly released per student, so their private cells decide what changes.
  const cellsToChange = new Map<number, number>();
  for (const c of targets.filter((t) => isNormalGradebookColumn(t))) {
    const { count, error } = await supabase
      .from("gradebook_column_students")
      .select("id", { count: "exact", head: true })
      .eq("gradebook_column_id", c.id)
      .eq("is_private", true)
      .neq("released", released);
    if (error) {
      throw new CLICommandError(`Failed to read the release state of column "${c.slug}": ${error.message}`, 500);
    }
    if ((count ?? 0) > 0) cellsToChange.set(c.id, count ?? 0);
  }
  const { toChange, unchanged } = planColumnRelease(targets, released, new Set(cellsToChange.keys()));

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        released,
        would_change: toChange.map((c) => ({
          id: c.id,
          slug: c.slug,
          name: c.name,
          was_instructor_only: c.instructor_only,
          ...(isNormalGradebookColumn(c) ? { cells_to_change: cellsToChange.get(c.id) ?? 0 } : {})
        })),
        unchanged: unchanged.map((c) => ({ id: c.id, slug: c.slug }))
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const changed: Array<{ id: number; slug: string; name: string; converted_from_instructor_only: boolean }> = [];

  for (const col of toChange) {
    if (released && col.instructor_only) {
      const { error } = await userClient.rpc("release_instructor_only_gradebook_column", { p_column_id: col.id });
      if (error) {
        throw new CLICommandError(`Failed to release instructor-only column "${col.slug}": ${error.message}`, 500);
      }
      changed.push({ id: col.id, slug: col.slug, name: col.name, converted_from_instructor_only: true });
    } else {
      let update = supabase
        .from("gradebook_columns")
        .update({ released })
        .eq("id", col.id)
        .eq("gradebook_id", gradebook.id);
      // A column made staff-only since it was read must not be released this way: that would show
      // every cell to students. Staff-only columns go through release_instructor_only_gradebook_column.
      if (released) update = update.eq("instructor_only", false);
      const { data: updatedRows, error } = await update.select("id");
      if (error) {
        throw new CLICommandError(
          `Failed to ${released ? "release" : "unrelease"} column "${col.slug}": ${error.message}`,
          500
        );
      }
      if (!updatedRows || updatedRows.length === 0) {
        throw new CLICommandError(
          released
            ? `Column "${col.slug}" was not released: it was made instructor-only or removed since it was read. Re-run the command; to release an instructor-only column, pass --release-instructor-only.`
            : `Column "${col.slug}" was not unreleased: it no longer exists in this gradebook.`,
          409
        );
      }
      changed.push({ id: col.id, slug: col.slug, name: col.name, converted_from_instructor_only: false });
    }
  }

  return {
    success: true,
    data: {
      dry_run: false,
      released,
      changed,
      unchanged: unchanged.map((c) => ({ id: c.id, slug: c.slug }))
    }
  };
}

async function handleColumnsReorder(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);
  const order = Array.isArray(params.order) ? (params.order as Array<string | number>) : [];
  if (order.length === 0) {
    throw new CLICommandError("order (non-empty list of column slugs or ids) is required", 400);
  }

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const resolved = order.map((item) => resolveSingleColumn(columns, item));
  const seen = new Set<number>();
  for (const c of resolved) {
    if (seen.has(c.id)) throw new CLICommandError(`Duplicate column "${c.slug}" in order`, 400);
    seen.add(c.id);
  }

  // If partial order is given and `append_remaining` is true (default when fewer than all columns),
  // place omitted columns after the named prefix in their existing relative order.
  const orderedColumns = [...resolved];
  if (orderedColumns.length < columns.length) {
    if (params.strict === true) {
      const missing = columns.filter((c) => !seen.has(c.id)).map((c) => c.slug);
      throw new CLICommandError(`Order is missing ${missing.length} column(s): ${missing.join(", ")}`, 400);
    }
    for (const c of columns) {
      if (!seen.has(c.id)) orderedColumns.push(c);
    }
  }

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        order: orderedColumns.map((c, idx) => ({ sort_order: idx, id: c.id, slug: c.slug, name: c.name }))
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { error } = await userClient.rpc("gradebook_columns_reorder", {
    p_ordered_column_ids: orderedColumns.map((c) => c.id)
  });
  if (error) throw new CLICommandError(`Failed to reorder columns: ${error.message}`, 500);

  const refreshed = await fetchGradebookColumns(supabase, gradebook.id);
  return {
    success: true,
    data: {
      dry_run: false,
      order: refreshed.map((c) => ({ sort_order: c.sort_order, id: c.id, slug: c.slug, name: c.name }))
    }
  };
}

async function handleColumnsMove(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  if (params.column === undefined || params.column === null) {
    throw new CLICommandError("column is required", 400);
  }
  const dryRun = Boolean(params.dry_run);
  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const target = resolveSingleColumn(columns, params.column as string | number);

  const direction = typeof params.direction === "string" ? params.direction : null;
  const before =
    params.before !== undefined && params.before !== null
      ? resolveSingleColumn(columns, params.before as string | number)
      : null;
  const after =
    params.after !== undefined && params.after !== null
      ? resolveSingleColumn(columns, params.after as string | number)
      : null;

  if (!direction && !before && !after) {
    throw new CLICommandError("Specify direction (left|right), before, or after", 400);
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);

  if (direction === "left" || direction === "right") {
    if (dryRun) {
      return { success: true, data: { dry_run: true, column: target.slug, direction } };
    }
    const rpcName = direction === "left" ? "gradebook_column_move_left" : "gradebook_column_move_right";
    const { data, error } = await userClient.rpc(rpcName, { p_column_id: target.id });
    if (error) throw new CLICommandError(`Failed to move column ${direction}: ${error.message}`, 500);
    return { success: true, data: { dry_run: false, column: data } };
  }

  const anchor = before ?? after!;
  if (anchor.id === target.id) {
    return { success: true, data: { dry_run: dryRun, moved: false, column: target.slug } };
  }

  const withoutTarget = columns.filter((c) => c.id !== target.id);
  const anchorIdx = withoutTarget.findIndex((c) => c.id === anchor.id);
  const insertIdx = before ? anchorIdx : anchorIdx + 1;
  const newOrder = [...withoutTarget.slice(0, insertIdx), target, ...withoutTarget.slice(insertIdx)];

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        column: target.slug,
        new_index: insertIdx,
        order: newOrder.map((c, idx) => ({ sort_order: idx, id: c.id, slug: c.slug }))
      }
    };
  }

  const { error } = await userClient.rpc("gradebook_columns_reorder", {
    p_ordered_column_ids: newOrder.map((c) => c.id)
  });
  if (error) throw new CLICommandError(`Failed to move column: ${error.message}`, 500);

  return {
    success: true,
    data: {
      dry_run: false,
      moved: true,
      column: target.slug,
      new_index: insertIdx
    }
  };
}

async function handleColumnsAutoLayout(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);

  if (dryRun) {
    const columns = await fetchGradebookColumns(supabase, gradebook.id);
    return {
      success: true,
      data: {
        dry_run: true,
        current_count: columns.length,
        message: "Would run gradebook_auto_layout (topological dependency order with group compaction)."
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { error } = await userClient.rpc("gradebook_auto_layout", { p_gradebook_id: gradebook.id });
  if (error) throw new CLICommandError(`Failed to auto-layout gradebook: ${error.message}`, 500);

  const refreshed = await fetchGradebookColumns(supabase, gradebook.id);
  return {
    success: true,
    data: {
      dry_run: false,
      columns: refreshed.map((c) => ({ sort_order: c.sort_order, id: c.id, slug: c.slug, name: c.name }))
    }
  };
}

async function handleColumnsConvertMissing(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const selectors = Array.isArray(params.columns) ? (params.columns as Array<string | number>) : [];
  const dryRun = Boolean(params.dry_run);

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const targets = resolveColumnSelectorsOrThrow(columns, selectors);

  if (dryRun) {
    const { data: statsData, error } = await supabase.rpc("cli_gradebook_column_stats", {
      p_class_id: classData.id,
      p_gradebook_id: gradebook.id,
      p_column_ids: targets.map((t) => t.id)
    });
    if (error) throw new CLICommandError(`Failed to preview missing counts: ${error.message}`, 500);
    const byId = new Map(
      ((statsData as Array<Record<string, unknown>>) ?? []).map((r) => [Number(r.gradebook_column_id), r])
    );
    return {
      success: true,
      data: {
        dry_run: true,
        columns: targets.map((t) => {
          const st = byId.get(t.id);
          const ungraded = Number(st?.total_cells ?? 0) - Number(st?.graded_count ?? 0);
          return {
            id: t.id,
            slug: t.slug,
            name: t.name,
            is_calculated: t.score_expression !== null,
            missing_count: Number(st?.missing_count ?? 0),
            estimated_to_convert: Math.max(Number(st?.missing_count ?? 0), ungraded)
          };
        })
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const results: Array<{ id: number; slug: string; name: string; converted: number }> = [];
  let totalConverted = 0;
  for (const col of targets) {
    const { data, error } = await userClient.rpc("convert_gradebook_column_missing_to_zero", { p_column_id: col.id });
    if (error) throw new CLICommandError(`Failed to convert missing values for "${col.slug}": ${error.message}`, 500);
    const converted = Number(data ?? 0);
    totalConverted += converted;
    results.push({ id: col.id, slug: col.slug, name: col.name, converted });
  }

  return {
    success: true,
    data: {
      dry_run: false,
      total_converted: totalConverted,
      columns: results
    }
  };
}

async function handleColumnsValidateExpression(
  ctx: MCPAuthContext,
  params: Record<string, unknown>
): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const [columns, topics, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);
  const parsedPolicy = parseValidatedPolicy(gradebook.grading_policy);
  const policyTopics = toPolicyTopics(topics);
  let nowMs: number | undefined;
  if (typeof params.now === "string" && params.now.trim()) {
    const parsed = Date.parse(params.now.trim());
    if (!Number.isFinite(parsed)) {
      throw new CLICommandError(`Invalid now timestamp "${params.now}"`, 400);
    }
    nowMs = parsed;
  }

  let currentColId = -1;
  let currentCol: GradebookColumnRow | null = null;
  let scoreExpr = typeof params.score_expression === "string" ? params.score_expression : null;
  let renderExpr = typeof params.render_expression === "string" ? params.render_expression : null;

  if (params.column !== undefined && params.column !== null) {
    currentCol = resolveSingleColumn(columns, params.column as string | number);
    currentColId = currentCol.id;
    if (scoreExpr === null) scoreExpr = currentCol.score_expression;
    if (renderExpr === null) renderExpr = currentCol.render_expression;
  }

  const effectivePrefix =
    typeof params.expression_prefix === "string"
      ? params.expression_prefix
      : params.expression_prefix === null
        ? null
        : gradebook.expression_prefix;

  // Optional scale validation (falls back to the selected column's scale when omitted)
  let effectiveScale: ColumnScaleV1 | null = null;
  let scaleValid = true;
  let scaleErrors: string[] = [];
  if ("scale" in params) {
    if (params.scale !== null && params.scale !== undefined) {
      const check = validateColumnScale(params.scale);
      scaleValid = check.valid;
      scaleErrors = check.errors;
      effectiveScale = check.value;
    }
  } else if (currentCol?.scale) {
    const check = validateColumnScale(currentCol.scale);
    if (check.valid) effectiveScale = check.value;
  }

  // Parse optional cell overrides (`Record<slug, RawCellInput>`)
  const parsedOverrides = new Map<string, NormalizedCellOverride>();
  if (params.overrides && typeof params.overrides === "object" && !Array.isArray(params.overrides)) {
    for (const [slug, rawVal] of Object.entries(params.overrides as Record<string, RawCellInput>)) {
      try {
        parsedOverrides.set(slug, parseRawCellInput(rawVal, `overrides.${slug}`));
      } catch (err) {
        throw new CLICommandError(err instanceof Error ? err.message : String(err), 400);
      }
    }
  }

  // Parse optional test cases (bounded to prevent excessive CPU usage)
  const rawCases = Array.isArray(params.cases) ? (params.cases as ExpressionTestCaseInput[]) : [];
  if (rawCases.length > MAX_EXPRESSION_CASES) {
    throw new CLICommandError(`Too many test cases (${rawCases.length}); maximum is ${MAX_EXPRESSION_CASES}`, 400);
  }

  // Merge synthetic assignment slugs from cases so `assignments("...")` globs resolve cleanly
  const allAssignments = [...assignments.map((a) => ({ id: a.id, slug: a.slug }))];
  const seenAssignSlugs = new Set(allAssignments.map((a) => a.slug).filter((s): s is string => Boolean(s)));
  let nextSyntheticAssignId = 100000;
  for (const tc of rawCases) {
    if (tc?.assignments && typeof tc.assignments === "object") {
      for (const slug of Object.keys(tc.assignments)) {
        if (!seenAssignSlugs.has(slug)) {
          seenAssignSlugs.add(slug);
          allAssignments.push({ id: nextSyntheticAssignId++, slug });
        }
      }
    }
  }

  const depResult = extractAndValidateDependencies(
    scoreExpr,
    currentColId,
    columns.map((c) => ({
      id: c.id,
      slug: c.slug,
      topic_id: c.topic_id,
      dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null,
      score_expression: c.score_expression,
      instructor_only: c.instructor_only
    })),
    allAssignments,
    effectivePrefix,
    { gradingPolicy: parsedPolicy, topics: policyTopics }
  );

  const renderResult = validateRenderExpression(renderExpr, effectivePrefix);

  const view: "private" | "public" = params.view === "public" ? "public" : "private";
  const isPrivate = view === "private";
  const includeTrace = Boolean(params.trace);
  const colById = new Map(columns.map((c) => [c.id, c]));
  const maxScoreForRender =
    typeof params.max_score === "number" ? params.max_score : currentCol ? (currentCol.max_score ?? 100) : 100;
  const renderer =
    renderExpr && renderResult.valid
      ? compileRenderExpressionWithResult(renderExpr, effectivePrefix, parsedPolicy)
      : null;

  const compiledPolicyForEval = parsedPolicy
    ? compileGradingPolicy(
        parsedPolicy,
        columns.map((c) => ({
          id: c.id,
          slug: c.slug,
          name: c.name,
          max_score: c.max_score,
          is_locked: c.is_locked,
          closes_at: c.closes_at,
          optional_for_completeness: c.optional_for_completeness,
          topic_id: c.topic_id,
          attempt_number: c.attempt_number,
          scale: c.scale,
          unavailable: !isPrivate && Boolean(c.instructor_only) && !Boolean(c.released)
        })),
        undefined,
        policyTopics
      )
    : null;
  const makePolicyEvaluator = (cells: StudentCellForEval[]) =>
    compiledPolicyForEval && parsedPolicy
      ? (mode: string) => {
          const vals: Record<string, GradingPolicyStudentValue> = {};
          for (const c of cells) {
            vals[c.column_slug] = {
              score: c.score_override ?? c.score,
              score_override: c.score_override,
              is_missing: c.is_missing,
              is_excused: c.is_excused
            };
          }
          const ev = compiledPolicyForEval(vals, {
            now: nowMs !== undefined ? new Date(nowMs) : undefined,
            topics: policyTopics
          });
          const grade =
            mode === "highest_reachable"
              ? ev.headlineGrade
              : mode === "without_bonuses" || mode === "base_highest_reachable"
                ? ev.baseHeadlineGrade
                : mode === "earned_pre_cap"
                  ? ev.earnedPreCapGrade
                  : ev.earnedGrade;
          const rank = policyGradeToNumericRank(parsedPolicy, grade);
          return rank === null ? undefined : rank;
        }
      : undefined;

  // Optional standalone render / scale preview for a literal score (`--score <n>`)
  let renderPreview: {
    score: number;
    rendered: string | null;
    scale_label: string | null;
    error?: string | null;
  } | null = null;
  if (typeof params.score === "number" && Number.isFinite(params.score)) {
    const scaleLabel = effectiveScale ? lookupScaleLabel(effectiveScale, params.score) : null;
    if (renderer) {
      const renderOut = renderer({
        score: params.score,
        score_override: null,
        is_missing: false,
        max_score: maxScoreForRender
      });
      renderPreview = {
        score: params.score,
        rendered: renderOut.rendered,
        scale_label: scaleLabel,
        ...(renderOut.error ? { error: renderOut.error } : {})
      };
    } else {
      renderPreview = {
        score: params.score,
        rendered: scaleLabel,
        scale_label: scaleLabel
      };
    }
  }

  // Optional dry-run evaluation against specific students, a bounded sample, or synthetic overrides
  const evaluations: Array<{
    student_id: string;
    name: string | null;
    email: string | null;
    source: "roster" | "synthetic";
    score: number | null;
    rendered?: string | null;
    scale_label?: string | null;
    missing_columns: string[];
    error: string | null;
    line_results?: LineTraceEntry[];
  }> = [];

  const studentFilters = Array.isArray(params.students)
    ? (params.students as string[])
    : typeof params.student === "string" && params.student.trim()
      ? [params.student.trim()]
      : [];
  const sampleCount =
    typeof params.sample === "number" && params.sample > 0 ? Math.min(Math.floor(params.sample), 25) : 0;

  if (depResult.valid && scoreExpr && (studentFilters.length > 0 || sampleCount > 0)) {
    const roster = await fetchClassRoster(supabase, classData.id, { includeDropped: false });
    let evalStudents: RosterStudent[];
    if (studentFilters.length > 0) {
      const { matched, unmatched } = matchStudentIdentifiers(roster, studentFilters);
      if (unmatched.length > 0) {
        throw new CLICommandError(`Unknown student(s): ${unmatched.join(", ")}`, 404);
      }
      evalStudents = matched.slice(0, 25);
    } else {
      evalStudents = roster.slice(0, sampleCount);
    }

    // The whole prefix runs with the expression, so load what its other statements read as well.
    const loadIds = previewLoadIds(depResult);
    const depColIds = loadIds.gradebook_columns;

    if (evalStudents.length > 0) {
      const studentIds = evalStudents.map((s) => s.student_id);
      // Production resolves instructor_only dependency columns from their private rows even
      // during public calculations; fetch the matching privacy row for each dependency column.
      const normalDepIds = isPrivate ? depColIds : depColIds.filter((id) => !Boolean(colById.get(id)?.instructor_only));
      const instructorOnlyDepIds = isPrivate ? [] : depColIds.filter((id) => Boolean(colById.get(id)?.instructor_only));

      const selectCellCols =
        "student_id, gradebook_column_id, score, score_override, is_missing, is_excused, is_droppable, is_private, released";
      type PreviewCellRow = {
        student_id: string;
        gradebook_column_id: number;
        score: number | null;
        score_override: number | null;
        is_missing: boolean;
        is_excused: boolean;
        is_droppable: boolean;
        is_private: boolean;
        released: boolean;
      };

      const [normalCellRows, instructorOnlyCellRows] = await Promise.all([
        normalDepIds.length > 0
          ? pageAll<PreviewCellRow>(
              () =>
                supabase
                  .from("gradebook_column_students")
                  .select(selectCellCols)
                  .eq("class_id", classData.id)
                  .eq("is_private", isPrivate)
                  .in("student_id", studentIds)
                  .in("gradebook_column_id", normalDepIds)
                  .order("id", { ascending: true }),
              "Failed to load cells for expression preview"
            )
          : Promise.resolve([]),
        instructorOnlyDepIds.length > 0
          ? pageAll<PreviewCellRow>(
              () =>
                supabase
                  .from("gradebook_column_students")
                  .select(selectCellCols)
                  .eq("class_id", classData.id)
                  .eq("is_private", true)
                  .in("student_id", studentIds)
                  .in("gradebook_column_id", instructorOnlyDepIds)
                  .order("id", { ascending: true }),
              "Failed to load instructor-only dependency cells for expression preview"
            )
          : Promise.resolve([])
      ]);
      const cellRows = [...normalCellRows, ...instructorOnlyCellRows];

      // assignments(...) dependencies read the same view the recalculation's assignment
      // dependency source reads, through the same row conversion (rowEvaluation.ts).
      const depAssignmentIds = loadIds.assignments;
      const assignmentRows = (depAssignmentIds.length > 0
        ? await pageAll(
            () =>
              supabase
                .from("submissions_with_reviews_by_round_for_assignment")
                .select(
                  "assignment_id, class_id, student_private_profile_id, assignment_slug, scores_by_round_private, scores_by_round_public, individual_scores, per_student_grading_totals"
                )
                .eq("class_id", classData.id)
                .in("assignment_id", depAssignmentIds)
                .in("student_private_profile_id", studentIds)
                .order("assignment_id", { ascending: true })
                .order("student_private_profile_id", { ascending: true }),
            "Failed to load assignment scores for expression preview"
          )
        : []) as unknown as AssignmentReviewsByRoundRow[];
      const depAssignments = assignments
        .filter((a) => depAssignmentIds.includes(a.id))
        .map((a) => ({ id: a.id, slug: a.slug }));

      const byStudent = new Map<string, Map<string, StudentCellForEval>>();
      for (const r of cellRows) {
        const col = colById.get(r.gradebook_column_id);
        if (!col) continue;
        const map = byStudent.get(r.student_id) ?? new Map<string, StudentCellForEval>();
        map.set(col.slug, {
          column_id: col.id,
          column_slug: col.slug,
          // Production reads a null max_score as 0 (mean/drop_lowest then skip the cell).
          max_score: col.max_score ?? 0,
          instructor_only: Boolean(col.instructor_only),
          optional_for_completeness: Boolean(col.optional_for_completeness),
          score_expression: col.score_expression ?? null,
          score: r.score,
          score_override: r.score_override,
          is_missing: r.is_missing,
          is_excused: r.is_excused,
          is_droppable: r.is_droppable,
          is_private: r.is_private,
          is_locked: Boolean(col.is_locked),
          closes_at: col.closes_at ?? null,
          released: r.released
        });
        byStudent.set(r.student_id, map);
      }

      const compiledEval = createStudentExpressionEvaluator(
        scoreExpr,
        columns.map((c) => c.slug),
        depAssignments,
        effectivePrefix,
        classData.id
      );

      for (const student of evalStudents) {
        const cellMap = new Map(byStudent.get(student.student_id) ?? []);
        // Layer any --override values on top of the student's real cells
        for (const [slug, ov] of parsedOverrides.entries()) {
          const existing = cellMap.get(slug);
          if (existing) {
            cellMap.set(slug, applyOverrideToCell(existing, ov));
          } else {
            const col = columns.find((c) => c.slug === slug);
            if (col) {
              cellMap.set(
                slug,
                applyOverrideToCell(
                  {
                    column_id: col.id,
                    column_slug: col.slug,
                    max_score: col.max_score ?? 0,
                    instructor_only: Boolean(col.instructor_only),
                    optional_for_completeness: Boolean(col.optional_for_completeness),
                    score: null,
                    score_override: null,
                    is_missing: false,
                    is_excused: false,
                    is_droppable: true,
                    is_private: Boolean(col.instructor_only) ? true : isPrivate,
                    is_locked: Boolean(col.is_locked),
                    closes_at: col.closes_at ?? null
                  },
                  ov
                )
              );
            }
          }
        }

        const studentCells = Array.from(cellMap.values());
        const res = compiledEval.evaluate(studentCells, {
          class_id: classData.id,
          student_id: student.student_id,
          is_private: isPrivate,
          include_trace: includeTrace,
          nowMs,
          evaluateGradingPolicy: makePolicyEvaluator(studentCells),
          assignments: depAssignments,
          assignmentRows: assignmentRows.filter((r) => r.student_private_profile_id === student.student_id)
        });
        const scaleLabel = effectiveScale ? lookupScaleLabel(effectiveScale, res.score) : null;
        let rendered: string | null = scaleLabel;
        let combinedError = res.error;
        if (renderer && res.error === null) {
          const renderOut = renderer({
            score: res.score,
            score_override: null,
            is_missing: res.score === null,
            max_score: maxScoreForRender
          });
          rendered = renderOut.rendered;
          if (renderOut.error) {
            combinedError = renderOut.error;
          }
        }

        evaluations.push({
          student_id: student.student_id,
          name: student.name,
          email: student.email,
          source: "roster",
          score: res.score,
          ...(rendered !== null ? { rendered } : {}),
          ...(scaleLabel !== null ? { scale_label: scaleLabel } : {}),
          missing_columns: res.missing_columns,
          error: combinedError,
          ...(res.line_results ? { line_results: res.line_results } : {})
        });
      }
    }
  } else if (depResult.valid && scoreExpr && parsedOverrides.size > 0 && rawCases.length === 0) {
    // Pure synthetic single-student evaluation from --override / --inputs-file
    const syntheticCells: StudentCellForEval[] = columns.map((col) => {
      const base: StudentCellForEval = {
        column_id: col.id,
        column_slug: col.slug,
        max_score: col.max_score ?? 0,
        instructor_only: Boolean(col.instructor_only),
        optional_for_completeness: Boolean(col.optional_for_completeness),
        score: null,
        score_override: null,
        is_missing: false,
        is_excused: false,
        is_droppable: true,
        is_private: Boolean(col.instructor_only) ? true : isPrivate,
        is_locked: Boolean(col.is_locked),
        closes_at: col.closes_at ?? null
      };
      const ov = parsedOverrides.get(col.slug);
      return ov ? applyOverrideToCell(base, ov) : base;
    });
    const res = evaluateScoreExpressionForStudent(scoreExpr, syntheticCells, effectivePrefix, {
      class_id: classData.id,
      student_id: "synthetic",
      is_private: isPrivate,
      include_trace: includeTrace,
      nowMs,
      evaluateGradingPolicy: makePolicyEvaluator(syntheticCells),
      assignments: allAssignments
    });
    const scaleLabel = effectiveScale ? lookupScaleLabel(effectiveScale, res.score) : null;
    let rendered: string | null = scaleLabel;
    let combinedError = res.error;
    if (renderer && res.error === null) {
      const renderOut = renderer({
        score: res.score,
        score_override: null,
        is_missing: res.score === null,
        max_score: maxScoreForRender
      });
      rendered = renderOut.rendered;
      if (renderOut.error) {
        combinedError = renderOut.error;
      }
    }
    evaluations.push({
      student_id: "synthetic",
      name: "Synthetic inputs",
      email: null,
      source: "synthetic",
      score: res.score,
      ...(rendered !== null ? { rendered } : {}),
      ...(scaleLabel !== null ? { scale_label: scaleLabel } : {}),
      missing_columns: res.missing_columns,
      error: combinedError,
      ...(res.line_results ? { line_results: res.line_results } : {})
    });
  }

  const normalizedScoreExpr = normalizeExpression(scoreExpr);
  if (params.cases !== undefined) {
    if (!Array.isArray(params.cases) || rawCases.length === 0) {
      throw new CLICommandError("cases must be a non-empty array of test cases", 400);
    }
    if (!normalizedScoreExpr) {
      throw new CLICommandError(
        "Cannot run --cases without a non-empty score expression (pass --score-expression or --column referencing a calculated column).",
        400
      );
    }
  }
  let caseResults: ReturnType<typeof evaluateExpressionTestCases> = [];
  if (depResult.valid && normalizedScoreExpr && rawCases.length > 0) {
    try {
      caseResults = evaluateExpressionTestCases(
        normalizedScoreExpr,
        rawCases,
        columns.map((c) => ({
          id: c.id,
          slug: c.slug,
          max_score: c.max_score,
          is_locked: c.is_locked,
          closes_at: c.closes_at,
          instructor_only: c.instructor_only,
          optional_for_completeness: c.optional_for_completeness,
          topic_id: c.topic_id,
          attempt_number: c.attempt_number,
          scale: c.scale
        })),
        {
          expressionPrefix: effectivePrefix,
          renderExpression: renderExpr && renderResult.valid ? renderExpr : null,
          scale: effectiveScale,
          gradingPolicy: parsedPolicy,
          topics: policyTopics,
          nowMs,
          maxScoreForRender,
          includeTrace,
          defaultView: view,
          existingAssignments: allAssignments
        }
      );
    } catch (err) {
      throw new CLICommandError(err instanceof Error ? err.message : String(err), 400);
    }
  }

  const casesFailed = caseResults.filter((c) => !c.passed).length;

  return {
    success: true,
    data: {
      valid: depResult.valid && renderResult.valid && scaleValid,
      view,
      score_expression: depResult,
      render_expression: renderResult,
      ...(scaleErrors.length > 0 ? { scale_errors: scaleErrors } : {}),
      ...(renderPreview ? { render_preview: renderPreview } : {}),
      evaluations,
      ...(caseResults.length > 0
        ? {
            cases: caseResults,
            cases_summary: {
              total: caseResults.length,
              passed: caseResults.length - casesFailed,
              failed: casesFailed,
              all_passed: casesFailed === 0
            }
          }
        : {})
    }
  };
}

// ---------------------------------------------------------------------------
// 5. Column Groups
// ---------------------------------------------------------------------------

async function handleGroupsList(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const [groups, columns] = await Promise.all([
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);

  const colById = new Map(columns.map((c) => [c.id, c]));
  const membersByGroup = new Map<number, GradebookColumnRow[]>();
  for (const c of columns) {
    if (c.group_id != null) {
      const list = membersByGroup.get(c.group_id) ?? [];
      list.push(c);
      membersByGroup.set(c.group_id, list);
    }
  }

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      feature_enabled: getGradebookFeatureFlags(classData)["gradebook-column-groups"],
      groups: groups.map((g) => {
        const members = membersByGroup.get(g.id) ?? [];
        const summaryCol = g.summary_column_id != null ? (colById.get(g.summary_column_id) ?? null) : null;
        return {
          id: g.id,
          name: g.name,
          summary_column_id: g.summary_column_id,
          summary_column_slug: summaryCol?.slug ?? null,
          collapsed_mode: g.collapsed_mode,
          column_count: members.length,
          columns: members.map((m) => ({ id: m.id, slug: m.slug, name: m.name, sort_order: m.sort_order }))
        };
      }),
      ungrouped_count: columns.filter((c) => c.group_id === null).length
    }
  };
}

async function handleGroupsCreate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  const name = typeof params.name === "string" ? params.name.trim() : "";
  const selectors = Array.isArray(params.columns) ? (params.columns as Array<string | number>) : [];
  const dryRun = Boolean(params.dry_run);
  if (!name) throw new CLICommandError("name is required", 400);
  if (selectors.length === 0) throw new CLICommandError("A group needs at least one column (--columns)", 400);

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const targets = resolveColumnSelectorsOrThrow(columns, selectors);

  let summaryCol: GradebookColumnRow | null = null;
  if (params.summary_column !== undefined && params.summary_column !== null && String(params.summary_column).trim()) {
    summaryCol = resolveSingleColumn(columns, params.summary_column as string | number);
  }
  let collapsedMode: GroupCollapsedMode = "auto";
  if (params.collapsed_mode !== undefined && params.collapsed_mode !== null) {
    if (
      typeof params.collapsed_mode !== "string" ||
      !(COLLAPSED_MODES as readonly string[]).includes(params.collapsed_mode)
    ) {
      throw new CLICommandError(`collapsed_mode must be one of ${COLLAPSED_MODES.join(", ")}`, 400);
    }
    collapsedMode = params.collapsed_mode as GroupCollapsedMode;
  }

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        name,
        summary_column_id: summaryCol?.id ?? null,
        summary_column_slug: summaryCol?.slug ?? null,
        collapsed_mode: collapsedMode,
        columns: targets.map((c) => ({ id: c.id, slug: c.slug, name: c.name }))
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { data, error } = await userClient.rpc("gradebook_column_group_create", {
    p_gradebook_id: gradebook.id,
    p_name: name,
    p_column_ids: targets.map((c) => c.id)
  });
  if (error) throw new CLICommandError(`Failed to create column group: ${error.message}`, 400);
  const groupId = Number(data);

  if (summaryCol !== null || collapsedMode !== "auto") {
    const { error: metaErr } = await supabase
      .from("gradebook_column_groups")
      .update({
        summary_column_id: summaryCol?.id ?? null,
        collapsed_mode: collapsedMode
      })
      .eq("id", groupId)
      .eq("gradebook_id", gradebook.id);
    if (metaErr) {
      throw new CLICommandError(
        `Group created (id=${groupId}), but failed to set summary_column/collapsed_mode: ${metaErr.message}`,
        500
      );
    }
  }

  return {
    success: true,
    data: {
      dry_run: false,
      group: {
        id: groupId,
        name,
        summary_column_id: summaryCol?.id ?? null,
        summary_column_slug: summaryCol?.slug ?? null,
        collapsed_mode: collapsedMode,
        columns: targets.map((c) => ({ id: c.id, slug: c.slug, name: c.name }))
      }
    }
  };
}

async function handleGroupsUpdate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  if (params.group === undefined || params.group === null) throw new CLICommandError("group is required", 400);
  const dryRun = Boolean(params.dry_run);

  const [groups, columns] = await Promise.all([
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);
  const group = resolveSingleGroup(groups, params.group as string | number);
  const colById = new Map(columns.map((c) => [c.id, c]));

  const updates: Partial<Database["public"]["Tables"]["gradebook_column_groups"]["Update"]> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};

  if (typeof params.name === "string") {
    const trimmed = params.name.trim();
    if (!trimmed) throw new CLICommandError("Group name cannot be blank", 400);
    if (trimmed !== group.name) {
      updates.name = trimmed;
      changes.name = { from: group.name, to: trimmed };
    }
  }

  if (params.clear_summary_column === true) {
    if (group.summary_column_id !== null) {
      updates.summary_column_id = null;
      changes.summary_column = { from: colById.get(group.summary_column_id)?.slug ?? null, to: null };
    }
  } else if ("summary_column" in params) {
    if (params.summary_column === null) {
      if (group.summary_column_id !== null) {
        updates.summary_column_id = null;
        changes.summary_column = { from: colById.get(group.summary_column_id)?.slug ?? null, to: null };
      }
    } else if (String(params.summary_column).trim()) {
      const col = resolveSingleColumn(columns, params.summary_column as string | number);
      if (col.id !== group.summary_column_id) {
        updates.summary_column_id = col.id;
        changes.summary_column = {
          from: group.summary_column_id != null ? (colById.get(group.summary_column_id)?.slug ?? null) : null,
          to: col.slug
        };
      }
    }
  }

  if (params.collapsed_mode !== undefined && params.collapsed_mode !== null) {
    if (
      typeof params.collapsed_mode !== "string" ||
      !(COLLAPSED_MODES as readonly string[]).includes(params.collapsed_mode)
    ) {
      throw new CLICommandError(`collapsed_mode must be one of ${COLLAPSED_MODES.join(", ")}`, 400);
    }
    if (params.collapsed_mode !== group.collapsed_mode) {
      updates.collapsed_mode = params.collapsed_mode;
      changes.collapsed_mode = { from: group.collapsed_mode, to: params.collapsed_mode };
    }
  }

  if (Object.keys(updates).length === 0) {
    return { success: true, data: { dry_run: dryRun, updated: false, changes: {}, group } };
  }
  if (dryRun) {
    return {
      success: true,
      data: { dry_run: true, updated: false, group: { id: group.id, name: group.name }, changes }
    };
  }

  const { data, error } = await supabase
    .from("gradebook_column_groups")
    .update(updates)
    .eq("id", group.id)
    .eq("gradebook_id", gradebook.id)
    .select("*")
    .single();
  if (error) throw new CLICommandError(`Failed to update group: ${error.message}`, 400);

  return { success: true, data: { dry_run: false, updated: true, changes, group: data } };
}

async function handleGroupsRename(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  if (params.group === undefined || params.group === null) throw new CLICommandError("group is required", 400);
  const newName = typeof params.name === "string" ? params.name.trim() : "";
  if (!newName) throw new CLICommandError("name is required", 400);
  const dryRun = Boolean(params.dry_run);

  const groups = await fetchGradebookGroups(supabase, gradebook.id);
  const group = resolveSingleGroup(groups, params.group as string | number);

  if (dryRun) {
    return { success: true, data: { dry_run: true, id: group.id, from: group.name, to: newName } };
  }

  const { data, error } = await supabase
    .from("gradebook_column_groups")
    .update({ name: newName })
    .eq("id", group.id)
    .eq("gradebook_id", gradebook.id)
    .select("*")
    .single();
  if (error) throw new CLICommandError(`Failed to rename group: ${error.message}`, 400);

  return { success: true, data: { dry_run: false, group: data } };
}

async function handleGroupsDelete(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  if (params.group === undefined || params.group === null) throw new CLICommandError("group is required", 400);
  const dryRun = Boolean(params.dry_run);

  const [groups, columns] = await Promise.all([
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);
  const group = resolveSingleGroup(groups, params.group as string | number);
  const members = columns.filter((c) => c.group_id === group.id).map((c) => ({ id: c.id, slug: c.slug }));

  if (dryRun) {
    return {
      success: true,
      data: { dry_run: true, group: { id: group.id, name: group.name }, would_ungroup: members }
    };
  }

  const { error } = await supabase
    .from("gradebook_column_groups")
    .delete()
    .eq("id", group.id)
    .eq("gradebook_id", gradebook.id);
  if (error) throw new CLICommandError(`Failed to delete group: ${error.message}`, 500);

  return { success: true, data: { dry_run: false, deleted: { id: group.id, name: group.name }, ungrouped: members } };
}

async function handleGroupsSetColumns(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  const selectors = Array.isArray(params.columns) ? (params.columns as Array<string | number>) : [];
  const dryRun = Boolean(params.dry_run);
  const ungroup = params.group === null || params.ungroup === true;

  const [groups, columns] = await Promise.all([
    fetchGradebookGroups(supabase, gradebook.id),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);

  const targetGroup = ungroup ? null : resolveSingleGroup(groups, params.group as string | number);
  const targets = resolveColumnSelectorsOrThrow(columns, selectors);

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        group: targetGroup ? { id: targetGroup.id, name: targetGroup.name } : null,
        columns: targets.map((c) => ({ id: c.id, slug: c.slug }))
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { error } = await userClient.rpc("gradebook_columns_set_group", {
    p_column_ids: targets.map((c) => c.id),
    p_group_id: (targetGroup?.id ?? null) as unknown as number
  });
  if (error) throw new CLICommandError(`Failed to update column group membership: ${error.message}`, 400);

  return {
    success: true,
    data: {
      dry_run: false,
      group: targetGroup ? { id: targetGroup.id, name: targetGroup.name } : null,
      columns: targets.map((c) => ({ id: c.id, slug: c.slug }))
    }
  };
}

async function handleGroupsAutoGroupPreview(
  ctx: MCPAuthContext,
  params: Record<string, unknown>
): Promise<CLIResponse> {
  const { gradebook } = await loadGradebookContext(ctx, params);
  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { data, error } = await userClient.rpc("gradebook_columns_auto_group_preview", {
    p_gradebook_id: gradebook.id
  });
  if (error) throw new CLICommandError(`Failed to preview auto-group plan: ${error.message}`, 500);
  return { success: true, data: { plan: data } };
}

async function handleGroupsAutoGroup(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { gradebook } = await loadGradebookContext(ctx, params);
  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { data, error } = await userClient.rpc("gradebook_columns_auto_group", {
    p_gradebook_id: gradebook.id
  });
  if (error) throw new CLICommandError(`Failed to auto-group columns: ${error.message}`, 500);
  return { success: true, data: { groups_created: Number(data ?? 0) } };
}

// ---------------------------------------------------------------------------
// 6. Topics
// ---------------------------------------------------------------------------

async function handleTopicsList(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const [topics, columns] = await Promise.all([
    fetchGradebookTopics(supabase, gradebook.id),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);
  const colById = new Map(columns.map((c) => [c.id, c]));

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      feature_enabled: getGradebookFeatureFlags(classData)["gradebook-topics"],
      topics: topics.map((t) => {
        const standing = t.standing_column_id != null ? (colById.get(t.standing_column_id) ?? null) : null;
        const attempts = columns
          .filter((c) => c.topic_id === t.id)
          .sort((a, b) => (a.attempt_number ?? 0) - (b.attempt_number ?? 0))
          .map((c) => ({ id: c.id, slug: c.slug, name: c.name, attempt_number: c.attempt_number }));
        return {
          id: t.id,
          name: t.name,
          standing_column_id: t.standing_column_id,
          standing_column_slug: standing?.slug ?? null,
          standing_column_name: standing?.name ?? null,
          standing_rule: t.standing_rule,
          attempts
        };
      })
    }
  };
}

async function handleTopicsCreate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  const name = typeof params.name === "string" ? params.name.trim() : "";
  if (!name) throw new CLICommandError("name is required", 400);
  const dryRun = Boolean(params.dry_run);

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const rawAttempts = Array.isArray(params.attempts)
    ? (params.attempts as Array<{ column: string | number; attempt_number?: number | null }>)
    : [];
  const resolvedAttempts = rawAttempts.map((a) => ({
    column: resolveSingleColumn(columns, a.column),
    attempt_number: a.attempt_number ?? null
  }));
  // The topic and each attempt are separate writes, so refuse anything the attempt writes would
  // reject before the first one: a later failure would leave a half-built topic behind. Attempts
  // without a number get one here, by the rule gradebook_columns_set_topic applies at write time
  // (highest number so far + 1, in list order), and every attempt is then sent with its number, so
  // an automatic number cannot collide with an explicit one listed later.
  const seenColumns = new Set<number>();
  let highest = 0;
  const numbered = new Map<number, string>();
  /** Columns whose number was assigned automatically, so a collision can explain the numbering rule. */
  const autoNumbered = new Set<string>();
  for (const a of resolvedAttempts) {
    if (seenColumns.has(a.column.id)) {
      throw new CLICommandError(`Column "${a.column.slug}" is listed more than once; nothing was created.`, 400);
    }
    seenColumns.add(a.column.id);
    let n = a.attempt_number;
    if (n === null) {
      n = highest + 1;
    } else if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 2147483647) {
      throw new CLICommandError(
        `Attempt number for "${a.column.slug}" must be a whole number from 1 to 2147483647 (got ${String(n)}); nothing was created.`,
        400
      );
    }
    if (n > 2147483647) {
      throw new CLICommandError(
        `Automatic attempt number for "${a.column.slug}" would exceed 2147483647; nothing was created.`,
        400
      );
    }
    const holder = numbered.get(n);
    if (holder !== undefined) {
      throw new CLICommandError(
        `Attempt number ${n} would be used by both "${holder}" and "${a.column.slug}"` +
          (a.attempt_number === null || autoNumbered.has(holder)
            ? " (attempts without a number take the next number after the highest so far, in list order)"
            : "") +
          "; nothing was created.",
        400
      );
    }
    numbered.set(n, a.column.slug);
    if (a.attempt_number === null) autoNumbered.add(a.column.slug);
    a.attempt_number = n;
    highest = Math.max(highest, n);
  }

  const standingCol =
    params.standing_column !== undefined && params.standing_column !== null
      ? resolveSingleColumn(columns, params.standing_column as string | number)
      : null;
  const standingRule =
    params.standing_rule === "best" || params.standing_rule === "latest" ? params.standing_rule : null;
  if (params.standing_rule !== undefined && params.standing_rule !== null && standingRule === null) {
    throw new CLICommandError('standing_rule must be "best" or "latest"', 400);
  }

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        name,
        attempts: resolvedAttempts.map((a) => ({ slug: a.column.slug, attempt_number: a.attempt_number })),
        standing_column: standingCol?.slug ?? null,
        standing_rule: standingRule
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { data: topicIdRaw, error } = await userClient.rpc("gradebook_topic_create", {
    p_gradebook_id: gradebook.id,
    p_name: name
  });
  if (error) throw new CLICommandError(`Failed to create topic: ${error.message}`, 400);
  const topicId = Number(topicIdRaw);

  for (const att of resolvedAttempts) {
    const { error: attErr } = await userClient.rpc("gradebook_columns_set_topic", {
      p_column_id: att.column.id,
      p_topic_id: topicId,
      p_attempt_number: att.attempt_number as unknown as number
    });
    if (attErr)
      throw new CLICommandError(
        `Topic created (id=${topicId}), but failed to set attempt "${att.column.slug}": ${attErr.message}`,
        400
      );
  }

  let finalStandingId: number | null = standingCol?.id ?? null;
  if (standingCol || standingRule) {
    const { data: sId, error: sErr } = await userClient.rpc("gradebook_topic_set_standing", {
      p_topic_id: topicId,
      p_standing_column_id: (standingCol?.id ?? null) as unknown as number,
      p_rule: standingRule as unknown as string
    });
    if (sErr)
      throw new CLICommandError(`Topic created (id=${topicId}), but failed to set standing: ${sErr.message}`, 400);
    finalStandingId = sId != null ? Number(sId) : null;
  }

  return {
    success: true,
    data: {
      dry_run: false,
      topic: { id: topicId, name, standing_column_id: finalStandingId, standing_rule: standingRule }
    }
  };
}

async function handleTopicsRename(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  if (params.topic === undefined || params.topic === null) throw new CLICommandError("topic is required", 400);
  const newName = typeof params.name === "string" ? params.name.trim() : "";
  if (!newName) throw new CLICommandError("name is required", 400);
  const dryRun = Boolean(params.dry_run);

  const topics = await fetchGradebookTopics(supabase, gradebook.id);
  const topic = resolveSingleTopic(topics, params.topic as string | number);

  if (dryRun) {
    return { success: true, data: { dry_run: true, id: topic.id, from: topic.name, to: newName } };
  }

  const { data, error } = await supabase
    .from("gradebook_topics")
    .update({ name: newName })
    .eq("id", topic.id)
    .eq("gradebook_id", gradebook.id)
    .select("*")
    .single();
  if (error) throw new CLICommandError(`Failed to rename topic: ${error.message}`, 400);

  return { success: true, data: { dry_run: false, topic: data } };
}

async function handleTopicsDelete(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  if (params.topic === undefined || params.topic === null) throw new CLICommandError("topic is required", 400);
  const dryRun = Boolean(params.dry_run);

  const [topics, columns] = await Promise.all([
    fetchGradebookTopics(supabase, gradebook.id),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);
  const topic = resolveSingleTopic(topics, params.topic as string | number);
  const attempts = columns.filter((c) => c.topic_id === topic.id).map((c) => ({ id: c.id, slug: c.slug }));

  if (dryRun) {
    return {
      success: true,
      data: { dry_run: true, topic: { id: topic.id, name: topic.name }, would_clear_attempts: attempts }
    };
  }

  const { error } = await supabase
    .from("gradebook_topics")
    .delete()
    .eq("id", topic.id)
    .eq("gradebook_id", gradebook.id);
  if (error) throw new CLICommandError(`Failed to delete topic: ${error.message}`, 500);

  return {
    success: true,
    data: { dry_run: false, deleted: { id: topic.id, name: topic.name }, cleared_attempts: attempts }
  };
}

async function handleTopicsSetAttempt(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  if (params.column === undefined || params.column === null) throw new CLICommandError("column is required", 400);
  const dryRun = Boolean(params.dry_run);
  const clear = params.topic === null || params.clear === true;

  const [topics, columns] = await Promise.all([
    fetchGradebookTopics(supabase, gradebook.id),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);
  const col = resolveSingleColumn(columns, params.column as string | number);
  const topic = clear ? null : resolveSingleTopic(topics, params.topic as string | number);
  const attemptNumber =
    clear || params.attempt_number === undefined || params.attempt_number === null
      ? null
      : Number(params.attempt_number);

  if (
    attemptNumber !== null &&
    (!Number.isInteger(attemptNumber) || attemptNumber <= 0 || attemptNumber > 2147483647)
  ) {
    throw new CLICommandError("attempt_number must be a positive integer (at most 2147483647)", 400);
  }

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        column: { id: col.id, slug: col.slug },
        topic: topic ? { id: topic.id, name: topic.name } : null,
        attempt_number: attemptNumber
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { error } = await userClient.rpc("gradebook_columns_set_topic", {
    p_column_id: col.id,
    p_topic_id: (topic?.id ?? null) as unknown as number,
    p_attempt_number: attemptNumber as unknown as number
  });
  if (error) throw new CLICommandError(`Failed to set topic attempt: ${error.message}`, 400);

  const { data: refreshed } = await supabase
    .from("gradebook_columns")
    .select("id, slug, topic_id, attempt_number")
    .eq("id", col.id)
    .single();

  return { success: true, data: { dry_run: false, column: refreshed } };
}

async function handleTopicsSetStanding(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, gradebook } = await loadGradebookContext(ctx, params);
  if (params.topic === undefined || params.topic === null) throw new CLICommandError("topic is required", 400);
  const dryRun = Boolean(params.dry_run);

  const [topics, columns] = await Promise.all([
    fetchGradebookTopics(supabase, gradebook.id),
    fetchGradebookColumns(supabase, gradebook.id)
  ]);
  const topic = resolveSingleTopic(topics, params.topic as string | number);

  const standingCol =
    params.column !== undefined && params.column !== null
      ? resolveSingleColumn(columns, params.column as string | number)
      : null;

  const rawRule = params.rule;
  let rule: StandingRule = null;
  if (rawRule === "best" || rawRule === "latest") {
    rule = rawRule;
  } else if (rawRule !== undefined && rawRule !== null && rawRule !== "custom") {
    throw new CLICommandError('rule must be "best", "latest", or "custom"/null', 400);
  }

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        topic: { id: topic.id, name: topic.name },
        standing_column: standingCol ? { id: standingCol.id, slug: standingCol.slug } : null,
        standing_rule: rule,
        will_create_column: standingCol === null && rule !== null
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { data, error } = await userClient.rpc("gradebook_topic_set_standing", {
    p_topic_id: topic.id,
    p_standing_column_id: (standingCol?.id ?? null) as unknown as number,
    p_rule: rule as unknown as string
  });
  if (error) throw new CLICommandError(`Failed to set topic standing: ${error.message}`, 400);

  return {
    success: true,
    data: {
      dry_run: false,
      topic: { id: topic.id, name: topic.name },
      standing_column_id: data != null ? Number(data) : null,
      standing_rule: rule
    }
  };
}

async function handleTopicsSuggest(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { gradebook } = await loadGradebookContext(ctx, params);
  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { data, error } = await userClient.rpc("gradebook_topics_suggest", { p_gradebook_id: gradebook.id });
  if (error) throw new CLICommandError(`Failed to suggest topics: ${error.message}`, 500);
  return { success: true, data: { suggestion: data } };
}

async function handleTopicsApplySuggestion(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { gradebook } = await loadGradebookContext(ctx, params);
  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);

  let suggestion = params.suggestion as Json | undefined;
  if (!suggestion) {
    const { data, error } = await userClient.rpc("gradebook_topics_suggest", { p_gradebook_id: gradebook.id });
    if (error) throw new CLICommandError(`Failed to compute topic suggestions: ${error.message}`, 500);
    suggestion = data;
  }

  const conflicts = (suggestion as { conflicts?: unknown[] } | null)?.conflicts;
  if (Array.isArray(conflicts) && conflicts.length > 0) {
    throw new CLICommandError(
      `Cannot apply topic suggestion: ${conflicts.length} duplicate-attempt conflict(s) found. Export suggestion JSON, resolve conflicts, and pass --apply-file.`,
      409
    );
  }

  const { data, error } = await userClient.rpc("gradebook_topics_apply_suggestion", {
    p_gradebook_id: gradebook.id,
    p_suggestion: suggestion
  });
  if (error) throw new CLICommandError(`Failed to apply topic suggestions: ${error.message}`, 400);

  return { success: true, data: { topics_created: Number(data ?? 0) } };
}

// ---------------------------------------------------------------------------
// 7. Cells (paginated query + set-based bulk update)
// ---------------------------------------------------------------------------

async function handleCellsList(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);

  const view = params.view === "public" ? "public" : "private";
  const isPrivate = view === "private";
  // The query asks for limit + 1 rows to detect a next page, and PostgREST silently caps a
  // response at PAGE_SIZE rows, so the page itself must leave room for that lookahead row.
  const limit = Math.min(Math.max(Number(params.limit ?? 200) || 200, 1), PAGE_SIZE - 1);
  const cursor =
    typeof params.cursor === "number" && Number.isInteger(params.cursor) && params.cursor > 0 ? params.cursor : 0;
  const includeDropped = Boolean(params.include_dropped);

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const colById = new Map(columns.map((c) => [c.id, c]));

  let targetColumnIds: number[] | null = null;
  if (Array.isArray(params.columns) && params.columns.length > 0) {
    const matched = resolveColumnSelectorsOrThrow(columns, params.columns as Array<string | number>);
    targetColumnIds = matched.map((c) => c.id);
  }

  let targetStudentIds: string[] | null = null;
  const roster = await fetchClassRoster(supabase, classData.id, {
    includeDropped,
    includeSectionsAndTags: Boolean(params.section)
  });
  const studentById = new Map(roster.map((s) => [s.student_id, s]));

  if (typeof params.section === "string" && params.section.trim()) {
    const lower = params.section.trim().toLowerCase();
    targetStudentIds = roster
      .filter(
        (s) =>
          s.class_section?.toLowerCase() === lower ||
          s.lab_section?.toLowerCase() === lower ||
          String(s.class_section_id ?? "") === params.section ||
          String(s.lab_section_id ?? "") === params.section
      )
      .map((s) => s.student_id);
  }

  const studentFilters = Array.isArray(params.students)
    ? (params.students as string[])
    : typeof params.student === "string" && params.student.trim()
      ? [params.student.trim()]
      : [];
  if (studentFilters.length > 0) {
    const { matched, unmatched } = matchStudentIdentifiers(roster, studentFilters);
    if (unmatched.length > 0) throw new CLICommandError(`Unknown student(s): ${unmatched.join(", ")}`, 404);
    const matchedIds = new Set(matched.map((s) => s.student_id));
    targetStudentIds = targetStudentIds ? targetStudentIds.filter((id) => matchedIds.has(id)) : Array.from(matchedIds);
  }

  if (targetStudentIds !== null && targetStudentIds.length === 0) {
    return { success: true, data: { cells: [], next_cursor: null, has_more: false } };
  }
  if (targetStudentIds !== null && targetStudentIds.length > UUID_IN_BATCH_SIZE) {
    throw new CLICommandError(
      `Filtering by more than ${UUID_IN_BATCH_SIZE} students in cells.list is not supported; use "gradebook export" for large slices.`,
      400
    );
  }

  // Dropped (disabled) students keep their cells. Without a student filter, exclude them in the
  // database, through the student's role, so pages are not short or filled with nameless rows.
  const activeOnly = !includeDropped && targetStudentIds === null;
  const cellColumns =
    "id, gradebook_column_id, student_id, score, score_override, score_override_note, is_missing, is_excused, is_droppable, released, is_recalculating, incomplete_values, updated_at";
  const activeEmbed =
    "profiles!gradebook_column_students_student_id_fkey!inner(user_roles!user_roles_private_profile_id_fkey!inner(disabled, role, class_id))";
  let query = supabase
    .from("gradebook_column_students")
    // The select is chosen at runtime, which the typed select parser cannot follow; the
    // cell columns are the same either way, so read rows with the plain select's type.
    .select((activeOnly ? `${cellColumns}, ${activeEmbed}` : cellColumns) as typeof cellColumns)
    .eq("class_id", classData.id)
    .eq("gradebook_id", gradebook.id)
    .eq("is_private", isPrivate)
    .gt("id", cursor)
    .order("id", { ascending: true })
    .limit(limit + 1);

  if (targetColumnIds) query = query.in("gradebook_column_id", targetColumnIds);
  if (targetStudentIds) query = query.in("student_id", targetStudentIds);
  if (activeOnly) {
    query = query
      .eq("profiles.user_roles.disabled", false)
      .eq("profiles.user_roles.role", "student")
      .eq("profiles.user_roles.class_id", classData.id);
  }
  if (params.missing === true) query = query.eq("is_missing", true);
  if (params.excused === true) query = query.eq("is_excused", true);
  if (params.overridden === true) query = query.not("score_override", "is", null);
  if (typeof params.released === "boolean") query = query.eq("released", params.released);

  const { data: rows, error } = await query;
  if (error) throw new CLICommandError(`Failed to load gradebook cells: ${error.message}`, 500);

  const fetched = rows ?? [];
  const hasMore = fetched.length > limit;
  const page = hasMore ? fetched.slice(0, limit) : fetched;
  const nextCursor = hasMore && page.length > 0 ? page[page.length - 1]!.id : null;

  return {
    success: true,
    data: {
      view,
      cells: page.map((r) => {
        const col = colById.get(r.gradebook_column_id);
        const st = studentById.get(r.student_id);
        return {
          id: r.id,
          column_id: r.gradebook_column_id,
          column_slug: col?.slug ?? null,
          column_name: col?.name ?? null,
          student_id: r.student_id,
          student_name: st?.name ?? null,
          student_email: st?.email ?? null,
          student_sid: st?.sid ?? null,
          score: r.score,
          score_override: r.score_override,
          effective_score: r.score_override ?? r.score,
          score_override_note: r.score_override_note,
          is_missing: r.is_missing,
          is_excused: r.is_excused,
          is_droppable: r.is_droppable,
          released: r.released,
          is_recalculating: r.is_recalculating,
          incomplete_values: r.incomplete_values,
          updated_at: r.updated_at
        };
      }),
      next_cursor: nextCursor,
      has_more: hasMore
    }
  };
}

/** Cell fields a bulk update may write. Identity (column, student, class) never comes from a patch. */
const WRITABLE_CELL_FIELDS = [
  "score",
  "score_override",
  "score_override_note",
  "is_missing",
  "is_excused",
  "is_droppable",
  "released"
] as const;
type WritableCellField = (typeof WRITABLE_CELL_FIELDS)[number];
const WRITABLE_CELL_FIELD_SET = new Set<string>(WRITABLE_CELL_FIELDS);
const PATCH_KEYS = new Set<string>([...WRITABLE_CELL_FIELDS, "auto_route_score"]);
const UPDATE_KEYS = new Set<string>([
  ...PATCH_KEYS,
  "gradebook_column_id",
  "student_id",
  "expected",
  "only_if_missing"
]);
const MAX_REPORTED_CONFLICT_ROWS = 200;

type CellValues = Partial<Record<WritableCellField, number | string | boolean | null>>;

/**
 * Copies the writable cell fields of `source` into a fresh object after type-checking them.
 * Throws on any key outside `allowed`, so a patch cannot carry identity or unknown columns.
 */
function pickCellFields(source: Record<string, unknown>, label: string, allowed: Set<string>): Record<string, unknown> {
  const unknown = Object.keys(source).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new CLICommandError(`${label} has unsupported field(s): ${unknown.join(", ")}`, 400);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    switch (key) {
      case "score":
      case "score_override":
        if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
          throw new CLICommandError(`${label}.${key} must be a finite number or null`, 400);
        }
        break;
      case "score_override_note":
        if (value !== null && typeof value !== "string") {
          throw new CLICommandError(`${label}.${key} must be a string or null`, 400);
        }
        break;
      case "is_missing":
      case "is_excused":
      case "is_droppable":
      case "released":
        if (value !== null && typeof value !== "boolean") {
          throw new CLICommandError(`${label}.${key} must be a boolean or null`, 400);
        }
        break;
      case "auto_route_score":
      case "only_if_missing":
        if (typeof value !== "boolean") throw new CLICommandError(`${label}.${key} must be a boolean`, 400);
        break;
      default:
        // Identity and `expected` are handled by the caller.
        continue;
    }
    out[key] = value;
  }
  return out;
}

/** Fields a patch can change on a cell, and therefore the ones its `expected` must pin. */
function fieldsTouchedByPatch(patch: Record<string, unknown>): WritableCellField[] {
  const fields = WRITABLE_CELL_FIELDS.filter((f) => f in patch);
  // An auto-routed score lands in score_override on calculated columns.
  if (patch.auto_route_score === true && "score" in patch && !fields.includes("score_override")) {
    fields.push("score_override");
  }
  // A non-null score or override clears is_missing in the RPC, so a missing mark set after the
  // read must be a conflict rather than silently cleared. Null clears and note-only patches leave it.
  const nonNull = (k: string) => patch[k] !== undefined && patch[k] !== null;
  if (!fields.includes("is_missing") && (nonNull("score") || nonNull("score_override"))) {
    fields.push("is_missing");
  }
  return fields;
}

/**
 * On a calculated column an auto-routed score is written to score_override, so an explicit
 * score_override in the same patch would be discarded. The RPC refuses this too.
 */
function assertNoDoubleOverrideRoute(patch: Record<string, unknown>, isCalculated: boolean, label: string): void {
  if (isCalculated && patch.auto_route_score === true && "score" in patch && "score_override" in patch) {
    throw new CLICommandError(
      `${label}: auto_route_score sends score to score_override on a calculated column; do not also set score_override`,
      400
    );
  }
}

type BulkRpcResult = {
  total_input?: number;
  matched?: number;
  changed?: number;
  unchanged?: number;
  not_found?: number;
  conflicts?: number;
  skipped_not_missing?: number;
  enqueued?: number;
  released_changed?: number;
  preview?: unknown[];
  conflict_rows?: Array<{ gradebook_column_id: number; student_id: string; current: CellValues }>;
  not_found_rows?: Array<{ gradebook_column_id: number; student_id: string }>;
};

async function handleCellsBulkUpdate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);

  // Mode A: explicit updates array (chunked by CLI for large CSV/JSON imports)
  if (Array.isArray(params.updates)) {
    const rawUpdates = params.updates as unknown[];
    if (rawUpdates.length > MAX_BULK_CELL_UPDATES_PER_CALL) {
      throw new CLICommandError(
        `Too many updates in a single request (${rawUpdates.length} > ${MAX_BULK_CELL_UPDATES_PER_CALL}). Chunk requests client-side.`,
        400
      );
    }
    let requestId: string | null = null;
    if (params.request_id !== undefined && params.request_id !== null) {
      if (typeof params.request_id !== "string" || !UUID_RE.test(params.request_id)) {
        throw new CLICommandError("request_id must be a UUID", 400);
      }
      requestId = params.request_id;
    }

    // Rebuild each update from allowlisted fields only; the RPC rejects duplicate targets.
    const updates = rawUpdates.map((raw, i) => {
      const label = `updates[${i}]`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new CLICommandError(`${label} must be an object`, 400);
      }
      const u = raw as Record<string, unknown>;
      if (typeof u.gradebook_column_id !== "number" || !Number.isInteger(u.gradebook_column_id)) {
        throw new CLICommandError(`${label}.gradebook_column_id must be an integer`, 400);
      }
      if (typeof u.student_id !== "string" || !UUID_RE.test(u.student_id)) {
        throw new CLICommandError(`${label}.student_id must be a valid UUID`, 400);
      }
      const update: Record<string, unknown> = {
        gradebook_column_id: u.gradebook_column_id,
        student_id: u.student_id,
        ...pickCellFields(u, label, UPDATE_KEYS)
      };
      if (u.expected !== undefined) {
        if (!u.expected || typeof u.expected !== "object" || Array.isArray(u.expected)) {
          throw new CLICommandError(`${label}.expected must be an object`, 400);
        }
        update.expected = pickCellFields(
          u.expected as Record<string, unknown>,
          `${label}.expected`,
          WRITABLE_CELL_FIELD_SET
        );
      }
      return update;
    });

    const { data, error } = await supabase.rpc("cli_bulk_update_gradebook_cells", {
      p_class_id: classData.id,
      p_updates: updates as unknown as Json,
      p_dry_run: dryRun,
      p_request_id: requestId ?? undefined,
      p_include_current: dryRun && params.include_current === true
    });
    if (error) throw new CLICommandError(`Bulk cell update failed: ${error.message}`, 400);

    return { success: true, data: { dry_run: dryRun, result: data } };
  }

  // Mode B: targeted slice (`gradebook cells set --column <col> [--student ... | --all-students] ...`)
  if (params.column === undefined || params.column === null) {
    throw new CLICommandError("Either `updates` array or `column` + patch fields is required", 400);
  }
  const rawPatch = params.patch;
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
    throw new CLICommandError("At least one cell field to update is required", 400);
  }
  const patch = pickCellFields(rawPatch as Record<string, unknown>, "patch", PATCH_KEYS);
  if (!WRITABLE_CELL_FIELDS.some((f) => f in patch)) {
    throw new CLICommandError("At least one cell field to update is required", 400);
  }

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const col = resolveSingleColumn(columns, params.column as string | number);
  assertNoDoubleOverrideRoute(patch, col.score_expression !== null && col.score_expression !== undefined, "patch");
  const roster = await fetchClassRoster(supabase, classData.id, { includeDropped: Boolean(params.include_dropped) });

  let targetStudents: RosterStudent[];
  if (params.all_students === true) {
    targetStudents = roster;
  } else {
    const rawStudents = Array.isArray(params.students)
      ? (params.students as string[])
      : typeof params.student === "string" && params.student.trim()
        ? [params.student.trim()]
        : [];
    if (rawStudents.length === 0) {
      throw new CLICommandError("Specify --student <id|email|sid> (or --all-students)", 400);
    }
    const { matched, unmatched } = matchStudentIdentifiers(roster, rawStudents);
    if (unmatched.length > 0) throw new CLICommandError(`Unknown student(s): ${unmatched.join(", ")}`, 404);
    targetStudents = matched;
  }
  const targetIds = new Set(targetStudents.map((s) => s.student_id));

  // Plan against the column's current private cells. Every update pins the fields it changes to
  // the values read here (`expected`), so a cell edited after this read is reported as a conflict
  // instead of being overwritten. `only_missing` is re-checked by the RPC on the locked row.
  const touched = fieldsTouchedByPatch(patch);
  const currentRows = await pageAll(
    () =>
      supabase
        .from("gradebook_column_students")
        .select(
          "id, student_id, score, score_override, score_override_note, is_missing, is_excused, is_droppable, released"
        )
        .eq("class_id", classData.id)
        .eq("gradebook_column_id", col.id)
        .eq("is_private", true)
        .order("id", { ascending: true }),
    "Failed to read current cells"
  );
  const currentByStudent = new Map(
    currentRows.filter((r) => targetIds.has(r.student_id)).map((r) => [r.student_id, r])
  );

  const onlyMissing = params.only_missing === true;
  const plannedUpdates: Array<Record<string, unknown>> = [];
  for (const student of targetStudents) {
    const current = currentByStudent.get(student.student_id);
    // Skip cells that are not missing at read time; the RPC skips any that stop being missing later.
    if (onlyMissing && current?.is_missing !== true) continue;
    const update: Record<string, unknown> = {
      ...patch,
      gradebook_column_id: col.id,
      student_id: student.student_id
    };
    if (current) {
      update.expected = Object.fromEntries(touched.map((f) => [f, (current as CellValues)[f] ?? null]));
    }
    plannedUpdates.push(update);
  }

  const studentById = new Map(roster.map((s) => [s.student_id, s]));
  const aggregated = {
    total_input: 0,
    matched: 0,
    changed: 0,
    unchanged: 0,
    not_found: 0,
    conflicts: 0,
    skipped_not_missing: 0,
    enqueued: 0,
    released_changed: 0,
    preview: [] as unknown[],
    conflict_rows: [] as unknown[],
    not_found_rows: [] as unknown[]
  };

  // Each batch is its own transaction. When a later batch fails, the earlier ones stay committed:
  // return what they did, marked incomplete, instead of discarding it with the error.
  const batches = chunkArray(plannedUpdates, MAX_BULK_CELL_UPDATES_PER_CALL);
  let failure: {
    batch: number;
    batches: number;
    error: string;
    /** Cells in the failed batch: its transaction may or may not have committed (e.g. a dropped connection). */
    uncertain_cells: number;
    /** Cells in the batches after it, which were not sent. */
    unattempted_cells: number;
  } | null = null;
  for (const [batchIndex, batch] of batches.entries()) {
    const { data, error } = await supabase.rpc("cli_bulk_update_gradebook_cells", {
      p_class_id: classData.id,
      p_updates: batch as unknown as Json,
      p_dry_run: dryRun,
      p_only_if_missing: onlyMissing
    });
    if (error) {
      // A dry run writes nothing. A live batch, even the first, may have committed before the
      // error reached us (a dropped connection), so it is reported as uncertain, not as unwritten.
      if (dryRun) throw new CLICommandError(`Cell update dry run failed: ${error.message}`, 400);
      failure = {
        batch: batchIndex + 1,
        batches: batches.length,
        error: error.message,
        uncertain_cells: batch.length,
        unattempted_cells: batches.slice(batchIndex + 1).reduce((n, b) => n + b.length, 0)
      };
      break;
    }
    const res = (data ?? {}) as BulkRpcResult;
    aggregated.total_input += Number(res.total_input ?? 0);
    aggregated.matched += Number(res.matched ?? 0);
    aggregated.changed += Number(res.changed ?? 0);
    aggregated.unchanged += Number(res.unchanged ?? 0);
    aggregated.not_found += Number(res.not_found ?? 0);
    aggregated.conflicts += Number(res.conflicts ?? 0);
    aggregated.skipped_not_missing += Number(res.skipped_not_missing ?? 0);
    aggregated.enqueued += Number(res.enqueued ?? 0);
    aggregated.released_changed += Number(res.released_changed ?? 0);
    if (Array.isArray(res.preview) && aggregated.preview.length < 50) {
      aggregated.preview.push(...res.preview.slice(0, 50 - aggregated.preview.length));
    }
    for (const row of res.conflict_rows ?? []) {
      if (aggregated.conflict_rows.length >= MAX_REPORTED_CONFLICT_ROWS) break;
      const st = studentById.get(row.student_id);
      aggregated.conflict_rows.push({
        ...row,
        column_slug: col.slug,
        student_name: st?.name ?? null,
        student_email: st?.email ?? null
      });
    }
    for (const row of res.not_found_rows ?? []) {
      if (aggregated.not_found_rows.length >= MAX_REPORTED_CONFLICT_ROWS) break;
      const st = studentById.get(row.student_id);
      aggregated.not_found_rows.push({
        ...row,
        column_slug: col.slug,
        student_name: st?.name ?? null,
        student_email: st?.email ?? null
      });
    }
  }

  return {
    success: true,
    data: {
      dry_run: dryRun,
      column: { id: col.id, slug: col.slug, name: col.name },
      result: failure ? { ...aggregated, incomplete: true, failure } : aggregated
    }
  };
}

// ---------------------------------------------------------------------------
// 8. Recalculation Status & Trigger
// ---------------------------------------------------------------------------

async function handleRecalcStatus(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);

  let studentIds: string[] | undefined;
  if (Array.isArray(params.students) && params.students.length > 0) {
    const roster = await fetchClassRoster(supabase, classData.id, { includeDropped: true });
    const { matched, unmatched } = matchStudentIdentifiers(roster, params.students as string[]);
    if (unmatched.length > 0) throw new CLICommandError(`Unknown student(s): ${unmatched.join(", ")}`, 404);
    studentIds = matched.map((s) => s.student_id);
  }

  const { data, error } = await supabase.rpc("cli_gradebook_recalc_status", {
    p_class_id: classData.id,
    p_gradebook_id: gradebook.id,
    ...(studentIds ? { p_student_ids: studentIds } : {})
  });
  if (error) throw new CLICommandError(`Failed to fetch recalculation status: ${error.message}`, 500);

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook_id: gradebook.id,
      status: data
    }
  };
}

async function handleRecalcTrigger(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);
  if (params.include_public === false) {
    throw new CLICommandError(
      "Private-only recalculation is not supported; recalculation always enqueues both private and public rows.",
      400
    );
  }

  const roster = await fetchClassRoster(supabase, classData.id, {
    includeDropped: Boolean(params.include_dropped)
  });

  let targetStudents: RosterStudent[];
  if (params.all === true) {
    targetStudents = roster;
  } else {
    const rawStudents = Array.isArray(params.students)
      ? (params.students as string[])
      : typeof params.student === "string" && params.student.trim()
        ? [params.student.trim()]
        : [];
    if (rawStudents.length === 0) {
      throw new CLICommandError("Specify --student <id|email|sid> or --all", 400);
    }
    const { matched, unmatched } = matchStudentIdentifiers(roster, rawStudents);
    if (unmatched.length > 0) throw new CLICommandError(`Unknown student(s): ${unmatched.join(", ")}`, 404);
    targetStudents = matched;
  }

  const rowsToEnqueue: Json[] = [];
  for (const s of targetStudents) {
    rowsToEnqueue.push({
      class_id: classData.id,
      gradebook_id: gradebook.id,
      student_id: s.student_id,
      is_private: true
    });
    rowsToEnqueue.push({
      class_id: classData.id,
      gradebook_id: gradebook.id,
      student_id: s.student_id,
      is_private: false
    });
  }

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        students_count: targetStudents.length,
        rows_to_enqueue: rowsToEnqueue.length
      }
    };
  }

  for (const batch of chunkArray(rowsToEnqueue, RECALC_ENQUEUE_CHUNK_SIZE)) {
    const { error } = await supabase.rpc("enqueue_gradebook_row_recalculation_batch", {
      p_rows: batch
    });
    if (error) throw new CLICommandError(`Failed to enqueue recalculation batch: ${error.message}`, 500);
  }

  return {
    success: true,
    data: {
      dry_run: false,
      students_count: targetStudents.length,
      enqueued_rows: rowsToEnqueue.length
    }
  };
}

// ---------------------------------------------------------------------------
// 9. Grading Policy (ladders, modifiers, triage filters) & Config Audit History
// ---------------------------------------------------------------------------

async function handlePolicyGet(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const raw = gradebook.grading_policy;

  if (raw == null) {
    return {
      success: true,
      data: {
        class: { id: classData.id, slug: classData.slug, name: classData.name },
        gradebook_id: gradebook.id,
        grading_policy: null,
        valid: true,
        validation_errors: [],
        summary: null,
        unknown_slugs: []
      }
    };
  }

  const check = validateGradingPolicy(raw);
  const unknownSlugs =
    check.valid && check.value
      ? findUnknownPolicySlugs(
          check.value,
          columns.map((c) => c.slug)
        )
      : [];

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook_id: gradebook.id,
      grading_policy: raw,
      valid: check.valid,
      validation_errors: check.errors,
      summary: summarizeGradingPolicy(raw),
      unknown_slugs: unknownSlugs
    }
  };
}

async function handleGradebookSchemaSimulate(
  ctx: MCPAuthContext,
  params: Record<string, unknown>
): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);

  const view: "private" | "public" = params.view === "public" ? "public" : "private";
  const isPrivate = view === "private";
  const trace: boolean | string[] =
    typeof params.trace === "boolean"
      ? params.trace
      : Array.isArray(params.trace)
        ? (params.trace as string[]).filter((s) => typeof s === "string" && s.trim().length > 0)
        : false;
  const nowStr = typeof params.now === "string" && params.now.trim() ? params.now.trim() : undefined;
  const projectionMode: ProjectionMode | undefined =
    params.projection_mode === "assume_available" || params.projection_mode === "base_only"
      ? params.projection_mode
      : undefined;

  const assignments = await fetchClassAssignments(supabase, classData.id);
  const existingAssignments = assignments.map((a) => ({ id: a.id, slug: a.slug }));

  // Use the draft schema if provided, otherwise simulate the live gradebook schema
  let schemaInput: unknown = params.schema;
  if (schemaInput === undefined || schemaInput === null) {
    const { state } = await buildCurrentGradebookState(supabase, classData, gradebook);
    schemaInput = schemaDocumentFromState(state);
  }

  // Synthetic scenarios provided in request
  const scenarios: SimulationScenarioInput[] = [];
  if (Array.isArray(params.samples)) {
    if (params.samples.length > MAX_SIMULATION_SAMPLES) {
      throw new CLICommandError(
        `Too many synthetic samples (${params.samples.length}); maximum is ${MAX_SIMULATION_SAMPLES}`,
        400
      );
    }
    for (let i = 0; i < params.samples.length; i++) {
      const raw: unknown = params.samples[i];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new CLICommandError(`samples[${i}] must be an object`, 400);
      }
      const item = raw as Record<string, unknown>;
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : `Sample ${i + 1}`;
      scenarios.push({
        ...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
        name,
        source: "synthetic",
        cells:
          item.cells && typeof item.cells === "object" && !Array.isArray(item.cells)
            ? (item.cells as Record<string, RawCellInput>)
            : {},
        ...(item.private_cells && typeof item.private_cells === "object" && !Array.isArray(item.private_cells)
          ? { private_cells: item.private_cells as Record<string, RawCellInput> }
          : {}),
        assignments:
          item.assignments && typeof item.assignments === "object" && !Array.isArray(item.assignments)
            ? (item.assignments as SimulationScenarioInput["assignments"])
            : undefined,
        view: item.view === "public" || item.view === "private" ? item.view : undefined,
        now: typeof item.now === "string" ? item.now : undefined,
        projection_mode:
          item.projection_mode === "assume_available" || item.projection_mode === "base_only"
            ? item.projection_mode
            : undefined,
        modifier_overrides:
          item.modifier_overrides &&
          typeof item.modifier_overrides === "object" &&
          !Array.isArray(item.modifier_overrides)
            ? (item.modifier_overrides as Record<string, ModifierState>)
            : undefined,
        expect:
          item.expect && typeof item.expect === "object" && !Array.isArray(item.expect)
            ? (item.expect as SimulationScenarioInput["expect"])
            : undefined
      });
    }
  }

  // Optional real roster students simulated against the draft schema
  const studentFilters = Array.isArray(params.students)
    ? (params.students as string[])
    : typeof params.student === "string" && params.student.trim()
      ? [params.student.trim()]
      : [];
  const sampleCount =
    typeof params.sample === "number" && params.sample > 0 ? Math.min(Math.floor(params.sample), 25) : 0;

  if (studentFilters.length > 0 || sampleCount > 0) {
    const [roster, liveColumns] = await Promise.all([
      fetchClassRoster(supabase, classData.id, { includeDropped: false }),
      fetchGradebookColumns(supabase, gradebook.id)
    ]);

    let evalStudents: RosterStudent[];
    if (studentFilters.length > 0) {
      const { matched, unmatched } = matchStudentIdentifiers(roster, studentFilters);
      if (unmatched.length > 0) {
        throw new CLICommandError(`Unknown student(s): ${unmatched.join(", ")}`, 404);
      }
      evalStudents = matched.slice(0, 25);
    } else {
      evalStudents = roster.slice(0, sampleCount);
    }

    if (evalStudents.length > 0) {
      const studentIds = evalStudents.map((s) => s.student_id);
      const colById = new Map(liveColumns.map((c) => [c.id, c]));

      const draftSlugs = new Set<string>();
      let draftHasInstructorOnly = false;
      if (schemaInput && typeof schemaInput === "object" && !Array.isArray(schemaInput)) {
        const cols = (schemaInput as Record<string, unknown>).columns;
        if (Array.isArray(cols)) {
          for (const c of cols) {
            if (c && typeof c === "object") {
              const rec = c as Record<string, unknown>;
              if (typeof rec.slug === "string") {
                draftSlugs.add(rec.slug.trim());
              }
              if (rec.instructor_only === true) {
                draftHasInstructorOnly = true;
              }
            }
          }
        }
      }

      const needsPrivateCascadeRows =
        !isPrivate && (liveColumns.some((c) => c.instructor_only) || draftHasInstructorOnly);

      const [normalCellRows, privateCascadeCellRows, assignRows] = await Promise.all([
        liveColumns.length > 0
          ? pageAll<{
              student_id: string;
              gradebook_column_id: number;
              score: number | null;
              score_override: number | null;
              is_missing: boolean;
              is_excused: boolean;
              is_droppable: boolean;
              released: boolean;
            }>(
              () =>
                supabase
                  .from("gradebook_column_students")
                  .select(
                    "student_id, gradebook_column_id, score, score_override, is_missing, is_excused, is_droppable, released"
                  )
                  .eq("class_id", classData.id)
                  .eq("is_private", isPrivate)
                  .in("student_id", studentIds)
                  .order("id", { ascending: true }),
              "Failed to load student cells for schema simulation"
            )
          : Promise.resolve([]),
        needsPrivateCascadeRows && liveColumns.length > 0
          ? pageAll<{
              student_id: string;
              gradebook_column_id: number;
              score: number | null;
              score_override: number | null;
              is_missing: boolean;
              is_excused: boolean;
              is_droppable: boolean;
              released: boolean;
            }>(
              () =>
                supabase
                  .from("gradebook_column_students")
                  .select(
                    "student_id, gradebook_column_id, score, score_override, is_missing, is_excused, is_droppable, released"
                  )
                  .eq("class_id", classData.id)
                  .eq("is_private", true)
                  .in("student_id", studentIds)
                  .order("id", { ascending: true }),
              "Failed to load private cells for public schema simulation cascade"
            )
          : Promise.resolve([]),
        assignments.length > 0
          ? (pageAll(
              () =>
                supabase
                  .from("submissions_with_reviews_by_round_for_assignment")
                  .select(
                    "assignment_id, class_id, student_private_profile_id, assignment_slug, scores_by_round_private, scores_by_round_public, individual_scores, per_student_grading_totals"
                  )
                  .eq("class_id", classData.id)
                  .in("student_private_profile_id", studentIds)
                  .order("assignment_id", { ascending: true })
                  .order("student_private_profile_id", { ascending: true }),
              "Failed to load assignment scores for schema simulation"
            ) as unknown as Promise<AssignmentReviewsByRoundRow[]>)
          : Promise.resolve([])
      ]);

      const cellsByStudent = new Map<string, Record<string, RawCellInput>>();
      for (const r of normalCellRows) {
        const col = colById.get(r.gradebook_column_id);
        if (!col) continue;
        if (draftSlugs.size > 0 && !draftSlugs.has(col.slug)) continue;
        const rec = cellsByStudent.get(r.student_id) ?? {};
        rec[col.slug] = {
          score: r.score,
          score_override: r.score_override,
          is_missing: r.is_missing,
          is_excused: r.is_excused,
          is_droppable: r.is_droppable,
          released: r.released
        };
        cellsByStudent.set(r.student_id, rec);
      }

      const privateCellsByStudent = new Map<string, Record<string, RawCellInput>>();
      for (const r of privateCascadeCellRows) {
        const col = colById.get(r.gradebook_column_id);
        if (!col) continue;
        if (draftSlugs.size > 0 && !draftSlugs.has(col.slug)) continue;
        const rec = privateCellsByStudent.get(r.student_id) ?? {};
        rec[col.slug] = {
          score: r.score,
          score_override: r.score_override,
          is_missing: r.is_missing,
          is_excused: r.is_excused,
          is_droppable: r.is_droppable,
          released: r.released
        };
        privateCellsByStudent.set(r.student_id, rec);
      }

      for (const student of evalStudents) {
        scenarios.push({
          id: student.student_id,
          name: student.name ?? student.email ?? student.student_id,
          source: "roster",
          cells: cellsByStudent.get(student.student_id) ?? {},
          ...(needsPrivateCascadeRows ? { private_cells: privateCellsByStudent.get(student.student_id) ?? {} } : {}),
          assignment_rows: assignRows.filter((r) => r.student_private_profile_id === student.student_id)
        });
      }
    }
  }

  // Enforce combined workload & trace bounds
  if (scenarios.length > MAX_SIMULATION_SAMPLES) {
    throw new CLICommandError(
      `Combined synthetic and roster scenarios (${scenarios.length}) exceed maximum of ${MAX_SIMULATION_SAMPLES}`,
      400
    );
  }
  const schemaColsArr =
    schemaInput && typeof schemaInput === "object" && !Array.isArray(schemaInput)
      ? ((schemaInput as Record<string, unknown>).columns as unknown)
      : null;
  if (Array.isArray(schemaColsArr) && schemaColsArr.length > MAX_SIMULATION_COLUMNS) {
    throw new CLICommandError(
      `Draft schema has too many columns (${schemaColsArr.length}); maximum for simulation is ${MAX_SIMULATION_COLUMNS}`,
      400
    );
  }
  if (trace === true || (Array.isArray(trace) && trace.length > 0)) {
    const schemaTopicsArr =
      schemaInput && typeof schemaInput === "object" && !Array.isArray(schemaInput)
        ? ((schemaInput as Record<string, unknown>).topics as unknown)
        : null;
    const ruleStandingSlugs = new Set<string>();
    if (Array.isArray(schemaTopicsArr)) {
      for (const t of schemaTopicsArr) {
        if (
          t &&
          typeof t === "object" &&
          typeof (t as Record<string, unknown>).standing_column === "string" &&
          typeof (t as Record<string, unknown>).standing_rule === "string"
        ) {
          ruleStandingSlugs.add(((t as Record<string, unknown>).standing_column as string).trim());
        }
      }
    }
    const calcSlugs = new Set<string>(ruleStandingSlugs);
    if (Array.isArray(schemaColsArr)) {
      for (const c of schemaColsArr) {
        if (
          c &&
          typeof c === "object" &&
          typeof (c as Record<string, unknown>).slug === "string" &&
          typeof (c as Record<string, unknown>).score_expression === "string" &&
          ((c as Record<string, unknown>).score_expression as string).trim().length > 0
        ) {
          calcSlugs.add(((c as Record<string, unknown>).slug as string).trim());
        }
      }
    }
    const tracedCols = Array.isArray(trace) && trace.length > 0 ? trace.length : calcSlugs.size;
    const tracedEvals = scenarios.length * Math.max(1, tracedCols);
    if (tracedEvals > MAX_TRACE_EVALUATIONS) {
      throw new CLICommandError(
        `Tracing ${scenarios.length} scenario(s) × ${tracedCols} column(s) (${tracedEvals} traces) exceeds limit of ${MAX_TRACE_EVALUATIONS}. Narrow with --trace-columns <slug> or fewer samples.`,
        400
      );
    }
  }

  let simResult;
  try {
    simResult = simulateGradebookSchema(schemaInput, scenarios, {
      view,
      trace,
      now: nowStr,
      projection_mode: projectionMode,
      existing_assignments: existingAssignments
    });
  } catch (err) {
    throw new CLICommandError(err instanceof Error ? err.message : String(err), 400);
  }

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook_id: gradebook.id,
      view,
      ...simResult
    }
  };
}

async function handlePolicyTest(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);

  const rawPolicy = "policy" in params && params.policy !== undefined ? params.policy : gradebook.grading_policy;
  if (rawPolicy === null || rawPolicy === undefined) {
    throw new CLICommandError(
      "No grading_policy provided and this gradebook has no stored grading_policy. Pass --file <policy.json|yml>.",
      400
    );
  }

  const nowStr = typeof params.now === "string" && params.now.trim() ? params.now.trim() : undefined;
  const projectionMode: ProjectionMode | undefined =
    params.projection_mode === "assume_available" || params.projection_mode === "base_only"
      ? params.projection_mode
      : undefined;

  const [liveColumns, liveTopics] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id)
  ]);
  const policyColMap = new Map<string, GradingPolicyColumn>();
  let nextSyntheticColId = liveColumns.reduce((m, c) => Math.max(m, c.id), 0) + 1;
  for (const c of liveColumns) {
    policyColMap.set(c.slug, {
      id: c.id,
      slug: c.slug,
      name: c.name,
      max_score: c.max_score,
      is_locked: c.is_locked,
      closes_at: c.closes_at,
      optional_for_completeness: c.optional_for_completeness,
      topic_id: c.topic_id,
      attempt_number: c.attempt_number,
      scale: c.scale
    });
  }

  // Merge any synthetic/draft column definitions supplied in params.columns
  if (Array.isArray(params.columns)) {
    if (params.columns.length > MAX_SIMULATION_COLUMNS) {
      throw new CLICommandError(
        `Too many synthetic columns (${params.columns.length}); maximum is ${MAX_SIMULATION_COLUMNS}`,
        400
      );
    }
    for (const rawCol of params.columns) {
      if (!rawCol || typeof rawCol !== "object" || Array.isArray(rawCol)) continue;
      const c = rawCol as Record<string, unknown>;
      if (typeof c.slug !== "string" || !c.slug.trim()) continue;
      const slug = c.slug.trim();
      const prev = policyColMap.get(slug);
      policyColMap.set(slug, {
        id: prev?.id ?? nextSyntheticColId++,
        slug,
        name: typeof c.name === "string" ? c.name : (prev?.name ?? slug),
        max_score: typeof c.max_score === "number" || c.max_score === null ? c.max_score : (prev?.max_score ?? null),
        is_locked: typeof c.is_locked === "boolean" ? c.is_locked : (prev?.is_locked ?? false),
        closes_at: "closes_at" in c ? (parseOptionalClosesAt(c.closes_at) ?? null) : (prev?.closes_at ?? null),
        optional_for_completeness:
          typeof c.optional_for_completeness === "boolean"
            ? c.optional_for_completeness
            : (prev?.optional_for_completeness ?? false),
        topic_id: typeof c.topic_id === "number" || c.topic_id === null ? c.topic_id : (prev?.topic_id ?? null),
        attempt_number:
          typeof c.attempt_number === "number" || c.attempt_number === null
            ? c.attempt_number
            : (prev?.attempt_number ?? null),
        scale: "scale" in c ? c.scale : (prev?.scale ?? null)
      });
    }
  }

  const policyTopics: GradingPolicyTopic[] = toPolicyTopics(liveTopics);
  if (Array.isArray(params.topics)) {
    let nextTopicId = liveTopics.reduce((m, t) => Math.max(m, t.id), 0) + 1;
    for (const rawTopic of params.topics) {
      if (!rawTopic || typeof rawTopic !== "object" || Array.isArray(rawTopic)) continue;
      const t = rawTopic as Record<string, unknown>;
      const standingSlug = typeof t.standing_column === "string" ? t.standing_column.trim() : null;
      const standingCol = standingSlug ? policyColMap.get(standingSlug) : undefined;
      const topicId = typeof t.id === "number" ? t.id : nextTopicId++;
      policyTopics.push({
        id: topicId,
        name: typeof t.name === "string" ? t.name : `Topic ${topicId}`,
        standing_column_id: standingCol?.id ?? (typeof t.standing_column_id === "number" ? t.standing_column_id : null),
        standing_rule: typeof t.standing_rule === "string" ? t.standing_rule : null
      });
      if (Array.isArray(t.attempts)) {
        for (let idx = 0; idx < t.attempts.length; idx++) {
          const att = t.attempts[idx];
          const slug =
            typeof att === "string"
              ? att
              : att && typeof att === "object" && typeof (att as Record<string, unknown>).column === "string"
                ? ((att as Record<string, unknown>).column as string)
                : null;
          const attemptNum =
            att && typeof att === "object" && typeof (att as Record<string, unknown>).attempt_number === "number"
              ? ((att as Record<string, unknown>).attempt_number as number)
              : idx + 1;
          if (slug) {
            const existing = policyColMap.get(slug);
            if (existing) {
              existing.topic_id = topicId;
              existing.attempt_number = attemptNum;
            }
          }
        }
      }
    }
  }

  // Global cell overrides layered on top of every scenario (`--override slug=val`)
  const globalOverrides: Record<string, RawCellInput> =
    params.overrides && typeof params.overrides === "object" && !Array.isArray(params.overrides)
      ? (params.overrides as Record<string, RawCellInput>)
      : {};

  const scenarios: Array<{
    id?: string;
    name: string;
    source?: "synthetic" | "roster";
    cells: Record<string, RawCellInput>;
    now?: string;
    projection_mode?: ProjectionMode;
    modifier_overrides?: Record<string, ModifierState>;
    expect?: PolicyExpectation;
  }> = [];

  if (Array.isArray(params.samples)) {
    if (params.samples.length > MAX_SIMULATION_SAMPLES) {
      throw new CLICommandError(
        `Too many synthetic samples (${params.samples.length}); maximum is ${MAX_SIMULATION_SAMPLES}`,
        400
      );
    }
    for (let i = 0; i < params.samples.length; i++) {
      const raw: unknown = params.samples[i];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new CLICommandError(`samples[${i}] must be an object`, 400);
      }
      const item = raw as Record<string, unknown>;
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : `Sample ${i + 1}`;
      const baseCells =
        item.cells && typeof item.cells === "object" && !Array.isArray(item.cells)
          ? (item.cells as Record<string, RawCellInput>)
          : {};
      // Support both `expect: { highest_reachable: "A" }` and `expect: { policy: { highest_reachable: "A" } }`
      let expectPolicy: PolicyExpectation | undefined = undefined;
      if (item.expect && typeof item.expect === "object" && !Array.isArray(item.expect)) {
        const expObj = item.expect as Record<string, unknown>;
        expectPolicy =
          expObj.policy && typeof expObj.policy === "object" && !Array.isArray(expObj.policy)
            ? (expObj.policy as PolicyExpectation)
            : (expObj as PolicyExpectation);
      }
      scenarios.push({
        ...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
        name,
        source: "synthetic",
        cells: { ...baseCells, ...globalOverrides },
        now: typeof item.now === "string" ? item.now : undefined,
        projection_mode:
          item.projection_mode === "assume_available" || item.projection_mode === "base_only"
            ? item.projection_mode
            : undefined,
        modifier_overrides:
          item.modifier_overrides &&
          typeof item.modifier_overrides === "object" &&
          !Array.isArray(item.modifier_overrides)
            ? (item.modifier_overrides as Record<string, ModifierState>)
            : undefined,
        expect: expectPolicy
      });
    }
  }

  const studentFilters = Array.isArray(params.students)
    ? (params.students as string[])
    : typeof params.student === "string" && params.student.trim()
      ? [params.student.trim()]
      : [];
  const requestedSampleCount =
    typeof params.sample === "number" && params.sample > 0 ? Math.min(Math.floor(params.sample), 50) : 0;
  // If neither synthetic samples nor explicit students were supplied, default to sampling 10 live students
  const effectiveSampleCount =
    scenarios.length === 0 && studentFilters.length === 0 && requestedSampleCount === 0 ? 10 : requestedSampleCount;

  if (studentFilters.length > 0 || effectiveSampleCount > 0) {
    const roster = await fetchClassRoster(supabase, classData.id, { includeDropped: false });
    let evalStudents: RosterStudent[];
    if (studentFilters.length > 0) {
      const { matched, unmatched } = matchStudentIdentifiers(roster, studentFilters);
      if (unmatched.length > 0) {
        throw new CLICommandError(`Unknown student(s): ${unmatched.join(", ")}`, 404);
      }
      evalStudents = matched.slice(0, 50);
    } else {
      evalStudents = roster.slice(0, effectiveSampleCount);
    }

    if (evalStudents.length > 0) {
      const studentIds = evalStudents.map((s) => s.student_id);
      const colById = new Map(liveColumns.map((c) => [c.id, c]));
      const cellRows =
        liveColumns.length > 0
          ? await pageAll<{
              student_id: string;
              gradebook_column_id: number;
              score: number | null;
              score_override: number | null;
              is_missing: boolean;
              is_excused: boolean;
            }>(
              () =>
                supabase
                  .from("gradebook_column_students")
                  .select("student_id, gradebook_column_id, score, score_override, is_missing, is_excused")
                  .eq("class_id", classData.id)
                  .eq("is_private", true)
                  .in("student_id", studentIds)
                  .order("id", { ascending: true }),
              "Failed to load student cells for policy test"
            )
          : [];

      const cellsByStudent = new Map<string, Record<string, RawCellInput>>();
      for (const r of cellRows) {
        const col = colById.get(r.gradebook_column_id);
        if (!col) continue;
        const rec = cellsByStudent.get(r.student_id) ?? {};
        rec[col.slug] = {
          score: r.score,
          score_override: r.score_override,
          is_missing: r.is_missing,
          is_excused: r.is_excused
        };
        cellsByStudent.set(r.student_id, rec);
      }

      for (const student of evalStudents) {
        scenarios.push({
          id: student.student_id,
          name: student.name ?? student.email ?? student.student_id,
          source: "roster",
          cells: { ...(cellsByStudent.get(student.student_id) ?? {}), ...globalOverrides }
        });
      }
    }
  }

  if (scenarios.length > MAX_SIMULATION_SAMPLES) {
    throw new CLICommandError(
      `Combined synthetic and roster scenarios (${scenarios.length}) exceed maximum of ${MAX_SIMULATION_SAMPLES}`,
      400
    );
  }

  let testResult;
  try {
    testResult = simulateGradingPolicy(rawPolicy, Array.from(policyColMap.values()), scenarios, {
      now: nowStr,
      projection_mode: projectionMode,
      topics: policyTopics
    });
  } catch (err) {
    throw new CLICommandError(err instanceof Error ? err.message : String(err), 400);
  }

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook_id: gradebook.id,
      ...testResult
    }
  };
}

async function handlePolicyValidate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  if (!("policy" in params)) {
    throw new CLICommandError("policy is required", 400);
  }
  const raw = params.policy;
  if (raw === null) {
    return {
      success: true,
      data: {
        class: { id: classData.id, slug: classData.slug, name: classData.name },
        gradebook_id: gradebook.id,
        valid: true,
        errors: [],
        summary: null,
        unknown_slugs: []
      }
    };
  }

  const check = validateGradingPolicy(raw);
  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const unknownSlugs =
    check.valid && check.value
      ? findUnknownPolicySlugs(
          check.value,
          columns.map((c) => c.slug)
        )
      : [];

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook_id: gradebook.id,
      valid: check.valid,
      errors: check.errors,
      summary: check.valid ? summarizeGradingPolicy(check.value) : null,
      unknown_slugs: unknownSlugs
    }
  };
}

async function handlePolicySet(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  if (!("policy" in params)) {
    throw new CLICommandError("policy is required (object or null to clear)", 400);
  }
  const dryRun = Boolean(params.dry_run);
  const raw = params.policy;

  const [columns, topics, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchGradebookTopics(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);

  let nextPolicy: Record<string, unknown> | null = null;
  let unknownSlugs: string[] = [];
  if (raw !== null) {
    const check = validateGradingPolicy(raw);
    if (!check.valid || !check.value) {
      throw new CLICommandError(`Invalid grading_policy:\n  - ${check.errors.join("\n  - ")}`, 400);
    }
    nextPolicy = check.value;
    unknownSlugs = findUnknownPolicySlugs(
      nextPolicy,
      columns.map((c) => c.slug)
    );
  }

  // Re-validate and refresh dependencies for any column that calls `grading_policy(...)`
  // (directly or via a reachable `expression_prefix` helper) so updating or clearing the policy
  // can neither introduce a cycle nor leave stale DB dependency lists.
  const policyExprColumns = columns.filter(
    (c) => c.score_expression && expressionUsesGradingPolicy(c.score_expression, gradebook.expression_prefix)
  );
  const dependencyUpdates: Array<{ id: number; slug: string; dependencies: Json }> = [];
  if (policyExprColumns.length > 0) {
    const policyForDeps = nextPolicy as unknown as GradebookGradingPolicyV1 | null;
    const policyTopics = toPolicyTopics(topics);
    const colCandidates = columns.map((c) => ({
      id: c.id,
      slug: c.slug,
      topic_id: c.topic_id,
      dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null
    }));
    const assignCandidates = assignments.map((a) => ({ id: a.id, slug: a.slug }));
    for (const c of policyExprColumns) {
      const depCheck = extractAndValidateDependencies(
        c.score_expression,
        c.id,
        colCandidates,
        assignCandidates,
        gradebook.expression_prefix,
        { gradingPolicy: policyForDeps, topics: policyTopics }
      );
      if (!depCheck.valid) {
        throw new CLICommandError(
          `Grading policy conflicts with column "${c.slug}" expression: ${depCheck.parseError ?? depCheck.dependencyErrors.join("; ")}`,
          400
        );
      }
      if (!canonicalJsonEqual(depCheck.dependencies, c.dependencies ?? null)) {
        dependencyUpdates.push({ id: c.id, slug: c.slug, dependencies: depCheck.dependencies as Json });
      }
    }
  }

  const policyChanged = !canonicalJsonEqual(nextPolicy, gradebook.grading_policy ?? null);
  const changed = policyChanged || dependencyUpdates.length > 0;
  const summary = nextPolicy ? summarizeGradingPolicy(nextPolicy) : null;

  if (!changed || dryRun) {
    return {
      success: true,
      data: {
        dry_run: dryRun,
        updated: false,
        changed,
        policy_changed: policyChanged,
        dependencies_refreshed: dependencyUpdates.map((u) => u.slug),
        cleared: nextPolicy === null && gradebook.grading_policy != null,
        summary,
        unknown_slugs: unknownSlugs
      }
    };
  }

  if (nextPolicy === null && gradebook.grading_policy != null && params.confirm !== true) {
    throw new CLICommandError(
      "Clearing an existing grading policy requires explicit confirmation (pass confirm: true or use `gradebook policy clear --yes`).",
      400
    );
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const { error } = await userClient.rpc("gradebook_update_policy_with_dependencies", {
    p_gradebook_id: gradebook.id,
    p_grading_policy: nextPolicy as unknown as Json,
    p_column_dependencies: dependencyUpdates.map((u) => ({
      id: u.id,
      dependencies: u.dependencies
    })) as unknown as Json
  });
  if (error) {
    throw new CLICommandError(`Failed to update grading policy: ${error.message}`, 500);
  }

  return {
    success: true,
    data: {
      dry_run: false,
      updated: true,
      changed: true,
      policy_changed: policyChanged,
      dependencies_refreshed: dependencyUpdates.map((u) => u.slug),
      cleared: nextPolicy === null && gradebook.grading_policy != null,
      summary,
      unknown_slugs: unknownSlugs
    }
  };
}

interface AuditHistoryRpcRow {
  id: number;
  created_at: string;
  table_name: string;
  user_id: string | null;
  actor_name: string | null;
  old: Record<string, unknown> | null;
  new: Record<string, unknown> | null;
}

function summarizeAuditEntry(row: AuditHistoryRpcRow) {
  const oldObj = row.old && typeof row.old === "object" && !Array.isArray(row.old) ? row.old : null;
  const newObj = row.new && typeof row.new === "object" && !Array.isArray(row.new) ? row.new : null;
  const action: "insert" | "update" | "delete" =
    oldObj === null && newObj !== null ? "insert" : oldObj !== null && newObj === null ? "delete" : "update";

  const changedFields: string[] = [];
  if (action === "update" && oldObj && newObj) {
    const keys = new Set([...Object.keys(oldObj), ...Object.keys(newObj)]);
    for (const key of keys) {
      if (key === "updated_at") continue;
      if (!canonicalJsonEqual(oldObj[key] ?? null, newObj[key] ?? null)) {
        changedFields.push(key);
      }
    }
    changedFields.sort();
  }

  const refObj = newObj ?? oldObj;
  const slug = typeof refObj?.slug === "string" ? refObj.slug : null;
  const name = typeof refObj?.name === "string" ? refObj.name : null;
  const rowId = refObj?.id !== undefined && refObj?.id !== null ? String(refObj.id) : null;
  const targetLabel = slug ? (name ? `${slug} (${name})` : slug) : (name ?? (rowId ? `#${rowId}` : row.table_name));

  return {
    id: row.id,
    created_at: row.created_at,
    table_name: row.table_name,
    user_id: row.user_id,
    actor_name: row.actor_name,
    action,
    target_label: targetLabel,
    changed_fields: changedFields,
    old: row.old,
    new: row.new
  };
}

function matchesAuditScope(entry: ReturnType<typeof summarizeAuditEntry>, scope: string): boolean {
  if (scope === "all") return true;
  if (scope === "columns") return entry.table_name === "gradebook_columns";
  if (scope === "groups") return entry.table_name === "gradebook_column_groups";
  if (scope === "topics") return entry.table_name === "gradebook_topics";
  if (scope === "policy") {
    if (entry.table_name !== "gradebooks") return false;
    if (entry.action !== "update") return true;
    return entry.changed_fields.includes("grading_policy");
  }
  return true;
}

async function handleGradebookHistory(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { classData, gradebook } = await loadGradebookContext(ctx, params);
  const scope = typeof params.scope === "string" ? params.scope.trim() : "all";
  const validScopes = ["all", "policy", "columns", "groups", "topics"];
  if (!validScopes.includes(scope)) {
    throw new CLICommandError(`scope must be one of ${validScopes.join(", ")}`, 400);
  }
  const search = typeof params.search === "string" && params.search.trim() ? params.search.trim().toLowerCase() : null;
  const limit =
    typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit > 0
      ? Math.min(params.limit, 200)
      : 50;
  let before = typeof params.before === "string" && params.before.trim() ? params.before.trim() : undefined;
  let beforeId =
    typeof params.before_id === "number" && Number.isInteger(params.before_id) && params.before_id > 0
      ? params.before_id
      : undefined;
  if (before !== undefined && Number.isNaN(Date.parse(before))) {
    throw new CLICommandError(`Invalid ISO timestamp for before: "${before}"`, 400);
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);
  const matched: Array<ReturnType<typeof summarizeAuditEntry>> = [];
  const needsFilter = scope !== "all" || search !== null;
  const maxPages = needsFilter ? 5 : 1;
  const pageSize = needsFilter ? 250 : Math.min(limit + 1, 250);
  let hasMore = false;
  let lastScanned: { created_at: string; id: number } | null = null;

  for (let page = 0; page < maxPages; page++) {
    const { data, error } = await userClient.rpc("gradebook_config_audit_history", {
      p_gradebook_id: gradebook.id,
      p_limit: pageSize,
      ...(before !== undefined ? { p_before: before } : {}),
      ...(beforeId !== undefined ? { p_before_id: beforeId } : {})
    });
    if (error) {
      throw new CLICommandError(`Failed to load gradebook config history: ${error.message}`, 500);
    }
    const rows = (data ?? []) as unknown as AuditHistoryRpcRow[];
    if (rows.length === 0) {
      hasMore = false;
      break;
    }

    let overflowed = false;
    for (const row of rows) {
      lastScanned = { created_at: row.created_at, id: row.id };
      const entry = summarizeAuditEntry(row);
      if (!matchesAuditScope(entry, scope)) continue;
      if (search !== null) {
        const hay = [
          entry.actor_name ?? "",
          entry.table_name,
          entry.action,
          entry.target_label,
          entry.changed_fields.join(" ")
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(search)) continue;
      }
      if (matched.length < limit) {
        matched.push(entry);
      } else {
        overflowed = true;
        break;
      }
    }

    if (overflowed) {
      hasMore = true;
      break;
    }
    if (rows.length < pageSize) {
      hasMore = false;
      break;
    }
    if (matched.length >= limit) {
      hasMore = true;
      break;
    }
    const tail = rows[rows.length - 1]!;
    before = tail.created_at;
    beforeId = tail.id;
    hasMore = true;
  }

  const nextCursor =
    hasMore && matched.length > 0
      ? { before: matched[matched.length - 1]!.created_at, before_id: matched[matched.length - 1]!.id }
      : hasMore && lastScanned
        ? { before: lastScanned.created_at, before_id: lastScanned.id }
        : null;

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook_id: gradebook.id,
      scope,
      entries: matched,
      has_more: hasMore,
      next_cursor: nextCursor
    }
  };
}

// ---------------------------------------------------------------------------
// Register all gradebook commands
// ---------------------------------------------------------------------------

registerCommand({ name: "gradebook.info", requiredScope: "cli:read", handler: handleGradebookInfo });
registerCommand({ name: "gradebook.update", requiredScope: "cli:write", handler: handleGradebookUpdate });
registerCommand({ name: "gradebook.features.set", requiredScope: "cli:write", handler: handleGradebookFeaturesSet });
registerCommand({ name: "gradebook.roster", requiredScope: "cli:read", handler: handleGradebookRoster });
registerCommand({ name: "gradebook.history", requiredScope: "cli:read", handler: handleGradebookHistory });
registerCommand({
  name: "gradebook.export",
  requiredScope: "cli:read",
  stream: true,
  handler: handleGradebookExportStream
});
registerCommand({ name: "gradebook.schema.export", requiredScope: "cli:read", handler: handleGradebookSchemaExport });
registerCommand({
  name: "gradebook.schema.simulate",
  requiredScope: "cli:read",
  handler: handleGradebookSchemaSimulate
});
registerCommand({ name: "gradebook.schema.apply", requiredScope: "cli:write", handler: handleGradebookSchemaApply });

registerCommand({ name: "gradebook.policy.get", requiredScope: "cli:read", handler: handlePolicyGet });
registerCommand({ name: "gradebook.policy.validate", requiredScope: "cli:read", handler: handlePolicyValidate });
registerCommand({ name: "gradebook.policy.test", requiredScope: "cli:read", handler: handlePolicyTest });
registerCommand({ name: "gradebook.policy.set", requiredScope: "cli:write", handler: handlePolicySet });

registerCommand({ name: "gradebook.columns.list", requiredScope: "cli:read", handler: handleColumnsList });
registerCommand({ name: "gradebook.columns.get", requiredScope: "cli:read", handler: handleColumnsGet });
registerCommand({ name: "gradebook.columns.create", requiredScope: "cli:write", handler: handleColumnsCreate });
registerCommand({ name: "gradebook.columns.update", requiredScope: "cli:write", handler: handleColumnsUpdate });
registerCommand({ name: "gradebook.columns.delete", requiredScope: "cli:write", handler: handleColumnsDelete });
registerCommand({ name: "gradebook.columns.release", requiredScope: "cli:write", handler: handleColumnsRelease });
registerCommand({ name: "gradebook.columns.set_locked", requiredScope: "cli:write", handler: handleColumnsSetLocked });
registerCommand({ name: "gradebook.columns.reorder", requiredScope: "cli:write", handler: handleColumnsReorder });
registerCommand({ name: "gradebook.columns.move", requiredScope: "cli:write", handler: handleColumnsMove });
registerCommand({
  name: "gradebook.columns.auto_layout",
  requiredScope: "cli:write",
  handler: handleColumnsAutoLayout
});
registerCommand({
  name: "gradebook.columns.convert_missing",
  requiredScope: "cli:write",
  handler: handleColumnsConvertMissing
});
registerCommand({
  name: "gradebook.columns.validate_expression",
  requiredScope: "cli:read",
  handler: handleColumnsValidateExpression
});

registerCommand({ name: "gradebook.groups.list", requiredScope: "cli:read", handler: handleGroupsList });
registerCommand({ name: "gradebook.groups.create", requiredScope: "cli:write", handler: handleGroupsCreate });
registerCommand({ name: "gradebook.groups.update", requiredScope: "cli:write", handler: handleGroupsUpdate });
registerCommand({ name: "gradebook.groups.rename", requiredScope: "cli:write", handler: handleGroupsRename });
registerCommand({ name: "gradebook.groups.delete", requiredScope: "cli:write", handler: handleGroupsDelete });
registerCommand({ name: "gradebook.groups.set_columns", requiredScope: "cli:write", handler: handleGroupsSetColumns });
registerCommand({
  name: "gradebook.groups.auto_group_preview",
  requiredScope: "cli:read",
  handler: handleGroupsAutoGroupPreview
});
registerCommand({ name: "gradebook.groups.auto_group", requiredScope: "cli:write", handler: handleGroupsAutoGroup });

registerCommand({ name: "gradebook.topics.list", requiredScope: "cli:read", handler: handleTopicsList });
registerCommand({ name: "gradebook.topics.create", requiredScope: "cli:write", handler: handleTopicsCreate });
registerCommand({ name: "gradebook.topics.rename", requiredScope: "cli:write", handler: handleTopicsRename });
registerCommand({ name: "gradebook.topics.delete", requiredScope: "cli:write", handler: handleTopicsDelete });
registerCommand({ name: "gradebook.topics.set_attempt", requiredScope: "cli:write", handler: handleTopicsSetAttempt });
registerCommand({
  name: "gradebook.topics.set_standing",
  requiredScope: "cli:write",
  handler: handleTopicsSetStanding
});
registerCommand({ name: "gradebook.topics.suggest", requiredScope: "cli:read", handler: handleTopicsSuggest });
registerCommand({
  name: "gradebook.topics.apply_suggestion",
  requiredScope: "cli:write",
  handler: handleTopicsApplySuggestion
});

registerCommand({ name: "gradebook.cells.list", requiredScope: "cli:read", handler: handleCellsList });
registerCommand({ name: "gradebook.cells.bulk_update", requiredScope: "cli:write", handler: handleCellsBulkUpdate });

registerCommand({ name: "gradebook.recalc.status", requiredScope: "cli:read", handler: handleRecalcStatus });
registerCommand({ name: "gradebook.recalc.trigger", requiredScope: "cli:write", handler: handleRecalcTrigger });
