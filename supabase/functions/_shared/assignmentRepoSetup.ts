/**
 * Creation of an assignment's STAFF repositories: the handout and the solution (grader) repo.
 *
 * Two callers run this code:
 *  - github-async-worker, for the `setup_handout_repo` / `setup_solution_repo` jobs that
 *    public.enqueue_assignment_repo_setup queues when an assignment is inserted. This is the
 *    normal path, and the only one that retries.
 *  - the assignment-create-handout-repo / assignment-create-solution-repo edge functions, kept as
 *    thin wrappers for the CLI, the seeding scripts and the e2e tests that call them directly.
 *
 * Both report to public.assignment_repo_setup through recordAssignmentRepoSetupEvent, so the
 * instructor sees the same state whichever path ran.
 *
 * Every step is safe to repeat. createRepo adopts a repository that already exists (and
 * regenerates one that exists but is empty), syncRepoPermissions converges, and every database
 * write sets the pointer to the same value it would set the first time. A retry after a partial
 * failure therefore finishes the job rather than duplicating it.
 *
 * The two jobs are independent and may run in either order or at the same time. The one step that
 * needs both repositories, seeding the handout file hashes, runs at the end of each job and skips
 * cleanly when its inputs are missing, so whichever job finishes second does it.
 */
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { parse } from "jsr:@std/yaml";
import {
  createRepo,
  deleteFileFromRepo,
  getDefaultBranchHeadSha,
  getFileFromRepo,
  GRADE_WORKFLOW_PATH,
  NonRetryableGitHubError,
  acquireCreateRepoLease,
  type CreateRepoLeaseHandle,
  PendingArchiveInFlightError,
  SupersededCreateRepoError,
  syncRepoPermissions,
  updateAutograderWorkflowHash
} from "./GitHubWrapper.ts";
import { resolveTemplateRepos } from "./GitHubSyncHelpers.ts";
import type { Database, Json } from "./SupabaseTypes.d.ts";
import { resolveHandoutRepoAction, type HandoutSourceAssignment } from "./handoutRepoStrategy.ts";
import { shouldSkipRealGithubForE2eFixture } from "./e2eGithubGuard.ts";
import { describeHandoutSeedResult, seedHandoutFileHashes } from "./handoutFileHashes.ts";
import { calculateTotalAutograderPoints } from "./pawtograderYmlHelpers.ts";
import type { PawtograderConfig } from "./PawtograderYml.d.ts";

export type AssignmentRepoKind = Database["public"]["Enums"]["assignment_repo_kind"];

/**
 * A setup that cannot succeed until someone changes the assignment or the course: retrying it
 * would only repeat the same answer. Extends NonRetryableGitHubError so github-async-worker sends
 * the job straight to the DLQ without tripping the org circuit breaker (the failure says nothing
 * about GitHub's health); the edge-function wrappers turn it into a 400 UserVisibleError.
 */
export class AssignmentSetupConfigError extends NonRetryableGitHubError {
  constructor(message: string) {
    super(message);
    this.name = "AssignmentSetupConfigError";
  }
}

export type AssignmentRepoSetupResult = {
  /** `ready`: the repository exists and the assignment points at it. `skipped`: nothing to create. */
  state: "ready" | "skipped";
  repo_full_name: string | null;
  /** Why a `skipped` result created nothing. */
  skip_reason?: "assignment_not_found" | "no_repositories" | "e2e_fixture" | "forgejo_handout";
  /** The edge functions' historical response body, which the CLI and scripts parse. */
  response: Record<string, unknown>;
};

export type AssignmentRepoSetupOptions = {
  adminSupabase: SupabaseClient<Database>;
  assignmentId: number;
  /**
   * When set, the assignment must belong to this class. The edge functions pass the class the
   * caller was authorized for, so an instructor of one course cannot act on another's assignment.
   */
  classId?: number;
  scope: Sentry.Scope;
  /**
   * Wraps the createRepo call. github-async-worker passes its per-org Redis limiter here, the same
   * one create_repo uses, so staff-repo creation shares the org's creation budget. It is handed the
   * org the repository is actually created in, read from the course when the job runs, so the
   * limiter can never charge a stale org from the queued message. Only createRepo
   * is wrapped: nothing inside it re-enters the limiter, which is what keeps the pattern free of
   * the Bottleneck deadlock described at the worker's create_repo case.
   */
  scheduleCreate?: <T>(org: string, fn: () => Promise<T>) => Promise<T>;
  /** Handout only: create from this repository instead of the course's configured template. */
  templateRepoOverride?: string;
  /**
   * Handout only: Forgejo handout creator passed by assignment-create-handout-repo. Kept as a
   * callback so _shared/assignmentRepoSetup.ts (and github-async-worker) stays decoupled from
   * ForgejoWrapper and forgejo-reconciler.
   */
  createForgejoHandout?: (assignment: {
    id: number;
    class_id: number;
    slug: string | null;
    repo_mode: string;
    has_autograder: boolean | null;
    classes: { slug: string | null; forgejo_org: string | null };
  }) => Promise<{ repo_name: string; org_name: string; repo_mode: string }>;
  /**
   * When set (by github-async-worker), the course's current GitHub org must match this leased org
   * (case-insensitively) before any GitHub API call runs. If the course moved to another org,
   * setup throws AssignmentRepoOrgChangedError without touching GitHub so the worker can requeue
   * under the new org's lease and circuit budget.
   */
  expectedOrg?: string;
  /**
   * Per-execution claim token held by the caller (worker or runAssignmentRepoSetup). Forwarded to
   * commit_assignment_handout_repo / commit_assignment_solution_repo so a replaced execution cannot
   * overwrite latest_template_sha or grader_repo after a newer execution took the claim.
   */
  claimToken?: string;
  /** Setup generation carried by a worker job, validated atomically with the pointer commit. */
  expectedGeneration?: number;
  /** The GitHub calls, replaceable in unit tests. Defaults to GitHubWrapper's. */
  github?: Partial<SetupGitHubCalls>;
};

/** Every GitHub call the two jobs make. */
export type SetupGitHubCalls = {
  createRepo: typeof createRepo;
  syncRepoPermissions: typeof syncRepoPermissions;
  getFileFromRepo: typeof getFileFromRepo;
  deleteFileFromRepo: typeof deleteFileFromRepo;
  getDefaultBranchHeadSha: typeof getDefaultBranchHeadSha;
  updateAutograderWorkflowHash: typeof updateAutograderWorkflowHash;
};

const REAL_GITHUB: SetupGitHubCalls = {
  createRepo,
  syncRepoPermissions,
  getFileFromRepo,
  deleteFileFromRepo,
  getDefaultBranchHeadSha,
  updateAutograderWorkflowHash
};

const runDirectly = <T>(_org: string, fn: () => Promise<T>) => fn();

async function loadAssignment(opts: AssignmentRepoSetupOptions) {
  let query = opts.adminSupabase
    .from("assignments")
    // `*` rather than an explicit column list: a long list overflows postgrest-js's select-string
    // type parser and collapses the row to GenericStringError.
    .select("*, classes(slug,github_org,forgejo_org)")
    .eq("id", opts.assignmentId);
  if (opts.classId !== undefined) query = query.eq("class_id", opts.classId);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data;
}

/** The assignment + course fields a setup job's plan depends on. */
type RepoConfigSnapshot = {
  repo_mode: string | null;
  git_provider: string | null;
  source_assignment_id: number | null;
  has_autograder: boolean | null;
  slug: string | null;
  submission_mode: string | null;
  github_org: string | null;
  class_slug: string | null;
};

