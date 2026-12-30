/**
 * Unit tests for RecoverEmptyRejections.ts, against an in-memory stand-in for the Supabase client.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-env scripts/RecoverEmptyRejections.test.ts
 */
import { assert, assertEquals, assertRejects, assertStringIncludes, assertThrows } from "jsr:@std/assert@^1";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import JSZip from "npm:jszip@3.10.1";

// RecoverEmptyRejections imports GitHubWrapper.ts (via cloneRepository), which constructs an
// Octokit App at module load and requires a valid RSA private key. Provide a throwaway key first.
async function generateDummyPkcs8Pem(): Promise<string> {
  const key = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", key.privateKey);
  const b64 = btoa(String.fromCharCode(...new Uint8Array(pkcs8)));
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}
Deno.env.set("GITHUB_PRIVATE_KEY_STRING", await generateDummyPkcs8Pem());
Deno.env.set("GITHUB_APP_ID", "1");

const {
  classifyZip,
  currentHandoutHashes,
  emptyTally,
  exitCode,
  gradingProgress,
  loadCandidates,
  parseArgs,
  processSubmitter,
  reconcileActive,
  recoverOne,
  run
} = await import("./RecoverEmptyRejections.ts");
type Submission = import("./RecoverEmptyRejections.ts").Submission;
type RunContext = import("./RecoverEmptyRejections.ts").RunContext;
type HandoutDeps = import("./RecoverEmptyRejections.ts").HandoutDeps;
type Client = Parameters<typeof import("./RecoverEmptyRejections.ts").recoverOne>[0];

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** The combined hash ingestion and the handout seeder both compute: sorted "name\0hex\n". */
function combinedHash(files: Record<string, string>): string {
  const input = Object.keys(files)
    .sort()
    .map((n) => `${n}\0${sha256Hex(Buffer.from(files[n], "utf-8"))}\n`)
    .join("");
  return sha256Hex(Buffer.from(input, "utf-8"));
}

async function makeZip(files: Record<string, string | Uint8Array>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(`repo-head/${name}`, content);
  }
  return Buffer.from(await zip.generateAsync({ type: "uint8array" }));
}

/* eslint-disable no-console -- swaps the console to capture what the script prints */
/** Run `fn` with console.log and console.error captured. */
async function captureLogs<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  console.error = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    return { result: await fn(), lines };
  } finally {
    console.log = log;
    console.error = error;
  }
}
/* eslint-enable no-console */

const HANDOUT = { "README.md": "# Starter\n" };
const STUDENT_WORK = { "README.md": "# Starter\n", "src/index.ts": "export const answer = 42;\n" };
const matcher = (p: string) => p.endsWith(".ts") || p.endsWith(".md");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

type FakeSubmissionRow = {
  id: number;
  class_id: number;
  assignment_id: number;
  profile_id: string | null;
  assignment_group_id: number | null;
  repository: string;
  sha: string | null;
  ordinal: number;
  run_number: number;
  run_attempt: number;
  is_active: boolean;
  is_not_graded: boolean;
  is_staged: boolean;
  is_empty_submission: boolean;
  ingestion_pending: boolean;
  created_at: string;
};

type FakeErrorRow = { id: number; submission_id: number; data: { error_type?: string } };
type FakeFile = { id: number; submission_id: number; name: string; is_binary: boolean; storage_key: string | null };
type FakeReview = {
  id: number;
  submission_id: number;
  released: boolean;
  completed_at: string | null;
  tweak: number;
  total_score: number;
};
type FakeReviewAssignment = { id: number; submission_id: number; completed_at: string | null };
type CommentTable = "submission_comments" | "submission_file_comments" | "submission_artifact_comments";
type FakeComment = { table: CommentTable; id: number; submission_id: number; deleted_at: string | null };
type FakeHandoutRow = { id: number; assignment_id: number; sha: string; combined_hash: string };
type FakeAssignment = {
  id: number;
  template_repo: string | null;
  class_id: number;
  git_provider: string;
  permit_empty_submissions: boolean;
};

type PromoteArgs = { p_submission_id: number; p_expected_active_submission_id?: number };

function sub(overrides: Partial<FakeSubmissionRow> & { id: number; ordinal: number }): FakeSubmissionRow {
  return {
    class_id: 1,
    assignment_id: 10,
    profile_id: "p1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: `sha${overrides.id}`,
    run_number: 0,
    run_attempt: 0,
    is_active: false,
    is_not_graded: false,
    is_staged: false,
    is_empty_submission: false,
    ingestion_pending: false,
    created_at: "2026-09-01T00:00:00Z",
    ...overrides
  };
}

/** A rejected row as the webhook leaves it: inactive, fileless, flagged empty, with its marker. */
function rejected(id: number, ordinal: number, extra: Partial<FakeSubmissionRow> = {}): FakeSubmissionRow {
  return sub({ id, ordinal, is_empty_submission: true, ...extra });
}

function emptyMarker(id: number, submissionId: number, errorType = "empty_submission"): FakeErrorRow {
  return { id, submission_id: submissionId, data: { error_type: errorType } };
}

function review(submissionId: number, extra: Partial<FakeReview> = {}): FakeReview {
  return {
    id: 100 + submissionId,
    submission_id: submissionId,
    released: false,
    completed_at: null,
    tweak: 0,
    total_score: 0,
    ...extra
  };
}

/** Filters recorded by the fake query builder, applied to a row. */
function matches(row: Record<string, unknown>, f: Record<string, unknown>): boolean {
  return Object.entries(f).every(([k, v]) => {
    if (k.startsWith("__")) return true;
    if (k.startsWith("is:")) return row[k.slice(3)] === v;
    if (k.startsWith("not.is:")) return row[k.slice(7)] !== v;
    if (k.startsWith("in:")) return (v as unknown[]).includes(row[k.slice(3)]);
    if (k.includes("->>")) {
      const [col, key] = k.split("->>");
      return (row[col] as Record<string, unknown> | null)?.[key] === v;
    }
    return row[k] === v;
  });
}

/** Rows in the recorded order, then the recorded range. */
function page<T>(rows: T[], f: Record<string, unknown>) {
  const order = (f.__order as [string, boolean][] | undefined) ?? [];
  const sorted = [...rows].sort((a, b) => {
    for (const [col, asc] of order) {
      const d = ((a as Record<string, unknown>)[col] as number) - ((b as Record<string, unknown>)[col] as number);
      if (d) return asc ? d : -d;
    }
    return 0;
  });
  const [from, to] = (f.__range as [number, number] | undefined) ?? [0, sorted.length];
  return { data: sorted.slice(from, to + 1), error: null };
}

/**
 * Just enough of the PostgREST and Storage builders for the script and for staging's
 * ingestSubmissionFilesFromZip (no lease token, so plain inserts). `log` records the writes that
 * matter for ordering: files cleared, flag updates, promotions, marker deletes.
 */
