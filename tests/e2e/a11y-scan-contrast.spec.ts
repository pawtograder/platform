/**
 * Controls for `decideUndecidedContrast` (a11y/scan.ts). It removes findings, so
 * these prove it removes only text that measurably passes and never a real or
 * unknowable failure. Uses static HTML: no server, seed or login.
 */
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import type { Page as PlaywrightCorePage } from "playwright-core";
import { decideUndecidedContrast } from "./a11y/scan";

const OVERLAY = "position:absolute;inset:0;";
const CASES: { name: string; text: string; overlay: string; wrap?: string; content?: string; kept: boolean }[] = [
  { name: "dark text under a transparent overlay is dropped", text: "color:#111", overlay: OVERLAY, kept: false },
  { name: "faint text under a transparent overlay is kept", text: "color:#999", overlay: OVERLAY, kept: true },
  { name: "text faded by a parent is kept", text: "color:#111", overlay: OVERLAY, wrap: "opacity:0.4", kept: true },
  {
    name: "text under a visible overlay is kept",
    text: "color:#111",
    overlay: `${OVERLAY}background:rgba(0,0,0,.6)`,
    kept: true
  },
  {
    name: "a visible overlay that ignores the pointer is still seen",
    text: "color:#111",
    overlay: `${OVERLAY}background:rgba(0,0,0,.6);pointer-events:none`,
    kept: true
  },
  {
    name: "text over a gradient is kept",
    text: "color:#111",
    overlay: OVERLAY,
    wrap: "background-image:linear-gradient(#fff,#000)",
    kept: true
  },
  // axe labels these "too short to judge", which hides the overlap underneath.
  {
    name: "a covered dark single character is dropped",
    text: "color:#111",
    overlay: OVERLAY,
    content: "9",
    kept: false
  },
  { name: "a covered faint single character is kept", text: "color:#999", overlay: OVERLAY, content: "9", kept: true },
  { name: "an uncovered faint single character is kept", text: "color:#999", overlay: "", content: "9", kept: true }
];

for (const c of CASES) {
  test(`undecided contrast: ${c.name}`, async ({ page }) => {
    await page.setContent(
      `<!doctype html><html lang="en"><title>t</title><body style="background:#fff"><main>
        <div style="position:relative;width:300px;${c.wrap ?? ""}"><p id="t" style="margin:0;${c.text}">${c.content ?? "Sample text"}</p>
        <div style="${c.overlay}"></div></div></main></body></html>`
    );
    const raw = await new AxeBuilder({ page: page as unknown as PlaywrightCorePage })
      .withRules(["color-contrast"])
      .analyze();
    // Without this the case would pass by never reaching the code under test.
    expect(raw.incomplete.map((r) => r.id)).toContain("color-contrast");
    const decided = await decideUndecidedContrast(page, raw);
    expect((decided.incomplete ?? []).length > 0).toBe(c.kept);
  });
}
