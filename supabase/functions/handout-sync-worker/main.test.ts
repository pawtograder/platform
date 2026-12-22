/**
 * The worker against a stubbed PostgREST (`WorkerTestHooks.fetch`): what it sends to
 * `pgmq_public.set_vt_if_claimed` and `pgmq_public.handout_worker_ack`, and what it does with each
 * answer; that each delivery attempt runs on its own abort signal; and `/healthz` once every slot
 * is fenced. No Supabase stack; git runs only for the startup check. The end-to-end cases are in
 * tests/manual/handout_sync_worker/.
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
/** Stubs the startup git check so these unit tests stay runnable even without host git (e.g. snap Deno). */
const STUB_GIT_RUNTIME = () => Promise.resolve<[number, number, number]>([2, 45, 0]);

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
async function runOneJob(answers: Answer[], releaseAfterBeats: number, ackAnswer: string = "acked") {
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
    if (path.endsWith("/rpc/handout_worker_ack")) return json(200, ackAnswer);
    return json(200, []);
  };

  const worker = new HandoutSyncWorker(config(workDir), {
    fetch: fetchStub,
    assertGitRuntime: STUB_GIT_RUNTIME,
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
const ackCalls = (calls: Call[]) => calls.filter((c) => c.path.endsWith("/rpc/handout_worker_ack"));
/** The unclaimed queue calls the worker must never make on `handout_sync`. */
const UNCLAIMED = ["/rpc/archive", "/rpc/send", "/rpc/delete", "/rpc/set_vt"];
const assertNoUnclaimedCalls = (calls: Call[]) => {
  for (const suffix of UNCLAIMED) {
    assert(!calls.some((c) => c.path.endsWith(suffix)), `no unclaimed ${suffix}`);
  }
};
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
  // Not fenced: the prediction is recorded and the message archived, claim-checked.
  assert(calls.some((c) => c.path.endsWith("/handout_sync_shadow_results")));
  assertEquals(
    ackCalls(calls).map((c) => c.body),
    [{ p_msg_id: MSG_ID, p_read_ct: READ_CT }]
  );
  assertNoUnclaimedCalls(calls);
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
    assertEquals(ackCalls(calls), [], "no ack after the fence");
    assertNoUnclaimedCalls(calls);
  });
}

Deno.test("heartbeat: an error answer is counted and retried while the VT still holds", async () => {
  const { calls, metrics } = await runOneJob([{ status: 500, error: "boom" }, { data: true }], 2);
  assert(heartbeatCalls(calls).length >= 2);
  assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="error"}'), 1);
  assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="lost"}'), 0);
  assertEquals(ackCalls(calls).length, 1, "not fenced: the job acked its message");
  assertNoUnclaimedCalls(calls);
});

