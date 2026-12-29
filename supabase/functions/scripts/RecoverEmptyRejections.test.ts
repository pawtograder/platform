/**
 * Unit tests for RecoverEmptyRejections.ts, against an in-memory stand-in for the Supabase client.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-env scripts/RecoverEmptyRejections.test.ts
 */
import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@^1";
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

const { classifyZip, parseArgs, processSubmitter, reconcileActive, recoverOne } = await import(
  "./RecoverEmptyRejections.ts"
);
type Submission = import("./RecoverEmptyRejections.ts").Submission;
type Outcome = import("./RecoverEmptyRejections.ts").Outcome;
type RecoverOneContext = import("./RecoverEmptyRejections.ts").RecoverOneContext;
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

function emptyTally(): Record<Outcome, number> {
  return { recovered: 0, would_recover: 0, still_empty: 0, unknown: 0, too_large: 0, error: 0 };
}

const HANDOUT = { "README.md": "# Starter\n" };
const STUDENT_WORK = { "README.md": "# Starter\n", "src/index.ts": "export const answer = 42;\n" };
const matcher = (p: string) => p.endsWith(".ts") || p.endsWith(".md");

type FakeSubmissionRow = {
  id: number;
  class_id: number;
  assignment_id: number;
  profile_id: string | null;
  assignment_group_id: number | null;
  repository: string;
  sha: string | null;
  ordinal: number;
  is_active: boolean;
  is_not_graded: boolean;
  is_staged: boolean;
  is_empty_submission: boolean;
  ingestion_pending: boolean;
  created_at: string;
};

type FakeErrorRow = { id: number; submission_id: number; data: { error_type?: string } };

type PromoteArgs = { p_submission_id: number; p_expected_active_submission_id?: number };

function sub(overrides: Partial<FakeSubmissionRow> & { id: number; ordinal: number }): FakeSubmissionRow {
  return {
    class_id: 1,
    assignment_id: 10,
    profile_id: "p1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: `sha${overrides.id}`,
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

function emptyMarker(id: number, submissionId: number): FakeErrorRow {
  return { id, submission_id: submissionId, data: { error_type: "empty_submission" } };
}

/**
 * Just enough of the PostgREST and Storage builders for the script and for staging's
 * ingestSubmissionFilesFromZip (no lease token, so plain inserts). `log` records the writes that
 * matter for ordering: files cleared, flag updates, promotions, marker deletes.
 */
function makeFakeSupabase(opts: {
  submissions: FakeSubmissionRow[];
  errors?: FakeErrorRow[];
  handoutHashes?: Set<string>;
  groupMemberships?: { assignment_id: number; profile_id: string; assignment_group_id: number }[];
  promote?: (args: PromoteArgs) => { data: string | null; error: { message: string } | null };
  failMarkerDelete?: boolean;
}) {
  const submissions = opts.submissions.map((s) => ({ ...s }));
  const errors = (opts.errors ?? []).map((e) => ({ ...e }));
  const handoutHashes = opts.handoutHashes ?? new Set<string>();
  const files: { id: number; submission_id: number; name: string; is_binary: boolean; storage_key: string | null }[] =
    [];
  const log: string[] = [];
  let nextFileId = 1;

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
      order: () => q,
      limit: () => q,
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
      in: (col: string, vals: unknown[]) => {
        f[`in:${col}`] = vals;
        return q;
      },
      range: (from: number, to: number) => {
        f.__range = [from, to];
        return q;
      },
      maybeSingle: () => Promise.resolve(run(f, "maybeSingle", patch)),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve()
          .then(() => run(f, mode, patch))
          .then(resolve, reject)
    };
    return q;
  }

  function page<T>(rows: T[], f: Record<string, unknown>) {
    const [from, to] = (f.__range as [number, number] | undefined) ?? [0, rows.length];
    return { data: rows.slice(from, to + 1), error: null };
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
    from(table: string) {
      switch (table) {
        case "assignment_groups_members":
          return query((f) => {
            const m = (opts.groupMemberships ?? []).find(
              (g) => g.assignment_id === f.assignment_id && g.profile_id === f.profile_id
            );
            return { data: m ? { assignment_group_id: m.assignment_group_id } : null, error: null };
          });
        case "assignment_handout_file_hashes":
          return query((f) => ({
            data: handoutHashes.has(String(f.combined_hash)) ? { id: 1 } : null,
            error: null
          }));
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
            const match = (x: (typeof files)[number]) =>
              (f.submission_id === undefined || x.submission_id === f.submission_id) &&
              (f.is_binary === undefined || x.is_binary === f.is_binary) &&
              (f["in:name"] === undefined || (f["in:name"] as string[]).includes(x.name));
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
            const rows = submissions
              .filter(
                (s) =>
                  (f.assignment_id === undefined || s.assignment_id === f.assignment_id) &&
                  (f.assignment_group_id === undefined || s.assignment_group_id === f.assignment_group_id) &&
                  (f.profile_id === undefined || s.profile_id === f.profile_id) &&
                  (f["is:assignment_group_id"] !== null || s.assignment_group_id === null)
              )
              .sort((a, b) => b.ordinal - a.ordinal || b.id - a.id);
            return page(rows, f);
          });
        default:
          throw new Error(`Unexpected table ${table}`);
      }
    }
  };

  return { client: client as unknown as Client, submissions, errors, files, log };
}

