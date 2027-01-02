/**
 * Starts the grading of a finished repository seed, when the instructor asked for it
 * (docs/adr/group-split-grading-continuity.md sections 2.2 and 3).
 *
 * `seed_reserve_grading_dispatch` gives each attempt a generation, and every later write names it, so a late answer
 * about an old attempt changes nothing. An attempt ends here in one of three ways: it was accepted, it certainly was
 * not (`failed`), or nobody knows (`dispatch_uncertain`). Only an error before the reservation throws, because only
 * then is it safe for the caller to run this again. When Postgres doesn't take the outcome, it is returned as
 * `unrecorded`, and the caller keeps it for `recordSeedDispatchOutcome`, which never calls the host.
 *
 * Runs in the handout-sync worker, whose image has `_shared` but not every function's directory.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { forgejoWorkerConfig, startGrading as startForgejoGrading } from "./ForgejoWrapper.ts";
import {
  assertDispatchNotAborted,
  type GradingTagRef,
  isDefiniteDispatchRejection,
  markPreDispatchError
} from "./GradingTag.ts";
import { triggerWorkflow } from "./GitHubWrapper.ts";
import type { Database } from "./SupabaseTypes.d.ts";

type Admin = SupabaseClient<Database>;

export const SEED_PUSH_DIRECT_FUNCTION = "seed-push-direct-submission";

/** Longer than an edge function may run, so that its answer is waited for. */
const PUSH_DIRECT_TIMEOUT_MS = 170_000;

/** What `seed_reserve_grading_dispatch` answers. */
type Reservation =
  | { ok: false; reason: string }
  | {
      ok: true;
      dispatch_generation: number;
      git_provider: "github" | "forgejo";
      repository: string;
      result_sha: string;
    };

/** What `seed-push-direct-submission` answers. */
export interface SeedPushDirectResult {
  status: "completed" | "failed";
  activated: boolean;
  submissionId?: number;
  reason?: string;
}

export interface SeedGradingDeps {
  scope?: Sentry.Scope;
  /** Gives the dispatch up. Before it is sent that is a failure, and afterwards its outcome is uncertain. */
  signal?: AbortSignal;
  /** Records the outcome. The worker's own client refuses every request once `signal` is aborted. */
  outcomeClient?: Admin;
  /** The waits between the attempts to record an outcome. */
  recordDelaysMs?: readonly number[];
  log?: (event: { msg: string } & Record<string, unknown>) => void;
  /** Runs the repository's grade.yml. */
  startGrading?: (
    gitProvider: "github" | "forgejo",
    repository: string,
    sha: string,
    tagRef: GradingTagRef,
    scope?: Sentry.Scope,
    signal?: AbortSignal
  ) => Promise<unknown>;
  fetch?: typeof fetch;
}

/** How a dispatch ended, as it is kept in the queue when Postgres couldn't be told. */
export type SeedDispatchRecord = {
  kind: "record_dispatch_outcome";
  seed_job_id: number;
  dispatch_generation: number;
  status: "dispatched" | "failed" | "dispatch_uncertain";
  error: string | null;
};

/** `skipped`: already dispatched, the recipients changed, or seeding is turned off. */
export type SeedGradingOutcome = (
  | { outcome: "skipped"; reason: string }
  | { outcome: "dispatched" | "completed" }
  | { outcome: "failed" | "dispatch_uncertain"; reason: string }
) & { unrecorded?: SeedDispatchRecord };