function makeFakeSupabase(opts: {
  submissions: FakeSubmissionRow[];
  errors?: FakeErrorRow[];
  files?: FakeFile[];
  /** Hashes ingestion's own lookup finds, in addition to those of `handoutRows`. */
  handoutHashes?: Set<string>;
  handoutRows?: FakeHandoutRow[];
  groupMemberships?: { assignment_id: number; profile_id: string; assignment_group_id: number }[];
  reviews?: FakeReview[];
  reviewAssignments?: FakeReviewAssignment[];
  comments?: FakeComment[];
  autograder?: { id: number; config: unknown }[];
  assignments?: FakeAssignment[];
  promote?: (args: PromoteArgs) => { data: string | null; error: { message: string } | null };
  failMarkerDelete?: boolean;
}) {
  const submissions = opts.submissions.map((s) => ({ ...s }));
  const errors = (opts.errors ?? []).map((e) => ({ ...e }));
  const files: FakeFile[] = (opts.files ?? []).map((f) => ({ ...f }));
  const handoutRows = (opts.handoutRows ?? []).map((h) => ({ ...h }));
  const log: string[] = [];
  let nextFileId = 1000;

  const defaultPromote = ({ p_submission_id, p_expected_active_submission_id }: PromoteArgs) => {
    const target = submissions.find((s) => s.id === p_submission_id);
    if (!target || target.is_not_graded || target.ingestion_pending || target.is_staged) {
      return { data: "not_promotable", error: null };
    }
    if (target.is_active) return { data: "already_active", error: null };
    const other = submissions.find(
      (s) =>
        s.assignment_id === target.assignment_id &&
        s.is_active &&
        s.id !== target.id &&
        (target.assignment_group_id !== null
          ? s.assignment_group_id === target.assignment_group_id
          : s.assignment_group_id === null && s.profile_id === target.profile_id)
    );
    if (other && p_expected_active_submission_id !== undefined && other.id !== p_expected_active_submission_id) {
      return { data: "superseded", error: null };
    }
    if (other) other.is_active = false;
    target.is_active = true;
    return { data: "promoted", error: null };
  };

  /** A chainable query that records its filters and resolves through `run` when awaited. */
  function query(run: (f: Record<string, unknown>, mode: string, patch: unknown) => unknown) {
    const f: Record<string, unknown> = {};
    let mode = "select";
    let patch: unknown = undefined;
    const q: Record<string, unknown> = {
      select: () => q,
      limit: () => q,
      order: (col: string, o?: { ascending?: boolean }) => {
        f.__order = [...((f.__order as [string, boolean][] | undefined) ?? []), [col, o?.ascending ?? true]];
        return q;
      },
      delete: () => {
        mode = "delete";
        return q;
      },
      update: (p: unknown) => {
        mode = "update";
        patch = p;
        return q;
      },
      insert: (row: unknown) => {
        mode = "insert";
        patch = row;
        return q;
      },
      eq: (col: string, val: unknown) => {
        f[col] = val;
        return q;
      },
      is: (col: string, val: unknown) => {
        f[`is:${col}`] = val;
        return q;
      },
      not: (col: string, op: string, val: unknown) => {
        f[`not.${op}:${col}`] = val;
        return q;
      },
      in: (col: string, vals: unknown[]) => {
        f[`in:${col}`] = vals;
        return q;
      },
      range: (from: number, to: number) => {
        f.__range = [from, to];
        return q;
      },
      maybeSingle: () => Promise.resolve(run(f, "maybeSingle", patch)),
      single: () => Promise.resolve(run(f, "single", patch)),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve()
          .then(() => run(f, mode, patch))
          .then(resolve, reject)
    };
    return q;
  }

  /** A read-only table: a list, or one row for single/maybeSingle. */
  function table<T>(rows: T[]) {
    return query((f, mode) => {
      const hits = rows.filter((r) => matches(r as Record<string, unknown>, f));
      if (mode === "single") {
        return hits.length === 1 ? { data: hits[0], error: null } : { data: null, error: { message: "not one row" } };
      }
      if (mode === "maybeSingle") return { data: hits[0] ?? null, error: null };
      return page(hits, f);
    });
  }

  const client = {
    storage: {
      from: () => ({
        upload: () => Promise.resolve({ error: null }),
        remove: () => Promise.resolve({ error: null })
      })
    },
    rpc(fn: string, args: PromoteArgs) {
      if (fn !== "submission_promote_to_active") {
        return Promise.resolve({ data: null, error: { message: `unexpected rpc ${fn}` } });
      }
      log.push(`promote:${args.p_submission_id}:expected=${args.p_expected_active_submission_id}`);
      return Promise.resolve((opts.promote ?? defaultPromote)(args));
    },
    from(name: string) {
      switch (name) {
        case "assignment_groups_members":
          return table(opts.groupMemberships ?? []);
        case "autograder":
          return table(opts.autograder ?? []);
        case "assignments":
          return table(opts.assignments ?? []);
        case "submission_reviews":
          return table(opts.reviews ?? []);
        case "review_assignments":
          return table(opts.reviewAssignments ?? []);
        case "submission_comments":
        case "submission_file_comments":
        case "submission_artifact_comments":
          return table((opts.comments ?? []).filter((c) => c.table === name));
        case "assignment_handout_file_hashes":
          return query((f) => {
            // Ingestion's lookup by hash, or the script's listing of the recorded revisions.
            if (f.combined_hash !== undefined) {
              const known =
                (opts.handoutHashes ?? new Set<string>()).has(String(f.combined_hash)) ||
                handoutRows.some((h) => h.combined_hash === f.combined_hash);
              return { data: known ? { id: 1 } : null, error: null };
            }
            return page(
              handoutRows.filter((h) => matches(h, f)),
              f
            );
          });
        case "submission_files":
          return query((f, mode, patch) => {
            if (mode === "insert") {
              const row = patch as { submission_id: number; name: string; is_binary: boolean; storage_key?: string };
              files.push({
                id: nextFileId++,
                submission_id: row.submission_id,
                name: row.name,
                is_binary: row.is_binary,
                storage_key: row.storage_key ?? null
              });
              return { error: null };
            }
            const match = (x: FakeFile) => matches(x, f);
            if (mode === "delete") {
              log.push(`clear_files:${f.submission_id}`);
              for (let i = files.length - 1; i >= 0; i--) if (match(files[i])) files.splice(i, 1);
              return { error: null };
            }
            return page(files.filter(match), f);
          });
        case "workflow_run_error":
          return query((f, mode) => {
            const ids = f["in:submission_id"] as number[];
            if (mode === "delete") {
              log.push(`delete_markers:${ids.join(",")}`);
              if (opts.failMarkerDelete) return { error: { message: "marker delete failed" } };
              for (let i = errors.length - 1; i >= 0; i--) {
                if (ids.includes(errors[i].submission_id) && errors[i].data.error_type === f["data->>error_type"]) {
                  errors.splice(i, 1);
                }
              }
              return { error: null };
            }
            return page(
              errors.filter((e) => ids.includes(e.submission_id)),
              f
            );
          });
        case "submissions":
          return query((f, mode, patch) => {
            if (mode === "update") {
              const row = submissions.find((s) => s.id === f.id);
              if (row) Object.assign(row, patch);
              log.push(`update:${f.id}:${JSON.stringify(patch)}`);
              return { error: null };
            }
            return page(
              submissions.filter((s) => matches(s, f)),
              f
            );
          });
        default:
          throw new Error(`Unexpected table ${name}`);
      }
    }
  };

  return { client: client as unknown as Client, submissions, errors, files, handoutRows, log };
}