function ctx(apply: boolean, zips: Record<string, Buffer>, handoutHashes = new Set<string>()): RecoverOneContext {
  return {
    assignmentId: 10,
    matcher,
    handoutHashes,
    apply,
    cloneRepo: (_repo: string, sha: string) => Promise.resolve(zips[sha])
  };
}

function asSubmission(row: FakeSubmissionRow): Submission {
  return row as unknown as Submission;
}

// ---- parseArgs -------------------------------------------------------------

Deno.test("parseArgs: dry run by default; --apply and --repo in either form", () => {
  assertEquals(parseArgs(["42"]), { assignmentId: 42, apply: false });
  assertEquals(parseArgs(["42", "--apply", "--repo", "org/repo"]), {
    assignmentId: 42,
    apply: true,
    repo: "org/repo"
  });
  assertEquals(parseArgs(["--repo=org/repo", "42"]), { assignmentId: 42, apply: false, repo: "org/repo" });
});

Deno.test("parseArgs: a bad --repo or assignment id fails instead of widening the run", () => {
  assertThrows(() => parseArgs(["42", "--apply", "--repo"]), Error, "non-empty");
  assertThrows(() => parseArgs(["42", "--repo="]), Error, "non-empty");
  assertThrows(() => parseArgs(["42", "--repo", "--apply"]), Error, "non-empty");
  assertThrows(() => parseArgs(["42", "--repo", "a/b", "--repo", "c/d"]), Error, "Duplicate");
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
  // Flag already cleared, as an interrupted run would leave it before the globs changed again.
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

Deno.test("recoverOne: refuses a row a webhook delivery is still working on", async () => {
  const fake = makeFakeSupabase({ submissions: [rejected(1, 1, { ingestion_pending: true })] });
  await assertRejects(
    () => recoverOne(fake.client, asSubmission(fake.submissions[0]), ctx(true, {})),
    Error,
    "ingestion_pending"
  );
  assertEquals(fake.log, []);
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
  assertEquals(tally.recovered, 2);
  assertEquals(tally.error, 0);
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

  // Rerun from the state the failed run left behind.
  const rerun = makeFakeSupabase({ submissions: fake.submissions, errors: fake.errors });
  const tally2 = emptyTally();
  await processSubmitter(rerun.client, [asSubmission(rerun.submissions[1])], ctx(true, { sha2: zip }), tally2);
  assertEquals(tally2, { ...emptyTally(), recovered: 1 });
  assertEquals(rerun.submissions.find((s) => s.is_active)?.id, 2);
  assertEquals(rerun.errors.length, 0);
  assertEquals(rerun.files.filter((f) => f.submission_id === 2).length, 2);
});

Deno.test("processSubmitter: a failed marker delete is an error, and a rerun converges", async () => {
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

  // The rerun re-ingests the already active row and finds it active already.
  const rerun = makeFakeSupabase({ submissions: fake.submissions, errors: fake.errors });
  const tally2 = emptyTally();
  await processSubmitter(rerun.client, [asSubmission(rerun.submissions[0])], ctx(true, { sha2: zip }), tally2);
  assertEquals(tally2, { ...emptyTally(), recovered: 1 });
  assertEquals(rerun.errors.length, 0);
  assertEquals(rerun.files.length, 2);
  assertEquals(rerun.log.filter((l) => l.startsWith("promote")).length, 0);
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
  assertEquals(
    fake.log.filter((l) => l.startsWith("promote") || l.startsWith("delete_markers")),
    []
  );
  assertEquals(fake.errors.length, 2);
});

Deno.test("processSubmitter (dry run): reports the swap it would make and writes nothing", async () => {
  const fake = makeFakeSupabase({
    submissions: [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2)],
    errors: [emptyMarker(20, 2)]
  });
  const tally = emptyTally();
  await processSubmitter(
    fake.client,
    [asSubmission(fake.submissions[1])],
    ctx(false, { sha2: await makeZip(STUDENT_WORK) }),
    tally
  );
  assertEquals(tally.would_recover, 1);
  assertEquals(fake.log, []);
  assertEquals(fake.submissions[0].is_active, true);
});

// ---- reconcileActive -------------------------------------------------------

Deno.test("reconcileActive: a recovered push replaces a fileless grade-anyway stub", async () => {
  const fake = makeFakeSupabase({
    submissions: [
      rejected(2, 2, { is_empty_submission: false }),
      sub({ id: 9, ordinal: 3, sha: null, is_active: true })
    ],
    errors: [emptyMarker(20, 2)]
  });
  const msg = await reconcileActive(fake.client, 10, asSubmission(fake.submissions[0]), true, new Set([2]));
  assertEquals(msg, "set active #3 (9, manual stub) -> #2 (2)");
  assertEquals(fake.log, ["promote:2:expected=9"]);
});

Deno.test(
  "reconcileActive: keeps an active accepted push when the newest gradeable push was not recovered",
  async () => {
    // Student pushed #1 and #3 (accepted) and force-pushed back to #1; #2 is an older rejection.
    const fake = makeFakeSupabase({
      submissions: [
        sub({ id: 1, ordinal: 1, is_active: true }),
        rejected(2, 2, { is_empty_submission: false }),
        sub({ id: 3, ordinal: 3 })
      ],
      errors: [emptyMarker(20, 2)]
    });
    const msg = await reconcileActive(fake.client, 10, asSubmission(fake.submissions[1]), true, new Set([2]));
    assertEquals(msg, "active stays #1 (1) (newest gradeable push #3 (3) was not recovered)");
    assertEquals(fake.log, []);
  }
);

Deno.test("reconcileActive: skips staged previews and still-rejected rows when choosing", async () => {
  const fake = makeFakeSupabase({
    submissions: [
      rejected(2, 2, { is_empty_submission: false }),
      rejected(3, 3),
      sub({ id: 4, ordinal: 4, is_staged: true })
    ],
    errors: [emptyMarker(20, 2), emptyMarker(30, 3)]
  });
  const msg = await reconcileActive(fake.client, 10, asSubmission(fake.submissions[0]), false, new Set([2]));
  assertEquals(msg, "would set active none -> #2 (2)");
});

Deno.test("reconcileActive: superseded is left alone; not_promotable is an error", async () => {
  const rows = [sub({ id: 1, ordinal: 1, is_active: true }), rejected(2, 2, { is_empty_submission: false })];
  const superseded = makeFakeSupabase({ submissions: rows, promote: () => ({ data: "superseded", error: null }) });
  assertEquals(
    await reconcileActive(superseded.client, 10, asSubmission(rows[1]), true, new Set([2])),
    "skipped active #1 (1) -> #2 (2): the active submission changed during the run; left as is"
  );
  const refused = makeFakeSupabase({ submissions: rows, promote: () => ({ data: "not_promotable", error: null }) });
  await assertRejects(
    () => reconcileActive(refused.client, 10, asSubmission(rows[1]), true, new Set([2])),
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
    () => reconcileActive(fake.client, 10, asSubmission(fake.submissions[0]), true, new Set([2])),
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
  assertEquals(
    await reconcileActive(fake.client, 10, asSubmission(fake.submissions[0]), true, new Set([2])),
    "skipped individual activation (student is now in group 77)"
  );
  assertEquals(fake.log, []);
});
