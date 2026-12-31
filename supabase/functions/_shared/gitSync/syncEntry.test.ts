/**
 * Contract tests for `syncRepositoryToHandoutGit`.
 *
 * Git is real: every case builds `file://` remotes with `testFixtures.ts` and runs the engine
 * against them. Only the REST edges are stubbed: the token, repo sizes, the bot account, the
 * branch-safety compare and the pull request calls, through one fake `request`. Each case produces
 * one `SyncResult` shape the handler in `github-async-worker` branches on.
 *
 * Run from supabase/functions with a Deno that can spawn git:
 *   deno test --no-check --allow-all _shared/gitSync/syncEntry.test.ts
 */
import { assert, assertEquals, assertMatch, assertRejects } from "jsr:@std/assert@^1";
import type { SyncResult } from "../GitHubSyncHelpers.ts";
import type { GitSyncDeps, SolutionRepos, SyncRepositoryToHandoutGitParams } from "./syncEntry.ts";
import { GitRepoArchivedError } from "./errors.ts";
import { treeHoldsHandout } from "../syncConflictGuard.ts";
import { deliveredHandoutSha, syncPullRequestOutcome } from "../syncPullRequestMerge.ts";
import { withSyncJob } from "./engine.ts";
import { TemplateCache } from "./templateCache.ts";
import { binary, GitFixture, R, shouldSkipRealGit, type Snapshot, T, text, world, type World } from "./testFixtures.ts";

// GitHubWrapper, which syncEntry imports, builds a GitHub App at import time and needs a non-empty
// private key. Nothing here authenticates. A static import would hoist above this line.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const {
  confirmResetSafe,
  DEFAULT_MAX_REPO_KIB,
  defaultGitSyncDeps,
  escapeLikePattern,
  handoutSyncEngineFor,
  listSyncPullRequests,
  loadSolutionRepos,
  planRepositoryToHandoutGit,
  REDELIVERY_KINDS,
  SHADOW_STUDENT_TOKEN_PERMISSIONS,
  resetBotIdentityForTesting,
  SYNC_TOKEN_PERMISSIONS,
  syncRepositoryToHandoutGit,
  TEMPLATE_TOKEN_PERMISSIONS
} = await import("./syncEntry.ts");
const { renderSyncPullRequestBody, syncPullRequestTitle } = await import("../GitHubSyncHelpers.ts");
const {
  requestScopedInstallationToken,
  getScopedInstallationToken,
  resolveScopedInstallationToken,
  MissingInstallationError
} = await import("../GitHubWrapper.ts");

const SKIP = await shouldSkipRealGit("syncEntry.test.ts");

function gitTest(name: string, fn: () => Promise<void>): void {
  Deno.test({ name, ignore: SKIP, sanitizeResources: false, sanitizeOps: false, fn });
}

/** The student token: the student repo, with write. */
const TOKEN = "ghs_testtoken0123456789";
/** The template token: the template repo, read only, from the template org's installation. */
const TEMPLATE_TOKEN = "ghs_templatetoken9876543210";
const APP_SLUG = "pawtograder-test";
const BOT_ID = 4242;

// ---------------------------------------------------------------------------------------------
// The REST stub
// ---------------------------------------------------------------------------------------------

interface FakePr {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string; ref: string };
  /** The PR's base branch. Absent means `main`. */
  base?: { ref: string };
  body?: string;
}

type Call = { route: string; params: Record<string, unknown>; token?: string };

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/**
 * The GitHub REST API as far as the git path calls it. Reads the student's fixture remote for
 * branch heads, so a PR's head is the commit the engine really pushed. Any other route throws,
 * which is how a test notices a call the contract does not allow (such as re-reading the branch).
 *
 * It also enforces token scope the way GitHub does: the student token reaches only the student
 * repo and the template token only the template repo, so a call made with the wrong one fails.
 */
class FakeGitHub {
  calls: Call[] = [];
  sizes = new Map<string, number>();
  pulls: FakePr[] = [];
  mergeable = true;
  /** The student repo's default branch, by its metadata. */
  defaultBranch: string | undefined = "main";
  /** The commits `GET compare` reports, keyed by nothing: one answer per test. */
  compareCommits: unknown[] = [];
  /** Runs when a single PR is read, before the answer is built. Lets a test move the branch. */
  onGetPull?: (pr: FakePr) => Promise<void>;
  /** Runs before a merge that was asked for. Lets a test move the PR or its base. */
  onMerge?: (pr: FakePr) => Promise<void> | void;
  /** Overrides `total_commits` in the compare answer, to model GitHub's 250-commit cap. */
  compareTotal?: number;
  /** Every PR create answers "No commits between", with no merged PR to explain it. */
  noCommitsBetween = false;
  /** Tree listings say that GitHub cut them short. */
  truncateTrees = false;
  /** The PR list fails with a 502. */
  failList = false;
  /** The next N PR lists answer empty, as if a concurrent job's PR were not visible yet. */
  hiddenLists = 0;
  /** Runs when a PR is created, before the answer. Lets a test push onto the branch meanwhile. */
  onCreatePull?: () => Promise<void>;
  /** The commit of the last merge. */
  merged: string | undefined;
  /** What `GET commits/{ref}` answers for a ref the template does not have (GitHub: 404 or 422). */
  missingCommitStatus = 404;

  constructor(
    private readonly w: World,
    private readonly timeline: string[]
  ) {}

  request = async (route: string, params: Record<string, unknown>, token?: string): Promise<{ data: unknown }> => {
    this.calls.push({ route, params, token });
    this.timeline.push(`rest ${route}`);
    const full = `${params.owner}/${params.repo}`;
    if (params.owner !== undefined) {
      const reachable =
        token === TOKEN ? this.w.input.repoFullName : token === TEMPLATE_TOKEN ? this.w.input.templateRepo : "";
      if (full !== reachable) throw httpError(404, `Not Found (token cannot see ${full})`);
    }
    switch (route) {
      case "GET /repos/{owner}/{repo}":
        return { data: { size: this.sizes.get(full) ?? 100, default_branch: this.defaultBranch } };
      case "GET /users/{username}":
        return { data: { id: BOT_ID, login: params.username, type: "Bot" } };
      case "GET /repos/{owner}/{repo}/compare/{basehead}": {
        const [base, head] = String(params.basehead).split("...");
        const status = await this.statusAgainst(base, head);
        // Only the branch-safety check asks about a commit that is the head of a sync's branch or pull request. A test
        // that says who wrote those commits gets its own answer there. Everything else is the student's real history.
        const isSyncHead =
          this.pulls.some((pr) => pr.head.sha === head) ||
          (await this.w.student.ref(`refs/heads/${branchFor(this.w)}`)) === head;
        if (isSyncHead && (this.compareCommits.length > 0 || this.compareTotal !== undefined)) {
          const total_commits = this.compareTotal ?? this.compareCommits.length;
          return { data: { status, total_commits, commits: this.compareCommits } };
        }
        const commits = await this.commitsBetween(base, head);
        return { data: { status, total_commits: commits.length, commits } };
      }
      case "GET /repos/{owner}/{repo}/commits/{ref}": {
        // GitHub resolves an abbreviated id (or a branch or tag name) to the commit.
        const sha = await this.w.template.ref(`${params.ref}^{commit}`);
        if (!sha) throw httpError(this.missingCommitStatus, `No commit found for SHA: ${params.ref}`);
        return { data: { sha } };
      }
      case "GET /repos/{owner}/{repo}/git/ref/{ref}": {
        const sha = await this.w.student.ref(`refs/${params.ref}`);
        if (!sha) throw httpError(404, "Not Found");
        return { data: { object: { sha } } };
      }
      case "GET /repos/{owner}/{repo}/git/trees/{tree_sha}": {
        const listing = await this.w.student.git(["ls-tree", "-r", "-t", "-z", String(params.tree_sha)]);
        const tree = text(listing)
          .split("\0")
          .filter(Boolean)
          .map((line) => {
            const [, mode, type, sha, path] = line.match(/^(\d+) (\w+) (\w+)\t(.*)$/s)!;
            return { path, mode, type, sha };
          });
        return { data: { tree, truncated: this.truncateTrees } };
      }
      case "GET /repos/{owner}/{repo}/pulls": {
        if (this.failList) throw httpError(502, "Bad Gateway");
        if (this.hiddenLists > 0) {
          this.hiddenLists--;
          return { data: [] };
        }
        const branch = String(params.head).split(":")[1];
        await this.followBranches();
        // GitHub's filters and paging: `base` when given, newest first, 30 a page by default.
        const perPage = Number(params.per_page ?? 30);
        const page = Number(params.page ?? 1);
        return {
          data: this.pulls
            .filter((p) => p.head.ref === branch)
            .filter((p) => params.base === undefined || (p.base?.ref ?? "main") === params.base)
            .slice()
            .reverse()
            .slice((page - 1) * perPage, page * perPage)
            .map((p) => ({ ...p, base: p.base ?? { ref: "main" } }))
        };
      }
      case "POST /repos/{owner}/{repo}/pulls": {
        const branch = String(params.head);
        const head = await this.w.student.ref(`refs/heads/${branch}`);
        if (!head) throw httpError(422, "Validation Failed: head does not exist");
        await this.onCreatePull?.();
        const base = String(params.base);
        const intoBase = (p: FakePr) => (p.base?.ref ?? "main") === base;
        if (this.noCommitsBetween) throw httpError(422, `Validation Failed: No commits between ${base} and ${branch}`);
        if (this.pulls.some((p) => p.head.ref === branch && intoBase(p) && p.state === "open")) {
          throw httpError(422, `Validation Failed: A pull request already exists for ${params.owner}:${branch}.`);
        }
        // What GitHub says while the branch's commit is in the base, as after a merge that nobody reset away.
        if (["identical", "behind"].includes(await this.statusAgainst(base, head))) {
          throw httpError(422, `Validation Failed: No commits between ${base} and ${branch}`);
        }
        const pr: FakePr = {
          number: 100 + this.pulls.length,
          html_url: `https://github.com/${full}/pull/${100 + this.pulls.length}`,
          state: "open",
          merged_at: null,
          merge_commit_sha: null,
          head: { sha: head, ref: branch },
          base: { ref: base },
          body: String(params.body)
        };
        this.pulls.push(pr);
        return { data: { number: pr.number, html_url: pr.html_url } };
      }
      case "GET /repos/{owner}/{repo}/pulls/{pull_number}": {
        const pr = this.pulls.find((p) => p.number === params.pull_number)!;
        await this.followBranches();
        await this.onGetPull?.(pr);
        return {
          data: {
            number: pr.number,
            mergeable: this.mergeable,
            head: { sha: pr.head.sha },
            base: { ref: pr.base?.ref ?? "main", repo: { full_name: full, default_branch: this.defaultBranch } }
          }
        };
      }
      case "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge": {
        const pr = this.pulls.find((p) => p.number === params.pull_number)!;
        if (params.sha !== pr.head.sha) throw httpError(409, "Head branch was modified");
        await this.onMerge?.(pr);
        return { data: { sha: await this.merge(pr), merged: true } };
      }
      case "PATCH /repos/{owner}/{repo}/pulls/{pull_number}": {
        const pr = this.pulls.find((p) => p.number === params.pull_number)!;
        if (params.body !== undefined) pr.body = String(params.body);
        if (params.state === "closed") pr.state = "closed";
        return { data: { number: pr.number } };
      }
      case "DELETE /repos/{owner}/{repo}/git/refs/{ref}":
        // GitHub deletes the ref whatever it points at.
        await this.w.student.deleteRef(`refs/${params.ref}`);
        return { data: null };
      default:
        throw new Error(`unexpected route in test: ${route}`);
    }
  };

  /**
   * Merges a PR as GitHub does: the base branch moves to a commit whose parents are its head and the PR's, in that order,
   * with a three-way merge of their files. Returns that commit.
   */
  async merge(pr: FakePr): Promise<string> {
    const { student } = this.w;
    const branch = `refs/heads/${pr.base?.ref ?? "main"}`;
    const base = (await student.ref(branch))!;
    const merged = await student.git(["merge-tree", "--write-tree", base, pr.head.sha], { allowFail: true });
    if (merged.code !== 0) throw httpError(405, "Pull Request is not mergeable");
    const who = { NAME: "GitHub", EMAIL: "noreply@github.com", DATE: "2026-11-02T00:00:00Z" };
    const env = Object.fromEntries(
      ["AUTHOR", "COMMITTER"].flatMap((role) =>
        Object.entries(who).map(([key, value]) => [`GIT_${role}_${key}`, value])
      )
    );
    const message = `Merge pull request #${pr.number}`;
    const args = ["commit-tree", text(merged), "-p", base, "-p", pr.head.sha, "-m", message];
    this.merged = text(await student.git(args, { env }));
    await student.setRef(branch, this.merged);
    Object.assign(pr, { state: "closed", merged_at: "2026-11-02T00:00:00Z", merge_commit_sha: this.merged });
    return this.merged;
  }

  routes(): string[] {
    return this.calls.map((c) => c.route);
  }

  /** GitHub's compare `status` for `<base>...head` in the student repo. `base` is a branch or a commit. */
  private async statusAgainst(base: string, head: string): Promise<string> {
    const main = (await this.w.student.ref(`${base}^{commit}`))!;
    if (!(await this.w.student.hasObject(head))) throw httpError(404, "Not Found");
    if (main === head) return "identical";
    const isAncestor = async (a: string, b: string) =>
      (await this.w.student.git(["merge-base", "--is-ancestor", a, b], { allowFail: true })).code === 0;
    if (await isAncestor(head, main)) return "behind";
    if (await isAncestor(main, head)) return "ahead";
    return "diverged";
  }

