import { PostgrestFilterBuilder } from "https://esm.sh/@supabase/postgrest-js@1.19.2";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { Database } from "./SupabaseTypes.d.ts";
// Import for side effect. Module evaluation order guarantees this runs to completion before any
// code in this file, so the ~50 functions that rely on importing HandlerUtils to get Sentry keep
// exactly the behavior they had when the init lived here.
import "./SentryInit.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "./requestScopedAuthOptions.ts";
import { BoundedJsonError, DEFAULT_MAX_JSON_BODY_BYTES, readBoundedJsonBody } from "./boundedJson.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type"
};

// --- Per-function log tagging -------------------------------------------------
// All ~49 functions share one pod's stdout behind the demuxer (main.ts), so logs
// aren't filterable BY function unless each line carries the function name. The
// demuxer passes the name to each worker as the EDGE_FUNCTION_NAME env var; here
// we prefix this isolate's console output with `[fn=<name>]` so
// `{component="functions"} |= "[fn=<name>]"` works in Loki/Grafana/
// `scripts/edge-logs.sh`. Done once per isolate and safe: the edge-runtime
// creates each worker against a single function's servicePath, so the isolate
// only ever serves that one function — the name is constant for its lifetime.
// Exported so the few functions that don't use wrapRequestHandler can call it
// at entry too.
let fnLogContextInstalled = false;
export function installFunctionLogContext(): string | null {
  const fn = Deno.env.get("EDGE_FUNCTION_NAME") ?? null;
  if (fnLogContextInstalled || !fn) return fn;
  fnLogContextInstalled = true;
  const prefix = `[fn=${fn}]`;
  const c = console as unknown as Record<string, (...a: unknown[]) => void>;
  for (const m of ["log", "info", "warn", "error", "debug"]) {
    const orig = c[m]?.bind(console);
    if (!orig) continue;
    c[m] = (...args: unknown[]) => orig(prefix, ...args);
  }
  return fn;
}

/**
 * Add comprehensive database operation tags to Sentry scope
 */
export function tagDatabaseOperation(
  scope: Sentry.Scope,
  operation: string,
  table: string,
  filters?: Record<string, string | number | boolean>
) {
  scope?.setTag("db_operation", operation);
  scope?.setTag("db_table", table);
  if (filters) {
    Object.entries(filters).forEach(([key, value]) => {
      scope?.setTag(`db_filter_${key}`, String(value));
    });
  }
}

/**
 * Add user context tags to Sentry scope
 */
export function tagUserContext(scope: Sentry.Scope, userId: string, role?: string, courseId?: number) {
  scope?.setTag("user_id", userId);
  if (role) scope?.setTag("user_role", role);
  if (courseId) scope?.setTag("course_id", courseId.toString());
}

/**
 * Add API call tags to Sentry scope
 */
export function tagApiCall(
  scope: Sentry.Scope,
  service: "github" | "canvas" | "chime" | "supabase",
  operation: string,
  resource?: string
) {
  scope?.setTag("api_service", service);
  scope?.setTag("api_operation", operation);
  if (resource) scope?.setTag("api_resource", resource);
}
/**
 * Check if the request is authenticated with the service role key.
 * This allows scripts and internal services to call edge functions without user context.
 */
export function isServiceRoleRequest(authHeader: string | null): boolean {
  if (!authHeader) return false;
  const token = authHeader.replace("Bearer ", "");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  return token === serviceRoleKey;
}

