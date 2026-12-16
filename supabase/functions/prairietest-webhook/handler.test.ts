/**
 * Unit tests for prairietest-webhook: signature parsing and verification, envelope validation, the
 * HTTP contract PrairieTest retries against, and the Sentry alerts.
 *
 * Run from supabase/functions:  deno test --no-check --allow-read --allow-env --allow-net prairietest-webhook/
 */
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@^1";
import {
  type ApplyResult,
  handlePrairieTestWebhook,
  MAX_BODY_BYTES,
  parsePrairieTestEvent,
  type PrairieTestWebhookDeps,
  type ReportLevel,
  webhookTokenFromUrl
} from "./handler.ts";
import { parseSignatureHeader, signPrairieTestPayload, verifyPrairieTestSignature } from "./signature.ts";

const SECRET = "pt-course-secret";
const TOKEN = "0b6f9f5e-8f7c-4d0b-9a55-3c1f0e2d4a6b";
const NOW_MS = Date.parse("2026-12-16T15:00:00Z");
const NOW_S = Math.floor(NOW_MS / 1000);
const URL_BASE = "http://localhost/prairietest-webhook";
const bytes = (s: string) => new TextEncoder().encode(s);

// The documented samples (https://us.prairietest.com/pt/docs/api/exam-access).
function allowEvent(overrides: Record<string, unknown> = {}, data: Record<string, unknown> = {}) {
  return {
    id: "4f021523-b7e7-4489-8fda-d8540ec80286",
    api_version: "2023-07-18",
    created: "2026-12-16T14:59:30Z",
    type: "allow_access",
    data: {
      user_uid: "student@example.com",
      user_uin: "123456789",
      exam_uuid: "f76d939a-08a9-455b-b12d-72e48577e112",
      start: "2026-12-16T14:55:00Z",
      end: "2026-12-16T15:45:00Z",
      cidr_blocks: ["130.126.247.14/32", "192.17.180.128/25"],
      ...data
    },
    ...overrides
  };
}

function denyEvent() {
  return {
    id: "a1d9e8c2-7a43-4b55-9f0e-6f3f3c3b8f10",
    api_version: "2023-07-18",
    created: "2026-12-16T14:50:00Z",
    type: "deny_access",
    data: {
      deny_uuid: "41e074c8-2d74-11ee-a1b3-2a59eef39e4e",
      start: "2026-12-16T14:00:00Z",
      end: "2026-12-16T18:00:00Z",
      cidr_blocks: ["130.126.247.0/24"]
    }
  };
}

type Recorded = {
  applied: Parameters<PrairieTestWebhookDeps["applyEvent"]>[0][];
  lookedUp: string[];
  reports: { level: ReportLevel; message: string; context: Record<string, unknown> }[];
};

