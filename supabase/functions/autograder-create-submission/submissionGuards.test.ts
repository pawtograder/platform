/**
 * #1288: a push to an assignment whose autograder is not set up must not leave a submission row,
 * a reloaded config whose grader_repo or submissionFiles became invalid must reject before
 * submission activation, malformed submissionFiles entries must be handled identically by
 * validation and ingestion, and a terminal failure after the insert must delete the row this run
 * inserted while a retryable failure keeps the row (inactive, leased) for a retry to reuse (#1544).
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-read autograder-create-submission/submissionGuards.test.ts
 */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@^1";
import micromatch from "npm:micromatch";
import {
  autograderSetupProblem,
  expectedSubmissionPatterns,
  guardAutograderSetupBeforeInsert,
  isRetryableSubmissionError,
  runFailureCleanupAndRecordError,
  shouldDeleteUnfinishedSubmission,
  validateReloadedAutograderConfig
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
  assertEquals(expectedSubmissionPatterns({ submissionFiles: { files: {}, testFiles: ["tests/**"] } }), ["tests/**"]);
  assertEquals(expectedSubmissionPatterns(null), []);
});

// ---- Reloaded config validation & malformed pattern ingestion -----------------------------------

Deno.test("validateReloadedAutograderConfig: malformed files object alongside valid testFiles ingests cleanly", () => {
  const malformedRow = {
    ...READY,
    config: { submissionFiles: { files: {}, testFiles: ["tests/**", 42, "", null] } }
  };
  // Preflight accepts it because testFiles has a valid pattern.
  assertEquals(autograderSetupProblem(malformedRow, { requireGraderRepo: true }), null);

  // Reloaded validation must agree and return only the sanitized string patterns so ingestion
  // never throws when matching zip entries or checking non-glob required files.
  const result = validateReloadedAutograderConfig(malformedRow, { isRegressionRerun: false, isE2ERun: false });
  assertEquals(result, { ok: true, expectedFiles: ["tests/**"] });
  assert(result.ok);
  const repoFiles = ["tests/FooTest.java", "README.md"];
  const matched = repoFiles.filter((rel) => result.expectedFiles.some((pattern) => micromatch.isMatch(rel, pattern)));
  assertEquals(matched, ["tests/FooTest.java"]);
});

Deno.test("validateReloadedAutograderConfig: rejects missing grader_repo before submission activation", () => {
  const noRepo = { ...READY, grader_repo: null };
  const nonE2E = validateReloadedAutograderConfig(noRepo, { isRegressionRerun: false, isE2ERun: false });
  assertEquals(nonE2E.ok, false);
  if (!nonE2E.ok) {
    assertStringIncludes(nonE2E.problem, "no grader repo configured");
  }

  // E2E runs return before grader download and do not require grader_repo.
  const e2e = validateReloadedAutograderConfig(noRepo, { isRegressionRerun: false, isE2ERun: true });
  assertEquals(e2e, { ok: true, expectedFiles: ["src/**/*.java"] });

  // Regression reruns require grader_repo even though they skip submissionFiles ingestion.
  const regNoRepo = validateReloadedAutograderConfig(
    { grader_repo: null, config: null },
    { isRegressionRerun: true, isE2ERun: false }
  );
  assertEquals(regNoRepo.ok, false);
  if (!regNoRepo.ok) {
    assertStringIncludes(regNoRepo.problem, "no grader repo configured");
  }

  const regWithRepo = validateReloadedAutograderConfig(
    { grader_repo: "org/hw1-solution", config: null },
    { isRegressionRerun: true, isE2ERun: false }
  );
  assertEquals(regWithRepo, { ok: true, expectedFiles: [] });
});

Deno.test("validateReloadedAutograderConfig: rejects missing autograder row or empty submissionFiles", () => {
  assertEquals(validateReloadedAutograderConfig(null, { isRegressionRerun: false, isE2ERun: false }), {
    ok: false,
    problem: "Grader config not found"
  });
  const emptyPatterns = validateReloadedAutograderConfig(
    { ...READY, config: { submissionFiles: { files: {}, testFiles: [] } } },
    { isRegressionRerun: false, isE2ERun: false }
  );
  assertEquals(emptyPatterns.ok, false);
  if (!emptyPatterns.ok) {
    assertStringIncludes(emptyPatterns.problem, "no submission files set");
  }
});

// ---- Pre-insert guard + staff-trigger consumption -----------------------------------------------

