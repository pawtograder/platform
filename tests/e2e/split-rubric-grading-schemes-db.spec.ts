/**
 * DB-level coverage for split rubrics (individual-grading and assign-to-student parts) across
 * review rounds: what _submission_review_recompute_scores stores, what
 * submissions_with_reviews_by_round_for_assignment hands the gradebook, and the gradebook cell.
 *
 * The regression this pins (20261211120000): per_student_grading_totals was only built for the
 * grading review. A code-walk rubric with assign-to-student parts therefore left it NULL, and the
 * gradebook's assignments("slug", "code-walk") read total_score, which sums every group member's
 * assigned parts. CS 3100 hit it with the shape rebuilt in "code walk" below: each member owns one
 * Q1 slot and one Q2 slot, plus a shared Q3, for 3 points each. Every member of a fully graded
 * group was shown the group sum instead.
 *
 * Schemes covered, on one three-person group submission:
 *   - code walk: assign-to-student parts, two per member, plus a standard part;
 *   - code walk: partial credit, a skipped (null) assignment, shared tweak and per-student tweak;
 *   - grading review: standard, individual-grading and assign-to-student parts in one rubric,
 *     on top of the prebaked autograder score;
 *   - an unsplit rubric in another round, which must keep reporting total_score to everyone;
 *   - released vs unreleased rounds in the view's public map;
 *   - the gradebook cell for assignments(slug, "code-walk").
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
  type TestingUser
} from "./TestingUtils";

type PartMode = "standard" | "individual" | "assign";
type Part = { partId: number; checkId: number };

type ReviewScores = {
  total_score: number;
  total_autograde_score: number;
  individual_scores: Record<string, number> | null;
  per_student_grading_totals: Record<string, number> | null;
  per_student_grading_shared_base: number | null;
};

let classId: number;
let assignmentId: number;
let instructor: TestingUser;

async function insertRubric(review_round: "code-walk" | "meta-grading-review", name: string): Promise<number> {
  const { data, error } = await supabase
    .from("rubrics")
    .insert({ class_id: classId, assignment_id: assignmentId, name, review_round })
    .select("id")
    .single();
  if (error) throw new Error(`insertRubric(${review_round}) failed: ${error.message}`);
  return data.id;
}

/** One part with one additive criterion and one check worth the criterion's full points. */
async function insertPart(
  rubricId: number,
  name: string,
  ordinal: number,
  mode: PartMode,
  points: number,
  isAdditive = true
) {
  const { data: part, error: partError } = await supabase
    .from("rubric_parts")
    .insert({
      class_id: classId,
      assignment_id: assignmentId,
      rubric_id: rubricId,
      name,
      ordinal,
      is_individual_grading: mode === "individual",
      is_assign_to_student: mode === "assign"
    })
    .select("id")
    .single();
  if (partError) throw new Error(`insertPart(${name}) failed: ${partError.message}`);

  const { data: criteria, error: criteriaError } = await supabase
    .from("rubric_criteria")
    .insert({
      class_id: classId,
      assignment_id: assignmentId,
      rubric_id: rubricId,
      rubric_part_id: part.id,
      name: `${name} criteria`,
      ordinal: 0,
      total_points: points,
      is_additive: isAdditive
    })
    .select("id")
    .single();
  if (criteriaError) throw new Error(`insert criteria for ${name} failed: ${criteriaError.message}`);

  const { data: check, error: checkError } = await supabase
    .from("rubric_checks")
    .insert({
      class_id: classId,
      assignment_id: assignmentId,
      rubric_id: rubricId,
      rubric_criteria_id: criteria.id,
      name: `${name} check`,
      ordinal: 0,
      points,
      is_annotation: false,
      is_comment_required: false,
      is_required: false
    })
    .select("id")
    .single();
  if (checkError) throw new Error(`insert check for ${name} failed: ${checkError.message}`);

  return { partId: part.id, checkId: check.id } satisfies Part;
}

