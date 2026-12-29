/**
 * The exam worker's lease on the message it is running (#1158).
 *
 * The bodies are the worker's own, moved here so a test can drive them with a fake client: the
 * SQL side (pgmq_public.set_vt_if_claimed refuses a stale read_ct) is covered against a real
 * database in tests/e2e/exam-worker-claim-db.spec.ts, and examWorkerLease.test.ts pins
 * that the worker calls that function, with its read_ct, on the schedule described below.
 */

// While a message runs, its visibility is held at LEASE_SECONDS and renewed, so a worker that dies
// mid-message hands it back about LEASE_SECONDS later rather than READ_VISIBILITY_SECONDS later
// (#1158). While renewals succeed, a healthy message is not redelivered however long it runs, up to
// the worker's own lifetime. The read still claims for READ_VISIBILITY_SECONDS, and the message
// keeps that window until a set_vt_if_claimed call succeeds. So a worker deployed before its
// migration behaves as before, and so does a worker that dies before its first call succeeds.
export const LEASE_SECONDS = 30;
// Calls are chained, not on an interval: each starts LEASE_RENEW_MS after the previous one returns,
// so two never overlap, and each is abandoned after LEASE_RPC_TIMEOUT_MS. After a success the lease
// survives about five calls that fail at once, or two that hang until the timeout.
export const LEASE_RENEW_MS = 5_000;
export const LEASE_RPC_TIMEOUT_MS = 5_000;

// "held": the lease now ends the requested number of seconds from now. "released": this reader no
// longer holds the message. It was archived, or another reader claimed it after our lease lapsed,
// and the update is conditional on our read_ct, so that reader's claim was left alone. "failed": an
// error, a timeout or an unexpected reply. An abandoned call may still commit, so a failure is
// never taken to mean the lease is unchanged. "missing": PostgREST does not know the function
// (PGRST202), so the call did not run: the migration is not applied, or this PostgREST replica has
// not reloaded its schema cache yet.
export type LeaseResult = "held" | "released" | "failed" | "missing";

/** The claim the lease is conditional on: pgmq's message id and its read count at our read. */
export type LeasedMessage = { msg_id: number; read_ct: number };

/** The part of the Supabase client the lease uses. */
export type LeaseClient = {
  schema(name: "pgmq_public"): {
    rpc(
      fn: "set_vt_if_claimed",
      args: { queue_name: string; msg_id: number; read_ct: number; vt: number }
    ): { abortSignal(signal: AbortSignal): PromiseLike<{ data: unknown; error: unknown }> };
  };
};

// What went wrong, for the warning: PostgREST errors carry code and message; a throw is an Error.
function describe(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object") {
    const { code, message } = e as { code?: unknown; message?: unknown };
    return [code, message].filter((x) => x !== undefined && x !== null && x !== "").join(" ") || JSON.stringify(e);
  }
  return String(e);
}

export async function setLease(
  client: LeaseClient,
  queue: string,
  msg: LeasedMessage,
  seconds: number,
  onFailure?: (reason: string) => void
): Promise<LeaseResult> {
  try {
    const { data, error } = await client
      .schema("pgmq_public")
      .rpc("set_vt_if_claimed", {
        queue_name: queue,
        msg_id: msg.msg_id,
        read_ct: msg.read_ct,
        vt: seconds
      })
      .abortSignal(AbortSignal.timeout(LEASE_RPC_TIMEOUT_MS));
    if (error && (error as { code?: unknown }).code === "PGRST202") {
      onFailure?.(describe(error));
      return "missing";
    }
    if (error || typeof data !== "boolean") {
      onFailure?.(error ? describe(error) : `unexpected reply ${JSON.stringify(data)}`);
      return "failed";
    }
    return data ? "held" : "released";
  } catch (e) {
    onFailure?.(describe(e));
    return "failed";
  }
}

/**
 * How this reader treats the claim, decided once, by the first lease call.
 * - "leased": the first call set the lease, or failed in a way that may have set it (a timeout can
 *   still commit). Every claim-checked write for this message must then go through its
 *   claim-checked function: falling back to the unchecked write would let a former holder act
 *   after only LEASE_SECONDS.
 * - "legacy": the first call did not run (PGRST202). The renewal chain stops, so the message keeps
 *   the read's own window (READ_VISIBILITY_SECONDS) for its whole life, as before #1158, and its
 *   writes may use the unchecked calls they used before. A later call cannot shorten it, because
 *   none is made; PostgREST replicas reload their schema caches at different times (ExamLease.tla,
 *   counterexample of the per-call fallback).
 */
export type ClaimMode = "leased" | "legacy";

export type Lease = {
  mode: ClaimMode;
  /** Stop renewing and wait for a call in flight; with seconds, then set the lease once to that. */
  release: (seconds?: number) => Promise<void>;
};

// Holds the claimed message on a LEASE_SECONDS lease until release is called or this reader no
// longer holds the message. Never throws. The chain runs even when a call fails, because a call
// that timed out may have committed a lease that then needs renewing. "released" is not logged:
// after our own archive it is expected. release() stops the chain and waits for any call in
// flight (at most LEASE_RPC_TIMEOUT_MS) before it resolves; with a number of seconds it then sets
// the lease once more, to that, best effort: a failure is logged, not retried (an abandoned call
// can still commit later and leave the shorter lease). `renewMs` is for tests; the worker uses
// LEASE_RENEW_MS.
export async function holdLease(
  client: LeaseClient,
  queue: string,
  msg: LeasedMessage,
  { renewMs = LEASE_RENEW_MS }: { renewMs?: number } = {}
): Promise<Lease> {
  let stopped = false;
  let warned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<LeaseResult> | undefined;
  const renew = async (): Promise<LeaseResult> => {
    let reason = "";
    inFlight = setLease(client, queue, msg, LEASE_SECONDS, (r) => (reason = r));
    const result = await inFlight;
    if (stopped || result === "released") return result;
    if (result !== "held" && !warned) {
      warned = true;
      // Once per message, with the cause: a timeout, a PostgREST error, or a reply that is not a
      // boolean. After the first call, PGRST202 is a replica whose schema cache is behind.
      console.warn(`exam-async-worker lease: set_vt_if_claimed failed for msg ${msg.msg_id} (${reason}); retrying`);
    }
    timer = setTimeout(renew, renewMs);
    return result;
  };
  const first = await renew();
  if (first === "missing") {
    stopped = true;
    clearTimeout(timer);
    console.warn(
      `exam-async-worker lease: set_vt_if_claimed is not available for msg ${msg.msg_id}; ` +
        `it keeps its read window and the unchecked writes`
    );
    return { mode: "legacy", release: async () => {} };
  }
  return {
    mode: "leased",
    release: async (seconds?: number) => {
      stopped = true;
      clearTimeout(timer);
      // Wait for a call in flight in both forms, so no lease call is still open once this returns:
      // none overlaps the worker's next read, outlives runBatch, or keeps a timer alive after a
      // test. Bounded by LEASE_RPC_TIMEOUT_MS, and setLease never throws.
      await inFlight;
      if (seconds === undefined) return;
      let reason = "";
      const result = await setLease(client, queue, msg, seconds, (r) => (reason = r));
      // "released" stays quiet: the row is gone or another reader holds it. A failure here means the
      // message may come back sooner than `seconds`, once its last lease ends; a call that timed out
      // may still have committed, so nothing more definite can be said.
      if (result === "failed" || result === "missing") {
        console.warn(
          `exam-async-worker lease: could not set msg ${msg.msg_id} back to ${seconds}s (${reason}); ` +
            `it may come back sooner, once its last lease ends`
        );
      }
    }
  };
}
