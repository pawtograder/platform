/**
 * `syncRepositoryToHandoutGit`: the git engine behind the `SyncResult` contract of
 * `syncRepositoryToHandout` (docs/operations/handout-sync-worker.md).
 *
 * The handler calls this instead of the REST function when the message came off the
 * `handout_sync` queue, and branches on the result exactly as it does today. Everything that
 * reaches the repository's content is git (`engine.ts`). What is left over REST is metadata: two
 * repo-size reads, the branch-safety and history compares, the pull request lookup, creation and merge, and the
 * App's bot account. Every one of those goes to the student repo with the student token, except
 * the template's size read, which uses the template token.
 *
 * Order of a job:
 *
 * 1. Validate the names and SHAs. Nothing has been asked of GitHub yet.
 * 2. Refuse a template that is any assignment's grader repo, in any class, or the class's solution
 *    template (§8.3), from the database.
 * 3. Mint two installation tokens (§8.2): first a template token from the template org's
 *    installation that can only read the template, then a student token for the student repo
 *    that can write. Read each repo's size with its own token (§8.4), the template's before the
 *    student token exists. An abbreviated `F` is resolved to its full id with the template token.
 * 4. Plan. Before pushing, return early if a PR on the branch was already merged at this commit,
 *    or if the default branch already holds the handout's content at every path the update touches. Otherwise
 *    push with a compare-and-swap (§5.8). When nothing survived, first reconcile a sync branch an
 *    earlier attempt left (§5.6). The job directory is gone before step 5.
 * 5. Find or open the pull request and merge it (§5.9). Only this step runs under the per-org
 *    limiters; the git work holds neither. The step 4 PR lookups are reads and run without them.
 *    A branch left behind by a "No commits between" refusal is deleted afterwards, with git under
 *    a lease, outside the limiters.
 *
 * Failures come back as `SyncResult`, never as a throw, as they do from the REST function:
 * `success: false` with `terminal_reason` for a `TerminalSyncError`, and without it for anything
 * a retry may fix.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Octokit } from "npm:octokit";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { isFirstParentAncestor } from "../firstParentLineage.ts";
import {
  getSyncLimiter,
  renderSyncPullRequestBody,
  resolveTemplateRepos,
  SyncBranchNotOursError,
  type SyncResult,
  syncPullRequestTitle,
  TerminalSyncError
} from "../GitHubSyncHelpers.ts";
import * as github from "../GitHubWrapper.ts";
import type { Database } from "../SupabaseTypes.d.ts";
import {
  describeForeignCommits,
  isSyncBranchSafeToReset,
  resolveAutoMerge,
  type SyncBranchCommit
} from "../syncConflictGuard.ts";
import {
  type CommitPlan,
  HandoutBaseUnfetchableError,
  HandoutRevisionUnfetchableError,
  planHandoutSync,
  type SyncAnalysis,
  type SyncJob,
  type SyncJobContext,
  withSyncJob
} from "./engine.ts";
import { type GitFailureKind, GitSyncError, GitSyncRetryableError, GitSyncTerminalError } from "./errors.ts";
import type { GitIdentity, GitLogger, RemoteConfig } from "./runGit.ts";
import { TemplateCache } from "./templateCache.ts";
import { syncBranchFor, validateBranchName, validateRepoFullName, validateSha } from "./validate.ts";

/** The queue whose messages take the git path. Every other queue takes the REST path. */
export const HANDOUT_SYNC_QUEUE = "handout_sync";

/** Which engine runs a `sync_repo_to_handout` message from `queueName`. */
export function handoutSyncEngineFor(queueName: string | undefined): "git" | "rest" {
  return queueName === HANDOUT_SYNC_QUEUE ? "git" : "rest";
}

/** `HANDOUT_SYNC_MAX_REPO_KIB` default: 2 GiB. */
export const DEFAULT_MAX_REPO_KIB = 2 * 1024 * 1024;

/**
 * `H` or `F` unfetchable becomes terminal once the envelope's `retry_count` reaches this (§7). The
 * handler dead-letters a generic failure at the same count, so a sync never gets a sixth attempt to
 * report the revision as missing.
 */
export const UNFETCHABLE_TERMINAL_RETRY_COUNT = 5;

/**
 * Exactly what a sync job's student token may do (§8.2). `workflows` is needed to push `grade.yml`.
 * Scoped to the student repo alone.
 */
export const SYNC_TOKEN_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  workflows: "write"
} as const satisfies github.InstallationTokenPermissions;

/** What a sync job's template token may do: read the template repo, and nothing else. */
export const TEMPLATE_TOKEN_PERMISSIONS = { contents: "read" } as const satisfies github.InstallationTokenPermissions;

export interface SyncRepositoryToHandoutGitParams {
  repositoryFullName: string;
  templateRepo: string;
  fromSha: string | null;
  toSha: string;
  /**
   * Whether the repository is known to hold all of `fromSha` (`syncStart`). Unless it is, delivering the changes since
   * `fromSha` doesn't show that the repository holds all of `toSha`, and only a comparison of the whole trees does.
   */
  fromVerifiedHandout?: boolean;
  syncedRepoSha: string | null;
  adminSupabase: SupabaseClient<Database>;
  autoMerge?: boolean;
  waitBeforeMerge?: number;
  scope?: Sentry.Scope;
  /** Accepted for signature parity and ignored: the engine always diffs two trees (§4, §5.3). */
  diffStrategy?: "descendant" | "rewritten";
  /** `repositories.id`, to find the assignment and class for the solution-repo check (§8.3). */
  repositoryId: number;
  /** The envelope's `retry_count`, which decides when an unfetchable revision is terminal (§7). */
  retryCount: number;
  /** Names the job's directory and its log lines. The pgmq message id. */
  jobId: string;
  /**
   * This delivery attempt's abort signal (§3.1): the deadline, a lost claim, or shutdown. The
   * handout-sync worker passes the signal of the `AbortController` it created for this one read,
   * so two attempts of the same `msg_id` never share or swap signals. Unset falls back to
   * `HandoutSyncGitRuntime.signalFor(jobId)`, then to no deadline.
   */
  signal?: AbortSignal;
}

/** `planRepositoryToHandoutGit`'s parameters: a sync's, less the fields only a push uses. */
export type PlanRepositoryToHandoutGitParams = Omit<
  SyncRepositoryToHandoutGitParams,
  "autoMerge" | "waitBeforeMerge" | "diffStrategy"
>;

/** Where jobs run. One per process, because the template cache's mutex must be process-wide. */
export interface HandoutSyncGitRuntime {
  jobsDir: string;
  templateCache: TemplateCache;
  /** Defaults to GitHub over https. Tests pass `file://` remotes. */
  remote?: RemoteConfig;
  maxMergeBytes?: number;
  maxRepoKib: number;
  /**
   * A fallback for the job's abort signal (§3.1), keyed by the `jobId` the handler passes in,
   * which is the pgmq msg_id as a string. Used only when the caller passed no `signal`. A msg_id
   * does not name one delivery attempt, so the handout-sync worker does not set this: it passes
   * each attempt's own signal in the params. Undefined means no deadline.
   */
  signalFor?: (jobId: string) => AbortSignal | undefined;
  /** Every git call's log entry. The worker counts them for `/metrics`; unset, runGit logs them. */
  gitLog?: GitLogger;
}

let configuredRuntime: HandoutSyncGitRuntime | undefined;
let configuredTestDeps: Partial<GitSyncDeps> | undefined;

/**
 * Sets the runtime the git path uses. The worker calls this once at startup; without it the
 * first job builds one from the environment (`HANDOUT_SYNC_WORK_DIR`, default `/work`).
 *
 * `testOnly.deps` replaces parts of `defaultGitSyncDeps()` for every later call that does not
 * pass its own deps, which is how a worker started by a test reaches stubbed GitHub REST through
 * `processEnvelope`. The worker's production entry point never passes it.
 */
export function configureHandoutSyncGit(
  runtime: HandoutSyncGitRuntime,
  opts: { testOnly?: { deps?: Partial<GitSyncDeps> } } = {}
): void {
  configuredRuntime = runtime;
  configuredTestDeps = opts.testOnly?.deps;
}

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    console.warn(`${name}=${JSON.stringify(raw)} is not a positive integer; using ${fallback}`);
    return fallback;
  }
  return n;
}

function runtimeFromEnv(): HandoutSyncGitRuntime {
  if (!configuredRuntime) {
    const root = Deno.env.get("HANDOUT_SYNC_WORK_DIR") || "/work";
    configuredRuntime = {
      jobsDir: `${root}/jobs`,
      templateCache: new TemplateCache(`${root}/templates`),
      maxMergeBytes: positiveIntFromEnv("HANDOUT_SYNC_MAX_MERGE_BYTES", 8 * 1024 * 1024),
      maxRepoKib: positiveIntFromEnv("HANDOUT_SYNC_MAX_REPO_KIB", DEFAULT_MAX_REPO_KIB)
    };
  }
  return configuredRuntime;
}

/** The part of an Octokit this module calls. Tests pass a stub with the same `request`. */
export type GitSyncOctokit = Pick<Octokit, "request">;

/** A Bottleneck, as far as this module uses one. */
export interface Schedulable {
  schedule<T>(fn: () => Promise<T>): Promise<T>;
}

