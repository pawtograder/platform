/**
 * One `repository_seed` message, from the job row to the final ack.
 *
 * `seedRepo.ts` decides what to push. This module gives it what it needs from Postgres, GitHub and
 * Forgejo, holds the target repository's lease around it, and records the outcome. The rules
 * for ending a message (docs/adr/git-worker-forgejo-and-repo-seeding.md §2.6):
 *
 * - The job reached a state that needs no more git work: ack.
 * - Someone else holds the target, or its GitHub organization's circuit is open: requeue, without
 *   spending a retry.
 * - A failure that may pass: requeue with backoff, up to MAX_SEED_RETRIES times.
 * - A failure that won't pass, or no retries left: dead-letter, which also fails the job.
 *
 * A finished `seed_main` job whose instructor asked for a submission is then graded (`gradingDispatch.ts`), after the
 * lease is released, because grading takes no part in the repository's git work. A message for a job that had already
 * finished does only that, and only when no run was ever reserved: a message that is delivered again must not start a
 * second one. When Postgres doesn't take a run's outcome, the message goes back with the outcome in it, and from then on
 * does nothing but record it.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import {
  confirmRepoReaders,
  forgejoTransportUrl,
  forgejoWorkerConfig,
  getForgejoWorkerAuth,
  pawtograderForgejoLogins,
  repoSizeAndArchived
} from "../ForgejoWrapper.ts";
import type { GitHubAsyncEnvelope } from "../GitHubAsyncTypes.ts";
import {
  dispatchSeedJobGrading,
  parseSeedDispatchRecord,
  recordSeedDispatchOutcome,
  type SeedDispatchRecord
} from "../gradingDispatch.ts";
import * as github from "../GitHubWrapper.ts";
import {
  acquireRepositoryLease,
  type LeaseGuard,
  leaseRetryDelaySeconds,
  leaseSafetyMarginMs,
  octokitUnderLease,
  releaseRepositoryLease,
  RepositoryLeaseLostError
} from "../repositoryGitLease.ts";
import type { RepoReader } from "../repoReaders.ts";
import type { Database } from "../SupabaseTypes.d.ts";
import { GitRepoArchivedError, GitSyncTerminalError } from "./errors.ts";
import { forgejoRemote, type GitLogger, type RemoteConfig } from "./runGit.ts";
import {
  isFatalSeedError,
  type SeedJob,
  type SeedOutcome,
  type SeedPullRequest,
  SeedRecipientsChangedError,
  seedRepo,
  type SeedRepoContext,
  type SeedRepoDeps,
  type SeedRepoInput,
  type SeedRole
} from "./seedRepo.ts";
import { type GitSyncOctokit, SYNC_TOKEN_PERMISSIONS, TEMPLATE_TOKEN_PERMISSIONS } from "./syncEntry.ts";

export const REPOSITORY_SEED_QUEUE = "repository_seed";
export const MAX_SEED_RETRIES = 5;
const CIRCUIT_OPEN_DELAY_SECONDS = 180;

type Admin = SupabaseClient<Database>;
type JobRow = Database["public"]["Tables"]["repository_seed_jobs"]["Row"];

/** Statuses in which a message still has work to do. A `pr_opened` job is checked against its pull request. */
const RUNNABLE = ["pending", "running", "pr_opened"];

export interface SeedLease {
  repositoryId: number;
  ownerToken: string;
  /** No later than when the lease lapses, on this process's clock. The worker's heartbeat moves it. */
  expiresAt: number;
}

export interface SeedMessage {
  msg_id: number;
  read_ct: number;
  enqueued_at: string;
  message: GitHubAsyncEnvelope & { original_enqueued_at?: string; dispatch_outcome?: SeedDispatchRecord };
}

export interface SeedRuntime {
  jobsDir: string;
  /** Tests pass `test_file` remotes. Unset, each job's provider decides. */
  remote?: RemoteConfig;
  maxRepoKib: number;
  gitLog?: GitLogger;
  onDiskFull?: () => Promise<void>;
  leaseTtlSeconds: number;
  /** A message read more often than this is dead-lettered without running. */
  maxReadCount: number;
}

/** The provider edges of a job. `defaultSeedProvider` is production's. */
export type SeedProvider = Pick<
  SeedRepoDeps,
  "credentialsFor" | "confirmCollaborators" | "findPullRequests" | "getPullRequest" | "openPullRequest"
> & { remote?: RemoteConfig };

/** The provider calls behind `defaultSeedProvider`, for tests. */
export interface SeedProviderEdges {
  github?: Partial<
    Pick<
      typeof github,
      | "verifyApprovedAccounts"
      | "syncRepoPermissions"
      | "confirmRepoReaders"
      | "getScopedInstallationToken"
      | "octokitForInstallationToken"
    >
  >;
  /** Answers the Forgejo API. */
  forgejoFetch?: typeof fetch;
}

export interface LoadedSeedJob {
  row: JobRow;
  input: SeedRepoInput;
  targetRepositoryId: number;
  courseSlug: string | null;
  /** The handout the target was waiting for when the job was loaded. */
  desiredHandoutSha: string | null;
}