export async function assertUserIsInstructor(courseId: number, authHeader: string) {
  const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS,
    global: {
      headers: { Authorization: authHeader }
    }
  });
  const token = authHeader.replace("Bearer ", "");
  const {
    data: { user },
    error
  } = await supabase.auth.getUser(token);
  if (error) {
    console.error(error);
  }
  assertAuthLookupSucceeded(error);
  if (!user) {
    throw new SecurityError("User not found");
  }
  const { data: enrollment, error: enrollmentError } = await supabase
    .from("user_roles")
    .select("*")
    .eq("user_id", user.id)
    .eq("class_id", courseId)
    .eq("role", "instructor")
    .maybeSingle();
  // maybeSingle, so an absent row is `null` with no error and any error is a real failure.
  assertRoleLookupSucceeded(enrollmentError, "Role lookup");
  if (!enrollment) {
    //OK if user is an ADMIN of any course
    const { data: adminEnrollment, error: adminError } = await supabase
      .from("user_roles")
      .select("*")
      .eq("user_id", user.id)
      .eq("role", "admin");
    // Denying instructor access because the admin fallback query failed would be the same mistake.
    assertRoleLookupSucceeded(adminError, "Role lookup");
    if (adminEnrollment && adminEnrollment.length > 0) {
      return { supabase, enrollment: adminEnrollment[0] };
    }
    throw new SecurityError("User is not an instructor for this course");
  }
  return { supabase, enrollment };
}

/**
 * Assert that the user is an instructor OR the request is from service role.
 * Use this for functions that need to be callable both by instructors in the UI
 * and by admin scripts using the service role key.
 */
export async function assertUserIsInstructorOrServiceRole(courseId: number, authHeader: string | null) {
  if (!authHeader) {
    throw new SecurityError("Authorization header required");
  }

  // Allow service role requests (for scripts and internal services)
  if (isServiceRoleRequest(authHeader)) {
    const adminSupabase = createClient<Database>(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: REQUEST_SCOPED_AUTH_OPTIONS }
    );
    return { supabase: adminSupabase, enrollment: null, isServiceRole: true };
  }

  // Otherwise, check for instructor role
  const result = await assertUserIsInstructor(courseId, authHeader);
  return { ...result, isServiceRole: false };
}

/**
 * Assert that the user holds `capability` in the course (#1010, docs/capabilities.md), OR the request is
 * from the service role. It asks user_class_ids_with_capability(), the same function RLS uses, so an
 * edge function and the policies it sits next to give the same answer. Every capability is on the
 * default instructor role, so this replaces assertUserIsInstructorOrServiceRole for an action a
 * capability covers. As with the instructor check, an admin of any course also passes.
 */
export async function assertUserHasCapabilityOrServiceRole(
  courseId: number,
  capability: string,
  authHeader: string | null
) {
  if (!authHeader) {
    throw new SecurityError("Authorization header required");
  }
  if (isServiceRoleRequest(authHeader)) {
    const adminSupabase = createClient<Database>(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: REQUEST_SCOPED_AUTH_OPTIONS }
    );
    return { supabase: adminSupabase, isServiceRole: true };
  }

  const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS,
    global: {
      headers: { Authorization: authHeader }
    }
  });
  const token = authHeader.replace("Bearer ", "");
  const {
    data: { user },
    error
  } = await supabase.auth.getUser(token);
  if (error) {
    console.error(error);
  }
  assertAuthLookupSucceeded(error);
  if (!user) {
    throw new SecurityError("User not found");
  }
  const { data: classIds, error: capabilityError } = await supabase.rpc("user_class_ids_with_capability", {
    p_capability: capability
  });
  assertRoleLookupSucceeded(capabilityError, "Capability lookup");
  // Number(): a body that sends class_id as a string still matches, as the old .eq() lookup did.
  if ((classIds ?? []).includes(Number(courseId))) {
    return { supabase, isServiceRole: false };
  }
  const { data: adminEnrollment, error: adminError } = await supabase
    .from("user_roles")
    .select("id")
    .eq("user_id", user.id)
    .eq("role", "admin");
  assertRoleLookupSucceeded(adminError, "Role lookup");
  if (adminEnrollment && adminEnrollment.length > 0) {
    return { supabase, isServiceRole: false };
  }
  throw new SecurityError(`User does not have ${capability} for this course`);
}
/**
 * Distinguish "the authorization question was answered no" from "the authorization question could not
 * be asked".
 *
 * These assertions read the caller's roles over PostgREST and treated a missing row and a failed query
 * identically, so while Kong was returning 502s during e2e runs, enrolled students were told
 * `SecurityError` — 401, "not enrolled in this course". Nothing retries a 401, and the resulting Sentry
 * events are indistinguishable from the genuine denials that the negative-path tests produce, so the
 * failure hid inside expected noise.
 *
 * `.single()` reports "no unique row" as PGRST116, which IS the denial and must keep its current
 * status. Every other error — a 5xx, a transport failure, a schema problem — means we do not know the
 * answer, and saying so as a retryable 503 is both true and actionable.
 */
