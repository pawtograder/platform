/**
 * prairietest-webhook: receives PrairieTest allow_access / deny_access deliveries for one course.
 *
 * POST /functions/v1/prairietest-webhook/<webhook_token>
 *
 * The URL token names the course (course_prairietest_configs.webhook_token); the PrairieTest-Signature
 * header, made with that course's Vault-stored secret, authenticates the delivery. An unknown or
 * disabled token, a course without a secret, and a bad or stale signature all answer 401 without
 * saying which. A verified event is applied atomically by apply_prairietest_webhook_event, which
 * also deduplicates redeliveries.
 *
 * Responses follow PrairieTest's contract: 200 once an event is processed (including duplicates,
 * stale events and events that matched no exam or student, which a retry cannot fix); 400 for an
 * envelope PrairieTest should not resend unchanged (unknown type or api_version, malformed data);
 * 500 when looking up the course or applying the event failed, so PrairieTest retries.
 */

import { verifyPrairieTestSignature } from "./signature.ts";

export const PRAIRIETEST_API_VERSION = "2023-07-18";
/** Deliveries are a few hundred bytes; anything far larger is not PrairieTest. */
export const MAX_BODY_BYTES = 256 * 1024;

export type WebhookAuth = { class_id: number; enabled: boolean; secret: string | null };

export type ApplyStatus =
  | "applied"
  | "duplicate"
  | "ignored_stale"
  | "unmatched_exam"
  | "unmatched_user"
  | "missing_submission"
  | "error";

/** The jsonb apply_prairietest_webhook_event returns; fields beyond status depend on the outcome. */
export type ApplyResult = {
  status: ApplyStatus;
  detail?: string;
  action?: string;
  class_id?: number;
  assignment_id?: number | null;
  exam_uuid?: string;
  user_uid?: string;
  user_uin?: string | null;
  cidr_blocks?: string[];
  attempt_id?: number;
  attempt_state?: string;
  [key: string]: unknown;
};

export type PrairieTestEvent = {
  id: string;
  api_version: string;
  created: string;
  type: "allow_access" | "deny_access";
  data: Record<string, unknown>;
};

export type ReportLevel = "error" | "warning";

