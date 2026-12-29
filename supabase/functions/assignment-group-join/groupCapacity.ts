// Pure capacity rules for joining an assignment group. Kept free of Deno and Supabase imports so both the Deno
// handler and the Jest suite can load it.

/** The message a student sees when the group they try to join already has max_group_size members. */
export function groupFullMessage(groupName: string, maxGroupSize: number): string {
  return `Group ${groupName} is already full (${maxGroupSize} of ${maxGroupSize} members), so you cannot join it. Ask a group member to make room, or join or create a different group.`;
}

/**
 * Whether a group with `currentMemberCount` members can take one more.
 *
 * A null or zero max_group_size means the assignment sets no upper bound, which is how the student group
 * picker in manageGroupWidget treats it too.
 */
export function groupHasRoomForAnotherMember(maxGroupSize: number | null | undefined, currentMemberCount: number) {
  if (!maxGroupSize) {
    return true;
  }
  return currentMemberCount < maxGroupSize;
}
