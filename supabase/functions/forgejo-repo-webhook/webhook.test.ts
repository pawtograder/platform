/**
 * Unit tests for forgejo-repo-webhook: signature verification, payload conversion, and the
 * provider-scoped push handling.
 *
 * Run from supabase/functions:  deno test --no-check --allow-read --allow-env --allow-net forgejo-repo-webhook/
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { RepoPush } from "../_shared/RepoPush.ts";
import { fakeSupabase, repositoryRow } from "../_shared/RepoPushFakeClient.ts";
import type { ForgejoPushDeps, ForgejoPushPayload } from "./webhook.ts";
import type { PushDirectPush } from "../_shared/PushDirectSubmission.ts";
import type { ForgejoActionRun } from "./actionRun.ts";
import { actionRunPayload } from "./actionRunFixture.ts";

// webhook.ts reaches GitHubWrapper (through the push-direct submission code), which builds a GitHub
// App at import time and needs a non-empty private key.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { fromForgejoPush, handleForgejoPush, handleForgejoWebhook, verifyForgejoSignature } = await import(
  "./webhook.ts"
);

const SECRET = "test-webhook-secret";
const FORGEJO_URL = "http://127.0.0.1:3100";
const HEAD = "d9eb975102fb245857b4b4f7165062854958d9bf";
const PARENT = "0d037515c284fb0f7c5fea3fd3412d15f7ee997a";

/**
 * A push from Forgejo 15.0.9, trimmed. Forgejo lists the newest commit first. It keeps fields the
 * handler doesn't read, so it is built untyped and checked against ForgejoPushPayload on return.
 */
function forgejoPayload(): ForgejoPushPayload {
  const author = { name: "Alex Kim", email: "alex@forgejo.e2e.test", username: "alex" };
  const head = {
    id: HEAD,
    message: "Finish part 1 #submit\n",
    url: `${FORGEJO_URL}/cs101/hw1-alex/commit/${HEAD}`,
    author,
    committer: author,
    timestamp: "2026-11-09T11:53:33-05:00",
    added: [],
    removed: [],
    modified: ["NOTES.md"]
  };
  const payload = {
    ref: "refs/heads/main",
    before: "ac9fbc2cdcf250451cc21e089b4d3dacbe4f4e10",
    after: HEAD,
    compare_url: `${FORGEJO_URL}/cs101/hw1-alex/compare/ac9fbc2cdcf250451cc21e089b4d3dacbe4f4e10...${HEAD}`,
    commits: [
      head,
      { ...head, id: PARENT, message: "Start part 1\n", added: ["NOTES.md"], removed: null, modified: [] }
    ],
    total_commits: 2,
    head_commit: head,
    repository: {
      id: 1,
      name: "hw1-alex",
      full_name: "cs101/hw1-alex",
      html_url: `${FORGEJO_URL}/cs101/hw1-alex`,
      default_branch: "main",
      private: true
    },
    pusher: { id: 2, login: "alex", username: "alex", full_name: "" },
    sender: { id: 2, login: "alex", username: "alex", full_name: "" }
  };
  return payload;
}

async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

const bytes = (s: string) => new TextEncoder().encode(s);

Deno.test("verifyForgejoSignature accepts the HMAC-SHA256 of the body under the secret", async () => {
  const body = JSON.stringify(forgejoPayload());
  const signature = await sign(SECRET, body);
  assert(await verifyForgejoSignature(SECRET, bytes(body), signature));
  assert(await verifyForgejoSignature(SECRET, bytes(body), signature.toUpperCase()));
});

Deno.test("verifyForgejoSignature rejects a wrong secret, a missing header and a tampered body", async () => {
  const body = JSON.stringify(forgejoPayload());
  const signature = await sign(SECRET, body);
  assert(!(await verifyForgejoSignature(SECRET, bytes(body), await sign("other-secret", body))));
  assert(!(await verifyForgejoSignature(SECRET, bytes(body), null)));
  assert(!(await verifyForgejoSignature(SECRET, bytes(body), "")));
  assert(!(await verifyForgejoSignature(SECRET, bytes(body.replace("part 1", "part 2")), signature)));
  // An unset secret never verifies, whatever the signature.
  assert(!(await verifyForgejoSignature("", bytes(body), signature)));
});

Deno.test("verifyForgejoSignature rejects malformed and wrong-length hex", async () => {
  const body = JSON.stringify(forgejoPayload());
  const signature = await sign(SECRET, body);
  for (const bad of [
    signature.slice(0, 63),
    signature + "0",
    signature.slice(0, 62),
    `sha256=${signature}`,
    signature.slice(0, 63) + "g",
    "not-hex",
    signature.slice(0, 40)
  ]) {
    assert(!(await verifyForgejoSignature(SECRET, bytes(body), bad)), bad);
  }
});

Deno.test("fromForgejoPush lists commits oldest first, without git's trailing newline", () => {
  assertEquals(fromForgejoPush(forgejoPayload()), {
    provider: "forgejo",
    repository: "cs101/hw1-alex",
    ref: "refs/heads/main",
    after: HEAD,
    defaultBranch: "main",
    headCommit: {
      id: HEAD,
      message: "Finish part 1 #submit",
      timestamp: "2026-11-09T11:53:33-05:00",
      author: { name: "Alex Kim" },
      removed: []
    },
    commits: [
      {
        id: PARENT,
        message: "Start part 1",
        timestamp: "2026-11-09T11:53:33-05:00",
        author: { name: "Alex Kim" },
        removed: []
      },
      {
        id: HEAD,
        message: "Finish part 1 #submit",
        timestamp: "2026-11-09T11:53:33-05:00",
        author: { name: "Alex Kim" },
        removed: []
      }
    ],
    totalCommits: 2,
    pusherName: "alex",
    before: "ac9fbc2cdcf250451cc21e089b4d3dacbe4f4e10"
  });
});

