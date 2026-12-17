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

type FakeAuditRow = {
  id: number;
  created_at: string;
  class_id: number;
  user_id: string | null;
  table: string;
  old: Record<string, unknown> | null;
  new: Record<string, unknown> | null;
};

type RpcCall = {
  fn: string;
  args: Record<string, unknown>;
};

function makeFakeSupabase(opts: {
  submissions: FakeSubmissionRow[];
  errors?: FakeErrorRow[];
  auditRows?: FakeAuditRow[];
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
  failNextMarkerUpdate?: () => { error?: { message: string } } | void;
  groupMemberships?: { assignment_id: number; profile_id: string; assignment_group_id: number }[];
  promoteHandler?: (args: { p_submission_id: number; p_expected_active_submission_id?: number }) => {
    data: string | null;
    error: { message: string; code?: string } | null;
  };
  failMarkerDelete?: boolean;
}) {
  const submissions = opts.submissions.map((s) => ({ ...s }));
  const errors = (opts.errors ?? []).map((e) => ({ is_private: false, ...e, data: { ...e.data } }));
  const auditRows: FakeAuditRow[] = (opts.auditRows ?? []).map((a) => ({ ...a }));
  const handoutHashes = opts.handoutHashes ?? new Set<string>();
  const groupMemberships = opts.groupMemberships ?? [];
  const submissionFiles = (opts.submissionFiles ?? []).map((f) => ({ ...f }));
  const storageUploads: { key: string; upsert?: boolean }[] = [];
  const storageRemoved: string[] = [];
  const rpcCalls: RpcCall[] = [];
  const operationLog: string[] = [];
  let nextFileId = submissionFiles.reduce((max, f) => Math.max(max, f.id), 0) + 1;
  let nextAuditId = auditRows.reduce((max, a) => Math.max(max, a.id), 0) + 1;
  let auditClockMs = Date.parse("2026-12-16T12:00:00.000Z");
  let fileInsertCount = 0;

  function recordSubmissionAudit(
    oldRow: FakeSubmissionRow,
    newRow: FakeSubmissionRow,
    userId: string | null = null
  ): FakeAuditRow {
    auditClockMs += 1000;
    const row: FakeAuditRow = {
      id: nextAuditId++,
      created_at: new Date(auditClockMs).toISOString(),
      class_id: newRow.class_id,
      user_id: userId,
      table: "submissions",
      old: { ...oldRow },
      new: { ...newRow }
    };
    auditRows.push(row);
    return row;
  }

  function simulateStaffActivation(submissionId: number, staffUserId = "staff-user-1") {
    const target = submissions.find((s) => s.id === submissionId);
    if (!target) throw new Error(`Submission ${submissionId} not found`);
    for (const s of submissions) {
      if (
        s.assignment_id === target.assignment_id &&
        s.is_active &&
        s.id !== target.id &&
        (target.assignment_group_id !== null
          ? s.assignment_group_id === target.assignment_group_id
          : s.assignment_group_id === null && s.profile_id === target.profile_id)
      ) {
        const before = { ...s };
        s.is_active = false;
        recordSubmissionAudit(before, s, staffUserId);
      }
    }
    const beforeTarget = { ...target };
    target.is_active = true;
    recordSubmissionAudit(beforeTarget, target, staffUserId);
  }

  function matchesGeneric(
    row: Record<string, unknown>,
    eqFilters: [string, unknown][],
    isFilters: [string, unknown][],
    inFilters: [string, unknown[]][],
    gtFilters: [string, number][] = [],
    gteFilters: [string, string][] = [],
    notNullCols: string[] = []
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
    for (const [col, val] of gtFilters) {
      if (typeof row[col] !== "number" || (row[col] as number) <= val) return false;
    }
    for (const [col, val] of gteFilters) {
      if (typeof row[col] !== "string" || (row[col] as string) < val) return false;
    }
    for (const col of notNullCols) {
      if (row[col] === null || row[col] === undefined) return false;
    }
    return true;
  }

  const client = {
    storage: {
      from() {
        return {
          upload: (key: string, _contents: unknown, uploadOpts?: { upsert?: boolean }) => {
            storageUploads.push({ key, upsert: uploadOpts?.upsert });
            return Promise.resolve({ error: null });
          },
          remove: (keys: string[]) => {
            storageRemoved.push(...keys);
            return Promise.resolve({ error: null });
          }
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
      if (activeOther) {
        const beforeOther = { ...activeOther };
        activeOther.is_active = false;
        recordSubmissionAudit(beforeOther, activeOther, null);
      }
      const beforeTarget = { ...target };
      target.is_active = true;
      recordSubmissionAudit(beforeTarget, target, null);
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
              return {
                select: () => Promise.resolve({ data: null, error: { message: "transient DB insert error" } }),
                then: (resolve: (v: { data: null; error: { message: string } }) => void) =>
                  Promise.resolve({ data: null, error: { message: "transient DB insert error" } }).then(resolve)
              };
            }
            operationLog.push(`insert_file:${row.submission_id}:${row.name}`);
            const id = nextFileId++;
            submissionFiles.push({
              id,
              submission_id: row.submission_id,
              name: row.name,
              is_binary: row.is_binary,
              storage_key: row.storage_key ?? null
            });
            return {
              select: () => Promise.resolve({ data: [{ id }], error: null }),
              then: (resolve: (v: { data: { id: number }[]; error: null }) => void) =>
                Promise.resolve({ data: [{ id }], error: null }).then(resolve)
            };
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
                const inIds = filters["in:id"] as number[] | undefined;
                if (inIds && !inIds.includes(f.id)) continue;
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
          const override = opts.failNextMarkerUpdate?.();
          if (override?.error) {
            return { matched: [] as FakeErrorRow[], error: override.error };
          }
          const matched = errors.filter((e) =>
            matchesGeneric(e as unknown as Record<string, unknown>, eqFilters, isFilters, inFilters)
          );
          for (const row of matched) {
            Object.assign(row, patch);
            operationLog.push(
              `update_marker:${row.submission_id}:${(row.data as { error_type?: string }).error_type}:private=${row.is_private}`
            );
          }
          return { matched, error: null as { message: string } | null };
        };
        const q = {
          select() {
            if (mode === "update") {
              const { matched, error } = applyUpdate();
              if (error) return Promise.resolve({ data: null, error });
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
              const { error } = applyUpdate();
              return Promise.resolve({ error }).then(resolve);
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
            const before = { ...row };
            Object.assign(row, patch);
            recordSubmissionAudit(before, row, null);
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

      if (table === "audit") {
        const eqFilters: [string, unknown][] = [];
        const isFilters: [string, unknown][] = [];
        const gtFilters: [string, number][] = [];
        const gteFilters: [string, string][] = [];
        const notNullCols: string[] = [];
        const orders: { col: string; ascending: boolean }[] = [];
        const q = {
          select() {
            return q;
          },
          eq(col: string, val: unknown) {
            eqFilters.push([col, val]);
            return q;
          },
          gt(col: string, val: number) {
            gtFilters.push([col, val]);
            return q;
          },
          gte(col: string, val: string) {
            gteFilters.push([col, val]);
            return q;
          },
          not(col: string, op: string, val: unknown) {
            if (op === "is" && val === null) notNullCols.push(col);
            return q;
          },
          order(col: string, o?: { ascending?: boolean }) {
            orders.push({ col, ascending: o?.ascending ?? true });
            return q;
          },
          limit(n: number) {
            const rows = auditRows
              .filter((a) =>
                matchesGeneric(
                  a as unknown as Record<string, unknown>,
                  eqFilters,
                  isFilters,
                  [],
                  gtFilters,
                  gteFilters,
                  notNullCols
                )
              )
              .sort((a, b) => {
                for (const { col, ascending } of orders) {
                  const av = (a as Record<string, unknown>)[col] as number | string;
                  const bv = (b as Record<string, unknown>)[col] as number | string;
                  if (av !== bv) return ascending ? (av < bv ? -1 : 1) : av < bv ? 1 : -1;
                }
                return 0;
              });
            return Promise.resolve({ data: rows.slice(0, n), error: null });
          },
          range(from: number, to: number) {
            const rows = auditRows
              .filter((a) =>
                matchesGeneric(
                  a as unknown as Record<string, unknown>,
                  eqFilters,
                  isFilters,
                  [],
                  gtFilters,
                  gteFilters,
                  notNullCols
                )
              )
              .sort((a, b) => {
                for (const { col, ascending } of orders) {
                  const av = (a as Record<string, unknown>)[col] as number | string;
                  const bv = (b as Record<string, unknown>)[col] as number | string;
                  if (av !== bv) return ascending ? (av < bv ? -1 : 1) : av < bv ? 1 : -1;
                }
                return 0;
              });
            return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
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
    auditRows,
    submissionFiles,
    storageUploads,
    storageRemoved,
    rpcCalls,
    operationLog,
    recordSubmissionAudit,
    simulateStaffActivation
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
    promoteHandler: () => {
      // Simulate a different accepted push winning the active slot concurrently.
      fake.submissions.push({
        ...recovered,
        id: 504,
        sha: "ddddddd444444",
        ordinal: 4,
        is_active: true,
        is_empty_submission: false,
        ingestion_pending: false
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

Deno.test(
  "reconcileActive: defers when superseded push was rejected and restored expectedActiveId, but preserves a different accepted push",
  async () => {
    const subA: FakeSubmissionRow = {
      id: 901,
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
      id: 902,
      sha: "2222222abcdef",
      ordinal: 2,
      is_active: false,
      is_empty_submission: false
    };

    // Case 1: RPC returns 'superseded' because in-flight push C temporarily took the slot, then C
    // was rejected and restored A (`active.id === expectedActiveId`, `ingestion_pending = false`)
    // before the follow-up probe. Must DEFER (keep marker) so a retry promotes B!
    let transientSupersedeOnce = true;
    const fakeRestored = makeFakeSupabase({
      submissions: [subA, subB],
      errors: [
        {
          id: "err-902",
          submission_id: 902,
          is_private: true,
          data: { error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE, displaced_submission_id: 901 }
        }
      ],
      promoteHandler: ({ p_submission_id, p_expected_active_submission_id }) => {
        if (transientSupersedeOnce) {
          transientSupersedeOnce = false;
          // Push C was rejected and restored A before the follow-up probe runs (user_id = null).
          const a = fakeRestored.submissions.find((s) => s.id === 901)!;
          fakeRestored.recordSubmissionAudit({ ...a, is_active: false }, { ...a, is_active: true }, null);
          return { data: "superseded", error: null };
        }
        assertEquals(p_submission_id, 902);
        assertEquals(p_expected_active_submission_id, 901);
        fakeRestored.submissions.find((s) => s.id === 901)!.is_active = false;
        fakeRestored.submissions.find((s) => s.id === 902)!.is_active = true;
        return { data: "promoted", error: null };
      }
    });

    const tally1 = emptyTally();
    const markerInfo1 = new Map<number, CandidateMarkerInfo>([
      [902, { state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE, reconciliationCompleted: false }]
    ]);
    await processSubmitter(
      fakeRestored.client,
      [subB],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone"))
      },
      tally1,
      markerInfo1
    );
    // Deferred: marker retained and unreconciled!
    assertEquals(tally1.error, 1);
    assertEquals(fakeRestored.errors.length, 1);
    assertEquals(fakeRestored.errors[0].data.reconciliation_completed, undefined);
    assertEquals(fakeRestored.submissions.find((s) => s.id === 901)?.is_active, true);

    // Retry promotes B cleanly and removes the marker!
    const tally1Retry = emptyTally();
    const markerInfo1Retry = new Map<number, CandidateMarkerInfo>([
      [
        902,
        {
          state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
          reconciliationCompleted: false,
          expectedActiveSubmissionId: 901
        }
      ]
    ]);
    await processSubmitter(
      fakeRestored.client,
      [subB],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone"))
      },
      tally1Retry,
      markerInfo1Retry
    );
    assertEquals(tally1Retry.error, 0);
    assertEquals(fakeRestored.submissions.find((s) => s.id === 902)?.is_active, true);
    assertEquals(fakeRestored.errors.length, 0);

    // Case 2: RPC returns 'superseded' and a DIFFERENT accepted push C won the slot concurrently
    // (`active.id === 903 !== expectedActiveId`). Must preserve C and remove B's marker.
    const subC: FakeSubmissionRow = {
      ...subA,
      id: 903,
      sha: "3333333abcdef",
      ordinal: 3,
      is_active: true
    };
    const fakeAccepted = makeFakeSupabase({
      submissions: [subA, subB],
      errors: [
        {
          id: "err-902",
          submission_id: 902,
          is_private: true,
          data: { error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE, displaced_submission_id: 901 }
        }
      ],
      promoteHandler: () => {
        fakeAccepted.submissions.find((s) => s.id === 901)!.is_active = false;
        fakeAccepted.submissions.push({ ...subC });
        return { data: "superseded", error: null };
      }
    });
    const tally2 = emptyTally();
    await processSubmitter(
      fakeAccepted.client,
      [subB],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone"))
      },
      tally2,
      new Map([[902, { state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE, reconciliationCompleted: false }]])
    );
    assertEquals(tally2.error, 0);
    assertEquals(fakeAccepted.submissions.find((s) => s.id === 903)?.is_active, true);
    assertEquals(fakeAccepted.errors.length, 0);
  }
);

Deno.test(
  "processSubmitter: multi-pass recovery advances B -> C while still preserving intervening staff selections",
  async () => {
    const subA: FakeSubmissionRow = {
      id: 911,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "aaaaaaa111111",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const subB: FakeSubmissionRow = {
      ...subA,
      id: 912,
      sha: "bbbbbbb222222",
      ordinal: 2,
      is_active: false,
      is_empty_submission: true
    };
    const subC: FakeSubmissionRow = {
      ...subA,
      id: 913,
      sha: "ccccccc333333",
      ordinal: 3,
      is_active: false,
      is_empty_submission: true
    };
    const zipB = await makeZip({ "src/main.ts": "export const b = 2;\n" });
    const zipC = await makeZip({ "src/main.ts": "export const c = 3;\n", "src/extra.py": "x = 3\n" });
    const hashCUnderPass1Globs = combinedHash({
      "src/main.ts": sha256Hex(Buffer.from("export const c = 3;\n", "utf-8"))
    });

    // Sub-case 1: Pass 1 recovers B (C still matches handout under Pass 1 globs), then Pass 2
    // fixes globs and recovers C -> C advances over Pass 1's recovery-made activation of B!
    const fakeMulti = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        { id: "err-912", submission_id: 912, data: { error_type: "empty_submission", displaced_submission_id: 911 } },
        { id: "err-913", submission_id: 913, data: { error_type: "empty_submission", displaced_submission_id: 911 } }
      ],
      handoutHashes: new Set([hashCUnderPass1Globs])
    });
    const tallyPass1 = emptyTally();
    await processSubmitter(
      fakeMulti.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        cloneRepo: (_repo, sha) => Promise.resolve(sha === subB.sha ? zipB : zipC)
      },
      tallyPass1
    );
    assertEquals(tallyPass1.recovered, 1);
    assertEquals(tallyPass1.still_empty, 1);
    assertEquals(fakeMulti.submissions.find((s) => s.id === 912)?.is_active, true);
    // C's marker kept its original displaced_submission_id (911) and gained recovery_baseline_active_id (912).
    assertEquals(fakeMulti.errors.length, 1);
    assertEquals(fakeMulti.errors[0].data.displaced_submission_id, 911);
    assertEquals(fakeMulti.errors[0].data.recovery_baseline_active_id, 912);

    // Pass 2: config fixed to include .py -> C no longer matches handout and advances active B -> C!
    const tallyPass2 = emptyTally();
    await processSubmitter(
      fakeMulti.client,
      [subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts") || p.endsWith(".py"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipC)
      },
      tallyPass2
    );
    assertEquals(tallyPass2.recovered, 1);
    assertEquals(tallyPass2.error, 0);
    assertEquals(fakeMulti.submissions.find((s) => s.id === 913)?.is_active, true);
    assertEquals(fakeMulti.submissions.find((s) => s.id === 912)?.is_active, false);
    assertEquals(fakeMulti.errors.length, 0);

    // Sub-case 2: Pass 1 activates B, then staff manually selects A before Pass 2 recovers C ->
    // Pass 2 MUST preserve staff's selection of A!
    const fakeStaffOverride = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        { id: "err-912", submission_id: 912, data: { error_type: "empty_submission", displaced_submission_id: 911 } },
        { id: "err-913", submission_id: 913, data: { error_type: "empty_submission", displaced_submission_id: 911 } }
      ],
      handoutHashes: new Set([hashCUnderPass1Globs])
    });
    await processSubmitter(
      fakeStaffOverride.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        cloneRepo: (_repo, sha) => Promise.resolve(sha === subB.sha ? zipB : zipC)
      },
      emptyTally()
    );
    assertEquals(fakeStaffOverride.submissions.find((s) => s.id === 912)?.is_active, true);
    // Staff explicitly selects A after Pass 1.
    fakeStaffOverride.simulateStaffActivation(911, "staff-1");
    assertEquals(fakeStaffOverride.submissions.find((s) => s.id === 911)?.is_active, true);

    const tallyPass2Staff = emptyTally();
    await processSubmitter(
      fakeStaffOverride.client,
      [subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts") || p.endsWith(".py"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipC)
      },
      tallyPass2Staff
    );
    assertEquals(tallyPass2Staff.recovered, 1);
    assertEquals(tallyPass2Staff.error, 0);
    // Staff's selection of A is preserved!
    assertEquals(fakeStaffOverride.submissions.find((s) => s.id === 911)?.is_active, true);
    assertEquals(fakeStaffOverride.submissions.find((s) => s.id === 913)?.is_active, false);

    // Sub-case 3: Pass 1 activates B, then staff selects A and explicitly re-selects B ->
    // Pass 2 detects staff's user_id audit row on B and preserves B!
    const fakeStaffReselectB = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        { id: "err-912", submission_id: 912, data: { error_type: "empty_submission", displaced_submission_id: 911 } },
        { id: "err-913", submission_id: 913, data: { error_type: "empty_submission", displaced_submission_id: 911 } }
      ],
      handoutHashes: new Set([hashCUnderPass1Globs])
    });
    await processSubmitter(
      fakeStaffReselectB.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        cloneRepo: (_repo, sha) => Promise.resolve(sha === subB.sha ? zipB : zipC)
      },
      emptyTally()
    );
    fakeStaffReselectB.simulateStaffActivation(911, "staff-1");
    fakeStaffReselectB.simulateStaffActivation(912, "staff-1");

    const tallyPass2ReselectB = emptyTally();
    await processSubmitter(
      fakeStaffReselectB.client,
      [subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts") || p.endsWith(".py"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipC)
      },
      tallyPass2ReselectB
    );
    assertEquals(tallyPass2ReselectB.recovered, 1);
    assertEquals(tallyPass2ReselectB.error, 0);
    assertEquals(fakeStaffReselectB.submissions.find((s) => s.id === 912)?.is_active, true);
    assertEquals(fakeStaffReselectB.submissions.find((s) => s.id === 913)?.is_active, false);
  }
);

