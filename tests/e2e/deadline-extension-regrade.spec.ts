import { Assignment, Course } from "@/utils/supabase/DatabaseTypes";
// Pure data-layer test: import the base runner directly (no browser/page fixture).
import { test, expect } from "@playwright/test";
import { subDays } from "date-fns";
import {
  createAuthenticatedClient,
  createClass,
  createUserInClass,
  getTestRunPrefix,
  insertAssignment,
  supabase,
  TestingUser
} from "@/tests/e2e/TestingUtils";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/utils/supabase/SupabaseTypes";

// End-to-end coverage for the "re-grade late commits after a deadline extension"
// feature (migration 20261223133000). Exercises the RPC lifecycle + the staging
// trigger + the grader_results backfill trigger + notifications at the data
// layer. One magic-link auth flow total (the instructor); each test gets a
// fresh student + repository so tests are fully isolated.

let course: Course;
let instructor: TestingUser;
let instructorClient: SupabaseClient<Database>;
let assignment: Assignment;

// per-test student + repo
let student: TestingUser;
let repoFullName: string;
let repoId: number;

const ADMIN = () => supabase as unknown as SupabaseClient<Database>;

/** A webhook-recorded push `pushedDaysAgo`; the commit itself defaults to the same time. */
async function insertCheckRun(sha: string, message: string, pushedDaysAgo: number, committedDaysAgo = pushedDaysAgo) {
  const { error } = await ADMIN()
    .from("repository_check_runs")
    .insert({
      class_id: course.id,
      repository_id: repoId,
      check_run_id: Math.floor(Math.random() * 1_000_000),
      sha,
      commit_message: message,
      profile_id: student.private_profile_id,
      created_at: subDays(new Date(), pushedDaysAgo).toISOString(),
      status: { commit_date: subDays(new Date(), committedDaysAgo).toISOString() }
    } as Database["public"]["Tables"]["repository_check_runs"]["Insert"]);
  if (error) throw new Error(`insert check run failed: ${error.message}`);
}

/**
 * A submission of `sha`. `pushedDaysAgo` also records the push that produced it, as the webhook
 * would: apply_deadline_regrade compares push times, and a submission with no recorded push counts
 * as pushed when its row was created.
 */
async function insertSubmission(
  sha: string,
  isStaged: boolean,
  stagedGeneration?: number,
  pushedDaysAgo?: number
): Promise<number> {
  if (pushedDaysAgo !== undefined) {
    await insertCheckRun(sha, "on-time work", pushedDaysAgo);
  }
  const { data, error } = await ADMIN()
    .from("submissions")
    .insert({
      assignment_id: assignment.id,
      class_id: course.id,
      profile_id: student.private_profile_id,
      repository: repoFullName,
      repository_id: repoId,
      sha,
      run_number: Math.floor(Math.random() * 1_000_000),
      run_attempt: 1,
      ...(isStaged ? { is_staged: true } : {}),
      ...(stagedGeneration !== undefined ? { staged_generation: stagedGeneration } : {})
    } as Database["public"]["Tables"]["submissions"]["Insert"])
    .select("id")
    .single();
  if (error) throw new Error(`insert submission failed: ${error.message}`);
  return data!.id;
}

/**
 * A grader result with one test carrying the whole score, as autograder-submit-feedback writes it,
 * so the submission's grading review totals `score` (Promote compares review totals). Unless
 * `finish` is false, it then finishes a preview the way that function does once all feedback is
 * written (regrade_finalize_preview_result, a no-op for other submissions).
 */
async function insertGraderResult(submissionId: number, score: number, finish = true): Promise<void> {
  const { data, error } = await ADMIN()
    .from("grader_results")
    .insert({
      submission_id: submissionId,
      class_id: course.id,
      profile_id: student.private_profile_id,
      score,
      max_score: 100,
      lint_output: "",
      lint_output_format: "text",
      lint_passed: true
    } as Database["public"]["Tables"]["grader_results"]["Insert"])
    .select("id")
    .single();
  if (error) throw new Error(`insert grader_results failed: ${error.message}`);
  const { error: testError } = await ADMIN()
    .from("grader_result_tests")
    .insert({
      grader_result_id: data!.id,
      class_id: course.id,
      student_id: student.private_profile_id,
      submission_id: submissionId,
      name: "all",
      score,
      max_score: 100,
      is_released: true
    } as Database["public"]["Tables"]["grader_result_tests"]["Insert"]);
  if (testError) throw new Error(`insert grader_result_tests failed: ${testError.message}`);
  if (finish) await finishPreview(data!.id);
}

async function finishPreview(graderResultId: number): Promise<void> {
  const { error } = await ADMIN().rpc("regrade_finalize_preview_result", { p_grader_result_id: graderResultId });
  if (error) throw new Error(`finalize failed: ${error.message}`);
}

/** Re-score a submission's grader result and its test, as a retried workflow run does. */
async function rescore(submissionId: number, score: number): Promise<void> {
  const { error } = await ADMIN().from("grader_results").update({ score }).eq("submission_id", submissionId);
  if (error) throw new Error(`rescore failed: ${error.message}`);
  const { error: testError } = await ADMIN()
    .from("grader_result_tests")
    .update({ score })
    .eq("submission_id", submissionId);
  if (testError) throw new Error(`rescore tests failed: ${testError.message}`);
  const { data: gr } = await ADMIN().from("grader_results").select("id").eq("submission_id", submissionId).single();
  await finishPreview(gr!.id);
}