export interface SeedMessageContext {
  /** Refuses every request once the worker has given the job up. */
  client: Admin;
  /** Never refuses. Used only to release the lease, which checks the owner token. */
  admin: Admin;
  runtime: SeedRuntime;
  signal: AbortSignal;
  scope: Sentry.Scope;
  /** Hands the lease to the worker's heartbeat, and takes it back (null) before it is released. */
  onLease: (lease: SeedLease | null) => void;
  /** Called before the message leaves the queue, so that no renewal mistakes that for a lost claim. */
  beforeSettle: () => void;
  log: (event: { msg: string } & Record<string, unknown>) => void;
  testOnly?: {
    provider?: (job: LoadedSeedJob) => SeedProvider;
    edges?: SeedProviderEdges;
    run?: typeof seedRepo;
    seed?: SeedRepoContext["testOnly"];
    dispatchGrading?: typeof dispatchSeedJobGrading;
  };
}

/** The job's `outcome` label for `/metrics`. */
export async function runSeedMessage(msg: SeedMessage, ctx: SeedMessageContext): Promise<string> {
  const { client, scope } = ctx;
  const envelope = msg.message;
  // At the top level, where seed_worker_dead_letter looks for the job to fail.
  const seedJobId: unknown = envelope?.seed_job_id;
  if (envelope?.method !== "seed_repo_from_source" || !Number.isSafeInteger(seedJobId) || (seedJobId as number) < 1) {
    return await deadLetter(msg, ctx, "This message is not a repository seed job");
  }
  const jobId = seedJobId as number;
  scope.setTag("seed_job_id", String(jobId));
  if (envelope.dispatch_outcome !== undefined) return await recordKeptOutcome(msg, ctx, jobId);

  let row: JobRow | null = null;
  try {
    row = await readJob(client, jobId);
    if (row === null) return await ack(msg, ctx, "job_deleted");
    if (!RUNNABLE.includes(row.status)) {
      // Finished on an earlier delivery that died before its ack.
      if (row.status === "completed") await queueHandoutSync(client, row);
      if (wantsGrading(row, row.status) && row.submission_dispatch_status === "not_requested") {
        if (msg.read_ct > ctx.runtime.maxReadCount) {
          return await giveUp(msg, ctx, row, `Read ${msg.read_ct} times without starting the grading`);
        }
        if (row.target_repository_id !== null && (await circuitIsOpen(client, row, row.target_repository_id))) {
          return await requeue(msg, ctx, CIRCUIT_OPEN_DELAY_SECONDS, envelope.retry_count ?? 0, "circuit_open");
        }
        const unrecorded = await startGrading(ctx, row);
        if (unrecorded) return await keepOutcome(msg, ctx, unrecorded, 0);
      }
      return await ack(msg, ctx, row.status);
    }
    if (msg.read_ct > ctx.runtime.maxReadCount) {
      return await giveUp(msg, ctx, row, `Read ${msg.read_ct} times without finishing`);
    }
    // The approved commit. Taking the source's head instead could hand over work nobody approved.
    if (!row.source_sha) return await giveUp(msg, ctx, row, `Seed job ${jobId} names no source commit`);
    if (row.target_repository_id === null) throw new Error(`Seed job ${jobId} has no target repository yet`);
    if (await circuitIsOpen(client, row, row.target_repository_id)) {
      return await requeue(msg, ctx, CIRCUIT_OPEN_DELAY_SECONDS, envelope.retry_count ?? 0, "circuit_open");
    }
    return await runWithLease(msg, ctx, jobId, row.target_repository_id, (status) => {
      if (row) row = { ...row, status };
    });
  } catch (e) {
    const why = describe(e);
    ctx.log({ msg: "seed failed", msg_id: msg.msg_id, seed_job_id: jobId, error: why });
    if (ctx.signal.aborted) scope.setTag("seed_aborted", "true");
    // The dispatch was made, and putting its outcome back failed. That is all that is left to do, so neither a retry of
    // the job nor its end applies.
    const kept = parseSeedDispatchRecord(msg.message.dispatch_outcome);
    if (kept) return await keepOutcome(msg, ctx, kept, 0);
    const retries = envelope.retry_count ?? 0;
    // An archived target refuses every write for good, whether git or REST met the 403 (#1566).
    if (isFatalSeedError(e) || github.isGitHubArchivedRepoError(e) || retries >= MAX_SEED_RETRIES) {
      Sentry.captureException(e, scope);
      return await giveUp(msg, ctx, row, why);
    }
    // Back to `pending`, so that a roster change during the wait can still cancel the job.
    await client
      .from("repository_seed_jobs")
      .update({ status: "pending", error: why, updated_at: new Date().toISOString() })
      .eq("id", jobId)
      .eq("status", "running");
    return await requeue(msg, ctx, retryDelaySeconds(retries), retries + 1, "retry");
  }
}

/** An import never replaces the target's work, and a pull request that waits to be merged hasn't yet. */
function wantsGrading(row: JobRow, status: string): boolean {
  return row.mode === "seed_main" && row.trigger_submission && ["completed", "skipped_unchanged"].includes(status);
}

/**
 * Throws only when nothing was started, so that the message can be tried again. Returns the outcome when it couldn't be
 * recorded.
 */
