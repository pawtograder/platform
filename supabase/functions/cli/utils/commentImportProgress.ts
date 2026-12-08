/**
 * What a comment import or sync had already written when one of its RPC calls failed (#1010).
 *
 * The edge function writes an import in chunks, each its own RPC call and so its own transaction,
 * and a sync then makes one more call for the soft-delete. A failed call leaves every earlier call
 * committed. Without release_grades a later chunk can be refused (42501) because a review was
 * released mid-import, so the error says how many chunks were written and carries the summary of
 * those chunks, and the operator can reconcile before running the command again.
 */
export type CommentImportProgress<Summary> = {
  failed_phase: "import" | "sync";
  dry_run: boolean;
  /** Import chunks that finished before the failure; on a dry run nothing was written. */
  completed_import_chunks: number;
  total_import_chunks: number;
  /** Merged from the chunks that finished. */
  summary: Summary;
  errors: unknown[];
};

export function commentImportFailure<Summary>(args: {
  phase: "import" | "sync";
  rpcMessage: string;
  dryRun: boolean;
  completedChunks: number;
  totalChunks: number;
  summary: Summary;
  errors: unknown[];
}): { message: string; details: CommentImportProgress<Summary> } {
  const { phase, rpcMessage, dryRun, completedChunks, totalChunks } = args;
  let message = phase === "import" ? `RPC error: ${rpcMessage}` : `RPC sync error: ${rpcMessage}`;
  if (!dryRun && completedChunks > 0) {
    message +=
      phase === "import"
        ? ` (${completedChunks} of ${totalChunks} import chunks were written before this one and stay written; nothing after it was written. See details.summary.)`
        : ` (all ${totalChunks} import chunks were written and stay written; the sync deleted nothing. See details.summary.)`;
  }
  return {
    message,
    details: {
      failed_phase: phase,
      dry_run: dryRun,
      completed_import_chunks: completedChunks,
      total_import_chunks: totalChunks,
      summary: args.summary,
      errors: args.errors
    }
  };
}
