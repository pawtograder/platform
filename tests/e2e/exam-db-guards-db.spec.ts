/**
 * Database & RLS guards for Paper Exams (#1422, #1074, #1423):
 *
 *   - #1422: enqueue_exam_process_batch, enqueue_exam_finalize, and
 *     enqueue_exam_template_extraction refuse whenever the class's `exams` feature flag is not
 *     effectively enabled (matching courseFeatureEffectiveEnabled(features, 'exams', false)).
 *   - #1074 (ADR 0003 C + B + F): public.exam_question_regions revokes all non-SELECT table
 *     privileges (including TRUNCATE) from authenticated, anon, and service_role; enforces
 *     immutability once the assignment has submissions via trigger (even for postgres / future
 *     SECURITY DEFINER callers); and enforces normalized 0..1 coordinates and 1..exams.num_pages.
 *   - #1423: public.exam_scan_batches.status_changed_at records stage-entry time, resets whenever
 *     status changes, and stays put on non-status / same-status updates so stuck-batch queries
 *     measure time in the active stage rather than total batch age.
 *
 * Needs the disposable-database variables courseGeminiKeyDb.ts checks (CI's e2e-local sets them).
 */
import { expect, test } from "@playwright/test";
import type { Client } from "pg";
import { addDays } from "date-fns";
import { beginAsUser, privilegedClient, withPrivileged } from "./courseGeminiKeyDb";
import { createAuthenticatedClient, createClass, createUserInClass, insertAssignment, supabase } from "./TestingUtils";

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

const EXAMS_DISABLED_RE = /Paper exams are not enabled for this course/;
const STAFF_ONLY_RE = /Access denied: staff only/;
const REGIONS_LOCKED_RE = /exam question regions can no longer be changed/;

type PgError = Error & { code?: string };

async function expectPgError(fn: () => Promise<unknown>): Promise<PgError> {
  try {
    await fn();
  } catch (err) {
    return err as PgError;
  }
  throw new Error("Expected Postgres query to fail, but it succeeded");
}

async function setRawFeatures(client: Client, classId: number, featuresSql: string): Promise<void> {
  await client.query(`UPDATE public.classes SET features = ${featuresSql} WHERE id = $1`, [classId]);
}