function normalizeOrg(org: string | null | undefined): string | null {
  const trimmed = org?.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function snapshotOf(row: Record<string, unknown>): RepoConfigSnapshot {
  const classes = (row.classes as { slug?: string | null; github_org?: string | null } | null | undefined) ?? null;
  return {
    repo_mode: (row.repo_mode as string | null) ?? null,
    git_provider: (row.git_provider as string | null) ?? null,
    source_assignment_id: (row.source_assignment_id as number | null) ?? null,
    has_autograder: (row.has_autograder as boolean | null) ?? null,
    slug: (row.slug as string | null) ?? null,
    submission_mode: (row.submission_mode as string | null) ?? null,
    github_org: normalizeOrg(classes?.github_org),
    class_slug: classes?.slug ?? null
  };
}

/**
 * The course moved to a different GitHub organization before or during setup. Thrown so
 * github-async-worker can release its claim and requeue immediately under the new organization's
 * lease and circuit breaker without spending retry budget or creating a repo in the wrong org.
 */
export class AssignmentRepoOrgChangedError extends Error {
  readonly currentOrg: string | null;
  constructor(currentOrg: string | null) {
    super(
      currentOrg
        ? `The course's GitHub organization changed to ${currentOrg} during repository setup; replanning under the new organization`
        : "The course's GitHub organization was cleared during repository setup; retrying with the updated course settings"
    );
    this.name = "AssignmentRepoOrgChangedError";
    this.currentOrg = currentOrg;
  }
}

/**
 * A job planned its work from the assignment as it was when the job started. If the instructor
 * changed the repository configuration since, the plan is stale. Thrown as a plain (retryable)
 * error: the worker's retry re-reads the assignment and plans again; createRepo adopts whatever
 * this attempt already created.
 */
export class AssignmentRepoConfigChangedError extends Error {
  constructor() {
    super(
      "The assignment's repository settings changed while its repository was being set up; retrying with the new settings"
    );
    this.name = "AssignmentRepoConfigChangedError";
  }
}

/**
 * Re-read the assignment and its course right before an irreversible step (inside the scheduled
 * createRepo callback) and right before writing pointers back. An instructor or site admin can
 * change repository settings, slugs, or the course's GitHub org while a job waits or runs; the
 * mode-change trigger marks rows skipped when repositories are turned off, but cannot stop a job
 * already in flight.
 *  - `disabled`: repositories were turned off. Stop, write nothing.
 *  - org changed: throws AssignmentRepoOrgChangedError so the worker requeues under the new org.
 *  - other plan field changed: throws AssignmentRepoConfigChangedError so the job replans.
 */
async function recheckRepoConfig(
  opts: AssignmentRepoSetupOptions,
  planned: RepoConfigSnapshot
): Promise<"unchanged" | "disabled"> {
  const { data, error } = await opts.adminSupabase
    .from("assignments")
    .select("*, classes(slug,github_org,forgejo_org)")
    .eq("id", opts.assignmentId)
    .maybeSingle();
  if (error) throw error;
  if (!data || data.repo_mode === "none" || data.repo_mode === "no_submission") return "disabled";
  const now = snapshotOf(data as unknown as Record<string, unknown>);
  if (now.github_org !== planned.github_org) {
    throw new AssignmentRepoOrgChangedError(data.classes?.github_org ?? null);
  }
  if (JSON.stringify(now) !== JSON.stringify(planned)) throw new AssignmentRepoConfigChangedError();
  return "unchanged";
}

class SetupDisabledDuringCreateError extends Error {
  constructor() {
    super("Repositories were disabled before createRepo started");
    this.name = "SetupDisabledDuringCreateError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse and validate pawtograder.yml BEFORE writing any database pointer, and compute the total
 * autograder points from the validated structure.
 *
 * Rejects empty/non-mapping YAML, missing `gradedParts` or `submissionFiles`, and malformed nested
 * objects/numbers that would otherwise either report `ready` with a config the UI rejects or throw
 * a retryable TypeError inside calculateTotalAutograderPoints after writing `grader_repo`.
 * Preserves support for a valid config with an explicitly empty `gradedParts: []` array.
 */
export function parseAndValidateGraderConfig(
  content: string,
  repoFullName: string
): { config: Json; totalAutograderPoints: number } {
  let parsed: unknown;
  try {
    parsed = parse(content);
  } catch (yamlError) {
    throw new AssignmentSetupConfigError(
      `pawtograder.yml in ${repoFullName} is not valid YAML: ${
        yamlError instanceof Error ? yamlError.message : String(yamlError)
      }. Fix the file in the solution repository (or the course's solution template), then use Retry.`
    );
  }
  const fail = (detail: string): never => {
    throw new AssignmentSetupConfigError(
      `pawtograder.yml in ${repoFullName} is invalid (${detail}). Fix the file in the solution repository (or the course's solution template), then use Retry.`
    );
  };
  if (!isPlainObject(parsed)) {
    fail("file is empty or is not a YAML mapping");
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.gradedParts)) {
    fail("missing or non-array required field gradedParts");
  }
  const gradedParts = obj.gradedParts as unknown[];
  if (!isPlainObject(obj.submissionFiles)) {
    fail("missing or invalid required field submissionFiles");
  }
  const submissionFiles = obj.submissionFiles as Record<string, unknown>;
  if (!Array.isArray(submissionFiles.files)) {
    fail("submissionFiles.files must be an array");
  }
  if (!Array.isArray(submissionFiles.testFiles)) {
    fail("submissionFiles.testFiles must be an array");
  }
  for (let i = 0; i < gradedParts.length; i++) {
    const part = gradedParts[i];
    if (!isPlainObject(part)) {
      fail(`gradedParts[${i}] must be a YAML mapping`);
    }
    if (!Array.isArray(part.gradedUnits)) {
      fail(`gradedParts[${i}].gradedUnits must be an array`);
    }
    for (let j = 0; j < part.gradedUnits.length; j++) {
      const unit = part.gradedUnits[j];
      if (!isPlainObject(unit)) {
        fail(`gradedParts[${i}].gradedUnits[${j}] must be a YAML mapping`);
      }
      if ("locations" in unit) {
        if (unit.linearScoring !== undefined && unit.linearScoring !== null) {
          if (!isPlainObject(unit.linearScoring)) {
            fail(`gradedParts[${i}].gradedUnits[${j}].linearScoring must be a YAML mapping`);
          }
          if (
            unit.linearScoring.points !== undefined &&
            unit.linearScoring.points !== null &&
            (typeof unit.linearScoring.points !== "number" || !Number.isFinite(unit.linearScoring.points))
          ) {
            fail(`gradedParts[${i}].gradedUnits[${j}].linearScoring.points must be a finite number`);
          }
        }
        if (unit.breakPoints !== undefined && unit.breakPoints !== null) {
          if (!Array.isArray(unit.breakPoints)) {
            fail(`gradedParts[${i}].gradedUnits[${j}].breakPoints must be an array`);
          }
          if (unit.breakPoints.length > 0) {
            const firstBp = unit.breakPoints[0];
            if (!isPlainObject(firstBp)) {
              fail(`gradedParts[${i}].gradedUnits[${j}].breakPoints[0] must be a YAML mapping`);
            }
            if (
              firstBp.pointsToAward !== undefined &&
              firstBp.pointsToAward !== null &&
              (typeof firstBp.pointsToAward !== "number" || !Number.isFinite(firstBp.pointsToAward))
            ) {
              fail(`gradedParts[${i}].gradedUnits[${j}].breakPoints[0].pointsToAward must be a finite number`);
            }
          }
        }
      } else if (
        "points" in unit &&
        unit.points !== undefined &&
        unit.points !== null &&
        (typeof unit.points !== "number" || !Number.isFinite(unit.points))
      ) {
        fail(`gradedParts[${i}].gradedUnits[${j}].points must be a finite number`);
      }
    }
  }
  const totalAutograderPoints = calculateTotalAutograderPoints(obj as unknown as PawtograderConfig);
  if (!Number.isFinite(totalAutograderPoints)) {
    fail("calculated autograder points is not a finite number");
  }
  return { config: obj as Json, totalAutograderPoints };
}

/**
 * Thrown when a pointer commit discovers that another execution or setup generation replaced this
 * runner's claim before the pointer write ran. The worker treats this as superseded and archives
 * the delivery without tripping circuits or overwriting the replacement's revision.
 */
export class AssignmentRepoClaimLostError extends Error {
  constructor(kind: AssignmentRepoKind) {
    super(`Setup claim for this assignment's ${kind} repository was superseded before the pointer was committed`);
    this.name = "AssignmentRepoClaimLostError";
  }
}

/**
 * Detect GitHub primary/secondary rate-limit responses so they propagate for worker backoff/retry
 * rather than being misclassified as a non-retryable 403 repository access denial.
 */
function isGitHubRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    name?: string;
    message?: string;
    status?: unknown;
    headers?: Record<string, unknown>;
    response?: { status?: unknown; headers?: Record<string, unknown> };
  };
  const msg = (e.message ?? "").toLowerCase();
  if (
    e.name === "AggregateError" ||
    msg.includes("api rate limit exceeded") ||
    msg.includes("secondary rate limit") ||
    msg.includes("rate limit") ||
    msg.includes("abuse detection")
  ) {
    return true;
  }
  const status =
    typeof e.status === "number" ? e.status : typeof e.response?.status === "number" ? e.response.status : undefined;
  if (status === 429) return true;
  const rawHeaders = e.response?.headers ?? e.headers;
  if (rawHeaders && typeof rawHeaders === "object") {
    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined && v !== null) lowerHeaders[k.toLowerCase()] = String(v);
    }
    const remaining = parseInt(lowerHeaders["x-ratelimit-remaining"] ?? "", 10);
    const retryAfter = parseInt(lowerHeaders["retry-after"] ?? "", 10);
    if (status === 403 && ((!Number.isNaN(remaining) && remaining === 0) || !Number.isNaN(retryAfter))) {
      return true;
    }
  }
  return false;
}

function isMissingOrInaccessibleRepoError(err: unknown): boolean {
  // Never turn a transient GitHub rate-limit 403/429 into a permanent configuration error.
  if (isGitHubRateLimitError(err)) return false;
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (status === 404 || status === 401 || status === 403 || status === 422) return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /Not Found/i.test(msg) ||
    /No octokit found/i.test(msg) ||
    /File is not a file/i.test(msg) ||
    /Repository not found/i.test(msg)
  );
}

const NO_LONGER_WANTED: Omit<AssignmentRepoSetupResult, "repo_full_name"> = {
  state: "skipped",
  skip_reason: "no_repositories",
  response: { repo_name: null, org_name: null, skipped: true, repositories_disabled_during_setup: true }
};

function notFound(assignmentId: number): AssignmentRepoSetupResult {
  return {
    state: "skipped",
    repo_full_name: null,
    skip_reason: "assignment_not_found",
    response: { repo_name: null, org_name: null, skipped: true, assignment_id: assignmentId }
  };
}

/**
 * Create (or adopt) the handout repository and point the assignment at it. The behavior is the
 * one assignment-create-handout-repo always had; see the comments on each step.
 */
