import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  deleteRepo,
  type ForgejoConfig,
  listRecentCommits,
  listRefTips,
  type RefTip
} from "../_shared/ForgejoWrapper.ts";
import { UserVisibleError } from "../_shared/HandlerUtils.ts";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import {
  assertForgejoRepositoriesHaveOnlyTemplateCommits,
  deleteForgejoRepositoriesSynchronously,
  forgejoRefsHaveOnlyCheckedCommits,
  forgejoUntouchedRecheck,
  handoutBaseline
} from "./forgejoCleanup.ts";
import type { GitHubRepoTarget } from "./repositoryCleanup.ts";

function forgejoAnswering(status: number, body: string, calls: string[] = []): ForgejoConfig {
  return {
    url: "https://git.example.edu",
    authorization: "Basic eA==",
    authSourceId: 1,
    fetch: (url, init) => {
      calls.push(`${init?.method} ${String(url).replace("https://git.example.edu/api/v1", "")}`);
      return Promise.resolve(new Response(status === 204 ? null : body, { status }));
    }
  };
}

Deno.test("listRecentCommits: newest first with trees, null for a missing repo, empty for an empty one", async () => {
  const calls: string[] = [];
  assertEquals(
    await listRecentCommits(
      forgejoAnswering(200, '[{"sha":"b","commit":{"tree":{"sha":"tb"}}},{"sha":"a"}]', calls),
      "org/r"
    ),
    [
      { sha: "b", tree: "tb" },
      { sha: "a", tree: null }
    ]
  );
  assertEquals(calls, ["GET /repos/org/r/commits?limit=100&stat=false&verification=false&files=false"]);
  assertEquals(await listRecentCommits(forgejoAnswering(404, "{}"), "org/r"), null);
  assertEquals(await listRecentCommits(forgejoAnswering(409, '{"message":"Git Repository is empty."}'), "org/r"), []);
  await assertRejects(() => listRecentCommits(forgejoAnswering(500, "{}"), "org/r"));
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

const config = forgejoAnswering(500, "{}");
/** "sha" or "sha:tree" per commit, newest first. A commit given without a tree gets a tree of its own. */
function summaries(list: string[]) {
  return list.map((entry) => {
    const [sha, tree] = entry.split(":");
    return { sha, tree: tree ?? `tree-of-${sha}` };
  });
}
function commits(map: Record<string, string[] | null | Error>) {
  return (_config: ForgejoConfig, repository: string) => {
    const value = map[repository];
    if (value instanceof Error) return Promise.reject(value);
    return Promise.resolve(value == null ? null : summaries(value));
  };
}
/** A repo's branches and tags: main at its newest commit (as `list` gives it), plus `extra`. Gone is null. */
function tips(list: typeof listRecentCommits, extra: Record<string, RefTip[]> = {}) {
  return async (c: ForgejoConfig, repository: string) => {
    const found = await list(c, repository);
    if (found === null) return null;
    const main = found.length > 0 ? [{ ref: "refs/heads/main", sha: found[0].sha }] : [];
    return [...main, ...(extra[repository] ?? [])];
  };
}

Deno.test("Forgejo safety check: only a known commit, or history from the handout, passes", async () => {
  const list = commits({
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
    list,
    tips(list)
  );
});

Deno.test("Forgejo safety check: a repo generated from the handout passes even though its commit is new", async () => {
  // Forgejo's generate-from-template writes one new commit with the handout's tree; nothing records its sha.
  const list = commits({
    "org/handout": ["h2:t2", "h1:t1"],
    "org/generated": ["g1:t2"],
    "org/generated-earlier": ["g2:t1"],
    "org/group-generated": ["g3:t2"]
  });
  const baseline = await assertForgejoRepositoriesHaveOnlyTemplateCommits(
    config,
    [
      { repository: "org/generated", synced_handout_sha: null },
      { repository: "org/generated-earlier", synced_handout_sha: null },
      { repository: "org/group-generated", synced_handout_sha: null }
    ],
    "org/handout",
    list,
    tips(list)
  );
  assertEquals(baseline?.oldest, "h1");
});

Deno.test("Forgejo safety check: a push on top of the generated commit refuses the delete", async () => {
  for (const pushed of [
    ["student:t9", "g1:t2"],
    ["empty-commit:t2", "g1:t2"]
  ]) {
    const list = commits({ "org/handout": ["h1:t2"], "org/worked": pushed });
    await assertRejects(
      () =>
        assertForgejoRepositoriesHaveOnlyTemplateCommits(
          config,
          [{ repository: "org/worked", synced_handout_sha: null }],
          "org/handout",
          list,
          tips(list)
        ),
      UserVisibleError,
      "org/worked has been modified beyond the template"
    );
  }
});

Deno.test("Forgejo safety check: a student commit refuses the delete", async () => {
  const list = commits({ "org/handout": ["h1"], "org/worked": ["student", "g1"] });
  const error = await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/worked", synced_handout_sha: null }],
        "org/handout",
        list,
        tips(list)
      ),
    UserVisibleError
  );
  assertEquals(error.message.includes("org/worked has been modified beyond the template"), true);
});

Deno.test("Forgejo safety check: a repo or handout it can't read refuses rather than passes", async () => {
  for (const failing of ["org/handout", "org/student"]) {
    const list = commits({ "org/handout": ["h1"], "org/student": ["g1"], [failing]: new Error("500") });
    await assertRejects(
      () =>
        assertForgejoRepositoriesHaveOnlyTemplateCommits(
          config,
          [{ repository: "org/student", synced_handout_sha: null }],
          "org/handout",
          list,
          tips(list)
        ),
      UserVisibleError,
      "couldn't"
    );
  }
});

Deno.test("Forgejo safety check: no repos skips checks, but missing handout refuses", async () => {
  const list = () => Promise.reject(new Error("must not be called"));
  await assertForgejoRepositoriesHaveOnlyTemplateCommits(config, [], "org/handout", list);
  await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/a", synced_handout_sha: null }],
        null,
        list
      ),
    UserVisibleError,
    "no Forgejo handout"
  );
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

const target = (fullName: string, kind: GitHubRepoTarget["kind"] = "student"): GitHubRepoTarget => {
  const [org, repo] = fullName.split("/");
  return { kind, org, repo, fullName };
};

Deno.test("small batch: each queued repo is claimed, deleted, then marked done", async () => {
  const { client, log } = fakeSupabase([
    { id: 1, repository: "org/a" },
    { id: 2, repository: "org/handout" }
  ]);
  const deleted: string[] = [];
  const counts = await deleteForgejoRepositoriesSynchronously(
    client,
    config,
    [target("org/A"), target("org/handout", "template")],
    untouched,
    (_c, name) => {
      deleted.push(name);
      return Promise.resolve(name !== "org/handout");
    }
  );
  assertEquals(counts, { deleted: 1, queued: 0, skipped: 1 });
  assertEquals(deleted, ["org/a", "org/handout"]);
  assertEquals(log, [
    "find org/a",
    "claim 1",
    "done 1 archived_at if claim claim-1 pending true",
    "find org/handout",
    "claim 2",
    "done 2 archived_at if claim claim-2 pending true"
  ]);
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
      remove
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
    }
  );
  assertEquals(removed, []);
  assertEquals(counts, { deleted: 0, queued: 1, skipped: 0 });
  assertEquals(log, ["find org/a"]);
});

