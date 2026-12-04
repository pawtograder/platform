/**
 * #1158: how exam-async-worker uses its claim.
 *
 * The claim-checked SQL functions are tested against Postgres (tests/e2e/exam-worker-claim-db.spec.ts)
 * and the lease against a fake client (supabase/functions/_shared/examWorkerLease.test.ts). What
 * neither sees is the worker wiring: only process_page and match are leased; every write a leased
 * handler makes goes through a claim-aware helper (and the unchecked call only when the claim is
 * not checked); a refused write stops the handler without disposing of the message; a handler that
 * throws gives the message back after the read's window; OCR keeps its first result.
 *
 * Source-level, like issue-1293-retry-sentry-noise.test.ts: the worker is a Deno module and Jest
 * cannot import it. Each assertion is scoped to one function, so unrelated code can change freely.
 */
import { readFileSync } from "fs";
import { join } from "path";

const source = readFileSync(
  join(__dirname, "..", "..", "supabase", "functions", "exam-async-worker", "index.ts"),
  "utf8"
);

/** The body of a top-level function, from its signature to the next top-level declaration. */
function body(signature: string): string {
  const start = source.indexOf(signature);
  expect(start).toBeGreaterThan(-1);
  const next = source.slice(start + signature.length).search(/\n(async function |function |const |class |type )/);
  return next === -1 ? source.slice(start) : source.slice(start, start + signature.length + next);
}

