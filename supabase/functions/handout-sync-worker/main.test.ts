/**
 * The worker against a stubbed PostgREST (`WorkerTestHooks.fetch`): what it sends to
 * `pgmq_public.set_vt_if_claimed` and `pgmq_public.handout_worker_ack`, and what it does with each
 * answer; that each delivery attempt runs on its own abort signal; and `/healthz` once every slot
 * is fenced. No Supabase stack; git runs only for the startup check. The end-to-end cases are in
 * tests/manual/handout_sync_worker/.
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { FakeTime } from "jsr:@std/testing@^1/time";

// GitHubWrapper, which the worker imports through the git path, builds a GitHub App at import time
// and needs a non-empty private key. Nothing here authenticates. A static import would hoist above
// this line.
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { HandoutSyncWorker, rpcTimeoutFor, runWorker } = await import("./main.ts");
const { ProviderReadinessCache } = await import("./readiness.ts");
const { checkForgejoWorkerLogin } = await import("../_shared/ForgejoWrapper.ts");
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
        // Each attempt gets the lease: Postgres would refuse the second until the first one's lapses.
        if (path.endsWith("/rpc/acquire_repository_git_lease")) return json(200, true);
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

// ---------------------------------------------------------------------------------------------
// Repository seeds
// ---------------------------------------------------------------------------------------------

type SeedHooks = NonNullable<import("./main.ts").WorkerTestHooks["seed"]>;
type SeedRun = NonNullable<SeedHooks["run"]>;
type SeedProvider = ReturnType<NonNullable<SeedHooks["provider"]>>;

const SEED_JOB_ID = 5;
const SEED_MSG = { msg_id: 77, read_ct: 2 };

/** For real pauses while a test's clock is faked. */
const realSetTimeout = setTimeout;

/**
 * Runs one `repository_seed` message. `rpc` answers named RPCs, with a `Response` for a failure or a promise for a
 * slow one; `run` stands in for the git engine. `fakeClock` moves the worker's clock 100 ms at a time.
 */