export function assertRoleLookupSucceeded(error: { code?: string; message: string } | null, operation: string): void {
  if (!error || error.code === "PGRST116") return;
  throw new UserVisibleError(`${operation} is temporarily unavailable: ${error.message}`, 503);
}

/**
 * Same, for the auth server. Only an explicit 4xx is a statement about the token.
 *
 * Note the range check rather than `< 500`: `@supabase/auth-js` reports a transport failure (DNS,
 * connection refused, CORS) as an `AuthRetryableFetchError` carrying `status: 0`, so a naive "below
 * 500 means the auth server answered" test would classify exactly the outage this guard exists to
 * catch as a 401. Anything that is not a 4xx — 0, absent, 3xx, 5xx — means we never got an answer.
 */
export function assertAuthLookupSucceeded(error: { status?: number; message: string } | null | undefined): void {
  if (!error) return;
  if (error.status !== undefined && error.status >= 400 && error.status < 500) return;
  throw new UserVisibleError(`Authentication is temporarily unavailable: ${error.message}`, 503);
}

/**
 * Assert that the caller is a platform admin (has an `admin` role in any class),
 * or is the service role. Use for admin-only functions that are not scoped to a
 * single course (e.g. listing GitHub App installations for the create-class form).
 */
export async function assertUserIsAdmin(authHeader: string | null) {
  if (!authHeader) {
    throw new SecurityError("Authorization header required");
  }
  if (isServiceRoleRequest(authHeader)) {
    const adminSupabase = createClient<Database>(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: REQUEST_SCOPED_AUTH_OPTIONS }
    );
    return { supabase: adminSupabase, isServiceRole: true as const };
  }
  const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS,
    global: {
      headers: { Authorization: authHeader }
    }
  });
  const token = authHeader.replace("Bearer ", "");
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  assertAuthLookupSucceeded(userError);
  const user = userData?.user;
  if (!user) {
    throw new SecurityError("User not found");
  }
  // Mirror authorize_for_admin(): a disabled admin role must not authorize.
  const { data: adminEnrollment, error: adminError } = await supabase
    .from("user_roles")
    .select("id")
    .eq("user_id", user.id)
    .eq("role", "admin")
    .eq("disabled", false)
    .limit(1);
  // No `.single()` here, so an empty result is `[]` and any error at all is a real failure.
  assertRoleLookupSucceeded(adminError, "Role lookup");
  if (!adminEnrollment || adminEnrollment.length === 0) {
    throw new SecurityError("User is not an admin");
  }
  return { supabase, isServiceRole: false as const };
}
export type TestingCenterStaffRole = "proctor" | "center_admin";
export type TestingCenterRow = Database["public"]["Tables"]["testing_centers"]["Row"];
export type AuthenticatedUser = { id: string; email?: string | null };

/**
 * Resolve the caller's Bearer JWT to a user, or throw `SecurityError` (401). Does not read the
 * request body, so a function can authenticate before it parses anything the caller sent.
 */
