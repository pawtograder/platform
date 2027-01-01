/**
 * What one staging run created, written to disk before and after each creation, so that any later process can remove
 * exactly that and nothing else.
 */
import fs from "node:fs";
import path from "node:path";
import { cappedArchivedName } from "@/supabase/functions/_shared/repoNames";
import { assertRunTag, type Provider, type ProviderSelection } from "./config";

export type TeardownStatus = "pending" | "in_progress" | "completed" | "failed";
export type RemoteRepoRole = "student" | "handout" | "grader";

export type ManifestAssignment = {
  assignment_id: number;
  slug: string;
  provider: Provider;
  expected_repository_ids: number[];
  handout_repo: string | null;
  grader_repo: string | null;
  /** True once the database rows are gone. Its remote repositories can still be waiting. */
  deleted: boolean;
};

/** What a host said a repository was while it could still be told from its name. Later checks compare against this. */
export type RemoteIdentity = {
  remote_id: number;
  original_full_name: string;
  provider: Provider;
  org: string;
  run_tag: string;
};

export type RemoteRepo = {
  /** The name it was created with. Archiving doesn't change this. */
  full_name: string;
  role: RemoteRepoRole;
  assignment_slug: string;
  /** Its numeric id still finds it after archiving renames it. Null until a host confirmed it: see bindRemoteIdentity. */
  identity: RemoteIdentity | null;
  /** `absent` means the row was deleted before its repository was ever created. */
  state: "live" | "archived" | "deleted" | "absent";
};

export type OpenSeedPr = { repository: string; number: number; branch: string; seed_job_id: number };

export type Manifest = {
  version: 1;
  run_tag: string;
  class_id: number;
  class_slug: string;
  provider: ProviderSelection;
  created_at: string;
  /** Where the run happened. Cleanup refuses to run against any other deployment. */
  api_url: string;
  forgejo_url: string;
  github_org: string | null;
  forgejo_org: string | null;
  /** Slugs are recorded before the insert, so a crash in between still leaves something to look for. */
  planned_assignment_slugs: string[];
  planned_user_emails: string[];
  assignments: ManifestAssignment[];
  remote_github_repos: RemoteRepo[];
  remote_forgejo_repos: RemoteRepo[];
  synthetic_user_ids: string[];
  open_seed_prs: OpenSeedPr[];
  teardown_status: TeardownStatus;
  teardown_errors: string[];
};

export class ManifestError extends Error {
  override name = "ManifestError";
}

export type NewManifest = Pick<
  Manifest,
  "run_tag" | "class_id" | "class_slug" | "provider" | "api_url" | "forgejo_url" | "github_org" | "forgejo_org"
>;

