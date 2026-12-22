import { expect, test, type Page } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { batchStatus, processToReview, runExamWorker, seedUploadedBatch } from "./examScanFixture";
import { createAuthenticatedClient, createClass, createUserInClass, loginAsUser, supabase } from "./TestingUtils";

// The Scan & Match page as an instructor uses it. exam-grading.spec.ts drives the same pipeline
// through RPCs; these tests click the page and check what it shows while the worker runs.

/** The review table's row for exam #n (exams are numbered in page order: Alice #1, Bob #2). Rows are
 * found by their exam cell because every row's student picker lists every name. */
function examRow(page: Page, n: number) {
  // Visible rows only: the page also renders a hidden copy of the table for another layout.
  return page
    .locator("tr")
    .filter({ visible: true })
    .filter({ has: page.getByRole("cell", { name: `#${n}`, exact: true }) });
}

/** Chooses a student in exam #n's picker the way an instructor does: type part of the name, then Enter. */
async function pickStudent(page: Page, n: number, name: string) {
  const picker = page.getByLabel(`Student for exam #${n}`).filter({ visible: true });
  await picker.click();
  await picker.pressSequentially(name.slice(0, 4));
  await expect(page.getByRole("option", { name, exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
}

/** Waits until exam #n's picker shows `name` from the roster. Rows load before the roster, and until
 * it arrives the picker reads "Student not on the roster" and Confirm asks for an acknowledgment. */
async function expectRosterSelection(page: Page, n: number, name: string) {
  const cell = examRow(page, n)
    .getByRole("cell")
    .filter({ has: page.getByLabel(`Student for exam #${n}`) });
  await expect(cell, `exam #${n}'s picker shows ${name} from the roster`).toContainText(name);
}

// The e2e fixture hides the toaster (data-visual-test="removed"), so a toast is counted, not seen.
function toast(page: Page, title: string) {
  return page.locator('[data-scope="toast"][data-part="root"]').filter({ hasText: title });
}

/** Counts full page loads from here on, so a test can show the page updated without a reload. */
function countLoads(page: Page) {
  const loads = { n: 0 };
  page.on("load", () => loads.n++);
  return loads;
}

test.describe("Scan & Match progress and refresh (#1262)", () => {
  test("a batch that is reading pages or matching says so and moves on without a reload", async ({ page }) => {
    test.setTimeout(150_000);
    const { course, instructor, alice, assignment, batchId } = await seedUploadedBatch("progress");

    // Put the batch mid-OCR by hand (one of three pages read), so the in-progress state holds still
    // long enough to look at instead of racing the worker.
    expect((await supabase.from("exam_scan_batches").update({ status: "ocr" }).eq("id", batchId)).error).toBeNull();
    const { data: firstPage } = await supabase
      .from("exam_scan_pages")
      .select("id")
      .eq("batch_id", batchId)
      .eq("page_index", 0)
      .single();
    const { error: readErr } = await supabase
      .from("exam_scan_pages")
      .update({ ocr_text: "", ocr_data: { words: [] } })
      .eq("id", firstPage!.id);
    expect(readErr).toBeNull();

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    const loads = countLoads(page);
    const status = page.getByRole("status").filter({ hasText: "Reading pages" });
    await expect(status).toContainText("1 of 3");
    await expect(page.getByRole("button", { name: "Process (OCR + match)" })).toHaveCount(0);

    expect(
      (await supabase.from("exam_scan_batches").update({ status: "matching" }).eq("id", batchId)).error
    ).toBeNull();
    await expect(page.getByRole("status").filter({ hasText: "Matching names" })).toBeVisible({ timeout: 15_000 });

    // Now let the real worker finish: the review table appears on its own.
    // Undo the hand-made OCR so the worker really reads page 0 (and finds Alice on it), and the
    // hand-made status, since Process refuses a batch that's already matching (#1329).
    expect(
      (await supabase.from("exam_scan_pages").update({ ocr_text: null, ocr_data: null }).eq("id", firstPage!.id)).error
    ).toBeNull();
    expect(
      (await supabase.from("exam_scan_batches").update({ status: "uploaded" }).eq("id", batchId)).error
    ).toBeNull();
    await processToReview(batchId);
    await expect(page.getByRole("heading", { name: "Review matches (3 exams)" })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Needs review").filter({ visible: true })).toBeVisible();
    const { data: first } = await supabase
      .from("exam_scanned_submissions")
      .select("matched_profile_id")
      .eq("batch_id", batchId)
      .eq("exam_index", 0)
      .single();
    expect(first?.matched_profile_id).toBe(alice.private_profile_id);
    expect(loads.n).toBe(0);
  });

  test("while submissions are being created, nothing on the review table can be changed", async ({ page }) => {
    test.setTimeout(150_000);
    const { course, instructor, assignment, batchId } = await seedUploadedBatch("frozen");
    await processToReview(batchId);
    const { error: confirmErr } = await supabase
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", batchId)
      .not("matched_profile_id", "is", null);
    expect(confirmErr).toBeNull();
    // 'finalizing' with no queued work: the state holds still. The database already refuses match
    // edits now (exam_scanned_submission_freeze_match); the page must not offer them.
    expect(
      (await supabase.from("exam_scan_batches").update({ status: "finalizing" }).eq("id", batchId)).error
    ).toBeNull();

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    await expect(page.getByRole("status").filter({ hasText: "Creating submissions" })).toContainText("0 of 2");
    await expect(page.getByRole("button", { name: /Create \d+ submission/ })).toBeDisabled();
    for (const button of await page.getByRole("button", { name: "Confirm" }).all()) await expect(button).toBeDisabled();
    for (const button of await page.getByRole("button", { name: "Skip" }).all()) await expect(button).toBeDisabled();
    // One picker per scanned exam, all disabled; counted, so the check cannot pass on an empty list.
    // Looked up inside the visible rows: a disabled picker's input has no size and no role.
    const pickers = page.locator("tr").filter({ visible: true }).locator('input[aria-label^="Student for exam #"]');
    await expect(pickers).toHaveCount(3);
    for (const picker of await pickers.all()) await expect(picker).toBeDisabled();
  });

  test("Create submissions refreshes the rows and the batch until it is completed, without a reload", async ({
    page
  }) => {
    test.setTimeout(180_000);
    const { course, instructor, assignment, batchId } = await seedUploadedBatch("finalize");
    await processToReview(batchId);

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    const loads = countLoads(page);
    for (const n of [1, 2]) {
      const row = examRow(page, n);
      await row.getByRole("button", { name: "Confirm" }).click();
      await expect(row.getByText("confirmed")).toBeVisible();
    }

    // The controls while finalizing are covered by the test above, where that state holds still.
    await page.getByRole("button", { name: "Create 2 submission(s)" }).click();

    // Drive the worker from here; the page only polls. Rows first: "created" exists before this fix
    // too, so this checks the refresh, not new wording.
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return batchStatus(batchId);
        },
        { timeout: 90_000, intervals: [1000, 2000, 3000] }
      )
      .toBe("completed");
    for (const n of [1, 2]) {
      await expect(examRow(page, n).getByText("created")).toBeVisible({
        timeout: 15_000
      });
    }
    await expect(page.getByText("Submissions created").filter({ visible: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Create 0 submission(s)" })).toBeDisabled();
    expect(loads.n).toBe(0);
  });
});

async function scannedRow(batchId: number, examIndex: number) {
  const { data } = await supabase
    .from("exam_scanned_submissions")
    .select("id, matched_profile_id, match_status, match_confidence, finalized_at")
    .eq("batch_id", batchId)
    .eq("exam_index", examIndex)
    .single();
  return data!;
}

test.describe("Confirming a student the scan does not name (#1265)", () => {
  test("a hand-picked student with a different name needs an acknowledgment, and Cancel keeps nothing", async ({
    page
  }) => {
    test.setTimeout(150_000);
    const { course, instructor, extras, assignment, batchId } = await seedUploadedBatch("wrong student", {
      sheets: [{ sis: "unknown", name: "ALPHA_TESTER" }],
      extraStudents: ["Clark Johnson"]
    });
    const [clark] = extras;
    await processToReview(batchId);

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    const row = examRow(page, 1);
    await pickStudent(page, 1, "Clark Johnson");
    await expect(row.getByText("Scan: “ALPHA TESTER” · Selected: “Clark Johnson”")).toBeVisible();
    // The worker's score was for no one in particular; it must not be shown as Clark's.
    await expect.poll(async () => (await scannedRow(batchId, 0)).matched_profile_id).toBe(clark.private_profile_id);
    expect(await scannedRow(batchId, 0)).toMatchObject({ match_status: "suggested", match_confidence: null });

    await row.getByRole("button", { name: "Confirm" }).click();
    const prompt = row.getByRole("alert");
    await expect(prompt).toContainText("The scan says “ALPHA TESTER”, not “Clark Johnson”");
    // Focus lands on Cancel, so a second Enter on Confirm cannot accept the warning.
    await expect(prompt.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(row.getByRole("alert")).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Confirm" })).toBeFocused();
    expect((await scannedRow(batchId, 0)).match_status).toBe("suggested");
    await page.reload();
    expect((await scannedRow(batchId, 0)).match_status).toBe("suggested");

    // Acknowledged deliberately: move to "Confirm anyway" and press Enter. (Focused directly: WebKit's
    // default Tab order skips buttons.)
    await examRow(page, 1).getByRole("button", { name: "Confirm" }).click();
    await expect(examRow(page, 1).getByRole("button", { name: "Cancel" })).toBeFocused();
    await examRow(page, 1).getByRole("button", { name: "Confirm anyway" }).focus();
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await scannedRow(batchId, 0)).match_status).toBe("confirmed");
    expect((await scannedRow(batchId, 0)).matched_profile_id).toBe(clark.private_profile_id);
  });

  test("the same name confirms in one click; a SIS-only match with another name still asks", async ({ page }) => {
    test.setTimeout(150_000);
    const { course, instructor, bob, assignment, batchId } = await seedUploadedBatch("sis only", {
      sheets: [
        // Order and case differ from "Alice Smith", so the worker (exact compare) relies on the SIS id.
        // The fake provider only reads [A-Za-z0-9 _-] from the path, so no comma here.
        { sis: "alice", name: "SMITH_alice" },
        { sis: "bob", name: "Robert_J" }
      ]
    });
    await processToReview(batchId);
    // The worker matched Bob from his SIS id alone (the written name matches nobody).
    expect(await scannedRow(batchId, 1)).toMatchObject({
      matched_profile_id: bob.private_profile_id,
      match_status: "suggested",
      match_confidence: 0.9
    });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    await examRow(page, 1).getByRole("button", { name: "Confirm" }).click();
    await expect.poll(async () => (await scannedRow(batchId, 0)).match_status).toBe("confirmed");
    await expect(examRow(page, 1).getByRole("alert")).toHaveCount(0);

    const bobRow = examRow(page, 2);
    await expect(bobRow.getByText("Scan: “Robert J” · Selected: “Bob Jones” · SIS matched")).toBeVisible();
    await bobRow.getByRole("button", { name: "Confirm" }).click();
    await expect(bobRow.getByRole("alert")).toContainText("The scan says “Robert J”, not “Bob Jones”");
    expect((await scannedRow(batchId, 1)).match_status).toBe("suggested");
  });

  test("a name two roster students share still needs an acknowledgment", async ({ page }) => {
    test.setTimeout(150_000);
    const { course, instructor, alice, assignment, batchId } = await seedUploadedBatch("same name", {
      sheets: [{ sis: "alice", name: "Alice_Smith" }],
      extraStudents: ["Alice Smith"]
    });
    await processToReview(batchId);
    // The written name fits both Alices, so only the SIS id picked this one.
    expect(await scannedRow(batchId, 0)).toMatchObject({ matched_profile_id: alice.private_profile_id });

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    await examRow(page, 1).getByRole("button", { name: "Confirm" }).click();
    await expect(examRow(page, 1).getByRole("alert")).toContainText("More than one student is named “Alice Smith”");
    expect((await scannedRow(batchId, 0)).match_status).toBe("suggested");
  });

  test("View scan shows the sheet, and only staff of the course can read it", async ({ page }) => {
    test.setTimeout(150_000);
    const { course, instructor, alice, assignment, batchId } = await seedUploadedBatch("view scan");
    await processToReview(batchId);

    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    await examRow(page, 1).getByRole("button", { name: "View scan" }).click();
    const dialog = page.getByRole("dialog", { name: "Scan of exam #1" });
    const image = dialog.getByRole("img", { name: "Scanned page of exam #1" });
    await expect(image).toBeVisible();
    expect(await image.getAttribute("src")).toContain("/storage/v1/object/sign/exam-scans/");
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

    // The same two reads View scan makes, as real users: Postgres and Storage decide, not the page.
    const row = await scannedRow(batchId, 0);
    const { data: page0 } = await supabase
      .from("exam_scan_pages")
      .select("image_path")
      .eq("scanned_submission_id", row.id)
      .single();
    const grader = await createUserInClass({ role: "grader", class_id: course.id });
    const other = await createClass({ name: "Exam scan review UI other course" });
    const outsider = await createUserInClass({ role: "instructor", class_id: other.id });
    const cases = [
      { who: "instructor", user: instructor, allowed: true },
      { who: "grader", user: grader, allowed: true },
      { who: "student in the course", user: alice, allowed: false },
      { who: "instructor of another course", user: outsider, allowed: false }
    ];
    for (const c of cases) {
      const client = await createAuthenticatedClient(c.user);
      const { data: pages } = await client
        .from("exam_scan_pages")
        .select("image_path")
        .eq("scanned_submission_id", row.id);
      const { data: signed, error } = await client.storage.from("exam-scans").createSignedUrl(page0!.image_path, 60);
      expect({ who: c.who, pages: pages?.length ?? 0, signed: !!signed?.signedUrl && !error }).toEqual({
        who: c.who,
        pages: c.allowed ? 1 : 0,
        signed: c.allowed
      });
    }
  });
});

test.describe("Match review after an error (#1270)", () => {
  /** A batch whose matches were confirmed and whose finalize then ran out of retries. */
  async function erroredBatch(label: string, confirmWho: "both" | "alice") {
    const seeded = await seedUploadedBatch(label);
    await processToReview(seeded.batchId);
    const confirm = supabase
      .from("exam_scanned_submissions")
      .update({ match_status: "confirmed" })
      .eq("batch_id", seeded.batchId);
    const { error: confirmErr } =
      confirmWho === "both"
        ? await confirm.not("matched_profile_id", "is", null)
        : await confirm.eq("matched_profile_id", seeded.alice.private_profile_id);
    expect(confirmErr).toBeNull();
    const { error } = await supabase
      .from("exam_scan_batches")
      .update({ status: "error", error: "finalize failed after 5 retries" })
      .eq("id", seeded.batchId);
    expect(error).toBeNull();
    return seeded;
  }

  test("an errored batch shows its matches, and Create finishes the confirmed exams", async ({ page }) => {
    test.setTimeout(180_000);
    const { course, instructor, assignment, batchId } = await erroredBatch("error create", "both");
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    const loads = countLoads(page);
    await expect(page.getByText("Failed", { exact: true }).filter({ visible: true })).toBeVisible();
    await expect(page.getByText("finalize failed after 5 retries").filter({ visible: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry processing" })).toBeVisible();
    await expect(examRow(page, 1).getByText("confirmed")).toBeVisible();
    await expect(examRow(page, 2).getByText("confirmed")).toBeVisible();
    // Read-only while errored: finalize messages from the failed run may still be in the queue.
    await expect(examRow(page, 1).locator('input[aria-label="Student for exam #1"]')).toBeDisabled();
    await expect(examRow(page, 1).getByRole("button", { name: "Confirm" })).toBeDisabled();

    await page.getByRole("button", { name: "Create 2 submission(s)" }).click();
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return batchStatus(batchId);
        },
        { timeout: 90_000, intervals: [1000, 2000, 3000] }
      )
      .toBe("completed");
    for (const n of [1, 2]) await expect(examRow(page, n).getByText("created")).toBeVisible({ timeout: 15_000 });
    expect(loads.n).toBe(0);
  });

  test("Retry processing goes back to review and keeps the confirmed match", async ({ page }) => {
    test.setTimeout(180_000);
    const { course, instructor, alice, bob, assignment, batchId } = await erroredBatch("error retry", "alice");
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    await page.getByRole("button", { name: "Retry processing" }).click();
    await expect
      .poll(
        async () => {
          await runExamWorker();
          return batchStatus(batchId);
        },
        { timeout: 90_000, intervals: [1000, 2000, 3000] }
      )
      .toBe("review");
    await expect(page.getByText("Needs review").filter({ visible: true })).toBeVisible({ timeout: 15_000 });
    expect(await scannedRow(batchId, 0)).toMatchObject({
      matched_profile_id: alice.private_profile_id,
      match_status: "confirmed"
    });
    expect((await scannedRow(batchId, 1)).matched_profile_id).toBe(bob.private_profile_id);
    // Back in review, the rows can be worked on again.
    await expect(page.getByLabel("Student for exam #2").filter({ visible: true })).toBeEnabled();
  });

  test("Create from an out-of-date errored screen is refused while another grader's Retry is running", async ({
    page
  }) => {
    test.setTimeout(180_000);
    const { course, instructor, alice, assignment, batchId } = await erroredBatch("stale create", "alice");
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    const create = page.getByRole("button", { name: "Create 1 submission(s)" });
    await expect(create).toBeEnabled();

    // Another grader clicked Retry processing and the batch is reading pages again. Set by hand, so
    // the state holds still instead of racing the worker. This page doesn't poll an errored batch,
    // so it still offers Create.
    expect((await supabase.from("exam_scan_batches").update({ status: "ocr" }).eq("id", batchId)).error).toBeNull();
    await create.click();

    // Accepting it moved the batch to finalizing, so Retry's match job did nothing and the batch
    // completed with Bob still undecided, where no one could match him any more.
    await expect(toast(page, "Finalize failed")).toHaveCount(1);
    await runExamWorker();
    expect(await batchStatus(batchId)).toBe("ocr");
    expect(await scannedRow(batchId, 0)).toMatchObject({ match_status: "confirmed", finalized_at: null });
    // The refusal reloads the page, which now shows the batch reading pages.
    await expect(page.getByText(/^Reading pages:/).filter({ visible: true })).toBeVisible();

    // When Retry's match job finishes, the batch is back in review and Bob can still be decided.
    expect((await supabase.from("exam_scan_batches").update({ status: "review" }).eq("id", batchId)).error).toBeNull();
    await expectRosterSelection(page, 2, "Bob Jones");
    await examRow(page, 2).getByRole("button", { name: "Confirm" }).click();
    await expect.poll(async () => (await scannedRow(batchId, 1)).match_status).toBe("confirmed");
    expect(await scannedRow(batchId, 0)).toMatchObject({ matched_profile_id: alice.private_profile_id });
  });
});

test.describe("An upload that fails part-way (#1270)", () => {
  const GUIDANCE = "Some pages of this scan were not uploaded. Upload the PDF again as a new batch.";
  const isBatchList = (url: string, method: string) => method === "GET" && url.includes("/rest/v1/exam_scan_batches");

  /** An exam whose only batch is uploaded and idle (nothing polls), open on the Scans page with the list loaded. */
  async function idleScansPage(page: Page, label: string) {
    const seeded = await seedUploadedBatch(label);
    await loginAsUser(page, seeded.instructor, seeded.course, true, { navigateTo: false });
    await page.goto(`/course/${seeded.course.id}/manage/assignments/${seeded.assignment.id}/exam/scans`);
    await expect(page.getByRole("heading", { name: `Batch #${seeded.batchId}`, exact: true })).toBeVisible();
    // A two-page scan; the real upload helper rasterizes it in the browser.
    const pdf = await PDFDocument.create();
    pdf.addPage([612, 792]);
    pdf.addPage([612, 792]);
    await page
      .locator('input[type="file"]')
      .filter({ visible: true })
      .setInputFiles({ name: "scan.pdf", mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) });
    return seeded;
  }

  /** Fails the second page's storage upload, so the batch exists before the upload throws. */
  async function failSecondPage(page: Page) {
    const failed: string[] = [];
    await page.route("**/storage/v1/object/exam-scans/**/page-1.png", async (route) => {
      failed.push(route.request().url());
      await route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"injected failure"}' });
    });
    return failed;
  }

  /** The batch the failed upload created, as the database has it. */
  async function failedBatch(examId: number, seededBatchId: number) {
    let id = 0;
    await expect
      .poll(async () => {
        const { data } = await supabase
          .from("exam_scan_batches")
          .select("id, status, error")
          .eq("exam_id", examId)
          .neq("id", seededBatchId);
        id = data?.length === 1 ? data[0].id : 0;
        return data?.map((b) => ({ status: b.status, incomplete: (b.error ?? "").startsWith("incomplete upload") }));
      })
      .toEqual([{ status: "error", incomplete: true }]);
    return id;
  }

  /** Batch #id's card with the re-upload guidance: the innermost element holding both. The other batch
   * on the page is uploaded, not errored, so no other card has the guidance. */
  const guidanceCard = (page: Page, id: number) =>
    page
      .locator("div")
      .filter({ has: page.getByRole("heading", { name: `Batch #${id}`, exact: true }) })
      .filter({ hasText: GUIDANCE })
      .last();

  test("an upload that fails after creating its batch shows that batch and says to upload again, without a reload", async ({
    page
  }) => {
    const { examId, batchId } = await idleScansPage(page, "upload fails");
    const failed = await failSecondPage(page);
    const listBodies: Promise<{ id: number }[]>[] = [];
    page.on("response", (r) => {
      if (isBatchList(r.url(), r.request().method())) listBodies.push(r.json());
    });
    const loads = countLoads(page);

    await page.getByRole("button", { name: "Upload scans" }).click();
    await expect.poll(() => failed.length, "the second page's upload was intercepted").toBe(1);
    // Counted before the database check: the toast closes on its own after a few seconds.
    await expect(toast(page, "Upload failed")).toHaveCount(1);
    const newId = await failedBatch(examId, batchId);

    await expect(guidanceCard(page, newId)).toBeVisible();
    // The batch came from a list request after the upload, not from a reload.
    const bodies = await Promise.all(listBodies);
    expect(bodies.some((rows) => Array.isArray(rows) && rows.some((b) => b.id === newId))).toBe(true);
    expect(loads.n).toBe(0);
  });

  test("if the list can't be refreshed after a failed upload, the upload error stays and the batch appears later", async ({
    page
  }) => {
    test.setTimeout(90_000);
    const { examId, batchId } = await idleScansPage(page, "upload fails refresh fails");
    const failed = await failSecondPage(page);
    // Fail the first list request after the upload. Later ones (the page's polling) wait until the banner
    // has been seen, so a fast poll cannot clear it first, then go through.
    let failedLists = 0;
    let releaseLists = () => {};
    const listsReleased = new Promise<void>((resolve) => (releaseLists = resolve));
    await page.route("**/rest/v1/exam_scan_batches*", async (route) => {
      if (!isBatchList(route.request().url(), route.request().method())) return route.fallback();
      if (failedLists > 0) {
        await listsReleased;
        return route.fallback();
      }
      failedLists++;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: '{"message":"injected list failure"}'
      });
    });
    const loads = countLoads(page);

    await page.getByRole("button", { name: "Upload scans" }).click();
    await expect.poll(() => failed.length, "the second page's upload was intercepted").toBe(1);
    // Counted before the database check: the toast closes on its own after a few seconds.
    await expect(toast(page, "Upload failed")).toHaveCount(1);
    const newId = await failedBatch(examId, batchId);
    await expect(page.getByText(/Couldn.t refresh the batches/)).toBeVisible();
    expect(failedLists).toBe(1);
    releaseLists();

    await expect(guidanceCard(page, newId)).toBeVisible();
    await expect(page.getByText(/Couldn.t refresh the batches/)).toHaveCount(0);
    expect(loads.n).toBe(0);
  });
});

test.describe("A Confirm from a screen that is out of date (#1270)", () => {
  const CONFLICT = "This exam's match changed. Check it again before confirming.";
  const isConfirmWrite = (url: string, method: string) =>
    method === "PATCH" && url.includes("/rest/v1/exam_scanned_submissions");

  /** One sheet the worker matches to Alice by name and SIS id, so Confirm needs no acknowledgment. */
  async function suggestedAlice(label: string) {
    const seeded = await seedUploadedBatch(label, { sheets: [{ sis: "alice", name: "Alice_Smith" }] });
    await processToReview(seeded.batchId);
    expect(await scannedRow(seeded.batchId, 0)).toMatchObject({
      matched_profile_id: seeded.alice.private_profile_id,
      match_status: "suggested"
    });
    return seeded;
  }

  test("a Confirm sent after another grader's Skip changes nothing and says so; after a refresh it confirms", async ({
    page
  }) => {
    test.setTimeout(150_000);
    const { course, instructor, alice, assignment, batchId } = await suggestedAlice("stale confirm");
    const grader = await createUserInClass({ role: "grader", class_id: course.id });
    const graderClient = await createAuthenticatedClient(grader);
    const { id } = await scannedRow(batchId, 0);

    // The first grader's screen: exam #1 suggested for Alice.
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    const row = examRow(page, 1);
    await expect(row.getByText("suggested")).toBeVisible();
    await expectRosterSelection(page, 1, "Alice Smith");

    // A second grader skips it, the way Skip writes: only over the exam as that grader saw it.
    const { data: skipped, error: skipErr } = await graderClient
      .from("exam_scanned_submissions")
      .update({ match_status: "skipped" })
      .eq("id", id)
      .eq("match_status", "suggested")
      .eq("matched_profile_id", alice.private_profile_id!)
      .select("id");
    expect(skipErr).toBeNull();
    expect(skipped).toHaveLength(1);

    // The first grader confirms from the screen that still says suggested.
    const write = page.waitForResponse((r) => isConfirmWrite(r.url(), r.request().method()));
    await row.getByRole("button", { name: "Confirm" }).click();
    await write;
    expect(await scannedRow(batchId, 0), "the second grader's Skip stands").toMatchObject({
      matched_profile_id: alice.private_profile_id,
      match_status: "skipped"
    });
    await expect(toast(page, CONFLICT)).toHaveCount(1);
    // The table reloads on its own and shows the Skip.
    await expect(row.getByText("skipped", { exact: true })).toBeVisible();

    // Refreshed and seeing the Skip, the grader confirms Alice deliberately.
    await page.reload();
    await expect(examRow(page, 1).getByText("skipped", { exact: true })).toBeVisible();
    // The reload loads the roster again.
    await expectRosterSelection(page, 1, "Alice Smith");
    const deliberate = page.waitForResponse((r) => isConfirmWrite(r.url(), r.request().method()));
    await examRow(page, 1).getByRole("button", { name: "Confirm" }).click();
    expect(await (await deliberate).json()).toHaveLength(1);
    await expect(examRow(page, 1).getByText("confirmed", { exact: true })).toBeVisible();
    expect(await scannedRow(batchId, 0)).toMatchObject({
      matched_profile_id: alice.private_profile_id,
      match_status: "confirmed"
    });
    await expect(toast(page, CONFLICT)).toHaveCount(0);
  });

  test("a second Confirm from the same screen, sent after the first committed, is not reported as a conflict", async ({
    page
  }) => {
    test.setTimeout(150_000);
    const { course, instructor, alice, assignment, batchId } = await suggestedAlice("double confirm");
    await loginAsUser(page, instructor, course, true, { navigateTo: false });
    await page.goto(`/course/${course.id}/manage/assignments/${assignment.id}/exam/scans`);
    const row = examRow(page, 1);
    await expect(row.getByText("suggested")).toBeVisible();
    await expectRosterSelection(page, 1, "Alice Smith");

    // The first write reaches the database and commits, but its response is held, so the page has
    // not reloaded and a second click still acts on the row as shown (suggested).
    let firstCommitted!: () => void;
    const committed = new Promise<void>((r) => (firstCommitted = r));
    let releaseFirst!: () => void;
    const released = new Promise<void>((r) => (releaseFirst = r));
    const writes: { url: string; status: number; rows: number }[] = [];
    await page.route("**/rest/v1/exam_scanned_submissions*", async (route) => {
      if (!isConfirmWrite(route.request().url(), route.request().method())) return route.fallback();
      const n = writes.length + 1;
      const response = await route.fetch();
      const body = await response.json();
      writes.push({ url: route.request().url(), status: response.status(), rows: body.length });
      if (n === 1) {
        firstCommitted();
        await released;
      } else releaseFirst();
      await route.fulfill({ response, json: body });
    });

    await row.getByRole("button", { name: "Confirm" }).click();
    await committed;
    expect((await scannedRow(batchId, 0)).match_status).toBe("confirmed");
    // Same screen: the first response has not arrived, so the button and the row it reads are unchanged.
    await row.getByRole("button", { name: "Confirm" }).click();

    await expect.poll(() => writes.length).toBe(2);
    // Both writes carry the status as shown: the second click did not see the first one's result.
    for (const w of writes)
      expect(w.url, "each write is conditioned on the shown status").toMatch(/match_status=[^&]*suggested/);
    expect(writes.map((w) => [w.status, w.rows])).toEqual([
      [200, 1],
      [200, 1]
    ]);
    await expect(row.getByText("confirmed", { exact: true })).toBeVisible();
    expect(await scannedRow(batchId, 0)).toMatchObject({
      matched_profile_id: alice.private_profile_id,
      match_status: "confirmed"
    });
    // Both settled and the table reloaded; neither reported a conflict.
    await page.waitForTimeout(500);
    await expect(toast(page, CONFLICT)).toHaveCount(0);
  });
});