export async function authenticateBearerUser(
  authHeader: string | null,
  scope?: Sentry.Scope
): Promise<AuthenticatedUser> {
  if (!authHeader || !/^Bearer\s+\S+/i.test(authHeader)) {
    throw new SecurityError("Authorization header required");
  }
  const token = authHeader.replace(/^Bearer\s+/i, "");
  const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS,
    global: { headers: { Authorization: authHeader } }
  });
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  assertAuthLookupSucceeded(userError);
  const user = userData?.user;
  if (!user) {
    throw new SecurityError("User not found");
  }
  scope?.setTag("user_id", user.id);
  return { id: user.id, email: user.email ?? null };
}

export { DEFAULT_MAX_JSON_BODY_BYTES } from "./boundedJson.ts";

/**
 * `readBoundedJsonBody` (boundedJson.ts) with its failures as `UserVisibleError`: 413 for a body
 * over `maxBytes`, 400 for anything but a JSON object. Call it only after the caller is
 * authenticated.
 */
export async function readBoundedJson(
  req: Request,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES
): Promise<Record<string, unknown>> {
  try {
    return await readBoundedJsonBody(req, maxBytes);
  } catch (e) {
    if (e instanceof BoundedJsonError) throw new UserVisibleError(e.message, e.status);
    throw e;
  }
}

/**
 * Assert that an authenticated caller (`authenticateBearerUser`) may act on a CBTF testing center
 * with at least `minRole`: a platform admin (an enabled `user_roles` row with role `admin`, as in
 * `authorize_for_admin()`), or an enabled `testing_center_staff` row for the center. `center_admin`
 * satisfies `proctor`. Mirrors `public.user_testing_center_ids()` in the CBTF migration.
 *
 * The check runs before the center is read, so a caller with no access learns nothing about which
 * centers exist. A disabled center is refused unless `allowDisabledCenter` is set (staff management
 * still works on a disabled center; check-in does not).
 *
 * Tags the Sentry scope with `user_id` and `testing_center_id` only. Returns the service-role client
 * the `proctor-*` functions write the audit log with, and the actor's email and name for PrairieTest
 * attribution.
 */
export async function assertUserIsTestingCenterStaff(
  user: AuthenticatedUser,
  testingCenterId: number,
  minRole: TestingCenterStaffRole,
  scope?: Sentry.Scope,
  { allowDisabledCenter = false }: { allowDisabledCenter?: boolean } = {}
) {
  if (!Number.isSafeInteger(testingCenterId) || testingCenterId <= 0) {
    throw new IllegalArgumentError("testing_center_id must be a positive integer");
  }
  scope?.setTag("user_id", user.id);
  scope?.setTag("testing_center_id", String(testingCenterId));

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  const [adminResult, staffResult] = await Promise.all([
    adminSupabase
      .from("user_roles")
      .select("id")
      .eq("user_id", user.id)
      .eq("role", "admin")
      .eq("disabled", false)
      .limit(1),
    adminSupabase
      .from("testing_center_staff")
      .select("role")
      .eq("testing_center_id", testingCenterId)
      .eq("user_id", user.id)
      .eq("disabled", false)
      .maybeSingle()
  ]);
  assertRoleLookupSucceeded(adminResult.error, "Role lookup");
  assertRoleLookupSucceeded(staffResult.error, "Testing center staff lookup");

  const isPlatformAdmin = (adminResult.data?.length ?? 0) > 0;
  const staffRole = staffResult.data?.role ?? null;
  const staffSatisfies = staffRole === "center_admin" || (staffRole === "proctor" && minRole === "proctor");
  if (!isPlatformAdmin && !staffSatisfies) {
    const denied = new SecurityError(
      minRole === "center_admin"
        ? "You are not a center admin for this testing center"
        : "You are not on the staff of this testing center"
    );
    denied.status = 403;
    throw denied;
  }
  const role: "admin" | TestingCenterStaffRole = isPlatformAdmin ? "admin" : staffRole!;
  scope?.setTag("testing_center_role", role);

  const { data: center, error: centerError } = await adminSupabase
    .from("testing_centers")
    .select("*")
    .eq("id", testingCenterId)
    .maybeSingle();
  assertRoleLookupSucceeded(centerError, "Testing center lookup");
  if (!center) {
    throw new NotFoundError("Testing center not found");
  }
  if (!center.enabled && !allowDisabledCenter) {
    throw new UserVisibleError("This testing center is disabled", 403);
  }

  const { data: profile, error: profileError } = await adminSupabase
    .from("users")
    .select("email, name")
    .eq("user_id", user.id)
    .maybeSingle();
  assertRoleLookupSucceeded(profileError, "User lookup");
  const actorEmail = (profile?.email as string | null | undefined) ?? user.email ?? null;
  if (!actorEmail) {
    throw new UserVisibleError(
      "Your account has no email address, which PrairieTest needs to attribute check-ins",
      400
    );
  }
  const actorName = (profile?.name as string | null | undefined) ?? actorEmail;

  return {
    user,
    role,
    center: center as TestingCenterRow,
    adminSupabase,
    actor: { user_id: user.id, email: actorEmail, name: actorName }
  };
}

