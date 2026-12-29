#!/usr/bin/env -S deno run --allow-env --allow-net --allow-read

/**
 * RecoverEmptyRejections.ts - an OPERATOR TOOL that re-ingests push-direct submissions wrongly
 * rejected as "identical to the starter code".
 *
 * An operator runs it by hand, for one assignment, while that assignment is quiet. It takes no
 * locks and does not coordinate with the webhook or with staff; the quiet-assignment rule below is
 * what keeps it safe. Read "Before you run it" first.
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
 *   1. Finds every push-direct submission (run_number = run_attempt = 0) whose only rejection is
 *      `empty_submission`, grouped by submitter and ordered by ordinal (= push order).
 *   2. Re-evaluates each against the CURRENT `submissionFiles` and handout hashes. Every recorded
 *      handout revision is rehashed under the current globs (the grader-repo push only reseeds the
 *      latest one); with --apply, stale rows are rewritten.
 *   3. With --apply, re-ingests each non-empty push into the SAME submission row, so its ordinal,
 *      created_at (the original push time) and grading review are preserved, then clears
 *      is_empty_submission. Genuinely empty pushes stay rejected.
 *   4. Makes each affected submitter's newest gradeable push the active one, which is what the
 *      webhook would have done had the pushes been accepted. Gradeable means a real push (a sha),
 *      not #NOT-GRADED, not a staged regrade preview, and not rejected, so a fileless "grade anyway"
 *      stub never wins. This also replaces a rejected row someone activated by hand, and a stub.
 *      An accepted push that is already active stays active unless this run recovered a newer one,
 *      so a force-push revert or an earlier staff choice survives. The swap is one transaction,
 *      `submission_promote_to_active`, conditional on the active row the script read, so the
 *      deferred review-assignment trigger follows it to the new row.
 *   5. Removes the recovered rows' `empty_submission` markers last.
 *
 * Deadlines are not re-checked: the webhook applies its deadline gate before inserting, so every
 * row this script touches was already on time when it was pushed.
 *
 * Before you run it
 *   - Who and with what: an operator with production access, using the production service-role key
 *     (the script bypasses RLS, and only the service role may call submission_promote_to_active)
 *     and the Pawtograder GitHub App credentials, which read the student and handout repositories.
 *   - Fix `submissionFiles` in the grader repo's pawtograder.yml first, and let that push land.
 *   - Always dry run first. Then --apply with --repo on one repository and check it in the UI. Then
 *     --apply on the whole assignment.
 *   - Run it only while the assignment is quiet: no student pushes expected (for example, after the
 *     deadline), staff not changing active submissions, and nobody saving the autograder config or
 *     pushing the handout. One run at a time.
 *
 * What it does not guard against. Each needs something else to touch the assignment during the run:
 *   1. A webhook delivery for a row being re-ingested (a redelivery, or a student force-pushing back
 *      to that commit) still sees the `empty_submission` marker and can delete the files the script
 *      just wrote, leaving the row without files.
 *   2. If a run stops after promoting a recovered push but before removing its marker, and staff
 *      then choose a different submission, the rerun promotes the recovered push again over that
 *      choice.
 *   3. The webhook's own activation decisions (accepting a new push, or restoring an earlier
 *      submission when it rejects one) are not coordinated with the script's, so a delivery during
 *      the run can replace the submission the script just activated or make its promotion skip.
 *   4. The script does not block manual activation of a row whose files it is rewriting; only
 *      submission_set_active itself, which refuses a push-direct row that carries a workflow error,
 *      keeps staff off that row until its marker is removed.
 *   5. A config save or handout push during the run can publish new handout hashes that the
 *      script's rehash then overwrites with hashes computed from the older globs.
 *
 * Safe to rerun. The marker is removed only after ingestion and activation both succeed, so a run
 * that stops anywhere leaves the submitter a candidate, and files left by an interrupted run are
 * cleared before re-ingesting. A rerun re-ingests every row that still has its marker, including
 * one an interrupted run already activated; that row has no files for the few seconds the
 * re-ingest takes.
 *
 * The dry run checks the zip and per-file size limits but not the cap on the total unzipped size,
 * which only --apply enforces; --apply reports such a push as too_large and leaves it rejected.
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
 * Exits 1 if anything failed, including a handout-hash lookup during ingestion; fix the cause and
 * rerun.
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
import { Open as openZip } from "npm:unzipper";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { PawtograderConfig } from "../_shared/PawtograderYml.d.ts";
import { cloneRepository } from "../_shared/GitHubWrapper.ts";
import {
  computeCombinedHashFromFileHashes,
  computeHandoutFileHashesForCommit,
  describeHandoutSeedResult,
  HandoutHashCaches,
  seedHandoutFileHashes,
  sha256Hex
} from "../_shared/handoutFileHashes.ts";
import {
  ingestSubmissionFilesFromZip,
  MAX_FILE_SIZE_MB,
  MAX_SUBMISSION_ZIP_MB,
  SubmissionFileTooLargeError,
  SubmissionTooLargeError
} from "../_shared/SubmissionIngestion.ts";
import { REQUEST_SCOPED_AUTH_OPTIONS } from "../_shared/requestScopedAuthOptions.ts";

/* eslint-disable no-console */

