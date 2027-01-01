import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import { IllegalArgumentError, NotFoundError, SecurityError } from "../_shared/HandlerUtils.ts";
import {
  getRepositoryHeadInfo,
  type HeadInfoDeps,
  MAX_MESSAGE_LENGTH,
  MAX_REPOSITORIES,
  MAX_REPOSITORY_IDS,
  type ProviderLookupError,
  type RepositoryRow
} from "./headInfo.ts";

// ForgejoWrapper's own error, as the real lookup throws it.
const { ForgejoStatusError } = await import("../_shared/ForgejoWrapper.ts");

const COURSE = 5;
const ASSIGNMENT = 50;
const sha = (c: string) => c.repeat(40);

const row = (id: number, over: Partial<RepositoryRow> = {}): RepositoryRow => ({
  id,
  repository: `org/repo-${id}`,
  git_provider: "github",
  is_github_ready: true,
  provisioning_base_sha: sha("b"),
  synced_repo_sha: sha("c"),
  desired_handout_sha: sha("d"),
  ...over
});

/** Repositories `rows` of the course's assignment. Every head is `sha("a")`. */
function fake(rows: RepositoryRow[], over: Partial<HeadInfoDeps> = {}) {
  const calls: string[] = [];
  const errors: number[] = [];
  const head = { branch: "trunk", sha: sha("a") };
  const commit = { message: "Finish part 2\n\nDetails", committedAt: "2026-12-01T10:00:00Z" };
  const deps: HeadInfoDeps = {
    authenticate(authHeader) {
      if (authHeader === null) return Promise.reject(new SecurityError("Authorization header required"));
      return Promise.resolve("user-1");
    },
    privileges: () => Promise.resolve([{ class_id: COURSE, role: "instructor" }]),
    repositories(course, assignment, ids) {
      calls.push("load");
      const here = course === COURSE && assignment === ASSIGNMENT;
      // Not in the order they were asked for, as the database may answer.
      return Promise.resolve(here ? rows.filter((r) => ids.includes(r.id)).reverse() : []);
    },
    githubHead(repository) {
      calls.push(`github ${repository}`);
      return Promise.resolve(head);
    },
    forgejoHead(repository) {
      calls.push(`forgejo ${repository}`);
      return Promise.resolve(head);
    },
    githubCommit: () => Promise.resolve(commit),
    forgejoCommit: () => Promise.resolve(commit),
    onError: (failure) => errors.push(failure.details.repository_id),
    e2e: false,
    ...over
  };
  const run = (body: Record<string, unknown> = {}) =>
    getRepositoryHeadInfo(
      () =>
        Promise.resolve({
          course_id: COURSE,
          assignment_id: ASSIGNMENT,
          repository_ids: rows.map((r) => r.id),
          ...body
        }),
      "Bearer token",
      deps,
      new Sentry.Scope()
    );
  return { calls, errors, run };
}

const found = {
  is_github_ready: true,
  default_branch: "trunk",
  head_sha: sha("a"),
  head_commit_message: "Finish part 2",
  head_committed_at: "2026-12-01T10:00:00Z",
  is_diverged_from_handout: true,
  metadata_warning: null,
  error: null
};
const nothing = {
  default_branch: null,
  head_sha: null,
  head_commit_message: null,
  head_committed_at: null,
  is_diverged_from_handout: null,
  metadata_warning: null,
  error: null
};

Deno.test("GitHub and Forgejo repositories have the same shape, in the order asked for", async () => {
  const { calls, run } = fake([row(1), row(2, { git_provider: "forgejo", repository: "course/repo-2" })]);
  assertEquals(await run({ repository_ids: [2, 1] }), {
    repositories: [
      { repository_id: 2, repository: "course/repo-2", git_provider: "forgejo", ...found },
      { repository_id: 1, repository: "org/repo-1", git_provider: "github", ...found }
    ]
  });
  assertEquals(calls, ["load", "forgejo course/repo-2", "github org/repo-1"]);
});

Deno.test("a GitHub repository that isn't ready has no head and is not looked up", async () => {
  const { calls, run } = fake([row(1, { is_github_ready: false }), row(2)]);
  const { repositories } = await run();
  assertEquals(repositories[0], {
    repository_id: 1,
    repository: "org/repo-1",
    git_provider: "github",
    is_github_ready: false,
    ...nothing
  });
  assertEquals(repositories[1].head_sha, sha("a"));
  assertEquals(calls, ["load", "github org/repo-2"]);
});

