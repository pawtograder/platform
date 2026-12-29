/**
 * What a pgmq_public.archive call did. The RPC returns true when it moved the message to the
 * archive and false when the message was no longer in the queue (another worker archived or
 * deleted it), so only true counts as archived by this call. Pure, so tests/unit can cover it.
 */
export type ArchiveOutcome = "archived" | "absent" | "failed";

export function classifyArchiveResult(result: { data: unknown; error: unknown }): ArchiveOutcome {
  if (result.error) return "failed";
  return result.data === true ? "archived" : "absent";
}
