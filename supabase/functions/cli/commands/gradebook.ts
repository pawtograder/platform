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
  evaluateScoreExpressionForStudent,
  extractAndValidateDependencies,
  normalizeExpression,
  validateRenderExpression,
  type AssignmentDependencyCandidate,
  type ColumnDependencyCandidate,
  type StudentCellForEval
} from "../utils/gradebookExpressions.ts";
import {
  computeGradebookSchemaDiff,
  GRADEBOOK_SCHEMA_VERSION,
  validateGradebookSchema,
  type CurrentGradebookState,
  type GradebookSchemaDocument,
  type StandingRule
} from "../utils/gradebookSchema.ts";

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
const MAX_BULK_CELL_UPDATES_PER_CALL = 2500;
const RECALC_ENQUEUE_CHUNK_SIZE = 500;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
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

  for (const raw of identifiers) {
    const val = raw.trim();
    if (!val) continue;
    const lower = val.toLowerCase();
    const hit =
      (UUID_RE.test(val) ? byId.get(lower) : undefined) ??
      byEmail.get(lower) ??
      bySid.get(val) ??
      roster.find((s) => s.name?.toLowerCase() === lower);
    if (hit) {
      matchedMap.set(hit.student_id, hit);
    } else {
      unmatched.push(raw);
    }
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
      final_grade_column_slug: finalColSlug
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
      sort_order: c.sort_order,
      group_id: c.group_id,
      topic_id: c.topic_id,
      attempt_number: c.attempt_number,
      assignment_backed: assignmentBackedIds.has(c.id)
    })),
    groups: groups.map((g) => ({
      id: g.id,
      name: g.name,
      column_slugs: columns.filter((c) => c.group_id === g.id).map((c) => c.slug)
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
    }))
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
        final_grade_column_name: finalCol?.name ?? null
      },
      features: getGradebookFeatureFlags(classData),
      counts: {
        columns: columns.length,
        calculated_columns: columns.filter((c) => c.score_expression !== null).length,
        manual_columns: columns.filter((c) => c.score_expression === null).length,
        released_columns: columns.filter((c) => c.released).length,
        instructor_only_columns: columns.filter((c) => c.instructor_only).length,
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
        renderers.set(col.id, compileRenderExpression(col.render_expression, gradebook.expression_prefix));
      }
    }
  }

  const selectedColIds = new Set(selectedColumns.map((c) => c.id));
  const colById = new Map(selectedColumns.map((c) => [c.id, c]));
  // Filter by column id in SQL only when selecting a narrow subset (< 40% of columns and <= 50 ids),
  // otherwise let Postgres scan the covering index (class_id, student_id) cleanly.
  const pushColumnFilterToSql =
    selectedColumns.length > 0 && selectedColumns.length <= 50 && selectedColumns.length < allColumns.length * 0.4;
  const sqlColIds = pushColumnFilterToSql ? selectedColumns.map((c) => c.id) : null;

  return streamNdjson(async (writer) => {
    await writer.write({
      kind: "metadata",
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      gradebook: { id: gradebook.id, name: gradebook.name },
      view,
      render_expressions: renderExpressions,
      include_metadata: includeMetadata,
      columns: selectedColumns.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        max_score: c.max_score,
        sort_order: c.sort_order,
        released: c.released,
        instructor_only: c.instructor_only,
        has_render_expression: Boolean(c.render_expression)
      })),
      total_students: roster.length
    });

    for (const message of warnings) {
      await writer.write({ kind: "warning", message });
    }

    let exportedStudents = 0;
    let exportedCells = 0;

    if (selectedColumns.length > 0 && roster.length > 0) {
      for (const studentBatch of chunkArray(roster, STUDENT_EXPORT_BATCH_SIZE)) {
        const studentIds = studentBatch.map((s) => s.student_id);

        // Keyset paginate within this student batch so large column counts never hit max_rows=1000.
        const cellsByStudent = new Map<string, Map<string, unknown>>();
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
            if (!selectedColIds.has(row.gradebook_column_id)) continue;
            const col = colById.get(row.gradebook_column_id)!;
            let studentMap = cellsByStudent.get(row.student_id);
            if (!studentMap) {
              studentMap = new Map();
              cellsByStudent.set(row.student_id, studentMap);
            }

            const effectiveScore = row.score_override ?? row.score;
            const renderer = renderers.get(col.id);
            const rendered =
              renderExpressions && renderer
                ? renderer({
                    score: row.score,
                    score_override: row.score_override,
                    is_missing: row.is_missing,
                    max_score: col.max_score
                  })
                : undefined;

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
            cells: cellObj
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

  const schema: GradebookSchemaDocument = {
    schema_version: GRADEBOOK_SCHEMA_VERSION,
    gradebook: {
      name: state.gradebook.name,
      description: state.gradebook.description,
      expression_prefix: state.gradebook.expression_prefix,
      final_grade_column: state.gradebook.final_grade_column_slug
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
      ...(c.assignment_backed ? { assignment_backed: true } : {})
    })),
    groups: state.groups.map((g) => ({ name: g.name, columns: g.column_slugs })),
    topics: state.topics.map((t) => ({
      name: t.name,
      standing_column: t.standing_column_slug,
      standing_rule: t.standing_rule,
      attempts: t.attempts
    }))
  };

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name },
      schema
    }
  };
}

