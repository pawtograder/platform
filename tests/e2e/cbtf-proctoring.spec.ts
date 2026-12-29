/**
 * CBTF proctoring and ID-card check-in desk, end to end (docs/cbtf-proctoring/prd.md).
 *
 * Runs against local Supabase, the live proctor-* edge functions served with
 * KHOURY_CARD_PROVIDER=fake and PRAIRIETEST_PROVIDER=fake, and a production Next.js build. The fake
 * providers' fixture cards (supabase/functions/_shared/cbtf/khouryCardProvider.ts) and reservations
 * (prairieTestProvider.ts) are what the desk taps. The fake PrairieTest reads check-in state back
 * from proctor_check_in_events per testing center, so every center made here starts clean and
 * repeated or parallel runs never see each other's check-ins.
 *
 * A card tap is simulated as a USB HID keyboard-wedge burst: the serial typed with no delay between
 * keys, then Enter.
 *
 * The direct edge-function checks at the end cover the request front door (JWT before body, a
 * 64 KB body cap) and the signed `verification_token` that proctor-check-in requires.
 *
 * Every lookup writes a `lookup_ok` / `lookup_rejected` audit row, so assertions about check-ins
 * filter on `action`.
 */
import { expect, test } from "../global-setup";
import type { Locator, Page } from "@playwright/test";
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
test.setTimeout(180_000);

/** From FakeKhouryCardProvider. */
const FAKE_PHOTO_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const LOCATIONS = [
  { id: "loc_wvh_102", name: "WVH 102" },
  { id: "loc_wvh_108", name: "WVH 108" }
];

let platformAdmin: TestingUser;
let centerAdmin: TestingUser;
let proctorA: TestingUser;
let proctorB: TestingUser;
let student: TestingUser;
let otherInstructor: TestingUser;

const PROCTOR_A_NAME = `Proctor Alpha ${RUN}`;
const PROCTOR_B_NAME = `Proctor Bravo ${RUN}`;

/** Centers created in beforeAll (service role); the RBAC test creates its own through the UI. */
let deskCenterId: number;
let syncCenterId: number;
/** Same serial within 60 s is a double tap, so a repeat tap here is stripped but not looked up. */
let typingCenterId: number;
const createdCenterIds: number[] = [];

const E2E_HID_CONFIG = {
  version: 1,
  min_length: 6,
  max_length: 64,
  // Loaded WebKit CI runners can exceed the 50 ms default between Playwright's synthetic keys.
  max_inter_key_ms: 1000,
  terminator: "Enter",
  strip_prefix: "",
  strip_suffix: "",
  debounce_ms: 3000
} as const;