  /** The commits that a compare of `base...head` lists, oldest first, with their parents. The App wrote the sync's. */
  private async commitsBetween(base: string, head: string): Promise<unknown[]> {
    const log = await this.w.student.git(["log", "--reverse", "--format=%H%x00%P%x00%ce%x00%s", `${base}..${head}`]);
    return text(log)
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, parents, email, message] = line.split("\0");
        const by = email.startsWith(`${BOT_ID}+`)
          ? { login: `${APP_SLUG}[bot]`, type: "Bot" }
          : { login: "stu", type: "User" };
        return {
          sha,
          parents: parents
            .split(" ")
            .filter(Boolean)
            .map((parent) => ({ sha: parent })),
          commit: { message, verification: { verified: false } },
          author: by,
          committer: by
        };
      });
  }

  /** An open PR's head follows its branch, as on GitHub. */
  private async followBranches(): Promise<void> {
    for (const pr of this.pulls) {
      if (pr.state !== "open") continue;
      const head = await this.w.student.ref(`refs/heads/${pr.head.ref}`);
      if (head) pr.head.sha = head;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

interface Harness {
  gh: FakeGitHub;
  deps: GitSyncDeps;
  timeline: string[];
  tokenRequests: Array<{ org: string; repositories: string[]; permissions: unknown }>;
  octokitTokens: string[];
  /** Git spawns that happened while a limiter was held. Must stay empty. */
  spawnsUnderLimiter: string[][];
  /** The argv of every `git push`. */
  pushes: string[][];
  captured: unknown[];
  run: (overrides?: Partial<SyncRepositoryToHandoutGitParams>) => Promise<SyncResult>;
}

function harness(
  w: World,
  opts: { solution?: SolutionRepos; maxRepoKib?: number; gitBinary?: string; cache?: TemplateCache } = {}
): Harness {
  resetBotIdentityForTesting();
  const timeline: string[] = [];
  const gh = new FakeGitHub(w, timeline);
  const tokenRequests: Harness["tokenRequests"] = [];
  const octokitTokens: string[] = [];
  const spawnsUnderLimiter: string[][] = [];
  const pushes: string[][] = [];
  const captured: unknown[] = [];
  const held = { sync: 0, content: 0 };
  const limiter = (name: "sync" | "content") => ({
    schedule: async <X>(fn: () => Promise<X>): Promise<X> => {
      held[name]++;
      timeline.push(`${name}:start`);
      try {
        return await fn();
      } finally {
        held[name]--;
        timeline.push(`${name}:end`);
      }
    }
  });
  const cache = opts.cache ?? new TemplateCache(w.fx.templatesDir);
  const deps: GitSyncDeps = {
    runtime: () => ({
      jobsDir: w.fx.jobsDir,
      templateCache: cache,
      remote: w.fx.remote(),
      maxRepoKib: opts.maxRepoKib ?? DEFAULT_MAX_REPO_KIB
    }),
    getScopedToken: (org, repositories, permissions) => {
      timeline.push("token");
      tokenRequests.push({ org, repositories: [...repositories], permissions });
      // Read-only means the template request; everything else is the student's.
      const token = permissions.contents === "read" && !permissions.pull_requests ? TEMPLATE_TOKEN : TOKEN;
      return Promise.resolve({ token, expiresAt: "2026-11-02T01:00:00Z" });
    },
    octokitForToken: (token) => {
      octokitTokens.push(token);
      const octokit = { request: (route: string, params: Record<string, unknown>) => gh.request(route, params, token) };
      return octokit as unknown as ReturnType<GitSyncDeps["octokitForToken"]>;
    },
    appSlug: () => Promise.resolve(APP_SLUG),
    loadSolutionRepos: () =>
      Promise.resolve(opts.solution ?? { graderRepos: [], solutionTemplateRepo: "org/solution-template" }),
    syncLimiter: () => limiter("sync"),
    contentLimiter: () => limiter("content"),
    sleep: () => Promise.resolve(),
    captureException: (e) => {
      captured.push(e);
    },
    engineContext: {
      log: () => {},
      gitLog: () => {},
      testOnly: {
        git: {
          gitBinary: opts.gitBinary,
          onSpawn: (argv) => {
            timeline.push("git");
            if (argv.includes("push")) {
              timeline.push("git push");
              pushes.push([...argv]);
            }
            if (held.sync > 0 || held.content > 0) spawnsUnderLimiter.push([...argv]);
          }
        }
      }
    }
  };
  const run = (overrides: Partial<SyncRepositoryToHandoutGitParams> = {}) =>
    syncRepositoryToHandoutGit(
      {
        repositoryFullName: w.input.repoFullName,
        templateRepo: w.input.templateRepo,
        fromSha: w.F,
        toSha: w.H,
        syncedRepoSha: w.S,
        // Never touched: every database read goes through `loadSolutionRepos`, stubbed above.
        adminSupabase: {} as SyncRepositoryToHandoutGitParams["adminSupabase"],
        autoMerge: true,
        waitBeforeMerge: 0,
        repositoryId: 1,
        retryCount: 0,
        jobId: "123",
        ...overrides
      },
      deps
    );
  return { gh, deps, timeline, tokenRequests, octokitTokens, spawnsUnderLimiter, pushes, captured, run };
}

const branchFor = (w: World) => `sync-to-${w.H.substring(0, 7)}`;

/** A clean update: the handout edits one file and adds one, and the student touched neither. */
async function cleanWorld(fx: GitFixture): Promise<World> {
  return await world(fx, {
    before: { "a.txt": "one\n", "README.md": "readme\n" },
    after: { "a.txt": "two\n", "README.md": "readme\n", "img.bin": new Uint8Array([0, 1, 2, 3]) }
  });
}

/** Every changed file is the student's own and conflicts with the handout's edit. */
async function blockedWorld(fx: GitFixture): Promise<World> {
  return await world(fx, {
    before: { "a.txt": "one\n" },
    after: { "a.txt": "two\n" },
    student: (b) => ({ ...b, "a.txt": "mine\n" })
  });
}

// ---------------------------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------------------------

Deno.test("the handout_sync queue takes the git engine; every other queue takes REST", () => {
  assertEquals(handoutSyncEngineFor("handout_sync"), "git");
  assertEquals(handoutSyncEngineFor("async_calls"), "rest");
  assertEquals(handoutSyncEngineFor("async_calls_low_priority"), "rest");
  assertEquals(handoutSyncEngineFor(undefined), "rest");
});

// ---------------------------------------------------------------------------------------------
// Successful shapes
// ---------------------------------------------------------------------------------------------

gitTest("no_changes: an empty handout diff opens nothing, and the whole handout at the head verifies it", async () => {
  await GitFixture.with(async (fx) => {
    const w = await world(fx, { before: { "a.txt": "same\n" }, after: { "a.txt": "same\n" } });
    const h = harness(w);
    assertEquals(await h.run(), {
      success: true,
      no_changes: true,
      repo_head_sha: w.S,
      verified_delivered_handout_sha: w.H
    });
    assert(!h.gh.routes().some((r) => r.includes("/pulls")), "no PR call for an empty diff");
  });
});

/** The handout's new revision changes no file, and the student has edited one, so no branch of theirs is whole. */
const emptyDiffWorld = (fx: GitFixture) =>
  world(fx, {
    before: { "a.txt": "same\n", "b.txt": "b\n" },
    after: { "a.txt": "same\n", "b.txt": "b\n" },
    student: (b) => ({ ...b, "a.txt": "mine\n" })
  });

gitTest("no_changes: an empty diff doesn't verify a student's edited file without a verified handout", async () => {
  await GitFixture.with(async (fx) => {
    const w = await emptyDiffWorld(fx);
    assertEquals(await harness(w).run(), { success: true, no_changes: true });
  });
});

gitTest("no_changes: a verified handout counts where the default branch has moved on from the last sync", async () => {
  await GitFixture.with(async (fx) => {
    const w = await emptyDiffWorld(fx);
    // Two commits on, so that the job's depth-1 fetch doesn't have the synced commit in the branch's history.
    await w.student.commitOn("main", { "a.txt": "mine 2\n", "b.txt": "b\n" });
    const head = await w.student.commitOn("main", { "a.txt": "mine 3\n", "b.txt": "b\n" });
    assertEquals(await harness(w).run({ fromVerifiedHandout: true }), {
      success: true,
      no_changes: true,
      repo_head_sha: head,
      verified_delivered_handout_sha: w.H
    });
  });
});

gitTest("no_changes: a verified handout doesn't count without the commit it was delivered to", async () => {
  await GitFixture.with(async (fx) => {
    const w = await emptyDiffWorld(fx);
    const lost = await w.student.commit({ "a.txt": "lost\n" }, { parents: [w.S] });
    await w.student.gc();
    for (const syncedRepoSha of [null, lost]) {
      assertEquals(await harness(w).run({ syncedRepoSha, fromVerifiedHandout: true }), {
        success: true,
        no_changes: true
      });
    }
  });
});

for (const isWholeOnDev of [false, true]) {
  const holds = isWholeOnDev ? "holds the handout: verified there" : "lacks the handout: not verified";
  gitTest(`no_changes: the default branch was switched before the sync to one that ${holds}`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await world(fx, { before: { "a.txt": "same\n" }, after: { "a.txt": "same\n" } });
      const dev = await w.student.commitOn("dev", { "dev.txt": "d\n", ...(isWholeOnDev ? { "a.txt": "same\n" } : {}) });
      const h = harness(w);
      h.gh.defaultBranch = "dev";
      assertEquals(await h.run({ fromVerifiedHandout: true }), {
        success: true,
        no_changes: true,
        ...(isWholeOnDev ? { repo_head_sha: dev, verified_delivered_handout_sha: w.H } : {})
      });
    });
  });
}

for (const how of ["merged by the sync", "merged by a person", "already in dev", "blocked paths already in dev"]) {
  // `old.txt` is in main and in the commit built on it. dev deleted it, and a merge into dev doesn't bring it back.
  gitTest(`an update on a default branch switched before the sync, without an older file: ${how}`, async () => {
    await GitFixture.with(async (fx) => {
      const isBlocked = how === "blocked paths already in dev";
      const w = await world(fx, {
        before: { "a.txt": "one\n", "old.txt": "old\n" },
        after: { "a.txt": "two\n", "old.txt": "old\n" },
        student: (b) => ({ ...b, ...(isBlocked ? { "a.txt": "mine\n" } : { "main.txt": "m\n" }) })
      });
      const root = text(await w.student.git(["rev-parse", `${w.S}^`]));
      await w.student.setRef("refs/heads/dev", root);
      const dev = await w.student.commitOn("dev", { "a.txt": how.endsWith("already in dev") ? "two\n" : "one\n" });
      const h = harness(w);
      h.gh.defaultBranch = "dev";
      h.gh.mergeable = how !== "merged by a person";
      const result = await h.run({ fromVerifiedHandout: true });
      assertEquals(result.success, true, result.error);
      if (how.startsWith("merged by")) {
        assertEquals(result.merged, how === "merged by the sync");
        assertEquals(await w.student.show(result.pr_head_sha!, "old.txt"), "old\n", "the commit itself is whole");
      } else assertEquals(result.no_changes, true);
      assertEquals([result.verified_delivered_handout_sha, result.verifiable_delivery], [undefined, undefined]);
      if (!how.startsWith("merged by")) return;

      if (!result.merged) await h.gh.merge(h.gh.pulls[0]);
      const merge = (await w.student.ref("refs/heads/dev"))!;
      const parents = text(await w.student.git(["rev-parse", `${merge}^@`])).split("\n");
      assertEquals(parents, [dev, result.pr_head_sha]);
      assertEquals(Object.keys(await w.student.lsTree(merge)).includes("old.txt"), false, "dev still lacks the file");
      // The merge put the last sync's commit in dev's history. A retry after a crash still doesn't take it as proof.
      const isAncestor = await w.student.git(["merge-base", "--is-ancestor", w.S, merge], { allowFail: true });
      assertEquals(isAncestor.code, 0);
      const later = await w.student.commitOn("dev", { "a.txt": "two\n", "later.txt": "l\n" });
      for (const head of [merge, later]) {
        await w.student.setRef("refs/heads/dev", head);
        const retry = await h.run({ fromVerifiedHandout: true, retryCount: 1 });
        assertEquals([retry.success, retry.merged, retry.merge_sha], [true, true, merge], retry.error);
        assertEquals([retry.verified_delivered_handout_sha, retry.verifiable_delivery], [undefined, undefined]);
      }
    });
  });
}

/**
 * A verified repository whose H changes a.txt only. `dev` branched off before the last sync and deleted old.txt, which
 * the sync's commit, built on main's, still has.
 */
async function worldWithoutOldFile(fx: GitFixture) {
  const w = await world(fx, {
    before: { "a.txt": "one\n", "old.txt": "old\n" },
    after: { "a.txt": "two\n", "old.txt": "old\n" },
    student: (b) => ({ ...b, "main.txt": "m\n" })
  });
  const root = text(await w.student.git(["rev-parse", `${w.S}^`]));
  const without = await w.student.commit({ "a.txt": "one\n" }, { parents: [root] });
  const h = harness(w);
  /** Asserts that `merge` has `parents`, with the last sync's commit in its history but not old.txt. */
  const assertLacksOldFile = async (merge: string, ...parents: string[]) => {
    assertEquals(text(await w.student.git(["rev-parse", `${merge}^@`])).split("\n"), parents);
    assertEquals((await w.student.git(["merge-base", "--is-ancestor", w.S, merge], { allowFail: true })).code, 0);
    assertEquals(Object.keys(await w.student.lsTree(merge)).includes("old.txt"), false);
  };
  return { w, h, without, assertLacksOldFile };
}

for (const isMergedBySync of [true, false]) {
  const how = isMergedBySync ? "by a sync that died before it recorded it" : "by a person, and its event is late";
  gitTest(`an earlier handout merged ${how} doesn't make the next one verified`, async () => {
    await GitFixture.with(async (fx) => {
      const { w, h, without, assertLacksOldFile } = await worldWithoutOldFile(fx);
      await w.student.setRef("refs/heads/dev", without);
      h.gh.defaultBranch = "dev";
      h.gh.mergeable = isMergedBySync;
      const second = await h.run({ fromVerifiedHandout: true });
      assertEquals([second.merged, second.verified_delivered_handout_sha], [isMergedBySync, undefined], second.error);
      if (!isMergedBySync) await h.gh.merge(h.gh.pulls[0]);
      const merge = h.gh.merged!;
      await assertLacksOldFile(merge, without, second.pr_head_sha!);

      // The row still has the first handout and the commit it was delivered to.
      const H3 = await w.template.commitOn("main", { "a.txt": "three\n", "old.txt": "old\n" });
      h.gh.mergeable = true;
      // Both sides changed a.txt since main's commit, which git leaves to a person. dev takes main's line back first.
      const back = await w.student.commitOn("dev", { "a.txt": "one\n" });
      const third = await h.run({ toSha: H3, fromVerifiedHandout: true });
      assertEquals([third.success, third.merged], [true, true], third.error);
      await assertLacksOldFile(h.gh.merged!, back, third.pr_head_sha!);
      assertEquals([third.verified_delivered_handout_sha, third.verifiable_delivery], [undefined, undefined]);
    });
  });
}

gitTest("a default branch whose history is replaced before the merge isn't verified, nor by a retry", async () => {
  await GitFixture.with(async (fx) => {
    const { w, h, without, assertLacksOldFile } = await worldWithoutOldFile(fx);
    h.gh.onMerge = () => w.student.setRef("refs/heads/main", without);
    const result = await h.run({ fromVerifiedHandout: true });
    assertEquals([result.success, result.merged, result.base_branch], [true, true, "main"], result.error);
    await assertLacksOldFile(h.gh.merged!, without, result.pr_head_sha!);
    assertEquals([result.verified_delivered_handout_sha, result.verifiable_delivery], [undefined, undefined]);

    const retry = await h.run({ fromVerifiedHandout: true, retryCount: 1 });
    assertEquals([retry.merged, retry.merge_sha], [true, h.gh.merged], retry.error);
    assertEquals([retry.verified_delivered_handout_sha, retry.verifiable_delivery], [undefined, undefined]);
  });
});

gitTest("nor is one that got the sync's commit by a merge into a replaced history, with nothing to merge", async () => {
  await GitFixture.with(async (fx) => {
    const { w, h, without, assertLacksOldFile } = await worldWithoutOldFile(fx);
    h.gh.noCommitsBetween = true;
    h.gh.onCreatePull = async () => {
      const commit = (await w.student.ref(`refs/heads/${branchFor(w)}`))!;
      const merge = await w.student.commit({ "a.txt": "two\n" }, { parents: [without, commit] });
      await assertLacksOldFile(merge, without, commit);
      await w.student.setRef("refs/heads/main", merge);
    };
    const result = await h.run({ fromVerifiedHandout: true });
    assertEquals([result.success, result.no_changes], [true, true], result.error);
    assertEquals(result.verified_delivered_handout_sha, undefined);
  });
});

gitTest(
  "a pull request pointed at another branch just before the merge is no delivery, and is made again",
  async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      await w.student.setRef("refs/heads/dev", w.S);
      const h = harness(w);
      h.gh.onMerge = (pr) => void (pr.base = { ref: "dev" });
      const result = await h.run({ fromVerifiedHandout: true });
      assertEquals([await w.student.ref("refs/heads/dev"), h.gh.defaultBranch], [h.gh.merged, "main"]);
      assertEquals(await w.student.ref("refs/heads/main"), w.S);
      assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"]);
      assertMatch(result.error!, /isn't in main/);
      assertEquals(
        [result.merged, result.merge_sha, result.verified_delivered_handout_sha],
        [undefined, undefined, undefined]
      );

      h.gh.onMerge = undefined;
      const retry = await h.run({ fromVerifiedHandout: true, retryCount: 1 });
      assertEquals([retry.merged, retry.verified_delivered_handout_sha], [true, w.H], retry.error);
      assertEquals(await w.student.ref("refs/heads/main"), retry.merge_sha);
    });
  }
);

gitTest("a merge that a student's commit follows at once is still a delivery", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    const merge = h.gh.merge.bind(h.gh);
    h.gh.merge = async (pr) => {
      const sha = await merge(pr);
      await w.student.commitOn("main", { "a.txt": "two\n", "mine.txt": "x\n" });
      return sha;
    };
    const result = await h.run({ fromVerifiedHandout: true });
    assertEquals([result.merged, result.merge_sha, result.verified_delivered_handout_sha], [true, h.gh.merged, w.H]);
  });
});

gitTest(
  "a retry finds the merge as verified as the attempt that made it, when the student had edited a file",
  async () => {
    await GitFixture.with(async (fx) => {
      const w = await world(fx, {
        before: { "a.txt": "one\n", "b.txt": "b\n" },
        after: { "a.txt": "two\n", "b.txt": "b\n" },
        student: (b) => ({ ...b, "b.txt": "mine\n" })
      });
      const h = harness(w);
      // Not the whole handout, so only the history before the merge tells.
      for (const retryCount of [0, 1]) {
        const { merged, verified_delivered_handout_sha } = await h.run({ fromVerifiedHandout: true, retryCount });
        assertEquals([merged, verified_delivered_handout_sha], [true, w.H]);
      }
      assertEquals(h.gh.pulls.length, 1);
    });
  }
);

gitTest("a retry verifies a merge that left the whole handout in a branch without the last sync's commit", async () => {
  await GitFixture.with(async (fx) => {
    const w = await world(fx, {
      before: { "a.txt": "one\n", "b.txt": "b\n" },
      after: { "a.txt": "two\n", "b.txt": "b\n" },
      student: (b) => ({ ...b, "main.txt": "m\n" })
    });
    await w.student.setRef("refs/heads/dev", text(await w.student.git(["rev-parse", `${w.S}^`])));
    await w.student.commitOn("dev", { "a.txt": "one\n", "b.txt": "b\n", "dev.txt": "d\n" });
    const h = harness(w);
    h.gh.defaultBranch = "dev";
    assertEquals((await h.run({ fromVerifiedHandout: true })).merged, true);
    // dev has moved on since, so the job has to fetch the merge.
    await w.student.commitOn("dev", { "a.txt": "two\n", "dev.txt": "d\n" });
    const retry = await h.run({ fromVerifiedHandout: true, retryCount: 1 });
    assertEquals([retry.merged, retry.merge_sha], [true, h.gh.merged], retry.error);
    assertEquals(retry.verified_delivered_handout_sha, w.H);
  });
});