export async function dispatchSeedJobGrading(
  adminSupabase: Admin,
  job: { id: number; assignment_id: number },
  deps: SeedGradingDeps = {}
): Promise<SeedGradingOutcome> {
  // Before the reservation, so that a failure here leaves nothing reserved.
  assertDispatchNotAborted(deps.signal);
  const { data: assignment, error: assignmentError } = await adminSupabase
    .from("assignments")
    .select("has_autograder")
    .eq("id", job.assignment_id)
    .single();
  if (assignmentError) throw assignmentError;

  // function-grants: service-role
  const { data, error } = await adminSupabase.rpc("seed_reserve_grading_dispatch", { p_seed_job_id: job.id });
  if (error) throw error;
  const reservation = data as unknown as Reservation;
  if (!reservation.ok) {
    deps.log?.({ msg: "seed grading not dispatched", seed_job_id: job.id, reason: reservation.reason });
    return { outcome: "skipped", reason: reservation.reason };
  }

  const outcome = assignment.has_autograder
    ? await dispatchWorkflow(adminSupabase, job.id, reservation, deps)
    : await requestPushDirect(adminSupabase, job.id, reservation.dispatch_generation, deps);
  deps.log?.({
    msg: "seed grading",
    seed_job_id: job.id,
    generation: reservation.dispatch_generation,
    ...outcome
  });
  return outcome;
}

async function dispatchWorkflow(
  adminSupabase: Admin,
  jobId: number,
  reservation: Extract<Reservation, { ok: true }>,
  deps: SeedGradingDeps
): Promise<SeedGradingOutcome> {
  const { dispatch_generation: generation, git_provider, repository, result_sha } = reservation;
  try {
    assertDispatchNotAborted(deps.signal);
    await (deps.startGrading ?? startGradingFromWorker)(
      git_provider,
      repository,
      result_sha,
      { kind: "seed", jobId, generation },
      deps.scope,
      deps.signal
    );
  } catch (e) {
    const status = isDefiniteDispatchRejection(e) ? "failed" : "dispatch_uncertain";
    return await settle(adminSupabase, jobId, generation, status, describe(e), deps);
  }
  // The run may have claimed the job already. This only moves `reserved` on, so it can't undo that.
  return await settle(adminSupabase, jobId, generation, "dispatched", null, deps);
}

/** Forgejo with the git worker's own account, the only one this process has. */
async function startGradingFromWorker(
  gitProvider: "github" | "forgejo",
  repository: string,
  sha: string,
  tagRef: GradingTagRef,
  scope?: Sentry.Scope,
  signal?: AbortSignal
): Promise<unknown> {
  if (gitProvider === "github") return await triggerWorkflow(repository, sha, "grade.yml", scope, tagRef, signal);
  let config;
  try {
    config = forgejoWorkerConfig();
    if (!config) throw new Error("Forgejo isn't configured on this deployment");
  } catch (e) {
    throw markPreDispatchError(e);
  }
  return await startForgejoGrading({ ...config, signal }, repository, sha, tagRef);
}

/**
 * An assignment without an autograder has no workflow to run. The edge function downloads the commit and creates the
 * submission, because this worker's --allow-net doesn't include the hosts that serve archives.
 */
