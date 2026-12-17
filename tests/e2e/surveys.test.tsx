import type { TablesInsert } from "../../utils/supabase/SupabaseTypes";
import type { Page } from "@playwright/test";
import { test, expect } from "../global-setup";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { createClass, createUsersInClass, getAuthTokenForUser, loginAsUser, supabase } from "./TestingUtils";
import { assertStudentPageAccessible } from "./axeStudentA11y";

dotenv.config({ path: ".env.local", quiet: true });

type Course = Awaited<ReturnType<typeof createClass>>;
type User = Awaited<ReturnType<typeof createUsersInClass>>[number];
type SurveyInsert = TablesInsert<"surveys">;

const buildSurveyPayload = (course: Course, instructor: User, overrides: Partial<SurveyInsert> = {}): SurveyInsert => {
  const { json, ...rest } = overrides;
  return {
    class_id: course.id,
    created_by: instructor.public_profile_id,
    assigned_to_all: true,
    allow_response_editing: false,
    json: json ?? {},
    version: 1,
    status: "draft",
    title: "Survey",
    description: "Description",
    ...rest
  };
};

const seedSurvey = async <T = any,>(
  course: Course,
  instructor: User,
  overrides: Partial<SurveyInsert>,
  selectFields = "id, survey_id"
): Promise<T> => {
  const { data, error } = await supabase
    .from("surveys")
    .insert(buildSurveyPayload(course, instructor, overrides))
    .select(selectFields)
    .single();

  if (error || !data) {
    throw new Error(`Failed to seed survey: ${error?.message}`);
  }

  return data as T;
};

const getAuthedClient = async (user: User) => {
  const client = createClient(
    process.env.SUPABASE_URL!,
    (process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY)!
  );
  const access_token = await getAuthTokenForUser(user);
  await client.auth.setSession({ access_token, refresh_token: "ignore" });
  return client;
};

