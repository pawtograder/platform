/**
 * `syncRepositoryToHandout` and what the worker records from its result, against a GitHub held in memory. Only the
 * HTTP transport is stubbed. These check which handout a repository is said to hold after a sync.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-env --allow-net --allow-read _shared/GitHubSyncHelpers.rest.test.ts
 */
import { assertEquals, assertMatch, assertRejects } from "jsr:@std/assert@^1";
import { encodeBase64 } from "jsr:@std/encoding@^1/base64";
import {
  confirmSyncMerge,
  deliveredHandoutSha,
  mergedSyncPullRequestUpdate,
  type RecordedSyncPullRequest,
  syncPullRequestOutcome,
  syncStart
} from "./syncPullRequestMerge.ts";

// GitHubWrapper builds its App at import time, and the App signs a token before its first request.
const { privateKey } = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"]
);
const pkcs8 = encodeBase64(await crypto.subtle.exportKey("pkcs8", privateKey));
Deno.env.set(
  "GITHUB_PRIVATE_KEY_STRING",
  `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`
);
Deno.env.set("GITHUB_APP_ID", "1");
Deno.env.set("GITHUB_APP_SLUG", "pawtograder");
for (const name of ["REDIS_URL", "UPSTASH_REDIS_REST_URL", "PAWTOGRADER_GITHUB_STUB"]) Deno.env.delete(name);
// Octokit's throttling leaves a second or more between writes, which GitHub needs and this file doesn't.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms = 0, ...args: []) =>
  realSetTimeout(fn, ms / 100, ...args)) as typeof setTimeout;
const { getChangedFiles, syncRepositoryToHandout } = await import("./GitHubSyncHelpers.ts");

/** One organization for each FakeGitHub, because the rate limiters space out the syncs of one organization. */
const ORGS = Array.from({ length: 160 }, (_, i) => `org${i}`);
let orgsUsed = 0;
type File = { text: string; mode: string };
type Files = Record<string, string | File>;
interface Account {
  login: string;
  type: string;
}
const APP: Account = { login: "pawtograder[bot]", type: "Bot" };
const STUDENT: Account = { login: "alice", type: "User" };
const ACTIONS: Account = { login: "github-actions[bot]", type: "Bot" };
interface Pull {
  number: number;
  html_url: string;
  state: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  mergeable: boolean;
  user: Account;
  head: { ref: string; sha: string; repo: { full_name: string } };
  base: { ref: string };
}

/** GitHub with a student's repository and a handout. A tree has the id of the commit that it was made for. */
class FakeGitHub {
  readonly student: string;
  readonly handout: string;
  readonly commits = new Map<string, Record<string, File>>();
  readonly blobs = new Map<string, string>();
  readonly refs = new Map<string, string>();
  /** The message, author and committer of the commits that aren't the student's. */
  readonly signed = new Map<string, { message: string; by: Account; committer?: Account }>();
  /** The parents of each commit that has any, in order. */
  readonly parents = new Map<string, string[]>();
  /** `repository path` of each file that a truncated listing leaves out. */
  readonly unlisted = new Set<string>();
  defaultBranch = "main";
  /** Runs when a pull request is to be opened, which GitHub then refuses because the branch has nothing new. */
  onNothingToMerge?: () => void | Promise<void>;
  /** Runs before a swap of a ref, which GitHub then refuses when `canSwap` is false. */
  onSwap?: () => void;
  canSwap = true;
  /** Runs after each answer with a branch's head, with how many there were for that branch. */
  onHeadRead?: (branch: string, count: number) => void;
  /** Runs before each answer about one pull request. */
  onPullRead?: () => void;
  /** Runs before a merge that was asked for. */
  onMerge?: (pull: Pull) => void;
  /** Runs before each answer with a repository's tree. */
  onTreeRead?: (repo: string) => void;
  readonly #headReads = new Map<string, number>();
  pulls: Pull[] = [];
  readonly writes: string[] = [];
  #count = 0;

  constructor() {
    const org = ORGS[orgsUsed++];
    this.student = `${org}/hw1-alice`;
    this.handout = `${org}/handout`;
  }

  async commit(files: Files, ...parents: string[]): Promise<string> {
    const sha = this.nextSha();
    const full = Object.entries(files).map(([path, file]) => [
      path,
      typeof file === "string" ? { text: file, mode: "100644" } : file
    ]);
    this.commits.set(sha, Object.fromEntries(full));
    if (parents.length > 0) this.parents.set(sha, parents);
    for (const { text } of Object.values(this.commits.get(sha)!)) await this.blob(text);
    return sha;
  }