async function runOneSeed(options: {
  run?: SeedRun;
  provider?: Partial<SeedProvider>;
  rpc?: Record<string, (body: Record<string, unknown>, nth: number) => unknown>;
  retryCount?: number;
  readCt?: number;
  jobStatus?: string;
  job?: Record<string, unknown>;
  fakeClock?: boolean;
  dispatchGrading?: SeedHooks["dispatchGrading"];
}) {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-seed-" });
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const job: Record<string, unknown> = {
    id: SEED_JOB_ID,
    class_id: 9,
    assignment_id: 3,
    git_provider: "github",
    source_repository_id: 1,
    target_repository_id: 2,
    target_group_id: 8,
    target_profile_id: null,
    source_sha: "c".repeat(40),
    approved_recipient_profile_ids: ["p"],
    mode: "seed_main",
    attempts: 0,
    status: options.jobStatus ?? "pending",
    ...options.job
  };
  const repo = (id: number, repository: string) => ({
    id,
    repository,
    profile_id: null,
    assignment_group_id: 6 + id,
    provisioning_base_sha: null,
    provisioning_handout_sha: null,
    verified_handout_sha: null,
    desired_handout_sha: null,
    synced_repo_sha: null
  });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const defaults: Record<string, unknown> = {
    acquire_repository_git_lease: true,
    renew_repository_git_lease: true,
    release_repository_git_lease: true,
    seed_worker_set_vt: true,
    seed_worker_ack: "acked",
    seed_worker_requeue: "requeued",
    seed_worker_dead_letter: "dead_lettered",
    enqueue_post_seed_handout_sync: true,
    get_github_circuit: [],
    _seed_target_recipient_ids: ["p"]
  };
  const fetchStub: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const text = request.method === "GET" ? "" : await request.text();
    const body = text ? JSON.parse(text) : null;
    calls.push({ path: url.pathname, body });
    const rpc = url.pathname.match(/\/rpc\/(\w+)$/)?.[1];
    if (rpc) {
      const nth = (counts[rpc] = (counts[rpc] ?? 0) + 1);
      if (rpc === "seed_worker_read") {
        if (nth > 1) return json(200, []);
        const message = {
          method: "seed_repo_from_source",
          seed_job_id: SEED_JOB_ID,
          args: {},
          retry_count: options.retryCount ?? 0
        };
        const read_ct = options.readCt ?? SEED_MSG.read_ct;
        return json(200, [{ ...SEED_MSG, read_ct, enqueued_at: new Date().toISOString(), vt: "", message }]);
      }
      const answer = await options.rpc?.[rpc]?.(body, nth);
      if (answer instanceof Response) return answer;
      if (answer !== undefined) return json(200, answer);
      return json(200, rpc in defaults ? defaults[rpc] : []);
    }
    if (url.pathname.endsWith("/repository_seed_jobs")) {
      if (request.method === "PATCH") {
        Object.assign(job, body);
        return json(200, [{ id: SEED_JOB_ID }]);
      }
      return json(200, [job]);
    }
    if (url.pathname.endsWith("/repositories")) {
      const both = [repo(1, "org/source"), repo(2, "org/target")];
      return json(200, url.search.includes("id=eq.") ? [both[1]] : both);
    }
    if (url.pathname.endsWith("/assignments")) {
      return json(200, {
        template_repo: "org/handout",
        latest_template_sha: "a".repeat(40),
        repo_mode: "template_only_staff",
        classes: { slug: "cs1" }
      });
    }
    return json(200, []);
  };
  const worker = new HandoutSyncWorker(config(workDir), {
    fetch: fetchStub,
    assertGitRuntime: STUB_GIT_RUNTIME,
    seed: {
      dispatchGrading: options.dispatchGrading,
      run:
        options.run ??
        (() => Promise.resolve({ status: "completed", resultSha: "b".repeat(40), needsHandoutSync: false })),
      provider: () =>
        ({
          credentialsFor: () => Promise.resolve({ token: "t" }),
          confirmCollaborators: () => Promise.resolve(),
          findPullRequests: () => Promise.resolve([]),
          getPullRequest: () => Promise.reject(new Error("not used")),
          openPullRequest: () => Promise.reject(new Error("not used")),
          ...options.provider
        }) as SeedProvider
    }
  });
  let clock: FakeTime | undefined;
  try {
    await worker.start();
    if (options.fakeClock) clock = new FakeTime();
    const pause = async () => {
      // Responses are read on the real event loop, so give it a turn between steps of the fake clock.
      await new Promise((resolve) => realSetTimeout(resolve, clock ? 2 : 25));
      await clock?.tickAsync(100);
    };
    const running = worker.run();
    const deadline = Date.now() + 15_000;
    while (!worker.renderMetrics().includes('jobs_total{kind="seed"')) {
      assert(Date.now() < deadline, "the seed never finished");
      await pause();
    }
    worker.stop();
    await running;
    const named = (name: string) =>
      calls.filter((c) => c.path.endsWith(`/rpc/${name}`)).map((c) => c.body as Record<string, unknown>);
    const order = calls.map((c) => c.path.split("/").pop()!);
    return { calls, named, order, job, metrics: worker.renderMetrics() };
  } finally {
    clock?.restore();
    await Deno.remove(workDir, { recursive: true });
  }
}

const seedOutcome = (metrics: string, outcome: string) =>
  metric(metrics, `pawtograder_handout_sync_jobs_total{kind="seed",outcome="${outcome}"}`);
const CLAIM = { p_msg_id: SEED_MSG.msg_id, p_read_ct: SEED_MSG.read_ct };

Deno.test("seed: both queues are read, and a finished seed is recorded, released and acked", async () => {
  const { calls, named, order, job, metrics } = await runOneSeed({
    run: () => Promise.resolve({ status: "completed", resultSha: "b".repeat(40), needsHandoutSync: true })
  });
  assert(calls.some((c) => (c.body as { queue_name?: string } | null)?.queue_name === "handout_sync"));
  const [acquire] = named("acquire_repository_git_lease");
  assertEquals(
    [acquire.p_repository_id, acquire.p_operation, acquire.p_seed_job_id],
    [2, "seed_repo_from_source", SEED_JOB_ID]
  );
  assertEquals(named("release_repository_git_lease"), [{ p_repository_id: 2, p_owner_token: acquire.p_owner_token }]);
  assertEquals([job.status, job.result_sha, job.attempts], ["completed", "b".repeat(40), 1]);
  // The queued sync needs the lease, so it is queued only once that is free, and before the ack that ends the job.
  const at = (name: string) => order.indexOf(name);
  assert(at("release_repository_git_lease") < at("enqueue_post_seed_handout_sync"));
  assert(at("enqueue_post_seed_handout_sync") < at("seed_worker_ack"));
  assertEquals(named("seed_worker_ack"), [CLAIM]);
  assertNoUnclaimedCalls(calls);
  assertEquals(seedOutcome(metrics, "completed"), 1);
});