function makeDeps(
  options: {
    auth?: { class_id: number; enabled: boolean; secret: string | null } | null | Error;
    result?: ApplyResult | Error;
  } = {}
): { deps: PrairieTestWebhookDeps; recorded: Recorded } {
  const recorded: Recorded = { applied: [], lookedUp: [], reports: [] };
  const auth = options.auth === undefined ? { class_id: 42, enabled: true, secret: SECRET } : options.auth;
  const deps: PrairieTestWebhookDeps = {
    now: () => NOW_MS,
    lookupAuth: (token) => {
      recorded.lookedUp.push(token);
      if (auth instanceof Error) return Promise.reject(auth);
      return Promise.resolve(token === TOKEN ? auth : null);
    },
    applyEvent: (args) => {
      recorded.applied.push(args);
      const result = options.result ?? { status: "applied", class_id: 42 };
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    report: (level, message, context) => recorded.reports.push({ level, message, context })
  };
  return { deps, recorded };
}

async function signedRequest(
  event: unknown,
  opts: { secret?: string; timestamp?: number; token?: string; body?: string; method?: string; header?: string } = {}
): Promise<Request> {
  const body = opts.body ?? JSON.stringify(event);
  const header =
    opts.header ?? (await signPrairieTestPayload(opts.secret ?? SECRET, opts.timestamp ?? NOW_S - 5, bytes(body)));
  return new Request(`${URL_BASE}/${opts.token ?? TOKEN}`, {
    method: opts.method ?? "POST",
    headers: { "Content-Type": "application/json", "PrairieTest-Signature": header },
    body: opts.method === "GET" ? undefined : body
  });
}

// ---------------------------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------------------------

Deno.test("parseSignatureHeader reads t and every v1, and ignores other schemes", () => {
  assertEquals(parseSignatureHeader("t=1690577244,v1=abc,v0=zzz,v1=def"), {
    timestamp: 1690577244,
    signatures: ["abc", "def"]
  });
  assertEquals(parseSignatureHeader(" t=1690577244 , v1=abc "), { timestamp: 1690577244, signatures: ["abc"] });
  assertEquals(parseSignatureHeader("v1=abc"), null);
  assertEquals(parseSignatureHeader("t=1690577244"), null);
  assertEquals(parseSignatureHeader("t=1690577244,v0=abc"), null);
  assertEquals(parseSignatureHeader("t=soon,v1=abc"), null);
  assertEquals(parseSignatureHeader(""), null);
  assertEquals(parseSignatureHeader(null), null);
});

Deno.test("verifyPrairieTestSignature accepts the HMAC of `${t}.${body}`", async () => {
  const body = bytes(JSON.stringify(allowEvent()));
  const header = await signPrairieTestPayload(SECRET, NOW_S, body);
  assertEquals(await verifyPrairieTestSignature({ secret: SECRET, body, header, nowSeconds: NOW_S }), {
    ok: true,
    timestamp: NOW_S
  });
  // Uppercase hex is the same digest.
  const upper = header.replace(/v1=([0-9a-f]+)/, (_, hex: string) => `v1=${hex.toUpperCase()}`);
  assert((await verifyPrairieTestSignature({ secret: SECRET, body, header: upper, nowSeconds: NOW_S })).ok);
});

Deno.test("verifyPrairieTestSignature rejects a wrong secret, a tampered body and a moved timestamp", async () => {
  const text = JSON.stringify(allowEvent());
  const header = await signPrairieTestPayload(SECRET, NOW_S, bytes(text));
  const check = (b: string, h: string | null, secret = SECRET) =>
    verifyPrairieTestSignature({ secret, body: bytes(b), header: h, nowSeconds: NOW_S });
  assertEquals(await check(text, header, "other-secret"), { ok: false, reason: "mismatch" });
  assertEquals(await check(text.replace("student@", "teacher@"), header), { ok: false, reason: "mismatch" });
  // Re-labelling the timestamp invalidates the signature, which covers it.
  assertEquals(await check(text, header.replace(`t=${NOW_S}`, `t=${NOW_S - 1}`)), { ok: false, reason: "mismatch" });
  assertEquals(await check(text, null), { ok: false, reason: "missing" });
  assertEquals(await check(text, "garbage"), { ok: false, reason: "malformed" });
  assertEquals(await check(text, `t=${NOW_S},v1=nothex`), { ok: false, reason: "mismatch" });
  assertEquals(await check(text, header, ""), { ok: false, reason: "malformed" });
});

Deno.test("verifyPrairieTestSignature enforces the timestamp tolerance in both directions", async () => {
  const body = bytes(JSON.stringify(allowEvent()));
  const at = async (offset: number, toleranceSeconds?: number) =>
    verifyPrairieTestSignature({
      secret: SECRET,
      body,
      header: await signPrairieTestPayload(SECRET, NOW_S + offset, body),
      nowSeconds: NOW_S,
      toleranceSeconds
    });
  assert((await at(-300)).ok);
  assert((await at(300)).ok);
  assertEquals(await at(-301), { ok: false, reason: "expired" });
  assertEquals(await at(301), { ok: false, reason: "expired" });
  // A longer tolerance (PRAIRIETEST_SIGNATURE_TOLERANCE_SECONDS) admits late retries.
  assert((await at(-900, 1200)).ok);
});

Deno.test("verifyPrairieTestSignature accepts any matching v1 (secret rotation)", async () => {
  const body = bytes(JSON.stringify(denyEvent()));
  const good = (await signPrairieTestPayload(SECRET, NOW_S, body)).split(",")[1];
  const stale = (await signPrairieTestPayload("previous-secret", NOW_S, body)).split(",")[1];
  const header = `t=${NOW_S},${stale},${good}`;
  assert((await verifyPrairieTestSignature({ secret: SECRET, body, header, nowSeconds: NOW_S })).ok);
});

// ---------------------------------------------------------------------------------------------
// Envelope and URL
// ---------------------------------------------------------------------------------------------

Deno.test("webhookTokenFromUrl takes the UUID after the function name", () => {
  assertEquals(webhookTokenFromUrl(`http://x/prairietest-webhook/${TOKEN}`), TOKEN);
  assertEquals(webhookTokenFromUrl(`http://x/functions/v1/prairietest-webhook/${TOKEN.toUpperCase()}`), TOKEN);
  assertEquals(webhookTokenFromUrl("http://x/prairietest-webhook/"), null);
  assertEquals(webhookTokenFromUrl("http://x/prairietest-webhook/not-a-uuid"), null);
  assertEquals(webhookTokenFromUrl(`http://x/other/${TOKEN}`), null);
});

Deno.test("parsePrairieTestEvent accepts the documented samples", () => {
  assert("event" in parsePrairieTestEvent(allowEvent()));
  assert("event" in parsePrairieTestEvent(denyEvent()));
  assert("event" in parsePrairieTestEvent(allowEvent({}, { cidr_blocks: [] })));
  assert("event" in parsePrairieTestEvent(allowEvent({}, { user_uin: undefined })));
});

Deno.test("parsePrairieTestEvent rejects what PrairieTest does not send", () => {
  const bad: [string, unknown][] = [
    ["array body", []],
    ["missing id", allowEvent({ id: "" })],
    ["unknown api_version", allowEvent({ api_version: "2030-01-01" })],
    ["unknown type", allowEvent({ type: "grant_everything" })],
    ["bad created", allowEvent({ created: "yesterday" })],
    ["missing data", allowEvent({ data: null })],
    ["missing user_uid", allowEvent({}, { user_uid: " " })],
    ["bad exam_uuid", allowEvent({}, { exam_uuid: "exam-1" })],
    ["bad start", allowEvent({}, { start: "noon" })],
    ["cidr_blocks not array", allowEvent({}, { cidr_blocks: "10.0.0.0/8" })],
    ["numeric user_uin", allowEvent({}, { user_uin: 123 })],
    ["deny without deny_uuid", { ...denyEvent(), data: { ...denyEvent().data, deny_uuid: undefined } }]
  ];
  for (const [label, raw] of bad) assert("error" in parsePrairieTestEvent(raw), label);
});

// ---------------------------------------------------------------------------------------------
// HTTP contract
// ---------------------------------------------------------------------------------------------

Deno.test("a valid allow_access is applied once, with the course from the token", async () => {
  const { deps, recorded } = makeDeps();
  const event = allowEvent();
  const res = await handlePrairieTestWebhook(await signedRequest(event), deps);
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { status: "applied" });
  assertEquals(recorded.applied.length, 1);
  assertEquals(recorded.applied[0].classId, 42);
  assertEquals(recorded.applied[0].eventId, event.id);
  assertEquals(recorded.applied[0].eventName, "allow_access");
  assertEquals(recorded.applied[0].eventCreatedAt, event.created);
  assertEquals(recorded.applied[0].payload as unknown, event);
  assertEquals(recorded.reports, []);
});