export async function assertUserIsInstructorOrGrader(courseId: number, authHeader: string) {
  const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS,
    global: {
      headers: { Authorization: authHeader }
    }
  });
  const token = authHeader.replace("Bearer ", "");
  const {
    data: { user },
    error
  } = await supabase.auth.getUser(token);
  if (error) {
    console.error(error);
  }
  assertAuthLookupSucceeded(error);
  if (!user) {
    throw new SecurityError("User not found");
  }
  const { data: enrollment, error: enrollmentError } = await supabase
    .from("user_roles")
    .select("*")
    .eq("user_id", user.id)
    .eq("class_id", courseId)
    .in("role", ["instructor", "grader"])
    .single();
  assertRoleLookupSucceeded(enrollmentError, "Role lookup");
  if (!enrollment) {
    throw new SecurityError("User is not an instructor or grader for this course");
  }
  return { supabase, enrollment };
}
export async function assertUserIsInCourse(courseId: number, authHeader: string) {
  const supabase = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS,
    global: {
      headers: { Authorization: authHeader }
    }
  });
  const token = authHeader.replace("Bearer ", "");
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  assertAuthLookupSucceeded(userError);
  const user = userData?.user;
  if (!user) {
    throw new SecurityError("User not found");
  }
  const { data: enrollment, error: enrollmentError } = await supabase
    .from("user_roles")
    .select("*, classes(*)")
    .eq("user_id", user.id)
    .eq("class_id", courseId)
    .single();
  assertRoleLookupSucceeded(enrollmentError, "Enrollment lookup");
  if (!enrollment) {
    throw new SecurityError("User is not enrolled in this course");
  }
  return { supabase, enrollment };
}

/**
 * Read a request body as a JSON object, or fail with a 400 the caller can act on.
 *
 * `await req.json()` throws a SyntaxError on a malformed body, and destructuring its result throws
 * a TypeError when the body is JSON `null` or a bare scalar. Neither is one of the typed errors
 * {@link wrapRequestHandler} classifies, so both came back as a 500 "Internal Server Error" AND
 * were captured to Sentry: a caller sending a bad body paged us and learned nothing about what was
 * wrong with their request.
 *
 * Arrays are rejected alongside `null`, because every handler here destructures named fields off
 * this value and an array would quietly produce `undefined` for all of them — the same shape as a
 * body that omitted everything, reported as if it were a missing-field problem.
 *
 * Returns `Record<string, unknown>` deliberately: the body is a claim about the caller, so the
 * fields still have to be checked one by one. This only establishes that there is an object to
 * check them on.
 */
export async function readJsonObjectBody(req: Request): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    throw new UserVisibleError("Request body must be valid JSON", 400);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UserVisibleError("Request body must be a JSON object", 400);
  }
  return parsed as Record<string, unknown>;
}

