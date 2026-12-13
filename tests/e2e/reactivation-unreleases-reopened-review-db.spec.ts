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
      p_submission_id: a.submission_id
    });
    if (error) {
      throw new Error(`Failed to promote submission ${a.submission_id}: ${error.message}`);
    }
    expect(promoted).toBe("promoted");

    await expectActive(a, b, c, a);
    expect(await reviewAssignmentSubmission(a, b, c)).toBe(a.submission_id);
    expect(await getReview(a.grading_review_id)).toEqual({ completed_at: null, released: false });
    expect(await getReview(b.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    expect(await getReview(c.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });

    // Idempotent: promoting the already-active row changes nothing.
    const { data: again, error: againError } = await supabase.rpc("submission_promote_to_active", {
      p_submission_id: a.submission_id
    });
    expect(againError).toBeNull();
    expect(again).toBe("already_active");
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
    // Conditional, as reactivatePreviousSubmission calls it: the rejected row is the expected active one.
    const { data: promoted, error } = await supabase.rpc("submission_promote_to_active", {
      p_submission_id: c.submission_id,
      p_expected_active_submission_id: rejected.submission_id
    });
    if (error) {
      throw new Error(`Failed to restore submission ${c.submission_id}: ${error.message}`);
    }
    expect(promoted).toBe("promoted");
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

  test("recording a deadline rejection (inactive, NOT-GRADED) leaves the active grade untouched", async () => {
    const { a, b, c } = await threeGradedSubmissions();
    const { data: cRow, error: cError } = await supabase
      .from("submissions")
      .select("profile_id, repository, repository_id")
      .eq("id", c.submission_id)
      .single();
    if (cError || !cRow) {
      throw new Error(`Failed to load submission ${c.submission_id}: ${cError?.message ?? "missing"}`);
    }

    // The insert github-repo-webhook recordRejectedPush makes for a push after the deadline.
    // submissions_insert_hook_optimized demotes nothing for a NOT-GRADED row, so C stays active and
    // no deactivation trigger runs: its grade stays released and the review assignment stays on it.
    const { data: rejected, error } = await supabase
      .from("submissions")
      .insert({
        profile_id: cRow.profile_id,
        assignment_id: assignmentId,
        repository: cRow.repository,
        repository_id: cRow.repository_id,
        sha: `late${studentCounter}${suffix}`
          .replace(/[^a-z0-9]/g, "")
          .padEnd(40, "0")
          .slice(0, 40),
        run_number: 0,
        run_attempt: 0,
        class_id: classId,
        submitted_via: "git",
        is_not_graded: true,
        is_active: false
      })
      .select("id")
      .single();
    if (error || !rejected) {
      throw new Error(`Failed to insert the rejected push: ${error?.message ?? "missing"}`);
    }

    await expectActive(a, b, c, c);
    // Re-read: RETURNING shows the row before the AFTER-INSERT hook links its grading review.
    const { data: rejectedRow } = await supabase
      .from("submissions")
      .select("is_active, grading_review_id")
      .eq("id", rejected.id)
      .single();
    expect(rejectedRow?.is_active).toBe(false);
    // Still provisioned: a NULL grading_review_id is the webhook's incomplete marker.
    expect(rejectedRow?.grading_review_id).not.toBeNull();
    expect(await reviewAssignmentSubmission(a, b, c)).toBe(c.submission_id);
    expect(await getReview(c.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    expect(await getReview(a.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    expect(await getReview(b.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
  });

  test("conditional restore fills an empty slot", async () => {
    const { a, b, c } = await threeGradedSubmissions();
    const { error: demoteError } = await supabase
      .from("submissions")
      .update({ is_active: false })
      .eq("id", c.submission_id);
    if (demoteError) {
      throw new Error(`Failed to deactivate submission ${c.submission_id}: ${demoteError.message}`);
    }
    await expectActive(a, b, c, null);

    // No rejected row to replace: reactivatePreviousSubmission passes the target's own id, which
    // requires that nothing else be active.
    const { data: promoted, error } = await supabase.rpc("submission_promote_to_active", {
      p_submission_id: c.submission_id,
      p_expected_active_submission_id: c.submission_id
    });
    if (error) {
      throw new Error(`Failed to restore submission ${c.submission_id}: ${error.message}`);
    }
    expect(promoted).toBe("promoted");
    await expectActive(a, b, c, c);
  });

  test("conditional restore refuses, without demoting, when a newer submission is already active", async () => {
    const { a, b, c, rejected } = await rejectedPushOnTopOfThree();

    // Another delivery inserts a newer push N after the webhook scanned for a candidate (C) but before
    // it promotes. The insert hook makes N active and demotes the rejected row.
    const newer = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: classId,
      student_profile_id: await ownerOf(c),
      repositorySuffix: `reactivation-${studentCounter}-newer-${classId}`
    });
    await expectActive(a, b, c, newer, newer);
    expect(await reviewAssignmentSubmission(a, b, c, newer)).toBe(newer.submission_id);

    const { data: status, error } = await supabase.rpc("submission_promote_to_active", {
      p_submission_id: c.submission_id,
      p_expected_active_submission_id: rejected.submission_id
    });
    if (error) {
      throw new Error(`Conditional restore of ${c.submission_id} failed: ${error.message}`);
    }
    expect(status).toBe("superseded");

    // N stays active and keeps the review assignment; C's grade is untouched.
    await expectActive(a, b, c, newer, newer);
    const { data: rejectedRow } = await supabase
      .from("submissions")
      .select("is_active")
      .eq("id", rejected.submission_id)
      .single();
    expect(rejectedRow?.is_active).toBe(false);
    expect(await reviewAssignmentSubmission(a, b, c, newer)).toBe(newer.submission_id);
    expect(await getReview(c.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });

    // Requiring an empty slot is refused the same way.
    const { data: emptySlotStatus, error: emptySlotError } = await supabase.rpc("submission_promote_to_active", {
      p_submission_id: c.submission_id,
      p_expected_active_submission_id: c.submission_id
    });
    expect(emptySlotError).toBeNull();
    expect(emptySlotStatus).toBe("superseded");
    await expectActive(a, b, c, newer, newer);

    // Unconditional (the force-push revert) still replaces it.
    const { data: forced, error: forcedError } = await supabase.rpc("submission_promote_to_active", {
      p_submission_id: c.submission_id
    });
    expect(forcedError).toBeNull();
    expect(forced).toBe("promoted");
    await expectActive(a, b, c, c, newer);
    expect(await reviewAssignmentSubmission(a, b, c, newer)).toBe(c.submission_id);
  });

  test("an incomplete submission (NULL grading_review_id) is not promotable", async () => {
    const { a, b, c } = await threeGradedSubmissions();
    // The push-direct incomplete marker: cleanup nulled the review link and did not finish.
    const { error: markError } = await supabase
      .from("submissions")
      .update({ grading_review_id: null })
      .eq("id", b.submission_id);
    if (markError) {
      throw new Error(`Failed to mark submission ${b.submission_id} incomplete: ${markError.message}`);
    }

    for (const expected of [undefined, c.submission_id]) {
      const { data: status, error } = await supabase.rpc("submission_promote_to_active", {
        p_submission_id: b.submission_id,
        ...(expected === undefined ? {} : { p_expected_active_submission_id: expected })
      });
      expect(error).toBeNull();
      expect(status).toBe("not_promotable");
      // Nothing was demoted.
      await expectActive(a, b, c, c);
    }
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
      p_submission_id: c.submission_id
    });
    if (error) {
      throw new Error(`Failed to restore submission ${c.submission_id}: ${error.message}`);
    }
    expect(promoted).toBe("promoted");
    await expectActive(a, b, c, c, rejected);
    expect(await getReview(c.grading_review_id)).toEqual({ completed_at: null, released: true });
  });

  test("submission_promote_to_active is not callable by signed-in users", async () => {
    const { a, b, c } = await threeGradedSubmissions();

    const instructorClient = await createAuthenticatedClient(instructor);
    const { data, error } = await instructorClient.rpc("submission_promote_to_active", {
      p_submission_id: a.submission_id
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
    const rejected = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: classId,
      student_profile_id: await ownerOf(c),
      repositorySuffix: `reactivation-${studentCounter}-rejected-${classId}`
    });
    await expectActive(a, b, c, rejected, rejected);
    expect(await reviewAssignmentSubmission(a, b, c, rejected)).toBe(rejected.submission_id);
    expect(await getReview(c.grading_review_id)).toMatchObject({ released: true, completed_at: expect.any(String) });
    return { a, b, c, rejected };
  }

  async function ownerOf(submission: Submission): Promise<string> {
    const { data, error } = await supabase
      .from("submissions")
      .select("profile_id")
      .eq("id", submission.submission_id)
      .single();
    if (error || !data?.profile_id) {
      throw new Error(
        `Failed to load the owner of submission ${submission.submission_id}: ${error?.message ?? "null"}`
      );
    }
    return data.profile_id;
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
