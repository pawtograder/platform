/**
 * proctor-staff-lookup: find an existing Pawtograder user by exact email (case-insensitive) or exact
 * NUID, so a center admin can add them as a proctor without being granted SELECT on `users`.
 * Center admin or above; works on a disabled center (staff can be set up before it opens).
 *
 * Returns at most one user and their existing staff row at this center. There is no partial
 * matching, so the function cannot be used to browse the user list.
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { readValidated, serveNoStore } from "../_shared/cbtf/edge.ts";
import { validateStaffLookupRequest } from "../_shared/cbtf/requests.ts";
import type { ProctorStaffLookupResponse } from "../_shared/FunctionTypes.d.ts";
import {
  assertRoleLookupSucceeded,
  assertUserIsTestingCenterStaff,
  IllegalArgumentError,
  UserVisibleError
} from "../_shared/HandlerUtils.ts";

/** Escape LIKE metacharacters so the pattern matches only the literal email. */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

async function handleRequest(req: Request, scope: Sentry.Scope): Promise<ProctorStaffLookupResponse> {
  const { testing_center_id, query } = await readValidated(req, validateStaffLookupRequest);
  const { center, adminSupabase } = await assertUserIsTestingCenterStaff(
    testing_center_id,
    "center_admin",
    req.headers.get("Authorization"),
    scope,
    { allowDisabledCenter: true }
  );
  scope.setTag("staff_lookup_kind", query.kind);

  let candidates: Array<{ user_id: string; name: string | null; email: string | null; sis_user_id: number | null }>;
  if (query.kind === "email") {
    // PostgREST reads `*` in a LIKE pattern as `%`; no institutional email contains one.
    if (query.email.includes("*")) throw new IllegalArgumentError("query must be an exact email address or NUID");
    const { data, error } = await adminSupabase
      .from("users")
      .select("user_id, name, email, sis_user_id")
      .ilike("email", escapeLike(query.email))
      .limit(5);
    assertRoleLookupSucceeded(error, "User lookup");
    // Re-check exactly, so a LIKE subtlety can never widen the match.
    candidates = (data ?? []).filter((u) => (u.email as string | null)?.trim().toLowerCase() === query.email);
  } else {
    const { data, error } = await adminSupabase
      .from("users")
      .select("user_id, name, email, sis_user_id")
      .eq("sis_user_id", query.sis_user_id)
      .limit(5);
    assertRoleLookupSucceeded(error, "User lookup");
    candidates = data ?? [];
  }

  if (candidates.length > 1) {
    throw new UserVisibleError("More than one Pawtograder account matches. Contact a platform admin.", 409);
  }
  const found = candidates[0];
  if (!found) return { user: null, assignment: null };

  const { data: staff, error: staffError } = await adminSupabase
    .from("testing_center_staff")
    .select("role, disabled")
    .eq("testing_center_id", center.id)
    .eq("user_id", found.user_id)
    .maybeSingle();
  assertRoleLookupSucceeded(staffError, "Testing center staff lookup");

  return {
    user: {
      user_id: found.user_id,
      name: (found.name as string | null) ?? null,
      email: (found.email as string | null) ?? null,
      sis_user_id: (found.sis_user_id as number | null) ?? null
    },
    assignment: staff ? { role: staff.role, disabled: staff.disabled } : null
  };
}

Deno.serve((req: Request) => serveNoStore(req, handleRequest));
