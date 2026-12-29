/**
 * #1010: moderation controls on a discussion thread follow moderate_discussion
 * (20261128120000_discussion_by_capability.sql). A default grader holds it and sees Pin, Mark
 * Duplicate and Edit on a student's post. A TA on a custom role with it turned off sees none of
 * them, but still sees the staff tools (Manage Error Pins), which stay on the staff check. Mark
 * Duplicate lists only the threads the database will merge with this one. A reply that is private
 * on its own shows "Staff only" and can't be marked as the answer (#1478); a reply that is private
 * only because its question is still can.
 */
import { expect, test, type Page } from "@playwright/test";
import {
  createClass,
  createUserInClass,
  gotoCourseUrlWhenHeadingVisible,
  loginAsUser,
  supabase,
  type TestingUser
} from "./TestingUtils";

test.describe.configure({ mode: "serial" });

test.describe("Discussion moderation controls follow moderate_discussion", () => {
  test.describe.configure({ timeout: 180_000 });
  let course: Awaited<ReturnType<typeof createClass>>;
  let grader: TestingUser;
  let noModTa: TestingUser;
  let asker: TestingUser;
  let replier: TestingUser;
  let rootId: number;
  let subject: string;
  /** Extra threads for the Mark Duplicate list: id and subject. */
  const others: Record<
    "publicOther" | "askerPrivate" | "askerPrivate2" | "replierPrivate",
    { id: number; subject: string }
  > = {} as never;

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    course = await createClass({ name: `E2E Discussion Gates ${suffix}` });
    grader = await createUserInClass({ role: "grader", class_id: course.id });
    noModTa = await createUserInClass({ role: "grader", class_id: course.id });
    asker = await createUserInClass({ role: "student", class_id: course.id });
    replier = await createUserInClass({ role: "student", class_id: course.id });
    const student = asker;

    const { data: topic, error: topicError } = await supabase
      .from("discussion_topics")
      .select("id")
      .eq("class_id", course.id)
      .order("ordinal", { ascending: true })
      .limit(1)
      .single();
    expect(topicError).toBeNull();
    subject = `E2E moderation gates ${suffix}`;
    const { data: thread, error: threadError } = await supabase
      .from("discussion_threads")
      .insert({
        subject,
        body: "A student's question",
        topic_id: topic!.id,
        is_question: true,
        instructors_only: false,
        author: student.private_profile_id,
        class_id: course.id,
        draft: false,
        root_class_id: course.id
      })
      .select("id")
      .single();
    expect(threadError).toBeNull();
    rootId = thread!.id;
    expect((await supabase.from("discussion_threads").update({ root: rootId }).eq("id", rootId)).error).toBeNull();
    // A reply by another student, so there is something to mark as the answer.
    const { error: replyError } = await supabase.from("discussion_threads").insert({
      subject: "Re",
      body: "Another student's reply",
      topic_id: topic!.id,
      is_question: false,
      instructors_only: false,
      author: replier.private_profile_id,
      class_id: course.id,
      draft: false,
      root_class_id: course.id,
      parent: rootId,
      root: rootId
    });
    expect(replyError).toBeNull();

    for (const [key, author, instructors_only] of [
      ["publicOther", replier, false],
      ["askerPrivate", asker, true],
      ["askerPrivate2", asker, true],
      ["replierPrivate", replier, true]
    ] as const) {
      const otherSubject = `E2E merge list ${key} ${suffix}`;
      const { data: other, error } = await supabase
        .from("discussion_threads")
        .insert({
          subject: otherSubject,
          body: `Body of ${key}`,
          topic_id: topic!.id,
          is_question: true,
          instructors_only,
          author: author.private_profile_id,
          class_id: course.id,
          draft: false,
          root_class_id: course.id
        })
        .select("id")
        .single();
      expect(error).toBeNull();
      expect(
        (await supabase.from("discussion_threads").update({ root: other!.id }).eq("id", other!.id)).error
      ).toBeNull();
      others[key] = { id: other!.id, subject: otherSubject };
    }

    // Replies the reply box can't make, written directly. The database decides what a reply
    // inherits when it is saved: a private reply in the public question is private on its own (staff
    // only), and a reply in a private question is private with its thread.
    for (const [root, body, instructors_only] of [
      [rootId, "A staff-only reply", true],
      [others.askerPrivate.id, "A reply in a private question", false]
    ] as const) {
      const { error } = await supabase.from("discussion_threads").insert({
        subject: "Re",
        body,
        topic_id: topic!.id,
        is_question: false,
        instructors_only,
        author: grader.private_profile_id,
        class_id: course.id,
        draft: false,
        root_class_id: course.id,
        parent: root,
        root
      });
      expect(error).toBeNull();
    }

    const { data: role, error: roleError } = await supabase
      .from("class_roles")
      .insert({ class_id: course.id, name: "No Moderation TA" })
      .select("id")
      .single();
    expect(roleError).toBeNull();
    expect(
      (
        await supabase
          .from("role_capabilities")
          .delete()
          .eq("role_id", role!.id)
          .eq("capability", "moderate_discussion")
      ).error
    ).toBeNull();
    expect(
      (
        await supabase
          .from("user_roles")
          .update({ class_role_id: role!.id })
          .eq("user_id", noModTa.user_id)
          .eq("class_id", course.id)
      ).error
    ).toBeNull();
  });

  // useCapability is false while loading, so a hidden button only means something once the
  // answer is in: wait for a successful lookup by the thread page itself, then for
  // ClassCapabilitiesProvider's loaded marker. The marker alone isn't enough (it also shows after
  // the lookup fails), and the course page's own lookup can answer while the thread page loads, so
  // only a response that arrives after the browser has switched to the thread page counts. The
  // course page's unfinished requests are cancelled at that switch.
  async function openThread(page: Page, user: TestingUser, id = rootId, title = subject) {
    await loginAsUser(page, user, course, true, { navigateTo: false });
    const threadPath = `/course/${course.id}/discussion/${id}`;
    let onThreadPage = false;
    const onNavigated = (frame: ReturnType<Page["mainFrame"]>) => {
      if (frame === page.mainFrame() && new URL(frame.url()).pathname === threadPath) onThreadPage = true;
    };
    page.on("framenavigated", onNavigated);
    const capabilities = page.waitForResponse(
      (r) => onThreadPage && r.url().includes("/rpc/user_class_capabilities") && r.status() === 200
    );
    await gotoCourseUrlWhenHeadingVisible(page, threadPath, title);
    await capabilities;
    page.off("framenavigated", onNavigated);
    await expect(page.locator('[data-capabilities-loaded="true"]').first()).toBeAttached();
    await expect(page.getByRole("button", { name: "Reply" }).first()).toBeVisible();
  }

  // The reply's own box: the innermost element holding both its text and its Reply link. Its Edit
  // control is a link with no address, so it has no link role and is found by its text.
  const replyContainer = (page: Page, text = "Another student's reply") =>
    page
      .locator("div")
      .filter({ hasText: text })
      .filter({ has: page.getByText("Reply", { exact: true }) })
      .last();
  const replyEdit = (page: Page) => replyContainer(page).getByText("Edit", { exact: true });

  test("a default grader sees the moderation controls", async ({ page }) => {
    await openThread(page, grader);
    await expect(page.getByRole("button", { name: "Pin", exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark duplicate", exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit", exact: true }).first()).toBeVisible();
    await expect(replyEdit(page)).toBeVisible();
    await expect(page.getByRole("button", { name: "Manage Error Pins" }).first()).toBeVisible();
  });

  test("a TA without moderate_discussion sees no moderation controls, but keeps the staff tools", async ({ page }) => {
    await openThread(page, noModTa);
    await expect(page.getByRole("button", { name: "Pin", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Mark duplicate", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(replyContainer(page)).toBeVisible();
    await expect(replyEdit(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Manage Error Pins" }).first()).toBeVisible();
  });

  test("Mark as Answer shows to the question's author and moderators, not to the reply's author", async ({ page }) => {
    const markAnswer = () => page.getByRole("button", { name: "Mark as Answer", exact: true });
    for (const [user, sees] of [
      [grader, true],
      [asker, true],
      [noModTa, false],
      [replier, false]
    ] as const) {
      await openThread(page, user);
      await expect(page.getByText("Another student's reply").first()).toBeVisible();
      await expect(markAnswer()).toHaveCount(sees ? 1 : 0);
    }
  });

  test("a staff-only reply shows Staff only and can't be marked as the answer (#1478)", async ({ page }) => {
    const markAnswer = (text: string) =>
      replyContainer(page, text).getByRole("button", { name: "Mark as Answer", exact: true });
    const staffOnlyBadge = (text: string) => replyContainer(page, text).getByText("Staff only", { exact: true });

    // A public question: the staff-only reply is labelled and offers no Mark as Answer; the public
    // reply still offers it.
    await openThread(page, grader);
    // Check what is present first: a toHaveCount(0) passes before the replies' buttons have rendered.
    await expect(staffOnlyBadge("A staff-only reply")).toBeVisible();
    await expect(markAnswer("Another student's reply")).toBeVisible();
    await expect(markAnswer("A staff-only reply")).toHaveCount(0);
    await expect(staffOnlyBadge("Another student's reply")).toHaveCount(0);

    // A private question: its reply is private with the thread, so no label and Mark as Answer works.
    await openThread(page, grader, others.askerPrivate.id, others.askerPrivate.subject);
    await expect(markAnswer("A reply in a private question")).toBeVisible();
    await expect(staffOnlyBadge("A reply in a private question")).toHaveCount(0);
  });

  test("Mark Duplicate lists only threads the database will merge with this one", async ({ page }) => {
    const listed = async (expected: string[], hidden: string[]) => {
      await page.getByRole("button", { name: "Mark duplicate", exact: true }).first().click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      for (const s of expected) await expect(dialog.getByText(s)).toBeVisible();
      for (const s of hidden) await expect(dialog.getByText(s)).toHaveCount(0);
      await page.keyboard.press("Escape");
    };

    // A public thread: other public threads, no private ones.
    await openThread(page, grader);
    await listed(
      [others.publicOther.subject],
      [others.askerPrivate.subject, others.askerPrivate2.subject, others.replierPrivate.subject]
    );

    // A private thread: nothing, since the database merges only public threads.
    await openThread(page, grader, others.askerPrivate.id, others.askerPrivate.subject);
    await listed(
      [],
      [others.askerPrivate2.subject, others.replierPrivate.subject, others.publicOther.subject, subject]
    );
  });
});