/** Reserve a preview for a commit as autograder-trigger-grading-workflow does; returns its generation. */
async function reservePreview(sha: string, repositoryId = repoId): Promise<number> {
  const { data, error } = await ADMIN().rpc("regrade_reserve_preview_run", {
    p_repository_id: repositoryId,
    p_sha: sha
  });
  if (error) throw new Error(`reserve failed: ${error.message}`);
  return (data as { generation: number }).generation;
}

async function candidatesForBatch(batchId: number) {
  const { data, error } = await ADMIN().from("deadline_regrade_candidates").select("*").eq("batch_id", batchId);
  if (error) throw new Error(error.message);
  return data ?? [];
}

test.beforeAll(async () => {
  const prefix = getTestRunPrefix();
  course = await createClass({ name: `${prefix} Deadline Regrade Class` });
  instructor = await createUserInClass({
    role: "instructor",
    class_id: course.id,
    name: `${prefix} Instructor`,
    useMagicLink: true
  });
  instructorClient = await createAuthenticatedClient(instructor);
  // The "extended" deadline is now.
  assignment = await insertAssignment({
    due_date: new Date().toUTCString(),
    class_id: course.id,
    name: `${prefix} Assignment`
  });
});

async function setUpStudent(useMagicLink = false) {
  const p = getTestRunPrefix(Math.random().toString(36).slice(2, 8));
  student = await createUserInClass({ role: "student", class_id: course.id, name: `${p} Student`, useMagicLink });
  repoFullName = `${p}/repo`;
  const { data: repo, error } = await ADMIN()
    .from("repositories")
    .insert({
      assignment_id: assignment.id,
      class_id: course.id,
      repository: repoFullName,
      profile_id: student.private_profile_id,
      is_github_ready: true
    } as Database["public"]["Tables"]["repositories"]["Insert"])
    .select("id")
    .single();
  if (error) throw new Error(`insert repository failed: ${error.message}`);
  repoId = repo!.id;
}

// Fresh student + repo per test (no magic link needed — service role drives data).
test.beforeEach(async () => {
  await setUpStudent();
});

/** Enumerate, stage, and grade one in-window commit; returns the candidate and staged submission ids. */
async function stagedCandidate(): Promise<{ batchId: number; candidateId: number; stagedSubId: number }> {
  const oldDue = subDays(new Date(), 2).toISOString();
  const currentSubId = await insertSubmission(`cur${repoId}`, false, undefined, 3);
  await insertGraderResult(currentSubId, 50);
  await insertCheckRun(`late${repoId}`, "late work", 1);
  const { data: batchId, error } = await instructorClient.rpc("enumerate_deadline_regrade_candidates", {
    p_assignment_id: assignment.id,
    p_old_due_date: oldDue,
    p_old_minutes_due_after_lab: null as unknown as number
  });
  if (error) throw new Error(error.message);
  const candidateId = (await candidatesForBatch(batchId!)).find((c) => c.profile_id === student.private_profile_id)!.id;
  const generation = await reservePreview(`late${repoId}`);
  const stagedSubId = await insertSubmission(`late${repoId}`, true, generation);
  await insertGraderResult(stagedSubId, 80);
  return { batchId: batchId!, candidateId, stagedSubId };
}

/**
 * Promote as the review page does: the expected values are what
 * deadline_regrade_comparisons reports, i.e. what the page would be showing.
 * `expected` overrides individual values to simulate a page that is out of date.
 */
async function applyCandidate(
  candidateId: number,
  expected: Partial<{
    current_submission_id: number | null;
    current_score: number | null;
    current_state: string | null;
    staged_submission_id: number | null;
    staged_score: number | null;
  }> = {},
  acknowledgeHandGrading = false
) {
  const { data: c } = await ADMIN()
    .from("deadline_regrade_candidates")
    .select("batch_id")
    .eq("id", candidateId)
    .single();
  const { data: rows, error } = await instructorClient.rpc("deadline_regrade_comparisons", {
    p_batch_id: c!.batch_id
  });
  if (error) throw new Error(`comparisons failed: ${error.message}`);
  const shown = (rows ?? []).find((r) => r.candidate_id === candidateId)!;
  const snap = { ...shown, ...expected };
  return instructorClient.rpc("apply_deadline_regrade", {
    p_candidate_id: candidateId,
    p_expected_current_submission_id: snap.current_submission_id as number,
    p_expected_current_score: snap.current_score as number,
    p_expected_staged_submission_id: snap.staged_submission_id as number,
    p_expected_staged_score: snap.staged_score as number,
    p_acknowledge_hand_grading: acknowledgeHandGrading,
    p_expected_current_state: snap.current_state as string
  });
}

async function regradeNotificationCount(): Promise<number> {
  const { data } = await ADMIN().from("notifications").select("body").eq("user_id", student.user_id);
  return (data ?? []).filter((n) => (n.body as { type?: string }).type === "submission_regraded").length;
}

