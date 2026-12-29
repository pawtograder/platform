import {
  groupFullForApprovalMessage,
  groupFullMessage,
  parseAcceptInvitationResult,
  parseApproveJoinRequestResult
} from "@/supabase/functions/assignment-group-join/groupCapacity";

// Issue #1009: accepting an invitation must respect assignments.max_group_size. The capacity check runs inside
// public.accept_assignment_group_invitation under a row lock on the group; the edge function reads its answer.
describe("parseAcceptInvitationResult", () => {
  it("reads a successful accept", () => {
    expect(parseAcceptInvitationResult({ ok: true, member_id: 42 })).toEqual({ ok: true, member_id: 42 });
  });

  it("reads a full group with its actual member count and limit", () => {
    expect(parseAcceptInvitationResult({ ok: false, error: "group_full", member_count: 4, max_group_size: 3 })).toEqual(
      { ok: false, error: "group_full", member_count: 4, max_group_size: 3 }
    );
  });

  it("reads already_member and invitation_not_found", () => {
    expect(parseAcceptInvitationResult({ ok: false, error: "already_member" })).toEqual({
      ok: false,
      error: "already_member"
    });
    expect(parseAcceptInvitationResult({ ok: false, error: "invitation_not_found" })).toEqual({
      ok: false,
      error: "invitation_not_found"
    });
  });

  it("throws on shapes the RPC never returns", () => {
    expect(() => parseAcceptInvitationResult(null)).toThrow();
    expect(() => parseAcceptInvitationResult([])).toThrow();
    expect(() => parseAcceptInvitationResult({ ok: true })).toThrow();
    expect(() => parseAcceptInvitationResult({ ok: false, error: "group_full", member_count: 3 })).toThrow();
    expect(() => parseAcceptInvitationResult({ ok: false, error: "something_else" })).toThrow();
  });
});

// Join request approvals take the same group row lock in public.approve_assignment_group_join_request, so an
// approval and an invitation accept racing for the last seat share one capacity check.
describe("parseApproveJoinRequestResult", () => {
  it("reads a successful approval", () => {
    expect(parseApproveJoinRequestResult({ ok: true, member_id: 7 })).toEqual({ ok: true, member_id: 7 });
  });

  it("reads a full group with its actual member count and limit", () => {
    expect(
      parseApproveJoinRequestResult({ ok: false, error: "group_full", member_count: 4, max_group_size: 3 })
    ).toEqual({ ok: false, error: "group_full", member_count: 4, max_group_size: 3 });
  });

  it("reads a request that was already decided, with its status", () => {
    expect(parseApproveJoinRequestResult({ ok: false, error: "join_request_not_pending", status: "rejected" })).toEqual(
      { ok: false, error: "join_request_not_pending", status: "rejected" }
    );
  });

  it("reads join_request_not_found, not_group_member and already_member", () => {
    for (const error of ["join_request_not_found", "not_group_member", "already_member"] as const) {
      expect(parseApproveJoinRequestResult({ ok: false, error })).toEqual({ ok: false, error });
    }
  });

  it("throws on shapes the RPC never returns", () => {
    expect(() => parseApproveJoinRequestResult(undefined)).toThrow();
    expect(() => parseApproveJoinRequestResult({ ok: true })).toThrow();
    expect(() => parseApproveJoinRequestResult({ ok: false, error: "join_request_not_pending" })).toThrow();
    expect(() => parseApproveJoinRequestResult({ ok: false, error: "invitation_not_found" })).toThrow();
  });
});

describe("groupFullMessage", () => {
  it("names the group and its limit", () => {
    expect(groupFullMessage("team-a", 3, 3)).toContain("Group team-a is already full (3 of 3 members)");
  });

  it("reports the actual member count when the group is over the limit", () => {
    expect(groupFullMessage("team-a", 4, 3)).toContain("Group team-a is already full (4 of 3 members)");
  });
});

describe("groupFullForApprovalMessage", () => {
  it("tells the approver the request cannot be approved, without the invitee's advice", () => {
    const message = groupFullForApprovalMessage("team-a", 4, 3);
    expect(message).toBe('Group "team-a" is already full (4 of 3 members). Cannot approve this join request.');
    expect(message).not.toContain("you cannot join");
  });
});