async function handleGradebookSchemaApply(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);
  const prune = Boolean(params.prune);

  const validation = validateGradebookSchema(params.schema);
  if (!validation.valid || !validation.schema) {
    throw new CLICommandError(`Invalid gradebook schema:\n  - ${validation.errors.join("\n  - ")}`, 400);
  }
  const desired = validation.schema;

  const { state, columns, groups, topics, assignments } = await buildCurrentGradebookState(
    supabase,
    classData,
    gradebook
  );
  const diff = computeGradebookSchemaDiff(state, desired, { prune });

  // Pre-validate every new/updated score_expression and render_expression against the post-create column universe!
  const effectivePrefix =
    desired.gradebook?.expression_prefix !== undefined
      ? desired.gradebook.expression_prefix
      : gradebook.expression_prefix;

  const deletedIds = new Set(diff.columns_to_delete.map((d) => d.id));
  let syntheticId = -1000;
  const virtualColumns: ColumnDependencyCandidate[] = [
    ...columns
      .filter((c) => !deletedIds.has(c.id))
      .map((c) => ({
        id: c.id,
        slug: c.slug,
        dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null
      })),
    ...diff.columns_to_create.map((c) => ({
      id: syntheticId--,
      slug: c.slug,
      dependencies: null
    }))
  ];
  const assignmentCandidates: AssignmentDependencyCandidate[] = assignments.map((a) => ({ id: a.id, slug: a.slug }));
  const exprErrors: string[] = [];

  for (const col of diff.columns_to_create) {
    if (col.score_expression) {
      const res = extractAndValidateDependencies(
        col.score_expression,
        -1,
        virtualColumns,
        assignmentCandidates,
        effectivePrefix
      );
      if (!res.valid) {
        exprErrors.push(`Column "${col.slug}" score_expression: ${res.parseError ?? res.dependencyErrors.join("; ")}`);
      }
    }
    if (col.render_expression) {
      const res = validateRenderExpression(col.render_expression, effectivePrefix);
      if (!res.valid) {
        exprErrors.push(`Column "${col.slug}" render_expression: ${res.error}`);
      }
    }
  }
  for (const upd of diff.columns_to_update) {
    if (upd.patch.score_expression) {
      const res = extractAndValidateDependencies(
        upd.patch.score_expression,
        upd.id,
        virtualColumns,
        assignmentCandidates,
        effectivePrefix
      );
      if (!res.valid) {
        exprErrors.push(`Column "${upd.slug}" score_expression: ${res.parseError ?? res.dependencyErrors.join("; ")}`);
      }
    }
    if (upd.patch.render_expression) {
      const res = validateRenderExpression(upd.patch.render_expression, effectivePrefix);
      if (!res.valid) {
        exprErrors.push(`Column "${upd.slug}" render_expression: ${res.error}`);
      }
    }
  }

  if (exprErrors.length > 0) {
    throw new CLICommandError(`Schema expression validation failed:\n  - ${exprErrors.join("\n  - ")}`, 400);
  }

  if (dryRun || diff.total_operations === 0) {
    return {
      success: true,
      data: {
        dry_run: dryRun,
        applied: false,
        diff
      }
    };
  }

  const userClient = await createAuthenticatedSupabaseClient(ctx.userId);

  // Step A: Update gradebook expression_prefix/name/description first (final_grade_column waits until columns exist)
  const gbPreUpdate: Partial<Database["public"]["Tables"]["gradebooks"]["Update"]> = {};
  if (diff.gradebook_changes.name) gbPreUpdate.name = diff.gradebook_changes.name.to as string;
  if (diff.gradebook_changes.description)
    gbPreUpdate.description = diff.gradebook_changes.description.to as string | null;
  if (diff.gradebook_changes.expression_prefix) {
    gbPreUpdate.expression_prefix = diff.gradebook_changes.expression_prefix.to as string | null;
  }
  if (Object.keys(gbPreUpdate).length > 0) {
    const { error } = await supabase.from("gradebooks").update(gbPreUpdate).eq("id", gradebook.id);
    if (error) throw new CLICommandError(`Failed to update gradebook metadata: ${error.message}`, 500);
  }

  // Step B: Create new columns (initially without score_expression if it references other newly created columns,
  // then populate expressions in Step C once all column IDs exist so dependencies JSONB resolves cleanly).
  let nextSortOrder = columns.reduce((max, c) => Math.max(max, c.sort_order ?? -1), -1) + 1;
  const createdColumnsWithExpr: Array<{ id: number; slug: string; score_expression: string }> = [];

  for (const col of diff.columns_to_create) {
    const hasExpr = Boolean(col.score_expression);
    const { data: inserted, error } = await supabase
      .from("gradebook_columns")
      .insert({
        class_id: classData.id,
        gradebook_id: gradebook.id,
        slug: col.slug,
        name: col.name,
        description: col.description ?? null,
        max_score: col.max_score,
        score_expression: null,
        render_expression: col.render_expression ?? null,
        released: col.released ?? false,
        instructor_only: col.instructor_only ?? false,
        show_max_score: col.show_max_score ?? true,
        show_calculated_ranges: col.show_calculated_ranges ?? false,
        dependencies: null,
        sort_order: nextSortOrder++
      })
      .select("id, slug")
      .single();
    if (error) throw new CLICommandError(`Failed to create column "${col.slug}": ${error.message}`, 500);
    if (hasExpr && col.score_expression) {
      createdColumnsWithExpr.push({ id: inserted.id, slug: inserted.slug, score_expression: col.score_expression });
    }
  }

  // Reload all columns so dependency resolution sees every real ID
  let liveColumns = await fetchGradebookColumns(supabase, gradebook.id);
  const liveCandidates = (): ColumnDependencyCandidate[] =>
    liveColumns.map((c) => ({
      id: c.id,
      slug: c.slug,
      dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null
    }));

  // Step C: Populate score_expression + dependencies on newly created calculated columns and updated columns
  for (const item of createdColumnsWithExpr) {
    const depCheck = extractAndValidateDependencies(
      item.score_expression,
      item.id,
      liveCandidates(),
      assignmentCandidates,
      effectivePrefix
    );
    if (!depCheck.valid) {
      throw new CLICommandError(
        `Failed to resolve dependencies for "${item.slug}": ${depCheck.parseError ?? depCheck.dependencyErrors.join("; ")}`,
        400
      );
    }
    const { error } = await supabase
      .from("gradebook_columns")
      .update({
        score_expression: item.score_expression,
        dependencies: depCheck.dependencies as Json
      })
      .eq("id", item.id);
    if (error) throw new CLICommandError(`Failed to set expression on "${item.slug}": ${error.message}`, 500);
    liveColumns = await fetchGradebookColumns(supabase, gradebook.id);
  }

  for (const upd of diff.columns_to_update) {
    const rowUpdate: Partial<Database["public"]["Tables"]["gradebook_columns"]["Update"]> = {};
    if (upd.patch.name !== undefined) rowUpdate.name = upd.patch.name;
    if (upd.patch.description !== undefined) rowUpdate.description = upd.patch.description;
    if (upd.patch.max_score !== undefined) rowUpdate.max_score = upd.patch.max_score;
    if (upd.patch.render_expression !== undefined) rowUpdate.render_expression = upd.patch.render_expression;
    if (upd.patch.show_max_score !== undefined) rowUpdate.show_max_score = upd.patch.show_max_score;
    if (upd.patch.show_calculated_ranges !== undefined)
      rowUpdate.show_calculated_ranges = upd.patch.show_calculated_ranges;

    if (upd.expression_changed) {
      const expr = upd.patch.score_expression ?? null;
      const depCheck = extractAndValidateDependencies(
        expr,
        upd.id,
        liveCandidates(),
        assignmentCandidates,
        effectivePrefix
      );
      if (!depCheck.valid) {
        throw new CLICommandError(
          `Failed to resolve dependencies for "${upd.slug}": ${depCheck.parseError ?? depCheck.dependencyErrors.join("; ")}`,
          400
        );
      }
      rowUpdate.score_expression = expr;
      rowUpdate.dependencies = depCheck.dependencies as Json;
    }

    // Handle instructor_only -> false + released -> true safely via RPC when releasing an instructor-only column
    const existingCol = liveColumns.find((c) => c.id === upd.id);
    const transitioningOutOfInstructorOnly =
      existingCol?.instructor_only === true && upd.patch.instructor_only === false;

    if (!transitioningOutOfInstructorOnly) {
      if (upd.patch.released !== undefined) rowUpdate.released = upd.patch.released;
      if (upd.patch.instructor_only !== undefined) rowUpdate.instructor_only = upd.patch.instructor_only;
    }

    if (Object.keys(rowUpdate).length > 0) {
      const { error } = await supabase.from("gradebook_columns").update(rowUpdate).eq("id", upd.id);
      if (error) throw new CLICommandError(`Failed to update column "${upd.slug}": ${error.message}`, 500);
    }

    if (transitioningOutOfInstructorOnly) {
      const { error } = await userClient.rpc("release_instructor_only_gradebook_column", { p_column_id: upd.id });
      if (error)
        throw new CLICommandError(`Failed to release instructor-only column "${upd.slug}": ${error.message}`, 500);
      if (upd.patch.released === false) {
        const { error: unrelErr } = await supabase
          .from("gradebook_columns")
          .update({ released: false })
          .eq("id", upd.id);
        if (unrelErr)
          throw new CLICommandError(`Failed to update released state on "${upd.slug}": ${unrelErr.message}`, 500);
      }
    }

    if (upd.expression_changed) {
      liveColumns = await fetchGradebookColumns(supabase, gradebook.id);
    }
  }

  // Step D: Prune deleted topics/groups/columns (before final ordering)
  for (const t of diff.topics_changes.filter((x) => x.action === "delete")) {
    const { error } = await supabase.from("gradebook_topics").delete().eq("id", t.id!).eq("gradebook_id", gradebook.id);
    if (error) throw new CLICommandError(`Failed to delete topic "${t.name}": ${error.message}`, 500);
  }
  for (const g of diff.groups_changes.filter((x) => x.action === "delete")) {
    const { error } = await supabase
      .from("gradebook_column_groups")
      .delete()
      .eq("id", g.id!)
      .eq("gradebook_id", gradebook.id);
    if (error) throw new CLICommandError(`Failed to delete group "${g.name}": ${error.message}`, 500);
  }
  if (diff.columns_to_delete.length > 0) {
    // Clear final_grade_column first if we are deleting it
    if (diff.columns_to_delete.some((c) => c.id === gradebook.final_grade_column)) {
      await supabase.from("gradebooks").update({ final_grade_column: null }).eq("id", gradebook.id);
    }
    for (const del of diff.columns_to_delete) {
      const { error } = await supabase
        .from("gradebook_columns")
        .delete()
        .eq("id", del.id)
        .eq("gradebook_id", gradebook.id);
      if (error) throw new CLICommandError(`Failed to delete column "${del.slug}": ${error.message}`, 500);
    }
  }

  liveColumns = await fetchGradebookColumns(supabase, gradebook.id);
  const liveColBySlug = new Map(liveColumns.map((c) => [c.slug, c]));

  // Step E: Apply groups (create/update membership)
  if (diff.groups_changes.length > 0) {
    const liveGroups = await fetchGradebookGroups(supabase, gradebook.id);
    const liveGroupByLower = new Map(liveGroups.map((g) => [g.name.toLowerCase(), g]));

    for (const change of diff.groups_changes) {
      if (change.action === "delete") continue;
      const memberIds = change.columns.map((slug) => {
        const c = liveColBySlug.get(slug);
        if (!c) throw new CLICommandError(`Column "${slug}" missing while applying group "${change.name}"`, 500);
        return c.id;
      });

      if (change.action === "create") {
        const { error } = await userClient.rpc("gradebook_column_group_create", {
          p_gradebook_id: gradebook.id,
          p_name: change.name,
          p_column_ids: memberIds
        });
        if (error) throw new CLICommandError(`Failed to create group "${change.name}": ${error.message}`, 500);
      } else if (change.action === "update") {
        const existing = liveGroupByLower.get(change.name.toLowerCase());
        if (!existing) continue;
        if (existing.name !== change.name) {
          const { error } = await supabase
            .from("gradebook_column_groups")
            .update({ name: change.name })
            .eq("id", existing.id);
          if (error) throw new CLICommandError(`Failed to rename group "${change.name}": ${error.message}`, 500);
        }
        // First add desired columns, then ungroup any columns that left this group
        const { error: setErr } = await userClient.rpc("gradebook_columns_set_group", {
          p_column_ids: memberIds,
          p_group_id: existing.id
        });
        if (setErr)
          throw new CLICommandError(`Failed to set columns for group "${change.name}": ${setErr.message}`, 500);

        const memberIdSet = new Set(memberIds);
        const removedIds = liveColumns
          .filter((c) => c.group_id === existing.id && !memberIdSet.has(c.id))
          .map((c) => c.id);
        if (removedIds.length > 0) {
          const { error: rmErr } = await userClient.rpc("gradebook_columns_set_group", {
            p_column_ids: removedIds,
            p_group_id: null as unknown as number
          });
          if (rmErr)
            throw new CLICommandError(`Failed to ungroup columns from "${change.name}": ${rmErr.message}`, 500);
        }
      }
    }
  }

  // Step F: Apply topics (create/update attempts and standing)
  if (diff.topics_changes.length > 0) {
    const liveTopics = await fetchGradebookTopics(supabase, gradebook.id);
    const liveTopicByLower = new Map(liveTopics.map((t) => [t.name.toLowerCase(), t]));

    for (const change of diff.topics_changes) {
      if (change.action === "delete") continue;
      let topicId: number;
      if (change.action === "create") {
        const { data, error } = await userClient.rpc("gradebook_topic_create", {
          p_gradebook_id: gradebook.id,
          p_name: change.name
        });
        if (error) throw new CLICommandError(`Failed to create topic "${change.name}": ${error.message}`, 500);
        topicId = Number(data);
      } else {
        const existing = liveTopicByLower.get(change.name.toLowerCase());
        if (!existing) continue;
        topicId = existing.id;
        if (existing.name !== change.name) {
          const { error } = await supabase.from("gradebook_topics").update({ name: change.name }).eq("id", topicId);
          if (error) throw new CLICommandError(`Failed to rename topic "${change.name}": ${error.message}`, 500);
        }
        // Clear old attempts no longer in this topic (or renumbered) to avoid unique attempt_number collisions
        const existingAttempts = liveColumns.filter((c) => c.topic_id === topicId);
        for (const oldAtt of existingAttempts) {
          const { error } = await userClient.rpc("gradebook_columns_set_topic", {
            p_column_id: oldAtt.id,
            p_topic_id: null as unknown as number,
            p_attempt_number: null as unknown as number
          });
          if (error)
            throw new CLICommandError(`Failed to clear old attempt on topic "${change.name}": ${error.message}`, 500);
        }
      }

      for (const att of change.attempts) {
        const col = liveColBySlug.get(att.column);
        if (!col) throw new CLICommandError(`Attempt column "${att.column}" missing for topic "${change.name}"`, 500);
        const { error } = await userClient.rpc("gradebook_columns_set_topic", {
          p_column_id: col.id,
          p_topic_id: topicId,
          p_attempt_number: att.attempt_number
        });
        if (error) {
          throw new CLICommandError(
            `Failed to assign attempt ${att.attempt_number} ("${att.column}") on topic "${change.name}": ${error.message}`,
            500
          );
        }
      }

      const standingColId = change.standing_column ? (liveColBySlug.get(change.standing_column)?.id ?? null) : null;
      const { error: standErr } = await userClient.rpc("gradebook_topic_set_standing", {
        p_topic_id: topicId,
        p_standing_column_id: standingColId as unknown as number,
        p_rule: change.standing_rule as unknown as string
      });
      if (standErr)
        throw new CLICommandError(`Failed to set standing for topic "${change.name}": ${standErr.message}`, 500);
    }
  }

  // Step G: Apply final column ordering
  if (diff.reorder_needed) {
    const finalCols = await fetchGradebookColumns(supabase, gradebook.id);
    const finalColBySlug = new Map(finalCols.map((c) => [c.slug, c]));
    const orderedIds = diff.desired_column_order
      .map((slug) => finalColBySlug.get(slug)?.id)
      .filter((id): id is number => id !== undefined);
    // Append any columns auto-created during topic standing setup
    const seen = new Set(orderedIds);
    for (const c of finalCols) {
      if (!seen.has(c.id)) orderedIds.push(c.id);
    }
    if (orderedIds.length === finalCols.length && orderedIds.length > 0) {
      const { error } = await userClient.rpc("gradebook_columns_reorder", { p_ordered_column_ids: orderedIds });
      if (error) throw new CLICommandError(`Failed to reorder columns: ${error.message}`, 500);
    }
  }

  // Step H: Set final_grade_column if changed
  if (diff.gradebook_changes.final_grade_column) {
    const targetSlug = diff.gradebook_changes.final_grade_column.to as string | null;
    const finalCols = await fetchGradebookColumns(supabase, gradebook.id);
    const targetId = targetSlug ? (finalCols.find((c) => c.slug === targetSlug)?.id ?? null) : null;
    const { error } = await supabase.from("gradebooks").update({ final_grade_column: targetId }).eq("id", gradebook.id);
    if (error) throw new CLICommandError(`Failed to update final_grade_column: ${error.message}`, 500);
  }

  return {
    success: true,
    data: {
      dry_run: false,
      applied: true,
      diff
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
  if (Array.isArray(params.columns) && params.columns.length > 0) {
    filtered = resolveColumnSelectorsOrThrow(filtered, params.columns as Array<string | number>);
  }

  let statsByColId = new Map<number, Record<string, unknown>>();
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

  const depCheck = extractAndValidateDependencies(
    scoreExpression,
    -1,
    columns.map((c) => ({
      id: c.id,
      slug: c.slug,
      dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null
    })),
    assignments.map((a) => ({ id: a.id, slug: a.slug })),
    gradebook.expression_prefix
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
  if (attemptNumber !== null && (!Number.isInteger(attemptNumber) || attemptNumber <= 0)) {
    throw new CLICommandError("attempt_number must be a positive integer", 400);
  }

  const sortOrder =
    typeof params.sort_order === "number" && Number.isInteger(params.sort_order) && params.sort_order >= 0
      ? params.sort_order
      : columns.reduce((max, c) => Math.max(max, c.sort_order ?? -1), -1) + 1;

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
    released: Boolean(params.released ?? false),
    instructor_only: Boolean(params.instructor_only ?? false),
    show_max_score: params.show_max_score !== undefined ? Boolean(params.show_max_score) : true,
    show_calculated_ranges: Boolean(params.show_calculated_ranges ?? false),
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
        group: targetGroup?.name ?? newGroupName,
        topic: targetTopic?.name ?? null,
        attempt_number: attemptNumber
      }
    };
  }

  const { data: created, error } = await supabase.from("gradebook_columns").insert(insertPayload).select("*").single();
  if (error) throw new CLICommandError(`Failed to create gradebook column: ${error.message}`, 500);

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
      matched_assignment_dependencies: depCheck.matchedAssignmentSlugs
    }
  };
}

