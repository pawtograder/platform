/**
 * WP5 acceptance tests for the handout-sync worker (docs/handout-sync-git-build-plan.md, WP5),
 * against an ISOLATED scratch Supabase stack. Run through `run.sh`, which refuses the shared
 * stacks. Each case builds `file://` remotes, seeds one repository row, puts a message on
 * `handout_sync`, and starts the real worker as a child process (`harness.ts`), so `kill -9`,
 * SIGTERM and the process tree are the real ones.
 *
 * Every git call the worker makes goes through `git-wrapper.sh` in the case's control dir. It
 * runs `/usr/bin/git` unchanged, except that a `push` waits while `slow-push` exists, which is how
 * a case holds a job mid-push. The wait is a `sleep` child in git's process group with the job
 * directory as HOME, so "no orphan git" is checked by scanning /proc for that HOME.
 *
 * Rows and messages carry a recorded handout revision (`from_sha` = F), as almost every real sync
 * does. That makes the handler ask GitHub which way the handout moved
 * (`classifyHandoutDirection`). The worker runs with `--allow-net` limited to loopback, so the
 * request fails before it leaves the machine, the answer is "undetermined", and the handler goes on
 * because the message carries the revision the row is waiting for.
 *
 * Env: WP5_DB_URL, WP5_API_URL, WP5_SERVICE_ROLE_KEY (set by run.sh).
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";
import { FixtureRepo, GitFixture } from "../../../supabase/functions/_shared/gitSync/testFixtures.ts";
import { planHandoutSync } from "../../../supabase/functions/_shared/gitSync/engine.ts";

const DB_URL = Deno.env.get("WP5_DB_URL")!;
const API_URL = Deno.env.get("WP5_API_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("WP5_SERVICE_ROLE_KEY")!;
const REPO_ROOT = new URL("../../../", import.meta.url).pathname;
const HARNESS = new URL("./harness.ts", import.meta.url).pathname;
const T = "org/handout";

/** The identity the harness's stub resolves for the App's bot (`GET /users/...` returns id 4242). */
const BOT = { name: "pawtograder-test[bot]", email: "4242+pawtograder-test[bot]@users.noreply.github.com" };

// ---------------------------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------------------------

async function sql(query: string): Promise<string> {
  const out = await new Deno.Command("psql", {
    args: ["-XAtq", "-v", "ON_ERROR_STOP=1", DB_URL, "-c", query],
    stdout: "piped",
    stderr: "piped"
  }).output();
  const stderr = new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`psql failed: ${stderr}\n${query}`);
  return new TextDecoder().decode(out.stdout).trim();
}

async function sqlJson<T>(query: string): Promise<T> {
  return JSON.parse((await sql(`select coalesce(json_agg(q), '[]'::json) from (${query}) q`)) || "[]") as T;
}

interface QueueRow {
  msg_id: number;
  read_ct: number;
  vt: string;
  message: Record<string, unknown>;
}

const queued = (queue: string, where = "true") =>
  sqlJson<QueueRow[]>(`select msg_id, read_ct, vt, message from pgmq.q_${queue} where ${where} order by msg_id`);
const archived = (queue: string, where = "true") =>
  sqlJson<QueueRow[]>(`select msg_id, read_ct, vt, message from pgmq.a_${queue} where ${where} order by msg_id`);

/** Empties every queue and table these cases write to, so each starts from the same state. */
async function resetDb(): Promise<void> {
  await sql(`
    select pgmq.purge_queue('handout_sync');
    select pgmq.purge_queue('handout_sync_dlq');
    select pgmq.purge_queue('async_calls_dlq');
    delete from pgmq.a_handout_sync;
    delete from pgmq.a_handout_sync_dlq;
    delete from public.handout_sync_shadow_results;
    delete from public.github_circuit_breakers;
    delete from public.github_async_errors;
  `);
}

let classId: number | undefined;

/** One class and assignment for every case; one repository row per student repo. */
async function seedRepository(
  fullName: string,
  fromSha: string | null,
  syncedRepoSha: string,
  toSha: string
): Promise<number> {
  if (classId === undefined) {
    const existing = await sql(`select id from public.classes where slug = 'wp5-worker-test'`);
    if (existing) classId = Number(existing);
    else {
      classId = Number(
        await sql(`
        with c as (insert into public.classes (name, slug, github_org) values ('wp5', 'wp5-worker-test', 'org') returning id),
             s as (insert into public.assignment_self_review_settings (class_id) select id from c returning id, class_id)
        insert into public.assignments (class_id, title, slug, total_points, due_date, group_config, self_review_setting_id, template_repo)
          select s.class_id, 'hw', 'hw', 10, now() + interval '7 days', 'individual', s.id, '${T}' from s
        returning class_id`)
      );
    }
  }
  await sql(`delete from public.repositories where repository = '${fullName}'`);
  return Number(
    await sql(`
    insert into public.repositories (assignment_id, class_id, repository, synced_handout_sha, synced_repo_sha, desired_handout_sha)
      select a.id, a.class_id, '${fullName}', ${fromSha ? `'${fromSha}'` : "null"}, '${syncedRepoSha}', '${toSha}'
      from public.assignments a where a.class_id = ${classId} and a.slug = 'hw'
    returning id`)
  );
}

function envelope(
  repositoryId: number,
  fullName: string,
  fromSha: string | null,
  toSha: string,
  extra: Record<string, unknown> = {}
) {
  return {
    method: "sync_repo_to_handout",
    args: {
      repository_id: repositoryId,
      repository_full_name: fullName,
      template_repo: T,
      from_sha: fromSha,
      to_sha: toSha,
      assignment_title: "hw"
    },
    class_id: classId,
    repo_id: repositoryId,
    ...extra
  };
}

async function send(queue: string, message: unknown): Promise<number> {
  const quoted = JSON.stringify(message).replaceAll("'", "''");
  return Number(await sql(`select pgmq.send('${queue}', '${quoted}'::jsonb)`));
}

const repoRow = (id: number) => sql(`select row_to_json(r)::text from public.repositories r where id = ${id}`);

// ---------------------------------------------------------------------------------------------
// Fixtures and the worker process
// ---------------------------------------------------------------------------------------------

interface Case {
  fx: GitFixture;
  ctrl: string;
  template: FixtureRepo;
  F: string;
  H: string;
  students: Map<string, { repo: FixtureRepo; S: string; id: number }>;
}

const BEFORE = { "README.md": "handout v1\n", "src/Main.java": "class Main {}\n" };
const AFTER = { "README.md": "handout v1\n", "src/Main.java": "class Main {}\n", "src/New.java": "class New {}\n" };

/**
 * `recorded: false` seeds rows with no `synced_handout_sha` and messages with no `from_sha`, so
 * the handler's direction check answers "forward" without asking GitHub. The cases that time a
 * deadline use it, so the deadline is not spent in octokit's retries of that request.
 */