Deno.test("fromForgejoPush handles a push with no commits, such as a branch deletion", () => {
  const payload = { ...forgejoPayload(), commits: null, head_commit: null, pusher: null };
  const push = fromForgejoPush(payload);
  assertEquals(push.commits, []);
  assertEquals(push.headCommit, null);
  assertEquals(push.pusherName, "alex");
});

async function deliver(init: { body?: string; headers?: Record<string, string>; method?: string }, config = {}) {
  const pushes: RepoPush[] = [];
  const runs: ForgejoActionRun[] = [];
  const response = await handleForgejoWebhook(
    new Request("http://localhost/functions/v1/forgejo-repo-webhook", {
      method: init.method ?? "POST",
      headers: init.headers,
      body: init.method === "GET" ? undefined : (init.body ?? "")
    }),
    {
      secret: SECRET,
      forgejoUrl: FORGEJO_URL,
      handlePush: (push) => {
        pushes.push(push);
        return Promise.resolve();
      },
      handleActionRun: (run) => {
        runs.push(run);
        return Promise.resolve();
      },
      ...config
    }
  );
  return { status: response.status, body: await response.json(), pushes, runs };
}

async function signedHeaders(body: string, event = "push", secret = SECRET) {
  const signature = await sign(secret, body);
  return { "X-Forgejo-Event": event, "X-Forgejo-Signature": signature, "X-Gitea-Signature": signature };
}

Deno.test("handleForgejoWebhook passes a signed push to the push handler", async () => {
  const body = JSON.stringify(forgejoPayload());
  const before = Date.now();
  const result = await deliver({ body, headers: await signedHeaders(body) });
  assertEquals(result.status, 200);
  assertEquals(result.pushes.length, 1);
  // The receive time is taken when the request arrives, before the handler runs.
  const { receivedAt, ...rest } = result.pushes[0];
  assertEquals(rest, fromForgejoPush(forgejoPayload()));
  assert(receivedAt instanceof Date && receivedAt.getTime() >= before && receivedAt.getTime() <= Date.now());
});

Deno.test("handleForgejoWebhook accepts X-Gitea-Signature alone", async () => {
  const body = JSON.stringify(forgejoPayload());
  const result = await deliver({
    body,
    headers: { "X-Gitea-Event": "push", "X-Gitea-Signature": await sign(SECRET, body) }
  });
  assertEquals(result.status, 200);
  assertEquals(result.pushes.length, 1);
});

Deno.test("handleForgejoWebhook answers 401 and handles nothing when the signature is bad", async () => {
  const body = JSON.stringify(forgejoPayload());
  const cases: Record<string, { body: string; headers: Record<string, string> }> = {
    "wrong secret": { body, headers: await signedHeaders(body, "push", "other-secret") },
    "missing header": { body, headers: { "X-Forgejo-Event": "push" } },
    "malformed hex": { body, headers: { "X-Forgejo-Event": "push", "X-Forgejo-Signature": "zz" } },
    "tampered body": { body: body.replace("part 1", "part 2"), headers: await signedHeaders(body) },
    // A bad signature is rejected before the body is parsed, even when it isn't JSON.
    "unsigned garbage": { body: "not json", headers: { "X-Forgejo-Event": "push" } }
  };
  for (const [label, init] of Object.entries(cases)) {
    const result = await deliver(init);
    assertEquals([label, result.status, result.pushes.length], [label, 401, 0]);
  }
});

Deno.test("handleForgejoWebhook acknowledges other events without handling them", async () => {
  const body = JSON.stringify({ action: "opened", number: 1 });
  for (const event of ["issues", "create", "pull_request"]) {
    const result = await deliver({ body, headers: await signedHeaders(body, event) });
    assertEquals([event, result.status, result.pushes.length], [event, 200, 0]);
  }
});

Deno.test("handleForgejoWebhook passes a finished run to the action run handler", async () => {
  for (const [event, action] of [
    ["action_run_failure", "failure"],
    ["action_run_success", "success"]
  ]) {
    const payload = actionRunPayload(FORGEJO_URL, { action, status: action });
    const body = JSON.stringify(payload);
    const result = await deliver({ body, headers: await signedHeaders(body, event) });
    assertEquals([event, result.status, result.pushes.length], [event, 200, 0]);
    assertEquals(result.runs, [payload.run]);
  }
});

Deno.test("handleForgejoWebhook acknowledges action_run_recover, which repeats the success delivery", async () => {
  const body = JSON.stringify(actionRunPayload(FORGEJO_URL, { action: "recover", status: "success" }));
  const result = await deliver({ body, headers: await signedHeaders(body, "action_run_recover") });
  assertEquals([result.status, result.runs.length], [200, 0]);
});

Deno.test("handleForgejoWebhook refuses an action run that isn't one, or whose links leave the instance", async () => {
  const notRun = JSON.stringify({ action: "failure", run: { id: "4" } });
  const bad = await deliver({ body: notRun, headers: await signedHeaders(notRun, "action_run_failure") });
  assertEquals([bad.status, bad.runs.length], [400, 0]);

  const otherRepo = actionRunPayload(FORGEJO_URL);
  otherRepo.run.repository.html_url = "https://git.example.com/cs101/hw1-alex";
  const otherLink = actionRunPayload(FORGEJO_URL);
  otherLink.run.html_url = "https://evil.example.com/cs101/hw1-alex/actions/runs/3";
  for (const payload of [otherRepo, otherLink]) {
    const body = JSON.stringify(payload);
    const result = await deliver({ body, headers: await signedHeaders(body, "action_run_failure") });
    assertEquals([result.status, result.runs.length], [403, 0]);
  }
});

