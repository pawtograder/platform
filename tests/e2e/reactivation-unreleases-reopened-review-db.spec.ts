import { expect, test } from "@playwright/test";
import { addDays } from "date-fns";
import {
  createAuthenticatedClient,
  createClass,
  createUserInClass,
  insertAssignment,
  insertPreBakedSubmission,
  supabase
} from "@/tests/e2e/TestingUtils";
import type { TestingUser } from "@/tests/e2e/TestingUtils";

type Submission = Awaited<ReturnType<typeof insertPreBakedSubmission>>;

// Reactivating an older submission moves the grader's review assignment onto it and reopens
// its grading review (completed_at cleared). The review used to stay released, so the student
// kept seeing a total that staff were regrading; the student lists show any released grading
// total (PR #1494). The deactivation trigger now unreleases the reopened grading review, but only
// when the replacement is actually active at commit. With nothing active it falls back to the
// newest other submission, which is a guess, so release is left alone there.
//
// Three submissions throughout, A < B < C with C active: with two, the fallback and the real
// successor are the same row and the tests cannot tell them apart.
test.describe("reactivation unreleases the reopened grading review", () => {
  test.describe.configure({ timeout: 180_000 });

  let classId: number;
  let assignmentId: number;
  let gradingRubricId: number;
  let instructor: TestingUser;
  let suffix: string;
  let studentCounter = 0;

  test.beforeAll(async () => {
    suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const course = await createClass({ name: `E2E Reactivation Unrelease ${suffix}` });
    classId = course.id;
    instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: `E2E Reactivation Instructor ${suffix}`,
      email: `e2e-reactivation-instructor-${suffix}@pawtograder.net`
    });
    const assignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), -1).toISOString(),
      name: `E2E Reactivation Assignment ${suffix}`,
      assignment_slug: `e2e-reactivation-${suffix}`
    });
    assignmentId = assignment.id;
    const { data, error } = await supabase
      .from("assignments")
      .select("grading_rubric_id")
      .eq("id", assignmentId)
      .single();
    if (error || !data?.grading_rubric_id) {
      throw new Error(`Assignment ${assignmentId} has no grading rubric: ${error?.message ?? "null"}`);
    }
    gradingRubricId = data.grading_rubric_id;
  });

  test("staff reactivation (submission_set_active) unreleases the target, not the newest inactive row", async () => {
    const { a, b, c } = await threeGradedSubmissions();

    const instructorClient = await createAuthenticatedClient(instructor);
    const { data: activated, error } = await instructorClient.rpc("submission_set_active", {
      _submission_id: a.submission_id
    });
    if (error) {
      throw new Error(`Failed to activate submission ${a.submission_id}: ${error.message}`);
    }
    expect(activated).toBe(true);

    await expectActive(a, b, c, a);
    expect(await reviewAssignmentSubmission(a, b, c)).toBe(a.submission_id);
    expect(await getReview(a.grading_review_id)).toEqual({ completed_at: null, released: false });
    // B was never the successor: untouched.
    expect(await getReview(b.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    // The deactivated submission's review was not reopened, so its release is untouched.
    expect(await getReview(c.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
  });

  test("force-push revert (submission_promote_to_active) unreleases the promoted submission only", async () => {
    const { a, b, c } = await threeGradedSubmissions();

    const { data: promoted, error } = await supabase.rpc("submission_promote_to_active", {
      _submission_id: a.submission_id
    });
    if (error) {
      throw new Error(`Failed to promote submission ${a.submission_id}: ${error.message}`);
    }
    expect(promoted).toBe(true);

    await expectActive(a, b, c, a);
    expect(await reviewAssignmentSubmission(a, b, c)).toBe(a.submission_id);
    expect(await getReview(a.grading_review_id)).toEqual({ completed_at: null, released: false });
    expect(await getReview(b.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    expect(await getReview(c.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });

    // Idempotent: promoting the already-active row changes nothing.
    const { data: again, error: againError } = await supabase.rpc("submission_promote_to_active", {
      _submission_id: a.submission_id
    });
    expect(againError).toBeNull();
    expect(again).toBe(true);
    await expectActive(a, b, c, a);
  });

  test("a demote committed with nothing active keeps the fallback's release", async () => {
    const { a, b, c } = await threeGradedSubmissions();

    // A demote on its own, as github-repo-webhook does when it retires a rejected row with nothing to
    // restore, or after its restore failed. At commit nothing is active, so the trigger falls back to
    // B, the newest other submission. It still moves and reopens (pre-existing behaviour) but must not
    // withdraw B's released grade on a guess.
    const { error } = await supabase.from("submissions").update({ is_active: false }).eq("id", c.submission_id);
    if (error) {
      throw new Error(`Failed to deactivate submission ${c.submission_id}: ${error.message}`);
    }

    await expectActive(a, b, c, null);
    expect(await reviewAssignmentSubmission(a, b, c)).toBe(b.submission_id);
    expect(await getReview(b.grading_review_id)).toEqual({ completed_at: null, released: true });
    expect(await getReview(a.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    expect(await getReview(c.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
  });

  test("restoring the previous submission before retiring a rejected push unreleases the restored one", async () => {
    const { a, b, c, rejected } = await rejectedPushOnTopOfThree();

    // github-repo-webhook restorePreviousThenRetire: restore C while the rejected row is still active,
    // so submission_promote_to_active demotes the rejected row and promotes C in one transaction.
    const { data: promoted, error } = await supabase.rpc("submission_promote_to_active", {
      _submission_id: c.submission_id
    });
    if (error) {
      throw new Error(`Failed to restore submission ${c.submission_id}: ${error.message}`);
    }
    expect(promoted).toBe(true);
    // Then retire the rejected row. It is already inactive, so no deactivation trigger runs again.
    const { error: retireError } = await supabase
      .from("submissions")
      .update({ is_active: false })
      .eq("id", rejected.submission_id);
    if (retireError) {
      throw new Error(`Failed to retire submission ${rejected.submission_id}: ${retireError.message}`);
    }

    await expectActive(a, b, c, c, rejected);
    expect(await reviewAssignmentSubmission(a, b, c, rejected)).toBe(c.submission_id);
    // C's grading review was reopened by the move back, so the student must not see its old total.
    expect(await getReview(c.grading_review_id)).toEqual({ completed_at: null, released: false });
    expect(await getReview(a.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    expect(await getReview(b.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
  });

  test("retiring a rejected push before restoring leaves the restored submission released (the old order)", async () => {
    const { a, b, c, rejected } = await rejectedPushOnTopOfThree();

    // The order the webhook used before restorePreviousThenRetire. The retire commits with nothing
    // active, so the trigger falls back to C (the newest other row), reopens its review and keeps it
    // released. The promotion then has nothing to demote, so no deactivation trigger sees it, and
    // promotion alone does not unrelease: a released, incomplete review may be a manual early release.
    const { error: retireError } = await supabase
      .from("submissions")
      .update({ is_active: false })
      .eq("id", rejected.submission_id);
    if (retireError) {
      throw new Error(`Failed to retire submission ${rejected.submission_id}: ${retireError.message}`);
    }
    await expectActive(a, b, c, null, rejected);
    expect(await reviewAssignmentSubmission(a, b, c, rejected)).toBe(c.submission_id);
    expect(await getReview(c.grading_review_id)).toEqual({ completed_at: null, released: true });

    const { data: promoted, error } = await supabase.rpc("submission_promote_to_active", {
      _submission_id: c.submission_id
    });
    if (error) {
      throw new Error(`Failed to restore submission ${c.submission_id}: ${error.message}`);
    }
    expect(promoted).toBe(true);
    await expectActive(a, b, c, c, rejected);
    expect(await getReview(c.grading_review_id)).toEqual({ completed_at: null, released: true });
  });

  test("submission_promote_to_active is not callable by signed-in users", async () => {
    const { a, b, c } = await threeGradedSubmissions();

    const instructorClient = await createAuthenticatedClient(instructor);
    const { data, error } = await instructorClient.rpc("submission_promote_to_active", {
      _submission_id: a.submission_id
    });
    expect(data).toBeNull();
    expect(error?.code).toBe("42501");
    await expectActive(a, b, c, c);
  });

  /**
   * A fresh student with submissions A < B < C, each graded, completed and released, C active, and
   * the instructor's grading review assignment on C.
   */
  async function threeGradedSubmissions(): Promise<{ a: Submission; b: Submission; c: Submission }> {
    studentCounter++;
    const student = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Reactivation Student ${studentCounter} ${suffix}`,
      email: `e2e-reactivation-student-${studentCounter}-${suffix}@pawtograder.net`
    });
    const submissions: Submission[] = [];
    for (const [label, score] of [
      ["a", 60],
      ["b", 70],
      ["c", 90]
    ] as const) {
      const submission = await insertPreBakedSubmission({
        assignment_id: assignmentId,
        class_id: classId,
        student_profile_id: student.private_profile_id,
        repositorySuffix: `reactivation-${studentCounter}-${label}-${classId}`
      });
      await completeAndRelease(submission.grading_review_id, score);
      submissions.push(submission);
    }
    const [a, b, c] = submissions;

    const { error: raError } = await supabase.from("review_assignments").insert({
      assignee_profile_id: instructor.private_profile_id,
      assignment_id: assignmentId,
      class_id: classId,
      due_date: addDays(new Date(), 1).toISOString(),
      rubric_id: gradingRubricId,
      submission_id: c.submission_id,
      submission_review_id: c.grading_review_id
    });
    if (raError) {
      throw new Error(`Failed to create review assignment: ${raError.message}`);
    }
    await expectActive(a, b, c, c);
    return { a, b, c };
  }

  /**
   * threeGradedSubmissions plus a newer push R that the webhook is about to reject. Inserting R makes
   * it active and demotes C, so at commit the trigger moves the review assignment onto R (R's review
   * is new and unreleased). This is the state restorePreviousThenRetire starts from.
   */
  async function rejectedPushOnTopOfThree(): Promise<{
    a: Submission;
    b: Submission;
    c: Submission;
    rejected: Submission;
  }> {
    const { a, b, c } = await threeGradedSubmissions();
    const { data: owner, error: ownerError } = await supabase
      .from("submissions")
      .select("profile_id")
      .eq("id", c.submission_id)
      .single();
    if (ownerError || !owner?.profile_id) {
      throw new Error(`Failed to load the owner of submission ${c.submission_id}: ${ownerError?.message ?? "null"}`);
    }
    const rejected = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: classId,
      student_profile_id: owner.profile_id,
      repositorySuffix: `reactivation-${studentCounter}-rejected-${classId}`
    });
    await expectActive(a, b, c, rejected, rejected);
    expect(await reviewAssignmentSubmission(a, b, c, rejected)).toBe(rejected.submission_id);
    expect(await getReview(c.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    return { a, b, c, rejected };
  }

  async function completeAndRelease(gradingReviewId: number, score: number) {
    const { error } = await supabase
      .from("submission_reviews")
      .update({
        completed_at: new Date().toISOString(),
        completed_by: instructor.private_profile_id,
        released: true,
        total_score: score
      })
      .eq("id", gradingReviewId);
    if (error) {
      throw new Error(`Failed to complete grading review ${gradingReviewId}: ${error.message}`);
    }
  }

  async function expectActive(
    a: Submission,
    b: Submission,
    c: Submission,
    active: Submission | null,
    extra?: Submission
  ) {
    const { data, error } = await supabase
      .from("submissions")
      .select("id, is_active")
      .in("id", [a.submission_id, b.submission_id, c.submission_id, ...(extra ? [extra.submission_id] : [])]);
    if (error || !data) {
      throw new Error(`Failed to load submissions: ${error?.message ?? "missing"}`);
    }
    const activeIds = data.filter((s) => s.is_active).map((s) => s.id);
    expect(activeIds).toEqual(active ? [active.submission_id] : []);
  }

  /** Which of A, B, C (and `extra`) now holds the instructor's grading review assignment (created on C). */
  async function reviewAssignmentSubmission(
    a: Submission,
    b: Submission,
    c: Submission,
    extra?: Submission
  ): Promise<number> {
    const { data, error } = await supabase
      .from("review_assignments")
      .select("submission_id")
      .eq("assignee_profile_id", instructor.private_profile_id)
      .eq("rubric_id", gradingRubricId)
      .in("submission_id", [a.submission_id, b.submission_id, c.submission_id, ...(extra ? [extra.submission_id] : [])])
      .single();
    if (error || !data) {
      throw new Error(`Failed to load the review assignment: ${error?.message ?? "missing"}`);
    }
    return data.submission_id;
  }

  async function getReview(id: number) {
    const { data, error } = await supabase
      .from("submission_reviews")
      .select("released, completed_at")
      .eq("id", id)
      .single();
    if (error || !data) {
      throw new Error(`Failed to load submission review ${id}: ${error?.message ?? "missing"}`);
    }
    return data;
  }
});
