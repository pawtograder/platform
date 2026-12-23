/**
 * #1201: until a grading review is released, a student sees their autograder score and "manual
 * grading pending", never a hand-grading total, in every rubric mode. View-as-student shows the
 * same, and staff see the live total marked "Provisional".
 *
 * Each mode gets a real grading rubric (two criteria, each with checks) and a real rubric comment,
 * so the stored totals come from _submission_review_recompute_scores:
 * - deduct-from-total: each criterion starts at full credit, so the live total before grading
 *   includes 50 hand-grading points nobody has awarded;
 * - additive: the criteria start at 0;
 * - penalty-only: the criteria add nothing and can only lower the total. The autograder is worth
 *   all of total_points (insertAssignment's 100/100), so no points are left for hand grading;
 *   the note must still show.
 *
 * Every mode is checked before completion, after completion (still unreleased) and after release,
 * on the student's assignment list, assignment page, Grade tab and Files tab rubric.
 *
 * Chromium only: the suite checks rendered labels, not browser differences.
 */
import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { addDays } from "date-fns";
import type { Course } from "@/utils/supabase/DatabaseTypes";
import { resolveTargetStudentProfileIdForRubricComment } from "@/lib/rubricCommentTargetStudentProfileId";
import { viewAsCookieName } from "@/lib/viewAs";
import {
  createClass,
  createUsersInClass,
  insertAssignment,
  insertPreBakedSubmission,
  loginAsUser,
  supabase,
  type TestingUser
} from "./TestingUtils";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";

type RubricMode = "deduct-from-total" | "additive" | "penalty-only";

const MODES: {
  mode: RubricMode;
  autograderPoints: number;
  criterion: { is_additive: boolean; is_deduction_only: boolean; total_points: number };
  /** Points on the one rubric comment the grader leaves on "Grading Review Check 2". */
  commentPoints: number;
  /** The first criterion's sidebar tally once released, e.g. 25 - 10 deducted. */
  releasedTally: string;
}[] = [
  {
    mode: "deduct-from-total",
    autograderPoints: 50,
    criterion: { is_additive: false, is_deduction_only: false, total_points: 25 },
    commentPoints: 10,
    releasedTally: "15/25"
  },
  {
    mode: "additive",
    autograderPoints: 50,
    criterion: { is_additive: true, is_deduction_only: false, total_points: 25 },
    commentPoints: 10,
    releasedTally: "10/25"
  },
  {
    mode: "penalty-only",
    autograderPoints: 100,
    criterion: { is_additive: false, is_deduction_only: true, total_points: 10 },
    commentPoints: 4,
    releasedTally: "-4/10"
  }
];

const GOTO = { waitUntil: "networkidle", timeout: 120_000 } as const;

async function reviewState(reviewId: number) {
  const { data, error } = await supabase
    .from("submission_reviews")
    .select("total_score, total_autograde_score, released, completed_at")
    .eq("id", reviewId)
    .single();
  if (error) throw new Error(`Failed to read review: ${error.message}`);
  return data;
}

async function grader(browser: Browser, user: TestingUser, course: Course, viewAs?: TestingUser): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await loginAsUser(page, user, course);
  if (viewAs) {
    await context.addCookies([{ name: viewAsCookieName(course.id), value: viewAs.private_profile_id, url: BASE_URL }]);
  }
  return page;
}

