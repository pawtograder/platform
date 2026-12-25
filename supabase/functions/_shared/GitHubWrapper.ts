import { decode, verify } from "https://deno.land/x/djwt@v3.0.2/mod.ts";
import { bottleneckRedisOptions, getBottleneckConnection } from "./Redis.ts";
import { createAppAuth } from "npm:@octokit/auth-app";
import { throttling } from "npm:@octokit/plugin-throttling";
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import Bottleneck from "https://esm.sh/bottleneck?target=deno";
import { App, Endpoints, Octokit, RequestError } from "npm:octokit";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { gradingTagForSha, type GradingTagRef, markPreDispatchError } from "./GradingTag.ts";
import { JobTokenRejectedError, SecurityError } from "./HandlerUtils.ts";

// Structured error used to signal Octokit secondary rate limit back to callers
export class SecondaryRateLimitError extends Error {
  retryAfter?: number;
  scopeKey?: string;
  constructor(retryAfter?: number, scopeKey?: string) {
    super("SecondaryRateLimit");
    this.name = "SecondaryRateLimitError";
    this.retryAfter = retryAfter;
    this.scopeKey = scopeKey;
  }
}

export class PrimaryRateLimitError extends Error {
  retryAfter?: number;
  scopeKey?: string;
  constructor(retryAfter?: number, scopeKey?: string) {
    super("PrimaryRateLimit");
    this.name = "PrimaryRateLimitError";
    this.retryAfter = retryAfter;
    this.scopeKey = scopeKey;
  }
}

/**
 * A deterministic failure that retrying cannot fix. The async worker treats these specially: it
 * records the reason, sends the job straight to the DLQ, and deliberately does NOT trip the shared
 * circuit breaker (which is reserved for systemic failures like rate limits and outages). Without
 * that distinction one bad row burns all 6 retries and re-opens the method circuit each time,
 * slowing every other job for the same org — most visibly during a class import, when the whole
 * roster is enqueued at once.
 */
export class NonRetryableGitHubError extends Error {}

/**
 * Deterministic, non-retryable repo-creation failure — e.g. the template/source repo is empty or
 * missing, so no amount of retrying will produce a populated student repo. The worker also records
 * the reason on the repository row.
 */
export class NonRetryableRepoError extends NonRetryableGitHubError {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableRepoError";
  }
}

/**
 * The repository we were asked to operate on is not on GitHub at all. Distinct from a bare 404,
 * which on a freshly-created repo usually means read-after-create replication lag and IS worth
 * retrying: this error is only raised once a direct `GET /repos/{owner}/{repo}` has confirmed the
 * repo is really gone. Someone deleted it out of band, or the row was left behind when the repo was
 * renamed. Either way the row no longer describes anything, so the worker records the reason and
 * clears `is_github_ready` rather than retrying.
 */
export class RepositoryMissingError extends NonRetryableGitHubError {
  readonly fullName: string;
  constructor(fullName: string) {
    super(
      `Repository ${fullName} does not exist on GitHub. It was deleted or renamed outside Pawtograder, so there is nothing to sync.`
    );
    this.name = "RepositoryMissingError";
    this.fullName = fullName;
  }
}

/**
 * The repo 404s and we cannot attribute it: the installation is scoped to selected repositories, so
 * this is either a deleted repo or a live one we were never granted. Sibling of
 * RepositoryMissingError, and the distinction is exactly what we are allowed to DO about it.
 *
 * Both are per-repo failures, so neither should trip the org-wide circuit breaker or spend the
 * retry ladder — nothing about one repo says the org is unhealthy. Only RepositoryMissingError
 * carries proof of deletion, so only it may park the row; this one leaves `repositories` untouched,
 * because the row may be perfectly correct and the problem ours.
 */
export class RepositoryUnreadableError extends NonRetryableGitHubError {
  readonly fullName: string;
  constructor(fullName: string) {
    super(
      `Repository ${fullName} returned 404 and this installation is scoped to selected repositories, so it is either deleted or not granted to us. Cannot sync it, and cannot safely conclude it is gone.`
    );
    this.name = "RepositoryUnreadableError";
    this.fullName = fullName;
  }
}

/**
 * The GitHub login we have on file for a user doesn't exist, and we couldn't recover a current one
 * from the numeric account id we stored when they linked their account (see
 * `reresolveMissingGitHubLogin`). Either the account was deleted or the username was never really
 * theirs — a typo at enrollment. Someone has to correct the username; retrying won't.
 */
export class NonRetryableUserError extends NonRetryableGitHubError {
  readonly githubUsername: string;
  constructor(message: string, githubUsername: string) {
    super(message);
    this.name = "NonRetryableUserError";
    this.githubUsername = githubUsername;
  }
}

import { Buffer } from "node:buffer";
import { Database } from "./SupabaseTypes.d.ts";
import {
  BRANCH_PROTECTION_RULESET_NAME,
  type BranchProtectionConfig,
  DEFAULT_BRANCH_PROTECTION,
  isBranchProtectionUnsupportedError,
  planBranchProtectionAction,
  requestsNoBranchProtection
} from "./branchProtection.ts";
import { isInvitationStale } from "./orgInviteWindow.ts";
import { createHash } from "node:crypto";
import { FileListing } from "./FunctionTypes.d.ts";
import { UserVisibleError } from "./HandlerUtils.ts";
import { attachSnapshotToScope, countStep, StepTimings, type StepTimingsSnapshot, timeStep } from "./stepTimings.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "./requestScopedAuthOptions.ts";

const adminsThatShouldNotBeListedAsAdmins = ["smaran-teja", "jonathantarun", "ricksva", "jondenman", "tsrats"];
/**
 * Retry utility with exponential backoff for GitHub API calls
 */
async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  maxRetries: number = 3,
  baseDelayMs: number = 1000,
  scope?: Sentry.Scope,
  signal?: AbortSignal
): Promise<T> {
  let lastError: Error;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Operation aborted");
    }
    try {
      const result = await operation();

      // Log successful retry if this wasn't the first attempt
      if (attempt > 0) {
        scope?.setContext("retry_success", {
          attempt,
          total_attempts: attempt + 1,
          operation: "github_api_retry"
        });
        Sentry.addBreadcrumb({
          message: `GitHub API retry succeeded on attempt ${attempt + 1}`,
          level: "info",
          data: { attempt, total_attempts: attempt + 1 }
        });
      }

      return result;
    } catch (error: unknown) {
      lastError = error as Error;

      // Check if this is an error we should retry (404 or "Git Repository is empty")
      const is404 = error instanceof RequestError && error.status === 404;
      const isGitRepoEmpty = error instanceof Error && error.message?.toLowerCase().includes("git repository is empty");
      const shouldRetry = is404 || isGitRepoEmpty;

      if (!shouldRetry || attempt === maxRetries) {
        // Don't retry for non-retryable errors or if we've exhausted retries
        if (attempt > 0) {
          scope?.setContext("retry_failed", {
            final_attempt: attempt + 1,
            total_attempts: attempt + 1,
            error_status: error instanceof RequestError ? error.status : "unknown",
            error_message: error instanceof Error ? error.message : String(error),
            operation: "github_api_retry"
          });
          Sentry.captureException(error, {
            tags: {
              operation: "github_api_retry_failed",
              attempts: attempt + 1,
              error_type: is404 ? "404_not_found" : isGitRepoEmpty ? "git_repo_empty" : "other"
            }
          });
        }
        throw error;
      }

      // Calculate delay with exponential backoff
      const delayMs = baseDelayMs * Math.pow(2, attempt);

      scope?.setContext("retry_attempt", {
        attempt: attempt + 1,
        next_delay_ms: delayMs,
        error_status: error instanceof RequestError ? error.status : "unknown",
        error_reason: is404 ? "404" : "git_repo_empty",
        operation: "github_api_retry"
      });

      Sentry.addBreadcrumb({
        message: `GitHub API ${is404 ? "404" : "Git Repository is empty"} error, retrying in ${delayMs}ms (attempt ${attempt + 1}/${maxRetries + 1})`,
        level: "warning",
        data: {
          attempt: attempt + 1,
          delay_ms: delayMs,
          error_status: error instanceof RequestError ? error.status : "unknown",
          error_reason: is404 ? "404" : "git_repo_empty",
          error_message: error instanceof Error ? error.message : String(error)
        }
      });

      console.log(
        `GitHub API ${is404 ? "404" : "Git Repository is empty"} error, retrying in ${delayMs}ms (attempt ${attempt + 1}/${maxRetries + 1}):`,
        error instanceof Error ? error.message : String(error)
      );

      // Wait before retrying (waking up immediately if the lease/caller aborts)
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error("Operation aborted"));
            return;
          }
          const onAbort = () => {
            clearTimeout(timerId);
            reject(signal.reason instanceof Error ? signal.reason : new Error("Operation aborted"));
          };
          const timerId = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, delayMs);
          signal.addEventListener("abort", onAbort, { once: true });
        });
      } else {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  throw lastError!;
}

const createContentLimiters = new Map<string, Bottleneck>();

function buildRedisBottleneck(
  id: string,
  opts: { reservoir: number; maxConcurrent: number; reservoirRefreshAmount: number; reservoirRefreshInterval: number },
  clearDatastore: boolean
): Bottleneck {
  // bottleneckRedisOptions picks ioredis (REDIS_URL) or the Upstash
  // adapter (UPSTASH_REDIS_REST_*) automatically. Callers of this
  // helper currently assume at least one is configured — the
  // getCreateContentLimiter path is only invoked when Redis-backed
  // limiting is desired, so falling through to "no Redis" would defeat
  // the purpose. Throw to surface mis-configuration loudly.
  const redisOpts = bottleneckRedisOptions();
  if (!redisOpts) {
    throw new Error("buildRedisBottleneck called without REDIS_URL or UPSTASH_REDIS_REST_URL+TOKEN");
  }
  return new Bottleneck({
    id,
    ...opts,
    timeout: 600000,
    clearDatastore,
    ...redisOpts
  });
}

/**
 * Backstop for a settings key that goes missing under this limiter: rebuild it and move the cache
 * entry over, dropping whatever was waiting on the dead one.
 *
 * Kept, but it should no longer fire. `installBottleneckLuaErrorNormalizer` (Redis.ts) now lets
 * Bottleneck recognise SETTINGS_KEY_NOT_FOUND again, so the datastore re-inits and retries the
 * script in place — no rotation, and nothing dropped. This runs only if that recovery is itself
 * defeated, which is how it read before the reply prefix was understood.
 */
function withSettingsKeyRecovery(
  limiter: Bottleneck,
  id: string,
  opts: { reservoir: number; maxConcurrent: number; reservoirRefreshAmount: number; reservoirRefreshInterval: number },
  cache: Map<string, Bottleneck>,
  cacheKey: string
): void {
  limiter.on("error", (err: Error) => {
    if (!String(err).includes("SETTINGS_KEY_NOT_FOUND")) {
      console.error(`[rate-limiter] ${id}:`, err);
      return;
    }
    if (cache.get(cacheKey) !== limiter) {
      return;
    }
    console.warn(`[rate-limiter] Settings keys missing for ${id}, reinitializing`);
    const rotateMessage = `[${id}] SETTINGS_KEY_ROTATED after SETTINGS_KEY_NOT_FOUND; retry via getCreateContentLimiter`;
    const fresh = buildRedisBottleneck(id, opts, true);
    withSettingsKeyRecovery(fresh, id, opts, cache, cacheKey);
    cache.set(cacheKey, fresh);
    void limiter
      .stop({
        dropWaitingJobs: true,
        dropErrorMessage: rotateMessage,
        enqueueErrorMessage: rotateMessage
      })
      .then(() => {
        limiter.disconnect();
      })
      .catch((e: unknown) => {
        console.error(`[rate-limiter] stop/disconnect after SETTINGS_KEY rotation failed for ${id}:`, e);
        try {
          limiter.disconnect();
        } catch {
          /* ignore */
        }
      });
  });
}

/**
 * GitHub limits the number of content-creating requests per organization per-minute and per-hour
 * This includes repository creation and organization invitations (same rate limit bucket)
 * @param org GitHub organization
 * @returns Bottleneck limiter instance
 */
export function getCreateContentLimiter(org: string): Bottleneck {
  const key = org || "unknown";
  const existing = createContentLimiters.get(key);
  if (existing) return existing;
  const id = `create_content:${key}:${Deno.env.get("GITHUB_APP_ID") || ""}`;
  const opts = { reservoir: 40, maxConcurrent: 40, reservoirRefreshAmount: 40, reservoirRefreshInterval: 60_000 };
  let limiter: Bottleneck;
  // Use the shared Redis store whenever ANY backend is configured — REDIS_URL
  // first, then Upstash — which is exactly what bottleneckRedisOptions() (and
  // buildRedisBottleneck below) already encode. Gating on UPSTASH_* SPECIFICALLY
  // made this fall back to a LOCAL per-isolate limiter on REDIS_URL-only
  // deployments, so each of the N edge replicas independently granted the full
  // 40/min content quota → real GitHub secondary-rate-limit risk under load.
  if (bottleneckRedisOptions()) {
    limiter = buildRedisBottleneck(id, opts, false);
    withSettingsKeyRecovery(limiter, id, opts, createContentLimiters, key);
  } else {
    console.log("No Redis backend (REDIS_URL or UPSTASH_*) found, using local create-content limiter");
    Sentry.captureMessage("No Redis backend (REDIS_URL or UPSTASH_*) found, using local create-content limiter");
    limiter = new Bottleneck({ id, ...opts });
  }
  createContentLimiters.set(key, limiter);
  return limiter;
}

export type ListCommitsResponse = Endpoints["GET /repos/{owner}/{repo}/commits"]["response"];
export type GetCommitResponse = Endpoints["GET /repos/{owner}/{repo}/commits/{ref}"]["response"];
export type GetPullRequestResponse = Endpoints["GET /repos/{owner}/{repo}/pulls/{pull_number}"]["response"];
export type GitHubOIDCToken = {
  jti: string;
  sub: string;
  aud: string;
  ref: string;
  sha: string;
  repository: string;
  repository_owner: string;
  repository_owner_id: string;
  run_id: string;
  run_number: string;
  run_attempt: string;
  repository_visibility: string;
  repository_id: string;
  actor_id: string;
  actor: string;
  workflow: string;
  head_ref: string;
  base_ref: string;
  event_name: string;
  ref_protected: string;
  ref_type: string;
  workflow_ref: string;
  workflow_sha: string;
  job_workflow_ref: string;
  job_workflow_sha: string;
  runner_environment: string;
  enterprise_id: string;
  enterprise: string;
  iss: string;
  nbf: number;
  exp: number;
  iat: number;
};

const app = new App({
  authStrategy: createAppAuth,
  appId: Deno.env.get("GITHUB_APP_ID") || -1,
  privateKey: Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "",
  oauth: {
    clientId: Deno.env.get("GITHUB_OAUTH_CLIENT_ID") || "",
    clientSecret: Deno.env.get("GITHUB_OAUTH_CLIENT_SECRET") || ""
  },
  webhooks: {
    secret: Deno.env.get("GITHUB_WEBHOOK_SECRET") || "secret"
  }
});
const installations: {
  orgName: string;
  id: number;
  octokit: Octokit;
}[] = [];
const MyOctokit = Octokit.plugin(throttling);

// The GitHub App's URL slug, used to build the install URL we hand instructors
// when an upstream/handout repo lives in an org where the app isn't installed.
// Prefer the explicit env var; fall back to GET /app (app-JWT auth) once.
let cachedAppSlug: string | undefined;
export async function getAppSlug(scope?: Sentry.Scope): Promise<string | undefined> {
  const fromEnv = Deno.env.get("GITHUB_APP_SLUG");
  if (fromEnv) {
    return fromEnv;
  }
  if (cachedAppSlug !== undefined) {
    return cachedAppSlug;
  }
  try {
    const { data } = await app.octokit.request("GET /app");
    cachedAppSlug = data?.slug ?? "";
    return cachedAppSlug || undefined;
  } catch (e) {
    Sentry.captureException(e, scope);
    return undefined;
  }
}

// Resolve an org's numeric account id. GitHub App install deep-links take a
// `target_id` query parameter that must be the numeric account id, not the org
// login — so callers building an install URL need this. App-JWT auth; cached.
const orgIdCache = new Map<string, number | undefined>();
export async function getOrgId(org: string, scope?: Sentry.Scope): Promise<number | undefined> {
  if (orgIdCache.has(org)) {
    return orgIdCache.get(org);
  }
  try {
    const { data } = await app.octokit.request("GET /orgs/{org}", { org });
    const id = typeof data?.id === "number" ? data.id : undefined;
    orgIdCache.set(org, id);
    return id;
  } catch (e) {
    Sentry.captureException(e, scope);
    orgIdCache.set(org, undefined);
    return undefined;
  }
}

/**
 * Is this a repository name the GitHub helpers here can actually use — exactly `owner/name`?
 *
 * `getOctoKit`, `getFileFromRepo` and `getDefaultBranchHeadSha` all take the first two
 * slash-separated components and pass them straight to the API, so `owner/name/extra` silently
 * targets `owner/name`, and `/name`, `owner/` or `/` build a request with an empty owner or repo.
 * A merely-present slash (the check this replaces at the callers) accepts all four.
 *
 * Same shape as the "owner/repo" validation `admin_upsert_github_org` applies to the template repo
 * defaults, deliberately: these values come from the same kind of admin-typed form field.
 */
export function isValidRepoFullName(repo: unknown): repo is string {
  return typeof repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(repo);
}

export async function getOctoKitAndInstallationID(repoOrOrgName: string, scope?: Sentry.Scope) {
  const org = repoOrOrgName.includes("/") ? repoOrOrgName.split("/")[0] : repoOrOrgName;
  const octokit = await getOctoKit(repoOrOrgName, scope);
  const installationId = installations.find((i) => i.orgName.toLowerCase() === org.toLowerCase())?.id;
  return { octokit, installationId };
}
export async function getOctoKit(repoOrOrgName: string, scope?: Sentry.Scope) {
  const org = repoOrOrgName.includes("/") ? repoOrOrgName.split("/")[0] : repoOrOrgName;
  scope?.addBreadcrumb({
    message: `Getting Octokit for ${org}`,
    category: "github",
    level: "info"
  });
  if (installations.length === 0) {
    // Back the GitHub API throttle with the SAME shared Redis connection every
    // limiter uses (getBottleneckConnection), so the throttle coordinates the
    // GitHub rate limit across the 12-20 edge replicas and lands
    // `b_pawtograder-production_*` state in Redis for the metrics function —
    // without opening yet another connection pair. Undefined when no backend is
    // configured (@octokit/plugin-throttling then falls back to a local limiter).
    const connection: Bottleneck.IORedisConnection | undefined = getBottleneckConnection() ?? undefined;
    const _installations = await app.octokit.request("GET /app/installations");
    _installations.data.forEach((i) => {
      const orgLogin = i.account?.login || "";
      installations.push({
        orgName: orgLogin,
        id: i.id,
        octokit: new MyOctokit({
          authStrategy: createAppAuth,
          auth: {
            appId: Deno.env.get("GITHUB_APP_ID") || -1,
            privateKey: Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "",
            installationId: i.id
          },
          throttle: {
            connection,
            id: "pawtograder-production",
            Bottleneck,
            onRateLimit: (retryAfter: number) => {
              Sentry.captureMessage("PrimaryRateLimit detected for request, not retrying (worker will backoff)", scope);
              // Do not retry here; let the request fail with RequestError so worker can handle
              return false;
            },
            onSecondaryRateLimit: (retryAfter: number) => {
              Sentry.captureMessage("SecondaryRateLimit detected for request, not retrying", scope);
              // Do not retry here; let the request fail with RequestError so worker can detect & requeue
              return false;
            }
          }
        })
      });
    });
  }
  const ret = installations.find((i) => i.orgName.toLowerCase() === org.toLowerCase())?.octokit;
  if (ret) {
    return ret;
  }
  return undefined;
}
/** Permissions a scoped installation token may ask for, as `POST .../access_tokens` names them. */
export type InstallationTokenPermissions = {
  contents?: "read" | "write";
  pull_requests?: "read" | "write";
  /** GitHub offers only "write" for this one. */
  workflows?: "write";
};

/** A scoped installation token and when GitHub expires it (at most an hour after minting). */
export interface ScopedInstallationToken {
  token: string;
  expiresAt: string;
}

/**
 * The request behind `getScopedInstallationToken`, with the App client passed in so a test can
 * read exactly what is asked for.
 *
 * `repositories` takes repository NAMES, not `owner/name`: the installation already fixes the
 * owner, and GitHub refuses the whole request with a 422 if any name is not granted to it.
 */
export async function requestScopedInstallationToken(
  appOctokit: Pick<Octokit, "request">,
  installationId: number,
  repositories: readonly string[],
  permissions: InstallationTokenPermissions
): Promise<ScopedInstallationToken> {
  const { data } = await appOctokit.request("POST /app/installations/{installation_id}/access_tokens", {
    installation_id: installationId,
    repositories: [...repositories],
    permissions
  });
  return { token: data.token, expiresAt: data.expires_at };
}

const scopedInstallationIdCache = new Map<string, number>();

function statusOfError(error: unknown): number | undefined {
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status: unknown }).status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return undefined;
}

async function fetchInstallationIdForOrg(
  appOctokit: Pick<Octokit, "request">,
  org: string
): Promise<number | undefined> {
  try {
    const { data } = await appOctokit.request("GET /orgs/{org}/installation", { org });
    return data.id;
  } catch (error) {
    if (statusOfError(error) !== 404) throw error;
  }
  try {
    const { data } = await appOctokit.request("GET /users/{username}/installation", { username: org });
    return data.id;
  } catch (error) {
    if (statusOfError(error) !== 404) throw error;
    return undefined;
  }
}

/**
 * Resolves `org`'s GitHub App installation ID directly (avoiding the unpaginated, never-refreshed
 * `GET /app/installations` startup cache), caches it per org, and mints a scoped installation
 * token. If a cached installation ID returns 404 on token creation (e.g. after the App is
 * uninstalled and reinstalled on a long-lived worker), refreshes the ID once and retries.
 */
export async function resolveScopedInstallationToken(
  appOctokit: Pick<Octokit, "request">,
  org: string,
  repositories: readonly string[],
  permissions: InstallationTokenPermissions,
  cache: Map<string, number> = scopedInstallationIdCache
): Promise<ScopedInstallationToken> {
  const key = org.toLowerCase();
  let installationId = cache.get(key);
  const fromCache = installationId !== undefined;
  if (installationId === undefined) {
    installationId = await fetchInstallationIdForOrg(appOctokit, org);
    if (installationId === undefined) {
      throw new MissingInstallationError(`No GitHub installation found for organization ${org}`, org);
    }
    cache.set(key, installationId);
  }
  try {
    return await requestScopedInstallationToken(appOctokit, installationId, repositories, permissions);
  } catch (error) {
    if (!fromCache || statusOfError(error) !== 404) throw error;
    cache.delete(key);
    const freshId = await fetchInstallationIdForOrg(appOctokit, org);
    if (freshId === undefined) {
      throw new MissingInstallationError(`No GitHub installation found for organization ${org}`, org);
    }
    cache.set(key, freshId);
    if (freshId === installationId) throw error;
    return await requestScopedInstallationToken(appOctokit, freshId, repositories, permissions);
  }
}

/**
 * Mints an installation token limited to `repositories` (names within `org`) and `permissions`
 * (docs/operations/handout-sync-worker.md). The handout sync gives each job one of these, so a
 * leaked token reaches two repositories for at most an hour instead of the whole org.
 *
 * Never cached: a token is per job by design. Installation IDs are resolved per org directly via
 * `GET /orgs/{org}/installation` and refreshed on 404 so long-lived workers stay current across
 * new installs, reinstalls, and >100-org deployments.
 */
export async function getScopedInstallationToken(
  org: string,
  repositories: readonly string[],
  permissions: InstallationTokenPermissions,
  scope?: Sentry.Scope
): Promise<ScopedInstallationToken> {
  scope?.setTag("github_operation", "create_scoped_installation_token");
  for (const name of repositories) {
    if (!name || name.includes("/")) {
      throw new Error(
        `getScopedInstallationToken takes repository names without an owner, got ${JSON.stringify(name)}`
      );
    }
  }
  return await resolveScopedInstallationToken(app.octokit, org, repositories, permissions);
}

/**
 * An Octokit authenticated with a token minted by `getScopedInstallationToken`, throttled the
 * same way as the per-installation clients `getOctoKit` builds: a rate limit fails the request
 * instead of sleeping in it, so the worker backs off.
 */
export function octokitForInstallationToken(token: string, scope?: Sentry.Scope): Octokit {
  return new MyOctokit({
    auth: token,
    throttle: {
      connection: getBottleneckConnection() ?? undefined,
      id: "pawtograder-production",
      Bottleneck,
      onRateLimit: () => {
        Sentry.captureMessage("PrimaryRateLimit detected for request, not retrying (worker will backoff)", scope);
        return false;
      },
      onSecondaryRateLimit: () => {
        Sentry.captureMessage("SecondaryRateLimit detected for request, not retrying", scope);
        return false;
      }
    }
  });
}

/**
 * List the GitHub orgs the App is currently installed on, plus the URL an admin
 * can use to install it on a new org. Authenticated as the App itself (not an
 * installation). Used by the create-class admin form to offer a dropdown of
 * valid orgs instead of a free-text box.
 */
export async function listAppInstallations(scope?: Sentry.Scope): Promise<{
  orgs: { login: string; installationId: number }[];
  installUrl: string;
}> {
  scope?.setTag("github_operation", "list_app_installations");
  // Fetch all installations (the App can be installed on >100 orgs, so paginate
  // rather than capping at one page) and the App slug for the install URL
  // concurrently — the two requests are independent.
  const [installations, appResp] = await Promise.all([
    app.octokit.paginate("GET /app/installations", { per_page: 100 }),
    app.octokit.request("GET /app").catch((e) => {
      scope?.addBreadcrumb({ message: "Failed to resolve GitHub App slug", category: "github", level: "warning" });
      console.error("Failed to resolve GitHub App slug for install URL", e);
      return null;
    })
  ]);
  const orgs = installations
    .map((i) => ({ login: i.account?.login ?? "", installationId: i.id }))
    .filter((o) => o.login !== "")
    .sort((a, b) => a.login.localeCompare(b.login));

  const slug = appResp?.data?.slug;
  const installUrl = slug
    ? `https://github.com/apps/${slug}/installations/new`
    : "https://github.com/settings/installations";

  return { orgs, installUrl };
}

/**
 * Thrown when the GitHub App has no installation for the org that owns a repository.
 *
 * Distinct from a generic failure because it is a deployment-configuration state, not a fault: the
 * result is identical on every call until somebody installs the App, so a caller that reports it
 * per-request produces one issue per request forever. In production this was 2990 events for a
 * single uninstalled org. Callers should report it once per org and carry on.
 *
 * The message is unchanged from the plain Error this replaces, so anything matching on text keeps
 * working; `instanceof` is simply a more honest test than a substring.
 */
export class MissingInstallationError extends Error {
  readonly org: string;
  constructor(message: string, org: string) {
    super(message);
    this.name = "MissingInstallationError";
    this.org = org;
  }
}

export async function resolveRef(action_repository: string, action_ref: string, scope?: Sentry.Scope) {
  scope?.setTag("github_operation", "resolve_ref");
  scope?.setTag("repository", action_repository);
  scope?.setTag("ref", action_ref);

  const octokit = await getOctoKit(action_repository, scope);
  if (!octokit) {
    throw new MissingInstallationError(
      `Resolve ref failed: No octokit found for ${action_repository}`,
      action_repository.includes("/") ? action_repository.split("/")[0] : action_repository
    );
  }
  async function getRefOrUndefined(ref: string) {
    if (!octokit) {
      return undefined;
    }
    try {
      scope?.setTag("github_operation", "get_ref_or_undefined");
      scope?.setTag("ref", ref);
      const heads = await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
        owner: action_repository.split("/")[0],
        repo: action_repository.split("/")[1],
        ref
      });
      return heads.data.object.sha;
    } catch (e) {
      console.error(e);
      return undefined;
    }
  }
  if (action_ref.startsWith("heads/") || action_ref.startsWith("tags/")) {
    return await getRefOrUndefined(action_ref);
  } else if (action_ref === "main") {
    return await getRefOrUndefined("heads/main");
  } else {
    const ret2 = await getRefOrUndefined(`tags/${action_ref}`);
    if (ret2) {
      return ret2;
    }
    const ret = await getRefOrUndefined(`heads/${action_ref}`);
    if (ret) {
      return ret;
    }
  }
  throw new UserVisibleError(`Ref not found: ${action_ref} in ${action_repository}`);
}
/**
 * Rebase a storage signed URL from the internal SUPABASE_URL origin onto the
 * public API origin.
 *
 * Edge functions talk to storage through the in-cluster Kong service
 * (SUPABASE_URL=http://pawtograder-kong:8000), so signed URLs come back with
 * that host — which the external grading runner (GitHub Actions) can't resolve
 * ("getaddrinfo ENOTFOUND pawtograder-kong"). The signature covers only the
 * object path + expiry, not the host, so we can safely swap the origin to
 * SUPABASE_PUBLIC_URL (e.g. https://api.staging.pawtograder.net) before handing
 * the link to an external consumer. No-op when SUPABASE_PUBLIC_URL is unset
 * (e.g. supabase.com hosting, where SUPABASE_URL is already public).
 */
export function toPublicSupabaseUrl(url: string): string {
  const publicBase = Deno.env.get("SUPABASE_PUBLIC_URL");
  const internalBase = Deno.env.get("SUPABASE_URL");
  if (!publicBase || !internalBase || !url.startsWith(internalBase)) return url;
  return publicBase.replace(/\/+$/, "") + url.slice(internalBase.length);
}

/**
 * The Supabase origin to hand to a consumer OUTSIDE the cluster — a base URL to
 * build a client from, rather than an already-signed URL to rebase.
 *
 * Same split as toPublicSupabaseUrl: SUPABASE_URL is the in-cluster Kong service
 * and is unresolvable off-cluster, so anything we send out must use
 * SUPABASE_PUBLIC_URL. Falls back to SUPABASE_URL when unset (supabase.com
 * hosting, where SUPABASE_URL is already the public origin).
 */
export function publicSupabaseUrl(): string {
  return Deno.env.get("SUPABASE_PUBLIC_URL") || Deno.env.get("SUPABASE_URL") || "";
}

export async function getRepoTarballURL(repo: string, sha?: string, scope?: Sentry.Scope) {
  scope?.setTag("github_operation", "get_tarball_url");
  scope?.setTag("repository", repo);
  if (sha) scope?.setTag("sha", sha);

  const octokit = await getOctoKit(repo, scope);
  if (!octokit) {
    throw new Error(`Get repo tarball URL failed: No octokit found for ${repo}`);
  }
  let resolved_sha: string;
  if (sha) {
    resolved_sha = sha;
  } else {
    scope?.setTag("github_operation", "get_ref_or_undefined");
    scope?.setTag("ref", "heads/main");
    const head = await octokit.request("GET /repos/{owner}/{repo}/git/ref/heads/main", {
      owner: repo.split("/")[0],
      repo: repo.split("/")[1]
    });
    resolved_sha = head.data.object.sha;
  }

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  // Check cache for existing signed URL (less than 55 minutes old)
  const { data: cachedLink } = await adminSupabase
    .from("grader_links_cache")
    .select("signed_url, created_at")
    .eq("repo", repo)
    .eq("sha", resolved_sha)
    .single();

  if (cachedLink) {
    const linkAge = Date.now() - new Date(cachedLink.created_at).getTime();
    const fiftyFiveMinutes = 55 * 60 * 1000;

    if (linkAge < fiftyFiveMinutes) {
      scope?.setTag("cache_hit", "true");
      return {
        download_link: toPublicSupabaseUrl(cachedLink.signed_url),
        sha: resolved_sha
      };
    }
  }

  scope?.setTag("cache_hit", "false");

  // Check if the grader exists in supabase storage
  const { data, error: firstError } = await adminSupabase.storage
    .from("graders")
    .createSignedUrl(`${repo}/${resolved_sha}/archive.tgz`, 3600); // 1 hour

  let signedUrl: string;

  if (firstError) {
    // If the grader doesn't exist, create it
    const grader = await octokit.request("GET /repos/{owner}/{repo}/tarball/{ref}", {
      owner: repo.split("/")[0],
      repo: repo.split("/")[1],
      ref: resolved_sha
    });
    // Upload the grader to supabase storage
    // TODO do some garbage collection in this bucket, especially for regression tests
    const { error: saveGraderError } = await adminSupabase.storage
      .from("graders")
      .upload(`${repo}/${resolved_sha}/archive.tgz`, grader.data as ArrayBuffer);
    if (saveGraderError) {
      if (saveGraderError.message === "The resource already exists") {
        // This is fine, just continue
      } else {
        throw new Error(`Failed to save grader: ${saveGraderError.message}`);
      }
    }
    // Return the grader
    const { data: secondAttempt, error: secondError } = await adminSupabase.storage
      .from("graders")
      .createSignedUrl(`${repo}/${resolved_sha}/archive.tgz`, 3600); // 1 hour
    if (secondError || !secondAttempt) {
      throw new Error(`Failed to retrieve grader: ${secondError.message}`);
    }
    signedUrl = secondAttempt.signedUrl;
  } else {
    signedUrl = data.signedUrl;
  }

  // Cache the signed URL (optimistic concurrency control - ignore unique constraint violations)
  await adminSupabase.from("grader_links_cache").upsert(
    {
      repo,
      sha: resolved_sha,
      signed_url: signedUrl,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() // 1 hour from now
    },
    {
      onConflict: "repo,sha"
    }
  );
  // Ignore errors from cache update (optimistic concurrency)

  return {
    download_link: toPublicSupabaseUrl(signedUrl),
    sha: resolved_sha
  };
}
export async function cloneRepository(repoName: string, ref: string, scope?: Sentry.Scope) {
  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Clone repository failed: No octokit found for ${repoName}`);
  }
  const tarball = await octokit.request("GET /repos/{owner}/{repo}/zipball/{ref}", {
    owner: repoName.split("/")[0],
    repo: repoName.split("/")[1],
    ref
  });
  //Extract the tarball
  if (tarball.data) {
    return Buffer.from(tarball.data as ArrayBuffer);
  } else {
    throw new Error("Failed to fetch tarball");
  }
}

export async function addPushWebhook(
  repoName: string,
  type: "grader_solution" | "template_repo",
  scope?: Sentry.Scope
) {
  scope?.setTag("github_operation", "add_webhook");
  scope?.setTag("repository", repoName);
  scope?.setTag("webhook_type", type);

  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Add push webhook failed: No octokit found for ${repoName}`);
  }
  let baseURL = Deno.env.get("SUPABASE_URL")!;
  if (baseURL.includes("kong")) {
    baseURL = "https://khoury-classroom-dev.ngrok.pizza";
  }
  const webhook = await octokit.request("POST /repos/{owner}/{repo}/hooks", {
    owner: repoName.split("/")[0],
    repo: repoName.split("/")[1],
    name: "web",
    config: {
      url: `${baseURL}/functions/v1/github-repo-webhook?type=${type}`,
      content_type: "json",
      secret: Deno.env.get("GITHUB_WEBHOOK_SECRET") || "secret"
    },
    events: ["push"]
  });
  console.log("webhook added", webhook.data);
}
export async function removePushWebhook(repoName: string, webhookId: number, scope?: Sentry.Scope) {
  scope?.setTag("github_operation", "remove_webhook");
  scope?.setTag("repository", repoName);
  scope?.setTag("webhook_id", webhookId.toString());

  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Remove push webhook failed: No octokit found for ${repoName}`);
  }
  const webhook = await octokit.request("DELETE /repos/{owner}/{repo}/hooks/{hook_id}", {
    owner: repoName.split("/")[0],
    repo: repoName.split("/")[1],
    hook_id: webhookId
  });
  console.log("webhook removed", webhook.data);
}

/** Path of the autograder's GitHub Actions workflow inside a handout/student repo. */
export const GRADE_WORKFLOW_PATH = ".github/workflows/grade.yml";

export async function updateAutograderWorkflowHash(
  repoName: string,
  /**
   * Exact commit to hash the workflow at. Omit for the default branch's current head.
   * Pass a sha when the caller also pins `latest_template_sha`: hashing the unqualified
   * head while pinning a different revision let a concurrent instructor push record the
   * NEW workflow's hash against the OLD tree that students receive, so their Actions
   * submissions failed the hash check until another push repaired both values.
   */
  ref?: string
) {
  if (isGithubStubEnabled()) {
    await recordE2eGithubCall("updateAutograderWorkflowHash", { repoName, ref });
    return null;
  }
  const file = (await getFileFromRepo(repoName, GRADE_WORKFLOW_PATH, undefined, ref)) as { content: string };
  const hash = createHash("sha256");
  if (!file.content) {
    throw new Error("File not found");
  }
  console.log("Updating autograder workflow hash for", repoName);
  hash.update(file.content);
  const hashStr = hash.digest("hex");
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  console.log("updating autograder workflow hash", hashStr, repoName);
  const { data: assignments } = await adminSupabase.from("assignments").select("id").eq("template_repo", repoName);
  if (!assignments) {
    throw new Error("Assignment not found");
  }
  const { data, error } = await adminSupabase
    .from("autograder")
    .update({
      workflow_sha: hashStr
    })
    .in(
      "id",
      assignments.map((a) => a.id)
    );
  if (error) {
    console.error(error);
    throw new Error("Failed to update autograder workflow hash");
  }
  return hash;
}
export async function repoHasFileAtRef(
  repoName: string,
  path: string,
  ref: string,
  scope?: Sentry.Scope
): Promise<boolean> {
  scope?.setTag("github_operation", "check_file_at_ref");
  scope?.setTag("repository", repoName);
  scope?.setTag("file_path", path);
  scope?.setTag("ref", ref);
  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Check file at ref failed: No octokit found for ${repoName}`);
  }
  try {
    await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
      owner: repoName.split("/")[0],
      repo: repoName.split("/")[1],
      path,
      ref
    });
    return true;
  } catch (error) {
    if (error instanceof RequestError && error.status === 404) {
      return false;
    }
    throw error;
  }
}

