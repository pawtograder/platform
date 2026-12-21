/**
 * One Auto-extract run per exam, and no exam locked out by a run that died (#1445).
 *
 * Auto-extract moved off the HTTP request onto the exam_processing queue, because Kong cut the
 * request off at 60s and the instructor got a bare 504. Two rules decide whether that is safe to
 * leave in staff hands, and both live in the database rather than the UI, so a double-click, a
 * second tab or a direct RPC call all hit them:
 *
 *   - a second request while one is running joins the run instead of starting another, because
 *     every extra run is another paid Gemini call;
 *   - a job whose worker died does not hold the exam forever.
 *
 * These are database-level tests, like exam-finalize-match-race-db.spec.ts: no browser, no worker.
 * Each runs in a transaction that is rolled back, so the suite leaves no rows behind.
 */
import { test, expect } from "@playwright/test";
import type { Client } from "pg";
import { withPrivileged } from "./courseGeminiKeyDb";

const CLASS_ID = 990_001;
const ASSIGNMENT_ID = 990_001;
const EXAM_ID = 990_001;

/** A class, an assignment and an exam with two template pages. */
async function seedExam(db: Client, opts: { pages: number }) {
  await db.query(
    `insert into public.classes (id, name, slug, features)
     values ($1, 'T1445', 't1445', '[{"name":"exams","enabled":true}]'::jsonb)`,
    [CLASS_ID]
  );
  await db.query(`insert into public.assignment_self_review_settings (id, class_id, enabled) values ($1, $1, false)`, [
    ASSIGNMENT_ID
  ]);
  await db.query(
    `insert into public.assignments
       (id, class_id, title, slug, release_date, due_date, total_points, max_late_tokens,
        group_config, allow_student_formed_groups, self_review_setting_id)
     values ($1, $2, 'T1445 exam', 't1445-exam', now(), now() + interval '7 days', 100, 0,
             'individual', false, $1)`,
    [ASSIGNMENT_ID, CLASS_ID]
  );
  await db.query(`insert into public.exams (id, class_id, assignment_id, num_pages) values ($1, $2, $3, $4)`, [
    EXAM_ID,
    CLASS_ID,
    ASSIGNMENT_ID,
    opts.pages
  ]);
  for (let p = 1; p <= opts.pages; p++) {
    await db.query(
      `insert into public.exam_template_pages (exam_id, class_id, page_number, image_path, width, height)
       values ($1, $2, $3, $4, 1224, 1584)`,
      [EXAM_ID, CLASS_ID, p, `classes/${CLASS_ID}/exams/${EXAM_ID}/template/p${p}.png`]
    );
  }
}

async function enqueue(db: Client, examId = EXAM_ID): Promise<number> {
  const { rows } = await db.query<{ id: string }>(`select public.enqueue_exam_template_extraction($1) as id`, [examId]);
  return Number(rows[0].id);
}

async function liveJobCount(db: Client): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `select count(*) as n from public.exam_template_extraction_jobs
      where exam_id = $1 and status in ('queued','running')`,
    [EXAM_ID]
  );
  return Number(rows[0].n);
}

/** Runs the body inside a transaction that is always rolled back. */
async function inRolledBackTx(fn: (db: Client) => Promise<void>) {
  await withPrivileged(async (db) => {
    await db.query("begin");
    try {
      await fn(db);
    } finally {
      await db.query("rollback");
    }
  });
}