/** What a student (or an instructor viewing as one) sees while the grade is not released. */
async function expectPending(
  page: Page,
  ids: { course: number; assignment: number; submission: number },
  liveTotal: number,
  criterionWorth: string
) {
  const live = `${liveTotal}/100`;
  await page.goto(`/course/${ids.course}/assignments`, GOTO);
  await expect(
    page.getByRole("link", { name: "#1 (5/10 autograder, manual grading pending)", exact: true })
  ).toBeVisible();
  await expect(page.getByText(live, { exact: false })).toHaveCount(0);

  await page.goto(`/course/${ids.course}/assignments/${ids.assignment}`, GOTO);
  await expect(page.getByRole("link", { name: "Manual grading pending", exact: true })).toBeVisible();
  await expect(page.getByText(live, { exact: false })).toHaveCount(0);

  await page.goto(`/course/${ids.course}/assignments/${ids.assignment}/submissions/${ids.submission}/grade`, GOTO);
  await expect(page.getByTestId("manual-grading-pending")).toBeVisible();
  await expect(page.getByText("Autograder subtotal:")).toContainText("5 / 10");
  await expect(page.getByText(live, { exact: false })).toHaveCount(0);

  // The rubric sidebar has no review to tally before release, so it shows what each criterion is
  // worth rather than a full-credit "25/25".
  await page.goto(`/course/${ids.course}/assignments/${ids.assignment}/submissions/${ids.submission}/files`, GOTO);
  await expect(page.getByRole("region", { name: /^Rubric: / }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/^\s*25\/25\s*$/)).toHaveCount(0);
  await expect(page.getByText(criterionWorth, { exact: true }).first()).toBeVisible();
}

