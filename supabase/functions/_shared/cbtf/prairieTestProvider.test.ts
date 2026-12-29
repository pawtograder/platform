/**
 * Run from supabase/functions:  deno test --no-check --allow-env _shared/cbtf/prairieTestProvider.test.ts
 */
import { assert, assertEquals, assertInstanceOf, assertRejects } from "jsr:@std/assert@^1";
import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import {
  DEFAULT_PRAIRIETEST_ALLOWED_HOSTS,
  MAX_ERROR_BODY_BYTES,
  PRAIRIETEST_MAX_RESPONSE_BYTES,
  prairieTestAllowedHosts,
  UpstreamError
} from "./http.ts";
import { FAKE_KHOURY_CARDS } from "./khouryCardProvider.ts";
import { matchReservations } from "./matchReservation.ts";
import {
  type FakeCheckInState,
  FAKE_PRAIRIETEST_FIXTURES,
  FakePrairieTestProvider,
  getPrairieTestProvider,
  HttpPrairieTestProvider,
  type PrairieTestCenter
} from "./prairieTestProvider.ts";

const CENTER: PrairieTestCenter = {
  id: 7,
  prairietest_center_id: "12",
  prairietest_base_url: "https://us.prairietest.com",
  prairietest_token_key: null
};
const WINDOW = { from: "2026-12-17T05:00:00Z", to: "2026-12-18T05:00:00Z" };
const CHECK_IN = {
  reservation_id: "res_991823",
  idempotency_key: "12:res_991823:6f1c1c55-2b0a-4b39-9f63-8e2f9b6f7a10",
  actor_uid: "proctor.a@northeastern.edu",
  actor_name: "Alex Proctor",
  verification_method: "card_tap" as const
};
const UNDO = {
  reservation_id: "res_991823",
  idempotency_key: "12:res_991823:undo:6f1c1c55-2b0a-4b39-9f63-8e2f9b6f7a10",
  actor_uid: "proctor.a@northeastern.edu",
  actor_name: "Alex Proctor",
  reason: "Checked in wrong student"
};

type Call = { url: string; init: RequestInit };

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function http(
  responses: Array<Response | "timeout">,
  secrets: Record<string, string> = { PRAIRIETEST_API_TOKEN: "pt-token" }
) {
  const calls: Call[] = [];
  const fetchFn = (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next === "timeout") return Promise.reject(new DOMException("timed out", "TimeoutError"));
    return Promise.resolve(next.clone());
  };
  const provider = new HttpPrairieTestProvider({ getSecret: (n) => secrets[n], retryDelayMs: 0, fetchFn });
  return { provider, calls };
}

const headers = (c: Call) => c.init.headers as Record<string, string>;

const RICH_RESERVATION = {
  id: "res_991823",
  session_id: "sess_50219",
  location_id: "loc_wvh_102",
  location_name: "WVH 102",
  session_start: "2026-12-17T15:00:00Z",
  session_end: "2026-12-17T15:50:00Z",
  session_status: "scheduled",
  user_uid: "husky.j@northeastern.edu",
  user_uin: "001234567",
  user_name: "Jane Husky",
  course_short_name: "CS 2510",
  exam_uuid: "f76d939a-08a9-455b-b12d-72e48577e112",
  exam_name: "Midterm 2",
  status: "upcoming",
  is_paper_exam: false,
  checked_in_at: null,
  allowed_duration_minutes: 75,
  time_extension_perc: 50,
  seat: null,
  seat_group_name: "Quiet",
  accommodations: [{ abbreviation: "RD", name: "Reduced distraction" }],
  proctor_instructions: "Basic four-function calculator allowed; 2 sheets scratch paper.",
  can_check_in: true,
  can_undo_check_in: false,
  prairietest_session_url: "https://us.prairietest.com/pt/center/12/session/50219"
};

// --- HTTP: lookup -------------------------------------------------------------------------------

Deno.test("lookup sends uin/uid/from/to with Private-Token and parses the contract example", async () => {
  const { provider, calls } = http([json(200, { reservations: [RICH_RESERVATION] })]);
  const r = await provider.lookupReservations(CENTER, { uin: "1234567", uid: "Husky.J@northeastern.edu", ...WINDOW });
  const url = new URL(calls[0].url);
  assertEquals(url.origin + url.pathname, "https://us.prairietest.com/pt/api/v1/centers/12/reservations/lookup");
  assertEquals(url.searchParams.get("uin"), "001234567");
  assertEquals(url.searchParams.get("uid"), "husky.j@northeastern.edu");
  assertEquals(url.searchParams.get("from"), WINDOW.from);
  assertEquals(url.searchParams.get("to"), WINDOW.to);
  assertEquals(headers(calls[0])["Private-Token"], "pt-token");
  assertEquals(r.length, 1);
  assertEquals(r[0].accommodations, [{ abbreviation: "RD", name: "Reduced distraction" }]);
  assertEquals(r[0].time_extension_perc, 50);
  assertEquals(r[0].seat, null);
});