export async function setupHandoutRepo(opts: AssignmentRepoSetupOptions): Promise<AssignmentRepoSetupResult> {
  const { adminSupabase, assignmentId, scope } = opts;
  const scheduleCreate = opts.scheduleCreate ?? runDirectly;
  const github = { ...REAL_GITHUB, ...opts.github };

  const assignment = await loadAssignment(opts);
  if (!assignment) return notFound(assignmentId);
  const planned = snapshotOf(assignment as unknown as Record<string, unknown>);
  if (!assignment.classes.slug) {
    throw new AssignmentSetupConfigError("This course has no slug, so its repositories cannot be named.");
  }
  const handoutRepoOrg = assignment.classes.github_org;
  if (
    opts.expectedOrg &&
    assignment.git_provider !== "forgejo" &&
    assignment.repo_mode !== "none" &&
    assignment.repo_mode !== "no_submission" &&
    normalizeOrg(handoutRepoOrg) !== normalizeOrg(opts.expectedOrg)
  ) {
    if (handoutRepoOrg) throw new AssignmentRepoOrgChangedError(handoutRepoOrg);
  }
  if (
    !handoutRepoOrg &&
    assignment.git_provider !== "forgejo" &&
    assignment.repo_mode !== "none" &&
    assignment.repo_mode !== "no_submission"
  ) {
    throw new AssignmentSetupConfigError(
      "This course has no GitHub organization configured, so its repositories cannot be created."
    );
  }
  scope.setTag("repo_mode", assignment.repo_mode);

  let sourceAssignment: HandoutSourceAssignment | null = null;
  if (assignment.repo_mode === "fork_from_prior_assignment" && assignment.source_assignment_id) {
    const { data: src, error: srcError } = await adminSupabase
      .from("assignments")
      .select("id, class_id, title, has_autograder, template_repo, latest_template_sha")
      .eq("id", assignment.source_assignment_id)
      .maybeSingle();
    if (srcError) throw srcError;
    if (src) {
      sourceAssignment = src as HandoutSourceAssignment;
      // This mode adopts the SOURCE assignment's handout repo verbatim, and student repos fork
      // each student's source-assignment repo. So the two assignments share one handout, and the
      // autograder setting is a property of that shared handout -- it cannot differ between them.
      // Allowing it would leave a state that assignment-sync-autograder-workflow later refuses
      // (so every subsequent save fails), and the student forks would inherit the source's
      // grade.yml regardless of this assignment's flag.
      if ((src.has_autograder !== false) !== (assignment.has_autograder !== false)) {
        throw new AssignmentSetupConfigError(
          `This assignment forks from "${src.title}" (#${src.id}), so both share that assignment's handout ` +
            `repository and must have the same autograder setting. ` +
            `"${src.title}" has the autograder ${src.has_autograder === false ? "disabled" : "enabled"}, ` +
            `so this assignment must too. Change the autograder setting to match, or pick a different ` +
            `repository configuration so this assignment gets its own handout.`
        );
      }
    }
  }

  // Throws a plain Error for a fork whose source is missing or has no handout yet. That is left
  // retryable on purpose: the source's own handout job may simply not have finished.
  const action = resolveHandoutRepoAction(
    {
      id: assignment.id,
      class_id: assignment.class_id,
      repo_mode: assignment.repo_mode,
      source_assignment_id: assignment.source_assignment_id
    },
    sourceAssignment
  );

  if (action.kind === "noop") {
    // repo_mode in ('none', 'no_submission'). Clear template_repo so downstream consumers don't
    // try to use a stale value, and skip GitHub entirely.
    if (assignment.template_repo) {
      const { error } = await adminSupabase.from("assignments").update({ template_repo: null }).eq("id", assignmentId);
      if (error) throw error;
    }
    return {
      state: "skipped",
      repo_full_name: null,
      skip_reason: "no_repositories",
      response: { repo_name: null, org_name: null, skipped: true, repo_mode: assignment.repo_mode }
    };
  }

  if (assignment.git_provider === "forgejo") {
    if (opts.createForgejoHandout) {
      const res = await opts.createForgejoHandout(assignment);
      return {
        state: "ready",
        repo_full_name: `${res.org_name}/${res.repo_name}`,
        response: res
      };
    }
    // Called from github-async-worker (e.g. a job queued before the assignment switched to
    // Forgejo). Never create a GitHub handout for a Forgejo assignment.
    if (assignment.template_repo) {
      const [org, repo] = assignment.template_repo.split("/");
      return {
        state: "ready",
        repo_full_name: assignment.template_repo,
        response: { repo_name: repo ?? null, org_name: org ?? null, repo_mode: assignment.repo_mode }
      };
    }
    return {
      state: "skipped",
      repo_full_name: null,
      skip_reason: "forgejo_handout",
      response: { repo_name: null, org_name: null, skipped: true, git_provider: "forgejo" }
    };
  }

  if (action.kind === "inherit_from_source") {
    if ((await recheckRepoConfig(opts, planned)) === "disabled") return { ...NO_LONGER_WANTED, repo_full_name: null };
    // For fork_from_prior_assignment we don't create a new handout repo; the student repos fork
    // from each student's prior-assignment repo. We still copy the source assignment's
    // template_repo + latest_template_sha onto this assignment through commit_assignment_handout_repo
    // so the write is fenced by claim_token, generation, org/slug, and assignment config.
    const { data: inheritCommit, error } = await adminSupabase.rpc("commit_assignment_handout_repo", {
      p_assignment_id: assignmentId,
      p_class_id: assignment.class_id,
      p_repository: sourceAssignment!.template_repo!,
      p_expected_org: handoutRepoOrg!,
      p_expected_class_slug: assignment.classes.slug,
      p_expected_assignment_slug: assignment.slug ?? "",
      p_expected_repo_mode: assignment.repo_mode,
      p_expected_submission_mode: assignment.submission_mode ?? undefined,
      p_latest_template_sha: sourceAssignment!.latest_template_sha ?? undefined,
      p_claim_token: opts.claimToken,
      p_expected_generation: opts.expectedGeneration
    });
    if (error) {
      if (error.code === "23514") throw new AssignmentSetupConfigError(error.message);
      throw error;
    }
    const inheritStatus = (inheritCommit as { status?: string; current_org?: string | null } | null)?.status;
    if (inheritStatus === "not_found") return notFound(assignmentId);
    if (inheritStatus === "disabled") return { ...NO_LONGER_WANTED, repo_full_name: null };
    if (inheritStatus === "stale_claim") throw new AssignmentRepoClaimLostError("handout");
    if (inheritStatus === "org_changed") {
      throw new AssignmentRepoOrgChangedError(
        (inheritCommit as { current_org?: string | null } | null)?.current_org ?? null
      );
    }
    if (inheritStatus === "config_changed") throw new AssignmentRepoConfigChangedError();
    // Populate this assignment's autograder.workflow_sha from the inherited handout's grade.yml.
    // Without this the auto-created autograder row keeps workflow_sha = NULL and every student
    // submission is rejected with a "workflow sha mismatch" error. updateAutograderWorkflowHash
    // bulk-updates all assignments sharing this template_repo, so the source assignment is
    // unaffected (it already has the same value).
    //
    // Skipped when this assignment has no autograder: there is no submission path that checks
    // workflow_sha, and the inherited handout may legitimately have no grade.yml at all
    // (updateAutograderWorkflowHash throws in that case). Note we deliberately do NOT delete
    // grade.yml from the inherited handout -- it belongs to the source assignment, which may well
    // have an autograder of its own.
    if (sourceAssignment!.template_repo && assignment.has_autograder !== false) {
      await github.updateAutograderWorkflowHash(sourceAssignment!.template_repo);
    }
    // The solution job may have finished first and skipped seeding for want of a handout
    // revision; now that one is recorded, seed (a no-op if the solution config is not there yet).
    await seedHashes(opts, sourceAssignment!.template_repo, sourceAssignment!.latest_template_sha ?? undefined);
    return {
      state: "ready",
      repo_full_name: sourceAssignment!.template_repo,
      response: {
        repo_name: sourceAssignment!.template_repo?.split("/")[1] ?? null,
        org_name: sourceAssignment!.template_repo?.split("/")[0] ?? null,
        inherited_from_source: true,
        source_assignment_id: sourceAssignment!.id,
        repo_mode: assignment.repo_mode
      }
    };
  }

  // action.kind === "create"
  const handoutRepoName = `${assignment.classes.slug}-handout-${assignment.slug}`;
  scope.setTag("handout_repo_name", handoutRepoName);
  scope.setTag("handout_repo_org", handoutRepoOrg!);

  // An explicit override (e.g. demo-mode provisioning) wins; otherwise resolve the configured
  // handout template (per-class override -> github_org default -> hardcoded constant).
  // resolveTemplateRepos already falls back to the same constant the strategy uses as
  // action.sourceRepo, so it supersedes it for the create case. Resolve lazily so an explicit
  // override skips the extra resolve_class_template_repos round-trip.
  const sourceTemplateRepo =
    opts.templateRepoOverride ?? (await resolveTemplateRepos(adminSupabase, assignment.class_id)).handout;
  scope.setTag("source_template_repo", sourceTemplateRepo);

  // E2E fixtures (pawtograder-playground + e2e-ignore-* class) must never hit real GitHub. Return
  // before every GitHub call below. Don't persist template_repo: no repo was created, so leaving
  // it null keeps the DB honest (mirrors the noop branch above). Stub-record tests still fall
  // through (predicate returns false).
  if (
    shouldSkipRealGithubForE2eFixture({
      org: handoutRepoOrg,
      courseSlug: assignment.classes.slug,
      repoName: handoutRepoName
    })
  ) {
    return {
      state: "skipped",
      repo_full_name: null,
      skip_reason: "e2e_fixture",
      response: { repo_name: handoutRepoName, org_name: handoutRepoOrg, skipped: true, repo_mode: assignment.repo_mode }
    };
  }

  // The protect_* columns configure STUDENT repos. The staff handout repo must never require pull
  // requests / approving reviews -- that would block instructors pushing handout updates -- so
  // only carry force-push protection onto the handout (and only when configured for student
  // repos).
  const branchProtection = {
    blockForcePush: assignment.protect_block_force_push ?? true,
    requirePullRequest: false,
    requiredReviewers: 0
  };

  if ((await recheckRepoConfig(opts, planned)) === "disabled") return { ...NO_LONGER_WANTED, repo_full_name: null };
  let createdHeadSha: string | undefined;
  let handoutHeadSha: string | undefined;
  const handoutFullName = `${handoutRepoOrg}/${handoutRepoName}`;
  let createCheckedAt = new Date().toISOString();
  const createLeaseHolder: { current: CreateRepoLeaseHandle | null } = { current: null };
  const createdRepoRef: { id?: number; created?: boolean } = {};
  const compensateOrphanedHandoutRepo = async () => {
    if (createdRepoRef.created !== true || typeof createdRepoRef.id !== "number") return;
    const { error: compErr } = await adminSupabase.rpc("enqueue_github_archive_repo", {
      p_class_id: assignment.class_id,
      p_org: handoutRepoOrg!,
      p_repo: handoutRepoName,
      p_debug_id: `compensate-handout-setup-${assignmentId}`,
      p_git_provider: "github",
      p_queue_name: "async_calls",
      p_original_enqueued_at: createCheckedAt,
      p_expected_repo_id: createdRepoRef.id
    });
    if (compErr) {
      throw new Error(
        `Handout repo ${handoutRepoOrg}/${handoutRepoName} lost its assignment after creation; failed to enqueue compensating archive: ${compErr.message}`
      );
    }
  };
  try {
    try {
      createdHeadSha = await scheduleCreate(handoutRepoOrg!, async () => {
        // Capture operation timestamp and acquire a per-name creation lease BEFORE re-verifying
        // assignment ownership so any concurrent assignment deletion supersedes this create and
        // replacement assignments wait until ownership verification / compensation finishes.
        createCheckedAt = new Date().toISOString();
        createLeaseHolder.current = await acquireCreateRepoLease(
          adminSupabase,
          handoutRepoOrg!,
          handoutRepoName,
          createCheckedAt
        );
        // Revalidate inside the scheduled callback: waiting in the per-org creation limiter can
        // span seconds or minutes, during which the course org, slug, or repo_mode may change.
        if ((await recheckRepoConfig(opts, planned)) === "disabled") {
          throw new SetupDisabledDuringCreateError();
        }
        return await github.createRepo(
          handoutRepoOrg!,
          handoutRepoName,
          sourceTemplateRepo,
          {
            is_template_repo: action.isTemplateRepo,
            creation_method: "template",
            branch_protection: branchProtection,
            create_enqueued_at: createCheckedAt,
            created_repo_ref: createdRepoRef,
            ensure_create_lease: () => createLeaseHolder.current!.ensureLease(true),
            promote_create_lease: () => createLeaseHolder.current!.promoteToActive(),
            create_lease_id: createLeaseHolder.current!.leaseId,
            create_lease_signal: createLeaseHolder.current!.signal
          },
          scope
        );
      });
    } catch (err) {
      if (err instanceof SetupDisabledDuringCreateError) {
        await compensateOrphanedHandoutRepo();
        return { ...NO_LONGER_WANTED, repo_full_name: null };
      }
      if (err instanceof SupersededCreateRepoError) {
        // A newer archive for this repository name can come from another assignment sharing the
        // same handout repository being deleted; only treat setup as obsolete if THIS assignment
        // actually disabled or changed repository provisioning. Otherwise retry once contention clears.
        const configState = await recheckRepoConfig(opts, planned);
        if (configState === "disabled") {
          await compensateOrphanedHandoutRepo();
          return { ...NO_LONGER_WANTED, repo_full_name: null };
        }
        throw new PendingArchiveInFlightError(handoutFullName);
      }
      if (createdRepoRef.created === true && typeof createdRepoRef.id === "number") {
        let disabled = false;
        try {
          disabled = (await recheckRepoConfig(opts, planned)) === "disabled";
        } catch {
          disabled = false;
        }
        if (disabled) {
          await compensateOrphanedHandoutRepo();
          return { ...NO_LONGER_WANTED, repo_full_name: null };
        }
      }
      throw err;
    }
    await createLeaseHolder.current?.ensureLease(true);
    if ((await recheckRepoConfig(opts, planned)) === "disabled") {
      await compensateOrphanedHandoutRepo();
      return { ...NO_LONGER_WANTED, repo_full_name: null };
    }
    await github.syncRepoPermissions(handoutRepoOrg!, handoutRepoName, assignment.classes.slug, [], scope, {
      ...(action.studentTeamPermission ? { studentTeamPermission: action.studentTeamPermission } : {}),
      ...(createLeaseHolder.current ? { signal: createLeaseHolder.current.signal } : {})
    });
    // Branch protection is applied inside createRepo (both the fresh-create and the
    // pre-existing-repo branches), so no separate call is needed here.
    //
    // Repo-only assignments (has_autograder=false) get a handout with NO grading workflow: the stock
    // handout template ships .github/workflows/grade.yml, which would otherwise run in every student
    // repo generated from this handout and fail (there is no autograder to report to), showing
    // students a red X. Strip it here, after the repo exists -- GitHub's create-from-template API
    // copies the whole tree, so there is no way to exclude it up front.
    if (assignment.has_autograder === false) {
      await createLeaseHolder.current?.ensureLease(true);
      const { deleted, commit_sha } = await github.deleteFileFromRepo(
        handoutFullName,
        GRADE_WORKFLOW_PATH,
        "Remove autograder workflow: this assignment has no autograder",
        scope,
        undefined,
        createLeaseHolder.current?.signal
      );
      // Keep this sha: it is the FINAL handout commit, and it is created before template_repo
      // exists in the DB below. So the template-repo push webhook for it finds no assignment to
      // attribute it to and records nothing -- leaving latest_template_sha null, which gives student
      // syncs no target revision. We persist it ourselves rather than relying on that delivery.
      handoutHeadSha = commit_sha;
      // `deleted: false` means grade.yml was already gone -- the shape a RETRY takes when the delete
      // succeeded but the pointer update below then failed. Resolve the current head instead of
      // relying on a commit we cannot re-create.
      if (!deleted) {
        handoutHeadSha = await github.getDefaultBranchHeadSha(handoutFullName, scope);
        scope.setTag("recovered_stripped_handout_sha", String(!!handoutHeadSha));
      }
    } else {
      // An AUTOGRADED handout needs the pointer just as much: every commit in this repo predates the
      // `template_repo` write below, so the template-repo push webhook has no assignment to attribute
      // it to, and latest_template_sha would stay NULL. That silently disables handout-hash seeding
      // (it keys off latest_template_sha), so empty-submission detection would have nothing to
      // compare against until an instructor happened to push to the handout.
      //
      // Best-effort: creation must not fail because a head lookup did, and the pointer is
      // re-derivable from the next handout push.
      try {
        handoutHeadSha = await github.getDefaultBranchHeadSha(handoutFullName, scope);
        scope.setTag("resolved_handout_head_sha", String(!!handoutHeadSha));
      } catch (headErr) {
        scope.setTag("resolve_handout_head_failed", "true");
        Sentry.captureException(headErr, scope);
      }
      // createRepo already returned the head it left the repository at. Fall back to it rather than
      // record no revision: without one, hash seeding skips and new student repositories have no
      // target handout revision, on a row that would show ready with no Retry.
      handoutHeadSha = handoutHeadSha || createdHeadSha || undefined;
    }

    // Only persist the template_repo pointer after GitHub creation + permission sync succeed, so a
    // partial failure does not leave the assignment pointing at a repo that does not exist. For
    // pr-mode the handout IS the upstream repo (students fork it and PR back to it), so point
    // upstream_repo at the same repo here -- the github-repo-webhook PR ingestion matches
    // upstream_repo against the repo a PR targets, and handout == upstream must never drift.
    //
    // This has to happen BEFORE updateAutograderWorkflowHash below: that helper picks the
    // autograder rows to write via `.eq("template_repo", repoName)`, so calling it first matched
    // zero rows and silently left autograder.workflow_sha NULL.
    //
    // On an assignment whose release date has passed, this write is also what creates the student
    // repositories: check_assignment_for_repo_creation fires on template_repo going NULL -> value.
    // The reservation checks the assignment is still on GitHub and freezes its provider in one
    // locked transaction, writing all three pointer fields in the same statement. If it was
    // switched to Forgejo during creation, this fails and the new GitHub repo stays unreferenced.
    await createLeaseHolder.current?.ensureLease(true);
    if ((await recheckRepoConfig(opts, planned)) === "disabled") {
      await compensateOrphanedHandoutRepo();
      return { ...NO_LONGER_WANTED, repo_full_name: null };
    }
    const { data: commitData, error: pointerError } = await adminSupabase.rpc("commit_assignment_handout_repo", {
      p_assignment_id: assignmentId,
      p_class_id: assignment.class_id,
      p_repository: handoutFullName,
      p_expected_org: handoutRepoOrg!,
      p_expected_class_slug: assignment.classes.slug,
      p_expected_assignment_slug: assignment.slug ?? "",
      p_expected_repo_mode: assignment.repo_mode,
      p_expected_submission_mode: assignment.submission_mode ?? undefined,
      p_latest_template_sha: handoutHeadSha || undefined,
      p_upstream_repo: assignment.submission_mode === "pr" ? handoutFullName : undefined,
      p_claim_token: opts.claimToken,
      p_expected_generation: opts.expectedGeneration
    });
    if (pointerError) {
      Sentry.captureException(pointerError, scope);
      if (pointerError.code === "23514") throw new AssignmentSetupConfigError(pointerError.message);
      throw pointerError;
    }
    const commitStatus = (commitData as { status?: string; current_org?: string | null } | null)?.status;
    if (commitStatus === "not_found") {
      await compensateOrphanedHandoutRepo();
      return notFound(assignmentId);
    }
    if (commitStatus === "disabled") {
      await compensateOrphanedHandoutRepo();
      return { ...NO_LONGER_WANTED, repo_full_name: null };
    }
    if (commitStatus === "stale_claim") throw new AssignmentRepoClaimLostError("handout");
    if (commitStatus === "org_changed") {
      throw new AssignmentRepoOrgChangedError(
        (commitData as { current_org?: string | null } | null)?.current_org ?? null
      );
    }
    if (commitStatus === "config_changed") {
      throw new AssignmentRepoConfigChangedError();
    }
  } catch (err) {
    if (createdRepoRef.created === true && typeof createdRepoRef.id === "number") {
      if (err instanceof AssignmentRepoOrgChangedError || err instanceof AssignmentRepoConfigChangedError) {
        await compensateOrphanedHandoutRepo();
        throw err;
      }
      let disabled = false;
      let targetChanged = false;
      try {
        disabled = (await recheckRepoConfig(opts, planned)) === "disabled";
      } catch (recheckErr) {
        if (
          recheckErr instanceof AssignmentRepoOrgChangedError ||
          recheckErr instanceof AssignmentRepoConfigChangedError
        ) {
          targetChanged = true;
        }
      }
      if (disabled) {
        await compensateOrphanedHandoutRepo();
        return { ...NO_LONGER_WANTED, repo_full_name: null };
      }
      if (targetChanged) {
        await compensateOrphanedHandoutRepo();
      }
    }
    throw err;
  } finally {
    if (createLeaseHolder.current) {
      await createLeaseHolder.current.release().catch((releaseErr) => {
        console.warn("Failed to release assignment repo setup create lease:", releaseErr);
      });
    }
  }

  // updateAutograderWorkflowHash is skipped for a repo-only assignment: it reads grade.yml and
  // throws "File not found" when absent, which would fail the whole creation. Leaving
  // autograder.workflow_sha NULL is correct there, since the sha check only runs on the
  // Actions-driven submission path, which no longer exists.
  if (assignment.has_autograder !== false) {
    // Pinned to the same revision latest_template_sha now advertises, so the hash and the tree
    // students receive describe one commit.
    await github.updateAutograderWorkflowHash(handoutFullName, handoutHeadSha);
  }

  await seedHashes(opts, handoutFullName, handoutHeadSha);

  return {
    state: "ready",
    repo_full_name: handoutFullName,
    response: { repo_name: handoutRepoName, org_name: handoutRepoOrg, repo_mode: assignment.repo_mode }
  };
}

