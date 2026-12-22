/**
 * Run from supabase/functions:  deno test --no-check --allow-env prairietest-card-lookup/
 */
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@^1";
import { UpstreamError } from "../_shared/cbtf/http.ts";
import {
  FAKE_PHOTO_PNG_BASE64,
  FakeKhouryCardProvider,
  type KhouryCardProvider
} from "../_shared/cbtf/khouryCardProvider.ts";
import {
  bearerToken,
  type CardLookupDeps,
  handleCardLookup,
  type LookupEventRow,
  requestIp,
  sha256Hex,
  type TokenCheck
} from "./handler.ts";

const TOKEN = "ptc_" + "0123456789abcdef".repeat(2) + "01234567";
const CARD = "CARD-ACTIVE-001";
const HID = {
  version: 1,
  min_length: 6,
  max_length: 64,
  max_inter_key_ms: 50,
  terminator: "Enter",
  strip_prefix: ";",
  strip_suffix: "?",
  debounce_ms: 3000
};

type Harness = {
  deps: CardLookupDeps;
  events: LookupEventRow[];
  reports: Array<{ event: string; tags: Record<string, string> }>;
  authCalls: Array<{ hash: string; ip: string | null }>;
  khouryCalls: string[];
  rateCalls: string[];
};

function harness(
  opts: {
    check?: Partial<TokenCheck> | null;
    authThrows?: boolean;
    withinLimit?: boolean;
    rateThrows?: boolean;
    insertOk?: boolean;
    khoury?: KhouryCardProvider | "throws";
  } = {}
): Harness {
  const h: Harness = {
    deps: undefined as unknown as CardLookupDeps,
    events: [],
    reports: [],
    authCalls: [],
    khouryCalls: [],
    rateCalls: []
  };
  const fake = opts.khoury ?? new FakeKhouryCardProvider();
  h.deps = {
    authenticate(hash, ip) {
      h.authCalls.push({ hash, ip });
      if (opts.authThrows) return Promise.reject(new Error("db down"));
      if (opts.check === null) return Promise.resolve(null);
      return Promise.resolve({
        token_id: "11111111-1111-4111-8111-111111111111",
        testing_center_id: 42,
        ip_allowed: true,
        center_enabled: true,
        hid_config: HID,
        allow_photo: false,
        ...opts.check
      });
    },
    consumeRateLimit(tokenId) {
      h.rateCalls.push(tokenId);
      if (opts.rateThrows) return Promise.reject(new Error("rpc failed"));
      return Promise.resolve(opts.withinLimit ?? true);
    },
    insertEvent(row) {
      h.events.push(row);
      return Promise.resolve(opts.insertOk ?? true);
    },
    khoury() {
      if (fake === "throws") throw new Error("KHOURY_CARD_PROVIDER is not set");
      return {
        lookupByCardSerial(serial: string) {
          h.khouryCalls.push(serial);
          return fake.lookupByCardSerial(serial);
        },
        lookupByStudent: (q) => fake.lookupByStudent(q)
      };
    },
    cardFingerprint: (serial) => Promise.resolve(`fp_${serial.length.toString(16).padStart(12, "0")}`),
    rateLimitPerMinute: 120,
    report(event, tags = {}) {
      h.reports.push({ event, tags });
    }
  };
  return h;
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/functions/v1/prairietest-card-lookup", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

async function call(h: Harness, req: Request) {
  const res = await handleCardLookup(req, h.deps);
  return { res, body: await res.json() };
}

/** Nothing the handler stored or reported may contain the card data. */
function assertNoCardData(h: Harness, card: string) {
  const everything = JSON.stringify({ events: h.events, reports: h.reports });
  assertFalse(everything.includes(card), "card data leaked into an audit row or a Sentry report");
}

/** Nothing the handler stored or reported may contain photo bytes (or a recognizable piece of them). */
function assertNoPhotoBytes(h: Harness, base64: string) {
  const everything = JSON.stringify({ events: h.events, reports: h.reports });
  assertFalse(everything.includes(base64.slice(0, 24)), "photo bytes leaked into an audit row or a Sentry report");
}

Deno.test("returns uid, uin and name for a known card, and audits it without the card data", async () => {
  const h = harness();
  const { res, body } = await call(
    h,
    post({ card_data: `;${CARD}?\r\n` }, { "X-Forwarded-For": "203.0.113.9, 10.0.0.1" })
  );
  assertEquals(res.status, 200);
  assertEquals(body, { uid: "husky.j@northeastern.edu", uin: "001234567", name: "Janie Husky" });
  assertEquals(res.headers.get("Cache-Control"), "no-store, no-cache, must-revalidate, private");
  assertEquals(h.khouryCalls, [CARD]);
  assertEquals(h.authCalls, [{ hash: await sha256Hex(TOKEN), ip: "203.0.113.9" }]);
  assertEquals(h.events.length, 1);
  assertEquals(h.events[0], {
    testing_center_id: 42,
    token_id: "11111111-1111-4111-8111-111111111111",
    outcome: "success",
    outcome_code: "found",
    card_fingerprint: "fp_00000000000f",
    student_sis_user_id: 1234567,
    student_uid: "husky.j@northeastern.edu",
    request_ip: "203.0.113.9",
    photo_returned: false
  });
  assertFalse(JSON.stringify(body).includes("photo"));
  assertNoCardData(h, CARD);
});

Deno.test("rejects other methods with 405", async () => {
  const h = harness();
  const { res, body } = await call(h, new Request("http://localhost/x", { method: "GET" }));
  assertEquals(res.status, 405);
  assertEquals(res.headers.get("Allow"), "POST");
  assertEquals(body.error, "method_not_allowed");
  assertEquals(h.authCalls.length, 0);
});

Deno.test("a missing or malformed token is 401 without a database call", async () => {
  for (const auth of [undefined, "Bearer nope", `Token ${TOKEN}`, `Bearer ${TOKEN.toUpperCase()}`]) {
    const h = harness();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (auth) headers.Authorization = auth;
    const req = new Request("http://localhost/x", {
      method: "POST",
      headers,
      body: JSON.stringify({ card_data: CARD })
    });
    const { res, body } = await call(h, req);
    assertEquals(res.status, 401);
    assertEquals(body.error, "unauthorized");
    assertEquals(h.authCalls.length, 0);
  }
});

Deno.test("unknown or revoked token, disallowed address and disabled center all answer the same 401", async () => {
  const unknown = harness({ check: null });
  const ipRefused = harness({ check: { ip_allowed: false } });
  const disabled = harness({ check: { center_enabled: false } });
  const bodies = [];
  for (const h of [unknown, ipRefused, disabled]) {
    const { res, body } = await call(h, post({ card_data: CARD }));
    assertEquals(res.status, 401);
    bodies.push(body);
    assertEquals(h.khouryCalls.length, 0);
    assertEquals(h.rateCalls.length, 0);
  }
  assertEquals(bodies[0], bodies[1]);
  assertEquals(bodies[0], bodies[2]);
  // Unknown tokens leave no row (there is no token to attach it to); the others are audited.
  assertEquals(unknown.events.length, 0);
  assertEquals(
    ipRefused.events.map((e) => e.outcome_code),
    ["ip_not_allowed"]
  );
  assertEquals(
    disabled.events.map((e) => e.outcome_code),
    ["center_disabled"]
  );
});

Deno.test("fails closed with 503 when the token check or the rate limit cannot run", async () => {
  const a = harness({ authThrows: true });
  const ra = await call(a, post({ card_data: CARD }));
  assertEquals(ra.res.status, 503);
  assertEquals(ra.body.error, "service_unavailable");

  const r = harness({ rateThrows: true });
  const rr = await call(r, post({ card_data: CARD }));
  assertEquals(rr.res.status, 503);
  assertEquals(r.khouryCalls.length, 0);
});

Deno.test("over the per-token limit is 429 with Retry-After, audited, and Khoury is not called", async () => {
  const h = harness({ withinLimit: false });
  const { res, body } = await call(h, post({ card_data: CARD }));
  assertEquals(res.status, 429);
  assertEquals(res.headers.get("Retry-After"), "60");
  assertEquals(body.error, "rate_limited");
  assertEquals(h.rateCalls, ["11111111-1111-4111-8111-111111111111"]);
  assertEquals(h.khouryCalls.length, 0);
  assertEquals(
    h.events.map((e) => e.outcome_code),
    ["rate_limited"]
  );
});

Deno.test("bad bodies are 400 bad_request and audited", async () => {
  for (const body of [
    "not json",
    "[]",
    { card: CARD },
    { card_data: 12345678 },
    { card_data: "" },
    { card_data: "9".repeat(257) }
  ]) {
    const h = harness();
    const r = await call(h, post(body));
    assertEquals(r.res.status, 400, JSON.stringify(body));
    assertEquals(r.body.error, "bad_request");
    assertEquals(
      h.events.map((e) => e.outcome_code),
      ["bad_request"]
    );
    assertEquals(h.khouryCalls.length, 0);
  }
});

Deno.test("card data outside the center's reader settings is 400 and audited as invalid_card_data", async () => {
  const h = harness();
  const r = await call(h, post({ card_data: ";123?" }));
  assertEquals(r.res.status, 400);
  assertEquals(r.body.error, "bad_request");
  assertEquals(
    h.events.map((e) => e.outcome_code),
    ["invalid_card_data"]
  );
  assertEquals(h.events[0].card_fingerprint, null);
});

Deno.test("an unknown card is 404 card_not_found", async () => {
  const h = harness();
  const r = await call(h, post({ card_data: "CARD-UNKNOWN-999" }));
  assertEquals(r.res.status, 404);
  assertEquals(r.body.error, "card_not_found");
  assertEquals(
    h.events.map((e) => [e.outcome, e.outcome_code]),
    [["rejected", "card_not_found"]]
  );
  assertNoCardData(h, "CARD-UNKNOWN-999");
});

Deno.test("a card reported lost is 404 card_not_active", async () => {
  const h = harness();
  const r = await call(h, post({ card_data: "CARD-INACTIVE-007" }));
  assertEquals(r.res.status, 404);
  assertEquals(r.body.error, "card_not_active");
  assertEquals(h.events[0].outcome_code, "card_not_active");
  assertEquals(h.events[0].student_uid, "inactive.i@northeastern.edu");
  assertFalse("uid" in r.body);
});

Deno.test("a Khoury Admin outage is 503 upstream_unavailable", async () => {
  const h = harness();
  const r = await call(h, post({ card_data: "CARD-KHOURYDOWN-010" }));
  assertEquals(r.res.status, 503);
  assertEquals(r.body.error, "upstream_unavailable");
  assertEquals(
    h.events.map((e) => [e.outcome, e.outcome_code]),
    [["error", "upstream_error"]]
  );

  const timeout: KhouryCardProvider = {
    lookupByCardSerial: () => Promise.reject(new UpstreamError("khoury_admin", "timeout")),
    lookupByStudent: () => Promise.reject(new Error("unused"))
  };
  const t = harness({ khoury: timeout });
  const rt = await call(t, post({ card_data: CARD }));
  assertEquals(rt.res.status, 503);
  assertEquals(t.events[0].outcome_code, "upstream_timeout");
});

Deno.test("an unconfigured Khoury provider is 503", async () => {
  const h = harness({ khoury: "throws" });
  const r = await call(h, post({ card_data: CARD }));
  assertEquals(r.res.status, 503);
  assertEquals(r.body.error, "upstream_unavailable");
  assertEquals(h.events[0].outcome_code, "upstream_not_configured");
});

Deno.test("no student details are released when the audit row cannot be written", async () => {
  const h = harness({ insertOk: false });
  const r = await call(h, post({ card_data: CARD }));
  assertEquals(r.res.status, 503);
  assertEquals(r.body.error, "service_unavailable");
  assertFalse(JSON.stringify(r.body).includes("husky"));
  assert(h.reports.some((x) => x.event === "audit_insert_failed"));
});

Deno.test("requestIp and bearerToken parse their headers defensively", () => {
  const req = (h: Record<string, string>) => new Request("http://localhost/x", { headers: h });
  assertEquals(requestIp(req({ "X-Forwarded-For": "2001:db8::1, 10.0.0.2" })), "2001:db8::1");
  assertEquals(requestIp(req({ "X-Forwarded-For": "not an ip" })), null);
  assertEquals(requestIp(req({})), null);
  assertEquals(bearerToken(req({ Authorization: `bearer ${TOKEN}` })), TOKEN);
  assertEquals(bearerToken(req({ Authorization: `Bearer ${TOKEN}x` })), null);
});

Deno.test("sha256Hex matches the database's encode(sha256(convert_to(token, 'UTF8')), 'hex')", async () => {
  assertEquals(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

// --- include_photo -------------------------------------------------------------------------------

Deno.test("include_photo: true with a photo-enabled token returns the photo and audits photo_returned", async () => {
  const h = harness({ check: { allow_photo: true } });
  const { res, body } = await call(h, post({ card_data: CARD, include_photo: true }));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("Cache-Control"), "no-store, no-cache, must-revalidate, private");
  assertEquals(body, {
    uid: "husky.j@northeastern.edu",
    uin: "001234567",
    name: "Janie Husky",
    photo: { mime_type: "image/png", base64: FAKE_PHOTO_PNG_BASE64 }
  });
  assertFalse(body.photo.base64.startsWith("data:"));
  assertEquals(
    h.events.map((e) => [e.outcome_code, e.photo_returned]),
    [["found", true]]
  );
  assertNoPhotoBytes(h, FAKE_PHOTO_PNG_BASE64);
  assertNoCardData(h, CARD);
});

Deno.test("include_photo false or absent keeps the response without a photo key", async () => {
  for (const extra of [{}, { include_photo: false }]) {
    const h = harness({ check: { allow_photo: true } });
    const { res, body } = await call(h, post({ card_data: CARD, ...extra }));
    assertEquals(res.status, 200);
    assertEquals(body, { uid: "husky.j@northeastern.edu", uin: "001234567", name: "Janie Husky" });
    assertFalse("photo" in body);
    assertEquals(h.events[0].photo_returned, false);
  }
  // include_photo: false needs no photo permission.
  const h = harness();
  const { res } = await call(h, post({ card_data: CARD, include_photo: false }));
  assertEquals(res.status, 200);
});

Deno.test("include_photo that is not a boolean is 400 bad_request and audited", async () => {
  for (const include_photo of ["true", 1, null, {}, []]) {
    const h = harness({ check: { allow_photo: true } });
    const r = await call(h, post({ card_data: CARD, include_photo }));
    assertEquals(r.res.status, 400, JSON.stringify(include_photo));
    assertEquals(r.body.error, "bad_request");
    assertEquals(
      h.events.map((e) => e.outcome_code),
      ["bad_request"]
    );
    assertEquals(h.khouryCalls.length, 0);
  }
});

Deno.test("include_photo: true without allow_photo is 403, audited, and no lookup is made", async () => {
  const h = harness();
  const { res, body } = await call(h, post({ card_data: CARD, include_photo: true }));
  assertEquals(res.status, 403);
  assertEquals(res.headers.get("Cache-Control"), "no-store, no-cache, must-revalidate, private");
  assertEquals(body.error, "photo_not_permitted");
  assertEquals(typeof body.message, "string");
  assertFalse("uid" in body);
  assertEquals(h.khouryCalls.length, 0);
  assertEquals(
    h.events.map((e) => [e.outcome, e.outcome_code, e.photo_returned, e.card_fingerprint]),
    [["rejected", "photo_not_permitted", false, null]]
  );
  assertNoCardData(h, CARD);
});

Deno.test("include_photo: true for a student without a photo returns photo: null", async () => {
  const h = harness({ check: { allow_photo: true } });
  const { res, body } = await call(h, post({ card_data: "CARD-NOPHOTO-008", include_photo: true }));
  assertEquals(res.status, 200);
  assertEquals(body.uid, "nophoto.n@northeastern.edu");
  assert("photo" in body);
  assertEquals(body.photo, null);
  assertEquals(h.events[0].photo_returned, false);
});

Deno.test("no photo is released on a miss, an inactive card, or when the audit row cannot be written", async () => {
  const miss = harness({ check: { allow_photo: true } });
  const rm = await call(miss, post({ card_data: "CARD-UNKNOWN-999", include_photo: true }));
  assertEquals(rm.res.status, 404);
  assertFalse("photo" in rm.body);

  const lost = harness({ check: { allow_photo: true } });
  const rl = await call(lost, post({ card_data: "CARD-INACTIVE-007", include_photo: true }));
  assertEquals(rl.res.status, 404);
  assertFalse("photo" in rl.body);
  assertEquals(lost.events[0].photo_returned, false);

  const noAudit = harness({ check: { allow_photo: true }, insertOk: false });
  const ra = await call(noAudit, post({ card_data: CARD, include_photo: true }));
  assertEquals(ra.res.status, 503);
  assertFalse(JSON.stringify(ra.body).includes(FAKE_PHOTO_PNG_BASE64.slice(0, 24)));
  assertNoPhotoBytes(noAudit, FAKE_PHOTO_PNG_BASE64);
});