Deno.test("handleForgejoWebhook answers 500 when recording the run fails, so Forgejo can redeliver", async () => {
  const body = JSON.stringify(actionRunPayload(FORGEJO_URL));
  const result = await deliver(
    { body, headers: await signedHeaders(body, "action_run_failure") },
    { handleActionRun: () => Promise.reject(new Error("database down")) }
  );
  assertEquals(result.status, 500);
});

Deno.test("handleForgejoWebhook rejects what it can't handle without calling the push handler", async () => {
  const notJson = "payload=%7B%7D";
  assertEquals((await deliver({ body: notJson, headers: await signedHeaders(notJson) })).status, 400);
  const notPush = JSON.stringify({ ref: "refs/heads/main" });
  assertEquals((await deliver({ body: notPush, headers: await signedHeaders(notPush) })).status, 400);

  const elsewhere = forgejoPayload();
  elsewhere.repository.html_url = "https://git.example.com/cs101/hw1-alex";
  const otherInstance = JSON.stringify(elsewhere);
  const result = await deliver({ body: otherInstance, headers: await signedHeaders(otherInstance) });
  assertEquals([result.status, result.pushes.length], [403, 0]);
  // The base URL is matched as a path prefix, not a string prefix.
  elsewhere.repository.html_url = `${FORGEJO_URL}0/cs101/hw1-alex`;
  const lookalike = JSON.stringify(elsewhere);
  assertEquals((await deliver({ body: lookalike, headers: await signedHeaders(lookalike) })).status, 403);

  assertEquals((await deliver({ method: "GET" })).status, 405);
});

Deno.test("handleForgejoWebhook fails closed when the secret or FORGEJO_URL is unset", async () => {
  const body = JSON.stringify(forgejoPayload());
  for (const config of [{ secret: undefined }, { secret: "" }, { forgejoUrl: undefined }]) {
    const result = await deliver({ body, headers: await signedHeaders(body) }, config);
    assertEquals([result.status, result.pushes.length], [500, 0]);
  }
});

Deno.test("handleForgejoWebhook answers 500 when handling the push fails, so Forgejo shows it", async () => {
  const body = JSON.stringify(forgejoPayload());
  const result = await deliver(
    { body, headers: await signedHeaders(body) },
    { handlePush: () => Promise.reject(new Error("database down")) }
  );
  assertEquals(result.status, 500);
});

function tables(gitProvider = "forgejo") {
  return {
    repositories: [repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: gitProvider })],
    assignments: [{ id: 100, git_provider: gitProvider, submission_mode: "push", repo_mode: "individual" }],
    user_roles: [
      {
        id: 1,
        user_id: "student-user",
        class_id: 10,
        private_profile_id: "student-profile",
        role: "student",
        disabled: false
      }
    ],
    repository_check_runs: [] as Record<string, unknown>[]
  };
}

Deno.test("handleForgejoPush records each pushed commit, oldest first, in the commit history", async () => {
  const { client, inserts, queries } = fakeSupabase(tables());
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), new Sentry.Scope());
  assertEquals(queries[0].filters, [
    ["git_provider", "forgejo"],
    ["repository", { ilike: "cs101/hw1-alex" }]
  ]);
  assertEquals(
    inserts.map(({ table, row }) => [
      table,
      row.repository_id,
      row.sha,
      row.commit_message,
      row.check_run_id,
      (row.status as { created_by: string }).created_by
    ]),
    [
      ["repository_check_runs", 7, PARENT, "Start part 1", null, "forgejo push by alex"],
      ["repository_check_runs", 7, HEAD, "Finish part 1 #submit", null, "forgejo push by alex"]
    ]
  );
});

Deno.test("handleForgejoPush writes nothing for a repository that exists only on GitHub", async () => {
  const { client, inserts } = fakeSupabase(tables("github"));
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), new Sentry.Scope());
  assertEquals(inserts, []);
});

Deno.test("handleForgejoPush writes nothing for a push to another branch or a pr-mode assignment", async () => {
  const other = fakeSupabase(tables());
  await handleForgejoPush(
    other.client,
    { ...fromForgejoPush(forgejoPayload()), ref: "refs/heads/scratch" },
    new Sentry.Scope()
  );
  assertEquals(other.inserts, []);

  const t = tables();
  t.assignments[0].submission_mode = "pr";
  const prMode = fakeSupabase(t);
  await handleForgejoPush(prMode.client, fromForgejoPush(forgejoPayload()), new Sentry.Scope());
  assertEquals(prMode.inserts, []);
});

/** Runs `fn` with `console[method]` captured, and returns what it printed. */
async function captureConsole(method: "warn" | "error", fn: () => Promise<void>): Promise<string[]> {
  const original = console[method];
  const lines: string[] = [];
  console[method] = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    await fn();
  } finally {
    console[method] = original;
  }
  return lines;
}

const recordedShas = (inserts: { row: Record<string, unknown> }[]) => inserts.map(({ row }) => row.sha);

Deno.test("handleForgejoPush records the head commit when the payload lists no commits", async () => {
  // What Forgejo sends with webhook.PAYLOAD_COMMIT_LIMIT = 0: no commits, but head_commit and the total.
  const { client, inserts } = fakeSupabase(tables());
  const push = fromForgejoPush({ ...forgejoPayload(), commits: [] });
  await captureConsole("warn", () => handleForgejoPush(client, push, new Sentry.Scope()));
  assertEquals(recordedShas(inserts), [HEAD]);
  assertEquals((inserts[0].row as { commit_message: string }).commit_message, "Finish part 1 #submit");
});