Deno.test("small batch: a failed delete stays queued and never throws", async () => {
  const { client, log } = fakeSupabase([{ id: 1, repository: "org/a" }]);
  const counts = await deleteForgejoRepositoriesSynchronously(client, config, [target("org/a")], untouched, () =>
    Promise.reject(new Error("Forgejo 500"))
  );
  assertEquals(counts, { deleted: 0, queued: 1, skipped: 0 });
  assertEquals(log, ["find org/a", "claim 1"]);
  const unconfigured = await deleteForgejoRepositoriesSynchronously(client, null, [target("org/a")], untouched);
  assertEquals(unconfigured, { deleted: 0, queued: 1, skipped: 0 });
});

Deno.test("small batch: failing to mark a deleted repo done still counts it deleted", async () => {
  const { client } = fakeSupabase([{ id: 1, repository: "org/a" }], { saveError: true });
  const counts = await deleteForgejoRepositoriesSynchronously(client, config, [target("org/a")], untouched, () =>
    Promise.resolve(true)
  );
  assertEquals(counts, { deleted: 1, queued: 0, skipped: 0 });
});

Deno.test("Forgejo safety check: a single commit with files that aren't the handout's fails closed", async () => {
  await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/student", synced_handout_sha: null }],
        "org/handout",
        commits({ "org/handout": ["h1"], "org/student": ["rewritten"] })
      ),
    UserVisibleError
  );
});

