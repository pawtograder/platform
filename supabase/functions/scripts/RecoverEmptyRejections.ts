#!/usr/bin/env -S deno run --allow-env --allow-net

/**
 * RecoverEmptyRejections.ts - re-ingest push-direct submissions that were wrongly rejected as
 * "identical to the starter code".
 *
 * Why this exists: the push-direct path (PushDirectSubmission.ts, repo-only assignments) decides
 * emptiness by hashing only the files matched by the autograder's `submissionFiles` globs and
 * comparing that against `assignment_handout_file_hashes`. When those globs do not cover the files
 * students actually edit (e.g. the template default of java/arr/py/md on a TypeScript project), every
 * real push hashes to the same README-only set as the handout and is retained as an inactive,
 * fileless rejection with an `empty_submission` workflow_run_error. Fixing pawtograder.yml fixes
 * future pushes, but the rejected rows stay rejected: a webhook redelivery treats an existing
 * `empty_submission` row as final, and it skips any push that is no longer the branch head.
 *
 * What it does, for one assignment:
 *   1. Finds every completed push-direct submission (run_number = run_attempt = 0) carrying an
 *      `empty_submission` rejection (or an interrupted recovery marker from an earlier run),
 *      grouped by submitter and ordered by ordinal (= push order). Rows with `ingestion_pending`
 *      still true are deferred until their original webhook delivery settles.
 *   2. Re-evaluates each against the CURRENT `submissionFiles` and handout hashes. Fix the config
 *      before running this. Every recorded handout revision is rehashed under the current globs
 *      (the grader-repo push only reseeds the latest one); with --apply, stale rows are rewritten.
 *   3. With --apply, verifies the zip in memory (size limits + handout hash), acquires an exclusive
 *      conditional CAS claim on the `workflow_run_error` row (`empty_submission_recovering`,
 *      mutually exclusive with concurrent recovery runs and webhook cleanup leases), re-ingests into
 *      the SAME submission row (preserving ordinal, created_at and grading review), clears
 *      `is_empty_submission` (asserting `ingestion_pending = false`), and advances the marker to
 *      private `empty_submission_recovery_pending` (so webhook deliveries treat the row as complete
 *      and a retry never clears completed files).
 *   4. With --apply, makes each affected submitter's newest gradeable push active when recovery
 *      uncovers a newer push or replaces a non-gradeable active row (none, rejected, or fileless
 *      manual stub), while preserving intentional activations of earlier accepted commits (e.g. a
 *      force-push revert or manual staff selection) and deferring if an active push is currently
 *      `ingestion_pending`. The swap persists its expected active submission id before running in
 *      one transaction through `submission_promote_to_active` (conditional CAS under the full
 *      submitter lock order, firing the deferred deactivation trigger with `successor_is_active`
 *      to move/reopen review assignments and unrelease any reopened grading review). Individual
 *      activation is skipped if the student has since moved into an assignment group.
 *   5. Marks `reconciliation_completed` on the recovery-pending markers and deletes them only after
 *      reconciliation succeeds, so retrying failed marker cleanup never re-runs activation or
 *      overwrites an intervening manual activation.
 *
 * Deadlines are not re-checked: the webhook applies its deadline gate before inserting, so every
 * row this script touches was already on time when it was pushed.
 *
 * Usage:
 *   # Dry run (default): report what would be recovered, write nothing
 *   deno run --allow-env --allow-net --allow-read --env-file=.env.prod \
 *     supabase/functions/scripts/RecoverEmptyRejections.ts <assignment_id>
 *
 *   # Try one repository first
 *   deno run ... RecoverEmptyRejections.ts <assignment_id> --repo <owner>/<repo> --apply
 *
 *   # Everything
 *   deno run ... RecoverEmptyRejections.ts <assignment_id> --apply
 *
 * Environment Variables:
 *   SUPABASE_URL: Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY: Supabase service role key
 *   GITHUB_APP_ID: GitHub App ID
 *   GITHUB_PRIVATE_KEY_STRING: GitHub App private key
 *
 * Afterwards, backfill the code-symbol index for the recovered rows:
 *   npx tsx scripts/ReindexSubmissions.ts --assignment <assignment_id>
 */

import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import micromatch from "npm:micromatch";
import { Buffer } from "node:buffer";
import { Database, Json } from "../_shared/SupabaseTypes.d.ts";
import { PawtograderConfig } from "../_shared/PawtograderYml.d.ts";
import { cloneRepository } from "../_shared/GitHubWrapper.ts";
import {
  computeHandoutFileHashesForCommit,
  describeHandoutSeedResult,
  HandoutHashCaches,
  seedHandoutFileHashes
} from "../_shared/handoutFileHashes.ts";
import {
  EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
  EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE
} from "../_shared/PushDirectSubmission.ts";
import {
  computeEmptyCheckHashFromZip,
  IngestionOwnershipLostError,
  ingestSubmissionFilesFromZip,
  SubmissionFileTooLargeError,
  SubmissionTooLargeError,
  type ZipSizeLimits
} from "../_shared/SubmissionIngestion.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

/* eslint-disable no-console */

/** Mirrors REJECTION_ERROR_TYPES in PushDirectSubmission.ts: rows carrying these are never promoted. */
const REJECTION_ERROR_TYPES = new Set(["file_too_large", "submission_too_large", "empty_submission", "after_due_date"]);
const NON_EMPTY_REJECTION_TYPES = new Set(["file_too_large", "submission_too_large", "after_due_date"]);
const BLOCKING_ERROR_TYPES = new Set([...REJECTION_ERROR_TYPES, EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE]);

/** Matches INGESTION_STALE_MS in PushDirectSubmission.ts: live claims/leases younger than this are not stolen. */
export const RECOVERY_CLAIM_STALE_MS = 10 * 60 * 1000;
/** Renew an active recovery claim well before it expires during large multi-file ingestions. */
export const RECOVERY_CLAIM_RENEW_MS = 2 * 60 * 1000;

export type RecoveryMarkerState =
  | "empty_submission"
  | typeof EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE
  | typeof EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE;

export type CandidateMarkerInfo = {
  state: RecoveryMarkerState;
  reconciliationCompleted: boolean;
  expectedActiveSubmissionId?: number | null;
};

export type Submission = Pick<
  Database["public"]["Tables"]["submissions"]["Row"],
  | "id"
  | "class_id"
  | "profile_id"
  | "assignment_group_id"
  | "repository"
  | "sha"
  | "ordinal"
  | "is_active"
  | "is_not_graded"
  | "created_at"
> & {
  ingestion_pending?: boolean;
};

/** PostgREST caps every response at max_rows (1000), silently. Page anything that can exceed it. */
const PAGE_SIZE = 1000;

export type Outcome = "recovered" | "would_recover" | "still_empty" | "unknown" | "too_large" | "error";

export type ParsedArgs = { assignmentId: number; apply: boolean; repo?: string };

export type ReconcileResult = { deferred: boolean; message: string };

export function parseArgs(argv: string[]): ParsedArgs {
  const opts: { assignmentId?: number; apply: boolean; repo?: string } = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--repo" || arg.startsWith("--repo=")) {
      if (opts.repo !== undefined) {
        throw new Error("Duplicate --repo argument");
      }
      const value = arg === "--repo" ? argv[++i] : arg.slice("--repo=".length);
      if (!value || value.trim() === "" || value.startsWith("-")) {
        throw new Error("--repo requires a non-empty <owner>/<repo> value");
      }
      opts.repo = value;
    } else if (opts.assignmentId === undefined && /^\d+$/.test(arg)) {
      const id = Number(arg);
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(`Invalid assignment_id: ${arg}`);
      }
      opts.assignmentId = id;
    } else {
      throw new Error(`Unrecognized argument: ${arg}`);
    }
  }
  if (opts.assignmentId === undefined) {
    throw new Error("Usage: RecoverEmptyRejections.ts <assignment_id> [--repo owner/name] [--apply]");
  }
  return opts as ParsedArgs;
}

/** Submitter key, scoped exactly like the one-active-submission unique indexes. */
export function submitterKey(s: Pick<Submission, "assignment_group_id" | "profile_id">): string {
  return s.assignment_group_id ? `group:${s.assignment_group_id}` : `profile:${s.profile_id}`;
}

/**
 * Every row of a query, one page at a time. `page` must build a fresh query per call (a postgrest
 * builder is mutable) with a total order, so pages neither overlap nor skip rows.
 */
async function fetchAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    out.push(...(data ?? []));
    if ((data ?? []).length < PAGE_SIZE) return out;
  }
}

