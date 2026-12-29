import type { AssignmentKind } from "@/lib/assignmentKinds";
import { TZDate } from "@date-fns/tz";
import { expect } from "../global-setup";
import type { Locator, Page } from "@playwright/test";

/**
 * Helpers for the New / Edit Assignment form (#1282). The assignment layout renders its page twice,
 * once hidden for narrow screens, so everything here picks the copy on screen.
 */
export const onScreen = (locator: Locator) => locator.filter({ visible: true });

/** A `datetime-local` value in the class time zone the fixtures use. */
export const toDateTimeLocal = (date: Date) => new TZDate(date, "America/New_York").toISOString().slice(0, 16);

export const kindCard = (page: Page, kind: AssignmentKind) => onScreen(page.getByTestId(`assignment-kind-${kind}`));
export const kindRadio = (page: Page, kind: AssignmentKind) => kindCard(page, kind).getByRole("radio");

export async function chooseKind(page: Page, kind: AssignmentKind) {
  await kindCard(page, kind).click();
  await expect(kindRadio(page, kind)).toBeChecked();
}

export async function openNewAssignment(page: Page, classId: number, kind?: AssignmentKind) {
  await page.goto(`/course/${classId}/manage/assignments/new`);
  await expect(page.getByRole("heading", { name: "New Assignment" })).toBeVisible();
  if (kind) await chooseKind(page, kind);
}

/** Opens a one-line settings row, such as "Branch rules", and returns its contents. */
export async function openSettingsRow(page: Page, title: string) {
  const row = onScreen(page.getByRole("group", { name: title, exact: true }));
  const open = row.getByRole("button", { name: `Change ${title}` });
  await open.click();
  await expect(row.getByRole("button", { name: `Close ${title}` })).toBeVisible();
  return row;
}

export async function fillBasics(page: Page, values: { title: string; slug: string; release: Date; due: Date }) {
  await page.getByLabel(/^Title/).fill(values.title);
  await page.getByLabel(/^Short name/).fill(values.slug);
  await page.getByLabel(/^Points/).fill("100");
  await page.getByLabel(/^Release/).fill(toDateTimeLocal(values.release));
  await page.getByLabel(/^Due/).fill(toDateTimeLocal(values.due));
}

export const createButton = (page: Page) => page.getByRole("button", { name: "Create assignment" });
export const saveButton = (page: Page) => onScreen(page.getByRole("button", { name: "Save changes" }));

/** The self-evaluation settings load in a second query, and the form can't set them until then. */
export async function waitForEditFormLoaded(page: Page, title: string) {
  await expect(onScreen(page.locator('input[name="title"]'))).toHaveValue(title, { timeout: 30_000 });
  await expect(onScreen(page.getByRole("group", { name: "Self-evaluation", exact: true }))).not.toContainText(
    "Loading",
    { timeout: 30_000 }
  );
}
