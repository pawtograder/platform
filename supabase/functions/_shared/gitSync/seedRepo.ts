/**
 * Copies one repository's work into another for a group split or merge
 * (docs/adr/group-repo-transitions-semantics.md §4).
 *
 * `seed_main` puts the source's files on the target's default branch, as a fast-forward.
 * `import_branch` puts them on an `import/*` branch for the group to merge.
 *
 * Every attempt runs in its own bare repo and computes the commit from inputs that don't change
 * between attempts, so a retry builds the same commit. The plan is written to the job row before
 * the first push. A later attempt therefore knows which commit to look for on the remote, and
 * can tell its own earlier push from a student's.
 *
 * This module runs git and nothing else. Database writes, collaborator checks and pull requests go
 * through `SeedRepoDeps`, and the caller holds the target's `repository_git_leases` row throughout.
 */
import { asDiskFullError } from "./engine.ts";
import { GitSyncError, GitSyncRetryableError, GitSyncTerminalError, InvalidSyncInputError } from "./errors.ts";
import {
  classifyGitFailure,
  commitTree,
  type GitContext,
  type GitIdentity,
  type GitLogger,
  type GitTestHooks,
  isAncestor,
  isFirstParentAncestor,
  lsRemote,
  lsRemoteDefaultBranch,
  mergeTreeWriteTree,
  pushRef,
  type RemoteConfig,
  revListCount,
  revParse,
  runGit,
  runGitChecked
} from "./runGit.ts";
import { validateLocalPath, validateSha, validateTransitionBranch } from "./validate.ts";

export const SEED_IDENTITY: GitIdentity = { name: "Pawtograder", email: "noreply@pawtograder.com" };

/** The `repository_seed_jobs` columns the engine reads. */
export interface SeedJob {
  id: number;
  transition_id: number;
  git_provider: "github" | "forgejo";
  mode: "seed_main" | "import_branch";
  import_mode: "merge_base" | "orphan_branch";
  created_at: string;
  target_branch: string | null;
  /** The target's default branch when the plan was saved. */
  target_default_branch: string | null;
  /** Required. The approved commit: the engine never picks one itself. */
  source_sha: string | null;
  /** The handout under `source_sha`. Null until it is known: the first attempt derives it and saves it with the plan. */
  source_handout_sha: string | null;
  effective_handout_sha: string | null;
  expected_target_sha: string | null;
  planned_result_sha: string | null;
  planned_tree_sha: string | null;
  backup_branch: string | null;
  /** The pull request an earlier attempt opened. */
  pr_number: number | null;
  /** Pull requests that were closed without a merge before an instructor retried the job. */
  pr_closed_numbers: number[];
  trigger_submission: boolean;
}

export interface SeedRepoInput {
  job: SeedJob;
  source: {
    repository: string;
    provisioningBaseSha: string | null;
    provisioningHandoutSha: string | null;
    verifiedHandoutSha: string | null;
    syncedRepoSha: string | null;
  };
  target: {
    repository: string;
    provisioningBaseSha: string | null;
    provisioningHandoutSha: string | null;
    verifiedHandoutSha: string | null;
    syncedRepoSha: string | null;
  };
  /** The assignment's handout repository, or null when it has none. */
  handoutRepository: string | null;
  latestHandoutSha: string | null;
  /** `repo_mode = 'template_with_student_forks'`. */
  forkMode: boolean;
  /** The student's login, or `group-<name>`. Used in the import branch name. */
  sourceName: string;
}

export type SeedRole = "source" | "target" | "handout";

/** Everything needed to rebuild the commit, written once before any push. */
export interface SeedPlan {
  source_sha: string;
  source_handout_sha: string | null;
  /** The target's head the plan is for. The same as the job's, when the instructor approved one. */
  expected_target_sha: string;
  effective_handout_sha: string | null;
  planned_result_sha: string;
  planned_tree_sha: string;
  backup_branch: string | null;
  target_branch: string;
  target_default_branch: string;
  seed_ordered_at: string;
}

export interface SeedPullRequest {
  number: number;
  url: string;
  /** The branch it merges into. Somebody can change it after the pull request is opened. */
  base: string;
  headRef: string;
  /** Null when the head's repository is gone. */
  headRepoFullName: string | null;
  state: "open" | "closed";
  merged: boolean;
  mergeCommitSha: string | null;
}

/** What the target's `repositories` row should say once the seed is on its default branch. */
export interface SeedMetadata {
  syncedRepoSha: string;
  /** Null when the handout under the seeded files is unknown, which clears the old values. */
  handoutSha: string | null;
  desiredHandoutSha: string | null;
}

export interface SeedRepoDeps {
  /** The credential for one repository. Called at most once per role per attempt. */
  credentialsFor(role: SeedRole): Promise<Pick<GitContext, "token" | "credentials">>;
  /**
   * `UPDATE repository_seed_jobs … WHERE planned_result_sha IS NULL`. False when no row matched.
   */
  persistPlan(plan: SeedPlan): Promise<boolean>;
  /**
   * Makes the target's remote collaborators match the approved recipients, and throws unless nobody
   * else can read it. Runs before the first push of every attempt.
   */
  confirmCollaborators(): Promise<void>;
  /**
   * Throws `SeedRecipientsChangedError` unless the target still has exactly the approved recipients. Runs right
   * before each push of the source's work.
   */
  confirmRecipients(): Promise<void>;
  /** The pull request with this number in the target repo. GitHub only. */
  getPullRequest(number: number): Promise<SeedPullRequest>;
  /** Pull requests in any state from `head` in the target repo itself into `base`. GitHub only. */
  findPullRequests(head: string, base: string): Promise<SeedPullRequest[]>;
  openPullRequest(input: { head: string; base: string; title: string; body: string }): Promise<SeedPullRequest>;
  /** `update_repository_metadata_with_lease`. False when the lease is no longer held. */
  updateMetadata(metadata: SeedMetadata): Promise<boolean>;
}

export interface SeedRepoContext {
  /** Parent of the per-attempt scratch directories (`/work/jobs`). */
  jobsDir: string;
  remote?: RemoteConfig;
  signal?: AbortSignal;
  /** Throws once the target's lease is lost or about to expire. Called around every remote write. */
  assertHeld?: () => void;
  gitLog?: GitLogger;
  log?: (event: { msg: string } & Record<string, unknown>) => void;
  /** Frees disk after ENOSPC. The worker evicts its template cache. */
  onDiskFull?: () => Promise<void>;
  testOnly?: {
    git?: GitTestHooks;
    /** Runs after each step. Throwing here simulates a crash at that boundary. */
    afterStep?: (step: SeedStep) => void | Promise<void>;
  };
}