async function createCenter(
  label: string,
  extra: Partial<Database["public"]["Tables"]["testing_centers"]["Insert"]> = {}
): Promise<number> {
  const { data, error } = await supabase
    .from("testing_centers")
    .insert({
      name: `E2E CBTF ${label} ${RUN}`,
      slug: `e2e-cbtf-${label}-${RUN}`,
      prairietest_center_id: `e2e-pt-${label}-${RUN}`,
      time_zone: "America/New_York",
      locations_config: LOCATIONS,
      hid_config: E2E_HID_CONFIG,
      // Long enough that the photo never clears mid-test.
      photo_idle_clear_seconds: 600,
      ...extra
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`Failed to create testing center: ${error?.message}`);
  createdCenterIds.push(data.id);
  return data.id;
}

async function addStaff(centerId: number, user: TestingUser, role: "proctor" | "center_admin") {
  const { error } = await supabase
    .from("testing_center_staff")
    .insert({ testing_center_id: centerId, user_id: user.user_id, role });
  if (error) throw new Error(`Failed to add staff: ${error.message}`);
}

/** A keyboard-wedge reader: the serial as a burst of keys with no gap, then Enter. */
async function tapCard(page: Page, serial: string, opts: { expectLookup?: boolean } = {}) {
  const { expectLookup = true } = opts;
  const lookupPromise = expectLookup
    ? page.waitForResponse(
        (res) => res.url().includes("/functions/v1/proctor-lookup-student") && res.request().method() === "POST",
        { timeout: 15_000 }
      )
    : null;
  await page.keyboard.type(serial, { delay: 0 });
  await page.keyboard.press("Enter");
  if (lookupPromise) await lookupPromise;
}

async function openDesk(page: Page, centerId: number) {
  await page.goto(`/proctor/${centerId}`);
  await expect(page.getByTestId("hid-arming-banner")).toHaveAttribute("data-status", "armed");
  await expect(page.getByTestId("cbtf-idle")).toBeVisible();
  // The banner server-renders as "armed"; the Realtime badge only goes live once the desk has
  // hydrated, so the scanner's key listener is attached by then.
  await expect(page.getByText("Live sync")).toBeVisible();
}

/** The e2e fixture hides the toaster (data-visual-test="removed"), so a toast is counted, not seen. */
function toast(page: Page, title: string) {
  return page.locator('[data-scope="toast"][data-part="root"]').filter({ hasText: title });
}

/** True once React has hydrated `locator`'s element (it then carries React's props key). */
async function waitForHydrated(locator: Locator) {
  await expect
    .poll(() => locator.evaluate((el) => Object.keys(el).some((k) => k.startsWith("__reactProps$"))), {
      timeout: 20_000
    })
    .toBe(true);
}

/**
 * Fill a controlled input so React's onChange always fires. A fill before hydration only sets the
 * DOM value, and WebKit fires no input event when a later fill sets the same value again, which
 * left React state empty. So wait for hydration, then clear and fill on every attempt.
 */
async function fillControlled(input: Locator, value: string, enabledAfter?: Locator) {
  await waitForHydrated(input);
  await expect(async () => {
    await input.fill("");
    await input.fill(value);
    await expect(input).toHaveValue(value, { timeout: 1_000 });
    if (enabledAfter) await expect(enabledAfter).toBeEnabled({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

/** Click a button that opens `opened`, retrying until the click lands on a hydrated button. */
async function clickUntil(button: Locator, opened: Locator) {
  await waitForHydrated(button);
  await expect(async () => {
    if (!(await opened.isVisible())) await button.click({ timeout: 2_000 });
    await expect(opened).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
}

/** Manual Lookup: the verification reason comes first, then the NUID or email. */
async function manualLookup(page: Page, query: string, reason = "gov_photo_id") {
  await page.getByTestId("cbtf-manual-reason").selectOption(reason);
  await fillControlled(page.getByTestId("cbtf-manual-input"), query, page.getByRole("button", { name: "Look up" }));
  await page.getByRole("button", { name: "Look up" }).click();
}

function verificationCard(page: Page) {
  return page.getByTestId("cbtf-verification-card");
}

async function cancelCard(page: Page) {
  await page.getByTestId("cbtf-cancel").click();
  await expect(verificationCard(page)).toHaveCount(0);
}

async function lookupEvents(centerId: number) {
  return (await checkInEvents(centerId)).filter((e) => e.action === "lookup_ok" || e.action === "lookup_rejected");
}

async function checkInEvents(centerId: number) {
  const { data, error } = await supabase
    .from("proctor_check_in_events")
    .select("*")
    .eq("testing_center_id", centerId)
    .order("id");
  if (error) throw new Error(error.message);
  return data ?? [];
}

test.beforeAll(async () => {
  const course = await createClass({ name: `CBTF E2E ${RUN}` });
  const otherCourse = await createClass({ name: `CBTF E2E Other ${RUN}` });
  [platformAdmin, centerAdmin, proctorA, proctorB, student] = await createUsersInClass([
    { role: "instructor", class_id: course.id, name: `CBTF Platform Admin ${RUN}`, useMagicLink: true },
    { role: "grader", class_id: course.id, name: `CBTF Center Admin ${RUN}`, useMagicLink: true },
    { role: "grader", class_id: course.id, name: PROCTOR_A_NAME, useMagicLink: true },
    { role: "grader", class_id: course.id, name: PROCTOR_B_NAME, useMagicLink: true },
    { role: "student", class_id: course.id, name: `CBTF Student ${RUN}`, useMagicLink: true }
  ]);
  [otherInstructor] = await createUsersInClass([
    { role: "instructor", class_id: otherCourse.id, name: `CBTF Other Instructor ${RUN}`, useMagicLink: true }
  ]);

  const { error: promoteError } = await supabase
    .from("user_roles")
    .update({ role: "admin" })
    .eq("user_id", platformAdmin.user_id)
    .eq("class_id", course.id);
  if (promoteError) throw new Error(`Failed to promote platform admin: ${promoteError.message}`);

  // users.name is what the desk shows as "checked in by" and PrairieTest gets as actor_name.
  for (const [u, name] of [
    [proctorA, PROCTOR_A_NAME],
    [proctorB, PROCTOR_B_NAME]
  ] as const) {
    const { error } = await supabase.from("users").update({ name }).eq("user_id", u.user_id);
    if (error) throw new Error(`Failed to name proctor: ${error.message}`);
  }

  deskCenterId = await createCenter("desk");
  syncCenterId = await createCenter("sync");
  typingCenterId = await createCenter("typing", {
    hid_config: {
      ...E2E_HID_CONFIG,
      debounce_ms: 60_000
    }
  });
  for (const id of [deskCenterId, syncCenterId, typingCenterId]) {
    await addStaff(id, proctorA, "proctor");
    await addStaff(id, proctorB, "proctor");
  }
});

test.afterAll(async () => {
  // Audit rows reference their center ON DELETE RESTRICT, so centers with history are disabled
  // (and their staff removed) rather than deleted. A center with no history is deleted.
  for (const id of createdCenterIds) {
    const { count } = await supabase
      .from("proctor_check_in_events")
      .select("id", { count: "exact", head: true })
      .eq("testing_center_id", id);
    if ((count ?? 0) === 0) {
      await supabase.from("testing_centers").delete().eq("id", id);
    } else {
      await supabase.from("testing_center_staff").delete().eq("testing_center_id", id);
      await supabase.from("testing_centers").update({ enabled: false }).eq("id", id);
    }
  }
});

test.afterEach(async ({ logMagicLinksOnFailure }) => {
  await logMagicLinksOnFailure([platformAdmin, centerAdmin, proctorA, proctorB, student, otherInstructor]);
});

test("RBAC and admin/settings CRUD", async ({ page, browser }) => {
  const name = `E2E CBTF Admin UI ${RUN}`;
  const slug = `e2e-cbtf-ui-${RUN}`;

  // --- platform admin creates the center and its first staff ---------------------------------
  await loginAsUser(page, platformAdmin, undefined, true, { navigateTo: "/admin/testing-centers" });
  await expect(page.getByRole("heading", { name: "Testing Centers" })).toBeVisible();
  await clickUntil(page.getByRole("button", { name: "New testing center" }), page.getByLabel("Name", { exact: true }));
  await fillControlled(page.getByLabel("Name", { exact: true }), name);
  await fillControlled(page.getByLabel("Slug", { exact: true }), slug);
  await fillControlled(page.getByLabel("PrairieTest center ID", { exact: true }), `e2e-pt-ui-${RUN}`);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(toast(page, "Testing center created").first()).toBeAttached();

  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row).toBeVisible();
  const { data: created, error } = await supabase.from("testing_centers").select("*").eq("slug", slug).single();
  expect(error).toBeNull();
  const uiCenterId = created!.id;
  createdCenterIds.push(uiCenterId);
  expect(created!.enabled).toBe(true);

  await row.getByRole("button", { name: "Staff" }).click();
  const addStaffViaLookup = async (email: string, role: "Proctor" | "Center admin" | null) => {
    await fillControlled(page.getByLabel("Exact email or NUID"), email, page.getByRole("button", { name: "Find" }));
    await page.getByRole("button", { name: "Find" }).click();
    if (role) await page.getByLabel("Role for new staff member").selectOption({ label: role });
    await page.getByRole("button", { name: /^Add/ }).click();
    await expect(toast(page, "Staff member added").first()).toBeAttached();
  };
  await addStaffViaLookup(centerAdmin.email, "Center admin");
  await addStaffViaLookup(proctorA.email, "Proctor");
  await expect
    .poll(async () => {
      const { data } = await supabase
        .from("testing_center_staff")
        .select("user_id, role")
        .eq("testing_center_id", uiCenterId);
      return (data ?? []).map((s) => `${s.user_id}:${s.role}`).sort();
    })
    .toEqual([`${centerAdmin.user_id}:center_admin`, `${proctorA.user_id}:proctor`].sort());

  // --- center admin: add proctor B, change desk settings --------------------------------------
  const caContext = await browser.newContext();
  const caPage = await caContext.newPage();
  await loginAsUser(caPage, centerAdmin, undefined, true, { navigateTo: `/proctor/${uiCenterId}/settings` });
  await expect(caPage.getByRole("heading", { name: `${name} settings` })).toBeVisible();
  await fillControlled(
    caPage.getByLabel("Exact email or NUID"),
    proctorB.email,
    caPage.getByRole("button", { name: "Find" })
  );
  await caPage.getByRole("button", { name: "Find" }).click();
  // A center admin can only add proctors: no role picker.
  await expect(caPage.getByLabel("Role for new staff member")).toHaveCount(0);
  await caPage.getByRole("button", { name: "Add as proctor" }).click();
  await expect(toast(caPage, "Staff member added").first()).toBeAttached();
  await expect(caPage.getByRole("row").filter({ hasText: PROCTOR_B_NAME })).toContainText("Proctor");

  await fillControlled(caPage.getByLabel("Lead time (minutes)"), "45");
  await caPage.getByRole("button", { name: "Save settings" }).click();
  await expect(toast(caPage, "Desk settings saved").first()).toBeAttached();
  await expect
    .poll(async () => {
      const { data } = await supabase
        .from("testing_centers")
        .select("check_in_lead_minutes")
        .eq("id", uiCenterId)
        .single();
      return data?.check_in_lead_minutes;
    })
    .toBe(45);
  const { data: staffB } = await supabase
    .from("testing_center_staff")
    .select("role")
    .eq("testing_center_id", uiCenterId)
    .eq("user_id", proctorB.user_id)
    .single();
  expect(staffB?.role).toBe("proctor");
  await caContext.close();

  // --- plain proctor: settings guard, no /admin ----------------------------------------------
  const pContext = await browser.newContext();
  const pPage = await pContext.newPage();
  await loginAsUser(pPage, proctorA, undefined, true, { navigateTo: `/proctor/${uiCenterId}/settings` });
  await expect(pPage.getByRole("heading", { name: "Center admins only" })).toBeVisible();
  await expect(pPage.getByLabel("Lead time (minutes)")).toHaveCount(0);
  await pPage.goto("/admin");
  await pPage.waitForURL(/\/course(\/|$|\?)/);
  expect(new URL(pPage.url()).pathname.startsWith("/admin")).toBe(false);

  // A proctor enrolled in exactly one course still lands on the picker with the CBTF entry.
  await pPage.goto("/course");
  await expect(pPage.getByTestId("cbtf-proctoring-entry")).toBeVisible();
  await expect(pPage.getByTestId("cbtf-proctoring-entry")).toContainText("CBTF Proctoring");
  await pContext.close();

  // --- unassigned student and unrelated instructor are kept out --------------------------------
  for (const outsider of [student, otherInstructor]) {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await loginAsUser(p, outsider, undefined, true, { navigateTo: false });
    for (const path of ["/proctor", `/proctor/${uiCenterId}`, `/proctor/${deskCenterId}`]) {
      await p.goto(path);
      await p.waitForURL((url) => !url.pathname.startsWith("/proctor"));
      await expect(p.getByTestId("hid-arming-banner")).toHaveCount(0);
    }
    await ctx.close();
  }

  // --- edge functions refuse a student JWT ----------------------------------------------------
  const token = await getAuthTokenForUser(student);
  const calls: Array<[string, Record<string, unknown>]> = [
    ["proctor-lookup-student", { testing_center_id: deskCenterId, method: "card_tap", card_serial: "CARD-ACTIVE-001" }],
    [
      "proctor-check-in",
      {
        testing_center_id: deskCenterId,
        reservation_id: "fake_res_active_001",
        method: "card_tap",
        client_request_id: crypto.randomUUID()
      }
    ],
    [
      "proctor-undo-check-in",
      {
        testing_center_id: deskCenterId,
        reservation_id: "fake_res_active_001",
        client_request_id: crypto.randomUUID(),
        reason: "e2e"
      }
    ],
    ["proctor-staff-lookup", { testing_center_id: deskCenterId, query: proctorA.email }]
  ];
  for (const [fn, body] of calls) {
    const res = await fetch(fnUrl(fn), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: (process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)!,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    expect(res.status, `${fn} with a student JWT`).toBe(403);
    expect(res.headers.get("cache-control") ?? "").toContain("no-store");
  }
  // The refused calls left no audit trail and checked no one in.
  expect(await checkInEvents(deskCenterId)).toHaveLength(0);
});

test("split-screen focus banner and card-tap check-in happy path (640x900)", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 900 });
  await loginAsUser(page, proctorA, undefined, true, { navigateTo: false });
  await openDesk(page, deskCenterId);

  // --- focus: switching to the PrairieTest window blurs this one ------------------------------
  const banner = page.getByTestId("hid-arming-banner");
  await page.evaluate(() => window.dispatchEvent(new FocusEvent("blur")));
  await expect(banner).toHaveAttribute("data-status", "window_unfocused");
  await expect(banner).toContainText("WINDOW UNFOCUSED");
  await page.evaluate(() => window.dispatchEvent(new FocusEvent("focus")));
  await expect(banner).toHaveAttribute("data-status", "armed");
  await expect(banner).toContainText("CARD READER ARMED");

  // --- tap ---------------------------------------------------------------------------------
  await tapCard(page, "CARD-ACTIVE-001");
  const card = verificationCard(page);
  await expect(card).toBeVisible();
  await expect(page.getByTestId("cbtf-student-photo")).toBeVisible();
  await expect(page.getByTestId("cbtf-student-photo")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Jane Husky");
  await expect(page.getByTestId("cbtf-student-nuid")).toHaveText("001234567");
  await expect(page.getByTestId("cbtf-accommodations")).toContainText("+50% time");
  await expect(page.getByTestId("cbtf-accommodations")).toContainText("RD");
  await expect(card).toContainText("CS 2510 · Midterm 2");
  await expect(card).toContainText("Eligible now");
  const confirm = page.getByTestId("cbtf-confirm-check-in");
  await expect(confirm).toBeEnabled();

  // The lookup itself is audited, with the proctor's name snapshotted at write time.
  await expect
    .poll(async () =>
      (await lookupEvents(deskCenterId)).map(
        (e) => `${e.action}:${e.outcome}:${e.method}:${e.student_sis_user_id}:${e.actor_name_snapshot}`
      )
    )
    .toContain(`lookup_ok:success:card_tap:1234567:${PROCTOR_A_NAME}`);
  const lookupRow = (await lookupEvents(deskCenterId)).find((e) => e.action === "lookup_ok")!;
  expect(lookupRow.actor_user_id).toBe(proctorA.user_id);
  expect(JSON.stringify(lookupRow)).not.toContain("CARD-ACTIVE-001");

  // The reader's trailing Enter, a stray Enter, and an immediate duplicate tap never check in.
  await page.keyboard.press("Enter");
  await tapCard(page, "CARD-ACTIVE-001", { expectLookup: false });
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId("cbtf-check-in-confirmation")).toHaveCount(0);
  await expect(card).toBeVisible();
  expect((await checkInEvents(deskCenterId)).filter((e) => e.action === "check_in")).toHaveLength(0);

  // --- confirm -----------------------------------------------------------------------------
  await confirm.click();
  const confirmation = page.getByTestId("cbtf-check-in-confirmation");
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText("Checked In");
  await expect(page.getByTestId("cbtf-assigned-seat")).toContainText("B-14");
  // The photo leaves the DOM as soon as the student is checked in.
  await expect(page.getByTestId("cbtf-student-photo")).toHaveCount(0);
  await expect(card).toHaveCount(0);
  const recent = page.getByTestId("cbtf-recent-check-in").filter({ hasText: "Janie Husky" });
  await expect(recent).toHaveCount(1);
  await expect(recent).toContainText("Seat B-14");
  await expect(recent.getByTestId("cbtf-recent-actor")).toHaveText("you");

  const events = await checkInEvents(deskCenterId);
  const checkIn = events.find((e) => e.action === "check_in" && e.outcome === "success");
  expect(checkIn).toBeDefined();
  expect(checkIn!.actor_user_id).toBe(proctorA.user_id);
  expect(checkIn!.actor_name_snapshot).toBe(PROCTOR_A_NAME);
  expect(checkIn!.method).toBe("card_tap");
  expect(checkIn!.prairietest_reservation_id).toBe("fake_res_active_001");
  expect(checkIn!.assigned_seat).toBe("B-14");
  expect(checkIn!.student_sis_user_id).toBe(1234567);
  expect(checkIn!.card_fingerprint).toBeTruthy();
  // Privacy: no raw serial and no photo bytes anywhere in the audit row.
  const serialized = JSON.stringify(checkIn);
  expect(serialized).not.toContain("CARD-ACTIVE-001");
  expect(serialized).not.toContain(FAKE_PHOTO_PNG_BASE64);
  expect(serialized).not.toContain("data:image");

  // --- undo --------------------------------------------------------------------------------
  await confirmation.getByRole("button", { name: "Undo Check-In" }).click();
  await page.getByRole("button", { name: "Undo check-in", exact: true }).click();
  await expect(toast(page, "Check-in undone").first()).toBeAttached();
  await expect(confirmation).toHaveCount(0);
  await expect
    .poll(async () =>
      (await checkInEvents(deskCenterId))
        .filter((e) => e.action === "undo_check_in")
        .map((e) => `${e.outcome}:${e.prairietest_reservation_id}:${e.actor_user_id}`)
    )
    .toEqual([`success:fake_res_active_001:${proctorA.user_id}`]);
  await expect(
    page.getByTestId("cbtf-recent-check-in").filter({ hasText: "Janie Husky" }).filter({ hasText: "Undone" })
  ).toHaveCount(1);
});

test("edge cases: paper, minimal reply, wrong room, mismatch, physical ID, manual fallback, PrairieTest outage", async ({
  page
}) => {
  await loginAsUser(page, proctorA, undefined, true, { navigateTo: false });
  await openDesk(page, deskCenterId);
  const confirm = page.getByTestId("cbtf-confirm-check-in");
  const confirmation = page.getByTestId("cbtf-check-in-confirmation");

  // --- paper exam: flagged before and after check-in -----------------------------------------
  await tapCard(page, "CARD-PAPER-002");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Sam Paper");
  await expect(page.getByTestId("cbtf-paper-exam")).toContainText("PAPER EXAM NEEDED");
  await confirm.click();
  await expect(confirmation).toContainText("PAPER EXAM");
  await expect(page.getByTestId("cbtf-assigned-seat")).toContainText("P-03");
  await expect(page.getByTestId("cbtf-recent-check-in").filter({ hasText: "Sam Paper" })).toContainText("Paper");
  await confirmation.getByRole("button", { name: "Dismiss" }).click();

  // --- PrairieTest answers with only a status --------------------------------------------------
  await tapCard(page, "CARD-MINIMAL-005");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Mina Minimal");
  await expect(page.getByTestId("cbtf-accommodations")).toHaveCount(0);
  await confirm.click();
  await expect(confirmation).toContainText("Checked In");
  await expect(confirmation).toContainText("Mina Minimal");
  await expect(page.getByTestId("cbtf-assigned-seat")).toHaveCount(0);
  await expect(page.getByTestId("cbtf-check-in-result")).toHaveCount(0);
  await confirmation.getByRole("button", { name: "Dismiss" }).click();

  // --- wrong room for a desk filtered to WVH 102 ---------------------------------------------
  await page.getByLabel("Room", { exact: true }).selectOption("loc_wvh_102");
  await expect(page.getByTestId("hid-arming-banner")).toHaveAttribute("data-status", "armed");
  await tapCard(page, "CARD-WRONGROOM-003");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Rita Room");
  await expect(page.getByTestId("cbtf-wrong-room")).toContainText("WVH 108");
  await cancelCard(page);
  await page.getByLabel("Room", { exact: true }).selectOption("");
  await expect(page.getByTestId("hid-arming-banner")).toHaveAttribute("data-status", "armed");

  // --- identity mismatch blocks check-in -----------------------------------------------------
  await tapCard(page, "CARD-MISMATCH-006");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Max Mismatch");
  await expect(page.getByTestId("cbtf-identity-mismatch").first()).toContainText("BLOCKED: identity mismatch");
  await expect(confirm).toBeDisabled();
  await cancelCard(page);

  // --- lost card / no photo: physical ID required ---------------------------------------------
  for (const [serial, name, marker] of [
    ["CARD-INACTIVE-007", "Ian Inactive", "cbtf-card-status"],
    ["CARD-NOPHOTO-008", "Nora NoPhoto", "cbtf-no-photo"]
  ] as const) {
    await tapCard(page, serial);
    await expect(page.getByTestId("cbtf-student-name")).toHaveText(name);
    await expect(page.getByTestId(marker)).toBeVisible();
    await expect(confirm).toBeDisabled();
    await page.getByTestId("cbtf-physical-id-checkbox").click();
    await expect(confirm).toBeEnabled();
    await cancelCard(page);
  }

  // --- unknown card, then manual lookup by NUID --------------------------------------------
  await tapCard(page, "CARD-UNKNOWN-999");
  await expect(page.getByTestId("cbtf-khoury-status")).toContainText("Card not recognized");
  await expect(page.getByTestId("cbtf-student-photo")).toHaveCount(0);
  await expect
    .poll(async () => (await lookupEvents(deskCenterId)).map((e) => `${e.action}:${e.outcome_code}`))
    .toContain("lookup_rejected:card_not_found");
  await page.getByTestId("cbtf-manual-toggle").click();
  // Look up stays disabled until the proctor says how they verified identity.
  await fillControlled(page.getByTestId("cbtf-manual-input"), "001234573");
  await expect(page.getByRole("button", { name: "Look up" })).toBeDisabled();
  await manualLookup(page, "001234573");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Ian Inactive");
  // The reason chosen before the lookup is shown read-only, so Confirm needs nothing more (the
  // photo is on file; a manual lookup carries no card status).
  await expect(page.getByTestId("cbtf-manual-reason-badge")).toContainText("Government photo ID");
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(confirmation).toContainText("Ian Inactive");
  await expect(page.getByTestId("cbtf-assigned-seat")).toContainText("A-07");
  const manual = (await checkInEvents(deskCenterId)).find(
    (e) => e.action === "check_in" && e.prairietest_reservation_id === "fake_res_inactive_007"
  );
  expect(manual?.outcome).toBe("success");
  expect(manual?.method).toBe("manual_nuid");
  expect(manual?.manual_verification_reason).toBe("gov_photo_id");
  expect(manual?.card_fingerprint).toBeNull();
  await confirmation.getByRole("button", { name: "Dismiss" }).click();
  await page.getByTestId("cbtf-manual-toggle").click();

  // --- PrairieTest outage: the Khoury photo still shows -------------------------------------
  await tapCard(page, "CARD-PTDOWN-009");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Pat Outage");
  await expect(page.getByTestId("cbtf-student-photo")).toBeVisible();
  await expect(page.getByTestId("cbtf-prairietest-unavailable")).toContainText("PrairieTest unreachable");
  await expect(page.getByTestId("cbtf-prairietest-unavailable")).toContainText("Window 1");
  await expect(confirm).toBeDisabled();

  // --- a typed note is not dropped silently when another card replaces the open one ----------
  await fillControlled(page.getByLabel("Proctor note"), "Used passport");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("hid-arming-banner")).toHaveAttribute("data-status", "armed");
  await tapCard(page, "CARD-NOPHOTO-008");
  await expect(toast(page, "Replaced unconfirmed verification — unsaved note discarded").first()).toBeAttached();
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Nora NoPhoto");
  await expect(page.getByLabel("Proctor note")).toHaveValue("");
  await cancelCard(page);
});

test("multi-proctor realtime sync and audit page", async ({ page, browser }) => {
  const contextB = await browser.newContext();
  const pageB = await contextB.newPage();
  try {
    await loginAsUser(page, proctorA, undefined, true, { navigateTo: false });
    await loginAsUser(pageB, proctorB, undefined, true, { navigateTo: false });
    await openDesk(page, syncCenterId);
    await openDesk(pageB, syncCenterId);

    // Both desks joined the channel and hold a subscriber lease (safe_broadcast sends only then).
    for (const p of [page, pageB]) await expect(p.getByText("Live sync")).toBeVisible();
    await expect
      .poll(async () => {
        const { data } = await supabase
          .from("realtime_channel_subscriptions")
          .select("user_id")
          .eq("channel", `cbtf-center:${syncCenterId}`)
          .gt("lease_expires_at", new Date().toISOString());
        return new Set((data ?? []).map((r) => r.user_id)).size;
      })
      .toBeGreaterThanOrEqual(2);
    await expect(pageB.getByTestId("cbtf-recent-check-in")).toHaveCount(0);

    // Proctor A checks Jane in; B's feed updates without a reload and names A.
    await page.bringToFront();
    await expect(page.getByTestId("hid-arming-banner")).toHaveAttribute("data-status", "armed");
    await tapCard(page, "CARD-ACTIVE-001");
    await expect(page.getByTestId("cbtf-student-name")).toHaveText("Jane Husky");
    await page.getByTestId("cbtf-confirm-check-in").click();
    await expect(page.getByTestId("cbtf-assigned-seat")).toContainText("B-14");

    const rowOnB = pageB.getByTestId("cbtf-recent-check-in").filter({ hasText: "Janie Husky" });
    await expect(rowOnB).toHaveCount(1, { timeout: 15_000 });
    await expect(rowOnB).toContainText("Seat B-14");
    await expect(rowOnB.getByTestId("cbtf-recent-actor")).toHaveText(PROCTOR_A_NAME);

    // B undoes it from the feed; A's feed follows.
    await rowOnB.getByRole("button", { name: "Undo" }).click();
    await pageB.getByRole("button", { name: "Undo check-in", exact: true }).click();
    await expect(toast(pageB, "Check-in undone").first()).toBeAttached();
    const undoneOnA = page.getByTestId("cbtf-recent-check-in").filter({ hasText: "Undone" });
    await expect(undoneOnA).toHaveCount(1, { timeout: 15_000 });
    await expect(undoneOnA.getByTestId("cbtf-recent-actor")).toHaveText(PROCTOR_B_NAME);

    // --- audit page -------------------------------------------------------------------------
    await page.goto(`/proctor/${syncCenterId}/audit`);
    const table = page.getByTestId("cbtf-audit-table");
    await expect(table).toBeVisible();
    const bodyRows = table.locator("tbody tr");
    // A's lookup, A's check-in, B's undo.
    await expect(bodyRows).toHaveCount(3);
    await expect(bodyRows.filter({ hasText: "Lookup" })).toContainText(PROCTOR_A_NAME);
    await expect(bodyRows.filter({ hasText: "Undo check-in" })).toContainText(PROCTOR_B_NAME);
    await expect(bodyRows.filter({ hasText: "Check-in" }).filter({ hasText: "B-14" })).toContainText(PROCTOR_A_NAME);
    await expect(table).toContainText("Janie Husky");

    await page.getByLabel("Action").selectOption("undo_check_in");
    await expect(bodyRows).toHaveCount(1);
    await expect(bodyRows.first()).toContainText("Undo check-in");
    await page.getByLabel("Action").selectOption("lookup_ok");
    await expect(bodyRows).toHaveCount(1);
    await expect(bodyRows.first()).toContainText(PROCTOR_A_NAME);
    await page.getByLabel("Action").selectOption("");
    await page.getByLabel("Method").selectOption("manual_email");
    await expect(page.getByText("No events match these filters.")).toBeVisible();
    await page.getByLabel("Method").selectOption("card_tap");
    await expect(bodyRows).toHaveCount(3);
    await page.getByLabel("Outcome").selectOption("rejected");
    await expect(page.getByText("No events match these filters.")).toBeVisible();
  } finally {
    await contextB.close();
  }
});

// --- direct edge-function calls ----------------------------------------------------------------

const fnUrl = (name: string) => `${process.env.SUPABASE_URL}/functions/v1/${name}`;
const anonKey = () => (process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)!;

async function callFn(name: string, body: BodyInit, authorization?: string) {
  const res = await fetch(fnUrl(name), {
    method: "POST",
    headers: {
      ...(authorization ? { Authorization: authorization } : {}),
      apikey: anonKey(),
      "Content-Type": "application/json"
    },
    body
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json: json as Record<string, unknown> & { error?: { message?: string } } };
}

test("edge functions authenticate before reading the body, and check-in requires the lookup's signed token", async () => {
  const centerId = await createCenter("api");
  await addStaff(centerId, proctorA, "proctor");
  await addStaff(centerId, proctorB, "proctor");
  const tokenA = await getAuthTokenForUser(proctorA);
  const tokenB = await getAuthTokenForUser(proctorB);
  const functions = ["proctor-lookup-student", "proctor-check-in", "proctor-undo-check-in", "proctor-staff-lookup"];
  const oversized = JSON.stringify({ testing_center_id: centerId, padding: "x".repeat(80 * 1024) });

  // --- no or bad JWT: 401, whatever the body ---------------------------------------------------
  for (const fn of functions) {
    for (const [label, auth] of [
      ["missing", undefined],
      ["not a JWT", "Bearer not-a-jwt"],
      ["no Bearer", tokenA]
    ] as const) {
      expect((await callFn(fn, "{not json", auth)).status, `${fn}: ${label} JWT + malformed JSON`).toBe(401);
      expect((await callFn(fn, oversized, auth)).status, `${fn}: ${label} JWT + oversized body`).toBe(401);
    }
  }
  // --- a valid JWT: then the body is read, capped and parsed ----------------------------------
  for (const fn of functions) {
    expect((await callFn(fn, "{not json", `Bearer ${tokenA}`)).status, `${fn}: malformed JSON`).toBe(400);
    expect((await callFn(fn, oversized, `Bearer ${tokenA}`)).status, `${fn}: oversized body`).toBe(413);
  }

  // --- check-in without a valid verification token never reaches PrairieTest ------------------
  const lookup = await callFn(
    "proctor-lookup-student",
    JSON.stringify({ testing_center_id: centerId, method: "card_tap", card_serial: "CARD-ACTIVE-001" }),
    `Bearer ${tokenA}`
  );
  expect(lookup.status).toBe(200);
  const candidates = lookup.json.candidates as Array<{
    reservation: { id: string };
    classification: string;
    verification_token: string | null;
  }>;
  const eligible = candidates.find((c) => c.reservation.id === "fake_res_active_001")!;
  expect(eligible.classification).toBe("eligible_now");
  expect(eligible.verification_token).toEqual(expect.any(String));
  // Too-early, wrong-room or mismatched candidates get no token at all.
  const wrongRoom = await callFn(
    "proctor-lookup-student",
    JSON.stringify({
      testing_center_id: centerId,
      method: "card_tap",
      card_serial: "CARD-WRONGROOM-003",
      location_id: "loc_wvh_102"
    }),
    `Bearer ${tokenA}`
  );
  const wrongRoomCandidates = wrongRoom.json.candidates as Array<{
    classification: string;
    verification_token: unknown;
  }>;
  expect(wrongRoomCandidates.length).toBeGreaterThan(0);
  for (const c of wrongRoomCandidates) {
    expect(c.classification).not.toBe("eligible_now");
    expect(c.verification_token).toBeNull();
  }

  const token = eligible.verification_token!;
  const [payload, sig] = token.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  expect(claims).toMatchObject({ testing_center_id: centerId, actor_user_id: proctorA.user_id, location_id: null });
  const forgedPayload = Buffer.from(
    JSON.stringify({ ...claims, student_display_name: "Someone Else", student_sis_user_id: 9999999 })
  ).toString("base64url");

  const checkIn = (overrides: Record<string, unknown>, bearer = tokenA) =>
    callFn(
      "proctor-check-in",
      JSON.stringify({
        testing_center_id: centerId,
        reservation_id: "fake_res_active_001",
        method: "card_tap",
        client_request_id: crypto.randomUUID(),
        verification_token: token,
        ...overrides
      }),
      `Bearer ${bearer}`
    );

  const refusals: Array<[string, Record<string, unknown>, string | undefined, number]> = [
    ["missing token", { verification_token: undefined }, undefined, 400],
    ["garbage token", { verification_token: "not-a-token" }, undefined, 400],
    ["tampered student summary", { verification_token: `${forgedPayload}.${sig}` }, undefined, 403],
    ["another reservation", { reservation_id: "fake_res_paper_002" }, undefined, 403],
    ["another room than the lookup", { location_id: "loc_wvh_102" }, undefined, 403],
    ["another method", { method: "manual_nuid", manual_verification_reason: "gov_photo_id" }, undefined, 403],
    ["another proctor's token", {}, tokenB, 403],
    // The client cannot supply its own audit summary at all.
    ["client-supplied student", { student: { display_name: "Someone Else" } }, undefined, 400]
  ];
  for (const [label, overrides, bearer, status] of refusals) {
    const res = await checkIn(overrides, bearer);
    expect(res.status, label).toBe(status);
  }
  // Nothing was checked in or logged by any of the refused calls; only the two lookups are audited
  // (the wrong-room one still found a reservation, so it is a lookup_ok).
  expect((await checkInEvents(centerId)).filter((e) => e.action === "check_in")).toHaveLength(0);
  expect((await lookupEvents(centerId)).map((e) => e.action)).toEqual(["lookup_ok", "lookup_ok"]);

  // The genuine token works, and the audit row is the lookup's, not the browser's.
  const ok = await checkIn({});
  expect(ok.status).toBe(200);
  expect(ok.json.outcome).toBe("success");
  const row = (await checkInEvents(centerId)).find((e) => e.action === "check_in");
  expect(row).toMatchObject({
    actor_user_id: proctorA.user_id,
    actor_name_snapshot: PROCTOR_A_NAME,
    prairietest_reservation_id: "fake_res_active_001",
    student_sis_user_id: 1234567,
    student_uid: "husky.j@northeastern.edu",
    student_display_name: "Janie Husky",
    course_short_name: "CS 2510",
    exam_name: "Midterm 2",
    card_fingerprint: lookup.json.card_fingerprint
  });

  // A student with no reservation here today: the photo is withheld, and the lookup is audited.
  const noRes = await callFn(
    "proctor-lookup-student",
    JSON.stringify({ testing_center_id: centerId, method: "card_tap", card_serial: "CARD-NORES-011" }),
    `Bearer ${tokenA}`
  );
  expect(noRes.status).toBe(200);
  expect(noRes.json).toMatchObject({ photo_withheld_no_reservation: true, candidates: [] });
  expect((noRes.json.student as { photo_data_url: unknown }).photo_data_url).toBeNull();
  expect(JSON.stringify(noRes.json)).not.toContain(FAKE_PHOTO_PNG_BASE64);
  const noResRow = (await lookupEvents(centerId)).find((e) => e.outcome_code === "no_reservation");
  expect(noResRow).toMatchObject({
    action: "lookup_rejected",
    actor_user_id: proctorA.user_id,
    actor_name_snapshot: PROCTOR_A_NAME,
    student_sis_user_id: 1234577
  });
});

test("Khoury outage: a manual NUID check-in still records who the student is", async ({ page }) => {
  const centerId = await createCenter("kdown");
  await addStaff(centerId, proctorA, "proctor");
  await loginAsUser(page, proctorA, undefined, true, { navigateTo: false });
  await openDesk(page, centerId);

  await page.getByTestId("cbtf-manual-toggle").click();
  await manualLookup(page, "001234576");
  await expect(page.getByTestId("cbtf-khoury-status")).toContainText("Khoury Admin unreachable");
  await expect(page.getByTestId("cbtf-student-photo")).toHaveCount(0);
  const confirm = page.getByTestId("cbtf-confirm-check-in");
  await page.getByTestId("cbtf-physical-id-checkbox").click();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  const confirmation = page.getByTestId("cbtf-check-in-confirmation");
  await expect(confirmation).toContainText("Kai Outage");
  await expect(page.getByTestId("cbtf-assigned-seat")).toContainText("A-11");

  const identity = {
    prairietest_reservation_id: "fake_res_khourydown_010",
    student_sis_user_id: 1234576,
    student_uid: "outage.k@northeastern.edu",
    student_display_name: "Kai Outage",
    method: "manual_nuid"
  };
  const checkIn = (await checkInEvents(centerId)).find((e) => e.action === "check_in");
  expect(checkIn).toMatchObject({ ...identity, outcome: "success", manual_verification_reason: "gov_photo_id" });
  await expect(page.getByTestId("cbtf-recent-check-in").filter({ hasText: "Kai Outage" })).toHaveCount(1);

  // Undo copies the same identity onto its row.
  await confirmation.getByRole("button", { name: "Undo Check-In" }).click();
  await page.getByRole("button", { name: "Undo check-in", exact: true }).click();
  await expect(toast(page, "Check-in undone").first()).toBeAttached();
  await expect
    .poll(async () => (await checkInEvents(centerId)).find((e) => e.action === "undo_check_in") ?? null)
    .toMatchObject({ ...identity, outcome: "success" });
});

test("changing the room clears an open verification card", async ({ page }) => {
  await loginAsUser(page, proctorA, undefined, true, { navigateTo: false });
  await openDesk(page, deskCenterId);
  await tapCard(page, "CARD-NOPHOTO-008");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Nora NoPhoto");
  await page.getByLabel("Room", { exact: true }).selectOption("loc_wvh_108");
  await expect(verificationCard(page)).toHaveCount(0);
  await expect(
    toast(page, "Room changed — please re-tap card or re-run lookup for the selected room.").first()
  ).toBeAttached();
  await expect(page.getByTestId("cbtf-idle")).toBeVisible();
});

test("photo is withheld for a student with no exam at this center today", async ({ page }) => {
  await loginAsUser(page, proctorA, undefined, true, { navigateTo: false });
  await openDesk(page, deskCenterId);
  await tapCard(page, "CARD-NORES-011");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Nico Noreservation");
  await expect(page.getByTestId("cbtf-photo-withheld")).toHaveText(
    "Photo withheld — no exam scheduled at this center today."
  );
  await expect(page.getByTestId("cbtf-student-photo")).toHaveCount(0);
  await expect(page.getByTestId("cbtf-no-photo")).toHaveCount(0);
  await expect(page.getByTestId("cbtf-no-reservation")).toBeVisible();
  await expect(page.getByTestId("cbtf-confirm-check-in")).toBeDisabled();
  await expect
    .poll(async () =>
      (await lookupEvents(deskCenterId))
        .filter((e) => e.student_sis_user_id === 1234577)
        .map((e) => `${e.action}:${e.outcome_code}:${e.actor_name_snapshot}`)
    )
    .toContain(`lookup_rejected:no_reservation:${PROCTOR_A_NAME}`);
  await cancelCard(page);
});

test("a card tap into a focused text field is stripped from it and routed as a card scan", async ({ page }) => {
  await loginAsUser(page, proctorA, undefined, true, { navigateTo: false });
  await openDesk(page, typingCenterId);
  const routedToast = () => toast(page, "Card tap detected while typing — routed as card scan");

  // --- Manual Lookup input: the form never submits the serial as an NUID ------------------------
  await page.getByTestId("cbtf-manual-toggle").click();
  await page.getByTestId("cbtf-manual-reason").selectOption("gov_photo_id");
  const manualInput = page.getByTestId("cbtf-manual-input");
  await fillControlled(manualInput, "00123");
  await manualInput.focus();
  await tapCard(page, "CARD-PAPER-002");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Sam Paper");
  // The proctor's half-typed NUID stays; the serial is gone.
  await expect(manualInput).toHaveValue("00123");
  await expect(routedToast().first()).toBeAttached();
  await expect.poll(async () => (await lookupEvents(typingCenterId)).map((e) => e.method)).toEqual(["card_tap"]);

  // --- Note textarea: a repeat tap (debounced) leaves the note exactly as typed -----------------
  const note = page.getByLabel("Proctor note");
  await fillControlled(note, "Used passport");
  await note.focus();
  await tapCard(page, "CARD-PAPER-002", { expectLookup: false });
  await expect(note).toHaveValue("Used passport");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Sam Paper");

  // ...and a new card tapped from the note opens that student instead of being typed into it.
  await tapCard(page, "CARD-MINIMAL-005");
  await expect(page.getByTestId("cbtf-student-name")).toHaveText("Mina Minimal");
  await expect(toast(page, "Replaced unconfirmed verification — unsaved note discarded").first()).toBeAttached();
  await expect(page.getByLabel("Proctor note")).toHaveValue("");
  const lookups = await lookupEvents(typingCenterId);
  expect(lookups.map((e) => e.method)).toEqual(["card_tap", "card_tap"]);
  for (const e of lookups) {
    expect(e.proctor_note).toBeNull();
    expect(JSON.stringify(e)).not.toContain("CARD-");
  }
  await cancelCard(page);
});