/** What the git path solution-repo check compares the template against (§8.3). */
export interface SolutionRepos {
  /**
   * Every `autograder.grader_repo`, in any assignment of any class, equal to the template repo
   * ignoring case. Empty when the template is no assignment's grader.
   */
  graderRepos: string[];
  /** The class's resolved `solution_template_repo`. */
  solutionTemplateRepo: string | null;
}

/**
 * Everything this module reaches outside itself. Production uses `defaultGitSyncDeps`; tests
 * replace the REST and database edges and keep git real.
 */
export interface GitSyncDeps {
  runtime: () => HandoutSyncGitRuntime;
  getScopedToken: (
    org: string,
    repositories: readonly string[],
    permissions: github.InstallationTokenPermissions,
    scope?: Sentry.Scope
  ) => Promise<github.ScopedInstallationToken>;
  octokitForToken: (token: string, scope?: Sentry.Scope) => GitSyncOctokit;
  appSlug: (scope?: Sentry.Scope) => Promise<string | undefined>;
  loadSolutionRepos: (
    adminSupabase: SupabaseClient<Database>,
    repositoryId: number,
    templateRepo: string
  ) => Promise<SolutionRepos>;
  syncLimiter: (org: string) => Schedulable;
  contentLimiter: (org: string) => Schedulable;
  sleep: (ms: number) => Promise<void>;
  captureException: (error: unknown, scope?: Sentry.Scope) => void;
  /** Merged into the engine's job context. Tests set `log`, `gitLog` and `testOnly` here. */
  engineContext?: Partial<SyncJobContext>;
}

/** `value` as a LIKE pattern that matches only itself: `\`, `%` and `_` escaped with `\`. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * §8.3: the grader repos, in any assignment of any class, that are `templateRepo` ignoring case,
 * and the class's solution template for one repository. A template that is some other
 * assignment's grader (in this class or another) would push that assignment's solution and hidden
 * tests into the student's repo just the same, so the grader lookup is not scoped to this
 * repository's assignment.
 */
export async function loadSolutionRepos(
  adminSupabase: SupabaseClient<Database>,
  repositoryId: number,
  templateRepo: string
): Promise<SolutionRepos> {
  const { data: repo, error } = await adminSupabase
    .from("repositories")
    .select("class_id")
    .eq("id", repositoryId)
    .maybeSingle();
  if (error) throw error;
  // Retryable: the handler re-reads the row first on the next attempt and drops a job whose
  // repository has gone.
  if (!repo) throw new Error(`repository ${repositoryId} not found while checking the template against the grader`);
  // The template name is validated and its LIKE wildcards escaped, so this ILIKE is a
  // case-insensitive equality in the database. The exact comparison below still decides, so no
  // pattern character can turn into a false refusal.
  const { data: graders, error: graderError } = await adminSupabase
    .from("autograder")
    .select("grader_repo")
    .ilike("grader_repo", escapeLikePattern(templateRepo))
    .limit(5);
  if (graderError) throw graderError;
  const wanted = templateRepo.toLowerCase();
  const graderRepos = (graders ?? [])
    .map((row) => row.grader_repo)
    .filter((grader): grader is string => typeof grader === "string" && grader.toLowerCase() === wanted);
  const { solution } = await resolveTemplateRepos(adminSupabase, repo.class_id);
  return { graderRepos, solutionTemplateRepo: solution };
}

export function defaultGitSyncDeps(): GitSyncDeps {
  const deps: GitSyncDeps = {
    runtime: runtimeFromEnv,
    getScopedToken: github.getScopedInstallationToken,
    octokitForToken: github.octokitForInstallationToken,
    appSlug: github.getAppSlug,
    loadSolutionRepos,
    syncLimiter: getSyncLimiter,
    contentLimiter: github.getCreateContentLimiter,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    captureException: (error, scope) => {
      Sentry.captureException(error, scope);
    }
  };
  return configuredTestDeps ? { ...deps, ...configuredTestDeps } : deps;
}

// ---------------------------------------------------------------------------------------------
// The entry point
// ---------------------------------------------------------------------------------------------

/** What the git half of a job hands to the pull request half, after the job directory is gone. */
interface Pushed {
  kind: "pushed";
  plan: Pick<CommitPlan, "branch" | "commit" | "unresolved">;
  analysis: SyncAnalysis;
  /** Whether the commit, once it is in the default branch, brings the whole handout. */
  isWhole: boolean;
}