export async function getFileFromRepo(
  repoName: string,
  path: string,
  scope?: Sentry.Scope,
  /**
   * Commit sha / branch / tag to read at. Omit for the default branch's current head.
   * Pass an exact commit sha when the read has to be consistent with other reads of the
   * same tree — an unqualified read races with any push landing between the two calls.
   */
  ref?: string
) {
  scope?.setTag("github_operation", "get_file");
  scope?.setTag("repository", repoName);
  scope?.setTag("file_path", path);

  console.log("getting file from repo", repoName, path);
  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Get file from repo failed: No octokit found for ${repoName}`);
  }
  console.log("octokit acquired");
  const file = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
    owner: repoName.split("/")[0],
    repo: repoName.split("/")[1],
    path,
    ...(ref ? { ref } : {})
  });
  if ("content" in file.data) {
    const base64Content = file.data.content;
    const content = Buffer.from(base64Content, "base64").toString("utf-8");
    const sha =
      "sha" in file.data && typeof (file.data as { sha?: string }).sha === "string"
        ? (file.data as { sha: string }).sha
        : undefined;
    return { content, sha };
  } else {
    throw new Error("File is not a file");
  }
}

/**
 * Create or update a file in a repo via the GitHub contents API.
 * Pass `sha` (the blob sha of the file being replaced) to update an existing file;
 * omit it to create a new file. Returns the new commit sha and the file's new blob sha.
 */
export async function writeFileToRepo(
  repoName: string,
  path: string,
  content: string,
  message: string,
  sha?: string,
  scope?: Sentry.Scope
) {
  scope?.setTag("github_operation", "write_file");
  scope?.setTag("repository", repoName);
  scope?.setTag("file_path", path);

  console.log("writing file to repo", repoName, path);
  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Write file to repo failed: No octokit found for ${repoName}`);
  }
  const response = await octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
    owner: repoName.split("/")[0],
    repo: repoName.split("/")[1],
    path,
    message,
    content: Buffer.from(content, "utf-8").toString("base64"),
    ...(sha ? { sha } : {})
  });
  return {
    commit_sha: response.data.commit?.sha,
    content_sha: response.data.content?.sha
  };
}

/**
 * Delete a file from a repo via the GitHub contents API.
 *
 * Idempotent: if the file is already absent, returns `{ deleted: false }` rather
 * than throwing, so callers can "ensure removed" without a pre-check. Used to
 * strip `.github/workflows/grade.yml` from the handout of a no-autograder
 * assignment, so student repos generated from it never run a grading workflow.
 */
/**
 * Current head commit sha of a repo's DEFAULT branch (not necessarily "main").
 *
 * Used to recover a handout revision when an idempotent step reports it had nothing to
 * do — e.g. a retry of handout creation finds grade.yml already deleted, so the delete
 * returns no commit sha, yet the assignment still needs a `latest_template_sha` to give
 * student syncs a target.
 */
export async function getDefaultBranchHeadSha(repoName: string, scope?: Sentry.Scope): Promise<string | undefined> {
  scope?.setTag("github_operation", "get_default_branch_head");
  scope?.setTag("repository", repoName);
  if (isGithubStubEnabled()) {
    await recordE2eGithubCall("getDefaultBranchHeadSha", { repoName }, scope);
    return undefined;
  }
  // An E2E repository name carries a per-run `--<suffix>` that exists only in our database;
  // GitHub has the un-suffixed repo, which is why every clone goes through
  // getRepoToCloneConsideringE2E. Answering "what is the head of the suffixed repo" is not
  // possible and not meaningful: the head of the SHARED fixture repo says nothing about the fake
  // sha an E2E push carries. Callers already treat `undefined` as "could not determine, assume
  // current", which is the behavior the E2E stub above relies on — but that stub is gated on
  // PAWTOGRADER_GITHUB_STUB, a different flag from the E2E_MOCK_GITHUB / END_TO_END_SECRET setup
  // the webhook-driven suites use, so without this the new pre-insert and supersede checks issued
  // a real `GET /repos/...--<suffix>` that 404s, threw, and answered 500 for every push-direct
  // delivery in the e2e stack.
  if (repoName.startsWith(END_TO_END_REPO_PREFIX)) {
    scope?.setTag("get_default_branch_head_skipped", "e2e_repo");
    return undefined;
  }
  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Get default branch head failed: No octokit found for ${repoName}`);
  }
  const [owner, repo] = repoName.split("/");
  const { data: repoData } = await octokit.request("GET /repos/{owner}/{repo}", { owner, repo });
  const { data: ref } = await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
    owner,
    repo,
    ref: `heads/${repoData.default_branch}`
  });
  return ref.object.sha;
}

/**
 * Move a file within a repo in a SINGLE commit, via the Git trees API.
 *
 * The contents API can only touch one path per commit, so "park then delete" took two
 * commits and left an intermediate revision on the default branch containing BOTH
 * copies — i.e. still a runnable `.github/workflows/grade.yml`. The template-repo push
 * webhook sets `latest_template_sha` from whichever delivery it processes, so an
 * out-of-order pair could advertise that intermediate commit as the handout head, and a
 * later student sync would reinstall the workflow on a no-autograder assignment.
 * Correcting the pointer afterwards was a patch; one commit removes the bad revision
 * entirely.
 *
 * Returns `{ moved: false }` when `fromPath` does not exist, so callers can treat it as
 * "ensure moved" without a pre-check.
 */
/** Thrown by renameFileInRepo when `refuseIfDestinationExists` is set and `toPath` is present. */
export class RenameDestinationExistsError extends Error {
  constructor(repoName: string, toPath: string, atSha: string) {
    super(`${toPath} already exists in ${repoName} at ${atSha}; refusing to overwrite it`);
    this.name = "RenameDestinationExistsError";
  }
}

export async function renameFileInRepo(
  repoName: string,
  fromPath: string,
  toPath: string,
  message: string,
  scope?: Sentry.Scope,
  /**
   * Refuse the move if `toPath` already exists at the exact commit the new tree is built on.
   *
   * Set by the restore direction of the autograder toggle. Its caller checks for a live
   * grade.yml first, but that check is a separate API call — a TOCTOU window in which an
   * instructor can create the file, after which this function would build its tree from the
   * newer head and overwrite their workflow with the parked copy, as a perfectly valid
   * fast-forward that nothing rejects. Enforcing the condition at the head the commit is
   * actually based on is what closes the window; the caller then handles the conflict.
   *
   * Not the default: the disable direction deliberately overwrites a stale parked copy from an
   * earlier cycle.
   */
  refuseIfDestinationExists?: boolean
): Promise<{ moved: boolean; commit_sha?: string }> {
  scope?.setTag("github_operation", "rename_file");
  scope?.setTag("repository", repoName);
  scope?.setTag("file_path", fromPath);

  if (isGithubStubEnabled()) {
    await recordE2eGithubCall("renameFileInRepo", { repoName, fromPath, toPath }, scope);
    return { moved: true };
  }

  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Rename file in repo failed: No octokit found for ${repoName}`);
  }
  const [owner, repo] = repoName.split("/");

  // Resolve the default branch once, rather than assuming "main". The branch itself does
  // not move; only its head does, which is what the retry loop re-reads.
  const { data: repoData } = await octokit.request("GET /repos/{owner}/{repo}", { owner, repo });
  const branch = repoData.default_branch;

  // The head is resolved BEFORE the source file is read, and the read is pinned to it.
  //
  // Reading first and resolving after was a lost-update race: an instructor pushing a
  // grade.yml customization in between meant the contents call returned the OLD file
  // while the ref call returned the NEWER head. The commit was then a legitimate
  // fast-forward from that newer head, so nothing rejected it — it just wrote the stale
  // content to `toPath` and deleted the newer live file, silently discarding the
  // customization. Pinning the read to the exact commit the tree is based on makes the
  // two views of the repo consistent by construction.
  //
  // The branch can still move after the pinned read, but then the parent is stale and
  // GitHub rejects the ref update as a non-fast-forward (422) rather than losing the
  // push, so retrying re-reads at the new head. Bounded, since a repo under continuous
  // pushes should fail loudly instead of looping.
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { data: ref } = await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
      owner,
      repo,
      ref: `heads/${branch}`
    });
    const headSha = ref.object.sha;

    // Absent at this commit means there is nothing to move — but "nothing to move" is a
    // CLAIM ABOUT THE HEAD, so confirm the head has not moved before reporting it. The disable
    // flow treats `moved: false` as "the workflow is already gone", then resolves and pins the
    // current head; if an instructor pushed a new grade.yml between this read and the return,
    // that pinned revision contains a live workflow while the assignment is recorded as having
    // no autograder. Re-reading the ref turns the race into a retry, mirroring what the
    // file-present path does when its ref update is rejected.
    let content: string;
    try {
      content = (await getFileFromRepo(repoName, fromPath, scope, headSha)).content;
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) {
        const { data: recheck } = await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
          owner,
          repo,
          ref: `heads/${branch}`
        });
        if (recheck.object.sha !== headSha) {
          if (attempt < MAX_ATTEMPTS) {
            scope?.setTag("rename_file_absent_recheck_retry", String(attempt));
            console.log(
              `${fromPath} was absent at ${headSha} in ${repoName}, but the branch has moved to ` +
                `${recheck.object.sha}; retrying before reporting it missing`
            );
            continue;
          }
          // Out of attempts with the head still moving: THROW rather than report the file
          // absent. `moved: false` is read as "already gone", and the disable flow then pins
          // the current head — which, if the file was created during this probe, contains a
          // live workflow on an assignment about to be recorded as having no autograder.
          // Reporting an absence we could not confirm is the one answer that must not escape.
          scope?.setTag("rename_file_absent_recheck_exhausted", "true");
          throw new Error(
            `Could not confirm whether ${fromPath} exists in ${repoName}: it was absent at ${headSha}, but the ` +
              `default branch moved on every one of ${MAX_ATTEMPTS} attempts`
          );
        }
        console.log(`Not moving ${fromPath} in ${repoName}: file does not exist at ${headSha}`);
        return { moved: false };
      }
      throw error;
    }

    if (refuseIfDestinationExists) {
      let destinationExists = false;
      try {
        await getFileFromRepo(repoName, toPath, scope, headSha);
        destinationExists = true;
      } catch (error) {
        if (!(error instanceof RequestError && error.status === 404)) throw error;
      }
      if (destinationExists) {
        scope?.setTag("rename_destination_exists", "true");
        throw new RenameDestinationExistsError(repoName, toPath, headSha);
      }
    }

    const { data: headCommit } = await octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
      owner,
      repo,
      commit_sha: headSha
    });

    // One tree carrying both halves of the move: the new path added, the old deleted
    // (a null sha is the trees API's delete).
    const { data: newTree } = await octokit.request("POST /repos/{owner}/{repo}/git/trees", {
      owner,
      repo,
      base_tree: headCommit.tree.sha,
      tree: [
        // `mode`/`type` are literal unions in the Octokit types, so they must not widen
        // to `string`. A null sha is how the trees API expresses a delete.
        { path: toPath, mode: "100644" as const, type: "blob" as const, content },
        { path: fromPath, mode: "100644" as const, type: "blob" as const, sha: null }
      ]
    });

    const { data: commit } = await octokit.request("POST /repos/{owner}/{repo}/git/commits", {
      owner,
      repo,
      message,
      tree: newTree.sha,
      parents: [headSha]
    });

    try {
      await octokit.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", {
        owner,
        repo,
        ref: `heads/${branch}`,
        sha: commit.sha
      });
    } catch (error) {
      // 422 = the ref no longer points at our parent, i.e. someone pushed while we were
      // building. The commit object we created is unreferenced and harmless; take the
      // new head and redo the move on top of it.
      if (error instanceof RequestError && error.status === 422 && attempt < MAX_ATTEMPTS) {
        scope?.setTag("rename_file_retry", String(attempt));
        console.log(`Ref ${branch} in ${repoName} moved while renaming ${fromPath}; retrying (attempt ${attempt})`);
        continue;
      }
      throw error;
    }

    console.log(`Moved ${fromPath} -> ${toPath} in ${repoName} as ${commit.sha}`);
    return { moved: true, commit_sha: commit.sha };
  }

  throw new Error(
    `Rename ${fromPath} -> ${toPath} in ${repoName} failed: the default branch moved on every one of ` +
      `${MAX_ATTEMPTS} attempts`
  );
}

export async function deleteFileFromRepo(
  repoName: string,
  path: string,
  message: string,
  scope?: Sentry.Scope,
  /**
   * Blob sha of the file being deleted, when the caller already read it. Skips a redundant
   * contents-API round trip (and the extra failure point it adds) in the common case where
   * the caller has just fetched the file.
   */
  knownSha?: string,
  signal?: AbortSignal
): Promise<{ deleted: boolean; commit_sha?: string }> {
  scope?.setTag("github_operation", "delete_file");
  scope?.setTag("repository", repoName);
  scope?.setTag("file_path", path);

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new CreateRepoLeaseLostError(repoName);
  }

  if (isGithubStubEnabled()) {
    await recordE2eGithubCall("deleteFileFromRepo", { repoName, path }, scope);
    return { deleted: true };
  }

  const octokit = await getOctoKit(repoName, scope);
  if (!octokit) {
    throw new Error(`Delete file from repo failed: No octokit found for ${repoName}`);
  }

  // The contents API needs the blob sha of the file being deleted.
  let sha: string | undefined = knownSha;
  if (!sha) {
    try {
      const file = await getFileFromRepo(repoName, path, scope);
      sha = file.sha;
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) {
        console.log(`Not deleting ${path} from ${repoName}: file does not exist`);
        return { deleted: false };
      }
      throw error;
    }
  }
  if (!sha) {
    throw new Error(`Delete file from repo failed: could not resolve blob sha for ${path} in ${repoName}`);
  }
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new CreateRepoLeaseLostError(repoName);
  }

  console.log("deleting file from repo", repoName, path);
  const response = await octokit.request("DELETE /repos/{owner}/{repo}/contents/{path}", {
    owner: repoName.split("/")[0],
    repo: repoName.split("/")[1],
    path,
    message,
    sha,
    ...(signal ? { request: { signal } } : {})
  });
  return { deleted: true, commit_sha: response.data.commit?.sha };
}

export type JobTokenProvider = "github" | "forgejo";

const GITHUB_ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";

/**
 * Picks the provider and key set for a job token's `iss`. Keys are only ever fetched from a URL we
 * configured, never one taken from the token. GitHub enterprises can use issuers under the GitHub
 * host, and those share today's key set. A Forgejo instance is trusted only when FORGEJO_URL is set,
 * and its Actions tokens use `<FORGEJO_URL>/api/actions` as the issuer. Forgejo signs with RS256
 * unless its ID_TOKEN_SIGNING_ALGORITHM setting is changed, and any other algorithm fails here.
 */
function trustedJobTokenIssuer(
  iss: string
): { provider: JobTokenProvider; jwksUrl: string; audienceBase: string } | undefined {
  if (iss === GITHUB_ACTIONS_ISSUER || iss.startsWith(`${GITHUB_ACTIONS_ISSUER}/`)) {
    return {
      provider: "github",
      jwksUrl: `${GITHUB_ACTIONS_ISSUER}/.well-known/jwks`,
      audienceBase: "https://github.com"
    };
  }
  const forgejoUrl = Deno.env.get("FORGEJO_URL")?.replace(/\/+$/, "");
  if (forgejoUrl && iss === `${forgejoUrl}/api/actions`) {
    return { provider: "forgejo", jwksUrl: `${iss}/.well-known/keys`, audienceBase: forgejoUrl };
  }
  return undefined;
}

/**
 * Verifies an Actions job token from GitHub or the configured Forgejo instance. Repository names are
 * only unique within one provider, so a token is rejected unless its provider is in `allowedProviders`.
 * A caller that allows Forgejo must also check that `provider` matches the provider of the repository
 * named by `repository`.
 *
 * `aud` must be the provider's default, `<host>/<repository_owner>`. assignment-action calls
 * `core.getIDToken()` without an audience, so existing grade.yml files send exactly that. Requiring it
 * rejects a token the same job minted for another service (for example `sts.amazonaws.com`) if that
 * service leaks it. A custom Pawtograder audience would need a new action release and a grade.yml
 * change in every course, so it isn't required.
 */
export async function validateOIDCToken(
  token: string,
  allowedProviders: readonly JobTokenProvider[] = ["github"]
): Promise<GitHubOIDCToken & { provider: JobTokenProvider }> {
  const decoded = decode(token);
  const { kid } = decoded[0] as { kid: string };
  const iss = (decoded[1] as { iss?: unknown } | null)?.iss;
  const issuer = typeof iss === "string" ? trustedJobTokenIssuer(iss) : undefined;
  if (!issuer) {
    throw new JobTokenRejectedError("issuer", `Untrusted OIDC token issuer: ${String(iss)}`);
  }
  if (!allowedProviders.includes(issuer.provider)) {
    throw new JobTokenRejectedError("provider", `OIDC token provider not accepted here: ${issuer.provider}`);
  }
  const jwks = await (await fetch(issuer.jwksUrl)).json();
  const publicKey = jwks.keys.find((key: { kid?: string }) => key.kid === kid);
  if (!publicKey) {
    throw new Error("No public key found");
  }
  const key = await crypto.subtle.importKey(
    "jwk",
    publicKey,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256"
    },
    true,
    ["verify"]
  );
  const verified = (await verify(token, key, {
    expLeeway: 3600 // 1 hour
  })) as GitHubOIDCToken;
  // Owner names are case-insensitive on both hosts, and aud and repository_owner come from the same signed
  // token, so ignoring case can't admit another owner; it only avoids rejecting a token the provider cased
  // differently. The base, including any FORGEJO_URL path, is compared exactly.
  const audienceBase = `${issuer.audienceBase}/`;
  if (
    typeof verified.aud !== "string" ||
    !verified.aud.startsWith(audienceBase) ||
    verified.aud.slice(audienceBase.length).toLowerCase() !== verified.repository_owner.toLowerCase()
  ) {
    throw new JobTokenRejectedError("audience", `Unexpected OIDC token audience: ${String(verified.aud)}`);
  }
  // Forgejo names are case-insensitive and Pawtograder stores Forgejo repositories lowercased (#1093), so
  // an org created with capitals still finds its rows. GitHub names keep the case the rows were stored with.
  const repository = issuer.provider === "forgejo" ? verified.repository.toLowerCase() : verified.repository;
  return { ...verified, repository, provider: issuer.provider };
}

// E2E testing constants and helper
export const END_TO_END_REPO_PREFIX = "pawtograder-playground/test-e2e-student-repo";

/**
 * Resolve the real repo to clone for an E2E run. E2E student repos are named
 * `<real-repo>--<unique-suffix>` so each test is isolated while still pointing at
 * one real fixture repo; strip the `--<suffix>` to get the repo actually cloned.
 * Non-E2E repos are returned unchanged. Shared by autograder-create-submission
 * and the webhook-direct ingestion helpers so all E2E clones resolve identically.
 */
export function getRepoToCloneConsideringE2E(repository: string): string {
  if (repository.startsWith(END_TO_END_REPO_PREFIX)) {
    const separatorPosition = repository.indexOf("--");
    if (separatorPosition === -1) {
      throw new SecurityError("E2E repo provided, but no separator found");
    }
    return repository.slice(0, separatorPosition);
  }
  return repository;
}
// Read END_TO_END_SECRET strictly - no fallback to prevent security bypass
const END_TO_END_SECRET = Deno.env.get("END_TO_END_SECRET");
// Explicit opt-in flag for E2E testing
const E2E_ENABLE = Deno.env.get("E2E_ENABLE") === "true";

/**
 * Validates an OIDC token, or allows E2E test tokens that use the special prefix.
 * For E2E runs, we don't validate the signature but check that the secret matches.
 *
 * SECURITY: E2E bypass is only enabled if both E2E_ENABLE=true and END_TO_END_SECRET
 * are explicitly set. This prevents accidental use in production.
 */
export async function validateOIDCTokenOrAllowE2E(
  token: string,
  allowedProviders: readonly JobTokenProvider[] = ["github"]
): Promise<GitHubOIDCToken & { provider: JobTokenProvider }> {
  const decoded = decode(token);
  const payload = decoded[1] as GitHubOIDCToken;
  if (payload.repository.startsWith(END_TO_END_REPO_PREFIX)) {
    // Fail closed: require explicit opt-in and secret configuration
    if (!E2E_ENABLE) {
      console.error(
        "E2E token detected but E2E_ENABLE is not set to 'true'. " +
          "E2E bypass is disabled for security. Set E2E_ENABLE=true and END_TO_END_SECRET to enable."
      );
      throw new SecurityError(
        "E2E testing is not enabled. E2E bypass requires explicit opt-in via E2E_ENABLE=true and END_TO_END_SECRET environment variables."
      );
    }
    if (!END_TO_END_SECRET || END_TO_END_SECRET.trim() === "") {
      console.error(
        "E2E token detected but END_TO_END_SECRET is missing or empty. " +
          "E2E bypass requires a non-empty secret to prevent unauthorized access."
      );
      throw new SecurityError(
        "E2E testing secret is not configured. END_TO_END_SECRET must be set to a non-empty value to enable E2E bypass."
      );
    }

    const header = decoded[0] as {
      alg: string;
      typ: string;
      kid: string;
    };
    if (header.kid !== END_TO_END_SECRET) {
      throw new SecurityError("E2E repo provided, but secret is incorrect");
    }
    // E2E repos live in the GitHub playground org.
    return { ...payload, provider: "github" };
  }
  return await validateOIDCToken(token, allowedProviders);
}

/**
 * The Pawtograder user behind a job's `actor`: a GitHub username, or for Forgejo a login that only the
 * accounts Pawtograder created on `forgejoUrl` map back to a user (#1110). Pawtograder's own Forgejo
 * admin has no such account, so its dispatches match nobody, as the GitHub bot does.
 */
export async function findActorUserId(
  supabase: SupabaseClient<Database>,
  token: { actor: string; provider: JobTokenProvider },
  forgejoUrl: string | undefined
): Promise<string | null> {
  if (token.provider === "forgejo") {
    if (!forgejoUrl) return null;
    const { data, error } = await supabase
      .from("git_accounts")
      .select("user_id")
      .eq("provider", "forgejo")
      .eq("instance_url", forgejoUrl)
      .eq("login", token.actor)
      .maybeSingle();
    if (error) throw error;
    return data?.user_id ?? null;
  }
  const { data, error } = await supabase
    .from("users")
    .select("user_id")
    .ilike("github_username", token.actor)
    .maybeSingle();
  if (error) throw error;
  return data?.user_id ?? null;
}

/**
 * Binds a verified job token to the repository it names. `repositories.repository` holds bare
 * `owner/name`, which can exist on both hosts, so the token's provider must match the row's
 * `git_provider`. A handout repository has no row, so it takes the `git_provider` of the assignments
 * that use it as their template (#1440). Anything else without a row (grader, E2E) is on GitHub.
 */
export async function assertJobTokenMatchesRepository(
  supabase: SupabaseClient<Database>,
  token: { repository: string; provider: JobTokenProvider },
  scope?: Sentry.Scope
): Promise<void> {
  // A name is unique per provider (#1093), so it can have a row on each host.
  const { data, error } = await supabase.from("repositories").select("git_provider").eq("repository", token.repository);
  if (error) {
    // Both callers mute UserVisibleError, so report the outage here.
    Sentry.captureException(error, scope);
    throw new UserVisibleError(`Failed to query repositories: ${error.message}`);
  }
  let providers = data?.map((row) => row.git_provider) ?? [];
  if (providers.length === 0) {
    const { data: handouts, error: handoutError } = await supabase
      .from("assignments")
      .select("git_provider")
      .eq("template_repo", token.repository);
    if (handoutError) {
      Sentry.captureException(handoutError, scope);
      throw new UserVisibleError(`Failed to query assignments: ${handoutError.message}`);
    }
    providers = handouts?.length ? [...new Set(handouts.map((row) => row.git_provider))] : ["github"];
  }
  if (!providers.includes(token.provider)) {
    throw new JobTokenRejectedError(
      "provider",
      `OIDC token from ${token.provider} names a ${providers.join(" and ")} repository: ${token.repository}`
    );
  }
}

export async function getRepos(org: string, scope?: Sentry.Scope) {
  scope?.setTag("github_operation", "get_repos");
  scope?.setTag("org", org);

  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  const repos = await octokit.paginate("GET /orgs/{org}/repos", {
    org,
    per_page: 100
  });
  return repos;
}

export type CreateRepoOptions = {
  is_template_repo?: boolean;
  /**
   * "template" (default) uses GitHub's "Generate from template" API. "fork"
   * uses the fork API so the new repo shares git history with the upstream
   * — used for repo_mode=template_with_student_forks and
   * fork_from_prior_assignment.
   */
  creation_method?: "template" | "fork";
  /**
   * Branch-protection ruleset to apply after the repo is created. Defaults to
   * the historical { blockForcePush: true, ... } so legacy callers stay on
   * the same behavior. Pass an explicit value (including all-false) when the
   * assignment opts out of force-push protection.
   */
  branch_protection?: BranchProtectionConfig;
  /**
   * When provided (e.g. from the pgmq `create_repo` job's `enqueued_at`), ensures the pending-archive
   * drain only claims archives queued at or before this creation request and aborts stale creations
   * superseded by a newer deletion/archive request.
   */
  create_enqueued_at?: string;
  /**
   * Optional out-reference populated with the immutable numeric GitHub repository ID ONLY when
   * this attempt itself created the repository (via `POST /generate` or `POST /forks`), never on
   * duplicate-name adoption. Allows callers to verify repository identity before finalization
   * mutations and fence compensating cleanup strictly to an orphan created by this attempt.
   */
  created_repo_ref?: { id?: number; created?: boolean };
  /**
   * Optional immutable numeric GitHub repository ID previously created by an earlier retried
   * attempt of this same job. When `drainPendingArchiveBeforeCreate` encounters an ID-mismatched
   * repository occupying the destination name, it only permits continuing into adoption if the
   * observed GitHub ID matches `prior_created_repo_id`; any other unverified occupying repository
   * fails closed with `NonRetryableRepoError`.
   */
  prior_created_repo_id?: number;
  /**
   * Optional lease renewal/fencing hook invoked right before mutating GitHub steps (template
   * generation, fork creation, empty-repo repair delete, and finalization). Synchronous callers
   * holding a `github_repo_create_leases` row use this to keep the lease alive across long
   * operations and abort immediately if the lease expired.
   */
  ensure_create_lease?: () => Promise<void>;
  /**
   * Optional hook invoked once `drainPendingArchiveBeforeCreate` clears to promote a `'create'`
   * lease to `'create_active'`, so subsequent archival workers defer unconditionally regardless
   * of whether an archive transaction committed after the creator started.
   */
  promote_create_lease?: () => Promise<void>;
  /**
   * Lease ID of this creator's own `github_repo_create_leases` row, excluded during a 422
   * re-drain check so a promoted `'create_active'` lease never blocks itself.
   */
  create_lease_id?: string | null;
  /**
   * Optional AbortSignal from `acquireCreateRepoLease(...).signal` so in-flight finalization
   * requests and retry backoffs cancel immediately if lease renewal fails.
   */
  create_lease_signal?: AbortSignal;
};

// -----------------------------------------------------------------------------
// E2E stub seam.
//
// When PAWTOGRADER_GITHUB_STUB=1 is set, the GitHub-touching helpers below
// (createRepo, applyBranchProtectionRuleset, mergeForkUpstream) short-circuit
// and record a row into public.e2e_github_calls instead of calling GitHub.
// Tests in tests/e2e assert against that table to confirm what would have
// happened. The seam is entirely gated on env vars — in production behavior
// is identical to before.
//
// Companion env vars:
//   PAWTOGRADER_GITHUB_STUB                = "1" to enable
//   PAWTOGRADER_GITHUB_STUB_MERGE_RESULT   = "synced" (default) | "already_up_to_date"
//                                          | "dirty" | "not_a_fork" — override
//                                            mergeForkUpstream return shape so
//                                            tests can exercise the fallback.
// -----------------------------------------------------------------------------
function isGithubStubEnabled(): boolean {
  return Deno.env.get("PAWTOGRADER_GITHUB_STUB") === "1";
}

async function recordE2eGithubCall(fn: string, args: unknown, scope?: Sentry.Scope): Promise<void> {
  try {
    const adminSupabase = createClient<Database>(
      Deno.env.get("SUPABASE_URL") || "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
      { auth: REQUEST_SCOPED_AUTH_OPTIONS }
    );
    // The Database type may not yet know about e2e_github_calls in older
    // generated bundles; cast through unknown so production/staging compiles
    // even before the type bump lands.
    const tag = scope ? (scope as unknown as { _tags?: Record<string, string> })._tags?.debug_id : undefined;
    await (
      adminSupabase as unknown as {
        from: (t: string) => { insert: (row: Record<string, unknown>) => Promise<{ error: unknown }> };
      }
    )
      .from("e2e_github_calls")
      .insert({ fn, args, scope: tag ?? null });
  } catch (e) {
    // Recording is best-effort — never fail the stubbed flow because of it.
    console.warn("[github-stub] failed to record call", fn, e);
  }
}

function stubFakeSha(prefix: string, keyForHash: string): string {
  // Deterministic-ish per repo so repeated calls produce stable shas, but
  // unique enough that two repos in the same test get distinct values.
  const safe = keyForHash.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
  return `${prefix}${safe}`;
}

/**
 * True when a repo has no commits on its default branch (genuinely empty). GitHub returns 409
 * "Git Repository is empty" (or 404 on the ref) for a repo with no commits; anything else means it
 * has content. Callers use this only for repos already known to exist.
 */
export async function isRepoEmpty(octokit: Octokit, owner: string, repo: string): Promise<boolean> {
  const meta = await octokit.request("GET /repos/{owner}/{repo}", { owner, repo });
  const defaultBranch = meta.data.default_branch || "main";
  try {
    await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
      owner,
      repo,
      ref: `heads/${defaultBranch}`
    });
    return false;
  } catch (e) {
    if (e instanceof RequestError && (e.status === 409 || e.status === 404)) {
      return true;
    }
    throw e;
  }
}

/**
 * Throws NonRetryableRepoError when the source template/fork repo has nothing to copy (missing or
 * empty). This turns the true root cause of a blank student repo into a precise, non-retryable
 * error instead of an endless delete/regenerate loop.
 */
export async function assertSourceNotEmpty(
  octokit: Octokit,
  owner: string,
  repo: string,
  sourceFullName: string
): Promise<void> {
  let empty: boolean;
  try {
    empty = await isRepoEmpty(octokit, owner, repo);
  } catch (e) {
    if (e instanceof RequestError && e.status === 404) {
      throw new NonRetryableRepoError(`Source repository ${sourceFullName} was not found`);
    }
    throw e;
  }
  if (empty) {
    throw new NonRetryableRepoError(
      `Source repository ${sourceFullName} is empty (no commits on its default branch); cannot create a student repo from it`
    );
  }
}

/**
 * Throws NonRetryableRepoError when the fork source cannot be forked at all.
 *
 * WHY THIS IS A PREFLIGHT AND NOT JUST ERROR HANDLING (2026-09-09, CS 4535). A private handout in
 * an org whose "Allow forking of private repositories" member privilege is off makes
 * `POST /repos/{owner}/{repo}/forks` fail with 403 "The repository exists, but forking is
 * disabled." That is a course CONFIGURATION fault, identical for every student on the assignment,
 * and no retry can fix it. Left unclassified it fell into the worker's generic retry ladder: the
 * repository row never got a `creation_error`, so `reconcile_stuck_repo_creations` kept treating
 * the rows as TRANSIENT and re-enqueued them on a doubling backoff. Three repos were re-enqueued
 * six times over 8.5 hours -- 108 doomed GitHub calls -- and three students had no repo for 17
 * hours, until an instructor noticed and made the handout public.
 *
 * Checking first costs one `GET /repos` per fork-mode creation. That GET is not scheduled through
 * the fleet-wide `create_content:<org>` limiter, whereas the doomed fork it replaces WOULD hold one
 * of that limiter's 40 slots. On a burst (58 repos on 2026-09-07) the preflight is therefore
 * cheaper than the failure it prevents, not just faster to diagnose.
 *
 * The repo-level `allow_forking` flag reflects the ORG policy, not just the repository toggle:
 * verified 2026-09-09 against neu-cs4535, where every private repo reports `allow_forking: false`
 * while `orgs/neu-cs4535.members_can_fork_private_repositories` is false. One GET is therefore
 * enough; we do not also need to read the org.
 *
 * A 403 from the fork call itself is still classified in `createRepo` -- this preflight can race a
 * policy change, and belt-and-braces is cheap.
 */
export async function assertSourceForkable(
  octokit: Octokit,
  owner: string,
  repo: string,
  sourceFullName: string
): Promise<void> {
  let meta: { allow_forking?: boolean; private?: boolean };
  try {
    const resp = await octokit.request("GET /repos/{owner}/{repo}", { owner, repo });
    meta = resp.data as { allow_forking?: boolean; private?: boolean };
  } catch (e) {
    if (e instanceof RequestError && e.status === 404) {
      throw new NonRetryableRepoError(`Source repository ${sourceFullName} was not found`);
    }
    // Anything else (a 5xx, a rate limit) is transient: let the caller retry rather than parking a
    // repo because we could not read the source once.
    throw e;
  }
  // Only a definitive `false` blocks. If GitHub ever stops returning the field, `undefined` must
  // not be read as "cannot fork" -- that would park every fork-mode creation on a schema change.
  if (meta.allow_forking === false) {
    throw new NonRetryableRepoError(forkingDisabledMessage(sourceFullName, owner, meta.private === true));
  }
}

/**
 * The instructor-facing remedy for a disabled fork. Both causes produce the same GitHub error, so
 * name the one that matches what we observed about the source and keep the other as the fallback.
 * This string lands in `repositories.creation_error` and is shown next to the Retry button.
 */
function forkingDisabledMessage(sourceFullName: string, owner: string, sourceIsPrivate: boolean): string {
  if (sourceIsPrivate) {
    return (
      `Cannot fork ${sourceFullName}: it is private, and the ${owner} organization does not allow ` +
      `forking private repositories. Either make ${sourceFullName} public, or turn on ` +
      `"Allow forking of private repositories" in the ${owner} organization settings ` +
      `(Settings > Member privileges), then use Retry.`
    );
  }
  return (
    `Cannot fork ${sourceFullName}: forking is disabled on that repository. Turn on ` +
    `"Allow forking" in its settings (Settings > General > Features), then use Retry.`
  );
}

/**
 * True when a fork request failed because forking is disabled for the source -- either the
 * repository's own toggle is off, or it is private and the org forbids forking private repos.
 * GitHub returns 403 and puts the phrase on the top-level message, but check `errors[]` too for the
 * same reason `isRepoNameAlreadyExistsError` does: the shape is not contractual.
 */
function isForkingDisabledError(e: unknown): boolean {
  if (!(e instanceof RequestError) || e.status !== 403) return false;
  const haystacks: string[] = [e.message ?? ""];
  const errors = (e.response?.data as { errors?: unknown } | undefined)?.errors;
  if (Array.isArray(errors)) {
    for (const err of errors) {
      if (typeof err === "string") {
        haystacks.push(err);
      } else if (err && typeof err === "object") {
        const eo = err as { message?: string };
        haystacks.push(eo.message ?? "");
      }
    }
  }
  return haystacks.join(" ").toLowerCase().includes("forking is disabled");
}

