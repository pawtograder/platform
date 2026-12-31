/**
 * One writer at a time per student repository (docs/adr/git-worker-forgejo-and-repo-seeding.md §3).
 *
 * Handout syncs, repository seeds and collaborator updates run in different processes that reach
 * Postgres only through PostgREST, so no transaction lock can cover them. Each takes the
 * repository's row in `repository_git_leases` first. While a seed holds it, nobody else can change
 * who may read the repository, and no late handout sync can overwrite the seed's result.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";

export type GitLeaseOperation = "seed_repo_from_source" | "sync_repo_to_handout" | "sync_repo_permissions";

export const GIT_LEASE_TTL_SECONDS = 120;

/** Another job holds the repository. Nothing was changed, so the caller only has to try again. */
export class RepositoryLeaseBusyError extends Error {
  constructor(readonly repositoryId: number) {
    super(`Repository ${repositoryId} is being changed by another job. Try again in a minute.`);
    this.name = "RepositoryLeaseBusyError";
  }
}

export class RepositoryLeaseLostError extends Error {
  constructor(
    readonly repositoryId: number,
    options?: ErrorOptions
  ) {
    super(`The git lease on repository ${repositoryId} was lost before the work finished`, options);
    this.name = "RepositoryLeaseLostError";
  }
}

/** Seconds to wait before retrying a busy repository. Jittered so waiting jobs don't collide again. */
export function leaseRetryDelaySeconds(random: () => number = Math.random): number {
  return 10 + Math.floor(random() * 21);
}

export async function acquireRepositoryLease(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  ownerToken: string,
  operation: GitLeaseOperation,
  opts: { ttlSeconds?: number; seedJobId?: number } = {}
): Promise<boolean> {
  // function-grants: service-role
  const { data, error } = await adminSupabase.rpc("acquire_repository_git_lease", {
    p_repository_id: repositoryId,
    p_owner_token: ownerToken,
    p_operation: operation,
    p_ttl_seconds: opts.ttlSeconds ?? GIT_LEASE_TTL_SECONDS,
    ...(opts.seedJobId === undefined ? {} : { p_seed_job_id: opts.seedJobId })
  });
  if (error) throw error;
  return data === true;
}

export async function renewRepositoryLease(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  ownerToken: string,
  ttlSeconds: number = GIT_LEASE_TTL_SECONDS,
  signal?: AbortSignal
): Promise<boolean> {
  // function-grants: service-role
  const call = adminSupabase.rpc("renew_repository_git_lease", {
    p_repository_id: repositoryId,
    p_owner_token: ownerToken,
    p_ttl_seconds: ttlSeconds
  });
  const { data, error } = await (signal ? call.abortSignal(signal) : call);
  if (error) throw error;
  return data === true;
}

/** Never throws: an unreleased lease expires by itself, and the work it covered is already done. */
export async function releaseRepositoryLease(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  ownerToken: string
): Promise<void> {
  try {
    // function-grants: service-role
    const { error } = await adminSupabase.rpc("release_repository_git_lease", {
      p_repository_id: repositoryId,
      p_owner_token: ownerToken
    });
    if (error) throw error;
  } catch (e) {
    const why = e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e);
    console.warn(`Could not release the git lease on repository ${repositoryId}; it will expire: ${why}`);
  }
}

export interface HeldRepositoryLease {
  ownerToken: string;
  /** Aborts when the lease is lost, or shortly before it expires. Work that writes to the repository must stop then. */
  signal: AbortSignal;
  /** Throws `RepositoryLeaseLostError` once the lease is lost or about to expire. Call it right before each write. */
  assertHeld(): void;
}

/** What a writer needs to know about the lease it works under. */
export type LeaseGuard = Pick<HeldRepositoryLease, "signal" | "assertHeld">;

/** Runs one remote write: not without the lease, and not reported as done when the lease went away during it. */
export async function writeUnderLease<T>(lease: LeaseGuard | undefined, write: () => Promise<T>): Promise<T> {
  lease?.assertHeld();
  const result = await write();
  lease?.assertHeld();
  return result;
}

/** The parts of an Octokit client that `octokitUnderLease` guards. */
interface OctokitLike {
  // deno-lint-ignore no-explicit-any
  request: (route: any, params?: any) => Promise<any>;
  // deno-lint-ignore no-explicit-any
  graphql?: (query: any, variables?: any) => Promise<any>;
}

/**
 * `octokit` with every request bound to the lease: none starts without it, one in flight is aborted when it is lost,
 * and a write that outlived it throws. Without a lease, `octokit` itself. `paginate` and `auth` are not guarded.
 */
export function octokitUnderLease<T extends object>(octokit: T, lease: LeaseGuard | undefined): T {
  if (!lease) return octokit;
  const client = octokit as unknown as OctokitLike;
  const bound = (params?: { request?: object }) => ({
    ...params,
    request: { ...params?.request, signal: lease.signal }
  });
  return Object.assign(Object.create(octokit), {
    request: async (route: string, params?: { request?: object }) => {
      const send = () => client.request(route, bound(params));
      if (!/^(GET|HEAD) /i.test(route)) return await writeUnderLease(lease, send);
      lease.assertHeld();
      return await send();
    },
    graphql: (query: string, variables?: { request?: object }) =>
      writeUnderLease(lease, () => client.graphql!(query, bound(variables)))
  });
}