async function startGrading(ctx: SeedMessageContext, row: JobRow): Promise<SeedDispatchRecord | undefined> {
  const { unrecorded } = await (ctx.testOnly?.dispatchGrading ?? dispatchSeedJobGrading)(ctx.client, row, {
    scope: ctx.scope,
    signal: ctx.signal,
    // An aborted dispatch is recorded too, and the write names its generation.
    outcomeClient: ctx.admin,
    log: ctx.log
  });
  return unrecorded;
}

const retryDelaySeconds = (retries: number) => Math.min(900, 30 * 2 ** retries) + Math.floor(Math.random() * 15);

/**
 * Puts the message back with nothing left to do but record `outcome`. The outcome goes into `msg` itself first: if this
 * throws, whoever puts the message back instead must not lose it.
 */
async function keepOutcome(msg: SeedMessage, ctx: SeedMessageContext, outcome: SeedDispatchRecord, retries: number) {
  msg.message = { ...msg.message, dispatch_outcome: outcome };
  return await requeue(msg, ctx, retryDelaySeconds(retries), retries, "outcome_unrecorded");
}

/** Never dispatches. If the outcome can't be recorded in the end, `seed_repair_sweep` gives the run up. */
async function recordKeptOutcome(msg: SeedMessage, ctx: SeedMessageContext, jobId: number): Promise<string> {
  const record = parseSeedDispatchRecord(msg.message.dispatch_outcome);
  if (record?.seed_job_id !== jobId) return await deadLetter(msg, ctx, "This message's dispatch outcome is malformed");
  const result = await recordSeedDispatchOutcome(ctx.client, record, ctx);
  if (result !== "unrecorded") return await ack(msg, ctx, "outcome_recorded");
  const retries = msg.message.retry_count ?? 0;
  if (retries >= MAX_SEED_RETRIES) return await deadLetter(msg, ctx, "The grading outcome could not be recorded");
  return await keepOutcome(msg, ctx, record, retries + 1);
}

/**
 * The organization whose GitHub circuit breaker covers a seed. None for Forgejo: a GitHub outage must not stop it,
 * and a Forgejo org can have the same name as a GitHub one.
 */
export function seedCircuitOrg(gitProvider: string, repository: string): string | undefined {
  return gitProvider === "github" ? repository.split("/")[0] : undefined;
}

/** Whether staff or repeated errors have paused GitHub work for the target's organization. */
async function circuitIsOpen(client: Admin, row: JobRow, targetRepositoryId: number): Promise<boolean> {
  if (row.git_provider !== "github") return false;
  const { data: target, error } = await client
    .from("repositories")
    .select("repository")
    .eq("id", targetRepositoryId)
    .maybeSingle();
  if (error) throw error;
  const org = target && seedCircuitOrg(row.git_provider, target.repository);
  return org ? await githubCircuitIsOpen(client, org) : false;
}

export async function githubCircuitIsOpen(client: Admin, org: string): Promise<boolean> {
  // function-grants: service-role
  const { data, error: circuitError } = await client.rpc("get_github_circuit", { p_scope: "org", p_key: org });
  // As in github-async-worker: a breaker that can't be read doesn't stop the work.
  if (circuitError || !Array.isArray(data)) return false;
  const circuit = data[0] as { state?: string; open_until?: string | null } | undefined;
  return circuit?.state === "open" && (!circuit.open_until || new Date(circuit.open_until) > new Date());
}

async function runWithLease(
  msg: SeedMessage,
  ctx: SeedMessageContext,
  jobId: number,
  repositoryId: number,
  onStatusRecorded: (status: JobRow["status"]) => void
) {
  const { client, admin, runtime } = ctx;
  const ownerToken = crypto.randomUUID();
  const expiresAt = Date.now() + runtime.leaseTtlSeconds * 1000;
  const acquired = await acquireRepositoryLease(client, repositoryId, ownerToken, "seed_repo_from_source", {
    ttlSeconds: runtime.leaseTtlSeconds,
    seedJobId: jobId
  });
  if (!acquired) {
    // Refused either because another job holds the repository or because this job has just ended:
    // taking the lease also cancels a job whose recipients changed.
    const now = await readJob(client, jobId);
    if (now === null || !RUNNABLE.includes(now.status)) return await ack(msg, ctx, now?.status ?? "job_deleted");
    return await requeue(msg, ctx, leaseRetryDelaySeconds(), msg.message.retry_count ?? 0, "lease_busy");
  }

  let outcome: SeedOutcome;
  let loaded: LoadedSeedJob;
  try {
    const lease: SeedLease = { repositoryId, ownerToken, expiresAt };
    ctx.onLease(lease);
    // Read again under the lease, which is what makes the plan and the handout columns stable.
    const row = await readJob(client, jobId);
    if (row === null) return await ack(msg, ctx, "job_deleted");
    const { error } = await client
      .from("repository_seed_jobs")
      // A job with an open pull request keeps that status: it is what the pull request's webhook looks for.
      .update({
        ...(row.status === "pr_opened" ? {} : { status: "running" }),
        attempts: row.attempts + 1,
        updated_at: new Date().toISOString()
      })
      .eq("id", jobId)
      .in("status", RUNNABLE);
    if (error) throw error;
    loaded = await loadSeedJob(client, row, repositoryId);
    outcome = await seed(ctx, loaded, lease);
    // Dead-lettering fails the job and moves the message in one transaction. Failing it here first would leave a
    // failed job whose message still waits, if this process died in between.
    if (!needsOperator(outcome)) {
      await recordOutcome(client, row, outcome);
      onStatusRecorded(outcome.status);
    }
  } finally {
    ctx.onLease(null);
    await releaseRepositoryLease(admin, repositoryId, ownerToken);
  }

  ctx.log({
    msg: "seed finished",
    msg_id: msg.msg_id,
    seed_job_id: jobId,
    status: outcome.status,
    error: outcome.error
  });
  if (outcome.needsHandoutSync) await queueHandoutSync(client, loaded.row);
  if (needsOperator(outcome)) {
    return await deadLetter(msg, ctx, outcome.error ?? "The seed failed");
  }
  // The job is finished in Postgres by now. If this throws, the message comes back and only starts the grading.
  if (wantsGrading(loaded.row, outcome.status)) {
    const unrecorded = await startGrading(ctx, loaded.row);
    if (unrecorded) return await keepOutcome(msg, ctx, unrecorded, 0);
  }
  return await ack(msg, ctx, outcome.status);
}

