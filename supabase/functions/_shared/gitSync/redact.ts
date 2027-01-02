/**
 * Scrubs credentials out of git's stderr and argv before either is logged or embedded in an
 * error. This is the class of leak #1144 fixed.
 *
 * Git does not normally print the auth header, because `runGit()` never passes `GIT_TRACE*` or
 * `GIT_CURL_VERBOSE`. Redaction is the second line: a remote can echo a URL back, a helper can
 * print a header in a diagnostic, and a future git may log more than today's. So the patterns
 * cover the shapes a GitHub credential takes in text, and `redactSecrets` also removes the exact
 * strings the caller knows are secret (the job's token and its encoded header value).
 */

const REDACTED = "[REDACTED]";

/**
 * Pattern, replacement pairs, applied in order. Each one is linear in its input: a literal start,
 * then character classes that the next part of the pattern cannot also match.
 */
const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // An Authorization header, wherever it appears, through the end of the line.
  [/(authorization\s*:\s*)[^\r\n]*/gi, `$1${REDACTED}`],
  // "basic <base64>" or "bearer <token>" without the header name in front.
  [/\b(basic|bearer)(\s+)[A-Za-z0-9+/=._-]{8,}/gi, `$1$2${REDACTED}`],
  // The installation-token userinfo form, x-access-token:<token>.
  [/(x-access-token:)[^@\s]*/gi, `$1${REDACTED}`],
  // base64("x-access-token:") followed by the rest of the encoded credential.
  [/eC1hY2Nlc3MtdG9rZW46[A-Za-z0-9+/=]*/g, REDACTED],
  // GitHub token formats: installation (ghs_), personal (ghp_), OAuth (gho_), user-to-server
  // (ghu_), refresh (ghr_) and fine-grained personal tokens.
  [/\bgh[spour]_[A-Za-z0-9]{16,}/g, `gh*_${REDACTED}`],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, `github_pat_${REDACTED}`]
];

/**
 * Replaces the userinfo in every `scheme://user[:password]@host` with the redaction marker.
 *
 * A hand-written scan, not a regex. The obvious pattern (`[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@`) retries
 * the scheme from every start position, which is quadratic: 160 KB of `a.a.a.` took 14 s, and
 * stderr is capped at 1 MiB. Here the forward scan from each `://` stops at the first `@`, `/` or
 * whitespace, and the search for the next `://` resumes just after the current one. Resuming at the
 * stop position instead would miss a separator whose `:` the scan already passed, as in
 * `https://a.com|https://bob:pw@host`.
 *
 * Still linear: any `://` inside the scanned span would have stopped the scan at its `/`, so the
 * next separator starts at or after the stop position and forward scans never overlap. Each
 * character is read at most twice, once by a forward scan and once by `indexOf`. Any scheme is
 * covered, since the scheme does not matter for whether userinfo is a secret.
 */
function redactUrlUserinfo(text: string): string {
  let out = "";
  let copied = 0;
  let from = 0;
  while (true) {
    const sep = text.indexOf("://", from);
    if (sep < 0) break;
    const start = sep + 3;
    let i = start;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      // '@', '/', and the whitespace git output can contain.
      if (c === 0x40 || c === 0x2f || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) break;
      i++;
    }
    if (i < text.length && text.charCodeAt(i) === 0x40 && i > start) {
      out += text.slice(copied, start) + REDACTED;
      copied = i;
    }
    from = start;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/**
 * Returns `text` with every credential-shaped substring replaced. `knownSecrets` are removed
 * verbatim first, so a token that matches no pattern (a test token, a Forgejo password) is still
 * caught when the caller supplied it. Any non-empty secret is removed, however short: an operator
 * can configure a short Forgejo password, and garbled output is better than a leaked one.
 *
 * One pass over an alternation, longest first. A secret that contains another is therefore removed
 * whole, and a short secret can't match inside a marker written for an earlier one.
 */
export function redactSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  const secrets = [...new Set(knownSecrets)].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  if (secrets.length > 0) {
    const literal = secrets.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    out = out.replace(new RegExp(literal, "g"), REDACTED);
  }
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return redactUrlUserinfo(out);
}
