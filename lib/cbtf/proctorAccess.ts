import "server-only";

/**
 * Server-side access checks for `/proctor/*` and the `/course` entry point. Facility RBAC lives in
 * `public.user_testing_center_ids()`; these helpers read through the caller's RLS client, so they
 * can never grant more than the database does. Staff names come from `users`, which RLS hides from
 * center staff, so `loadStaffWithNames` uses the service role and must only run after an access
 * check. Plain proctor pages (desk, audit log) only get names (`loadStaffNames`, `loadUserNames`);
 * colleagues' emails and NUIDs are for the center-admin staff manager only.
 */
import { createAdminClient } from "@/utils/supabase/client";
import { createClient } from "@/utils/supabase/server";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import type { SupabaseClient } from "@supabase/supabase-js";
import { redirect } from "next/navigation";
import type { StaffWithUser, TestingCenterRow, TestingCenterStaffRole } from "./display";

export type { StaffWithUser };

export type ProctorCenterRole = TestingCenterStaffRole | "admin";

export type ProctorCenterAccess = {
  center: TestingCenterRow;
  role: ProctorCenterRole;
};

export type ProctorAccess = {
  userId: string;
  isPlatformAdmin: boolean;
  /** Centers the caller may open, sorted by name. Platform admins also see disabled centers. */
  centers: ProctorCenterAccess[];
};

/** Centers the signed-in user staffs (or every center, for a platform admin). */
export async function loadProctorAccess(supabase: SupabaseClient<Database>, userId: string): Promise<ProctorAccess> {
  const [adminResult, centersResult, staffResult] = await Promise.all([
    supabase.rpc("authorize_for_admin", {}),
    supabase.from("testing_centers").select("*").order("name"),
    supabase.from("testing_center_staff").select("testing_center_id, role").eq("user_id", userId).eq("disabled", false)
  ]);
  if (centersResult.error) throw new Error(`Failed to load testing centers: ${centersResult.error.message}`);
  if (staffResult.error) throw new Error(`Failed to load testing center staff: ${staffResult.error.message}`);
  const isPlatformAdmin = adminResult.data === true;
  const roleByCenter = new Map((staffResult.data ?? []).map((s) => [s.testing_center_id, s.role]));

  const centers: ProctorCenterAccess[] = [];
  for (const center of centersResult.data ?? []) {
    if (isPlatformAdmin) {
      centers.push({ center, role: "admin" });
      continue;
    }
    const role = roleByCenter.get(center.id);
    // Staff only work enabled centers; admins can still configure a disabled one.
    if (role && center.enabled) centers.push({ center, role });
  }
  return { userId, isPlatformAdmin, centers };
}

/** The signed-in user's access, or a redirect to sign-in that comes back to `returnTo`. */
export async function requireProctorUser(returnTo: string) {
  const supabase = await createClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();
  if (!user) redirect(`/sign-in?redirect=${encodeURIComponent(returnTo)}`);
  const access = await loadProctorAccess(supabase, user.id);
  return { supabase, user, access };
}

export function canManageCenter(role: ProctorCenterRole): boolean {
  return role === "admin" || role === "center_admin";
}

/**
 * Access to one center. Redirects to `/proctor` when the caller has none (so a stale link lands
 * on the picker rather than an error), and returns null `entry` only when `minRole` is not met.
 */
export async function requireCenterAccess(centerIdParam: string, returnTo: string) {
  const { supabase, user, access } = await requireProctorUser(returnTo);
  const centerId = Number(centerIdParam);
  const entry = Number.isSafeInteger(centerId) ? access.centers.find((c) => c.center.id === centerId) : undefined;
  if (!entry) redirect("/proctor");
  return { supabase, user, access, entry };
}

/**
 * Staff rows of `centerIds` with the user's name and email. Service role: call only after
 * `requireCenterAccess` (or the admin layout's check) has passed for these centers.
 */
export async function loadStaffWithNames(centerIds: number[]): Promise<StaffWithUser[]> {
  if (centerIds.length === 0) return [];
  const admin = createAdminClient<Database>();
  const { data, error } = await admin
    .from("testing_center_staff")
    .select(
      "id, testing_center_id, user_id, role, disabled, created_at, users!testing_center_staff_user_id_fkey(name, email, sis_user_id)"
    )
    .in("testing_center_id", centerIds)
    .order("created_at");
  if (error) throw new Error(`Failed to load testing center staff: ${error.message}`);
  return (data ?? []).map((row) => {
    const u = row.users as { name: string | null; email: string | null; sis_user_id: number | null } | null;
    return {
      id: row.id,
      testing_center_id: row.testing_center_id,
      user_id: row.user_id,
      role: row.role,
      disabled: row.disabled,
      created_at: row.created_at,
      name: u?.name ?? null,
      email: u?.email ?? null,
      sis_user_id: u?.sis_user_id ?? null
    };
  });
}

/** Shown for a user with no name on file. Never falls back to the email. */
export const UNNAMED_USER = "Unnamed user";

/**
 * Display names (no email, no NUID) of the staff of `centerIds`, keyed by user id. Service role:
 * call only after `requireCenterAccess` has passed for these centers.
 */
export async function loadStaffNames(centerIds: number[]): Promise<Record<string, string>> {
  if (centerIds.length === 0) return {};
  const admin = createAdminClient<Database>();
  const { data, error } = await admin
    .from("testing_center_staff")
    .select("user_id, users!testing_center_staff_user_id_fkey(name)")
    .in("testing_center_id", centerIds);
  if (error) throw new Error(`Failed to load testing center staff: ${error.message}`);
  const out: Record<string, string> = {};
  for (const row of data ?? []) {
    const u = row.users as { name: string | null } | null;
    out[row.user_id] = u?.name ?? UNNAMED_USER;
  }
  return out;
}

/**
 * Display names (no email) for audit actors (proctors), keyed by user id. Null ids (the actor's
 * account was deleted) are skipped. Service role; check access first.
 */
export async function loadUserNames(userIds: ReadonlyArray<string | null>): Promise<Record<string, string>> {
  const unique = [...new Set(userIds.filter((id): id is string => typeof id === "string"))];
  if (unique.length === 0) return {};
  const admin = createAdminClient<Database>();
  const { data, error } = await admin.from("users").select("user_id, name").in("user_id", unique);
  if (error) throw new Error(`Failed to load user names: ${error.message}`);
  const out: Record<string, string> = {};
  for (const u of data ?? []) out[u.user_id] = u.name ?? UNNAMED_USER;
  return out;
}