/** A closed pull request is a person's decision. Any other failure needs an operator, so its message is kept. */
const needsOperator = (outcome: SeedOutcome) => outcome.status === "failed" && !outcome.pullRequest;

/** The job's hold on its target. The worker's heartbeat renews the lease and aborts the signal when it can't. */
export function seedLeaseGuard(lease: SeedLease, signal: AbortSignal, ttlSeconds: number): LeaseGuard {
  return {
    signal,
    assertHeld: () => {
      if (signal.aborted || Date.now() >= lease.expiresAt - leaseSafetyMarginMs(ttlSeconds)) {
        throw new RepositoryLeaseLostError(lease.repositoryId);
      }
    }
  };
}

async function seed(ctx: SeedMessageContext, loaded: LoadedSeedJob, held: SeedLease): Promise<SeedOutcome> {
  const { client, runtime, signal, scope, testOnly } = ctx;
  const { row, input, targetRepositoryId, desiredHandoutSha: expectedDesired } = loaded;
  const lease = seedLeaseGuard(held, signal, runtime.leaseTtlSeconds);
  const provider =
    testOnly?.provider?.(loaded) ?? defaultSeedProvider(loaded, client, runtime, scope, lease, testOnly?.edges);
  return await (testOnly?.run ?? seedRepo)(
    input,
    {
      ...provider,
      confirmRecipients: () => assertRecipientsUnchanged(client, row),
      persistPlan: async ({ expected_target_sha, ...plan }) => {
        const { data, error } = await client
          .from("repository_seed_jobs")
          .update({
            ...plan,
            // What the instructor approved is never replaced.
            ...(row.expected_target_sha === null ? { expected_target_sha } : {}),
            updated_at: new Date().toISOString()
          })
          .eq("id", row.id)
          .is("planned_result_sha", null)
          .in("status", RUNNABLE)
          .select("id");
        if (error) throw error;
        return (data ?? []).length === 1;
      },
      updateMetadata: async ({ syncedRepoSha, handoutSha, desiredHandoutSha }) => {
        // function-grants: service-role
        const { data, error } = await client.rpc("update_repository_metadata_with_lease", {
          p_repository_id: targetRepositoryId,
          p_owner_token: held.ownerToken,
          p_synced_repo_sha: syncedRepoSha,
          p_clear_sync_block: true,
          ...(handoutSha === null
            ? { p_clear_synced_handout_sha: true, p_clear_verified_handout_sha: true }
            : { p_synced_handout_sha: handoutSha, p_verified_handout_sha: handoutSha }),
          ...(desiredHandoutSha === null
            ? { p_clear_desired_handout_sha: true }
            : { p_desired_handout_sha: desiredHandoutSha }),
          // Neither clears nor replaces a newer handout that was queued since the job was loaded.
          p_check_expected_desired_handout_sha: true,
          p_expected_desired_handout_sha: expectedDesired
        });
        if (error) throw error;
        return data === true;
      }
    },
    {
      jobsDir: runtime.jobsDir,
      remote: runtime.remote ?? provider.remote,
      signal,
      assertHeld: lease.assertHeld,
      gitLog: runtime.gitLog,
      onDiskFull: runtime.onDiskFull,
      log: ctx.log,
      testOnly: testOnly?.seed
    }
  );
}