export async function syncRepositoryToHandoutGit(
  params: SyncRepositoryToHandoutGitParams,
  deps: GitSyncDeps = defaultGitSyncDeps()
): Promise<SyncResult> {
  const {
    repositoryFullName,
    templateRepo,
    fromSha,
    toSha,
    fromVerifiedHandout = false,
    syncedRepoSha,
    autoMerge = true,
    waitBeforeMerge = 2000,
    scope,
    retryCount,
    jobId
  } = params;
  // Named fields only: `params` carries `adminSupabase`, and logging the client prints the
  // service_role key into the logs (#1144). The token never enters `params` at all.
  console.log("syncRepositoryToHandoutGit", {
    repositoryFullName,
    templateRepo,
    fromSha,
    toSha,
    syncedRepoSha,
    autoMerge,
    retryCount,
    jobId
  });
  scope?.setTag("repository", repositoryFullName);
  scope?.setTag("template_repo", templateRepo);
  scope?.setTag("from_sha", fromSha);
  scope?.setTag("to_sha", toSha);
  scope?.setTag("synced_repo_sha", syncedRepoSha ?? "none");
  scope?.setTag("auto_merge", String(autoMerge));
  scope?.setTag("sync_operation", "sync_repository_to_handout");
  scope?.setTag("sync_engine", "git");

  try {
    const { repo, template, org, octokit, ctx, resolvedFromSha, defaultBranch, appSlug } = await prepareGitJob(
      params,
      SYNC_TOKEN_PERMISSIONS,
      deps,
      scope
    );
    // 4. The git work. No limiter is held here.
    const outcome = await withSyncJob(ctx, async (job): Promise<SyncResult | Pushed> => {
      const plan = await job.plan({
        templateRepo: template,
        fromSha: resolvedFromSha,
        toSha,
        syncedRepoSha,
        repoFullName: repo,
        defaultBranch
      });
      for (const [tag, value] of Object.entries(plan.analysis.tags)) scope?.setTag(tag, value);
      scope?.setTag("baseline_sha", plan.analysis.baselineSha);
      const { baselineSha, mainSha } = plan.analysis;
      /**
       * Whether the default branch at `head`, or before the merge `head`, was at the baseline itself. Asked of GitHub,
       * because the job fetches the branch at depth 1 and can't see its history. Only first parents count: a merge of a
       * sync's commit, this sync's or an earlier one's, brings the baseline along without its files.
       */
      const isBaselineIn = (head: string) => isFirstParentAncestor(octokit, repo, baselineSha, head, scope);
      /**
       * Whether the default branch at `head` holds all of `toSha`, now or once this sync's commit is merged. `treeish` is
       * its head, the baseline, or the tree built on the baseline. `isEveryChangeIn` is false when a change can be
       * missing from it.
       *
       * What the repository held of `fromSha` came with `syncedRepoSha`, so it counts only where the branch was at that
       * commit: another branch can have become the default one since. Otherwise only the whole trees are proof.
       * Even a whole tree is none when it is built on a baseline outside the default branch: a file it has from there
       * can be one that the default branch deleted, and the merge doesn't bring that back.
       */
      const isWhole = async (treeish: string, isEveryChangeIn: boolean, head = mainSha): Promise<boolean> => {
        const isFromSyncedCommit = plan.analysis.input.syncedRepoSha === baselineSha;
        if (fromVerifiedHandout && isEveryChangeIn && isFromSyncedCommit && (await isBaselineIn(head))) return true;
        if (!(await job.holdsWholeHandout(plan.analysis, treeish))) return false;
        return treeish === head || (await isBaselineIn(head));
      };
      /** `isWhole` once `merge` brought the sync's commit into the default branch, or by what the merge left there. */
      const isWholeAtMerge = async (
        treeish: string,
        isEveryChangeIn: boolean,
        merge: string | null
      ): Promise<boolean> =>
        merge !== null &&
        ((await isWhole(treeish, isEveryChangeIn, merge)) || (await job.commitHoldsWholeHandout(plan.analysis, merge)));
      if (plan.kind === "no_changes") {
        // Nothing to write, but the default branch needn't be the one that the last sync delivered to. The head goes with
        // the claim, so that the recorded commit is one of the branch that was verified.
        return (await isWhole(mainSha, true))
          ? { success: true, no_changes: true, repo_head_sha: mainSha, ...verifiedDelivery(toSha, true) }
          : { success: true, no_changes: true };
      }
      const areModesDelivered = plan.undeliveredModes.length === 0;
      if (plan.kind === "nothing_survived") {
        const unresolvedPaths = plan.unresolved.map((f) => f.path);
        // An earlier attempt at this revision may have pushed the sync branch, and opened or even
        // merged a PR from it, before the student's default branch moved on (§5.6, §6.1).
        const reconciled = await reconcileEarlierSyncBranch({
          job,
          octokit,
          repo,
          appSlug,
          analysis: plan.analysis,
          unresolvedPaths,
          // Nothing had to be written, so the baseline is as whole as the earlier attempt's merge.
          isWholeAtMerge: async (merge) =>
            unresolvedPaths.length === 0 && (await isWholeAtMerge(baselineSha, areModesDelivered, merge)),
          // A write, so under the same limiters as the PR calls of step 5. No git runs inside.
          closePullRequest: (prNumber) =>
            deps
              .syncLimiter(org)
              .schedule(() => deps.contentLimiter(org).schedule(() => closePullRequest(octokit, repo, prNumber))),
          scope
        });
        if (reconciled) return reconciled;
        return await blockedByStudentChanges(
          job,
          plan.analysis,
          unresolvedPaths,
          (treeish) => isWhole(treeish, areModesDelivered),
          scope
        );
      }
      scope?.setTag("sync_commit", plan.commit);

      // A crash-after-merge retry rebuilds the same commit. Report the merge before pushing:
      // pushing first would recreate a branch GitHub auto-deleted on merge (§5.9).
      const mergedOurs = await findMergedSyncPullRequest(octokit, plan.analysis, plan.branch, plan.commit, scope);
      if (mergedOurs) {
        // The tree built on the baseline is no proof of the merge by itself: the merge keeps what the branch had deleted.
        const isWholeMerge =
          plan.unresolved.length === 0 &&
          (await isWholeAtMerge(plan.tree, areModesDelivered, mergedOurs.merge_commit_sha));
        return mergedResult(
          mergedOurs,
          repo,
          plan.commit,
          defaultBranch,
          toSha,
          scope,
          plan.unresolved.map((f) => f.path),
          isWholeMerge
        );
      }

      // REST's `isRepoAlreadyInSync`: someone already brought every path this update touches to
      // the handout's content, mode included, at the head of the default branch. Opening a PR
      // would merge an empty diff, so this is an ordinary no_changes, with the head the decision
      // was read from. The paths left to the student count too: recording the revision as
      // delivered while one of them still differs would lose the only record that it was not.
      const touched = [...plan.changedFiles, ...plan.unresolved.map((f) => f.path)];
      const current = await job.classifyPathsAgainstHead(plan.analysis, touched);
      if (current.stillDiffering.size === 0) {
        scope?.setTag("already_in_sync", "true");
        scope?.addBreadcrumb({
          message: `Repository ${repo} already holds the handout's content at ${toSha.substring(0, 7)}`,
          category: "sync",
          level: "info"
        });
        return {
          success: true,
          no_changes: true,
          repo_head_sha: current.headSha,
          ...verifiedDelivery(toSha, await isWhole(current.headSha, true))
        };
      }

      const isWholePlan = plan.unresolved.length === 0 && (await isWhole(plan.tree, areModesDelivered));
      const pushed = await job.push(plan, {
        confirmResetSafe: ({ head, base }) => confirmResetSafe(octokit, repo, plan.branch, base, head, appSlug, scope)
      });
      scope?.setTag("sync_branch_pushed", String(pushed.pushed));
      return { kind: "pushed", plan, analysis: plan.analysis, isWhole: isWholePlan };
    });
    if (!("kind" in outcome)) {
      if (outcome.merged || outcome.no_changes) {
        await assertStillInDefaultBranch(
          octokit,
          repo,
          defaultBranch,
          outcome.repo_head_sha ?? outcome.merge_sha,
          scope
        );
      }
      return outcome;
    }

    // 5. The pull request, under both limiters and nothing else. Not once the job is aborted: the
    // pushed branch is harmless on its own, and a PR or merge after the worker gave up on the job
    // would race the redelivery that replaces it.
    throwIfAborted(ctx.signal, "before the pull request");
    const delivered = await deps.syncLimiter(org).schedule(() =>
      deps.contentLimiter(org).schedule(() =>
        deliverPullRequest({
          octokit,
          repo,
          pushed: outcome,
          fromSha: resolvedFromSha,
          toSha,
          syncedRepoSha,
          autoMerge,
          waitBeforeMerge,
          sleep: deps.sleep,
          signal: ctx.signal,
          scope
        })
      )
    );
    // The one check for every way of delivering: a merge now or earlier, and an update that is in the branch already
    // (`confirmInDefaultBranch`). Before the cleanup, because a failed sync keeps its branch.
    if (delivered.result.merged || delivered.result.no_changes) {
      await assertStillInDefaultBranch(
        octokit,
        repo,
        defaultBranch,
        delivered.result.repo_head_sha ?? delivered.result.merge_sha,
        scope
      );
    }
    // The branch cleanup is a git push, so it runs after the limiters are released, in a job of
    // its own: the delete moves no objects, and the lease is what keeps a student's commit safe.
    // Skipped once the job is aborted: the result is already decided, the worker has stopped
    // writing for this message, and a leftover branch is what the next sync reconciles anyway.
    if (delivered.deleteBranch && !ctx.signal?.aborted) {
      await deleteBranchLeased(ctx, repo, delivered.deleteBranch, scope);
    }
    return delivered.result;
  } catch (caught) {
    // Let archived-repo 403s (from REST or git push) propagate to processEnvelope's narrow terminal
    // handler instead of flattening them into `{ success: false, error }` without HTTP status.
    if (github.isGitHubArchivedRepoError(caught)) {
      throw caught;
    }
    // Every engine failure's kind, retryable or not, so `disk_full`, `auth_failed` and
    // `lease_rejected` can be told apart in Sentry and metrics (§7).
    if (caught instanceof GitSyncError) scope?.setTag("sync_git_error_kind", caught.kind);
    const error = toSyncError(caught, retryCount);
    console.trace(error);
    if (error instanceof TerminalSyncError) scope?.setTag("terminal_sync_reason", error.reason);
    deps.captureException(error, scope);
    const redeliver =
      error instanceof GitSyncError && error.retryable && REDELIVERY_KINDS.has(error.kind) ? error.kind : undefined;
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      terminal_reason: error instanceof TerminalSyncError ? error.reason : undefined,
      redeliver_kind: redeliver
    };
  }
}

/** The claim that the repository holds all of `toSha`, or nothing. */
const verifiedDelivery = (toSha: string, isWhole: boolean) =>
  isWhole ? { verified_delivered_handout_sha: toSha } : {};

/**
 * Retryable engine failures that say nothing about GitHub's health, so they must not reach the
 * handler's generic error path, whose requeue opens the org's `sync_repo_to_handout` circuit. The
 * handler records the kind on the row and the message comes back after one visibility timeout;
 * the worker's read cap (`HANDOUT_SYNC_MAX_READ_COUNT`) dead-letters one that keeps failing.
 *
 * Not listed, so they keep the generic path: `network`, `auth_failed` and `remote_repo_not_found`,
 * which are about GitHub or the installation, and `unfetchable`, which `toSyncError` turns
 * terminal after five retries counted by `retry_count`.
 */
export const REDELIVERY_KINDS: ReadonlySet<GitFailureKind> = new Set<GitFailureKind>([
  "deadline_exceeded",
  "disk_full",
  "lease_rejected",
  "reset_check_mismatch",
  "branch_moved_before_pr",
  "spawn_failed",
  "output_cap_exceeded",
  "output_incomplete",
  "git_failed",
  "timeout"
]);

// ---------------------------------------------------------------------------------------------
// Aborts reach REST too
// ---------------------------------------------------------------------------------------------

/**
 * The job's abort, as the engine sees it at the deadline: a retryable `deadline_exceeded`, which
 * the handler retries by redelivery (`REDELIVERY_KINDS`). The signal's reason says which abort
 * (deadline, lost message, shutdown).
 */
function abortError(signal: AbortSignal, where: string): GitSyncRetryableError {
  const why = signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? "aborted");
  return new GitSyncRetryableError(`handout sync stopped ${where}: ${why}`, "deadline_exceeded");
}

function throwIfAborted(signal: AbortSignal | undefined, where: string): void {
  if (signal?.aborted) throw abortError(signal, where);
}