async function requestPushDirect(
  adminSupabase: Admin,
  jobId: number,
  generation: number,
  deps: SeedGradingDeps
): Promise<SeedGradingOutcome> {
  const ended = (status: "failed" | "dispatch_uncertain", reason: string) =>
    settle(adminSupabase, jobId, generation, status, reason, deps);
  const url = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceRoleKey) return await ended("failed", "SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not set");
  // The service role key is enough for the function. The chart doesn't give the worker the shared secret.
  const secret = Deno.env.get("EDGE_FUNCTION_SECRET");
  if (deps.signal?.aborted) return await ended("failed", "The submission was aborted before it was requested");
  let response: Response;
  let body: Partial<SeedPushDirectResult> & { error?: unknown };
  try {
    const timeout = AbortSignal.timeout(PUSH_DIRECT_TIMEOUT_MS);
    response = await (deps.fetch ?? fetch)(`${url}/functions/v1/${SEED_PUSH_DIRECT_FUNCTION}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        ...(secret ? { "x-edge-function-secret": secret } : {})
      },
      body: JSON.stringify({ seed_job_id: jobId, generation }),
      signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout
    });
    const text = await response.text();
    try {
      body = JSON.parse(text) ?? {};
    } catch {
      body = {};
    }
  } catch (e) {
    return await ended("dispatch_uncertain", describe(e));
  }
  if (response.ok && body.status === "completed") return { outcome: "completed" };
  if (response.ok && body.status === "failed") {
    // The function has recorded this itself, unless it died in between. The first of the two writes stands.
    return await ended("failed", body.reason ?? "The submission could not be created");
  }
  const why = `${SEED_PUSH_DIRECT_FUNCTION} answered ${response.status}${typeof body.error === "string" ? `: ${body.error}` : ""}`;
  // 409 is the function's answer when the commit's submission is still being created by somebody else.
  const refused = response.status >= 400 && response.status < 500 && ![408, 409, 429].includes(response.status);
  return await ended(refused ? "failed" : "dispatch_uncertain", why);
}

async function settle(
  adminSupabase: Admin,
  jobId: number,
  generation: number,
  status: SeedDispatchRecord["status"],
  error: string | null,
  deps: SeedGradingDeps
): Promise<SeedGradingOutcome> {
  const record: SeedDispatchRecord = {
    kind: "record_dispatch_outcome",
    seed_job_id: jobId,
    dispatch_generation: generation,
    status,
    error
  };
  const recorded = await recordSeedDispatchOutcome(deps.outcomeClient ?? adminSupabase, record, deps);
  return {
    ...(status === "dispatched" ? { outcome: status } : { outcome: status, reason: error ?? "" }),
    ...(recorded === "unrecorded" ? { unrecorded: record } : {})
  };
}

const RECORD_DELAYS_MS = [250, 1000, 3000];

/**
 * Writes down how a dispatch ended. Never calls the host, and doesn't throw. `not_current` is Postgres's answer when the
 * run has claimed the job already or a newer generation has it: there is nothing left to record, and trying again
 * wouldn't change that. With `onlyIfUnclaimedSubmission` it is also the answer while another request is ingesting the
 * run's submission. `unrecorded` is a database error that outlasted every attempt.
 */
export async function recordSeedDispatchOutcome(
  adminSupabase: Admin,
  record: SeedDispatchRecord,
  deps: Pick<SeedGradingDeps, "scope" | "log" | "recordDelaysMs"> & { onlyIfUnclaimedSubmission?: boolean } = {}
): Promise<"recorded" | "not_current" | "unrecorded"> {
  const job = { p_seed_job_id: record.seed_job_id, p_generation: record.dispatch_generation };
  const delays = deps.recordDelaysMs ?? RECORD_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    let error: unknown;
    try {
      const answer =
        record.status === "dispatched"
          ? // function-grants: service-role
            await adminSupabase.rpc("seed_mark_grading_dispatched", job)
          : // function-grants: service-role
            await adminSupabase.rpc("seed_mark_grading_dispatch_outcome", {
              ...job,
              p_status: record.status,
              p_error: record.error ?? undefined,
              ...(deps.onlyIfUnclaimedSubmission ? { p_only_if_unclaimed_submission: true } : {})
            });
      if (!answer.error) return answer.data === false ? "not_current" : "recorded";
      error = answer.error;
    } catch (e) {
      error = e;
    }
    if (attempt >= delays.length) {
      deps.log?.({ msg: "seed grading outcome not recorded", ...record, record_error: describe(error) });
      Sentry.captureException(error, deps.scope);
      return "unrecorded";
    }
    await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
  }
}

/** A record that was read back from the queue, or null when it isn't one. */
export function parseSeedDispatchRecord(value: unknown): SeedDispatchRecord | null {
  const record = value as Partial<SeedDispatchRecord> | null | undefined;
  return record?.kind === "record_dispatch_outcome" &&
    Number.isSafeInteger(record.seed_job_id) &&
    Number.isSafeInteger(record.dispatch_generation) &&
    ["dispatched", "failed", "dispatch_uncertain"].includes(record.status ?? "")
    ? (record as SeedDispatchRecord)
    : null;
}

const describe = (e: unknown): string =>
  (e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e)).slice(0, 2000);