Deno.test("seed: a busy repository requeues shortly, without a retry and without running git", async () => {
  let ran = false;
  const { named, metrics } = await runOneSeed({
    retryCount: 3,
    rpc: { acquire_repository_git_lease: () => false },
    run: () => {
      ran = true;
      return Promise.reject(new Error("must not run"));
    }
  });
  assertEquals(ran, false);
  const [requeue] = named("seed_worker_requeue");
  const delay = requeue.p_delay as number;
  assert(delay >= 10 && delay <= 30, `delay ${delay}`);
  assertEquals((requeue.p_message as { retry_count: number }).retry_count, 3);
  assertEquals([named("seed_worker_ack"), named("release_repository_git_lease")], [[], []]);
  assertEquals(seedOutcome(metrics, "lease_busy"), 1);
});

Deno.test("seed: an open circuit for the target's GitHub organization defers it before the lease", async () => {
  const { named, metrics } = await runOneSeed({ rpc: { get_github_circuit: () => [{ state: "open" }] } });
  assertEquals(named("get_github_circuit"), [{ p_scope: "org", p_key: "org" }]);
  assertEquals([named("acquire_repository_git_lease"), named("seed_worker_requeue")[0].p_delay], [[], 180]);
  assertEquals(seedOutcome(metrics, "circuit_open"), 1);
});

Deno.test("seed: the heartbeat renews the message and the lease", async () => {
  let renewed!: () => void;
  const twice = new Promise<void>((resolve) => (renewed = resolve));
  const { named, metrics } = await runOneSeed({
    rpc: {
      renew_repository_git_lease: (_body, nth) => {
        if (nth === 2) renewed();
        return true;
      }
    },
    run: async () => {
      await twice;
      return { status: "completed", resultSha: "b".repeat(40), needsHandoutSync: false };
    }
  });
  const [{ p_owner_token }] = named("acquire_repository_git_lease");
  for (const body of named("renew_repository_git_lease")) {
    assertEquals(body, { p_repository_id: 2, p_owner_token, p_ttl_seconds: VT_SECONDS });
  }
  for (const body of named("seed_worker_set_vt")) assertEquals(body, { ...CLAIM, p_vt: VT_SECONDS });
  assert(named("seed_worker_set_vt").length >= 2);
  assertEquals(seedOutcome(metrics, "completed"), 1);
});

Deno.test("seed: losing the lease aborts the seed, which then writes nothing", async () => {
  const { named, job, metrics } = await runOneSeed({
    rpc: { renew_repository_git_lease: () => false },
    run: (_input, _deps, ctx) =>
      new Promise((_, reject) => ctx.signal!.addEventListener("abort", () => reject(ctx.signal!.reason)))
  });
  assertEquals(job.status, "running", "left as it was: the redelivery decides");
  for (const name of ["seed_worker_ack", "seed_worker_requeue", "seed_worker_dead_letter"]) {
    assertEquals(named(name), [], name);
  }
  assertEquals(metric(metrics, 'pawtograder_handout_sync_heartbeats_total{result="lease_lost"}'), 1);
  assertEquals(seedOutcome(metrics, "aborted_lease_lost"), 1);
});

Deno.test("seed: collaborators that can't be confirmed stop it before a push, and it is retried", async () => {
  const { syncCurrentRepoPermissions } = await import("../_shared/repoPermissionUsernames.ts");
  let pushed = false;
  const { named, job, metrics } = await runOneSeed({
    provider: {
      // What GitHubWrapper reports when the staff team can't be read.
      confirmCollaborators: async () => {
        const sync = () => Promise.resolve({ madeChanges: false, removalsSkipped: true });
        await syncCurrentRepoPermissions({} as never, null, ["alice"], sync);
      }
    },
    run: async (_input, deps) => {
      await deps.confirmCollaborators();
      pushed = true;
      return { status: "completed", needsHandoutSync: false };
    }
  });
  assertEquals(pushed, false);
  assert(String(job.error).includes("collaborator removals were skipped"), String(job.error));
  assertEquals(job.status, "pending");
  assertEquals((named("seed_worker_requeue")[0].p_message as { retry_count: number }).retry_count, 1);
  assertEquals(named("release_repository_git_lease").length, 1);
  assertEquals(seedOutcome(metrics, "retry"), 1);
});