test.describe("Auto-extract runs one at a time per exam (#1445)", () => {
  test("a second request joins the run instead of paying for another", async () => {
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 4 });

      const first = await enqueue(db);
      const second = await enqueue(db);

      expect(second).toBe(first);
      expect(await liveJobCount(db)).toBe(1);

      // One queue message, not two. This is the cost the rule exists to protect: each message is
      // a full set of Gemini calls over the template.
      const { rows } = await db.query<{ n: string }>(
        `select count(*) as n from pgmq.q_exam_processing
          where message->>'method' = 'extract_template'
            and (message->'args'->>'job_id')::bigint = $1`,
        [first]
      );
      expect(Number(rows[0].n)).toBe(1);
    });
  });

  test("the database refuses a second live job even when the RPC is bypassed", async () => {
    // The RPC checks before inserting, but a check and an insert in separate statements can be
    // raced by a concurrent transaction. The partial unique index is what actually holds.
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      await enqueue(db);

      await expect(
        db.query(`insert into public.exam_template_extraction_jobs (exam_id, class_id) values ($1, $2)`, [
          EXAM_ID,
          CLASS_ID
        ])
      ).rejects.toThrow(/duplicate key|unique/i);
    });
  });

  test("a finished run does not block the next one", async () => {
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const first = await enqueue(db);
      await db.query(
        `update public.exam_template_extraction_jobs set status='succeeded', finished_at=now() where id=$1`,
        [first]
      );

      const second = await enqueue(db);
      expect(second).not.toBe(first);
      expect(await liveJobCount(db)).toBe(1);
    });
  });
});

test.describe("A dead extraction does not lock the exam (#1445)", () => {
  test("a job past the stale window is failed and a new run starts", async () => {
    // What a crashed worker or a dead-lettered message leaves behind: a row stuck in 'running'
    // that nothing will ever finish. Without the reclaim, Auto-extract on this exam is over.
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const dead = await enqueue(db);
      await db.query(
        `update public.exam_template_extraction_jobs
            set status='running', created_at = now() - interval '11 minutes' where id=$1`,
        [dead]
      );

      const fresh = await enqueue(db);
      expect(fresh).not.toBe(dead);

      const { rows } = await db.query<{ status: string; error: string | null }>(
        `select status, error from public.exam_template_extraction_jobs where id=$1`,
        [dead]
      );
      expect(rows[0].status).toBe("failed");
      // The instructor has to be told why the run they were watching stopped.
      expect(rows[0].error).toBeTruthy();
    });
  });

  test("a job queued long ago but claimed recently is not killed", async () => {
    // The reclaim used to time from created_at. A job can sit queued behind other messages for
    // much longer than the stale window and only then be claimed, so created_at measured the
    // backlog rather than the silence. Failing a live job is the worse error of the two: the
    // partial unique index stops covering a failed row, so the next enqueue inserts a second job
    // and the exam gets two paid Gemini runs at once.
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const working = await enqueue(db);
      await db.query(
        `update public.exam_template_extraction_jobs
            set status='running',
                created_at = now() - interval '55 minutes',
                started_at = now() - interval '30 seconds'
          where id=$1`,
        [working]
      );

      expect(await enqueue(db)).toBe(working);
      const { rows } = await db.query<{ status: string }>(
        `select status from public.exam_template_extraction_jobs where id=$1`,
        [working]
      );
      expect(rows[0].status).toBe("running");
      expect(await liveJobCount(db)).toBe(1);
    });
  });

  test("a job released back to the queue keeps its clock and is not killed on created_at", async () => {
    // release() hands a job back for the dispatcher's retry. It used to clear started_at as it
    // did so, which sent the row's clock back to created_at: a job that had waited out a long
    // backlog before a recent claim was then reclaimed as stale while its own retry was still
    // pending, and the retry found no queued row and dropped the rest of the extraction.
    // Keeping started_at is what makes coalesce(started_at, created_at) mean "last sign of life"
    // on this path too, which is what the function's comment claims it means.
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const retrying = await enqueue(db);
      // Queued an hour ago, claimed a minute ago, then released: exactly what release() leaves.
      await db.query(
        `update public.exam_template_extraction_jobs
            set status='queued',
                created_at = now() - interval '60 minutes',
                started_at = now() - interval '1 minute'
          where id=$1`,
        [retrying]
      );

      expect(await enqueue(db)).toBe(retrying);
      const { rows } = await db.query<{ status: string }>(
        `select status from public.exam_template_extraction_jobs where id=$1`,
        [retrying]
      );
      expect(rows[0].status).toBe("queued");
      expect(await liveJobCount(db)).toBe(1);
    });
  });

  test("a queued job no worker ever claimed does expire on its own age", async () => {
    // The deliberate exception, stated in the migration's comment. started_at is null because
    // nothing ever claimed it, so there is no silence to measure. If its queue message was lost
    // nothing ever will claim it, and a queued row that never expires holds the partial unique
    // index and locks Auto-extract for the exam forever. Expiring on age is the only way back.
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const lost = await enqueue(db);
      await db.query(
        `update public.exam_template_extraction_jobs
            set status='queued',
                created_at = now() - interval '11 minutes',
                started_at = null
          where id=$1`,
        [lost]
      );

      expect(await enqueue(db)).not.toBe(lost);
      const { rows } = await db.query<{ status: string }>(
        `select status from public.exam_template_extraction_jobs where id=$1`,
        [lost]
      );
      expect(rows[0].status).toBe("failed");
    });
  });

  test("a claimed job that goes quiet for the window is still reclaimed", async () => {
    // The other half: timing from started_at must not make a dead worker unreclaimable.
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const dead = await enqueue(db);
      await db.query(
        `update public.exam_template_extraction_jobs
            set status='running',
                created_at = now() - interval '20 minutes',
                started_at = now() - interval '11 minutes'
          where id=$1`,
        [dead]
      );

      expect(await enqueue(db)).not.toBe(dead);
      const { rows } = await db.query<{ status: string }>(
        `select status from public.exam_template_extraction_jobs where id=$1`,
        [dead]
      );
      expect(rows[0].status).toBe("failed");
    });
  });

  test("a run still inside the window is joined, not killed", async () => {
    // The worst legitimate case is the dispatcher's retry budget (310s) plus the work itself, so
    // a few minutes of silence is normal and must not cancel a run that is still going.
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const running = await enqueue(db);
      await db.query(
        `update public.exam_template_extraction_jobs
            set status='running', created_at = now() - interval '2 minutes' where id=$1`,
        [running]
      );

      expect(await enqueue(db)).toBe(running);
      const { rows } = await db.query<{ status: string }>(
        `select status from public.exam_template_extraction_jobs where id=$1`,
        [running]
      );
      expect(rows[0].status).toBe("running");
    });
  });
});

