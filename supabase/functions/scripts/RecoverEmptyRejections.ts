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
 *      latest one); with --apply, stale rows are rewritten. This step covers the whole assignment
 *      even with --repo, because ingestion's own emptiness check reads those rows.
 *   3. With --apply, re-ingests each non-empty push into the SAME submission row, so its ordinal,
 *      created_at (the original push time) and grading review are preserved, then clears
 *      is_empty_submission. Genuinely empty pushes stay rejected.
 *   4. Makes each affected submitter's branch-head push active, or their newest gradeable push when
 *      the head is not gradeable. The webhook only ever activates the branch head, so this is what
 *      it would have done had the pushes been accepted, with one exception: it does not promote a
 *      force-push made after the deadline, and the script cannot tell when the head was pushed.
 *      Gradeable means a real push (a sha), not #NOT-GRADED, not a staged regrade preview, and not
 *      rejected, so a fileless "grade anyway" stub never wins. This also replaces a rejected row
 *      someone activated by hand, and a stub. An accepted push that is already active stays active
 *      unless this run recovered the push that replaces it, so an earlier staff choice survives; a
 *      force-push revert survives because the reverted-to commit is the head. The swap is one
 *      transaction, `submission_promote_to_active`, conditional on the active row the script read,
 *      so the deferred review-assignment trigger follows it to the new row.
 *   5. Removes the recovered rows' `empty_submission` markers last.
 *
 * Grading is never moved. If the active submission, or the push that would replace it, has any
 * grading progress (a released, completed or tweaked review, a completed review assignment, or a
 * comment that is not deleted), the swap would hide or reset it: the trigger moves the review
 * assignments to the new row with completed_at cleared, clears completed_at on the new row's
 * matching reviews and unreleases its grading review, and leaves scores and comments on the old row,
 * which the gradebook stops reading. That submitter is HELD: reported in the dry run and under
 * --apply, the active submission left alone, the markers kept, and the run exits 1. Once staff have
 * decided, rerun that repository with --keep-active-when-graded: the active submission stays and the
 * markers are removed, so the recovered pushes become ordinary inactive submissions that staff can
 * activate from the UI. A promotion that finds the active submission changed since it was read
 * (`superseded`) is held the same way.
 *
 * Deadlines are not re-checked: the webhook applies its deadline gate before inserting, so every
 * row this script touches was already on time when it was pushed.
 *
 * Before you run it
 *   - Who and with what: an operator with production access, using the production service-role key
 *     (the script bypasses RLS, and only the service role may call submission_promote_to_active)
 *     and the Pawtograder GitHub App credentials, which read the student and handout repositories.
 *     A variable already set in the shell takes precedence over --env-file, so check the Target
 *     line the script prints first.
 *   - Fix `submissionFiles` in the grader repo's pawtograder.yml first, and let that push land.
 *   - Turn permit_empty_submissions off for the assignment: with it on, the webhook accepts every
 *     push whatever it contains, and the script refuses to run rather than judge them differently.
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
 *      choice, unless that choice has grading progress.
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
 * that stops anywhere leaves the submitter a candidate. A row an earlier run finished re-ingesting
 * (it has files and is_empty_submission is false) is not cloned, re-ingested or re-judged again, so
 * a rerun never empties a row that is already active. Every other candidate is set back to
 * is_empty_submission = true before its files are cleared and re-ingested, so files left by an
 * interrupted ingest never look finished.
 *
 * Failures that need a human:
 *   - A candidate still ingestion_pending more than 10 minutes after its push was abandoned by a
 *     webhook delivery partway through retiring it; it may still have files and may have lost its
 *     grading review. That submitter is skipped. If the commit is still the branch head, redeliver
 *     its push from the GitHub App's Recent Deliveries and the webhook reclaims the row and ingests
 *     the push again under the fixed globs. Otherwise the row has to be repaired by hand. A younger
 *     pending candidate means the assignment is not quiet; wait and rerun.
 *   - A handout revision that can no longer be read from the template repository stops the run. If
 *     the revision is gone, --skip-handout <sha> compares against its stored hash as is; a push based
 *     on that revision that changed nothing may then be recovered.
 *   - too_large: ingestion's size limits come from this process's environment
 *     (MAX_SUBMISSION_ZIP_MB, MAX_SUBMISSION_UNZIPPED_MB), printed near the top of the output. The webhook
 *     accepted these pushes' size, so a too_large result means the limits here are lower than the
 *     edge runtime's; set them to match and rerun. Any files written are cleared and the row stays
 *     rejected. The dry run checks the zip and per-file limits but not the total unzipped size.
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
 *   # A held submitter, once staff have decided to keep its active submission
 *   deno run ... RecoverEmptyRejections.ts <assignment_id> --repo <owner>/<repo> --keep-active-when-graded --apply
 *
 * Exits 1 if any push failed (error, unknown, too_large) or any submitter was held; fix the cause
 * and rerun.
 *
 * Environment Variables:
 *   SUPABASE_URL: Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY: Supabase service role key
 *   GITHUB_APP_ID: GitHub App ID
 *   GITHUB_PRIVATE_KEY_STRING: GitHub App private key
 *   MAX_SUBMISSION_ZIP_MB, MAX_SUBMISSION_UNZIPPED_MB: optional, as in the edge runtime
 *
 * Afterwards, backfill the code-symbol index. ReindexSubmissions.ts loads .env.local through dotenv,
 * which never overrides a variable already set, so export the production values first:
 *   (set -a; . ./.env.prod; set +a; npx tsx scripts/ReindexSubmissions.ts --assignment <assignment_id>)
 * It reindexes every submission of the assignment, not only the recovered ones.
 */