Deno.test("seed: dead-letters when retries run out, when reads run out, and on a failure that won't pass", async () => {
  const { GitSyncTerminalError } = await import("../_shared/gitSync/errors.ts");
  const fail =
    (e: Error): SeedRun =>
    () =>
      Promise.reject(e);
  for (const [label, options, error] of [
    ["retries", { retryCount: 5, run: fail(new Error("GitHub is down")) }, "GitHub is down"],
    ["reads", { readCt: 6 }, "Read 6 times without finishing"],
    ["fatal", { run: fail(new GitSyncTerminalError("bad input", "invalid_sync_input")) }, "bad input"]
  ] as [string, Parameters<typeof runOneSeed>[0], string][]) {
    const { named, metrics } = await runOneSeed(options);
    const [dead] = named("seed_worker_dead_letter");
    assertEquals([dead.p_msg_id, dead.p_error], [SEED_MSG.msg_id, error], label);
    assertEquals([named("seed_worker_ack"), named("seed_worker_requeue")], [[], []], label);
    assertEquals(seedOutcome(metrics, "dead_lettered"), 1, label);
  }
});

Deno.test("seed: a redelivery of a job that already ended is acked without a lease", async () => {
  for (const jobStatus of ["cancelled", "target_diverged", "completed"]) {
    const { named, metrics } = await runOneSeed({ jobStatus });
    assertEquals([named("acquire_repository_git_lease"), named("seed_worker_ack")], [[], [CLAIM]]);
    // A completed one may have died before it queued the handout sync.
    assertEquals(named("enqueue_post_seed_handout_sync").length, jobStatus === "completed" ? 1 : 0);
    assertEquals(seedOutcome(metrics, jobStatus), 1);
  }
});

const GRADED = { trigger_submission: true, submission_dispatch_status: "not_requested" };

Deno.test(
  "seed: grading starts once the job is recorded and its lease released, then the message is acked",
  async () => {
    const seen: unknown[] = [];
    const { order, metrics } = await runOneSeed({
      job: GRADED,
      dispatchGrading: async (client, job) => {
        const { data } = await client.from("repository_seed_jobs").select("*").eq("id", job.id).maybeSingle();
        seen.push(data!.status, data!.result_sha);
        await client.rpc("seed_reserve_grading_dispatch", { p_seed_job_id: job.id });
        return { outcome: "dispatched" };
      }
    });
    assertEquals(seen, ["completed", "b".repeat(40)]);
    const at = (name: string) => order.indexOf(name);
    assert(at("release_repository_git_lease") < at("seed_reserve_grading_dispatch"));
    assert(at("seed_reserve_grading_dispatch") < at("seed_worker_ack"));
    assertEquals(seedOutcome(metrics, "completed"), 1);
  }
);

Deno.test(
  "seed: a message for a finished job runs the real dispatch without a lease, and a refusal is acked",
  async () => {
    const { named, metrics } = await runOneSeed({
      jobStatus: "completed",
      job: GRADED,
      rpc: { seed_reserve_grading_dispatch: () => ({ ok: false, reason: "recipients_changed" }) }
    });
    assertEquals(named("seed_reserve_grading_dispatch"), [{ p_seed_job_id: SEED_JOB_ID }]);
    assertEquals([named("acquire_repository_git_lease"), named("seed_worker_ack")], [[], [CLAIM]]);
    assertEquals(seedOutcome(metrics, "completed"), 1);
  }
);

Deno.test("seed: a reservation that Postgres can't make retries the message", async () => {
  const { named } = await runOneSeed({
    jobStatus: "completed",
    job: GRADED,
    rpc: { seed_reserve_grading_dispatch: failed }
  });
  assertEquals([named("seed_worker_requeue").length, named("seed_worker_ack").length], [1, 0]);
});

// ---------------------------------------------------------------------------------------------
// Open seed pull requests
// ---------------------------------------------------------------------------------------------

type SweepHooks = NonNullable<import("./main.ts").WorkerTestHooks["seedPullRequests"]>;

