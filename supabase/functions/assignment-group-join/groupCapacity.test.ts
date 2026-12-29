import { assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@^1";
import {
  groupFullForApprovalMessage,
  groupFullMessage,
  parseAcceptInvitationResult,
  parseApproveJoinRequestResult
} from "./groupCapacity.ts";

Deno.test("invitation accept: success result is read", () => {
  assertEquals(parseAcceptInvitationResult({ ok: true, member_id: 7 }), { ok: true, member_id: 7 });
});

Deno.test("invitation accept: group_full carries member_count and max_group_size", () => {
  assertEquals(parseAcceptInvitationResult({ ok: false, error: "group_full", member_count: 4, max_group_size: 3 }), {
    ok: false,
    error: "group_full",
    member_count: 4,
    max_group_size: 3
  });
});

Deno.test("invitation accept: unexpected result shape throws", () => {
  assertThrows(() => parseAcceptInvitationResult({ ok: false, error: "group_full" }));
  assertThrows(() => parseAcceptInvitationResult("ok"));
});

Deno.test("invitation accept: full message reports the actual member count", () => {
  assertStringIncludes(groupFullMessage("team-a", 4, 3), "(4 of 3 members)");
  assertStringIncludes(groupFullMessage("team-a", 3, 3), "(3 of 3 members)");
});

Deno.test("join request approval: full message addresses the approver", () => {
  assertEquals(
    groupFullForApprovalMessage("team-a", 4, 3),
    'Group "team-a" is already full (4 of 3 members). Cannot approve this join request.'
  );
});

Deno.test("join request approval: success and group_full results are read", () => {
  assertEquals(parseApproveJoinRequestResult({ ok: true, member_id: 9 }), { ok: true, member_id: 9 });
  assertEquals(parseApproveJoinRequestResult({ ok: false, error: "group_full", member_count: 3, max_group_size: 3 }), {
    ok: false,
    error: "group_full",
    member_count: 3,
    max_group_size: 3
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