Deno.test("lookup tolerates a minimal reservation and malformed optional fields", async () => {
  const minimal = {
    id: 991823,
    session_start: "2026-12-17T15:00:00Z",
    session_end: "2026-12-17T15:50:00Z",
    status: "upcoming",
    user_uin: 1234567,
    accommodations: "RD",
    time_extension_perc: "50",
    prairietest_session_url: "http://insecure.example",
    is_paper_exam: "yes"
  };
  const [r] = await http([json(200, { reservations: [minimal] })]).provider.lookupReservations(CENTER, {
    uin: "001234567",
    ...WINDOW
  });
  assertEquals(r.id, "991823");
  assertEquals(r.user_uin, "001234567");
  assertEquals(r.user_uid, null);
  assertEquals(
    [r.accommodations, r.time_extension_perc, r.prairietest_session_url, r.is_paper_exam],
    [null, null, null, null]
  );
});

Deno.test("lookup: one malformed reservation fails the whole response", async () => {
  const bad = { ...RICH_RESERVATION, id: "res_2", session_start: "yesterday" };
  const e = await assertRejects(
    () =>
      http([json(200, { reservations: [RICH_RESERVATION, bad] })]).provider.lookupReservations(CENTER, {
        uin: "1",
        ...WINDOW
      }),
    UpstreamError
  );
  assertEquals(e.kind, "bad_response");
  // No identifier in either user field is also malformed.
  const anon = { ...RICH_RESERVATION, user_uid: null, user_uin: null };
  await assertRejects(
    () => http([json(200, { reservations: [anon] })]).provider.lookupReservations(CENTER, { uin: "1", ...WINDOW }),
    UpstreamError
  );
});

Deno.test("lookup: unknown status becomes 'unknown'", async () => {
  const [r] = await http([
    json(200, { reservations: [{ ...RICH_RESERVATION, status: "paused" }] })
  ]).provider.lookupReservations(CENTER, { uin: "001234567", ...WINDOW });
  assertEquals(r.status, "unknown");
});

Deno.test("lookup: 5xx retried once; timeout thrown as timeout; URL never in the error", async () => {
  const a = http([json(500, {}), json(200, { reservations: [] })]);
  assertEquals(await a.provider.lookupReservations(CENTER, { uin: "001234567", ...WINDOW }), []);
  assertEquals(a.calls.length, 2);
  const b = http(["timeout"]);
  const e = await assertRejects(
    () => b.provider.lookupReservations(CENTER, { uin: "001234567", uid: "husky.j@northeastern.edu", ...WINDOW }),
    UpstreamError
  );
  assertEquals(e.kind, "timeout");
  assertEquals(b.calls.length, 2);
  assert(!e.message.includes("001234567") && !e.message.includes("husky.j"));
});

Deno.test("lookup without any identifier makes no request", async () => {
  const { provider, calls } = http([json(200, { reservations: [] })]);
  assertEquals(await provider.lookupReservations(CENTER, { ...WINDOW }), []);
  assertEquals(calls.length, 0);
});

Deno.test("token: per-center key is required when set; default token otherwise", async () => {
  const keyed = { ...CENTER, prairietest_token_key: "WVH" };
  const a = http([json(200, { reservations: [] })], {
    PRAIRIETEST_API_TOKEN: "default",
    PRAIRIETEST_API_TOKEN_WVH: "wvh"
  });
  await a.provider.lookupReservations(keyed, { uin: "1", ...WINDOW });
  assertEquals(headers(a.calls[0])["Private-Token"], "wvh");
  // The center names a key whose secret is missing: do not fall back to the default token.
  const b = http([json(200, { reservations: [] })], { PRAIRIETEST_API_TOKEN: "default" });
  const e = await assertRejects(() => b.provider.lookupReservations(keyed, { uin: "1", ...WINDOW }), UpstreamError);
  assertEquals(e.kind, "config");
  assertEquals(b.calls.length, 0);
});

Deno.test("base URL override wins over the center's base URL", async () => {
  const calls: Call[] = [];
  const p = new HttpPrairieTestProvider({
    baseUrlOverride: "https://pt.test/",
    allowedHosts: new Set(["pt.test"]),
    getSecret: () => "t",
    fetchFn: (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return Promise.resolve(json(200, { reservations: [] }));
    }
  });
  await p.lookupReservations(CENTER, { uin: "1", ...WINDOW });
  assert(calls[0].url.startsWith("https://pt.test/pt/api/v1/centers/12/"));
});

