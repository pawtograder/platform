/**
 * PrairieTest card-lookup API, end to end (docs/cbtf-proctoring/prairietest-card-lookup-api.md).
 *
 * Runs against local Supabase with the live `prairietest-card-lookup` edge function served with
 * KHOURY_CARD_PROVIDER=fake (or unset on a local E2E stack, which selects the fake), and a
 * production Next.js build for the settings-page test. The fake provider's fixture cards
 * (supabase/functions/_shared/cbtf/khouryCardProvider.ts) are what PrairieTest "swipes".
 *
 * The function is called the way PrairieTest calls it: a bearer token, no Supabase apikey or JWT.
 */
import { createClient } from "@supabase/supabase-js";
import { expect, test } from "../global-setup";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  createClass,
  createUsersInClass,
  getAuthTokenForUser,
  loginAsUser,
  supabase,
  type TestingUser
} from "./TestingUtils";

test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const FN_URL = `${process.env.SUPABASE_URL}/functions/v1/prairietest-card-lookup`;

/** A reader that wraps the serial in ; … ? sentinels, as some magstripe readers do. */
const HID_CONFIG = {
  version: 1,
  min_length: 6,
  max_length: 64,
  max_inter_key_ms: 50,
  terminator: "Enter",
  strip_prefix: ";",
  strip_suffix: "?",
  debounce_ms: 3000
} as const;

let centerAdmin: TestingUser;
let centerId: number;

async function lookup(token: string | null, body: unknown, method = "POST") {
  const res = await fetch(FN_URL, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(method === "POST" ? { "Content-Type": "application/json" } : {})
    },
    body: method === "POST" ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, headers: res.headers };
}

/** A Supabase client acting as `user`, for the token RPCs. */
async function clientAs(user: TestingUser) {
  const jwt = await getAuthTokenForUser(user);
  return createClient<Database>(
    process.env.SUPABASE_URL!,
    (process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)!,
    { global: { headers: { Authorization: `Bearer ${jwt}` } }, auth: { persistSession: false } }
  );
}

async function events() {
  const { data, error } = await supabase
    .from("testing_center_api_lookup_events")
    .select("*")
    .eq("testing_center_id", centerId)
    .order("id");
  if (error) throw new Error(error.message);
  return data ?? [];
}