  nextSha(): string {
    return String(++this.#count).padStart(7, "0").padEnd(40, "a");
  }

  async blob(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
    const sha = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    this.blobs.set(sha, text);
    return sha;
  }

  pull(from: Partial<Pull> & { head: Pull["head"] }): Pull {
    const number = 10 + this.pulls.length;
    const pull: Pull = {
      number,
      html_url: `https://github.com/${this.student}/pull/${number}`,
      state: "open",
      merged_at: null,
      merge_commit_sha: null,
      mergeable: true,
      user: STUDENT,
      base: { ref: "main" },
      ...from
    };
    this.pulls.unshift(pull);
    return pull;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    const missing = () => json({ message: "Not Found" }, 404);
    if (url.pathname === "/app/installations")
      return json(ORGS.map((login, id) => ({ id: id + 1, account: { login } })));
    if (url.pathname === "/app") return missing();
    if (url.pathname.endsWith("/access_tokens")) {
      return json({ token: "t", expires_at: "2099-01-01T00:00:00Z", permissions: {} }, 201);
    }
    if (url.pathname === "/graphql") {
      const { query, variables } = await request.json();
      if (query.includes("repository(owner:")) return json({ data: { repository: { id: "R_1" } } });
      const [{ name, beforeOid, afterOid }] = variables.input.refUpdates;
      const branch = name.replace("refs/heads/", "");
      this.writes.push(`updateRefs ${branch}`);
      this.onSwap?.();
      if (!this.canSwap) return json({ errors: [{ message: "Field 'updateRefs' doesn't exist" }] });
      if (this.refs.get(branch) !== beforeOid) return json({ errors: [{ message: "beforeOid mismatch" }] });
      if (/^0+$/.test(afterOid)) this.refs.delete(branch);
      else this.refs.set(branch, afterOid);
      return json({ data: { updateRefs: { clientMutationId: null } } });
    }
    const [, repo, path] = decodeURIComponent(url.pathname).match(/^\/repos\/([^/]+\/[^/]+)\/?(.*)$/)!;
    const body = request.method === "GET" ? {} : await request.json().catch(() => ({}));
    if (request.method !== "GET") this.writes.push(`${request.method} ${path}`);
    const last = path.split("/").pop()!;
    if (path === "") return json({ default_branch: repo === this.student ? this.defaultBranch : "main" });
    if (path.startsWith("git/ref/heads/")) {
      const sha = this.refs.get(last);
      this.#headReads.set(last, (this.#headReads.get(last) ?? 0) + 1);
      this.onHeadRead?.(last, this.#headReads.get(last)!);
      return sha ? json({ object: { sha } }) : missing();
    }
    if (path.startsWith("commits/")) return json(this.describe(last));
    if (path.startsWith("git/trees/")) {
      this.onTreeRead?.(repo);
      const files = this.commits.get(last);
      if (!files) return missing();
      const listed = Object.entries(files).filter(([name]) => !this.unlisted.has(`${repo} ${name}`));
      const tree = listed.map(async ([name, { text, mode }]) => ({
        path: name,
        type: "blob",
        mode,
        sha: await this.blob(text),
        size: text.length
      }));
      return json({ tree: await Promise.all(tree), truncated: listed.length < Object.keys(files).length });
    }
    if (path.startsWith("git/commits/")) {
      const parents = (this.parents.get(last) ?? []).map((sha) => ({ sha }));
      return json({ sha: last, tree: { sha: last }, parents });
    }
    if (path.startsWith("git/blobs/")) return new Response(this.blobs.get(last));
    if (path.startsWith("contents/")) {
      const file = this.commits.get(url.searchParams.get("ref")!)?.[path.slice("contents/".length)];
      if (!file) return missing();
      const content = encodeBase64(new TextEncoder().encode(file.text));
      return json({ type: "file", encoding: "base64", content, sha: await this.blob(file.text) });
    }
    if (path.startsWith("compare/")) {
      const [from, to] = last.split("...");
      const [before, after] = [this.commits.get(from)!, this.commits.get(to)!];
      const changed = Object.entries(after).filter(
        ([name, file]) => before[name]?.text !== file.text || before[name]?.mode !== file.mode
      );
      const files = changed.map(async ([filename, file]) => {
        const old = before[filename];
        // Whole one-line files. GitHub gives no patch for a change of mode only.
        const patch = old && old.text !== file.text ? `@@ -1 +1 @@\n-${old.text}+${file.text}`.trimEnd() : undefined;
        return { filename, status: old ? "modified" : "added", sha: await this.blob(file.text), patch };
      });
      const removed = Object.keys(before).filter((filename) => !after[filename]);
      const all = [...(await Promise.all(files)), ...removed.map((filename) => ({ filename, status: "removed" }))];
      all.sort((a, b) => (a.filename < b.filename ? -1 : 1));
      // All that `to` descends from and `from` doesn't, oldest first.
      const known = this.history(from);
      const commits = [...this.history(to)].filter((sha) => !known.has(sha)).reverse();
      const status = this.compare(from, to);
      // GitHub lists no more files than this, and doesn't say that it left any out.
      return json({
        status,
        files: all.slice(0, 300),
        commits: commits.map((sha) => this.describe(sha)),
        total_commits: commits.length
      });
    }
    if (repo !== this.student) return missing();
    if (path === "git/refs" && request.method === "POST") {
      const branch = body.ref.replace("refs/heads/", "");
      if (this.refs.has(branch)) return json({ message: "Reference already exists" }, 422);
      this.refs.set(branch, body.sha);
      return json({ ref: body.ref }, 201);
    }
    if (path.startsWith("git/refs/") && request.method === "PATCH") {
      this.refs.set(last, body.sha);
      return json({ ref: `refs/${path}` });
    }
    if (path === "git/blobs") return json({ sha: await this.blob(atob(body.content)) }, 201);
    if (path === "git/trees") {
      const files = { ...this.commits.get(body.base_tree)! };
      for (const { path: name, mode, sha } of body.tree) {
        if (sha === null) delete files[name];
        else files[name] = { text: this.blobs.get(sha)!, mode };
      }
      return json({ sha: await this.commit(files) }, 201);
    }
    if (path === "git/commits") {
      this.signed.set(body.tree, { message: body.message, by: APP });
      this.parents.set(body.tree, body.parents);
      return json({ sha: body.tree }, 201);
    }
    // An open pull request follows its branch.
    for (const pr of this.pulls) if (pr.state === "open") pr.head.sha = this.refs.get(pr.head.ref) ?? pr.head.sha;
    if (path === "pulls" && request.method === "GET") return json(this.pulls.map((pr) => this.describePull(pr)));
    if (path === "pulls") {
      if (this.onNothingToMerge) {
        await this.onNothingToMerge();
        return json({ message: `No commits between ${body.base} and ${body.head}` }, 422);
      }
      const isOpen = (pr: Pull) =>
        pr.state === "open" &&
        pr.head.ref === body.head &&
        pr.base.ref === body.base &&
        pr.head.repo.full_name === this.student;
      if (this.pulls.some(isOpen)) return json({ message: "A pull request already exists for this branch" }, 422);
      const head = { ref: body.head, sha: this.refs.get(body.head)!, repo: { full_name: this.student } };
      return json(this.pull({ head, base: { ref: body.base }, user: APP }), 201);
    }
    const pull = this.pulls.find((pr) => path.startsWith(`pulls/${pr.number}`));
    if (!pull) return missing();
    if (request.method === "GET") {
      this.onPullRead?.();
      return json(this.describePull(pull));
    }
    this.onMerge?.(pull);
    this.merge(pull);
    return json({ sha: pull.merge_commit_sha });
  };

  /** A pull request as GitHub describes it, with the default branch that its repository has now. */
  describePull(pull: Pull) {
    const repo = { full_name: this.student, default_branch: this.defaultBranch };
    return { ...pull, base: { ref: pull.base.ref, repo } };
  }

  /** Makes `dev`, which has none of the sync's work, the default branch. */
  switchToDev(head: string) {
    this.defaultBranch = "dev";
    this.refs.set("dev", head);
  }

  describe(sha: string) {
    const { message, by, committer = by } = this.signed.get(sha) ?? { message: "my work", by: STUDENT };
    const parents = (this.parents.get(sha) ?? []).map((parent) => ({ sha: parent }));
    return { sha, parents, commit: { message, verification: { verified: false } }, author: by, committer };
  }

  /** `sha` and all that it descends from, nearest first. */
  history(sha: string): Set<string> {
    const seen = new Set([sha]);
    for (const commit of seen) for (const parent of this.parents.get(commit) ?? []) seen.add(parent);
    return seen;
  }

  /** Where `to` stands against `from`. */
  compare(from: string, to: string): string {
    if (from === to) return "identical";
    if (this.history(from).has(to)) return "behind";
    return this.history(to).has(from) ? "ahead" : "diverged";
  }

  /**
   * Merges the pull request as GitHub does: a commit whose parents are the head of the base branch and the pull request's.
   * Of each file it has the side that changed it, and the pull request's when both did or nothing is in both histories.
   */
  merge(pull: Pull) {
    const [base, head] = [this.refs.get(pull.base.ref)!, pull.head.sha];
    const [ours, theirs] = [this.commits.get(base)!, this.commits.get(head)!];
    const ancestor = [...this.history(base)].find((sha) => this.history(head).has(sha));
    const before = ancestor ? this.commits.get(ancestor)! : ours;
    const merged: Record<string, File> = {};
    for (const path of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      const isTheirs = theirs[path]?.text !== before[path]?.text || theirs[path]?.mode !== before[path]?.mode;
      const file = (isTheirs || !ancestor ? theirs : ours)[path];
      if (file) merged[path] = file;
    }
    const sha = this.nextSha();
    this.commits.set(sha, merged);
    this.parents.set(sha, [base, head]);
    Object.assign(pull, { state: "closed", merged_at: "2026-12-30T00:00:00Z", merge_commit_sha: sha });
    this.refs.set(pull.base.ref, sha);
  }
}

interface Row {
  synced_handout_sha: string;
  synced_repo_sha: string;
  verified_handout_sha: string | null;
  sync_data: RecordedSyncPullRequest;
}

/** Syncs the row's repository to `toSha`, and records nothing. */
async function attempt(gh: FakeGitHub, row: Row, toSha: string) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch;
  try {
    const adminSupabase = { schema: () => ({ rpc: () => Promise.resolve({ data: [], error: null }) }) };
    return await syncRepositoryToHandout({
      repositoryFullName: gh.student,
      templateRepo: gh.handout,
      fromSha: row.synced_handout_sha,
      toSha,
      fromVerifiedHandout: syncStart(row).from_verified_handout,
      recordedPullRequest: row.sync_data,
      syncedRepoSha: row.synced_repo_sha,
      adminSupabase: adminSupabase as never,
      waitBeforeMerge: 0
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/** As update_repository_metadata_with_lease writes them: a new commit without a verified handout clears the old one. */
function recordCommits(row: Row, repoSha: string | null | undefined, verified: string | null | undefined) {
  if (verified) row.verified_handout_sha = verified;
  else if (repoSha && repoSha !== row.synced_repo_sha) row.verified_handout_sha = null;
  row.synced_repo_sha = repoSha ?? row.synced_repo_sha;
}

/** Syncs the row's repository to `toSha` and records the outcome on it, as github-async-worker does. */
async function sync(gh: FakeGitHub, row: Row, toSha: string) {
  const start = syncStart(row);
  const result = await attempt(gh, row, toSha);
  assertEquals(result.success, true, result.error);
  if (result.no_changes) {
    row.synced_handout_sha = toSha;
    recordCommits(row, result.repo_head_sha, result.verified_delivered_handout_sha);
  } else if (!result.blocked_by_student_changes) {
    const { syncData, shas } = syncPullRequestOutcome(result, toSha, row.sync_data, new Date(), start);
    row.sync_data = syncData;
    row.synced_handout_sha = shas.syncedHandoutSha ?? row.synced_handout_sha;
    recordCommits(row, shas.syncedRepoSha, shas.verifiedHandoutSha);
  }
  return result;
}

/** What GitHub's event says about a merged pull request. */
const mergeEvent = (gh: FakeGitHub, pull: Pull) => gh.describePull(pull);

/** What github-repo-webhook would write to the row for the merge of `pull`. */
async function webhookUpdate(gh: FakeGitHub, row: Row, pull: Pull) {
  const octokit: Parameters<typeof confirmSyncMerge>[0] = {
    request: async (_route, { owner, repo, basehead }) => {
      const response = await gh.fetch(`https://api.github.com/repos/${owner}/${repo}/compare/${basehead}`);
      return { data: await response.json() };
    }
  };
  const event = mergeEvent(gh, pull);
  const head = { branch: gh.defaultBranch, sha: gh.refs.get(gh.defaultBranch)! };
  return mergedSyncPullRequestUpdate(
    event,
    { ...row, desired_handout_sha: row.synced_handout_sha, sync_blocked_at: null },
    new Date(),
    await confirmSyncMerge(octokit, event, row.sync_data, head)
  );
}

/** Leaves the sync's pull requests open, for a person to merge. */
function holdPulls(gh: FakeGitHub) {
  const create = gh.pull.bind(gh);
  gh.pull = (from) => create({ ...from, mergeable: false });
}

/** A repository with `student`'s files on main, last synced to `handout` in full. */
async function setup(handout: Files, student: Files = handout) {
  const gh = new FakeGitHub();
  const h1 = await gh.commit(handout);
  const main = await gh.commit(student);
  gh.refs.set("main", main);
  const row: Row = { synced_handout_sha: h1, synced_repo_sha: main, verified_handout_sha: h1, sync_data: {} };
  return { gh, h1, main, row };
}

const syncTest = (name: string, fn: () => Promise<void>) =>
  // The rate limiters keep timers.
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });
const branchFor = (sha: string) => `sync-to-${sha.slice(0, 7)}`;

syncTest("a clean sync from a verified handout verifies the next one", async () => {
  const { gh, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const result = await sync(gh, row, h2);
  assertEquals([result.merged, row.synced_handout_sha, row.verified_handout_sha], [true, h2, h2]);
  assertEquals(gh.commits.get(gh.refs.get("main")!)!["A.txt"].text, "a2\n");
});

for (const [what, base, isRecorded] of [
  ["merged into another branch", "dev", false],
  ["merged into another branch after it was recorded", "dev", true],
  ["merged, that no sync recorded", "main", false]
] as const) {
  syncTest(`a pull request ${what} is no delivery: the sync makes its own`, async () => {
    const { gh, main, row } = await setup({ "A.txt": "a1\n" });
    const h2 = await gh.commit({ "A.txt": "a2\n" });
    const theirs = await gh.commit({ "A.txt": "unrelated\n" });
    const pull = gh.pull({
      head: { ref: branchFor(h2), sha: theirs, repo: { full_name: gh.student } },
      base: { ref: base },
      state: "closed",
      merged_at: "2026-12-29T00:00:00Z",
      merge_commit_sha: theirs
    });
    if (isRecorded) row.sync_data = { pr_number: pull.number, branch_name: branchFor(h2), handout_sha: h2 };
    // Leaves the sync's own pull request open, so that only the one that was there could move the commits.
    const create = gh.pull.bind(gh);
    gh.pull = (from) => create({ ...from, mergeable: false });
    const result = await sync(gh, row, h2);
    assertEquals([result.merged, result.pr_number === pull.number], [false, false]);
    assertEquals(
      [row.synced_handout_sha === h2, row.synced_repo_sha, row.verified_handout_sha === h2],
      [false, main, false]
    );
  });
}

syncTest("a pull request from a fork's branch of the same name is not the sync's", async () => {
  const { gh, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const fork = gh.pull({ head: { ref: branchFor(h2), sha: h2, repo: { full_name: "org/fork" } } });
  assertEquals((await sync(gh, row, h2)).pr_number === fork.number, false);
});

/** An open pull request from the sync's branch, which no sync recorded. Its one commit changes A.txt to `text`. */
async function withOpenPull(
  by: Account,
  commitBy: Account,
  text = "a2\n",
  revision?: string,
  committer: Account = commitBy
) {
  const { gh, main, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const head = await gh.commit({ "A.txt": text });
  const message = `Sync handout updates to ${revision ?? h2.slice(0, 7)}\n\nmore`;
  gh.signed.set(head, { message, by: commitBy, committer });
  gh.refs.set(branchFor(h2), head);
  const open = gh.pull({ head: { ref: branchFor(h2), sha: head, repo: { full_name: gh.student } }, user: by });
  return { gh, main, row, h2, head, open };
}

syncTest("a sync continues the pull request that one before it made but didn't record", async () => {
  const { gh, row, h2, open } = await withOpenPull(APP, APP);
  const result = await sync(gh, row, h2);
  assertEquals([result.pr_number, result.pr_head_sha, row.sync_data.pr_number], [open.number, undefined, open.number]);
  assertEquals(gh.writes, []);
});

syncTest("a recorded pull request is continued, whoever pushed to it last", async () => {
  const { gh, row, h2, open } = await withOpenPull(APP, STUDENT, "solved by hand\n");
  row.sync_data = { pr_number: open.number, branch_name: branchFor(h2), handout_sha: h2 };
  assertEquals((await sync(gh, row, h2)).pr_number, open.number);
});

for (const [what, by, commitBy, text] of [
  ["a student's", STUDENT, STUDENT, "unrelated\n"],
  ["another App's", { login: "github-actions[bot]", type: "Bot" }, STUDENT, "unrelated\n"],
  ["the sync's, with a student's commit at its head,", APP, STUDENT, "unrelated\n"]
] as const) {
  syncTest(`${what} open pull request that no sync recorded is never recorded`, async () => {
    const { gh, main, row, h2, head } = await withOpenPull(by, commitBy, text);
    await assertRejects(() => sync(gh, row, h2), Error, "Refusing to reset");
    assertEquals([row.sync_data, row.synced_repo_sha, gh.refs.get(branchFor(h2))], [{}, main, head]);
  });
}

for (const [what, by, author, committer, revision] of [
  ["another App's pull request with a commit that passes for the sync's", ACTIONS, APP, APP, undefined],
  ["the sync's pull request for another handout", APP, APP, APP, "fffffff"]
] as const) {
  syncTest(`${what} is not adopted: the sync writes the branch again`, async () => {
    const { gh, row, h2, head } = await withOpenPull(by, author, "unrelated\n", revision, committer);
    const result = await sync(gh, row, h2);
    assertEquals([result.pr_head_sha === undefined, result.pr_head_sha === head], [false, false]);
    assertEquals([result.merged, gh.commits.get(gh.refs.get("main")!)!["A.txt"].text], [true, "a2\n"]);
  });
}

for (const [what, author, committer] of [
  ["another App's commit under the sync's subject", ACTIONS, ACTIONS],
  ["another App's commit that names the App as author", APP, ACTIONS],
  ["another App's commit that names the App as committer", ACTIONS, APP]
] as const) {
  syncTest(`the App's pull request with ${what} is neither adopted nor overwritten`, async () => {
    const { gh, main, row, h2, head } = await withOpenPull(APP, author, "unrelated\n", undefined, committer);
    const result = await attempt(gh, row, h2);
    assertEquals([result.success, result.terminal_reason], [false, "sync_branch_not_ours"], result.error);
    assertEquals([gh.refs.get(branchFor(h2)), gh.refs.get("main"), gh.pulls.length], [head, main, 1]);
    assertEquals(gh.writes, ["POST git/refs"], "only the refused attempt to create the branch");
  });
}

syncTest("a branch that can't be shown to be the App's, because its slug is unknown, is not overwritten", async () => {
  const { gh, row, h2, head } = await withOpenPull(APP, APP, "a0\n", "fffffff");
  Deno.env.delete("GITHUB_APP_SLUG");
  try {
    const result = await attempt(gh, row, h2);
    assertEquals([result.success, result.terminal_reason], [false, undefined], "another attempt may be able to tell");
    assertEquals([gh.refs.get(branchFor(h2)), gh.writes], [head, ["POST git/refs"]]);
  } finally {
    Deno.env.set("GITHUB_APP_SLUG", "pawtograder");
  }
});

for (const [when, change] of [
  ["when its pull request is inspected", (gh, toDev) => void (gh.onPullRead = toDev)],
  [
    "while its pull request is merged",
    (gh, toDev) => {
      const merge = gh.merge.bind(gh);
      gh.merge = (pull) => (merge(pull), toDev());
    }
  ]
] as [string, (gh: FakeGitHub, toDev: () => void) => void][]) {
  syncTest(`a sync whose default branch changes ${when} delivers nothing, and the next one delivers`, async () => {
    const { gh, h1, main, row } = await setup({ "A.txt": "a1\n" });
    const h2 = await gh.commit({ "A.txt": "a2\n" });
    const originalMerge = gh.merge;
    change(gh, () => gh.switchToDev(main));
    const result = await attempt(gh, row, h2);
    assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
    assertEquals([result.merged, result.verified_delivered_handout_sha], [undefined, undefined]);
    if (when.includes("inspected")) {
      assertEquals([gh.refs.get("main"), gh.writes.filter((write) => write.startsWith("PUT"))], [main, []]);
    }
    assertEquals([gh.refs.get("dev"), row.verified_handout_sha], [main, h1]);
    gh.onPullRead = undefined;
    gh.merge = originalMerge;
    await sync(gh, row, h2);
    assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h2, h2]);
    assertEquals(gh.commits.get(gh.refs.get("dev")!)!["A.txt"].text, "a2\n");
  });
}

for (const isMerged of [false, true]) {
  const what = isMerged ? "the recorded pull request merged" : "the handout in place";
  syncTest(`${what} in a branch that stops being the default one is no delivery`, async () => {
    const { gh, main, row } = await setup({ "A.txt": "a1\n" }, { "A.txt": "a1\nstudent\n" });
    const h2 = await gh.commit({ "A.txt": "a2\n" });
    if (isMerged) {
      holdPulls(gh);
      await sync(gh, row, h2);
      gh.merge(gh.pulls[0]);
    } else {
      gh.refs.set("main", await gh.commit({ "A.txt": "a2\n" }));
    }
    // After the sync read which branch is the default one.
    gh.onHeadRead = (branch) => void (branch === "main" && gh.switchToDev(main));
    const result = await attempt(gh, row, h2);
    assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
    assertEquals([result.no_changes, result.verified_delivered_handout_sha], [undefined, undefined]);
  });
}

syncTest("a default branch that changes while the whole handout is compared has no delivery", async () => {
  const { gh, main, row } = await setup({ "A.txt": "a1\n", "B.txt": "b\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b\n" });
  // Unverified, so only the comparison of the whole trees can verify the merge.
  row.verified_handout_sha = null;
  let isMerged = false;
  const merge = gh.merge.bind(gh);
  gh.merge = (pull) => {
    merge(pull);
    isMerged = true;
  };
  gh.onTreeRead = (repo) => void (isMerged && repo === gh.student && gh.switchToDev(main));
  const result = await attempt(gh, row, h2);
  assertEquals([isMerged, gh.defaultBranch], [true, "dev"]);
  assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
  assertEquals([result.merged, result.verified_delivered_handout_sha], [undefined, undefined]);
});

syncTest("files left to the student in a branch that stops being the default one are no delivery", async () => {
  const { gh, main, row } = await setup({ "A.txt": "a1\n", "B.bin": "b1\n" }, { "A.txt": "a1\n", "B.bin": "mine\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n", "B.bin": "b2\n" });
  gh.onNothingToMerge = () => void gh.refs.set("main", gh.refs.get(branchFor(h2))!);
  // The last write, after main was found to have the commit.
  gh.onSwap = () => gh.switchToDev(main);
  const result = await attempt(gh, row, h2);
  assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
});

/** A verified repository and a new handout commit without a change, on a main that has moved on since the last sync. */
async function setUpEmptyDiff() {
  const { gh, h1, main, row } = await setup({ "A.txt": "a1\n" }, { "A.txt": "a1\nstudent\n" });
  const h2 = await gh.commit({ "A.txt": "a1\n" });
  gh.refs.set("main", await gh.commit({ "A.txt": "mine\n" }, main));
  return { gh, h1, h2, main, row };
}

syncTest("a handout without changes is verified where the last sync's commit is in the default branch", async () => {
  const { gh, h2, main, row } = await setUpEmptyDiff();
  const result = await sync(gh, row, h2);
  const head = gh.refs.get("main")!;
  assertEquals([result.no_changes, result.repo_head_sha, head === main], [true, head, false]);
  // The commit that was looked at goes with the claim.
  assertEquals([row.verified_handout_sha, row.synced_repo_sha, gh.writes], [h2, head, []]);
});

syncTest("a handout without changes is not verified in another default branch, unless that has all of it", async () => {
  for (const [file, isWhole] of [
    ["old\n", false],
    ["a1\n", true]
  ] as const) {
    const { gh, h1, h2, row } = await setUpEmptyDiff();
    gh.switchToDev(await gh.commit({ "A.txt": file }));
    const result = await sync(gh, row, h2);
    assertEquals([result.no_changes, result.verified_delivered_handout_sha], [true, isWhole ? h2 : undefined]);
    assertEquals(row.verified_handout_sha, isWhole ? h2 : h1);
  }
});

syncTest("a handout verified in another default branch isn't taken to be in the earlier one again", async () => {
  const whole = { "A.txt": "a\n", "B.txt": "b\n" };
  // main never had B.txt, so H1 isn't verified there.
  const { gh, h1, main, row } = await setup(whole, { "A.txt": "a\n" });
  row.verified_handout_sha = null;
  const [h2, h3] = [await gh.commit(whole, h1), await gh.commit(whole, h1)];
  const dev = await gh.commit(whole);
  gh.switchToDev(dev);
  const onDev = await sync(gh, row, h2);
  assertEquals([onDev.no_changes, onDev.verified_delivered_handout_sha, onDev.repo_head_sha], [true, h2, dev]);
  assertEquals([row.verified_handout_sha, row.synced_repo_sha], [h2, dev]);

  gh.defaultBranch = "main";
  const onMain = await sync(gh, row, h3);
  assertEquals([onMain.no_changes, onMain.verified_delivered_handout_sha], [true, undefined]);
  // Nor is main's commit recorded with a handout that it doesn't have.
  assertEquals([onMain.repo_head_sha, gh.refs.get("main")], [undefined, main]);
  assertEquals([row.synced_handout_sha, row.verified_handout_sha, row.synced_repo_sha], [h3, h2, dev]);
});

syncTest("a handout without changes is no delivery when the default branch changes during the check", async () => {
  const { gh, h2, row } = await setUpEmptyDiff();
  const dev = await gh.commit({ "A.txt": "old\n" });
  gh.onHeadRead = (branch) => void (branch === "main" && gh.switchToDev(dev));
  const result = await attempt(gh, row, h2);
  assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
  assertEquals([result.no_changes, result.verified_delivered_handout_sha], [undefined, undefined]);
});

syncTest("a changed file in place in another default branch doesn't verify the files that didn't change", async () => {
  const { gh, h1, row } = await setup({ "A.txt": "a1\n", "B.txt": "b\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b\n" });
  gh.switchToDev(await gh.commit({ "A.txt": "a2\n" }));
  const result = await sync(gh, row, h2);
  assertEquals([result.no_changes, row.synced_handout_sha, row.verified_handout_sha], [true, h2, null]);
});

/**
 * A verified repository whose default branch was then switched to `dev`, which deleted B.txt. The update changes A.txt
 * only. The sync's commit is built on main's, so merging it puts that in dev's history, but B.txt stays deleted.
 */
async function setUpDevWithoutB() {
  const root = { "A.txt": "a1\n", "B.txt": "b\n" };
  const { gh, h1, main, row } = await setup(root);
  const base = await gh.commit(root);
  gh.parents.set(main, [base]);
  const h2 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b\n" });
  const dev = await gh.commit({ "A.txt": "a1\n" }, base);
  gh.switchToDev(dev);
  /** Asserts that dev has the merge of the sync's commit, with A.txt and without B.txt. */
  const assertMerged = () => {
    const merge = gh.refs.get("dev")!;
    assertEquals(gh.parents.get(merge), [dev, gh.pulls[0].head.sha]);
    assertEquals([gh.compare(merge, main), Object.keys(gh.commits.get(merge)!)], ["behind", ["A.txt"]]);
  };
  return { gh, h1, h2, main, row, assertMerged };
}

syncTest("a merge that brings the last sync's commit along doesn't verify a branch without its files", async () => {
  const { gh, h1, h2, row, assertMerged } = await setUpDevWithoutB();
  const result = await sync(gh, row, h2);
  assertMerged();
  assertEquals([result.merged, result.verifiable_delivery], [true, undefined]);
  assertEquals([result.verified_delivered_handout_sha, row.verified_handout_sha], [undefined, null]);
  assertEquals([row.synced_handout_sha, row.synced_repo_sha], [h2, gh.refs.get("dev")]);
});

syncTest("nor does it when a person merges the pull request", async () => {
  const { gh, h2, row, assertMerged } = await setUpDevWithoutB();
  holdPulls(gh);
  assertEquals((await sync(gh, row, h2)).merged, false);
  assertEquals([row.sync_data.base_branch, row.sync_data.verifiable_delivery], ["dev", false]);
  gh.merge(gh.pulls[0]);
  assertMerged();
  const update = (await webhookUpdate(gh, row, gh.pulls[0]))!;
  assertEquals([update.deliveredSha, "p_verified_handout_sha" in update.args], [null, false]);
  assertEquals(update.args.p_synced_handout_sha, h2);
});

for (const isRecorded of [false, true]) {
  const what = isRecorded ? "recorded" : "not recorded";
  syncTest(`nor does it when a sync finds the merge, whose pull request was ${what}`, async () => {
    const { gh, h1, h2, row, assertMerged } = await setUpDevWithoutB();
    if (isRecorded) {
      holdPulls(gh);
      await sync(gh, row, h2);
      gh.merge(gh.pulls[0]);
    } else {
      // Merges, and then dies before it records anything.
      assertEquals((await attempt(gh, row, h2)).merged, true);
    }
    assertMerged();
    const retry = await sync(gh, row, h2);
    assertEquals([retry.merged ?? false, retry.no_changes ?? false], [isRecorded, !isRecorded]);
    assertEquals([retry.verified_delivered_handout_sha, row.verified_handout_sha], [undefined, null]);
    assertEquals([row.synced_handout_sha, row.synced_repo_sha], [h2, gh.refs.get("dev")]);
  });
}

syncTest("a sync that finds its merge in the branch that had the last sync's commit before verifies it", async () => {
  const { gh, main, row } = await setup({ "A.txt": "a1\n", "B.txt": "b\n" }, { "A.txt": "a1\n", "B.txt": "mine\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b\n" });
  assertEquals((await attempt(gh, row, h2)).merged, true);
  assertEquals(gh.parents.get(gh.refs.get("main")!)![0], main);
  // B.txt is the student's, so only the history can tell.
  assertEquals((await sync(gh, row, h2)).verified_delivered_handout_sha, h2);
});

for (const isMergedBySync of [true, false]) {
  const how = isMergedBySync ? "by a sync that died before it recorded it" : "by a person, and its event is late";
  syncTest(`an earlier handout merged ${how} doesn't make the next one verified`, async () => {
    const { gh, h1, h2, main, row, assertMerged } = await setUpDevWithoutB();
    const create = gh.pull;
    if (isMergedBySync) assertEquals((await attempt(gh, row, h2)).merged, true);
    else {
      holdPulls(gh);
      await sync(gh, row, h2);
      gh.merge(gh.pulls[0]);
      gh.pull = create;
    }
    assertMerged();
    const second = gh.refs.get("dev")!;
    assertEquals([row.synced_handout_sha, row.synced_repo_sha, gh.compare(main, second)], [h1, main, "ahead"]);

    const h3 = await gh.commit({ "A.txt": "a3\n", "B.txt": "b\n" });
    const third = await sync(gh, row, h3);
    assertEquals(
      [third.merged, third.verified_delivered_handout_sha, third.verifiable_delivery],
      [true, undefined, undefined]
    );
    const merge = gh.refs.get("dev")!;
    assertEquals(gh.parents.get(merge), [second, gh.pulls[0].head.sha]);
    assertEquals(gh.commits.get(merge), { "A.txt": { text: "a3\n", mode: "100644" } });
    assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h3, null]);
  });
}

for (const how of ["the sync merges it", "its event arrives", "a sync finds it merged"] as const) {
  syncTest(`a pull request into a branch whose history was replaced since verifies nothing when ${how}`, async () => {
    // The student's line keeps the changed file from looking like the handout's.
    const files = { "A.txt": "a1\nstudent\n", "B.txt": "b\n" };
    const { gh, h1, main, row } = await setup({ "A.txt": "a1\n", "B.txt": "b\n" }, files);
    const base = await gh.commit(files);
    gh.parents.set(main, [base]);
    const h2 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b\n" });
    const replaced = await gh.commit({ "A.txt": files["A.txt"] }, base);
    const replace = () => void gh.refs.set("main", replaced);

    let verified: string | null | undefined;
    if (how === "the sync merges it") {
      gh.onMerge = replace;
      const result = await sync(gh, row, h2);
      assertEquals([result.merged, result.base_branch, result.verifiable_delivery], [true, "main", undefined]);
      verified = result.verified_delivered_handout_sha;
    } else {
      holdPulls(gh);
      await sync(gh, row, h2);
      const { base_branch, verifiable_delivery, from_repo_sha } = row.sync_data;
      assertEquals([base_branch, verifiable_delivery, from_repo_sha], ["main", true, main]);
      replace();
      gh.merge(gh.pulls[0]);
      assertEquals(gh.pulls[0].head.sha, row.sync_data.pr_head_sha);
      if (how === "its event arrives") {
        const { args, deliveredSha } = (await webhookUpdate(gh, row, gh.pulls[0]))!;
        assertEquals([args.p_synced_handout_sha, args.p_synced_repo_sha], [h2, gh.refs.get("main")]);
        assertEquals("p_verified_handout_sha" in args, false);
        verified = deliveredSha ?? undefined;
        recordCommits(row, args.p_synced_repo_sha, deliveredSha);
      } else {
        const result = await sync(gh, row, h2);
        assertEquals([result.merged, row.synced_handout_sha], [true, h2]);
        verified = result.verified_delivered_handout_sha;
      }
    }
    const merge = gh.refs.get("main")!;
    assertEquals([gh.parents.get(merge)![0], gh.compare(main, merge)], [replaced, "ahead"]);
    assertEquals(gh.commits.get(merge)!["B.txt"], undefined);
    assertEquals([verified, row.verified_handout_sha], [undefined, null]);
  });
}

syncTest("a branch that got the sync's commit by a merge into a replaced history isn't verified", async () => {
  const { gh, h1, main, row } = await setup({ "A.txt": "a1\n", "B.txt": "b\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b\n" });
  gh.onNothingToMerge = async () => {
    const replaced = await gh.commit({ "A.txt": "a1\n" });
    gh.refs.set("main", await gh.commit({ "A.txt": "a2\n" }, replaced, gh.refs.get(branchFor(h2))!));
  };
  const result = await sync(gh, row, h2);
  assertEquals([result.no_changes, gh.compare(main, gh.refs.get("main")!)], [true, "ahead"]);
  assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h2, null]);
});