Deno.test("handleForgejoPush records a truncated payload's commits and warns with both counts", async () => {
  // A 16-commit push under Forgejo's default limit of 15 lists only the newest; here it lists one.
  const payload = forgejoPayload();
  payload.commits = payload.commits!.slice(0, 1);
  payload.total_commits = 16;
  const { client, inserts } = fakeSupabase(tables());
  const warnings = await captureConsole("warn", () =>
    handleForgejoPush(client, fromForgejoPush(payload), new Sentry.Scope())
  );
  assertEquals(recordedShas(inserts), [HEAD]);
  assertEquals(warnings.length, 1);
  assert(warnings[0].includes("cs101/hw1-alex"), warnings[0]);
  assert(warnings[0].includes("has 16 commits") && warnings[0].includes("lists 1"), warnings[0]);

  // A complete payload doesn't warn.
  const complete = fakeSupabase(tables());
  const none = await captureConsole("warn", () =>
    handleForgejoPush(complete.client, fromForgejoPush(forgejoPayload()), new Sentry.Scope())
  );
  assertEquals(none, []);
});

/** A push to `fullName`, which Forgejo reports with the repository's current casing. */
function pushTo(fullName: string): RepoPush {
  const payload = forgejoPayload();
  payload.repository.full_name = fullName;
  return fromForgejoPush(payload);
}

Deno.test("handleForgejoPush matches the owner and repository name ignoring case", async () => {
  const { client, inserts } = fakeSupabase(tables());
  await handleForgejoPush(client, pushTo("CS101/HW1-Alex"), new Sentry.Scope());
  assertEquals(
    inserts.map(({ row }) => row.repository_id),
    [7, 7]
  );
});

Deno.test("handleForgejoPush treats _ in a name literally, not as a wildcard", async () => {
  // Unescaped, `hw1_alex` would match the stored `hw1-alex`.
  const dash = fakeSupabase(tables());
  await handleForgejoPush(dash.client, pushTo("cs101/hw1_alex"), new Sentry.Scope());
  assertEquals(dash.inserts, []);

  const t = tables();
  t.repositories[0] = repositoryRow({ id: 7, repository: "cs101/hw1_alex", git_provider: "forgejo" });
  const underscore = fakeSupabase(t);
  await handleForgejoPush(underscore.client, pushTo("CS101/HW1_Alex"), new Sentry.Scope());
  assertEquals(underscore.inserts.length, 2);
});

Deno.test("handleForgejoPush refuses a name that matches more than one Forgejo row ignoring case", async () => {
  const t = tables();
  t.repositories.push(repositoryRow({ id: 8, repository: "cs101/HW1-alex", git_provider: "forgejo" }));
  const { client, inserts } = fakeSupabase(t);
  const errors = await captureConsole("error", () =>
    handleForgejoPush(client, fromForgejoPush(forgejoPayload()), new Sentry.Scope())
  );
  assertEquals(inserts, []);
  assert(
    errors.some((line) => line.includes("cs101/hw1-alex matches more than one Forgejo repository")),
    errors.join("\n")
  );
});

// ---- push-direct submissions (push mode, autograder off) ----------------------------------------

const FORGEJO_CONFIG = { url: FORGEJO_URL, authorization: "Basic eA==", authSourceId: 3 };

function pushDirectTables(
  repo: Record<string, unknown> = {},
  assignment: Record<string, unknown> = {},
  extra: Record<string, Record<string, unknown>[]> = {}
): Record<string, Record<string, unknown>[]> {
  return {
    repositories: [repositoryRow({ id: 7, repository: "cs101/hw1-alex", git_provider: "forgejo", ...repo })],
    assignments: [
      {
        id: 100,
        git_provider: "forgejo",
        submission_mode: "push",
        repo_mode: "individual",
        has_autograder: false,
        allow_not_graded_submissions: true,
        permit_empty_submissions: false,
        latest_template_sha: "5e1f00d1c0ffee5e1f00d1c0ffee5e1f00d1c0ff",
        max_late_tokens: 2,
        require_tokens_before_due_date: false,
        classes: { late_tokens_per_student: 5 },
        ...assignment
      }
    ],
    user_roles: [
      {
        id: 1,
        user_id: "student-user",
        class_id: 10,
        private_profile_id: "student-profile",
        role: "student",
        disabled: false
      }
    ],
    repository_check_runs: [],
    ...extra
  };
}

type SubmissionCall = { push: PushDirectPush; repoId: number; opts: Record<string, unknown> };

/** Deps with a spy createSubmission, a fixed head and an ordinary student pusher. */
function pushDirectDeps(overrides: Partial<ForgejoPushDeps> = {}) {
  const submissions: SubmissionCall[] = [];
  const standingCalls: unknown[][] = [];
  const headCalls: string[] = [];
  const workflowChecks: string[] = [];
  const deps: ForgejoPushDeps = {
    forgejo: FORGEJO_CONFIG,
    adminLogin: "pawtograder-admin",
    workerLogin: "Pawtograder-Git",
    getHeadSha: (_config, repository, branch) => {
      headCalls.push(`${repository}@${branch}`);
      return Promise.resolve(HEAD);
    },
    hasGradeWorkflow: (_config, repository, sha) => {
      workflowChecks.push(`${repository}@${sha}`);
      return Promise.resolve(true);
    },
    wasProvisionedWithGradeWorkflow: () => Promise.resolve(false),
    resolvePusherStanding: (_supabase, _repo, login, _scope, instanceUrl) => {
      standingCalls.push([login, instanceUrl]);
      return Promise.resolve({ isForeignStaff: false, isOwnerStaff: false });
    },
    createSubmission: (_supabase, push, repo, opts) => {
      submissions.push({ push, repoId: repo.id, opts: opts as unknown as Record<string, unknown> });
      return Promise.resolve();
    },
    ...overrides
  };
  return { deps, submissions, standingCalls, headCalls, workflowChecks };
}

