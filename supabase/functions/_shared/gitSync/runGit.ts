/**
 * `runGit()`: the only code path in the handout-sync worker that spawns git
 * (docs/operations/handout-sync-worker.md).
 *
 * Repo names, SHAs and file contents in a sync all come from instructors or students, and git
 * can run commands without ever checking out a working tree: a transport such as `ext::`, an
 * option smuggled in as a positional (`--upload-pack=…`), a hook, a config file the worker did
 * not write, or an attribute that names a driver. Every one of those is closed here, in one
 * place, so the engine above it never builds an argv or an environment itself:
 *
 * - Callers pass a typed request per subcommand. Every caller-supplied string is validated
 *   (validate.ts) before argv exists, and a failure throws `InvalidSyncInputError` without
 *   spawning anything. Remote URLs are built here from a validated `owner/repo`, never taken from
 *   stored strings. Positionals follow `--` wherever the subcommand accepts it, and paths only
 *   ever travel on stdin.
 * - Every call carries the same `-c` hardening flags (§3.1, §8.1), so no call can forget one.
 * - The child gets `clearEnv: true` and an environment built from scratch (§8.2). The worker
 *   process holds the Supabase service-role key and the GitHub App private key, and neither may
 *   reach a git child or anything git spawns. The installation token travels only in
 *   `GIT_CONFIG_COUNT`/`KEY_0`/`VALUE_0`, so it never appears in argv (`ps`), a URL or a config
 *   file.
 * - Each call has a timeout, honors the job's `AbortSignal`, and caps captured output (§8.4).
 *   Git runs in its own process group and every kill goes to the whole group, so no helper git
 *   started outlives the call. `assertGitRuntime` checks at startup that this holds.
 * - stderr is redacted before it is logged, returned or put into an error.
 *
 * `runGit` returns the result of any exit, because several non-zero exits are answers rather than
 * failures (`merge-file` exits with the conflict count, `cat-file -e` exits 1 for a missing
 * object). `runGitChecked` is the variant for calls where any non-zero exit is a failure, and
 * `classifyGitFailure` maps a failed result onto the error types of §7.
 */
import {
  GitRepoArchivedError,
  GitSyncError,
  GitSyncRetryableError,
  GitSyncTerminalError,
  GitUnfetchableError,
  InvalidSyncInputError
} from "./errors.ts";
import { redactSecrets } from "./redact.ts";
import {
  EMPTY_TREE_SHA,
  type IndexBlobMode,
  validateAuthSecret,
  validateAuthUsername,
  validateBranchName,
  validateForgejoRepoFullName,
  validateGitDate,
  validateIdentityPart,
  validateIndexMode,
  validateIndexPath,
  validateLeaseExpectation,
  validateLocalPath,
  validateRepoFullName,
  validateSha,
  validateSyncBranch,
  validateToken,
  validateTrackingRef,
  validateTransitionBranch
} from "./validate.ts";

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

/** `merge-file --object-id` arrived in git 2.43. The image pins a newer git (§3.1). */
export const MIN_GIT_VERSION: readonly [number, number] = [2, 43];

/** The largest legitimate stdout is an `ls-tree -r` of a large repo (§8.4). */
export const STDOUT_CAP_BYTES = 64 * 1024 * 1024;
export const STDERR_CAP_BYTES = 1024 * 1024;

/**
 * Per-call timeouts (§8.4). Network calls get 10 minutes. Local plumbing gets 60 s, which the spec
 * fixes for `merge-file`, `ls-tree`, `diff-tree` and `update-index`, and which this module also
 * applies to the other local calls the spec leaves unspecified. `ls-remote` moves no objects, so it
 * gets 2 minutes: twice `http.lowSpeedTime`.
 */
export const DEFAULT_TIMEOUT_MS: Readonly<Record<GitOp, number>> = {
  init: 60_000,
  fetch: 600_000,
  "ls-remote": 120_000,
  push: 600_000,
  "diff-tree": 60_000,
  "ls-tree": 60_000,
  "merge-file": 60_000,
  "read-tree": 60_000,
  "update-index": 60_000,
  "write-tree": 60_000,
  "commit-tree": 60_000,
  "cat-file": 60_000,
  "count-objects": 60_000,
  "rev-parse": 60_000,
  "merge-base": 60_000,
  "rev-list": 60_000,
  "merge-tree": 120_000
};

/**
 * After SIGTERM, how long the process group gets before SIGKILL. SIGTERM comes first so git can
 * remove its lock and temp files (`shallow.lock`, `tmp_pack_*`).
 *
 * Git does NOT pass a signal on to the helpers it starts. Measured: after SIGTERM to `git fetch`,
 * `git-remote-https` was reparented to init and kept running, with the token in its environment.
 * So every git runs in its own process group (`detached: true`, which is `setsid` in Deno 2.x), and
 * every signal goes to the whole group. That needs no shell or `setsid` binary, which the
 * production image does not have.
 */
const KILL_GRACE_MS = 2_000;

/** After the child exits, how long to wait for a grandchild that still holds stdout or stderr. */
const PIPE_DRAIN_MS = 2_000;

/**
 * A fixed PATH. Git finds its own helpers through its compiled-in exec path, and the shell it uses
 * for the local transport resolves `git-upload-pack` from here. Inheriting the worker's PATH would
 * be the one parent variable left in the child.
 */
const CHILD_PATH = "/usr/local/bin:/usr/bin:/bin";

// ---------------------------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------------------------

export type GitOp =
  | "init"
  | "fetch"
  | "ls-remote"
  | "push"
  | "diff-tree"
  | "ls-tree"
  | "merge-file"
  | "read-tree"
  | "update-index"
  | "write-tree"
  | "commit-tree"
  | "cat-file"
  | "count-objects"
  | "rev-parse"
  | "merge-base"
  | "rev-list"
  | "merge-tree";

interface RequestBase {
  /** Absolute path of the bare repo the call runs against. The worker created it. */
  gitDir: string;
  /** Overrides `DEFAULT_TIMEOUT_MS` for this call. */
  timeoutMs?: number;
}

/** `git init --bare` with no template directory, so no sample hooks are ever written. */
export interface InitRequest extends RequestBase {
  op: "init";
}

/** What a fetch asks for. */
export type FetchTarget =
  /** One commit by SHA, stored under no ref (§5.1, §5.2 baseline). */
  | { kind: "sha"; sha: string }
  /**
   * A default branch, by the name the remote or GitHub gave, into a local tracking ref such as
   * `refs/remotes/student/default` (§5.2).
   */
  | { kind: "branch"; branch: string; trackingRef: string };

export interface FetchRequest extends RequestBase {
  op: "fetch";
  repo: string;
  target: FetchTarget;
  /**
   * Shallow depth. The handout sync passes 1. Seeding omits it: a shallow fetch cuts the history
   * that `isAncestor` and `revListCount` walk.
   */
  depth?: number;
}

/**
 * Reads the head of one sync branch on the remote (§5.2). Not part of `GitRequest`: callers use
 * `lsRemoteSyncBranch`, which parses the output, because ls-remote matches patterns against the
 * tail of each refname and so also prints decoys such as `refs/heads/x/refs/heads/sync-to-…`.
 */
interface LsRemoteRequest extends RequestBase {
  op: "ls-remote";
  repo: string;
  /** One branch by its full ref, or the remote's HEAD with the branch it names. */
  target: { kind: "branch"; branch: string; branchKind: BranchKind } | { kind: "head" };
}

/**
 * Which branches a request may name. `sync` is the handout sync's `sync-to-*`, `transition` is what
 * seeding creates (`import/*`, `archive/pre-split-job-*`), and `default` is a default branch whose
 * name came from the remote.
 */
export type BranchKind = "sync" | "transition" | "default";

/**
 * `push --force-with-lease` of one commit to one branch (§5.8), or the deletion of a sync branch
 * when `commit` is `null`.
 */
export type PushRequest = PushCommitRequest | PushDeleteRequest;

