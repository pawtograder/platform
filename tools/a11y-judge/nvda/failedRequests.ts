/**
 * Describe a failed browser request for the run log.
 *
 * Runs 51436677756 and 51453968605 failed seven tasks because the pages had no
 * data. The log showed only "ground truth never heard", with nothing to say
 * which request failed or why. NVDA reads what the page shows; this records why
 * the page had nothing to show.
 *
 * Never log a token: the query string is dropped, and only the `role` claim of
 * the bearer token is read.
 */
export interface FailedRequest {
  method: string;
  /** Host and path only. */
  url: string;
  /** HTTP status, or the browser's network error. */
  outcome: string;
  /** Role the request was sent as: "anon", "authenticated", "none" or "unknown". */
  sentAs: string;
  body: string;
}

export function bearerRole(authorization: string | undefined): string {
  if (!authorization) return "none";
  const payload = authorization.replace(/^Bearer\s+/i, "").split(".")[1];
  if (!payload) return "unknown";
  try {
    const role = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).role;
    return typeof role === "string" ? role : "unknown";
  } catch {
    return "unknown";
  }
}

export function describeFailedRequest(input: {
  method: string;
  url: string;
  outcome: string;
  authorization?: string;
  body?: string;
}): FailedRequest {
  const { host, pathname } = new URL(input.url);
  return {
    method: input.method,
    url: host + pathname,
    outcome: input.outcome,
    sentAs: bearerRole(input.authorization),
    // Error bodies are short JSON. Mask anything shaped like a token.
    body: (input.body ?? "").replace(/eyJ[\w-]+(\.[\w-]+)*/g, "<token>").slice(0, 300)
  };
}