Deno.test(
  "a Forgejo repository that isn't ready is looked up, because it may only wait for new members' access",
  async () => {
    const waiting = row(1, { git_provider: "forgejo", is_github_ready: false });
    const { calls, run } = fake([waiting]);
    const [info] = (await run()).repositories;
    assertEquals(info, {
      repository_id: 1,
      repository: "org/repo-1",
      git_provider: "forgejo",
      ...found,
      is_github_ready: false
    });
    assertEquals(calls, ["load", "forgejo org/repo-1"]);
  }
);

for (const [what, ready, status, error] of [
  ["isn't ready and doesn't exist yet has no head, which is no error", false, 404, null],
  ["isn't ready and can't be read is an error", false, 502, "The repository could not be read from the git host"],
  ["is ready and is gone is an error", true, 404, "The repository could not be read from the git host"]
] as const) {
  Deno.test(`a Forgejo repository that ${what}`, async () => {
    const { errors, run } = fake([row(1, { git_provider: "forgejo", is_github_ready: ready })], {
      forgejoHead: () => Promise.reject(new ForgejoStatusError("Forgejo repo lookup failed", status))
    });
    const [info] = (await run()).repositories;
    assertEquals([info.default_branch, info.head_sha, info.error], [null, null, error]);
    assertEquals(errors, error === null ? [] : [1]);
  });
}

for (const git_provider of ["github", "forgejo"]) {
  Deno.test(`${git_provider}: a head whose commit can't be read is still a head`, async () => {
    const fail = () => Promise.reject(new Error("rate limited, secret detail"));
    const { errors, run } = fake([row(1, { git_provider })], { githubCommit: fail, forgejoCommit: fail });
    assertEquals((await run()).repositories[0], {
      repository_id: 1,
      repository: "org/repo-1",
      git_provider,
      ...found,
      head_commit_message: null,
      head_committed_at: null,
      metadata_warning: "The message and date of the latest commit could not be read"
    });
    assertEquals(errors, [1]);
  });
}

Deno.test("only the start of a commit message's first line is returned", async () => {
  const messages: [string | null, string | null][] = [
    ["x".repeat(5000), "x".repeat(MAX_MESSAGE_LENGTH)],
    ["🎓".repeat(MAX_MESSAGE_LENGTH + 5) + "\nmore", "🎓".repeat(MAX_MESSAGE_LENGTH)],
    ["short\nmore", "short"],
    ["", ""],
    [null, null]
  ];
  for (const [message, expected] of messages) {
    const { run } = fake([row(1)], { githubCommit: () => Promise.resolve({ message, committedAt: null }) });
    assertEquals((await run()).repositories[0].head_commit_message, expected);
  }
});

Deno.test("an empty repository has no head", async () => {
  const { run } = fake([row(1)], { githubHead: () => Promise.resolve(null) });
  const [info] = (await run()).repositories;
  assertEquals([info.head_sha, info.is_diverged_from_handout, info.error], [null, null, null]);
});

Deno.test("a failed lookup is reported for its repository only", async () => {
  const { errors, run } = fake([row(1), row(2, { git_provider: "forgejo" })], {
    githubHead: () => Promise.reject(new Error("404 secret detail"))
  });
  const { repositories } = await run();
  assertEquals(
    [repositories[0].head_sha, repositories[0].error],
    [null, "The repository could not be read from the git host"]
  );
  assertEquals([repositories[1].head_sha, repositories[1].error], [sha("a"), null]);
  assertEquals(errors, [1]);
});

for (const [who, privileges, allowed] of [
  ["an instructor of the course", [{ class_id: COURSE, role: "instructor" }], true],
  ["a platform administrator who isn't in the course", [{ class_id: 0, role: "admin" }], true],
  ["a student", [{ class_id: COURSE, role: "student" }], false],
  ["a grader", [{ class_id: COURSE, role: "grader" }], false],
  ["an instructor of another course", [{ class_id: 6, role: "instructor" }], false],
  ["someone without a role", [], false]
] as const) {
  Deno.test(`${who} is ${allowed ? "allowed" : "refused before anything is loaded"}`, async () => {
    const { calls, run } = fake([row(1)], { privileges: () => Promise.resolve([...privileges]) });
    if (allowed) {
      assertEquals((await run()).repositories.length, 1);
    } else {
      await assertRejects(run, SecurityError);
      assertEquals(calls, []);
    }
  });
}