for (const how of ["merged by the sync", "already in main", "found merged"]) {
  // `a.txt` is still the student's own from an earlier, partial delivery, and this update doesn't touch it.
  gitTest(`a clean update on top of a partial one doesn't verify the handout: ${how}`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await world(fx, {
        before: { "a.txt": "two\n", "b.txt": "2\n" },
        after: { "a.txt": "two\n", "b.txt": "3\n" },
        student: (b) => ({ ...b, "a.txt": "mine\n" })
      });
      const h = harness(w);
      if (how === "already in main") await w.student.commitOn("main", { "a.txt": "mine\n", "b.txt": "3\n" });
      let result = await h.run();
      if (how === "found merged") result = await h.run();
      assertEquals([result.success, result.merged ?? result.no_changes], [true, true], result.error);
      assertEquals([result.unresolved_paths, result.verified_delivered_handout_sha], [undefined, undefined]);
      const verified = await h.run({ fromVerifiedHandout: true });
      assertEquals(verified.verified_delivered_handout_sha, w.H, "from a verified handout, the same delivery counts");
    });
  });
}

/** The handout changes the text and the mode of a script that the student has edited. */
const modeWorld = (fx: GitFixture, student = "echo\nstudent\n") =>
  world(fx, {
    before: { "run.sh": "echo\n\n\nend\n", "b.txt": "b\n" },
    after: { "run.sh": { content: "echo 2\n\n\nend\n", mode: "100755" }, "b.txt": "b\n" },
    student: (b) => ({ ...b, "run.sh": student })
  });

for (const how of ["merged by the sync", "found merged", "merged by a person"]) {
  gitTest(`a change of mode that the student's file doesn't get is no delivery: ${how}`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await modeWorld(fx, "echo\n\n\nend\nstudent\n");
      const h = harness(w);
      h.gh.mergeable = how !== "merged by a person";
      let result = await h.run({ fromVerifiedHandout: true });
      if (how === "found merged") result = await h.run({ fromVerifiedHandout: true });
      assertEquals([result.success, result.merged], [true, how !== "merged by a person"], result.error);
      const file = text(await w.student.git(["ls-tree", result.pr_head_sha!, "run.sh"]));
      assertMatch(file, /^100644 /);
      const merged = text(await w.student.git(["cat-file", "blob", `${result.pr_head_sha}:run.sh`]));
      assertEquals(merged.trimEnd(), "echo 2\n\n\nend\nstudent");
      assertEquals([result.unresolved_paths, result.verified_delivered_handout_sha], [undefined, undefined]);

      const start = { from_sha: w.F, from_verified_handout: true };
      const { syncData, shas } = syncPullRequestOutcome(result, w.H, {}, new Date(), start);
      assertEquals([shas.verifiedHandoutSha, syncData.verifiable_delivery], [undefined, false]);
      const repo = { full_name: R, default_branch: "main" };
      const head = { ref: branchFor(w), sha: result.pr_head_sha!, repo };
      const event = { number: result.pr_number!, head, base: { ref: "main", repo } };
      assertEquals(deliveredHandoutSha(event, syncData, { baseAncestryConfirmed: true }), null);
    });
  });
}

gitTest("a change of mode is no delivery when the student's file has the handout's text already", async () => {
  await GitFixture.with(async (fx) => {
    const w = await modeWorld(fx, "echo 2\n\n\nend\n");
    const result = await harness(w).run({ fromVerifiedHandout: true });
    assertEquals([result.success, result.verified_delivered_handout_sha], [true, undefined], result.error);
  });
});

for (const how of ["merged by the sync", "nothing to merge"]) {
  gitTest(`a repo whose default branch is dev gets its update there, although it has a main: ${how}`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      h.gh.defaultBranch = "dev";
      // main has moved on, and holds the handout's files already.
      const dev = await w.student.commitOn("dev", { "a.txt": "one\n", "README.md": "readme\n", "dev.txt": "d\n" });
      const main = await w.student.commitOn("main", { "a.txt": "two\n", "img.bin": new Uint8Array([0, 1, 2, 3]) });
      if (how === "nothing to merge") {
        h.gh.noCommitsBetween = true;
        // The commit reaches main only.
        h.gh.onCreatePull = async () =>
          await w.student.setRef("refs/heads/main", (await w.student.ref(`refs/heads/${branchFor(w)}`))!);
      }
      const result = await h.run({ syncedRepoSha: null, fromVerifiedHandout: true });
      if (how === "nothing to merge") {
        assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"]);
        assertMatch(result.error!, /is not in dev at/);
        return;
      }
      assertEquals([result.merged, result.verified_delivered_handout_sha], [true, w.H], result.error);
      assertEquals(h.gh.pulls.length, 1);
      assertEquals(h.gh.pulls[0].base, { ref: "dev" });
      const parents = text(await w.student.git(["rev-parse", `${result.pr_head_sha}^`])).trim();
      assertEquals([parents, await w.student.ref("refs/heads/main")], [dev, main]);
      const lists = h.gh.calls.filter((c) => c.route === "GET /repos/{owner}/{repo}/pulls");
      assert(lists.length > 0 && lists.every((c) => c.params.base === "dev"), "every lookup asks for base dev");
    });
  });
}

gitTest("a repo whose default branch GitHub doesn't name gets nothing, although it has a main", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.defaultBranch = undefined;
    assertTerminal(await h.run({ fromVerifiedHandout: true }), "student_repo_has_no_main");
    assertEquals([h.gh.pulls.length, await w.student.ref(`refs/heads/${branchFor(w)}`)], [0, null]);
    assertEquals(await w.student.ref("refs/heads/main"), w.S);
  });
});

gitTest("a pull request that was pointed at main is not merged when the default branch is dev", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.defaultBranch = "dev";
    await w.student.setRef("refs/heads/dev", w.S);
    h.gh.onGetPull = (pr) => {
      pr.base = { ref: "main" };
      return Promise.resolve();
    };
    const result = await h.run({ fromVerifiedHandout: true });
    assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"]);
    assertMatch(result.error!, /targets "main" instead of dev/);
    assert(!h.gh.routes().some((r) => r.endsWith("/merge")), "nothing is merged");
  });
});

Deno.test("a mode that the handout has and the student doesn't is no whole handout", () => {
  const tree = (mode: string) => new Map([["run.sh", { type: "blob" as const, sha: "1".repeat(40), mode }]]);
  assertEquals(treeHoldsHandout(tree("100644"), tree("100755")), false);
  assertEquals(
    treeHoldsHandout(
      new Map([...tree("100755"), ["mine", { type: "blob" as const, sha: "2", mode: "100644" }]]),
      tree("100755")
    ),
    true
  );
});

gitTest("blocked_by_student_changes: every file is the student's and still differs at main", async () => {
  await GitFixture.with(async (fx) => {
    const w = await blockedWorld(fx);
    const h = harness(w);
    assertEquals(await h.run(), { success: true, blocked_by_student_changes: true, unresolved_paths: ["a.txt"] });
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null, "nothing was pushed");
    // With no branch, the only PR call is the read for a merge GitHub deleted the branch after.
    assertEquals(
      h.gh.routes().filter((r) => r.includes("/pulls")),
      ["GET /repos/{owner}/{repo}/pulls"]
    );
  });
});

gitTest("§6.3 recheck: blocked paths already current at main become no_changes with that head", async () => {
  await GitFixture.with(async (fx) => {
    const w = await blockedWorld(fx);
    // After the last sync the student applied the handout's change by hand.
    const head = await w.student.commitOn("main", { "a.txt": "two\n" }, { message: "apply handout by hand\n" });
    const h = harness(w);
    assertEquals(await h.run(), {
      success: true,
      no_changes: true,
      repo_head_sha: head,
      verified_delivered_handout_sha: w.H
    });
  });
});

gitTest("merged: a clean update is pushed, opened with the REST title and body, and merged", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    const result = await h.run();
    const commit = await w.student.ref(`refs/heads/${branchFor(w)}`);
    assert(commit, "the sync branch was pushed");
    assertEquals(result, {
      success: true,
      pr_number: 100,
      pr_url: `https://github.com/${R}/pull/100`,
      merged: true,
      merge_sha: h.gh.merged,
      pr_head_sha: commit,
      base_branch: "main",
      from_repo_sha: w.S,
      unresolved_paths: undefined,
      verifiable_delivery: true,
      verified_delivered_handout_sha: w.H
    });
    const create = h.gh.calls.find((c) => c.route === "POST /repos/{owner}/{repo}/pulls")!;
    assertEquals(create.params.title, syncPullRequestTitle(w.H));
    assertEquals(create.params.head, branchFor(w));
    assertEquals(create.params.base, "main");
    // The body the REST path would write for the same sync.
    assertEquals(
      create.params.body,
      renderSyncPullRequestBody({
        toSha: w.H,
        fromSha: w.F,
        baselineSha: w.S,
        baselineWasRecorded: true,
        changedFiles: [
          { path: "a.txt", status: "modified", isBinary: false },
          { path: "img.bin", status: "added", isBinary: true }
        ],
        unresolved: [],
        effectiveAutoMerge: true
      })
    );
    const merge = h.gh.calls.find((c) => c.route.endsWith("/merge"))!;
    assertEquals(merge.params.sha, commit, "the merge is pinned to the commit this job pushed");
    // §5.7: committed as the App's bot, so `isOurSyncCommit` reads it as ours.
    const header = text(await w.student.git(["cat-file", "commit", commit]));
    assertMatch(header, new RegExp(`\\ncommitter ${APP_SLUG}\\[bot\\] <${BOT_ID}\\+${APP_SLUG}\\[bot\\]@users`));
  });
});

gitTest("open PR with unresolved_paths: a partial update is held open and names what it left", async () => {
  await GitFixture.with(async (fx) => {
    const w = await world(fx, {
      before: { "a.txt": "one\n", "b.txt": "bee\n" },
      after: { "a.txt": "two\n", "b.txt": "bee2\n" },
      student: (b) => ({ ...b, "a.txt": "mine\n" })
    });
    const h = harness(w);
    const result = await h.run();
    assertEquals(result, {
      success: true,
      pr_number: 100,
      pr_url: `https://github.com/${R}/pull/100`,
      merged: false,
      merge_sha: undefined,
      pr_head_sha: (await w.student.ref(`refs/heads/${branchFor(w)}`))!,
      base_branch: "main",
      from_repo_sha: w.S,
      unresolved_paths: ["a.txt"]
    });
    assert(!h.gh.routes().some((r) => r.endsWith("/merge")), "auto-merge is off with files left to the student");
    const body = String(h.gh.calls.find((c) => c.route === "POST /repos/{owner}/{repo}/pulls")!.params.body);
    assert(body.includes("### Files this update did not change"));
    assert(body.includes("It will NOT be merged automatically, because some of the files"));
  });
});

gitTest("an open PR for the branch is reused, not recreated", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.mergeable = false;
    const first = await h.run();
    assertEquals([first.pr_number, first.merged], [100, false]);
    const rendered = h.gh.pulls[0].body;
    h.gh.pulls[0].body = "an earlier attempt's body";
    const second = await h.run();
    assertEquals([second.pr_number, second.merged], [100, false]);
    assertEquals(h.gh.routes().filter((r) => r === "POST /repos/{owner}/{repo}/pulls").length, 1);
    // The reused PR's body is rewritten to what this attempt renders.
    assertEquals(h.gh.pulls[0].body, rendered);
    assertEquals(h.gh.routes().filter((r) => r === "PATCH /repos/{owner}/{repo}/pulls/{pull_number}").length, 1);
  });
});

gitTest("a reused PR's body says what this attempt will do, not what the attempt that opened it would", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.mergeable = false;
    // The first attempt was told not to auto-merge, so its body says it will not be merged.
    await h.run({ autoMerge: false });
    assert(h.gh.pulls[0].body!.includes("It will NOT be merged automatically. Review it"));
    const again = await h.run();
    assertEquals([again.pr_number, again.merged], [100, false]);
    assert(h.gh.pulls[0].body!.includes("It will be auto-merged if there are no conflicts."));
  });
});

gitTest("the merge is pinned to the pushed commit: a student push before the merge stays unmerged", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    let theirs = "";
    h.gh.onGetPull = async (pr) => {
      // The student pushes onto the sync branch while the job waits for mergeability.
      theirs = await w.student.commit({ "a.txt": "theirs\n", "README.md": "readme\n" }, { parents: [pr.head.sha] });
      await w.student.setRef(`refs/heads/${pr.head.ref}`, theirs);
      pr.head.sha = theirs;
    };
    const result = await h.run();
    assertEquals([result.pr_number, result.merged, result.merge_sha], [100, false, undefined]);
    const merge = h.gh.calls.find((c) => c.route.endsWith("/merge"))!;
    assert(merge.params.sha !== theirs, "never asks GitHub to merge the student's commit");
  });
});

gitTest("already in sync: main holds the handout's content at every touched path, so no push and no PR", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    // The student applied the handout's change by hand after the last sync.
    const head = await w.student.commitOn(
      "main",
      { "a.txt": "two\n", "README.md": "readme\n", "img.bin": new Uint8Array([0, 1, 2, 3]) },
      { message: "apply the handout by hand\n" }
    );
    const h = harness(w);
    assertEquals(await h.run(), {
      success: true,
      no_changes: true,
      repo_head_sha: head,
      verified_delivered_handout_sha: w.H
    });
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null, "nothing was pushed");
    assert(!h.gh.routes().some((r) => r.startsWith("POST") || r.startsWith("PUT")), "no PR was opened");
  });
});

gitTest("already in sync counts the files left to the student: one still differing means a PR", async () => {
  await GitFixture.with(async (fx) => {
    // A binary the student replaced is skipped outright, so it is not among the files the plan
    // writes or merges; only the unresolved list names it.
    const w = await world(fx, {
      before: { "img.bin": binary(1), "b.txt": "bee\n" },
      after: { "img.bin": binary(2), "b.txt": "bee2\n" },
      student: (b) => ({ ...b, "img.bin": binary(3) })
    });
    // b.txt, the one file the sync writes, is already current at main; img.bin, left to the
    // student, still is not.
    await w.student.commitOn("main", { "img.bin": binary(3), "b.txt": "bee2\n" });
    const h = harness(w);
    const result = await h.run();
    assertEquals([result.pr_number, result.merged, result.unresolved_paths], [100, false, ["img.bin"]]);
  });
});

for (const status of ["identical", "behind"] as const) {
  gitTest(
    `'No commits between' with our commit in main (${status}) reports no_changes with the head of main`,
    async () => {
      await GitFixture.with(async (fx) => {
        const w = await cleanWorld(fx);
        const h = harness(w);
        h.gh.noCommitsBetween = true;
        let commit: string | null = null;
        h.gh.onCreatePull = async () => {
          commit = await w.student.ref(`refs/heads/${branchFor(w)}`);
          // Our commit reached main some other way (a person fast-forwarded main to the branch by hand).
          await w.student.setRef("refs/heads/main", commit!);
          if (status === "behind") {
            const files = { "a.txt": "two\n", "README.md": "readme\n", "img.bin": new Uint8Array([0, 1, 2, 3]) };
            await w.student.commitOn("main", { ...files, "later.txt": "x\n" });
          }
        };
        const result = await h.run();
        assert(commit && commit !== w.S);
        assertEquals(result, {
          success: true,
          no_changes: true,
          repo_head_sha: (await w.student.ref("refs/heads/main"))!,
          verified_delivered_handout_sha: w.H
        });
        assertEquals(result.repo_head_sha === commit, status === "identical");
        assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null, "the branch is cleaned up");
      });
    }
  );
}

gitTest(
  "'No commits between' after later commits undid the update: synced to that head, but not verified",
  async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      h.gh.noCommitsBetween = true;
      let head = "";
      h.gh.onCreatePull = async () => {
        await w.student.setRef("refs/heads/main", (await w.student.ref(`refs/heads/${branchFor(w)}`))!);
        head = await w.student.commitOn("main", { "a.txt": "mine\n", "README.md": "readme\n" });
      };
      assertEquals(await h.run({ fromVerifiedHandout: true }), {
        success: true,
        no_changes: true,
        repo_head_sha: head
      });
    });
  }
);

for (const [what, files, isTruncated] of [
  ["kept none of the sync's files (-s ours)", { "a.txt": "one\n", "README.md": "readme\n" }, false],
  ["kept only one of them", { "a.txt": "two\n", "README.md": "readme\n" }, false],
  ["kept them all", { "a.txt": "two\n", "README.md": "readme\n", "img.bin": new Uint8Array([0, 1, 2, 3]) }, false],
  ["kept them, in a listing cut short", { "a.txt": "two\n", "img.bin": new Uint8Array([0, 1, 2, 3]) }, true]
] as const) {
  const isDelivered = what === "kept them all";
  gitTest(`'No commits between' after a merge that ${what} is ${isDelivered ? "a" : "no"} delivery`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      h.gh.noCommitsBetween = true;
      h.gh.truncateTrees = isTruncated;
      let [commit, head] = ["", ""];
      h.gh.onCreatePull = async () => {
        commit = (await w.student.ref(`refs/heads/${branchFor(w)}`))!;
        // The verified baseline is the first parent, and the sync's commit only the second.
        head = await w.student.commit(files, { parents: [w.S, commit] });
        await w.student.setRef("refs/heads/main", head);
      };
      const result = await h.run({ fromVerifiedHandout: true });
      assertEquals((await w.student.git(["merge-base", "--is-ancestor", commit, head], { allowFail: true })).code, 0);
      if (isDelivered) {
        const verified_delivered_handout_sha = w.H;
        assertEquals(result, { success: true, no_changes: true, repo_head_sha: head, verified_delivered_handout_sha });
        return;
      }
      assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
      assertEquals(
        [result.no_changes, result.merged, result.verified_delivered_handout_sha],
        [undefined, undefined, undefined]
      );
      assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), commit, "the branch is kept");
    });
  });
}

