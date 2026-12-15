/**
 * Unit tests for RecoverEmptyRejections.ts.
 *
 * Run from supabase/functions:
 *   deno test --allow-env scripts/RecoverEmptyRejections.test.ts
 */
import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@^1";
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

const { parseArgs, processSubmitter, reconcileActive, recoverOne } = await import("./RecoverEmptyRejections.ts");
type Submission = import("./RecoverEmptyRejections.ts").Submission;
type Outcome = import("./RecoverEmptyRejections.ts").Outcome;

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function combinedHash(fileHashes: Record<string, string>): string {
  const input = Object.keys(fileHashes)
    .sort()
    .map((n) => `${n}\0${fileHashes[n]}\n`)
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
  is_empty_submission: boolean;
  ingestion_pending: boolean;
  created_at: string;
};

type FakeErrorRow = {
  id: number;
  submission_id: number;
  data: { error_type?: string };
};

type RpcCall = {
  fn: string;
  args: Record<string, unknown>;
};

function makeFakeSupabase(opts: {
  submissions: FakeSubmissionRow[];
  errors?: FakeErrorRow[];
  handoutHashes?: Set<string>;
  groupMemberships?: { assignment_id: number; profile_id: string; assignment_group_id: number }[];
  promoteHandler?: (args: { p_submission_id: number; p_expected_active_submission_id?: number }) => {
    data: string | null;
    error: { message: string; code?: string } | null;
  };
  failMarkerDelete?: boolean;
}) {
  const submissions = opts.submissions.map((s) => ({ ...s }));
  const errors = (opts.errors ?? []).map((e) => ({ ...e }));
  const handoutHashes = opts.handoutHashes ?? new Set<string>();
  const groupMemberships = opts.groupMemberships ?? [];
  const submissionFiles: {
    id: number;
    submission_id: number;
    name: string;
    is_binary: boolean;
    storage_key: string | null;
  }[] = [];
  const rpcCalls: RpcCall[] = [];
  const operationLog: string[] = [];
  let nextFileId = 1;

  const client = {
    storage: {
      from() {
        return {
          upload: () => Promise.resolve({ error: null }),
          remove: () => Promise.resolve({ error: null })
        };
      }
    },
    rpc(fn: string, args: Record<string, unknown>) {
      rpcCalls.push({ fn, args });
      operationLog.push(`rpc:${fn}:${args.p_submission_id}:${args.p_expected_active_submission_id ?? "null"}`);
      if (fn !== "submission_promote_to_active") {
        return Promise.resolve({ data: null, error: { message: `unexpected rpc ${fn}` } });
      }
      if (opts.promoteHandler) {
        return Promise.resolve(
          opts.promoteHandler(args as { p_submission_id: number; p_expected_active_submission_id?: number })
        );
      }
      const targetId = args.p_submission_id as number;
      const expectedId = args.p_expected_active_submission_id as number | undefined;
      const target = submissions.find((s) => s.id === targetId);
      if (!target || target.is_not_graded || target.ingestion_pending) {
        return Promise.resolve({ data: "not_promotable", error: null });
      }
      if (target.is_active) {
        return Promise.resolve({ data: "already_active", error: null });
      }
      const activeOther = submissions.find(
        (s) =>
          s.assignment_id === target.assignment_id &&
          s.is_active &&
          s.id !== target.id &&
          (target.assignment_group_id !== null
            ? s.assignment_group_id === target.assignment_group_id
            : s.assignment_group_id === null && s.profile_id === target.profile_id)
      );
      if (expectedId !== undefined && activeOther && activeOther.id !== expectedId) {
        return Promise.resolve({ data: "superseded", error: null });
      }
      if (activeOther) activeOther.is_active = false;
      target.is_active = true;
      return Promise.resolve({ data: "promoted", error: null });
    },
    from(table: string) {
      if (table === "assignment_groups_members") {
        const filters: Record<string, unknown> = {};
        const q = {
          select() {
            return q;
          },
          eq(col: string, val: unknown) {
            filters[col] = val;
            return q;
          },
          limit() {
            return q;
          },
          maybeSingle() {
            const match = groupMemberships.find(
              (m) => m.assignment_id === filters.assignment_id && m.profile_id === filters.profile_id
            );
            return Promise.resolve({
              data: match ? { assignment_group_id: match.assignment_group_id } : null,
              error: null
            });
          }
        };
        return q;
      }

      if (table === "assignment_handout_file_hashes") {
        const filters: Record<string, unknown> = {};
        const q = {
          select() {
            return q;
          },
          eq(col: string, val: unknown) {
            filters[col] = val;
            return q;
          },
          limit() {
            return q;
          },
          maybeSingle() {
            const matched = handoutHashes.has(String(filters.combined_hash ?? ""));
            return Promise.resolve({ data: matched ? { id: 1 } : null, error: null });
          }
        };
        return q;
      }

      if (table === "submission_files") {
        let mode: "select" | "delete" | "insert" = "select";
        const filters: Record<string, unknown> = {};
        const q = {
          select() {
            mode = "select";
            return q;
          },
          delete() {
            mode = "delete";
            return q;
          },
          insert(row: { submission_id: number; name: string; is_binary: boolean; storage_key?: string | null }) {
            mode = "insert";
            submissionFiles.push({
              id: nextFileId++,
              submission_id: row.submission_id,
              name: row.name,
              is_binary: row.is_binary,
              storage_key: row.storage_key ?? null
            });
            return Promise.resolve({ error: null });
          },
          eq(col: string, val: unknown) {
            filters[col] = val;
            return q;
          },
          in(col: string, vals: unknown[]) {
            filters[`in:${col}`] = vals;
            return q;
          },
          order() {
            return q;
          },
          range(from: number, to: number) {
            const rows = submissionFiles.filter(
              (f) =>
                (filters.submission_id === undefined || f.submission_id === filters.submission_id) &&
                (filters.is_binary === undefined || f.is_binary === filters.is_binary)
            );
            return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
          },
          then(resolve: (v: { error: null }) => void) {
            if (mode === "delete") {
              for (let i = submissionFiles.length - 1; i >= 0; i--) {
                const f = submissionFiles[i];
                if (filters.submission_id !== undefined && f.submission_id !== filters.submission_id) continue;
                const inNames = filters["in:name"] as string[] | undefined;
                if (inNames && !inNames.includes(f.name)) continue;
                submissionFiles.splice(i, 1);
              }
            }
            return Promise.resolve({ error: null }).then(resolve);
          }
        };
        return q;
      }

      if (table === "workflow_run_error") {
        let mode: "select" | "delete" = "select";
        const filters: Record<string, unknown> = {};
        const q = {
          select() {
            mode = "select";
            return q;
          },
          delete() {
            mode = "delete";
            return q;
          },
          eq(col: string, val: unknown) {
            filters[col] = val;
            return q;
          },
          in(col: string, vals: unknown[]) {
            filters[`in:${col}`] = vals;
            return q;
          },
          order() {
            return q;
          },
          range(from: number, to: number) {
            const inIds = filters["in:submission_id"] as number[] | undefined;
            const rows = errors.filter((e) => !inIds || inIds.includes(e.submission_id));
            return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
          },
          then(resolve: (v: { error: { message: string } | null }) => void) {
            if (mode === "delete") {
              const inIds = filters["in:submission_id"] as number[] | undefined;
              const eqId = filters.submission_id as number | undefined;
              const targetIds = inIds ?? (eqId !== undefined ? [eqId] : []);
              operationLog.push(`delete_markers:${targetIds.join(",")}`);
              if (opts.failMarkerDelete) {
                return Promise.resolve({ error: { message: "marker delete failed" } }).then(resolve);
              }
              const errType = filters["data->>error_type"] as string | undefined;
              for (let i = errors.length - 1; i >= 0; i--) {
                const e = errors[i];
                if (!targetIds.includes(e.submission_id)) continue;
                if (errType && e.data.error_type !== errType) continue;
                errors.splice(i, 1);
              }
            }
            return Promise.resolve({ error: null }).then(resolve);
          }
        };
        return q;
      }

      if (table === "submissions") {
        let mode: "select" | "update" = "select";
        let patch: Record<string, unknown> = {};
        const filters: Record<string, unknown> = {};
        const orders: { col: string; ascending: boolean }[] = [];
        const q = {
          select() {
            mode = "select";
            return q;
          },
          update(p: Record<string, unknown>) {
            mode = "update";
            patch = p;
            return q;
          },
          eq(col: string, val: unknown) {
            filters[col] = val;
            return q;
          },
          is(col: string, val: unknown) {
            filters[`is:${col}`] = val;
            return q;
          },
          order(col: string, o?: { ascending?: boolean }) {
            orders.push({ col, ascending: o?.ascending ?? true });
            return q;
          },
          range(from: number, to: number) {
            const rows = submissions
              .filter((s) => {
                if (filters.assignment_id !== undefined && s.assignment_id !== filters.assignment_id) return false;
                if (
                  filters.assignment_group_id !== undefined &&
                  s.assignment_group_id !== filters.assignment_group_id
                ) {
                  return false;
                }
                if (filters.profile_id !== undefined && s.profile_id !== filters.profile_id) return false;
                if (filters["is:assignment_group_id"] === null && s.assignment_group_id !== null) return false;
                return true;
              })
              .sort((a, b) => {
                for (const { col, ascending } of orders) {
                  const av = (a as Record<string, unknown>)[col] as number;
                  const bv = (b as Record<string, unknown>)[col] as number;
                  if (av !== bv) return ascending ? av - bv : bv - av;
                }
                return 0;
              });
            return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
          },
          then(resolve: (v: { error: null }) => void) {
            if (mode === "update") {
              const id = filters.id as number;
              const row = submissions.find((s) => s.id === id);
              if (row) Object.assign(row, patch);
              operationLog.push(`update_sub:${id}:${JSON.stringify(patch)}`);
            }
            return Promise.resolve({ error: null }).then(resolve);
          }
        };
        return q;
      }

      throw new Error(`Unexpected table ${table}`);
    }
  };

  return {
    // deno-lint-ignore no-explicit-any
    client: client as any,
    submissions,
    errors,
    submissionFiles,
    rpcCalls,
    operationLog
  };
}

