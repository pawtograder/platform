/**
 * prairietest-card-lookup: PrairieTest's check-in screen sends the data its card reader captured,
 * with a bearer token issued to one testing center, and gets back who the card belongs to.
 * Spec: docs/cbtf-proctoring/prairietest-card-lookup-api.md.
 *
 *   POST /functions/v1/prairietest-card-lookup
 *   Authorization: Bearer ptc_<40 hex>
 *   { "card_data": "<string as captured by the reader>", "include_photo"?: boolean }
 *   -> 200 { "uid": "<institutional email>", "uin": "<NUID>" | null, "name": "<display name>" | null,
 *            "photo"?: { "mime_type": "image/png" | ..., "base64": "<raw base64>" } | null }
 *
 * Order of checks: method, token format, token (by SHA-256 hash), caller address, center enabled,
 * per-token rate limit, body, photo permission, card data (the center's hid_config), Khoury Admin.
 * An unknown, revoked, wrong-address or disabled-center token all get the same 401.
 *
 * `photo` is in the response only when the caller sent `"include_photo": true`, which needs a token
 * created with `allow_photo` (otherwise 403 `photo_not_permitted`, before any lookup).
 *
 * Every call made with a known, unrevoked token writes one `testing_center_api_lookup_events` row.
 * Student details are released only after that row is written; if the write fails the answer is
 * 503. Card data is used for the Khoury call and the fingerprint, then dropped: it is never logged,
 * stored, or sent to Sentry. Photo bytes are likewise never logged, audited or reported: the audit
 * row records only whether a photo was returned (`photo_returned`).
 *
 * All dependencies are injected (`CardLookupDeps`) so the handler is unit tested without a database
 * or Khoury Admin; `index.ts` wires the real ones.
 */
import { MAX_CARD_DATA_LENGTH, normalizeCardData } from "../_shared/cbtf/cardData.ts";
import { UpstreamError } from "../_shared/cbtf/http.ts";
import type { KhouryCardProvider } from "../_shared/cbtf/khouryCardProvider.ts";
import { normalizeUid, normalizeUin } from "../_shared/cbtf/matchReservation.ts";
import type { KhouryCardStudent } from "../_shared/cbtf/types.ts";
import { BoundedJsonError, readBoundedJsonBody } from "../_shared/boundedJson.ts";

/** Body cap. `card_data` is at most 256 characters; anything far larger is not a lookup. */
export const MAX_BODY_BYTES = 4 * 1024;

/** Seconds a rate-limited caller is told to wait (one rate-limit window). */
export const RETRY_AFTER_SECONDS = 60;

export const TOKEN_PATTERN = /^ptc_[0-9a-f]{40}$/;

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache"
} as const;

/** What `authenticate_testing_center_api_token` returns for an unrevoked token. */
export type TokenCheck = {
  token_id: string;
  testing_center_id: number;
  ip_allowed: boolean;
  center_enabled: boolean;
  hid_config: unknown;
  /** The token may ask for the student's photo. */
  allow_photo: boolean;
};

export type LookupEventRow = {
  testing_center_id: number;
  token_id: string;
  outcome: "success" | "rejected" | "error";
  outcome_code: string;
  card_fingerprint: string | null;
  student_sis_user_id: number | null;
  student_uid: string | null;
  request_ip: string | null;
  /** True when the response carried the student's photo. Never the photo itself. */
  photo_returned: boolean;
};

export type CardLookupDeps = {
  /** Null for an unknown or revoked token. Throws if the database cannot be asked. */
  authenticate(tokenHash: string, requestIp: string | null): Promise<TokenCheck | null>;
  /** True if within the limit. Throws if the counter cannot be read. */
  consumeRateLimit(tokenId: string, limitPerMinute: number): Promise<boolean>;
  /** False if the audit row could not be written. */
  insertEvent(row: LookupEventRow): Promise<boolean>;
  /** The configured Khoury Admin provider. Throws on a deployment problem. */
  khoury(): KhouryCardProvider;
  cardFingerprint(serial: string): Promise<string | null>;
  rateLimitPerMinute: number;
  /** Report to Sentry. Never passed card data or a token. */
  report(event: string, tags?: Record<string, string>, level?: "warning" | "error"): void;
};

/** The photo as returned to the caller: raw base64, no `data:` prefix. */
export type CardLookupPhoto = { mime_type: string; base64: string };

export type CardLookupSuccess = {
  uid: string;
  uin: string | null;
  name: string | null;
  /** Present only when the request asked for it (`include_photo: true`). */
  photo?: CardLookupPhoto | null;
};

export type CardLookupErrorCode =
  | "bad_request"
  | "unauthorized"
  | "photo_not_permitted"
  | "method_not_allowed"
  | "card_not_found"
  | "card_not_active"
  | "rate_limited"
  | "upstream_unavailable"
  | "service_unavailable"
  | "internal_error";

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...NO_STORE_HEADERS, ...extra }
  });
}

