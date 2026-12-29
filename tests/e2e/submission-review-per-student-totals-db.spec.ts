/**
 * DB-level coverage for per_student_grading_totals in public._submission_review_recompute_scores,
 * and for the recompute triggers added alongside it (20261213120100).
 *
 * The incident: a CS 3100 assignment (no groups) had a deduct-from-total part set to "Individual
 * grading". The per-student slice was built only from (student, criterion) pairs that had
 * comments, so an uncommented criterion counted 0 instead of its full total_points. The gradebook
 * prefers per_student_grading_totals over total_score, so every student's grade was exactly that
 * part's points low while the submission page (total_score) looked right.
 *
 * The invariant pinned here: on a submission without a group, the one student's per-student line
 * equals total_score. On a group submission, a student with no deductions on an individual part
 * keeps its full points.
 *
 * Lives at tests/e2e/ root, NOT in a subdirectory, so playwright.config.ts's testIgnore does not
 * skip it.
 */
import { test, expect } from "../global-setup";
import { addDays } from "date-fns";
import {
  createClass,
  createUsersInClass,
  insertAssignment,
  insertPreBakedSubmission,
  supabase,
  TestingUser
} from "./TestingUtils";
import type { Assignment, Course } from "@/utils/supabase/DatabaseTypes";

type ReviewRow = {
  total_score: number | null;
  per_student_grading_totals: Record<string, number> | null;
};

async function readReview(reviewId: number): Promise<ReviewRow> {
  const { data, error } = await supabase
    .from("submission_reviews")
    .select("total_score, per_student_grading_totals")
    .eq("id", reviewId)
    .single();
  if (error) throw new Error(`readReview failed: ${error.message}`);
  return data as unknown as ReviewRow;
}

/** Writing tweak fires submission_review_tweak_recalculate_total_score, i.e. a plain recompute. */
async function recompute(reviewId: number): Promise<ReviewRow> {
  const { error } = await supabase.from("submission_reviews").update({ tweak: 0 }).eq("id", reviewId);
  if (error) throw new Error(`recompute failed: ${error.message}`);
  return readReview(reviewId);
}

async function kickGradebookWorker(): Promise<void> {
  try {
    await supabase.rpc("invoke_gradebook_recalculation_background_task");
  } catch (error) {
    console.warn("Failed to invoke gradebook recalculation background RPC:", error);
  }
  const edgeSecret = process.env.EDGE_FUNCTION_SECRET || process.env.EDGE_FUNCTION_SECRET_OVERRIDE;
  if (edgeSecret) {
    await supabase.functions
      .invoke("gradebook-column-recalculate", { headers: { "x-edge-function-secret": edgeSecret } })
      .catch((error) => console.warn("Failed to invoke gradebook recalculation edge function:", error));
  }
}

/** The student's private gradebook cell for the assignment's auto-created column. */
async function readAssignmentCell(assignment: Assignment, studentProfileId: string): Promise<number | null> {
  const { data: column, error: columnError } = await supabase
    .from("gradebook_columns")
    .select("id")
    .eq("class_id", assignment.class_id)
    .eq("slug", `assignment-${assignment.slug}`)
    .single();
  if (columnError) throw new Error(`gradebook column lookup failed: ${columnError.message}`);
  const { data, error } = await supabase
    .from("gradebook_column_students")
    .select("score, score_override")
    .eq("gradebook_column_id", column.id)
    .eq("student_id", studentProfileId)
    .eq("is_private", true)
    .single();
  if (error) throw new Error(`gradebook cell lookup failed: ${error.message}`);
  const value = data.score_override ?? data.score;
  return value === null ? null : Number(value);
}