// ---- parseArgs -----------------------------------------------------------

Deno.test("parseArgs: accepts valid combinations", () => {
  assertEquals(parseArgs(["42"]), { assignmentId: 42, apply: false });
  assertEquals(parseArgs(["42", "--apply"]), { assignmentId: 42, apply: true });
  assertEquals(parseArgs(["42", "--repo", "org/student-repo", "--apply"]), {
    assignmentId: 42,
    apply: true,
    repo: "org/student-repo"
  });
  assertEquals(parseArgs(["--repo=org/student-repo", "42"]), {
    assignmentId: 42,
    apply: false,
    repo: "org/student-repo"
  });
});

Deno.test("parseArgs: fails closed when --repo operand is missing, empty, flag-like, or duplicated", () => {
  assertThrows(() => parseArgs(["42", "--apply", "--repo"]), Error, "--repo requires");
  assertThrows(() => parseArgs(["42", "--repo", "--apply"]), Error, "--repo requires");
  assertThrows(() => parseArgs(["42", "--repo", ""]), Error, "--repo requires");
  assertThrows(() => parseArgs(["42", "--repo="]), Error, "--repo requires");
  assertThrows(() => parseArgs(["42", "--repo", "org/a", "--repo", "org/b"]), Error, "Duplicate --repo");
  assertThrows(() => parseArgs(["0"]), Error, "Invalid assignment_id");
  assertThrows(() => parseArgs(["--apply"]), Error, "Usage:");
});

