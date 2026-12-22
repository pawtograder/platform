import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, SupabaseClient } from "jsr:@supabase/supabase-js@2";
import * as Sentry from "npm:@sentry/deno@10.10.0";
import type { Database } from "../_shared/SupabaseTypes.d.ts";
import type { Json } from "../_shared/SupabaseTypes.d.ts";
import type {
  ExamAsyncEnvelope,
  ExtractTemplateArgs,
  FinalizeArgs,
  MatchArgs,
  ProcessPageArgs
} from "../_shared/ExamAsyncTypes.ts";
import { FINALIZE_ANSWER_REGION_SELECT } from "./finalizeQueries.ts";
import {
  getExamVisionProvider,
  ProviderRateLimitError,
  ProviderTransientError,
  TemplateExtractError,
  templateExtractGroupCount,
  wordsInRegion,
  type ExamVisionProvider,
  type NormRect,
  type PageImage
} from "../_shared/examVision.ts";
import { assertScanPathInScope, ScanPathRejectedError, type ScanScope } from "../_shared/examScanPath.ts";
import { mapRectToScan, wordsToTemplate } from "../_shared/examRegistration.ts";
import { alignBatch, loadTemplates, ocrWords, requireAligned, toOcrData } from "./pageAlignment.ts";
import { downloadImage, downloadImageCached } from "./storage.ts";
import { holdLease, type Lease } from "../_shared/examWorkerLease.ts";
import {
  currentTemplateMatchesJob,
  EXTRACTION_JOBS,
  failExtractionJobOnGiveUp,
  releaseExtractionJob,
  sameTemplatePageIds,
  templateMismatchError
} from "./extractionJobFailure.ts";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

const QUEUE = "exam_processing";
const DLQ = "exam_processing_dlq";
const PGMQ_MAX_READ_CT = 8;
// Cap rate-limit requeues. requeue() sends a FRESH pgmq message (read_ct resets to 0), so the
// PGMQ_MAX_READ_CT poison-pill guard never trips on the requeue path; without this bound a
// message behind a permanently-exhausted provider quota would requeue forever.
const MAX_RATE_LIMIT_RETRIES = 20;
// `match` must not run until every process_page message for the batch has finished OCR (they
// are separate queue messages and may be handled by concurrent worker invocations). When OCR
// is still outstanding the match message re-queues itself with this delay, bounded by
// MAX_OCR_WAIT_RETRIES -- ~15 min, comfortably longer than OCR of a large batch, after which
// it is treated as a real failure so the batch surfaces an error instead of waiting forever.
// Under E2E with the fake vision provider, OCR finishes in milliseconds so a 1s requeue delay
// avoids stalling tests for 30s when `match` races `process_page`.
const OCR_WAIT_SECONDS =
  Deno.env.get("E2E_ENABLE") === "true" && Deno.env.get("EXAM_VISION_PROVIDER") === "fake" ? 1 : 30;
const MAX_OCR_WAIT_RETRIES = 30;

type QueueMessage = {
  msg_id: number;
  read_ct: number;
  enqueued_at: string;
  message: ExamAsyncEnvelope;
};

type Admin = SupabaseClient<Database>;

// ---------------------------------------------------------------------------
// Claims (#1158)
// ---------------------------------------------------------------------------
// A read claims one message for READ_VISIBILITY_SECONDS. process_page and match then hold it on a
// renewable lease (../_shared/examWorkerLease.ts), so a worker that stops hands it back in about
// LEASE_SECONDS. Every other method keeps the read's window and runs exactly as before.
const LEASED_METHODS: ReadonlySet<string> = new Set(["process_page", "match"]);
const READ_VISIBILITY_SECONDS = 120;
// The same per-invocation cap as the previous 50 reads of 5.
const MAX_MESSAGES_PER_INVOCATION = 250;
// A storage read in OCR or match that has not finished by then fails (storage.ts): with the lease
// renewing, a download that never returns would otherwise hold the message until the isolate dies.
const LEASED_DOWNLOAD_TIMEOUT_MS = 60_000;

// The claim a handler runs under. `checked` is true when the lease's first call established that
// the claim-checked functions exist (examWorkerLease.ts, ClaimMode "leased"): then every queue
// disposition, batch status, link and suggestion write for this message goes through them, so a
// worker that has lost the message changes nothing. When false (finalize and the other methods,
// or a lease that found the functions missing) the writes are the ones the worker always made.
type Claim = { msgId: number; readCt: number; checked: boolean };

// Another reader holds this message now. The handler stops without requeueing, dead-lettering or
// archiving: those belong to the reader that holds it.
class NotOwnerError extends Error {}

/**
 * Matching refused to regroup pages because the grouping would change the pages of an exam a human
 * confirmed or skipped, or that has been finalized (exam_link_scan_groups, errcode EX409). Retrying
 * gives the same answer, so it is dead-lettered at once and shown on the batch, as a rejected scan is.
 */
class ScanGroupChangeRejectedError extends ScanPathRejectedError {
  constructor(message: string) {
    super(message);
    this.name = "ScanGroupChangeRejectedError";
  }
}

// ---------------------------------------------------------------------------
// Logging (#1157)
// ---------------------------------------------------------------------------
// This worker had three console statements and all three sat on error paths, so a run that went
// wrong showed nothing at all. In the CI run for #1088 (run 40775885939) it was invoked 197 times
// and printed not one line of its own, while discord-async-worker logged every pass beside it. The
// cause was getExamVisionProvider() throwing because EXAM_VISION_PROVIDER was unset, which one line
// would have said outright; instead the only symptom was a batch sitting at "ocr".
//
// These lines answer one question: did it run, and what did it see. The prefix follows the
// [scope] convention discord-async-worker uses, so the two read the same way in one log artifact.
function log(message: string): void {
  console.log(`[exam-async-worker] ${message}`);
}

async function archive(admin: Admin, msgId: number): Promise<void> {
  // The one queue call whose error is deliberately ignored. A failed archive leaves the message
  // to be redelivered and the handler re-run, which every handler here is written to tolerate
  // (at-least-once). Throwing would turn a harmless duplicate delivery into a batch-level
  // failure -- the opposite trade-off from sendEnvelope, where a swallowed failure LOSES work.
  await admin.schema("pgmq_public").rpc("archive", { queue_name: QUEUE, message_id: msgId });
}

// A retry of this message: the same (method, args) pairing of the discriminated envelope, with
// retry_count bumped. (An OCR wait bumps ocr_waits instead, so it spends no retry budget; doMatch.)
async function retry(admin: Admin, claim: Claim, env: ExamAsyncEnvelope, delaySeconds: number): Promise<void> {
  await replace(admin, claim, { ...env, retry_count: (env.retry_count ?? 0) + 1 }, delaySeconds);
}

async function sendEnvelope(admin: Admin, next: ExamAsyncEnvelope, delaySeconds: number): Promise<void> {
  const { error } = await admin.schema("pgmq_public").rpc("send", {
    queue_name: QUEUE,
    message: next as unknown as Json,
    sleep_seconds: delaySeconds
  });
  // Throwing is what preserves the job. Every caller is followed by archive() of the message
  // being replaced, so swallowing a failed send would archive the original with no replacement
  // queued -- the OCR, match or finalize work would simply vanish. Throwing instead propagates
  // out before that archive, leaving the original message to reappear when its pgmq visibility
  // timeout lapses. (Reported by Codex against 13b45d59; the omission predates the sendEnvelope
  // refactor but that refactor put both the retry and the OCR-wait path through it.)
  if (error) throw new Error(`requeue ${next.method} (batch ${next.batch_id}) failed: ${error.message}`);
}

