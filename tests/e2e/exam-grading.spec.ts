import { addDays } from "date-fns";
import { deflateSync } from "node:zlib";
// The global-setup fixture installs the visual-test masking the grader-view capture below relies on.
import { expect, test } from "../global-setup";
import { createClass, createUserInClass, insertAssignment, loginAsUser, setUserSisId, supabase } from "./TestingUtils";
import { visualScreenshot } from "./VisualTestUtils";

// The `fake` vision provider derives identity/OCR from the object path, not the pixels, so
// the image only matters for the grader-view screenshot. It has the page's 1000x1400 aspect
// ratio and a grid of 10px cells that each get their own color, so a crop with the wrong
// backgroundPosition or backgroundSize, or no background at all, shows up as a visual diff.
const PAGE_PNG = makeGridPng(100, 140, 10);

/** Builds an RGB PNG of `cell`-pixel squares whose color depends on the square's row and column. */
function makeGridPng(width: number, height: number, cell: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 3 + 1); // first byte of each scanline is filter type 0 (None)
    for (let x = 0; x < width; x++) {
      const col = Math.floor(x / cell);
      const row = Math.floor(y / cell);
      const o = rowStart + 1 + x * 3;
      raw[o] = (col * 25) % 256;
      raw[o + 1] = (row * 18) % 256;
      raw[o + 2] = (row + col) % 2 === 0 ? 230 : 40;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

const FUNCTIONS_URL = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? "http://127.0.0.1:54321";
const EDGE_SECRET = process.env.EDGE_FUNCTION_SECRET ?? "some-secret-value";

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

test.describe("Exam grading OCR pipeline", () => {
  test("template -> rubric -> scan -> OCR/match -> finalize -> grader artifact", async ({ page }) => {
    test.setTimeout(120_000);

    // --- 1) class, instructor, two students with SIS ids ---
    const course = await createClass({ name: "Exam OCR E2E" });
    const { error: flagErr } = await supabase.rpc("merge_class_feature_as_service_role", {
      p_class_id: course.id,
      p_name: "exams",
      p_enabled: true
    });
    expect(flagErr).toBeNull();
    await createUserInClass({ role: "instructor", class_id: course.id });
    const alice = await createUserInClass({ role: "student", class_id: course.id, name: "Alice Smith" });
    const bob = await createUserInClass({ role: "student", class_id: course.id, name: "Bob Jones" });
    // Unique SIS ids per run: users.sis_user_id is globally unique, so fixed ids would
    // collide across parallel browser projects and across re-runs against a persistent DB.
    // Derive deterministically from the freshly-created (sequence-unique) class id rather
    // than Math.random(); the ×10 spacing means even consecutive class ids across parallel
    // runs can't overlap on base+1/+2/+9. (Stays within int4.)
    const sisBase = 100000 + ((course.id * 10) % 2_000_000_000);
    const aliceSis = sisBase + 1;
    const bobSis = sisBase + 2;
    const unknownSis = sisBase + 9; // intentionally never assigned -> stays unmatched
    await setUserSisId(alice.user_id, aliceSis);
    await setUserSisId(bob.user_id, bobSis);

    const assignment = await insertAssignment({
      class_id: course.id,
      name: "Midterm Exam",
      assignment_type: "exam",
      due_date: addDays(new Date(), 7).toISOString()
    });
    expect(assignment.grading_rubric_id).toBeTruthy();

    // --- 2) exam template + 3-level question tree + regions ---
    const { data: examId, error: examErr } = await supabase.rpc("exam_create", {
      p_assignment_id: assignment.id,
      p_source_type: "pdf",
      p_num_pages: 1
    });
    expect(examErr).toBeNull();
    expect(examId).toBeTruthy();

    // The worker OCRs the template page before matching (#1292), so the image has to exist.
    const templatePath = `classes/${course.id}/exams/${examId}/template/page-1.png`;
    const templateUp = await supabase.storage
      .from("exam-templates")
      .upload(templatePath, PAGE_PNG, { contentType: "image/png", upsert: true });
    expect(templateUp.error).toBeNull();
    await supabase.from("exam_template_pages").insert({
      class_id: course.id,
      exam_id: examId as number,
      page_number: 1,
      image_path: templatePath,
      width: 1000,
      height: 1400
    });

    const { error: structErr } = await supabase.rpc("exam_upsert_questions_and_regions", {
      p_exam_id: examId as number,
      p_questions: [
        { client_id: "p1", parent_client_id: null, level: 1, ordinal: 0, label: "Part A" },
        { client_id: "q1", parent_client_id: "p1", level: 2, ordinal: 0, label: "Q1" },
        {
          client_id: "c1",
          parent_client_id: "q1",
          level: 3,
          ordinal: 0,
          label: "Item 1",
          answer_type: "free_text",
          points: 5
        }
      ],
      p_regions: [
        { question_client_id: "c1", kind: "answer", page_number: 1, x: 0.1, y: 0.3, width: 0.8, height: 0.2 },
        { question_client_id: null, kind: "student_id", page_number: 1, x: 0.1, y: 0.05, width: 0.5, height: 0.06 },
        // both identity kinds defined -> the worker reads each and combines them
        { question_client_id: null, kind: "name", page_number: 1, x: 0.1, y: 0.12, width: 0.5, height: 0.06 }
      ]
    });
    expect(structErr).toBeNull();

    // --- 3) build the rubric from the exam structure and verify back-references ---
    const { error: syncErr } = await supabase.rpc("exam_sync_rubric_from_questions", {
      p_exam_id: examId as number,
      p_rubric_id: assignment.grading_rubric_id as number
    });
    expect(syncErr).toBeNull();

    const { data: parts } = await supabase
      .from("rubric_parts")
      .select("id, exam_question_id")
      .eq("rubric_id", assignment.grading_rubric_id as number);
    const examParts = (parts ?? []).filter((p) => p.exam_question_id != null);
    expect(examParts.length).toBeGreaterThanOrEqual(1);

    // --- 4) seed a scan batch: 3 single-page exams (Alice=111, Bob=222, unknown=999) ---
    const { data: batch } = await supabase
      .from("exam_scan_batches")
      .insert({
        class_id: course.id,
        exam_id: examId as number,
        total_pages: 3,
        pages_per_exam: 1,
        status: "uploaded"
      })
      .select("id")
      .single();
    const batchId = batch!.id;

    // The fake vision provider reads identity from the object path: sis-<id> drives the
    // student_id region, name-<Name> drives the name region. Alice/Bob carry a matching
    // name too (both signals agree); the unknown scan matches neither.
    const scans = [
      { sis: String(aliceSis), name: "Alice_Smith" },
      { sis: String(bobSis), name: "Bob_Jones" },
      { sis: String(unknownSis), name: "Nobody_Here" }
    ];
    for (let i = 0; i < scans.length; i++) {
      const path = `classes/${course.id}/exams/${examId}/batches/${batchId}/sis-${scans[i].sis}__name-${scans[i].name}__page-${i}.png`;
      const up = await supabase.storage.from("exam-scans").upload(path, PAGE_PNG, {
        contentType: "image/png",
        upsert: true
      });
      expect(up.error).toBeNull();
      await supabase.from("exam_scan_pages").insert({
        class_id: course.id,
        exam_id: examId as number,
        batch_id: batchId,
        page_index: i,
        image_path: path,
        width: 1000,
        height: 1400
      });
    }

    // --- 5) process: OCR + split + match ---
    const { error: procErr } = await supabase.rpc("enqueue_exam_process_batch", { p_batch_id: batchId });
    expect(procErr).toBeNull();

    await expect
      .poll(
        async () => {
          await runExamWorker();
          const { data } = await supabase.from("exam_scan_batches").select("status").eq("id", batchId).single();
          return data?.status;
        },
        { timeout: 60_000, intervals: [1000, 2000, 3000] }
      )
      .toBe("review");

    const { data: scanned } = await supabase
      .from("exam_scanned_submissions")
      .select("id, detected_sis_id, detected_name, matched_profile_id, match_status, match_confidence")
      .eq("batch_id", batchId)
      .order("exam_index");
    expect(scanned).toHaveLength(3);

    const byProfile = new Map((scanned ?? []).map((s) => [s.matched_profile_id, s]));
    const aliceScan = byProfile.get(alice.private_profile_id);
    const bobScan = byProfile.get(bob.private_profile_id);
    expect(aliceScan?.match_status).toBe("suggested");
    expect(bobScan?.match_status).toBe("suggested");
    // SIS id and name both resolve to the same student -> max confidence
    expect(aliceScan?.detected_name).toBe("Alice Smith");
    expect(aliceScan?.match_confidence).toBe(1);
    expect(bobScan?.match_confidence).toBe(1);
    const unmatched = (scanned ?? []).find((s) => s.detected_sis_id === String(unknownSis));
    expect(unmatched?.match_status).toBe("unmatched");

    // --- 6) confirm the two real matches ---
    await supabase
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .not("matched_profile_id", "is", null);

    // Re-processing directly from 'review' is refused so a stale tab cannot re-spend OCR or
    // overwrite unconfirmed matches.
    const { error: reviewProcErr } = await supabase.rpc("enqueue_exam_process_batch", { p_batch_id: batchId });
    expect(reviewProcErr?.code).toBe("P0001");
    expect(reviewProcErr?.message).toMatch(/already been processed and is ready for review/);

    // Retrying an errored batch must NOT clobber a human's confirmed decision.
    const { error: errSetErr } = await supabase
      .from("exam_scan_batches")
      .update({ status: "error", error: "transient worker failure" })
      .eq("id", batchId);
    expect(errSetErr).toBeNull();
    const { error: retryErr } = await supabase.rpc("enqueue_exam_process_batch", { p_batch_id: batchId });
    expect(retryErr).toBeNull();
    await expect
      .poll(
        async () => {
          await runExamWorker();
          const { data } = await supabase.from("exam_scan_batches").select("status").eq("id", batchId).single();
          return data?.status;
        },
        { timeout: 60_000, intervals: [1000, 2000, 3000] }
      )
      .toBe("review");
    const { count: stillConfirmed } = await supabase
      .from("exam_scanned_submissions")
      .select("id", { count: "exact", head: true })
      .eq("batch_id", batchId)
      .eq("match_status", "confirmed");
    expect(stillConfirmed).toBe(2);

    // --- finalize ---
    // Finalize a batch as if it was matched before #1292 deployed, when nothing read the template:
    // finalize has to read it itself rather than refusing the batch.
    const { error: unreadErr } = await supabase
      .from("exam_template_pages")
      .update({ ocr_data: null })
      .eq("exam_id", examId as number);
    expect(unreadErr).toBeNull();
    const { error: finErr } = await supabase.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(finErr).toBeNull();

    await expect
      .poll(
        async () => {
          await runExamWorker();
          const { data } = await supabase.from("exam_scan_batches").select("status").eq("id", batchId).single();
          return data?.status;
        },
        { timeout: 60_000, intervals: [1000, 2000, 3000] }
      )
      .toBe("completed");
    const { data: reread } = await supabase
      .from("exam_template_pages")
      .select("ocr_data")
      .eq("exam_id", examId as number)
      .single();
    expect(reread?.ocr_data).not.toBeNull();

    // --- 7) assert submissions, raw files, and the exam_v1 artifact exist ---
    const { data: submissions } = await supabase
      .from("submissions")
      .select("id, profile_id, grading_review_id")
      .eq("assignment_id", assignment.id);
    expect(submissions).toHaveLength(2);
    for (const s of submissions ?? []) {
      expect(s.grading_review_id).toBeTruthy(); // submissions_after_insert_hook ran

      const { data: files } = await supabase
        .from("submission_files")
        .select("id, is_binary, mime_type")
        .eq("submission_id", s.id);
      expect((files ?? []).length).toBeGreaterThanOrEqual(1);
      expect((files ?? [])[0].mime_type).toBe("image/png");

      const { data: artifacts } = await supabase
        .from("submission_artifacts")
        .select("id, data")
        .eq("submission_id", s.id);
      const examArtifact = (artifacts ?? []).find((a) => (a.data as { format?: string } | null)?.format === "exam_v1");
      expect(examArtifact).toBeTruthy();
      const data = examArtifact!.data as { questions: { ocr_text: string }[] };
      expect(Array.isArray(data.questions)).toBe(true);
      expect(data.questions.length).toBeGreaterThanOrEqual(1);
      // An artifact row existing is not the same as the region having matched anything, and
      // non-empty text is not the same as THIS student's text. Aryan tried a finalize that loads
      // pages by batch_id instead of scanned_submission_id on review: Bob's artifact came back
      // holding Alice's answers, so Bob would be graded on Alice's work, and a non-empty check
      // passed anyway. The fake provider puts the page's SIS id in every word, so checking for it
      // pins the text to the student whose page it came from.
      const expectedSis = s.profile_id === alice.private_profile_id ? aliceSis : bobSis;
      for (const q of data.questions) {
        expect(q.ocr_text, `ocr_text for submission ${s.id}`).toContain(`sis-${expectedSis}`);
      }
    }

    // negative: the unmatched exam was never turned into a submission
    const { data: stillUnmatched } = await supabase
      .from("exam_scanned_submissions")
      .select("submission_id")
      .eq("id", unmatched!.id)
      .single();
    expect(stillUnmatched?.submission_id).toBeNull();

    // --- 7b) a grader gives partial credit on an exam check, and the score follows ---
    // A fixed name: the default embeds a per-worker counter, which would leak into the capture below.
    const grader = await createUserInClass({ role: "grader", class_id: course.id, name: "Exam Grader" });
    const graded = (submissions ?? [])[1]!;
    await loginAsUser(page, grader, course);
    await page.goto(`/course/${course.id}/assignments/${assignment.id}/submissions/${graded.id}/files`);

    // The grader lands on the exam_v1 artifact finalize wrote, and it renders (#1187). Before #1149,
    // ArtifactView signed a storage file that exam_v1 artifacts don't have, so every finalized exam
    // showed "Error downloading artifact" in place of the whole view, and the card never appeared.
    const { data: gradedArtifact } = await supabase
      .from("submission_artifacts")
      .select("data")
      .eq("submission_id", graded.id)
      .eq("data->>format", "exam_v1")
      .single();
    const [gradedQuestion] = (
      gradedArtifact!.data as { questions: { exam_question_id: number; label: string | null }[] }
    ).questions;
    const [gradedSis, otherSis] =
      graded.profile_id === alice.private_profile_id ? [aliceSis, bobSis] : [bobSis, aliceSis];

    // #1072: the heading is the instructor's name for the question, not its database id.
    //
    // This assertion used to read `Question ${gradedQuestion.exam_question_id}`, so it pinned the
    // bug in place: the exam is created above with `label: "Item 1"`, and the grader was shown
    // "Question 67". Asserting the id meant the spec went green on exactly the output #1072 is
    // about, and would have gone red on the fix.
    //
    // The label has to reach here through the artifact, not just through the renderer, so check
    // the artifact carries it before checking what the page shows. A renderer assertion alone
    // passes just as well when `finalize` never wrote the field and the fallback is doing it.
    expect(gradedQuestion.label).toBe("Item 1");
    const questionCard = page.getByRole("heading", { name: "Item 1", exact: true }).first();
    await expect(questionCard).toBeVisible();
    // The id must not survive as a heading anywhere, or the nullable-label fallback is still
    // firing on a question that does have a label.
    await expect(
      page.getByRole("heading", { name: `Question ${gradedQuestion.exam_question_id}`, exact: true })
    ).toHaveCount(0);
    await expect(page.getByText("OCR text").first()).toBeVisible();
    await expect(page.getByText(`sis-${gradedSis}`).first()).toBeVisible();
    await expect(page.getByText(`sis-${otherSis}`)).toHaveCount(0);
    await expect(page.getByText(/Error downloading artifact/)).toHaveCount(0);

    // Argos: the grader view of the finalized artifact, captured before grading changes it (#1349).
    // Scoped to the renderer (question heading, crop, OCR panel, page thumbnails): the rest of the
    // page names whichever student `graded` happens to be, which the query above doesn't order.
    const examView = page
      .locator("div")
      .filter({ has: questionCard })
      .filter({ has: page.getByRole("heading", { name: "All scanned pages" }) })
      .last();
    await expect(examView).toBeVisible();
    // Both images come from signed URLs that load after the view renders. The thumbnails are
    // loading="lazy", which waitForVisualIdle skips, so bring each into view and wait for it to decode.
    const pageThumbnails = examView.getByRole("img");
    await expect(pageThumbnails).toHaveCount(1);
    for (const thumbnail of await pageThumbnails.all()) {
      await thumbnail.scrollIntoViewIfNeeded();
      await expect
        .poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
        .toBe(true);
    }
    // The crop is a CSS background, not an <img>, so it has no load state to read. Load the same
    // URL through an Image: once it decodes, the background paints from the browser's image cache.
    const cropUrls = await examView.evaluate((root) =>
      Array.from(root.querySelectorAll<HTMLElement>("[style*='background-image']"))
        .map((el) => /url\("?(.*?)"?\)/.exec(el.style.backgroundImage)?.[1])
        .filter((url): url is string => !!url)
    );
    expect(cropUrls).toHaveLength(1);
    for (const url of cropUrls) {
      const naturalWidth = await page.evaluate(async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        return img.naturalWidth;
      }, url);
      expect(naturalWidth).toBeGreaterThan(0);
    }
    await visualScreenshot(page, "Exam grading - grader view of a finalized exam", { element: examView });

    // Click the check's visible root (its label): a forced .check() on Chakra's hidden input does
    // not toggle it on WebKit.
    await page
      .locator('[data-scope="checkbox"][data-part="root"]')
      .filter({ hasText: /Item 1/ })
      .first()
      .click();
    await expect(page.getByRole("checkbox", { name: /Item 1/ })).toBeChecked();
    await page.getByLabel("Points for Item 1").fill("3");
    await page.getByRole("button", { name: "Add Check" }).click();
    await expect
      .poll(
        async () => {
          const { data } = await supabase
            .from("submission_reviews")
            .select("total_score, total_autograde_score")
            .eq("id", graded.grading_review_id as number)
            .single();
          return Number(data?.total_score) - Number(data?.total_autograde_score);
        },
        { timeout: 30_000 }
      )
      .toBe(3);
    await expect(page.getByText("Q1 3/5")).toBeVisible();
    // Checked again after the grading round trip: the renderer mounts before ArtifactView's own
    // signing request settles, so the checks above could run before a failed signing replaced the
    // view. By now that request has long since settled.
    await expect(questionCard).toBeVisible();
    await expect(page.getByText(/Error downloading artifact/)).toHaveCount(0);

    // --- 8) crash-safety: re-finalizing a completed batch is a no-op ---
    const { data: reCountDone } = await supabase.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(reCountDone).toBe(0); // every confirmed submission is already finalized (finalized_at set)

    // --- 9) crash-safety: a finalize that died before stamping finalized_at resumes ---
    // Simulate a crash mid-finalize: clear finalized_at and drop the artifact on one
    // submission, then re-finalize.
    const victim = (submissions ?? [])[0]!;
    const { data: filesBefore } = await supabase.from("submission_files").select("id").eq("submission_id", victim.id);
    await supabase.from("submission_artifacts").delete().eq("submission_id", victim.id).eq("data->>format", "exam_v1");
    await supabase.from("exam_scanned_submissions").update({ finalized_at: null }).eq("submission_id", victim.id);

    // only the one unfinalized submission gets re-enqueued
    const { data: reCount } = await supabase.rpc("enqueue_exam_finalize", { p_batch_id: batchId });
    expect(reCount).toBe(1);

    await expect
      .poll(
        async () => {
          await runExamWorker();
          const { data } = await supabase.from("exam_scan_batches").select("status").eq("id", batchId).single();
          return data?.status;
        },
        { timeout: 60_000, intervals: [1000, 2000, 3000] }
      )
      .toBe("completed");

    // artifact restored exactly once, and page files rebuilt — not duplicated
    const { data: artAfter } = await supabase
      .from("submission_artifacts")
      .select("id, data")
      .eq("submission_id", victim.id);
    expect((artAfter ?? []).filter((a) => (a.data as { format?: string } | null)?.format === "exam_v1")).toHaveLength(
      1
    );
    const { data: filesAfter } = await supabase.from("submission_files").select("id").eq("submission_id", victim.id);
    expect(filesAfter ?? []).toHaveLength((filesBefore ?? []).length);
  });
});