interface PushCommitRequest extends RequestBase {
  op: "push";
  repo: string;
  commit: string;
  branch: string;
  /** Defaults to `sync`. */
  branchKind?: BranchKind;
  /** Current branch head the push replaces, or `null` for "the branch must not exist". */
  expect: string | null;
}

/**
 * Deletes `branch` only while it is still at `expect`. There is no unleased delete: a student
 * commit pushed onto the branch after the caller read it makes git refuse with `lease_rejected`.
 */
interface PushDeleteRequest extends RequestBase {
  op: "push";
  repo: string;
  commit: null;
  branch: string;
  expect: string;
}

/** `diff-tree -r -z --no-renames` between two tree-ish SHAs (§5.3). */
export interface DiffTreeRequest extends RequestBase {
  op: "diff-tree";
  from: string;
  to: string;
  format: "raw" | "numstat";
}

/** `ls-tree -r -t -z --full-tree` of one tree-ish SHA (§5.4). */
export interface LsTreeRequest extends RequestBase {
  op: "ls-tree";
  treeish: string;
}

/**
 * `merge-file --object-id` of three blob ids (§5.5). The labels are fixed as the spec gives
 * them. Conflicted output is discarded by the engine, so they never reach a student (§11.2).
 */
export interface MergeFileRequest extends RequestBase {
  op: "merge-file";
  /** The student's blob at the baseline, `S:p`. */
  student: string;
  /** The old handout's blob, `F:p`. */
  handoutBefore: string;
  /** The new handout's blob, `H:p`. */
  handout: string;
}

/** `read-tree` into a private index file (§5.6). */
export interface ReadTreeRequest extends RequestBase {
  op: "read-tree";
  indexFile: string;
  treeish: string;
}

/** One `--index-info` record. A removal is written as mode 0 with the null object id. */
export type IndexInfoEntry =
  | { kind: "remove"; path: string }
  | { kind: "set"; path: string; mode: IndexBlobMode; oid: string };

/**
 * `update-index -z --index-info` with the records on stdin (§5.6). `--add --replace` is passed
 * whenever a record sets an entry. The engine sends removals in a call of their own first, so a
 * directory-to-file swap never collides in the index.
 */
export interface UpdateIndexRequest extends RequestBase {
  op: "update-index";
  indexFile: string;
  entries: readonly IndexInfoEntry[];
}

export interface WriteTreeRequest extends RequestBase {
  op: "write-tree";
  indexFile: string;
}

/** A commit identity. The same one is used as author and committer (§5.7). */
export interface GitIdentity {
  name: string;
  email: string;
}

/**
 * `commit-tree` with the message on stdin and identity and date in the environment, so the
 * commit is a pure function of its inputs (§5.7).
 */
export interface CommitTreeRequest extends RequestBase {
  op: "commit-tree";
  tree: string;
  parents: readonly string[];
  /** Written byte for byte. `commit-tree` does not clean up a message read with `-F`. */
  message: string;
  identity: GitIdentity;
  /** Author and committer date in git's raw form, `<unix seconds> <+|-HHMM>`. */
  date: string;
}

/**
 * The `cat-file` forms the engine needs. There is deliberately no form that prints a blob:
 * file content stays out of JavaScript memory (§2).
 */
export type CatFileRequest = RequestBase & { op: "cat-file"; object: string } & (
    | { mode: "exists"; peel?: "commit" | "tree" }
    | { mode: "type" }
    | { mode: "size" }
    | { mode: "commit" }
  );

/** `count-objects -v`, for `/work` usage reporting. */
export interface CountObjectsRequest extends RequestBase {
  op: "count-objects";
}

/** Resolves a commit id to itself (checking that it is one) or to its tree. */
export interface RevParseRequest extends RequestBase {
  op: "rev-parse";
  object: string;
  peel: "commit" | "tree";
}

/** `merge-base --is-ancestor`. Exit 0 is yes and 1 is no. */
export interface MergeBaseRequest extends RequestBase {
  op: "merge-base";
  ancestor: string;
  descendant: string;
}

/** `rev-list --count`: the commits reachable from `include` and not from `exclude`. With `firstParent`, a list. */
export interface RevListRequest extends RequestBase {
  op: "rev-list";
  include: string;
  exclude?: string;
  /** `rev-list --first-parent`: lists `include` and every commit its first parents lead to, instead of counting. */
  firstParent?: boolean;
}

/** A three-way merge of whole trees that touches no index or working tree. All three are commits. */
export interface MergeTreeRequest extends RequestBase {
  op: "merge-tree";
  mergeBase: string;
  ours: string;
  theirs: string;
}

export type GitRequest =
  | InitRequest
  | FetchRequest
  | PushRequest
  | DiffTreeRequest
  | LsTreeRequest
  | MergeFileRequest
  | ReadTreeRequest
  | UpdateIndexRequest
  | WriteTreeRequest
  | CommitTreeRequest
  | CatFileRequest
  | CountObjectsRequest
  | RevParseRequest
  | MergeBaseRequest
  | RevListRequest
  | MergeTreeRequest;

/**
 * The only variables `testOnly.extraEnv` may add. Proxies cannot weaken anything here: curl tunnels
 * https through a proxy with CONNECT, so TLS and the auth header still go end to end to GitHub.
 */
const TEST_EXTRA_ENV_KEYS: ReadonlySet<string> = new Set(["https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY"]);

function testExtraEnv(ctx: GitContext): Record<string, string> {
  const extra = ctx.testOnly?.extraEnv;
  if (extra === undefined) return {};
  for (const [key, value] of Object.entries(extra)) {
    if (!TEST_EXTRA_ENV_KEYS.has(key)) {
      throw new InvalidSyncInputError("testOnly.extraEnv key", key, "only proxy variables may be added");
    }
    if (typeof value !== "string" || /[\0\r\n]/.test(value)) {
      throw new InvalidSyncInputError(`testOnly.extraEnv.${key}`, value, "must be a single-line string");
    }
  }
  return { ...extra };
}

/** Every request `buildInvocation` handles, including the ones only this module issues. */
type AnyGitRequest = GitRequest | LsRemoteRequest;

// ---------------------------------------------------------------------------------------------
// Context and results
// ---------------------------------------------------------------------------------------------

/** Closed list of what a remote can be. `test_file` is refused in production. */
export type GitRemoteProvider = "github" | "forgejo" | "test_file";

/**
 * Where remotes live. Production uses `GITHUB_REMOTE` or `forgejoRemote()`. Hermetic tests use
 * `protocol: "file"` with a `remoteUrlFor` that returns `file://` URLs (§9.1). The protocol both
 * selects the allow list git enforces and is checked against every URL `remoteUrlFor` returns, so
 * a remote config cannot hand git a transport it did not declare.
 */
export interface RemoteConfig {
  /** Omitted: `https` is GitHub and `file` is `test_file`. A Forgejo remote must say so. */
  provider?: GitRemoteProvider;
  protocol: "https" | "http" | "file";
  /** Forgejo only: the configured transport base URL, without a trailing slash. */
  baseUrl?: string;
  remoteUrlFor(repoFullName: string): string;
}

const GITHUB_ORIGIN = "https://github.com";

export const GITHUB_REMOTE: RemoteConfig = {
  provider: "github",
  protocol: "https",
  remoteUrlFor: (repoFullName) => `${GITHUB_ORIGIN}/${repoFullName}.git`
};

/** `base` is FORGEJO_INTERNAL_URL, or FORGEJO_URL when that is unset. */
export function forgejoRemote(base: string): RemoteConfig {
  const baseUrl = base.replace(/\/+$/, "");
  const url = parseForgejoBase(baseUrl);
  return {
    provider: "forgejo",
    protocol: url.protocol === "http:" ? "http" : "https",
    baseUrl,
    remoteUrlFor: (repoFullName) => `${baseUrl}/${repoFullName}.git`
  };
}