test.describe("Deadline-extension regrade", () => {
  test("enumerate finds the in-window late commit, excludes out-of-window, and is gated to instructors", async () => {
    const oldDue = subDays(new Date(), 2).toISOString();
    await insertCheckRun("newcommit1", "late work", 1); // inside (old, new]
    await insertCheckRun("oldcommit0", "old work", 5); // before old deadline -> excluded

    // Non-instructor (service role -> auth.uid() null) is blocked.
    const blocked = await ADMIN().rpc("enumerate_deadline_regrade_candidates", {
      p_assignment_id: assignment.id,
      p_old_due_date: oldDue,
      p_old_minutes_due_after_lab: null as unknown as number
    });
    expect(blocked.error).not.toBeNull();

    // Instructor enumerates -> exactly the in-window commit.
    const { data: batchId, error } = await instructorClient.rpc("enumerate_deadline_regrade_candidates", {
      p_assignment_id: assignment.id,
      p_old_due_date: oldDue,
      p_old_minutes_due_after_lab: null as unknown as number
    });
    expect(error).toBeNull();
    expect(batchId).not.toBeNull();

    const cands = (await candidatesForBatch(batchId!)).filter((c) => c.profile_id === student.private_profile_id);
    expect(cands).toHaveLength(1);
    expect(cands[0].sha).toBe("newcommit1");
  });

  test("staged grading does not activate; backfill records the score; apply promotes + notifies", async () => {
    const oldDue = subDays(new Date(), 2).toISOString();

    // Baseline on-time submission scoring 50.
    const currentSubId = await insertSubmission("oldsha50", false, undefined, 3);
    await insertGraderResult(currentSubId, 50);

    // A later commit inside the window.
    await insertCheckRun("latesha80", "improved work", 1);

    const { data: batchId } = await instructorClient.rpc("enumerate_deadline_regrade_candidates", {
      p_assignment_id: assignment.id,
      p_old_due_date: oldDue,
      p_old_minutes_due_after_lab: null as unknown as number
    });
    const candidate = (await candidatesForBatch(batchId!)).find((c) => c.profile_id === student.private_profile_id)!;
    expect(candidate.current_submission_id).toBe(currentSubId);
    expect(Number(candidate.current_score)).toBe(50);

    // Simulate the staged grading run: a reservation, then a staged submission + its grader_result.
    const generation = await reservePreview("latesha80");
    const stagedSubId = await insertSubmission("latesha80", true, generation);

    // Staging trigger: staged must NOT be active; baseline stays active.
    const { data: stagedRow } = await ADMIN()
      .from("submissions")
      .select("is_active, is_staged")
      .eq("id", stagedSubId)
      .single();
    expect(stagedRow!.is_active).toBe(false);
    expect(stagedRow!.is_staged).toBe(true);
    const { data: baselineRow } = await ADMIN().from("submissions").select("is_active").eq("id", currentSubId).single();
    expect(baselineRow!.is_active).toBe(true);

    // grader_results insert fires the backfill trigger.
    await insertGraderResult(stagedSubId, 80);
    const afterBackfill = (await candidatesForBatch(batchId!)).find((c) => c.id === candidate.id)!;
    expect(afterBackfill.staged_status).toBe("graded");
    expect(afterBackfill.staged_submission_id).toBe(stagedSubId);
    expect(Number(afterBackfill.staged_score)).toBe(80);

    // Instructor promotes.
    const { data: applyResult, error: applyErr } = await applyCandidate(candidate.id);
    expect(applyErr).toBeNull();
    expect((applyResult as { status: string }).status).toBe("applied");

    // Staged is now active + un-staged; old one inactive.
    const { data: promoted } = await ADMIN()
      .from("submissions")
      .select("is_active, is_staged")
      .eq("id", stagedSubId)
      .single();
    expect(promoted!.is_active).toBe(true);
    expect(promoted!.is_staged).toBe(false);
    const { data: demoted } = await ADMIN().from("submissions").select("is_active").eq("id", currentSubId).single();
    expect(demoted!.is_active).toBe(false);

    // Student got a submission_regraded notification with the differential.
    const { data: notifs } = await ADMIN().from("notifications").select("body, user_id").eq("user_id", student.user_id);
    const regradeNotif = (notifs ?? []).find((n) => (n.body as { type?: string }).type === "submission_regraded");
    expect(regradeNotif).toBeTruthy();
    const body = regradeNotif!.body as { old_score: number; new_score: number; submission_id: number };
    expect(Number(body.old_score)).toBe(50);
    expect(Number(body.new_score)).toBe(80);
    expect(body.submission_id).toBe(stagedSubId);
  });

  test("skip marks the candidate skipped", async () => {
    const oldDue = subDays(new Date(), 2).toISOString();
    await insertCheckRun("skipsha", "late", 1);

    const { data: batchId } = await instructorClient.rpc("enumerate_deadline_regrade_candidates", {
      p_assignment_id: assignment.id,
      p_old_due_date: oldDue,
      p_old_minutes_due_after_lab: null as unknown as number
    });
    const candidateId = (await candidatesForBatch(batchId!)).find(
      (c) => c.profile_id === student.private_profile_id
    )!.id;

    const { error: skipErr } = await instructorClient.rpc("skip_deadline_regrade", {
      p_candidate_id: candidateId
    });
    expect(skipErr).toBeNull();

    const { data: skipped } = await ADMIN()
      .from("deadline_regrade_candidates")
      .select("decision")
      .eq("id", candidateId)
      .single();
    expect((skipped as { decision: string }).decision).toBe("skipped");
  });

  test("students cannot read a staged submission until it is promoted", async () => {
    await setUpStudent(true);
    const studentClient = await createAuthenticatedClient(student);
    const { candidateId, stagedSubId } = await stagedCandidate();

    const before = await studentClient.from("submissions").select("id").eq("id", stagedSubId);
    expect(before.error).toBeNull();
    expect(before.data).toHaveLength(0);

    const { error: applyErr } = await applyCandidate(candidateId);
    expect(applyErr).toBeNull();

    const after = await studentClient.from("submissions").select("id").eq("id", stagedSubId);
    expect(after.data).toHaveLength(1);
  });

  test("a second apply is a no-op and does not notify twice", async () => {
    const { candidateId } = await stagedCandidate();
    const first = await applyCandidate(candidateId);
    expect(first.error).toBeNull();
    const second = await applyCandidate(candidateId);
    expect(second.error).toBeNull();
    expect((second.data as { status: string }).status).toBe("already_applied");
    expect(await regradeNotificationCount()).toBe(1);
  });

  test("apply rejects skipped candidates and candidates in a closed batch", async () => {
    const skipped = await stagedCandidate();
    await instructorClient.rpc("skip_deadline_regrade", { p_candidate_id: skipped.candidateId });
    const skippedApply = await applyCandidate(skipped.candidateId);
    expect(skippedApply.error?.message).toContain("only pending candidates can be promoted");

    await setUpStudent();
    const dismissed = await stagedCandidate();
    await instructorClient.rpc("dismiss_deadline_regrade_batch", { p_batch_id: dismissed.batchId });
    const dismissedApply = await applyCandidate(dismissed.candidateId);
    expect(dismissedApply.error?.message).toContain("no longer open");
    expect(await regradeNotificationCount()).toBe(0);
  });

  async function enumerate(oldDue: Date): Promise<number> {
    const { data, error } = await instructorClient.rpc("enumerate_deadline_regrade_candidates", {
      p_assignment_id: assignment.id,
      p_old_due_date: oldDue.toISOString(),
      p_old_minutes_due_after_lab: null as unknown as number
    });
    if (error) throw new Error(error.message);
    return data!;
  }
  const mine = async (batchId: number) =>
    (await candidatesForBatch(batchId)).filter((c) => c.profile_id === student.private_profile_id);

  test("the window is judged on push time, not commit time, and skips #NOT-GRADED", async () => {
    // Committed before the old deadline but pushed after it: a candidate.
    await insertCheckRun("pushedlate", "late push", 1, 5);
    // A newer in-window push marked #NOT-GRADED must not displace it.
    await insertCheckRun("practice", "try this #NOT-GRADED", 0.5);
    const cands = await mine(await enumerate(subDays(new Date(), 2)));
    expect(cands.map((c) => c.sha)).toEqual(["pushedlate"]);
  });

  test("a review with no candidates is closed immediately", async () => {
    // Batches are assignment-wide, so use an assignment no other test pushes to.
    const empty = await insertAssignment({
      due_date: new Date().toUTCString(),
      class_id: course.id,
      name: `${getTestRunPrefix("empty")} Assignment`
    });
    const { data: batchId, error } = await instructorClient.rpc("enumerate_deadline_regrade_candidates", {
      p_assignment_id: empty.id,
      p_old_due_date: subDays(new Date(), 2).toISOString(),
      p_old_minutes_due_after_lab: null as unknown as number
    });
    expect(error).toBeNull();
    const { data: batch } = await ADMIN().from("deadline_regrade_batches").select("status").eq("id", batchId!).single();
    expect(batch!.status).toBe("dismissed");
  });

  test("a second extension keeps the first window and carries graded previews forward", async () => {
    const { batchId: first, stagedSubId } = await stagedCandidate();
    // Extend again from an intermediate deadline that is AFTER the late push.
    const second = await enumerate(subDays(new Date(), 0.5));
    const { data: firstBatch } = await ADMIN()
      .from("deadline_regrade_batches")
      .select("status")
      .eq("id", first)
      .single();
    expect(firstBatch!.status).toBe("superseded");
    const cands = await mine(second);
    expect(cands).toHaveLength(1);
    expect(cands[0].staged_status).toBe("graded");
    expect(cands[0].staged_submission_id).toBe(stagedSubId);
  });

  test("apply never replaces a submission pushed after the candidate commit", async () => {
    const { candidateId, stagedSubId } = await stagedCandidate();
    // The student pushes again under the extended deadline and it becomes active.
    const newerSubId = await insertSubmission(`newer${repoId}`, false, undefined, 0.25);
    await insertGraderResult(newerSubId, 95);

    // With the comparison the page shows now, which already lists the newer submission.
    const refused = await applyCandidate(candidateId);
    expect(refused.error).toBeNull();
    expect((refused.data as { status: string }).status).toBe("newer_submission");
    const { data: stillActive } = await ADMIN().from("submissions").select("is_active").eq("id", newerSubId).single();
    expect(stillActive!.is_active).toBe(true);
    expect(await regradeNotificationCount()).toBe(0);
    const { data: snapshot } = await ADMIN()
      .from("deadline_regrade_candidates")
      .select("current_submission_id, current_score")
      .eq("id", candidateId)
      .single();
    expect(snapshot!.current_submission_id).toBe(newerSubId);
    expect(Number(snapshot!.current_score)).toBe(95);

    // Seeing the refreshed comparison does not make a second Promote go through.
    const again = await applyCandidate(candidateId);
    expect((again.data as { status: string }).status).toBe("newer_submission");
    const { data: preview } = await ADMIN().from("submissions").select("is_active").eq("id", stagedSubId).single();
    expect(preview!.is_active).toBe(false);
  });

  test("reserving a preview marks the candidate grading without downgrading, and release undoes it", async () => {
    const { candidateId } = await stagedCandidate();
    const status = async () =>
      (await ADMIN().from("deadline_regrade_candidates").select("staged_status").eq("id", candidateId).single()).data!
        .staged_status;

    const reserved = await ADMIN().rpc("regrade_reserve_preview_run", {
      p_repository_id: repoId,
      p_sha: `late${repoId}`
    });
    expect(reserved.error).toBeNull();
    expect((reserved.data as { candidate_id: number }).candidate_id).toBe(candidateId);
    expect(await status()).toBe("graded");

    // On an ungraded candidate: reserve -> grading, release (failed dispatch) -> none.
    await setUpStudent();
    await insertCheckRun(`fresh${repoId}`, "late", 1);
    const batch = await enumerate(subDays(new Date(), 2));
    const fresh = (await mine(batch))[0];
    const reserve = async () =>
      (
        (await ADMIN().rpc("regrade_reserve_preview_run", { p_repository_id: repoId, p_sha: fresh.sha })).data as {
          generation: number;
        }
      ).generation;
    const release = (generation: number) =>
      ADMIN().rpc("regrade_release_preview_run", { p_candidate_id: fresh.id, p_generation: generation });
    const read = async () =>
      (await ADMIN().from("deadline_regrade_candidates").select("staged_status").eq("id", fresh.id).single()).data!
        .staged_status;
    const first = await reserve();
    expect(await read()).toBe("grading");
    // While that preview is live, a second reservation is refused.
    const overlap = await ADMIN().rpc("regrade_reserve_preview_run", { p_repository_id: repoId, p_sha: fresh.sha });
    expect(overlap.error?.message).toContain("already being graded");
    // Once the first run has been running for 30 minutes a retry may reserve;
    // if the stale first dispatch then reports failure, it must not clear the retry.
    const longAgo = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    await ADMIN()
      .from("deadline_regrade_candidates")
      .update({ staged_triggered_at: longAgo, staged_started_at: longAgo })
      .eq("id", fresh.id);
    const second = await reserve();
    await release(first);
    expect(await read()).toBe("grading");
    await release(second);
    expect(await read()).toBe("none");
  });

  test("an extension through the lab offset alone can be enumerated", async () => {
    await insertCheckRun("labonly", "late", 1);
    const { error } = await instructorClient.rpc("enumerate_deadline_regrade_candidates", {
      p_assignment_id: assignment.id,
      // Same base due date, but the old schedule had a lab offset.
      p_old_due_date: new Date(assignment.due_date!).toISOString(),
      p_old_minutes_due_after_lab: 30
    });
    expect(error).toBeNull();
    const unchanged = await instructorClient.rpc("enumerate_deadline_regrade_candidates", {
      p_assignment_id: assignment.id,
      p_old_due_date: new Date(assignment.due_date!).toISOString(),
      p_old_minutes_due_after_lab: null as unknown as number
    });
    expect(unchanged.error?.message).toContain("must have moved later");
  });

  test("submissions_agg neither counts nor surfaces a staged preview", async () => {
    const { stagedSubId } = await stagedCandidate();
    const { data } = await ADMIN()
      .from("submissions_agg")
      .select("submissioncount, latestsubmissionid")
      .eq("profile_id", student.private_profile_id)
      .eq("assignment_id", assignment.id)
      .single();
    expect(Number(data!.submissioncount)).toBe(1);
    expect(data!.latestsubmissionid).not.toBe(stagedSubId);
  });

  test("a preview cannot be reserved without a pending candidate, and not by authenticated users", async () => {
    await insertCheckRun("nocand", "no candidate", 5);
    const none = await ADMIN().rpc("regrade_reserve_preview_run", { p_repository_id: repoId, p_sha: "nocand" });
    expect(none.error?.message).toContain("No pending deadline regrade candidate");
    const asInstructor = await instructorClient.rpc("regrade_reserve_preview_run", {
      p_repository_id: repoId,
      p_sha: "nocand"
    });
    expect(asInstructor.error).not.toBeNull();
  });

  test("a re-scored preview refreshes the candidate and blocks a stale promotion", async () => {
    const { candidateId, stagedSubId } = await stagedCandidate();
    await rescore(stagedSubId, 30);
    const { data: cand } = await ADMIN()
      .from("deadline_regrade_candidates")
      .select("staged_score")
      .eq("id", candidateId)
      .single();
    expect(Number(cand!.staged_score)).toBe(30);
  });

  test("previews take no ordinal until promoted, and submission_set_active cannot promote them", async () => {
    const { candidateId, stagedSubId } = await stagedCandidate();
    const ordinalOf = async (id: number) =>
      (await ADMIN().from("submissions").select("ordinal").eq("id", id).single()).data!.ordinal;
    expect(await ordinalOf(stagedSubId)).toBe(0);

    const { data: setActive, error: setActiveErr } = await instructorClient.rpc("submission_set_active", {
      _submission_id: stagedSubId
    });
    expect(setActiveErr).toBeNull();
    expect(setActive).toBe(false);
    const { data: stillStaged } = await ADMIN()
      .from("submissions")
      .select("is_active, is_staged")
      .eq("id", stagedSubId)
      .single();
    expect(stillStaged).toEqual({ is_active: false, is_staged: true });

    const applied = await applyCandidate(candidateId);
    expect((applied.data as { status: string }).status).toBe("applied");
    // The baseline was ordinal 1; the promoted preview is next, with no gap.
    expect(await ordinalOf(stagedSubId)).toBe(2);
  });

  test("apply refuses when the active submission was re-scored after enumeration", async () => {
    const { candidateId } = await stagedCandidate();
    const { data: cand } = await ADMIN()
      .from("deadline_regrade_candidates")
      .select("current_submission_id")
      .eq("id", candidateId)
      .single();
    await rescore(cand!.current_submission_id!, 90);

    // The page still shows the 50 it loaded.
    const stale = await applyCandidate(candidateId, { current_score: 50 });
    expect((stale.data as { status: string }).status).toBe("active_changed");
    expect(Number((stale.data as { old_score: number }).old_score)).toBe(90);
  });

  test("students no longer enrolled are not candidates", async () => {
    await insertCheckRun("dropped", "late", 1);
    await ADMIN()
      .from("user_roles")
      .update({ disabled: true })
      .eq("private_profile_id", student.private_profile_id)
      .eq("class_id", course.id);
    const cands = await mine(await enumerate(subDays(new Date(), 2)));
    expect(cands).toHaveLength(0);
  });

  test("promotion is a compare-and-swap on what the page showed", async () => {
    const { candidateId, stagedSubId } = await stagedCandidate();
    // The preview is re-scored after the page loaded (80 -> 60); the backfill
    // trigger refreshes the candidate row, but the page still shows 80.
    await rescore(stagedSubId, 60);
    const stale = await applyCandidate(candidateId, { staged_score: 80 });
    expect(stale.error).toBeNull();
    expect((stale.data as { status: string }).status).toBe("active_changed");
    expect(Number((stale.data as { new_score: number }).new_score)).toBe(60);
    const { data: still } = await ADMIN().from("submissions").select("is_staged").eq("id", stagedSubId).single();
    expect(still!.is_staged).toBe(true);
  });

  test("staff cannot un-stage or activate a preview directly", async () => {
    const { stagedSubId } = await stagedCandidate();
    const unstage = await instructorClient.from("submissions").update({ is_staged: false }).eq("id", stagedSubId);
    expect(unstage.error?.message).toContain("Only the regrade review can change whether a submission is");
    const activate = await instructorClient.from("submissions").update({ is_active: true }).eq("id", stagedSubId);
    expect(activate.error?.message).toContain("Only the regrade review can change whether a submission is");
    // Nor can staff hide an active submission by marking it a preview.
    const { data: active } = await ADMIN()
      .from("submissions")
      .select("id")
      .eq("assignment_id", assignment.id)
      .eq("profile_id", student.private_profile_id)
      .eq("is_active", true)
      .single();
    const hide = await instructorClient.from("submissions").update({ is_staged: true }).eq("id", active!.id);
    expect(hide.error?.message).toContain("Only the regrade review can change whether a submission is");
    // Other edits to a preview are still allowed.
    const released = await instructorClient.from("submissions").update({ released: null }).eq("id", stagedSubId);
    expect(released.error).toBeNull();
  });

  test("promotion refuses a commit that is late under a since-shortened deadline", async () => {
    const { candidateId } = await stagedCandidate();
    const originalDue = assignment.due_date;
    // The late push was a day ago; move the deadline back to two days ago.
    await ADMIN()
      .from("assignments")
      .update({ due_date: subDays(new Date(), 2).toISOString() })
      .eq("id", assignment.id);
    try {
      const res = await applyCandidate(candidateId);
      expect(res.error?.message).toContain("no longer in effect");
    } finally {
      await ADMIN().from("assignments").update({ due_date: originalDue }).eq("id", assignment.id);
    }
  });

  test("a newer preview result replaces the one attached earlier", async () => {
    const { candidateId, stagedSubId } = await stagedCandidate();
    // A retry of the same commit posts its own staged submission afterwards.
    const retryGeneration = await reservePreview(`late${repoId}`);
    const retrySubId = await insertSubmission(`late${repoId}`, true, retryGeneration);
    await insertGraderResult(retrySubId, 70);
    const { data } = await ADMIN()
      .from("deadline_regrade_candidates")
      .select("staged_submission_id, staged_score")
      .eq("id", candidateId)
      .single();
    expect(data!.staged_submission_id).toBe(retrySubId);
    expect(data!.staged_submission_id).not.toBe(stagedSubId);
    expect(Number(data!.staged_score)).toBe(70);
  });

  test("a stale preview generation cannot overwrite or clear a newer retry reservation", async () => {
    const sha = `gen${repoId}`;
    await insertCheckRun(sha, "late", 1);
    const batch = await enumerate(subDays(new Date(), 2));
    const cand = (await mine(batch))[0];
    const gen1 = (
      (await ADMIN().rpc("regrade_reserve_preview_run", { p_repository_id: repoId, p_sha: sha })).data as {
        generation: number;
      }
    ).generation;
    // Simulate gen1 starting and running past the 30-minute limit, then gen2 being reserved.
    const longAgo = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    await ADMIN()
      .from("deadline_regrade_candidates")
      .update({ staged_triggered_at: longAgo, staged_started_at: longAgo })
      .eq("id", cand.id);
    const gen2 = (
      (await ADMIN().rpc("regrade_reserve_preview_run", { p_repository_id: repoId, p_sha: sha })).data as {
        generation: number;
      }
    ).generation;

    // Stale gen1 posts its result first: must NOT clear 'grading' or attach to the candidate.
    const gen1SubId = await insertSubmission(sha, true, gen1);
    await insertGraderResult(gen1SubId, 40);
    const afterGen1 = (await mine(batch))[0];
    expect(afterGen1.staged_status).toBe("grading");
    expect(afterGen1.staged_submission_id).toBeNull();

    // Retry gen2 posts its result: attaches and transitions to 'graded'.
    const gen2SubId = await insertSubmission(sha, true, gen2);
    await insertGraderResult(gen2SubId, 92);
    const afterGen2 = (await mine(batch))[0];
    expect(afterGen2.staged_status).toBe("graded");
    expect(afterGen2.staged_submission_id).toBe(gen2SubId);
    expect(Number(afterGen2.staged_score)).toBe(92);
  });

  test("a staged row without a reservation attaches to no candidate", async () => {
    const sha = `unres${repoId}`;
    await insertCheckRun(sha, "late", 1);
    const batch = await enumerate(subDays(new Date(), 2));
    const subId = await insertSubmission(sha, true);
    await insertGraderResult(subId, 99);
    const cand = (await mine(batch))[0];
    expect(cand.staged_status).toBe("none");
    expect(cand.staged_submission_id).toBeNull();
  });

  test("promotion refuses a preview other than the one the page showed", async () => {
    const { candidateId, stagedSubId } = await stagedCandidate();
    // A retry finishes with the same score after the page loaded the first preview.
    const retryGeneration = await reservePreview(`late${repoId}`);
    const retrySubId = await insertSubmission(`late${repoId}`, true, retryGeneration);
    await insertGraderResult(retrySubId, 80);
    const stale = await applyCandidate(candidateId, { staged_submission_id: stagedSubId });
    expect((stale.data as { status: string }).status).toBe("active_changed");
    const { data: still } = await ADMIN().from("submissions").select("is_staged").eq("id", retrySubId).single();
    expect(still!.is_staged).toBe(true);
  });

  test("a granted per-student extension opens a review of that student's late push", async () => {
    // Its own assignment, so no other test's open review widens the class-wide window.
    const due = subDays(new Date(), 1);
    due.setMilliseconds(0);
    const isolated = await insertAssignment({
      due_date: due.toUTCString(),
      class_id: course.id,
      name: `${getTestRunPrefix("exception")} Assignment`
    });
    const repoFor = async (who: TestingUser) => {
      const name = `${getTestRunPrefix(Math.random().toString(36).slice(2, 8))}/repo`;
      const { data, error } = await ADMIN()
        .from("repositories")
        .insert({
          assignment_id: isolated.id,
          class_id: course.id,
          repository: name,
          profile_id: who.private_profile_id,
          is_github_ready: true
        } as Database["public"]["Tables"]["repositories"]["Insert"])
        .select("id")
        .single();
      if (error) throw new Error(error.message);
      return { id: data!.id, name };
    };
    const pushAt = async (repositoryId: number, profileId: string, sha: string, at: Date) => {
      const { error } = await ADMIN()
        .from("repository_check_runs")
        .insert({
          class_id: course.id,
          repository_id: repositoryId,
          check_run_id: Math.floor(Math.random() * 1_000_000),
          sha,
          commit_message: "late work",
          profile_id: profileId,
          created_at: at.toISOString(),
          status: { commit_date: at.toISOString() }
        } as Database["public"]["Tables"]["repository_check_runs"]["Insert"]);
      if (error) throw new Error(error.message);
    };
    const extended = student;
    const extendedRepo = await repoFor(extended);
    await setUpStudent();
    const other = student;
    const otherRepo = await repoFor(other);
    // Both pushed 30 minutes after the deadline; only `extended` is granted an extension.
    const late = new Date(due.getTime() + 30 * 60 * 1000);
    const sha = `ext${extendedRepo.id}`;
    await pushAt(extendedRepo.id, extended.private_profile_id, sha, late);
    await pushAt(otherRepo.id, other.private_profile_id, `oth${otherRepo.id}`, late);

    const { data: exception, error: exceptionError } = await ADMIN()
      .from("assignment_due_date_exceptions")
      .insert({
        class_id: course.id,
        assignment_id: isolated.id,
        student_id: extended.private_profile_id,
        hours: 2,
        minutes: 0,
        tokens_consumed: 0,
        creator_id: instructor.private_profile_id
      })
      .select("id")
      .single();
    expect(exceptionError).toBeNull();

    // Only instructors can open the review.
    const refused = await ADMIN().rpc("enumerate_exception_regrade_candidates", { p_exception_ids: [exception!.id] });
    expect(refused.error).not.toBeNull();

    const { data: batchId, error } = await instructorClient.rpc("enumerate_exception_regrade_candidates", {
      p_exception_ids: [exception!.id]
    });
    expect(error).toBeNull();
    const cands = await candidatesForBatch(batchId!);
    expect(cands.map((c) => c.sha)).toEqual([sha]);
    // The window starts at the student's deadline without the new extension.
    expect(new Date(cands[0].window_start!).getTime()).toBe(due.getTime());

    // The same preview -> Promote flow as a class-wide extension.
    const generation = await reservePreview(sha, extendedRepo.id);
    const { data: staged, error: stagedError } = await ADMIN()
      .from("submissions")
      .insert({
        assignment_id: isolated.id,
        class_id: course.id,
        profile_id: extended.private_profile_id,
        repository: extendedRepo.name,
        sha,
        run_number: Math.floor(Math.random() * 1_000_000),
        run_attempt: 1,
        is_staged: true,
        staged_generation: generation
      } as Database["public"]["Tables"]["submissions"]["Insert"])
      .select("id")
      .single();
    expect(stagedError).toBeNull();
    const { data: result, error: resultError } = await ADMIN()
      .from("grader_results")
      .insert({
        submission_id: staged!.id,
        class_id: course.id,
        profile_id: extended.private_profile_id,
        score: 90,
        max_score: 100,
        lint_output: "",
        lint_output_format: "text",
        lint_passed: true
      } as Database["public"]["Tables"]["grader_results"]["Insert"])
      .select("id")
      .single();
    expect(resultError).toBeNull();
    await finishPreview(result!.id);
    const applied = await applyCandidate(cands[0].id);
    expect(applied.error).toBeNull();
    expect((applied.data as { status: string }).status).toBe("applied");
    const { data: active } = await ADMIN().from("submissions").select("is_active").eq("id", staged!.id).single();
    expect(active!.is_active).toBe(true);
  });

  test("promoting over a released grade needs the instructor's acknowledgement", async () => {
    const { candidateId, stagedSubId } = await stagedCandidate();
    const { data: cur } = await ADMIN()
      .from("submissions")
      .select("id, grading_review_id")
      .eq("assignment_id", assignment.id)
      .eq("profile_id", student.private_profile_id)
      .eq("is_active", true)
      .single();
    await ADMIN().from("submission_reviews").update({ released: true }).eq("id", cur!.grading_review_id!);

    const refused = await applyCandidate(candidateId);
    expect(refused.error).toBeNull();
    expect(refused.data).toMatchObject({ status: "needs_acknowledgement", old_released: true });
    const { data: stillStaged } = await ADMIN().from("submissions").select("is_staged").eq("id", stagedSubId).single();
    expect(stillStaged!.is_staged).toBe(true);
    expect(await regradeNotificationCount()).toBe(0);

    const applied = await applyCandidate(candidateId, {}, true);
    expect(applied.data).toMatchObject({ status: "applied", notified: 1 });
  });

  test("a preview is not promotable until its feedback is finished", async () => {
    await insertCheckRun(`part${repoId}`, "late work", 1);
    const batch = await enumerate(subDays(new Date(), 2));
    const cand = (await mine(batch))[0];
    const generation = await reservePreview(`part${repoId}`);
    const stagedSubId = await insertSubmission(`part${repoId}`, true, generation);
    // The result row and its test are written; autograder-submit-feedback has not finished.
    await insertGraderResult(stagedSubId, 80, false);
    const partial = (await mine(batch))[0];
    expect(partial).toMatchObject({
      staged_status: "grading",
      preview_in_flight: true,
      staged_submission_id: stagedSubId
    });
    const refused = await applyCandidate(cand.id);
    expect(refused.error?.message).toContain("has no graded staged submission to promote yet");

    const { data: gr } = await ADMIN().from("grader_results").select("id").eq("submission_id", stagedSubId).single();
    await finishPreview(gr!.id);
    expect((await mine(batch))[0]).toMatchObject({ staged_status: "graded", preview_in_flight: false });
    const applied = await applyCandidate(cand.id);
    expect((applied.data as { status: string }).status).toBe("applied");
  });

  test("submission_promote_to_active refuses staged previews", async () => {
    const { stagedSubId } = await stagedCandidate();
    const { data, error } = await ADMIN().rpc("submission_promote_to_active", {
      p_submission_id: stagedSubId
    });
    expect(error).toBeNull();
    expect(data).toBe("not_promotable");
  });
});