async function deadLetter(admin: Admin, env: ExamAsyncEnvelope, msgId: number, error: unknown): Promise<void> {
  // Same shape of omission as sendEnvelope above: the caller archives the original right after
  // this, so dead-lettering that fails silently drops the job. There are TWO records here and
  // either one suffices -- the DLQ message (replayable) and the audit row (durable, queryable)
  // -- so a single failure is reported and tolerated. Both failing is different: nothing
  // anywhere would remember the job, so throw and let the original message come back after its
  // visibility timeout instead of being archived into oblivion.
  const { error: dlqErr } = await admin
    .schema("pgmq_public")
    .rpc("send", { queue_name: DLQ, message: env as unknown as Json, sleep_seconds: 0 });
  if (dlqErr) {
    console.error(`dead-letter queue send failed for ${env.method} (batch ${env.batch_id}): ${dlqErr.message}`);
    Sentry.captureException(new Error(`dead-letter queue send failed: ${dlqErr.message}`));
  }
  const { error: auditErr } = await admin.from("exam_async_worker_dlq_messages").insert({
    original_msg_id: msgId,
    method: env.method,
    envelope: env as unknown as Json,
    error_message: error instanceof Error ? error.message : String(error),
    error_type: error instanceof Error ? error.constructor.name : "Unknown",
    retry_count: env.retry_count ?? 0,
    class_id: env.class_id,
    debug_id: env.debug_id ?? null
  });
  if (auditErr) {
    console.error(`dead-letter audit insert failed for ${env.method} (batch ${env.batch_id}): ${auditErr.message}`);
    Sentry.captureException(new Error(`dead-letter audit insert failed: ${auditErr.message}`));
  }
  if (dlqErr && auditErr) {
    // Yes, this can loop: the caller skips its archive, the message redelivers, and dead-lettering
    // is attempted again. That is intended. Both a pgmq send AND a plain table insert failing
    // means the database is effectively unavailable, and retrying until it recovers is strictly
    // better than archiving a student's scanned exam into nothing. pgmq messages do not expire,
    // and the worker only runs on its invocation cadence, so this costs one failed attempt per
    // run rather than a hot spin.
    throw new Error(
      `dead-lettering ${env.method} (batch ${env.batch_id}) failed on BOTH the queue send and the audit insert; ` +
        `refusing to archive the original message (queue: ${dlqErr.message}; audit: ${auditErr.message})`
    );
  }
}

async function setBatchError(admin: Admin, batchId: number, message: string): Promise<void> {
  // The batch's status IS how staff learn something failed, so a silent failure here leaves a
  // batch sitting in 'ocr'/'finalizing' forever with nothing explaining why. Throwing keeps the
  // message unarchived so the status write is retried.
  //
  // Callers run this BEFORE deadLetter for that reason: if it were second, a failure would
  // redeliver a message that had already been dead-lettered, appending a duplicate DLQ message
  // and audit row on every attempt.
  //
  // Never over 'completed': every confirmed exam was finalized from validated pages, so an error
  // arriving later (a duplicate finalize that read the row before it was stamped) describes stale
  // work, not the batch. It still reaches the DLQ and Sentry.
  const { error: updErr } = await admin
    .from("exam_scan_batches")
    .update({ status: "error", error: message })
    .eq("id", batchId)
    .neq("status", "completed");
  if (updErr) throw new Error(`mark batch ${batchId} errored failed: ${updErr.message}`);
}

// The dispositions, claim-checked when the claim is (pgmq_public.exam_worker_ack / _requeue,
// public.exam_worker_give_up), else the calls the worker always made.
//
// ack is for a checked claim only; an unchecked one archives as before (processMessage). A failed
// ack throws, as replace and giveUp do, and processMessage calls it after the handler's try, so the
// failure reaches runBatch rather than the retry path: runBatch restores the read's window, so the
// message is redelivered at the read window's pace, not after the last 30 s lease, and read_ct is
// not spent faster than before. If the ack did commit, the restore finds the message gone.
async function ack(admin: Admin, claim: Claim): Promise<void> {
  const { data, error } = await admin
    .schema("pgmq_public")
    .rpc("exam_worker_ack", { p_msg_id: claim.msgId, p_read_ct: claim.readCt });
  if (error) throw new Error(`ack of msg ${claim.msgId} failed: ${error.message}`);
  if (data === "not_owner") log(`ack of msg ${claim.msgId}: another reader holds it now`);
}

// Replace this message with `next`, visible after `delaySeconds`.
async function replace(admin: Admin, claim: Claim, next: ExamAsyncEnvelope, delaySeconds: number): Promise<void> {
  if (!claim.checked) {
    await sendEnvelope(admin, next, delaySeconds);
    await archive(admin, claim.msgId);
    return;
  }
  const { data, error } = await admin.schema("pgmq_public").rpc("exam_worker_requeue", {
    p_msg_id: claim.msgId,
    p_read_ct: claim.readCt,
    p_message: next as unknown as Json,
    p_delay: delaySeconds
  });
  // Throwing keeps the original, as sendEnvelope does.
  if (error) throw new Error(`requeue ${next.method} (batch ${next.batch_id}) failed: ${error.message}`);
  if (data === "not_owner") log(`requeue of msg ${claim.msgId}: another reader holds it now`);
}

async function giveUp(admin: Admin, claim: Claim, env: ExamAsyncEnvelope, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  // Before either disposal path, so a failure that cannot be recorded does not lose the message.
  await failExtractionJobOnGiveUp(admin, env, message);
  if (!claim.checked) {
    if (env.batch_id) await setBatchError(admin, env.batch_id, message);
    await deadLetter(admin, env, claim.msgId, error);
    await archive(admin, claim.msgId);
    return;
  }
  const { data, error: rpcErr } = await admin.rpc("exam_worker_give_up", {
    p_msg_id: claim.msgId,
    p_read_ct: claim.readCt,
    p_batch_id: env.batch_id ?? undefined,
    p_error_message: message,
    p_error_type: error instanceof Error ? error.constructor.name : "Unknown",
    p_envelope: env as unknown as Json,
    p_method: env.method,
    p_retry_count: env.retry_count ?? 0,
    p_class_id: env.class_id ?? undefined,
    p_debug_id: env.debug_id ?? undefined
  });
  // As setBatchError and deadLetter do: throwing leaves the message to come back and give up again.
  if (rpcErr) throw new Error(`give up msg ${claim.msgId} failed: ${rpcErr.message}`);
  if (data === "not_owner") log(`give-up of msg ${claim.msgId}: another reader holds it now; leaving it to them`);
  else if (typeof data === "string" && data !== "given_up") {
    // One of the two dead-letter records failed (the other was written). Reported as deadLetter
    // reports it: a log line and a Sentry event.
    console.error(`exam-async-worker give-up for msg ${claim.msgId}: ${data}`);
    Sentry.captureException(new Error(`dead-letter record failed for msg ${claim.msgId}: ${data}`));
  }
}

// Match's batch status writes ('matching', 'review'), only from MATCHABLE_STATUSES as before.
// Returns whether a row moved; throws NotOwnerError when another reader holds the message.
async function setMatchStatus(admin: Admin, claim: Claim, batchId: number, status: "matching" | "review") {
  if (!claim.checked) {
    const { data, error } = await admin
      .from("exam_scan_batches")
      .update({ status })
      .eq("id", batchId)
      .in("status", MATCHABLE_STATUSES)
      .select("id");
    if (error) throw new Error(`set batch ${batchId} to ${status} failed: ${error.message}`);
    return (data?.length ?? 0) > 0;
  }
  const { data, error } = await admin.rpc("exam_worker_set_batch_status", {
    p_msg_id: claim.msgId,
    p_read_ct: claim.readCt,
    p_batch_id: batchId,
    p_status: status,
    p_from: MATCHABLE_STATUSES
  });
  if (error) throw new Error(`set batch ${batchId} to ${status} failed: ${error.message}`);
  if (data === "not_owner") throw new NotOwnerError(`batch ${batchId}: match message taken over`);
  return data === "applied";
}

// Which class, exam and batch a page's image_path must name (#1078). Taken from the batch row:
// staff write image_path, and the page's own exam_id is not tied to its batch's exam.
async function loadScanScope(admin: Admin, batchId: number): Promise<ScanScope> {
  const { data, error } = await admin
    .from("exam_scan_batches")
    .select("id, class_id, exam_id")
    .eq("id", batchId)
    .single();
  if (error || !data) throw new Error(`load scan batch ${batchId} failed: ${error?.message}`);
  return { classId: data.class_id, examId: data.exam_id, batchId: data.id };
}