/** Two files on a row, as a finished re-ingest leaves it. */
function ingestedFiles(submissionId: number): FakeFile[] {
  return [
    { id: submissionId * 10 + 1, submission_id: submissionId, name: "README.md", is_binary: false, storage_key: null },
    {
      id: submissionId * 10 + 2,
      submission_id: submissionId,
      name: "src/index.ts",
      is_binary: false,
      storage_key: null
    }
  ];
}

function ctx(
  apply: boolean,
  zips: Record<string, Buffer>,
  handoutHashes = new Set<string>(),
  extra: Partial<RunContext> = {}
): RunContext {
  return {
    assignmentId: 10,
    matcher,
    handoutHashes,
    apply,
    cloneRepo: (_repo: string, sha: string) =>
      zips[sha] ? Promise.resolve(zips[sha]) : Promise.reject(new Error(`clone of ${sha} not expected`)),
    branchHead: () => Promise.resolve(undefined),
    ...extra
  };
}

function asSubmission(row: FakeSubmissionRow): Submission {
  return row as unknown as Submission;
}

function promotions(log: string[]): string[] {
  return log.filter((l) => l.startsWith("promote") || l.startsWith("delete_markers"));
}

// ---- parseArgs -------------------------------------------------------------

Deno.test("parseArgs: dry run by default; --apply and --repo in either form", () => {
  const defaults = { apply: false, keepActiveWhenGraded: false, skipHandouts: [] };
  assertEquals(parseArgs(["42"]), { assignmentId: 42, ...defaults });
  assertEquals(parseArgs(["42", "--apply", "--repo", "org/repo"]), {
    ...defaults,
    assignmentId: 42,
    apply: true,
    repo: "org/repo"
  });
  assertEquals(parseArgs(["--repo=org/repo", "42"]), { ...defaults, assignmentId: 42, repo: "org/repo" });
});

Deno.test("parseArgs: --keep-active-when-graded, and --skip-handout repeated in either form", () => {
  assertEquals(
    parseArgs([
      "42",
      "--repo",
      "org/repo",
      "--keep-active-when-graded",
      "--skip-handout",
      SHA_A,
      `--skip-handout=${SHA_B}`
    ]),
    {
      assignmentId: 42,
      apply: false,
      repo: "org/repo",
      keepActiveWhenGraded: true,
      skipHandouts: [SHA_A, SHA_B]
    }
  );
  // Settling held submitters is per repository, never assignment-wide.
  assertThrows(() => parseArgs(["42", "--keep-active-when-graded", "--apply"]), Error, "requires --repo");
});

Deno.test("parseArgs: a bad --repo, --skip-handout or assignment id fails instead of widening the run", () => {
  assertThrows(() => parseArgs(["42", "--apply", "--repo"]), Error, "non-empty");
  assertThrows(() => parseArgs(["42", "--repo="]), Error, "non-empty");
  assertThrows(() => parseArgs(["42", "--repo", "--apply"]), Error, "non-empty");
  assertThrows(() => parseArgs(["42", "--repo", "a/b", "--repo", "c/d"]), Error, "Duplicate");
  assertThrows(() => parseArgs(["42", "--skip-handout"]), Error, "40-character");
  assertThrows(() => parseArgs(["42", "--skip-handout", "abc1234"]), Error, "40-character");
  assertThrows(() => parseArgs(["--apply"]), Error, "Usage");
  assertThrows(() => parseArgs(["0"]), Error, "Invalid assignment_id");
});

// ---- dry run ---------------------------------------------------------------

Deno.test("classifyZip: matches the handout hash under the current globs, like ingestion", async () => {
  const handout = new Set([combinedHash(HANDOUT)]);
  assertEquals(await classifyZip(await makeZip(HANDOUT), matcher, handout), "still_empty");
  assertEquals(await classifyZip(await makeZip(STUDENT_WORK), matcher, handout), "would_recover");
  // Files outside the globs do not count, so an untouched handout plus a stray file is still empty.
  assertEquals(await classifyZip(await makeZip({ ...HANDOUT, "notes.txt": "hi" }), matcher, handout), "still_empty");
  // Nothing matches the globs: ingestion reports "not empty", so the dry run does too.
  assertEquals(await classifyZip(await makeZip({ "a.txt": "x" }), matcher, handout), "would_recover");
});

Deno.test("classifyZip: a file over the per-file limit is too_large", async () => {
  const big = new Uint8Array(51 * 1024 * 1024);
  assertEquals(await classifyZip(await makeZip({ "big.bin": big, ...STUDENT_WORK }), matcher, new Set()), "too_large");
});

Deno.test("recoverOne (dry run): writes nothing", async () => {
  const fake = makeFakeSupabase({ submissions: [rejected(1, 1)], errors: [emptyMarker(1, 1)] });
  const outcome = await recoverOne(
    fake.client,
    asSubmission(fake.submissions[0]),
    ctx(false, { sha1: await makeZip(STUDENT_WORK) })
  );
  assertEquals(outcome, "would_recover");
  assertEquals(fake.log, []);
  assertEquals(fake.files.length, 0);
});

// ---- recoverOne --apply ----------------------------------------------------

Deno.test("recoverOne: re-ingests into the same row, clears the flag and leaves the marker", async () => {
  const fake = makeFakeSupabase({
    submissions: [rejected(1, 1)],
    errors: [emptyMarker(1, 1)],
    handoutHashes: new Set([combinedHash(HANDOUT)])
  });
  const outcome = await recoverOne(
    fake.client,
    asSubmission(fake.submissions[0]),
    ctx(true, { sha1: await makeZip(STUDENT_WORK) })
  );
  assertEquals(outcome, "recovered");
  assertEquals(fake.files.map((f) => [f.submission_id, f.name]).sort(), [
    [1, "README.md"],
    [1, "src/index.ts"]
  ]);
  assertEquals(fake.submissions[0].is_empty_submission, false);
  assertEquals(fake.errors.length, 1, "the marker is removed only by processSubmitter, after activation");
});

Deno.test("recoverOne: a push still identical to the handout goes back to a fileless rejection", async () => {
  // Flag cleared and no files: an earlier ingest that never finished.
  const fake = makeFakeSupabase({
    submissions: [rejected(1, 1, { is_empty_submission: false })],
    errors: [emptyMarker(1, 1)],
    handoutHashes: new Set([combinedHash(HANDOUT)])
  });
  const outcome = await recoverOne(
    fake.client,
    asSubmission(fake.submissions[0]),
    ctx(true, { sha1: await makeZip(HANDOUT) })
  );
  assertEquals(outcome, "still_empty");
  assertEquals(fake.files.length, 0);
  assertEquals(fake.submissions[0].is_empty_submission, true);
  assertEquals(fake.errors.length, 1);
});

Deno.test("recoverOne: a young pending row means the assignment is not quiet", async () => {
  const fake = makeFakeSupabase({
    submissions: [rejected(1, 1, { ingestion_pending: true, created_at: new Date().toISOString() })]
  });
  await assertRejects(
    () => recoverOne(fake.client, asSubmission(fake.submissions[0]), ctx(true, {})),
    Error,
    "not quiet"
  );
  assertEquals(fake.log, []);
});

