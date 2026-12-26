/**
 * Unit tests for the pending_storage_deletions drain against an in-memory store.
 *
 * Run from supabase/functions:  deno test _shared/pendingStorageDeletions.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import {
  drainPendingStorageDeletions,
  type PendingStorageDeletionRow,
  type PendingStorageDeletionsStore
} from "./pendingStorageDeletions.ts";

const NOW = Date.parse("2026-12-26T12:00:00Z");

type QueuedRow = PendingStorageDeletionRow;

class FakeStore implements PendingStorageDeletionsStore {
  rows: QueuedRow[] = [];
  objects = new Map<string, Set<string>>();
  liveSubmissions = new Set<number>();
  failingBuckets = new Set<string>();
  failAck = false;
  reads = 0;
  removeCalls: { bucket: string; keys: string[] }[] = [];

  queue(id: number, submission: number, key: string, minutesAgo = 60, bucket = "submission-files") {
    this.rows.push({
      id,
      bucket,
      storage_key: key,
      submission_id_ref: submission,
      created_at: new Date(NOW - minutesAgo * 60_000).toISOString()
    });
    const keys = this.objects.get(bucket) ?? new Set<string>();
    keys.add(key);
    this.objects.set(bucket, keys);
  }

  listPending({
    afterId,
    limit,
    submissionIdRef,
    createdBefore
  }: {
    afterId: number;
    limit: number;
    submissionIdRef?: number;
    createdBefore?: string;
  }) {
    this.reads++;
    return Promise.resolve(
      this.rows
        .filter((row) => row.id > afterId)
        .filter((row) => submissionIdRef === undefined || row.submission_id_ref === submissionIdRef)
        .filter((row) => createdBefore === undefined || row.created_at < createdBefore)
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map((row) => ({ ...row }))
    );
  }

  existingSubmissionIds(ids: number[]) {
    return Promise.resolve(new Set(ids.filter((id) => this.liveSubmissions.has(id))));
  }

  removeObjects(bucket: string, keys: string[]) {
    this.removeCalls.push({ bucket, keys });
    if (this.failingBuckets.has(bucket)) return Promise.reject(new Error("storage unavailable"));
    // Removing an object that is already gone succeeds, as in Storage.
    for (const key of keys) this.objects.get(bucket)?.delete(key);
    return Promise.resolve();
  }

  acknowledge(ids: number[]) {
    if (this.failAck) return Promise.reject(new Error("ack failed"));
    this.rows = this.rows.filter((row) => !ids.includes(row.id));
    return Promise.resolve();
  }
}

Deno.test("drains one submission's rows and leaves the others", async () => {
  const store = new FakeStore();
  store.queue(1, 100, "classes/1/submissions/100/files/a.bin");
  store.queue(2, 101, "classes/1/submissions/101/files/b.bin");
  store.queue(3, 100, "classes/1/submissions/100/files/c.bin", 0);

  const result = await drainPendingStorageDeletions(store, { submissionIdRef: 100, now: () => NOW });

  assertEquals(result, { removed: 2, skipped_live: 0, dropped_live: 0, failed: 0, more: false, errors: [] });
  assertEquals(
    store.rows.map((row) => row.id),
    [2]
  );
  assertEquals([...store.objects.get("submission-files")!], ["classes/1/submissions/101/files/b.bin"]);
});

Deno.test("the cron reads only rows past the minimum age", async () => {
  const store = new FakeStore();
  store.queue(1, 100, "old.bin", 30);
  store.queue(2, 101, "fresh.bin", 2);

  const result = await drainPendingStorageDeletions(store, { olderThanMs: 10 * 60_000, now: () => NOW });

  assertEquals(result.removed, 1);
  assertEquals(
    store.rows.map((row) => row.id),
    [2]
  );
});

Deno.test("a row whose submission still exists is skipped and kept", async () => {
  const store = new FakeStore();
  store.queue(1, 100, "gone.bin");
  store.queue(2, 200, "live.bin");
  store.liveSubmissions.add(200);

  const result = await drainPendingStorageDeletions(store, { now: () => NOW });

  assertEquals(result, { removed: 1, skipped_live: 1, dropped_live: 0, failed: 0, more: false, errors: [] });
  assertEquals(
    store.rows.map((row) => row.id),
    [2]
  );
  assertEquals(store.objects.get("submission-files")!.has("live.bin"), true);
});

Deno.test("a live submission's row is dropped after the threshold, and its objects are kept", async () => {
  const store = new FakeStore();
  store.queue(1, 200, "live-old.bin", 2 * 24 * 60);
  store.queue(2, 200, "live-new.bin", 60);
  store.queue(3, 100, "gone.bin");
  store.liveSubmissions.add(200);

  const result = await drainPendingStorageDeletions(store, { dropLiveOlderThanMs: 24 * 60 * 60_000, now: () => NOW });

  assertEquals(result, { removed: 1, skipped_live: 1, dropped_live: 1, failed: 0, more: false, errors: [] });
  assertEquals(
    store.rows.map((row) => row.id),
    [2]
  );
  assertEquals(store.objects.get("submission-files")!.has("live-old.bin"), true);
  assertEquals(store.objects.get("submission-files")!.has("live-new.bin"), true);
  assertEquals(store.objects.get("submission-files")!.has("gone.bin"), false);
});

Deno.test("a failed drop of a live row counts as a failure and keeps the row", async () => {
  const store = new FakeStore();
  store.queue(1, 200, "live-old.bin", 2 * 24 * 60);
  store.liveSubmissions.add(200);
  store.failAck = true;

  const result = await drainPendingStorageDeletions(store, { dropLiveOlderThanMs: 24 * 60 * 60_000, now: () => NOW });

  assertEquals(result.dropped_live, 0);
  assertEquals(result.failed, 1);
  assertEquals(result.errors, ["live rows: ack failed"]);
  assertEquals(store.rows.length, 1);
});

Deno.test("a failing bucket is reported and kept, and the rest still drain", async () => {
  const store = new FakeStore();
  store.queue(1, 100, "a.bin", 60, "broken");
  store.queue(2, 100, "b.bin");
  store.queue(3, 101, "c.bin");
  store.failingBuckets.add("broken");

  const result = await drainPendingStorageDeletions(store, { now: () => NOW });

  assertEquals(result.removed, 2);
  assertEquals(result.failed, 1);
  assertEquals(result.errors, ["broken: storage unavailable"]);
  assertEquals(
    store.rows.map((row) => row.id),
    [1]
  );
});

Deno.test("a failed acknowledgement keeps the rows; a second run removes them again harmlessly", async () => {
  const store = new FakeStore();
  store.queue(1, 100, "a.bin");
  store.failAck = true;

  const first = await drainPendingStorageDeletions(store, { now: () => NOW });
  assertEquals(first.failed, 1);
  assertEquals(store.rows.length, 1);
  assertEquals(store.objects.get("submission-files")!.size, 0);

  store.failAck = false;
  const second = await drainPendingStorageDeletions(store, { now: () => NOW });
  assertEquals(second, { removed: 1, skipped_live: 0, dropped_live: 0, failed: 0, more: false, errors: [] });
  assertEquals(store.rows.length, 0);
});

Deno.test("stops at the row budget and says more may remain", async () => {
  const store = new FakeStore();
  for (let id = 1; id <= 7; id++) store.queue(id, 100 + id, `${id}.bin`);

  const result = await drainPendingStorageDeletions(store, { maxRows: 5, batchSize: 2, now: () => NOW });

  assertEquals(result.removed, 5);
  assertEquals(result.more, true);
  assertEquals(
    store.rows.map((row) => row.id),
    [6, 7]
  );
  // Batches of 2, 2 and the 1 left in the budget.
  assertEquals(
    store.removeCalls.map((call) => call.keys.length),
    [2, 2, 1]
  );
});

Deno.test("stops starting batches once the deadline has passed", async () => {
  const store = new FakeStore();
  store.queue(1, 100, "a.bin");
  store.queue(2, 101, "b.bin");
  let clock = NOW;

  const result = await drainPendingStorageDeletions(store, {
    batchSize: 1,
    deadline: NOW + 1,
    now: () => clock++
  });

  assertEquals(result.removed, 1);
  assertEquals(result.more, true);
});

Deno.test("an empty queue reads once and does nothing", async () => {
  const store = new FakeStore();
  const result = await drainPendingStorageDeletions(store, { now: () => NOW });
  assertEquals(result, { removed: 0, skipped_live: 0, dropped_live: 0, failed: 0, more: false, errors: [] });
  assertEquals(store.reads, 1);
});

Deno.test("a failed read throws", async () => {
  const store = new FakeStore();
  store.listPending = () => Promise.reject(new Error("select failed"));
  await assertRejects(() => drainPendingStorageDeletions(store, { now: () => NOW }), Error, "select failed");
});