// ---------------------------------------------------------------------------
// process_page: OCR one scan page
// ---------------------------------------------------------------------------
async function processPage(admin: Admin, batchId: number, args: ProcessPageArgs): Promise<void> {
  const provider = getExamVisionProvider();
  const { data: page, error } = await admin
    .from("exam_scan_pages")
    .select("id, batch_id, image_path, width, height, ocr_data")
    .eq("id", args.scan_page_id)
    .single();
  if (error || !page) throw new Error(`scan page ${args.scan_page_id} not found`);
  // The message was enqueued for batchId, and that batch is what the enqueue RPC authorized. Staff
  // can move a page to another batch of the course afterwards; this job is then obsolete, so it
  // reads nothing and does not error either batch (the page's new batch has its own processing).
  if (page.batch_id !== batchId) return;
  // Idempotent: already OCR'd. Keyed on ocr_data (as the match step's completeness check is),
  // not ocr_text, which is "" for a blank page and would re-send it to the provider every time.
  if (page.ocr_data !== null) return;

  assertScanPathInScope(page.image_path, await loadScanScope(admin, batchId), `scan page ${page.id}`);
  const bytes = await downloadImage(admin, "exam-scans", page.image_path, LEASED_DOWNLOAD_TIMEOUT_MS);
  const img: PageImage = {
    name: page.image_path,
    bytes,
    width: page.width ?? 0,
    height: page.height ?? 0
  };
  const result = await provider.ocrImage(img);
  // Only while the page is still in this batch: if staff moved it during the OCR call, the result
  // belongs to no queued work and is dropped (a zero-row update is not an error).
  //
  // And only while the page has no OCR yet (#1158): the first result stored is kept. A worker whose
  // lease lapsed during the provider call can finish after another worker stored this page's OCR,
  // and match or finalize may already have read it. Both read the same image_path, and nothing
  // clears ocr_data, so this changes nothing else: the early return above already skips a page
  // that has OCR. Template pages are written the same way (pageAlignment.ts).
  const { error: updErr } = await admin
    .from("exam_scan_pages")
    .update({ ocr_text: result.text, ocr_data: toOcrData(result.words) })
    .eq("id", args.scan_page_id)
    .eq("batch_id", batchId)
    .is("ocr_data", null);
  // Throw on write failure so the message is requeued, not archived (would lose the OCR).
  if (updErr) throw new Error(`persist OCR for scan page ${args.scan_page_id} failed: ${updErr.message}`);
}

// ---------------------------------------------------------------------------
// match: group pages into per-student exams, read identity, suggest a match
// ---------------------------------------------------------------------------
type RosterEntry = { profile_id: string; name: string | null };

async function loadRoster(admin: Admin, classId: number): Promise<RosterEntry[]> {
  // Not optional: an empty roster makes every name lookup miss, so a failed read would mark a
  // whole batch unmatched (or match on the SIS id alone) instead of failing and retrying.
  const { data, error } = await admin
    .from("user_roles")
    .select("private_profile_id, profiles!user_roles_private_profile_id_fkey(name)")
    .eq("class_id", classId)
    .eq("role", "student");
  if (error) throw new Error(`load roster for class ${classId} failed: ${error.message}`);
  return (data ?? [])
    .filter((r) => r.private_profile_id)
    .map((r) => ({
      profile_id: r.private_profile_id as string,
      name: (r.profiles as unknown as { name: string | null } | null)?.name ?? null
    }));
}

async function sisIdToProfile(
  admin: Admin,
  classId: number,
  detectedSisId: string | undefined
): Promise<string | null> {
  if (!detectedSisId || !/^\d+$/.test(detectedSisId)) return null;
  const { data: user, error: userErr } = await admin
    .from("users")
    .select("user_id")
    .eq("sis_user_id", parseInt(detectedSisId, 10))
    .maybeSingle();
  // Distinguish "no such SIS id" from "the lookup failed": returning null for the latter
  // silently downgrades a confident SIS match to a name guess, or to unmatched.
  if (userErr) throw new Error(`look up SIS id ${detectedSisId} failed: ${userErr.message}`);
  if (!user?.user_id) return null;
  const { data: ur, error: urErr } = await admin
    .from("user_roles")
    .select("private_profile_id")
    .eq("class_id", classId)
    .eq("role", "student")
    .eq("user_id", user.user_id)
    .maybeSingle();
  if (urErr) throw new Error(`look up enrollment for SIS id ${detectedSisId} failed: ${urErr.message}`);
  return ur?.private_profile_id ?? null;
}

function nameToProfile(detectedName: string | undefined, roster: RosterEntry[]): string | null {
  if (!detectedName) return null;
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const want = norm(detectedName);
  // Collect ALL matches, not the first. Two students who normalize to the same name made
  // .find() hand back whichever happened to come first, as a 0.6-confidence suggestion -- and
  // the review selector labels both profiles with just that name, so staff had no way to tell
  // which paper belonged to whom and could confirm a submission for the wrong student. An
  // ambiguous name is no evidence at all: return null so the row stays unmatched and a human
  // resolves it deliberately.
  const hits = roster.filter((r) => r.name && norm(r.name) === want);
  if (hits.length !== 1) return null;
  return hits[0].profile_id ?? null;
}

// Resolve the two identity signals independently and combine them. When both an SIS id
// and a name resolve, agreement is the strongest signal (confidence 1); disagreement is
// treated as ambiguous — we trust the SIS id but flag low confidence so a grader reviews.
async function matchProfile(
  admin: Admin,
  classId: number,
  detectedSisId: string | undefined,
  detectedName: string | undefined,
  roster: RosterEntry[]
): Promise<{ profile_id: string | null; confidence: number }> {
  const sisProfile = await sisIdToProfile(admin, classId, detectedSisId);
  const nameProfile = nameToProfile(detectedName, roster);

  if (sisProfile && nameProfile) {
    return sisProfile === nameProfile
      ? { profile_id: sisProfile, confidence: 1 } // both agree
      : { profile_id: sisProfile, confidence: 0.5 }; // conflict — trust SIS id, flag for review
  }
  if (sisProfile) return { profile_id: sisProfile, confidence: 0.9 };
  if (nameProfile) return { profile_id: nameProfile, confidence: 0.6 };
  return { profile_id: null, confidence: 0 };
}

// The batch states a match job may run from and move out of: the ones before review. A match
// message that finds its batch anywhere else is stale -- a duplicate that outlived its visibility
// window, or one still waiting on OCR after the batch errored -- and must not overwrite 'error' or
// 'completed' (or move a reviewed or finalizing batch backwards). This cannot tell an old attempt's
// message from a new one once enqueue_exam_process_batch has reset the batch to 'ocr'; that would
// need an attempt id on the message.
const MATCHABLE_STATUSES = ["uploaded", "ocr", "matching"];