/** `sleep(ms)`, ended early by the abort. */
async function abortableSleep(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined
): Promise<void> {
  if (!signal) return await sleep(ms);
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(ms), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * The job's octokit, bound to the job's signal: the worker aborts a job when it gives up on it
 * (deadline, lost message, shutdown, lost repository lease), and from then on the job must not write
 * to GitHub, the same way its database client is fenced. No request starts after the abort, one in
 * flight is aborted, and one that finished anyway is not reported as done.
 */
function abortableOctokit(octokit: GitSyncOctokit, signal: AbortSignal | undefined): GitSyncOctokit {
  if (!signal) return octokit;
  const request = (async (route: string, params?: Record<string, unknown> & { request?: object }) => {
    throwIfAborted(signal, `before ${route}`);
    try {
      return await octokit.request(route as never, { ...params, request: { ...params?.request, signal } } as never);
    } finally {
      // Also when the request failed: an aborted one fails with an error that looks like GitHub's.
      throwIfAborted(signal, `during ${route}`);
    }
  }) as unknown as GitSyncOctokit["request"];
  return { request };
}

/** What `prepareGitJob` hands to the git work: validated names, the student octokit, the context. */
interface PreparedGitJob {
  repo: string;
  template: string;
  org: string;
  octokit: GitSyncOctokit;
  ctx: SyncJobContext;
  /** The student repo's default branch, which the update has to reach. */
  defaultBranch: string;
  /** The GitHub App's slug, whose bot account writes the sync's commits. */
  appSlug: string;
  /** `fromSha`, expanded to the full id when it arrived abbreviated (see `resolveAbbreviatedHandoutSha`). */
  resolvedFromSha: string | null;
}

/**
 * Steps 1 to 3 of a job, shared by the sync and by the shadow plan: validate, refuse a grader
 * template, mint both tokens, check both sizes and resolve the bot identity. `studentPermissions`
 * is the only difference between the two callers. Throws; the callers map the error.
 */
async function prepareGitJob(
  params: Pick<
    SyncRepositoryToHandoutGitParams,
    | "repositoryFullName"
    | "templateRepo"
    | "fromSha"
    | "toSha"
    | "syncedRepoSha"
    | "adminSupabase"
    | "repositoryId"
    | "jobId"
    | "signal"
  >,
  studentPermissions: github.InstallationTokenPermissions,
  deps: GitSyncDeps,
  scope?: Sentry.Scope
): Promise<PreparedGitJob> {
  const { repositoryFullName, templateRepo, fromSha, toSha, syncedRepoSha, adminSupabase, repositoryId, jobId } =
    params;
  // 1. Inputs. `InvalidSyncInputError` is a `GitSyncTerminalError`, mapped by the caller.
  const repo = validateRepoFullName(repositoryFullName, "repository");
  const template = validateRepoFullName(templateRepo, "template repo");
  validateSha(toSha, "to sha");
  // An abbreviated `F` is resolved over REST in step 3; until then only its shape is checked.
  const fromShaIsAbbreviated = fromSha !== null && isAbbreviatedSha(fromSha);
  if (fromSha !== null && !fromShaIsAbbreviated) validateSha(fromSha, "from sha");
  if (syncedRepoSha !== null) validateSha(syncedRepoSha, "synced repo sha");
  const [org, repoName] = repo.split("/");
  const [templateOrg, templateName] = template.split("/");

  // 2. The template must not be the grader (§8.3).
  const solution = await deps.loadSolutionRepos(adminSupabase, repositoryId, template);
  for (const [column, candidate] of [
    ...solution.graderRepos.map((grader) => ["an assignment's autograder.grader_repo", grader] as const),
    ["this class's solution_template_repo", solution.solutionTemplateRepo] as const
  ]) {
    if (candidate && candidate.toLowerCase() === template.toLowerCase()) {
      throw new TerminalSyncError(
        `Refusing to sync ${repo} from ${template}: it is ${column}, and syncing it would push a ` +
          `solution and hidden tests into the student's repository. Set the assignment's handout ` +
          `repository to the handout, not a grader.`,
        "template_is_solution_repo"
      );
    }
  }

  // 3. Two tokens, one per side, and both repos' sizes (§8.2, §8.4). Separate even when both
  // repos are in one org, so the student token never reaches the template. The template token
  // comes from the template org's installation, so a handout an assignment inherited from
  // another org's class still syncs. The read-only template side goes first: a template that
  // is too large stops the job before a token that can write to the student repo exists.
  const runtime = deps.runtime();
  // The attempt's own signal from the params, or the runtime's lookup by jobId, resolved before
  // the token mint. Looking it up by msg_id after the mint read whatever attempt held that msg_id
  // by then, so an attempt fenced during the mint could pick up its redelivery's live signal (or
  // none) and go on to mutate GitHub. Checked on both sides of each mint, since a mint can stall.
  const signal = params.signal ?? runtime.signalFor?.(String(jobId));
  throwIfAborted(signal, "before the token mint");
  const { token: templateToken } = await deps.getScopedToken(
    templateOrg,
    [templateName],
    TEMPLATE_TOKEN_PERMISSIONS,
    scope
  );
  throwIfAborted(signal, "after the template token mint");
  const templateOctokit = abortableOctokit(deps.octokitForToken(templateToken, scope), signal);
  await assertRepoWithinSizeLimit(templateOctokit, template, runtime.maxRepoKib, scope);
  // The webhook stores a 7-character `synced_handout_sha` when an older sync PR merges after
  // the desired revision moved on, and that column comes back here as `F`. Git needs the full
  // id, which only the template can give, so ask it with the read-only token. Both the sync and
  // the shadow plan go through here, so neither sees the short form.
  const resolvedFromSha =
    fromSha !== null && fromShaIsAbbreviated
      ? await resolveAbbreviatedHandoutSha(templateOctokit, template, fromSha, scope)
      : fromSha;
  throwIfAborted(signal, "before the student token mint");
  const { token } = await deps.getScopedToken(org, [repoName], studentPermissions, scope);
  throwIfAborted(signal, "after the student token mint");
  const octokit = abortableOctokit(deps.octokitForToken(token, scope), signal);
  const { default_branch: defaultBranch } = await assertRepoWithinSizeLimit(octokit, repo, runtime.maxRepoKib, scope);
  // A guess such as `main` could name a branch that isn't the default one, and the update would count as delivered there.
  if (!defaultBranch) {
    throw new GitSyncTerminalError(`GitHub names no default branch for ${repo}`, "student_repo_has_no_main");
  }
  validateBranchName(defaultBranch, "default branch");
  scope?.setTag("default_branch", defaultBranch);
  const appSlug = await deps.appSlug(scope);
  if (!appSlug) throw new Error("Cannot resolve the GitHub App's slug (GITHUB_APP_SLUG or GET /app)");
  const identity = await resolveBotIdentity(octokit, appSlug);

  const ctx: SyncJobContext = {
    jobId: jobIdFor(jobId),
    jobsDir: runtime.jobsDir,
    templateCache: runtime.templateCache,
    remote: runtime.remote,
    maxMergeBytes: runtime.maxMergeBytes,
    signal,
    gitLog: runtime.gitLog,
    token,
    templateToken,
    identity,
    ...deps.engineContext
  };
  return { repo, template, org, octokit, ctx, resolvedFromSha, defaultBranch, appSlug };
}

// ---------------------------------------------------------------------------------------------
// Shadow mode
// ---------------------------------------------------------------------------------------------

/**
 * What a shadow job may do with the student repo: read it. The plan fetches and builds objects in
 * the job's own repo and never pushes, so the token cannot write even if a bug tried.
 */
export const SHADOW_STUDENT_TOKEN_PERMISSIONS = {
  contents: "read"
} as const satisfies github.InstallationTokenPermissions;

/** One `handout_sync_shadow_results` prediction, before the worker adds the message's ids. */
export interface ShadowPrediction {
  /**
   * The tree the sync commit would have, or null when there would be no commit: `no_changes` (and
   * `unresolved` empty) or every file left to the student (`unresolved` non-empty).
   */
  predicted_tree: string | null;
  /** The commit's parent, the baseline `S` the engine resolved, or null when there would be no commit. */
  predicted_commit_parent: string | null;
  /** Files the engine would leave to the student. Empty for `no_changes`; null after an error. */
  unresolved: Array<{ path: string; reason: string }> | null;
  /** Set when the plan failed, with the `terminal_reason` prefixed when it was terminal. */
  error: string | null;
}

/**
 * Plan-only twin of `syncRepositoryToHandoutGit` for a message marked `shadow`:
 * the same pre-checks and the same plan, with read-only tokens, then nothing. No push, no pull
 * request, no REST write and no database write; the worker records the prediction.
 *
 * Never throws: a failure is the prediction's `error`, because a shadow run is an observation and
 * is not retried.
 */
export async function planRepositoryToHandoutGit(
  params: PlanRepositoryToHandoutGitParams,
  deps: GitSyncDeps = defaultGitSyncDeps()
): Promise<ShadowPrediction> {
  const { toSha, syncedRepoSha, scope, retryCount } = params;
  scope?.setTag("sync_operation", "shadow_plan");
  scope?.setTag("sync_engine", "git");
  try {
    const { repo, template, ctx, resolvedFromSha, defaultBranch } = await prepareGitJob(
      params,
      SHADOW_STUDENT_TOKEN_PERMISSIONS,
      deps,
      scope
    );
    const plan = await planHandoutSync(
      { templateRepo: template, fromSha: resolvedFromSha, toSha, syncedRepoSha, repoFullName: repo, defaultBranch },
      ctx
    );
    const unresolved = (plan.kind === "no_changes" ? [] : plan.unresolved).map((f) => ({
      path: f.path,
      reason: f.reason
    }));
    return {
      predicted_tree: plan.kind === "commit" ? plan.tree : null,
      predicted_commit_parent: plan.kind === "commit" ? plan.parent : null,
      unresolved,
      error: null
    };
  } catch (caught) {
    const error = toSyncError(caught, retryCount);
    const message = error instanceof Error ? error.message : String(error);
    return {
      predicted_tree: null,
      predicted_commit_parent: null,
      unresolved: null,
      error: error instanceof TerminalSyncError ? `${error.reason}: ${message}` : message
    };
  }
}

/**
 * §7: the engine's errors onto the handler's. A `GitSyncTerminalError` keeps its `reason`. An
 * unfetchable `H` or `F` stays retryable until the envelope has been retried
 * `UNFETCHABLE_TERMINAL_RETRY_COUNT` times, then becomes terminal. Everything else is returned
 * unchanged, which the caller reports as retryable.
 */
export function toSyncError(error: unknown, retryCount: number): unknown {
  if (error instanceof GitSyncTerminalError) return new TerminalSyncError(error.message, error.reason);
  const exhausted = retryCount >= UNFETCHABLE_TERMINAL_RETRY_COUNT;
  if (error instanceof HandoutRevisionUnfetchableError && exhausted) {
    return new TerminalSyncError(
      `${error.message} after ${retryCount} retries. The handout revision was probably force-pushed away; ` +
        `push the handout again to sync its current revision.`,
      "handout_revision_missing"
    );
  }
  if (error instanceof HandoutBaseUnfetchableError && exhausted) {
    return new TerminalSyncError(
      `${error.message} after ${retryCount} retries. The handout's history was rewritten and the revision ` +
        `this repository was last synced to is gone, so there is nothing to compare the update against.`,
      "handout_base_missing"
    );
  }
  return error;
}

/** The engine's job id grammar. pgmq ids are numbers, so this only guards a caller's mistake. */
function jobIdFor(jobId: string): string {
  const safe = String(jobId)
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 60);
  return `msg-${safe || "unknown"}`;
}