/**
 * Verify an alternate (non-canonical, non-setup-owned) grader repository before reporting it ready.
 *
 * A working manual repo is preserved (and its pawtograder.yml config / points hydrated if missing,
 * pinned to the resolved default-branch SHA and fenced by config_revision), whereas a missing repo,
 * inaccessible repo, or invalid pawtograder.yml throws AssignmentSetupConfigError with an actionable
 * recovery message instead of falsely marking the assignment ready or silently overwriting a manual
 * pointer.
 */
async function verifyAndAdoptAlternateGraderRepo(params: {
  opts: AssignmentRepoSetupOptions;
  github: SetupGitHubCalls;
  assignment: { id: number; git_provider: string | null; classes: { slug: string | null } };
  existingGraderRepo: string;
  canonicalSolutionFullName: string;
  existingConfigPresent: boolean;
  existingConfigRevision: number;
}): Promise<AssignmentRepoSetupResult> {
  const { opts, github, assignment, existingGraderRepo, canonicalSolutionFullName } = params;
  const { adminSupabase, assignmentId, scope } = opts;
  const parts = existingGraderRepo.split("/");
  const [existingOrg, existingRepo, ...extra] = parts;
  if (!existingOrg || !existingRepo || extra.length > 0) {
    throw new AssignmentSetupConfigError(
      `The configured solution repository "${existingGraderRepo}" is not a valid owner/repo name. ` +
        `Update or clear Grader repository on the Autograder page, then use Retry to set up ${canonicalSolutionFullName}.`
    );
  }

  // Never hit real GitHub for an E2E fixture repository.
  if (
    shouldSkipRealGithubForE2eFixture({
      org: existingOrg,
      courseSlug: assignment.classes.slug,
      repoName: existingRepo
    })
  ) {
    if (params.existingConfigPresent) {
      return {
        state: "ready",
        repo_full_name: existingGraderRepo,
        response: { repo_name: existingRepo, org_name: existingOrg, already_configured: true }
      };
    }
    return {
      state: "skipped",
      repo_full_name: existingGraderRepo,
      skip_reason: "e2e_fixture",
      response: { repo_name: existingRepo, org_name: existingOrg, skipped: true, already_configured: true }
    };
  }

  const inaccessibleError = (err: unknown) =>
    new AssignmentSetupConfigError(
      `The configured solution repository "${existingGraderRepo}" could not be read from GitHub ` +
        `(${err instanceof Error ? err.message : String(err)}). Ensure "${existingGraderRepo}" exists with a valid ` +
        `pawtograder.yml and is accessible to Pawtograder, or clear/update Grader repository on the Autograder page ` +
        `and use Retry to create the canonical repository "${canonicalSolutionFullName}".`
    );

  // When hydrating a missing config, resolve the default-branch SHA FIRST and pass it as `ref`
  // when reading pawtograder.yml so the config, points, and stored latest_autograder_sha always
  // describe the exact same commit. If no SHA is available, do not advance latest_autograder_sha.
  let altHeadSha: string | undefined;
  if (!params.existingConfigPresent) {
    try {
      altHeadSha = await github.getDefaultBranchHeadSha(existingGraderRepo, scope);
    } catch (headErr) {
      if (isMissingOrInaccessibleRepoError(headErr)) {
        throw inaccessibleError(headErr);
      }
      throw headErr;
    }
  }

  let fileContent: string;
  try {
    const file = await github.getFileFromRepo(existingGraderRepo, "pawtograder.yml", scope, altHeadSha || undefined);
    fileContent = file.content;
  } catch (err) {
    if (isMissingOrInaccessibleRepoError(err)) {
      throw inaccessibleError(err);
    }
    throw err;
  }

  const { config, totalAutograderPoints } = parseAndValidateGraderConfig(fileContent, existingGraderRepo);

  if (!params.existingConfigPresent) {
    const { data: hydrateData, error: hydrateError } = await adminSupabase.rpc("apply_autograder_solution_config", {
      p_assignment_id: assignmentId,
      p_grader_repo: existingGraderRepo,
      p_config: config,
      p_autograder_points: totalAutograderPoints,
      p_latest_autograder_sha: altHeadSha || undefined,
      p_expected_config_revision: params.existingConfigRevision,
      p_advance_sha: Boolean(altHeadSha)
    });
    if (hydrateError) {
      Sentry.captureException(hydrateError, scope);
      throw hydrateError;
    }
    const hydrateStatus = (hydrateData as { status?: string } | null)?.status;
    if (hydrateStatus === "not_found") return notFound(assignmentId);
    if (hydrateStatus === "repo_mismatch") throw new AssignmentRepoConfigChangedError();
    if (hydrateStatus === "stale_revision") {
      // Another writer (e.g. a push webhook or manual save) updated this autograder row while we
      // read GitHub. Re-read the winning state before reporting ready.
      const { data: winning, error: winningError } = await adminSupabase
        .from("autograder")
        .select("grader_repo, config")
        .eq("id", assignmentId)
        .maybeSingle();
      if (winningError) throw winningError;
      if (!winning) return notFound(assignmentId);
      if (winning.grader_repo !== existingGraderRepo || winning.config === null || winning.config === undefined) {
        throw new AssignmentRepoConfigChangedError();
      }
    }
    if (assignment.git_provider !== "forgejo") {
      const { data: handoutTarget, error: handoutTargetError } = await adminSupabase
        .from("assignments")
        .select("template_repo, latest_template_sha")
        .eq("id", assignmentId)
        .maybeSingle();
      if (handoutTargetError) throw handoutTargetError;
      await seedHashes(opts, handoutTarget?.template_repo ?? null, handoutTarget?.latest_template_sha ?? undefined);
    }
  }

  return {
    state: "ready",
    repo_full_name: existingGraderRepo,
    response: { repo_name: existingRepo, org_name: existingOrg, already_configured: true }
  };
}