// Returns "replaced" when it re-queued itself (the message is then already archived).
async function doMatch(
  admin: Admin,
  env: ExamAsyncEnvelope,
  args: MatchArgs,
  claim: Claim
): Promise<"replaced" | undefined> {
  const classId = env.class_id;
  const provider = getExamVisionProvider();
  const { data: batch, error } = await admin
    .from("exam_scan_batches")
    .select("id, class_id, exam_id, pages_per_exam, total_pages, status")
    .eq("id", args.batch_id)
    .single();
  if (error || !batch) throw new Error(`batch ${args.batch_id} not found`);
  // Before the OCR wait below, so a stale job cannot sit out the wait and then replace an existing
  // batch error with its own.
  if (!MATCHABLE_STATUSES.includes(batch.status)) return undefined;

  // Join the OCR fan-out before doing anything else. enqueue_exam_process_batch sends one
  // process_page message per page plus this single match message, with no ordering guarantee
  // between them, so match can win the race while pages are still un-OCR'd. That mattered
  // twice over: identity is read from OCR words (so a match would be made from missing text),
  // and the unconditional `status = 'review'` below opens confirm/finalize in the UI --
  // finalize treats a page with no ocr_data as having no words and then stamps finalized_at,
  // permanently recording an incomplete artifact that later OCR completion never rebuilds.
  const { count: pendingOcr, error: pendingErr } = await admin
    .from("exam_scan_pages")
    .select("id", { count: "exact", head: true })
    .eq("batch_id", batch.id)
    .is("ocr_data", null);
  if (pendingErr) throw new Error(`count pending OCR for batch ${batch.id} failed: ${pendingErr.message}`);
  if ((pendingOcr ?? 0) > 0) {
    const waits = env.ocr_waits ?? 0;
    if (waits >= MAX_OCR_WAIT_RETRIES) {
      throw new Error(
        `batch ${batch.id} still has ${pendingOcr} page(s) without OCR after ${waits} waits; not advancing to review`
      );
    }
    // A fresh message in this one's place. Leave the batch status alone so the scans page keeps
    // showing it as still processing.
    await replace(admin, claim, { ...env, ocr_waits: waits + 1 }, OCR_WAIT_SECONDS);
    return "replaced";
  }

  // Conditional, so a batch that errored or completed since the check above stays as it is.
  if (!(await setMatchStatus(admin, claim, batch.id, "matching"))) return undefined;

  const perExam = Math.max(1, batch.pages_per_exam);
  const { data: pages, error: pagesErr } = await admin
    .from("exam_scan_pages")
    .select("id, page_index, image_path, width, height")
    .eq("batch_id", batch.id)
    .order("page_index", { ascending: true });
  // A discarded error here read as "the batch legitimately has no pages" and marked it `review`.
  // No match rows get created, and the scans page only offers reprocessing for `uploaded` or
  // `error` batches -- so one transient database failure stranded the batch in an empty review
  // state with no way back. Throw so the queue retry path runs instead.
  if (pagesErr) throw new Error(`load scan pages for batch ${batch.id} failed: ${pagesErr.message}`);
  // enqueue_exam_process_batch checked that every declared page persisted, but staff can delete or
  // move pages after that. Grouping a short batch would still produce whole exams whenever the
  // remaining pages divide evenly, just with the wrong pages in them, so require the full count on
  // the pages actually being grouped. The divisibility check below is a separate requirement.
  if ((pages?.length ?? 0) !== batch.total_pages) {
    throw new Error(
      `batch ${batch.id} has ${pages?.length ?? 0} of ${batch.total_pages} scan pages; ` +
        `re-upload the scan before processing`
    );
  }
  if (!pages || pages.length === 0) {
    await setMatchStatus(admin, claim, batch.id, "review");
    return undefined;
  }
  // Refuse a page count that is not a whole number of exams. Math.ceil below would otherwise
  // make the last group short, and that group sails through review and finalization with the
  // regions for its missing template pages silently skipped -- a permanently incomplete
  // artifact for a real student. enqueue_exam_process_batch already checks that every declared
  // page persisted; this is the separate question of whether the pages divide into exams.
  if (pages.length % perExam !== 0) {
    throw new Error(
      `batch ${batch.id} has ${pages.length} pages, which is not a multiple of ${perExam} page(s) per exam; ` +
        `re-scan the batch or correct pages-per-exam before processing`
    );
  }
  // Check every page's image path before reading any of them for identity (#1078).
  const scanScope: ScanScope = { classId: batch.class_id, examId: batch.exam_id, batchId: batch.id };
  for (const p of pages) assertScanPathInScope(p.image_path, scanScope, `scan page ${p.id}`);

  // Line every page up with its template page before reading any region; a page that cannot be
  // refuses the batch (#1292). Before linking, so a refused batch creates no scanned exams.
  const groupCount = Math.ceil(pages.length / perExam);
  const groups = await alignBatch(
    admin,
    scanScope,
    Array.from({ length: groupCount }, (_, g) => pages.slice(g * perExam, g * perExam + perExam)),
    LEASED_DOWNLOAD_TIMEOUT_MS
  );

  // identity regions (kind name/student_id) defined on the template. A template may
  // define one of each; when both exist we read each independently (they can sit on
  // different pages) and combine the two signals to disambiguate the student.
  const { data: idRegions, error: idRegionsErr } = await admin
    .from("exam_question_regions")
    .select("kind, page_number, x, y, width, height")
    .eq("exam_id", batch.exam_id)
    .in("kind", ["student_id", "name"]);
  // Not checking this meant a failed load looked like "no identity regions defined", which
  // silently falls back to reading the whole first page -- degrading every match in the batch
  // rather than failing.
  if (idRegionsErr) {
    throw new Error(`load identity regions for exam ${batch.exam_id} failed: ${idRegionsErr.message}`);
  }
  type IdRegion = NormRect & { kind: string; page_number: number };
  const sisRegion = (idRegions ?? []).find((r) => r.kind === "student_id") as IdRegion | undefined;
  const nameRegion = (idRegions ?? []).find((r) => r.kind === "name") as IdRegion | undefined;

  // Read the identity within one region (or the whole first page when region is null).
  const readRegionIdentity = async (
    region: IdRegion | undefined,
    groupPages: (typeof groups)[number],
    cache: Map<string, Promise<Uint8Array>>
  ) => {
    const pageNumber = region?.page_number ?? 1;
    // Index the requested template page directly. Clamping to the last available page meant an
    // identity region on template page 4, in a batch whose pages_per_exam only supplies 3, was
    // read from page 3 using page-4 coordinates -- the same wrong-page behaviour that was
    // removed from answer-region handling. The divisibility check does not cover this: it
    // proves the upload divides into whole exams, not that pages_per_exam spans every template
    // page a region references.
    const page = groupPages[pageNumber - 1];
    if (!page) {
      throw new Error(
        `identity region references template page ${pageNumber}, but each exam in batch ${batch.id} ` +
          `has only ${groupPages.length} page(s); correct pages-per-exam or the region's page`
      );
    }
    const bytes = await downloadImageCached(admin, cache, "exam-scans", page.image_path, LEASED_DOWNLOAD_TIMEOUT_MS);
    const img: PageImage = { name: page.image_path, bytes, width: page.width ?? 0, height: page.height ?? 0 };
    const rect: NormRect | null = region ? mapRectToScan(region, page.reg) : null;
    return provider.readIdentity(img, rect);
  };

  const roster = await loadRoster(admin, classId);

  // Create the scanned exams and link every group in one transaction (exam_link_scan_groups). It
  // refuses, as a whole, a grouping that would change the pages of an exam a human confirmed or
  // skipped, or that has been finalized: re-processing must not regroup those onto other pages.
  // Only pages still in this batch are linked; a short count (a page moved or deleted since the
  // load above) is a plain error, so the retry reloads the batch and its count check sees it.
  const linkGroups = groups.map((groupPages, g) => ({ exam_index: g, page_ids: groupPages.map((p) => p.id) }));
  const { data: linkedRows, error: linkErr } = claim.checked
    ? await admin.rpc("exam_worker_link_scan_groups", {
        p_msg_id: claim.msgId,
        p_read_ct: claim.readCt,
        p_batch_id: batch.id,
        p_groups: linkGroups
      })
    : await admin.rpc("exam_link_scan_groups", { p_batch_id: batch.id, p_groups: linkGroups });
  if (linkErr) {
    if (linkErr.code === "EX410") throw new NotOwnerError(`batch ${batch.id}: match message taken over`);
    if (linkErr.code === "EX409") throw new ScanGroupChangeRejectedError(`batch ${batch.id}: ${linkErr.message}`);
    throw new Error(`link scan pages for batch ${batch.id} failed: ${linkErr.message}`);
  }
  const rowAt = new Map(
    ((linkedRows ?? []) as { exam_index: number; scanned_submission_id: number; match_status: string }[]).map((r) => [
      r.exam_index,
      r
    ])
  );

  for (let g = 0; g < groupCount; g++) {
    const groupPages = groups[g];
    const row = rowAt.get(g);
    if (!row) throw new Error(`batch ${batch.id}: no scanned submission returned for exam ${g}; re-run matching`);
    const scannedId = row.scanned_submission_id;

    // Preserve a human's confirmed/skipped decision across re-runs: leave the existing
    // match untouched rather than re-detecting and overwriting it.
    if (row.match_status === "confirmed" || row.match_status === "skipped") continue;

    // Read identity. With both an SIS-id and a name region, take the SIS id from the
    // former and the name from the latter; with one region, use just that; with none,
    // read the whole first page.
    let detectedSisId: string | undefined;
    let detectedName: string | undefined;
    // Shared per-group cache: when both identity regions are on the same page, that page
    // image is fetched once rather than once per region.
    const idImageCache = new Map<string, Promise<Uint8Array>>();
    if (sisRegion && nameRegion) {
      const [sisRes, nameRes] = await Promise.all([
        readRegionIdentity(sisRegion, groupPages, idImageCache),
        readRegionIdentity(nameRegion, groupPages, idImageCache)
      ]);
      detectedSisId = sisRes.sisId;
      detectedName = nameRes.name;
    } else {
      const res = await readRegionIdentity(sisRegion ?? nameRegion, groupPages, idImageCache);
      detectedSisId = res.sisId;
      detectedName = res.name;
    }
    const match = await matchProfile(admin, classId, detectedSisId, detectedName, roster);

    // Conditional on the row STILL being undecided. The humanDecided snapshot above is read
    // before the vision calls, which can take a while: a duplicate worker (one that outlived the
    // 120s visibility window) could read the row as undecided, sit in a provider call while the
    // first worker finished the batch and staff confirmed or skipped this row, and then land
    // this write and overwrite that decision with a fresh suggestion. The freeze trigger does
    // not cover it either -- that only engages once submission_id is set. Re-checking the status
    // in the WHERE clause closes the window instead of narrowing it.
    const suggestion = {
      detected_name: detectedName ?? null,
      detected_sis_id: detectedSisId ?? null,
      matched_profile_id: match.profile_id,
      match_confidence: match.confidence,
      match_status: match.profile_id ? "suggested" : "unmatched"
    };
    let matchErr: { message: string } | null = null;
    if (claim.checked) {
      // The same update, claim-checked (exam_worker_set_match_suggestion).
      const { data: written, error } = await admin.rpc("exam_worker_set_match_suggestion", {
        p_msg_id: claim.msgId,
        p_read_ct: claim.readCt,
        p_scanned_id: scannedId,
        p_detected_name: suggestion.detected_name ?? undefined,
        p_detected_sis_id: suggestion.detected_sis_id ?? undefined,
        p_matched_profile_id: suggestion.matched_profile_id ?? undefined,
        p_match_confidence: suggestion.match_confidence,
        p_match_status: suggestion.match_status
      });
      if (written === "not_owner") throw new NotOwnerError(`batch ${batch.id}: match message taken over`);
      matchErr = error;
    } else {
      ({ error: matchErr } = await admin
        .from("exam_scanned_submissions")
        .update(suggestion)
        .eq("id", scannedId)
        .in("match_status", ["suggested", "unmatched"]));
    }
    // Throw on write failure so the message requeues instead of being archived with the
    // match result lost.
    if (matchErr) throw new Error(`persist match for scanned submission ${scannedId} failed: ${matchErr.message}`);
  }

  // Conditional transition. A large match job can outlast the 120s visibility window, so a
  // duplicate worker may still be running this after staff have finalized the batch -- an
  // unconditional write would then stamp 'review' over 'completed' or 'error', hiding the
  // terminal result. Only advance from the states that precede review; 'error' is not one of them,
  // since staff recover an errored batch through enqueue_exam_process_batch, which resets it to 'ocr'.
  await setMatchStatus(admin, claim, batch.id, "review");
  return undefined;
}

