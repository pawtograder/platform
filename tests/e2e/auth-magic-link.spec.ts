import { expect, test } from "../global-setup";
import { createClass, createUsersInClass, loginAsUserViaMagicLink } from "./TestingUtils";

/**
 * Dedicated coverage for the interactive `/auth/magic-link` page and `signInWithMagicLinkAction`
 * server action. General E2E specs use `loginAsUser`, which injects `@supabase/ssr` cookies
 * directly to avoid four full SSR navigations per test; this spec keeps the UI magic-link path
 * exercised in both Chromium and WebKit.
 */
test.describe("Magic link sign-in UI", () => {
  test("signs a user in through /auth/magic-link and opens their course", async ({ page }) => {
    const course = await createClass({ name: "Magic Link Auth Course" });
    const [student] = await createUsersInClass([
      { role: "student", class_id: course.id, name: "Magic Link Student", useMagicLink: true }
    ]);

    await loginAsUserViaMagicLink(page, student, course);
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}(/|$)`));
    await expect(page.getByRole("heading", { name: /Upcoming Assignments|Course/i }).first()).toBeVisible();
  });
});