async function recordOutcome(client: Admin, row: JobRow, outcome: SeedOutcome): Promise<void> {
  const now = new Date().toISOString();
  const pr = outcome.pullRequest;
  const needsPostSeedHandoutSync =
    outcome.status === "completed" &&
    outcome.needsHandoutSync &&
    row.git_provider === "github" &&
    row.mode === "seed_main";
  const { error } = await client
    .from("repository_seed_jobs")
    .update({
      status: outcome.status,
      error: outcome.error ?? null,
      updated_at: now,
      ...(outcome.status === "pr_opened" ? {} : { completed_at: now }),
      ...(needsPostSeedHandoutSync ? { post_seed_handout_sync_pending: true } : {}),
      ...(outcome.resultSha ? { result_sha: outcome.resultSha } : {}),
      ...(outcome.plannedTreeSha ? { planned_tree_sha: outcome.plannedTreeSha } : {}),
      ...(outcome.targetBranch ? { target_branch: outcome.targetBranch } : {}),
      ...(outcome.seedOrderedAt ? { seed_ordered_at: outcome.seedOrderedAt } : {}),
      ...(pr ? { pr_number: pr.number, pr_url: pr.url } : {}),
      ...(outcome.prClosedWithoutMerge
        ? { pr_closed_without_merge: true }
        : outcome.status === "completed" || outcome.status === "pr_opened" || outcome.status === "pr_merged_modified"
          ? { pr_closed_without_merge: false }
          : {}),
      // One that was reopened after a retry is the job's again. The list is of those that don't count any more.
      ...(pr && row.pr_closed_numbers.includes(pr.number)
        ? { pr_closed_numbers: row.pr_closed_numbers.filter((number) => number !== pr.number) }
        : {})
    })
    .eq("id", row.id)
    .in("status", RUNNABLE);
  if (error) throw error;
}

async function readJob(client: Admin, jobId: number): Promise<JobRow | null> {
  const { data, error } = await client.from("repository_seed_jobs").select("*").eq("id", jobId).maybeSingle();
  if (error) throw error;
  return data;
}

/** Does nothing on Forgejo, for an import, or when the target already wants a handout. */
async function queueHandoutSync(client: Admin, row: JobRow): Promise<void> {
  if (row.git_provider !== "github" || row.mode !== "seed_main" || row.target_repository_id === null) return;
  // function-grants: service-role
  const { error } = await client.rpc("enqueue_post_seed_handout_sync", { p_repository_id: row.target_repository_id });
  if (error) throw error;
}

async function loadSeedJob(client: Admin, row: JobRow, targetRepositoryId: number): Promise<LoadedSeedJob> {
  const columns =
    "id, repository, profile_id, assignment_group_id, provisioning_base_sha, provisioning_handout_sha, verified_handout_sha, desired_handout_sha, synced_repo_sha";
  const { data: repos, error } = await client
    .from("repositories")
    .select(columns)
    .in("id", [row.source_repository_id, targetRepositoryId]);
  if (error) throw error;
  const source = repos?.find((r) => r.id === row.source_repository_id);
  const target = repos?.find((r) => r.id === targetRepositoryId);
  if (!source || !target) throw new Error(`The source or target repository of seed job ${row.id} was not found`);
  const { data: assignment, error: assignmentError } = await client
    .from("assignments")
    .select("template_repo, latest_template_sha, repo_mode, classes(slug)")
    .eq("id", row.assignment_id)
    .single();
  if (assignmentError) throw assignmentError;
  return {
    row,
    targetRepositoryId,
    desiredHandoutSha: target.desired_handout_sha,
    courseSlug: assignment.classes?.slug ?? null,
    input: {
      job: row as SeedJob,
      source: withProvenance(source),
      target: withProvenance(target),
      handoutRepository: assignment.template_repo || null,
      latestHandoutSha: assignment.latest_template_sha,
      forkMode: assignment.repo_mode === "template_with_student_forks",
      sourceName: row.mode === "import_branch" ? await sourceName(client, row, source) : ""
    }
  };
}

const withProvenance = (repo: {
  repository: string;
  provisioning_base_sha: string | null;
  provisioning_handout_sha: string | null;
  verified_handout_sha: string | null;
  synced_repo_sha: string | null;
}): SeedRepoInput["source"] => ({
  repository: repo.repository,
  provisioningBaseSha: repo.provisioning_base_sha,
  provisioningHandoutSha: repo.provisioning_handout_sha,
  verifiedHandoutSha: repo.verified_handout_sha,
  syncedRepoSha: repo.synced_repo_sha
});

/** `group-<name>` for a group's repository, otherwise the student's git login. */
async function sourceName(
  client: Admin,
  row: JobRow,
  source: { repository: string; profile_id: string | null; assignment_group_id: number | null }
): Promise<string> {
  const fallback = source.repository.split("/").pop()!;
  if (source.assignment_group_id !== null) {
    const { data, error } = await client
      .from("assignment_groups")
      .select("name")
      .eq("id", source.assignment_group_id)
      .maybeSingle();
    if (error) throw error;
    return `group-${data?.name ?? fallback}`;
  }
  if (source.profile_id === null) return fallback;
  const { data: role, error } = await client
    .from("user_roles")
    .select("user_id, users(github_username)")
    .eq("private_profile_id", source.profile_id)
    .maybeSingle();
  if (error) throw error;
  if (row.git_provider === "github") return role?.users?.github_username || fallback;
  if (!role) return fallback;
  const { data: account, error: accountError } = await client
    .from("git_accounts")
    .select("login")
    .eq("user_id", role.user_id)
    .eq("provider", "forgejo")
    .limit(1)
    .maybeSingle();
  if (accountError) throw accountError;
  return account?.login || fallback;
}