Deno.test("recoverOne: a pending row older than the webhook's stale limit is reported as abandoned", async () => {
  const fake = makeFakeSupabase({ submissions: [rejected(1, 1, { ingestion_pending: true })] });
  const error = await assertRejects(
    () => recoverOne(fake.client, asSubmission(fake.submissions[0]), ctx(true, {})),
    Error,
    "abandoned"
  );
  assert(!error.message.includes("not quiet"));
  assertEquals(fake.log, []);
});

Deno.test("recoverOne: a row an earlier run finished is neither cloned nor re-ingested (L3)", async () => {
  // Files present and the flag cleared: only this script's finished re-ingest leaves a marked row so.
  const rows = [rejected(1, 1, { is_empty_submission: false, is_active: true })];
  for (const apply of [true, false]) {
    const fake = makeFakeSupabase({ submissions: rows, errors: [emptyMarker(1, 1)], files: ingestedFiles(1) });
    // No zips: a clone would reject.
    const outcome = await recoverOne(fake.client, asSubmission(fake.submissions[0]), ctx(apply, {}));
    assertEquals(outcome, apply ? "recovered" : "would_recover");
    assertEquals(fake.log, []);
    assertEquals(fake.files.length, 2);
  }
});

Deno.test("recoverOne: files under a still-set flag are leftovers, so the row is re-ingested", async () => {
  const fake = makeFakeSupabase({
    submissions: [rejected(1, 1)],
    errors: [emptyMarker(1, 1)],
    files: [{ id: 1, submission_id: 1, name: "partial.ts", is_binary: false, storage_key: null }]
  });
  const outcome = await recoverOne(
    fake.client,
    asSubmission(fake.submissions[0]),
    ctx(true, { sha1: await makeZip(STUDENT_WORK) })
  );
  assertEquals(outcome, "recovered");
  assertEquals(fake.files.map((f) => f.name).sort(), ["README.md", "src/index.ts"]);
});

Deno.test("recoverOne: an unfinished row gets its flag back before its files are touched", async () => {
  const fake = makeFakeSupabase({
    submissions: [rejected(1, 1, { is_empty_submission: false })],
    errors: [emptyMarker(1, 1)]
  });
  await recoverOne(fake.client, asSubmission(fake.submissions[0]), ctx(true, { sha1: await makeZip(STUDENT_WORK) }));
  assertEquals(fake.log.slice(0, 2), ['update:1:{"is_empty_submission":true}', "clear_files:1"]);
  assertEquals(fake.log.at(-1), 'update:1:{"is_empty_submission":false}');
});

// ---- processSubmitter ------------------------------------------------------

Deno.test("processSubmitter: recovers oldest first, promotes the newest push, removes markers last", async () => {
  // #1 accepted and active; #2 and #3 rejected by the bad globs.
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2), rejected(3, 3)],
    errors: [emptyMarker(20, 2), emptyMarker(30, 3)],
    handoutHashes: new Set([combinedHash(HANDOUT)])
  });
  const zip = await makeZip(STUDENT_WORK);
  const tally = emptyTally();
  await processSubmitter(
    fake.client,
    [asSubmission(fake.submissions[1]), asSubmission(fake.submissions[2])],
    ctx(true, { sha2: zip, sha3: zip }),
    tally
  );
  assertEquals(tally, { ...emptyTally(), recovered: 2 });
  assertEquals(
    fake.submissions.map((s) => [s.id, s.is_active]),
    [
      [1, false],
      [2, false],
      [3, true]
    ]
  );
  assertEquals(fake.errors.length, 0);
  const promote = fake.log.indexOf("promote:3:expected=1");
  const markers = fake.log.indexOf("delete_markers:2,3");
  assert(promote >= 0 && markers > promote, `promotion must precede marker removal: ${fake.log.join(" | ")}`);
});

Deno.test("processSubmitter: a failed activation keeps the markers, and a rerun finishes the job", async () => {
  const rows = [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2)];
  const zip = await makeZip(STUDENT_WORK);
  const fake = makeFakeSupabase({
    submissions: rows,
    errors: [emptyMarker(20, 2)],
    promote: () => ({ data: null, error: { message: "connection reset" } })
  });
  const tally = emptyTally();
  await processSubmitter(fake.client, [asSubmission(fake.submissions[1])], ctx(true, { sha2: zip }), tally);
  assertEquals(tally.error, 1);
  assertEquals(fake.errors.length, 1, "the marker keeps the submitter a candidate");

  // Rerun from the state the failed run left behind: the finished row is not re-ingested.
  const rerun = makeFakeSupabase({ submissions: fake.submissions, errors: fake.errors, files: fake.files });
  const tally2 = emptyTally();
  await processSubmitter(rerun.client, [asSubmission(rerun.submissions[1])], ctx(true, {}), tally2);
  assertEquals(tally2, { ...emptyTally(), recovered: 1 });
  assertEquals(rerun.submissions.find((s) => s.is_active)?.id, 2);
  assertEquals(rerun.errors.length, 0);
  assertEquals(rerun.files.filter((f) => f.submission_id === 2).length, 2);
  assert(!rerun.log.some((l) => l.startsWith("clear_files")));
});

Deno.test("processSubmitter: after a failed marker delete, the rerun leaves the active row's files alone", async () => {
  const zip = await makeZip(STUDENT_WORK);
  const fake = makeFakeSupabase({
    submissions: [rejected(2, 2)],
    errors: [emptyMarker(20, 2)],
    failMarkerDelete: true
  });
  const tally = emptyTally();
  await processSubmitter(fake.client, [asSubmission(fake.submissions[0])], ctx(true, { sha2: zip }), tally);
  assertEquals(tally.error, 1);
  assertEquals(fake.submissions[0].is_active, true);

  // The rerun would fail any clone or handout lookup; it needs neither.
  const rerun = makeFakeSupabase({ submissions: fake.submissions, errors: fake.errors, files: fake.files });
  const tally2 = emptyTally();
  await processSubmitter(rerun.client, [asSubmission(rerun.submissions[0])], ctx(true, {}), tally2);
  assertEquals(tally2, { ...emptyTally(), recovered: 1 });
  assertEquals(rerun.errors.length, 0);
  assertEquals(rerun.files.length, 2);
  assertEquals(rerun.log, ["delete_markers:2"]);
});

Deno.test("processSubmitter: an error on any push skips activation and marker removal", async () => {
  const fake = makeFakeSupabase({
    submissions: [rejected(2, 2), rejected(3, 3)],
    errors: [emptyMarker(20, 2), emptyMarker(30, 3)]
  });
  const tally = emptyTally();
  await processSubmitter(
    fake.client,
    [asSubmission(fake.submissions[0]), asSubmission(fake.submissions[1])],
    {
      ...ctx(true, {}),
      cloneRepo: (_repo: string, sha: string) =>
        sha === "sha3" ? Promise.reject(new Error("GitHub 502")) : makeZip(STUDENT_WORK)
    },
    tally
  );
  assertEquals(tally.recovered, 1);
  assertEquals(tally.error, 1);
  assertEquals(promotions(fake.log), []);
  assertEquals(fake.errors.length, 2);
});

