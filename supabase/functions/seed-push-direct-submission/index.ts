import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { createStaffSeededPushDirectSubmission } from "../_shared/PushDirectSubmission.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";
import { serveWithSentryFlush } from "../_shared/SentryInit.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import { handleSeedPushDirectRequest } from "./handler.ts";

/**
 * Creates the submission of a seeded repository on an assignment without an autograder. Called by the
 * handout-sync worker (_shared/gradingDispatch.ts), which can't download archives itself.
 */
serveWithSentryFlush((req) => {
  const scope = new Sentry.Scope();
  scope.setTag("function", "seed-push-direct-submission");
  return handleSeedPushDirectRequest(req, scope, (seedJobId, generation, requestScope) =>
    createStaffSeededPushDirectSubmission(
      createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
        auth: REQUEST_SCOPED_AUTH_OPTIONS
      }),
      seedJobId,
      generation,
      requestScope
    )
  );
});