// --- HTTP: check-in -----------------------------------------------------------------------------

Deno.test("rich check-in: Idempotency-Key, actor attribution, seat and warnings", async () => {
  const { provider, calls } = http([
    json(200, {
      reservation: {
        id: "res_991823",
        session_id: "sess_50219",
        status: "checked_in",
        checked_in_at: "2026-12-17T14:52:10Z",
        seat: "B-14",
        is_paper_exam: false,
        can_undo_check_in: true
      },
      already_checked_in: false,
      warnings: ["Bring ID", { code: "accommodation", message: "Reduced distraction room" }, { bogus: true }, 42]
    })
  ]);
  const r = await provider.checkIn(CENTER, CHECK_IN);
  assertEquals(calls[0].url, "https://us.prairietest.com/pt/api/v1/centers/12/reservations/res_991823/check-in");
  assertEquals(calls[0].init.method, "POST");
  assertEquals(headers(calls[0])["Idempotency-Key"], CHECK_IN.idempotency_key);
  assertEquals(headers(calls[0])["Private-Token"], "pt-token");
  assertEquals(JSON.parse(String(calls[0].init.body)), {
    actor_uid: "proctor.a@northeastern.edu",
    actor_name: "Alex Proctor",
    verification_method: "card_tap"
  });
  assert(r.ok);
  assertEquals(r.reservation.seat, "B-14");
  assertEquals(r.reservation.can_undo_check_in, true);
  assertEquals(r.already_checked_in, false);
  assertEquals(r.warnings, [
    { code: null, message: "Bring ID" },
    { code: "accommodation", message: "Reduced distraction room" }
  ]);
});

Deno.test("minimal check-in: status only, or even an empty body", async () => {
  const a = await http([json(200, { reservation: { id: "res_991823", status: "checked_in" } })]).provider.checkIn(
    CENTER,
    CHECK_IN
  );
  assert(a.ok);
  assertEquals(a.reservation.seat, null);
  assertEquals(a.warnings, []);
  const b = await http([json(200, {})]).provider.checkIn(CENTER, CHECK_IN);
  assert(b.ok);
  assertEquals([b.reservation.id, b.reservation.status], ["res_991823", "checked_in"]);
  const c = await http([new Response("", { status: 200 })]).provider.checkIn(CENTER, CHECK_IN);
  assert(c.ok);
});

Deno.test("409 already_checked_in returns the current seat as a rejection", async () => {
  const r = await http([
    json(409, { error_code: "already_checked_in", message: "Already checked in", reservation: { seat: "B-14" } })
  ]).provider.checkIn(CENTER, CHECK_IN);
  assert(!r.ok);
  assertEquals(r.http_status, 409);
  assertEquals(r.error_code, "already_checked_in");
  assertEquals(r.message, "Already checked in");
  assertEquals(r.reservation?.seat, "B-14");
  assertEquals(r.reservation?.status, "checked_in");
  assertEquals(r.reservation?.id, "res_991823");
});

Deno.test("409 exam_already_started and 404 reservation_not_found; not retried", async () => {
  const a = http([json(409, { error_code: "exam_already_started" })]);
  const r = await a.provider.checkIn(CENTER, CHECK_IN);
  assert(!r.ok);
  assertEquals([r.error_code, r.reservation], ["exam_already_started", null]);
  assertEquals(a.calls.length, 1);
  const b = await http([json(404, {})]).provider.checkIn(CENTER, CHECK_IN);
  assert(!b.ok);
  assertEquals(b.error_code, "reservation_not_found");
  // An error_code that is not snake_case is replaced (it is stored in outcome_code).
  const c = await http([json(409, { error_code: "Drop Table!" })]).provider.checkIn(CENTER, CHECK_IN);
  assert(!c.ok);
  assertEquals(c.error_code, "conflict");
});

Deno.test("check-in: timeout retried with the same Idempotency-Key, then thrown", async () => {
  const { provider, calls } = http(["timeout", "timeout"]);
  const e = await assertRejects(() => provider.checkIn(CENTER, CHECK_IN), UpstreamError);
  assertEquals(e.kind, "timeout");
  assertEquals(calls.length, 2);
  assertEquals(headers(calls[1])["Idempotency-Key"], CHECK_IN.idempotency_key);
});

Deno.test("check-in: a timeout then success returns the success", async () => {
  const { provider, calls } = http(["timeout", json(200, { reservation: { seat: "B-14" } })]);
  const r = await provider.checkIn(CENTER, CHECK_IN);
  assert(r.ok);
  assertEquals(r.reservation.seat, "B-14");
  assertEquals(calls.length, 2);
});

