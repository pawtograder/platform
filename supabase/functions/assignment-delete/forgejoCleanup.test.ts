import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  deleteRepo,
  type ForgejoConfig,
  listRecentCommits,
  listRefTips,
  lockRepo,
  readTopLevelTree,
  type RefTip,
  revokeCollaborators
} from "../_shared/ForgejoWrapper.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import {
  assertForgejoRepositoriesHaveOnlyTemplateCommits,
  deleteForgejoRepositoriesSynchronously,
  type ForgejoReads,
  forgejoRefsHaveOnlyCheckedCommits,
  forgejoUntouchedRecheck,
  handoutBaseline,
  lockOutStudents
} from "./forgejoCleanup.ts";
import type { GitHubRepoTarget } from "./repositoryCleanup.ts";

const API = "https://git.example.edu/api/v1";

function forgejoAnswering(status: number, body: string, calls: string[] = []): ForgejoConfig {
  return {
    url: "https://git.example.edu",
    authorization: "Basic eA==",
    authSourceId: 1,
    fetch: (url, init) => {
      calls.push(`${(init as RequestInit | undefined)?.method} ${String(url).replace(API, "")}`);
      return Promise.resolve(new Response(status === 204 ? null : body, { status }));
    }
  };
}

const config = forgejoAnswering(500, "{}");

/** Answers `METHOD /path` from the table, and 404 for anything else. */
function forgejoRouting(answers: Record<string, () => Response>, calls: string[] = []): ForgejoConfig {
  return {
    ...forgejoAnswering(404, "{}"),
    fetch: (url, init) => {
      const call = `${(init as RequestInit | undefined)?.method ?? "GET"} ${String(url).replace(API, "")}`;
      calls.push(call);
      return Promise.resolve(answers[call]?.() ?? new Response('{"message":"not found"}', { status: 404 }));
    }
  };
}

const json =
  (body: unknown, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } });

// Shapes and shas below are from Forgejo 15.0.9: a handout made with auto_init plus one commit that adds src/,
// and a repo generated from it. Forgejo puts each commit's own sha where the tree's sha belongs, in the commits
// list and in /git/trees/{commit}, so only the tree entries tell two commits' files apart.
const H1 = "97c3bb35156b48f3366e1c6ce0cabc0756783f3f";
const H2 = "9e4da06ae60d5661cc55ccd409f6f27475633581";
const GENERATED = "dd7d427c8e8eca04e4fa80f18b6c4c1fc2bed54c";
const README = {
  path: "README.md",
  mode: "100644",
  type: "blob",
  size: 11,
  sha: "1c9b0a73f422ab0ad5b8fd05cba89595deaedaf0"
};
const SRC = { path: "src", mode: "040000", type: "tree", size: 0, sha: "fecabd4c47112bad84fb2043e1986130030dabb7" };

function commitEntry(repository: string, sha: string, parents: string[] = []) {
  return {
    url: `${API}/repos/${repository}/git/commits/${sha}`,
    sha,
    commit: { tree: { url: `${API}/repos/${repository}/git/trees/${sha}`, sha } },
    parents: parents.map((parent) => ({ url: `${API}/repos/${repository}/git/commits/${parent}`, sha: parent }))
  };
}

/** What readTopLevelTree gives for a tree of README.md and src/. */
const README_AND_SRC = JSON.stringify([
  ["040000", "tree", SRC.sha, "src"],
  ["100644", "blob", README.sha, "README.md"]
]);

function treePage(repository: string, sha: string, tree: unknown[] | null, page = 1, truncated = false) {
  return json({
    sha,
    url: `${API}/repos/${repository}/git/trees/${sha}`,
    tree,
    truncated,
    page,
    total_count: tree === null ? 0 : tree.length
  });
}

Deno.test(
  "listRecentCommits: newest first with root commits marked, null for a missing repo, empty for an empty one",
  async () => {
    const calls: string[] = [];
    const body = JSON.stringify([commitEntry("org/r", H2, [H1]), commitEntry("org/r", H1), { sha: "noparents" }]);
    assertEquals(await listRecentCommits(forgejoAnswering(200, body, calls), "org/r"), [
      { sha: H2, root: false },
      { sha: H1, root: true },
      // Sent without its parents: not taken as a root.
      { sha: "noparents", root: false }
    ]);
    assertEquals(calls, ["GET /repos/org/r/commits?limit=100&stat=false&verification=false&files=false"]);
    assertEquals(await listRecentCommits(forgejoAnswering(404, "{}"), "org/r"), null);
    assertEquals(await listRecentCommits(forgejoAnswering(409, '{"message":"Git Repository is empty."}'), "org/r"), []);
    await assertRejects(() => listRecentCommits(forgejoAnswering(500, "{}"), "org/r"));
  }
);

