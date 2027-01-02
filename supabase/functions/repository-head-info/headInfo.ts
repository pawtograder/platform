import type * as Sentry from "npm:@sentry/deno@10.10.0";
import type {
  RepositoryHeadInfo,
  RepositoryHeadInfoRequest,
  RepositoryHeadInfoResponse
} from "../_shared/FunctionTypes.d.ts";
import { ForgejoStatusError } from "../_shared/ForgejoWrapper.ts";
import { IllegalArgumentError, NotFoundError, SecurityError } from "../_shared/HandlerUtils.ts";
// Side effect: removes the repositories' URLs from what Sentry is sent.
import "./providerBreadcrumbs.ts";

export const MAX_REPOSITORIES = 100;
/** With repeats. Checked before anything is done for each id. */
export const MAX_REPOSITORY_IDS = 500;
export const MAX_MESSAGE_LENGTH = 200;
/** Up to three requests each. GitHub and Forgejo both slow down clients that send a hundred at once. */
const CONCURRENCY = 8;

export type RepositoryRow = {
  id: number;
  repository: string;
  git_provider: string;
  is_github_ready: boolean;
  provisioning_base_sha: string | null;
  synced_repo_sha: string | null;
  desired_handout_sha: string | null;
};

/** The head of a repository's default branch. */
export type Head = { branch: string; sha: string };
/** What a preview shows about a commit. Nothing depends on it. */
export type Commit = { message: string | null; committedAt: string | null };

export type HeadInfoDeps = {
  /** The caller's user id. Throws for anyone who isn't signed in. */
  authenticate(authHeader: string | null): Promise<string>;
  /** The user's roles: every `admin` one, and those in the course. */
  privileges(courseId: number, userId: string): Promise<{ class_id: number; role: string }[]>;
  /** Those of `ids` that belong to the assignment and the course. */
  repositories(courseId: number, assignmentId: number, ids: number[]): Promise<RepositoryRow[]>;
  /** Null for a repository without commits, or one the host can't be asked about. */
  githubHead(repository: string, scope: Sentry.Scope): Promise<Head | null>;
  forgejoHead(repository: string): Promise<Head | null>;
  githubCommit(repository: string, sha: string, scope: Sentry.Scope): Promise<Commit>;
  forgejoCommit(repository: string, sha: string): Promise<Commit>;
  /** Called for a repository whose head or commit lookup failed. */
  onError(failure: ProviderLookupError): void;
  /**
   * For end-to-end tests, whose GitHub repositories don't exist: githubHead answers null, and the head is then the
   * commit the database knows. A repository that does exist is always looked up, also on a test deployment.
   */
  e2e: boolean;
};

/**
 * What is reported about a failed lookup. The host's own error can name the repository, which has the student's login in
 * it, or a branch, and its stack and cause can too. So none of it is kept but the HTTP status.
 */
export class ProviderLookupError extends Error {
  readonly details: {
    repository_id: number;
    operation: "default_branch_head" | "commit";
    provider: string;
    status: number | null;
  };

  constructor(
    error: unknown,
    repository: Pick<RepositoryRow, "id" | "git_provider">,
    operation: ProviderLookupError["details"]["operation"]
  ) {
    const thrown = (error as { status?: unknown } | null | undefined)?.status;
    const status = typeof thrown === "number" ? thrown : null;
    super(`${repository.git_provider} ${operation} lookup failed: ${status ?? "no HTTP status"}`);
    this.name = "ProviderLookupError";
    this.details = { repository_id: repository.id, operation, provider: repository.git_provider, status };
  }
}

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export function parseRequest(body: Record<string, unknown>): RepositoryHeadInfoRequest {
  const { course_id, assignment_id, repository_ids } = body;
  if (!isId(course_id)) throw new IllegalArgumentError("course_id must be a positive integer");
  if (!isId(assignment_id)) throw new IllegalArgumentError("assignment_id must be a positive integer");
  if (!Array.isArray(repository_ids) || repository_ids.length === 0) {
    throw new IllegalArgumentError("repository_ids must be a non-empty list of positive integers");
  }
  if (repository_ids.length > MAX_REPOSITORY_IDS) throw new IllegalArgumentError("repository_ids is too long");
  if (!repository_ids.every(isId)) {
    throw new IllegalArgumentError("repository_ids must be a non-empty list of positive integers");
  }
  const ids = [...new Set<number>(repository_ids)];
  if (ids.length > MAX_REPOSITORIES) {
    throw new IllegalArgumentError(`At most ${MAX_REPOSITORIES} repositories can be looked up at once`);
  }
  return { course_id, assignment_id, repository_ids: ids };
}

/**
 * Whether the head may hold work of the repository's owner, which a seed would replace. Only two commits are known to
 * hold nothing but the handout: the one the repository was made with, and, in a fork, a commit of the handout itself.
 * `synced_repo_sha` is no proof. A handout sync merges into the students' branch, and a seed sets it to the copied
 * work. publish_assignment_group_transitions asks for a confirmation by the same rule.
 */
