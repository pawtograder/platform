/**
 * The lookup-to-check-in verification token.
 *
 * `proctor-lookup-student` mints one for each candidate it classified `eligible_now`. It binds the
 * reservation, the student and exam summary the desk was shown, the room filter, the verification
 * method, the card fingerprint, the manual verification reason (for a manual lookup), and the proctor
 * who ran the lookup. `proctor-check-in` accepts a
 * check-in only with a valid token, and writes the audit row from the token rather than from
 * anything else the browser sends. So a caller cannot check in a reservation the lookup did not
 * clear (wrong room, too early, identity mismatch, ...) and cannot put another student's name on an
 * audit row.
 *
 * Format: `base64url(JSON payload) + "." + base64url(HMAC-SHA256(key, DOMAIN + "." + payload))`.
 * The key is `CBTF_TOKEN_HMAC_SECRET`, or `EDGE_FUNCTION_SECRET` when that is unset; either is shared
 * by every isolate. Unlike `cardFingerprint` there is no
 * per-isolate fallback key, since a token minted in one isolate must verify in another: without the
 * secret, minting and verifying both throw `VerificationTokenConfigError`.
 *
 * The payload is signed, not encrypted. It is returned only to the proctor who already sees the
 * same fields on screen, and it holds no card serial or photo.
 */
import type { CheckInVerificationMethod, ManualVerificationReason } from "./types.ts";

const DOMAIN = "cbtf-verify-v1";
export const VERIFICATION_TOKEN_TTL_SECONDS = 5 * 60;
/** Upper bound on a token's length; a real one is well under 2 KB. */
export const VERIFICATION_TOKEN_MAX_LENGTH = 4096;

export type VerificationClaims = {
  v: 1;
  testing_center_id: number;
  actor_user_id: string;
  prairietest_reservation_id: string;
  prairietest_session_id: string | null;
  prairietest_exam_uuid: string | null;
  /** The desk's room filter at lookup time; null for "All Rooms". */
  location_id: string | null;
  method: CheckInVerificationMethod;
  card_fingerprint: string | null;
  /** How the proctor verified identity on a manual lookup; null for a card tap. */
  manual_verification_reason: ManualVerificationReason | null;
  student_sis_user_id: number | null;
  student_uid: string | null;
  student_display_name: string | null;
  course_short_name: string | null;
  exam_name: string | null;
  location_name: string | null;
  is_paper_exam: boolean | null;
  /** Expiry, in seconds since the epoch. */
  exp: number;
};

export type VerificationExpectation = {
  testing_center_id: number;
  actor_user_id: string;
  prairietest_reservation_id: string;
  method: CheckInVerificationMethod;
  location_id: string | null;
  manual_verification_reason: ManualVerificationReason | null;
};

export type VerificationFailure =
  | "malformed"
  | "bad_signature"
  | "expired"
  | "wrong_center"
  | "wrong_actor"
  | "wrong_reservation"
  | "wrong_method"
  | "wrong_location"
  | "wrong_verification_reason";

export type VerificationResult = { ok: true; claims: VerificationClaims } | { ok: false; reason: VerificationFailure };

export class VerificationTokenConfigError extends Error {
  constructor() {
    super(
      "CBTF_TOKEN_HMAC_SECRET and EDGE_FUNCTION_SECRET are both unset; check-in verification tokens cannot be signed"
    );
    this.name = "VerificationTokenConfigError";
  }
}

const encoder = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function signingKey(secret?: string): Promise<CryptoKey> {
  const s = secret || Deno.env.get("CBTF_TOKEN_HMAC_SECRET") || Deno.env.get("EDGE_FUNCTION_SECRET");
  if (!s) throw new VerificationTokenConfigError();
  let key = keyCache.get(s);
  if (!key) {
    key = crypto.subtle.importKey("raw", encoder.encode(s), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify"
    ]);
    keyCache.set(s, key);
  }
  return key;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function signedInput(payload: string): Uint8Array {
  return encoder.encode(`${DOMAIN}.${payload}`);
}

export type MintOptions = { now?: Date; ttlSeconds?: number; secret?: string };