function parseForgejoBase(baseUrl: string | undefined): URL {
  let url: URL | null = null;
  try {
    url = new URL(baseUrl ?? "");
  } catch {
    // Reported below.
  }
  if (
    url === null ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    // The value can hold credentials when it is misconfigured, so it is not echoed.
    throw new InvalidSyncInputError("Forgejo URL", "(redacted)", "must be a plain http(s) URL");
  }
  return url;
}

interface ResolvedRemote {
  provider: GitRemoteProvider;
  protocol: RemoteConfig["protocol"];
  /** The only http(s) origin this call may reach, and the one the auth header is scoped to. */
  origin: string | null;
  config: RemoteConfig;
}

function isProduction(): boolean {
  return Deno.env.get("NODE_ENV") === "production" || Deno.env.get("ENVIRONMENT") === "production";
}

function resolveRemote(ctx: GitContext): ResolvedRemote {
  const config = ctx.remote ?? GITHUB_REMOTE;
  const { protocol } = config;
  const provider =
    config.provider ?? (protocol === "https" ? "github" : protocol === "file" ? "test_file" : ("(none)" as never));
  const refuse = (why: string): never => {
    throw new InvalidSyncInputError("remote", `${String(provider)}/${String(protocol)}`, why);
  };
  switch (provider) {
    case "github":
      if (protocol !== "https") refuse("GitHub is reached over https only");
      return { provider, protocol, origin: GITHUB_ORIGIN, config };
    case "forgejo": {
      const url = parseForgejoBase(config.baseUrl);
      if (url.protocol !== `${protocol}:`) refuse("the protocol must be the configured Forgejo URL's");
      return { provider, protocol, origin: url.origin, config };
    }
    case "test_file":
      if (protocol !== "file") refuse("test_file uses file:// only");
      if (isProduction()) refuse("test_file is refused in production");
      return { provider, protocol, origin: null, config };
    default:
      return refuse("must be github, forgejo or test_file");
  }
}

/** What `runGit` logs for each call. It never includes the environment. */
export interface GitLogEntry {
  op: GitOp | "version";
  argv: string[];
  code: number;
  signal: Deno.Signal | null;
  durationMs: number;
  killedBy: KillReason | null;
  /** `<stream>:<cause>` when a pipe was not read to EOF (see `GitResult.incompleteOutput`). */
  incompleteOutput?: string;
  /** The last part of redacted stderr, only when the call failed. */
  stderrTail?: string;
}

export type GitLogger = (entry: GitLogEntry) => void;

/**
 * Test seams. None of these is set in production. `gitBinary` lets a test run a stand-in program
 * through the real spawn path (for example, one that prints its environment), which is why it is
 * an option on the context and not a raw-argv entry point.
 */
export interface GitTestHooks {
  gitBinary?: string;
  /** Called with the redacted argv immediately before each spawn. */
  onSpawn?: (argv: readonly string[]) => void;
  stdoutCapBytes?: number;
  stderrCapBytes?: number;
  killGraceMs?: number;
  /** Overrides `PIPE_DRAIN_MS`, so a test of a pipe held open past git's exit runs quickly. */
  pipeDrainMs?: number;
  /**
   * Added to the child's environment. Used only to point curl at a local proxy that never answers,
   * so a test can watch a real `git-remote-https` hang and get killed. Restricted to
   * `TEST_EXTRA_ENV_KEYS`, and anything else throws before spawning, so it cannot replace a
   * hardening variable (`GIT_ALLOW_PROTOCOL`, the extraheader, `PATH`, `HOME`, …).
   */
  extraEnv?: Record<string, string>;
}

/** Per-job settings shared by every call the job makes. */
export interface GitContext {
  /** The job directory. Becomes `HOME`, so nothing in the worker's real home is read. */
  home: string;
  /** GitHub installation token for this job (§8.2). Omit for local-only calls. */
  token?: string;
  /** Forgejo's basic-auth credential. Used only with a Forgejo remote, as `token` is only with GitHub. */
  credentials?: { username: string; secret: string };
  /** Fires at the job deadline. Kills the running child. */
  signal?: AbortSignal;
  /** Defaults to `GITHUB_REMOTE`. */
  remote?: RemoteConfig;
  /** Defaults to one `console.log` line per call. */
  log?: GitLogger;
  testOnly?: GitTestHooks;
}

type KillReason = "timeout" | "aborted" | "stdout_cap" | "stderr_cap";

export interface GitResult {
  op: GitOp | "version";
  /** Redacted argv, as logged. */
  argv: string[];
  code: number;
  signal: Deno.Signal | null;
  /** Raw bytes. Plumbing output can carry paths that are not valid UTF-8. */
  stdout: Uint8Array;
  /** Decoded and redacted. */
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  outputCapExceeded: "stdout" | "stderr" | null;
  /**
   * A pipe that was not read to EOF: reading it failed, or it stayed open past the drain window
   * after git exited (a grandchild holding it). The captured bytes for that stream are a prefix
   * of what git wrote, so a clean exit with this set is not a success.
   */
  incompleteOutput: { stream: "stdout" | "stderr"; cause: IncompleteCause } | null;
  durationMs: number;
}

/** Why a pipe was not read to EOF. */
export type IncompleteCause = "read_error" | "drain_timeout";

// ---------------------------------------------------------------------------------------------
// Building argv and environment
// ---------------------------------------------------------------------------------------------

interface Invocation {
  op: GitOp | "version";
  args: string[];
  cwd: string;
  /** Variables specific to this call, merged over the base environment. */
  extraEnv: Record<string, string>;
  stdin: Uint8Array | null;
  timeoutMs: number;
  /** Internal: runs after spawn and before stdin is written. Used only by the startup probe. */
  onSpawned?: (pid: number) => Promise<void>;
}

/**
 * The `-c` flags every call carries (§3.1, §8.1, §8.6 item 2). Command-line config is "protected"
 * in git's terms, so `safe.directory` is honored from here.
 *
 * Beyond the spec's list:
 * - `core.attributesFile=/dev/null`: git reads `$HOME/.config/git/attributes` regardless of
 *   `GIT_CONFIG_GLOBAL`. HOME is the job directory, so the file cannot exist, and this keeps it
 *   that way if HOME ever changes.
 * - `gc.auto=0` and `maintenance.auto=false`: a fetch can otherwise start `git gc --auto` or
 *   `git maintenance run --auto`, which would outlive the call and escape its timeout.
 */
function hardeningFlags(protocol: RemoteConfig["protocol"], safeDirectory: string): string[] {
  const config = [
    "core.hooksPath=/dev/null",
    `attr.tree=${EMPTY_TREE_SHA}`,
    "core.attributesFile=/dev/null",
    "credential.helper=",
    "fetch.recurseSubmodules=false",
    "submodule.recurse=false",
    "protocol.allow=never",
    `protocol.${protocol}.allow=always`,
    "core.fsmonitor=false",
    `safe.directory=${safeDirectory}`,
    // Memory per git child (§3.1). The budget, worst case, is roughly the sum of these:
    // packedGitLimit (128m of mmapped pack windows) + windowMemory (64m of delta search, with
    // one thread) + deltaBaseCacheAllowance (32m of inflated delta bases) + one blob under
    // bigFileThreshold (16m; larger blobs are streamed, not deltified). About 240 MiB, and a sync
    // runs one git child at a time, so two jobs on a 1 Gi pod stay well under the limit beside
    // the Deno heap (capped at 384 MiB in the image).
    "pack.threads=1",
    "pack.windowMemory=64m",
    "core.packedGitLimit=128m",
    "core.deltaBaseCacheAllowance=32m",
    "core.bigFileThreshold=16m",
    // A redirect would carry the auth header to wherever the server points.
    "http.followRedirects=false",
    "http.lowSpeedLimit=1000",
    "http.lowSpeedTime=60",
    "gc.auto=0",
    "maintenance.auto=false"
  ];
  return config.flatMap((c) => ["-c", c]);
}

/**
 * The child's whole environment (§8.2). `GIT_TRACE*`, `GIT_CURL_VERBOSE` and everything else in
 * the worker's environment are absent because `clearEnv` starts from nothing.
 *
 * `GIT_ATTR_NOSYSTEM=1` is the attributes counterpart of `GIT_CONFIG_NOSYSTEM`: without it git
 * reads `/etc/gitattributes` from the image.
 */
