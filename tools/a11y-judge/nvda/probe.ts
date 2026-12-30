/**
 * Typing-latency and focus probe for the real-NVDA lane.
 *
 * Answers one question the replay suite cannot: when typed text is missing or
 * late, is the page slow or is the rig slow? It types into a plain HTML page
 * and into the app's own forms, by three routes, and times each one:
 *
 *   user   quick-nav to the edit field, Enter, type. What an NVDA user does.
 *   host   element.focus() from the page, then type. What the type ladder does.
 *   paste  element.focus() from the page, then Control+V.
 *
 * In-page listeners record how long each input event waited for the main
 * thread, which separates a busy page from late keystrokes. It also walks the
 * floating help-request card and the discussion reply box, and logs what NVDA
 * said and when. Diagnostic only: it reports, and never fails a run.
 */
import fs from "node:fs";
import path from "node:path";
import { ChromeHost } from "./chromeHost";
import { NvdaHarness } from "./nvdaHarness";
import { settlePage, waitForPageReady } from "./ready";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TEXT = "Ada Lovelace";
const TRIALS = 3;
const LAND_TIMEOUT_MS = 8_000;

const PLAIN_PAGE =
  "data:text/html," +
  encodeURIComponent(
    `<!doctype html><html lang="en"><title>Plain probe page</title><main id="main-content" tabindex="-1">` +
      `<h1>Plain probe page</h1><h2>What is your name?</h2><input aria-label="Your name"><p>After</p></main></html>`
  );

const INSTRUMENT_JS = `(() => {
  window.__probe = { keys: 0, inputs: 0, maxDelay: 0, longTasks: 0, longTaskMs: 0 };
  if (!window.__probeOn) {
    window.__probeOn = true;
    const seen = (kind) => (e) => {
      window.__probe[kind]++;
      window.__probe.maxDelay = Math.max(window.__probe.maxDelay, Math.round(performance.now() - e.timeStamp));
    };
    addEventListener("keydown", seen("keys"), true);
    addEventListener("input", seen("inputs"), true);
    try {
      new PerformanceObserver((l) => {
        for (const t of l.getEntries()) { window.__probe.longTasks++; window.__probe.longTaskMs += Math.round(t.duration); }
      }).observe({ type: "longtask" });
    } catch {}
  }
  return "ok";
})()`;

const readJs = (selector: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  const a = document.activeElement;
  return JSON.stringify({ value: el ? el.value : null, focused: a === el, pageHasKeyboard: document.hasFocus(), active: a ? a.tagName + "[" + (a.getAttribute("aria-label") || "") + "]" : "none", ...window.__probe });
})()`;

const clearJs = (selector: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return "missing";
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, "");
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.blur();
  const main = document.querySelector("#main-content, main");
  if (main) { main.setAttribute("tabindex", "-1"); main.focus(); }
  return "ok";
})()`;

