import { parseFilteredReleaseResult, type SelfReviewMismatch } from "@/lib/selfReviewFilteredRelease";

/**
 * Runs one bulk release or unrelease RPC from Assignment Home and says what happened, keeping the
 * RPC's outcome apart from the table refresh that follows it. A release that committed is never
 * reported as "nothing was released" because the refresh afterwards failed.
 *
 *   done      the RPC answered with a row count; `refreshError` is set if the refresh then failed
 *   refused   the Self Review check found members outside the filter; nothing changed
 *   rejected  the database answered with an error, so the transaction rolled back
 *   unknown   no readable answer (network failure, gateway error, malformed reply): the grades may
 *             or may not have changed
 */
export type BulkReleaseOutcome =
  | { kind: "done"; affected: number; refreshError?: unknown }
  | { kind: "refused"; mismatches: SelfReviewMismatch[] }
  | { kind: "rejected"; error: { message: string; code?: string } }
  | { kind: "unknown"; error: unknown };

type RpcReply = { data: unknown; error: { message: string; code?: string } | null };

/**
 * An error the database itself returned: a SQLSTATE (five characters, such as 42501 or 55P03) or
 * a PostgREST PGRST code. Postgres rolls the call's transaction back before answering, so nothing
 * changed. Anything else (no code, as on a dropped connection or a 502 from the gateway) does not
 * say whether the call committed.
 */
export function isDatabaseRefusal(error: { code?: string } | null | undefined): boolean {
  const code = error?.code ?? "";
  return /^[0-9A-Z]{5}$/.test(code) || code.startsWith("PGRST");
}

export async function runBulkReleaseCall(params: {
  /** True for the *_if_self_review_matches RPCs, which answer { affected, mismatches }. */
  filtered: boolean;
  call: () => PromiseLike<RpcReply>;
  /** Reloads the table. Awaited after a release that committed, so its failure can be reported. */
  refresh: () => Promise<unknown> | undefined;
}): Promise<BulkReleaseOutcome> {
  const { filtered, call, refresh } = params;
  // Refreshes after a refusal or an unclear answer run in the background; their failure is
  // swallowed here so it cannot surface as an unhandled rejection or change the message.
  const refreshInBackground = () => {
    try {
      void Promise.resolve(refresh()).catch(() => undefined);
    } catch {
      // A refresh that throws synchronously changes nothing about the outcome either.
    }
  };

  let reply: RpcReply;
  try {
    reply = await call();
  } catch (error) {
    refreshInBackground();
    return { kind: "unknown", error };
  }
  if (reply.error) {
    refreshInBackground();
    return isDatabaseRefusal(reply.error)
      ? { kind: "rejected", error: reply.error }
      : { kind: "unknown", error: reply.error };
  }

  let affected: number;
  if (filtered) {
    let result;
    try {
      result = parseFilteredReleaseResult(reply.data);
    } catch (error) {
      refreshInBackground();
      return { kind: "unknown", error };
    }
    if (result.mismatches.length > 0) return { kind: "refused", mismatches: result.mismatches };
    affected = result.affected;
  } else {
    if (typeof reply.data !== "number" || !Number.isInteger(reply.data) || reply.data < 0) {
      refreshInBackground();
      return { kind: "unknown", error: new Error("Unexpected reply from the release: no row count") };
    }
    affected = reply.data;
  }

  try {
    await refresh();
  } catch (refreshError) {
    return { kind: "done", affected, refreshError };
  }
  return { kind: "done", affected };
}