function baseEnv(ctx: GitContext, remote: ResolvedRemote): Record<string, string> {
  const env: Record<string, string> = {
    PATH: CHILD_PATH,
    HOME: ctx.home,
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: remote.protocol
  };
  const auth = authFor(ctx, remote);
  if (auth !== null) {
    env.GIT_CONFIG_COUNT = "1";
    // A file remote never makes an HTTP request, so its scope only has to be one nothing uses.
    env.GIT_CONFIG_KEY_0 = `http.${remote.origin ?? GITHUB_ORIGIN}/.extraheader`;
    env.GIT_CONFIG_VALUE_0 = auth.header;
  }
  return env;
}

interface Auth {
  header: string;
  /** Strings that must never appear in a log line or error. */
  secrets: string[];
}

function authFor(ctx: GitContext, remote: ResolvedRemote): Auth | null {
  if (ctx.token !== undefined && ctx.credentials !== undefined) {
    throw new InvalidSyncInputError("git credential", "(redacted)", "token and credentials are exclusive");
  }
  let username: string;
  let secret: string;
  if (ctx.token !== undefined) {
    if (remote.provider === "forgejo") {
      throw new InvalidSyncInputError("git credential", "(redacted)", "a GitHub token can't go to Forgejo");
    }
    username = "x-access-token";
    secret = validateToken(ctx.token);
  } else if (ctx.credentials !== undefined) {
    if (remote.provider === "github") {
      throw new InvalidSyncInputError("git credential", "(redacted)", "a Forgejo credential can't go to GitHub");
    }
    username = validateAuthUsername(ctx.credentials.username);
    secret = validateAuthSecret(ctx.credentials.secret);
  } else return null;
  // Both validators admit only ASCII, so btoa's Latin-1 input rule holds.
  const basic = btoa(`${username}:${secret}`);
  const header = `AUTHORIZATION: basic ${basic}`;
  return { header, secrets: [secret, basic, header] };
}

/** The raw credential, its base64 payload and the whole header. */
function knownSecrets(ctx: GitContext, remote: ResolvedRemote): string[] {
  return authFor(ctx, remote)?.secrets ?? [];
}

/**
 * Builds the URL for `owner/repo` and checks it against the remote. An http(s) URL must be on the
 * remote's exact origin with no userinfo, because the auth header is scoped to that origin and
 * nothing else should receive it. A Forgejo URL must also be exactly the configured base plus
 * the repo. A `file` remote may only return `file://` URLs.
 */
function remoteUrl(repo: string, remote: ResolvedRemote): string {
  const name = remote.provider === "forgejo" ? validateForgejoRepoFullName(repo) : validateRepoFullName(repo);
  const raw = remote.config.remoteUrlFor(name);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidSyncInputError("remote url", raw, "does not parse");
  }
  const ok =
    remote.origin === null
      ? url.protocol === "file:" && url.host === ""
      : url.origin === remote.origin &&
        (remote.provider !== "forgejo" || raw === `${remote.config.baseUrl}/${name}.git`);
  if (!ok || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new InvalidSyncInputError("remote url", raw, `is not a plain ${remote.protocol} URL`);
  }
  return raw;
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1_000_000) {
    throw new InvalidSyncInputError(field, String(value), "must be a positive integer");
  }
  return value;
}

/**
 * Validates `req` and returns the argv tail, cwd, per-call environment and stdin. Everything that
 * can throw `InvalidSyncInputError` runs here, before `spawnGit` is reached.
 */
function buildInvocation(req: AnyGitRequest, ctx: GitContext): Invocation {
  const remote = resolveRemote(ctx);
  validateLocalPath(ctx.home, "home");
  const gitDir = validateLocalPath(req.gitDir, "gitDir");
  const timeoutMs = req.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS[req.op] : positiveInt(req.timeoutMs, "timeoutMs");
  const prefix = ["--no-replace-objects", ...hardeningFlags(remote.protocol, gitDir)];
  const inRepo = (...rest: string[]) => [`--git-dir=${gitDir}`, ...prefix, ...rest];
  const extraEnv: Record<string, string> = {};
  let stdin: Uint8Array | null = null;
  let args: string[];
  let cwd = gitDir;

  switch (req.op) {
    case "init":
      // No --git-dir: the directory is the positional, and it does not exist yet.
      cwd = ctx.home;
      args = [...prefix, "-c", "init.defaultBranch=main", "init", "--bare", "--quiet", "--template=", "--", gitDir];
      break;

    case "fetch": {
      const url = remoteUrl(req.repo, remote);
      const refspec =
        req.target.kind === "sha"
          ? validateSha(req.target.sha, "fetch sha")
          : req.target.kind === "branch"
            ? `+refs/heads/${validateBranchName(req.target.branch)}:${validateTrackingRef(req.target.trackingRef)}`
            : invalidVariant("fetch target", req.target);
      const depth = req.depth === undefined ? [] : [`--depth=${positiveInt(req.depth, "depth")}`];
      args = inRepo(
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        ...depth,
        "--",
        url,
        refspec
      );
      break;
    }

    case "ls-remote": {
      const url = remoteUrl(req.repo, remote);
      args =
        req.target.kind === "head"
          ? inRepo("ls-remote", "--symref", "--", url, "HEAD")
          : inRepo(
              "ls-remote",
              "--refs",
              "--",
              url,
              `refs/heads/${checkBranch(req.target.branch, req.target.branchKind)}`
            );
      break;
    }

    case "push": {
      const url = remoteUrl(req.repo, remote);
      const branch =
        req.commit === null ? validateSyncBranch(req.branch) : checkBranch(req.branch, req.branchKind ?? "sync");
      // A delete (`:refs/heads/<branch>`) must name the head it removes; `null` there would be
      // "delete only if absent", which git accepts and which means nothing.
      const commit = req.commit === null ? "" : validateSha(req.commit, "push commit");
      const expect =
        req.commit === null
          ? validateSha(req.expect, "push delete lease expectation")
          : (validateLeaseExpectation(req.expect) ?? "");
      args = inRepo(
        "push",
        "--no-verify",
        "--no-recurse-submodules",
        `--force-with-lease=refs/heads/${branch}:${expect}`,
        "--",
        url,
        `${commit}:refs/heads/${branch}`
      );
      break;
    }

    case "diff-tree": {
      // diff-tree's `--` separates tree-ishes from pathspecs, so the validated SHAs come first and
      // the trailing `--` says "no pathspec". The same holds for ls-tree.
      const format = req.format === "raw" ? "--raw" : req.format === "numstat" ? "--numstat" : null;
      if (format === null) throw new InvalidSyncInputError("diff-tree format", String(req.format), "raw or numstat");
      args = inRepo(
        "diff-tree",
        "-r",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        format,
        validateSha(req.from, "diff-tree from"),
        validateSha(req.to, "diff-tree to"),
        "--"
      );
      break;
    }

    case "ls-tree":
      args = inRepo("ls-tree", "-r", "-t", "-z", "--full-tree", validateSha(req.treeish, "ls-tree treeish"), "--");
      break;

    case "merge-file":
      args = inRepo(
        "merge-file",
        "--object-id",
        "-L",
        "yours",
        "-L",
        "handout-before",
        "-L",
        "handout",
        "--",
        validateSha(req.student, "merge-file student"),
        validateSha(req.handoutBefore, "merge-file handoutBefore"),
        validateSha(req.handout, "merge-file handout")
      );
      break;

    case "read-tree":
      extraEnv.GIT_INDEX_FILE = validateLocalPath(req.indexFile, "indexFile");
      args = inRepo("read-tree", "--", validateSha(req.treeish, "read-tree treeish"));
      break;

    case "update-index": {
      extraEnv.GIT_INDEX_FILE = validateLocalPath(req.indexFile, "indexFile");
      if (!Array.isArray(req.entries)) throw new InvalidSyncInputError("entries", "(not an array)", "array");
      const records: string[] = [];
      let sets = false;
      for (const entry of req.entries) {
        const path = validateIndexPath(entry.path);
        if (entry.kind === "remove") {
          records.push(`0 ${"0".repeat(40)}\t${path}\0`);
        } else if (entry.kind === "set") {
          sets = true;
          records.push(`${validateIndexMode(entry.mode)} ${validateSha(entry.oid, "index oid")}\t${path}\0`);
        } else {
          invalidVariant("index entry", entry);
        }
      }
      stdin = new TextEncoder().encode(records.join(""));
      args = inRepo("update-index", "-z", ...(sets ? ["--add", "--replace"] : []), "--index-info");
      break;
    }

    case "write-tree":
      extraEnv.GIT_INDEX_FILE = validateLocalPath(req.indexFile, "indexFile");
      args = inRepo("write-tree");
      break;

    case "commit-tree": {
      const tree = validateSha(req.tree, "commit-tree tree");
      if (!Array.isArray(req.parents)) throw new InvalidSyncInputError("parents", "(not an array)", "array");
      const parents = req.parents.flatMap((p) => ["-p", validateSha(p, "commit-tree parent")]);
      if (typeof req.message !== "string" || req.message.includes("\0")) {
        throw new InvalidSyncInputError("commit message", "(message)", "must be a string without NUL");
      }
      const name = validateIdentityPart(req.identity?.name, "identity name");
      const email = validateIdentityPart(req.identity?.email, "identity email");
      // `@` selects git's raw-timestamp parser. Without it git guesses the format and rejects a
      // value with fewer than nine digits ("0 +0000" is an invalid date to git 2.43).
      // `validateGitDate` admits only `<digits> <+|-HHMM>`, so the prefix is never doubled.
      const date = `@${validateGitDate(req.date)}`;
      Object.assign(extraEnv, {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
        GIT_COMMITTER_DATE: date
      });
      stdin = new TextEncoder().encode(req.message);
      args = inRepo("commit-tree", "--no-gpg-sign", ...parents, "-F", "-", "--", tree);
      break;
    }

    case "cat-file": {
      const object = validateSha(req.object, "cat-file object");
      switch (req.mode) {
        case "exists": {
          const peel =
            req.peel === undefined ? "" : req.peel === "commit" || req.peel === "tree" ? `^{${req.peel}}` : null;
          if (peel === null) throw new InvalidSyncInputError("cat-file peel", String(req.peel), "commit or tree");
          args = inRepo("cat-file", "-e", "--", `${object}${peel}`);
          break;
        }
        case "type":
          args = inRepo("cat-file", "-t", "--", object);
          break;
        case "size":
          args = inRepo("cat-file", "-s", "--", object);
          break;
        case "commit":
          args = inRepo("cat-file", "commit", "--", object);
          break;
        default:
          invalidVariant("cat-file mode", req);
      }
      break;
    }

    case "count-objects":
      args = inRepo("count-objects", "-v");
      break;

    case "rev-parse": {
      const object = validateSha(req.object, "rev-parse object");
      if (req.peel !== "commit" && req.peel !== "tree") {
        throw new InvalidSyncInputError("rev-parse peel", String(req.peel), "commit or tree");
      }
      args = inRepo("rev-parse", "--verify", "--end-of-options", `${object}^{${req.peel}}`);
      break;
    }

    case "merge-base":
      args = inRepo(
        "merge-base",
        "--is-ancestor",
        validateSha(req.ancestor, "merge-base ancestor"),
        validateSha(req.descendant, "merge-base descendant")
      );
      break;

    case "rev-list":
      args = inRepo(
        "rev-list",
        req.firstParent ? "--first-parent" : "--count",
        validateSha(req.include, "rev-list include"),
        ...(req.exclude === undefined ? [] : [`^${validateSha(req.exclude, "rev-list exclude")}`]),
        "--"
      );
      break;

    case "merge-tree":
      args = inRepo(
        "merge-tree",
        "--write-tree",
        "--no-messages",
        "--name-only",
        "-z",
        `--merge-base=${validateSha(req.mergeBase, "merge-tree base")}`,
        validateSha(req.ours, "merge-tree ours"),
        validateSha(req.theirs, "merge-tree theirs")
      );
      break;

    default:
      invalidVariant("git op", req);
  }

  return { op: req.op, args, cwd, extraEnv, stdin, timeoutMs };
}