import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import micromatch from "npm:micromatch";
import { Buffer } from "node:buffer";
import { Open as openZip } from "npm:unzipper";
import { Database } from "../_shared/SupabaseTypes.d.ts";
import { PawtograderConfig } from "../_shared/PawtograderYml.d.ts";
import { cloneRepository, getDefaultBranchHeadSha } from "../_shared/GitHubWrapper.ts";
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

/** Mirrors INGESTION_STALE_MS in PushDirectSubmission.ts: a pending row this old was abandoned. */
const INGESTION_STALE_MS = 10 * 60 * 1000;

/** Read the way SubmissionIngestion.ts reads it, which does not export it; only printed here. */
const MAX_SUBMISSION_UNZIPPED_MB = Number(Deno.env.get("MAX_SUBMISSION_UNZIPPED_MB")) || 300;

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
  | "is_empty_submission"
  | "ingestion_pending"
  | "created_at"
>;

/** PostgREST caps every response at max_rows (1000), silently. Page anything that can exceed it. */
const PAGE_SIZE = 1000;

export type Outcome = "recovered" | "would_recover" | "still_empty" | "unknown" | "too_large" | "error";

/** Per-push outcomes, plus `held`: submitters whose active submission is left for a human to settle. */
export type Tally = Record<Outcome | "held", number>;

export type ParsedArgs = {
  assignmentId: number;
  apply: boolean;
  repo?: string;
  /** For a submitter held over grading progress: keep its active submission and remove the markers. */
  keepActiveWhenGraded: boolean;
  /** Handout revisions that cannot be read any more: compare against their stored hashes as is. */
  skipHandouts: string[];
};

const USAGE =
  "Usage: RecoverEmptyRejections.ts <assignment_id> [--repo owner/name] [--apply] " +
  "[--keep-active-when-graded] [--skip-handout <sha>]...";

