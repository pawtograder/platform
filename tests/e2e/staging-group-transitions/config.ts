/**
 * What the staging harness may touch, and the settings it reads from the environment.
 *
 * Everything here is pure: no network, no database. The runner script calls this file's `check-target` command before
 * it loads a secret or opens a connection, and every module that writes checks again.
 */

export type Provider = "github" | "forgejo";
export type ProviderSelection = Provider | "both";

export const DEFAULT_APP_URL = "https://staging.pawtograder.net";
export const DEFAULT_API_URL = "https://api.staging.pawtograder.net";
export const DEFAULT_FORGEJO_URL = "https://git.staging.pawtograder.net";

/** The transitions class has to be one that someone made for this. */
export const STAGING_CLASS_SLUG_PREFIX = "e2e-staging-";
export const RUN_TAG_PATTERN = /^e2e-1278-\d{8}-\d{6}-[0-9a-f]{6}$/;

const DEFAULT_GITHUB_ORGS = ["pawtograder-playground"];
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost"];

export class StagingTargetError extends Error {
  override name = "StagingTargetError";
}

const canonicalHost = (host: string): string => host.trim().toLowerCase().replace(/\.+$/, "");

const isHostOrSubdomain = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

const isStagingHost = (host: string): boolean => isHostOrSubdomain(host, "staging.pawtograder.net");

/** Production is every pawtograder.com host, and every pawtograder.net host outside staging. */
export function isProductionHost(rawHost: string): boolean {
  const host = canonicalHost(rawHost);
  if (isHostOrSubdomain(host, "pawtograder.com")) return true;
  return isHostOrSubdomain(host, "pawtograder.net") && !isStagingHost(host);
}

const splitList = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

function parseOrigin(label: string, raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new StagingTargetError(`${label} is not a URL. Pass an origin such as ${DEFAULT_APP_URL}.`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new StagingTargetError(`${label} must not contain a username or password.`);
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new StagingTargetError(`${label} must be an origin, without a path, query or fragment: ${url.origin}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new StagingTargetError(`${label} must be an http(s) URL.`);
  }
  return url;
}

/**
 * The origin of `raw`, if it is staging, this machine, or listed in `allowedOrigins` (STAGING_ALLOWED_ORIGINS).
 * Production is refused first, so no list can let it in.
 */
export function assertStagingOrigin(label: string, raw: string, allowedOrigins?: string): string {
  const url = parseOrigin(label, raw);
  const host = canonicalHost(url.hostname);
  if (isProductionHost(host)) {
    throw new StagingTargetError(`${label} is a production host (${host}). This harness only runs against staging.`);
  }
  const origin = `${url.protocol}//${host}${url.port === "" ? "" : `:${url.port}`}`;
  if (LOOPBACK_HOSTS.includes(host)) return origin;
  const listed = splitList(allowedOrigins).some((entry) => {
    const allowed = parseOrigin("STAGING_ALLOWED_ORIGINS", entry);
    return (
      `${allowed.protocol}//${canonicalHost(allowed.hostname)}${allowed.port === "" ? "" : `:${allowed.port}`}` ===
      origin
    );
  });
  if (!listed && !isStagingHost(host)) {
    throw new StagingTargetError(
      `${label} (${origin}) is not a staging origin. Use staging.pawtograder.net or one of its subdomains, ` +
        `or list the origin in STAGING_ALLOWED_ORIGINS.`
    );
  }
  if (url.protocol !== "https:") throw new StagingTargetError(`${label} must use https: ${origin}`);
  return origin;
}

export function assertStagingGithubOrg(org: string | null | undefined, allowedOrgs?: string): string {
  const name = (org ?? "").trim();
  if (name === "") throw new StagingTargetError("The class has no github_org. Set one on the staging test class.");
  const allowed = [...DEFAULT_GITHUB_ORGS, ...splitList(allowedOrgs)].map((entry) => entry.toLowerCase());
  if (!allowed.includes(name.toLowerCase())) {
    throw new StagingTargetError(
      `The GitHub organization ${name} is not a staging organization. Allowed: ${allowed.join(", ")}. ` +
        `Add others with STAGING_ALLOWED_GITHUB_ORGS.`
    );
  }
  return name;
}

/** The class's Forgejo organization, which defaults to its slug. Forgejo repositories use it in lower case. */
export function assertStagingForgejoOrg(org: string | null | undefined, allowedOrgs?: string): string {
  const name = (org ?? "").trim().toLowerCase();
  if (name === "") throw new StagingTargetError("The class has neither a forgejo_org nor a slug.");
  const allowed = splitList(allowedOrgs).map((entry) => entry.toLowerCase());
  if (!name.startsWith(STAGING_CLASS_SLUG_PREFIX) && !allowed.includes(name)) {
    throw new StagingTargetError(
      `The Forgejo organization ${name} is not a staging organization. Its name must start with ` +
        `${STAGING_CLASS_SLUG_PREFIX}, or be listed in STAGING_ALLOWED_FORGEJO_ORGS.`
    );
  }
  return name;
}

/** Secrets are only read from a staging namespace, so that production's never reach this process. */
export function assertStagingNamespace(namespace: string, allowedNamespaces?: string): string {
  const name = namespace.trim();
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name)) {
    throw new StagingTargetError("--namespace is not a Kubernetes namespace name.");
  }
  if (!/(^|-)staging(-|$)/.test(name) && !splitList(allowedNamespaces).includes(name)) {
    throw new StagingTargetError(
      `The namespace ${name} is not a staging namespace. Its name must contain the word "staging", ` +
        `or be listed in STAGING_ALLOWED_NAMESPACES.`
    );
  }
  if (/(^|-)prod(uction)?(-|$)/.test(name)) {
    throw new StagingTargetError(`The namespace ${name} is a production namespace.`);
  }
  return name;
}

