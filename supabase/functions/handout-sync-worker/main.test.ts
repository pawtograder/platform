/**
 * The worker's heartbeat against a stubbed PostgREST (`WorkerTestHooks.fetch`): what it sends to
 * `pgmq_public.set_vt_if_claimed`, and what it does with each answer. No Supabase stack; git runs
 * only for the startup check. The end-to-end cases are in tests/manual/handout_sync_worker/.
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";

// GitHubWrapper, which the worker imports through the git path, builds a GitHub App at import time
// and needs a non-empty private key. Nothing here authenticates. A static import would hoist above
// this line.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { HandoutSyncWorker, rpcTimeoutFor } = await import("./main.ts");
type WorkerConfig = import("./main.ts").WorkerConfig;

const MSG_ID = 42;
const READ_CT = 3;
const VT_SECONDS = 5;
const HEARTBEAT_SECONDS = 1;

interface Call {
  path: string;
  body: unknown;
}

/** What the stubbed `set_vt_if_claimed` answers on its nth call (0-based). */
type Answer = { data: boolean | null } | { status: number; error: string };

function config(workDir: string): WorkerConfig {
  return {
    supabaseUrl: "http://stub.invalid",
    serviceRoleKey: "service-role-test",
    concurrency: 1,
    visibilityTimeoutSeconds: VT_SECONDS,
    heartbeatSeconds: HEARTBEAT_SECONDS,
    jobDeadlineSeconds: 600,
    shutdownGraceSeconds: 5,
    maxReadCount: 5,
    workDir,
    workLimitBytes: 0,
    workEvictPercent: 60,
    maxRepoKib: 1024,
    maxMergeBytes: 1024 * 1024,
    metricsPort: 0,
    idlePollMs: 50,
    rpcTimeoutMs: rpcTimeoutFor(VT_SECONDS, HEARTBEAT_SECONDS),
    deadlineSettleMs: 30_000
  };
}

/**
 * Runs one shadow message through a worker whose PostgREST is `answers` for the heartbeat and
 * accepts everything else. The job's plan is held at the solution-repo check until `release`
 * fires (or 10 s pass), then fails, so the job's length is the test's to decide.
 */
async function runOneJob(answers: Answer[], releaseAfterBeats: number) {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-heartbeat-" });
  const calls: Call[] = [];
  let reads = 0;
  let beats = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const fetchStub: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const text = request.method === "GET" ? "" : await request.text();
    calls.push({ path, body: text ? JSON.parse(text) : null });
    if (path.endsWith("/rpc/read")) {
      reads++;
      if (reads > 1) return json(200, []);
      return json(200, [
        {
          msg_id: MSG_ID,
          read_ct: READ_CT,
          enqueued_at: new Date().toISOString(),
          vt: new Date(Date.now() + VT_SECONDS * 1000).toISOString(),
          message: {
            method: "sync_repo_to_handout",
            shadow: true,
            retry_count: 0,
            args: {
              repository_id: 7,
              repository_full_name: "org/student-a",
              template_repo: "org/handout",
              from_sha: null,
              to_sha: "a".repeat(40),
              synced_repo_sha: null
            }
          }
        }
      ]);
    }
    if (path.endsWith("/rpc/set_vt_if_claimed")) {
      const answer = answers[Math.min(beats, answers.length - 1)];
      beats++;
      if (beats >= releaseAfterBeats) release();
      return "error" in answer
        ? json(answer.status, { code: "XX000", message: answer.error, details: null, hint: null })
        : json(200, answer.data);
    }
    return json(200, []);
  };

  const worker = new HandoutSyncWorker(config(workDir), {
    fetch: fetchStub,
    gitDeps: {
      loadSolutionRepos: async () => {
        await Promise.race([released, new Promise((resolve) => setTimeout(resolve, 10_000))]);
        throw new Error("stub: plan stopped by the test");
      }
    }
  });
  try {
    await worker.start();
    const running = worker.run();
    const deadline = Date.now() + 15_000;
    while (!worker.renderMetrics().includes("pawtograder_handout_sync_jobs_total{")) {
      assert(Date.now() < deadline, "the job never finished");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    worker.stop();
    await running;
    return { calls, metrics: worker.renderMetrics() };
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}

const heartbeatCalls = (calls: Call[]) => calls.filter((c) => c.path.endsWith("/rpc/set_vt_if_claimed"));
const metric = (metrics: string, series: string): number => {
  const line = metrics.split("\n").find((l) => l.startsWith(`${series} `));
  return line ? Number(line.split(" ")[1]) : 0;
};

Deno.test("heartbeat: set_vt_if_claimed carries the read's read_ct; true renews and the job finishes", async () => {
  const { calls, metrics } = await runOneJob([{ data: true }], 2);
  const beats = heartbeatCalls(calls);
  assert(beats.length >= 2, `renewed at least twice, got ${beats.length}`);
  for (const beat of beats) {
    assertEquals(beat.body, { queue_name: "handout_sync", msg_id: MSG_ID, read_ct: READ_CT, vt: VT_SECONDS });
  }
  assert(!calls.some((c) => c.path.endsWith("/rpc/set_vt")), "the unclaimed set_vt is never called");
  assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="lost"}'), 0);
  assert(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="ok"}') >= 2);
  // Not fenced: the prediction is recorded and the message archived.
  assert(calls.some((c) => c.path.endsWith("/handout_sync_shadow_results")));
  assert(calls.some((c) => c.path.endsWith("/rpc/archive")));
  assertEquals(metric(metrics, 'pawtograder_handout_sync_jobs_total{kind="shadow",outcome="recorded"}'), 1);
});

for (const [label, data] of [
  ["false (another reader holds the message)", false],
  ["null (no answer)", null]
] as const) {
  Deno.test(`heartbeat: a ${label} claim check fences and aborts the job as lost`, async () => {
    // Answers false at once; the plan is released on that beat, after the worker has acted on it.
    const { calls, metrics } = await runOneJob([{ data }], 1);
    assertEquals(heartbeatCalls(calls).length, 1, "no renewal after the claim is gone");
    assertEquals(heartbeatCalls(calls)[0].body, {
      queue_name: "handout_sync",
      msg_id: MSG_ID,
      read_ct: READ_CT,
      vt: VT_SECONDS
    });
    assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="lost"}'), 1);
    assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="ok"}'), 0);
    assertEquals(metric(metrics, 'pawtograder_handout_sync_jobs_total{kind="shadow",outcome="aborted_lost"}'), 1);
    // Fenced: neither the prediction nor the archive reached the database.
    assert(!calls.some((c) => c.path.endsWith("/handout_sync_shadow_results")), "no write after the fence");
    assert(!calls.some((c) => c.path.endsWith("/rpc/archive")), "no archive after the fence");
  });
}

Deno.test("heartbeat: an error answer is counted and retried while the VT still holds", async () => {
  const { calls, metrics } = await runOneJob([{ status: 500, error: "boom" }, { data: true }], 2);
  assert(heartbeatCalls(calls).length >= 2);
  assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="error"}'), 1);
  assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="lost"}'), 0);
  assert(
    calls.some((c) => c.path.endsWith("/rpc/archive")),
    "not fenced: the job archived its message"
  );
});