// ---- Dry-run size limits -------------------------------------------------

Deno.test("recoverOne (dry-run): reports too_large when zip exceeds ingestion size limits", async () => {
  const { client } = makeFakeSupabase({ submissions: [] });
  const zipBuf = await makeZip({
    "src/app.ts": "console.log('hi');\n",
    "unmatched.bin": new Uint8Array(200)
  });
  const sub: Submission = {
    id: 101,
    class_id: 1,
    profile_id: "p-1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: "abcdef1234567",
    ordinal: 1,
    is_active: false,
    is_not_graded: false,
    created_at: "2026-09-30T00:00:00Z"
  };

  const tooLargeOutcome = await recoverOne(client, sub, {
    assignmentId: 7,
    matcher: (p) => p.endsWith(".ts"),
    handoutHashes: new Set(),
    apply: false,
    cloneRepo: () => Promise.resolve(zipBuf),
    zipLimits: { maxFileBytes: 100 }
  });
  assertEquals(tooLargeOutcome, "too_large");

  const okOutcome = await recoverOne(client, sub, {
    assignmentId: 7,
    matcher: (p) => p.endsWith(".ts"),
    handoutHashes: new Set(),
    apply: false,
    cloneRepo: () => Promise.resolve(zipBuf),
    zipLimits: { maxFileBytes: 1024 }
  });
  assertEquals(okOutcome, "would_recover");

  const handoutHash = combinedHash({
    "src/app.ts": sha256Hex(Buffer.from("console.log('hi');\n", "utf-8"))
  });
  const emptyOutcome = await recoverOne(client, sub, {
    assignmentId: 7,
    matcher: (p) => p.endsWith(".ts"),
    handoutHashes: new Set([handoutHash]),
    apply: false,
    cloneRepo: () => Promise.resolve(zipBuf),
    zipLimits: { maxFileBytes: 1024 }
  });
  assertEquals(emptyOutcome, "still_empty");
});