Deno.test("a valid deny_access is applied", async () => {
  const { deps, recorded } = makeDeps();
  const res = await handlePrairieTestWebhook(await signedRequest(denyEvent()), deps);
  assertEquals(res.status, 200);
  assertEquals(recorded.applied[0].eventName, "deny_access");
});

Deno.test("bad signatures, unknown tokens, disabled courses and missing secrets are all 401", async () => {
  const cases: [string, () => Promise<Request>, ReturnType<typeof makeDeps>][] = [
    ["wrong secret", () => signedRequest(allowEvent(), { secret: "nope" }), makeDeps()],
    ["expired", () => signedRequest(allowEvent(), { timestamp: NOW_S - 301 }), makeDeps()],
    ["from the future", () => signedRequest(allowEvent(), { timestamp: NOW_S + 301 }), makeDeps()],
    ["no header", () => signedRequest(allowEvent(), { header: "" }), makeDeps()],
    ["unknown token", () => signedRequest(allowEvent(), { token: "0b6f9f5e-8f7c-4d0b-9a55-000000000000" }), makeDeps()],
    ["malformed token", () => signedRequest(allowEvent(), { token: "course-42" }), makeDeps()],
    [
      "disabled course",
      () => signedRequest(allowEvent()),
      makeDeps({ auth: { class_id: 42, enabled: false, secret: SECRET } })
    ],
    [
      "no secret stored",
      () => signedRequest(allowEvent()),
      makeDeps({ auth: { class_id: 42, enabled: true, secret: null } })
    ]
  ];
  for (const [label, request, { deps, recorded }] of cases) {
    const res = await handlePrairieTestWebhook(await request(), deps);
    assertEquals(res.status, 401, label);
    assertEquals(await res.json(), { error: "unauthorized" }, label);
    assertEquals(recorded.applied.length, 0, label);
  }
});

