/**
 * Run from supabase/functions:  deno test --no-check --allow-all _shared/gradingDispatch.test.ts
 */
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "./SupabaseTypes.d.ts";

Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
Deno.env.set("SUPABASE_URL", "http://kong.test:8000");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-role");
const { dispatchSeedJobGrading, parseSeedDispatchRecord } = await import("./gradingDispatch.ts");
const { markPreDispatchError } = await import("./GradingTag.ts");

const SHA = "d9eb975102fb245857b4b4f7165062854958d9bf";
const JOB = { id: 12, assignment_id: 3 };
const RESERVED = {
  ok: true,
  dispatch_generation: 4,
  git_provider: "github",
  repository: "cs101/hw1-new",
  result_sha: SHA
};
type Answer = { data?: unknown; error?: unknown };

function setup(opts: {
  hasAutograder?: boolean;
  reserve?: Answer;
  assignmentError?: unknown;
  /** Answers the later writes, by call number from 0. */
  write?: (n: number) => Answer;
}) {
  const calls: { rpc: string; args: Record<string, unknown> }[] = [];
  let writes = 0;
  const query = {
    select: () => query,
    eq: () => query,
    single: () =>
      Promise.resolve(
        opts.assignmentError
          ? { data: null, error: opts.assignmentError }
          : { data: { has_autograder: opts.hasAutograder ?? true }, error: null }
      )
  };
  const client = {
    from: () => query,
    rpc(rpc: string, args: Record<string, unknown>) {
      calls.push({ rpc, args });
      const answer =
        rpc === "seed_reserve_grading_dispatch"
          ? (opts.reserve ?? { data: RESERVED })
          : (opts.write?.(writes++) ?? { data: true });
      return Promise.resolve({ data: null, error: null, ...answer });
    }
  } as unknown as SupabaseClient<Database>;
  return { client, calls, writes: () => calls.filter((c) => c.rpc !== "seed_reserve_grading_dispatch") };
}

const outcomeCall = (status: string, error: string) => ({
  rpc: "seed_mark_grading_dispatch_outcome",
  args: { p_seed_job_id: 12, p_generation: 4, p_status: status, p_error: error }
});

for (const provider of ["github", "forgejo"]) {
  Deno.test(`seed grading: dispatches grade.yml on ${provider} with the reserved generation's tag`, async () => {
    const { client, writes } = setup({ reserve: { data: { ...RESERVED, git_provider: provider } } });
    const started: unknown[] = [];
    const result = await dispatchSeedJobGrading(client, JOB, {
      startGrading: (...args) => Promise.resolve(started.push(args.slice(0, 4)))
    });
    assertEquals(result, { outcome: "dispatched" });
    assertEquals(started, [[provider, "cs101/hw1-new", SHA, { kind: "seed", jobId: 12, generation: 4 }]]);
    assertEquals(writes(), [{ rpc: "seed_mark_grading_dispatched", args: { p_seed_job_id: 12, p_generation: 4 } }]);
  });
}

for (const reason of ["already_dispatched", "recipients_changed", "transitions_disabled", "not_requested"]) {
  Deno.test(`seed grading: a refused reservation (${reason}) ends without a dispatch or an error`, async () => {
    const { client, writes } = setup({ reserve: { data: { ok: false, reason } } });
    const result = await dispatchSeedJobGrading(client, JOB, {
      startGrading: () => Promise.reject(new Error("dispatched")),
      fetch: () => Promise.reject(new Error("requested"))
    });
    assertEquals(result, { outcome: "skipped", reason });
    assertEquals(writes(), []);
  });
}

Deno.test("seed grading: a database error before the reservation throws, so that the message is retried", async () => {
  const locked = { code: "55P03", message: "lock timeout" };
  const refused = setup({ reserve: { error: locked } });
  await dispatchSeedJobGrading(refused.client, JOB).then(
    () => Promise.reject(new Error("did not throw")),
    (e) => assertEquals(e, locked)
  );
  assertEquals(refused.writes(), []);
  const unread = setup({ assignmentError: locked });
  await dispatchSeedJobGrading(unread.client, JOB).then(
    () => Promise.reject(new Error("did not throw")),
    (e) => assertEquals(e, locked)
  );
  assertEquals(unread.calls, [], "nothing was reserved");
});

