/**
 * #1288: a push to an assignment whose autograder is not set up must not leave a submission row,
 * and a terminal failure after the insert must delete the row this run inserted. A retryable
 * failure keeps the row (inactive, leased) so a retry of the same run attempt reuses it and keeps
 * its ordinal, created_at and workflow_run_error linkage (#1544).
 *
 * The decision logic is tested directly (submissionGuards.ts). Driving handleRequest to each exit
 * needs OIDC, GitHub and dozens of database stubs (see preservedRepairExits.test.ts), so the
 * wiring in index.ts is checked structurally: the guard runs before the insert RPC, and the catch
 * deletes the unfinished row before recording the workflow_run_error.
 *
 * Run from supabase/functions:  deno test --allow-read autograder-create-submission/submissionGuards.test.ts
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@^1";
import {
  autograderSetupProblem,
  expectedSubmissionPatterns,
  isRetryableSubmissionError,
  shouldDeleteUnfinishedSubmission
} from "./submissionGuards.ts";

const CONFIG = { submissionFiles: { files: ["src/**/*.java"], testFiles: [] } };
const READY = { grader_repo: "org/hw1-solution", grader_commit_sha: "abc123", config: CONFIG };

Deno.test("autograderSetupProblem: a configured autograder passes", () => {
  assertEquals(autograderSetupProblem(READY, { requireGraderRepo: true }), null);
  assertEquals(
    autograderSetupProblem(
      { ...READY, config: { submissionFiles: { files: [], testFiles: ["test/**"] } } },
      { requireGraderRepo: true }
    ),
    null
  );
});

Deno.test("autograderSetupProblem: no autograder row", () => {
  assertEquals(autograderSetupProblem(null, { requireGraderRepo: true }), "Grader config not found");
  assertEquals(autograderSetupProblem(undefined, { requireGraderRepo: false }), "Grader config not found");
});

Deno.test("autograderSetupProblem: missing pawtograder config (the hw-cyb4 state: grader_repo and config null)", () => {
  const problem = autograderSetupProblem({ grader_repo: null, config: null }, { requireGraderRepo: true });
  assert(problem);
  assertStringIncludes(problem, "no pawtograder config found for grader repo null");
});

Deno.test("autograderSetupProblem: config without submissionFiles, or with only empty lists", () => {
  for (const config of [
    { gradedParts: [] },
    { submissionFiles: null },
    { submissionFiles: {} },
    { submissionFiles: { files: [], testFiles: [] } },
    { submissionFiles: { files: [""], testFiles: null } },
    "not an object"
  ]) {
    const problem = autograderSetupProblem({ ...READY, config }, { requireGraderRepo: true });
    assert(problem, `expected a problem for ${JSON.stringify(config)}`);
    assertStringIncludes(problem, "no submission files set");
    assertStringIncludes(problem, "org/hw1-solution at SHA abc123");
  }
});

Deno.test("autograderSetupProblem: grader repository required except for E2E runs", () => {
  const noRepo = { ...READY, grader_repo: null };
  const problem = autograderSetupProblem(noRepo, { requireGraderRepo: true });
  assert(problem);
  assertStringIncludes(problem, "no grader repo configured");
  assertEquals(autograderSetupProblem(noRepo, { requireGraderRepo: false }), null);
});

Deno.test("expectedSubmissionPatterns keeps files then testFiles and drops non-strings", () => {
  assertEquals(expectedSubmissionPatterns({ submissionFiles: { files: ["a", 3, "b"], testFiles: ["t", null] } }), [
    "a",
    "b",
    "t"
  ]);
  assertEquals(expectedSubmissionPatterns(null), []);
});

const base = {
  createdSubmissionId: 42,
  submissionId: 42,
  leaseClaimed: true,
  leaseSubmissionId: 42,
  errorStatus: 400 as number | undefined
};

