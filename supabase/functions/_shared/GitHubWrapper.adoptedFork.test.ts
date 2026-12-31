/**
 * createRepo when GitHub already has a repository with the name (#1278). An earlier attempt can have forked source A
 * and failed before recording it; the assignment's source is now B. The whole of createRepo runs here, with `fetch`
 * answering for GitHub, so this covers where the check is made as well as the check.
 *
 * Run from supabase/functions: deno test --no-check --allow-env --allow-read _shared/GitHubWrapper.adoptedFork.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { generateKeyPairSync } from "node:crypto";

// The GitHub App signs a token with this key. It is read when the module loads, hence the dynamic import.
Deno.env.set(
  "GITHUB_PRIVATE_KEY_STRING",
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string
);
Deno.env.set("GITHUB_APP_ID", "1");
Deno.env.delete("REDIS_URL");
Deno.env.delete("PAWTOGRADER_GITHUB_STUB");

type Repo = { fork?: boolean; parent?: { full_name: string }; allow_forking?: boolean };

/** Answers for GitHub: org/hw2-alice exists with a commit, so forking into that name fails. */
function gitHub(existing: Repo, source: Repo = {}) {
  const json = (data: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }));
  const finalized: string[] = [];
  globalThis.fetch = (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    if (pathname === "/app/installations") return json([{ id: 5, account: { login: "org" } }]);
    if (pathname === "/app/installations/5/access_tokens") {
      return json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: {} }, 201);
    }
    if (pathname.endsWith("/forks")) {
      return json({ message: "Validation Failed", errors: [{ message: "name already exists on this account" }] }, 422);
    }
    if (pathname.includes("/git/ref/")) return json({ object: { sha: "existing-sha" } });
    if (pathname.endsWith("/actions/permissions") || method === "PATCH") {
      finalized.push(pathname);
      return json({});
    }
    if (pathname === "/repos/org/hw2-alice") return json({ default_branch: "main", ...existing });
    if (pathname.startsWith("/repos/org/repo-")) return json({ default_branch: "main", ...source });
    return Promise.reject(new Error(`unexpected request: ${method} ${pathname}`));
  };
  return finalized;
}

const { createRepo, createRepoWithProvenance, NonRetryableRepoError } = await import("./GitHubWrapper.ts");
const forkB = () =>
  createRepo("org", "hw2-alice", "org/repo-B", {
    creation_method: "fork",
    branch_protection: { blockForcePush: false, requirePullRequest: false, requiredReviewers: 0 }
  });
// The throttling plugin keeps timers.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });

test("a fork of another source is refused, with both sources in the reason", async () => {
  const finalized = gitHub({ fork: true, parent: { full_name: "org/repo-A" } });
  const error = await assertRejects(forkB, NonRetryableRepoError);
  assertEquals(error.message.includes("as a fork of org/repo-A"), true);
  assertEquals(error.message.includes("a fork of org/repo-B"), true);
  assertEquals(finalized, []);
});

test("a fork of another source is refused when the new source can't be forked either", async () => {
  gitHub({ fork: true, parent: { full_name: "org/repo-A" } }, { allow_forking: false });
  const error = await assertRejects(forkB, NonRetryableRepoError);
  assertEquals(error.message.includes("as a fork of org/repo-A"), true);
});

test("a repository that isn't a fork is refused", async () => {
  gitHub({ fork: false });
  const error = await assertRejects(forkB, NonRetryableRepoError);
  assertEquals(error.message.includes("is not a fork"), true);
});

test("a fork of the requested source is adopted, whatever the case of its name", async () => {
  gitHub({ fork: true, parent: { full_name: "Org/Repo-b" } });
  assertEquals(await forkB(), "existing-sha");
});

test("an answer that doesn't name the parent is an error to retry, and nothing is adopted", async () => {
  for (const existing of [{ fork: true }, {}]) {
    for (const source of [{}, { allow_forking: false }]) {
      const finalized = gitHub(existing, source);
      const error = await assertRejects(forkB, Error, "Could not verify fork parent of org/hw2-alice");
      assertEquals(error instanceof NonRetryableRepoError, false);
      assertEquals(finalized, []);
    }
  }
});

/** Answers for GitHub: org/hw2-alice doesn't exist, and is made from org/handout. `trees` maps a commit to its tree. */
function newRepository(trees: Record<string, string | undefined>) {
  gitHub({}, {});
  const existing = globalThis.fetch;
  const commits: string[] = [];
  const json = (data: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }));
  globalThis.fetch = (input, init) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (pathname.endsWith("/generate") || pathname.endsWith("/forks")) return json({}, 201);
    if (pathname === "/repos/org/hw2-alice") return json({ default_branch: "main", size: 1 });
    if (pathname === "/repos/org/handout") return json({ default_branch: "main", allow_forking: true });
    const commit = pathname.match(/^\/repos\/(.+)\/git\/commits\/(.+)$/);
    if (commit) {
      commits.push(`${commit[1]}@${commit[2]}`);
      const tree = trees[commit[2]];
      return tree ? json({ sha: commit[2], tree: { sha: tree } }) : json({ message: "Not Found" }, 404);
    }
    return existing(input, init);
  };
  return commits;
}
const create = (template: string, handout?: { repository: string | null; sha: string | null }) =>
  createRepoWithProvenance("org", "hw2-alice", template, {
    branch_protection: { blockForcePush: false, requirePullRequest: false, requiredReviewers: 0 },
    handout
  });
const HANDOUT = { repository: "org/handout", sha: "handout-sha" };

test("a new repository with the handout's tree is verified", async () => {
  const commits = newRepository({ "existing-sha": "tree-1", "handout-sha": "tree-1" });
  assertEquals(await create("org/handout", HANDOUT), {
    headSha: "existing-sha",
    freshlyCreated: true,
    verifiedHandoutSha: "handout-sha"
  });
  assertEquals(commits.sort(), ["org/handout@handout-sha", "org/hw2-alice@existing-sha"]);
});

test("a new repository with another tree, or one that can't be compared, is not verified", async () => {
  for (const trees of [
    // The template changed while GitHub copied it.
    { "existing-sha": "tree-2", "handout-sha": "tree-1" },
    { "existing-sha": "tree-1" }
  ]) {
    newRepository(trees);
    assertEquals(await create("org/handout", HANDOUT), {
      headSha: "existing-sha",
      freshlyCreated: true,
      verifiedHandoutSha: null
    });
  }
});

test("a repository made from something other than the handout is not compared", async () => {
  const commits = newRepository({ "existing-sha": "tree-1", "handout-sha": "tree-1" });
  for (const handout of [{ ...HANDOUT, repository: "org/other" }, { ...HANDOUT, sha: null }, undefined]) {
    assertEquals((await create("org/handout", handout)).verifiedHandoutSha, null);
  }
  assertEquals(commits, []);
});

test("an adopted repository is never verified, even with the handout's tree", async () => {
  gitHub({ fork: true, parent: { full_name: "org/repo-B" } });
  const adopted = await createRepoWithProvenance("org", "hw2-alice", "org/repo-B", {
    creation_method: "fork",
    branch_protection: { blockForcePush: false, requirePullRequest: false, requiredReviewers: 0 },
    handout: { repository: "org/repo-B", sha: "existing-sha" }
  });
  assertEquals(adopted, { headSha: "existing-sha", freshlyCreated: false, verifiedHandoutSha: null });
});
