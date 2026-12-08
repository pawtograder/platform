// Skipped unless RUN_SUPABASE_INTEGRATION_TESTS=true (needs local Supabase).
//
// #1459: a student could replace a graded, released paper exam by uploading a file. Exams,
// quizzes and surveys are all repo_mode 'none', and create_no_repo_submission only checked
// repo_mode, so the upload became the active submission and the staff-created scan, with its
// grade, was set inactive.
import { addDays } from "date-fns";
import type { TestingUser } from "@/tests/e2e/TestingUtils";
import type { Database } from "@/utils/supabase/SupabaseTypes";

// Loaded in beforeAll, not imported: TestingUtils builds a Supabase admin client when it's
// evaluated and throws without SUPABASE_URL, so a static import would fail a plain `npx jest`
// instead of skipping this file.
type TestingUtils = typeof import("@/tests/e2e/TestingUtils");
let tu: TestingUtils;

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("dotenv").config({ path: ".env.local" });
} catch {
  /* optional */
}

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const integrationEnabled = process.env.RUN_SUPABASE_INTEGRATION_TESTS === "true";

const describeIntegration = url && serviceKey && integrationEnabled ? describe : describe.skip;

type AssignmentType = Database["public"]["Enums"]["assignment_type"];

describeIntegration("#1459: students can only upload to code assignments", () => {
  let classId: number;
  let student: TestingUser;

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    tu = require("@/tests/e2e/TestingUtils");
    const course = await tu.createClass({ name: "No student uploads on exams #1459" });
    classId = course.id;
    student = await tu.createUserInClass({ role: "student", class_id: classId });
  });

  // Released yesterday, due next week, upload-mode: everything create_no_repo_submission
  // checked before #1459, so the only thing left to refuse it is the assignment type.
  async function releasedUploadAssignment(assignmentType: AssignmentType) {
    return tu.insertAssignment({
      class_id: classId,
      name: `${assignmentType} #1459`,
      assignment_type: assignmentType,
      repo_mode: "none",
      release_date: addDays(new Date(), -1).toISOString(),
      due_date: addDays(new Date(), 7).toISOString()
    });
  }

  async function studentUpload(assignmentId: number) {
    const client = await tu.createAuthenticatedClient(student);
    return client.rpc("create_no_repo_submission", { p_assignment_id: assignmentId, p_files: [] });
  }

  async function activeSubmissionIds(assignmentId: number): Promise<number[]> {
    const { data, error } = await tu.supabase
      .from("submissions")
      .select("id")
      .eq("assignment_id", assignmentId)
      .eq("profile_id", student.private_profile_id)
      .eq("is_active", true);
    if (error) throw new Error(`read submissions: ${error.message}`);
    return data.map((row) => row.id);
  }

  test("an upload on a paper exam is refused and the graded scan stays active", async () => {
    const exam = await releasedUploadAssignment("exam");
    // The row exam_create_submission writes for a confirmed scan.
    const { data: scan, error: scanErr } = await tu.supabase
      .from("submissions")
      .insert({
        assignment_id: exam.id,
        profile_id: student.private_profile_id,
        class_id: classId,
        sha: "exam",
        repository: `test-1459/assignment-${exam.id}`,
        run_attempt: 0,
        run_number: 1,
        is_active: true,
        submitted_via: "manual"
      })
      .select("id")
      .single();
    if (scanErr) throw new Error(`insert scan submission: ${scanErr.message}`);

    const { data, error } = await studentUpload(exam.id);

    expect(data).toBeNull();
    expect(error?.code).toBe("42501");
    expect(error?.message).toContain("does not accept student uploads");
    expect(await activeSubmissionIds(exam.id)).toEqual([scan.id]);
  });

  test.each<AssignmentType>(["quiz", "survey"])("an upload on a %s is refused", async (assignmentType) => {
    const assignment = await releasedUploadAssignment(assignmentType);

    const { data, error } = await studentUpload(assignment.id);

    expect(data).toBeNull();
    expect(error?.code).toBe("42501");
    expect(await activeSubmissionIds(assignment.id)).toEqual([]);
  });

  test("an upload on a code assignment still creates the active submission", async () => {
    const assignment = await releasedUploadAssignment("code");

    const { data, error } = await studentUpload(assignment.id);

    expect(error).toBeNull();
    expect(await activeSubmissionIds(assignment.id)).toEqual([data]);
  });
});