// ---- P1: Preserve activation work for retries ----------------------------

Deno.test(
  "processSubmitter: deletes empty_submission markers ONLY after submission_promote_to_active succeeds",
  async () => {
    const subRow: FakeSubmissionRow = {
      id: 202,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "1111111abcdef",
      ordinal: 2,
      is_active: false,
      is_not_graded: false,
      is_empty_submission: true,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const oldActive: FakeSubmissionRow = {
      ...subRow,
      id: 201,
      sha: "0000000abcdef",
      ordinal: 1,
      is_active: true,
      is_empty_submission: false
    };
    const fake = makeFakeSupabase({
      submissions: [oldActive, subRow],
      errors: [{ id: 1, submission_id: 202, data: { error_type: "empty_submission" } }]
    });
    const zipBuf = await makeZip({ "src/main.ts": "export const ok = true;\n" });
    const tally = emptyTally();

    await processSubmitter(
      fake.client,
      [subRow],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipBuf)
      },
      tally
    );

    assertEquals(tally.recovered, 1);
    assertEquals(tally.error, 0);
    // RPC happened BEFORE marker deletion, passing expected active id = 201.
    const rpcIdx = fake.operationLog.indexOf("rpc:submission_promote_to_active:202:201");
    const delIdx = fake.operationLog.indexOf("delete_markers:202");
    assertEquals(rpcIdx >= 0, true);
    assertEquals(delIdx > rpcIdx, true);
    assertEquals(fake.errors.length, 0);
    assertEquals(fake.submissions.find((s) => s.id === 202)?.is_active, true);
    assertEquals(fake.submissions.find((s) => s.id === 201)?.is_active, false);
  }
);

