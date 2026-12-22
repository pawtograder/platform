import { expect } from "../global-setup";
import { argosScreenshot, type ArgosScreenshotOptions } from "@argos-ci/playwright";
import type { Locator, Page } from "@playwright/test";

type VisualScreenshotOptions = ArgosScreenshotOptions & {
  /**
   * Scroll this rubric sidebar region to the top of its scroll container before
   * capture. Pass "Grading Rubric", "Self-Review Rubric", or the full
   * accessible region label.
   */
  stabilizeRubric?: string | RegExp;
  /**
   * Scroll inner scroll containers back to the top-left before capture (default true). Pass false
   * when the test scrolled a container on purpose, e.g. the gradebook scrolled right to show its
   * virtualized columns.
   */
  resetInnerScroll?: boolean;
};

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function waitForFonts(page: Page) {
  await page
    .evaluate(async () => {
      await document.fonts?.ready;
    })
    .catch(() => {
      // Some engines/pages do not expose document.fonts during early failure
      // states. Argos still performs its own stabilization afterwards.
    });
}

async function waitForStableLocator(locator: Locator) {
  let previous: {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null = null;

  for (let i = 0; i < 10; i++) {
    const box = await locator.boundingBox();
    if (!box) {
      await locator.page().waitForTimeout(50);
      continue;
    }
    if (
      previous &&
      Math.abs(previous.x - box.x) < 1 &&
      Math.abs(previous.y - box.y) < 1 &&
      Math.abs(previous.width - box.width) < 1 &&
      Math.abs(previous.height - box.height) < 1
    ) {
      return;
    }
    previous = box;
    await locator.page().waitForTimeout(75);
  }
}

export async function waitForVisualIdle(page: Page) {
  await page.waitForLoadState("domcontentloaded");
  await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => {
    // Realtime/websocket-backed pages do not always reach networkidle. The
    // explicit UI readiness assertions below are the stronger signal.
  });
  await waitForFonts(page);

  // Wait for visible, eagerly-loaded images with a non-empty src to finish loading. Avatars
  // (PersonName -> dicebear <img>) in comment threads load asynchronously; when an avatar's
  // intrinsic size lands it nudges the surrounding layout by ~1px, shifting e.g. the regrade
  // comment box between runs. Skip hidden/display:none nodes (e.g. Chakra Avatar.Image fallback
  // elements) and offscreen loading="lazy" images, which stay `complete === false` and used to
  // burn the full 5s timeout on every capture. Avatar images are the exception: zag's Avatar.Image
  // is `hidden` exactly until its load event fires, so skipping hidden nodes skipped the avatars
  // this wait exists for. Wait on those whenever they have a src. Also wait out the header user
  // menu's "?" fallback, which shows until the viewer's profile loads and then turns into the
  // avatar image. Bounded (5s) and non-fatal.
  await page
    .waitForFunction(
      () => {
        const userMenuAvatar = document.querySelector('[aria-label="Open user menu"] [data-part="fallback"]');
        if (userMenuAvatar && !userMenuAvatar.hasAttribute("hidden") && userMenuAvatar.textContent?.trim() === "?") {
          return false;
        }
        return Array.from(document.images)
          .filter((img) => {
            const src = img.getAttribute("src");
            if (!src) return false;
            if (img.matches('[data-scope="avatar"][data-part="image"]')) return true;
            if (img.loading === "lazy") return false;
            const style = window.getComputedStyle(img);
            return style.display !== "none" && style.visibility !== "hidden";
          })
          .every((img) => img.complete);
      },
      undefined,
      { timeout: 5_000 }
    )
    .catch(() => {
      /* a slow/broken image — proceed rather than block the capture */
    });

  // Async content (rubric checks, regrade status lines, comment threads — all loaded via
  // realtime/TableControllers) can keep growing the page after networkidle resolves. That
  // shifts the full-page screenshot height AND the vertical position of everything below
  // the still-growing region, so the same screenshot differs run-to-run (observed: ±292px
  // page-height swings and ~1px shifts of the regrade comment box). Wait for the document
  // height to stop changing — three consecutive equal samples — before capturing, with an
  // ~8s cap so a genuinely live page can't hang the scan.
  await page
    .evaluate(
      () =>
        new Promise<void>((resolve) => {
          let last = -1;
          let stable = 0;
          let iterations = 0;
          const check = () => {
            const h = document.documentElement.scrollHeight;
            if (h === last) {
              if (++stable >= 3) return resolve();
            } else {
              stable = 0;
              last = h;
            }
            if (++iterations > 40) return resolve();
            setTimeout(check, 200);
          };
          check();
        })
    )
    .catch(() => {
      /* navigation/context race — proceed without the height-settle wait */
    });

  // Code files (components/ui/code-file.tsx) render plain text first, then re-render
  // with @wooorm/starry-night syntax highlighting once it loads asynchronously.
  // Capturing mid-load is not just a per-glyph color diff: the un-highlighted
  // fallback collapses to one character per line (the line content has no settled
  // width yet), which shifts the whole page and yields ~70% full-page diffs. If any
  // code file on the page is still un-highlighted, wait for it to finish before the
  // screenshot. The timeout is generous (30s) because under the full-suite parallel
  // load several workers import the highlighter at once and a single block can take
  // well over 10s to tokenize — the old 10s cap let that broken state through.
  // Bounded + non-fatal: a file with no tokenizable content still flips the flag to
  // "true", and the catch covers pages without code files / offline highlighter loads.
  const codeFiles = page.locator("[data-syntax-highlighted]");
  if ((await codeFiles.count()) > 0) {
    await expect(page.locator('[data-syntax-highlighted="false"]'))
      .toHaveCount(0, { timeout: 30_000 })
      .catch(() => {
        // Highlighter import can fail offline; fall through rather than block the scan.
      });
  }

  // Monaco editor (components/ui/code-file-monaco.tsx) is the default submission code
  // viewer. It dynamic-imports behind a skeleton, then mounts, measures, and tokenizes
  // asynchronously, so a mid-load capture is a blank or half-laid-out pane (the manual-
  // grading score views raced exactly this). When a Monaco editor is present, wait for
  // its lines to render AND colorize — Monaco emits `.mtk*` token spans only once
  // tokenization has run — before capturing. Bounded + non-fatal like the wait above.
  const monacoEditor = page.locator(".monaco-editor");
  if ((await monacoEditor.count()) > 0) {
    await page
      .waitForFunction(
        () => {
          const lines = Array.from(document.querySelectorAll(".monaco-editor .view-lines .view-line"));
          const tokenized = lines.length > 0 && lines.some((line) => line.querySelector('span[class*="mtk"]'));
          // Tokens appear before Monaco has measured its container. Mid-layout the editor is
          // ~0px wide and word-wraps one character per line, so also require every editor to
          // have a real width.
          const editors = Array.from(document.querySelectorAll<HTMLElement>(".monaco-editor"));
          const laidOut = editors.every((editor) => editor.getBoundingClientRect().width > 200);
          return tokenized && laidOut;
        },
        undefined,
        { timeout: 30_000, polling: 200 }
      )
      .catch(() => {
        // Empty/untokenizable file or Monaco failed to load — proceed rather than block.
      });

    // In WebKit the overview ruler (the 14px canvas right of the minimap) is left blank on about
    // half of page loads: the canvas has its size but no pixels, and Monaco does not repaint it on
    // its own (still blank after 6s). One forced full render paints it, matching the baseline.
    // `window.monaco` is the AMD global the code viewer's loader sets. Editors that bundle Monaco
    // (RepoFileEditor) don't expose it and are skipped.
    await page
      .evaluate(
        () =>
          new Promise<void>((resolve) => {
            const monaco = (
              window as unknown as {
                monaco?: { editor?: { getEditors?: () => { render: (forceRedraw?: boolean) => void }[] } };
              }
            ).monaco;
            monaco?.editor?.getEditors?.().forEach((editor) => editor.render(true));
            requestAnimationFrame(() => resolve());
          })
      )
      .catch(() => {
        /* navigation/context race: nothing to render */
      });
  }

  const transientText = [
    "Loading analytics...",
    "Loading surveys...",
    "Loading lab sections...",
    "Loading lab roster...",
    "Submitting your comment..."
  ];

  for (const text of transientText) {
    await expect(page.getByText(text))
      .toBeHidden({ timeout: 1_000 })
      .catch(() => {
        // These strings are page-specific; absence/visibility is handled by each
        // test's domain assertions when it matters.
      });
  }

  // Recharts (survey analytics, poll results, time tracking) draws its axes and legend first and
  // the data marks after ResponsiveContainer measures itself, then animates them in with JS (so the
  // CSS animation freeze below does not stop it). The survey overview was captured with empty
  // panels. Wait until every chart has at least one visible mark and the marks' total size stops
  // changing. Bounded and non-fatal so a chart with no data cannot hang the capture.
  if ((await page.locator(".recharts-wrapper").count()) > 0) {
    await page
      .evaluate(
        () =>
          new Promise<void>((resolve) => {
            const markSelector =
              ".recharts-bar-rectangle, .recharts-line-curve, .recharts-scatter-symbol, .recharts-dot, .recharts-area-area, .recharts-pie-sector, .recharts-rectangle";
            const signature = () => {
              const charts = Array.from(document.querySelectorAll(".recharts-wrapper"));
              let total = 0;
              for (const chart of charts) {
                let size = 0;
                chart.querySelectorAll<SVGGraphicsElement>(markSelector).forEach((mark) => {
                  const box = mark.getBoundingClientRect();
                  size += box.width + box.height;
                });
                if (size === 0) return -1;
                total += size;
              }
              return Math.round(total);
            };
            let last = -2;
            let iterations = 0;
            const check = () => {
              const current = signature();
              if (current > 0 && current === last) return resolve();
              last = current;
              if (++iterations > 40) return resolve();
              setTimeout(check, 200);
            };
            check();
          })
      )
      .catch(() => {
        /* navigation/context race — proceed without the chart wait */
      });
  }

  // Blinking text carets make a full-page capture a function of animation phase: the same view
  // alternates between caret-visible and caret-hidden run-to-run, a pure phase diff, not a content
  // change. The culprit in the rubric views is the comment box (@uiw/react-md-editor); the Monaco
  // submission viewer can blink too. Freeze all CSS animations/transitions and hide carets before
  // capture. Mirrors the freeze the repo already applies for the axe accessibility scan; cosmetic-
  // only (no layout/height impact, unlike the sticky freeze) so it is left in place.
  await freezeAnimationsAndCaret(page);
}

