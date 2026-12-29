import type { TablesInsert } from "../../utils/supabase/SupabaseTypes";
import type { Page } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import type { Page as PlaywrightCorePage } from "playwright-core";
import { test, expect } from "../global-setup";
import { createClass, createUsersInClass, loginAsUser, supabase } from "./TestingUtils";

// Answers typed on a survey must reach survey_responses even when the student reloads before the
// 1 s autosave debounce fires or loses the network, and the page must say whether they are saved.
// The maintainer ruled out keeping drafts in browser storage (#977), so the database is the only
// place an answer may be kept.

type Course = Awaited<ReturnType<typeof createClass>>;
type User = Awaited<ReturnType<typeof createUsersInClass>>[number];

const ONE_QUESTION_JSON = {
  pages: [{ name: "page1", elements: [{ type: "text", name: "q1", title: "Question 1" }] }]
};

const OFFLINE_STATUS = "You're offline. Keep this page open and your answers will save when you reconnect.";
const SAVED_STATUS = "Saved";
// Status texts overlap ("Saved" is inside "Your latest answers aren't saved."), and hasText with a
// string matches any substring, ignoring case. Match the whole text instead.
const exactly = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
const UNSAVABLE_STATUS = "Your saved answers didn't load, so changes can't be saved. Reload the page to try again.";
const REFUSED_STATUS = "This survey no longer accepts changes, so your latest answers aren't saved.";
const CLOSED_UNSAVED_STATUS =
  "This survey is closed and no longer accepts responses. Your latest edits were not saved.";

