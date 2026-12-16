import { createClient } from "jsr:@supabase/supabase-js@2";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { serveWithSentryFlush } from "../_shared/SentryInit.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { Database, Json } from "../_shared/SupabaseTypes.d.ts";
import { type ApplyResult, handlePrairieTestWebhook } from "./handler.ts";
import { DEFAULT_SIGNATURE_TOLERANCE_SECONDS } from "./signature.ts";

const adminClient = () =>
  createClient<Database>(Deno.env.get("SUPABASE_URL") || "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "", {
    auth: REQUEST_SCOPED_AUTH_OPTIONS
  });

/** Accepts a positive integer; anything else keeps PrairieTest's recommended 5 minutes. */
function toleranceSeconds(): number {
  const value = Number(Deno.env.get("PRAIRIETEST_SIGNATURE_TOLERANCE_SECONDS"));
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_SIGNATURE_TOLERANCE_SECONDS;
}

// PrairieTest calls this directly, so it is authenticated by the PrairieTest-Signature HMAC made with
// the course's Vault-stored secret, not by a JWT (verify_jwt = false in config.toml).
serveWithSentryFlush((req) => {
  const supabase = adminClient();
  return handlePrairieTestWebhook(req, {
    toleranceSeconds: toleranceSeconds(),
    lookupAuth: async (token) => {
      const { data, error } = await supabase.rpc("get_course_prairietest_webhook_auth", { p_webhook_token: token });
      if (error) throw error;
      const row = data?.[0];
      return row ? { class_id: row.class_id, enabled: row.enabled, secret: row.secret } : null;
    },
    applyEvent: async ({ classId, eventId, eventName, eventCreatedAt, payload }) => {
      const { data, error } = await supabase.rpc("apply_prairietest_webhook_event", {
        p_class_id: classId,
        p_event_id: eventId,
        p_event_name: eventName,
        p_event_created_at: eventCreatedAt,
        // A validated PrairieTest envelope: plain JSON values only.
        p_payload: payload as unknown as Json
      });
      if (error) throw error;
      return data as unknown as ApplyResult;
    },
    report: (level, message, context) => {
      Sentry.withScope((scope) => {
        scope.setLevel(level);
        scope.setTag("prairietest_status", String(context.status ?? "exception"));
        if (context.class_id !== undefined) scope.setTag("class_id", String(context.class_id));
        scope.setContext("prairietest", context);
        scope.setFingerprint(["prairietest-webhook", String(context.status ?? "exception")]);
        Sentry.captureMessage(message, scope);
      });
    }
  });
});