Deno.test("check-in: 401/403 are thrown as unauthorized", async () => {
  for (const status of [401, 403]) {
    const e = await assertRejects(
      () => http([json(status, { error_code: "forbidden" })]).provider.checkIn(CENTER, CHECK_IN),
      UpstreamError
    );
    assertEquals(e.kind, "unauthorized");
  }
});

// --- HTTP: undo ---------------------------------------------------------------------------------

Deno.test("undo check-in posts the reason and returns upcoming", async () => {
  const { provider, calls } = http([
    json(200, { reservation: { id: "res_991823", status: "upcoming", seat: null, checked_in_at: null } })
  ]);
  const r = await provider.undoCheckIn(CENTER, UNDO);
  assertEquals(calls[0].url, "https://us.prairietest.com/pt/api/v1/centers/12/reservations/res_991823/undo-check-in");
  assertEquals(headers(calls[0])["Idempotency-Key"], UNDO.idempotency_key);
  assertEquals(JSON.parse(String(calls[0].init.body)), {
    actor_uid: "proctor.a@northeastern.edu",
    actor_name: "Alex Proctor",
    reason: "Checked in wrong student"
  });
  assert(r.ok);
  assertEquals(r.reservation, { id: "res_991823", status: "upcoming", seat: null, checked_in_at: null });
});

Deno.test("undo: 409 exam_already_started is a rejection", async () => {
  const r = await http([json(409, { error_code: "exam_already_started" })]).provider.undoCheckIn(CENTER, UNDO);
  assert(!r.ok);
  assertEquals(r.error_code, "exam_already_started");
});

// --- fake ---------------------------------------------------------------------------------------

/** An in-memory stand-in for proctor_check_in_events. */
function eventLog() {
  const rows: Array<{ center: number; reservation: string; state: NonNullable<FakeCheckInState> }> = [];
  return {
    record(center: number, reservation: string, action: "check_in" | "undo_check_in", seat: string | null) {
      rows.push({ center, reservation, state: { action, assigned_seat: seat, created_at: new Date().toISOString() } });
    },
    source: (center: number, reservation: string): Promise<FakeCheckInState> =>
      Promise.resolve(rows.filter((r) => r.center === center && r.reservation === reservation).at(-1)?.state ?? null)
  };
}

const NOW = new Date("2026-12-17T15:00:00Z");

function fake() {
  const log = eventLog();
  return { log, provider: new FakePrairieTestProvider({ stateSource: log.source, now: () => NOW }) };
}

function lookup(provider: FakePrairieTestProvider, serial: string) {
  const s = FAKE_KHOURY_CARDS[serial];
  return provider.lookupReservations(CENTER, { uin: s.nuid, uid: s.email, ...WINDOW });
}

function classifyFake(reservations: Awaited<ReturnType<typeof lookup>>, serial: string, location_id?: string) {
  const s = FAKE_KHOURY_CARDS[serial];
  return matchReservations(
    reservations,
    { nuid: s.nuid, email: s.email },
    {
      now: NOW,
      check_in_lead_minutes: 30,
      allow_late_check_in: true,
      location_id
    }
  );
}

Deno.test("fake: every fixture student classifies as designed", async () => {
  const { provider } = fake();
  const expectations: Record<string, string> = {
    "CARD-ACTIVE-001": "eligible_now",
    "CARD-PAPER-002": "eligible_now",
    "CARD-WRONGROOM-003": "wrong_location",
    "CARD-EARLY-004": "too_early",
    "CARD-MINIMAL-005": "eligible_now",
    "CARD-MISMATCH-006": "identity_mismatch",
    "CARD-INACTIVE-007": "eligible_now",
    "CARD-NOPHOTO-008": "eligible_now"
  };
  for (const [serial, classification] of Object.entries(expectations)) {
    const m = classifyFake(await lookup(provider, serial), serial, "loc_wvh_102");
    assertEquals(m.candidates.length, 1, serial);
    assertEquals(m.candidates[0].classification, classification, serial);
  }
  const jane = (await lookup(provider, "CARD-ACTIVE-001"))[0];
  assertEquals(jane.accommodations?.[0].abbreviation, "RD");
  assertEquals(jane.time_extension_perc, 50);
  const sam = (await lookup(provider, "CARD-PAPER-002"))[0];
  assertEquals(sam.is_paper_exam, true);
  assert(sam.proctor_instructions);
});