export const newManifest = (input: NewManifest, now = new Date()): Manifest => ({
  version: 1,
  ...input,
  created_at: now.toISOString(),
  planned_assignment_slugs: [],
  planned_user_emails: [],
  assignments: [],
  remote_github_repos: [],
  remote_forgejo_repos: [],
  synthetic_user_ids: [],
  open_seed_prs: [],
  teardown_status: "pending",
  teardown_errors: []
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isStringOrNull = (value: unknown): value is string | null => value === null || isString(value);
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isProvider = (value: unknown) => value === "github" || value === "forgejo";
const isArrayOf = (value: unknown, check: (entry: unknown) => boolean) => Array.isArray(value) && value.every(check);

const isAssignment = (value: unknown) =>
  isRecord(value) &&
  isId(value.assignment_id) &&
  isString(value.slug) &&
  isProvider(value.provider) &&
  isArrayOf(value.expected_repository_ids, isId) &&
  isStringOrNull(value.handout_repo) &&
  isStringOrNull(value.grader_repo) &&
  typeof value.deleted === "boolean";

const isIdentity = (value: unknown) =>
  isRecord(value) &&
  isId(value.remote_id) &&
  isString(value.original_full_name) &&
  isProvider(value.provider) &&
  isString(value.org) &&
  isString(value.run_tag);

const isRemoteRepo = (value: unknown) =>
  isRecord(value) &&
  isString(value.full_name) &&
  ["student", "handout", "grader"].includes(String(value.role)) &&
  isString(value.assignment_slug) &&
  (value.identity === null || isIdentity(value.identity)) &&
  ["live", "archived", "deleted", "absent"].includes(String(value.state));

const isSeedPr = (value: unknown) =>
  isRecord(value) &&
  isString(value.repository) &&
  isId(value.number) &&
  isString(value.branch) &&
  isId(value.seed_job_id);

const FIELD_CHECKS: { [K in keyof Manifest]: (value: unknown) => boolean } = {
  version: (value) => value === 1,
  run_tag: isString,
  class_id: isId,
  class_slug: isString,
  provider: (value) => isProvider(value) || value === "both",
  created_at: (value) => isString(value) && !Number.isNaN(Date.parse(value)),
  api_url: isString,
  forgejo_url: isString,
  github_org: isStringOrNull,
  forgejo_org: isStringOrNull,
  planned_assignment_slugs: (value) => isArrayOf(value, isString),
  planned_user_emails: (value) => isArrayOf(value, isString),
  assignments: (value) => isArrayOf(value, isAssignment),
  remote_github_repos: (value) => isArrayOf(value, isRemoteRepo),
  remote_forgejo_repos: (value) => isArrayOf(value, isRemoteRepo),
  synthetic_user_ids: (value) => isArrayOf(value, isString),
  open_seed_prs: (value) => isArrayOf(value, isSeedPr),
  teardown_status: (value) => ["pending", "in_progress", "completed", "failed"].includes(String(value)),
  teardown_errors: (value) => isArrayOf(value, isString)
};

export function parseManifest(text: string): Manifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ManifestError("The manifest is not JSON.");
  }
  if (!isRecord(value)) throw new ManifestError("The manifest is not an object.");
  const bad = Object.entries(FIELD_CHECKS)
    .filter(([field, check]) => !check(value[field]))
    .map(([field]) => field);
  if (bad.length > 0) throw new ManifestError(`The manifest has missing or invalid fields: ${bad.join(", ")}.`);
  const manifest = value as Manifest;
  assertRunTag(manifest.run_tag);
  assertManifestOwnership(manifest);
  return manifest;
}

export const serializeManifest = (manifest: Manifest): string => `${JSON.stringify(manifest, null, 2)}\n`;

/** Reads and writes one manifest file. Each write replaces the file whole, so a crash leaves the last good one. */
export class ManifestStore {
  private constructor(
    readonly path: string,
    private current: Manifest
  ) {}

  static create(file: string, manifest: Manifest): ManifestStore {
    if (fs.existsSync(file)) throw new ManifestError(`There is already a manifest at ${file}.`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const store = new ManifestStore(file, manifest);
    store.write(manifest);
    return store;
  }

  static open(file: string): ManifestStore {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      throw new ManifestError(`Cannot read a manifest at ${file}.`);
    }
    return new ManifestStore(file, parseManifest(text));
  }

  get manifest(): Readonly<Manifest> {
    return this.current;
  }

  update(change: (draft: Manifest) => void): void {
    const draft = structuredClone(this.current);
    change(draft);
    assertManifestOwnership(draft);
    this.write(draft);
    this.current = draft;
  }

  private write(manifest: Manifest): void {
    const temporary = `${this.path}.tmp`;
    const file = fs.openSync(temporary, "w", 0o600);
    try {
      fs.writeFileSync(file, serializeManifest(manifest));
      fs.fsyncSync(file);
    } finally {
      fs.closeSync(file);
    }
    fs.renameSync(temporary, this.path);
  }
}

/** Adds the values that are not in the list yet. */
export function addUnique<T>(list: T[], ...values: T[]): void {
  for (const value of values) if (!list.includes(value)) list.push(value);
}

/** Adds a repository by name, unless it is listed. Its identity comes only from bindRemoteIdentity. */
export function upsertRemoteRepo(list: RemoteRepo[], repo: Omit<RemoteRepo, "identity" | "state">): void {
  if (list.some((entry) => sameName(entry.full_name, repo.full_name))) return;
  list.push({ ...repo, identity: null, state: "live" });
}

export function findManifestByTag(runTag: string, root = "test-results"): string | null {
  const file = path.join(root, `staging-1278-${runTag}`, "manifest.json");
  return fs.existsSync(file) ? file : null;
}