/**
 * Re-read the current autograder pointer, config presence, and config_revision together before
 * hydrating an alternate repository discovered on a fallback path.
 */
async function adoptCurrentAlternateGraderRepo(params: {
  opts: AssignmentRepoSetupOptions;
  github: SetupGitHubCalls;
  assignment: { id: number; git_provider: string | null; classes: { slug: string | null } };
  canonicalSolutionFullName: string;
}): Promise<AssignmentRepoSetupResult> {
  const { data: current, error: currentError } = await params.opts.adminSupabase
    .from("autograder")
    .select("grader_repo, config, config_revision")
    .eq("id", params.opts.assignmentId)
    .maybeSingle();
  if (currentError) throw currentError;
  if (!current) return notFound(params.opts.assignmentId);
  if (!current.grader_repo || current.grader_repo === params.canonicalSolutionFullName) {
    throw new AssignmentRepoConfigChangedError();
  }
  return await verifyAndAdoptAlternateGraderRepo({
    opts: params.opts,
    github: params.github,
    assignment: params.assignment,
    existingGraderRepo: current.grader_repo,
    canonicalSolutionFullName: params.canonicalSolutionFullName,
    existingConfigPresent: current.config !== null && current.config !== undefined,
    existingConfigRevision: current.config_revision ?? 0
  });
}

/**
 * Create (or adopt) the solution repository, then point the autograder at it.
 *
 * The pointer is written LAST, in one atomic transaction with the validated config, points and head
 * sha. Once the pointer is visible to webhooks, we re-check whether the default branch advanced
 * during setup and reconcile through the shared revision-guarded metadata RPC before reporting ready.
 */
