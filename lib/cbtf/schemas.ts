/**
 * Zod schemas for the CBTF check-in desk (docs/cbtf-proctoring/adr-architecture.md).
 *
 * - Center configuration stored in `testing_centers` (`hid_config`, `locations_config`). These
 *   mirror `cbtf_hid_config_is_valid` and `cbtf_locations_config_is_valid` in
 *   `supabase/migrations/20261220120000_cbtf_proctoring.sql`; change both together.
 * - Responses of the two external APIs (docs/cbtf-proctoring/api-contracts.md). Required fields are
 *   checked strictly. Optional fields are lenient: a missing, null, or malformed optional field
 *   becomes `null` instead of failing the whole response, so a PrairieTest reply with fewer
 *   operational fields than we expect still checks the student in.
 * - Request bodies of the `proctor-*` edge functions.
 *
 * Only `zod` is imported, with no `@/` paths, so the edge functions can share this file.
 */
import { z } from "zod";

// --- shared helpers ------------------------------------------------------------------------------

/** An optional field: absent, null, or invalid all become `null`. */
function lenient<T extends z.ZodTypeAny>(schema: T) {
  return schema
    .nullish()
    .catch(null)
    .transform((v): z.output<T> | null => (v === undefined ? null : v));
}

/** An identifier that an upstream API may send as a string or a number. Output is a trimmed string. */
const externalId = z
  .union([z.string(), z.number().int().nonnegative()])
  .transform((v) => String(v).trim())
  .pipe(z.string().min(1).max(128));

/** ISO 8601 timestamp with a `Z` or numeric offset. */
const isoDateTime = z.string().datetime({ offset: true });

/** Northeastern NUID: up to 9 digits (string or number, dashes/spaces allowed), output zero-padded to 9. */
export const nuidSchema = z
  .union([z.string(), z.number().int().nonnegative()])
  .transform((v) => String(v).replace(/[\s-]/g, ""))
  .pipe(z.string().regex(/^\d{1,9}$/, "NUID must be at most 9 digits"))
  .transform((v) => v.padStart(9, "0"));

/** Institutional email / PrairieTest uid, trimmed and lower-cased. */
export const institutionalEmailSchema = z.string().trim().toLowerCase().email().max(320);

const positiveId = z.number().int().positive();

// --- testing center configuration ----------------------------------------------------------------

export const HID_TERMINATORS = ["Enter", "Tab"] as const;

export const hidConfigSchema = z
  .object({
    version: z.literal(1),
    min_length: z.number().int().min(1).max(256),
    max_length: z.number().int().min(1).max(256),
    max_inter_key_ms: z.number().int().min(5).max(1000),
    terminator: z.enum(HID_TERMINATORS),
    strip_prefix: z.string().max(32),
    strip_suffix: z.string().max(32),
    debounce_ms: z.number().int().min(0).max(60000)
  })
  .strict()
  .refine((c) => c.max_length >= c.min_length, {
    message: "max_length must be at least min_length",
    path: ["max_length"]
  });
export type HidConfig = z.infer<typeof hidConfigSchema>;

/** Same value as the `testing_centers.hid_config` column default. */
export const DEFAULT_HID_CONFIG: HidConfig = {
  version: 1,
  min_length: 6,
  max_length: 64,
  max_inter_key_ms: 50,
  terminator: "Enter",
  strip_prefix: "",
  strip_suffix: "",
  debounce_ms: 3000
};

/** A room of the center; `id` is the PrairieTest `location_id`. */
export const testingCenterLocationSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(200)
  })
  .strict();
export type TestingCenterLocation = z.infer<typeof testingCenterLocationSchema>;