async function setUp(students: string[], opts: { recorded?: boolean } = {}): Promise<Case> {
  await resetDb();
  const fx = await GitFixture.create("wp5-");
  const ctrl = `${fx.root}/ctrl`;
  await Deno.mkdir(ctrl, { recursive: true });
  // Stalls a push while `slow-push` exists, fails it with the stderr in `push-fail` when that
  // exists, and records each push's start.
  await Deno.writeTextFile(
    `${ctrl}/git-wrapper.sh`,
    `#!/bin/sh
for a in "$@"; do
  if [ "$a" = push ]; then
    echo "$$" >> "${ctrl}/push-started"
    while [ -f "${ctrl}/slow-push" ]; do sleep 1; done
    if [ -f "${ctrl}/push-fail" ]; then cat "${ctrl}/push-fail" >&2; exit 128; fi
    break
  fi
done
exec /usr/bin/git "$@"
`
  );
  await Deno.chmod(`${ctrl}/git-wrapper.sh`, 0o755);
  const template = await fx.createRepo(T);
  const F = await template.commitOn("main", BEFORE, { message: "handout v1\n" });
  const H = await template.commitOn("main", AFTER, { message: "handout v2\n", date: "1700000500 -0500" });
  const map = new Map<string, { repo: FixtureRepo; S: string; id: number }>();
  for (const name of students) {
    const repo = await fx.createRepo(name);
    const S = await repo.commitOn("main", BEFORE, { message: "Initial commit\n" });
    map.set(name, { repo, S, id: await seedRepository(name, opts.recorded === false ? null : F, S, H) });
  }
  return { fx, ctrl, template, F, H, students: map };
}

async function tearDown(c: Case): Promise<void> {
  await killProcessesUnder(c.fx.root);
  await Deno.remove(c.fx.root, { recursive: true }).catch(() => {});
}

/** The commit an uninterrupted sync of `name` builds, computed with the engine directly. */
async function expectedPlan(c: Case, name: string) {
  const s = c.students.get(name)!;
  const plan = await planHandoutSync(
    { templateRepo: T, fromSha: c.F, toSha: c.H, syncedRepoSha: s.S, repoFullName: name },
    c.fx.jobContext({ identity: BOT })
  );
  assertEquals(plan.kind, "commit");
  return plan as Extract<typeof plan, { kind: "commit" }>;
}

let nextPort = 55490;

interface Worker {
  child: Deno.ChildProcess;
  port: number;
  log: string[];
  status: Promise<Deno.CommandStatus>;
}

async function startWorker(c: Case, settings: Record<string, number>): Promise<Worker> {
  const port = nextPort++;
  const keyPath = `${c.fx.root}/app.pem`;
  if (!(await exists(keyPath))) {
    await new Deno.Command("openssl", { args: ["genrsa", "-out", keyPath, "2048"], stderr: "null" }).output();
  }
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-check",
      `--config=${REPO_ROOT}supabase/functions/deno.json`,
      // Loopback only: nothing the worker does may reach GitHub or anything else off this host.
      `--allow-net=127.0.0.1,localhost,0.0.0.0:${port}`,
      "--allow-env",
      "--allow-run",
      "--allow-read",
      "--allow-write",
      "--allow-sys",
      HARNESS
    ],
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      HOME: Deno.env.get("HOME") ?? c.fx.root,
      SUPABASE_URL: API_URL,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
      GITHUB_APP_ID: "1",
      GITHUB_PRIVATE_KEY_STRING: await Deno.readTextFile(keyPath),
      NODE_ENV: "production",
      WP5_FIXTURE_ROOT: c.fx.root,
      WP5_CTRL_DIR: c.ctrl,
      HANDOUT_SYNC_METRICS_PORT: String(port),
      ...Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, String(v)]))
    },
    stdout: "piped",
    stderr: "piped"
  }).spawn();
  const log: string[] = [];
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of stream) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop()!;
      log.push(...lines);
      if (Deno.env.get("WP5_VERBOSE")) for (const l of lines) console.error(`[worker:${port}] ${l}`);
    }
    if (buf) log.push(buf);
  };
  void pump(child.stdout);
  void pump(child.stderr);
  const worker: Worker = { child, port, log, status: child.status };
  await waitFor(`worker on ${port} healthy`, 60_000, async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      await r.body?.cancel();
      return r.status === 200;
    } catch {
      return false;
    }
  });
  return worker;
}