syncTest(
  "a pull request pointed at another branch just before the merge is no delivery, and is made again",
  async () => {
    const { gh, h1, main, row } = await setup({ "A.txt": "a1\n" });
    const h2 = await gh.commit({ "A.txt": "a2\n" });
    gh.refs.set("dev", main);
    gh.onMerge = (pull) => void (pull.base.ref = "dev");
    const result = await attempt(gh, row, h2);
    assertEquals([gh.refs.get("dev"), gh.refs.get("main")], [gh.pulls[0].merge_commit_sha, main]);
    assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
    assertEquals(
      [result.merged, result.merge_sha, result.verified_delivered_handout_sha],
      [undefined, undefined, undefined]
    );
    assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h1, h1]);

    gh.onMerge = undefined;
    assertEquals((await sync(gh, row, h2)).merged, true);
    assertEquals([row.synced_repo_sha, row.verified_handout_sha], [gh.refs.get("main"), h2]);
    assertEquals(gh.commits.get(gh.refs.get("main")!)!["A.txt"].text, "a2\n");
  }
);

for (const isInPlace of [false, true]) {
  const files = isInPlace ? ", even with the handout's files put there since" : "";
  syncTest(
    `the recorded merge is no delivery once main was reset to before it${files}: the sync delivers`,
    async () => {
      const { gh, h1, main, row } = await setup({ "A.txt": "a1\n" });
      const h2 = await gh.commit({ "A.txt": "a2\n" });
      const create = gh.pull;
      holdPulls(gh);
      await sync(gh, row, h2);
      const [pull] = gh.pulls;
      gh.merge(pull);
      const discarded = pull.merge_commit_sha!;
      gh.refs.set("main", isInPlace ? await gh.commit({ "A.txt": "a2\n" }, main) : main);
      const head = gh.refs.get("main")!;

      // The event is late. It moves neither synced commit and verifies nothing.
      assertEquals(await webhookUpdate(gh, row, pull), null);
      assertEquals([row.synced_handout_sha, row.synced_repo_sha, row.verified_handout_sha], [h1, main, h1]);

      gh.pull = create;
      const result = await sync(gh, row, h2);
      assertEquals([result.merge_sha === discarded, result.pr_number === pull.number], [false, false]);
      assertEquals([result.merged, result.no_changes], isInPlace ? [undefined, true] : [true, undefined]);
      if (isInPlace) assertEquals(result.repo_head_sha, head);
      else assertEquals(gh.parents.get(gh.refs.get("main")!)![0], main);
      assertEquals(gh.commits.get(gh.refs.get("main")!)!["A.txt"].text, "a2\n");
      assertEquals(
        [row.synced_handout_sha, row.synced_repo_sha, row.verified_handout_sha],
        [h2, gh.refs.get("main"), h2]
      );
    }
  );
}

