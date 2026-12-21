/**
 * Coordinated SSO sign-out helpers for Pawtograder + Forgejo + Coder.
 *
 * Pure and dependency-free so unit tests can exercise every deployment shape
 * (GitHub-only, Forgejo-only, Coder-only, Forgejo+Coder on Kubernetes with
 * the /pawtograder-signout Ingress, and Docker/external Coder without it).
 */

export const FORGEJO_SIGNOUT_QUERY_PARAM = "pawtograder_signout";
export const SSO_RETURN_TO_QUERY_PARAM = "return_to";
export const CODER_MANUAL_SIGNOUT_QUERY_PARAM = "sso_coder_signout";
export const CODER_REVOCATION_FAILED_QUERY_PARAM = "sso_coder_revoke_failed";
export const FORGEJO_MANUAL_SIGNOUT_QUERY_PARAM = "sso_forgejo_signout";
export const CODER_SIGNOUT_PATH = "/pawtograder-signout";

const FORGEJO_CALLBACK_RE = /\/user\/oauth2\/[^/]+\/callback$/;
const CODER_CALLBACK_SUFFIX = "/api/v2/users/oidc/callback";
const CODER_LOGOUT_TIMEOUT_MS = 4_000;

export type SsoSignOutConfig = {
  /** Public base URL of Forgejo (may include a subpath), or null if not configured. */
  forgejoUrl: string | null;
  /**
   * Base URL of a chart-managed Forgejo instance that carries Pawtograder's
   * coordinated sign-out `header.tmpl` (set via `SSO_FORGEJO_URL` or
   * `SSO_FORGEJO_SIGNOUT_URL`). Only when this is set will Pawtograder redirect
   * the browser to Forgejo for automatic sign-out; an external Forgejo known
   * only from `FORGEJO_URL` or `OAUTH_FIRST_PARTY_REDIRECT_URIS` gets a manual
   * sign-out notice instead of stranding the user on Forgejo's homepage.
   */
  forgejoSignOutUrl: string | null;
  /** Public base URL of Coder, or null if not configured. */
  coderUrl: string | null;
  /**
   * Public URL of the Coder-host sign-out endpoint routed to Pawtograder Web
   * (e.g. `https://coder.staging.pawtograder.net/pawtograder-signout`), or null
   * when no Ingress/proxy mounts `/pawtograder-signout` on the Coder host.
   */
  coderSignOutUrl: string | null;
  /**
   * Base URL that Pawtograder Web calls server-side to revoke a Coder session
   * (`POST /api/v2/users/logout`). Prefers in-cluster `SSO_CODER_INTERNAL_URL`,
   * falling back to `coderUrl`.
   */
  coderInternalUrl: string | null;
  /** Primary Pawtograder web base URL (no trailing slash), or null if unset. */
  primaryWebUrl: string | null;
  /** Exact allowed origins (`protocol://host`) for post-sign-out redirects. */
  allowedReturnOrigins: string[];
};

type EnvLike = Record<string, string | undefined>;

function normalizeHttpUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    // Strip query/hash and trailing slash while preserving any base path (e.g. /git).
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}