// ---------------------------------------------------------------------------
// finalize: create the submission, copy raw pages, assemble the exam_v1 artifact
// ---------------------------------------------------------------------------
// exam_scanned_submissions.finalized_at is the single source of truth for "fully
// finalized": set at the very end of finalize, after the submission row, page files, and
// exam artifact are all written. The exam_v1 format tag still marks the artifact's data
// and backs the partial unique index.
const EXAM_ARTIFACT_FORMAT = "exam_v1";

// Complete the batch once no confirmed scanned submission is still unfinalized. Re-checked
// on every finalize (including retries of already-done work) so a crash in the last step
// can't leave the batch stuck in "finalizing".
async function maybeCompleteBatch(admin: Admin, batchId: number): Promise<void> {
  // A failed count is NOT zero, and the two failure modes here are opposite and both bad: a
  // failed confirmed-count reads as "nothing confirmed" and returns early, leaving a fully
  // finalized batch stuck in 'finalizing' forever; a failed pending-count reads as "nothing
  // outstanding" and marks the batch completed while confirmed submissions still have no
  // artifact. Throw so the finalize message retries instead.
  const { count: confirmedCount, error: confirmedErr } = await admin
    .from("exam_scanned_submissions")
    .select("id", { count: "exact", head: true })
    .eq("batch_id", batchId)
    .eq("match_status", "confirmed");
  if (confirmedErr) throw new Error(`count confirmed for batch ${batchId} failed: ${confirmedErr.message}`);
  if ((confirmedCount ?? 0) === 0) return;
  const { count: pending, error: pendingErr } = await admin
    .from("exam_scanned_submissions")
    .select("id", { count: "exact", head: true })
    .eq("batch_id", batchId)
    .eq("match_status", "confirmed")
    .is("finalized_at", null);
  if (pendingErr) throw new Error(`count pending for batch ${batchId} failed: ${pendingErr.message}`);
  if ((pending ?? 0) === 0) {
    const { error: completeErr } = await admin
      .from("exam_scan_batches")
      .update({ status: "completed" })
      .eq("id", batchId);
    if (completeErr) throw new Error(`complete batch ${batchId} failed: ${completeErr.message}`);
  }
}