for (const [label, error, status] of [
  ["a 422", Object.assign(new Error("no workflow_dispatch"), { status: 422 }), "failed"],
  ["a tag at another commit", markPreDispatchError(new Error("points at another commit")), "failed"],
  ["a 502", Object.assign(new Error("Bad Gateway"), { status: 502 }), "dispatch_uncertain"],
  ["a 408", Object.assign(new Error("Timeout"), { status: 408 }), "dispatch_uncertain"],
  ["a lost connection", new TypeError("connection reset"), "dispatch_uncertain"]
] as const) {
  Deno.test(`seed grading: ${label} from the host is recorded as ${status}, and doesn't throw`, async () => {
    const { client, writes } = setup({});
    const result = await dispatchSeedJobGrading(client, JOB, { startGrading: () => Promise.reject(error) });
    assertEquals(result, { outcome: status, reason: error.message });
    assertEquals(writes(), [outcomeCall(status, error.message)]);
  });
}

const quick = { startGrading: () => Promise.resolve(), recordDelaysMs: [0, 0, 0] };

Deno.test("seed grading: a database error while recording is tried again, and the dispatch isn't", async () => {
  let dispatches = 0;
  const { client, writes } = setup({ write: (n) => (n < 3 ? { error: { message: "down" } } : { data: true }) });
  const startGrading = () => Promise.resolve(dispatches++);
  assertEquals(await dispatchSeedJobGrading(client, JOB, { ...quick, startGrading }), { outcome: "dispatched" });
  assertEquals([writes().length, dispatches], [4, 1]);
});

Deno.test("seed grading: an answer of false is no failure, and isn't tried again", async () => {
  // The run claimed the job before the worker could say that it was dispatched.
  const { client, writes } = setup({ write: () => ({ data: false }) });
  assertEquals(await dispatchSeedJobGrading(client, JOB, quick), { outcome: "dispatched" });
  assertEquals(writes().length, 1);
});

Deno.test("seed grading: an outcome that Postgres never took is handed back to the caller", async () => {
  const down = () => setup({ write: () => ({ error: { message: "down" } }) });
  const dispatched = down();
  const result = await dispatchSeedJobGrading(dispatched.client, JOB, quick);
  const record = {
    kind: "record_dispatch_outcome" as const,
    seed_job_id: 12,
    dispatch_generation: 4,
    status: "dispatched" as const,
    error: null
  };
  assertEquals(result, { outcome: "dispatched", unrecorded: record });
  assertEquals(dispatched.writes().length, 4);
  assertEquals(parseSeedDispatchRecord(JSON.parse(JSON.stringify(record))), record);
  const lost = await dispatchSeedJobGrading(down().client, JOB, {
    ...quick,
    startGrading: () => Promise.reject(new TypeError("connection reset"))
  });
  assertEquals(lost.unrecorded, { ...record, status: "dispatch_uncertain", error: "connection reset" });
  for (const other of [
    null,
    {},
    { ...record, status: "completed" },
    { ...record, kind: "x" },
    { ...record, seed_job_id: "12" }
  ])
    assertEquals(parseSeedDispatchRecord(other), null);
});

Deno.test("seed grading: an abort before the dispatch is a failure, and one during it is uncertain", async () => {
  const aborted = new AbortController();
  aborted.abort(new Error("shutdown"));
  const early = setup({});
  let message = "";
  await dispatchSeedJobGrading(early.client, JOB, { ...quick, signal: aborted.signal }).catch(
    (e) => (message = e.message)
  );
  assertEquals([message !== "", early.calls], [true, []], "nothing was reserved, so the message is safe to retry");

  for (const hasAutograder of [true, false]) {
    // Aborted while Postgres reserves.
    const stop = new AbortController();
    const { client, writes } = setup({ hasAutograder });
    // The generated type of rpc is too deep for TypeScript here.
    const untyped = client as unknown as { rpc: (name: string, args: unknown) => unknown };
    const rpc = untyped.rpc.bind(client);
    untyped.rpc = (name, args) => {
      if (name === "seed_reserve_grading_dispatch") stop.abort(new Error("lease lost"));
      return rpc(name, args);
    };
    let sent = 0;
    const send = () => Promise.reject(new Error(`sent ${++sent}`));
    const result = await dispatchSeedJobGrading(client, JOB, {
      ...quick,
      startGrading: send,
      fetch: send,
      signal: stop.signal
    });
    assertEquals([result.outcome, sent, writes()[0].args.p_status], ["failed", 0, "failed"]);

    // Aborted once the request is out.
    const late = new AbortController();
    const during = setup({ hasAutograder });
    const cut = () => {
      late.abort(new Error("lease lost"));
      return Promise.reject(late.signal.reason);
    };
    const uncertain = await dispatchSeedJobGrading(during.client, JOB, {
      ...quick,
      startGrading: cut,
      fetch: cut,
      signal: late.signal
    });
    assertEquals([uncertain.outcome, during.writes()[0].args.p_status], ["dispatch_uncertain", "dispatch_uncertain"]);
  }
});

