/**
 * prairietest-card-lookup: wiring for `handler.ts` (service-role database client, Khoury Admin
 * provider, card fingerprint, Sentry). Called by PrairieTest with our bearer token, not a Supabase
 * JWT (`verify_jwt = false` in supabase/config.toml).
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { cardFingerprint } from "../_shared/cbtf/cardFingerprint.ts";
import { consumeRateLimit, rateLimitFromEnv } from "../_shared/cbtf/edge.ts";
import { getKhouryCardProvider } from "../_shared/cbtf/khouryCardProvider.ts";
import { installFunctionLogContext } from "../_shared/HandlerUtils.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { serveWithSentryFlush } from "../_shared/SentryInit.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { type CardLookupDeps, handleCardLookup, NO_STORE_HEADERS, type TokenCheck } from "./handler.ts";

function deps(scope: Sentry.Scope): CardLookupDeps {
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  return {
    async authenticate(tokenHash, requestIp): Promise<TokenCheck | null> {
      const { data, error } = await adminSupabase.rpc("authenticate_testing_center_api_token", {
        p_token_hash: tokenHash,
        p_request_ip: requestIp ?? undefined
      });
      if (error) throw new Error(`authenticate_testing_center_api_token failed: ${error.code ?? "unknown"}`);
      const row = data?.[0];
      if (!row) return null;
      scope.setTag("testing_center_id", String(row.testing_center_id));
      scope.setTag("api_token_id", row.token_id);
      return row;
    },
    async consumeRateLimit(tokenId, limit) {
      return await consumeRateLimit(adminSupabase, tokenId, "prairietest_card_lookup", limit, scope);
    },
    async insertEvent(row) {
      const { error } = await adminSupabase.from("testing_center_api_lookup_events").insert(row);
      if (error) {
        // The Postgres error code and message name a constraint, not a value.
        console.error("testing_center_api_lookup_events insert failed", error.code, error.message);
        return false;
      }
      return true;
    },
    khoury: getKhouryCardProvider,
    cardFingerprint,
    rateLimitPerMinute: rateLimitFromEnv("PRAIRIETEST_CARD_LOOKUP_RATE_LIMIT_PER_MIN", 120),
    report(event, tags = {}, level = "error") {
      const s = scope.clone();
      for (const [k, v] of Object.entries(tags)) s.setTag(k, v);
      s.setLevel(level);
      Sentry.captureMessage(`prairietest-card-lookup: ${event}`, s);
    }
  };
}

serveWithSentryFlush(async (req: Request) => {
  const functionName = installFunctionLogContext();
  const scope = new Sentry.Scope();
  if (functionName) scope.setTag("function", functionName);
  scope.setTag("Method", req.method);
  try {
    return await handleCardLookup(req, deps(scope));
  } catch (e) {
    // Only the error's kind: the handler never puts card data or a token in an error.
    Sentry.captureException(new Error(`prairietest-card-lookup unexpected failure: ${(e as Error)?.name}`), scope);
    return new Response(JSON.stringify({ error: "internal_error", message: "The lookup failed unexpectedly." }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...NO_STORE_HEADERS }
    });
  }
});