export interface PrairieTestWebhookDeps {
  lookupAuth(token: string): Promise<WebhookAuth | null>;
  applyEvent(args: {
    classId: number;
    eventId: string;
    eventName: PrairieTestEvent["type"];
    eventCreatedAt: string;
    payload: PrairieTestEvent;
  }): Promise<ApplyResult>;
  /** Sends an alert (Sentry in production). */
  report(level: ReportLevel, message: string, context: Record<string, unknown>): void;
  /** Milliseconds since the epoch; injectable for tests. */
  now?: () => number;
  toleranceSeconds?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const unauthorized = () => json(401, { error: "unauthorized" });

/** The token after `prairietest-webhook` in the path, if it is a UUID. */
export function webhookTokenFromUrl(url: string): string | null {
  const segments = new URL(url).pathname.split("/").filter(Boolean);
  const at = segments.lastIndexOf("prairietest-webhook");
  const token = at >= 0 ? segments[at + 1] : undefined;
  return token && UUID.test(token) ? token.toLowerCase() : null;
}

const isIsoTimestamp = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 256 && value.every((v) => typeof v === "string" && v.length <= 64);

/** The event, or a reason it is not one PrairieTest documents. */
export function parsePrairieTestEvent(raw: unknown): { event: PrairieTestEvent } | { error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { error: "body is not a JSON object" };
  const e = raw as Record<string, unknown>;
  if (typeof e.id !== "string" || e.id.length === 0 || e.id.length > 200) return { error: "missing event id" };
  if (e.api_version !== PRAIRIETEST_API_VERSION) return { error: `unsupported api_version ${String(e.api_version)}` };
  if (!isIsoTimestamp(e.created)) return { error: "missing or invalid created" };
  if (e.type !== "allow_access" && e.type !== "deny_access") return { error: `unknown event type ${String(e.type)}` };
  if (typeof e.data !== "object" || e.data === null || Array.isArray(e.data)) return { error: "missing data" };
  const d = e.data as Record<string, unknown>;
  if (!isIsoTimestamp(d.start) || !isIsoTimestamp(d.end)) return { error: "missing or invalid start/end" };
  if (!isStringArray(d.cidr_blocks)) return { error: "cidr_blocks must be an array of strings" };
  if (e.type === "allow_access") {
    if (typeof d.user_uid !== "string" || d.user_uid.trim() === "" || d.user_uid.length > 320) {
      return { error: "missing user_uid" };
    }
    if (d.user_uin !== undefined && d.user_uin !== null && typeof d.user_uin !== "string") {
      return { error: "user_uin must be a string" };
    }
    if (typeof d.exam_uuid !== "string" || !UUID.test(d.exam_uuid)) return { error: "missing or invalid exam_uuid" };
  } else if (typeof d.deny_uuid !== "string" || !UUID.test(d.deny_uuid)) {
    return { error: "missing or invalid deny_uuid" };
  }
  return { event: e as unknown as PrairieTestEvent };
}

/** Alerts for outcomes that need a person: a student checked in with nothing to annotate, or unknown. */
function reportOutcome(deps: PrairieTestWebhookDeps, event: PrairieTestEvent, result: ApplyResult): void {
  const context = {
    status: result.status,
    event_id: event.id,
    class_id: result.class_id,
    assignment_id: result.assignment_id ?? null,
    exam_uuid: result.exam_uuid ?? event.data.exam_uuid,
    user_uid: result.user_uid ?? event.data.user_uid,
    user_uin: result.user_uin ?? event.data.user_uin ?? null,
    // The student's own address is not in the delivery; these are the networks PrairieTest allows
    // them to sit the exam from.
    cidr_blocks: result.cidr_blocks ?? event.data.cidr_blocks,
    attempt_id: result.attempt_id ?? null
  };
  if (result.status === "missing_submission") {
    deps.report("error", "PrairieTest check-in for a student with no submission to review", context);
  } else if (result.status === "unmatched_user") {
    deps.report("warning", "PrairieTest check-in for a user who is not an active student in the course", context);
  } else if (result.status === "error") {
    deps.report("error", "PrairieTest webhook event failed to apply", { ...context, detail: result.detail });
  }
}

export async function handlePrairieTestWebhook(req: Request, deps: PrairieTestWebhookDeps): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "method not allowed" });

  const token = webhookTokenFromUrl(req.url);
  if (!token) return unauthorized();

  const declaredLength = Number(req.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_BODY_BYTES) return json(413, { error: "body too large" });
  const body = new Uint8Array(await req.arrayBuffer());
  if (body.length > MAX_BODY_BYTES) return json(413, { error: "body too large" });

  let auth: WebhookAuth | null;
  try {
    auth = await deps.lookupAuth(token);
  } catch (e) {
    // The course could not be looked up (database or network failure), so nothing is known about the
    // delivery yet. 500, not 401: PrairieTest retries, and the event applies once the lookup recovers.
    deps.report("error", "PrairieTest webhook course lookup failed", {
      error: e instanceof Error ? e.message : String(e)
    });
    return json(500, { error: "could not look up course" });
  }
  if (!auth || !auth.enabled || !auth.secret) return unauthorized();

  const now = deps.now ? deps.now() : Date.now();
  const check = await verifyPrairieTestSignature({
    secret: auth.secret,
    body,
    header: req.headers.get("PrairieTest-Signature"),
    nowSeconds: Math.floor(now / 1000),
    toleranceSeconds: deps.toleranceSeconds
  });
  if (!check.ok) return unauthorized();

  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json(400, { error: "body is not valid JSON" });
  }
  const parsed = parsePrairieTestEvent(raw);
  if ("error" in parsed) return json(400, { error: parsed.error });
  const { event } = parsed;

  let result: ApplyResult;
  try {
    result = await deps.applyEvent({
      classId: auth.class_id,
      eventId: event.id,
      eventName: event.type,
      eventCreatedAt: event.created,
      payload: event
    });
  } catch (e) {
    deps.report("error", "PrairieTest webhook event could not be recorded", {
      event_id: event.id,
      class_id: auth.class_id,
      event_type: event.type,
      error: e instanceof Error ? e.message : String(e)
    });
    return json(500, { error: "could not apply event" });
  }

  reportOutcome(deps, event, result);
  if (result.status === "error") return json(500, { status: "error" });
  return json(200, { status: result.status });
}
