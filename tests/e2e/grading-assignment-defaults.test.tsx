import { Assignment, Course, GradingAssignmentDefaultProfile } from "@/utils/supabase/DatabaseTypes";
import type { Page } from "@playwright/test";
import { addDays } from "date-fns";
import dotenv from "dotenv";
import { test, expect } from "../global-setup";
import {
  createClass,
  createLabSectionWithStudents,
  createUsersInClass,
  insertAssignment,
  insertPreBakedSubmission,
  loginAsUser,
  supabase,
  TestingUser
} from "./TestingUtils";

dotenv.config({ path: ".env.local" });

test.describe.configure({ mode: "serial" });

let course: Course;
let instructor: TestingUser | undefined;
let assignment: Assignment | undefined;

const profileNameSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const gradingProfileName = `E2E Grading Defaults ${profileNameSuffix}`;

// The e2e fixture hides the toaster (data-visual-test="removed") to keep screenshots stable,
// so toasts are mounted in the DOM but hidden; assert attachment instead of visibility.
const toastLocator = (page: Page, title: string) =>
  page.locator('[data-scope="toast"][data-part="root"]').filter({ hasText: title });

test.beforeAll(async () => {
  course = await createClass({ name: `E2E Grading Defaults Course ${profileNameSuffix}` });
  [instructor] = await createUsersInClass([
    {
      name: `E2E Grading Instructor ${profileNameSuffix}`,
      email: `e2e-grading-instructor-${profileNameSuffix}@pawtograder.net`,
      role: "instructor",
      class_id: course.id,
      useMagicLink: true
    }
  ]);

  assignment = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 7).toISOString(),
    name: `E2E Grading Assignment ${profileNameSuffix}`,
    assignment_slug: `gd-${Math.random().toString(36).slice(2, 10)}`,
    repo_mode: "none"
  });
});

test.afterEach(async ({ logMagicLinksOnFailure }) => {
  await logMagicLinksOnFailure([instructor]);
});

