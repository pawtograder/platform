/**
 * Unit tests for assignment-group-leave's RPC call and error handling.
 *
 * The transactional D2 SQL logic itself (delete an empty group without submissions, keep an empty group with
 * submissions + empty permission sync, non-last member sync, and serialization) lives in `public._leave_assignment_group`.
 * It is tested by `tests/sql/assignment-group-archival-and-lineage.sql` and, through `leave_github_assignment_group`,
 * by `tests/manual/leave_github_assignment_group.sql`.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-env assignment-group-leave/leaveGroup.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { IllegalArgumentError, SecurityError } from "../_shared/HandlerUtils.ts";
import { leaveAssignmentGroupMembership } from "./leaveGroup.ts";

type RpcCall = { name: string; args: Record<string, unknown> };

function fakeStudentClient(error: { code?: string; message: string; hint?: string } | null) {
  const calls: RpcCall[] = [];
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return Promise.resolve({ data: error ? null : { group_outcome: "not_empty" }, error });
    }
  };
  return {
    client: client as unknown as Parameters<typeof leaveAssignmentGroupMembership>[0],
    calls
  };
}

Deno.test("leaveAssignmentGroupMembership: leaves through leave_assignment_group", async () => {
  const { client, calls } = fakeStudentClient(null);
  await leaveAssignmentGroupMembership(client, 42);
  assertEquals(calls, [{ name: "leave_assignment_group", args: { p_membership_id: 42 } }]);
});

Deno.test(
  "leaveAssignmentGroupMembership: a membership that is gone throws IllegalArgumentError (not in group)",
  async () => {
    const { client } = fakeStudentClient({
      code: "42501",
      message: "You are not a member of this group",
      hint: "assignment_group_membership_not_found"
    });
    const err = await assertRejects(() => leaveAssignmentGroupMembership(client, 42), IllegalArgumentError);
    assertEquals(err.details, "You are not a member of any group for this assignment");
  }
);

Deno.test("leaveAssignmentGroupMembership: a 42501 without the membership hint is a generic failure", async () => {
  for (const hint of [undefined, "Grant the required privileges to the current role"]) {
    const { client } = fakeStudentClient({
      code: "42501",
      message: "permission denied for function leave_assignment_group",
      hint
    });
    const err = await assertRejects(
      () => leaveAssignmentGroupMembership(client, 42),
      Error,
      "Failed to remove member from group"
    );
    assertEquals(err instanceof IllegalArgumentError, false);
  }
});

Deno.test("leaveAssignmentGroupMembership: a deadline that passed meanwhile throws SecurityError", async () => {
  const { client } = fakeStudentClient({ code: "23514", message: "Group formation deadline has passed" });
  const err = await assertRejects(() => leaveAssignmentGroupMembership(client, 42), SecurityError);
  assertEquals(err.details, "Group formation deadline has passed");
});

Deno.test("leaveAssignmentGroupMembership: any other RPC error throws generic failure", async () => {
  const { client } = fakeStudentClient({ code: "55P03", message: "lock timeout" });
  await assertRejects(() => leaveAssignmentGroupMembership(client, 42), Error, "Failed to remove member from group");
});