Deno.test("the body is not read for somebody who isn't signed in", async () => {
  let reads = 0;
  const deps = {
    authenticate: () => Promise.reject(new SecurityError("User not found"))
  } as unknown as HeadInfoDeps;
  const readBody = () => {
    reads++;
    return Promise.resolve({});
  };
  await assertRejects(() => getRepositoryHeadInfo(readBody, null, deps, new Sentry.Scope()), SecurityError);
  assertEquals(reads, 0);
});

Deno.test("one repository of another course or assignment refuses the whole request", async () => {
  const { calls, run } = fake([row(1)]);
  await assertRejects(() => run({ repository_ids: [1, 99] }), NotFoundError);
  await assertRejects(() => run({ assignment_id: 51 }), NotFoundError);
  assertEquals(calls, ["load", "load"]);
});

Deno.test("a batch is limited, not counting repeats", async () => {
  const rows = Array.from({ length: MAX_REPOSITORIES }, (_, i) => row(i + 1));
  const { calls, run } = fake(rows);
  const ids = rows.map((r) => r.id);
  assertEquals((await run({ repository_ids: [...ids, 1] })).repositories.length, MAX_REPOSITORIES);
  calls.length = 0;
  await assertRejects(() => run({ repository_ids: [...ids, 101] }), IllegalArgumentError);
  assertEquals(calls, []);
});

Deno.test("a list that is too long is refused before its ids are looked at", async () => {
  const { calls, run } = fake([row(1)]);
  const repeats = Array.from({ length: MAX_REPOSITORY_IDS }, () => 1);
  assertEquals((await run({ repository_ids: repeats })).repositories.length, 1);
  calls.length = 0;
  let looked = 0;
  const tooMany = [...repeats, 1];
  Object.defineProperty(tooMany, 0, { get: () => (looked++, 1) });
  await assertRejects(() => run({ repository_ids: tooMany }), IllegalArgumentError);
  assertEquals([looked, calls], [0, []]);
});

Deno.test("malformed requests are refused", async () => {
  const { calls, run } = fake([row(1)]);
  for (const body of [
    { course_id: "5" },
    { course_id: 0 },
    { assignment_id: null },
    { assignment_id: 1.5 },
    { repository_ids: [] },
    { repository_ids: 1 },
    { repository_ids: ["1"] },
    { repository_ids: [-1] }
  ]) {
    await assertRejects(() => run(body), IllegalArgumentError);
  }
  assertEquals(calls, []);
});

for (const [name, over, diverged] of [
  ["the commit it was made with", { provisioning_base_sha: sha("a") }, false],
  ["a commit of the handout, in a fork", { desired_handout_sha: sha("a") }, false],
  ["the last handout sync, which can include the students' commits", { synced_repo_sha: sha("a") }, true],
  ["another commit", {}, true],
  ["a commit, when nothing is known", { provisioning_base_sha: null, desired_handout_sha: null }, true]
] as const) {
  Deno.test(`a head that is ${name} is ${diverged ? "" : "not "}diverged`, async () => {
    const { run } = fake([row(1, over)]);
    assertEquals((await run()).repositories[0].is_diverged_from_handout, diverged);
  });
}

Deno.test(
  "in end-to-end tests, a GitHub repository that doesn't exist is at the commit the database knows",
  async () => {
    const rows = [
      row(1),
      row(2, { synced_repo_sha: null }),
      row(3, { synced_repo_sha: null, provisioning_base_sha: null }),
      row(4, { git_provider: "forgejo" })
    ];
    const nowhere = { githubHead: () => Promise.resolve(null), forgejoHead: () => Promise.resolve(null) };
    const heads = async (over: Partial<HeadInfoDeps>) =>
      (await fake(rows, over).run()).repositories.map((r) => r.head_sha);
    assertEquals(await heads({ ...nowhere, e2e: true }), [sha("c"), sha("b"), null, null]);
    assertEquals(await heads({ ...nowhere, e2e: false }), [null, null, null, null]);
    assertEquals(await heads({ e2e: true }), [sha("a"), sha("a"), sha("a"), sha("a")]);
  }
);