Deno.test("processSubmitter: retains empty_submission markers when activation fails transiently", async () => {
  const subRow: FakeSubmissionRow = {
    id: 302,
    class_id: 1,
    assignment_id: 7,
    profile_id: "p-1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: "2222222abcdef",
    ordinal: 1,
    is_active: false,
    is_not_graded: false,
    is_empty_submission: true,
    ingestion_pending: false,
    created_at: "2026-09-30T00:00:00Z"
  };
  const fake = makeFakeSupabase({
    submissions: [subRow],
    errors: [{ id: 1, submission_id: 302, data: { error_type: "empty_submission" } }],
    promoteHandler: () => ({ data: null, error: { message: "transient connection reset" } })
  });
  const zipBuf = await makeZip({ "src/main.ts": "export const ok = true;\n" });
  const tally = emptyTally();

  await processSubmitter(
    fake.client,
    [subRow],
    {
      assignmentId: 7,
      matcher: (p) => p.endsWith(".ts"),
      handoutHashes: new Set(),
      apply: true,
      cloneRepo: () => Promise.resolve(zipBuf)
    },
    tally
  );

  assertEquals(tally.recovered, 1);
  assertEquals(tally.error, 1);
  // Marker MUST still exist so a rerun discovers and activates 302.
  assertEquals(fake.errors.length, 1);
  assertEquals(fake.errors[0].submission_id, 302);
  // When nothing was active, conditional RPC required empty slot (expected = desired.id).
  assertEquals(fake.rpcCalls, [
    {
      fn: "submission_promote_to_active",
      args: { p_submission_id: 302, p_expected_active_submission_id: 302 }
    }
  ]);
});

Deno.test("processSubmitter: defers activation and marker cleanup if any push for the submitter errors", async () => {
  const sub1: FakeSubmissionRow = {
    id: 401,
    class_id: 1,
    assignment_id: 7,
    profile_id: "p-1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: "aaaaaaa111111",
    ordinal: 1,
    is_active: false,
    is_not_graded: false,
    is_empty_submission: true,
    ingestion_pending: false,
    created_at: "2026-09-30T00:00:00Z"
  };
  const sub2: FakeSubmissionRow = { ...sub1, id: 402, sha: "bbbbbbb222222", ordinal: 2 };
  const fake = makeFakeSupabase({
    submissions: [sub1, sub2],
    errors: [
      { id: 1, submission_id: 401, data: { error_type: "empty_submission" } },
      { id: 2, submission_id: 402, data: { error_type: "empty_submission" } }
    ]
  });
  const zipBuf = await makeZip({ "src/main.ts": "export const ok = true;\n" });
  const tally = emptyTally();

  await processSubmitter(
    fake.client,
    [sub1, sub2],
    {
      assignmentId: 7,
      matcher: (p) => p.endsWith(".ts"),
      handoutHashes: new Set(),
      apply: true,
      cloneRepo: (_repo, sha) => (sha === sub2.sha ? Promise.reject(new Error("GitHub 502")) : Promise.resolve(zipBuf))
    },
    tally
  );

  assertEquals(tally.recovered, 1);
  assertEquals(tally.error, 1);
  assertEquals(fake.rpcCalls.length, 0);
  assertEquals(fake.errors.length, 2);
});

// ---- P2: Concurrent activation ('superseded') & ingestion_pending --------

Deno.test("reconcileActive: respects superseded status and skips ingestion_pending rows", async () => {
  const pendingNewer: FakeSubmissionRow = {
    id: 503,
    class_id: 1,
    assignment_id: 7,
    profile_id: "p-1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: "ccccccc333333",
    ordinal: 3,
    is_active: false,
    is_not_graded: false,
    is_empty_submission: false,
    ingestion_pending: true,
    created_at: "2026-09-30T00:02:00Z"
  };
  const recovered: FakeSubmissionRow = {
    ...pendingNewer,
    id: 502,
    sha: "bbbbbbb222222",
    ordinal: 2,
    ingestion_pending: false,
    is_empty_submission: true
  };
  const fake = makeFakeSupabase({
    submissions: [pendingNewer, recovered],
    errors: [{ id: 1, submission_id: 502, data: { error_type: "empty_submission" } }],
    promoteHandler: () => ({ data: "superseded", error: null })
  });
  const zipBuf = await makeZip({ "src/main.ts": "export const ok = true;\n" });
  const tally = emptyTally();

  await processSubmitter(
    fake.client,
    [recovered],
    {
      assignmentId: 7,
      matcher: (p) => p.endsWith(".ts"),
      handoutHashes: new Set(),
      apply: true,
      cloneRepo: () => Promise.resolve(zipBuf)
    },
    tally
  );

  assertEquals(tally.recovered, 1);
  assertEquals(tally.error, 0);
  // Picked 502 (skipping ingestion_pending 503) and passed conditional expected id = 502.
  assertEquals(fake.rpcCalls, [
    {
      fn: "submission_promote_to_active",
      args: { p_submission_id: 502, p_expected_active_submission_id: 502 }
    }
  ]);
  // Superseded is non-fatal: marker on recovered historical row 502 is still cleaned up.
  assertEquals(fake.errors.length, 0);
});

