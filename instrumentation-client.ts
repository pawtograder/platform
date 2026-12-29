import * as Sentry from "@sentry/nextjs";
import posthog from "posthog-js";

// NOTE: stale-bundle recovery is installed from `<StaleBundleRecovery />` in the
// root layout (a normal client component), NOT here. The client-instrumentation
// entry is loaded through a special Next path whose module graph is fragile —
// importing an extra module here can make the whole entry fail to evaluate
// (silently taking Sentry + PostHog init down with it). The `beforeSend` filter
// below stays here because it needs no extra imports.

// The CBTF check-in desk (/proctor, /proctor/*) shows student photos, NUIDs and accommodations.
// A tab that opens there never starts session recording or autocapture. A tab that navigates there
// from another page is covered by <ProctorPostHogGuard /> (stops recording) and the `ph-no-capture`
// wrapper in app/proctor/layout.tsx (blocks recording and autocapture of everything inside it).
const onProctorDesk = typeof window !== "undefined" && /^\/proctor(?:\/|$)/.test(window.location.pathname);

if (process.env.NEXT_PUBLIC_POSTHOG_KEY) {
  posthog.init(process.env.NEXT_PUBLIC_POSTHOG_KEY, {
    api_host: process.env.NEXT_PUBLIC_POSTHOG_HOST,
    ui_host: process.env.NEXT_PUBLIC_POSTHOG_UI_HOST,
    defaults: "2025-05-24",
    // Keep PostHog state out of cookies entirely. Its default persistence is
    // "localStorage+cookie", and the cookie's domain is chosen by a probe that
    // walks up the hostname keeping the BROADEST domain the browser accepts —
    // for pawtograder.khoury.northeastern.edu that resolves to
    // ".northeastern.edu". So the cookie was sent to every Pawtograder host,
    // including the api host, which never reads cookies at all.
    //
    // That matters because the API host has hard request-header limits: an
    // oversized Cookie header 400s the Realtime WebSocket handshake at the
    // ingress before it reaches Kong. localStorage costs us nothing here —
    // there is no cross-subdomain identity requirement it cannot serve.
    persistence: "localStorage",
    // Belt and braces: if persistence ever goes back to a cookie mode, keep it
    // scoped to this host rather than letting the probe pick .northeastern.edu.
    cross_subdomain_cookie: false,
    ...(onProctorDesk ? { disable_session_recording: true, autocapture: false } : {})
  });
} else {
  console.error("NEXT_PUBLIC_POSTHOG_KEY is not set, posthog will not be initialized");
}
// NEXT_PUBLIC_SENTRY_DSN replaced NEXT_PUBLIC_BUGSINK_DSN. The old name is read for one more
// release so an un-renamed deployment keeps reporting; drop the fallback after that. Inlined
// rather than imported from lib/bugReport/sentryDsn.ts because of the import warning above.
const sentryDsn = process.env.NEXT_PUBLIC_SENTRY_DSN || process.env.NEXT_PUBLIC_BUGSINK_DSN;
if (!process.env.NEXT_PUBLIC_SENTRY_DSN && process.env.NEXT_PUBLIC_BUGSINK_DSN) {
  // eslint-disable-next-line no-console -- one-release deprecation notice
  console.warn("NEXT_PUBLIC_BUGSINK_DSN is deprecated and will stop working next release; set NEXT_PUBLIC_SENTRY_DSN");
}
// Names, emails, and queries out of error events (ADR 3). The default integrations record click
// targets as selectors carrying aria-label/title/alt/name text, fetch/xhr/navigation URLs with
// their queries, and console text, and HttpContext copies the page URL and the Referer onto every
// event. These are inline copies of the rules in lib/bugReport/sentryScrub.ts, which this file
// can't import (see above); tests/unit/bugReport-clientScrub.test.ts runs both on the same cases.
const stripQueryAndFragment = (url: string): string => {
  const cut = url.search(/[?#]/);
  return (cut === -1 ? url : url.slice(0, cut)).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
};
const TEXT_ATTRIBUTE_START = /\[(?:aria-label|title|alt|name|placeholder|value|data-[\w-]*)=/gi;
const AFTER_SELECTOR = /^(?:$|\[[\w-]+=|\s>\s)/;
// Values may contain `"]` (the serializer doesn't escape them); see stripTextAttributeSelectors in
// lib/bugReport/sentryScrub.ts for the rules. Linear: it runs inside the click handler.
const stripTextAttributeSelectors = (message: string): string => {
  const lastClose = message.lastIndexOf('"]');
  let out = "";
  let at = 0;
  TEXT_ATTRIBUTE_START.lastIndex = 0;
  for (let m = TEXT_ATTRIBUTE_START.exec(message); m; m = TEXT_ATTRIBUTE_START.exec(message)) {
    const valueStart = m.index + m[0].length;
    let end: number;
    if (message[valueStart] === '"') {
      const close = message.indexOf('"]', valueStart + 1);
      if (close === -1) end = message.length;
      else end = AFTER_SELECTOR.test(message.slice(close + 2, close + 66)) ? close + 2 : lastClose + 2;
    } else if (message[valueStart] === "'") {
      const close = message.indexOf("']", valueStart + 1);
      end = close === -1 ? message.length : close + 2;
    } else {
      const close = message.indexOf("]", valueStart);
      end = close === -1 ? message.length : close + 1;
    }
    out += message.slice(at, m.index);
    at = end;
    TEXT_ATTRIBUTE_START.lastIndex = end;
  }
  return out + message.slice(at);
};
const URL_BREADCRUMB_CATEGORIES = new Set(["fetch", "xhr", "http", "navigation", "history"]);
const scrubBreadcrumb = (breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null => {
  const category = breadcrumb.category ?? "";
  if (category === "console") return null;
  if (category.startsWith("ui.") && typeof breadcrumb.message === "string") {
    breadcrumb.message = stripTextAttributeSelectors(breadcrumb.message);
  }
  if (URL_BREADCRUMB_CATEGORIES.has(category)) {
    if (breadcrumb.data) {
      for (const key of ["url", "from", "to"]) {
        const value = breadcrumb.data[key];
        if (typeof value === "string") breadcrumb.data[key] = stripQueryAndFragment(value);
      }
      delete breadcrumb.data["http.query"];
      delete breadcrumb.data["http.fragment"];
    }
    if (typeof breadcrumb.message === "string") {
      breadcrumb.message = breadcrumb.message.replace(/[?#][^\s"'<>]*/g, "");
    }
  }
  return breadcrumb;
};
const scrubEvent = <E extends Sentry.ErrorEvent>(event: E): E => {
  if (event.request) {
    if (typeof event.request.url === "string") event.request.url = stripQueryAndFragment(event.request.url);
    delete event.request.query_string;
    delete event.request.cookies;
    if (event.request.headers) {
      for (const name of Object.keys(event.request.headers)) {
        if (/^(referer|cookie|authorization)$/i.test(name)) delete event.request.headers[name];
      }
    }
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb).filter((b): b is Sentry.Breadcrumb => b !== null);
  }
  return event;
};

Sentry.init({
  dsn: sentryDsn,
  tunnel: "/api/tunnel",
  // The bundler plugin injects the release it uploaded source maps under as
  // `globalThis.SENTRY_RELEASE`, and the SDK only falls back to it when `release` is absent, so
  // an explicit `release: undefined` here threw it away. (The SENTRY_RELEASE and VERCEL_*
  // variables this used to list are not NEXT_PUBLIC_, so they were always undefined in the browser.)
  release:
    (globalThis as { SENTRY_RELEASE?: { id?: string } }).SENTRY_RELEASE?.id ?? process.env.NEXT_PUBLIC_GIT_COMMIT_SHA,
  // Only NEXT_PUBLIC_* reaches the browser bundle; SENTRY_ENVIRONMENT is kept for local builds that set it.
  environment:
    process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ||
    process.env.SENTRY_ENVIRONMENT ||
    process.env.VERCEL_ENV ||
    process.env.NODE_ENV,
  // An array adds to the SDK's default integrations rather than replacing them, and none of the
  // defaults records a replay. Nothing replay-related may be added: the bug reporter records with
  // its own rrweb buffer and uploads only when the user submits a report, while Sentry's
  // replayIntegration uploads on its own. tests/unit/bugReport-instrumentation-client.test.ts
  // fails if replayIntegration, a non-zero replay sample rate, or an auto-injected feedback
  // widget appears here.
  integrations: [],
  tracesSampleRate: 0,
  sendClientReports: false,
  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 0,
  beforeBreadcrumb: scrubBreadcrumb,
  beforeSend(event) {
    // Filter React hydration mismatch errors — typically caused by browser extensions
    // (Grammarly, Google Translate, ad blockers, etc.) modifying the DOM before React hydrates.
    // In production React minifies these to error codes #418, #423, #425.
    if (
      event.exception?.values?.some((e) => {
        const v = e.value ?? "";
        return (
          v.includes("Hydration failed") ||
          v.includes("There was an error while hydrating") ||
          v.includes("Text content does not match server-rendered HTML") ||
          /Minified React error #(418|423|425)/.test(v)
        );
      })
    ) {
      return null;
    }

    // Check for plain objects captured as exceptions (e.g., Supabase PostgrestError)
    // When Sentry.captureException() receives a plain object like {code, details, hint, message},
    // it creates a synthetic exception with the original data in event.extra.__serialized__
    const serialized = event.extra?.__serialized__ as { message?: string; details?: string; code?: string } | undefined;
    if (serialized) {
      const serializedMessage = serialized.message || "";
      const serializedDetails = serialized.details || "";
      const serializedCode = serialized.code || "";

      // Filter JWT expired errors (PGRST303) - these are expected when sessions expire
      if (serializedCode === "PGRST303" || serializedMessage.includes("JWT expired")) {
        return null;
      }

      // Filter specific "Bad Request" errors that are expected noise
      // Avoid filtering tunnel endpoint errors (invalid envelope format/header)
      if (serializedMessage.includes("Bad Request") && !serializedMessage.includes("invalid envelope")) {
        return null;
      }

      // Filter MetaMask connection errors
      if (serializedMessage.includes("Failed to connect to MetaMask")) {
        return null;
      }

      // Check serialized message and details for network/abort errors
      if (serializedMessage.includes("Failed to fetch") || serializedDetails.includes("Failed to fetch")) {
        return null;
      }
      if (serializedMessage.includes("Load failed") || serializedDetails.includes("Load failed")) {
        return null; // Safari's variant of "Failed to fetch"
      }
      if (
        serializedMessage.includes("NetworkError when attempting to fetch") ||
        serializedDetails.includes("NetworkError when attempting to fetch")
      ) {
        return null;
      }
      if (
        serializedMessage.includes("The operation was aborted") ||
        serializedDetails.includes("The operation was aborted")
      ) {
        return null;
      }
      if (serializedMessage.includes("Fetch is aborted") || serializedDetails.includes("Fetch is aborted")) {
        return null;
      }
      if (serializedMessage.includes("Loading chunk") || serializedDetails.includes("Loading chunk")) {
        return null; // ChunkLoadError
      }
    }

    // Filter errors thrown by injected browser extensions (reader-mode/page-scraper content
    // scripts, etc.). These bubble up to the page's global onunhandledrejection handler and get
    // attributed to us even though they originate from the user's extensions (e.g. invalid
    // `querySelector` selectors, or reading a property off undefined in a scraper).
    //
    // This used to name one known root, `app:///assets/`. That list only ever grows, and a root
    // nobody has added yet is indistinguishable from one of our own crashes. Measured against the
    // events actually in Bugsink, `app:///_next/` is the only root we ever serve (1229 events);
    // every other one — /executors, /npm, /scripts, /Applications, /dist — is injected, and
    // together they accounted for 589 events across 28 issues.
    //
    // So test by origin instead of by list. An event is dropped only when it has `app:///` frames
    // and NOT ONE of them is ours: a stack that touches our own bundle anywhere is kept, even if an
    // extension also appears on it, and an event with no `app:///` frames at all is untouched.
    const appFrames = (event.exception?.values ?? []).flatMap(
      (e) => e.stacktrace?.frames?.filter((f) => f.filename?.startsWith("app:///")) ?? []
    );
    if (appFrames.length > 0 && !appFrames.some((f) => f.filename?.startsWith("app:///_next/"))) {
      return null;
    }

    if (event.exception && event.exception.values) {
      for (const exception of event.exception.values) {
        if (exception.type === "AbortError" && exception.value === "The operation was aborted.") {
          return null; // Discard the event
        }
        if (exception.type === "AbortError" && exception.value?.includes("Fetch is aborted")) {
          return null; // Discard fetch abort errors
        }
        if (exception.type === "TypeError" && exception.value?.includes("Failed to fetch")) {
          return null; // Discard network errors
        }
        if (exception.type === "TypeError" && exception.value?.includes("Load failed")) {
          return null; // Discard network errors (Safari variant)
        }
        if (exception.type === "TypeError" && exception.value?.includes("NetworkError when attempting to fetch")) {
          return null; // Discard network errors
        }
        if (
          exception.type === "ChunkLoadError" &&
          exception.value?.includes("Loading chunk") &&
          exception.value?.includes("failed")
        ) {
          return null; // Discard chunk load errors
        }
        // The worker-side sibling of ChunkLoadError: a web worker importScripts() a Next
        // chunk that it can't fetch — the tab dropped offline (these arrive interleaved with
        // realtime channel_error/reconnect breadcrumbs) or a deploy landed mid-session and the
        // old chunk is gone. Reported both as a plain onerror Error and, when the worker's
        // ErrorEvent itself is captured, as an `ErrorEvent` whose value wraps the same text,
        // so match on the message rather than the type.
        if (exception.value?.includes("Failed to execute 'importScripts' on 'WorkerGlobalScope'")) {
          return null;
        }
        // Discard the stale-bundle sibling of ChunkLoadError: a deploy lands
        // mid-session, the chunk file loads (200) but the loaded webpack runtime
        // is missing the requested module factory, so `__webpack_require__` hits
        // `undefined.call(...)`. `installStaleBundleRecovery()` reloads to self-heal;
        // this just keeps the transient deploy-skew event out of Sentry. Gated on
        // the webpack-runtime stack so genuine `reading 'call'` bugs still report.
        if (
          exception.type === "TypeError" &&
          /reading 'call'|undefined is not an object \(evaluating '[^']*\.call'\)/.test(exception.value ?? "")
        ) {
          const frames = exception.stacktrace?.frames ?? [];
          const fromWebpackRuntime = frames.some((f) => /webpack[-.]/.test(f.filename ?? ""));
          if (fromWebpackRuntime) {
            return null;
          }
        }
        if ("message" in exception) {
          const message = exception.message as string;
          if (message.includes("Failed to fetch")) {
            return null; // Discard network errors
          }
          if (message.includes("Load failed")) {
            return null; // Discard network errors (Safari variant)
          }
          if (message.includes("NetworkError when attempting to fetch")) {
            return null; // Discard network errors
          }
          if (message.includes("Fetch is aborted")) {
            return null; // Discard fetch abort errors
          }
          if (message.includes("The operation was aborted")) {
            return null; // Discard abort errors
          }
        }
      }
    }
    return scrubEvent(event); // Send other events, without names, emails, or queries
  }
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
