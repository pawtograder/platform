/**
 * Gradebook ladders, modifiers and categorical scales, end to end, on the two courses the grading
 * policy was designed against (tests/e2e/gradebookLaddersFixtures.ts):
 *
 *   - CS 4130 bands in grading week: Lena (Below Pass exam, oral check open), Kai (attendance
 *     cap), and the instructor table with pinned columns, triage chips and the progress inspector.
 *   - CS 2000 specs in Week 9: Devon (35% pairing no-show, reflections bonus available), the
 *     instructor triage chips, and the Grading Policy dialog.
 *
 * Screenshots for review go to sweep-results-cs4130/final-shots/ (gitignored), not to Argos.
 */
import { cannotReachFilterId, type TriageFilterId } from "@/lib/gradebookPolicyDisplay";
import type { Page } from "@playwright/test";
import dotenv from "dotenv";
import { mkdirSync } from "fs";
import { expect, test } from "../global-setup";
import {
  createCs2000SpecsGradebook,
  createCs2100ThresholdsGradebook,
  createCs4130BandGradebook,
  CS2000_PERSONAS,
  CS2000_RETAKES_BIND_FROM,
  CS2100_PERSONAS,
  CS4130_PERSONAS,
  type LadderFixture
} from "./gradebookLaddersFixtures";
import {
  openInstructorGradebook,
  settleInstructorGradebook,
  tableRegion,
  waitForToastsGone
} from "./gradebookTableHelpers";
import { assertStudentPageAccessible } from "./axeStudentA11y";
import { loginAsUser, supabase } from "./TestingUtils";

dotenv.config({ path: ".env.local", quiet: true });

test.setTimeout(600_000);

const VIEWPORT = { width: 1440, height: 900 };
const SHOTS = "sweep-results-cs4130/final-shots";

async function shoot(page: Page, name: string, fullPage = true) {
  mkdirSync(SHOTS, { recursive: true });
  // Settle hover styles and pulse animations before the capture.
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage, animations: "disabled" });
}

function studentRegion(page: Page) {
  return page.getByRole("region", { name: "Student Gradebook" });
}

async function openStudentGradebook(page: Page, fixture: LadderFixture, key: string) {
  await loginAsUser(page, fixture.byKey.get(key)!, fixture.course);
  await page.goto(`/course/${fixture.course.id}/gradebook`);
  await expect(studentRegion(page)).toBeVisible({ timeout: 60_000 });
  await expect(headline(page)).toBeVisible({ timeout: 60_000 });
}

function headline(page: Page) {
  return studentRegion(page).getByTestId("standing-headline");
}

async function expandLadder(container: ReturnType<Page["getByRole"]>) {
  const toggle = container.getByRole("button", { name: /What it takes for each grade/ });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click();
  }
}

function ladderRow(page: Page, grade: string) {
  return studentRegion(page).getByRole("list", { name: "Grade ladder" }).locator(`li[data-grade="${grade}"]`);
}

async function setProjection(
  page: Page,
  label: "Include open rescues" | "Include open bonuses" | "Include open" | "Earned only"
) {
  const button = studentRegion(page)
    .getByRole("group", { name: "Bonus projection" })
    .getByRole("button", { name: label });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

/** The visible text of every scaled grade card: never a raw "(1/1)" next to a label. */
async function expectNoRawFractionsOnScaledColumns(page: Page) {
  const text = await studentRegion(page).innerText();
  expect(text).not.toMatch(/\(\d+\/[123]\)/);
  expect(text).not.toMatch(/\.\.\.\s*$/m);
}

async function visibleStudentNames(page: Page): Promise<string[]> {
  await settleInstructorGradebook(page);
  const labels = await tableRegion(page)
    .locator('tbody [role="row"][aria-label^="Student "]')
    .evaluateAll((rows) => rows.map((r) => r.getAttribute("aria-label") ?? ""));
  return labels.map((l) => l.replace(/^Student /, "").replace(/ grades$/, "")).sort();
}

async function pickTriage(page: Page, filter: TriageFilterId) {
  const chip = page.getByRole("group", { name: "Triage filters" }).locator(`[data-triage-filter="${filter}"]`);
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "true");
}

async function expectTriage(page: Page, filter: TriageFilterId, expected: string[]) {
  await pickTriage(page, filter);
  await expect.poll(() => visibleStudentNames(page), { message: `rows behind ${filter}` }).toEqual(expected);
  await expect(
    page.getByText(`Showing ${expected.length} ${expected.length === 1 ? "student" : "students"}`)
  ).toBeVisible();
}

function inspector(page: Page) {
  return page.getByRole("dialog").filter({ has: page.getByRole("tab", { name: "Progress" }) });
}

