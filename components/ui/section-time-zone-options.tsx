"use client";

import { SECTION_TIME_ZONE_OPTIONS, isSectionTimeZone } from "@/lib/sectionTimeZones";

/**
 * The `<option>`s for a section's time zone `<select>` (#986). The empty value means "use the
 * course time zone" and is stored as NULL. The others are exactly SECTION_TIME_ZONE_OPTIONS, the
 * list the database accepts, each shown as its label and IANA name. A stored zone outside that list (only possible from before the list existed)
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
      {SECTION_TIME_ZONE_OPTIONS.map(({ zone, label }) => (
        <option key={zone} value={zone}>
          {label} ({zone})
        </option>
      ))}
    </>
  );
}
