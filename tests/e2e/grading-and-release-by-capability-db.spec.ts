/**
 * #1010: grading follows grade_submissions, and releasing grades and changing a released grade
 * follow release_grades (20261204150200_grading_and_release_by_capability.sql).
 *
 * The roles under test, all in one class:
 *   - a default grader: holds grade_submissions (every grader could grade before), not release_grades;
 *   - a Head TA: a custom role (a copy of the grader role) with release_grades turned on, as CS2100
 *     wants for redos (#1353);
 *   - a course coordinator: a custom role with grade_submissions turned off;
 *   - an instructor, who holds both;
 *   - a student, whose self-review and own-submission comments use the branches this migration
 *     copies unchanged.
 *
 * Each test makes its own submission, so the release state one test sets doesn't leak into another.
 * PostgREST reports a blocked insert as an error, but an update that RLS hides changes 0 rows
 * without one, so each blocked write is checked and then confirmed through the service client.
 *
 * Default per-PR lane; lives at tests/e2e/ root so it isn't testIgnore'd.
 */
import { addDays } from "date-fns";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import { test, expect } from "../global-setup";
import {
  supabase,
  createClass,
  createUserInClass,
  createAuthenticatedClient,
  insertAssignment,
  insertPreBakedSubmission,
  type TestingUser
} from "./TestingUtils";
import type { Client as PgClient } from "pg";
import { backendPid, beginAsUser, privilegedClient, waitUntilBlocked } from "./courseGeminiKeyDb";

type WriteResult = { data: unknown[] | null; error: unknown };
type Client = SupabaseClient<Database>;

function expectBlocked({ data, error }: WriteResult, what: string) {
  expect(error !== null || (data ?? []).length === 0, `${what} must be blocked`).toBe(true);
}

function expectRefused({ error }: { error: unknown }, what: string) {
  expect((error as { code?: string } | null)?.code, `${what} must be refused`).toBe("42501");
}