// ---------------------------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------------------------

export function defaultSeedProvider(
  loaded: LoadedSeedJob,
  client: Admin,
  runtime: SeedRuntime,
  scope: Sentry.Scope,
  lease: LeaseGuard,
  edges: SeedProviderEdges = {}
): SeedProvider {
  return loaded.row.git_provider === "github"
    ? githubProvider(loaded, client, runtime, scope, lease, { ...github, ...edges.github })
    : forgejoProvider(loaded, client, runtime, lease, edges.forgejoFetch);
}

/**
 * Throws `SeedRecipientsChangedError` unless the target's active, enabled students are exactly the approved ones:
 * nobody added, removed, disabled, enabled again, and no archived group. Postgres refuses such changes while a seed
 * holds the lease, but not ones that were already on their way when it was taken.
 */
async function assertRecipientsUnchanged(client: Admin, row: JobRow): Promise<void> {
  // function-grants: service-role
  const { data, error } = await client.rpc("_seed_target_recipient_ids", {
    p_assignment_id: row.assignment_id,
    // One of the two is null. The generated types don't say that they may be.
    p_group_id: row.target_group_id as number,
    p_profile_id: row.target_profile_id as string
  });
  if (error) throw error;
  if (!Array.isArray(data)) throw new Error("The seed's recipients could not be read");
  const sorted = (ids: string[]) => [...new Set(ids)].sort().join(",");
  const approved = sorted(row.approved_recipient_profile_ids);
  if (approved === "" || approved !== sorted(data)) throw new SeedRecipientsChangedError();
}

/**
 * Terminal. Checked before the fetch, because a seed with nothing to push never meets the host's refusal: it would end as
 * unchanged and be graded, or wait for an empty target to be filled.
 */
const archivedTarget = (fullName: string) =>
  new GitRepoArchivedError(`Repository ${fullName} was archived so is read-only.`);

const overSizeLimit = (repository: string, maxRepoKib: number) =>
  new GitSyncTerminalError(
    `${repository} is over the git worker's limit of ${Math.floor(maxRepoKib / 1024)} MiB`,
    "invalid_sync_input"
  );

function githubProvider(
  loaded: LoadedSeedJob,
  client: Admin,
  runtime: SeedRuntime,
  scope: Sentry.Scope,
  lease: LeaseGuard,
  api: Required<NonNullable<SeedProviderEdges["github"]>>
): SeedProvider {
  const { input, courseSlug } = loaded;
  const [owner, repo] = input.target.repository.split("/");
  const repositoryFor = (role: SeedRole) => (role === "handout" ? input.handoutRepository! : input[role].repository);
  let targetOctokit: Promise<GitSyncOctokit> | undefined;
  const mint = async (role: SeedRole) => {
    const fullName = repositoryFor(role);
    const [org, name] = fullName.split("/");
    // Only the target may be written to.
    const permissions = role === "target" ? SYNC_TOKEN_PERMISSIONS : TEMPLATE_TOKEN_PERMISSIONS;
    const { token } = await api.getScopedInstallationToken(org, [name], permissions, scope);
    const octokit = octokitUnderLease(api.octokitForInstallationToken(token, scope) as GitSyncOctokit, lease);
    const { data } = await octokit.request("GET /repos/{owner}/{repo}", { owner: org, repo: name });
    if (role === "target" && data.archived === true) throw archivedTarget(fullName);
    if ((data.size ?? 0) > runtime.maxRepoKib) throw overSizeLimit(fullName, runtime.maxRepoKib);
    return { token, octokit };
  };
  const target = () => (targetOctokit ??= mint("target").then((m) => m.octokit));

  return {
    credentialsFor: async (role) => {
      const { token, octokit } = await mint(role);
      if (role === "target") targetOctokit = Promise.resolve(octokit);
      return { token };
    },
    confirmCollaborators: async () => {
      if (courseSlug === null) throw new Error("The class has no slug, so its staff can't be told from its students");
      await assertRecipientsUnchanged(client, loaded.row);
      // Before the sync, which grants access by login: a grant to whoever took over a login would outlive the refusal.
      const approved = await approvedGithubReaders(client, loaded.row);
      const students = await api.verifyApprovedAccounts(owner, approved, scope, { lease });
      const { removalsSkipped } = await api.syncRepoPermissions(
        owner,
        repo,
        courseSlug,
        students.map((student) => student.login),
        scope,
        { freshStaffRoster: true, lease }
      );
      if (removalsSkipped) {
        throw new Error("The staff roster was unavailable, so collaborator removals were skipped");
      }
      const readers = { students, staff: await staffGithubReaders(client, loaded.row) };
      await api.confirmRepoReaders(owner, repo, courseSlug, readers, scope, { lease });
      await assertRecipientsUnchanged(client, loaded.row);
    },
    findPullRequests: async (head, base) => {
      const octokit = await target();
      const found: SeedPullRequest[] = [];
      for (let page = 1; ; page++) {
        const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
          owner,
          repo,
          state: "all",
          head: `${owner}:${head}`,
          base,
          per_page: 100,
          page
        });
        for (const pr of data) {
          // A fork in the same org can have a branch of the same name.
          if (pr.head.ref !== head || pr.head.repo?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
            continue;
          }
          found.push(seedPullRequest(pr));
        }
        if (data.length < 100) return found;
      }
    },
    getPullRequest: async (number) => {
      const octokit = await target();
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        owner,
        repo,
        pull_number: number
      });
      return seedPullRequest(data);
    },
    openPullRequest: async ({ head, base, title, body }) => {
      const octokit = await target();
      const { data } = await octokit.request("POST /repos/{owner}/{repo}/pulls", {
        owner,
        repo,
        head,
        base,
        title,
        body
      });
      return seedPullRequest(data);
    }
  };
}

