import { expect, test, type Page } from "@playwright/test";
import { addDays } from "date-fns";
import { COURSE_FEATURES } from "@/lib/courseFeatures";
import {
  createClass,
  createUserInClass,
  insertAssignment,
  insertPreBakedSubmission,
  loginAsUser,
  setCourseFeature,
  supabase
} from "./TestingUtils";
import { visualScreenshot } from "./VisualTestUtils";

// A 1x1 transparent PNG, enough for the template page to load.
const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

/** A 20-point exam whose structure is saved, and the instructor on its template page. */
async function openExamEditor(page: Page, { emptyRubric }: { emptyRubric: boolean }) {
  const course = await createClass({ name: "Exam save structure E2E" });
  // Paper exams are off unless a course opts in (#1196), and a new class has no `features`
  // entries at all, so without this the template route renders the "not enabled" notice
  // instead of the editor. Opting in here is what an instructor does before using the feature.
  await setCourseFeature(course.id, COURSE_FEATURES.EXAMS, true);
  const instructor = await createUserInClass({ role: "instructor", class_id: course.id });
  const assignment = await insertAssignment({
    class_id: course.id,
    name: "Midterm Exam",
    assignment_type: "exam",
    due_date: addDays(new Date(), 7).toISOString()
  });
  const rubricId = assignment.grading_rubric_id as number;
  // insertAssignment fills the grading rubric with demo parts. A new assignment's rubric starts empty.
  if (emptyRubric) {
    for (const table of ["rubric_checks", "rubric_criteria", "rubric_parts"] as const) {
      const { error } = await supabase.from(table).delete().eq("rubric_id", rubricId);
      expect(error).toBeNull();
    }
  }

  const { data: examId, error: examErr } = await supabase.rpc("exam_create", {
    p_assignment_id: assignment.id,
    p_source_type: "pdf",
    p_num_pages: 1
  });
  expect(examErr).toBeNull();
  const imagePath = `classes/${course.id}/exams/${examId}/template/page-1.png`;
  const up = await supabase.storage.from("exam-templates").upload(imagePath, PNG_1x1, {
    contentType: "image/png",
    upsert: true
  });
  expect(up.error).toBeNull();
  await supabase.from("exam_template_pages").insert({
    class_id: course.id,
    exam_id: examId as number,
    page_number: 1,
    image_path: imagePath,
    width: 1000,
    height: 1400
  });
  const { error: structErr } = await supabase.rpc("exam_upsert_questions_and_regions", {
    p_exam_id: examId as number,
    p_questions: [
      { client_id: "p1", parent_client_id: null, level: 1, ordinal: 0, label: "Part A" },
      { client_id: "q1", parent_client_id: "p1", level: 2, ordinal: 0, label: "Q1" },
      {
        client_id: "c1",
        parent_client_id: "q1",
        level: 3,
        ordinal: 0,
        label: "Item 1",
        answer_type: "free_text",
        points: 5
      },
      { client_id: "q2", parent_client_id: "p1", level: 2, ordinal: 1, label: "Q2" },
      {
        client_id: "c2",
        parent_client_id: "q2",
        level: 3,
        ordinal: 0,
        label: "Item 2",
        answer_type: "free_text",
        points: 15
      }
    ],
    p_regions: []
  });
  expect(structErr).toBeNull();

  await loginAsUser(page, instructor, course);
  await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/template`);
  await expect(page.getByText("L3").first()).toBeVisible();

  const examChecks = async () => {
    const { data } = await supabase
      .from("rubric_checks")
      .select("points, exam_question_id")
      .eq("rubric_id", rubricId)
      .not("exam_question_id", "is", null);
    return data ?? [];
  };
  return { examChecks, course, assignment };
}

test.describe("Exam structure editor", () => {
  test("Save structure builds an empty grading rubric", async ({ page }) => {
    const { examChecks } = await openExamEditor(page, { emptyRubric: true });
    expect(await examChecks()).toHaveLength(0);

    await page.getByRole("button", { name: "Save structure" }).click();
    await expect(page.getByText("Saved exam structure and built the rubric")).toBeVisible();

    const checks = await examChecks();
    expect(checks).toHaveLength(2);
    expect(checks.reduce((sum, c) => sum + Number(c.points), 0)).toBe(20);
  });

  test("Save structure leaves a rubric that already has parts alone", async ({ page }) => {
    const { examChecks } = await openExamEditor(page, { emptyRubric: false });

    await page.getByRole("button", { name: "Save structure" }).click();
    await expect(page.getByText(/To apply question changes to the rubric/)).toBeVisible();
    expect(await examChecks()).toHaveLength(0);
  });

  test("drawing an answer region clears the question picker, and the label sits above the box (#1273)", async ({
    page
  }) => {
    // Tall enough to show the whole template page: page.mouse doesn't scroll, so the drags must land on screen.
    await page.setViewportSize({ width: 1280, height: 1600 });
    await openExamEditor(page, { emptyRubric: true });
    const picker = page
      .locator("select", { has: page.locator("option", { hasText: "unassigned" }) })
      .filter({ visible: true });
    // ManageAssignmentNav renders the page twice (desktop and mobile) and hides one, so filter to visible.
    const pageImage = page.getByAltText("Template page 1").filter({ visible: true });
    // The image loads from a signed URL after the editor renders. Wait for it to decode before the first drag,
    // so the boxes are measured on the image rather than the placeholder, and so the capture below has the page.
    await expect(pageImage).toBeVisible();
    await expect
      .poll(() => pageImage.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
      .toBe(true);
    const drag = async (from: [number, number], to: [number, number]) => {
      const box = (await pageImage.boundingBox())!;
      await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 5 });
      await page.mouse.up();
    };

    await picker.selectOption({ label: "L3 Item 1" });
    await drag([0.2, 0.3], [0.6, 0.5]);
    const region = page.getByRole("button", { name: "Remove Item 1 region on page 1" });
    await expect(region).toBeVisible();
    await expect(picker).toHaveValue("");

    // A second drag without picking again asks for a question instead of adding another Item 1 box.
    await drag([0.2, 0.6], [0.6, 0.8]);
    await expect(page.getByText("Choose a question first")).toBeVisible();
    await expect(page.getByRole("button", { name: /region on page 1/ })).toHaveCount(1);

    // The label is a tag above the box, not a bar across the writing area.
    const regionBox = (await region.boundingBox())!;
    const labelBox = (await region.getByText("Item 1").boundingBox())!;
    expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(regionBox.y + 1);

    // Argos: the drawing surface with the region box and its label tag (#1349). The "Choose a question first"
    // toast from the second drag is a fixed overlay that an element capture would still include, so let it close.
    await expect(page.getByText("Choose a question first")).toBeHidden();
    await visualScreenshot(page, "Exam template editor - answer region with its label tag", {
      element: pageImage.locator("..")
    });
  });

  test("lists each question under its parent (#1264)", async ({ page }) => {
    await openExamEditor(page, { emptyRubric: true });
    // Each question row's only textbox is its label. The points inputs are spinbuttons.
    const labels = () => page.getByRole("textbox").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));

    // Loaded by level then ordinal, Item 1 used to show under Q2.
    await expect.poll(labels).toEqual(["Part A", "Q1", "Item 1", "Q2", "Item 2"]);

    // A new child of Q1 goes under Q1, not at the bottom of the list. Rows render Part A, Q1, Q2 with "+ child".
    await page.getByRole("button", { name: "+ child" }).nth(1).click();
    await expect.poll(labels).toEqual(["Part A", "Q1", "Item 1", "Item 3", "Q2", "Item 2"]);

    await page.getByRole("button", { name: "Save structure" }).click();
    await expect(page.getByText("Saved exam structure and built the rubric")).toBeVisible();
    await page.reload();
    await expect.poll(labels).toEqual(["Part A", "Q1", "Item 1", "Item 3", "Q2", "Item 2"]);
  });
});

test("Scan & Match without a template links to the template page (#1273)", async ({ page }) => {
  const course = await createClass({ name: "Exam scans empty state E2E" });
  await setCourseFeature(course.id, COURSE_FEATURES.EXAMS, true);
  const instructor = await createUserInClass({ role: "instructor", class_id: course.id });
  const assignment = await insertAssignment({
    class_id: course.id,
    name: "Midterm Exam",
    assignment_type: "exam",
    due_date: addDays(new Date(), 7).toISOString()
  });
  await loginAsUser(page, instructor, course);
  const exam = `/course/${course.id}/manage/assignments/${assignment.id}/exam`;
  await page.goto(`${exam}/scans`);
  await page.getByRole("link", { name: "Go to Template & Regions" }).click();
  await expect(page).toHaveURL(new RegExp(`${exam}/template$`));
});

test.describe("Out-of-date rubric notice (#1190)", () => {
  const notice = (page: Page) => page.getByRole("status").filter({ hasText: "doesn't match the saved questions" });

  /**
   * Saves, then waits for the editor to reload the saved questions. Typing before that reload lands gets
   * overwritten by it, so an edit made right after a save can silently revert.
   */
  async function saveAndReload(page: Page) {
    const reloaded = page.waitForResponse(
      (r) => r.url().includes("/rest/v1/exam_question_regions") && r.request().method() === "GET"
    );
    await page.getByRole("button", { name: "Save structure" }).click();
    await reloaded;
  }

  test("shows after a saved points change, and Build rubric from exam clears it", async ({ page }) => {
    const { examChecks } = await openExamEditor(page, { emptyRubric: true });
    await saveAndReload(page);
    await expect(page.getByText("Saved exam structure and built the rubric")).toBeVisible();
    await expect(notice(page)).toBeHidden();

    // Item 1 is the first leaf, so its points box is the first number input.
    await page.getByRole("spinbutton").first().fill("10");
    await expect(page.getByRole("spinbutton").first()).toHaveValue("10");
    await page.getByRole("button", { name: "Save structure" }).click();
    await expect(notice(page)).toBeVisible();

    await page.getByRole("button", { name: "Build rubric from exam" }).click();
    await expect(page.getByText("Rubric built from exam structure")).toBeVisible();
    await expect(notice(page)).toBeHidden();
    const checks = await examChecks();
    expect(checks.reduce((sum, c) => sum + Number(c.points), 0)).toBe(25);
  });

  test("goes away once the assignment has submissions", async ({ page }) => {
    const { course, assignment } = await openExamEditor(page, { emptyRubric: true });
    await saveAndReload(page);
    await expect(page.getByText("Saved exam structure and built the rubric")).toBeVisible();
    await page.getByRole("spinbutton").first().fill("10");
    await expect(page.getByRole("spinbutton").first()).toHaveValue("10");
    await page.getByRole("button", { name: "Save structure" }).click();
    await expect(notice(page)).toBeVisible();

    // Once a student submits, Build no longer refreshes points, so it couldn't clear the notice.
    const student = await createUserInClass({ role: "student", class_id: course.id });
    await insertPreBakedSubmission({
      student_profile_id: student.private_profile_id,
      assignment_id: assignment.id,
      class_id: course.id
    });
    // The notice is decided after the page loads, so wait for that check's submissions count before
    // asserting it's gone. Otherwise this passes just by looking too early.
    const submissionsCounted = page.waitForResponse(
      (r) => r.url().includes("/rest/v1/submissions") && r.request().method() === "HEAD"
    );
    await page.reload();
    await expect(page.getByText("L3").first()).toBeVisible();
    await submissionsCounted;
    await expect(notice(page)).toBeHidden();
  });
});