export type SeedStep = "plan" | "collaborators" | "backup" | "push" | "pr_branch" | "metadata";

export type SeedStatus =
  | "completed"
  | "skipped_unchanged"
  | "pr_opened"
  | "pr_merged_modified"
  | "target_diverged"
  | "handout_conflict"
  | "cancelled"
  | "failed";

/** The target's students are no longer exactly the ones the instructor approved. Nothing may be pushed to them. */
export class SeedRecipientsChangedError extends Error {
  constructor() {
    super("target_membership_changed");
    this.name = "SeedRecipientsChangedError";
  }
}

export interface SeedOutcome {
  status: SeedStatus;
  /** For the job row's `error` column. Set on every status that isn't a success. */
  error?: string;
  resultSha?: string;
  plannedTreeSha?: string;
  targetBranch?: string;
  /** Set only when nothing was pushed but a submission must still be ordered. */
  seedOrderedAt?: string;
  pullRequest?: { number: number; url: string };
  /** True when the seed's pull request was discovered closed without merging. */
  prClosedWithoutMerge?: boolean;
  /** The caller should call `enqueue_post_seed_handout_sync` after it releases the lease. */
  needsHandoutSync: boolean;
}

export const seedPrBranch = (jobId: number) => validateTransitionBranch(`import/split-job-${jobId}`);
export const seedBackupBranch = (jobId: number) => validateTransitionBranch(`archive/pre-split-job-${jobId}`);

/** `import/<slug>` for a login or group name. `jobId` is added when another job has the plain name. */
export function importBranchFor(sourceName: string, jobId: number, disambiguate: boolean): string {
  let slug = sourceName
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 80)
    .replace(/^-+|-+$/g, "");
  // `import/split-job-*` belongs to the protected-branch fallback.
  if (slug === "" || slug.startsWith("split-job-")) slug = slug === "" ? "source" : `student-${slug}`;
  return validateTransitionBranch(`import/${slug}${disambiguate ? `-job-${jobId}` : ""}`);
}

export async function seedRepo(input: SeedRepoInput, deps: SeedRepoDeps, ctx: SeedRepoContext): Promise<SeedOutcome> {
  const { job } = input;
  if (!Number.isSafeInteger(job.id) || job.id < 1) {
    throw new InvalidSyncInputError("seed job id", String(job.id), "must be a positive integer");
  }
  if (!job.source_sha) {
    throw new InvalidSyncInputError("source_sha", String(job.source_sha), "is missing, so no commit was approved");
  }
  const sourceSha = validateSha(job.source_sha, "source sha");
  const dir = `${validateLocalPath(ctx.jobsDir, "jobs dir")}/${job.id}-${crypto.randomUUID()}`;
  try {
    await Deno.mkdir(dir, { recursive: true });
    const seeder = new Seeder(input, deps, ctx, dir);
    await runGitChecked({ op: "init", gitDir: dir }, seeder.local);
    return await seeder.run(sourceSha);
  } catch (e) {
    if (e instanceof SeedRecipientsChangedError) return stop("cancelled", e.message);
    const diskFull = asDiskFullError(e);
    if (diskFull) await ctx.onDiskFull?.().catch(() => {});
    throw diskFull ?? e;
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((e) => {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    });
  }
}

/** A result decided before anything was pushed, or by what the remote already holds. */
const stop = (status: SeedStatus, error: string): SeedOutcome => ({ status, error, needsHandoutSync: false });

interface Head {
  branch: string;
  sha: string;
}

/** The commit to push, before it is written to the job row. */
interface Draft {
  commit: string;
  tree: string;
  handoutSha: string | null;
  /** The resolved handout base under `sourceSha` (saved on the plan for crash-after-plan reconstruction). */
  sourceHandoutSha: string | null;
}

class Seeder {
  readonly local: GitContext;
  readonly #contexts = new Map<SeedRole, Promise<GitContext>>();
  /** Cached fetched handout tips for this attempt so `#resolveForkHandout` queries the handout remote at most once. */
  #handoutTipsPromise?: Promise<string[] | null>;
  /** Whether the source holds nothing but the handout. Decided before the target's objects are here. */
  #sourceIsUntouched = false;
  /** The job's, or the derived one. A saved plan is rebuilt from the one saved with it, also when that is null. */
  #sourceHandoutSha: string | null;

  constructor(
    private readonly input: SeedRepoInput,
    private readonly deps: SeedRepoDeps,
    private readonly ctx: SeedRepoContext,
    private readonly gitDir: string
  ) {
    this.#sourceHandoutSha = input.job.source_handout_sha;
    this.local = {
      home: gitDir,
      signal: ctx.signal,
      remote: ctx.remote,
      log: ctx.gitLog,
      testOnly: ctx.testOnly?.git
    };
  }

  async run(sourceSha: string): Promise<SeedOutcome> {
    const { job, target } = this.input;
    const head = await lsRemoteDefaultBranch(
      { gitDir: this.gitDir, repo: target.repository },
      await this.#git("target")
    );
    if (head === null) {
      throw new GitSyncRetryableError(`${target.repository} has no default branch yet`, "git_failed");
    }
    const refused = job.planned_result_sha === null ? this.#checkApprovedHead(head) : this.#checkPlannedBranch(head);
    if (refused) return refused;

    if (job.planned_result_sha === null) {
      // The source first, while the scratch repository is empty. The two can share history, and a commit that only the
      // target has must not pass for one of the source's.
      await this.#fetch("source", sourceSha);
      this.#sourceHandoutSha ??= await this.#deriveSourceHandout(sourceSha);
      this.#sourceIsUntouched = await this.#isUntouched(sourceSha);
    }
    await this.#fetch("target", head.sha);
    return job.mode === "seed_main" ? await this.#seedMain(head, sourceSha) : await this.#importBranch(head, sourceSha);
  }