/** Mirrors REJECTION_ERROR_TYPES in PushDirectSubmission.ts: rows carrying these are never promoted. */
const REJECTION_ERROR_TYPES = new Set([
  "file_too_large",
  "submission_too_large",
  "empty_submission",
  "after_due_date",
  "finalized_early"
]);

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
  | "ingestion_pending"
  | "created_at"
>;

/** PostgREST caps every response at max_rows (1000), silently. Page anything that can exceed it. */
const PAGE_SIZE = 1000;

export type Outcome = "recovered" | "would_recover" | "still_empty" | "unknown" | "too_large" | "error";

export type ParsedArgs = { assignmentId: number; apply: boolean; repo?: string };

export function parseArgs(argv: string[]): ParsedArgs {
  const opts: { assignmentId?: number; apply: boolean; repo?: string } = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--repo" || arg.startsWith("--repo=")) {
      // A missing value must not silently widen the run to the whole assignment.
      if (opts.repo !== undefined) throw new Error("Duplicate --repo argument");
      const value = arg === "--repo" ? argv[++i] : arg.slice("--repo=".length);
      if (!value || value.trim() === "" || value.startsWith("-")) {
        throw new Error("--repo requires a non-empty <owner>/<repo> value");
      }
      opts.repo = value;
    } else if (opts.assignmentId === undefined && /^\d+$/.test(arg)) {
      const id = Number(arg);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid assignment_id: ${arg}`);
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

/** Map of submission id -> the rejection error types it carries, for the rows that carry any. */
async function loadRejections(supabase: SupabaseClient<Database>, ids: number[]): Promise<Map<number, Set<string>>> {
  const rows = await chunkedIn(ids, (chunk) =>
    fetchAll((from, to) =>
      supabase
        .from("workflow_run_error")
        .select("id, submission_id, data")
        .in("submission_id", chunk)
        .order("id")
        .range(from, to)
    )
  );
  const out = new Map<number, Set<string>>();
  for (const r of rows) {
    const t = (r.data as { error_type?: string } | null)?.error_type;
    if (!r.submission_id || !t || !REJECTION_ERROR_TYPES.has(t)) continue;
    out.set(r.submission_id, (out.get(r.submission_id) ?? new Set<string>()).add(t));
  }
  return out;
}

/**
 * What --apply would conclude about a push, without writing anything. The hash is the one
 * ingestSubmissionFilesFromZip compares: zipball top directory stripped, per-file sha256, narrowed
 * to the submissionFiles globs. A narrowed set with no files is "not empty", as in ingestion.
 * Applies ingestion's zip and per-file size limits to the declared sizes; the cap on the total
 * unzipped size is left to --apply.
 */
export async function classifyZip(
  zipBuffer: Buffer,
  matcher: (p: string) => boolean,
  handoutHashes: Set<string>
): Promise<"would_recover" | "still_empty" | "too_large"> {
  if (zipBuffer.length > MAX_SUBMISSION_ZIP_MB * 1024 * 1024) return "too_large";
  const zip = await openZip.buffer(zipBuffer);
  const hashes: Record<string, string> = {};
  for (const f of zip.files as {
    path: string;
    type: string;
    uncompressedSize?: number;
    buffer: () => Promise<Buffer>;
  }[]) {
    if (f.type !== "File") continue;
    if ((f.uncompressedSize ?? 0) > MAX_FILE_SIZE_MB * 1024 * 1024) return "too_large";
    const rel = f.path.split("/").slice(1).join("/");
    if (rel === "" || !matcher(rel)) continue;
    hashes[rel] = sha256Hex(await f.buffer());
  }
  if (Object.keys(hashes).length === 0) return "would_recover";
  return handoutHashes.has(computeCombinedHashFromFileHashes(hashes)) ? "still_empty" : "would_recover";
}

/** Remove a submission's files (storage blobs first, since the rows are the only record of the keys). */
async function clearFiles(supabase: SupabaseClient<Database>, submissionId: number) {
  const bins = await fetchAll((from, to) =>
    supabase
      .from("submission_files")
      .select("id, storage_key")
      .eq("submission_id", submissionId)
      .eq("is_binary", true)
      .order("id")
      .range(from, to)
  );
  const keys = bins.map((b) => b.storage_key).filter((k): k is string => !!k);
  // Storage remove takes at most 1000 keys per call.
  for (let i = 0; i < keys.length; i += PAGE_SIZE) {
    const { error } = await supabase.storage.from("submission-files").remove(keys.slice(i, i + PAGE_SIZE));
    if (error) throw error;
  }
  const { error } = await supabase.from("submission_files").delete().eq("submission_id", submissionId);
  if (error) throw error;
}

async function setEmptyFlag(supabase: SupabaseClient<Database>, submissionId: number, isEmpty: boolean) {
  const { error } = await supabase.from("submissions").update({ is_empty_submission: isEmpty }).eq("id", submissionId);
  if (error) throw error;
}

/** Delete the `empty_submission` markers of recovered rows. */
export async function clearEmptySubmissionMarkers(
  supabase: SupabaseClient<Database>,
  submissionIds: number[]
): Promise<void> {
  for (let i = 0; i < submissionIds.length; i += 100) {
    const { error } = await supabase
      .from("workflow_run_error")
      .delete()
      .in("submission_id", submissionIds.slice(i, i + 100))
      .eq("data->>error_type", "empty_submission");
    if (error) throw error;
  }
}

export type RecoverOneContext = {
  assignmentId: number;
  matcher: (p: string) => boolean;
  handoutHashes: Set<string>;
  apply: boolean;
  /** For tests; defaults to cloneRepository. */
  cloneRepo?: (repo: string, sha: string, scope: Sentry.Scope) => Promise<Buffer>;
};

export async function recoverOne(
  supabase: SupabaseClient<Database>,
  sub: Submission,
  ctx: RecoverOneContext
): Promise<Outcome> {
  // A pending row is one a webhook delivery is still writing or retiring: the assignment is not quiet.
  if (sub.ingestion_pending) {
    throw new Error("ingestion_pending is still true: a webhook delivery has not finished with this row");
  }
  const scope = new Sentry.Scope();
  scope.setTag("script", "RecoverEmptyRejections");
  scope.setTag("submission_id", String(sub.id));
  const zipBuffer = await (ctx.cloneRepo ?? cloneRepository)(sub.repository!, sub.sha!, scope);

  if (!ctx.apply) return await classifyZip(zipBuffer, ctx.matcher, ctx.handoutHashes);

  // Leftovers from an interrupted run would collide with the re-ingest.
  await clearFiles(supabase, sub.id);
  let isEmpty: boolean | null;
  try {
    ({ isEmpty } = await ingestSubmissionFilesFromZip({
      adminSupabase: supabase,
      zipBuffer,
      submissionId: sub.id,
      classId: sub.class_id,
      profileId: sub.profile_id,
      groupId: sub.assignment_group_id,
      detectEmptyForAssignmentId: ctx.assignmentId,
      emptyHashFilter: ctx.matcher,
      scope
    }));
  } catch (e) {
    // Ingestion rolls back its own partial writes on failure. The row keeps its empty_submission
    // marker; an oversized repo is reported for a human rather than re-labelled here.
    if (e instanceof SubmissionTooLargeError || e instanceof SubmissionFileTooLargeError) return "too_large";
    throw e;
  }
  if (isEmpty !== false) {
    // Still identical to the handout (or the lookup failed): back to a fileless rejection.
    await clearFiles(supabase, sub.id);
    if (isEmpty === null) return "unknown";
    // A no-op unless an interrupted earlier run had already cleared it.
    await setEmptyFlag(supabase, sub.id, true);
    return "still_empty";
  }
  // The marker stays until processSubmitter has settled the active submission.
  await setEmptyFlag(supabase, sub.id, false);
  return "recovered";
}

/**
 * Make the submitter's newest gradeable push active, and return a line for the log. Gradeable = a
 * real push (a sha), not #NOT-GRADED, not a staged regrade preview, not still being ingested, and
 * no rejection marker. A "grade anyway" stub from create_manual_submission_internal is fileless
 * but always has the highest ordinal, so counting it would leave exactly the students this
 * incident stranded graded on nothing.
 */
export async function reconcileActive(
  supabase: SupabaseClient<Database>,
  assignmentId: number,
  sample: Submission,
  apply: boolean,
  /** Rows this run recovered (or, in a dry run, would recover): treated as no longer rejected. */
  recovered: Set<number>
): Promise<string> {
  // trg_guard_individual_active_when_in_group refuses an individual row once its student is in a group.
  if (!sample.assignment_group_id && sample.profile_id) {
    const { data: membership, error: memberErr } = await supabase
      .from("assignment_groups_members")
      .select("assignment_group_id")
      .eq("assignment_id", assignmentId)
      .eq("profile_id", sample.profile_id)
      .limit(1)
      .maybeSingle();
    if (memberErr) throw memberErr;
    if (membership) return `skipped individual activation (student is now in group ${membership.assignment_group_id})`;
  }

  const rows = await fetchAll((from, to) => {
    const q = supabase
      .from("submissions")
      .select("id, ordinal, is_active, is_not_graded, is_staged, ingestion_pending, sha")
      .eq("assignment_id", assignmentId);
    const scoped = sample.assignment_group_id
      ? q.eq("assignment_group_id", sample.assignment_group_id)
      : q.eq("profile_id", sample.profile_id!).is("assignment_group_id", null);
    return scoped.order("ordinal", { ascending: false }).order("id", { ascending: false }).range(from, to);
  });
  const rejections = await loadRejections(
    supabase,
    rows.map((r) => r.id)
  );
  for (const id of recovered) rejections.delete(id);
  const isGradeable = (r: (typeof rows)[number]) =>
    Boolean(r.sha) && !r.is_not_graded && !r.is_staged && !r.ingestion_pending && !rejections.has(r.id);
  const current = rows.find((r) => r.is_active);
  const desired = rows.find(isGradeable);

  const describe = (r?: { id: number; ordinal: number; sha: string | null }) =>
    r ? `#${r.ordinal} (${r.id}${rejections.has(r.id) ? ", rejected" : ""}${r.sha ? "" : ", manual stub"})` : "none";
  if (current?.ingestion_pending) {
    throw new Error(`active ${describe(current)} is still being ingested: the assignment is not quiet`);
  }
  if (!desired) return `no gradeable push; active stays ${describe(current)}`;
  if (current?.id === desired.id) return `active already ${describe(desired)}`;
  // The newest gradeable push was accepted by the webhook, so the active row is someone's choice
  // (a force-push revert, or staff): only a push recovered by this run overrides it.
  if (current && isGradeable(current) && !recovered.has(desired.id)) {
    return `active stays ${describe(current)} (newest gradeable push ${describe(desired)} was not recovered)`;
  }
  const change = `active ${describe(current)} -> ${describe(desired)}`;
  if (!apply) return `would set ${change}`;

  // One transaction: two PostgREST updates would commit the demote alone, and the deferred
  // review-assignment trigger would then move the reviews to whatever row it falls back to.
  // Conditional on the active row read above (or on an empty slot when there was none).
  const { data: status, error } = await supabase.rpc("submission_promote_to_active", {
    p_submission_id: desired.id,
    p_expected_active_submission_id: current?.id ?? desired.id
  });
  if (error) throw new Error(`set active failed, ${change}: ${error.message}`);
  if (status === "promoted") return `set ${change}`;
  if (status === "already_active") return `active already ${describe(desired)}`;
  if (status === "superseded") return `skipped ${change}: the active submission changed during the run; left as is`;
  throw new Error(`set active refused (${status ?? "unknown"}), ${change}`);
}

