/**
 * Run from supabase/functions:  deno test --no-check --allow-env _shared/cbtf/khouryCardProvider.test.ts
 */
import { assert, assertEquals, assertInstanceOf, assertRejects } from "jsr:@std/assert@^1";
import { cardFingerprint, CARD_FINGERPRINT_PATTERN } from "./cardFingerprint.ts";
import { KHOURY_MAX_RESPONSE_BYTES, MAX_ERROR_BODY_BYTES, UpstreamError } from "./http.ts";
import {
  FAKE_KHOURY_CARDS,
  FAKE_KHOURY_OUTAGE_CARD,
  FAKE_KHOURY_OUTAGE_EMAIL,
  FAKE_KHOURY_OUTAGE_NUID,
  FAKE_PHOTO_PNG_BASE64,
  FakeKhouryCardProvider,
  getKhouryCardProvider,
  HttpKhouryCardProvider
} from "./khouryCardProvider.ts";
import { decodedBase64Length } from "./parse.ts";
import { isLocalE2EStack, resolveCbtfProviderKind } from "./providerKind.ts";
import type { KhouryLookupResult } from "./types.ts";

const SERIAL = "0014829301-SECRET-SERIAL";
const TOKEN = "khoury-token-must-not-leak";
const JPEG_B64 = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1));

type Call = { url: string; init: RequestInit };

function mockFetch(responses: Array<Response | Error | "timeout">) {
  const calls: Call[] = [];
  const fetchFn = (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next === "timeout") return Promise.reject(new DOMException("timed out", "TimeoutError"));
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next.clone());
  };
  return { fetchFn, calls };
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const STUDENT_BODY = {
  nuid: "1234567",
  email: "Husky.J@northeastern.edu",
  first_name: "Jane",
  last_name: "Husky",
  preferred_name: "Janie",
  card_status: "active",
  photo: { content_type: "image/jpeg", base64: JPEG_B64, updated_at: "2025-08-20T12:00:00Z" }
};

function provider(responses: Array<Response | Error | "timeout">) {
  const m = mockFetch(responses);
  return {
    ...m,
    provider: new HttpKhouryCardProvider({
      baseUrl: "https://sis.example.edu/api/",
      token: TOKEN,
      retryDelayMs: 0,
      fetchFn: m.fetchFn
    })
  };
}

function student(r: KhouryLookupResult) {
  assert(r.ok, "expected a student");
  return r.student;
}

Deno.test("card lookup POSTs the serial in the body, never the URL, with a Token header", async () => {
  const { provider: p, calls } = provider([json(200, STUDENT_BODY)]);
  const s = student(await p.lookupByCardSerial(SERIAL, "raw"));
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, "https://sis.example.edu/api/card-lookup/");
  assert(!calls[0].url.includes(SERIAL));
  assertEquals(calls[0].init.method, "POST");
  assertEquals((calls[0].init.headers as Record<string, string>).Authorization, `Token ${TOKEN}`);
  assertEquals(JSON.parse(String(calls[0].init.body)), { card_serial: SERIAL, reader_format: "raw" });
  assertEquals(s.nuid, "001234567");
  assertEquals(s.email, "husky.j@northeastern.edu");
  assertEquals(s.preferred_name, "Janie");
  assertEquals(s.card_status, "active");
  assertEquals(s.photo?.content_type, "image/jpeg");
  assertEquals(s.photo_rejected, false);
});

Deno.test("valid inline PNG photo is kept", async () => {
  const body = { ...STUDENT_BODY, photo: { content_type: "image/png", base64: FAKE_PHOTO_PNG_BASE64 } };
  const s = student(await provider([json(200, body)]).provider.lookupByCardSerial(SERIAL));
  assertEquals(s.photo?.base64, FAKE_PHOTO_PNG_BASE64);
  assertEquals(s.photo?.updated_at, null);
});

