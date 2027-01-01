/**
 * Classes commands - classes.list, classes.show, classes.roster
 */

import { registerCommand } from "../router.ts";
import { getAdminClient } from "../utils/supabase.ts";
import { resolveClass } from "../utils/resolvers.ts";
import { assertUserCanAccessClass, listAccessibleClassIds } from "../utils/auth.ts";
import { pageAll, UUID_IN_BATCH_SIZE } from "../utils/paging.ts";
import type { MCPAuthContext } from "../../_shared/MCPAuth.ts";
import type { CLIResponse, ClassesShowParams } from "../types.ts";

async function handleClassesList(ctx: MCPAuthContext, _params: Record<string, unknown>): Promise<CLIResponse> {
  const supabase = getAdminClient();

  // Scoped to the caller's own classes. There is no single class to assert
  // against here, and the query runs on the service-role client, so without this
  // filter the command would enumerate every class on the deployment.
  const accessibleClassIds = await listAccessibleClassIds(supabase, ctx.userId);
  if (accessibleClassIds.length === 0) {
    return { success: true, data: { classes: [] } };
  }

  // Batched and paged: the id set can exceed max_rows on its own, and an
  // unpaged read would cap the result even after draining the role rows.
  // Matches the generated row type: slug and name are nullable, time_zone is not.
  const classes: Array<{
    id: number;
    slug: string | null;
    name: string | null;
    term: number | null;
    github_org: string | null;
    time_zone: string;
    is_demo: boolean;
  }> = [];
  for (let i = 0; i < accessibleClassIds.length; i += 500) {
    const batch = accessibleClassIds.slice(i, i + 500);
    const rows = await pageAll<(typeof classes)[number]>(
      () =>
        supabase
          .from("classes")
          .select("id, slug, name, term, github_org, time_zone, is_demo")
          .in("id", batch)
          .order("id", { ascending: true }),
      "Failed to list classes"
    );
    classes.push(...rows);
  }
  classes.sort((a, b) => b.id - a.id);

  return {
    success: true,
    data: {
      classes: classes.map((c) => ({
        id: c.id,
        slug: c.slug,
        name: c.name,
        term: c.term,
        github_org: c.github_org,
        time_zone: c.time_zone,
        is_demo: c.is_demo
      }))
    }
  };
}

async function handleClassesShow(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { CLICommandError } = await import("../errors.ts");
  const identifier = (params as unknown as ClassesShowParams).identifier;
  if (!identifier) throw new CLICommandError("identifier is required");

  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, identifier);
  await assertUserCanAccessClass(supabase, ctx.userId, classData.id);

  return {
    success: true,
    data: {
      class: {
        id: classData.id,
        slug: classData.slug,
        name: classData.name,
        term: classData.term,
        github_org: classData.github_org,
        time_zone: classData.time_zone,
        is_demo: classData.is_demo
      }
    }
  };
}

const ROSTER_ROLES = ["student", "grader", "instructor"] as const;

interface ClassesRosterParams {
  class?: string | number;
  role?: string;
  include_disabled?: boolean;
}

/**
 * classes.roster — everyone enrolled in a class, with the private profile id, email, and sections
 * that `reviews assign --file` and `--csv` are written against. Staff only: it lists emails.
 */