export async function wrapRequestHandler(
  req: Request,
  handler: (req: Request, scope: Sentry.Scope) => Promise<unknown>,
  {
    recordUserVisibleErrors,
    recordSecurityErrors
  }:
    | {
        recordUserVisibleErrors?: boolean;
        recordSecurityErrors?: boolean;
      }
    | undefined = { recordUserVisibleErrors: true, recordSecurityErrors: true }
) {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  const functionName = installFunctionLogContext();
  const scope = new Sentry.Scope();
  if (functionName) scope.setTag("function", functionName);
  scope.setTag("URL", req.url);
  scope.setTag("Method", req.method);
  try {
    let data = await handler(req, scope);
    if (!data) {
      data = {};
    }
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json"
      }
    });
  } catch (e) {
    console.error(e);
    if (e instanceof UserVisibleError) {
      if (recordUserVisibleErrors) {
        Sentry.captureException(e, scope);
      }
    } else if (e instanceof SecurityError) {
      // Job tokens are rejected before the repository is known, so nothing reaches workflow_run_error
      // either. Report them even where ordinary denials are muted.
      if (e instanceof JobTokenRejectedError) {
        scope.setTag("job_token_rejected", e.reason);
      }
      if (recordSecurityErrors || e instanceof JobTokenRejectedError) {
        Sentry.captureException(e, scope);
      }
    } else if (!(e instanceof NotFoundError) && !(e instanceof IllegalArgumentError)) {
      // Generic/unexpected server fault — capture it. Expected client-facing
      // conditions (NotFoundError → 404, IllegalArgumentError → 400) have their own
      // clean responses below and must NOT page us via Sentry. Previously they fell
      // into this branch and were captured — e.g. every read of a repo whose org
      // hasn't installed the GitHub App (common in e2e against synthetic orgs)
      // produced a noisy error event.
      Sentry.captureException(e, scope);
    }
    const genericErrorHeaders = {
      "Content-Type": "application/json",
      ...corsHeaders
    };
    if (e instanceof SecurityError) {
      return new Response(
        JSON.stringify({
          error: {
            recoverable: false,
            message: e.details,
            details: e.details
          }
        }),
        {
          headers: genericErrorHeaders,
          status: e.status
        }
      );
    }
    if (e instanceof UserVisibleError) {
      // Surface the actual message to clients; the previous "Internal Server Error" title
      // was shown in UIs that only display `error.message`, hiding `details`.
      return new Response(
        JSON.stringify({
          error: {
            recoverable: e.status >= 500,
            message: e.details,
            details: e.details
          }
        }),
        {
          headers: genericErrorHeaders,
          status: e.status
        }
      );
    }
    if (e instanceof NotFoundError) {
      return new Response(
        JSON.stringify({
          error: {
            recoverable: false,
            message: "Not Found",
            // Surface the thrower's actionable detail when present (e.g. the
            // "install the GitHub App on <org>" guidance) instead of swallowing
            // it; fall back to the generic message otherwise.
            details: e.details || "The requested resource was not found"
          }
        }),
        {
          headers: genericErrorHeaders,
          status: e.status
        }
      );
    }
    if (e instanceof IllegalArgumentError) {
      return new Response(
        JSON.stringify({
          error: {
            recoverable: true,
            message: e.details,
            details: e.details
          }
        }),
        {
          headers: genericErrorHeaders,
          status: e.status
        }
      );
    }
    return new Response(
      JSON.stringify({
        error: {
          recoverable: true,
          message: "Internal Server Error",
          details: "An unknown error occurred"
        }
      }),
      {
        headers: genericErrorHeaders,
        // Every typed branch above sets a status; this catch-all did not, and Response defaults to
        // 200. So an unclassified throw — a TypeError, an OOM, anything not one of our error types —
        // was reported to the caller as a SUCCESSFUL request with an error object in the body.
        // Latent in most functions, since only a caller that inspects the body would notice.
        status: 500
      }
    );
  } finally {
    // Under `policy: per_request` the isolate is torn down as soon as this
    // response is returned, taking Sentry's in-memory transport queue with it.
    // Without an explicit flush, everything captured above — and every
    // captureException/captureMessage a handler made — is silently discarded.
    // Before this, `Sentry.flush()` was called in exactly one function of 55,
    // so error reporting from the edge tier was mostly fiction.
    //
    // Flushed unconditionally rather than only on the error path: handlers
    // capture directly too, and with an empty queue this resolves immediately.
    // The 2s ceiling bounds the worst case — losing an event is better than
    // holding an isolate (and one of `maxParallelism` admission slots) open.
    await Sentry.flush(2000);
  }
}
export class SecurityError extends Error {
  details: string;
  status: number = 401;
  constructor(details: string) {
    super("Security Error");
    this.details = details;
  }
}

