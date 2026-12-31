import {
  groupFullForApprovalMessage,
  groupFullMessage,
  groupHasRoomForAnotherMember,
  parseAcceptInvitationResult,
  parseApproveJoinRequestResult
} from "@/supabase/functions/assignment-group-join/groupCapacity";

describe("groupHasRoomForAnotherMember", () => {
  it("treats null max_group_size as unlimited", () => {
    expect(groupHasRoomForAnotherMember(0, null)).toBe(true);
    expect(groupHasRoomForAnotherMember(50, null)).toBe(true);
  });

  it("treats max_group_size = 0 as full (matches manageGroupWidget.tsx)", () => {
    expect(groupHasRoomForAnotherMember(0, 0)).toBe(false);
    expect(groupHasRoomForAnotherMember(1, 0)).toBe(false);
  });

  it("enforces positive max_group_size for under, at, and over capacity", () => {
    expect(groupHasRoomForAnotherMember(1, 2)).toBe(true);
    expect(groupHasRoomForAnotherMember(2, 2)).toBe(false);
    expect(groupHasRoomForAnotherMember(3, 2)).toBe(false);
  });
});

// Issue #1009: accepting an invitation must respect assignments.max_group_size. The capacity check runs inside
// public.accept_assignment_group_invitation under assignment and group row locks; the edge function reads its answer.
describe("parseAcceptInvitationResult", () => {
  it("reads a successful accept", () => {
    expect(parseAcceptInvitationResult({ ok: true, member_id: 42 })).toEqual({ ok: true, member_id: 42 });
  });

  it("reads a full group with its actual member count and limit (including max_group_size = 0)", () => {
    expect(parseAcceptInvitationResult({ ok: false, error: "group_full", member_count: 4, max_group_size: 3 })).toEqual(
      { ok: false, error: "group_full", member_count: 4, max_group_size: 3 }
    );
    expect(parseAcceptInvitationResult({ ok: false, error: "group_full", member_count: 0, max_group_size: 0 })).toEqual(
      { ok: false, error: "group_full", member_count: 0, max_group_size: 0 }
    );
  });

  it("reads already_member, already_in_assignment_group, and invitation_not_found", () => {
    for (const error of ["already_member", "already_in_assignment_group", "invitation_not_found"] as const) {
      expect(parseAcceptInvitationResult({ ok: false, error })).toEqual({ ok: false, error });
    }
  });

  it("throws on shapes the RPC never returns", () => {
    expect(() => parseAcceptInvitationResult(null)).toThrow();
    expect(() => parseAcceptInvitationResult([])).toThrow();
    expect(() => parseAcceptInvitationResult({ ok: true })).toThrow();
    expect(() => parseAcceptInvitationResult({ ok: false, error: "group_full", member_count: 3 })).toThrow();
    expect(() => parseAcceptInvitationResult({ ok: false, error: "something_else" })).toThrow();
  });
});

// Join request approvals take the same assignment and group locks in public.approve_assignment_group_join_request,
// so an approval and an invitation accept racing for the last seat share one capacity check.
describe("parseApproveJoinRequestResult", () => {
  it("reads a successful approval", () => {
    expect(parseApproveJoinRequestResult({ ok: true, member_id: 7 })).toEqual({ ok: true, member_id: 7 });
  });

  it("reads a full group with its actual member count and limit (including max_group_size = 0)", () => {
    expect(
      parseApproveJoinRequestResult({ ok: false, error: "group_full", member_count: 4, max_group_size: 3 })
    ).toEqual({ ok: false, error: "group_full", member_count: 4, max_group_size: 3 });
    expect(
      parseApproveJoinRequestResult({ ok: false, error: "group_full", member_count: 1, max_group_size: 0 })
    ).toEqual({ ok: false, error: "group_full", member_count: 1, max_group_size: 0 });
  });

  it("reads a request that was already decided, with its status", () => {
    expect(parseApproveJoinRequestResult({ ok: false, error: "join_request_not_pending", status: "rejected" })).toEqual(
      { ok: false, error: "join_request_not_pending", status: "rejected" }
    );
  });

  it("reads join_request_not_found, not_group_member, already_member, and already_in_assignment_group", () => {
    for (const error of [
      "join_request_not_found",
      "not_group_member",
      "already_member",
      "already_in_assignment_group"
    ] as const) {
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

  it("reports the actual member count when the group is over the limit or at 0 capacity", () => {
    expect(groupFullMessage("team-a", 4, 3)).toContain("Group team-a is already full (4 of 3 members)");
    expect(groupFullMessage("team-a", 0, 0)).toContain("Group team-a is already full (0 of 0 members)");
  });
});

describe("groupFullForApprovalMessage", () => {
  it("tells the approver the request cannot be approved, without the invitee's advice", () => {
    const message = groupFullForApprovalMessage("team-a", 4, 3);
    expect(message).toBe('Group "team-a" is already full (4 of 3 members). Cannot approve this join request.');
    expect(message).not.toContain("you cannot join");
    expect(groupFullForApprovalMessage("team-a", 1, 0)).toBe(
      'Group "team-a" is already full (1 of 0 members). Cannot approve this join request.'
    );
  });
});