Deno.test("processSubmitter: too_large is a failure, and its files are cleared (L7)", async () => {
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2), rejected(3, 3)],
    errors: [emptyMarker(20, 2), emptyMarker(30, 3)]
  });
  const tally = emptyTally();
  await processSubmitter(
    fake.client,
    [asSubmission(fake.submissions[1]), asSubmission(fake.submissions[2])],
    ctx(true, {
      sha2: await makeZip({ "big.bin": new Uint8Array(51 * 1024 * 1024), ...STUDENT_WORK }),
      sha3: await makeZip(STUDENT_WORK)
    }),
    tally
  );
  assertEquals(tally, { ...emptyTally(), too_large: 1, recovered: 1 });
  assertEquals(exitCode(tally), 1);
  assertEquals(fake.files.filter((f) => f.submission_id === 2).length, 0);
  assertEquals(fake.log.filter((l) => l === "clear_files:2").length, 2, "cleared before and after the ingest");
  assertEquals(fake.submissions[1].is_empty_submission, true);
  assertEquals(promotions(fake.log), []);
  assertEquals(fake.errors.length, 2);
});

Deno.test("processSubmitter (dry run): reports the swap it would make and writes nothing", async () => {
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2)],
    errors: [emptyMarker(20, 2)]
  });
  const tally = emptyTally();
  const { lines } = await captureLogs(async () =>
    processSubmitter(
      fake.client,
      [asSubmission(fake.submissions[1])],
      ctx(false, { sha2: await makeZip(STUDENT_WORK) }),
      tally
    )
  );
  assertEquals(tally.would_recover, 1);
  assertEquals(fake.log, []);
  assertEquals(fake.submissions[0].is_active, true);
  assert(lines.includes("  would set active #1 (1) -> #2 (2)"), lines.join("\n"));
});

Deno.test("processSubmitter: a hand-activated rejection with nothing recovered is replaced", async () => {
  // #2 is still identical to the handout, but staff activated it by hand; #1 was accepted.
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1 }), rejected(2, 2, { is_active: true })],
    errors: [emptyMarker(20, 2)],
    handoutHashes: new Set([combinedHash(HANDOUT)])
  });
  const tally = emptyTally();
  await processSubmitter(
    fake.client,
    [asSubmission(fake.submissions[1])],
    ctx(true, { sha2: await makeZip(HANDOUT) }),
    tally
  );
  assertEquals(tally, { ...emptyTally(), still_empty: 1 });
  assertEquals(
    fake.log.filter((l) => l.startsWith("promote")),
    ["promote:1:expected=2"]
  );
  assertEquals(fake.errors.length, 1, "the still-empty push keeps its marker");
});

Deno.test("processSubmitter: superseded keeps the markers and counts as held", async () => {
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2)],
    errors: [emptyMarker(20, 2)],
    promote: () => ({ data: "superseded", error: null })
  });
  const tally = emptyTally();
  const { lines } = await captureLogs(async () =>
    processSubmitter(
      fake.client,
      [asSubmission(fake.submissions[1])],
      ctx(true, { sha2: await makeZip(STUDENT_WORK) }),
      tally
    )
  );
  assertEquals(tally, { ...emptyTally(), recovered: 1, held: 1 });
  assertEquals(exitCode(tally), 1);
  assertEquals(fake.errors.length, 1);
  assert(!fake.log.some((l) => l.startsWith("delete_markers")));
  assert(lines.some((l) => l.includes("HELD: active #1 (1) -> #2 (2) skipped: the active submission changed")));
});

// ---- grading progress (H1) -------------------------------------------------

Deno.test("gradingProgress: each signal, and none for a fresh deduct-from-total review", async () => {
  const fake = makeFakeSupabase({
    submissions: [],
    reviews: [
      review(1, { released: true, completed_at: "2026-10-01T00:00:00Z", tweak: -2 }),
      review(2, { total_score: 30 })
    ],
    reviewAssignments: [
      { id: 1, submission_id: 1, completed_at: "2026-10-01T00:00:00Z" },
      { id: 2, submission_id: 1, completed_at: "2026-10-02T00:00:00Z" },
      { id: 3, submission_id: 2, completed_at: null }
    ],
    comments: [
      { table: "submission_comments", id: 1, submission_id: 1, deleted_at: null },
      { table: "submission_file_comments", id: 2, submission_id: 1, deleted_at: null },
      { table: "submission_artifact_comments", id: 3, submission_id: 1, deleted_at: null },
      { table: "submission_comments", id: 4, submission_id: 2, deleted_at: "2026-10-01T00:00:00Z" }
    ]
  });
  assertEquals(await gradingProgress(fake.client, 1), [
    "a released review",
    "a completed review",
    "a score tweak",
    "2 completed review assignment(s)",
    "comments",
    "file comments",
    "artifact comments"
  ]);
  // Full marks before anyone graded, an open assignment and a deleted comment are not progress.
  assertEquals(await gradingProgress(fake.client, 2), []);
});

Deno.test("processSubmitter: a graded grade-anyway stub is held in the dry run and under --apply", async () => {
  for (const apply of [false, true]) {
    const fake = makeFakeSupabase({
      submissions: [rejected(2, 2), sub({ id: 9, ordinal: 3, sha: null, is_active: true })],
      errors: [emptyMarker(20, 2)],
      reviews: [review(9, { released: true, total_score: 7 })]
    });
    const tally = emptyTally();
    const { lines } = await captureLogs(async () =>
      processSubmitter(
        fake.client,
        [asSubmission(fake.submissions[0])],
        ctx(apply, { sha2: await makeZip(STUDENT_WORK) }),
        tally
      )
    );
    assertEquals(tally.held, 1);
    assertEquals(exitCode(tally), 1);
    assertEquals(promotions(fake.log), []);
    assertEquals(fake.submissions[1].is_active, true);
    assertEquals(fake.errors.length, 1, "markers kept");
    const heldLine = lines.find((l) => l.includes("HELD"));
    assertStringIncludes(heldLine ?? "", "active #3 (9, manual stub) has a released review");
    assertStringIncludes(heldLine ?? "", apply ? "Did not set #2 (2) active" : "Would not set #2 (2) active");
  }
});

Deno.test("processSubmitter: a graded accepted push is held rather than demoted", async () => {
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2)],
    errors: [emptyMarker(20, 2)],
    reviewAssignments: [{ id: 1, submission_id: 1, completed_at: "2026-10-01T00:00:00Z" }],
    comments: [{ table: "submission_file_comments", id: 1, submission_id: 1, deleted_at: null }]
  });
  const tally = emptyTally();
  const { lines } = await captureLogs(async () =>
    processSubmitter(
      fake.client,
      [asSubmission(fake.submissions[1])],
      ctx(true, { sha2: await makeZip(STUDENT_WORK) }),
      tally
    )
  );
  assertEquals(tally, { ...emptyTally(), recovered: 1, held: 1 });
  assertEquals(fake.submissions[0].is_active, true);
  assertEquals(fake.errors.length, 1);
  assertStringIncludes(
    lines.find((l) => l.includes("HELD")) ?? "",
    "active #1 (1) has 1 completed review assignment(s), file comments"
  );
  // The re-ingest itself went ahead, so a rerun does not need to repeat it.
  assertEquals(fake.submissions[1].is_empty_submission, false);
});