test.describe("Survey answers survive leaving the page and losing the network", () => {
  test.describe.configure({ mode: "parallel" });
  let course: Course;
  let student: User;
  let instructor: User;

  test.beforeAll(async () => {
    course = await createClass();
    [student, instructor] = await createUsersInClass([
      { role: "student", class_id: course.id, name: "Save On Leave Student", useMagicLink: true },
      { role: "instructor", class_id: course.id, name: "Save On Leave Instructor", useMagicLink: true }
    ]);
  });
  test.afterEach(async ({ page, logMagicLinksOnFailure }) => {
    await page.context().setOffline(false);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await logMagicLinksOnFailure([student, instructor]);
  });

  const seedSurvey = async (title: string, { allowResponseEditing = false } = {}) => {
    const insert: TablesInsert<"surveys"> = {
      class_id: course.id,
      created_by: instructor.public_profile_id,
      assigned_to_all: true,
      allow_response_editing: allowResponseEditing,
      json: ONE_QUESTION_JSON,
      version: 1,
      status: "published",
      title,
      description: "Description"
    };
    const { data, error } = await supabase.from("surveys").insert(insert).select("id").single();
    if (error || !data) throw new Error(`Failed to seed survey: ${error?.message}`);
    return data;
  };

  // The student's stored answer to q1 and whether the row is submitted, or null when there is no row.
  const storedResponse = async (surveyId: string) => {
    const { data, error } = await supabase
      .from("survey_responses")
      .select("response, is_submitted")
      .eq("survey_id", surveyId)
      .eq("profile_id", student.private_profile_id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return data ? { q1: (data.response as { q1?: string }).q1, is_submitted: data.is_submitted } : null;
  };

  // The page tags each write with its session and the snapshot's edit count. A request sent on leave
  // can reach the database before an older request still in flight; the older one must not then
  // overwrite it (migration 20261206120000_survey_response_draft_order.sql).
  test("the database keeps a page's newest answers when its older write lands last", async () => {
    const survey = await seedSurvey("Draft Order Survey");
    const pageSession = "8f8f2a64-5b9c-4d61-9a3e-2f0b6f1d7c11";
    const otherSession = "1c3d5e7f-9a1b-4c2d-8e3f-5a6b7c8d9e0f";
    const write = async (answer: string, draft: { draft_session?: string; draft_seq?: number }) => {
      const { data, error } = await supabase
        .from("survey_responses")
        .upsert(
          {
            survey_id: survey.id,
            profile_id: student.private_profile_id,
            response: { q1: answer },
            is_submitted: false,
            ...draft
          },
          { onConflict: "survey_id,profile_id" }
        )
        .select("response")
        .single();
      if (error) throw new Error(error.message);
      return (data.response as { q1?: string }).q1;
    };

    // The leave request (count 2) commits first; the older autosave (count 1) lands after it.
    expect(await write("newest, sent on leave", { draft_session: pageSession, draft_seq: 2 })).toBe(
      "newest, sent on leave"
    );
    // The late write succeeds, but the row and the reply keep the newer answers.
    expect(await write("older, landed late", { draft_session: pageSession, draft_seq: 1 })).toBe(
      "newest, sent on leave"
    );
    expect(await storedResponse(survey.id)).toEqual({ q1: "newest, sent on leave", is_submitted: false });
    // A write at the same count is written (the trigger compares with <, not <=). A distinct
    // answer shows it was written, not dropped.
    expect(await write("same count, written", { draft_session: pageSession, draft_seq: 2 })).toBe(
      "same count, written"
    );
    expect(await storedResponse(survey.id)).toEqual({ q1: "same count, written", is_submitted: false });
    expect(await write("edited after returning", { draft_session: pageSession, draft_seq: 3 })).toBe(
      "edited after returning"
    );
    // Another session (a reload, another tab or device) is never compared, nor is an untagged write.
    expect(await write("from another tab", { draft_session: otherSession, draft_seq: 1 })).toBe("from another tab");
    expect(await write("untagged", {})).toBe("untagged");
  });

  // Every value left in localStorage and sessionStorage. The write recorder only sees setItem calls,
  // so this also catches a value stored by property assignment (localStorage.key = answer).
  const storedInBrowser = async (page: Page) =>
    page.evaluate(() =>
      [localStorage, sessionStorage].flatMap((storage) =>
        Array.from({ length: storage.length }, (_, index) => {
          const key = storage.key(index) ?? "";
          return `${key}=${storage.getItem(key) ?? ""}`;
        })
      )
    );

  // Records every write the page makes to localStorage, sessionStorage, IndexedDB, the Cache API
  // and document.cookie, across reloads, so a test can check that no answer was kept in the browser.
  const recordBrowserStorageWrites = async (page: Page) => {
    const writes: string[] = [];
    await page.exposeFunction("__recordBrowserStorageWrite", (entry: string) => {
      writes.push(entry);
    });
    await page.addInitScript(() => {
      const pendingRecords: Promise<void>[] = [];
      const record = (kind: string, detail: unknown): Promise<void> => {
        let text: string;
        try {
          text = typeof detail === "string" ? detail : JSON.stringify(detail);
        } catch {
          text = String(detail);
        }
        const done = (window as unknown as { __recordBrowserStorageWrite: (entry: string) => Promise<void> })
          .__recordBrowserStorageWrite(`${kind} ${text}`)
          .catch(() => {});
        pendingRecords.push(done);
        return done;
      };
      const requestUrl = (request: RequestInfo | URL): string => {
        if (typeof request === "string") return request;
        if (request instanceof URL) return request.href;
        if (request instanceof Request) return request.url;
        return String(request);
      };
      (window as unknown as { __drainBrowserStorageWrites: () => Promise<void> }).__drainBrowserStorageWrites =
        async () => {
          // Nested Cache API recordings may append after a snapshot is taken, so keep
          // draining until a full wait adds nothing new.
          for (;;) {
            const snapshot = pendingRecords.length;
            await Promise.all(pendingRecords.slice());
            if (pendingRecords.length === snapshot) return;
          }
        };
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key: string, value: string) {
        record(this === window.sessionStorage ? "sessionStorage" : "localStorage", `${key}=${value}`);
        return setItem.call(this, key, value);
      };
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name: string, version?: number) {
        record("indexedDB.open", name);
        return version === undefined ? open.call(this, name) : open.call(this, name, version);
      };
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
        record("indexedDB.put", value);
        return put.call(this, value, key);
      };
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (value: unknown, key?: IDBValidKey) {
        record("indexedDB.add", value);
        return add.call(this, value, key);
      };
      if (typeof CacheStorage !== "undefined") {
        const cacheOpen = CacheStorage.prototype.open;
        CacheStorage.prototype.open = function (cacheName: string) {
          record("caches.open", cacheName);
          return cacheOpen.call(this, cacheName).then((cache) => {
            const put = cache.put.bind(cache);
            cache.put = (request, response) => {
              const url = requestUrl(request);
              const recording = response
                .clone()
                .text()
                .then((text) => record("caches.put", { url, body: text }))
                .catch(() => record("caches.put", { url, body: "[unreadable]" }));
              pendingRecords.push(recording);
              return put(request, response);
            };
            const add = cache.add.bind(cache);
            cache.add = async (request) => {
              record("caches.add", requestUrl(request));
              return add(request);
            };
            const addAll = cache.addAll.bind(cache);
            cache.addAll = async (requests) => {
              for (const request of requests) record("caches.addAll", requestUrl(request));
              return addAll(requests);
            };
            return cache;
          });
        };
      }
      const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
      if (cookie?.get && cookie.set) {
        const { get, set } = cookie;
        Object.defineProperty(Document.prototype, "cookie", {
          configurable: true,
          get() {
            return get.call(this);
          },
          set(value: string) {
            record("cookie", value);
            set.call(this, value);
          }
        });
      }
    });
    // Wait for every in-flight Cache API body read (and other async records) to reach
    // `__recordBrowserStorageWrite` before asserting.
    const drainStorageWrites = async () => {
      await page.evaluate(async () => {
        const drain = (window as unknown as { __drainBrowserStorageWrites?: () => Promise<void> })
          .__drainBrowserStorageWrites;
        if (drain) await drain();
      });
    };
    return { writes, drainStorageWrites };
  };

  test("an answer typed right before a reload is stored and shown after the reload", async ({ page }) => {
    const survey = await seedSurvey("Fast Reload Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    const { writes: storageWrites, drainStorageWrites } = await recordBrowserStorageWrites(page);
    await page.clock.install();

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toBeEditable();

    // Stop the page's timers, so the 1 s autosave debounce cannot fire before the reload.
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await input.fill("Typed right before reload");
    // The shared fixture routes avatar images, and any page.route puts every request through
    // Playwright's interception. A keepalive request sent while the page unloads then sits paused
    // until the page closes, which a browser without a test harness doesn't do. Drop the routes so
    // the reload behaves like a real one.
    await page.unrouteAll({ behavior: "wait" });
    await page.reload();
    await page.clock.resume();

    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Typed right before reload", is_submitted: false });
    await expect(page.getByRole("textbox", { name: "Question 1" })).toHaveValue("Typed right before reload");
    await drainStorageWrites();
    expect(storageWrites.filter((write) => write.includes("Typed right before reload"))).toEqual([]);
    expect((await storedInBrowser(page)).filter((entry) => entry.includes("Typed right before reload"))).toEqual([]);
  });

  test("an answer given offline is saved after reconnecting, and the page says which", async ({ page }) => {
    const survey = await seedSurvey("Offline Answer Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    const { writes: storageWrites, drainStorageWrites } = await recordBrowserStorageWrites(page);

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toBeEditable();
    // Set on this document only: a reload would clear it.
    await page.evaluate(() => {
      (window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
    });

    await page.context().setOffline(true);
    await input.fill("Answered while offline");
    await expect(page.getByRole("status").filter({ hasText: OFFLINE_STATUS })).toBeVisible();
    expect(await storedResponse(survey.id)).toBeNull();

    await page.context().setOffline(false);
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 15_000 })
      .toEqual({ q1: "Answered while offline", is_submitted: false });
    await expect(page.getByRole("status").filter({ hasText: exactly(SAVED_STATUS) })).toBeVisible();
    await expect(page.getByText(OFFLINE_STATUS)).toHaveCount(0);
    // Saved without a reload: the marker set on this document is still there.
    const sameDocument = await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument);
    expect(sameDocument).toBe(true);
    await drainStorageWrites();
    expect(storageWrites.filter((write) => write.includes("Answered while offline"))).toEqual([]);
    expect((await storedInBrowser(page)).filter((entry) => entry.includes("Answered while offline"))).toEqual([]);
  });

  test("a Complete that fails offline keeps the form, and succeeds once back online", async ({ page }) => {
    const survey = await seedSurvey("Offline Complete Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await input.fill("Answer before going offline");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Answer before going offline", is_submitted: false });

    await page.context().setOffline(true);
    await page.getByRole("button", { name: "Complete" }).click();

    // Back in the form with the answers, not on the thank-you screen, and told what happened.
    await expect(input).toHaveValue("Answer before going offline");
    await expect(input).toBeEditable();
    await expect(page.getByRole("alert").filter({ hasText: "Your survey wasn't submitted" })).toBeVisible();
    // SurveyJS's own "Submitting your answers…" notice goes with the thank-you screen. Checked once,
    // not waited for: SurveyJS hides it by itself 2 s after showing it.
    expect(await page.getByRole("alert").filter({ hasText: "Submitting your answers…" }).isVisible()).toBe(false);

    // The answers keep autosaving as a draft while the student is back in the form.
    await input.fill("Changed after the failed Complete");
    await expect(page.getByRole("status").filter({ hasText: OFFLINE_STATUS })).toBeVisible();
    await page.context().setOffline(false);
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 15_000 })
      .toEqual({ q1: "Changed after the failed Complete", is_submitted: false });

    await page.getByRole("button", { name: "Complete" }).click();
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 15_000 });
    await expect
      .poll(() => storedResponse(survey.id))
      .toEqual({ q1: "Changed after the failed Complete", is_submitted: true });
  });

  test("a Complete the server refuses keeps the form, and can be pressed again", async ({ page }) => {
    const survey = await seedSurvey("Server Error Complete Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    // The first submit gets a 500 from the server; everything else goes through.
    let refusedSubmit = false;
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      const body = route.request().postDataJSON() as { is_submitted?: boolean } | null;
      if (route.request().method() !== "POST" || !body?.is_submitted || refusedSubmit) return route.fallback();
      refusedSubmit = true;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "XX000", message: "internal error", details: null, hint: null })
      });
    });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await input.fill("Answer before a server error");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Answer before a server error", is_submitted: false });
    await page.getByRole("button", { name: "Complete" }).click();

    await expect(page.getByRole("alert").filter({ hasText: "Your survey wasn't submitted" })).toBeVisible();
    await expect(input).toHaveValue("Answer before a server error");
    await expect(input).toBeEditable();
    expect(await storedResponse(survey.id)).toEqual({ q1: "Answer before a server error", is_submitted: false });

    await page.getByRole("button", { name: "Complete" }).click();
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 15_000 });
    await expect
      .poll(() => storedResponse(survey.id))
      .toEqual({ q1: "Answer before a server error", is_submitted: true });
  });

  test("a failed Complete after editing a preloaded draft keeps and saves the typed answers", async ({ page }) => {
    const survey = await seedSurvey("Failed Complete Keeps Typed Answers Survey");
    // Draft A is already on the form. Typing B and failing Complete must not restore A into the
    // model (or into the recovery save) while the submit is in flight as read-only.
    const { error: seedError } = await supabase.from("survey_responses").insert({
      survey_id: survey.id,
      profile_id: student.private_profile_id,
      response: { q1: "Preloaded draft A" },
      is_submitted: false
    });
    if (seedError) throw new Error(`Failed to seed the response: ${seedError.message}`);
    await loginAsUser(page, student, course, true, { navigateTo: false });
    let releaseSubmit = () => {};
    const submitReleased = new Promise<void>((resolve) => {
      releaseSubmit = () => resolve();
    });
    let refusedSubmit = false;
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      const body = route.request().postDataJSON() as { is_submitted?: boolean } | null;
      if (route.request().method() !== "POST" || !body?.is_submitted || refusedSubmit) return route.fallback();
      refusedSubmit = true;
      // Hold the 500 until the test has checked the form under the submit lock.
      await submitReleased;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "XX000", message: "internal error", details: null, hint: null })
      });
    });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toHaveValue("Preloaded draft A");
    await input.fill("Typed B after draft");
    await page.getByRole("button", { name: "Complete" }).click();

    // While the refused submit is held, the form still shows the typed answer
    // (includeHidden: SurveyJS may already be on its thank-you screen).
    await expect(page.getByRole("alert").filter({ hasText: "Submitting your answers…" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Question 1", includeHidden: true })).toHaveValue(
      "Typed B after draft"
    );
    releaseSubmit();

    await expect(page.getByRole("alert").filter({ hasText: "Your survey wasn't submitted" })).toBeVisible();
    await expect(input).toHaveValue("Typed B after draft");
    await expect(input).toBeEditable();
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Typed B after draft", is_submitted: false });
  });

  // Holds the first draft upsert forever: the request is sent but never gets a response.
  const neverAnswerFirstWrite = async (page: Page) => {
    let writes = 0;
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      writes += 1;
      if (writes === 1) return;
      await route.fallback();
    });
    return () => writes;
  };

  test("a save that never gets a response does not hold up later saves", async ({ page }) => {
    // The stuck request is only given up on after the page's 10 s save time limit.
    test.setTimeout(90_000);
    const survey = await seedSurvey("Stuck Save Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    const writesSent = await neverAnswerFirstWrite(page);

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await input.fill("First answer");
    await expect.poll(writesSent, { timeout: 10_000 }).toBe(1);
    await input.fill("Second answer");

    await expect
      .poll(() => storedResponse(survey.id), { timeout: 30_000 })
      .toEqual({ q1: "Second answer", is_submitted: false });
  });

  test("a save that never gets a response does not hold up Complete", async ({ page }) => {
    test.setTimeout(90_000);
    const survey = await seedSurvey("Stuck Save Complete Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    const writesSent = await neverAnswerFirstWrite(page);

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    await page.getByRole("textbox", { name: "Question 1" }).fill("Answer behind a stuck save");
    await expect.poll(writesSent, { timeout: 10_000 }).toBe(1);
    await page.getByRole("button", { name: "Complete" }).click();

    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 30_000 });
    await expect
      .poll(() => storedResponse(survey.id))
      .toEqual({ q1: "Answer behind a stuck save", is_submitted: true });
  });

  test("an answer typed while an earlier save is still on its way is stored when the student reloads", async ({
    page,
    browserName
  }) => {
    test.skip(browserName !== "chromium", "Holds the first save with the Chrome DevTools Protocol");
    const survey = await seedSurvey("Reload Behind Slow Save Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    // The first save has to stay unanswered through the reload. A page.route would also hold up
    // the keepalive request sent while the page unloads (see the fast-reload test), and removing
    // it releases the held request. So hold that one request with the DevTools Protocol and let
    // every other request through.
    await page.unrouteAll({ behavior: "wait" });
    const cdp = await page.context().newCDPSession(page);
    let writes = 0;
    cdp.on("Fetch.requestPaused", (event) => {
      if (event.request.method === "POST" && ++writes === 1) return;
      void cdp.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
    });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/rest/v1/survey_responses*" }] });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await input.fill("First answer");
    await expect.poll(() => writes, { timeout: 10_000 }).toBe(1);
    // The first save is still waiting for the server when the student types more and reloads.
    await input.fill("Typed while the first save was on its way");
    await page.reload();

    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Typed while the first save was on its way", is_submitted: false });
    await expect(page.getByRole("textbox", { name: "Question 1" })).toHaveValue(
      "Typed while the first save was on its way"
    );
  });

  // The submit upsert reaches the server, but its response never comes back to the page.
  const loseTheSubmitResponse = async (page: Page) => {
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      const body = route.request().postDataJSON() as { is_submitted?: boolean } | null;
      if (route.request().method() !== "POST" || !body?.is_submitted) return route.fallback();
      await route.fetch();
    });
  };

  test("a Complete that reaches the database but gets no answer back is reported as submitted", async ({ page }) => {
    // The page gives up on the submit after its 10 s limit, then has to find out what happened.
    test.setTimeout(90_000);
    const survey = await seedSurvey("Lost Answer Complete Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    await loseTheSubmitResponse(page);

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    await page.getByRole("textbox", { name: "Question 1" }).fill("Submitted, answer lost");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Submitted, answer lost", is_submitted: false });
    await page.getByRole("button", { name: "Complete" }).click();

    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 30_000 });
    expect(await storedResponse(survey.id)).toEqual({ q1: "Submitted, answer lost", is_submitted: true });
  });

  test("a Complete whose answer is lost counts as submitted when the student's clock runs ahead", async ({ page }) => {
    test.setTimeout(90_000);
    const survey = await seedSurvey("Fast Clock Complete Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    // The student's computer clock is two minutes ahead of the server's. The database stamps
    // submitted_at itself on the first submit, so the two clocks disagree about when it happened.
    await page.clock.install({ time: new Date(Date.now() + 2 * 60_000) });
    await loseTheSubmitResponse(page);

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    await page.getByRole("textbox", { name: "Question 1" }).fill("Submitted with a fast clock");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Submitted with a fast clock", is_submitted: false });
    await page.getByRole("button", { name: "Complete" }).click();

    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 30_000 });
    expect(await storedResponse(survey.id)).toEqual({ q1: "Submitted with a fast clock", is_submitted: true });
  });

  test("a Complete whose reply is lost to a dropped connection is reported as submitted", async ({ page }) => {
    const survey = await seedSurvey("Dropped Connection Complete Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    // The submit reaches the database, then the connection is reset before the reply gets back.
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      const body = route.request().postDataJSON() as { is_submitted?: boolean } | null;
      if (route.request().method() !== "POST" || !body?.is_submitted) return route.fallback();
      await route.fetch();
      await route.abort("connectionreset");
    });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    await page.getByRole("textbox", { name: "Question 1" }).fill("Submitted, then the connection dropped");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Submitted, then the connection dropped", is_submitted: false });
    await page.getByRole("button", { name: "Complete" }).click();

    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 15_000 });
    expect(await storedResponse(survey.id)).toEqual({
      q1: "Submitted, then the connection dropped",
      is_submitted: true
    });
  });

  test("a Complete whose reply is lost as the network drops shows as submitted once the network is back", async ({
    page
  }) => {
    const survey = await seedSurvey("Network Drop Complete Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    // The submit reaches the database, then the network goes down before the reply gets back.
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      const body = route.request().postDataJSON() as { is_submitted?: boolean } | null;
      if (route.request().method() !== "POST" || !body?.is_submitted) return route.fallback();
      await route.fetch();
      await page.context().setOffline(true);
      await route.abort("internetdisconnected");
    });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await input.fill("Submitted as the network dropped");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Submitted as the network dropped", is_submitted: false });
    await page.getByRole("button", { name: "Complete" }).click();
    // Offline, the page can't find out whether the submit got through, so it doesn't say either way.
    const unsure = page.getByRole("alert").filter({ hasText: "Your survey may not have been submitted" });
    await expect(unsure).toBeVisible();

    await page.context().setOffline(false);
    await expect(page.getByText("This survey has been submitted and cannot be edited.")).toBeVisible({
      timeout: 15_000
    });
    await expect(input).not.toBeEditable();
    await expect(unsure).toHaveCount(0);
    expect(await storedResponse(survey.id)).toEqual({ q1: "Submitted as the network dropped", is_submitted: true });
  });

  // Opens the survey in a second tab of the same browser and submits it there.
  const submitInAnotherTab = async (page: Page, surveyId: string, expectedAnswer: string) => {
    const otherTab = await page.context().newPage();
    await otherTab.goto(`/course/${course.id}/surveys/${surveyId}`);
    await expect(otherTab.getByRole("textbox", { name: "Question 1" })).toHaveValue(expectedAnswer);
    await otherTab.getByRole("button", { name: "Complete" }).click();
    await expect(otherTab).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 15_000 });
    await otherTab.close();
  };

  test("an answer typed after the survey was submitted in another tab shows the survey as submitted", async ({
    page
  }) => {
    const survey = await seedSurvey("Submitted In Another Tab Survey");
    // Preload the draft so the first tab applies that JSON before the other tab submits the same
    // answers. A failure to restore an unchanged preloaded draft would leave the rejected edit on
    // screen when the form locks.
    const { error: seedError } = await supabase.from("survey_responses").insert({
      survey_id: survey.id,
      profile_id: student.private_profile_id,
      response: { q1: "Answer from the first tab" },
      is_submitted: false
    });
    if (seedError) throw new Error(`Failed to seed the response: ${seedError.message}`);
    await loginAsUser(page, student, course, true, { navigateTo: false });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toHaveValue("Answer from the first tab");
    await submitInAnotherTab(page, survey.id, "Answer from the first tab");

    // The first tab still shows the form. Editing it again can't change the submitted response.
    await input.fill("Typed after the other tab submitted");
    await expect(page.getByText("This survey has been submitted and cannot be edited.")).toBeVisible({
      timeout: 15_000
    });
    await expect(input).toHaveValue("Answer from the first tab");
    await expect(input).not.toBeEditable();
    expect(await storedResponse(survey.id)).toEqual({ q1: "Answer from the first tab", is_submitted: true });
  });

  test("on a survey that allows editing, an answer typed after another tab submitted is saved into the submission", async ({
    page
  }) => {
    const survey = await seedSurvey("Editable Submitted In Another Tab Survey", { allowResponseEditing: true });
    await loginAsUser(page, student, course, true, { navigateTo: false });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await input.fill("Answer from the first tab");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Answer from the first tab", is_submitted: false });
    await submitInAnotherTab(page, survey.id, "Answer from the first tab");

    await input.fill("Edited after the other tab submitted");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 15_000 })
      .toEqual({ q1: "Edited after the other tab submitted", is_submitted: true });
    await expect(page.getByRole("status").filter({ hasText: exactly(SAVED_STATUS) })).toBeVisible();
    await expect(page.getByText("You can edit your response since editing is allowed for this survey.")).toBeVisible();
    await expect(input).toBeEditable();
  });

  test("an edit to a submitted response on a survey closed since the page loaded says the survey no longer accepts changes", async ({
    page
  }) => {
    const survey = await seedSurvey("Closed After Submit Survey", { allowResponseEditing: true });
    const { error: seedError } = await supabase.from("survey_responses").insert({
      survey_id: survey.id,
      profile_id: student.private_profile_id,
      response: { q1: "Submitted answer" },
      is_submitted: true
    });
    if (seedError) throw new Error(`Failed to seed the response: ${seedError.message}`);
    await loginAsUser(page, student, course, true, { navigateTo: false });
    let responseWrites = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("/rest/v1/survey_responses")) responseWrites += 1;
    });
    await page.clock.install();

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toHaveValue("Submitted answer");
    await expect(input).toBeEditable();
    // Every text the save status shows, in order, and every toast, as a screen reader would hear them.
    await page.evaluate(
      ({ statusTexts, closedUnsavedStatus }) => {
        const seen = { statuses: [] as string[], toasts: [] as string[] };
        (window as unknown as { __seen: typeof seen }).__seen = seen;
        const toastsSeen = new WeakSet<Element>();
        new MutationObserver(() => {
          const shown = Array.from(document.querySelectorAll('[role="status"]'))
            .map((element) => element.textContent ?? "")
            .map(
              (text) =>
                statusTexts.find((candidate) => text === candidate) ??
                (text.includes(closedUnsavedStatus) ? closedUnsavedStatus : undefined)
            )
            .find((match): match is string => Boolean(match));
          if (shown && seen.statuses[seen.statuses.length - 1] !== shown) seen.statuses.push(shown);
          for (const toast of document.querySelectorAll('[data-scope="toast"][data-part="root"]')) {
            if (toastsSeen.has(toast) || !toast.textContent) continue;
            toastsSeen.add(toast);
            seen.toasts.push(toast.textContent);
          }
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      },
      {
        statusTexts: [
          "Saving…",
          SAVED_STATUS,
          OFFLINE_STATUS,
          "Not saved yet. Retrying…",
          "Your latest answers aren't saved.",
          REFUSED_STATUS
        ],
        closedUnsavedStatus: CLOSED_UNSAVED_STATUS
      }
    );
    const seenSoFar = () =>
      page.evaluate(() => (window as unknown as { __seen: { statuses: string[]; toasts: string[] } }).__seen);

    // The instructor closes the survey while the student has it open. The page still shows it and
    // lets the student type, but the database refuses any change to the response now; on 42501 the
    // page confirms the survey is closed, locks the form read-only, and shows the closed warning.
    const { error: closeError } = await supabase.from("surveys").update({ status: "closed" }).eq("id", survey.id);
    if (closeError) throw new Error(`Failed to close the survey: ${closeError.message}`);
    await input.fill("Edited after the survey closed");

    await expect(page.getByRole("status").filter({ hasText: CLOSED_UNSAVED_STATUS })).toBeVisible({
      timeout: 30_000
    });
    await expect(input).not.toBeEditable();
    expect(await seenSoFar()).toEqual({ statuses: ["Saving…", CLOSED_UNSAVED_STATUS], toasts: [] });
    // Sending the same answers again would only be refused again, so nothing more goes out, even
    // past the 1 s delay before a first retry.
    await page.clock.runFor(1_100);
    expect(await seenSoFar()).toEqual({ statuses: ["Saving…", CLOSED_UNSAVED_STATUS], toasts: [] });
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    expect(await storedResponse(survey.id)).toEqual({ q1: "Submitted answer", is_submitted: true });
    expect(responseWrites).toBe(1);
  });

  test("an edit to a submitted response when response editing is disabled since the page loaded says the survey no longer accepts changes", async ({
    page
  }) => {
    const survey = await seedSurvey("Editing Disabled After Submit Survey", { allowResponseEditing: true });
    const { error: seedError } = await supabase.from("survey_responses").insert({
      survey_id: survey.id,
      profile_id: student.private_profile_id,
      response: { q1: "Submitted answer" },
      is_submitted: true
    });
    if (seedError) throw new Error(`Failed to seed the response: ${seedError.message}`);
    await loginAsUser(page, student, course, true, { navigateTo: false });
    let responseWrites = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("/rest/v1/survey_responses")) responseWrites += 1;
    });
    await page.clock.install();

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toHaveValue("Submitted answer");
    await expect(input).toBeEditable();
    await page.evaluate(
      (statusTexts) => {
        const seen = { statuses: [] as string[], toasts: [] as string[] };
        (window as unknown as { __seen: typeof seen }).__seen = seen;
        const toastsSeen = new WeakSet<Element>();
        new MutationObserver(() => {
          const shown = Array.from(document.querySelectorAll('[role="status"]'))
            .map((element) => element.textContent ?? "")
            .find((text) => statusTexts.includes(text));
          if (shown && seen.statuses[seen.statuses.length - 1] !== shown) seen.statuses.push(shown);
          for (const toast of document.querySelectorAll('[data-scope="toast"][data-part="root"]')) {
            if (toastsSeen.has(toast) || !toast.textContent) continue;
            toastsSeen.add(toast);
            seen.toasts.push(toast.textContent);
          }
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      },
      [
        "Saving…",
        SAVED_STATUS,
        OFFLINE_STATUS,
        "Not saved yet. Retrying…",
        "Your latest answers aren't saved.",
        REFUSED_STATUS
      ]
    );
    const seenSoFar = () =>
      page.evaluate(() => (window as unknown as { __seen: { statuses: string[]; toasts: string[] } }).__seen);

    const { error: disableEditError } = await supabase
      .from("surveys")
      .update({ allow_response_editing: false })
      .eq("id", survey.id);
    if (disableEditError) throw new Error(`Failed to disable editing: ${disableEditError.message}`);
    await input.fill("Edited after editing disabled");

    await expect(page.getByRole("status").filter({ hasText: "answers aren't saved." })).toBeVisible({
      timeout: 30_000
    });
    expect(await seenSoFar()).toEqual({ statuses: ["Saving…", REFUSED_STATUS], toasts: [] });
    await page.clock.runFor(1_100);
    expect(await seenSoFar()).toEqual({ statuses: ["Saving…", REFUSED_STATUS], toasts: [] });
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    expect(await storedResponse(survey.id)).toEqual({ q1: "Submitted answer", is_submitted: true });
    expect(responseWrites).toBe(1);
  });

  test("pressing Try again moves keyboard focus to the save status", async ({ page }) => {
    // The retries have to run out first: about 15 s.
    test.setTimeout(90_000);
    const survey = await seedSurvey("Try Again Focus Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    let serverDown = true;
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      if (route.request().method() !== "POST" || !serverDown) return route.fallback();
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
    });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    await page.getByRole("textbox", { name: "Question 1" }).fill("Saved by Try again");
    const tryAgain = page.getByRole("button", { name: "Try again" });
    await expect(tryAgain).toBeVisible({ timeout: 30_000 });

    serverDown = false;
    await tryAgain.focus();
    await page.keyboard.press("Enter");

    // The button goes away as soon as the status changes, which must not send focus to the body.
    await expect(page.getByRole("status").filter({ hasText: exactly(SAVED_STATUS) })).toBeFocused();
    await expect(tryAgain).toHaveCount(0);
    await expect.poll(() => storedResponse(survey.id)).toEqual({ q1: "Saved by Try again", is_submitted: false });
  });

  test("a Complete that never gets an answer and never reached the database keeps the form", async ({ page }) => {
    test.setTimeout(90_000);
    const survey = await seedSurvey("Unanswered Complete Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    // The submit is held and never sent on, so only the draft row with the same answer exists.
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      const body = route.request().postDataJSON() as { is_submitted?: boolean } | null;
      if (route.request().method() !== "POST" || !body?.is_submitted) return route.fallback();
    });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await input.fill("Never submitted");
    await expect
      .poll(() => storedResponse(survey.id), { timeout: 10_000 })
      .toEqual({ q1: "Never submitted", is_submitted: false });
    await page.getByRole("button", { name: "Complete" }).click();

    await expect(page.getByRole("alert").filter({ hasText: "The server took too long to respond." })).toBeVisible({
      timeout: 30_000
    });
    await expect(input).toHaveValue("Never submitted");
    await expect(input).toBeEditable();
    expect(await storedResponse(survey.id)).toEqual({ q1: "Never submitted", is_submitted: false });
  });

  test("when the saved answers can't be loaded, the page says new answers can't be saved", async ({ page }) => {
    const survey = await seedSurvey("Unreadable Response Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });
    // Loading the student's response fails. The page can't tell a draft from a submitted response
    // then, so it saves nothing, and the student has to be told.
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      const request = route.request();
      if (request.method() !== "GET" || !request.url().includes(`survey_id=eq.${survey.id}`)) return route.fallback();
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ code: "XX000", message: "internal error", details: null, hint: null })
      });
    });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toBeEditable();
    await input.fill("Typed when the saved answers didn't load");

    await expect(page.getByRole("status").filter({ hasText: UNSAVABLE_STATUS })).toBeVisible();
    expect(await storedResponse(survey.id)).toBeNull();
  });

  test("the save status changes when a save starts and when it lands, not on every keystroke", async ({ page }) => {
    const survey = await seedSurvey("Status Per Save Survey");
    await loginAsUser(page, student, course, true, { navigateTo: false });

    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toBeEditable();
    // Every text the save status shows, in order, as a screen reader would hear it.
    await page.evaluate(
      (statusTexts) => {
        const seen: string[] = [];
        (window as unknown as { __saveStatusTexts: string[] }).__saveStatusTexts = seen;
        new MutationObserver(() => {
          const shown = Array.from(document.querySelectorAll('[role="status"]'))
            .map((element) => element.textContent ?? "")
            .find((text) => statusTexts.includes(text));
          if (shown && seen[seen.length - 1] !== shown) seen.push(shown);
        }).observe(document.body, { subtree: true, childList: true, characterData: true });
      },
      ["Saving…", SAVED_STATUS, OFFLINE_STATUS, "Not saved yet. Retrying…", "Your latest answers aren't saved."]
    );

    await input.pressSequentially("One key at a time", { delay: 40 });
    await expect(page.getByRole("status").filter({ hasText: exactly(SAVED_STATUS) })).toBeVisible();
    const seen = await page.evaluate(() => (window as unknown as { __saveStatusTexts: string[] }).__saveStatusTexts);
    expect(seen).toEqual(["Saving…", SAVED_STATUS]);
  });

  for (const colorScheme of ["light", "dark"] as const) {
    test(`the save status meets text contrast in ${colorScheme} mode`, async ({ page }) => {
      test.setTimeout(90_000);
      const survey = await seedSurvey(`Status Contrast Survey (${colorScheme})`);
      await loginAsUser(page, student, course, true, { navigateTo: false });
      await page.emulateMedia({ colorScheme });

      await page.goto(`/course/${course.id}/surveys/${survey.id}`);
      await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${colorScheme}\\b`));
      const input = page.getByRole("textbox", { name: "Question 1" });

      const expectReadable = async (text: string) => {
        const status = page.getByRole("status").filter({ hasText: exactly(text) });
        await expect(status).toBeVisible({ timeout: 30_000 });
        await status.evaluate((element) => element.setAttribute("data-save-status-under-test", ""));
        // @axe-core/playwright types against playwright-core's Page, as in axeStudentA11y.ts.
        const results = await new AxeBuilder({ page: page as unknown as PlaywrightCorePage })
          .include("[data-save-status-under-test]")
          .withRules(["color-contrast"])
          .analyze();
        await status.evaluate((element) => element.removeAttribute("data-save-status-under-test"));
        expect(results.violations, `"${text}" in ${colorScheme} mode`).toEqual([]);
        expect(results.incomplete, `"${text}" in ${colorScheme} mode`).toEqual([]);
        expect(results.passes.map((rule) => rule.id)).toContain("color-contrast");
      };

      await input.fill("Saved answer");
      await expectReadable(SAVED_STATUS);

      await page.context().setOffline(true);
      await input.fill("Offline answer");
      await expectReadable(OFFLINE_STATUS);
      await page.context().setOffline(false);
      await expectReadable(SAVED_STATUS);

      // Every draft save now fails, so the retries run out.
      await page.route("**/rest/v1/survey_responses*", async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
      });
      await input.fill("Answer the server keeps refusing");
      await expectReadable("Not saved yet. Retrying…");
      await expectReadable("Your latest answers aren't saved.");
    });
  }
});