Deno.test("photo with a disallowed MIME type is dropped and flagged", async () => {
  const svg = btoa("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
  const body = { ...STUDENT_BODY, photo: { content_type: "image/svg+xml", base64: svg } };
  const s = student(await provider([json(200, body)]).provider.lookupByCardSerial(SERIAL));
  assertEquals(s.photo, null);
  assertEquals(s.photo_rejected, true);
});

Deno.test("photo whose bytes do not match the declared type is dropped", async () => {
  const html = btoa("<html><script>alert(1)</script></html>");
  const body = { ...STUDENT_BODY, photo: { content_type: "image/jpeg", base64: html } };
  const s = student(await provider([json(200, body)]).provider.lookupByCardSerial(SERIAL));
  assertEquals(s.photo, null);
  assertEquals(s.photo_rejected, true);
});

Deno.test("photo with a data: prefix or invalid base64 is dropped", async () => {
  for (const base64 of [`data:image/jpeg;base64,${JPEG_B64}`, "not base64!!", ""]) {
    const body = { ...STUDENT_BODY, photo: { content_type: "image/jpeg", base64 } };
    const s = student(await provider([json(200, body)]).provider.lookupByCardSerial(SERIAL));
    assertEquals(s.photo, null, base64.slice(0, 20));
    assertEquals(s.photo_rejected, true);
  }
});

Deno.test("photo over 512 KB decoded is dropped; exactly 512 KB is kept", async () => {
  const header = [0xff, 0xd8, 0xff, 0xe0];
  const make = (bytes: number) => {
    const buf = new Uint8Array(bytes);
    buf.set(header);
    let bin = "";
    for (const b of buf) bin += String.fromCharCode(b);
    return btoa(bin);
  };
  const atLimit = make(512 * 1024);
  const over = make(512 * 1024 + 1);
  assertEquals(decodedBase64Length(atLimit), 512 * 1024);
  const keep = student(
    await provider([
      json(200, { ...STUDENT_BODY, photo: { content_type: "image/jpeg", base64: atLimit } })
    ]).provider.lookupByCardSerial(SERIAL)
  );
  assertEquals(keep.photo_rejected, false);
  const drop = student(
    await provider([
      json(200, { ...STUDENT_BODY, photo: { content_type: "image/jpeg", base64: over } })
    ]).provider.lookupByCardSerial(SERIAL)
  );
  assertEquals(drop.photo, null);
  assertEquals(drop.photo_rejected, true);
});

Deno.test("null photo is 'no photo on file', not rejected", async () => {
  const s = student(await provider([json(200, { ...STUDENT_BODY, photo: null })]).provider.lookupByCardSerial(SERIAL));
  assertEquals(s.photo, null);
  assertEquals(s.photo_rejected, false);
});

Deno.test("card_status outside the contract becomes unknown; omitted becomes null", async () => {
  const a = student(
    await provider([json(200, { ...STUDENT_BODY, card_status: "stolen" })]).provider.lookupByCardSerial(SERIAL)
  );
  assertEquals(a.card_status, "unknown");
  const { card_status: _omit, ...noStatus } = STUDENT_BODY;
  const b = student(await provider([json(200, noStatus)]).provider.lookupByStudent({ nuid: "001234567" }));
  assertEquals(b.card_status, null);
});

Deno.test("404 is card_not_found and is not retried", async () => {
  const { provider: p, calls } = provider([json(404, { error_code: "card_not_found" })]);
  assertEquals(await p.lookupByCardSerial(SERIAL), { ok: false, code: "card_not_found" });
  assertEquals(calls.length, 1);
});

Deno.test("400 on card lookup is invalid_serial", async () => {
  assertEquals(await provider([json(400, { error_code: "invalid_serial" })]).provider.lookupByCardSerial(SERIAL), {
    ok: false,
    code: "invalid_serial"
  });
});

Deno.test("500 is retried once, then succeeds", async () => {
  const { provider: p, calls } = provider([json(500, { error: "boom" }), json(200, STUDENT_BODY)]);
  assert((await p.lookupByCardSerial(SERIAL)).ok);
  assertEquals(calls.length, 2);
});

Deno.test("two 5xx in a row throw server_error without the serial", async () => {
  const { provider: p, calls } = provider([json(502, {}), json(503, {})]);
  const e = await assertRejects(() => p.lookupByCardSerial(SERIAL), UpstreamError);
  assertEquals(e.kind, "server_error");
  assertEquals(e.httpStatus, 503);
  assertEquals(calls.length, 2);
  assert(!e.message.includes(SERIAL) && !String(e.stack).includes(SERIAL) && !e.message.includes(TOKEN));
});

Deno.test("timeout is retried once and then thrown as timeout", async () => {
  const { provider: p, calls } = provider(["timeout", "timeout"]);
  const e = await assertRejects(() => p.lookupByCardSerial(SERIAL), UpstreamError);
  assertEquals(e.kind, "timeout");
  assertEquals(calls.length, 2);
  assert(!e.message.includes(SERIAL));
});

Deno.test("real timeout fires through AbortSignal.timeout", async () => {
  const slow = (_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });
  const p = new HttpKhouryCardProvider({
    baseUrl: "https://x",
    token: TOKEN,
    timeoutMs: 20,
    retries: 0,
    fetchFn: slow
  });
  const e = await assertRejects(() => p.lookupByCardSerial(SERIAL), UpstreamError);
  assertEquals(e.kind, "timeout");
});

