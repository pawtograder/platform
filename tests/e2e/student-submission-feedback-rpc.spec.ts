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

// Shared reviews are unique by (submission_id, rubric_id) only among rows with no
// review_owner_profile_id (a partial unique index, since PrairieTest exam self-reviews are one per
// student). PostgREST's on_conflict cannot name that predicate, so update the shared review if it
// exists and insert it otherwise.
async function upsertSharedReview(review: {
  class_id: number;
  submission_id: number;
  rubric_id: number;
  name: string;
  released: boolean;
}): Promise<{ id: number }> {
  const { data: existing, error: findError } = await supabase
    .from("submission_reviews")
    .select("id")
    .eq("submission_id", review.submission_id)
    .eq("rubric_id", review.rubric_id)
    .is("review_owner_profile_id", null)
    .maybeSingle();
  if (findError) throw new Error(`Failed to look up review: ${findError.message}`);
  const write = existing
    ? supabase.from("submission_reviews").update(review).eq("id", existing.id)
    : supabase.from("submission_reviews").insert({ ...review, total_score: 0, total_autograde_score: 0, tweak: 0 });
  const { data, error } = await write.select("id").single();
  if (error) throw new Error(`Failed to write review: ${error.message}`);
  return data;
}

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

  test("a group submission's page also lists the viewer's earlier individual submissions, not a partner's", async () => {
    // The student was graded on an individual submission, then joined a group with a partner who
    // also had an individual submission. Its own assignment and users, so the rows above are untouched.
    const suffix = `${Date.now().toString(36)}-group`;
    const groupAssignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 1).toISOString(),
      name: `E2E Feedback Group ${suffix}`,
      assignment_slug: `e2e-feedback-group-${suffix}`
    });
    const [soloStudent, partner] = await Promise.all(
      ["solo", "partner"].map((who) =>
        createUserInClass({
          role: "student",
          class_id: classId,
          name: `E2E Feedback ${who} ${suffix}`,
          email: `e2e-feedback-${who}-${suffix}@pawtograder.net`
        })
      )
    );
    const soloIndividual = await insertPreBakedSubmission({
      assignment_id: groupAssignment.id,
      class_id: classId,
      student_profile_id: soloStudent.private_profile_id,
      repositorySuffix: `feedback-solo-${classId}`
    });
    await releaseGrading(soloIndividual.grading_review_id, 55);
    const partnerIndividual = await insertPreBakedSubmission({
      assignment_id: groupAssignment.id,
      class_id: classId,
      student_profile_id: partner.private_profile_id,
      repositorySuffix: `feedback-partner-${classId}`
    });
    await releaseGrading(partnerIndividual.grading_review_id, 66);

    const { data: group, error: groupError } = await supabase
      .from("assignment_groups")
      .insert({ assignment_id: groupAssignment.id, class_id: classId, name: `fb${suffix.slice(0, 8)}` })
      .select("id")
      .single();
    if (groupError) throw new Error(`Failed to create group: ${groupError.message}`);
    const { error: membersError } = await supabase.from("assignment_groups_members").insert(
      [soloStudent, partner].map((m) => ({
        assignment_group_id: group.id,
        assignment_id: groupAssignment.id,
        class_id: classId,
        profile_id: m.private_profile_id,
        added_by: instructor.private_profile_id
      }))
    );
    if (membersError) throw new Error(`Failed to add group members: ${membersError.message}`);
    const groupSubmission = await insertPreBakedSubmission({
      assignment_id: groupAssignment.id,
      class_id: classId,
      assignment_group_id: group.id,
      repositorySuffix: `feedback-group-${classId}`
    });

    // What the submission page asks for when a student views their group submission.
    const viewerRows = await callAs(soloStudent, soloStudent.private_profile_id, {
      p_assignment_id: groupAssignment.id,
      p_assignment_group_id: group.id
    });
    expect(new Set(viewerRows.map((r) => r.submission_id))).toEqual(
      new Set([groupSubmission.submission_id, soloIndividual.submission_id])
    );
    expect(viewerRows.find((r) => r.submission_id === groupSubmission.submission_id)?.is_active).toBe(true);

    // Staff viewing the group submission pass the group only: the group's rows, no one's individual ones.
    const staffRows = await callAs(instructor, null, {
      p_assignment_id: groupAssignment.id,
      p_assignment_group_id: group.id
    });
    expect(staffRows.map((r) => r.submission_id)).toEqual([groupSubmission.submission_id]);
  });

  test.describe("a released comment whose review is still unreleased", () => {
    // Staff can release one comment on a code walk while leaving the review itself unreleased.
    // Comment RLS shows the comment to the student; submission_reviews RLS hides the review. The
    // earlier, inactive submission has no other feedback, so it is listed only if the comment counts.
    async function setUp(label: string, rubricOptions: { is_private?: boolean } = {}) {
      const suffix = `${Date.now().toString(36)}-${label}`;
      const assignment = await insertAssignment({
        class_id: classId,
        due_date: addDays(new Date(), 1).toISOString(),
        name: `E2E Feedback ${label} ${suffix}`,
        assignment_slug: `e2e-feedback-${label}-${suffix}`
      });
      const earlier = await insertPreBakedSubmission({
        assignment_id: assignment.id,
        class_id: classId,
        student_profile_id: student.private_profile_id,
        repositorySuffix: `feedback-${label}-earlier-${classId}`
      });
      await insertPreBakedSubmission({
        assignment_id: assignment.id,
        class_id: classId,
        student_profile_id: student.private_profile_id,
        repositorySuffix: `feedback-${label}-later-${classId}`
      });
      const { data: rubric, error } = await supabase
        .from("rubrics")
        .insert({
          class_id: classId,
          assignment_id: assignment.id,
          name: `Code walk ${label}`,
          review_round: "code-walk",
          ...rubricOptions
        })
        .select("id")
        .single();
      if (error) throw new Error(`Failed to create code-walk rubric: ${error.message}`);
      return { assignmentId: assignment.id, submissionId: earlier.submission_id, rubricId: rubric.id };
    }

    test("counts as feedback, without a grading release", async () => {
      const { assignmentId: aId, submissionId, rubricId } = await setUp("unreleased-review");
      const reviewId = await addReleasedReviewComment(submissionId, rubricId, "code walk note", {
        reviewReleased: false
      });
      await addReleasedFileComment(submissionId, reviewId, "code walk file note");

      // Precondition: the student cannot read the parent review, so the fallback is what counts it.
      const studentClient = await createAuthenticatedClient(student);
      const { data: visibleReviews, error } = await studentClient
        .from("submission_reviews")
        .select("id")
        .eq("id", reviewId);
      if (error) throw new Error(`Failed to read reviews as student: ${error.message}`);
      expect(visibleReviews).toEqual([]);

      const rows = (await callAs(student, student.private_profile_id)).filter((r) => r.assignment_id === aId);
      const earlier = rows.find((r) => r.submission_id === submissionId);
      expect(earlier).toMatchObject({
        is_active: false,
        has_released_feedback: true,
        grading_review_released: false,
        grading_total_score: null
      });
    });

    test("does not count on a private rubric", async () => {
      const { assignmentId: aId, submissionId, rubricId } = await setUp("private-rubric", { is_private: true });
      await addReleasedReviewComment(submissionId, rubricId, "private code walk note", { reviewReleased: false });

      const rows = (await callAs(student, student.private_profile_id)).filter((r) => r.assignment_id === aId);
      expect(rows.find((r) => r.submission_id === submissionId)).toBeUndefined();
      expect(rows.filter((r) => r.has_released_feedback)).toEqual([]);
    });

    test("submission_review_rubric_id_for_released_comment returns NULL unless a comment on the review is released", async () => {
      const { submissionId, rubricId } = await setUp("helper");
      // Adding the rubric already created a review for this submission; make sure it is unreleased.
      const review = await upsertSharedReview({
        class_id: classId,
        submission_id: submissionId,
        rubric_id: rubricId,
        name: "unreleased code walk",
        released: false
      });

      const lookup = async (user: TestingUser, submission: number) => {
        const client = await createAuthenticatedClient(user);
        const { data, error } = await client.rpc("submission_review_rubric_id_for_released_comment", {
          p_submission_review_id: review.id,
          p_submission_id: submission
        });
        if (error) throw new Error(`submission_review_rubric_id_for_released_comment failed: ${error.message}`);
        return data;
      };

      // Unreleased review, no released comments: nothing for the owning student.
      expect(await lookup(student, submissionId)).toBeNull();
      // An unreleased comment does not change that.
      const { error: draftError } = await supabase.from("submission_comments").insert({
        class_id: classId,
        submission_id: submissionId,
        submission_review_id: review.id,
        author: instructor.private_profile_id,
        comment: "draft",
        released: false
      });
      if (draftError) throw new Error(`Failed to create draft comment: ${draftError.message}`);
      expect(await lookup(student, submissionId)).toBeNull();
      // Staff always get it.
      expect(await lookup(instructor, submissionId)).toBe(rubricId);

      const { error: releaseError } = await supabase.from("submission_comments").insert({
        class_id: classId,
        submission_id: submissionId,
        submission_review_id: review.id,
        author: instructor.private_profile_id,
        comment: "released",
        released: true
      });
      if (releaseError) throw new Error(`Failed to create released comment: ${releaseError.message}`);
      expect(await lookup(student, submissionId)).toBe(rubricId);
      // Another student, or a mismatched submission id, still gets nothing.
      expect(await lookup(otherStudent, submissionId)).toBeNull();
      expect(await lookup(student, activeSubmissionId)).toBeNull();
    });
  });

  async function callAs(
    user: TestingUser,
    profileId: string | null,
    extra: { p_assignment_id?: number; p_assignment_group_id?: number } = {}
  ) {
    const client = await createAuthenticatedClient(user);
    const { data, error } = await client.rpc("get_student_submission_feedback", {
      p_class_id: classId,
      ...(profileId ? { p_student_profile_id: profileId } : {}),
      ...extra
    });
    if (error) throw new Error(`get_student_submission_feedback failed: ${error.message}`);
    return data ?? [];
  }

  async function releaseGrading(gradingReviewId: number, score: number) {
    // Set tweak relative to the recomputed baseline (e.g. pre-baked autograder points) so
    // score recomputation triggers on completion/release preserve the exact target score.
    const { error: baseErr } = await supabase.from("submission_reviews").update({ tweak: 0 }).eq("id", gradingReviewId);
    if (baseErr) throw new Error(`Failed to initialize score for review ${gradingReviewId}: ${baseErr.message}`);
    const { data: baseRow, error: readErr } = await supabase
      .from("submission_reviews")
      .select("total_score")
      .eq("id", gradingReviewId)
      .single();
    if (readErr || !baseRow) {
      throw new Error(
        `Failed to read baseline score for review ${gradingReviewId}: ${readErr?.message ?? "missing row"}`
      );
    }
    const tweak = Math.round((score - Number(baseRow.total_score ?? 0)) * 1e6) / 1e6;
    const { error } = await supabase
      .from("submission_reviews")
      .update({
        completed_at: new Date().toISOString(),
        completed_by: instructor.private_profile_id,
        released: true,
        tweak
      })
      .eq("id", gradingReviewId);
    if (error) throw new Error(`Failed to release grading review ${gradingReviewId}: ${error.message}`);
  }

  async function addReleasedReviewComment(
    submissionId: number,
    rubricId: number,
    text: string,
    { reviewReleased = true }: { reviewReleased?: boolean } = {}
  ) {
    // Submission creation already makes a review per rubric (e.g. the self-review), so reuse it.
    const review = await upsertSharedReview({
      class_id: classId,
      submission_id: submissionId,
      rubric_id: rubricId,
      name: text,
      released: reviewReleased
    });
    const { error } = await supabase.from("submission_comments").insert({
      class_id: classId,
      submission_id: submissionId,
      submission_review_id: review.id,
      author: instructor.private_profile_id,
      comment: text,
      released: true
    });
    if (error) throw new Error(`Failed to create comment: ${error.message}`);
    return review.id;
  }

  async function addReleasedFileComment(submissionId: number, reviewId: number, text: string) {
    const { data: file, error: fileError } = await supabase
      .from("submission_files")
      .select("id")
      .eq("submission_id", submissionId)
      .limit(1)
      .single();
    if (fileError) throw new Error(`Failed to find a submission file: ${fileError.message}`);
    const { error } = await supabase.from("submission_file_comments").insert({
      class_id: classId,
      submission_id: submissionId,
      submission_file_id: file.id,
      submission_review_id: reviewId,
      author: instructor.private_profile_id,
      comment: text,
      line: 1,
      released: true
    });
    if (error) throw new Error(`Failed to create file comment: ${error.message}`);
  }
});