export async function main(): Promise<void> {
  const baseUrl = process.env.BASE_URL!.replace(/\/$/, "");
  const runId = process.env.A11Y_NVDA_RUN_ID ?? "local";
  const { nvda } = await import("@guidepup/guidepup");
  const { seedAgentPages } = await import("../../../tests/e2e/a11yAgentSeeding");
  const { loginWithNvda, focusMainContent, seedTimezonePreference } = await import("./login");
  const kc = nvda.keyboardCommands;

  const results: Record<string, unknown>[] = [];
  const log = (row: Record<string, unknown>) => {
    results.push(row);
    console.log(`[probe] ${JSON.stringify(row)}`);
  };

  const seed = await seedAgentPages();
  const chrome = new ChromeHost((failed) => console.log(`[probe] request failed ${JSON.stringify(failed)}`));
  const harness = new NvdaHarness({
    hostEval: (js) => chrome.evalJs(js),
    hostSetClipboard: (text) => chrome.setClipboard(text),
    pageTitle: () => chrome.evalJs("document.title")
  });
  const read = async (selector: string) => JSON.parse((await chrome.evalJs(readJs(selector))) || "{}");

  /** Poll until `done`, and return elapsed ms, or null on timeout. */
  const until = async (done: () => Promise<boolean>, timeoutMs = LAND_TIMEOUT_MS): Promise<number | null> => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await done().catch(() => false)) return Date.now() - started;
      await sleep(25);
    }
    return null;
  };

  const openApp = async (route: string) => {
    await chrome.closeAllWindows();
    await chrome.openUrl(baseUrl + route);
    await seedTimezonePreference(chrome);
    await waitForPageReady(chrome);
    await settlePage(chrome);
    await harness.focusWebArea(focusMainContent(chrome));
  };

  const typingTrials = async (page: string, selector: string, label: RegExp) => {
    for (const route of ["user", "host", "paste"] as const) {
      for (let trial = 1; trial <= TRIALS; trial++) {
        const row: Record<string, unknown> = { page, route, trial };
        try {
          await chrome.evalJs(INSTRUMENT_JS);
          await chrome.evalJs(clearJs(selector));
          await sleep(1_000);
          if (route === "user") {
            await nvda.perform(kc.exitFocusMode, { capture: false });
            // Escape followed at once by Control+Home can reach Windows as
            // Control+Escape, which opens the Start menu and takes the keyboard.
            await sleep(300);
            await nvda.press("Control+Home", { capture: false });
            await sleep(500);
            const hops: string[] = [];
            for (let hop = 0; hop < 8; hop++) {
              await nvda.perform(kc.moveToNextEditField, { capture: "initial" });
              const said = await nvda.lastSpokenPhrase();
              hops.push(said);
              if (label.test(said)) break;
            }
            row.hops = hops;
            await nvda.press("Enter", { capture: false });
          } else {
            await chrome.evalJs(
              `(() => { document.querySelector(${JSON.stringify(selector)}).focus(); return "ok"; })()`
            );
          }
          row.focusMs = await until(async () => (await read(selector)).focused === true, 4_000);
          await sleep(400); // NVDA_FOCUS_SETTLE_MS in the type ladder
          const sent = Date.now();
          if (route === "paste") {
            await chrome.setClipboard(TEXT);
            await nvda.press("Control+v", { capture: false });
          } else {
            await nvda.type(TEXT, { capture: false });
          }
          row.sendMs = Date.now() - sent;
          row.valueOnReturn = (await read(selector)).value;
          row.landedMsAfterReturn = await until(async () => (await read(selector)).value === TEXT);
          Object.assign(row, await read(selector));
          // No keydown reached the page, so another window or the browser's own
          // controls had the keyboard. Name it, then recover for the next trial.
          if (row.keys === 0) {
            await nvda.perform(kc.reportTitle, { capture: true });
            row.windowTitle = await nvda.lastSpokenPhrase();
            await nvda.perform(kc.reportCurrentFocus, { capture: true });
            row.nvdaFocus = await nvda.lastSpokenPhrase();
            await harness.focusWebArea(focusMainContent(chrome));
          }
        } catch (e) {
          row.error = e instanceof Error ? e.message : String(e);
        }
        log(row);
      }
    }
  };

  /** Focus a button by accessible name, press Enter, and record the outcome. */
  const activate = async (step: string, name: string) => {
    const found = await chrome.evalJs(`(() => {
      const b = [...document.querySelectorAll("button")].find((x) => (x.getAttribute("aria-label") || x.textContent || "").trim() === ${JSON.stringify(name)});
      if (!b) return "missing";
      b.focus();
      return "ok";
    })()`);
    await sleep(1_500);
    // Guidepup only logs speech for commands it captures, so both of these must.
    const said = async (command: () => Promise<void>) => {
      const from = (await nvda.spokenPhraseLog()).length;
      await command();
      return (await nvda.spokenPhraseLog()).slice(from);
    };
    const focusSpeech = await said(() => nvda.perform(kc.reportCurrentFocus, { capture: true }));
    const heard = await said(() => nvda.press("Enter", { capture: true }));
    await sleep(1_500);
    const reported = await said(() => nvda.perform(kc.reportCurrentFocus, { capture: true }));
    const focus = await chrome.evalJs(`(() => {
      const a = document.activeElement;
      return a ? a.tagName + " name=" + (a.getAttribute("aria-label") || (a.textContent || "").slice(0, 40)) + " expanded=" + a.getAttribute("aria-expanded") : "none";
    })()`);
    log({ step, name, found, focusSpeech, heard, reported, focus });
  };

  /**
   * Can an NVDA user read submitted code (issue #916)? Three routes: arrow down
   * the page, arrow through the focused Monaco editor, and the plain view behind
   * the "New editor view" switch.
   */
  const codeViewer = async (marker: string) => {
    const heardBy = async (command: () => Promise<void>) => {
      const from = (await nvda.spokenPhraseLog()).length;
      await command();
      return (await nvda.spokenPhraseLog()).slice(from).join(" | ");
    };
    const down = (options: { capture: boolean | "initial" }) => nvda.press("ArrowDown", options);
    const readDown = async (route: string, max: number) => {
      await nvda.perform(kc.exitFocusMode, { capture: false });
      await sleep(300);
      await nvda.press("Control+Home", { capture: false });
      await sleep(500);
      const heard: string[] = [];
      let blanks = 0;
      while (heard.length < max && blanks < 5) {
        const phrase = await heardBy(() => down({ capture: "initial" }));
        heard.push(phrase);
        blanks = phrase === "blank" ? blanks + 1 : 0;
        if (phrase.includes(marker)) break;
      }
      log({ page: "code", route, foundMarker: heard.some((h) => h.includes(marker)), presses: heard.length, heard });
    };
    const editorState = `(() => {
      const t = document.querySelector(".monaco-editor textarea, .monaco-editor .native-edit-context");
      const a = document.activeElement;
      return JSON.stringify({ input: t ? t.tagName + " " + t.getAttribute("aria-label") : null, valueLength: t ? (t.value || t.textContent || "").length : 0, editorFocused: !!t && a === t, active: a ? a.tagName + "[" + (a.getAttribute("aria-label") || "") + "]" : "none" });
    })()`;

    await until(
      async () => (await chrome.evalJs(`String(!!document.querySelector(".monaco-editor .view-line"))`)) === "true",
      30_000
    );
    log({ page: "code", route: "loaded", ...JSON.parse(await chrome.evalJs(editorState)) });
    await readDown("monaco, arrow down the page", 90);

    await nvda.press("Control+Home", { capture: false });
    await sleep(500);
    const hops: string[] = [];
    for (let hop = 0; hop < 8 && !/code viewer/i.test(hops.at(-1) ?? ""); hop++) {
      hops.push(await heardBy(() => nvda.perform(kc.moveToNextEditField, { capture: "initial" })));
    }
    const entered = await heardBy(() => nvda.press("Enter", { capture: true }));
    await sleep(800);
    const lines: string[] = [];
    for (let line = 0; line < 5; line++) lines.push(await heardBy(() => down({ capture: true })));
    log({
      page: "code",
      route: "monaco, arrow in the editor",
      foundMarker: lines.some((l) => l.includes(marker)),
      hops,
      entered,
      lines,
      ...JSON.parse(await chrome.evalJs(editorState))
    });

    // The switch, focused as Tab would, then operated from the keyboard.
    await chrome.evalJs(
      `(() => { const i = [...document.querySelectorAll("label")].find((l) => /new editor view/i.test(l.textContent || ""))?.querySelector("input"); i?.focus(); return String(!!i); })()`
    );
    await sleep(800);
    const announced = await heardBy(() => nvda.perform(kc.reportCurrentFocus, { capture: true }));
    const toggled = await heardBy(() => nvda.press("Space", { capture: true }));
    const switched = await until(
      async () => (await chrome.evalJs(`String(!document.querySelector(".monaco-editor"))`)) === "true",
      15_000
    );
    await sleep(2_000);
    log({ page: "code", route: "view switch", announced, toggled, switchedMs: switched });
    if (switched !== null) await readDown("plain view, arrow down the page", 90);
  };

  const guarded = async (name: string, fn: () => Promise<void>) => {
    // The workflow's task filter also picks probe sections, to keep runs short.
    if (process.env.TASK_FILTER && !name.includes(process.env.TASK_FILTER)) return;
    try {
      await fn();
    } catch (e) {
      log({ section: name, error: e instanceof Error ? e.message : String(e) });
    }
  };

  try {
    await chrome.launch();
    await harness.start();

    await guarded("plain", async () => {
      await chrome.openUrl(PLAIN_PAGE);
      await harness.focusWebArea(focusMainContent(chrome));
      await typingTrials("plain", "input", /your name/i);
    });
    await loginWithNvda(chrome, harness, seed.student, baseUrl);
    await guarded("help-card", async () => {
      await openApp(seed.routes["assignments-list"]);
      await activate("help-card expand", "Expand chat");
      await activate("help-card collapse", "Minimize");
    });
    await guarded("discussion", async () => {
      await openApp(seed.routes["discussion"]);
      await activate("discussion reply", "Reply");
    });
    await guarded("survey", async () => {
      await openApp(seed.routes["survey-taking"]);
      await typingTrials(
        "survey",
        "#main-content input[type=text], #main-content input:not([type])",
        /what is your name/i
      );
    });
    await guarded("submission-files", async () => {
      await openApp(seed.routes["submission-files"]);
      await codeViewer(seed.seedValues.codeMarkerText);
    });
    await guarded("help-request", async () => {
      await openApp(seed.routes["office-hours"]);
      const href = await chrome.evalJs(
        `(() => { const a = [...document.querySelectorAll("a")].find((x) => /\\/office-hours\\/\\d+\\/new/.test(x.href)); return a ? new URL(a.href).pathname : ""; })()`
      );
      if (!href) throw new Error("no new-request link on the office hours page");
      await openApp(href);
      await typingTrials("help-request", "#main-content textarea", /help request description/i);
    });
  } finally {
    await harness.stop();
    await chrome.close();
    const dir = path.join("a11y-nvda-artifacts", runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "probe.json"), JSON.stringify(results, null, 2));
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(`[probe] fatal: ${e instanceof Error ? (e.stack ?? e.message) : e}`);
    process.exit(1);
  }
);
