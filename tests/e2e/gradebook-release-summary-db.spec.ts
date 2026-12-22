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

/**
 * gradebook_assignment_release_summary (20261222170100), review on #809 items 9 and 10: counts are
 * per review round, and only enrolled students count (not staff test submissions, not disabled
 * students).
 */
test.describe("gradebook_assignment_release_summary", () => {
  test.describe.configure({ timeout: 120_000 });

  let classId: number;
  let assignmentId: number;
  let selfReviewRubricId: number;
  let instructor: TestingUser;
  let students: TestingUser[];

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    classId = (await createClass({ name: `E2E Release Summary ${suffix}` })).id;
    instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: `E2E Release Summary Instructor ${suffix}`,
      email: `e2e-release-summary-instructor-${suffix}@pawtograder.net`
    });
    students = [];
    for (const n of [1, 2, 3]) {
      students.push(
        await createUserInClass({
          role: "student",
          class_id: classId,
          name: `E2E Release Summary Student ${n} ${suffix}`,
          email: `e2e-release-summary-student-${n}-${suffix}@pawtograder.net`
        })
      );
    }
    const assignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), -1).toISOString(),
      name: `E2E Release Summary HW ${suffix}`,
      assignment_slug: `e2e-release-summary-${suffix}`
    });
    assignmentId = assignment.id;
    const { data: a, error: aError } = await supabase
      .from("assignments")
      .select("self_review_rubric_id")
      .eq("id", assignmentId)
      .single();
    if (aError || !a?.self_review_rubric_id) throw new Error(`No self-review rubric: ${aError?.message}`);
    selfReviewRubricId = a.self_review_rubric_id;

    // Student 1: grading review released, self-review unreleased.
    // Student 2: grading review and self-review unreleased.
    // Student 3: grading review unreleased, then disabled (dropped).
    // Instructor: a test submission with an unreleased grading review.
    const submit = async (profileId: string, n: string) =>
      insertPreBakedSubmission({
        assignment_id: assignmentId,
        class_id: classId,
        student_profile_id: profileId,
        repositorySuffix: `release-summary-${n}-${classId}`
      });
    const s1 = await submit(students[0].private_profile_id, "s1");
    await submit(students[1].private_profile_id, "s2");
    await submit(students[2].private_profile_id, "s3");
    await submit(instructor.private_profile_id, "staff");

    expect(
      (await supabase.from("submission_reviews").update({ released: true }).eq("id", s1.grading_review_id)).error
    ).toBeNull();
    // The submission insert hook creates an unreleased self-review for every submission.
    const { data: selfReviews, error: selfReviewError } = await supabase
      .from("submission_reviews")
      .select("released")
      .eq("submission_id", s1.submission_id)
      .eq("rubric_id", selfReviewRubricId);
    expect(selfReviewError).toBeNull();
    expect(selfReviews).toEqual([{ released: false }]);
    expect(
      (
        await supabase
          .from("user_roles")
          .update({ disabled: true })
          .eq("class_id", classId)
          .eq("private_profile_id", students[2].private_profile_id)
      ).error
    ).toBeNull();
  });

  test("counts enrolled students per review round", async () => {
    const client = await createAuthenticatedClient(instructor);
    const { data, error } = await client.rpc("gradebook_assignment_release_summary", { p_class_id: classId });
    expect(error).toBeNull();
    const rows = (data ?? []).filter((r) => r.assignment_id === assignmentId);
    const byRound = Object.fromEntries(rows.map((r) => [r.review_round, r]));
    // Students 1 and 2 only: the disabled student and the instructor's test submission are left out.
    expect(byRound["grading-review"]).toMatchObject({ graded_count: 2, released_count: 1 });
    // The self-review round is reported on its own: students 1 and 2, neither released.
    expect(byRound["self-review"]).toMatchObject({ graded_count: 2, released_count: 0 });
  });
});
