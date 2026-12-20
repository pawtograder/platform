/**
 * Plumbing shared by the `proctor-*` edge functions: no-store responses, the audit insert, and the
 * Realtime delta to sibling desks.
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
  wrapRequestHandler
} from "../HandlerUtils.ts";
import type { Database } from "../SupabaseTypes.d.ts";
import { UpstreamError } from "./http.ts";
import type { Validated } from "./requests.ts";

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache"
} as const;

/** `wrapRequestHandler`, with no-store headers on every response (success and error). */
export async function serveNoStore(
  req: Request,
  handler: (req: Request, scope: Sentry.Scope) => Promise<unknown>
): Promise<Response> {
  const res = await wrapRequestHandler(req, handler);
  for (const [k, v] of Object.entries(NO_STORE_HEADERS)) res.headers.set(k, v);
  return res;
}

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