Deno.test(
  "readTopLevelTree: two commits with the same files read the same, though Forgejo gives commit shas",
  async () => {
    const calls: string[] = [];
    const config = forgejoRouting(
      {
        [`GET /repos/course/handout/git/trees/${H2}?page=1&per_page=1000`]: treePage("course/handout", H2, [
          README,
          SRC
        ]),
        [`GET /repos/course/hw/git/trees/${GENERATED}?page=1&per_page=1000`]: treePage("course/hw", GENERATED, [
          SRC,
          README
        ]),
        [`GET /repos/course/handout/git/trees/${H1}?page=1&per_page=1000`]: treePage("course/handout", H1, [README])
      },
      calls
    );
    const handout = await readTopLevelTree(config, "course/handout", H2);
    assertEquals(handout, README_AND_SRC);
    assertEquals(await readTopLevelTree(config, "course/hw", GENERATED), handout);
    assertEquals((await readTopLevelTree(config, "course/handout", H1)) === handout, false);
    assertEquals(calls.length, 3);
    assertEquals(await readTopLevelTree(config, "course/gone", H1), null);
    // Forgejo answers 400 for a sha it doesn't have.
    await assertRejects(() =>
      readTopLevelTree(forgejoAnswering(400, '{"message":"object does not exist"}'), "o/r", "x")
    );
  }
);

Deno.test("readTopLevelTree: reads every page, and ends on the count when the last page says truncated", async () => {
  const calls: string[] = [];
  const page = (n: number, tree: unknown[]) => json({ sha: GENERATED, tree, truncated: true, page: n, total_count: 2 });
  const config = forgejoRouting(
    {
      [`GET /repos/o/r/git/trees/${GENERATED}?page=1&per_page=1000`]: page(1, [README]),
      [`GET /repos/o/r/git/trees/${GENERATED}?page=2&per_page=1000`]: page(2, [SRC])
    },
    calls
  );
  assertEquals(await readTopLevelTree(config, "o/r", GENERATED), README_AND_SRC);
  assertEquals(calls.length, 2);
  const short = forgejoRouting({
    [`GET /repos/o/r/git/trees/${GENERATED}?page=1&per_page=1000`]: json({
      sha: GENERATED,
      tree: [README],
      truncated: false,
      page: 1,
      total_count: 2
    })
  });
  await assertRejects(() => readTopLevelTree(short, "o/r", GENERATED), Error, "got 1 of 2");
});

Deno.test("readTopLevelTree: a filename with a tab and a newline can't read as two entries", async () => {
  // One entry whose name spells out the rest of a two-entry tree, in the line format this used to use.
  const crafted = { ...SRC, path: `src\n100644 blob ${README.sha}\tREADME.md` };
  const config = forgejoRouting({
    [`GET /repos/o/r/git/trees/${GENERATED}?page=1&per_page=1000`]: treePage("o/r", GENERATED, [crafted])
  });
  const tree = await readTopLevelTree(config, "o/r", GENERATED);
  assertEquals(tree === README_AND_SRC, false);
  assertEquals(JSON.parse(tree!), [["040000", "tree", SRC.sha, crafted.path]]);
});

Deno.test(
  "Forgejo safety check, on Forgejo's own answers: a generated repo passes, one with other files refuses",
  async () => {
    const answers = (studentTree: unknown[]) => ({
      "GET /repos/course/handout/commits?limit=100&stat=false&verification=false&files=false": json([
        commitEntry("course/handout", H2, [H1]),
        commitEntry("course/handout", H1)
      ]),
      [`GET /repos/course/handout/git/trees/${H2}?page=1&per_page=1000`]: treePage("course/handout", H2, [README, SRC]),
      [`GET /repos/course/handout/git/trees/${H1}?page=1&per_page=1000`]: treePage("course/handout", H1, [README]),
      "GET /repos/course/hw/commits?limit=100&stat=false&verification=false&files=false": json([
        commitEntry("course/hw", GENERATED)
      ]),
      [`GET /repos/course/hw/git/trees/${GENERATED}?page=1&per_page=1000`]: treePage(
        "course/hw",
        GENERATED,
        studentTree
      ),
      "GET /repos/course/hw/branches?page=1&limit=50": json([{ name: "main", commit: { id: GENERATED } }], {
        "X-Total-Count": "1"
      }),
      "GET /repos/course/hw/tags?page=1&limit=50": json([], { "X-Total-Count": "0" })
    });
    const repos = [{ repository: "course/hw", synced_handout_sha: null }];
    const baseline = await assertForgejoRepositoriesHaveOnlyTemplateCommits(
      forgejoRouting(answers([README, SRC])),
      repos,
      "course/handout"
    );
    assertEquals(baseline?.oldest, H1);
    // An older handout version passes too.
    await assertForgejoRepositoriesHaveOnlyTemplateCommits(forgejoRouting(answers([README])), repos, "course/handout");
    const studentFile = { ...README, sha: "5e0e5d1c0e4a2f0a6b1d38f2a8f0b0c3d2e1f4a5" };
    await assertRejects(
      () =>
        assertForgejoRepositoriesHaveOnlyTemplateCommits(
          forgejoRouting(answers([studentFile, SRC])),
          repos,
          "course/handout"
        ),
      UserVisibleError,
      "course/hw has been modified beyond the template"
    );
  }
);