Deno.test("network error is retried once, then thrown without the serial", async () => {
  const { provider: p, calls } = provider([new TypeError(`connect failed for ${SERIAL}`)]);
  const e = await assertRejects(() => p.lookupByCardSerial(SERIAL), UpstreamError);
  assertEquals(e.kind, "network");
  assertEquals(calls.length, 2);
  assert(!e.message.includes(SERIAL));
});

Deno.test("401 is unauthorized and not retried; 429 is rate_limited", async () => {
  const a = provider([json(401, {})]);
  assertEquals((await assertRejects(() => a.provider.lookupByCardSerial(SERIAL), UpstreamError)).kind, "unauthorized");
  assertEquals(a.calls.length, 1);
  const b = provider([json(429, {})]);
  assertEquals((await assertRejects(() => b.provider.lookupByCardSerial(SERIAL), UpstreamError)).kind, "rate_limited");
  assertEquals(b.calls.length, 1);
});

Deno.test("200 with missing identity fields is bad_response, and the error omits the body", async () => {
  const { provider: p } = provider([json(200, { nuid: "001234567", photo: STUDENT_BODY.photo })]);
  const e = await assertRejects(() => p.lookupByCardSerial(SERIAL), UpstreamError);
  assertEquals(e.kind, "bad_response");
  assert(!e.message.includes(JPEG_B64));
});

Deno.test("student lookup by NUID or email", async () => {
  const a = provider([json(200, STUDENT_BODY)]);
  await a.provider.lookupByStudent({ nuid: "123-456-7" });
  assertEquals(a.calls[0].url, "https://sis.example.edu/api/student-lookup/");
  assertEquals(JSON.parse(String(a.calls[0].init.body)), { nuid: "001234567" });
  const b = provider([json(404, {})]);
  assertEquals(await b.provider.lookupByStudent({ email: " Husky.J@Northeastern.edu " }), {
    ok: false,
    code: "student_not_found"
  });
  assertEquals(JSON.parse(String(b.calls[0].init.body)), { email: "husky.j@northeastern.edu" });
});

Deno.test("fake provider: every fixture card resolves, and by NUID and email", async () => {
  const fake = new FakeKhouryCardProvider();
  for (const [serial, expected] of Object.entries(FAKE_KHOURY_CARDS)) {
    assertEquals(student(await fake.lookupByCardSerial(serial)).nuid, expected.nuid, serial);
    assertEquals(student(await fake.lookupByStudent({ nuid: expected.nuid })).email, expected.email);
    assertEquals(student(await fake.lookupByStudent({ email: expected.email.toUpperCase() })).nuid, expected.nuid);
  }
  assertEquals(Object.keys(FAKE_KHOURY_CARDS).length, 10);
});