Deno.test("a body tampered after signing is 401 and never parsed", async () => {
  const { deps, recorded } = makeDeps();
  const event = allowEvent();
  const header = await signPrairieTestPayload(SECRET, NOW_S, bytes(JSON.stringify(event)));
  const tampered = JSON.stringify(allowEvent({}, { cidr_blocks: ["0.0.0.0/0"] }));
  const res = await handlePrairieTestWebhook(await signedRequest(event, { body: tampered, header }), deps);
  assertEquals(res.status, 401);
  assertEquals(recorded.applied.length, 0);
});

Deno.test("signed but invalid envelopes are 400 and not applied", async () => {
  for (const event of [allowEvent({ type: "grant_everything" }), allowEvent({ api_version: "2099-01-01" })]) {
    const { deps, recorded } = makeDeps();
    const res = await handlePrairieTestWebhook(await signedRequest(event), deps);
    assertEquals(res.status, 400);
    assertEquals(recorded.applied.length, 0);
  }
  const { deps } = makeDeps();
  const res = await handlePrairieTestWebhook(await signedRequest(null, { body: "{not json" }), deps);
  assertEquals(res.status, 400);
});

Deno.test("only POST is accepted, and oversized bodies are refused before lookup", async () => {
  const { deps, recorded } = makeDeps();
  const get = await handlePrairieTestWebhook(new Request(`${URL_BASE}/${TOKEN}`), deps);
  assertEquals(get.status, 405);
  const huge = "x".repeat(MAX_BODY_BYTES + 1);
  const big = await handlePrairieTestWebhook(await signedRequest(null, { body: huge }), deps);
  assertEquals(big.status, 413);
  assertEquals(recorded.lookedUp.length, 0);
});

Deno.test("duplicates, stale events and unmatched exams are acknowledged with 200", async () => {
  for (const status of ["duplicate", "ignored_stale", "unmatched_exam"] as const) {
    const { deps, recorded } = makeDeps({ result: { status, class_id: 42 } });
    const res = await handlePrairieTestWebhook(await signedRequest(allowEvent()), deps);
    assertEquals(res.status, 200, status);
    assertEquals(await res.json(), { status }, status);
    assertEquals(recorded.reports, [], status);
  }
});