Deno.test("isRetryableSubmissionError: transient errors are retryable, deterministic 4xx are not", () => {
  // Unexpected errors (clone failure, storage timeout, a thrown Error) and 5xx.
  for (const status of [undefined, 500, 502, 503, 504]) {
    assertEquals(isRetryableSubmissionError(status), true, `status ${status}`);
  }
  // Timeouts, conflicts with a concurrent attempt, rate limits.
  for (const status of [408, 409, 425, 429]) {
    assertEquals(isRetryableSubmissionError(status), true, `status ${status}`);
  }
  // Invalid config, empty submission, disallowed files, forbidden, not found.
  for (const status of [400, 403, 404, 422]) {
    assertEquals(isRetryableSubmissionError(status), false, `status ${status}`);
  }
});

Deno.test("shouldDeleteUnfinishedSubmission: a terminal failure after this run's insert deletes the row", () => {
  assertEquals(shouldDeleteUnfinishedSubmission(base), true);
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, errorStatus: 403 }), true);
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, errorStatus: 404 }), true);
});

Deno.test("shouldDeleteUnfinishedSubmission: a retryable failure keeps the row for the retry to reuse", () => {
  // Keeping the row keeps its ordinal, its created_at (the deadline fallback without a check run)
  // and the submission_id on the workflow_run_error that the retry's success clears.
  for (const errorStatus of [undefined, 500, 502, 503, 409, 429]) {
    assertEquals(shouldDeleteUnfinishedSubmission({ ...base, errorStatus }), false, `status ${errorStatus}`);
  }
});

Deno.test("shouldDeleteUnfinishedSubmission: rows this run did not insert are kept", () => {
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, createdSubmissionId: undefined }), false);
});

Deno.test("shouldDeleteUnfinishedSubmission: completed, recorded or lost-lease rows are kept", () => {
  // Completion and the missing-required-files rejection end the lease.
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, leaseClaimed: false }), false);
  // The lease is on another row.
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, leaseSubmissionId: 7 }), false);
  // The catch could not confirm ownership (or a rejection path already deleted the row).
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, submissionId: undefined }), false);
});

// ---- Wiring in index.ts -------------------------------------------------------------------------

const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));

Deno.test("index.ts checks the autograder setup before inserting the submission", () => {
  const guard = source.indexOf("const setupProblem = autograderSetupProblem(");
  const insert = source.indexOf('"create_submission_with_ingestion_lease"');
  assert(guard >= 0, "the pre-insert autograderSetupProblem guard is missing");
  assert(insert >= 0, "create_submission_with_ingestion_lease call not found");
  assert(guard < insert, "the guard must run before create_submission_with_ingestion_lease");
  const between = source.slice(guard, insert);
  assertStringIncludes(between, "throw new UserVisibleError(setupProblem, 400)");
});

Deno.test("index.ts records which submission this run inserted", () => {
  assert(
    /submission_id = createdSubmissionId;\s*createdSubmissionIdThisRun = createdSubmissionId;/.test(source),
    "createdSubmissionIdThisRun must be set where the inserted id is adopted"
  );
});

Deno.test("index.ts deletes the unfinished row in the catch before recording the workflow error", () => {
  const cleanup = source.indexOf("await cleanUpRejectedSubmission(createdSubmissionIdThisRun);");
  assert(cleanup >= 0, "the catch no longer deletes the unfinished submission");
  const decision = source.lastIndexOf("shouldDeleteUnfinishedSubmission({", cleanup);
  assert(decision >= 0 && decision < cleanup, "the delete must be gated by shouldDeleteUnfinishedSubmission");
  // After the ownership re-check, before the workflow_run_error insert and the lease release.
  const ownership = source.lastIndexOf('"renew_submission_ingestion_lease"', cleanup);
  const record = source.indexOf("if (!skipWorkflowRunError) {", cleanup);
  const release = source.indexOf('"release_submission_ingestion_lease"', cleanup);
  assert(ownership >= 0 && ownership < decision, "the delete must follow the lease-ownership re-check");
  assert(record > cleanup, "the delete must precede recording workflow_run_error");
  assert(release > record, "the lease release must come after both");
});
