import { test, expect } from "../global-setup";
import dotenv from "dotenv";
import {
  createClass,
  createUsersInClass,
  insertAssignment,
  insertPreBakedSubmission,
  supabase,
  TestingUser,
  getAuthTokenForUser
} from "./TestingUtils";
import { LLMRateLimitConfig } from "@/utils/supabase/DatabaseTypes";
import { APIRequestContext } from "@playwright/test";

dotenv.config({ path: ".env.local", quiet: true });

// No env var exists for this account, so any request that gets past the rate limiter
// fails in getChatModel with a 500 instead of calling a real LLM provider.
const NO_KEY_ACCOUNT = "rate_limit_e2e_no_key";
const MISSING_KEY_ERROR = `OpenAI API key is required, must set env var OPENAI_API_KEY_${NO_KEY_ACCOUNT}`;
const ASSIGNMENT_TOTAL = 3;
const COOLDOWN_MINUTES = 60;
// The remaining minutes depend on when the request lands, so match any count.
const COOLDOWN_ERROR =
  /^Rate limit: Please wait \d+ more minute\(s\) before requesting Feedbot feedback for this assignment\.$/;

let atLimitStudent: TestingUser;
let underLimitStudent: TestingUser;
let atLimitTestId: number;
let underLimitTestId: number;
let cooldownStudent: TestingUser;
let cooldownTestId: number;
let cooldownBlockedStudent: TestingUser;
let cooldownBlockedTestId: number;
let cooldownOtherStudent: TestingUser;
let cooldownOtherTestId: number;
// groupMemberA and groupMemberB share a group on each group assignment; otherGroupMember is in
// another group on the same assignment.
let groupMemberA: TestingUser;
let groupMemberB: TestingUser;
let otherGroupMember: TestingUser;
let groupAtLimitTestId: number;
let groupUnderLimitTestId: number;
let groupCooldownBlockedTestId: number;
let groupCooldownOtherTestId: number;

async function getFirstGraderResultTestId(submission_id: number): Promise<number> {
  const { data, error } = await supabase
    .from("grader_result_tests")
    .select("id, grader_results!grader_result_tests_grader_result_id_fkey!inner(submission_id)")
    .eq("grader_results.submission_id", submission_id)
    .order("id", { ascending: true })
    .limit(1)
    .single();
  if (error || !data) {
    throw new Error(`Failed to get grader result test for submission ${submission_id}: ${error?.message}`);
  }
  return data.id;
}

/**
 * Creates a prior submission with `priorUses` llm_inference_usage rows (skipped when 0) and a current
 * submission whose first test has a Feedbot prompt with `rate_limit`. Returns the current test id.
 *
 * With `assignment_group_id`, both submissions belong to the group and have no profile_id, as group
 * submissions do, and `student` is the member who used the prior hints.
 */
async function setUpStudent({
  student,
  assignment_group_id,
  class_id,
  assignment_id,
  priorUses,
  rate_limit
}: {
  student: TestingUser;
  assignment_group_id?: number;
  class_id: number;
  assignment_id: number;
  priorUses: number;
  rate_limit: LLMRateLimitConfig;
}): Promise<number> {
  const owner = assignment_group_id ? { assignment_group_id } : { student_profile_id: student.private_profile_id };
  if (priorUses > 0) {
    const prior = await insertPreBakedSubmission({
      ...owner,
      assignment_id,
      class_id
    });
    const priorTestId = await getFirstGraderResultTestId(prior.submission_id);
    const { error: usageError } = await supabase.from("llm_inference_usage").insert(
      Array.from({ length: priorUses }, () => ({
        class_id,
        created_by: student.user_id,
        grader_result_test_id: priorTestId,
        submission_id: prior.submission_id,
        account: NO_KEY_ACCOUNT,
        model: "gpt-4o-mini",
        provider: "openai",
        input_tokens: 0,
        output_tokens: 0
      }))
    );
    if (usageError) {
      throw new Error(`Failed to seed llm_inference_usage: ${usageError.message}`);
    }
  }

  const current = await insertPreBakedSubmission({
    ...owner,
    assignment_id,
    class_id
  });
  const currentTestId = await getFirstGraderResultTestId(current.submission_id);
  const { error: updateError } = await supabase
    .from("grader_result_tests")
    .update({
      extra_data: {
        llm: {
          prompt: "Rate limit e2e test prompt",
          provider: "openai",
          model: "gpt-4o-mini",
          account: NO_KEY_ACCOUNT,
          rate_limit
        }
      }
    })
    .eq("id", currentTestId);
  if (updateError) {
    throw new Error(`Failed to set LLM prompt: ${updateError.message}`);
  }
  return currentTestId;
}