function fail(status: number, error: CardLookupErrorCode, message: string, extra: Record<string, string> = {}) {
  return json(status, { error, message }, extra);
}

const unauthorized = () => fail(401, "unauthorized", "Missing, unknown or revoked API token.");

/** Lowercase hex SHA-256 of the token's UTF-8 bytes, matching the database's token_hash. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The caller's address: the first `X-Forwarded-For` entry, as the database audit trigger reads it.
 * The ingress in front of Kong sets that header from the TCP peer. Null if absent or not an IP.
 */
export function requestIp(req: Request): string | null {
  const first = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (!first || first.length > 64 || !/^[0-9A-Fa-f:.]+$/.test(first)) return null;
  return first;
}

/** The bearer token from `Authorization`, or null if absent or not shaped like one of ours. */
export function bearerToken(req: Request): string | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("Authorization") ?? "");
  if (!m || !TOKEN_PATTERN.test(m[1])) return null;
  return m[1];
}

type HidSettings = { min_length: number; max_length: number; strip_prefix: string; strip_suffix: string };

/** The normalization fields of a center's hid_config; the column's CHECK guarantees them. */
function hidSettings(cfg: unknown): HidSettings | null {
  if (!cfg || typeof cfg !== "object") return null;
  const c = cfg as Record<string, unknown>;
  if (
    typeof c.min_length !== "number" ||
    typeof c.max_length !== "number" ||
    typeof c.strip_prefix !== "string" ||
    typeof c.strip_suffix !== "string"
  ) {
    return null;
  }
  return {
    min_length: c.min_length,
    max_length: c.max_length,
    strip_prefix: c.strip_prefix,
    strip_suffix: c.strip_suffix
  };
}

function displayName(s: KhouryCardStudent): string | null {
  const first = (s.preferred_name ?? s.first_name ?? "").trim();
  const last = (s.last_name ?? "").trim();
  const name = `${first} ${last}`.trim();
  return name.length > 0 ? name : null;
}

/** `student_sis_user_id` from a 9-digit NUID (fits a Postgres integer). */
function sisUserId(nuid: string | null): number | null {
  return nuid && /^\d{9}$/.test(nuid) ? Number(nuid) : null;
}

/** Card states that mean the card should not be accepted as identification. */
const INACTIVE_CARD_STATUSES = new Set(["inactive", "lost", "expired"]);

