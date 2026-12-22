import SECTION_TIME_ZONE_LIST from "./sectionTimeZones.json";

/**
 * The time zones a lab or class section may be set to (#986). The section time zone picker offers
 * exactly these, and the database accepts exactly these: `sections_validate_time_zone` in
 * supabase/migrations/20261222150000_section_time_zones.sql holds the same list, for direct
 * `lab_sections` writes and for `update_class_section_time_zone`.
 *
 * Postgres knows names the client cannot use: `Factory` and the `posix/` copies of every zone are
 * in `pg_timezone_names`, and `TZDate` turns each into NaN, which used to take down the whole
 * calendar feed. So the list is curated, and every entry is checked to work in `TZDate`
 * and `Intl` (tests/unit/section-time-zone-allowlist.test.tsx) and to exist in Postgres
 * (tests/sql/section-time-zones.sql, which also checks the database accepts nothing else).
 *
 * To add a zone: add it to sectionTimeZones.json and to the array in a new migration that
 * replaces `sections_validate_time_zone`; the Jest test fails until the two match.
 */
export const SECTION_TIME_ZONES: readonly string[] = SECTION_TIME_ZONE_LIST;

const allowed = new Set(SECTION_TIME_ZONES);

export function isSectionTimeZone(timeZone: string | null | undefined): timeZone is string {
  return !!timeZone && allowed.has(timeZone);
}
