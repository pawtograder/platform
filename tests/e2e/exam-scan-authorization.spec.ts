import { expect, test } from "@playwright/test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addDays } from "date-fns";
import { createHash, randomUUID } from "node:crypto";
import type { Database } from "@/utils/supabase/SupabaseTypes";
import {
  createAuthenticatedClient,
  createClass,
  createUserInClass,
  insertAssignment,
  setUserSisId,
  supabase,
  type TestingUser
} from "./TestingUtils";
import { backendPid, privilegedClient, waitUntilBlocked } from "./courseGeminiKeyDb";

/**
 * #1078: a grader must not be able to make the exam worker read or copy a scan from another
 * course (or another exam or batch of their own course) by pointing exam_scan_pages.image_path at
 * it. Every attempted write, upload, download and enqueue here runs as an ordinary signed-in user
 * against real RLS and storage; the service-role client only arranges course B and inspects
 * outcomes.
 *
 * What proves a read happened: the `fake` vision provider builds its OCR text from the object
 * path it was handed, after the worker downloaded it (processPage downloads before it calls the
 * provider). So course B's path showing up in course A's OCR means B's object was read. For the
 * copy step, the proof is a submission file in course A whose bytes hash to B's object.
 *
 * Everything in the first describe runs before finalize's answer-region query, so it does not
 * depend on #1075. The last describe (the full successful finalization) does.
 */

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const FUNCTIONS_URL = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "http://127.0.0.1:54321";
const EDGE_SECRET = process.env.EDGE_FUNCTION_SECRET ?? "some-secret-value";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Kick the exam worker (drains the queue) the way the cron/RPC would. */
async function runExamWorker(): Promise<void> {
  await fetch(`${FUNCTIONS_URL}/functions/v1/exam-async-worker`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-edge-function-secret": EDGE_SECRET },
    body: "{}"
  }).catch(() => {
    // best-effort; the test polls the DB for the result
  });
}

/** An exam with identity and free-text answer regions, as the instructor UI would create it. */
async function createExam(classId: number, name: string, numPages = 1): Promise<number> {
  const assignment = await insertAssignment({
    class_id: classId,
    name,
    assignment_type: "exam",
    due_date: addDays(new Date(), 7).toISOString()
  });
  const { data: examId, error } = await supabase.rpc("exam_create", {
    p_assignment_id: assignment.id,
    p_source_type: "pdf",
    p_num_pages: numPages
  });
  expect(error).toBeNull();
  const { error: structErr } = await supabase.rpc("exam_upsert_questions_and_regions", {
    p_exam_id: examId as number,
    p_questions: [
      { client_id: "p1", parent_client_id: null, level: 1, ordinal: 0, label: "Part A" },
      { client_id: "q1", parent_client_id: "p1", level: 2, ordinal: 0, label: "Q1" },
      { client_id: "c1", parent_client_id: "q1", level: 3, ordinal: 0, answer_type: "free_text", points: 5 }
    ],
    p_regions: [
      { question_client_id: "c1", kind: "answer", page_number: 1, x: 0.1, y: 0.3, width: 0.8, height: 0.2 },
      { question_client_id: null, kind: "student_id", page_number: 1, x: 0.1, y: 0.05, width: 0.5, height: 0.06 },
      { question_client_id: null, kind: "name", page_number: 1, x: 0.1, y: 0.12, width: 0.5, height: 0.06 }
    ]
  });
  expect(structErr).toBeNull();
  return examId as number;
}

type CourseA = {
  classId: number;
  examId: number;
  otherExamId: number;
  grader: SupabaseClient<Database>;
  student: TestingUser;
  studentClient: SupabaseClient<Database>;
  studentSis: number;
};
type CourseB = { classId: number; examId: number; batchId: number; objectPath: string; objectSha: string };

/** Course A: an exam, a second exam, a grader who belongs only to A, and a student. */
async function arrangeCourseA(): Promise<CourseA> {
  const course = await createClass({ name: "Scan auth A" });
  const { error: flagErr } = await supabase.rpc("merge_class_feature_as_service_role", {
    p_class_id: course.id,
    p_name: "exams",
    p_enabled: true
  });
  expect(flagErr).toBeNull();
  const examId = await createExam(course.id, "Midterm");
  const otherExamId = await createExam(course.id, "Final");
  const graderUser = await createUserInClass({ role: "grader", class_id: course.id });
  const student = await createUserInClass({ role: "student", class_id: course.id, name: "Alice Smith" });
  const studentSis = 300000 + ((course.id * 10) % 2_000_000_000) + 1;
  await setUserSisId(student.user_id, studentSis);
  return {
    classId: course.id,
    examId,
    otherExamId,
    grader: await createAuthenticatedClient(graderUser),
    student,
    studentClient: await createAuthenticatedClient(student),
    studentSis
  };
}

/** Course B: an instructor uploads a scan into B's exam-scans folder through their own session. */
async function arrangeCourseB(): Promise<CourseB> {
  const course = await createClass({ name: "Scan auth B" });
  const examId = await createExam(course.id, "B Midterm");
  const { data: batch } = await supabase
    .from("exam_scan_batches")
    .insert({ class_id: course.id, exam_id: examId, total_pages: 1, pages_per_exam: 1, status: "uploaded" })
    .select("id")
    .single();
  const instructor = await createAuthenticatedClient(
    await createUserInClass({ role: "instructor", class_id: course.id })
  );
  const objectPath = `classes/${course.id}/exams/${examId}/batches/${batch!.id}/sis-777__name-Course_B_Student__page-0.png`;
  const bytes = Buffer.concat([PNG_1x1, Buffer.from(`course-B-scan-${randomUUID()}`)]);
  const up = await instructor.storage
    .from("exam-scans")
    .upload(objectPath, bytes, { contentType: "image/png", upsert: true });
  expect(up.error).toBeNull();
  return { classId: course.id, examId, batchId: batch!.id, objectPath, objectSha: sha256(bytes) };
}

/** As the grader: create a one-page batch and its page row, uploading our own page image first. */
async function graderCreatesBatch(a: CourseA, opts: { examId?: number; imagePath?: (batchId: number) => string }) {
  const examId = opts.examId ?? a.examId;
  const { data: batch, error: batchErr } = await a.grader
    .from("exam_scan_batches")
    .insert({ class_id: a.classId, exam_id: examId, total_pages: 1, pages_per_exam: 1, status: "uploaded" })
    .select("id")
    .single();
  expect(batchErr).toBeNull();
  const ownPath = `classes/${a.classId}/exams/${examId}/batches/${batch!.id}/sis-${a.studentSis}__name-Alice_Smith__page-0.png`;
  const ownBytes = Buffer.concat([PNG_1x1, Buffer.from(`course-A-scan-${randomUUID()}`)]);
  const up = await a.grader.storage.from("exam-scans").upload(ownPath, ownBytes, { contentType: "image/png" });
  expect(up.error).toBeNull();
  const { data: page, error: pageErr } = await a.grader
    .from("exam_scan_pages")
    .insert({
      class_id: a.classId,
      exam_id: examId,
      batch_id: batch!.id,
      page_index: 0,
      image_path: opts.imagePath ? opts.imagePath(batch!.id) : ownPath,
      width: 1000,
      height: 1400
    })
    .select("id")
    .single();
  // The write itself is not where #1078 is enforced: row RLS allows it, the worker refuses it.
  expect(pageErr).toBeNull();
  return { batchId: batch!.id, pageId: page!.id, ownPath, ownSha: sha256(ownBytes) };
}

async function batch(batchId: number) {
  const { data } = await supabase.from("exam_scan_batches").select("status, error").eq("id", batchId).single();
  return data!;
}

/** Process as the grader and wait until the worker has either reached review or errored. */
/**
 * Transition a batch to 'error' via service role so a test can exercise the legitimate Retry
 * processing path after the batch already reached 'review' (enqueue_exam_process_batch refuses
 * reprocessing directly from 'review').
 */
async function markBatchErroredForRetry(batchId: number) {
  const { error } = await supabase
    .from("exam_scan_batches")
    .update({ status: "error", error: "retry test fixture" })
    .eq("id", batchId);
  expect(error).toBeNull();
}

async function graderProcesses(a: CourseA, batchId: number) {
  const { error } = await a.grader.rpc("enqueue_exam_process_batch", { p_batch_id: batchId });
  expect(error).toBeNull();
  await expect
    .poll(
      async () => {
        await runExamWorker();
        return (await batch(batchId)).status;
      },
      { timeout: 60_000, intervals: [200, 500, 1000] }
    )
    .toMatch(/^(review|error)$/);
  return batch(batchId);
}

async function expectRejectedWithoutReading(a: CourseA, b: CourseB | null, batchId: number, pageId: number) {
  const state = await batch(batchId);
  expect(state.status).toBe("error");
  expect(state.error ?? "").toMatch(/refusing to read it/);
  const { data: page } = await supabase.from("exam_scan_pages").select("ocr_text, ocr_data").eq("id", pageId).single();
  expect(page?.ocr_text ?? null).toBeNull();
  expect(page?.ocr_data ?? null).toBeNull();
  if (b) {
    const { count } = await supabase
      .from("exam_scan_pages")
      .select("id", { count: "exact", head: true })
      .eq("class_id", a.classId)
      .ilike("ocr_text", `%classes/${b.classId}/%`);
    expect(count).toBe(0);
  }
  const { data: dlq } = await supabase
    .from("exam_async_worker_dlq_messages")
    .select("error_type")
    .eq("class_id", a.classId)
    .eq("envelope->>batch_id", String(batchId));
  expect((dlq ?? []).map((d) => d.error_type)).toContain("ScanPathRejectedError");
}

/** Bytes of every course-A submission file, as stored and as the grader and student can fetch them. */
async function courseASubmissionFileHashes(a: CourseA) {
  const { data: files } = await supabase.from("submission_files").select("storage_key").eq("class_id", a.classId);
  const stored: string[] = [];
  const graderCanFetch: string[] = [];
  const studentCanFetch: string[] = [];
  for (const f of files ?? []) {
    if (!f.storage_key) continue;
    const adminDl = await supabase.storage.from("submission-files").download(f.storage_key);
    if (adminDl.data) stored.push(sha256(new Uint8Array(await adminDl.data.arrayBuffer())));
    const g = await a.grader.storage.from("submission-files").download(f.storage_key);
    if (g.data) graderCanFetch.push(sha256(new Uint8Array(await g.data.arrayBuffer())));
    const s = await a.studentClient.storage.from("submission-files").download(f.storage_key);
    if (s.data) studentCanFetch.push(sha256(new Uint8Array(await s.data.arrayBuffer())));
  }
  return { count: (files ?? []).length, stored, graderCanFetch, studentCanFetch };
}

/**
 * The ids of every row finalize can create in a course: submissions, the grading reviews
 * submissions_after_insert_hook creates with them, page files and exam artifacts. Compared before
 * and after, so a rejected finalize is shown to add no row, not merely to keep the totals.
 */
async function courseRowIds(classId: number) {
  const ids = async (table: "submissions" | "submission_reviews" | "submission_files" | "submission_artifacts") => {
    const { data, error } = await supabase.from(table).select("id").eq("class_id", classId).order("id");
    expect(error).toBeNull();
    return (data ?? []).map((r) => r.id);
  };
  return {
    submissions: await ids("submissions"),
    reviews: await ids("submission_reviews"),
    files: await ids("submission_files"),
    artifacts: await ids("submission_artifacts")
  };
}

/**
 * As `staff`, try to change a scanned exam's batch, exam or class. The database must refuse it and
 * leave the row exactly as it was: finalize checks these columns and exam_create_submission then
 * re-reads them, so a change landing in between would otherwise go unchecked.
 */
async function expectScopeChangeRefused(
  staff: SupabaseClient<Database>,
  scannedId: number,
  change: { batch_id?: number; exam_id?: number; class_id?: number }
) {
  const scope = async () => {
    const { data, error } = await supabase
      .from("exam_scanned_submissions")
      .select("class_id, exam_id, batch_id")
      .eq("id", scannedId)
      .single();
    expect(error).toBeNull();
    return data;
  };
  const before = await scope();
  const { error } = await staff.from("exam_scanned_submissions").update(change).eq("id", scannedId).select("id");
  expect(error?.message ?? "").toMatch(/cannot change after it is created/);
  expect(await scope()).toEqual(before);
}

/**
 * The database refused a write because a scanned exam would name a batch of another exam or class:
 * the batch-scope foreign key (23503), not row RLS (42501) or a fixture error.
 */
function expectBatchScopeRefused(error: { code?: string; message?: string } | null) {
  expect(error?.code).toBe("23503");
  expect(error?.message ?? "").toContain('"exam_scanned_submissions_batch_scope_fkey"');
}

const MEMBERSHIP_GUARD = /only matching can change which exam a page belongs to/;
type PageChange = {
  batch_id?: number;
  page_index?: number;
  image_path?: string;
  scanned_submission_id?: number | null;
};