Deno.test(
  "Forgejo safety check: one commit returned from a longer history refuses, even with the handout's files",
  async () => {
    // generated -> solution -> revert, on an instance whose MAX_RESPONSE_ITEMS sends one commit per page.
    const REVERT = "4b1e0c9d2f3a4b5c6d7e8f90a1b2c3d4e5f6a7b8";
    const SOLUTION = "8c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d";
    const config = forgejoRouting({
      "GET /repos/course/handout/commits?limit=100&stat=false&verification=false&files=false": json([
        commitEntry("course/handout", H2, [H1]),
        commitEntry("course/handout", H1)
      ]),
      [`GET /repos/course/handout/git/trees/${H2}?page=1&per_page=1000`]: treePage("course/handout", H2, [README, SRC]),
      "GET /repos/course/hw/commits?limit=100&stat=false&verification=false&files=false": json([
        commitEntry("course/hw", REVERT, [SOLUTION])
      ]),
      [`GET /repos/course/hw/git/trees/${REVERT}?page=1&per_page=1000`]: treePage("course/hw", REVERT, [README, SRC])
    });
    await assertRejects(
      () =>
        assertForgejoRepositoriesHaveOnlyTemplateCommits(
          config,
          [{ repository: "course/hw", synced_handout_sha: null }],
          "course/handout"
        ),
      UserVisibleError,
      "course/hw has been modified beyond the template"
    );
  }
);

Deno.test("lockRepo: marks the repo archived where it is, false when it is gone", async () => {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const answering: ForgejoConfig = {
    ...forgejoAnswering(404, "{}"),
    fetch: (url, init) => {
      const request = init as RequestInit | undefined;
      calls.push(`${request?.method} ${String(url).replace(API, "")}`);
      bodies.push(JSON.parse(String(request?.body)));
      return Promise.resolve(new Response('{"archived":true}', { status: 200 }));
    }
  };
  assertEquals(await lockRepo(answering, "org/r"), true);
  assertEquals(calls, ["PATCH /repos/org/r"]);
  assertEquals(bodies, [{ archived: true }]);
  assertEquals(await lockRepo(forgejoAnswering(404, "{}"), "org/r"), false);
  await assertRejects(() => lockRepo(forgejoAnswering(500, "{}"), "org/r"));
});

Deno.test("lockOutStudents: archives first, then removes the collaborators; a failed archive stops there", async () => {
  const log: string[] = [];
  const lock = (_c: ForgejoConfig, name: string) => {
    log.push(`lock ${name}`);
    return Promise.resolve(true);
  };
  const revoke = (_c: ForgejoConfig, name: string) => {
    log.push(`revoke ${name}`);
    return Promise.resolve(true);
  };
  await lockOutStudents(config, "org/a", lock, revoke);
  assertEquals(log, ["lock org/a", "revoke org/a"]);
  log.length = 0;
  await assertRejects(() => lockOutStudents(config, "org/a", () => Promise.reject(new Error("500")), revoke));
  assertEquals(log, []);
});

Deno.test("deleteRepo: true when deleted, false when already gone, and other failures throw", async () => {
  const calls: string[] = [];
  assertEquals(await deleteRepo(forgejoAnswering(204, "", calls), "org/r"), true);
  assertEquals(calls, ["DELETE /repos/org/r"]);
  assertEquals(await deleteRepo(forgejoAnswering(404, "{}"), "org/r"), false);
  for (const status of [403, 500]) {
    await assertRejects(() => deleteRepo(forgejoAnswering(status, "{}"), "org/r"));
  }
  // A malformed name never reaches Forgejo.
  const none: string[] = [];
  await assertRejects(() => deleteRepo(forgejoAnswering(204, "", none), "org/../other"));
  assertEquals(none, []);
});