// ---------------------------------------------------------------------------------------------
// Pre-checks
// ---------------------------------------------------------------------------------------------

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

/** 7 to 39 hex characters, either case: a commit id as `git log --abbrev` or the webhook writes it. */
const ABBREVIATED_SHA_RE = /^[0-9a-f]{7,39}$/i;

/** True for an abbreviated commit id. A full 40-character id is not one; `validateSha` checks those. */
export function isAbbreviatedSha(value: string): boolean {
  return ABBREVIATED_SHA_RE.test(value);
}

function httpStatusOf(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status: unknown }).status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

/**
 * The full id of the template commit `abbreviated` names, lowercased. A 404 or 422 means the
 * template no longer has such a commit, the same state as a full `F` git cannot fetch, so it
 * throws `HandoutBaseUnfetchableError` and follows that error's retry policy (§7). So does an
 * answer that is not a commit starting with `abbreviated`: GitHub also resolves branch and tag
 * names here, and a branch named like a hex string is not the revision the row recorded.
 */
async function resolveAbbreviatedHandoutSha(
  templateOctokit: GitSyncOctokit,
  template: string,
  abbreviated: string,
  scope?: Sentry.Scope
): Promise<string> {
  const [owner, repo] = template.split("/");
  const prefix = abbreviated.toLowerCase();
  let sha: unknown;
  try {
    const { data } = await templateOctokit.request("GET /repos/{owner}/{repo}/commits/{ref}", {
      owner,
      repo,
      ref: prefix
    });
    sha = data.sha;
  } catch (error) {
    const status = httpStatusOf(error);
    if (status === 404 || status === 422) throw new HandoutBaseUnfetchableError(template, abbreviated);
    throw error;
  }
  const full = typeof sha === "string" ? sha.toLowerCase() : "";
  if (!full.startsWith(prefix)) throw new HandoutBaseUnfetchableError(template, abbreviated);
  validateSha(full, "resolved from sha");
  scope?.setTag("from_sha_resolved", full);
  return full;
}

/** §8.4: GitHub's `size` (KiB, roughly the packed size) against the ceiling, before any fetch. Returns the metadata. */
async function assertRepoWithinSizeLimit(
  octokit: GitSyncOctokit,
  fullName: string,
  maxKib: number,
  scope?: Sentry.Scope
): Promise<{ default_branch?: string }> {
  const [owner, repo] = fullName.split("/");
  const { data } = await octokit.request("GET /repos/{owner}/{repo}", { owner, repo });
  const size = typeof data.size === "number" ? data.size : 0;
  if (size > maxKib) {
    scope?.setTag("repo_too_large", fullName);
    throw new TerminalSyncError(
      `${fullName} is ${(size / 1024).toFixed(0)} MiB on GitHub, over the handout sync's limit of ` +
        `${(maxKib / 1024).toFixed(0)} MiB (HANDOUT_SYNC_MAX_REPO_KIB). Remove the large files from its ` +
        `history, or sync this repository by hand.`,
      "repo_too_large"
    );
  }
  return data;
}

let botIdentity: Promise<GitIdentity> | undefined;

/**
 * The App's bot account as a commit identity: `<slug>[bot]` and its noreply address keyed on the
 * account id, which is what makes GitHub attribute the commit to the bot, as
 * `isOurSyncCommit` requires. Resolved once per process; a failure is not cached.
 */
async function resolveBotIdentity(octokit: GitSyncOctokit, appSlug: string): Promise<GitIdentity> {
  botIdentity ??= (async () => {
    const login = `${appSlug}[bot]`;
    const { data } = await octokit.request("GET /users/{username}", { username: login });
    return { name: login, email: `${data.id}+${login}@users.noreply.github.com` };
  })();
  try {
    return await botIdentity;
  } catch (e) {
    botIdentity = undefined;
    throw e;
  }
}

/** Test-only: forget the cached bot identity. */
export function resetBotIdentityForTesting(): void {
  botIdentity = undefined;
}

// ---------------------------------------------------------------------------------------------
// §5.8 branch safety and §6.3 blocked recheck
// ---------------------------------------------------------------------------------------------

/**
 * The REST branch-safety check for exactly `head`, the sha `ls-remote` read. Never re-reads the
 * branch: see `PushOptions.confirmResetSafe` for the lost student commit a fresh read can cause.
 * Same verdicts as `assertSyncBranchSafeToReset`, including treating a truncated compare as unsafe. Only commits of the
 * App `appSlug` are ours, so without a slug no commit is.
 */
export async function confirmResetSafe(
  octokit: GitSyncOctokit,
  repoFullName: string,
  branchName: string,
  base: string,
  head: string,
  appSlug: string | undefined,
  scope?: Sentry.Scope
): Promise<string> {
  const [owner, repo] = repoFullName.split("/");
  const { data: comparison } = await octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
    owner,
    repo,
    basehead: `${base}...${head}`
  });
  const totalCommits = comparison.total_commits ?? comparison.commits?.length ?? 0;
  const readCommits = comparison.commits?.length ?? 0;
  if (totalCommits > readCommits) {
    scope?.setTag("sync_branch_commits_truncated", "true");
    throw new SyncBranchNotOursError(repoFullName, branchName, [
      `${totalCommits} commit(s) ahead of the base, of which GitHub returned only ${readCommits}; ` +
        `the rest cannot be inspected`
    ]);
  }
  const commits: SyncBranchCommit[] = (comparison.commits ?? []).map((c) => ({
    subject: (c.commit?.message ?? "").split("\n")[0],
    authorLogin: c.author?.login,
    authorType: c.author?.type,
    committerLogin: c.committer?.login,
    committerType: c.committer?.type,
    verified: c.commit?.verification?.verified
  }));
  if (isSyncBranchSafeToReset(commits, appSlug)) return head;
  const foreign = describeForeignCommits(commits, appSlug);
  scope?.setTag("sync_branch_foreign_commits", String(foreign.length));
  throw new SyncBranchNotOursError(repoFullName, branchName, foreign);
}

/**
 * `blockedByStudentChanges` from the REST path, with its `findStudentModifiedFiles(head, H, …)`
 * answered from the default branch this job fetched (§6.3). The same two outcomes: `no_changes` with the
 * head the decision was read from, or blocked with the paths that still differ.
 */
async function blockedByStudentChanges(
  job: SyncJob,
  analysis: SyncAnalysis,
  unresolvedPaths: string[],
  isWhole: (treeish: string) => Promise<boolean>,
  scope?: Sentry.Scope
): Promise<SyncResult> {
  const { repoFullName, toSha } = analysis.input;
  const { headSha, stillDiffering } = await job.classifyPathsAgainstHead(analysis, unresolvedPaths);
  if (stillDiffering.size === 0) {
    scope?.setTag("blocked_paths_already_current", "true");
    scope?.addBreadcrumb({
      message:
        `${repoFullName} already holds the handout's version of every path this update ` +
        `touches; recording it as synced rather than blocked`,
      category: "sync",
      level: "info"
    });
    return {
      success: true,
      no_changes: true,
      repo_head_sha: headSha,
      ...verifiedDelivery(toSha, await isWhole(headSha))
    };
  }
  const blockingPaths = Array.from(stillDiffering.keys());
  scope?.setTag("sync_blocked_by_student_changes", "true");
  scope?.addBreadcrumb({
    message:
      `Every file in this update is the student's own work in ${repoFullName} ` +
      `(${blockingPaths.join(", ")}); nothing can be merged and nothing was written`,
    category: "sync",
    level: "warning"
  });
  console.warn(
    `[sync] ${repoFullName}: handout update ${toSha.substring(0, 7)} not delivered, ` +
      `all ${blockingPaths.length} changed file(s) are the student's own work`
  );
  return { success: true, blocked_by_student_changes: true, unresolved_paths: blockingPaths };
}

// ---------------------------------------------------------------------------------------------
// §5.9 pull request and merge
// ---------------------------------------------------------------------------------------------

/** One entry of `GET /repos/{owner}/{repo}/pulls`, as far as this module reads it. */
interface SyncPullRequest {
  number: number;
  html_url: string;
  state: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string };
  base: { ref: string };
}