/** How long before the lease expires its work is stopped, so that a write already sent can still land inside it. */
export function leaseSafetyMarginMs(ttlSeconds: number): number {
  return Math.min(10_000, ttlSeconds * 100);
}

/**
 * Takes the repository's lease and renews it until `release`, which the caller must reach in a `finally`.
 * Null when somebody else holds it, or when the repository's row is gone.
 *
 * The lease counts from when a request was sent, not from its answer, so this process never believes in it for
 * longer than the database does. A timer that no renewal can hold up ends it at that deadline.
 */
export async function holdRepositoryLease(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  operation: GitLeaseOperation,
  opts: { ttlSeconds?: number; renewEveryMs?: number } = {}
): Promise<(HeldRepositoryLease & { release: () => Promise<void> }) | null> {
  const ttlSeconds = opts.ttlSeconds ?? GIT_LEASE_TTL_SECONDS;
  const usableMs = ttlSeconds * 1000 - leaseSafetyMarginMs(ttlSeconds);
  const ownerToken = crypto.randomUUID();
  let deadline = Date.now() + usableMs;
  if (!(await acquireRepositoryLease(adminSupabase, repositoryId, ownerToken, operation, { ttlSeconds }))) {
    return null;
  }
  const lost = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout>;
  const lose = () => {
    clearInterval(renewTimer);
    clearTimeout(deadlineTimer);
    if (!lost.signal.aborted) lost.abort(new RepositoryLeaseLostError(repositoryId));
  };
  const armDeadline = () => {
    clearTimeout(deadlineTimer);
    deadlineTimer = setTimeout(lose, Math.max(0, deadline - Date.now()));
  };
  let renewing = false;
  let released = false;
  const renewTimer = setInterval(
    async () => {
      if (renewing) return;
      renewing = true;
      const sentAt = Date.now();
      try {
        const signal = AbortSignal.timeout(15_000);
        const renewed = await renewRepositoryLease(adminSupabase, repositoryId, ownerToken, ttlSeconds, signal);
        // An answer that arrives after the deadline doesn't bring the lease back: its work was already stopped.
        if (released || lost.signal.aborted) return;
        if (!renewed) return lose();
        deadline = sentAt + usableMs;
        armDeadline();
      } catch {
        // Unknown, so keep trying. The deadline ends the lease if no renewal succeeds in time.
      } finally {
        renewing = false;
      }
    },
    opts.renewEveryMs ?? (ttlSeconds * 1000) / 3
  );
  armDeadline();
  return {
    ownerToken,
    signal: lost.signal,
    assertHeld: () => {
      // The clock too: a blocked event loop runs the timer late.
      if (Date.now() >= deadline) lose();
      if (lost.signal.aborted) throw new RepositoryLeaseLostError(repositoryId);
    },
    release: async () => {
      released = true;
      clearInterval(renewTimer);
      clearTimeout(deadlineTimer);
      await releaseRepositoryLease(adminSupabase, repositoryId, ownerToken);
    }
  };
}

/**
 * Runs `work` while holding the repository's lease. Throws `RepositoryLeaseBusyError`, without
 * running `work`, when somebody else holds it, and `RepositoryLeaseLostError` when the lease was lost before
 * `work` ended, whatever `work` returned or threw.
 */
export async function withRepositoryLease<T>(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  operation: GitLeaseOperation,
  work: (lease: HeldRepositoryLease) => Promise<T>,
  opts: { ttlSeconds?: number; renewEveryMs?: number } = {}
): Promise<T> {
  const lease = await holdRepositoryLease(adminSupabase, repositoryId, operation, opts);
  if (lease === null) throw new RepositoryLeaseBusyError(repositoryId);
  try {
    const result = await work(lease);
    lease.assertHeld();
    return result;
  } catch (e) {
    if (e instanceof RepositoryLeaseLostError || !lease.signal.aborted) throw e;
    throw new RepositoryLeaseLostError(repositoryId, { cause: e });
  } finally {
    await lease.release();
  }
}

/**
 * Runs a permission sync under the repository's lease, for a caller that isn't a queued job. `sync`
 * must read who has access itself, so that it reads it under the lease, and must check the lease before each write.
 * Waits a few seconds for a busy repository, then queues a permission sync and throws `RepositoryLeaseBusyError`.
 * A lease lost during the sync queues one too, because the sync may have been half done.
 */
export async function syncPermissionsUnderLease<T>(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  sync: (lease: HeldRepositoryLease) => Promise<T>,
  { attempts = 3, waitMs = 2000 }: { attempts?: number; waitMs?: number } = {}
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withRepositoryLease(adminSupabase, repositoryId, "sync_repo_permissions", sync);
    } catch (e) {
      const lost = e instanceof RepositoryLeaseLostError;
      if (!lost && !(e instanceof RepositoryLeaseBusyError)) throw e;
      if (lost || attempt >= attempts) {
        // function-grants: service-role
        const { error } = await adminSupabase.rpc("enqueue_sync_repo_permissions_for_repo", {
          p_repo_id: repositoryId
        });
        if (error) console.error(`Could not queue a permission sync for repository ${repositoryId}:`, error);
        throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}