Deno.test("processSubmitter: --keep-active-when-graded keeps the graded row and removes the markers", async () => {
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2, { is_empty_submission: false })],
    errors: [emptyMarker(20, 2)],
    files: ingestedFiles(2),
    reviews: [review(1, { completed_at: "2026-10-01T00:00:00Z" })]
  });
  const tally = emptyTally();
  const { lines } = await captureLogs(() =>
    processSubmitter(
      fake.client,
      [asSubmission(fake.submissions[1])],
      ctx(true, {}, new Set(), { keepActiveWhenGraded: true }),
      tally
    )
  );
  assertEquals(tally, { ...emptyTally(), recovered: 1 });
  assertEquals(exitCode(tally), 0);
  assertEquals(fake.log, ["delete_markers:2"]);
  assertEquals(fake.submissions[0].is_active, true);
  assert(lines.includes("  active stays #1 (1) (--keep-active-when-graded): active #1 (1) has a completed review"));
});

Deno.test("reconcileActive: grading on the push that would become active also holds", async () => {
  // The trigger clears completed_at on the new row's reviews and unreleases its grading review.
  const fake = makeFakeSupabase({
    submissions: [
      rejected(2, 2, { is_empty_submission: false }),
      sub({ id: 9, ordinal: 3, sha: null, is_active: true })
    ],
    errors: [emptyMarker(20, 2)],
    reviews: [review(2, { released: true })]
  });
  const result = await reconcileActive(fake.client, asSubmission(fake.submissions[0]), new Set([2]), ctx(true, {}));
  assertEquals(result.settled, false);
  assertStringIncludes(result.message, "#2 (2) has a released review");
  assertEquals(fake.log, []);
});

Deno.test("reconcileActive: no active row means nothing to demote, so grading elsewhere does not hold", async () => {
  const fake = makeFakeSupabase({
    submissions: [rejected(2, 2, { is_empty_submission: false })],
    errors: [emptyMarker(20, 2)],
    reviews: [review(2, { released: true })]
  });
  const result = await reconcileActive(fake.client, asSubmission(fake.submissions[0]), new Set([2]), ctx(true, {}));
  assertEquals(result, { message: "set active none -> #2 (2)", settled: true });
});

// ---- reconcileActive -------------------------------------------------------

Deno.test("reconcileActive: a recovered push replaces an ungraded grade-anyway stub", async () => {
  const fake = makeFakeSupabase({
    submissions: [
      rejected(2, 2, { is_empty_submission: false }),
      sub({ id: 9, ordinal: 3, sha: null, is_active: true })
    ],
    errors: [emptyMarker(20, 2)],
    // A deduct-from-total rubric scores full marks before anyone grades: not progress.
    reviews: [review(9, { total_score: 30 })]
  });
  const result = await reconcileActive(fake.client, asSubmission(fake.submissions[0]), new Set([2]), ctx(true, {}));
  assertEquals(result, { message: "set active #3 (9, manual stub) -> #2 (2)", settled: true });
  assertEquals(fake.log, ["promote:2:expected=9"]);
});

Deno.test(
  "reconcileActive: keeps an active accepted push when the newest gradeable push was not recovered",
  async () => {
    // Student pushed #1 and #3 (accepted), staff then chose #1; #2 is an older rejection.
    const fake = makeFakeSupabase({
      submissions: [
        sub({ id: 1, ordinal: 1, is_active: true }),
        rejected(2, 2, { is_empty_submission: false }),
        sub({ id: 3, ordinal: 3 })
      ],
      errors: [emptyMarker(20, 2)]
    });
    const result = await reconcileActive(fake.client, asSubmission(fake.submissions[1]), new Set([2]), ctx(true, {}));
    assertEquals(result, {
      message: "active stays #1 (1) (the newest gradeable push, #3 (3), was not recovered)",
      settled: true
    });
    assertEquals(fake.log, []);
  }
);

Deno.test("reconcileActive: a force-push revert to the active push survives a newer recovered push (L2)", async () => {
  // A (#1) active; R (#2) rejected; the student reset and force-pushed back to A, so A is the head.
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2, { is_empty_submission: false })],
    errors: [emptyMarker(20, 2)],
    files: ingestedFiles(2)
  });
  const head = ctx(true, {}, new Set(), { branchHead: () => Promise.resolve("sha1") });
  const result = await reconcileActive(fake.client, asSubmission(fake.submissions[1]), new Set([2]), head);
  assertEquals(result, { message: "active stays #1 (1): it is the branch head (newer #2 (2))", settled: true });
  assertEquals(fake.log, []);

  // Settled, not held: the marker goes, and R becomes an ordinary inactive push.
  const tally = emptyTally();
  await captureLogs(() => processSubmitter(fake.client, [asSubmission(fake.submissions[1])], head, tally));
  assertEquals(tally, { ...emptyTally(), recovered: 1 });
  assertEquals(fake.log, ["delete_markers:2"]);
  assertEquals(fake.submissions[0].is_active, true);
});

Deno.test("reconcileActive: the branch head wins over a newer recovered push", async () => {
  // #2 and #3 both rejected; the student force-pushed back to #2, so it is the head.
  const fake = makeFakeSupabase({
    submissions: [
      sub({ id: 1, ordinal: 1, is_active: true }),
      rejected(2, 2, { is_empty_submission: false }),
      rejected(3, 3, { is_empty_submission: false })
    ],
    errors: [emptyMarker(20, 2), emptyMarker(30, 3)]
  });
  const result = await reconcileActive(
    fake.client,
    asSubmission(fake.submissions[1]),
    new Set([2, 3]),
    ctx(true, {}, new Set(), { branchHead: () => Promise.resolve("sha2") })
  );
  assertEquals(result, { message: "set active #1 (1) -> #2 (2)", settled: true });
  assertEquals(fake.log, ["promote:2:expected=1"]);
});

Deno.test("processSubmitter: an unreadable branch head is an error and keeps the markers", async () => {
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2, { is_empty_submission: false })],
    errors: [emptyMarker(20, 2)],
    files: ingestedFiles(2)
  });
  const tally = emptyTally();
  await captureLogs(() =>
    processSubmitter(
      fake.client,
      [asSubmission(fake.submissions[1])],
      ctx(true, {}, new Set(), { branchHead: () => Promise.reject(new Error("GitHub 502")) }),
      tally
    )
  );
  assertEquals(tally, { ...emptyTally(), recovered: 1, error: 1 });
  assertEquals(fake.log, []);
  assertEquals(fake.errors.length, 1);
});

Deno.test("reconcileActive: a group submitter is reconciled within the group only", async () => {
  const fake = makeFakeSupabase({
    submissions: [
      sub({ id: 1, ordinal: 1, profile_id: "p1", assignment_group_id: 5, is_active: true }),
      rejected(2, 2, { profile_id: "p2", assignment_group_id: 5, is_empty_submission: false }),
      // Another submitter's newer push, and a member's own individual row, must not be chosen.
      sub({ id: 3, ordinal: 3, profile_id: "p9", assignment_group_id: 6 }),
      sub({ id: 4, ordinal: 4, profile_id: "p2", assignment_group_id: null })
    ],
    errors: [emptyMarker(20, 2)]
  });
  const result = await reconcileActive(fake.client, asSubmission(fake.submissions[1]), new Set([2]), ctx(true, {}));
  assertEquals(result, { message: "set active #1 (1) -> #2 (2)", settled: true });
  assertEquals(fake.log, ["promote:2:expected=1"]);
});