Deno.test("revokeCollaborators: removes every collaborator on every page, false for a missing repo", async () => {
  const calls: string[] = [];
  const config = forgejoRouting(
    {
      "GET /repos/org/r/collaborators?page=1&limit=50": json([{ login: "s1" }, { login: "s2" }], {
        "X-Total-Count": "3"
      }),
      "GET /repos/org/r/collaborators?page=2&limit=50": json([{ login: "s3" }], { "X-Total-Count": "3" }),
      "DELETE /repos/org/r/collaborators/s1": () => new Response(null, { status: 204 }),
      "DELETE /repos/org/r/collaborators/s2": () => new Response(null, { status: 204 }),
      "DELETE /repos/org/r/collaborators/s3": () => new Response(null, { status: 204 })
    },
    calls
  );
  assertEquals(await revokeCollaborators(config, "org/r"), true);
  assertEquals(calls, [
    "GET /repos/org/r/collaborators?page=1&limit=50",
    "GET /repos/org/r/collaborators?page=2&limit=50",
    "DELETE /repos/org/r/collaborators/s1",
    "DELETE /repos/org/r/collaborators/s2",
    "DELETE /repos/org/r/collaborators/s3"
  ]);
  assertEquals(await revokeCollaborators(forgejoAnswering(404, "{}"), "org/r"), false);
  await assertRejects(() => revokeCollaborators(forgejoAnswering(500, "{}"), "org/r"));
});

/**
 * Fake reads. Each repo lists its default branch newest first as "sha" or "sha:files"; commits with the same
 * files label have the same top-level tree, and a commit with no label has files no other commit has. The
 * last commit listed is the root.
 */
function fakeReads(map: Record<string, string[] | null | Error>, extraRefs: Record<string, RefTip[]> = {}) {
  const treeReads: string[] = [];
  const history = (repository: string) => {
    const value = map[repository];
    if (value instanceof Error) throw value;
    return value == null ? null : value.map((entry) => entry.split(":"));
  };
  const reads: ForgejoReads = {
    commits: async (_c, repository) =>
      history(repository)?.map(([sha], i, all) => ({ sha, root: i === all.length - 1 })) ?? null,
    tree: async (_c, repository, sha) => {
      treeReads.push(`${repository}@${sha}`);
      const found = history(repository)?.find(([s]) => s === sha);
      return found ? (found[1] ?? `files-of-${repository}@${sha}`) : null;
    },
    refs: async (c, repository) => {
      const branch = await reads.commits(c, repository);
      if (branch === null) return null;
      const main = branch.length > 0 ? [{ ref: "refs/heads/main", sha: branch[0].sha }] : [];
      return [...main, ...(extraRefs[repository] ?? [])];
    }
  };
  return { reads, treeReads };
}

function baselineOf(reads: ForgejoReads, shas: string[]) {
  return handoutBaseline(shas, (sha) => reads.tree(config, "org/handout", sha));
}

Deno.test("Forgejo safety check: only a known commit, or history from the handout, passes", async () => {
  const { reads } = fakeReads({
    "org/handout": ["h2", "h1"],
    "org/fresh": ["h2"],
    "org/empty": [],
    "org/synced": ["s3", "s2", "synced"],
    "org/same-root": ["x", "h1"]
  });
  await assertForgejoRepositoriesHaveOnlyTemplateCommits(
    config,
    [
      { repository: "org/fresh", synced_handout_sha: null },
      { repository: "org/empty", synced_handout_sha: null },
      { repository: "org/gone", synced_handout_sha: null },
      { repository: "org/synced", synced_handout_sha: "synced" },
      { repository: "org/same-root", synced_handout_sha: null },
      { repository: null, synced_handout_sha: null }
    ],
    "org/handout",
    reads
  );
});

Deno.test("Forgejo safety check: a repo generated from the handout passes even though its commit is new", async () => {
  const { reads } = fakeReads({
    "org/handout": ["h2:v2", "h1:v1"],
    "org/generated": ["g1:v2"],
    "org/generated-earlier": ["g2:v1"],
    "org/group-generated": ["g3:v2"]
  });
  const baseline = await assertForgejoRepositoriesHaveOnlyTemplateCommits(
    config,
    [
      { repository: "org/generated", synced_handout_sha: null },
      { repository: "org/generated-earlier", synced_handout_sha: null },
      { repository: "org/group-generated", synced_handout_sha: null }
    ],
    "org/handout",
    reads
  );
  assertEquals(baseline?.oldest, "h1");
});