Deno.test("fake provider: fixture details", async () => {
  const fake = new FakeKhouryCardProvider();
  const jane = student(await fake.lookupByCardSerial("CARD-ACTIVE-001"));
  assertEquals([jane.first_name, jane.last_name, jane.nuid], ["Jane", "Husky", "001234567"]);
  assert(jane.photo);
  assertEquals(student(await fake.lookupByCardSerial("CARD-INACTIVE-007")).card_status, "lost");
  const nora = student(await fake.lookupByCardSerial("CARD-NOPHOTO-008"));
  assertEquals([nora.photo, nora.photo_rejected], [null, false]);
  assertEquals(await fake.lookupByCardSerial("CARD-UNKNOWN-999"), { ok: false, code: "card_not_found" });
  assertEquals(await fake.lookupByStudent({ nuid: "009999999" }), { ok: false, code: "student_not_found" });
  // A caller mutating the result does not change the fixture.
  jane.first_name = "Changed";
  assertEquals(student(await fake.lookupByCardSerial("CARD-ACTIVE-001")).first_name, "Jane");
});

Deno.test("fake provider: Khoury outage fixture throws", async () => {
  const fake = new FakeKhouryCardProvider();
  await assertRejects(() => fake.lookupByCardSerial(FAKE_KHOURY_OUTAGE_CARD), UpstreamError);
  await assertRejects(() => fake.lookupByStudent({ nuid: FAKE_KHOURY_OUTAGE_NUID }), UpstreamError);
  await assertRejects(() => fake.lookupByStudent({ email: FAKE_KHOURY_OUTAGE_EMAIL }), UpstreamError);
});