async function createGroup({
  class_id,
  assignment_id,
  name,
  members
}: {
  class_id: number;
  assignment_id: number;
  name: string;
  members: TestingUser[];
}): Promise<number> {
  const { data: group, error: groupError } = await supabase
    .from("assignment_groups")
    .insert({ assignment_id, class_id, name })
    .select("id")
    .single();
  if (groupError || !group) {
    throw new Error(`Failed to create assignment group: ${groupError?.message}`);
  }
  const { error: membersError } = await supabase.from("assignment_groups_members").insert(
    members.map((member) => ({
      assignment_group_id: group.id,
      assignment_id,
      class_id,
      profile_id: member.private_profile_id,
      added_by: members[0].private_profile_id
    }))
  );
  if (membersError) {
    throw new Error(`Failed to add group members: ${membersError.message}`);
  }
  return group.id;
}

async function callLLMHintAPI(request: APIRequestContext, testId: number, student: TestingUser) {
  const authToken = await getAuthTokenForUser(student);
  const projectRef = process.env.NEXT_PUBLIC_SUPABASE_URL!.split("//")[1].split(".")[0];
  const cookieName = `sb-${projectRef}-auth-token`;
  const sessionData = {
    access_token: authToken,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: "dummy-refresh-token",
    user: { id: student.user_id, email: student.email }
  };
  const response = await request.post("/api/llm-hint", {
    data: { testId },
    headers: {
      "Content-Type": "application/json",
      Cookie: `${cookieName}=${encodeURIComponent(JSON.stringify(sessionData))}`
    }
  });
  return { status: response.status(), body: (await response.json()) as { error?: string; success?: boolean } };
}

test.beforeAll(async () => {
  // Seeds 8 students, 4 groups and 15 submissions, so allow more than the default 60s.
  test.setTimeout(120_000);
  const course = await createClass({ name: "LLM Hint Rate Limit Test Class" });
  const users = await createUsersInClass([
    { role: "student", class_id: course.id },
    { role: "student", class_id: course.id },
    { role: "student", class_id: course.id },
    { role: "student", class_id: course.id },
    { role: "student", class_id: course.id },
    { role: "student", class_id: course.id },
    { role: "student", class_id: course.id },
    { role: "student", class_id: course.id }
  ]);
  [
    atLimitStudent,
    underLimitStudent,
    cooldownStudent,
    cooldownBlockedStudent,
    cooldownOtherStudent,
    groupMemberA,
    groupMemberB,
    otherGroupMember
  ] = users;
  const assignment = await insertAssignment({
    class_id: course.id,
    due_date: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    name: "LLM Hint Rate Limit Assignment"
  });

  // Both students share the assignment, so the under-limit case also checks that
  // another student's usage is not counted against them.
  atLimitTestId = await setUpStudent({
    student: atLimitStudent,
    class_id: course.id,
    assignment_id: assignment.id,
    priorUses: ASSIGNMENT_TOTAL,
    rate_limit: { assignment_total: ASSIGNMENT_TOTAL }
  });
  underLimitTestId = await setUpStudent({
    student: underLimitStudent,
    class_id: course.id,
    assignment_id: assignment.id,
    priorUses: ASSIGNMENT_TOTAL - 1,
    rate_limit: { assignment_total: ASSIGNMENT_TOTAL }
  });

  // This case gets an assignment with no usage at all, so the cooldown lookup finds zero rows,
  // which must not be treated as an error.
  const cooldownAssignment = await insertAssignment({
    class_id: course.id,
    due_date: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    name: "LLM Hint Cooldown Assignment"
  });
  cooldownTestId = await setUpStudent({
    student: cooldownStudent,
    class_id: course.id,
    assignment_id: cooldownAssignment.id,
    priorUses: 0,
    rate_limit: { cooldown: COOLDOWN_MINUTES }
  });

  // One student has just used a hint on this assignment and the other has not. The cooldown is
  // per student, so it blocks only the student who used the hint.
  const cooldownScopeAssignment = await insertAssignment({
    class_id: course.id,
    due_date: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    name: "LLM Hint Cooldown Scope Assignment"
  });
  cooldownBlockedTestId = await setUpStudent({
    student: cooldownBlockedStudent,
    class_id: course.id,
    assignment_id: cooldownScopeAssignment.id,
    priorUses: 1,
    rate_limit: { cooldown: COOLDOWN_MINUTES }
  });
  cooldownOtherTestId = await setUpStudent({
    student: cooldownOtherStudent,
    class_id: course.id,
    assignment_id: cooldownScopeAssignment.id,
    priorUses: 0,
    rate_limit: { cooldown: COOLDOWN_MINUTES }
  });

  // Group submissions have no profile_id, so only the assignment_group_id filter separates one
  // group's usage from another's. groupMemberA uses the hints and groupMemberB asks next.
  const groupAssignment = await insertAssignment({
    class_id: course.id,
    due_date: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    name: "LLM Hint Rate Limit Group Assignment",
    group_config: "groups"
  });
  const fullGroupId = await createGroup({
    class_id: course.id,
    assignment_id: groupAssignment.id,
    name: "rate-limit-full",
    members: [groupMemberA, groupMemberB]
  });
  const underGroupId = await createGroup({
    class_id: course.id,
    assignment_id: groupAssignment.id,
    name: "rate-limit-under",
    members: [otherGroupMember]
  });
  groupAtLimitTestId = await setUpStudent({
    student: groupMemberA,
    assignment_group_id: fullGroupId,
    class_id: course.id,
    assignment_id: groupAssignment.id,
    priorUses: ASSIGNMENT_TOTAL,
    rate_limit: { assignment_total: ASSIGNMENT_TOTAL }
  });
  groupUnderLimitTestId = await setUpStudent({
    student: otherGroupMember,
    assignment_group_id: underGroupId,
    class_id: course.id,
    assignment_id: groupAssignment.id,
    priorUses: ASSIGNMENT_TOTAL - 1,
    rate_limit: { assignment_total: ASSIGNMENT_TOTAL }
  });

  const groupCooldownAssignment = await insertAssignment({
    class_id: course.id,
    due_date: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    name: "LLM Hint Cooldown Group Assignment",
    group_config: "groups"
  });
  const cooldownUsedGroupId = await createGroup({
    class_id: course.id,
    assignment_id: groupCooldownAssignment.id,
    name: "cooldown-used",
    members: [groupMemberA, groupMemberB]
  });
  const cooldownOtherGroupId = await createGroup({
    class_id: course.id,
    assignment_id: groupCooldownAssignment.id,
    name: "cooldown-other",
    members: [otherGroupMember]
  });
  groupCooldownBlockedTestId = await setUpStudent({
    student: groupMemberA,
    assignment_group_id: cooldownUsedGroupId,
    class_id: course.id,
    assignment_id: groupCooldownAssignment.id,
    priorUses: 1,
    rate_limit: { cooldown: COOLDOWN_MINUTES }
  });
  groupCooldownOtherTestId = await setUpStudent({
    student: otherGroupMember,
    assignment_group_id: cooldownOtherGroupId,
    class_id: course.id,
    assignment_id: groupCooldownAssignment.id,
    priorUses: 0,
    rate_limit: { cooldown: COOLDOWN_MINUTES }
  });
});