/** Adds a part with one deduct-from-total criterion and one check; returns the check id. */
async function addDeductPart(
  assignment: Assignment,
  opts: {
    name: string;
    mode: "is_individual_grading" | "is_assign_to_student" | "standard";
    total: number;
    checkPoints: number;
  }
): Promise<{ partId: number; checkId: number }> {
  const rubric_id = assignment.grading_rubric_id!;
  const { data: part, error: partError } = await supabase
    .from("rubric_parts")
    .insert({
      class_id: assignment.class_id,
      assignment_id: assignment.id,
      rubric_id,
      name: opts.name,
      ordinal: 10,
      is_individual_grading: opts.mode === "is_individual_grading",
      is_assign_to_student: opts.mode === "is_assign_to_student"
    })
    .select("id")
    .single();
  if (partError) throw new Error(`part insert failed: ${partError.message}`);
  const { data: criterion, error: criterionError } = await supabase
    .from("rubric_criteria")
    .insert({
      class_id: assignment.class_id,
      assignment_id: assignment.id,
      rubric_id,
      rubric_part_id: part.id,
      name: `${opts.name} criterion`,
      ordinal: 0,
      total_points: opts.total,
      is_additive: false
    })
    .select("id")
    .single();
  if (criterionError) throw new Error(`criterion insert failed: ${criterionError.message}`);
  const { data: check, error: checkError } = await supabase
    .from("rubric_checks")
    .insert({
      class_id: assignment.class_id,
      assignment_id: assignment.id,
      rubric_id,
      rubric_criteria_id: criterion.id,
      name: `${opts.name} deduction`,
      ordinal: 0,
      points: opts.checkPoints,
      is_annotation: false,
      is_comment_required: false,
      is_required: false
    })
    .select("id")
    .single();
  if (checkError) throw new Error(`check insert failed: ${checkError.message}`);
  return { partId: part.id, checkId: check.id };
}

test.describe("per_student_grading_totals — submission without a group", () => {
  test.describe.configure({ mode: "serial" });

  let course: Course;
  let student: TestingUser;
  let instructor: TestingUser;
  let assignment: Assignment;
  let submissionId: number;
  let reviewId: number;
  let individualCheckId: number;

  test("setup: an individual assignment whose rubric has individual and assign-to-student parts", async () => {
    course = await createClass();
    [student, instructor] = await createUsersInClass([
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "instructor", useMagicLink: false }
    ]);
    assignment = await insertAssignment({
      due_date: addDays(new Date(), 7).toUTCString(),
      class_id: course.id,
      name: "Per-student totals, no group",
      group_config: "individual"
    });
    ({ checkId: individualCheckId } = await addDeductPart(assignment, {
      name: "Design",
      mode: "is_individual_grading",
      total: 8,
      checkPoints: 2
    }));
    await addDeductPart(assignment, { name: "Owned", mode: "is_assign_to_student", total: 5, checkPoints: 1 });

    const submission = await insertPreBakedSubmission({
      student_profile_id: student.private_profile_id,
      assignment_id: assignment.id,
      class_id: course.id
    });
    submissionId = submission.submission_id;
    reviewId = submission.grading_review_id;
    expect(reviewId).toBeGreaterThan(0);
  });

  test("completing a review nobody wrote to stores full credit without any other write", async () => {
    // submissions_after_insert_hook creates the review with total_score 0 and no per-student
    // lines. Before 20261213120100 recomputed on completion, a grader who completed it untouched
    // left the student at 0.
    const untouched = await readReview(reviewId);
    expect(untouched.per_student_grading_totals ?? {}).not.toHaveProperty(student.private_profile_id);

    const { error } = await supabase
      .from("submission_reviews")
      .update({ completed_at: new Date().toISOString(), completed_by: instructor.private_profile_id })
      .eq("id", reviewId);
    expect(error).toBeNull();

    const completed = await readReview(reviewId);
    // 8 (individual part) + 5 (assign-to-student part), plus whatever the default rubric awards.
    expect(Number(completed.total_score)).toBeGreaterThanOrEqual(13);
    expect(Number(completed.per_student_grading_totals![student.private_profile_id])).toBe(
      Number(completed.total_score)
    );
  });

  test("uncommented deduct-from-total parts count in full, so the student's line equals total_score", async () => {
    // Before the fix the line was total_score - 8 - 5: the individual part had no comment row,
    // and the unassigned assign-to-student part belonged to nobody.
    const review = await recompute(reviewId);
    expect(review.per_student_grading_totals).not.toBeNull();
    expect(Number(review.per_student_grading_totals![student.private_profile_id])).toBe(Number(review.total_score));
  });

  test("a check on an individual part with no target is attributed to the submitter", async () => {
    const before = await recompute(reviewId);
    const { data: comment, error } = await supabase
      .from("submission_comments")
      .insert({
        submission_id: submissionId,
        submission_review_id: reviewId,
        author: instructor.private_profile_id,
        class_id: course.id,
        rubric_check_id: individualCheckId,
        points: 2,
        comment: "Extra public method",
        released: false
      })
      .select("target_student_profile_id")
      .single();
    // Before the fix enforce_rubric_comment_target_student raised here, so no grader could apply
    // any check on this part.
    expect(error).toBeNull();
    expect(comment!.target_student_profile_id).toBe(student.private_profile_id);

    const after = await readReview(reviewId);
    expect(Number(after.total_score)).toBe(Number(before.total_score) - 2);
    expect(Number(after.per_student_grading_totals![student.private_profile_id])).toBe(Number(after.total_score));
  });

  test("lowering assignments.total_points re-caps reviews on a capping rubric", async () => {
    const { error: capError } = await supabase
      .from("rubrics")
      .update({ cap_score_to_assignment_points: true })
      .eq("id", assignment.grading_rubric_id!);
    expect(capError).toBeNull();
    const uncapped = Number((await recompute(reviewId)).total_score);
    expect(uncapped).toBeGreaterThan(5);

    // Each supabase-js call is its own transaction, so the deferred trigger has fired by the read.
    const { error } = await supabase.from("assignments").update({ total_points: 5 }).eq("id", assignment.id);
    expect(error).toBeNull();
    const capped = await readReview(reviewId);
    expect(Number(capped.total_score)).toBe(5);
    expect(Number(capped.per_student_grading_totals![student.private_profile_id])).toBe(5);
  });
});

