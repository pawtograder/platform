/**
 * Plumbing shared by the `proctor-*` edge functions: no-store responses, per-proctor rate limits,
 * the audit inserts, and the Realtime delta to sibling desks.
 *
 * Nothing here logs a card serial, a photo, or a student identifier. Sentry gets the error kind and
 * HTTP status only.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { ProctorCheckInBroadcast } from "../FunctionTypes.d.ts";
import {
  assertUserIsTestingCenterStaff,
  authenticateBearerUser,
  DEFAULT_MAX_JSON_BODY_BYTES,
  IllegalArgumentError,
  readBoundedJson,
  type TestingCenterStaffRole,
  UserVisibleError,
  wrapRequestHandler
} from "../HandlerUtils.ts";
import type { Database } from "../SupabaseTypes.d.ts";
import { UpstreamError } from "./http.ts";
import type { Validated } from "./requests.ts";

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache"
} as const;

/** Seconds a rate-limited caller is told to wait: the length of a rate-limit window. */
export const RATE_LIMIT_WINDOW_SECONDS = 60;

/**
 * `wrapRequestHandler`, with no-store headers on every response (success and error), and
 * `Retry-After` on a 429.
 */
export async function serveNoStore(
  req: Request,
  handler: (req: Request, scope: Sentry.Scope) => Promise<unknown>
): Promise<Response> {
  const res = await wrapRequestHandler(req, handler);
  for (const [k, v] of Object.entries(NO_STORE_HEADERS)) res.headers.set(k, v);
  if (res.status === 429) res.headers.set("Retry-After", String(RATE_LIMIT_WINDOW_SECONDS));
  return res;
}

/** The authenticated staff member a `proctor-*` call acts as (from `assertUserIsTestingCenterStaff`). */
export type ProctorActor = { user_id: string; email: string; name: string };

/**
 * Who acted, as copied onto every audit row. `actor_user_id` is set to NULL if the account is later
 * deleted; the snapshots keep the row attributable.
 */
export function actorSnapshot(actor: ProctorActor) {
  return {
    actor_user_id: actor.user_id,
    actor_name_snapshot: clip(actor.name, 300),
    actor_email_snapshot: clip(actor.email, 320)
  };
}

/**
 * Per-proctor limits, per `RATE_LIMIT_WINDOW_SECONDS`. `prairietest_card_lookup` is per API token:
 * prairietest-card-lookup passes the token id as the actor.
 */
export type ProctorRateLimitEndpoint =
  | "proctor_lookup_card"
  | "proctor_lookup_manual"
  | "proctor_staff_lookup"
  | "prairietest_card_lookup";