function checkBranch(branch: string, kind: BranchKind): string {
  if (kind === "sync") return validateSyncBranch(branch);
  if (kind === "transition") return validateTransitionBranch(branch);
  if (kind === "default") return validateBranchName(branch);
  throw new InvalidSyncInputError("branch kind", String(kind), "must be sync, transition or default");
}

function invalidVariant(field: string, value: unknown): never {
  const tag =
    value !== null && typeof value === "object"
      ? JSON.stringify(
          (value as { op?: unknown; kind?: unknown; mode?: unknown }).op ??
            (value as { kind?: unknown }).kind ??
            (value as { mode?: unknown }).mode
        )
      : String(value);
  throw new InvalidSyncInputError(field, String(tag), "unknown variant");
}

// ---------------------------------------------------------------------------------------------
// Spawning
// ---------------------------------------------------------------------------------------------

/**
 * Runs one git call. Throws `InvalidSyncInputError` before spawning if any input is invalid, and
 * `GitSyncRetryableError("deadline_exceeded")` without spawning if the job signal has already
 * fired. Otherwise returns the result of whatever exit the child made, including a kill.
 */
export async function runGit(req: GitRequest, ctx: GitContext): Promise<GitResult> {
  return await spawnGit(buildInvocation(req, ctx), ctx);
}

/**
 * `runGit`, then throws the classified error for any exit other than a clean 0. Use it for calls
 * where a non-zero exit carries no answer.
 */
export async function runGitChecked(req: GitRequest, ctx: GitContext): Promise<GitResult> {
  const result = await runGit(req, ctx);
  const error = classifyGitFailure(result);
  if (error) throw error;
  return result;
}

/**
 * The head of `refs/heads/<branch>` on the remote, or `null` when that exact ref does not exist
 * (§5.2, §5.8). Throws the classified error when ls-remote fails.
 *
 * ls-remote matches a pattern against the TAIL of each refname, so asking for
 * `refs/heads/sync-to-abc1234` also prints `refs/heads/x/refs/heads/sync-to-abc1234`, and sorts it
 * first. A student can create that ref. Only the line whose refname is exactly the one asked for
 * counts.
 */
export async function lsRemoteSyncBranch(
  req: { gitDir: string; repo: string; branch: string; timeoutMs?: number },
  ctx: GitContext
): Promise<{ sha: string } | null> {
  return await lsRemote({ ...req, branchKind: "sync" }, ctx);
}

/** `lsRemoteSyncBranch` for any branch kind. */
export async function lsRemote(
  req: { gitDir: string; repo: string; branch: string; branchKind: BranchKind; timeoutMs?: number },
  ctx: GitContext
): Promise<{ sha: string } | null> {
  const branch = checkBranch(req.branch, req.branchKind);
  const { gitDir, repo, timeoutMs } = req;
  const target = { kind: "branch" as const, branch, branchKind: req.branchKind };
  const result = await spawnGit(buildInvocation({ op: "ls-remote", gitDir, repo, timeoutMs, target }, ctx), ctx);
  const error = classifyGitFailure(result);
  if (error) throw error;
  return parseLsRemoteExact(new TextDecoder().decode(result.stdout), `refs/heads/${branch}`);
}

/**
 * The remote's default branch and its head, or `null` when the remote is empty. Read from git
 * itself, so it works the same on every provider.
 */