  /**
   * A seed replaces only the commit the instructor saw, or the one Pawtograder made for a new repository. An import
   * replaces nothing, but it was approved for the commit the instructor saw, too. Without one, the target was not there
   * yet, and the import goes onto whatever its members have by now.
   */
  #checkApprovedHead(head: Head): SeedOutcome | null {
    const { job, target } = this.input;
    if (job.mode === "import_branch" && job.expected_target_sha === null) return null;
    const expected = job.expected_target_sha ?? target.provisioningBaseSha;
    if (expected === null) {
      return stop(
        "target_diverged",
        `${target.repository} is at ${head.sha}, and neither an approved commit nor the one it started from is known`
      );
    }
    if (expected !== head.sha) {
      return stop("target_diverged", `${target.repository} is at ${head.sha}, not at the approved ${expected}`);
    }
    return null;
  }

  /** A saved plan is for the branch that was the default then. */
  #checkPlannedBranch(head: Head): SeedOutcome | null {
    const { job, target } = this.input;
    if (job.target_default_branch === null) return stop("failed", "the saved seed plan is incomplete");
    if (job.target_default_branch === head.branch) return null;
    return stop(
      "target_diverged",
      `the default branch of ${target.repository} changed from ${job.target_default_branch} to ${head.branch} during the seed`
    );
  }

  // -- seed_main ------------------------------------------------------------------------------

  async #seedMain(head: Head, sourceSha: string): Promise<SeedOutcome> {
    const { job } = this.input;
    if (job.planned_result_sha !== null) return await this.#resumeMain(head, sourceSha, job.planned_result_sha);

    const [sourceTree, targetTree] = [await this.#tree(sourceSha), await this.#tree(head.sha)];
    if (sourceTree === targetTree && this.#sourceIsUntouched) {
      return {
        status: "skipped_unchanged",
        resultSha: head.sha,
        plannedTreeSha: targetTree,
        ...(job.trigger_submission ? { seedOrderedAt: new Date().toISOString() } : {}),
        needsHandoutSync: false
      };
    }

    const draft = await this.#draftMain(head.sha, sourceSha, sourceTree);
    if ("status" in draft) return draft;
    const plan: SeedPlan = {
      source_sha: sourceSha,
      source_handout_sha: draft.sourceHandoutSha,
      expected_target_sha: head.sha,
      effective_handout_sha: draft.handoutSha,
      planned_result_sha: draft.commit,
      planned_tree_sha: draft.tree,
      backup_branch: (await this.#needsBackup(head.sha, sourceSha)) ? seedBackupBranch(job.id) : null,
      target_branch: head.branch,
      target_default_branch: head.branch,
      seed_ordered_at: new Date().toISOString()
    };
    await this.#persist(plan);
    return await this.#pushMain(head, plan);
  }

  /**
   * Chooses the files and parents. In fork mode the handout's commits are part of the history, so a
   * commit that descends from handout H2 but holds H1's files would make GitHub's fork sync believe
   * H2 is already merged. The H1 to H2 change is therefore merged into the files, or the seed stops.
   */
  async #draftMain(targetSha: string, sourceSha: string, sourceTree: string): Promise<Draft | SeedOutcome> {
    const { target, forkMode } = this.input;
    const recordedFrom = this.#sourceHandoutSha;
    // The handout it started from is still its handout only while nothing was synced or copied into it. A later sync whose
    // handout could not be verified leaves it unknown.
    const neverSynced = target.syncedRepoSha === null || target.syncedRepoSha === target.provisioningBaseSha;
    const recordedTo = target.verifiedHandoutSha ?? (neverSynced ? target.provisioningHandoutSha : null);
    let tree = sourceTree;
    let sourceHandoutSha = recordedFrom;
    let handoutSha = recordedFrom;
    if (forkMode && !(await isAncestor(this.gitDir, targetSha, sourceSha, this.local))) {
      if (recordedFrom === null || recordedTo === null) {
        return stop(
          "handout_conflict",
          "the handout revision of the source or the target is unknown, so handout changes could be reverted"
        );
      }
      if (!(await this.#fetchHandout(recordedFrom)) || !(await this.#fetchHandout(recordedTo))) {
        return stop("handout_conflict", `handout revision ${recordedFrom} or ${recordedTo} can't be fetched`);
      }
      // Verify the newest handout commit actually present in BOTH the source and target histories before choosing
      // the merge base: either fork may have synced or merged a newer handout outside Pawtograder (including a
      // handout commit that reverted an earlier handout change).
      const from = await this.#resolveForkHandout(sourceSha, recordedFrom);
      if (from === null) {
        return stop(
          "handout_conflict",
          "the source fork's actual handout history could not be verified, so handout changes could be reverted"
        );
      }
      const to = await this.#resolveForkHandout(targetSha, recordedTo);
      if (to === null) {
        return stop(
          "handout_conflict",
          "the target fork's actual handout history could not be verified, so handout changes could be reverted"
        );
      }
      sourceHandoutSha = from;
      handoutSha = from;
      // A source already past the target's actual handout holds the newer files. Nothing would be reverted.
      if (from !== to && !(await isAncestor(this.gitDir, to, from, this.local))) {
        if (!(await isAncestor(this.gitDir, from, to, this.local))) {
          return stop("handout_conflict", handoutConflict(from, to));
        }
        const merged = await this.#mergeHandout(from, to, sourceSha);
        if (merged === null) return stop("handout_conflict", handoutConflict(from, to));
        tree = merged;
        handoutSha = to;
      }
    } else if (forkMode && recordedFrom !== null) {
      // Ancestor fast path in fork mode: targetSha is already an ancestor of sourceSha, so no handout merge is
      // needed, but the source may have advanced past its recorded handout outside Pawtograder. Resolve the
      // actual newest handout present in sourceSha so we do not persist stale provenance on the target.
      if (!(await this.#fetchHandout(recordedFrom))) {
        return stop("handout_conflict", `handout revision ${recordedFrom} can't be fetched`);
      }
      const from = await this.#resolveForkHandout(sourceSha, recordedFrom);
      if (from === null) {
        return stop(
          "handout_conflict",
          "the source fork's actual handout history could not be verified, so handout provenance could be stale"
        );
      }
      sourceHandoutSha = from;
      handoutSha = from;
    }
    return {
      commit: await this.#commitMain(targetSha, sourceSha, sourceTree, tree),
      tree,
      handoutSha,
      sourceHandoutSha
    };
  }

  /**
   * Fetches the handout repository tips once per attempt and includes both sides' verified local
   * handout commits so a handout branch reset/rewrite cannot hide an intermediate handout revision
   * (e.g. H2 under a target's verified H3 that reverted H2). Returns null if the handout remote
   * cannot be read.
   */
  #getHandoutTips(): Promise<string[] | null> {
    this.#handoutTipsPromise ??= (async () => {
      const tips: string[] = [];
      if (this.input.handoutRepository !== null) {
        let head: Head | null;
        try {
          head = await lsRemoteDefaultBranch(
            { gitDir: this.gitDir, repo: this.input.handoutRepository },
            await this.#git("handout")
          );
        } catch (e) {
          if (e instanceof GitSyncError && e.kind === "unfetchable") return null;
          throw e;
        }
        if (head !== null) {
          if (!(await this.#fetchHandout(head.sha))) return null;
          tips.push(head.sha);
        }
      }
      if (this.input.latestHandoutSha !== null && !tips.includes(this.input.latestHandoutSha)) {
        if (await this.#fetchHandout(this.input.latestHandoutSha)) {
          tips.push(this.input.latestHandoutSha);
        }
      }
      // If neither the handout remote nor latestHandoutSha provided a tip, keep `tips` empty so
      // `#resolveForkHandout` fails closed rather than trusting recorded lower bounds alone.
      if (tips.length === 0) return tips;
      for (const c of [
        this.#sourceHandoutSha,
        this.input.target.verifiedHandoutSha,
        this.input.target.provisioningHandoutSha
      ]) {
        if (c !== null && !tips.includes(c) && (await this.#has(c))) {
          tips.push(c);
        }
      }
      return tips;
    })();
    return this.#handoutTipsPromise;
  }

  /**
   * Returns the unique newest handout commit actually present in `commitSha` (at least `recordedLowerBound`), or
   * `null` when the fork's handout history is ambiguous or cannot be verified cleanly.
   */
  async #resolveForkHandout(commitSha: string, recordedLowerBound: string): Promise<string | null> {
    if (!(await isAncestor(this.gitDir, recordedLowerBound, commitSha, this.local))) return null;
    const tips = await this.#getHandoutTips();
    if (tips === null) return null;
    if (tips.length === 0) {
      return commitSha === recordedLowerBound ? recordedLowerBound : null;
    }

    const found = new Set<string>([recordedLowerBound]);
    const visited = new Set<string>();
    const searchFrom = async (tip: string): Promise<void> => {
      if (visited.has(tip)) return;
      visited.add(tip);
      if (await isAncestor(this.gitDir, tip, recordedLowerBound, this.local)) return;
      if (await isAncestor(this.gitDir, tip, commitSha, this.local)) {
        found.add(tip);
        return;
      }
      const listResult = await runGitChecked(
        { op: "rev-list", gitDir: this.gitDir, include: tip, exclude: recordedLowerBound, firstParent: true },
        this.local
      );
      const firstParents = new TextDecoder()
        .decode(listResult.stdout)
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      let lo = 0;
      let hi = firstParents.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (await isAncestor(this.gitDir, firstParents[mid], commitSha, this.local)) {
          hi = mid;
        } else {
          lo = mid + 1;
        }
      }
      if (lo < firstParents.length) {
        found.add(firstParents[lo]);
      }
      const total = await revListCount(this.gitDir, tip, recordedLowerBound, this.local);
      if (total > firstParents.length) {
        for (let i = 0; i < lo; i++) {
          const parents = await this.#commitParents(firstParents[i]);
          for (let p = 1; p < parents.length; p++) {
            await searchFrom(parents[p]);
          }
        }
      }
    };

    for (const tip of tips) {
      await searchFrom(tip);
    }

    const candidates = [...found];
    const maximal: string[] = [];
    for (const c of candidates) {
      let dominated = false;
      for (const other of candidates) {
        if (other !== c && (await isAncestor(this.gitDir, c, other, this.local))) {
          dominated = true;
          break;
        }
      }
      if (!dominated) maximal.push(c);
    }
    return maximal.length === 1 ? maximal[0] : null;
  }

  async #commitParents(commit: string): Promise<string[]> {
    const result = await runGitChecked(
      { op: "cat-file", gitDir: this.gitDir, object: commit, mode: "commit" },
      this.local
    );
    const header = new TextDecoder().decode(result.stdout).split("\n\n", 1)[0];
    return header
      .split("\n")
      .filter((line) => line.startsWith("parent "))
      .map((line) => line.slice("parent ".length).trim());
  }

  async #commitMain(targetSha: string, sourceSha: string, sourceTree: string, tree: string): Promise<string> {
    const contained = tree === sourceTree && (await isAncestor(this.gitDir, targetSha, sourceSha, this.local));
    const commit = await this.#commit(tree, contained ? [sourceSha] : [targetSha, sourceSha], sourceSha, true);
    if (!(await isAncestor(this.gitDir, targetSha, commit, this.local))) {
      throw new GitSyncError("the seed commit does not descend from the target head", "git_failed", false);
    }
    return commit;
  }

  async #resumeMain(head: Head, sourceSha: string, planned: string): Promise<SeedOutcome> {
    const { job, target } = this.input;
    const expected = job.expected_target_sha;
    const plannedTree = job.planned_tree_sha;
    if (expected === null || plannedTree === null) return stop("failed", "the saved seed plan is incomplete");
    const saved = {
      planned_result_sha: planned,
      planned_tree_sha: plannedTree,
      effective_handout_sha: job.effective_handout_sha
    };

    // Before the landed check: merging the pull request also puts the planned commit on the branch,
    // but only the merge commit's files say whether someone edited the pull request first.
    const pr = await this.#findPr(head.branch);
    const mismatch = pr && this.#prMismatch(pr, head.branch);
    if (mismatch) return mismatch;
    if (pr?.merged) return await this.#reconcileMergedPr(pr, head, saved);
    // Nor does the planned commit count while the pull request is open or was closed: a person decides, as the webhook
    // and the sweep see it too.
    if (pr) return this.#unmergedPr(pr);
    if (await this.#wasAt(planned, head.sha)) {
      const observedHead = await this.#verifyCommitOnDefaultBranch(head.branch, planned);
      if (typeof observedHead !== "string") return observedHead;
      return await this.#finishMain(planned, observedHead, saved);
    }
    if (head.sha !== expected) {
      return stop("target_diverged", `${target.repository} moved from ${expected} to ${head.sha} during the seed`);
    }

    await this.#fetch("source", sourceSha);
    const sourceTree = await this.#tree(sourceSha);
    let tree: string | null = sourceTree;
    if (job.effective_handout_sha !== this.#sourceHandoutSha) {
      const from = this.#sourceHandoutSha;
      const to = job.effective_handout_sha;
      tree =
        from !== null && to !== null && (await this.#fetchHandout(from)) && (await this.#fetchHandout(to))
          ? await this.#mergeHandout(from, to, sourceSha)
          : null;
    }
    const rebuilt = tree === plannedTree ? await this.#commitMain(expected, sourceSha, sourceTree, tree) : null;
    if (rebuilt !== planned) return stop("failed", rebuildMismatch(planned, rebuilt));
    return await this.#pushMain(head, { ...saved, expected_target_sha: expected, backup_branch: job.backup_branch });
  }

  async #pushMain(
    head: Head,
    plan: Pick<
      SeedPlan,
      "planned_result_sha" | "planned_tree_sha" | "effective_handout_sha" | "expected_target_sha" | "backup_branch"
    >
  ): Promise<SeedOutcome> {
    const { target } = this.input;
    const git = await this.#git("target");
    const at = { gitDir: this.gitDir, repo: target.repository };
    await this.#confirmCollaborators();
    const movedBefore = await this.#checkLiveDefaultBranch(head.branch);
    if (movedBefore) return movedBefore;

    if (plan.backup_branch !== null) {
      const branch = { ...at, branch: plan.backup_branch, branchKind: "transition" as const };
      const existing = await lsRemote(branch, git);
      if (existing === null) {
        // The target's own work, so it needs no check of who receives it.
        await this.#write(() => pushRef({ ...branch, commit: plan.expected_target_sha, expect: null }, git));
      } else if (existing.sha !== plan.expected_target_sha) {
        return stop("target_diverged", `backup branch ${plan.backup_branch} already points at ${existing.sha}`);
      }
      await this.#stepDone("backup");
      const movedAfterBackup = await this.#checkLiveDefaultBranch(head.branch);
      if (movedAfterBackup) return movedAfterBackup;
    }

    try {
      await this.#pushSource({
        ...at,
        commit: plan.planned_result_sha,
        branch: head.branch,
        branchKind: "default",
        expect: plan.expected_target_sha
      });
    } catch (e) {
      if (!(e instanceof GitSyncError) || e.kind !== "protected_branch") throw e;
      if (this.input.job.git_provider !== "github") {
        return stop("failed", `${head.branch} in ${target.repository} is protected against pushes`);
      }
      return await this.#seedByPullRequest(head, plan);
    }
    await this.#stepDone("push");
    const observedHead = await this.#verifyCommitOnDefaultBranch(head.branch, plan.planned_result_sha);
    if (typeof observedHead !== "string") return observedHead;
    return await this.#finishMain(plan.planned_result_sha, observedHead, plan);
  }

  async #checkLiveDefaultBranch(expectedBranch: string): Promise<SeedOutcome | null> {
    const { target } = this.input;
    const now = await lsRemoteDefaultBranch(
      { gitDir: this.gitDir, repo: target.repository },
      await this.#git("target")
    );
    if (now === null) {
      return stop("target_diverged", `${target.repository} has no default branch anymore`);
    }
    if (now.branch !== expectedBranch) {
      return stop(
        "target_diverged",
        `the default branch of ${target.repository} changed from ${expectedBranch} to ${now.branch} during the seed`
      );
    }
    return null;
  }

  /**
   * Verifies that `expectedBranch` is still the target's live default branch and `commitSha` is on its first-parent
   * history. Returns the observed default-branch head SHA, or `target_diverged`.
   */
  async #verifyCommitOnDefaultBranch(expectedBranch: string, commitSha: string): Promise<string | SeedOutcome> {
    const now = await lsRemoteDefaultBranch(
      { gitDir: this.gitDir, repo: this.input.target.repository },
      await this.#git("target")
    );
    if (now?.branch === expectedBranch) await this.#fetch("target", now.sha);
    if (now?.branch !== expectedBranch || !(await this.#wasAt(commitSha, now.sha))) {
      const where = now ? `${now.branch} at ${now.sha}` : "the default branch";
      return stop("target_diverged", `the seed commit ${commitSha} is not on ${where}`);
    }
    return now.sha;
  }

  /** Records the seed on the target's row, unless an earlier attempt already did. */
  async #finishMain(
    resultSha: string,
    headSha: string,
    plan: Pick<SeedPlan, "planned_tree_sha" | "effective_handout_sha">
  ): Promise<SeedOutcome> {
    const { target, latestHandoutSha } = this.input;
    const handoutSha = plan.effective_handout_sha;
    const desiredHandoutSha = handoutSha !== null && handoutSha === latestHandoutSha ? handoutSha : null;
    // `synced_repo_sha` at or past the seed means the metadata was written, and a handout sync may
    // have moved it on since. Writing it again would undo that sync.
    const recorded =
      target.syncedRepoSha !== null &&
      (await this.#contains(target.syncedRepoSha, headSha)) &&
      (await this.#contains(resultSha, target.syncedRepoSha));
    if (!recorded) {
      if (!(await this.deps.updateMetadata({ syncedRepoSha: resultSha, handoutSha, desiredHandoutSha }))) {
        throw new GitSyncRetryableError("the repository lease was lost before the sync state was saved", "git_failed");
      }
      await this.#stepDone("metadata");
    }
    return {
      status: "completed",
      resultSha,
      plannedTreeSha: plan.planned_tree_sha,
      needsHandoutSync: desiredHandoutSha === null
    };
  }

  // -- Protected default branch ---------------------------------------------------------------

  async #seedByPullRequest(
    head: Head,
    plan: Pick<SeedPlan, "planned_result_sha" | "planned_tree_sha" | "effective_handout_sha">
  ): Promise<SeedOutcome> {
    const { job, source, target } = this.input;
    const known = await this.#findPr(head.branch);
    const mismatch = known && this.#prMismatch(known, head.branch);
    if (mismatch) return mismatch;
    if (known?.merged) return await this.#reconcileMergedPr(known, head, plan);
    if (known) return this.#unmergedPr(known);

    const branch = {
      gitDir: this.gitDir,
      repo: target.repository,
      branch: seedPrBranch(job.id),
      branchKind: "transition" as const
    };
    const existing = await lsRemote(branch, await this.#git("target"));
    if (existing === null) {
      await this.#pushSource({ ...branch, commit: plan.planned_result_sha, expect: null });
    } else if (existing.sha !== plan.planned_result_sha) {
      return stop("target_diverged", `branch ${branch.branch} already points at ${existing.sha}`);
    }
    await this.#stepDone("pr_branch");
    const pr = await this.#write(() =>
      this.deps.openPullRequest({
        head: branch.branch,
        base: head.branch,
        title: `Start from ${source.repository}`,
        body:
          `Pawtograder made this pull request because \`${head.branch}\` doesn't accept direct pushes.\n\n` +
          `It copies the work in ${source.repository} into this repository. Merge it to start from that work.`
      })
    );
    return this.#unmergedPr(pr);
  }

  #unmergedPr(pr: SeedPullRequest): SeedOutcome {
    const pullRequest = { number: pr.number, url: pr.url };
    return pr.state === "open"
      ? { status: "pr_opened", pullRequest, needsHandoutSync: false }
      : { ...stop("failed", "Seed PR closed without merging"), pullRequest, prClosedWithoutMerge: true };
  }

  /** A pull request counts only from this job's branch in the target itself, into the default branch. */
  #prMismatch(pr: SeedPullRequest, defaultBranch: string): SeedOutcome | null {
    const { job, target } = this.input;
    if (pr.base !== defaultBranch) {
      return stop("target_diverged", `pull request ${pr.number} now merges into ${pr.base}, not into ${defaultBranch}`);
    }
    const branch = seedPrBranch(job.id);
    if (pr.headRef !== branch || pr.headRepoFullName?.toLowerCase() !== target.repository.toLowerCase()) {
      return stop("target_diverged", `pull request ${pr.number} is not from ${branch} in ${target.repository}`);
    }
    return null;
  }

  /**
   * Completes the job when the pull request's merge has the planned files and is still on the default branch. A branch
   * that was reset since the merge doesn't hold the seed, although GitHub still serves the merge commit.
   */
  async #reconcileMergedPr(
    pr: SeedPullRequest,
    head: Head,
    plan: Pick<SeedPlan, "planned_tree_sha" | "effective_handout_sha">
  ): Promise<SeedOutcome> {
    const pullRequest = { number: pr.number, url: pr.url };
    if (pr.mergeCommitSha === null) {
      throw new GitSyncRetryableError(`pull request ${pr.number} is merged but names no merge commit`, "git_failed");
    }
    await this.#fetch("target", pr.mergeCommitSha);
    if ((await this.#tree(pr.mergeCommitSha)) !== plan.planned_tree_sha) {
      return {
        ...stop("pr_merged_modified", "Seed PR was changed before it was merged"),
        resultSha: pr.mergeCommitSha,
        pullRequest
      };
    }
    // `head` was read before the pull request. Since then the merge can have landed, or been reset away.
    const now = await lsRemoteDefaultBranch(
      { gitDir: this.gitDir, repo: this.input.target.repository },
      await this.#git("target")
    );
    if (now?.branch === head.branch) await this.#fetch("target", now.sha);
    if (now?.branch !== head.branch || !(await this.#wasAt(pr.mergeCommitSha, now.sha))) {
      const where = now ? `${now.branch} at ${now.sha}` : "the default branch";
      return {
        ...stop("target_diverged", `the merge ${pr.mergeCommitSha} of pull request ${pr.number} is not on ${where}`),
        pullRequest
      };
    }
    return { ...(await this.#finishMain(pr.mergeCommitSha, now.sha, plan)), pullRequest };
  }

  /**
   * The pull request an earlier attempt recorded. Without one, an attempt may have opened it and died before that, so
   * it is searched for: a merged one wins, then an open one, then the newest. One that was closed before an
   * instructor's retry is passed over, unless somebody opened or merged it since, so that the retry opens another.
   */
  async #findPr(base: string): Promise<SeedPullRequest | null> {
    const { job } = this.input;
    if (job.git_provider !== "github") return null;
    if (job.pr_number !== null) return await this.deps.getPullRequest(job.pr_number);
    const rank = (pr: SeedPullRequest) => (pr.merged ? 2 : pr.state === "open" ? 1 : 0);
    const found = await this.deps.findPullRequests(seedPrBranch(job.id), base);
    const closedBefore = (pr: SeedPullRequest) => rank(pr) === 0 && job.pr_closed_numbers.includes(pr.number);
    return found.filter((pr) => !closedBefore(pr)).sort((a, b) => rank(b) - rank(a) || b.number - a.number)[0] ?? null;
  }

  // -- import_branch --------------------------------------------------------------------------

  async #importBranch(head: Head, sourceSha: string): Promise<SeedOutcome> {
    const { job } = this.input;
    if (job.planned_result_sha !== null) return await this.#resumeImport(head, sourceSha, job.planned_result_sha);

    if (this.#sourceIsUntouched || (await isAncestor(this.gitDir, sourceSha, head.sha, this.local))) {
      return { status: "skipped_unchanged", needsHandoutSync: false };
    }
    const draft = await this.#draftImport(head.sha, sourceSha);
    if ("status" in draft) return draft;

    const branch = await this.#pickImportBranch();
    if (branch === null) {
      return stop("target_diverged", "both names for the import branch are already in use");
    }
    await this.#persist({
      source_sha: sourceSha,
      source_handout_sha: draft.sourceHandoutSha,
      expected_target_sha: head.sha,
      effective_handout_sha: draft.handoutSha,
      planned_result_sha: draft.commit,
      planned_tree_sha: draft.tree,
      backup_branch: null,
      target_branch: branch,
      target_default_branch: head.branch,
      seed_ordered_at: new Date().toISOString()
    });
    return await this.#pushImport(branch, draft.commit, draft.tree);
  }

  /**
   * The baseline matrix. The new commit's parent in the target is always `provisioning_base_sha`,
   * which holds only the handout. `synced_repo_sha` can include the target students' own commits, and
   * a branch built on those with the source's files would delete their work when merged.
   */
  async #draftImport(targetSha: string, sourceSha: string): Promise<Draft | SeedOutcome> {
    const { job, target } = this.input;
    const tree = await this.#tree(sourceSha);
    let from = this.#sourceHandoutSha;
    const original = target.provisioningHandoutSha;
    const current = target.verifiedHandoutSha ?? original;
    const base =
      target.provisioningBaseSha !== null && (await this.#contains(target.provisioningBaseSha, targetSha))
        ? target.provisioningBaseSha
        : null;
    const asIs: Draft = { commit: sourceSha, tree, handoutSha: from, sourceHandoutSha: from };

    if (base !== null && (await isAncestor(this.gitDir, base, sourceSha, this.local))) return asIs;
    if (job.import_mode === "orphan_branch") return asIs;
    if (base === null || original === null || current === null || from === null) {
      // One commit with the same files is as good as a verified handout-only base.
      if (
        (await this.#tree(targetSha)) === tree &&
        (await revListCount(this.gitDir, targetSha, undefined, this.local)) === 1
      ) {
        return { ...asIs, commit: await this.#commit(tree, [targetSha, sourceSha], sourceSha, false) };
      }
      return stop("handout_conflict", "the target's starting commit or a handout revision could not be verified");
    }
    // When the source actually descends from its recorded handout (fork mode or direct handout merges),
    // resolve the newest handout commit reachable in sourceSha so stale DB metadata cannot pick an
    // outdated merge base and restore reverted handout changes. Check locally with `#contains` first
    // so independent template repos with matching verified handouts do not require the handout remote.
    if (await this.#contains(from, sourceSha)) {
      const resolved = await this.#resolveForkHandout(sourceSha, from);
      if (resolved === null) {
        return stop(
          "handout_conflict",
          "the source's actual handout history could not be verified, so handout changes could be reverted"
        );
      }
      from = resolved;
    }
    if (from === original || from === current) {
      return {
        commit: await this.#commit(tree, [base, sourceSha], sourceSha, false),
        tree,
        handoutSha: from,
        sourceHandoutSha: from
      };
    }

    if (!(await this.#fetchHandout(from)) || !(await this.#fetchHandout(original))) {
      return stop("handout_conflict", `handout revision ${from} or ${original} can't be fetched`);
    }
    if (!(await isAncestor(this.gitDir, from, original, this.local))) {
      return stop(
        "handout_conflict",
        `the source is on handout ${from}, which isn't the target's (${current}) or an older one; sync the target first`
      );
    }
    const merged = await this.#mergeHandout(from, original, sourceSha);
    if (merged === null) return stop("handout_conflict", handoutConflict(from, original));
    return {
      commit: await this.#commit(merged, [base, sourceSha], sourceSha, false),
      tree: merged,
      handoutSha: original,
      sourceHandoutSha: from
    };
  }

  async #resumeImport(head: Head, sourceSha: string, planned: string): Promise<SeedOutcome> {
    const { job, target } = this.input;
    const { target_branch: branch, planned_tree_sha: tree } = job;
    if (branch === null || tree === null) return stop("failed", "the saved import plan is incomplete");
    // Merged into the default branch, after which someone may have deleted the import branch.
    if (await this.#contains(planned, head.sha)) return imported(branch, planned, tree);

    const at = { gitDir: this.gitDir, repo: target.repository, branch, branchKind: "transition" as const };
    const existing = await lsRemote(at, await this.#git("target"));
    if (existing !== null) {
      await this.#fetch("target", existing.sha);
      return (await this.#contains(planned, existing.sha))
        ? imported(branch, planned, tree)
        : stop("target_diverged", `branch ${branch} points at ${existing.sha}, not at the planned ${planned}`);
    }
    await this.#fetch("source", sourceSha);
    const rebuilt = await this.#rebuildImport(sourceSha, planned, tree);
    if (rebuilt !== planned) return stop("failed", rebuildMismatch(planned, rebuilt));
    return await this.#pushImport(branch, planned, tree);
  }

  /** Doesn't re-run the matrix: the target's verified handout may have changed since the plan. */
  async #rebuildImport(sourceSha: string, planned: string, plannedTree: string): Promise<string | null> {
    if (planned === sourceSha) return sourceSha;
    const { job, target } = this.input;
    let tree: string | null = await this.#tree(sourceSha);
    const from = this.#sourceHandoutSha;
    const to = job.effective_handout_sha;
    if (tree !== plannedTree && from !== null && to !== null) {
      const fetched = (await this.#fetchHandout(from)) && (await this.#fetchHandout(to));
      tree = fetched ? await this.#mergeHandout(from, to, sourceSha) : null;
    }
    if (tree !== plannedTree) return null;
    let last: string | null = null;
    for (const parent of [target.provisioningBaseSha, job.expected_target_sha]) {
      if (parent === null || !(await this.#has(parent))) continue;
      last = await this.#commit(tree, [parent, sourceSha], sourceSha, false);
      if (last === planned) break;
    }
    return last;
  }

  async #pushImport(branch: string, commit: string, tree: string): Promise<SeedOutcome> {
    await this.#confirmCollaborators();
    await this.#pushSource({
      gitDir: this.gitDir,
      repo: this.input.target.repository,
      commit,
      branch,
      branchKind: "transition",
      expect: null
    });
    await this.#stepDone("push");
    return imported(branch, commit, tree);
  }

  /** The first free name. Nothing has been pushed yet, so an existing branch belongs to someone else. */
  async #pickImportBranch(): Promise<string | null> {
    const { job, sourceName, target } = this.input;
    const names = [
      job.target_branch === null ? importBranchFor(sourceName, job.id, false) : job.target_branch,
      importBranchFor(sourceName, job.id, true)
    ];
    for (const name of names) {
      const branch = validateTransitionBranch(name, "import branch");
      const at = { gitDir: this.gitDir, repo: target.repository, branch, branchKind: "transition" as const };
      if ((await lsRemote(at, await this.#git("target"))) === null) return branch;
    }
    return null;
  }

  // -- Shared ---------------------------------------------------------------------------------

  /**
   * The handout under the approved commit (ADR 1 §3.1). The source's verified handout counts only for its last synced
   * commit, or the one it started from when it was never synced, and for what was built on that. A commit from before a
   * sync doesn't have that handout. Its own is then known only if it is the starting commit. `synced_handout_sha` is
   * never used, because it is also written for a handout that nobody checked.
   */
  async #deriveSourceHandout(sourceSha: string): Promise<string | null> {
    const { provisioningBaseSha, provisioningHandoutSha, verifiedHandoutSha, syncedRepoSha } = this.input.source;
    const reference = syncedRepoSha ?? provisioningBaseSha;
    // Only the source's history up to `sourceSha` has been fetched, so a reference that isn't here is not an ancestor.
    if (verifiedHandoutSha !== null && reference !== null && (await this.#contains(reference, sourceSha))) {
      return verifiedHandoutSha;
    }
    return sourceSha === provisioningBaseSha ? provisioningHandoutSha : null;
  }

  /** True only when provenance proves that the source holds nothing but the handout. */
  async #isUntouched(sourceSha: string): Promise<boolean> {
    const base = this.input.source.provisioningBaseSha;
    if (base !== null) {
      if (base === sourceSha) return true;
      return (
        (await this.#has(base)) &&
        (await this.#tree(base)) === (await this.#tree(sourceSha)) &&
        (await revListCount(this.gitDir, sourceSha, base, this.local)) === 0
      );
    }
    const handout = this.#sourceHandoutSha;
    return (
      handout !== null &&
      (await this.#fetchHandout(handout)) &&
      (await this.#tree(handout)) === (await this.#tree(sourceSha))
    );
  }

  /** Whether the target's current head holds work that isn't in the source. */
  async #needsBackup(targetSha: string, sourceSha: string): Promise<boolean> {
    const { job, target } = this.input;
    if (job.backup_branch !== null) return true;
    if (targetSha === target.provisioningBaseSha) return false;
    return !(await isAncestor(this.gitDir, targetSha, sourceSha, this.local));
  }

  async #persist(plan: SeedPlan): Promise<void> {
    if (!(await this.deps.persistPlan(plan))) {
      throw new GitSyncRetryableError("another attempt saved a seed plan first", "git_failed");
    }
    await this.#stepDone("plan");
  }

  async #confirmCollaborators(): Promise<void> {
    await this.deps.confirmCollaborators();
    await this.#stepDone("collaborators");
  }

  /** One write to the target's remote: not without its lease, and not counted as done when that is lost meanwhile. */
  async #write<T>(write: () => Promise<T>): Promise<T> {
    this.ctx.assertHeld?.();
    const result = await write();
    this.ctx.assertHeld?.();
    return result;
  }

  /** Pushes a commit that holds the source's work, once the people who will be able to read it are checked again. */
  async #pushSource(request: Parameters<typeof pushRef>[0]): Promise<void> {
    const git = await this.#git("target");
    await this.deps.confirmRecipients();
    await this.#write(() => pushRef(request, git));
  }

  async #commit(tree: string, parents: string[], sourceSha: string, skipCi: boolean): Promise<string> {
    const { job, source } = this.input;
    const seconds = Math.floor(Date.parse(job.created_at) / 1000);
    if (!Number.isFinite(seconds)) throw new InvalidSyncInputError("created_at", job.created_at, "is not a date");
    // `[skip ci]` never goes on an import: fast-forwarding the default branch to it must run the grader.
    const subject = skipCi ? `Start from ${source.repository} [skip ci]` : `Import work from ${source.repository}`;
    return await commitTree(
      {
        gitDir: this.gitDir,
        tree,
        parents,
        identity: SEED_IDENTITY,
        date: `${seconds} +0000`,
        message:
          `${subject}\n\n` +
          `Pawtograder-Transition-Id: ${job.transition_id}\n` +
          `Pawtograder-Seed-Job-Id: ${job.id}\n` +
          `Pawtograder-Source-Repo: ${source.repository}\n` +
          `Pawtograder-Source-Sha: ${sourceSha}\n`
      },
      this.local
    );
  }

  /**
   * The source's files with the handout change `from` → `to` applied, or null when they can't be
   * merged. A merge git can't run counts as a conflict. A timeout or a full disk still throws.
   */
  async #mergeHandout(from: string, to: string, sourceSha: string): Promise<string | null> {
    try {
      return await mergeTreeWriteTree(this.gitDir, { mergeBase: from, ours: to, theirs: sourceSha }, this.local);
    } catch (e) {
      if (e instanceof GitSyncError && e.kind === "git_failed") return null;
      throw e;
    }
  }

  #tree(commit: string): Promise<string> {
    return revParse(this.gitDir, commit, "tree", this.local);
  }

  /** `isAncestor` for a commit that may not be here. Full histories were fetched, so absent means no. */
  async #contains(ancestor: string, descendant: string): Promise<boolean> {
    return (
      (await this.#has(ancestor)) &&
      (await this.#has(descendant)) &&
      (await isAncestor(this.gitDir, ancestor, descendant, this.local))
    );
  }

  /**
   * Whether a branch at `head` was once at `commit` itself. A merge that was reset away and came back through another
   * commit's second parent is in the history, but the branch may not have its files.
   */
  async #wasAt(commit: string, head: string): Promise<boolean> {
    return (
      (await this.#has(commit)) &&
      (await this.#has(head)) &&
      (await isFirstParentAncestor(this.gitDir, commit, head, this.local))
    );
  }

  async #has(commit: string): Promise<boolean> {
    const result = await runGit(
      { op: "cat-file", gitDir: this.gitDir, object: commit, mode: "exists", peel: "commit" },
      this.local
    );
    if (result.code === 0 && result.signal === null) return true;
    const error = classifyGitFailure(result);
    if (error !== null && error.kind !== "git_failed") throw error;
    return false;
  }

  async #git(role: SeedRole): Promise<GitContext> {
    let context = this.#contexts.get(role);
    if (!context) {
      context = this.deps.credentialsFor(role).then((credentials) => ({ ...this.local, ...credentials }));
      this.#contexts.set(role, context);
    }
    return await context;
  }

  /** Fetches full history. A shallow fetch would hide ancestors from every check above. */
  async #fetch(role: "source" | "target", sha: string): Promise<void> {
    if (await this.#has(sha)) return;
    const repo = this.input[role].repository;
    await runGitChecked(
      { op: "fetch", gitDir: this.gitDir, repo, target: { kind: "sha", sha } },
      await this.#git(role)
    );
  }

  /** False when the handout repository no longer serves the revision. */
  async #fetchHandout(sha: string): Promise<boolean> {
    if (await this.#has(sha)) return true;
    const repo = this.input.handoutRepository;
    if (repo === null) return false;
    try {
      await runGitChecked(
        { op: "fetch", gitDir: this.gitDir, repo, target: { kind: "sha", sha } },
        await this.#git("handout")
      );
      return true;
    } catch (e) {
      if (e instanceof GitSyncError && e.kind === "unfetchable") return false;
      throw e;
    }
  }

  async #stepDone(step: SeedStep): Promise<void> {
    this.ctx.log?.({ msg: "seed step", seed_job_id: this.input.job.id, step });
    await this.ctx.testOnly?.afterStep?.(step);
  }
}

const imported = (branch: string, commit: string, tree: string): SeedOutcome => ({
  status: "completed",
  resultSha: commit,
  plannedTreeSha: tree,
  targetBranch: branch,
  needsHandoutSync: false
});

const handoutConflict = (from: string, to: string) =>
  `the source's work conflicts with the handout change from ${from} to ${to}; sync the source repository first`;

const rebuildMismatch = (planned: string, rebuilt: string | null) =>
  `the seed commit could not be rebuilt: planned ${planned}, got ${rebuilt ?? "different files"}`;

/** Whether an error from `seedRepo` would happen again on the next attempt. */
export const isFatalSeedError = (e: unknown): boolean =>
  e instanceof GitSyncTerminalError || (e instanceof GitSyncError && !e.retryable);
