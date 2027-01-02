// Pure helpers for joining an assignment group, by invitation accept or by join request approval. Kept free of Deno
// and Supabase imports so the Deno handlers and the Jest suite can all load it. assignment-group-approve-request
// imports it from here as well.

/**
 * Whether a group with `memberCount` current members can admit one more member under `maxGroupSize`.
 * Matches the SQL RPCs and `manageGroupWidget.tsx`: `null` means unbounded, while any non-null value
 * (including `0`) is a hard cap, so `0` rejects all joins.
 */
export function groupHasRoomForAnotherMember(memberCount: number, maxGroupSize: number | null): boolean {
  return maxGroupSize === null || memberCount < maxGroupSize;
}

/**
 * The message a student sees when the group they try to join already has max_group_size members or more.
 * `memberCount` is the group's actual size, which can exceed the limit when an instructor added members
 * directly or lowered max_group_size after the group formed.
 */
export function groupFullMessage(groupName: string, memberCount: number, maxGroupSize: number): string {
  return `Group ${groupName} is already full (${memberCount} of ${maxGroupSize} members), so you cannot join it. Ask a group member to make room, or join or create a different group.`;
}

/**
 * The message an existing group member sees when they approve a join request for a group that already has
 * max_group_size members or more. `memberCount` can exceed the limit for the same reasons as in groupFullMessage.
 */
export function groupFullForApprovalMessage(groupName: string, memberCount: number, maxGroupSize: number): string {
  return `Group "${groupName}" is already full (${memberCount} of ${maxGroupSize} members). Cannot approve this join request.`;
}

/** What public.accept_assignment_group_invitation returned, narrowed from its jsonb result. */
export type AcceptInvitationOutcome =
  | { ok: true; member_id: number }
  | { ok: false; error: "group_full"; member_count: number; max_group_size: number }
  | { ok: false; error: "already_member" | "already_in_assignment_group" | "invitation_not_found" | "group_archived" };

/**
 * Narrows the jsonb that public.accept_assignment_group_invitation returns. The RPC enforces max_group_size
 * (a null limit means unbounded; a zero limit means full and rejects all joins) under the assignment and group
 * locks; this only reads its answer. Throws on a shape the function never returns, so a changed migration fails
 * loudly instead of letting a student in.
 */
export function parseAcceptInvitationResult(result: unknown): AcceptInvitationOutcome {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new Error(`Unexpected accept_assignment_group_invitation result: ${JSON.stringify(result)}`);
  }
  const r = result as Record<string, unknown>;
  if (r.ok === true && typeof r.member_id === "number") {
    return { ok: true, member_id: r.member_id };
  }
  if (r.ok === false) {
    if (r.error === "group_full" && typeof r.member_count === "number" && typeof r.max_group_size === "number") {
      return { ok: false, error: "group_full", member_count: r.member_count, max_group_size: r.max_group_size };
    }
    if (
      r.error === "already_member" ||
      r.error === "already_in_assignment_group" ||
      r.error === "invitation_not_found" ||
      r.error === "group_archived"
    ) {
      return { ok: false, error: r.error };
    }
  }
  throw new Error(`Unexpected accept_assignment_group_invitation result: ${JSON.stringify(result)}`);
}

/** What public.approve_assignment_group_join_request returned, narrowed from its jsonb result. */
export type ApproveJoinRequestOutcome =
  | { ok: true; member_id: number }
  | { ok: false; error: "group_full"; member_count: number; max_group_size: number }
  | { ok: false; error: "join_request_not_pending"; status: string }
  | {
      ok: false;
      error:
        | "join_request_not_found"
        | "not_group_member"
        | "already_member"
        | "already_in_assignment_group"
        | "group_archived";
    };

/**
 * Narrows the jsonb that public.approve_assignment_group_join_request returns. That RPC takes the same
 * assignment and group locks as accept_assignment_group_invitation, so approvals and invitation accepts share
 * one capacity check (null is unbounded; 0 is full). Throws on a shape the function never returns, so a
 * changed migration fails loudly instead of letting a student in.
 */
export function parseApproveJoinRequestResult(result: unknown): ApproveJoinRequestOutcome {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new Error(`Unexpected approve_assignment_group_join_request result: ${JSON.stringify(result)}`);
  }
  const r = result as Record<string, unknown>;
  if (r.ok === true && typeof r.member_id === "number") {
    return { ok: true, member_id: r.member_id };
  }
  if (r.ok === false) {
    if (r.error === "group_full" && typeof r.member_count === "number" && typeof r.max_group_size === "number") {
      return { ok: false, error: "group_full", member_count: r.member_count, max_group_size: r.max_group_size };
    }
    if (r.error === "join_request_not_pending" && typeof r.status === "string") {
      return { ok: false, error: "join_request_not_pending", status: r.status };
    }
    if (
      r.error === "join_request_not_found" ||
      r.error === "not_group_member" ||
      r.error === "already_member" ||
      r.error === "already_in_assignment_group" ||
      r.error === "group_archived"
    ) {
      return { ok: false, error: r.error };
    }
  }
  throw new Error(`Unexpected approve_assignment_group_join_request result: ${JSON.stringify(result)}`);
}