export async function lsRemoteDefaultBranch(
  req: { gitDir: string; repo: string; timeoutMs?: number },
  ctx: GitContext
): Promise<{ branch: string; sha: string } | null> {
  const result = await spawnGit(buildInvocation({ ...req, op: "ls-remote", target: { kind: "head" } }, ctx), ctx);
  const error = classifyGitFailure(result);
  if (error) throw error;
  const stdout = new TextDecoder().decode(result.stdout);
  const head = parseLsRemoteExact(
    stdout
      .split("\n")
      .filter((l) => !l.startsWith("ref: "))
      .join("\n"),
    "HEAD"
  );
  if (head === null) return null;
  const symrefs = stdout.split("\n").filter((l) => l.startsWith("ref: refs/heads/") && l.endsWith("\tHEAD"));
  if (symrefs.length !== 1) throw new GitSyncError("ls-remote did not name the default branch", "git_failed", true);
  const branch = symrefs[0].slice("ref: refs/heads/".length, -"\tHEAD".length);
  return { branch: validateBranchName(branch, "default branch"), sha: head.sha };
}

/** The commit itself, or its tree. Throws when the object is missing or isn't a commit. */
export async function revParse(
  gitDir: string,
  commit: string,
  peel: "commit" | "tree",
  ctx: GitContext
): Promise<string> {
  const result = await runGitChecked({ op: "rev-parse", gitDir, object: commit, peel }, ctx);
  return validateSha(new TextDecoder().decode(result.stdout).trim(), "rev-parse output");
}

/** Whether `ancestor` is reachable from `descendant` (a commit is its own ancestor). Both must exist locally. */
export async function isAncestor(
  gitDir: string,
  ancestor: string,
  descendant: string,
  ctx: GitContext
): Promise<boolean> {
  const result = await runGit({ op: "merge-base", gitDir, ancestor, descendant }, ctx);
  if (isAnswer(result, 1)) return false;
  const error = classifyGitFailure(result);
  if (error) throw error;
  return true;
}

export async function revListCount(
  gitDir: string,
  include: string,
  exclude: string | undefined,
  ctx: GitContext
): Promise<number> {
  const result = await runGitChecked({ op: "rev-list", gitDir, include, exclude }, ctx);
  const count = new TextDecoder().decode(result.stdout).trim();
  if (!/^\d+$/.test(count)) throw new GitSyncError("rev-list printed no count", "git_failed", true);
  return Number(count);
}

/**
 * Whether following only the first parent of each commit leads from `descendant` to `ancestor`: a branch at `descendant`
 * was then once at `ancestor` itself. `../firstParentLineage.ts` asks GitHub the same. Both must exist locally.
 */
export async function isFirstParentAncestor(
  gitDir: string,
  ancestor: string,
  descendant: string,
  ctx: GitContext
): Promise<boolean> {
  const result = await runGitChecked({ op: "rev-list", gitDir, include: descendant, firstParent: true }, ctx);
  return new TextDecoder().decode(result.stdout).split("\n").includes(ancestor.toLowerCase());
}

/** Merges `theirs` into `ours` relative to `mergeBase`. `null` means the merge has conflicts. */
export async function mergeTreeWriteTree(
  gitDir: string,
  input: { mergeBase: string; ours: string; theirs: string },
  ctx: GitContext
): Promise<string | null> {
  const result = await runGit({ op: "merge-tree", gitDir, ...input }, ctx);
  if (isAnswer(result, 1)) return null;
  const error = classifyGitFailure(result);
  if (error) throw error;
  return validateSha(new TextDecoder().decode(result.stdout).split("\0")[0], "merge-tree output");
}

/** Writes a commit and returns its id, which is a pure function of the request. */
export async function commitTree(req: Omit<CommitTreeRequest, "op">, ctx: GitContext): Promise<string> {
  const result = await runGitChecked({ ...req, op: "commit-tree" }, ctx);
  return validateSha(new TextDecoder().decode(result.stdout).trim(), "commit-tree output");
}

/** Pushes one commit to a transition branch or a default branch, guarded by `--force-with-lease`. */
export async function pushRef(
  req: {
    gitDir: string;
    repo: string;
    commit: string;
    branch: string;
    branchKind: "transition" | "default";
    expect: string | null;
  },
  ctx: GitContext
): Promise<void> {
  await runGitChecked({ ...req, op: "push" }, ctx);
}

/** True when the child finished on its own with this exit status, so the status is an answer. */
function isAnswer(result: GitResult, code: number): boolean {
  return (
    result.code === code &&
    result.signal === null &&
    !result.aborted &&
    !result.timedOut &&
    result.outputCapExceeded === null &&
    result.incompleteOutput === null
  );
}

/**
 * Picks the line for exactly `refname` out of ls-remote output (`<sha>\t<refname>` per line).
 * Every other line is ignored. The same refname twice, or a malformed sha on its line, is an error
 * rather than a guess.
 */
export function parseLsRemoteExact(stdout: string, refname: string): { sha: string } | null {
  let found: string | null = null;
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0 || line.slice(tab + 1) !== refname) continue;
    if (found !== null) {
      throw new GitSyncError(`ls-remote listed ${refname} more than once`, "git_failed", true);
    }
    const sha = line.slice(0, tab);
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new GitSyncError(`ls-remote printed a malformed sha for ${refname}`, "git_failed", true);
    }
    found = sha;
  }
  return found === null ? null : { sha: found };
}

async function spawnGit(inv: Invocation, ctx: GitContext): Promise<GitResult> {
  const remote = resolveRemote(ctx);
  const secrets = knownSecrets(ctx, remote);
  const argv = ["git", ...inv.args].map((a) => redactSecrets(a, secrets));
  if (ctx.signal?.aborted) {
    throw new GitSyncRetryableError(`git ${inv.op} not started: job deadline reached`, "deadline_exceeded");
  }
  // Test variables go first, so the base environment would win even if the key check were bypassed.
  const env = { ...testExtraEnv(ctx), ...baseEnv(ctx, remote), ...inv.extraEnv };
  const stdoutCap = ctx.testOnly?.stdoutCapBytes ?? STDOUT_CAP_BYTES;
  const stderrCap = ctx.testOnly?.stderrCapBytes ?? STDERR_CAP_BYTES;
  const killGraceMs = ctx.testOnly?.killGraceMs ?? KILL_GRACE_MS;

  ctx.testOnly?.onSpawn?.(argv);
  const started = performance.now();
  // `detached` is spelled out in the type because older Deno typings (2.3) lack it. Where the
  // runtime ignores it, `assertChildProcessGroups` fails at startup.
  const options: Deno.CommandOptions & { detached?: boolean } = {
    args: inv.args,
    cwd: inv.cwd,
    clearEnv: true,
    env,
    // Its own process group, so a kill reaches the helpers git starts. See KILL_GRACE_MS.
    detached: true,
    stdin: inv.stdin ? "piped" : "null",
    stdout: "piped",
    stderr: "piped"
  };
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(ctx.testOnly?.gitBinary ?? "git", options).spawn();
  } catch (e) {
    // A missing git binary or a missing cwd (the job directory removed under us). Neither says
    // anything about the repo, so it is retryable infrastructure failure, not a terminal one.
    const why = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    throw new GitSyncError(`git ${inv.op} could not be started: ${redactSecrets(why, secrets)}`, "spawn_failed", true);
  }

  // Signals the whole group. If there is no group to signal (every member has exited, or a Deno
  // whose `detached` does not call setsid), it falls back to the child alone.
  const signalGroup = (signal: Deno.Signal) => {
    try {
      Deno.kill(-child.pid, signal);
      return;
    } catch {
      // ESRCH: no such group.
    }
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
  };

  let killedBy: KillReason | null = null;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const kill = (reason: KillReason) => {
    if (killedBy !== null) return;
    killedBy = reason;
    signalGroup("SIGTERM");
    escalation = setTimeout(() => signalGroup("SIGKILL"), killGraceMs);
  };

  const timer = setTimeout(() => kill("timeout"), inv.timeoutMs);
  const onAbort = () => kill("aborted");
  ctx.signal?.addEventListener("abort", onAbort, { once: true });

  const stdoutReader = capture(child.stdout, stdoutCap, () => kill("stdout_cap"));
  const stderrReader = capture(child.stderr, stderrCap, () => kill("stderr_cap"));
  const stdin = inv.stdin;
  const stdinDone = (async () => {
    // A failing hook must not leave the child waiting on stdin, so its error is swallowed here.
    // The probe that uses it records its own failure.
    if (inv.onSpawned) await inv.onSpawned(child.pid).catch(() => {});
    if (stdin) await writeStdin(child.stdin, stdin);
  })();

  let status: Deno.CommandStatus;
  try {
    status = await child.status;
  } finally {
    clearTimeout(timer);
    clearTimeout(escalation);
    ctx.signal?.removeEventListener("abort", onAbort);
    // Nothing git started may outlive the call, whether git exited on its own or was killed. With
    // the group already empty this is a no-op (ESRCH). It never reaches the child's pid alone,
    // which has been reaped by now and could belong to an unrelated process.
    try {
      Deno.kill(-child.pid, "SIGKILL");
    } catch {
      // No group left.
    }
  }
  await stdinDone;
  // A grandchild that git started can keep a pipe open after git itself is gone. Give the readers
  // a moment to see EOF, then stop waiting for them.
  const [out, err] = await settleWithin(ctx.testOnly?.pipeDrainMs ?? PIPE_DRAIN_MS, [stdoutReader, stderrReader]);
  const stdout = out.bytes;
  const stderrBytes = err.bytes;
  const incompleteOutput = out.incomplete
    ? { stream: "stdout" as const, cause: out.incomplete }
    : err.incomplete
      ? { stream: "stderr" as const, cause: err.incomplete }
      : null;

  const stderr = redactSecrets(new TextDecoder().decode(stderrBytes), secrets);
  const signal = status.signal ?? null;
  const reason = killedBy as KillReason | null;
  const result: GitResult = {
    op: inv.op,
    argv,
    code: status.code,
    signal,
    stdout,
    stderr,
    timedOut: reason === "timeout",
    aborted: reason === "aborted",
    outputCapExceeded: reason === "stdout_cap" ? "stdout" : reason === "stderr_cap" ? "stderr" : null,
    incompleteOutput,
    durationMs: Math.round(performance.now() - started)
  };
  const failed = status.code !== 0 || signal !== null || incompleteOutput !== null;
  (ctx.log ?? defaultLog)({
    op: inv.op,
    argv,
    code: status.code,
    signal,
    durationMs: result.durationMs,
    killedBy: reason,
    ...(incompleteOutput ? { incompleteOutput: `${incompleteOutput.stream}:${incompleteOutput.cause}` } : {}),
    ...(failed ? { stderrTail: tail(stderr, 1000) } : {})
  });
  return result;
}

