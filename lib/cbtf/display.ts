/**
 * Client-safe helpers for the CBTF proctor pages: parsing center config, labels, and times in the
 * center's time zone.
 */
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  DEFAULT_HID_CONFIG,
  hidConfigSchema,
  locationsConfigSchema,
  type HidConfig,
  type LocationsConfig
} from "./schemas";

export type TestingCenterRow = Database["public"]["Tables"]["testing_centers"]["Row"];
export type TestingCenterStaffRole = Database["public"]["Enums"]["testing_center_staff_role"];
export type CheckInEventRow = Database["public"]["Tables"]["proctor_check_in_events"]["Row"];

/** A staff row with the user's name and email (loaded server-side; `users` RLS hides them). */
export type StaffWithUser = {
  id: number;
  testing_center_id: number;
  user_id: string;
  role: TestingCenterStaffRole;
  disabled: boolean;
  created_at: string;
  name: string | null;
  email: string | null;
  sis_user_id: number | null;
};

/**
 * The columns the desk feed and audit log read. Never includes card_fingerprint or the actor's
 * email snapshot (plain proctors must not see colleagues' emails).
 */
export const CHECK_IN_EVENT_COLUMNS =
  "id, testing_center_id, actor_user_id, actor_name_snapshot, action, method, prairietest_reservation_id, prairietest_session_id, course_short_name, exam_name, location_name, student_sis_user_id, student_uid, student_display_name, manual_verification_reason, proctor_note, assigned_seat, is_paper_exam, outcome, outcome_code, created_at" as const;

export type CheckInEventListRow = Omit<
  CheckInEventRow,
  "card_fingerprint" | "prairietest_exam_uuid" | "actor_email_snapshot"
>;

/** Shown for an audit row whose actor account is gone and that predates name snapshots. */
export const FORMER_PROCTOR_LABEL = "Former proctor";

/**
 * Who acted on an audit row: the name snapshot taken at write time, else the resolved current name,
 * else "Former proctor" (the account was deleted, so `actor_user_id` is null).
 */
export function actorDisplayName(
  row: Pick<CheckInEventListRow, "actor_user_id" | "actor_name_snapshot">,
  actorNames: Record<string, string>
): string {
  return row.actor_name_snapshot ?? (row.actor_user_id ? actorNames[row.actor_user_id] : null) ?? FORMER_PROCTOR_LABEL;
}

/** Stored config is validated by a CHECK constraint; fall back to defaults if it ever is not. */
export function parseHidConfig(value: unknown): HidConfig {
  const parsed = hidConfigSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_HID_CONFIG;
}

export function parseLocations(value: unknown): LocationsConfig {
  const parsed = locationsConfigSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

export const MANUAL_VERIFICATION_REASONS = [
  { value: "gov_photo_id", label: "Government photo ID" },
  { value: "digital_husky_card", label: "Digital Husky Card" },
  { value: "staff_override", label: "Known student / staff override" }
] as const;
export type ManualVerificationReason = (typeof MANUAL_VERIFICATION_REASONS)[number]["value"];

export function manualReasonLabel(value: string | null): string | null {
  if (!value) return null;
  return MANUAL_VERIFICATION_REASONS.find((r) => r.value === value)?.label ?? value;
}

export const METHOD_LABELS: Record<Database["public"]["Enums"]["proctor_check_in_method"], string> = {
  card_tap: "Card tap",
  manual_nuid: "Manual (NUID)",
  manual_email: "Manual (email)"
};

export const ACTION_LABELS: Record<Database["public"]["Enums"]["proctor_check_in_action"], string> = {
  check_in: "Check-in",
  undo_check_in: "Undo check-in",
  lookup_ok: "Lookup",
  lookup_rejected: "Lookup rejected"
};

export const OUTCOME_COLORS: Record<string, string> = { success: "green", rejected: "orange", error: "red" };

export const ROLE_LABELS: Record<TestingCenterStaffRole, string> = {
  center_admin: "Center admin",
  proctor: "Proctor"
};

/** 9-digit zero-padded NUID from the stored integer. */
export function formatNuid(sisUserId: number | null | undefined): string | null {
  if (sisUserId === null || sisUserId === undefined) return null;
  return String(sisUserId).padStart(9, "0");
}

export function formatTimeInZone(iso: string | null | undefined, timeZone: string, pattern = "h:mm a"): string {
  if (!iso) return "";
  try {
    return formatInTimeZone(new Date(iso), timeZone, pattern);
  } catch {
    return iso;
  }
}

/** ISO instant of local midnight today in `timeZone`. */
export function startOfTodayInZone(timeZone: string, now: Date = new Date()): string {
  const day = formatInTimeZone(now, timeZone, "yyyy-MM-dd");
  return fromZonedTime(`${day}T00:00:00`, timeZone).toISOString();
}

/** ISO instant of local midnight on `yyyy-MM-dd` in `timeZone`. */
export function startOfDayInZone(day: string, timeZone: string): string {
  return fromZonedTime(`${day}T00:00:00`, timeZone).toISOString();
}

export function todayInZone(timeZone: string, now: Date = new Date()): string {
  return formatInTimeZone(now, timeZone, "yyyy-MM-dd");
}

/**
 * Reservation ids whose latest successful event today is a check-in, so the check-in can still be
 * undone (PrairieTest has the final say). `events` is newest first.
 */
export function undoableReservationIds(
  events: ReadonlyArray<Pick<CheckInEventListRow, "action" | "outcome" | "prairietest_reservation_id">>
): Set<string> {
  const seen = new Set<string>();
  const undoable = new Set<string>();
  for (const e of events) {
    const id = e.prairietest_reservation_id;
    if (!id || e.outcome !== "success" || seen.has(id)) continue;
    if (e.action !== "check_in" && e.action !== "undo_check_in") continue;
    seen.add(id);
    if (e.action === "check_in") undoable.add(id);
  }
  return undoable;
}
