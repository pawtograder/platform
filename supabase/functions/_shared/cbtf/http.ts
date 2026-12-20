/**
 * One HTTP exchange with a CBTF upstream (Khoury Admin or PrairieTest): a per-attempt timeout and at
 * most `retries` more attempts after a network failure, a timeout, or a 5xx. A 4xx is an answer and
 * is never retried.
 *
 * Redirects are never followed (`redirect: "manual"`): a 3xx is a non-retryable `bad_response`, so
 * the `Private-Token` / `Authorization` header and a card serial body cannot be replayed to another
 * origin. Base URLs are checked by `validateUpstreamBaseUrl` before any request is made.
 *
 * Errors raised here carry only the service name, the HTTP status, and a fixed reason. They never
 * include the URL (a PrairieTest lookup URL carries the student's NUID and email), the request body
 * (a card serial), or the response body (a photo).
 */

export type UpstreamService = "khoury_admin" | "prairietest";
export type UpstreamFailureKind =
  | "timeout"
  | "network"
  | "server_error"
  | "unauthorized"
  | "rate_limited"
  | "bad_response"
  | "config";

export class UpstreamError extends Error {
  readonly service: UpstreamService;
  readonly kind: UpstreamFailureKind;
  readonly httpStatus: number | null;
  constructor(service: UpstreamService, kind: UpstreamFailureKind, httpStatus: number | null = null) {
    super(
      `${service === "khoury_admin" ? "Khoury Admin" : "PrairieTest"} ${describe(kind)}${httpStatus ? ` (HTTP ${httpStatus})` : ""}`
    );
    this.name = "UpstreamError";
    this.service = service;
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
}

function describe(kind: UpstreamFailureKind): string {
  switch (kind) {
    case "timeout":
      return "request timed out";
    case "network":
      return "is unreachable";
    case "server_error":
      return "returned a server error";
    case "unauthorized":
      return "rejected our credentials";
    case "rate_limited":
      return "is rate limiting us";
    case "bad_response":
      return "returned a response we could not read";
    case "config":
      return "is not configured";
  }
}

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type UpstreamResponse = { status: number; body: unknown; headers: Headers };

export type UpstreamRequest = {
  service: UpstreamService;
  url: string;
  init: RequestInit;
  timeoutMs: number;
  retries: number;
  retryDelayMs: number;
  fetchFn: FetchFn;
};

function isTimeout(e: unknown): boolean {
  return e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
}

/** Resolves with any 2xx–4xx response (body parsed as JSON when possible); throws `UpstreamError` otherwise. */
export async function upstreamFetch(req: UpstreamRequest): Promise<UpstreamResponse> {
  let last: UpstreamError | null = null;
  for (let attempt = 0; attempt <= req.retries; attempt++) {
    if (attempt > 0 && req.retryDelayMs > 0) await new Promise((r) => setTimeout(r, req.retryDelayMs));
    let response: Response;
    try {
      response = await req.fetchFn(req.url, {
        ...req.init,
        redirect: "manual",
        signal: AbortSignal.timeout(req.timeoutMs)
      });
    } catch (e) {
      last = new UpstreamError(req.service, isTimeout(e) ? "timeout" : "network");
      continue;
    }
    // A redirect is not an answer, and following it could send our credentials elsewhere.
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      throw new UpstreamError(req.service, "bad_response", response.status || null);
    }
    if (response.status >= 500) {
      await response.body?.cancel();
      last = new UpstreamError(req.service, "server_error", response.status);
      continue;
    }
    let body: unknown = null;
    try {
      const text = await response.text();
      body = text.length > 0 ? JSON.parse(text) : null;
    } catch (e) {
      if (isTimeout(e)) {
        last = new UpstreamError(req.service, "timeout");
        continue;
      }
      // A non-JSON body is fine for a 4xx (the status says enough); a 2xx needs JSON.
      if (response.ok) throw new UpstreamError(req.service, "bad_response", response.status);
      body = null;
    }
    if (response.status === 401 || response.status === 403) {
      throw new UpstreamError(req.service, "unauthorized", response.status);
    }
    return { status: response.status, body, headers: response.headers };
  }
  throw last ?? new UpstreamError(req.service, "network");
}

/** `base` without trailing slashes. */
export function trimBaseUrl(base: string): string {
  return base.replace(/\/+$/, "");
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Plain-HTTP loopback upstreams are allowed only in an E2E build (`E2E_ENABLE=true`), never in production. */
export function loopbackHttpAllowed(): boolean {
  return Deno.env.get("E2E_ENABLE") === "true";
}

/**
 * A configured upstream base URL, checked and without trailing slashes. Fails closed with a
 * `config` error for anything but `https:` (or `http:` to a loopback host when
 * `allowLoopbackHttp`), for embedded credentials, and for a query or fragment (which would end up
 * in front of the path we append). The error never echoes the URL.
 */
export function validateUpstreamBaseUrl(
  service: UpstreamService,
  raw: string | null | undefined,
  { allowLoopbackHttp = loopbackHttpAllowed() }: { allowLoopbackHttp?: boolean } = {}
): string {
  const trimmed = raw?.trim();
  if (!trimmed) throw new UpstreamError(service, "config");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new UpstreamError(service, "config");
  }
  const secure = url.protocol === "https:";
  const loopback = url.protocol === "http:" && allowLoopbackHttp && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopback) throw new UpstreamError(service, "config");
  if (url.username || url.password) throw new UpstreamError(service, "config");
  if (url.search || url.hash || trimmed.includes("?") || trimmed.includes("#")) {
    throw new UpstreamError(service, "config");
  }
  return trimBaseUrl(`${url.origin}${url.pathname}`);
}