Deno.test("reconcileActive: a recovered #NOT-GRADED push is never made active", async () => {
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1 }), rejected(2, 2, { is_empty_submission: false, is_not_graded: true })],
    errors: [emptyMarker(20, 2)]
  });
  const result = await reconcileActive(fake.client, asSubmission(fake.submissions[1]), new Set([2]), ctx(false, {}));
  assertEquals(result, { message: "would set active none -> #1 (1)", settled: true });
});

Deno.test("reconcileActive: skips staged previews and still-rejected rows when choosing", async () => {
  const fake = makeFakeSupabase({
    submissions: [
      rejected(2, 2, { is_empty_submission: false }),
      rejected(3, 3),
      sub({ id: 4, ordinal: 4, is_staged: true })
    ],
    errors: [emptyMarker(20, 2), emptyMarker(30, 3)]
  });
  const result = await reconcileActive(fake.client, asSubmission(fake.submissions[0]), new Set([2]), ctx(false, {}));
  assertEquals(result, { message: "would set active none -> #2 (2)", settled: true });
});

Deno.test("reconcileActive: superseded is held; not_promotable is an error", async () => {
  const rows = [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2, { is_empty_submission: false })];
  const superseded = makeFakeSupabase({ submissions: rows, promote: () => ({ data: "superseded", error: null }) });
  assertEquals(await reconcileActive(superseded.client, asSubmission(rows[1]), new Set([2]), ctx(true, {})), {
    message: "HELD: active #1 (1) -> #2 (2) skipped: the active submission changed during the run",
    settled: false
  });
  const refused = makeFakeSupabase({ submissions: rows, promote: () => ({ data: "not_promotable", error: null }) });
  await assertRejects(
    () => reconcileActive(refused.client, asSubmission(rows[1]), new Set([2]), ctx(true, {})),
    Error,
    "set active refused (not_promotable)"
  );
});

Deno.test("reconcileActive: refuses to touch a submitter whose active push is still being ingested", async () => {
  const fake = makeFakeSupabase({
    submissions: [
      rejected(2, 2, { is_empty_submission: false }),
      sub({ id: 3, ordinal: 3, is_active: true, ingestion_pending: true })
    ]
  });
  await assertRejects(
    () => reconcileActive(fake.client, asSubmission(fake.submissions[0]), new Set([2]), ctx(true, {})),
    Error,
    "not quiet"
  );
  assertEquals(fake.log, []);
});

Deno.test("reconcileActive: skips individual activation once the student is in a group", async () => {
  const fake = makeFakeSupabase({
    submissions: [rejected(2, 2, { is_empty_submission: false })],
    groupMemberships: [{ assignment_id: 10, profile_id: "p1", assignment_group_id: 77 }]
  });
  assertEquals(await reconcileActive(fake.client, asSubmission(fake.submissions[0]), new Set([2]), ctx(true, {})), {
    message: "skipped individual activation (student is now in group 77)",
    settled: true
  });
  assertEquals(fake.log, []);
});

// ---- handout hashes (M1, L4) -----------------------------------------------

const FRESH = combinedHash(HANDOUT);

/** Injected GitHub side of the handout rehash: every revision hashes to FRESH unless listed. */
function handoutDeps(fake: ReturnType<typeof makeFakeSupabase>, overrides: Record<string, string | Error> = {}) {
  const computed: string[] = [];
  const seeded: string[] = [];
  const deps: HandoutDeps = {
    computeHandoutHashes: ((p: { commitSha: string }) => {
      computed.push(p.commitSha);
      const o = overrides[p.commitSha];
      if (o instanceof Error) return Promise.reject(o);
      return Promise.resolve({ file_hashes: {}, combined_hash: o ?? FRESH });
    }) as unknown as HandoutDeps["computeHandoutHashes"],
    seedHandoutHashes: ((p: { commitSha: string }) => {
      seeded.push(p.commitSha);
      const row = fake.handoutRows.find((h) => h.sha === p.commitSha)!;
      row.combined_hash = FRESH;
      return Promise.resolve({ seeded: true });
    }) as unknown as HandoutDeps["seedHandoutHashes"]
  };
  return { deps, computed, seeded };
}

function handoutParams(extra: Partial<Parameters<typeof currentHandoutHashes>[1]> = {}) {
  return {
    assignmentId: 10,
    classId: 1,
    templateRepo: "org/handout",
    patterns: ["**/*.ts", "**/*.md"],
    apply: false,
    repoScoped: false,
    skipHandouts: [],
    ...extra
  };
}

function handoutFake() {
  return makeFakeSupabase({
    submissions: [],
    handoutRows: [
      { id: 1, assignment_id: 10, sha: SHA_A, combined_hash: "stale-under-old-globs" },
      { id: 2, assignment_id: 10, sha: SHA_B, combined_hash: FRESH }
    ]
  });
}

Deno.test("currentHandoutHashes: the dry run reports a stale row and rewrites nothing", async () => {
  const fake = handoutFake();
  const { deps, computed, seeded } = handoutDeps(fake);
  const { result, lines } = await captureLogs(() => currentHandoutHashes(fake.client, handoutParams(), deps));
  assertEquals([...result], [FRESH]);
  assertEquals(computed, [SHA_A, SHA_B]);
  assertEquals(seeded, []);
  assertEquals(fake.handoutRows[0].combined_hash, "stale-under-old-globs");
  assertEquals(lines, ["Handout aaaaaaa: stored hash is stale for the current globs; --apply rewrites it"]);
});

Deno.test(
  "currentHandoutHashes: --apply rewrites only the stale row, and says it is assignment-wide under --repo",
  async () => {
    const fake = handoutFake();
    const { deps, seeded } = handoutDeps(fake);
    const { result, lines } = await captureLogs(() =>
      currentHandoutHashes(fake.client, handoutParams({ apply: true, repoScoped: true }), deps)
    );
    assertEquals([...result], [FRESH]);
    assertEquals(seeded, [SHA_A]);
    assertEquals(lines, [
      "Handout aaaaaaa: rewrote stale hash for the current globs (assignment-wide: --repo does not limit this step)"
    ]);
  }
);

Deno.test("currentHandoutHashes: a failed reseed throws", async () => {
  const fake = handoutFake();
  const { deps } = handoutDeps(fake);
  deps.seedHandoutHashes = (() =>
    Promise.resolve({ seeded: false, failureReason: "upsert failed" })) as unknown as HandoutDeps["seedHandoutHashes"];
  await assertRejects(
    () => captureLogs(() => currentHandoutHashes(fake.client, handoutParams({ apply: true }), deps)),
    Error,
    `Reseeding handout ${SHA_A} failed: upsert failed`
  );
});