Deno.test("Forgejo safety check: each handout tree is read once, newest first, only as far as needed", async () => {
  const { reads, treeReads } = fakeReads({
    "org/handout": ["h3:v3", "h2:v2", "h1:v1"],
    "org/a": ["a1:v3"],
    "org/b": ["b1:v3"],
    "org/c": ["c1:v2"]
  });
  await assertForgejoRepositoriesHaveOnlyTemplateCommits(
    config,
    ["org/a", "org/b", "org/c"].map((repository) => ({ repository, synced_handout_sha: null })),
    "org/handout",
    reads
  );
  assertEquals(treeReads.filter((read) => read.startsWith("org/handout")).sort(), ["org/handout@h2", "org/handout@h3"]);
});

Deno.test("Forgejo safety check: a push on top of the generated commit refuses the delete", async () => {
  for (const pushed of [
    ["student:v9", "g1:v2"],
    ["empty-commit:v2", "g1:v2"]
  ]) {
    const { reads } = fakeReads({ "org/handout": ["h1:v2"], "org/worked": pushed });
    await assertRejects(
      () =>
        assertForgejoRepositoriesHaveOnlyTemplateCommits(
          config,
          [{ repository: "org/worked", synced_handout_sha: null }],
          "org/handout",
          reads
        ),
      UserVisibleError,
      "org/worked has been modified beyond the template"
    );
  }
});

Deno.test("Forgejo safety check: a student commit refuses the delete", async () => {
  const { reads } = fakeReads({ "org/handout": ["h1"], "org/worked": ["student", "g1"] });
  const error = await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/worked", synced_handout_sha: null }],
        "org/handout",
        reads
      ),
    UserVisibleError
  );
  assertEquals(error.message.includes("org/worked has been modified beyond the template"), true);
});

Deno.test("Forgejo safety check: a single commit with files that aren't the handout's fails closed", async () => {
  const { reads } = fakeReads({ "org/handout": ["h1"], "org/student": ["rewritten"] });
  await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/student", synced_handout_sha: null }],
        "org/handout",
        reads
      ),
    UserVisibleError,
    "org/student has been modified beyond the template"
  );
});

Deno.test("Forgejo safety check: a repo, handout, or tree it can't read refuses rather than passes", async () => {
  for (const failing of ["org/handout", "org/student"]) {
    const { reads } = fakeReads({ "org/handout": ["h1"], "org/student": ["g1"], [failing]: new Error("500") });
    await assertRejects(
      () =>
        assertForgejoRepositoriesHaveOnlyTemplateCommits(
          config,
          [{ repository: "org/student", synced_handout_sha: null }],
          "org/handout",
          reads
        ),
      UserVisibleError,
      "couldn't"
    );
  }
  const { reads } = fakeReads({ "org/handout": ["h1:v1"], "org/student": ["g1:v1"] });
  await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/student", synced_handout_sha: null }],
        "org/handout",
        { ...reads, tree: () => Promise.reject(new Error("400")) }
      ),
    UserVisibleError,
    "couldn't check org/student"
  );
});

Deno.test("Forgejo safety check: no repos skips checks, but missing handout refuses", async () => {
  const never = () => Promise.reject(new Error("must not be called"));
  const reads: ForgejoReads = { commits: never, refs: never, tree: never };
  await assertForgejoRepositoriesHaveOnlyTemplateCommits(config, [], "org/handout", reads);
  await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/a", synced_handout_sha: null }],
        null,
        reads
      ),
    UserVisibleError,
    "no Forgejo handout"
  );
});

Deno.test("Forgejo safety check: preflight runs concurrently with a five-request bound", async () => {
  let active = 0;
  let peak = 0;
  let checked = 0;
  const { reads } = fakeReads({ "org/handout": ["h1"] });
  await assertForgejoRepositoriesHaveOnlyTemplateCommits(
    config,
    Array.from({ length: 13 }, (_, i) => ({ repository: `org/r${i}`, synced_handout_sha: null })),
    "org/handout",
    {
      ...reads,
      commits: async (c, name) => {
        if (name === "org/handout") return reads.commits(c, name);
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
        checked++;
        return [{ sha: "h1", root: true }];
      },
      refs: () => Promise.resolve([{ ref: "refs/heads/main", sha: "h1" }])
    }
  );
  assertEquals(peak, 5);
  assertEquals(checked, 13);
});

