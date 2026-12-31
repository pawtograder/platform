/**
 * Structural guard for the preserved-repair rejection exits in index.ts.
 *
 * A file repair of a submission that is active or already has grading data
 * (preserveExistingGradingData) skips the rejection cleanup. Each such exit must still end its lease
 * through finishPreservedRepair, or a row that was pending before the run stays pending with no way
 * to finish (#1544 review M1). Driving handleRequest to every exit needs OIDC, GitHub and dozens of
 * database stubs, so this test reads the source instead: every `if (...!preserveExistingGradingData)`
 * block must be followed by an `else` that calls finishPreservedRepair(submission_id). A new exit
 * written the same way without the else fails here.
 *
 * Run from supabase/functions:  deno test --allow-read autograder-create-submission/preservedRepairExits.test.ts
 */
import { assert, assertEquals } from "jsr:@std/assert@^1";

const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));

/** Index of the brace that closes the block opened at `open` (source[open] === "{"). */
function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error(`unbalanced block at ${open}`);
}

const GUARD = /if \((?:submission_id !== undefined && )?!preserveExistingGradingData\) \{/g;

function guardedExits(): { line: number; elseBody: string | null }[] {
  const exits: { line: number; elseBody: string | null }[] = [];
  for (const match of source.matchAll(GUARD)) {
    const open = match.index! + match[0].length - 1;
    const close = closingBrace(source, open);
    const after = source.slice(close + 1);
    const line = source.slice(0, match.index).split("\n").length;
    const elseMatch = /^\s*else\s*\{/.exec(after);
    if (!elseMatch) {
      exits.push({ line, elseBody: null });
      continue;
    }
    const elseOpen = close + 1 + elseMatch[0].length - 1;
    exits.push({ line, elseBody: source.slice(elseOpen, closingBrace(source, elseOpen) + 1) });
  }
  return exits;
}

Deno.test("every preserved-repair rejection exit ends its lease through finishPreservedRepair", () => {
  const exits = guardedExits();
  assert(exits.length >= 6, `expected at least six rejection exits, found ${exits.length}`);
  for (const { line, elseBody } of exits) {
    assert(elseBody !== null, `index.ts:${line}: the preserve guard has no else branch`);
    assert(
      elseBody.includes("await finishPreservedRepair(submission_id);"),
      `index.ts:${line}: the else branch does not call finishPreservedRepair(submission_id)`
    );
  }
});

Deno.test("reloaded autograder config rejection finishes preserved repairs and preserves reused pending rows", () => {
  const check = source.indexOf("if (!reloadedConfigCheck.ok || !config) {");
  assert(check >= 0, "reloaded config rejection block not found");
  const open = source.indexOf("{", check);
  const block = source.slice(open, closingBrace(source, open) + 1);
  assert(
    block.includes("if (submission_id !== undefined && !preserveExistingGradingData)"),
    "reloaded config rejection must guard preserveExistingGradingData"
  );
  assert(
    block.includes("if (createdSubmissionIdThisRun === submission_id)"),
    "reloaded config rejection must only delete rows inserted this run, preserving reused pending submissions"
  );
  assert(
    block.includes("await cleanUpRejectedSubmission(submission_id);"),
    "reloaded config rejection must clean up newly inserted non-preserved submissions"
  );
  assert(
    block.includes("await finishPreservedRepair(submission_id);"),
    "reloaded config rejection must finish preserved repairs so they do not remain ingestion_pending"
  );
});

Deno.test("finishPreservedRepair completes the lease without activating the row", () => {
  const start = source.indexOf("const finishPreservedRepair = async");
  assert(start >= 0, "finishPreservedRepair not found");
  const body = source.slice(start, closingBrace(source, source.indexOf("{", source.indexOf("=>", start))) + 1);
  assert(body.includes('"complete_submission_ingestion_lease"'), "it no longer completes the lease");
  assert(body.includes("p_activate_if_latest: false"), "it must not activate a preserved row");
  assertEquals((source.match(/await finishPreservedRepair\(submission_id\);/g) ?? []).length, guardedExits().length);
});