export function parseArgs(argv: string[]): ParsedArgs {
  const opts: Omit<ParsedArgs, "assignmentId"> & { assignmentId?: number } = {
    apply: false,
    keepActiveWhenGraded: false,
    skipHandouts: []
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--keep-active-when-graded") {
      opts.keepActiveWhenGraded = true;
    } else if (arg === "--repo" || arg.startsWith("--repo=")) {
      // A missing value must not silently widen the run to the whole assignment.
      if (opts.repo !== undefined) throw new Error("Duplicate --repo argument");
      const value = arg === "--repo" ? argv[++i] : arg.slice("--repo=".length);
      if (!value || value.trim() === "" || value.startsWith("-")) {
        throw new Error("--repo requires a non-empty <owner>/<repo> value");
      }
      opts.repo = value;
    } else if (arg === "--skip-handout" || arg.startsWith("--skip-handout=")) {
      const value = arg === "--skip-handout" ? argv[++i] : arg.slice("--skip-handout=".length);
      if (!value || !/^[0-9a-f]{40}$/.test(value)) {
        throw new Error("--skip-handout requires a full 40-character commit sha");
      }
      opts.skipHandouts.push(value);
    } else if (opts.assignmentId === undefined && /^\d+$/.test(arg)) {
      const id = Number(arg);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid assignment_id: ${arg}`);
      opts.assignmentId = id;
    } else {
      throw new Error(`Unrecognized argument: ${arg}`);
    }
  }
  if (opts.assignmentId === undefined) throw new Error(USAGE);
  // Settling held submitters is a per-repository decision made with staff, never assignment-wide.
  if (opts.keepActiveWhenGraded && opts.repo === undefined) {
    throw new Error("--keep-active-when-graded requires --repo <owner>/<repo>");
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
 * The assignment's push-direct rows whose only rejection is `empty_submission`, oldest first, limited
 * to one repository when `repo` is given. Another rejection (a deadline, an oversized repo) stands.
 */
export async function loadCandidates(
  supabase: SupabaseClient<Database>,
  assignmentId: number,
  repo?: string
): Promise<Submission[]> {
  const subs = await fetchAll((from, to) => {
    const q = supabase
      .from("submissions")
      .select(
        "id, class_id, profile_id, assignment_group_id, repository, sha, ordinal, is_active, is_not_graded, is_empty_submission, ingestion_pending, created_at"
      )
      .eq("assignment_id", assignmentId)
      .eq("run_number", 0)
      .eq("run_attempt", 0)
      .not("repository", "is", null)
      .not("sha", "is", null);
    return (repo ? q.eq("repository", repo) : q)
      .order("ordinal", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
  });
  const rejections = await loadRejections(
    supabase,
    subs.map((s) => s.id)
  );
  return subs.filter((s) => {
    const types = rejections.get(s.id);
    return types?.size === 1 && types.has("empty_submission");
  });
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

async function hasFiles(supabase: SupabaseClient<Database>, submissionId: number): Promise<boolean> {
  const { data, error } = await supabase
    .from("submission_files")
    .select("id")
    .eq("submission_id", submissionId)
    .limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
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

export type RunContext = {
  assignmentId: number;
  matcher: (p: string) => boolean;
  handoutHashes: Set<string>;
  apply: boolean;
  /** See ParsedArgs. */
  keepActiveWhenGraded?: boolean;
  /** For tests; defaults to cloneRepository. */
  cloneRepo?: (repo: string, sha: string, scope: Sentry.Scope) => Promise<Buffer>;
  /** For tests; defaults to getDefaultBranchHeadSha. Undefined means the head is unknown. */
  branchHead?: (repo: string, scope: Sentry.Scope) => Promise<string | undefined>;
};

function scriptScope(submissionId?: number): Sentry.Scope {
  const scope = new Sentry.Scope();
  scope.setTag("script", "RecoverEmptyRejections");
  if (submissionId !== undefined) scope.setTag("submission_id", String(submissionId));
  return scope;
}

export async function recoverOne(
  supabase: SupabaseClient<Database>,
  sub: Submission,
  ctx: RunContext
): Promise<Outcome> {
  if (sub.ingestion_pending) {
    // The webhook's own rule (INGESTION_STALE_MS): younger is possibly in progress, older abandoned.
    if (Date.now() - new Date(sub.created_at).getTime() > INGESTION_STALE_MS) {
      throw new Error(
        "abandoned: ingestion_pending is still true long after the push, so a webhook delivery stopped while " +
          "retiring this row; it needs a redelivery or a hand repair (see the header)"
      );
    }
    throw new Error("ingestion_pending is still true: a webhook delivery has not finished with this row (not quiet)");
  }
  // This script's own checkpoint: the webhook clears the files of every row it rejects and sets
  // is_empty_submission = true before writing the marker, and the re-ingest below sets it back to
  // true before touching files. So files plus a false flag mean an earlier run finished this row.
  if (!sub.is_empty_submission && (await hasFiles(supabase, sub.id))) return ctx.apply ? "recovered" : "would_recover";

  const scope = scriptScope(sub.id);
  const zipBuffer = await (ctx.cloneRepo ?? cloneRepository)(sub.repository!, sub.sha!, scope);

  if (!ctx.apply) return await classifyZip(zipBuffer, ctx.matcher, ctx.handoutHashes);

  // Not finished: start over. The flag goes back to true first, so files left by an interrupted
  // ingest never pass the checkpoint above.
  if (!sub.is_empty_submission) await setEmptyFlag(supabase, sub.id, true);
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
    // The row keeps its empty_submission marker. Ingestion's own rollback is best effort and
    // reports only to Sentry, so clear what it may have left.
    if (e instanceof SubmissionTooLargeError || e instanceof SubmissionFileTooLargeError) {
      await clearFiles(supabase, sub.id);
      return "too_large";
    }
    throw e;
  }
  if (isEmpty !== false) {
    // Still identical to the handout (or the lookup failed): back to a fileless rejection.
    await clearFiles(supabase, sub.id);
    return isEmpty === null ? "unknown" : "still_empty";
  }
  // The marker stays until processSubmitter has settled the active submission.
  await setEmptyFlag(supabase, sub.id, false);
  return "recovered";
}

/**
 * Grading done on a submission that changing the active submission would hide or reset, as short
 * labels; empty when there is none. See the header for what the review-assignment trigger does.
 * total_score is not a signal: a deduct-from-total criterion scores its full points before anyone
 * has graded.
 */
export async function gradingProgress(supabase: SupabaseClient<Database>, submissionId: number): Promise<string[]> {
  const found: string[] = [];
  const { data: reviews, error: reviewsErr } = await supabase
    .from("submission_reviews")
    .select("id, released, completed_at, tweak")
    .eq("submission_id", submissionId);
  if (reviewsErr) throw reviewsErr;
  if ((reviews ?? []).some((r) => r.released)) found.push("a released review");
  if ((reviews ?? []).some((r) => r.completed_at)) found.push("a completed review");
  if ((reviews ?? []).some((r) => Number(r.tweak) !== 0)) found.push("a score tweak");

  const { data: done, error: doneErr } = await supabase
    .from("review_assignments")
    .select("id")
    .eq("submission_id", submissionId)
    .not("completed_at", "is", null);
  if (doneErr) throw doneErr;
  if ((done ?? []).length > 0) found.push(`${done!.length} completed review assignment(s)`);

  const comments = await Promise.all([
    supabase.from("submission_comments").select("id").eq("submission_id", submissionId).is("deleted_at", null).limit(1),
    supabase
      .from("submission_file_comments")
      .select("id")
      .eq("submission_id", submissionId)
      .is("deleted_at", null)
      .limit(1),
    supabase
      .from("submission_artifact_comments")
      .select("id")
      .eq("submission_id", submissionId)
      .is("deleted_at", null)
      .limit(1)
  ]);
  ["comments", "file comments", "artifact comments"].forEach((label, i) => {
    const { data, error } = comments[i];
    if (error) throw error;
    if ((data ?? []).length > 0) found.push(label);
  });
  return found;
}

/** What reconcileActive did. `settled: false` means the submitter is held: keep its markers. */
export type Reconciliation = { message: string; settled: boolean };

/**
 * Make the submitter's branch-head push active, or the newest gradeable one when the head is not
 * gradeable. Gradeable = a real push (a sha), not #NOT-GRADED, not a staged regrade preview, not
 * still being ingested, and no rejection marker. A "grade anyway" stub from
 * create_manual_submission_internal is fileless but always has the highest ordinal, so counting it
 * would leave exactly the students this incident stranded graded on nothing.
 */
export async function reconcileActive(
  supabase: SupabaseClient<Database>,
  sample: Submission,
  /** Rows this run recovered (or, in a dry run, would recover): treated as no longer rejected. */
  recovered: Set<number>,
  ctx: RunContext
): Promise<Reconciliation> {
  const { assignmentId, apply } = ctx;
  const settled = (message: string): Reconciliation => ({ message, settled: true });
  const held = (message: string): Reconciliation => ({ message: `HELD: ${message}`, settled: false });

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
    if (membership) {
      return settled(`skipped individual activation (student is now in group ${membership.assignment_group_id})`);
    }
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
  const newest = rows.find(isGradeable);

  const describe = (r?: { id: number; ordinal: number; sha: string | null }) =>
    r ? `#${r.ordinal} (${r.id}${rejections.has(r.id) ? ", rejected" : ""}${r.sha ? "" : ", manual stub"})` : "none";
  if (current?.ingestion_pending) {
    throw new Error(`active ${describe(current)} is still being ingested: the assignment is not quiet`);
  }
  if (!newest) return settled(`no gradeable push; active stays ${describe(current)}`);
  if (current?.id === newest.id) return settled(`active already ${describe(newest)}`);

  // The webhook only ever activates the branch head, so prefer it, as it would have.
  const head = await (ctx.branchHead ?? getDefaultBranchHeadSha)(sample.repository!, scriptScope());
  const headRow = head ? rows.find((r) => r.sha === head && isGradeable(r)) : undefined;
  const desired = headRow ?? newest;
  if (current?.id === desired.id) {
    return settled(`active stays ${describe(current)}: it is the branch head (newer ${describe(newest)})`);
  }
  // The desired push was accepted by the webhook and is not active, so the active row is someone's
  // choice: only a push recovered by this run overrides it.
  if (current && isGradeable(current) && !recovered.has(desired.id)) {
    const which = desired === headRow ? "the branch head" : "the newest gradeable push";
    return settled(`active stays ${describe(current)} (${which}, ${describe(desired)}, was not recovered)`);
  }

  // Never move grading: the swap would hide the active row's and reset the new row's.
  if (current) {
    const graded: string[] = [];
    const onCurrent = await gradingProgress(supabase, current.id);
    if (onCurrent.length > 0) graded.push(`active ${describe(current)} has ${onCurrent.join(", ")}`);
    const onDesired = await gradingProgress(supabase, desired.id);
    if (onDesired.length > 0) graded.push(`${describe(desired)} has ${onDesired.join(", ")}`);
    if (graded.length > 0) {
      if (ctx.keepActiveWhenGraded) {
        return settled(`active stays ${describe(current)} (--keep-active-when-graded): ${graded.join("; ")}`);
      }
      return held(
        `grading progress: ${graded.join("; ")}. ${apply ? "Did not set" : "Would not set"} ${describe(desired)} ` +
          `active; once staff decide, rerun with --keep-active-when-graded to keep the active submission`
      );
    }
  }

  const change = `active ${describe(current)} -> ${describe(desired)}`;
  if (!apply) return settled(`would set ${change}`);

  // One transaction: two PostgREST updates would commit the demote alone, and the deferred
  // review-assignment trigger would then move the reviews to whatever row it falls back to.
  // Conditional on the active row read above (or on an empty slot when there was none).
  const { data: status, error } = await supabase.rpc("submission_promote_to_active", {
    p_submission_id: desired.id,
    p_expected_active_submission_id: current?.id ?? desired.id
  });
  if (error) throw new Error(`set active failed, ${change}: ${error.message}`);
  if (status === "promoted") return settled(`set ${change}`);
  if (status === "already_active") return settled(`active already ${describe(desired)}`);
  if (status === "superseded") return held(`${change} skipped: the active submission changed during the run`);
  throw new Error(`set active refused (${status ?? "unknown"}), ${change}`);
}

/** PostgREST errors are plain objects, so `${e}` would print "[object Object]". */
function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  const message = (e as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : String(e);
}

export function emptyTally(): Tally {
  return { recovered: 0, would_recover: 0, still_empty: 0, unknown: 0, too_large: 0, error: 0, held: 0 };
}

/** 1 when any push failed or any submitter was held: each needs a human, then a rerun. */
export function exitCode(tally: Tally): number {
  return tally.error + tally.unknown + tally.too_large + tally.held > 0 ? 1 : 0;
}

/** Recover one submitter's candidates oldest first, settle the active submission, then drop the markers. */
export async function processSubmitter(
  supabase: SupabaseClient<Database>,
  rows: Submission[],
  ctx: RunContext,
  tally: Tally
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
    if (outcome === "error" || outcome === "unknown" || outcome === "too_large") failed = true;
    if (outcome === "recovered" || outcome === "would_recover") recovered.add(sub.id);
    console.log(`  #${sub.ordinal} ${sub.id} ${sub.sha!.slice(0, 7)} pushed ${sub.created_at}: ${outcome}`);
  }
  if (failed) {
    console.error("  activation and marker removal skipped until the failures above are fixed; rerun");
    return;
  }

  // Also run when nothing was recovered but a rejected row is active (activated by hand).
  if (recovered.size > 0 || rows.some((r) => r.is_active)) {
    let result: Reconciliation;
    try {
      result = await reconcileActive(supabase, rows[0], recovered, ctx);
    } catch (e) {
      tally.error++;
      console.error(`  activation: ${errorMessage(e)}`);
      return;
    }
    if (!result.settled) {
      tally.held++;
      console.error(`  ${result.message}`);
      return;
    }
    console.log(`  ${result.message}`);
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

export type HandoutDeps = {
  /** For tests; defaults to computeHandoutFileHashesForCommit. */
  computeHandoutHashes?: typeof computeHandoutFileHashesForCommit;
  /** For tests; defaults to seedHandoutFileHashes. */
  seedHandoutHashes?: typeof seedHandoutFileHashes;
};

/**
 * The handout hashes to compare against, keyed by handout commit, recomputed under the CURRENT
 * globs. The grader-repo push that follows a config fix reseeds only latest_template_sha, so rows
 * for older handout revisions still hold hashes over the old globs; a student on one of those
 * revisions who changed nothing would then match no row and be "recovered". With --apply, stale
 * rows are rewritten so the ingestion's own lookup sees the same values. That lookup reads every
 * row, which is why this step covers the whole assignment even under --repo.
 */
export async function currentHandoutHashes(
  supabase: SupabaseClient<Database>,
  params: {
    assignmentId: number;
    classId: number;
    templateRepo: string;
    patterns: string[];
    apply: boolean;
    repoScoped: boolean;
    skipHandouts: string[];
  },
  deps: HandoutDeps = {}
): Promise<Set<string>> {
  const { assignmentId, classId, templateRepo, patterns, apply } = params;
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
  const unknownSkips = params.skipHandouts.filter((sha) => !stored.some((row) => row.sha === sha));
  if (unknownSkips.length > 0) {
    throw new Error(`--skip-handout ${unknownSkips.join(", ")}: not a recorded handout revision of this assignment`);
  }

  const compute = deps.computeHandoutHashes ?? computeHandoutFileHashesForCommit;
  const seed = deps.seedHandoutHashes ?? seedHandoutFileHashes;
  const wide = params.repoScoped ? " (assignment-wide: --repo does not limit this step)" : "";
  const scope = scriptScope();
  const caches: HandoutHashCaches = { commitTree: new Map(), blobHash: new Map() };
  const out = new Set<string>();
  for (const row of stored) {
    const short = row.sha.slice(0, 7);
    if (params.skipHandouts.includes(row.sha)) {
      console.log(`Handout ${short}: skipped (--skip-handout); comparing against its stored hash as is`);
      out.add(row.combined_hash);
      continue;
    }
    let combined_hash: string;
    try {
      ({ combined_hash } = await compute({ templateRepo, commitSha: row.sha, expectedFiles: patterns, scope, caches }));
    } catch (e) {
      throw new Error(
        `Handout ${row.sha} cannot be read from ${templateRepo}: ${errorMessage(e)}. If that is transient, rerun. ` +
          `If the revision is gone, rerun with --skip-handout ${row.sha} to compare against its stored hash as is; ` +
          `a push based on it that changed nothing may then be recovered`
      );
    }
    out.add(combined_hash);
    if (combined_hash === row.combined_hash) continue;
    if (!apply) {
      console.log(`Handout ${short}: stored hash is stale for the current globs; --apply rewrites it${wide}`);
      continue;
    }
    const result = await seed({
      adminSupabase: supabase,
      assignmentId,
      classId,
      templateRepo,
      commitSha: row.sha,
      scope,
      caches
    });
    if (!result.seeded) {
      throw new Error(`Reseeding handout ${row.sha} failed: ${describeHandoutSeedResult(result)}`);
    }
    console.log(`Handout ${short}: rewrote stale hash for the current globs${wide}`);
  }
  return out;
}

export type RunDeps = HandoutDeps & Pick<RunContext, "cloneRepo" | "branchHead">;

/** One run for one assignment. Returns the exit code; throws on a setup problem. */
export async function run(supabase: SupabaseClient<Database>, opts: ParsedArgs, deps: RunDeps = {}): Promise<number> {
  const { assignmentId } = opts;
  const { data: graderRow, error: graderErr } = await supabase
    .from("autograder")
    .select("config")
    .eq("id", assignmentId)
    .single();
  if (graderErr) throw graderErr;
  const sf = (graderRow.config as unknown as PawtograderConfig | null)?.submissionFiles;
  const patterns = sf ? [...(sf.files ?? []), ...(sf.testFiles ?? [])] : [];
  if (patterns.length === 0) {
    throw new Error(`Assignment ${assignmentId} has no submissionFiles; nothing to re-evaluate against`);
  }
  const compiled = micromatch.matcher(patterns);
  const matcher = (p: string) => compiled(p);

  const { data: assignment, error: assignmentErr } = await supabase
    .from("assignments")
    .select("template_repo, class_id, git_provider, permit_empty_submissions")
    .eq("id", assignmentId)
    .single();
  if (assignmentErr) throw assignmentErr;
  // cloneRepository, the branch-head read and the handout rehash all read from GitHub.
  if (assignment.git_provider === "forgejo") {
    throw new Error(`Assignment ${assignmentId} uses Forgejo; this script supports GitHub repositories only`);
  }
  if (assignment.permit_empty_submissions) {
    throw new Error(
      `Assignment ${assignmentId} permits empty submissions, so the webhook now accepts every push whatever it ` +
        `contains, while this script judges them against the handout. Turn permit_empty_submissions off first`
    );
  }
  if (!assignment.template_repo) throw new Error(`Assignment ${assignmentId} has no template_repo`);

  const handoutHashes = await currentHandoutHashes(
    supabase,
    {
      assignmentId,
      classId: assignment.class_id,
      templateRepo: assignment.template_repo,
      patterns,
      apply: opts.apply,
      repoScoped: opts.repo !== undefined,
      skipHandouts: opts.skipHandouts
    },
    deps
  );

  const candidates = await loadCandidates(supabase, assignmentId, opts.repo);
  const bySubmitter = new Map<string, Submission[]>();
  for (const s of candidates) {
    const k = submitterKey(s);
    bySubmitter.set(k, [...(bySubmitter.get(k) ?? []), s]);
  }

  console.log(
    `${opts.apply ? "APPLY" : "DRY RUN"}: assignment ${assignmentId}${opts.repo ? `, repository ${opts.repo}` : ""}, ` +
      `globs [${patterns.join(", ")}], ${handoutHashes.size} handout hash(es), size limits ${MAX_SUBMISSION_ZIP_MB} MB ` +
      `zip / ${MAX_SUBMISSION_UNZIPPED_MB} MB unzipped / ${MAX_FILE_SIZE_MB} MB per file, ` +
      `${candidates.length} empty rejection(s) across ${bySubmitter.size} submitter(s)`
  );

  const ctx: RunContext = {
    assignmentId,
    matcher,
    handoutHashes,
    apply: opts.apply,
    keepActiveWhenGraded: opts.keepActiveWhenGraded,
    cloneRepo: deps.cloneRepo,
    branchHead: deps.branchHead
  };
  const tally = emptyTally();
  for (const [key, rows] of bySubmitter) {
    console.log(`\n${rows[0].repository} (${key})`);
    await processSubmitter(supabase, rows, ctx, tally);
  }

  console.log(`\nSummary: ${JSON.stringify(tally)}`);
  if (tally.held > 0) {
    console.error(
      `${tally.held} submitter(s) HELD (see the HELD lines above): active submission left as is, markers kept, ` +
        `so every rerun reports them until they are settled`
    );
  }
  return exitCode(tally);
}

async function main() {
  const opts = parseArgs(Deno.args);
  const url = Deno.env.get("SUPABASE_URL") || "";
  // A variable already set in the shell wins over --env-file, so say which project this is.
  console.log(`Target: ${url || "(SUPABASE_URL is not set)"}`);
  const supabase = createClient<Database>(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "", {
    auth: REQUEST_SCOPED_AUTH_OPTIONS
  });
  Deno.exit(await run(supabase, opts));
}

if (import.meta.main) {
  await main();
}