export function isDivergedFromHandout(
  headSha: string,
  repo: Pick<RepositoryRow, "provisioning_base_sha" | "desired_handout_sha">
): boolean {
  return headSha !== repo.provisioning_base_sha && headSha !== repo.desired_handout_sha;
}

/** The first line, shortened. Whole characters, so that no emoji is cut in half. */
function summary(message: string | null): string | null {
  // No more than could be kept is split into characters, each of which is at most two UTF-16 units.
  const line = message?.slice(0, 2 * MAX_MESSAGE_LENGTH + 1).split("\n", 1)[0];
  return line === undefined ? null : [...line].slice(0, MAX_MESSAGE_LENGTH).join("").trimEnd();
}

/** Whether Forgejo doesn't have the repository yet. Its row is made first, and is not ready until the members have access. */
const isNotCreatedYet = (error: unknown, repo: RepositoryRow) =>
  !repo.is_github_ready && error instanceof ForgejoStatusError && error.status === 404;

async function headInfo(repo: RepositoryRow, deps: HeadInfoDeps, scope: Sentry.Scope): Promise<RepositoryHeadInfo> {
  const info: RepositoryHeadInfo = {
    repository_id: repo.id,
    repository: repo.repository,
    git_provider: repo.git_provider,
    is_github_ready: repo.is_github_ready,
    default_branch: null,
    head_sha: null,
    head_commit_message: null,
    head_committed_at: null,
    is_diverged_from_handout: null,
    metadata_warning: null,
    error: null
  };
  const isForgejo = repo.git_provider === "forgejo";
  // On Forgejo a repository is also not ready while new members wait for access, and it can be read all the same.
  if (!repo.is_github_ready && !isForgejo) return info;
  let head: Head | null;
  let isOnHost = true;
  try {
    if (isForgejo) {
      head = await deps.forgejoHead(repo.repository);
    } else {
      // A scope of its own: the wrapper tags it with the repository, and lookups run at the same time.
      head = await deps.githubHead(repo.repository, scope.clone());
      const known = repo.synced_repo_sha ?? repo.provisioning_base_sha;
      if (head === null && deps.e2e && known !== null) {
        head = { branch: "main", sha: known };
        isOnHost = false;
      }
    }
  } catch (e) {
    if (isForgejo && isNotCreatedYet(e, repo)) return info;
    // One deleted repository must not hide the others.
    deps.onError(new ProviderLookupError(e, repo, "default_branch_head"));
    return { ...info, error: "The repository could not be read from the git host" };
  }
  if (head === null) return info;
  info.default_branch = head.branch;
  info.head_sha = head.sha;
  info.is_diverged_from_handout = isDivergedFromHandout(head.sha, repo);
  if (!isOnHost) return info;
  try {
    const commit = isForgejo
      ? await deps.forgejoCommit(repo.repository, head.sha)
      : await deps.githubCommit(repo.repository, head.sha, scope.clone());
    info.head_commit_message = summary(commit.message);
    info.head_committed_at = commit.committedAt;
  } catch (e) {
    // The head is what a publish needs.
    deps.onError(new ProviderLookupError(e, repo, "commit"));
    info.metadata_warning = "The message and date of the latest commit could not be read";
  }
  return info;
}

/**
 * For instructors of the course and platform administrators, as publish_assignment_group_transitions. The body is read
 * only for somebody who is signed in.
 */
export async function getRepositoryHeadInfo(
  readBody: () => Promise<Record<string, unknown>>,
  authHeader: string | null,
  deps: HeadInfoDeps,
  scope: Sentry.Scope
): Promise<RepositoryHeadInfoResponse> {
  const userId = await deps.authenticate(authHeader);
  const { course_id, assignment_id, repository_ids } = parseRequest(await readBody());
  const privileges = await deps.privileges(course_id, userId);
  if (!privileges.some((p) => p.role === "admin" || (p.role === "instructor" && p.class_id === course_id))) {
    throw new SecurityError("Only instructors of this course can look up its repositories");
  }
  const rows = new Map((await deps.repositories(course_id, assignment_id, repository_ids)).map((r) => [r.id, r]));
  const missing = repository_ids.filter((id) => !rows.has(id));
  if (missing.length > 0) {
    throw new NotFoundError(`Not repositories of this assignment: ${missing.join(", ")}`);
  }
  const repositories: RepositoryHeadInfo[] = [];
  for (let i = 0; i < repository_ids.length; i += CONCURRENCY) {
    const batch = repository_ids.slice(i, i + CONCURRENCY);
    repositories.push(...(await Promise.all(batch.map((id) => headInfo(rows.get(id)!, deps, scope)))));
  }
  return { repositories };
}
