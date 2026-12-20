import { expect, test } from "@playwright/test";
import { addDays, addHours } from "date-fns";
import {
  createAuthenticatedClient,
  createClass,
  createUserInClass,
  insertAssignment,
  insertPreBakedSubmission,
  supabase
} from "@/tests/e2e/TestingUtils";
import type { TestingUser } from "@/tests/e2e/TestingUtils";

// Postgres DB-integration tests for `public.get_assignments_for_student_dashboard`
// (20261220031500_dashboard_self_review_due_date_and_status.sql — issues #1051 & #527).
//
// Exercises the RPC directly against Postgres (no browser) to pin:
//   1. `review_assignment_due_date` returns the self-review `review_assignments.due_date`
//      (e.g. `release_at + deadline_offset` or extended due date), not `code due_date + offset`.
//   2. `review_info` filters strictly by `ra.rubric_id = a.self_review_rubric_id` so a newer
//      non-self-review `review_assignments` row never shadows the student's self-review.
//   3. `review_assignment_completed_at` reflects `review_assignments.completed_at` for both
//      individual and group assignments (including when a teammate completes the group
//      self-review or when `submission_reviews.completed_at` is null).
test.describe("get_assignments_for_student_dashboard self-review columns (#1051, #527)", () => {
  test.describe.configure({ timeout: 180_000 });

  let classId: number;
  let instructor: TestingUser;
  let soloStudent: TestingUser;
  let groupMemberA: TestingUser;
  let groupMemberB: TestingUser;
  let suffix: string;

  test.beforeAll(async () => {
    suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const course = await createClass({ name: `E2E Self-Review Dashboard RPC ${suffix}` });
    classId = course.id;

    instructor = await createUserInClass({
      role: "instructor",
      class_id: classId,
      name: `SR Dash Instructor ${suffix}`,
      email: `sr-dash-instructor-${suffix}@pawtograder.net`
    });
    soloStudent = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `SR Dash Solo Student ${suffix}`,
      email: `sr-dash-solo-${suffix}@pawtograder.net`
    });
    groupMemberA = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `SR Dash Group A ${suffix}`,
      email: `sr-dash-group-a-${suffix}@pawtograder.net`
    });
    groupMemberB = await createUserInClass({
      role: "student",
      class_id: classId,
      name: `SR Dash Group B ${suffix}`,
      email: `sr-dash-group-b-${suffix}@pawtograder.net`
    });
  });

  async function fetchDashboardRow(student: TestingUser, assignmentId: number) {
    const client = await createAuthenticatedClient(student);
    const { data, error } = await client.rpc("get_assignments_for_student_dashboard", {
      p_class_id: classId,
      p_student_profile_id: student.private_profile_id
    });
    if (error) {
      throw new Error(`get_assignments_for_student_dashboard failed: ${error.message}`);
    }
    const row = (data ?? []).find((r) => r.id === assignmentId);
    expect(row, `assignment ${assignmentId} should appear on student dashboard`).toBeTruthy();
    return row!;
  }

  /**
   * `insertAssignment` seeds two required checks on `self_review_rubric_id`, which the
   * `validate_review_assignment_completion` trigger enforces on completion updates.
   * Mark them optional so completion fixtures focus cleanly on the dashboard RPC columns.
   */
  async function makeSelfReviewChecksOptional(selfReviewRubricId: number) {
    const { error: checksErr } = await supabase
      .from("rubric_checks")
      .update({ is_required: false })
      .eq("rubric_id", selfReviewRubricId);
    expect(checksErr).toBeNull();
    const { error: criteriaErr } = await supabase
      .from("rubric_criteria")
      .update({ min_checks_per_submission: null })
      .eq("rubric_id", selfReviewRubricId);
    expect(criteriaErr).toBeNull();
  }

  /**
   * Reuse the trigger-created self-review `submission_reviews` row for `(submission_id, rubric_id)`,
   * or insert one if none exists yet.
   */
  async function ensureSelfReviewSubmissionReview(submissionId: number, selfReviewRubricId: number): Promise<number> {
    const { data: existing, error: selectErr } = await supabase
      .from("submission_reviews")
      .select("id")
      .eq("submission_id", submissionId)
      .eq("rubric_id", selfReviewRubricId)
      .maybeSingle();
    expect(selectErr).toBeNull();
    if (existing) {
      return existing.id;
    }
    const { data: created, error: insertErr } = await supabase
      .from("submission_reviews")
      .insert({
        class_id: classId,
        submission_id: submissionId,
        rubric_id: selfReviewRubricId,
        name: "Self Review",
        total_score: 0,
        released: false,
        tweak: 0
      })
      .select("id")
      .single();
    expect(insertErr).toBeNull();
    return created!.id;
  }

  test("individual assignment: exposes release_at-based due date, ignores non-self-review assignments, and tracks completion", async () => {
    const codeDueDate = addDays(new Date(), -5);
    const selfReviewReleaseAt = addDays(new Date(), -1);
    const expectedSelfReviewDue = addHours(selfReviewReleaseAt, 24);

    const assignment = await insertAssignment({
      class_id: classId,
      due_date: codeDueDate.toISOString(),
      name: `SR Dash Individual ${suffix}`,
      assignment_slug: `sr-dash-indiv-${suffix}`
    });
    if (!assignment.self_review_rubric_id || !assignment.self_review_setting_id || !assignment.grading_rubric_id) {
      throw new Error("insertAssignment did not initialize rubrics/self-review settings");
    }
    await makeSelfReviewChecksOptional(assignment.self_review_rubric_id);

    // Keep automatic self-review creation disabled while constructing manual fixtures so the
    // pg_cron `check_assignment_deadlines_passed()` job cannot race and create duplicate rows.
    const { error: disableSettingsErr } = await supabase
      .from("assignment_self_review_settings")
      .update({
        enabled: false,
        deadline_offset: 24,
        release_at: selfReviewReleaseAt.toISOString()
      })
      .eq("id", assignment.self_review_setting_id);
    expect(disableSettingsErr).toBeNull();

    const sub = await insertPreBakedSubmission({
      assignment_id: assignment.id,
      class_id: classId,
      student_profile_id: soloStudent.private_profile_id,
      repositorySuffix: `sr-dash-indiv-${suffix}`
    });

    // Reuse (or create) the self-review submission_review and link a review_assignment with the release_at-based due date.
    const selfReviewSrId = await ensureSelfReviewSubmissionReview(sub.submission_id, assignment.self_review_rubric_id);

    const { data: selfReviewRa, error: raErr } = await supabase
      .from("review_assignments")
      .insert({
        class_id: classId,
        assignment_id: assignment.id,
        submission_id: sub.submission_id,
        submission_review_id: selfReviewSrId,
        rubric_id: assignment.self_review_rubric_id,
        assignee_profile_id: soloStudent.private_profile_id,
        due_date: expectedSelfReviewDue.toISOString()
      })
      .select("id, due_date")
      .single();
    expect(raErr).toBeNull();

    // Re-enable self-review settings now that the student's review_assignment exists.
    const { error: enableSettingsErr } = await supabase
      .from("assignment_self_review_settings")
      .update({ enabled: true })
      .eq("id", assignment.self_review_setting_id);
    expect(enableSettingsErr).toBeNull();

    // Insert a LATER non-self-review review_assignment for the same student on the same assignment.
    // Previously `review_info` lacked `ra.rubric_id = a.self_review_rubric_id` and would pick this row instead.
    const { error: otherRaErr } = await supabase.from("review_assignments").insert({
      class_id: classId,
      assignment_id: assignment.id,
      submission_id: sub.submission_id,
      submission_review_id: sub.grading_review_id,
      rubric_id: assignment.grading_rubric_id,
      assignee_profile_id: soloStudent.private_profile_id,
      due_date: addDays(new Date(), 30).toISOString(),
      created_at: addHours(new Date(), 1).toISOString()
    });
    expect(otherRaErr).toBeNull();

    // Incomplete state: must pick the self-review row (not the newer grading review row) and its due_date.
    const beforeRow = await fetchDashboardRow(soloStudent, assignment.id);
    expect(beforeRow.review_assignment_id).toBe(selfReviewRa!.id);
    expect(new Date(beforeRow.review_assignment_due_date).getTime()).toBe(expectedSelfReviewDue.getTime());
    expect(beforeRow.review_assignment_completed_at).toBeNull();

    // Complete the self-review review_assignment (passes validate_review_assignment_completion).
    const completedAt = new Date().toISOString();
    const { error: completeErr } = await supabase
      .from("review_assignments")
      .update({ completed_at: completedAt, completed_by: soloStudent.private_profile_id })
      .eq("id", selfReviewRa!.id);
    expect(completeErr).toBeNull();

    const afterRow = await fetchDashboardRow(soloStudent, assignment.id);
    expect(afterRow.review_assignment_id).toBe(selfReviewRa!.id);
    expect(afterRow.review_assignment_completed_at).not.toBeNull();

    // Even if the linked submission_review's completed_at is null (e.g. legacy or out-of-sync row),
    // the dashboard RPC must still surface review_assignments.completed_at.
    const { error: clearSrCompletedErr } = await supabase
      .from("submission_reviews")
      .update({ completed_at: null })
      .eq("id", selfReviewSrId);
    expect(clearSrCompletedErr).toBeNull();

    const afterNullSrRow = await fetchDashboardRow(soloStudent, assignment.id);
    expect(afterNullSrRow.review_assignment_id).toBe(selfReviewRa!.id);
    expect(afterNullSrRow.review_assignment_completed_at).not.toBeNull();
    expect(afterNullSrRow.submission_review_completed_at).toBeNull();
  });

  test("individual assignment with due-date extension: reflects shifted self-review due_date", async () => {
    const baseDueDate = addDays(new Date(), -3);
    const assignment = await insertAssignment({
      class_id: classId,
      due_date: baseDueDate.toISOString(),
      name: `SR Dash Extended ${suffix}`,
      assignment_slug: `sr-dash-ext-${suffix}`
    });
    if (!assignment.self_review_rubric_id || !assignment.self_review_setting_id) {
      throw new Error("insertAssignment did not initialize self-review columns");
    }

    // Keep automatic self-review creation disabled until manual fixtures exist.
    const { error: disableSettingsErr } = await supabase
      .from("assignment_self_review_settings")
      .update({ enabled: false, deadline_offset: 24, release_at: null })
      .eq("id", assignment.self_review_setting_id);
    expect(disableSettingsErr).toBeNull();

    // Grant a 48-hour extension to soloStudent.
    const { error: extErr } = await supabase.from("assignment_due_date_exceptions").insert({
      class_id: classId,
      assignment_id: assignment.id,
      student_id: soloStudent.private_profile_id,
      creator_id: instructor.private_profile_id,
      hours: 48,
      minutes: 0,
      tokens_consumed: 0
    });
    expect(extErr).toBeNull();

    const sub = await insertPreBakedSubmission({
      assignment_id: assignment.id,
      class_id: classId,
      student_profile_id: soloStudent.private_profile_id,
      repositorySuffix: `sr-dash-ext-${suffix}`
    });

    const extendedSelfReviewDue = addHours(baseDueDate, 48 + 24);
    const selfReviewSrId = await ensureSelfReviewSubmissionReview(sub.submission_id, assignment.self_review_rubric_id);

    const { error: raErr } = await supabase.from("review_assignments").insert({
      class_id: classId,
      assignment_id: assignment.id,
      submission_id: sub.submission_id,
      submission_review_id: selfReviewSrId,
      rubric_id: assignment.self_review_rubric_id,
      assignee_profile_id: soloStudent.private_profile_id,
      due_date: extendedSelfReviewDue.toISOString()
    });
    expect(raErr).toBeNull();

    const { error: enableSettingsErr } = await supabase
      .from("assignment_self_review_settings")
      .update({ enabled: true })
      .eq("id", assignment.self_review_setting_id);
    expect(enableSettingsErr).toBeNull();

    const row = await fetchDashboardRow(soloStudent, assignment.id);
    expect(new Date(row.review_assignment_due_date).getTime()).toBe(extendedSelfReviewDue.getTime());
    expect(row.review_assignment_completed_at).toBeNull();
  });

  test("group assignment: both teammates see submitted status once one teammate completes the self-review (#527)", async () => {
    const codeDueDate = addDays(new Date(), -2);
    const selfReviewDueDate = addDays(new Date(), 2);

    const assignment = await insertAssignment({
      class_id: classId,
      due_date: codeDueDate.toISOString(),
      group_config: "groups",
      min_group_size: 2,
      max_group_size: 3,
      name: `SR Dash Group ${suffix}`,
      assignment_slug: `sr-dash-grp-${suffix}`
    });
    if (!assignment.self_review_rubric_id || !assignment.self_review_setting_id) {
      throw new Error("insertAssignment did not initialize self-review columns");
    }

    // Keep automatic self-review creation disabled until the group review_assignments exist.
    await makeSelfReviewChecksOptional(assignment.self_review_rubric_id);
    const { error: disableSettingsErr } = await supabase
      .from("assignment_self_review_settings")
      .update({ enabled: false })
      .eq("id", assignment.self_review_setting_id);
    expect(disableSettingsErr).toBeNull();

    const { data: group, error: groupErr } = await supabase
      .from("assignment_groups")
      .insert({ class_id: classId, assignment_id: assignment.id, name: `srgrp-${suffix}` })
      .select("id")
      .single();
    expect(groupErr).toBeNull();

    const { error: membersErr } = await supabase.from("assignment_groups_members").insert([
      {
        class_id: classId,
        assignment_id: assignment.id,
        assignment_group_id: group!.id,
        profile_id: groupMemberA.private_profile_id,
        added_by: instructor.private_profile_id
      },
      {
        class_id: classId,
        assignment_id: assignment.id,
        assignment_group_id: group!.id,
        profile_id: groupMemberB.private_profile_id,
        added_by: instructor.private_profile_id
      }
    ]);
    expect(membersErr).toBeNull();

    const sub = await insertPreBakedSubmission({
      assignment_id: assignment.id,
      class_id: classId,
      assignment_group_id: group!.id,
      repositorySuffix: `sr-dash-grp-${suffix}`
    });

    const selfReviewSrId = await ensureSelfReviewSubmissionReview(sub.submission_id, assignment.self_review_rubric_id);

    const { data: raRows, error: raErr } = await supabase
      .from("review_assignments")
      .insert([
        {
          class_id: classId,
          assignment_id: assignment.id,
          submission_id: sub.submission_id,
          submission_review_id: selfReviewSrId,
          rubric_id: assignment.self_review_rubric_id,
          assignee_profile_id: groupMemberA.private_profile_id,
          due_date: selfReviewDueDate.toISOString()
        },
        {
          class_id: classId,
          assignment_id: assignment.id,
          submission_id: sub.submission_id,
          submission_review_id: selfReviewSrId,
          rubric_id: assignment.self_review_rubric_id,
          assignee_profile_id: groupMemberB.private_profile_id,
          due_date: selfReviewDueDate.toISOString()
        }
      ])
      .select("id, assignee_profile_id");
    expect(raErr).toBeNull();

    const { error: enableSettingsErr } = await supabase
      .from("assignment_self_review_settings")
      .update({ enabled: true })
      .eq("id", assignment.self_review_setting_id);
    expect(enableSettingsErr).toBeNull();

    const raA = raRows!.find((r) => r.assignee_profile_id === groupMemberA.private_profile_id)!;

    // Before completion: both teammates see incomplete status and the exact self-review due date.
    const [beforeA, beforeB] = await Promise.all([
      fetchDashboardRow(groupMemberA, assignment.id),
      fetchDashboardRow(groupMemberB, assignment.id)
    ]);
    expect(beforeA.review_assignment_completed_at).toBeNull();
    expect(beforeB.review_assignment_completed_at).toBeNull();
    expect(new Date(beforeA.review_assignment_due_date).getTime()).toBe(selfReviewDueDate.getTime());
    expect(new Date(beforeB.review_assignment_due_date).getTime()).toBe(selfReviewDueDate.getTime());

    // Member A completes their self-review review_assignment.
    const { error: completeErr } = await supabase
      .from("review_assignments")
      .update({
        completed_at: new Date().toISOString(),
        completed_by: groupMemberA.private_profile_id
      })
      .eq("id", raA.id);
    expect(completeErr).toBeNull();

    // After completion: BOTH Member A and Member B see completed status on the dashboard.
    const [afterA, afterB] = await Promise.all([
      fetchDashboardRow(groupMemberA, assignment.id),
      fetchDashboardRow(groupMemberB, assignment.id)
    ]);
    expect(afterA.review_assignment_completed_at).not.toBeNull();
    expect(afterB.review_assignment_completed_at).not.toBeNull();
  });
});