Deno.test("reconcileActive: throws when submission_promote_to_active returns not_promotable", async () => {
  const row: FakeSubmissionRow = {
    id: 601,
    class_id: 1,
    assignment_id: 7,
    profile_id: "p-1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: "aaaaaaa111111",
    ordinal: 1,
    is_active: false,
    is_not_graded: false,
    is_empty_submission: false,
    ingestion_pending: false,
    created_at: "2026-09-30T00:00:00Z"
  };
  const fake = makeFakeSupabase({
    submissions: [row],
    promoteHandler: () => ({ data: "not_promotable", error: null })
  });

  await assertRejects(
    () => reconcileActive(fake.client, 7, row, true, new Set([601])),
    Error,
    "set active refused (not_promotable)"
  );
});

// ---- P2: Skip individual activation after a group transition -------------

Deno.test("processSubmitter: skips individual activation when student is now in an assignment group", async () => {
  const indiv: FakeSubmissionRow = {
    id: 701,
    class_id: 1,
    assignment_id: 7,
    profile_id: "p-in-group",
    assignment_group_id: null,
    repository: "org/indiv-repo",
    sha: "ddddddd444444",
    ordinal: 1,
    is_active: false,
    is_not_graded: false,
    is_empty_submission: true,
    ingestion_pending: false,
    created_at: "2026-09-30T00:00:00Z"
  };
  const fake = makeFakeSupabase({
    submissions: [indiv],
    errors: [{ id: 1, submission_id: 701, data: { error_type: "empty_submission" } }],
    groupMemberships: [{ assignment_id: 7, profile_id: "p-in-group", assignment_group_id: 99 }]
  });
  const zipBuf = await makeZip({ "src/main.ts": "export const ok = true;\n" });
  const tally = emptyTally();

  await processSubmitter(
    fake.client,
    [indiv],
    {
      assignmentId: 7,
      matcher: (p) => p.endsWith(".ts"),
      handoutHashes: new Set(),
      apply: true,
      cloneRepo: () => Promise.resolve(zipBuf)
    },
    tally
  );

  assertEquals(tally.recovered, 1);
  assertEquals(tally.error, 0);
  assertEquals(fake.rpcCalls.length, 0);
  // Historical submission is recovered and its error marker cleared cleanly.
  assertEquals(fake.errors.length, 0);
  assertEquals(fake.submissions[0].is_active, false);
});

Deno.test("reconcileActive: handles concurrent 23514 group-transition error gracefully", async () => {
  const indiv: FakeSubmissionRow = {
    id: 702,
    class_id: 1,
    assignment_id: 7,
    profile_id: "p-joining",
    assignment_group_id: null,
    repository: "org/indiv-repo",
    sha: "eeeeeee555555",
    ordinal: 1,
    is_active: false,
    is_not_graded: false,
    is_empty_submission: false,
    ingestion_pending: false,
    created_at: "2026-09-30T00:00:00Z"
  };
  const fake = makeFakeSupabase({
    submissions: [indiv],
    promoteHandler: () => ({
      data: null,
      error: { message: "Cannot activate individual submission: student is in an assignment group", code: "23514" }
    })
  });

  const msg = await reconcileActive(fake.client, 7, indiv, true, new Set([702]));
  assertEquals(msg, "skipped individual activation (student joined a group concurrently)");
});
