/**
 * Run from supabase/functions:  deno test --no-check --allow-env _shared/cbtf/verificationToken.test.ts
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import {
  mintVerificationToken,
  type VerificationClaims,
  type VerificationExpectation,
  VerificationTokenConfigError,
  VERIFICATION_TOKEN_TTL_SECONDS,
  verifyVerificationToken
} from "./verificationToken.ts";

const SECRET = "test-edge-function-secret";
const NOW = new Date("2026-12-17T14:50:00Z");

const CLAIMS: Omit<VerificationClaims, "v" | "exp"> = {
  testing_center_id: 7,
  actor_user_id: "11111111-1111-4111-8111-111111111111",
  prairietest_reservation_id: "res_991823",
  prairietest_session_id: "sess_50219",
  prairietest_exam_uuid: "exam-uuid",
  location_id: "loc_wvh_102",
  method: "card_tap",
  card_fingerprint: "fp_0123456789ab",
  manual_verification_reason: null,
  student_sis_user_id: 1234567,
  student_uid: "husky.j@northeastern.edu",
  student_display_name: "Janie Husky",
  course_short_name: "CS 3100",
  exam_name: "Exam 2",
  location_name: "WVH 102",
  is_paper_exam: false
};

const EXPECT: VerificationExpectation = {
  testing_center_id: 7,
  actor_user_id: CLAIMS.actor_user_id,
  prairietest_reservation_id: "res_991823",
  method: "card_tap",
  location_id: "loc_wvh_102",
  manual_verification_reason: null
};

const mint = (overrides: Partial<typeof CLAIMS> = {}, now = NOW) =>
  mintVerificationToken({ ...CLAIMS, ...overrides }, { now, secret: SECRET });
const verify = (token: string, expect: Partial<VerificationExpectation> = {}, now = NOW) =>
  verifyVerificationToken(token, { ...EXPECT, ...expect }, { now, secret: SECRET });

function b64url(s: string) {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

Deno.test("a valid token verifies and returns every claim", async () => {
  const token = await mint();
  const r = await verify(token);
  assert(r.ok);
  assertEquals(r.claims, { v: 1, ...CLAIMS, exp: Math.floor(NOW.getTime() / 1000) + VERIFICATION_TOKEN_TTL_SECONDS });
  assert(!token.includes("husky"), "payload is base64url, not plain text");
});

Deno.test("a token is valid through its 5-minute TTL and expired after it", async () => {
  const token = await mint();
  assert((await verify(token, {}, new Date(NOW.getTime() + 5 * 60_000))).ok);
  assertEquals(await verify(token, {}, new Date(NOW.getTime() + 5 * 60_000 + 1000)), {
    ok: false,
    reason: "expired"
  });
});

Deno.test("a tampered payload fails the signature check", async () => {
  const token = await mint();
  const [payload, sig] = token.split(".");
  const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
  for (const change of [
    { student_display_name: "Someone Else" },
    { student_sis_user_id: 9999999 },
    { prairietest_reservation_id: "res_other" },
    { exp: claims.exp + 3600 },
    { location_id: null }
  ]) {
    const forged = `${b64url(JSON.stringify({ ...claims, ...change }))}.${sig}`;
    assertEquals(await verify(forged), { ok: false, reason: "bad_signature" }, JSON.stringify(change));
  }
  // A flipped signature byte.
  const flipped = `${payload}.${sig.startsWith("A") ? "B" : "A"}${sig.slice(1)}`;
  assertEquals((await verify(flipped)).ok, false);
});

Deno.test("a token signed with another secret is rejected", async () => {
  const token = await mintVerificationToken(CLAIMS, { now: NOW, secret: "other-secret" });
  assertEquals(await verify(token), { ok: false, reason: "bad_signature" });
});

Deno.test("a token for another proctor, center, reservation, method or room is rejected", async () => {
  const token = await mint();
  assertEquals(await verify(token, { actor_user_id: "22222222-2222-4222-8222-222222222222" }), {
    ok: false,
    reason: "wrong_actor"
  });
  assertEquals(await verify(token, { testing_center_id: 8 }), { ok: false, reason: "wrong_center" });
  assertEquals(await verify(token, { prairietest_reservation_id: "res_other" }), {
    ok: false,
    reason: "wrong_reservation"
  });
  assertEquals(await verify(token, { method: "manual_nuid" }), { ok: false, reason: "wrong_method" });
  assertEquals(await verify(token, { location_id: "loc_wvh_108" }), { ok: false, reason: "wrong_location" });
  // A lookup under one room cannot be confirmed under "All Rooms", nor the other way round.
  assertEquals(await verify(token, { location_id: null }), { ok: false, reason: "wrong_location" });
  const allRooms = await mint({ location_id: null });
  assert((await verify(allRooms, { location_id: null })).ok);
  assertEquals(await verify(allRooms, { location_id: "loc_wvh_102" }), { ok: false, reason: "wrong_location" });
});

Deno.test("malformed and missing tokens are rejected, never thrown", async () => {
  for (const t of ["", "abc", "a.b.c", "!!!.???", `${b64url("{}")}.${b64url("x")}`, "x".repeat(5000)]) {
    const r = await verify(t);
    assertEquals(r.ok, false, t.slice(0, 20));
  }
  assertEquals(await verify(undefined as unknown as string), { ok: false, reason: "malformed" });
});

Deno.test("a correctly signed payload with the wrong shape is malformed", async () => {
  // Sign a payload that is missing claims, with the real key, by minting and then re-signing.
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const payload = b64url(JSON.stringify({ v: 1, testing_center_id: 7, exp: 9999999999 }));
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`cbtf-verify-v1.${payload}`))
  );
  const sig = b64url(String.fromCharCode(...mac));
  assertEquals(await verify(`${payload}.${sig}`), { ok: false, reason: "malformed" });
});

Deno.test("without EDGE_FUNCTION_SECRET, minting and verifying fail closed", async () => {
  const saved = Deno.env.get("EDGE_FUNCTION_SECRET");
  const savedCbtf = Deno.env.get("CBTF_TOKEN_HMAC_SECRET");
  try {
    Deno.env.delete("EDGE_FUNCTION_SECRET");
    Deno.env.delete("CBTF_TOKEN_HMAC_SECRET");
    await assertRejects(() => mintVerificationToken(CLAIMS), VerificationTokenConfigError);
    await assertRejects(() => verifyVerificationToken("a.b", EXPECT), VerificationTokenConfigError);
    Deno.env.set("EDGE_FUNCTION_SECRET", SECRET);
    const token = await mintVerificationToken(CLAIMS, { now: NOW });
    assert((await verify(token)).ok, "the env secret and an explicit secret agree");
  } finally {
    if (saved === undefined) Deno.env.delete("EDGE_FUNCTION_SECRET");
    else Deno.env.set("EDGE_FUNCTION_SECRET", saved);
    if (savedCbtf !== undefined) Deno.env.set("CBTF_TOKEN_HMAC_SECRET", savedCbtf);
  }
});

Deno.test("a manual token binds the verification reason", async () => {
  const manual = { method: "manual_nuid" as const, card_fingerprint: null };
  const token = await mint({ ...manual, manual_verification_reason: "gov_photo_id" });
  const r = await verify(token, { method: "manual_nuid", manual_verification_reason: "gov_photo_id" });
  assert(r.ok);
  assertEquals(r.ok && r.claims.manual_verification_reason, "gov_photo_id");
  assertEquals(await verify(token, { method: "manual_nuid", manual_verification_reason: "staff_override" }), {
    ok: false,
    reason: "wrong_verification_reason"
  });
  assertEquals(await verify(token, { method: "manual_nuid", manual_verification_reason: null }), {
    ok: false,
    reason: "wrong_verification_reason"
  });
  // A card-tap token has no reason, so a reason sent with its check-in is refused.
  assertEquals(await verify(await mint(), { manual_verification_reason: "gov_photo_id" }), {
    ok: false,
    reason: "wrong_verification_reason"
  });
  // An unknown reason in a correctly signed payload is malformed.
  const bad = await mint({ ...manual, manual_verification_reason: "trust_me" as never });
  assertEquals(await verify(bad, { method: "manual_nuid" }), { ok: false, reason: "malformed" });
});

Deno.test("CBTF_TOKEN_HMAC_SECRET is preferred over EDGE_FUNCTION_SECRET", async () => {
  const saved = Object.fromEntries(["CBTF_TOKEN_HMAC_SECRET", "EDGE_FUNCTION_SECRET"].map((k) => [k, Deno.env.get(k)]));
  try {
    Deno.env.set("EDGE_FUNCTION_SECRET", "edge-secret");
    Deno.env.set("CBTF_TOKEN_HMAC_SECRET", "cbtf-secret");
    const token = await mintVerificationToken(CLAIMS, { now: NOW });
    assert((await verifyVerificationToken(token, EXPECT, { now: NOW, secret: "cbtf-secret" })).ok);
    assertEquals(await verifyVerificationToken(token, EXPECT, { now: NOW, secret: "edge-secret" }), {
      ok: false,
      reason: "bad_signature"
    });
    // Unset: falls back to EDGE_FUNCTION_SECRET.
    Deno.env.delete("CBTF_TOKEN_HMAC_SECRET");
    const fallback = await mintVerificationToken(CLAIMS, { now: NOW });
    assert((await verifyVerificationToken(fallback, EXPECT, { now: NOW, secret: "edge-secret" })).ok);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
});