async function chunkedIn<T>(ids: number[], fetch: (chunk: number[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 100) out.push(...(await fetch(ids.slice(i, i + 100))));
  return out;
}

type WorkflowErrorId = Database["public"]["Tables"]["workflow_run_error"]["Row"]["id"];

type WorkflowErrorRow = {
  id: WorkflowErrorId;
  submission_id: number | null;
  data: Json | null;
};

function asDataObject(data: Json | null): Record<string, Json | undefined> {
  return data && typeof data === "object" && !Array.isArray(data)
    ? ({ ...(data as Record<string, Json | undefined>) } as Record<string, Json | undefined>)
    : {};
}

async function loadWorkflowErrorRows(supabase: SupabaseClient<Database>, ids: number[]): Promise<WorkflowErrorRow[]> {
  return await chunkedIn(ids, (chunk) =>
    fetchAll((from, to) =>
      supabase
        .from("workflow_run_error")
        .select("id, submission_id, data")
        .in("submission_id", chunk)
        .order("id")
        .range(from, to)
    )
  );
}

/** Map of submission id -> set of blocking error types (rejections or in-progress recovery). */
async function loadBlockingErrors(
  supabase: SupabaseClient<Database>,
  ids: number[]
): Promise<Map<number, Set<string>>> {
  const rows = await loadWorkflowErrorRows(supabase, ids);
  const out = new Map<number, Set<string>>();
  for (const r of rows) {
    const t = (r.data as { error_type?: string } | null)?.error_type;
    if (!r.submission_id || !t || !BLOCKING_ERROR_TYPES.has(t)) continue;
    let set = out.get(r.submission_id);
    if (!set) {
      set = new Set();
      out.set(r.submission_id, set);
    }
    set.add(t);
  }
  return out;
}

function hasBlockingError(errors: Map<number, Set<string>>, submissionId: number): boolean {
  const set = errors.get(submissionId);
  return set !== undefined && set.size > 0;
}

/**
 * Determine whether a submission's workflow_run_error rows make it a recovery candidate, and which
 * stage it is in. Rows carrying another permanent rejection (e.g. `after_due_date`, `too_large`)
 * are excluded.
 */
export function classifyCandidateMarker(types: Set<string> | undefined): RecoveryMarkerState | null {
  if (!types) return null;
  for (const t of types) {
    if (NON_EMPTY_REJECTION_TYPES.has(t)) return null;
  }
  if (types.has("empty_submission")) return "empty_submission";
  if (types.has(EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE)) return EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE;
  if (types.has(EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE)) return EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE;
  return null;
}

function extractCandidateInfo(rows: WorkflowErrorRow[]): CandidateMarkerInfo | null {
  const types = new Set<string>();
  let reconciliationCompleted = true;
  let hasPendingRow = false;
  let expectedActiveSubmissionId: number | null | undefined = undefined;
  for (const r of rows) {
    const d = asDataObject(r.data);
    const t = typeof d.error_type === "string" ? d.error_type : undefined;
    if (!t) continue;
    types.add(t);
    if (t === EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE) {
      hasPendingRow = true;
      if (d.reconciliation_completed !== true) reconciliationCompleted = false;
      if (typeof d.expected_active_submission_id === "number") {
        expectedActiveSubmissionId = d.expected_active_submission_id;
      }
    }
  }
  const state = classifyCandidateMarker(types);
  if (!state) return null;
  return {
    state,
    reconciliationCompleted:
      state === EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE && hasPendingRow && reconciliationCompleted,
    expectedActiveSubmissionId
  };
}

type RecoveryClaim = {
  rowId: WorkflowErrorId;
  runId: string;
  claimedAtMs: number;
  baseData: Record<string, Json | undefined>;
};

/**
 * Acquire an exclusive conditional CAS claim on the submission's `workflow_run_error` row before
 * modifying files. Serializes against both concurrent `--apply` runs and `PushDirectSubmission.ts`
 * webhook cleanup leases (`cleanup_lease_id`) through Postgres's row lock on `workflow_run_error`.
 */
async function claimForRecovery(
  supabase: SupabaseClient<Database>,
  submissionId: number,
  runId: string,
  nowFn: () => number
): Promise<RecoveryClaim> {
  const rows = await fetchAll((from, to) =>
    supabase.from("workflow_run_error").select("id, data").eq("submission_id", submissionId).order("id").range(from, to)
  );
  const candidate = rows.find((r) => {
    const t = asDataObject(r.data).error_type;
    return t === "empty_submission" || t === EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE;
  });
  if (!candidate) {
    throw new Error(
      `Submission ${submissionId} has no claimable empty_submission marker (already recovered or changed concurrently)`
    );
  }
  const nowMs = nowFn();
  const existingData = asDataObject(candidate.data);
  const currentType = existingData.error_type as string;

  const prevLeaseId = typeof existingData.cleanup_lease_id === "string" ? existingData.cleanup_lease_id : null;
  const prevLeasedAtStr = typeof existingData.cleanup_leased_at === "string" ? existingData.cleanup_leased_at : null;
  const prevLeasedAt = prevLeasedAtStr ? Date.parse(prevLeasedAtStr) : NaN;
  if (prevLeaseId && Number.isFinite(prevLeasedAt) && nowMs - prevLeasedAt < RECOVERY_CLAIM_STALE_MS) {
    throw new Error(`Submission ${submissionId} is currently held by webhook cleanup; retry after cleanup completes`);
  }

  const prevRunId = typeof existingData.recovery_run_id === "string" ? existingData.recovery_run_id : null;
  const prevClaimedAtStr =
    typeof existingData.recovery_claimed_at === "string" ? existingData.recovery_claimed_at : null;
  const prevClaimedAt = prevClaimedAtStr ? Date.parse(prevClaimedAtStr) : NaN;
  if (
    currentType === EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE &&
    prevRunId !== runId &&
    Number.isFinite(prevClaimedAt) &&
    nowMs - prevClaimedAt < RECOVERY_CLAIM_STALE_MS
  ) {
    throw new Error(
      `Submission ${submissionId} recovery claim is held by another live run (${prevRunId ?? "unknown"})`
    );
  }

  const baseData: Record<string, Json | undefined> = { ...existingData };
  delete baseData.cleanup_lease_id;
  delete baseData.cleanup_leased_at;
  delete baseData.recovery_run_id;
  delete baseData.recovery_claimed_at;
  delete baseData.reconciliation_completed;
  delete baseData.expected_active_submission_id;
  delete baseData.reconciliation_audit_id;
  delete baseData.reconciliation_audit_at;

  const claimedData: Record<string, Json | undefined> = {
    ...baseData,
    error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
    recovery_run_id: runId,
    recovery_claimed_at: new Date(nowMs).toISOString()
  };

  const prevBaselineId =
    typeof existingData.recovery_baseline_active_id === "number" ? existingData.recovery_baseline_active_id : null;
  const prevBaselineAuditId =
    typeof existingData.recovery_baseline_audit_id === "number" ? existingData.recovery_baseline_audit_id : null;

  let q = supabase
    .from("workflow_run_error")
    .update({ is_private: true, data: claimedData })
    .eq("id", candidate.id)
    .eq("data->>error_type", currentType);
  q = prevLeaseId ? q.eq("data->>cleanup_lease_id", prevLeaseId) : q.is("data->>cleanup_lease_id", null);
  q = prevLeasedAtStr ? q.eq("data->>cleanup_leased_at", prevLeasedAtStr) : q.is("data->>cleanup_leased_at", null);
  q = prevRunId ? q.eq("data->>recovery_run_id", prevRunId) : q.is("data->>recovery_run_id", null);
  q = prevClaimedAtStr
    ? q.eq("data->>recovery_claimed_at", prevClaimedAtStr)
    : q.is("data->>recovery_claimed_at", null);
  // Fence against concurrent recovery baseline writes so acquiring this claim never drops them.
  q =
    prevBaselineId !== null
      ? q.eq("data->>recovery_baseline_active_id", String(prevBaselineId))
      : q.is("data->>recovery_baseline_active_id", null);
  q =
    prevBaselineAuditId !== null
      ? q.eq("data->>recovery_baseline_audit_id", String(prevBaselineAuditId))
      : q.is("data->>recovery_baseline_audit_id", null);

  const { data: updated, error } = await q.select("id");
  if (error) throw error;
  if (!updated || updated.length !== 1) {
    throw new Error(`Submission ${submissionId} marker changed concurrently before recovery claim succeeded`);
  }
  return { rowId: candidate.id, runId, claimedAtMs: nowMs, baseData };
}

/**
 * Renew `recovery_claimed_at` while still owning `claim.runId`, fencing subsequent file writes if
 * ownership was ever lost.
 */
async function renewRecoveryClaimIfNeeded(
  supabase: SupabaseClient<Database>,
  claim: RecoveryClaim,
  nowMs: number,
  renewIntervalMs: number
): Promise<void> {
  if (nowMs - claim.claimedAtMs < renewIntervalMs) return;
  const renewedData: Record<string, Json | undefined> = {
    ...claim.baseData,
    error_type: EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE,
    recovery_run_id: claim.runId,
    recovery_claimed_at: new Date(nowMs).toISOString()
  };
  const { data: updated, error } = await supabase
    .from("workflow_run_error")
    .update({ is_private: true, data: renewedData })
    .eq("id", claim.rowId)
    .eq("data->>error_type", EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE)
    .eq("data->>recovery_run_id", claim.runId)
    .select("id");
  if (error) throw error;
  if (!updated || updated.length !== 1) {
    throw new IngestionOwnershipLostError(
      `Lost recovery claim on workflow_run_error ${claim.rowId} during file ingestion`
    );
  }
  claim.claimedAtMs = nowMs;
}

/** Verify that this run still owns `claim` in `workflow_run_error` before running destructive rollback. */
async function stillOwnsRecoveryClaim(supabase: SupabaseClient<Database>, claim: RecoveryClaim): Promise<boolean> {
  const { data, error } = await supabase
    .from("workflow_run_error")
    .select("id")
    .eq("id", claim.rowId)
    .eq("data->>error_type", EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE)
    .eq("data->>recovery_run_id", claim.runId)
    .limit(1);
  return !error && Array.isArray(data) && data.length === 1;
}

/** Finalize or restore a claimed marker row, conditioned on still owning `claim.runId`. */
async function releaseRecoveryClaim(
  supabase: SupabaseClient<Database>,
  claim: RecoveryClaim,
  toType: "empty_submission" | typeof EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE,
  isPrivate: boolean
): Promise<void> {
  const nextData: Record<string, Json | undefined> = {
    ...claim.baseData,
    error_type: toType
  };
  const { data: updated, error } = await supabase
    .from("workflow_run_error")
    .update({ is_private: isPrivate, data: nextData })
    .eq("id", claim.rowId)
    .eq("data->>error_type", EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE)
    .eq("data->>recovery_run_id", claim.runId)
    .select("id");
  if (error) throw error;
  if (!updated || updated.length !== 1) {
    throw new Error(`Lost recovery claim on workflow_run_error ${claim.rowId} before transitioning to ${toType}`);
  }
}

async function getSubmissionAuditWatermark(
  supabase: SupabaseClient<Database>,
  classId: number
): Promise<AuditWatermark> {
  const { data, error } = await supabase
    .from("audit")
    .select("id, created_at")
    .eq("class_id", classId)
    .eq("table", "submissions")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(1);
  if (error) throw error;
  const latest = data?.[0];
  return {
    id: typeof latest?.id === "number" ? latest.id : 0,
    createdAt: typeof latest?.created_at === "string" ? latest.created_at : null
  };
}

type AuditWatermark = { id: number; createdAt: string | null };
type ActivationAuditRow = AuditWatermark & { userId: string | null };

/**
 * Find the earliest `is_active: false -> true` audit row for `submissionId` after `since`.
 * Used both to detect whether a recovery promotion already committed before a crash (and verify
 * whether it was a service-role promotion vs. a manual staff activation) and to anchor
 * `recovery_baseline_audit_id` to the exact promotion transaction (never a later retry timestamp).
 */
async function findFirstSubmissionActivationAuditSince(
  supabase: SupabaseClient<Database>,
  classId: number,
  submissionId: number,
  since: AuditWatermark,
  opts?: { userInitiatedOnly?: boolean }
): Promise<ActivationAuditRow | null> {
  let q = supabase
    .from("audit")
    .select("id, created_at, user_id")
    .eq("class_id", classId)
    .eq("table", "submissions")
    .gt("id", since.id)
    .eq("old->>is_active", "false")
    .eq("new->>is_active", "true")
    .eq("new->>id", String(submissionId))
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (since.createdAt) {
    q = q.gte("created_at", since.createdAt);
  }
  if (opts?.userInitiatedOnly) {
    q = q.not("user_id", "is", null);
  }
  const { data, error } = await q.limit(1);
  if (error) throw error;
  const row = data?.[0];
  if (!row || typeof row.id !== "number") return null;
  return {
    id: row.id,
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
    userId: typeof row.user_id === "string" ? row.user_id : null
  };
}

/**
 * Determine whether `currentId` (previously activated by an earlier recovery pass at `since`) was
 * subsequently re-selected intentionally by either:
 * - a manual staff/student activation (`user_id IS NOT NULL`), or
 * - a force-push revert to another existing submission of the same submitter followed by a
 *   force-push back to `currentId` (an `is_active: false -> true` UPDATE on another row of this
 *   submitter followed by an `is_active: false -> true` UPDATE on `currentId`).
 *
 * A new rejected push that was inserted (`INSERT`, `old IS NULL`) and then restored `currentId`
 * does NOT trigger this guard because no other existing row underwent an `UPDATE false -> true`.
 */
async function hasIntentionalReactivationSince(
  supabase: SupabaseClient<Database>,
  classId: number,
  submitterRowIds: Set<number>,
  currentId: number,
  since: AuditWatermark
): Promise<boolean> {
  const rows = await fetchAll((from, to) => {
    let q = supabase
      .from("audit")
      .select("id, user_id, new")
      .eq("class_id", classId)
      .eq("table", "submissions")
      .gt("id", since.id)
      .eq("old->>is_active", "false")
      .eq("new->>is_active", "true")
      .order("id", { ascending: true });
    if (since.createdAt) {
      q = q.gte("created_at", since.createdAt);
    }
    return q.range(from, to);
  });

  let sawOtherSubmitterRowActivated = false;
  for (const row of rows) {
    const newObj = asDataObject(row.new);
    const rawId = newObj.id;
    const subId = typeof rawId === "number" ? rawId : typeof rawId === "string" ? Number(rawId) : NaN;
    if (!Number.isFinite(subId) || !submitterRowIds.has(subId)) continue;
    if (subId === currentId) {
      if (row.user_id !== null && row.user_id !== undefined) return true;
      if (sawOtherSubmitterRowActivated) return true;
    } else {
      sawOtherSubmitterRowActivated = true;
    }
  }
  return false;
}

type PendingMarkerClaimResult =
  | {
      status: "claimed";
      expectedActiveId: number;
      wasAlreadyPersisted: boolean;
      auditWatermark: AuditWatermark | null;
    }
  | { status: "already_reconciled" }
  | { status: "contended" };

/**
 * Conditionally verify and record `expected_active_submission_id` (plus the pre-promotion `audit`
 * watermark on the first attempt) on an unreconciled `empty_submission_recovery_pending` marker
 * for `submissionId`.
 * - `"claimed"`: this run recorded/verified `expectedActiveId` on a live unreconciled marker.
 * - `"already_reconciled"`: the marker is already gone or has `reconciliation_completed = true`.
 * - `"contended"`: another live run modified the still-unreconciled marker concurrently; defer
 *   cleanup rather than deleting the marker before the winning run completes its promotion RPC.
 */
async function claimPendingMarkerForReconciliation(
  supabase: SupabaseClient<Database>,
  classId: number,
  submissionId: number,
  proposedExpectedActiveId: number
): Promise<PendingMarkerClaimResult> {
  const rows = await loadWorkflowErrorRows(supabase, [submissionId]);
  const pendingRow = rows.find((r) => asDataObject(r.data).error_type === EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE);
  if (!pendingRow) return { status: "already_reconciled" };
  const existingData = asDataObject(pendingRow.data);
  if (existingData.reconciliation_completed === true) return { status: "already_reconciled" };

  const existingExpected =
    typeof existingData.expected_active_submission_id === "number" ? existingData.expected_active_submission_id : null;
  const wasAlreadyPersisted = existingExpected !== null;
  const expectedToUse = existingExpected ?? proposedExpectedActiveId;

  let auditWatermark: AuditWatermark | null = null;
  if (wasAlreadyPersisted) {
    if (typeof existingData.reconciliation_audit_id === "number") {
      auditWatermark = {
        id: existingData.reconciliation_audit_id,
        createdAt:
          typeof existingData.reconciliation_audit_at === "string" ? existingData.reconciliation_audit_at : null
      };
    }
  } else {
    auditWatermark = await getSubmissionAuditWatermark(supabase, classId);
  }

  const nextData: Record<string, Json | undefined> = {
    ...existingData,
    expected_active_submission_id: expectedToUse
  };
  if (!wasAlreadyPersisted && auditWatermark !== null) {
    nextData.reconciliation_audit_id = auditWatermark.id;
    if (auditWatermark.createdAt) {
      nextData.reconciliation_audit_at = auditWatermark.createdAt;
    }
  }

  let q = supabase
    .from("workflow_run_error")
    .update({ data: nextData })
    .eq("id", pendingRow.id)
    .eq("data->>error_type", EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE)
    .is("data->>reconciliation_completed", null);
  q =
    existingExpected !== null
      ? q.eq("data->>expected_active_submission_id", String(existingExpected))
      : q.is("data->>expected_active_submission_id", null);
  const { data: updated, error } = await q.select("id");
  if (error) throw error;
  if (updated && updated.length === 1) {
    return { status: "claimed", expectedActiveId: expectedToUse, wasAlreadyPersisted, auditWatermark };
  }

  // Re-read to distinguish a completed reconciliation from another live run winning the CAS.
  const refreshed = await loadWorkflowErrorRows(supabase, [submissionId]);
  const stillPending = refreshed.find(
    (r) => asDataObject(r.data).error_type === EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE
  );
  if (!stillPending || asDataObject(stillPending.data).reconciliation_completed === true) {
    return { status: "already_reconciled" };
  }
  return { status: "contended" };
}

/**
 * Record durable recovery-activation provenance on newer still-rejected markers of the same
 * submitter after `promoted` replaces `previousExpectedActiveId`. A later config fix that recovers
 * a newer push C can then distinguish Pass 1's recovery-made activation of B from an intentional
 * staff selection or force-push revert, without mutating the original `displaced_submission_id`.
 *
 * Safety invariants:
 * - Anchors `recovery_baseline_audit_id` to the original recovery promotion audit row (found via
 *   `promotionAuditSince`) so crash retries cannot skip intervening staff/force-push activations.
 * - Unless `verifiedPromotedInThisCall` is true (this call just got `status === "promoted"`),
 *   requires the first activation audit row after `promotionAuditSince` to have `userId === null`
 *   so a manual staff activation of `promoted` is never mislabeled as recovery-made.
 * - Defers (returning `{ deferred: true }`) if a newer marker holds a LIVE `cleanup_lease_id`
 *   (< `RECOVERY_CLAIM_STALE_MS`) or any `recovery_run_id`, so that lease holder's later snapshot
 *   release can never overwrite the newly written baseline; expired `cleanup_lease_id`s are
 *   reclaimed conditionally via CAS so a crashed webhook cannot block baseline advancement forever.
 */
async function advanceRecoveryBaselines(
  supabase: SupabaseClient<Database>,
  classId: number,
  submitterRows: { id: number; ordinal: number; ingestion_pending?: boolean }[],
  promoted: { id: number; ordinal: number },
  previousExpectedActiveId: number,
  promotionAuditSince: AuditWatermark | null,
  opts?: { verifiedPromotedInThisCall?: boolean; nowMs?: number }
): Promise<{ deferred: boolean; reason?: string }> {
  const newerIds = submitterRows
    .filter(
      (r) =>
        !r.ingestion_pending && (r.ordinal > promoted.ordinal || (r.ordinal === promoted.ordinal && r.id > promoted.id))
    )
    .map((r) => r.id);
  if (newerIds.length === 0) return { deferred: false };

  const anchoredPromoAudit = promotionAuditSince
    ? await findFirstSubmissionActivationAuditSince(supabase, classId, promoted.id, promotionAuditSince)
    : null;
  if (!opts?.verifiedPromotedInThisCall) {
    // Only record recovery-made provenance when audit confirms `promoted` was actually activated by
    // service-role recovery (not manually activated by staff before our promotion RPC ever ran).
    if (!anchoredPromoAudit || anchoredPromoAudit.userId !== null) {
      return { deferred: false };
    }
  }

  const errorRows = await loadWorkflowErrorRows(supabase, newerIds);
  const promotedIntoEmptySlot = previousExpectedActiveId === promoted.id;
  const nowMs = opts?.nowMs ?? Date.now();
  const matchingRows: {
    row: WorkflowErrorRow;
    existingData: Record<string, Json | undefined>;
    errorType: string;
    existingRecoveryBaseline: number | null;
    expiredLeaseId: string | null;
    expiredLeasedAtStr: string | null;
  }[] = [];

  for (const row of errorRows) {
    const existingData = asDataObject(row.data);
    const errorType = typeof existingData.error_type === "string" ? existingData.error_type : null;
    if (
      errorType !== "empty_submission" &&
      errorType !== EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE &&
      errorType !== EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE
    ) {
      continue;
    }
    const existingRecoveryBaseline =
      typeof existingData.recovery_baseline_active_id === "number" ? existingData.recovery_baseline_active_id : null;
    const existingDisplaced =
      typeof existingData.displaced_submission_id === "number" ? existingData.displaced_submission_id : null;
    const effectiveBaseline = existingRecoveryBaseline ?? existingDisplaced;

    const matchesPrevious = promotedIntoEmptySlot
      ? effectiveBaseline === null
      : effectiveBaseline === previousExpectedActiveId;
    if (!matchesPrevious) continue;

    if (typeof existingData.recovery_run_id === "string") {
      return {
        deferred: true,
        reason: `newer submission ${row.submission_id} currently holds an active recovery claim`
      };
    }

    let expiredLeaseId: string | null = null;
    let expiredLeasedAtStr: string | null = null;
    if (typeof existingData.cleanup_lease_id === "string") {
      const leasedAtStr = typeof existingData.cleanup_leased_at === "string" ? existingData.cleanup_leased_at : null;
      const leasedAtMs = leasedAtStr ? Date.parse(leasedAtStr) : NaN;
      if (Number.isFinite(leasedAtMs) && nowMs - leasedAtMs < RECOVERY_CLAIM_STALE_MS) {
        return {
          deferred: true,
          reason: `newer submission ${row.submission_id} currently holds an active cleanup lease`
        };
      }
      expiredLeaseId = existingData.cleanup_lease_id;
      expiredLeasedAtStr = leasedAtStr;
    }

    matchingRows.push({
      row,
      existingData,
      errorType,
      existingRecoveryBaseline,
      expiredLeaseId,
      expiredLeasedAtStr
    });
  }

  if (matchingRows.length === 0) return { deferred: false };

  const watermark: AuditWatermark = anchoredPromoAudit ?? (await getSubmissionAuditWatermark(supabase, classId));

  for (const {
    row,
    existingData,
    errorType,
    existingRecoveryBaseline,
    expiredLeaseId,
    expiredLeasedAtStr
  } of matchingRows) {
    const nextData: Record<string, Json | undefined> = {
      ...existingData,
      recovery_baseline_active_id: promoted.id,
      recovery_baseline_audit_id: watermark.id,
      ...(watermark.createdAt ? { recovery_baseline_audit_at: watermark.createdAt } : {})
    };
    if (expiredLeaseId !== null) {
      delete nextData.cleanup_lease_id;
      delete nextData.cleanup_leased_at;
    }

    let q = supabase
      .from("workflow_run_error")
      .update({ data: nextData })
      .eq("id", row.id)
      .eq("data->>error_type", errorType)
      .is("data->>recovery_run_id", null);
    if (expiredLeaseId !== null) {
      q = q.eq("data->>cleanup_lease_id", expiredLeaseId);
      q =
        expiredLeasedAtStr !== null
          ? q.eq("data->>cleanup_leased_at", expiredLeasedAtStr)
          : q.is("data->>cleanup_leased_at", null);
    } else {
      q = q.is("data->>cleanup_lease_id", null);
    }
    q =
      existingRecoveryBaseline !== null
        ? q.eq("data->>recovery_baseline_active_id", String(existingRecoveryBaseline))
        : q.is("data->>recovery_baseline_active_id", null);

    const { data: updated, error } = await q.select("id");
    if (error) throw error;
    if (!updated || updated.length !== 1) {
      return {
        deferred: true,
        reason: `newer submission ${row.submission_id} marker changed concurrently while advancing recovery baseline to ${promoted.id}`
      };
    }
  }
  return { deferred: false };
}

/** Update fields on `empty_submission_recovery_pending` markers for a set of submissions. */
async function patchRecoveryPendingMarkers(
  supabase: SupabaseClient<Database>,
  submissionIds: number[],
  patch: Record<string, Json>
): Promise<void> {
  const rows = await loadWorkflowErrorRows(supabase, submissionIds);
  for (const row of rows) {
    const existingData = asDataObject(row.data);
    if (existingData.error_type !== EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE) continue;
    const { error } = await supabase
      .from("workflow_run_error")
      .update({ data: { ...existingData, ...patch } })
      .eq("id", row.id)
      .eq("data->>error_type", EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE);
    if (error) throw error;
  }
}

/** Remove specific storage blobs and `submission_files` row IDs, fenced on `claim` ownership. */
async function clearSpecificFiles(
  supabase: SupabaseClient<Database>,
  submissionId: number,
  fileIds: number[],
  storageKeys: string[],
  claim?: RecoveryClaim
) {
  const assertOwned = async () => {
    if (claim && !(await stillOwnsRecoveryClaim(supabase, claim))) {
      throw new IngestionOwnershipLostError(
        `Lost recovery claim on workflow_run_error ${claim.rowId} before clearing files for submission ${submissionId}`
      );
    }
  };
  await assertOwned();
  // Storage remove takes at most 1000 keys per call.
  for (let i = 0; i < storageKeys.length; i += PAGE_SIZE) {
    await assertOwned();
    const { error } = await supabase.storage.from("submission-files").remove(storageKeys.slice(i, i + PAGE_SIZE));
    if (error) throw error;
  }
  for (let i = 0; i < fileIds.length; i += 100) {
    await assertOwned();
    const { error } = await supabase
      .from("submission_files")
      .delete()
      .eq("submission_id", submissionId)
      .in("id", fileIds.slice(i, i + 100));
    if (error) throw error;
  }
}

/**
 * Remove a submission's existing files (storage blobs first, since the rows are the only record of
 * the keys). Snapshots existing row IDs while owning `claim` and deletes only those specific IDs so
 * a stale worker can never delete rows published later by a successor.
 */
async function clearFiles(supabase: SupabaseClient<Database>, submissionId: number, claim?: RecoveryClaim) {
  if (claim && !(await stillOwnsRecoveryClaim(supabase, claim))) {
    throw new IngestionOwnershipLostError(
      `Lost recovery claim on workflow_run_error ${claim.rowId} before clearing files for submission ${submissionId}`
    );
  }
  const existing = await fetchAll((from, to) =>
    supabase
      .from("submission_files")
      .select("id, is_binary, storage_key")
      .eq("submission_id", submissionId)
      .order("id")
      .range(from, to)
  );
  const fileIds = existing.map((f) => f.id);
  const keys = existing.filter((f) => f.is_binary && f.storage_key).map((f) => f.storage_key as string);
  await clearSpecificFiles(supabase, submissionId, fileIds, keys, claim);
}

/**
 * Update `submissions.is_empty_submission` while asserting `ingestion_pending = false` (and, when
 * provided, that `claim` is still owned by this run).
 */
async function setEmptySubmissionFlag(
  supabase: SupabaseClient<Database>,
  submissionId: number,
  isEmpty: boolean,
  claim?: RecoveryClaim
): Promise<void> {
  if (claim && !(await stillOwnsRecoveryClaim(supabase, claim))) {
    throw new IngestionOwnershipLostError(
      `Lost recovery claim on workflow_run_error ${claim.rowId} before updating is_empty_submission for submission ${submissionId}`
    );
  }
  const { data: updatedSub, error: flagErr } = await supabase
    .from("submissions")
    .update({ is_empty_submission: isEmpty })
    .eq("id", submissionId)
    .eq("ingestion_pending", false)
    .select("id");
  if (flagErr) throw flagErr;
  if (!updatedSub || updatedSub.length !== 1) {
    throw new Error(`Submission ${submissionId} became ingestion_pending concurrently during recovery`);
  }
}

/** Delete `empty_submission_recovery_pending` markers for completed recoveries in chunks. */
export async function clearRecoveryPendingMarkers(
  supabase: SupabaseClient<Database>,
  submissionIds: number[]
): Promise<void> {
  for (let i = 0; i < submissionIds.length; i += 100) {
    const chunk = submissionIds.slice(i, i + 100);
    const { error } = await supabase
      .from("workflow_run_error")
      .delete()
      .in("submission_id", chunk)
      .eq("data->>error_type", EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE);
    if (error) throw error;
  }
}

export type RecoverOneContext = {
  assignmentId: number;
  matcher: (p: string) => boolean;
  handoutHashes: Set<string>;
  apply: boolean;
  runId?: string;
  now?: () => number;
  claimRenewMs?: number;
  cloneRepo?: (repo: string, sha: string, scope: Sentry.Scope) => Promise<Buffer>;
  zipLimits?: ZipSizeLimits;
};

export async function recoverOne(
  supabase: SupabaseClient<Database>,
  sub: Submission,
  ctx: RecoverOneContext,
  markerState: RecoveryMarkerState = "empty_submission"
): Promise<Outcome> {
  // Never recover a row whose original push-direct ingestion/retirement is still pending:
  // PushDirectSubmission writes the error before retiring and may still delete/unlink the row.
  if (sub.ingestion_pending) {
    throw new Error(
      `Submission ${sub.id} still has ingestion_pending = true; wait for original push-direct delivery to settle`
    );
  }

  // Already completely re-ingested in an earlier interrupted run (awaiting activation or marker
  // cleanup). Resume without deleting or rewriting files, preserving file IDs and never leaving an
  // already-activated submission fileless. Re-apply `is_empty_submission = false` idempotently in
  // case the earlier run stopped after advancing the marker and before clearing the flag.
  if (markerState === EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE) {
    if (ctx.apply) {
      await setEmptySubmissionFlag(supabase, sub.id, false);
    }
    return ctx.apply ? "recovered" : "would_recover";
  }

  const scope = new Sentry.Scope();
  scope.setTag("script", "RecoverEmptyRejections");
  scope.setTag("submission_id", String(sub.id));
  const clone = ctx.cloneRepo ?? cloneRepository;
  const zipBuffer = await clone(sub.repository!, sub.sha!, scope);
  const runId = ctx.runId ?? crypto.randomUUID();
  const nowFn = ctx.now ?? Date.now;
  const claimRenewMs = ctx.claimRenewMs ?? RECOVERY_CLAIM_RENEW_MS;

  // Pre-classify in memory with the exact ingestion size limits before claiming or touching DB.
  try {
    const hash = await computeEmptyCheckHashFromZip(zipBuffer, ctx.matcher, ctx.zipLimits);
    if (hash !== null && ctx.handoutHashes.has(hash)) {
      if (ctx.apply && markerState === EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE) {
        const claim = await claimForRecovery(supabase, sub.id, runId, nowFn);
        await clearFiles(supabase, sub.id, claim);
        await setEmptySubmissionFlag(supabase, sub.id, true, claim);
        await releaseRecoveryClaim(supabase, claim, "empty_submission", false);
      }
      return "still_empty";
    }
  } catch (e) {
    if (e instanceof SubmissionTooLargeError || e instanceof SubmissionFileTooLargeError) {
      if (ctx.apply && markerState === EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE) {
        const claim = await claimForRecovery(supabase, sub.id, runId, nowFn);
        await clearFiles(supabase, sub.id, claim);
        await setEmptySubmissionFlag(supabase, sub.id, true, claim);
        await releaseRecoveryClaim(supabase, claim, "empty_submission", false);
      }
      return "too_large";
    }
    throw e;
  }

  if (!ctx.apply) {
    return "would_recover";
  }

  // Acquire exclusive CAS claim BEFORE clearing or writing files, using a fresh timestamp taken at
  // acquisition (after preflight ZIP inspection). Fails closed if another live recovery run,
  // webhook cleanup lease, or completed recovery already touched this marker.
  const claim = await claimForRecovery(supabase, sub.id, runId, nowFn);

  // Leftovers from an interrupted run would collide with the re-ingest.
  await clearFiles(supabase, sub.id, claim);
  let isEmpty: boolean | null;
  let createdFileIds: number[];
  let createdStorageKeys: string[];
  try {
    ({ isEmpty, createdFileIds, createdStorageKeys } = await ingestSubmissionFilesFromZip({
      adminSupabase: supabase,
      zipBuffer,
      submissionId: sub.id,
      classId: sub.class_id,
      profileId: sub.profile_id,
      groupId: sub.assignment_group_id,
      detectEmptyForAssignmentId: ctx.assignmentId,
      emptyHashFilter: ctx.matcher,
      storageAttemptId: claim.runId,
      onBeforeFileWrite: () => renewRecoveryClaimIfNeeded(supabase, claim, nowFn(), claimRenewMs),
      canRollback: () => stillOwnsRecoveryClaim(supabase, claim),
      scope
    }));
  } catch (e) {
    // Ingestion rolls back its own partial writes on failure; restore the rejection marker and
    // empty flag on size-limit rejections so the row remains an explained rejection.
    if (e instanceof SubmissionTooLargeError || e instanceof SubmissionFileTooLargeError) {
      await setEmptySubmissionFlag(supabase, sub.id, true, claim);
      await releaseRecoveryClaim(supabase, claim, "empty_submission", false);
      return "too_large";
    }
    throw e;
  }
  if (isEmpty !== false) {
    // Still identical to the handout (or the lookup failed): clean up only this attempt's created
    // rows/blobs (fenced on claim ownership), ensure `is_empty_submission = true`, and restore the
    // public `empty_submission` marker.
    await clearSpecificFiles(supabase, sub.id, createdFileIds, createdStorageKeys, claim);
    await setEmptySubmissionFlag(supabase, sub.id, true, claim);
    await releaseRecoveryClaim(supabase, claim, "empty_submission", false);
    return isEmpty === true ? "still_empty" : "unknown";
  }

  // Advance to private `empty_submission_recovery_pending` FIRST (conditioned on still owning
  // `claim.runId`), then clear `is_empty_submission = false` (asserting `ingestion_pending = false`).
  // If the marker CAS fails, `is_empty_submission` remains `true` (no flag/marker mismatch); if the
  // flag clear fails after the marker advances, the retry resumes in the recovery-pending branch
  // and clears `is_empty_submission = false` before activation or marker cleanup.
  await releaseRecoveryClaim(supabase, claim, EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE, true);
  await setEmptySubmissionFlag(supabase, sub.id, false);
  return "recovered";
}

/**
 * Reconcile the submitter's active submission after recovery.
 *
 * Gradeable = has a sha, not #NOT-GRADED, not `ingestion_pending`, and no blocking rejection
 * marker. Fileless "grade anyway" stubs from `create_manual_submission_internal` are excluded so
 * recovered real work replaces them.
 *
 * Safety invariants:
 * - If the currently active submission has `ingestion_pending = true`, defer reconciliation and
 *   marker cleanup rather than demoting an in-flight push.
 * - If the currently active submission is already a valid gradeable push and the newest gradeable
 *   push was NOT recovered by this script, keep the existing active submission untouched (preserves
 *   force-push reverts to earlier accepted commits and manual staff activations).
 * - Uses `submission_promote_to_active` in conditional mode (`p_expected_active_submission_id`),
 *   persisting the expected active submission id before invoking the RPC so retries cannot undo an
 *   intervening manual activation.
 * - Skips individual activation if the student has since moved into an assignment group (where
 *   `trg_guard_individual_active_when_in_group` forbids activating an individual row).
 */
export async function reconcileActive(
  supabase: SupabaseClient<Database>,
  assignmentId: number,
  sample: Submission,
  apply: boolean,
  /** Ids recovered in this run (dry-run or apply before marker cleanup). */
  assumeRecovered: Set<number>,
  /** Expected active submission ids persisted from earlier interrupted attempts, keyed by target submission id. */
  persistedExpectedBySubId?: Map<number, number>,
  /** Optional clock for lease-expiry checks during baseline advancement (defaults to `Date.now`). */
  now?: () => number
): Promise<ReconcileResult> {
  if (!sample.assignment_group_id && sample.profile_id) {
    const { data: membership, error: memberErr } = await supabase
      .from("assignment_groups_members")
      .select("assignment_group_id")
      .eq("assignment_id", assignmentId)
      .eq("profile_id", sample.profile_id)
      .limit(1)
      .maybeSingle();
    if (memberErr) throw memberErr;
    if (membership) {
      return {
        deferred: false,
        message: `skipped individual activation (student is now in group ${membership.assignment_group_id})`
      };
    }
  }

  const rows = await fetchAll((from, to) => {
    const q = supabase
      .from("submissions")
      .select("id, ordinal, is_active, is_not_graded, ingestion_pending, sha")
      .eq("assignment_id", assignmentId);
    const scoped = sample.assignment_group_id
      ? q.eq("assignment_group_id", sample.assignment_group_id)
      : q.eq("profile_id", sample.profile_id!).is("assignment_group_id", null);
    return scoped.order("ordinal", { ascending: false }).order("id", { ascending: false }).range(from, to);
  });
  const rejections = await loadBlockingErrors(
    supabase,
    rows.map((r) => r.id)
  );
  for (const id of assumeRecovered) {
    const set = rejections.get(id);
    if (set) {
      set.delete("empty_submission");
      set.delete(EMPTY_SUBMISSION_RECOVERING_ERROR_TYPE);
      if (set.size === 0) rejections.delete(id);
    }
  }

  const current = rows.find((r) => r.is_active);
  const describe = (r?: { id: number; ordinal: number; sha: string | null }) =>
    r
      ? `#${r.ordinal} (${r.id}${hasBlockingError(rejections, r.id) ? ", rejected" : ""}${r.sha ? "" : ", manual stub"})`
      : "none";

  // Never demote an active submission whose push-direct ingestion is still in progress.
  if (current?.ingestion_pending) {
    return {
      deferred: apply,
      message: `${apply ? "deferred" : "would defer"} activation (current active ${describe(current)} has ingestion_pending = true)`
    };
  }

  const isGradeable = (r: (typeof rows)[number]) =>
    Boolean(r.sha) && !r.is_not_graded && !r.ingestion_pending && !hasBlockingError(rejections, r.id);

  const nowMs = (now ?? Date.now)();
  const submitterRowIds = new Set(rows.map((r) => r.id));

  const desired = rows.find(isGradeable);
  if (!desired) return { deferred: false, message: `no gradeable push; active stays ${describe(current)}` };
  if (current?.id === desired.id) {
    if (apply && assumeRecovered.has(desired.id)) {
      let previousExpected = persistedExpectedBySubId?.get(desired.id);
      let promotionAuditSince: AuditWatermark | null = null;
      const desiredErrors = await loadWorkflowErrorRows(supabase, [desired.id]);
      for (const r of desiredErrors) {
        const d = asDataObject(r.data);
        if (d.error_type !== EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE) continue;
        if (previousExpected === undefined && typeof d.expected_active_submission_id === "number") {
          previousExpected = d.expected_active_submission_id;
        }
        if (typeof d.reconciliation_audit_id === "number") {
          promotionAuditSince = {
            id: d.reconciliation_audit_id,
            createdAt: typeof d.reconciliation_audit_at === "string" ? d.reconciliation_audit_at : null
          };
        }
      }
      if (previousExpected !== undefined) {
        const adv = await advanceRecoveryBaselines(
          supabase,
          sample.class_id,
          rows,
          desired,
          previousExpected,
          promotionAuditSince,
          { verifiedPromotedInThisCall: false, nowMs }
        );
        if (adv.deferred) {
          return {
            deferred: true,
            message: `deferred marker cleanup for ${describe(desired)} (${adv.reason})`
          };
        }
      }
    }
    return { deferred: false, message: `active already ${describe(desired)}` };
  }

  // Preserve an existing valid gradeable activation (e.g. a force-push revert to an earlier
  // accepted commit, or a manual staff selection):
  //   1. If the newest gradeable push was already accepted before recovery ran, keep `current`.
  //   2. If `current` itself still carries an unreconciled `empty_submission_recovery_pending`
  //      marker from an earlier pass whose baseline advancement was deferred while `desired` held
  //      a cleanup lease, reconcile `current`'s pending baseline onto newer markers first so
  //      `desired` recognizes `current` as a recovery-made activation rather than an intentional
  //      selection (while still verifying `user_id === null` provenance via `public.audit`).
  //   3. Compare `current.id` against the durable activation baseline for `desired`:
  //      `recovery_baseline_active_id` falling back to `displaced_submission_id`. If `current.id`
  //      differs from that baseline, preserve `current`. If `current.id` matches a recovery-made
  //      baseline, check `public.audit` for a subsequent intentional re-activation (staff
  //      selection OR force-push to another row then back to `current.id`).
  if (current && isGradeable(current)) {
    if (!assumeRecovered.has(desired.id)) {
      return {
        deferred: false,
        message: `active stays ${describe(current)} (preserving existing gradeable activation over older recovered history)`
      };
    }

    let inMemoryDeferredBaseline: { activeId: number; audit: AuditWatermark } | null = null;
    if (assumeRecovered.has(current.id)) {
      const currentErrors = await loadWorkflowErrorRows(supabase, [current.id]);
      let currentExpected = persistedExpectedBySubId?.get(current.id);
      let currentPromoSince: AuditWatermark | null = null;
      let hasUnreconciledCurrentPending = false;
      for (const r of currentErrors) {
        const d = asDataObject(r.data);
        if (d.error_type !== EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE || d.reconciliation_completed === true) {
          continue;
        }
        hasUnreconciledCurrentPending = true;
        if (currentExpected === undefined && typeof d.expected_active_submission_id === "number") {
          currentExpected = d.expected_active_submission_id;
        }
        if (typeof d.reconciliation_audit_id === "number") {
          currentPromoSince = {
            id: d.reconciliation_audit_id,
            createdAt: typeof d.reconciliation_audit_at === "string" ? d.reconciliation_audit_at : null
          };
        }
      }
      if (hasUnreconciledCurrentPending && currentExpected !== undefined && currentPromoSince !== null) {
        if (apply) {
          const adv = await advanceRecoveryBaselines(
            supabase,
            sample.class_id,
            rows,
            current,
            currentExpected,
            currentPromoSince,
            { verifiedPromotedInThisCall: false, nowMs }
          );
          if (adv.deferred) {
            return {
              deferred: true,
              message: `deferred reconciliation of ${describe(desired)} (${adv.reason})`
            };
          }
        } else {
          const promoAudit = await findFirstSubmissionActivationAuditSince(
            supabase,
            sample.class_id,
            current.id,
            currentPromoSince
          );
          if (promoAudit && promoAudit.userId === null) {
            inMemoryDeferredBaseline = {
              activeId: current.id,
              audit: { id: promoAudit.id, createdAt: promoAudit.createdAt }
            };
          }
        }
      }
    }

    const desiredErrors = await loadWorkflowErrorRows(supabase, [desired.id]);
    let displacedId: number | null = null;
    let recoveryBaselineId: number | null = null;
    let recoveryBaselineAudit: AuditWatermark | null = null;
    for (const r of desiredErrors) {
      const d = asDataObject(r.data);
      if (typeof d.recovery_baseline_active_id === "number") {
        recoveryBaselineId = d.recovery_baseline_active_id;
        if (typeof d.recovery_baseline_audit_id === "number") {
          recoveryBaselineAudit = {
            id: d.recovery_baseline_audit_id,
            createdAt: typeof d.recovery_baseline_audit_at === "string" ? d.recovery_baseline_audit_at : null
          };
        }
      }
      if (typeof d.displaced_submission_id === "number" && displacedId === null) {
        displacedId = d.displaced_submission_id;
      }
    }
    if (recoveryBaselineId === null && inMemoryDeferredBaseline !== null) {
      const currentExpected = persistedExpectedBySubId?.get(current.id);
      if (
        (currentExpected === current.id && displacedId === null) ||
        (currentExpected !== undefined && displacedId === currentExpected)
      ) {
        recoveryBaselineId = inMemoryDeferredBaseline.activeId;
        recoveryBaselineAudit = inMemoryDeferredBaseline.audit;
      }
    }
    const baselineActiveId = recoveryBaselineId ?? displacedId;
    if (baselineActiveId !== null && current.id !== baselineActiveId) {
      return {
        deferred: false,
        message: `active stays ${describe(current)} (preserving intentional activation made after #${desired.ordinal} baseline ${baselineActiveId})`
      };
    }
    if (recoveryBaselineId !== null && current.id === recoveryBaselineId && recoveryBaselineAudit !== null) {
      const intentionallyReactivated = await hasIntentionalReactivationSince(
        supabase,
        sample.class_id,
        submitterRowIds,
        current.id,
        recoveryBaselineAudit
      );
      if (intentionallyReactivated) {
        return {
          deferred: false,
          message: `active stays ${describe(current)} (preserving intentional re-activation made after earlier recovery)`
        };
      }
    }
  }

  const change = `active ${describe(current)} -> ${describe(desired)}`;
  if (!apply) {
    if (assumeRecovered.has(desired.id)) {
      const pendingRows = await loadWorkflowErrorRows(supabase, [desired.id]);
      const pending = pendingRows.find(
        (r) => asDataObject(r.data).error_type === EMPTY_SUBMISSION_RECOVERY_PENDING_ERROR_TYPE
      );
      if (pending) {
        const pd = asDataObject(pending.data);
        if (pd.reconciliation_completed === true) {
          return {
            deferred: false,
            message: `would skip ${change} (recovery marker already reconciled)`
          };
        }
        const persistedExpected =
          typeof pd.expected_active_submission_id === "number" ? pd.expected_active_submission_id : null;
        const persistedAuditId = typeof pd.reconciliation_audit_id === "number" ? pd.reconciliation_audit_id : null;
        if (persistedExpected !== null && persistedAuditId !== null) {
          const watermark: AuditWatermark = {
            id: persistedAuditId,
            createdAt: typeof pd.reconciliation_audit_at === "string" ? pd.reconciliation_audit_at : null
          };
          const firstDesiredActivation = await findFirstSubmissionActivationAuditSince(
            supabase,
            sample.class_id,
            desired.id,
            watermark
          );
          if (firstDesiredActivation !== null) {
            return {
              deferred: false,
              message: `would skip ${change} (${describe(desired)} was already promoted in an earlier attempt; preserving later activation)`
            };
          }
          if (persistedExpected !== desired.id) {
            const expectedIntentionallyReactivated = await hasIntentionalReactivationSince(
              supabase,
              sample.class_id,
              submitterRowIds,
              persistedExpected,
              watermark
            );
            if (expectedIntentionallyReactivated) {
              return {
                deferred: false,
                message: `would skip ${change} (expected active ${persistedExpected} was intentionally re-activated after reconciliation started)`
              };
            }
          }
        }
      }
    }
    return { deferred: false, message: `would set ${change}` };
  }

  // Reuse the expected active id persisted specifically for `desired.id` on an earlier interrupted
  // attempt, and require a live unreconciled `empty_submission_recovery_pending` marker for
  // `desired.id` when `desired` is a recovered row so a concurrent run's stale snapshot cannot
  // overwrite an intervening manual activation or delete a marker another run is still promoting.
  const persistedForDesired = persistedExpectedBySubId?.get(desired.id);
  const proposedExpectedActiveId =
    persistedForDesired !== undefined ? persistedForDesired : current ? current.id : desired.id;
  let expectedActiveId = proposedExpectedActiveId;
  let claimedAuditWatermark: AuditWatermark | null = null;
  if (assumeRecovered.has(desired.id)) {
    const claimed = await claimPendingMarkerForReconciliation(
      supabase,
      sample.class_id,
      desired.id,
      proposedExpectedActiveId
    );
    if (claimed.status === "already_reconciled") {
      return {
        deferred: false,
        message: `skipped ${change} (recovery marker already reconciled or removed concurrently)`
      };
    }
    if (claimed.status === "contended") {
      return {
        deferred: true,
        message: `deferred ${change} (another recovery run is actively reconciling this marker)`
      };
    }
    expectedActiveId = claimed.expectedActiveId;
    claimedAuditWatermark = claimed.auditWatermark;

    // On a retry of an interrupted reconciliation, inspect `public.audit` (written atomically in
    // the same transaction as `submission_promote_to_active` / `submission_set_active`) so we never
    // replay a promotion over a later staff re-selection or force-push revert of the same row.
    if (claimed.wasAlreadyPersisted && claimed.auditWatermark !== null) {
      const firstDesiredActivation = await findFirstSubmissionActivationAuditSince(
        supabase,
        sample.class_id,
        desired.id,
        claimed.auditWatermark
      );
      if (firstDesiredActivation !== null) {
        if (firstDesiredActivation.userId === null) {
          const adv = await advanceRecoveryBaselines(
            supabase,
            sample.class_id,
            rows,
            desired,
            expectedActiveId,
            claimed.auditWatermark,
            { verifiedPromotedInThisCall: false, nowMs }
          );
          if (adv.deferred) {
            return {
              deferred: true,
              message: `deferred marker cleanup for ${describe(desired)} (${adv.reason})`
            };
          }
        }
        return {
          deferred: false,
          message: `skipped ${change} (${describe(desired)} was already promoted in an earlier attempt; preserving later activation)`
        };
      }
      if (expectedActiveId !== desired.id) {
        const expectedIntentionallyReactivated = await hasIntentionalReactivationSince(
          supabase,
          sample.class_id,
          submitterRowIds,
          expectedActiveId,
          claimed.auditWatermark
        );
        if (expectedIntentionallyReactivated) {
          return {
            deferred: false,
            message: `skipped ${change} (expected active ${expectedActiveId} was intentionally re-activated after reconciliation started)`
          };
        }
      }
    }
  }

  // Conditional promotion via submission_promote_to_active: passing `expectedActiveId` demotes only
  // that row (or requires an empty active slot when equal to `desired.id`). Any concurrent push or
  // manual activation that took the active slot wins ('superseded').
  const { data: status, error } = await supabase.rpc("submission_promote_to_active", {
    p_submission_id: desired.id,
    p_expected_active_submission_id: expectedActiveId
  });
  if (error) {
    if (!sample.assignment_group_id && error.code === "23514") {
      return {
        deferred: false,
        message: `skipped individual activation (student joined a group concurrently)`
      };
    }
    throw new Error(`set active failed, ${change}: ${error.message}`);
  }
  if (status === "promoted") {
    if (assumeRecovered.has(desired.id)) {
      const adv = await advanceRecoveryBaselines(
        supabase,
        sample.class_id,
        rows,
        desired,
        expectedActiveId,
        claimedAuditWatermark,
        { verifiedPromotedInThisCall: true, nowMs }
      );
      if (adv.deferred) {
        return { deferred: true, message: `set ${change}, but deferred marker cleanup (${adv.reason})` };
      }
    }
    return { deferred: false, message: `set ${change}` };
  }
  if (status === "already_active") {
    if (assumeRecovered.has(desired.id)) {
      const adv = await advanceRecoveryBaselines(
        supabase,
        sample.class_id,
        rows,
        desired,
        expectedActiveId,
        claimedAuditWatermark,
        { verifiedPromotedInThisCall: false, nowMs }
      );
      if (adv.deferred) {
        return { deferred: true, message: `deferred marker cleanup for ${describe(desired)} (${adv.reason})` };
      }
    }
    return { deferred: false, message: `active already ${describe(desired)}` };
  }
  if (status === "superseded") {
    // Recheck the active row:
    // - If a new push took the active slot while still `ingestion_pending`, defer marker cleanup
    //   because that push might still be rejected and restore the pre-recovery row.
    // - If the active slot is empty or `expectedActiveId` is back in the slot, the superseding
    //   push was rejected and restored the previous row between the RPC and this probe — keep
    //   reconciliation pending so a retry reconciles cleanly.
    // - If a DIFFERENT accepted push/manual selection won the slot, preserve it.
    const activeRows = await fetchAll((from, to) => {
      const q = supabase
        .from("submissions")
        .select("id, ordinal, ingestion_pending")
        .eq("assignment_id", assignmentId)
        .eq("is_active", true);
      const scoped = sample.assignment_group_id
        ? q.eq("assignment_group_id", sample.assignment_group_id)
        : q.eq("profile_id", sample.profile_id!).is("assignment_group_id", null);
      return scoped.order("id", { ascending: false }).range(from, to);
    });
    const active = activeRows[0];
    if (active?.ingestion_pending) {
      return {
        deferred: true,
        message: `deferred ${change} (superseded by in-flight push #${active.ordinal} (${active.id}) with ingestion_pending = true)`
      };
    }
    if (!active) {
      return {
        deferred: true,
        message: `deferred ${change} (superseded transiently, active slot is now empty; retry reconciliation)`
      };
    }
    if (active.id === expectedActiveId) {
      return {
        deferred: true,
        message: `deferred ${change} (superseded transiently; expected active #${active.ordinal} (${active.id}) was restored; retry reconciliation)`
      };
    }
    if (active.id === desired.id) {
      if (assumeRecovered.has(desired.id)) {
        const adv = await advanceRecoveryBaselines(
          supabase,
          sample.class_id,
          rows,
          desired,
          expectedActiveId,
          claimedAuditWatermark,
          { verifiedPromotedInThisCall: false, nowMs }
        );
        if (adv.deferred) {
          return { deferred: true, message: `deferred marker cleanup for ${describe(desired)} (${adv.reason})` };
        }
      }
      return { deferred: false, message: `active already ${describe(desired)}` };
    }
    return { deferred: false, message: `skipped ${change} (superseded by concurrent activation)` };
  }
  throw new Error(`set active refused (${status ?? "unknown"}), ${change}`);
}

export async function processSubmitter(
  supabase: SupabaseClient<Database>,
  rows: Submission[],
  ctx: RecoverOneContext,
  tally: Record<Outcome, number>,
  markerInfo?: Map<number, CandidateMarkerInfo>
): Promise<void> {
  let anyRetryableFailure = false;
  const recoveredIds = new Set<number>();
  // Oldest first, so an interruption leaves history recovered as a prefix.
  for (const sub of rows) {
    let outcome: Outcome;
    try {
      const state = markerInfo?.get(sub.id)?.state ?? "empty_submission";
      outcome = await recoverOne(supabase, sub, ctx, state);
    } catch (e) {
      outcome = "error";
      console.error(`  #${sub.ordinal} ${sub.id} ${sub.sha!.slice(0, 7)}: ${e instanceof Error ? e.message : e}`);
    }
    tally[outcome]++;
    if (outcome === "error" || outcome === "unknown") anyRetryableFailure = true;
    if (outcome === "recovered" || outcome === "would_recover") recoveredIds.add(sub.id);
    console.log(`  #${sub.ordinal} ${sub.id} ${sub.sha!.slice(0, 7)} pushed ${sub.created_at}: ${outcome}`);
  }

  if (anyRetryableFailure) {
    console.error("  deferring activation and marker cleanup until failures above are resolved");
    return;
  }

  // Partition recovered rows into those still needing activation reconciliation vs. rows whose
  // reconciliation already completed on an earlier run and only need marker deletion. Excluding
  // completed recoveries ensures a co-existing genuinely empty push never causes a cleanup retry
  // to re-run activation over a subsequent manual selection.
  const needsReconcileIds = new Set<number>();
  for (const id of recoveredIds) {
    if (markerInfo?.get(id)?.reconciliationCompleted !== true) {
      needsReconcileIds.add(id);
    }
  }
  const hasUnreconciledActiveRejected = rows.some(
    (r) => r.is_active && markerInfo?.get(r.id)?.reconciliationCompleted !== true
  );
  const needsReconcile = needsReconcileIds.size > 0 || hasUnreconciledActiveRejected;

  const persistedExpectedBySubId = new Map<number, number>();
  for (const r of rows) {
    if (!needsReconcileIds.has(r.id)) continue;
    const persisted = markerInfo?.get(r.id)?.expectedActiveSubmissionId;
    if (typeof persisted === "number") persistedExpectedBySubId.set(r.id, persisted);
  }

  if (needsReconcile) {
    let result: ReconcileResult;
    try {
      result = await reconcileActive(
        supabase,
        ctx.assignmentId,
        rows[0],
        ctx.apply,
        needsReconcileIds,
        persistedExpectedBySubId,
        ctx.now
      );
    } catch (e) {
      tally.error++;
      console.error(`  activation: ${e instanceof Error ? e.message : e}`);
      return;
    }
    console.log(`  ${result.message}`);
    if (result.deferred) {
      tally.error++;
      return;
    }
  } else if (recoveredIds.size > 0) {
    console.log("  reconciliation already completed; retrying marker cleanup only");
  }

  // Persist `reconciliation_completed` before deleting so a failed delete never re-runs activation
  // on retry, then delete the private `empty_submission_recovery_pending` markers.
  if (ctx.apply && recoveredIds.size > 0) {
    try {
      if (needsReconcileIds.size > 0) {
        await patchRecoveryPendingMarkers(supabase, [...needsReconcileIds], { reconciliation_completed: true });
      }
      await clearRecoveryPendingMarkers(supabase, [...recoveredIds]);
    } catch (e) {
      tally.error++;
      console.error(`  marker cleanup: ${e instanceof Error ? e.message : e}`);
    }
  }
}

/**
 * The handout hashes to compare against, keyed by handout commit, recomputed under the CURRENT
 * globs. The grader-repo push that follows a config fix reseeds only latest_template_sha, so rows
 * for older handout revisions still hold hashes over the old globs; a student on one of those
 * revisions who changed nothing would then match no row and be "recovered". With --apply, stale
 * rows are rewritten so the ingestion's own lookup sees the same values.
 */
async function currentHandoutHashes(
  supabase: SupabaseClient<Database>,
  assignmentId: number,
  patterns: string[],
  apply: boolean
): Promise<Set<string>> {
  const { data: assignment, error: assignmentErr } = await supabase
    .from("assignments")
    .select("template_repo, class_id, git_provider")
    .eq("id", assignmentId)
    .single();
  if (assignmentErr) throw assignmentErr;
  if (assignment.git_provider === "forgejo") {
    throw new Error(`Assignment ${assignmentId} uses Forgejo; handout hash recovery supports GitHub repos only`);
  }
  if (!assignment.template_repo) throw new Error(`Assignment ${assignmentId} has no template_repo`);

  const stored = await fetchAll((from, to) =>
    supabase
      .from("assignment_handout_file_hashes")
      .select("id, sha, combined_hash")
      .eq("assignment_id", assignmentId)
      .order("id")
      .range(from, to)
  );
  if (stored.length === 0) {
    throw new Error(`Assignment ${assignmentId} has no handout hashes; every push would look non-empty`);
  }

  const scope = new Sentry.Scope();
  scope.setTag("script", "RecoverEmptyRejections");
  const caches: HandoutHashCaches = { commitTree: new Map(), blobHash: new Map() };
  const out = new Set<string>();
  for (const row of stored) {
    const { combined_hash } = await computeHandoutFileHashesForCommit({
      templateRepo: assignment.template_repo,
      commitSha: row.sha,
      expectedFiles: patterns,
      scope,
      caches
    });
    out.add(combined_hash);
    if (combined_hash === row.combined_hash) continue;
    if (!apply) {
      console.log(`Handout ${row.sha.slice(0, 7)}: stored hash is stale for the current globs; --apply rewrites it`);
      continue;
    }
    const result = await seedHandoutFileHashes({
      adminSupabase: supabase,
      assignmentId,
      classId: assignment.class_id,
      templateRepo: assignment.template_repo,
      commitSha: row.sha,
      scope,
      caches
    });
    if (!result.seeded) {
      throw new Error(`Reseeding handout ${row.sha} failed: ${describeHandoutSeedResult(result)}`);
    }
    console.log(`Handout ${row.sha.slice(0, 7)}: rewrote stale hash for the current globs`);
  }
  return out;
}

async function main() {
  const opts = parseArgs(Deno.args);
  const runId = crypto.randomUUID();
  const supabase = createClient<Database>(
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
    { auth: REQUEST_SCOPED_AUTH_OPTIONS }
  );

  const { data: graderRow, error: graderErr } = await supabase
    .from("autograder")
    .select("config")
    .eq("id", opts.assignmentId)
    .single();
  if (graderErr) throw graderErr;
  const sf = (graderRow.config as unknown as PawtograderConfig | null)?.submissionFiles;
  const patterns = sf ? [...(sf.files ?? []), ...(sf.testFiles ?? [])] : [];
  if (patterns.length === 0) {
    throw new Error(`Assignment ${opts.assignmentId} has no submissionFiles; nothing to re-evaluate against`);
  }
  const compiled = micromatch.matcher(patterns);
  const matcher = (p: string) => compiled(p);

  const handoutHashes = await currentHandoutHashes(supabase, opts.assignmentId, patterns, opts.apply);

  const subs = await fetchAll((from, to) => {
    const q = supabase
      .from("submissions")
      .select(
        "id, class_id, profile_id, assignment_group_id, repository, sha, ordinal, is_active, is_not_graded, ingestion_pending, created_at"
      )
      .eq("assignment_id", opts.assignmentId)
      .eq("run_number", 0)
      .eq("run_attempt", 0)
      .not("repository", "is", null)
      .not("sha", "is", null);
    return (opts.repo ? q.eq("repository", opts.repo) : q)
      .order("ordinal", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
  });
  const errorRows = await loadWorkflowErrorRows(
    supabase,
    subs.map((s) => s.id)
  );
  const errorRowsBySub = new Map<number, WorkflowErrorRow[]>();
  for (const r of errorRows) {
    if (!r.submission_id) continue;
    const list = errorRowsBySub.get(r.submission_id);
    if (list) list.push(r);
    else errorRowsBySub.set(r.submission_id, [r]);
  }

  const markerInfo = new Map<number, CandidateMarkerInfo>();
  const candidates: Submission[] = [];
  for (const s of subs) {
    const info = extractCandidateInfo(errorRowsBySub.get(s.id) ?? []);
    if (info) {
      markerInfo.set(s.id, info);
      candidates.push(s);
    }
  }

  const bySubmitter = new Map<string, Submission[]>();
  for (const s of candidates) {
    const k = submitterKey(s);
    bySubmitter.set(k, [...(bySubmitter.get(k) ?? []), s]);
  }

  console.log(
    `${opts.apply ? "APPLY" : "DRY RUN"}: assignment ${opts.assignmentId}, globs [${patterns.join(", ")}], ` +
      `${handoutHashes.size} handout hash(es), ${candidates.length} recovery candidate(s) across ${bySubmitter.size} submitter(s)`
  );

  const tally: Record<Outcome, number> = {
    recovered: 0,
    would_recover: 0,
    still_empty: 0,
    unknown: 0,
    too_large: 0,
    error: 0
  };
  for (const [key, rows] of bySubmitter) {
    console.log(`\n${rows[0].repository} (${key})`);
    await processSubmitter(supabase, rows, { ...opts, runId, handoutHashes, matcher }, tally, markerInfo);
  }

  console.log(`\nSummary: ${JSON.stringify(tally)}`);
  if (tally.error > 0 || tally.unknown > 0) Deno.exit(1);
}

if (import.meta.main) {
  await main();
}