test.describe("per_student_grading_totals — group submission", () => {
  test.describe.configure({ mode: "serial" });

  let course: Course;
  let alice: TestingUser;
  let bob: TestingUser;
  let carol: TestingUser;
  let instructor: TestingUser;
  let assignment: Assignment;
  let groupId: number;
  let submissionId: number;
  let reviewId: number;
  let individualCheckId: number;

  test("setup: a two-person group graded with an individual deduct-from-total part", async () => {
    course = await createClass();
    [alice, bob, carol, instructor] = await createUsersInClass([
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "instructor", useMagicLink: false }
    ]);
    assignment = await insertAssignment({
      due_date: addDays(new Date(), 7).toUTCString(),
      class_id: course.id,
      name: "Per-student totals, group",
      group_config: "groups"
    });
    ({ checkId: individualCheckId } = await addDeductPart(assignment, {
      name: "Reflection",
      mode: "is_individual_grading",
      total: 8,
      checkPoints: 3
    }));

    const { data: group, error: groupError } = await supabase
      .from("assignment_groups")
      .insert({ class_id: course.id, assignment_id: assignment.id, name: `pst${Date.now().toString(36)}` })
      .select("id")
      .single();
    expect(groupError).toBeNull();
    groupId = group!.id;
    const { error: membersError } = await supabase.from("assignment_groups_members").insert(
      [alice, bob].map((m) => ({
        class_id: course.id,
        assignment_id: assignment.id,
        assignment_group_id: groupId,
        profile_id: m.private_profile_id,
        added_by: instructor.private_profile_id
      }))
    );
    expect(membersError).toBeNull();

    const submission = await insertPreBakedSubmission({
      assignment_group_id: groupId,
      assignment_id: assignment.id,
      class_id: course.id
    });
    submissionId = submission.submission_id;
    reviewId = submission.grading_review_id;
    expect(reviewId).toBeGreaterThan(0);
  });

  test("only the targeted student loses points; the other keeps the uncommented criterion in full", async () => {
    const { error } = await supabase.from("submission_comments").insert({
      submission_id: submissionId,
      submission_review_id: reviewId,
      author: instructor.private_profile_id,
      class_id: course.id,
      rubric_check_id: individualCheckId,
      target_student_profile_id: alice.private_profile_id,
      points: 3,
      comment: "Reflection missing a section",
      released: false
    });
    expect(error).toBeNull();

    const review = await recompute(reviewId);
    const lines = review.per_student_grading_totals!;
    // Before the fix bob, with no comment on the criterion, got 0 of its 8 points: 5 BELOW alice.
    expect(Number(lines[bob.private_profile_id]) - Number(lines[alice.private_profile_id])).toBe(3);
  });

  test("a student who joins the group gets a line without any grading write", async () => {
    const before = await readReview(reviewId);
    expect(before.per_student_grading_totals![carol.private_profile_id]).toBeUndefined();

    const { error } = await supabase.from("assignment_groups_members").insert({
      class_id: course.id,
      assignment_id: assignment.id,
      assignment_group_id: groupId,
      profile_id: carol.private_profile_id,
      added_by: instructor.private_profile_id
    });
    expect(error).toBeNull();

    const after = await readReview(reviewId);
    const lines = after.per_student_grading_totals!;
    expect(Number(lines[carol.private_profile_id])).toBe(Number(lines[bob.private_profile_id]));
  });

  test("a student who leaves the group loses their line and their gradebook cell", async () => {
    test.setTimeout(180_000);
    const line = Number((await readReview(reviewId)).per_student_grading_totals![carol.private_profile_id]);
    await expect(async () => {
      await kickGradebookWorker();
      expect(await readAssignmentCell(assignment, carol.private_profile_id)).toBe(line);
    }).toPass({ timeout: 60_000 });

    const { error } = await supabase
      .from("assignment_groups_members")
      .delete()
      .eq("assignment_group_id", groupId)
      .eq("profile_id", carol.private_profile_id);
    expect(error).toBeNull();

    const after = await readReview(reviewId);
    expect(after.per_student_grading_totals![carol.private_profile_id]).toBeUndefined();

    // The review UPDATE enqueues gradebook rows by joining the current members, which no longer
    // include carol; the membership trigger enqueues her row itself. Without it her cell kept the
    // group's grade.
    await expect(async () => {
      await kickGradebookWorker();
      expect(await readAssignmentCell(assignment, carol.private_profile_id)).not.toBe(line);
    }).toPass({ timeout: 60_000 });
  });
});