/** Runs the worker over empty queues until `done`, with the pull request sweep every 10 ms. */
async function sweepWith(hooks: SweepHooks, done: (calls: Call[]) => boolean, rpc: Record<string, () => unknown> = {}) {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-sweep-" });
  const calls: Call[] = [];
  const row = { id: SEED_JOB_ID, target_repository_id: 2, planned_tree_sha: "7".repeat(40), status: "pr_opened" };
  const answers: Record<string, () => unknown> = {
    list_open_seed_pull_requests_for_reconciliation: () => [
      {
        seed_job_id: SEED_JOB_ID,
        target_repository_id: 2,
        repository: "org/target",
        pr_number: 5,
        updated_at: "2026-12-01T00:00:00+00:00"
      }
    ],
    acquire_repository_git_lease: () => true,
    release_repository_git_lease: () => true,
    reconcile_seed_pull_request_closed: () => ({ ok: true, status: "completed", should_enqueue_handout_sync: true }),
    ...rpc
  };
  const worker = new HandoutSyncWorker(config(workDir), {
    assertGitRuntime: STUB_GIT_RUNTIME,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const text = request.method === "GET" ? "" : await request.text();
      const path = new URL(request.url).pathname;
      calls.push({ path: `${request.method} ${path}`, body: text ? JSON.parse(text) : null });
      const answer = path.endsWith("/repository_seed_jobs") ? [row] : answers[path.split("/").pop()!]?.();
      return answer instanceof Response ? answer : Response.json(answer ?? []);
    },
    seedPullRequests: { everyMs: 10, ...hooks }
  });
  try {
    await worker.start();
    const running = worker.run();
    const deadline = Date.now() + 10_000;
    while (!done(calls)) {
      assert(Date.now() < deadline, "the sweep never got there");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const health = worker.healthy();
    worker.stop();
    await running;
    return { calls, health };
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
}
const called = (calls: Call[], name: string) => calls.filter((c) => c.path.endsWith(`/${name}`));
const merged = {
  number: 5,
  state: "closed" as const,
  merged: true,
  mergeCommitSha: "9".repeat(40),
  headRef: `import/split-job-${SEED_JOB_ID}`,
  headRepoFullName: "org/target",
  base: "main"
};

Deno.test("sweep: a merged seed pull request whose webhook was missed is recorded", async () => {
  const { calls } = await sweepWith(
    {
      getPullRequest: () => Promise.resolve(merged),
      getCommitTreeSha: () => Promise.resolve("7".repeat(40)),
      getDefaultBranchHead: () => Promise.resolve({ branch: "main", sha: merged.mergeCommitSha }),
      checkFirstParentAncestor: (_repository, base, head) =>
        Promise.resolve(base === head ? "ancestor" : "not_ancestor")
    },
    (c) => called(c, "enqueue_post_seed_handout_sync").length > 0
  );
  const first = called(calls, "repository_seed_jobs")[0];
  assert(
    first.path.startsWith("PATCH") && "updated_at" in (first.body as object),
    "its turn is over before it is read"
  );
  const [reconciled] = called(calls, "reconcile_seed_pull_request_closed").map(
    (c) => c.body as Record<string, unknown>
  );
  assertEquals([reconciled.p_seed_job_id, reconciled.p_merged, reconciled.p_tree_matches], [SEED_JOB_ID, true, true]);
});

Deno.test("sweep: a failure, of GitHub or of the listing, neither stops the worker nor the next sweep", async () => {
  let asked = 0;
  const github = await sweepWith(
    { getPullRequest: () => Promise.reject(new Error(`Bad Gateway ${++asked}`)) },
    () => asked >= 2
  );
  assertEquals([github.health.ok, called(github.calls, "reconcile_seed_pull_request_closed")], [true, []]);
  const listing = await sweepWith({}, (c) => called(c, "list_open_seed_pull_requests_for_reconciliation").length >= 2, {
    list_open_seed_pull_requests_for_reconciliation: failed
  });
  assertEquals(listing.health.ok, true);
});

Deno.test("sweep: a request that hangs holds up neither the poll loop nor the shutdown", async () => {
  let asked = false;
  const { health } = await sweepWith(
    { getPullRequest: () => ((asked = true), new Promise(() => {})) },
    (c) => asked && called(c, "seed_worker_read").length >= 2
  );
  assertEquals(health.ok, true);
});

// ---------------------------------------------------------------------------------------------
// The lease's hard deadline
// ---------------------------------------------------------------------------------------------

/** A seed that would push once a second for as long as the worker lets it. Times are the worker's. */
function pushingSeed() {
  const seen = { pushes: [] as number[], abortedAt: null as number | null, refusedAfterAbort: false };
  const run: SeedRun = async (_input, _deps, ctx) => {
    const signal = ctx.signal!;
    signal.addEventListener("abort", () => (seen.abortedAt = Date.now()));
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      try {
        ctx.assertHeld!();
      } catch (e) {
        seen.refusedAfterAbort = signal.aborted;
        throw e;
      }
      seen.pushes.push(Date.now());
    }
  };
  return { seen, run };
}

const never = () => new Promise<never>(() => {});
const slow = (ms: number, answer: unknown) => new Promise((resolve) => setTimeout(() => resolve(answer), ms));
const failed = () =>
  new Response(JSON.stringify({ code: "XX000", message: "the database is away" }), {
    status: 500,
    headers: { "Content-Type": "application/json" }
  });