function pushBy(login: string, payload = forgejoPayload()): RepoPush {
  payload.pusher = { login, username: login };
  payload.sender = { login };
  return fromForgejoPush(payload);
}

Deno.test("handleForgejoPush passes the webhook's receive time as the push time", async () => {
  const { client } = fakeSupabase(pushDirectTables());
  const { deps, submissions } = pushDirectDeps();
  const receivedAt = new Date("2026-11-20T23:58:00Z");
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload(), receivedAt), new Sentry.Scope(), deps);
  assertEquals(submissions.length, 1);
  assertEquals(submissions[0].push.pushedAt, receivedAt);
});

Deno.test("handleForgejoPush creates a push-direct submission for the student's default-branch push", async () => {
  const { client, inserts } = fakeSupabase(pushDirectTables());
  const { deps, submissions, standingCalls, headCalls } = pushDirectDeps();
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), new Sentry.Scope(), deps);

  // The commit history is recorded too, before the submission.
  assertEquals(recordedShas(inserts), [PARENT, HEAD]);
  assertEquals(standingCalls, [["alex", FORGEJO_URL]]);
  assertEquals(headCalls, ["cs101/hw1-alex@main"]);
  assertEquals(submissions.length, 1);
  const [{ push, repoId, opts }] = submissions;
  assertEquals(repoId, 7);
  assertEquals(
    { provider: push.provider, repoName: push.repoName, sha: push.sha, message: push.headCommitMessage },
    { provider: "forgejo", repoName: "cs101/hw1-alex", sha: HEAD, message: "Finish part 1 #submit" }
  );
  // Forgejo has no server-side push time. Without a receive time on the push (it was built
  // directly here, not by handleForgejoWebhook), the shared handler falls back to the check time.
  assertEquals(push.pushedAt, null);
  // The re-check before insert reads the head on Forgejo again.
  assertEquals(await push.getHeadSha(), HEAD);
  assertEquals(headCalls.length, 2);
  assertEquals(
    {
      allow: opts.allowNotGradedSubmissions,
      permitEmpty: opts.permitEmptySubmissions,
      lateTokens: opts.lateTokenPolicy,
      staffOwner: opts.actorIsStaffOwner
    },
    {
      allow: true,
      permitEmpty: false,
      lateTokens: { maxLateTokens: 2, requireTokensBeforeDueDate: false, classLateTokensPerStudent: 5 },
      staffOwner: false
    }
  );
});

Deno.test(
  "handleForgejoPush leaves submissions to Forgejo Actions when the autograder is on and grade.yml exists",
  async () => {
    const { client, inserts } = fakeSupabase(pushDirectTables({}, { has_autograder: true }));
    const { deps, submissions, headCalls, workflowChecks } = pushDirectDeps();
    await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), new Sentry.Scope(), deps);
    assertEquals(workflowChecks, [`cs101/hw1-alex@${HEAD}`]);
    assertEquals(recordedShas(inserts), [PARENT, HEAD]);
    assertEquals(submissions, []);
    assertEquals(headCalls, []);
  }
);

Deno.test(
  "handleForgejoPush falls back to push-direct when has_autograder is on and the repo was provisioned without grade.yml",
  async () => {
    const { client, inserts } = fakeSupabase(pushDirectTables({}, { has_autograder: true }));
    const { deps, submissions, workflowChecks } = pushDirectDeps({
      hasGradeWorkflow: (_config, repository, sha) => {
        workflowChecks.push(`${repository}@${sha}`);
        return Promise.resolve(false);
      },
      wasProvisionedWithGradeWorkflow: () => Promise.resolve(false)
    });
    const scope = new Sentry.Scope();
    await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps);
    assertEquals(workflowChecks, [`cs101/hw1-alex@${HEAD}`]);
    assertEquals(recordedShas(inserts), [PARENT, HEAD]);
    assertEquals(submissions.length, 1);
    assertEquals(submissions[0].push.sha, HEAD);
    assertEquals(scope.getScopeData().tags.push_direct_fallback, "missing_grade_workflow");
  }
);

Deno.test(
  "handleForgejoPush records a workflow error instead of falling back when grade.yml was removed from an autograded repo",
  async () => {
    const { client, inserts, upserts } = fakeSupabase(pushDirectTables({}, { has_autograder: true }));
    const { deps, submissions } = pushDirectDeps({
      hasGradeWorkflow: () => Promise.resolve(false),
      wasProvisionedWithGradeWorkflow: () => Promise.resolve(true)
    });
    const scope = new Sentry.Scope();
    const warnings = await captureConsole("warn", () =>
      handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps)
    );
    assertEquals(submissions, []);
    assertEquals(scope.getScopeData().tags.skipped_reason, "grade_workflow_removed");
    assertEquals(warnings.length, 1);
    assertEquals(recordedShas(inserts), [PARENT, HEAD]);
    assertEquals(upserts.length, 1);
    assertEquals(upserts[0].table, "workflow_run_error");
    assertEquals(upserts[0].row.run_number, 0);
    assertEquals(upserts[0].row.run_attempt, 0);
    assert(String(upserts[0].row.name).includes(".github/workflows/grade.yml"));
  }
);