/** The submission's review for a rubric, created when no trigger did. */
async function ensureReview(submissionId: number, rubricId: number): Promise<number> {
  const existing = await supabase
    .from("submission_reviews")
    .select("id")
    .eq("submission_id", submissionId)
    .eq("rubric_id", rubricId)
    .maybeSingle();
  if (existing.error) throw new Error(`ensureReview lookup failed: ${existing.error.message}`);
  if (existing.data) return existing.data.id;
  const { data, error } = await supabase
    .from("submission_reviews")
    .insert({
      class_id: classId,
      submission_id: submissionId,
      rubric_id: rubricId,
      name: "review",
      total_score: 0,
      tweak: 0,
      total_autograde_score: 0,
      released: false
    })
    .select("id")
    .single();
  if (error) throw new Error(`ensureReview insert failed: ${error.message}`);
  return data.id;
}

/**
 * A rubric comment. Standard parts carry no target; individual and assign-to-student parts name
 * the student, which is what prod's tr_enforce_rubric_comment_target_* triggers require.
 */
async function addComment(
  submissionId: number,
  reviewId: number,
  part: Part,
  points: number,
  target: string | null
): Promise<number> {
  const { data, error } = await supabase
    .from("submission_comments")
    .insert({
      class_id: classId,
      submission_id: submissionId,
      submission_review_id: reviewId,
      rubric_check_id: part.checkId,
      author: instructor.private_profile_id,
      comment: "Rubric comment",
      points,
      released: false,
      eventually_visible: true,
      regrade_request_id: null,
      target_student_profile_id: target
    })
    .select("id")
    .single();
  if (error) throw new Error(`addComment failed: ${error.message}`);
  return data.id;
}

async function setCommentPoints(commentId: number, points: number) {
  const { error } = await supabase.from("submission_comments").update({ points }).eq("id", commentId);
  if (error) throw new Error(`setCommentPoints failed: ${error.message}`);
}

async function updateReview(
  reviewId: number,
  patch: {
    rubric_part_student_assignments?: Record<string, string | null>;
    tweak?: number;
    per_student_tweaks?: Record<string, number> | null;
    released?: boolean;
    completed_at?: string;
    completed_by?: string;
  }
) {
  const { error } = await supabase.from("submission_reviews").update(patch).eq("id", reviewId);
  if (error) throw new Error(`updateReview(${reviewId}) failed: ${error.message}`);
}

async function readReview(reviewId: number): Promise<ReviewScores> {
  const { data, error } = await supabase
    .from("submission_reviews")
    .select(
      "total_score, total_autograde_score, individual_scores, per_student_grading_totals, per_student_grading_shared_base"
    )
    .eq("id", reviewId)
    .single();
  if (error) throw new Error(`readReview failed: ${error.message}`);
  return {
    total_score: Number(data.total_score),
    total_autograde_score: Number(data.total_autograde_score ?? 0),
    individual_scores: data.individual_scores as Record<string, number> | null,
    per_student_grading_totals: data.per_student_grading_totals as Record<string, number> | null,
    per_student_grading_shared_base:
      data.per_student_grading_shared_base === null ? null : Number(data.per_student_grading_shared_base)
  };
}

/** The gradebook's view of one student: score per review round, private and public. */
async function readRounds(studentId: string) {
  const { data, error } = await supabase
    .from("submissions_with_reviews_by_round_for_assignment")
    .select("scores_by_round_private, scores_by_round_public")
    .eq("assignment_id", assignmentId)
    .eq("student_private_profile_id", studentId)
    .single();
  if (error) throw new Error(`readRounds failed: ${error.message}`);
  return {
    priv: (data.scores_by_round_private ?? {}) as Record<string, number | null>,
    pub: (data.scores_by_round_public ?? {}) as Record<string, number | null>
  };
}

