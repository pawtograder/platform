/**
 * Request-body validation for the `proctor-*` edge functions. Mirrors the request schemas in
 * `lib/cbtf/schemas.ts` (`proctorLookupRequestSchema`, `proctorCheckInRequestSchema`,
 * `proctorUndoCheckInRequestSchema`); change both together.
 *
 * Unknown keys are rejected, so a card serial cannot ride along on a request that would log or
 * store it. Error messages name the field, never its value.
 */
import { normalizeUin } from "./matchReservation.ts";
import { optEmail } from "./parse.ts";
import type { CheckInVerificationMethod, ManualVerificationReason } from "./types.ts";
import { VERIFICATION_TOKEN_MAX_LENGTH } from "./verificationToken.ts";

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

const METHODS: readonly CheckInVerificationMethod[] = ["card_tap", "manual_nuid", "manual_email"];
const MANUAL_REASONS: readonly ManualVerificationReason[] = ["gov_photo_id", "digital_husky_card", "staff_override"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Invalid extends Error {}

function fail(message: string): never {
  throw new Invalid(message);
}

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]) {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) fail(`Unexpected field(s): ${extra.join(", ")}`);
}

function positiveId(v: unknown, field: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) fail(`${field} must be a positive integer`);
  return v;
}

function text(v: unknown, field: string, max: number, { required = false } = {}): string | undefined {
  if (v === undefined || (v === null && !required)) {
    if (required) fail(`${field} is required`);
    return undefined;
  }
  if (typeof v !== "string") fail(`${field} must be a string`);
  const t = v.trim();
  if (required && t.length === 0) fail(`${field} is required`);
  if (t.length > max) fail(`${field} must be at most ${max} characters`);
  return t.length > 0 ? t : undefined;
}

function nuid(v: unknown, field: string): string {
  const n = normalizeUin(v);
  if (!n) fail(`${field} must be an NUID of at most 9 digits`);
  return n;
}

function email(v: unknown, field: string): string {
  const e = optEmail(v);
  if (!e) fail(`${field} must be an email address`);
  return e;
}

function method(v: unknown): CheckInVerificationMethod {
  if (typeof v !== "string" || !(METHODS as readonly string[]).includes(v)) {
    fail(`method must be one of ${METHODS.join(", ")}`);
  }
  return v as CheckInVerificationMethod;
}

function manualReason(v: unknown): ManualVerificationReason {
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
    fail("a manual lookup or check-in requires manual_verification_reason");
  }
  if (typeof v !== "string" || !(MANUAL_REASONS as readonly string[]).includes(v.trim())) {
    fail(`manual_verification_reason must be one of ${MANUAL_REASONS.join(", ")}`);
  }
  return v.trim() as ManualVerificationReason;
}

function run<T>(f: () => T): Validated<T> {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, error: e.message };
    throw e;
  }
}

// --- proctor-lookup-student ----------------------------------------------------------------------

export type LookupRequest =
  | { testing_center_id: number; method: "card_tap"; card_serial: string; location_id?: string }
  | {
      testing_center_id: number;
      method: "manual_nuid";
      nuid: string;
      manual_verification_reason: ManualVerificationReason;
      location_id?: string;
    }
  | {
      testing_center_id: number;
      method: "manual_email";
      email: string;
      manual_verification_reason: ManualVerificationReason;
      location_id?: string;
    };

export function validateLookupRequest(body: Record<string, unknown>): Validated<LookupRequest> {
  return run(() => {
    const testing_center_id = positiveId(body.testing_center_id, "testing_center_id");
    const m = method(body.method);
    const location_id = text(body.location_id, "location_id", 128);
    const base = { testing_center_id, ...(location_id ? { location_id } : {}) };
    switch (m) {
      case "card_tap":
        onlyKeys(body, ["testing_center_id", "method", "card_serial", "location_id"]);
        return { ...base, method: m, card_serial: text(body.card_serial, "card_serial", 256, { required: true })! };
      case "manual_nuid":
        onlyKeys(body, ["testing_center_id", "method", "nuid", "manual_verification_reason", "location_id"]);
        return {
          ...base,
          method: m,
          nuid: nuid(body.nuid, "nuid"),
          manual_verification_reason: manualReason(body.manual_verification_reason)
        };
      case "manual_email":
        onlyKeys(body, ["testing_center_id", "method", "email", "manual_verification_reason", "location_id"]);
        return {
          ...base,
          method: m,
          email: email(body.email, "email"),
          manual_verification_reason: manualReason(body.manual_verification_reason)
        };
    }
  });
}