Deno.test("concurrency: a same-worker redelivery of a fenced msg_id keeps both slots counted", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-redeliver-" });
  let reads = 0;
  let activePlans = 0;
  let maxConcurrentPlans = 0;
  let releaseFirst!: () => void;
  const firstReleased = new Promise<void>((resolve) => (releaseFirst = resolve));
  let releaseSecond!: () => void;
  const secondReleased = new Promise<void>((resolve) => (releaseSecond = resolve));
  let secondStarted!: () => void;
  const secondStartedPromise = new Promise<void>((resolve) => (secondStarted = resolve));
  const readBatchSizes: number[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const makeMsg = (readCt: number) => ({
    msg_id: MSG_ID,
    read_ct: readCt,
    enqueued_at: new Date().toISOString(),
    vt: new Date(Date.now() + 5_000).toISOString(),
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
  });

  const fetchStub: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const text = request.method === "GET" ? "" : await request.text();
    const body = text ? JSON.parse(text) : null;
    if (path.endsWith("/rpc/read")) {
      reads++;
      readBatchSizes.push(body?.n);
      if (reads === 1) return json(200, [makeMsg(1)]);
      if (reads === 2) return json(200, [makeMsg(2)]);
      return json(200, []);
    }
    if (path.endsWith("/rpc/set_vt_if_claimed")) return json(200, true);
    return json(200, []);
  };

  let planCalls = 0;
  const worker = new HandoutSyncWorker(
    {
      ...config(workDir),
      concurrency: 2,
      jobDeadlineSeconds: 0.1,
      deadlineSettleMs: 100
    },
    {
      fetch: fetchStub,
      assertGitRuntime: STUB_GIT_RUNTIME,
      gitDeps: {
        loadSolutionRepos: async () => {
          const idx = ++planCalls;
          activePlans++;
          maxConcurrentPlans = Math.max(maxConcurrentPlans, activePlans);
          try {
            if (idx === 1) {
              await firstReleased;
            } else {
              secondStarted();
              await secondReleased;
            }
            throw new Error(`stub plan ${idx}`);
          } finally {
            activePlans--;
          }
        }
      }
    }
  );
  try {
    await worker.start();
    const running = worker.run();
    // Wait until both attempt 1 (fenced after deadline+settle) and redelivery attempt 2 are active.
    await Promise.race([
      secondStartedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("second attempt never started")), 10_000))
    ]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    // With concurrency=2 and both attempts active, #jobs.size must be 2 so no 3rd read is issued!
    assertEquals(worker.healthy().reason, "ok, 2/2 jobs");
    assertEquals(reads, 2, `must not read a 3rd time while 2/2 slots are occupied (read sizes: ${readBatchSizes})`);
    assertEquals(maxConcurrentPlans, 2);
    releaseFirst();
    releaseSecond();
    const deadline = Date.now() + 10_000;
    while (worker.healthy().reason !== "ok, 0/2 jobs") {
      assert(Date.now() < deadline, "jobs never drained");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    worker.stop();
    await running;
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("heartbeat: a slow read counts against initial VT expiry when the first renewal fails", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-slow-read-" });
  let reads = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const fetchStub: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/rpc/read")) {
      reads++;
      if (reads > 1) return json(200, []);
      // Simulate a 1.6 s delayed read response against a 3 s VT + 1 s heartbeat:
      // readStartedAt + 3000 is only 1.4 s after the response returns, so a failed first beat at
      // +1 s leaves < (beatMs + rpcTimeoutMs) and must fence as vt_lapsing immediately.
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      return json(200, [
        {
          msg_id: MSG_ID,
          read_ct: READ_CT,
          enqueued_at: new Date().toISOString(),
          vt: new Date(Date.now() + 1_400).toISOString(),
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
      release();
      return json(500, { code: "XX000", message: "transient failure", details: null, hint: null });
    }
    return json(200, []);
  };

  const worker = new HandoutSyncWorker(
    {
      ...config(workDir),
      visibilityTimeoutSeconds: 3,
      heartbeatSeconds: 1,
      rpcTimeoutMs: 500
    },
    {
      fetch: fetchStub,
      assertGitRuntime: STUB_GIT_RUNTIME,
      gitDeps: {
        loadSolutionRepos: async () => {
          await Promise.race([released, new Promise((resolve) => setTimeout(resolve, 10_000))]);
          throw new Error("stub: plan stopped");
        }
      }
    }
  );
  try {
    await worker.start();
    const running = worker.run();
    const deadline = Date.now() + 10_000;
    while (!worker.renderMetrics().includes("pawtograder_handout_sync_jobs_total{")) {
      assert(Date.now() < deadline, "the job never finished");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    worker.stop();
    await running;
    const metrics = worker.renderMetrics();
    assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="error"}'), 1);
    assertEquals(metric(metrics, 'pawtograder_handout_sync_jobs_total{kind="shadow",outcome="aborted_vt_lapsing"}'), 1);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
});

Deno.test("ack: a not_owner answer to the shadow ack is final; nothing else touches the message", async () => {
  const { calls, metrics } = await runOneJob([{ data: true }], 1, "not_owner");
  assertEquals(
    ackCalls(calls).map((c) => c.body),
    [{ p_msg_id: MSG_ID, p_read_ct: READ_CT }],
    "acked once with this read's read_ct, and not retried"
  );
  assertNoUnclaimedCalls(calls);
  assert(!calls.some((c) => /handout_worker_(requeue|dead_letter)$/.test(c.path)));
  assertEquals(metric(metrics, 'pawtograder_handout_sync_jobs_total{kind="shadow",outcome="recorded"}'), 1);
});

/**
 * A non-shadow message whose repository row is gone: `processEnvelope` returns true at once (the
 * dropped-repository branch), so the worker's own success ack is all that is left.
 */
async function runOneSyncAck(ackAnswer: string) {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-sync-ack-" });
  const calls: Call[] = [];
  let reads = 0;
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
            retry_count: 0,
            class_id: 9,
            args: {
              repository_id: 7,
              repository_full_name: "org/student-a",
              template_repo: "org/handout",
              from_sha: null,
              to_sha: "a".repeat(40),
              assignment_title: "hw"
            }
          }
        }
      ]);
    }
    if (path.endsWith("/rpc/handout_worker_ack")) return json(200, ackAnswer);
    if (path.endsWith("/rpc/set_vt_if_claimed")) return json(200, true);
    return json(200, []);
  };
  const worker = new HandoutSyncWorker(config(workDir), {
    fetch: fetchStub,
    assertGitRuntime: STUB_GIT_RUNTIME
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

for (const [ackAnswer, outcome] of [
  ["acked", "ok"],
  ["not_owner", "ok_not_owner"]
] as const) {
  Deno.test(`ack: a finished sync is acked with handout_worker_ack; ${ackAnswer} counts as ${outcome}`, async () => {
    const { calls, metrics } = await runOneSyncAck(ackAnswer);
    assertEquals(
      ackCalls(calls).map((c) => c.body),
      [{ p_msg_id: MSG_ID, p_read_ct: READ_CT }]
    );
    assertNoUnclaimedCalls(calls);
    assertEquals(metric(metrics, `pawtograder_handout_sync_jobs_total{kind="sync",outcome="${outcome}"}`), 1);
  });
}

/**
 * Finding: a signal looked up by msg_id after the token mint. Attempt 1 (read_ct 1) is held in its
 * first `getScopedToken` while attempt 2 of the same msg_id (read_ct 2) starts on the same worker
 * and is held in its own. The heartbeat then reports attempt 1's claim gone, which aborts it. When
 * attempt 1's mint returns, it must stop on its OWN aborted signal: no octokit for its token, and
 * no second mint. Attempt 2, still live, goes on to GitHub with its own token.
 */
for (const shadow of [false, true]) {
  Deno.test(
    `signal: an attempt aborted during its token mint stops on its own signal beside a live redelivery (${shadow ? "shadow" : "sync"})`,
    async () => {
      const workDir = await Deno.makeTempDir({ prefix: "hsw-attempt-signal-" });
      let reads = 0;
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      const toSha = "a".repeat(40);
      const makeMsg = (readCt: number) => ({
        msg_id: MSG_ID,
        read_ct: readCt,
        enqueued_at: new Date().toISOString(),
        vt: new Date(Date.now() + VT_SECONDS * 1000).toISOString(),
        message: {
          method: "sync_repo_to_handout",
          ...(shadow ? { shadow: true } : {}),
          retry_count: 0,
          class_id: 9,
          args: {
            repository_id: 7,
            repository_full_name: "org/student-a",
            template_repo: "org/handout",
            from_sha: null,
            to_sha: toSha,
            synced_repo_sha: null,
            assignment_title: "hw"
          }
        }
      });
      const fetchStub: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        const text = request.method === "GET" ? "" : await request.text();
        const body = text ? JSON.parse(text) : null;
        if (path.endsWith("/rpc/read")) {
          reads++;
          if (reads === 1) return json(200, [makeMsg(1)]);
          if (reads === 2) return json(200, [makeMsg(2)]);
          return json(200, []);
        }
        // Attempt 1's claim is gone (attempt 2 holds read_ct 2); attempt 2's renews.
        if (path.endsWith("/rpc/set_vt_if_claimed")) return json(200, body?.read_ct === 2);
        if (path.endsWith("/repositories") && request.method === "GET") {
          // The sync handler's first read: a row that has never been synced and wants toSha.
          return json(200, [
            {
              synced_handout_sha: null,
              synced_repo_sha: null,
              desired_handout_sha: toSha,
              sync_data: {},
              git_provider: "github",
              assignments: { latest_template_sha: toSha }
            }
          ]);
        }
        if (path.endsWith("/repositories") && request.method === "PATCH") return json(200, [{ id: 7 }]);
        if (/handout_worker_(ack|requeue|dead_letter)$/.test(path)) return json(200, "not_owner");
        return json(200, []);
      };

      const mints: string[] = [];
      const octokitTokens: string[] = [];
      let releaseMint1!: () => void;
      const mint1Released = new Promise<void>((resolve) => (releaseMint1 = resolve));
      let releaseMint2!: () => void;
      const mint2Released = new Promise<void>((resolve) => (releaseMint2 = resolve));
      let mint2Started!: () => void;
      const mint2StartedPromise = new Promise<void>((resolve) => (mint2Started = resolve));

      const worker = new HandoutSyncWorker(
        { ...config(workDir), concurrency: 2 },
        {
          fetch: fetchStub,
          assertGitRuntime: STUB_GIT_RUNTIME,
          gitDeps: {
            loadSolutionRepos: async () => ({ graderRepos: [], solutionTemplateRepo: null }),
            getScopedToken: async () => {
              const n = mints.push(`tok-${mints.length + 1}`);
              if (n === 1) await mint1Released;
              if (n === 2) {
                mint2Started();
                await mint2Released;
              }
              return { token: `tok-${n}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
            },
            octokitForToken: (token: string) => {
              octokitTokens.push(token);
              return {
                request: () => Promise.reject(new Error(`stub: GitHub request with ${token} stopped by the test`))
              } as never;
            }
          }
        }
      );
      const waitFor = async (what: string, cond: () => boolean) => {
        const deadline = Date.now() + 10_000;
        while (!cond()) {
          assert(Date.now() < deadline, `timed out waiting for ${what}`);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      };
      const kind = shadow ? "shadow" : "sync";
      try {
        await worker.start();
        const running = worker.run();
        await Promise.race([
          mint2StartedPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error("attempt 2 never minted")), 10_000))
        ]);
        // Both attempts of the same msg_id are in their first mint; now attempt 1 loses its claim.
        await waitFor("attempt 1's lost heartbeat", () =>
          worker.renderMetrics().includes('pawtograder_handout_sync_heartbeats_total{result="lost"} 1')
        );
        assertEquals(mints.length, 2);
        assertEquals(worker.healthy().reason, "ok, 2/2 jobs");
        releaseMint1();
        await waitFor("attempt 1 to finish", () =>
          worker
            .renderMetrics()
            .includes(`pawtograder_handout_sync_jobs_total{kind="${kind}",outcome="aborted_lost"} 1`)
        );
        assertEquals(octokitTokens, [], "attempt 1 never built an octokit, so it never reached GitHub");
        assertEquals(mints.length, 2, "attempt 1 never minted its second token");
        releaseMint2();
        await waitFor("attempt 2 to reach GitHub", () => octokitTokens.length > 0);
        assertEquals(octokitTokens[0], "tok-2", "attempt 2's own signal is live, so it went on");
        assert(!octokitTokens.includes("tok-1"));
        await waitFor("attempt 2 to finish", () => worker.healthy().reason === "ok, 0/2 jobs");
        worker.stop();
        await running;
      } finally {
        releaseMint1();
        releaseMint2();
        await Deno.remove(workDir, { recursive: true });
      }
    }
  );
}

/**
 * Finding: a fenced job keeps its slot until it returns, so jobs wedged in requests that never
 * settle can hold every slot for good. `/healthz` must fail then, so the liveness probe restarts
 * the pod.
 */
for (const concurrency of [1, 2]) {
  Deno.test(`healthz: fails once all ${concurrency}/${concurrency} slots are permanently fenced`, async () => {
    const workDir = await Deno.makeTempDir({ prefix: "hsw-fenced-slots-" });
    let reads = 0;
    let started = 0;
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const fetchStub: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/rpc/read")) {
        reads++;
        if (reads > concurrency) return json(200, []);
        return json(200, [
          {
            msg_id: MSG_ID + reads,
            read_ct: 1,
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
      if (path.endsWith("/rpc/set_vt_if_claimed")) return json(200, true);
      return json(200, []);
    };
    // A request that ignores the abort and never settles, until the test lets it go.
    let unwedge!: () => void;
    const unwedged = new Promise<void>((resolve) => (unwedge = resolve));
    const worker = new HandoutSyncWorker(
      { ...config(workDir), concurrency, jobDeadlineSeconds: 0.1, deadlineSettleMs: 100 },
      {
        fetch: fetchStub,
        assertGitRuntime: STUB_GIT_RUNTIME,
        gitDeps: {
          loadSolutionRepos: async () => {
            started++;
            await unwedged;
            throw new Error("stub: unwedged by the test");
          }
        }
      }
    );
    try {
      await worker.start();
      const running = worker.run();
      const deadline = Date.now() + 10_000;
      while (started < concurrency) {
        assert(Date.now() < deadline, "jobs never started");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      while (worker.healthy().ok) {
        assert(Date.now() < deadline, `/healthz never failed: ${worker.healthy().reason}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assertEquals(worker.healthy(), {
        ok: false,
        reason: `all ${concurrency}/${concurrency} slots permanently fenced`
      });
      // Once a wedged job returns, its slot is free and the pod is healthy again.
      unwedge();
      while (!worker.healthy().ok) {
        assert(Date.now() < deadline, `/healthz never recovered: ${worker.healthy().reason}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      worker.stop();
      await running;
    } finally {
      unwedge();
      await Deno.remove(workDir, { recursive: true });
    }
  });
}

Deno.test("healthz: a partly fenced pod with a free slot stays healthy", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-partly-fenced-" });
  let reads = 0;
  let started = 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchStub: typeof fetch = async (input, init) => {
    const path = new URL(new Request(input, init).url).pathname;
    if (path.endsWith("/rpc/read")) {
      reads++;
      if (reads > 1) return json(200, []);
      return json(200, [
        {
          msg_id: MSG_ID,
          read_ct: 1,
          enqueued_at: new Date().toISOString(),
          vt: new Date(Date.now() + VT_SECONDS * 1000).toISOString(),
          message: {
            method: "sync_repo_to_handout",
            shadow: true,
            retry_count: 0,
            args: { repository_id: 7, repository_full_name: "org/a", template_repo: "org/h", to_sha: "a".repeat(40) }
          }
        }
      ]);
    }
    if (path.endsWith("/rpc/set_vt_if_claimed")) return json(200, true);
    return json(200, []);
  };
  let unwedge!: () => void;
  const unwedged = new Promise<void>((resolve) => (unwedge = resolve));
  const worker = new HandoutSyncWorker(
    { ...config(workDir), concurrency: 2, jobDeadlineSeconds: 0.1, deadlineSettleMs: 100 },
    {
      fetch: fetchStub,
      assertGitRuntime: STUB_GIT_RUNTIME,
      gitDeps: {
        loadSolutionRepos: async () => {
          started++;
          await unwedged;
          throw new Error("stub: unwedged");
        }
      }
    }
  );
  try {
    await worker.start();
    const running = worker.run();
    const deadline = Date.now() + 10_000;
    while (started < 1) {
      assert(Date.now() < deadline);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Past the deadline and the settle window: the one job is fenced, one slot is free.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assertEquals(worker.healthy(), { ok: true, reason: "ok, 1/2 jobs" });
    unwedge();
    worker.stop();
    await running;
  } finally {
    unwedge();
    await Deno.remove(workDir, { recursive: true });
  }
});
