/**
 * Types shared by the CBTF check-in desk edge functions (docs/cbtf-proctoring/adr-architecture.md).
 *
 * The external API shapes follow docs/cbtf-proctoring/api-contracts.md, after the lenient parsing
 * in `parse.ts`: required fields are present, and an optional field that is missing or malformed is
 * `null`. `lib/cbtf/schemas.ts` holds the matching Zod schemas for Node; change both together.
 *
 * Nothing in this directory imports from `lib/`: the edge runtime bundles `supabase/functions/`
 * on its own.
 */

// --- Khoury Admin (api-contracts.md Part 1) ------------------------------------------------------

export const KHOURY_CARD_STATUSES = ["active", "inactive", "lost", "expired"] as const;
/** `"unknown"` is a value outside the contract; `null` means the response omitted it. */
export type KhouryCardStatus = (typeof KHOURY_CARD_STATUSES)[number] | "unknown";

export const KHOURY_PHOTO_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type KhouryPhotoContentType = (typeof KHOURY_PHOTO_CONTENT_TYPES)[number];
/** Largest photo we render, in decoded bytes. */
export const KHOURY_PHOTO_MAX_BYTES = 512 * 1024;

export type KhouryCardPhoto = {
  content_type: KhouryPhotoContentType;
  /** Raw base64, no `data:` prefix. */
  base64: string;
  updated_at: string | null;
};

/** A student as Khoury Admin reports them. `nuid` is the 9-digit zero-padded form. */
export type KhouryCardStudent = {
  nuid: string;
  email: string;
  first_name: string;
  last_name: string;
  preferred_name: string | null;
  card_status: KhouryCardStatus | null;
  photo: KhouryCardPhoto | null;
  /** True when Khoury sent a photo that failed validation and was dropped. */
  photo_rejected: boolean;
};

/** Expected "no" answers from Khoury Admin. Outages are thrown as `KhouryCardProviderError`. */
export type KhouryLookupMissCode = "card_not_found" | "student_not_found" | "invalid_serial";

export type KhouryLookupResult = { ok: true; student: KhouryCardStudent } | { ok: false; code: KhouryLookupMissCode };

// --- PrairieTest (api-contracts.md Part 2) -------------------------------------------------------

export const PRAIRIETEST_RESERVATION_STATUSES = [
  "upcoming",
  "checked_in",
  "in_progress",
  "completed",
  "missed"
] as const;
/** `"unknown"` is a status outside the contract; it is never eligible for check-in. */
export type PrairieTestReservationStatus = (typeof PRAIRIETEST_RESERVATION_STATUSES)[number] | "unknown";

export type PrairieTestAccommodation = { abbreviation: string | null; name: string };
export type PrairieTestWarning = { code: string | null; message: string };

export type PrairieTestReservation = {
  id: string;
  session_start: string;
  session_end: string;
  status: PrairieTestReservationStatus;
  /** At least one of `user_uid` / `user_uin` is non-null. */
  user_uid: string | null;
  user_uin: string | null;
  course_short_name: string | null;
  exam_name: string | null;
  session_id: string | null;
  session_status: string | null;
  location_id: string | null;
  location_name: string | null;
  user_name: string | null;
  exam_uuid: string | null;
  is_paper_exam: boolean | null;
  checked_in_at: string | null;
  allowed_duration_minutes: number | null;
  time_extension_perc: number | null;
  seat: string | null;
  seat_group_name: string | null;
  accommodations: PrairieTestAccommodation[] | null;
  proctor_instructions: string | null;
  can_check_in: boolean | null;
  can_undo_check_in: boolean | null;
  prairietest_session_url: string | null;
};

/** The reservation in a check-in reply, with `id` and `status` filled in. */
export type PrairieTestCheckInReservation = {
  id: string;
  status: PrairieTestReservationStatus;
  session_id: string | null;
  checked_in_at: string | null;
  seat: string | null;
  is_paper_exam: boolean | null;
  can_undo_check_in: boolean | null;
  accommodations: PrairieTestAccommodation[] | null;
  time_extension_perc: number | null;
  proctor_instructions: string | null;
  prairietest_session_url: string | null;
};

export type PrairieTestUndoReservation = {
  id: string;
  status: PrairieTestReservationStatus;
  seat: string | null;
  checked_in_at: string | null;
};

/**
 * Result of a PrairieTest write. `ok: false` is an answer from PrairieTest (404/409/422): the write
 * was refused and the audit row records `rejected`. An outage or auth failure is thrown as
 * `PrairieTestProviderError` and recorded as `error`.
 */
export type PrairieTestWriteRejection<R> = {
  ok: false;
  http_status: number;
  /** PrairieTest's `error_code`, or a code derived from the HTTP status. */
  error_code: string;
  message: string | null;
  /** The current reservation when PrairieTest includes it (for example with `already_checked_in`). */
  reservation: R | null;
};

export type PrairieTestCheckInResult =
  | {
      ok: true;
      already_checked_in: boolean;
      reservation: PrairieTestCheckInReservation;
      warnings: PrairieTestWarning[];
    }
  | PrairieTestWriteRejection<PrairieTestCheckInReservation>;

export type PrairieTestUndoCheckInResult =
  | { ok: true; reservation: PrairieTestUndoReservation; warnings: PrairieTestWarning[] }
  | PrairieTestWriteRejection<PrairieTestUndoReservation>;

/** The columns of `testing_centers` the providers and matcher read. */
export type TestingCenterConfig = {
  id: number;
  prairietest_center_id: string;
  prairietest_base_url: string;
  prairietest_token_key: string | null;
  time_zone: string;
  check_in_lead_minutes: number;
  allow_late_check_in: boolean;
};

export type CheckInVerificationMethod = "card_tap" | "manual_nuid" | "manual_email";

/**
 * How the proctor verified a student's identity without a card tap: a government photo ID, the
 * student's digital Husky Card, or a staff override. Required on manual lookups and check-ins.
 */
export type ManualVerificationReason = "gov_photo_id" | "digital_husky_card" | "staff_override";

// --- Reservation matching -----------------------------------------------------------------------

export const RESERVATION_CLASSIFICATIONS = [
  "eligible_now",
  "wrong_location",
  "too_early",
  "already_checked_in",
  "in_progress",
  "completed",
  "missed",
  "identity_mismatch",
  "session_ended",
  "late_check_in_disabled",
  "unknown_status"
] as const;
export type ReservationClassification = (typeof RESERVATION_CLASSIFICATIONS)[number];

/** Which identifier linked the reservation to the student. */
export type ReservationMatchKey = "uin" | "uid";

export type ReservationCandidate = {
  reservation: PrairieTestReservation;
  classification: ReservationClassification;
  /** The classification from time, room and status alone, before the identity-mismatch guard. */
  schedule_classification: Exclude<ReservationClassification, "identity_mismatch">;
  matched_on: ReservationMatchKey;
  identity_mismatch: boolean;
  /** `eligible_now` and the session has already started. */
  is_late_arrival: boolean;
  /** Minutes from now to `session_start`; negative once it has started. */
  minutes_until_start: number;
  /** One-click check-in is allowed: `eligible_now` and PrairieTest did not say `can_check_in: false`. */
  can_check_in: boolean;
};

export type ReservationMatchResult = {
  candidates: ReservationCandidate[];
  /** The first candidate that `can_check_in`, or null. */
  recommended_reservation_id: string | null;
  identity_mismatch: boolean;
};