Deno.test("recoverOne: captures lease timestamp at claim acquisition after preflight ZIP inspection", async () => {
  const sub: FakeSubmissionRow = {
    id: 921,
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
  const zipBuf = await makeZip({ "src/main.ts": "export const x = 1;\n" });
  let clockMs = Date.parse("2026-12-16T10:00:00.000Z");
  let observedClaimedAt: unknown = null;
  const fake = makeFakeSupabase({
    submissions: [sub],
    errors: [{ id: "err-921", submission_id: 921, data: { error_type: "empty_submission" } }],
    failNextMarkerUpdate: () => {
      // Record recovery_claimed_at right after claim acquisition (on the second marker update).
      if (fake.errors[0].data.recovery_claimed_at) {
        observedClaimedAt = fake.errors[0].data.recovery_claimed_at;
      }
    }
  });

  const outcome = await recoverOne(fake.client, sub, {
    assignmentId: 7,
    matcher: (p) => {
      // Simulate a 15-minute pause during preflight ZIP inspection.
      clockMs += 15 * 60 * 1000;
      return p.endsWith(".ts");
    },
    handoutHashes: new Set(),
    apply: true,
    runId: "fresh-ts-run",
    now: () => clockMs,
    cloneRepo: () => Promise.resolve(zipBuf)
  });

  assertEquals(outcome, "recovered");
  // Must reflect the post-preflight acquisition timestamp (>= 10:15Z), not the stale 10:00Z timestamp!
  assertEquals(typeof observedClaimedAt, "string");
  assertEquals(Date.parse(observedClaimedAt as string) >= Date.parse("2026-12-16T10:15:00.000Z"), true);
});

Deno.test(
  "recoverOne: keeps is_empty_submission consistent with marker across failed transitions and empty reverts",
  async () => {
    const sub: FakeSubmissionRow = {
      id: 931,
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
    const zipBuf = await makeZip({ "src/main.ts": "export const x = 1;\n" });
    const zipHash = combinedHash({ "src/main.ts": sha256Hex(Buffer.from("export const x = 1;\n", "utf-8")) });

    // Case 1: Transition from `empty_submission_recovering` to `empty_submission_recovery_pending`
    // fails -> `is_empty_submission` MUST remain `true`.
    let markerUpdates = 0;
    const fakeFailPending = makeFakeSupabase({
      submissions: [sub],
      errors: [{ id: "err-931", submission_id: 931, data: { error_type: "empty_submission" } }],
      failNextMarkerUpdate: () => {
        markerUpdates++;
        if (markerUpdates === 2) {
          return { error: { message: "transient marker transition error" } };
        }
      }
    });
    await assertRejects(() =>
      recoverOne(fakeFailPending.client, sub, {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        runId: "run-fail-pending",
        cloneRepo: () => Promise.resolve(zipBuf)
      })
    );
    assertEquals(fakeFailPending.submissions[0].is_empty_submission, true);
    assertEquals(fakeFailPending.errors[0].data.error_type, EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE);

    // Case 2: Pre-existing `empty_submission_recovering` row whose `is_empty_submission` was left
    // `false` by an older crash, and a config change makes the commit match the handout -> retry
    // restores BOTH public `empty_submission` AND `is_empty_submission = true`!
    const fakeMismatch = makeFakeSupabase({
      submissions: [{ ...sub, is_empty_submission: false }],
      errors: [
        {
          id: "err-931",
          submission_id: 931,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
            recovery_run_id: "crashed-run",
            recovery_claimed_at: new Date(Date.now() - RECOVERY_CLAIM_STALE_MS - 1000).toISOString()
          }
        }
      ],
      submissionFiles: [{ id: 1, submission_id: 931, name: "src/main.ts", is_binary: false, storage_key: null }]
    });
    const outcomeEmpty = await recoverOne(
      fakeMismatch.client,
      sub,
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([zipHash]),
        apply: true,
        cloneRepo: () => Promise.resolve(zipBuf)
      },
      EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE
    );
    assertEquals(outcomeEmpty, "still_empty");
    assertEquals(fakeMismatch.submissions[0].is_empty_submission, true);
    assertEquals(fakeMismatch.errors[0].data.error_type, "empty_submission");
    assertEquals(fakeMismatch.errors[0].is_private, false);
    assertEquals(fakeMismatch.submissionFiles.length, 0);

    // Case 3: Resuming `empty_submission_recovery_pending` when `is_empty_submission` is still
    // `true` (e.g. crash between marker transition and flag clear) sets `is_empty_submission = false`.
    const fakePendingResume = makeFakeSupabase({
      submissions: [{ ...sub, is_empty_submission: true }],
      errors: [
        {
          id: "err-931",
          submission_id: 931,
          is_private: true,
          data: { error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE }
        }
      ]
    });
    const outcomeResume = await recoverOne(
      fakePendingResume.client,
      sub,
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone"))
      },
      EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE
    );
    assertEquals(outcomeResume, "recovered");
    assertEquals(fakePendingResume.submissions[0].is_empty_submission, false);
  }
);