type Pending = { id: number; repository: string; archived_as?: string };
function fakeSupabase(pending: Pending[], opts: { unclaimable?: number[]; saveError?: boolean } = {}) {
  const log: string[] = [];
  const client = {
    from(table: string) {
      assertEquals(table, "forgejo_repo_archives");
      return {
        select() {
          let name = "";
          const chain = {
            eq(_column: string, value: string) {
              name = value;
              return chain;
            },
            is() {
              return chain;
            },
            maybeSingle() {
              log.push(`find ${name}`);
              const row = pending.find((p) => p.repository === name);
              return Promise.resolve({
                data: row ? { id: row.id, archived_as: row.archived_as ?? null } : null,
                error: null
              });
            }
          };
          return chain;
        },
        update(values: Record<string, unknown>) {
          const filters: Record<string, unknown> = {};
          const chain = {
            eq(column: string, value: unknown) {
              filters[column] = value;
              return chain;
            },
            is(column: string, value: unknown) {
              filters[column] = value;
              log.push(
                `done ${filters.id} ${Object.keys(values).join(",")} if claim ${filters.claimed_at} pending ${
                  filters.archived_at === null
                }`
              );
              return Promise.resolve({ error: opts.saveError ? new Error("save failed") : null });
            }
          };
          return chain;
        }
      };
    },
    rpc(name: string, args: { p_id: number; p_stale_minutes: number; p_require_no_destination: boolean }) {
      assertEquals(name, "claim_forgejo_repo_archive");
      assertEquals(args.p_stale_minutes, 10);
      assertEquals(args.p_require_no_destination, true);
      log.push(`claim ${args.p_id}`);
      const claimed = !(opts.unclaimable ?? []).includes(args.p_id);
      return Promise.resolve({ data: claimed ? `claim-${args.p_id}` : null, error: null });
    }
  };
  return { client: client as unknown as SupabaseClient<Database>, log };
}

const untouched = () => Promise.resolve(true);
const lockedOut = () => Promise.resolve();

const target = (fullName: string, kind: GitHubRepoTarget["kind"] = "student"): GitHubRepoTarget => {
  const [org, repo] = fullName.split("/");
  return { kind, org, repo, fullName };
};

Deno.test("small batch: each queued repo is claimed, locked, rechecked, deleted, then marked done", async () => {
  const { client, log } = fakeSupabase([
    { id: 1, repository: "org/a" },
    { id: 2, repository: "org/handout" }
  ]);
  const counts = await deleteForgejoRepositoriesSynchronously(
    client,
    config,
    [target("org/A"), target("org/handout", "template")],
    (t) => {
      log.push(`recheck ${t.fullName.toLowerCase()}`);
      return Promise.resolve(true);
    },
    (_c, name) => {
      log.push(`delete ${name}`);
      return Promise.resolve(name !== "org/handout");
    },
    (_c, name) => {
      log.push(`lock out ${name}`);
      return Promise.resolve();
    }
  );
  assertEquals(counts, { deleted: 1, queued: 0, skipped: 1 });
  // The handout is staff's: its collaborators are left alone.
  assertEquals(log, [
    "find org/a",
    "claim 1",
    "lock out org/a",
    "recheck org/a",
    "delete org/a",
    "done 1 archived_at if claim claim-1 pending true",
    "find org/handout",
    "claim 2",
    "recheck org/handout",
    "delete org/handout",
    "done 2 archived_at if claim claim-2 pending true"
  ]);
});

Deno.test("small batch: a repo whose students can't be locked out is released for archiving, not deleted", async () => {
  const { client, log } = fakeSupabase([{ id: 1, repository: "org/a" }]);
  const counts = await deleteForgejoRepositoriesSynchronously(
    client,
    config,
    [target("org/a")],
    () => Promise.reject(new Error("must not recheck")),
    () => Promise.reject(new Error("must not delete")),
    () => Promise.reject(new Error("Forgejo 500"))
  );
  assertEquals(counts, { deleted: 0, queued: 1, skipped: 0 });
  assertEquals(log, ["find org/a", "claim 1", "done 1 claimed_at if claim claim-1 pending true"]);
});