/** Sign `claims` (everything but `v` and `exp`, which are set here). */
export async function mintVerificationToken(
  claims: Omit<VerificationClaims, "v" | "exp">,
  { now = new Date(), ttlSeconds = VERIFICATION_TOKEN_TTL_SECONDS, secret }: MintOptions = {}
): Promise<string> {
  const full: VerificationClaims = { v: 1, ...claims, exp: Math.floor(now.getTime() / 1000) + ttlSeconds };
  const payload = toBase64Url(encoder.encode(JSON.stringify(full)));
  const key = await signingKey(secret);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signedInput(payload)));
  return `${payload}.${toBase64Url(mac)}`;
}

const MANUAL_VERIFICATION_REASONS: readonly ManualVerificationReason[] = [
  "gov_photo_id",
  "digital_husky_card",
  "staff_override"
];

const str = (v: unknown) => typeof v === "string";
const strOrNull = (v: unknown) => v === null || typeof v === "string";

function isClaims(v: unknown): v is VerificationClaims {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const c = v as Record<string, unknown>;
  return (
    c.v === 1 &&
    typeof c.testing_center_id === "number" &&
    str(c.actor_user_id) &&
    str(c.prairietest_reservation_id) &&
    strOrNull(c.prairietest_session_id) &&
    strOrNull(c.prairietest_exam_uuid) &&
    strOrNull(c.location_id) &&
    (c.method === "card_tap" || c.method === "manual_nuid" || c.method === "manual_email") &&
    strOrNull(c.card_fingerprint) &&
    (c.manual_verification_reason === null ||
      (MANUAL_VERIFICATION_REASONS as readonly unknown[]).includes(c.manual_verification_reason)) &&
    (c.student_sis_user_id === null || Number.isSafeInteger(c.student_sis_user_id)) &&
    strOrNull(c.student_uid) &&
    strOrNull(c.student_display_name) &&
    strOrNull(c.course_short_name) &&
    strOrNull(c.exam_name) &&
    strOrNull(c.location_name) &&
    (c.is_paper_exam === null || typeof c.is_paper_exam === "boolean") &&
    Number.isSafeInteger(c.exp)
  );
}

/**
 * Check the signature first, then expiry, then that the token was minted for this exact request.
 * Never throws for a bad token; throws `VerificationTokenConfigError` only when the secret is unset.
 */
export async function verifyVerificationToken(
  token: string,
  expected: VerificationExpectation,
  { now = new Date(), secret }: { now?: Date; secret?: string } = {}
): Promise<VerificationResult> {
  const key = await signingKey(secret);
  if (typeof token !== "string" || token.length === 0 || token.length > VERIFICATION_TOKEN_MAX_LENGTH) {
    return { ok: false, reason: "malformed" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) return { ok: false, reason: "malformed" };
  const [payload, sig] = parts;
  const mac = fromBase64Url(sig);
  if (!payload || !mac || mac.length !== 32) return { ok: false, reason: "malformed" };
  // crypto.subtle.verify compares in constant time.
  const valid = await crypto.subtle.verify("HMAC", key, mac, signedInput(payload));
  if (!valid) return { ok: false, reason: "bad_signature" };

  const bytes = fromBase64Url(payload);
  if (!bytes) return { ok: false, reason: "malformed" };
  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!isClaims(claims)) return { ok: false, reason: "malformed" };

  if (claims.exp < Math.floor(now.getTime() / 1000)) return { ok: false, reason: "expired" };
  if (claims.testing_center_id !== expected.testing_center_id) return { ok: false, reason: "wrong_center" };
  if (claims.actor_user_id !== expected.actor_user_id) return { ok: false, reason: "wrong_actor" };
  if (claims.prairietest_reservation_id !== expected.prairietest_reservation_id) {
    return { ok: false, reason: "wrong_reservation" };
  }
  if (claims.method !== expected.method) return { ok: false, reason: "wrong_method" };
  if ((claims.location_id ?? null) !== (expected.location_id ?? null)) return { ok: false, reason: "wrong_location" };
  if ((claims.manual_verification_reason ?? null) !== (expected.manual_verification_reason ?? null)) {
    return { ok: false, reason: "wrong_verification_reason" };
  }
  return { ok: true, claims };
}