/** Page size of the sync PR lookup, GitHub's maximum. */
export const SYNC_PULLS_PER_PAGE = 100;
/** Pages read before giving up: 1,000 PRs on one sync branch. */
export const SYNC_PULLS_MAX_PAGES = 10;

/**
 * Every pull request, open or closed, from `branchName` into `defaultBranch` in the student's repo, newest
 * first, across every page. A failed read throws, unlike on the REST path: going on to create a
 * PR without knowing whether one was already merged is the crash-after-merge case §5.9 exists to
 * fix. A PR into any other base delivers nothing to the default branch, so it is never reused or reported
 * as a merge. Exported for tests.
 */
export async function listSyncPullRequests(
  octokit: GitSyncOctokit,
  repoFullName: string,
  branchName: string,
  defaultBranch: string
): Promise<SyncPullRequest[]> {
  const [owner, repo] = repoFullName.split("/");
  const all: SyncPullRequest[] = [];
  for (let page = 1; page <= SYNC_PULLS_MAX_PAGES; page++) {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
      owner,
      repo,
      head: `${owner}:${branchName}`,
      base: defaultBranch,
      state: "all",
      per_page: SYNC_PULLS_PER_PAGE,
      page
    });
    const rows = data as SyncPullRequest[];
    // GitHub already filters on `base`; the check guards against an answer that did not.
    all.push(...rows.filter((pr) => pr.base?.ref === defaultBranch));
    if (rows.length < SYNC_PULLS_PER_PAGE) return all;
  }
  console.warn(
    `[sync] ${repoFullName}: over ${SYNC_PULLS_PER_PAGE * SYNC_PULLS_MAX_PAGES} PRs from ${branchName}; ` +
      `only the newest were read`
  );
  return all;
}

/**
 * Merged, and merged at `commit`. A PR closed without merging is not one, even at the same head:
 * as on the REST path, that falls through to opening a new PR.
 */
function isMergedAt(pr: SyncPullRequest, commit: string): boolean {
  return pr.merged_at !== null && pr.head.sha === commit;
}

/**
 * The first of `pulls` that was merged and whose merge the default branch still has. Somebody can have reset that branch
 * since: such a merge delivered nothing, and the sync goes on as if it hadn't happened.
 *
 * It can only go on while the branch is still at the commit that the job fetched. When the reset came after the fetch,
 * that commit can be the discarded merge itself, and every later check of it would find the update there. So this throws
 * a retryable error then, as it does when the default branch is another one now. The next attempt fetches again.
 */
async function findMergeInDefaultBranch(
  octokit: GitSyncOctokit,
  analysis: SyncAnalysis,
  pulls: readonly SyncPullRequest[],
  scope?: Sentry.Scope
): Promise<SyncPullRequest | undefined> {
  const { repoFullName, defaultBranch } = analysis.input;
  const merged = pulls.filter((pr) => pr.merged_at !== null);
  if (merged.length === 0) return undefined;
  // Read after the pull requests were, so that it has every merge they report.
  const head = await readDefaultBranchHead(octokit, repoFullName, defaultBranch, scope);
  for (const pr of merged) {
    if (await isFirstParentAncestor(octokit, repoFullName, pr.merge_commit_sha, head, scope)) return pr;
  }
  scope?.setTag("sync_pr_merge_discarded", "true");
  if (head !== analysis.mainSha) {
    throw new GitSyncRetryableError(
      `The merge of sync PR #${merged[0].number} is no longer in ${defaultBranch} of ${repoFullName}, which moved from ` +
        `${analysis.mainSha.substring(0, 7)} to ${head.substring(0, 7)} during the sync`,
      "branch_moved_before_pr"
    );
  }
  return undefined;
}

/** The PR on `branchName` that was merged at `commit` into what is still the default branch's history, if any. */
async function findMergedSyncPullRequest(
  octokit: GitSyncOctokit,
  analysis: SyncAnalysis,
  branchName: string,
  commit: string,
  scope?: Sentry.Scope
): Promise<SyncPullRequest | undefined> {
  const { repoFullName, defaultBranch } = analysis.input;
  const pulls = await listSyncPullRequests(octokit, repoFullName, branchName, defaultBranch);
  const ours = pulls.filter((pr) => isMergedAt(pr, commit));
  return await findMergeInDefaultBranch(octokit, analysis, ours, scope);
}

/**
 * The result for a PR already merged at this job's commit: a retry of a job that merged and died
 * before the row was written. It carries `merge_sha` so the handler moves both halves of the
 * baseline pair, its head, which tells it from a pull request that was only found by name, and the paths left to the
 * student, which a partial sync's merge did not deliver.
 */
function mergedResult(
  pr: SyncPullRequest,
  repo: string,
  commit: string,
  defaultBranch: string,
  toSha: string,
  scope: Sentry.Scope | undefined,
  unresolvedPaths: readonly string[],
  isWhole: boolean
): SyncResult {
  scope?.addBreadcrumb({
    message: `Found already-merged PR #${pr.number} for ${repo} at ${commit.substring(0, 7)}`,
    category: "sync",
    level: "info"
  });
  return {
    success: true,
    pr_number: pr.number,
    pr_url: pr.html_url,
    merged: true,
    merge_sha: pr.merge_commit_sha || undefined,
    pr_head_sha: commit,
    base_branch: defaultBranch,
    ...(isWhole ? { verifiable_delivery: true } : {}),
    // As in every other result: present only when something was left to the student.
    ...(unresolvedPaths.length > 0 ? { unresolved_paths: [...unresolvedPaths] } : verifiedDelivery(toSha, isWhole))
  };
}

/** Closes one PR. GitHub has usually closed it already, when its head branch was deleted. */
async function closePullRequest(octokit: GitSyncOctokit, repoFullName: string, prNumber: number): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  await octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner,
    repo,
    pull_number: prNumber,
    state: "closed"
  });
}

/**
 * §5.6 with §6.1: before a `nothing_survived` job reports blocked, deal with what an earlier
 * attempt at this revision left on `sync-to-${H:0:7}`, read as `X` with ls-remote.
 *
 * - No branch: GitHub deletes a sync branch when its PR merges, so look for that merge. The newest
 *   PR from the branch into the default branch that was merged is reported with `mergedResult` if its head
 *   passes the §5.8 ownership check against the baseline. A head holding someone else's commits,
 *   or one GitHub can no longer compare, is left alone and the job goes on to the blocked recheck.
 *   A merge that the default branch no longer has doesn't count, here or below (`findMergeInDefaultBranch`).
 * - `X` fails the §5.8 ownership check against the baseline: it holds someone else's commits.
 *   The branch and any PR on it stay exactly as they are.
 * - `X` is ours and a PR from it into the default branch was merged at `X`: the earlier attempt delivered the
 *   update and died before the row was written, so this is `mergedResult`, not blocked.
 * - `X` is ours and nothing merged it: the branch is deleted under a lease on `X`, and an open PR
 *   at `X` is closed once the delete succeeded. A rejected lease means someone pushed onto the
 *   branch since it was read, so the branch and its PR are left for a person.
 *
 * Returns the result to report, or undefined to go on to the blocked recheck (§6.3).
 */
async function reconcileEarlierSyncBranch(args: {
  job: SyncJob;
  octokit: GitSyncOctokit;
  repo: string;
  appSlug: string;
  analysis: SyncAnalysis;
  unresolvedPaths: readonly string[];
  /** Whether a merge of the earlier attempt's commit left the whole handout in the default branch. */
  isWholeAtMerge: (merge: string | null) => Promise<boolean>;
  closePullRequest: (prNumber: number) => Promise<void>;
  scope?: Sentry.Scope;
}): Promise<SyncResult | undefined> {
  const { job, octokit, repo, appSlug, analysis, unresolvedPaths, isWholeAtMerge, scope } = args;
  const branch = syncBranchFor(analysis.input.toSha);
  const { defaultBranch } = analysis.input;
  const head = await job.readSyncBranch(repo, branch);
  if (head === null) {
    return await findMergedDeletedSyncBranch(
      octokit,
      repo,
      branch,
      appSlug,
      analysis,
      unresolvedPaths,
      isWholeAtMerge,
      scope
    );
  }
  // At the baseline the branch carries no commit at all, so there is nothing to inspect.
  if (head !== analysis.baselineSha) {
    try {
      await confirmResetSafe(octokit, repo, branch, analysis.baselineSha, head, appSlug, scope);
    } catch (error) {
      if (!(error instanceof SyncBranchNotOursError)) throw error;
      scope?.setTag("earlier_sync_branch_foreign", "true");
      scope?.addBreadcrumb({
        message: `${branch} in ${repo} holds commits that are not ours; leaving it and its PR alone`,
        category: "sync",
        level: "info"
      });
      return undefined;
    }
  }
  const pulls = await listSyncPullRequests(octokit, repo, branch, defaultBranch);
  const mergedAtHead = pulls.filter((pr) => isMergedAt(pr, head));
  const merged = await findMergeInDefaultBranch(octokit, analysis, mergedAtHead, scope);
  if (merged) {
    const isWhole = await isWholeAtMerge(merged.merge_commit_sha);
    return mergedResult(merged, repo, head, defaultBranch, analysis.input.toSha, scope, unresolvedPaths, isWhole);
  }

  // Delete first: if the lease is rejected, the PR still shows whatever was pushed onto it.
  const deleted = await job.deleteBranch(repo, branch, head);
  scope?.setTag("earlier_sync_branch_deleted", String(deleted));
  if (!deleted) return undefined;
  for (const pr of pulls.filter((p) => p.state === "open" && p.head.sha === head)) {
    try {
      await args.closePullRequest(pr.number);
    } catch (error) {
      // The branch is gone, and GitHub closes a PR whose head branch is deleted.
      console.warn(`[sync] ${repo}: could not close PR #${pr.number} after deleting ${branch}`, error);
    }
  }
  return undefined;
}

