"use client";

import { SECTION_TIME_ZONES, isSectionTimeZone } from "@/lib/sectionTimeZones";

/**
 * The `<option>`s for a section's time zone `<select>` (#986). The empty value means "use the
 * course time zone" and is stored as NULL. The others are exactly SECTION_TIME_ZONES, the list the
 * database accepts. A stored zone outside that list (only possible from before the list existed)
 * is shown as selected but disabled, so the dialog does not silently show a different zone, and
 * saving requires picking one that is allowed.
 */
export function SectionTimeZoneOptions({
  courseTimeZone,
  currentValue
}: {
  courseTimeZone: string;
  currentValue?: string | null;
}) {
  return (
    <>
      <option value="">Course time zone ({courseTimeZone})</option>
      {currentValue && !isSectionTimeZone(currentValue) && (
        <option value={currentValue} disabled>
          {currentValue} (not supported)
        </option>
      )}
      {SECTION_TIME_ZONES.map((tz) => (
        <option key={tz} value={tz}>
          {tz}
        </option>
      ))}
    </>
  );
}