Deno.test("factory fails closed", () => {
  const saved = Object.fromEntries(
    [
      "KHOURY_CARD_PROVIDER",
      "KHOURY_CARD_API_URL",
      "SIS_API_URL",
      "KHOURY_CARD_AUTH_TOKEN",
      "SIS_AUTH_TOKEN",
      "E2E_ENABLE",
      "END_TO_END_SECRET"
    ].map((k) => [k, Deno.env.get(k)])
  );
  try {
    for (const k of Object.keys(saved)) Deno.env.delete(k);
    let thrown: unknown;
    try {
      getKhouryCardProvider();
    } catch (e) {
      thrown = e;
    }
    assertInstanceOf(thrown, Error);
    Deno.env.set("KHOURY_CARD_PROVIDER", "bogus");
    assertEquals(
      (() => {
        try {
          getKhouryCardProvider();
          return "no";
        } catch {
          return "threw";
        }
      })(),
      "threw"
    );
    Deno.env.set("KHOURY_CARD_PROVIDER", "http");
    assertEquals(
      (() => {
        try {
          getKhouryCardProvider();
          return "no";
        } catch {
          return "threw";
        }
      })(),
      "threw"
    );
    Deno.env.set("SIS_API_URL", "https://sis.example.edu");
    Deno.env.set("SIS_AUTH_TOKEN", "t");
    assertInstanceOf(getKhouryCardProvider(), HttpKhouryCardProvider);
    Deno.env.set("KHOURY_CARD_PROVIDER", "FAKE");
    assertInstanceOf(getKhouryCardProvider(), FakeKhouryCardProvider);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

Deno.test("card fingerprint is short, stable, keyed, and never contains the serial", async () => {
  const saved = Deno.env.get("EDGE_FUNCTION_SECRET");
  try {
    Deno.env.set("EDGE_FUNCTION_SECRET", "secret-a");
    const a1 = await cardFingerprint(SERIAL);
    const a2 = await cardFingerprint(` ${SERIAL} `);
    assert(a1 && CARD_FINGERPRINT_PATTERN.test(a1), String(a1));
    assertEquals(a1, a2);
    assert(!a1.includes("0014829301"));
    assert(a1 !== (await cardFingerprint("0014829302")));
    Deno.env.set("EDGE_FUNCTION_SECRET", "secret-b");
    assert(a1 !== (await cardFingerprint(SERIAL)), "keyed by EDGE_FUNCTION_SECRET");
    // Fits the proctor_check_in_events.card_fingerprint CHECK.
    assert(/^[A-Za-z0-9_-]{1,64}$/.test(a1));
    assertEquals(await cardFingerprint("  "), null);
    assertEquals(await cardFingerprint(null), null);
  } finally {
    if (saved === undefined) Deno.env.delete("EDGE_FUNCTION_SECRET");
    else Deno.env.set("EDGE_FUNCTION_SECRET", saved);
  }
});

// --- redirects and base URLs ---------------------------------------------------------------------

for (const status of [301, 302, 303, 307, 308]) {
  Deno.test(`a ${status} redirect is refused at once: no second request, no retry`, async () => {
    const { provider: p, calls } = provider([
      new Response(null, { status, headers: { Location: "https://attacker.example/steal" } }),
      json(200, STUDENT_BODY)
    ]);
    const e = await assertRejects(() => p.lookupByCardSerial(SERIAL), UpstreamError);
    assertEquals(e.kind, "bad_response");
    assertEquals(e.httpStatus, status);
    assertEquals(calls.length, 1);
    assertEquals(calls[0].init.redirect, "manual");
    assert(!e.message.includes(SERIAL) && !e.message.includes("attacker"));
  });
}

Deno.test("student lookup also refuses a redirect without following it", async () => {
  const { provider: p, calls } = provider([new Response(null, { status: 307, headers: { Location: "/elsewhere" } })]);
  await assertRejects(() => p.lookupByStudent({ nuid: "1234567" }), UpstreamError);
  assertEquals(calls.length, 1);
});

Deno.test("invalid Khoury base URLs fail closed before any request", () => {
  const calls: string[] = [];
  const fetchFn = (input: string | URL | Request) => {
    calls.push(String(input));
    return Promise.resolve(json(200, STUDENT_BODY));
  };
  for (const baseUrl of [
    "http://sis.example.edu/api",
    "ftp://sis.example.edu",
    "https://user:pass@sis.example.edu/api",
    "https://user@sis.example.edu/api",
    "https://sis.example.edu/api?x=1",
    "https://sis.example.edu/api#frag",
    "not a url",
    "",
    "http://localhost:9999"
  ]) {
    let thrown: unknown;
    try {
      new HttpKhouryCardProvider({ baseUrl, token: TOKEN, fetchFn, allowLoopbackHttp: false });
    } catch (e) {
      thrown = e;
    }
    assertInstanceOf(thrown, UpstreamError, baseUrl);
    assertEquals((thrown as UpstreamError).kind, "config");
    assert(!(thrown as UpstreamError).message.includes("pass"));
  }
  assertEquals(calls.length, 0);
});

Deno.test("loopback http is allowed only when E2E allows it", () => {
  new HttpKhouryCardProvider({ baseUrl: "http://127.0.0.1:9999/", token: TOKEN, allowLoopbackHttp: true });
  new HttpKhouryCardProvider({ baseUrl: "http://localhost:9999", token: TOKEN, allowLoopbackHttp: true });
  let threw = false;
  try {
    new HttpKhouryCardProvider({ baseUrl: "http://sis.example.edu", token: TOKEN, allowLoopbackHttp: true });
  } catch {
    threw = true;
  }
  assert(threw, "a non-loopback http host is refused even in E2E");
});

// --- provider selection --------------------------------------------------------------------------

const SELECTION_VARS = [
  "KHOURY_CARD_PROVIDER",
  "PRAIRIETEST_PROVIDER",
  "E2E_ENABLE",
  "END_TO_END_SECRET",
  "SUPABASE_URL",
  "SUPABASE_PUBLIC_URL"
];

/** A local / CI E2E stack: the only environment where an unset provider becomes the fake. */
const LOCAL_E2E = { E2E_ENABLE: "true", END_TO_END_SECRET: "not-a-secret", SUPABASE_URL: "http://127.0.0.1:54321" };

function withEnv(values: Record<string, string | undefined>, f: () => void) {
  const saved = Object.fromEntries(SELECTION_VARS.map((k) => [k, Deno.env.get(k)]));
  try {
    for (const k of SELECTION_VARS) Deno.env.delete(k);
    for (const [k, v] of Object.entries(values)) if (v !== undefined) Deno.env.set(k, v);
    f();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

function throws(f: () => unknown): boolean {
  try {
    f();
    return false;
  } catch {
    return true;
  }
}

Deno.test("unset provider fails closed outside E2E", () => {
  for (const env of [
    {},
    { E2E_ENABLE: "false", END_TO_END_SECRET: "s" },
    { E2E_ENABLE: "TRUE", END_TO_END_SECRET: "s" },
    { E2E_ENABLE: "true" },
    { E2E_ENABLE: "true", END_TO_END_SECRET: "" },
    { END_TO_END_SECRET: "s" },
    // E2E flags without a local SUPABASE_URL.
    { E2E_ENABLE: "true", END_TO_END_SECRET: "s" },
    { ...LOCAL_E2E, SUPABASE_URL: "https://api.pawtograder.net" },
    { ...LOCAL_E2E, SUPABASE_URL: "https://127.0.0.1:54321" }
  ]) {
    withEnv(env, () => {
      assert(
        throws(() => resolveCbtfProviderKind("KHOURY_CARD_PROVIDER")),
        JSON.stringify(env)
      );
      assert(
        throws(() => getKhouryCardProvider()),
        JSON.stringify(env)
      );
    });
  }
});

Deno.test("unset provider resolves to fake on a local E2E stack", () => {
  for (const SUPABASE_URL of [
    "http://127.0.0.1:54321",
    "http://localhost:54321",
    // The Supabase CLI's edge runtime (`supabase functions serve`).
    "http://kong:8000"
  ]) {
    withEnv({ ...LOCAL_E2E, SUPABASE_URL }, () => {
      assert(isLocalE2EStack(), SUPABASE_URL);
      assertEquals(resolveCbtfProviderKind("KHOURY_CARD_PROVIDER"), "fake");
      assertInstanceOf(getKhouryCardProvider(), FakeKhouryCardProvider);
    });
  }
});

Deno.test("staging and preview env shapes fail closed even with E2E_ENABLE=true", () => {
  for (const env of [
    // values-staging.yaml / values-preview.yaml: in-cluster Kong and a public API URL.
    {
      E2E_ENABLE: "true",
      END_TO_END_SECRET: "s",
      SUPABASE_URL: "http://pawtograder-kong:8000",
      SUPABASE_PUBLIC_URL: "https://api.staging.pawtograder.net"
    },
    { E2E_ENABLE: "true", END_TO_END_SECRET: "s", SUPABASE_URL: "http://pawtograder-kong:8000" },
    // Even a loopback SUPABASE_URL does not qualify once SUPABASE_PUBLIC_URL is set.
    { ...LOCAL_E2E, SUPABASE_PUBLIC_URL: "https://api.staging.pawtograder.net" }
  ]) {
    withEnv(env, () => {
      assert(!isLocalE2EStack(), JSON.stringify(env));
      assert(
        throws(() => resolveCbtfProviderKind("KHOURY_CARD_PROVIDER")),
        JSON.stringify(env)
      );
      assert(
        throws(() => resolveCbtfProviderKind("PRAIRIETEST_PROVIDER")),
        JSON.stringify(env)
      );
      assert(
        throws(() => getKhouryCardProvider()),
        JSON.stringify(env)
      );
    });
  }
});

Deno.test("an explicit provider is honored strictly, and an unknown one throws, even in E2E", () => {
  withEnv({ ...LOCAL_E2E, KHOURY_CARD_PROVIDER: "bogus" }, () => {
    assert(throws(() => getKhouryCardProvider()));
  });
  withEnv({ KHOURY_CARD_PROVIDER: "fake" }, () => {
    assertInstanceOf(getKhouryCardProvider(), FakeKhouryCardProvider);
  });
  withEnv({ ...LOCAL_E2E, KHOURY_CARD_PROVIDER: "http" }, () => {
    // "http" is never downgraded to the fake: without a URL and token it throws.
    assertEquals(resolveCbtfProviderKind("KHOURY_CARD_PROVIDER"), "http");
  });
});

// --- response size caps --------------------------------------------------------------------------

/** A body streamed in chunks with no Content-Length; counts how many chunks were pulled. */
function chunkedResponse(status: number, totalBytes: number, chunkBytes = 64 * 1024) {
  let sent = 0;
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const n = Math.min(chunkBytes, totalBytes - sent);
      controller.enqueue(new Uint8Array(n).fill(0x20));
      sent += n;
    },
    cancel() {
      cancelled = true;
    }
  });
  const response = new Response(body, { status, headers: { "Content-Type": "application/json" } });
  return { response, stats: () => ({ sent, pulls, cancelled }) };
}

function oneShotProvider(response: Response) {
  const calls: Call[] = [];
  const p = new HttpKhouryCardProvider({
    baseUrl: "https://sis.example.edu/api/",
    token: TOKEN,
    retryDelayMs: 0,
    fetchFn: (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return Promise.resolve(response);
    }
  });
  return { provider: p, calls };
}

Deno.test("a 2xx body over the 1 MiB cap with Content-Length is refused before reading", async () => {
  const response = new Response("{}", {
    status: 200,
    headers: { "Content-Type": "application/json", "Content-Length": String(KHOURY_MAX_RESPONSE_BYTES + 1) }
  });
  const { provider: p, calls } = oneShotProvider(response);
  const e = await assertRejects(() => p.lookupByCardSerial(SERIAL), UpstreamError);
  assertEquals(e.kind, "bad_response");
  assertEquals(calls.length, 1, "an oversized body is not retried");
  assert(!e.message.includes(SERIAL));
});

Deno.test("a chunked 2xx body over the 1 MiB cap is cancelled as soon as it passes the cap", async () => {
  const total = 8 * 1024 * 1024;
  const { response, stats } = chunkedResponse(200, total);
  const { provider: p, calls } = oneShotProvider(response);
  const e = await assertRejects(() => p.lookupByCardSerial(SERIAL), UpstreamError);
  assertEquals(e.kind, "bad_response");
  assertEquals(calls.length, 1);
  const s = stats();
  assert(s.cancelled, "the stream is cancelled");
  assert(s.sent < total / 2, `stopped early (sent ${s.sent} of ${total})`);
});

Deno.test("a 2xx body just under the cap is read", async () => {
  const body = JSON.stringify(STUDENT_BODY);
  const padded = body + " ".repeat(KHOURY_MAX_RESPONSE_BYTES - body.length);
  const { provider: p } = oneShotProvider(new Response(padded, { status: 200 }));
  const r = await p.lookupByCardSerial(SERIAL);
  assert(r.ok);
});

Deno.test("an error body over 16 KiB is refused, with or without Content-Length", async () => {
  const withLength = new Response("x", {
    status: 404,
    headers: { "Content-Length": String(MAX_ERROR_BODY_BYTES + 1) }
  });
  const a = oneShotProvider(withLength);
  assertEquals((await assertRejects(() => a.provider.lookupByCardSerial(SERIAL), UpstreamError)).kind, "bad_response");
  const { response, stats } = chunkedResponse(404, 1024 * 1024, 4 * 1024);
  const b = oneShotProvider(response);
  assertEquals((await assertRejects(() => b.provider.lookupByCardSerial(SERIAL), UpstreamError)).kind, "bad_response");
  assert(stats().cancelled);
  assert(stats().sent <= MAX_ERROR_BODY_BYTES + 2 * 4 * 1024, "at most a chunk of read-ahead past the cap");
  // A small error body is still an answer.
  const c = oneShotProvider(json(404, { detail: "not found" }));
  assertEquals(await c.provider.lookupByCardSerial(SERIAL), { ok: false, code: "card_not_found" });
});
