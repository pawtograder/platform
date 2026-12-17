import { NextRequest, NextResponse } from "next/server";
import {
  buildFallbackManualSignOutUrl,
  buildPostCoderSignOutRedirectUrl,
  getSsoSignOutConfig,
  isDisallowedFetchContext,
  matchesConfiguredCoderHost,
  revokeCoderSession
} from "@/lib/ssoSignOut";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache"
};

function isHttpsRequest(request: NextRequest): boolean {
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwarded === "https") return true;
  if (forwarded === "http") return false;
  return request.nextUrl.protocol === "https:";
}

function buildCookieDeleteHeader(name: string, options: { httpOnly: boolean; secure: boolean }): string {
  const parts = [`${name}=`, "Path=/", "Max-Age=0", "Expires=Thu, 01 Jan 1970 00:00:00 GMT", "SameSite=Lax"];
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Same-origin Coder sign-out endpoint, mounted at `<coderHost>/pawtograder-signout`
 * by `charts/pawtograder/templates/coder-signout-ingress.yaml`.
 *
 * Because Coder v2.37 enforces CSRF on `POST /api/v2/users/logout` for cookie-auth
 * requests and has no admin API to revoke OIDC browser sessions, routing this single
 * exact path on Coder's host to Pawtograder Web lets us:
 *   1. Read the browser's `coder_session_token` cookie on Coder's origin.
 *   2. Revoke the session server-side in Coder via `POST /api/v2/users/logout`
 *      with the `Coder-Session-Token` header.
 *   3. Clear Coder's host-only cookies via `Set-Cookie` (never `Clear-Site-Data: "cookies"`,
 *      which clears cookies across the entire registrable domain and would wipe sibling
 *      subdomains such as Forgejo or another environment on the same parent domain).
 *   4. Redirect cleanly to Forgejo sign-out (if configured) or Pawtograder `/sign-in`.
 */
export async function GET(request: NextRequest) {
  if (isDisallowedFetchContext(request.headers)) {
    return new NextResponse("Forbidden", { status: 403, headers: NO_STORE_HEADERS });
  }

  const config = getSsoSignOutConfig();
  const returnTo = request.nextUrl.searchParams.get("return_to");
  const https = isHttpsRequest(request);
  const protocol = https ? "https:" : "http:";
  const effectiveHost = request.headers.get("x-forwarded-host") ?? request.headers.get("host");

  if (!matchesConfiguredCoderHost(effectiveHost, protocol, config)) {
    const safeFallback = buildFallbackManualSignOutUrl(returnTo, config);
    const redirectTarget = /^https?:\/\//.test(safeFallback) ? safeFallback : new URL(safeFallback, request.url);
    return NextResponse.redirect(redirectTarget, { status: 302, headers: NO_STORE_HEADERS });
  }

  const tokens = new Set<string>();
  const hostPrefixed = request.cookies.get("__Host-coder_session_token")?.value?.trim();
  const standard = request.cookies.get("coder_session_token")?.value?.trim();
  if (hostPrefixed) tokens.add(hostPrefixed);
  if (standard) tokens.add(standard);

  let coderRevocationFailed = false;
  if (tokens.size > 0) {
    if (!config.coderInternalUrl) {
      coderRevocationFailed = true;
    } else {
      const results = await Promise.all(
        [...tokens].map((token) => revokeCoderSession(token, config.coderInternalUrl!))
      );
      coderRevocationFailed = results.some((ok) => !ok);
    }
  }

  const nextUrl = buildPostCoderSignOutRedirectUrl(config, returnTo, { coderRevocationFailed });
  const redirectTarget = /^https?:\/\//.test(nextUrl) ? nextUrl : new URL(nextUrl, request.url);

  const response = NextResponse.redirect(redirectTarget, {
    status: 302,
    headers: NO_STORE_HEADERS
  });

  response.headers.append(
    "Set-Cookie",
    buildCookieDeleteHeader("coder_session_token", { httpOnly: true, secure: https })
  );
  if (https) {
    response.headers.append(
      "Set-Cookie",
      buildCookieDeleteHeader("__Host-coder_session_token", { httpOnly: true, secure: true })
    );
  }
  response.headers.append("Set-Cookie", buildCookieDeleteHeader("csrf_token", { httpOnly: false, secure: https }));
  response.headers.append(
    "Set-Cookie",
    buildCookieDeleteHeader("coder_oauth2_nonce", { httpOnly: true, secure: https })
  );
  response.headers.append(
    "Set-Cookie",
    buildCookieDeleteHeader("coder_oauth2_state", { httpOnly: true, secure: https })
  );

  return response;
}