async function pageState(pageId: number) {
  const { data, error } = await supabase
    .from("exam_scan_pages")
    .select("batch_id, page_index, image_path, scanned_submission_id")
    .eq("id", pageId)
    .maybeSingle();
  expect(error).toBeNull();
  return data;
}

/**
 * As `staff`, try to change a page matching has linked to an exam. The database must refuse it and
 * leave the page exactly as it was: only matching decides which exam a page belongs to.
 */
async function expectLinkedPageChangeRefused(staff: SupabaseClient<Database>, pageId: number, change: PageChange) {
  const before = await pageState(pageId);
  expect(before?.scanned_submission_id ?? null).not.toBeNull();
  const { error } = await staff.from("exam_scan_pages").update(change).eq("id", pageId).select("id");
  expect(error?.message ?? "").toMatch(MEMBERSHIP_GUARD);
  expect(await pageState(pageId)).toEqual(before);
}

/**
 * Fixture: change a linked page with the service role. Staff can no longer do this, so it builds a
 * forged state (as an operator mistake or a future code path could) that the worker itself must
 * still refuse to read.
 */
async function forgePage(pageId: number, change: PageChange) {
  const { data, error } = await supabase.from("exam_scan_pages").update(change).eq("id", pageId).select("id");
  expect(error).toBeNull();
  expect(data).toHaveLength(1);
  expect(await pageState(pageId)).toMatchObject(change);
}

test.describe("Exam scan ownership (#1078)", () => {
  let a: CourseA;
  let b: CourseB;
  test.beforeAll(async () => {
    a = await arrangeCourseA();
    b = await arrangeCourseB();
  });

  test("the course-A grader cannot download course B's scan directly", async () => {
    const { data, error } = await a.grader.storage.from("exam-scans").download(b.objectPath);
    expect(data).toBeNull();
    expect(error).not.toBeNull();
  });

  test("inserting a page that points at course B's scan is rejected before the worker reads it", async () => {
    const { batchId, pageId } = await graderCreatesBatch(a, { imagePath: () => b.objectPath });
    await graderProcesses(a, batchId);
    await expectRejectedWithoutReading(a, b, batchId, pageId);
  });

  test("updating a page to point at course B's scan is rejected before the worker reads it", async () => {
    const { batchId, pageId } = await graderCreatesBatch(a, {});
    const { error } = await a.grader.from("exam_scan_pages").update({ image_path: b.objectPath }).eq("id", pageId);
    expect(error).toBeNull();
    await graderProcesses(a, batchId);
    await expectRejectedWithoutReading(a, b, batchId, pageId);
  });

  test("a path in the same course but another exam or another batch is rejected", async () => {
    // Real objects the grader may legitimately upload: same class, but not this batch's exam/batch.
    const elsewhere = await graderCreatesBatch(a, { examId: a.otherExamId });
    const sameExamOtherBatch = await graderCreatesBatch(a, {});
    for (const foreignPath of [elsewhere.ownPath, sameExamOtherBatch.ownPath]) {
      const { batchId, pageId } = await graderCreatesBatch(a, { imagePath: () => foreignPath });
      await graderProcesses(a, batchId);
      await expectRejectedWithoutReading(a, null, batchId, pageId);
    }
  });

  test("malformed and ambiguous paths are rejected", async () => {
    for (const malformed of [
      (batchId: number) => `classes/${a.classId}/exams/${a.examId}/batches/${batchId}/../../../../../${b.objectPath}`,
      (batchId: number) => `/classes/${a.classId}/exams/${a.examId}/batches/${batchId}/page-0.png`,
      (batchId: number) => `classes/${a.classId}/exams/${a.examId}/batches/${batchId}/sub/page-0.png`,
      () => b.objectPath.replace(/\//g, "%2F")
    ]) {
      const { batchId, pageId } = await graderCreatesBatch(a, { imagePath: malformed });
      await graderProcesses(a, batchId);
      await expectRejectedWithoutReading(a, b, batchId, pageId);
    }
  });

  test("swapping in course B's scan after review is rejected by match before it reads identity", async () => {
    const { batchId, pageId } = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    // The grader can no longer swap a linked page's image; the worker must still refuse the swapped
    // state if it arises another way.
    await expectLinkedPageChangeRefused(a.grader, pageId, { image_path: b.objectPath });
    await forgePage(pageId, { image_path: b.objectPath });
    const { data: before } = await supabase
      .from("exam_scanned_submissions")
      .select("detected_name, detected_sis_id")
      .eq("batch_id", batchId)
      .single();
    // Retrying from an errored batch skips OCR (already stored) and re-runs match, which reads identity from the image.
    await markBatchErroredForRetry(batchId);
    const state = await graderProcesses(a, batchId);
    expect(state.status).toBe("error");
    expect(state.error ?? "").toMatch(/refusing to read it/);
    const { data: after } = await supabase
      .from("exam_scanned_submissions")
      .select("detected_name, detected_sis_id")
      .eq("batch_id", batchId)
      .single();
    expect(after).toEqual(before);
  });

  test("swapping in course B's scan after confirmation is rejected before finalize creates anything", async () => {
    // Every submission, grading review, file and artifact in course A, by id.
    const before = await courseRowIds(a.classId);
    const { batchId, pageId } = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    const { error: confirmErr } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .eq("matched_profile_id", a.student.private_profile_id);
    expect(confirmErr).toBeNull();
    await expectLinkedPageChangeRefused(a.grader, pageId, { image_path: b.objectPath });
    await forgePage(pageId, { image_path: b.objectPath });
    const { data: queued, error: finErr } = await a.grader.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(finErr).toBeNull();
    expect(queued).toBe(1);
    // The copy happens before finalize's answer-region query, so this does not wait on #1075: stop
    // at the first of "batch errored" or "a page file was written for this exam".
    await expect
      .poll(
        async () => {
          await runExamWorker();
          const { count } = await supabase
            .from("submission_files")
            .select("id", { count: "exact", head: true })
            .eq("class_id", a.classId);
          return (await batch(batchId)).status === "error" || (count ?? 0) > 0;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] }
      )
      .toBe(true);
    const hashes = await courseASubmissionFileHashes(a);
    expect(hashes.stored).not.toContain(b.objectSha);
    expect(hashes.graderCanFetch).not.toContain(b.objectSha);
    expect(hashes.studentCanFetch).not.toContain(b.objectSha);
    const state = await batch(batchId);
    expect(state.status).toBe("error");
    expect(state.error ?? "").toMatch(/refusing to read it/);
    const { data: row } = await supabase
      .from("exam_scanned_submissions")
      .select("submission_id, finalized_at")
      .eq("batch_id", batchId)
      .eq("matched_profile_id", a.student.private_profile_id)
      .single();
    expect(row).toEqual({ submission_id: null, finalized_at: null });
    expect(await courseRowIds(a.classId)).toEqual(before);
  });

  test("the course-A grader cannot attach scan pages to, or queue work for, course B's batch", async () => {
    // Processing only ever reads pages by their batch, and a page's batch is coupled to its class
    // by the (batch_id, class_id) foreign key, so these links must all be refused by the database.
    const { batchId, pageId } = await graderCreatesBatch(a, {});
    const { error: insertErr } = await a.grader.from("exam_scan_pages").insert({
      class_id: a.classId,
      exam_id: a.examId,
      batch_id: b.batchId,
      page_index: 0,
      image_path: b.objectPath,
      width: 1000,
      height: 1400
    });
    expect(insertErr).not.toBeNull();
    const { error: moveErr } = await a.grader.from("exam_scan_pages").update({ batch_id: b.batchId }).eq("id", pageId);
    expect(moveErr).not.toBeNull();
    const { data: reclassed } = await a.grader
      .from("exam_scan_pages")
      .update({ class_id: b.classId })
      .eq("id", pageId)
      .select("id");
    expect(reclassed ?? []).toHaveLength(0);
    const { error: processErr } = await a.grader.rpc("enqueue_exam_process_batch", { p_batch_id: b.batchId });
    expect(processErr?.message ?? "").toMatch(/Access denied/);
    const { error: finalizeErr } = await a.grader.rpc("enqueue_exam_finalize", { p_batch_id: b.batchId });
    expect(finalizeErr?.message ?? "").toMatch(/Access denied/);
    const { data: page } = await supabase
      .from("exam_scan_pages")
      .select("class_id, batch_id")
      .eq("id", pageId)
      .single();
    expect(page).toEqual({ class_id: a.classId, batch_id: batchId });
    // A scanned exam's batch, exam and class are tied to one batch row by a foreign key (next test),
    // and once the row exists the scope trigger refuses repointing it.
    const { data: scanned, error: insertScannedErr } = await supabase
      .from("exam_scanned_submissions")
      .insert({ class_id: a.classId, exam_id: a.examId, batch_id: batchId, exam_index: 99 })
      .select("id")
      .single();
    expect(insertScannedErr).toBeNull();
    await expectScopeChangeRefused(a.grader, scanned!.id, { batch_id: b.batchId });
  });

  test("a scanned exam cannot name course B's batch, and finalize refuses a row from another batch", async () => {
    // A scanned exam's batch, exam and class must be those of one batch row. Otherwise a course-A
    // grader could plant a row at a position of course B's batch: B's Process would link B's pages
    // to it and the match worker would write B's student identity into a row A's staff can read.
    const { batchId, pageId } = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    const { data: scanned } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .eq("matched_profile_id", a.student.private_profile_id)
      .select("id")
      .single();
    expect(scanned?.id).toBeTruthy();
    await expectScopeChangeRefused(a.grader, scanned!.id, { batch_id: b.batchId });

    // Inserting a row for course A's exam into course B's batch is refused by the foreign key, for
    // the grader and for the service role.
    const examIndex = 1000 + Math.floor(Math.random() * 1_000_000);
    const foreignRow = {
      class_id: a.classId,
      exam_id: a.examId,
      batch_id: b.batchId,
      exam_index: examIndex,
      matched_profile_id: a.student.private_profile_id,
      match_status: "confirmed" as const
    };
    const { data: planted, error: graderErr } = await a.grader
      .from("exam_scanned_submissions")
      .insert(foreignRow)
      .select("id");
    expectBatchScopeRefused(graderErr);
    expect(planted).toBeNull();
    const { error: serviceErr } = await supabase.from("exam_scanned_submissions").insert(foreignRow).select("id");
    expectBatchScopeRefused(serviceErr);
    const { count: plantedCount } = await supabase
      .from("exam_scanned_submissions")
      .select("id", { count: "exact", head: true })
      .eq("batch_id", b.batchId)
      .eq("class_id", a.classId);
    expect(plantedCount).toBe(0);

    // The worker's own check, for a finalize message that names a row of another batch. No row can
    // name another course's batch now, so this uses a consistent course-B row instead. The service
    // role builds it, links this batch's page to it with B's object, and queues a finalize for this
    // batch that names it.
    const { data: bRow, error: bRowErr } = await supabase
      .from("exam_scanned_submissions")
      .insert({
        class_id: b.classId,
        exam_id: b.examId,
        batch_id: b.batchId,
        exam_index: examIndex,
        matched_profile_id: a.student.private_profile_id,
        match_status: "confirmed"
      })
      .select("id")
      .single();
    expect(bRowErr).toBeNull();
    await expectLinkedPageChangeRefused(a.grader, pageId, {
      scanned_submission_id: bRow!.id,
      image_path: b.objectPath
    });
    await forgePage(pageId, { scanned_submission_id: bRow!.id, image_path: b.objectPath });
    const before = await courseRowIds(a.classId);
    // Fixture: a finalize message for this batch naming that row (enqueue_exam_finalize only queues
    // a batch's own rows, so this is the worker's defence in depth, not an RPC path).
    await sendExamMessage({
      method: "finalize",
      class_id: a.classId,
      batch_id: batchId,
      args: { scanned_submission_id: bRow!.id }
    });
    await expect
      .poll(
        async () => {
          await runExamWorker();
          const { count } = await supabase
            .from("submission_files")
            .select("id", { count: "exact", head: true })
            .eq("class_id", a.classId);
          return (await batch(batchId)).status === "error" || (count ?? 0) > 0;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] }
      )
      .toBe(true);
    const hashes = await courseASubmissionFileHashes(a);
    expect(hashes.stored).not.toContain(b.objectSha);
    expect(hashes.graderCanFetch).not.toContain(b.objectSha);
    expect(hashes.studentCanFetch).not.toContain(b.objectSha);
    const state = await batch(batchId);
    expect(state.status).toBe("error");
    expect(state.error ?? "").toMatch(/is no longer in batch/);
    expect(await courseRowIds(a.classId)).toEqual(before);
    const { data: bRowAfter } = await supabase
      .from("exam_scanned_submissions")
      .select("submission_id, finalized_at")
      .eq("id", bRow!.id)
      .single();
    expect(bRowAfter).toEqual({ submission_id: null, finalized_at: null });
  });

  test("a scanned exam cannot be moved to, or created for, another exam of its batch's course", async () => {
    // The batch and the page path stay legitimate (exam X); only the scanned submission names exam
    // Y. exam_create_submission takes the assignment from that exam_id, so accepting the row would
    // file the student's scan under exam Y's assignment.
    const { data: exams } = await supabase
      .from("exams")
      .select("id, assignment_id")
      .in("id", [a.examId, a.otherExamId]);
    const assignmentOf = new Map((exams ?? []).map((e) => [e.id, e.assignment_id]));
    const assignments = [assignmentOf.get(a.examId)!, assignmentOf.get(a.otherExamId)!];
    // What finalize would create for this student: a submission, its page files, its exam artifact.
    const destination = async () => {
      const count = async (table: "submissions" | "submission_files" | "submission_artifacts") =>
        (
          await supabase
            .from(table)
            .select("id", { count: "exact", head: true })
            .eq("profile_id", a.student.private_profile_id)
            .eq("class_id", a.classId)
        ).count ?? 0;
      const { count: forExams } = await supabase
        .from("submissions")
        .select("id", { count: "exact", head: true })
        .eq("profile_id", a.student.private_profile_id)
        .in("assignment_id", assignments);
      return {
        submissions: await count("submissions"),
        examSubmissions: forExams ?? 0,
        files: await count("submission_files"),
        artifacts: await count("submission_artifacts")
      };
    };
    const before = await destination();

    const { batchId } = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    // As the course-A grader: the processed exam cannot be moved to exam Y.
    const { data: processed, error: processedErr } = await supabase
      .from("exam_scanned_submissions")
      .select("id")
      .eq("batch_id", batchId)
      .single();
    expect(processedErr).toBeNull();
    await expectScopeChangeRefused(a.grader, processed!.id, { exam_id: a.otherExamId });

    // Nor can a row for exam Y be created in this exam X batch, by the grader or the service role,
    // and the batch itself cannot be moved to exam Y while it has a scanned exam. finalize's own
    // exam check stays as defence in depth, but no role can now build the state it refuses.
    const mismatched = {
      class_id: a.classId,
      exam_id: a.otherExamId,
      batch_id: batchId,
      exam_index: 99,
      matched_profile_id: a.student.private_profile_id,
      match_status: "confirmed" as const
    };
    const { data: inserted, error: graderErr } = await a.grader
      .from("exam_scanned_submissions")
      .insert(mismatched)
      .select("id");
    expectBatchScopeRefused(graderErr);
    expect(inserted).toBeNull();
    const { error: serviceErr } = await supabase.from("exam_scanned_submissions").insert(mismatched).select("id");
    expectBatchScopeRefused(serviceErr);
    const { data: moved, error: moveErr } = await a.grader
      .from("exam_scan_batches")
      .update({ exam_id: a.otherExamId })
      .eq("id", batchId)
      .select("id");
    expectBatchScopeRefused(moveErr);
    expect(moved).toBeNull();
    const { data: batchRow } = await supabase.from("exam_scan_batches").select("exam_id").eq("id", batchId).single();
    expect(batchRow?.exam_id).toBe(a.examId);
    const { data: rows } = await supabase.from("exam_scanned_submissions").select("exam_id").eq("batch_id", batchId);
    expect((rows ?? []).map((r) => r.exam_id)).toEqual([a.examId]);
    expect(await destination()).toEqual(before);
  });

  test("a legitimate upload is processed and matched", async () => {
    const { batchId, pageId } = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    const { data: page } = await supabase.from("exam_scan_pages").select("ocr_text").eq("id", pageId).single();
    expect(page?.ocr_text ?? "").toContain(`classes/${a.classId}/`);
    const { data: scanned } = await supabase
      .from("exam_scanned_submissions")
      .select("matched_profile_id, match_status")
      .eq("batch_id", batchId)
      .single();
    expect(scanned?.matched_profile_id).toBe(a.student.private_profile_id);
    expect(scanned?.match_status).toBe("suggested");
  });
});