Deno.test(
  "guardAutograderSetupBeforeInsert: rejects unconfigured autograder and consumes eligible staff trigger",
  async () => {
    const events: string[] = [];
    const result = await guardAutograderSetupBeforeInsert({
      row: { grader_repo: null, config: null },
      isE2ERun: false,
      e2eMockGithub: false,
      isRegressionRerun: false,
      isStagedSubmission: false,
      checkRunId: 77,
      staffTriggeredBy: "prof-1",
      refreshRow: async () => {
        events.push("refresh");
        return { row: { grader_repo: null, grader_commit_sha: "fresh-sha", config: null }, error: null };
      },
      onRejected: () => events.push("rejected"),
      consumeTrigger: async (id, by) => {
        events.push(`consume:${id}:${by}`);
      }
    });
    assertEquals(result.ok, false);
    if (!result.ok) {
      assertEquals(result.status, 400);
      assertStringIncludes(result.message, "no pawtograder config found");
      assertStringIncludes(result.message, "fresh-sha");
    }
    assertEquals(events, ["refresh", "rejected", "consume:77:prof-1"]);
  }
);

Deno.test(
  "guardAutograderSetupBeforeInsert: stale invalid snapshot succeeds when refresh sees a valid config",
  async () => {
    const events: string[] = [];
    const result = await guardAutograderSetupBeforeInsert({
      row: { grader_repo: null, config: null },
      isE2ERun: false,
      e2eMockGithub: false,
      isRegressionRerun: false,
      isStagedSubmission: false,
      checkRunId: 77,
      staffTriggeredBy: "prof-1",
      refreshRow: async () => {
        events.push("refresh");
        return { row: READY, error: null };
      },
      onRejected: () => events.push("rejected"),
      consumeTrigger: async (id, by) => {
        events.push(`consume:${id}:${by}`);
      }
    });
    assertEquals(result, { ok: true });
    assertEquals(events, ["refresh"]);
  }
);

Deno.test(
  "guardAutograderSetupBeforeInsert: DB error during refresh surfaces retryable 500 without consuming trigger",
  async () => {
    const events: string[] = [];
    const result = await guardAutograderSetupBeforeInsert({
      row: { grader_repo: null, config: null },
      isE2ERun: false,
      e2eMockGithub: false,
      isRegressionRerun: false,
      isStagedSubmission: false,
      checkRunId: 77,
      staffTriggeredBy: "prof-1",
      refreshRow: async () => {
        events.push("refresh");
        return { row: null, error: { message: "connection reset" } };
      },
      onRejected: () => events.push("rejected"),
      consumeTrigger: async (id, by) => {
        events.push(`consume:${id}:${by}`);
      }
    });
    assertEquals(result, { ok: false, status: 500, message: "Failed to load grader config: connection reset" });
    assertEquals(events, ["refresh"]);
  }
);

Deno.test(
  "guardAutograderSetupBeforeInsert: does not consume trigger for staged preview, E2E, or valid config",
  async () => {
    const consumed: string[] = [];
    let refreshes = 0;
    const consumeTrigger = async (id: number, by: string) => {
      consumed.push(`${id}:${by}`);
    };

    // Staged preview must not consume a staff trigger belonging to a normal run.
    const stagedProblem = await guardAutograderSetupBeforeInsert({
      row: { grader_repo: null, config: null },
      isE2ERun: false,
      e2eMockGithub: false,
      isRegressionRerun: false,
      isStagedSubmission: true,
      checkRunId: 77,
      staffTriggeredBy: "prof-1",
      consumeTrigger
    });
    assertEquals(stagedProblem.ok, false);
    assertEquals(consumed, []);

    // E2E_MOCK_GITHUB fast path bypasses setup check completely.
    const mockResult = await guardAutograderSetupBeforeInsert({
      row: null,
      isE2ERun: true,
      e2eMockGithub: true,
      isRegressionRerun: false,
      isStagedSubmission: false,
      checkRunId: 77,
      staffTriggeredBy: "prof-1",
      refreshRow: async () => {
        refreshes++;
        return { row: null, error: null };
      },
      consumeTrigger
    });
    assertEquals(mockResult, { ok: true });
    assertEquals(consumed, []);
    assertEquals(refreshes, 0);

    // Valid autograder passes without refreshing or consuming the trigger early.
    const okResult = await guardAutograderSetupBeforeInsert({
      row: READY,
      isE2ERun: false,
      e2eMockGithub: false,
      isRegressionRerun: false,
      isStagedSubmission: false,
      checkRunId: 77,
      staffTriggeredBy: "prof-1",
      refreshRow: async () => {
        refreshes++;
        return { row: READY, error: null };
      },
      consumeTrigger
    });
    assertEquals(okResult, { ok: true });
    assertEquals(consumed, []);
    assertEquals(refreshes, 0);
  }
);

// ---- Decision predicates & catch-block behavioral execution -------------------------------------