Deno.test("Forgejo safety check: preflight runs concurrently with a five-request bound", async () => {
  let active = 0;
  let peak = 0;
  let checked = 0;
  await assertForgejoRepositoriesHaveOnlyTemplateCommits(
    config,
    Array.from({ length: 13 }, (_, i) => ({ repository: `org/r${i}`, synced_handout_sha: null })),
    "org/handout",
    async (_config, name) => {
      if (name === "org/handout") return summaries(["h1"]);
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      checked++;
      return summaries(["h1"]);
    },
    () => Promise.resolve([{ ref: "refs/heads/main", sha: "h1" }])
  );
  assertEquals(peak, 5);
  assertEquals(checked, 13);
});

Deno.test("small batch: a repo pushed to since the preflight is released for archiving, not deleted", async () => {
  for (const recheck of [() => Promise.resolve(false), () => Promise.reject(new Error("Forgejo 500"))]) {
    const { client, log } = fakeSupabase([{ id: 1, repository: "org/a" }]);
    const removed: string[] = [];
    const counts = await deleteForgejoRepositoriesSynchronously(client, config, [target("org/a")], recheck, (_c, n) => {
      removed.push(n);
      return Promise.resolve(true);
    });
    assertEquals(removed, []);
    assertEquals(counts, { deleted: 0, queued: 1, skipped: 0 });
    // The claim is cleared (filtered on its own token) so the reconciler's next pass archives the repo.
    assertEquals(log, ["find org/a", "claim 1", "done 1 claimed_at if claim claim-1 pending true"]);
  }
});

Deno.test("recheck: student repos are compared with the preflight's baseline again; the handout is not", async () => {
  const baseline = handoutBaseline(summaries(["h2:t2", "h1:t1"]));
  const repos = [
    { repository: "org/Generated", synced_handout_sha: null },
    { repository: "org/pushed", synced_handout_sha: null },
    { repository: "org/gone", synced_handout_sha: null }
  ];
  const list = commits({ "org/generated": ["g1:t2"], "org/pushed": ["s1:t9", "g1:t2"], "org/handout": new Error("x") });
  const recheck = forgejoUntouchedRecheck(config, baseline, repos, list, tips(list));
  assertEquals(await recheck(target("org/generated")), true);
  assertEquals(await recheck(target("org/gone")), true);
  assertEquals(await recheck(target("org/pushed")), false);
  assertEquals(await recheck(target("org/handout", "template")), true);
  // A student repo the preflight never checked is never deleted outright.
  assertEquals(await recheck(target("org/unchecked")), false);
  // Nor is anything when the preflight had no baseline, or Forgejo isn't configured.
  assertEquals(await forgejoUntouchedRecheck(config, null, repos, list)(target("org/generated")), false);
  assertEquals(await forgejoUntouchedRecheck(null, baseline, repos, list)(target("org/generated")), false);
});

