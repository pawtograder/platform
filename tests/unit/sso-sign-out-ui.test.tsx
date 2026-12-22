import { readFileSync } from "fs";
import path from "path";
import vm from "vm";
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";

const mockSignOutAction = jest.fn();
jest.mock("@/app/actions", () => ({
  signOutAction: (...args: unknown[]) => mockSignOutAction(...args)
}));
jest.mock("react-dom", () => ({
  ...jest.requireActual("react-dom"),
  useFormStatus: () => ({ pending: false })
}));

import SignOutClient from "@/app/sign-out/SignOutClient";

describe("Sign-out UI entry points", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("SignOutClient auto-submits once on mount and renders a fallback Sign out form", () => {
    const requestSubmitSpy = jest.fn();
    Object.defineProperty(HTMLFormElement.prototype, "requestSubmit", {
      configurable: true,
      value: requestSubmitSpy
    });

    render(
      <ChakraProvider value={defaultSystem}>
        <SignOutClient />
      </ChakraProvider>
    );

    expect(screen.getByRole("heading", { name: /Signing out/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out" })).toHaveAttribute("type", "submit");
    expect(requestSubmitSpy).toHaveBeenCalledTimes(1);
  });

  it("SignOutClient does not auto-submit in a loop when rendered with a sign-out error", () => {
    const requestSubmitSpy = jest.fn();
    Object.defineProperty(HTMLFormElement.prototype, "requestSubmit", {
      configurable: true,
      value: requestSubmitSpy
    });

    render(
      <ChakraProvider value={defaultSystem}>
        <SignOutClient error="Could not complete sign-out. Please try again." />
      </ChakraProvider>
    );

    expect(screen.getByRole("heading", { name: /Sign-out could not be completed/i })).toBeInTheDocument();
    expect(screen.getByText(/Could not complete sign-out\. Please try again\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try signing out again" })).toHaveAttribute("type", "submit");
    expect(requestSubmitSpy).not.toHaveBeenCalled();
  });

  it("UserMenu and /course picker submit signOutAction via <form action={signOutAction}>", () => {
    const userMenuSrc = readFileSync(path.join(__dirname, "../../app/course/[course_id]/UserMenu.tsx"), "utf8");
    const coursePageSrc = readFileSync(path.join(__dirname, "../../app/course/page.tsx"), "utf8");

    expect(userMenuSrc).toContain("<form action={signOutAction}");
    expect(userMenuSrc).not.toContain("onClick={signOutAction}");
    expect(coursePageSrc).toContain("<form action={signOutAction}>");
    expect(coursePageSrc).not.toContain("onClick={signOutAction}");
  });
});

describe("Forgejo custom header.tmpl coordinated sign-out script", () => {
  const rawTemplate = readFileSync(
    path.join(__dirname, "../../charts/pawtograder/files/forgejo/header.tmpl"),
    "utf8"
  ).trim();
  const openTag = "<script>";
  const closeTag = "</script>";
  if (!rawTemplate.startsWith(openTag) || !rawTemplate.endsWith(closeTag)) {
    throw new Error("Expected charts/pawtograder/files/forgejo/header.tmpl to be wrapped in <script>...</script>");
  }
  const scriptBody = rawTemplate
    .slice(openTag.length, -closeTag.length)
    .trim()
    .replace(/\{\{AppSubUrl\}\}/g, "");

  function runHeaderScript(opts: {
    url: string;
    cookie?: string;
    csrfToken?: string;
    allowedOrigins?: string[];
    signInRedirect?: boolean;
    oauthLinks?: string[];
    flashText?: string;
    inIframe?: boolean;
    fetchMock?: jest.Mock;
  }) {
    const parsed = new URL(opts.url);
    const replaceMock = jest.fn();
    const fetchMock = opts.fetchMock ?? jest.fn().mockResolvedValue({ type: "opaqueredirect", status: 0, ok: false });
    const domReadyListeners: Array<() => void> = [];
    let cookieStore = opts.cookie ?? "";

    const doc = {
      get cookie() {
        return cookieStore;
      },
      set cookie(val: string) {
        cookieStore = val;
      },
      addEventListener: (event: string, fn: () => void) => {
        if (event === "DOMContentLoaded") domReadyListeners.push(fn);
      },
      querySelector: (selector: string) => {
        if (selector === 'meta[name="_csrf"]' && opts.csrfToken) {
          return { getAttribute: () => opts.csrfToken };
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (selector === 'a[href*="/user/oauth2/"]') {
          return (opts.oauthLinks ?? []).map((href) => ({ href }));
        }
        return [];
      },
      getElementById: (id: string) => {
        if (id === "flash-message" && opts.flashText) {
          return { textContent: opts.flashText };
        }
        return null;
      }
    };

    const win: Record<string, unknown> = {
      config: opts.csrfToken ? { csrfToken: opts.csrfToken } : {},
      __pawtograderSignOutOrigins: opts.allowedOrigins,
      __pawtograderSignInRedirect: opts.signInRedirect
    };
    win.self = win;
    win.top = opts.inIframe ? {} : win;

    const sandbox = {
      window: win,
      document: doc,
      location: {
        origin: parsed.origin,
        pathname: parsed.pathname,
        search: parsed.search,
        replace: replaceMock
      },
      URL,
      URLSearchParams,
      fetch: fetchMock,
      setTimeout,
      clearTimeout
    };

    vm.runInNewContext(scriptBody, sandbox);
    for (const fn of domReadyListeners) fn();
    return { replaceMock, fetchMock, getCookieStore: () => cookieStore };
  }

  it("POSTs same-origin /user/logout with Forgejo CSRF token and returns to Pawtograder /sign-in", async () => {
    const { replaceMock, fetchMock } = runHeaderScript({
      url:
        "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in"),
      csrfToken: "csrf-token-123",
      allowedOrigins: ["https://staging.pawtograder.net", "https://canary.staging.pawtograder.net"]
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledWith(
      "/user/logout",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Csrf-Token": "csrf-token-123"
        },
        body: "_csrf=csrf-token-123"
      })
    );
    expect(replaceMock).toHaveBeenCalledWith("https://staging.pawtograder.net/sign-in");
  });

  it("rejects untrusted return_to origins and strips non-allowlisted query params", async () => {
    const evil = runHeaderScript({
      url:
        "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://evil.example/sign-in"),
      csrfToken: "csrf-abc",
      allowedOrigins: ["https://staging.pawtograder.net"]
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(evil.replaceMock).toHaveBeenCalledWith("https://staging.pawtograder.net/sign-in");

    const extraParams = runHeaderScript({
      url:
        "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent(
          "https://staging.pawtograder.net/sign-in?redirect=https://evil.example&sso_coder_signout=1&sso_coder_revoke_failed=1"
        ),
      csrfToken: "csrf-abc",
      allowedOrigins: ["https://staging.pawtograder.net"]
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(extraParams.replaceMock).toHaveBeenCalledWith(
      "https://staging.pawtograder.net/sign-in?sso_coder_signout=1&sso_coder_revoke_failed=1"
    );
  });

  it("flags sso_forgejo_signout=1 when Forgejo rejects logout (403/500), network fails, or CSRF is missing", async () => {
    const rejected = runHeaderScript({
      url:
        "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in"),
      csrfToken: "csrf-bad",
      allowedOrigins: ["https://staging.pawtograder.net"],
      fetchMock: jest.fn().mockResolvedValue({ type: "basic", status: 403, ok: false })
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(rejected.replaceMock).toHaveBeenCalledWith("https://staging.pawtograder.net/sign-in?sso_forgejo_signout=1");

    const networkError = runHeaderScript({
      url:
        "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in?sso_coder_signout=1"),
      csrfToken: "csrf-ok",
      allowedOrigins: ["https://staging.pawtograder.net"],
      fetchMock: jest.fn().mockRejectedValue(new Error("offline"))
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(networkError.replaceMock).toHaveBeenCalledWith(
      "https://staging.pawtograder.net/sign-in?sso_coder_signout=1&sso_forgejo_signout=1"
    );

    const noCsrf = runHeaderScript({
      url:
        "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in"),
      allowedOrigins: ["https://staging.pawtograder.net"]
    });
    expect(noCsrf.fetchMock).not.toHaveBeenCalled();
    expect(noCsrf.replaceMock).toHaveBeenCalledWith("https://staging.pawtograder.net/sign-in?sso_forgejo_signout=1");
  });

  it("does nothing when embedded in an iframe", async () => {
    const { replaceMock, fetchMock } = runHeaderScript({
      url:
        "https://git.staging.pawtograder.net/?pawtograder_signout=1&return_to=" +
        encodeURIComponent("https://staging.pawtograder.net/sign-in"),
      csrfToken: "csrf-abc",
      allowedOrigins: ["https://staging.pawtograder.net"],
      inIframe: true
    });
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it("returns to Pawtograder instead of looping OAuth when REQUIRE_SIGNIN_VIEW redirected an already-signed-out browser", () => {
    const { replaceMock, fetchMock, getCookieStore } = runHeaderScript({
      url: "https://git.staging.pawtograder.net/user/login",
      cookie:
        "redirect_to=" +
        encodeURIComponent(
          "/?pawtograder_signout=1&return_to=" + encodeURIComponent("https://staging.pawtograder.net/sign-in")
        ),
      allowedOrigins: ["https://staging.pawtograder.net"],
      oauthLinks: ["https://git.staging.pawtograder.net/user/oauth2/pawtograder"]
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(replaceMock).toHaveBeenCalledWith("https://staging.pawtograder.net/sign-in");
    expect(getCookieStore()).toContain("redirect_to=;");
  });

  it("preserves #1245 /user/login OAuth redirect and honors __pawtograderSignInRedirect=false", () => {
    const enabled = runHeaderScript({
      url: "https://git.staging.pawtograder.net/user/login",
      allowedOrigins: ["https://staging.pawtograder.net"],
      signInRedirect: true,
      oauthLinks: ["https://git.staging.pawtograder.net/user/oauth2/pawtograder"]
    });
    expect(enabled.replaceMock).toHaveBeenCalledWith("https://git.staging.pawtograder.net/user/oauth2/pawtograder");

    const disabled = runHeaderScript({
      url: "https://git.staging.pawtograder.net/user/login",
      allowedOrigins: ["https://staging.pawtograder.net"],
      signInRedirect: false,
      oauthLinks: ["https://git.staging.pawtograder.net/user/oauth2/pawtograder"]
    });
    expect(disabled.replaceMock).not.toHaveBeenCalled();
  });
});
