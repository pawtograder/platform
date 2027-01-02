// Keeps the repositories and branches that this function asks about out of its Sentry events. A student's repository has
// their login in its name. The SDK records every fetch as a breadcrumb with its URL, and _shared/SentryScrub.ts removes
// only the query and fragment from that, because most functions' paths name nobody.
//
// Importing this module installs the processor, on the global scope as SentryScrub.ts does, so that it also covers what
// wrapRequestHandler reports. An isolate serves one function, so no other function's events change.
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { Breadcrumb, Event } from "npm:@sentry/deno@10.10.0";

const URL_DATA_KEYS = ["url", "from", "to"] as const;

function redactPath(url: string, databaseOrigin: string | null): string {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return "[redacted]";
  }
  // Paths of our own API are names of tables and functions. Every other host is a git host.
  return origin === databaseOrigin ? url : `${origin}/[redacted]`;
}

function redactBreadcrumb(breadcrumb: Breadcrumb, databaseOrigin: string | null): Breadcrumb {
  if (!["fetch", "http", "xhr"].includes(breadcrumb.category ?? "")) return breadcrumb;
  // A copy: the breadcrumbs on an event are the objects that the isolation scope keeps.
  const redacted = { ...breadcrumb };
  delete redacted.message;
  const data = { ...breadcrumb.data };
  for (const key of URL_DATA_KEYS) {
    if (typeof data[key] === "string") data[key] = redactPath(data[key], databaseOrigin);
  }
  return { ...redacted, data };
}

export function redactProviderBreadcrumbs<E extends Event>(event: E): E {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const databaseOrigin = supabaseUrl && URL.canParse(supabaseUrl) ? new URL(supabaseUrl).origin : null;
  return {
    ...event,
    breadcrumbs: event.breadcrumbs?.map((breadcrumb) => redactBreadcrumb(breadcrumb, databaseOrigin))
  };
}

Sentry.getGlobalScope().addEventProcessor((event) => redactProviderBreadcrumbs(event));