test.describe("exam rubric sync recomputes graded reviews when it changes a criterion total", () => {
  test.describe.configure({ mode: "serial" });

  test("adding a check to a graded exam criterion raises its cap on re-sync", async () => {
    const course = await createClass();
    const [student, instructor] = await createUsersInClass([
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "instructor", useMagicLink: false }
    ]);
    const assignment = await insertAssignment({
      class_id: course.id,
      name: "Exam sync recompute",
      assignment_type: "exam",
      due_date: addDays(new Date(), 7).toISOString()
    });
    const rubricId = assignment.grading_rubric_id as number;

    const { data: examId, error: examErr } = await supabase.rpc("exam_create", {
      p_assignment_id: assignment.id,
      p_source_type: "pdf",
      p_num_pages: 1
    });
    expect(examErr).toBeNull();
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
          points: 10
        }
      ],
      p_regions: []
    });
    expect(structErr).toBeNull();
    const sync = () =>
      supabase.rpc("exam_sync_rubric_from_questions", { p_exam_id: examId as number, p_rubric_id: rubricId });
    expect((await sync()).error).toBeNull();

    const { data: criterion } = await supabase
      .from("rubric_criteria")
      .select("id, total_points")
      .eq("rubric_id", rubricId)
      .not("exam_question_id", "is", null)
      .single();
    expect(Number(criterion!.total_points)).toBe(10);
    const { data: generated } = await supabase
      .from("rubric_checks")
      .select("id")
      .eq("rubric_criteria_id", criterion!.id)
      .single();

    const submission = await insertPreBakedSubmission({
      student_profile_id: student.private_profile_id,
      assignment_id: assignment.id,
      class_id: course.id
    });
    const reviewId = submission.grading_review_id;

    // The instructor adds their own 1-point check after grading started; the grader awards both.
    const { data: own, error: ownErr } = await supabase
      .from("rubric_checks")
      .insert({
        class_id: course.id,
        assignment_id: assignment.id,
        rubric_id: rubricId,
        rubric_criteria_id: criterion!.id,
        name: "Showed work",
        ordinal: 1,
        points: 1,
        is_annotation: false,
        is_comment_required: false
      })
      .select("id")
      .single();
    expect(ownErr).toBeNull();
    for (const [checkId, points] of [
      [generated!.id, 10],
      [own!.id, 1]
    ] as const) {
      const { error } = await supabase.from("submission_comments").insert({
        submission_id: submission.submission_id,
        submission_review_id: reviewId,
        author: instructor.private_profile_id,
        class_id: course.id,
        rubric_check_id: checkId,
        points,
        comment: "graded",
        released: false
      });
      expect(error).toBeNull();
    }
    // The criterion is still capped at 10, so the extra point is not counted yet.
    const beforeSync = Number((await recompute(reviewId)).total_score);

    // Re-sync sums the criterion's checks: total_points becomes 11.
    expect((await sync()).error).toBeNull();
    const { data: after } = await supabase
      .from("rubric_criteria")
      .select("total_points")
      .eq("id", criterion!.id)
      .single();
    expect(Number(after!.total_points)).toBe(11);

    // Before 20261213120100 nothing recomputed here, so the review kept the 10-point cap.
    const afterSync = Number((await readReview(reviewId)).total_score);
    expect(afterSync - beforeSync).toBe(1);
  });
});