export function assertRunTag(tag: string): string {
  if (!RUN_TAG_PATTERN.test(tag)) {
    throw new StagingTargetError(
      `Not a run tag: ${JSON.stringify(tag)}. Expected e2e-1278-<YYYYMMDD>-<HHMMSS>-<6 hex>.`
    );
  }
  return tag;
}

export const providersOf = (selection: ProviderSelection): Provider[] =>
  selection === "both" ? ["github", "forgejo"] : [selection];

export function parseProviderSelection(value: string): ProviderSelection {
  if (value === "github" || value === "forgejo" || value === "both") return value;
  throw new StagingTargetError(`--provider must be github, forgejo or both, not ${JSON.stringify(value)}.`);
}

// --- The class ---------------------------------------------------------------------------------------------------

export type StagingClassTarget = {
  slug: string | null;
  is_demo: boolean;
  github_org: string | null;
  forgejo_org: string | null;
};

/**
 * Refuses a class that wasn't made for this harness, or whose repositories would be outside the staging organizations.
 * A run and a cleanup both check this. Only a run also needs the class to be empty: see assertIsolatedClass.
 */
export function assertStagingClassTarget(
  target: StagingClassTarget,
  env: Env
): { slug: string; githubOrg: string; forgejoOrg: string } {
  const slug = target.slug ?? "";
  if (!slug.startsWith(STAGING_CLASS_SLUG_PREFIX)) {
    throw new StagingTargetError(
      `The class slug ${JSON.stringify(target.slug)} does not start with ${STAGING_CLASS_SLUG_PREFIX}. ` +
        `Use a class that was made for this harness.`
    );
  }
  if (target.is_demo) throw new StagingTargetError(`The class ${slug} is a demo class.`);
  return {
    slug,
    // A Forgejo assignment's grader repository is in this organization too.
    githubOrg: assertStagingGithubOrg(target.github_org, env.STAGING_ALLOWED_GITHUB_ORGS),
    forgejoOrg: assertStagingForgejoOrg(target.forgejo_org || slug, env.STAGING_ALLOWED_FORGEJO_ORGS)
  };
}

/** The persistent GitHub test accounts, which may stay enrolled. A Forgejo run has to recognize them too. */
export const persistentGithubLogins = (env: Env): string[] =>
  [1, 2, 3].flatMap((n) => env[`STAGING_GH_STUDENT${n}_LOGIN`] || []);

export type ClassGuardInput = {
  slug: string;
  archived: boolean | null;
  assignments: { id: number; slug: string | null; archived_at: string | null }[];
  /** Active student enrollments. */
  students: { user_id: string; email: string | null; github_username: string | null }[];
};

export type ClassGuardOptions = {
  /** This run's tag, whose own fixtures are allowed: a worker that restarts after a failure checks again. */
  runTag?: string;
  /** The persistent GitHub test accounts, which stay enrolled between runs. */
  allowedGithubLogins: string[];
  /** Finds the manifest of an earlier run by its tag. Null when this machine doesn't have it. */
  findManifest: (runTag: string) => string | null;
};

