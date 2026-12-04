/**
 * #1158: the claim-checked functions in 20261203120000_exam_worker_claim_checks.sql.
 *
 * Each locks the queue row at the caller's read_ct, then does what the worker did before. These
 * tests check, against Postgres and the installed pgmq, that:
 * - the holder's call does exactly the earlier write (same rows, same conditions);
 * - a caller whose claim was taken by a newer read changes nothing;
 * - the claim check and the write are one step: a read that commits first makes a waiting call
 *   refuse (READ COMMITTED re-check), and a call holding the row makes a concurrent read skip it;
 * - a failure inside a call leaves nothing half done;
 * - the browser roles cannot call any of them.
 *
 * Messages are claimed with pgmq.read's `conditional` filter on a per-test tag, so no other
 * message is touched, and archived after every test. Needs the disposable-database variables
 * courseGeminiKeyDb.ts checks (CI's e2e-local sets them).
 */
import { expect, test } from "@playwright/test";
import { randomUUID } from "crypto";
import type { Client } from "pg";
import { addDays } from "date-fns";
import { backendPid, privilegedClient, waitUntilBlocked } from "./courseGeminiKeyDb";
import { createClass, insertAssignment, supabase } from "./TestingUtils";
import { setLease, type LeaseClient } from "../../supabase/functions/_shared/examWorkerLease";

type Claim = { msgId: number; readCt: number; tag: string };

async function seedBatch(status: string, pages = 0) {
  const course = await createClass({ name: "Worker claim checks" });
  const assignment = await insertAssignment({
    class_id: course.id,
    name: "Claim check exam",
    assignment_type: "exam",
    due_date: addDays(new Date(), 7).toISOString()
  });
  const { data: examId, error: examErr } = await supabase.rpc("exam_create", {
    p_assignment_id: assignment.id,
    p_source_type: "pdf",
    p_num_pages: 1
  });
  expect(examErr).toBeNull();
  const { data: batch, error } = await supabase
    .from("exam_scan_batches")
    .insert({ class_id: course.id, exam_id: examId as number, total_pages: pages, pages_per_exam: 1, status })
    .select("id")
    .single();
  expect(error, error?.message).toBeNull();
  const pageIds: number[] = [];
  for (let i = 0; i < pages; i++) {
    const { data: page, error: pageErr } = await supabase
      .from("exam_scan_pages")
      .insert({
        class_id: course.id,
        exam_id: examId as number,
        batch_id: batch!.id,
        page_index: i,
        image_path: `${course.id}/${examId}/${batch!.id}/p${i}.png`,
        width: 1,
        height: 1
      })
      .select("id")
      .single();
    expect(pageErr, pageErr?.message).toBeNull();
    pageIds.push(page!.id);
  }
  return { classId: course.id, examId: examId as number, batchId: batch!.id, pageIds };
}

const queuedTags = new Set<string>();
test.afterEach(async () => {
  if (queuedTags.size === 0) return;
  const client = await privilegedClient();
  try {
    for (const tag of queuedTags) {
      await client.query(
        `SELECT pgmq.archive('exam_processing', msg_id) FROM pgmq.q_exam_processing WHERE message->>'test_tag' = $1`,
        [tag]
      );
    }
  } finally {
    queuedTags.clear();
    await client.end();
  }
});

// A message no running worker can do anything with: method "noop_test" is neither leased nor known,
// so a worker that read it would only dead-letter it; the per-test tag keeps it out of reach anyway
// because the test claims it in the same transaction it sends it.
async function queueAndClaim(client: Client, batchId: number): Promise<Claim> {
  const tag = randomUUID();
  queuedTags.add(tag);
  await client.query("BEGIN");
  await client.query("SELECT pgmq.send('exam_processing', $1::jsonb)", [
    JSON.stringify({ method: "noop_test", class_id: 0, batch_id: batchId, args: {}, test_tag: tag })
  ]);
  const claim = await claimAs(client, tag);
  await client.query("COMMIT");
  expect(claim).not.toBeNull();
  return claim!;
}

async function claimAs(client: Client, tag: string): Promise<Claim | null> {
  const { rows } = await client.query<{ msg_id: string; read_ct: number }>(
    "SELECT msg_id, read_ct FROM pgmq.read('exam_processing', 120, 1, $1::jsonb)",
    [JSON.stringify({ test_tag: tag })]
  );
  return rows.length ? { msgId: Number(rows[0].msg_id), readCt: rows[0].read_ct, tag } : null;
}

