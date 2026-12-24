export function getTimeZoneAbbr(tz: string): string {
  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en", {
      timeZone: tz,
      timeZoneName: "short"
    });
    const parts = formatter.formatToParts(now);
    return parts.find((part) => part.type === "timeZoneName")?.value || tz;
  } catch {
    return tz;
  }
}

/**
 * A short label for the time zone a section meets in, or null when that is the course's own zone.
 * Section times are shown without a zone, which reads correctly only while every section meets
 * where the course does. For an Oakland lab in a Boston course this returns "PT", so the lab's
 * "2:00 PM - 3:40 PM" can be followed by "PT". The generic name ("PT", not "PST" or "PDT") fits a
 * weekly time that spans a DST change.
 */
export function sectionTimeZoneLabel(
  sectionTimeZone: string | null | undefined,
  courseTimeZone: string | null | undefined
): string | null {
  if (!sectionTimeZone || sectionTimeZone === courseTimeZone) {
    return null;
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: sectionTimeZone,
      timeZoneName: "shortGeneric"
    }).formatToParts(new Date());
    return parts.find((part) => part.type === "timeZoneName")?.value || sectionTimeZone;
  } catch {
    return sectionTimeZone;
  }
}
