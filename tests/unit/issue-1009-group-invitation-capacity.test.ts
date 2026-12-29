import {
  groupFullMessage,
  groupHasRoomForAnotherMember
} from "@/supabase/functions/assignment-group-join/groupCapacity";

// Issue #1009: accepting an invitation must respect assignments.max_group_size, the same way join-request
// approval does.
describe("groupHasRoomForAnotherMember (invitation accept pre-check)", () => {
  it("allows accepting when the group is under max_group_size", () => {
    expect(groupHasRoomForAnotherMember(3, 0)).toBe(true);
    expect(groupHasRoomForAnotherMember(3, 2)).toBe(true);
  });

  it("refuses accepting when the group is at max_group_size", () => {
    expect(groupHasRoomForAnotherMember(3, 3)).toBe(false);
  });

  it("refuses accepting when the group is already over max_group_size", () => {
    expect(groupHasRoomForAnotherMember(3, 4)).toBe(false);
  });

  it("treats a missing max_group_size as no upper bound", () => {
    expect(groupHasRoomForAnotherMember(null, 50)).toBe(true);
    expect(groupHasRoomForAnotherMember(undefined, 50)).toBe(true);
    expect(groupHasRoomForAnotherMember(0, 50)).toBe(true);
  });
});

describe("groupFullMessage", () => {
  it("names the group and its limit", () => {
    expect(groupFullMessage("team-a", 3)).toContain("Group team-a is already full (3 of 3 members)");
  });
});