// Requires #1075 (finalize's answer-region embed). Until that lands this fails at "completed",
// exactly as tests/e2e/exam-grading.spec.ts does.
test.describe("Exam scan ownership: legitimate finalization (#1078, needs #1075)", () => {
  test("a legitimate scan is finalized and its copy is readable by the grader and the student", async () => {
    test.setTimeout(120_000);
    const a = await arrangeCourseA();
    const { batchId, ownSha } = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .eq("matched_profile_id", a.student.private_profile_id);
    const { error } = await a.grader.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(error).toBeNull();
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return (await batch(batchId)).status;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] }
      )
      .toBe("completed");
    const hashes = await courseASubmissionFileHashes(a);
    expect(hashes.count).toBe(1);
    expect(hashes.stored).toEqual([ownSha]);
    expect(hashes.graderCanFetch).toEqual([ownSha]);
    expect(hashes.studentCanFetch).toEqual([ownSha]);
  });

  test("a finalize that stopped after creating the submission is resumed with that same submission", async () => {
    test.setTimeout(120_000);
    const a = await arrangeCourseA();
    const { batchId, ownSha } = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    const { data: confirmed, error: confirmErr } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .eq("matched_profile_id", a.student.private_profile_id)
      .select("id")
      .single();
    expect(confirmErr).toBeNull();
    // Fixture: the state an earlier finalize attempt leaves when it stops right after
    // exam_create_submission (a crash, or a failure later in that attempt).
    const { data: subId, error: createErr } = await supabase.rpc("exam_create_submission", {
      p_scanned_submission_id: confirmed!.id
    });
    expect(createErr).toBeNull();
    expect(typeof subId).toBe("number");
    const countFor = async (table: "submission_files" | "submission_artifacts") =>
      (
        await supabase
          .from(table)
          .select("id", { count: "exact", head: true })
          .eq("submission_id", subId as number)
      ).count ?? 0;
    const { data: partial } = await supabase
      .from("exam_scanned_submissions")
      .select("submission_id, finalized_at")
      .eq("id", confirmed!.id)
      .single();
    expect(partial).toEqual({ submission_id: subId, finalized_at: null });
    expect(await countFor("submission_files")).toBe(0);
    expect(await countFor("submission_artifacts")).toBe(0);

    const { data: queued, error } = await a.grader.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(error).toBeNull();
    expect(queued).toBe(1);
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return (await batch(batchId)).status;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] }
      )
      .toBe("completed");
    const { data: subs } = await supabase
      .from("submissions")
      .select("id")
      .eq("class_id", a.classId)
      .eq("profile_id", a.student.private_profile_id);
    expect(subs).toEqual([{ id: subId }]);
    const { data: done } = await supabase
      .from("exam_scanned_submissions")
      .select("submission_id, finalized_at")
      .eq("id", confirmed!.id)
      .single();
    expect(done?.submission_id).toBe(subId);
    expect(done?.finalized_at).not.toBeNull();
    const hashes = await courseASubmissionFileHashes(a);
    expect(hashes.count).toBe(1);
    expect(hashes.stored).toEqual([ownSha]);
    expect(await countFor("submission_artifacts")).toBe(1);
  });

  test("a partial submission survives a rejected finalize, and is resumed once the scan is fixed", async () => {
    test.setTimeout(180_000);
    const a = await arrangeCourseA();
    const b = await arrangeCourseB();
    const { batchId, pageId, ownPath, ownSha } = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    const { data: confirmed, error: confirmErr } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .eq("matched_profile_id", a.student.private_profile_id)
      .select("id")
      .single();
    expect(confirmErr).toBeNull();
    // Fixture: what an earlier finalize attempt leaves when it stops after exam_create_submission.
    const { data: subId, error: createErr } = await supabase.rpc("exam_create_submission", {
      p_scanned_submission_id: confirmed!.id
    });
    expect(createErr).toBeNull();
    expect(typeof subId).toBe("number");
    const submissionRow = async () => {
      const { data, error } = await supabase
        .from("submissions")
        .select("*")
        .eq("id", subId as number)
        .single();
      expect(error).toBeNull();
      return data;
    };
    const scannedRow = async () => {
      const { data, error } = await supabase
        .from("exam_scanned_submissions")
        .select("submission_id, finalized_at, match_status, matched_profile_id")
        .eq("id", confirmed!.id)
        .single();
      expect(error).toBeNull();
      return data;
    };
    const partialSubmission = await submissionRow();
    const partialScanned = await scannedRow();
    expect(partialScanned).toEqual({
      submission_id: subId,
      finalized_at: null,
      match_status: "confirmed",
      matched_profile_id: a.student.private_profile_id
    });
    const beforeRejection = await courseRowIds(a.classId);
    expect(beforeRejection.submissions).toEqual([subId]);
    expect(beforeRejection.reviews.length).toBeGreaterThan(0); // created by the insert hook
    expect(beforeRejection.files).toEqual([]);
    expect(beforeRejection.artifacts).toEqual([]);

    // The grader cannot swap course B's object into the confirmed exam's page; the service role
    // builds that state, and the grader finalizes.
    await expectLinkedPageChangeRefused(a.grader, pageId, { image_path: b.objectPath });
    await forgePage(pageId, { image_path: b.objectPath });
    const { data: queued, error: finErr } = await a.grader.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(finErr).toBeNull();
    expect(queued).toBe(1);
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return (await batch(batchId)).status;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] }
      )
      .toBe("error");
    expect((await batch(batchId)).error ?? "").toMatch(/refusing to read it/);
    // Nothing added, and the partial submission and its scanned exam are exactly as they were.
    expect(await courseRowIds(a.classId)).toEqual(beforeRejection);
    expect(await submissionRow()).toEqual(partialSubmission);
    expect(await scannedRow()).toEqual(partialScanned);
    expect((await courseASubmissionFileHashes(a)).stored).not.toContain(b.objectSha);

    // Put the page's own scan back (an operator fix, since staff cannot change a linked page), and
    // finalize again as the grader.
    await forgePage(pageId, { image_path: ownPath });
    const { data: requeued, error: refinErr } = await a.grader.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(refinErr).toBeNull();
    expect(requeued).toBe(1);
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return (await batch(batchId)).status;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] }
      )
      .toBe("completed");
    const after = await courseRowIds(a.classId);
    expect(after.submissions).toEqual([subId]);
    expect(after.reviews).toEqual(beforeRejection.reviews);
    expect(after.files).toHaveLength(1);
    expect(after.artifacts).toHaveLength(1);
    const done = await scannedRow();
    expect(done?.submission_id).toBe(subId);
    expect(done?.finalized_at).not.toBeNull();
    const hashes = await courseASubmissionFileHashes(a);
    expect(hashes.stored).toEqual([ownSha]);
    expect(hashes.studentCanFetch).toEqual([ownSha]);
  });
});

/** Send one exam_processing message, shaped as enqueue_exam_* sends it, and return its pgmq id. */
async function sendExamMessage(message: Record<string, unknown>): Promise<number> {
  const { data, error } = await supabase.schema("pgmq_public").rpc("send", {
    queue_name: "exam_processing",
    message: message as never,
    sleep_seconds: 0
  });
  expect(error).toBeNull();
  const id = Array.isArray(data) ? data[0] : data;
  expect(typeof id).toBe("number");
  return id as number;
}

/**
 * Drive the worker until the sentinel page has been OCR'd. Callers send the sentinel's process_page
 * message right after the message under test, so it has the higher msg_id and becomes visible no
 * earlier. The worker claims visible messages lowest id first and handles each read in order, so
 * once the sentinel is done the message under test has been claimed too; two more kicks give an
 * invocation that claimed it separately time to finish. A job that correctly does nothing leaves
 * nothing to observe, so this ordering is the evidence that it ran.
 */