export async function setupSolutionRepo(opts: AssignmentRepoSetupOptions): Promise<AssignmentRepoSetupResult> {
  const { adminSupabase, assignmentId, scope } = opts;
  const scheduleCreate = opts.scheduleCreate ?? runDirectly;
  const github = { ...REAL_GITHUB, ...opts.github };

  const assignment = await loadAssignment(opts);
  if (!assignment) return notFound(assignmentId);
  const planned = snapshotOf(assignment as unknown as Record<string, unknown>);
  if (assignment.repo_mode === "none" || assignment.repo_mode === "no_submission") {
    return {
      state: "skipped",
      repo_full_name: null,
      skip_reason: "no_repositories",
      response: { repo_name: null, org_name: null, skipped: true, repo_mode: assignment.repo_mode }
    };
  }
  if (!assignment.classes.slug) {
    throw new AssignmentSetupConfigError("This course has no slug, so its repositories cannot be named.");
  }
  const solutionRepoOrg = assignment.classes.github_org;
  if (opts.expectedOrg && normalizeOrg(solutionRepoOrg) !== normalizeOrg(opts.expectedOrg)) {
    if (solutionRepoOrg) throw new AssignmentRepoOrgChangedError(solutionRepoOrg);
  }
  if (!solutionRepoOrg) {
    throw new AssignmentSetupConfigError(
      "This course has no GitHub organization configured, so its repositories cannot be created."
    );
  }
  const solutionRepoName = `${assignment.classes.slug}-solution-${assignment.slug}`;
  const solutionFullName = `${solutionRepoOrg}/${solutionRepoName}`;
  scope.setTag("solution_repo", solutionFullName);

  // An instructor (especially on a Forgejo assignment) can point the assignment at an existing
  // GitHub grader repo on the Autograder page while this background job is queued. Respect a
  // working manually configured grader_repo rather than overwriting it, but:
  //   1. A stale pointer that setup itself previously wrote (managed_repo_full_name, e.g. from
  //      before a course moved to a new org or changed slug) is replaced during recovery rather
  //      than preserved as a manual override.
  //   2. Any other alternate pointer is verified on GitHub (and its pawtograder.yml validated and
  //      hydrated if missing) before reporting ready.
  const [{ data: existingAutograder, error: existingAutograderError }, { data: setupRow, error: setupRowError }] =
    await Promise.all([
      adminSupabase
        .from("autograder")
        .select("grader_repo, config, config_revision")
        .eq("id", assignmentId)
        .maybeSingle(),
      adminSupabase
        .from("assignment_repo_setup")
        .select("managed_repo_full_name")
        .eq("assignment_id", assignmentId)
        .eq("kind", "solution")
        .maybeSingle()
    ]);
  if (existingAutograderError) throw existingAutograderError;
  if (setupRowError) throw setupRowError;

  const staleSetupOwnedRepo =
    existingAutograder?.grader_repo &&
    existingAutograder.grader_repo !== solutionFullName &&
    existingAutograder.grader_repo === setupRow?.managed_repo_full_name
      ? existingAutograder.grader_repo
      : null;

  if (existingAutograder?.grader_repo && existingAutograder.grader_repo !== solutionFullName && !staleSetupOwnedRepo) {
    return await verifyAndAdoptAlternateGraderRepo({
      opts,
      github,
      assignment,
      existingGraderRepo: existingAutograder.grader_repo,
      canonicalSolutionFullName: solutionFullName,
      existingConfigPresent: existingAutograder.config !== null && existingAutograder.config !== undefined,
      existingConfigRevision: existingAutograder.config_revision ?? 0
    });
  }

  // E2E fixtures must never hit real GitHub. The grader_repo pointer is still written: fixtures
  // and the pages they exercise key off it, and no repository exists to contradict it. The config
  // is not, since it would have to be read from GitHub.
  if (
    shouldSkipRealGithubForE2eFixture({
      org: solutionRepoOrg,
      courseSlug: assignment.classes.slug,
      repoName: solutionRepoName
    })
  ) {
    const { data: e2eCommit, error } = await adminSupabase.rpc("commit_assignment_solution_repo", {
      p_assignment_id: assignmentId,
      p_class_id: assignment.class_id,
      p_grader_repo: solutionFullName,
      p_config: null,
      p_autograder_points: null,
      p_expected_org: solutionRepoOrg,
      p_expected_class_slug: assignment.classes.slug,
      p_expected_assignment_slug: assignment.slug ?? "",
      p_expected_repo_mode: assignment.repo_mode,
      p_allow_replace_repo: staleSetupOwnedRepo ?? undefined,
      p_claim_token: opts.claimToken,
      p_expected_generation: opts.expectedGeneration
    });
    if (error) throw error;
    const e2eRes = (e2eCommit ?? {}) as {
      status?: string;
      current_org?: string | null;
      grader_repo?: string | null;
      has_config?: boolean;
    };
    if (e2eRes.status === "not_found") return notFound(assignmentId);
    if (e2eRes.status === "disabled") return { ...NO_LONGER_WANTED, repo_full_name: null };
    if (e2eRes.status === "stale_claim") throw new AssignmentRepoClaimLostError("solution");
    if (e2eRes.status === "org_changed") throw new AssignmentRepoOrgChangedError(e2eRes.current_org ?? null);
    if (e2eRes.status === "config_changed") throw new AssignmentRepoConfigChangedError();
    if (e2eRes.status === "alternate_repo" && e2eRes.grader_repo) {
      return await adoptCurrentAlternateGraderRepo({
        opts,
        github,
        assignment,
        canonicalSolutionFullName: solutionFullName
      });
    }
    return {
      state: "skipped",
      repo_full_name: solutionFullName,
      skip_reason: "e2e_fixture",
      response: { repo_name: solutionRepoName, org_name: solutionRepoOrg, skipped: true }
    };
  }

  const { solution: solutionTemplateRepo } = await resolveTemplateRepos(adminSupabase, assignment.class_id);
  scope.setTag("solution_template_repo", solutionTemplateRepo);

  if ((await recheckRepoConfig(opts, planned)) === "disabled") return { ...NO_LONGER_WANTED, repo_full_name: null };
  let headSha: string | undefined;
  let createCheckedAt = new Date().toISOString();
  const createLeaseHolder: { current: CreateRepoLeaseHandle | null } = { current: null };
  const createdRepoRef: { id?: number; created?: boolean } = {};
  const compensateOrphanedSolutionRepo = async () => {
    if (createdRepoRef.created !== true || typeof createdRepoRef.id !== "number") return;
    const { error: compErr } = await adminSupabase.rpc("enqueue_github_archive_repo", {
      p_class_id: assignment.class_id,
      p_org: solutionRepoOrg,
      p_repo: solutionRepoName,
      p_debug_id: `compensate-solution-setup-${assignmentId}`,
      p_git_provider: "github",
      p_queue_name: "async_calls",
      p_original_enqueued_at: createCheckedAt,
      p_expected_repo_id: createdRepoRef.id
    });
    if (compErr) {
      throw new Error(
        `Solution repo ${solutionRepoOrg}/${solutionRepoName} lost its assignment after creation; failed to enqueue compensating archive: ${compErr.message}`
      );
    }
  };
  let commitRes: {
    status?: string;
    current_org?: string | null;
    grader_repo?: string | null;
    has_config?: boolean;
    config_revision?: number;
    latest_autograder_sha?: string | null;
  };
  let config!: Json;
  let totalAutograderPoints = 0;
  try {
    try {
      headSha = await scheduleCreate(solutionRepoOrg, async () => {
        createCheckedAt = new Date().toISOString();
        createLeaseHolder.current = await acquireCreateRepoLease(
          adminSupabase,
          solutionRepoOrg,
          solutionRepoName,
          createCheckedAt
        );
        if ((await recheckRepoConfig(opts, planned)) === "disabled") {
          throw new SetupDisabledDuringCreateError();
        }
        return await github.createRepo(
          solutionRepoOrg,
          solutionRepoName,
          solutionTemplateRepo,
          {
            create_enqueued_at: createCheckedAt,
            created_repo_ref: createdRepoRef,
            ensure_create_lease: () => createLeaseHolder.current!.ensureLease(true),
            promote_create_lease: () => createLeaseHolder.current!.promoteToActive(),
            create_lease_id: createLeaseHolder.current!.leaseId,
            create_lease_signal: createLeaseHolder.current!.signal
          },
          scope
        );
      });
    } catch (err) {
      if (err instanceof SetupDisabledDuringCreateError) {
        await compensateOrphanedSolutionRepo();
        return { ...NO_LONGER_WANTED, repo_full_name: null };
      }
      if (err instanceof SupersededCreateRepoError) {
        // A newer archive for this repository name can come from another assignment sharing the
        // same solution repository being deleted; only treat setup as obsolete if THIS assignment
        // actually disabled or changed repository provisioning. Otherwise retry once contention clears.
        const configState = await recheckRepoConfig(opts, planned);
        if (configState === "disabled") {
          await compensateOrphanedSolutionRepo();
          return { ...NO_LONGER_WANTED, repo_full_name: null };
        }
        throw new PendingArchiveInFlightError(solutionFullName);
      }
      if (createdRepoRef.created === true && typeof createdRepoRef.id === "number") {
        let disabled = false;
        try {
          disabled = (await recheckRepoConfig(opts, planned)) === "disabled";
        } catch {
          disabled = false;
        }
        if (disabled) {
          await compensateOrphanedSolutionRepo();
          return { ...NO_LONGER_WANTED, repo_full_name: null };
        }
      }
      throw err;
    }
    await createLeaseHolder.current?.ensureLease(true);
    if ((await recheckRepoConfig(opts, planned)) === "disabled") {
      await compensateOrphanedSolutionRepo();
      return { ...NO_LONGER_WANTED, repo_full_name: null };
    }
    await github.syncRepoPermissions(
      solutionRepoOrg,
      solutionRepoName,
      assignment.classes.slug,
      [],
      scope,
      createLeaseHolder.current ? { signal: createLeaseHolder.current.signal } : undefined
    );

    // Read, validate, and score pawtograder.yml BEFORE writing grader_repo or config, pinned to the
    // commit createRepo left so the config and sha describe one tree.
    const graderConfig = await github.getFileFromRepo(solutionFullName, "pawtograder.yml", scope, headSha || undefined);
    const parsedConfig = parseAndValidateGraderConfig(graderConfig.content, solutionFullName);
    config = parsedConfig.config;
    totalAutograderPoints = parsedConfig.totalAutograderPoints;
    scope.setTag("total_autograder_points", totalAutograderPoints.toString());

    await createLeaseHolder.current?.ensureLease(true);
    if ((await recheckRepoConfig(opts, planned)) === "disabled") {
      await compensateOrphanedSolutionRepo();
      return { ...NO_LONGER_WANTED, repo_full_name: null };
    }

    // Atomically verify claim_token, generation, course org/slug and assignment config, enforce
    // alternate-pointer preservation and revision guard, and commit grader_repo + config +
    // latest_autograder_sha + autograder_points in a single database transaction.
    const { data: commitData, error: pointerError } = await adminSupabase.rpc("commit_assignment_solution_repo", {
      p_assignment_id: assignmentId,
      p_class_id: assignment.class_id,
      p_grader_repo: solutionFullName,
      p_config: config,
      p_autograder_points: totalAutograderPoints,
      p_latest_autograder_sha: headSha || undefined,
      p_expected_org: solutionRepoOrg,
      p_expected_class_slug: assignment.classes.slug,
      p_expected_assignment_slug: assignment.slug ?? "",
      p_expected_repo_mode: assignment.repo_mode,
      p_allow_replace_repo: staleSetupOwnedRepo ?? undefined,
      p_claim_token: opts.claimToken,
      p_expected_generation: opts.expectedGeneration
    });
    if (pointerError) {
      Sentry.captureException(pointerError, scope);
      throw pointerError;
    }
    commitRes = (commitData ?? {}) as typeof commitRes;
    if (commitRes.status === "not_found") {
      await compensateOrphanedSolutionRepo();
      return notFound(assignmentId);
    }
    if (commitRes.status === "disabled") {
      await compensateOrphanedSolutionRepo();
      return { ...NO_LONGER_WANTED, repo_full_name: null };
    }
    if (commitRes.status === "stale_claim") throw new AssignmentRepoClaimLostError("solution");
    if (commitRes.status === "org_changed") {
      throw new AssignmentRepoOrgChangedError(commitRes.current_org ?? null);
    }
    if (commitRes.status === "config_changed") {
      throw new AssignmentRepoConfigChangedError();
    }
  } catch (err) {
    if (createdRepoRef.created === true && typeof createdRepoRef.id === "number") {
      if (err instanceof AssignmentRepoOrgChangedError || err instanceof AssignmentRepoConfigChangedError) {
        await compensateOrphanedSolutionRepo();
        throw err;
      }
      let disabled = false;
      let targetChanged = false;
      try {
        disabled = (await recheckRepoConfig(opts, planned)) === "disabled";
      } catch (recheckErr) {
        if (
          recheckErr instanceof AssignmentRepoOrgChangedError ||
          recheckErr instanceof AssignmentRepoConfigChangedError
        ) {
          targetChanged = true;
        }
      }
      if (disabled) {
        await compensateOrphanedSolutionRepo();
        return { ...NO_LONGER_WANTED, repo_full_name: null };
      }
      if (targetChanged) {
        await compensateOrphanedSolutionRepo();
      }
    }
    throw err;
  } finally {
    if (createLeaseHolder.current) {
      await createLeaseHolder.current.release().catch((releaseErr) => {
        console.warn("Failed to release assignment repo setup create lease:", releaseErr);
      });
    }
  }
  if (commitRes.status === "alternate_repo" && commitRes.grader_repo) {
    return await adoptCurrentAlternateGraderRepo({
      opts,
      github,
      assignment,
      canonicalSolutionFullName: solutionFullName
    });
  }

  // Reconcile the current GitHub default-branch head after BOTH `applied` and `superseded`:
  //  - `applied`: catches a push that landed between createRepo and the pointer write above.
  //  - `superseded`: distinguishes "a webhook already applied a newer commit" (stored SHA equals
  //    GitHub's current head -> no-op) from "a previous attempt stored an older commit before its
  //    follow-up lookup failed" (GitHub's current head differs from stored SHA -> CAS-upgrade using
  //    the RPC's returned config_revision and stored SHA so any concurrent update is preserved).
  if (commitRes.status === "applied" || commitRes.status === "superseded") {
    const storedSha =
      commitRes.status === "superseded" ? (commitRes.latest_autograder_sha ?? undefined) : headSha || undefined;
    const latestHeadSha = await github.getDefaultBranchHeadSha(solutionFullName, scope);
    if (latestHeadSha && latestHeadSha !== storedSha) {
      const latestParsed =
        latestHeadSha === headSha
          ? { config, totalAutograderPoints }
          : parseAndValidateGraderConfig(
              (await github.getFileFromRepo(solutionFullName, "pawtograder.yml", scope, latestHeadSha)).content,
              solutionFullName
            );
      scope.setTag("reconciled_post_create_solution_sha", latestHeadSha);
      scope.setTag("total_autograder_points", latestParsed.totalAutograderPoints.toString());
      const { data: reconcileData, error: reconcileError } = await adminSupabase.rpc(
        "apply_autograder_solution_config",
        {
          p_assignment_id: assignmentId,
          p_grader_repo: solutionFullName,
          p_config: latestParsed.config,
          p_autograder_points: latestParsed.totalAutograderPoints,
          p_latest_autograder_sha: latestHeadSha,
          p_expected_config_revision: commitRes.config_revision,
          p_expected_latest_autograder_sha: storedSha,
          p_require_expected_sha: true,
          p_advance_sha: true
        }
      );
      if (reconcileError) {
        Sentry.captureException(reconcileError, scope);
        throw reconcileError;
      }
      const reconcileRes = (reconcileData ?? {}) as { status?: string; grader_repo?: string | null };
      if (reconcileRes.status === "not_found") return notFound(assignmentId);
      if (reconcileRes.status === "repo_mismatch" && reconcileRes.grader_repo) {
        return await adoptCurrentAlternateGraderRepo({
          opts,
          github,
          assignment,
          canonicalSolutionFullName: solutionFullName
        });
      }
    }
  }

  // Seed the handout's file hashes now that submissionFiles is known. Needs the handout's
  // template_repo and latest_template_sha too; if the handout job has not finished, this skips
  // and the handout job seeds instead when it does.
  if (assignment.git_provider === "forgejo") {
    // seedHandoutFileHashes reads the handout through GitHub's API, and this handout is on Forgejo.
    console.log(`Not seeding handout file hashes for assignment ${assignmentId}: the handout is on Forgejo`);
  } else {
    const { data: handoutTarget, error: handoutTargetError } = await adminSupabase
      .from("assignments")
      .select("template_repo, latest_template_sha")
      .eq("id", assignmentId)
      .maybeSingle();
    if (handoutTargetError) throw handoutTargetError;
    await seedHashes(opts, handoutTarget?.template_repo ?? null, handoutTarget?.latest_template_sha ?? undefined);
  }

  return {
    state: "ready",
    repo_full_name: solutionFullName,
    response: { repo_name: solutionRepoName, org_name: solutionRepoOrg }
  };
}