test("an exam with no template pages is refused before anything is queued (#1445)", async () => {
  // Caught in the RPC rather than the worker, so the instructor is told now instead of after a
  // round trip through the queue.
  await inRolledBackTx(async (db) => {
    await seedExam(db, { pages: 0 });
    await expect(enqueue(db)).rejects.toThrow(/no template pages/i);
  });
});

test.describe("Extraction jobs are bound to the template pages they were drawn from (#1474)", () => {
  test("enqueue records the ordered template_page_ids on the job", async () => {
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const { rows: pageRows } = await db.query<{ id: string }>(
        `select id from public.exam_template_pages where exam_id = $1 order by page_number, id`,
        [EXAM_ID]
      );
      const expectedIds = pageRows.map((r) => r.id);

      const jobId = await enqueue(db);
      const { rows: jobRows } = await db.query<{ template_page_ids: string[] | null }>(
        `select template_page_ids from public.exam_template_extraction_jobs where id = $1`,
        [jobId]
      );
      expect(jobRows[0].template_page_ids).toEqual(expectedIds);
    });
  });

  test("replacing template pages immediately fails live jobs and lets the new template enqueue a fresh run", async () => {
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const oldJobId = await enqueue(db);
      await db.query(`update public.exam_template_extraction_jobs set status='running', started_at=now() where id=$1`, [
        oldJobId
      ]);

      // Replacing the template deletes the old exam_template_pages rows and inserts fresh ones.
      await db.query(`delete from public.exam_template_pages where exam_id = $1`, [EXAM_ID]);

      const { rows: oldJobRows } = await db.query<{ status: string; error: string | null; finished_at: string | null }>(
        `select status, error, finished_at from public.exam_template_extraction_jobs where id = $1`,
        [oldJobId]
      );
      expect(oldJobRows[0].status).toBe("failed");
      expect(oldJobRows[0].error).toMatch(/template was replaced/i);
      expect(oldJobRows[0].finished_at).toBeTruthy();

      for (let p = 1; p <= 2; p++) {
        await db.query(
          `insert into public.exam_template_pages (exam_id, class_id, page_number, image_path, width, height)
           values ($1, $2, $3, $4, 1224, 1584)`,
          [EXAM_ID, CLASS_ID, p, `classes/${CLASS_ID}/exams/${EXAM_ID}/template/page-${p}.png`]
        );
      }
      const { rows: newPageRows } = await db.query<{ id: string }>(
        `select id from public.exam_template_pages where exam_id = $1 order by page_number, id`,
        [EXAM_ID]
      );
      const newPageIds = newPageRows.map((r) => r.id);

      const newJobId = await enqueue(db);
      expect(newJobId).not.toBe(oldJobId);
      const { rows: newJobRows } = await db.query<{ template_page_ids: string[] | null }>(
        `select template_page_ids from public.exam_template_extraction_jobs where id = $1`,
        [newJobId]
      );
      expect(newJobRows[0].template_page_ids).toEqual(newPageIds);
    });
  });

  test("adding a template page without deleting fails a mismatched live job and queues a fresh run", async () => {
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const oldJobId = await enqueue(db);

      await db.query(
        `insert into public.exam_template_pages (exam_id, class_id, page_number, image_path, width, height)
         values ($1, $2, 3, $3, 1224, 1584)`,
        [EXAM_ID, CLASS_ID, `classes/${CLASS_ID}/exams/${EXAM_ID}/template/p3.png`]
      );

      const newJobId = await enqueue(db);
      expect(newJobId).not.toBe(oldJobId);

      const { rows: oldJobRows } = await db.query<{ status: string }>(
        `select status from public.exam_template_extraction_jobs where id = $1`,
        [oldJobId]
      );
      expect(oldJobRows[0].status).toBe("failed");
      expect(await liveJobCount(db)).toBe(1);
    });
  });

  test("enqueue rejects a stale expected_template_page_ids without creating a job", async () => {
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const { rows: oldPageRows } = await db.query<{ id: string }>(
        `select id from public.exam_template_pages where exam_id = $1 order by page_number, id`,
        [EXAM_ID]
      );
      const staleIds = oldPageRows.map((r) => Number(r.id));

      // Replace the template in another tab.
      await db.query(`delete from public.exam_template_pages where exam_id = $1`, [EXAM_ID]);
      for (let p = 1; p <= 2; p++) {
        await db.query(
          `insert into public.exam_template_pages (exam_id, class_id, page_number, image_path, width, height)
           values ($1, $2, $3, $4, 1224, 1584)`,
          [EXAM_ID, CLASS_ID, p, `classes/${CLASS_ID}/exams/${EXAM_ID}/template/page-${p}.png`]
        );
      }

      await db.query("savepoint before_stale_enqueue");
      await expect(
        db.query(`select public.enqueue_exam_template_extraction($1, $2::bigint[])`, [EXAM_ID, staleIds])
      ).rejects.toThrow(/template was replaced/i);
      await db.query("rollback to savepoint before_stale_enqueue");
      expect(await liveJobCount(db)).toBe(0);
    });
  });

  test("a pre-deploy live job with null template_page_ids fails with a deploy-transition message rather than template-changed", async () => {
    await inRolledBackTx(async (db) => {
      await seedExam(db, { pages: 2 });
      const { rows } = await db.query<{ id: string }>(
        `insert into public.exam_template_extraction_jobs (exam_id, class_id, status, template_page_ids)
         values ($1, $2, 'running', null)
         returning id`,
        [EXAM_ID, CLASS_ID]
      );
      const legacyJobId = Number(rows[0].id);

      const newJobId = await enqueue(db);
      expect(newJobId).not.toBe(legacyJobId);

      const { rows: legacyRows } = await db.query<{ status: string; error: string | null }>(
        `select status, error from public.exam_template_extraction_jobs where id = $1`,
        [legacyJobId]
      );
      expect(legacyRows[0].status).toBe("failed");
      expect(legacyRows[0].error).toMatch(/template-version tracking/i);
    });
  });
});