function defaultLog(entry: GitLogEntry): void {
  console.log(JSON.stringify({ msg: "git", ...entry }));
}

interface CaptureResult {
  bytes: Uint8Array;
  /** Set when the stream was not read to EOF. Stopping at the output cap is not counted here. */
  incomplete: IncompleteCause | null;
}

interface Capture {
  done: Promise<CaptureResult>;
  /** Stops reading after the drain window. The result then reports `drain_timeout`. */
  cancel(): void;
}

/**
 * Reads a child pipe into memory up to `cap` bytes. Past the cap it calls `onExceed` (which kills
 * the child) and stops reading, so the child also sees a closed pipe.
 */
export function capture(stream: ReadableStream<Uint8Array>, cap: number, onExceed: () => void): Capture {
  const reader = stream.getReader();
  let drainTimedOut = false;
  const done = (async (): Promise<CaptureResult> => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let readError = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (total + value.byteLength > cap) {
          chunks.push(value.subarray(0, cap - total));
          total = cap;
          onExceed();
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } catch {
      // The pipe broke, or a cancel after the drain window rejected the pending read. Keep what
      // was read, and report it as incomplete.
      readError = true;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    // A cancel makes the pending read return `done`, which looks like EOF, so the flag decides.
    const incomplete = drainTimedOut ? "drain_timeout" : readError ? "read_error" : null;
    return { bytes: out, incomplete };
  })();
  return {
    done,
    cancel: () => {
      drainTimedOut = true;
      void reader.cancel().catch(() => {});
    }
  };
}

/**
 * Waits up to `ms` for every capture to reach EOF, then cancels the ones still open. A capture
 * that already finished is unaffected by the cancel, because its result was computed first.
 */
export async function settleWithin(ms: number, captures: Capture[]): Promise<CaptureResult[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const all = Promise.all(captures.map((c) => c.done));
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), ms);
  });
  const first = await Promise.race([all, expired]);
  clearTimeout(timer);
  if (first === "expired") for (const c of captures) c.cancel();
  return await all;
}

/** Writes stdin and closes it. A child that exits early breaks the pipe, which is not an error here. */
async function writeStdin(stream: WritableStream<Uint8Array>, bytes: Uint8Array): Promise<void> {
  const writer = stream.getWriter();
  try {
    await writer.write(bytes);
    await writer.close();
  } catch {
    // The child's exit status says what went wrong.
  }
}

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

// ---------------------------------------------------------------------------------------------
// Failure classification (§7)
// ---------------------------------------------------------------------------------------------

// Every pattern here is a literal or a literal with a bounded tail, so matching is linear in the
// size of stderr (up to the 1 MiB cap). A backtracking pattern over capped stderr would block the
// event loop, and with it the job heartbeat, for minutes.
const DISK_FULL_RE = /No space left on device|ENOSPC/i;
/** GitHub's rejection line. Anchored, so a path or message that merely contains "GH001" is ignored. */
const GH001_RE = /^remote: error: GH001:/m;
/**
 * GitHub's classic branch protection and rulesets, and Forgejo's pre-receive hook. Anchored for the
 * same reason as GH001.
 */
const PROTECTED_BRANCH_RE =
  /^remote: error: GH0(?:06|13):|^remote: (?:Forgejo|Gitea): Not allowed to push to protected branch/m;
const LEASE_RE = /\(stale info\)|cannot lock ref|incorrect old value|failed to update ref/i;
const UNFETCHABLE_RE = /not our ref|unadvertised object|couldn't find remote ref|no such remote ref/i;
const REPO_NOT_FOUND_RE = /Repository not found/i;
/** GitHub's read-only push rejection on an archived repository (paired with HTTP 403). */
const ARCHIVED_REPO_RE = /archived so is read-only|repository was archived/i;
const AUTH_RE =
  /returned error: 40[13]\b|HTTP 40[13]\b|Authentication failed|could not read Username|terminal prompts disabled|Permission to \S{1,200} denied/i;
const NETWORK_RE = new RegExp(
  [
    "RPC failed",
    "early EOF",
    "the remote end hung up unexpectedly",
    "unexpected disconnect",
    "Could not resolve host",
    "Failed to connect",
    "Connection (?:timed out|reset|refused)",
    "Operation timed out",
    "transfer closed",
    "Empty reply from server",
    "SSL_(?:read|write|connect)",
    "GnuTLS",
    "gnutls_handshake",
    "TLS connection",
    "HTTP/2 stream",
    "index-pack failed",
    "invalid index-pack output"
  ].join("|"),
  "i"
);
/** An HTTP status in git's output. Only 5xx is a network failure; 4xx is the request's fault. */
const HTTP_STATUS_RE = /(?:returned error:|HTTP) ([1-5]\d\d)\b/;

/** Ops that talk to a remote. Transport failures are only believed from these. */
const NETWORK_OPS = new Set(["fetch", "ls-remote", "push"]);

/**
 * The path in GitHub's "remote: error: File <path> is <n> MB; this exceeds GitHub's file size
 * limit" line, or undefined. Parsed with string searches, not a regex, so it stays linear: a lazy
 * `File (.+?) is` is quadratic on input such as "File File File …".
 */
export function gh001Path(stderr: string): string | undefined {
  const prefix = "remote: error: File ";
  for (const line of stderr.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    const marker = line.lastIndexOf(" is ");
    if (marker <= prefix.length) continue;
    if (!/^ is [\d.]{1,20} MB; this exceeds/.test(line.slice(marker, marker + 64))) continue;
    return line.slice(prefix.length, marker);
  }
  return undefined;
}