for (const [label, renewals] of [
  [
    "a slow message renewal, then a lease renewal that fails",
    { seed_worker_set_vt: () => slow(1900, true), renew_repository_git_lease: () => slow(1900, failed()) }
  ],
  ["both renewals hang and ignore their timeouts", { seed_worker_set_vt: never, renew_repository_git_lease: never }],
  ["only the lease renewal hangs", { renew_repository_git_lease: never }]
] as [string, Record<string, () => unknown>][]) {
  Deno.test({
    name: `seed: aborted before its lease expires, and nothing is pushed after: ${label}`,
    // The hung requests are never answered.
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      let acquiredAt = 0;
      const { seen, run } = pushingSeed();
      const { named, metrics } = await runOneSeed({
        fakeClock: true,
        run,
        rpc: {
          acquire_repository_git_lease: () => {
            acquiredAt = Date.now();
            return true;
          },
          ...renewals
        }
      });
      const expiresAt = acquiredAt + VT_SECONDS * 1000;
      assert(seen.pushes.length > 0, "it was pushing while it held the lease");
      assert(seen.abortedAt !== null && seen.abortedAt < expiresAt, `aborted at ${seen.abortedAt}, lease ${expiresAt}`);
      assert(Math.max(...seen.pushes) < expiresAt, "no push started after the lease expired");
      assertEquals(seen.refusedAfterAbort, true);
      assertEquals([named("seed_worker_ack"), named("seed_worker_requeue")], [[], []]);
      assertEquals(seedOutcome(metrics, "aborted_lease_lost"), 1);
    }
  });
}

Deno.test("seed: only a confirmed renewal moves the lease's deadline", async () => {
  let acquiredAt = 0;
  let confirmedAt = 0;
  const { seen, run } = pushingSeed();
  await runOneSeed({
    fakeClock: true,
    run,
    rpc: {
      acquire_repository_git_lease: () => {
        acquiredAt = Date.now();
        return true;
      },
      // The first is confirmed and the later ones fail.
      renew_repository_git_lease: (_body, nth) => {
        if (nth > 1) return failed();
        confirmedAt = Date.now();
        return true;
      }
    }
  });
  assert(confirmedAt > acquiredAt);
  const ttl = VT_SECONDS * 1000;
  assert(seen.abortedAt! < confirmedAt + ttl, "it ran out with the confirmed renewal, not a later failed one");
});

Deno.test({
  name: "seed: a lost message claim aborts at once, without waiting for the lease renewal",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let refusedAt = 0;
    const { seen, run } = pushingSeed();
    const { metrics } = await runOneSeed({
      fakeClock: true,
      run,
      rpc: {
        renew_repository_git_lease: never,
        seed_worker_set_vt: () => {
          refusedAt = Date.now();
          return false;
        }
      }
    });
    assert(seen.abortedAt !== null && seen.abortedAt - refusedAt <= 100, `${seen.abortedAt} after ${refusedAt}`);
    assertEquals(seedOutcome(metrics, "aborted_lost"), 1);
  }
});

Deno.test("startup: bad Forgejo settings stop the worker, and no Forgejo account doesn't", async () => {
  const names = [
    "FORGEJO_URL",
    "FORGEJO_INTERNAL_URL",
    "FORGEJO_WORKER_USERNAME",
    "FORGEJO_WORKER_TOKEN",
    "FORGEJO_WORKER_USE_ADMIN",
    "FORGEJO_ADMIN_USERNAME",
    "FORGEJO_ADMIN_PASSWORD"
  ];
  const before = names.map((name) => [name, Deno.env.get(name)] as const);
  const workDir = await Deno.makeTempDir({ prefix: "hsw-startup-" });
  const start = (env: Record<string, string>) => {
    for (const name of names) Deno.env.delete(name);
    for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
    return new HandoutSyncWorker(config(workDir), { assertGitRuntime: STUB_GIT_RUNTIME }).start();
  };
  const https = { FORGEJO_URL: "https://git.example.edu" };
  const account = { FORGEJO_WORKER_USERNAME: "git", FORGEJO_WORKER_TOKEN: "token" };
  const short = "elevenchars";
  try {
    await start({});
    await start(https);
    await start({ ...https, ...account });
    await start({ FORGEJO_URL: "http://git.example.edu", FORGEJO_INTERNAL_URL: "http://forgejo:3000", ...account });
    await assertRejects(() => start({ ...https, FORGEJO_WORKER_USERNAME: "git" }), Error, "FORGEJO_WORKER");
    await assertRejects(() => start({ FORGEJO_URL: "http://git.example.edu", ...account }), Error, "FORGEJO_URL");
    const admin = { ...https, FORGEJO_WORKER_USE_ADMIN: "true", FORGEJO_ADMIN_USERNAME: "admin" };
    const e = await assertRejects(() => start({ ...admin, FORGEJO_ADMIN_PASSWORD: short }), Error);
    assert(!e.message.includes(short), "the secret isn't in the error");
  } finally {
    for (const [name, value] of before) value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value);
    await Deno.remove(workDir, { recursive: true });
  }
});