test.describe("completing or releasing a standard-rubric review", () => {
  test.describe.configure({ mode: "serial" });

  let course: Course;
  let students: TestingUser[];
  let instructor: TestingUser;
  let assignment: Assignment;
  let styleCheckId: number;

  test("setup: an individual assignment with a standard deduct-from-total part", async () => {
    course = await createClass();
    const users = await createUsersInClass([
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "instructor", useMagicLink: false }
    ]);
    students = users.slice(0, 3);
    instructor = users[3];
    assignment = await insertAssignment({
      due_date: addDays(new Date(), 7).toUTCString(),
      class_id: course.id,
      name: "Standard deduct-from-total, untouched",
      group_config: "individual"
    });
    ({ checkId: styleCheckId } = await addDeductPart(assignment, {
      name: "Style",
      mode: "standard",
      total: 8,
      checkPoints: 2
    }));
  });

  async function newReview(student: TestingUser): Promise<{ submissionId: number; reviewId: number }> {
    const submission = await insertPreBakedSubmission({
      student_profile_id: student.private_profile_id,
      assignment_id: assignment.id,
      class_id: course.id
    });
    const untouched = await readReview(submission.grading_review_id);
    // submissions_after_insert_hook stores 0, and nothing has recomputed since.
    expect(Number(untouched.total_score)).toBe(0);
    return { submissionId: submission.submission_id, reviewId: submission.grading_review_id };
  }

  test("completing it stores full credit, as the split mode does", async () => {
    // The rubric editor suggests switching individual-grading parts on an individual assignment to
    // Standard. Without a recompute on completion the standard review kept the insert hook's 0.
    const { reviewId } = await newReview(students[0]);
    const { error } = await supabase
      .from("submission_reviews")
      .update({ completed_at: new Date().toISOString(), completed_by: instructor.private_profile_id })
      .eq("id", reviewId);
    expect(error).toBeNull();
    const completed = await readReview(reviewId);
    expect(Number(completed.total_score)).toBeGreaterThanOrEqual(8);
    expect(completed.per_student_grading_totals).toBeNull();
  });

  test("releasing it without completing also stores full credit", async () => {
    const { reviewId } = await newReview(students[1]);
    const { error } = await supabase.from("submission_reviews").update({ released: true }).eq("id", reviewId);
    expect(error).toBeNull();
    const released = await readReview(reviewId);
    expect(Number(released.total_score)).toBeGreaterThanOrEqual(8);
    expect(released.per_student_grading_totals).toBeNull();
  });

  test("a comment- and tweak-backed score is preserved across completion and release", async () => {
    const { submissionId, reviewId } = await newReview(students[2]);
    const fullCredit = Number((await recompute(reviewId)).total_score);
    expect(fullCredit).toBeGreaterThanOrEqual(8);

    const { error: commentError } = await supabase.from("submission_comments").insert({
      submission_id: submissionId,
      submission_review_id: reviewId,
      author: instructor.private_profile_id,
      comment: "Style deduction",
      points: 2,
      class_id: course.id,
      rubric_check_id: styleCheckId,
      released: false
    });
    expect(commentError).toBeNull();

    const { error: completeError } = await supabase
      .from("submission_reviews")
      .update({
        completed_at: new Date().toISOString(),
        completed_by: instructor.private_profile_id,
        released: true,
        tweak: -3
      })
      .eq("id", reviewId);
    expect(completeError).toBeNull();

    const completed = await readReview(reviewId);
    expect(Number(completed.total_score)).toBe(fullCredit - 2 - 3);
    expect(completed.per_student_grading_totals).toBeNull();
  });
});