test.beforeAll(async () => {
  const course = await createClass({ name: `PT API E2E ${RUN}` });
  [centerAdmin] = await createUsersInClass([
    { role: "grader", class_id: course.id, name: `PT API Center Admin ${RUN}`, useMagicLink: true }
  ]);
  const { data, error } = await supabase
    .from("testing_centers")
    .insert({
      name: `E2E PT API ${RUN}`,
      slug: `e2e-pt-api-${RUN}`,
      prairietest_center_id: `e2e-pt-api-${RUN}`,
      hid_config: HID_CONFIG
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`Failed to create testing center: ${error?.message}`);
  centerId = data.id;
  const { error: staffError } = await supabase
    .from("testing_center_staff")
    .insert({ testing_center_id: centerId, user_id: centerAdmin.user_id, role: "center_admin" });
  if (staffError) throw new Error(`Failed to add center admin: ${staffError.message}`);
});

test.afterAll(async () => {
  // Audit rows reference the center and token ON DELETE RESTRICT: disable the center instead.
  await supabase.from("testing_center_staff").delete().eq("testing_center_id", centerId);
  await supabase.from("testing_centers").update({ enabled: false }).eq("id", centerId);
});

test("a center admin's token turns a card swipe into uid, uin and name; revoked tokens stop working", async () => {
  const admin = await clientAs(centerAdmin);
  const { data: minted, error } = await admin.rpc("create_testing_center_api_token", {
    p_testing_center_id: centerId,
    p_label: `E2E ${RUN}`
  });
  expect(error).toBeNull();
  const { id: tokenId, token } = minted as { id: string; token: string };
  expect(token).toMatch(/^ptc_[0-9a-f]{40}$/);

  // The center admin can list it, without the hash.
  const { data: listed } = await admin
    .from("testing_center_api_tokens")
    .select("id, token_prefix, revoked_at")
    .eq("testing_center_id", centerId);
  expect(listed).toEqual([{ id: tokenId, token_prefix: token.slice(0, 12), revoked_at: null }]);

  // Card data exactly as a reader typed it, sentinels and terminator included.
  const ok = await lookup(token, { card_data: ";CARD-ACTIVE-001?\r\n" });
  expect(ok.status).toBe(200);
  expect(ok.json).toEqual({ uid: "husky.j@northeastern.edu", uin: "001234567", name: "Janie Husky" });
  expect(ok.headers.get("cache-control")).toContain("no-store");

  const unknown = await lookup(token, { card_data: ";CARD-NOPE-999?" });
  expect(unknown.status).toBe(404);
  expect(unknown.json?.error).toBe("card_not_found");

  const bad = await lookup(token, { nothing: true });
  expect(bad.status).toBe(400);
  expect(bad.json?.error).toBe("bad_request");

  expect((await lookup(token, null, "GET")).status).toBe(405);
  expect((await lookup(null, { card_data: "CARD-ACTIVE-001" })).status).toBe(401);
  expect((await lookup(`ptc_${"0".repeat(40)}`, { card_data: "CARD-ACTIVE-001" })).status).toBe(401);

  // Audited, with a fingerprint and never the card data.
  const rows = await events();
  expect(rows.map((r) => r.outcome_code)).toEqual(["found", "card_not_found", "bad_request"]);
  expect(rows[0].student_uid).toBe("husky.j@northeastern.edu");
  expect(rows[0].student_sis_user_id).toBe(1234567);
  expect(rows[0].card_fingerprint).toMatch(/^fp_[0-9a-f]{12}$/);
  expect(JSON.stringify(rows)).not.toContain("CARD-");

  const { data: used } = await supabase
    .from("testing_center_api_tokens")
    .select("last_used_at")
    .eq("id", tokenId)
    .single();
  expect(used?.last_used_at).not.toBeNull();

  // Revoked: the same 401 as an unknown token.
  const { data: revoked, error: revokeError } = await admin.rpc("revoke_testing_center_api_token", {
    p_token_id: tokenId
  });
  expect(revokeError).toBeNull();
  expect(revoked).toBe(true);
  const after = await lookup(token, { card_data: ";CARD-ACTIVE-001?" });
  expect(after.status).toBe(401);
  expect(after.json?.error).toBe("unauthorized");
});

test("a token limited to other networks is refused with 401", async () => {
  const admin = await clientAs(centerAdmin);
  const { data: minted, error } = await admin.rpc("create_testing_center_api_token", {
    p_testing_center_id: centerId,
    p_label: `E2E CIDR ${RUN}`,
    p_allowed_cidrs: ["192.0.2.0/24"]
  });
  expect(error).toBeNull();
  const { token } = minted as { token: string };
  const res = await lookup(token, { card_data: ";CARD-ACTIVE-001?" });
  expect(res.status).toBe(401);
  const last = (await events()).at(-1);
  expect(last?.outcome_code).toBe("ip_not_allowed");
});

test("only a token minted with p_allow_photo gets the student's photo with include_photo", async () => {
  const admin = await clientAs(centerAdmin);
  const { data: withPhoto, error } = await admin.rpc("create_testing_center_api_token", {
    p_testing_center_id: centerId,
    p_label: `E2E photo ${RUN}`,
    p_allow_photo: true
  });
  expect(error).toBeNull();
  const { id: photoTokenId, token: photoToken } = withPhoto as { id: string; token: string };
  const { data: listed } = await admin
    .from("testing_center_api_tokens")
    .select("allow_photo")
    .eq("id", photoTokenId)
    .single();
  expect(listed?.allow_photo).toBe(true);

  // The fake provider's CARD-ACTIVE-001 has a PNG photo.
  const ok = await lookup(photoToken, { card_data: ";CARD-ACTIVE-001?", include_photo: true });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toContain("no-store");
  expect(ok.json?.uid).toBe("husky.j@northeastern.edu");
  const photo = ok.json?.photo as { mime_type: string; base64: string };
  expect(photo.mime_type).toBe("image/png");
  expect(photo.base64.length).toBeGreaterThan(0);
  expect(photo.base64).toMatch(/^[A-Za-z0-9+/]+=*$/);

  // Without include_photo the response keeps its original shape.
  const plain = await lookup(photoToken, { card_data: ";CARD-ACTIVE-001?" });
  expect(plain.json).toEqual({ uid: "husky.j@northeastern.edu", uin: "001234567", name: "Janie Husky" });

  // A token minted without p_allow_photo is refused before any lookup.
  const { data: noPhoto } = await admin.rpc("create_testing_center_api_token", {
    p_testing_center_id: centerId,
    p_label: `E2E no photo ${RUN}`
  });
  const { id: plainTokenId, token: plainToken } = noPhoto as { id: string; token: string };
  const refused = await lookup(plainToken, { card_data: ";CARD-ACTIVE-001?", include_photo: true });
  expect(refused.status).toBe(403);
  expect(refused.json?.error).toBe("photo_not_permitted");
  expect(refused.json).not.toHaveProperty("uid");

  const bad = await lookup(photoToken, { card_data: ";CARD-ACTIVE-001?", include_photo: "yes" });
  expect(bad.status).toBe(400);

  const rows = (await events()).filter((r) => r.token_id === photoTokenId || r.token_id === plainTokenId);
  expect(rows.map((r) => [r.outcome_code, r.photo_returned])).toEqual([
    ["found", true],
    ["found", false],
    ["photo_not_permitted", false],
    ["bad_request", false]
  ]);
  // The audit log never holds the photo.
  expect(JSON.stringify(rows)).not.toContain(photo.base64.slice(0, 24));
});

test("center admins create, copy and revoke tokens on the settings page", async ({ page }) => {
  await loginAsUser(page, centerAdmin, undefined, true, { navigateTo: `/proctor/${centerId}/settings` });
  await expect(page.getByText("PrairieTest API tokens")).toBeVisible();
  const label = `UI token ${RUN}`;
  await expect(async () => {
    await page.getByLabel("Token label").fill("");
    await page.getByLabel("Token label").fill(label);
    await expect(page.getByRole("button", { name: "Create token" })).toBeEnabled({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await page.getByRole("button", { name: "Create token" }).click();

  const value = page.getByTestId("cbtf-api-token-value");
  await expect(value).toHaveText(/^ptc_[0-9a-f]{40}$/);
  const token = (await value.textContent())!.trim();
  const row = page.getByTestId("cbtf-api-token-row").filter({ hasText: label });
  await expect(row).toContainText(token.slice(0, 12));
  await expect(row).toContainText("Active");

  expect((await lookup(token, { card_data: ";CARD-PAPER-002?" })).json).toEqual({
    uid: "paper.s@northeastern.edu",
    uin: "001234568",
    name: "Sam Paper"
  });

  await page.getByRole("button", { name: "Done" }).click();
  await expect(value).toHaveCount(0);

  page.once("dialog", (d) => void d.accept());
  await row.getByRole("button", { name: `Revoke ${label}` }).click();
  await expect(row).toContainText("Revoked");
  expect((await lookup(token, { card_data: ";CARD-PAPER-002?" })).status).toBe(401);
});