for (const isBranchDeleted of [false, true]) {
  const branch = isBranchDeleted ? "deleted" : "kept";
  gitTest(
    `a merge that main was reset away from is no delivery for a retry, which delivers (branch ${branch})`,
    async () => {
      await GitFixture.with(async (fx) => {
        const w = await cleanWorld(fx);
        const h = harness(w);
        const merge = h.gh.merge.bind(h.gh);
        h.gh.merge = async (pr) => {
          const sha = await merge(pr);
          await w.student.setRef("refs/heads/main", w.S);
          return sha;
        };
        const first = await h.run({ fromVerifiedHandout: true });
        assertEquals([first.success, first.redeliver_kind], [false, "branch_moved_before_pr"], first.error);
        const discarded = h.gh.merged!;
        if (isBranchDeleted) await w.student.deleteRef(`refs/heads/${branchFor(w)}`);

        // While nobody can merge it, the retry leaves its own pull request open and claims nothing.
        h.gh.merge = merge;
        h.gh.mergeable = false;
        const open = await h.run({ fromVerifiedHandout: true, retryCount: 1 });
        assertEquals(
          [open.success, open.pr_number, open.merged, open.merge_sha],
          [true, 101, false, undefined],
          open.error
        );
        assertEquals([open.no_changes, open.verified_delivered_handout_sha], [undefined, undefined]);
        assertEquals(await w.student.ref("refs/heads/main"), w.S);

        h.gh.mergeable = true;
        const retry = await h.run({ fromVerifiedHandout: true, retryCount: 2 });
        assertEquals(
          [retry.pr_number, retry.merged, retry.verified_delivered_handout_sha],
          [101, true, w.H],
          retry.error
        );
        assertEquals([retry.merge_sha === discarded, retry.merge_sha], [false, await w.student.ref("refs/heads/main")]);
        assertEquals(await w.student.show(retry.merge_sha!, "a.txt"), "two\n");
      });
    }
  );
}

for (const isBranchDeleted of [false, true]) {
  const branch = isBranchDeleted ? "deleted" : "kept";
  gitTest(`nothing survived, and main was reset away from the earlier merge: blocked (branch ${branch})`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await blockedWorld(fx);
      const x = await w.student.commit({ "a.txt": "two\n" }, { parents: [w.S] });
      await w.student.setRef(`refs/heads/${branchFor(w)}`, x);
      const h = harness(w);
      h.gh.compareCommits = [botCompareCommit(w)];
      h.gh.pulls.push({
        number: 90,
        html_url: `https://github.com/${R}/pull/90`,
        state: "open",
        merged_at: null,
        merge_commit_sha: null,
        head: { sha: x, ref: branchFor(w) }
      });
      await h.gh.merge(h.gh.pulls[0]);
      await w.student.setRef("refs/heads/main", w.S);
      if (isBranchDeleted) await w.student.deleteRef(`refs/heads/${branchFor(w)}`);
      const blocked = { success: true, blocked_by_student_changes: true, unresolved_paths: ["a.txt"] };
      assertEquals(await h.run({ fromVerifiedHandout: true }), blocked);
    });
  });
}

/** Runs `move` once, when the job first asks for the sync's pull requests: after its fetch, before it reads main again. */
function onFirstPullList(h: Harness, move: () => Promise<unknown>) {
  const request = h.gh.request;
  let isMoved = false;
  h.gh.request = async (route, params, token) => {
    if (route === "GET /repos/{owner}/{repo}/pulls" && !isMoved) {
      isMoved = true;
      await move();
    }
    return await request(route, params, token);
  };
}

/** `result` says that the default branch moved, for the reason `why`, and nothing about a delivery. */
function assertMoved(result: SyncResult, why: RegExp) {
  assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
  assertMatch(result.error!, why);
  assertEquals(
    [result.no_changes, result.merged, result.repo_head_sha, result.verified_delivered_handout_sha],
    [undefined, undefined, undefined, undefined]
  );
}

const DISCARDED_MERGE = /The merge of sync PR #\d+ is no longer in main/;
const DISCARDED_HEAD = /The sync found the update in .* which is no longer in main/;

for (const isBranchDeleted of [false, true]) {
  const branch = isBranchDeleted ? "deleted" : "kept";
  gitTest(`main reset away from the merge after the job fetched it is no delivery (branch ${branch})`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      // Merged, but the worker died before it wrote the row.
      const first = await h.run({ fromVerifiedHandout: true });
      assertEquals([first.merged, await w.student.ref("refs/heads/main")], [true, h.gh.merged!], first.error);
      if (isBranchDeleted) await w.student.deleteRef(`refs/heads/${branchFor(w)}`);

      onFirstPullList(h, () => w.student.setRef("refs/heads/main", w.S));
      assertMoved(await h.run({ fromVerifiedHandout: true, retryCount: 1 }), DISCARDED_MERGE);

      const retry = await h.run({ fromVerifiedHandout: true, retryCount: 2 });
      assertEquals([retry.merged, retry.verified_delivered_handout_sha], [true, w.H], retry.error);
      assertEquals(await w.student.show("refs/heads/main", "a.txt"), "two\n");
    });
  });

  gitTest(`nothing survived, and main reset away from the merge after the fetch (branch ${branch})`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await blockedWorld(fx);
      const x = await w.student.commit({ "a.txt": "two\n" }, { parents: [w.S] });
      await w.student.setRef(`refs/heads/${branchFor(w)}`, x);
      const h = harness(w);
      h.gh.compareCommits = [botCompareCommit(w)];
      h.gh.pulls.push({
        number: 90,
        html_url: `https://github.com/${R}/pull/90`,
        state: "open",
        merged_at: null,
        merge_commit_sha: null,
        head: { sha: x, ref: branchFor(w) }
      });
      await h.gh.merge(h.gh.pulls[0]);
      if (isBranchDeleted) await w.student.deleteRef(`refs/heads/${branchFor(w)}`);
      onFirstPullList(h, () => w.student.setRef("refs/heads/main", w.S));
      assertMoved(await h.run({ fromVerifiedHandout: true }), DISCARDED_MERGE);
    });
  });
}

/**
 * Runs `move` once, when the job asks whether the baseline is in the merge's history: after it confirmed that main has
 * the merge, before its last check.
 */
function duringMergeVerification(w: World, h: Harness, move: () => Promise<unknown>) {
  const request = h.gh.request;
  h.gh.request = async (route, params, token) => {
    if (h.gh.merged !== undefined && params.basehead === `${w.S}...${h.gh.merged}`) {
      h.gh.request = request;
      await move();
    }
    return await request(route, params, token);
  };
}

for (const isRecovery of [false, true]) {
  const which = isRecovery ? "a merge that an earlier job made" : "the job's own merge";
  gitTest(`main reset away from ${which} after that was confirmed is no delivery`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      // Merged, but the worker died before it wrote the row.
      if (isRecovery) assertEquals((await h.run({ fromVerifiedHandout: true })).merged, true);
      duringMergeVerification(w, h, () => w.student.setRef("refs/heads/main", w.S));
      assertMoved(await h.run({ fromVerifiedHandout: true }), DISCARDED_HEAD);
      const discarded = h.gh.merged!;
      assertEquals(await w.student.ref("refs/heads/main"), w.S);

      const retry = await h.run({ fromVerifiedHandout: true, retryCount: 1 });
      assertEquals([retry.merged, retry.verified_delivered_handout_sha], [true, w.H], retry.error);
      assertEquals([retry.merge_sha === discarded, retry.merge_sha], [false, await w.student.ref("refs/heads/main")]);
    });
  });

  gitTest(`a push on top of ${which} after that was confirmed takes nothing away`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      if (isRecovery) assertEquals((await h.run({ fromVerifiedHandout: true })).merged, true);
      let later = "";
      duringMergeVerification(w, h, async () => {
        const files = { "a.txt": "two\n", "README.md": "readme\n", "img.bin": new Uint8Array([0, 1, 2, 3]) };
        later = await w.student.commitOn("main", { ...files, "later.txt": "x\n" });
      });
      const result = await h.run({ fromVerifiedHandout: true });
      assertEquals(
        [result.merged, result.merge_sha, result.verified_delivered_handout_sha],
        [true, h.gh.merged, w.H],
        result.error
      );
      assertEquals([later === h.gh.merged, await w.student.ref("refs/heads/main")], [false, later]);
    });
  });
}

for (const isBlocked of [false, true]) {
  const what = isBlocked ? "blocked paths" : "an update";
  gitTest(`${what} already in main, which is reset before the job ends: no delivery`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await (isBlocked ? blockedWorld : cleanWorld)(fx);
      const files: Record<string, string | Uint8Array> = { "a.txt": "two\n" };
      if (!isBlocked) Object.assign(files, { "README.md": "readme\n", "img.bin": new Uint8Array([0, 1, 2, 3]) });
      const inspected = await w.student.commitOn("main", files);
      const h = harness(w);
      onFirstPullList(h, () => w.student.setRef("refs/heads/main", w.S));
      assertMoved(await h.run({ fromVerifiedHandout: true }), DISCARDED_HEAD);

      // A commit on top of the inspected one takes nothing away.
      await w.student.setRef("refs/heads/main", inspected);
      const later = harness(w);
      onFirstPullList(later, () => w.student.commitOn("main", { ...files, "later.txt": "x\n" }));
      assertEquals(await later.run({ fromVerifiedHandout: true }), {
        success: true,
        no_changes: true,
        repo_head_sha: inspected,
        verified_delivered_handout_sha: w.H
      });
    });
  });
}

for (const status of ["ahead", "diverged"] as const) {
  gitTest(
    `'No commits between' after the branch was reset to main (${status}) is retryable, not no_changes`,
    async () => {
      await GitFixture.with(async (fx) => {
        const w = await cleanWorld(fx);
        const h = harness(w);
        h.gh.noCommitsBetween = true;
        let commit: string | null = null;
        let main = w.S;
        h.gh.onCreatePull = async () => {
          commit = await w.student.ref(`refs/heads/${branchFor(w)}`);
          // For diverged, the student also committed to main; either way our commit is not in it.
          if (status === "diverged") {
            main = await w.student.commitOn("main", { "a.txt": "one\n", "README.md": "readme\n", "s.txt": "s\n" });
          }
          // Someone resets the sync branch to main between our push and the PR create.
          await w.student.setRef(`refs/heads/${branchFor(w)}`, main);
        };
        const tags: Record<string, string> = {};
        const scope = { setTag: (k: string, v: string) => void (tags[k] = v), addBreadcrumb: () => {} };
        const result = await h.run({ scope: scope as unknown as SyncRepositoryToHandoutGitParams["scope"] });
        assert(commit && commit !== w.S);
        assertEquals(result.success, false);
        assertEquals(result.no_changes, undefined);
        assertEquals(result.terminal_reason, undefined, "retryable");
        assertEquals(result.redeliver_kind, "branch_moved_before_pr", "stays out of the org circuit breaker");
        assertMatch(result.error!, /is not in main at/);
        assertEquals(tags.sync_git_error_kind, "branch_moved_before_pr");
        assertEquals(tags.sync_branch_moved_before_pr, "true");
        assertEquals(await w.student.ref("refs/heads/main"), main, "main is untouched");
        assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), main, "the moved branch is not deleted");
        assert(!h.pushes.some((argv) => argv.includes(`:refs/heads/${branchFor(w)}`)), "no cleanup push");
      });
    }
  );
}

gitTest("'No commits between' cleanup runs with git under a lease, after the limiters", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.noCommitsBetween = true;
    let commit: string | null = null;
    h.gh.onCreatePull = async () => {
      commit = await w.student.ref(`refs/heads/${branchFor(w)}`);
      await w.student.setRef("refs/heads/main", commit!);
    };
    const result = await h.run();
    assert(commit && commit !== w.S);
    assertEquals(result, {
      success: true,
      no_changes: true,
      repo_head_sha: commit,
      verified_delivered_handout_sha: w.H
    });
    // ... and the branch is cleaned up with git, under a lease on that commit, never by REST.
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null, "the branch is cleaned up");
    assert(!h.gh.routes().some((r) => r.startsWith("DELETE")), "no unconditional REST delete");
    const del = h.pushes.find((argv) => argv.includes(`:refs/heads/${branchFor(w)}`));
    assert(del, "a git push deleted the branch");
    assert(del.includes(`--force-with-lease=refs/heads/${branchFor(w)}:${commit}`), "leased on the pushed commit");
    assertEquals(h.spawnsUnderLimiter, [], "the delete runs after the limiters are released");
  });
});

gitTest("'No commits between' cleanup: a student commit pushed onto the branch meanwhile survives", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.noCommitsBetween = true;
    let ours = "";
    let theirs = "";
    h.gh.onCreatePull = async () => {
      // The student pushes onto the sync branch between the push and the cleanup.
      ours = (await w.student.ref(`refs/heads/${branchFor(w)}`))!;
      await w.student.setRef("refs/heads/main", ours);
      theirs = await w.student.commit({ "a.txt": "theirs\n", "README.md": "readme\n" }, { parents: [ours] });
      await w.student.setRef(`refs/heads/${branchFor(w)}`, theirs);
    };
    const tags: Record<string, string> = {};
    const scope = { setTag: (k: string, v: string) => void (tags[k] = v), addBreadcrumb: () => {} };
    const result = await h.run({ scope: scope as unknown as SyncRepositoryToHandoutGitParams["scope"] });
    assertEquals(result, { success: true, no_changes: true, repo_head_sha: ours, verified_delivered_handout_sha: w.H });
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), theirs, "the student's commit is still there");
    assertEquals(tags.sync_branch_cleanup, "lease_rejected");
  });
});

gitTest("'already exists' race: a PR another job opened after the lookup is found, refreshed and merged", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.pulls.push({
      number: 77,
      html_url: `https://github.com/${R}/pull/77`,
      state: "open",
      merged_at: null,
      merge_commit_sha: null,
      head: { sha: w.S, ref: branchFor(w) },
      body: "the other job's body"
    });
    // Both lookups (before the push and before the create) miss it.
    h.gh.hiddenLists = 2;
    const result = await h.run();
    assertEquals([result.success, result.pr_number, result.merged, result.merge_sha], [true, 77, true, h.gh.merged]);
    assertEquals(h.gh.pulls.length, 1, "no second PR");
    assert(h.gh.pulls[0].body!.startsWith("## Handout Update"), "the body was refreshed");
  });
});

gitTest("a failed PR list is retryable and nothing is pushed", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.failList = true;
    const result = await h.run();
    assertEquals([result.success, result.terminal_reason], [false, undefined]);
    assert(result.error!.includes("Bad Gateway"));
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null);
  });
});

gitTest("a PR closed without merging at our commit is not a merge: a new PR is opened, as REST does", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.mergeable = false;
    const first = await h.run();
    assertEquals([first.pr_number, first.merged], [100, false]);
    const commit = await w.student.ref(`refs/heads/${branchFor(w)}`);
    // Someone closed it unmerged; its head is still our commit.
    Object.assign(h.gh.pulls[0], { state: "closed" });
    assertEquals(h.gh.pulls[0].head.sha, commit);
    h.gh.mergeable = true;
    const second = await h.run();
    assertEquals([second.pr_number, second.merged, second.merge_sha], [101, true, h.gh.merged]);
  });
});

gitTest("sync_git_error_kind is tagged for every engine failure, terminal_sync_reason for terminals", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const spy = () => {
      const tags: Record<string, string> = {};
      const scope = { setTag: (k: string, v: string) => void (tags[k] = v), addBreadcrumb: () => {} };
      return { tags, scope: scope as unknown as SyncRepositoryToHandoutGitParams["scope"] };
    };

    const retryable = spy();
    await harness(w).run({ toSha: "e".repeat(40), retryCount: 1, scope: retryable.scope });
    assertEquals(retryable.tags.sync_git_error_kind, "unfetchable");
    assertEquals(retryable.tags.terminal_sync_reason, undefined);

    const terminal = spy();
    await harness(w).run({ toSha: "abc", scope: terminal.scope });
    assertEquals(terminal.tags.sync_git_error_kind, "invalid_sync_input");
    assertEquals(terminal.tags.terminal_sync_reason, "invalid_sync_input");

    // A credential the remote refuses: git's own message, through a stand-in for the student fetch.
    const which = await new Deno.Command("sh", { args: ["-c", "command -v git"] }).output();
    const realGit = new TextDecoder().decode(which.stdout).trim();
    const wrapper = `${fx.root}/git-auth-fail`;
    await Deno.writeTextFile(
      wrapper,
      [
        "#!/bin/sh",
        `case "$*" in *student-a*) echo "fatal: Authentication failed for 'https://github.com/${R}.git/'" >&2; exit 128;; esac`,
        `exec ${realGit} "$@"`,
        ""
      ].join("\n")
    );
    await Deno.chmod(wrapper, 0o755);
    const auth = spy();
    const result = await harness(w, { gitBinary: wrapper }).run({ scope: auth.scope });
    assertEquals([result.success, result.terminal_reason], [false, undefined]);
    assertEquals(auth.tags.sync_git_error_kind, "auth_failed");
  });
});