/**
 * Zero out CSS animations/transitions and hide text carets so a full-page capture is not a function
 * of animation phase. Injects one idempotent <style> tag rather than mutating each node, so it is
 * cheap and safe to call repeatedly (waitForVisualIdle runs both standalone and inside
 * beforeScreenshot). Cosmetic-only: it changes no geometry, so there is nothing to restore. NOT a
 * masking fix — it removes a genuinely non-deterministic blink, it does not widen a diff threshold
 * or hide real content.
 */
async function freezeAnimationsAndCaret(page: Page) {
  await page
    .evaluate(() => {
      const id = "vt-freeze-animations";
      if (document.getElementById(id)) return;
      const style = document.createElement("style");
      style.id = id;
      style.textContent = `
        *, *::before, *::after {
          animation-duration: 0s !important;
          animation-delay: 0s !important;
          transition-duration: 0s !important;
          transition-delay: 0s !important;
          caret-color: transparent !important;
        }
        .monaco-editor .cursor,
        .monaco-editor .cursors-layer > .cursor { visibility: hidden !important; }
        /* Monaco's scrollbar thumb fades out on a timer, so captures differ by fade phase. */
        .monaco-scrollable-element > .scrollbar { visibility: hidden !important; }
        /* Whether an element still holds focus at capture time depends on timing (a click that
           opened a comment box, a retried click). Drop focus outlines so focus does not show up as
           a diff. Not blurring the element: blur handlers close menus and popovers that tests
           deliberately capture open. */
        *:focus, *:focus-visible { outline: none !important; }
        /* @uiw/react-md-editor (comment boxes) overlays a <textarea> whose text is hidden via
           -webkit-text-fill-color:transparent while color stays inherited — so its blinking CARET
           stays visible and, in WebKit, follows 'color' (WebKit ignores caret-color here). The
           visible text is painted by the <pre> behind, so zeroing the textarea's own color only
           removes the caret, nothing else. */
        .w-md-editor-text-input,
        .w-md-editor-text > textarea,
        textarea.w-md-editor-text-input {
          color: transparent !important;
          caret-color: transparent !important;
        }
      `;
      document.head.appendChild(style);
    })
    .catch(() => {
      /* navigation/context race — nothing to freeze */
    });
}