async function openInspectorFor(page: Page, name: string) {
  const row = tableRegion(page).locator(`tbody [role="row"][aria-label="Student ${name} grades"]`);
  await row.getByText(name, { exact: true }).click();
  await expect(inspector(page)).toBeVisible();
  await expect(inspector(page).getByRole("tab", { name: "Progress" })).toHaveAttribute("aria-selected", "true");
}

// =============================================================================================
// CS 4130
// =============================================================================================

let fixture4130: LadderFixture;

test.describe("Gradebook ladders: CS 4130 bands, grading week", () => {
  test.describe.configure({ mode: "serial" });
  test.use({ viewport: VIEWPORT, colorScheme: "light" });

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    fixture4130 = await createCs4130BandGradebook();
  });

  test("Lena: the oral check is her way to an A, and What-If shows it", async ({ page }) => {
    await openStudentGradebook(page, fixture4130, "lena");
    const region = studentRegion(page);

    // Include open rescues (the policy default): the open oral check counts, so A; C+ without bonus.
    await expect(headline(page)).toHaveText("A");
    const standing = region.getByRole("region", { name: "Standing summary" });
    await expect(standing.getByRole("group", { name: "Highest reachable" })).toContainText("C+ without bonus");
    const band = standing.getByRole("group", { name: "Current band" });
    await expect(band).toContainText("1–2 unmet");
    await expect(band).toContainText("Distinction via oral check");
    await expect(standing.getByRole("group", { name: "Pass requirements unmet" })).toContainText("1");
    // The pinned course letter is the computed grade of record: the exam is still Below Pass.
    await expect(standing.getByRole("group", { name: "Course letter" })).toContainText("C+");

    // The ladder starts collapsed by default; expand it to inspect every tier from A to D.
    const ladderToggle = region.getByRole("button", { name: /What it takes for each grade/ });
    await expect(ladderToggle).toHaveAttribute("aria-expanded", "false");
    await expandLadder(region);
    const ladder = region.getByRole("list", { name: "Grade ladder" });
    await expect(ladder.locator("li")).toHaveCount(7);
    expect(await ladder.locator("li").evaluateAll((li) => li.map((l) => l.getAttribute("data-grade")))).toEqual([
      "A",
      "A-",
      "B+",
      "B",
      "C+",
      "C",
      "D"
    ]);
    await expect(ladderRow(page, "A")).toHaveAttribute("data-status", "reachable_via_modifier");
    await expect(ladderRow(page, "A")).toContainText("✦ With rescue");
    await expect(ladderRow(page, "A")).toContainText("Oral check");
    await expect(ladderRow(page, "C+")).toHaveAttribute("data-status", "locked_in");
    await expect(ladderRow(page, "C+")).toContainText("1 ≤ 2");
    await expect(ladderRow(page, "C")).toContainText("1 ≤ 4");
    await expect(ladderRow(page, "D")).toContainText("1 ≤ 6");
    await expect(region.getByRole("button", { name: /^Oral check: ✦ Assumed/ })).toBeVisible();

    // Nothing is incomplete: the blank oral check is optional for completeness.
    await region.getByRole("button", { name: "Expand All" }).click();
    await expect(region.getByRole("article", { name: "Grade for Final exam result" })).toBeVisible();
    await expect(region.getByRole("article", { name: "Grade for Course letter" })).toBeVisible();
    await expect(region.getByText(/^Incomplete:/)).toHaveCount(0);
    await expect(region.getByText(/^Projected \(/)).toHaveCount(0);
    // Labels, not fractions: "Below Pass", never "Below Pass (0/3)".
    await expect(region.getByRole("article", { name: "Grade for Final exam (paper)" })).toContainText("Below Pass");
    await expectNoRawFractionsOnScaledColumns(page);
    await assertStudentPageAccessible(page, "ladder student view, Lena expanded");
    await region.getByRole("button", { name: "Collapse All" }).click();
    await assertStudentPageAccessible(page, "ladder student view, Lena");
    await shoot(page, "cs4130-student-lena");

    // Earned only: C+, and A is still within reach by the rescue.
    await setProjection(page, "Earned only");
    await expect(headline(page)).toHaveText("C+");

    // Simulate passing the oral check with the label-aware picker.
    await region.getByRole("button", { name: /^Final exam\s*2 attempts/ }).click();
    const oral = region.getByRole("article", { name: "Grade for Final exam: oral check" });
    await oral.getByRole("button", { name: "Edit hypothetical grade for Final exam: oral check" }).click();
    const picker = oral.getByRole("group", { name: "Hypothetical result for Final exam: oral check" });
    await expect(picker.getByRole("button", { name: "Not passed" })).toBeVisible();
    await picker.getByRole("button", { name: "Pass", exact: true }).click();
    await expect(headline(page)).toHaveText("A");
    await expect(ladderRow(page, "A")).toHaveAttribute("data-status", "locked_in");

    await region.getByRole("button", { name: "Reset What-If" }).click();
    await expect(headline(page)).toHaveText("C+");
    await expect(region.getByRole("button", { name: "Reset What-If" })).toHaveCount(0);
  });

  test("Lena: recurring requirements form a topic × milestone matrix; group view keeps every milestone", async ({
    page
  }) => {
    await openStudentGradebook(page, fixture4130, "lena");
    const region = studentRegion(page);
    const matrix = region.getByRole("table", { name: "Recurring requirements" });
    await expect(matrix).toBeVisible();
    for (const topic of ["Code walks", "Assurance manifest", "Milestone memos"]) {
      await expect(matrix.getByRole("rowheader", { name: topic })).toBeVisible();
    }
    expect(await matrix.locator("thead th").allInnerTexts()).toEqual([
      "Topic",
      "M1",
      "D2",
      "D3",
      "D4",
      "D5",
      "D6",
      "Standing"
    ]);
    // D5 has only a manifest: the walk and memo rows say so instead of leaving a blank.
    await expect(matrix.getByRole("row", { name: /^Code walks/ }).getByText("Not part of this milestone")).toHaveCount(
      1
    );

    await region
      .getByRole("group", { name: "Arrange gradebook" })
      .getByRole("button", { name: "By Milestone / Groups" })
      .click();
    await expect(matrix).toHaveCount(0);
    for (const group of [
      "M1: Grading-policy CLI",
      "D2: Research and manifest v1",
      "D3: Grounded system",
      "D4: Guarantees and ethics",
      "D5: Red team",
      "D6: Challenges and wrap-up"
    ]) {
      await expect(region.getByRole("heading", { name: new RegExp(`^${group}`) })).toBeVisible();
    }
    // A one-column group has nothing to fold: a heading, not a button.
    await expect(region.getByRole("button", { name: /^D5: Red team/ })).toHaveCount(0);
    await region.getByRole("button", { name: /^D3: Grounded system/ }).click();
    // In group view each item is tagged with its topic.
    await expect(region.getByRole("article", { name: "Grade for D3: Code walk" })).toContainText("Code walks");
    await expect(region.getByRole("article", { name: "Grade for D3: Code walk" })).toContainText("Verified");
    await expect(region.getByRole("article", { name: "Grade for D5: Manifest complete" })).toContainText("Met");
    await expectNoRawFractionsOnScaledColumns(page);
    await assertStudentPageAccessible(page, "ladder student view, milestone groups");
    await shoot(page, "cs4130-student-milestone");
  });

  test("Kai: six missed sessions cap a Distinction project at B", async ({ page }) => {
    await openStudentGradebook(page, fixture4130, "kai");
    const region = studentRegion(page);
    await expect(headline(page)).toHaveText("B");
    await expect(region.getByRole("region", { name: "Standing summary" })).toContainText("capped from A");
    // Nothing open can change Kai's letter, and the card says so without clashing with the
    // pinned "Course letter" column.
    await expect(
      region.getByRole("region", { name: "Standing summary" }).getByRole("group", { name: "Current standing" })
    ).toContainText("B");
    // Kai passed the exam, so the oral rescue has nothing to do and renders as a static badge.
    await expect(region.getByText("Not needed")).toBeVisible();
    await expect(region.getByRole("button", { name: /^Oral check: Not needed/ })).toHaveCount(0);
    await expect(region.getByText("Cap active")).toBeVisible();
    const band = region.getByRole("group", { name: "Current band" });
    await expect(band).toContainText("Distinction");
    await expect(band).toContainText("Capped at B");

    await expandLadder(region);
    for (const grade of ["A", "A-", "B+"]) {
      await expect(ladderRow(page, grade)).toHaveAttribute("data-status", "unreachable");
      await expect(ladderRow(page, grade)).toContainText("Capped");
    }
    await expect(ladderRow(page, "A")).toContainText("✗ Attendance: capped at B (Sessions missed = 6)");
    await expect(ladderRow(page, "B")).toHaveAttribute("aria-current", "true");

    // A collapsed group sums up its items: four of five Distinction items met.
    const distinction = region.getByRole("button", { name: /^Distinction evidence/ });
    await expect(distinction).toHaveAttribute("aria-expanded", "false");
    await expect(distinction).toContainText("4/5 Met");
    await expect(region.getByRole("article", { name: /^Grade for Distinction:/ })).toHaveCount(0);
    await expect(region.getByRole("article", { name: "Grade for Sessions missed" })).toContainText("6");
    await expectNoRawFractionsOnScaledColumns(page);
    await shoot(page, "cs4130-student-kai");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await assertStudentPageAccessible(page, "ladder student view, capped in dark mode");
  });

  test("Instructor: pinned columns, sticky group labels, triage chips and the progress inspector", async ({ page }) => {
    await loginAsUser(page, fixture4130.instructor, fixture4130.course);
    await openInstructorGradebook(page, fixture4130.course.id, CS4130_PERSONAS.length);
    const table = tableRegion(page);
    await settleInstructorGradebook(page);

    // Pinned columns sit right of the student name, frozen while the grades scroll.
    await expect(table.getByText("Pinned", { exact: true })).toBeVisible();
    const pinnedHeader = table.locator('thead [data-col-id="pin_' + fixture4130.columns.get("final-letter") + '"]');
    await expect(pinnedHeader).toBeVisible();
    const before = await pinnedHeader.boundingBox();
    const firstGroupLabel = table.locator("[data-gradebook-header-unit]").first();
    await expect(firstGroupLabel).toBeVisible();
    await shoot(page, "cs4130-instructor-table", false);

    const disclosure = table.locator("[data-gradebook-header-unit]").getByRole("button", { expanded: false }).first();
    const disclosureLabel = (await disclosure.textContent())!.trim();
    const groupButton = table
      .locator("[data-gradebook-header-unit]")
      .getByRole("button", { name: disclosureLabel, exact: true });
    await disclosure.focus();
    await page.keyboard.press("Space");
    await expect(groupButton).toHaveAttribute("aria-expanded", "true");
    await groupButton.focus();
    await page.keyboard.press("Enter");
    await expect(groupButton).toHaveAttribute("aria-expanded", "false");

    // Expand everything so the first group is wide, then scroll right through it.
    await table.getByRole("button", { name: "Expand all groups" }).click();
    await settleInstructorGradebook(page);
    await table.evaluate((el) => el.scrollTo({ left: 420 }));
    await settleInstructorGradebook(page);
    const after = await pinnedHeader.boundingBox();
    expect(Math.abs(after!.x - before!.x)).toBeLessThanOrEqual(1);
    // Scroll the widest group so its start sits 120px under the frozen columns: its label must
    // stay readable just right of them, not slide underneath.
    await table.evaluate((el, pinId) => {
      const pinned = el.querySelector(`thead [data-col-id="pin_${pinId}"]`)!.getBoundingClientRect();
      const units = Array.from(el.querySelectorAll<HTMLElement>("[data-gradebook-header-unit]"));
      const widest = units.reduce((a, b) => (b.offsetWidth > a.offsetWidth ? b : a));
      widest.setAttribute("data-e2e-widest", "");
      el.scrollLeft += widest.getBoundingClientRect().left - pinned.right + 120;
    }, fixture4130.columns.get("final-letter"));
    await settleInstructorGradebook(page);
    const geometry = await table.evaluate((el, pinId) => {
      const pinned = el.querySelector(`thead [data-col-id="pin_${pinId}"]`)!.getBoundingClientRect();
      const label = el.querySelector("[data-e2e-widest] [data-gradebook-group-label]")!.getBoundingClientRect();
      return { pinnedRight: pinned.right, labelLeft: label.left, labelWidth: label.width };
    }, fixture4130.columns.get("final-letter"));
    expect(geometry.labelLeft).toBeGreaterThanOrEqual(geometry.pinnedRight);
    expect(geometry.labelWidth).toBeGreaterThan(20);
    const pinnedCell = table.locator(`tbody [data-column-id="${fixture4130.columns.get("final-letter")}"]`).first();
    const opaque = (element: Element) => {
      const paint = document.createElement("canvas").getContext("2d")!;
      paint.clearRect(0, 0, 1, 1);
      paint.fillStyle = getComputedStyle(element.closest("td, th")!).backgroundColor;
      paint.fillRect(0, 0, 1, 1);
      return paint.getImageData(0, 0, 1, 1).data[3];
    };
    expect(await pinnedCell.evaluate(opaque)).toBe(255);
    await pinnedCell.hover();
    expect(await pinnedCell.evaluate(opaque)).toBe(255);

    await page.setViewportSize({ width: 430, height: 850 });
    await table.evaluate((el) => el.scrollTo({ left: 0 }));
    await settleInstructorGradebook(page);
    await expect(pinnedHeader).toHaveCSS("left", "auto");
    expect(await pinnedHeader.evaluate(opaque)).toBe(255);
    await pinnedCell.hover();
    expect(await pinnedCell.evaluate(opaque)).toBe(255);
    await table.evaluate((el) => el.scrollTo({ left: 300 }));
    await expect.poll(() => table.evaluate((el) => el.scrollLeft)).toBeGreaterThan(200);

    await page.setViewportSize(VIEWPORT);
    await table.evaluate((el) => el.scrollTo({ left: 0 }));
    await table.getByRole("button", { name: "Collapse all groups" }).click();
    await settleInstructorGradebook(page);

    // Collapsed group cells fit their column: nothing spills into the next one.
    const overflowing = await table.evaluate((el) =>
      Array.from(el.querySelectorAll("tbody td"))
        .filter((td) => (td as HTMLElement).scrollWidth > (td as HTMLElement).clientWidth + 1)
        .map((td) => (td as HTMLElement).innerText.trim())
        .slice(0, 5)
    );
    expect(overflowing).toEqual([]);

    await expectTriage(page, "cannot_reach_top", [
      "Chloe Marquez",
      "Dev Raman",
      "Eli Brennan",
      "Fatima Zahid",
      "Gabe Thornton",
      "Hana Sato",
      "Ivan Petrov",
      "Jules Moreau",
      "Kai Lindqvist",
      "Noor Haddad",
      "Omar Castillo"
    ]);
    // Per-tier inline selector: filter students who cannot reach B (Pass).
    const cannotReachSelect = page.getByRole("combobox", { name: "Filter by unreachable grade tier" });
    await cannotReachSelect.selectOption(cannotReachFilterId("B"));
    await expect
      .poll(() => visibleStudentNames(page), { message: "rows behind cannot_reach:B" })
      .toEqual(["Fatima Zahid", "Gabe Thornton", "Hana Sato", "Ivan Petrov", "Omar Castillo"]);
    await expectTriage(page, "rescue_eligible", ["Lena Fischer"]);
    await expectTriage(page, "capped", ["Kai Lindqvist"]);
    await expectTriage(page, "needs_followup", ["Lena Fischer", "Noor Haddad"]);
    await expectTriage(page, "all", CS4130_PERSONAS.map((p) => p.name).sort());

    // The inspector: Lena's ladder breakdown, then her own page as she sees it.
    await openInspectorFor(page, "Lena Fischer");
    const dialog = inspector(page);
    await expect(dialog.getByText("Highest reachable", { exact: true })).toBeVisible();
    await expect(dialog.getByText(/^Target: A$/)).toBeVisible();
    await expect(dialog).toContainText("Oral check");
    await waitForToastsGone(page);
    await shoot(page, "cs4130-instructor-inspector", false);
    const { error } = await supabase
      .from("gradebook_column_students")
      .update({ score: 1 })
      .eq("gradebook_column_id", fixture4130.columns.get("walk-d6")!)
      .eq("student_id", fixture4130.byKey.get("lena")!.private_profile_id)
      .eq("is_private", true);
    expect(error).toBeNull();
    await expect(dialog.getByText("D6: Code walk: Needs follow-up")).toBeVisible();
    await dialog.getByRole("tab", { name: "Preview Student View" }).click();
    const preview = dialog.getByRole("region", { name: "Student Gradebook" });
    await expect(preview.getByTestId("standing-headline")).toHaveText("A");
    await expandLadder(preview);
    await expect(preview.getByRole("list", { name: "Grade ladder" })).toBeVisible();
    await expect(preview.getByRole("table", { name: "Recurring requirements" })).toBeVisible();
  });

  test("Instructor masking removes triage, scale distributions, and the selected student's breakdown", async ({
    page
  }) => {
    await loginAsUser(page, fixture4130.instructor, fixture4130.course);
    await openInstructorGradebook(page, fixture4130.course.id, CS4130_PERSONAS.length);
    const table = tableRegion(page);
    await expect(table.locator("[data-gradebook-scale-distribution]").first()).toBeVisible();
    await pickTriage(page, "capped");
    const mask = page.getByRole("button", { name: "Toggle obfuscated grades mode" });
    await mask.click();
    await expect(page.getByText("Triage is hidden while grades are masked.")).toBeVisible();
    await expect(page.getByRole("group", { name: "Triage filters" })).toHaveCount(0);
    await expect(table.locator("[data-gradebook-scale-distribution]")).toHaveCount(0);
    await expect.poll(() => visibleStudentNames(page)).toEqual(CS4130_PERSONAS.map((p) => p.name).sort());
    const row = table.getByRole("row", { name: "Student Kai Lindqvist grades" });
    await row.getByText("Kai Lindqvist", { exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /Kai Lindqvist/ });
    await expect(dialog.getByText("Grades are masked for this student.")).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Preview Student View" })).toHaveCount(0);
    await expect(dialog.getByText("Items needing attention")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close" }).click();
    await row.getByRole("button", { name: "Show this student's grades" }).click();
    await openInspectorFor(page, "Kai Lindqvist");
    await expect(inspector(page).getByText("Highest reachable", { exact: true })).toBeVisible();
    await expect(inspector(page).getByText("Attendance", { exact: true })).toBeVisible();
    await expect(page.getByRole("group", { name: "Triage filters" })).toHaveCount(0);
    await expect(table.locator("[data-gradebook-scale-distribution]")).toHaveCount(0);
  });
});