/**
 * True when the destination repo already exists AND has content, i.e. an earlier run already
 * created it and this call is an idempotent re-run that should ADOPT rather than create.
 *
 * Only consulted when the fork preflight has already decided the source is unforkable, so the
 * extra request is off the happy path. A 404 (nothing to adopt) and an empty repo (a half-created
 * leftover, which the normal path REPAIRS by delete+regenerate -- impossible if we cannot fork)
 * both mean "no", and the caller then parks the row with the preflight's error.
 */
/**
 * Inspects an existing destination repository before deciding whether duplicate-name adoption is
 * safe. Never treats an archived repository or a GitHub redirect to a renamed (e.g. `archived-*`)
 * repository as adoptable.
 */
export async function checkAdoptableDestination(
  octokit: Octokit,
  org: string,
  repoName: string
): Promise<"adoptable" | "empty" | "archived_in_place" | "redirect" | "missing"> {
  try {
    const meta = await octokit.request("GET /repos/{owner}/{repo}", { owner: org, repo: repoName });
    const data = meta.data as { archived?: boolean; full_name?: string | null; default_branch?: string; size?: number };
    const expectedFullName = `${org}/${repoName}`.toLowerCase();
    // Distinguish a redirect to a renamed (e.g. `archived-*`) repo from a repository that is
    // permanently archived under its original name: a redirect is transient while GitHub finishes
    // freeing the old name, whereas an in-place archived repo cannot be adopted or overwritten.
    if (typeof data.full_name === "string" && data.full_name.toLowerCase() !== expectedFullName) {
      return "redirect";
    }
    if (data.archived === true) {
      return "archived_in_place";
    }
    const defaultBranch = data.default_branch || "main";
    try {
      await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
        owner: org,
        repo: repoName,
        ref: `heads/${defaultBranch}`
      });
      return "adoptable";
    } catch (refErr) {
      if (refErr instanceof RequestError && refErr.status === 409) {
        // GitHub explicitly reports "Git Repository is empty" (zero commits, zero refs).
        return "empty";
      }
      if (refErr instanceof RequestError && refErr.status === 404) {
        // Missing default-branch ref alone does NOT prove the repository is empty — a student may
        // have commits on another branch or tags. Verify zero branches, zero tags, and size === 0
        // before ever classifying a repository as `"empty"` (eligible for destructive repair).
        const { data: branches } = await octokit.request("GET /repos/{owner}/{repo}/branches", {
          owner: org,
          repo: repoName,
          per_page: 1
        });
        if (Array.isArray(branches) && branches.length > 0) {
          return "adoptable";
        }
        const { data: tags } = await octokit.request("GET /repos/{owner}/{repo}/tags", {
          owner: org,
          repo: repoName,
          per_page: 1
        });
        if (Array.isArray(tags) && tags.length > 0) {
          return "adoptable";
        }
        if (typeof data.size === "number" && data.size > 0) {
          // Ambiguous state: no listed branches/tags yet, but GitHub still reports non-zero size.
          // Fail retryably rather than destroying potentially recoverable git objects.
          throw new Error(
            `Repository ${org}/${repoName} has no default branch or listed refs but non-zero size (${data.size}); refusing destructive empty-repo repair`
          );
        }
        return "empty";
      }
      throw refErr;
    }
  } catch (e) {
    if (e instanceof RequestError && e.status === 404) return "missing";
    throw e;
  }
}

export async function destinationHasContent(octokit: Octokit, org: string, repoName: string): Promise<boolean> {
  return (await checkAdoptableDestination(octokit, org, repoName)) === "adoptable";
}

/**
 * Best-effort read of a repo's visibility, used only to pick the wording of an error we are already
 * throwing. A failure here must not mask that error, so it falls back to "not private" -- the
 * message then names the repository toggle and keeps the org policy as the secondary remedy.
 */
async function isRepoPrivate(octokit: Octokit, owner: string, repo: string): Promise<boolean> {
  try {
    const resp = await octokit.request("GET /repos/{owner}/{repo}", { owner, repo });
    return (resp.data as { private?: boolean }).private === true;
  } catch {
    return false;
  }
}

/**
 * True when a repo create/generate/fork request failed because the target name is already taken.
 * GitHub returns 422 and the human phrase ("Name already exists on this account") may live on the
 * top-level message OR inside response.data.errors[], so check both rather than a single brittle
 * substring against message alone.
 */
function isRepoNameAlreadyExistsError(e: unknown): boolean {
  if (!(e instanceof RequestError)) return false;
  const haystacks: string[] = [e.message ?? ""];
  const errors = (e.response?.data as { errors?: unknown } | undefined)?.errors;
  if (Array.isArray(errors)) {
    for (const err of errors) {
      if (typeof err === "string") {
        haystacks.push(err);
      } else if (err && typeof err === "object") {
        const eo = err as { message?: string; field?: string };
        haystacks.push(eo.message ?? "", eo.field ?? "");
      }
    }
  }
  const joined = haystacks.join(" ").toLowerCase();
  return joined.includes("name already exists") || joined.includes("already exists on this account");
}

/**
 * True when a `POST /orgs/{org}/teams` failed because a team with that name already exists.
 * GitHub returns 422 with `errors: [{ resource: "Team", code: "already_exists", field: "name" }]`;
 * the human message varies ("already exists", "Name must be unique for this org"), so check the
 * structured `code` first and fall back to the message. This lets team creation be idempotent under
 * concurrent syncs (two workers both 404 on GET, both POST, one 422s) and when a same-named team was
 * created out-of-band.
 */
export function isTeamAlreadyExistsError(e: unknown): boolean {
  if (!(e instanceof RequestError) || e.status !== 422) return false;
  const errors = (e.response?.data as { errors?: unknown } | undefined)?.errors;
  if (Array.isArray(errors)) {
    for (const err of errors) {
      if (err && typeof err === "object" && (err as { code?: string }).code === "already_exists") {
        return true;
      }
    }
  }
  const msg = (e.message ?? "").toLowerCase();
  return msg.includes("already exists") || msg.includes("name must be unique");
}

/**
 * Attach a finished step-timings snapshot to the Sentry scope for the operation being measured.
 *
 * The writing itself lives in `attachSnapshotToScope` (_shared/stepTimings.ts), which documents why
 * every write goes through this scope object and never through `Sentry.addBreadcrumb`, and why the
 * tag keys are namespaced per operation.
 *
 * The scope handed to us is ALREADY per-message: `processBatch` shares one scope across the
 * `drainConcurrency` envelopes it runs concurrently, but `processEnvelope` clones it per envelope
 * (github-async-worker/index.ts:613) before any handler sees it, and `Sentry.Scope.clone()` copies
 * tags and contexts by value. Attaching here — rather than to a scope this function clones for
 * itself — is deliberate and is what makes an ESCAPING error carry its own breakdown: the worker
 * captures that error with this same envelope scope, so the event arrives in Bugsink with this
 * operation's steps on it. A private clone would isolate nothing extra and would drop the snapshot
 * from precisely the event we most want it on.
 */
function attachStepTimingsToScope(snapshot: StepTimingsSnapshot, scope?: Sentry.Scope): void {
  attachSnapshotToScope(snapshot, scope);
}

/**
 * Attach the timings so far to the scope for a HANDLED failure that is about to be reported and
 * then recovered from.
 *
 * Sentry applies scope data at CAPTURE time. `createRepo` attaches its finished snapshot in a
 * `finally` at the very end, so every `Sentry.captureException` that happens mid-operation — and in
 * this file those are exactly the interesting ones: patch_repo_settings, enable_actions, the
 * ruleset, the rulesets-list read, the staff-roster read, each of which is deliberately
 * log-and-continue — would otherwise arrive in Bugsink with no timing context at all. Attaching a
 * partial snapshot first is cheap (a read of the accumulators) and cannot affect the final one:
 * `snapshot()` does not mutate, and `finish()` remains single-shot, so the summary log line is
 * still emitted exactly once with the complete numbers.
 */
function attachHandledFailureTimings(
  timings: StepTimings | undefined,
  scope: Sentry.Scope | undefined,
  handledStep: string,
  error?: unknown
): void {
  if (!timings || !scope) return;
  try {
    attachStepTimingsToScope(timings.snapshot(), scope);
    // The step whose failure was handled here. NOT `failed_step`, which is reserved for an error
    // that escaped the whole operation. Op-namespaced for the same reason as every other timing tag
    // (see attachSnapshotToScope): two instrumented operations share one envelope scope.
    //
    // Prefer the step that actually raised THIS error over the caller's label. One catch can cover
    // several timed steps — the rulesets try/catch below spans both the LIST and the DETAIL request
    // — and a hardcoded label there tagged a failed DETAIL request as `ruleset_list`, contradicting
    // the context blob beside it and sending endpoint-level filtering to the wrong place.
    const step = timings.stepForError(error) ?? handledStep;
    scope.setTag(`step_timings_${timings.op}_handled_failure_step`, step);
  } catch {
    /* diagnostics must never break the operation they describe */
  }
}

/**
 * Shared post-create finalization: enable squash merge + template flag, enable Actions, resolve the
 * default branch's head SHA, and apply the branch-protection ruleset. Run identically for freshly
 * created, repaired, and adopted pre-existing repos so the paths never drift. Returns the head SHA.
 */
async function finalizeRepo(
  octokit: Octokit,
  org: string,
  repoName: string,
  opts: {
    is_template_repo?: boolean;
    branch_protection?: BranchProtectionConfig;
    created_repo_ref?: { id?: number; created?: boolean };
    ensure_create_lease?: () => Promise<void>;
    create_lease_signal?: AbortSignal;
  },
  scope?: Sentry.Scope,
  timings?: StepTimings
): Promise<string> {
  const {
    is_template_repo,
    branch_protection = DEFAULT_BRANCH_PROTECTION,
    created_repo_ref,
    ensure_create_lease,
    create_lease_signal
  } = opts;
  const abortReq = create_lease_signal ? { request: { signal: create_lease_signal } } : {};
  const assertLeaseActive = async () => {
    if (create_lease_signal?.aborted) {
      throw create_lease_signal.reason instanceof Error
        ? create_lease_signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
    await ensure_create_lease?.();
    if (create_lease_signal?.aborted) {
      throw create_lease_signal.reason instanceof Error
        ? create_lease_signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
  };
  const isLeaseLost = (err: unknown): boolean =>
    err instanceof CreateRepoLeaseLostError || Boolean(create_lease_signal?.aborted);
  const rethrowLeaseLost = (err: unknown): never => {
    if (err instanceof CreateRepoLeaseLostError) throw err;
    if (create_lease_signal?.aborted) {
      throw create_lease_signal.reason instanceof Error
        ? create_lease_signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
    throw err;
  };

  // Read repository metadata FIRST — before mutating repo settings or Actions permissions — both
  // to resolve the actual default branch (a fork inherits upstream's default branch) AND to verify
  // that the repository currently at `org/repoName` is still the exact repository ID created by
  // this attempt rather than a replacement that took the name after archival.
  scope?.setTag("github_operation", "get_default_branch");
  const repoMeta = await timeStep(timings, "get_default_branch", () =>
    retryWithBackoff(
      async () => {
        await assertLeaseActive();
        return await octokit.request("GET /repos/{owner}/{repo}", {
          owner: org,
          repo: repoName,
          ...abortReq
        });
      },
      3, // maxRetries
      1000, // baseDelayMs
      scope,
      create_lease_signal
    )
  );
  if (
    created_repo_ref?.created === true &&
    typeof created_repo_ref.id === "number" &&
    typeof repoMeta.data.id === "number" &&
    repoMeta.data.id !== created_repo_ref.id
  ) {
    // The repository created by generate/fork was archived and replaced by a different repo under
    // the same name before finalization started. Abort BEFORE changing settings, Actions, or rules
    // with a bounded retryable Error (NOT PendingArchiveInFlightError, which skips retry_count).
    scope?.setTag("create_aborted_repo_identity_changed", "true");
    throw new Error(
      `Repository ${org}/${repoName} identity changed before finalization (created id=${created_repo_ref.id}, found id=${repoMeta.data.id}); aborting finalization`
    );
  }
  // When adopting an existing repository (`created_repo_ref.created !== true`), still expose the
  // adopted repository's immutable numeric ID so callers (such as retried `create_repo` jobs) can
  // verify whether they re-adopted the exact repository created by their own prior attempt.
  if (created_repo_ref && created_repo_ref.id === undefined && typeof repoMeta.data.id === "number") {
    created_repo_ref.id = repoMeta.data.id;
  }

  // Enable squash merging; set template flag when applicable. These are non-essential settings on an
  // otherwise-usable repo, and this finalize runs on idempotent re-runs against already-existing
  // (adopted) repos too — so log-and-continue on failure rather than failing the whole creation,
  // matching the enable-Actions and ruleset steps below (except lease loss, which must abort).
  scope?.setTag("github_operation", "patch_repo_settings");
  try {
    await timeStep(timings, "patch_repo_settings", () =>
      retryWithBackoff(
        async () => {
          await assertLeaseActive();
          return await octokit.request("PATCH /repos/{owner}/{repo}", {
            owner: org,
            repo: repoName,
            allow_squash_merge: true,
            is_template: is_template_repo ? true : false,
            ...abortReq
          });
        },
        3, // maxRetries
        1000, // baseDelayMs
        scope,
        create_lease_signal
      )
    );
  } catch (patchErr) {
    if (isLeaseLost(patchErr)) rethrowLeaseLost(patchErr);
    console.error("Error patching repo settings (squash merge / template flag)", patchErr);
    scope?.setTag("patch_repo_settings_failed", "true");
    attachHandledFailureTimings(timings, scope, "patch_repo_settings", patchErr);
    Sentry.captureException(patchErr, scope);
  }
  // Enable GitHub Actions (workaround for GitHub bug where Actions isn't always enabled on template-generated repos)
  scope?.setTag("github_operation", "enable_actions");
  try {
    await timeStep(timings, "enable_actions", () =>
      retryWithBackoff(
        async () => {
          await assertLeaseActive();
          return await octokit.request("PUT /repos/{owner}/{repo}/actions/permissions", {
            owner: org,
            repo: repoName,
            enabled: true,
            allowed_actions: "all",
            ...abortReq
          });
        },
        3,
        1000,
        scope,
        create_lease_signal
      )
    );
  } catch (actionsErr) {
    if (isLeaseLost(actionsErr)) rethrowLeaseLost(actionsErr);
    console.error("Error enabling GitHub Actions", actionsErr);
    scope?.setTag("enable_actions_failed", "true");
    attachHandledFailureTimings(timings, scope, "enable_actions", actionsErr);
    Sentry.captureException(actionsErr, scope);
  }
  const defaultBranch = repoMeta.data.default_branch || "main";
  scope?.setTag("default_branch", defaultBranch);
  scope?.setTag("github_operation", "get_head_sha");
  scope?.setTag("ref", `heads/${defaultBranch}`);
  // NOTE (2026-09-07 latency hunt): this is the call with the deepest retry ladder in the path —
  // maxRetries 5 / baseDelayMs 3000 = 3+6+12+24+48 = 93s of sleep if it 404s all the way. The
  // incident logs contain no retry lines at all, so the ladder did NOT fire; this timing exists to
  // keep proving that from the data rather than from absence-of-logs.
  const heads = await timeStep(timings, "get_head_sha", () =>
    retryWithBackoff(
      async () => {
        await assertLeaseActive();
        return await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
          owner: org,
          repo: repoName,
          ref: `heads/${defaultBranch}`,
          ...abortReq
        });
      },
      5, // maxRetries
      3000, // baseDelayMs
      scope,
      create_lease_signal
    )
  );
  scope?.setTag("head_sha", heads.data.object.sha);

  // Apply branch protection ruleset per the assignment's configuration.
  scope?.setTag("github_operation", "create_branch_protection_ruleset");
  try {
    await assertLeaseActive();
    await applyBranchProtectionRuleset(org, repoName, branch_protection, scope, timings, {
      ensureLease: ensure_create_lease,
      signal: create_lease_signal
    });
  } catch (rulesetError) {
    if (isLeaseLost(rulesetError)) rethrowLeaseLost(rulesetError);
    // Log but don't fail repo creation if ruleset creation fails
    console.error("Error applying branch protection ruleset", rulesetError);
    scope?.setTag("ruleset_creation_failed", "true");
    // Coarse fallback only: this catch sits OUTSIDE applyBranchProtectionRuleset, so the throw may
    // have come from any of its timed sub-steps (ruleset_get_octokit / _list / _detail / _write) or
    // from untimed code between them. stepForError picks the exact one when it can.
    attachHandledFailureTimings(timings, scope, "branch_protection_ruleset", rulesetError);
    Sentry.captureException(rulesetError, scope);
  }

  return heads.data.object.sha as string;
}

/**
 * Step-level timing wrapper around repo creation. See _shared/stepTimings.ts for the measurement
 * that motivated it: 58 prod `create_repo` messages on 2026-09-07 took p50 279.5s each (vs
 * sync_student_team p50 1.0s on the same pods), with only ~5s of that explained (the template
 * generate call, timestamped in the logs) and ~275s spent inside code that logged nothing.
 *
 * The body is untouched and lives in `createRepoInstrumented`; this wrapper only creates the
 * collector and reports it from a `finally`, so the breakdown is emitted on the throw path too.
 * Note that `total_ms` here is createRepo's OWN wall time: the async worker wraps this whole call
 * in `getCreateContentLimiter(org).schedule(...)`, so any wait for a limiter slot happens before we
 * are entered and is deliberately not part of this number.
 */
export async function createRepo(
  org: string,
  repoName: string,
  template_repo: string,
  options: CreateRepoOptions = {},
  scope?: Sentry.Scope
): Promise<string> {
  const timings = new StepTimings("create_repo", {
    meta: {
      org,
      repo_name: repoName,
      template_repo,
      creation_method: options.creation_method ?? "template"
    }
  });
  try {
    return await createRepoInstrumented(org, repoName, template_repo, options, scope, timings);
  } catch (error) {
    // The ONLY place that knows an error was not recovered from. Individual steps throw routinely
    // (poll misses on a freshly generated repo, the 422 that opens the duplicate-repo path, the
    // non-essential finalize settings), and every one of those is caught downstream — so `time()`
    // deliberately does not flag them and this catch promotes the one that actually escaped.
    timings.noteEscapingError(error);
    throw error;
  } finally {
    timings.finish((snapshot) => attachStepTimingsToScope(snapshot, scope));
  }
}

async function createRepoInstrumented(
  org: string,
  repoName: string,
  template_repo: string,
  options: CreateRepoOptions,
  scope: Sentry.Scope | undefined,
  timings: StepTimings
): Promise<string> {
  const { is_template_repo, creation_method = "template", branch_protection = DEFAULT_BRANCH_PROTECTION } = options;
  scope?.setTag("github_operation", "create_repo");
  scope?.setTag("org", org);
  scope?.setTag("repo_name", repoName);
  scope?.setTag("template_repo", template_repo);
  scope?.setTag("is_template", is_template_repo?.toString() || "false");
  scope?.setTag("creation_method", creation_method);

  // E2E stub seam: skip every GitHub call (template-generate, fork, wait-ready,
  // PATCH settings, enable Actions, GET head, applyBranchProtectionRuleset).
  // Record the intent and return a deterministic fake SHA so downstream code
  // (which inserts the repositories row itself) keeps flowing.
  if (isGithubStubEnabled()) {
    await recordE2eGithubCall(
      "createRepo",
      {
        org,
        repoName,
        template_repo,
        is_template_repo: !!is_template_repo,
        creation_method,
        branch_protection
      },
      scope
    );
    if (options.created_repo_ref) {
      options.created_repo_ref.created = true;
      if (options.created_repo_ref.id === undefined) {
        options.created_repo_ref.id = Number.parseInt(fnv1aHex(`${org}/${repoName}`.toLowerCase()), 16);
      }
    }
    return stubFakeSha("e2e-stub-", repoName);
  }

  // Timed because it is not free on a cold isolate: the FIRST getOctoKit in a process does
  // `GET /app/installations` and constructs one throttled Octokit per installation. On a warm
  // isolate this is a map lookup and should read as ~0ms — which is itself the useful signal.
  const octokit = await timeStep(timings, "get_octokit", () => getOctoKit(org, scope));
  if (!octokit) {
    throw new UserVisibleError("No GitHub installation found for organization " + org);
  }
  const owner = template_repo.split("/")[0];
  const repo = template_repo.split("/")[1];

  const createAbortReq = options.create_lease_signal ? { request: { signal: options.create_lease_signal } } : {};
  const assertCreateLeaseActive = async () => {
    if (options.create_lease_signal?.aborted) {
      throw options.create_lease_signal.reason instanceof Error
        ? options.create_lease_signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
    await options.ensure_create_lease?.();
    if (options.create_lease_signal?.aborted) {
      throw options.create_lease_signal.reason instanceof Error
        ? options.create_lease_signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
  };

  // Runs the create step (generate or fork) then blocks until GitHub finishes populating the repo.
  // Both APIs mirror content asynchronously, so we must wait for size>0 before reading the head SHA
  // (previously only the fork path waited — the generate path could read an empty ref and fail, or
  // return before content landed). Shared by the fresh-create path and the delete+regenerate repair
  // path so the two never drift.
  const createAndWaitReady = async (): Promise<void> => {
    await assertCreateLeaseActive();
    if (creation_method === "fork") {
      // Fork the upstream into our org with the chosen name. Forks are
      // asynchronous on GitHub's side, so we poll for size > 0 below.
      const forkResp = await timeStep(timings, "create_fork", () =>
        retryWithBackoff(
          async () => {
            await assertCreateLeaseActive();
            return await octokit.request("POST /repos/{owner}/{repo}/forks", {
              owner,
              repo,
              organization: org,
              name: repoName,
              default_branch_only: true,
              ...createAbortReq
            });
          },
          2, // maxRetries
          5000, // baseDelayMs
          scope,
          options.create_lease_signal
        )
      );
      if (options.created_repo_ref && typeof forkResp?.data?.id === "number") {
        options.created_repo_ref.id = forkResp.data.id;
        options.created_repo_ref.created = true;
      }
    } else {
      // The one step whose cost we already know from the incident logs: "Creating repo ... via
      // template" at 04:01:00.673 and its response at 04:01:05.569, i.e. ~4.9s. Timed anyway so the
      // single summary line is self-contained and we do not have to correlate two log lines again.
      const resp = await timeStep(timings, "template_generate", () =>
        retryWithBackoff(
          async () => {
            await assertCreateLeaseActive();
            return await octokit.request("POST /repos/{template_owner}/{template_repo}/generate", {
              template_repo: repo,
              template_owner: owner,
              owner: org,
              name: repoName,
              private: true,
              ...createAbortReq
            });
          },
          2, // maxRetries
          5000, // baseDelayMs
          scope,
          options.create_lease_signal
        )
      );
      if (options.created_repo_ref && typeof resp?.data?.id === "number") {
        options.created_repo_ref.id = resp.data.id;
        options.created_repo_ref.created = true;
      }
      console.log(JSON.stringify(resp.headers, null, 2));
    }
    // On the delete+regenerate repair path this whole closure runs TWICE; StepTimings accumulates
    // per step and reports the call count in `repeated`, so a second pass is visible rather than
    // silently doubling a step's number.
    await waitForRepoReady(octokit, org, repoName, scope, timings);
    await assertCreateLeaseActive();
  };

  scope?.setTag("github_operation", "create_repo_request");
  scope?.setTag("template_repo", template_repo);
  scope?.setTag("template_owner", owner);
  scope?.setTag("repo_name", repoName);
  scope?.setTag("org", org);
  console.log("Creating repo", template_repo, owner, repoName, org, "via", creation_method);

  // Drain any pending `archive_repo_and_lock` job for this exact repo name before creating or
  // adopting a repository on GitHub. Without this barrier, a recreated assignment queued on
  // `async_calls` can overtake a pending low-priority archive and adopt deleted repo content.
  await timeStep(timings, "drain_pending_archive", () =>
    drainPendingArchiveBeforeCreate(
      octokit,
      org,
      repoName,
      options.create_enqueued_at,
      scope,
      options.create_lease_id,
      options.prior_created_repo_id
    )
  );
  // Once past the archive barrier, promote `'create'` -> `'create_active'` so any concurrent
  // deletion transaction that commits after this point defers archival until creation finishes.
  await options.promote_create_lease?.();

  // Preflight the fork source ONCE, before any create attempt. Hoisted out of createAndWaitReady
  // (which runs twice on the delete+regenerate repair path) because the answer cannot change
  // between those two passes, and because a doomed fork holds a content-limiter slot.
  //
  // An unforkable source is NOT automatically a failure. createRepo is idempotent: when the
  // destination already exists with content, the create call 422s on the duplicate name and the
  // catch below ADOPTS it. Parking on the preflight alone would break that re-run for any
  // assignment whose repos were provisioned while forking was still allowed and whose handout was
  // made private afterwards -- work that used to succeed would start reporting a config error.
  // So when the source cannot be forked, ask whether there is anything to adopt before giving up.
  let adoptWithoutCreating = false;
  if (creation_method === "fork") {
    try {
      await timeStep(timings, "assert_source_forkable", () =>
        assertSourceForkable(octokit, owner, repo, template_repo)
      );
    } catch (preflightErr) {
      if (!(preflightErr instanceof NonRetryableRepoError)) throw preflightErr;
      const adoptable = await timeStep(timings, "adoptable_destination_probe", () =>
        destinationHasContent(octokit, org, repoName)
      );
      if (!adoptable) throw preflightErr;
      scope?.setTag("adopted_despite_unforkable_source", "true");
      timings.setMeta("adopted_despite_unforkable_source", true);
      adoptWithoutCreating = true;
    }
  }

  try {
    if (adoptWithoutCreating) {
      // Nothing to create: fall through to the shared finalize block, exactly as the
      // duplicate-name adoption path below does.
    } else {
      await createAndWaitReady();
    }
  } catch (createErr) {
    if (isRepoNameAlreadyExistsError(createErr)) {
      // Before adopting a pre-existing repository on 422, re-check the archive barrier: if a
      // compensating archive for a late stale creation arrived while our create request was in
      // flight, draining it frees the name so we regenerate cleanly instead of adopting stale work.
      const drainedLateArchive = await timeStep(timings, "recheck_pending_archive_on_exists", () =>
        drainPendingArchiveBeforeCreate(
          octokit,
          org,
          repoName,
          options.create_enqueued_at,
          scope,
          options.create_lease_id,
          options.prior_created_repo_id
        )
      );
      if (drainedLateArchive === "freed") {
        await createAndWaitReady();
      } else {
        // Validate the destination identity and archived state before adopting: if GitHub still
        // redirects the name to a recently archived/renamed repository while freeing the name,
        // wait briefly and retry creation rather than adopting the archived redirect.
        scope?.setTag("repo_already_exists", "true");
        timings.setMeta("repo_already_exists", true);
        let destState = await timeStep(timings, "check_adoptable_destination", () =>
          checkAdoptableDestination(octokit, org, repoName)
        );
        scope?.setTag("existing_repo_state", destState);
        if (destState === "archived_in_place") {
          throw new NonRetryableRepoError(
            `Cannot create repository ${org}/${repoName}: an archived repository already exists under this exact name`
          );
        }
        let settledByCreate = false;
        if (destState === "redirect" || destState === "missing") {
          await timeStep(
            timings,
            "post_archive_settle_sleep",
            () => new Promise((resolve) => setTimeout(resolve, 2000))
          );
          try {
            await createAndWaitReady();
            settledByCreate = true;
          } catch (retryErr) {
            if (!isRepoNameAlreadyExistsError(retryErr)) {
              throw retryErr;
            }
            destState = await checkAdoptableDestination(octokit, org, repoName);
            scope?.setTag("existing_repo_state", destState);
            if (destState === "archived_in_place") {
              throw new NonRetryableRepoError(
                `Cannot create repository ${org}/${repoName}: an archived repository already exists under this exact name`
              );
            }
            if (destState === "redirect" || destState === "missing") {
              // Bounded retry (NOT PendingArchiveInFlightError, which does not consume retry_count):
              // if GitHub never releases the redirected name, the job will eventually dead-letter.
              throw new Error(
                `Repository name ${org}/${repoName} is still resolving to ${destState} after archival; retrying`
              );
            }
            // Otherwise destState is "adoptable" or "empty" — fall through below to adopt or repair.
          }
        }
        if (!settledByCreate) {
          const empty = destState === "empty";
          scope?.setTag("existing_repo_empty", empty.toString());
          timings.setMeta("existing_repo_empty", empty);
          if (empty) {
            // Diagnose the source first: a genuinely-broken template must yield a precise,
            // non-retryable error instead of an endless delete/regenerate loop.
            await timeStep(timings, "assert_source_not_empty", () =>
              assertSourceNotEmpty(octokit, owner, repo, template_repo)
            );
            // Safety invariant: only ever delete a VERIFIED-EMPTY repo, and never the template/source.
            if (org === owner && repoName === repo) {
              throw new NonRetryableRepoError(`Refusing to delete ${org}/${repoName}: it is the template/source repo`);
            }
            scope?.setTag("github_operation", "delete_empty_repo_for_repair");
            await assertCreateLeaseActive();
            try {
              await timeStep(timings, "delete_empty_repo_for_repair", () =>
                octokit.request("DELETE /repos/{owner}/{repo}", {
                  owner: org,
                  repo: repoName,
                  ...createAbortReq
                })
              );
            } catch (delErr) {
              if (options.create_lease_signal?.aborted) {
                throw options.create_lease_signal.reason instanceof Error
                  ? options.create_lease_signal.reason
                  : new CreateRepoLeaseLostError(`${org}/${repoName}`);
              }
              if (!(delErr instanceof RequestError) || delErr.status !== 404) throw delErr;
            }
            // GitHub frees the name shortly after deletion; give it a moment before regenerating.
            // Timed (not changed) so this fixed 2s is attributed rather than showing up as
            // unaccounted_ms — the whole point of the instrumentation is that nothing is unexplained.
            await timeStep(timings, "post_delete_sleep", () => new Promise((resolve) => setTimeout(resolve, 2000)));
            try {
              await createAndWaitReady();
            } catch (repairErr) {
              // If the regenerated repo still never receives content, diagnose the source. A genuinely
              // empty/missing template makes assertSourceNotEmpty throw a terminal NonRetryableRepoError.
              // If the source is HEALTHY, the repo has simply not finished mirroring yet — a transient
              // condition, so let the original readiness error propagate as retryable rather than
              // dead-lettering a slow-but-fine repo on the first attempt.
              if (repairErr instanceof UserVisibleError && repairErr.message.includes("did not become ready")) {
                console.error("Repaired repo did not become ready after delete+regenerate", repairErr);
                await timeStep(timings, "assert_source_not_empty", () =>
                  assertSourceNotEmpty(octokit, owner, repo, template_repo)
                );
              }
              throw repairErr;
            }
          }
          // else: existing live non-empty repo — fall through to the shared finalize block to adopt it.
        }
      }
    } else if (createErr instanceof UserVisibleError && createErr.message.includes("did not become ready")) {
      // The create call succeeded but the repo has not received content yet. Diagnose the source: a
      // genuinely empty/missing template makes assertSourceNotEmpty throw a terminal
      // NonRetryableRepoError. If the source is HEALTHY, GitHub has simply not finished mirroring — a
      // transient condition, so re-throw the original readiness error as retryable rather than
      // dead-lettering a slow-but-fine repo on the first attempt.
      console.error("Repo did not become ready after create", createErr);
      await timeStep(timings, "assert_source_not_empty", () =>
        assertSourceNotEmpty(octokit, owner, repo, template_repo)
      );
      throw createErr;
    } else if (isForkingDisabledError(createErr)) {
      // The preflight above should have caught this, so reaching here means the policy changed
      // under us (or GitHub disagreed with `allow_forking`). Either way it is deterministic: park
      // the row with the same remedy rather than letting it ride the generic retry ladder.
      console.error("Error creating repo: forking disabled for source", createErr);
      const sourceIsPrivate = await isRepoPrivate(octokit, owner, repo);
      throw new NonRetryableRepoError(forkingDisabledMessage(template_repo, owner, sourceIsPrivate));
    } else {
      console.error("Error creating repo", createErr);
      throw createErr;
    }
  }

  scope?.setTag("github_operation", "create_repo_request_done");
  await options.ensure_create_lease?.();
  // Shared finalize (settings, Actions, head SHA, branch protection) for fresh, repaired, and
  // adopted-pre-existing repos alike.
  return await finalizeRepo(
    octokit,
    org,
    repoName,
    {
      is_template_repo,
      branch_protection,
      created_repo_ref: options.created_repo_ref,
      ensure_create_lease: options.ensure_create_lease,
      create_lease_signal: options.create_lease_signal
    },
    scope,
    timings
  );
}

/**
 * Checks if a RequestError indicates a duplicate ruleset (by ID/name or "already exists" message)
 */
function checkIfDuplicateRulesetError(e: RequestError): boolean {
  // Check error message for duplicate indicators
  const message = e.message?.toLowerCase() || "";
  if (message.includes("already exists") || message.includes("duplicate") || message.includes("name already")) {
    return true;
  }

  // Check response.errors array for duplicate indicators
  const errors = e.response?.data?.errors;
  if (Array.isArray(errors)) {
    for (const error of errors) {
      const errorMessage =
        typeof error === "string" ? error.toLowerCase() : (error?.message || error?.field || "").toLowerCase();

      if (
        errorMessage.includes("already exists") ||
        errorMessage.includes("duplicate") ||
        errorMessage.includes("name already") ||
        errorMessage.includes("id already")
      ) {
        return true;
      }
    }
  }

  // Check response.data.message for duplicate indicators
  const responseMessage = e.response?.data?.message?.toLowerCase() || "";
  if (
    responseMessage.includes("already exists") ||
    responseMessage.includes("duplicate") ||
    responseMessage.includes("name already")
  ) {
    return true;
  }

  return false;
}

/**
 * Apply (create, update, or delete) the per-assignment branch-protection
 * ruleset on the default branch of a repo. Idempotent — looks up any existing
 * ruleset by name and decides what to do via planBranchProtectionAction.
 */
export async function applyBranchProtectionRuleset(
  org: string,
  repoName: string,
  cfg: BranchProtectionConfig,
  scope?: Sentry.Scope,
  timings?: StepTimings,
  leaseFence?: { ensureLease?: () => Promise<void>; signal?: AbortSignal }
): Promise<void> {
  const abortReq = leaseFence?.signal ? { request: { signal: leaseFence.signal } } : {};
  const assertLeaseActive = async () => {
    if (leaseFence?.signal?.aborted) {
      throw leaseFence.signal.reason instanceof Error
        ? leaseFence.signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
    await leaseFence?.ensureLease?.();
    if (leaseFence?.signal?.aborted) {
      throw leaseFence.signal.reason instanceof Error
        ? leaseFence.signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
  };
  scope?.setTag("github_operation", "apply_branch_protection_ruleset");
  scope?.setTag("org", org);
  scope?.setTag("repo_name", repoName);
  scope?.setTag("block_force_push", String(cfg.blockForcePush));
  scope?.setTag("require_pull_request", String(cfg.requirePullRequest));
  scope?.setTag("required_reviewers", String(cfg.requiredReviewers));

  // No protection requested → nothing to enforce. Skip every rulesets endpoint
  // (the GET list/detail, and any create/update/delete) entirely. Two reasons:
  // there is no rule to add, and on installations whose GitHub App lacks the
  // repository-administration permission (e.g. staging) any rulesets call 403s,
  // which would otherwise fail handout/repo creation. This is placed before the
  // E2E stub seam so a no-op stays a true no-op in every mode. NOTE: we
  // intentionally do NOT delete a pre-existing same-named ruleset when
  // protection is turned off — no caller relies on that reconfigure behavior.
  if (requestsNoBranchProtection(cfg)) {
    scope?.setTag("ruleset_action", "skip_no_rules");
    return;
  }

  // E2E stub seam — record the intent and skip the GitHub round-trip.
  if (isGithubStubEnabled()) {
    await recordE2eGithubCall("applyBranchProtectionRuleset", { org, repoName, cfg }, scope);
    return;
  }

  const octokit = await timeStep(timings, "ruleset_get_octokit", () => getOctoKit(org, scope));
  if (!octokit) {
    throw new UserVisibleError("No GitHub installation found for organization " + org);
  }

  // Find an existing Pawtograder-managed ruleset by name. We don't touch
  // rulesets users created themselves under a different name.
  let existingRulesetId: number | null = null;
  let existingRules: Parameters<typeof planBranchProtectionAction>[1] = null;
  try {
    // Broken out as its own step: this is a PAGINATED list, so it is one request per page and the
    // count is not bounded by anything in our code.
    await assertLeaseActive();
    const existing = await timeStep(timings, "ruleset_list", () =>
      octokit.paginate("GET /repos/{owner}/{repo}/rulesets", {
        owner: org,
        repo: repoName,
        per_page: 100,
        ...abortReq
      })
    );
    const ours = existing.find((r) => r.name === BRANCH_PROTECTION_RULESET_NAME);
    if (ours) {
      existingRulesetId = ours.id;
      await assertLeaseActive();
      const detail = await timeStep(timings, "ruleset_detail", () =>
        octokit.request("GET /repos/{owner}/{repo}/rulesets/{ruleset_id}", {
          owner: org,
          repo: repoName,
          ruleset_id: ours.id,
          ...abortReq
        })
      );
      // detail.data.rules has the same shape we build. Cast to the helper type.
      existingRules = (detail.data.rules ?? []) as NonNullable<typeof existingRules>;
    }
  } catch (e) {
    if (e instanceof CreateRepoLeaseLostError || leaseFence?.signal?.aborted) {
      throw e instanceof CreateRepoLeaseLostError
        ? e
        : leaseFence?.signal?.reason instanceof Error
          ? leaseFence.signal.reason
          : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
    if (e instanceof RequestError && e.status === 404) {
      // No rulesets endpoint available (very old plan tier) — treat as absent.
      existingRulesetId = null;
      existingRules = null;
    } else if (isBranchProtectionUnsupportedError(e)) {
      // Private repos in a free org can't use rulesets at all. Return instead of
      // falling through: the create/update we'd attempt next is gated by the same
      // plan and would fail identically. Expected on non-paid orgs, so it is a
      // plain log — not a warning, and not a Sentry event.
      scope?.setTag("ruleset_unsupported_by_plan", "true");
      console.log(`Branch protection rulesets unavailable on this GitHub plan for ${org}/${repoName} — skipping`);
      return;
    } else {
      // List failures shouldn't kill repo creation. Fall through assuming none.
      console.warn(`Could not list rulesets for ${org}/${repoName}:`, e);
      // `ruleset_list` is the fallback, not the assumption: this catch also covers the ruleset
      // DETAIL request a few lines up, and that is exactly the misattribution stepForError fixes.
      attachHandledFailureTimings(timings, scope, "ruleset_list", e);
      Sentry.captureException(e, scope);
      existingRulesetId = null;
      existingRules = null;
    }
  }

  const action = planBranchProtectionAction(cfg, existingRules);
  scope?.setTag("ruleset_action", action.kind);
  if (action.kind === "noop") {
    return;
  }

  const body = (rules: typeof existingRules) => ({
    owner: org,
    repo: repoName,
    name: BRANCH_PROTECTION_RULESET_NAME,
    target: "branch" as const,
    enforcement: "active" as const,
    bypass_actors: [],
    conditions: {
      ref_name: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [] as string[]
      }
    },
    rules: (rules ?? []) as never
  });

  try {
    if (action.kind === "create") {
      await timeStep(timings, "ruleset_write", () =>
        retryWithBackoff(
          async () => {
            await assertLeaseActive();
            return await octokit.request("POST /repos/{owner}/{repo}/rulesets", {
              ...body(action.rules),
              ...abortReq
            });
          },
          3,
          1000,
          scope,
          leaseFence?.signal
        )
      );
      scope?.setTag("ruleset_created", "true");
      return;
    }
    if (action.kind === "update" && existingRulesetId != null) {
      await timeStep(timings, "ruleset_write", () =>
        retryWithBackoff(
          async () => {
            await assertLeaseActive();
            return await octokit.request("PUT /repos/{owner}/{repo}/rulesets/{ruleset_id}", {
              ...body(action.rules),
              ruleset_id: existingRulesetId,
              ...abortReq
            });
          },
          3,
          1000,
          scope,
          leaseFence?.signal
        )
      );
      scope?.setTag("ruleset_updated", "true");
      return;
    }
    if (action.kind === "delete" && existingRulesetId != null) {
      await timeStep(timings, "ruleset_write", () =>
        retryWithBackoff(
          async () => {
            await assertLeaseActive();
            return await octokit.request("DELETE /repos/{owner}/{repo}/rulesets/{ruleset_id}", {
              owner: org,
              repo: repoName,
              ruleset_id: existingRulesetId,
              ...abortReq
            });
          },
          3,
          1000,
          scope,
          leaseFence?.signal
        )
      );
      scope?.setTag("ruleset_deleted", "true");
      return;
    }
  } catch (e) {
    if (e instanceof CreateRepoLeaseLostError || leaseFence?.signal?.aborted) {
      throw e instanceof CreateRepoLeaseLostError
        ? e
        : leaseFence?.signal?.reason instanceof Error
          ? leaseFence.signal.reason
          : new CreateRepoLeaseLostError(`${org}/${repoName}`);
    }
    if (e instanceof RequestError) {
      // Treat duplicate-creation as success (race between create and an
      // earlier worker invocation): the ruleset already exists.
      if ((e.status === 422 || e.status === 409) && checkIfDuplicateRulesetError(e)) {
        scope?.setTag("ruleset_already_exists", "true");
        return;
      }
    }
    // Free GitHub accounts can't enable branch protection on private repos.
    if (isBranchProtectionUnsupportedError(e)) {
      scope?.setTag("ruleset_unsupported_by_plan", "true");
      console.log(`Branch protection ruleset not supported by GitHub plan for ${org}/${repoName} — skipping`);
      return;
    }
    throw e;
  }
}

/**
 * Back-compat shim for callers that historically just wanted to install the
 * default "block force-push" ruleset (e.g. CheckBranchProtection.ts). New
 * callers should use applyBranchProtectionRuleset directly with an explicit
 * BranchProtectionConfig.
 */
export async function createBranchProtectionRuleset(
  org: string,
  repoName: string,
  scope?: Sentry.Scope
): Promise<void> {
  return applyBranchProtectionRuleset(org, repoName, DEFAULT_BRANCH_PROTECTION, scope);
}

/**
 * Poll GitHub until a freshly-forked repo has finished mirroring. Forks
 * created via the API return 202 immediately but are not usable until the
 * background mirroring completes; the same pattern is already used for
 * template-generated repos in `assignment-create-all-repos`.
 */
async function waitForRepoReady(
  octokit: Octokit,
  org: string,
  repoName: string,
  scope?: Sentry.Scope,
  timings?: StepTimings
): Promise<void> {
  scope?.setTag("github_operation", "wait_for_repo_ready");
  const maxAttempts = 30;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Attempt COUNT is instrumented separately from elapsed time on purpose. The loop is capped at
    // 30 attempts x 2000ms = 60s, so the count is what says whether this loop contributed ~0s or
    // essentially its entire budget — elapsed time alone cannot tell "returned on attempt 1 after a
    // slow GET" apart from "polled 29 times". Against the 2026-09-07 p50 of 279.5s, even the full
    // 60s only covers about a fifth of the gap, so this number bounds how much of the 4.7 minutes
    // this loop can possibly own.
    countStep(timings, "wait_for_repo_ready_attempts");
    try {
      const { data } = await timeStep(timings, "wait_for_repo_ready_requests", () =>
        octokit.request("GET /repos/{owner}/{repo}", {
          owner: org,
          repo: repoName
        })
      );
      // `size` is only refreshed by a lagging GitHub background job — on a freshly generated/forked
      // repo it can stay 0 for minutes even after the content has landed, so it is NOT a reliable
      // readiness signal on its own (a fully-populated repo would time out here). Keep it as a fast
      // positive, but the authoritative signal is the default-branch ref existing: it appears as
      // soon as the initial commit is mirrored, which is exactly "content is ready to read".
      if (data && (data as { size?: number }).size && (data as { size?: number }).size! > 0) {
        return;
      }
      const defaultBranch = (data as { default_branch?: string }).default_branch || "main";
      try {
        await timeStep(timings, "wait_for_repo_ready_requests", () =>
          octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
            owner: org,
            repo: repoName,
            ref: `heads/${defaultBranch}`
          })
        );
        return; // default branch ref exists → the initial commit has landed
      } catch (refErr) {
        // 404/409 → branch not created yet; anything else is a real error.
        if (!(refErr instanceof RequestError) || (refErr.status !== 404 && refErr.status !== 409)) {
          throw refErr;
        }
      }
    } catch (e) {
      if (!(e instanceof RequestError) || e.status !== 404) {
        throw e;
      }
    }
    // The 2000ms sleep is timed but NOT changed: separating sleep from request time is what
    // distinguishes "we deliberately waited" from "GitHub (or a limiter in front of it) made us
    // wait". Together, wait_for_repo_ready_sleep + wait_for_repo_ready_requests is the full cost of
    // this loop.
    await timeStep(timings, "wait_for_repo_ready_sleep", () => new Promise((resolve) => setTimeout(resolve, 2000)));
  }
  throw new UserVisibleError(`Repo ${org}/${repoName} did not become ready in time`);
}
async function listFilesInRepoDirectory(
  octokit: Octokit,
  orgName: string,
  repoName: string,
  path: string
): Promise<FileListing[]> {
  const files = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
    owner: orgName,
    repo: repoName,
    path,
    mediaType: {
      format: "raw"
    },
    per_page: 100
  });
  if (Array.isArray(files.data)) {
    const ret = await Promise.all(
      files.data.map(async (file): Promise<FileListing[]> => {
        if (file.type === "dir") {
          return await listFilesInRepoDirectory(octokit, orgName, repoName, file.path);
        }
        if (file.type === "file") {
          return [
            {
              name: file.name,
              path: file.path,
              size: file.size,
              sha: file.sha
            }
          ];
        } else {
          return [];
        }
      })
    );
    return ret.flat();
  }
  throw new UserVisibleError(`Failed to list files in repo directory: not an array, in ${repoName} at ${path}`);
}
export async function listFilesInRepo(org: string, repo: string, scope?: Sentry.Scope) {
  scope?.setTag("github_operation", "list_files");
  scope?.setTag("org", org);
  scope?.setTag("repo", repo);

  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  return await listFilesInRepoDirectory(octokit, org, repo, "");
}