// ---------------------------------------------------------------------------------------------
// §5.9 matched pair
// ---------------------------------------------------------------------------------------------

for (const branchDeletedOnMerge of [false, true]) {
  gitTest(
    `§5.9 matched pair: a retry after a crash past the merge reports merged with merge_sha` +
      (branchDeletedOnMerge ? " (branch auto-deleted)" : ""),
    async () => {
      await GitFixture.with(async (fx) => {
        const w = await cleanWorld(fx);
        const h = harness(w);
        const first = await h.run();
        assertEquals([first.merged, first.merge_sha], [true, h.gh.merged]);
        const commit = (await w.student.ref(`refs/heads/${branchFor(w)}`))!;
        // GitHub merged it into main. The worker then died before writing the row.
        assertEquals(await w.student.ref("refs/heads/main"), first.merge_sha);
        if (branchDeletedOnMerge) await w.student.deleteRef(`refs/heads/${branchFor(w)}`);
        const pushesBefore = h.timeline.filter((e) => e === "git push").length;

        const retry = await h.run({ retryCount: 1 });
        assertEquals(retry, {
          success: true,
          pr_number: 100,
          pr_url: `https://github.com/${R}/pull/100`,
          merged: true,
          merge_sha: h.gh.merged,
          pr_head_sha: commit,
          base_branch: "main",
          verifiable_delivery: true,
          verified_delivered_handout_sha: w.H
        });
        assertEquals(retry.no_changes, undefined);
        assertEquals(h.gh.routes().filter((r) => r === "POST /repos/{owner}/{repo}/pulls").length, 1);
        assertEquals(h.timeline.filter((e) => e === "git push").length, pushesBefore, "nothing was pushed");
        assertEquals(
          await w.student.ref(`refs/heads/${branchFor(w)}`),
          branchDeletedOnMerge ? null : commit,
          branchDeletedOnMerge ? "the auto-deleted branch is not recreated" : "the branch is untouched"
        );
      });
    }
  );
}

// ---------------------------------------------------------------------------------------------
// §8.2 token, §5.8 branch safety, limiter
// ---------------------------------------------------------------------------------------------

gitTest("§8.2: two tokens, the student repo with three write permissions and the template read-only", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    assertEquals((await h.run()).merged, true);
    // The read-only template token first, so a template over the size limit stops the job before
    // a token that can write to the student repo is minted.
    assertEquals(h.tokenRequests, [
      { org: "org", repositories: ["handout"], permissions: { contents: "read" } },
      {
        org: "org",
        repositories: ["student-a"],
        permissions: { contents: "write", pull_requests: "write", workflows: "write" }
      }
    ]);
    assertEquals(SYNC_TOKEN_PERMISSIONS, { contents: "write", pull_requests: "write", workflows: "write" });
    assertEquals(TEMPLATE_TOKEN_PERMISSIONS, { contents: "read" });
    assertEquals(h.octokitTokens, [TEMPLATE_TOKEN, TOKEN]);
    // The template token makes exactly one REST call, the template's size; the student token the rest.
    const templateCalls = h.gh.calls.filter((c) => c.token === TEMPLATE_TOKEN);
    assertEquals(
      templateCalls.map((c) => [c.route, `${c.params.owner}/${c.params.repo}`]),
      [["GET /repos/{owner}/{repo}", T]]
    );
    assert(h.gh.calls.filter((c) => c.token !== TEMPLATE_TOKEN).every((c) => c.token === TOKEN));
  });
});

/**
 * A git stand-in that appends `<header>\t<argv>` for every call to `log` and then runs the real
 * git, where `<header>` is the `GIT_CONFIG_VALUE_0` runGit put in the child's environment.
 */
async function envSpyGit(fx: GitFixture, log: string): Promise<string> {
  const which = await new Deno.Command("sh", { args: ["-c", "command -v git"] }).output();
  const realGit = new TextDecoder().decode(which.stdout).trim();
  assert(realGit.startsWith("/"), "found the real git");
  const wrapper = `${fx.root}/git-env-spy`;
  await Deno.writeTextFile(
    wrapper,
    [
      "#!/bin/sh",
      `printf '%s\\t%s\\n' "\${GIT_CONFIG_VALUE_0:-none}" "$*" >> '${log}'`,
      `exec ${realGit} "$@"`,
      ""
    ].join("\n")
  );
  await Deno.chmod(wrapper, 0o755);
  return wrapper;
}

/** The token inside an `AUTHORIZATION: basic …` header, or "none". */
function tokenInHeader(header: string): string {
  if (header === "none") return "none";
  const basic = header.replace(/^AUTHORIZATION: basic /, "");
  return atob(basic).replace(/^x-access-token:/, "");
}

gitTest("§8.2: template fetches carry only the template token, student-side git only the student token", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const log = `${fx.root}/git-env.log`;
    const h = harness(w, { gitBinary: await envSpyGit(fx, log) });
    assertEquals((await h.run()).merged, true);
    const calls = (await Deno.readTextFile(log))
      .trim()
      .split("\n")
      .map((line) => {
        const tab = line.indexOf("\t");
        return { token: tokenInHeader(line.slice(0, tab)), argv: line.slice(tab + 1) };
      });
    const templateUrl = `file://${fx.remotePath(T)}`;
    const studentUrl = `file://${fx.remotePath(R)}`;
    const templateSide = calls.filter((c) => c.argv.includes(templateUrl) || c.argv.includes(fx.templatesDir));
    const studentSide = calls.filter((c) => c.argv.includes(studentUrl) || c.argv.includes(fx.jobsDir));
    assert(
      templateSide.some((c) => c.argv.includes(templateUrl)),
      "a template fetch ran"
    );
    assert(
      studentSide.some((c) => c.argv.includes(studentUrl) && c.argv.includes(" push ")),
      "a push ran"
    );
    for (const c of templateSide) assertEquals(c.token, TEMPLATE_TOKEN, `template-side call: ${c.argv}`);
    for (const c of studentSide) assertEquals(c.token, TOKEN, `student-side call: ${c.argv}`);
    assert(!templateSide.some((c) => studentSide.includes(c)), "no call names both sides");
  });
});

gitTest("§8.2 engine: with no template token, template fetches carry no credential, not the student's", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const log = `${fx.root}/git-env.log`;
    const ctx = fx.jobContext({ token: TOKEN });
    ctx.testOnly = { git: { ...ctx.testOnly?.git, gitBinary: await envSpyGit(fx, log) } };
    const plan = await withSyncJob(ctx, (job) => job.plan(w.input));
    assertEquals(plan.kind, "commit");
    const lines = (await Deno.readTextFile(log)).trim().split("\n");
    const templateUrl = `file://${fx.remotePath(T)}`;
    const fetches = lines.filter((l) => l.includes(templateUrl));
    assert(fetches.length > 0, "a template fetch ran");
    for (const l of fetches) assertEquals(tokenInHeader(l.slice(0, l.indexOf("\t"))), "none", l);
    const student = lines.filter((l) => l.includes(`file://${fx.remotePath(R)}`));
    assert(student.length > 0);
    for (const l of student) assertEquals(tokenInHeader(l.slice(0, l.indexOf("\t"))), TOKEN, l);
  });
});

gitTest("§8.2: a handout in another org syncs end to end with that org's installation", async () => {
  await GitFixture.with(async (fx) => {
    const otherT = "other-org/handout";
    const template = await fx.createRepo(otherT);
    const before: Snapshot = { "a.txt": "one\n" };
    const F = await template.commitOn("main", before);
    const H = await template.commitOn("main", { "a.txt": "two\n", "b.txt": "new\n" });
    const student = await fx.createRepo(R);
    const S = await student.commitOn("main", before);
    const w: World = {
      fx,
      template,
      student,
      F,
      H,
      S,
      input: { templateRepo: otherT, fromSha: F, toSha: H, syncedRepoSha: S, repoFullName: R, defaultBranch: "main" }
    };
    const h = harness(w);
    const result = await h.run();
    assertEquals([result.success, result.merged, result.merge_sha], [true, true, h.gh.merged]);
    assertEquals(
      h.tokenRequests.map((t) => [t.org, t.repositories, t.permissions]),
      [
        ["other-org", ["handout"], { contents: "read" }],
        ["org", ["student-a"], SYNC_TOKEN_PERMISSIONS]
      ]
    );
    const commit = (await student.ref(`refs/heads/${branchFor(w)}`))!;
    assertEquals(await student.show(commit, "b.txt"), "new\n");
  });
});

Deno.test("§8.2: the access-token request carries names, not full names, and the permissions as given", async () => {
  const calls: Call[] = [];
  const appOctokit = {
    request: (route: string, params: Record<string, unknown>) => {
      calls.push({ route, params });
      return Promise.resolve({ data: { token: TOKEN, expires_at: "2026-11-02T01:00:00Z" } });
    }
  };
  const minted = await requestScopedInstallationToken(
    appOctokit as unknown as Parameters<typeof requestScopedInstallationToken>[0],
    77,
    ["student-a", "handout"],
    SYNC_TOKEN_PERMISSIONS
  );
  assertEquals(minted, { token: TOKEN, expiresAt: "2026-11-02T01:00:00Z" });
  assertEquals(calls, [
    {
      route: "POST /app/installations/{installation_id}/access_tokens",
      params: {
        installation_id: 77,
        repositories: ["student-a", "handout"],
        permissions: { contents: "write", pull_requests: "write", workflows: "write" }
      }
    }
  ]);
  let refused = false;
  try {
    await getScopedInstallationToken("org", ["org/student-a"], SYNC_TOKEN_PERMISSIONS);
  } catch (e) {
    refused = String(e).includes("without an owner");
  }
  assert(refused, "a full name is refused before any installation lookup");
});

Deno.test("REDELIVERY_KINDS covers per-job retryable git failures and excludes org/auth failures", () => {
  for (const kind of ["output_incomplete", "branch_moved_before_pr", "deadline_exceeded", "disk_full"] as const) {
    assert(REDELIVERY_KINDS.has(kind), `${kind} must stay per-job`);
  }
  for (const kind of ["network", "auth_failed", "remote_repo_not_found"] as const) {
    assert(!REDELIVERY_KINDS.has(kind), `${kind} must stay org-level`);
  }
});

Deno.test(
  "resolveScopedInstallationToken: resolves per org, caches hits, refreshes on stale 404, and falls back to user",
  async () => {
    const calls: Call[] = [];
    let orgInstallId: number | null = 101;
    let staleId: number | null = null;
    const appOctokit = {
      request: (route: string, params: Record<string, unknown>) => {
        calls.push({ route, params });
        if (route === "GET /orgs/{org}/installation") {
          if (params.org === "user-owner" || orgInstallId === null) return Promise.reject(httpError(404, "Not Found"));
          return Promise.resolve({ data: { id: orgInstallId } });
        }
        if (route === "GET /users/{username}/installation") {
          if (params.username === "user-owner") return Promise.resolve({ data: { id: 202 } });
          return Promise.reject(httpError(404, "Not Found"));
        }
        if (route === "POST /app/installations/{installation_id}/access_tokens") {
          if (params.installation_id === staleId) return Promise.reject(httpError(404, "Not Found"));
          return Promise.resolve({
            data: { token: `tok-${params.installation_id}`, expires_at: "2026-11-02T01:00:00Z" }
          });
        }
        throw new Error(`unexpected route ${route}`);
      }
    };
    const cache = new Map<string, number>();
    const client = appOctokit as unknown as Parameters<typeof resolveScopedInstallationToken>[0];

    // 1. Cache miss resolves via GET /orgs/{org}/installation and caches it.
    const first = await resolveScopedInstallationToken(client, "My-Org", ["repo-a"], SYNC_TOKEN_PERMISSIONS, cache);
    assertEquals(first.token, "tok-101");
    assertEquals(cache.get("my-org"), 101);

    // 2. Cache hit skips the installation lookup.
    calls.length = 0;
    const second = await resolveScopedInstallationToken(client, "my-org", ["repo-b"], SYNC_TOKEN_PERMISSIONS, cache);
    assertEquals(second.token, "tok-101");
    assertEquals(
      calls.map((c) => c.route),
      ["POST /app/installations/{installation_id}/access_tokens"]
    );

    // 3. Reinstall changes the ID: 404 on cached ID refreshes once and retries with the new ID.
    calls.length = 0;
    staleId = 101;
    orgInstallId = 102;
    const refreshed = await resolveScopedInstallationToken(client, "my-org", ["repo-a"], SYNC_TOKEN_PERMISSIONS, cache);
    assertEquals(refreshed.token, "tok-102");
    assertEquals(cache.get("my-org"), 102);
    assertEquals(
      calls.map((c) => c.route),
      [
        "POST /app/installations/{installation_id}/access_tokens",
        "GET /orgs/{org}/installation",
        "POST /app/installations/{installation_id}/access_tokens"
      ]
    );

    // 4. User-account fallback when /orgs/{org}/installation returns 404.
    const userTok = await resolveScopedInstallationToken(
      client,
      "user-owner",
      ["repo-u"],
      SYNC_TOKEN_PERMISSIONS,
      cache
    );
    assertEquals(userTok.token, "tok-202");

    // 5. Missing installation throws MissingInstallationError and is not cached, so a later install succeeds.
    orgInstallId = null;
    await assertRejects(
      () => resolveScopedInstallationToken(client, "new-org", ["repo-n"], SYNC_TOKEN_PERMISSIONS, cache),
      MissingInstallationError
    );
    assert(!cache.has("new-org"));
    orgInstallId = 303;
    const afterInstall = await resolveScopedInstallationToken(
      client,
      "new-org",
      ["repo-n"],
      SYNC_TOKEN_PERMISSIONS,
      cache
    );
    assertEquals(afterInstall.token, "tok-303");
  }
);

gitTest("attemptAutoMerge returns a retryable per-job error when the PR was retargeted away from main", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.onGetPull = async (pr) => {
      pr.base = { ref: "other-branch" };
    };
    const result = await h.run({ autoMerge: true });
    assertEquals(result.success, false, "must not report a retargeted PR as delivered");
    assertEquals(result.redeliver_kind, "branch_moved_before_pr", "per-job redelivery without tripping org circuit");
    assertMatch(String(result.error), /instead of main/);
    assertEquals(
      h.gh.routes().filter((r) => r === "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge"),
      [],
      "no merge call made"
    );
  });
});

gitTest(
  "'No commits between' after our partial commit reached main preserves unresolved_paths instead of no_changes",
  async () => {
    await GitFixture.with(async (fx) => {
      const w = await world(fx, {
        before: { "a.txt": "one\n", "b.txt": "bee\n" },
        after: { "a.txt": "two\n", "b.txt": "bee2\n" },
        student: (b) => ({ ...b, "a.txt": "mine\n" })
      });
      const h = harness(w);
      h.gh.noCommitsBetween = true;
      let commit: string | null = null;
      h.gh.onCreatePull = async () => {
        commit = await w.student.ref(`refs/heads/${branchFor(w)}`);
        // Fast-forward main to the commit we just pushed so GitHub sees no commits between main and branch.
        await w.student.setRef("refs/heads/main", commit);
      };
      const result = await h.run({ autoMerge: true });
      assert(commit && commit !== w.S);
      assertEquals(result.success, true);
      assertEquals(result.no_changes, undefined, "partial delivery must not collapse into no_changes");
      assertEquals(result.merged, true);
      assertEquals(result.merge_sha, commit);
      assertEquals(result.unresolved_paths, ["a.txt"]);
    });
  }
);

