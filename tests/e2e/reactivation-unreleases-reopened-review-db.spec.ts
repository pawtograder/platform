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

// Reactivating an older submission moves the grader's review assignment onto it and reopens
// its grading review (completed_at cleared). The review used to stay released, so the student
// kept seeing a total that staff were regrading; the student lists show any released grading
// total (PR #1494). The deactivation trigger now unreleases the reopened grading review.
test.describe("reactivation unreleases the reopened grading review", () => {
  test.describe.configure({ timeout: 180_000 });

  let classId: number;
  let assignmentId: number;
  let gradingRubricId: number;
  let instructor: TestingUser;
  let student: TestingUser;

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const course = await createClass({ name: `E2E Reactivation Unrelease ${suffix}` });
    classId = course.id;
    instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: `E2E Reactivation Instructor ${suffix}`,
      email: `e2e-reactivation-instructor-${suffix}@pawtograder.net`
    });
    student = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Reactivation Student ${suffix}`,
      email: `e2e-reactivation-student-${suffix}@pawtograder.net`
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

  test("reopened grading review is unreleased; a review that is not reopened keeps its release", async () => {
    const older = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: classId,
      student_profile_id: student.private_profile_id,
      repositorySuffix: `reactivation-older-${classId}`
    });
    await completeAndRelease(older.grading_review_id, 70);

    const latest = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: classId,
      student_profile_id: student.private_profile_id,
      repositorySuffix: `reactivation-latest-${classId}`
    });
    await completeAndRelease(latest.grading_review_id, 90);

    // The grader's assignment is on the latest (active) submission; reactivating the older one
    // moves it there and reopens the older submission's grading review.
    const { error: raError } = await supabase.from("review_assignments").insert({
      assignee_profile_id: instructor.private_profile_id,
      assignment_id: assignmentId,
      class_id: classId,
      due_date: addDays(new Date(), 1).toISOString(),
      rubric_id: gradingRubricId,
      submission_id: latest.submission_id,
      submission_review_id: latest.grading_review_id
    });
    if (raError) {
      throw new Error(`Failed to create review assignment: ${raError.message}`);
    }

    const instructorClient = await createAuthenticatedClient(instructor);
    const { data: activated, error: activateError } = await instructorClient.rpc("submission_set_active", {
      _submission_id: older.submission_id
    });
    if (activateError) {
      throw new Error(`Failed to activate submission ${older.submission_id}: ${activateError.message}`);
    }
    expect(activated).toBe(true);

    const reopened = await getReview(older.grading_review_id);
    expect(reopened.completed_at).toBeNull();
    expect(reopened.released).toBe(false);

    // The deactivated submission's review was not reopened, so its release is untouched.
    const left = await getReview(latest.grading_review_id);
    expect(left.released).toBe(true);
    expect(left.completed_at).not.toBeNull();
  });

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