/** As if the holder's lease had lapsed: the message is claimable again. */
async function lapse(client: Client, msgId: number) {
  await client.query(
    "UPDATE pgmq.q_exam_processing SET vt = clock_timestamp() - interval '1 second' WHERE msg_id = $1",
    [msgId]
  );
}

/** A newer reader takes the message over (committed). */
async function takeOver(client: Client, claim: Claim): Promise<Claim> {
  await lapse(client, claim.msgId);
  const next = await claimAs(client, claim.tag);
  expect(next?.readCt).toBe(claim.readCt + 1);
  return next!;
}

async function live(client: Client, msgId: number) {
  const { rows } = await client.query("SELECT read_ct FROM pgmq.q_exam_processing WHERE msg_id = $1", [msgId]);
  return rows.length === 1;
}

async function archived(client: Client, msgId: number) {
  const { rows } = await client.query("SELECT 1 FROM pgmq.a_exam_processing WHERE msg_id = $1", [msgId]);
  return rows.length === 1;
}

async function liveWithTag(client: Client, tag: string) {
  const { rows } = await client.query<{ msg_id: string }>(
    "SELECT msg_id FROM pgmq.q_exam_processing WHERE message->>'test_tag' = $1",
    [tag]
  );
  return rows.map((r) => Number(r.msg_id));
}

async function scalar<T>(client: Client, sql: string, args: unknown[]): Promise<T> {
  const { rows } = await client.query(sql, args);
  return Object.values(rows[0])[0] as T;
}

function blockedQuery<T>(query: Promise<T>): Promise<T> {
  query.catch(() => {});
  return query;
}

test.describe("set_vt_if_claimed: a renewal applies only for the caller's claim (#1158)", () => {
  test("the holder's renewal sets vt to now + vt; a stale one returns false and leaves vt alone", async () => {
    const { batchId } = await seedBatch("ocr");
    const client = await privilegedClient();
    try {
      const claim = await queueAndClaim(client, batchId);
      // Bracketed by database clock readings, so the check does not depend on how long the client
      // takes between statements (R12).
      const dbNow = "SELECT extract(epoch FROM clock_timestamp())::float";
      const vtOf = "SELECT extract(epoch FROM vt)::float FROM pgmq.q_exam_processing WHERE msg_id = $1";
      const before = await scalar<number>(client, dbNow, []);
      expect(
        await scalar<boolean>(client, "SELECT pgmq_public.set_vt_if_claimed('exam_processing', $1, $2, 30)", [
          claim.msgId,
          claim.readCt
        ])
      ).toBe(true);
      const afterRenewal = await scalar<number>(client, dbNow, []);
      const renewedVt = await scalar<number>(client, vtOf, [claim.msgId]);
      expect(renewedVt).toBeGreaterThanOrEqual(before + 30);
      expect(renewedVt).toBeLessThanOrEqual(afterRenewal + 30);

      const newer = await takeOver(client, claim);
      const newerVt = await scalar<number>(client, vtOf, [newer.msgId]);
      expect(
        await scalar<boolean>(client, "SELECT pgmq_public.set_vt_if_claimed('exam_processing', $1, $2, 1)", [
          claim.msgId,
          claim.readCt
        ])
      ).toBe(false);
      expect(await scalar<number>(client, vtOf, [newer.msgId]), "the newer reader's window is untouched").toBe(newerVt);
    } finally {
      await client.end();
    }
  });

  test("a renewal that waits on a newer read refuses once that read commits", async () => {
    const { batchId } = await seedBatch("ocr");
    const reader = await privilegedClient();
    const holder = await privilegedClient();
    const monitor = await privilegedClient();
    try {
      const [holderPid, readerPid] = [await backendPid(holder), await backendPid(reader)];
      const claim = await queueAndClaim(holder, batchId);
      await lapse(holder, claim.msgId);
      await reader.query("BEGIN");
      const newer = await claimAs(reader, claim.tag); // row locked by the uncommitted read
      expect(newer?.readCt).toBe(claim.readCt + 1);
      const renewal = blockedQuery(
        holder.query("SELECT pgmq_public.set_vt_if_claimed('exam_processing', $1, $2, 30) AS ok", [
          claim.msgId,
          claim.readCt
        ])
      );
      expect((await waitUntilBlocked(monitor, holderPid, readerPid, 5000)).observed, "the renewal waited").toBe(true);
      await reader.query("COMMIT");
      expect((await renewal).rows[0].ok).toBe(false);
    } finally {
      await reader.end();
      await holder.end();
      await monitor.end();
    }
  });
});