function normalizeOrigin(raw: string | undefined | null): string | null {
  const url = normalizeHttpUrl(raw);
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

function parseFirstPartyCallbacks(raw: string | undefined): { forgejoUrl: string | null; coderUrl: string | null } {
  let forgejoUrl: string | null = null;
  let coderUrl: string | null = null;
  if (!raw) return { forgejoUrl, coderUrl };

  for (const entry of raw.split(",")) {
    const normalized = normalizeHttpUrl(entry);
    if (!normalized) continue;
    try {
      const parsed = new URL(normalized);
      if (!forgejoUrl && FORGEJO_CALLBACK_RE.test(parsed.pathname)) {
        const basePath = parsed.pathname.replace(FORGEJO_CALLBACK_RE, "").replace(/\/+$/, "");
        forgejoUrl = `${parsed.origin}${basePath}`;
      } else if (!coderUrl && parsed.pathname.endsWith(CODER_CALLBACK_SUFFIX)) {
        const basePath = parsed.pathname.slice(0, -CODER_CALLBACK_SUFFIX.length).replace(/\/+$/, "");
        coderUrl = `${parsed.origin}${basePath}`;
      }
    } catch {
      /* ignore malformed entry */
    }
  }
  return { forgejoUrl, coderUrl };
}

export function getSsoSignOutConfig(env: EnvLike = process.env): SsoSignOutConfig {
  const fromCallbacks = parseFirstPartyCallbacks(env.OAUTH_FIRST_PARTY_REDIRECT_URIS);

  const forgejoSignOutUrl = normalizeHttpUrl(env.SSO_FORGEJO_SIGNOUT_URL) ?? normalizeHttpUrl(env.SSO_FORGEJO_URL);
  const forgejoUrl = forgejoSignOutUrl ?? normalizeHttpUrl(env.FORGEJO_URL) ?? fromCallbacks.forgejoUrl;

  const coderSignOutUrl = normalizeHttpUrl(env.SSO_CODER_SIGNOUT_URL);
  const coderUrl =
    normalizeHttpUrl(env.SSO_CODER_URL) ??
    normalizeHttpUrl(env.CODER_URL) ??
    fromCallbacks.coderUrl ??
    normalizeOrigin(coderSignOutUrl);

  const coderInternalUrl = normalizeHttpUrl(env.SSO_CODER_INTERNAL_URL) ?? coderUrl;

  const primaryWebUrl = env.VERCEL_PROJECT_PRODUCTION_URL
    ? normalizeHttpUrl(`https://${env.VERCEL_PROJECT_PRODUCTION_URL}`)
    : normalizeHttpUrl(env.NEXT_PUBLIC_PAWTOGRADER_WEB_URL);

  const originSet = new Set<string>();
  if (primaryWebUrl) {
    const o = normalizeOrigin(primaryWebUrl);
    if (o) originSet.add(o);
  }
  if (env.SSO_ALLOWED_RETURN_ORIGINS) {
    for (const raw of env.SSO_ALLOWED_RETURN_ORIGINS.split(",")) {
      const o = normalizeOrigin(raw);
      if (o) originSet.add(o);
    }
  }
  if (env.NEXT_PUBLIC_CHANNEL_HOST_SUFFIX) {
    const suffixOrigin = normalizeOrigin(`https://${env.NEXT_PUBLIC_CHANNEL_HOST_SUFFIX.trim()}`);
    if (suffixOrigin) originSet.add(suffixOrigin);
  }

  return {
    forgejoUrl,
    forgejoSignOutUrl,
    coderUrl,
    coderSignOutUrl,
    coderInternalUrl,
    primaryWebUrl,
    allowedReturnOrigins: [...originSet]
  };
}

export function isAllowedReturnOrigin(origin: string | null | undefined, config: SsoSignOutConfig): boolean {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (config.allowedReturnOrigins.includes(normalized)) return true;
  // When no web URL env var is configured (e.g. local dev without NEXT_PUBLIC_PAWTOGRADER_WEB_URL),
  // permit loopback origins only.
  if (config.allowedReturnOrigins.length === 0 && isLoopbackOrigin(normalized)) return true;
  return false;
}

/**
 * Validates an optional `return_to` query parameter, allowing ONLY `/sign-in`
 * on an explicitly trusted Pawtograder web origin. Never returns an untrusted URL.
 */
export function resolveReturnSignInUrl(rawReturnTo: string | null | undefined, config: SsoSignOutConfig): string {
  const fallback = config.primaryWebUrl
    ? `${config.primaryWebUrl}/sign-in`
    : config.allowedReturnOrigins[0]
      ? `${config.allowedReturnOrigins[0]}/sign-in`
      : "/sign-in";

  if (!rawReturnTo) return fallback;
  try {
    const parsed = new URL(rawReturnTo);
    if (parsed.pathname !== "/sign-in") return fallback;
    if (!isAllowedReturnOrigin(parsed.origin, config)) return fallback;
    // Strip any arbitrary query params or fragments; only preserve the manual
    // sign-out hints for configured SSO apps.
    const clean = new URL("/sign-in", parsed.origin);
    if (parsed.searchParams.get(CODER_MANUAL_SIGNOUT_QUERY_PARAM) === "1" && config.coderUrl) {
      clean.searchParams.set(CODER_MANUAL_SIGNOUT_QUERY_PARAM, "1");
    }
    if (parsed.searchParams.get(CODER_REVOCATION_FAILED_QUERY_PARAM) === "1" && config.coderUrl) {
      clean.searchParams.set(CODER_REVOCATION_FAILED_QUERY_PARAM, "1");
    }
    if (parsed.searchParams.get(FORGEJO_MANUAL_SIGNOUT_QUERY_PARAM) === "1" && config.forgejoUrl) {
      clean.searchParams.set(FORGEJO_MANUAL_SIGNOUT_QUERY_PARAM, "1");
    }
    return clean.toString();
  } catch {
    return fallback;
  }
}

export function buildForgejoSignOutUrl(forgejoUrl: string, returnTo: string): string {
  const base = forgejoUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({
    [FORGEJO_SIGNOUT_QUERY_PARAM]: "1",
    [SSO_RETURN_TO_QUERY_PARAM]: returnTo
  });
  return `${base}/?${params.toString()}`;
}

export function buildCoderSignOutUrl(coderSignOutUrl: string, returnTo: string): string {
  const url = new URL(coderSignOutUrl);
  url.searchParams.set(SSO_RETURN_TO_QUERY_PARAM, returnTo);
  return url.toString();
}

/**
 * Computes the first redirect target after Pawtograder signs out of Supabase.
 *
 * Order:
 *   1. Coder `/pawtograder-signout` (when `coderSignOutUrl` is configured by the chart)
 *      -> revokes Coder session server-side, clears Coder cookies, then chains to Forgejo
 *      (if configured) or back to Pawtograder `/sign-in`.
 *   2. Forgejo `/?pawtograder_signout=1&return_to=...` (when Forgejo is configured)
 *      -> `header.tmpl` runs same-origin `POST /user/logout` with Forgejo's CSRF token,
 *      then returns to Pawtograder `/sign-in`.
 *   3. Pawtograder `/sign-in` directly (non-SSO / GitHub-only deployments).
 */
export function buildSignOutRedirectUrl(config: SsoSignOutConfig, currentOrigin?: string | null): string {
  const chosenOrigin =
    currentOrigin && isAllowedReturnOrigin(currentOrigin, config)
      ? normalizeOrigin(currentOrigin)
      : (normalizeOrigin(config.primaryWebUrl) ?? config.allowedReturnOrigins[0] ?? null);

  const canAutoCoder = Boolean(config.coderSignOutUrl && chosenOrigin);
  const canAutoForgejo = Boolean(config.forgejoSignOutUrl && chosenOrigin);
  const manualCoderHint = Boolean(config.coderUrl && !canAutoCoder);
  const manualForgejoHint = Boolean(config.forgejoUrl && !canAutoForgejo);

  const params = new URLSearchParams();
  if (manualCoderHint) params.set(CODER_MANUAL_SIGNOUT_QUERY_PARAM, "1");
  if (manualForgejoHint) params.set(FORGEJO_MANUAL_SIGNOUT_QUERY_PARAM, "1");
  const query = params.toString();
  const finalSignInPath = query ? `/sign-in?${query}` : "/sign-in";
  const finalSignInUrl = chosenOrigin ? `${chosenOrigin}${finalSignInPath}` : finalSignInPath;

  if (canAutoCoder && config.coderSignOutUrl) {
    // Coder's /pawtograder-signout handler handles Coder sign-out and chains to Forgejo if configured.
    return buildCoderSignOutUrl(config.coderSignOutUrl, finalSignInUrl);
  }

  if (canAutoForgejo && config.forgejoSignOutUrl) {
    return buildForgejoSignOutUrl(config.forgejoSignOutUrl, finalSignInUrl);
  }

  return finalSignInPath;
}

function appendQueryParam(url: string, key: string, value: string): string {
  if (/^https?:\/\//.test(url)) {
    const parsed = new URL(url);
    parsed.searchParams.set(key, value);
    return parsed.toString();
  }
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

/**
 * Fallback `/sign-in` URL used when `/pawtograder-signout` cannot run on the
 * expected Coder host (e.g. direct hit on web host or reverse proxy host mismatch).
 * Adds manual sign-out notices for configured connected apps so users are warned.
 */
export function buildFallbackManualSignOutUrl(
  rawReturnTo: string | null | undefined,
  config: SsoSignOutConfig
): string {
  let target = resolveReturnSignInUrl(rawReturnTo, config);
  if (config.coderUrl) {
    target = appendQueryParam(target, CODER_MANUAL_SIGNOUT_QUERY_PARAM, "1");
  }
  if (config.forgejoUrl) {
    target = appendQueryParam(target, FORGEJO_MANUAL_SIGNOUT_QUERY_PARAM, "1");
  }
  return target;
}

/**
 * Computes the redirect target after `/pawtograder-signout` on the Coder host
 * has revoked Coder's session and cleared Coder's cookies.
 */
export function buildPostCoderSignOutRedirectUrl(
  config: SsoSignOutConfig,
  rawReturnTo: string | null | undefined,
  options?: { coderRevocationFailed?: boolean }
): string {
  let safeReturnTo = resolveReturnSignInUrl(rawReturnTo, config);
  if (options?.coderRevocationFailed && config.coderUrl) {
    safeReturnTo = appendQueryParam(safeReturnTo, CODER_REVOCATION_FAILED_QUERY_PARAM, "1");
  }
  if (config.forgejoSignOutUrl && /^https?:\/\//.test(safeReturnTo)) {
    return buildForgejoSignOutUrl(config.forgejoSignOutUrl, safeReturnTo);
  }
  return safeReturnTo;
}

function normalizeHost(rawHost: string | null | undefined, protocol: string): string | null {
  if (!rawHost) return null;
  const first = rawHost.split(",")[0]?.trim().toLowerCase();
  if (!first) return null;
  try {
    const parsed = new URL(`${protocol}//${first}`);
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * True only when the incoming HTTP request was addressed to the configured Coder host.
 * Prevents `/pawtograder-signout` from clearing cookies or calling Coder if hit on
 * Pawtograder's own web hostname.
 */
export function matchesConfiguredCoderHost(
  rawHost: string | null | undefined,
  protocol: string,
  config: SsoSignOutConfig
): boolean {
  const targetUrl = config.coderSignOutUrl ?? config.coderUrl;
  if (!targetUrl) return false;
  try {
    const expected = new URL(targetUrl);
    const actualHost = normalizeHost(rawHost, protocol);
    return actualHost !== null && actualHost === expected.host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Rejects non-navigation browser subresource requests (e.g. `<img>`, `<iframe>`,
 * `fetch()`) via Fetch Metadata headers so an embedded tag on a same-site page
 * cannot silently trigger logout CSRF.
 */
export function isDisallowedFetchContext(headers: Pick<Headers, "get">): boolean {
  const mode = headers.get("sec-fetch-mode")?.trim().toLowerCase();
  if (mode && mode !== "navigate") return true;
  const dest = headers.get("sec-fetch-dest")?.trim().toLowerCase();
  if (dest && dest !== "document") return true;
  return false;
}

/**
 * Revokes a Coder session token server-side via `POST /api/v2/users/logout`.
 * Uses the `Coder-Session-Token` header so Coder's cookie CSRF middleware is
 * bypassed cleanly. Never throws and never logs the token.
 */
export async function revokeCoderSession(
  token: string,
  coderApiBase: string,
  fetchFn: typeof fetch = fetch
): Promise<boolean> {
  if (!token || !coderApiBase) return false;
  try {
    const res = await fetchFn(`${coderApiBase.replace(/\/+$/, "")}/api/v2/users/logout`, {
      method: "POST",
      headers: {
        "Coder-Session-Token": token
      },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(CODER_LOGOUT_TIMEOUT_MS)
    });
    await res.body?.cancel().catch(() => {});
    return res.ok || res.status === 401;
  } catch {
    return false;
  }
}

/**
 * Derives the current request origin from forwarded/host headers so multi-channel
 * deployments (e.g. canary.staging.pawtograder.net) return the user to the same
 * channel's `/sign-in` page.
 */
export function requestOriginFromHeaders(headers: Pick<Headers, "get">): string | null {
  const originHeader = headers.get("origin");
  if (originHeader) {
    const normalized = normalizeOrigin(originHeader);
    if (normalized) return normalized;
  }
  const host = headers.get("x-forwarded-host")?.split(",")[0]?.trim() || headers.get("host")?.trim();
  if (!host) return null;
  const protoRaw = headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const proto = protoRaw === "http" || protoRaw === "https" ? protoRaw : "https";
  return normalizeOrigin(`${proto}://${host}`);
}