test("instructors can manage grading default profiles and apply them on assignment create/edit workflows", async ({
  page
}) => {
  test.setTimeout(180_000);
  await loginAsUser(page, instructor!, course);

  await page.goto(`/course/${course.id}/manage/course/grading-assignment-defaults`);
  await expect(page.getByRole("heading", { name: "Grading Assignment Defaults" })).toBeVisible();

  await page.getByLabel("Profile name").fill(gradingProfileName);
  await page.getByLabel("Description").fill("Profile used by E2E test coverage.");
  // Chakra renders the styled Checkbox.Control above the hidden input, so it intercepts
  // pointer events from Playwright's .check(). Click the label text instead — that's the
  // pattern used elsewhere in the suite (see gradebook.test.tsx).
  const autoAssignProfileCheckbox = page.getByRole("checkbox", { name: "Auto assign at deadline" });
  if (!(await autoAssignProfileCheckbox.isChecked())) {
    await page.getByText("Auto assign at deadline", { exact: true }).click();
  }
  await expect(autoAssignProfileCheckbox).toBeChecked();
  await page.getByLabel("Assignee pool").selectOption("instructors_and_graders");
  await page.getByLabel("Review due hours after deadline").fill("36");
  const remindersProfileCheckbox = page.getByRole("checkbox", { name: "Enable late grading reminders" });
  if (!(await remindersProfileCheckbox.isChecked())) {
    await page.getByText("Enable late grading reminders", { exact: true }).click();
  }
  await expect(remindersProfileCheckbox).toBeChecked();
  await page.getByLabel("Reminder interval (hours)").fill("12");
  await page.getByLabel("Reply-to email").fill("grading-reply@example.edu");
  await page.getByLabel("CC emails").fill("staff1@example.edu, staff2@example.edu");

  await page.getByRole("button", { name: "Create profile" }).click();
  await expect(toastLocator(page, "Profile created").first()).toBeAttached();
  await expect(page.getByText(gradingProfileName)).toBeVisible();
  await expect(page.getByText("Auto assign: on | Reminder: every 12h")).toBeVisible();

  const throwawayProfileName = `E2E Throwaway Profile ${profileNameSuffix}`;
  await page.getByLabel("Profile name").fill(throwawayProfileName);
  await page.getByRole("button", { name: "Create profile" }).click();
  await expect(page.getByText(throwawayProfileName)).toBeVisible();

  const { data: createdProfile, error: createdProfileError } = await supabase
    .from("grading_assignment_default_profiles")
    .select("*")
    .eq("class_id", course.id)
    .eq("name", gradingProfileName)
    .single();

  expect(createdProfileError).toBeNull();
  expect(createdProfile).not.toBeNull();

  const profile = createdProfile as GradingAssignmentDefaultProfile;

  // Toast notifications from the prior `Create profile` clicks linger at the bottom-right
  // and overlay the Delete buttons. Use dispatchEvent("click") to bypass DOM-level pointer
  // interception (force:true only skips Playwright's actionability check, not DOM stacking).
  // The handler does an async DB lookup before showing window.confirm, so the dialog lags;
  // a single page-level dialog listener driven by a counter handles both confirms.
  let dialogIndex = 0;
  const onDialog = async (dialog: import("@playwright/test").Dialog) => {
    expect(dialog.message()).toContain("Delete this grading default profile?");
    dialogIndex += 1;
    if (dialogIndex === 1) {
      await dialog.dismiss();
    } else {
      await dialog.accept();
    }
  };
  page.on("dialog", onDialog);
  try {
    await page.getByRole("button", { name: "Delete" }).first().dispatchEvent("click");
    await expect.poll(() => dialogIndex, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    await expect(page.getByText(gradingProfileName)).toBeVisible();

    await page.getByRole("button", { name: "Delete" }).nth(1).dispatchEvent("click");
    await expect.poll(() => dialogIndex, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    await expect(page.getByText(throwawayProfileName)).not.toBeVisible();
    await expect(page.getByText(gradingProfileName)).toBeVisible();
  } finally {
    page.off("dialog", onDialog);
  }

  await page.goto(`/course/${course.id}/manage/assignments/new`);
  await expect(page.getByRole("heading", { name: "Create New Assignment" })).toBeVisible();

  const savedProfileSelect = page.getByLabel("Saved profile");
  await savedProfileSelect.selectOption(String(profile.id));

  await expect(page.getByRole("checkbox", { name: "Auto assign grading at deadline" })).toBeChecked();
  await expect(page.getByLabel("Assignee pool")).toHaveValue("instructors_and_graders");
  const createDueHoursInput = page.getByLabel("Review due hours after assignment deadline");
  await expect(createDueHoursInput).toHaveValue("36");
  await expect(page.getByRole("checkbox", { name: "Enable late grading reminders" })).toBeChecked();
  await expect(page.getByLabel("Reminder interval (hours)")).toHaveValue("12");
  await expect(page.getByLabel("Reply-to email")).toHaveValue("grading-reply@example.edu");
  await expect(page.getByLabel("CC emails")).toHaveValue("staff1@example.edu, staff2@example.edu");

  const applyProfileCheckbox = page.getByRole("checkbox", { name: "Apply profile settings on selection" });
  const applyProfileLabel = page.getByText("Apply profile settings on selection", { exact: true });
  if (await applyProfileCheckbox.isChecked()) {
    await applyProfileLabel.click();
  }
  await expect(applyProfileCheckbox).not.toBeChecked();
  await createDueHoursInput.fill("99");
  await savedProfileSelect.selectOption("");
  await savedProfileSelect.selectOption(String(profile.id));
  await expect(createDueHoursInput).toHaveValue("99");

  if (!(await applyProfileCheckbox.isChecked())) {
    await applyProfileLabel.click();
  }
  await expect(applyProfileCheckbox).toBeChecked();
  await savedProfileSelect.selectOption("");
  await savedProfileSelect.selectOption(String(profile.id));
  await expect(createDueHoursInput).toHaveValue("36");

  const seededCcEmails = { emails: ["seeded-cc@example.edu"] };
  const { error: seedAssignmentError } = await supabase
    .from("assignments")
    .update({
      grading_default_profile_id: profile.id,
      auto_assign_at_deadline: true,
      auto_assign_assignee_pool: "instructors_and_graders",
      auto_assign_review_due_hours: 48,
      late_grading_reminders_enabled: true,
      late_grading_reminder_interval_hours: 24
    })
    .eq("id", assignment!.id);
  expect(seedAssignmentError).toBeNull();
  const { error: seedContactsError } = await supabase.from("assignment_grading_reminder_contacts").upsert(
    {
      assignment_id: assignment!.id,
      class_id: course.id,
      late_grading_reply_to: "seeded-reply@example.edu",
      late_grading_cc_emails: seededCcEmails
    },
    { onConflict: "assignment_id" }
  );
  expect(seedContactsError).toBeNull();

  await page.goto(`/course/${course.id}/manage/assignments/${assignment!.id}/edit`);
  await expect(page.getByRole("heading", { name: "Edit Assignment" })).toBeVisible();

  // ManageAssignmentNav (the layout for /manage/assignments/[assignment_id]/*) renders its
  // children twice — once in a desktop Flex (display: { base: 'none', lg: 'flex' }) and once
  // in a mobile Flex (display: { base: 'flex', lg: 'none' }). Both are in the DOM regardless
  // of viewport, so every field label resolves to two elements. Scope to a single visible
  // form to keep strict-mode happy.
  const editForm = page
    .locator("form")
    .filter({ has: page.getByRole("button", { name: "Save" }) })
    .first();
  const editProfileSelect = editForm.getByLabel("Saved profile");
  await expect(editProfileSelect).toHaveValue(String(profile.id));
  const editDueHoursInput = editForm.getByLabel("Review due hours after assignment deadline");
  await expect(editDueHoursInput).toHaveValue("48");
  await expect(editForm.getByLabel("Reminder interval (hours)")).toHaveValue("24");
  await expect(editForm.getByLabel("Reply-to email")).toHaveValue("seeded-reply@example.edu");
  await expect(editForm.getByLabel("CC emails")).toHaveValue("seeded-cc@example.edu");

  await editDueHoursInput.fill("77");
  await page.waitForTimeout(1500);
  await expect(editDueHoursInput).toHaveValue("77");

  await editForm.getByLabel("Reminder interval (hours)").fill("6");
  await editForm.getByLabel("Reply-to email").fill("updated-reply@example.edu");
  await editForm.getByLabel("CC emails").fill("updated-cc@example.edu");

  const saveButton = editForm.getByRole("button", { name: "Save" });
  const assignmentUpdateResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/rest/v1/assignments") &&
      response.request().method() === "PATCH" &&
      response.url().includes(`id=eq.${assignment!.id}`),
    { timeout: 20_000 }
  );
  await saveButton.click();
  // Wait for the assignments PATCH directly (avoiding a race against fast local saves
  // where the Save button disables and re-enables faster than a disabled poll).
  const updateResponse = await assignmentUpdateResponse;
  expect(updateResponse.ok(), `assignments PATCH failed with status ${updateResponse.status()}`).toBe(true);
  await expect(saveButton).toBeEnabled({ timeout: 20_000 });

  const successToast = toastLocator(page, "Assignment Updated");
  const errorToast = toastLocator(page, "Update Error");
  await expect(successToast.or(errorToast).first()).toBeAttached({ timeout: 20_000 });
  if ((await errorToast.count()) > 0) {
    throw new Error("Assignment update failed with 'Update Error' toast instead of 'Assignment Updated'");
  }
  await expect(successToast.first()).toBeAttached();

  await expect(async () => {
    const { data: persistedAssignment, error: persistedAssignmentError } = await supabase
      .from("assignments")
      .select("grading_default_profile_id, auto_assign_review_due_hours, late_grading_reminder_interval_hours")
      .eq("id", assignment!.id)
      .single();

    expect(persistedAssignmentError).toBeNull();
    expect(persistedAssignment).not.toBeNull();
    expect(persistedAssignment!.grading_default_profile_id).toBe(profile.id);
    expect(persistedAssignment!.auto_assign_review_due_hours).toBe(77);
    expect(persistedAssignment!.late_grading_reminder_interval_hours).toBe(6);

    const { data: persistedContacts, error: persistedContactsError } = await supabase
      .from("assignment_grading_reminder_contacts")
      .select("late_grading_reply_to, late_grading_cc_emails")
      .eq("assignment_id", assignment!.id)
      .single();

    expect(persistedContactsError).toBeNull();
    expect(persistedContacts).not.toBeNull();
    expect(persistedContacts!.late_grading_reply_to).toBe("updated-reply@example.edu");
    expect((persistedContacts!.late_grading_cc_emails as { emails: string[] }).emails).toEqual([
      "updated-cc@example.edu"
    ]);
  }).toPass({ timeout: 20_000 });
});

test("auto-assign 'graders' pool assigns submissions and queues reminder emails to graders", async () => {
  test.setTimeout(120_000);

  // Happy-path integration for the most common pool: submissions are routed to the
  // pinned graders and, once review assignments are past due, the reminder cron emails
  // those graders. The grader subset is pinned so the assertions don't depend on which
  // other graders earlier serial tests have left in the class.
  const workflowSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const [graderA, graderB, studentA, studentB] = await createUsersInClass([
    {
      name: `E2E Grader A ${workflowSuffix}`,
      email: `e2e-grader-a-${workflowSuffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id,
      useMagicLink: true
    },
    {
      name: `E2E Grader B ${workflowSuffix}`,
      email: `e2e-grader-b-${workflowSuffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id,
      useMagicLink: true
    },
    {
      name: `E2E Grader Pool Student A ${workflowSuffix}`,
      email: `e2e-grader-student-a-${workflowSuffix}@pawtograder.net`,
      role: "student",
      class_id: course.id,
      useMagicLink: true
    },
    {
      name: `E2E Grader Pool Student B ${workflowSuffix}`,
      email: `e2e-grader-student-b-${workflowSuffix}@pawtograder.net`,
      role: "student",
      class_id: course.id,
      useMagicLink: true
    }
  ]);

  const autoAssignment = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Deadline Automation ${workflowSuffix}`,
    assignment_slug: `e2e-deadline-automation-${workflowSuffix}`
  });

  const reminderCcEmails = { emails: ["lab-leaders-reminders@example.edu"] };
  const { error: assignmentConfigError } = await supabase
    .from("assignments")
    .update({
      due_date: addDays(new Date(), -1).toISOString(),
      auto_assign_at_deadline: true,
      auto_assign_assignee_pool: "graders",
      auto_assign_grader_subset_private_profile_ids: [graderA.private_profile_id, graderB.private_profile_id],
      auto_assign_review_due_hours: 0,
      late_grading_reminders_enabled: true,
      late_grading_reminder_interval_hours: 12
    })
    .eq("id", autoAssignment.id);
  expect(assignmentConfigError).toBeNull();
  const { error: assignmentContactsError } = await supabase.from("assignment_grading_reminder_contacts").upsert(
    {
      assignment_id: autoAssignment.id,
      class_id: course.id,
      late_grading_reply_to: "lab-leaders-reply@example.edu",
      late_grading_cc_emails: reminderCcEmails
    },
    { onConflict: "assignment_id" }
  );
  expect(assignmentContactsError).toBeNull();

  const firstSubmission = await insertPreBakedSubmission({
    student_profile_id: studentA.private_profile_id,
    assignment_id: autoAssignment.id,
    class_id: course.id
  });
  const secondSubmission = await insertPreBakedSubmission({
    student_profile_id: studentB.private_profile_id,
    assignment_id: autoAssignment.id,
    class_id: course.id
  });

  const { error: runAutomationError } = await supabase.rpc("run_assignment_grading_automation");
  expect(runAutomationError).toBeNull();

  const expectedSubmissionIds = [firstSubmission.submission_id, secondSubmission.submission_id].sort((a, b) => a - b);
  const graderProfileIds = [graderA.private_profile_id, graderB.private_profile_id];

  await expect(async () => {
    const { data: reviewAssignments, error: reviewAssignmentsError } = await supabase
      .from("review_assignments")
      .select("submission_id, assignee_profile_id, completed_at, due_date")
      .eq("assignment_id", autoAssignment.id)
      .eq("class_id", course.id)
      .eq("rubric_id", autoAssignment.grading_rubric_id!);

    expect(reviewAssignmentsError).toBeNull();
    expect(reviewAssignments).not.toBeNull();
    expect(reviewAssignments!.length).toBe(2);
    expect(reviewAssignments!.map((row) => row.submission_id).sort((a, b) => a - b)).toEqual(expectedSubmissionIds);
    for (const row of reviewAssignments!) {
      expect(row.completed_at).toBeNull();
      expect(graderProfileIds).toContain(row.assignee_profile_id);
      expect(new Date(row.due_date).getTime()).toBeLessThanOrEqual(Date.now());
    }
  }).toPass({ timeout: 20_000 });

  await expect(async () => {
    const { data: stateRow, error: stateError } = await supabase
      .from("assignment_grading_automation_state")
      .select("auto_assigned_at, last_reminder_sent_at, last_reminder_recipient_count")
      .eq("assignment_id", autoAssignment.id)
      .single();

    expect(stateError).toBeNull();
    expect(stateRow).not.toBeNull();
    expect(stateRow!.auto_assigned_at).not.toBeNull();
    expect(stateRow!.last_reminder_sent_at).not.toBeNull();
    expect(stateRow!.last_reminder_recipient_count).toBeGreaterThan(0);
  }).toPass({ timeout: 20_000 });

  await expect(async () => {
    const { data: queuedEmails, error: queuedEmailsError } = await supabase
      .from("emails")
      .select("batch_id, user_id, subject, reply_to, cc_emails")
      .eq("class_id", course.id)
      .like("subject", `Late grading reminder: ${autoAssignment.title}%`);
    expect(queuedEmailsError).toBeNull();
    expect(queuedEmails).not.toBeNull();
    expect(queuedEmails!.length).toBeGreaterThan(0);

    const queuedUserIds = new Set(queuedEmails!.map((row) => row.user_id));
    const expectedUserIds = new Set([graderA.user_id, graderB.user_id]);
    for (const userId of queuedUserIds) {
      expect(expectedUserIds.has(userId)).toBe(true);
    }

    for (const row of queuedEmails!) {
      expect(row.reply_to).toBe("lab-leaders-reply@example.edu");
      expect((row.cc_emails as { emails: string[] }).emails).toEqual(["lab-leaders-reminders@example.edu"]);
    }
  }).toPass({ timeout: 20_000 });
});

// ---------------------------------------------------------------------------
// Shared helpers for the assignee-pool, idempotency, cadence, and filter
// tests below. These exercise auto_assign_grading_reviews_for_assignment,
// queue_late_grading_reminders_for_assignment, and run_assignment_grading_automation
// across branches and corner cases that the higher-level happy-path tests do
// not reach.
// ---------------------------------------------------------------------------

type AutoAssignConfig = {
  due_date?: string;
  auto_assign_at_deadline?: boolean;
  auto_assign_assignee_pool: "graders" | "instructors" | "instructors_and_graders" | "lab_leaders" | "group_mentors";
  auto_assign_review_due_hours?: number;
  auto_assign_grader_subset_private_profile_ids?: string[];
  late_grading_reminders_enabled?: boolean;
  late_grading_reminder_interval_hours?: number | null;
  late_grading_reply_to?: string | null;
  late_grading_cc_emails?: { emails: string[] };
};

async function configureAutoAssign(assignmentId: number, config: AutoAssignConfig) {
  const { error } = await supabase
    .from("assignments")
    .update({
      due_date: config.due_date ?? addDays(new Date(), -1).toISOString(),
      auto_assign_at_deadline: config.auto_assign_at_deadline ?? true,
      auto_assign_assignee_pool: config.auto_assign_assignee_pool,
      auto_assign_review_due_hours: config.auto_assign_review_due_hours ?? 0,
      auto_assign_grader_subset_private_profile_ids: config.auto_assign_grader_subset_private_profile_ids ?? [],
      late_grading_reminders_enabled: config.late_grading_reminders_enabled ?? false,
      late_grading_reminder_interval_hours:
        config.late_grading_reminders_enabled === false ? null : (config.late_grading_reminder_interval_hours ?? null)
    })
    .eq("id", assignmentId);
  expect(error).toBeNull();

  if (config.late_grading_reply_to !== undefined || config.late_grading_cc_emails !== undefined) {
    const { error: contactsError } = await supabase.from("assignment_grading_reminder_contacts").upsert(
      {
        assignment_id: assignmentId,
        class_id: course.id,
        late_grading_reply_to: config.late_grading_reply_to ?? null,
        late_grading_cc_emails: config.late_grading_cc_emails ?? { emails: [] }
      },
      { onConflict: "assignment_id" }
    );
    expect(contactsError).toBeNull();
  }
}

async function insertGradingConflict({
  classId,
  graderProfileId,
  studentProfileId,
  createdByProfileId
}: {
  classId: number;
  graderProfileId: string;
  studentProfileId: string;
  createdByProfileId: string;
}) {
  const { error } = await supabase.from("grading_conflicts").insert({
    class_id: classId,
    grader_profile_id: graderProfileId,
    student_profile_id: studentProfileId,
    created_by_profile_id: createdByProfileId
  });
  expect(error).toBeNull();
}

async function insertAssignmentGroup({
  classId,
  assignmentId,
  name,
  mentorProfileId,
  memberProfileIds,
  addedByProfileId
}: {
  classId: number;
  assignmentId: number;
  name: string;
  mentorProfileId: string | null;
  memberProfileIds: string[];
  addedByProfileId: string;
}): Promise<number> {
  const { data: groupRow, error: groupError } = await supabase
    .from("assignment_groups")
    .insert({
      class_id: classId,
      assignment_id: assignmentId,
      name,
      mentor_profile_id: mentorProfileId
    })
    .select("id")
    .single();
  expect(groupError).toBeNull();
  const groupId = groupRow!.id;

  if (memberProfileIds.length > 0) {
    const { error: memberError } = await supabase.from("assignment_groups_members").insert(
      memberProfileIds.map((pid) => ({
        assignment_group_id: groupId,
        class_id: classId,
        assignment_id: assignmentId,
        profile_id: pid,
        added_by: addedByProfileId
      }))
    );
    expect(memberError).toBeNull();
  }
  return groupId;
}

async function fetchReviewAssignments(assignmentId: number, rubricId: number) {
  const { data, error } = await supabase
    .from("review_assignments")
    .select("submission_id, assignee_profile_id, completed_at, due_date, rubric_id")
    .eq("assignment_id", assignmentId)
    .eq("rubric_id", rubricId);
  expect(error).toBeNull();
  return data ?? [];
}

function makeSuffix(label: string) {
  return `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

test("auto-assign with 'instructors' pool rotates submissions across active instructors", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("instructors-pool");

  const [extraInstructorA, extraInstructorB, student1, student2, student3] = await createUsersInClass([
    {
      name: `E2E Inst Pool A ${suffix}`,
      email: `e2e-inst-pool-a-${suffix}@pawtograder.net`,
      role: "instructor",
      class_id: course.id
    },
    {
      name: `E2E Inst Pool B ${suffix}`,
      email: `e2e-inst-pool-b-${suffix}@pawtograder.net`,
      role: "instructor",
      class_id: course.id
    },
    {
      name: `E2E IP Student 1 ${suffix}`,
      email: `e2e-ip-s1-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E IP Student 2 ${suffix}`,
      email: `e2e-ip-s2-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E IP Student 3 ${suffix}`,
      email: `e2e-ip-s3-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Instructors Pool ${suffix}`,
    assignment_slug: `e2e-instructors-pool-${suffix}`
  });
  await configureAutoAssign(a.id, { auto_assign_assignee_pool: "instructors" });

  await insertPreBakedSubmission({
    student_profile_id: student1.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  await insertPreBakedSubmission({
    student_profile_id: student2.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  await insertPreBakedSubmission({
    student_profile_id: student3.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  // Original beforeAll instructor + extraInstructorA + extraInstructorB are eligible.
  const instructorPool = new Set([
    instructor!.private_profile_id,
    extraInstructorA.private_profile_id,
    extraInstructorB.private_profile_id
  ]);

  const rows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  expect(rows.length).toBe(3);
  for (const row of rows) {
    expect(instructorPool.has(row.assignee_profile_id)).toBe(true);
  }
  // Round-robin: with 3 submissions and 3 instructors each instructor should be hit exactly once.
  const distinctAssignees = new Set(rows.map((r) => r.assignee_profile_id));
  expect(distinctAssignees.size).toBe(3);
});

test("auto-assign with 'instructors_and_graders' pool rotates across both roles", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("inst-graders-pool");

  const [graderA, graderB, student1, student2] = await createUsersInClass([
    {
      name: `E2E IG Grader A ${suffix}`,
      email: `e2e-ig-grader-a-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E IG Grader B ${suffix}`,
      email: `e2e-ig-grader-b-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E IG Student 1 ${suffix}`,
      email: `e2e-ig-s1-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E IG Student 2 ${suffix}`,
      email: `e2e-ig-s2-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Instructors+Graders ${suffix}`,
    assignment_slug: `e2e-instructors-graders-${suffix}`
  });
  await configureAutoAssign(a.id, { auto_assign_assignee_pool: "instructors_and_graders" });

  await insertPreBakedSubmission({
    student_profile_id: student1.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  await insertPreBakedSubmission({
    student_profile_id: student2.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  // Pool includes every non-disabled instructor or grader in the course. Capture the live snapshot,
  // since prior tests may have added graders.
  const { data: pool, error: poolError } = await supabase
    .from("user_roles")
    .select("private_profile_id")
    .eq("class_id", course.id)
    .eq("disabled", false)
    .in("role", ["grader", "instructor"]);
  expect(poolError).toBeNull();
  const poolIds = new Set(pool!.map((r) => r.private_profile_id));
  // Sanity: the freshly created graders must be in the pool.
  expect(poolIds.has(graderA.private_profile_id)).toBe(true);
  expect(poolIds.has(graderB.private_profile_id)).toBe(true);

  const rows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  expect(rows.length).toBe(2);
  for (const row of rows) {
    expect(poolIds.has(row.assignee_profile_id)).toBe(true);
  }
});

test("auto-assign with 'graders' subset restricts rotation to the selected graders", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("graders-subset");

  const [allowedGrader, excludedGrader, student1, student2, student3] = await createUsersInClass([
    {
      name: `E2E Allowed Grader ${suffix}`,
      email: `e2e-allowed-grader-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E Excluded Grader ${suffix}`,
      email: `e2e-excluded-grader-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E GS Student 1 ${suffix}`,
      email: `e2e-gs-s1-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E GS Student 2 ${suffix}`,
      email: `e2e-gs-s2-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E GS Student 3 ${suffix}`,
      email: `e2e-gs-s3-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Graders Subset ${suffix}`,
    assignment_slug: `e2e-graders-subset-${suffix}`
  });
  await configureAutoAssign(a.id, {
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: [allowedGrader.private_profile_id]
  });

  await insertPreBakedSubmission({
    student_profile_id: student1.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  await insertPreBakedSubmission({
    student_profile_id: student2.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  await insertPreBakedSubmission({
    student_profile_id: student3.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  const rows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  expect(rows.length).toBe(3);
  for (const row of rows) {
    // Subset only contains allowedGrader; excludedGrader must never be picked even though they
    // would otherwise qualify under the full graders pool.
    expect(row.assignee_profile_id).toBe(allowedGrader.private_profile_id);
    expect(row.assignee_profile_id).not.toBe(excludedGrader.private_profile_id);
  }
});

test("auto-assign with 'lab_leaders' pool assigns submissions to section leaders and skips conflicted leaders", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("lab-leaders-conflict");

  const [leaderA1, leaderA2, leaderBSolo, studentA, studentB] = await createUsersInClass([
    { name: `E2E LL A1 ${suffix}`, email: `e2e-ll-a1-${suffix}@pawtograder.net`, role: "grader", class_id: course.id },
    { name: `E2E LL A2 ${suffix}`, email: `e2e-ll-a2-${suffix}@pawtograder.net`, role: "grader", class_id: course.id },
    { name: `E2E LL B ${suffix}`, email: `e2e-ll-b-${suffix}@pawtograder.net`, role: "grader", class_id: course.id },
    {
      name: `E2E LL Student A ${suffix}`,
      email: `e2e-ll-sa-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E LL Student B ${suffix}`,
      email: `e2e-ll-sb-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);

  // Section A has two leaders. Leader A1 has a conflict with student A, so only Leader A2 should
  // be assigned student A's submission. Section B has a single leader (solo).
  await createLabSectionWithStudents({
    class_id: course.id,
    day_of_week: "monday",
    lab_leaders: [leaderA1, leaderA2],
    students: [studentA],
    name: `E2E Lab A (conflict) ${suffix}`
  });
  await createLabSectionWithStudents({
    class_id: course.id,
    day_of_week: "tuesday",
    lab_leaders: [leaderBSolo],
    students: [studentB],
    name: `E2E Lab B (solo) ${suffix}`
  });

  await insertGradingConflict({
    classId: course.id,
    graderProfileId: leaderA1.private_profile_id,
    studentProfileId: studentA.private_profile_id,
    createdByProfileId: instructor!.private_profile_id
  });

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Lab Leaders Conflict ${suffix}`,
    assignment_slug: `e2e-lab-leaders-conflict-${suffix}`
  });
  await configureAutoAssign(a.id, { auto_assign_assignee_pool: "lab_leaders" });

  const subA = await insertPreBakedSubmission({
    student_profile_id: studentA.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  const subB = await insertPreBakedSubmission({
    student_profile_id: studentB.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  const rows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  const byAssignee = (sid: number) =>
    rows
      .filter((r) => r.submission_id === sid)
      .map((r) => r.assignee_profile_id)
      .sort();

  // Submission A should have exactly one review assignment: leaderA2 (leaderA1 was conflicted out).
  expect(byAssignee(subA.submission_id)).toEqual([leaderA2.private_profile_id].sort());
  // Submission B should have exactly one review assignment: leaderBSolo.
  expect(byAssignee(subB.submission_id)).toEqual([leaderBSolo.private_profile_id].sort());
});

test("auto-assign with 'group_mentors' pool assigns submissions to mentor and skips conflicted mentors", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("group-mentors");

  const [mentorClean, mentorConflict, memberClean, memberConflict] = await createUsersInClass([
    {
      name: `E2E Mentor Clean ${suffix}`,
      email: `e2e-mentor-clean-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E Mentor Conflict ${suffix}`,
      email: `e2e-mentor-conflict-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E GM Member Clean ${suffix}`,
      email: `e2e-gm-mc-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E GM Member Conflict ${suffix}`,
      email: `e2e-gm-mx-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Group Mentors ${suffix}`,
    assignment_slug: `e2e-group-mentors-${suffix}`,
    group_config: "groups",
    min_group_size: 1,
    max_group_size: 4,
    group_formation_deadline: addDays(new Date(), 7).toISOString()
  });
  await configureAutoAssign(a.id, { auto_assign_assignee_pool: "group_mentors" });

  const cleanGroupId = await insertAssignmentGroup({
    classId: course.id,
    assignmentId: a.id,
    name: `Group Clean ${suffix}`,
    mentorProfileId: mentorClean.private_profile_id,
    memberProfileIds: [memberClean.private_profile_id],
    addedByProfileId: instructor!.private_profile_id
  });
  const conflictGroupId = await insertAssignmentGroup({
    classId: course.id,
    assignmentId: a.id,
    name: `Group Conflict ${suffix}`,
    mentorProfileId: mentorConflict.private_profile_id,
    memberProfileIds: [memberConflict.private_profile_id],
    addedByProfileId: instructor!.private_profile_id
  });

  await insertGradingConflict({
    classId: course.id,
    graderProfileId: mentorConflict.private_profile_id,
    studentProfileId: memberConflict.private_profile_id,
    createdByProfileId: instructor!.private_profile_id
  });

  const subClean = await insertPreBakedSubmission({
    assignment_group_id: cleanGroupId,
    assignment_id: a.id,
    class_id: course.id
  });
  const subConflict = await insertPreBakedSubmission({
    assignment_group_id: conflictGroupId,
    assignment_id: a.id,
    class_id: course.id
  });

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  const rows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  // Clean group's submission gets a review assignment for its mentor.
  const cleanRows = rows.filter((r) => r.submission_id === subClean.submission_id);
  expect(cleanRows.length).toBe(1);
  expect(cleanRows[0].assignee_profile_id).toBe(mentorClean.private_profile_id);
  // Conflicted group's submission gets none — the mentor is skipped, and there's no fallback.
  const conflictRows = rows.filter((r) => r.submission_id === subConflict.submission_id);
  expect(conflictRows.length).toBe(0);
});

test("run_assignment_grading_automation is idempotent across repeated calls", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("idempotency");

  const [grader1, student1, student2] = await createUsersInClass([
    {
      name: `E2E Idem Grader ${suffix}`,
      email: `e2e-idem-grader-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E Idem S1 ${suffix}`,
      email: `e2e-idem-s1-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E Idem S2 ${suffix}`,
      email: `e2e-idem-s2-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Idempotency ${suffix}`,
    assignment_slug: `e2e-idempotency-${suffix}`
  });
  await configureAutoAssign(a.id, {
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: [grader1.private_profile_id],
    late_grading_reminders_enabled: true,
    late_grading_reminder_interval_hours: 12,
    late_grading_reply_to: "idem-reply@example.edu",
    late_grading_cc_emails: { emails: ["idem-cc@example.edu"] }
  });

  await insertPreBakedSubmission({
    student_profile_id: student1.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  await insertPreBakedSubmission({
    student_profile_id: student2.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  // First run.
  const { error: firstError } = await supabase.rpc("run_assignment_grading_automation");
  expect(firstError).toBeNull();

  const firstRows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  expect(firstRows.length).toBe(2);

  const { data: firstState, error: firstStateError } = await supabase
    .from("assignment_grading_automation_state")
    .select("auto_assigned_at, last_reminder_sent_at, last_reminder_recipient_count")
    .eq("assignment_id", a.id)
    .single();
  expect(firstStateError).toBeNull();
  expect(firstState!.auto_assigned_at).not.toBeNull();
  expect(firstState!.last_reminder_sent_at).not.toBeNull();
  const firstAutoAssignedAt = firstState!.auto_assigned_at;
  const firstReminderSentAt = firstState!.last_reminder_sent_at;

  const subjectLike = `Late grading reminder: ${a.title}%`;
  const { data: batchesAfterFirst, error: batchesAfterFirstError } = await supabase
    .from("email_batches")
    .select("id")
    .eq("class_id", course.id)
    .like("subject", subjectLike);
  expect(batchesAfterFirstError).toBeNull();
  const firstBatchCount = batchesAfterFirst!.length;
  expect(firstBatchCount).toBeGreaterThan(0);

  // Second run, immediately. Inner gates (auto_assigned_at IS NULL; reminder interval not elapsed)
  // should make this a no-op for both branches; new-outer-WHERE should make the row not even
  // selected. Either way, no new review_assignments and no new reminder batches.
  const { error: secondError } = await supabase.rpc("run_assignment_grading_automation");
  expect(secondError).toBeNull();

  const secondRows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  expect(secondRows.length).toBe(firstRows.length);

  const { data: secondState, error: secondStateError } = await supabase
    .from("assignment_grading_automation_state")
    .select("auto_assigned_at, last_reminder_sent_at")
    .eq("assignment_id", a.id)
    .single();
  expect(secondStateError).toBeNull();
  // Neither marker should have advanced.
  expect(secondState!.auto_assigned_at).toBe(firstAutoAssignedAt);
  expect(secondState!.last_reminder_sent_at).toBe(firstReminderSentAt);

  const { data: batchesAfterSecond, error: batchesAfterSecondError } = await supabase
    .from("email_batches")
    .select("id")
    .eq("class_id", course.id)
    .like("subject", subjectLike);
  expect(batchesAfterSecondError).toBeNull();
  expect(batchesAfterSecond!.length).toBe(firstBatchCount);
});

test("reminders only refire after the configured interval elapses", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("cadence");
  const intervalHours = 6;

  const [graderC, studentC] = await createUsersInClass([
    {
      name: `E2E Cadence Grader ${suffix}`,
      email: `e2e-cad-grader-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E Cadence Student ${suffix}`,
      email: `e2e-cad-s-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Reminder Cadence ${suffix}`,
    assignment_slug: `e2e-cadence-${suffix}`
  });
  await configureAutoAssign(a.id, {
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: [graderC.private_profile_id],
    late_grading_reminders_enabled: true,
    late_grading_reminder_interval_hours: intervalHours,
    late_grading_reply_to: "cadence-reply@example.edu",
    late_grading_cc_emails: { emails: ["cadence-cc@example.edu"] }
  });

  await insertPreBakedSubmission({
    student_profile_id: studentC.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  const subjectLike = `Late grading reminder: ${a.title}%`;

  // First tick: reminder is queued.
  const { error: firstError } = await supabase.rpc("run_assignment_grading_automation");
  expect(firstError).toBeNull();
  const { data: firstBatches } = await supabase.from("email_batches").select("id").like("subject", subjectLike);
  expect(firstBatches!.length).toBe(1);

  // Second tick, immediately. Interval has not elapsed → no new batch.
  const { error: secondError } = await supabase.rpc("run_assignment_grading_automation");
  expect(secondError).toBeNull();
  const { data: secondBatches } = await supabase.from("email_batches").select("id").like("subject", subjectLike);
  expect(secondBatches!.length).toBe(1);

  // Backdate last_reminder_sent_at past the interval. Now the cadence check should fire again.
  const backdated = new Date(Date.now() - (intervalHours + 1) * 60 * 60 * 1000).toISOString();
  const { error: updateError } = await supabase
    .from("assignment_grading_automation_state")
    .update({ last_reminder_sent_at: backdated })
    .eq("assignment_id", a.id);
  expect(updateError).toBeNull();

  const { error: thirdError } = await supabase.rpc("run_assignment_grading_automation");
  expect(thirdError).toBeNull();
  const { data: thirdBatches } = await supabase.from("email_batches").select("id").like("subject", subjectLike);
  expect(thirdBatches!.length).toBe(2);
});

test("reminder email queue excludes completed, future-due, disabled, and wrong-rubric review assignments", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("reminder-filters");

  const [graderActive, graderDisabled, graderCompleted, graderFuture, graderWrongRubric, studentSeed] =
    await createUsersInClass([
      {
        name: `E2E Active Grader ${suffix}`,
        email: `e2e-rf-active-${suffix}@pawtograder.net`,
        role: "grader",
        class_id: course.id
      },
      {
        name: `E2E Disabled Grader ${suffix}`,
        email: `e2e-rf-disabled-${suffix}@pawtograder.net`,
        role: "grader",
        class_id: course.id
      },
      {
        name: `E2E Completed Grader ${suffix}`,
        email: `e2e-rf-completed-${suffix}@pawtograder.net`,
        role: "grader",
        class_id: course.id
      },
      {
        name: `E2E Future Grader ${suffix}`,
        email: `e2e-rf-future-${suffix}@pawtograder.net`,
        role: "grader",
        class_id: course.id
      },
      {
        name: `E2E Wrong-Rubric Grader ${suffix}`,
        email: `e2e-rf-wr-${suffix}@pawtograder.net`,
        role: "grader",
        class_id: course.id
      },
      {
        name: `E2E RF Student ${suffix}`,
        email: `e2e-rf-student-${suffix}@pawtograder.net`,
        role: "student",
        class_id: course.id
      }
    ]);

  // Disable graderDisabled so the disabled-grader filter has work to do.
  const { error: disableError } = await supabase
    .from("user_roles")
    .update({ disabled: true })
    .eq("private_profile_id", graderDisabled.private_profile_id)
    .eq("class_id", course.id);
  expect(disableError).toBeNull();

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Reminder Filters ${suffix}`,
    assignment_slug: `e2e-reminder-filters-${suffix}`
  });
  await configureAutoAssign(a.id, {
    auto_assign_at_deadline: false, // We seed review_assignments by hand for full control.
    auto_assign_assignee_pool: "graders",
    late_grading_reminders_enabled: true,
    late_grading_reminder_interval_hours: 12,
    late_grading_reply_to: "filters-reply@example.edu",
    late_grading_cc_emails: { emails: ["filters-cc@example.edu"] }
  });

  // Single submission — each review_assignment row is keyed differently so all five can coexist
  // on the same submission_review/rubric combo by assigning to distinct assignees.
  const sub = await insertPreBakedSubmission({
    student_profile_id: studentSeed.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  // Look up (or create) the submission_review rows that review_assignments FK-reference. Other
  // triggers in the system may auto-create the grading-rubric submission_review on submission
  // insert, so use upsert-style logic to be robust to that.
  const ensureSubmissionReview = async (rubricId: number, name: string): Promise<number> => {
    const { data: existing } = await supabase
      .from("submission_reviews")
      .select("id")
      .eq("submission_id", sub.submission_id)
      .eq("rubric_id", rubricId)
      .maybeSingle();
    if (existing) return existing.id;
    const { data: created, error: createErr } = await supabase
      .from("submission_reviews")
      .insert({
        submission_id: sub.submission_id,
        rubric_id: rubricId,
        class_id: course.id,
        name,
        total_score: 0,
        total_autograde_score: 0,
        tweak: 0
      })
      .select("id")
      .single();
    expect(createErr).toBeNull();
    return created!.id;
  };
  const gradingReviewId = await ensureSubmissionReview(a.grading_rubric_id!, "Grading review for reminder-filter test");
  const selfReviewId = await ensureSubmissionReview(a.self_review_rubric_id!, "Self review for reminder-filter test");

  const overdue = addDays(new Date(), -1).toISOString();
  const future = addDays(new Date(), 3).toISOString();

  const { error: raInsertError } = await supabase.from("review_assignments").insert([
    // INCLUDED: overdue, incomplete, enabled grader, matching rubric.
    {
      assignee_profile_id: graderActive.private_profile_id,
      submission_id: sub.submission_id,
      submission_review_id: gradingReviewId,
      assignment_id: a.id,
      rubric_id: a.grading_rubric_id!,
      class_id: course.id,
      due_date: overdue
    },
    // EXCLUDED (completed_at set).
    {
      assignee_profile_id: graderCompleted.private_profile_id,
      submission_id: sub.submission_id,
      submission_review_id: gradingReviewId,
      assignment_id: a.id,
      rubric_id: a.grading_rubric_id!,
      class_id: course.id,
      due_date: overdue,
      completed_at: new Date().toISOString()
    },
    // EXCLUDED (due_date in future).
    {
      assignee_profile_id: graderFuture.private_profile_id,
      submission_id: sub.submission_id,
      submission_review_id: gradingReviewId,
      assignment_id: a.id,
      rubric_id: a.grading_rubric_id!,
      class_id: course.id,
      due_date: future
    },
    // EXCLUDED (disabled grader).
    {
      assignee_profile_id: graderDisabled.private_profile_id,
      submission_id: sub.submission_id,
      submission_review_id: gradingReviewId,
      assignment_id: a.id,
      rubric_id: a.grading_rubric_id!,
      class_id: course.id,
      due_date: overdue
    },
    // EXCLUDED (rubric mismatch — uses the self-review rubric instead of the grading rubric).
    {
      assignee_profile_id: graderWrongRubric.private_profile_id,
      submission_id: sub.submission_id,
      submission_review_id: selfReviewId,
      assignment_id: a.id,
      rubric_id: a.self_review_rubric_id!,
      class_id: course.id,
      due_date: overdue
    }
  ]);
  expect(raInsertError).toBeNull();

  const subjectLike = `Late grading reminder: ${a.title}%`;
  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  const { data: emails, error: emailsErr } = await supabase
    .from("emails")
    .select("user_id, subject")
    .like("subject", subjectLike);
  expect(emailsErr).toBeNull();

  const recipientUserIds = new Set(emails!.map((row) => row.user_id));

  // Only the active grader with an overdue incomplete review on the matching rubric should be
  // emailed; the four excluded cases must not appear.
  expect(recipientUserIds.has(graderActive.user_id)).toBe(true);
  expect(recipientUserIds.has(graderCompleted.user_id)).toBe(false);
  expect(recipientUserIds.has(graderFuture.user_id)).toBe(false);
  expect(recipientUserIds.has(graderDisabled.user_id)).toBe(false);
  expect(recipientUserIds.has(graderWrongRubric.user_id)).toBe(false);
});

test("late submission after deadline is queued at submission time and auto-assigned by automation", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("late-submission");

  const [graderLate, studentEarly, studentLate] = await createUsersInClass([
    {
      name: `E2E Late Grader ${suffix}`,
      email: `e2e-late-grader-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E Early Student ${suffix}`,
      email: `e2e-early-s-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E Late Student ${suffix}`,
      email: `e2e-late-s-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Late Submission ${suffix}`,
    assignment_slug: `e2e-late-submission-${suffix}`
  });

  // Pre-deadline configuration: ready submission is recorded in the outbox so uploads
  // crossing the deadline are never lost, but automation must defer assigning it while
  // the deadline is still in the future.
  await configureAutoAssign(a.id, {
    auto_assign_at_deadline: true,
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: [graderLate.private_profile_id],
    due_date: addDays(new Date(), 1).toISOString()
  });

  const earlySub = await insertPreBakedSubmission({
    student_profile_id: studentEarly.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  // Pre-deadline: running automation must defer this submission until the deadline passes.
  {
    const { error: preRpcError } = await supabase.rpc("run_assignment_grading_automation");
    expect(preRpcError).toBeNull();

    const { data: preRows, error: preErr } = await supabase
      .from("review_assignments")
      .select("submission_id")
      .eq("assignment_id", a.id)
      .eq("rubric_id", a.grading_rubric_id!);
    expect(preErr).toBeNull();
    expect(preRows!.length).toBe(0);
  }

  // Now flip the deadline to the past, simulating a student with a due-date extension who is
  // submitting after the assignment's nominal deadline has already passed.
  const { error: pastDueError } = await supabase
    .from("assignments")
    .update({ due_date: addDays(new Date(), -1).toISOString() })
    .eq("id", a.id);
  expect(pastDueError).toBeNull();

  // First run the deadline batch so earlySub is assigned and auto_assigned_at is stamped.
  const { error: batchRpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(batchRpcError).toBeNull();
  const afterBatchRows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  expect(afterBatchRows.find((r) => r.submission_id === earlySub.submission_id)?.assignee_profile_id).toBe(
    graderLate.private_profile_id
  );

  // Now insert a late submission AFTER auto_assigned_at was already stamped.
  const lateSub = await insertPreBakedSubmission({
    student_profile_id: studentLate.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  // Running automation drains the queued late submission even though auto_assigned_at is set.
  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();
  const finalRows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
  expect(finalRows.length).toBe(2);
  expect(finalRows.find((r) => r.submission_id === lateSub.submission_id)?.assignee_profile_id).toBe(
    graderLate.private_profile_id
  );
  expect(finalRows.every((r) => r.assignee_profile_id === graderLate.private_profile_id)).toBe(true);
});

// ---------------------------------------------------------------------------
// Cron-BATCH tests. The pool tests above flip the deadline into the past BEFORE
// inserting submissions, so the AFTER INSERT trigger assigns each submission and
// the cron batch (auto_assign_grading_reviews_for_assignment) never runs. These
// tests instead insert submissions while the deadline is still in the FUTURE
// (trigger no-ops), then move the deadline into the past WITHOUT inserting a new
// submission, so the rows stay unassigned and run_assignment_grading_automation
// genuinely exercises the batch round-robin + conflict logic. The grader subset
// is always pinned so distribution is deterministic regardless of which graders
// earlier serial tests have left in the class.
// ---------------------------------------------------------------------------

test("auto-assign 'graders' pool batch round-robin distributes submissions evenly across the pool", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("batch-round-robin");

  const [graderOne, graderTwo, studentOne, studentTwo, studentThree, studentFour] = await createUsersInClass([
    {
      name: `E2E RR Grader 1 ${suffix}`,
      email: `e2e-rr-g1-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E RR Grader 2 ${suffix}`,
      email: `e2e-rr-g2-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E RR Student 1 ${suffix}`,
      email: `e2e-rr-s1-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E RR Student 2 ${suffix}`,
      email: `e2e-rr-s2-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E RR Student 3 ${suffix}`,
      email: `e2e-rr-s3-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E RR Student 4 ${suffix}`,
      email: `e2e-rr-s4-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);
  const subsetIds = [graderOne.private_profile_id, graderTwo.private_profile_id];

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Batch Round Robin ${suffix}`,
    assignment_slug: `e2e-batch-rr-${suffix}`
  });
  // Auto-assign on, but keep the deadline in the FUTURE so the per-submission trigger
  // does not fire — these submissions must be left for the cron batch.
  await configureAutoAssign(a.id, {
    due_date: addDays(new Date(), 1).toISOString(),
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: subsetIds,
    auto_assign_review_due_hours: 0
  });

  const submissionIds: number[] = [];
  for (const student of [studentOne, studentTwo, studentThree, studentFour]) {
    const sub = await insertPreBakedSubmission({
      student_profile_id: student.private_profile_id,
      assignment_id: a.id,
      class_id: course.id
    });
    submissionIds.push(sub.submission_id);
  }

  // Pre-deadline: the trigger must not have assigned anything yet.
  expect((await fetchReviewAssignments(a.id, a.grading_rubric_id!)).length).toBe(0);

  // Flip into the past without a new insert, then let the batch run.
  const { error: pastErr } = await supabase
    .from("assignments")
    .update({ due_date: addDays(new Date(), -1).toISOString() })
    .eq("id", a.id);
  expect(pastErr).toBeNull();

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  await expect(async () => {
    const rows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
    expect(rows.length).toBe(4);
    expect(new Set(rows.map((r) => r.submission_id))).toEqual(new Set(submissionIds));
    for (const row of rows) {
      expect(subsetIds).toContain(row.assignee_profile_id);
    }
    // Round-robin balance: with 4 submissions and 2 pinned graders, each grader gets exactly 2.
    const perGrader = subsetIds.map((g) => rows.filter((r) => r.assignee_profile_id === g).length);
    expect(perGrader.sort((x, y) => x - y)).toEqual([2, 2]);
  }).toPass({ timeout: 20_000 });
});

test("auto-assign 'graders' pool batch skips a conflicted grader and assigns the non-conflicted one", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("batch-conflict");

  const [graderConflicted, graderClean, studentConflict, studentClean] = await createUsersInClass([
    {
      name: `E2E BC Grader X ${suffix}`,
      email: `e2e-bc-gx-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E BC Grader Clean ${suffix}`,
      email: `e2e-bc-gc-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E BC Student X ${suffix}`,
      email: `e2e-bc-sx-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E BC Student Clean ${suffix}`,
      email: `e2e-bc-sc-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);
  const subsetIds = [graderConflicted.private_profile_id, graderClean.private_profile_id];

  await insertGradingConflict({
    classId: course.id,
    graderProfileId: graderConflicted.private_profile_id,
    studentProfileId: studentConflict.private_profile_id,
    createdByProfileId: instructor!.private_profile_id
  });

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Batch Conflict ${suffix}`,
    assignment_slug: `e2e-batch-conflict-${suffix}`
  });
  await configureAutoAssign(a.id, {
    due_date: addDays(new Date(), 1).toISOString(),
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: subsetIds,
    auto_assign_review_due_hours: 0
  });

  const subConflict = await insertPreBakedSubmission({
    student_profile_id: studentConflict.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  const subClean = await insertPreBakedSubmission({
    student_profile_id: studentClean.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  expect((await fetchReviewAssignments(a.id, a.grading_rubric_id!)).length).toBe(0);

  const { error: pastErr } = await supabase
    .from("assignments")
    .update({ due_date: addDays(new Date(), -1).toISOString() })
    .eq("id", a.id);
  expect(pastErr).toBeNull();

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  await expect(async () => {
    const rows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
    expect(rows.length).toBe(2);
    const conflictRow = rows.find((r) => r.submission_id === subConflict.submission_id);
    const cleanRow = rows.find((r) => r.submission_id === subClean.submission_id);
    // The conflicted grader must never be assigned the student they conflict with.
    expect(conflictRow?.assignee_profile_id).toBe(graderClean.private_profile_id);
    expect(conflictRow?.assignee_profile_id).not.toBe(graderConflicted.private_profile_id);
    // The clean student may be assigned to either grader.
    expect(subsetIds).toContain(cleanRow?.assignee_profile_id);
  }).toPass({ timeout: 20_000 });
});

test("auto-assign 'graders' pool trigger skips a conflicted grader for a late submission", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("trigger-conflict");

  const [graderConflicted, graderClean, studentConflict, studentClean] = await createUsersInClass([
    {
      name: `E2E TC Grader X ${suffix}`,
      email: `e2e-tc-gx-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E TC Grader Clean ${suffix}`,
      email: `e2e-tc-gc-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E TC Student X ${suffix}`,
      email: `e2e-tc-sx-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E TC Student Clean ${suffix}`,
      email: `e2e-tc-sc-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);
  const subsetIds = [graderConflicted.private_profile_id, graderClean.private_profile_id];

  await insertGradingConflict({
    classId: course.id,
    graderProfileId: graderConflicted.private_profile_id,
    studentProfileId: studentConflict.private_profile_id,
    createdByProfileId: instructor!.private_profile_id
  });

  const a = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Trigger Conflict ${suffix}`,
    assignment_slug: `e2e-trigger-conflict-${suffix}`
  });
  // Deadline already in the past + auto-assign on: the per-submission trigger fires at insert.
  await configureAutoAssign(a.id, {
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: subsetIds,
    auto_assign_review_due_hours: 0
  });

  // Late submission by the conflicted student: the trigger's pool query must exclude the
  // conflicted grader and pick the clean one.
  const subConflict = await insertPreBakedSubmission({
    student_profile_id: studentConflict.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });
  const subClean = await insertPreBakedSubmission({
    student_profile_id: studentClean.private_profile_id,
    assignment_id: a.id,
    class_id: course.id
  });

  // Drain the queued late submissions via the automation worker.
  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  await expect(async () => {
    const rows = await fetchReviewAssignments(a.id, a.grading_rubric_id!);
    const conflictRow = rows.find((r) => r.submission_id === subConflict.submission_id);
    const cleanRow = rows.find((r) => r.submission_id === subClean.submission_id);
    expect(conflictRow?.assignee_profile_id).toBe(graderClean.private_profile_id);
    expect(conflictRow?.assignee_profile_id).not.toBe(graderConflicted.private_profile_id);
    expect(subsetIds).toContain(cleanRow?.assignee_profile_id);
  }).toPass({ timeout: 20_000 });
});

test("auto-assign skips assignments whose deadline is past the 7-day auto-assign window", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("window-autoassign");

  const [grader, studentInWindow, studentOutWindow] = await createUsersInClass([
    {
      name: `E2E WA Grader ${suffix}`,
      email: `e2e-wa-g-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E WA Student In ${suffix}`,
      email: `e2e-wa-in-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E WA Student Out ${suffix}`,
      email: `e2e-wa-out-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);
  const subsetIds = [grader.private_profile_id];

  // Within-window control: deadline 3 days ago.
  const aIn = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Window In ${suffix}`,
    assignment_slug: `e2e-window-in-${suffix}`
  });
  await configureAutoAssign(aIn.id, {
    due_date: addDays(new Date(), 1).toISOString(),
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: subsetIds,
    auto_assign_review_due_hours: 0
  });
  await insertPreBakedSubmission({
    student_profile_id: studentInWindow.private_profile_id,
    assignment_id: aIn.id,
    class_id: course.id
  });
  const inDueDate = addDays(new Date(), -3).toISOString();
  const { data: updatedIn, error: updatedInError } = await supabase
    .from("assignments")
    .update({ due_date: inDueDate })
    .eq("id", aIn.id)
    .select("id, due_date")
    .single();
  expect(updatedInError).toBeNull();
  expect(updatedIn).not.toBeNull();
  expect(new Date(updatedIn!.due_date).getTime()).toBe(new Date(inDueDate).getTime());

  // Out-of-window: deadline 8 days ago (> the 7-day auto-assign window).
  const aOut = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Window Out ${suffix}`,
    assignment_slug: `e2e-window-out-${suffix}`
  });
  await configureAutoAssign(aOut.id, {
    due_date: addDays(new Date(), 1).toISOString(),
    auto_assign_assignee_pool: "graders",
    auto_assign_grader_subset_private_profile_ids: subsetIds,
    auto_assign_review_due_hours: 0
  });
  await insertPreBakedSubmission({
    student_profile_id: studentOutWindow.private_profile_id,
    assignment_id: aOut.id,
    class_id: course.id
  });
  const outDueDate = addDays(new Date(), -8).toISOString();
  const { data: updatedOut, error: updatedOutError } = await supabase
    .from("assignments")
    .update({ due_date: outDueDate })
    .eq("id", aOut.id)
    .select("id, due_date")
    .single();
  expect(updatedOutError).toBeNull();
  expect(updatedOut).not.toBeNull();
  expect(new Date(updatedOut!.due_date).getTime()).toBe(new Date(outDueDate).getTime());

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  await expect(async () => {
    const inRows = await fetchReviewAssignments(aIn.id, aIn.grading_rubric_id!);
    expect(inRows.length).toBe(1);
    expect(inRows[0].assignee_profile_id).toBe(grader.private_profile_id);
    // Outside the 7-day window the candidate row is never selected, so nothing is assigned.
    const outRows = await fetchReviewAssignments(aOut.id, aOut.grading_rubric_id!);
    expect(outRows.length).toBe(0);
  }).toPass({ timeout: 20_000 });
});

test("late grading reminders skip assignments past the 30-day reminder window", async () => {
  test.setTimeout(120_000);
  const suffix = makeSuffix("window-reminder");

  const [grader, studentInWindow, studentOutWindow] = await createUsersInClass([
    {
      name: `E2E WR Grader ${suffix}`,
      email: `e2e-wr-g-${suffix}@pawtograder.net`,
      role: "grader",
      class_id: course.id
    },
    {
      name: `E2E WR Student In ${suffix}`,
      email: `e2e-wr-in-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    },
    {
      name: `E2E WR Student Out ${suffix}`,
      email: `e2e-wr-out-${suffix}@pawtograder.net`,
      role: "student",
      class_id: course.id
    }
  ]);
  const subsetIds = [grader.private_profile_id];
  const reminderConfig = {
    auto_assign_assignee_pool: "graders" as const,
    auto_assign_grader_subset_private_profile_ids: subsetIds,
    auto_assign_review_due_hours: 0,
    late_grading_reminders_enabled: true,
    late_grading_reminder_interval_hours: 12
  };

  // In-window: deadline 1 day ago (configureAutoAssign default). The trigger assigns an
  // incomplete, past-due review at insert, so the cron has someone to remind.
  const aIn = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Reminder In ${suffix}`,
    assignment_slug: `e2e-reminder-in-${suffix}`
  });
  await configureAutoAssign(aIn.id, reminderConfig);
  await insertPreBakedSubmission({
    student_profile_id: studentInWindow.private_profile_id,
    assignment_id: aIn.id,
    class_id: course.id
  });

  // Out-of-window: assign the incomplete review while reminders are still off, then push
  // both the assignment deadline and the review's due_date to 31 days ago before enabling
  // reminders so the review falls outside the 30-day reminder window (and no concurrent
  // runner can fire a reminder before backdating).
  const aOut = await insertAssignment({
    class_id: course.id,
    due_date: addDays(new Date(), 1).toISOString(),
    name: `E2E Reminder Old ${suffix}`,
    assignment_slug: `e2e-reminder-old-${suffix}`
  });
  await configureAutoAssign(aOut.id, {
    ...reminderConfig,
    late_grading_reminders_enabled: false,
    late_grading_reminder_interval_hours: null
  });
  const outSub = await insertPreBakedSubmission({
    student_profile_id: studentOutWindow.private_profile_id,
    assignment_id: aOut.id,
    class_id: course.id
  });
  const { error: assignOutErr } = await supabase.rpc("auto_assign_grading_review_for_submission", {
    p_submission_id: outSub.submission_id
  });
  expect(assignOutErr).toBeNull();
  const oldDueDate = addDays(new Date(), -31).toISOString();
  const { data: updatedOldRa, error: updatedOldRaErr } = await supabase
    .from("review_assignments")
    .update({ due_date: oldDueDate })
    .eq("assignment_id", aOut.id)
    .select("id, due_date");
  expect(updatedOldRaErr).toBeNull();
  expect(updatedOldRa!.length).toBeGreaterThan(0);
  const { data: updatedOld, error: updatedOldErr } = await supabase
    .from("assignments")
    .update({
      due_date: oldDueDate,
      late_grading_reminders_enabled: true,
      late_grading_reminder_interval_hours: 12
    })
    .eq("id", aOut.id)
    .select("id, due_date")
    .single();
  expect(updatedOldErr).toBeNull();
  expect(updatedOld).not.toBeNull();
  expect(new Date(updatedOld!.due_date).getTime()).toBe(new Date(oldDueDate).getTime());

  const { error: rpcError } = await supabase.rpc("run_assignment_grading_automation");
  expect(rpcError).toBeNull();

  await expect(async () => {
    const { data: inEmails, error: inErr } = await supabase
      .from("emails")
      .select("user_id")
      .eq("class_id", course.id)
      .like("subject", `Late grading reminder: ${aIn.title}%`);
    expect(inErr).toBeNull();
    expect(inEmails!.length).toBeGreaterThan(0);

    const { data: outEmails, error: outErr } = await supabase
      .from("emails")
      .select("user_id")
      .eq("class_id", course.id)
      .like("subject", `Late grading reminder: ${aOut.title}%`);
    expect(outErr).toBeNull();
    expect(outEmails!.length).toBe(0);
  }).toPass({ timeout: 20_000 });
});

// ---------------------------------------------------------------------------
// UI regression guards.
// ---------------------------------------------------------------------------

test("late-grading CC emails can be typed character-by-character without losing separators", async ({ page }) => {
  test.setTimeout(120_000);
  await loginAsUser(page, instructor!, course);
  await page.goto(`/course/${course.id}/manage/course/grading-assignment-defaults`);
  await expect(page.getByRole("heading", { name: "Grading Assignment Defaults" })).toBeVisible();

  const suffix = makeSuffix("cc-typed");
  const profileName = `E2E CC Typed ${suffix}`;
  await page.getByLabel("Profile name").fill(profileName);

  // Reveal the CC field by enabling reminders (label-click pattern for Chakra checkboxes).
  const remindersCheckbox = page.getByRole("checkbox", { name: "Enable late grading reminders" });
  if (!(await remindersCheckbox.isChecked())) {
    await page.getByText("Enable late grading reminders", { exact: true }).click();
  }
  await expect(remindersCheckbox).toBeChecked();
  await page.getByLabel("Reminder interval (hours)").fill("12");

  // Type the CC value ONE CHARACTER AT A TIME. The earlier bug rebuilt the input value from the
  // parsed/trimmed array on every keystroke, which dropped the separator and made a second
  // address impossible to type. .fill() is atomic and would NOT catch that — pressSequentially
  // reproduces real typing.
  const ccInput = page.getByLabel("CC emails");
  await ccInput.click();
  await ccInput.pressSequentially("staff1@example.edu, staff2@example.edu", { delay: 20 });
  await expect(ccInput).toHaveValue("staff1@example.edu, staff2@example.edu");

  await page.getByRole("button", { name: "Create profile" }).click();
  await expect(toastLocator(page, "Profile created").first()).toBeAttached();

  await expect(async () => {
    const { data: createdProfile, error } = await supabase
      .from("grading_assignment_default_profiles")
      .select("late_grading_cc_emails")
      .eq("class_id", course.id)
      .eq("name", profileName)
      .maybeSingle();
    expect(error).toBeNull();
    expect(createdProfile).not.toBeNull();
    expect((createdProfile!.late_grading_cc_emails as { emails: string[] }).emails).toEqual([
      "staff1@example.edu",
      "staff2@example.edu"
    ]);
  }).toPass({ timeout: 20_000 });
});

test("creating an assignment persists the 'Permit empty submissions' checkbox", async ({ page }) => {
  test.setTimeout(180_000);
  await loginAsUser(page, instructor!, course);
  await page.goto(`/course/${course.id}/manage/assignments/new`);
  await expect(page.getByRole("heading", { name: "Create New Assignment" })).toBeVisible();

  const slug = `pe-${Math.random().toString(36).slice(2, 8)}`; // <= 16 chars, lowercase/digits/hyphen
  // datetime-local inputs expect "YYYY-MM-DDTHH:mm"; release must be in the future.
  const release = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 16);
  const due = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString().slice(0, 16);

  await page.getByLabel("Title", { exact: true }).fill(`E2E Permit Empty ${slug}`);
  await page.getByLabel("Slug", { exact: true }).fill(slug);
  await page.getByLabel("Points possible", { exact: true }).fill("10");
  await page.getByLabel("Release date", { exact: true }).fill(release);
  await page.getByLabel("Due date", { exact: true }).fill(due);
  await page.getByLabel("Submission type", { exact: true }).selectOption("individual");
  // No-repository mode so Save doesn't attempt to create GitHub repos.
  await page.getByLabel("Repository configuration", { exact: true }).selectOption("none");

  const permitEmpty = page.getByRole("checkbox", { name: "Permit empty submissions (match handout exactly)" });
  if (!(await permitEmpty.isChecked())) {
    await page.getByText("Permit empty submissions (match handout exactly)", { exact: true }).click();
  }
  await expect(permitEmpty).toBeChecked();

  await page.getByRole("button", { name: "Save", exact: true }).click();

  // On success the page navigates to the autograder route; assert the persisted column directly.
  await expect(async () => {
    const { data, error } = await supabase
      .from("assignments")
      .select("permit_empty_submissions")
      .eq("class_id", course.id)
      .eq("slug", slug)
      .maybeSingle();
    expect(error).toBeNull();
    expect(data).not.toBeNull();
    expect(data!.permit_empty_submissions).toBe(true);
  }).toPass({ timeout: 30_000 });
});