Deno.test(
  "TemplateCache: withLock wait is abortable without letting later waiters bypass the active holder",
  async () => {
    const root = await Deno.makeTempDir({ prefix: "tc-abort-" });
    try {
      const cache = new TemplateCache(root);
      let releaseA!: () => void;
      const aHeld = new Promise<void>((resolve) => (releaseA = resolve));
      let aEntered!: () => void;
      const aStarted = new Promise<void>((resolve) => (aEntered = resolve));
      const order: string[] = [];

      const taskA = cache.withLock("org/handout", async () => {
        order.push("A-start");
        aEntered();
        await aHeld;
        order.push("A-end");
      });
      await aStarted;

      const controllerB = new AbortController();
      const taskB = cache.withLock(
        "org/handout",
        async () => {
          order.push("B-ran");
        },
        controllerB.signal
      );
      const taskC = cache.withLock("org/handout", async () => {
        order.push("C-start");
      });

      controllerB.abort(new Error("deadline"));
      await assertRejects(() => taskB, Error, "template cache lock wait aborted");
      // A is still holding the lock, so C must NOT have started yet.
      assertEquals(order, ["A-start"]);

      releaseA();
      await Promise.all([taskA, taskC]);
      assertEquals(order, ["A-start", "A-end", "C-start"]);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
);

Deno.test("TemplateCache: evictAllIdle skips a leased cache without waiting for its mutex", async () => {
  const root = await Deno.makeTempDir({ prefix: "tc-evict-" });
  try {
    const cache = new TemplateCache(root);
    const busyDir = cache.dirFor("org/busy");
    const idleDir = cache.dirFor("org/idle");
    await Deno.mkdir(busyDir, { recursive: true });
    await Deno.mkdir(idleDir, { recursive: true });
    // Ensure busyDir looks older than idleDir so LRU visits it first.
    const oldTime = new Date(Date.now() - 60_000);
    await Deno.utime(busyDir, oldTime, oldTime);

    const releaseLease = cache.acquire("org/busy");
    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => (releaseLock = resolve));
    let lockEntered!: () => void;
    const lockStarted = new Promise<void>((resolve) => (lockEntered = resolve));
    const holder = cache.withLock("org/busy", async () => {
      lockEntered();
      await lockHeld;
    });
    await lockStarted;

    // Must return immediately with idleDir evicted, without blocking on org/busy's mutex.
    const evicted = await cache.evictAllIdle();
    assertEquals(evicted, [idleDir]);

    releaseLock();
    await holder;
    releaseLease();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

gitTest(
  "§5.8: confirmResetSafe compares base...head for the ls-remote head and never re-reads the branch",
  async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      // An earlier attempt of ours left a different commit on the branch.
      const stale = await w.student.commit({ "a.txt": "stale\n", "README.md": "readme\n" }, { parents: [w.S] });
      await w.student.setRef(`refs/heads/${branchFor(w)}`, stale);
      const h = harness(w);
      h.gh.compareCommits = [
        {
          commit: {
            message: `Sync handout updates to ${w.H.substring(0, 7)}\n\nbody`,
            verification: { verified: false }
          },
          author: { login: `${APP_SLUG}[bot]`, type: "Bot" },
          committer: { login: `${APP_SLUG}[bot]`, type: "Bot" }
        }
      ];
      const result = await h.run();
      assertEquals(result.merged, true);
      const compares = h.gh.calls.filter((c) => String(c.params.basehead).endsWith(`...${stale}`));
      assertEquals(
        compares.map((c) => c.params.basehead),
        [`${w.S}...${stale}`]
      );
      assert(
        !h.gh.calls.some((c) => c.params.ref === `heads/${branchFor(w)}` || c.route.includes("/branches")),
        "the branch head comes from ls-remote, not REST"
      );
      assert((await w.student.ref(`refs/heads/${branchFor(w)}`)) !== stale, "reset over our own stale commit");
    });
  }
);

gitTest("the limiters are held only for the PR calls, never during git", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    await h.run();
    assertEquals(h.spawnsUnderLimiter, []);
    const start = h.timeline.indexOf("sync:start");
    const inner = h.timeline.indexOf("content:start");
    const end = h.timeline.lastIndexOf("content:end");
    assert(start >= 0 && inner > start, "both limiters are taken, the content limiter inside the sync limiter");
    assert(h.timeline.slice(0, start).includes("git"), "git ran before the limiters");
    // Everything that creates, edits or merges a PR, and every PR read after the push. The one
    // read before the push (the merged-PR check) runs without the limiters, between git calls.
    const lastPush = h.timeline.lastIndexOf("git push");
    const prCalls = h.timeline
      .map((e, i) => [e, i] as const)
      .filter(([e, i]) => e.startsWith("rest ") && (e.includes("/pulls") || e.includes("/merge")) && i > lastPush);
    assert(prCalls.length >= 3);
    for (const [e, i] of prCalls) assert(i > inner && i < end, `${e} ran outside the content limiter`);
  });
});

// ---------------------------------------------------------------------------------------------
// §7 terminals
// ---------------------------------------------------------------------------------------------

function assertDefaultBranchChanged(result: SyncResult): void {
  assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
  assertEquals(
    [result.merged, result.no_changes, result.verified_delivered_handout_sha],
    [undefined, undefined, undefined]
  );
  assertMatch(String(result.error), /default branch/);
}

function assertTerminal(result: SyncResult, reason: string): void {
  assertEquals(result.success, false);
  assertEquals(result.terminal_reason, reason, result.error);
  assert(typeof result.error === "string" && result.error.length > 0);
}

for (const which of ["student", "template"] as const) {
  gitTest(
    `§8.4: a ${which} repo over HANDOUT_SYNC_MAX_REPO_KIB is terminal repo_too_large before any fetch`,
    async () => {
      await GitFixture.with(async (fx) => {
        const w = await cleanWorld(fx);
        const h = harness(w, { maxRepoKib: 1000 });
        h.gh.sizes.set(which === "student" ? R : T, 1001);
        assertTerminal(await h.run(), "repo_too_large");
        assert(!h.timeline.includes("git"), "nothing was fetched");
        if (which === "template") {
          assertEquals(
            h.tokenRequests.map((t) => t.repositories),
            [["handout"]],
            "no student write token was minted"
          );
        }
      });
    }
  );
}

for (const solution of [
  { graderRepos: ["ORG/Handout"], solutionTemplateRepo: "org/solution-template" },
  { graderRepos: [], solutionTemplateRepo: "org/HANDOUT" }
]) {
  gitTest(`§8.3: a template equal to ${JSON.stringify(solution)} is terminal template_is_solution_repo`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w, { solution });
      assertTerminal(await h.run(), "template_is_solution_repo");
      assertEquals(h.tokenRequests, [], "refused before a token is minted");
      assert(!h.timeline.includes("git"));
    });
  });
}

gitTest("§5.8: a GH001 push rejection is terminal file_too_large", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const which = await new Deno.Command("sh", { args: ["-c", "command -v git"] }).output();
    const realGit = new TextDecoder().decode(which.stdout).trim();
    assert(realGit.startsWith("/"), "found the real git");
    const wrapper = `${fx.root}/git-gh001`;
    await Deno.writeTextFile(
      wrapper,
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  if [ "$a" = "push" ]; then',
        '    echo "remote: error: File img.bin is 120.50 MB; this exceeds GitHub\'s file size limit of 100.00 MB" >&2',
        '    echo "remote: error: GH001: Large files detected. You may want to try Git Large File Storage - https://git-lfs.github.com." >&2',
        '    echo " ! [remote rejected] HEAD -> sync (pre-receive hook declined)" >&2',
        "    exit 1",
        "  fi",
        "done",
        `exec ${realGit} "$@"`,
        ""
      ].join("\n")
    );
    await Deno.chmod(wrapper, 0o755);
    const h = harness(w, { gitBinary: wrapper });
    const result = await h.run();
    assertTerminal(result, "file_too_large");
    assert(result.error!.includes("img.bin"), "the error names the path");
  });
});

gitTest("§5.8: foreign commits on the sync branch are terminal sync_branch_not_ours", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const theirs = await w.student.commit(
      { "a.txt": "resolved by hand\n", "README.md": "readme\n" },
      { parents: [w.S] }
    );
    await w.student.setRef(`refs/heads/${branchFor(w)}`, theirs);
    const h = harness(w);
    h.gh.compareCommits = [
      { commit: { message: "resolve the update" }, author: { type: "User" }, committer: { login: "stu", type: "User" } }
    ];
    assertTerminal(await h.run(), "sync_branch_not_ours");
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), theirs, "their commit is still there");
  });
});

/** A commit under the sync's subject, as `compare` reports it, by these accounts. */
const syncCommitBy = (w: World, author: string, committer: string) => ({
  commit: { message: `Sync handout updates to ${w.H.substring(0, 7)}\n\nbody`, verification: { verified: false } },
  author: { login: author, type: "Bot" },
  committer: { login: committer, type: "Bot" }
});
const APP_LOGIN = `${APP_SLUG}[bot]`;
const ACTIONS_LOGIN = "github-actions[bot]";

for (const [author, committer] of [
  [ACTIONS_LOGIN, ACTIONS_LOGIN],
  [APP_LOGIN, ACTIONS_LOGIN],
  [ACTIONS_LOGIN, APP_LOGIN]
]) {
  gitTest(
    `§5.8: another bot's commit (${author}, ${committer}) under the sync's subject is not overwritten`,
    async () => {
      await GitFixture.with(async (fx) => {
        const w = await cleanWorld(fx);
        const theirs = await w.student.commit({ "a.txt": "bot\n", "README.md": "readme\n" }, { parents: [w.S] });
        await w.student.setRef(`refs/heads/${branchFor(w)}`, theirs);
        const h = harness(w);
        h.gh.pulls.push({
          number: 90,
          html_url: `https://github.com/${R}/pull/90`,
          state: "open",
          merged_at: null,
          merge_commit_sha: null,
          head: { sha: theirs, ref: branchFor(w) }
        });
        h.gh.compareCommits = [syncCommitBy(w, author, committer)];
        assertTerminal(await h.run(), "sync_branch_not_ours");
        assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), theirs, "their commit is still there");
        assertEquals([h.gh.pulls.length, h.gh.pulls[0].state], [1, "open"]);
        assert(!h.gh.routes().some((r) => /^(PUT|PATCH|POST|DELETE)/.test(r)), "the PR is neither edited nor merged");
      });
    }
  );
}

gitTest("§5.6: a merged PR whose head is another bot's commit is not taken for the sync's", async () => {
  await GitFixture.with(async (fx) => {
    const { w, h } = await mergedPartialThenBranchDeleted(fx);
    h.gh.compareCommits = [syncCommitBy(w, ACTIONS_LOGIN, ACTIONS_LOGIN)];
    const retry = await h.run({ retryCount: 1, syncedRepoSha: null });
    assertEquals(retry, { success: true, blocked_by_student_changes: true, unresolved_paths: ["a.txt"] });
  });
});

for (const slug of [undefined, "", "other-app"]) {
  Deno.test(`§5.8: with ${JSON.stringify(slug)} as the App's slug, the App's commit is not ours to reset`, async () => {
    const commit = {
      commit: { message: "Sync handout updates to 1234567" },
      author: { login: APP_LOGIN, type: "Bot" },
      committer: { login: APP_LOGIN, type: "Bot" }
    };
    const octokit = {
      request: () => Promise.resolve({ data: { total_commits: 1, commits: [commit] } })
    } as unknown as Parameters<typeof confirmResetSafe>[0];
    const reset = (appSlug: string | undefined) => confirmResetSafe(octokit, R, "sync-to-1234567", "b", "h", appSlug);
    await assertRejects(() => reset(slug), Error, "Refusing to reset");
    assertEquals(await reset(APP_SLUG), "h");
  });
}

// The default branch can change while a job runs. What reached the earlier one is no delivery.
for (const now of ["dev", undefined]) {
  gitTest(
    `§5.9: no merge once the default branch is ${now} when the PR is inspected; the next attempt delivers`,
    async () => {
      await GitFixture.with(async (fx) => {
        const w = await cleanWorld(fx);
        await w.student.setRef("refs/heads/dev", w.S);
        const h = harness(w);
        h.gh.onGetPull = () => {
          h.gh.defaultBranch = now;
          return Promise.resolve();
        };
        const result = await h.run({ fromVerifiedHandout: true });
        assertDefaultBranchChanged(result);
        assert(!h.gh.routes().some((r) => r.endsWith("/merge")), "nothing is merged");
        h.gh.onGetPull = undefined;
        h.gh.defaultBranch = "dev";
        const retry = await h.run({ fromVerifiedHandout: true });
        assertEquals([retry.merged, retry.verified_delivered_handout_sha], [true, w.H], retry.error);
        assertEquals(h.gh.pulls.find((pr) => pr.number === retry.pr_number)!.base?.ref, "dev");
      });
    }
  );
}

for (const [how, prepare, on] of [
  ["the PR is merged", () => Promise.resolve(), "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge"],
  [
    "an earlier merge is found",
    async (h: Harness) => {
      assertEquals((await h.run()).merged, true);
    },
    "GET /repos/{owner}/{repo}/pulls"
  ],
  [
    "the update is found in it",
    async (_h: Harness, w: World) => {
      await w.student.commitOn("main", {
        "a.txt": "two\n",
        "README.md": "readme\n",
        "img.bin": new Uint8Array([0, 1, 2, 3])
      });
    },
    "GET /repos/{owner}/{repo}/pulls"
  ],
  [
    // `confirmInDefaultBranch` finds it there.
    "nothing is left to merge into it",
    (h: Harness, w: World) => {
      h.gh.noCommitsBetween = true;
      h.gh.onCreatePull = async () =>
        await w.student.setRef("refs/heads/main", (await w.student.ref(`refs/heads/${branchFor(w)}`))!);
      return Promise.resolve();
    },
    "GET /repos/{owner}/{repo}/git/trees/{tree_sha}"
  ]
] as [string, (h: Harness, w: World) => Promise<void>, string][]) {
  gitTest(`§5.9: a default branch that changes as ${how} makes that no delivery`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      await prepare(h, w);
      const request = h.gh.request;
      h.gh.request = async (route, params, token) => {
        const answer = await request(route, params, token);
        if (route === on) h.gh.defaultBranch = "dev";
        return answer;
      };
      assertDefaultBranchChanged(await h.run({ fromVerifiedHandout: true }));
      assertEquals(
        h.pushes.filter((argv) => argv.some((arg) => arg.startsWith(":refs/heads/"))),
        [],
        "no branch is deleted"
      );
    });
  });
}

for (const [label, commits, total] of [
  [
    "a truncated compare (over GitHub's 250-commit cap)",
    [
      {
        commit: { message: "Sync handout updates to 1234567", verification: { verified: false } },
        author: { login: `${APP_SLUG}[bot]`, type: "Bot" },
        committer: { login: `${APP_SLUG}[bot]`, type: "Bot" }
      }
    ],
    300
  ],
  [
    "an unattributed commit",
    [{ commit: { message: "Sync handout updates to 1234567" }, author: null, committer: null }],
    undefined
  ]
] as const) {
  gitTest(`§5.8: ${label} on the sync branch is terminal sync_branch_not_ours`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const there = await w.student.commit({ "a.txt": "x\n", "README.md": "readme\n" }, { parents: [w.S] });
      await w.student.setRef(`refs/heads/${branchFor(w)}`, there);
      const h = harness(w);
      h.gh.compareCommits = [...commits];
      h.gh.compareTotal = total;
      assertTerminal(await h.run(), "sync_branch_not_ours");
      assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), there, "the branch is untouched");
    });
  });
}

for (const [label, missing, reason] of [
  ["H", "toSha", "handout_revision_missing"],
  ["F", "fromSha", "handout_base_missing"]
] as const) {
  gitTest(`§7: an unfetchable ${label} is retryable at retry 4 and terminal ${reason} at retry 5`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      const gone = "e".repeat(40);
      const atFour = await h.run({ [missing]: gone, retryCount: 4 });
      assertEquals(atFour.success, false);
      assertEquals(atFour.terminal_reason, undefined, "still retryable");
      assert(atFour.error!.includes("not fetchable"));
      assertTerminal(await h.run({ [missing]: gone, retryCount: 5 }), reason);
    });
  });
}

for (const [label, overrides] of [
  ["a repo name starting with -", { repositoryFullName: "-x/evil" }],
  ["a short sha", { toSha: "abc123" }],
  ["an uppercase synced repo sha", { syncedRepoSha: "A".repeat(40) }],
  ["a path as the from sha", { fromSha: "../evil" }],
  ["a from sha too short to resolve", { fromSha: "abc" }],
  ["a from sha with non-hex characters", { fromSha: "abc123z" }],
  ["a from sha with a ref suffix", { fromSha: "abc1234^{tree}" }],
  ["a 41-character from sha", { fromSha: "a".repeat(41) }]
] as const) {
  gitTest(`§8.1: ${label} is terminal invalid_sync_input before any request`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      assertTerminal(await h.run(overrides), "invalid_sync_input");
      assertEquals(h.tokenRequests, []);
      assertEquals(h.gh.calls, []);
      assert(!h.timeline.includes("git"));
    });
  });
}

gitTest("§5.2: a student repo without its default branch is terminal student_repo_has_no_main", async () => {
  await GitFixture.with(async (fx) => {
    const template = await fx.createRepo(T);
    const F = await template.commitOn("main", { "a.txt": "a\n" });
    const H = await template.commitOn("main", { "a.txt": "b\n" });
    const student = await fx.createRepo(R, { defaultBranch: "trunk" });
    const S = await student.commitOn("trunk", { "a.txt": "a\n" });
    const w: World = {
      fx,
      template,
      student,
      F,
      H,
      S,
      input: { templateRepo: T, fromSha: F, toSha: H, syncedRepoSha: S, repoFullName: R, defaultBranch: "main" }
    };
    // GitHub names a branch that isn't there, or none. A guess must not take its place.
    for (const name of ["main", undefined]) {
      const h = harness(w);
      h.gh.defaultBranch = name;
      assertTerminal(await h.run({ syncedRepoSha: null }), "student_repo_has_no_main");
      assertEquals(h.pushes, []);
    }
  });
});

gitTest("§5.3: a non-UTF-8 handout path is terminal non_utf8_path", async () => {
  await GitFixture.with(async (fx) => {
    const template = await fx.createRepo(T);
    const before: Snapshot = { "a.txt": "a\n" };
    const F = await template.commitOn("main", before);
    const bad = new Uint8Array([0x64, 0x2f, 0xff, 0xfe, 0x2e, 0x63]);
    const H = await template.commit(before, { parents: [F], rawPaths: [{ pathBytes: bad, content: "x\n" }] });
    await template.setRef("refs/heads/main", H);
    const student = await fx.createRepo(R);
    const S = await student.commitOn("main", before);
    const w: World = {
      fx,
      template,
      student,
      F,
      H,
      S,
      input: { templateRepo: T, fromSha: F, toSha: H, syncedRepoSha: S, repoFullName: R, defaultBranch: "main" }
    };
    assertTerminal(await harness(w).run(), "non_utf8_path");
  });
});