/**
 * Seed assignment_handout_file_hashes for the handout revision now recorded.
 *
 * Those rows are what let an ingested submission be recognised as "the student pushed nothing of
 * their own". Best-effort by construction: the rows are re-derivable from GitHub, the next handout
 * push recomputes them, and a failure is reported to Sentry by the helper -- so failing repository
 * setup over them would be the worse trade. It needs both repositories (the handout's revision and
 * the solution's submissionFiles globs), so it is a no-op for whichever job finishes first.
 */
async function seedHashes(
  opts: AssignmentRepoSetupOptions,
  templateRepo: string | null,
  commitSha: string | undefined
) {
  const { data: classRow } = await opts.adminSupabase
    .from("assignments")
    .select("class_id")
    .eq("id", opts.assignmentId)
    .maybeSingle();
  const seedResult = await seedHandoutFileHashes({
    adminSupabase: opts.adminSupabase,
    assignmentId: opts.assignmentId,
    classId: classRow?.class_id ?? opts.classId ?? 0,
    templateRepo,
    commitSha,
    scope: opts.scope
  });
  opts.scope.setTag("handout_hashes_seeded", String(seedResult.seeded));
  if (!seedResult.seeded) {
    console.log(
      `Not seeding handout file hashes for assignment ${opts.assignmentId}: ${describeHandoutSeedResult(seedResult)}`
    );
  }
}

export type AssignmentRepoSetupEvent = "started" | "succeeded" | "skipped" | "attempt_failed" | "gave_up";
export type AssignmentRepoSetupEventOutcome = "recorded" | "stale" | "error";
export type AssignmentRepoSetupClaimOutcome = "claimed" | "held" | "stale_generation" | "already_completed";

