/**
 * A card directory read from a fixed list, for integration testing on staging before a real Khoury
 * card API exists (`KHOURY_CARD_PROVIDER=static`).
 *
 * `KHOURY_CARD_STATIC_CARDS` is a JSON object that maps a card serial, exactly as it reaches the
 * provider (after the center's `hid_config` normalization), to a student:
 *
 *   { "1234567890": { "email": "test.student@northeastern.edu", "nuid": "001234567",
 *                     "first_name": "Test", "last_name": "Student", "card_status": "active" } }
 *
 * Only `email` is required. A missing `nuid` is reported as "" (no NUID), missing names as "Test" /
 * "Student", and a missing `card_status` as "active". An entry has no photo unless it sets
 * `"photo": "placeholder"`, which returns a built-in test image (the Pawtograder logo, `testPhoto.ts`);
 * no other value is accepted, so the list never carries a real photo.
 *
 * The list is test data, but it may hold real people's cards and emails, so neither ever appears in
 * an error message or a log line: configuration errors name the entry's position and the field.
 */
import { UpstreamError } from "./http.ts";
import { normalizeUid, normalizeUin } from "./matchReservation.ts";
import { optEmail } from "./parse.ts";
import { TEST_PLACEHOLDER_PHOTO_PNG_BASE64 } from "./testPhoto.ts";
import {
  KHOURY_CARD_STATUSES,
  type KhouryCardPhoto,
  type KhouryCardStudent,
  type KhouryLookupResult
} from "./types.ts";
import type { KhouryCardProvider } from "./khouryCardProvider.ts";

/** Most entries `KHOURY_CARD_STATIC_CARDS` may hold. */
export const STATIC_CARDS_MAX_ENTRIES = 100;

const ENTRY_FIELDS = new Set(["email", "nuid", "first_name", "last_name", "preferred_name", "card_status", "photo"]);

/** The only accepted value of an entry's `photo`. */
export const STATIC_CARD_PLACEHOLDER_PHOTO = "placeholder";

const placeholderPhoto: KhouryCardPhoto = {
  content_type: "image/png",
  base64: TEST_PLACEHOLDER_PHOTO_PNG_BASE64,
  updated_at: null
};
const MAX_SERIAL_LENGTH = 256;
const MAX_NAME_LENGTH = 200;
// deno-lint-ignore no-control-regex
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

/** A configuration error. Its message never carries a serial, an email or a NUID. */
function configError(detail: string): UpstreamError {
  return new UpstreamError("khoury_admin", "config", null, `KHOURY_CARD_STATIC_CARDS ${detail}`);
}

function optName(entry: Record<string, unknown>, field: string, position: number): string | null {
  const v = entry[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.trim().length === 0 || v.length > MAX_NAME_LENGTH) {
    throw configError(
      `entry ${position}: "${field}" must be a non-empty string of at most ${MAX_NAME_LENGTH} characters`
    );
  }
  return v.trim();
}

/**
 * Parse and validate `KHOURY_CARD_STATIC_CARDS`. Throws a `config` `UpstreamError` on invalid JSON,
 * a non-object, more than `STATIC_CARDS_MAX_ENTRIES` entries, or a malformed entry.
 */
export function parseStaticCards(raw: string | undefined): Map<string, KhouryCardStudent> {
  if (!raw || !raw.trim()) throw configError("is not set");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw configError("is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw configError("must be a JSON object mapping card serials to students");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) throw configError("has no entries");
  if (entries.length > STATIC_CARDS_MAX_ENTRIES) {
    throw configError(`has ${entries.length} entries; the limit is ${STATIC_CARDS_MAX_ENTRIES}`);
  }

  const cards = new Map<string, KhouryCardStudent>();
  entries.forEach(([serial, value], i) => {
    const position = i + 1;
    if (!serial || serial !== serial.trim() || serial.length > MAX_SERIAL_LENGTH || CONTROL_CHAR.test(serial)) {
      throw configError(
        `entry ${position}: the card serial must be non-empty, at most ${MAX_SERIAL_LENGTH} characters, without surrounding whitespace or control characters`
      );
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw configError(`entry ${position}: must be an object`);
    }
    const entry = value as Record<string, unknown>;
    const unknownField = Object.keys(entry).find((k) => !ENTRY_FIELDS.has(k));
    if (unknownField !== undefined) {
      throw configError(`entry ${position}: unknown field (allowed: ${[...ENTRY_FIELDS].join(", ")})`);
    }
    const email = optEmail(entry.email);
    if (!email) throw configError(`entry ${position}: "email" is required and must be an email address`);
    let nuid = "";
    if (entry.nuid !== undefined && entry.nuid !== null) {
      const n = normalizeUin(entry.nuid);
      if (!n) throw configError(`entry ${position}: "nuid" must be a NUID of at most 9 digits`);
      nuid = n;
    }
    let card_status: KhouryCardStudent["card_status"] = "active";
    if (entry.card_status !== undefined && entry.card_status !== null) {
      if (!(KHOURY_CARD_STATUSES as readonly unknown[]).includes(entry.card_status)) {
        throw configError(`entry ${position}: "card_status" must be one of ${KHOURY_CARD_STATUSES.join(", ")}`);
      }
      card_status = entry.card_status as KhouryCardStudent["card_status"];
    }
    let photo: KhouryCardPhoto | null = null;
    if (entry.photo !== undefined && entry.photo !== null) {
      // The message does not repeat the value: it could be a pasted photo or other personal data.
      if (entry.photo !== STATIC_CARD_PLACEHOLDER_PHOTO) {
        throw configError(`entry ${position}: "photo" may only be "${STATIC_CARD_PLACEHOLDER_PHOTO}"`);
      }
      photo = placeholderPhoto;
    }
    cards.set(serial, {
      nuid,
      email,
      first_name: optName(entry, "first_name", position) ?? "Test",
      last_name: optName(entry, "last_name", position) ?? "Student",
      preferred_name: optName(entry, "preferred_name", position),
      card_status,
      photo,
      photo_rejected: false
    });
  });
  return cards;
}

export class StaticKhouryCardProvider implements KhouryCardProvider {
  private readonly cards: Map<string, KhouryCardStudent>;

  /** `raw` is the `KHOURY_CARD_STATIC_CARDS` JSON; see `parseStaticCards` for what throws. */
  constructor(raw: string | undefined) {
    this.cards = parseStaticCards(raw);
  }

  /** How many cards the list holds (safe to log). */
  get size(): number {
    return this.cards.size;
  }

  lookupByCardSerial(cardSerial: string): Promise<KhouryLookupResult> {
    const student = this.cards.get(cardSerial.trim());
    return Promise.resolve(
      student ? { ok: true, student: structuredClone(student) } : { ok: false, code: "card_not_found" }
    );
  }

  lookupByStudent(query: { nuid?: string; email?: string }): Promise<KhouryLookupResult> {
    const nuid = normalizeUin(query.nuid);
    const email = normalizeUid(query.email);
    let student: KhouryCardStudent | undefined;
    for (const s of this.cards.values()) {
      if (nuid ? s.nuid === nuid : email ? s.email === email : false) {
        student = s;
        break;
      }
    }
    return Promise.resolve(
      student ? { ok: true, student: structuredClone(student) } : { ok: false, code: "student_not_found" }
    );
  }
}