async function finalize(admin: Admin, classId: number, batchId: number, args: FinalizeArgs): Promise<void> {
  const provider = getExamVisionProvider();
  const { data: scanned, error } = await admin
    .from("exam_scanned_submissions")
    .select("id, class_id, exam_id, batch_id, matched_profile_id, match_status, submission_id, finalized_at")
    .eq("id", args.scanned_submission_id)
    .single();
  if (error || !scanned) throw new Error(`scanned submission ${args.scanned_submission_id} not found`);

  // Already finalized -> idempotent no-op, regardless of the current match_status (a
  // confirmation may have been changed after this message was enqueued). Still re-check
  // batch completion so a crash in that last step can't strand the batch.
  if (scanned.finalized_at) {
    await maybeCompleteBatch(admin, scanned.batch_id);
    return;
  }

  // Not (or no longer) a confirmed match -> idempotent skip, not an error. enqueue_exam_finalize
  // only queues confirmed submissions, so reaching here means the decision changed after the
  // message was enqueued; throwing would needlessly DLQ the message and error the batch.
  if (scanned.match_status !== "confirmed" || !scanned.matched_profile_id) {
    return;
  }
  const profileId = scanned.matched_profile_id as string;

  // Scan ownership is judged against the batch this message was enqueued for, whose class the
  // enqueue RPC checked the caller against. The scanned row's own batch_id is staff-writable and
  // not tied to its class, so a scope read from it could name another course's batch (#1078).
  // The row, the batch and the copy destination (this class) must all be the same course.
  if (scanned.batch_id !== batchId || scanned.class_id !== classId) {
    throw new ScanPathRejectedError(
      `scanned submission ${scanned.id} is no longer in batch ${batchId} of class ${classId}; refusing to read its scans`
    );
  }
  const scanScope = await loadScanScope(admin, batchId);
  if (scanScope.classId !== classId) {
    throw new ScanPathRejectedError(`batch ${batchId} is not in class ${classId}; refusing to read its scans`);
  }
  // The row's exam_id is staff-writable too, and exam_create_submission takes the assignment from
  // it: a row moved to another exam would file this batch's scans under that exam's assignment.
  if (scanned.exam_id !== scanScope.examId) {
    throw new ScanPathRejectedError(
      `scanned submission ${scanned.id} names exam ${scanned.exam_id}, but batch ${batchId} is exam ${scanScope.examId}; refusing to read its scans`
    );
  }

  // Load and check the pages before creating the submission, so a rejected page leaves no
  // submission or grading review behind (#1078). Every read below uses this validated array;
  // nothing re-queries image_path.
  const { data: pages, error: pagesErr } = await admin
    .from("exam_scan_pages")
    .select("id, page_index, image_path, width, height, ocr_data")
    .eq("scanned_submission_id", scanned.id)
    .order("page_index", { ascending: true });
  // Never coalesce this to []. A transient PostgREST failure would otherwise read as "this
  // exam has no pages": the loop below skips every question region, the exam_v1 artifact is
  // written empty, and finalized_at is stamped -- which permanently marks the submission
  // finalized, so no retry ever rebuilds it. Throwing requeues the message instead.
  if (pagesErr) throw new Error(`load scan pages for scanned submission ${scanned.id} failed: ${pagesErr.message}`);
  if (!pages || pages.length === 0) {
    throw new Error(`scanned submission ${scanned.id} has no scan pages; refusing to finalize an empty exam artifact`);
  }
  // Check every page's image path before copying or structuring from any of them (#1078).
  for (const p of pages) assertScanPathInScope(p.image_path, scanScope, `scan page ${p.id}`);
  // Line the pages up with the template as it is now, before creating anything. Staff can replace
  // the template between match and finalize, so a page that no longer lines up refuses the batch
  // before anything is created (#1292).
  const [groupPages] = requireAligned(batchId, [pages], await loadTemplates(admin, scanScope), (p) => p.ocr_data);

  // Create the submission (fires submissions_after_insert_hook -> grading review).
  // exam_create_submission is idempotent: it returns the existing submission_id if the
  // row already exists, so a retried finalize reuses the same submission. Everything below
  // (storage keys, file rows, the artifact) is written under profileId, so the RPC is told
  // which student this read found and refuses if the match changed since (#1270); the
  // retry then reads the row again.
  const { data: subId, error: rpcErr } = await admin.rpc("exam_create_submission", {
    p_scanned_submission_id: scanned.id,
    p_expected_profile_id: profileId
  });
  if (rpcErr || !subId) throw new Error(`exam_create_submission failed: ${rpcErr?.message}`);
  const submissionId = subId as number;

  // Build the submission's files + artifact, then stamp finalized_at. We only reach here
  // when finalized_at is NULL; every step below is idempotent so a resumed finalize (after
  // a crash) re-runs them safely. pageBytes fetches each page image at most once.
  {
    const pageBytes = new Map<string, Promise<Uint8Array>>();

    // Idempotent rebuild WITHOUT deleting existing rows: a blanket delete of the
    // submission's files would fail once a grader has commented on a page (the
    // submission_file_comments / submission_artifacts FKs are NO ACTION) and could wipe
    // unrelated rows. Instead refresh the page bytes in storage (upsert) and insert only
    // the file rows that don't already exist (keyed by the deterministic page name).
    const { data: existingFiles, error: existingFilesErr } = await admin
      .from("submission_files")
      .select("name")
      .eq("submission_id", submissionId);
    // An error read as "no files exist yet", so a resumed finalize would re-insert rows that are
    // already there. That surfaces as a unique violation rather than corruption, but failing at
    // the actual cause is clearer than failing a step later.
    if (existingFilesErr) {
      throw new Error(`load existing submission files for ${submissionId} failed: ${existingFilesErr.message}`);
    }
    const existingNames = new Set((existingFiles ?? []).map((f) => f.name));

    const pageRefs: { page_number: number; storage_key: string; width: number; height: number }[] = [];
    for (let i = 0; i < groupPages.length; i++) {
      const p = groupPages[i];
      const name = `exam-page-${i + 1}.png`;
      const bytes = await downloadImageCached(admin, pageBytes, "exam-scans", p.image_path);
      const storageKey = `classes/${classId}/profiles/${profileId}/submissions/${submissionId}/files/${name}`;
      const up = await admin.storage.from("submission-files").upload(storageKey, bytes, {
        contentType: "image/png",
        upsert: true
      });
      if (up.error) throw new Error(`upload ${storageKey} failed: ${up.error.message}`);
      if (!existingNames.has(name)) {
        const { error: fileErr } = await admin.from("submission_files").insert({
          submission_id: submissionId,
          name,
          class_id: classId,
          profile_id: profileId,
          is_binary: true,
          mime_type: "image/png",
          file_size: bytes.length,
          storage_key: storageKey,
          contents: null
        });
        if (fileErr) throw new Error(`insert submission file ${name} failed: ${fileErr.message}`);
      }
      pageRefs.push({ page_number: i + 1, storage_key: storageKey, width: p.width ?? 0, height: p.height ?? 0 });
    }

    // answer questions: for each answer region, OCR text from the right page's words ∩ region
    const { data: regions, error: regionsErr } = await admin
      .from("exam_question_regions")
      .select(FINALIZE_ANSWER_REGION_SELECT)
      .eq("exam_id", scanned.exam_id)
      .eq("kind", "answer")
      .not("exam_question_id", "is", null);
    // Same trap as the scan-page load: a discarded error looked like "this exam defines no
    // answer regions", so the artifact below was written with an empty questions[] and then
    // stamped finalized_at -- permanent, and never rebuilt on retry.
    if (regionsErr) {
      throw new Error(`load answer regions for exam ${scanned.exam_id} failed: ${regionsErr.message}`);
    }

    const questions: unknown[] = [];
    for (const r of regions ?? []) {
      // Answer-region page_number is a TEMPLATE page index; map it directly onto this
      // student's scan pages (already ordered + filtered to this submission). Do NOT clamp to
      // pages_per_exam — that silently pulled OCR from the wrong page for a region sitting on a
      // page beyond pages_per_exam. A region past this submission's scanned page count is skipped.
      const examPageNo = Math.max(1, r.page_number);
      const page = groupPages[examPageNo - 1];
      if (!page) continue;
      // Read the region as drawn, against this scan's words moved into template space. `rect` is
      // where the region sits on the scan, for the model and the grader's crop.
      const drawn: NormRect = { x: r.x, y: r.y, width: r.width, height: r.height };
      const ocrText = wordsInRegion(wordsToTemplate(ocrWords(page.ocr_data), page.reg), drawn);
      const rect = mapRectToScan(drawn, page.reg);
      let structuredValue: unknown = ocrText;
      const question = r.exam_questions as unknown as { answer_type: string | null; label: string | null } | null;
      const answerType = question?.answer_type ?? null;
      // The instructor's name for the question (#1072). Carried into the artifact because the
      // grader view has nothing else to show: it had only exam_question_id, which is a database
      // id, so headings read "Question 38" for a question the instructor called Q1.
      const label = question?.label?.trim() || null;
      if (answerType && answerType !== "free_text" && ocrText) {
        try {
          const bytes = await downloadImageCached(admin, pageBytes, "exam-scans", page.image_path);
          const img: PageImage = { name: page.image_path, bytes, width: page.width ?? 0, height: page.height ?? 0 };
          const structured = await provider.structureAnswer(answerType, img, rect, ocrText);
          structuredValue = structured.value;
        } catch (structureErr) {
          // A bare catch treated a rate limit, a 5xx, a timeout or a reset connection as "this
          // answer cannot be structured": the raw OCR string was substituted, the artifact
          // written, and finalized_at stamped -- permanently degrading a gradeable answer that
          // the worker's own backoff would have recovered (#1077). Retryable provider failures
          // propagate to the dispatcher (rate limits to its rate-limit path, the rest to its
          // transient-error backoff); the fallback is reserved for genuinely unstructurable
          // content (e.g. illegible handwriting).
          if (structureErr instanceof ProviderRateLimitError || structureErr instanceof ProviderTransientError) {
            throw structureErr;
          }
          // fall back to raw OCR text on structuring failure
        }
      }
      questions.push({
        exam_question_id: r.exam_question_id,
        label,
        page_number: examPageNo,
        region: rect,
        ocr_text: ocrText,
        structured_value: structuredValue
      });
    }

    // The exam artifact (written before the finalized_at stamp). The partial unique index
    // (submission_artifacts_one_exam_v1_per_submission) guarantees at most one; a concurrent
    // finalize that already inserted it trips that unique violation, which we treat as
    // "already done" rather than failing the message.
    const { error: artErr } = await admin.from("submission_artifacts").insert({
      submission_id: submissionId,
      class_id: classId,
      profile_id: profileId,
      name: "Exam",
      data: { format: EXAM_ARTIFACT_FORMAT, pages: pageRefs, questions } as unknown as Json
    });
    if (artErr && !/duplicate key|unique/i.test(artErr.message)) {
      throw new Error(`artifact insert failed: ${artErr.message}`);
    }

    // Stamp the completion marker LAST — only now is this scanned submission fully finalized.
    // Throw on failure so the message requeues (otherwise finalize "succeeds" but the batch
    // never completes and the work is silently re-done on the next enqueue).
    const { error: stampErr } = await admin
      .from("exam_scanned_submissions")
      .update({ finalized_at: new Date().toISOString() })
      .eq("id", scanned.id);
    if (stampErr) throw new Error(`stamp finalized_at for ${scanned.id} failed: ${stampErr.message}`);
  }

  await maybeCompleteBatch(admin, scanned.batch_id);
}

// ---------------------------------------------------------------------------
// Dispatch one message
// ---------------------------------------------------------------------------

/**
 * Auto-extract, moved off the HTTP request (#1445). The old synchronous endpoint ran Gemini inside
 * the request and Kong cut it off at 60s, so the instructor saw a bare 504 instead of the
 * function's own message. The work now lands here, where the dispatcher's retry budget and the
 * dead-letter path already exist, and the result is stored so a closed tab does not lose it.
 */