test.describe("grading and releasing grades follow grade_submissions and release_grades (#1010)", () => {
  let classA: Awaited<ReturnType<typeof createClass>>;
  let classB: Awaited<ReturnType<typeof createClass>>;
  let assignment: Awaited<ReturnType<typeof insertAssignment>>;
  let assignmentB: Awaited<ReturnType<typeof insertAssignment>>;
  let instructor: TestingUser;
  let plainGrader: TestingUser;
  let headTa: TestingUser;
  let coordinator: TestingUser;
  let instructorB: TestingUser;
  let gradingCheckId: number;
  let selfReviewCheckId: number;
  let instructorClient: Client;
  let graderClient: Client;
  let headTaClient: Client;
  let coordinatorClient: Client;
  let headTaRoleId: number;

  async function putOnNewRole(
    user: TestingUser,
    name: string,
    change: { add?: string[]; remove?: string[] }
  ): Promise<number> {
    // Made by the service role, so it copies the default grader role (grade_submissions).
    const { data: role, error } = await supabase
      .from("class_roles")
      .insert({ class_id: classA.id, name })
      .select("id")
      .single();
    expect(error).toBeNull();
    for (const capability of change.add ?? []) {
      expect((await supabase.from("role_capabilities").insert({ role_id: role!.id, capability })).error).toBeNull();
    }
    for (const capability of change.remove ?? []) {
      expect(
        (await supabase.from("role_capabilities").delete().eq("role_id", role!.id).eq("capability", capability)).error
      ).toBeNull();
    }
    expect(
      (
        await supabase
          .from("user_roles")
          .update({ class_role_id: role!.id })
          .eq("user_id", user.user_id)
          .eq("class_id", classA.id)
      ).error
    ).toBeNull();
    return role!.id;
  }

  test.beforeAll(async () => {
    classA = await createClass({ name: "E2E Grading By Capability A" });
    classB = await createClass({ name: "E2E Grading By Capability B" });
    instructor = await createUserInClass({ role: "instructor", class_id: classA.id });
    plainGrader = await createUserInClass({ role: "grader", class_id: classA.id });
    headTa = await createUserInClass({ role: "grader", class_id: classA.id });
    coordinator = await createUserInClass({ role: "grader", class_id: classA.id });
    instructorB = await createUserInClass({ role: "instructor", class_id: classB.id });

    const due = addDays(new Date(), 14).toISOString();
    assignment = await insertAssignment({
      class_id: classA.id,
      due_date: due,
      assignment_slug: `e2e-grading-cap-${Date.now().toString(36)}`
    });
    assignmentB = await insertAssignment({
      class_id: classB.id,
      due_date: due,
      assignment_slug: `e2e-grading-cap-b-${Date.now().toString(36)}`
    });
    gradingCheckId = assignment.rubricChecks.find((c) => c.name === "Grading Review Check 2")!.id;
    selfReviewCheckId = assignment.rubricChecks.find((c) => c.name === "Self Review Check 2")!.id;

    headTaRoleId = await putOnNewRole(headTa, "Head TA", { add: ["release_grades"] });
    await putOnNewRole(coordinator, "Course coordinator", { remove: ["grade_submissions"] });

    instructorClient = await createAuthenticatedClient(instructor);
    graderClient = await createAuthenticatedClient(plainGrader);
    headTaClient = await createAuthenticatedClient(headTa);
    coordinatorClient = await createAuthenticatedClient(coordinator);
  });

  /** A new student with one submission in the class; returns the ids a test needs. */
  async function newSubmission(class_id = classA.id, assignment_id = assignment.id) {
    const student = await createUserInClass({ role: "student", class_id });
    const submission = await insertPreBakedSubmission({
      student_profile_id: student.private_profile_id,
      assignment_id,
      class_id
    });
    const { data: file, error } = await supabase
      .from("submission_files")
      .select("id")
      .eq("submission_id", submission.submission_id)
      .limit(1)
      .single();
    expect(error).toBeNull();
    return { student, ...submission, file_id: file!.id };
  }

  async function setReview(reviewId: number, fields: { released?: boolean; completed?: boolean }) {
    const update: Database["public"]["Tables"]["submission_reviews"]["Update"] = {};
    if (fields.released !== undefined) update.released = fields.released;
    if (fields.completed !== undefined) {
      update.completed_at = fields.completed ? new Date().toISOString() : null;
      update.completed_by = fields.completed ? instructor.private_profile_id : null;
    }
    expect((await supabase.from("submission_reviews").update(update).eq("id", reviewId)).error).toBeNull();
  }

  async function review(reviewId: number) {
    const { data, error } = await supabase
      .from("submission_reviews")
      .select("class_id, released, completed_at, completed_by, tweak, total_score")
      .eq("id", reviewId)
      .single();
    expect(error).toBeNull();
    return data!;
  }

  /** Assigns a user to review a submission's grading review, as the assign-reviews screen does. */
  async function assignToGradingReview(
    assignee: TestingUser,
    sub: { submission_id: number; grading_review_id: number }
  ) {
    expect(
      (
        await supabase.from("review_assignments").insert({
          assignee_profile_id: assignee.private_profile_id,
          class_id: classA.id,
          assignment_id: assignment.id,
          submission_id: sub.submission_id,
          submission_review_id: sub.grading_review_id,
          rubric_id: assignment.grading_rubric_id!,
          due_date: addDays(new Date(), 3).toISOString()
        })
      ).error
    ).toBeNull();
  }

  /** An artifact on a submission, for the artifact comment table. */
  async function newArtifact(sub: { submission_id: number }, class_id = classA.id) {
    const { data, error } = await supabase
      .from("submission_artifacts")
      .insert({ name: "e2e artifact", submission_id: sub.submission_id, class_id })
      .select("id")
      .single();
    expect(error).toBeNull();
    return data!.id;
  }

  /**
   * A new user on the Head TA role in class A (release_grades) who is also a default grader in
   * class B (grade_submissions, no release_grades). Signed in, they can read class B's reviews.
   */
  async function headTaWhoGradesInClassB() {
    const inB = await createUserInClass({ role: "grader", class_id: classB.id });
    const inA = await createUserInClass({ role: "grader", class_id: classA.id, email: inB.email });
    expect(
      (
        await supabase
          .from("user_roles")
          .update({ class_role_id: headTaRoleId })
          .eq("user_id", inA.user_id)
          .eq("class_id", classA.id)
      ).error
    ).toBeNull();
    return { inA, inB, client: await createAuthenticatedClient(inB) };
  }

  /** A rubric check applied to the grading review, as the rubric sidebar's "Add Check" does. */
  function rubricCheckRow(
    sub: { submission_id: number; grading_review_id: number },
    author: TestingUser,
    class_id = classA.id
  ) {
    return {
      submission_id: sub.submission_id,
      submission_review_id: sub.grading_review_id,
      class_id,
      author: author.private_profile_id,
      comment: "Applied check",
      rubric_check_id: gradingCheckId,
      points: 10,
      released: false,
      eventually_visible: true
    };
  }

  async function addCheckAsService(sub: { submission_id: number; grading_review_id: number }, author: TestingUser) {
    const { data, error } = await supabase
      .from("submission_comments")
      .insert(rubricCheckRow(sub, author))
      .select("id")
      .single();
    expect(error).toBeNull();
    return data!.id;
  }

  async function comment(id: number) {
    const { data, error } = await supabase
      .from("submission_comments")
      .select("comment, points, deleted_at")
      .eq("id", id)
      .single();
    expect(error).toBeNull();
    return data!;
  }

  /**
   * The student's self-review, assigned to them, as auto_assign_self_reviews does. A trigger may
   * already have made either row, so find it first.
   */
  async function assignedSelfReview(sub: { submission_id: number; student: TestingUser }) {
    let selfReviewId: number;
    const { data: existingReview, error: lookupError } = await supabase
      .from("submission_reviews")
      .select("id")
      .eq("submission_id", sub.submission_id)
      .eq("rubric_id", assignment.self_review_rubric_id!)
      .maybeSingle();
    expect(lookupError).toBeNull();
    if (existingReview) {
      selfReviewId = existingReview.id;
    } else {
      const { data: created, error: reviewError } = await supabase
        .from("submission_reviews")
        .insert({
          class_id: classA.id,
          submission_id: sub.submission_id,
          rubric_id: assignment.self_review_rubric_id!,
          name: "Self Review",
          total_score: 0,
          tweak: 0,
          total_autograde_score: 0,
          released: false
        })
        .select("id")
        .single();
      expect(reviewError).toBeNull();
      selfReviewId = created!.id;
    }
    const { data: existingAssignment, error: assignmentLookupError } = await supabase
      .from("review_assignments")
      .select("id")
      .eq("submission_review_id", selfReviewId)
      .eq("assignee_profile_id", sub.student.private_profile_id);
    expect(assignmentLookupError).toBeNull();
    if ((existingAssignment ?? []).length === 0) {
      expect(
        (
          await supabase.from("review_assignments").insert({
            assignee_profile_id: sub.student.private_profile_id,
            class_id: classA.id,
            assignment_id: assignment.id,
            submission_id: sub.submission_id,
            submission_review_id: selfReviewId,
            rubric_id: assignment.self_review_rubric_id!,
            due_date: addDays(new Date(), 3).toISOString()
          })
        ).error
      ).toBeNull();
    }
    return selfReviewId;
  }

  async function holds(client: Client, capability: string) {
    const { data, error } = await client.rpc("user_class_ids_with_capability", { p_capability: capability });
    expect(error).toBeNull();
    return (data ?? []).includes(classA.id);
  }

  test("each role holds what the migration gives it", async () => {
    expect(await holds(instructorClient, "grade_submissions")).toBe(true);
    expect(await holds(instructorClient, "release_grades")).toBe(true);
    expect(await holds(graderClient, "grade_submissions"), "every grader could grade before").toBe(true);
    expect(await holds(graderClient, "release_grades"), "release_grades is instructor-only by default").toBe(false);
    expect(await holds(headTaClient, "grade_submissions"), "copied from the grader role").toBe(true);
    expect(await holds(headTaClient, "release_grades"), "turned on for the Head TA role").toBe(true);
    expect(await holds(coordinatorClient, "grade_submissions"), "turned off for the coordinator").toBe(false);
  });

  test("a default grader grades an unreleased review: applies a check, edits it, and marks the review complete", async () => {
    const sub = await newSubmission();
    const { data: applied, error } = await graderClient
      .from("submission_comments")
      .insert(rubricCheckRow(sub, plainGrader))
      .select("id")
      .single();
    expect(error).toBeNull();

    const { data: edited, error: editError } = await graderClient
      .from("submission_comments")
      .update({ comment: "Edited by the grader" })
      .eq("id", applied!.id)
      .select("id");
    expect(editError).toBeNull();
    expect(edited).toHaveLength(1);

    const { data: file, error: fileError } = await graderClient
      .from("submission_file_comments")
      .insert({
        submission_id: sub.submission_id,
        submission_file_id: sub.file_id,
        submission_review_id: sub.grading_review_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id,
        comment: "Line comment",
        line: 1,
        released: false,
        eventually_visible: true
      })
      .select("id");
    expect(fileError).toBeNull();
    expect(file).toHaveLength(1);

    const { data: completed, error: completeError } = await graderClient
      .from("submission_reviews")
      .update({ completed_at: new Date().toISOString(), completed_by: plainGrader.private_profile_id })
      .eq("id", sub.grading_review_id)
      .select("id");
    expect(completeError).toBeNull();
    expect(completed).toHaveLength(1);
    expect((await review(sub.grading_review_id)).completed_at).not.toBeNull();
  });

  test("a default grader can't release or unrelease, directly or through the release RPCs", async () => {
    const sub = await newSubmission();
    await setReview(sub.grading_review_id, { completed: true });

    // Before: the policy let a grader release a completed review. Now the trigger refuses it.
    expectRefused(
      await graderClient.from("submission_reviews").update({ released: true }).eq("id", sub.grading_review_id),
      "a grader releasing a completed review"
    );
    expectRefused(
      await graderClient.rpc("release_grading_reviews_for_submissions", {
        p_assignment_id: assignment.id,
        p_submission_ids: [sub.submission_id]
      }),
      "a grader calling release_grading_reviews_for_submissions"
    );
    expectRefused(
      await graderClient.rpc("release_all_grading_reviews_for_assignment", { assignment_id: assignment.id }),
      "a grader calling release_all_grading_reviews_for_assignment"
    );
    expect((await review(sub.grading_review_id)).released).toBe(false);

    // Before: a grader could unrelease a released review that was still incomplete.
    await setReview(sub.grading_review_id, { released: true, completed: false });
    expectRefused(
      await graderClient.from("submission_reviews").update({ released: false }).eq("id", sub.grading_review_id),
      "a grader unreleasing a released, incomplete review"
    );
    expectRefused(
      await graderClient.rpc("unrelease_grading_reviews_for_submissions", {
        p_assignment_id: assignment.id,
        p_submission_ids: [sub.submission_id]
      }),
      "a grader calling unrelease_grading_reviews_for_submissions"
    );
    expect((await review(sub.grading_review_id)).released).toBe(true);
  });

  test("a default grader can still mark a released, incomplete review complete (#843), but not change its score", async () => {
    const sub = await newSubmission();
    await setReview(sub.grading_review_id, { released: true, completed: false });
    const scoreBefore = (await review(sub.grading_review_id)).total_score;
    const completedAt = new Date().toISOString();

    // Before: the grade_submissions branch admits this write to complete the review, and nothing
    // looked at total_score, so the grader could set a released grade in the same statement.
    expectRefused(
      await graderClient
        .from("submission_reviews")
        .update({ completed_at: completedAt, completed_by: plainGrader.private_profile_id, total_score: 999 })
        .eq("id", sub.grading_review_id),
      "a grader setting the score of a released review while completing it"
    );
    expect(await review(sub.grading_review_id)).toMatchObject({ completed_at: null, total_score: scoreBefore });

    // The mapping of rubric parts to students is a score change too: the recompute it starts rewrites
    // the per-student totals as SECURITY DEFINER, out of the score trigger's sight.
    expectRefused(
      await graderClient
        .from("submission_reviews")
        .update({
          completed_at: completedAt,
          completed_by: plainGrader.private_profile_id,
          rubric_part_student_assignments: { "1": sub.student.private_profile_id }
        })
        .eq("id", sub.grading_review_id),
      "a grader reassigning a released review's rubric parts while completing it"
    );
    const { data: mapping, error: mappingError } = await supabase
      .from("submission_reviews")
      .select("completed_at, rubric_part_student_assignments")
      .eq("id", sub.grading_review_id)
      .single();
    expect(mappingError).toBeNull();
    expect(mapping!.completed_at).toBeNull();
    expect(mapping!.rubric_part_student_assignments ?? {}).not.toHaveProperty("1");

    // Completing it with the score unchanged still works.
    const { data, error } = await graderClient
      .from("submission_reviews")
      .update({ completed_at: completedAt, completed_by: plainGrader.private_profile_id })
      .eq("id", sub.grading_review_id)
      .select("id");
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    const completed = await review(sub.grading_review_id);
    expect(completed).toMatchObject({
      released: true,
      completed_by: plainGrader.private_profile_id,
      total_score: scoreBefore
    });
    expect(new Date(completed.completed_at!).getTime()).toBe(new Date(completedAt).getTime());

    // A Head TA holds release_grades, so may change a released score.
    const newScore = (scoreBefore ?? 0) + 7;
    const { data: rescored, error: rescoreError } = await headTaClient
      .from("submission_reviews")
      .update({ total_score: newScore })
      .eq("id", sub.grading_review_id)
      .select("id");
    expect(rescoreError).toBeNull();
    expect(rescored).toHaveLength(1);
    expect((await review(sub.grading_review_id)).total_score, "the Head TA's score was saved").toBe(newScore);
  });

  test("a review can't move to another class or submission, even in the same write as a release", async () => {
    // Grader in class B, Head TA (release_grades) in class A.
    const { client } = await headTaWhoGradesInClassB();
    const subB = await newSubmission(classB.id, assignmentB.id);
    await setReview(subB.grading_review_id, { completed: true });

    // Before: USING checked the old row (grade_submissions in class B), WITH CHECK the new row
    // (release_grades in class A), and the release trigger only NEW.class_id, so this released class
    // B's grade from class A.
    expectRefused(
      await client
        .from("submission_reviews")
        .update({ class_id: classA.id, released: true })
        .eq("id", subB.grading_review_id),
      "moving a class B review into class A and releasing it"
    );
    expectRefused(
      await client.from("submission_reviews").update({ class_id: classA.id }).eq("id", subB.grading_review_id),
      "moving a class B review into class A"
    );
    // In class B they hold grade_submissions only, so a plain release there is refused as before.
    expectRefused(
      await client.from("submission_reviews").update({ released: true }).eq("id", subB.grading_review_id),
      "releasing a class B review with grade_submissions only"
    );
    expect(await review(subB.grading_review_id)).toMatchObject({ class_id: classB.id, released: false });

    // Before: the policy never looked at submission_id, so a grader could point a review of their
    // class at another class's submission, or at another student's.
    const subA = await newSubmission();
    const otherA = await newSubmission();
    expectRefused(
      await graderClient
        .from("submission_reviews")
        .update({ submission_id: subB.submission_id })
        .eq("id", subA.grading_review_id),
      "a class A grader pointing a class A review at a class B submission"
    );
    expectRefused(
      await headTaClient
        .from("submission_reviews")
        .update({ submission_id: otherA.submission_id })
        .eq("id", subA.grading_review_id),
      "a Head TA pointing a review at another student's submission"
    );
    const { data: kept, error: keptError } = await supabase
      .from("submission_reviews")
      .select("submission_id")
      .eq("id", subA.grading_review_id)
      .single();
    expect(keptError).toBeNull();
    expect(kept!.submission_id).toBe(subA.submission_id);

    // Writing class_id and submission_id without changing them still works.
    const { data, error } = await client
      .from("submission_reviews")
      .update({ class_id: classB.id, submission_id: subB.submission_id })
      .eq("id", subB.grading_review_id)
      .select("id");
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
  });

  test("a default grader can't change a released grade", async () => {
    const sub = await newSubmission();
    const ownCheck = await addCheckAsService(sub, plainGrader);
    await setReview(sub.grading_review_id, { released: true, completed: true });

    // Before: the INSERT policy let any grader add a comment or rubric check to a released review.
    expectRefused(
      await graderClient.from("submission_comments").insert(rubricCheckRow(sub, plainGrader)),
      "a grader adding a rubric check to a released review"
    );
    expectRefused(
      await graderClient.from("submission_file_comments").insert({
        submission_id: sub.submission_id,
        submission_file_id: sub.file_id,
        submission_review_id: sub.grading_review_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id,
        comment: "Late line comment",
        line: 1,
        released: true,
        eventually_visible: true
      }),
      "a grader adding a line comment to a released review"
    );
    expectBlocked(
      await graderClient.from("submission_comments").update({ points: 0 }).eq("id", ownCheck).select("id"),
      "a grader editing their own check on a released review"
    );
    expectBlocked(
      await graderClient
        .from("submission_comments")
        .update({ deleted_at: new Date().toISOString() })
        .eq("id", ownCheck)
        .select("id"),
      "a grader deleting their own check on a released review"
    );
    expectBlocked(
      await graderClient.from("submission_reviews").update({ tweak: 5 }).eq("id", sub.grading_review_id).select("id"),
      "a grader tweaking a released, complete review"
    );
    expect(await comment(ownCheck)).toMatchObject({ points: 10, deleted_at: null });
    expect((await review(sub.grading_review_id)).tweak).toBe(0);
  });

  test("an assigned grader without release_grades can't add to a released review either", async () => {
    const sub = await newSubmission();
    await setReview(sub.grading_review_id, { released: true, completed: true });
    for (const assignee of [plainGrader, headTa]) {
      expect(
        (
          await supabase.from("review_assignments").insert({
            assignee_profile_id: assignee.private_profile_id,
            class_id: classA.id,
            assignment_id: assignment.id,
            submission_id: sub.submission_id,
            submission_review_id: sub.grading_review_id,
            rubric_id: assignment.grading_rubric_id!,
            due_date: addDays(new Date(), 3).toISOString()
          })
        ).error
      ).toBeNull();
    }

    // Before: the assignee branch never looked at release, so the assignment let the grader in.
    // isLockedByRelease (hooks/useGradingPermissions.ts) locks a staff member without release_grades.
    expectRefused(
      await graderClient.from("submission_comments").insert({ ...rubricCheckRow(sub, plainGrader), released: true }),
      "an assigned grader adding a rubric check to a released review"
    );
    expectRefused(
      await graderClient.from("submission_file_comments").insert({
        submission_id: sub.submission_id,
        submission_file_id: sub.file_id,
        submission_review_id: sub.grading_review_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id,
        comment: "Late line comment",
        line: 1,
        released: true,
        eventually_visible: true
      }),
      "an assigned grader adding a line comment to a released review"
    );
    const { data: rows, error: rowsError } = await supabase
      .from("submission_comments")
      .select("id")
      .eq("submission_review_id", sub.grading_review_id);
    expect(rowsError).toBeNull();
    expect(rows).toHaveLength(0);

    // An assigned Head TA holds release_grades, so isn't locked.
    expect(
      (await headTaClient.from("submission_comments").insert({ ...rubricCheckRow(sub, headTa), released: true })).error
    ).toBeNull();
  });

  test("changing a score tweak needs release_grades, as the tweak editor does", async () => {
    const sub = await newSubmission();
    const tweaks: Database["public"]["Tables"]["submission_reviews"]["Update"][] = [
      { tweak: 5 },
      { tweak_note: "Late penalty" },
      { per_student_tweaks: { [sub.student.private_profile_id]: 2 } },
      { per_student_tweak_notes: { [sub.student.private_profile_id]: "Extra credit" } }
    ];
    // Before: the review is unreleased, so the grade_submissions branch let a grader write any of these.
    for (const change of tweaks) {
      expectRefused(
        await graderClient.from("submission_reviews").update(change).eq("id", sub.grading_review_id),
        `a grader changing ${Object.keys(change)[0]}`
      );
    }
    // Assigned to the review, the grader also passes the assignee branch; the tweak still needs it.
    expect(
      (
        await supabase.from("review_assignments").insert({
          assignee_profile_id: plainGrader.private_profile_id,
          class_id: classA.id,
          assignment_id: assignment.id,
          submission_id: sub.submission_id,
          submission_review_id: sub.grading_review_id,
          rubric_id: assignment.grading_rubric_id!,
          due_date: addDays(new Date(), 3).toISOString()
        })
      ).error
    ).toBeNull();
    expectRefused(
      await graderClient.from("submission_reviews").update({ tweak: 5 }).eq("id", sub.grading_review_id),
      "an assigned grader changing the tweak"
    );

    // Writing the tweak columns without changing them still works.
    const { data: unchanged, error: unchangedError } = await graderClient
      .from("submission_reviews")
      .update({ tweak: 0, tweak_note: null, per_student_tweaks: null, per_student_tweak_notes: null })
      .eq("id", sub.grading_review_id)
      .select("id");
    expect(unchangedError).toBeNull();
    expect(unchanged).toHaveLength(1);

    // A Head TA and an instructor hold release_grades.
    expect(
      (await headTaClient.from("submission_reviews").update({ tweak: 3 }).eq("id", sub.grading_review_id)).error
    ).toBeNull();
    expect(
      (
        await instructorClient
          .from("submission_reviews")
          .update({ tweak_note: "Redo credit" })
          .eq("id", sub.grading_review_id)
      ).error
    ).toBeNull();
    const { data: final, error: finalError } = await supabase
      .from("submission_reviews")
      .select("tweak, tweak_note, per_student_tweaks, per_student_tweak_notes")
      .eq("id", sub.grading_review_id)
      .single();
    expect(finalError).toBeNull();
    expect(final).toEqual({
      tweak: 3,
      tweak_note: "Redo credit",
      per_student_tweaks: null,
      per_student_tweak_notes: null
    });
  });

  test("a default grader can't release one comment before its review: insert, flip, move, or as an assignee", async () => {
    const sub = await newSubmission();
    const released = async (table: "submission_comments" | "submission_file_comments", id: number) => {
      const { data, error } = await supabase.from(table).select("released").eq("id", id).single();
      expect(error).toBeNull();
      return data!.released;
    };
    const fileRow = (author: TestingUser, isReleased: boolean) => ({
      submission_id: sub.submission_id,
      submission_file_id: sub.file_id,
      submission_review_id: sub.grading_review_id,
      class_id: classA.id,
      author: author.private_profile_id,
      comment: "Line comment",
      line: 1,
      released: isReleased,
      eventually_visible: true
    });

    // Before: the grade_submissions branch only checked the review, so a grader could insert a
    // released comment on an unreleased review and the student would see it.
    expectRefused(
      await graderClient.from("submission_comments").insert({ ...rubricCheckRow(sub, plainGrader), released: true }),
      "a grader inserting a released rubric check on an unreleased review"
    );
    expectRefused(
      await graderClient.from("submission_file_comments").insert(fileRow(plainGrader, true)),
      "a grader inserting a released line comment on an unreleased review"
    );

    // Their own unreleased comments, as the screens write them, still work.
    const { data: ownCheck, error: ownCheckError } = await graderClient
      .from("submission_comments")
      .insert(rubricCheckRow(sub, plainGrader))
      .select("id")
      .single();
    expect(ownCheckError).toBeNull();
    const { data: ownLine, error: ownLineError } = await graderClient
      .from("submission_file_comments")
      .insert(fileRow(plainGrader, false))
      .select("id")
      .single();
    expect(ownLineError).toBeNull();

    // Before: the UPDATE policy let them flip their own comment to released.
    expectRefused(
      await graderClient.from("submission_comments").update({ released: true }).eq("id", ownCheck!.id),
      "a grader flipping their own rubric check to released"
    );
    expectRefused(
      await graderClient.from("submission_file_comments").update({ released: true }).eq("id", ownLine!.id),
      "a grader flipping their own line comment to released"
    );
    // Editing it without touching released still works.
    const { data: edited, error: editError } = await graderClient
      .from("submission_comments")
      .update({ comment: "Edited", released: false })
      .eq("id", ownCheck!.id)
      .select("id");
    expect(editError).toBeNull();
    expect(edited).toHaveLength(1);

    // A comment with no review is released as before, but can't be moved onto the unreleased review.
    const { data: loose, error: looseError } = await graderClient
      .from("submission_comments")
      .insert({
        submission_id: sub.submission_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id,
        comment: "A note with no review",
        released: true,
        eventually_visible: true
      })
      .select("id")
      .single();
    expect(looseError).toBeNull();
    expectRefused(
      await graderClient
        .from("submission_comments")
        .update({ submission_review_id: sub.grading_review_id })
        .eq("id", loose!.id),
      "a grader moving a released comment onto an unreleased review"
    );

    // Assigned to the review, the grader also passes the assignee branch; that doesn't help either.
    expect(
      (
        await supabase.from("review_assignments").insert({
          assignee_profile_id: plainGrader.private_profile_id,
          class_id: classA.id,
          assignment_id: assignment.id,
          submission_id: sub.submission_id,
          submission_review_id: sub.grading_review_id,
          rubric_id: assignment.grading_rubric_id!,
          due_date: addDays(new Date(), 3).toISOString()
        })
      ).error
    ).toBeNull();
    expectRefused(
      await graderClient.from("submission_comments").insert({ ...rubricCheckRow(sub, plainGrader), released: true }),
      "an assigned grader inserting a released rubric check"
    );

    expect(await released("submission_comments", ownCheck!.id)).toBe(false);
    expect(await released("submission_file_comments", ownLine!.id)).toBe(false);
    const { data: releasedRows, error: releasedError } = await supabase
      .from("submission_comments")
      .select("id")
      .eq("submission_review_id", sub.grading_review_id)
      .eq("released", true);
    expect(releasedError).toBeNull();
    expect(releasedRows).toHaveLength(0);

    // An instructor can do both.
    const { error: instructorInsertError } = await instructorClient
      .from("submission_file_comments")
      .insert(fileRow(instructor, true));
    expect(instructorInsertError).toBeNull();
    const { data: flipped, error: flipError } = await instructorClient
      .from("submission_comments")
      .update({ released: true })
      .eq("id", ownCheck!.id)
      .select("id");
    expect(flipError).toBeNull();
    expect(flipped).toHaveLength(1);
    expect(await released("submission_comments", ownCheck!.id)).toBe(true);
  });

  test("#1353: a TA with release_grades edits an already released grade", async () => {
    const sub = await newSubmission();
    // The original grader's check, released to the student.
    const gradersCheck = await addCheckAsService(sub, plainGrader);
    await setReview(sub.grading_review_id, { released: true, completed: true });

    // A redo: the Head TA changes the other TA's check, takes it off, adds a new one, and tweaks.
    const { data: edited, error: editError } = await headTaClient
      .from("submission_comments")
      .update({ points: 4, comment: "Redo: partial credit" })
      .eq("id", gradersCheck)
      .select("id");
    expect(editError).toBeNull();
    expect(edited).toHaveLength(1);
    expect(await comment(gradersCheck)).toMatchObject({ points: 4, comment: "Redo: partial credit" });

    const { data: removed, error: removeError } = await headTaClient
      .from("submission_comments")
      .update({ deleted_at: new Date().toISOString() })
      .eq("id", gradersCheck)
      .select("id");
    expect(removeError).toBeNull();
    expect(removed).toHaveLength(1);

    const { data: added, error: addError } = await headTaClient
      .from("submission_comments")
      .insert({ ...rubricCheckRow(sub, headTa), released: true })
      .select("id");
    expect(addError).toBeNull();
    expect(added).toHaveLength(1);

    const { data: tweaked, error: tweakError } = await headTaClient
      .from("submission_reviews")
      .update({ tweak: 2 })
      .eq("id", sub.grading_review_id)
      .select("id");
    expect(tweakError).toBeNull();
    expect(tweaked).toHaveLength(1);
    expect(await review(sub.grading_review_id)).toMatchObject({ released: true, tweak: 2 });
  });

  test("a TA with release_grades releases and unreleases, directly and through the RPCs", async () => {
    const sub = await newSubmission();
    await setReview(sub.grading_review_id, { completed: true });

    const { data: released, error: releaseError } = await headTaClient.rpc("release_grading_reviews_for_submissions", {
      p_assignment_id: assignment.id,
      p_submission_ids: [sub.submission_id]
    });
    expect(releaseError).toBeNull();
    expect(released).toBe(1);
    expect((await review(sub.grading_review_id)).released).toBe(true);

    const { error: unreleaseError } = await headTaClient
      .from("submission_reviews")
      .update({ released: false })
      .eq("id", sub.grading_review_id);
    expect(unreleaseError).toBeNull();
    expect((await review(sub.grading_review_id)).released).toBe(false);

    // Release all and Unrelease all work for them too (the PR body says so).
    const { error: allError } = await headTaClient.rpc("release_all_grading_reviews_for_assignment", {
      assignment_id: assignment.id
    });
    expect(allError).toBeNull();
    expect((await review(sub.grading_review_id)).released).toBe(true);
    const { error: unreleaseAllError } = await headTaClient.rpc("unrelease_all_grading_reviews_for_assignment", {
      assignment_id: assignment.id
    });
    expect(unreleaseAllError).toBeNull();
    expect((await review(sub.grading_review_id)).released).toBe(false);
  });

  test("release_grades in one class doesn't reach another class", async () => {
    const subB = await newSubmission(classB.id, assignmentB.id);
    await setReview(subB.grading_review_id, { released: true, completed: true });

    expectBlocked(
      await headTaClient
        .from("submission_reviews")
        .update({ released: false, tweak: 9 })
        .eq("id", subB.grading_review_id)
        .select("id"),
      "a class A Head TA changing a class B review"
    );
    const { error } = await headTaClient.from("submission_comments").insert({
      ...rubricCheckRow(subB, headTa, classB.id),
      rubric_check_id: null
    });
    expect(error, "a class A Head TA adding a comment to a class B review").not.toBeNull();
    expect(await review(subB.grading_review_id)).toMatchObject({ released: true, tweak: 0 });

    // A comment that claims class A but points at class B's review is refused too.
    expect(
      (
        await graderClient.from("submission_comments").insert({
          ...rubricCheckRow(subB, plainGrader, classA.id),
          rubric_check_id: null
        })
      ).error,
      "a class A grader attaching a comment to a class B review"
    ).not.toBeNull();
    for (const table of ["submission_comments", "submission_file_comments"] as const) {
      const { data: rows, error: rowsError } = await supabase
        .from(table)
        .select("id")
        .eq("submission_review_id", subB.grading_review_id);
      expect(rowsError).toBeNull();
      expect(rows, `nothing was added to class B's review in ${table}`).toHaveLength(0);
    }

    // Class B's own instructor still can.
    const instructorBClient = await createAuthenticatedClient(instructorB);
    const { error: ownError } = await instructorBClient
      .from("submission_reviews")
      .update({ released: false })
      .eq("id", subB.grading_review_id);
    expect(ownError).toBeNull();
    expect((await review(subB.grading_review_id)).released).toBe(false);
  });

  test("release_grades in class A can't attach a comment to a class B review the caller can read", async () => {
    // The caller grades in class B, so they can read its unreleased review, and holds release_grades
    // only in class A. The comments are unreleased, so the comment-release trigger stays out of it
    // and only the INSERT policy's class check refuses them.
    const { inA, inB, client } = await headTaWhoGradesInClassB();
    const subB = await newSubmission(classB.id, assignmentB.id);
    const artifactB = await newArtifact(subB, classB.id);
    const onReviewB = { submission_id: subB.submission_id, submission_review_id: subB.grading_review_id };
    const unreleased = { comment: "Comment", released: false, eventually_visible: true };

    // Before: the release_grades branch checked only the comment's class_id.
    expectRefused(
      await client
        .from("submission_comments")
        .insert({ ...onReviewB, ...unreleased, class_id: classA.id, author: inA.private_profile_id }),
      "a class A release manager attaching a comment to a class B review"
    );
    expectRefused(
      await client.from("submission_file_comments").insert({
        ...onReviewB,
        ...unreleased,
        class_id: classA.id,
        author: inA.private_profile_id,
        submission_file_id: subB.file_id,
        line: 1
      }),
      "a class A release manager attaching a line comment to a class B review"
    );
    expectRefused(
      await client.from("submission_artifact_comments").insert({
        ...onReviewB,
        ...unreleased,
        class_id: classA.id,
        author: inA.private_profile_id,
        submission_artifact_id: artifactB
      }),
      "a class A release manager attaching an artifact comment to a class B review"
    );
    for (const table of ["submission_comments", "submission_file_comments", "submission_artifact_comments"] as const) {
      const { data: rows, error } = await supabase
        .from(table)
        .select("id")
        .eq("submission_review_id", subB.grading_review_id);
      expect(error).toBeNull();
      expect(rows, `nothing was added to class B's review in ${table}`).toHaveLength(0);
    }

    // The same comment filed under class B, where they grade, goes in.
    const { error: ownClassError } = await client
      .from("submission_comments")
      .insert({ ...onReviewB, ...unreleased, class_id: classB.id, author: inB.private_profile_id });
    expect(ownClassError).toBeNull();
  });

  test("an assignee can't file a comment on their review under another class", async () => {
    const sub = await newSubmission();
    const artifact = await newArtifact(sub);
    // The coordinator holds no capability in either class, so only the assignee branch admits them.
    await assignToGradingReview(coordinator, sub);
    const studentClient = await createAuthenticatedClient(sub.student);
    const selfReviewId = await assignedSelfReview(sub);
    const inClassB = { class_id: classB.id, released: false, eventually_visible: true, comment: "Comment" };

    // Before: the assignee branch never read the comment's class_id, so these were filed under class B.
    expectRefused(
      await coordinatorClient.from("submission_comments").insert({
        ...inClassB,
        submission_id: sub.submission_id,
        submission_review_id: sub.grading_review_id,
        author: coordinator.private_profile_id
      }),
      "an assignee filing a comment under another class"
    );
    expectRefused(
      await coordinatorClient.from("submission_file_comments").insert({
        ...inClassB,
        submission_id: sub.submission_id,
        submission_review_id: sub.grading_review_id,
        author: coordinator.private_profile_id,
        submission_file_id: sub.file_id,
        line: 1
      }),
      "an assignee filing a line comment under another class"
    );
    expectRefused(
      await coordinatorClient.from("submission_artifact_comments").insert({
        ...inClassB,
        submission_id: sub.submission_id,
        submission_review_id: sub.grading_review_id,
        author: coordinator.private_profile_id,
        submission_artifact_id: artifact
      }),
      "an assignee filing an artifact comment under another class"
    );
    expectRefused(
      await studentClient.from("submission_comments").insert({
        ...inClassB,
        submission_id: sub.submission_id,
        submission_review_id: selfReviewId,
        author: sub.student.private_profile_id
      }),
      "a student filing a self-review comment under another class"
    );
    for (const table of ["submission_comments", "submission_file_comments", "submission_artifact_comments"] as const) {
      const { data: rows, error } = await supabase
        .from(table)
        .select("id")
        .eq("class_id", classB.id)
        .eq("submission_id", sub.submission_id);
      expect(error).toBeNull();
      expect(rows, `nothing was filed under class B in ${table}`).toHaveLength(0);
    }

    // Under its own class, the assignment lets the coordinator comment.
    const { error: ownClassError } = await coordinatorClient.from("submission_comments").insert({
      ...inClassB,
      class_id: classA.id,
      submission_id: sub.submission_id,
      submission_review_id: sub.grading_review_id,
      author: coordinator.private_profile_id
    });
    expect(ownClassError).toBeNull();
  });

  test("a comment stays with its submission: its review is that submission's, and with no review it names that submission's class", async () => {
    const sub = await newSubmission();
    const other = await newSubmission();
    const subB = await newSubmission(classB.id, assignmentB.id);
    const artifact = await newArtifact(sub);
    const studentClient = await createAuthenticatedClient(sub.student);
    // The comment is on `sub`, but its review is the other student's.
    const crossed = { submission_id: sub.submission_id, grading_review_id: other.grading_review_id };

    // Before: each branch checked only that the review was in the comment's class, so one rubric
    // check could change the other student's score and show on this student's submission.
    expectRefused(
      await graderClient.from("submission_comments").insert(rubricCheckRow(crossed, plainGrader)),
      "a grader attaching a check to another submission's review"
    );
    expectRefused(
      await headTaClient.from("submission_comments").insert(rubricCheckRow(crossed, headTa)),
      "a Head TA attaching a check to another submission's review"
    );
    expectRefused(
      await graderClient.from("submission_file_comments").insert({
        submission_id: sub.submission_id,
        submission_file_id: sub.file_id,
        submission_review_id: other.grading_review_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id,
        comment: "Line comment",
        line: 1,
        released: false,
        eventually_visible: true
      }),
      "a grader attaching a line comment to another submission's review"
    );
    expectRefused(
      await graderClient.from("submission_artifact_comments").insert({
        submission_id: sub.submission_id,
        submission_artifact_id: artifact,
        submission_review_id: other.grading_review_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id,
        comment: "Artifact comment",
        released: false,
        eventually_visible: true
      }),
      "a grader attaching an artifact comment to another submission's review"
    );
    // The assignee branch: assigned to the other review only.
    await assignToGradingReview(coordinator, other);
    expectRefused(
      await coordinatorClient
        .from("submission_comments")
        .insert({ ...rubricCheckRow(crossed, coordinator), rubric_check_id: null }),
      "an assignee attaching a comment on another submission to their review"
    );

    // An edit can't cross them either.
    const ownCheck = await addCheckAsService(sub, plainGrader);
    expectRefused(
      await graderClient
        .from("submission_comments")
        .update({ submission_review_id: other.grading_review_id })
        .eq("id", ownCheck),
      "a grader pointing their check at another submission's review"
    );
    expectRefused(
      await headTaClient
        .from("submission_comments")
        .update({ submission_review_id: other.grading_review_id })
        .eq("id", ownCheck),
      "a Head TA pointing a check at another submission's review"
    );

    // With no review, the comment's class must be its submission's. Before, the capability branches
    // checked only the comment's class_id, and the owner branch only the submission.
    const loose = { comment: "A note", released: true, eventually_visible: true };
    expectRefused(
      await headTaClient.from("submission_comments").insert({
        ...loose,
        submission_id: subB.submission_id,
        class_id: classA.id,
        author: headTa.private_profile_id
      }),
      "a class A Head TA posting on a class B submission"
    );
    expectRefused(
      await graderClient.from("submission_comments").insert({
        ...loose,
        submission_id: subB.submission_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id
      }),
      "a class A grader posting on a class B submission"
    );
    expectRefused(
      await studentClient.from("submission_comments").insert({
        ...loose,
        submission_id: sub.submission_id,
        class_id: classB.id,
        author: sub.student.private_profile_id
      }),
      "a student filing a comment on their own submission under another class"
    );
    const looseNote = await graderClient
      .from("submission_comments")
      .insert({
        ...loose,
        submission_id: sub.submission_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id
      })
      .select("id")
      .single();
    expect(looseNote.error).toBeNull();
    expectRefused(
      await graderClient
        .from("submission_comments")
        .update({ submission_id: subB.submission_id })
        .eq("id", looseNote.data!.id),
      "a grader moving their note onto a class B submission"
    );

    for (const table of ["submission_comments", "submission_file_comments", "submission_artifact_comments"] as const) {
      const { data: rows, error } = await supabase
        .from(table)
        .select("id")
        .eq("submission_review_id", other.grading_review_id);
      expect(error).toBeNull();
      expect(rows, `nothing landed on the other review in ${table}`).toHaveLength(0);
    }
    const { data: onB, error: onBError } = await supabase
      .from("submission_comments")
      .select("id")
      .in("submission_id", [subB.submission_id]);
    expect(onBError).toBeNull();
    expect(onB, "nothing was posted on the class B submission").toHaveLength(0);
    const { data: kept, error: keptError } = await supabase
      .from("submission_comments")
      .select("submission_id, submission_review_id")
      .in("id", [ownCheck, looseNote.data!.id])
      .order("id");
    expect(keptError).toBeNull();
    expect(kept).toEqual([
      { submission_id: sub.submission_id, submission_review_id: sub.grading_review_id },
      { submission_id: sub.submission_id, submission_review_id: null }
    ]);
  });

  test("a comment can't be edited to point at another class's review", async () => {
    const subA = await newSubmission();
    const subB = await newSubmission(classB.id, assignmentB.id);
    const headTaCheck = await addCheckAsService(subA, headTa);
    const graderCheck = await addCheckAsService(subA, plainGrader);
    const { data: lineComment, error: lineError } = await supabase
      .from("submission_file_comments")
      .insert({
        submission_id: subA.submission_id,
        submission_file_id: subA.file_id,
        submission_review_id: subA.grading_review_id,
        class_id: classA.id,
        author: headTa.private_profile_id,
        comment: "Line comment",
        line: 1,
        released: false,
        eventually_visible: true
      })
      .select("id")
      .single();
    expect(lineError).toBeNull();

    // The Head TA holds release_grades in class A, and the comments stay in class A. Before, the
    // release_grades branch checked only the comment's class_id, so these moved onto class B's grade.
    const toClassB = { submission_review_id: subB.grading_review_id };
    expectRefused(
      await headTaClient.from("submission_comments").update(toClassB).eq("id", headTaCheck).select("id"),
      "a class A Head TA moving a rubric check onto a class B review"
    );
    expectRefused(
      await headTaClient.from("submission_file_comments").update(toClassB).eq("id", lineComment!.id).select("id"),
      "a class A Head TA moving a line comment onto a class B review"
    );
    // The author branch (grade_submissions, own comment, unreleased review) is checked the same way.
    expectRefused(
      await graderClient.from("submission_comments").update(toClassB).eq("id", graderCheck).select("id"),
      "a class A grader moving their own rubric check onto a class B review"
    );

    for (const [table, id] of [
      ["submission_comments", headTaCheck],
      ["submission_comments", graderCheck],
      ["submission_file_comments", lineComment!.id]
    ] as const) {
      const { data: row, error } = await supabase.from(table).select("submission_review_id").eq("id", id).single();
      expect(error).toBeNull();
      expect(row!.submission_review_id, `${table} ${id} still points at class A's review`).toBe(subA.grading_review_id);
    }

    // Editing the comment in place still works.
    const { data: edited, error: editError } = await headTaClient
      .from("submission_comments")
      .update({ comment: "Edited by the Head TA" })
      .eq("id", headTaCheck)
      .select("id");
    expect(editError).toBeNull();
    expect(edited).toHaveLength(1);
    expect((await comment(headTaCheck)).comment).toBe("Edited by the Head TA");
  });

  /**
   * A review's score with no comment on it yet. A new review stores total_score 0 until something
   * recomputes it, which may not be what its rubric gives, so recompute it first.
   */
  async function computedScore(reviewId: number) {
    expect(
      (await supabase.rpc("_submission_review_recompute_scores", { p_submission_review_id: reviewId })).error
    ).toBeNull();
    return (await review(reviewId)).total_score;
  }

  test("a comment moved to another review comes off the first review's score", async () => {
    const sub = await newSubmission();
    const selfReviewId = await assignedSelfReview(sub);
    const scoreBefore = await computedScore(sub.grading_review_id);
    const check = await addCheckAsService(sub, headTa);
    const scoreWithCheck = (await review(sub.grading_review_id)).total_score;
    expect(scoreWithCheck, "the check counts on the grading review").not.toBe(scoreBefore);

    // A Head TA (release_grades) moves it to the same submission's self-review. Before, the
    // recompute ran only for the review it moved to, so the grading review kept its points.
    const { data: moved, error: moveError } = await headTaClient
      .from("submission_comments")
      .update({ submission_review_id: selfReviewId })
      .eq("id", check)
      .select("id");
    expect(moveError).toBeNull();
    expect(moved).toHaveLength(1);
    expect((await review(sub.grading_review_id)).total_score, "the grading review lost the check").toBe(scoreBefore);
  });

  test("a comment that already points at another submission's review can be repaired, but not kept that way", async () => {
    const sub = await newSubmission();
    const other = await newSubmission();
    const subScoreBefore = await computedScore(sub.grading_review_id);
    const otherScoreBefore = await computedScore(other.grading_review_id);
    // The INSERT policies before #1010 allowed this: a check on `sub` counted on `other`'s review.
    const { data: crossed, error: crossedError } = await supabase
      .from("submission_comments")
      .insert(
        rubricCheckRow({ submission_id: sub.submission_id, grading_review_id: other.grading_review_id }, plainGrader)
      )
      .select("id")
      .single();
    expect(crossedError).toBeNull();
    const otherScoreWithCheck = (await review(other.grading_review_id)).total_score;
    expect(otherScoreWithCheck).not.toBe(otherScoreBefore);
    expect((await review(sub.grading_review_id)).total_score, "the check doesn't count on its own review yet").toBe(
      subScoreBefore
    );

    // An edit that leaves it crossed is refused.
    expectRefused(
      await graderClient.from("submission_comments").update({ comment: "Still crossed" }).eq("id", crossed!.id),
      "the author editing a crossed comment without repairing it"
    );
    expect((await comment(crossed!.id)).comment).toBe("Applied check");

    // Before, USING had the same check, so no one could reach the row to repair it. Now its author
    // (grade_submissions, unreleased review) can point it at its own submission's review.
    const { data: repaired, error: repairError } = await graderClient
      .from("submission_comments")
      .update({ submission_review_id: sub.grading_review_id })
      .eq("id", crossed!.id)
      .select("id");
    expect(repairError).toBeNull();
    expect(repaired).toHaveLength(1);
    const { data: row, error: rowError } = await supabase
      .from("submission_comments")
      .select("submission_review_id")
      .eq("id", crossed!.id)
      .single();
    expect(rowError).toBeNull();
    expect(row!.submission_review_id).toBe(sub.grading_review_id);
    expect((await review(other.grading_review_id)).total_score, "the other review lost the check").toBe(
      otherScoreBefore
    );
    // Read without recomputing again: the repair's own recompute must have counted it on `sub`.
    expect(
      (await review(sub.grading_review_id)).total_score - subScoreBefore,
      "the repaired review gained what the other lost"
    ).toBeCloseTo(otherScoreWithCheck - otherScoreBefore);
  });

  test("staff without grade_submissions edit their own comments only on a review they are assigned to", async () => {
    const sub = await newSubmission();
    const artifact = await newArtifact(sub);
    // The coordinator's comments from before their role lost grade_submissions, on an unreleased,
    // incomplete review.
    const onReview = {
      submission_id: sub.submission_id,
      submission_review_id: sub.grading_review_id,
      class_id: classA.id,
      author: coordinator.private_profile_id,
      comment: "Applied before",
      points: 10,
      released: false,
      eventually_visible: true
    };
    const ids = {
      submission_comments: (await supabase.from("submission_comments").insert(onReview).select("id").single()).data!.id,
      submission_file_comments: (
        await supabase
          .from("submission_file_comments")
          .insert({ ...onReview, submission_file_id: sub.file_id, line: 1 })
          .select("id")
          .single()
      ).data!.id,
      submission_artifact_comments: (
        await supabase
          .from("submission_artifact_comments")
          .insert({ ...onReview, submission_artifact_id: artifact })
          .select("id")
          .single()
      ).data!.id
    };

    // Before: the author branch let anyone edit their own comment while the review was incomplete,
    // the path meant for students.
    for (const [table, id] of Object.entries(ids) as [keyof typeof ids, number][]) {
      expectBlocked(
        await coordinatorClient.from(table).update({ points: 0 }).eq("id", id).select("id"),
        `a coordinator changing the points of their own ${table} row`
      );
      expectBlocked(
        await coordinatorClient.from(table).update({ deleted_at: new Date().toISOString() }).eq("id", id).select("id"),
        `a coordinator deleting their own ${table} row`
      );
      const { data: row, error } = await supabase.from(table).select("points, deleted_at").eq("id", id).single();
      expect(error).toBeNull();
      expect(row, `${table} ${id} is unchanged`).toEqual({ points: 10, deleted_at: null });
    }

    // Assigned to the review, they can, as the INSERT policy lets them add to it.
    await assignToGradingReview(coordinator, sub);
    for (const [table, id] of Object.entries(ids) as [keyof typeof ids, number][]) {
      const { data, error } = await coordinatorClient.from(table).update({ points: 3 }).eq("id", id).select("id");
      expect(error).toBeNull();
      expect(data, `an assigned coordinator editing their own ${table} row`).toHaveLength(1);
    }
  });

  test("a grader can't edit their own comment once it is released ahead of its review", async () => {
    const sub = await newSubmission();
    const ownCheck = await addCheckAsService(sub, plainGrader);
    const { data: line, error: lineError } = await supabase
      .from("submission_file_comments")
      .insert({
        submission_id: sub.submission_id,
        submission_file_id: sub.file_id,
        submission_review_id: sub.grading_review_id,
        class_id: classA.id,
        author: plainGrader.private_profile_id,
        comment: "Line comment",
        points: 10,
        line: 1,
        released: false,
        eventually_visible: true
      })
      .select("id")
      .single();
    expect(lineError).toBeNull();

    // An instructor releases both comments early, so the student sees them.
    for (const [table, id] of [
      ["submission_comments", ownCheck],
      ["submission_file_comments", line!.id]
    ] as const) {
      const { data, error } = await instructorClient.from(table).update({ released: true }).eq("id", id).select("id");
      expect(error).toBeNull();
      expect(data).toHaveLength(1);
    }

    // Before: the author branch looked only at the review's release, so the grader could still
    // change or delete what the student had been shown.
    for (const [table, id] of [
      ["submission_comments", ownCheck],
      ["submission_file_comments", line!.id]
    ] as const) {
      expectBlocked(
        await graderClient.from(table).update({ points: 0 }).eq("id", id).select("id"),
        `a grader changing the points of their own released ${table} row`
      );
      expectBlocked(
        await graderClient.from(table).update({ deleted_at: new Date().toISOString() }).eq("id", id).select("id"),
        `a grader deleting their own released ${table} row`
      );
      const { data: row, error } = await supabase.from(table).select("points, deleted_at").eq("id", id).single();
      expect(error).toBeNull();
      expect(row).toEqual({ points: 10, deleted_at: null });
    }

    // Once the instructor takes the release back, it is theirs to edit again.
    expect(
      (await instructorClient.from("submission_comments").update({ released: false }).eq("id", ownCheck)).error
    ).toBeNull();
    const { data: edited, error: editError } = await graderClient
      .from("submission_comments")
      .update({ points: 3 })
      .eq("id", ownCheck)
      .select("id");
    expect(editError).toBeNull();
    expect(edited).toHaveLength(1);
  });

  test("a custom role without grade_submissions can't grade or finalize", async () => {
    const sub = await newSubmission();
    expectRefused(
      await coordinatorClient.from("submission_comments").insert(rubricCheckRow(sub, coordinator)),
      "a coordinator applying a rubric check"
    );
    expectBlocked(
      await coordinatorClient
        .from("submission_reviews")
        .update({ completed_at: new Date().toISOString(), completed_by: coordinator.private_profile_id })
        .eq("id", sub.grading_review_id)
        .select("id"),
      "a coordinator marking a review complete"
    );
    expectRefused(
      await coordinatorClient.rpc("check_grading_completion_eligibility", { p_assignment_id: assignment.id }),
      "a coordinator checking Finalize Grading"
    );
    expectRefused(
      await coordinatorClient.rpc("complete_eligible_grading_reviews", { p_assignment_id: assignment.id }),
      "a coordinator running Finalize Grading"
    );
    expect((await review(sub.grading_review_id)).completed_at).toBeNull();

    // A default grader still can: once the review has its required checks, Finalize Grading
    // completes it in their name.
    const { data: required, error: requiredError } = await supabase
      .from("rubric_checks")
      .select("id")
      .eq("rubric_id", assignment.grading_rubric_id!)
      .eq("is_required", true);
    expect(requiredError).toBeNull();
    expect(required!.length).toBeGreaterThan(0);
    for (const check of required!) {
      expect(
        (
          await supabase
            .from("submission_comments")
            .insert({ ...rubricCheckRow(sub, plainGrader), rubric_check_id: check.id })
        ).error
      ).toBeNull();
    }
    const { data: eligibility, error } = await graderClient.rpc("check_grading_completion_eligibility", {
      p_assignment_id: assignment.id
    });
    expect(error).toBeNull();
    expect(eligibility![0].completable).toBeGreaterThan(0);
    const { data: finalized, error: finalizeError } = await graderClient.rpc("complete_eligible_grading_reviews", {
      p_assignment_id: assignment.id
    });
    expect(finalizeError).toBeNull();
    expect(finalized).toBeGreaterThan(0);
    const completed = await review(sub.grading_review_id);
    expect(completed.completed_at).not.toBeNull();
    expect(completed.completed_by).toBe(plainGrader.private_profile_id);
  });

  test("instructors are unchanged: they release, unrelease and change released grades", async () => {
    const sub = await newSubmission();
    const gradersCheck = await addCheckAsService(sub, plainGrader);
    await setReview(sub.grading_review_id, { completed: true });

    expect(
      (await instructorClient.from("submission_reviews").update({ released: true }).eq("id", sub.grading_review_id))
        .error
    ).toBeNull();
    // An update RLS hides changes 0 rows without an error, so make sure the release took before
    // testing edits to a released grade.
    expect((await review(sub.grading_review_id)).released, "the instructor released the review").toBe(true);
    const { data: edited, error: editError } = await instructorClient
      .from("submission_comments")
      .update({ points: 7 })
      .eq("id", gradersCheck)
      .select("id");
    expect(editError).toBeNull();
    expect(edited).toHaveLength(1);
    expect(
      (
        await instructorClient
          .from("submission_comments")
          .insert({ ...rubricCheckRow(sub, instructor), released: true })
      ).error
    ).toBeNull();
    expect(
      (await instructorClient.from("submission_reviews").update({ released: false }).eq("id", sub.grading_review_id))
        .error
    ).toBeNull();
    expect((await review(sub.grading_review_id)).released).toBe(false);
  });

  test("students are unchanged: a self-review rubric check and a comment on their own submission still work", async () => {
    const sub = await newSubmission();
    const studentClient = await createAuthenticatedClient(sub.student);

    const selfReviewId = await assignedSelfReview(sub);

    // The assignee branch of the INSERT policy, with its hard-deadline check.
    const { data: selfCheck, error: selfCheckError } = await studentClient
      .from("submission_comments")
      .insert({
        submission_id: sub.submission_id,
        submission_review_id: selfReviewId,
        class_id: classA.id,
        author: sub.student.private_profile_id,
        comment: "My self-review",
        rubric_check_id: selfReviewCheckId,
        points: 5,
        released: false,
        eventually_visible: true
      })
      .select("id")
      .single();
    expect(selfCheckError).toBeNull();

    // The student branch of the UPDATE policy: their own row while the review is incomplete.
    const { data: selfEdited, error: selfEditError } = await studentClient
      .from("submission_comments")
      .update({ comment: "My self-review, edited" })
      .eq("id", selfCheck!.id)
      .select("id");
    expect(selfEditError).toBeNull();
    expect(selfEdited).toHaveLength(1);

    // The non-review branch: a comment on their own submission with no review, released as the
    // screens write it.
    const { error: ownError } = await studentClient.from("submission_comments").insert({
      submission_id: sub.submission_id,
      class_id: classA.id,
      author: sub.student.private_profile_id,
      comment: "A question about my submission",
      released: true,
      eventually_visible: true
    });
    expect(ownError).toBeNull();

    // And a student still can't grade: no rubric check on their own grading review.
    expect(
      (await studentClient.from("submission_comments").insert(rubricCheckRow(sub, sub.student))).error,
      "a student applying a check to their own grading review"
    ).not.toBeNull();
  });

  test("a student releasing a comment early gets the not-allowed refusal, not a missing-table error", async () => {
    const sub = await newSubmission();
    const studentClient = await createAuthenticatedClient(sub.student);
    const selfReviewId = await assignedSelfReview(sub);

    // The release trigger runs as the student, before the INSERT policy, on both reviews.
    expectRefused(
      await studentClient.from("submission_comments").insert({
        submission_id: sub.submission_id,
        submission_review_id: selfReviewId,
        class_id: classA.id,
        author: sub.student.private_profile_id,
        comment: "My self-review, released",
        rubric_check_id: selfReviewCheckId,
        points: 5,
        released: true,
        eventually_visible: true
      }),
      "a student inserting a released comment on their own self-review"
    );
    expectRefused(
      await studentClient
        .from("submission_comments")
        .insert({ ...rubricCheckRow(sub, sub.student), rubric_check_id: null, released: true }),
      "a student inserting a released comment on their own grading review"
    );
    const { data: rows, error } = await supabase
      .from("submission_comments")
      .select("id")
      .eq("submission_id", sub.submission_id);
    expect(error).toBeNull();
    expect(rows).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Moving a comment to a review that is being released
  // ---------------------------------------------------------------------------

  /** Ends a raw connection's transaction, whatever state it is in, and closes it. */
  async function closePg(...clients: PgClient[]) {
    for (const c of clients) {
      await c.query("ROLLBACK").catch(() => undefined);
      await c.end();
    }
  }

  async function commentReview(id: number) {
    const { data, error } = await supabase
      .from("submission_comments")
      .select("submission_review_id, released, deleted_at")
      .eq("id", id)
      .single();
    expect(error).toBeNull();
    return data!;
  }

  test("a grader's move to a review released while it waits is refused once the release commits", async () => {
    const sub = await newSubmission();
    const selfReviewId = await assignedSelfReview(sub);
    const check = await addCheckAsService(sub, plainGrader);
    const releaser = await privilegedClient();
    const mover = await privilegedClient();
    const monitor = await privilegedClient();
    try {
      // The instructor releases the self-review and holds the transaction open.
      await beginAsUser(releaser, instructor.user_id);
      await releaser.query("UPDATE public.submission_reviews SET released = true WHERE id = $1", [selfReviewId]);

      // The grader moves their unreleased check there. The policy's snapshot still shows it unreleased.
      await beginAsUser(mover, plainGrader.user_id);
      const moverPid = await backendPid(mover);
      const move = mover
        .query("UPDATE public.submission_comments SET submission_review_id = $1 WHERE id = $2", [selfReviewId, check])
        .then(
          () => null,
          (e: { code?: string; message?: string }) => e
        );
      const { observed } = await waitUntilBlocked(monitor, moverPid, await backendPid(releaser), 5000);
      expect(observed, "the move waits for the release").toBe(true);

      await releaser.query("COMMIT");
      const moveError = await move;
      expect(moveError?.code, "the move rechecks the review after the release").toBe("42501");
      expect(moveError?.message).toContain("release_grades");
    } finally {
      await closePg(releaser, mover, monitor);
    }
    expect((await review(selfReviewId)).released).toBe(true);
    expect((await commentReview(check)).submission_review_id, "the check stayed where it was").toBe(
      sub.grading_review_id
    );
  });

  test("a grader can't move a comment to a released review; a Head TA can", async () => {
    const sub = await newSubmission();
    const selfReviewId = await assignedSelfReview(sub);
    await setReview(selfReviewId, { released: true });

    const graderCheck = await addCheckAsService(sub, plainGrader);
    const refused = await graderClient
      .from("submission_comments")
      .update({ submission_review_id: selfReviewId })
      .eq("id", graderCheck)
      .select("id");
    expectRefused(refused, "a default grader moving a check to a released review");
    expect((refused.error as { message?: string } | null)?.message).toContain("Moving a comment to a released review");
    expect((await commentReview(graderCheck)).submission_review_id).toBe(sub.grading_review_id);

    const headTaCheck = await addCheckAsService(sub, headTa);
    const { data: moved, error: moveError } = await headTaClient
      .from("submission_comments")
      .update({ submission_review_id: selfReviewId })
      .eq("id", headTaCheck)
      .select("id");
    expect(moveError).toBeNull();
    expect(moved).toHaveLength(1);
    expect((await commentReview(headTaCheck)).submission_review_id).toBe(selfReviewId);
  });

  // ---------------------------------------------------------------------------
  // The CLI import wrapper for callers without release_grades
  // ---------------------------------------------------------------------------

  /** A submission-level rubric check row as `submissions comments import` sends it. */
  function cliRow(submission_id: number | string, rubric_check_id = gradingCheckId, comment = "CLI check") {
    return { submission_id, comment, rubric_check_id, points: 1, author: plainGrader.private_profile_id };
  }

  function cliBatch(args: {
    mode: "import" | "sync";
    rows: ReturnType<typeof cliRow>[];
    syncIds?: number[];
    skipSync?: boolean;
    runSyncOnly?: boolean;
  }) {
    return supabase.rpc("cli_import_submission_comments_batch_unreleased", {
      p_class_id: classA.id,
      p_assignment_id: assignment.id,
      p_mode: args.mode,
      p_dry_run: false,
      p_file_comments: [],
      p_artifact_comments: [],
      p_submission_comments: args.rows,
      p_sync_submission_ids: args.syncIds ?? [],
      p_default_author: plainGrader.private_profile_id,
      p_authors_by_submission: {},
      p_skip_sync: args.skipSync ?? false,
      p_run_sync_only: args.runSyncOnly ?? false
    });
  }

  async function cliComments(submission_id: number, comment = "CLI check") {
    const { data, error } = await supabase
      .from("submission_comments")
      .select("id, deleted_at")
      .eq("submission_id", submission_id)
      .eq("comment", comment);
    expect(error).toBeNull();
    return data ?? [];
  }

  test("an import isn't refused for a released submission named only in its sync list; a sync is", async () => {
    const target = await newSubmission();
    const releasedElsewhere = await newSubmission();
    await setReview(releasedElsewhere.grading_review_id, { released: true });

    // `prepare` fills the sync list from the file's summary in import mode too; an import never
    // soft-deletes, so it doesn't write to that submission.
    const imported = await cliBatch({
      mode: "import",
      rows: [cliRow(target.submission_id)],
      syncIds: [target.submission_id, releasedElsewhere.submission_id],
      skipSync: true
    });
    expect(imported.error).toBeNull();
    expect(await cliComments(target.submission_id)).toHaveLength(1);

    // The sync that follows does soft-delete on every submission in the list.
    const synced = await cliBatch({
      mode: "sync",
      rows: [cliRow(target.submission_id)],
      syncIds: [target.submission_id, releasedElsewhere.submission_id],
      runSyncOnly: true
    });
    expect(synced.error?.code).toBe("42501");
    expect(synced.error?.message).toContain(String(releasedElsewhere.submission_id));
  });

  test("a submission id in any form the cast accepts still counts as released", async () => {
    const sub = await newSubmission();
    await setReview(sub.grading_review_id, { released: true });
    const id = sub.submission_id;
    for (const form of [` ${id} `, `+${id}`, `0x${id.toString(16)}`, `${id}`]) {
      const { error } = await cliBatch({ mode: "import", rows: [cliRow(form)], skipSync: true });
      expect(error?.code, `submission_id ${JSON.stringify(form)}`).toBe("42501");
    }
    expect(await cliComments(id), "nothing was written to the released review").toHaveLength(0);
  });

  test("a sync refuses to delete a comment released before its review, and still deletes unreleased ones", async () => {
    const sub = await newSubmission();
    const other = await newSubmission();
    // Released on its own by an instructor; the review itself is not released.
    const { data: early, error: earlyError } = await supabase
      .from("submission_comments")
      .insert({ ...rubricCheckRow(sub, instructor), released: true })
      .select("id")
      .single();
    expect(earlyError).toBeNull();
    expect((await review(sub.grading_review_id)).released).toBe(false);

    // The file has the check for `other` only, so the sync would delete it on `sub`.
    const refused = await cliBatch({
      mode: "sync",
      rows: [cliRow(other.submission_id)],
      syncIds: [sub.submission_id, other.submission_id],
      runSyncOnly: true
    });
    expect(refused.error?.code).toBe("42501");
    expect(refused.error?.message).toContain(String(sub.submission_id));
    expect((await commentReview(early!.id)).deleted_at, "the released comment survives").toBeNull();

    // A file that keeps the check on `sub` deletes nothing there, so it goes through.
    const kept = await cliBatch({
      mode: "sync",
      rows: [cliRow(sub.submission_id), cliRow(other.submission_id)],
      syncIds: [sub.submission_id, other.submission_id],
      runSyncOnly: true
    });
    expect(kept.error).toBeNull();
    expect((await commentReview(early!.id)).deleted_at).toBeNull();

    // An unreleased obsolete check is deleted as before.
    const plain = await newSubmission();
    const obsolete = await addCheckAsService(plain, plainGrader);
    const synced = await cliBatch({
      mode: "sync",
      rows: [cliRow(other.submission_id)],
      syncIds: [plain.submission_id, other.submission_id],
      runSyncOnly: true
    });
    expect(synced.error).toBeNull();
    expect((await commentReview(obsolete)).deleted_at, "the unreleased check was deleted").not.toBeNull();
  });

  test("a sync that meets a comment being released waits for it, then refuses", async () => {
    const sub = await newSubmission();
    const other = await newSubmission();
    const check = await addCheckAsService(sub, plainGrader);
    const releaser = await privilegedClient();
    const monitor = await privilegedClient();
    try {
      // The instructor releases the one comment early and holds the transaction open.
      await beginAsUser(releaser, instructor.user_id);
      await releaser.query("UPDATE public.submission_comments SET released = true WHERE id = $1", [check]);
      const releaserPid = await backendPid(releaser);

      // A query builder sends nothing until it is awaited or then'd, so start it now.
      const sync = cliBatch({
        mode: "sync",
        rows: [cliRow(other.submission_id)],
        syncIds: [sub.submission_id, other.submission_id],
        runSyncOnly: true
      }).then((result) => result);
      let blocked = false;
      for (let i = 0; i < 250 && !blocked; i++) {
        const { rows } = await monitor.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))",
          [releaserPid]
        );
        blocked = rows[0].n > 0;
        if (!blocked) await new Promise((r) => setTimeout(r, 20));
      }
      expect(blocked, "the sync waits for the release").toBe(true);

      await releaser.query("COMMIT");
      const { error } = await sync;
      expect(error?.code, "the sync sees the comment released").toBe("42501");
    } finally {
      await closePg(releaser, monitor);
    }
    const after = await commentReview(check);
    expect(after.released).toBe(true);
    expect(after.deleted_at, "the released comment survives").toBeNull();
  });

  test("a sync that meets a release of its review waits for it, then refuses", async () => {
    const sub = await newSubmission();
    const releaser = await privilegedClient();
    const monitor = await privilegedClient();
    try {
      // The instructor releases the grading review and holds the transaction open.
      await beginAsUser(releaser, instructor.user_id);
      await releaser.query("UPDATE public.submission_reviews SET released = true WHERE id = $1", [
        sub.grading_review_id
      ]);
      const releaserPid = await backendPid(releaser);

      // The file keeps the check on `sub` and `sub` has no comments, so the sync would delete
      // nothing: only the lock on the review can make it wait.
      const sync = cliBatch({
        mode: "sync",
        rows: [cliRow(sub.submission_id)],
        syncIds: [sub.submission_id],
        runSyncOnly: true
      }).then((result) => result);
      let blocked = false;
      for (let i = 0; i < 250 && !blocked; i++) {
        const { rows } = await monitor.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid))",
          [releaserPid]
        );
        blocked = rows[0].n > 0;
        if (!blocked) await new Promise((r) => setTimeout(r, 20));
      }
      expect(blocked, "the sync waits for the release").toBe(true);

      await releaser.query("COMMIT");
      const { error } = await sync;
      expect(error?.code, "the sync sees the review released").toBe("42501");
      expect(error?.message).toContain(String(sub.submission_id));
    } finally {
      await closePg(releaser, monitor);
    }
    expect((await review(sub.grading_review_id)).released).toBe(true);
  });
});