test.describe("the worker's own lease call reaches the function (#1158)", () => {
  // A renamed argument would make PostgREST answer PGRST202, which the worker takes to mean the
  // migration is not applied: the claim would quietly keep its 120 s window. So drive the real call.
  test("setLease through PostgREST is 'held' for the holder and 'released' for a former holder", async () => {
    const { batchId } = await seedBatch("ocr");
    const client = await privilegedClient();
    try {
      const claim = await queueAndClaim(client, batchId);
      const lease = supabase as unknown as LeaseClient;
      const msg = { msg_id: claim.msgId, read_ct: claim.readCt };
      expect(await setLease(lease, "exam_processing", msg, 30)).toBe("held");
      await takeOver(client, claim);
      expect(await setLease(lease, "exam_processing", msg, 30)).toBe("released");
    } finally {
      await client.end();
    }
  });
});

test.describe("exam_worker_ack / exam_worker_requeue: only the holder disposes of its message (#1158)", () => {
  test("the holder's ack archives; a former holder's ack leaves the newer reader's message", async () => {
    const { batchId } = await seedBatch("ocr");
    const client = await privilegedClient();
    try {
      const claim = await queueAndClaim(client, batchId);
      const newer = await takeOver(client, claim);
      expect(
        await scalar<string>(client, "SELECT pgmq_public.exam_worker_ack($1, $2)", [claim.msgId, claim.readCt])
      ).toBe("not_owner");
      expect(await live(client, claim.msgId)).toBe(true);
      expect(
        await scalar<string>(client, "SELECT pgmq_public.exam_worker_ack($1, $2)", [newer.msgId, newer.readCt])
      ).toBe("acked");
      expect(await archived(client, claim.msgId)).toBe(true);
    } finally {
      await client.end();
    }
  });

  test("an ack waiting on a newer read refuses after it commits; an ack holding the row makes a read skip it", async () => {
    const { batchId } = await seedBatch("ocr");
    const a = await privilegedClient();
    const b = await privilegedClient();
    const monitor = await privilegedClient();
    try {
      const [aPid, bPid] = [await backendPid(a), await backendPid(b)];
      // Read first: the ack waits for the newer read, re-checks read_ct, refuses.
      const claim = await queueAndClaim(a, batchId);
      await lapse(a, claim.msgId);
      await b.query("BEGIN");
      expect((await claimAs(b, claim.tag))?.readCt).toBe(claim.readCt + 1);
      const ack = blockedQuery(a.query("SELECT pgmq_public.exam_worker_ack($1, $2) AS r", [claim.msgId, claim.readCt]));
      expect((await waitUntilBlocked(monitor, aPid, bPid, 5000)).observed, "the ack waited").toBe(true);
      await b.query("COMMIT");
      expect((await ack).rows[0].r).toBe("not_owner");
      expect(await live(a, claim.msgId)).toBe(true);

      // Write first: a status write holding the row (uncommitted) makes a concurrent read skip it.
      const current = { ...claim, readCt: claim.readCt + 1 };
      await lapse(a, current.msgId); // visible, so only the lock can keep the read away
      await a.query("BEGIN");
      expect(
        await scalar<string>(a, "SELECT public.exam_worker_set_batch_status($1, $2, $3, 'matching', $4::text[])", [
          current.msgId,
          current.readCt,
          batchId,
          ["uploaded", "ocr", "matching"]
        ])
      ).toBe("applied");
      expect(await claimAs(b, claim.tag), "the read skips the locked row").toBeNull();
      await a.query("COMMIT");
      expect((await claimAs(b, claim.tag))?.readCt, "claimable once the write commits").toBe(current.readCt + 1);
    } finally {
      await a.end();
      await b.end();
      await monitor.end();
    }
  });

  test("requeue replaces and archives in one step; a former holder's requeue forks nothing", async () => {
    const { batchId } = await seedBatch("ocr");
    const client = await privilegedClient();
    try {
      const claim = await queueAndClaim(client, batchId);
      const body = JSON.stringify({
        method: "noop_test",
        class_id: 0,
        batch_id: batchId,
        args: {},
        test_tag: claim.tag
      });
      const newer = await takeOver(client, claim);
      expect(
        await scalar<string>(client, "SELECT pgmq_public.exam_worker_requeue($1, $2, $3::jsonb, 0)", [
          claim.msgId,
          claim.readCt,
          body
        ])
      ).toBe("not_owner");
      expect(await liveWithTag(client, claim.tag), "no second copy").toEqual([claim.msgId]);
      expect(
        await scalar<string>(client, "SELECT pgmq_public.exam_worker_requeue($1, $2, $3::jsonb, 0)", [
          newer.msgId,
          newer.readCt,
          body
        ])
      ).toBe("requeued");
      const after = await liveWithTag(client, claim.tag);
      expect(after.length).toBe(1);
      expect(after[0]).not.toBe(claim.msgId);
      expect(await archived(client, claim.msgId)).toBe(true);
    } finally {
      await client.end();
    }
  });
});