function isGitHubNotFoundError(error: unknown): boolean {
  return (
    (error instanceof RequestError && error.status === 404) ||
    (error instanceof Error && error.message.includes("Not Found"))
  );
}

/**
 * Read the org installation's repo selection ("all" | "selected") STRAIGHT FROM GitHub.
 *
 * Deliberately not cached, and deliberately not taken from the `installations` array: that array
 * is filled once per isolate and only refilled while empty, so a value read from it is arbitrarily
 * stale. An installation narrowed from "All repositories" to "Only select repositories" would keep
 * reporting "all" for the life of the isolate, and the first live repo dropped from the selection
 * would be read as deleted and durably parked — the exact failure the selection check exists to
 * prevent. Proof has to be fresh to be proof.
 *
 * Costs one app-authenticated request, and only on the 404 path (see
 * `listCollaboratorsOrThrowMissing`), never on the happy path.
 *
 * Returns `undefined` on ANY failure, meaning strictly "could not find out" — never "all" and never
 * "selected". `classifyRepoPresence` maps that to its retryable `unknown` state, so a 5xx or rate
 * limit from this auxiliary lookup cannot terminate a job. Reading it as "selected" would be just
 * as wrong as reading it as "all": one discards a live sync, the other parks a live repo.
 */
export async function fetchRepositorySelection(org: string): Promise<"all" | "selected" | undefined> {
  try {
    const resp = await app.octokit.request("GET /orgs/{org}/installation", { org });
    return resp.data.repository_selection;
  } catch (error) {
    // One failure must NOT be flattened into undefined: a rate limit. Swallowing it here loses the
    // response and its Retry-After before the worker's detectRateLimitType ever sees them, so the
    // job comes back as a generic failure — opening the org-method circuit and counting toward the
    // eight-hour threshold — when the correct answer was "back off for N seconds and try again".
    // Propagate it and let the worker's rate-limit handling do its job.
    if (carriesRateLimitSignal(error)) {
      throw error;
    }
    Sentry.addBreadcrumb({
      category: "github",
      message: `Could not read installation repo selection for ${org}; treating repo presence as unprovable`,
      level: "warning",
      data: { error: error instanceof Error ? error.message : String(error) }
    });
    return undefined;
  }
}

/**
 * Does this error carry the rate-limit signal the async worker keys off?
 *
 * Mirrors the INPUTS of github-async-worker's `detectRateLimitType` (the two rate-limit error
 * classes, a 429, or a 403 carrying Retry-After / an exhausted x-ratelimit-remaining) rather than
 * its decision tree, because all we need here is "is this worth preserving for that function to
 * classify". Erring either way is survivable and neither is silent: a false positive propagates an
 * error the worker then declines to treat as a rate limit, and a false negative just falls back to
 * the `unknown` path, which retries.
 *
 * A plain 403 with no rate-limit headers is deliberately NOT a match — that is a permission
 * problem, and propagating it would trip the org circuit over a lookup we can simply do without.
 */
function carriesRateLimitSignal(error: unknown): boolean {
  if (error instanceof SecondaryRateLimitError || error instanceof PrimaryRateLimitError) return true;
  const status = error instanceof RequestError ? error.status : undefined;
  if (status === 429) return true;
  if (status !== 403) return false;
  const raw = (error as { response?: { headers?: Record<string, unknown> } })?.response?.headers;
  if (!raw) return false;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) headers[k.toLowerCase()] = String(v);
  return headers["retry-after"] !== undefined || headers["x-ratelimit-remaining"] === "0";
}

/**
 * Four states, because the caller has to make two independent decisions from one 404 — may we keep
 * retrying, and may we write the row off — and collapsing them gets one of the two wrong:
 *
 *   present      — 200. The repo is there, so the collaborators 404 was replication lag. Retry.
 *   unknown      — we learned nothing, from either input: the probe ITSELF failed (403, 5xx,
 *                  network), or the installation scope came back undefined because THAT lookup
 *                  failed. Says nothing about the repo and nothing about the row. Retry.
 *   absent       — 404, AND this installation can see every repo in the org, so there was nothing
 *                  to hide: the repo really is gone. Terminal, and provably so — safe to park.
 *   inaccessible — 404, AND the installation is confirmed scoped to SELECTED repos, so a live repo
 *                  we were never granted 404s identically to a deleted one. Terminal for this job
 *                  — retrying cannot make an ungranted repo readable — but NOT proof about the row.
 *
 * `undefined` scope means "we could not find out", and it has to land on `unknown` rather than on
 * `inaccessible`: a transient 5xx or rate limit from the scope lookup would otherwise be
 * indistinguishable from a confirmed selected-repos installation, and would terminate the job —
 * permanently discarding a permission sync, or leaving a genuinely missing row unparked, because
 * an auxiliary lookup blipped. Ignorance is never grounds to stop.
 *
 * `github-check-app-installation` already reads a repo 404 as "installed in the org but not granted
 * access to this repo". Collapsing that into "deleted" would park a LIVE repo; collapsing it into
 * "retry" would spend the 93s ladder and then let a bare 404 escape and trip the org-wide circuit,
 * throttling every other class over one repo. Hence two terminal states rather than one: both stop
 * the work, only `absent` is allowed to change the database.
 */
export type RepoPresence = "present" | "unknown" | "absent" | "inaccessible";

export async function classifyRepoPresence(
  octokit: Octokit,
  owner: string,
  repo: string,
  repositorySelection: "all" | "selected" | undefined
): Promise<RepoPresence> {
  try {
    await octokit.request("GET /repos/{owner}/{repo}", { owner, repo });
    return "present";
  } catch (error) {
    // A rate-limited probe is not "unknown", it is "ask again later", and only the caller's caller
    // knows how to wait. Flattening it here would strip the response and its Retry-After before
    // the worker's detectRateLimitType could see them, so the job would surface as a generic
    // failure — ladder, org-method circuit, error threshold — instead of a backoff. Same reasoning
    // as fetchRepositorySelection; propagating still cannot classify the repo as absent, because
    // this throws instead of returning.
    if (carriesRateLimitSignal(error)) {
      throw error;
    }
    // Status, NOT `isGitHubNotFoundError`. That helper falls back to `message.includes("Not Found")`
    // so that callers doing benign things still recognise a 404 behind a wrapper — but here the
    // answer can DELETE a row's readiness, and a statusless transport/proxy error or a wrapped 5xx
    // whose body happens to carry "Not Found" would then be read as proof of deletion. This is the
    // one place in the file where the loose check is unsafe, so require the real thing.
    const isRealNotFound = error instanceof RequestError && error.status === 404;
    if (!isRealNotFound) {
      // A 5xx, transport error, or non-rate-limited 403 leaves the caller holding the original 404,
      // which the ladder then retries — deliberately. Propagating the probe error instead would be
      // worse, not better: retryWithBackoff only retries 404 / "git repository is empty", so a
      // 5xx would get ZERO retries and land on the worker's generic path, opening the org-method
      // circuit on the first transient blip. Retrying the 404 re-runs this probe too, which is the
      // thing most likely to clear it.
      //
      // Rate limits are the deliberate exception above, because there the worker genuinely knows
      // better than the ladder does: it has Retry-After and a real backoff. For a 5xx it has
      // neither, so the ladder is the better handler. What IS lost is attribution — the escaping
      // error says 404 when the proximate cause was a 500 — so leave the real reason behind.
      Sentry.addBreadcrumb({
        category: "github",
        message: `Presence probe for ${owner}/${repo} failed; repo presence unknown, retrying the original 404`,
        level: "warning",
        data: {
          probe_status: error instanceof RequestError ? error.status : "none",
          probe_error: error instanceof Error ? error.message : String(error)
        }
      });
      return "unknown";
    }
    if (repositorySelection === "all") return "absent";
    if (repositorySelection === "selected") return "inaccessible";
    return "unknown";
  }
}

/**
 * List a repo's collaborators, distinguishing the two things a 404 can mean.
 *
 * The caller wraps this in `retryWithBackoff`, whose 404 ladder exists for read-after-create lag:
 * syncRepoPermissions runs immediately after createRepo in the same worker message, and the
 * collaborators endpoint can 404 briefly on a repo that does exist. A repo that is GONE returns
 * exactly the same 404, and paying the ladder for it costs 93 seconds of a worker slot and then
 * escapes as a bare RequestError — which the async worker reads as a systemic failure and answers
 * by opening the `<org>:sync_repo_permissions` circuit, throttling that method for every other
 * class in the org over one dead row.
 *
 * So ask instead of guessing, and answer the two questions separately:
 *
 *   absent       -> RepositoryMissingError. Terminal AND provable: park the row.
 *   inaccessible -> RepositoryUnreadableError. Terminal but unprovable: stop, touch nothing.
 *   present      -> rethrow the original 404; the ladder covers the lag it was written for.
 *   unknown      -> rethrow too. The probe failed, so we have no grounds to terminate.
 *
 * Both terminal cases are NonRetryableGitHubError, which is what keeps a single dead or ungranted
 * repo out of the org-wide circuit breaker and out of the error-threshold counter. Returning a
 * bare 404 for the inaccessible case instead would spend the full ladder and then be read as a
 * systemic failure — the original incident, just narrowed to selected-repos installations.
 *
 * `resolveRepositorySelection` is a thunk, not a value, for two reasons: it is only needed on the
 * 404 path so the happy path pays nothing for it, and passing it in keeps this function testable —
 * an earlier version read the module-level installation cache directly, and a unit test caught that
 * a cold cache reports `undefined`, degrades to `inaccessible`, and would have left the one branch
 * that must be provably correct never exercised. Production passes
 * `() => fetchRepositorySelection(owner)`, which asks GitHub rather than trusting a cache.
 */
export async function listCollaboratorsOrThrowMissing(
  octokit: Octokit,
  owner: string,
  repo: string,
  resolveRepositorySelection: () => Promise<"all" | "selected" | undefined>,
  options: { affiliation?: "direct" | "outside" | "all" } = {}
) {
  try {
    return await octokit.paginate("GET /repos/{owner}/{repo}/collaborators", {
      owner,
      repo,
      per_page: 100,
      ...(options.affiliation ? { affiliation: options.affiliation } : {})
    });
  } catch (error) {
    const reinterpreted = await reinterpretRepoNotFound(octokit, owner, repo, error, resolveRepositorySelection);
    if (reinterpreted) throw reinterpreted;
    throw error;
  }
}

/**
 * Given an error from a repo-scoped call, decide whether it should be re-reported as a per-repo
 * terminal condition, and which one. Returns undefined to mean "leave this error exactly as it is".
 *
 * Shared by the collaborator read and by the whole-sync backstop, so the "when may we conclude the
 * repo is gone" rule lives in one place. Verifying rather than assuming is what makes the backstop
 * safe to apply broadly: a 404 from
 * `PUT /repos/{owner}/{repo}/collaborators/{username}` can mean the USERNAME does not exist, and
 * treating that as a missing repo would park a live repo because a student deleted their GitHub
 * account. Since this probes the repo before concluding anything, that case comes back `present`
 * and the original error is passed through untouched.
 */
async function reinterpretRepoNotFound(
  octokit: Octokit,
  owner: string,
  repo: string,
  error: unknown,
  resolveRepositorySelection: () => Promise<"all" | "selected" | undefined>
): Promise<RepositoryMissingError | RepositoryUnreadableError | undefined> {
  if (!isGitHubNotFoundError(error)) return undefined;
  const presence = await classifyRepoPresence(octokit, owner, repo, await resolveRepositorySelection());
  if (presence === "inaccessible") {
    return new RepositoryUnreadableError(`${owner}/${repo}`);
  }
  if (presence !== "absent") {
    // present -> the 404 was about something else (a user, a team); unknown -> we have no grounds.
    return undefined;
  }
  // `absent` rests on the scope having been "all", read BEFORE the probe. If an admin narrows the
  // installation in between, a live repo dropped from the selection 404s and that stale "all"
  // would write it off — the failure the fresh lookup exists to prevent, moved inside one call.
  // So confirm the scope again, now that the 404 is in hand.
  //
  // Re-ordering alone would not help: reading only AFTER the probe inverts the race, since a
  // widening between probe and read misleads us identically. Requiring "all" on BOTH sides raises
  // the bar from one administrative change mid-request to two in opposite directions. Costs one
  // request, and only on the path about to write to the database.
  const confirmed = await resolveRepositorySelection();
  if (confirmed === "all") return new RepositoryMissingError(`${owner}/${repo}`);
  if (confirmed === "selected") return new RepositoryUnreadableError(`${owner}/${repo}`);
  return undefined;
}

const GITHUB_MAX_REPO_NAME_LENGTH = 100;
const ARCHIVE_REVOKE_CONCURRENCY = 4;
// Clock-skew tolerance between PostgreSQL enqueue time and GitHub's repository created_at
// timestamp when guarding delayed archive jobs against archiving a newly recreated repository.
const ARCHIVE_RECREATION_CLOCK_SKEW_MS = 5_000;

/** 32-bit FNV-1a as 8 lowercase hex digits: collision-resistant tag when truncating long archive names. */
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Builds the `archived-<timestamp>-<repo>` destination name capped at GitHub's 100-character
 * repository name limit. Long names are truncated with a deterministic 8-hex-digit FNV-1a hash
 * of the full original name (matching `ForgejoWrapper.archivedRepoName`), with an optional
 * short disambiguator appended on a 422 name-collision retry.
 */
export function buildArchivedGitHubRepoName(repo: string, now: Date = new Date(), disambiguator?: string): string {
  const timestamp = now.toISOString().replace(/[:.]/g, "-");
  const base = `archived-${timestamp}-${repo}`;
  const full = disambiguator ? `${base}-${disambiguator}` : base;
  if (full.length <= GITHUB_MAX_REPO_NAME_LENGTH) {
    return full;
  }
  const hash = fnv1aHex(repo.toLowerCase());
  const suffix = disambiguator ? `-${hash}-${disambiguator}` : `-${hash}`;
  const prefixMaxLength = GITHUB_MAX_REPO_NAME_LENGTH - suffix.length;
  return `${base.slice(0, prefixMaxLength)}${suffix}`;
}

/**
 * Returns true iff a GitHub rename redirect target (`redirectedFullName`, `archived`) matches a
 * recognized Pawtograder archival rename for `org/repo`:
 *   1. Same org, `archived === true`, and `archived-` prefix, OR
 *   2. Same org and legacy pre-optimization format `archived-<ISO-or-epoch>-<repo>`.
 */
export function isRecognizedArchivedRedirect(
  org: string,
  repo: string,
  redirectedFullName: string,
  archived: boolean
): boolean {
  const slashIdx = redirectedFullName.indexOf("/");
  const redirectedOwner = slashIdx >= 0 ? redirectedFullName.slice(0, slashIdx) : "";
  const redirectedRepoName = slashIdx >= 0 ? redirectedFullName.slice(slashIdx + 1) : redirectedFullName;
  const isSameOrg = redirectedOwner.toLowerCase() === org.toLowerCase();
  if (!isSameOrg) {
    return false;
  }
  const redirectedLower = redirectedRepoName.toLowerCase();
  const expectedRepoLower = repo.toLowerCase();
  if (archived && redirectedLower.startsWith("archived-")) {
    return true;
  }
  const legacyMatch = /^archived-(\d{4}-\d{2}-\d{2}t\d{2}-\d{2}-\d{2}-\d{3}z|\d{10,16})-(.+)$/.exec(redirectedLower);
  return legacyMatch !== null && legacyMatch[2] === expectedRepoLower;
}

/**
 * Pawtograder grants course-wide student access through `<courseSlug>-students` teams and staff
 * access through `<courseSlug>-staff` teams. Archiving revokes student teams while preserving
 * staff teams.
 */
export function isStudentsTeamSlug(slug: string): boolean {
  return slug.toLowerCase().endsWith("-students");
}

/**
 * Matches a GitHub repository team against Pawtograder's `<courseSlug>-students` convention using
 * BOTH its slug AND its configured name (handling teams whose GitHub-normalized slug carries a
 * collision suffix such as `cs101-students-2` while their configured name is `cs101-students`).
 */
export function isStudentsTeam(team: { slug?: string | null; name?: string | null }): boolean {
  return (
    (typeof team.slug === "string" && isStudentsTeamSlug(team.slug)) ||
    (typeof team.name === "string" && isStudentsTeamSlug(team.name))
  );
}

