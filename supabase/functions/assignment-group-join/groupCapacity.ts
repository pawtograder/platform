// Pure helpers for accepting an assignment group invitation. Kept free of Deno and Supabase imports so both the Deno
// handler and the Jest suite can load it.

/**
 * The message a student sees when the group they try to join already has max_group_size members or more.
 * `memberCount` is the group's actual size, which can exceed the limit when an instructor added members
 * directly or lowered max_group_size after the group formed.
 */
export function groupFullMessage(groupName: string, memberCount: number, maxGroupSize: number): string {
  return `Group ${groupName} is already full (${memberCount} of ${maxGroupSize} members), so you cannot join it. Ask a group member to make room, or join or create a different group.`;
}

/** What public.accept_assignment_group_invitation returned, narrowed from its jsonb result. */
export type AcceptInvitationOutcome =
  | { ok: true; member_id: number }
  | { ok: false; error: "group_full"; member_count: number; max_group_size: number }
  | { ok: false; error: "already_member" | "invitation_not_found" };

/**
 * Narrows the jsonb that public.accept_assignment_group_invitation returns. The RPC enforces max_group_size
 * (a null or zero limit means unbounded) under a row lock on the group; this only reads its answer. Throws on
 * a shape the function never returns, so a changed migration fails loudly instead of letting a student in.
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
    if (r.error === "already_member" || r.error === "invitation_not_found") {
      return { ok: false, error: r.error };
    }
  }
  throw new Error(`Unexpected accept_assignment_group_invitation result: ${JSON.stringify(result)}`);
}