async function queueCountForClass(client: Client, classId: number): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (
       SELECT message FROM pgmq.q_exam_processing UNION ALL SELECT message FROM pgmq.a_exam_processing
     ) m
     WHERE m.message->>'class_id' = $1::text`,
    [classId]
  );
  return rows[0].n;
}

async function seedExamWithBatchAndTemplate() {
  const course = await createClass({ name: "Exam DB guards" });
  const instructor = await createUserInClass({ role: "instructor", class_id: course.id });
  const grader = await createUserInClass({ role: "grader", class_id: course.id });
  const student = await createUserInClass({ role: "student", class_id: course.id, name: "Guard Student" });
  const assignment = await insertAssignment({
    class_id: course.id,
    name: "DB Guards Midterm",
    assignment_type: "exam",
    due_date: addDays(new Date(), 7).toISOString()
  });

  const { data: examId, error: examErr } = await supabase.rpc("exam_create", {
    p_assignment_id: assignment.id,
    p_source_type: "pdf",
    p_num_pages: 2
  });
  expect(examErr).toBeNull();

  // Template pages (for enqueue_exam_template_extraction)
  for (const p of [1, 2]) {
    const path = `classes/${course.id}/exams/${examId}/template/page-${p}.png`;
    const up = await supabase.storage.from("exam-templates").upload(path, PNG_1x1, {
      contentType: "image/png",
      upsert: true
    });
    expect(up.error).toBeNull();
    const { error: tpErr } = await supabase.from("exam_template_pages").insert({
      class_id: course.id,
      exam_id: examId as number,
      page_number: p,
      image_path: path,
      width: 1000,
      height: 1400
    });
    expect(tpErr).toBeNull();
  }

  // Uploaded batch with 2 persisted scan pages (for enqueue_exam_process_batch)
  const { data: uploadedBatch, error: ubErr } = await supabase
    .from("exam_scan_batches")
    .insert({ class_id: course.id, exam_id: examId as number, total_pages: 2, pages_per_exam: 2, status: "uploaded" })
    .select("id")
    .single();
  expect(ubErr).toBeNull();
  for (const idx of [0, 1]) {
    const path = `classes/${course.id}/exams/${examId}/batches/${uploadedBatch!.id}/page-${idx}.png`;
    const up = await supabase.storage.from("exam-scans").upload(path, PNG_1x1, { contentType: "image/png" });
    expect(up.error).toBeNull();
    const { error: spErr } = await supabase.from("exam_scan_pages").insert({
      class_id: course.id,
      exam_id: examId as number,
      batch_id: uploadedBatch!.id,
      page_index: idx,
      image_path: path,
      width: 1000,
      height: 1400
    });
    expect(spErr).toBeNull();
  }

  // Review batch with 1 confirmed scanned submission (for enqueue_exam_finalize)
  const { data: reviewBatch, error: rbErr } = await supabase
    .from("exam_scan_batches")
    .insert({ class_id: course.id, exam_id: examId as number, total_pages: 2, pages_per_exam: 2, status: "review" })
    .select("id")
    .single();
  expect(rbErr).toBeNull();
  const { error: ssErr } = await supabase.from("exam_scanned_submissions").insert({
    class_id: course.id,
    exam_id: examId as number,
    batch_id: reviewBatch!.id,
    exam_index: 0,
    matched_profile_id: student.private_profile_id,
    match_status: "confirmed"
  });
  expect(ssErr).toBeNull();

  return {
    course,
    instructor,
    grader,
    student,
    assignment,
    examId: examId as number,
    uploadedBatchId: uploadedBatch!.id,
    reviewBatchId: reviewBatch!.id
  };
}

test.describe("#1422: Turning the exams flag off stops all exam enqueue RPCs", () => {
  const disabledStates: Array<{ label: string; sql: string }> = [
    { label: "NULL features", sql: "NULL" },
    { label: "empty array", sql: "'[]'::jsonb" },
    { label: "exams explicitly false", sql: `'[{"name":"exams","enabled":false}]'::jsonb` },
    { label: "malformed string 'true'", sql: `'[{"name":"exams","enabled":"true"}]'::jsonb` },
    { label: "non-array jsonb object", sql: `'{"exams":true}'::jsonb` },
    {
      label: "first matching entry malformed, second true (first entry wins)",
      sql: `'[{"name":"exams","enabled":"true"},{"name":"exams","enabled":true}]'::jsonb`
    }
  ];

  test("refuses staff and service_role calls for every disabled/malformed feature value without queuing", async () => {
    const fx = await seedExamWithBatchAndTemplate();
    const graderClient = await createAuthenticatedClient(fx.grader);
    const studentClient = await createAuthenticatedClient(fx.student);

    await withPrivileged(async (db) => {
      for (const state of disabledStates) {
        await setRawFeatures(db, fx.course.id, state.sql);

        // Staff (authenticated) calls are all refused
        const procStaff = await graderClient.rpc("enqueue_exam_process_batch", { p_batch_id: fx.uploadedBatchId });
        expect(procStaff.error?.code, state.label).toBe("P0001");
        expect(procStaff.error?.message, state.label).toMatch(EXAMS_DISABLED_RE);

        const finStaff = await graderClient.rpc("enqueue_exam_finalize", { p_batch_id: fx.reviewBatchId });
        expect(finStaff.error?.code, state.label).toBe("P0001");
        expect(finStaff.error?.message, state.label).toMatch(EXAMS_DISABLED_RE);

        const extStaff = await graderClient.rpc("enqueue_exam_template_extraction", { p_exam_id: fx.examId });
        expect(extStaff.error?.code, state.label).toBe("P0001");
        expect(extStaff.error?.message, state.label).toMatch(EXAMS_DISABLED_RE);

        // service_role calls are also refused
        const procSrv = await supabase.rpc("enqueue_exam_process_batch", { p_batch_id: fx.uploadedBatchId });
        expect(procSrv.error?.message, state.label).toMatch(EXAMS_DISABLED_RE);

        const finSrv = await supabase.rpc("enqueue_exam_finalize", { p_batch_id: fx.reviewBatchId });
        expect(finSrv.error?.message, state.label).toMatch(EXAMS_DISABLED_RE);

        const extSrv = await supabase.rpc("enqueue_exam_template_extraction", { p_exam_id: fx.examId });
        expect(extSrv.error?.message, state.label).toMatch(EXAMS_DISABLED_RE);
      }

      // Non-staff gets staff-only error rather than feature-flag state
      await setRawFeatures(db, fx.course.id, "NULL");
      for (const res of [
        await studentClient.rpc("enqueue_exam_process_batch", { p_batch_id: fx.uploadedBatchId }),
        await studentClient.rpc("enqueue_exam_finalize", { p_batch_id: fx.reviewBatchId }),
        await studentClient.rpc("enqueue_exam_template_extraction", { p_exam_id: fx.examId })
      ]) {
        expect(res.error?.message).toMatch(STAFF_ONLY_RE);
      }

      // Zero messages queued, zero extraction jobs created, batch statuses untouched
      expect(await queueCountForClass(db, fx.course.id)).toBe(0);
      const { rows: jobs } = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.exam_template_extraction_jobs WHERE exam_id = $1",
        [fx.examId]
      );
      expect(jobs[0].n).toBe(0);
      const { rows: batches } = await db.query<{ id: string; status: string }>(
        "SELECT id, status FROM public.exam_scan_batches WHERE id = ANY($1::bigint[]) ORDER BY id",
        [[fx.uploadedBatchId, fx.reviewBatchId]]
      );
      expect(batches.map((b) => ({ id: Number(b.id), status: b.status }))).toEqual([
        { id: fx.uploadedBatchId, status: "uploaded" },
        { id: fx.reviewBatchId, status: "review" }
      ]);
    });
  });

  test("toggling exams from true to false immediately stops all three RPCs", async () => {
    const fx = await seedExamWithBatchAndTemplate();
    const graderClient = await createAuthenticatedClient(fx.grader);

    const { error: onErr } = await supabase.rpc("merge_class_feature_as_service_role", {
      p_class_id: fx.course.id,
      p_name: "exams",
      p_enabled: true
    });
    expect(onErr).toBeNull();

    // With flag ON, all 3 RPCs succeed (run in rolled-back tx so the worker never sees them)
    const db = await privilegedClient();
    try {
      await beginAsUser(db, fx.grader.user_id);
      const proc = await db.query<{ n: number }>("SELECT public.enqueue_exam_process_batch($1) AS n", [
        fx.uploadedBatchId
      ]);
      expect(proc.rows[0].n).toBe(2);
      const fin = await db.query<{ n: number }>("SELECT public.enqueue_exam_finalize($1) AS n", [fx.reviewBatchId]);
      expect(fin.rows[0].n).toBe(1);
      const ext = await db.query<{ id: string }>("SELECT public.enqueue_exam_template_extraction($1) AS id", [
        fx.examId
      ]);
      expect(Number(ext.rows[0].id)).toBeGreaterThan(0);
      await db.query("ROLLBACK");
    } finally {
      await db.end();
    }

    // Rollback: flip exams back OFF
    const { error: offErr } = await supabase.rpc("merge_class_feature_as_service_role", {
      p_class_id: fx.course.id,
      p_name: "exams",
      p_enabled: false
    });
    expect(offErr).toBeNull();

    for (const res of [
      await graderClient.rpc("enqueue_exam_process_batch", { p_batch_id: fx.uploadedBatchId }),
      await graderClient.rpc("enqueue_exam_finalize", { p_batch_id: fx.reviewBatchId }),
      await graderClient.rpc("enqueue_exam_template_extraction", { p_exam_id: fx.examId })
    ]) {
      expect(res.error?.message).toMatch(EXAMS_DISABLED_RE);
    }
  });

  test("enqueue_exam_template_extraction has a single (bigint, bigint[]) overload that 1-arg RPC calls resolve to", async () => {
    const fx = await seedExamWithBatchAndTemplate();
    const graderClient = await createAuthenticatedClient(fx.grader);

    await withPrivileged(async (db) => {
      // Exactly one overload, so PostgREST `{ p_exam_id }` calls never hit "function is not unique".
      const { rows: overloads } = await db.query<{ args: string }>(
        `SELECT pg_get_function_identity_arguments(p.oid) AS args
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname = 'enqueue_exam_template_extraction'`
      );
      expect(overloads.map((o) => o.args)).toEqual(["p_exam_id bigint, p_expected_template_page_ids bigint[]"]);

      // Flag off: the 1-arg call resolves (no PGRST203 ambiguity) and hits the feature gate.
      await setRawFeatures(db, fx.course.id, `'[{"name":"exams","enabled":false}]'::jsonb`);
      const oneArg = await graderClient.rpc("enqueue_exam_template_extraction", { p_exam_id: fx.examId });
      expect(oneArg.error?.code).not.toBe("PGRST203");
      expect(oneArg.error?.code).toBe("P0001");
      expect(oneArg.error?.message).toMatch(EXAMS_DISABLED_RE);

      // The feature gate runs before the #1474 stale-editor check.
      const twoArg = await graderClient.rpc("enqueue_exam_template_extraction", {
        p_exam_id: fx.examId,
        p_expected_template_page_ids: [-1]
      });
      expect(twoArg.error?.message).toMatch(EXAMS_DISABLED_RE);

      expect(await queueCountForClass(db, fx.course.id)).toBe(0);
      const { rows: jobs } = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.exam_template_extraction_jobs WHERE exam_id = $1",
        [fx.examId]
      );
      expect(jobs[0].n).toBe(0);
    });

    // Flag on: the 1-arg call succeeds and records the template page snapshot (rolled back so the
    // worker never sees the job).
    const db = await privilegedClient();
    try {
      await setRawFeatures(db, fx.course.id, `'[{"name":"exams","enabled":true}]'::jsonb`);
      await beginAsUser(db, fx.grader.user_id);
      const ext = await db.query<{ id: string }>("SELECT public.enqueue_exam_template_extraction($1) AS id", [
        fx.examId
      ]);
      const { rows } = await db.query<{ n: number }>(
        "SELECT cardinality(template_page_ids)::int AS n FROM public.exam_template_extraction_jobs WHERE id = $1",
        [ext.rows[0].id]
      );
      expect(rows[0].n).toBe(2);
      await db.query("ROLLBACK");
    } finally {
      await db.end();
    }
  });
});

test.describe("#1074: exam_question_regions write lock, submission immutability, and bounds (ADR 0003)", () => {
  test("revokes direct INSERT/UPDATE/DELETE/TRUNCATE from authenticated and service_role while keeping SELECT", async () => {
    const fx = await seedExamWithBatchAndTemplate();
    const instructorClient = await createAuthenticatedClient(fx.instructor);
    const graderClient = await createAuthenticatedClient(fx.grader);

    // Legitimate write via SECURITY DEFINER RPC works on a draft exam
    const { error: upsertErr } = await instructorClient.rpc("exam_upsert_questions_and_regions", {
      p_exam_id: fx.examId,
      p_questions: [{ client_id: "q1", level: 1, ordinal: 0, label: "Q1", answer_type: "free_text", points: 10 }],
      p_regions: [
        { question_client_id: null, kind: "name", page_number: 1, x: 0.1, y: 0.05, width: 0.4, height: 0.05 },
        { question_client_id: "q1", kind: "answer", page_number: 1, x: 0.1, y: 0.3, width: 0.8, height: 0.2 }
      ]
    });
    expect(upsertErr).toBeNull();

    // SELECT works for instructor, grader, and service_role
    const selInst = await instructorClient.from("exam_question_regions").select("id, kind").eq("exam_id", fx.examId);
    expect(selInst.error).toBeNull();
    expect(selInst.data).toHaveLength(2);

    const selGrader = await graderClient.from("exam_question_regions").select("id, kind").eq("exam_id", fx.examId);
    expect(selGrader.error).toBeNull();
    expect(selGrader.data).toHaveLength(2);

    const selSrv = await supabase.from("exam_question_regions").select("id, kind").eq("exam_id", fx.examId);
    expect(selSrv.error).toBeNull();
    expect(selSrv.data).toHaveLength(2);

    const regionId = selSrv.data![0].id;

    // Direct INSERT, UPDATE, DELETE via PostgREST fail with 42501 for BOTH authenticated and service_role
    for (const client of [instructorClient, supabase]) {
      const ins = await client.from("exam_question_regions").insert({
        class_id: fx.course.id,
        exam_id: fx.examId,
        kind: "student_id",
        page_number: 1,
        x: 0.5,
        y: 0.05,
        width: 0.3,
        height: 0.05
      });
      expect(ins.error?.code).toBe("42501");

      const upd = await client.from("exam_question_regions").update({ x: 0.42 }).eq("id", regionId);
      expect(upd.error?.code).toBe("42501");

      const del = await client.from("exam_question_regions").delete().eq("id", regionId);
      expect(del.error?.code).toBe("42501");
    }

    // TRUNCATE is also revoked from authenticated and service_role (ADR 0003 Part C)
    await withPrivileged(async (db) => {
      for (const role of ["authenticated", "service_role"] as const) {
        await db.query("BEGIN");
        try {
          await db.query(`SET LOCAL ROLE ${role}`);
          const err = await expectPgError(() => db.query("TRUNCATE public.exam_question_regions"));
          expect(err.code).toBe("42501");
        } finally {
          await db.query("ROLLBACK");
        }
      }
    });
  });

  test("trigger blocks INSERT, UPDATE, and DELETE once the assignment has a submission even for postgres", async () => {
    const fx = await seedExamWithBatchAndTemplate();

    const { error: upsertErr } = await supabase.rpc("exam_upsert_questions_and_regions", {
      p_exam_id: fx.examId,
      p_questions: [{ client_id: "q1", level: 1, ordinal: 0, label: "Q1", answer_type: "free_text", points: 10 }],
      p_regions: [
        { question_client_id: null, kind: "name", page_number: 1, x: 0.1, y: 0.05, width: 0.4, height: 0.05 },
        { question_client_id: "q1", kind: "answer", page_number: 1, x: 0.1, y: 0.3, width: 0.8, height: 0.2 }
      ]
    });
    expect(upsertErr).toBeNull();

    const { data: regions } = await supabase.from("exam_question_regions").select("id").eq("exam_id", fx.examId);
    expect(regions).toHaveLength(2);
    const regionId = regions![0].id;

    // Create a student submission for this exam assignment
    const { error: subErr } = await supabase.from("submissions").insert({
      assignment_id: fx.assignment.id,
      profile_id: fx.student.private_profile_id,
      class_id: fx.course.id,
      sha: "exam",
      repository: "exam-scan/test-1074",
      run_attempt: 0,
      run_number: 1,
      is_active: true,
      submitted_via: "manual"
    });
    expect(subErr).toBeNull();

    // RPC refuses
    const rpcRes = await supabase.rpc("exam_upsert_questions_and_regions", {
      p_exam_id: fx.examId,
      p_questions: [],
      p_regions: []
    });
    expect(rpcRes.error?.message).toMatch(/already has 1 submission/);

    // Direct postgres INSERT, UPDATE, DELETE all hit trg_exam_question_regions_guard (ADR 0003 Part B)
    await withPrivileged(async (db) => {
      const insErr = await expectPgError(() =>
        db.query(
          `INSERT INTO public.exam_question_regions
             (class_id, exam_id, kind, page_number, x, y, width, height)
           VALUES ($1, $2, 'student_id', 1, 0.5, 0.05, 0.3, 0.05)`,
          [fx.course.id, fx.examId]
        )
      );
      expect(insErr.code).toBe("23514");
      expect(insErr.message).toMatch(REGIONS_LOCKED_RE);

      const updErr = await expectPgError(() =>
        db.query("UPDATE public.exam_question_regions SET x = 0.42 WHERE id = $1", [regionId])
      );
      expect(updErr.code).toBe("23514");
      expect(updErr.message).toMatch(REGIONS_LOCKED_RE);

      const delErr = await expectPgError(() =>
        db.query("DELETE FROM public.exam_question_regions WHERE id = $1", [regionId])
      );
      expect(delErr.code).toBe("23514");
      expect(delErr.message).toMatch(REGIONS_LOCKED_RE);

      // Deleting the parent exam row cannot bypass region immutability via ON DELETE CASCADE
      const delExamErr = await expectPgError(() => db.query("DELETE FROM public.exams WHERE id = $1", [fx.examId]));
      expect(delExamErr.code).toBe("23514");
      expect(delExamErr.message).toMatch(/exam cannot be deleted/);

      // Reducing num_pages below existing regions is also refused once submissions exist (direct
      // UPDATE exercises trg_exams_guard_regions directly; exam_create checks submissions earlier)
      const shrinkErr = await expectPgError(() =>
        db.query("UPDATE public.exams SET num_pages = 0 WHERE id = $1", [fx.examId])
      );
      expect(shrinkErr.code).toBe("23514");
      expect(shrinkErr.message).toMatch(/page count cannot be reduced below existing regions/);
    });

    // Instructor cannot delete, shrink num_pages, or reassign the parent exam row via RLS either
    const instructorClient = await createAuthenticatedClient(fx.instructor);
    const { error: instDelExamErr } = await instructorClient.from("exams").delete().eq("id", fx.examId);
    expect(instDelExamErr?.code).toBe("23514");

    const { error: instShrinkErr } = await instructorClient.from("exams").update({ num_pages: 0 }).eq("id", fx.examId);
    expect(instShrinkErr?.code).toBe("23514");

    const otherDraft = await insertAssignment({
      class_id: fx.course.id,
      name: "Other draft exam",
      assignment_type: "exam",
      due_date: addDays(new Date(), 7).toISOString()
    });
    const { error: instReassignErr } = await instructorClient
      .from("exams")
      .update({ assignment_id: otherDraft.id })
      .eq("id", fx.examId);
    expect(instReassignErr?.code).toBe("23514");
    expect(instReassignErr?.message).toMatch(/cannot be reassigned to a different assignment/);

    // Real assignment teardown (delete_assignment_with_all_data) deletes submissions before
    // assignments, so it still cascades cleanly through exams -> exam_question_regions.
    await withPrivileged(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SELECT public.delete_assignment_with_all_data($1, $2, false)", [
          fx.assignment.id,
          fx.course.id
        ]);
        const { rows } = await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.exam_question_regions WHERE exam_id = $1",
          [fx.examId]
        );
        expect(rows[0].n).toBe(0);
      } finally {
        await db.query("ROLLBACK");
      }
    });
  });

  test("rejects out-of-bounds coordinates and invalid page numbers, accepts valid bounds, and allows draft cascade delete", async () => {
    const fx = await seedExamWithBatchAndTemplate();

    const invalidRegions = [
      {
        label: "issue #1074 repro (page 99, x=-5, width=50, height=-0.3)",
        page_number: 99,
        x: -5,
        y: 2.5,
        width: 50,
        height: -0.3
      },
      { label: "page_number = 0", page_number: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      { label: "page_number = -1", page_number: -1, x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      {
        label: "page_number > exams.num_pages (3 on 2-page exam)",
        page_number: 3,
        x: 0.1,
        y: 0.1,
        width: 0.2,
        height: 0.2
      },
      { label: "negative x", page_number: 1, x: -0.01, y: 0.1, width: 0.2, height: 0.2 },
      { label: "negative y", page_number: 1, x: 0.1, y: -0.01, width: 0.2, height: 0.2 },
      { label: "zero width", page_number: 1, x: 0.1, y: 0.1, width: 0, height: 0.2 },
      { label: "zero height", page_number: 1, x: 0.1, y: 0.1, width: 0.2, height: 0 },
      { label: "x + width > 1", page_number: 1, x: 0.6, y: 0.1, width: 0.5, height: 0.2 },
      { label: "y + height > 1", page_number: 1, x: 0.1, y: 0.6, width: 0.2, height: 0.5 }
    ];

    for (const bad of invalidRegions) {
      const { error } = await supabase.rpc("exam_upsert_questions_and_regions", {
        p_exam_id: fx.examId,
        p_questions: [],
        p_regions: [
          {
            question_client_id: null,
            kind: "name",
            page_number: bad.page_number,
            x: bad.x,
            y: bad.y,
            width: bad.width,
            height: bad.height
          }
        ]
      });
      expect(error, bad.label).not.toBeNull();
      expect(error?.code, bad.label).toBe("23514");
    }

    // NaN coordinate is also rejected by the CHECK constraint
    await withPrivileged(async (db) => {
      const nanErr = await expectPgError(() =>
        db.query(
          `INSERT INTO public.exam_question_regions
             (class_id, exam_id, kind, page_number, x, y, width, height)
           VALUES ($1, $2, 'name', 1, 'NaN'::numeric, 0.1, 0.2, 0.2)`,
          [fx.course.id, fx.examId]
        )
      );
      expect(nanErr.code).toBe("23514");
    });

    // Valid full-page, interior, and edge-aligned JS float-subtraction regions (e.g. 1 - 0.18 =
    // 0.8200000000000001) on pages 1 and 2 succeed; float dust is snapped to exact <= 1.
    const { error: okErr } = await supabase.rpc("exam_upsert_questions_and_regions", {
      p_exam_id: fx.examId,
      p_questions: [{ client_id: "q1", level: 1, ordinal: 0, label: "Q1", answer_type: "free_text", points: 5 }],
      p_regions: [
        { question_client_id: null, kind: "name", page_number: 1, x: 0, y: 0, width: 1, height: 1 },
        {
          question_client_id: null,
          kind: "student_id",
          page_number: 1,
          x: 0.18,
          y: 0.57,
          width: 1 - 0.18,
          height: 1 - 0.57
        },
        { question_client_id: "q1", kind: "answer", page_number: 2, x: 0.1, y: 0.2, width: 0.8, height: 0.3 }
      ]
    });
    expect(okErr).toBeNull();

    // Replacing a 2-page draft template with a 1-page PDF prunes now-out-of-range page-2 regions
    // while preserving page-1 regions, so the invariant 1 <= page_number <= num_pages always holds.
    await withPrivileged(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("UPDATE public.exams SET num_pages = 1 WHERE id = $1", [fx.examId]);
        const { rows } = await db.query<{ page_number: number }>(
          "SELECT page_number FROM public.exam_question_regions WHERE exam_id = $1 ORDER BY page_number",
          [fx.examId]
        );
        expect(rows.map((r) => r.page_number)).toEqual([1, 1]);
      } finally {
        await db.query("ROLLBACK");
      }
    });

    // Deleting a draft assignment (0 submissions) via the real assignment-delete path cascades
    // cleanly through exams -> exam_question_regions.
    await withPrivileged(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SELECT public.delete_assignment_with_all_data($1, $2, false)", [
          fx.assignment.id,
          fx.course.id
        ]);
        const { rows } = await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.exam_question_regions WHERE exam_id = $1",
          [fx.examId]
        );
        expect(rows[0].n).toBe(0);
      } finally {
        await db.query("ROLLBACK");
      }
    });
  });
});

test.describe("#1423: exam_scan_batches.status_changed_at tracks stage-entry time", () => {
  test("updates on status transitions, stays unchanged on non-status writes, and powers the stuck-batch query", async () => {
    const fx = await seedExamWithBatchAndTemplate();

    await withPrivileged(async (db) => {
      // Newly inserted rows start with a non-null status_changed_at
      const { rows: initial } = await db.query<{ created_at: Date; status_changed_at: Date }>(
        "SELECT created_at, status_changed_at FROM public.exam_scan_batches WHERE id = $1",
        [fx.reviewBatchId]
      );
      expect(initial[0].status_changed_at).toBeInstanceOf(Date);

      // Simulate a batch created 3 days ago that sat in 'review' for 3 days
      await db.query(
        `UPDATE public.exam_scan_batches
            SET created_at = now() - interval '3 days',
                status_changed_at = now() - interval '3 days'
          WHERE id = $1`,
        [fx.reviewBatchId]
      );

      // Updating a non-status column (error) or writing the same status MUST NOT move status_changed_at
      const { rows: beforeNoOp } = await db.query<{ status_changed_at: Date }>(
        "SELECT status_changed_at FROM public.exam_scan_batches WHERE id = $1",
        [fx.reviewBatchId]
      );
      await db.query("UPDATE public.exam_scan_batches SET error = 'transient note', status = 'review' WHERE id = $1", [
        fx.reviewBatchId
      ]);
      const { rows: afterNoOp } = await db.query<{ status_changed_at: Date }>(
        "SELECT status_changed_at FROM public.exam_scan_batches WHERE id = $1",
        [fx.reviewBatchId]
      );
      expect(afterNoOp[0].status_changed_at.getTime()).toBe(beforeNoOp[0].status_changed_at.getTime());

      // Moving review -> finalizing MUST reset status_changed_at to now(), even though created_at is 3 days old
      await db.query("UPDATE public.exam_scan_batches SET status = 'finalizing' WHERE id = $1", [fx.reviewBatchId]);
      const { rows: afterFinalize } = await db.query<{
        status: string;
        age_sec: number;
        stage_sec: number;
      }>(
        `SELECT status,
                extract(epoch from (now() - created_at))::float AS age_sec,
                extract(epoch from (now() - status_changed_at))::float AS stage_sec
           FROM public.exam_scan_batches WHERE id = $1`,
        [fx.reviewBatchId]
      );
      expect(afterFinalize[0].status).toBe("finalizing");
      expect(afterFinalize[0].age_sec).toBeGreaterThan(2 * 86_400);
      expect(afterFinalize[0].stage_sec).toBeLessThan(60);

      // Simulate a second batch genuinely stuck in 'ocr' for 3 hours
      await db.query(
        `UPDATE public.exam_scan_batches
            SET status = 'ocr'
          WHERE id = $1`,
        [fx.uploadedBatchId]
      );
      await db.query(
        `UPDATE public.exam_scan_batches
            SET status_changed_at = now() - interval '3 hours'
          WHERE id = $1`,
        [fx.uploadedBatchId]
      );

      // The playbook's stuck-batch query matches ONLY the 3h-in-ocr batch, NOT the freshly-finalizing 3d-old batch
      const { rows: stuck } = await db.query<{ id: string }>(
        `SELECT id
           FROM public.exam_scan_batches
          WHERE id = ANY($1::bigint[])
            AND status IN ('uploaded', 'ocr', 'matching', 'finalizing')
            AND status_changed_at < now() - interval '2 hours'`,
        [[fx.uploadedBatchId, fx.reviewBatchId]]
      );
      expect(stuck.map((r) => Number(r.id))).toEqual([fx.uploadedBatchId]);

      // Authenticated staff cannot spoof status_changed_at into the future on UPDATE or INSERT
      const graderClient = await createAuthenticatedClient(fx.grader);
      const futureIso = addDays(new Date(), 30).toISOString();
      const { error: spoofUpdErr } = await graderClient
        .from("exam_scan_batches")
        .update({ status_changed_at: futureIso })
        .eq("id", fx.uploadedBatchId);
      expect(spoofUpdErr).toBeNull();
      const { rows: afterSpoofUpd } = await db.query<{ stage_sec: number }>(
        `SELECT extract(epoch from (now() - status_changed_at))::float AS stage_sec
           FROM public.exam_scan_batches WHERE id = $1`,
        [fx.uploadedBatchId]
      );
      // Still ~3 hours old (old.status_changed_at preserved, not moved into the future)
      expect(afterSpoofUpd[0].stage_sec).toBeGreaterThan(2 * 3600);

      const { data: spoofIns, error: spoofInsErr } = await graderClient
        .from("exam_scan_batches")
        .insert({
          class_id: fx.course.id,
          exam_id: fx.examId,
          total_pages: 0,
          pages_per_exam: 2,
          status: "uploaded",
          status_changed_at: futureIso
        })
        .select("id")
        .single();
      expect(spoofInsErr).toBeNull();
      const { rows: afterSpoofIns } = await db.query<{ stage_sec: number }>(
        `SELECT abs(extract(epoch from (now() - status_changed_at)))::float AS stage_sec
           FROM public.exam_scan_batches WHERE id = $1`,
        [spoofIns!.id]
      );
      expect(afterSpoofIns[0].stage_sec).toBeLessThan(60);
    });
  });
});