export const locationsConfigSchema = z
  .array(testingCenterLocationSchema)
  .max(100)
  .superRefine((locations, ctx) => {
    const seen = new Set<string>();
    locations.forEach((loc, i) => {
      if (seen.has(loc.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate location id ${loc.id}`, path: [i, "id"] });
      }
      seen.add(loc.id);
    });
  });
export type LocationsConfig = z.infer<typeof locationsConfigSchema>;

// --- Khoury Admin card / student lookup (api-contracts.md Part 1) --------------------------------

export const KHOURY_CARD_STATUSES = ["active", "inactive", "lost", "expired"] as const;
export const KHOURY_PHOTO_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
/** 512 KB of image bytes, as base64. */
export const KHOURY_PHOTO_MAX_BASE64_LENGTH = Math.ceil((512 * 1024) / 3) * 4;

export const khouryCardPhotoSchema = z.object({
  content_type: z.enum(KHOURY_PHOTO_CONTENT_TYPES),
  base64: z
    .string()
    .min(1)
    .max(KHOURY_PHOTO_MAX_BASE64_LENGTH)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, "photo must be raw base64 with no data: prefix"),
  updated_at: lenient(isoDateTime)
});
export type KhouryCardPhoto = z.infer<typeof khouryCardPhotoSchema>;

/**
 * Response of `POST /card-lookup/` and `POST /student-lookup/`. Identity fields are required.
 * `card_status` is null when omitted (student-lookup) and `"unknown"` for a value not in the
 * contract, which the desk treats as not active. A photo that fails validation (wrong type, too
 * large, not base64) is dropped and flagged with `photo_rejected`, so the proctor is told to check a
 * physical ID rather than shown "no photo on file".
 */
export const khouryCardLookupResponseSchema = z
  .object({
    nuid: nuidSchema,
    email: institutionalEmailSchema,
    first_name: z.string().trim().min(1).max(200),
    last_name: z.string().trim().min(1).max(200),
    preferred_name: lenient(z.string().trim().min(1).max(200)),
    card_status: z
      .union([z.enum(KHOURY_CARD_STATUSES), z.string().transform(() => "unknown" as const)])
      .nullish()
      .transform((v) => v ?? null),
    photo: z.unknown().optional()
  })
  .transform(({ photo, ...rest }) => {
    if (photo === undefined || photo === null) return { ...rest, photo: null, photo_rejected: false };
    const parsed = khouryCardPhotoSchema.safeParse(photo);
    return parsed.success
      ? { ...rest, photo: parsed.data, photo_rejected: false }
      : { ...rest, photo: null, photo_rejected: true };
  });
export type KhouryCardLookupResponse = z.infer<typeof khouryCardLookupResponseSchema>;

// --- PrairieTest (api-contracts.md Part 2) -------------------------------------------------------

export const PRAIRIETEST_RESERVATION_STATUSES = [
  "upcoming",
  "checked_in",
  "in_progress",
  "completed",
  "missed"
] as const;

/** A status not in the contract becomes `"unknown"`, which is never eligible for check-in. */
const reservationStatus = z.union([
  z.enum(PRAIRIETEST_RESERVATION_STATUSES),
  z
    .string()
    .min(1)
    .transform(() => "unknown" as const)
]);

const accommodationSchema = z.object({
  abbreviation: lenient(z.string().max(32)),
  name: z.string().min(1).max(200)
});

export const prairieTestWarningSchema = z
  .union([
    z.string().min(1).max(500),
    z.object({ code: lenient(z.string().max(64)), message: z.string().min(1).max(500) })
  ])
  .transform((w) => (typeof w === "string" ? { code: null, message: w } : w));
export type PrairieTestWarning = z.infer<typeof prairieTestWarningSchema>;

/** Warnings: an invalid entry is dropped, an invalid list becomes `[]`. */
const warningsSchema = z
  .array(z.unknown())
  .nullish()
  .catch(null)
  .transform((list) =>
    (list ?? []).flatMap((w) => {
      const parsed = prairieTestWarningSchema.safeParse(w);
      return parsed.success ? [parsed.data] : [];
    })
  );

export const prairieTestReservationSchema = z
  .object({
    // Required by the contract.
    id: externalId,
    session_start: isoDateTime,
    session_end: isoDateTime,
    status: reservationStatus,
    user_uid: lenient(institutionalEmailSchema),
    user_uin: lenient(nuidSchema),
    // Recommended.
    course_short_name: lenient(z.string().max(200)),
    exam_name: lenient(z.string().max(300)),
    // Optional.
    session_id: lenient(externalId),
    session_status: lenient(z.string().max(64)),
    location_id: lenient(externalId),
    location_name: lenient(z.string().max(200)),
    user_name: lenient(z.string().max(300)),
    exam_uuid: lenient(externalId),
    is_paper_exam: lenient(z.boolean()),
    checked_in_at: lenient(isoDateTime),
    allowed_duration_minutes: lenient(
      z
        .number()
        .int()
        .positive()
        .max(24 * 60)
    ),
    time_extension_perc: lenient(z.number().min(0).max(1000)),
    seat: lenient(z.string().max(64)),
    seat_group_name: lenient(z.string().max(200)),
    accommodations: lenient(z.array(accommodationSchema).max(50)),
    proctor_instructions: lenient(z.string().max(4000)),
    can_check_in: lenient(z.boolean()),
    can_undo_check_in: lenient(z.boolean()),
    prairietest_session_url: lenient(z.string().url().startsWith("https://").max(2048))
  })
  .refine((r) => r.user_uid !== null || r.user_uin !== null, {
    message: "reservation must carry user_uid or user_uin",
    path: ["user_uin"]
  })
  .refine((r) => Date.parse(r.session_end) >= Date.parse(r.session_start), {
    message: "session_end is before session_start",
    path: ["session_end"]
  });
export type PrairieTestReservation = z.infer<typeof prairieTestReservationSchema>;

/**
 * Response of `GET .../reservations/lookup`. One malformed reservation fails the whole response:
 * silently dropping it could tell the proctor a scheduled student has no reservation.
 */
export const prairieTestLookupResponseSchema = z.object({
  reservations: z.array(prairieTestReservationSchema).max(200)
});
export type PrairieTestLookupResponse = z.infer<typeof prairieTestLookupResponseSchema>;

const checkInReservationSchema = z.object({
  id: lenient(externalId),
  status: lenient(reservationStatus),
  session_id: lenient(externalId),
  checked_in_at: lenient(isoDateTime),
  seat: lenient(z.string().max(64)),
  is_paper_exam: lenient(z.boolean()),
  can_undo_check_in: lenient(z.boolean()),
  accommodations: lenient(z.array(accommodationSchema).max(50)),
  time_extension_perc: lenient(z.number().min(0).max(1000)),
  proctor_instructions: lenient(z.string().max(4000)),
  prairietest_session_url: lenient(z.string().url().startsWith("https://").max(2048))
});

/**
 * 200 response of `POST .../check-in`. Everything is lenient; use `normalizePrairieTestCheckIn` to
 * fill `id` from the requested reservation and `status` as `checked_in`, which a 200 implies.
 */
export const prairieTestCheckInResponseSchema = z.object({
  reservation: checkInReservationSchema.nullish().transform((r) => r ?? checkInReservationSchema.parse({})),
  already_checked_in: lenient(z.boolean()).transform((v) => v ?? false),
  warnings: warningsSchema
});
export type PrairieTestCheckInResponse = z.infer<typeof prairieTestCheckInResponseSchema>;

export function normalizePrairieTestCheckIn(response: PrairieTestCheckInResponse, requestedReservationId: string) {
  return {
    ...response,
    reservation: {
      ...response.reservation,
      id: response.reservation.id ?? requestedReservationId,
      status: response.reservation.status ?? ("checked_in" as const)
    }
  };
}
export type NormalizedPrairieTestCheckIn = ReturnType<typeof normalizePrairieTestCheckIn>;

const undoReservationSchema = z.object({
  id: lenient(externalId),
  status: lenient(reservationStatus),
  seat: lenient(z.string().max(64)),
  checked_in_at: lenient(isoDateTime)
});

/** 200 response of `POST .../undo-check-in`; `normalizePrairieTestUndoCheckIn` fills id and status. */
export const prairieTestUndoCheckInResponseSchema = z.object({
  reservation: undoReservationSchema.nullish().transform((r) => r ?? undoReservationSchema.parse({})),
  warnings: warningsSchema
});
export type PrairieTestUndoCheckInResponse = z.infer<typeof prairieTestUndoCheckInResponseSchema>;

export function normalizePrairieTestUndoCheckIn(
  response: PrairieTestUndoCheckInResponse,
  requestedReservationId: string
) {
  return {
    ...response,
    reservation: {
      ...response.reservation,
      id: response.reservation.id ?? requestedReservationId,
      status: response.reservation.status ?? ("upcoming" as const)
    }
  };
}

// --- proctor-* edge function requests ------------------------------------------------------------

export const PROCTOR_CHECK_IN_METHODS = ["card_tap", "manual_nuid", "manual_email"] as const;
export type ProctorCheckInMethod = (typeof PROCTOR_CHECK_IN_METHODS)[number];

const reservationIdSchema = z.string().trim().min(1).max(128);
const locationIdSchema = z.string().trim().min(1).max(128);
const manualReasonSchema = z.string().trim().min(1).max(200);

/** `proctor-lookup-student`. Each method carries exactly its own identifier. */
export const proctorLookupRequestSchema = z.discriminatedUnion("method", [
  z
    .object({
      testing_center_id: positiveId,
      method: z.literal("card_tap"),
      card_serial: z.string().trim().min(1).max(256),
      location_id: locationIdSchema.optional()
    })
    .strict(),
  z
    .object({
      testing_center_id: positiveId,
      method: z.literal("manual_nuid"),
      nuid: nuidSchema,
      location_id: locationIdSchema.optional()
    })
    .strict(),
  z
    .object({
      testing_center_id: positiveId,
      method: z.literal("manual_email"),
      email: institutionalEmailSchema,
      location_id: locationIdSchema.optional()
    })
    .strict()
]);
export type ProctorLookupRequest = z.infer<typeof proctorLookupRequestSchema>;

/** Same format as `cardFingerprint` in `supabase/functions/_shared/cbtf/cardFingerprint.ts`. */
export const cardFingerprintSchema = z.string().regex(/^fp_[0-9a-f]{12}$/, "not a card fingerprint");

/** What the desk showed from its lookup, recorded in the audit row where PrairieTest's reply omits it. */
const checkInStudentMetadataSchema = z
  .object({
    nuid: nuidSchema.optional(),
    email: institutionalEmailSchema.optional(),
    display_name: z.string().trim().min(1).max(300).optional()
  })
  .strict();

const checkInReservationMetadataSchema = z
  .object({
    session_id: z.string().trim().min(1).max(128).optional(),
    exam_uuid: z.string().trim().min(1).max(128).optional(),
    course_short_name: z.string().trim().min(1).max(200).optional(),
    exam_name: z.string().trim().min(1).max(300).optional(),
    location_name: z.string().trim().min(1).max(200).optional(),
    is_paper_exam: z.boolean().optional()
  })
  .strict();

/**
 * `proctor-check-in`. `client_request_id` makes the PrairieTest Idempotency-Key
 * (`<center>:<reservation>:<uuid>`), so a retried confirm reuses it. A manual check-in must say how
 * the proctor verified identity (same rule as the `proctor_check_in_events` CHECK). The optional
 * `card_fingerprint`, `student` and `reservation` come from the `proctor-lookup-student` response;
 * the raw card serial is never sent here.
 */
export const proctorCheckInRequestSchema = z
  .object({
    testing_center_id: positiveId,
    reservation_id: reservationIdSchema,
    method: z.enum(PROCTOR_CHECK_IN_METHODS),
    client_request_id: z.string().uuid(),
    location_id: locationIdSchema.optional(),
    manual_verification_reason: manualReasonSchema.optional(),
    proctor_note: z.string().trim().max(500).optional(),
    card_fingerprint: cardFingerprintSchema.optional(),
    student: checkInStudentMetadataSchema.optional(),
    reservation: checkInReservationMetadataSchema.optional()
  })
  .strict()
  .refine((r) => r.method === "card_tap" || r.manual_verification_reason !== undefined, {
    message: "manual check-in requires manual_verification_reason",
    path: ["manual_verification_reason"]
  })
  .refine((r) => r.method === "card_tap" || r.card_fingerprint === undefined, {
    message: "card_fingerprint is only valid for card_tap",
    path: ["card_fingerprint"]
  });
export type ProctorCheckInRequest = z.infer<typeof proctorCheckInRequestSchema>;

/** `proctor-undo-check-in`. */
export const proctorUndoCheckInRequestSchema = z
  .object({
    testing_center_id: positiveId,
    reservation_id: reservationIdSchema,
    client_request_id: z.string().uuid(),
    reason: z.string().trim().min(1).max(500)
  })
  .strict();
export type ProctorUndoCheckInRequest = z.infer<typeof proctorUndoCheckInRequestSchema>;

/** `proctor-staff-lookup`: an exact email or an exact NUID. */
export const proctorStaffLookupRequestSchema = z
  .object({
    testing_center_id: positiveId,
    query: z.string().trim().min(1).max(320)
  })
  .strict();
export type ProctorStaffLookupRequest = z.infer<typeof proctorStaffLookupRequestSchema>;