/** Runs `move` right after the sync's first read of main's head. */
function afterFirstHeadRead(gh: FakeGitHub, move: () => void) {
  gh.onHeadRead = (branch) => {
    if (branch !== "main") return;
    gh.onHeadRead = undefined;
    move();
  };
}

/** `result` says that the default branch moved, for the reason `why`, and nothing about a delivery. */
function assertMoved(result: Awaited<ReturnType<typeof attempt>>, why: RegExp) {
  assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
  assertMatch(result.error!, why);
  assertEquals(
    [result.no_changes, result.merged, result.repo_head_sha, result.verified_delivered_handout_sha],
    [undefined, undefined, undefined, undefined]
  );
}

syncTest("main reset away from the recorded merge between the two reads of its head is no delivery", async () => {
  const { gh, main, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const create = gh.pull;
  holdPulls(gh);
  await sync(gh, row, h2);
  gh.merge(gh.pulls[0]);
  assertEquals(gh.refs.get("main"), gh.pulls[0].merge_commit_sha);
  afterFirstHeadRead(gh, () => gh.refs.set("main", main));
  assertMoved(await attempt(gh, row, h2), /The merge of sync PR #\d+ is no longer in main/);

  gh.pull = create;
  assertEquals((await sync(gh, row, h2)).merged, true);
  assertEquals([row.synced_repo_sha, row.verified_handout_sha], [gh.refs.get("main"), h2]);
  assertEquals(gh.commits.get(gh.refs.get("main")!)!["A.txt"].text, "a2\n");
});

for (const [what, before, mine, after] of [
  ["an update already in main", { "A.txt": "a1\n" }, { "A.txt": "a1\n" }, { "A.txt": "a2\n" }],
  ["blocked paths already in main", { "B.bin": "b1\n" }, { "B.bin": "mine\n" }, { "B.bin": "b2\n" }],
  ["a handout without changes", { "A.txt": "a1\n" }, { "A.txt": "a1\n" }, { "A.txt": "a1\n" }]
] as [string, Files, Files, Files][]) {
  syncTest(`${what}: no delivery when main is reset away from the inspected head`, async () => {
    const { gh, main, row } = await setup(before, mine);
    const h2 = await gh.commit(after);
    const inspected = await gh.commit(after, main);
    gh.refs.set("main", inspected);
    afterFirstHeadRead(gh, () => gh.refs.set("main", main));
    assertMoved(await attempt(gh, row, h2), /The sync found the update in .* which is no longer in main/);

    // A commit on top of the inspected one takes nothing away.
    gh.refs.set("main", inspected);
    const later = await gh.commit({ ...after, "later.txt": "x\n" }, inspected);
    afterFirstHeadRead(gh, () => gh.refs.set("main", later));
    const result = await sync(gh, row, h2);
    assertEquals([result.no_changes, result.repo_head_sha, gh.refs.get("main")], [true, inspected, later]);
    assertEquals([row.synced_repo_sha, row.verified_handout_sha], [inspected, h2]);
  });
}

/** Runs `move` once, at the first comparison of commits after the sync read main's head for the second time. */
function duringMergeVerification(gh: FakeGitHub, move: () => void) {
  const originalFetch = gh.fetch;
  let reads = 0;
  gh.onHeadRead = (branch) => void (branch === "main" && reads++);
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (reads >= 2 && request.url.includes("/compare/")) {
      Object.assign(gh, { fetch: originalFetch, onHeadRead: undefined });
      reads = 0;
      move();
    }
    return await originalFetch(request);
  };
  Object.assign(gh, { fetch });
}

syncTest("main reset away from the recorded merge after that was confirmed is no delivery", async () => {
  // The student's line keeps the changed file from looking like the handout's.
  const { gh, main, row } = await setup({ "A.txt": "a1\n" }, { "A.txt": "a1\nstudent\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const create = gh.pull;
  holdPulls(gh);
  await sync(gh, row, h2);
  gh.merge(gh.pulls[0]);
  const merge = gh.pulls[0].merge_commit_sha!;
  assertEquals(gh.refs.get("main"), merge);

  duringMergeVerification(gh, () => gh.refs.set("main", main));
  assertMoved(await attempt(gh, row, h2), /The sync found the update in .* which is no longer in main/);
  assertEquals(gh.refs.get("main"), main);

  // A commit on top of the merge takes nothing away.
  gh.refs.set("main", merge);
  const later = await gh.commit({ "A.txt": "a2\nstudent\n", "later.txt": "x\n" }, merge);
  duringMergeVerification(gh, () => gh.refs.set("main", later));
  const found = await attempt(gh, row, h2);
  assertEquals([found.merged, found.merge_sha, gh.refs.get("main")], [true, merge, later], found.error);
  assertEquals(found.verified_delivered_handout_sha, h2);

  // After the reset, the next attempt makes a merge of its own.
  gh.refs.set("main", main);
  gh.pull = create;
  const retry = await sync(gh, row, h2);
  assertEquals([retry.merged, retry.merge_sha === merge], [true, false]);
  assertEquals([row.synced_repo_sha, row.verified_handout_sha], [gh.refs.get("main"), h2]);
});

syncTest("a merge found while the pull request is made is no delivery once main was reset to before it", async () => {
  const { gh, main, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const originalFetch = gh.fetch;
  // Another job's pull request for the very commit, merged and then reset away, when GitHub refuses this one.
  Object.assign(gh, {
    fetch: (async (input, init) => {
      const request = new Request(input, init);
      if (request.method !== "POST" || !request.url.endsWith("/pulls")) return await originalFetch(request);
      const sha = gh.refs.get(branchFor(h2))!;
      gh.merge(gh.pull({ head: { ref: branchFor(h2), sha, repo: { full_name: gh.student } }, user: APP }));
      gh.refs.set("main", main);
      return Response.json({ message: "A pull request already exists for this branch" }, { status: 422 });
    }) as typeof fetch
  });
  const result = await attempt(gh, row, h2);
  assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
  assertEquals([result.merged, result.verified_delivered_handout_sha], [undefined, undefined]);
});

syncTest("a merge that kept none of the sync's files (-s ours) is no delivery, and is tried again", async () => {
  const { gh, h1, main, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  let commit = "";
  gh.onNothingToMerge = async () => {
    commit = gh.refs.get(branchFor(h2))!;
    gh.refs.set("main", await gh.commit({ "A.txt": "a1\n" }, main, commit));
  };
  const result = await attempt(gh, row, h2);
  const head = gh.refs.get("main")!;
  assertEquals([gh.parents.get(head), gh.compare(head, commit)], [[main, commit], "behind"]);
  assertEquals([result.success, result.redeliver_kind], [false, "branch_moved_before_pr"], result.error);
  assertEquals([result.no_changes, result.verified_delivered_handout_sha], [undefined, undefined]);
  assertEquals([row.synced_handout_sha, row.synced_repo_sha, row.verified_handout_sha], [h1, main, h1]);
  assertEquals(gh.refs.get(branchFor(h2)), commit, "the branch is kept");
});

syncTest("a merge that kept the sync's files is a delivery, when there is nothing left to merge", async () => {
  const { gh, main, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  gh.onNothingToMerge = async () =>
    void gh.refs.set("main", await gh.commit({ "A.txt": "a2\n" }, main, gh.refs.get(branchFor(h2))!));
  const result = await sync(gh, row, h2);
  assertEquals([result.no_changes, result.repo_head_sha], [true, gh.refs.get("main")]);
  assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h2, h2]);
});

syncTest("a merge that a student's commit follows at once is still a delivery", async () => {
  const { gh, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const later = await gh.commit({ "A.txt": "a2\n", "mine.txt": "x\n" });
  const merge = gh.merge.bind(gh);
  gh.merge = (pull) => {
    merge(pull);
    gh.parents.set(later, [pull.merge_commit_sha!]);
    gh.refs.set("main", later);
  };
  assertEquals((await sync(gh, row, h2)).merged, true);
  assertEquals([row.synced_repo_sha, row.verified_handout_sha], [gh.pulls[0].merge_commit_sha, h2]);
});

for (const how of ["its event arrives", "a sync finds it", "a sync finds it, with the files in place"] as const) {
  syncTest(`a pull request that was pointed at a new default branch verifies nothing when ${how}`, async () => {
    // A student's line keeps the changed file from looking like the handout's.
    const line = how === "a sync finds it" ? "student\n" : "";
    const files = { "A.txt": `a1\n${line}`, "B.txt": "b\n" };
    const { gh, h1, main, row } = await setup({ "A.txt": "a1\n", "B.txt": "b\n" }, files);
    const base = await gh.commit(files);
    gh.parents.set(main, [base]);
    const h2 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b\n" });
    holdPulls(gh);
    await sync(gh, row, h2);
    const [pull] = gh.pulls;
    assertEquals([row.sync_data.base_branch, row.sync_data.verifiable_delivery], ["main", true]);

    gh.switchToDev(await gh.commit({ "A.txt": files["A.txt"] }, base));
    pull.base.ref = "dev";
    // A sync that finds it open there doesn't judge it again.
    await sync(gh, row, h2);
    assertEquals([row.sync_data.pr_number, row.sync_data.base_branch], [pull.number, "main"]);
    gh.merge(pull);
    assertEquals(
      [pull.head.sha, gh.commits.get(gh.refs.get("dev")!)!["B.txt"]],
      [row.sync_data.pr_head_sha, undefined]
    );

    assertEquals(deliveredHandoutSha(mergeEvent(gh, pull), row.sync_data, { baseAncestryConfirmed: true }), null);
    if (how === "its event arrives") {
      const update = (await webhookUpdate(gh, row, pull))!;
      assertEquals([update.deliveredSha, "p_verified_handout_sha" in update.args], [null, false]);
      // The merge itself is still recorded.
      assertEquals([update.args.p_synced_handout_sha, update.args.p_synced_repo_sha], [h2, pull.merge_commit_sha]);
    } else {
      const result = await sync(gh, row, h2);
      assertEquals([result.merged, result.verified_delivered_handout_sha], [true, undefined]);
      assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h2, null]);
    }
  });
}

/** 300 files with `text`, and more. */
const manyFiles = (text: string, more: Files): Files => ({
  ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${String(i).padStart(3, "0")}.txt`, text])),
  ...more
});

syncTest("a change past the 300 files that a comparison lists is delivered", async () => {
  const { gh, row } = await setup(manyFiles("1\n", { "z.sh": "echo\n" }));
  // Removals, because each other change is a write, which GitHub's rate limit spaces out.
  const h2 = await gh.commit({ "z.sh": { text: "echo\n", mode: "100755" } });
  // The first 300 are gone from main already, so all that the comparison lists looks delivered.
  gh.refs.set("main", await gh.commit({ "z.sh": "echo\n" }));
  const result = await sync(gh, row, h2);
  assertEquals([result.no_changes, result.merged], [undefined, true]);
  assertEquals(gh.commits.get(gh.refs.get("main")!), { "z.sh": { text: "echo\n", mode: "100755" } });
  assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h2, h2]);
});

syncTest("the files past a comparison's limit are listed with their mode, size and removals", async () => {
  const gh = new FakeGitHub();
  const h1 = await gh.commit(manyFiles("1\n", { "z.sh": "echo\n", "zz-old.txt": "old\n" }));
  const h2 = await gh.commit(manyFiles("2\n", { "z.sh": { text: "echo\n", mode: "100755" } }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch;
  try {
    const files = await getChangedFiles(gh.handout, h1, h2);
    assertEquals([files.length, files.filter((file) => file.patch).length], [302, 300], "the listed ones keep patches");
    const { status, mode, size } = files.find((file) => file.path === "z.sh")!;
    assertEquals([status, mode, size], ["added", "100755", 5]);
    assertEquals(files.at(-1), { path: "zz-old.txt", status: "removed" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const [which, unlisted] of [
  ["both handouts'", "z.sh"],
  ["the earlier handout's", "zz-old.txt"],
  ["the new handout's", "zz-new.txt"]
]) {
  syncTest(`with ${which} listing cut short too, a comparison at its limit shows no delivery`, async () => {
    const { gh, h1, row } = await setup(manyFiles("1\n", { "z.sh": "echo\n", "zz-old.txt": "old\n" }));
    const more = { "z.sh": { text: "echo\n", mode: "100755" }, "zz-new.txt": "new\n" };
    const h2 = await gh.commit(manyFiles("2\n", more));
    gh.refs.set("main", await gh.commit(manyFiles("2\n", { "z.sh": "echo\n" })));
    gh.unlisted.add(`${gh.handout} ${unlisted}`);
    const result = await attempt(gh, row, h2);
    assertEquals([result.success, result.terminal_reason], [false, "handout_listing_truncated"], result.error);
    assertEquals([result.no_changes, result.verified_delivered_handout_sha], [undefined, undefined]);
    assertEquals([row.verified_handout_sha, gh.writes], [h1, []]);
  });
}

syncTest("an open pull request is not continued while another one is recorded", async () => {
  const { gh, row, h2, head } = await withOpenPull(APP, APP);
  row.sync_data = { pr_number: 9, branch_name: "sync-to-fffffff" };
  const result = await sync(gh, row, h2);
  assertEquals([result.pr_head_sha === undefined, result.pr_head_sha === head], [false, false]);
});

syncTest("the default branch is where a sync looks and delivers, whatever its name", async () => {
  const { gh, h1, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  gh.defaultBranch = "dev";
  gh.refs.set("dev", row.synced_repo_sha);
  // The recorded pull request was pointed at main and merged there.
  const pull = gh.pull({ head: { ref: branchFor(h2), sha: h2, repo: { full_name: gh.student } }, user: APP });
  gh.merge(pull);
  row.sync_data = { pr_number: pull.number, branch_name: branchFor(h2), handout_sha: h2, pr_head_sha: h2 };
  const create = gh.pull.bind(gh);
  gh.pull = (from) => create({ ...from, mergeable: false });
  const first = await sync(gh, row, h2);
  assertEquals([first.merged, first.pr_number === pull.number, gh.pulls[0].base.ref], [false, false, "dev"]);
  assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h1, h1]);
  // Merged into dev, it is delivered.
  gh.pull = create;
  gh.merge(gh.pulls[0]);
  await sync(gh, row, h2);
  assertEquals([row.synced_handout_sha, row.verified_handout_sha, row.synced_repo_sha], [h2, h2, gh.refs.get("dev")]);
});

for (const [what, student, isListed, text] of [
  ["that the handout's listing leaves out", "echo\n", false, "echo 2\n"],
  ["of a file that the student edited", "echo\nstudent\n", true, "echo 2\nstudent\n"]
] as const) {
  const setUp = async () => {
    const { gh, h1, row } = await setup({ "run.sh": "echo\n" }, { "run.sh": student });
    const h2 = await gh.commit({ "run.sh": { text: "echo 2\n", mode: "100755" } });
    if (!isListed) gh.unlisted.add(`${gh.handout} run.sh`);
    return { gh, h1, h2, row };
  };

  syncTest(`a change of the mode ${what} doesn't count as delivered when the sync merges it`, async () => {
    const { gh, h1, h2, row } = await setUp();
    const result = await sync(gh, row, h2);
    assertEquals([result.merged, gh.commits.get(gh.refs.get("main")!)!["run.sh"]], [true, { text, mode: "100644" }]);
    assertEquals([result.verified_delivered_handout_sha, row.verified_handout_sha], [undefined, null]);
    // Nor for the event about that merge, before or after the sync recorded it.
    assertEquals(
      deliveredHandoutSha(mergeEvent(gh, gh.pulls[0]), row.sync_data, { baseAncestryConfirmed: true }),
      null
    );
    assertEquals(await webhookUpdate(gh, row, gh.pulls[0]), null);
    const open = { ...row, sync_data: { ...row.sync_data, pr_state: "open" } };
    assertEquals((await webhookUpdate(gh, open, gh.pulls[0]))!.deliveredSha, null);
  });

  syncTest(`a change of the mode ${what} doesn't count as delivered when a person merges it`, async () => {
    const { gh, h2, row } = await setUp();
    holdPulls(gh);
    assertEquals((await sync(gh, row, h2)).merged, false);
    gh.merge(gh.pulls[0]);
    const update = (await webhookUpdate(gh, row, gh.pulls[0]))!;
    assertEquals([update.args.p_synced_handout_sha, update.deliveredSha], [h2, null]);
    assertEquals("p_verified_handout_sha" in update.args, false);
  });
}

syncTest("a mode that only the student changed doesn't stand in the way", async () => {
  const { gh, row } = await setup({ "run.sh": "echo\n" }, { "run.sh": { text: "echo\n", mode: "100755" } });
  const h2 = await gh.commit({ "run.sh": "echo 2\n" });
  assertEquals([(await sync(gh, row, h2)).merged, row.verified_handout_sha], [true, h2]);
  assertEquals(gh.commits.get(gh.refs.get("main")!)!["run.sh"].mode, "100755");
});

syncTest("a clean pull request that a person merges verifies the handout", async () => {
  const { gh, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  holdPulls(gh);
  await sync(gh, row, h2);
  gh.merge(gh.pulls[0]);
  assertEquals((await webhookUpdate(gh, row, gh.pulls[0]))!.deliveredSha, h2);
});

for (const isPushedTo of [false, true]) {
  const what = isPushedTo ? "changed before its merge verifies nothing" : "merged as written verifies the handout";
  syncTest(`a pull request ${what} when a sync finds the merge before its event`, async () => {
    const { gh, h1, row } = await setup({ "A.txt": "a1\n" }, { "A.txt": "a1\nstudent\n" });
    const h2 = await gh.commit({ "A.txt": "a2\n" });
    holdPulls(gh);
    await sync(gh, row, h2);
    assertEquals([row.sync_data.verifiable_delivery, row.verified_handout_sha], [true, h1]);
    const [pull] = gh.pulls;
    if (isPushedTo) pull.head.sha = await gh.commit({ "A.txt": "mine\nstudent\n" });
    gh.merge(pull);
    // The student's line is still there, so the file isn't the handout's.
    const result = await sync(gh, row, h2);
    assertEquals([result.pr_number, result.merged, result.repo_head_sha], [pull.number, true, undefined]);
    const verified = isPushedTo ? null : h2;
    const recorded = [row.synced_handout_sha, row.synced_repo_sha, row.verified_handout_sha];
    assertEquals(recorded, [h2, pull.merge_commit_sha, verified]);
    assertEquals(await webhookUpdate(gh, row, pull), null, "the event has nothing left to record");
  });
}

syncTest("a late event for a merge doesn't undo the head that a sync inspected since", async () => {
  const { gh, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  holdPulls(gh);
  await sync(gh, row, h2);
  // Somebody changes the branch, merges it, and puts the file right afterwards.
  gh.refs.set(branchFor(h2), await gh.commit({ "A.txt": "wrong\n" }));
  const [pull] = gh.pulls;
  pull.head.sha = gh.refs.get(branchFor(h2))!;
  gh.merge(pull);
  const corrected = await gh.commit({ "A.txt": "a2\n" }, pull.merge_commit_sha!);
  gh.refs.set("main", corrected);
  await sync(gh, row, h2);
  const reconciled = [row.synced_handout_sha, row.synced_repo_sha, row.verified_handout_sha];
  assertEquals(reconciled, [h2, corrected, h2]);
  assertEquals(await webhookUpdate(gh, row, pull), null);
});

for (const side of ["student", "handout"] as const) {
  syncTest(`a blocked file whose mode the ${side}'s listing leaves out stays blocked`, async () => {
    const { gh, h1, row } = await setup({ "run.sh": "echo\n" }, { "run.sh": "mine\n" });
    const h2 = await gh.commit({ "run.sh": { text: "echo 2\n", mode: "100755" } });
    // The student brought the content in line since, but not the mode.
    gh.refs.set("main", await gh.commit({ "run.sh": "echo 2\n" }));
    gh.unlisted.add(`${gh[side]} run.sh`);
    const result = await sync(gh, row, h2);
    assertEquals([result.no_changes, result.blocked_by_student_changes], [undefined, true]);
    assertEquals([result.unresolved_paths, row.verified_handout_sha], [["run.sh"], h1]);
  });
}

syncTest("a file that only contains the handout's text is not in sync", async () => {
  const { gh, h1, row } = await setup({ "A.txt": "old\n" });
  const h2 = await gh.commit({ "A.txt": "true\n" });
  gh.refs.set("main", await gh.commit({ "A.txt": "nottrue\n" }));
  const create = gh.pull.bind(gh);
  gh.pull = (from) => create({ ...from, mergeable: false });
  const result = await sync(gh, row, h2);
  assertEquals([result.no_changes ?? false, result.verified_delivered_handout_sha], [false, undefined]);
  assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h1, h1]);
});

syncTest("files put right after the recorded merge are recorded with the head that has them", async () => {
  const { gh, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const merged = await gh.commit({ "A.txt": "other\n" });
  const pull = gh.pull({ head: { ref: branchFor(h2), sha: merged, repo: { full_name: gh.student } }, user: APP });
  gh.merge(pull);
  const fixed = await gh.commit({ "A.txt": "a2\n" }, pull.merge_commit_sha!);
  gh.refs.set("main", fixed);
  row.sync_data = { pr_number: pull.number, branch_name: branchFor(h2), handout_sha: h2 };
  const result = await sync(gh, row, h2);
  assertEquals([result.repo_head_sha, result.merge_sha], [fixed, pull.merge_commit_sha]);
  assertEquals([row.synced_repo_sha, row.synced_handout_sha, row.verified_handout_sha], [fixed, h2, h2]);
});

for (const [what, recorded, isDeleted] of [
  ["that no sync recorded", undefined, false],
  ["that the student pushed to since", "elsewhere", false],
  ["still at the recorded commit", "head", true]
] as const) {
  syncTest(`with the handout in place, a branch ${what} is ${isDeleted ? "deleted" : "kept"}`, async () => {
    const { gh, main, row } = await setup({ "A.txt": "a1\n" });
    const h2 = await gh.commit({ "A.txt": "a2\n" });
    gh.refs.set("main", await gh.commit({ "A.txt": "a2\n" }));
    const head = await gh.commit({ "A.txt": "a1\n", "mine.txt": "x\n" });
    gh.refs.set(branchFor(h2), head);
    if (recorded) {
      const pr_head_sha = recorded === "head" ? head : main;
      row.sync_data = { pr_number: 10, branch_name: branchFor(h2), handout_sha: h2, pr_head_sha };
    }
    assertEquals((await sync(gh, row, h2)).no_changes, true);
    assertEquals(gh.refs.get(branchFor(h2)), isDeleted ? undefined : head);
    assertEquals(
      gh.writes.filter((write) => write.startsWith("DELETE")),
      []
    );
    if (!recorded) assertEquals(gh.writes, []);
  });
}

for (const isPushedTo of [false, true]) {
  const what = isPushedTo ? "keeps a branch that was pushed to meanwhile" : "deletes the branch it made";
  for (const later of [undefined, "a2\n", "edited\n"]) {
    const how = later === undefined ? "is the head of main" : `is in main, where A.txt is now ${JSON.stringify(later)}`;
    syncTest(`a sync whose commit ${how} has nothing to merge, and ${what}`, async () => {
      const { gh, h1, row } = await setup({ "A.txt": "a1\n" });
      const h2 = await gh.commit({ "A.txt": "a2\n" });
      const theirs = await gh.commit({ "A.txt": "theirs\n" });
      gh.onNothingToMerge = async () => {
        const ours = gh.refs.get(branchFor(h2))!;
        gh.refs.set("main", later === undefined ? ours : await gh.commit({ "A.txt": later }, ours));
        if (isPushedTo) gh.refs.set(branchFor(h2), theirs);
      };
      const result = await sync(gh, row, h2);
      assertEquals([result.no_changes, result.repo_head_sha], [true, gh.refs.get("main")]);
      assertEquals([row.synced_handout_sha, row.synced_repo_sha], [h2, gh.refs.get("main")]);
      // The head that is recorded is verified only when it has the handout's version.
      assertEquals(row.verified_handout_sha, later === "edited\n" ? null : h2);
      assertEquals(gh.refs.get(branchFor(h2)), isPushedTo ? theirs : undefined);
    });
  }
}

for (const [what, move] of [
  ["whose branch was moved back to main", (gh, branch) => void gh.refs.set(branch, gh.refs.get("main")!)],
  ["whose branch was moved elsewhere", async (gh, branch) => void gh.refs.set(branch, await gh.commit({ x: "x\n" }))],
  ["while the default branch became another one", (gh) => void ((gh.defaultBranch = "dev"), gh.refs.set("dev", "1"))]
] as [string, (gh: FakeGitHub, branch: string) => void | Promise<void>][]) {
  syncTest(`nothing to merge is no delivery for a sync ${what}: it is tried again`, async () => {
    const { gh, main, row } = await setup({ "A.txt": "a1\n" });
    const h2 = await gh.commit({ "A.txt": "a2\n" });
    let moved: string | undefined;
    gh.onNothingToMerge = async () => {
      await move(gh, branchFor(h2));
      moved = gh.refs.get(branchFor(h2));
    };
    const result = await attempt(gh, row, h2);
    assertEquals([result.success, result.no_changes, result.terminal_reason], [false, undefined, undefined]);
    assertEquals(result.redeliver_kind, "branch_moved_before_pr", "stays out of the organization's circuit breaker");
    assertEquals([gh.refs.get("main"), gh.refs.get(branchFor(h2))], [main, moved]);
  });
}

for (const lastRead of [1, 2, 3]) {
  syncTest(`without a swap, a push after the ${lastRead}. check of the branch survives`, async () => {
    // A commit of an earlier attempt is on the branch, so the sync wants to reset it.
    const { gh, main, row, h2, head } = await withOpenPull(APP, APP, "a0\n", "fffffff");
    const theirs = await gh.commit({ "A.txt": "solved by hand\n" }, head);
    gh.canSwap = false;
    let isPushed = false;
    gh.onHeadRead = (branch, count) => {
      if (branch !== branchFor(h2) || count !== lastRead) return;
      gh.refs.set(branch, theirs);
      isPushed = true;
    };
    const result = await attempt(gh, row, h2);
    assertEquals(
      [result.success, gh.refs.get(branchFor(h2)), gh.refs.get("main")],
      [false, isPushed ? theirs : head, main]
    );
    assertEquals(
      [result.terminal_reason, result.redeliver_kind],
      lastRead === 1 ? ["sync_branch_moved", undefined] : [undefined, "lease_rejected"]
    );
    assertEquals(
      gh.writes.filter((write) => /^(PATCH|DELETE)/.test(write)),
      []
    );
  });
}

syncTest("a push that arrives just before the swap survives it", async () => {
  const { gh, row, h2, head } = await withOpenPull(APP, APP, "a0\n", "fffffff");
  const theirs = await gh.commit({ "A.txt": "solved by hand\n" }, head);
  gh.onSwap = () => void gh.refs.set(branchFor(h2), theirs);
  assertEquals((await attempt(gh, row, h2)).terminal_reason, "sync_branch_moved");
  assertEquals(gh.refs.get(branchFor(h2)), theirs);
});

syncTest("the recorded pull request, merged, moves the commits to its merge", async () => {
  const { gh, h1, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const theirs = await gh.commit({ "A.txt": "solved by hand\n" });
  const pull = gh.pull({ head: { ref: branchFor(h2), sha: theirs, repo: { full_name: gh.student } } });
  gh.merge(pull);
  row.sync_data = { pr_number: pull.number, branch_name: branchFor(h2), handout_sha: h2 };
  await sync(gh, row, h2);
  assertEquals(
    [row.synced_handout_sha, row.synced_repo_sha, row.verified_handout_sha],
    [h2, pull.merge_commit_sha, null]
  );
});

syncTest("changes that are already in main count with the head that was looked at", async () => {
  const { gh, row } = await setup({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const head = await gh.commit({ "A.txt": "a2\n", "mine.txt": "x\n" });
  gh.refs.set("main", head);
  const theirs = await gh.commit({});
  gh.pull({
    head: { ref: branchFor(h2), sha: theirs, repo: { full_name: gh.student } },
    base: { ref: "dev" },
    state: "closed",
    merged_at: "2026-12-29T00:00:00Z",
    merge_commit_sha: theirs
  });
  const result = await sync(gh, row, h2);
  assertEquals([result.no_changes, row.synced_repo_sha, row.verified_handout_sha], [true, head, h2]);
  assertEquals(gh.writes, [], "a branch with a pull request is not deleted");
});

syncTest("a file that differs only in its mode is delivered, not taken as in sync", async () => {
  const { gh, h1, row } = await setup({ "run.sh": "echo\n" });
  const h2 = await gh.commit({ "run.sh": { text: "echo\n", mode: "100755" } });
  const create = gh.pull.bind(gh);
  gh.pull = (from) => create({ ...from, mergeable: false });
  const result = await sync(gh, row, h2);
  assertEquals([result.no_changes ?? false, result.merged, row.verified_handout_sha], [false, false, h1]);
  assertEquals(gh.commits.get(gh.refs.get(branchFor(h2))!)!["run.sh"].mode, "100755");
  // The same with the mode in place is in sync.
  const other = await setup({ "run.sh": "echo\n" });
  const next = await other.gh.commit({ "run.sh": { text: "echo\n", mode: "100755" } });
  other.gh.refs.set("main", await other.gh.commit({ "run.sh": { text: "echo\n", mode: "100755" } }));
  assertEquals((await sync(other.gh, other.row, next)).no_changes, true);
  assertEquals(other.row.verified_handout_sha, next);
});

for (const isApplied of [false, true]) {
  const how = isApplied ? "already in main" : "merged by the sync";
  syncTest(`a clean delivery (${how}) on top of a partial one doesn't verify the handout`, async () => {
    const { gh, h1, row } = await setup({ "A.txt": "a1\n", "B.txt": "b1\n" });
    // The student rewrites A before the repository's baseline, so H2's change of A is left to them.
    const mine = await gh.commit({ "A.txt": "mine\n", "B.txt": "b1\n" });
    gh.refs.set("main", mine);
    row.synced_repo_sha = mine;

    const h2 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b2\n" });
    const partial = await sync(gh, row, h2);
    assertEquals([partial.merged, partial.unresolved_paths], [false, ["A.txt"]]);
    gh.merge(gh.pulls[0]);
    await sync(gh, row, h2);
    assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h2, null]);

    const h3 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b3\n" });
    if (isApplied) gh.refs.set("main", await gh.commit({ "A.txt": "mine\n", "B.txt": "b3\n" }));
    const clean = await sync(gh, row, h3);
    assertEquals([clean.no_changes ?? false, clean.unresolved_paths], [isApplied, undefined]);
    assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h3, null]);

    // Once A is there too, the whole trees agree, and that is proof without a verified start.
    gh.refs.set("main", await gh.commit({ "A.txt": "a2\n", "B.txt": "b4\n" }));
    const h4 = await gh.commit({ "A.txt": "a2\n", "B.txt": "b4\n" });
    await sync(gh, row, h4);
    assertEquals([row.synced_handout_sha, row.verified_handout_sha], [h4, h4]);
  });
}

// Last, because the client for the cache stays for the rest of the process.
syncTest("a list of changed files that was cached without saying it is complete is not used", async () => {
  const gh = new FakeGitHub();
  const h1 = await gh.commit({ "A.txt": "a1\n" });
  const h2 = await gh.commit({ "A.txt": "a2\n" });
  const pair = `descendant:${gh.handout}/${h1}/${h2}`;
  const partial = [{ path: "partial.txt", status: "added" }];
  const cache = new Map<string, unknown>([
    [`github:changed-files:v2:${pair}`, partial],
    [`github:changed-files:v3:${pair}`, partial]
  ]);
  const answer = ([command, key, ...rest]: string[]) => {
    if (command.toLowerCase() === "setex") cache.set(key, JSON.parse(rest[1]));
    const value = command.toLowerCase() === "get" ? cache.get(key) : undefined;
    return { result: value === undefined ? null : JSON.stringify(value) };
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).hostname !== "redis.test") return await gh.fetch(request);
    const body = await request.json();
    return Response.json(Array.isArray(body[0]) ? body.map(answer) : answer(body));
  };
  Deno.env.set("UPSTASH_REDIS_REST_URL", "https://redis.test");
  Deno.env.set("UPSTASH_REDIS_REST_TOKEN", "t");
  try {
    const paths = async () => (await getChangedFiles(gh.handout, h1, h2)).map((file) => file.path);
    assertEquals(await paths(), ["A.txt"]);
    assertEquals((cache.get(`github:changed-files:v3:${pair}`) as { complete: boolean }).complete, true);
    // A complete one is used.
    cache.set(`github:changed-files:v3:${pair}`, { complete: true, files: [{ path: "cached.txt" }] });
    assertEquals(await paths(), ["cached.txt"]);
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]) Deno.env.delete(name);
  }
});