async function extractTemplate(admin: Admin, args: ExtractTemplateArgs): Promise<void> {
  const jobId = args.job_id;

  // Claim the job atomically. A single extract_template message can outlast the queue's 120s
  // visibility window -- one Gemini call alone may take GEMINI_TIMEOUT_MS, and a read of 5
  // messages is handled one after another -- so the same job WILL be delivered twice under load.
  // Without this the second delivery would start another paid Gemini run over a job already in
  // flight. `eq("status", "queued")` is the whole guard: only one update can move the row out of
  // 'queued', and the loser gets no row back.
  const { data: claimed, error: claimErr } = await admin
    .from(EXTRACTION_JOBS)
    .update({ status: "running", started_at: new Date().toISOString() })
    .eq("id", jobId)
    .eq("status", "queued")
    .select("id, exam_id, class_id, template_page_ids")
    .maybeSingle();
  if (claimErr) throw new Error(`claim extraction job ${jobId} failed: ${claimErr.message}`);
  if (!claimed) {
    // Already running, already finished, or gone. Nothing to do, and nothing to retry: archiving
    // this delivery is correct in every one of those cases.
    log(`extract_template job=${jobId} already claimed or finished; skipping`);
    return;
  }

  // Every write from here on is fenced on the job still being 'running'. A reclaim can decide this
  // worker is dead while it is in fact still inside a Gemini call, and once the row is 'failed' the
  // partial unique index stops covering it, so a second job for this exam may already exist. This
  // worker lost; its writes must not land. Without the fence a late success here would flip a
  // reclaimed row back to 'succeeded' and the exam would hold two live jobs at once.
  const finish = async (fields: Record<string, unknown>) => {
    const { error } = await admin
      .from(EXTRACTION_JOBS)
      .update({ ...fields, finished_at: new Date().toISOString() })
      .eq("id", jobId)
      .eq("status", "running");
    if (error) throw new Error(`update extraction job ${jobId} failed: ${error.message}`);
  };

  // Put the job back where a retry can claim it. Used only for transient failures, where the
  // dispatcher is about to requeue; without it the requeued message would find 'running' and the
  // claim above would make it a no-op, so the retry budget would silently buy nothing.
  const release = async () => {
    // Nothing useful to throw at: the caller is already on its way out with the real error, and a
    // retry would find 'running' and skip the job either way. Say so loudly, and let the stale
    // reclaim pick the row up. releaseExtractionJob says why started_at survives a release.
    const err = await releaseExtractionJob(admin, jobId);
    if (err) log(`extract_template job=${jobId} could not be released: ${err.message}`);
  };

  const failTerminal = async (errorMessage: string) => {
    try {
      await finish({ status: "failed", error: errorMessage });
    } catch (err) {
      // The terminal write is the only thing left to do, so a claim held past it helps nobody.
      // Hand the job back and let the redelivery write the same message.
      await release();
      throw err;
    }
  };

  const { data: pages, error: pagesErr } = await admin
    .from("exam_template_pages")
    .select("id, page_number, image_path, width, height")
    .eq("exam_id", claimed.exam_id)
    .order("page_number", { ascending: true })
    .order("id", { ascending: true });
  if (pagesErr) {
    await release();
    throw new Error(`load template pages for exam ${claimed.exam_id} failed: ${pagesErr.message}`);
  }
  if (!pages || pages.length === 0) {
    // enqueue_exam_template_extraction refuses this, so it means the pages were deleted after the
    // job was queued. Terminal: a retry would read the same empty list.
    await failTerminal("This exam has no template pages. Upload a template, then try again.");
    return;
  }
  if (
    !sameTemplatePageIds(
      claimed.template_page_ids,
      pages.map((p) => p.id)
    )
  ) {
    // Either the job was queued before template-version tracking deployed (null/empty page ids)
    // or the template was replaced before this job started reading it (#1474); fail before Gemini.
    const mismatchMsg = templateMismatchError(claimed.template_page_ids);
    await failTerminal(mismatchMsg);
    log(`extract_template job=${jobId} aborted before download: ${mismatchMsg}`);
    return;
  }

  const { error: totalErr } = await admin
    .from(EXTRACTION_JOBS)
    .update({ groups_total: templateExtractGroupCount(pages.length), groups_done: 0 })
    .eq("id", jobId)
    .eq("status", "running");
  if (totalErr) log(`extract_template job=${jobId} could not record groups_total: ${totalErr.message}`);

  // Everything between the claim and the extractor runs under one release boundary. A throw in
  // here left the row 'running' with nothing to redeliver: the requeued message re-claims on
  // `status = 'queued'` and skips it, so the job sat until the 10 minute reclaim instead of
  // failing now. Two paths reach it and neither is hypothetical. `arrayBuffer()` can reject on a
  // page that downloaded, and `getExamVisionProvider()` throws when EXAM_VISION_PROVIDER or
  // GOOGLE_API_KEY is unset, which is a misconfigured deploy rather than a bad exam and so fails
  // every job until someone fixes the environment.
  const images: PageImage[] = [];
  let provider: ExamVisionProvider;
  let templateStillMatches = false;
  try {
    for (const p of pages) {
      const { data, error: dlErr } = await admin.storage.from("exam-templates").download(p.image_path);
      // Fail loudly, as the HTTP function did: skipping a page silently would feed the extractor a
      // partial template and drop that page's questions and regions.
      if (dlErr || !data) {
        throw new Error(`download template page ${p.image_path} failed: ${dlErr?.message ?? "no data"}`);
      }
      images.push({
        name: p.image_path,
        bytes: new Uint8Array(await data.arrayBuffer()),
        width: p.width ?? 0,
        height: p.height ?? 0
      });
    }
    // uploadTemplatePages deletes exam_template_pages before overwriting storage paths, so if the
    // page ids still match after every download, none of the bytes above came from a replacement.
    templateStillMatches = await currentTemplateMatchesJob(admin, claimed.exam_id, claimed.template_page_ids);
    provider = getExamVisionProvider();
  } catch (err) {
    await release();
    throw err;
  }

  if (!templateStillMatches) {
    const mismatchMsg = templateMismatchError(claimed.template_page_ids);
    await failTerminal(mismatchMsg);
    log(`extract_template job=${jobId} aborted after download: ${mismatchMsg}`);
    return;
  }

  let tree: Awaited<ReturnType<ExamVisionProvider["extractTemplate"]>>;
  try {
    tree = await provider.extractTemplate(images, async (progress) => {
      await admin
        .from(EXTRACTION_JOBS)
        .update({ groups_done: progress.groupsDone, groups_total: progress.groupsTotal })
        .eq("id", jobId)
        .eq("status", "running")
        // Groups settle under Promise.allSettled, so two reports can be in flight at once. The
        // counter they carry only goes up, but the writes can land in either order, and without
        // this a slower "1 of 3" arriving after "2 of 3" would walk the instructor's progress
        // backwards. Only a write that raises the count lands.
        .lt("groups_done", progress.groupsDone);
    });
  } catch (err) {
    if (err instanceof TemplateExtractError) {
      // extractTemplate wraps whatever failed a group, so the provider's own error is the cause
      // rather than the throw. A rate limit or a transient provider failure is worth the
      // dispatcher's budget; anything else (Gemini answered, but not with a question tree) fails
      // the same way on every retry and each retry is paid for.
      const cause = (err as { cause?: unknown }).cause;
      if (cause instanceof ProviderRateLimitError || cause instanceof ProviderTransientError) {
        await release();
        throw cause;
      }
      await failTerminal(err.message);
      log(`extract_template job=${jobId} failed: ${err.message}`);
      return;
    }
    await release();
    throw err;
  }

  // Re-check before publishing the result: if the instructor replaced the template while Gemini
  // was running, fail instead of storing a 'succeeded' result for the old pages (#1474). Retry
  // transient verification reads locally so a brief DB blip does not discard the completed Gemini
  // proposal and re-pay for extraction.
  let stillMatchesAfterExtract = false;
  try {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        stillMatchesAfterExtract = await currentTemplateMatchesJob(admin, claimed.exam_id, claimed.template_page_ids);
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    if (lastErr !== undefined) throw lastErr;
  } catch (err) {
    await release();
    throw err;
  }
  if (!stillMatchesAfterExtract) {
    const mismatchMsg = templateMismatchError(claimed.template_page_ids);
    await failTerminal(mismatchMsg);
    log(`extract_template job=${jobId} aborted after extraction: ${mismatchMsg}`);
    return;
  }

  try {
    await finish({ status: "succeeded", result: tree as unknown as Json, error: null });
    log(`extract_template job=${jobId} succeeded (${pages.length} page(s))`);
  } catch (err) {
    await release();
    throw err;
  }
}