test.describe("exam_worker_give_up: error, records and archive together, only for the holder (#1158)", () => {
  test("the holder's give-up errors the batch, writes both records and archives", async () => {
    const { batchId, classId } = await seedBatch("ocr");
    const client = await privilegedClient();
    try {
      const claim = await queueAndClaim(client, batchId);
      const out = await scalar<string>(
        client,
        `SELECT public.exam_worker_give_up($1, $2, 'boom', 'Error', '{"method":"noop_test"}'::jsonb, 'noop_test', 5,
                                           $3, $4, 'dbg')`,
        [claim.msgId, claim.readCt, batchId, classId]
      );
      expect(out).toBe("given_up");
      const { data: batch } = await supabase
        .from("exam_scan_batches")
        .select("status, error")
        .eq("id", batchId)
        .single();
      expect(batch).toEqual({ status: "error", error: "boom" });
      expect(await archived(client, claim.msgId)).toBe(true);
      expect(
        await scalar<number>(
          client,
          "SELECT count(*)::int FROM public.exam_async_worker_dlq_messages WHERE original_msg_id = $1 AND error_message = 'boom' AND debug_id = 'dbg'",
          [claim.msgId]
        )
      ).toBe(1);
    } finally {
      await client.end();
    }
  });

  test("a former holder's give-up changes nothing; and it never errors a completed batch", async () => {
    const { batchId } = await seedBatch("ocr");
    const done = await seedBatch("completed");
    const client = await privilegedClient();
    try {
      const claim = await queueAndClaim(client, batchId);
      await takeOver(client, claim);
      expect(
        await scalar<string>(
          client,
          `SELECT public.exam_worker_give_up($1, $2, 'stale', 'Error', '{}'::jsonb, 'noop_test', 0, $3)`,
          [claim.msgId, claim.readCt, batchId]
        )
      ).toBe("not_owner");
      const { data: batch } = await supabase.from("exam_scan_batches").select("status").eq("id", batchId).single();
      expect(batch?.status).toBe("ocr");
      expect(
        await scalar<number>(
          client,
          "SELECT count(*)::int FROM public.exam_async_worker_dlq_messages WHERE original_msg_id = $1",
          [claim.msgId]
        )
      ).toBe(0);

      const c2 = await queueAndClaim(client, done.batchId);
      expect(
        await scalar<string>(
          client,
          `SELECT public.exam_worker_give_up($1, $2, 'late', 'Error', '{}'::jsonb, 'noop_test', 0, $3)`,
          [c2.msgId, c2.readCt, done.batchId]
        )
      ).toBe("given_up");
      const { data: still } = await supabase.from("exam_scan_batches").select("status").eq("id", done.batchId).single();
      expect(still?.status, "as before: never over completed").toBe("completed");
    } finally {
      await client.end();
    }
  });
});