/** GitHub returns 403 "Repository was archived so is read-only." on writes to an archived repo. */
export function isGitHubArchivedRepoError(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  if (status !== 403) return false;
  const responseMessage = (error as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  const combined =
    `${error instanceof Error ? error.message : String(error)} ${typeof responseMessage === "string" ? responseMessage : ""}`.toLowerCase();
  return combined.includes("archived") && combined.includes("read-only");
}

/** GitHub returns 422 when renaming a repository onto a name that already exists in the org. */
export function isGitHubRepoNameCollisionError(error: unknown): boolean {
  const status = (error as { status?: number })?.status;
  if (status !== 422) return false;
  const data = (
    error as {
      response?: {
        data?: { message?: unknown; errors?: Array<{ field?: unknown; code?: unknown; message?: unknown }> };
      };
    }
  )?.response?.data;
  if (Array.isArray(data?.errors)) {
    const hasNameCollision = data.errors.some((entry) => {
      const field = typeof entry?.field === "string" ? entry.field.toLowerCase() : "";
      const code = typeof entry?.code === "string" ? entry.code.toLowerCase() : "";
      const msg = typeof entry?.message === "string" ? entry.message.toLowerCase() : "";
      return field === "name" && (code === "already_exists" || msg.includes("already exists"));
    });
    if (hasNameCollision) return true;
  }
  const message =
    `${error instanceof Error ? error.message : String(error)} ${typeof data?.message === "string" ? data.message : ""}`.toLowerCase();
  return message.includes("name already exists");
}

async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  shouldStop?: () => boolean
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  const errors: unknown[] = [];

  async function runWorker() {
    while (true) {
      if (shouldStop?.()) return;
      const current = nextIndex++;
      if (current >= items.length) return;
      try {
        await worker(items[current]);
      } catch (error) {
        errors.push(error);
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (errors.length > 0) {
    // Prefer surfacing lease/identity abort errors first, then archived-repo 403 for recovery.
    const leaseAbort = errors.find(
      (e) => e instanceof ArchiveLeaseLostError || e instanceof PendingArchiveInFlightError
    );
    if (leaseAbort) {
      throw leaseAbort;
    }
    const archivedError = errors.find((e) => isGitHubArchivedRepoError(e));
    throw archivedError ?? errors[0];
  }
}

function defaultArchiveDisambiguator(): string {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type ArchiveRepoAndLockOptions = {
  scope?: Sentry.Scope;
  now?: Date;
  concurrency?: number;
  disambiguatorFactory?: () => string;
  /**
   * When provided (ONLY when a live pending DB replacement owner is confirmed to exist), skip
   * archiving if GitHub reports the repository was created strictly after this cutoff (plus
   * clock-skew tolerance). Never set when no live replacement exists, so late stale creations
   * finishing after an assignment deletion are still archived.
   */
  skipIfCreatedAfter?: Date;
  /**
   * Optional immutable numeric GitHub repository ID fence (used by compensating archives for
   * stale `create_repo` orphans). When set, archival only mutates the repository if GitHub's
   * `repoMeta.id` matches `expectedRepoId`, protecting any replacement repository created under
   * the same name regardless of timestamps.
   */
  expectedRepoId?: number;
  /**
   * Optional set of allowed numeric GitHub repository IDs when draining coalesced constrained
   * archive jobs. When non-empty, archival only mutates the repository if `repoMeta.id` is in
   * this set.
   */
  expectedRepoIds?: number[];
  /**
   * Optional out-reference populated when archival skips/aborts because GitHub resolved `(org, repo)`
   * to a different repository ID than expected. Allows `drainPendingArchiveWithClaimer` to retire
   * the stale archive while refusing to let `createRepo` blindly adopt the unverified occupying repo.
   */
  identityMismatchRef?: { mismatched?: boolean; observedRepoId?: number };
  /**
   * Optional callback invoked once the target repository's immutable numeric GitHub ID is observed
   * on the initial GET (and before ANY destructive DELETE or PATCH mutation), allowing callers to
   * durably stamp `expected_repo_id` onto the claimed queue message so a mid-archive crash/retry
   * can never resolve the same name to a replacement repository.
   */
  onObservedRepoId?: (repoId: number) => Promise<void>;
  /**
   * Optional lease-maintenance callback invoked before each destructive GitHub mutation (DELETE
   * or PATCH) AND periodically via an internal heartbeat while requests are in flight. Returns
   * `true` if the lease was renewed (triggering a repository-ID identity check before mutating
   * further), `false` if still valid without renewal, or throws `PendingArchiveInFlightError` /
   * `ArchiveLeaseLostError` if lease ownership was lost (which also aborts in-flight GitHub calls).
   */
  ensureLease?: () => Promise<boolean>;
  /**
   * Heartbeat interval (in ms) for calling `ensureLease` while GitHub requests are in flight.
   * Defaults to 30_000 ms (paired with a 60_000 ms renewal margin on 120s pgmq archive claims).
   */
  leaseRenewIntervalMs?: number;
  /**
   * Optional resolver for the GitHub App installation's `repository_selection` ("all" | "selected").
   * When provided (all production paths via `fetchRepositorySelection(org)`), a 404 is only treated
   * as confirmed repository absence when `repository_selection === "all"` — preventing a
   * selected-repositories installation from retiring an archive claim for an existing private repo
   * it temporarily lost access to.
   */
  resolveSelection?: () => Promise<"all" | "selected" | undefined>;
};

export async function archiveRepoAndLockWithOctokit(
  octokit: Octokit,
  org: string,
  repo: string,
  options?: ArchiveRepoAndLockOptions
): Promise<void> {
  const scope = options?.scope;
  const now = options?.now ?? new Date();
  const concurrency = options?.concurrency ?? ARCHIVE_REVOKE_CONCURRENCY;
  const disambiguatorFactory = options?.disambiguatorFactory ?? defaultArchiveDisambiguator;
  const skipIfCreatedAfter = options?.skipIfCreatedAfter;
  const expectedRepoId = options?.expectedRepoId;
  const expectedRepoIds = options?.expectedRepoIds;
  const identityMismatchRef = options?.identityMismatchRef;
  const ensureLease = options?.ensureLease;
  const leaseRenewIntervalMs = options?.leaseRenewIntervalMs ?? 30_000;
  const resolveSelection = options?.resolveSelection;

  if (repo.includes("/")) {
    const [owner, repoName] = repo.split("/");
    org = owner;
    repo = repoName;
  }
  scope?.setTag("github_operation", "archive_repo");
  scope?.setTag("org", org);
  scope?.setTag("repo", repo);

  let leaseRenewedSinceFetch = false;
  let fatalLeaseError: Error | null = null;
  let repoConfirmedGone = false;
  const archiveAbort = ensureLease ? new AbortController() : null;
  const abortRequestOption = archiveAbort ? { request: { signal: archiveAbort.signal } } : {};
  let heartbeatId: ReturnType<typeof setInterval> | null = null;
  const inFlightLeaseCheckHolder: { current: Promise<boolean> | null } = { current: null };
  let heartbeatStopped = false;

  const runEnsureLease = (): Promise<boolean> => {
    if (fatalLeaseError) {
      return Promise.reject(fatalLeaseError);
    }
    if (!ensureLease) {
      return Promise.resolve(false);
    }
    if (inFlightLeaseCheckHolder.current) {
      return inFlightLeaseCheckHolder.current;
    }
    const promise = (async () => {
      try {
        const renewed = await ensureLease();
        if (renewed) {
          leaseRenewedSinceFetch = true;
        }
        return renewed;
      } catch (leaseErr) {
        const err =
          leaseErr instanceof PendingArchiveInFlightError || leaseErr instanceof ArchiveLeaseLostError
            ? leaseErr
            : new ArchiveLeaseLostError(`${org}/${repo}`);
        fatalLeaseError = err;
        if (archiveAbort && !archiveAbort.signal.aborted) {
          archiveAbort.abort(err);
        }
        throw leaseErr;
      }
    })().finally(() => {
      inFlightLeaseCheckHolder.current = null;
    });
    inFlightLeaseCheckHolder.current = promise;
    return promise;
  };

  if (ensureLease) {
    heartbeatId = setInterval(() => {
      if (heartbeatStopped || fatalLeaseError) return;
      void runEnsureLease().catch(() => {
        // Recorded in fatalLeaseError and aborted via archiveAbort inside runEnsureLease.
      });
    }, leaseRenewIntervalMs);
  }

  try {
    const confirmRepoGone = async (targetOwner = org, targetRepo = repo): Promise<boolean> => {
      if (fatalLeaseError) {
        throw fatalLeaseError;
      }
      if (resolveSelection) {
        const selection = await resolveSelection();
        const presence = await classifyRepoPresence(octokit, targetOwner, targetRepo, selection);
        return presence === "absent";
      }
      try {
        await octokit.request("GET /repos/{owner}/{repo}", {
          owner: targetOwner,
          repo: targetRepo,
          ...abortRequestOption
        });
        return false;
      } catch (probeError) {
        if (fatalLeaseError) {
          throw fatalLeaseError;
        }
        if (isGitHubNotFoundError(probeError)) {
          return true;
        }
        throw probeError;
      }
    };

    // GitHub returns 404 for unauthorized collaborator/team DELETEs even when the grant still exists.
    // Before accepting a DELETE 404, verify that either the grant itself is gone (while the repo is
    // still readable) or the repository itself is confirmed absent.
    const confirmCollaboratorGone = async (
      targetOwner: string,
      targetRepo: string,
      username: string
    ): Promise<boolean> => {
      if (fatalLeaseError) {
        throw fatalLeaseError;
      }
      try {
        await octokit.request("GET /repos/{owner}/{repo}/collaborators/{username}", {
          owner: targetOwner,
          repo: targetRepo,
          username,
          ...abortRequestOption
        });
        // 204 means the user is STILL a collaborator -> DELETE 404 was unauthorized, NOT gone.
        return false;
      } catch (probeError) {
        if (fatalLeaseError) {
          throw fatalLeaseError;
        }
        if (!isGitHubNotFoundError(probeError)) {
          throw probeError;
        }
        if (resolveSelection) {
          const selection = await resolveSelection();
          const presence = await classifyRepoPresence(octokit, targetOwner, targetRepo, selection);
          return presence === "present" || presence === "absent";
        }
        return true;
      }
    };

    const confirmTeamAccessGone = async (
      targetOwner: string,
      targetRepo: string,
      teamSlug: string
    ): Promise<boolean> => {
      if (fatalLeaseError) {
        throw fatalLeaseError;
      }
      try {
        await octokit.request("GET /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}", {
          org: targetOwner,
          team_slug: teamSlug,
          owner: targetOwner,
          repo: targetRepo,
          ...abortRequestOption
        });
        // 204/200 means the team STILL has repository access -> DELETE 404 was unauthorized, NOT gone.
        return false;
      } catch (probeError) {
        if (fatalLeaseError) {
          throw fatalLeaseError;
        }
        if (!isGitHubNotFoundError(probeError)) {
          throw probeError;
        }
        if (resolveSelection) {
          const selection = await resolveSelection();
          const presence = await classifyRepoPresence(octokit, targetOwner, targetRepo, selection);
          return presence === "present" || presence === "absent";
        }
        return true;
      }
    };

    // Read repo metadata (confirming presence, numeric ID, archived status, and created_at), ONLY
    // direct collaborators (never team-inherited staff or org owners, whose DELETE calls are no-ops
    // on GitHub), and repository teams in parallel, paginated so >100 entries are covered.
    const [repoResult, collaboratorsResult, teamsResult] = await Promise.allSettled([
      octokit.request("GET /repos/{owner}/{repo}", { owner: org, repo, ...abortRequestOption }),
      octokit.paginate("GET /repos/{owner}/{repo}/collaborators", {
        owner: org,
        repo,
        affiliation: "direct",
        per_page: 100,
        ...abortRequestOption
      }) as Promise<Array<{ login: string }>>,
      octokit.paginate("GET /repos/{owner}/{repo}/teams", {
        owner: org,
        repo,
        per_page: 100,
        ...abortRequestOption
      }) as Promise<Array<{ slug: string; name?: string | null }>>
    ]);

    if (fatalLeaseError) {
      throw fatalLeaseError;
    }

    if (repoResult.status === "rejected") {
      if (isGitHubNotFoundError(repoResult.reason)) {
        if (resolveSelection) {
          const isReal404 = repoResult.reason instanceof RequestError && repoResult.reason.status === 404;
          const selection = isReal404 ? await resolveSelection() : undefined;
          if (!isReal404 || selection !== "all") {
            scope?.setTag("archive_404_unverified_selection", selection ?? "unknown");
            throw repoResult.reason;
          }
        }
        console.log(`repo ${org}/${repo} not found while archiving; treating as already archived`);
        return;
      }
      throw repoResult.reason;
    }

    const repoMeta = repoResult.value.data as {
      id?: number | bigint;
      archived?: boolean;
      created_at?: string | null;
      full_name?: string | null;
    };
    const normalizeGitHubRepoId = (raw: unknown): number | undefined => {
      if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
        return raw;
      }
      if (typeof raw === "bigint" && raw > 0n && raw <= BigInt(Number.MAX_SAFE_INTEGER)) {
        return Number(raw);
      }
      return undefined;
    };
    const originalRepoId = normalizeGitHubRepoId(repoMeta.id);

    const allowedRepoIds =
      expectedRepoId !== undefined
        ? [expectedRepoId]
        : Array.isArray(expectedRepoIds) && expectedRepoIds.length > 0
          ? expectedRepoIds
          : undefined;
    if (allowedRepoIds && originalRepoId === undefined) {
      scope?.setTag("archive_aborted_missing_repo_id", "true");
      throw new Error(
        `Cannot verify repository identity for fenced archive of ${org}/${repo}: GitHub metadata omitted a valid numeric id (expected one of [${allowedRepoIds.join(", ")}])`
      );
    }
    if (allowedRepoIds && originalRepoId !== undefined && !allowedRepoIds.includes(originalRepoId)) {
      console.log(
        `repo ${org}/${repo} has GitHub ID ${originalRepoId}, expected one of [${allowedRepoIds.join(", ")}]; skipping archive to protect replacement repository`
      );
      scope?.setTag("archive_skipped", "repo_id_mismatch");
      if (identityMismatchRef) {
        identityMismatchRef.mismatched = true;
        identityMismatchRef.observedRepoId = originalRepoId;
      }
      return;
    }

    // GitHub redirects requests for a renamed repository to its new location and Octokit follows
    // redirects by default. If an earlier archive succeeded and only queue acknowledgment failed,
    // redelivery can resolve the original name to the already-renamed archived repo; only treat a
    // redirect as already archived when:
    //   1. The target is in the same org, is archived (`archived: true`), and carries our
    //      `archived-` prefix, OR
    //   2. The target is in the same org and matches the legacy pre-optimization archive format
    //      `archived-<ISO-timestamp>-<original-repo>` (e.g. `archived-2026-12-24T18-30-00-123Z-repo`)
    //      or `archived-<epoch-ms>-<original-repo>` (which renamed repos without setting `archived: true`).
    //      In that case, best-effort lock the legacy rename with `archived: true` and succeed.
    // Unrelated manual renames or unarchived non-legacy targets surface an error instead of being
    // silently skipped.
    const expectedFullName = `${org}/${repo}`.toLowerCase();
    if (typeof repoMeta.full_name === "string" && repoMeta.full_name.toLowerCase() !== expectedFullName) {
      const slashIdx = repoMeta.full_name.indexOf("/");
      const redirectedOwner = slashIdx >= 0 ? repoMeta.full_name.slice(0, slashIdx) : "";
      const redirectedRepoName = slashIdx >= 0 ? repoMeta.full_name.slice(slashIdx + 1) : repoMeta.full_name;
      const isSameOrg = redirectedOwner.toLowerCase() === org.toLowerCase();
      const redirectedLower = redirectedRepoName.toLowerCase();
      const expectedRepoLower = repo.toLowerCase();
      const isAlreadyArchivedRename =
        isSameOrg && repoMeta.archived === true && redirectedLower.startsWith("archived-");
      const legacyMatch = /^archived-(\d{4}-\d{2}-\d{2}t\d{2}-\d{2}-\d{2}-\d{3}z|\d{10,16})-(.+)$/.exec(
        redirectedLower
      );
      const isLegacyArchivedRename = isSameOrg && legacyMatch !== null && legacyMatch[2] === expectedRepoLower;
      if (isAlreadyArchivedRename) {
        console.log(
          `repo ${org}/${repo} redirected to already-archived ${repoMeta.full_name}; treating as already archived`
        );
        scope?.setTag("archive_skipped", "redirected_already_renamed");
        return;
      }
      if (isLegacyArchivedRename) {
        if (repoMeta.archived !== true) {
          if (originalRepoId !== undefined && options?.onObservedRepoId) {
            await options.onObservedRepoId(originalRepoId);
          }
          // Legacy pre-optimization archives renamed the repository without setting `archived: true`,
          // only removed the first page of collaborators, and never revoked `*-students` teams.
          // Revoke any remaining direct collaborators and student teams on the redirected legacy
          // destination before locking it read-only (`archived: true`).
          const [legacyDirectCollaborators, legacyTeams] = await Promise.all([
            octokit.paginate("GET /repos/{owner}/{repo}/collaborators", {
              owner: redirectedOwner,
              repo: redirectedRepoName,
              affiliation: "direct",
              per_page: 100,
              ...abortRequestOption
            }) as Promise<Array<{ login: string }>>,
            octokit.paginate("GET /repos/{owner}/{repo}/teams", {
              owner: redirectedOwner,
              repo: redirectedRepoName,
              per_page: 100,
              ...abortRequestOption
            }) as Promise<Array<{ slug: string; name?: string | null }>>
          ]);
          const legacyStudentTeams = legacyTeams.filter(
            (team) => typeof team.slug === "string" && isStudentsTeam(team)
          );
          const expectedLegacyFullName = `${redirectedOwner}/${redirectedRepoName}`.toLowerCase();
          const verifyLegacyDestinationIdentity = async (): Promise<"proceed" | "gone"> => {
            if (fatalLeaseError) throw fatalLeaseError;
            if (originalRepoId === undefined) return "proceed";
            try {
              const probe = await octokit.request("GET /repos/{owner}/{repo}", {
                owner: redirectedOwner,
                repo: redirectedRepoName,
                ...abortRequestOption
              });
              const probeData = probe.data as { id?: number | bigint; full_name?: string | null; archived?: boolean };
              const probeId = normalizeGitHubRepoId(probeData.id);
              if (originalRepoId !== undefined && probeId === undefined) {
                scope?.setTag("archive_aborted_legacy_dest_missing_repo_id", "true");
                throw new Error(
                  `Cannot verify legacy archive destination identity for ${redirectedOwner}/${redirectedRepoName}: GitHub probe omitted a valid numeric id`
                );
              }
              if (probeId !== undefined && probeId !== originalRepoId) {
                scope?.setTag("archive_aborted_legacy_dest_identity_changed", "true");
                if (identityMismatchRef) {
                  identityMismatchRef.mismatched = true;
                  identityMismatchRef.observedRepoId = probeId;
                }
                return "gone";
              }
              if (
                typeof probeData.full_name === "string" &&
                probeData.full_name.toLowerCase() !== expectedLegacyFullName
              ) {
                if (probeData.archived === true && isRecognizedArchivedRedirect(org, repo, probeData.full_name, true)) {
                  return "gone";
                }
                scope?.setTag("archive_unexpected_redirect", "true");
                throw new Error(
                  `Legacy archive destination ${redirectedOwner}/${redirectedRepoName} redirected to ${probeData.full_name}`
                );
              }
              if (probeData.archived === true) {
                return "gone";
              }
              return "proceed";
            } catch (probeErr) {
              if (fatalLeaseError) throw fatalLeaseError;
              if (isGitHubNotFoundError(probeErr) && (await confirmRepoGone(redirectedOwner, redirectedRepoName))) {
                return "gone";
              }
              throw probeErr;
            }
          };

          let legacyDestGone = false;
          const legacyRevokeTasks: Array<() => Promise<void>> = [
            ...legacyDirectCollaborators.map((collaborator) => async () => {
              const renewed = await runEnsureLease();
              if (renewed && (await verifyLegacyDestinationIdentity()) === "gone") {
                legacyDestGone = true;
                return;
              }
              try {
                await octokit.request("DELETE /repos/{owner}/{repo}/collaborators/{username}", {
                  owner: redirectedOwner,
                  repo: redirectedRepoName,
                  username: collaborator.login,
                  ...abortRequestOption
                });
              } catch (error) {
                if (fatalLeaseError) throw fatalLeaseError;
                if (
                  !(
                    isGitHubNotFoundError(error) &&
                    (await confirmCollaboratorGone(redirectedOwner, redirectedRepoName, collaborator.login))
                  )
                ) {
                  throw error;
                }
              }
            }),
            ...legacyStudentTeams.map((team) => async () => {
              const renewed = await runEnsureLease();
              if (renewed && (await verifyLegacyDestinationIdentity()) === "gone") {
                legacyDestGone = true;
                return;
              }
              try {
                await octokit.request("DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}", {
                  org: redirectedOwner,
                  team_slug: team.slug,
                  owner: redirectedOwner,
                  repo: redirectedRepoName,
                  ...abortRequestOption
                });
              } catch (error) {
                if (fatalLeaseError) throw fatalLeaseError;
                if (
                  !(
                    isGitHubNotFoundError(error) &&
                    (await confirmTeamAccessGone(redirectedOwner, redirectedRepoName, team.slug))
                  )
                ) {
                  throw error;
                }
              }
            })
          ];
          if (legacyRevokeTasks.length > 0) {
            await runEnsureLease();
            if ((await verifyLegacyDestinationIdentity()) === "gone") {
              legacyDestGone = true;
            } else {
              await runWithBoundedConcurrency(
                legacyRevokeTasks,
                concurrency,
                (task) => task(),
                () => fatalLeaseError !== null || legacyDestGone
              );
            }
          }
          if (fatalLeaseError) throw fatalLeaseError;
          if (!legacyDestGone) {
            await runEnsureLease();
            if ((await verifyLegacyDestinationIdentity()) === "proceed") {
              await octokit.request("PATCH /repos/{owner}/{repo}", {
                owner: redirectedOwner,
                repo: redirectedRepoName,
                archived: true,
                ...abortRequestOption
              });
            }
          }
        }
        console.log(
          `repo ${org}/${repo} redirected to legacy archived rename ${repoMeta.full_name}; revoked access, locked, and treated as already archived`
        );
        scope?.setTag("archive_skipped", "redirected_legacy_archived_rename");
        return;
      }
      scope?.setTag("archive_unexpected_redirect", repoMeta.full_name);
      throw new Error(
        `Repository ${org}/${repo} unexpectedly redirected to ${repoMeta.full_name} (archived=${Boolean(repoMeta.archived)}); refusing to skip archival`
      );
    }
    if (skipIfCreatedAfter && repoMeta.created_at) {
      const repoCreatedMs = Date.parse(repoMeta.created_at);
      const cutoffMs = skipIfCreatedAfter.getTime();
      if (
        Number.isFinite(repoCreatedMs) &&
        Number.isFinite(cutoffMs) &&
        repoCreatedMs > cutoffMs + ARCHIVE_RECREATION_CLOCK_SKEW_MS
      ) {
        console.log(
          `repo ${org}/${repo} was created at ${repoMeta.created_at} after archive was enqueued at ${skipIfCreatedAfter.toISOString()} with a live replacement owner; skipping stale archive`
        );
        scope?.setTag("archive_skipped", "recreated_after_enqueue");
        return;
      }
    }

    // Distinguish endpoint-specific 404s (e.g. teams endpoint hidden from the installation) from
    // confirmed repository absence: only treat as already archived if GET /repos/{owner}/{repo}
    // confirms the repository itself is gone.
    if (collaboratorsResult.status === "rejected") {
      if (isGitHubNotFoundError(collaboratorsResult.reason) && (await confirmRepoGone())) {
        console.log(`repo ${org}/${repo} disappeared while listing collaborators; treating as already archived`);
        return;
      }
      throw collaboratorsResult.reason;
    }
    if (teamsResult.status === "rejected") {
      if (isGitHubNotFoundError(teamsResult.reason) && (await confirmRepoGone())) {
        console.log(`repo ${org}/${repo} disappeared while listing teams; treating as already archived`);
        return;
      }
      throw teamsResult.reason;
    }

    const directCollaborators = collaboratorsResult.value;
    const studentTeams = teamsResult.value.filter((team) => typeof team.slug === "string" && isStudentsTeam(team));
    console.log(
      `archiving repo ${org}/${repo}: ${directCollaborators.length} direct collaborator(s), ${studentTeams.length} student team(s)`
    );
    scope?.setTag("direct_collaborators_removed", String(directCollaborators.length));
    scope?.setTag("student_teams_removed", String(studentTeams.length));

    // Persist the observed immutable numeric GitHub repository ID onto the claimed archive job
    // BEFORE issuing any destructive DELETE or PATCH, so a crash or requeue mid-archival can
    // never resolve the same name to a replacement repository on redelivery.
    if (originalRepoId !== undefined && options?.onObservedRepoId) {
      await options.onObservedRepoId(originalRepoId);
    }

    const inFlightIdentityCheckHolder: { current: Promise<"same" | "gone"> | null } = { current: null };
    const verifyOriginalRepoIdentity = async (): Promise<"same" | "gone"> => {
      if (fatalLeaseError) {
        throw fatalLeaseError;
      }
      if (repoConfirmedGone) {
        return "gone";
      }
      if (originalRepoId === undefined) {
        leaseRenewedSinceFetch = false;
        return "same";
      }
      if (inFlightIdentityCheckHolder.current) {
        return inFlightIdentityCheckHolder.current;
      }
      const probePromise = (async (): Promise<"same" | "gone"> => {
        try {
          const current = await octokit.request("GET /repos/{owner}/{repo}", {
            owner: org,
            repo,
            ...abortRequestOption
          });
          const currentData = current.data as { id?: number | bigint; full_name?: string | null; archived?: boolean };
          const currentId = normalizeGitHubRepoId(currentData.id);
          if (originalRepoId !== undefined && currentId === undefined) {
            scope?.setTag("archive_aborted_probe_missing_repo_id", "true");
            throw new Error(
              `Cannot verify repository identity for ${org}/${repo} during archive recheck: GitHub probe omitted a valid numeric id`
            );
          }
          if (currentId !== undefined && currentId !== originalRepoId) {
            // The original repository this archive targeted is confirmed gone from `org/repo` and a
            // different repository now occupies the name. Latch `repoConfirmedGone` so zero further
            // mutations touch the replacement repository, and return `"gone"` so the verified lease
            // holder retires this stale archive instead of letting it redeliver without an ID fence.
            scope?.setTag("archive_aborted_repo_identity_changed", "true");
            if (identityMismatchRef) {
              identityMismatchRef.mismatched = true;
              identityMismatchRef.observedRepoId = currentId;
            }
            repoConfirmedGone = true;
            return "gone";
          }
          if (typeof currentData.full_name === "string" && currentData.full_name.toLowerCase() !== expectedFullName) {
            if (isRecognizedArchivedRedirect(org, repo, currentData.full_name, currentData.archived === true)) {
              if (currentData.archived === true) {
                repoConfirmedGone = true;
                return "gone";
              }
              scope?.setTag("archive_identity_probe_unlocked_legacy_redirect", "true");
              throw new Error(
                `Repository ${org}/${repo} redirected to unlocked legacy archive ${currentData.full_name}; retrying to lock it`
              );
            }
            scope?.setTag("archive_unexpected_redirect", "true");
            throw new Error(
              `Repository ${org}/${repo} unexpectedly redirected to ${currentData.full_name} during archive identity recheck`
            );
          }
          leaseRenewedSinceFetch = false;
          return "same";
        } catch (probeError) {
          if (fatalLeaseError) {
            throw fatalLeaseError;
          }
          if (isGitHubNotFoundError(probeError)) {
            if (resolveSelection) {
              const isReal404 = probeError instanceof RequestError && probeError.status === 404;
              const selection = isReal404 ? await resolveSelection() : undefined;
              if (!isReal404 || selection !== "all") {
                scope?.setTag("archive_identity_probe_404_unverified", selection ?? "unknown");
                throw probeError;
              }
            }
            repoConfirmedGone = true;
            return "gone";
          }
          throw probeError;
        }
      })().finally(() => {
        inFlightIdentityCheckHolder.current = null;
      });
      inFlightIdentityCheckHolder.current = probePromise;
      return probePromise;
    };

    const guardMutationLease = async (forceIdentityCheck = false): Promise<"proceed" | "gone"> => {
      if (fatalLeaseError) {
        throw fatalLeaseError;
      }
      if (repoConfirmedGone) {
        return "gone";
      }
      let renewed = false;
      if (ensureLease) {
        renewed = await runEnsureLease();
        if (fatalLeaseError) {
          throw fatalLeaseError;
        }
        if (repoConfirmedGone) {
          return "gone";
        }
      }
      if (forceIdentityCheck || renewed || leaseRenewedSinceFetch) {
        const identity = await verifyOriginalRepoIdentity();
        return identity === "gone" ? "gone" : "proceed";
      }
      return "proceed";
    };

    const revokeAllAccess = async () => {
      const tasks: Array<() => Promise<void>> = [
        ...directCollaborators.map((collaborator) => async () => {
          if ((await guardMutationLease()) === "gone") {
            return;
          }
          try {
            await octokit.request("DELETE /repos/{owner}/{repo}/collaborators/{username}", {
              owner: org,
              repo,
              username: collaborator.login,
              ...abortRequestOption
            });
          } catch (error) {
            if (fatalLeaseError) throw fatalLeaseError;
            if (isGitHubNotFoundError(error) && (await confirmCollaboratorGone(org, repo, collaborator.login))) {
              console.log(
                `repo ${org}/${repo} or collaborator ${collaborator.login} not found while archiving; continuing`
              );
              return;
            }
            throw error;
          }
        }),
        ...studentTeams.map((team) => async () => {
          if ((await guardMutationLease()) === "gone") {
            return;
          }
          try {
            await octokit.request("DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}", {
              org,
              team_slug: team.slug,
              owner: org,
              repo,
              ...abortRequestOption
            });
          } catch (error) {
            if (fatalLeaseError) throw fatalLeaseError;
            if (isGitHubNotFoundError(error) && (await confirmTeamAccessGone(org, repo, team.slug))) {
              console.log(`repo ${org}/${repo} or team ${team.slug} not found while archiving; continuing`);
              return;
            }
            throw error;
          }
        })
      ];

      if (tasks.length === 0) {
        return;
      }

      // Always reverify the target repository identity once after concurrent metadata/collaborator/
      // team reads complete and before issuing the first DELETE, so a rename or replacement that
      // happened during pagination can never have its access revoked.
      if ((await guardMutationLease(true)) === "gone") {
        return;
      }

      await runWithBoundedConcurrency(
        tasks,
        concurrency,
        (task) => task(),
        () => fatalLeaseError !== null || repoConfirmedGone
      );
      if (fatalLeaseError) {
        throw fatalLeaseError;
      }
    };

    const patchArchiveAndRename = async () => {
      if ((await guardMutationLease(true)) === "gone") {
        return;
      }
      const primaryName = buildArchivedGitHubRepoName(repo, now);
      scope?.setTag("archived_repo_name", primaryName);
      try {
        await octokit.request("PATCH /repos/{owner}/{repo}", {
          owner: org,
          repo,
          name: primaryName,
          archived: true,
          ...abortRequestOption
        });
        return;
      } catch (error) {
        if (fatalLeaseError) throw fatalLeaseError;
        if (isGitHubNotFoundError(error) && (await confirmRepoGone())) {
          console.log(`repo ${org}/${repo} not found while renaming; treating as already archived`);
          return;
        }
        if (!isGitHubRepoNameCollisionError(error)) {
          throw error;
        }
      }

      if ((await guardMutationLease(true)) === "gone") {
        return;
      }
      const fallbackName = buildArchivedGitHubRepoName(repo, now, disambiguatorFactory());
      scope?.setTag("archived_repo_name", fallbackName);
      try {
        await octokit.request("PATCH /repos/{owner}/{repo}", {
          owner: org,
          repo,
          name: fallbackName,
          archived: true,
          ...abortRequestOption
        });
      } catch (error) {
        if (fatalLeaseError) throw fatalLeaseError;
        if (isGitHubNotFoundError(error) && (await confirmRepoGone())) {
          console.log(`repo ${org}/${repo} not found while renaming (collision retry); treating as already archived`);
          return;
        }
        throw error;
      }
    };

    const tryBestEffortReArchive = async (cause: unknown) => {
      if (
        fatalLeaseError !== null ||
        repoConfirmedGone ||
        cause instanceof PendingArchiveInFlightError ||
        cause instanceof ArchiveLeaseLostError
      ) {
        return;
      }
      try {
        if ((await guardMutationLease(true)) !== "proceed") {
          return;
        }
        if ((await verifyOriginalRepoIdentity()) !== "same") {
          return;
        }
        await octokit.request("PATCH /repos/{owner}/{repo}", {
          owner: org,
          repo,
          archived: true,
          ...abortRequestOption
        });
      } catch {
        // Best effort: preserve original error and never mutate a replacement repo.
      }
    };

    const unarchiveRevokeAndRename = async () => {
      if ((await guardMutationLease(true)) === "gone") {
        return;
      }
      console.log(`repo ${org}/${repo} was already archived; temporarily unarchiving to revoke access and rename`);
      try {
        await octokit.request("PATCH /repos/{owner}/{repo}", {
          owner: org,
          repo,
          archived: false,
          ...abortRequestOption
        });
      } catch (unarchiveError) {
        if (fatalLeaseError) throw fatalLeaseError;
        if (isGitHubNotFoundError(unarchiveError)) {
          if (await confirmRepoGone()) {
            console.log(`repo ${org}/${repo} not found while unarchiving; treating as already archived`);
            return;
          }
          // GitHub returned 404 on PATCH while GET still sees the repository (e.g. missing write
          // permission on the installation). Do not retire the job as succeeded and do not attempt
          // another PATCH.
          throw unarchiveError;
        }
        // Ambiguous failures (timeouts, connection resets, 5xx) may have occurred after GitHub
        // already flipped archived=false. Best-effort re-archive ONLY if we still hold the lease
        // and the original repository identity is unchanged.
        await tryBestEffortReArchive(unarchiveError);
        throw unarchiveError;
      }

      try {
        await revokeAllAccess();
        await patchArchiveAndRename();
      } catch (retryError) {
        await tryBestEffortReArchive(retryError);
        throw retryError;
      }
    };

    if (repoMeta.archived === true) {
      await unarchiveRevokeAndRename();
      return;
    }

    try {
      await revokeAllAccess();
      await patchArchiveAndRename();
    } catch (error) {
      if (fatalLeaseError) {
        throw fatalLeaseError;
      }
      if (!isGitHubArchivedRepoError(error)) {
        throw error;
      }
      await unarchiveRevokeAndRename();
    }
  } catch (outerErr) {
    if (fatalLeaseError) {
      throw fatalLeaseError;
    }
    throw outerErr;
  } finally {
    heartbeatStopped = true;
    if (heartbeatId !== null) {
      clearInterval(heartbeatId);
      heartbeatId = null;
    }
    if (inFlightLeaseCheckHolder.current) {
      await inFlightLeaseCheckHolder.current.catch(() => {});
    }
  }
}

/**
 * Raised when a synchronous repository creator's `github_repo_create_leases` row expired or could
 * not be renewed before completing creation, permission sync, or readiness marking.
 */
export class CreateRepoLeaseLostError extends Error {
  readonly fullName: string;
  constructor(fullName: string) {
    super(`Repository creation lease for ${fullName} expired or could not be renewed; aborting`);
    this.name = "CreateRepoLeaseLostError";
    this.fullName = fullName;
  }
}

export class PermissionSyncLeaseBusyError extends Error {
  readonly fullName: string;
  constructor(fullName: string) {
    super(`Permission sync lease for ${fullName} is currently held by another worker; deferring`);
    this.name = "PermissionSyncLeaseBusyError";
    this.fullName = fullName;
  }
}

export interface CreateRepoLeaseHandle {
  readonly leaseId: string | null;
  readonly signal: AbortSignal;
  ensureLease(force?: boolean): Promise<void>;
  promoteToActive(): Promise<void>;
  release(): Promise<void>;
}

interface CreateLeaseRpcClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }>;
}

const DEFAULT_CREATE_LEASE_TTL_SECONDS = 300;
const CREATE_LEASE_RENEW_INTERVAL_MS = 90_000;
const CREATE_LEASE_RENEW_MARGIN_MS = 120_000;
const DEFAULT_PERMISSION_SYNC_BUSY_RETRY_DELAYS_MS = [350, 700];

/**
 * Acquires a per-repository lease (`github_repo_create_leases`) and keeps it renewed via both a
 * periodic heartbeat and explicit `ensureLease()` fences around mutating steps.
 * - `leaseKind: "create"` / `"handout_sync"`: blocks concurrent archival without serializing against
 *   sibling leases of the same kind.
 * - `leaseKind: "permission_sync"`: strictly exclusive per repository so two concurrent permission
 *   syncs can never read different membership snapshots and apply them to GitHub out of order.
 *   Retries briefly on contention and throws `PermissionSyncLeaseBusyError` if still busy.
 * If renewal fails or the lease already expired, `ensureLease()` throws `CreateRepoLeaseLostError`
 * and `handle.signal` aborts immediately so in-flight GitHub mutations cancel.
 */
export async function acquireCreateRepoLease(
  adminSupabase: CreateLeaseRpcClient,
  org: string,
  repoName: string,
  startedAt?: string | null,
  options?: {
    ttlSeconds?: number;
    renewIntervalMs?: number;
    leaseKind?: "create" | "permission_sync" | "handout_sync";
    busyRetryDelaysMs?: number[];
  }
): Promise<CreateRepoLeaseHandle> {
  const ttlSeconds = options?.ttlSeconds ?? DEFAULT_CREATE_LEASE_TTL_SECONDS;
  const renewIntervalMs = options?.renewIntervalMs ?? CREATE_LEASE_RENEW_INTERVAL_MS;
  const fullName = `${org}/${repoName}`;
  const isExclusivePermissionSync = options?.leaseKind === "permission_sync";
  const retryDelays = isExclusivePermissionSync
    ? (options?.busyRetryDelaysMs ?? DEFAULT_PERMISSION_SYNC_BUSY_RETRY_DELAYS_MS)
    : [];

  let leaseId: string | null = null;
  let acquiredAtMs = Date.now();
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    acquiredAtMs = Date.now();
    const { data, error } = await adminSupabase.rpc("acquire_github_repo_create_lease", {
      p_org: org,
      p_repo: repoName,
      ...(startedAt ? { p_started_at: startedAt } : {}),
      p_ttl_seconds: ttlSeconds,
      ...(options?.leaseKind ? { p_lease_kind: options.leaseKind } : {})
    });
    if (error) {
      throw error;
    }
    leaseId = typeof data === "string" && data.length > 0 ? data : null;
    if (leaseId || !isExclusivePermissionSync) {
      break;
    }
    if (attempt < retryDelays.length) {
      await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
    }
  }
  const leaseAbort = new AbortController();
  if (!leaseId) {
    if (isExclusivePermissionSync) {
      throw new PermissionSyncLeaseBusyError(fullName);
    }
    return {
      leaseId: null,
      signal: leaseAbort.signal,
      ensureLease: async () => {},
      promoteToActive: async () => {},
      release: async () => {}
    };
  }

  let leaseExpiresAtMs = acquiredAtMs + ttlSeconds * 1000;
  let leaseLost = false;
  let released = false;
  let promoted = false;
  const inFlightRenewalHolder: { current: Promise<void> | null } = { current: null };
  let expiryTimerId: ReturnType<typeof setTimeout> | null = null;
  const expiryRejectors = new Set<(err: CreateRepoLeaseLostError) => void>();

  const clearExpiryTimer = () => {
    if (expiryTimerId !== null) {
      clearTimeout(expiryTimerId);
      expiryTimerId = null;
    }
  };

  const failLease = (): CreateRepoLeaseLostError => {
    leaseLost = true;
    clearExpiryTimer();
    const lostErr = new CreateRepoLeaseLostError(fullName);
    if (!leaseAbort.signal.aborted) {
      leaseAbort.abort(lostErr);
    }
    for (const rejector of expiryRejectors) {
      rejector(lostErr);
    }
    expiryRejectors.clear();
    return lostErr;
  };

  // Independent expiry deadline timer: guarantees `leaseAbort.signal` aborts at lease expiry even
  // if an in-flight `renew_github_repo_create_lease` RPC stalls indefinitely.
  const scheduleExpiryDeadline = () => {
    clearExpiryTimer();
    if (released || leaseLost) return;
    const remainingMs = Math.max(0, leaseExpiresAtMs - Date.now());
    expiryTimerId = setTimeout(() => {
      expiryTimerId = null;
      if (released || leaseLost) return;
      if (Date.now() >= leaseExpiresAtMs) {
        failLease();
      } else {
        scheduleExpiryDeadline();
      }
    }, remainingMs);
  };
  scheduleExpiryDeadline();

  const awaitWithLeaseDeadline = async <T>(promise: Promise<T>): Promise<T> => {
    if (leaseLost || released || Date.now() >= leaseExpiresAtMs) {
      throw failLease();
    }
    let rejector: ((err: CreateRepoLeaseLostError) => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejector = reject;
      expiryRejectors.add(reject);
    });
    try {
      return await Promise.race([promise, abortPromise]);
    } finally {
      if (rejector) {
        expiryRejectors.delete(rejector);
      }
    }
  };

  const renewNow = async (promoteToActive = false): Promise<void> => {
    if (leaseLost || released || Date.now() >= leaseExpiresAtMs) {
      throw failLease();
    }
    if (inFlightRenewalHolder.current) {
      await awaitWithLeaseDeadline(inFlightRenewalHolder.current);
      if (!promoteToActive || promoted) {
        return;
      }
      if (leaseLost || released || Date.now() >= leaseExpiresAtMs) {
        throw failLease();
      }
    }
    const renewStartedAtMs = Date.now();
    const renewalPromise = (async () => {
      try {
        const { data: renewed, error: renewError } = await awaitWithLeaseDeadline(
          Promise.resolve(
            adminSupabase.rpc("renew_github_repo_create_lease", {
              p_lease_id: leaseId,
              p_ttl_seconds: ttlSeconds,
              ...(promoteToActive ? { p_promote_to_active: true } : {})
            })
          )
        );
        if (leaseLost || released || Date.now() >= leaseExpiresAtMs) {
          throw failLease();
        }
        if (renewError || renewed !== true) {
          throw failLease();
        }
        if (promoteToActive) {
          promoted = true;
        }
        leaseExpiresAtMs = renewStartedAtMs + ttlSeconds * 1000;
        scheduleExpiryDeadline();
      } catch (err) {
        if (err instanceof CreateRepoLeaseLostError) {
          throw err;
        }
        throw failLease();
      }
    })().finally(() => {
      if (inFlightRenewalHolder.current === renewalPromise) {
        inFlightRenewalHolder.current = null;
      }
    });
    inFlightRenewalHolder.current = renewalPromise;
    return renewalPromise;
  };

  const timerId = setInterval(() => {
    if (released || leaseLost) return;
    if (Date.now() >= leaseExpiresAtMs) {
      failLease();
      return;
    }
    renewNow(false).catch(() => {
      // Marked lost and aborted via leaseAbort inside renewNow.
    });
  }, renewIntervalMs);

  return {
    leaseId,
    signal: leaseAbort.signal,
    ensureLease: async (force = false) => {
      if (leaseLost || released || Date.now() >= leaseExpiresAtMs) {
        throw failLease();
      }
      if (force || Date.now() >= leaseExpiresAtMs - Math.min(CREATE_LEASE_RENEW_MARGIN_MS, ttlSeconds * 500)) {
        await renewNow(false);
      }
    },
    promoteToActive: async () => {
      if (leaseLost || released || Date.now() >= leaseExpiresAtMs) {
        throw failLease();
      }
      if (!promoted) {
        await renewNow(true);
      }
    },
    release: async () => {
      if (released) return;
      released = true;
      clearInterval(timerId);
      clearExpiryTimer();
      for (const rejector of expiryRejectors) {
        rejector(new CreateRepoLeaseLostError(fullName));
      }
      expiryRejectors.clear();
      if (inFlightRenewalHolder.current && !leaseLost) {
        let fallbackId: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            inFlightRenewalHolder.current.catch(() => {}),
            new Promise<void>((resolve) => {
              fallbackId = setTimeout(resolve, 250);
            })
          ]);
        } finally {
          if (fallbackId !== null) {
            clearTimeout(fallbackId);
          }
        }
      }
      const { error: releaseError } = await adminSupabase.rpc("release_github_repo_create_lease", {
        p_lease_id: leaseId
      });
      if (releaseError) {
        throw new Error(
          `Failed to release ${options?.leaseKind ?? "create"} lease ${leaseId} for ${fullName}: ${releaseError.message}`
        );
      }
    }
  };
}

/**
 * Raised when a background `archive_repo_and_lock` worker's pgmq visibility timeout expired (or
 * the target repository identity changed) before completing all destructive GitHub mutations.
 * Handled by `github-async-worker` by aborting without archiving or requeueing the stolen message.
 */
export class ArchiveLeaseLostError extends Error {
  readonly fullName: string;
  constructor(fullName: string) {
    super(`Archive lease for ${fullName} expired or repository identity changed; aborting mutation`);
    this.name = "ArchiveLeaseLostError";
    this.fullName = fullName;
  }
}

/**
 * Raised when a `create_repo` job is superseded by a newer `archive_repo_and_lock` job queued
 * after the creation request (e.g. assignment deletion or last-member group leave). Handled by
 * `github-async-worker` as a clean stale-job cancellation without parking `creation_error` on a
 * retained repository row or sending to the DLQ.
 */
export class SupersededCreateRepoError extends Error {
  readonly fullName: string;
  constructor(fullName: string) {
    super(`Repository creation for ${fullName} was superseded by a newer archive job`);
    this.name = "SupersededCreateRepoError";
    this.fullName = fullName;
  }
}

/**
 * Raised when repository creation cannot proceed yet because an `archive_repo_and_lock` job for
 * the same repository name is actively in flight. Handled by `github-async-worker` as a short
 * delayed requeue without counting toward GitHub circuit breakers or retry exhaustion.
 */
export class PendingArchiveInFlightError extends Error {
  readonly fullName: string;
  constructor(fullName: string) {
    super(`Pending archival for ${fullName} is currently in flight; retrying repository creation shortly`);
    this.name = "PendingArchiveInFlightError";
    this.fullName = fullName;
  }
}

export type ClaimedArchiveMessageRef = {
  msg_id: number;
  read_ct: number;
};

export type ClaimedPendingArchiveResult =
  | { status: "none" }
  | { status: "superseded" }
  | { status: "in_flight" }
  | { status: "dead_lettered"; enqueued_at?: string | null }
  | {
      status: "claimed";
      main_claims: ClaimedArchiveMessageRef[];
      low_priority_claims: ClaimedArchiveMessageRef[];
      claim_vt: string;
      enqueued_at: string | null;
      expected_repo_ids?: number[] | null;
    };

const ARCHIVE_CLAIM_RENEW_MARGIN_MS = 60_000;

/**
 * Coordinates repository creation with any queued `archive_repo_and_lock` job targeting the same
 * `(org, repo)` across `async_calls` and `async_calls_low_priority`:
 * - `"none"`: proceed immediately.
 * - `"superseded"`: a newer archive was queued after this creation request (assignment was deleted);
 *   fail non-retryably without consuming the archive or creating the repository.
 * - `"in_flight"`: fail retryably so creation waits until the active archive finishes.
 * - `"claimed"`: synchronously archive the old repository first (renewing the claim lease before
 *   mutations if needed and verifying the GitHub repository ID has not changed), then finalize
 *   the claimed queue messages under the claim lease fence (or release their visibility timeout on
 *   error). If the lease expires or is reclaimed before finalization, fail with
 *   `PendingArchiveInFlightError` so creation retries rather than racing a reclaimed archive worker.
 */
