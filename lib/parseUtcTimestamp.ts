/**
 * Parses an ISO-8601 / Postgres timestamp string into a Date, treating timezone-naive timestamps
 * (such as legacy Postgres `timestamp without time zone` values stored as UTC wall time) as UTC
 * rather than local browser time. Also normalizes short Postgres offsets (`+00`, `+0000`).
 */
export function parseUtcTimestamp(ts: string): Date {
  const trimmed = ts.trim();
  const isoMatch = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(.*)$/.exec(trimmed);
  if (!isoMatch) {
    return new Date(trimmed);
  }
  const normalized = trimmed.replace(" ", "T");
  const tz = isoMatch[1];
  if (tz === "") {
    return new Date(`${normalized}Z`);
  }
  if (/^[+-]\d{2}$/.test(tz)) {
    return new Date(`${normalized}:00`);
  }
  if (/^[+-]\d{4}$/.test(tz)) {
    return new Date(`${normalized.slice(0, -2)}:${normalized.slice(-2)}`);
  }
  return new Date(normalized);
}