const base = {
  createdSubmissionId: 42,
  submissionId: 42,
  leaseClaimed: true,
  leaseSubmissionId: 42,
  errorStatus: 400 as number | undefined
};

Deno.test("isRetryableSubmissionError: transient errors are retryable, deterministic 4xx are not", () => {
  for (const status of [undefined, 500, 502, 503, 504]) {
    assertEquals(isRetryableSubmissionError(status), true, `status ${status}`);
  }
  for (const status of [408, 409, 425, 429]) {
    assertEquals(isRetryableSubmissionError(status), true, `status ${status}`);
  }
  for (const status of [400, 403, 404, 422]) {
    assertEquals(isRetryableSubmissionError(status), false, `status ${status}`);
  }
});

Deno.test("shouldDeleteUnfinishedSubmission: deletes only terminal errors on leased rows inserted this run", () => {
  assertEquals(shouldDeleteUnfinishedSubmission(base), true);
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, errorStatus: 403 }), true);
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, errorStatus: 404 }), true);

  for (const errorStatus of [undefined, 500, 502, 503, 409, 429]) {
    assertEquals(shouldDeleteUnfinishedSubmission({ ...base, errorStatus }), false, `status ${errorStatus}`);
  }
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, createdSubmissionId: undefined }), false);
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, leaseClaimed: false }), false);
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, leaseSubmissionId: 7 }), false);
  assertEquals(shouldDeleteUnfinishedSubmission({ ...base, submissionId: undefined }), false);
});

function makeCatchHarness(
  opts: {
    createdSubmissionId?: number | undefined;
    submissionId?: number | undefined;
    leaseClaimed?: boolean;
    leaseSubmissionId?: number | undefined;
    renewResult?: { stillOwned: boolean; error: unknown };
    cleanupDeletesRow?: boolean;
    recordErrorThrows?: boolean;
    initialSkipWorkflowRunError?: boolean;
  } = {}
) {
  const createdSubmissionId = "createdSubmissionId" in opts ? opts.createdSubmissionId : 42;
  const submissionId = "submissionId" in opts ? opts.submissionId : 42;
  const leaseClaimed = opts.leaseClaimed ?? true;
  const leaseSubmissionId = "leaseSubmissionId" in opts ? opts.leaseSubmissionId : 42;
  const renewResult = opts.renewResult ?? { stillOwned: true, error: null as unknown };
  const cleanupDeletesRow = opts.cleanupDeletesRow ?? true;
  const recordErrorThrows = opts.recordErrorThrows ?? false;
  const initialSkipWorkflowRunError = opts.initialSkipWorkflowRunError ?? false;
  const events: string[] = [];
  let currentSubmissionId = submissionId;
  let claimed = leaseClaimed;
  let leasedId = leaseSubmissionId;

  const endLease = () => {
    claimed = false;
    leasedId = undefined;
  };

  const run = (errorStatus: number | undefined) =>
    runFailureCleanupAndRecordError({
      createdSubmissionId,
      errorStatus,
      initialSkipWorkflowRunError,
      getSubmissionId: () => currentSubmissionId,
      clearSubmissionId: () => {
        currentSubmissionId = undefined;
      },
      isLeaseClaimed: () => claimed,
      getLeaseSubmissionId: () => leasedId,
      endLease,
      renewLease: async (id) => {
        events.push(`renew:${id}`);
        return renewResult;
      },
      onBeforeCleanup: () => events.push("tag:cleanup"),
      cleanUpRejectedSubmission: async (id) => {
        events.push(`cleanup:${id}`);
        if (cleanupDeletesRow) {
          currentSubmissionId = undefined;
          endLease();
        }
      },
      recordError: async () => {
        events.push(`recordError:submissionId=${currentSubmissionId ?? "none"}`);
        if (recordErrorThrows) {
          throw new Error("workflow_run_error insert failed");
        }
      },
      releaseLease: async (id) => {
        events.push(`release:${id}`);
      }
    });

  return {
    run,
    events,
    state: () => ({ submissionId: currentSubmissionId, leaseClaimed: claimed, leaseSubmissionId: leasedId })
  };
}

Deno.test(
  "runFailureCleanupAndRecordError: terminal 4xx deletes newly created row before recording unattached error",
  async () => {
    const h = makeCatchHarness();
    await h.run(400);
    // Cleanup removes the row and ends the lease before workflow_run_error is recorded,
    // so no redundant releaseLease RPC is needed.
    assertEquals(h.events, ["renew:42", "tag:cleanup", "cleanup:42", "recordError:submissionId=none"]);
    assertEquals(h.state(), { submissionId: undefined, leaseClaimed: false, leaseSubmissionId: undefined });
  }
);