Deno.test(
  "processSubmitter: does not replay promotion over a later staff re-selection of the same row A after crash",
  async () => {
    const subA: FakeSubmissionRow = {
      id: 941,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "aaaaaaa111111",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const subB: FakeSubmissionRow = {
      ...subA,
      id: 942,
      sha: "bbbbbbb222222",
      ordinal: 2,
      is_active: false,
      is_empty_submission: true
    };
    const zipBuf = await makeZip({ "src/main.ts": "export const b = 2;\n" });

    // Run 1 recovers B, promotes B over A (recording audit rows for A->false and B->true), and
    // crashes BEFORE marking `reconciliation_completed = true` (simulated by failing marker patch).
    let markerUpdates = 0;
    const fake = makeFakeSupabase({
      submissions: [subA, subB],
      errors: [
        { id: "err-942", submission_id: 942, data: { error_type: "empty_submission", displaced_submission_id: 941 } }
      ],
      failNextMarkerUpdate: () => {
        markerUpdates++;
        // Update 1: claim recovering, Update 2: release recovery_pending, Update 3: persist expected_active_submission_id,
        // Update 4: patch reconciliation_completed -> fail to simulate crash right after RPC commits!
        if (markerUpdates === 4) {
          return { error: { message: "simulated crash before reconciliation_completed" } };
        }
      }
    });

    const tallyRun1 = emptyTally();
    await processSubmitter(
      fake.client,
      [subB],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipBuf)
      },
      tallyRun1
    );
    // Promotion committed in Run 1, but marker cleanup failed before reconciliation_completed!
    assertEquals(fake.submissions.find((s) => s.id === 942)?.is_active, true);
    assertEquals(fake.rpcCalls.length, 1);
    assertEquals(fake.errors.length, 1);
    assertEquals(fake.errors[0].data.expected_active_submission_id, 941);
    assertEquals(fake.errors[0].data.reconciliation_completed, undefined);
    assertEquals(typeof fake.errors[0].data.reconciliation_audit_id, "number");

    // Staff manually selects A again!
    fake.simulateStaffActivation(941, "staff-user-42");
    assertEquals(fake.submissions.find((s) => s.id === 941)?.is_active, true);
    assertEquals(fake.submissions.find((s) => s.id === 942)?.is_active, false);

    // Dry-run preview must agree with --apply (would skip rather than would set).
    const dryPreview = await reconcileActive(fake.client, 7, subB, false, new Set([942]), new Map([[942, 941]]));
    assertEquals(dryPreview.deferred, false);
    assertEquals(dryPreview.message.startsWith("would skip"), true);

    // Run 2 retries -> inspects `public.audit`, sees B was ALREADY promoted in Run 1 after
    // `reconciliation_audit_id`, does NOT call `submission_promote_to_active` again, preserves A,
    // and cleans up B's marker!
    const tallyRun2 = emptyTally();
    const markerInfoRun2 = new Map<number, CandidateMarkerInfo>([
      [
        942,
        {
          state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
          reconciliationCompleted: false,
          expectedActiveSubmissionId: 941
        }
      ]
    ]);
    await processSubmitter(
      fake.client,
      [subB],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone"))
      },
      tallyRun2,
      markerInfoRun2
    );

    assertEquals(tallyRun2.error, 0);
    // No second promotion RPC call!
    assertEquals(fake.rpcCalls.length, 1);
    // Staff's selection of A remains active!
    assertEquals(fake.submissions.find((s) => s.id === 941)?.is_active, true);
    assertEquals(fake.submissions.find((s) => s.id === 942)?.is_active, false);
    assertEquals(fake.errors.length, 0);
  }
);

