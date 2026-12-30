import { assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@^1";
import {
  groupFullForApprovalMessage,
  groupFullMessage,
  groupHasRoomForAnotherMember,
  parseAcceptInvitationResult,
  parseApproveJoinRequestResult
} from "./groupCapacity.ts";

Deno.test("groupHasRoomForAnotherMember: null is unlimited and 0 is full", () => {
  assertEquals(groupHasRoomForAnotherMember(0, null), true);
  assertEquals(groupHasRoomForAnotherMember(100, null), true);
  assertEquals(groupHasRoomForAnotherMember(0, 0), false);
  assertEquals(groupHasRoomForAnotherMember(1, 0), false);
  assertEquals(groupHasRoomForAnotherMember(1, 2), true);
  assertEquals(groupHasRoomForAnotherMember(2, 2), false);
  assertEquals(groupHasRoomForAnotherMember(3, 2), false);
});

Deno.test("invitation accept: success result is read", () => {
  assertEquals(parseAcceptInvitationResult({ ok: true, member_id: 7 }), { ok: true, member_id: 7 });
});

Deno.test("invitation accept: group_full carries member_count and max_group_size (including 0)", () => {
  assertEquals(parseAcceptInvitationResult({ ok: false, error: "group_full", member_count: 4, max_group_size: 3 }), {
    ok: false,
    error: "group_full",
    member_count: 4,
    max_group_size: 3
  });
  assertEquals(parseAcceptInvitationResult({ ok: false, error: "group_full", member_count: 0, max_group_size: 0 }), {
    ok: false,
    error: "group_full",
    member_count: 0,
    max_group_size: 0
  });
});

Deno.test("invitation accept: already_in_assignment_group is read", () => {
  assertEquals(parseAcceptInvitationResult({ ok: false, error: "already_in_assignment_group" }), {
    ok: false,
    error: "already_in_assignment_group"
  });
});

Deno.test("invitation accept and join request approval: group_archived is read", () => {
  const archived = { ok: false, error: "group_archived" } as const;
  assertEquals(parseAcceptInvitationResult(archived), archived);
  assertEquals(parseApproveJoinRequestResult(archived), archived);
});

Deno.test("invitation accept: unexpected result shape throws", () => {
  assertThrows(() => parseAcceptInvitationResult({ ok: false, error: "group_full" }));
  assertThrows(() => parseAcceptInvitationResult("ok"));
});

Deno.test("invitation accept: full message reports the actual member count", () => {
  assertStringIncludes(groupFullMessage("team-a", 4, 3), "(4 of 3 members)");
  assertStringIncludes(groupFullMessage("team-a", 3, 3), "(3 of 3 members)");
  assertStringIncludes(groupFullMessage("team-a", 0, 0), "(0 of 0 members)");
});

Deno.test("join request approval: full message addresses the approver", () => {
  assertEquals(
    groupFullForApprovalMessage("team-a", 4, 3),
    'Group "team-a" is already full (4 of 3 members). Cannot approve this join request.'
  );
  assertEquals(
    groupFullForApprovalMessage("team-a", 1, 0),
    'Group "team-a" is already full (1 of 0 members). Cannot approve this join request.'
  );
});

Deno.test("join request approval: success and group_full results are read (including max_group_size 0)", () => {
  assertEquals(parseApproveJoinRequestResult({ ok: true, member_id: 9 }), { ok: true, member_id: 9 });
  assertEquals(parseApproveJoinRequestResult({ ok: false, error: "group_full", member_count: 3, max_group_size: 3 }), {
    ok: false,
    error: "group_full",
    member_count: 3,
    max_group_size: 3
  });
  assertEquals(parseApproveJoinRequestResult({ ok: false, error: "group_full", member_count: 1, max_group_size: 0 }), {
    ok: false,
    error: "group_full",
    member_count: 1,
    max_group_size: 0
  });
});

Deno.test("join request approval: already_in_assignment_group is read", () => {
  assertEquals(parseApproveJoinRequestResult({ ok: false, error: "already_in_assignment_group" }), {
    ok: false,
    error: "already_in_assignment_group"
  });
});

Deno.test("join request approval: not_pending carries the status it already has", () => {
  assertEquals(parseApproveJoinRequestResult({ ok: false, error: "join_request_not_pending", status: "withdrawn" }), {
    ok: false,
    error: "join_request_not_pending",
    status: "withdrawn"
  });
});

Deno.test("join request approval: unexpected result shape throws", () => {
  assertThrows(() => parseApproveJoinRequestResult({ ok: false, error: "join_request_not_pending" }));
  assertThrows(() => parseApproveJoinRequestResult({ ok: false, error: "invitation_not_found" }));
  assertThrows(() => parseApproveJoinRequestResult(null));
});