export type DrainPendingArchiveOutcome = "none" | "freed" | "retired_owned";

export async function drainPendingArchiveWithClaimer(
  octokit: Octokit,
  org: string,
  repo: string,
  claimer: {
    claim: () => Promise<ClaimedPendingArchiveResult>;
    renew?: (
      mainClaims: ClaimedArchiveMessageRef[],
      lowPriorityClaims: ClaimedArchiveMessageRef[],
      claimVt: string,
      expectedRepoId?: number
    ) => Promise<string | null>;
    finish: (
      mainClaims: ClaimedArchiveMessageRef[],
      lowPriorityClaims: ClaimedArchiveMessageRef[],
      claimVt: string,
      archive: boolean
    ) => Promise<boolean>;
    /**
     * Optional hook to move an unresolved identity-conflict archive claim into `async_calls_dlq`
     * so subsequent creation retries continue to see `status: "dead_lettered"` and cannot adopt
     * an unverified occupying repository.
     */
    deadLetter?: (
      mainClaims: ClaimedArchiveMessageRef[],
      lowPriorityClaims: ClaimedArchiveMessageRef[],
      claimVt: string,
      reason: string,
      observedRepoId?: number,
      enqueuedAt?: string | null,
      expectedRepoIds?: number[] | null
    ) => Promise<boolean>;
    resolveSelection?: () => Promise<"all" | "selected" | undefined>;
    nowMs?: () => number;
    /** Verified numeric GitHub repository ID owned by this creator (e.g., from a prior retry). */
    knownOwnedRepoId?: number;
  },
  scope?: Sentry.Scope
): Promise<DrainPendingArchiveOutcome> {
  const claimed = await claimer.claim();
  if (claimed.status === "none") {
    return "none";
  }
  if (claimed.status === "superseded") {
    scope?.setTag("create_superseded_by_newer_archive", "true");
    throw new SupersededCreateRepoError(`${org}/${repo}`);
  }
  if (claimed.status === "in_flight") {
    scope?.setTag("create_blocked_by_in_flight_archive", "true");
    throw new PendingArchiveInFlightError(`${org}/${repo}`);
  }
  if (claimed.status === "dead_lettered") {
    scope?.setTag("create_blocked_by_dead_lettered_archive", "true");
    throw new NonRetryableRepoError(
      `Cannot create repository ${org}/${repo}: a prior archive job for this repository was dead-lettered and must be resolved before reusing the repository name`
    );
  }

  let currentClaimVt = claimed.claim_vt;
  let currentClaimVtMs = Date.parse(currentClaimVt);
  const nowMs = claimer.nowMs ?? (() => Date.now());
  let inFlightRenewal: Promise<boolean> | null = null;

  const ensureLease = async (): Promise<boolean> => {
    if (!Number.isFinite(currentClaimVtMs) || nowMs() < currentClaimVtMs - ARCHIVE_CLAIM_RENEW_MARGIN_MS) {
      return false;
    }
    if (inFlightRenewal) {
      return await inFlightRenewal;
    }
    inFlightRenewal = (async () => {
      if (!claimer.renew) {
        scope?.setTag("create_blocked_by_expired_archive_claim", "true");
        throw new PendingArchiveInFlightError(`${org}/${repo}`);
      }
      const nextClaimVt = await claimer.renew(claimed.main_claims, claimed.low_priority_claims, currentClaimVt);
      if (!nextClaimVt) {
        scope?.setTag("create_blocked_by_expired_archive_claim", "true");
        throw new PendingArchiveInFlightError(`${org}/${repo}`);
      }
      currentClaimVt = nextClaimVt;
      currentClaimVtMs = Date.parse(nextClaimVt);
      return true;
    })();
    try {
      return await inFlightRenewal;
    } finally {
      inFlightRenewal = null;
    }
  };

  const identityMismatchRef: { mismatched?: boolean; observedRepoId?: number } = {};
  // Always persist the observed GitHub repo ID via `extend_claimed_github_archives` even when
  // `claimed.expected_repo_ids` is non-empty: in a mixed claim (one constrained + one unconstrained
  // message), `extend_claimed_github_archives` stamps ONLY messages missing `expected_repo_id`
  // while preserving existing fences, ensuring no unconstrained sibling can survive finalization failure.
  let stampedObservedId = false;
  const onObservedRepoId = claimer.renew
    ? async (repoId: number): Promise<void> => {
        if (stampedObservedId) {
          return;
        }
        if (inFlightRenewal) {
          await inFlightRenewal;
        }
        inFlightRenewal = (async () => {
          const nextClaimVt = await claimer.renew!(
            claimed.main_claims,
            claimed.low_priority_claims,
            currentClaimVt,
            repoId
          );
          if (!nextClaimVt) {
            scope?.setTag("create_blocked_by_expired_archive_claim", "true");
            throw new PendingArchiveInFlightError(`${org}/${repo}`);
          }
          currentClaimVt = nextClaimVt;
          currentClaimVtMs = Date.parse(nextClaimVt);
          stampedObservedId = true;
          return true;
        })();
        try {
          await inFlightRenewal;
        } finally {
          inFlightRenewal = null;
        }
      }
    : undefined;
  try {
    // Do NOT set `skipIfCreatedAfter` here: the replacement repository has not been created on
    // GitHub yet, so any existing repository at `(org, repo)` — including an orphan left by a
    // late stale `create_repo` after the old assignment was deleted — must be archived first.
    // Preserve `expected_repo_ids` when every claimed archive message carried an explicit ID fence
    // so a stale compensating archive can never archive a replacement repository on a retry.
    await archiveRepoAndLockWithOctokit(octokit, org, repo, {
      scope,
      expectedRepoIds:
        Array.isArray(claimed.expected_repo_ids) && claimed.expected_repo_ids.length > 0
          ? claimed.expected_repo_ids
          : undefined,
      identityMismatchRef,
      onObservedRepoId,
      ensureLease,
      resolveSelection: claimer.resolveSelection
    });
  } catch (archiveErr) {
    try {
      await claimer.finish(claimed.main_claims, claimed.low_priority_claims, currentClaimVt, false);
    } catch {
      // Best effort: visibility timeout will also release the claimed messages.
    }
    throw archiveErr;
  }

  if (
    identityMismatchRef.mismatched === true &&
    !(claimer.knownOwnedRepoId !== undefined && identityMismatchRef.observedRepoId === claimer.knownOwnedRepoId)
  ) {
    // Do NOT retire the archive claim: a different repository whose ownership is NOT verified to
    // belong to this creator now occupies `org/repo`. Move the conflict into `async_calls_dlq`
    // (or release the claim if no DLQ hook is available) so subsequent creation attempts / manual
    // retries continue to see a blocking conflict rather than adopting the unverified repository.
    const conflictReason =
      `Cannot create repository ${org}/${repo}: destination is occupied by an unverified repository ` +
      `(id=${identityMismatchRef.observedRepoId ?? "unknown"}) that did not match the drained archive's expected IDs; refusing to adopt`;
    let preserved = false;
    if (claimer.deadLetter) {
      try {
        preserved = await claimer.deadLetter(
          claimed.main_claims,
          claimed.low_priority_claims,
          currentClaimVt,
          conflictReason,
          identityMismatchRef.observedRepoId,
          claimed.enqueued_at,
          claimed.expected_repo_ids
        );
      } catch {
        preserved = false;
      }
    }
    if (!preserved) {
      try {
        await claimer.finish(claimed.main_claims, claimed.low_priority_claims, currentClaimVt, false);
      } catch {
        // Best effort: visibility timeout will also release the claimed messages.
      }
    }
    scope?.setTag("create_blocked_by_unverified_occupying_repo", "true");
    throw new NonRetryableRepoError(conflictReason);
  }

  const retiredOwnedMatch =
    identityMismatchRef.mismatched === true &&
    claimer.knownOwnedRepoId !== undefined &&
    identityMismatchRef.observedRepoId === claimer.knownOwnedRepoId;

  const finalized = await claimer.finish(claimed.main_claims, claimed.low_priority_claims, currentClaimVt, true);
  if (!finalized) {
    scope?.setTag("create_blocked_by_expired_archive_claim", "true");
    throw new PendingArchiveInFlightError(`${org}/${repo}`);
  }
  scope?.setTag(
    retiredOwnedMatch ? "retired_stale_archive_for_owned_repo" : "drained_pending_archive_before_create",
    "true"
  );
  return retiredOwnedMatch ? "retired_owned" : "freed";
}

export function decodeClaimedPendingArchivePayload(data: unknown): ClaimedPendingArchiveResult {
  const payload = (data ?? { status: "none" }) as {
    status?: string;
    main_claims?: ClaimedArchiveMessageRef[];
    low_priority_claims?: ClaimedArchiveMessageRef[];
    claim_vt?: string;
    enqueued_at?: string | null;
    expected_repo_ids?: number[] | null;
  };
  if (payload.status === "superseded") {
    return { status: "superseded" };
  }
  if (payload.status === "in_flight") {
    return { status: "in_flight" };
  }
  if (payload.status === "dead_lettered") {
    return {
      status: "dead_lettered",
      enqueued_at: typeof payload.enqueued_at === "string" ? payload.enqueued_at : null
    };
  }
  if (payload.status === "claimed" && typeof payload.claim_vt === "string") {
    return {
      status: "claimed",
      main_claims: Array.isArray(payload.main_claims) ? payload.main_claims : [],
      low_priority_claims: Array.isArray(payload.low_priority_claims) ? payload.low_priority_claims : [],
      claim_vt: payload.claim_vt,
      enqueued_at: typeof payload.enqueued_at === "string" ? payload.enqueued_at : null,
      expected_repo_ids: Array.isArray(payload.expected_repo_ids) ? payload.expected_repo_ids : null
    };
  }
  return { status: "none" };
}

async function drainPendingArchiveBeforeCreate(
  octokit: Octokit,
  org: string,
  repo: string,
  createEnqueuedAt: string | undefined,
  scope?: Sentry.Scope,
  excludeLeaseId?: string | null,
  knownOwnedRepoId?: number
): Promise<DrainPendingArchiveOutcome> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return "none";
  }

  const adminSupabase = createClient<Database>(supabaseUrl, serviceRoleKey, {
    auth: REQUEST_SCOPED_AUTH_OPTIONS
  });

  // Always pass a supersession timestamp (defaulting to now() if a caller omitted it) so
  // `claim_pending_github_archive_for_repo` can fence against archives queued after creation began.
  const effectiveCreateEnqueuedAt = createEnqueuedAt ?? new Date().toISOString();

  return await drainPendingArchiveWithClaimer(
    octokit,
    org,
    repo,
    {
      knownOwnedRepoId,
      claim: async () => {
        const { data, error } = await adminSupabase.rpc("claim_pending_github_archive_for_repo", {
          p_org: org,
          p_repo: repo,
          p_create_enqueued_at: effectiveCreateEnqueuedAt,
          ...(excludeLeaseId ? { p_exclude_lease_id: excludeLeaseId } : {})
        });
        if (error) {
          throw new Error(`Failed to check pending archive before creating ${org}/${repo}: ${error.message}`);
        }
        return decodeClaimedPendingArchivePayload(data);
      },
      renew: async (mainClaims, lowPriorityClaims, claimVt, expectedRepoId) => {
        const { data, error } = await adminSupabase.rpc("extend_claimed_github_archives", {
          p_main_claims: mainClaims,
          p_low_priority_claims: lowPriorityClaims,
          p_claim_vt: claimVt,
          ...(expectedRepoId !== undefined ? { p_expected_repo_id: expectedRepoId } : {})
        });
        if (error) {
          throw new Error(`Failed to renew claimed archive lease for ${org}/${repo}: ${error.message}`);
        }
        return typeof data === "string" ? data : null;
      },
      finish: async (mainClaims, lowPriorityClaims, claimVt, archive) => {
        const { data, error } = await adminSupabase.rpc("finish_claimed_github_archives", {
          p_main_claims: mainClaims,
          p_low_priority_claims: lowPriorityClaims,
          p_claim_vt: claimVt,
          p_archive: archive
        });
        if (error) {
          throw new Error(`Failed to finalize claimed archive messages for ${org}/${repo}: ${error.message}`);
        }
        return Boolean(data);
      },
      deadLetter: async (
        mainClaims,
        lowPriorityClaims,
        claimVt,
        reason,
        observedRepoId,
        enqueuedAt,
        expectedRepoIds
      ) => {
        // Move the primary claimed archive message into `async_calls_dlq` under the verified
        // claim lease so `claim_pending_github_archive_for_repo` continues to return `dead_lettered`
        // for any retry until an operator resolves the conflict, then retire any remaining sibling claims.
        const primary =
          mainClaims.length > 0
            ? { queueName: "async_calls" as const, ref: mainClaims[0] }
            : lowPriorityClaims.length > 0
              ? { queueName: "async_calls_low_priority" as const, ref: lowPriorityClaims[0] }
              : null;
        if (!primary) {
          return false;
        }
        const { data: dlqOk, error: dlqErr } = await adminSupabase.rpc("requeue_claimed_github_archive", {
          p_queue_name: primary.queueName,
          p_msg_id: primary.ref.msg_id,
          p_read_ct: primary.ref.read_ct,
          p_claim_vt: claimVt,
          p_new_message: {
            method:
              expectedRepoIds && expectedRepoIds.length > 0 ? "archive_repo_and_lock_v2" : "archive_repo_and_lock",
            args: {
              org,
              repo,
              ...(expectedRepoIds && expectedRepoIds.length === 1 ? { expected_repo_id: expectedRepoIds[0] } : {}),
              ...(expectedRepoIds && expectedRepoIds.length > 0 ? { expected_repo_ids: expectedRepoIds } : {}),
              ...(observedRepoId !== undefined ? { observed_repo_id: observedRepoId } : {})
            },
            error: reason,
            ...(enqueuedAt ? { original_enqueued_at: enqueuedAt } : {})
          },
          p_delay_seconds: 0,
          p_dest_queue_name: "async_calls_dlq"
        });
        if (dlqErr || !dlqOk) {
          return false;
        }
        const remainingMain = primary.queueName === "async_calls" ? mainClaims.slice(1) : mainClaims;
        const remainingLow =
          primary.queueName === "async_calls_low_priority" ? lowPriorityClaims.slice(1) : lowPriorityClaims;
        if (remainingMain.length > 0 || remainingLow.length > 0) {
          await adminSupabase.rpc("finish_claimed_github_archives", {
            p_main_claims: remainingMain,
            p_low_priority_claims: remainingLow,
            p_claim_vt: claimVt,
            p_archive: true
          });
        }
        return true;
      },
      resolveSelection: () => fetchRepositorySelection(org)
    },
    scope
  );
}

export async function archiveRepoAndLock(
  org: string,
  repo: string,
  scope?: Sentry.Scope,
  options?: Pick<
    ArchiveRepoAndLockOptions,
    | "skipIfCreatedAfter"
    | "expectedRepoId"
    | "expectedRepoIds"
    | "ensureLease"
    | "resolveSelection"
    | "identityMismatchRef"
    | "onObservedRepoId"
  >
) {
  if (repo.includes("/")) {
    const [owner, repoName] = repo.split("/");
    org = owner;
    repo = repoName;
  }
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  await archiveRepoAndLockWithOctokit(octokit, org, repo, {
    scope,
    skipIfCreatedAfter: options?.skipIfCreatedAfter,
    expectedRepoId: options?.expectedRepoId,
    expectedRepoIds: options?.expectedRepoIds,
    identityMismatchRef: options?.identityMismatchRef,
    onObservedRepoId: options?.onObservedRepoId,
    ensureLease: options?.ensureLease,
    resolveSelection: options?.resolveSelection ?? (() => fetchRepositorySelection(org))
  });
}
/**
 * Syncs the staff team for a course.
 *
 * @param org The organization name.
 * @param courseSlug The course slug.
 * @param githubUsernamesFetcher A function that fetches the list of GitHub usernames for the staff team.
 *     This function should be idempotent, and should not throw an error if the team already exists (or not).
 *     The intended members are fetched AFTER fetching the current members of the team to avoid race conditions.
 */
export async function syncStaffTeam(
  org: string,
  courseSlug: string,
  githubUsernamesFetcher: () => Promise<string[]>,
  scope?: Sentry.Scope
) {
  await syncTeam(`${courseSlug}-staff`, org, githubUsernamesFetcher, scope);
}
/**
 * Syncs the student team for a course.
 *
 * @param org The organization name.
 * @param courseSlug The course slug.
 * @param githubUsernamesFetcher A function that fetches the list of GitHub usernames for the student team.
 *     This function should be idempotent, and should not throw an error if the team already exists (or not).
 *     The intended members are fetched AFTER fetching the current members of the team to avoid race conditions.
 */
export async function syncStudentTeam(
  org: string,
  courseSlug: string,
  githubUsernamesFetcher: () => Promise<string[]>,
  scope?: Sentry.Scope
) {
  await syncTeam(`${courseSlug}-students`, org, githubUsernamesFetcher, scope);
}
/**
 * Syncs a team for a course.
 *
 * This function is used to sync the members of a team for a course.
 * It is used to ensure that the team has the correct members, and to add and remove members as needed.
 *
 * @param team_slug The slug of the team to sync.
 * @param org The organization name.
 * @param githubUsernamesFetcher A function that fetches the list of GitHub usernames for the team.
 *     This function should be idempotent, and should not throw an error if the team already exists (or not).
 *     The intended members are fetched AFTER fetching the current members of the team to avoid race conditions.
 */
/**
 * Which of the candidate removals should actually be deleted from the team?
 *
 * `syncTeam` computes its removal set from a roster read taken BEFORE it adds anyone, and the add
 * loop is one network round-trip per new member — so on a large class the set can be minutes stale
 * by the time the DELETEs go out. Meanwhile the queue drains envelopes concurrently, and several
 * can target the same class team at once (the membership reconciler enqueues one per stale
 * invitation). If a sibling envelope confirms a user inside that window, this run's stale set still
 * lists them and deletes them — a confirmed enrollment silently loses the repository access the
 * team grants, and nothing repairs it, because every repair path skips roles that already read as
 * confirmed.
 *
 * So the removal set is intersected with a roster re-read taken immediately before the destructive
 * half. That does not make the operation atomic — nothing available here would — but it collapses
 * the exposure from "the whole add loop" to "one RPC round-trip", and it removes the case that
 * actually happens.
 */
export function confirmedRemovals(candidates: string[], intendedNow: string[]): string[] {
  const stillIntended = new Set(intendedNow.map((u) => u.toLowerCase()));
  return candidates.filter((u) => !stillIntended.has(u.toLowerCase()));
}

export async function syncTeam(
  team_slug: string,
  org: string,
  githubUsernamesFetcher: () => Promise<string[]>,
  scope?: Sentry.Scope
) {
  scope?.setTag("github_operation", "sync_team");
  scope?.setTag("org", org);
  scope?.setTag("team_slug", team_slug);

  if (!org || !team_slug) {
    console.warn("Invalid org or team_slug", org, team_slug);
    return;
  }
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    console.warn("No octokit found for organization " + org);
    return;
  }
  const team = await getTeamAndCreateIfNeeded(org, team_slug, octokit);
  // Use the team's ACTUAL slug for every subsequent team endpoint: if the team was resolved
  // out-of-band, GitHub's normalized slug can differ from the requested name, and the member
  // endpoints would 404 on the requested slug.
  const resolvedSlug = team.data.slug ?? team_slug;
  console.log(`Using team ${resolvedSlug} with id ${team.data.id}`);
  let members: Endpoints["GET /orgs/{org}/teams/{team_slug}/members"]["response"]["data"][] = [];
  try {
    const data = await octokit.paginate("GET /orgs/{org}/teams/{team_slug}/members", {
      org,
      team_slug: resolvedSlug,
      per_page: 100
    });
    members = data;
  } catch (e) {
    // Match on the 404 status, not the message text (GitHub rewords "Not Found"), consistent with
    // getTeamAndCreateIfNeeded's status-based checks.
    if (e instanceof RequestError && e.status === 404) {
      console.log(`Team ${resolvedSlug} not found`);
      console.log(e);
      //This seems to happen when there are no members in the team?
      members = [];
    } else {
      throw e;
    }
  }
  const githubUsernames = (await githubUsernamesFetcher()).map((u) => u.toLowerCase());
  const existingMembers = members.map((m) => m.login.toLowerCase());
  const newMembers = githubUsernames.filter((u) => u && !existingMembers.includes(u));
  const removeMembers = existingMembers.filter((u) => u && !githubUsernames.includes(u));
  console.log(`Class team: ${resolvedSlug} intended members: ${githubUsernames.join(", ")}`);
  console.log(`Existing members in team ${resolvedSlug}: ${members.map((m) => m.login).join(", ")}`);
  console.log(`New members to add: ${newMembers.join(", ")}`);
  console.log(`Members to remove: ${removeMembers.join(", ")}`);
  for (const username of newMembers) {
    try {
      await octokit.request("PUT /orgs/{org}/teams/{team_slug}/memberships/{username}", {
        org,
        team_slug: resolvedSlug,
        username,
        role: "member"
      });
    } catch (e) {
      const newScope = scope?.clone();
      newScope?.setTag("github_operation_error", "failed_to_add_member");
      newScope?.setTag("username", username);
      console.log("Error adding member", username);
      console.error(e);
      Sentry.captureException(e, newScope);
    }
  }
  // Re-read the roster before deleting anyone: see confirmedRemovals. The set above was computed
  // before the add loop, which is one round-trip per new member.
  let toRemove = removeMembers;
  if (removeMembers.length > 0) {
    const intendedNow = await githubUsernamesFetcher();
    toRemove = confirmedRemovals(removeMembers, intendedNow);
    const spared = removeMembers.filter((u) => !toRemove.includes(u));
    if (spared.length > 0) {
      // Worth a breadcrumb: it means a concurrent sync confirmed someone mid-run, which is exactly
      // the case this re-read exists to catch.
      scope?.addBreadcrumb({
        category: "github",
        message: `Sparing ${spared.join(", ")} from removal in ${resolvedSlug}: confirmed since this sync began`,
        level: "info"
      });
      console.log(`Sparing newly confirmed members from removal in ${resolvedSlug}: ${spared.join(", ")}`);
    }
  }
  for (const username of toRemove) {
    await octokit.request("DELETE /orgs/{org}/teams/{team_slug}/memberships/{username}", {
      org,
      team_slug: resolvedSlug,
      username
    });
  }
}
/**
 * Idempotently resolve a team by slug, creating it if it doesn't exist yet. Tolerates the race /
 * pre-existing cases where `GET` 404s but `POST` then 422s ("already_exists"): on that 422 we
 * re-fetch by slug, and if the existing team's slug differs from the requested name we locate it in
 * the org's team list. Callers use `.data.id` / `.data.slug`.
 */
export async function getTeamAndCreateIfNeeded(org: string, team_slug: string, octokit: Octokit) {
  // Fast path: the team already exists under this slug.
  try {
    return await octokit.request("GET /orgs/{org}/teams/{team_slug}", { org, team_slug });
  } catch (e) {
    if (!(e instanceof RequestError && e.status === 404)) {
      throw e;
    }
  }

  // Not found by slug — create it.
  console.log(`Team ${team_slug} not found, creating it`);
  try {
    return await octokit.request("POST /orgs/{org}/teams", { org, name: team_slug });
  } catch (e) {
    if (!isTeamAlreadyExistsError(e)) {
      throw e;
    }
    // A team with this name already exists (concurrent create won, or created out-of-band).
    // Re-fetch by slug; the created slug usually matches the requested name.
    console.log(`Team ${team_slug} already exists, resolving existing team`);
    try {
      return await octokit.request("GET /orgs/{org}/teams/{team_slug}", { org, team_slug });
    } catch (refetchErr) {
      // Only treat a 404 as a slug-normalization mismatch worth a full team scan. A transient
      // error (5xx, rate limit, network) must propagate rather than be masked by the fallback.
      if (!(refetchErr instanceof RequestError && refetchErr.status === 404)) {
        throw refetchErr;
      }
      // GitHub may have normalized the slug differently from the name — find it by name/slug.
      const teams = await octokit.paginate("GET /orgs/{org}/teams", { org, per_page: 100 });
      const match = teams.find((t) => t.slug === team_slug || t.name === team_slug);
      if (!match) {
        throw e;
      }
      return await octokit.request("GET /orgs/{org}/teams/{team_slug}", { org, team_slug: match.slug });
    }
  }
}

const teamSlugCache = new Map<string, Promise<string | null>>();

/**
 * Resolve a team's actual GitHub slug, tolerating the case where GitHub normalized the team's slug
 * differently from the `${courseSlug}-…` name we derive (e.g. a team created out-of-band). GET by the
 * requested slug; on 404, scan the org's teams for one whose slug or name matches. Falls back to the
 * requested slug when the team can't be found, so callers behave exactly as before in the common case
 * (course slugs are already GitHub-normalized). Unlike getTeamAndCreateIfNeeded this never creates a
 * team, so it's safe on read/permission paths that must not materialize an unwanted team.
 *
 * Only a *genuine* resolution (the team was found) is cached, keyed per (org, requestedSlug) so
 * repeated per-repo permission syncs don't refetch. A no-match fallback is NOT cached: the team may
 * simply not exist yet, and a later team-sync could create it within the same warm isolate — caching
 * the miss would keep every retry hitting the wrong slug until cold start.
 */
export async function resolveExistingTeamSlug(org: string, team_slug: string, octokit: Octokit): Promise<string> {
  return (await resolveTeamSlugIfExists(org, team_slug, octokit)) ?? team_slug;
}

/**
 * Same resolution as {@link resolveExistingTeamSlug}, but reports ABSENCE as `null` instead of
 * echoing back the requested slug.
 *
 * The fallback in `resolveExistingTeamSlug` makes "resolved to a real team" and "this team does not
 * exist" indistinguishable to the caller, and every team endpoint below takes a slug — so a caller
 * that only wanted a spelling correction would happily go on to PUT against a team that isn't
 * there. That 404s, and because it happens inside `syncRepoPermissions`, it took down
 * assignment-create-handout-repo for every brand-new course: the `<slug>-students` team is created
 * lazily by the student-team sync, so a course with nothing enrolled yet has no students team at
 * all, and mode-2 handout creation failed with a bare "Not Found" AFTER the repo was already made.
 *
 * Callers that must not create a team can now branch on the absence; the one caller that genuinely
 * requires the team (a mode-2 handout grant) creates it explicitly.
 */
export async function resolveTeamSlugIfExists(
  org: string,
  team_slug: string,
  octokit: Octokit
): Promise<string | null> {
  // JSON tuple, not `org + "-" + team_slug`: string concat is ambiguous (org "a-b"/slug "c" would
  // collide with org "a"/slug "b-c") and could reuse one course's resolved slug for another.
  const cacheKey = JSON.stringify([org, team_slug]);
  const cached = teamSlugCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  const pending = (async () => {
    let slug: string | null = null;
    try {
      const team = await octokit.request("GET /orgs/{org}/teams/{team_slug}", { org, team_slug });
      slug = team.data.slug ?? team_slug;
    } catch (e) {
      if (!(e instanceof RequestError && e.status === 404)) {
        throw e;
      }
      const teams = await octokit.paginate("GET /orgs/{org}/teams", { org, per_page: 100 });
      const match = teams.find((t) => t.slug === team_slug || t.name === team_slug);
      if (match?.slug) {
        slug = match.slug;
      }
    }
    // Don't retain a no-match so a retry re-checks once the team exists.
    if (slug === null) {
      teamSlugCache.delete(cacheKey);
    }
    return slug;
  })().catch((err) => {
    teamSlugCache.delete(cacheKey);
    throw err;
  });
  teamSlugCache.set(cacheKey, pending);
  return pending;
}

/** A user's pending org invitation, as far as the reinvite decision needs it. */
export type PendingOrgInvitation = {
  id: number;
  /** When GitHub created the invitation. GitHub expires it 7 days later. */
  createdAt: string;
  /** Every team the invitation carries, so the caller can tell whether it already covers its own. */
  teamIds: number[];
};

/**
 * The user's pending org invitation, if GitHub lists one.
 *
 * Org invitations are org-scoped but carry a team list, and two classes can share one organization
 * (see 20260803120000_unique_class_slug_per_github_org.sql). "This user has a pending invitation"
 * is therefore not evidence that OUR class's invitation has been sent: the outstanding invitation
 * may attach a sibling class's team and nothing else, and suppressing on it would leave this class's
 * enrollment unattached, unconfirmed, and — since the sweep has already refreshed its
 * invitation_date — untouched for another staleness period. Callers check `teamIds` for their own
 * team: only an invitation that already includes it is a true duplicate.
 *
 * Fails OPEN: any error reading the invitation list is answered null, so a transient failure sends
 * a possibly-duplicate invitation rather than skipping a repair.
 */
export async function findPendingOrgInvitation(
  octokit: Octokit,
  org: string,
  githubUsername: string,
  scope?: Sentry.Scope
): Promise<PendingOrgInvitation | null> {
  try {
    const invitations = await octokit.paginate("GET /orgs/{org}/invitations", { org, per_page: 100 });
    const pending = invitations.find((i) => (i.login ?? "").toLowerCase() === githubUsername.toLowerCase());
    if (!pending) return null;
    // An org-only invitation (no teams) needs no second request to know it carries none.
    const teams =
      (pending.team_count ?? 0) === 0
        ? []
        : await octokit.paginate("GET /orgs/{org}/invitations/{invitation_id}/teams", {
            org,
            invitation_id: pending.id,
            per_page: 100
          });
    return { id: pending.id, createdAt: pending.created_at, teamIds: teams.map((t) => t.id) };
  } catch (e) {
    scope?.addBreadcrumb({
      category: "github",
      message: `Could not read pending invitations for ${githubUsername} in ${org}; sending the invitation anyway: ${e}`,
      level: "warning"
    });
    return null;
  }
}

/**
 * What an automated reinvite does about the user's pending invitation.
 *
 *   - `replace`: GitHub created it 7 or more days ago, so it has expired even if the list still
 *     shows it. Cancel it and send a fresh one.
 *   - `skip`: a live invitation that already carries our team. Sending another is a duplicate.
 *   - `attach`: no invitation carrying our team (a sibling class's, or none the list would show).
 *     Add our team to the user's membership instead of posting a second org invitation.
 */
export function planPendingInvitation(
  pending: PendingOrgInvitation | null,
  teamId: number,
  now: Date = new Date()
): "replace" | "skip" | "attach" {
  if (pending && isInvitationStale(pending.createdAt, now)) return "replace";
  if (pending?.teamIds.includes(teamId)) return "skip";
  return "attach";
}

/**
 * GitHub team ids for these slugs, skipping any team that does not exist.
 *
 * For the extra teams an invitation carries alongside its own. A team that does not exist yet is
 * skipped: the invitation cannot carry it, and that class's own team sync creates it. Any other
 * failure THROWS, so the envelope retries instead of sending a partial invitation. A partial one is
 * worse than a late one, because its `member_invited` webhook stamps invitation_date for every
 * class in the org and so hides the omitted enrollments from the sweep for a week.
 */
export async function resolveTeamIds(
  octokit: Octokit,
  org: string,
  slugs: string[],
  scope?: Sentry.Scope
): Promise<number[]> {
  const ids: number[] = [];
  for (const slug of new Set(slugs)) {
    const resolved = await resolveTeamSlugIfExists(org, slug, octokit);
    if (!resolved) {
      scope?.addBreadcrumb({
        category: "github",
        message: `Team ${slug} does not exist in ${org}; inviting without it`,
        level: "info"
      });
      continue;
    }
    const team = await octokit.request("GET /orgs/{org}/teams/{team_slug}", { org, team_slug: resolved });
    ids.push(team.data.id);
  }
  return ids;
}

/**
 * Cancel a pending invitation that GitHub has certainly expired but still reports as pending.
 *
 * GitHub expires an org invitation 7 days after it is created, but moves it out of the pending
 * list and into failed_invitations some hours later: one observed in production was created
 * 2026-09-08T18:23Z and marked failed at 2026-09-15T22:50Z, 4.5 hours late. The membership sweep
 * first re-invites at 7 days plus up to an hour, which lands inside that window, so the membership
 * probe answers "pending" for an invitation the student can no longer accept. Suppressing the send
 * on that answer is what left students holding a dead invitation for another full week.
 *
 * Returns true when the invitation is gone and a fresh one may be sent. A 404 counts: GitHub
 * finished expiring it between the list and the delete. Any other failure returns false, and the
 * caller falls back to skipping the send.
 */
export async function cancelLapsedInvitation(
  octokit: Octokit,
  org: string,
  githubUsername: string,
  invitation: PendingOrgInvitation,
  scope?: Sentry.Scope
): Promise<boolean> {
  try {
    await octokit.request("DELETE /orgs/{org}/invitations/{invitation_id}", {
      org,
      invitation_id: invitation.id
    });
  } catch (e) {
    if ((e as { status?: number })?.status !== 404) {
      scope?.setContext("lapsed_invitation_cancel", { invitation_id: invitation.id, created_at: invitation.createdAt });
      Sentry.captureException(e, scope);
      return false;
    }
  }
  scope?.addBreadcrumb({
    category: "github",
    message: `Cancelled lapsed invitation ${invitation.id} for ${githubUsername} in ${org} (created ${invitation.createdAt})`,
    level: "info"
  });
  return true;
}

