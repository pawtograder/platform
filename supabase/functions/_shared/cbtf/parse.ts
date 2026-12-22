/**
 * Defensive parsing of the Khoury Admin and PrairieTest responses (api-contracts.md).
 *
 * Mirrors the Zod schemas in `lib/cbtf/schemas.ts` without importing them (the edge runtime bundles
 * `supabase/functions/` on its own); change both together. Required fields are checked strictly and
 * a failure returns `null`. Optional fields are lenient: missing, null, or malformed becomes `null`,
 * so a PrairieTest reply with fewer fields than we hoped for still works.
 *
 * Error messages from this module never include field values: a Khoury response carries a photo and
 * a PrairieTest one carries student identifiers.
 */
import { normalizeUid, normalizeUin } from "./matchReservation.ts";
import {
  KHOURY_CARD_STATUSES,
  KHOURY_PHOTO_CONTENT_TYPES,
  KHOURY_PHOTO_MAX_BYTES,
  PRAIRIETEST_RESERVATION_STATUSES,
  type KhouryCardPhoto,
  type KhouryCardStatus,
  type KhouryCardStudent,
  type KhouryPhotoContentType,
  type PrairieTestAccommodation,
  type PrairieTestCheckInReservation,
  type PrairieTestReservation,
  type PrairieTestReservationStatus,
  type PrairieTestUndoReservation,
  type PrairieTestWarning
} from "./types.ts";

type Obj = Record<string, unknown>;