gitTest("a failure never puts the token or the params object in the result", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w, { maxRepoKib: 1 });
    h.gh.sizes.set(R, 2);
    const result = await h.run();
    assert(!JSON.stringify(result).includes(TOKEN));
    assert(!JSON.stringify(result).includes(TEMPLATE_TOKEN));
  });
});

// ---------------------------------------------------------------------------------------------
// Worker seams: the per-job deadline signal and the shadow plan
// ---------------------------------------------------------------------------------------------

gitTest("runtime.signalFor: an aborted job signal stops the job before git runs, as retryable", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    const asked: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const runtime = h.deps.runtime();
    h.deps.runtime = () => ({ ...runtime, signalFor: (jobId) => (asked.push(jobId), controller.signal) });
    const result = await h.run();
    assertEquals(asked, ["123"], "keyed by the jobId the handler passes, the msg_id");
    assertEquals(result.success, false);
    assertEquals(result.terminal_reason, undefined);
    assertEquals(result.redeliver_kind, "deadline_exceeded");
    assert(!h.timeline.includes("git push"));
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null);
  });
});

/** A harness whose token stub tells the two sides apart by repo, since in shadow both are read-only. */
function shadowHarness(w: World, opts: { solution?: SolutionRepos } = {}) {
  const h = harness(w, opts);
  h.deps.getScopedToken = (org, repositories, permissions) => {
    h.tokenRequests.push({ org, repositories: [...repositories], permissions });
    const token = `${org}/${repositories[0]}` === w.input.templateRepo ? TEMPLATE_TOKEN : TOKEN;
    return Promise.resolve({ token, expiresAt: "2026-11-02T01:00:00Z" });
  };
  const plan = (overrides: Partial<Parameters<typeof planRepositoryToHandoutGit>[0]> = {}) =>
    planRepositoryToHandoutGit(
      {
        repositoryFullName: w.input.repoFullName,
        templateRepo: w.input.templateRepo,
        fromSha: w.F,
        toSha: w.H,
        syncedRepoSha: w.S,
        adminSupabase: {} as SyncRepositoryToHandoutGitParams["adminSupabase"],
        repositoryId: 1,
        retryCount: 0,
        jobId: "77",
        ...overrides
      },
      h.deps
    );
  return { ...h, plan };
}

gitTest("shadow plan: read-only tokens for both repos, the predicted tree, and no push or REST write", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const refsBefore = await w.student.refs();
    const h = shadowHarness(w);
    const prediction = await h.plan();

    // What a real sync from the same inputs would build.
    const expected = await withSyncJob(
      fx.jobContext({
        identity: { name: `${APP_SLUG}[bot]`, email: `${BOT_ID}+${APP_SLUG}[bot]@users.noreply.github.com` }
      }),
      (job) => job.plan(w.input)
    );
    assertEquals(expected.kind, "commit");
    assertEquals(prediction, {
      predicted_tree: expected.kind === "commit" ? expected.tree : null,
      predicted_commit_parent: w.S,
      unresolved: [],
      error: null
    });
    assertEquals(SHADOW_STUDENT_TOKEN_PERMISSIONS, { contents: "read" });
    assertEquals(
      h.tokenRequests.map((t) => [t.repositories[0], t.permissions]),
      [
        ["handout", { contents: "read" }],
        ["student-a", { contents: "read" }]
      ]
    );
    assert(!h.timeline.includes("git push"));
    assertEquals(await w.student.refs(), refsBefore, "nothing reached the student remote");
    assert(
      h.gh.calls.every((c) => c.route.startsWith("GET ")),
      `only reads: ${h.gh.calls.map((c) => c.route).join(", ")}`
    );
    assertEquals(await Array.fromAsync(Deno.readDir(fx.jobsDir)), [], "the job directory is gone");
  });
});

gitTest("shadow plan: every file left to the student predicts no tree and lists them", async () => {
  await GitFixture.with(async (fx) => {
    const w = await blockedWorld(fx);
    const prediction = await shadowHarness(w).plan();
    assertEquals(prediction, {
      predicted_tree: null,
      predicted_commit_parent: null,
      unresolved: [{ path: "a.txt", reason: "content_differs" }],
      error: null
    });
  });
});

gitTest("shadow plan: a terminal refusal is the prediction's error, not a throw", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const prediction = await shadowHarness(w, { solution: { graderRepos: [T], solutionTemplateRepo: null } }).plan();
    assertEquals([prediction.predicted_tree, prediction.unresolved], [null, null]);
    assertMatch(String(prediction.error), /^template_is_solution_repo: /);
  });
});

gitTest("shadow plan: an abbreviated fromSha is resolved with the template token, as for the sync", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const full = await shadowHarness(w).plan();
    const h = shadowHarness(w);
    const short = w.F.substring(0, 7);
    const prediction = await h.plan({ fromSha: short });
    assertEquals(prediction.error, null);
    assertEquals(prediction, full, "the same prediction as with the full id");
    const lookup = h.gh.calls.find((c) => c.route === "GET /repos/{owner}/{repo}/commits/{ref}")!;
    assertEquals(lookup.token, TEMPLATE_TOKEN);
    assertEquals(lookup.params.ref, short);
  });
});

/** A git stand-in that fails every push with `stderr`, and runs the real git otherwise. */
async function failingPushGit(fx: GitFixture, stderr: string): Promise<string> {
  const path = `${fx.root}/failing-push-git.sh`;
  await Deno.writeTextFile(
    path,
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = push ]; then printf '%s\\n' '${stderr}' >&2; exit 128; fi; done\nexec /usr/bin/git "$@"\n`
  );
  await Deno.chmod(path, 0o755);
  return path;
}

gitTest("a local git failure is marked for redelivery; a network failure is not", async () => {
  assertEquals([...REDELIVERY_KINDS].sort(), [
    "branch_moved_before_pr",
    "deadline_exceeded",
    "disk_full",
    "git_failed",
    "lease_rejected",
    "output_cap_exceeded",
    "output_incomplete",
    "reset_check_mismatch",
    "spawn_failed",
    "timeout"
  ]);
  for (const [stderr, kind] of [
    ["fatal: unable to write new index file: No space left on device", "disk_full"],
    ["error: RPC failed; curl 56 Recv failure: Connection reset by peer", undefined]
  ] as const) {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const result = await harness(w, { gitBinary: await failingPushGit(fx, stderr) }).run();
      assertEquals([result.success, result.terminal_reason, result.redeliver_kind], [false, undefined, kind], stderr);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Aborts reach REST
// ---------------------------------------------------------------------------------------------

/** A harness whose job signal is a controller the test fires. */
function abortableHarness(w: World) {
  const h = harness(w);
  const controller = new AbortController();
  const runtime = h.deps.runtime();
  h.deps.runtime = () => ({ ...runtime, signalFor: () => controller.signal });
  return { ...h, controller };
}

gitTest("an abort right after the push creates no PR and merges nothing, and is redelivered", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = abortableHarness(w);
    const base = h.deps.engineContext!;
    h.deps.engineContext = {
      ...base,
      testOnly: {
        ...base.testOnly,
        afterPhase: (phase) => {
          if (phase === "push") h.controller.abort(new Error("handout sync job 123 aborted: deadline"));
          return Promise.resolve();
        }
      }
    };
    const result = await h.run();
    assert(h.timeline.includes("git push"), "the push itself ran");
    assertEquals([result.success, result.redeliver_kind], [false, "deadline_exceeded"]);
    assertMatch(String(result.error), /aborted: deadline/);
    const writes = h.gh.calls.filter((c) => !c.route.startsWith("GET "));
    assertEquals(writes, [], "no POST, PATCH or PUT after the abort");
  });
});

gitTest("an abort during the wait before the merge stops the merge", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = abortableHarness(w);
    // The wait never ends on its own; only the abort ends it.
    h.deps.sleep = () => {
      h.controller.abort(new Error("handout sync job 123 aborted: shutdown"));
      return new Promise(() => {});
    };
    const result = await h.run({ waitBeforeMerge: 60_000 });
    assertEquals([result.success, result.redeliver_kind], [false, "deadline_exceeded"]);
    assertEquals(h.gh.calls.filter((c) => c.route.startsWith("POST ")).length, 1, "the PR was opened before the abort");
    assertEquals(h.gh.calls.filter((c) => c.route.startsWith("PUT ")).length, 0, "and not merged after it");
  });
});

gitTest("an abort reaches the GitHub request in flight, which is never reported as done", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    for (const answer of ["never", "too late"]) {
      const h = abortableHarness(w);
      const sent: { route: string; signal?: AbortSignal }[] = [];
      const octokitForToken = h.deps.octokitForToken;
      h.deps.octokitForToken = (token) => {
        const octokit = octokitForToken(token);
        const request = async (route: string, params: Record<string, unknown> & { request?: RequestInit }) => {
          const signal = params.request?.signal ?? undefined;
          sent.push({ route, signal });
          if (!route.startsWith("POST ")) return await octokit.request(route as never, params as never);
          assertEquals(signal?.aborted, false);
          h.controller.abort(new Error("handout sync job 123 aborted: lost lease"));
          // Octokit hands the signal to fetch, which rejects like this.
          if (answer === "never" && signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
          return { data: { number: 100, html_url: "https://github.com/x/pull/100" } };
        };
        return { request } as unknown as typeof octokit;
      };
      const result = await h.run();
      assertEquals(result.success, false, answer);
      assertMatch(String(result.error), /aborted: lost lease/);
      assertEquals(sent.at(-1)?.route, "POST /repos/{owner}/{repo}/pulls", "nothing was sent after the abort");
      assertEquals([sent.at(-1)?.signal?.aborted, sent.every((call) => call.signal !== undefined)], [true, true]);
      await w.student.deleteRef(`refs/heads/${branchFor(w)}`);
    }
  });
});

gitTest("an aborted job's octokit refuses requests it has not sent yet", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = abortableHarness(w);
    h.controller.abort(new Error("handout sync job 123 aborted: lost"));
    const result = await h.run();
    assertEquals([result.success, result.redeliver_kind], [false, "deadline_exceeded"]);
    assertEquals(h.gh.calls, [], "not even the size check reached GitHub");
  });
});

// ---------------------------------------------------------------------------------------------
// Codex R1 regressions
// ---------------------------------------------------------------------------------------------

/** The commit `compare` reports for a sync commit the App made: what `isOurSyncCommit` accepts. */
function botCompareCommit(w: World): unknown {
  return {
    commit: { message: `Sync handout updates to ${w.H.substring(0, 7)}\n\nbody`, verification: { verified: false } },
    author: { login: `${APP_SLUG}[bot]`, type: "Bot" },
    committer: { login: `${APP_SLUG}[bot]`, type: "Bot" }
  };
}

/** A LIKE pattern as Postgres reads it (`\` escapes, `%` any run, `_` one character), as a regex. */
function likeToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\" && i + 1 < pattern.length) out += pattern[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    else if (c === "%") out += ".*";
    else if (c === "_") out += ".";
    else out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "is");
}

/**
 * Just enough of a Supabase client for `loadSolutionRepos`: `from(t).select().eq()/ilike()/limit()`
 * awaited directly or through `maybeSingle()`, and the template-repo RPC. `ignorePatterns` makes
 * `ilike` match every row, standing in for a pattern the database read more widely than meant.
 */
function fakeSupabase(
  tables: Record<string, Array<Record<string, unknown>>>,
  opts: { solutionTemplateRepo?: string; ignorePatterns?: boolean } = {}
) {
  const queries: Array<{ table: string; ops: Array<[string, ...unknown[]]> }> = [];
  const client = {
    from(table: string) {
      const q = { table, ops: [] as Array<[string, ...unknown[]]> };
      queries.push(q);
      let rows = [...(tables[table] ?? [])];
      const builder = {
        select: (...a: unknown[]) => (q.ops.push(["select", ...a]), builder),
        eq: (col: string, v: unknown) => {
          q.ops.push(["eq", col, v]);
          rows = rows.filter((r) => r[col] === v);
          return builder;
        },
        ilike: (col: string, pattern: string) => {
          q.ops.push(["ilike", col, pattern]);
          if (!opts.ignorePatterns) rows = rows.filter((r) => likeToRegExp(pattern).test(String(r[col] ?? "")));
          return builder;
        },
        limit: (n: number) => {
          q.ops.push(["limit", n]);
          rows = rows.slice(0, n);
          return builder;
        },
        maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve({ data: rows, error: null }).then(resolve, reject)
      };
      return builder;
    },
    rpc: (_name: string, _args: unknown) =>
      Promise.resolve({
        data: [
          {
            handout_template_repo: "org/handout-template",
            solution_template_repo: opts.solutionTemplateRepo ?? "org/solution-template"
          }
        ],
        error: null
      })
  };
  return { client: client as unknown as SyncRepositoryToHandoutGitParams["adminSupabase"], queries };
}

/** Repository 1 is in class 10, assignment 1. Assignment 2 is in class 20, another class. */
function solutionTables(otherGrader: string): Record<string, Array<Record<string, unknown>>> {
  return {
    repositories: [{ id: 1, assignment_id: 1, class_id: 10 }],
    autograder: [
      { id: 1, grader_repo: "org/grader-a" },
      { id: 2, grader_repo: otherGrader }
    ]
  };
}

// Finding 1: §8.3 compares the template with every assignment's grader, not just this one's.

gitTest("§8.3: a template that is another assignment's grader repo (another class) is refused", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.deps.loadSolutionRepos = loadSolutionRepos;
    // Assignment 2's grader, in class 20, is the handout repo this assignment points at.
    const db = fakeSupabase(solutionTables("ORG/handout"));
    assertTerminal(await h.run({ adminSupabase: db.client }), "template_is_solution_repo");
    assertEquals(h.tokenRequests, [], "refused before a token is minted");
    assert(!h.timeline.includes("git"));
  });
});

Deno.test("§8.3 loadSolutionRepos: escapes LIKE wildcards, limits the read and keeps only exact matches", async () => {
  assertEquals(escapeLikePattern("org/my_repo%\\x"), "org/my\\_repo\\%\\\\x");

  // Found across assignments, ignoring case; the class's solution template comes from the RPC.
  const hit = fakeSupabase(solutionTables("Org/Hand_Out"));
  assertEquals(await loadSolutionRepos(hit.client, 1, "org/hand_out"), {
    graderRepos: ["Org/Hand_Out"],
    solutionTemplateRepo: "org/solution-template"
  });
  const graderQuery = hit.queries.find((q) => q.table === "autograder")!;
  assertEquals(graderQuery.ops, [
    ["select", "grader_repo"],
    ["ilike", "grader_repo", "org/hand\\_out"],
    ["limit", 5]
  ]);
  assert(!graderQuery.ops.some(([op]) => op === "eq"), "not scoped to this repository's assignment");

  // `_` in the template is a literal: `org/handXout` is not a match.
  const wildcard = fakeSupabase(solutionTables("org/handXout"));
  assertEquals((await loadSolutionRepos(wildcard.client, 1, "org/hand_out")).graderRepos, []);

  // Even if the database matched more widely than the pattern says, only exact names count.
  const wide = fakeSupabase(solutionTables("org/handXout"), { ignorePatterns: true });
  assertEquals((await loadSolutionRepos(wide.client, 1, "org/hand_out")).graderRepos, []);
});

// Finding 2: a nothing_survived retry reconciles the branch an earlier attempt left (§5.6, §6.1).

gitTest("§5.6: nothing survived, but our earlier PR at the branch head was merged: merged, not blocked", async () => {
  await GitFixture.with(async (fx) => {
    const w = await world(fx, {
      before: { "a.txt": "one\n", "b.txt": "bee\n" },
      after: { "a.txt": "two\n", "b.txt": "bee2\n" },
      student: (b) => ({ ...b, "a.txt": "mine\n" })
    });
    const h = harness(w);
    // The earlier attempt: a partial update, held open because a.txt is the student's.
    const first = await h.run();
    assertEquals([first.pr_number, first.merged, first.unresolved_paths], [100, false, ["a.txt"]]);
    const x = (await w.student.ref(`refs/heads/${branchFor(w)}`))!;
    // A person merged it; the worker died before the row was written. The branch stays.
    await h.gh.merge(h.gh.pulls[0]);
    h.gh.compareCommits = [botCompareCommit(w)];
    const pushesBefore = h.pushes.length;

    const retry = await h.run({ retryCount: 1 });
    assertEquals(retry, {
      success: true,
      pr_number: 100,
      pr_url: `https://github.com/${R}/pull/100`,
      merged: true,
      merge_sha: h.gh.merged,
      pr_head_sha: x,
      base_branch: "main",
      unresolved_paths: ["a.txt"]
    });
    assertEquals(h.pushes.length, pushesBefore, "nothing was pushed or deleted");
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), x);
  });
});