// --- Ownership ---------------------------------------------------------------------------------------------------

/** True for the tag itself and for `<tag>-…`, and not for a longer tag that starts the same. */
export const carriesRunTag = (value: string | null, runTag: string): boolean =>
  value !== null && (value === runTag || value.startsWith(`${runTag}-`));

/**
 * Whether `fullName` is the name that Pawtograder gives a repository of an assignment of this run: in the class's
 * organization, `<class slug>-[handout-|solution-]<assignment slug>…`, where the slug starts with the run tag.
 */
export function isRunOwnedRepo(
  fullName: string,
  owner: { run_tag: string; class_slug: string; org: string | null }
): boolean {
  const parts = fullName.toLowerCase().split("/");
  if (parts.length !== 2 || owner.org === null || parts[0] !== owner.org.toLowerCase()) return false;
  return ["", "handout-", "solution-"].some((kind) =>
    carriesRunTag(
      parts[1].startsWith(`${owner.class_slug}-${kind}`.toLowerCase())
        ? parts[1].slice(`${owner.class_slug}-${kind}`.length)
        : null,
      owner.run_tag
    )
  );
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const ARCHIVED_PREFIX = /^archived-(\d{4}-\d{2}-\d{2})t(\d{2})-(\d{2})-(\d{2})-(\d{3})z-/;

/**
 * Whether archiving `originalFullName` could have produced `fullName`. Pawtograder's own function makes the name again
 * from the time in it, so a name that was cut to 100 characters still has to end in the hash of this exact original.
 */
export function isArchivedNameOf(fullName: string, originalFullName: string): boolean {
  const [org, name, ...rest] = fullName.toLowerCase().split("/");
  const [originalOrg, originalName] = originalFullName.split("/");
  const time = ARCHIVED_PREFIX.exec(name ?? "");
  if (rest.length > 0 || time === null || org !== originalOrg.toLowerCase()) return false;
  const at = new Date(`${time[1]}T${time[2]}:${time[3]}:${time[4]}.${time[5]}Z`);
  if (Number.isNaN(at.getTime())) return false;
  // When the name is taken, GitHubWrapper's archiveRepoAndLock appends six hex digits.
  const disambiguator = /-([0-9a-f]{6})$/.exec(name)?.[1];
  return [undefined, disambiguator].some((suffix) => sameName(name, cappedArchivedName(originalName, at, suffix)));
}

export type ObservedRemote = { id: number; full_name: string };

/** Throws unless what a host returned is the repository that `repo` names, under that name or its archived one. */
export function verifyRemoteIdentity(repo: RemoteRepo, observed: ObservedRemote): void {
  if (repo.identity !== null && observed.id !== repo.identity.remote_id) {
    throw new ManifestError(`Refusing ${observed.full_name}: its id is ${observed.id}, not that of ${repo.full_name}.`);
  }
  if (!sameName(observed.full_name, repo.full_name) && !isArchivedNameOf(observed.full_name, repo.full_name)) {
    throw new ManifestError(
      `Refusing repository ${observed.id}: it is ${observed.full_name}, which is neither ${repo.full_name} nor that ` +
        `repository archived.`
    );
  }
}

/** Binds a repository to the id that a host returned for its name, once. */
export function bindRemoteIdentity(
  repo: RemoteRepo,
  owner: { run_tag: string; provider: Provider },
  observed: ObservedRemote
): void {
  verifyRemoteIdentity(repo, observed);
  repo.identity ??= {
    remote_id: observed.id,
    original_full_name: repo.full_name,
    provider: owner.provider,
    org: repo.full_name.split("/")[0],
    run_tag: owner.run_tag
  };
}

/**
 * Why `repo` can't have the role that the manifest gives it, or null. Cleanup deletes handouts and graders for good, so
 * those have to have the exact name of their assignment's, on the right host. A student's repository never has one.
 */
export function remoteRoleProblem(manifest: Manifest, repo: RemoteRepo, provider: Provider): string | null {
  const problem = `the role of ${repo.full_name} (${repo.role})`;
  if (repo.role === "student") {
    const name = repo.full_name.split("/")[1]?.toLowerCase() ?? "";
    const isStaffs = ["handout", "solution"].some((kind) =>
      name.startsWith(`${manifest.class_slug}-${kind}-`.toLowerCase())
    );
    return isStaffs ? problem : null;
  }
  const slug = repo.assignment_slug;
  // Without an entry the assignment was planned and its insert never recorded. Then the list says where it is.
  const assignmentProvider = manifest.assignments.find((entry) => entry.slug === slug)?.provider ?? provider;
  const isOnHost = provider === (repo.role === "grader" ? "github" : assignmentProvider);
  const expected = assignmentRepoNames(manifest, slug, assignmentProvider)[repo.role];
  const isExpected =
    isOnHost && carriesRunTag(slug, manifest.run_tag) && expected !== null && sameName(repo.full_name, expected);
  return isExpected ? null : problem;
}

/** Throws unless cleanup may delete `repo` for good. */
export function assertDeletableRepo(manifest: Manifest, repo: RemoteRepo, provider: Provider): void {
  if (repo.role === "student" || remoteRoleProblem(manifest, repo, provider) !== null) {
    throw new ManifestError(`Refusing to delete ${repo.full_name}: it is not a handout or grader of this run.`);
  }
}

/** Every problem with what the manifest claims this run owns. */
export function manifestOwnershipProblems(manifest: Manifest): string[] {
  const { run_tag, class_slug } = manifest;
  const problems: string[] = [];
  const github = { run_tag, class_slug, org: manifest.github_org };
  const forgejo = { run_tag, class_slug, org: manifest.forgejo_org };
  const checkRepo = (name: string | null, owner: typeof github) => {
    if (name !== null && !isRunOwnedRepo(name, owner)) problems.push(`repository ${name}`);
  };
  for (const slug of manifest.planned_assignment_slugs) {
    if (!carriesRunTag(slug, run_tag)) problems.push(`planned assignment ${slug}`);
  }
  for (const email of manifest.planned_user_emails) {
    if (!carriesRunTag(email, run_tag)) problems.push("a planned user");
  }
  for (const assignment of manifest.assignments) {
    if (!carriesRunTag(assignment.slug, run_tag)) {
      problems.push(`assignment ${assignment.assignment_id} (${assignment.slug})`);
    }
    const expected = assignmentRepoNames(manifest, assignment.slug, assignment.provider);
    for (const kind of ["handout", "grader"] as const) {
      const [name, wanted] = [assignment[`${kind}_repo`], expected[kind]];
      if (name !== null && (wanted === null || !sameName(name, wanted))) problems.push(`repository ${name}`);
    }
  }
  const ids = new Set<string>();
  const checkRemote = (repo: RemoteRepo, provider: Provider, owner: typeof github) => {
    checkRepo(repo.full_name, owner);
    const roleProblem = remoteRoleProblem(manifest, repo, provider);
    if (roleProblem !== null) problems.push(roleProblem);
    const { identity } = repo;
    if (identity === null) return;
    const key = `${provider}:${identity.remote_id}`;
    if (
      ids.has(key) ||
      identity.provider !== provider ||
      identity.run_tag !== run_tag ||
      !sameName(identity.original_full_name, repo.full_name) ||
      !sameName(identity.org, repo.full_name.split("/")[0])
    ) {
      problems.push(`the recorded identity of ${repo.full_name}`);
    }
    ids.add(key);
  };
  for (const repo of manifest.remote_github_repos) checkRemote(repo, "github", github);
  for (const repo of manifest.remote_forgejo_repos) checkRemote(repo, "forgejo", forgejo);
  for (const pr of manifest.open_seed_prs) {
    checkRepo(pr.repository, github);
    if (pr.branch !== `import/split-job-${pr.seed_job_id}`) problems.push(`pull request ${pr.repository}#${pr.number}`);
  }
  return problems;
}

export function assertManifestOwnership(manifest: Manifest): void {
  const problems = manifestOwnershipProblems(manifest);
  if (problems.length > 0) {
    throw new ManifestError(`Not owned by run ${manifest.run_tag}: ${problems.join(", ")}.`);
  }
}

export type ObservedAssignment = {
  id: number;
  class_id: number;
  slug: string | null;
  git_provider: string;
  template_repo: string | null;
  grader_repo: string | null;
};

/** The names that assignmentRepoSetup.ts gives the two repositories of an assignment. */
export function assignmentRepoNames(
  manifest: Pick<Manifest, "class_slug" | "github_org" | "forgejo_org">,
  slug: string,
  provider: Provider
): { handout: string | null; grader: string | null } {
  const { class_slug, github_org, forgejo_org } = manifest;
  const handout = `${class_slug}-handout-${slug}`;
  return {
    handout:
      provider === "github"
        ? github_org && `${github_org}/${handout}`
        : forgejo_org && `${forgejo_org}/${handout}`.toLowerCase(),
    // On GitHub for both providers.
    grader: github_org && `${github_org}/${class_slug}-solution-${slug}`
  };
}

/**
 * Why the assignment's handout or grader repository isn't the one that the run made for it. The delete reads both from
 * the database and queues them to be archived, whatever the manifest says, so a shared one must stop it.
 */
export function unexpectedAssignmentRepos(
  manifest: Pick<Manifest, "class_slug" | "github_org" | "forgejo_org">,
  assignment: ObservedAssignment
): string[] {
  const provider: Provider = assignment.git_provider === "forgejo" ? "forgejo" : "github";
  const expected = assignmentRepoNames(manifest, assignment.slug ?? "", provider);
  const check = (kind: string, actual: string | null, wanted: string | null) =>
    actual === null || (wanted !== null && sameName(actual, wanted))
      ? []
      : [`its ${kind} repository is ${JSON.stringify(actual)}, not ${wanted}`];
  return [
    ...check("handout", assignment.template_repo, expected.handout),
    ...check("grader", assignment.grader_repo, expected.grader)
  ];
}
export type ObservedRepository = {
  id: number;
  assignment_id: number;
  class_id: number;
  repository: string;
  git_provider: string;
};

/**
 * Compares an assignment in the manifest with the database, and returns the repository ids that the delete may
 * expect. A repository that the manifest lacks was made in the background. It is accepted when its name carries
 * the tag. Call this before the first change to the assignment, and again right before the delete.
 */
export function verifyAssignmentOwnership(
  manifest: Manifest,
  assignmentId: number,
  assignment: ObservedAssignment,
  repositories: ObservedRepository[]
): number[] {
  const entry = manifest.assignments.find((candidate) => candidate.assignment_id === assignmentId);
  const refuse = (reason: string): never => {
    throw new ManifestError(`Refusing to delete assignment ${assignmentId}: ${reason}.`);
  };
  if (!entry) return refuse("the manifest doesn't list it");
  if (assignment.id !== assignmentId) refuse(`the database returned assignment ${assignment.id}`);
  if (assignment.class_id !== manifest.class_id) refuse(`it belongs to class ${assignment.class_id}`);
  if (assignment.slug !== entry.slug || !carriesRunTag(assignment.slug, manifest.run_tag)) {
    refuse(`its slug is ${assignment.slug}, which is not this run's`);
  }
  if (assignment.git_provider !== entry.provider) refuse(`it is on ${assignment.git_provider}, not ${entry.provider}`);
  const unexpected = unexpectedAssignmentRepos(manifest, assignment);
  if (unexpected.length > 0) refuse(unexpected.join("; "));
  for (const repository of repositories) {
    const org = repository.git_provider === "forgejo" ? manifest.forgejo_org : manifest.github_org;
    if (
      repository.assignment_id !== assignmentId ||
      repository.class_id !== manifest.class_id ||
      repository.git_provider !== entry.provider ||
      !isRunOwnedRepo(repository.repository, { run_tag: manifest.run_tag, class_slug: manifest.class_slug, org })
    ) {
      refuse(`repository ${repository.id} (${repository.repository}) is not this run's`);
    }
  }
  return repositories.map((repository) => repository.id).sort((a, b) => a - b);
}

export type ObservedUser = { user_id: string; email: string | null };

export function verifyUserOwnership(manifest: Manifest, user: ObservedUser): void {
  if (!carriesRunTag(user.email, manifest.run_tag)) {
    throw new ManifestError(`Refusing to delete user ${user.user_id}: their email does not carry the run tag.`);
  }
}