Deno.test("handleForgejoPush records a workflow error when grade.yml is removed in the pushed commit", async () => {
  const payload = forgejoPayload();
  payload.commits![0].removed = [".github/workflows/grade.yml"];
  const { client, upserts } = fakeSupabase(pushDirectTables({}, { has_autograder: true }));
  let originChecks = 0;
  const { deps, submissions } = pushDirectDeps({
    hasGradeWorkflow: () => Promise.resolve(false),
    wasProvisionedWithGradeWorkflow: () => {
      originChecks++;
      return Promise.resolve(false);
    }
  });
  const scope = new Sentry.Scope();
  await captureConsole("warn", () => handleForgejoPush(client, fromForgejoPush(payload), scope, deps));
  assertEquals(originChecks, 0);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "grade_workflow_removed");
  assertEquals(upserts.length, 1);
  assertEquals(upserts[0].table, "workflow_run_error");
});

Deno.test(
  "handleForgejoPush does not record a missing-workflow error when a multi-commit push removes and restores grade.yml",
  async () => {
    const payload = forgejoPayload();
    payload.commits![1].removed = [".github/workflows/grade.yml"];
    const { client, inserts, upserts } = fakeSupabase(pushDirectTables({}, { has_autograder: true }));
    const { deps, submissions } = pushDirectDeps({
      hasGradeWorkflow: () => Promise.resolve(true)
    });
    const scope = new Sentry.Scope();
    await handleForgejoPush(client, fromForgejoPush(payload), scope, deps);
    assertEquals(recordedShas(inserts), [PARENT, HEAD]);
    assertEquals(submissions, []);
    assertEquals(upserts, []);
    assertEquals(scope.getScopeData().tags.skipped_reason, undefined);
  }
);

Deno.test(
  "handleForgejoPush preserves commit history and fails delivery when checking grade.yml fails transiently",
  async () => {
    const { client, inserts } = fakeSupabase(pushDirectTables({}, { has_autograder: true }));
    const { deps, submissions } = pushDirectDeps({
      hasGradeWorkflow: () => Promise.reject(new Error("Forgejo file read failed: 502 unrecognized response"))
    });
    const scope = new Sentry.Scope();
    await assertRejects(
      () => handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps),
      Error,
      "Could not check .github/workflows/grade.yml"
    );
    assertEquals(recordedShas(inserts), [PARENT, HEAD]);
    assertEquals(submissions, []);
    assertEquals(scope.getScopeData().tags.grade_workflow_check_failed, "true");
  }
);

Deno.test(
  "handleForgejoPush skips the grade.yml probe for Pawtograder admin pushes when autograder is on",
  async () => {
    const { client, inserts } = fakeSupabase(pushDirectTables({}, { has_autograder: true }));
    const { deps, submissions, workflowChecks } = pushDirectDeps();
    await handleForgejoPush(client, pushBy("pawtograder-admin"), new Sentry.Scope(), deps);
    assertEquals(workflowChecks, []);
    assertEquals(recordedShas(inserts), [PARENT, HEAD]);
    assertEquals(submissions, []);
  }
);

Deno.test(
  "handleForgejoPush makes no submission for another branch, a pr-mode or a no-repository assignment",
  async () => {
    const cases: [string, RepoPush, Record<string, unknown>][] = [
      ["other branch", { ...fromForgejoPush(forgejoPayload()), ref: "refs/heads/scratch" }, {}],
      ["pr mode", fromForgejoPush(forgejoPayload()), { submission_mode: "pr" }],
      ["no repository", fromForgejoPush(forgejoPayload()), { repo_mode: "none" }]
    ];
    for (const [label, push, assignment] of cases) {
      const { client, inserts } = fakeSupabase(pushDirectTables({}, assignment));
      const { deps, submissions } = pushDirectDeps();
      await handleForgejoPush(client, push, new Sentry.Scope(), deps);
      assertEquals(inserts, [], label);
      assertEquals(submissions, [], label);
    }
  }
);

Deno.test("handleForgejoPush skips Pawtograder's own pushes, recording them in the history", async () => {
  const { client, inserts } = fakeSupabase(pushDirectTables());
  const { deps, submissions, standingCalls } = pushDirectDeps();
  const scope = new Sentry.Scope();
  // Matched ignoring case, as Forgejo logins are.
  await handleForgejoPush(client, pushBy("Pawtograder-Admin"), scope, deps);
  assertEquals(recordedShas(inserts), [PARENT, HEAD]);
  assertEquals(submissions, []);
  assertEquals(standingCalls, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "handout_sync_push");
});

Deno.test("handleForgejoPush skips the git worker's pushes as it does the admin's", async () => {
  const { client, inserts } = fakeSupabase(pushDirectTables());
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, pushBy("pawtograder-git"), scope, deps);
  assertEquals([recordedShas(inserts), submissions], [[PARENT, HEAD], []]);
  assertEquals(scope.getScopeData().tags.skipped_reason, "handout_sync_push");
});

Deno.test("handleForgejoPush drops the admin's push to a repository still being created", async () => {
  const { client, inserts } = fakeSupabase(pushDirectTables({ is_github_ready: false }));
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, pushBy("pawtograder-admin"), scope, deps);
  assertEquals(inserts, []);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "repo_provisioning_push");
});