describe("exam-async-worker claim wiring (#1158)", () => {
  test("only process_page and match are leased", () => {
    expect(source).toMatch(/const LEASED_METHODS: ReadonlySet<string> = new Set\(\["process_page", "match"\]\);/);
    expect(body("async function runBatch(")).toMatch(
      /if \(LEASED_METHODS\.has\(env\.method\)\) lease = await holdLease\(/
    );
    expect(body("async function runBatch(")).toMatch(/checked: lease\?\.mode === "leased"/);
  });

  test("a handler that throws gives its message back after the read's window", () => {
    expect(body("async function runBatch(")).toMatch(/await lease\?\.release\(READ_VISIBILITY_SECONDS\);/);
    expect(body("async function runBatch(")).toMatch(/n: 1\b/);
  });

  test("match writes only through the claim-aware calls", () => {
    const match = body("async function doMatch(");
    // Batch status: setMatchStatus only.
    expect(match).not.toMatch(/\.from\("exam_scan_batches"\)\s*\.update/);
    expect((match.match(/setMatchStatus\(admin, claim,/g) ?? []).length).toBe(3);
    // Link: the checked function when the claim is checked; the unchecked one only otherwise.
    expect(match).toMatch(/claim\.checked\s*\?\s*await admin\.rpc\("exam_worker_link_scan_groups"/);
    expect(match).toMatch(/:\s*await admin\.rpc\("exam_link_scan_groups"/);
    expect(match).toMatch(/linkErr\.code === "EX410"\) throw new NotOwnerError/);
    // Suggestion: the checked function, or the unchecked update in the else branch.
    expect(match).toMatch(
      /if \(claim\.checked\) \{[\s\S]*exam_worker_set_match_suggestion[\s\S]*\} else \{[\s\S]*\.from\("exam_scanned_submissions"\)/
    );
    expect(match).toMatch(/written === "not_owner"\) throw new NotOwnerError/);
    // The OCR wait replaces the message through the claim, and the dispatcher then does not ack it.
    expect(match).toMatch(
      /await replace\(admin, claim, \{ \.\.\.env, ocr_waits: waits \+ 1 \}, OCR_WAIT_SECONDS\);\s*return "replaced";/
    );
  });

  test("dispositions go through the claim-aware helpers", () => {
    const dispatch = body("async function processMessage(");
    // The one unchecked archive: inside the handler's try, as before #1158.
    expect(dispatch.match(/\barchive\(admin/g)).toHaveLength(1);
    expect(dispatch).toMatch(/if \(!claim\.checked\) await archive\(admin, msg\.msg_id\);/);
    expect(dispatch).not.toMatch(/\bsendEnvelope\(/);
    expect(dispatch).not.toMatch(/\bsetBatchError\(/);
    expect(dispatch).not.toMatch(/\bdeadLetter\(/);
    expect(dispatch).toMatch(/=== "replaced"\) return;/);
    expect(dispatch).toMatch(/if \(claim\.checked\) await ack\(admin, claim\);/);
  });

  test("a failed ack reaches runBatch (window restored), not the retry path; not_owner is a normal stop", () => {
    const ack = body("async function ack(");
    expect(ack).toMatch(/if \(error\) throw new Error\(`ack of msg/);
    expect(ack).toMatch(/if \(data === "not_owner"\) log\(/);
    const dispatch = body("async function processMessage(");
    const tryStart = dispatch.indexOf("\n  try {\n");
    const catchStart = dispatch.indexOf("\n  } catch (error) {\n");
    const ackAt = dispatch.indexOf("if (claim.checked) await ack(admin, claim);");
    expect(tryStart).toBeGreaterThan(-1);
    expect(catchStart).toBeGreaterThan(tryStart);
    // Not inside the try, where a throw would be retried as a handler failure; after the catch.
    expect(dispatch.slice(tryStart, catchStart)).not.toMatch(/\back\(/);
    expect(ackAt).toBeGreaterThan(catchStart);
    // An unchecked claim keeps staging's flow: archived inside the try, so a throw there is handled
    // as it was before #1158.
    expect(dispatch.slice(tryStart, catchStart)).toMatch(/if \(!claim\.checked\) await archive\(admin, msg\.msg_id\);/);
    // Every disposition in the catch ends its branch, so only a handler that succeeded is acked.
    const handlerCatch = dispatch.slice(catchStart, ackAt);
    const dispositions = handlerCatch.match(/await (retry|giveUp)\(admin, claim, env, [^;]*\);(\s*return;)?/g) ?? [];
    expect(dispositions.length).toBeGreaterThanOrEqual(5);
    for (const d of dispositions) expect(d).toMatch(/return;$/);
    // And runBatch restores the read's window when processMessage throws.
    expect(body("async function runBatch(")).toMatch(
      /await processMessage\(admin, msg, scope\.clone\(\), claim\);\s*\} catch \(error\) \{[\s\S]*?await lease\?\.release\(READ_VISIBILITY_SECONDS\);[\s\S]*?throw error;/
    );
  });

  test("a refused write stops the handler before any retry or give-up", () => {
    const dispatch = body("async function processMessage(");
    const notOwner = dispatch.indexOf("    if (error instanceof NotOwnerError) {");
    expect(notOwner).toBeGreaterThan(-1);
    expect(notOwner).toBeLessThan(dispatch.indexOf("error instanceof ScanPathRejectedError"));
    expect(dispatch.slice(notOwner, dispatch.indexOf("error instanceof ScanPathRejectedError"))).toMatch(/return;/);
  });

  test("the unchecked calls are used only when the claim is not checked", () => {
    expect(body("async function ack(")).not.toMatch(/archive\(/);
    expect(body("async function replace(")).toMatch(/if \(!claim\.checked\) \{\s*await sendEnvelope/);
    expect(body("async function giveUp(")).toMatch(
      /if \(!claim\.checked\) \{\s*if \(env\.batch_id\) await setBatchError/
    );
    expect(body("async function setMatchStatus(")).toMatch(/if \(!claim\.checked\) \{/);
  });

  test("OCR keeps the first result stored for a page", () => {
    const page = body("async function processPage(");
    expect(page).toMatch(/\.eq\("batch_id", batchId\)\s*\.is\("ocr_data", null\);/);
    expect(page).toMatch(/downloadImage\(admin, "exam-scans", page\.image_path, LEASED_DOWNLOAD_TIMEOUT_MS\)/);
  });
});