export async function handleCardLookup(req: Request, deps: CardLookupDeps): Promise<Response> {
  if (req.method !== "POST") {
    await req.body?.cancel().catch(() => {});
    return fail(405, "method_not_allowed", "Use POST.", { Allow: "POST" });
  }

  // 1. The token. A malformed one is refused without a database call.
  const token = bearerToken(req);
  if (!token) {
    await req.body?.cancel().catch(() => {});
    return unauthorized();
  }
  const ip = requestIp(req);
  let check: TokenCheck | null;
  try {
    check = await deps.authenticate(await sha256Hex(token), ip);
  } catch {
    deps.report("token_check_failed", {}, "error");
    await req.body?.cancel().catch(() => {});
    return fail(503, "service_unavailable", "The lookup service is temporarily unavailable. Try again shortly.");
  }
  if (!check) {
    // Not reported to Sentry: an unknown token can come from anyone on the internet, and an
    // unthrottled report per request would let them exhaust the Sentry quota.
    await req.body?.cancel().catch(() => {});
    return unauthorized();
  }

  const tokenCheck = check;
  let card_fingerprint: string | null = null;
  const audit = (
    outcome: LookupEventRow["outcome"],
    outcome_code: string,
    student: { uid: string | null; uin: string | null } = { uid: null, uin: null },
    photo_returned = false
  ) =>
    deps.insertEvent({
      testing_center_id: tokenCheck.testing_center_id,
      token_id: tokenCheck.token_id,
      outcome,
      outcome_code,
      card_fingerprint,
      student_sis_user_id: sisUserId(student.uin),
      student_uid: student.uid && student.uid.length <= 320 ? student.uid : null,
      request_ip: ip,
      photo_returned
    });

  // 2. Caller address and center state: audited, but answered exactly like an unknown token.
  if (!check.ip_allowed || !check.center_enabled) {
    const code = !check.ip_allowed ? "ip_not_allowed" : "center_disabled";
    deps.report("token_refused", { reason: code, token_id: check.token_id }, "warning");
    await req.body?.cancel().catch(() => {});
    await audit("rejected", code);
    return unauthorized();
  }

  // 3. Per-token rate limit, before the body is read or Khoury is called.
  let withinLimit: boolean;
  try {
    withinLimit = await deps.consumeRateLimit(check.token_id, deps.rateLimitPerMinute);
  } catch {
    deps.report("rate_limit_check_failed", { token_id: check.token_id }, "error");
    await req.body?.cancel().catch(() => {});
    return fail(503, "service_unavailable", "The lookup service is temporarily unavailable. Try again shortly.");
  }
  if (!withinLimit) {
    await req.body?.cancel().catch(() => {});
    await audit("rejected", "rate_limited");
    return fail(429, "rate_limited", "Too many lookups with this token in the last minute.", {
      "Retry-After": String(RETRY_AFTER_SECONDS)
    });
  }

  // 4. The body.
  let raw: unknown;
  let includePhotoRaw: unknown;
  try {
    const parsed = await readBoundedJsonBody(req, MAX_BODY_BYTES);
    raw = parsed.card_data;
    includePhotoRaw = parsed.include_photo;
  } catch (e) {
    if (!(e instanceof BoundedJsonError)) throw e;
    await audit("rejected", "bad_request");
    return fail(400, "bad_request", `Send a JSON object of at most ${MAX_BODY_BYTES} bytes with a card_data string.`);
  }
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CARD_DATA_LENGTH) {
    await audit("rejected", "bad_request");
    return fail(400, "bad_request", `card_data must be a string of 1 to ${MAX_CARD_DATA_LENGTH} characters.`);
  }
  if (includePhotoRaw !== undefined && typeof includePhotoRaw !== "boolean") {
    await audit("rejected", "bad_request");
    return fail(400, "bad_request", "include_photo must be true or false when present.");
  }
  const includePhoto = includePhotoRaw === true;

  // 4b. Photo permission: refused before the card data is used or Khoury is called.
  if (includePhoto && check.allow_photo !== true) {
    await audit("rejected", "photo_not_permitted");
    return fail(
      403,
      "photo_not_permitted",
      "This API token is not allowed to request student photos. Ask the testing center admin for a token with photo access, or omit include_photo."
    );
  }

  // 5. Normalize with the center's card-reader settings, as the proctor desk does.
  const settings = hidSettings(check.hid_config);
  const serial = settings ? normalizeCardData(raw, settings) : null;
  if (!serial) {
    await audit("rejected", "invalid_card_data");
    return fail(
      400,
      "bad_request",
      "card_data does not match this testing center's card reader settings (length, prefix, suffix)."
    );
  }
  card_fingerprint = await deps.cardFingerprint(serial);

  // 6. Khoury Admin.
  let provider: KhouryCardProvider;
  try {
    provider = deps.khoury();
  } catch {
    deps.report("khoury_not_configured", {}, "error");
    await audit("error", "upstream_not_configured");
    return fail(503, "upstream_unavailable", "The card directory is not configured on this server.");
  }
  let student: KhouryCardStudent;
  try {
    const result = await provider.lookupByCardSerial(serial);
    if (!result.ok) {
      if (!(await audit("rejected", result.code))) return auditUnavailable();
      return fail(404, "card_not_found", "No student is registered to this card.");
    }
    student = result.student;
  } catch (e) {
    if (!(e instanceof UpstreamError)) {
      deps.report("lookup_failed", {}, "error");
      await audit("error", "lookup_failed");
      return fail(500, "internal_error", "The lookup failed unexpectedly.");
    }
    deps.report(
      "khoury_unavailable",
      { upstream_failure: e.kind, ...(e.httpStatus ? { upstream_status: String(e.httpStatus) } : {}) },
      "warning"
    );
    await audit("error", upstreamOutcome(e));
    return fail(503, "upstream_unavailable", "The card directory is temporarily unavailable. Try again shortly.");
  }

  const uid = normalizeUid(student.email);
  const uin = normalizeUin(student.nuid);
  if (!uid) {
    deps.report("khoury_student_without_email", {}, "warning");
    if (!(await audit("rejected", "student_without_uid", { uid: null, uin }))) return auditUnavailable();
    return fail(404, "card_not_found", "No student with an institutional email is registered to this card.");
  }
  if (student.card_status && INACTIVE_CARD_STATUSES.has(student.card_status)) {
    if (!(await audit("rejected", "card_not_active", { uid, uin }))) return auditUnavailable();
    return fail(404, "card_not_active", `This card is reported ${student.card_status}. Check a photo ID instead.`);
  }

  // 7. Released only once the audit row is written.
  const photo: CardLookupPhoto | null =
    includePhoto && student.photo ? { mime_type: student.photo.content_type, base64: student.photo.base64 } : null;
  if (!(await audit("success", "found", { uid, uin }, photo !== null))) return auditUnavailable();
  const body: CardLookupSuccess = { uid, uin, name: displayName(student) };
  if (includePhoto) body.photo = photo;
  return json(200, body);

  function auditUnavailable() {
    deps.report("audit_insert_failed", { token_id: tokenCheck.token_id }, "error");
    return fail(
      503,
      "service_unavailable",
      "Audit storage is temporarily unavailable, so student details cannot be released. Try again shortly."
    );
  }
}

function upstreamOutcome(e: UpstreamError): string {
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