async function processMessage(admin: Admin, msg: QueueMessage, scope: Sentry.Scope, claim: Claim): Promise<void> {
  const env = msg.message;
  scope.setTag("exam_method", env.method);
  scope.setTag("batch_id", String(env.batch_id));
  // #1293: every captureException below is a give-up. This says whether the budget ran out on the
  // first failure or the sixth, which is the difference between a hard failure and a provider
  // having a bad few minutes -- the context the per-retry events used to carry before they stopped
  // being sent.
  scope.setTag("attempt", String((env.retry_count ?? 0) + 1));

  // poison-pill protection
  if (msg.read_ct >= PGMQ_MAX_READ_CT) {
    const err = new Error(`read_ct=${msg.read_ct} exceeded max — DLQ`);
    Sentry.captureException(err, scope);
    await giveUp(admin, claim, env, err);
    return;
  }

  try {
    // env.args is narrowed by env.method (discriminated ExamAsyncEnvelope) — no casts needed.
    if (env.method === "process_page") {
      await processPage(admin, env.batch_id, env.args);
    } else if (env.method === "match") {
      if ((await doMatch(admin, env, env.args, claim)) === "replaced") return;
    } else if (env.method === "finalize") {
      await finalize(admin, env.class_id, env.batch_id, env.args);
    } else if (env.method === "extract_template") {
      await extractTemplate(admin, env.args);
    } else {
      throw new Error(`unknown method ${(env as { method: string }).method}`);
    }
    // Unchecked (finalize, other methods, legacy mode): archived here, inside the try, exactly as
    // before #1158. A checked claim is acked after the catch below.
    if (!claim.checked) await archive(admin, msg.msg_id);
  } catch (error) {
    if (error instanceof NotOwnerError) {
      // Another reader holds this message now (#1158); it disposes of it. Writes this reader made
      // before finding out were all made while it still held the message.
      log(`${error.message} (msg ${msg.msg_id}); stopping, leaving the message to its holder`);
      return;
    }
    if (error instanceof ScanPathRejectedError) {
      // A rejected scan path rejects again on every retry, so surface it on the batch now
      // instead of after five retries.
      Sentry.captureException(error, scope);
      await giveUp(admin, claim, env, error);
      return;
    }
    if (error instanceof ProviderRateLimitError) {
      // Rate limits are transient, but bound the retries (see MAX_RATE_LIMIT_RETRIES) so a
      // permanently-exhausted quota can't requeue forever.
      if ((env.retry_count ?? 0) >= MAX_RATE_LIMIT_RETRIES) {
        Sentry.captureException(error, scope);
        await giveUp(admin, claim, env, error);
        return;
      }
      // requeue this message with the provider's backoff; archive the current copy.
      // This path never captured, so #1293 changes nothing here beyond making the retry visible
      // in the logs the same way the transient path below now is. Logged separately from that
      // one because a run full of rate limits means the quota is too small, while a run full of
      // transient errors means the provider is unwell, and those want different responses.
      log(
        `rate-limit retry ${(env.retry_count ?? 0) + 1} for ${env.method} ` +
          `(batch ${env.batch_id}) in ${error.retryAfterSeconds}s`
      );
      await retry(admin, claim, env, error.retryAfterSeconds);
      return;
    }
    const retryCount = env.retry_count ?? 0;
    if (retryCount >= 5) {
      Sentry.captureException(error, scope);
      await giveUp(admin, claim, env, error);
      return;
    }
    // transient: requeue with exponential backoff
    //
    // #1293: deliberately no captureException. Reaching here is the backoff working, not a
    // failure -- the message is requeued and the next attempt usually succeeds. #1132 made
    // transient provider failures propagate here instead of being swallowed, so capturing meant a
    // 200-student finalize (about 1800 provider calls) could raise hundreds of Sentry events for
    // a condition handled correctly and silently, burying the give-up paths above that actually
    // need triage.
    //
    // The retry stays observable without them: this line makes the rate queryable in the function
    // logs, and the `attempt` tag set at the top of this function tells any event that IS captured
    // how many tries the message had already used.
    const delay = Math.min(300, 10 * Math.pow(2, retryCount));
    log(
      `retry ${retryCount + 1} for ${env.method} (batch ${env.batch_id}) in ${delay}s: ` +
        `${error instanceof Error ? error.message : String(error)}`
    );
    await retry(admin, claim, env, delay);
    return;
  }
  // Only a handler that succeeded gets here: every branch of the catch above returns or throws.
  if (claim.checked) await ack(admin, claim);
}

async function runBatch(): Promise<number> {
  const scope = new Sentry.Scope();
  scope.setTag("function", "exam-async-worker");
  const startedAt = Date.now();
  log("run start");
  const admin = createClient<Database>(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  let processed = 0;
  // Counted separately because `processed` is incremented outside the try below, so it is really
  // an attempt count. Reporting the two as one number would have the completion line claim work
  // that threw and was left queued for redelivery, which is the opposite of what this ticket is
  // for. Raised by CodeRabbit in review; the counter placement itself predates this change, so
  // this reports around it rather than moving it.
  let failed = 0;
  // One message per read (#1158). A read starts its message's READ_VISIBILITY_SECONDS window, and
  // messages are handled one after another, so reading 5 at once started the clock on 4 that were
  // still waiting their turn: behind slow provider calls those came back while still queued and a
  // second invocation ran them too, and an invocation that stopped stranded all 5 for the window.
  while (processed < MAX_MESSAGES_PER_INVOCATION) {
    const { data, error } = await admin.schema("pgmq_public").rpc("read", {
      queue_name: QUEUE,
      sleep_seconds: READ_VISIBILITY_SECONDS,
      n: 1
    });
    if (error) {
      // Logged as well as captured. A failed read leaves `processed` where it was, so without this
      // line the run is indistinguishable from an idle one, which is the misreading that cost an
      // evening on #814.
      console.error(`[exam-async-worker] queue read failed after ${processed} message(s): ${error.message}`);
      Sentry.captureException(error, scope);
      break;
    }
    const msg = ((data ?? []) as QueueMessage[])[0];
    // What the read returned, not the queue's depth (#1157): an idle worker prints this straight
    // after "run start", and a backed-up one prints a "handling" line per message first.
    if (!msg) {
      log("read 0 message(s)");
      break;
    }
    // processMessage handles its own errors, but it can throw on the way out: a requeue that
    // cannot be queued throws (deliberately, so the original is not archived without a
    // replacement). Catch it so the drain carries on. Nothing is lost: the message comes back.
    let lease: Lease | undefined;
    try {
      // Printed before the handler runs, so a message that kills the isolate still leaves its
      // own name in the log. read_ct is here because a climbing one is the shape of a poison
      // pill. Inside the try because a message with a null body throws on env.method.
      const env = msg.message;
      log(
        `handling ${env.method} msg_id=${msg.msg_id} batch=${env.batch_id} read_ct=${msg.read_ct}` +
          (env.debug_id ? ` debug_id=${env.debug_id}` : "")
      );
      if (LEASED_METHODS.has(env.method)) lease = await holdLease(admin, QUEUE, msg);
      const claim: Claim = { msgId: msg.msg_id, readCt: msg.read_ct, checked: lease?.mode === "leased" };
      try {
        await processMessage(admin, msg, scope.clone(), claim);
      } catch (error) {
        // It comes back after the read's window, as before the lease: coming back after
        // LEASE_SECONDS would spend the poison-pill budget in minutes.
        await lease?.release(READ_VISIBILITY_SECONDS);
        lease = undefined;
        throw error;
      }
    } catch (error) {
      Sentry.captureException(error, scope.clone());
      console.error(`processMessage failed for msg ${msg.msg_id}; leaving it queued for redelivery`, error);
      failed++;
    } finally {
      await lease?.release();
    }
    processed++;
  }
  log(`run done: ${processed} message(s) attempted, ${failed} failed, in ${Date.now() - startedAt}ms`);
  return processed;
}

if (Deno.env.get("SENTRY_DSN")) {
  Sentry.init({
    dsn: Deno.env.get("SENTRY_DSN")!,
    environment: Deno.env.get("ENVIRONMENT") || "development",
    integrations: [],
    tracesSampleRate: 0
  });
}

Deno.serve((req) => {
  const secret = req.headers.get("x-edge-function-secret");
  // Fail closed: never fall back to a hard-coded secret. If EDGE_FUNCTION_SECRET is unset
  // the function rejects every request rather than accepting a guessable default.
  const expected = Deno.env.get("EDGE_FUNCTION_SECRET");
  if (!expected || secret !== expected) {
    return new Response(JSON.stringify({ error: "Invalid secret" }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }
  // Printed before the work is handed to the runtime, and deliberately paired with runBatch's own
  // "run done" line. An invocation that prints this and never prints that one had its isolate
  // reclaimed mid-flight, which is otherwise invisible: the 200 has already gone out.
  //
  // No source label. The obvious one is attractive and does not work: nothing sends
  // x-invocation-source, and the cron job and all three triggers in exam_grading.sql send
  // x-supabase-webhook-source: exam-async-worker, the same value for every one of them, so it
  // cannot separate a cron tick from a trigger either. Telling the callers apart means changing
  // what they send, which is a migration, and this change's rollback is a revert.
  log("invocation accepted; work continues in waitUntil");
  EdgeRuntime.waitUntil(runBatch());
  return Promise.resolve(
    new Response(JSON.stringify({ message: "exam-async-worker started" }), {
      headers: { "Content-Type": "application/json" }
    })
  );
});