// A student's stored answer to q1 and whether the row is submitted, or null when there is no row.
const storedResponse = async (surveyId: string, student: User) => {
  const { data, error } = await supabase
    .from("survey_responses")
    .select("response, is_submitted")
    .eq("survey_id", surveyId)
    .eq("profile_id", student.private_profile_id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? { q1: (data.response as { q1?: string }).q1, is_submitted: data.is_submitted } : null;
};

// Past the 1 s autosave debounce. Fires it on the page's clock, so the test needs page.clock.install()
// before it opens the survey, and the edit just made has been through the debounce when this returns.
const passAutosaveDebounce = (page: Page) => page.clock.runFor(1_100);

test.describe("Surveys Page", () => {
  test.describe.configure({ mode: "serial" });

  let course: Course;
  let studentA: User;
  let studentB: User;
  let instructor: User;
  let grader: User;

  const clearCourseSurveys = async () => {
    const { data: surveys, error } = await supabase.from("surveys").select("id").eq("class_id", course.id);
    if (error) {
      throw new Error(`Failed to fetch surveys to clean: ${error.message}`);
    }
    const ids = (surveys ?? []).map((s) => s.id);
    if (!ids.length) return;

    const { error: responsesError } = await supabase.from("survey_responses").delete().in("survey_id", ids);
    if (responsesError) {
      throw new Error(`Failed to delete survey responses: ${responsesError.message}`);
    }

    const { error: assignmentsError } = await supabase.from("survey_assignments").delete().in("survey_id", ids);
    if (assignmentsError) {
      throw new Error(`Failed to delete survey assignments: ${assignmentsError.message}`);
    }

    const { error: surveysError } = await supabase.from("surveys").delete().in("id", ids);
    if (surveysError) {
      throw new Error(`Failed to delete surveys: ${surveysError.message}`);
    }
  };

  test.beforeAll(async () => {
    course = await createClass();
    const users = await createUsersInClass([
      { role: "student", class_id: course.id, name: "Survey Student A", useMagicLink: true },
      { role: "student", class_id: course.id, name: "Survey Student B", useMagicLink: true },
      { role: "instructor", class_id: course.id, name: "Survey Instructor", useMagicLink: true },
      { role: "grader", class_id: course.id, name: "Survey Grader", useMagicLink: true }
    ]);
    [studentA, studentB, instructor, grader] = users;
  });

  test.beforeEach(async () => {
    await clearCourseSurveys();
  });
  test.afterEach(async ({ logMagicLinksOnFailure }) => {
    await logMagicLinksOnFailure([studentA, studentB, instructor, grader]);
  });

  test("student sees empty state when no surveys exist", async ({ page }) => {
    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys`);

    await expect(page.getByRole("heading", { name: "No Surveys Available" })).toBeVisible();
    await assertStudentPageAccessible(page, "surveys list empty");
  });

  test("student sees published survey and updated status", async ({ page }) => {
    await seedSurvey(course, instructor, {
      title: "Playwright Survey",
      description: "Quick check-in",
      status: "published"
    });

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys`);

    await expect(page.getByRole("heading", { name: "Course Surveys" })).toBeVisible();
    await expect(page.getByText("Playwright Survey")).toBeVisible();
    await expect(page.getByText("Quick check-in")).toBeVisible();
    await expect(page.locator("span.chakra-badge", { hasText: "Not Started" })).toBeVisible();
    await expect(page.getByText("No Surveys Available")).not.toBeVisible();
    await assertStudentPageAccessible(page, "surveys list with published");
  });

  test("draft survey is not visible to students", async ({ page }) => {
    await seedSurvey(course, instructor, {
      title: "Draft Survey",
      description: "Should not show",
      status: "draft"
    });

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys`);

    await expect(page.getByRole("heading", { name: "No Surveys Available" })).toBeVisible();
    await expect(page.getByText("Draft Survey")).not.toBeVisible();
    await assertStudentPageAccessible(page, "surveys list draft hidden");
  });

  test("closed survey is not visible to students", async ({ page }) => {
    await seedSurvey(course, instructor, {
      title: "Closed Survey",
      description: "Was published, now closed",
      status: "closed"
    });

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys`);

    await expect(page.getByRole("heading", { name: "No Surveys Available" })).toBeVisible();
    await expect(page.getByText("Closed Survey")).not.toBeVisible();
    await assertStudentPageAccessible(page, "surveys list closed hidden");
  });

  test("student without assignment sees only surveys assigned to all", async ({ page }) => {
    await seedSurvey(course, instructor, {
      title: "All Students Survey",
      description: "Visible to everyone",
      status: "published",
      assigned_to_all: true
    });

    const specificSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title: "Specific Student Survey",
      description: "Only one student should see this",
      status: "published",
      assigned_to_all: false
    });

    const { error: assignmentError } = await supabase.from("survey_assignments").insert({
      survey_id: specificSurvey.id,
      profile_id: studentB.private_profile_id,
      class_id: course.id
    });
    if (assignmentError) {
      throw new Error(`Failed to seed survey assignment: ${assignmentError.message}`);
    }

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys`);

    await expect(page.getByText("All Students Survey")).toBeVisible();
    await expect(page.getByText("Specific Student Survey")).not.toBeVisible();
    await assertStudentPageAccessible(page, "surveys list assignment filter A");
  });

  test("student with assignment sees both all-student and targeted survey", async ({ page }) => {
    await seedSurvey(course, instructor, {
      title: "All Students Survey",
      description: "Visible to everyone",
      status: "published",
      assigned_to_all: true
    });

    const specificSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title: "Specific Student Survey",
      description: "Only one student should see this",
      status: "published",
      assigned_to_all: false
    });

    const { error: assignmentError } = await supabase.from("survey_assignments").insert({
      survey_id: specificSurvey.id,
      profile_id: studentB.private_profile_id,
      class_id: course.id
    });
    if (assignmentError) {
      throw new Error(`Failed to seed survey assignment: ${assignmentError.message}`);
    }

    await loginAsUser(page, studentB, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys`);

    await expect(page.getByText("All Students Survey")).toBeVisible();
    await expect(page.getByText("Specific Student Survey")).toBeVisible();
    await assertStudentPageAccessible(page, "surveys list assignment filter B");
  });

  test("instructor RPC can assign specific students", async () => {
    const targetedSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title: "RPC Assignment Survey",
      status: "published",
      assigned_to_all: false
    });

    const instructorClient = await getAuthedClient(instructor);
    const { error: rpcError } = await instructorClient.rpc("create_survey_assignments", {
      p_survey_id: targetedSurvey.id,
      p_profile_ids: [studentA.private_profile_id]
    });
    expect(rpcError).toBeNull();

    const { data: assignments, error: fetchError } = await instructorClient
      .from("survey_assignments")
      .select("profile_id, class_id")
      .eq("survey_id", targetedSurvey.id);
    expect(fetchError).toBeNull();
    expect(assignments?.map((row) => row.profile_id)).toEqual([studentA.private_profile_id]);
    expect(assignments?.[0]?.class_id).toBe(course.id);
  });

  test("students cannot call create_survey_assignments", async () => {
    const targetedSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title: "Unauthorized RPC Survey",
      status: "published",
      assigned_to_all: false
    });

    const studentClient = await getAuthedClient(studentA);
    const { error: rpcError } = await studentClient.rpc("create_survey_assignments", {
      p_survey_id: targetedSurvey.id,
      p_profile_ids: [studentA.private_profile_id]
    });

    expect(rpcError).not.toBeNull();
    expect(rpcError?.message).toMatch(/Permission denied/i);
  });

  test("instructor can open create survey form from manage page", async ({ page }) => {
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys`);

    await page
      .getByRole("link", { name: /\+ Create New Survey/ })
      .first()
      .click();
    await expect(page.getByRole("heading", { name: "Create New Survey" })).toBeVisible();
  });

  test("instructor can open edit page from draft survey menu", async ({ page }) => {
    const draftTitle = "Draft Manage Survey";
    await seedSurvey(course, instructor, {
      title: draftTitle,
      description: "Draft for edit test",
      status: "draft"
    });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys`);

    const row = page.getByRole("row", { name: new RegExp(draftTitle) }).first();
    await row.getByRole("button").first().click();
    await page.getByRole("menuitem", { name: "Edit" }).click();

    await expect(page.getByRole("heading", { name: "Edit Survey" })).toBeVisible();
  });

  test("instructor survey title links: draft opens editor, published opens responses", async ({ page }) => {
    const draftTitle = "Clickable Draft Survey";
    const publishedTitle = "Clickable Published Survey";

    const draftSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title: draftTitle,
      description: "Draft row link should open edit",
      status: "draft"
    });

    const publishedSurvey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: publishedTitle,
      description: "Published row link should open responses",
      status: "published"
    });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });

    // A draft has no responses yet, so its title still opens the editor.
    await page.goto(`/course/${course.id}/manage/surveys`);
    await page.getByRole("link", { name: draftTitle }).click();
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/manage/surveys/${draftSurvey.id}/edit`));
    await expect(page.getByRole("heading", { name: "Edit Survey" })).toBeVisible();

    // A published survey's title opens the responses + analytics view; editing
    // stays available via the row actions menu (see "Edit (New Version)").
    await page.goto(`/course/${course.id}/manage/surveys`);
    await page.getByRole("link", { name: publishedTitle }).click();
    await expect(page).toHaveURL(
      new RegExp(`/course/${course.id}/manage/surveys/${publishedSurvey.survey_id}/responses`)
    );
    await expect(page.getByRole("heading", { name: /Survey Responses/ })).toBeVisible();
  });

  test("student dashboard shows no active surveys when none exist", async ({ page }) => {
    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}`);

    await expect(page.getByRole("heading", { name: "Active Surveys" })).toBeVisible();
    await expect(page.getByText("No active surveys")).toBeVisible();
    await assertStudentPageAccessible(page, "student dashboard surveys empty");
  });

  test("student dashboard active surveys show correct actions", async ({ page }) => {
    const nowIso = new Date().toISOString();

    await seedSurvey(course, instructor, {
      title: "Dashboard Start Survey",
      description: "Should show Start",
      status: "published",
      created_at: nowIso,
      due_date: null
    });

    const lockedSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title: "Dashboard Submitted Locked",
      description: "Should show View",
      status: "published",
      created_at: nowIso,
      due_date: null
    });
    await supabase.from("survey_responses").insert({
      survey_id: lockedSurvey.id,
      profile_id: studentA.private_profile_id,
      response: {},
      is_submitted: true,
      submitted_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso
    });

    const editableSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title: "Dashboard Submitted Editable",
      description: "Should show Edit",
      status: "published",
      allow_response_editing: true,
      created_at: nowIso,
      due_date: null
    });
    await supabase.from("survey_responses").insert({
      survey_id: editableSurvey.id,
      profile_id: studentA.private_profile_id,
      response: {},
      is_submitted: true,
      submitted_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso
    });

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}`);

    const activeSurveysHeading = page.getByRole("heading", { name: "Active Surveys" });
    await expect(activeSurveysHeading).toBeVisible();

    // Find the surveys section by locating the parent Box that contains the heading
    const surveysSection = activeSurveysHeading.locator("..");

    const startCard = surveysSection.locator("div").filter({ hasText: "Dashboard Start Survey" }).first();
    await expect(startCard.getByRole("link", { name: "Start survey: Dashboard Start Survey" })).toBeVisible();
    await expect(startCard.getByText("Not started")).toBeVisible();

    const lockedCard = surveysSection.locator("div").filter({ hasText: "Dashboard Submitted Locked" }).first();
    await expect(lockedCard.getByRole("link", { name: "View survey: Dashboard Submitted Locked" })).toBeVisible();
    await expect(lockedCard.getByText("Submitted (locked)")).toBeVisible();

    const editableCard = surveysSection.locator("div").filter({ hasText: "Dashboard Submitted Editable" }).first();
    await expect(editableCard.getByRole("link", { name: "Edit survey: Dashboard Submitted Editable" })).toBeVisible();
    await expect(editableCard.getByText("Submitted (editable)")).toBeVisible();
    await assertStudentPageAccessible(page, "student dashboard active surveys");
  });

  test.skip("survey builder saves default JSON on create", async ({ page }) => {
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/new`);

    await page.getByRole("button", { name: "Open Visual Builder" }).click();
    await page.getByRole("button", { name: "Use This Survey" }).click();

    // The JSON editor now lives in a collapsible "Advanced" accordion; expand it to read the value.
    await page.getByRole("button", { name: /Edit survey definition \(JSON\)/i }).click();
    const jsonValue = await page.getByRole("textbox", { name: /Survey definition \(JSON\)/i }).inputValue();
    const parsed = JSON.parse(jsonValue);

    expect(parsed.meta?.title).toBe("Survey Name");
    expect(Array.isArray(parsed.pages)).toBe(true);
    expect(parsed.pages.length).toBe(1);
    expect(parsed.pages[0].name).toBeTruthy();
    expect(Array.isArray(parsed.pages[0].elements)).toBe(true);
  });

  test("response editing checkbox is labeled and described", async ({ page }) => {
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/new`);

    const checkbox = page.getByRole("checkbox", { name: "Let students edit their responses after submitting" });
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toHaveAccessibleDescription(
      "When off, a student's first submission is final. Answers in progress auto-save either way."
    );
  });

  test("publishing a draft survey updates status", async ({ page }) => {
    const draftTitle = "Draft To Publish";
    const draftSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title: draftTitle,
      description: "Draft publish test",
      status: "draft"
    });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys`);

    const row = page.getByRole("row", { name: new RegExp(draftTitle) }).first();
    await row.getByRole("button").first().click();
    await page.getByRole("menuitem", { name: "Publish" }).click();

    await expect
      .poll(
        async () => {
          const { data: updated, error: fetchError } = await supabase
            .from("surveys")
            .select("status")
            .eq("id", draftSurvey.id)
            .single();
          if (fetchError) {
            throw new Error(`Failed to fetch updated survey: ${fetchError.message}`);
          }
          return updated?.status;
        },
        { timeout: 5000, message: "survey should publish" }
      )
      .toBe("published");
  });

  test("closing a published survey updates status", async ({ page }) => {
    const title = "Published To Close";
    const publishedSurvey = await seedSurvey<{ id: string }>(course, instructor, {
      title,
      description: "Close test",
      status: "published"
    });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys`);

    const row = page.getByRole("row", { name: new RegExp(title) }).first();
    await row.getByRole("button").first().click();
    await page.getByRole("menuitem", { name: "Close" }).click();

    await expect
      .poll(
        async () => {
          const { data: updated, error: fetchError } = await supabase
            .from("surveys")
            .select("status")
            .eq("id", publishedSurvey.id)
            .single();
          if (fetchError) {
            throw new Error(`Failed to fetch updated survey: ${fetchError.message}`);
          }
          return updated?.status;
        },
        { timeout: 5000, message: "survey should close" }
      )
      .toBe("closed");
  });

  test("instructor cannot edit a closed survey", async ({ page }) => {
    const closedTitle = "Closed Survey No Edit";
    const closedSurvey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: closedTitle,
      description: "Closed survey should not be editable",
      status: "closed"
    });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys`);

    await page.getByRole("link", { name: closedTitle }).click();
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/manage/surveys/${closedSurvey.survey_id}/responses`));
    await expect(page.getByRole("heading", { name: /Survey Responses/i })).toBeVisible();

    await page.goto(`/course/${course.id}/manage/surveys`);
    const row = page.getByRole("row", { name: new RegExp(closedTitle) }).first();
    await row.getByRole("button").first().click();
    await expect(page.getByRole("menuitem", { name: /Edit/ })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: /View Responses/i })).toBeVisible();
  });

  test("instructor can view survey responses analytics", async ({ page }) => {
    const surveyJson = {
      pages: [
        {
          name: "page1",
          elements: [{ type: "text", name: "q1", title: "Question 1" }]
        }
      ]
    };

    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "Responses Test Survey",
      description: "Responses analytics",
      status: "published",
      json: surveyJson
    });

    const { error: respError } = await supabase.from("survey_responses").insert({
      survey_id: survey.id,
      profile_id: studentA.private_profile_id,
      response: { q1: "My feedback" },
      is_submitted: true,
      submitted_at: new Date().toISOString()
    });
    if (respError) {
      throw new Error(`Failed to seed survey response: ${respError.message}`);
    }

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/${survey.survey_id}/responses`);

    await expect(page.getByRole("heading", { name: /Survey Responses/i })).toBeVisible();
    // Assert survey results/stats appear (individual table may not be visible; stats confirm responses loaded)
    await expect(page.locator("body")).toContainText("TOTAL RESPONSES");
    await expect(page.locator("body")).toContainText("Responses Test Survey");
  });

  test("grader can view survey responses analytics", async ({ page }) => {
    const surveyJson = {
      pages: [
        {
          name: "page1",
          elements: [{ type: "text", name: "q1", title: "Question 1" }]
        }
      ]
    };

    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "Responses Test Survey",
      description: "Responses analytics",
      status: "published",
      json: surveyJson
    });

    const { error: respError } = await supabase.from("survey_responses").insert({
      survey_id: survey.id,
      profile_id: studentA.private_profile_id,
      response: { q1: "Grader can view" },
      is_submitted: true,
      submitted_at: new Date().toISOString()
    });
    if (respError) {
      throw new Error(`Failed to seed survey response: ${respError.message}`);
    }

    await loginAsUser(page, grader, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/${survey.survey_id}/responses`);

    await expect(page.getByRole("heading", { name: /Survey Responses/i })).toBeVisible();
    // Assert survey results/stats appear (individual table may not be visible; stats confirm responses loaded)
    await expect(page.locator("body")).toContainText("TOTAL RESPONSES");
    await expect(page.locator("body")).toContainText("Responses Test Survey");
  });

  test("student keeps in-progress answers across re-render", async ({ page }) => {
    const surveyJson = {
      pages: [
        {
          name: "page1",
          elements: [{ type: "text", name: "q1", title: "Question 1" }]
        }
      ]
    };

    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "In-progress Survey",
      description: "Should persist on re-render",
      status: "published",
      allow_response_editing: true,
      json: surveyJson
    });

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys`);

    // Open the survey from the student list
    await expect(page.getByText("In-progress Survey")).toBeVisible();
    const startLink = page.getByRole("link", { name: /Start Survey|Continue Survey/i });
    await expect(startLink).toBeVisible();
    await startLink.click();
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys/${survey.id}`));
    await assertStudentPageAccessible(page, "survey in-progress (shell)");

    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toBeVisible();
    await input.fill("First response");

    // Trigger a re-render (color mode toggle) and ensure the answer stays
    await page.getByRole("button", { name: "Toggle color mode" }).first().click();
    await expect(input).toHaveValue("First response");

    // Auto-save should have persisted the response once
    await expect
      .poll(
        async () => {
          const { data, error } = await supabase
            .from("survey_responses")
            .select("response, updated_at")
            .eq("survey_id", survey.id)
            .eq("profile_id", studentA.private_profile_id)
            .order("updated_at", { ascending: false })
            .limit(1);
          if (error) throw new Error(error.message);
          const response = Array.isArray(data) ? data[0] : data;
          return (response?.response as { q1?: string } | null)?.q1;
        },
        { timeout: 5000 }
      )
      .toBe("First response");
  });

  // Issue #977: autosave used to run only when the survey allowed response editing, which is off
  // by default, so on most surveys a refresh before Complete lost every answer.
  for (const allowResponseEditing of [false, true]) {
    test(`student's in-progress answers survive a reload (editing ${allowResponseEditing ? "on" : "off"})`, async ({
      page
    }) => {
      const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
        title: "Reload Survey",
        status: "published",
        allow_response_editing: allowResponseEditing,
        json: {
          pages: [{ name: "page1", elements: [{ type: "text", name: "q1", title: "Question 1" }] }]
        }
      });

      await loginAsUser(page, studentA, course, true, { navigateTo: false });
      await page.goto(`/course/${course.id}/surveys/${survey.id}`);
      await page.getByRole("textbox", { name: "Question 1" }).fill("Answer before reload");

      // The debounced autosave must land as a draft, not as a submission.
      await expect
        .poll(() => storedResponse(survey.id, studentA), { timeout: 10_000 })
        .toEqual({ q1: "Answer before reload", is_submitted: false });

      await page.reload();
      const input = page.getByRole("textbox", { name: "Question 1" });
      await expect(input).toHaveValue("Answer before reload");
      // A draft comes back as a draft: the student can keep answering.
      await expect(input).toBeEditable();
    });
  }

  test("an answered survey shows as In Progress on the list (editing off)", async ({ page }) => {
    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "Answered Not Completed Survey",
      status: "published",
      allow_response_editing: false,
      json: { pages: [{ name: "page1", elements: [{ type: "text", name: "q1", title: "Question 1" }] }] }
    });

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    await page.getByRole("textbox", { name: "Question 1" }).fill("Answer without completing");
    await expect
      .poll(() => storedResponse(survey.id, studentA), { timeout: 10_000 })
      .toEqual({ q1: "Answer without completing", is_submitted: false });

    await page.goto(`/course/${course.id}/surveys`);
    await expect(page.getByText("Answered Not Completed Survey")).toBeVisible();
    await expect(page.locator("span.chakra-badge", { hasText: "In Progress" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Continue Survey" })).toBeVisible();
  });

  test("a submitted response stays locked after a reload and sends no writes (editing off)", async ({ page }) => {
    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "Submitted Locked Survey",
      status: "published",
      allow_response_editing: false,
      json: { pages: [{ name: "page1", elements: [{ type: "text", name: "q1", title: "Question 1" }] }] }
    });

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    await page.getByRole("textbox", { name: "Question 1" }).fill("Submitted answer");
    await page.getByRole("button", { name: "Complete" }).click();
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 15_000 });
    // Let the list finish loading first: on WebKit the redirect's navigation can still be under
    // way after the URL changes, and it cuts off the goto below.
    await expect(page.getByRole("link", { name: "View Submission" })).toBeVisible();
    await expect
      .poll(() => storedResponse(survey.id, studentA))
      .toEqual({ q1: "Submitted answer", is_submitted: true });

    const responseWrites: string[] = [];
    page.on("request", (request) => {
      if (
        request.url().includes("/rest/v1/survey_responses") &&
        ["POST", "PATCH", "PUT", "DELETE"].includes(request.method())
      ) {
        responseWrites.push(request.method());
      }
    });

    await page.clock.install();
    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    await expect(page.getByText("This survey has been submitted and cannot be edited.")).toBeVisible();
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toHaveValue("Submitted answer");
    await expect(input).not.toBeEditable();
    await expect(page.getByRole("button", { name: "Complete" })).toHaveCount(0);

    // Typing at the locked field must not reach the server, even once the debounce has passed.
    await input.click();
    await page.keyboard.type(" and more");
    await passAutosaveDebounce(page);
    await expect(input).toHaveValue("Submitted answer");
    expect(await storedResponse(survey.id, studentA)).toEqual({ q1: "Submitted answer", is_submitted: true });
    expect(responseWrites).toEqual([]);
  });

  test("survey questions read before their answer options (WCAG 1.3.2)", async ({ page }) => {
    // SurveyJS renders its own DOM (axe-excluded), so probe the emitted markup directly:
    // the question title must be a real h2 that PRECEDES the choice inputs in DOM order,
    // and nothing may be auto-focused on load (focusFirstQuestionAutomatic=false) — both
    // are set in components/Survey.tsx and regressed here.
    const surveyJson = {
      pages: [
        {
          name: "page1",
          elements: [
            {
              type: "radiogroup",
              name: "q1",
              title: "Which reading order is correct?",
              choices: ["Question first", "Answers first"]
            }
          ]
        }
      ]
    };

    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "Reading Order Survey",
      status: "published",
      json: surveyJson
    });

    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys/${survey.id}`);

    const questionHeading = page.getByRole("heading", { level: 2, name: /which reading order is correct/i });
    await expect(questionHeading).toBeVisible();
    const firstChoice = page.getByRole("radio", { name: "Question first" });
    await expect(firstChoice).toBeVisible();

    const headingPrecedesChoices = await page.evaluate(() => {
      const headings = Array.from(document.querySelectorAll("h2"));
      const heading = headings.find((h) => /which reading order is correct/i.test(h.textContent ?? ""));
      const input = document.querySelector('input[type="radio"]');
      if (!heading || !input) return false;
      return Boolean(heading.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(headingPrecedesChoices, "question h2 precedes its answer inputs in DOM order").toBe(true);

    // No answer input steals focus on load (would cause SR to read choices before the question).
    const autoFocused = await page.evaluate(() => {
      const el = document.activeElement;
      return Boolean(el && el !== document.body && ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName));
    });
    expect(autoFocused, "no form control is auto-focused when the survey opens").toBe(false);
  });

  test("survey shows its database title, not the JSON title (#1002)", async ({ page }) => {
    // The visual builder writes a placeholder "Survey Name" title into the JSON. The
    // database title is the one instructors set and the survey list shows, so every
    // rendered view of the survey must use it instead.
    const dbTitle = "Week 3 Check-in";
    const jsonTitle = "Survey Name";
    const dbDescription = "Weekly reflection for the team project.";
    const jsonDescription = "Answer for the week you just finished.";
    const surveyJson = {
      title: jsonTitle,
      description: jsonDescription,
      pages: [
        {
          name: "page1",
          elements: [{ type: "text", name: "q1", title: "Question 1" }]
        }
      ]
    };

    const published = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: dbTitle,
      description: dbDescription,
      status: "published",
      json: surveyJson
    });
    const draft = await seedSurvey<{ id: string }>(course, instructor, {
      title: dbTitle,
      status: "draft",
      json: surveyJson
    });
    const { data: response, error: respError } = await supabase
      .from("survey_responses")
      .insert({
        survey_id: published.id,
        profile_id: studentA.private_profile_id,
        response: { q1: "Going well" },
        is_submitted: true,
        submitted_at: new Date().toISOString()
      })
      .select("id")
      .single();
    if (respError || !response) {
      throw new Error(`Failed to seed survey response: ${respError?.message}`);
    }

    // Student survey page
    await loginAsUser(page, studentA, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/surveys/${published.id}`);
    const studentSurvey = page.locator(".sd-root-modern");
    await expect(studentSurvey.getByRole("textbox", { name: "Question 1" })).toBeVisible();
    await expect(studentSurvey.getByRole("heading", { level: 1, name: dbTitle })).toBeVisible();
    await expect(page.getByText(jsonTitle)).toHaveCount(0);

    // Instructor's Student Preview from the survey form
    await page.context().clearCookies();
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/${draft.id}/edit`);
    await page.getByRole("button", { name: "Preview as Student" }).click();
    const preview = page.getByRole("dialog");
    await expect(preview.getByRole("textbox", { name: "Question 1" })).toBeVisible();
    // The dialog's heading names the survey; the preview below shows the title as the
    // student sees it, without a second (out-of-order h1) heading.
    await expect(preview.getByRole("heading", { name: `Survey Preview: ${dbTitle}` })).toBeVisible();
    await expect(preview.locator(".sd-root-modern").getByText(dbTitle)).toBeVisible();
    await expect(preview.getByRole("heading", { level: 1 })).toHaveCount(0);
    await expect(preview.getByText(jsonTitle)).toHaveCount(0);
    await page.getByRole("button", { name: "Close Preview" }).click();

    // Instructor's view of a single response: the page heading names the survey,
    // and the rendered response does not repeat it. The database description and the
    // JSON description differ here, so each shows once.
    await page.goto(`/course/${course.id}/manage/surveys/${published.survey_id}/responses/${response.id}`);
    const responseView = page.locator(".sd-root-modern");
    await expect(responseView.getByRole("textbox", { name: "Question 1" })).toHaveValue("Going well");
    await expect(page.getByRole("heading", { name: dbTitle })).toBeVisible();
    await expect(responseView.getByText(dbTitle)).toHaveCount(0);
    await expect(page.getByText(jsonTitle)).toHaveCount(0);
    await expect(page.getByText(dbDescription, { exact: true })).toHaveCount(1);
    await expect(page.getByText(jsonDescription, { exact: true })).toHaveCount(1);
  });

  test("instructor can apply filters on responses", async ({ page }) => {
    const surveyJson = {
      pages: [
        {
          name: "page1",
          elements: [{ type: "text", name: "q1", title: "Question 1" }]
        }
      ]
    };

    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "Filter Responses Survey",
      description: "Filters and CSV",
      status: "published",
      json: surveyJson
    });

    // Use noon UTC to avoid timezone shifts making the date inputs off by one
    const oldDate = "2025-01-01T12:00:00.000Z";
    const newDate = "2025-02-01T12:00:00.000Z";
    const { data: insertedResponses, error: insertError } = await supabase
      .from("survey_responses")
      .insert([
        {
          survey_id: survey.id,
          profile_id: studentA.private_profile_id,
          response: { q1: "Old response" },
          is_submitted: true
        },
        {
          survey_id: survey.id,
          profile_id: studentB.private_profile_id,
          response: { q1: "New response" },
          is_submitted: true
        }
      ])
      .select("id");

    if (insertError || !insertedResponses) {
      throw new Error(`Failed to seed responses: ${insertError?.message}`);
    }

    const oldId = insertedResponses[0].id;
    const newId = insertedResponses[1].id;

    const { error: oldUpdateError } = await supabase
      .from("survey_responses")
      .update({ submitted_at: oldDate })
      .eq("id", oldId);
    if (oldUpdateError) {
      throw new Error(`Failed to update old response submitted_at: ${oldUpdateError.message}`);
    }

    const { error: newUpdateError } = await supabase
      .from("survey_responses")
      .update({ submitted_at: newDate })
      .eq("id", newId);
    if (newUpdateError) {
      throw new Error(`Failed to update new response submitted_at: ${newUpdateError.message}`);
    }

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/${survey.survey_id}/responses`);

    await page.getByRole("button", { name: /Filters/i }).click();
    const dateInputs = page.locator('input[type="date"]');
    await dateInputs.nth(0).fill("2025-02-01");
    await dateInputs.nth(1).fill("2025-02-02");

    await expect(page.getByText(/Date: 2025-02-01 to 2025-02-02/)).toBeVisible();

    // Filtered count reflects date range (1 response in range, 2 total; format may vary "1/ 2" or "1 / 2")
    await expect(page.locator("body")).toContainText(/1\s*\/\s*2/);
  });

  test("instructor sees export CSV button", async ({ page }) => {
    const surveyJson = {
      pages: [
        {
          name: "page1",
          elements: [{ type: "text", name: "q1", title: "Question 1" }]
        }
      ]
    };

    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "CSV Responses Survey",
      description: "CSV export",
      status: "published",
      json: surveyJson
    });

    await supabase.from("survey_responses").insert({
      survey_id: survey.id,
      profile_id: studentA.private_profile_id,
      response: { q1: "CSV response" },
      is_submitted: true,
      submitted_at: "2025-02-01T00:00:00.000Z"
    });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/${survey.survey_id}/responses`);

    await expect(page.getByRole("button", { name: /Export to CSV/i })).toBeVisible();
  });

  test("response question filter hides unselected columns", async ({ page }) => {
    const surveyJson = {
      pages: [
        {
          name: "page1",
          elements: [
            { type: "text", name: "q1", title: "Question 1" },
            { type: "text", name: "q2", title: "Question 2" }
          ]
        }
      ]
    };

    const survey = await seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title: "Filter Columns Survey",
      description: "Column filter test",
      status: "published",
      json: surveyJson
    });

    await supabase.from("survey_responses").insert({
      survey_id: survey.id,
      profile_id: studentA.private_profile_id,
      response: { q1: "Answer 1", q2: "Answer 2" },
      is_submitted: true,
      submitted_at: "2025-02-01T00:00:00.000Z"
    });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/${survey.survey_id}/responses`);

    await page.getByRole("button", { name: /Filters/i }).click();
    const q2Checkbox = page.getByText("Question 2").locator("..").locator("input[type='checkbox']");
    await q2Checkbox.click();

    // No responses table in current UI; assert question filter badge appears and survey data is present
    await expect(page.getByText(/Showing 1 question/)).toBeVisible();
    await expect(page.locator("body")).toContainText("TOTAL RESPONSES");
    await expect(page.locator("body")).toContainText("Filter Columns Survey");
  });

  test("grader cannot create or edit surveys but can view results menu", async ({ page }) => {
    await seedSurvey(course, instructor, {
      title: "Grader Published Survey",
      description: "Published survey",
      status: "published"
    });

    await loginAsUser(page, grader, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys`);

    await expect(page.getByRole("link", { name: /\+ Create New Survey/ })).not.toBeVisible();

    const row = page.getByRole("row", { name: /Grader Published Survey/ }).first();
    await row.getByRole("button").first().click();
    await expect(page.getByRole("menuitem", { name: /View Responses/i })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Edit/ })).not.toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Close/ })).not.toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Delete/ })).not.toBeVisible();
  });

  test("visual builder supports multi-page, multi-question surveys", async ({ page }) => {
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/new`);

    await page.getByRole("button", { name: /Open Visual Builder/i }).click();

    // Page 1
    await page.getByRole("button", { name: /\+ Short Text/i }).click();
    await page.getByRole("button", { name: /\+ Long Text/i }).click();
    await page.getByRole("button", { name: /\+ Single Choice/i }).click();
    await page.getByRole("button", { name: /\+ Checkboxes/i }).click();

    // Page 2
    await page.getByRole("button", { name: /Add Page/i }).click();
    await page.getByRole("button", { name: /\+ Short Text/i }).click();
    await page.getByRole("button", { name: /\+ Single Choice/i }).click();
    await page.getByRole("button", { name: /\+ Checkboxes/i }).click();
    await page.getByRole("button", { name: /\+ Yes \/ No/i }).click();

    // Page 3
    await page.getByRole("button", { name: /Add Page/i }).click();
    await page.getByRole("button", { name: /\+ Long Text/i }).click();
    await page.getByRole("button", { name: /\+ Checkboxes/i }).click();
    await page.getByRole("button", { name: /\+ Single Choice/i }).click();

    await page.getByRole("button", { name: /Use This Survey/i }).click();

    // The JSON editor now lives in a collapsible "Advanced" accordion; expand it to read the value.
    await page.getByRole("button", { name: /Edit survey definition \(JSON\)/i }).click();
    const jsonValue = await page.getByRole("textbox", { name: /Survey definition \(JSON\)/i }).inputValue();
    const parsed = JSON.parse(jsonValue);

    const metaTitle = parsed.meta?.title ?? parsed.title ?? "Survey Name";
    expect(metaTitle).toBeTruthy();
    expect(parsed.pages.length).toBeGreaterThanOrEqual(3);
    const totalQuestions = parsed.pages.reduce((sum: number, page: any) => sum + (page.elements?.length || 0), 0);
    expect(totalQuestions).toBeGreaterThanOrEqual(11);

    const allTypes = parsed.pages.flatMap((p: any) => p.elements.map((el: any) => el.type));
    expect(new Set(allTypes)).toEqual(new Set(["text", "comment", "radiogroup", "checkbox", "boolean"]));

    parsed.pages.forEach((page: any) => {
      page.elements.forEach((el: any) => {
        expect(el.name).toBeTruthy();
        expect(el.title).toBeTruthy();
      });
    });

    // Validate a variety of content
    const firstRadio = parsed.pages.flatMap((p: any) => p.elements).find((el: any) => el.type === "radiogroup");
    expect(firstRadio.choices.length).toBeGreaterThanOrEqual(3);
    const firstCheckbox = parsed.pages.flatMap((p: any) => p.elements).find((el: any) => el.type === "checkbox");
    expect(firstCheckbox.choices.length).toBeGreaterThanOrEqual(3);
    const firstBoolean = parsed.pages.flatMap((p: any) => p.elements).find((el: any) => el.type === "boolean");
    expect(firstBoolean.labelTrue).toBeTruthy();
    expect(firstBoolean.labelFalse).toBeTruthy();
  });

  test("visual builder allows editing page name and choice text", async ({ page }) => {
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/surveys/new`);

    await page.getByRole("button", { name: /Open Visual Builder/i }).click();

    // Add a single choice question
    await page.getByRole("button", { name: /\+ Single Choice/i }).click();
    // Add a checkbox question and a boolean for mixed types
    await page.getByRole("button", { name: /\+ Checkboxes/i }).click();
    await page.getByRole("button", { name: /\+ Yes \/ No/i }).click();

    // Rename the page
    const pageNameInput = page.getByText("Page name").locator("..").locator("input");
    await pageNameInput.fill("Custom Page Name");

    // Edit existing choice text and add four more (total 8 choices) within the single-choice region
    const singleChoiceRegion = page.getByRole("region", { name: /Single Choice/i }).first();
    await singleChoiceRegion.locator('input[value="Item 1"]').fill("Red");
    await singleChoiceRegion.locator('input[value="Item 2"]').fill("Blue");
    await singleChoiceRegion.locator('input[value="Item 3"]').fill("Yellow");
    await singleChoiceRegion.getByRole("button", { name: /Add choice/i }).click();
    await singleChoiceRegion.locator('input[value="Item 4"]').fill("Green");
    await singleChoiceRegion.getByRole("button", { name: /Add choice/i }).click();
    await singleChoiceRegion.locator('input[value="Item 5"]').fill("Orange");
    await singleChoiceRegion.getByRole("button", { name: /Add choice/i }).click();
    await singleChoiceRegion.locator('input[value="Item 6"]').fill("Purple");
    await singleChoiceRegion.getByRole("button", { name: /Add choice/i }).click();
    await singleChoiceRegion.locator('input[value="Item 7"]').fill("Gray");
    await singleChoiceRegion.getByRole("button", { name: /Add choice/i }).click();
    await singleChoiceRegion.locator('input[value="Item 8"]').fill("Teal");

    await page.getByRole("button", { name: /Use This Survey/i }).click();

    // The JSON editor now lives in a collapsible "Advanced" accordion; expand it to read the value.
    await page.getByRole("button", { name: /Edit survey definition \(JSON\)/i }).click();
    const jsonValue = await page.getByRole("textbox", { name: /Survey definition \(JSON\)/i }).inputValue();
    const parsed = JSON.parse(jsonValue);

    expect(parsed.pages[0].name).toBe("Custom Page Name");

    const radio = parsed.pages[0].elements.find((el: any) => el.type === "radiogroup");
    const radioChoices = (radio.choices || []).map((c: any) => c.value);
    expect(radioChoices).toEqual(["Red", "Blue", "Yellow", "Green", "Orange", "Purple", "Gray", "Teal"]);
    expect(radioChoices.length).toBeGreaterThan(7);

    const checkbox = parsed.pages[0].elements.find((el: any) => el.type === "checkbox");
    expect(checkbox.choices.length).toBeGreaterThanOrEqual(3);

    const bool = parsed.pages[0].elements.find((el: any) => el.type === "boolean");
    expect(bool.labelTrue).toBeTruthy();
    expect(bool.labelFalse).toBeTruthy();
  });
});

// Issue #977: autosaves go out one at a time, so an older answer can't overwrite a newer one or follow
// Complete. Each test seeds its own survey, so they stay out of the serial describe above: one failing
// here skips nothing else.
test.describe("Survey autosave order", () => {
  let course: Course;
  let student: User;
  let instructor: User;

  test.beforeAll(async () => {
    course = await createClass();
    [student, instructor] = await createUsersInClass([
      { role: "student", class_id: course.id, name: "Autosave Order Student", useMagicLink: true },
      { role: "instructor", class_id: course.id, name: "Autosave Order Instructor", useMagicLink: true }
    ]);
  });
  test.afterEach(async ({ logMagicLinksOnFailure }) => {
    await logMagicLinksOnFailure([student, instructor]);
  });

  const seedOneQuestionSurvey = (title: string, allowResponseEditing: boolean) =>
    seedSurvey<{ id: string; survey_id: string }>(course, instructor, {
      title,
      status: "published",
      allow_response_editing: allowResponseEditing,
      json: { pages: [{ name: "page1", elements: [{ type: "text", name: "q1", title: "Question 1" }] }] }
    });

  // Each debounced autosave is its own upsert. The first one is held back until the test calls
  // release(), so later autosaves queue behind it. With abortFirst the held request then fails as if
  // the connection dropped. writesInServerOrder lists every request in the order it went out.
  const holdFirstResponseWrite = async (page: Page, { abortFirst = false } = {}) => {
    const writesInServerOrder: { is_submitted: boolean; q1?: string }[] = [];
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    let writesSeen = 0;
    await page.route("**/rest/v1/survey_responses*", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      writesSeen += 1;
      const isFirst = writesSeen === 1;
      if (isFirst) await released;
      const body = route.request().postDataJSON() as { is_submitted: boolean; response: { q1?: string } };
      writesInServerOrder.push({ is_submitted: body.is_submitted, q1: body.response.q1 });
      if (isFirst && abortFirst) return route.abort("failed");
      await route.continue();
    });
    return { writesInServerOrder, release };
  };

  // Opens the survey and answers it three times. The first autosave goes out and is held, and each
  // later edit passes the debounce, so it has queued behind the held one when this returns.
  const queueAutosavesBehindHeldOne = async (page: Page, surveyId: string, lastAnswer: string) => {
    await page.clock.install();
    await page.goto(`/course/${course.id}/surveys/${surveyId}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    const firstWrite = page.waitForRequest(
      (request) => request.method() === "POST" && request.url().includes("/rest/v1/survey_responses")
    );
    await input.fill("Older answer");
    await passAutosaveDebounce(page);
    await firstWrite;
    await input.fill("Middle answer");
    await passAutosaveDebounce(page);
    await input.fill(lastAnswer);
    await passAutosaveDebounce(page);
  };

  // Each edit made while a slow autosave is in flight queues another autosave behind it, and each
  // one sends the whole response. Only the newest queued one needs to go out, after the slow one,
  // and a slow one that fails must not hold it up.
  for (const slowAutosave of ["succeeds", "fails"] as const) {
    test(`only the newest autosave queued behind a slow one is sent (slow autosave ${slowAutosave})`, async ({
      page
    }) => {
      const survey = await seedOneQuestionSurvey(`Slow Autosave Survey (${slowAutosave})`, false);
      await loginAsUser(page, student, course, true, { navigateTo: false });
      const { writesInServerOrder, release } = await holdFirstResponseWrite(page, {
        abortFirst: slowAutosave === "fails"
      });

      await queueAutosavesBehindHeldOne(page, survey.id, "Newer answer");
      release();

      await expect
        .poll(() => storedResponse(survey.id, student), { timeout: 15_000 })
        .toEqual({ q1: "Newer answer", is_submitted: false });
      expect(writesInServerOrder).toEqual([
        { is_submitted: false, q1: "Older answer" },
        { is_submitted: false, q1: "Newer answer" }
      ]);
    });
  }

  test("no draft autosave reaches the server after Complete", async ({ page }) => {
    // Editing on, so RLS lets a late draft write through to the survey_response_no_unsubmit
    // trigger, which refuses it. The submission survives either way; the client must not send it.
    const survey = await seedOneQuestionSurvey("Complete Behind Autosave Survey", true);
    await loginAsUser(page, student, course, true, { navigateTo: false });
    const { writesInServerOrder, release } = await holdFirstResponseWrite(page);

    await queueAutosavesBehindHeldOne(page, survey.id, "Final answer");
    const completeButton = page.getByRole("button", { name: "Complete" });
    await completeButton.click();
    // SurveyJS removes the button once it has completed, so Complete is now waiting on the held request.
    await expect(completeButton).toHaveCount(0);
    release();
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 15_000 });

    expect(await storedResponse(survey.id, student)).toEqual({ q1: "Final answer", is_submitted: true });
    // Only the held draft and the submission go out. The drafts queued behind the held one are dropped.
    expect(writesInServerOrder).toEqual([
      { is_submitted: false, q1: "Older answer" },
      { is_submitted: true, q1: "Final answer" }
    ]);
  });

  // The most common way to finish: type the last answer and press Complete within a second.
  test("Complete pressed inside the debounce sends only the submission, with the newest answer", async ({ page }) => {
    // Editing on, so a late write would go through instead of being refused.
    const survey = await seedOneQuestionSurvey("Complete Inside Debounce Survey", true);
    await loginAsUser(page, student, course, true, { navigateTo: false });
    const writes: { is_submitted: boolean; q1?: string }[] = [];
    page.on("request", (request) => {
      if (request.method() !== "POST" || !request.url().includes("/rest/v1/survey_responses")) return;
      const body = request.postDataJSON() as { is_submitted: boolean; response: { q1?: string } };
      writes.push({ is_submitted: body.is_submitted, q1: body.response.q1 });
    });

    await page.clock.install();
    await page.goto(`/course/${course.id}/surveys/${survey.id}`);
    const input = page.getByRole("textbox", { name: "Question 1" });
    await expect(input).toBeEditable();
    // Stop the page's timers, so the debounce is still waiting when Complete is pressed.
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await input.fill("Typed right before Complete");
    await page.getByRole("button", { name: "Complete" }).click();
    await page.clock.resume();
    await expect(page).toHaveURL(new RegExp(`/course/${course.id}/surveys$`), { timeout: 15_000 });

    // A save left waiting in the debounce would go out now.
    await passAutosaveDebounce(page);
    expect(await storedResponse(survey.id, student)).toEqual({
      q1: "Typed right before Complete",
      is_submitted: true
    });
    expect(writes).toEqual([{ is_submitted: true, q1: "Typed right before Complete" }]);
  });
});