const SECRET = "ghs_very-secret";
const refused = (status?: number) => () =>
  Promise.reject(Object.assign(new Error(`Bad credentials: ${SECRET}`), { status, request: { headers: SECRET } }));
const answers =
  <T>(value: T) =>
  () =>
    Promise.resolve(value);

/**
 * What a running worker's `/readyz` answers, and what is logged while it does. `queue` answers the database requests by
 * path. `during` runs before the answer is read.
 */
async function readyz(
  providers: ConstructorParameters<typeof ProviderReadinessCache>[1],
  queue: (path: string) => Response = () => Response.json([]),
  {
    loadSolutionRepos,
    during
  }: {
    loadSolutionRepos?: () => Promise<never>;
    during?: (get: (path: string) => Promise<{ status: number; body: string }>) => Promise<void>;
  } = {}
) {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-readyz-" });
  const probe = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = probe.addr.port;
  probe.close();
  const logged: string[] = [];
  const log = console.log;
  console.log = (...args) => void logged.push(args.join(" "));
  try {
    const fetchStub: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      await request.body?.cancel();
      return queue(new URL(request.url).pathname);
    };
    const running = runWorker(
      { ...config(workDir), metricsPort: port },
      {
        fetch: fetchStub,
        assertGitRuntime: STUB_GIT_RUNTIME,
        providers,
        ...(loadSolutionRepos ? { gitDeps: { loadSolutionRepos } } : {})
      }
    );
    const get = async (path: string) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      return { status: res.status, body: await res.text() };
    };
    // Both queues have been read by then, unless a job holds the only slot.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await during?.(get);
    const [answer, health] = [await get("/readyz"), await get("/healthz")];
    Deno.kill(Deno.pid, "SIGTERM");
    assertEquals(await running, 0);
    assert(![answer.body, health.body, ...logged].some((text) => text.includes(SECRET)), "no secret gets out");
    return { status: answer.status, body: JSON.parse(answer.body), health: health.status };
  } finally {
    console.log = log;
    await Deno.remove(workDir, { recursive: true });
  }
}

for (const [label, github, forgejo, expected] of [
  ["both hosts accept the worker", answers("ready"), answers("ready"), { ok: true, github: "ready", forgejo: "ready" }],
  ["there is no Forgejo", answers("ready"), answers("off"), { ok: true, github: "ready", forgejo: "off" }],
  [
    "the worker has no credentials",
    answers("unconfigured"),
    answers("unconfigured"),
    { ok: false, github: "unconfigured", forgejo: "unconfigured" }
  ],
  ["GitHub refuses the key", refused(401), answers("ready"), { ok: false, github: "error", forgejo: "ready" }],
  ["Forgejo can't be reached", answers("ready"), refused(), { ok: false, github: "ready", forgejo: "error" }]
] as const) {
  Deno.test({
    name: `readyz: ${label}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const { status, body, health } = await readyz({ github, forgejo } as never);
      const { ok, ...providers } = expected;
      assertEquals([status, body], [ok ? 200 : 503, { ok, queue_active: true, providers }]);
      assertEquals(health, 200, "the liveness probe doesn't depend on it");
    }
  });
}

for (const [which, isDown] of [
  ["both queues", () => true],
  ["the handout queue", (path: string) => path.endsWith("/rpc/read")],
  ["the seed queue", (path: string) => path.endsWith("/rpc/seed_worker_read")]
] as const) {
  Deno.test({
    name: `readyz: not active while ${which} can't be read`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const queue = (path: string) =>
        isDown(path) ? Response.json({ message: "down" }, { status: 500 }) : Response.json([]);
      const { status, body } = await readyz({ github: answers("ready"), forgejo: answers("off") }, queue);
      assertEquals([status, body.ok, body.queue_active, body.providers.github], [503, false, false, "ready"]);
    }
  });
}