export async function reinviteToOrgTeam(
  org: string,
  team_slug: string,
  githubUsername: string,
  scope?: Sentry.Scope,
  options: {
    /**
     * Set on the one recursive retry after a username was re-resolved, so a login that 404s again
     * fails instead of looping.
     */
    skipUsernameReresolve?: boolean;
    /**
     * The Pawtograder user this login belongs to. Optional, but pass it when you have it: it's the
     * only stable handle on the user if their GitHub login has to be re-resolved. Looking them up by
     * the login instead is racy — a concurrent (or, in `github-user-sync`, merely earlier) invitation
     * for the same person may already have replaced it.
     */
    userId?: string;
    /**
     * Do nothing if GitHub already has an invitation pending for this user.
     *
     * For AUTOMATION only. Background repair can run the same repair more than once — a redelivered
     * queue message, two envelopes for one user, an hourly sweep overlapping a trigger — and each
     * extra POST mails the student another invitation. GitHub's own membership state is the reliable
     * evidence of an outstanding invitation, and the probe below already fetches it, so this costs
     * no extra request.
     *
     * The manual "Resend invitation" paths deliberately do NOT set this: resending is the entire
     * point when a student never received or lost the first email.
     */
    skipIfInvitationPending?: boolean;
    /**
     * Called when `skipIfInvitationPending` suppresses the send, with the pending invitation's
     * GitHub creation time.
     *
     * The membership sweep stamps `invitation_date` when it ENQUEUES, and only reconsiders the role a
     * full staleness period after that stamp. When the send is then suppressed, the stamp no longer
     * describes any invitation: the one the student actually holds is older and lapses sooner. The
     * caller uses this to move `invitation_date` back to the real invitation, so the sweep comes
     * back when that invitation expires rather than a week after the skip.
     */
    onInvitationStillPending?: (createdAt: string) => Promise<void>;
    /**
     * Slugs of OTHER teams in this org that a fresh invitation should also carry: the user's other
     * live, unconfirmed enrollments in classes sharing the org. Consulted only when this call POSTs
     * a new invitation.
     *
     * Needed because replacing a lapsed invitation cancels it for every class it carried, and GitHub
     * then confirms each class only through its own team (the `membership` webhook). An invitation
     * carrying only our team would leave a sibling enrollment unattached, and the `member_invited`
     * webhook's fresh invitation_date would keep the sweep away from it for a week.
     *
     * Read from our enrollments rather than copied from the cancelled invitation, for two reasons.
     * A retry after the cancel succeeded but the POST failed can no longer see the old invitation,
     * and the database still answers the same. And the old invitation may carry a class the user has
     * since dropped, which a copy would re-invite them to.
     */
    additionalTeamSlugs?: () => Promise<string[]>;
  } = {}
) {
  scope?.setTag("github_operation", "reinvite_to_team");
  scope?.setTag("org", org);
  scope?.setTag("team_slug", team_slug);
  scope?.setTag("github_username", githubUsername);
  scope?.addBreadcrumb({
    category: "github",
    message: `Reinviting user ${githubUsername} to team ${team_slug} in org ${org}`,
    level: "info"
  });

  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  const team = await getTeamAndCreateIfNeeded(org, team_slug, octokit);
  // Use the team's ACTUAL slug for GitHub team endpoints (see syncTeam). Keep the requested
  // team_slug for markUserRoleOrgConfirmedForTeam, which derives the class slug from our naming
  // convention (`{classSlug}-staff|-students`), not GitHub's normalization.
  const resolvedSlug = team.data.slug ?? team_slug;
  const user = await getGitHubUserIfExists(octokit, githubUsername);
  if (!user) {
    // The login we have on file doesn't exist on GitHub. Usually that means the student renamed
    // their account, so recover the current login from the account id we stored at link time and
    // start over with it — every membership check and write below has to use the same username,
    // and recursing is how they all get the new one. `reresolveMissingGitHubLogin` throws
    // NonRetryableUserError when there's nothing to recover, which keeps a single bad username out
    // of the retry/circuit-breaker machinery.
    if (options.skipUsernameReresolve) {
      throw new NonRetryableUserError(
        `GitHub user ${githubUsername} does not exist, even after re-resolving from the stored GitHub account id`,
        githubUsername
      );
    }
    const currentUsername = await reresolveMissingGitHubLogin(octokit, githubUsername, scope, options.userId);
    scope?.addBreadcrumb({
      category: "github",
      message: `Login ${githubUsername} no longer exists; re-resolved to ${currentUsername} from the stored account id, retrying invitation`,
      level: "info"
    });
    return await reinviteToOrgTeam(org, team_slug, currentUsername, scope, {
      skipUsernameReresolve: true,
      userId: options.userId,
      // Carry the caller's automation flags into the retry, or a renamed account silently loses the
      // duplicate-invitation guard on the path most likely to need it.
      skipIfInvitationPending: options.skipIfInvitationPending,
      onInvitationStillPending: options.onInvitationStillPending,
      additionalTeamSlugs: options.additionalTeamSlugs
    });
  }
  const userID = user.data.id;
  const teamID = team.data.id;
  scope?.addBreadcrumb({
    category: "github",
    message: `Team ${resolvedSlug} has id ${teamID}`,
    level: "info"
  });

  // Check if user is already in the team. Keep ONLY the membership *check* inside this try, so a
  // failure to read team members degrades to "proceed with invitation" — but the confirmation write
  // below is deliberately outside it (see next block).
  let isUserInTeam = false;
  try {
    scope?.addBreadcrumb({
      category: "github",
      message: `Checking if user ${githubUsername} is already in team ${resolvedSlug}...`,
      level: "info"
    });
    const teamMembers = await octokit.paginate("GET /orgs/{org}/teams/{team_slug}/members", {
      org,
      team_slug: resolvedSlug,
      per_page: 100 // Optimize for large teams
    });
    scope?.addBreadcrumb({
      category: "github",
      message: `Found ${teamMembers.length} members in team ${resolvedSlug}`,
      level: "info"
    });
    // GitHub logins are case-insensitive; compare lowercased (as syncTeam does) so a casing
    // difference between the members endpoint and githubUsername doesn't miss an existing member.
    isUserInTeam = teamMembers.some((member) => member.login.toLowerCase() === githubUsername.toLowerCase());
  } catch (error) {
    console.log(`Error checking team membership: ${error}`);
    // Continue with invitation if we can't check membership
  }

  if (isUserInTeam) {
    scope?.addBreadcrumb({
      category: "github",
      message: `User ${githubUsername} is already in team ${resolvedSlug}; marking org-confirmed`,
      level: "info"
    });
    // Guarantee our side reflects reality regardless of the caller: a user already in the team must
    // have github_org_confirmed set, or the "accept your invitation" banner never clears. Let a
    // failure here PROPAGATE rather than returning false: reporting a successful reconciliation when
    // the confirmation write didn't stick would let the async team sync (whose intended-member query
    // filters on github_org_confirmed = true) drop this already-present user from the team. Because
    // this runs outside the membership-check try above, the throw isn't misattributed as a
    // membership-check failure and doesn't fall through to the (redundant) invite flow.
    await markUserRoleOrgConfirmedForTeam({ github_username: githubUsername, org, team_slug });
    return false;
  }
  scope?.addBreadcrumb({
    category: "github",
    message: `User ${githubUsername} is not in team ${resolvedSlug}, proceeding with invitation`,
    level: "info"
  });

  // Proactively check whether the user is already an active member of the org.
  // GitHub's POST /orgs/{org}/invitations endpoint only works for non-members; for users that are
  // already in the org (e.g. invited via another class in the same org and accepted), we must add
  // them to the team directly with PUT /orgs/{org}/teams/{team_slug}/memberships/{username}.
  // Relying on the POST error message is fragile (it varies between "this org" and "this organization"),
  // so we check membership state explicitly first.
  // TRI-STATE, not two booleans. "Not pending" and "we could not find out" must not be the same
  // value: the confirmation decision in the error handler below turns an unknown into a claim that
  // the user has accepted, and a role confirmed while the user is only invited is invisible to the
  // membership reconciler and to the stuck alert — so if that invitation expires, the enrollment is
  // broken permanently with nothing watching it.
  let membershipState: "active" | "pending" | "absent" | "unknown" = "unknown";
  try {
    const orgMembership = await octokit.request("GET /orgs/{org}/memberships/{username}", {
      org,
      username: githubUsername
    });
    const state = (orgMembership.data as { state?: string } | undefined)?.state;
    if (orgMembership.status === 200 && state === "active") {
      membershipState = "active";
    } else if (orgMembership.status === 200 && state === "pending") {
      membershipState = "pending";
    }
    scope?.addBreadcrumb({
      category: "github",
      message: `Org membership state for ${githubUsername} in ${org}: ${state ?? "unknown"}`,
      level: "info"
    });
  } catch (e) {
    const status = (e as { status?: number })?.status;
    if (status === 404) {
      // A definite answer: no membership and no outstanding invitation.
      membershipState = "absent";
      scope?.addBreadcrumb({
        category: "github",
        message: `User ${githubUsername} is not a member of ${org} (404), will send invitation`,
        level: "info"
      });
    } else {
      // Stays "unknown": anything else is a failed probe, not evidence of absence.
      scope?.addBreadcrumb({
        category: "github",
        message: `Error checking org membership for ${githubUsername} in ${org}: ${e}`,
        level: "warning"
      });
    }
  }

  if (membershipState === "pending" && options.skipIfInvitationPending) {
    const pending = await findPendingOrgInvitation(octokit, org, githubUsername, scope);
    let plan = planPendingInvitation(pending, teamID);
    if (plan === "replace" && !(await cancelLapsedInvitation(octokit, org, githubUsername, pending!, scope))) {
      // Could not clear it. Handle it as the live invitation GitHub still says it is.
      plan = pending!.teamIds.includes(teamID) ? "skip" : "attach";
    }
    if (plan === "replace") {
      // Expired by GitHub's own 7-day rule but still listed as pending (see cancelLapsedInvitation),
      // and now cancelled. Fall through and send a fresh invitation in its place. It carries our team
      // plus `additionalTeamSlugs`, not the cancelled invitation's teams: see that option.
      scope?.setTag("replaced_lapsed_invitation", "true");
    } else if (plan === "skip") {
      // Team-scoped, not org-scoped: see findPendingOrgInvitation. A pending invitation for a
      // sibling class in the same org must NOT suppress this one.
      //
      // Returning false is "nothing changed", which is what callers do with it. Note it does NOT
      // mean "already a member": the callers that read this value to mark a role org-confirmed
      // (github-user-sync) never set skipIfInvitationPending, precisely so a pending invitation is
      // never mistaken for membership.
      scope?.addBreadcrumb({
        category: "github",
        message: `User ${githubUsername} already has a pending invitation to ${org} covering team ${resolvedSlug} (created ${pending!.createdAt}); not sending another`,
        level: "info"
      });
      await options.onInvitationStillPending?.(pending!.createdAt);
      return false;
    } else {
      // Pending, but not covering our team: a sibling class in the same org, or an invitation the
      // list could not show us (see findPendingOrgInvitation's fail-open). Attach OUR team to the
      // user directly rather than posting a second org invitation: GitHub rejects the duplicate with
      // an `already_exists` validation error, and the handler below reads that as "already an active
      // member" — which would mark this role org-confirmed for someone who has not accepted anything.
      // A confirmed role is invisible to the reconciler and to the stuck alert, so if the invitation
      // then expires the enrollment is broken permanently and silently. The team endpoint extends the
      // invitation to this team and leaves the membership pending, which is the truth.
      scope?.addBreadcrumb({
        category: "github",
        message: `User ${githubUsername} has a pending invitation to ${org} that does not cover team ${resolvedSlug}; adding the team to it`,
        level: "info"
      });
      await octokit.request("PUT /orgs/{org}/teams/{team_slug}/memberships/{username}", {
        org,
        team_slug: resolvedSlug,
        username: githubUsername,
        role: "member"
      });
      // Deliberately NOT markUserRoleOrgConfirmedForTeam: the user is still pending. Returning true
      // reports "an invitation was extended", which is what callers record as a change.
      return true;
    }
  }

  if (membershipState === "active") {
    scope?.addBreadcrumb({
      category: "github",
      message: `User ${githubUsername} is already in org ${org}; adding directly to team ${resolvedSlug}`,
      level: "info"
    });
    await octokit.request("PUT /orgs/{org}/teams/{team_slug}/memberships/{username}", {
      org,
      team_slug: resolvedSlug,
      username: githubUsername,
      role: "member"
    });
    await markUserRoleOrgConfirmedForTeam({ github_username: githubUsername, org, team_slug });
    return false;
  }

  const inviteTeamIds = [
    ...new Set([
      teamID,
      ...(options.additionalTeamSlugs
        ? await resolveTeamIds(octokit, org, await options.additionalTeamSlugs(), scope)
        : [])
    ])
  ];
  try {
    const limiter = getCreateContentLimiter(org);
    const resp = await limiter.schedule(() =>
      octokit.request("POST /orgs/{org}/invitations", {
        org,
        role: "direct_member",
        invitee_id: userID,
        team_ids: inviteTeamIds
      })
    );
    scope?.addBreadcrumb({
      category: "github",
      message: `Invitation response: ${JSON.stringify(resp.data)}`,
      level: "info"
    });
    return true;
  } catch (err) {
    scope?.addBreadcrumb({
      category: "github",
      message: `Org invitation failed, inspecting error message...`,
      level: "info"
    });
    const errWithShape = err as {
      message?: unknown;
      response?: { data?: { errors?: Array<{ message?: unknown; code?: unknown; field?: unknown }> } };
    };
    const collectedMessages: string[] = [];
    if (typeof errWithShape.message === "string") {
      collectedMessages.push(errWithShape.message);
    }
    const responseErrors = errWithShape.response?.data?.errors;
    if (Array.isArray(responseErrors)) {
      for (const e of responseErrors) {
        if (typeof e?.message === "string") {
          collectedMessages.push(e.message);
        }
      }
    }
    const combinedMessage = collectedMessages.join("; ") || JSON.stringify(err);
    scope?.addBreadcrumb({
      category: "github",
      message: `Invitation error message: ${combinedMessage}`,
      level: "info"
    });
    // Detect "user is already in the organization" via either a structured "already_exists" error on
    // the invitee_id field, or a permissive text match (GitHub's wording varies between
    // "this org" and "this organization").
    const structurallyAlreadyMember =
      Array.isArray(responseErrors) &&
      responseErrors.some(
        (e) =>
          (e?.code === "already_exists" || e?.code === "unprocessable") &&
          (e?.field === "invitee_id" || e?.field === "data")
      );
    const textuallyAlreadyMember = /already.*(part|member).*(org|organization)/i.test(combinedMessage);
    if (structurallyAlreadyMember || textuallyAlreadyMember) {
      scope?.addBreadcrumb({
        category: "github",
        message: `User ${githubUsername} appears to already be in org ${org}; adding to team ${resolvedSlug}`,
        level: "info"
      });
      //Add them to the team directly (use the team's actual slug, not the requested class slug)...
      await octokit.request("PUT /orgs/{org}/teams/{team_slug}/memberships/{username}", {
        org,
        team_slug: resolvedSlug,
        username: githubUsername,
        role: "member"
      });
      // ...and do NOT mark the role org-confirmed here. This used to, and that was the one write
      // capable of breaking an enrollment permanently.
      //
      // GitHub answers a duplicate invitation with the same `already_exists` error whether the
      // invitee has accepted or not, so reaching this branch proves only that GitHub knows the
      // invitee. It cannot prove membership: the active case returns further up, on a successful
      // probe — the compiler agrees, since `membershipState` is narrowed to
      // "pending" | "absent" | "unknown" by the time control reaches here. So every route into
      // this branch is one where the user may hold nothing but an invitation.
      //
      // A role confirmed while the user is merely invited is invisible to the membership
      // reconciler and to the stuck alert, so an invitation that then expires leaves the
      // enrollment broken forever with nothing watching it. Leaving it unconfirmed costs nothing
      // by comparison: the reconciler retries hourly, and the team-membership check at the top of
      // this function confirms the role the moment the user actually appears in the team.
      scope?.setTag("membership_state_at_invite", membershipState);
      scope?.addBreadcrumb({
        category: "github",
        message: `User ${githubUsername} is not a confirmed member of ${org} (state: ${membershipState}); team ${resolvedSlug} attached, leaving the role unconfirmed`,
        level: "info"
      });
      return true;
    }
    throw err;
  }
}
const staffTeamCache = new Map<string, Promise<string[]>>();
const orgMembershipCache = new Map<string, Promise<Endpoints["GET /orgs/{org}/members"]["response"]["data"][]>>();
// A READ FAILURE is not cached at all, so a retry re-asks rather than inheriting a wrong answer.
//
// Bounded, unlike the staff-team and org-membership caches above, because this list is edited in the
// admin UI and nothing invalidates a warm isolate: an unbounded entry means an exemption added right
// after a sync does not apply until that isolate is recycled, which can be hours. The TTL is short
// enough that an admin edit takes effect on the next sync but still collapses the burst that matters
// — assignment-create-all-repos syncs every repo in a course back to back against the same org.
const ORG_EXEMPTION_CACHE_TTL_MS = 60_000;
const orgExemptionCache = new Map<string, { readAt: number; users: Promise<string[]> }>();

/**
 * Per-org allowlist of GitHub logins that permission sync must never remove.
 *
 * Some accounts hold access the course roster cannot explain and should keep it — institutional IT,
 * an integration account, faculty carried on a repo directly rather than through the staff team.
 * That used to be `adminsThatShouldNotBeListedAsAdmins`: five names hardcoded here, applied to every
 * org, invisible to the admins who know who those people actually are, and changeable only by a
 * deploy. `github_orgs.permission_sync_exempt_users` is the same decision moved to the per-org
 * config admins already manage; the constant stays as a global backstop so nothing regresses.
 *
 * THROWS when the list could not be read, which is distinct from an empty list — and aborts the
 * sync, exactly as an unreadable staff roster does. Degrading instead would finish the run having
 * performed only the additive half, and the callers that ignore `removalsSkipped` (both repo
 * creation paths, github-user-sync, the async worker) would record the repo as ready: a student
 * dropped from the course keeps write access and nothing retries. An exemption list that silently
 * reads as absent is the other half of the same failure — it strips a protected account off a repo.
 */
async function getOrgPermissionSyncExemptions(org: string, scope?: Sentry.Scope): Promise<string[]> {
  try {
    return await readOrgPermissionSyncExemptions(org);
  } catch (err) {
    // Tagged before rethrowing so the abort is attributable to the config read rather than looking
    // like a GitHub failure. The failure is not cached, so the retry re-asks.
    scope?.setTag("org_permission_exemptions", "unavailable");
    throw err;
  }
}

function readOrgPermissionSyncExemptions(org: string): Promise<string[]> {
  const cached = orgExemptionCache.get(org);
  if (cached && Date.now() - cached.readAt < ORG_EXEMPTION_CACHE_TTL_MS) {
    return cached.users;
  }
  const pending = (async () => {
    const adminSupabase = createClient<Database>(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: REQUEST_SCOPED_AUTH_OPTIONS }
    );
    const { data, error } = await adminSupabase
      .from("github_orgs")
      .select("permission_sync_exempt_users")
      .eq("org_name", org)
      .maybeSingle();
    // maybeSingle: an org with no configuration row is `null` with no error, and that is a real
    // answer (no exemptions). Only a genuine error is unknown.
    if (error) {
      throw error;
    }
    // Lowercased on write by admin_upsert_github_org, and again here: a row edited directly with
    // SQL would otherwise never match the lowercased logins the sync compares against.
    return (data?.permission_sync_exempt_users ?? []).map((u) => u.toLowerCase());
  })().catch((err) => {
    orgExemptionCache.delete(org);
    throw err;
  });
  orgExemptionCache.set(org, { readAt: Date.now(), users: pending });
  return pending;
}
/**
 * The team does not exist on GitHub at all.
 *
 * Distinct from {@link TeamMembersUnreadableError}: this is a stable configuration (a course whose
 * staff team was never created), so callers degrade rather than fail. Membership is UNKNOWN, never
 * empty — see the throw in {@link getTeamMembers}.
 */
export class TeamNotFoundError extends Error {
  constructor(
    readonly org: string,
    readonly team_slug: string
  ) {
    super(`GitHub team ${org}/${team_slug} not found`);
    this.name = "TeamNotFoundError";
  }
}

/**
 * The team EXISTS but its member list could not be read.
 *
 * This is the transient case, and it must fail closed. Treating it like an absent team degrades the
 * sync to "skip every removal" and lets the caller record success, so a student dropped from the
 * course keeps write access with nothing scheduled to retry. Separated from
 * {@link TeamNotFoundError} so a course that legitimately has no staff team is not broken by
 * failing closed on a condition that does not apply to it.
 */
export class TeamMembersUnreadableError extends Error {
  constructor(
    readonly org: string,
    readonly team_slug: string,
    /** Named to avoid shadowing `Error.cause`, which is a base-class member. */
    readonly underlyingError: unknown
  ) {
    super(`GitHub team ${org}/${team_slug} exists but its members could not be read`);
    this.name = "TeamMembersUnreadableError";
  }
}

export async function getTeamMembers(org: string, team_slug: string, octokit: Octokit): Promise<string[]> {
  try {
    const team = await octokit.paginate("GET /orgs/{org}/teams/{team_slug}/members", {
      org,
      team_slug
    });
    return team.map((m) => m.login.toLowerCase());
  } catch (e) {
    if (e && typeof e === "object" && "status" in e && (e as { status?: number }).status === 404) {
      // Throw rather than return []. An empty list here reads as "no staff on this team", and that
      // list is the only thing standing between syncRepoPermissions and DELETE-ing every staff
      // member off every repo it touches. Worse, the caller caches the RESOLVED promise, so a
      // successful [] would stick for the isolate's whole life while a throw self-evicts.
      Sentry.addBreadcrumb({
        category: "github.api",
        message: `404 Not Found when fetching team members for org: ${org}, team_slug: ${team_slug}`,
        level: "info"
      });
      // WHICH 404 this is decides whether callers may degrade. A 404 on the members endpoint is
      // ambiguous on its own: the team may not exist (a course whose staff team was never created
      // — stable, and degrading is correct), or the team may exist while this particular read
      // failed (transient, and degrading silently skips every removal while the caller records
      // success). Probing the team itself is what separates them, and it costs one request on a
      // path that is already failing.
      let teamExists = false;
      try {
        await octokit.request("GET /orgs/{org}/teams/{team_slug}", { org, team_slug });
        teamExists = true;
      } catch (probeError) {
        if (
          probeError &&
          typeof probeError === "object" &&
          "status" in probeError &&
          (probeError as { status?: number }).status === 404
        ) {
          teamExists = false;
        } else {
          // The probe itself failed for some other reason, so we still do not know. Unknown must
          // not resolve to the degradable verdict.
          throw new TeamMembersUnreadableError(org, team_slug, probeError);
        }
      }
      if (teamExists) {
        throw new TeamMembersUnreadableError(org, team_slug, e);
      }
      throw new TeamNotFoundError(org, team_slug);
    }
    throw e;
  }
}

/**
 * Collaborators to remove from a repo.
 *
 * `staffRoster === null` means the staff team could not be read. Fail closed and remove nobody:
 * leaving a stale collaborator is fixed by the next sync, whereas stripping the teaching staff off
 * every repo in a course is a manual, high-visibility recovery.
 */
export function computeCollaboratorRemovals({
  existingUsernames,
  desiredUsernames,
  staffRoster,
  adminExclusions
}: {
  existingUsernames: string[];
  desiredUsernames: string[];
  staffRoster: string[] | null;
  adminExclusions: string[];
}): string[] {
  if (staffRoster === null) {
    return [];
  }
  return existingUsernames.filter(
    (u) => !desiredUsernames.includes(u) && !staffRoster.includes(u) && !adminExclusions.includes(u)
  );
}

/**
 * Narrow removal candidates to the ones a removal can actually act on.
 *
 * `DELETE /repos/{owner}/{repo}/collaborators/{username}` removes a DIRECT collaborator grant. It
 * cannot revoke access someone holds through a team or through org ownership — GitHub accepts the
 * call, reports success, and the person keeps their access. `GET .../collaborators` defaults to
 * `affiliation=all`, so the candidate list it feeds contains all three kinds mixed together, and
 * every team-derived or owner-derived entry became one serial DELETE that changed nothing.
 *
 * Measured on a real course org: a freshly created handout repo listed 37 collaborators, of which
 * ZERO were direct (org `default_repository_permission` is `none`; all 37 came from the staff team
 * plus org owners). The sync issued 22 removals, took 63.6s doing it, revoked nothing, and would
 * have repeated the same 63.6s on every subsequent sync of that repo. That is what pushed handout
 * creation past 95s and made the browser give up before the chained solution-repo call.
 *
 * Filtering here rather than fetching only `affiliation=direct` in the first place: the unfiltered
 * list is still the right input for the "already has access, do not re-add" check, since access via
 * a team is real access and a redundant direct grant would be wrong.
 *
 * The hardcoded `adminsThatShouldNotBeListedAsAdmins` allowlist is the same problem patched by hand
 * for five specific people; this covers every org owner without naming them, and that list stays as
 * a backstop.
 */
export function filterToDirectCollaborators(candidates: string[], directUsernames: string[]): string[] {
  const direct = new Set(directUsernames.map((u) => u.toLowerCase()));
  return candidates.filter((u) => direct.has(u.toLowerCase()));
}
async function getOrgMembers(
  org: string,
  octokit: Octokit
): Promise<Endpoints["GET /orgs/{org}/members"]["response"]["data"][]> {
  const members = await octokit.paginate("GET /orgs/{org}/members", {
    org
  });
  return members;
}
/**
 * `GET /users/{login}`, returning null when GitHub says the login doesn't exist instead of throwing.
 * A missing login is a data problem about one person, not a GitHub failure, so callers get to decide
 * what to do about it (see `reresolveMissingGitHubLogin`).
 */
export async function getGitHubUserIfExists(octokit: Octokit, username: string) {
  try {
    return await octokit.request("GET /users/{username}", { username });
  } catch (e) {
    if ((e as { status?: number })?.status === 404) {
      return null;
    }
    throw e;
  }
}

/**
 * Recover the current GitHub login for a user whose stored login has stopped resolving.
 *
 * GitHub logins are mutable but account ids are not, so `users.github_user_id` — captured when the
 * user linked their account — still points at the right account after a rename. Look the account up
 * by id, write the new login back to `users`, and return it.
 *
 * Throws NonRetryableUserError ONLY for a verdict about the account itself: a user row with no
 * account id on file (the username was typed by hand and never linked), or an id GitHub 404s on
 * (deleted account). Everything else — a 5xx or rate limit from GitHub, a failed Postgres read or
 * write, a user row we couldn't locate — propagates as itself, because the worker turns a
 * NonRetryableUserError into an immediate DLQ. Writing a student's invitation off permanently
 * because GitHub was briefly unavailable is exactly the outcome the retry machinery exists to
 * prevent, so this deliberately does not use `updateGitHubUsernameForUser`, which swallows
 * operational failures to keep bulk syncs going.
 */
async function reresolveMissingGitHubLogin(
  octokit: Octokit,
  username: string,
  scope?: Sentry.Scope,
  userId?: string
): Promise<string> {
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  // Prefer the caller's stable user id. Finding the row by login is inherently racy here: the login
  // we were handed is one GitHub says doesn't exist, and another invitation for the same person —
  // concurrently in a worker batch, or an earlier iteration of github-user-sync's per-class loop —
  // may already have replaced it with the current one.
  const userQuery = adminSupabase.from("users").select("user_id, github_user_id");
  const { data: userData, error: userError } = await (
    userId ? userQuery.eq("user_id", userId) : userQuery.ilike("github_username", username)
  ).maybeSingle();
  if (userError) {
    throw new Error(`Error looking up stored GitHub account id for ${username}: ${userError.message}`);
  }
  if (!userData) {
    // Retryable on purpose. A missing row is not evidence about the account: most likely someone
    // else just renamed this user out from under us, in which case the next attempt re-reads the
    // current login upstream and never gets here at all.
    throw new Error(
      `GitHub user ${username} does not exist and no user row matches that login (it may have just been re-resolved by a concurrent invitation)`
    );
  }
  if (!userData.github_user_id) {
    throw new NonRetryableUserError(
      `GitHub user ${username} does not exist and we have no GitHub account id on file to re-resolve them from (the username was never linked to an account)`,
      username
    );
  }

  let account;
  try {
    account = await octokit.request("GET /user/{account_id}", {
      account_id: Number(userData.github_user_id),
      headers: { "X-GitHub-Api-Version": "2022-11-28" }
    });
  } catch (e) {
    if ((e as { status?: number })?.status === 404) {
      throw new NonRetryableUserError(
        `GitHub user ${username} does not exist and neither does GitHub account id ${userData.github_user_id} on file for them (account deleted)`,
        username
      );
    }
    throw e;
  }

  const currentLogin = account.data.login?.toLowerCase();
  if (!currentLogin) {
    throw new NonRetryableUserError(
      `GitHub returned no login for account id ${userData.github_user_id} (stored for ${username})`,
      username
    );
  }
  if (currentLogin === username.toLowerCase()) {
    // GitHub says this login doesn't exist, yet the account id we hold still resolves to it. Not a
    // rename, and not something a retry changes.
    throw new NonRetryableUserError(
      `GitHub user ${username} does not exist, but account id ${userData.github_user_id} still resolves to that same login`,
      username
    );
  }

  const { error: updateError } = await adminSupabase
    .from("users")
    .update({ github_username: currentLogin, last_github_user_sync: new Date().toISOString() })
    .eq("user_id", userData.user_id);
  if (updateError) {
    // Retryable on purpose: we know the new login, but proceeding without recording it would leave
    // every later job re-discovering the rename.
    throw new Error(
      `Failed to record re-resolved GitHub username ${currentLogin} for ${username}: ${updateError.message}`
    );
  }
  scope?.setTag("github_username_reresolved", currentLogin);
  return currentLogin;
}

async function updateGitHubUsernameForUser(
  oldUsername: string,
  octokit: Octokit,
  adminSupabase: ReturnType<typeof createClient<Database>>,
  scope?: Sentry.Scope
): Promise<{ oldUsername: string; newUsername: string | null }> {
  // Find the github user id from the public.users table for the given github username.
  // Match case-insensitively (as the rest of this file does): callers pass logins lowercased from
  // GitHub's API while the stored value can be mixed case, and an exact match would miss the row and
  // silently skip the rename. `maybeSingle` so a missing row is a null, not a thrown error.
  const { data: userData, error: userError } = await adminSupabase
    .from("users")
    .select("github_user_id, user_id")
    .ilike("github_username", oldUsername)
    .maybeSingle();

  if (userError || !userData?.github_user_id) {
    // User not found or no github_user_id, skip
    return { oldUsername, newUsername: null };
  }

  try {
    // Get the current github user name from that id
    const gitHubUser = await octokit.request("GET /user/{account_id}", {
      account_id: Number(userData.github_user_id),
      headers: {
        "X-GitHub-Api-Version": "2022-11-28"
      }
    });

    if (gitHubUser.status === 200 && gitHubUser.data.login) {
      const newUsername = gitHubUser.data.login.toLowerCase();

      // Update our users record with that new username
      const { error: updateError } = await adminSupabase
        .from("users")
        .update({
          github_username: newUsername,
          last_github_user_sync: new Date().toISOString()
        })
        .eq("user_id", userData.user_id);

      if (updateError) {
        scope?.addBreadcrumb({
          category: "github",
          message: `Failed to update username for user ${userData.user_id}: ${updateError.message}`,
          level: "error"
        });
        console.log(`Failed to update username for user ${userData.user_id}: ${updateError.message}`);
        return { oldUsername, newUsername: null };
      } else if (newUsername !== oldUsername) {
        scope?.addBreadcrumb({
          category: "github",
          message: `Updated GitHub username from ${oldUsername} to ${newUsername} for user ${userData.user_id}`,
          level: "info"
        });
        console.log(`Updated GitHub username from ${oldUsername} to ${newUsername} for user ${userData.user_id}`);
        return { oldUsername, newUsername };
      }
    }
  } catch (error) {
    scope?.addBreadcrumb({
      category: "github",
      message: `Error fetching GitHub user for user_id ${userData.user_id}: ${error}`,
      level: "error"
    });
    console.log(`Error fetching GitHub user for user_id ${userData.user_id}:`, error);
  }

  return { oldUsername, newUsername: null };
}
export type SyncRepoPermissionsOptions = {
  /**
   * When set, also grants the `<courseSlug>-students` team this permission on
   * the repo. Used by the handout-repo flow for repo_mode =
   * template_with_student_forks so students can see the upstream they fork
   * from. Default `null` keeps the existing staff-team-only behavior.
   */
  studentTeamPermission?: "pull" | null;
  /**
   * Optional lease abort signal (from `acquireCreateRepoLease(...).signal`). When aborted,
   * in-flight and subsequent GitHub mutations in `syncRepoPermissions` immediately cancel and
   * throw `CreateRepoLeaseLostError` so a stalled sync whose lease expired cannot mutate a
   * replacement repository created under the same name.
   */
  signal?: AbortSignal;
};

/**
 * Step-timing wrapper, same shape and same motivation as the one on `createRepo`.
 *
 * This function is instrumented because of what the 2026-09-07 numbers actually measure. The
 * ~279.5s p50 was derived from pgmq (`archived_at - (vt - 300s)`), i.e. it is the duration of the
 * whole `create_repo` MESSAGE — and the worker's create_repo case calls
 * `github.syncRepoPermissions(...)` immediately after `createRepo` returns, inside the same
 * message. So the unexplained ~275s is not necessarily inside repo creation at all: it can be here.
 * This path makes far more GitHub calls than createRepo does (two team-slug resolutions, the staff
 * roster, the full org member list, a paginated collaborator list, a paginated repo-teams list, a
 * fresh membership check per not-yet-cached user, then one write per collaborator added or removed),
 * and several of them are paginated, so their cost is bounded by org size rather than by anything
 * in our code. Timing them is the only way to tell which half of the message owns the 4.7 minutes.
 *
 * The body is unchanged in `syncRepoPermissionsInstrumented`; this wrapper only reports.
 */