Deno.test(
  "small batch: a repo the reconciler holds is left queued, and one it already archived is skipped",
  async () => {
    const { client, log } = fakeSupabase([{ id: 1, repository: "org/a" }], { unclaimable: [1] });
    const removeCalls: string[] = [];
    const remove = (_config: ForgejoConfig, name: string) => {
      removeCalls.push(name);
      return Promise.reject(new Error("must not delete"));
    };
    const counts = await deleteForgejoRepositoriesSynchronously(
      client,
      config,
      [target("org/a"), target("org/b")],
      untouched,
      remove,
      () => Promise.reject(new Error("must not lock out"))
    );
    // org/a is held by a live claim, so it stays queued; org/b has no pending entry, so it was already archived.
    assertEquals(counts, { deleted: 0, queued: 1, skipped: 1 });
    assertEquals(log, ["find org/a", "claim 1", "find org/b"]);
    assertEquals(removeCalls, []);
  }
);

Deno.test("small batch: a repo with a recorded archive destination is left to the reconciler", async () => {
  const { client, log } = fakeSupabase([{ id: 1, repository: "org/a", archived_as: "archived-a" }]);
  const removed: string[] = [];
  const counts = await deleteForgejoRepositoriesSynchronously(
    client,
    config,
    [target("org/a")],
    untouched,
    (_config, name) => {
      removed.push(name);
      return Promise.resolve(false);
    },
    lockedOut
  );
  assertEquals(removed, []);
  assertEquals(counts, { deleted: 0, queued: 1, skipped: 0 });
  assertEquals(log, ["find org/a"]);
});

Deno.test("small batch: a failed delete stays queued and never throws", async () => {
  const { client, log } = fakeSupabase([{ id: 1, repository: "org/a" }]);
  const counts = await deleteForgejoRepositoriesSynchronously(
    client,
    config,
    [target("org/a")],
    untouched,
    () => Promise.reject(new Error("Forgejo 500")),
    lockedOut
  );
  assertEquals(counts, { deleted: 0, queued: 1, skipped: 0 });
  assertEquals(log, ["find org/a", "claim 1"]);
  const unconfigured = await deleteForgejoRepositoriesSynchronously(client, null, [target("org/a")], untouched);
  assertEquals(unconfigured, { deleted: 0, queued: 1, skipped: 0 });
});

Deno.test("small batch: failing to mark a deleted repo done still counts it deleted", async () => {
  const { client } = fakeSupabase([{ id: 1, repository: "org/a" }], { saveError: true });
  const counts = await deleteForgejoRepositoriesSynchronously(
    client,
    config,
    [target("org/a")],
    untouched,
    () => Promise.resolve(true),
    lockedOut
  );
  assertEquals(counts, { deleted: 1, queued: 0, skipped: 0 });
});

Deno.test("small batch: a repo pushed to since the preflight is released for archiving, not deleted", async () => {
  for (const recheck of [() => Promise.resolve(false), () => Promise.reject(new Error("Forgejo 500"))]) {
    const { client, log } = fakeSupabase([{ id: 1, repository: "org/a" }]);
    const removed: string[] = [];
    const counts = await deleteForgejoRepositoriesSynchronously(
      client,
      config,
      [target("org/a")],
      recheck,
      (_c, n) => {
        removed.push(n);
        return Promise.resolve(true);
      },
      lockedOut
    );
    assertEquals(removed, []);
    assertEquals(counts, { deleted: 0, queued: 1, skipped: 0 });
    assertEquals(log, ["find org/a", "claim 1", "done 1 claimed_at if claim claim-1 pending true"]);
  }
});

Deno.test("recheck: student repos are compared with the preflight's baseline again; the handout is not", async () => {
  const { reads } = fakeReads({
    "org/handout": ["h2:v2", "h1:v1"],
    "org/generated": ["g1:v2"],
    "org/pushed": ["s1:v9", "g1:v2"]
  });
  const baseline = baselineOf(reads, ["h2", "h1"]);
  const repos = [
    { repository: "org/Generated", synced_handout_sha: null },
    { repository: "org/pushed", synced_handout_sha: null },
    { repository: "org/gone", synced_handout_sha: null }
  ];
  const recheck = forgejoUntouchedRecheck(config, baseline, repos, reads);
  assertEquals(await recheck(target("org/generated")), true);
  assertEquals(await recheck(target("org/gone")), true);
  assertEquals(await recheck(target("org/pushed")), false);
  assertEquals(await recheck(target("org/handout", "template")), true);
  assertEquals(await recheck(target("org/unchecked")), false);
  assertEquals(await forgejoUntouchedRecheck(config, null, repos, reads)(target("org/generated")), false);
  assertEquals(await forgejoUntouchedRecheck(null, baseline, repos, reads)(target("org/generated")), false);
});

