/**
 * @jest-environment node
 */

/**
 * #1010: a comment import that fails part way says what it already wrote.
 *
 * `submissions comments import` and `sync` write in chunks, each its own RPC call and transaction.
 * Without release_grades a later chunk can be refused (42501) when a review is released
 * mid-import, and the chunks before it stay written. The error used to carry only the RPC message,
 * so the operator couldn't tell how many comments went in before running the command again.
 */

import { commentImportFailure } from "@/supabase/functions/cli/utils/commentImportProgress";

const summary = { file_comments: { inserted: 240, skipped: 0, errors: 0 } };
const refused = "Changing a released grade needs the release_grades capability in the class.";

describe("commentImportFailure", () => {
  it("names the chunks written before a refused one and carries their summary", () => {
    const { message, details } = commentImportFailure({
      phase: "import",
      rpcMessage: refused,
      dryRun: false,
      completedChunks: 2,
      totalChunks: 5,
      summary,
      errors: [{ kind: "file_comment", reason: "file_not_found" }]
    });
    expect(message).toBe(
      `RPC error: ${refused} (2 of 5 import chunks were written before this one and stay written; nothing after it was written. See details.summary.)`
    );
    expect(details).toEqual({
      failed_phase: "import",
      dry_run: false,
      completed_import_chunks: 2,
      total_import_chunks: 5,
      summary,
      errors: [{ kind: "file_comment", reason: "file_not_found" }]
    });
  });

  it("keeps the plain message when the first chunk fails", () => {
    const { message, details } = commentImportFailure({
      phase: "import",
      rpcMessage: refused,
      dryRun: false,
      completedChunks: 0,
      totalChunks: 5,
      summary: {},
      errors: []
    });
    expect(message).toBe(`RPC error: ${refused}`);
    expect(details.completed_import_chunks).toBe(0);
  });

  it("says a failed sync left every import chunk written and deleted nothing", () => {
    const { message, details } = commentImportFailure({
      phase: "sync",
      rpcMessage: refused,
      dryRun: false,
      completedChunks: 3,
      totalChunks: 3,
      summary,
      errors: []
    });
    expect(message).toBe(
      `RPC sync error: ${refused} (all 3 import chunks were written and stay written; the sync deleted nothing. See details.summary.)`
    );
    expect(details.failed_phase).toBe("sync");
  });

  it("doesn't claim anything was written on a dry run", () => {
    const { message, details } = commentImportFailure({
      phase: "import",
      rpcMessage: refused,
      dryRun: true,
      completedChunks: 2,
      totalChunks: 5,
      summary,
      errors: []
    });
    expect(message).toBe(`RPC error: ${refused}`);
    expect(details.dry_run).toBe(true);
  });
});