test.describe("match writes: the holder's writes are the earlier ones; a former holder's are refused (#1158)", () => {
  test("set_batch_status keeps the MATCHABLE condition and refuses a former holder", async () => {
    const { batchId } = await seedBatch("ocr");
    const review = await seedBatch("review");
    const client = await privilegedClient();
    const from = ["uploaded", "ocr", "matching"];
    try {
      const claim = await queueAndClaim(client, batchId);
      expect(
        await scalar<string>(client, "SELECT public.exam_worker_set_batch_status($1, $2, $3, 'matching', $4::text[])", [
          claim.msgId,
          claim.readCt,
          review.batchId,
          from
        ])
      ).toBe("state_changed");
      expect(
        await scalar<string>(client, "SELECT public.exam_worker_set_batch_status($1, $2, $3, 'review', $4::text[])", [
          claim.msgId,
          claim.readCt,
          batchId,
          from
        ])
      ).toBe("applied");
      await takeOver(client, claim);
      await client.query("UPDATE public.exam_scan_batches SET status = 'ocr' WHERE id = $1", [batchId]);
      expect(
        await scalar<string>(client, "SELECT public.exam_worker_set_batch_status($1, $2, $3, 'review', $4::text[])", [
          claim.msgId,
          claim.readCt,
          batchId,
          from
        ])
      ).toBe("not_owner");
      const { data } = await supabase.from("exam_scan_batches").select("status").eq("id", batchId).single();
      expect(data?.status).toBe("ocr");
    } finally {
      await client.end();
    }
  });

  test("link_scan_groups returns what exam_link_scan_groups returns, and raises EX410 for a former holder", async () => {
    const { batchId, pageIds } = await seedBatch("matching", 2);
    const client = await privilegedClient();
    try {
      const claim = await queueAndClaim(client, batchId);
      const groups = JSON.stringify(pageIds.map((id, g) => ({ exam_index: g, page_ids: [id] })));
      const viaWrapper = await scalar<unknown>(
        client,
        "SELECT public.exam_worker_link_scan_groups($1, $2, $3, $4::jsonb)",
        [claim.msgId, claim.readCt, batchId, groups]
      );
      // The same grouping again, directly: idempotent, so it must return the same rows.
      const direct = await scalar<unknown>(client, "SELECT public.exam_link_scan_groups($1, $2::jsonb)", [
        batchId,
        groups
      ]);
      expect(viaWrapper).toEqual(direct);
      await takeOver(client, claim);
      await expect(
        client.query("SELECT public.exam_worker_link_scan_groups($1, $2, $3, $4::jsonb)", [
          claim.msgId,
          claim.readCt,
          batchId,
          groups
        ])
      ).rejects.toMatchObject({ code: "EX410" });
    } finally {
      await client.end();
    }
  });

  test("set_match_suggestion writes only an undecided row, and refuses a former holder", async () => {
    const { batchId, pageIds } = await seedBatch("matching", 2);
    const client = await privilegedClient();
    try {
      const claim = await queueAndClaim(client, batchId);
      const groups = JSON.stringify(pageIds.map((id, g) => ({ exam_index: g, page_ids: [id] })));
      const rows = (await scalar<{ scanned_submission_id: number }[]>(
        client,
        "SELECT public.exam_link_scan_groups($1, $2::jsonb)",
        [batchId, groups]
      )) as { scanned_submission_id: number }[];
      const [undecided, decided] = rows.map((r) => r.scanned_submission_id);
      await client.query("UPDATE public.exam_scanned_submissions SET match_status = 'skipped' WHERE id = $1", [
        decided
      ]);
      const suggest = (id: number, c: Claim) =>
        scalar<string>(
          client,
          "SELECT public.exam_worker_set_match_suggestion($1, $2, $3, 0.5, 'unmatched', 'Some Name', NULL, NULL)",
          [c.msgId, c.readCt, id]
        );
      expect(await suggest(undecided, claim)).toBe("applied");
      expect(await suggest(decided, claim)).toBe("state_changed");
      const { data } = await supabase
        .from("exam_scanned_submissions")
        .select("id, match_status, detected_name")
        .in("id", [undecided, decided])
        .order("id");
      expect(data?.find((r) => r.id === decided)?.match_status).toBe("skipped");
      expect(data?.find((r) => r.id === undecided)?.detected_name).toBe("Some Name");
      await takeOver(client, claim);
      expect(await suggest(undecided, claim)).toBe("not_owner");
    } finally {
      await client.end();
    }
  });
});

test.describe("permissions (#1158)", () => {
  test("anon and authenticated cannot execute the claim-checked functions", async () => {
    const client = await privilegedClient();
    try {
      const { rows } = await client.query<{ fn: string; anon: boolean; auth: boolean; svc: boolean }>(
        `SELECT p.oid::regprocedure::text AS fn,
                has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
                has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE (n.nspname, p.proname) IN (('pgmq_public','set_vt_if_claimed'), ('pgmq_public','exam_worker_ack'),
                ('pgmq_public','exam_worker_requeue'), ('public','exam_worker_give_up'),
                ('public','exam_worker_set_batch_status'), ('public','exam_worker_link_scan_groups'),
                ('public','exam_worker_set_match_suggestion'))`
      );
      expect(rows.length).toBe(7);
      for (const r of rows)
        expect({ fn: r.fn, anon: r.anon, auth: r.auth, svc: r.svc }).toEqual({
          fn: r.fn,
          anon: false,
          auth: false,
          svc: true
        });
    } finally {
      await client.end();
    }
  });
});