Deno.test("fake: session times are anchored to the provider clock", async () => {
  const log = eventLog();
  const later = new Date("2031-05-01T12:00:00Z");
  const p = new FakePrairieTestProvider({ stateSource: log.source, now: () => later });
  const [r] = await p.lookupReservations(CENTER, { uin: "001234567", ...WINDOW });
  assertEquals(r.session_start, "2031-05-01T12:10:00Z");
});

Deno.test("fake: PT outage student throws on lookup and check-in", async () => {
  const { provider } = fake();
  assertEquals((await assertRejects(() => lookup(provider, "CARD-PTDOWN-009"), UpstreamError)).kind, "server_error");
  await assertRejects(
    () => provider.checkIn(CENTER, { ...CHECK_IN, reservation_id: "fake_res_ptdown_009" }),
    UpstreamError
  );
});

Deno.test("fake: unknown student has no reservations; unknown reservation is 404", async () => {
  const { provider } = fake();
  assertEquals(await provider.lookupReservations(CENTER, { uin: "009999999", ...WINDOW }), []);
  const r = await provider.checkIn(CENTER, { ...CHECK_IN, reservation_id: "nope" });
  assert(!r.ok);
  assertEquals(r.error_code, "reservation_not_found");
});

Deno.test("fake: rich vs minimal check-in replies", async () => {
  const { provider } = fake();
  const rich = await provider.checkIn(CENTER, {
    ...CHECK_IN,
    reservation_id: "fake_res_active_001",
    idempotency_key: "k1"
  });
  assert(rich.ok);
  assertEquals(rich.reservation.seat, "B-14");
  assertEquals(rich.warnings.length, 1);
  const paper = await provider.checkIn(CENTER, {
    ...CHECK_IN,
    reservation_id: "fake_res_paper_002",
    idempotency_key: "k2"
  });
  assert(paper.ok);
  assertEquals(paper.reservation.is_paper_exam, true);
  const minimal = await provider.checkIn(CENTER, {
    ...CHECK_IN,
    reservation_id: "fake_res_minimal_005",
    idempotency_key: "k3"
  });
  assert(minimal.ok);
  assertEquals(minimal.reservation, {
    id: "fake_res_minimal_005",
    status: "checked_in",
    session_id: null,
    checked_in_at: null,
    seat: null,
    is_paper_exam: null,
    can_undo_check_in: null,
    accommodations: null,
    time_extension_perc: null,
    proctor_instructions: null,
    prairietest_session_url: null
  });
  assertEquals(minimal.warnings, []);
});

Deno.test("fake: state comes from the event log (check-in, 409, idempotent retry, undo)", async () => {
  const { provider, log } = fake();
  const id = "fake_res_active_001";
  const first = await provider.checkIn(CENTER, { ...CHECK_IN, reservation_id: id, idempotency_key: "key-a" });
  assert(first.ok);
  // The edge function records the success.
  log.record(CENTER.id, id, "check_in", first.reservation.seat);

  let [r] = await lookup(provider, "CARD-ACTIVE-001");
  assertEquals([r.status, r.seat, r.can_undo_check_in], ["checked_in", "B-14", true]);
  assertEquals(classifyFake([r], "CARD-ACTIVE-001").candidates[0].classification, "already_checked_in");

  // Same key (a retried confirm): 200 with the existing check-in.
  const retry = await provider.checkIn(CENTER, { ...CHECK_IN, reservation_id: id, idempotency_key: "key-a" });
  assert(retry.ok);
  assertEquals([retry.already_checked_in, retry.reservation.seat], [true, "B-14"]);

  // Another desk, another key: 409 with the current seat.
  const other = await provider.checkIn(CENTER, { ...CHECK_IN, reservation_id: id, idempotency_key: "key-b" });
  assert(!other.ok);
  assertEquals([other.error_code, other.reservation?.seat], ["already_checked_in", "B-14"]);

  // Undo, then the state is upcoming again.
  const undo = await provider.undoCheckIn(CENTER, { ...UNDO, reservation_id: id });
  assert(undo.ok);
  assertEquals(undo.reservation.status, "upcoming");
  log.record(CENTER.id, id, "undo_check_in", null);
  [r] = await lookup(provider, "CARD-ACTIVE-001");
  assertEquals([r.status, r.seat], ["upcoming", null]);

  // Undo when not checked in is a 409.
  const again = await provider.undoCheckIn(CENTER, { ...UNDO, reservation_id: id });
  assert(!again.ok);
  assertEquals(again.error_code, "not_checked_in");
});

Deno.test("fake: state is per testing center", async () => {
  const { provider, log } = fake();
  log.record(99, "fake_res_active_001", "check_in", "B-14");
  const [r] = await lookup(provider, "CARD-ACTIVE-001");
  assertEquals(r.status, "upcoming");
});