Deno.test(
  "recoverOne: isolates binary storage keys per claim runId and scopes clearFiles/post-ingest cleanup by row ID",
  async () => {
    const sub: FakeSubmissionRow = {
      id: 951,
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
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const zipBuf = await makeZip({
      "src/main.ts": "export const x = 1;\n",
      "assets/pic.png": pngBytes
    });

    const fake = makeFakeSupabase({
      submissions: [sub],
      errors: [{ id: "err-951", submission_id: 951, data: { error_type: "empty_submission" } }]
    });

    const outcome = await recoverOne(fake.client, sub, {
      assignmentId: 7,
      matcher: (p) => p.endsWith(".ts"),
      handoutHashes: new Set(),
      apply: true,
      runId: "attempt-run-951",
      cloneRepo: () => Promise.resolve(zipBuf)
    });

    assertEquals(outcome, "recovered");
    assertEquals(fake.storageUploads.length, 1);
    assertEquals(
      fake.storageUploads[0].key,
      "classes/1/profiles/p-1/submissions/951/files/attempts/attempt-run-951/assets/pic.png"
    );
    assertEquals(fake.storageUploads[0].upsert, false);
  }
);

Deno.test(
  "processSubmitter: preserves force-push A->B reactivation, anchors crash-retry baselines to original promotion audit, and defers baseline advancement while a newer marker holds a cleanup lease",
  async () => {
    const subA: FakeSubmissionRow = {
      id: 961,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "aaaaaaa111111",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const subB: FakeSubmissionRow = {
      ...subA,
      id: 962,
      sha: "bbbbbbb222222",
      ordinal: 2,
      is_active: false,
      is_empty_submission: true
    };
    const subC: FakeSubmissionRow = {
      ...subA,
      id: 963,
      sha: "ccccccc333333",
      ordinal: 3,
      is_active: false,
      is_empty_submission: true
    };
    const zipB = await makeZip({ "src/main.ts": "export const b = 2;\n" });
    const zipC = await makeZip({ "src/main.ts": "export const c = 3;\n", "src/extra.py": "x = 3\n" });
    const hashCUnderPass1Globs = combinedHash({
      "src/main.ts": sha256Hex(Buffer.from("export const c = 3;\n", "utf-8"))
    });

    // Case 1: Force-push revert to A then back to B (service-role, user_id = null) after Pass 1
    // promoted B -> Pass 2 MUST preserve B instead of overwriting it with C!
    const fakeForcePush = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        { id: "err-962", submission_id: 962, data: { error_type: "empty_submission", displaced_submission_id: 961 } },
        { id: "err-963", submission_id: 963, data: { error_type: "empty_submission", displaced_submission_id: 961 } }
      ],
      handoutHashes: new Set([hashCUnderPass1Globs])
    });
    await processSubmitter(
      fakeForcePush.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        cloneRepo: (_repo, sha) => Promise.resolve(sha === subB.sha ? zipB : zipC)
      },
      emptyTally()
    );
    assertEquals(fakeForcePush.submissions.find((s) => s.id === 962)?.is_active, true);
    // Simulate service-role force-push revert to A, then force-push back to B (user_id = null).
    const rowA = fakeForcePush.submissions.find((s) => s.id === 961)!;
    const rowB = fakeForcePush.submissions.find((s) => s.id === 962)!;
    fakeForcePush.recordSubmissionAudit({ ...rowB, is_active: true }, { ...rowB, is_active: false }, null);
    fakeForcePush.recordSubmissionAudit({ ...rowA, is_active: false }, { ...rowA, is_active: true }, null);
    fakeForcePush.recordSubmissionAudit({ ...rowA, is_active: true }, { ...rowA, is_active: false }, null);
    fakeForcePush.recordSubmissionAudit({ ...rowB, is_active: false }, { ...rowB, is_active: true }, null);

    const tallyForcePush = emptyTally();
    await processSubmitter(
      fakeForcePush.client,
      [subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts") || p.endsWith(".py"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipC)
      },
      tallyForcePush
    );
    assertEquals(tallyForcePush.recovered, 1);
    assertEquals(tallyForcePush.error, 0);
    assertEquals(fakeForcePush.submissions.find((s) => s.id === 962)?.is_active, true);
    assertEquals(fakeForcePush.submissions.find((s) => s.id === 963)?.is_active, false);

    // Case 2: Pass 1 promotes B while C holds a webhook `cleanup_lease_id` -> Pass 1 MUST defer
    // advancing C's baseline (keeping B's pending marker) so releasing C's lease cannot discard it;
    // then staff selects A and re-selects B before Pass 1 retries -> retry anchors C's baseline to
    // B's ORIGINAL promotion audit ID, so Pass 2 STILL preserves staff-selected B!
    const fakeLeased = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        { id: "err-962", submission_id: 962, data: { error_type: "empty_submission", displaced_submission_id: 961 } },
        {
          id: "err-963",
          submission_id: 963,
          data: {
            error_type: "empty_submission",
            displaced_submission_id: 961,
            cleanup_lease_id: "active-webhook-lease",
            cleanup_leased_at: new Date().toISOString()
          }
        }
      ],
      handoutHashes: new Set([hashCUnderPass1Globs])
    });
    const tallyLeased = emptyTally();
    await processSubmitter(
      fakeLeased.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        cloneRepo: (_repo, sha) => Promise.resolve(sha === subB.sha ? zipB : zipC)
      },
      tallyLeased
    );
    // B was promoted, C was NOT mutated while leased, and B's pending marker was retained!
    assertEquals(fakeLeased.submissions.find((s) => s.id === 962)?.is_active, true);
    assertEquals(tallyLeased.error, 1);
    const errC = fakeLeased.errors.find((e) => e.submission_id === 963)!;
    assertEquals(errC.data.recovery_baseline_active_id, undefined);
    assertEquals(
      fakeLeased.errors.some((e) => e.submission_id === 962),
      true
    );

    // Webhook releases C's lease (overwriting with pre-lease data), AND staff selects A then re-selects B.
    delete errC.data.cleanup_lease_id;
    delete errC.data.cleanup_leased_at;
    fakeLeased.simulateStaffActivation(961, "staff-1");
    fakeLeased.simulateStaffActivation(962, "staff-1");

    // Pass 1 retry runs: sees B is already active, anchors C's baseline to B's ORIGINAL promotion
    // audit ID (BEFORE staff's A->B selections!), and deletes B's pending marker.
    const tallyRetry = emptyTally();
    await processSubmitter(
      fakeLeased.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        cloneRepo: (_repo, sha) => Promise.resolve(sha === subB.sha ? zipB : zipC)
      },
      tallyRetry,
      new Map([
        [
          962,
          {
            state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            reconciliationCompleted: false,
            expectedActiveSubmissionId: 961
          }
        ],
        [963, { state: "empty_submission", reconciliationCompleted: false }]
      ])
    );
    assertEquals(tallyRetry.error, 0);
    assertEquals(errC.data.recovery_baseline_active_id, 962);
    assertEquals(
      fakeLeased.errors.some((e) => e.submission_id === 962),
      false
    );

    // Pass 2 recovers C -> sees staff's re-selection of B occurred AFTER the anchored promotion
    // audit ID and preserves B!
    const tallyPass2 = emptyTally();
    await processSubmitter(
      fakeLeased.client,
      [subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts") || p.endsWith(".py"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipC)
      },
      tallyPass2
    );
    assertEquals(tallyPass2.recovered, 1);
    assertEquals(tallyPass2.error, 0);
    assertEquals(fakeLeased.submissions.find((s) => s.id === 962)?.is_active, true);
    assertEquals(fakeLeased.submissions.find((s) => s.id === 963)?.is_active, false);
  }
);