Deno.test("listRefTips: every branch and tag with the commit it points at, null for a missing repo", async () => {
  const calls: string[] = [];
  const answering = forgejoRouting(
    {
      "GET /repos/org/r/branches?page=1&limit=50": json([{ name: "main", commit: { id: "g1" } }, { name: "wip" }], {
        "X-Total-Count": "2"
      }),
      // An annotated tag: `id` is the tag object, `commit.sha` the commit it points at.
      "GET /repos/org/r/tags?page=1&limit=50": json([{ name: "v1", id: "tagobj", commit: { sha: "c1" } }], {
        "X-Total-Count": "1"
      })
    },
    calls
  );
  assertEquals(await listRefTips(answering, "org/r"), [
    { ref: "refs/heads/main", sha: "g1" },
    { ref: "refs/heads/wip", sha: "" },
    { ref: "refs/tags/v1", sha: "c1" }
  ]);
  assertEquals(calls, ["GET /repos/org/r/branches?page=1&limit=50", "GET /repos/org/r/tags?page=1&limit=50"]);
  assertEquals(await listRefTips(forgejoAnswering(404, "{}"), "org/r"), null);
  await assertRejects(() => listRefTips(forgejoAnswering(500, "{}"), "org/r"));
});

Deno.test(
  "Forgejo refs rule: each branch and tag must point at a checked default-branch, handout or synced commit",
  () => {
    const { reads } = fakeReads({ "org/handout": ["h2", "h1"] });
    const baseline = baselineOf(reads, ["h2", "h1"]);
    const main = ["g1"];
    const at = (sha: string, ref = "refs/heads/other") => [
      { ref: "refs/heads/main", sha: "g1" },
      { ref, sha }
    ];
    assertEquals(forgejoRefsHaveOnlyCheckedCommits(null, main, baseline, null), true);
    assertEquals(forgejoRefsHaveOnlyCheckedCommits(at("g1"), main, baseline, null), true);
    assertEquals(forgejoRefsHaveOnlyCheckedCommits(at("h1", "refs/tags/v1"), main, baseline, null), true);
    assertEquals(forgejoRefsHaveOnlyCheckedCommits(at("synced"), main, baseline, "synced"), true);
    assertEquals(forgejoRefsHaveOnlyCheckedCommits(at("student"), main, baseline, null), false);
    assertEquals(forgejoRefsHaveOnlyCheckedCommits(at("student", "refs/tags/v1"), main, baseline, null), false);
    assertEquals(forgejoRefsHaveOnlyCheckedCommits(at(""), main, baseline, null), false);
  }
);

Deno.test(
  "Forgejo safety check: a generated repo with work on another branch or a tag refuses the delete",
  async () => {
    for (const ref of ["refs/heads/feature", "refs/tags/submitted"]) {
      const { reads } = fakeReads(
        { "org/handout": ["h1:v1"], "org/generated": ["g1:v1"] },
        { "org/generated": [{ ref, sha: "s1" }] }
      );
      await assertRejects(
        () =>
          assertForgejoRepositoriesHaveOnlyTemplateCommits(
            config,
            [{ repository: "org/generated", synced_handout_sha: null }],
            "org/handout",
            reads
          ),
        UserVisibleError,
        "org/generated has been modified beyond the template"
      );
    }
  }
);

Deno.test("Forgejo safety check: refs it can't read refuse rather than pass", async () => {
  const { reads } = fakeReads({ "org/handout": ["h1:v1"], "org/generated": ["g1:v1"] });
  await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/generated", synced_handout_sha: null }],
        "org/handout",
        { ...reads, refs: () => Promise.reject(new Error("500")) }
      ),
    UserVisibleError,
    "couldn't check org/generated"
  );
});

Deno.test("recheck: a branch pushed since the preflight keeps a generated repo from being deleted", async () => {
  const before = fakeReads({ "org/handout": ["h1:v1"], "org/generated": ["g1:v1"] });
  const baseline = baselineOf(before.reads, ["h1"]);
  const repos = [{ repository: "org/generated", synced_handout_sha: null }];
  assertEquals(await forgejoUntouchedRecheck(config, baseline, repos, before.reads)(target("org/generated")), true);
  const pushed = fakeReads(
    { "org/handout": ["h1:v1"], "org/generated": ["g1:v1"] },
    { "org/generated": [{ ref: "refs/heads/feature", sha: "s1" }] }
  );
  assertEquals(await forgejoUntouchedRecheck(config, baseline, repos, pushed.reads)(target("org/generated")), false);
});