/**
 * Record a transition on public.assignment_repo_setup, fenced by per-execution claimToken and
 * setup generation. Never throws: the state row is how the instructor sees the job, and the return
 * value distinguishes:
 *  - `recorded`: the transition landed (and released the claim)
 *  - `stale`: another execution or newer setup generation owns the row; left untouched
 *  - `error`: transient RPC/network failure; caller should fall back to releaseAssignmentRepoSetupClaim
 */
export async function recordAssignmentRepoSetupEvent(
  adminSupabase: SupabaseClient<Database>,
  params: {
    assignmentId: number;
    kind: AssignmentRepoKind;
    event: AssignmentRepoSetupEvent;
    repoFullName?: string | null;
    error?: unknown;
    claimToken?: string | null;
    expectedGeneration?: number | null;
    incrementFailures?: boolean;
  },
  scope?: Sentry.Scope
): Promise<AssignmentRepoSetupEventOutcome> {
  const errorText =
    params.error === undefined
      ? null
      : (params.error instanceof Error ? params.error.message : String(params.error)).slice(0, 2000);
  try {
    const { data, error } = await adminSupabase.rpc("record_assignment_repo_setup_event", {
      p_assignment_id: params.assignmentId,
      p_kind: params.kind,
      p_event: params.event,
      p_repo_full_name: params.repoFullName ?? undefined,
      p_error: errorText ?? undefined,
      p_claim_token: params.claimToken ?? undefined,
      p_expected_generation: params.expectedGeneration ?? undefined,
      p_increment_failures: params.incrementFailures ?? false
    });
    if (error) throw error;
    return data === "stale" ? "stale" : "recorded";
  } catch (e) {
    console.error(`Failed to record assignment repo setup event ${params.event}:`, e);
    if (scope) {
      const s = scope.clone();
      s.setContext("assignment_repo_setup_event", {
        assignment_id: params.assignmentId,
        kind: params.kind,
        event: params.event
      });
      Sentry.captureException(e, s);
    } else {
      Sentry.captureException(e);
    }
    return "error";
  }
}

/**
 * Release a claim held by this execution (matched on its unique claim_token, so a late execution
 * can never clear a replacement runner's claim). Used when a terminal report failed or when the
 * worker requeues cleanly after detecting an organization change mid-run.
 */
export async function releaseAssignmentRepoSetupClaim(
  adminSupabase: SupabaseClient<Database>,
  params: { assignmentId: number; kind: AssignmentRepoKind; claimToken: string },
  scope?: Sentry.Scope
): Promise<void> {
  const { error } = await adminSupabase
    .from("assignment_repo_setup")
    .update({ claimed_by: null, claimed_until: null, claim_token: null })
    .eq("assignment_id", params.assignmentId)
    .eq("kind", params.kind)
    .eq("claim_token", params.claimToken);
  if (error) {
    if (scope) Sentry.captureException(error, scope);
    else Sentry.captureException(error);
  }
}

/**
 * Another runner holds the claim on this repository's setup and did not finish within the wait.
 * The work is not lost: that runner (normally the worker's job) completes it.
 */
export class AssignmentSetupBusyError extends Error {
  constructor(kind: AssignmentRepoKind) {
    super(
      `Setup of this assignment's ${kind} repository is already running in the background and did not finish ` +
        `within ${CLAIM_WAIT_MS / 1000}s. It will complete on its own; check the assignment page, then retry this step.`
    );
    this.name = "AssignmentSetupBusyError";
  }
}

/**
 * How long a synchronous caller waits for a claim held by someone else. Bounded by the edge
 * isolate's lifetime (worker.timeoutMs, ~400s, retired at half), with room left for the caller's
 * own setup once it gets the claim.
 */
const CLAIM_WAIT_MS = 120_000;
const CLAIM_POLL_MS = 5_000;

/**
 * Take the right to run setup for one repository (public.claim_assignment_repo_setup). Stores a
 * per-execution claim_token and verifies setup generation when provided. Throws on database error.
 */
export async function claimAssignmentRepoSetup(
  adminSupabase: SupabaseClient<Database>,
  params: {
    assignmentId: number;
    kind: AssignmentRepoKind;
    holder: string;
    claimToken?: string;
    expectedGeneration?: number;
    skipIfCompleted?: boolean;
  }
): Promise<AssignmentRepoSetupClaimOutcome> {
  const { data, error } = await adminSupabase.rpc("claim_assignment_repo_setup", {
    p_assignment_id: params.assignmentId,
    p_kind: params.kind,
    p_holder: params.holder,
    p_claim_token: params.claimToken ?? params.holder,
    p_expected_generation: params.expectedGeneration,
    p_skip_if_completed: params.skipIfCompleted ?? false
  });
  if (error) throw error;
  if (data === "claimed" || (data as unknown) === true) return "claimed";
  if (data === "stale_generation") return "stale_generation";
  if (data === "already_completed") return "already_completed";
  return "held";
}

/** A result for a repository someone else just finished setting up, in the wrappers' response shape. */
async function resultFromFinishedRow(
  adminSupabase: SupabaseClient<Database>,
  assignmentId: number,
  kind: AssignmentRepoKind
): Promise<AssignmentRepoSetupResult | null> {
  const { data: row } = await adminSupabase
    .from("assignment_repo_setup")
    .select("state, repo_full_name")
    .eq("assignment_id", assignmentId)
    .eq("kind", kind)
    .maybeSingle();
  if (!row || (row.state !== "ready" && row.state !== "skipped")) return null;
  const [org, repo] = (row.repo_full_name ?? "/").split("/");
  return {
    state: row.state,
    repo_full_name: row.repo_full_name,
    response: {
      repo_name: repo || null,
      org_name: org || null,
      ...(row.state === "skipped" ? { skipped: true } : {}),
      completed_by_other_runner: true
    }
  };
}

/**
 * Run one setup job synchronously and record its outcome. Used by the edge-function wrappers.
 *
 * Inserting an assignment already queued this work for the worker, so a caller that inserts and
 * then calls a wrapper (the CLI's assignment copy, the seeding scripts) races that job. The claim
 * serializes them: if the worker holds it, this waits for the worker to finish and returns its
 * result rather than running createRepo alongside it.
 */
export async function runAssignmentRepoSetup(
  kind: AssignmentRepoKind,
  opts: AssignmentRepoSetupOptions
): Promise<AssignmentRepoSetupResult> {
  const { adminSupabase, assignmentId, scope } = opts;
  // The edge functions authorize the caller for the class_id in the request, not for the
  // assignment. Confirm the assignment is in that class BEFORE claiming or reporting anything:
  // the claim and the reports resolve the class from the assignment itself, so an assignment from
  // another course would otherwise have its row marked in_progress and then skipped, wiping a
  // failed row's error and its Retry button.
  if (!(await loadAssignment(opts))) return notFound(assignmentId);
  const holder = `edge:${crypto.randomUUID()}`;
  const claimToken = holder;
  const deadline = Date.now() + CLAIM_WAIT_MS;
  while ((await claimAssignmentRepoSetup(adminSupabase, { assignmentId, kind, holder, claimToken })) !== "claimed") {
    if (Date.now() >= deadline) throw new AssignmentSetupBusyError(kind);
    await new Promise((resolve) => setTimeout(resolve, CLAIM_POLL_MS));
    const finished = await resultFromFinishedRow(adminSupabase, assignmentId, kind);
    if (finished) return finished;
  }
  try {
    const fencedOpts: AssignmentRepoSetupOptions = { ...opts, claimToken };
    const archiveWaitDeadline = Math.min(deadline, Date.now() + 30_000);
    let result: AssignmentRepoSetupResult;
    while (true) {
      try {
        result = kind === "handout" ? await setupHandoutRepo(fencedOpts) : await setupSolutionRepo(fencedOpts);
        break;
      } catch (innerErr) {
        if (innerErr instanceof PendingArchiveInFlightError) {
          if (Date.now() < archiveWaitDeadline) {
            await new Promise((resolve) => setTimeout(resolve, CLAIM_POLL_MS));
            continue;
          }
          // An archive for the previous assignment's repo is still running in the background.
          // Release our claim cleanly WITHOUT recording a terminal `gave_up` failure so the
          // background worker's retry completes setup automatically once archival finishes.
          await releaseAssignmentRepoSetupClaim(adminSupabase, { assignmentId, kind, claimToken }, scope);
          throw new AssignmentSetupBusyError(kind);
        }
        throw innerErr;
      }
    }
    // Deleted between the ownership check and the job: there is no row left to report on.
    if (result.skip_reason === "assignment_not_found") return result;
    const outcome = await recordAssignmentRepoSetupEvent(
      adminSupabase,
      {
        assignmentId,
        kind,
        event: result.state === "ready" ? "succeeded" : "skipped",
        repoFullName: result.repo_full_name,
        claimToken
      },
      scope
    );
    if (outcome === "error")
      await releaseAssignmentRepoSetupClaim(adminSupabase, { assignmentId, kind, claimToken }, scope);
    return result;
  } catch (e) {
    if (e instanceof AssignmentSetupBusyError) {
      throw e;
    }
    if (e instanceof AssignmentRepoClaimLostError) {
      const finished = await resultFromFinishedRow(adminSupabase, assignmentId, kind);
      if (finished) return finished;
      throw new AssignmentSetupBusyError(kind);
    }
    // Nothing retries a direct call, so record the failure count, error, terminal `failed` state,
    // and claim release in ONE holder-checked update (eliminating the claim-release gap between
    // attempt_failed and gave_up).
    const outcome = await recordAssignmentRepoSetupEvent(
      adminSupabase,
      { assignmentId, kind, event: "gave_up", error: e, claimToken, incrementFailures: true },
      scope
    );
    if (outcome === "error")
      await releaseAssignmentRepoSetupClaim(adminSupabase, { assignmentId, kind, claimToken }, scope);
    throw e;
  }
}
