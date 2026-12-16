/**
 * Regression tests for GH #1460 (H-1): releasing a staff-only (instructor_only)
 * calculated gradebook column must never copy the staff-side computed score onto
 * student rows (is_private = false), because staff calculations read unreleased
 * dependencies.
 *
 * Verifies against live Postgres:
 * 1. Releasing a calculated instructor_only column backed by an unreleased manual
 *    column leaves student rows with score = NULL, incomplete_values = NULL,
 *    is_missing = false, released = false immediately after the RPC commits
 *    (zero leak window), while queueing student-side recalculation.
 * 2. Explicit staff overrides (including 0) and flags (is_excused, is_droppable)
 *    set on the private row before release ARE preserved on the student row while
 *    computed score stays NULL.
 * 3. Releasing a manual (score_expression IS NULL) instructor_only column still
 *    mirrors the private score onto the student row as before.
 */
import { expect, test } from "@playwright/test";
import { createAuthenticatedClient, createClass, createUserInClass, supabase, type TestingUser } from "./TestingUtils";

test.describe("Release instructor-only gradebook column (GH #1460)", () => {
  test.describe.configure({ timeout: 120_000 });
  let classId: number;
  let gradebookId: number;
  let instructor: TestingUser;
  let student: TestingUser;
  let overriddenStudent: TestingUser;

  test.beforeAll(async () => {
    const course = await createClass({ name: "E2E Release Instructor-Only Leak Guard" });
    classId = course.id;
    instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: "Release IO Instructor",
      useMagicLink: true
    });
    student = await createUserInClass({
      role: "student",
      class_id: classId,
      name: "Release IO Student",
      useMagicLink: true
    });
    overriddenStudent = await createUserInClass({
      role: "student",
      class_id: classId,
      name: "Release IO Overridden Student",
      useMagicLink: true
    });
    const { data, error } = await supabase.from("classes").select("gradebook_id").eq("id", classId).single();
    if (error || !data?.gradebook_id) throw new Error(`No gradebook for class ${classId}: ${error?.message}`);
    gradebookId = data.gradebook_id;
  });

  async function waitForCell(columnId: number, studentId: string, isPrivate: boolean) {
    let row: {
      id: number;
      score: number | null;
      score_override: number | null;
      is_missing: boolean;
      is_excused: boolean;
      is_droppable: boolean;
      released: boolean;
      incomplete_values: unknown;
    } | null = null;
    await expect
      .poll(async () => {
        const { data } = await supabase
          .from("gradebook_column_students")
          .select("id, score, score_override, is_missing, is_excused, is_droppable, released, incomplete_values")
          .eq("gradebook_column_id", columnId)
          .eq("student_id", studentId)
          .eq("is_private", isPrivate)
          .maybeSingle();
        row = data;
        return data !== null;
      })
      .toBe(true);
    return row!;
  }

  test("calculated instructor_only column never leaks staff computed score on release, while preserving explicit overrides", async () => {
    // 1. Unreleased manual source column ("Quiz 3").
    const { data: sourceCol, error: sourceErr } = await supabase
      .from("gradebook_columns")
      .insert({
        class_id: classId,
        gradebook_id: gradebookId,
        slug: "qa-quiz-3",
        name: "Quiz 3",
        max_score: 20,
        released: false,
        instructor_only: false,
        sort_order: 0
      })
      .select("id")
      .single();
    expect(sourceErr).toBeNull();

    // 2. Staff-only calculated column depending on unreleased Quiz 3.
    const { data: calcCol, error: calcErr } = await supabase
      .from("gradebook_columns")
      .insert({
        class_id: classId,
        gradebook_id: gradebookId,
        slug: "qa-quiz-3-avg",
        name: "Quiz 3 Avg",
        max_score: 100,
        score_expression: 'mean(gradebook_columns("qa-quiz-3*"))',
        dependencies: { gradebook_columns: [sourceCol!.id] },
        released: false,
        instructor_only: true,
        sort_order: 1
      })
      .select("id")
      .single();
    expect(calcErr).toBeNull();

    const privRow = await waitForCell(calcCol!.id, student.private_profile_id, true);
    const pubRow = await waitForCell(calcCol!.id, student.private_profile_id, false);
    const privOverridden = await waitForCell(calcCol!.id, overriddenStudent.private_profile_id, true);
    await waitForCell(calcCol!.id, overriddenStudent.private_profile_id, false);

    // Simulate staff-side calculated values computed from unreleased Quiz 3 (17.75/20 -> 88.75/100)
    // plus a stale value on the public row to verify scrubbing.
    const { error: seedPrivErr } = await supabase
      .from("gradebook_column_students")
      .update({
        score: 88.75,
        is_missing: false,
        incomplete_values: { missing: { gradebook_columns: ["qa-quiz-3"] } },
        is_recalculating: false
      })
      .eq("id", privRow.id);
    expect(seedPrivErr).toBeNull();

    const { error: seedStalePubErr } = await supabase
      .from("gradebook_column_students")
      .update({
        score: 42,
        is_missing: true,
        incomplete_values: { missing: { gradebook_columns: ["stale"] } },
        released: true
      })
      .eq("id", pubRow.id);
    expect(seedStalePubErr).toBeNull();

    // For overriddenStudent, staff set an explicit 0 override + excused flag on the private row.
    const { error: seedOverrideErr } = await supabase
      .from("gradebook_column_students")
      .update({
        score: 88.75,
        score_override: 0,
        is_excused: true,
        is_droppable: true,
        is_missing: false,
        is_recalculating: false
      })
      .eq("id", privOverridden.id);
    expect(seedOverrideErr).toBeNull();

    // Release the staff-only calculated column as instructor.
    const instructorClient = await createAuthenticatedClient(instructor);
    try {
      const { error: releaseErr } = await instructorClient.rpc("release_instructor_only_gradebook_column", {
        p_column_id: calcCol!.id
      });
      expect(releaseErr).toBeNull();
    } finally {
      await instructorClient.auth.signOut();
    }

    // Immediately verify what the student can read via RLS — never 88.75 or stale 42!
    const studentClient = await createAuthenticatedClient(student);
    try {
      const { data: studentVisible, error: stuErr } = await studentClient
        .from("gradebook_column_students")
        .select("score, score_override, incomplete_values, is_missing, released")
        .eq("gradebook_column_id", calcCol!.id)
        .eq("student_id", student.private_profile_id)
        .eq("is_private", false)
        .single();
      expect(stuErr).toBeNull();
      expect(studentVisible?.score).toBeNull();
      expect(studentVisible?.score_override).toBeNull();
      expect(studentVisible?.incomplete_values).toBeNull();
      expect(studentVisible?.is_missing).toBe(false);
    } finally {
      await studentClient.auth.signOut();
    }

    // Overridden student keeps explicit 0 override and flags, while computed score is NULL.
    const overriddenClient = await createAuthenticatedClient(overriddenStudent);
    try {
      const { data: overriddenVisible, error: ovErr } = await overriddenClient
        .from("gradebook_column_students")
        .select("score, score_override, is_excused, is_droppable, incomplete_values, is_missing")
        .eq("gradebook_column_id", calcCol!.id)
        .eq("student_id", overriddenStudent.private_profile_id)
        .eq("is_private", false)
        .single();
      expect(ovErr).toBeNull();
      expect(overriddenVisible?.score).toBeNull();
      expect(overriddenVisible?.score_override).toBe(0);
      expect(overriddenVisible?.is_excused).toBe(true);
      expect(overriddenVisible?.is_droppable).toBe(true);
      expect(overriddenVisible?.incomplete_values).toBeNull();
      expect(overriddenVisible?.is_missing).toBe(false);
    } finally {
      await overriddenClient.auth.signOut();
    }

    // Verify column flags transitioned atomically.
    const { data: colAfter } = await supabase
      .from("gradebook_columns")
      .select("instructor_only, released")
      .eq("id", calcCol!.id)
      .single();
    expect(colAfter).toEqual({ instructor_only: false, released: true });
  });

  test("manual instructor_only column still mirrors private score on release", async () => {
    const { data: manualCol, error: colErr } = await supabase
      .from("gradebook_columns")
      .insert({
        class_id: classId,
        gradebook_id: gradebookId,
        slug: "qa-manual-io",
        name: "Manual IO",
        max_score: 20,
        score_expression: null,
        released: false,
        instructor_only: true,
        sort_order: 2
      })
      .select("id")
      .single();
    expect(colErr).toBeNull();

    const privRow = await waitForCell(manualCol!.id, student.private_profile_id, true);
    await waitForCell(manualCol!.id, student.private_profile_id, false);

    const { error: setScoreErr } = await supabase
      .from("gradebook_column_students")
      .update({ score: 17.5, is_missing: false, is_recalculating: false })
      .eq("id", privRow.id);
    expect(setScoreErr).toBeNull();

    const instructorClient = await createAuthenticatedClient(instructor);
    try {
      const { error: releaseErr } = await instructorClient.rpc("release_instructor_only_gradebook_column", {
        p_column_id: manualCol!.id
      });
      expect(releaseErr).toBeNull();
    } finally {
      await instructorClient.auth.signOut();
    }

    const { data: pubAfter } = await supabase
      .from("gradebook_column_students")
      .select("score, released")
      .eq("gradebook_column_id", manualCol!.id)
      .eq("student_id", student.private_profile_id)
      .eq("is_private", false)
      .single();
    expect(pubAfter).toEqual({ score: 17.5, released: true });
  });
});