/**
 * Maps a git child's (already redacted) stderr to an error type, or `null` when the text matches
 * no known failure. Exported so the patterns can be tested against captured git output.
 *
 * Each class is believed only from the ops that can produce it: `GH001` and lease failures only
 * from `push`, unfetchable objects only from `fetch`, transport failures only from ops that talk to
 * a remote. A local op whose stderr echoes a path or message containing those words therefore stays
 * unclassified. Order matters where one failure prints another's symptom: `ENOSPC` during
 * `index-pack` also prints `early EOF`, and a 403 also prints `RPC failed`.
 */
export function classifyGitStderr(op: string, stderr: string): GitSyncError | null {
  const detail = tail(stderr.trim(), 2000);
  if (op === "push" && GH001_RE.test(stderr)) {
    const path = gh001Path(stderr);
    return new GitSyncTerminalError(
      `git ${op}: GitHub refused a file over its size limit${path ? ` (${path})` : ""}: ${detail}`,
      "file_too_large",
      path
    );
  }
  if (DISK_FULL_RE.test(stderr)) {
    return new GitSyncRetryableError(`git ${op}: disk full: ${detail}`, "disk_full");
  }
  if (op === "push" && PROTECTED_BRANCH_RE.test(stderr)) {
    return new GitSyncRetryableError(`git ${op}: a branch rule refused the push: ${detail}`, "protected_branch");
  }
  if (op === "push" && LEASE_RE.test(stderr)) {
    return new GitSyncRetryableError(`git ${op}: branch lease rejected: ${detail}`, "lease_rejected");
  }
  if (op === "fetch" && UNFETCHABLE_RE.test(stderr)) {
    return new GitUnfetchableError(`git ${op}: remote would not serve the object: ${detail}`);
  }
  if (!NETWORK_OPS.has(op)) return null;
  if (REPO_NOT_FOUND_RE.test(stderr)) {
    return new GitSyncRetryableError(`git ${op}: repository not found: ${detail}`, "remote_repo_not_found");
  }
  if (op === "push" && ARCHIVED_REPO_RE.test(stderr)) {
    return new GitRepoArchivedError(`git ${op}: repository was archived so is read-only: ${detail}`);
  }
  if (AUTH_RE.test(stderr)) {
    return new GitSyncRetryableError(`git ${op}: remote refused the credential: ${detail}`, "auth_failed");
  }
  const status = HTTP_STATUS_RE.exec(stderr)?.[1];
  if (status !== undefined && !status.startsWith("5")) return null;
  if (status !== undefined || NETWORK_RE.test(stderr)) {
    return new GitSyncRetryableError(`git ${op}: network failure: ${detail}`, "network");
  }
  return null;
}

/**
 * The error for a failed result, or `null` for a clean exit. A kill takes precedence over
 * whatever stderr says, because a killed child's stderr is cut off mid-stream. Unrecognized
 * failures are `git_failed` and retryable, so the read cap (§3.1) bounds them.
 */
export function classifyGitFailure(result: GitResult): GitSyncError | null {
  const { op } = result;
  if (result.aborted) {
    return new GitSyncRetryableError(`git ${op} killed at the job deadline`, "deadline_exceeded");
  }
  if (result.timedOut) return new GitSyncRetryableError(`git ${op} timed out`, "timeout");
  if (result.outputCapExceeded) {
    return new GitSyncRetryableError(`git ${op} exceeded the ${result.outputCapExceeded} cap`, "output_cap_exceeded");
  }
  // Checked before the exit status: a clean exit with a truncated pipe would otherwise hand the
  // caller partial output as a success, and truncated stderr is not trusted for a terminal verdict.
  if (result.incompleteOutput) {
    const { stream, cause } = result.incompleteOutput;
    const why = cause === "drain_timeout" ? "was still open after git exited" : "could not be read";
    return new GitSyncRetryableError(
      `git ${op} ${stream} ${why} (${result.signal ?? `exit ${result.code}`}); output is incomplete`,
      "output_incomplete"
    );
  }
  if (result.code === 0 && result.signal === null) return null;
  return (
    classifyGitStderr(op, result.stderr) ??
    new GitSyncError(
      `git ${op} failed (${result.signal ?? `exit ${result.code}`}): ${tail(result.stderr.trim(), 2000)}`,
      "git_failed",
      true
    )
  );
}

// ---------------------------------------------------------------------------------------------
// Version check
// ---------------------------------------------------------------------------------------------

/**
 * Run once at worker startup: the git version (`assertGitVersion`) and the process-group
 * isolation that every kill depends on (`assertChildProcessGroups`).
 */
export async function assertGitRuntime(ctx: GitContext): Promise<[number, number, number]> {
  const version = await assertGitVersion(ctx);
  await assertChildProcessGroups(ctx);
  return version;
}

/**
 * Asserts that a spawned git leads its own process group, which is what lets a kill reach the
 * helpers it starts (see `KILL_GRACE_MS`). Deno's `detached` calls `setsid` in current releases,
 * but not in every build (the snap-packaged Deno 2.3.7 does not), and a runtime that silently
 * dropped it would bring back orphaned `git-remote-https` processes holding the token.
 *
 * It starts `git hash-object --stdin`, which waits on stdin, and while it waits sends SIGCONT to
 * the process group whose id is the child's pid. SIGCONT does nothing to a running process, and
 * the send fails with ESRCH exactly when no such group exists, that is, when the child did not
 * become a group leader. (Reading `/proc/<pid>/stat` would say the same, but Deno requires
 * `--allow-all` for `/proc/<pid>` paths.)
 */
export async function assertChildProcessGroups(ctx: GitContext): Promise<void> {
  validateLocalPath(ctx.home, "home");
  let pid = 0;
  let groupError: string | null = "probe did not run";
  const result = await spawnGit(
    {
      op: "version",
      args: ["hash-object", "--stdin"],
      cwd: ctx.home,
      extraEnv: {},
      stdin: new TextEncoder().encode("probe\n"),
      timeoutMs: 10_000,
      onSpawned: (childPid) => {
        pid = childPid;
        try {
          Deno.kill(-childPid, "SIGCONT");
          groupError = null;
        } catch (e) {
          groupError = e instanceof Error ? e.message : String(e);
        }
        return Promise.resolve();
      }
    },
    ctx
  );
  if (result.code !== 0) {
    throw new GitSyncError(`process-group probe failed: ${result.stderr.trim()}`, "git_failed", true);
  }
  if (groupError !== null) {
    throw new GitSyncError(
      `git child ${pid} does not lead its own process group (${groupError}); this Deno's detached spawn does not setsid`,
      "runtime_unsupported",
      false
    );
  }
}

/** Parses `git version 2.43.0` (and vendor suffixes) into numbers, or `null`. */
export function parseGitVersion(text: string): [number, number, number] | null {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

/**
 * Asserts that the installed git is at least `min` (default `MIN_GIT_VERSION`). Run once at worker
 * startup. It goes through the same spawn path as every other call, with the same environment.
 */
export async function assertGitVersion(
  ctx: GitContext,
  min: readonly [number, number] = MIN_GIT_VERSION
): Promise<[number, number, number]> {
  validateLocalPath(ctx.home, "home");
  const result = await spawnGit(
    { op: "version", args: ["--version"], cwd: ctx.home, extraEnv: {}, stdin: null, timeoutMs: 10_000 },
    ctx
  );
  const text = new TextDecoder().decode(result.stdout);
  const version = parseGitVersion(text);
  if (result.code !== 0 || version === null) {
    throw new GitSyncError(`could not read git version: ${text.trim() || result.stderr.trim()}`, "git_failed", true);
  }
  const [major, minor] = version;
  if (major < min[0] || (major === min[0] && minor < min[1])) {
    throw new GitSyncError(
      `git ${version.join(".")} is older than ${min.join(".")}; merge-file --object-id needs ${min.join(".")}`,
      "git_version_unsupported",
      false
    );
  }
  return version;
}