const RUN_TAG_PREFIX = /^(e2e-1278-\d{8}-\d{6}-[0-9a-f]{6})(?:-|$)/;
export const runTagIn = (value: string | null): string | null => RUN_TAG_PREFIX.exec(value ?? "")?.[1] ?? null;

export const cleanupCommand = (manifestPath: string): string =>
  `./scripts/validate-group-repo-transitions-staging.sh --cleanup-manifest ${/^[\w./-]+$/.test(manifestPath) ? manifestPath : `'${manifestPath.replaceAll("'", "'\\''")}'`}`;

/**
 * Refuses a staging test class that isn't empty. Enrolling a student provisions a repository for each
 * released assignment in the class, so an assignment that isn't this run's would be changed by running.
 */
export function assertIsolatedClass(input: ClassGuardInput, options: ClassGuardOptions): void {
  if (input.archived) throw new StagingTargetError(`The class ${input.slug} is archived.`);

  const problems: string[] = [];
  const leftoverTags = new Set<string>();
  const isOwn = (tag: string | null) => tag !== null && tag === options.runTag;

  for (const assignment of input.assignments) {
    const tag = runTagIn(assignment.slug);
    if (isOwn(tag)) continue;
    if (tag !== null) leftoverTags.add(tag);
    // A leftover counts even when it is archived. Anyone else's archived assignment provisions nothing.
    else if (assignment.archived_at !== null) continue;
    problems.push(`assignment ${assignment.id} (${assignment.slug ?? "no slug"})`);
  }
  const allowedLogins = options.allowedGithubLogins.map((login) => login.toLowerCase());
  for (const student of input.students) {
    const tag = runTagIn(student.email);
    if (isOwn(tag)) continue;
    if (student.github_username !== null && allowedLogins.includes(student.github_username.toLowerCase())) continue;
    if (tag !== null) leftoverTags.add(tag);
    problems.push(`student enrollment ${student.user_id}`);
  }
  if (problems.length === 0) return;

  const lines = [
    `The class ${input.slug} is not empty: ${problems.slice(0, 10).join(", ")}` +
      `${problems.length > 10 ? ` and ${problems.length - 10} more` : ""}.`
  ];
  for (const tag of leftoverTags) {
    const manifestPath = options.findManifest(tag);
    lines.push(
      manifestPath !== null
        ? `Clean up the earlier run first:\n  ${cleanupCommand(manifestPath)}`
        : `The run ${tag} left these behind. Its manifest is not on this machine. Where it ran, use:\n  ` +
            cleanupCommand(`test-results/staging-1278-${tag}/manifest.json`)
    );
  }
  if (leftoverTags.size === 0) lines.push("None of this came from this harness. Use an empty class.");
  throw new StagingTargetError(lines.join("\n"));
}

// --- The environment ---------------------------------------------------------------------------------------------

export type Env = Readonly<Record<string, string | undefined>>;

export type StagingTarget = { appUrl: string; apiUrl: string; forgejoUrl: string };

export function readTarget(env: Env): StagingTarget {
  const allowed = env.STAGING_ALLOWED_ORIGINS;
  return {
    appUrl: assertStagingOrigin("--app-url", env.STAGING_APP_URL || DEFAULT_APP_URL, allowed),
    apiUrl: assertStagingOrigin("--api-url", env.STAGING_API_URL || DEFAULT_API_URL, allowed),
    forgejoUrl: assertStagingOrigin("--forgejo-url", env.STAGING_FORGEJO_URL || DEFAULT_FORGEJO_URL, allowed)
  };
}

export type GithubStudentCredential = { login: string; pat: string };
export type Secrets = {
  serviceRoleKey: string;
  anonKey: string;
  githubApp: { id: string; privateKey: string };
  githubStudents: GithubStudentCredential[];
  forgejoAdmin: { username: string; password: string } | null;
};

