import * as Sentry from "@sentry/nextjs";
import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";
import {
  channelHostSuffix,
  currentChannel,
  hostForChannel,
  sessionCookieOptions,
  STABLE_CHANNEL
} from "@/utils/channels";
import {
  getTrustedRequestIp,
  isPathAllowedInCbtfLockdown,
  parseCbtfMiddlewareState
} from "@/lib/prairietest/requestIp";
export const updateSession = async (request: NextRequest) => {
  try {
    // Create a new Headers object to inject validated user ID and CBTF lockdown marker
    const requestHeaders = new Headers(request.headers);
    requestHeaders.delete("X-User-ID");
    requestHeaders.delete("X-CBTF-Lockdown");

    let response = NextResponse.next({
      request: {
        headers: requestHeaders
      }
    });

    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        // Cross-subdomain session: scope the auth cookies to the parent zone so a
        // session survives a redirect between deployment-channel hosts. Derived
        // from the channel host suffix; a no-op on local/supabase.com/single-channel
        // installs (host-only cookies, unchanged). See utils/channels.ts.
        ...sessionCookieOptions(),
        cookies: {
          getAll() {
            return request.cookies.getAll();
          },
          setAll(cookiesToSet) {
            cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
            response = NextResponse.next({
              request: {
                headers: requestHeaders
              }
            });
            cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
          }
        }
      }
    );

    const claims = await supabase.auth.getClaims();
    if (claims && claims.data && claims.data.claims) {
      // Inject the validated user ID into request headers for downstream handlers
      requestHeaders.set("X-User-ID", claims.data.claims.sub);
      // Recreate response with updated request headers
      response = NextResponse.next({
        request: {
          headers: requestHeaders
        }
      });
      // ID only: Sentry events never carry a user's name or email. Staff look the user up by ID.
      Sentry.setUser({ id: claims.data.claims.sub });
    } else {
      Sentry.setUser(null);
    }

    // protected routes
    if (request.nextUrl.pathname.startsWith("/course")) {
      if (!claims || claims.error || !claims.data || !claims.data.claims) {
        const signInUrl = new URL("/sign-in", request.url);
        //Clear cookies
        response.cookies.delete("sb-access-token");
        response.cookies.delete("sb-refresh-token");
        const originalPathWithSearch = `${request.nextUrl.pathname}${request.nextUrl.search}`;
        signInUrl.searchParams.set("redirect", originalPathWithSearch);
        return NextResponse.redirect(signInUrl);
      }
    }

    // A/B deployment channels: send each course to the host running its pinned
    // channel's build (classes.deployment_channel). Entirely gated on
    // NEXT_PUBLIC_CHANNEL_HOST_SUFFIX so deployments without channels (local,
    // supabase.com, single-channel staging/prod) do ZERO extra work — no DB
    // lookup. Only /course/<id> is course-scoped, so that's the only path where
    // a channel can be resolved.
    // Only GET navigations are safe to bounce cross-host: a 307/308 redirect
    // replays method + body, so a Server Action POST would be re-issued to the
    // channel host where Next.js's same-origin Origin check rejects it (a failed
    // or duplicated mutation instead of a clean re-route). A page load that
    // lands on the wrong host is always a GET, so gating on GET loses nothing.
    if (channelHostSuffix() && claims?.data?.claims && request.method === "GET") {
      const courseMatch = request.nextUrl.pathname.match(/^\/course\/(\d+)(?:\/|$)/);
      if (courseMatch) {
        const courseId = Number(courseMatch[1]);
        const { data: cls, error: clsError } = await supabase
          .from("classes")
          .select("deployment_channel")
          .eq("id", courseId)
          .maybeSingle();
        // Fail CLOSED: on a transient read error (statement timeout, pool
        // exhaustion, RLS/role hiccup) we don't know the course's channel, so
        // stay on the current host rather than falling back to "stable" — that
        // fallback would bounce a canary user off the canary host mid-session
        // (and back once the DB recovers), a visible flap. Log it so the glitch
        // isn't silent.
        if (clsError) {
          Sentry.captureException(clsError, {
            tags: { feature: "deployment-channels" },
            extra: { courseId, currentChannel: currentChannel() }
          });
        } else {
          const courseChannel = cls?.deployment_channel || STABLE_CHANNEL;
          if (courseChannel !== currentChannel()) {
            const targetHost = hostForChannel(courseChannel);
            if (targetHost && targetHost !== request.nextUrl.host) {
              const target = new URL(`${request.nextUrl.pathname}${request.nextUrl.search}`, `https://${targetHost}`);
              return NextResponse.redirect(target);
            }
          }
        }
      }
    }

    // PrairieTest CBTF lockdown: when the client IP falls inside an active deny_access
    // range and the signed-in user is not staff, restrict navigation exclusively to the
    // exam submission(s) where they hold live allow_access (or /cbtf-lockdown).
    if (claims?.data?.claims) {
      const clientIp = getTrustedRequestIp(request.headers);
      if (clientIp) {
        const { data: cbtfRaw, error: cbtfError } = await supabase.rpc("get_cbtf_middleware_state", {
          p_client_ip: clientIp
        });
        if (cbtfError) {
          Sentry.captureException(cbtfError, {
            tags: { feature: "prairietest-middleware" }
          });
        } else {
          const cbtfState = parseCbtfMiddlewareState(cbtfRaw);
          if (cbtfState?.denied) {
            requestHeaders.set("X-CBTF-Lockdown", "1");
            response = NextResponse.next({
              request: {
                headers: requestHeaders
              }
            });
            if (!isPathAllowedInCbtfLockdown(request.nextUrl.pathname, cbtfState.active_exams)) {
              if (request.nextUrl.pathname.startsWith("/api/")) {
                return NextResponse.json({ error: "Access restricted during CBTF exam session" }, { status: 403 });
              }
              return NextResponse.redirect(new URL("/cbtf-lockdown", request.url));
            }
          }
        }
      }
    }

    if (request.nextUrl.pathname === "/" && !claims.error && !!claims.data?.claims) {
      return NextResponse.redirect(new URL("/course", request.url));
    }

    return response;
  } catch (e) {
    // If you are here, a Supabase client could not be created, or the claims/deployment-channel
    // lookup threw. Historically that meant missing environment variables locally; in production
    // it is a Supabase incident.
    //
    // Fail closed on IDENTITY. This path used to forward `request.headers` verbatim, skipping the
    // sanitized copy built at the top of the try — so a client-supplied `X-User-ID` survived, and
    // downstream layouts treat that header as an authenticated identity. It is resolved through a
    // service-role client (lib/ssrUtils.ts), which means RLS does not catch it either. The header
    // is only ever legitimate when we set it ourselves from a verified claim.
    const safeHeaders = new Headers(request.headers);
    safeHeaders.delete("X-User-ID");
    safeHeaders.delete("X-CBTF-Lockdown");

    // Deliberately not a 503. With the header stripped every /course consumer already redirects on
    // a missing user id, so this degrades to the landing page. The matcher covers /sign-in, / and
    // /api/*, so refusing outright would turn a transient Supabase blip into a total outage —
    // including the page users would need next.
    //
    // Reported, too: this was a bare `catch {}`, so the exception was swallowed with no Sentry and
    // no log, which is why nobody knew the path was ever taken.
    Sentry.captureException(e, { tags: { feature: "middleware-session" } });
    return NextResponse.next({
      request: {
        headers: safeHeaders
      }
    });
  }
};