async function handleClassesRoster(ctx: MCPAuthContext, params: Record<string, unknown>): Promise<CLIResponse> {
  const { CLICommandError } = await import("../errors.ts");
  const p = params as ClassesRosterParams;
  if (!p.class) throw new CLICommandError("class is required");
  const role = p.role === undefined || p.role === null || String(p.role).trim() === "" ? null : String(p.role).trim();
  if (role !== null && !(ROSTER_ROLES as readonly string[]).includes(role)) {
    throw new CLICommandError(`Invalid role: ${role}. Must be one of ${ROSTER_ROLES.join(", ")}`, 400);
  }

  const supabase = getAdminClient();
  const classData = await resolveClass(supabase, p.class);
  await assertUserCanAccessClass(supabase, ctx.userId, classData.id);

  const roles = await pageAll<{
    private_profile_id: string;
    user_id: string;
    role: string;
    disabled: boolean;
    class_section_id: number | null;
    lab_section_id: number | null;
  }>(() => {
    let query = supabase
      .from("user_roles")
      .select("private_profile_id, user_id, role, disabled, class_section_id, lab_section_id")
      .eq("class_id", classData.id);
    if (role !== null) query = query.eq("role", role as (typeof ROSTER_ROLES)[number]);
    if (p.include_disabled !== true) query = query.eq("disabled", false);
    return query.order("id", { ascending: true });
  }, "Failed to load roster");

  const userIds = [...new Set(roles.map((r) => r.user_id).filter((id): id is string => !!id))];
  const profileIds = [...new Set(roles.map((r) => r.private_profile_id))];
  const emails = new Map<string, string | null>();
  for (let i = 0; i < userIds.length; i += UUID_IN_BATCH_SIZE) {
    const batch = userIds.slice(i, i + UUID_IN_BATCH_SIZE);
    const rows = await pageAll<{ user_id: string; email: string | null }>(
      () => supabase.from("users").select("user_id, email").in("user_id", batch).order("user_id"),
      "Failed to load emails"
    );
    for (const row of rows) emails.set(row.user_id, row.email);
  }
  const names = new Map<string, { name: string | null; sortable_name: string | null }>();
  for (let i = 0; i < profileIds.length; i += UUID_IN_BATCH_SIZE) {
    const batch = profileIds.slice(i, i + UUID_IN_BATCH_SIZE);
    const rows = await pageAll<{ id: string; name: string | null; sortable_name: string | null }>(
      () => supabase.from("profiles").select("id, name, sortable_name").in("id", batch).order("id"),
      "Failed to load names"
    );
    for (const row of rows) names.set(row.id, { name: row.name, sortable_name: row.sortable_name });
  }

  const [classSections, labSections] = await Promise.all([
    pageAll<{ id: number; name: string }>(
      () => supabase.from("class_sections").select("id, name").eq("class_id", classData.id).order("id"),
      "Failed to load class sections"
    ),
    pageAll<{ id: number; name: string }>(
      () => supabase.from("lab_sections").select("id, name").eq("class_id", classData.id).order("id"),
      "Failed to load lab sections"
    )
  ]);
  const classSectionById = new Map(classSections.map((s) => [s.id, s]));
  const labSectionById = new Map(labSections.map((s) => [s.id, s]));

  const roster = roles
    .map((r) => {
      const name = names.get(r.private_profile_id);
      const classSection = r.class_section_id != null ? classSectionById.get(r.class_section_id) : undefined;
      const labSection = r.lab_section_id != null ? labSectionById.get(r.lab_section_id) : undefined;
      return {
        private_profile_id: r.private_profile_id,
        name: name?.name ?? null,
        sortable_name: name?.sortable_name ?? null,
        email: emails.get(r.user_id) ?? null,
        role: r.role,
        disabled: r.disabled,
        class_section: classSection ? { id: classSection.id, name: classSection.name } : null,
        lab_section: labSection ? { id: labSection.id, name: labSection.name } : null
      };
    })
    .sort(
      (a, b) =>
        a.role.localeCompare(b.role) ||
        (a.sortable_name ?? a.name ?? "").localeCompare(b.sortable_name ?? b.name ?? "") ||
        a.private_profile_id.localeCompare(b.private_profile_id)
    );

  return {
    success: true,
    data: {
      class: { id: classData.id, slug: classData.slug, name: classData.name, time_zone: classData.time_zone },
      roster,
      summary: {
        total: roster.length,
        by_role: Object.fromEntries(ROSTER_ROLES.map((r) => [r, roster.filter((entry) => entry.role === r).length]))
      }
    }
  };
}

registerCommand({
  name: "classes.roster",
  requiredScope: "cli:read",
  handler: handleClassesRoster
});

registerCommand({
  name: "classes.list",
  requiredScope: "cli:read",
  handler: handleClassesList
});

registerCommand({
  name: "classes.show",
  requiredScope: "cli:read",
  handler: handleClassesShow
});