test.describe("completing a group review needs a decision on every assign-to-student part", () => {
  test.describe.configure({ mode: "serial" });

  let course: Course;
  let instructor: TestingUser;
  let reviewId: number;
  let partId: number;
  let members: TestingUser[];

  async function tryComplete(): Promise<string | null> {
    const { error } = await supabase
      .from("submission_reviews")
      .update({ completed_at: new Date().toISOString(), completed_by: instructor.private_profile_id })
      .eq("id", reviewId);
    return error?.message ?? null;
  }

  async function reopen() {
    const { error } = await supabase
      .from("submission_reviews")
      .update({ completed_at: null, completed_by: null })
      .eq("id", reviewId);
    if (error) throw new Error(`reopen failed: ${error.message}`);
  }

  async function choose(studentProfileId: string | null) {
    const { error } = await supabase.rpc("patch_submission_review_rubric_part_assignment", {
      p_submission_review_id: reviewId,
      p_rubric_part_id: partId,
      p_student_profile_id: studentProfileId as string
    });
    if (error) throw new Error(`patch failed: ${error.message}`);
  }

  test("setup: a group submission whose rubric has an assign-to-student part", async () => {
    course = await createClass();
    const users = await createUsersInClass([
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "student", useMagicLink: false },
      { class_id: course.id, role: "instructor", useMagicLink: false }
    ]);
    members = users.slice(0, 2);
    instructor = users[2];
    const assignment = await insertAssignment({
      due_date: addDays(new Date(), 7).toUTCString(),
      class_id: course.id,
      name: "Assign-to-student completion",
      group_config: "groups"
    });
    ({ partId } = await addDeductPart(assignment, {
      name: "Presentation",
      mode: "is_assign_to_student",
      total: 5,
      checkPoints: 1
    }));
    const { data: group, error: groupError } = await supabase
      .from("assignment_groups")
      .insert({ class_id: course.id, assignment_id: assignment.id, name: `ats${Date.now().toString(36)}` })
      .select("id")
      .single();
    expect(groupError).toBeNull();
    const { error: membersError } = await supabase.from("assignment_groups_members").insert(
      members.map((m) => ({
        class_id: course.id,
        assignment_id: assignment.id,
        assignment_group_id: group!.id,
        profile_id: m.private_profile_id,
        added_by: instructor.private_profile_id
      }))
    );
    expect(membersError).toBeNull();
    const submission = await insertPreBakedSubmission({
      assignment_group_id: group!.id,
      assignment_id: assignment.id,
      class_id: course.id
    });
    reviewId = submission.grading_review_id;
  });

  test("with no decision on the part, completion is refused", async () => {
    expect(await tryComplete()).toMatch(/Choose a group member, or Skip, for: Presentation/);
  });

  test("an explicit Skip is a decision: the review completes and the part awards no one", async () => {
    await choose(null);
    expect(await tryComplete()).toBeNull();
    const review = await readReview(reviewId);
    // Deduct-from-total part worth 5 with no student: it is in total_score but in nobody's line.
    for (const m of members) {
      expect(review.per_student_grading_totals?.[m.private_profile_id]).toBe((review.total_score ?? 0) - 5);
    }
    await reopen();
  });

  test("choosing a student is a decision, and that student gets the part", async () => {
    await choose(members[1].private_profile_id);
    expect(await tryComplete()).toBeNull();
    const review = await readReview(reviewId);
    expect(review.per_student_grading_totals?.[members[1].private_profile_id]).toBe(review.total_score);
    expect(review.per_student_grading_totals?.[members[0].private_profile_id]).toBe((review.total_score ?? 0) - 5);
  });
});