/** The names of the variables that `selection` needs and `env` lacks. Cleanup pushes nothing, so needs no PATs. */
export function missingSecrets(env: Env, selection: ProviderSelection, { cleanupOnly = false } = {}): string[] {
  // A Forgejo assignment's grader repository is on GitHub, so both providers need the App.
  const names = ["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY", "GITHUB_APP_ID", "GITHUB_PRIVATE_KEY_STRING"];
  const providers = providersOf(selection);
  if (providers.includes("github") && !cleanupOnly) {
    for (const n of [1, 2, 3]) names.push(`STAGING_GH_STUDENT${n}_LOGIN`, `STAGING_GH_STUDENT${n}_PAT`);
  }
  if (providers.includes("forgejo")) names.push("FORGEJO_ADMIN_USERNAME", "FORGEJO_ADMIN_PASSWORD");
  return names.filter((name) => !env[name]);
}

export function readSecrets(env: Env, selection: ProviderSelection, options?: { cleanupOnly?: boolean }): Secrets {
  const missing = missingSecrets(env, selection, options);
  if (missing.length > 0) {
    throw new StagingTargetError(
      `Missing ${missing.join(", ")}. Run scripts/validate-group-repo-transitions-staging.sh, which loads them from ` +
        `Kubernetes (--namespace) or OpenBao, or export them yourself.`
    );
  }
  const githubStudents = [1, 2, 3].flatMap((n) => {
    const login = env[`STAGING_GH_STUDENT${n}_LOGIN`];
    const pat = env[`STAGING_GH_STUDENT${n}_PAT`];
    return login && pat ? [{ login, pat }] : [];
  });
  if (new Set(githubStudents.map((s) => s.login.toLowerCase())).size !== githubStudents.length) {
    throw new StagingTargetError("The GitHub test students must be different accounts.");
  }
  return {
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY!,
    anonKey: env.SUPABASE_ANON_KEY!,
    // Secrets stores often keep the key on one line with \n escapes.
    githubApp: { id: env.GITHUB_APP_ID!, privateKey: env.GITHUB_PRIVATE_KEY_STRING!.replaceAll("\\n", "\n") },
    githubStudents,
    forgejoAdmin:
      env.FORGEJO_ADMIN_USERNAME && env.FORGEJO_ADMIN_PASSWORD
        ? { username: env.FORGEJO_ADMIN_USERNAME, password: env.FORGEJO_ADMIN_PASSWORD }
        : null
  };
}

export type RunConfig = StagingTarget & {
  runTag: string;
  runDir: string;
  manifestPath: string;
  classId: number;
  selection: ProviderSelection;
  keepArtifacts: boolean;
  secrets: Secrets;
};

export function parseClassId(value: string | undefined): number {
  const id = /^[1-9]\d*$/.test(value ?? "") ? Number(value) : NaN;
  if (!Number.isSafeInteger(id)) throw new StagingTargetError("--class-id must be a positive whole number.");
  return id;
}

/** One run's settings. Throws before anything is contacted when one is missing or not staging's. */
export function readRunConfig(env: Env = process.env): RunConfig {
  const target = readTarget(env);
  const selection = parseProviderSelection(env.STAGING_PROVIDER || "both");
  const runTag = assertRunTag(env.STAGING_RUN_TAG ?? "");
  const runDir = env.STAGING_RUN_DIR || `test-results/staging-1278-${runTag}`;
  return {
    ...target,
    selection,
    runTag,
    runDir,
    manifestPath: `${runDir}/manifest.json`,
    classId: parseClassId(env.STAGING_CLASS_ID),
    keepArtifacts: env.STAGING_KEEP_ARTIFACTS === "1",
    secrets: readSecrets(env, selection)
  };
}

/** `config.ts check-target`: exits 1 with the reason when the environment names anything that isn't staging. */
function main(argv: string[]): number {
  if (argv[0] !== "check-target") {
    console.error("usage: config.ts check-target");
    return 2;
  }
  try {
    const target = readTarget(process.env);
    if (process.env.STAGING_NAMESPACE) {
      assertStagingNamespace(process.env.STAGING_NAMESPACE, process.env.STAGING_ALLOWED_NAMESPACES);
    }
    // Canonical origins, for the script to use in place of what was typed.
    console.log([target.appUrl, target.apiUrl, target.forgejoUrl].join("\n"));
    return 0;
  } catch (error) {
    if (!(error instanceof StagingTargetError)) throw error;
    console.error(`Refusing to run: ${error.message}`);
    return 1;
  }
}

if (/[\\/]staging-group-transitions[\\/]config\.ts$/.test(process.argv[1] ?? "")) {
  process.exitCode = main(process.argv.slice(2));
}