Deno.test("fake: every reservation fixture belongs to a fake student or the Khoury-outage student", () => {
  const nuids = new Set(Object.values(FAKE_KHOURY_CARDS).map((s) => s.nuid));
  const orphans = FAKE_PRAIRIETEST_FIXTURES.filter((f) => !nuids.has(f.uin)).map((f) => f.id);
  assertEquals(orphans, ["fake_res_khourydown_010"]);
});

Deno.test("factory fails closed", () => {
  const vars = ["PRAIRIETEST_PROVIDER", "E2E_ENABLE", "END_TO_END_SECRET", "SUPABASE_URL", "SUPABASE_PUBLIC_URL"];
  const savedAll = Object.fromEntries(vars.map((k) => [k, Deno.env.get(k)]));
  const client = {} as SupabaseClient<never>;
  try {
    for (const k of vars) Deno.env.delete(k);
    let threw = false;
    try {
      getPrairieTestProvider(client as never);
    } catch {
      threw = true;
    }
    assert(threw);
    Deno.env.set("PRAIRIETEST_PROVIDER", "nope");
    threw = false;
    try {
      getPrairieTestProvider(client as never);
    } catch {
      threw = true;
    }
    assert(threw);
    Deno.env.set("PRAIRIETEST_PROVIDER", "http");
    assertInstanceOf(getPrairieTestProvider(client as never), HttpPrairieTestProvider);
    Deno.env.set("PRAIRIETEST_PROVIDER", "fake");
    assertInstanceOf(getPrairieTestProvider(client as never), FakePrairieTestProvider);

    // Unset: fake only on a local E2E stack (E2E_ENABLE=true, END_TO_END_SECRET set, a local
    // SUPABASE_URL, no SUPABASE_PUBLIC_URL).
    Deno.env.delete("PRAIRIETEST_PROVIDER");
    Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
    Deno.env.set("E2E_ENABLE", "false");
    Deno.env.set("END_TO_END_SECRET", "s");
    threw = false;
    try {
      getPrairieTestProvider(client as never);
    } catch {
      threw = true;
    }
    assert(threw, "E2E_ENABLE=false fails closed");
    Deno.env.set("E2E_ENABLE", "true");
    assertInstanceOf(getPrairieTestProvider(client as never), FakePrairieTestProvider);
    Deno.env.delete("END_TO_END_SECRET");
    threw = false;
    try {
      getPrairieTestProvider(client as never);
    } catch {
      threw = true;
    }
    assert(threw, "E2E_ENABLE without END_TO_END_SECRET fails closed");
    Deno.env.set("END_TO_END_SECRET", "s");
    // A deployed staging or preview stack: in-cluster Kong, and a public API URL.
    Deno.env.set("SUPABASE_URL", "http://pawtograder-kong:8000");
    threw = false;
    try {
      getPrairieTestProvider(client as never);
    } catch {
      threw = true;
    }
    assert(threw, "staging/preview SUPABASE_URL fails closed");
    Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
    Deno.env.set("SUPABASE_PUBLIC_URL", "https://api.staging.pawtograder.net");
    threw = false;
    try {
      getPrairieTestProvider(client as never);
    } catch {
      threw = true;
    }
    assert(threw, "SUPABASE_PUBLIC_URL set fails closed");
    Deno.env.delete("SUPABASE_PUBLIC_URL");
    Deno.env.set("PRAIRIETEST_PROVIDER", "bogus");
    threw = false;
    try {
      getPrairieTestProvider(client as never);
    } catch {
      threw = true;
    }
    assert(threw, "an unknown value throws even in E2E");
  } finally {
    for (const [k, v] of Object.entries(savedAll)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});

// --- redirects and base URLs ---------------------------------------------------------------------

for (const status of [302, 307]) {
  Deno.test(`lookup: a ${status} redirect is refused without a second request`, async () => {
    const { provider, calls } = http([
      new Response(null, { status, headers: { Location: "https://attacker.example/" } }),
      json(200, { reservations: [] })
    ]);
    const e = await assertRejects(() => provider.lookupReservations(CENTER, { uin: "1", ...WINDOW }), UpstreamError);
    assertEquals(e.kind, "bad_response");
    assertEquals(e.httpStatus, status);
    assertEquals(calls.length, 1);
    assertEquals(calls[0].init.redirect, "manual");
  });

  Deno.test(`check-in: a ${status} redirect is refused without a second request`, async () => {
    const { provider, calls } = http([
      new Response(null, { status, headers: { Location: "https://attacker.example/" } }),
      json(200, { reservation: { id: "res_991823", status: "checked_in" } })
    ]);
    const e = await assertRejects(() => provider.checkIn(CENTER, CHECK_IN), UpstreamError);
    assertEquals(e.kind, "bad_response");
    assertEquals(calls.length, 1);
  });
}

const BAD_BASE_URLS = [
  "http://us.prairietest.com",
  "https://user:pass@us.prairietest.com",
  "https://us.prairietest.com?x=1",
  "https://us.prairietest.com#x",
  "javascript:alert(1)",
  "http://localhost:4010"
];

Deno.test("an invalid base URL override fails closed at construction", () => {
  for (const baseUrlOverride of BAD_BASE_URLS) {
    let thrown: unknown;
    try {
      new HttpPrairieTestProvider({ baseUrlOverride, allowLoopbackHttp: false });
    } catch (e) {
      thrown = e;
    }
    assertInstanceOf(thrown, UpstreamError, baseUrlOverride);
    assertEquals((thrown as UpstreamError).kind, "config");
  }
});

Deno.test("an invalid center base URL fails closed before any request", async () => {
  for (const prairietest_base_url of BAD_BASE_URLS) {
    const calls: Call[] = [];
    const provider = new HttpPrairieTestProvider({
      getSecret: () => "pt-token",
      allowLoopbackHttp: false,
      fetchFn: (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return Promise.resolve(json(200, { reservations: [] }));
      }
    });
    const center = { ...CENTER, prairietest_base_url };
    const e = await assertRejects(() => provider.lookupReservations(center, { uin: "1", ...WINDOW }), UpstreamError);
    assertEquals(e.kind, "config");
    await assertRejects(() => provider.checkIn(center, CHECK_IN), UpstreamError);
    assertEquals(calls.length, 0, prairietest_base_url);
  }
});

// --- host allowlist ------------------------------------------------------------------------------

function countingProvider(opts: ConstructorParameters<typeof HttpPrairieTestProvider>[0] = {}) {
  const calls: Call[] = [];
  const provider = new HttpPrairieTestProvider({
    getSecret: () => "pt-token",
    allowLoopbackHttp: false,
    retryDelayMs: 0,
    fetchFn: (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return Promise.resolve(json(200, { reservations: [] }));
    },
    ...opts
  });
  return { provider, calls };
}

Deno.test("allowlist: the default PrairieTest hosts are accepted", async () => {
  assertEquals([...DEFAULT_PRAIRIETEST_ALLOWED_HOSTS].sort(), ["ca.prairietest.com", "us.prairietest.com"]);
  for (const host of DEFAULT_PRAIRIETEST_ALLOWED_HOSTS) {
    const { provider, calls } = countingProvider({ allowedHosts: prairieTestAllowedHosts("") });
    await provider.lookupReservations({ ...CENTER, prairietest_base_url: `https://${host}` }, { uin: "1", ...WINDOW });
    assertEquals(calls.length, 1, host);
    assert(calls[0].url.startsWith(`https://${host}/`));
  }
});

Deno.test("allowlist: an unlisted https host is refused with zero fetch calls", async () => {
  const { provider, calls } = countingProvider({ allowedHosts: prairieTestAllowedHosts("") });
  for (const prairietest_base_url of [
    "https://evil.example.com",
    "https://us.prairietest.com.evil.example.com",
    "https://prairietest.com",
    "https://evil.example.com/us.prairietest.com"
  ]) {
    const center = { ...CENTER, prairietest_base_url };
    const e = await assertRejects(() => provider.lookupReservations(center, { uin: "1", ...WINDOW }), UpstreamError);
    assertEquals(e.kind, "config");
    assert(!e.message.includes("evil"), "the error never echoes the URL");
    await assertRejects(() => provider.checkIn(center, CHECK_IN), UpstreamError);
    await assertRejects(() => provider.undoCheckIn(center, UNDO), UpstreamError);
  }
  assertEquals(calls.length, 0);
});

Deno.test("allowlist: an unlisted base URL override is refused at construction", () => {
  let thrown: unknown;
  try {
    new HttpPrairieTestProvider({
      baseUrlOverride: "https://evil.example.com",
      allowedHosts: prairieTestAllowedHosts("")
    });
  } catch (e) {
    thrown = e;
  }
  assertInstanceOf(thrown, UpstreamError);
  assertEquals((thrown as UpstreamError).kind, "config");
});

Deno.test("allowlist: PRAIRIETEST_ALLOWED_HOSTS extends it (comma-separated, case-insensitive)", async () => {
  const hosts = prairieTestAllowedHosts(" pt.example.edu, PT2.Example.edu ,,");
  assert(hosts.has("pt.example.edu") && hosts.has("pt2.example.edu") && hosts.has("us.prairietest.com"));
  const { provider, calls } = countingProvider({ allowedHosts: hosts });
  await provider.lookupReservations(
    { ...CENTER, prairietest_base_url: "https://PT2.example.edu/" },
    { uin: "1", ...WINDOW }
  );
  assertEquals(calls.length, 1);

  // Read from the environment when the provider is built without an explicit list.
  const saved = Deno.env.get("PRAIRIETEST_ALLOWED_HOSTS");
  try {
    Deno.env.set("PRAIRIETEST_ALLOWED_HOSTS", "pt.example.edu");
    const fromEnv = countingProvider();
    await fromEnv.provider.lookupReservations(
      { ...CENTER, prairietest_base_url: "https://pt.example.edu" },
      { uin: "1", ...WINDOW }
    );
    assertEquals(fromEnv.calls.length, 1);
    await assertRejects(
      () =>
        fromEnv.provider.lookupReservations(
          { ...CENTER, prairietest_base_url: "https://evil.example.com" },
          { uin: "1", ...WINDOW }
        ),
      UpstreamError
    );
    assertEquals(fromEnv.calls.length, 1);
  } finally {
    if (saved === undefined) Deno.env.delete("PRAIRIETEST_ALLOWED_HOSTS");
    else Deno.env.set("PRAIRIETEST_ALLOWED_HOSTS", saved);
  }
});

Deno.test("allowlist: loopback only when E2E allows it", async () => {
  const center = { ...CENTER, prairietest_base_url: "http://127.0.0.1:4010" };
  const off = countingProvider({ allowedHosts: prairieTestAllowedHosts(""), allowLoopbackHttp: false });
  await assertRejects(() => off.provider.lookupReservations(center, { uin: "1", ...WINDOW }), UpstreamError);
  assertEquals(off.calls.length, 0);
  const on = countingProvider({ allowedHosts: prairieTestAllowedHosts(""), allowLoopbackHttp: true });
  await on.provider.lookupReservations(center, { uin: "1", ...WINDOW });
  await on.provider.lookupReservations(
    { ...center, prairietest_base_url: "http://localhost:4010" },
    {
      uin: "1",
      ...WINDOW
    }
  );
  assertEquals(on.calls.length, 2);
});

// --- response size caps --------------------------------------------------------------------------

function streamed(status: number, totalBytes: number, chunkBytes = 16 * 1024) {
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) return controller.close();
      const n = Math.min(chunkBytes, totalBytes - sent);
      controller.enqueue(new Uint8Array(n).fill(0x20));
      sent += n;
    },
    cancel() {
      cancelled = true;
    }
  });
  return { response: new Response(body, { status }), stats: () => ({ sent, cancelled }) };
}