Deno.test("currentHandoutHashes: an unreadable revision names itself and the way to skip it", async () => {
  const fake = handoutFake();
  const { deps } = handoutDeps(fake, { [SHA_A]: new Error("Not Found") });
  const error = await assertRejects(() => currentHandoutHashes(fake.client, handoutParams(), deps), Error);
  assertStringIncludes(error.message, `Handout ${SHA_A} cannot be read from org/handout: Not Found`);
  assertStringIncludes(error.message, `--skip-handout ${SHA_A}`);
});

Deno.test("currentHandoutHashes: --skip-handout compares against the stored hash and does not fetch it", async () => {
  const fake = handoutFake();
  const { deps, computed, seeded } = handoutDeps(fake, { [SHA_A]: new Error("Not Found") });
  const { result } = await captureLogs(() =>
    currentHandoutHashes(fake.client, handoutParams({ apply: true, skipHandouts: [SHA_A] }), deps)
  );
  assertEquals([...result].sort(), [FRESH, "stale-under-old-globs"].sort());
  assertEquals(computed, [SHA_B]);
  assertEquals(seeded, []);
  await assertRejects(
    () => currentHandoutHashes(fake.client, handoutParams({ skipHandouts: ["c".repeat(40)] }), deps),
    Error,
    "not a recorded handout revision"
  );
});

// ---- candidates and run() (M1, L6) -----------------------------------------

Deno.test("loadCandidates: only push-direct rows whose sole rejection is empty_submission, oldest first", async () => {
  const fake = makeFakeSupabase({
    submissions: [
      rejected(5, 5, { repository: "org/b" }),
      rejected(1, 1),
      rejected(2, 2),
      sub({ id: 3, ordinal: 3 }),
      rejected(4, 4, { run_number: 1 }),
      rejected(6, 6, { assignment_id: 11 })
    ],
    errors: [
      emptyMarker(10, 1),
      emptyMarker(20, 2),
      emptyMarker(21, 2, "after_due_date"),
      emptyMarker(40, 4),
      emptyMarker(50, 5),
      emptyMarker(60, 6)
    ]
  });
  assertEquals(
    (await loadCandidates(fake.client, 10)).map((s) => s.id),
    [1, 5]
  );
  assertEquals(
    (await loadCandidates(fake.client, 10, "org/b")).map((s) => s.id),
    [5]
  );
  assertEquals(await loadCandidates(fake.client, 10, "org/missing"), []);
});

function assignmentFake(extra: Partial<Parameters<typeof makeFakeSupabase>[0]> = {}) {
  return makeFakeSupabase({
    submissions: [
      sub({ id: 1, ordinal: 1, repository: "org/a", is_active: true }),
      rejected(2, 2, { repository: "org/a" }),
      rejected(3, 1, { repository: "org/b", profile_id: "p2" })
    ],
    errors: [emptyMarker(20, 2), emptyMarker(30, 3)],
    handoutRows: [
      { id: 1, assignment_id: 10, sha: SHA_A, combined_hash: "stale-under-old-globs" },
      { id: 2, assignment_id: 10, sha: SHA_B, combined_hash: FRESH }
    ],
    autograder: [{ id: 10, config: { submissionFiles: { files: ["**/*.ts", "**/*.md"], testFiles: [] } } }],
    assignments: [
      { id: 10, template_repo: "org/handout", class_id: 1, git_provider: "github", permit_empty_submissions: false }
    ],
    ...extra
  });
}

async function runDeps(fake: ReturnType<typeof makeFakeSupabase>) {
  const zip = await makeZip(STUDENT_WORK);
  return {
    ...handoutDeps(fake).deps,
    cloneRepo: () => Promise.resolve(zip),
    branchHead: () => Promise.resolve(undefined)
  };
}

Deno.test("run (dry run): reports every submitter, writes nothing and exits 0", async () => {
  const fake = assignmentFake();
  const { result, lines } = await captureLogs(async () => run(fake.client, parseArgs(["10"]), await runDeps(fake)));
  assertEquals(result, 0);
  assertEquals(fake.log, []);
  assertEquals(fake.handoutRows[0].combined_hash, "stale-under-old-globs");
  assert(lines.some((l) => l.startsWith("DRY RUN: assignment 10, globs [**/*.ts, **/*.md], 1 handout hash(es)")));
  assert(lines.some((l) => l.includes("2 empty rejection(s) across 2 submitter(s)")));
  assert(lines.includes("  would set active #1 (1) -> #2 (2)"));
  assert(lines.includes("  would set active none -> #1 (3)"));
});

Deno.test("run --repo --apply: rewrites handout rows assignment-wide, recovers only that repository", async () => {
  const fake = assignmentFake();
  const { result, lines } = await captureLogs(async () =>
    run(fake.client, parseArgs(["10", "--repo", "org/a", "--apply"]), await runDeps(fake))
  );
  assertEquals(result, 0);
  assertEquals(fake.handoutRows[0].combined_hash, FRESH);
  assert(lines.some((l) => l.includes("rewrote stale hash") && l.includes("assignment-wide")));
  assertEquals(promotions(fake.log), ["promote:2:expected=1", "delete_markers:2"]);
  assertEquals(
    fake.errors.map((e) => e.submission_id),
    [3]
  );
  assertEquals(fake.submissions[2].is_empty_submission, true, "org/b was not touched");
});

Deno.test("run: a held submitter exits 1", async () => {
  const fake = assignmentFake({ reviews: [review(1, { released: true })] });
  const { result, lines } = await captureLogs(async () =>
    run(fake.client, parseArgs(["10", "--apply"]), await runDeps(fake))
  );
  assertEquals(result, 1);
  assert(lines.some((l) => l.startsWith("1 submitter(s) HELD")));
  assertEquals(
    fake.errors.map((e) => e.submission_id),
    [2],
    "org/a keeps its marker; org/b is settled"
  );
});

Deno.test(
  "run: refuses an assignment that permits empty submissions, or uses Forgejo, before writing (L6)",
  async () => {
    const permitted = assignmentFake({
      assignments: [
        { id: 10, template_repo: "org/handout", class_id: 1, git_provider: "github", permit_empty_submissions: true }
      ]
    });
    await assertRejects(
      async () => run(permitted.client, parseArgs(["10", "--apply"]), await runDeps(permitted)),
      Error,
      "permits empty submissions"
    );
    assertEquals(permitted.log, []);
    assertEquals(permitted.handoutRows[0].combined_hash, "stale-under-old-globs");

    const forgejo = assignmentFake({
      assignments: [
        { id: 10, template_repo: "org/handout", class_id: 1, git_provider: "forgejo", permit_empty_submissions: false }
      ]
    });
    await assertRejects(
      async () => run(forgejo.client, parseArgs(["10", "--apply"]), await runDeps(forgejo)),
      Error,
      "Forgejo"
    );
  }
);

Deno.test("exitCode: any failure or hold is 1", () => {
  assertEquals(exitCode({ ...emptyTally(), recovered: 3, still_empty: 1, would_recover: 2 }), 0);
  for (const key of ["error", "unknown", "too_large", "held"] as const) {
    assertEquals(exitCode({ ...emptyTally(), recovered: 1, [key]: 1 }), 1, key);
  }
});