Deno.test("handleForgejoPush fails a student's push to an unready repository instead of acknowledging it", async () => {
  const { client, inserts } = fakeSupabase(pushDirectTables({ is_github_ready: false }));
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await assertRejects(
    () => handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps),
    Error,
    "is not marked ready yet"
  );
  assertEquals(inserts, []);
  assertEquals(submissions, []);
  // A push onto existing history can't be the repository's creation.
  assertEquals(scope.getScopeData().tags.repo_not_ready_kind, "readiness_write_failed");
  assertEquals(scope.getScopeData().tags.repo_not_ready_reason, "not_ref_creating");
});

Deno.test("handleForgejoPush skips a staff member's push to a student's repository", async () => {
  const { client, inserts } = fakeSupabase(pushDirectTables());
  const { deps, submissions } = pushDirectDeps({
    resolvePusherStanding: () => Promise.resolve({ isForeignStaff: true, isOwnerStaff: false })
  });
  await handleForgejoPush(client, pushBy("ta-jordan"), new Sentry.Scope(), deps);
  assertEquals(recordedShas(inserts), [PARENT, HEAD]);
  assertEquals(submissions, []);
});

Deno.test("handleForgejoPush passes a staff owner's push on with the staff exemptions", async () => {
  const { client } = fakeSupabase(pushDirectTables());
  const { deps, submissions } = pushDirectDeps({
    resolvePusherStanding: () => Promise.resolve({ isForeignStaff: false, isOwnerStaff: true })
  });
  await handleForgejoPush(client, pushBy("prof-lee"), new Sentry.Scope(), deps);
  assertEquals(submissions.length, 1);
  assertEquals(submissions[0].opts.actorIsStaffOwner, true);
});

Deno.test("handleForgejoPush skips a delivery the repository head has moved past", async () => {
  const { client, inserts } = fakeSupabase(pushDirectTables());
  const { deps, submissions } = pushDirectDeps({ getHeadSha: () => Promise.resolve("f".repeat(40)) });
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps);
  assertEquals(recordedShas(inserts), [PARENT, HEAD]);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "push_superseded");
});

Deno.test("handleForgejoPush fails rather than guessing when the head can't be read", async () => {
  const { client } = fakeSupabase(pushDirectTables());
  const { deps, submissions } = pushDirectDeps({
    getHeadSha: () => Promise.reject(new Error("Forgejo commit lookup failed: 502"))
  });
  await assertRejects(
    () => handleForgejoPush(client, fromForgejoPush(forgejoPayload()), new Sentry.Scope(), deps),
    Error,
    "Could not resolve the current head of cs101/hw1-alex"
  );
  assertEquals(submissions, []);
});

Deno.test("handleForgejoPush skips a push whose commit is the handout sync's", async () => {
  const payload = forgejoPayload();
  payload.head_commit!.message = "Sync handout updates to 5e1f00d\n";
  const { client } = fakeSupabase(pushDirectTables());
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, fromForgejoPush(payload), scope, deps);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "handout_sync_push");

  // The same words naming a sha that isn't the handout's are the student's own commit.
  const own = forgejoPayload();
  own.head_commit!.message = "Sync handout updates to abcdef0\n";
  const other = pushDirectDeps();
  await handleForgejoPush(
    fakeSupabase(pushDirectTables()).client,
    fromForgejoPush(own),
    new Sentry.Scope(),
    other.deps
  );
  assertEquals(other.submissions.length, 1);
});

Deno.test("handleForgejoPush fails after recording the history when the admin API isn't configured", async () => {
  const { client, inserts } = fakeSupabase(pushDirectTables());
  const { deps, submissions } = pushDirectDeps({ forgejo: null });
  await assertRejects(
    () => handleForgejoPush(client, fromForgejoPush(forgejoPayload()), new Sentry.Scope(), deps),
    Error,
    "Forgejo admin settings are not configured"
  );
  assertEquals(recordedShas(inserts), [PARENT, HEAD]);
  assertEquals(submissions, []);
});

// ---- D-3: dropped-student enrollment guards -----------------------------------------------------

Deno.test("handleForgejoPush rejects a dropped student's push-direct push (disabled user_roles)", async () => {
  const t = pushDirectTables(
    {},
    {},
    {
      user_roles: [
        {
          id: 1,
          user_id: "student-user",
          class_id: 10,
          private_profile_id: "student-profile",
          role: "student",
          disabled: true
        }
      ]
    }
  );
  const { client, inserts } = fakeSupabase(t);
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps);
  assertEquals(inserts, []);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "dropped_student_push");
  assertEquals(scope.getScopeData().tags.enrollment_check_reason, "owner_inactive");
});

Deno.test("handleForgejoPush rejects a dropped student's push on an autograded assignment too", async () => {
  const t = pushDirectTables(
    {},
    { has_autograder: true },
    {
      user_roles: [
        {
          id: 1,
          user_id: "student-user",
          class_id: 10,
          private_profile_id: "student-profile",
          role: "student",
          disabled: true
        }
      ]
    }
  );
  const { client, inserts } = fakeSupabase(t);
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps);
  assertEquals(inserts, []);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "dropped_student_push");
});

Deno.test("handleForgejoPush rejects a push when the owner's user_roles row is missing", async () => {
  const t = pushDirectTables({}, {}, { user_roles: [] });
  const { client, inserts } = fakeSupabase(t);
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps);
  assertEquals(inserts, []);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "dropped_student_push");
});

