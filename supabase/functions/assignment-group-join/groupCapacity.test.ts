import { assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@^1";
import { groupFullMessage, parseAcceptInvitationResult } from "./groupCapacity.ts";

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