const seedPullRequest = (pr: {
  number: number;
  html_url: string;
  state: string;
  base: { ref: string };
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { ref: string; repo: { full_name: string } | null };
}): SeedPullRequest => ({
  number: pr.number,
  url: pr.html_url,
  base: pr.base.ref,
  headRef: pr.head.ref,
  headRepoFullName: pr.head.repo?.full_name ?? null,
  state: pr.state === "open" ? "open" : "closed",
  merged: pr.merged_at !== null,
  mergeCommitSha: pr.merged_at !== null ? pr.merge_commit_sha : null
});

const githubReaders = (
  roles: { users: { github_username: string | null; github_user_id: string | null } | null }[]
): RepoReader[] =>
  roles.flatMap(({ users }) =>
    users?.github_username ? [{ login: users.github_username, accountId: users.github_user_id }] : []
  );

/**
 * One account for each approved recipient, in their order. Throws when any of them has none: a seed that left somebody
 * out would hand the work over to other people than the ones it was approved for.
 */
function accountForEveryRecipient(
  row: JobRow,
  accounts: ReadonlyMap<string, { login: string | null; accountId: string | null }>,
  provider: string
): RepoReader[] {
  const readers: RepoReader[] = [];
  const missing: string[] = [];
  for (const id of new Set(row.approved_recipient_profile_ids)) {
    const account = accounts.get(id);
    if (account?.login && account.accountId) readers.push({ login: account.login, accountId: account.accountId });
    else missing.push(id);
  }
  if (missing.length > 0 || readers.length === 0) {
    throw new github.UnconfirmedReadersError(
      `No confirmed ${provider} account, with its login and account id, is recorded for approved recipient ` +
        `${missing.sort().join(", ") || "(none)"}`
    );
  }
  return readers;
}

/** The approved students' accounts, by the same rules as `currentGroupRepoAccess`. */
async function approvedGithubReaders(client: Admin, row: JobRow): Promise<RepoReader[]> {
  const { data, error } = await client
    .from("user_roles")
    .select("private_profile_id, users(github_username, github_user_id)")
    .eq("class_id", row.class_id)
    .in("private_profile_id", row.approved_recipient_profile_ids)
    .eq("role", "student")
    .eq("disabled", false)
    .eq("github_org_confirmed", true);
  if (error) throw error;
  const accounts = new Map(
    (data ?? []).map(({ private_profile_id, users }) => [
      private_profile_id,
      { login: users?.github_username ?? null, accountId: users?.github_user_id ?? null }
    ])
  );
  return accountForEveryRecipient(row, accounts, "GitHub");
}

/** As in `forgejo_staff_teams`. */
const STAFF_ROLES = ["instructor", "grader", "admin"] as const;

/** The accounts of the class's staff. Whether they have access is up to GitHub's staff team. */
async function staffGithubReaders(client: Admin, row: JobRow): Promise<RepoReader[]> {
  const { data, error } = await client
    .from("user_roles")
    .select("users(github_username, github_user_id)")
    .eq("class_id", row.class_id)
    .in("role", [...STAFF_ROLES])
    .eq("disabled", false);
  if (error) throw error;
  return githubReaders(data ?? []);
}

function forgejoProvider(
  loaded: LoadedSeedJob,
  client: Admin,
  runtime: SeedRuntime,
  lease: LeaseGuard,
  fetchForgejo?: typeof fetch
): SeedProvider {
  const settings = forgejoWorkerConfig();
  if (settings === null) throw new Error("FORGEJO_URL is not set on the git worker");
  const config = { ...settings, lease, ...(fetchForgejo ? { fetch: fetchForgejo } : {}) };
  const { row, input } = loaded;
  const auth = getForgejoWorkerAuth();
  const unsupported = () => Promise.reject(new Error("Forgejo seeds don't use pull requests"));
  return {
    remote: forgejoRemote(forgejoTransportUrl(config)),
    credentialsFor: async (role) => {
      const repository = role === "handout" ? input.handoutRepository! : input[role].repository;
      // Before the fetch, which downloads the whole history.
      const { sizeKib, archived } = await repoSizeAndArchived(config, repository);
      if (role === "target" && archived) throw archivedTarget(repository);
      if (sizeKib > runtime.maxRepoKib) throw overSizeLimit(repository, runtime.maxRepoKib);
      return { credentials: auth };
    },
    confirmCollaborators: async () => {
      await assertRecipientsUnchanged(client, row);
      const approved = await approvedForgejoReaders(client, row, config.url);
      const org = input.target.repository.split("/")[0].toLowerCase();
      // function-grants: service-role
      const { data, error } = await client.rpc("forgejo_staff_teams", {
        p_instance_url: config.url,
        p_limit: 100,
        p_class_id: row.class_id
      });
      if (error) throw error;
      const teams = (data ?? []).filter((team) => team.org.toLowerCase() === org);
      await confirmRepoReaders(config, input.target.repository, approved, {
        teams: teams.map((team) => team.team),
        staff: await staffForgejoReaders(client, row, config.url),
        logins: [...pawtograderForgejoLogins(), auth.username]
      });
      await assertRecipientsUnchanged(client, row);
    },
    findPullRequests: unsupported,
    getPullRequest: unsupported,
    openPullRequest: unsupported
  };
}