export async function stabilizeRubricSidebar(page: Page, rubricName: string | RegExp) {
  const accessibleName =
    typeof rubricName === "string" ? new RegExp(`^(Rubric:\\s*)?${escapeRegExp(rubricName)}$`) : rubricName;
  const rubricRegion = page.getByRole("region", { name: accessibleName }).first();
  await expect(rubricRegion).toBeVisible();

  await rubricRegion.evaluate((element) => {
    const isScrollable = (candidate: HTMLElement) => {
      const style = window.getComputedStyle(candidate);
      const overflowY = style.overflowY;
      return (
        (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
        candidate.scrollHeight > candidate.clientHeight
      );
    };

    let scrollParent: HTMLElement | null = element.parentElement;
    while (scrollParent && !isScrollable(scrollParent)) {
      scrollParent = scrollParent.parentElement;
    }

    const container = scrollParent ?? document.scrollingElement;
    if (!container) return;

    const containerRect = container.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const offset = 8;
    container.scrollTop += elementRect.top - containerRect.top - offset;
  });

  await waitForStableLocator(rubricRegion);
}

/**
 * Park the mouse in the top-left corner. Elements that appear under the pointer after a click
 * (e.g. the regrade "Add a comment" box) otherwise render in their hover state on some runs.
 */
async function parkPointer(page: Page) {
  await page.mouse.move(0, 0).catch(() => {
    /* page closed — nothing to move */
  });
}

/**
 * Scroll every inner scroll container (not the page itself) back to its top-left corner.
 * Focusing a comment box or retrying a click scrolls the code-file pane and the rubric sidebar by
 * a different amount each run, so the self-review screenshots showed different code lines. Monaco
 * scrolls virtually rather than through scrollTop, so its view is unaffected. Runs before the
 * rubric stabilizer, which then positions the rubric deliberately.
 */
async function resetInnerScroll(page: Page) {
  await page
    .evaluate(() => {
      const root = document.scrollingElement;
      document.querySelectorAll<HTMLElement>("body *").forEach((el) => {
        if (el === root) return;
        if (el.scrollTop !== 0) el.scrollTop = 0;
        if (el.scrollLeft !== 0) el.scrollLeft = 0;
      });
    })
    .catch(() => {
      /* navigation/context race — nothing to reset */
    });
}

/**
 * Pin every position:sticky element to static. Sticky banners (e.g. the "Grading for
 * <student>" rubric scope banner) get "stuck" at a scroll-dependent offset while Playwright
 * scrolls to tile a full-page screenshot, overlaying different content each run. Sticky is
 * in normal flow, so this keeps layout/height identical and only removes the scroll-float.
 * The original inline value is stashed so {@link restoreStickyPositions} can revert it after
 * capture — the override must not leak into post-screenshot interactions in the same test.
 */
async function freezeStickyPositions(page: Page) {
  await page
    .evaluate(() => {
      document.querySelectorAll<HTMLElement>("*").forEach((el) => {
        if (getComputedStyle(el).position === "sticky") {
          el.setAttribute("data-vt-prev-position", el.style.position || "");
          el.style.setProperty("position", "static", "important");
        }
      });
    })
    .catch(() => {
      /* navigation/context race — nothing to freeze */
    });
}

async function restoreStickyPositions(page: Page) {
  await page
    .evaluate(() => {
      document.querySelectorAll<HTMLElement>("[data-vt-prev-position]").forEach((el) => {
        const prev = el.getAttribute("data-vt-prev-position") || "";
        el.removeAttribute("data-vt-prev-position");
        if (prev) el.style.position = prev;
        else el.style.removeProperty("position");
      });
    })
    .catch(() => {
      /* page may be gone (end of test) — nothing to restore */
    });
}

/**
 * Drop ResizeObserver callbacks and window `resize` events until {@link setCaptureLayoutFreeze} is
 * called with false. See CAPTURE_LAYOUT_FREEZE_INIT in tests/global-setup.ts: Chromium's
 * full-page capture can shrink the window to 1x1 mid-screenshot, and observer-driven components
 * (Monaco, the gradebook column virtualizer, Recharts) otherwise paint their 0px-wide layout into
 * the image. A no-op on pages created without the init script.
 */
async function setCaptureLayoutFreeze(page: Page, frozen: boolean) {
  await page
    .evaluate((value) => {
      (window as unknown as { __vtCaptureFreeze?: boolean }).__vtCaptureFreeze = value;
    }, frozen)
    .catch(() => {
      /* navigation/context race or page closed: nothing to (un)freeze */
    });
}

export async function visualScreenshot(page: Page, name: string, options: VisualScreenshotOptions = {}) {
  const {
    stabilizeRubric,
    beforeScreenshot,
    resetInnerScroll: shouldResetInnerScroll = true,
    ...argosOptions
  } = options;

  await parkPointer(page);
  await waitForVisualIdle(page);
  if (shouldResetInnerScroll) await resetInnerScroll(page);
  if (stabilizeRubric) {
    await stabilizeRubricSidebar(page, stabilizeRubric);
  }

  try {
    return await argosScreenshot(page, name, {
      ...argosOptions,
      beforeScreenshot: async (api) => {
        await parkPointer(page);
        await waitForVisualIdle(page);
        if (shouldResetInnerScroll) await resetInnerScroll(page);
        if (stabilizeRubric) {
          await stabilizeRubricSidebar(page, stabilizeRubric);
        }
        // Neutralize sticky positioning immediately before the capture; reverted in the
        // finally below so it can't affect later interactions/assertions in the same test.
        await freezeStickyPositions(page);
        await beforeScreenshot?.(api);
        // Last, so every settle wait above still sees live resize notifications.
        await setCaptureLayoutFreeze(page, true);
      }
    });
  } finally {
    await setCaptureLayoutFreeze(page, false);
    await restoreStickyPositions(page);
  }
}