async function stopWorker(w: Worker): Promise<Deno.CommandStatus> {
  try {
    w.child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  return await w.status;
}

function events(w: Worker, msg: string): Array<Record<string, unknown>> {
  return w.log
    .filter((l) => l.startsWith("{"))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return {};
      }
    })
    .filter((e) => e.component === "handout-sync-worker" && e.msg === msg);
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(what: string, timeoutMs: number, check: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

/** Pids whose environment has HOME under `root`: git children of a job, and anything they started. */
async function processesUnder(root: string): Promise<number[]> {
  const pids: number[] = [];
  for await (const e of Deno.readDir("/proc")) {
    if (!/^\d+$/.test(e.name)) continue;
    try {
      const environ = await Deno.readTextFile(`/proc/${e.name}/environ`);
      if (environ.split("\0").some((kv) => kv.startsWith(`HOME=${root}/`))) pids.push(Number(e.name));
    } catch {
      // Exited, or not ours.
    }
  }
  return pids;
}

async function killProcessesUnder(root: string): Promise<number[]> {
  const pids = await processesUnder(root);
  for (const pid of pids) {
    try {
      Deno.kill(pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
  return pids;
}

async function pushStarted(c: Case): Promise<boolean> {
  return await exists(`${c.ctrl}/push-started`);
}

async function tokens(
  c: Case
): Promise<Array<{ org: string; repositories: string[]; permissions: Record<string, string> }>> {
  try {
    return (await Deno.readTextFile(`${c.ctrl}/tokens.jsonl`))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

const NO_SANITIZE = { sanitizeOps: false, sanitizeResources: false };

// ---------------------------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------------------------

Deno.test("a message runs end to end through processEnvelope and is archived", NO_SANITIZE, async () => {
  const name = "org/student-e2e";
  const c = await setUp([name]);
  const s = c.students.get(name)!;
  const expected = await expectedPlan(c, name);
  const msgId = await send("handout_sync", envelope(s.id, name, c.F, c.H));
  const w = await startWorker(c, {});
  try {
    await waitFor("the message to be archived", 60_000, async () => (await archived("handout_sync")).length === 1);
    const [a] = await archived("handout_sync");
    assertEquals(a.msg_id, msgId);
    assertEquals(a.read_ct, 1);
    assertEquals((await queued("handout_sync")).length, 0, "nothing requeued");
    // The branch carries the deterministic commit, and the stub's merge moved main to it.
    assertEquals(await s.repo.ref(`refs/heads/sync-to-${c.H.slice(0, 7)}`), expected.commit);
    assertEquals(await s.repo.ref("refs/heads/main"), expected.commit);
    const row = JSON.parse(await repoRow(s.id));
    assertEquals(row.synced_handout_sha, c.H);
    assertEquals(row.synced_repo_sha, expected.commit);
    assertEquals(row.sync_data.pr_state, "merged");
    // The student token carries the write scopes, the template token reads only.
    const t = await tokens(c);
    assertEquals(
      t.map((x) => [x.repositories.join(","), JSON.stringify(x.permissions)]),
      [
        ["handout", JSON.stringify({ contents: "read" })],
        ["student-e2e", JSON.stringify({ contents: "write", pull_requests: "write", workflows: "write" })]
      ]
    );
  } finally {
    await stopWorker(w);
    await tearDown(c);
  }
});

Deno.test("the heartbeat keeps a long job's message invisible: read once, vt renewed", NO_SANITIZE, async () => {
  const name = "org/student-hb";
  const c = await setUp([name]);
  const s = c.students.get(name)!;
  await Deno.writeTextFile(`${c.ctrl}/slow-push`, "");
  const msgId = await send("handout_sync", envelope(s.id, name, c.F, c.H));
  // VT 6 s and a job held for 15 s: without renewals the message is visible again at 6 s, and
  // the second free slot reads it a second time.
  const w = await startWorker(c, {
    HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 6,
    HANDOUT_SYNC_HEARTBEAT_SECONDS: 2,
    HANDOUT_SYNC_CONCURRENCY: 2
  });
  try {
    await waitFor("the push to start", 60_000, () => pushStarted(c));
    const vts: number[] = [];
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 2500));
      const [q] = await queued("handout_sync", `msg_id = ${msgId}`);
      assertEquals(q.read_ct, 1, "read exactly once while the job runs");
      assert(new Date(q.vt).getTime() > Date.now(), "never visible while its job runs");
      vts.push(new Date(q.vt).getTime());
    }
    assert(vts[vts.length - 1] > vts[0], "the vt moved forward");
    await Deno.remove(`${c.ctrl}/slow-push`);
    await waitFor("the message to be archived", 60_000, async () => (await archived("handout_sync")).length === 1);
    assertEquals((await archived("handout_sync"))[0].read_ct, 1);
    assertEquals(events(w, "job started").length, 1);
    assert(events(w, "heartbeat").length >= 3);
  } finally {
    await stopWorker(w);
    await tearDown(c);
  }
});

Deno.test(
  "kill -9 mid-push: the message is visible again within 120 s and the re-run converges",
  NO_SANITIZE,
  async () => {
    const name = "org/student-kill";
    const c = await setUp([name]);
    const s = c.students.get(name)!;
    const expected = await expectedPlan(c, name);
    await Deno.writeTextFile(`${c.ctrl}/slow-push`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, c.F, c.H));
    // Production timing: VT 120 s, heartbeat 45 s.
    const first = await startWorker(c, {
      HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 120,
      HANDOUT_SYNC_HEARTBEAT_SECONDS: 45
    });
    await waitFor("the push to start", 60_000, () => pushStarted(c));
    first.child.kill("SIGKILL");
    const killedAt = Date.now();
    await first.status;
    // The container's death takes git with it; a SIGKILLed Deno does not, so do it here.
    const orphans = await killProcessesUnder(c.fx.root);
    assert(orphans.length > 0, "the stalled push was running when the worker died");
    await Deno.remove(`${c.ctrl}/slow-push`);
    try {
      const [q] = await queued("handout_sync", `msg_id = ${msgId}`);
      assertEquals(q.read_ct, 1);
      const visibleIn = new Date(q.vt).getTime() - killedAt;
      console.log(`visible again ${Math.round(visibleIn / 1000)} s after the kill`);
      assert(visibleIn <= 120_000 + 1000, `visible within 120 s of the kill (got ${visibleIn} ms)`);
      assertEquals((await archived("handout_sync")).length, 0);

      const second = await startWorker(c, {
        HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 120,
        HANDOUT_SYNC_HEARTBEAT_SECONDS: 45
      });
      try {
        await waitFor("the redelivered message to be archived", 150_000, async () => {
          return (await archived("handout_sync")).length === 1;
        });
        const rerunAt = Date.now();
        console.log(`re-run archived ${Math.round((rerunAt - killedAt) / 1000)} s after the kill`);
        assertEquals((await archived("handout_sync"))[0].read_ct, 2);
        assertEquals(await s.repo.ref(`refs/heads/sync-to-${c.H.slice(0, 7)}`), expected.commit);
        assertEquals(await s.repo.ref("refs/heads/main"), expected.commit);
        const row = JSON.parse(await repoRow(s.id));
        assertEquals([row.synced_handout_sha, row.synced_repo_sha], [c.H, expected.commit]);
      } finally {
        await stopWorker(second);
      }
    } finally {
      await tearDown(c);
    }
  }
);

Deno.test(
  "SIGTERM: a job that finishes inside the grace is archived, and nothing new is read",
  NO_SANITIZE,
  async () => {
    const [a, b] = ["org/student-term-a", "org/student-term-b"];
    const c = await setUp([a, b]);
    const sa = c.students.get(a)!;
    const sb = c.students.get(b)!;
    await Deno.writeTextFile(`${c.ctrl}/slow-push`, "");
    const first = await send("handout_sync", envelope(sa.id, a, c.F, c.H));
    const w = await startWorker(c, { HANDOUT_SYNC_SHUTDOWN_GRACE_SECONDS: 60, HANDOUT_SYNC_CONCURRENCY: 2 });
    try {
      await waitFor("the push to start", 60_000, () => pushStarted(c));
      w.child.kill("SIGTERM");
      await waitFor(
        "the worker to stop reading",
        10_000,
        async () => events(w, "stop requested; no further reads").length === 1
      );
      // Sent after SIGTERM, with a slot free: it must not be read.
      const second = await send("handout_sync", envelope(sb.id, b, c.F, c.H));
      await new Promise((r) => setTimeout(r, 3000));
      await Deno.remove(`${c.ctrl}/slow-push`);
      const status = await w.status;
      assertEquals(status.code, 0);
      assertEquals(
        (await archived("handout_sync")).map((m) => m.msg_id),
        [first],
        "the in-flight job finished and was archived"
      );
      const [q] = await queued("handout_sync", `msg_id = ${second}`);
      assertEquals(q.read_ct, 0, "the message sent after SIGTERM was never read");
      assertEquals(JSON.parse(await repoRow(sa.id)).synced_handout_sha, c.H);
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "SIGTERM: past the grace, the job is aborted, its git killed, and its message left unarchived",
  NO_SANITIZE,
  async () => {
    const name = "org/student-term-abort";
    const c = await setUp([name]);
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/slow-push`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, c.F, c.H));
    const w = await startWorker(c, { HANDOUT_SYNC_SHUTDOWN_GRACE_SECONDS: 3 });
    try {
      await waitFor("the push to start", 60_000, () => pushStarted(c));
      const before = JSON.parse(await repoRow(s.id));
      const signalledAt = Date.now();
      w.child.kill("SIGTERM");
      const status = await w.status;
      console.log(`exited ${Math.round((Date.now() - signalledAt) / 1000)} s after SIGTERM`);
      assertEquals(status.code, 0);
      assertEquals(await processesUnder(c.fx.root), [], "no git child outlives the worker");
      assertEquals((await archived("handout_sync")).length, 0, "the aborted job's message is not archived");
      const q = await queued("handout_sync");
      assertEquals(
        q.map((m) => [m.msg_id, m.read_ct]),
        [[msgId, 1]],
        "and not requeued as a new message"
      );
      // The fenced job wrote nothing after the abort: the row still holds the job's in_progress marker.
      const after = JSON.parse(await repoRow(s.id));
      assertEquals(after.sync_data.status, "in_progress");
      assertEquals(after.sync_data, before.sync_data);
      assertEquals(events(w, "shutdown grace over; aborting job without archiving it").length, 1);
      assertEquals(await circuitTrace(), { breakers: 0, errors: 0 }, "an aborted job opens no circuit");
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

/** Rows of the two tables the generic error path writes when it opens a circuit. */
async function circuitTrace(): Promise<{ breakers: number; errors: number }> {
  return {
    breakers: Number(await sql(`select count(*) from public.github_circuit_breakers`)),
    errors: Number(await sql(`select count(*) from public.github_async_errors`))
  };
}

/**
 * A git failure that says nothing about GitHub's health (build plan WP5 review, item 4): the
 * job records why on the row and leaves its message for redelivery. No requeue, no circuit, and
 * the read cap dead-letters it. `fail` makes the push fail; `read_ct` starts at 4 so the first
 * attempt is the fifth read and the redelivery the sixth, which the cap refuses.
 */
async function redeliveryCase(
  name: string,
  settings: Record<string, number>,
  fail: (c: Case) => Promise<void>,
  expectKind: string,
  check: (c: Case) => Promise<void> = () => Promise.resolve()
): Promise<void> {
  const c = await setUp([name], { recorded: false });
  const s = c.students.get(name)!;
  await fail(c);
  const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
  await sql(`update pgmq.q_handout_sync set read_ct = 4 where msg_id = ${msgId}`);
  const w = await startWorker(c, {
    HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 10,
    HANDOUT_SYNC_HEARTBEAT_SECONDS: 2,
    ...settings
  });
  try {
    await waitFor("the first attempt to finish", 90_000, async () => events(w, "job finished").length === 1);
    await check(c);
    // Left in the queue, not archived and not replaced by a delayed copy.
    assertEquals(
      (await queued("handout_sync")).map((m) => [m.msg_id, m.read_ct]),
      [[msgId, 5]]
    );
    assertEquals((await archived("handout_sync")).length, 0);
    assertEquals(await circuitTrace(), { breakers: 0, errors: 0 }, "no circuit opened, no error counted");
    const row = JSON.parse(await repoRow(s.id));
    assertEquals([row.sync_data.status, row.sync_data.error_kind, row.sync_data.msg_id], ["error", expectKind, msgId]);
    assertEquals(await s.repo.ref(`refs/heads/sync-to-${c.H.slice(0, 7)}`), null, "nothing was pushed");

    // Redelivered after the VT as read 6, which the cap sends to handout_sync_dlq.
    await waitFor("the redelivery to dead-letter", 60_000, async () => (await queued("handout_sync_dlq")).length === 1);
    assertEquals(
      (await archived("handout_sync")).map((m) => [m.msg_id, m.read_ct]),
      [[msgId, 6]]
    );
    assertEquals((await queued("handout_sync")).length, 0);
    assertEquals(await circuitTrace(), { breakers: 0, errors: 0 });
    assertEquals(events(w, "job started").length, 2, "one attempt, then the capped redelivery");
    // The dead-letter note is merged into the attempt's note: the kind and its error survive.
    const after = JSON.parse(await repoRow(s.id));
    assertEquals([after.sync_data.status, after.sync_data.error_kind], ["error", expectKind]);
    assertEquals(after.sync_data.dead_letter_queue, "handout_sync_dlq");
    assert(
      String(after.sync_data.last_sync_error).includes(`Last failure (${expectKind})`),
      after.sync_data.last_sync_error
    );
  } finally {
    await stopWorker(w);
    await tearDown(c);
  }
}

Deno.test(
  "a job past its deadline: git killed, error on the row, redelivered by VT, no circuit, capped",
  NO_SANITIZE,
  async () => {
    await redeliveryCase(
      "org/student-deadline",
      { HANDOUT_SYNC_JOB_DEADLINE_SECONDS: 5 },
      (c) => Deno.writeTextFile(`${c.ctrl}/slow-push`, ""),
      "deadline_exceeded",
      async (c) => {
        assert(await pushStarted(c), "the deadline hit mid-push");
        assertEquals(await processesUnder(c.fx.root), [], "no orphan git, and no sleeping push, remains");
      }
    );
  }
);

Deno.test("a full disk: error on the row, redelivered by VT, no circuit, capped", NO_SANITIZE, async () => {
  await redeliveryCase(
    "org/student-enospc",
    {},
    (c) =>
      Deno.writeTextFile(`${c.ctrl}/push-fail`, "fatal: unable to write new index file: No space left on device\n"),
    "disk_full"
  );
});

Deno.test("a network failure still takes the generic path: circuit opened, delayed requeue", NO_SANITIZE, async () => {
  const name = "org/student-network";
  const c = await setUp([name], { recorded: false });
  const s = c.students.get(name)!;
  await Deno.writeTextFile(
    `${c.ctrl}/push-fail`,
    "error: RPC failed; curl 56 Recv failure: Connection reset by peer\n"
  );
  const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
  const w = await startWorker(c, {});
  try {
    await waitFor("the job to fail and be requeued", 60_000, async () => (await archived("handout_sync")).length === 1);
    assertEquals((await archived("handout_sync"))[0].msg_id, msgId);
    const q = await queued("handout_sync");
    assertEquals(q.length, 1);
    assertEquals(q[0].message.retry_count, 1);
    // processEnvelope's generic path: a 30 s delay behind the org/method circuit it just opened.
    assert(new Date(q[0].vt).getTime() > Date.now() + 15_000, "the retry is delayed");
    const trace = await circuitTrace();
    assert(trace.breakers > 0 && trace.errors > 0, `circuit opened and error counted: ${JSON.stringify(trace)}`);
    const row = JSON.parse(await repoRow(s.id));
    assertEquals(row.sync_data.status, "error");
    assertEquals(row.sync_data.error_kind, undefined);
  } finally {
    await stopWorker(w);
    await tearDown(c);
  }
});

Deno.test("read_ct > 5 moves the message to handout_sync_dlq with the error on the row", NO_SANITIZE, async () => {
  const name = "org/student-poison";
  const c = await setUp([name]);
  const s = c.students.get(name)!;
  const msgId = await send("handout_sync", envelope(s.id, name, c.F, c.H));
  // Five earlier deliveries that each died without a trace.
  await sql(`update pgmq.q_handout_sync set read_ct = 5 where msg_id = ${msgId}`);
  const asyncDlqBefore = Number(await sql(`select count(*) from pgmq.q_async_calls_dlq`));
  const w = await startWorker(c, {});
  try {
    await waitFor("the message to leave handout_sync", 60_000, async () => (await queued("handout_sync")).length === 0);
    const dlq = await queued("handout_sync_dlq");
    assertEquals(dlq.length, 1);
    assertEquals((dlq[0].message.args as { repository_id: number }).repository_id, s.id);
    assertEquals(
      (await archived("handout_sync")).map((m) => [m.msg_id, m.read_ct]),
      [[msgId, 6]]
    );
    assertEquals(Number(await sql(`select count(*) from pgmq.q_async_calls_dlq`)), asyncDlqBefore);
    const row = JSON.parse(await repoRow(s.id));
    assertEquals(row.sync_data.status, "error");
    assert(String(row.sync_data.last_sync_error).includes("handout_sync_dlq"), row.sync_data.last_sync_error);
    assertEquals(await pushStarted(c), false, "the poison message ran no sync");
  } finally {
    await stopWorker(w);
    await tearDown(c);
  }
});

Deno.test(
  "a shadow message plans only: row untouched, nothing pushed, one prediction, none on redelivery",
  NO_SANITIZE,
  async () => {
    const name = "org/student-shadow";
    const c = await setUp([name]);
    const s = c.students.get(name)!;
    const expected = await expectedPlan(c, name);
    const rowBefore = await repoRow(s.id);
    const refsBefore = await s.repo.refs();
    const shadow = envelope(s.id, name, c.F, c.H, { shadow: true });
    (shadow.args as Record<string, unknown>).synced_repo_sha = s.S;
    const msgId = await send("handout_sync", shadow);
    const w = await startWorker(c, {});
    try {
      await waitFor(
        "the shadow message to be archived",
        60_000,
        async () => (await archived("handout_sync")).length === 1
      );
      const results = await sqlJson<Array<Record<string, unknown>>>(
        `select msg_id, repository_id, to_sha, from_sha, synced_repo_sha, predicted_tree, predicted_commit_parent, unresolved, error from public.handout_sync_shadow_results`
      );
      assertEquals(results, [
        {
          msg_id: msgId,
          repository_id: s.id,
          to_sha: c.H,
          from_sha: c.F,
          synced_repo_sha: s.S,
          predicted_tree: expected.tree,
          predicted_commit_parent: s.S,
          unresolved: [],
          error: null
        }
      ]);
      assertEquals(await repoRow(s.id), rowBefore, "the repositories row is byte-identical");
      assertEquals(await s.repo.refs(), refsBefore, "nothing was pushed");
      assertEquals(await pushStarted(c), false, "no push was even attempted");
      // Both tokens are read-only.
      for (const t of await tokens(c)) assertEquals(t.permissions, { contents: "read" });
      assertEquals((await tokens(c)).length, 2);

      // Redelivery of the same message (its pod died after the insert, before the archive).
      await sql(`
      insert into pgmq.q_handout_sync (msg_id, read_ct, enqueued_at, vt, message) overriding system value
        select msg_id, read_ct, enqueued_at, now(), message from pgmq.a_handout_sync where msg_id = ${msgId};
      delete from pgmq.a_handout_sync where msg_id = ${msgId};`);
      await waitFor("the redelivery to be archived", 60_000, async () => (await archived("handout_sync")).length === 1);
      assertEquals((await archived("handout_sync"))[0].read_ct, 2);
      assertEquals(Number(await sql(`select count(*) from public.handout_sync_shadow_results`)), 1);
      assertEquals(await repoRow(s.id), rowBefore);
      assertEquals(events(w, "shadow recorded").length, 2);
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test("a shadow copy of a fork_merge_upstream sync is skipped, recorded and archived", NO_SANITIZE, async () => {
  const name = "org/student-shadow-fork";
  const c = await setUp([name]);
  const s = c.students.get(name)!;
  const rowBefore = await repoRow(s.id);
  const shadow = envelope(s.id, name, c.F, c.H, { shadow: true });
  Object.assign(shadow.args, { synced_repo_sha: s.S, sync_strategy: "fork_merge_upstream" });
  const msgId = await send("handout_sync", shadow);
  const w = await startWorker(c, {});
  try {
    await waitFor(
      "the shadow message to be archived",
      60_000,
      async () => (await archived("handout_sync")).length === 1
    );
    assertEquals(
      await sqlJson(`select msg_id, predicted_tree, unresolved, error from public.handout_sync_shadow_results`),
      [{ msg_id: msgId, predicted_tree: null, unresolved: null, error: "skipped: fork_merge_upstream" }]
    );
    assertEquals(await tokens(c), [], "nothing planned: no token minted");
    assertEquals(await repoRow(s.id), rowBefore);
  } finally {
    await stopWorker(w);
    await tearDown(c);
  }
});

/**
 * A scrape the way Prometheus makes it: raw HTTP/1.1 with `Accept-Encoding: gzip`, the body
 * decoded according to the response's own Content-Encoding and transfer framing. fetch() would
 * hide both (it negotiates and decompresses by itself), and curl without `--compressed` never asks
 * for gzip, so neither can catch a server that labels a plain body gzip or the reverse.
 */
async function rawScrape(port: number, acceptGzip: boolean): Promise<{ headers: Map<string, string>; body: string }> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port });
  const request =
    `GET /metrics HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUser-Agent: Prometheus/3.1.0\r\n` +
    `Accept: text/plain;version=0.0.4\r\n${acceptGzip ? "Accept-Encoding: gzip\r\n" : ""}Connection: close\r\n\r\n`;
  await conn.write(new TextEncoder().encode(request));
  const chunks: Uint8Array[] = [];
  for await (const c of conn.readable) chunks.push(c);
  const raw = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    raw.set(c, o);
    o += c.length;
  }
  const split = raw.findIndex((_, i) => raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10);
  const head = new TextDecoder().decode(raw.slice(0, split)).split("\r\n");
  assert(head[0].startsWith("HTTP/1.1 200"), head[0]);
  const headers = new Map(
    head.slice(1).map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()])
  );
  let body = raw.slice(split + 4);
  if (headers.get("transfer-encoding") === "chunked") {
    const parts: Uint8Array[] = [];
    let i = 0;
    while (true) {
      const eol = body.findIndex((_, j) => j >= i && body[j] === 13 && body[j + 1] === 10);
      const size = parseInt(new TextDecoder().decode(body.slice(i, eol)), 16);
      if (size === 0) break;
      parts.push(body.slice(eol + 2, eol + 2 + size));
      i = eol + 2 + size + 2;
    }
    body = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
    let k = 0;
    for (const part of parts) {
      body.set(part, k);
      k += part.length;
    }
  }
  if (headers.get("content-encoding") === "gzip") {
    const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip"));
    return { headers, body: await new Response(stream).text() };
  }
  return { headers, body: new TextDecoder().decode(body) };
}

Deno.test(
  "/metrics answers a gzip-sending scraper with a valid gzip body of the worker's series",
  NO_SANITIZE,
  async () => {
    const name = "org/student-metrics";
    const c = await setUp([name]);
    const s = c.students.get(name)!;
    await send("handout_sync", envelope(s.id, name, c.F, c.H));
    const w = await startWorker(c, { HANDOUT_SYNC_WORK_LIMIT_BYTES: 20 * 1024 ** 3 });
    try {
      await waitFor("the message to be archived", 60_000, async () => (await archived("handout_sync")).length === 1);
      // The /work size is filled in by a background walk the first scrape starts.
      await rawScrape(w.port, true);
      await new Promise((r) => setTimeout(r, 1000));
      const gz = await rawScrape(w.port, true);
      assertEquals(gz.headers.get("content-encoding"), "gzip", "a gzip-asking scraper gets gzip");
      const plain = await rawScrape(w.port, false);
      assertEquals(plain.headers.get("content-encoding"), undefined, "and a plain one gets plain text");
      for (const body of [gz.body, plain.body]) {
        for (const series of [
          'pawtograder_handout_sync_jobs_total{kind="sync",outcome="ok"} 1',
          "pawtograder_handout_sync_up 1",
          "pawtograder_handout_sync_concurrency 2",
          "pawtograder_handout_sync_jobs_in_flight 0",
          `pawtograder_handout_sync_work_limit_bytes ${20 * 1024 ** 3}`,
          'pawtograder_handout_sync_job_duration_seconds_count{kind="sync"} 1',
          'pawtograder_handout_sync_git_calls_total{op="push",result="ok"} 1'
        ]) {
          assert(body.includes(series), `missing ${series}`);
        }
        const work = /^pawtograder_handout_sync_work_bytes (\d+)$/m.exec(body);
        assert(work && Number(work[1]) > 0, "the template cache under /work is measured");
      }
      // The exposition parses, if a container runtime can run promtool.
      const docker = await new Deno.Command("docker", { args: ["version"], stdout: "null", stderr: "null" })
        .output()
        .catch(() => null);
      if (docker?.success) {
        const child = new Deno.Command("docker", {
          args: ["run", "--rm", "-i", "--entrypoint", "promtool", "prom/prometheus:v3.1.0", "check", "metrics"],
          stdin: "piped",
          stdout: "piped",
          stderr: "piped"
        }).spawn();
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(gz.body));
        await writer.close();
        const out = await child.output();
        const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
        assert(out.success, `promtool check metrics: ${text}`);
        console.log(`promtool check metrics: ok${text.trim() ? ` (${text.trim()})` : ""}`);
      }
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "get_async_queue_sizes reports handout_sync and handout_sync_dlq, service_role only",
  NO_SANITIZE,
  async () => {
    await resetDb();
    await send("handout_sync", { method: "sync_repo_to_handout", args: {} });
    await send("handout_sync_dlq", { method: "sync_repo_to_handout", args: {} });
    await send("handout_sync_dlq", { method: "sync_repo_to_handout", args: {} });
    // Backdate one message so its age is measurable.
    await sql(`update pgmq.q_handout_sync_dlq set enqueued_at = now() - interval '600 seconds'`);
    const res = await fetch(`${API_URL}/rest/v1/rpc/get_async_queue_sizes`, {
      method: "POST",
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json"
      },
      body: "{}"
    });
    assertEquals(res.status, 200);
    const [row] = await res.json();
    assertEquals([row.handout_sync_queue_size, row.handout_sync_dlq_queue_size], [1, 2]);
    assert(row.handout_sync_oldest_seconds >= 0 && row.handout_sync_oldest_seconds < 60, JSON.stringify(row));
    assert(row.handout_sync_dlq_oldest_seconds >= 600, JSON.stringify(row));
    // The columns that were there before are still there.
    for (const k of ["async_queue_size", "dlq_queue_size", "notification_emails_oldest_seconds"]) assert(k in row, k);
    assertEquals(
      await sql(
        `select has_function_privilege('anon', 'public.get_async_queue_sizes()', 'execute')::text || ',' ||
              has_function_privilege('authenticated', 'public.get_async_queue_sizes()', 'execute')::text`
      ),
      "false,false"
    );
    await resetDb();
  }
);

// ---------------------------------------------------------------------------------------------
// Round C (WP5 review): guarded dead-letter write, REST after an abort, timeouts, shadow edges
// ---------------------------------------------------------------------------------------------

Deno.test(
  "a dead-lettered revision does not overwrite the newer revision that landed meanwhile",
  NO_SANITIZE,
  async () => {
    const name = "org/student-dlq-race";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/push-fail`, "fatal: unable to write new index file: No space left on device\n");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    await sql(`update pgmq.q_handout_sync set read_ct = 4 where msg_id = ${msgId}`);
    const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 10, HANDOUT_SYNC_HEARTBEAT_SECONDS: 2 });
    try {
      // Attempt 5 fails locally and leaves its note.
      await waitFor("the fifth attempt to finish", 60_000, async () => events(w, "job finished").length === 1);
      assertEquals(JSON.parse(await repoRow(s.id)).sync_data.error_kind, "disk_full");
      // Meanwhile a newer revision H3 landed through its own pull request, as the handler records it.
      const H3 = await c.template.commitOn("main", { ...AFTER, "src/Third.java": "class Third {}\n" });
      await sql(`update public.repositories set synced_handout_sha = '${H3}', desired_handout_sha = '${H3}',
      synced_repo_sha = '${s.S}', sync_data = '{"pr_number": 9, "pr_state": "merged", "merge_sha": "${s.S}",
      "branch_name": "sync-to-${H3.slice(0, 7)}", "last_sync_attempt": "2026-11-02T00:00:00Z"}'::jsonb where id = ${s.id}`);
      const landed = await repoRow(s.id);
      // Attempt 6 is over the cap: dead-lettered, and the row is left exactly as H3 wrote it.
      await waitFor(
        "the redelivery to dead-letter",
        60_000,
        async () => (await queued("handout_sync_dlq")).length === 1
      );
      assertEquals(await repoRow(s.id), landed, "H3's sync_data survives H2's dead-letter step");
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "a deleted message mid-job (lost): fenced, git killed, nothing archived or written",
  NO_SANITIZE,
  async () => {
    const name = "org/student-lost";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/slow-push`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 6, HANDOUT_SYNC_HEARTBEAT_SECONDS: 2 });
    try {
      await waitFor("the push to start", 60_000, () => pushStarted(c));
      const before = await repoRow(s.id);
      // Cancelled under the job, as an assignment delete does.
      await sql(`select pgmq.delete('handout_sync', ${msgId}::bigint)`);
      await waitFor("the job to finish", 30_000, async () => events(w, "job finished").length === 1);
      assertEquals(events(w, "message no longer claimed by this read; aborting its job").length, 1);
      assertEquals(events(w, "job finished")[0].aborted, "lost");
      assertEquals(await processesUnder(c.fx.root), [], "git killed");
      assertEquals(await repoRow(s.id), before, "the fenced job wrote nothing");
      assertEquals([(await queued("handout_sync")).length, (await archived("handout_sync")).length], [0, 0]);
      assertEquals(await circuitTrace(), { breakers: 0, errors: 0 });
      assertEquals(await s.repo.ref(`refs/heads/sync-to-${c.H.slice(0, 7)}`), null);
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "a claim taken by another reader mid-job (read_ct moved on): fenced, aborted as lost, its lease left alone",
  NO_SANITIZE,
  async () => {
    const name = "org/student-stolen";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/slow-push`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    // VT 10 s, heartbeat 2 s: one slow renewal under load is retried, not fenced as vt_lapsing,
    // so the beat after the steal is the one that decides.
    const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 10, HANDOUT_SYNC_HEARTBEAT_SECONDS: 2 });
    try {
      await waitFor("the push to start", 60_000, () => pushStarted(c));
      const before = await repoRow(s.id);
      // What a second reader's pgmq read does once the VT lapsed: read_ct + 1 and its own VT.
      await sql(
        `update pgmq.q_handout_sync set read_ct = read_ct + 1, vt = now() + interval '10 minutes' where msg_id = ${msgId}`
      );
      const [stolen] = await queued("handout_sync", `msg_id = ${msgId}`);
      await waitFor("the job to finish", 30_000, async () => events(w, "job finished").length === 1);
      const seen = JSON.stringify(w.log.filter((l) => l.startsWith('{"component"')));
      assertEquals(events(w, "job finished")[0].aborted, "lost", seen);
      const lost = events(w, "message no longer claimed by this read; aborting its job");
      assertEquals(lost.length, 1, seen);
      assertEquals([lost[0].msg_id, lost[0].read_ct], [msgId, 1]);
      assertEquals(await processesUnder(c.fx.root), [], "git killed");
      assertEquals(await repoRow(s.id), before, "the fenced job wrote nothing");
      // The other reader's claim is untouched: same read_ct, and the VT this worker did not extend.
      const [q] = await queued("handout_sync", `msg_id = ${msgId}`);
      assertEquals([q.read_ct, q.vt], [2, stolen.vt]);
      assertEquals((await archived("handout_sync")).length, 0);
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "deadline-settle: a job stuck in REST is fenced, keeps its slot, then the redelivery converges",
  NO_SANITIZE,
  async () => {
    const name = "org/student-settle";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/hang-pr-create`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    const w = await startWorker(c, {
      HANDOUT_SYNC_CONCURRENCY: 1,
      HANDOUT_SYNC_JOB_DEADLINE_SECONDS: 5,
      WP5_DEADLINE_SETTLE_MS: 3000,
      HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 6,
      HANDOUT_SYNC_HEARTBEAT_SECONDS: 2
    });
    try {
      const settle = "job did not settle after its deadline; fencing it, slot held until it returns";
      await waitFor("the settle fence", 30_000, async () => events(w, settle).length === 1);
      // Renewals stopped, so the message is visible again within one VT; with the only slot still
      // held by the stuck job, this worker must not read it a second time.
      await new Promise((r) => setTimeout(r, 9000));
      const [q] = await queued("handout_sync", `msg_id = ${msgId}`);
      assertEquals(q.read_ct, 1, "concurrency 1 is not exceeded while the stuck job holds its slot");
      assert(new Date(q.vt).getTime() <= Date.now(), "and the message is visible again");
      const rowWhileStuck = await repoRow(s.id);
      // GitHub answers the stuck request, so the stuck job's PR exists. Every write it then tries is
      // refused by the fence, and only after it returns does the slot free up for the redelivery.
      // Reads are held off meanwhile, so the row checked below is the stuck job's doing alone.
      await Deno.writeTextFile(`${c.ctrl}/hang-read`, "");
      await Deno.remove(`${c.ctrl}/hang-pr-create`);
      await waitFor("the stuck job to return", 90_000, async () => events(w, "job finished").length === 1);
      assertEquals(events(w, "job finished")[0].aborted, "deadline");
      assertEquals(events(w, "job finished")[0].fenced, true);
      assertEquals(await repoRow(s.id), rowWhileStuck, "the fenced job wrote nothing after it returned");
      assertEquals(await circuitTrace(), { breakers: 0, errors: 0 }, "and opened no circuit");
      await Deno.remove(`${c.ctrl}/hang-read`);
      await waitFor("the redelivery to be archived", 60_000, async () => (await archived("handout_sync")).length === 1);
      assertEquals((await archived("handout_sync"))[0].read_ct, 2);
      const rest = (await Deno.readTextFile(`${c.ctrl}/rest.jsonl`))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l).route);
      assertEquals(rest.filter((r) => r.startsWith("POST ")).length, 1, "the redelivery reused the stuck job's PR");
      // With no recorded handout revision the sync leaves files to the student, so the PR stays open.
      const row = JSON.parse(await repoRow(s.id));
      assertEquals([row.sync_data.pr_state, row.sync_data.pr_number], ["open", 1]);
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "redeliver_kind losing the write race retires the job (retireStaleSync), no note, no circuit",
  NO_SANITIZE,
  async () => {
    const name = "org/student-race";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/slow-push`, "");
    await Deno.writeTextFile(`${c.ctrl}/push-fail`, "fatal: unable to write new index file: No space left on device\n");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    const w = await startWorker(c, {});
    try {
      await waitFor("the push to start", 60_000, () => pushStarted(c));
      // A newer revision was queued while this one ran: the row now waits for something else.
      const H3 = await c.template.commitOn("main", { ...AFTER, "src/Third.java": "class Third {}\n" });
      await sql(`update public.repositories set desired_handout_sha = '${H3}' where id = ${s.id}`);
      await Deno.remove(`${c.ctrl}/slow-push`);
      await waitFor("the job to be retired", 60_000, async () => (await archived("handout_sync")).length === 1);
      assertEquals((await archived("handout_sync"))[0].msg_id, msgId);
      assertEquals((await queued("handout_sync")).length, 0, "superseded, so not requeued");
      const row = JSON.parse(await repoRow(s.id));
      assertEquals(row.sync_data.status, "in_progress", "the lost write left no error note");
      assertEquals(row.sync_data.error_kind, undefined);
      assertEquals(await circuitTrace(), { breakers: 0, errors: 0 });
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "a hung set_vt_if_claimed times out; once the VT would lapse the job is fenced and aborted",
  NO_SANITIZE,
  async () => {
    const name = "org/student-hang-vt";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/slow-push`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    // VT 8 s, heartbeat 2 s: the queue-call timeout is 3 s.
    const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 8, HANDOUT_SYNC_HEARTBEAT_SECONDS: 2 });
    try {
      await waitFor("the push to start", 60_000, () => pushStarted(c));
      const before = await repoRow(s.id);
      await Deno.writeTextFile(`${c.ctrl}/hang-set-vt`, "");
      const lapse = "visibility timeout lapsing without a renewal; fencing the job";
      await waitFor("the VT-lapse fence", 30_000, async () => events(w, lapse).length === 1);
      await waitFor("the job to finish", 30_000, async () => events(w, "job finished").length === 1);
      assert(events(w, "heartbeat failed").length >= 1, "the hung renewal timed out");
      assertEquals(events(w, "job finished")[0].aborted, "vt_lapsing");
      assertEquals(await processesUnder(c.fx.root), [], "git killed");
      assertEquals(await repoRow(s.id), before, "the fenced job wrote nothing");
      assertEquals((await archived("handout_sync")).length, 0);
      const metrics = (await rawScrape(w.port, false)).body;
      assert(/pawtograder_handout_sync_heartbeats_total\{result="error"\} [1-9]/.test(metrics), metrics);
      assert(metrics.includes('outcome="aborted_vt_lapsing"} 1'), "counted as aborted_vt_lapsing");
      // With renewals back, the redelivery runs to the end.
      await Deno.remove(`${c.ctrl}/hang-set-vt`);
      await Deno.remove(`${c.ctrl}/slow-push`);
      await waitFor("the redelivery to be archived", 60_000, async () => (await archived("handout_sync")).length === 1);
      assertEquals((await archived("handout_sync"))[0].msg_id, msgId);
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test("a hung queue read times out and the loop keeps turning (/healthz stays 200)", NO_SANITIZE, async () => {
  const c = await setUp([]);
  await Deno.writeTextFile(`${c.ctrl}/hang-read`, "");
  const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 6, HANDOUT_SYNC_HEARTBEAT_SECONDS: 2 });
  try {
    await waitFor("two timed-out reads", 30_000, async () => events(w, "queue read failed").length >= 2);
    const r = await fetch(`http://127.0.0.1:${w.port}/healthz`);
    assertEquals(r.status, 200, await r.text());
  } finally {
    await stopWorker(w);
    await tearDown(c);
  }
});

Deno.test("a finished job is not relabelled by a renewal racing its archive", NO_SANITIZE, async () => {
  const name = "org/student-archive-race";
  const c = await setUp([name], { recorded: false });
  const s = c.students.get(name)!;
  // The archive lands at once and its answer takes 4 s, across two heartbeats.
  await Deno.writeTextFile(`${c.ctrl}/slow-archive`, "4");
  await send("handout_sync", envelope(s.id, name, null, c.H));
  const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 4, HANDOUT_SYNC_HEARTBEAT_SECONDS: 1 });
  try {
    await waitFor("the job to finish", 60_000, async () =>
      (await rawScrape(w.port, false)).body.includes("jobs_total{")
    );
    const metrics = (await rawScrape(w.port, false)).body;
    assert(metrics.includes('pawtograder_handout_sync_jobs_total{kind="sync",outcome="ok"} 1'), metrics);
    assertEquals(events(w, "message no longer claimed by this read; aborting its job").length, 0);
  } finally {
    await stopWorker(w);
    await tearDown(c);
  }
});

Deno.test(
  "shadow edges: a malformed copy is archived unrecorded; an unrecordable one is archived past the cap",
  NO_SANITIZE,
  async () => {
    const name = "org/student-shadow-edges";
    const c = await setUp([name]);
    const s = c.students.get(name)!;
    const bad = await send("handout_sync", {
      method: "sync_repo_to_handout",
      args: { repository_id: "x" },
      shadow: true
    });
    const w = await startWorker(c, {});
    try {
      await waitFor(
        "the malformed copy to be archived",
        30_000,
        async () => (await archived("handout_sync")).length === 1
      );
      assertEquals((await archived("handout_sync"))[0].msg_id, bad);
      assertEquals(Number(await sql(`select count(*) from public.handout_sync_shadow_results`)), 0);
      assert((await rawScrape(w.port, false)).body.includes('shadow_messages_total{result="rejected"} 1'));

      // The results table refuses the insert. Below the cap the message stays for another try;
      // over it, it is archived anyway.
      await sql(`revoke insert on public.handout_sync_shadow_results from service_role`);
      const shadow = envelope(s.id, name, c.F, c.H, { shadow: true });
      Object.assign(shadow.args, { synced_repo_sha: s.S });
      const early = await send("handout_sync", shadow);
      await waitFor(
        "the failed record",
        30_000,
        async () => events(w, "job finished").length + events(w, "job threw").length >= 1
      );
      await new Promise((r) => setTimeout(r, 500));
      assertEquals((await queued("handout_sync", `msg_id = ${early}`)).length, 1, "below the cap: left for redelivery");
      await sql(`update pgmq.q_handout_sync set read_ct = 5, vt = now() where msg_id = ${early}`);
      await waitFor(
        "the over-cap copy to be archived",
        30_000,
        async () => (await archived("handout_sync", `msg_id = ${early}`)).length === 1
      );
      assert((await rawScrape(w.port, false)).body.includes('shadow_messages_total{result="record_failed"} 2'));
    } finally {
      await sql(`grant insert on public.handout_sync_shadow_results to service_role`);
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// Claim-checked retirement: a worker that lost its claim changes nothing
// ---------------------------------------------------------------------------------------------

/** What a second reader's pgmq read does once the VT lapsed: read_ct + 1 and its own VT. */
async function stealClaim(msgId: number): Promise<QueueRow> {
  await sql(
    `update pgmq.q_handout_sync set read_ct = read_ct + 1, vt = now() + interval '10 minutes' where msg_id = ${msgId}`
  );
  const [stolen] = await queued("handout_sync", `msg_id = ${msgId}`);
  return stolen;
}

/** Waits for the harness to hold a claim-checked call (`ctrl/hold-claimed`) and names it. */
async function heldClaimedCall(c: Case): Promise<string> {
  await waitFor("a claim-checked call to be held", 90_000, () => exists(`${c.ctrl}/claimed-held`));
  return (await Deno.readTextFile(`${c.ctrl}/claimed-held`)).trim();
}

Deno.test(
  "a claim stolen before the success ack: handout_worker_ack answers not_owner and archives nothing",
  NO_SANITIZE,
  async () => {
    const name = "org/student-ack-stolen";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/hold-claimed`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 10, HANDOUT_SYNC_HEARTBEAT_SECONDS: 2 });
    try {
      assertEquals(await heldClaimedCall(c), "handout_worker_ack", "the sync finished and only the ack is left");
      const stolen = await stealClaim(msgId);
      await Deno.remove(`${c.ctrl}/hold-claimed`);
      await waitFor("the job to be counted", 30_000, async () =>
        (await rawScrape(w.port, false)).body.includes("jobs_total{")
      );
      const metrics = (await rawScrape(w.port, false)).body;
      assert(metrics.includes('pawtograder_handout_sync_jobs_total{kind="sync",outcome="ok_not_owner"} 1'), metrics);
      const skipped = events(w, "ack skipped: message no longer claimed by this read");
      assertEquals(
        skipped.map((e) => [e.msg_id, e.read_ct]),
        [[msgId, 1]]
      );
      // The new holder's delivery is untouched: same read_ct, same VT, not archived.
      const [q] = await queued("handout_sync", `msg_id = ${msgId}`);
      assertEquals([q.read_ct, q.vt], [2, stolen.vt]);
      assertEquals((await archived("handout_sync")).length, 0);
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "a claim stolen before the generic-path requeue: handout_worker_requeue sends no copy and archives nothing",
  NO_SANITIZE,
  async () => {
    const name = "org/student-requeue-stolen";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(
      `${c.ctrl}/push-fail`,
      "error: RPC failed; curl 56 Recv failure: Connection reset by peer\n"
    );
    await Deno.writeTextFile(`${c.ctrl}/hold-claimed`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 10, HANDOUT_SYNC_HEARTBEAT_SECONDS: 2 });
    try {
      assertEquals(await heldClaimedCall(c), "handout_worker_requeue");
      const stolen = await stealClaim(msgId);
      await Deno.remove(`${c.ctrl}/hold-claimed`);
      await waitFor("the job to finish", 30_000, async () => events(w, "job finished").length === 1);
      assertEquals(events(w, "job finished")[0].ok, false, "processEnvelope left the message to the requeue");
      // No replacement on the queue, and the original is still the new holder's.
      assertEquals(
        (await queued("handout_sync")).map((m) => [m.msg_id, m.read_ct, m.vt]),
        [[msgId, 2, stolen.vt]]
      );
      assertEquals((await archived("handout_sync")).length, 0);
      // Exactly one claim-checked call, and no ack after it.
      assertEquals((await Deno.readTextFile(`${c.ctrl}/claimed-held`)).trim(), "handout_worker_requeue");
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);

Deno.test(
  "a claim stolen before the read-cap dead-letter: nothing reaches handout_sync_dlq, nothing archived or written",
  NO_SANITIZE,
  async () => {
    const name = "org/student-dlq-stolen";
    const c = await setUp([name], { recorded: false });
    const s = c.students.get(name)!;
    await Deno.writeTextFile(`${c.ctrl}/hold-claimed`, "");
    const msgId = await send("handout_sync", envelope(s.id, name, null, c.H));
    // Five earlier reads: this one is the sixth, over the cap.
    await sql(`update pgmq.q_handout_sync set read_ct = 5 where msg_id = ${msgId}`);
    const before = await repoRow(s.id);
    const w = await startWorker(c, { HANDOUT_SYNC_VISIBILITY_TIMEOUT_SECONDS: 10, HANDOUT_SYNC_HEARTBEAT_SECONDS: 2 });
    try {
      assertEquals(await heldClaimedCall(c), "handout_worker_dead_letter");
      const stolen = await stealClaim(msgId);
      await Deno.remove(`${c.ctrl}/hold-claimed`);
      await waitFor("the job to finish", 30_000, async () => events(w, "job finished").length === 1);
      assertEquals((await queued("handout_sync_dlq")).length, 0, "no dead letter for a claim this worker lost");
      assertEquals(
        (await queued("handout_sync")).map((m) => [m.msg_id, m.read_ct, m.vt]),
        [[msgId, 7, stolen.vt]]
      );
      assertEquals((await archived("handout_sync")).length, 0);
      assertEquals(await repoRow(s.id), before, "the row is not told about a dead letter that did not happen");
      assertEquals(
        Number(await sql(`select count(*) from public.async_worker_dlq_messages where original_msg_id = ${msgId}`)),
        0
      );
      assertEquals(await pushStarted(c), false);
    } finally {
      await stopWorker(w);
      await tearDown(c);
    }
  }
);