export async function syncRepoPermissions(
  org: string,
  repo: string,
  courseSlug: string,
  githubUsernamesMixedCase: string[],
  _scope?: Sentry.Scope,
  options: SyncRepoPermissionsOptions = {}
): Promise<{ madeChanges: boolean; removalsSkipped: boolean }> {
  const timings = new StepTimings("sync_repo_permissions", {
    meta: { org, repo, course_slug: courseSlug, user_count: githubUsernamesMixedCase.length }
  });
  try {
    return await syncRepoPermissionsInstrumented(
      org,
      repo,
      courseSlug,
      githubUsernamesMixedCase,
      _scope,
      options,
      timings
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repo}`);
    }
    // Same reasoning as createRepo: flag only what escapes. This path recovers from a missing staff
    // team on purpose (TeamNotFoundError degrades to "do not remove anyone" and carries on).
    timings.noteEscapingError(error);
    // Backstop for every OTHER repo-scoped call in the sync. The collaborator read classifies its
    // own 404 because it sits inside the retry ladder and has to short-circuit those 93 seconds,
    // but the sync goes on to read the repo's teams and to add/remove collaborators — and this
    // function has been measured at 94 seconds, so a repo deleted part-way through is not
    // hypothetical. During the 2026-09-09 sp26 cleanup an instructor deleted 146 repos by hand;
    // any one of those could have landed mid-sync. Without this, such a 404 escapes bare and the
    // worker reads it as systemic, opening the org-wide circuit — the original incident, entered
    // through a different call.
    //
    // Safe to apply this broadly precisely because it verifies instead of assuming: a 404 that was
    // never about the repo (a deleted GitHub account on a collaborator PUT) probes back `present`
    // and is rethrown untouched.
    let reinterpreted: RepositoryMissingError | RepositoryUnreadableError | undefined;
    try {
      const [owner, repoName] = repo.includes("/") ? repo.split("/") : [org, repo];
      const octokit = await getOctoKit(owner, _scope);
      if (octokit) {
        reinterpreted = await reinterpretRepoNotFound(octokit, owner, repoName, error, () =>
          fetchRepositorySelection(owner)
        );
      }
    } catch (reinterpretError) {
      // A rate limit hit WHILE classifying outranks the 404 that prompted the classification: it is
      // the actionable one, it carries Retry-After, and the worker has real backoff for it. Losing
      // it here would report the 404 instead and open the org circuit — the same mistake this
      // function exists to prevent, one level up. (classifyRepoPresence and
      // fetchRepositorySelection both rethrow rate limits, so they can reach this catch.)
      if (carriesRateLimitSignal(reinterpretError)) {
        throw reinterpretError;
      }
      // Anything else is just a failed attempt to explain the original error, and must not mask it.
      Sentry.addBreadcrumb({
        category: "github",
        message: `Could not classify the 404 escaping sync for ${org}/${repo}; reporting the original error`,
        level: "warning",
        data: {
          classify_error: reinterpretError instanceof Error ? reinterpretError.message : String(reinterpretError)
        }
      });
    }
    // Thrown OUTSIDE the try on purpose: the previous shape threw here from inside it, so my own
    // intended throw landed in my own catch and had to be fished back out by instanceof — which is
    // exactly how the rate-limit case came to be swallowed.
    if (reinterpreted) throw reinterpreted;
    throw error;
  } finally {
    timings.finish((snapshot) => attachStepTimingsToScope(snapshot, _scope));
  }
}

async function syncRepoPermissionsInstrumented(
  org: string,
  repo: string,
  courseSlug: string,
  githubUsernamesMixedCase: string[],
  _scope: Sentry.Scope | undefined,
  options: SyncRepoPermissionsOptions,
  timings: StepTimings
): Promise<{ madeChanges: boolean; removalsSkipped: boolean }> {
  if (isGithubStubEnabled()) {
    await recordE2eGithubCall(
      "syncRepoPermissions",
      { org, repo, courseSlug, githubUsernames: githubUsernamesMixedCase, options },
      _scope
    );
    return { madeChanges: false, removalsSkipped: false };
  }
  let madeChanges = false;
  const scope = _scope?.clone();
  const githubUsernames = githubUsernamesMixedCase.map((u) => u.toLowerCase());
  scope?.setTag("github_operation", "sync_repo_permissions");
  scope?.setTag("org", org);
  scope?.setTag("repo", repo);
  scope?.setTag("course_slug", courseSlug);
  scope?.setTag("user_count", githubUsernames.length.toString());

  if (repo.includes("/")) {
    const [owner, repoName] = repo.split("/");
    org = owner;
    repo = repoName;
  }
  const octokit = await timeStep(timings, "get_octokit", () => getOctoKit(org, scope));
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  // Resolve to the team's real GitHub slug: if the team was created out-of-band and GitHub
  // normalized its slug differently from `${courseSlug}-staff`, the literal would 404 on the
  // members/repo-access endpoints below, silently leaving repos without staff access.
  const resolvedStaffTeamSlug = await timeStep(timings, "resolve_staff_team_slug", () =>
    resolveTeamSlugIfExists(org, `${courseSlug}-staff`, octokit)
  );
  // Keep the derived name as the slug we *use*, so the members read below still produces the
  // TeamNotFoundError the degradation path downstream is written against.
  const team_slug = resolvedStaffTeamSlug ?? `${courseSlug}-staff`;
  // JSON tuple, not `org + "-" + courseSlug`, for the same reason as teamSlugCache above: string
  // concat is ambiguous and could serve one course's staff roster to another.
  const staffCacheKey = JSON.stringify([org, courseSlug]);
  if (!staffTeamCache.has(staffCacheKey)) {
    staffTeamCache.set(
      staffCacheKey,
      getTeamMembers(org, team_slug, octokit).catch((err) => {
        staffTeamCache.delete(staffCacheKey);
        throw err;
      })
    );
  }
  // null means UNKNOWN. Distinct from [], which means "the team exists and has no members" and is
  // a legitimate reason to remove collaborators.
  let staffTeamUsernames: string[] | null = null;
  try {
    // Timed at the AWAIT, not at the request: this is a promise cache, so a second concurrent job
    // for the same course blocks here on the first job's in-flight roster read. That wait is real
    // latency for this message and would otherwise be invisible.
    staffTeamUsernames =
      (await timeStep(timings, "staff_team_members", () => staffTeamCache.get(staffCacheKey))) ?? null;
  } catch (err) {
    // ONLY the "team does not exist at all" case degrades to an unknown roster and carries on.
    // A 403 (secondary rate limit), 502, network error, or a members read that failed while the
    // team DOES exist (TeamMembersUnreadableError) must still abort the sync: swallowing any of
    // those would finish the run, skip every removal, and let the caller record
    // is_github_ready = true — so a student dropped from the course keeps write access and nothing
    // ever retries. That is the same "unknown read as benign" shape this guard exists to close,
    // one level up.
    //
    // The distinction matters because `removalsSkipped` is inspected by only one of this
    // function's callers. Failing closed on the transient case is what makes the other callers
    // correct without each having to interpret a partial result; a course that genuinely has no
    // staff team still degrades, so failing closed does not break it.
    if (!(err instanceof TeamNotFoundError)) {
      throw err;
    }
    scope?.setTag("staff_team_roster", "unavailable");
    Sentry.withScope((s) => {
      s.setFingerprint(["staff-team-roster-unavailable"]);
      // Attach to the FORKED scope this capture actually uses, not to `scope`.
      attachHandledFailureTimings(timings, s, "staff_team_members", err);
      Sentry.captureException(err, s);
    });
    console.error(`Could not read staff team for ${org}/${courseSlug}; not removing any collaborators`, err);
  }
  // The org roster answers exactly one question — "is this person I am about to ADD already in the
  // org?" — so with nobody to add it is pure cost. Handout and solution repo creation both pass an
  // empty username list, and on a large org this paginated read took 18.8s of the 95.6s that made
  // handout creation outlive the browser's patience. Both consumers below are optional-chained, so
  // leaving it undefined is the same code path as a failed lookup.
  let allOrgMembers: string[] | undefined;
  if (githubUsernames.length === 0) {
    scope?.setTag("org_members_skipped", "no_desired_users");
  } else {
    if (!orgMembershipCache.has(org)) {
      orgMembershipCache.set(
        org,
        getOrgMembers(org, octokit).catch((err) => {
          orgMembershipCache.delete(org);
          throw err;
        })
      );
    }
    // Same promise-cache note as the staff roster above. On a cold isolate this is a PAGINATED list
    // of every member of the org, which for a large course org is many sequential requests.
    const orgMembers = await timeStep(timings, "org_members", () => orgMembershipCache.get(org));
    allOrgMembers = orgMembers?.map((u) => u.login.toLowerCase());
  }
  // maxRetries 5 / baseDelayMs 3000 — the same 93s worst-case ladder as get_head_sha, and still
  // the right ladder for the read-after-create lag it was written for. A repo that is GONE 404s
  // identically, so `listCollaboratorsOrThrowMissing` classifies the 404 before we spend the
  // ladder on it; see that function for what the ambiguity used to cost.
  const existingAccess = await timeStep(timings, "list_collaborators", () =>
    retryWithBackoff(
      () => listCollaboratorsOrThrowMissing(octokit, org, repo, () => fetchRepositorySelection(org)),
      5,
      3000,
      scope
    )
  );
  const existingUsernames = existingAccess
    .filter((c) => c.role_name === "admin" || c.role_name === "write" || c.role_name === "maintain")
    .map((c) => c.login.toLowerCase());
  scope?.addBreadcrumb({
    category: "github",
    message: `${org}/${repo} existing collaborators: ${existingUsernames.join(", ")}`,
    level: "info"
  });
  // console.log(`${org}/${repo} existing collaborators: ${existingUsernames.join(", ")}`);
  //Check if staff team has access to the repo, if not, add it
  const teamsWithAccess = await timeStep(timings, "list_repo_teams", () =>
    octokit.paginate("GET /repos/{owner}/{repo}/teams", {
      owner: org,
      repo
    })
  );
  // `resolvedStaffTeamSlug === null` means the course has no staff team on GitHub. Reading its
  // roster already degrades to "remove nobody" a few lines up (see the TeamNotFoundError catch);
  // this grant did not, and PUT-ing to a team that does not exist 404s and takes the whole sync —
  // and its caller — down. Skip it for the same reason: a course that legitimately has no staff
  // team must not be broken by it, and the staff-team sync is what owns creating one.
  const assertLeaseActive = () => {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new CreateRepoLeaseLostError(`${org}/${repo}`);
    }
  };
  const abortReq = options.signal ? { request: { signal: options.signal } } : {};
  if (resolvedStaffTeamSlug === null) {
    scope?.setTag("staff_team_grant", "skipped_absent");
  } else if (!teamsWithAccess.length || !teamsWithAccess.some((t) => t.slug === team_slug)) {
    assertLeaseActive();
    madeChanges = true;
    await timeStep(timings, "grant_staff_team", () =>
      octokit.request("PUT /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}", {
        org,
        team_slug,
        owner: org,
        repo,
        permission: "maintain",
        ...abortReq
      })
    );
  }
  // Optionally grant the students team read access (mode 2 handout repos). Resolve the real slug for
  // the same reason as the staff team above, so grant/revoke hit the correct team endpoint.
  let studentsTeamSlug = await timeStep(timings, "resolve_students_team_slug", () =>
    resolveTeamSlugIfExists(org, `${courseSlug}-students`, octokit)
  );
  // The students team is created LAZILY, by the student-team sync, the first time somebody is
  // enrolled. A mode-2 handout is normally created before that has ever run — a brand-new course
  // has nobody enrolled — so the team the grant below needs does not exist yet, and the grant 404s
  // AFTER the handout repo has already been created but before `template_repo` is persisted. That
  // is a 500 on every first mode-2 handout of a new course, and a retry hits it again.
  //
  // Create it here rather than skipping, because `studentTeamPermission` is only ever set by the
  // mode-2 handout path, which REQUIRES students to be able to read the handout. Skipping would
  // let creation report success while leaving the repo unreadable, and nothing revisits the
  // handout's team grants once the team later appears. Creating an empty `<slug>-students` team is
  // exactly what the student-team sync would do on the next enrollment anyway.
  if (options.studentTeamPermission && studentsTeamSlug === null) {
    const created = await timeStep(timings, "create_students_team", () =>
      getTeamAndCreateIfNeeded(org, `${courseSlug}-students`, octokit)
    );
    studentsTeamSlug = created.data.slug ?? `${courseSlug}-students`;
    scope?.setTag("students_team_created", "true");
  }
  if (options.studentTeamPermission && studentsTeamSlug) {
    // Bound to locals so the narrowing survives into the closure below: TypeScript discards the
    // `if (options.studentTeamPermission)` narrowing inside a callback (options is a mutable
    // parameter), so passing `options.studentTeamPermission` there would widen back to
    // `"pull" | null | undefined`. Same value, same request — this is a typing artifact of wrapping
    // the call in a timing closure, not a behavior change. `studentsTeamSlug` needs the same
    // treatment now that it is a mutable `string | null`.
    const studentTeamPermission = options.studentTeamPermission;
    const studentsTeam = studentsTeamSlug;
    const hasStudentsTeam = teamsWithAccess.some(
      (t) => t.slug === studentsTeam && t.permission === studentTeamPermission
    );
    if (!hasStudentsTeam) {
      assertLeaseActive();
      madeChanges = true;
      await timeStep(timings, "grant_students_team", () =>
        octokit.request("PUT /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}", {
          org,
          team_slug: studentsTeam,
          owner: org,
          repo,
          permission: studentTeamPermission,
          ...abortReq
        })
      );
      scope?.addBreadcrumb({
        category: "github",
        message: `${org}/${repo} granted ${studentsTeam} team ${options.studentTeamPermission}`,
        level: "info"
      });
    }
  } else if (studentsTeamSlug) {
    // No student access desired — revoke any stale students-team grant. Guarded on the team
    // existing: with no students team there is no grant to revoke, and `teamsWithAccess` could
    // never match an absent team anyway.
    const studentsTeam = studentsTeamSlug;
    const hasStudentsTeamAccess = teamsWithAccess.some((t) => t.slug === studentsTeam);
    if (hasStudentsTeamAccess) {
      assertLeaseActive();
      madeChanges = true;
      await timeStep(timings, "revoke_students_team", () =>
        octokit.request("DELETE /orgs/{org}/teams/{team_slug}/repos/{owner}/{repo}", {
          org,
          team_slug: studentsTeam,
          owner: org,
          repo,
          ...abortReq
        })
      );
      scope?.addBreadcrumb({
        category: "github",
        message: `${org}/${repo} removed ${studentsTeam} team access`,
        level: "info"
      });
    }
  }
  const desiredUsersNotInCachedOrg = githubUsernames.filter((u) => !allOrgMembers?.includes(u));
  console.log(`${org}/${repo} desired users not in cached org members: ${desiredUsersNotInCachedOrg.join(", ")}`);
  //The API for PUT /repos/{owner}/{repo}/collaborators/{username} REQUIRES the username, can't be user id.
  //So, if a student changes their username, we won't be able to sync their repo permissions here because
  //we have the old username on file. But, we can find those becuase they won't be in the org members list.

  // For users not in cached org members, verify their membership individually with fresh API calls.
  // This handles the race condition where a user joins the org after the cache was populated.
  const verifiedOrgMembers = new Set(allOrgMembers?.map((u) => u.toLowerCase()) || []);

  if (desiredUsersNotInCachedOrg.length > 0) {
    const adminSupabase = createClient<Database>(
      Deno.env.get("SUPABASE_URL") || "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
      { auth: REQUEST_SCOPED_AUTH_OPTIONS }
    );

    // Create a bottleneck limiter to run no more than 20 at once
    const limiter = new Bottleneck({
      maxConcurrent: 20
    });

    // For each user not in cached org, check if they're actually in the org now (fresh API call)
    // and also handle potential username changes
    // One fresh `GET /orgs/{org}/members/{username}` per user missing from the cached member list,
    // fanned out 20 at a time, and each 404 additionally triggers a username re-resolution that
    // reads Supabase and calls GitHub again. Timed as one step, with a counter for the fan-out
    // size, because the cost here scales with the roster rather than with the repo.
    countStep(timings, "org_membership_checks", desiredUsersNotInCachedOrg.length);
    const verificationResults = await timeStep(timings, "verify_org_membership", () =>
      Promise.all(
        desiredUsersNotInCachedOrg.map((username) =>
          limiter.schedule(async () => {
            // First, try to verify current membership with fresh API call
            try {
              await octokit.request("GET /orgs/{org}/members/{username}", {
                org,
                username
              });
              // User IS in org - they were just not in the stale cache
              scope?.addBreadcrumb({
                category: "github",
                message: `${username} verified as org member (was not in cache)`,
                level: "info"
              });
              return { username, isInOrg: true, newUsername: null };
            } catch (membershipError: unknown) {
              const err = membershipError as { status?: number };
              if (err.status === 404 || err.status === 302) {
                // User is NOT in org - might be a username change
                const result = await updateGitHubUsernameForUser(username, octokit, adminSupabase, scope);
                if (result.newUsername) {
                  // Username changed - verify new username is in org
                  try {
                    await octokit.request("GET /orgs/{org}/members/{username}", {
                      org,
                      username: result.newUsername
                    });
                    return { username, isInOrg: true, newUsername: result.newUsername };
                  } catch {
                    return { username, isInOrg: false, newUsername: result.newUsername };
                  }
                }
                return { username, isInOrg: false, newUsername: null };
              }
              throw membershipError;
            }
          })
        )
      )
    );

    // Update githubUsernames array with new usernames and track verified members
    for (const { username, isInOrg, newUsername } of verificationResults) {
      if (newUsername) {
        const index = githubUsernames.indexOf(username);
        if (index !== -1) {
          githubUsernames[index] = newUsername;
        }
        if (isInOrg) {
          verifiedOrgMembers.add(newUsername.toLowerCase());
        }
      } else if (isInOrg) {
        verifiedOrgMembers.add(username.toLowerCase());
      }
    }
  }

  const newAccess = githubUsernames.filter(
    (u) => !existingUsernames.includes(u) && verifiedOrgMembers.has(u.toLowerCase())
  );
  // Read BEFORE computing removals, and it THROWS rather than degrading when the read fails, for
  // the same reason the staff roster aborts on a 403: a removal made against an incomplete
  // exemption list is not recoverable by the next sync — the access is already gone — and a run
  // that quietly skipped the removal half would be recorded as complete by the callers that do not
  // inspect `removalsSkipped`.
  const orgExemptions = await timeStep(timings, "org_permission_exemptions", () =>
    getOrgPermissionSyncExemptions(org, scope)
  );
  const removalCandidates = computeCollaboratorRemovals({
    existingUsernames,
    desiredUsernames: githubUsernames,
    staffRoster: staffTeamUsernames,
    // Per-org config first, then the legacy global constant as a backstop. Once every org that
    // needs one has a row, the constant can be deleted.
    adminExclusions: [...adminsThatShouldNotBeListedAsAdmins, ...orgExemptions]
  });
  // Only ask for the direct-collaborator list when something might actually be removed, so the
  // common no-op sync keeps costing exactly the requests it costs today.
  let removeAccess: string[] = [];
  if (removalCandidates.length > 0) {
    // Same classification as the first collaborator read, and for the same reason: this is the
    // sync's OTHER retry ladder, and the whole-sync backstop sits outside it. Left bare, a repo
    // deleted between the two reads would spend a second 93-second ladder here before the backstop
    // ever saw the error. The two ladders are the only places that need in-band classification;
    // every other repo-scoped call in this function fails fast and the backstop catches it.
    const directAccess = await timeStep(timings, "list_direct_collaborators", () =>
      retryWithBackoff(
        () =>
          listCollaboratorsOrThrowMissing(octokit, org, repo, () => fetchRepositorySelection(org), {
            affiliation: "direct"
          }),
        5,
        3000,
        scope
      )
    );
    removeAccess = filterToDirectCollaborators(
      removalCandidates,
      directAccess.map((c) => c.login)
    );
    // The gap between these two is the futile work this guard removes. Counted so a regression
    // shows up as a number rather than as latency somebody has to go and explain.
    countStep(timings, "removals_skipped_not_direct", removalCandidates.length - removeAccess.length);
  }
  for (const username of newAccess) {
    assertLeaseActive();
    madeChanges = true;
    // Accumulated across the loop, with a counter for how many writes were actually issued. One
    // request per collaborator, issued SEQUENTIALLY — so this step is (users to add) x (per-write
    // latency), and the counter is what lets us divide those two apart after the fact.
    countStep(timings, "collaborators_added");
    const resp = await timeStep(timings, "add_collaborator", () =>
      octokit.request("PUT /repos/{owner}/{repo}/collaborators/{username}", {
        owner: org,
        repo,
        username,
        permission: "write",
        ...abortReq
      })
    );
    scope?.addBreadcrumb({
      category: "github",
      message: `${org}/${repo} adding collaborator ${username}`,
      level: "info"
    });
    if (resp.status !== 201 && resp.status !== 204) {
      console.log(`Failed to add collaborator ${username} to ${org}/${repo}`);
      console.log(resp);
      const localScope = scope?.clone();
      localScope?.setTag("github_operation_error", "failed_to_add_collaborator");
      localScope?.setContext("response", { data: resp });
      Sentry.captureException(new Error(`Failed to add collaborator to repo`), localScope);
    }
  }
  for (const username of removeAccess) {
    assertLeaseActive();
    madeChanges = true;
    scope?.addBreadcrumb({
      category: "github",
      message: `${org}/${repo} removing collaborator ${username}`,
      level: "info"
    });

    console.log(`removing collaborator ${username} from ${org}/${repo}`);
    countStep(timings, "collaborators_removed");
    await timeStep(timings, "remove_collaborator", () =>
      octokit.request("DELETE /repos/{owner}/{repo}/collaborators/{username}", {
        owner: org,
        repo,
        username,
        ...abortReq
      })
    );
  }
  // `removalsSkipped` is REPORTED, not just logged. A run that could not read the staff roster
  // performed only the additive half of the sync, and a caller that then writes
  // is_github_ready = true makes that run indistinguishable from a complete one — so a student
  // dropped from the course keeps push access and reconcile_stuck_repo_creations, which scans only
  // is_github_ready = false, never revisits it. That is the outcome the TeamNotFoundError comment
  // above rejects for a 403; the flag is what stops it happening for a 404.
  //
  // The staff roster is the only input that can be unknown here: an unreadable exemption list
  // throws out of this function rather than reaching this line.
  return { madeChanges, removalsSkipped: staffTeamUsernames === null };
}
/**
 * Mark the user_role row for a specific (org, team_slug) as github_org_confirmed = true.
 *
 * The team slug encodes which class+role this is: `{classSlug}-staff` or `{classSlug}-students`.
 * We deliberately scope the confirmation to the class whose team the user was just added to,
 * NOT to every class in the org. Otherwise, when a user has roles in multiple classes that share
 * a GitHub org, confirming one team would falsely mark them as confirmed in the others.
 */
async function markUserRoleOrgConfirmedForTeam({
  github_username,
  org,
  team_slug
}: {
  github_username: string;
  org: string;
  team_slug: string;
}) {
  let courseSlug: string | undefined;
  let allowedRoles: ("admin" | "instructor" | "grader" | "student")[] = [];
  if (team_slug.endsWith("-staff")) {
    courseSlug = team_slug.slice(0, -"-staff".length);
    // "staff" is every non-student role — admins belong on the staff team too.
    allowedRoles = ["admin", "instructor", "grader"];
  } else if (team_slug.endsWith("-students")) {
    courseSlug = team_slug.slice(0, -"-students".length);
    allowedRoles = ["student"];
  } else {
    console.warn(`markUserRoleOrgConfirmedForTeam: unrecognized team_slug "${team_slug}", skipping`);
    return;
  }

  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  const { data: userData, error: userError } = await adminSupabase
    .from("users")
    .select("user_id")
    .ilike("github_username", github_username)
    .maybeSingle();
  if (userError) {
    throw new Error(`Error finding user with github_username ${github_username}: ${userError.message}`);
  }
  if (!userData) {
    console.warn(`markUserRoleOrgConfirmedForTeam: no user found for github_username ${github_username}`);
    return;
  }

  const { data: classData, error: classError } = await adminSupabase
    .from("classes")
    .select("id")
    .eq("github_org", org)
    .eq("slug", courseSlug)
    .maybeSingle();
  if (classError) {
    throw new Error(`Error finding class for org ${org} slug ${courseSlug}: ${classError.message}`);
  }
  if (!classData) {
    console.warn(`markUserRoleOrgConfirmedForTeam: no class found for org ${org} slug ${courseSlug}`);
    return;
  }

  const { error: updateError } = await adminSupabase
    .from("user_roles")
    .update({ github_org_confirmed: true })
    .eq("user_id", userData.user_id)
    .eq("class_id", classData.id)
    .in("role", allowedRoles);
  if (updateError) {
    throw new Error(
      `Failed to mark user_role org-confirmed for ${github_username} in class ${classData.id}: ${updateError.message}`
    );
  }
  console.log(
    `Marked user_role github_org_confirmed=true for ${github_username} in class ${classData.id} (team ${team_slug})`
  );
}

/**
 * Durably persists freshly created provisioning baselines (`synced_repo_sha` and optional
 * `synced_handout_sha`) onto an unready `repositories` row BEFORE fallible post-create steps
 * (`syncRepoPermissions` / `mark_github_repository_ready`). If a synchronous or async creator
 * fails mid-way and `reconcile_stuck_repo_creations` later reconciles via an adoption `create_repo`,
 * `mark_github_repository_ready` preserves these exact baselines instead of marking the row ready
 * with `synced_repo_sha = NULL`.
 *
 * Fenced by `is_github_ready = false` and `archive_generation = expectedArchiveGeneration` so it
 * never overwrites an already-ready row or a newer leave/rejoin incarnation.
 */
export async function persistProvisionedRepoBaselines(
  adminSupabase: SupabaseClient<Database>,
  params: {
    repoId: number;
    expectedArchiveGeneration: number;
    syncedRepoSha: string | null | undefined;
    syncedHandoutSha?: string | null;
  },
  scope?: Sentry.Scope
): Promise<void> {
  if (!params.syncedRepoSha) {
    return;
  }
  const updatePayload: Database["public"]["Tables"]["repositories"]["Update"] = {
    synced_repo_sha: params.syncedRepoSha,
    ...(params.syncedHandoutSha ? { synced_handout_sha: params.syncedHandoutSha } : {})
  };
  const { error } = await adminSupabase
    .from("repositories")
    .update(updatePayload)
    .eq("id", params.repoId)
    .eq("is_github_ready", false)
    .eq("archive_generation", params.expectedArchiveGeneration);
  if (error) {
    console.warn(`Failed to pre-persist provisioning baselines for repository ${params.repoId}:`, error);
    Sentry.captureException(error, scope);
  }
}

export async function listCommits(
  repo_full_name: string,
  page: number,
  scope?: Sentry.Scope
): Promise<{
  commits: ListCommitsResponse["data"];
  has_more: boolean;
}> {
  scope?.setTag("github_operation", "list_commits");
  scope?.setTag("repository", repo_full_name);
  scope?.setTag("page", page.toString());

  const [org, repo] = repo_full_name.split("/");
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  const commits = await octokit.request("GET /repos/{owner}/{repo}/commits", {
    owner: org,
    repo,
    per_page: 100,
    page
  });
  const page_links = commits.headers["link"];
  // `link` header omits the `next` rel entirely on the last page, so an undefined
  // match must be treated as "no more pages". `next_page !== null` was true for
  // `undefined`, which made `has_more` always true.
  const next_page = page_links
    ?.split(",")
    .find((l) => l.includes('rel="next"'))
    ?.split(";")[0]
    .trim();
  return {
    commits: commits.data,
    has_more: Boolean(next_page) && commits.data.length > 0
  };
}

export async function getCommit(
  repo_full_name: string,
  ref: string,
  scope?: Sentry.Scope
): Promise<GetCommitResponse["data"]> {
  scope?.setTag("github_operation", "get_commit");
  scope?.setTag("repository", repo_full_name);
  scope?.setTag("ref", ref);

  const parts = repo_full_name
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length !== 2) {
    throw new Error(`Invalid repo_full_name format: ${repo_full_name}`);
  }
  const [org, repo] = parts;
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  const commit = await octokit.request("GET /repos/{owner}/{repo}/commits/{ref}", {
    owner: org,
    repo,
    ref
  });
  return commit.data;
}

/**
 * Fetch a single pull request from an upstream/class repo. Used by pr-mode
 * ingestion (e.g. when a student confirms which PR is their submission) to read
 * the PR's current head/base shas and state straight from GitHub rather than
 * relying on a possibly-stale webhook payload.
 */
export async function getPullRequest(
  repo_full_name: string,
  pull_number: number,
  scope?: Sentry.Scope
): Promise<GetPullRequestResponse["data"]> {
  scope?.setTag("github_operation", "get_pull_request");
  scope?.setTag("repository", repo_full_name);
  scope?.setTag("pull_number", pull_number.toString());

  const parts = repo_full_name
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length !== 2) {
    throw new Error(`Invalid repo_full_name format: ${repo_full_name}`);
  }
  const [org, repo] = parts;
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  const pr = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner: org,
    repo,
    pull_number
  });
  return pr.data;
}

/**
 * Sync a forked repo with its upstream parent via GitHub's native
 * fork-sync endpoint (POST /repos/{owner}/{repo}/merge-upstream).
 *
 * Returns:
 *   - { kind: "synced", mergedSha }   if GitHub fast-forwarded / merged the upstream HEAD
 *   - { kind: "already_up_to_date" }  if the fork was already at the same SHA
 *   - { kind: "dirty" }               if the working branch has diverged and GitHub
 *                                     refuses to merge — caller should fall back to the
 *                                     template_pr path.
 *   - { kind: "not_a_fork" }          if GitHub reports the repo is not a fork of the
 *                                     expected upstream. Caller should fall back.
 *
 * Note: the GitHub endpoint does not accept an upstream parameter — it uses the
 * fork's tracked parent. `expectedUpstreamFullName` is only used for a pre-flight
 * sanity check + logging so we don't silently merge from the wrong upstream when
 * a repo was rewired.
 */
export async function mergeForkUpstream(
  repoFullName: string,
  branch: string,
  expectedUpstreamFullName: string | null,
  scope?: Sentry.Scope,
  signal?: AbortSignal
): Promise<
  | { kind: "synced"; mergedSha: string; message: string }
  | { kind: "already_up_to_date"; mergedSha: string; message: string }
  | { kind: "dirty"; message: string }
  | { kind: "not_a_fork"; reason: string }
> {
  const checkAborted = (stage: string) => {
    if (signal?.aborted) {
      throw new Error(`mergeForkUpstream aborted (${stage}): ${String(signal.reason ?? "cancelled")}`);
    }
  };
  checkAborted("before start");
  scope?.setTag("github_operation", "merge_fork_upstream");
  scope?.setTag("repository", repoFullName);
  scope?.setTag("branch", branch);
  if (expectedUpstreamFullName) {
    scope?.setTag("expected_upstream", expectedUpstreamFullName);
  }

  // E2E stub seam — return a deterministic shape (default "synced") and record
  // the intent. PAWTOGRADER_GITHUB_STUB_MERGE_RESULT can flip the outcome so
  // tests can exercise the dirty / not_a_fork / already_up_to_date branches.
  if (isGithubStubEnabled()) {
    await recordE2eGithubCall("mergeForkUpstream", { repoFullName, branch, expectedUpstreamFullName }, scope);
    const override = Deno.env.get("PAWTOGRADER_GITHUB_STUB_MERGE_RESULT");
    const fakeSha = stubFakeSha("e2e-stub-merge-", repoFullName.split("/").slice(-1)[0] ?? repoFullName);
    switch (override) {
      case "already_up_to_date":
        return { kind: "already_up_to_date", mergedSha: fakeSha, message: "stub: up to date" };
      case "dirty":
        return { kind: "dirty", message: "stub: dirty (forced)" };
      case "not_a_fork":
        return { kind: "not_a_fork", reason: "stub: not_a_fork (forced)" };
      case "synced":
      case undefined:
      case "":
      default:
        return { kind: "synced", mergedSha: fakeSha, message: "stub: merged" };
    }
  }

  const [org, repo] = repoFullName.split("/");
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }

  checkAborted("before preflight");
  const reqOpts = signal ? { request: { signal } } : {};
  // Pre-flight: confirm GitHub still considers this a fork of the expected upstream.
  // If not, abort so the caller can fall back to the PR-based sync.
  const repoMeta = await octokit.request("GET /repos/{owner}/{repo}", { owner: org, repo, ...reqOpts });
  if (!repoMeta.data.fork) {
    return { kind: "not_a_fork", reason: `${repoFullName} is not a fork` };
  }
  const actualUpstream = repoMeta.data.parent?.full_name ?? null;
  if (expectedUpstreamFullName && actualUpstream && actualUpstream !== expectedUpstreamFullName) {
    return {
      kind: "not_a_fork",
      reason: `${repoFullName} parent is ${actualUpstream}, expected ${expectedUpstreamFullName}`
    };
  }

  // Forks inherit the source repo's default branch, which may not be "main".
  // Prefer the fork's actual default branch over the caller's assumption so a
  // non-"main" fork doesn't 404 here (which would skip the merge-upstream fast
  // path); fall back to the requested branch if GitHub doesn't report one.
  const targetBranch = repoMeta.data.default_branch || branch;
  scope?.setTag("merge_target_branch", targetBranch);

  checkAborted("before merge-upstream");
  try {
    const res = await octokit.request("POST /repos/{owner}/{repo}/merge-upstream", {
      owner: org,
      repo,
      branch: targetBranch,
      ...reqOpts
    });
    // The response doesn't include the resulting SHA directly. Fetch the branch
    // tip so callers can persist synced_repo_sha / synced_handout_sha.
    checkAborted("before branch tip lookup");
    const branchRes = await octokit.request("GET /repos/{owner}/{repo}/branches/{branch}", {
      owner: org,
      repo,
      branch: targetBranch,
      ...reqOpts
    });
    const tipSha = branchRes.data.commit.sha;
    const merge_type = (res.data as { merge_type?: string }).merge_type;
    if (merge_type === "none") {
      return { kind: "already_up_to_date", mergedSha: tipSha, message: res.data.message ?? "up to date" };
    }
    return { kind: "synced", mergedSha: tipSha, message: res.data.message ?? "merged" };
  } catch (e) {
    // GitHub returns 409 when the branch has diverged and a fast-forward / merge
    // can't happen without a conflict. Fall back to template_pr in that case.
    const err = e as { status?: number; message?: string };
    if (err.status === 409) {
      return { kind: "dirty", message: err.message ?? "merge-upstream returned 409 (diverged)" };
    }
    throw e;
  }
}

export async function triggerWorkflow(
  repo_full_name: string,
  sha: string,
  workflow_name: string,
  _scope?: Sentry.Scope,
  // The run's OIDC token carries this ref, so a preview tag binds the run
  // (and its reservation generation) to the deadline-regrade preview flow.
  tagRef: GradingTagRef = { kind: "submit" }
) {
  const scope = _scope?.clone();
  scope?.setTag("github_operation", "trigger_workflow");
  scope?.setTag("repository", repo_full_name);
  scope?.setTag("sha", sha);
  scope?.setTag("workflow_name", workflow_name);

  const [org, repo] = repo_full_name.split("/");
  const octokit = await getOctoKit(org, scope).catch((err) => {
    throw markPreDispatchError(err);
  });
  if (!octokit) {
    throw markPreDispatchError(new Error("No octokit found for organization " + org));
  }
  await dispatchGradingWorkflow(octokit, org, repo, sha, workflow_name, tagRef);
  console.log("Workflow triggered on ", repo_full_name);
  return "Workflow triggered";
}

/**
 * Tag `sha` for grading and dispatch `workflow_name` on that tag. An error thrown before the
 * dispatch request was sent is marked with markPreDispatchError. Exported for tests, which pass
 * an Octokit with a mocked transport and their own limiter.
 */
export async function dispatchGradingWorkflow(
  octokit: Octokit,
  org: string,
  repo: string,
  sha: string,
  workflow_name: string,
  tagRef: GradingTagRef,
  getLimiter: (org: string) => Bottleneck = getCreateContentLimiter
): Promise<void> {
  const ref = gradingTagForSha(sha, tagRef);
  // A preview's three POSTs (tag, ref, dispatch) are content-creating requests, in the same
  // per-org secondary rate-limit bucket as repo creation and invitations. "Stage all" sends one
  // preview per candidate, so previews wait their turn in that bucket's limiter.
  let limiter: Bottleneck | null = null;
  try {
    limiter = tagRef.kind === "preview" ? getLimiter(org) : null;
  } catch (err) {
    // Nothing has been sent yet: the reservation can be released.
    throw markPreDispatchError(err);
  }
  const createContent = <T>(request: () => Promise<T>): Promise<T> => (limiter ? limiter.schedule(request) : request());
  //Create a tag for this sha to use to trigger the workflow
  try {
    // console.log("created ref", res.data);
    await createContent(() =>
      octokit.request("POST /repos/{owner}/{repo}/git/tags", {
        owner: org,
        repo,
        tag: ref,
        message: "pawtograder submission",
        object: sha,
        type: "commit",
        tagger: {
          name: "pawtograder",
          email: "khoury-pawtograder-app@ccs.neu.edu",
          date: new Date().toISOString()
        }
      })
    );
    await createContent(() =>
      octokit.request("POST /repos/{owner}/{repo}/git/refs", {
        owner: org,
        repo,
        ref: `refs/tags/${ref}`,
        sha
      })
    );
  } catch (err) {
    //If the ref already exists, don't worry about it
    if (err instanceof RequestError && err.message.includes("Reference already exists")) {
      console.log("Reference already exists, skipping");
    } else {
      throw markPreDispatchError(err);
    }
  }
  console.log(`triggering workflow ${workflow_name} on ${org}/${repo} at ${ref}`);
  let dispatchSent = false;
  try {
    await createContent(() => {
      dispatchSent = true;
      return octokit.request("POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches", {
        owner: org,
        repo,
        workflow_id: workflow_name,
        ref,
        // A preview dispatch is never resent automatically (@octokit/plugin-retry retries a 5xx
        // up to 3 times by default). GitHub may have accepted a dispatch whose response was lost,
        // and a second dispatch would start a second run of the same preview generation. Other
        // dispatches keep the default retries.
        ...(tagRef.kind === "preview" ? { request: { retries: 0 } } : {})
      });
    });
  } catch (err) {
    // A limiter failure (queue timeout, Redis error) means the dispatch was never sent.
    throw dispatchSent ? err : markPreDispatchError(err);
  }
}

export type CheckRunUpdateProps = Endpoints["PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}"]["parameters"];
export async function updateCheckRun(props: CheckRunUpdateProps, scope?: Sentry.Scope) {
  scope?.setTag("github_operation", "update_check_run");
  scope?.setTag("org", props.owner);
  scope?.setTag("repo", props.repo);
  scope?.setTag("check_run_id", props.check_run_id.toString());

  const octokit = await getOctoKit(props.owner, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + props.owner);
  }
  await octokit.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", props);
}

export async function createCheckRun(repo_full_name: string, sha: string, details_url: string, scope?: Sentry.Scope) {
  scope?.setTag("github_operation", "create_check_run");
  scope?.setTag("repository", repo_full_name);
  scope?.setTag("sha", sha);

  const [org, repo] = repo_full_name.split("/");
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }

  const res = await octokit.request("POST /repos/{owner}/{repo}/check-runs", {
    owner: org,
    repo,
    name: "pawtograder",
    head_sha: sha,
    details_url,
    status: "queued",
    output: {
      title: "Submission Status",
      summary: "Submission not created",
      text: "Code was received by GitHub, but has not been automatically submitted to Pawtograder."
    }
  });
  return res.data;
}
export async function getRepo(org: string, repo: string, scope?: Sentry.Scope) {
  const octokit = await getOctoKit(org, scope);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  const repoData = await octokit.request("GET /repos/{owner}/{repo}", {
    owner: org,
    repo
  });
  return repoData.data;
}
export async function isUserInOrg(github_username: string, org: string) {
  const octokit = await getOctoKit(org);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }

  try {
    // Check if the user is a member of the organization
    await octokit.request("GET /orgs/{org}/members/{username}", {
      org: org,
      username: github_username
    });
    return true; // User is a member
  } catch (error: any) {
    // If the request fails with 404, the user is not a member or membership is private
    // If it fails with 302, the membership is private (only visible to org members)
    if (error.status === 404) {
      return false; // User is not a member
    } else if (error.status === 302) {
      // Membership is private, but user exists in org
      return true;
    }
    // For other errors, re-throw
    throw error;
  }
}

/**
 * The account's membership in `org` as GitHub reports it now, or null when GitHub has none (404).
 * Unlike {@link isUserInOrg}, this returns the membership `state` (active or pending) and the
 * account id, so a caller can tell a pending invitation from a membership, and tell when a reused
 * login belongs to a different account. Other errors throw.
 */
export async function getOrgMembershipIfExists(
  org: string,
  github_username: string
): Promise<{ state?: string | null; user?: { id?: number | null } | null } | null> {
  const octokit = await getOctoKit(org);
  if (!octokit) {
    throw new Error("No octokit found for organization " + org);
  }
  try {
    const { data } = await octokit.request("GET /orgs/{org}/memberships/{username}", {
      org,
      username: github_username
    });
    return { state: data.state, user: data.user ? { id: Number(data.user.id) } : null };
  } catch (error: unknown) {
    if ((error as { status?: number })?.status === 404) return null;
    throw error;
  }
}

export async function enqueueSyncRepoPermissions({
  class_id,
  course_slug,
  org,
  repo,
  githubUsernames,
  debug_id
}: {
  class_id: number;
  course_slug: string;
  org: string;
  repo: string;
  githubUsernames: string[];
  debug_id?: string;
}) {
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  const { data, error } = await adminSupabase.rpc("enqueue_github_sync_repo_permissions", {
    p_class_id: class_id,
    p_org: org,
    p_repo: repo,
    p_course_slug: course_slug,
    p_github_usernames: githubUsernames,
    p_debug_id: debug_id
  });
  if (error) {
    Sentry.captureException(error);
    throw new Error("Failed to enqueue sync repo permissions");
  }
  return data;
}
export async function enqueueGithubArchiveRepo(class_id: number, org: string, repo: string, debug_id?: string) {
  const adminSupabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );
  const { data, error } = await adminSupabase.rpc("enqueue_github_archive_repo", {
    p_class_id: class_id,
    p_org: org,
    p_repo: repo,
    p_debug_id: debug_id
  });
  if (error) {
    Sentry.captureException(error);
    throw new Error("Failed to enqueue github archive repo");
  }
  return data;
}
