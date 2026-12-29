import { assertEquals } from "jsr:@std/assert@^1";
import { groupHasRoomForAnotherMember } from "./groupCapacity.ts";

Deno.test("invitation accept: group under max_group_size has room", () => {
  assertEquals(groupHasRoomForAnotherMember(3, 2), true);
});

Deno.test("invitation accept: group at max_group_size is full", () => {
  assertEquals(groupHasRoomForAnotherMember(3, 3), false);
});

Deno.test("invitation accept: null max_group_size is unbounded", () => {
  assertEquals(groupHasRoomForAnotherMember(null, 10), true);
});