// --- proctor-check-in ----------------------------------------------------------------------------

/**
 * The audit row's student and exam summary is not taken from this request: it comes from the
 * signed `verification_token` that `proctor-lookup-student` minted for this reservation (see
 * `verificationToken.ts`), so a caller can neither skip the lookup's eligibility checks nor
 * misattribute an audit row.
 */
export type CheckInRequest = {
  testing_center_id: number;
  reservation_id: string;
  method: CheckInVerificationMethod;
  client_request_id: string;
  verification_token: string;
  location_id?: string;
  manual_verification_reason?: ManualVerificationReason;
  proctor_note?: string;
};

export function validateCheckInRequest(body: Record<string, unknown>): Validated<CheckInRequest> {
  return run(() => {
    onlyKeys(body, [
      "testing_center_id",
      "reservation_id",
      "method",
      "client_request_id",
      "verification_token",
      "location_id",
      "manual_verification_reason",
      "proctor_note"
    ]);
    const m = method(body.method);
    const client_request_id = text(body.client_request_id, "client_request_id", 36, { required: true })!;
    if (!UUID.test(client_request_id)) fail("client_request_id must be a UUID");
    const verification_token = text(body.verification_token, "verification_token", VERIFICATION_TOKEN_MAX_LENGTH, {
      required: true
    })!;
    let manual_verification_reason: ManualVerificationReason | undefined;
    if (m === "card_tap") {
      if (body.manual_verification_reason !== undefined && body.manual_verification_reason !== null) {
        fail("a card check-in takes no manual_verification_reason");
      }
    } else {
      manual_verification_reason = manualReason(body.manual_verification_reason);
    }
    const location_id = text(body.location_id, "location_id", 128);
    const proctor_note = text(body.proctor_note, "proctor_note", 500);
    return {
      testing_center_id: positiveId(body.testing_center_id, "testing_center_id"),
      reservation_id: text(body.reservation_id, "reservation_id", 128, { required: true })!,
      method: m,
      client_request_id: client_request_id.toLowerCase(),
      verification_token,
      ...(location_id ? { location_id } : {}),
      ...(manual_verification_reason ? { manual_verification_reason } : {}),
      ...(proctor_note ? { proctor_note } : {})
    };
  });
}

// --- proctor-undo-check-in -----------------------------------------------------------------------

export type UndoCheckInRequest = {
  testing_center_id: number;
  reservation_id: string;
  client_request_id: string;
  reason: string;
};

export function validateUndoCheckInRequest(body: Record<string, unknown>): Validated<UndoCheckInRequest> {
  return run(() => {
    onlyKeys(body, ["testing_center_id", "reservation_id", "client_request_id", "reason"]);
    const client_request_id = text(body.client_request_id, "client_request_id", 36, { required: true })!;
    if (!UUID.test(client_request_id)) fail("client_request_id must be a UUID");
    return {
      testing_center_id: positiveId(body.testing_center_id, "testing_center_id"),
      reservation_id: text(body.reservation_id, "reservation_id", 128, { required: true })!,
      client_request_id: client_request_id.toLowerCase(),
      reason: text(body.reason, "reason", 500, { required: true })!
    };
  });
}

// --- proctor-staff-lookup ------------------------------------------------------------------------

export type StaffLookupQuery = { kind: "email"; email: string } | { kind: "sis_user_id"; sis_user_id: number };

export type StaffLookupRequest = { testing_center_id: number; query: StaffLookupQuery };

/** An exact email (contains `@`) or an exact NUID (digits, spaces and dashes allowed). */
export function validateStaffLookupRequest(body: Record<string, unknown>): Validated<StaffLookupRequest> {
  return run(() => {
    onlyKeys(body, ["testing_center_id", "query"]);
    const testing_center_id = positiveId(body.testing_center_id, "testing_center_id");
    const raw = text(body.query, "query", 320, { required: true })!;
    if (raw.includes("@")) return { testing_center_id, query: { kind: "email", email: email(raw, "query") } };
    const n = normalizeUin(raw);
    if (!n) fail("query must be an exact email address or NUID");
    return { testing_center_id, query: { kind: "sis_user_id", sis_user_id: Number(n) } };
  });
}
