import { expect, test } from "@playwright/test";
import { addDays } from "date-fns";
import {
  createClass,
  createUserInClass,
  insertAssignment,
  insertPreBakedSubmission,
  supabase,
  updateSubmissionReviewWithTargetScore
} from "@/tests/e2e/TestingUtils";
import type { TestingUser } from "@/tests/e2e/TestingUtils";

/**
 * Regression for the is_released leak (review on #809, item 1). `hidden = assignments("hw")` is a
 * staff-only calculated column and hw's grading review is complete but unreleased. The private
 * recalculation reads the private review score, so hidden's private cell holds the score with
 * released=true. Staff-only columns are always read from the private row, so before the fix both
 * the staff and the student calculation of
 *   is_released(gradebook_columns("hidden")) ? gradebook_columns("hidden") : 100
 * took the first branch and copied the unreleased score into a student-visible column.
 * The student must get 100, and both sides must take the same branch.
 */
test.describe("is_released on staff-only calculated columns", () => {
  test.describe.configure({ timeout: 180_000 });

  const HIDDEN_SCORE = 42;
  let classId: number;
  let gradebookId: number;
  let hiddenColumnId: number;
  let chainColumnId: number;
  let instructor: TestingUser;
  let student: TestingUser;
  let gradingReviewId: number;

  test.beforeAll(async () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const course = await createClass({ name: `E2E is_released ${suffix}` });
    classId = course.id;
    instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: `E2E is_released Instructor ${suffix}`,
      email: `e2e-is-released-instructor-${suffix}@pawtograder.net`
    });
    student = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `E2E is_released Student ${suffix}`,
      email: `e2e-is-released-student-${suffix}@pawtograder.net`
    });

    const assignment = await insertAssignment({
      class_id: classId,
      due_date: addDays(new Date(), -1).toISOString(),
      name: `E2E is_released HW ${suffix}`,
      assignment_slug: `e2e-is-released-hw-${suffix}`
    });
    if (!assignment.slug) throw new Error(`Assignment ${assignment.id} was created without a slug`);

    const { data: cls, error: clsError } = await supabase
      .from("classes")
      .select("gradebook_id")
      .eq("id", classId)
      .single();
    if (clsError || !cls?.gradebook_id) throw new Error(`Class ${classId} has no gradebook: ${clsError?.message}`);
    gradebookId = cls.gradebook_id;

    const submission = await insertPreBakedSubmission({
      assignment_id: assignment.id,
      class_id: classId,
      student_profile_id: student.private_profile_id,
      repositorySuffix: `is-released-${classId}`
    });
    gradingReviewId = submission.grading_review_id;
    // Graded and complete, but not released to the student.
    await updateSubmissionReviewWithTargetScore(gradingReviewId, HIDDEN_SCORE, {
      completed_at: new Date().toISOString(),
      completed_by: instructor.private_profile_id,
      released: false
    });

    hiddenColumnId = await insertColumn({
      slug: `hidden-${suffix}`,
      name: "Hidden",
      score_expression: `assignments("${assignment.slug}")`,
      instructor_only: true,
      dependencies: { assignments: [assignment.id] }
    });
    chainColumnId = await insertColumn({
      slug: `chain-${suffix}`,
      name: "Chain",
      score_expression: `is_released(gradebook_columns("hidden-${suffix}")) ? gradebook_columns("hidden-${suffix}") : 100`,
      instructor_only: false,
      dependencies: { gradebook_columns: [hiddenColumnId] }
    });
  });

  async function insertColumn(fields: {
    slug: string;
    name: string;
    score_expression: string;
    instructor_only: boolean;
    dependencies: { assignments?: number[]; gradebook_columns?: number[] };
  }) {
    const { data, error } = await supabase
      .from("gradebook_columns")
      .insert({ class_id: classId, gradebook_id: gradebookId, max_score: 100, released: false, ...fields })
      .select("id")
      .single();
    if (error || !data) throw new Error(`Failed to create column ${fields.slug}: ${error?.message}`);
    return data.id;
  }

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

  async function cells(columnId: number) {
    const { data, error } = await supabase
      .from("gradebook_column_students")
      .select("is_private, score, score_override, released, is_recalculating")
      .eq("gradebook_column_id", columnId)
      .eq("student_id", student.private_profile_id);
    if (error) throw new Error(`Failed to load cells for column ${columnId}: ${error.message}`);
    return {
      priv: data?.find((r) => r.is_private),
      pub: data?.find((r) => !r.is_private)
    };
  }

  async function rowsIdle() {
    const { data, error } = await supabase
      .from("gradebook_row_recalc_state")
      .select("is_private, dirty, is_recalculating")
      .eq("class_id", classId)
      .eq("gradebook_id", gradebookId)
      .eq("student_id", student.private_profile_id);
    if (error) throw new Error(`Failed to load recalculation state: ${error.message}`);
    return (data ?? []).every((r) => !r.dirty && !r.is_recalculating);
  }

  test("an unreleased staff-only calculated column takes the fallback branch for staff and student", async () => {
    // Precondition: hidden's private cell holds the unreleased score with released=true. This is
    // the state the old is_released read as "released".
    await expect(async () => {
      await kickGradebookWorker();
      const { priv } = await cells(hiddenColumnId);
      expect(priv?.is_recalculating).toBe(false);
      expect(priv?.score).toBe(HIDDEN_SCORE);
      expect(priv?.released).toBe(true);
    }).toPass({ timeout: 90_000 });

    // Wait until both chain cells are calculated, then check each one by name, so a failure says
    // whether the student (public) or the staff (private) cell took the hidden branch.
    let chain: Awaited<ReturnType<typeof cells>> = { priv: undefined, pub: undefined };
    await expect(async () => {
      await kickGradebookWorker();
      chain = await cells(chainColumnId);
      expect(chain.priv?.is_recalculating, "staff (private) chain cell is calculated").toBe(false);
      expect(chain.pub?.is_recalculating, "student (public) chain cell is calculated").toBe(false);
      expect(chain.priv?.score_override ?? chain.priv?.score, "staff (private) chain cell has a score").not.toBeNull();
      expect(chain.pub?.score_override ?? chain.pub?.score, "student (public) chain cell has a score").not.toBeNull();
      // Both rows idle, so neither cell is a value from before hidden's score landed.
      expect(await rowsIdle(), "the student's private and public rows are not queued").toBe(true);
    }).toPass({ timeout: 90_000 });
    expect(
      chain.pub?.score_override ?? chain.pub?.score,
      `student (public) chain cell must not show the hidden score ${HIDDEN_SCORE}`
    ).toBe(100);
    expect(chain.priv?.score_override ?? chain.priv?.score, "staff (private) chain cell takes the same branch").toBe(
      100
    );
  });
});