function oneShot(response: Response) {
  const calls: Call[] = [];
  const provider = new HttpPrairieTestProvider({
    getSecret: () => "pt-token",
    retryDelayMs: 0,
    fetchFn: (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return Promise.resolve(response);
    }
  });
  return { provider, calls };
}

Deno.test("size cap: a lookup body over 256 KiB with Content-Length is refused", async () => {
  const { provider, calls } = oneShot(
    new Response("{}", { status: 200, headers: { "Content-Length": String(PRAIRIETEST_MAX_RESPONSE_BYTES + 1) } })
  );
  const e = await assertRejects(() => provider.lookupReservations(CENTER, { uin: "1", ...WINDOW }), UpstreamError);
  assertEquals(e.kind, "bad_response");
  assertEquals(calls.length, 1, "not retried");
});

Deno.test("size cap: a chunked lookup body over 256 KiB is cancelled mid-stream", async () => {
  const total = 4 * 1024 * 1024;
  const { response, stats } = streamed(200, total, 16 * 1024);
  const { provider, calls } = oneShot(response);
  const e = await assertRejects(() => provider.lookupReservations(CENTER, { uin: "1", ...WINDOW }), UpstreamError);
  assertEquals(e.kind, "bad_response");
  assertEquals(calls.length, 1);
  assert(stats().cancelled);
  assert(stats().sent <= PRAIRIETEST_MAX_RESPONSE_BYTES + 2 * 16 * 1024, `sent ${stats().sent}`);
});

Deno.test("size cap: a chunked 409 body over 16 KiB is refused, not read as a rejection", async () => {
  const { response, stats } = streamed(409, 1024 * 1024, 4 * 1024);
  const { provider } = oneShot(response);
  const e = await assertRejects(() => provider.checkIn(CENTER, CHECK_IN), UpstreamError);
  assertEquals(e.kind, "bad_response");
  assert(stats().cancelled);
  assert(stats().sent <= MAX_ERROR_BODY_BYTES + 2 * 4 * 1024, "at most a chunk of read-ahead past the cap");
});