async function expectReleased(
  page: Page,
  ids: { course: number; assignment: number; submission: number },
  finalTotal: number,
  releasedTally: string
) {
  await page.goto(`/course/${ids.course}/assignments`, GOTO);
  await expect(page.getByRole("link", { name: `#1 (${finalTotal}/100)` })).toBeVisible();

  await page.goto(`/course/${ids.course}/assignments/${ids.assignment}`, GOTO);
  await expect(page.getByRole("link", { name: `${finalTotal}/100` })).toBeVisible();
  await expect(page.getByRole("link", { name: "Manual grading pending", exact: true })).toHaveCount(0);

  await page.goto(`/course/${ids.course}/assignments/${ids.assignment}/submissions/${ids.submission}/grade`, GOTO);
  await expect(page.getByTestId("manual-grading-pending")).toHaveCount(0);

  await page.goto(`/course/${ids.course}/assignments/${ids.assignment}/submissions/${ids.submission}/files`, GOTO);
  await expect(page.getByRole("region", { name: /^Rubric: / }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(releasedTally, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
}

for (const config of MODES) {
  test.describe(`Manual grading pending: ${config.mode} rubric`, () => {
    test.describe.configure({ mode: "serial", timeout: 600_000 });

    test("students and view-as-student see no rubric points until release; staff see Provisional", async ({
      page,
      browser,
      browserName
    }) => {
      test.skip(browserName !== "chromium", "Chromium only");
      // What the first criterion's header says while there is no released review to tally.
      const worth = config.criterion.is_deduction_only
        ? `up to -${config.criterion.total_points} pts`
        : `${config.criterion.total_points} pts`;

      const course = await createClass({ name: `Rubric mode labels ${config.mode}` });
      const [student, instructor] = await createUsersInClass([
        {
          name: `Pending ${config.mode} Student`,
          email: `pending-${config.mode}-student@pawtograder.net`,
          role: "student",
          class_id: course.id,
          useMagicLink: true
        },
        {
          name: `Pending ${config.mode} Instructor`,
          email: `pending-${config.mode}-instructor@pawtograder.net`,
          role: "instructor",
          class_id: course.id,
          useMagicLink: true
        }
      ]);
      const assignment = await insertAssignment({
        due_date: addDays(new Date(), -2).toUTCString(),
        class_id: course.id,
        name: `Pending ${config.mode} Assignment`
      });

      // Turn both grading criteria into this mode before the submission exists, so its review
      // is scored with them from the start.
      const { error: pointsError } = await supabase
        .from("assignments")
        .update({ total_points: 100, autograder_points: config.autograderPoints })
        .eq("id", assignment.id);
      expect(pointsError).toBeNull();
      const { error: criteriaError } = await supabase
        .from("rubric_criteria")
        .update(config.criterion)
        .eq("rubric_id", assignment.grading_rubric_id!);
      expect(criteriaError).toBeNull();

      const { submission_id, grading_review_id } = await insertPreBakedSubmission({
        student_profile_id: student.private_profile_id,
        assignment_id: assignment.id,
        class_id: course.id
      });
      const ids = { course: course.id, assignment: assignment.id, submission: submission_id };

      const studentPage = page;
      await loginAsUser(studentPage, student, course);
      const viewAsPage = await grader(browser, instructor, course, student);
      const staffPage = await grader(browser, instructor, course);

      // 1. Submitted, not graded. insertPreBakedSubmission's tests carry no submission_id, so
      //    nothing has scored the review yet; touching the tweak runs the recompute that
      //    autograder results trigger in production. A deduct-from-total review then holds the
      //    autograder score plus 50 points of full credit.
      const { error: tweakError } = await supabase
        .from("submission_reviews")
        .update({ tweak: 0 })
        .eq("id", grading_review_id);
      expect(tweakError).toBeNull();
      await expect
        .poll(async () => Number((await reviewState(grading_review_id)).total_autograde_score))
        .toBeGreaterThan(0);
      const fresh = await reviewState(grading_review_id);
      expect(fresh.released).toBe(false);
      if (config.mode === "deduct-from-total") {
        expect(Number(fresh.total_score)).toBe(Number(fresh.total_autograde_score) + 50);
      }
      await expectPending(studentPage, ids, Number(fresh.total_score), worth);
      await expectPending(viewAsPage, ids, Number(fresh.total_score), worth);

      // 2. The grader applies a check and completes the review, without releasing it.
      const check = assignment.rubricChecks.find((c) => c.name === "Grading Review Check 2")!;
      const { error: commentError } = await supabase.from("submission_comments").insert({
        submission_id,
        submission_review_id: grading_review_id,
        rubric_check_id: check.id,
        class_id: course.id,
        author: instructor.private_profile_id,
        comment: "Grading comment for this check",
        points: config.commentPoints,
        released: false,
        eventually_visible: true,
        regrade_request_id: null,
        target_student_profile_id: await resolveTargetStudentProfileIdForRubricComment(
          supabase,
          submission_id,
          check.id
        )
      });
      expect(commentError).toBeNull();
      const { error: completeError } = await supabase
        .from("submission_reviews")
        .update({ completed_at: new Date().toISOString(), completed_by: instructor.private_profile_id })
        .eq("id", grading_review_id);
      expect(completeError).toBeNull();
      const completed = await reviewState(grading_review_id);
      expect(completed.completed_at).not.toBeNull();
      expect(Number(completed.total_score)).not.toBe(Number(fresh.total_score));

      await expectPending(studentPage, ids, Number(completed.total_score), worth);
      await expectPending(viewAsPage, ids, Number(completed.total_score), worth);

      await staffPage.goto(
        `/course/${ids.course}/assignments/${ids.assignment}/submissions/${ids.submission}/files`,
        GOTO
      );
      await expect(staffPage.getByTestId("provisional-total-badge").first()).toBeVisible({ timeout: 60_000 });
      // The Grade tab's note is written to the student ("until your grade is released").
      await staffPage.goto(
        `/course/${ids.course}/assignments/${ids.assignment}/submissions/${ids.submission}/grade`,
        GOTO
      );
      await expect(staffPage.getByText("Autograder subtotal:")).toBeVisible({ timeout: 60_000 });
      await expect(staffPage.getByTestId("manual-grading-pending")).toHaveCount(0);

      // 3. Released: the real total, and no note.
      const { error: releaseError } = await supabase
        .from("submission_reviews")
        .update({ released: true })
        .eq("id", grading_review_id);
      expect(releaseError).toBeNull();
      const released = await reviewState(grading_review_id);
      const finalTotal = Number(released.total_score);

      await expectReleased(studentPage, ids, finalTotal, config.releasedTally);
      await expectReleased(viewAsPage, ids, finalTotal, config.releasedTally);

      // Back to the files page: the staff page is on the Grade tab after step 2.
      await staffPage.goto(
        `/course/${ids.course}/assignments/${ids.assignment}/submissions/${ids.submission}/files`,
        GOTO
      );
      await expect(staffPage.getByRole("heading", { name: /Overall Score/ })).toBeVisible({ timeout: 60_000 });
      await expect(staffPage.getByTestId("provisional-total-badge")).toHaveCount(0);

      await viewAsPage.context().close();
      await staffPage.context().close();
    });
  });
}