test.describe("LLM Hint API rate limits", () => {
  test("returns 429 once the student has used assignment_total hints on other submissions", async ({ request }) => {
    const { status, body } = await callLLMHintAPI(request, atLimitTestId, atLimitStudent);
    expect(status).toBe(429);
    expect(body.error).toBe(
      `Rate limit: Maximum number of Feedbot responses (${ASSIGNMENT_TOTAL}) for this assignment has been reached.`
    );
  });

  test("does not rate limit a student below assignment_total", async ({ request }) => {
    const { status, body } = await callLLMHintAPI(request, underLimitTestId, underLimitStudent);
    // Past the rate limiter, the route fails on the missing provider key for NO_KEY_ACCOUNT.
    expect(status).toBe(500);
    expect(body.error).toBe(MISSING_KEY_ERROR);
  });

  test("does not block the first hint on an assignment when a cooldown is configured", async ({ request }) => {
    const { status, body } = await callLLMHintAPI(request, cooldownTestId, cooldownStudent);
    expect(status).toBe(500);
    expect(body.error).toBe(MISSING_KEY_ERROR);
  });

  test("returns 429 during the cooldown after the student's own hint on another submission", async ({ request }) => {
    const { status, body } = await callLLMHintAPI(request, cooldownBlockedTestId, cooldownBlockedStudent);
    expect(status).toBe(429);
    expect(body.error).toMatch(COOLDOWN_ERROR);
  });

  test("does not start the cooldown for other students on the assignment", async ({ request }) => {
    // cooldownBlockedStudent used a hint on this assignment moments ago.
    const { status, body } = await callLLMHintAPI(request, cooldownOtherTestId, cooldownOtherStudent);
    expect(status).toBe(500);
    expect(body.error).toBe(MISSING_KEY_ERROR);
  });

  test("counts a group member's hints toward the group's assignment_total", async ({ request }) => {
    // groupMemberA used the group's hints on an earlier group submission.
    const { status, body } = await callLLMHintAPI(request, groupAtLimitTestId, groupMemberB);
    expect(status).toBe(429);
    expect(body.error).toBe(
      `Rate limit: Maximum number of Feedbot responses (${ASSIGNMENT_TOTAL}) for this assignment has been reached.`
    );
  });

  test("does not count another group's hints toward assignment_total", async ({ request }) => {
    // The other group on this assignment is at the limit; this group is one below it.
    const { status, body } = await callLLMHintAPI(request, groupUnderLimitTestId, otherGroupMember);
    expect(status).toBe(500);
    expect(body.error).toBe(MISSING_KEY_ERROR);
  });

  test("starts the cooldown for the whole group after a member's hint", async ({ request }) => {
    const { status, body } = await callLLMHintAPI(request, groupCooldownBlockedTestId, groupMemberB);
    expect(status).toBe(429);
    expect(body.error).toMatch(COOLDOWN_ERROR);
  });

  test("does not start the cooldown for another group on the assignment", async ({ request }) => {
    // groupMemberA used a hint for the other group on this assignment moments ago.
    const { status, body } = await callLLMHintAPI(request, groupCooldownOtherTestId, otherGroupMember);
    expect(status).toBe(500);
    expect(body.error).toBe(MISSING_KEY_ERROR);
  });
});