/** PostgREST errors are plain objects, so `${e}` would print "[object Object]". */
function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  const message = (e as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : String(e);
}

/** Recover one submitter's candidates oldest first, settle the active submission, then drop the markers. */
export async function processSubmitter(
  supabase: SupabaseClient<Database>,
  rows: Submission[],
  ctx: RecoverOneContext,
  tally: Record<Outcome, number>
): Promise<void> {
  const recovered = new Set<number>();
  let failed = false;
  // Oldest first, so an interruption leaves history recovered as a prefix.
  for (const sub of rows) {
    let outcome: Outcome;
    try {
      outcome = await recoverOne(supabase, sub, ctx);
    } catch (e) {
      outcome = "error";
      console.error(`  #${sub.ordinal} ${sub.id} ${sub.sha!.slice(0, 7)}: ${errorMessage(e)}`);
    }
    tally[outcome]++;
    if (outcome === "error" || outcome === "unknown") failed = true;
    if (outcome === "recovered" || outcome === "would_recover") recovered.add(sub.id);
    console.log(`  #${sub.ordinal} ${sub.id} ${sub.sha!.slice(0, 7)} pushed ${sub.created_at}: ${outcome}`);
  }
  if (failed) {
    console.error("  activation and marker removal skipped until the failures above are fixed; rerun");
    return;
  }

  // Also run when nothing was recovered but a rejected row is active (activated by hand).
  if (recovered.size > 0 || rows.some((r) => r.is_active)) {
    try {
      console.log(`  ${await reconcileActive(supabase, ctx.assignmentId, rows[0], ctx.apply, recovered)}`);
    } catch (e) {
      tally.error++;
      console.error(`  activation: ${errorMessage(e)}`);
      return;
    }
  }

  // Last, so a run that stops anywhere above leaves this submitter a candidate for the next run.
  if (ctx.apply && recovered.size > 0) {
    try {
      await clearEmptySubmissionMarkers(supabase, [...recovered]);
    } catch (e) {
      tally.error++;
      console.error(`  marker removal: ${errorMessage(e)}`);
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
  // cloneRepository and the handout rehash both read from GitHub.
  if (assignment.git_provider === "forgejo") {
    throw new Error(`Assignment ${assignmentId} uses Forgejo; this script supports GitHub repositories only`);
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
  const rejections = await loadRejections(
    supabase,
    subs.map((s) => s.id)
  );
  // Only rows rejected for emptiness alone: another rejection (a deadline, an oversized repo) stands.
  const candidates = subs.filter((s) => {
    const types = rejections.get(s.id);
    return types?.size === 1 && types.has("empty_submission");
  });

  const bySubmitter = new Map<string, Submission[]>();
  for (const s of candidates) {
    const k = submitterKey(s);
    bySubmitter.set(k, [...(bySubmitter.get(k) ?? []), s]);
  }

  console.log(
    `${opts.apply ? "APPLY" : "DRY RUN"}: assignment ${opts.assignmentId}, globs [${patterns.join(", ")}], ` +
      `${handoutHashes.size} handout hash(es), ${candidates.length} empty rejection(s) across ${bySubmitter.size} submitter(s)`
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
    await processSubmitter(supabase, rows, { ...opts, handoutHashes, matcher }, tally);
  }

  console.log(`\nSummary: ${JSON.stringify(tally)}`);
  if (tally.error > 0 || tally.unknown > 0) Deno.exit(1);
}

if (import.meta.main) {
  await main();
}