/**
 * The `reconcileEarlierSyncBranch` case of a branch that is gone: the result for the newest PR
 * from `branch` whose merge is in the default branch, when its head is ours, else undefined.
 */
async function findMergedDeletedSyncBranch(
  octokit: GitSyncOctokit,
  repo: string,
  branch: string,
  appSlug: string,
  analysis: SyncAnalysis,
  unresolvedPaths: readonly string[],
  isWholeAtMerge: (merge: string | null) => Promise<boolean>,
  scope?: Sentry.Scope
): Promise<SyncResult | undefined> {
  const { defaultBranch, toSha } = analysis.input;
  const pulls = await listSyncPullRequests(octokit, repo, branch, defaultBranch);
  const merged = await findMergeInDefaultBranch(octokit, analysis, pulls, scope);
  if (!merged || !merged.merge_commit_sha || !FULL_SHA_RE.test(merged.head.sha)) return undefined;
  const head = merged.head.sha;
  if (head !== analysis.baselineSha) {
    try {
      await confirmResetSafe(octokit, repo, branch, analysis.baselineSha, head, appSlug, scope);
    } catch (error) {
      const status = httpStatusOf(error);
      if (!(error instanceof SyncBranchNotOursError) && status !== 404 && status !== 422) throw error;
      scope?.setTag("earlier_sync_pr_unverified", error instanceof SyncBranchNotOursError ? "foreign" : "uncomparable");
      scope?.addBreadcrumb({
        message: `Merged PR #${merged.number} from the deleted ${branch} in ${repo} cannot be shown to be ours`,
        category: "sync",
        level: "info"
      });
      return undefined;
    }
  }
  const isWhole = await isWholeAtMerge(merged.merge_commit_sha);
  return mergedResult(merged, repo, head, defaultBranch, toSha, scope, unresolvedPaths, isWhole);
}

/**
 * Whether the student's repository has the handout's version of every path that the update touches at `head`, by content
 * and mode, and none of the paths it removes. Asked of GitHub, because no git runs under the limiters. False when the
 * listing is incomplete.
 */
async function hasUpdateAt(
  octokit: GitSyncOctokit,
  repoFullName: string,
  analysis: SyncAnalysis,
  head: string
): Promise<boolean> {
  const [owner, repo] = repoFullName.split("/");
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
    owner,
    repo,
    tree_sha: head,
    recursive: "true"
  });
  if (data.truncated) return false;
  const entries = new Map(data.tree.map((entry) => [entry.path, entry]));
  return analysis.files.every(({ change }) => {
    const entry = entries.get(change.path);
    if (change.status === "removed") return entry === undefined;
    return entry !== undefined && entry.sha === change.newOid && entry.mode === change.newMode;
  });
}

/**
 * The head of the default branch, read now, once it is known to have this update: it has the handout's version of every
 * touched path (`isInSync`), or the branch itself was at `commit`. Otherwise throws a retryable `branch_moved_before_pr`.
 *
 * GitHub's "No commits between" shows neither. The sync's branch can have moved since the push. And a merge that has the
 * commit as its second parent only needn't have kept any of its files, as after `git merge -s ours`.
 */
async function confirmInDefaultBranch(
  octokit: GitSyncOctokit,
  repoFullName: string,
  pushed: Pushed,
  scope?: Sentry.Scope
): Promise<{ head: string; isInSync: boolean }> {
  const { branch, commit } = pushed.plan;
  const { defaultBranch } = pushed.analysis.input;
  const head = await readDefaultBranchHead(octokit, repoFullName, defaultBranch, scope);
  if (await hasUpdateAt(octokit, repoFullName, pushed.analysis, head)) return { head, isInSync: true };
  if (await isFirstParentAncestor(octokit, repoFullName, commit, head, scope)) return { head, isInSync: false };
  scope?.setTag("sync_branch_moved_before_pr", "true");
  throw new GitSyncRetryableError(
    `GitHub found no commits between ${defaultBranch} and ${branch}, but the update of the pushed commit ` +
      `${commit.substring(0, 7)} is not in ${defaultBranch} at ${head.substring(0, 7)}`,
    "branch_moved_before_pr"
  );
}

/**
 * Throws a retryable error unless `current` is the default branch the job read at its start. Somebody can change it
 * during a job, and what was delivered to the earlier one doesn't count then. The next attempt works with the new one.
 */
function assertSameDefaultBranch(repoFullName: string, expected: string, current: string | undefined): void {
  if (current === expected) return;
  throw new GitSyncRetryableError(
    `The default branch of ${repoFullName} was ${expected} when the sync started and is ${current ?? "unknown"} now, so ` +
      `the update isn't known to be delivered`,
    "branch_moved_before_pr"
  );
}

/** `assertSameDefaultBranch` with the default branch that GitHub reports now. */
async function assertDefaultBranchUnchanged(
  octokit: GitSyncOctokit,
  repoFullName: string,
  expected: string,
  scope?: Sentry.Scope
): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  const { data } = await octokit.request("GET /repos/{owner}/{repo}", { owner, repo });
  if (data.default_branch !== expected) scope?.setTag("default_branch_changed", "true");
  assertSameDefaultBranch(repoFullName, expected, data.default_branch);
}

/** The commit that the default branch is at now. Throws a retryable error when that branch isn't `expected` any more. */
async function readDefaultBranchHead(
  octokit: GitSyncOctokit,
  repoFullName: string,
  expected: string,
  scope?: Sentry.Scope
): Promise<string> {
  await assertDefaultBranchUnchanged(octokit, repoFullName, expected, scope);
  const [owner, repo] = repoFullName.split("/");
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
    owner,
    repo,
    ref: `heads/${expected}`
  });
  return data.object.sha;
}

/**
 * The last check of a result that says the update is in the default branch. That branch still has to be `expected`, and
 * `inspectedHead`, the commit that the result was read from, still has to be in it: somebody can have reset the branch
 * since, and then what was seen there is gone. A result without such a commit claims nothing about one.
 */
async function assertStillInDefaultBranch(
  octokit: GitSyncOctokit,
  repoFullName: string,
  expected: string,
  inspectedHead: string | undefined,
  scope?: Sentry.Scope
): Promise<void> {
  if (inspectedHead === undefined) return await assertDefaultBranchUnchanged(octokit, repoFullName, expected, scope);
  const head = await readDefaultBranchHead(octokit, repoFullName, expected, scope);
  if (await isFirstParentAncestor(octokit, repoFullName, inspectedHead, head, scope)) return;
  scope?.setTag("sync_inspected_head_discarded", "true");
  throw new GitSyncRetryableError(
    `The sync found the update in ${repoFullName} at ${inspectedHead.substring(0, 7)}, which is no longer in ` +
      `${expected}, now at ${head.substring(0, 7)}`,
    "branch_moved_before_pr"
  );
}

/**
 * Throws a retryable `branch_moved_before_pr` unless the merge is in the default branch. GitHub merges into whatever
 * branch the pull request has at that moment, and somebody can have pointed it at another one since it was read.
 */
async function assertMergeInDefaultBranch(
  octokit: GitSyncOctokit,
  repoFullName: string,
  prNumber: number,
  defaultBranch: string,
  mergeSha: string | undefined,
  scope?: Sentry.Scope
): Promise<void> {
  const head = await readDefaultBranchHead(octokit, repoFullName, defaultBranch, scope);
  if (await isFirstParentAncestor(octokit, repoFullName, mergeSha, head, scope)) return;
  scope?.setTag("sync_pr_merged_elsewhere", "true");
  throw new GitSyncRetryableError(
    `Sync PR #${prNumber} for ${repoFullName} was merged as ${mergeSha ?? "an unknown commit"}, which isn't in ${defaultBranch}`,
    "branch_moved_before_pr"
  );
}