async function drainThrough(sentinelPageId: number): Promise<void> {
  await expect
    .poll(
      async () => {
        await runExamWorker();
        const { data } = await supabase.from("exam_scan_pages").select("ocr_data").eq("id", sentinelPageId).single();
        return data?.ocr_data != null;
      },
      { timeout: 60_000, intervals: [200, 500, 1000] }
    )
    .toBe(true);
  for (let i = 0; i < 2; i++) {
    await runExamWorker();
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/**
 * Send `target`, then a sentinel process_page for a fresh page of course A, and drain through it.
 *
 * The target goes out as it looks on its last retry (retry_count 5) unless told otherwise. A job that
 * fails below that is requeued as a new, delayed message the sentinel can finish ahead of, which
 * would let a no-op assertion pass before the job ran at all. On its last retry a failure is
 * dead-lettered instead, so callers can see it: see dlqRowsNaming.
 */
async function runQueuedThroughSentinel(
  a: CourseA,
  target: Record<string, unknown>,
  { retryCount = 5 }: { retryCount?: number } = {}
): Promise<void> {
  const sentinel = await graderCreatesBatch(a, {});
  const targetMsgId = await sendExamMessage({ ...target, retry_count: retryCount });
  const sentinelMsgId = await sendExamMessage({
    method: "process_page",
    class_id: a.classId,
    batch_id: sentinel.batchId,
    args: { scan_page_id: sentinel.pageId }
  });
  test.info().annotations.push({
    type: "exam-queue",
    description: JSON.stringify({ targetMsgId, sentinelMsgId, target })
  });
  await drainThrough(sentinel.pageId);
  // The sentinel finishing shows the target was claimed, not that its worker has finished with it:
  // another invocation may still be running it. Wait until the target itself is archived, which
  // the worker does only after processing it or dead-lettering it (on its last retry there is no
  // requeue).
  await waitForArchived(targetMsgId);
}

/** Waits until queue message `msgId` has been archived and is no longer in the queue. */
async function waitForArchived(msgId: number): Promise<void> {
  const pg = await privilegedClient();
  try {
    await expect
      .poll(
        async () => {
          await runExamWorker();
          const { rows } = await pg.query<{ archived: number; queued: number }>(
            `SELECT (SELECT count(*) FROM pgmq.a_exam_processing WHERE msg_id = $1)::int AS archived,
                    (SELECT count(*) FROM pgmq.q_exam_processing WHERE msg_id = $1)::int AS queued`,
            [msgId]
          );
          return rows[0];
        },
        { timeout: 60_000, intervals: [500, 1000, 2000] }
      )
      .toEqual({ archived: 1, queued: 0 });
  } finally {
    await pg.end();
  }
}

/** DLQ rows for the exact message `target` (same method, batch and args). */
async function dlqRowsNaming(target: { method: string; batch_id: number; args: Record<string, unknown> }) {
  const { data, error } = await supabase
    .from("exam_async_worker_dlq_messages")
    .select("method, error_type, error_message")
    .eq("method", target.method)
    .eq("envelope->>batch_id", String(target.batch_id))
    .contains("envelope", { args: target.args });
  expect(error).toBeNull();
  return data ?? [];
}

const SEEDED_OCR = { ocr_text: "read earlier", ocr_data: { words: [] } };

/** As the service role: record OCR for every page of a batch, as process_page would have, and check it. */
async function seedOcr(batchId: number, expectedPages: number): Promise<void> {
  const { data, error } = await supabase
    .from("exam_scan_pages")
    .update(SEEDED_OCR)
    .eq("batch_id", batchId)
    .select("id, ocr_text, ocr_data");
  expect(error).toBeNull();
  expect(data).toHaveLength(expectedPages);
  for (const p of data ?? []) expect({ ocr_text: p.ocr_text, ocr_data: p.ocr_data }).toEqual(SEEDED_OCR);
}

async function scannedRowsFor(batchId: number): Promise<number> {
  const { count } = await supabase
    .from("exam_scanned_submissions")
    .select("id", { count: "exact", head: true })
    .eq("batch_id", batchId);
  return count ?? 0;
}

// Queued work is authorized by the batch it was enqueued for. These cover a job that outlived a
// change to that batch: a page staff moved out, pages deleted after enqueue, or a batch that has
// already errored or completed.
test.describe("Exam worker: queued work that no longer matches its batch (#1078)", () => {
  let a: CourseA;
  test.beforeAll(async () => {
    a = await arrangeCourseA();
  });

  /** As the grader: move X's page into batch Y at page_index 1, pointing at Y's own object. */
  async function graderMovesPage(
    pageId: number,
    y: { batchId: number; ownPath: string },
    expectedOcr: { ocr_text: string | null; ocr_data: unknown }
  ) {
    const { data: moved, error } = await a.grader
      .from("exam_scan_pages")
      .update({ batch_id: y.batchId, page_index: 1, image_path: y.ownPath })
      .eq("id", pageId)
      .select("batch_id, page_index, image_path")
      .single();
    expect(error).toBeNull();
    expect(moved).toEqual({ batch_id: y.batchId, page_index: 1, image_path: y.ownPath });
    const { data: stored } = await supabase
      .from("exam_scan_pages")
      .select("class_id, batch_id, page_index, image_path, ocr_text, ocr_data")
      .eq("id", pageId)
      .single();
    expect(stored).toEqual({
      class_id: a.classId,
      batch_id: y.batchId,
      page_index: 1,
      image_path: y.ownPath,
      ...expectedOcr
    });
  }

  test("an OCR job for a page that has since moved to another batch does not OCR it", async () => {
    const x = await graderCreatesBatch(a, {});
    const y = await graderCreatesBatch(a, {});
    await graderMovesPage(x.pageId, y, { ocr_text: null, ocr_data: null });
    // The message enqueue_exam_process_batch sent for X before the page moved.
    const target = {
      method: "process_page",
      class_id: a.classId,
      batch_id: x.batchId,
      args: { scan_page_id: x.pageId }
    };
    await runQueuedThroughSentinel(a, target);
    // It ran and completed without failing (a failure on its last retry is dead-lettered).
    expect(await dlqRowsNaming(target)).toEqual([]);
    // The fake provider's OCR text names the object it read, so a stored result would show Y's path.
    const { data: page } = await supabase
      .from("exam_scan_pages")
      .select("ocr_text, ocr_data")
      .eq("id", x.pageId)
      .single();
    expect(page).toEqual({ ocr_text: null, ocr_data: null });
    // Obsolete work is a no-op, not a failure of the batch it was queued for.
    expect(await batch(x.batchId)).toEqual({ status: "uploaded", error: null });
    const { data: dlq } = await supabase
      .from("exam_async_worker_dlq_messages")
      .select("id")
      .eq("class_id", a.classId)
      .eq("envelope->>batch_id", String(x.batchId));
    expect(dlq).toEqual([]);
  });

  test("a duplicate OCR job for a page that was read and then moved leaves its OCR as it was", async () => {
    const x = await graderCreatesBatch(a, {});
    const y = await graderCreatesBatch(a, {});
    await seedOcr(x.batchId, 1);
    await graderMovesPage(x.pageId, y, SEEDED_OCR);
    const target = {
      method: "process_page",
      class_id: a.classId,
      batch_id: x.batchId,
      args: { scan_page_id: x.pageId }
    };
    await runQueuedThroughSentinel(a, target);
    expect(await dlqRowsNaming(target)).toEqual([]);
    const { data: page } = await supabase
      .from("exam_scan_pages")
      .select("ocr_text, ocr_data")
      .eq("id", x.pageId)
      .single();
    expect(page).toEqual(SEEDED_OCR);
  });

  test("matching refuses a batch that lost a page after it was queued, even when the rest divide into exams", async () => {
    // Two declared pages at one page per exam, so one remaining page still divides evenly.
    const { data: b, error: batchErr } = await a.grader
      .from("exam_scan_batches")
      .insert({ class_id: a.classId, exam_id: a.examId, total_pages: 2, pages_per_exam: 1, status: "uploaded" })
      .select("id")
      .single();
    expect(batchErr).toBeNull();
    const pageIds: number[] = [];
    for (const i of [0, 1]) {
      const path = `classes/${a.classId}/exams/${a.examId}/batches/${b!.id}/sis-${a.studentSis}__name-Alice_Smith__page-${i}.png`;
      const bytes = Buffer.concat([PNG_1x1, Buffer.from(`course-A-scan-${randomUUID()}`)]);
      const up = await a.grader.storage.from("exam-scans").upload(path, bytes, { contentType: "image/png" });
      expect(up.error).toBeNull();
      const { data: page, error: pageErr } = await a.grader
        .from("exam_scan_pages")
        .insert({
          class_id: a.classId,
          exam_id: a.examId,
          batch_id: b!.id,
          page_index: i,
          image_path: path,
          width: 1000,
          height: 1400
        })
        .select("id")
        .single();
      expect(pageErr).toBeNull();
      pageIds.push(page!.id);
    }
    // OCR is already done, so match's wait for the OCR fan-out is satisfied.
    await seedOcr(b!.id, 2);
    // As the grader, after enqueue_exam_process_batch accepted 2 of 2 pages: delete the second.
    const { data: deleted, error: deleteErr } = await a.grader
      .from("exam_scan_pages")
      .delete()
      .eq("id", pageIds[1])
      .select("id");
    expect(deleteErr).toBeNull();
    expect(deleted).toEqual([{ id: pageIds[1] }]);
    const { data: left } = await supabase.from("exam_scan_pages").select("id, ocr_data").eq("batch_id", b!.id);
    expect(left?.map((p) => p.id)).toEqual([pageIds[0]]);
    expect(left?.[0].ocr_data).not.toBeNull();
    const { data: declared } = await supabase
      .from("exam_scan_batches")
      .select("total_pages, pages_per_exam, status")
      .eq("id", b!.id)
      .single();
    expect(declared).toEqual({ total_pages: 2, pages_per_exam: 1, status: "uploaded" });

    // The match message as it looks on its last retry. The check is deterministic, so every attempt
    // fails it the same way; on the last one the dispatcher records the error now rather than after
    // about five minutes of backoff. This shows the check and its terminal outcome, not the retries.
    await sendExamMessage({
      method: "match",
      class_id: a.classId,
      batch_id: b!.id,
      args: { batch_id: b!.id },
      retry_count: 5
    });
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return (await batch(b!.id)).status;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] }
      )
      .toMatch(/^(error|review)$/);
    const state = await batch(b!.id);
    expect(state.status).toBe("error");
    expect(state.error ?? "").toMatch(/has 1 of 2 scan pages/);
    const { data: dlq } = await supabase
      .from("exam_async_worker_dlq_messages")
      .select("method, error_message")
      .eq("class_id", a.classId)
      .eq("envelope->>batch_id", String(b!.id));
    expect(dlq).toHaveLength(1);
    expect(dlq?.[0].method).toBe("match");
    expect(dlq?.[0].error_message ?? "").toMatch(/has 1 of 2 scan pages/);
    expect(await scannedRowsFor(b!.id)).toBe(0);
  });

  test("a scan rejection that arrives after the batch completed leaves it completed", async () => {
    const x = await graderCreatesBatch(a, {});
    expect((await graderProcesses(a, x.batchId)).status).toBe("review");
    const { data: confirmed, error: confirmErr } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", x.batchId)
      .eq("matched_profile_id", a.student.private_profile_id)
      .select("id")
      .single();
    expect(confirmErr).toBeNull();
    // Point the confirmed exam's page at another batch's object, which finalize refuses to read.
    // The grader cannot; the service role builds the state.
    const other = await graderCreatesBatch(a, {});
    await expectLinkedPageChangeRefused(a.grader, x.pageId, { image_path: other.ownPath });
    await forgePage(x.pageId, { image_path: other.ownPath });
    // Fixture: the batch as a duplicate finalize worker finds it when it rejects late. Another
    // worker already finished this exam and completed the batch, after this one read the row and
    // before finalized_at was stamped.
    const { data: set, error: setErr } = await supabase
      .from("exam_scan_batches")
      .update({ status: "completed", error: null })
      .eq("id", x.batchId)
      .select("status, error")
      .single();
    expect(setErr).toBeNull();
    expect(set).toEqual({ status: "completed", error: null });
    const before = await courseRowIds(a.classId);

    const target = {
      method: "finalize",
      class_id: a.classId,
      batch_id: x.batchId,
      args: { scanned_submission_id: confirmed!.id }
    };
    await runQueuedThroughSentinel(a, target);
    expect(await dlqRowsNaming(target)).toHaveLength(1);
    // The rejection still happened and was dead-lettered...
    const { data: dlq } = await supabase
      .from("exam_async_worker_dlq_messages")
      .select("method, error_type")
      .eq("class_id", a.classId)
      .eq("envelope->>batch_id", String(x.batchId));
    expect(dlq).toEqual([{ method: "finalize", error_type: "ScanPathRejectedError" }]);
    // ...but it does not turn the completed batch into an error.
    expect(await batch(x.batchId)).toEqual({ status: "completed", error: null });
    expect(await courseRowIds(a.classId)).toEqual(before);
  });

  for (const terminal of ["error", "completed"] as const) {
    test(`a stale match job leaves a batch in '${terminal}' as it is`, async () => {
      const x = await graderCreatesBatch(a, {});
      await seedOcr(x.batchId, 1);
      const earlier = terminal === "error" ? "an earlier failure staff still need to read" : null;
      const { data: set, error: setErr } = await supabase
        .from("exam_scan_batches")
        .update({ status: terminal, error: earlier })
        .eq("id", x.batchId)
        .select("status, error, total_pages")
        .single();
      expect(setErr).toBeNull();
      expect(set).toEqual({ status: terminal, error: earlier, total_pages: 1 });
      // Otherwise matchable: every declared page is present and OCR'd.
      const { data: pages } = await supabase.from("exam_scan_pages").select("ocr_data").eq("batch_id", x.batchId);
      expect(pages).toHaveLength(1);
      expect(pages?.[0].ocr_data).not.toBeNull();

      const target = {
        method: "match",
        class_id: a.classId,
        batch_id: x.batchId,
        args: { batch_id: x.batchId }
      };
      await runQueuedThroughSentinel(a, target);
      expect(await dlqRowsNaming(target)).toEqual([]);
      expect(await batch(x.batchId)).toEqual({ status: terminal, error: earlier });
      expect(await scannedRowsFor(x.batchId)).toBe(0);

      if (terminal === "error") {
        // Explicit reprocessing is how staff recover an errored batch, and it still works.
        const { error: reErr } = await a.grader.rpc("enqueue_exam_process_batch", { p_batch_id: x.batchId });
        expect(reErr).toBeNull();
        await expect
          .poll(
            async () => {
              await runExamWorker();
              return (await batch(x.batchId)).status;
            },
            { timeout: 60_000, intervals: [200, 500, 1000] }
          )
          .toBe("review");
        const { data: scanned } = await supabase
          .from("exam_scanned_submissions")
          .select("matched_profile_id, match_status")
          .eq("batch_id", x.batchId)
          .single();
        expect(scanned).toEqual({ matched_profile_id: a.student.private_profile_id, match_status: "suggested" });
      }
    });
  }
});