async function handleColumnsUpdate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  if (params.column === undefined || params.column === null) {
    throw new CLICommandError("column is required", 400);
  }
  const dryRun = Boolean(params.dry_run);

  const [columns, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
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
      const depCheck = extractAndValidateDependencies(
        nextExpr,
        col.id,
        columns.map((c) => ({
          id: c.id,
          slug: c.slug,
          dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null
        })),
        assignments.map((a) => ({ id: a.id, slug: a.slug })),
        gradebook.expression_prefix
      );
      if (!depCheck.valid) {
        throw new CLICommandError(
          `Invalid score_expression: ${depCheck.parseError ?? depCheck.dependencyErrors.join("; ")}`,
          400
        );
      }
      updates.score_expression = nextExpr;
      updates.dependencies = depCheck.dependencies as Json;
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

  if (typeof params.instructor_only === "boolean" && params.instructor_only !== col.instructor_only) {
    if (col.instructor_only && params.instructor_only === false) {
      throw new CLICommandError(
        `Column "${col.slug}" is instructor-only. Use "gradebook columns release --release-instructor-only" to make it visible to students.`,
        400
      );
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
      data: { dry_run: true, updated: false, column: { id: col.id, slug: col.slug, name: col.name }, changes }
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
    data: { dry_run: false, updated: true, changes, column: updated }
  };
}

async function handleColumnsDelete(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const selectors = Array.isArray(params.columns) ? (params.columns as Array<string | number>) : [];
  const dryRun = Boolean(params.dry_run);
  const force = Boolean(params.force);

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

  if (targets.some((t) => t.id === gradebook.final_grade_column)) {
    const { error } = await supabase.from("gradebooks").update({ final_grade_column: null }).eq("id", gradebook.id);
    if (error) throw new CLICommandError(`Failed to clear final_grade_column: ${error.message}`, 500);
  }

  for (const t of targets) {
    const { error } = await supabase.from("gradebook_columns").delete().eq("id", t.id).eq("gradebook_id", gradebook.id);
    if (error) throw new CLICommandError(`Failed to delete column "${t.slug}": ${error.message}`, 500);
  }

  return { success: true, data: { dry_run: false, deleted: summary } };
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

  const toChange = targets.filter((c) => c.released !== released || (released && c.instructor_only));
  const unchanged = targets.filter((c) => !toChange.includes(c));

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
          was_instructor_only: c.instructor_only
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
      const { error } = await supabase
        .from("gradebook_columns")
        .update({ released })
        .eq("id", col.id)
        .eq("gradebook_id", gradebook.id);
      if (error) {
        throw new CLICommandError(
          `Failed to ${released ? "release" : "unrelease"} column "${col.slug}": ${error.message}`,
          500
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
  const [columns, assignments] = await Promise.all([
    fetchGradebookColumns(supabase, gradebook.id),
    fetchClassAssignments(supabase, classData.id)
  ]);

  let currentColId = -1;
  let scoreExpr = typeof params.score_expression === "string" ? params.score_expression : null;
  let renderExpr = typeof params.render_expression === "string" ? params.render_expression : null;

  if (params.column !== undefined && params.column !== null) {
    const col = resolveSingleColumn(columns, params.column as string | number);
    currentColId = col.id;
    if (scoreExpr === null) scoreExpr = col.score_expression;
    if (renderExpr === null) renderExpr = col.render_expression;
  }

  const depResult = extractAndValidateDependencies(
    scoreExpr,
    currentColId,
    columns.map((c) => ({
      id: c.id,
      slug: c.slug,
      dependencies: c.dependencies as { gradebook_columns?: number[]; assignments?: number[] } | null
    })),
    assignments.map((a) => ({ id: a.id, slug: a.slug })),
    gradebook.expression_prefix
  );

  const renderResult = validateRenderExpression(renderExpr, gradebook.expression_prefix);

  // Optional dry-run evaluation against specific students or a bounded sample
  const evaluations: Array<{
    student_id: string;
    name: string | null;
    email: string | null;
    score: number | null;
    rendered?: string;
    missing_columns: string[];
    error: string | null;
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

    const colById = new Map(columns.map((c) => [c.id, c]));
    const depColIds = depResult.dependencies?.gradebook_columns ?? [];
    const renderer =
      renderExpr && renderResult.valid ? compileRenderExpression(renderExpr, gradebook.expression_prefix) : null;
    const maxScoreForRender =
      typeof params.max_score === "number"
        ? params.max_score
        : currentColId >= 0
          ? (colById.get(currentColId)?.max_score ?? 100)
          : 100;

    if (evalStudents.length > 0) {
      const studentIds = evalStudents.map((s) => s.student_id);
      const cellRows =
        depColIds.length > 0
          ? await pageAll<{
              student_id: string;
              gradebook_column_id: number;
              score: number | null;
              score_override: number | null;
              is_missing: boolean;
              is_excused: boolean;
              is_droppable: boolean;
              is_private: boolean;
            }>(
              () =>
                supabase
                  .from("gradebook_column_students")
                  .select(
                    "student_id, gradebook_column_id, score, score_override, is_missing, is_excused, is_droppable, is_private"
                  )
                  .eq("class_id", classData.id)
                  .eq("is_private", true)
                  .in("student_id", studentIds)
                  .in("gradebook_column_id", depColIds)
                  .order("id", { ascending: true }),
              "Failed to load cells for expression preview"
            )
          : [];

      const byStudent = new Map<string, StudentCellForEval[]>();
      for (const r of cellRows) {
        const col = colById.get(r.gradebook_column_id);
        if (!col) continue;
        const list = byStudent.get(r.student_id) ?? [];
        list.push({
          column_id: col.id,
          column_slug: col.slug,
          max_score: col.max_score ?? 100,
          score: r.score,
          score_override: r.score_override,
          is_missing: r.is_missing,
          is_excused: r.is_excused,
          is_droppable: r.is_droppable,
          is_private: r.is_private
        });
        byStudent.set(r.student_id, list);
      }

      for (const student of evalStudents) {
        const res = evaluateScoreExpressionForStudent(
          scoreExpr,
          byStudent.get(student.student_id) ?? [],
          gradebook.expression_prefix
        );
        evaluations.push({
          student_id: student.student_id,
          name: student.name,
          email: student.email,
          score: res.score,
          ...(renderer && res.error === null
            ? {
                rendered: renderer({
                  score: res.score,
                  score_override: null,
                  is_missing: res.score === null,
                  max_score: maxScoreForRender
                })
              }
            : {}),
          missing_columns: res.missing_columns,
          error: res.error
        });
      }
    }
  }

  return {
    success: true,
    data: {
      valid: depResult.valid && renderResult.valid,
      score_expression: depResult,
      render_expression: renderResult,
      evaluations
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
        return {
          id: g.id,
          name: g.name,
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

  if (dryRun) {
    return {
      success: true,
      data: {
        dry_run: true,
        name,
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

  return {
    success: true,
    data: {
      dry_run: false,
      group: {
        id: Number(data),
        name,
        columns: targets.map((c) => ({ id: c.id, slug: c.slug, name: c.name }))
      }
    }
  };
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

  if (attemptNumber !== null && (!Number.isInteger(attemptNumber) || attemptNumber <= 0)) {
    throw new CLICommandError("attempt_number must be a positive integer", 400);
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
  const limit = Math.min(Math.max(Number(params.limit ?? 200) || 200, 1), PAGE_SIZE);
  const cursor =
    typeof params.cursor === "number" && Number.isInteger(params.cursor) && params.cursor > 0 ? params.cursor : 0;

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const colById = new Map(columns.map((c) => [c.id, c]));

  let targetColumnIds: number[] | null = null;
  if (Array.isArray(params.columns) && params.columns.length > 0) {
    const matched = resolveColumnSelectorsOrThrow(columns, params.columns as Array<string | number>);
    targetColumnIds = matched.map((c) => c.id);
  }

  let targetStudentIds: string[] | null = null;
  const roster = await fetchClassRoster(supabase, classData.id, {
    includeDropped: Boolean(params.include_dropped),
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

  let query = supabase
    .from("gradebook_column_students")
    .select(
      "id, gradebook_column_id, student_id, score, score_override, score_override_note, is_missing, is_excused, is_droppable, released, is_recalculating, incomplete_values, updated_at"
    )
    .eq("class_id", classData.id)
    .eq("gradebook_id", gradebook.id)
    .eq("is_private", isPrivate)
    .gt("id", cursor)
    .order("id", { ascending: true })
    .limit(limit + 1);

  if (targetColumnIds) query = query.in("gradebook_column_id", targetColumnIds);
  if (targetStudentIds) query = query.in("student_id", targetStudentIds);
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

async function handleCellsBulkUpdate(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { supabase, classData, gradebook } = await loadGradebookContext(ctx, params);
  const dryRun = Boolean(params.dry_run);

  // Mode A: explicit updates array (chunked by CLI for large CSV/JSON imports)
  if (Array.isArray(params.updates)) {
    const rawUpdates = params.updates as Array<Record<string, unknown>>;
    if (rawUpdates.length > MAX_BULK_CELL_UPDATES_PER_CALL) {
      throw new CLICommandError(
        `Too many updates in a single request (${rawUpdates.length} > ${MAX_BULK_CELL_UPDATES_PER_CALL}). Chunk requests client-side.`,
        400
      );
    }

    // Validate UUIDs & finite numeric fields before hitting Postgres
    for (let i = 0; i < rawUpdates.length; i++) {
      const u = rawUpdates[i]!;
      if (typeof u.gradebook_column_id !== "number" || !Number.isInteger(u.gradebook_column_id)) {
        throw new CLICommandError(`updates[${i}].gradebook_column_id must be an integer`, 400);
      }
      if (typeof u.student_id !== "string" || !UUID_RE.test(u.student_id)) {
        throw new CLICommandError(`updates[${i}].student_id must be a valid UUID`, 400);
      }
      if (u.score !== undefined && u.score !== null && (typeof u.score !== "number" || !Number.isFinite(u.score))) {
        throw new CLICommandError(`updates[${i}].score must be a finite number or null`, 400);
      }
      if (
        u.score_override !== undefined &&
        u.score_override !== null &&
        (typeof u.score_override !== "number" || !Number.isFinite(u.score_override))
      ) {
        throw new CLICommandError(`updates[${i}].score_override must be a finite number or null`, 400);
      }
    }

    const { data, error } = await supabase.rpc("cli_bulk_update_gradebook_cells", {
      p_class_id: classData.id,
      p_updates: rawUpdates as unknown as Json,
      p_dry_run: dryRun
    });
    if (error) throw new CLICommandError(`Bulk cell update failed: ${error.message}`, 400);

    return { success: true, data: { dry_run: dryRun, result: data } };
  }

  // Mode B: targeted slice (`gradebook cells set --column <col> [--student ... | --all-students] ...`)
  if (params.column === undefined || params.column === null) {
    throw new CLICommandError("Either `updates` array or `column` + patch fields is required", 400);
  }
  const patch = params.patch as Record<string, unknown> | undefined;
  if (!patch || typeof patch !== "object" || Object.keys(patch).length === 0) {
    throw new CLICommandError("At least one cell field to update is required", 400);
  }

  const columns = await fetchGradebookColumns(supabase, gradebook.id);
  const col = resolveSingleColumn(columns, params.column as string | number);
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

  // Optional `only_missing` filter (e.g., excuse all missing students in a column)
  let targetStudentIds = targetStudents.map((s) => s.student_id);
  if (params.only_missing === true) {
    const missingRows = await pageAll<{ student_id: string }>(
      () =>
        supabase
          .from("gradebook_column_students")
          .select("student_id")
          .eq("class_id", classData.id)
          .eq("gradebook_column_id", col.id)
          .eq("is_private", true)
          .eq("is_missing", true)
          .order("id", { ascending: true }),
      "Failed to find missing cells"
    );
    const missingSet = new Set(missingRows.map((r) => r.student_id));
    targetStudentIds = targetStudentIds.filter((id) => missingSet.has(id));
  }

  const aggregated = {
    total_input: 0,
    matched: 0,
    changed: 0,
    unchanged: 0,
    not_found: 0,
    enqueued: 0,
    preview: [] as unknown[]
  };

  for (const idBatch of chunkArray(targetStudentIds, MAX_BULK_CELL_UPDATES_PER_CALL)) {
    const batchUpdates = idBatch.map((studentId) => ({
      gradebook_column_id: col.id,
      student_id: studentId,
      ...patch
    }));
    const { data, error } = await supabase.rpc("cli_bulk_update_gradebook_cells", {
      p_class_id: classData.id,
      p_updates: batchUpdates as unknown as Json,
      p_dry_run: dryRun
    });
    if (error) throw new CLICommandError(`Cell update failed: ${error.message}`, 400);
    const res = data as Record<string, unknown>;
    aggregated.total_input += Number(res.total_input ?? 0);
    aggregated.matched += Number(res.matched ?? 0);
    aggregated.changed += Number(res.changed ?? 0);
    aggregated.unchanged += Number(res.unchanged ?? 0);
    aggregated.not_found += Number(res.not_found ?? 0);
    aggregated.enqueued += Number(res.enqueued ?? 0);
    if (Array.isArray(res.preview) && aggregated.preview.length < 50) {
      aggregated.preview.push(...res.preview.slice(0, 50 - aggregated.preview.length));
    }
  }

  return {
    success: true,
    data: {
      dry_run: dryRun,
      column: { id: col.id, slug: col.slug, name: col.name },
      result: aggregated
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
  const includePublic = params.include_public !== false;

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
    if (includePublic) {
      rowsToEnqueue.push({
        class_id: classData.id,
        gradebook_id: gradebook.id,
        student_id: s.student_id,
        is_private: false
      });
    }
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
// Register all gradebook commands
// ---------------------------------------------------------------------------

registerCommand({ name: "gradebook.info", requiredScope: "cli:read", handler: handleGradebookInfo });
registerCommand({ name: "gradebook.update", requiredScope: "cli:write", handler: handleGradebookUpdate });
registerCommand({ name: "gradebook.features.set", requiredScope: "cli:write", handler: handleGradebookFeaturesSet });
registerCommand({ name: "gradebook.roster", requiredScope: "cli:read", handler: handleGradebookRoster });
registerCommand({
  name: "gradebook.export",
  requiredScope: "cli:read",
  stream: true,
  handler: handleGradebookExportStream
});
registerCommand({ name: "gradebook.schema.export", requiredScope: "cli:read", handler: handleGradebookSchemaExport });
registerCommand({ name: "gradebook.schema.apply", requiredScope: "cli:write", handler: handleGradebookSchemaApply });

registerCommand({ name: "gradebook.columns.list", requiredScope: "cli:read", handler: handleColumnsList });
registerCommand({ name: "gradebook.columns.get", requiredScope: "cli:read", handler: handleColumnsGet });
registerCommand({ name: "gradebook.columns.create", requiredScope: "cli:write", handler: handleColumnsCreate });
registerCommand({ name: "gradebook.columns.update", requiredScope: "cli:write", handler: handleColumnsUpdate });
registerCommand({ name: "gradebook.columns.delete", requiredScope: "cli:write", handler: handleColumnsDelete });
registerCommand({ name: "gradebook.columns.release", requiredScope: "cli:write", handler: handleColumnsRelease });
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