Deno.test("handleForgejoPush rejects a group repo push when all group members are dropped", async () => {
  const t = pushDirectTables(
    { profile_id: null, assignment_group_id: 55 },
    { repo_mode: "group" },
    {
      assignment_groups_members: [
        { assignment_group_id: 55, profile_id: "p1" },
        { assignment_group_id: 55, profile_id: "p2" }
      ],
      user_roles: [
        { id: 1, user_id: "u1", class_id: 10, private_profile_id: "p1", role: "student", disabled: true },
        { id: 2, user_id: "u2", class_id: 10, private_profile_id: "p2", role: "student", disabled: true }
      ]
    }
  );
  const { client, inserts } = fakeSupabase(t);
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), scope, deps);
  assertEquals(inserts, []);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "dropped_student_push");
  assertEquals(scope.getScopeData().tags.enrollment_check_reason, "no_active_group_members");
});

Deno.test(
  "handleForgejoPush allows a group repo push from an active member when another member is dropped",
  async () => {
    const t = pushDirectTables(
      { profile_id: null, assignment_group_id: 55 },
      { repo_mode: "group" },
      {
        assignment_groups_members: [
          { assignment_group_id: 55, profile_id: "p1" },
          { assignment_group_id: 55, profile_id: "p2" }
        ],
        user_roles: [
          { id: 1, user_id: "u1", class_id: 10, private_profile_id: "p1", role: "student", disabled: false },
          { id: 2, user_id: "u2", class_id: 10, private_profile_id: "p2", role: "student", disabled: true }
        ],
        git_accounts: [
          { user_id: "u1", provider: "forgejo", instance_url: FORGEJO_URL, login: "alex" },
          { user_id: "u2", provider: "forgejo", instance_url: FORGEJO_URL, login: "dropped-partner" }
        ]
      }
    );
    const { client, inserts } = fakeSupabase(t);
    const { deps, submissions } = pushDirectDeps();
    await handleForgejoPush(client, pushBy("alex"), new Sentry.Scope(), deps);
    assertEquals(recordedShas(inserts), [PARENT, HEAD]);
    assertEquals(submissions.length, 1);

    // Pushing as the dropped member to the same group repo is rejected.
    const t2 = pushDirectTables(
      { profile_id: null, assignment_group_id: 55 },
      { repo_mode: "group" },
      {
        assignment_groups_members: t.assignment_groups_members,
        user_roles: t.user_roles,
        git_accounts: t.git_accounts
      }
    );
    const second = fakeSupabase(t2);
    const secondDeps = pushDirectDeps();
    const droppedScope = new Sentry.Scope();
    await handleForgejoPush(second.client, pushBy("dropped-partner"), droppedScope, secondDeps.deps);
    assertEquals(second.inserts, []);
    assertEquals(secondDeps.submissions, []);
    assertEquals(droppedScope.getScopeData().tags.skipped_reason, "dropped_student_push");
    assertEquals(droppedScope.getScopeData().tags.enrollment_check_reason, "pusher_inactive");
  }
);

Deno.test("handleForgejoPush allows a staff test repo push when the staff role is active", async () => {
  const t = pushDirectTables(
    { profile_id: "prof-lee-profile" },
    {},
    {
      user_roles: [
        {
          id: 9,
          user_id: "prof-user",
          class_id: 10,
          private_profile_id: "prof-lee-profile",
          role: "instructor",
          disabled: false
        }
      ],
      git_accounts: [{ user_id: "prof-user", provider: "forgejo", instance_url: FORGEJO_URL, login: "prof-lee" }]
    }
  );
  const { client, inserts } = fakeSupabase(t);
  const { deps, submissions } = pushDirectDeps({
    resolvePusherStanding: () => Promise.resolve({ isForeignStaff: false, isOwnerStaff: true })
  });
  await handleForgejoPush(client, pushBy("prof-lee"), new Sentry.Scope(), deps);
  assertEquals(recordedShas(inserts), [PARENT, HEAD]);
  assertEquals(submissions.length, 1);
  assertEquals(submissions[0].opts.actorIsStaffOwner, true);
});

Deno.test("handleForgejoPush rejects a former group member who is still enrolled in the class", async () => {
  const t = pushDirectTables(
    { profile_id: null, assignment_group_id: 55 },
    { repo_mode: "group" },
    {
      assignment_groups_members: [{ assignment_group_id: 55, profile_id: "p1" }],
      user_roles: [
        { id: 1, user_id: "u1", class_id: 10, private_profile_id: "p1", role: "student", disabled: false },
        { id: 2, user_id: "u2", class_id: 10, private_profile_id: "p2", role: "student", disabled: false }
      ],
      git_accounts: [
        { user_id: "u1", provider: "forgejo", instance_url: FORGEJO_URL, login: "alex" },
        { user_id: "u2", provider: "forgejo", instance_url: FORGEJO_URL, login: "former-member" }
      ]
    }
  );
  const { client, inserts } = fakeSupabase(t);
  const { deps, submissions } = pushDirectDeps();
  const scope = new Sentry.Scope();
  await handleForgejoPush(client, pushBy("former-member"), scope, deps);
  assertEquals(inserts, []);
  assertEquals(submissions, []);
  assertEquals(scope.getScopeData().tags.skipped_reason, "dropped_student_push");
  assertEquals(scope.getScopeData().tags.enrollment_check_reason, "pusher_not_in_group");
});

Deno.test("handleForgejoPush forwards assignment group_config to createPushDirectSubmission", async () => {
  const t = pushDirectTables({ profile_id: "student-profile", assignment_group_id: null }, { group_config: "groups" });
  const { client } = fakeSupabase(t);
  const { deps, submissions } = pushDirectDeps();
  await handleForgejoPush(client, fromForgejoPush(forgejoPayload()), new Sentry.Scope(), deps);
  assertEquals(submissions.length, 1);
  assertEquals(submissions[0].opts.groupConfig, "groups");
});