// Finalize builds a submission from the pages linked to its scanned exam. After matching, only
// matching (the worker) may change which exam a page belongs to, or a linked page's position, image
// or batch; otherwise a grader could finalize an exam missing a page, holding an extra one, or
// holding another student's page.
test.describe("Exam scan pages: only matching changes which exam a page belongs to", () => {
  let a: CourseA;
  let alice: { sis: number; name: string; profileId: string };
  let bob: { sis: number; name: string; profileId: string };
  let instructor: SupabaseClient<Database>;
  test.beforeAll(async () => {
    a = await arrangeCourseA();
    alice = { sis: a.studentSis, name: "Alice Smith", profileId: a.student.private_profile_id };
    const bobUser = await createUserInClass({ role: "student", class_id: a.classId, name: "Bob Jones" });
    // studentSis always ends in 1, so this cannot collide with any course's first student.
    const bobSis = a.studentSis + 1;
    await setUserSisId(bobUser.user_id, bobSis);
    bob = { sis: bobSis, name: "Bob Jones", profileId: bobUser.private_profile_id };
    instructor = await createAuthenticatedClient(await createUserInClass({ role: "instructor", class_id: a.classId }));
  });

  /** As the grader: upload one page per owner (identity in the object name) into a new batch. */
  async function graderUploads(examId: number, perExam: number, owners: { sis: number; name: string }[]) {
    const { data: created, error } = await a.grader
      .from("exam_scan_batches")
      .insert({
        class_id: a.classId,
        exam_id: examId,
        total_pages: owners.length,
        pages_per_exam: perExam,
        status: "uploaded"
      })
      .select("id")
      .single();
    expect(error).toBeNull();
    const pages: { id: number; path: string; sha: string }[] = [];
    for (let i = 0; i < owners.length; i++) {
      const name = owners[i].name.replace(/ /g, "_");
      const path = `classes/${a.classId}/exams/${examId}/batches/${created!.id}/sis-${owners[i].sis}__name-${name}__page-${i}.png`;
      const bytes = Buffer.concat([PNG_1x1, Buffer.from(`page-${i}-${randomUUID()}`)]);
      const up = await a.grader.storage.from("exam-scans").upload(path, bytes, { contentType: "image/png" });
      expect(up.error).toBeNull();
      const { data: page, error: pageErr } = await a.grader
        .from("exam_scan_pages")
        .insert({
          class_id: a.classId,
          exam_id: examId,
          batch_id: created!.id,
          page_index: i,
          image_path: path,
          width: 1000,
          height: 1400
        })
        .select("id")
        .single();
      expect(pageErr).toBeNull();
      pages.push({ id: page!.id, path, sha: sha256(bytes) });
    }
    return { batchId: created!.id, pages };
  }

  /** Process, then confirm every matched exam; returns the scanned exam id per student profile. */
  async function processAndConfirm(batchId: number, expected: number) {
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    const { data: confirmed, error } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .not("matched_profile_id", "is", null)
      .select("id, matched_profile_id");
    expect(error).toBeNull();
    expect(confirmed).toHaveLength(expected);
    return new Map((confirmed ?? []).map((r) => [r.matched_profile_id as string, r.id]));
  }

  async function graderFinalizes(batchId: number) {
    const { error } = await a.grader.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(error).toBeNull();
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return (await batch(batchId)).status;
        },
        { timeout: 60_000, intervals: [200, 500, 1000] }
      )
      .toBe("completed");
  }

  /** SHA-256 of each page file in the student's finalized submission, in page order. */
  async function submittedPages(batchId: number, profileId: string) {
    const { data: row, error } = await supabase
      .from("exam_scanned_submissions")
      .select("submission_id, finalized_at")
      .eq("batch_id", batchId)
      .eq("matched_profile_id", profileId)
      .single();
    expect(error).toBeNull();
    expect(row?.finalized_at).not.toBeNull();
    // The submission and every page file belong to this student, not just to their scanned exam.
    const { data: submission } = await supabase
      .from("submissions")
      .select("profile_id")
      .eq("id", row!.submission_id!)
      .single();
    expect(submission?.profile_id).toBe(profileId);
    const { data: files } = await supabase
      .from("submission_files")
      .select("name, storage_key, profile_id")
      .eq("submission_id", row!.submission_id!)
      .order("name");
    expect(files?.length ?? 0).toBeGreaterThan(0);
    for (const f of files ?? []) expect(f.profile_id).toBe(profileId);
    const hashes: string[] = [];
    for (const f of files ?? []) {
      const { data } = await supabase.storage.from("submission-files").download(f.storage_key!);
      hashes.push(sha256(new Uint8Array(await data!.arrayBuffer())));
    }
    return hashes;
  }

  test("a template page count changed after matching cannot be combined with an unlinked page to finalize an incomplete exam", async () => {
    const examId = await createExam(a.classId, `Two pages ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice]);
    await processAndConfirm(batchId, 1);
    // As the instructor: replace the template with a one-page one. exam_create allows it until the
    // assignment has submissions, so num_pages changes after matching.
    const { data: exam } = await supabase.from("exams").select("assignment_id").eq("id", examId).single();
    const { error: templateErr } = await instructor.rpc("exam_create", {
      p_assignment_id: exam!.assignment_id,
      p_source_type: "pdf",
      p_num_pages: 1
    });
    expect(templateErr).toBeNull();
    const { data: changed } = await supabase.from("exams").select("num_pages").eq("id", examId).single();
    expect(changed?.num_pages).toBe(1);
    // As the grader: try to unlink the exam's second page, then finalize.
    const before = await pageState(pages[1].id);
    const { error: unlinkErr } = await a.grader
      .from("exam_scan_pages")
      .update({ scanned_submission_id: null })
      .eq("id", pages[1].id)
      .select("id");
    await graderFinalizes(batchId);
    // The submission holds both matched pages, in order...
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
    // ...because the unlink was refused.
    expect(unlinkErr?.message ?? "").toMatch(MEMBERSHIP_GUARD);
    expect(await pageState(pages[1].id)).toEqual(before);
  });

  test("two matched exams' pages cannot be swapped between them", async () => {
    const examId = await createExam(a.classId, `Swap ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice, bob]);
    const rows = await processAndConfirm(batchId, 2);
    const { error: firstErr } = await a.grader
      .from("exam_scan_pages")
      .update({ scanned_submission_id: rows.get(bob.profileId)! })
      .eq("id", pages[0].id)
      .select("id");
    const { error: secondErr } = await a.grader
      .from("exam_scan_pages")
      .update({ scanned_submission_id: rows.get(alice.profileId)! })
      .eq("id", pages[1].id)
      .select("id");
    await graderFinalizes(batchId);
    // Each student's submission holds their own page...
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha]);
    expect(await submittedPages(batchId, bob.profileId)).toEqual([pages[1].sha]);
    // ...because both relinks were refused.
    expect(firstErr?.message ?? "").toMatch(MEMBERSHIP_GUARD);
    expect(secondErr?.message ?? "").toMatch(MEMBERSHIP_GUARD);
  });

  test("a matched exam's page cannot be deleted", async () => {
    const examId = await createExam(a.classId, `Delete ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice]);
    await processAndConfirm(batchId, 1);
    const { error: deleteErr } = await a.grader.from("exam_scan_pages").delete().eq("id", pages[1].id).select("id");
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
    expect(deleteErr?.message ?? "").toMatch(MEMBERSHIP_GUARD);
    expect(await pageState(pages[1].id)).not.toBeNull();
  });

  test("a page cannot be added to a matched exam", async () => {
    const examId = await createExam(a.classId, `Extra ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice]);
    const rows = await processAndConfirm(batchId, 1);
    const extraPath = `classes/${a.classId}/exams/${examId}/batches/${batchId}/extra-page.png`;
    const up = await a.grader.storage
      .from("exam-scans")
      .upload(extraPath, Buffer.concat([PNG_1x1, Buffer.from(randomUUID())]), { contentType: "image/png" });
    expect(up.error).toBeNull();
    const { error: insertErr } = await a.grader
      .from("exam_scan_pages")
      .insert({
        class_id: a.classId,
        exam_id: examId,
        batch_id: batchId,
        page_index: 2,
        image_path: extraPath,
        width: 1000,
        height: 1400,
        scanned_submission_id: rows.get(alice.profileId)!
      })
      .select("id");
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
    expect(insertErr?.message ?? "").toMatch(MEMBERSHIP_GUARD);
  });

  test("a matched exam's pages cannot be reordered", async () => {
    const examId = await createExam(a.classId, `Reorder ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice]);
    await processAndConfirm(batchId, 1);
    // Swap the two pages' positions through a free index (page_index is unique per batch).
    const errors: (string | null)[] = [];
    for (const [id, index] of [
      [pages[0].id, 99],
      [pages[1].id, 0],
      [pages[0].id, 1]
    ]) {
      const { error } = await a.grader.from("exam_scan_pages").update({ page_index: index }).eq("id", id).select("id");
      errors.push(error?.message ?? null);
    }
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
    expect(errors.every((e) => MEMBERSHIP_GUARD.test(e ?? ""))).toBe(true);
  });

  test("a matched page's image cannot be replaced with another page's", async () => {
    const examId = await createExam(a.classId, `Image ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice, bob]);
    await processAndConfirm(batchId, 2);
    // Bob's object is in this same batch, so the path check alone would accept it.
    const { error: swapErr } = await a.grader
      .from("exam_scan_pages")
      .update({ image_path: pages[1].path })
      .eq("id", pages[0].id)
      .select("id");
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha]);
    expect(swapErr?.message ?? "").toMatch(MEMBERSHIP_GUARD);
  });

  test("a matched page cannot be moved to another batch", async () => {
    const examId = await createExam(a.classId, `Move ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice]);
    await processAndConfirm(batchId, 1);
    const elsewhere = await graderUploads(examId, 2, [alice, alice]);
    await expectLinkedPageChangeRefused(a.grader, pages[1].id, { batch_id: elsewhere.batchId });
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
  });

  test("reprocessing still relinks an undecided exam's pages", async () => {
    const examId = await createExam(a.classId, `Reprocess ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice]);
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    const { data: row } = await supabase
      .from("exam_scanned_submissions")
      .select("id, match_status")
      .eq("batch_id", batchId)
      .single();
    expect(row?.match_status).toBe("suggested");
    // Clear one link (only the service role can), so the relink below is a real change.
    await forgePage(pages[1].id, { scanned_submission_id: null });
    // Retry from error: matching relinks every group no human has decided yet.
    await markBatchErroredForRetry(batchId);
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    for (const p of pages) {
      expect((await pageState(p.id))?.scanned_submission_id).toBe(row!.id);
    }
    const { error: confirmErr } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("id", row!.id);
    expect(confirmErr).toBeNull();
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
  });

  // Re-running Process re-runs matching, which groups the batch's pages afresh. Its inputs (the
  // batch's pages, total_pages and pages_per_exam, the template's page count) are staff-writable,
  // so matching must never change the pages of an exam a human has confirmed or skipped, or that
  // has been finalized: otherwise a grader could re-group a confirmed exam onto other pages.

  /** Every page link and every scanned exam of a batch, to compare before and after. */
  async function membership(batchId: number) {
    const { data: pages } = await supabase
      .from("exam_scan_pages")
      .select("id, scanned_submission_id")
      .eq("batch_id", batchId)
      .order("id");
    const { data: rows } = await supabase
      .from("exam_scanned_submissions")
      .select("id, exam_index, matched_profile_id, match_status")
      .eq("batch_id", batchId)
      .order("id");
    return { pages: pages ?? [], rows: rows ?? [] };
  }
  /** As the grader: add an unlinked page to the batch (staff may), pointing at an object of the batch. */
  async function graderAddsPage(examId: number, batchId: number, pageIndex: number, path: string) {
    const { data, error } = await a.grader
      .from("exam_scan_pages")
      .insert({
        class_id: a.classId,
        exam_id: examId,
        batch_id: batchId,
        page_index: pageIndex,
        image_path: path,
        width: 1000,
        height: 1400
      })
      .select("id")
      .single();
    expect(error).toBeNull();
    return data!.id;
  }
  async function graderSetsBatch(batchId: number, change: { total_pages?: number; pages_per_exam?: number }) {
    const { data, error } = await a.grader.from("exam_scan_batches").update(change).eq("id", batchId).select("id");
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
  }
  const GROUP_CHANGE_REFUSED = /would change the pages of exam \d+ \(scanned exam \d+\)/;
  /** Process as the grader, and require that matching refused to change any page's exam. */
  async function expectRegroupRefused(
    batchId: number,
    before: Awaited<ReturnType<typeof membership>>,
    added: number[]
  ) {
    // Reprocessing is only allowed from 'error' (Retry processing), so transition to 'error' first.
    await markBatchErroredForRetry(batchId);
    const processed = await graderProcesses(a, batchId);
    const after = await membership(batchId);
    // The pages matched before keep exactly their links, the added ones stay unlinked, and no exam
    // was added or changed...
    expect(after.pages.filter((p) => !added.includes(p.id))).toEqual(before.pages);
    expect(after.pages.filter((p) => added.includes(p.id)).map((p) => p.scanned_submission_id)).toEqual(
      added.map(() => null)
    );
    expect(after.rows).toEqual(before.rows);
    // ...because matching refused the whole regroup at once, with a message staff can act on.
    expect(processed).toEqual({ status: "error", error: expect.stringMatching(GROUP_CHANGE_REFUSED) });
    const { data: dlq } = await supabase
      .from("exam_async_worker_dlq_messages")
      .select("method, error_type")
      .eq("envelope->>batch_id", String(batchId));
    expect(dlq).toEqual([{ method: "match", error_type: "ScanGroupChangeRejectedError" }]);
  }

  test("reprocessing cannot regroup confirmed exams onto other pages, and works again once the added pages are removed", async () => {
    const examId = await createExam(a.classId, `Regroup ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice, bob, bob]);
    await processAndConfirm(batchId, 2);
    const before = await membership(batchId);
    // One unlinked page before the batch and one after it: 6 pages still divide into exams, but
    // every group boundary moves by one page.
    const added = [
      await graderAddsPage(examId, batchId, -1, pages[3].path),
      await graderAddsPage(examId, batchId, 4, pages[3].path)
    ];
    await graderSetsBatch(batchId, { total_pages: 6 });
    await expectRegroupRefused(batchId, before, added);
    // Recovery: remove the added pages, restore the total, and Process again.
    for (const id of added) {
      const { error } = await a.grader.from("exam_scan_pages").delete().eq("id", id);
      expect(error).toBeNull();
    }
    await graderSetsBatch(batchId, { total_pages: 4 });
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    expect(await membership(batchId)).toEqual(before);
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
    expect(await submittedPages(batchId, bob.profileId)).toEqual([pages[2].sha, pages[3].sha]);
  });

  test("reprocessing cannot swap two confirmed one-page exams", async () => {
    const examId = await createExam(a.classId, `Swap ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice, bob]);
    await processAndConfirm(batchId, 2);
    const before = await membership(batchId);
    const added = [await graderAddsPage(examId, batchId, -1, pages[1].path)];
    await graderSetsBatch(batchId, { total_pages: 3 });
    await expectRegroupRefused(batchId, before, added);
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha]);
    expect(await submittedPages(batchId, bob.profileId)).toEqual([pages[1].sha]);
  });

  test("a template page count changed after matching cannot shrink a confirmed exam through reprocessing", async () => {
    const examId = await createExam(a.classId, `Shrink ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice]);
    await processAndConfirm(batchId, 1);
    const before = await membership(batchId);
    // As the instructor: a one-page template. As the grader: one page per exam, as Process requires.
    const { data: exam } = await supabase.from("exams").select("assignment_id").eq("id", examId).single();
    const { error: templateErr } = await instructor.rpc("exam_create", {
      p_assignment_id: exam!.assignment_id,
      p_source_type: "pdf",
      p_num_pages: 1
    });
    expect(templateErr).toBeNull();
    await graderSetsBatch(batchId, { pages_per_exam: 1 });
    await expectRegroupRefused(batchId, before, []);
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
  });

  test("reprocessing a confirmed batch with its pages unchanged keeps every exam's pages", async () => {
    const examId = await createExam(a.classId, `Same ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice, bob, bob]);
    await processAndConfirm(batchId, 2);
    const before = await membership(batchId);
    await markBatchErroredForRetry(batchId);
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    expect(await membership(batchId)).toEqual(before);
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha, pages[1].sha]);
    expect(await submittedPages(batchId, bob.profileId)).toEqual([pages[2].sha, pages[3].sha]);
  });

  test("reprocessing cannot change the pages of finalized exams", async () => {
    const examId = await createExam(a.classId, `Finalized ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice, bob]);
    await processAndConfirm(batchId, 2);
    await graderFinalizes(batchId);
    // Process refuses a completed batch (#1329), but a finalize that fails partway leaves finalized
    // exams in an errored batch, which staff can reprocess. That is the path matching must hold on.
    const { error: errorBatch } = await supabase
      .from("exam_scan_batches")
      .update({ status: "error", error: "finalize failed partway" })
      .eq("id", batchId);
    expect(errorBatch).toBeNull();
    const before = await membership(batchId);
    const added = [await graderAddsPage(examId, batchId, -1, pages[1].path)];
    await graderSetsBatch(batchId, { total_pages: 3 });
    await expectRegroupRefused(batchId, before, added);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([pages[0].sha]);
    expect(await submittedPages(batchId, bob.profileId)).toEqual([pages[1].sha]);
  });

  // An exam with a submission or a finalized time keeps its pages only if those stay as finalize set
  // them; otherwise staff could clear both, reopen and regroup the exam, then point it back at the
  // student's submission for finalize to rebuild.
  const FINALIZE_FIELDS_GUARD = /only finalize can set or clear its submission or finalized time/;
  test("staff cannot set or clear a scanned exam's submission or finalized time", async () => {
    const examId = await createExam(a.classId, `Finalize fields ${randomUUID()}`, 1);
    const { batchId } = await graderUploads(examId, 1, [alice, bob]);
    const rows = await processAndConfirm(batchId, 2);
    await graderFinalizes(batchId);
    const [aliceRow, bobRow] = [rows.get(alice.profileId)!, rows.get(bob.profileId)!];
    const read = async () =>
      (
        await supabase
          .from("exam_scanned_submissions")
          .select("id, submission_id, finalized_at")
          .eq("batch_id", batchId)
          .order("id")
      ).data;
    const before = await read();
    const bobSubmission = before!.find((r) => r.id === bobRow)!.submission_id!;
    // Clearing either one (which would make the exam regroupable), or moving another submission onto it.
    for (const [staff, change] of [
      [a.grader, { submission_id: null }],
      [a.grader, { finalized_at: null }],
      [instructor, { submission_id: null, finalized_at: null }],
      [a.grader, { submission_id: bobSubmission }]
    ] as const) {
      const { error } = await staff.from("exam_scanned_submissions").update(change).eq("id", aliceRow).select("id");
      expect(error?.message ?? "").toMatch(FINALIZE_FIELDS_GUARD);
    }
    // Nor can staff create an exam that already names a submission.
    const { error: insertErr } = await a.grader
      .from("exam_scanned_submissions")
      .insert({ class_id: a.classId, exam_id: examId, batch_id: batchId, exam_index: 50, submission_id: bobSubmission })
      .select("id");
    expect(insertErr?.message ?? "").toMatch(FINALIZE_FIELDS_GUARD);
    expect(await read()).toEqual(before);
  });

  test("a refused regroup leaves undecided exams' pages unchanged too", async () => {
    const examId = await createExam(a.classId, `Partial ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice, bob]);
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    // Only Bob's exam (the second group) is confirmed; Alice's stays a suggestion.
    const { data: confirmed, error: confirmErr } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .eq("matched_profile_id", bob.profileId)
      .select("id");
    expect(confirmErr).toBeNull();
    expect(confirmed).toHaveLength(1);
    const before = await membership(batchId);
    // The first group (Alice's, undecided) is relinked before the second (Bob's, confirmed) would be.
    const added = [await graderAddsPage(examId, batchId, -1, pages[0].path)];
    await graderSetsBatch(batchId, { total_pages: 3 });
    await expectRegroupRefused(batchId, before, added);
  });

  test("a confirmed exam that lost a link is not silently relinked by reprocessing", async () => {
    const examId = await createExam(a.classId, `Lost link ${randomUUID()}`, 2);
    const { batchId, pages } = await graderUploads(examId, 2, [alice, alice]);
    await processAndConfirm(batchId, 1);
    // Fixture: an operator clears one link with the service role.
    await forgePage(pages[1].id, { scanned_submission_id: null });
    const before = await membership(batchId);
    // Restoring it would change a confirmed exam's pages: reopening the match decides that, not Process.
    await expectRegroupRefused(batchId, before, []);
  });

  // The same rule, enforced in the one transaction that links pages: exam_link_scan_groups locks the
  // batch's scanned exams, checks, and links, so a decision landing concurrently is either seen or
  // waits. These call it directly in two sessions to force each interleaving.

  /** A grouping for exam_link_scan_groups: one exam per page id list, numbered from 0. */
  const grouping = (...groups: number[][]) => groups.map((page_ids, exam_index) => ({ exam_index, page_ids }));
  const linkGroups = (pg: import("pg").Client, batchId: number, groups: ReturnType<typeof grouping>) =>
    pg.query("SELECT public.exam_link_scan_groups($1, $2::jsonb) AS rows", [batchId, JSON.stringify(groups)]).then(
      (r) => ({
        rows: r.rows[0].rows as { exam_index: number; scanned_submission_id: number; match_status: string }[],
        error: null
      }),
      (e: Error & { code?: string }) => ({ rows: null, error: e })
    );
  /** What a waiting session is waiting for, from pg_locks. */
  async function waitingFor(monitor: import("pg").Client, pid: number) {
    const { rows } = await monitor.query("SELECT locktype, mode FROM pg_locks WHERE pid = $1 AND NOT granted", [pid]);
    return rows;
  }
  /** Two one-page exams (Alice, Bob), matched but not confirmed. */
  async function suggestedPair(label: string) {
    const examId = await createExam(a.classId, `${label} ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice, bob]);
    expect((await graderProcesses(a, batchId)).status).toBe("review");
    const { rows } = await membership(batchId);
    const rowOf = (profileId: string) => rows.find((r) => r.matched_profile_id === profileId)!.id;
    return { examId, batchId, pages, aliceRow: rowOf(alice.profileId), bobRow: rowOf(bob.profileId) };
  }

  test("a confirmation committed while a regroup waits is seen, and the regroup is refused", async () => {
    const { batchId, pages, aliceRow } = await suggestedPair("Confirm first");
    const before = await membership(batchId);
    const [confirmer, linker, monitor] = await Promise.all([
      privilegedClient(),
      privilegedClient(),
      privilegedClient()
    ]);
    try {
      const [confirmerPid, linkerPid] = [await backendPid(confirmer), await backendPid(linker)];
      await confirmer.query("BEGIN");
      await confirmer.query("UPDATE public.exam_scanned_submissions SET match_status = 'confirmed' WHERE id = $1", [
        aliceRow
      ]);
      // A regroup that swaps the two exams' pages starts meanwhile.
      const link = linkGroups(linker, batchId, grouping([pages[1].id], [pages[0].id]));
      const waited = await waitUntilBlocked(monitor, linkerPid, confirmerPid, 3000);
      test.info().annotations.push({
        type: "linker-waits-for",
        description: JSON.stringify(await waitingFor(monitor, linkerPid))
      });
      await confirmer.query("COMMIT");
      const result = await link;
      expect(await membership(batchId)).toEqual({
        pages: before.pages,
        rows: before.rows.map((r) => (r.id === aliceRow ? { ...r, match_status: "confirmed" } : r))
      });
      expect(waited.observed).toBe(true);
      expect(result.error?.code).toBe("EX409");
      expect(result.error?.message ?? "").toMatch(GROUP_CHANGE_REFUSED);
    } finally {
      await Promise.all([confirmer.end(), linker.end(), monitor.end()]);
    }
  });

  test("a confirmation committed while a regroup waits is seen even for an exam the regroup leaves out", async () => {
    // A grouping with fewer exams (as after a larger pages-per-exam) has no position for Bob's exam:
    // nothing is created at its position, so only the lock on the batch's exams makes this wait.
    const { batchId, pages, bobRow } = await suggestedPair("Confirm dropped");
    const before = await membership(batchId);
    const [confirmer, linker, monitor] = await Promise.all([
      privilegedClient(),
      privilegedClient(),
      privilegedClient()
    ]);
    try {
      const [confirmerPid, linkerPid] = [await backendPid(confirmer), await backendPid(linker)];
      await confirmer.query("BEGIN");
      await confirmer.query("UPDATE public.exam_scanned_submissions SET match_status = 'confirmed' WHERE id = $1", [
        bobRow
      ]);
      const link = linkGroups(linker, batchId, grouping([pages[0].id, pages[1].id]));
      const waited = await waitUntilBlocked(monitor, linkerPid, confirmerPid, 3000);
      test.info().annotations.push({
        type: "linker-waits-for",
        description: JSON.stringify(await waitingFor(monitor, linkerPid))
      });
      await confirmer.query("COMMIT");
      const result = await link;
      expect(await membership(batchId)).toEqual({
        pages: before.pages,
        rows: before.rows.map((r) => (r.id === bobRow ? { ...r, match_status: "confirmed" } : r))
      });
      expect(waited.observed).toBe(true);
      expect(result.error?.code).toBe("EX409");
    } finally {
      await Promise.all([confirmer.end(), linker.end(), monitor.end()]);
    }
  });

  test("a confirmation that waits for a regroup lands on an exam whose old identity was cleared", async () => {
    const { batchId, pages, aliceRow, bobRow } = await suggestedPair("Link first");
    const [confirmer, linker, monitor] = await Promise.all([
      privilegedClient(),
      privilegedClient(),
      privilegedClient()
    ]);
    try {
      const [confirmerPid, linkerPid] = [await backendPid(confirmer), await backendPid(linker)];
      await linker.query("BEGIN");
      const linked = await linkGroups(linker, batchId, grouping([pages[1].id], [pages[0].id]));
      expect(linked.error).toBeNull();
      const confirm = confirmer
        .query("UPDATE public.exam_scanned_submissions SET match_status = 'confirmed' WHERE id = $1", [aliceRow])
        .then(
          () => null,
          (e: Error) => e
        );
      const waited = await waitUntilBlocked(monitor, confirmerPid, linkerPid, 3000);
      test.info().annotations.push({
        type: "confirm-waits-for",
        description: JSON.stringify(await waitingFor(monitor, confirmerPid))
      });
      await linker.query("COMMIT");
      expect(await confirm).toBeNull();
      // The decision lands after the change committed: on the new pages, and on a row whose identity
      // (read from its old pages) the regroup cleared, so it names no student to finalize for.
      expect(waited.observed).toBe(true);
      expect((await pageState(pages[1].id))?.scanned_submission_id).toBe(aliceRow);
      expect((await pageState(pages[0].id))?.scanned_submission_id).toBe(bobRow);
      const { rows } = await membership(batchId);
      expect(rows.find((r) => r.id === aliceRow)).toMatchObject({
        match_status: "confirmed",
        matched_profile_id: null
      });
    } finally {
      await Promise.all([confirmer.end(), linker.end(), monitor.end()]);
    }
  });

  test("a regroup clears the identity of each undecided exam whose pages it changes, and only those", async () => {
    const { batchId, pages, aliceRow, bobRow } = await suggestedPair("Clear identity");
    const before = await membership(batchId);
    const pg = await privilegedClient();
    try {
      // The same grouping keeps both suggestions.
      expect((await linkGroups(pg, batchId, grouping([pages[0].id], [pages[1].id]))).error).toBeNull();
      expect(await membership(batchId)).toEqual(before);
      // Swapping the pages leaves neither suggestion standing: each was read from the other pages.
      expect((await linkGroups(pg, batchId, grouping([pages[1].id], [pages[0].id]))).error).toBeNull();
      const { rows } = await membership(batchId);
      for (const id of [aliceRow, bobRow]) {
        expect(rows.find((r) => r.id === id)).toMatchObject({ match_status: "unmatched", matched_profile_id: null });
      }
    } finally {
      await pg.end();
    }
  });

  test("a skipped exam, and one stamped finalized, keep their pages even when not confirmed", async () => {
    const { batchId, pages, aliceRow } = await suggestedPair("Skipped or finalized");
    const swap = grouping([pages[1].id], [pages[0].id]);
    const pg = await privilegedClient();
    try {
      // Skipped by a human.
      const { error: skipErr } = await a.grader
        .from("exam_scanned_submissions")
        .update({ match_status: "skipped" })
        .eq("id", aliceRow);
      expect(skipErr).toBeNull();
      const skippedBefore = await membership(batchId);
      expect((await linkGroups(pg, batchId, swap)).error?.code).toBe("EX409");
      expect(await membership(batchId)).toEqual(skippedBefore);
      // Fixture: back to a suggestion, but stamped finalized (only finalize sets finalized_at).
      await pg.query(
        "UPDATE public.exam_scanned_submissions SET match_status = 'suggested', finalized_at = now() WHERE id = $1",
        [aliceRow]
      );
      const finalizedBefore = await membership(batchId);
      expect((await linkGroups(pg, batchId, swap)).error?.code).toBe("EX409");
      expect(await membership(batchId)).toEqual(finalizedBefore);
    } finally {
      await pg.end();
    }
  });

  test("a regroup waits for a submission being created, and is refused once it exists", async () => {
    const { batchId, pages, aliceRow } = await suggestedPair("Finalizing");
    const { error: confirmErr } = await a.grader
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("id", aliceRow);
    expect(confirmErr).toBeNull();
    const before = await membership(batchId);
    const [finalizer, linker, monitor] = await Promise.all([
      privilegedClient(),
      privilegedClient(),
      privilegedClient()
    ]);
    try {
      const [finalizerPid, linkerPid] = [await backendPid(finalizer), await backendPid(linker)];
      // As finalize does: create the submission for the confirmed exam (not committed yet).
      await finalizer.query("BEGIN");
      await finalizer.query("SELECT public.exam_create_submission($1)", [aliceRow]);
      const same = linkGroups(linker, batchId, grouping([pages[0].id], [pages[1].id]));
      const waited = await waitUntilBlocked(monitor, linkerPid, finalizerPid, 3000);
      await finalizer.query("COMMIT");
      // The unchanged grouping goes through once the submission exists; a changed one is refused.
      expect((await same).error).toBeNull();
      const swapped = await linkGroups(linker, batchId, grouping([pages[1].id], [pages[0].id]));
      expect(await membership(batchId)).toEqual(before);
      expect(waited.observed).toBe(true);
      expect(swapped.error?.code).toBe("EX409");
    } finally {
      await Promise.all([finalizer.end(), linker.end(), monitor.end()]);
    }
  });

  test("two matchers linking the same new batch at once create each exam once", async () => {
    const examId = await createExam(a.classId, `Two matchers ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice, bob]);
    const groups = grouping([pages[0].id], [pages[1].id]);
    const [first, second, monitor] = await Promise.all([privilegedClient(), privilegedClient(), privilegedClient()]);
    try {
      const [firstPid, secondPid] = [await backendPid(first), await backendPid(second)];
      await first.query("BEGIN");
      expect((await linkGroups(first, batchId, groups)).error).toBeNull();
      const again = linkGroups(second, batchId, groups);
      const waited = await waitUntilBlocked(monitor, secondPid, firstPid, 3000);
      test.info().annotations.push({
        type: "second-waits-for",
        description: JSON.stringify(await waitingFor(monitor, secondPid))
      });
      await first.query("COMMIT");
      const result = await again;
      const { rows, pages: links } = await membership(batchId);
      expect(waited.observed).toBe(true);
      expect(result.error).toBeNull();
      expect(rows.map((r) => r.exam_index)).toEqual([0, 1]);
      const rowAt = (i: number) => rows.find((r) => r.exam_index === i)!.id;
      expect(links).toEqual([
        { id: pages[0].id, scanned_submission_id: rowAt(0) },
        { id: pages[1].id, scanned_submission_id: rowAt(1) }
      ]);
    } finally {
      await Promise.all([first.end(), second.end(), monitor.end()]);
    }
  });

  test("a grouping that cannot be linked in full changes nothing", async () => {
    const { batchId, pages } = await suggestedPair("Rollback");
    const other = await suggestedPair("Rollback other");
    const before = await membership(batchId);
    const otherBefore = await membership(other.batchId);
    const pg = await privilegedClient();
    try {
      // A third exam whose page belongs to another batch: the link count falls short.
      const result = await linkGroups(pg, batchId, grouping([pages[0].id], [pages[1].id], [other.pages[0].id]));
      expect(result.error?.message ?? "").toMatch(/lost pages while linking/);
      expect(await membership(batchId)).toEqual(before);
      expect(await membership(other.batchId)).toEqual(otherBefore);
    } finally {
      await pg.end();
    }
  });

  test("only the worker's service role can call exam_link_scan_groups", async () => {
    const { batchId, pages } = await suggestedPair("Grants");
    const before = await membership(batchId);
    const { error } = await a.grader.rpc("exam_link_scan_groups", {
      p_batch_id: batchId,
      p_groups: grouping([pages[1].id], [pages[0].id])
    });
    expect(error).not.toBeNull();
    expect(await membership(batchId)).toEqual(before);
    const pg = await privilegedClient();
    try {
      const { rows } = await pg.query(
        `SELECT r AS role, has_function_privilege(r, 'public.exam_link_scan_groups(bigint, jsonb)', 'EXECUTE') AS can
           FROM unnest(array['anon', 'authenticated', 'service_role']) AS r`
      );
      expect(rows).toEqual([
        { role: "anon", can: false },
        { role: "authenticated", can: false },
        { role: "service_role", can: true }
      ]);
    } finally {
      await pg.end();
    }
  });

  /** A matched and confirmed one-page exam for Alice. */
  async function matchedOnePageExam(label: string) {
    const examId = await createExam(a.classId, `${label} ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice]);
    await processAndConfirm(batchId, 1);
    return { batchId, page: pages[0] };
  }
  const replacement = () => Buffer.concat([PNG_1x1, Buffer.from(`replacement-${randomUUID()}`)]);
  /** SHA-256 of the object stored at `path`, or null when there is none. */
  async function storedSha(path: string) {
    const { data } = await supabase.storage.from("exam-scans").download(path);
    return data ? sha256(new Uint8Array(await data.arrayBuffer())) : null;
  }

  test("a matched page's OCR cannot be edited", async () => {
    const { batchId, page } = await matchedOnePageExam("OCR");
    const ocr = async () =>
      (await supabase.from("exam_scan_pages").select("ocr_text, ocr_data").eq("id", page.id).single()).data;
    const original = await ocr();
    expect(original?.ocr_data).not.toBeNull();
    // As the grader: replace the words finalize reads the answer from, and the page's text.
    const { error: dataErr } = await a.grader
      .from("exam_scan_pages")
      .update({ ocr_data: { words: [{ text: "FORGED", x: 0.4, y: 0.35, width: 0.1, height: 0.05 }] } })
      .eq("id", page.id)
      .select("id");
    const { error: textErr } = await a.grader
      .from("exam_scan_pages")
      .update({ ocr_text: "FORGED" })
      .eq("id", page.id)
      .select("id");
    await graderFinalizes(batchId);
    // The finalized answers come from the OCR the worker stored...
    const { data: row } = await supabase
      .from("exam_scanned_submissions")
      .select("submission_id")
      .eq("batch_id", batchId)
      .single();
    const { data: artifacts } = await supabase
      .from("submission_artifacts")
      .select("data")
      .eq("submission_id", row!.submission_id!);
    const exam = (artifacts ?? []).find((x) => (x.data as { format?: string } | null)?.format === "exam_v1");
    const questions = (exam?.data as { questions: { ocr_text: string }[] } | undefined)?.questions ?? [];
    expect(questions.length).toBeGreaterThan(0);
    expect(questions.some((q) => q.ocr_text.includes("FORGED"))).toBe(false);
    // ...because both edits were refused.
    expect(dataErr?.message ?? "").toMatch(MEMBERSHIP_GUARD);
    expect(textErr?.message ?? "").toMatch(MEMBERSHIP_GUARD);
    expect(await ocr()).toEqual(original);
    // The worker's own (service-role) OCR writes still go through.
    const { data: serviceWrite, error: serviceErr } = await supabase
      .from("exam_scan_pages")
      .update({ ocr_text: "re-read by the worker" })
      .eq("id", page.id)
      .select("ocr_text");
    expect(serviceErr).toBeNull();
    expect(serviceWrite).toEqual([{ ocr_text: "re-read by the worker" }]);
  });

  test("a matched page's scan cannot be overwritten through storage", async () => {
    const { batchId, page } = await matchedOnePageExam("Overwrite");
    const { error } = await a.grader.storage
      .from("exam-scans")
      .upload(page.path, replacement(), { contentType: "image/png", upsert: true });
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([page.sha]);
    expect(error).not.toBeNull();
    expect(await storedSha(page.path)).toBe(page.sha);
  });

  test("a matched page's scan cannot be replaced through storage", async () => {
    const { batchId, page } = await matchedOnePageExam("Replace");
    const { error } = await a.grader.storage
      .from("exam-scans")
      .update(page.path, replacement(), { contentType: "image/png" });
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([page.sha]);
    expect(error).not.toBeNull();
    expect(await storedSha(page.path)).toBe(page.sha);
  });

  test("a matched page's scan cannot be deleted and uploaded again", async () => {
    const { batchId, page } = await matchedOnePageExam("Reupload");
    const { data: removed } = await a.grader.storage.from("exam-scans").remove([page.path]);
    const { error: reuploadErr } = await a.grader.storage
      .from("exam-scans")
      .upload(page.path, replacement(), { contentType: "image/png" });
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([page.sha]);
    // A delete that row security filters out reports no error and removes nothing.
    expect(removed ?? []).toHaveLength(0);
    expect(reuploadErr).not.toBeNull();
    expect(await storedSha(page.path)).toBe(page.sha);
  });

  test("an instructor cannot overwrite a matched page's scan either", async () => {
    const { batchId, page } = await matchedOnePageExam("Instructor");
    const { error } = await instructor.storage
      .from("exam-scans")
      .upload(page.path, replacement(), { contentType: "image/png", upsert: true });
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([page.sha]);
    expect(error).not.toBeNull();
    expect(await storedSha(page.path)).toBe(page.sha);
  });

  test("a scan cannot be uploaded to a path a matched page points at", async () => {
    const { page } = await matchedOnePageExam("Missing");
    // Fixture: the matched page's object is gone (the service role removes it).
    const { error: removeErr } = await supabase.storage.from("exam-scans").remove([page.path]);
    expect(removeErr).toBeNull();
    expect(await storedSha(page.path)).toBeNull();
    const { error } = await a.grader.storage
      .from("exam-scans")
      .upload(page.path, replacement(), { contentType: "image/png" });
    // Nothing was put there for finalize to copy...
    expect(await storedSha(page.path)).toBeNull();
    // ...because the upload was refused.
    expect(error).not.toBeNull();
  });

  test("a matched page's scan cannot be moved away", async () => {
    const { page } = await matchedOnePageExam("Move object");
    const { error } = await a.grader.storage.from("exam-scans").move(page.path, `${page.path}.moved.png`);
    expect(await storedSha(page.path)).toBe(page.sha);
    expect(error).not.toBeNull();
    expect(await storedSha(`${page.path}.moved.png`)).toBeNull();
  });

  test("a service-role upload cannot replace a matched page's scan either", async () => {
    // Storage checks an upload's policy before it receives the bytes and then records the object as
    // a privileged role. A service-role upload takes that same unchecked commit path.
    const { batchId, page } = await matchedOnePageExam("Service upload");
    const { error } = await supabase.storage
      .from("exam-scans")
      .upload(page.path, replacement(), { contentType: "image/png", upsert: true });
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([page.sha]);
    expect(error).not.toBeNull();
    expect(await storedSha(page.path)).toBe(page.sha);
  });

  /** The object row behind a scan, read directly. */
  async function objectVersion(pg: import("pg").Client, path: string) {
    const { rows } = await pg.query<{ version: string }>(
      "SELECT version FROM storage.objects WHERE bucket_id = 'exam-scans' AND name = $1",
      [path]
    );
    expect(rows).toHaveLength(1);
    return rows[0].version;
  }
  /** A scanned exam whose page (and its stored object) is not linked yet, plus the row to link it to. */
  async function unlinkedPageAndRow(label: string) {
    const examId = await createExam(a.classId, `${label} ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice]);
    const rows = await processAndConfirm(batchId, 1);
    await forgePage(pages[0].id, { scanned_submission_id: null });
    return { examId, batchId, page: pages[0], scannedId: rows.get(alice.profileId)! };
  }

  // The storage write here is the statement Storage runs to record an upload (a new version on the
  // object row); it is issued directly so the test controls exactly when it commits.
  test("a scan write that has not committed when matching links its page is refused", async () => {
    const { page, scannedId } = await unlinkedPageAndRow("Link first");
    const [linker, writer, monitor] = await Promise.all([privilegedClient(), privilegedClient(), privilegedClient()]);
    try {
      // Read before either session blocks: a query on a busy client waits behind its statement.
      const [linkerPid, writerPid] = [await backendPid(linker), await backendPid(writer)];
      const before = await objectVersion(monitor, page.path);
      // Matching links the page; its transaction has not committed yet.
      await linker.query("BEGIN");
      await linker.query("UPDATE public.exam_scan_pages SET scanned_submission_id = $1 WHERE id = $2", [
        scannedId,
        page.id
      ]);
      // A write to the page's object starts meanwhile.
      await writer.query("BEGIN");
      const write = writer
        .query("UPDATE storage.objects SET version = $1 WHERE bucket_id = 'exam-scans' AND name = $2", [
          randomUUID(),
          page.path
        ])
        .then(
          () => null,
          (e: Error) => e
        );
      const waited = await waitUntilBlocked(monitor, writerPid, linkerPid, 3000);
      await linker.query("COMMIT");
      const writeErr = await write;
      await writer.query(writeErr ? "ROLLBACK" : "COMMIT");
      // The object is unchanged now that the page is linked...
      expect(await objectVersion(monitor, page.path)).toBe(before);
      // ...because the write waited for the link and was then refused.
      expect(waited.observed).toBe(true);
      expect(writeErr?.message ?? "").toMatch(/refusing to change the object of a linked scan page/);
    } finally {
      await Promise.all([linker.end(), writer.end(), monitor.end()]);
    }
  });

  test("a scan write that has not committed when a linked page is inserted for it is refused", async () => {
    const { examId, batchId, scannedId } = await unlinkedPageAndRow("Insert first");
    // An object no page refers to yet, uploaded by the grader.
    const path = `classes/${a.classId}/exams/${examId}/batches/${batchId}/inserted-page.png`;
    const { error: upErr } = await a.grader.storage
      .from("exam-scans")
      .upload(path, replacement(), { contentType: "image/png" });
    expect(upErr).toBeNull();
    const [linker, writer, monitor] = await Promise.all([privilegedClient(), privilegedClient(), privilegedClient()]);
    try {
      // Read before either session blocks: a query on a busy client waits behind its statement.
      const [linkerPid, writerPid] = [await backendPid(linker), await backendPid(writer)];
      const before = await objectVersion(monitor, path);
      // A page that is already linked is inserted for that object; not committed yet.
      await linker.query("BEGIN");
      await linker.query(
        `INSERT INTO public.exam_scan_pages
           (class_id, exam_id, batch_id, page_index, image_path, width, height, scanned_submission_id)
         VALUES ($1, $2, $3, 100, $4, 1000, 1400, $5)`,
        [a.classId, examId, batchId, path, scannedId]
      );
      await writer.query("BEGIN");
      const write = writer
        .query("UPDATE storage.objects SET version = $1 WHERE bucket_id = 'exam-scans' AND name = $2", [
          randomUUID(),
          path
        ])
        .then(
          () => null,
          (e: Error) => e
        );
      const waited = await waitUntilBlocked(monitor, writerPid, linkerPid, 3000);
      await linker.query("COMMIT");
      const writeErr = await write;
      await writer.query(writeErr ? "ROLLBACK" : "COMMIT");
      expect(await objectVersion(monitor, path)).toBe(before);
      expect(waited.observed).toBe(true);
      expect(writeErr?.message ?? "").toMatch(/refusing to change the object of a linked scan page/);
    } finally {
      await Promise.all([linker.end(), writer.end(), monitor.end()]);
    }
  });

  test("a scan write at a higher isolation level is refused, since its check could not see the link", async () => {
    const { page, scannedId } = await unlinkedPageAndRow("Isolation");
    const [linker, writer, monitor] = await Promise.all([privilegedClient(), privilegedClient(), privilegedClient()]);
    try {
      const before = await objectVersion(monitor, page.path);
      await linker.query("BEGIN");
      await linker.query("UPDATE public.exam_scan_pages SET scanned_submission_id = $1 WHERE id = $2", [
        scannedId,
        page.id
      ]);
      // A REPEATABLE READ transaction keeps the snapshot of its first statement, from before the link.
      await writer.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const write = writer
        .query("UPDATE storage.objects SET version = $1 WHERE bucket_id = 'exam-scans' AND name = $2", [
          randomUUID(),
          page.path
        ])
        .then(
          () => null,
          (e: Error) => e
        );
      await linker.query("COMMIT");
      const writeErr = await write;
      await writer.query(writeErr ? "ROLLBACK" : "COMMIT");
      expect(await objectVersion(monitor, page.path)).toBe(before);
      expect(writeErr?.message ?? "").toMatch(/can only be written at READ COMMITTED/);
    } finally {
      await Promise.all([linker.end(), writer.end(), monitor.end()]);
    }
  });

  test("a scan write that committed before matching linked its page stands, and the link follows it", async () => {
    const { page, scannedId } = await unlinkedPageAndRow("Write first");
    const [linker, writer, monitor] = await Promise.all([privilegedClient(), privilegedClient(), privilegedClient()]);
    try {
      // Read before either session blocks: a query on a busy client waits behind its statement.
      const [linkerPid, writerPid] = [await backendPid(linker), await backendPid(writer)];
      const newVersion = randomUUID();
      // The write starts first and has not committed...
      await writer.query("BEGIN");
      await writer.query("UPDATE storage.objects SET version = $1 WHERE bucket_id = 'exam-scans' AND name = $2", [
        newVersion,
        page.path
      ]);
      // ...when matching links the page.
      await linker.query("BEGIN");
      const link = linker
        .query("UPDATE public.exam_scan_pages SET scanned_submission_id = $1 WHERE id = $2", [scannedId, page.id])
        .then(
          () => null,
          (e: Error) => e
        );
      const waited = await waitUntilBlocked(monitor, linkerPid, writerPid, 3000);
      await writer.query("COMMIT");
      expect(await link).toBeNull();
      await linker.query("COMMIT");
      // The write landed before the link: it stands, and the page is linked to the object as written.
      expect(await objectVersion(monitor, page.path)).toBe(newVersion);
      expect((await pageState(page.id))?.scanned_submission_id).toBe(scannedId);
      // ...and the link did wait for the write: the two are serialized, not merely ordered by luck.
      expect(waited.observed).toBe(true);
    } finally {
      await Promise.all([linker.end(), writer.end(), monitor.end()]);
    }
  });

  test("scans that no page has been matched to can still be uploaded, retried and deleted", async () => {
    const examId = await createExam(a.classId, `Upload ${randomUUID()}`, 1);
    const { batchId, pages } = await graderUploads(examId, 1, [alice]);
    // Retry the upload of the same (not yet matched) page with new bytes, as the scans page does.
    const retried = replacement();
    const { error: retryErr } = await a.grader.storage
      .from("exam-scans")
      .upload(pages[0].path, retried, { contentType: "image/png", upsert: true });
    expect(retryErr).toBeNull();
    expect(await storedSha(pages[0].path)).toBe(sha256(retried));
    // A stray object no page refers to can be uploaded and removed.
    const stray = `classes/${a.classId}/exams/${examId}/batches/${batchId}/stray.png`;
    const { error: strayErr } = await a.grader.storage
      .from("exam-scans")
      .upload(stray, replacement(), { contentType: "image/png" });
    expect(strayErr).toBeNull();
    const { data: removed, error: removeErr } = await a.grader.storage.from("exam-scans").remove([stray]);
    expect(removeErr).toBeNull();
    expect(removed ?? []).toHaveLength(1);
    expect(await storedSha(stray)).toBeNull();
    // The batch then processes, matches and finalizes with the retried bytes.
    await processAndConfirm(batchId, 1);
    await graderFinalizes(batchId);
    expect(await submittedPages(batchId, alice.profileId)).toEqual([sha256(retried)]);
  });

  test("deleting a scanned exam or a batch still cascades to its linked pages", async () => {
    const examId = await createExam(a.classId, `Cascade ${randomUUID()}`, 2);
    // Deleting a scanned exam sets its pages' link to null (ON DELETE SET NULL).
    const first = await graderUploads(examId, 2, [alice, alice]);
    const rows = await processAndConfirm(first.batchId, 1);
    const { data: deletedRow, error: rowErr } = await a.grader
      .from("exam_scanned_submissions")
      .delete()
      .eq("id", rows.get(alice.profileId)!)
      .select("id");
    expect(rowErr).toBeNull();
    expect(deletedRow).toHaveLength(1);
    for (const p of first.pages) expect((await pageState(p.id))?.scanned_submission_id).toBeNull();
    // Deleting a batch removes its pages (ON DELETE CASCADE), linked ones included.
    const second = await graderUploads(examId, 2, [alice, alice]);
    await processAndConfirm(second.batchId, 1);
    const { data: deletedBatch, error: batchErr } = await a.grader
      .from("exam_scan_batches")
      .delete()
      .eq("id", second.batchId)
      .select("id");
    expect(batchErr).toBeNull();
    expect(deletedBatch).toHaveLength(1);
    for (const p of second.pages) expect(await pageState(p.id)).toBeNull();
  });
});