Deno.test("seed grading: the outcome is written with the client that still works after an abort", async () => {
  const worker = setup({ write: () => ({ error: { message: "aborted" } }) });
  const admin = setup({});
  await dispatchSeedJobGrading(worker.client, JOB, { ...quick, outcomeClient: admin.client });
  assertEquals([worker.writes().length, admin.writes().length], [0, 1]);
});

const answering =
  (status: number, body: unknown): typeof fetch =>
  () =>
    Promise.resolve(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));

Deno.test("seed grading without an autograder: asks the edge function over Kong, as the service role", async () => {
  Deno.env.set("EDGE_FUNCTION_SECRET", "shared");
  try {
    const { client, writes } = setup({ hasAutograder: false });
    let sent: Request | undefined;
    const result = await dispatchSeedJobGrading(client, JOB, {
      startGrading: () => Promise.reject(new Error("no workflow to run")),
      fetch: (input, init) => {
        sent = new Request(input, init);
        return answering(200, { status: "completed", activated: true, submissionId: 9 })(input, init);
      }
    });
    assertEquals(result, { outcome: "completed" });
    assertEquals([sent!.method, sent!.url], ["POST", "http://kong.test:8000/functions/v1/seed-push-direct-submission"]);
    assertEquals(
      ["authorization", "apikey", "x-edge-function-secret"].map((name) => sent!.headers.get(name)),
      ["Bearer service-role", "service-role", "shared"]
    );
    assertEquals(await sent!.json(), { seed_job_id: 12, generation: 4 });
    assertEquals(writes(), [], "the function records the completion with the submission");
  } finally {
    Deno.env.delete("EDGE_FUNCTION_SECRET");
  }
});

Deno.test("seed grading without an autograder: works without the shared secret", async () => {
  const { client } = setup({ hasAutograder: false });
  let secret: string | null = "unset";
  await dispatchSeedJobGrading(client, JOB, {
    fetch: (input, init) => {
      secret = new Request(input, init).headers.get("x-edge-function-secret");
      return answering(200, { status: "completed", activated: false })(input, init);
    }
  });
  assertEquals(secret, null);
});

for (const [label, fetch, status, reason] of [
  [
    "a failed submission",
    answering(200, { status: "failed", activated: false, reason: "Too big" }),
    "failed",
    "Too big"
  ],
  ["a refusal", answering(401, { error: "Unauthorized" }), "failed", "401: Unauthorized"],
  ["a missing function", answering(404, "no Route matched"), "failed", "404"],
  ["a busy submission", answering(409, { error: "busy" }), "dispatch_uncertain", "409: busy"],
  ["an error page", answering(502, "<html>"), "dispatch_uncertain", "502"],
  ["an unreadable success", answering(200, "<html>"), "dispatch_uncertain", "200"],
  [
    "a timeout",
    () => Promise.reject(new DOMException("Signal timed out.", "TimeoutError")),
    "dispatch_uncertain",
    "timed"
  ]
] as [string, typeof globalThis.fetch, "failed" | "dispatch_uncertain", string][]) {
  Deno.test(`seed grading without an autograder: ${label} is recorded as ${status}, and doesn't throw`, async () => {
    const { client, writes } = setup({ hasAutograder: false });
    const result = await dispatchSeedJobGrading(client, JOB, { fetch });
    assertEquals(result.outcome, status);
    assertEquals(writes().length, 1);
    assertEquals(writes()[0].args.p_status, status);
    assertStringIncludes(writes()[0].args.p_error as string, reason);
  });
}
