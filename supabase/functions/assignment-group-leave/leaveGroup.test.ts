/**
 * Unit tests for assignment-group-leave's provider RPC routing and error handling.
 *
 * The transactional D2 SQL logic itself (dissolve empty group without submissions, keep empty group
 * with submissions + empty permission sync, non-last member sync, and FOR UPDATE serialization) lives
 * in `public.leave_github_assignment_group` and is tested by `tests/manual/leave_github_assignment_group.sql`.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-env assignment-group-leave/leaveGroup.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { IllegalArgumentError } from "../_shared/HandlerUtils.ts";
import { leaveAssignmentGroupMembership } from "./leaveGroup.ts";

type RpcCall = { name: string; args: Record<string, unknown> };

function fakeAdminClient(result: { data: unknown; error: unknown }) {
  const calls: RpcCall[] = [];
  const client = {
    rpc: (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return Promise.resolve(result);
    }
  };
  return {
    client: client as unknown as Parameters<typeof leaveAssignmentGroupMembership>[0],
    calls
  };
}

Deno.test("leaveAssignmentGroupMembership: GitHub assignment calls leave_github_assignment_group", async () => {
  const { client, calls } = fakeAdminClient({ data: true, error: null });
  await leaveAssignmentGroupMembership(client, "github", 42);
  assertEquals(calls, [{ name: "leave_github_assignment_group", args: { p_membership_id: 42 } }]);
});

Deno.test("leaveAssignmentGroupMembership: Forgejo assignment calls leave_forgejo_assignment_group", async () => {
  const { client, calls } = fakeAdminClient({ data: true, error: null });
  await leaveAssignmentGroupMembership(client, "forgejo", 99);
  assertEquals(calls, [{ name: "leave_forgejo_assignment_group", args: { p_membership_id: 99 } }]);
});

Deno.test("leaveAssignmentGroupMembership: false return throws IllegalArgumentError (not in group)", async () => {
  for (const provider of ["github", "forgejo"] as const) {
    const { client } = fakeAdminClient({ data: false, error: null });
    const err = await assertRejects(() => leaveAssignmentGroupMembership(client, provider, 42), IllegalArgumentError);
    assertEquals(err.details, "You are not a member of any group for this assignment");
  }
});

Deno.test("leaveAssignmentGroupMembership: RPC error throws generic failure", async () => {
  for (const provider of ["github", "forgejo"] as const) {
    const { client } = fakeAdminClient({ data: null, error: { message: "lock timeout" } });
    await assertRejects(
      () => leaveAssignmentGroupMembership(client, provider, 42),
      Error,
      "Failed to remove member from group"
    );
  }
});
