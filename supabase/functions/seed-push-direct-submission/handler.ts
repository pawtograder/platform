import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  type createStaffSeededPushDirectSubmission,
  SeedSubmissionBusyError
} from "../_shared/PushDirectSubmission.ts";

type CreateSubmission = (
  seedJobId: number,
  generation: number,
  scope: Sentry.Scope
) => ReturnType<typeof createStaffSeededPushDirectSubmission>;

function sameSecret(given: string | null | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const [a, b] = [given, expected].map((value) => new TextEncoder().encode(value));
  let difference = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) difference |= (a[i] ?? 0) ^ b[i];
  return difference === 0;
}

/** Only Pawtograder's own services. A signed-in user's token, a student's or an instructor's, is never enough. */
export function isServiceRequest(headers: Headers, env: Pick<typeof Deno.env, "get"> = Deno.env): boolean {
  const bearer = headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
  return (
    sameSecret(bearer, env.get("SUPABASE_SERVICE_ROLE_KEY")) ||
    sameSecret(headers.get("x-edge-function-secret"), env.get("EDGE_FUNCTION_SECRET"))
  );
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/**
 * `{ seed_job_id, generation }` in, `StaffSeededSubmissionResult` out. The status tells `_shared/gradingDispatch.ts`
 * what it may record: 200 for a decided result, 409 or 5xx when nothing is decided.
 */
export async function handleSeedPushDirectRequest(
  req: Request,
  scope: Sentry.Scope,
  createSubmission: CreateSubmission
): Promise<Response> {
  if (!isServiceRequest(req.headers)) return json({ error: "Unauthorized" }, 401);
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const body = (await req.json().catch(() => null)) as { seed_job_id?: unknown; generation?: unknown } | null;
  if (!isId(body?.seed_job_id) || !isId(body?.generation)) {
    return json({ error: "seed_job_id and generation must be positive integers" }, 400);
  }
  try {
    return json(await createSubmission(body.seed_job_id, body.generation, scope));
  } catch (e) {
    if (e instanceof SeedSubmissionBusyError) return json({ error: e.message }, 409);
    const message = e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e);
    console.error(`[seed-push-direct-submission] job ${body.seed_job_id} failed: ${message}`);
    Sentry.captureException(e, scope);
    return json({ error: message }, 500);
  }
}