// =============================================================================================
// CS 2000
// =============================================================================================

let fixture2000: LadderFixture;

test.describe("Gradebook ladders: CS 2000 specs, Week 9", () => {
  test.describe.configure({ mode: "serial" });
  test.use({ viewport: VIEWPORT, colorScheme: "light" });

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    fixture2000 = await createCs2000SpecsGradebook();
  });

  test("Devon: A only through the reflections bonus; forfeiting it shows pairing tops out at 70.7%", async ({
    page
  }) => {
    await openStudentGradebook(page, fixture2000, "devon");
    const region = studentRegion(page);
    const standing = region.getByRole("region", { name: "Standing summary" });

    await expect(headline(page)).toHaveText("A");
    await expect(standing.getByRole("group", { name: "Highest reachable" })).toContainText("A- without bonus");
    await expect(standing.getByRole("group", { name: "Highest reachable" })).toContainText("✦ with bonus");
    await expandLadder(region);
    await expect(ladderRow(page, "A")).toHaveAttribute("data-status", "reachable_via_modifier");
    await expect(ladderRow(page, "A")).toContainText("✦ With bonus");
    await expect(ladderRow(page, "A")).toContainText("✦ Via Reflections bonus: A- lifted to A");
    await expect(ladderRow(page, "A-")).toContainText("Pairing: need 99% on the 1 remaining item (for 70%)");
    // Non-banded courses hide "Earned so far" by default and never display "Guaranteed".
    await expect(standing.getByRole("group", { name: "Guaranteed" })).toHaveCount(0);
    await expect(standing.getByRole("group", { name: "Earned so far" })).toHaveCount(0);
    await expect(ladderRow(page, "A-")).toContainText("0 so far (5 upcoming)");
    // Skills are labels on a three-level scale, never "2/2".
    await region.getByRole("button", { name: /^Skills\s*13 items/ }).click();
    await expect(region.getByRole("article", { name: "Grade for Skill 7" })).toContainText("Approaching");
    await expectNoRawFractionsOnScaledColumns(page);
    await region.getByRole("button", { name: /^Skills\s*13 items/ }).click();
    // Week 9: five skills not assessed yet make the count a projection, never "Incomplete: 5 missing".
    await expect(region.getByRole("article", { name: "Grade for Skills at Meets" })).toContainText(
      "Projected (8/13 graded)"
    );
    await expect(region.getByText(/^Incomplete:/)).toHaveCount(0);
    // A collapsed numeric group says how much is graded, not one arbitrary ungraded item.
    await expect(region.getByRole("button", { name: /^Assignment chats/ })).toContainText("6/10 graded");
    await expect(region.getByRole("button", { name: /^Pairing/ })).toContainText("2/3 graded");
    await expect(region.getByRole("article", { name: "Grade for Assignment chat 10" })).toHaveCount(0);
    await assertStudentPageAccessible(page, "ladder student view, Devon");
    await shoot(page, "cs2000-student-devon");

    // Earned only: A- is the base ceiling, and A is out without the bonus: the 35% no-show caps
    // pairing at 70.7%, never rounded up to a misleading "max 70% (need 70%)".
    await setProjection(page, "Earned only");
    await expect(headline(page)).toHaveText("A-");
    await expect(ladderRow(page, "A")).toHaveAttribute("data-status", "unreachable");
    await expect(ladderRow(page, "A")).toContainText("Unreachable");
    await expect(ladderRow(page, "A")).toContainText("✗ Pairing: max 70.7% (need 80%)");
    await expect(ladderRow(page, "A-")).toContainText("Pairing: need 99% on the 1 remaining item (for 70%)");
    await expect(region).not.toContainText(/max 70% \(need 70%\)/);

    // Back to Include open bonuses, then simulate skipping the reflections: A goes with it.
    await setProjection(page, "Include open bonuses");
    await expect(headline(page)).toHaveText("A");
    const reflections = () => region.getByRole("button", { name: /^Reflections bonus:/ });
    await expect(reflections()).toHaveAccessibleName(/^Reflections bonus: ✦ Assumed\. Simulate earned$/);
    await reflections().click();
    await expect(reflections()).toHaveAccessibleName(/^Reflections bonus: ✓ Earned \(simulated\)\. Simulate missed$/);
    await expect(headline(page)).toHaveText("A");
    await reflections().click();
    await expect(reflections()).toHaveAccessibleName(/✗ Missed \(simulated\)/);
    await expect(headline(page)).toHaveText("A-");
    await expect(ladderRow(page, "A")).toHaveAttribute("data-status", "unreachable");
    await expect(ladderRow(page, "A")).toContainText("✗ Pairing: max 70.7% (need 80%)");
    await expect(region).not.toContainText(/max 70% \(need 70%\)/);
    await region.getByRole("button", { name: "Reset What-If" }).click();
    await expect(headline(page)).toHaveText("A");
    await expect(reflections()).toHaveAccessibleName(/^Reflections bonus: ✦ Assumed/);
  });

  test("Instructor: triage chips and Devon's target and fallback", async ({ page }) => {
    await loginAsUser(page, fixture2000.instructor, fixture2000.course);
    await openInstructorGradebook(page, fixture2000.course.id, CS2000_PERSONAS.length);
    await settleInstructorGradebook(page);
    await shoot(page, "cs2000-instructor-table", false);

    await expectTriage(page, "cannot_reach_top", ["Lucas Ferreira"]);
    await expectTriage(page, "relies_on_bonus", ["Devon Brooks"]);
    await expectTriage(page, "bonus_missed", ["Lucas Ferreira", "Priya Raman"]);

    await pickTriage(page, "relies_on_bonus");
    await openInspectorFor(page, "Devon Brooks");
    const dialog = inspector(page);
    await expect(dialog.getByText(/^Target: A$/)).toBeVisible();
    await expect(dialog.getByText(/^Next tier down: A-$/)).toBeVisible();
    await expect(dialog).toContainText("Via Reflections bonus: A- lifted to A");
    await expect(dialog).toContainText("Pairing: need 99% on the 1 remaining item (for 70%)");
  });

  test("Instructor: the Grading Policy dialog validates, saves, and refreshes open gradebooks", async ({
    page,
    browser,
    baseURL
  }) => {
    await loginAsUser(page, fixture2000.instructor, fixture2000.course);
    await openInstructorGradebook(page, fixture2000.course.id, CS2000_PERSONAS.length);

    await page.getByRole("button", { name: "Grading Policy" }).click();
    const dialog = page.getByRole("dialog", { name: "Grading policy" });
    const json = dialog.getByRole("textbox", { name: "Grading policy JSON" });
    // The stored policy loads into the editor.
    await expect(json).toHaveValue(new RegExp(`"binding_from": "${CS2000_RETAKES_BIND_FROM}"`));
    await expect(dialog.getByText(/^Valid: 11 tiers, 2 modifiers, 1 retake budget\(s\)\.$/)).toBeVisible();

    await json.fill("{ not json");
    await expect(dialog.getByText(/^Not valid JSON:/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();

    // Valid JSON that is not a policy: the zod schema refuses it.
    await json.fill(JSON.stringify({ version: 1, tiers: [{ grade: "A", requirements: [{ kind: "nope" }] }] }));
    await expect(dialog.getByText(/^Valid:/)).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();

    // A template is valid, and names only slugs this gradebook has.
    await dialog.getByRole("button", { name: "CS 2000 Skills + Bonuses Template" }).click();
    await expect(dialog.getByText(/^Valid: 11 tiers, 2 modifiers, 1 retake budget\(s\)\.$/)).toBeVisible();
    await expect(dialog.getByText(/^Not in this gradebook:/)).toHaveCount(0);
    await expect(json).not.toHaveValue(/binding_from/);
    const studentSession = await browser.newContext({ baseURL });
    const staffPage = await page.context().newPage();
    try {
      const studentPage = await studentSession.newPage();
      await Promise.all([
        openStudentGradebook(studentPage, fixture2000, "devon"),
        openInstructorGradebook(staffPage, fixture2000.course.id, CS2000_PERSONAS.length)
      ]);
      const modifierDependent = staffPage
        .getByRole("group", { name: "Triage filters" })
        .locator('[data-triage-filter="relies_on_bonus"]');
      await expect(headline(studentPage)).toHaveText("A");
      await expect(modifierDependent).toContainText("1");
      const template = JSON.parse(await json.inputValue());
      await json.fill(JSON.stringify({ ...template, bonus_projection_mode: "base_only" }));
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(page.getByText("Grading policy saved")).toBeAttached();
      await expect(dialog).toBeHidden();
      await expect(headline(studentPage)).toHaveText("A-");
      await expect(modifierDependent).toContainText("0");
    } finally {
      await Promise.all([studentSession.close(), staffPage.close()]);
    }

    const { data } = await supabase
      .from("gradebooks")
      .select("grading_policy")
      .eq("id", fixture2000.gradebook_id)
      .single();
    const stored = data?.grading_policy as { shared_retake_budgets?: { binding_from?: string }[] } | null;
    expect(stored?.shared_retake_budgets?.[0]).toBeDefined();
    expect(stored?.shared_retake_budgets?.[0].binding_from).toBeUndefined();

    // After a reload the saved policy is what the page reads.
    await page.reload();
    await expect(tableRegion(page)).toBeVisible({ timeout: 60_000 });
    await expect(
      page.getByRole("group", { name: "Triage filters" }).locator('[data-triage-filter="relies_on_bonus"]')
    ).toBeVisible();
    await expect(
      page.getByRole("group", { name: "Triage filters" }).locator('[data-triage-filter="capped"]')
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Grading Policy" }).click();
    await expect(json).toHaveValue(/"final-retakes"/);
    await expect(json).not.toHaveValue(/binding_from/);
    await expect(dialog.getByText(/^Valid: 11 tiers/)).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
  });
});

// =============================================================================================
// CS 2100
// =============================================================================================

let fixture2100: LadderFixture;

test.describe("Gradebook ladders: CS 2100 thresholds, drop-1 lab & lecture bump", () => {
  test.describe.configure({ mode: "serial" });
  test.use({ viewport: VIEWPORT, colorScheme: "light" });

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    fixture2100 = await createCs2100ThresholdsGradebook();
  });

  test("Marcus: A via earned Lecture activity bump (76% >= 70%), exam topics cap base at A- (max 91%)", async ({
    page
  }) => {
    await openStudentGradebook(page, fixture2100, "marcus");
    const region = studentRegion(page);
    const standing = region.getByRole("region", { name: "Standing summary" });

    await expect(headline(page)).toHaveText("A");
    await expect(standing.getByRole("group", { name: "Highest reachable" })).toContainText("A- without bonus");
    await expandLadder(region);
    await expect(ladderRow(page, "A")).toHaveAttribute("data-status", "reachable_via_modifier");
    await expect(ladderRow(page, "A")).toContainText("✦ Via Lecture activity bump: A- lifted to A");
    await expect(region.getByRole("button", { name: /^Lecture activity bump: ✓ Earned/ })).toBeVisible();
    await assertStudentPageAccessible(page, "CS 2100 student view, Marcus");
    await shoot(page, "cs2100-student-marcus");

    // Simulate forfeiting the lecture activity bump: A drops to Unreachable with rounded max 91% (need 93%).
    const bump = region.getByRole("button", { name: /^Lecture activity bump:/ });
    await bump.click();
    await expect(headline(page)).toHaveText("A-");
    await expect(ladderRow(page, "A")).toHaveAttribute("data-status", "unreachable");
    await expect(ladderRow(page, "A")).toContainText("✗ Exam topics: max 91% (need 93%)");
    await region.getByRole("button", { name: "Reset What-If" }).click();
    await expect(headline(page)).toHaveText("A");
  });

  test("Owen: failing Exam topics stays F even with 90% Lecture activities earned", async ({ page }) => {
    await openStudentGradebook(page, fixture2100, "owen");
    const region = studentRegion(page);
    await expect(headline(page)).toHaveText("F");
    await expect(region.getByRole("button", { name: /^Lecture activity bump: ✓ Earned/ })).toBeVisible();
    await expandLadder(region);
    await expect(ladderRow(page, "D-")).toHaveAttribute("data-status", "unreachable");
    await expect(ladderRow(page, "D-")).toContainText("✗ Exam topics: max 56% (need 60%)");
  });

  test("Instructor: CS 2100 triage chips, Marcus inspector, and CS 2100 policy template", async ({ page }) => {
    await loginAsUser(page, fixture2100.instructor, fixture2100.course);
    await openInstructorGradebook(page, fixture2100.course.id, CS2100_PERSONAS.length);
    await settleInstructorGradebook(page);
    await shoot(page, "cs2100-instructor-table", false);

    await expectTriage(page, "relies_on_bonus", ["Marcus Vance", "Nina Patel"]);
    await expectTriage(page, "has_unmet", ["Owen Park"]);

    await pickTriage(page, "relies_on_bonus");
    await openInspectorFor(page, "Marcus Vance");
    const dialog = inspector(page);
    await expect(dialog.getByText(/^Target: A$/)).toBeVisible();
    await expect(dialog.getByText(/^Next tier down: A-$/)).toBeVisible();
    await expect(dialog).toContainText("Via Lecture activity bump: A- lifted to A");
    await dialog.getByRole("button", { name: "Close" }).click();

    await page.getByRole("button", { name: "Grading Policy" }).click();
    const policyDialog = page.getByRole("dialog", { name: "Grading policy" });
    await policyDialog.getByRole("button", { name: "CS 2100 Thresholds + Lecture Bump Template" }).click();
    await expect(policyDialog.getByText(/^Valid: 11 tiers, 1 modifiers\.$/)).toBeVisible();
    await expect(policyDialog.getByText(/^Not in this gradebook:/)).toHaveCount(0);
    await policyDialog.getByRole("button", { name: "Cancel" }).click();
  });
});
