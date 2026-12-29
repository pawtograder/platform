/**
 * @jest-environment node
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import {
  buildPostCoderSignOutRedirectUrl,
  buildSignOutRedirectUrl,
  getSsoSignOutConfig,
  isDisallowedFetchContext,
  matchesConfiguredCoderHost,
  resolveReturnSignInUrl
} from "@/lib/ssoSignOut";

const mockRedirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT ${url}`);
});
const mockHeaders = jest.fn(async () => new Headers());
const mockSignOut = jest.fn(async () => ({ error: null }));

jest.mock("next/navigation", () => ({ redirect: (url: string) => mockRedirect(url) }));
jest.mock("next/headers", () => ({ headers: () => mockHeaders() }));
jest.mock("@/utils/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      signOut: mockSignOut
    }
  })
}));

import { signOutAction } from "@/app/actions";
import { GET as coderSignOutGet } from "@/app/pawtograder-signout/route";
import { buildCsp } from "@/utils/csp";

const savedEnv = { ...process.env };

function clearSsoEnv() {
  for (const key of [
    "SSO_FORGEJO_URL",
    "SSO_FORGEJO_SIGNOUT_URL",
    "FORGEJO_URL",
    "SSO_CODER_URL",
    "CODER_URL",
    "SSO_CODER_SIGNOUT_URL",
    "SSO_CODER_INTERNAL_URL",
    "SSO_ALLOWED_RETURN_ORIGINS",
    "OAUTH_FIRST_PARTY_REDIRECT_URIS",
    "VERCEL_PROJECT_PRODUCTION_URL",
    "NEXT_PUBLIC_PAWTOGRADER_WEB_URL",
    "NEXT_PUBLIC_CHANNEL_HOST_SUFFIX"
  ]) {
    delete process.env[key];
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  clearSsoEnv();
  mockHeaders.mockResolvedValue(new Headers());
  mockSignOut.mockResolvedValue({ error: null });
});

afterAll(() => {
  process.env = { ...savedEnv };
});

describe("getSsoSignOutConfig & redirect planning", () => {
  it("degrades to plain /sign-in when no SSO apps are configured", () => {
    const config = getSsoSignOutConfig({ NEXT_PUBLIC_PAWTOGRADER_WEB_URL: "https://app.pawtograder.net" });
    expect(config.forgejoUrl).toBeNull();
    expect(config.coderUrl).toBeNull();
    expect(config.coderSignOutUrl).toBeNull();
    expect(buildSignOutRedirectUrl(config)).toBe("/sign-in");
  });

  it("requires explicit SSO_FORGEJO_URL before redirecting to Forgejo; external callbacks get manual sign-out hints", () => {
    const config = getSsoSignOutConfig({
      NEXT_PUBLIC_PAWTOGRADER_WEB_URL: "https://staging.pawtograder.net",
      OAUTH_FIRST_PARTY_REDIRECT_URIS:
        "https://code.school.edu/git/user/oauth2/pawtograder/callback,https://coder.staging.pawtograder.net/api/v2/users/oidc/callback"
    });
    expect(config.forgejoUrl).toBe("https://code.school.edu/git");
    expect(config.forgejoSignOutUrl).toBeNull();
    expect(config.coderUrl).toBe("https://coder.staging.pawtograder.net");
    expect(config.coderSignOutUrl).toBeNull();

    // Neither app has explicit chart-managed sign-out wiring: do NOT strand the browser on Forgejo or Coder.
    const target = buildSignOutRedirectUrl(config);
    expect(target).toBe("/sign-in?sso_coder_signout=1&sso_forgejo_signout=1");

    // Once SSO_FORGEJO_URL is set (chart-managed Forgejo with header.tmpl), chain through Forgejo (preserving subpath).
    const withForgejoSignOut = getSsoSignOutConfig({
      NEXT_PUBLIC_PAWTOGRADER_WEB_URL: "https://staging.pawtograder.net",
      SSO_FORGEJO_URL: "https://code.school.edu/git",
      OAUTH_FIRST_PARTY_REDIRECT_URIS:
        "https://code.school.edu/git/user/oauth2/pawtograder/callback,https://coder.staging.pawtograder.net/api/v2/users/oidc/callback"
    });
    expect(buildSignOutRedirectUrl(withForgejoSignOut)).toBe(
      "https://code.school.edu/git/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in?sso_coder_signout=1")
    );
  });

  it("chains Coder -> Forgejo -> /sign-in when both apps and the Coder sign-out Ingress are configured", () => {
    const config = getSsoSignOutConfig({
      NEXT_PUBLIC_PAWTOGRADER_WEB_URL: "https://staging.pawtograder.net",
      SSO_FORGEJO_URL: "https://git.staging.pawtograder.net",
      SSO_CODER_URL: "https://coder.staging.pawtograder.net",
      SSO_CODER_SIGNOUT_URL: "https://coder.staging.pawtograder.net/pawtograder-signout",
      SSO_CODER_INTERNAL_URL: "http://coder.pawtograder-staging.svc.cluster.local",
      SSO_ALLOWED_RETURN_ORIGINS: "https://staging.pawtograder.net,https://canary.staging.pawtograder.net"
    });

    const firstHop = buildSignOutRedirectUrl(config, "https://canary.staging.pawtograder.net");
    expect(firstHop).toBe(
      "https://coder.staging.pawtograder.net/pawtograder-signout?return_to=" +
        encodeURIComponent("https://canary.staging.pawtograder.net/sign-in")
    );

    const secondHop = buildPostCoderSignOutRedirectUrl(config, "https://canary.staging.pawtograder.net/sign-in");
    expect(secondHop).toBe(
      "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://canary.staging.pawtograder.net/sign-in")
    );
  });

  it("surfaces manual sign-out hints when SSO URLs are configured but no trusted return origin is available", () => {
    const config = getSsoSignOutConfig({
      SSO_FORGEJO_URL: "https://git.staging.pawtograder.net",
      SSO_CODER_URL: "https://coder.staging.pawtograder.net",
      SSO_CODER_SIGNOUT_URL: "https://coder.staging.pawtograder.net/pawtograder-signout"
    });
    expect(buildSignOutRedirectUrl(config, "https://untrusted.example")).toBe(
      "/sign-in?sso_coder_signout=1&sso_forgejo_signout=1"
    );
  });

  it("rejects untrusted return_to URLs and non-/sign-in paths", () => {
    const config = getSsoSignOutConfig({
      NEXT_PUBLIC_PAWTOGRADER_WEB_URL: "https://staging.pawtograder.net",
      SSO_ALLOWED_RETURN_ORIGINS: "https://staging.pawtograder.net"
    });

    for (const bad of [
      "https://evil.example/sign-in",
      "javascript:alert(1)",
      "//evil.example/sign-in",
      "https://staging.pawtograder.net/course/1",
      "https://staging.pawtograder.net/sign-in/../course"
    ]) {
      expect(resolveReturnSignInUrl(bad, config)).toBe("https://staging.pawtograder.net/sign-in");
    }

    // Strips arbitrary query params and fragments from an otherwise valid origin.
    expect(
      resolveReturnSignInUrl("https://staging.pawtograder.net/sign-in?redirect=https://evil.example#hash", config)
    ).toBe("https://staging.pawtograder.net/sign-in");
  });

  it("matches configured Coder host strictly and blocks subresource Fetch Metadata", () => {
    const config = getSsoSignOutConfig({
      SSO_CODER_SIGNOUT_URL: "https://coder.staging.pawtograder.net/pawtograder-signout"
    });
    expect(config.coderUrl).toBe("https://coder.staging.pawtograder.net");
    expect(config.coderInternalUrl).toBe("https://coder.staging.pawtograder.net");
    expect(matchesConfiguredCoderHost("coder.staging.pawtograder.net", "https:", config)).toBe(true);
    expect(matchesConfiguredCoderHost("coder.staging.pawtograder.net:443", "https:", config)).toBe(true);
    expect(matchesConfiguredCoderHost("staging.pawtograder.net", "https:", config)).toBe(false);

    expect(isDisallowedFetchContext(new Headers({ "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }))).toBe(
      false
    );
    expect(isDisallowedFetchContext(new Headers({ "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }))).toBe(
      true
    );
    expect(isDisallowedFetchContext(new Headers({ "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }))).toBe(
      true
    );
    expect(isDisallowedFetchContext(new Headers())).toBe(false);
  });
});

describe("signOutAction", () => {
  it("signs out of Supabase and redirects to /sign-in when SSO is unconfigured", async () => {
    process.env.NEXT_PUBLIC_PAWTOGRADER_WEB_URL = "https://app.pawtograder.net";
    await expect(signOutAction()).rejects.toThrow("NEXT_REDIRECT /sign-in");
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockRedirect).toHaveBeenCalledWith("/sign-in");
  });

  it("redirects through Coder sign-out when staging SSO is configured and preserves canary channel origin", async () => {
    process.env.NEXT_PUBLIC_PAWTOGRADER_WEB_URL = "https://staging.pawtograder.net";
    process.env.SSO_FORGEJO_URL = "https://git.staging.pawtograder.net";
    process.env.SSO_CODER_URL = "https://coder.staging.pawtograder.net";
    process.env.SSO_CODER_SIGNOUT_URL = "https://coder.staging.pawtograder.net/pawtograder-signout";
    process.env.SSO_ALLOWED_RETURN_ORIGINS = "https://staging.pawtograder.net,https://canary.staging.pawtograder.net";
    mockHeaders.mockResolvedValue(
      new Headers({
        "x-forwarded-proto": "https",
        "x-forwarded-host": "canary.staging.pawtograder.net"
      })
    );

    await expect(signOutAction()).rejects.toThrow("NEXT_REDIRECT");
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockRedirect).toHaveBeenCalledWith(
      "https://coder.staging.pawtograder.net/pawtograder-signout?return_to=" +
        encodeURIComponent("https://canary.staging.pawtograder.net/sign-in")
    );
  });

  it("stops on /sign-out with an error instead of running SSO redirects when Supabase sign-out fails", async () => {
    process.env.NEXT_PUBLIC_PAWTOGRADER_WEB_URL = "https://staging.pawtograder.net";
    process.env.SSO_FORGEJO_URL = "https://git.staging.pawtograder.net";
    process.env.SSO_CODER_URL = "https://coder.staging.pawtograder.net";
    process.env.SSO_CODER_SIGNOUT_URL = "https://coder.staging.pawtograder.net/pawtograder-signout";
    mockSignOut.mockResolvedValueOnce({ error: { message: "Auth backend 500" } as never });

    await expect(signOutAction()).rejects.toThrow("NEXT_REDIRECT /sign-out?error=");
    expect(mockRedirect.mock.calls[0]?.[0]).toMatch(
      /^\/sign-out\?error=Could%20not%20complete%20sign-out\.%20Please%20try%20again\./
    );
  });

  it("ignores untrusted forwarded host headers and falls back to primaryWebUrl", async () => {
    process.env.NEXT_PUBLIC_PAWTOGRADER_WEB_URL = "https://staging.pawtograder.net";
    process.env.SSO_FORGEJO_URL = "https://git.staging.pawtograder.net";
    mockHeaders.mockResolvedValue(
      new Headers({
        "x-forwarded-proto": "https",
        "x-forwarded-host": "evil.example"
      })
    );

    await expect(signOutAction()).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRedirect).toHaveBeenCalledWith(
      "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in")
    );
  });
});

describe("GET /pawtograder-signout (Coder-host sign-out handler)", () => {
  let coderStub: Server;
  let coderPort: number;
  let logoutCalls: { method?: string; url?: string; token?: string | string[] }[] = [];
  let coderStatus = 200;

  beforeAll(async () => {
    coderStub = createServer((req, res) => {
      logoutCalls.push({
        method: req.method,
        url: req.url,
        token: req.headers["coder-session-token"]
      });
      res.writeHead(coderStatus);
      res.end();
    });
    await new Promise<void>((resolve) => coderStub.listen(0, "127.0.0.1", resolve));
    coderPort = (coderStub.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => coderStub.close(() => resolve()));
  });

  beforeEach(() => {
    logoutCalls = [];
    coderStatus = 200;
    process.env.NEXT_PUBLIC_PAWTOGRADER_WEB_URL = "https://staging.pawtograder.net";
    process.env.SSO_FORGEJO_URL = "https://git.staging.pawtograder.net";
    process.env.SSO_CODER_URL = "https://coder.staging.pawtograder.net";
    process.env.SSO_CODER_SIGNOUT_URL = "https://coder.staging.pawtograder.net/pawtograder-signout";
    process.env.SSO_CODER_INTERNAL_URL = `http://127.0.0.1:${coderPort}`;
    process.env.SSO_ALLOWED_RETURN_ORIGINS = "https://staging.pawtograder.net,https://canary.staging.pawtograder.net";
  });

  it("revokes Coder session server-side, clears Coder cookies, and chains to Forgejo sign-out", async () => {
    const req = new NextRequest(
      "https://coder.staging.pawtograder.net/pawtograder-signout?return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in"),
      {
        headers: {
          host: "coder.staging.pawtograder.net",
          "x-forwarded-proto": "https",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          cookie: "coder_session_token=sess-abc123; csrf_token=csrf-xyz"
        }
      }
    );

    const res = await coderSignOutGet(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in")
    );
    expect(res.headers.get("clear-site-data")).toBeNull();
    expect(res.headers.get("cache-control")).toContain("no-store");

    const setCookies = res.headers.getSetCookie();
    expect(setCookies.every((c) => !/;\s*Domain=/i.test(c))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("coder_session_token=;") && c.includes("Max-Age=0"))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("__Host-coder_session_token=;") && c.includes("Max-Age=0"))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("csrf_token=;") && c.includes("Max-Age=0"))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("coder_oauth2_state=;") && c.includes("Max-Age=0"))).toBe(true);

    expect(logoutCalls).toEqual([{ method: "POST", url: "/api/v2/users/logout", token: "sess-abc123" }]);
  });

  it("returns directly to /sign-in when Forgejo is not configured", async () => {
    delete process.env.SSO_FORGEJO_URL;
    const req = new NextRequest(
      "https://coder.staging.pawtograder.net/pawtograder-signout?return_to=" +
        encodeURIComponent("https://canary.staging.pawtograder.net/sign-in"),
      {
        headers: {
          host: "coder.staging.pawtograder.net",
          "x-forwarded-proto": "https",
          cookie: "coder_session_token=sess-999"
        }
      }
    );

    const res = await coderSignOutGet(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://canary.staging.pawtograder.net/sign-in");
    expect(logoutCalls).toHaveLength(1);
  });

  it("blocks embedded subresource requests (logout CSRF via img/iframe) with 403", async () => {
    const req = new NextRequest("https://coder.staging.pawtograder.net/pawtograder-signout", {
      headers: {
        host: "coder.staging.pawtograder.net",
        "x-forwarded-proto": "https",
        "sec-fetch-mode": "no-cors",
        "sec-fetch-dest": "image",
        cookie: "coder_session_token=sess-victim"
      }
    });

    const res = await coderSignOutGet(req);
    expect(res.status).toBe(403);
    expect(logoutCalls).toHaveLength(0);
    expect(res.headers.get("clear-site-data")).toBeNull();
  });

  it("does not clear cookies or call Coder when hit on Pawtograder's own web host, and preserves manual hints", async () => {
    const req = new NextRequest("https://staging.pawtograder.net/pawtograder-signout?return_to=https://evil.example", {
      headers: {
        host: "staging.pawtograder.net",
        "x-forwarded-proto": "https",
        cookie: "coder_session_token=not-a-coder-host"
      }
    });

    const res = await coderSignOutGet(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://staging.pawtograder.net/sign-in?sso_coder_signout=1&sso_forgejo_signout=1"
    );
    expect(logoutCalls).toHaveLength(0);
    expect(res.headers.get("clear-site-data")).toBeNull();
  });

  it("treats unexpected 3xx redirects from Coder as failed revocation instead of following them", async () => {
    coderStatus = 302;
    const req = new NextRequest(
      "https://coder.staging.pawtograder.net/pawtograder-signout?return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in"),
      {
        headers: {
          host: "coder.staging.pawtograder.net",
          "x-forwarded-proto": "https",
          cookie: "coder_session_token=sess-redir"
        }
      }
    );

    const res = await coderSignOutGet(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in?sso_coder_revoke_failed=1")
    );
    expect(logoutCalls).toHaveLength(1);
  });

  it("still clears cookies, chains to Forgejo, and flags sso_coder_revoke_failed=1 when Coder returns 500", async () => {
    coderStatus = 500;
    const req = new NextRequest(
      "https://coder.staging.pawtograder.net/pawtograder-signout?return_to=https://evil.example/steal",
      {
        headers: {
          host: "coder.staging.pawtograder.net",
          "x-forwarded-proto": "https",
          cookie: "coder_session_token=sess-err"
        }
      }
    );

    const res = await coderSignOutGet(req);
    expect(res.status).toBe(302);
    // Open redirect rejected; falls back to trusted primaryWebUrl/sign-in with sso_coder_revoke_failed=1.
    expect(res.headers.get("location")).toBe(
      "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in?sso_coder_revoke_failed=1")
    );
    expect(res.headers.get("clear-site-data")).toBeNull();
    expect(
      res.headers.getSetCookie().some((c) => c.startsWith("coder_session_token=;") && c.includes("Max-Age=0"))
    ).toBe(true);
    expect(logoutCalls).toHaveLength(1);
  });
});

describe("CSP form-action allowlist for SSO sign-out", () => {
  it("keeps form-action 'self' when SSO sign-out URLs are unconfigured", () => {
    const csp = buildCsp("test-nonce");
    expect(csp).toContain("form-action 'self';");
  });

  it("allows configured Coder and Forgejo sign-out origins in form-action for pre-hydration form POST redirects", () => {
    process.env.SSO_CODER_SIGNOUT_URL = "https://coder.staging.pawtograder.net/pawtograder-signout";
    process.env.SSO_FORGEJO_URL = "https://git.staging.pawtograder.net";
    const csp = buildCsp("test-nonce");
    expect(csp).toContain(
      "form-action 'self' https://coder.staging.pawtograder.net https://git.staging.pawtograder.net;"
    );
  });
});