/** The approved students' accounts on this Forgejo instance. */
async function approvedForgejoReaders(client: Admin, row: JobRow, instanceUrl: string): Promise<RepoReader[]> {
  const { data: roles, error } = await client
    .from("user_roles")
    .select("private_profile_id, user_id")
    .eq("class_id", row.class_id)
    .eq("role", "student")
    .eq("disabled", false)
    .in("private_profile_id", row.approved_recipient_profile_ids);
  if (error) throw error;
  const byUser = new Map((await forgejoAccounts(client, roles ?? [], instanceUrl)).map((a) => [a.userId, a]));
  const accounts = new Map(
    (roles ?? []).flatMap((role) => {
      const account = byUser.get(role.user_id);
      return account ? [[role.private_profile_id, account] as const] : [];
    })
  );
  return accountForEveryRecipient(row, accounts, "Forgejo");
}

/** The accounts of the class's staff on this Forgejo instance. */
async function staffForgejoReaders(client: Admin, row: JobRow, instanceUrl: string): Promise<RepoReader[]> {
  const { data: roles, error } = await client
    .from("user_roles")
    .select("user_id")
    .eq("class_id", row.class_id)
    .in("role", [...STAFF_ROLES])
    .eq("disabled", false);
  if (error) throw error;
  const accounts = await forgejoAccounts(client, roles ?? [], instanceUrl);
  return accounts.flatMap(({ login, accountId }) => (login ? [{ login, accountId }] : []));
}

async function forgejoAccounts(client: Admin, roles: { user_id: string }[], instanceUrl: string) {
  const { data, error } = await client
    .from("git_accounts")
    .select("user_id, login, remote_user_id")
    .eq("provider", "forgejo")
    .eq("instance_url", instanceUrl)
    .in(
      "user_id",
      roles.map((role) => role.user_id)
    );
  if (error) throw error;
  return (data ?? []).map(({ user_id, login, remote_user_id: id }) => ({
    userId: user_id,
    login,
    accountId: id === null ? null : String(id)
  }));
}

// ---------------------------------------------------------------------------------------------
// Ending a message
// ---------------------------------------------------------------------------------------------

const describe = (e: unknown): string =>
  (e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e)).slice(0, 2000);

async function queueCall(ctx: SeedMessageContext, call: PromiseLike<{ data: string | null; error: unknown }>) {
  const { data, error } = await call;
  if (error) throw error;
  return data === "not_owner" ? "_not_owner" : "";
}

async function ack(msg: SeedMessage, ctx: SeedMessageContext, outcome: string): Promise<string> {
  ctx.beforeSettle();
  const queue = ctx.client.schema("pgmq_public");
  return (
    outcome + (await queueCall(ctx, queue.rpc("seed_worker_ack", { p_msg_id: msg.msg_id, p_read_ct: msg.read_ct })))
  );
}

async function requeue(
  msg: SeedMessage,
  ctx: SeedMessageContext,
  delay: number,
  retryCount: number,
  outcome: string
): Promise<string> {
  ctx.beforeSettle();
  const queue = ctx.client.schema("pgmq_public");
  const message = {
    ...msg.message,
    retry_count: retryCount,
    original_enqueued_at: msg.message.original_enqueued_at ?? msg.enqueued_at
  };
  const call = queue.rpc("seed_worker_requeue", {
    p_msg_id: msg.msg_id,
    p_read_ct: msg.read_ct,
    p_message: message,
    p_delay: delay
  });
  return outcome + (await queueCall(ctx, call));
}

async function deadLetter(msg: SeedMessage, ctx: SeedMessageContext, error: string): Promise<string> {
  ctx.beforeSettle();
  const queue = ctx.client.schema("pgmq_public");
  const call = queue.rpc("seed_worker_dead_letter", {
    p_msg_id: msg.msg_id,
    p_read_ct: msg.read_ct,
    p_message: (msg.message ?? {}) as never,
    p_error: error
  });
  return "dead_lettered" + (await queueCall(ctx, call));
}

/** Dead-letters the message, except for a job whose pull request is still open: only this check of it failed. */
async function giveUp(msg: SeedMessage, ctx: SeedMessageContext, row: JobRow | null, error: string): Promise<string> {
  return row?.status === "pr_opened" ? await ack(msg, ctx, "pr_opened") : await deadLetter(msg, ctx, error);
}
