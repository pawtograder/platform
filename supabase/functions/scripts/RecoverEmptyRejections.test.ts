/**
 * Unit tests for RecoverEmptyRejections.ts.
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-env scripts/RecoverEmptyRejections.test.ts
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

const { classifyCandidateMarker, parseArgs, processSubmitter, reconcileActive, recoverOne, RECOVERY_CLAIM_STALE_MS } =
  await import("./RecoverEmptyRejections.ts");
const { EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE, EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE } = await import(
  "../_shared/PushDirectSubmission.ts"
);
type Submission = import("./RecoverEmptyRejections.ts").Submission;
type Outcome = import("./RecoverEmptyRejections.ts").Outcome;
type CandidateMarkerInfo = import("./RecoverEmptyRejections.ts").CandidateMarkerInfo;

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
  id: string;
  submission_id: number;
  is_private?: boolean;
  data: Record<string, unknown>;
};

type RpcCall = {
  fn: string;
  args: Record<string, unknown>;
};

function makeFakeSupabase(opts: {
  submissions: FakeSubmissionRow[];
  errors?: FakeErrorRow[];
  submissionFiles?: {
    id: number;
    submission_id: number;
    name: string;
    is_binary: boolean;
    storage_key: string | null;
  }[];
  handoutHashes?: Set<string>;
  failHandoutLookup?: boolean;
  failSecondFileInsert?: (onBeforeFail?: () => void) => boolean;
  onSecondFileInsertFail?: () => void;
  failNextMarkerUpdate?: () => void;
  groupMemberships?: { assignment_id: number; profile_id: string; assignment_group_id: number }[];
  promoteHandler?: (args: { p_submission_id: number; p_expected_active_submission_id?: number }) => {
    data: string | null;
    error: { message: string; code?: string } | null;
  };
  failMarkerDelete?: boolean;
}) {
  const submissions = opts.submissions.map((s) => ({ ...s }));
  const errors = (opts.errors ?? []).map((e) => ({ is_private: false, ...e, data: { ...e.data } }));
  const handoutHashes = opts.handoutHashes ?? new Set<string>();
  const groupMemberships = opts.groupMemberships ?? [];
  const submissionFiles = (opts.submissionFiles ?? []).map((f) => ({ ...f }));
  const rpcCalls: RpcCall[] = [];
  const operationLog: string[] = [];
  let nextFileId = submissionFiles.reduce((max, f) => Math.max(max, f.id), 0) + 1;
  let fileInsertCount = 0;

  function matchesGeneric(
    row: Record<string, unknown>,
    eqFilters: [string, unknown][],
    isFilters: [string, unknown][],
    inFilters: [string, unknown[]][]
  ): boolean {
    for (const [col, val] of eqFilters) {
      if (col.includes("->>")) {
        const [jsonCol, key] = col.split("->>");
        const obj = (row[jsonCol] ?? {}) as Record<string, unknown>;
        if (obj[key] === undefined || obj[key] === null || String(obj[key]) !== String(val)) return false;
      } else if (row[col] !== val) {
        return false;
      }
    }
    for (const [col, val] of isFilters) {
      if (col.includes("->>")) {
        const [jsonCol, key] = col.split("->>");
        const obj = (row[jsonCol] ?? {}) as Record<string, unknown>;
        if (val === null && obj[key] !== undefined && obj[key] !== null) return false;
      } else if (val === null && row[col] !== null && row[col] !== undefined) {
        return false;
      }
    }
    for (const [col, vals] of inFilters) {
      if (!vals.includes(row[col])) return false;
    }
    return true;
  }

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
            if (opts.failHandoutLookup) {
              return Promise.resolve({ data: null, error: { message: "statement timeout" } });
            }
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
            fileInsertCount++;
            if (fileInsertCount === 2 && opts.failSecondFileInsert?.()) {
              opts.onSecondFileInsertFail?.();
              return Promise.resolve({ error: { message: "transient DB insert error" } });
            }
            operationLog.push(`insert_file:${row.submission_id}:${row.name}`);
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
              operationLog.push(`delete_files:${filters.submission_id}`);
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
        let mode: "select" | "delete" | "update" = "select";
        let patch: Record<string, unknown> = {};
        const eqFilters: [string, unknown][] = [];
        const isFilters: [string, unknown][] = [];
        const inFilters: [string, unknown[]][] = [];
        const applyUpdate = () => {
          opts.failNextMarkerUpdate?.();
          const matched = errors.filter((e) =>
            matchesGeneric(e as unknown as Record<string, unknown>, eqFilters, isFilters, inFilters)
          );
          for (const row of matched) {
            Object.assign(row, patch);
            operationLog.push(
              `update_marker:${row.submission_id}:${(row.data as { error_type?: string }).error_type}:private=${row.is_private}`
            );
          }
          return matched;
        };
        const q = {
          select() {
            if (mode === "update") {
              const matched = applyUpdate();
              return Promise.resolve({ data: matched.map((r) => ({ id: r.id })), error: null });
            }
            mode = "select";
            return q;
          },
          delete() {
            mode = "delete";
            return q;
          },
          update(p: Record<string, unknown>) {
            mode = "update";
            patch = p;
            return q;
          },
          eq(col: string, val: unknown) {
            eqFilters.push([col, val]);
            return q;
          },
          is(col: string, val: unknown) {
            isFilters.push([col, val]);
            return q;
          },
          in(col: string, vals: unknown[]) {
            inFilters.push([col, vals]);
            return q;
          },
          order() {
            return q;
          },
          limit(n: number) {
            const rows = errors.filter((e) =>
              matchesGeneric(e as unknown as Record<string, unknown>, eqFilters, isFilters, inFilters)
            );
            return Promise.resolve({ data: rows.slice(0, n), error: null });
          },
          range(from: number, to: number) {
            const rows = errors.filter((e) =>
              matchesGeneric(e as unknown as Record<string, unknown>, eqFilters, isFilters, inFilters)
            );
            return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
          },
          then(resolve: (v: { error: { message: string } | null }) => void) {
            if (mode === "update") {
              applyUpdate();
              return Promise.resolve({ error: null }).then(resolve);
            }
            if (mode === "delete") {
              const inIds = inFilters.find(([c]) => c === "submission_id")?.[1] as number[] | undefined;
              const eqId = eqFilters.find(([c]) => c === "submission_id")?.[1] as number | undefined;
              const targetIds = inIds ?? (eqId !== undefined ? [eqId] : []);
              const errType = eqFilters.find(([c]) => c === "data->>error_type")?.[1] as string | undefined;
              operationLog.push(`delete_markers:${targetIds.join(",")}:${errType ?? "*"}`);
              if (opts.failMarkerDelete) {
                return Promise.resolve({ error: { message: "marker delete failed" } }).then(resolve);
              }
              for (let i = errors.length - 1; i >= 0; i--) {
                if (matchesGeneric(errors[i] as unknown as Record<string, unknown>, eqFilters, isFilters, inFilters)) {
                  errors.splice(i, 1);
                }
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
        const eqFilters: [string, unknown][] = [];
        const isFilters: [string, unknown][] = [];
        const orders: { col: string; ascending: boolean }[] = [];
        const applyUpdate = () => {
          const matched = submissions.filter((s) =>
            matchesGeneric(s as unknown as Record<string, unknown>, eqFilters, isFilters, [])
          );
          for (const row of matched) {
            Object.assign(row, patch);
            operationLog.push(`update_sub:${row.id}:${JSON.stringify(patch)}`);
          }
          return matched;
        };
        const q = {
          select() {
            if (mode === "update") {
              const matched = applyUpdate();
              return Promise.resolve({ data: matched.map((r) => ({ id: r.id })), error: null });
            }
            mode = "select";
            return q;
          },
          update(p: Record<string, unknown>) {
            mode = "update";
            patch = p;
            return q;
          },
          eq(col: string, val: unknown) {
            eqFilters.push([col, val]);
            return q;
          },
          is(col: string, val: unknown) {
            isFilters.push([col, val]);
            return q;
          },
          order(col: string, o?: { ascending?: boolean }) {
            orders.push({ col, ascending: o?.ascending ?? true });
            return q;
          },
          range(from: number, to: number) {
            const rows = submissions
              .filter((s) => matchesGeneric(s as unknown as Record<string, unknown>, eqFilters, isFilters, []))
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
              applyUpdate();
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

// ---- parseArgs & candidate classification --------------------------------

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

Deno.test("classifyCandidateMarker: identifies recovery stages and excludes other permanent rejections", () => {
  assertEquals(classifyCandidateMarker(new Set(["empty_submission"])), "empty_submission");
  assertEquals(
    classifyCandidateMarker(new Set([EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE])),
    EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE
  );
  assertEquals(
    classifyCandidateMarker(new Set([EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE])),
    EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE
  );
  assertEquals(classifyCandidateMarker(new Set(["empty_submission", "after_due_date"])), null);
  assertEquals(classifyCandidateMarker(new Set(["file_too_large"])), null);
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
    ingestion_pending: false,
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

// ---- P1: Exclusive CAS claim & ingestion_pending exclusion ---------------

Deno.test("recoverOne: rejects candidate with ingestion_pending = true without touching files", async () => {
  const sub: FakeSubmissionRow = {
    id: 150,
    class_id: 1,
    assignment_id: 7,
    profile_id: "p-1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: "abcdef1234567",
    ordinal: 1,
    is_active: false,
    is_not_graded: false,
    is_empty_submission: true,
    ingestion_pending: true,
    created_at: "2026-09-30T00:00:00Z"
  };
  const fake = makeFakeSupabase({
    submissions: [sub],
    errors: [{ id: "err-1", submission_id: 150, data: { error_type: "empty_submission" } }]
  });
  await assertRejects(
    () =>
      recoverOne(fake.client, sub, {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone pending row"))
      }),
    Error,
    "ingestion_pending = true"
  );
  assertEquals(fake.submissions[0].ingestion_pending, true);
});

Deno.test(
  "recoverOne: fails closed before clearFiles when marker is gone, held by another live run, or held by webhook cleanup",
  async () => {
    const sub: FakeSubmissionRow = {
      id: 160,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "abcdef1234567",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const zipBuf = await makeZip({ "src/main.ts": "export const ok = true;\n" });
    const nowMs = Date.parse("2026-10-01T12:00:00Z");

    // 1. Marker already removed by another completed run.
    const gone = makeFakeSupabase({
      submissions: [sub],
      submissionFiles: [{ id: 1, submission_id: 160, name: "src/main.ts", is_binary: false, storage_key: null }],
      errors: []
    });
    await assertRejects(
      () =>
        recoverOne(gone.client, sub, {
          assignmentId: 7,
          matcher: (p) => p.endsWith(".ts"),
          handoutHashes: new Set(),
          apply: true,
          now: () => nowMs,
          cloneRepo: () => Promise.resolve(zipBuf)
        }),
      Error,
      "no claimable empty_submission marker"
    );
    assertEquals(gone.submissionFiles.length, 1);

    // 2. Held by another live recovery run.
    const liveClaim = makeFakeSupabase({
      submissions: [sub],
      submissionFiles: [{ id: 1, submission_id: 160, name: "src/main.ts", is_binary: false, storage_key: null }],
      errors: [
        {
          id: "err-1",
          submission_id: 160,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
            recovery_run_id: "other-run",
            recovery_claimed_at: new Date(nowMs - 1000).toISOString()
          }
        }
      ]
    });
    await assertRejects(
      () =>
        recoverOne(
          liveClaim.client,
          sub,
          {
            assignmentId: 7,
            matcher: (p) => p.endsWith(".ts"),
            handoutHashes: new Set(),
            apply: true,
            runId: "this-run",
            now: () => nowMs,
            cloneRepo: () => Promise.resolve(zipBuf)
          },
          EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE
        ),
      Error,
      "held by another live run"
    );
    assertEquals(liveClaim.submissionFiles.length, 1);

    // 3. Held by a live webhook cleanup lease.
    const liveLease = makeFakeSupabase({
      submissions: [sub],
      submissionFiles: [{ id: 1, submission_id: 160, name: "src/main.ts", is_binary: false, storage_key: null }],
      errors: [
        {
          id: "err-1",
          submission_id: 160,
          data: {
            error_type: "empty_submission",
            cleanup_lease_id: "webhook-lease",
            cleanup_leased_at: new Date(nowMs - 1000).toISOString()
          }
        }
      ]
    });
    await assertRejects(
      () =>
        recoverOne(liveLease.client, sub, {
          assignmentId: 7,
          matcher: (p) => p.endsWith(".ts"),
          handoutHashes: new Set(),
          apply: true,
          now: () => nowMs,
          cloneRepo: () => Promise.resolve(zipBuf)
        }),
      Error,
      "held by webhook cleanup"
    );
    assertEquals(liveLease.submissionFiles.length, 1);

    // 4. Stale recovery claim (> RECOVERY_CLAIM_STALE_MS) can be taken over cleanly.
    const staleClaim = makeFakeSupabase({
      submissions: [{ ...sub, is_active: false, is_empty_submission: true }],
      errors: [
        {
          id: "err-1",
          submission_id: 160,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
            recovery_run_id: "crashed-run",
            recovery_claimed_at: new Date(nowMs - RECOVERY_CLAIM_STALE_MS - 1000).toISOString()
          }
        }
      ]
    });
    const outcome = await recoverOne(
      staleClaim.client,
      { ...sub, is_active: false },
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        runId: "resuming-run",
        now: () => nowMs,
        cloneRepo: () => Promise.resolve(zipBuf)
      },
      EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE
    );
    assertEquals(outcome, "recovered");
    assertEquals(staleClaim.errors[0].data.error_type, EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE);
  }
);

// ---- Marker state machine & P1 crash/retry safety ------------------------

Deno.test(
  "processSubmitter: transitions marker empty_submission -> recovering -> recovery_pending -> deleted after promotion",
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
      errors: [{ id: "err-1", submission_id: 202, data: { error_type: "empty_submission", sha: subRow.sha } }]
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
    const recoveringIdx = fake.operationLog.indexOf(
      `update_marker:202:${EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE}:private=true`
    );
    const insertIdx = fake.operationLog.indexOf("insert_file:202:src/main.ts");
    const pendingIdx = fake.operationLog.indexOf(
      `update_marker:202:${EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE}:private=true`
    );
    const rpcIdx = fake.operationLog.indexOf("rpc:submission_promote_to_active:202:201");
    const delIdx = fake.operationLog.indexOf(`delete_markers:202:${EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE}`);
    assertEquals(recoveringIdx >= 0, true);
    assertEquals(insertIdx > recoveringIdx, true);
    assertEquals(pendingIdx > insertIdx, true);
    assertEquals(rpcIdx > pendingIdx, true);
    assertEquals(delIdx > rpcIdx, true);
    assertEquals(fake.errors.length, 0);
    assertEquals(fake.submissions.find((s) => s.id === 202)?.is_active, true);
    assertEquals(fake.submissions.find((s) => s.id === 201)?.is_active, false);
  }
);

Deno.test("processSubmitter: retains private recovery_pending marker when activation fails transiently", async () => {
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
    errors: [{ id: "err-1", submission_id: 302, data: { error_type: "empty_submission" } }],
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
  assertEquals(fake.errors.length, 1);
  assertEquals(fake.errors[0].is_private, true);
  assertEquals(fake.errors[0].data.error_type, EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE);
  assertEquals(fake.errors[0].data.expected_active_submission_id, 302);
  assertEquals(fake.rpcCalls, [
    {
      fn: "submission_promote_to_active",
      args: { p_submission_id: 302, p_expected_active_submission_id: 302 }
    }
  ]);
});

Deno.test(
  "processSubmitter: retry on completed recovery_pending row skips clearFiles/re-ingest and preserves manual activation",
  async () => {
    const staffSelectedA: FakeSubmissionRow = {
      id: 349,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "2222222abcdef",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const recoveredB: FakeSubmissionRow = {
      ...staffSelectedA,
      id: 350,
      sha: "3333333abcdef",
      ordinal: 2,
      is_active: false
    };
    const fake = makeFakeSupabase({
      submissions: [staffSelectedA, recoveredB],
      submissionFiles: [{ id: 9001, submission_id: 350, name: "src/main.ts", is_binary: false, storage_key: null }],
      errors: [
        {
          id: "err-1",
          submission_id: 350,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            reconciliation_completed: true
          }
        }
      ]
    });
    const tally = emptyTally();
    const markerInfo = new Map<number, CandidateMarkerInfo>([
      [
        350,
        {
          state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
          reconciliationCompleted: true
        }
      ]
    ]);

    await processSubmitter(
      fake.client,
      [recoveredB],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone already-ingested row"))
      },
      tally,
      markerInfo
    );

    assertEquals(tally.recovered, 1);
    assertEquals(tally.error, 0);
    // Must NOT call submission_promote_to_active (preserving staff's manual selection of A).
    assertEquals(fake.rpcCalls.length, 0);
    assertEquals(fake.submissions.find((s) => s.id === 349)?.is_active, true);
    // Existing file row and its ID are untouched.
    assertEquals(fake.submissionFiles.length, 1);
    assertEquals(fake.submissionFiles[0].id, 9001);
    assertEquals(
      fake.operationLog.some((op) => op.startsWith("delete_files:")),
      false
    );
    assertEquals(fake.errors.length, 0);
  }
);

Deno.test(
  "processSubmitter: retry after crash before reconciliation_completed reuses persisted expected_active_submission_id",
  async () => {
    const manualC: FakeSubmissionRow = {
      id: 361,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "1111111abcdef",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const recoveredB: FakeSubmissionRow = {
      ...manualC,
      id: 362,
      sha: "2222222abcdef",
      ordinal: 2,
      is_active: false
    };
    const fake = makeFakeSupabase({
      submissions: [manualC, recoveredB],
      errors: [
        {
          id: "err-1",
          submission_id: 362,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            // Originally nothing was active (expected = 362), then staff activated 361.
            expected_active_submission_id: 362
          }
        }
      ]
    });
    const tally = emptyTally();
    const markerInfo = new Map<number, CandidateMarkerInfo>([
      [
        362,
        {
          state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
          reconciliationCompleted: false,
          expectedActiveSubmissionId: 362
        }
      ]
    ]);

    await processSubmitter(
      fake.client,
      [recoveredB],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone"))
      },
      tally,
      markerInfo
    );

    // Persisted expected id = 362 does not match active 361 -> RPC returns 'superseded' -> 361 stays active!
    assertEquals(fake.rpcCalls, [
      {
        fn: "submission_promote_to_active",
        args: { p_submission_id: 362, p_expected_active_submission_id: 362 }
      }
    ]);
    assertEquals(fake.submissions.find((s) => s.id === 361)?.is_active, true);
    assertEquals(fake.errors.length, 0);
  }
);

Deno.test("processSubmitter: defers activation and marker cleanup if any push returns error or unknown", async () => {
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
      { id: "err-1", submission_id: 401, data: { error_type: "empty_submission" } },
      { id: "err-2", submission_id: 402, data: { error_type: "empty_submission" } }
    ],
    failHandoutLookup: true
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
      cloneRepo: () => Promise.resolve(zipBuf)
    },
    tally
  );

  assertEquals(tally.unknown, 2);
  assertEquals(fake.rpcCalls.length, 0);
  assertEquals(fake.errors.length, 2);
  assertEquals(
    fake.errors.every((e) => e.data.error_type === "empty_submission" && e.is_private === false),
    true
  );
});

// ---- P1: Do not demote active ingestion_pending push ---------------------

Deno.test(
  "processSubmitter: defers activation and preserves markers when current active push is ingestion_pending",
  async () => {
    const inFlightActive: FakeSubmissionRow = {
      id: 451,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "fffffff999999",
      ordinal: 2,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: true,
      created_at: "2026-09-30T00:05:00Z"
    };
    const olderRejected: FakeSubmissionRow = {
      ...inFlightActive,
      id: 450,
      sha: "eeeeeee888888",
      ordinal: 1,
      is_active: false,
      is_empty_submission: true,
      ingestion_pending: false
    };
    const fake = makeFakeSupabase({
      submissions: [inFlightActive, olderRejected],
      errors: [{ id: "err-1", submission_id: 450, data: { error_type: "empty_submission" } }]
    });
    const zipBuf = await makeZip({ "src/main.ts": "export const ok = true;\n" });
    const tally = emptyTally();

    await processSubmitter(
      fake.client,
      [olderRejected],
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
    assertEquals(fake.rpcCalls.length, 0);
    assertEquals(fake.submissions.find((s) => s.id === 451)?.is_active, true);
    assertEquals(fake.errors.length, 1);
    assertEquals(fake.errors[0].data.error_type, EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE);
  }
);

// ---- P1: Preserve intentional activation of earlier accepted commit ------

Deno.test(
  "processSubmitter: preserves active force-push revert B over higher-ordinal C when recovering older rejected A",
  async () => {
    const subA: FakeSubmissionRow = {
      id: 461,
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
      created_at: "2026-09-30T00:01:00Z"
    };
    const subB: FakeSubmissionRow = {
      ...subA,
      id: 462,
      sha: "bbbbbbb222222",
      ordinal: 2,
      is_active: true,
      is_empty_submission: false
    };
    const subC: FakeSubmissionRow = {
      ...subA,
      id: 463,
      sha: "ccccccc333333",
      ordinal: 3,
      is_active: false,
      is_empty_submission: false
    };
    const fake = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [{ id: "err-1", submission_id: 461, data: { error_type: "empty_submission" } }]
    });
    const zipBuf = await makeZip({ "src/main.ts": "export const ok = true;\n" });
    const tally = emptyTally();

    await processSubmitter(
      fake.client,
      [subA],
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
    assertEquals(fake.submissions.find((s) => s.id === 462)?.is_active, true);
    assertEquals(fake.errors.length, 0);
  }
);

// ---- P2: Concurrent activation ('superseded') & ingestion_pending --------

Deno.test("reconcileActive: respects superseded status and skips inactive ingestion_pending rows", async () => {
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
    errors: [{ id: "err-1", submission_id: 502, data: { error_type: "empty_submission" } }],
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
  assertEquals(fake.rpcCalls, [
    {
      fn: "submission_promote_to_active",
      args: { p_submission_id: 502, p_expected_active_submission_id: 502 }
    }
  ]);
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
    errors: [
      {
        id: "err-1",
        submission_id: 601,
        is_private: true,
        data: { error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE }
      }
    ],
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
    errors: [{ id: "err-1", submission_id: 701, data: { error_type: "empty_submission" } }],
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
    errors: [
      {
        id: "err-1",
        submission_id: 702,
        is_private: true,
        data: { error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE }
      }
    ],
    promoteHandler: () => ({
      data: null,
      error: { message: "Cannot activate individual submission: student is in an assignment group", code: "23514" }
    })
  });

  const res = await reconcileActive(fake.client, 7, indiv, true, new Set([702]));
  assertEquals(res, {
    deferred: false,
    message: "skipped individual activation (student joined a group concurrently)"
  });
});

// ---- Claim renewal, mixed cleanup retry, and superseded-by-pending -------

Deno.test(
  "recoverOne: renews recovery claim during long multi-file ingestion and aborts if ownership is lost",
  async () => {
    const sub: FakeSubmissionRow = {
      id: 801,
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
    const zipBuf = await makeZip({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n"
    });

    // 1. Advancing clock past claimRenewMs triggers a heartbeat update on workflow_run_error.
    const fake = makeFakeSupabase({
      submissions: [sub],
      errors: [{ id: "err-1", submission_id: 801, data: { error_type: "empty_submission" } }]
    });
    let clock = Date.parse("2026-10-01T12:00:00Z");
    const outcome = await recoverOne(fake.client, sub, {
      assignmentId: 7,
      matcher: (p) => p.endsWith(".ts"),
      handoutHashes: new Set(),
      apply: true,
      runId: "run-renew",
      claimRenewMs: 1000,
      now: () => {
        clock += 2000;
        return clock;
      },
      cloneRepo: () => Promise.resolve(zipBuf)
    });
    assertEquals(outcome, "recovered");
    const recoveringUpdates = fake.operationLog.filter((op) =>
      op.startsWith(`update_marker:801:${EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE}:`)
    );
    // 1 initial claim + at least 1 heartbeat renewal during ingestion.
    assertEquals(recoveringUpdates.length >= 2, true);
  }
);

Deno.test(
  "processSubmitter: cleanup retry with a co-existing genuinely empty push does not re-run activation",
  async () => {
    const manualA: FakeSubmissionRow = {
      id: 811,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "1111111abcdef",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const recoveredB: FakeSubmissionRow = {
      ...manualA,
      id: 812,
      sha: "2222222abcdef",
      ordinal: 2,
      is_active: false
    };
    const stillEmptyC: FakeSubmissionRow = {
      ...manualA,
      id: 813,
      sha: "3333333abcdef",
      ordinal: 3,
      is_active: false,
      is_empty_submission: true
    };
    const emptyZip = await makeZip({ "src/main.ts": "// starter\n" });
    const handoutHash = combinedHash({
      "src/main.ts": sha256Hex(Buffer.from("// starter\n", "utf-8"))
    });
    const fake = makeFakeSupabase({
      submissions: [manualA, recoveredB, stillEmptyC],
      handoutHashes: new Set([handoutHash]),
      errors: [
        {
          id: "err-1",
          submission_id: 812,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            reconciliation_completed: true,
            expected_active_submission_id: 811
          }
        },
        { id: "err-2", submission_id: 813, data: { error_type: "empty_submission" } }
      ]
    });
    const tally = emptyTally();
    const markerInfo = new Map<number, CandidateMarkerInfo>([
      [
        812,
        {
          state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
          reconciliationCompleted: true,
          expectedActiveSubmissionId: 811
        }
      ],
      [813, { state: "empty_submission", reconciliationCompleted: false }]
    ]);

    await processSubmitter(
      fake.client,
      [recoveredB, stillEmptyC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([handoutHash]),
        apply: true,
        cloneRepo: () => Promise.resolve(emptyZip)
      },
      tally,
      markerInfo
    );

    assertEquals(tally.recovered, 1);
    assertEquals(tally.still_empty, 1);
    assertEquals(tally.error, 0);
    // Must NOT call submission_promote_to_active even though 813 is still_empty alongside 812!
    assertEquals(fake.rpcCalls.length, 0);
    assertEquals(fake.submissions.find((s) => s.id === 811)?.is_active, true);
    // Marker for 812 deleted; marker for genuinely empty 813 preserved.
    assertEquals(fake.errors.length, 1);
    assertEquals(fake.errors[0].submission_id, 813);
  }
);

Deno.test(
  "processSubmitter: defers marker cleanup when superseded by an in-flight ingestion_pending push",
  async () => {
    const recovered: FakeSubmissionRow = {
      id: 821,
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
    const fake = makeFakeSupabase({
      submissions: [recovered],
      errors: [{ id: "err-1", submission_id: 821, data: { error_type: "empty_submission" } }],
      promoteHandler: () => {
        // Simulate a brand new push arriving and taking the active slot with ingestion_pending = true
        // right before the promotion RPC ran.
        fake.submissions.push({
          id: 822,
          class_id: 1,
          assignment_id: 7,
          profile_id: "p-1",
          assignment_group_id: null,
          repository: "org/repo",
          sha: "bbbbbbb222222",
          ordinal: 2,
          is_active: true,
          is_not_graded: false,
          is_empty_submission: false,
          ingestion_pending: true,
          created_at: "2026-09-30T00:05:00Z"
        });
        return { data: "superseded", error: null };
      }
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
    assertEquals(tally.error, 1);
    // Marker MUST be kept (not deleted) so rerun verifies after 822 finishes ingesting!
    assertEquals(fake.errors.length, 1);
    assertEquals(fake.errors[0].data.error_type, EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE);
  }
);

Deno.test(
  "recoverOne: losing recovery claim during ingestion aborts WITHOUT rolling back successor's files",
  async () => {
    const sub: FakeSubmissionRow = {
      id: 831,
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
    const zipBuf = await makeZip({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n"
    });
    const fake = makeFakeSupabase({
      submissions: [sub],
      errors: [{ id: "err-1", submission_id: 831, data: { error_type: "empty_submission" } }]
    });
    let clock = Date.parse("2026-10-01T12:00:00Z");
    let nowCalls = 0;

    await assertRejects(
      () =>
        recoverOne(fake.client, sub, {
          assignmentId: 7,
          matcher: (p) => p.endsWith(".ts"),
          handoutHashes: new Set(),
          apply: true,
          runId: "displaced-run",
          claimRenewMs: 1000,
          now: () => {
            nowCalls++;
            if (nowCalls === 3) {
              fake.errors[0].data = {
                error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
                recovery_run_id: "successor-run",
                recovery_claimed_at: new Date(clock + 1500).toISOString()
              };
            }
            clock += 2000;
            return clock;
          },
          cloneRepo: () => Promise.resolve(zipBuf)
        }),
      Error,
      "Lost recovery claim"
    );
    assertEquals(fake.submissionFiles.length, 1);
    assertEquals(fake.submissionFiles[0].name, "src/a.ts");
  }
);

Deno.test(
  "reconcileActive: refuses promotion when pending marker was already removed or reconciled concurrently",
  async () => {
    const manualA: FakeSubmissionRow = {
      id: 841,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "1111111abcdef",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const recoveredB: FakeSubmissionRow = {
      ...manualA,
      id: 842,
      sha: "2222222abcdef",
      ordinal: 2,
      is_active: false
    };
    const fake = makeFakeSupabase({
      submissions: [manualA, recoveredB],
      errors: []
    });

    const res = await reconcileActive(fake.client, 7, recoveredB, true, new Set([842]));
    assertEquals(res.deferred, false);
    assertEquals(res.message.includes("already reconciled or removed concurrently"), true);
    assertEquals(fake.rpcCalls.length, 0);
    assertEquals(fake.submissions.find((s) => s.id === 841)?.is_active, true);
  }
);

Deno.test(
  "processSubmitter: target-scoped persisted expected_active_submission_id lets newer recovered C promote over active B",
  async () => {
    const subA: FakeSubmissionRow = {
      id: 851,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "1111111abcdef",
      ordinal: 1,
      is_active: false,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const subB: FakeSubmissionRow = {
      ...subA,
      id: 852,
      sha: "2222222abcdef",
      ordinal: 2,
      is_active: true
    };
    const subC: FakeSubmissionRow = {
      ...subA,
      id: 853,
      sha: "3333333abcdef",
      ordinal: 3,
      is_active: false,
      is_empty_submission: true
    };
    const fake = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        {
          id: "err-1",
          submission_id: 852,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            expected_active_submission_id: 851
          }
        },
        { id: "err-2", submission_id: 853, data: { error_type: "empty_submission" } }
      ]
    });
    const zipBuf = await makeZip({ "src/main.ts": "export const c = 3;\n" });
    const tally = emptyTally();
    const markerInfo = new Map<number, CandidateMarkerInfo>([
      [
        852,
        {
          state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
          reconciliationCompleted: false,
          expectedActiveSubmissionId: 851
        }
      ],
      [853, { state: "empty_submission", reconciliationCompleted: false }]
    ]);

    await processSubmitter(
      fake.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipBuf)
      },
      tally,
      markerInfo
    );

    assertEquals(tally.recovered, 2);
    assertEquals(tally.error, 0);
    assertEquals(fake.rpcCalls, [
      {
        fn: "submission_promote_to_active",
        args: { p_submission_id: 853, p_expected_active_submission_id: 852 }
      }
    ]);
    assertEquals(fake.submissions.find((s) => s.id === 853)?.is_active, true);
    assertEquals(fake.errors.length, 0);
  }
);

Deno.test(
  "processSubmitter: preserves intentional activation of A made after C displaced B (displaced_submission_id)",
  async () => {
    const subA: FakeSubmissionRow = {
      id: 861,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "1111111abcdef",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const subB: FakeSubmissionRow = {
      ...subA,
      id: 862,
      sha: "2222222abcdef",
      ordinal: 2,
      is_active: false
    };
    const subC: FakeSubmissionRow = {
      ...subA,
      id: 863,
      sha: "3333333abcdef",
      ordinal: 3,
      is_active: false,
      is_empty_submission: true
    };
    const fake = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        {
          id: "err-863",
          submission_id: 863,
          data: { error_type: "empty_submission", displaced_submission_id: 862 }
        }
      ]
    });
    const zipBuf = await makeZip({ "src/main.ts": "export const c = 3;\n" });
    const tally = emptyTally();

    await processSubmitter(
      fake.client,
      [subC],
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
    // C displaced B (862), but A (861) is now active -> preserve A instead of promoting C!
    assertEquals(fake.rpcCalls.length, 0);
    assertEquals(fake.submissions.find((s) => s.id === 861)?.is_active, true);
    assertEquals(fake.errors.length, 0);
  }
);

Deno.test("processSubmitter: defers marker cleanup when another recovery run wins the pending-marker CAS", async () => {
  const recovered: FakeSubmissionRow = {
    id: 871,
    class_id: 1,
    assignment_id: 7,
    profile_id: "p-1",
    assignment_group_id: null,
    repository: "org/repo",
    sha: "1111111abcdef",
    ordinal: 1,
    is_active: false,
    is_not_graded: false,
    is_empty_submission: false,
    ingestion_pending: false,
    created_at: "2026-09-30T00:00:00Z"
  };
  let simulatedRace = false;
  const fake = makeFakeSupabase({
    submissions: [recovered],
    errors: [
      {
        id: "err-871",
        submission_id: 871,
        is_private: true,
        data: { error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE }
      }
    ],
    failNextMarkerUpdate: () => {
      if (!simulatedRace) {
        simulatedRace = true;
        // Another live run wrote expected_active_submission_id first (still unreconciled!).
        fake.errors[0].data = {
          error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
          expected_active_submission_id: 871
        };
      }
    }
  });
  const tally = emptyTally();
  const markerInfo = new Map<number, CandidateMarkerInfo>([
    [871, { state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE, reconciliationCompleted: false }]
  ]);

  await processSubmitter(
    fake.client,
    [recovered],
    {
      assignmentId: 7,
      matcher: (p) => p.endsWith(".ts"),
      handoutHashes: new Set(),
      apply: true,
      cloneRepo: () => Promise.reject(new Error("must not clone"))
    },
    tally,
    markerInfo
  );

  assertEquals(tally.error, 1);
  assertEquals(fake.rpcCalls.length, 0);
  // Marker MUST NOT be deleted or marked reconciliation_completed before the winning run promotes!
  assertEquals(fake.errors.length, 1);
  assertEquals(fake.errors[0].data.reconciliation_completed, undefined);
});

Deno.test(
  "recoverOne: ordinary write error after claim expiration skips rollback so successor files are preserved",
  async () => {
    const sub: FakeSubmissionRow = {
      id: 881,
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
    const zipBuf = await makeZip({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n"
    });
    const fake = makeFakeSupabase({
      submissions: [sub],
      errors: [{ id: "err-881", submission_id: 881, data: { error_type: "empty_submission" } }],
      failSecondFileInsert: () => true,
      onSecondFileInsertFail: () => {
        // Simulate another run having taken over the expired claim while file 2 insert stalled.
        fake.errors[0].data = {
          error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
          recovery_run_id: "successor-run",
          recovery_claimed_at: new Date().toISOString()
        };
      }
    });

    await assertRejects(
      () =>
        recoverOne(fake.client, sub, {
          assignmentId: 7,
          matcher: (p) => p.endsWith(".ts"),
          handoutHashes: new Set(),
          apply: true,
          runId: "expired-run",
          cloneRepo: () => Promise.resolve(zipBuf)
        }),
      Error,
      "transient DB insert error"
    );
    // Because `stillOwnsRecoveryClaim` returned false, rollback skipped deleting `src/a.ts`!
    assertEquals(fake.submissionFiles.length, 1);
    assertEquals(fake.submissionFiles[0].name, "src/a.ts");
  }
);