/** A positive integer from `envName`, else `fallback` (an unset, blank or invalid value is ignored). */
export function rateLimitFromEnv(envName: string, fallback: number): number {
  const raw = Deno.env.get(envName)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/**
 * Count one request by `actorUserId` against `endpoint` and return whether it is within `limit`
 * for the current window (`consume_proctor_rate_limit`, atomic in Postgres). Fails closed: if the
 * counter cannot be read the request is refused with a 503, since an unmetered lookup is what the
 * limit exists to prevent.
 */
export async function consumeRateLimit(
  adminSupabase: SupabaseClient<Database>,
  actorUserId: string,
  endpoint: ProctorRateLimitEndpoint,
  limit: number,
  scope: Sentry.Scope
): Promise<boolean> {
  const { data, error } = await adminSupabase.rpc("consume_proctor_rate_limit", {
    p_actor_user_id: actorUserId,
    p_endpoint: endpoint,
    p_limit: limit,
    p_window_seconds: RATE_LIMIT_WINDOW_SECONDS
  });
  if (error || typeof data !== "boolean") {
    scope.setTag("rate_limit_check_failed", "true");
    Sentry.captureException(new Error(`consume_proctor_rate_limit failed: ${error?.code ?? "no result"}`), scope);
    throw new UserVisibleError("The check-in desk could not check its request limit. Try again shortly.", 503);
  }
  if (!data) scope.setTag("rate_limited", endpoint);
  return data;
}

export const RATE_LIMITED_MESSAGE = "Too many lookups in the last minute. Wait a minute and try again.";

/**
 * The front door of every `proctor-*` function, in this order:
 *  1. Authenticate the Bearer JWT. No valid JWT is a 401 before a byte of the body is read, so an
 *     anonymous caller cannot make us parse anything.
 *  2. Read the body, capped at 64 KB (413 above that; 400 unless it is a JSON object).
 *  3. Check the caller's role at the body's `testing_center_id` (403 if they have none).
 *  4. Validate the rest of the body (400 naming the field).
 */
export async function authorizeAndReadValidated<T extends { testing_center_id: number }>(
  req: Request,
  validate: (body: Record<string, unknown>) => Validated<T>,
  minRole: TestingCenterStaffRole,
  scope: Sentry.Scope,
  opts: { allowDisabledCenter?: boolean } = {}
) {
  const user = await authenticateBearerUser(req.headers.get("Authorization"), scope);
  const raw = await readBoundedJson(req, DEFAULT_MAX_JSON_BODY_BYTES);
  const staff = await assertUserIsTestingCenterStaff(user, raw.testing_center_id as number, minRole, scope, opts);
  const result = validate(raw);
  if (!result.ok) throw new IllegalArgumentError(result.error);
  return { ...staff, body: result.value };
}

/** Record an upstream failure in Sentry by kind and status only. */
export function reportUpstreamFailure(scope: Sentry.Scope, e: UpstreamError, operation: string) {
  const s = scope.clone();
  s.setTag("upstream_service", e.service);
  s.setTag("upstream_failure", e.kind);
  s.setTag("upstream_operation", operation);
  if (e.httpStatus) s.setTag("upstream_status", String(e.httpStatus));
  // Expected during an outage; captured so a sustained outage or a bad credential is visible.
  s.setLevel("warning");
  Sentry.captureMessage(`CBTF ${operation}: ${e.message}`, s);
}

/** The `outcome_code` stored for an upstream failure. */
export function upstreamOutcomeCode(e: UpstreamError): string {
  switch (e.kind) {
    case "timeout":
      return "upstream_timeout";
    case "unauthorized":
      return "upstream_unauthorized";
    case "rate_limited":
      return "upstream_rate_limited";
    case "config":
      return "upstream_not_configured";
    case "bad_response":
      return "upstream_bad_response";
    default:
      return "upstream_error";
  }
}

export type CheckInEventInsert = Database["public"]["Tables"]["proctor_check_in_events"]["Insert"];
export type StaffLookupEventInsert = Database["public"]["Tables"]["proctor_staff_lookup_events"]["Insert"];

/**
 * Insert one `proctor_staff_lookup_events` row. Returns false (after reporting to Sentry) if the
 * insert failed; the row holds the query kind, never the query.
 */
export async function insertStaffLookupEvent(
  adminSupabase: SupabaseClient<Database>,
  row: StaffLookupEventInsert,
  scope: Sentry.Scope
): Promise<boolean> {
  const { error } = await adminSupabase.from("proctor_staff_lookup_events").insert(row);
  if (error) {
    scope.setTag("audit_insert_failed", "true");
    Sentry.captureException(new Error(`proctor_staff_lookup_events insert failed: ${error.code ?? "unknown"}`), scope);
    console.error("proctor_staff_lookup_events insert failed", error.code, error.message);
    return false;
  }
  return true;
}

/**
 * Insert one audit row; returns its id and time, or null (after reporting to Sentry) if the insert
 * failed. A failed insert does not undo what PrairieTest already did, so callers report
 * `audit_logged: false` instead of failing the request.
 */
export async function insertCheckInEvent(
  adminSupabase: SupabaseClient<Database>,
  row: CheckInEventInsert,
  scope: Sentry.Scope
): Promise<{ id: number; created_at: string } | null> {
  const { data, error } = await adminSupabase
    .from("proctor_check_in_events")
    .insert(row)
    .select("id, created_at")
    .single();
  if (error || !data) {
    scope.setTag("audit_insert_failed", "true");
    // The Postgres error code and message name a constraint, not a value.
    Sentry.captureException(new Error(`proctor_check_in_events insert failed: ${error?.code ?? "no row"}`), scope);
    console.error("proctor_check_in_events insert failed", error?.code, error?.message);
    return null;
  }
  return data;
}

/**
 * Tell sibling desks to re-read `proctor_check_in_events`. Uses `safe_broadcast` (event
 * `"broadcast"`, private channel), like the database triggers, so nothing is sent to a channel no
 * desk holds a lease on. Failure is reported, not thrown: the check-in already happened.
 */
export async function broadcastCheckInEvent(
  adminSupabase: SupabaseClient<Database>,
  testingCenterId: number,
  payload: ProctorCheckInBroadcast,
  scope: Sentry.Scope
): Promise<void> {
  const { error } = await adminSupabase.rpc("safe_broadcast", {
    p_payload: payload,
    p_event: "broadcast",
    p_channel: `cbtf-center:${testingCenterId}`,
    p_private: true
  });
  if (error) {
    scope.setTag("broadcast_failed", "true");
    Sentry.captureException(new Error(`cbtf-center broadcast failed: ${error.code ?? "unknown"}`), scope);
    console.error("cbtf-center broadcast failed", error.code, error.message);
  }
}

/** `student_sis_user_id` from a 9-digit NUID (fits a Postgres integer). */
export function nuidToSisUserId(nuid: string | null | undefined): number | null {
  if (!nuid || !/^\d{9}$/.test(nuid)) return null;
  return Number(nuid);
}

/** Fit a string into an audit column's length limit. */
export function clip(v: string | null | undefined, max: number): string | null {
  if (!v) return null;
  return v.length <= max ? v : v.slice(0, max);
}