/** `attemptAutoMerge` with the merge pinned to `expectedHead`, the commit this job pushed. */
async function attemptAutoMerge(
  octokit: GitSyncOctokit,
  repoFullName: string,
  prNumber: number,
  expectedHead: string,
  defaultBranch: string,
  scope?: Sentry.Scope
): Promise<{ merged: boolean; mergeSha?: string }> {
  const [owner, repo] = repoFullName.split("/");
  const { data: pr } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner,
    repo,
    pull_number: prNumber
  });
  assertSameDefaultBranch(repoFullName, defaultBranch, pr.base?.repo?.default_branch);
  if (pr.base?.ref !== defaultBranch) {
    scope?.addBreadcrumb({
      message: `Auto-merge refused for ${repoFullName} PR #${prNumber}: base branch is ${JSON.stringify(pr.base?.ref)}, expected ${JSON.stringify(defaultBranch)}`,
      category: "sync",
      level: "warning"
    });
    throw new GitSyncRetryableError(
      `Sync PR #${prNumber} for ${repoFullName} targets ${JSON.stringify(pr.base?.ref)} instead of ${defaultBranch}`,
      "branch_moved_before_pr"
    );
  }
  if (!pr.mergeable) return { merged: false };
  try {
    // The commit this job built and pushed, not the head the read above returned: a student who
    // pushed onto the branch since gets a 409 here and their commit stays unmerged, for a person
    // to review.
    const { data: mergeResult } = await octokit.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge", {
      owner,
      repo,
      pull_number: prNumber,
      merge_method: "merge",
      sha: expectedHead
    });
    return { merged: true, mergeSha: mergeResult.sha };
  } catch (error) {
    const status = error && typeof error === "object" && "status" in error ? (error as { status: number }).status : 0;
    if (status === 409 || status === 405) {
      scope?.addBreadcrumb({
        message: `Auto-merge skipped for ${repoFullName} PR #${prNumber}: head moved or became unmergeable (${status})`,
        category: "sync",
        level: "info"
      });
      return { merged: false };
    }
    throw error;
  }
}

/**
 * Deletes a sync branch only while it is still at `expect`, in a job directory of its own. A
 * student commit pushed onto the branch since makes the lease fail and the branch stays. A failure
 * is logged and otherwise ignored, as the REST path ignores its cleanup errors: the sync itself
 * has already succeeded.
 */
async function deleteBranchLeased(
  ctx: SyncJobContext,
  repo: string,
  target: { branch: string; expect: string },
  scope?: Sentry.Scope
): Promise<void> {
  try {
    const deleted = await withSyncJob(ctx, (job) => job.deleteBranch(repo, target.branch, target.expect));
    scope?.setTag("sync_branch_cleanup", deleted ? "deleted" : "lease_rejected");
  } catch (error) {
    scope?.setTag("sync_branch_cleanup", "failed");
    console.warn(`[sync] ${repo}: could not delete ${target.branch}`, error);
  }
}

async function deliverPullRequest(args: {
  octokit: GitSyncOctokit;
  repo: string;
  pushed: Pushed;
  fromSha: string | null;
  toSha: string;
  syncedRepoSha: string | null;
  autoMerge: boolean;
  waitBeforeMerge: number;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  scope?: Sentry.Scope;
}): Promise<{ result: SyncResult; deleteBranch?: { branch: string; expect: string } }> {
  const { octokit, repo, pushed, fromSha, toSha, syncedRepoSha, autoMerge, waitBeforeMerge, sleep, signal, scope } =
    args;
  const { branch, commit, unresolved } = pushed.plan;
  const { baselineSha } = pushed.analysis;
  const { defaultBranch } = pushed.analysis.input;
  /** `pushed.isWhole` for the branch that `head` is of, or was merged into: its history can have been replaced since. */
  const isWholeAt = async (head: string | null | undefined) =>
    pushed.isWhole && (await isFirstParentAncestor(octokit, repo, baselineSha, head, scope));
  const mergedOursResult = async (pr: SyncPullRequest) =>
    mergedResult(pr, repo, commit, defaultBranch, toSha, scope, allUnresolved, await isWholeAt(pr.merge_commit_sha));
  const allUnresolved = unresolved.map((f) => f.path);
  const unresolvedPaths = unresolved.length > 0 ? allUnresolved : undefined;

  // §5.9: the lookup comes before creation, again after the push, for a merge that landed while
  // this job was pushing.
  const existing = await listSyncPullRequests(octokit, repo, branch, defaultBranch);
  const findMergedOurs = (pulls: SyncPullRequest[]) => {
    const ours = pulls.filter((pr) => isMergedAt(pr, commit));
    return findMergeInDefaultBranch(octokit, pushed.analysis, ours, scope);
  };
  const mergedOurs = await findMergedOurs(existing);
  if (mergedOurs) return { result: await mergedOursResult(mergedOurs) };

  const effectiveAutoMerge = resolveAutoMerge(autoMerge, unresolved);
  scope?.setTag("unresolved_file_count", String(unresolved.length));
  scope?.setTag("effective_auto_merge", String(effectiveAutoMerge));
  if (autoMerge && !effectiveAutoMerge) {
    scope?.addBreadcrumb({
      message:
        `Auto-merge disabled for ${repo}: ${unresolved.length} file(s) are the student's own ` +
        `work and were left untouched (${unresolved.map((f) => f.path).join(", ")})`,
      category: "sync",
      level: "info"
    });
    console.log(`[sync] ${repo}: holding PR open, ${unresolved.length} file(s) left to the student`);
  }

  const [owner, name] = repo.split("/");
  const body = renderSyncPullRequestBody({
    toSha,
    fromSha,
    baselineSha: pushed.analysis.baselineSha,
    // Recorded only when the job really built on `S`. When `S` was unreachable the engine fell
    // back to the head of the default branch, and the body has to say so.
    baselineWasRecorded:
      syncedRepoSha !== null &&
      !pushed.analysis.tags.sync_baseline_unreachable &&
      !pushed.analysis.tags.sync_baseline_from_head,
    changedFiles: pushed.analysis.files.map((f) => f.change),
    unresolved,
    effectiveAutoMerge
  });
  // A reused PR was opened by an earlier attempt, whose body may describe a different set of
  // files or say it will be auto-merged when this attempt will not. Rewrite it to this attempt's.
  const refreshBody = async (prNumber: number) => {
    await octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner,
      repo: name,
      pull_number: prNumber,
      body
    });
  };

  let prNumber: number;
  let prUrl: string;
  const open = existing.find((pr) => pr.state === "open");
  if (open) {
    // The branch now carries this job's commit, so the open PR already shows it.
    scope?.addBreadcrumb({ message: `Reusing open PR #${open.number} for ${repo}`, category: "sync", level: "info" });
    prNumber = open.number;
    prUrl = open.html_url;
    await refreshBody(prNumber);
  } else {
    try {
      const { data: pr } = await octokit.request("POST /repos/{owner}/{repo}/pulls", {
        owner,
        repo: name,
        title: syncPullRequestTitle(toSha),
        body,
        head: branch,
        base: defaultBranch
      });
      prNumber = pr.number;
      prUrl = `https://github.com/${repo}/pull/${prNumber}`;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage.includes("No commits between")) {
        const { head, isInSync } = await confirmInDefaultBranch(octokit, repo, pushed, scope);
        scope?.addBreadcrumb({
          message: `No commits between branches - repository already up to date`,
          category: "sync",
          level: "info"
        });
        // The head goes with the claim: it is the commit that was looked at. Later commits can have undone the update, so
        // it is verified only when its files were compared or it is this job's own commit. When files were left to the
        // student, this is a partial merged delivery rather than `no_changes`, so that the handler keeps
        // `unresolved_paths` on the repository row. The branch goes only while it is still at the pushed commit; the
        // caller deletes it.
        return {
          result:
            unresolvedPaths !== undefined && !isInSync
              ? {
                  success: true,
                  merged: true,
                  merge_sha: commit,
                  repo_head_sha: head,
                  unresolved_paths: unresolvedPaths
                }
              : {
                  success: true,
                  no_changes: true,
                  repo_head_sha: head,
                  ...verifiedDelivery(toSha, (isInSync || head === commit) && (await isWholeAt(head)))
                },
          deleteBranch: { branch, expect: commit }
        };
      }
      if (!errorMessage.includes("A pull request already exists") && !errorMessage.includes("already exists for")) {
        throw error;
      }
      // Another job opened it between the lookup and the create.
      scope?.addBreadcrumb({
        message: `PR already exists for branch ${branch}, looking up existing PR`,
        category: "sync",
        level: "info"
      });
      const again = await listSyncPullRequests(octokit, repo, branch, defaultBranch);
      const mergedNow = await findMergedOurs(again);
      if (mergedNow) return { result: await mergedOursResult(mergedNow) };
      const openNow = again.find((pr) => pr.state === "open");
      if (!openNow) throw error;
      prNumber = openNow.number;
      prUrl = openNow.html_url;
      await refreshBody(prNumber);
    }
  }

  let merged = false;
  let mergeSha: string | undefined;
  if (effectiveAutoMerge) {
    // Wait for GitHub to update mergeable state. The wait ends early on an abort, and nothing
    // is merged after one.
    await abortableSleep(sleep, waitBeforeMerge, signal);
    throwIfAborted(signal, "before the merge");
    const result = await attemptAutoMerge(octokit, repo, prNumber, commit, defaultBranch, scope);
    merged = result.merged;
    mergeSha = result.mergeSha;
    if (merged) await assertMergeInDefaultBranch(octokit, repo, prNumber, defaultBranch, mergeSha, scope);
  }
  const isWhole = merged ? await isWholeAt(mergeSha) : pushed.isWhole;
  return {
    result: {
      success: true,
      pr_number: prNumber,
      pr_url: prUrl,
      merged,
      merge_sha: mergeSha,
      pr_head_sha: commit,
      base_branch: defaultBranch,
      from_repo_sha: baselineSha,
      ...(isWhole ? { verifiable_delivery: true } : {}),
      unresolved_paths: unresolvedPaths,
      ...verifiedDelivery(toSha, merged && isWhole)
    }
  };
}
