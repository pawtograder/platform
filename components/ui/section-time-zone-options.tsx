"use client";

import { useMemo } from "react";

/** North American zones first, since most courses with a second campus pick one of these. */
const COMMON_TIME_ZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
  "America/Toronto",
  "America/Vancouver",
  "Europe/London"
];

function allTimeZones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return COMMON_TIME_ZONES;
  }
}

/**
 * The `<option>`s for a section's time zone `<select>` (#986). The empty value means "use the
 * course time zone" and is stored as NULL. `currentValue` is always offered, so a zone set outside
 * this list (by SQL or a future SIS mapping) still shows as selected rather than silently
 * reverting to the first option.
 */
export function SectionTimeZoneOptions({
  courseTimeZone,
  currentValue
}: {
  courseTimeZone: string;
  currentValue?: string | null;
}) {
  const others = useMemo(() => {
    const common = new Set(COMMON_TIME_ZONES);
    const rest = allTimeZones().filter((tz) => !common.has(tz));
    if (currentValue && !common.has(currentValue) && !rest.includes(currentValue)) {
      rest.unshift(currentValue);
    }
    return rest;
  }, [currentValue]);

  return (
    <>
      <option value="">Course time zone ({courseTimeZone})</option>
      <optgroup label="Common">
        {COMMON_TIME_ZONES.map((tz) => (
          <option key={tz} value={tz}>
            {tz}
          </option>
        ))}
      </optgroup>
      <optgroup label="All time zones">
        {others.map((tz) => (
          <option key={tz} value={tz}>
            {tz}
          </option>
        ))}
      </optgroup>
    </>
  );
}