Deno.test("listRefTips: every branch and tag with the commit it points at, null for a missing repo", async () => {
  const calls: string[] = [];
  const answers: Record<string, () => Response> = {
    "/repos/org/r/branches?page=1&limit=50": () =>
      new Response('[{"name":"main","commit":{"id":"g1"}},{"name":"wip"}]', { headers: { "X-Total-Count": "2" } }),
    "/repos/org/r/tags?page=1&limit=50": () =>
      new Response('[{"name":"v1","id":"tagobj","commit":{"sha":"c1"}}]', { headers: { "X-Total-Count": "1" } })
  };
  const answering: ForgejoConfig = {
    ...config,
    fetch: (url) => {
      const path = String(url).replace(`${config.url}/api/v1`, "");
      calls.push(path);
      return Promise.resolve(answers[path]?.() ?? new Response("{}", { status: 404 }));
    }
  };
  assertEquals(await listRefTips(answering, "org/r"), [
    { ref: "refs/heads/main", sha: "g1" },
    // A tip Forgejo gives without a commit is kept with an empty sha, which never passes the check.
    { ref: "refs/heads/wip", sha: "" },
    // An annotated tag is given by its commit, not the tag object.
    { ref: "refs/tags/v1", sha: "c1" }
  ]);
  assertEquals(calls, ["/repos/org/r/branches?page=1&limit=50", "/repos/org/r/tags?page=1&limit=50"]);
  assertEquals(await listRefTips(forgejoAnswering(404, "{}"), "org/r"), null);
  await assertRejects(() => listRefTips(forgejoAnswering(500, "{}"), "org/r"));
});

Deno.test(
  "Forgejo refs rule: each branch and tag must point at a checked default-branch, handout or synced commit",
  () => {
    const baseline = handoutBaseline(summaries(["h2:t2", "h1:t1"]));
    const main = summaries(["g1:t2"]);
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
    // The default branch holds only the generated commit, so it alone would pass; deleting the repo would lose s1.
    for (const ref of ["refs/heads/feature", "refs/tags/submitted"]) {
      const list = commits({ "org/handout": ["h1:t1"], "org/generated": ["g1:t1"] });
      await assertRejects(
        () =>
          assertForgejoRepositoriesHaveOnlyTemplateCommits(
            config,
            [{ repository: "org/generated", synced_handout_sha: null }],
            "org/handout",
            list,
            tips(list, { "org/generated": [{ ref, sha: "s1" }] })
          ),
        UserVisibleError,
        "org/generated has been modified beyond the template"
      );
    }
  }
);

Deno.test("Forgejo safety check: refs it can't read refuse rather than pass", async () => {
  const list = commits({ "org/handout": ["h1:t1"], "org/generated": ["g1:t1"] });
  await assertRejects(
    () =>
      assertForgejoRepositoriesHaveOnlyTemplateCommits(
        config,
        [{ repository: "org/generated", synced_handout_sha: null }],
        "org/handout",
        list,
        () => Promise.reject(new Error("500"))
      ),
    UserVisibleError,
    "couldn't check org/generated"
  );
});

Deno.test("recheck: a branch pushed since the preflight keeps a generated repo from being deleted", async () => {
  const baseline = handoutBaseline(summaries(["h1:t1"]));
  const repos = [{ repository: "org/generated", synced_handout_sha: null }];
  const list = commits({ "org/generated": ["g1:t1"] });
  assertEquals(await forgejoUntouchedRecheck(config, baseline, repos, list, tips(list))(target("org/generated")), true);
  const pushed = tips(list, { "org/generated": [{ ref: "refs/heads/feature", sha: "s1" }] });
  assertEquals(await forgejoUntouchedRecheck(config, baseline, repos, list, pushed)(target("org/generated")), false);
});