gitTest(
  "§5.6: nothing survived and our earlier PR is open: it is closed, the branch deleted under a lease",
  async () => {
    await GitFixture.with(async (fx) => {
      const w = await blockedWorld(fx);
      // An earlier attempt pushed a sync commit of ours and opened a PR, before the student's edit.
      const x = await w.student.commit({ "a.txt": "two\n" }, { parents: [w.S] });
      await w.student.setRef(`refs/heads/${branchFor(w)}`, x);
      const h = harness(w);
      h.gh.pulls.push({
        number: 90,
        html_url: `https://github.com/${R}/pull/90`,
        state: "open",
        merged_at: null,
        merge_commit_sha: null,
        head: { sha: x, ref: branchFor(w) }
      });
      h.gh.compareCommits = [botCompareCommit(w)];

      assertEquals(await h.run(), { success: true, blocked_by_student_changes: true, unresolved_paths: ["a.txt"] });
      assertEquals(h.gh.pulls[0].state, "closed", "the stale PR is closed");
      assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null, "the branch is deleted");
      const del = h.pushes.find((argv) => argv.includes(`:refs/heads/${branchFor(w)}`));
      assert(del?.includes(`--force-with-lease=refs/heads/${branchFor(w)}:${x}`), "deleted under a lease on X");
      assert(!h.gh.routes().some((r) => r.startsWith("DELETE")), "no unconditional REST delete");
      assertEquals(h.gh.calls.find((c) => c.route.includes("/compare/"))?.params.basehead, `${w.S}...${x}`);
      assertEquals(h.spawnsUnderLimiter, []);
    });
  }
);

gitTest("§5.6: nothing survived and an earlier branch with no PR is ours: deleted under a lease", async () => {
  await GitFixture.with(async (fx) => {
    const w = await blockedWorld(fx);
    // Pushed, then the attempt died before opening a PR.
    const x = await w.student.commit({ "a.txt": "two\n" }, { parents: [w.S] });
    await w.student.setRef(`refs/heads/${branchFor(w)}`, x);
    const h = harness(w);
    h.gh.compareCommits = [botCompareCommit(w)];
    assertEquals(await h.run(), { success: true, blocked_by_student_changes: true, unresolved_paths: ["a.txt"] });
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null);
    assert(!h.gh.routes().some((r) => r.startsWith("PATCH")), "no PR to close");
  });
});

gitTest(
  "§5.6: nothing survived and the earlier branch holds the student's commits: branch and PR untouched",
  async () => {
    await GitFixture.with(async (fx) => {
      const w = await blockedWorld(fx);
      const theirs = await w.student.commit({ "a.txt": "resolved by hand\n" }, { parents: [w.S] });
      await w.student.setRef(`refs/heads/${branchFor(w)}`, theirs);
      const h = harness(w);
      h.gh.pulls.push({
        number: 90,
        html_url: `https://github.com/${R}/pull/90`,
        state: "open",
        merged_at: null,
        merge_commit_sha: null,
        head: { sha: theirs, ref: branchFor(w) }
      });
      h.gh.compareCommits = [
        {
          commit: { message: "resolve the update" },
          author: { type: "User" },
          committer: { login: "stu", type: "User" }
        }
      ];
      assertEquals(await h.run(), { success: true, blocked_by_student_changes: true, unresolved_paths: ["a.txt"] });
      assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), theirs, "their commit is still there");
      assertEquals(h.gh.pulls[0].state, "open", "their PR is still open");
      assertEquals(h.pushes, [], "nothing was pushed or deleted");
      assert(!h.gh.routes().some((r) => r.startsWith("PATCH") || r.startsWith("DELETE")));
    });
  }
);

gitTest("§5.6: a student push between the read and the delete keeps the branch and its PR open", async () => {
  await GitFixture.with(async (fx) => {
    const w = await blockedWorld(fx);
    const x = await w.student.commit({ "a.txt": "two\n" }, { parents: [w.S] });
    await w.student.setRef(`refs/heads/${branchFor(w)}`, x);
    const theirs = await w.student.commit({ "a.txt": "theirs\n" }, { parents: [x] });
    const h = harness(w);
    h.gh.pulls.push({
      number: 90,
      html_url: `https://github.com/${R}/pull/90`,
      state: "open",
      merged_at: null,
      merge_commit_sha: null,
      head: { sha: x, ref: branchFor(w) }
    });
    // The student pushes while the job inspects the branch's PRs.
    h.gh.compareCommits = [botCompareCommit(w)];
    const request = h.gh.request;
    h.gh.request = async (route, params, token) => {
      if (route === "GET /repos/{owner}/{repo}/pulls") await w.student.setRef(`refs/heads/${branchFor(w)}`, theirs);
      return await request(route, params, token);
    };
    assertEquals(await h.run(), { success: true, blocked_by_student_changes: true, unresolved_paths: ["a.txt"] });
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), theirs);
    assertEquals(h.gh.pulls[0].state, "open");
  });
});

// Finding 3: only PRs into main count.

gitTest("a PR from the sync branch into another base is never reported as the merge", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    h.gh.mergeable = false;
    const first = await h.run();
    assertEquals([first.pr_number, first.merged], [100, false]);
    const commit = (await w.student.ref(`refs/heads/${branchFor(w)}`))!;
    Object.assign(h.gh.pulls[0], { state: "closed" });
    // Someone opened and merged a PR from the same branch into `dev` at our commit.
    h.gh.pulls.push({
      number: 101,
      html_url: `https://github.com/${R}/pull/101`,
      state: "closed",
      merged_at: "2026-11-02T00:00:00Z",
      merge_commit_sha: "d".repeat(40),
      head: { sha: commit, ref: branchFor(w) },
      base: { ref: "dev" }
    });
    h.gh.mergeable = true;
    const retry = await h.run({ retryCount: 1 });
    assertEquals([retry.pr_number, retry.merged, retry.merge_sha], [102, true, h.gh.merged]);
    const lists = h.gh.calls.filter((c) => c.route === "GET /repos/{owner}/{repo}/pulls");
    assert(lists.length > 0 && lists.every((c) => c.params.base === "main"), "every lookup asks for base main");
  });
});

Deno.test("listSyncPullRequests asks for the default branch and drops any answer into another base", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const pr = (number: number, base?: string) => ({
    number,
    html_url: `u/${number}`,
    state: "closed",
    merged_at: null,
    merge_commit_sha: null,
    head: { sha: "a".repeat(40) },
    ...(base ? { base: { ref: base } } : {})
  });
  const octokit = {
    request: (_route: string, params: Record<string, unknown>) => {
      calls.push(params);
      // An answer that ignored the filter.
      return Promise.resolve({ data: [pr(1, "main"), pr(2, "dev"), pr(3)] });
    }
  };
  const found = await listSyncPullRequests(
    octokit as unknown as Parameters<typeof listSyncPullRequests>[0],
    R,
    "sync-to-1234567",
    "dev"
  );
  assertEquals(
    found.map((p) => p.number),
    [2]
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].base, "dev");
  assertEquals(calls[0].head, "org:sync-to-1234567");
});

// Finding 5: a recovered merge keeps the paths a partial sync left to the student.

gitTest("§5.9: a retry that finds its partial PR merged keeps unresolved_paths", async () => {
  await GitFixture.with(async (fx) => {
    const w = await world(fx, {
      before: { "a.txt": "one\n", "b.txt": "bee\n" },
      after: { "a.txt": "two\n", "b.txt": "bee2\n" },
      student: (b) => ({ ...b, "a.txt": "mine\n" })
    });
    const h = harness(w);
    const first = await h.run();
    assertEquals([first.pr_number, first.merged, first.unresolved_paths], [100, false, ["a.txt"]]);
    // Merged at our commit; the job died before the row was written.
    await h.gh.merge(h.gh.pulls[0]);
    const retry = await h.run({ retryCount: 1 });
    assertEquals(retry, {
      success: true,
      pr_number: 100,
      pr_url: `https://github.com/${R}/pull/100`,
      merged: true,
      merge_sha: h.gh.merged,
      pr_head_sha: h.gh.pulls.find((pr) => pr.number === 100)!.head.sha,
      base_branch: "main",
      unresolved_paths: ["a.txt"]
    });
  });
});

// Finding 6: the PR history is read past its first page.

gitTest("§5.9: a merged PR behind 100 newer closed PRs on the branch is still found", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    const h = harness(w);
    const first = await h.run();
    assertEquals([first.pr_number, first.merged], [100, true]);
    const commit = (await w.student.ref(`refs/heads/${branchFor(w)}`))!;
    // The worker died before writing the row, and the branch then went through 100 close/reopen
    // cycles, each a PR closed unmerged at some other head.
    for (let i = 0; i < 100; i++) {
      h.gh.pulls.push({
        number: 200 + i,
        html_url: `https://github.com/${R}/pull/${200 + i}`,
        state: "closed",
        merged_at: null,
        merge_commit_sha: null,
        head: { sha: w.S, ref: branchFor(w) }
      });
    }
    const retry = await h.run({ retryCount: 1 });
    assertEquals(retry, {
      success: true,
      pr_number: 100,
      pr_url: `https://github.com/${R}/pull/100`,
      merged: true,
      merge_sha: h.gh.merged,
      pr_head_sha: commit,
      base_branch: "main",
      verifiable_delivery: true,
      verified_delivered_handout_sha: w.H
    });
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), commit, "the merged branch is not pushed to again");
    const pages = h.gh.calls.filter((c) => c.route === "GET /repos/{owner}/{repo}/pulls").slice(-2);
    assertEquals(
      pages.map((c) => [c.params.page, c.params.per_page]),
      [
        [1, 100],
        [2, 100]
      ]
    );
  });
});

// Codex R2 P1: an abbreviated stored handout SHA is resolved before git sees it.

for (const [label, abbreviate] of [
  ["a 7-character", (sha: string) => sha.substring(0, 7)],
  ["an uppercase 12-character", (sha: string) => sha.substring(0, 12).toUpperCase()]
] as const) {
  gitTest(`${label} fromSha is resolved with the template token and the sync merges`, async () => {
    await GitFixture.with(async (fx) => {
      const w = await cleanWorld(fx);
      const h = harness(w);
      const short = abbreviate(w.F);
      const result = await h.run({ fromSha: short });
      assertEquals([result.success, result.merged, result.merge_sha], [true, true, h.gh.merged], result.error);
      const lookup = h.gh.calls.find((c) => c.route === "GET /repos/{owner}/{repo}/commits/{ref}")!;
      assertEquals(lookup.token, TEMPLATE_TOKEN, "asked of the template with the read-only token");
      assertEquals(`${lookup.params.owner}/${lookup.params.repo}`, T);
      assertEquals(lookup.params.ref, short.toLowerCase());
      // Resolved before a token that can write to the student repo exists.
      const timeline = h.timeline.filter((e) => e === "token" || e.endsWith("/commits/{ref}"));
      assertEquals(timeline, ["token", "rest GET /repos/{owner}/{repo}/commits/{ref}", "token"]);
      // The PR body names the full revision, as for a full `F`.
      const body = String(h.gh.calls.find((c) => c.route === "POST /repos/{owner}/{repo}/pulls")!.params.body);
      assertEquals(
        body,
        renderSyncPullRequestBody({
          toSha: w.H,
          fromSha: w.F,
          baselineSha: w.S,
          baselineWasRecorded: true,
          changedFiles: [
            { path: "a.txt", status: "modified", isBinary: false },
            { path: "img.bin", status: "added", isBinary: true }
          ],
          unresolved: [],
          effectiveAutoMerge: true
        })
      );
    });
  });
}

for (const status of [404, 422]) {
  gitTest(
    `an abbreviated fromSha the template no longer has (${status}) is retryable, then terminal handout_base_missing`,
    async () => {
      await GitFixture.with(async (fx) => {
        const w = await cleanWorld(fx);
        const h = harness(w);
        h.gh.missingCommitStatus = status;
        // Not a prefix of any template commit: the old handout was force-pushed away and collected.
        const gone = [..."0123456789abcdef"].find((c) => !w.F.startsWith(c) && !w.H.startsWith(c))!.repeat(7);
        const first = await h.run({ fromSha: gone, retryCount: 0 });
        assertEquals(first.success, false);
        assertEquals(first.terminal_reason, undefined, "still retryable");
        assertMatch(first.error!, /not fetchable/);
        assertEquals(h.tokenRequests.length, 1, "no student token was minted");
        assertEquals(h.pushes, []);
        assertTerminal(await h.run({ fromSha: gone, retryCount: 5 }), "handout_base_missing");
      });
    }
  );
}

// Codex R2 P2: a merged partial PR whose branch GitHub deleted is reported as merged.

async function mergedPartialThenBranchDeleted(fx: GitFixture) {
  const w = await world(fx, {
    before: { "a.txt": "one\n", "b.txt": "bee\n" },
    after: { "a.txt": "two\n", "b.txt": "bee2\n" },
    student: (b) => ({ ...b, "a.txt": "mine\n" })
  });
  const h = harness(w);
  const first = await h.run();
  assertEquals([first.pr_number, first.merged, first.unresolved_paths], [100, false, ["a.txt"]]);
  const x = (await w.student.ref(`refs/heads/${branchFor(w)}`))!;
  // A person merged it, GitHub deleted the branch, and the worker died before the row was written.
  const merge = await h.gh.merge(h.gh.pulls[0]);
  await w.student.deleteRef(`refs/heads/${branchFor(w)}`);
  return { w, h, x, merge };
}

gitTest("§5.6: nothing survived, our partial PR merged and its branch deleted: merged, not blocked", async () => {
  await GitFixture.with(async (fx) => {
    const { w, h, x, merge } = await mergedPartialThenBranchDeleted(fx);
    // `x` is in the new main, so GitHub lists nothing between them.
    h.gh.compareCommits = [];
    const pushesBefore = h.pushes.length;

    // No synced_repo_sha recorded, so the baseline is the new main and nothing survives.
    const retry = await h.run({ retryCount: 1, syncedRepoSha: null });
    assertEquals(retry, {
      success: true,
      pr_number: 100,
      pr_url: `https://github.com/${R}/pull/100`,
      merged: true,
      merge_sha: h.gh.merged,
      pr_head_sha: x,
      base_branch: "main",
      unresolved_paths: ["a.txt"]
    });
    assertEquals(h.gh.calls.findLast((c) => c.route.includes("/compare/"))?.params.basehead, `${merge}...${x}`);
    assertEquals(h.pushes.length, pushesBefore, "nothing was pushed");
    assertEquals(await w.student.ref(`refs/heads/${branchFor(w)}`), null, "the branch is not recreated");
  });
});

gitTest("§5.6: a merged PR from the deleted branch whose head is not ours is left alone: blocked", async () => {
  await GitFixture.with(async (fx) => {
    const { h } = await mergedPartialThenBranchDeleted(fx);
    h.gh.compareCommits = [
      { commit: { message: "resolve the update" }, author: { type: "User" }, committer: { login: "stu", type: "User" } }
    ];
    const retry = await h.run({ retryCount: 1, syncedRepoSha: null });
    assertEquals(retry, { success: true, blocked_by_student_changes: true, unresolved_paths: ["a.txt"] });
  });
});

// Codex R2 P2: a recorded baseline the student repo no longer has is described as the fallback.

gitTest("an unreachable synced_repo_sha falls back to main and the PR body says so", async () => {
  await GitFixture.with(async (fx) => {
    const w = await cleanWorld(fx);
    // The student force-pushed the recorded baseline away and GitHub collected it.
    const lost = await w.student.commit({ "a.txt": "lost\n", "README.md": "readme\n" }, { parents: [w.S] });
    await w.student.gc();
    assert(!(await w.student.hasObject(lost)));
    const h = harness(w);
    const result = await h.run({ syncedRepoSha: lost });
    assertEquals([result.success, result.merged], [true, true], result.error);
    const body = String(h.gh.calls.find((c) => c.route === "POST /repos/{owner}/{repo}/pulls")!.params.body);
    assertEquals(
      body,
      renderSyncPullRequestBody({
        toSha: w.H,
        fromSha: w.F,
        baselineSha: w.S,
        baselineWasRecorded: false,
        changedFiles: [
          { path: "a.txt", status: "modified", isBinary: false },
          { path: "img.bin", status: "added", isBinary: true }
        ],
        unresolved: [],
        effectiveAutoMerge: true
      })
    );
    assert(!body.includes(`at the last sync (${lost.substring(0, 7)})`));
  });
});

Deno.test(
  "syncRepositoryToHandoutGit: rethrows REST 403 archived-repo error and GitRepoArchivedError without flattening or reporting to Sentry",
  async () => {
    const captured: unknown[] = [];
    const baseParams: SyncRepositoryToHandoutGitParams = {
      repositoryId: 1,
      repositoryFullName: "my-org/hw1-alice",
      templateRepo: "my-org/hw1-template",
      fromSha: null,
      toSha: "1".repeat(40),
      syncedRepoSha: null,
      autoMerge: true,
      adminSupabase: {} as never,
      retryCount: 0,
      jobId: "archived-test"
    };

    const rest403 = httpError(403, "Repository was archived so is read-only.");
    const gitPush403 = new GitRepoArchivedError(
      "git push: repository was archived so is read-only: remote: Repository was archived so is read-only."
    );

    for (const thrown of [rest403, gitPush403]) {
      const deps: GitSyncDeps = {
        ...defaultGitSyncDeps(),
        loadSolutionRepos: () => Promise.reject(thrown),
        captureException: (err) => captured.push(err)
      };
      const caught = await assertRejects(() => syncRepositoryToHandoutGit(baseParams, deps));
      assertEquals(caught, thrown);
    }
    assertEquals(captured, [], "archived-repo 403s propagate to processEnvelope without duplicate Sentry capture");
  }
);