Deno.test({
  name: "readyz: not active while a job of the first queue holds the only slot and the second was never read",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const reads: string[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const message = {
      msg_id: MSG_ID,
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
    };
    const queue = (path: string) => {
      if (path.endsWith("/rpc/set_vt_if_claimed")) return Response.json(true);
      if (path.endsWith("/rpc/handout_worker_ack")) return Response.json("acked");
      if (path.endsWith("/rpc/seed_worker_read")) reads.push("seed");
      if (path.endsWith("/rpc/read")) {
        reads.push("handout");
        if (reads.length === 1) return Response.json([message]);
      }
      return Response.json([]);
    };
    const { status, body } = await readyz({ github: answers("ready"), forgejo: answers("off") }, queue, {
      loadSolutionRepos: async () => {
        await released;
        throw new Error("stub: plan stopped by the test");
      },
      during: async (get) => {
        const held = await get("/readyz");
        assertEquals([held.status, JSON.parse(held.body).queue_active], [503, false]);
        assertEquals(reads, ["handout"], "the job took the only slot before the seed queue was read");
        release();
        const deadline = Date.now() + 10_000;
        while ((await get("/readyz")).status !== 200) {
          assert(Date.now() < deadline, "never became ready");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
    });
    assertEquals([status, body.queue_active], [200, true]);
    assert(reads.includes("seed"));
  }
});

Deno.test(
  "readiness: an answer is shared and kept, a bad one for a shorter time, and a host that hangs is an error",
  async () => {
    const time = new FakeTime();
    try {
      let calls = 0;
      let github: () => Promise<"ready"> = () => Promise.resolve("ready");
      const checks = { github: () => (calls++, github()), forgejo: answers("off" as const) };
      const cache = new ProviderReadinessCache(() => {}, checks);
      await Promise.all([cache.get(), cache.get()]);
      await time.tickAsync(59_000);
      await cache.get();
      assertEquals(calls, 1);
      github = refused(500);
      await time.tickAsync(2_000);
      assertEquals([(await cache.get()).github, calls], ["error", 2]);
      github = () => new Promise(() => {});
      await time.tickAsync(11_000);
      const hanging = cache.get();
      await time.tickAsync(10_001);
      assertEquals([(await hanging).github, calls], ["error", 3]);
    } finally {
      time.restore();
    }
  }
);

Deno.test("readiness: Forgejo is asked who the worker is, with the worker's own login", async () => {
  const env = {
    FORGEJO_URL: "https://git.example.edu",
    FORGEJO_WORKER_USERNAME: "git-worker",
    FORGEJO_WORKER_TOKEN: SECRET
  };
  const check = (values: Record<string, string>, res?: () => Response) => {
    const asked: string[] = [];
    const request: typeof fetch = (input, init) => {
      asked.push(`${input} ${new Headers(init?.headers).get("Authorization")}`);
      return Promise.resolve(res!());
    };
    return { asked, answer: checkForgejoWorkerLogin(undefined, { get: (name) => values[name] }, request) };
  };
  assertEquals(await check({}).answer, "off");
  assertEquals(await check({ FORGEJO_URL: env.FORGEJO_URL }).answer, "unconfigured");
  const ok = check(env, () => Response.json({ login: "Git-Worker" }));
  assertEquals(await ok.answer, "ready");
  assertEquals(ok.asked, [`https://git.example.edu/api/v1/user Basic ${btoa(`git-worker:${SECRET}`)}`]);
  await assertRejects(() => check(env, () => Response.json({ login: "admin" })).answer, Error, "another account");
  const e = await assertRejects(() => check(env, () => new Response("no", { status: 401 })).answer, Error);
  assertEquals([(e as Error & { status: number }).status, e.message.includes(SECRET)], [401, false]);
});

Deno.test("shutdown: losing sleep timers in Promise.race are cleared when sweep finishes early", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "hsw-timer-clean-" });
  const liveTimers = new Map<unknown, { ms?: number; stack?: string }>();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const stack = new Error().stack?.split("\n").slice(1, 5).join(" | ");
    let id: ReturnType<typeof setTimeout>;
    id = origSetTimeout(() => {
      liveTimers.delete(id);
      cb(...args);
    }, ms);
    liveTimers.set(id, { ms, stack });
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    liveTimers.delete(id);
    return origClearTimeout(id);
  }) as typeof clearTimeout;
  try {
    const worker = new HandoutSyncWorker(
      {
        ...config(workDir),
        visibilityTimeoutSeconds: 30,
        heartbeatSeconds: 5,
        rpcTimeoutMs: 10_000,
        shutdownGraceSeconds: 10
      },
      {
        fetch: () => Promise.resolve(Response.json([])),
        assertGitRuntime: STUB_GIT_RUNTIME,
        seedPullRequests: { everyMs: 60_000 }
      }
    );
    await worker.start();
    const running = worker.run();
    await new Promise((resolve) => origSetTimeout(resolve, 100));
    worker.stop();
    await running;
    assertEquals([...liveTimers.values()], [], "no timers should remain active after worker.run() settles");
  } finally {
    for (const id of liveTimers.keys()) origClearTimeout(id as number);
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    await Deno.remove(workDir, { recursive: true });
  }
});