export function isObject(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A string of at most `max` characters, trimmed; empty or anything else is null. */
export function optString(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : null;
}

/** An upstream identifier sent as a string or a non-negative integer, as a trimmed string. */
export function optExternalId(v: unknown): string | null {
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return String(v);
  return optString(v, 128);
}

function optBoolean(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function optNumber(v: unknown, { min, max, integer }: { min: number; max: number; integer?: boolean }): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  if (integer && !Number.isInteger(v)) return null;
  return v >= min && v <= max ? v : null;
}

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

/** ISO 8601 timestamp with `Z` or a numeric offset. */
export function optIsoDateTime(v: unknown): string | null {
  if (typeof v !== "string" || !ISO_DATE_TIME.test(v) || Number.isNaN(Date.parse(v))) return null;
  return v;
}

function optHttpsUrl(v: unknown): string | null {
  const s = optString(v, 2048);
  if (!s || !s.startsWith("https://")) return null;
  try {
    new URL(s);
    return s;
  } catch {
    return null;
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Institutional email / PrairieTest uid, trimmed and lower-cased. */
export function optEmail(v: unknown): string | null {
  const s = normalizeUid(v);
  return s && s.length <= 320 && EMAIL.test(s) ? s : null;
}

function reservationStatus(v: unknown): PrairieTestReservationStatus | null {
  if (typeof v !== "string" || v.length === 0) return null;
  return (PRAIRIETEST_RESERVATION_STATUSES as readonly string[]).includes(v)
    ? (v as PrairieTestReservationStatus)
    : "unknown";
}

function accommodations(v: unknown): PrairieTestAccommodation[] | null {
  if (!Array.isArray(v) || v.length > 50) return null;
  const out: PrairieTestAccommodation[] = [];
  for (const a of v) {
    if (!isObject(a)) return null;
    const name = optString(a.name, 200);
    if (!name) return null;
    out.push({ abbreviation: optString(a.abbreviation, 32), name });
  }
  return out;
}

/** Warnings: a bare string or `{ code?, message }`. An invalid entry is dropped; an invalid list is `[]`. */
export function parseWarnings(v: unknown): PrairieTestWarning[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((w): PrairieTestWarning[] => {
    if (typeof w === "string") {
      const message = optString(w, 500);
      return message ? [{ code: null, message }] : [];
    }
    if (isObject(w)) {
      const message = optString(w.message, 500);
      return message ? [{ code: optString(w.code, 64), message }] : [];
    }
    return [];
  });
}

// --- PrairieTest reservations --------------------------------------------------------------------

/** A reservation from `GET .../reservations/lookup`, or null if a required field is invalid. */
export function parsePrairieTestReservation(v: unknown): PrairieTestReservation | null {
  if (!isObject(v)) return null;
  const id = optExternalId(v.id);
  const session_start = optIsoDateTime(v.session_start);
  const session_end = optIsoDateTime(v.session_end);
  const status = reservationStatus(v.status);
  const user_uid = optEmail(v.user_uid);
  const user_uin = normalizeUin(v.user_uin);
  if (!id || !session_start || !session_end || !status) return null;
  if (user_uid === null && user_uin === null) return null;
  if (Date.parse(session_end) < Date.parse(session_start)) return null;
  return {
    id,
    session_start,
    session_end,
    status,
    user_uid,
    user_uin,
    course_short_name: optString(v.course_short_name, 200),
    exam_name: optString(v.exam_name, 300),
    session_id: optExternalId(v.session_id),
    session_status: optString(v.session_status, 64),
    location_id: optExternalId(v.location_id),
    location_name: optString(v.location_name, 200),
    user_name: optString(v.user_name, 300),
    exam_uuid: optExternalId(v.exam_uuid),
    is_paper_exam: optBoolean(v.is_paper_exam),
    checked_in_at: optIsoDateTime(v.checked_in_at),
    allowed_duration_minutes: optNumber(v.allowed_duration_minutes, { min: 1, max: 24 * 60, integer: true }),
    time_extension_perc: optNumber(v.time_extension_perc, { min: 0, max: 1000 }),
    seat: optString(v.seat, 64),
    seat_group_name: optString(v.seat_group_name, 200),
    accommodations: accommodations(v.accommodations),
    proctor_instructions: optString(v.proctor_instructions, 4000),
    can_check_in: optBoolean(v.can_check_in),
    can_undo_check_in: optBoolean(v.can_undo_check_in),
    prairietest_session_url: optHttpsUrl(v.prairietest_session_url)
  };
}

/**
 * The lookup response. One malformed reservation fails the whole response (null): silently dropping
 * it could tell the proctor a scheduled student has no reservation.
 */
export function parsePrairieTestLookupResponse(v: unknown): PrairieTestReservation[] | null {
  if (!isObject(v) || !Array.isArray(v.reservations) || v.reservations.length > 200) return null;
  const out: PrairieTestReservation[] = [];
  for (const r of v.reservations) {
    const parsed = parsePrairieTestReservation(r);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

/** The `reservation` of a check-in reply (or 409 body). `id` falls back to the one requested. */
export function parseCheckInReservation(
  v: unknown,
  requestedReservationId: string,
  defaultStatus: PrairieTestReservationStatus
): PrairieTestCheckInReservation {
  const r = isObject(v) ? v : {};
  return {
    id: optExternalId(r.id) ?? requestedReservationId,
    status: reservationStatus(r.status) ?? defaultStatus,
    session_id: optExternalId(r.session_id),
    checked_in_at: optIsoDateTime(r.checked_in_at),
    seat: optString(r.seat, 64),
    is_paper_exam: optBoolean(r.is_paper_exam),
    can_undo_check_in: optBoolean(r.can_undo_check_in),
    accommodations: accommodations(r.accommodations),
    time_extension_perc: optNumber(r.time_extension_perc, { min: 0, max: 1000 }),
    proctor_instructions: optString(r.proctor_instructions, 4000),
    prairietest_session_url: optHttpsUrl(r.prairietest_session_url)
  };
}

export function parseUndoReservation(
  v: unknown,
  requestedReservationId: string,
  defaultStatus: PrairieTestReservationStatus
): PrairieTestUndoReservation {
  const r = isObject(v) ? v : {};
  return {
    id: optExternalId(r.id) ?? requestedReservationId,
    status: reservationStatus(r.status) ?? defaultStatus,
    seat: optString(r.seat, 64),
    checked_in_at: optIsoDateTime(r.checked_in_at)
  };
}

/** `error_code` of an error body, if it is a safe snake_case code (it is stored in `outcome_code`). */
export function parseErrorCode(body: unknown): string | null {
  if (!isObject(body) || typeof body.error_code !== "string") return null;
  return /^[a-z][a-z0-9_]{0,63}$/.test(body.error_code) ? body.error_code : null;
}

// --- Khoury Admin --------------------------------------------------------------------------------

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Bytes a base64 string decodes to, without decoding it. */
export function decodedBase64Length(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function firstBytes(b64: string, n: number): Uint8Array | null {
  // 16 base64 characters decode to 12 bytes, enough for every signature below.
  const head = b64.slice(0, 16);
  try {
    const bin = atob(head.length % 4 === 0 ? head : head.slice(0, head.length - (head.length % 4)));
    return Uint8Array.from(bin.slice(0, n), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The image bytes start with the signature of the declared type (so an SVG or HTML body is refused). */
function hasImageSignature(b64: string, type: KhouryPhotoContentType): boolean {
  const b = firstBytes(b64, 12);
  if (!b) return false;
  switch (type) {
    case "image/jpeg":
      return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case "image/png":
      return b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, i) => b[i] === byte);
    case "image/webp":
      return (
        b.length >= 12 &&
        String.fromCharCode(b[0], b[1], b[2], b[3]) === "RIFF" &&
        String.fromCharCode(b[8], b[9], b[10], b[11]) === "WEBP"
      );
  }
}

/** A valid photo, or null. Checks type, base64 form, decoded size ≤ 512 KB, and the file signature. */
export function parseKhouryPhoto(v: unknown): KhouryCardPhoto | null {
  if (!isObject(v)) return null;
  const type = v.content_type;
  if (typeof type !== "string" || !(KHOURY_PHOTO_CONTENT_TYPES as readonly string[]).includes(type)) return null;
  const b64 = v.base64;
  if (typeof b64 !== "string" || b64.length === 0 || b64.length % 4 !== 0 || !BASE64.test(b64)) return null;
  if (decodedBase64Length(b64) > KHOURY_PHOTO_MAX_BYTES) return null;
  const content_type = type as KhouryPhotoContentType;
  if (!hasImageSignature(b64, content_type)) return null;
  return { content_type, base64: b64, updated_at: optIsoDateTime(v.updated_at) };
}

function cardStatus(v: unknown): KhouryCardStatus | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return "unknown";
  return (KHOURY_CARD_STATUSES as readonly string[]).includes(v) ? (v as KhouryCardStatus) : "unknown";
}

/**
 * A `card-lookup` / `student-lookup` 200 body, or null if an identity field is invalid. A photo that
 * fails validation is dropped and flagged with `photo_rejected`, so the proctor is told to check a
 * physical ID instead of being shown "no photo on file".
 */
export function parseKhouryStudent(v: unknown): KhouryCardStudent | null {
  if (!isObject(v)) return null;
  const nuid = normalizeUin(v.nuid);
  const email = optEmail(v.email);
  const first_name = optString(v.first_name, 200);
  const last_name = optString(v.last_name, 200);
  if (!nuid || !email || !first_name || !last_name) return null;
  let photo: KhouryCardPhoto | null = null;
  let photo_rejected = false;
  if (v.photo !== undefined && v.photo !== null) {
    photo = parseKhouryPhoto(v.photo);
    photo_rejected = photo === null;
  }
  return {
    nuid,
    email,
    first_name,
    last_name,
    preferred_name: optString(v.preferred_name, 200),
    card_status: cardStatus(v.card_status),
    photo,
    photo_rejected
  };
}
