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

// DB-integration test for `get_student_submission_feedback`, which drives the gradebook's
// "feedback available" indicators and the submission page's graded-submissions banner.
//
// The case it exists for: a student is graded on submission #1, then resubmits. #2 becomes active
// and is ungraded, so the gradebook score and "View Submission" link both point at #2, and the
// released feedback on #1 has no path to it from the gradebook.
test.describe("get_student_submission_feedback", () => {
  test.describe.configure({ timeout: 180_000 });

  let classId: number;
  let assignmentId: number;
  let selfReviewRubricId: number;
  let instructor: TestingUser;
  let student: TestingUser;
  let otherStudent: TestingUser;
  let gradedSubmissionId: number;
  let activeSubmissionId: number;

  const RELEASED_GRADE = 77;

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const course = await createClass({ name: `E2E Submission Feedback ${suffix}` });
    classId = course.id;
    instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: `E2E Feedback Instructor ${suffix}`,
      email: `e2e-feedback-instructor-${suffix}@pawtograder.net`
    });
    student = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Feedback Student ${suffix}`,
      email: `e2e-feedback-student-${suffix}@pawtograder.net`
    });
    otherStudent = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E Feedback Other ${suffix}`,
      email: `e2e-feedback-other-${suffix}@pawtograder.net`
    });
    const assignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 1).toISOString(),
      name: `E2E Feedback Assignment ${suffix}`,
      assignment_slug: `e2e-feedback-${suffix}`
    });
    assignmentId = assignment.id;
    selfReviewRubricId = assignment.self_review_rubric_id!;

    const graded = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: classId,
      student_profile_id: student.private_profile_id,
      repositorySuffix: `feedback-graded-${classId}`
    });
    gradedSubmissionId = graded.submission_id;
    await releaseGrading(graded.grading_review_id, RELEASED_GRADE);

    // A later submission becomes active and demotes the graded one.
    const later = await insertPreBakedSubmission({
      assignment_id: assignmentId,
      class_id: classId,
      student_profile_id: student.private_profile_id,
      repositorySuffix: `feedback-later-${classId}`
    });
    activeSubmissionId = later.submission_id;
  });

  test("returns the ungraded active submission and the earlier graded one", async () => {
    const rows = await callAs(student, student.private_profile_id);
    const graded = rows.find((r) => r.submission_id === gradedSubmissionId);
    const active = rows.find((r) => r.submission_id === activeSubmissionId);
    expect(rows).toHaveLength(2);
    expect(active).toMatchObject({ is_active: true, has_released_feedback: false, grading_review_released: false });
    expect(active!.grading_total_score).toBeNull();
    expect(graded).toMatchObject({ is_active: false, has_released_feedback: true, grading_review_released: true });
    expect(Number(graded!.grading_total_score)).toBe(RELEASED_GRADE);
    expect(graded!.grading_released_at).not.toBeNull();
    expect(Number(graded!.assignment_total_points)).toBe(100);
    // Newest first by creation time.
    expect(rows.map((r) => r.submission_id)).toEqual([activeSubmissionId, gradedSubmissionId]);
  });

  test("a released self-review comment is not feedback; a released code-walk comment is", async () => {
    await addReleasedReviewComment(activeSubmissionId, selfReviewRubricId, "self review note");
    let active = (await callAs(student, student.private_profile_id)).find(
      (r) => r.submission_id === activeSubmissionId
    );
    expect(active!.has_released_feedback).toBe(false);

    const { data: codeWalkRubric, error } = await supabase
      .from("rubrics")
      .insert({ class_id: classId, assignment_id: assignmentId, name: "Code walk", review_round: "code-walk" })
      .select("id")
      .single();
    if (error) throw new Error(`Failed to create code-walk rubric: ${error.message}`);
    await addReleasedReviewComment(activeSubmissionId, codeWalkRubric.id, "code walk note");

    active = (await callAs(student, student.private_profile_id)).find((r) => r.submission_id === activeSubmissionId);
    expect(active!.has_released_feedback).toBe(true);
    // Code-walk feedback is not a grading release, so no score comes with it.
    expect(active!.grading_review_released).toBe(false);
    expect(active!.grading_total_score).toBeNull();
  });

  test("an instructor sees the same rows; another student sees none", async () => {
    const asInstructor = await callAs(instructor, student.private_profile_id);
    const asStudent = await callAs(student, student.private_profile_id);
    expect(asInstructor).toEqual(asStudent);

    const asOther = await callAs(otherStudent, student.private_profile_id);
    expect(asOther).toEqual([]);
  });

  test("a self-review comment does not count when its rubric and assignment are hidden from the student", async () => {
    // A separate assignment, so this does not disturb the rows the other tests assert on.
    const suffix = `${Date.now().toString(36)}-hidden`;
    const hidden = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 1).toISOString(),
      name: `E2E Feedback Hidden ${suffix}`,
      assignment_slug: `e2e-feedback-hidden-${suffix}`
    });
    const submission = await insertPreBakedSubmission({
      assignment_id: hidden.id,
      class_id: classId,
      student_profile_id: student.private_profile_id,
      repositorySuffix: `feedback-hidden-${classId}`
    });
    await addReleasedReviewComment(submission.submission_id, hidden.self_review_rubric_id!, "hidden self review");
    const { error: rubricError } = await supabase
      .from("rubrics")
      .update({ is_private: true })
      .eq("id", hidden.self_review_rubric_id!);
    if (rubricError) throw new Error(`Failed to hide rubric: ${rubricError.message}`);
    const { error: archiveError } = await supabase
      .from("assignments")
      .update({ archived_at: new Date().toISOString() })
      .eq("id", hidden.id);
    if (archiveError) throw new Error(`Failed to archive assignment: ${archiveError.message}`);

    const rows = (await callAs(student, student.private_profile_id)).filter((r) => r.assignment_id === hidden.id);
    expect(rows.filter((r) => r.has_released_feedback)).toEqual([]);
  });

  async function callAs(user: TestingUser, profileId: string) {
    const client = await createAuthenticatedClient(user);
    const { data, error } = await client.rpc("get_student_submission_feedback", {
      p_class_id: classId,
      p_student_profile_id: profileId
    });
    if (error) throw new Error(`get_student_submission_feedback failed: ${error.message}`);
    return data ?? [];
  }

  async function releaseGrading(gradingReviewId: number, score: number) {
    const { error } = await supabase
      .from("submission_reviews")
      .update({
        completed_at: new Date().toISOString(),
        completed_by: instructor.private_profile_id,
        released: true,
        total_score: score
      })
      .eq("id", gradingReviewId);
    if (error) throw new Error(`Failed to release grading review ${gradingReviewId}: ${error.message}`);
  }

  async function addReleasedReviewComment(submissionId: number, rubricId: number, text: string) {
    // Submission creation already makes a review per rubric (e.g. the self-review), so reuse it.
    const { data: review, error: reviewError } = await supabase
      .from("submission_reviews")
      .upsert(
        {
          class_id: classId,
          submission_id: submissionId,
          rubric_id: rubricId,
          name: text,
          released: true,
          total_score: 0,
          total_autograde_score: 0,
          tweak: 0
        },
        { onConflict: "submission_id,rubric_id" }
      )
      .select("id")
      .single();
    if (reviewError) throw new Error(`Failed to create review: ${reviewError.message}`);
    const { error } = await supabase.from("submission_comments").insert({
      class_id: classId,
      submission_id: submissionId,
      submission_review_id: review.id,
      author: instructor.private_profile_id,
      comment: text,
      released: true
    });
    if (error) throw new Error(`Failed to create comment: ${error.message}`);
  }
});