test.describe("split rubrics across review rounds", () => {
  test.describe.configure({ mode: "serial", timeout: 180_000 });

  let a: TestingUser;
  let b: TestingUser;
  let c: TestingUser;
  let submissionId: number;
  let assignmentSlug: string;
  let groupId: number;

  // Code walk: the CS 3100 shape. Q1 and Q2 each have one slot per member.
  let codeWalkReviewId: number;
  let codeWalkRubricId: number;
  let codeWalkColumnId: number;
  let q1: Part[];
  let q2: Part[];
  let q3: Part;
  const codeWalkComments = new Map<string, number>();

  // Grading review: standard + individual-grading + assign-to-student parts.
  let gradingReviewId: number;
  let shared: Part;
  let reflection: Part;
  let tasks: Part[];

  // An unsplit rubric in a third round.
  let metaReviewId: number;
  let metaPart: Part;

  test.beforeAll(async () => {
    const course = await createClass({ name: "Split rubric grading schemes e2e" });
    classId = course.id;
    const stamp = Date.now();
    [instructor, a, b, c] = await createUsersInClass([
      {
        name: "Split Instructor",
        email: `split-instructor-${stamp}@pawtograder.net`,
        role: "instructor",
        class_id: classId,
        useMagicLink: true
      },
      {
        name: "Split Student A",
        email: `split-a-${stamp}@pawtograder.net`,
        role: "student",
        class_id: classId,
        useMagicLink: true
      },
      {
        name: "Split Student B",
        email: `split-b-${stamp}@pawtograder.net`,
        role: "student",
        class_id: classId,
        useMagicLink: true
      },
      {
        name: "Split Student C",
        email: `split-c-${stamp}@pawtograder.net`,
        role: "student",
        class_id: classId,
        useMagicLink: true
      }
    ]);

    const assignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), 7).toUTCString(),
      name: "Split rubric schemes",
      group_config: "groups"
    });
    assignmentId = assignment.id;
    if (!assignment.slug) throw new Error(`Assignment ${assignmentId} has no slug`);
    assignmentSlug = assignment.slug;

    const { data: group, error: groupError } = await supabase
      .from("assignment_groups")
      .insert({ name: `split-${stamp}`, class_id: classId, assignment_id: assignmentId })
      .select("id")
      .single();
    if (groupError) throw new Error(`group insert failed: ${groupError.message}`);
    groupId = group.id;
    for (const s of [a, b, c]) {
      const { error } = await supabase.from("assignment_groups_members").insert({
        assignment_group_id: group.id,
        profile_id: s.private_profile_id,
        assignment_id: assignmentId,
        class_id: classId,
        added_by: instructor.private_profile_id
      });
      if (error) throw new Error(`group member insert failed: ${error.message}`);
    }

    // Rubric structure must exist before the submission so its reviews see every part.
    codeWalkRubricId = await insertRubric("code-walk", "Code walk");
    q1 = [
      await insertPart(codeWalkRubricId, "Q1: Trace I", 0, "assign", 1),
      await insertPart(codeWalkRubricId, "Q1: Trace II", 1, "assign", 1),
      await insertPart(codeWalkRubricId, "Q1: Trace III", 2, "assign", 1)
    ];
    q2 = [
      await insertPart(codeWalkRubricId, "Q2: Explain I", 3, "assign", 1),
      await insertPart(codeWalkRubricId, "Q2: Explain II", 4, "assign", 1),
      await insertPart(codeWalkRubricId, "Q2: Explain III", 5, "assign", 1)
    ];
    q3 = await insertPart(codeWalkRubricId, "Q3: Collaboration", 6, "standard", 1);

    const gradingRubricId = assignment.grading_rubric_id;
    if (!gradingRubricId) throw new Error("assignment has no grading rubric");
    shared = await insertPart(gradingRubricId, "Shared design", 10, "standard", 10);
    reflection = await insertPart(gradingRubricId, "Reflection", 11, "individual", 5);
    tasks = [
      await insertPart(gradingRubricId, "Task 1", 12, "assign", 4),
      await insertPart(gradingRubricId, "Task 2", 13, "assign", 4),
      await insertPart(gradingRubricId, "Task 3", 14, "assign", 4)
    ];

    const metaRubricId = await insertRubric("meta-grading-review", "Meta review");
    metaPart = await insertPart(metaRubricId, "Meta", 0, "standard", 6);

    const submission = await insertPreBakedSubmission({
      assignment_group_id: group.id,
      assignment_id: assignmentId,
      class_id: classId
    });
    submissionId = submission.submission_id;
    gradingReviewId = submission.grading_review_id;
    codeWalkReviewId = await ensureReview(submissionId, codeWalkRubricId);
    metaReviewId = await ensureReview(submissionId, metaRubricId);
  });

  test("code walk: two assigned slots per member plus a shared part gives each member their own 3", async () => {
    // A owns Q1-I and Q2-III, B owns Q1-II and Q2-I, C owns Q1-III and Q2-II.
    const owner: Record<number, TestingUser> = {
      [q1[0].partId]: a,
      [q1[1].partId]: b,
      [q1[2].partId]: c,
      [q2[0].partId]: b,
      [q2[1].partId]: c,
      [q2[2].partId]: a
    };
    await updateReview(codeWalkReviewId, {
      rubric_part_student_assignments: Object.fromEntries(
        Object.entries(owner).map(([partId, s]) => [partId, s.private_profile_id])
      )
    });
    for (const part of [...q1, ...q2]) {
      const target = owner[part.partId].private_profile_id;
      codeWalkComments.set(String(part.partId), await addComment(submissionId, codeWalkReviewId, part, 1, target));
    }
    codeWalkComments.set("q3", await addComment(submissionId, codeWalkReviewId, q3, 1, null));

    await expect(async () => {
      const r = await readReview(codeWalkReviewId);
      // total_score is the group's whole rubric. It is NOT what any one student earned.
      expect(r.total_score).toBe(7);
      expect(r.individual_scores).toEqual({
        [a.private_profile_id]: 2,
        [b.private_profile_id]: 2,
        [c.private_profile_id]: 2
      });
      // The regression: this was NULL for every round but the grading review.
      expect(r.per_student_grading_shared_base).toBe(1);
      expect(r.per_student_grading_totals).toEqual({
        [a.private_profile_id]: 3,
        [b.private_profile_id]: 3,
        [c.private_profile_id]: 3
      });
    }).toPass({ timeout: 15_000 });
  });

  test("code walk: partial credit on one slot lowers only its owner", async () => {
    // A's Q2-III earns 0.
    await setCommentPoints(codeWalkComments.get(String(q2[2].partId))!, 0);
    await expect(async () => {
      const r = await readReview(codeWalkReviewId);
      expect(r.total_score).toBe(6);
      expect(r.per_student_grading_totals).toEqual({
        [a.private_profile_id]: 2,
        [b.private_profile_id]: 3,
        [c.private_profile_id]: 3
      });
    }).toPass({ timeout: 15_000 });
  });

  test("code walk: a skipped slot drops out of its former owner's line", async () => {
    const current = await supabase
      .from("submission_reviews")
      .select("rubric_part_student_assignments")
      .eq("id", codeWalkReviewId)
      .single();
    if (current.error) throw new Error(current.error.message);
    const assignments = { ...(current.data.rubric_part_student_assignments as Record<string, string | null>) };
    // JSON null is the grader's explicit Skip.
    assignments[String(q1[2].partId)] = null;
    await updateReview(codeWalkReviewId, { rubric_part_student_assignments: assignments });

    await expect(async () => {
      const r = await readReview(codeWalkReviewId);
      expect(r.per_student_grading_totals).toEqual({
        [a.private_profile_id]: 2,
        [b.private_profile_id]: 3,
        // C keeps Q2-II and the shared Q3.
        [c.private_profile_id]: 2
      });
    }).toPass({ timeout: 15_000 });
  });

  test("code walk: the shared tweak reaches everyone, a per-student tweak only its student", async () => {
    await updateReview(codeWalkReviewId, { tweak: 1, per_student_tweaks: { [b.private_profile_id]: -2 } });
    await expect(async () => {
      const r = await readReview(codeWalkReviewId);
      expect(r.per_student_grading_shared_base).toBe(2);
      expect(r.per_student_grading_totals).toEqual({
        [a.private_profile_id]: 3,
        [b.private_profile_id]: 2,
        [c.private_profile_id]: 3
      });
    }).toPass({ timeout: 15_000 });

    await updateReview(codeWalkReviewId, { tweak: 0, per_student_tweaks: null });
    await expect(async () => {
      const r = await readReview(codeWalkReviewId);
      expect(r.per_student_grading_totals).toEqual({
        [a.private_profile_id]: 2,
        [b.private_profile_id]: 3,
        [c.private_profile_id]: 2
      });
    }).toPass({ timeout: 15_000 });
  });

  test("grading review: standard, individual and assign-to-student parts on top of the autograder", async () => {
    await updateReview(gradingReviewId, {
      rubric_part_student_assignments: {
        [String(tasks[0].partId)]: a.private_profile_id,
        [String(tasks[1].partId)]: b.private_profile_id,
        [String(tasks[2].partId)]: c.private_profile_id
      }
    });
    await addComment(submissionId, gradingReviewId, shared, 8, null);
    await addComment(submissionId, gradingReviewId, reflection, 5, a.private_profile_id);
    await addComment(submissionId, gradingReviewId, reflection, 3, b.private_profile_id);
    // No reflection comment for C.
    await addComment(submissionId, gradingReviewId, tasks[0], 4, a.private_profile_id);
    await addComment(submissionId, gradingReviewId, tasks[1], 2, b.private_profile_id);
    await addComment(submissionId, gradingReviewId, tasks[2], 4, c.private_profile_id);

    await expect(async () => {
      const r = await readReview(gradingReviewId);
      // The prebaked submission's autograder score sits under every line; read it, don't assume it.
      const auto = r.total_autograde_score;
      expect(r.per_student_grading_shared_base).toBe(auto + 8);
      expect(r.individual_scores).toEqual({
        [a.private_profile_id]: 9,
        [b.private_profile_id]: 5,
        [c.private_profile_id]: 4
      });
      expect(r.per_student_grading_totals).toEqual({
        [a.private_profile_id]: auto + 8 + 9,
        [b.private_profile_id]: auto + 8 + 5,
        [c.private_profile_id]: auto + 8 + 4
      });
      // total_score is deliberately not asserted here. It caps each criterion once across the whole
      // group, so the two Reflection comments (5 + 3) count as 5 there. It is not any student's
      // grade; the per-student lines above are.
    }).toPass({ timeout: 15_000 });
  });

  test("an unsplit rubric keeps a single total and no per-student map", async () => {
    await addComment(submissionId, metaReviewId, metaPart, 5, null);
    await expect(async () => {
      const r = await readReview(metaReviewId);
      expect(r.total_score).toBe(5);
      expect(r.per_student_grading_totals).toBeNull();
      expect(r.per_student_grading_shared_base).toBeNull();
    }).toPass({ timeout: 15_000 });
  });

  test("the gradebook view reports each student's own line in every round", async () => {
    const grading = await readReview(gradingReviewId);
    const perStudentGrading = grading.per_student_grading_totals!;
    const expectedCodeWalk: Record<string, number> = {
      [a.private_profile_id]: 2,
      [b.private_profile_id]: 3,
      [c.private_profile_id]: 2
    };
    for (const s of [a, b, c]) {
      const { priv } = await readRounds(s.private_profile_id);
      expect(Number(priv["code-walk"])).toBe(expectedCodeWalk[s.private_profile_id]);
      expect(Number(priv["grading-review"])).toBe(perStudentGrading[s.private_profile_id]);
      // Unsplit round: the shared total, for everyone.
      expect(Number(priv["meta-grading-review"])).toBe(5);
    }
  });

  test("the public map shows a round only once its review is released", async () => {
    expect((await readRounds(b.private_profile_id)).pub["code-walk"]).toBeUndefined();
    await updateReview(codeWalkReviewId, {
      released: true,
      completed_at: new Date().toISOString(),
      completed_by: instructor.private_profile_id
    });
    const { pub } = await readRounds(b.private_profile_id);
    expect(Number(pub["code-walk"])).toBe(3);
    expect(pub["meta-grading-review"]).toBeUndefined();
  });

  test('the gradebook cell for assignments(slug, "code-walk") is each student\'s own score', async () => {
    // Adding a code-walk rubric creates this column, as it does in prod.
    const { data: column, error: columnError } = await supabase
      .from("gradebook_columns")
      .select("id, score_expression")
      .eq("class_id", classId)
      .eq("slug", `assignment-${assignmentSlug}-code-walk`)
      .single();
    if (columnError) throw new Error(`code-walk gradebook column lookup failed: ${columnError.message}`);
    expect(column.score_expression).toBe(`assignments("${assignmentSlug}", "code-walk")`);
    codeWalkColumnId = column.id;

    const expected: Record<string, number> = {
      [a.private_profile_id]: 2,
      [b.private_profile_id]: 3,
      [c.private_profile_id]: 2
    };
    await expect(async () => {
      await kickGradebookWorker();
      const { data, error } = await supabase
        .from("gradebook_column_students")
        .select("student_id, score")
        .eq("gradebook_column_id", column.id)
        .eq("is_private", true);
      if (error) throw new Error(error.message);
      const scores = Object.fromEntries(data.map((row) => [row.student_id, row.score]));
      // Before the fix every member got the group's total_score (7 here).
      expect(scores).toEqual(expected);
    }).toPass({ timeout: 120_000 });
  });

  test("code walk: a member without a deduction earns the full criterion score", async () => {
    const deduction = await insertPart(codeWalkRubricId, "Individual explanation", 7, "individual", 4, false);
    await addComment(submissionId, codeWalkReviewId, deduction, 1, a.private_profile_id);

    expect((await readReview(codeWalkReviewId)).per_student_grading_totals).toEqual({
      [a.private_profile_id]: 5,
      [b.private_profile_id]: 7,
      [c.private_profile_id]: 6
    });
    expect((await readRounds(b.private_profile_id)).pub["code-walk"]).toBe(7);
  });

  test("code walk: leaving and rejoining a graded group refreshes its score lines", async () => {
    const readStudentCell = async () => {
      await kickGradebookWorker();
      const { data, error } = await supabase
        .from("gradebook_column_students")
        .select("score")
        .eq("gradebook_column_id", codeWalkColumnId)
        .eq("student_id", c.private_profile_id)
        .eq("is_private", true)
        .single();
      if (error) throw new Error(error.message);
      return data.score;
    };

    const { error: deleteError } = await supabase
      .from("assignment_groups_members")
      .delete()
      .eq("assignment_group_id", groupId)
      .eq("profile_id", c.private_profile_id);
    if (deleteError) throw new Error(deleteError.message);

    expect((await readReview(codeWalkReviewId)).per_student_grading_totals).toEqual({
      [a.private_profile_id]: 5,
      [b.private_profile_id]: 7
    });
    await expect.poll(readStudentCell, { timeout: 60_000 }).toBeNull();

    const { error: insertError } = await supabase.from("assignment_groups_members").insert({
      assignment_group_id: groupId,
      profile_id: c.private_profile_id,
      assignment_id: assignmentId,
      class_id: classId,
      added_by: instructor.private_profile_id
    });
    if (insertError) throw new Error(insertError.message);

    expect((await readRounds(c.private_profile_id)).pub["code-walk"]).toBe(6);
    await expect.poll(readStudentCell, { timeout: 60_000 }).toBe(6);
  });

  test("code walk: cap and floor apply after each student's tweak", async () => {
    const { data: assignment, error: assignmentError } = await supabase
      .from("assignments")
      .select("total_points")
      .eq("id", assignmentId)
      .single();
    if (assignmentError) throw new Error(assignmentError.message);
    const cap = assignment.total_points;
    if (cap === null || cap <= 7) throw new Error("Expected an assignment cap above the untweaked scores");

    const { error } = await supabase
      .from("rubrics")
      .update({ cap_score_to_assignment_points: true })
      .eq("id", codeWalkRubricId);
    if (error) throw new Error(error.message);
    await updateReview(codeWalkReviewId, {
      per_student_tweaks: { [a.private_profile_id]: cap, [b.private_profile_id]: -cap }
    });

    expect((await readReview(codeWalkReviewId)).per_student_grading_totals).toEqual({
      [a.private_profile_id]: cap,
      [b.private_profile_id]: 0,
      [c.private_profile_id]: 6
    });
    expect((await readRounds(b.private_profile_id)).pub["code-walk"]).toBe(0);
  });
});

async function kickGradebookWorker() {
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