Deno.test(
  "processSubmitter: reconciles deferred baseline when C becomes recoverable, preserves staff activation of B before RPC, reclaims expired cleanup lease, and preserves pre-RPC force-push reactivation",
  async () => {
    const subA: FakeSubmissionRow = {
      id: 971,
      class_id: 1,
      assignment_id: 7,
      profile_id: "p-1",
      assignment_group_id: null,
      repository: "org/repo",
      sha: "aaaaaaa111111",
      ordinal: 1,
      is_active: true,
      is_not_graded: false,
      is_empty_submission: false,
      ingestion_pending: false,
      created_at: "2026-09-30T00:00:00Z"
    };
    const subB: FakeSubmissionRow = {
      ...subA,
      id: 972,
      sha: "bbbbbbb222222",
      ordinal: 2,
      is_active: false,
      is_empty_submission: true
    };
    const subC: FakeSubmissionRow = {
      ...subA,
      id: 973,
      sha: "ccccccc333333",
      ordinal: 3,
      is_active: false,
      is_empty_submission: true
    };
    const zipB = await makeZip({ "src/main.ts": "export const b = 2;\n" });
    const zipC = await makeZip({ "src/main.ts": "export const c = 3;\n", "src/extra.py": "x = 3\n" });
    const hashCUnderPass1Globs = combinedHash({
      "src/main.ts": sha256Hex(Buffer.from("export const c = 3;\n", "utf-8"))
    });

    // 1. Pass 1 promotes B while C holds a live cleanup lease -> B keeps pending marker, C keeps
    // displaced A. Then C's lease releases AND config is fixed so C is now recoverable on the very
    // next run -> reconciling B's deferred baseline lets C advance over B!
    const fakeDeferredThenFixed = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        { id: "err-972", submission_id: 972, data: { error_type: "empty_submission", displaced_submission_id: 971 } },
        {
          id: "err-973",
          submission_id: 973,
          data: {
            error_type: "empty_submission",
            displaced_submission_id: 971,
            cleanup_lease_id: "live-lease",
            cleanup_leased_at: new Date().toISOString()
          }
        }
      ],
      handoutHashes: new Set([hashCUnderPass1Globs])
    });
    const tallyDeferred = emptyTally();
    await processSubmitter(
      fakeDeferredThenFixed.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        cloneRepo: (_repo, sha) => Promise.resolve(sha === subB.sha ? zipB : zipC)
      },
      tallyDeferred
    );
    assertEquals(tallyDeferred.error, 1);
    assertEquals(fakeDeferredThenFixed.submissions.find((s) => s.id === 972)?.is_active, true);
    // Lease ends and config is fixed before retry: C is now recoverable alongside B's pending marker.
    const err973 = fakeDeferredThenFixed.errors.find((e) => e.submission_id === 973)!;
    delete err973.data.cleanup_lease_id;
    delete err973.data.cleanup_leased_at;
    const tallyCombined = emptyTally();
    await processSubmitter(
      fakeDeferredThenFixed.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts") || p.endsWith(".py"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipC)
      },
      tallyCombined,
      new Map([
        [
          972,
          {
            state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            reconciliationCompleted: false,
            expectedActiveSubmissionId: 971
          }
        ],
        [973, { state: "empty_submission", reconciliationCompleted: false }]
      ])
    );
    assertEquals(tallyCombined.error, 0);
    assertEquals(fakeDeferredThenFixed.submissions.find((s) => s.id === 973)?.is_active, true);
    assertEquals(fakeDeferredThenFixed.errors.length, 0);

    // 2. Run 1 persists expected_active_submission_id on B and crashes BEFORE promotion RPC; staff
    // manually activates B (`user_id = "staff-1"`). Retry sees B active via staff (NOT recovery),
    // so it does NOT advance C's baseline to B -> Pass 2 preserves staff-selected B!
    const fakeStaffActivatedB = makeFakeSupabase({
      submissions: [{ ...subA, is_active: true }, { ...subB, is_empty_submission: false }, subC],
      errors: [
        {
          id: "err-972",
          submission_id: 972,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            displaced_submission_id: 971,
            expected_active_submission_id: 971,
            reconciliation_audit_id: 0
          }
        },
        { id: "err-973", submission_id: 973, data: { error_type: "empty_submission", displaced_submission_id: 971 } }
      ],
      handoutHashes: new Set([hashCUnderPass1Globs])
    });
    fakeStaffActivatedB.simulateStaffActivation(972, "staff-1");
    await processSubmitter(
      fakeStaffActivatedB.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        cloneRepo: () => Promise.resolve(zipC)
      },
      emptyTally(),
      new Map([
        [
          972,
          {
            state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            reconciliationCompleted: false,
            expectedActiveSubmissionId: 971
          }
        ],
        [973, { state: "empty_submission", reconciliationCompleted: false }]
      ])
    );
    // C's baseline MUST NOT have been advanced to B because staff activated B!
    const err973Staff = fakeStaffActivatedB.errors.find((e) => e.submission_id === 973)!;
    assertEquals(err973Staff.data.recovery_baseline_active_id, undefined);
    // Pass 2 recovers C -> preserves staff-selected B!
    await processSubmitter(
      fakeStaffActivatedB.client,
      [subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts") || p.endsWith(".py"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.resolve(zipC)
      },
      emptyTally()
    );
    assertEquals(fakeStaffActivatedB.submissions.find((s) => s.id === 972)?.is_active, true);
    assertEquals(fakeStaffActivatedB.submissions.find((s) => s.id === 973)?.is_active, false);

    // 3. Expired cleanup lease (> RECOVERY_CLAIM_STALE_MS old) on C is reclaimed during baseline
    // advancement so a crashed webhook never blocks Pass 1 cleanup forever.
    const nowMs = Date.parse("2026-12-16T12:00:00.000Z");
    const fakeExpiredLease = makeFakeSupabase({
      submissions: [subA, subB, subC],
      errors: [
        { id: "err-972", submission_id: 972, data: { error_type: "empty_submission", displaced_submission_id: 971 } },
        {
          id: "err-973",
          submission_id: 973,
          data: {
            error_type: "empty_submission",
            displaced_submission_id: 971,
            cleanup_lease_id: "crashed-webhook-lease",
            cleanup_leased_at: new Date(nowMs - RECOVERY_CLAIM_STALE_MS - 5000).toISOString()
          }
        }
      ],
      handoutHashes: new Set([hashCUnderPass1Globs])
    });
    const tallyExpired = emptyTally();
    await processSubmitter(
      fakeExpiredLease.client,
      [subB, subC],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set([hashCUnderPass1Globs]),
        apply: true,
        now: () => nowMs,
        cloneRepo: (_repo, sha) => Promise.resolve(sha === subB.sha ? zipB : zipC)
      },
      tallyExpired
    );
    assertEquals(tallyExpired.error, 0);
    const err973Expired = fakeExpiredLease.errors.find((e) => e.submission_id === 973)!;
    assertEquals(err973Expired.data.cleanup_lease_id, undefined);
    assertEquals(err973Expired.data.recovery_baseline_active_id, 972);

    // 4. Pre-RPC crash + force-push to older submission X and back to A (`user_id = null`) ->
    // retry detects intentional force-push reactivation of A and skips promoting B!
    const subX: FakeSubmissionRow = { ...subA, id: 970, sha: "0000000abcdef", ordinal: 0, is_active: false };
    const fakePreRpcForcePush = makeFakeSupabase({
      submissions: [subX, { ...subA, is_active: true }, { ...subB, is_empty_submission: false }],
      errors: [
        {
          id: "err-972",
          submission_id: 972,
          is_private: true,
          data: {
            error_type: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            displaced_submission_id: 971,
            expected_active_submission_id: 971,
            reconciliation_audit_id: 0
          }
        }
      ]
    });
    // Force-push to X then back to A (both service-role, user_id = null).
    fakePreRpcForcePush.recordSubmissionAudit({ ...subA, is_active: true }, { ...subA, is_active: false }, null);
    fakePreRpcForcePush.recordSubmissionAudit({ ...subX, is_active: false }, { ...subX, is_active: true }, null);
    fakePreRpcForcePush.recordSubmissionAudit({ ...subX, is_active: true }, { ...subX, is_active: false }, null);
    fakePreRpcForcePush.recordSubmissionAudit({ ...subA, is_active: false }, { ...subA, is_active: true }, null);

    const tallyPreRpc = emptyTally();
    await processSubmitter(
      fakePreRpcForcePush.client,
      [subB],
      {
        assignmentId: 7,
        matcher: (p) => p.endsWith(".ts"),
        handoutHashes: new Set(),
        apply: true,
        cloneRepo: () => Promise.reject(new Error("must not clone"))
      },
      tallyPreRpc,
      new Map([
        [
          972,
          {
            state: EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
            reconciliationCompleted: false,
            expectedActiveSubmissionId: 971
          }
        ]
      ])
    );
    assertEquals(tallyPreRpc.error, 0);
    assertEquals(fakePreRpcForcePush.rpcCalls.length, 0);
    assertEquals(fakePreRpcForcePush.submissions.find((s) => s.id === 971)?.is_active, true);
    assertEquals(fakePreRpcForcePush.errors.length, 0);
  }
);