/** An Actions job token rejected by `validateOIDCToken`. Responds like any SecurityError. */
export class JobTokenRejectedError extends SecurityError {
  reason: "issuer" | "provider" | "audience";
  constructor(reason: "issuer" | "provider" | "audience", details: string) {
    super(details);
    this.reason = reason;
  }
}

export class UserVisibleError extends Error {
  details: string;
  status: number;
  constructor(details: string, status: number = 500) {
    super(details);
    this.details = details;
    this.status = status;
  }
}

export class IllegalArgumentError extends Error {
  details: string;
  status: number = 400;
  constructor(details: string) {
    super("Illegal Argument");
    this.details = details;
  }
}
export class NotFoundError extends Error {
  details: string;
  status: number = 404;
  constructor(details: string) {
    super(details);
    this.details = details;
  }
}

type FetchAllPagesResult<T> = { data: NonNullable<T[]>; error: null } | { data: null; error: NonNullable<unknown> };

/**
 * Helper function to fetch all pages of a Supabase query result.
 * Handles pagination automatically and returns all results combined.
 *
 * Invariant: If error is null, data is guaranteed to be a valid T[] array (never null)
 *
 * @param queryBuilder - Function that returns a Supabase query (without limit/offset)
 * @param pageSize - Number of records to fetch per page (default: 1000)
 * @returns Promise<FetchAllPagesResult<T>> - All results or error
 *
 * @example
 * ```typescript
 * const { data: allStudents, error } = await fetchAllPages(() =>
 *   supabase
 *     .from("user_roles")
 *     .select("users(github_username)")
 *     .eq("class_id", course_id)
 *     .or("role.eq.student")
 * );
 * if (error) {
 *   console.error(error);
 *   return;
 * }
 * // allStudents is guaranteed to be T[] here (never null)
 * ```
 */
export async function fetchAllPages<T>(
  query: PostgrestFilterBuilder<
    Database["public"],
    Database["public"]["Tables"]["user_roles"]["Row"],
    Database["public"]["Tables"]["user_roles"]["Row"][]
  >,
  pageSize: number = 1000
): Promise<FetchAllPagesResult<T>> {
  try {
    const allResults: T[] = [];
    let offset = 0;
    let hasMoreData = true;

    while (hasMoreData) {
      const { data, error } = await query.range(offset, offset + pageSize - 1);

      if (error || !data) {
        return { data: null, error: error as NonNullable<unknown> };
      }

      // Handle the case where data is null but no error occurred
      if (data === null) {
        // This shouldn't happen with Supabase, but handle it defensively
        hasMoreData = false;
      } else if (Array.isArray(data) && data.length > 0) {
        // @ts-expect-error Types are weird and sometimes it doesn't know that data is T[]
        allResults.push(...data);

        // If we got less than the page size, we've reached the end
        if (data.length < pageSize) {
          hasMoreData = false;
        } else {
          offset += pageSize;
        }
      } else {
        // data is an empty array, no more pages
        hasMoreData = false;
      }
    }

    return { data: allResults, error: null };
  } catch (error) {
    return { data: null, error: error as NonNullable<unknown> };
  }
}