Deno.test("a failed application is 500 so PrairieTest retries, and is reported", async () => {
  const { deps, recorded } = makeDeps({
    result: { status: "error", detail: "40P01: deadlock detected", class_id: 42 }
  });
  const res = await handlePrairieTestWebhook(await signedRequest(allowEvent()), deps);
  assertEquals(res.status, 500);
  assertEquals(recorded.reports.length, 1);
  assertEquals(recorded.reports[0].level, "error");
  assertEquals(recorded.reports[0].context.detail, "40P01: deadlock detected");
});

Deno.test("an RPC failure is 500 and reported", async () => {
  const { deps, recorded } = makeDeps({ result: new Error("connection refused") });
  const res = await handlePrairieTestWebhook(await signedRequest(denyEvent()), deps);
  assertEquals(res.status, 500);
  assertEquals(recorded.reports[0].level, "error");
  assertEquals(recorded.reports[0].context.error, "connection refused");
});

Deno.test("a course lookup failure is 500 so PrairieTest retries, is reported, and applies nothing", async () => {
  const { deps, recorded } = makeDeps({ auth: new Error("connection refused") });
  const res = await handlePrairieTestWebhook(await signedRequest(allowEvent()), deps);
  assertEquals(res.status, 500);
  assertEquals(recorded.lookedUp, [TOKEN]);
  assertEquals(recorded.applied, []);
  assertEquals(recorded.reports.length, 1);
  assertEquals(recorded.reports[0].level, "error");
  assertEquals(recorded.reports[0].context.error, "connection refused");
});

Deno.test("missing_submission is acknowledged and raises a Sentry error with the student and exam", async () => {
  const { deps, recorded } = makeDeps({
    result: {
      status: "missing_submission",
      class_id: 42,
      assignment_id: 7,
      exam_uuid: "f76d939a-08a9-455b-b12d-72e48577e112",
      user_uid: "student@example.com",
      user_uin: "123456789",
      cidr_blocks: ["130.126.247.14/32", "192.17.180.128/25"],
      attempt_id: 99,
      attempt_state: "waiting_for_submission"
    }
  });
  const res = await handlePrairieTestWebhook(await signedRequest(allowEvent()), deps);
  assertEquals(res.status, 200);
  assertEquals(recorded.reports.length, 1);
  const [report] = recorded.reports;
  assertEquals(report.level, "error");
  assertEquals(report.context.status, "missing_submission");
  assertEquals(report.context.user_uid, "student@example.com");
  assertEquals(report.context.user_uin, "123456789");
  assertEquals(report.context.assignment_id, 7);
  assertEquals(report.context.class_id, 42);
  assertEquals(report.context.exam_uuid, "f76d939a-08a9-455b-b12d-72e48577e112");
  assertEquals(report.context.cidr_blocks, ["130.126.247.14/32", "192.17.180.128/25"]);
  assertEquals(report.context.attempt_id, 99);
});

Deno.test("unmatched_user is acknowledged and raises a Sentry warning", async () => {
  const { deps, recorded } = makeDeps({
    result: {
      status: "unmatched_user",
      class_id: 42,
      assignment_id: 7,
      exam_uuid: "f76d939a-08a9-455b-b12d-72e48577e112",
      user_uid: "student@example.com"
    }
  });
  const res = await handlePrairieTestWebhook(await signedRequest(allowEvent()), deps);
  assertEquals(res.status, 200);
  assertEquals(recorded.reports.length, 1);
  assertEquals(recorded.reports[0].level, "warning");
  assertEquals(recorded.reports[0].context.user_uid, "student@example.com");
  assertEquals(recorded.reports[0].context.assignment_id, 7);
  assertFalse("detail" in recorded.reports[0].context);
});