Deno.test(
  "runFailureCleanupAndRecordError: retryable 5xx/unexpected error keeps row, attaches error, then releases lease",
  async () => {
    for (const status of [500, 502, 409, undefined]) {
      const h = makeCatchHarness();
      await h.run(status);
      assertEquals(h.events, ["renew:42", "recordError:submissionId=42", "release:42"], `status=${status}`);
      assertEquals(h.state(), { submissionId: 42, leaseClaimed: false, leaseSubmissionId: undefined });
    }
  }
);

Deno.test(
  "runFailureCleanupAndRecordError: failed cleanup on terminal 4xx still records error and releases lease",
  async () => {
    const h = makeCatchHarness({ cleanupDeletesRow: false });
    await h.run(400);
    assertEquals(h.events, ["renew:42", "tag:cleanup", "cleanup:42", "recordError:submissionId=42", "release:42"]);
    assertEquals(h.state(), { submissionId: 42, leaseClaimed: false, leaseSubmissionId: undefined });
  }
);

Deno.test(
  "runFailureCleanupAndRecordError: lost lease ownership skips cleanup, error recording, and release",
  async () => {
    const h = makeCatchHarness({ renewResult: { stillOwned: false, error: null } });
    await h.run(400);
    assertEquals(h.events, ["renew:42"]);
    assertEquals(h.state(), { submissionId: undefined, leaseClaimed: false, leaseSubmissionId: undefined });
  }
);

Deno.test(
  "runFailureCleanupAndRecordError: reused submission from earlier attempt is never deleted on terminal 4xx",
  async () => {
    const h = makeCatchHarness({ createdSubmissionId: undefined });
    await h.run(400);
    assertEquals(h.events, ["renew:42", "recordError:submissionId=42", "release:42"]);
  }
);

Deno.test("runFailureCleanupAndRecordError: lease is still released in finally if recordError throws", async () => {
  const h = makeCatchHarness({ recordErrorThrows: true });
  await assertRejects(() => h.run(500), Error, "workflow_run_error insert failed");
  assertEquals(h.events, ["renew:42", "recordError:submissionId=42", "release:42"]);
  assertEquals(h.state().leaseClaimed, false);
});

Deno.test("runFailureCleanupAndRecordError: respects initialSkipWorkflowRunError while releasing lease", async () => {
  const h = makeCatchHarness({ initialSkipWorkflowRunError: true });
  await h.run(409);
  assertEquals(h.events, ["renew:42", "release:42"]);
});

Deno.test(
  "runFailureCleanupAndRecordError: preserved repair finished before throw keeps row and records attached error",
  async () => {
    // When finishPreservedRepair completes the lease before a setup rejection throws 400,
    // the catch block sees leaseClaimed=false and submissionId=42: it preserves the row,
    // skips renew/cleanup/release, and records the workflow_run_error against submission 42.
    const h = makeCatchHarness({
      createdSubmissionId: undefined,
      submissionId: 42,
      leaseClaimed: false,
      leaseSubmissionId: undefined
    });
    await h.run(400);
    assertEquals(h.events, ["recordError:submissionId=42"]);
    assertEquals(h.state(), { submissionId: 42, leaseClaimed: false, leaseSubmissionId: undefined });
  }
);

// ---- Minimal wiring smoke checks on index.ts ----------------------------------------------------

const source = await Deno.readTextFile(new URL("./index.ts", import.meta.url));

Deno.test("index.ts routes pre-insert guard, reloaded validation, and catch cleanup through submissionGuards", () => {
  const preInsertGuard = source.indexOf("await guardAutograderSetupBeforeInsert(");
  const insertRpc = source.indexOf('"create_submission_with_ingestion_lease"');
  assert(preInsertGuard >= 0 && insertRpc > preInsertGuard, "pre-insert guard must precede submission insert");
  assert(
    source.slice(preInsertGuard, insertRpc).includes("refreshRow:"),
    "pre-insert guard must refresh a stale invalid autograder snapshot before rejecting"
  );

  const reloadValidation = source.indexOf("validateReloadedAutograderConfig(config,");
  // completeIngestion ends the lease of a group split's run or any other, and activates its submission.
  const activation = source.indexOf("await completeIngestion(", reloadValidation);
  assert(
    reloadValidation >= 0 && activation > reloadValidation,
    "reloaded config validation must precede submission activation"
  );
  assert(
    !source.includes("pawtograderConfig.submissionFiles"),
    "index.ts must use expectedSubmissionPatterns via validateReloadedAutograderConfig instead of spreading raw submissionFiles"
  );

  assert(
    source.includes("await runFailureCleanupAndRecordError("),
    "index.ts catch block must delegate cleanup/error/lease orchestration to runFailureCleanupAndRecordError"
  );
});
