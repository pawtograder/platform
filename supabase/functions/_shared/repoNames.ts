/**
 * GitHub repo-name helpers.
 *
 * GitHub repository names may only contain ASCII letters, digits, `.`, `-`, and
 * `_`; any other character (most commonly a space, from a student-chosen group
 * name like "Group 1" or "Team Awesome") is silently replaced by GitHub on
 * creation, which makes the name we store in `repositories.repository` diverge
 * from the actual repo — or fails creation outright. Always run any
 * user-influenced component (group names especially) through this before
 * building a repo name, at BOTH the DB-insert and the GitHub-create sites so
 * they agree.
 */
export function sanitizeRepoNameComponent(raw: string): string {
  const sanitized = raw
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-") // spaces & other illegal chars → hyphen
    .replace(/-{2,}/g, "-") // collapse runs
    .replace(/^[-_.]+|[-_.]+$/g, ""); // trim leading/trailing separators
  // An input made up entirely of illegal characters (e.g. "   " or "@#$") would
  // collapse to "", and GitHub rejects empty repo-name components. Fail loudly
  // here rather than letting an unusable name reach the DB/GitHub-create sites.
  if (!sanitized) {
    throw new Error(`sanitizeRepoNameComponent: input "${raw}" produced an empty repo-name component`);
  }
  return sanitized;
}

/**
 * `archived-<timestamp>-<name>`, cut to the 100 characters GitHub and Forgejo allow in a repo name. A name that has to
 * be cut ends in a hash of the whole original name, so two long names with the same beginning still differ when they
 * are archived in the same millisecond. `disambiguator` goes last, for a retry when the name is already taken.
 */
export function cappedArchivedName(name: string, now: Date, disambiguator?: string): string {
  const archived = `archived-${now.toISOString().replace(/[:.]/g, "-")}-${name}`;
  const tail = disambiguator ? `-${disambiguator}` : "";
  if (archived.length + tail.length <= 100) return archived + tail;
  const suffix = `-${fnv1a(name.toLowerCase())}${tail}`;
  return `${archived.slice(0, 100 - suffix.length)}${suffix}`;
}

/** 32-bit FNV-1a as 8 hex digits: a short, stable tag that tells cut names apart. Not for security. */
function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