Deno.test("what is reported about a failed lookup names no repository, branch or commit", async () => {
  const secrets = ["cs101/hw1-alice-secret", "alice-secret", "feature/alice-branch", "my private message", "ghp_token"];
  const leak = `GET /repos/${secrets[0]}/branches/${secrets[2]} failed: ${secrets[3]} ${secrets[4]}`;
  const thrown = (status?: number) =>
    Object.assign(new Error(leak, { cause: new Error(leak) }), { status, request: { url: leak }, response: leak });
  const reject = (status?: number) => () => Promise.reject(thrown(status));
  const reported: ProviderLookupError[] = [];
  const onError = (failure: ProviderLookupError) => void reported.push(failure);
  const rows = [row(1, { repository: secrets[0] }), row(2, { repository: secrets[0], git_provider: "forgejo" })];
  await fake(rows, {
    onError,
    githubHead: reject(403),
    forgejoHead: () => Promise.reject(new ForgejoStatusError(leak, 502))
  }).run();
  await fake(rows, { onError, githubCommit: reject(), forgejoCommit: () => Promise.reject(leak) }).run();
  const byOrder = reported.map((failure) => failure.details);
  assertEquals(
    byOrder.sort((a, b) => a.operation.localeCompare(b.operation) || a.repository_id - b.repository_id),
    [
      { repository_id: 1, operation: "commit", provider: "github", status: null },
      { repository_id: 2, operation: "commit", provider: "forgejo", status: null },
      { repository_id: 1, operation: "default_branch_head", provider: "github", status: 403 },
      { repository_id: 2, operation: "default_branch_head", provider: "forgejo", status: 502 }
    ]
  );
  for (const failure of reported) {
    assertEquals(failure.cause, undefined);
    // All that console.error and Sentry can see of it.
    const visible = Deno.inspect(failure, { depth: 10, showHidden: true }) + failure.stack + JSON.stringify(failure);
    for (const secret of secrets) assertEquals(visible.includes(secret), false, secret);
  }
});

Deno.test("the Sentry envelope of a failed lookup has no repository or branch in it, also not in a fetch", async () => {
  // Put together here, because the SDK adds the source lines around a stack frame to the event.
  const names = { org: ["cs", "7302"].join(""), repo: ["lab4", "zoe"].join("-"), branch: ["zoe", "draft"].join("-") };
  const [repository, branch] = [`${names.org}/${names.repo}`, `feature/${names.branch}`];
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  const realUrl = Deno.env.get("SUPABASE_URL");
  Deno.env.set("SUPABASE_URL", "https://db.example.invalid");
  // Before Sentry.init, which wraps the fetch it finds.
  globalThis.fetch = () => Promise.resolve(new Response(null, { status: 503 }));
  Sentry.init({
    dsn: "https://publickey@sentry.example.invalid/1",
    integrations: [],
    transport: () => ({
      send: (envelope: unknown) => {
        sent.push(JSON.stringify(envelope));
        return Promise.resolve({ statusCode: 200 });
      },
      flush: () => Promise.resolve(true)
    })
  });
  const lookup = (api: string) => async () => {
    const { status } = await fetch(`${api}/repos/${repository}/branches/${encodeURIComponent(branch)}?page=1`);
    throw new ForgejoStatusError(`GET ${repository} ${branch}`, status);
  };
  try {
    await fetch("https://db.example.invalid/rest/v1/user_privileges?user_id=eq.1");
    await fake([row(1, { repository }), row(2, { repository, git_provider: "forgejo" })], {
      onError: (failure) => void Sentry.captureException(failure, new Sentry.Scope()),
      githubHead: lookup("https://api.github.example.invalid"),
      forgejoHead: lookup("https://git.example.invalid/api/v1")
    }).run();
    await Sentry.flush(2000);
    assertEquals(sent.length, 2);
    for (const name of Object.values(names)) {
      const at = sent.join().indexOf(name);
      assertEquals(at, -1, `${name} reached the envelope: ${sent.join().slice(Math.max(0, at - 200), at + 100)}`);
    }
    // The requests themselves are still there, and our own paths.
    const last = sent[1];
    for (const url of [
      "https://db.example.invalid/rest/v1/user_privileges",
      "https://api.github.example.invalid/[redacted]",
      "https://git.example.invalid/[redacted]"
    ]) {
      assertEquals(last.includes(`"url":"${url}"`), true, `${url} is missing from ${last}`);
    }
  } finally {
    await Sentry.close();
    globalThis.fetch = realFetch;
    if (realUrl === undefined) Deno.env.delete("SUPABASE_URL");
    else Deno.env.set("SUPABASE_URL", realUrl);
  }
});
