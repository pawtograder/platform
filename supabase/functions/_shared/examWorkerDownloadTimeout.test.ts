/**
 * #1158: OCR and match read storage with a time limit (exam-async-worker/storage.ts). Their message
 * is on a lease that renews while the worker is alive, so a download that never returned would hold
 * the message until the isolate died; before the lease, the read's 120 s window handed it back.
 * With the limit the download throws and the message takes the worker's normal retry path.
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { FakeTime } from "jsr:@std/testing@^1/time";
import { downloadImage, downloadImageCached } from "../exam-async-worker/storage.ts";

type Admin = Parameters<typeof downloadImage>[0];

/** A storage client whose download resolves with `bytes` after `afterMs`, or never. */
function fakeStorage(afterMs: number | null, bytes = new Uint8Array([1, 2, 3])) {
  return {
    storage: {
      from: () => ({
        download: () =>
          afterMs === null
            ? new Promise(() => {})
            : new Promise((resolve) => setTimeout(() => resolve({ data: new Blob([bytes]), error: null }), afterMs))
      })
    }
  } as unknown as Admin;
}

Deno.test("a download that never returns fails at the time limit", async () => {
  const time = new FakeTime();
  try {
    const pending = downloadImage(fakeStorage(null), "exam-scans", "a/b.png", 60_000);
    const rejected = assertRejects(() => pending, Error, "did not finish within 60000ms");
    await time.tickAsync(59_999);
    let settled = false;
    pending.catch(() => {}).finally(() => (settled = true));
    await time.runMicrotasks();
    assertEquals(settled, false, "not before the limit");
    await time.tickAsync(1);
    await rejected;
  } finally {
    time.restore();
  }
});

Deno.test("a download that returns in time gives its bytes, and leaves no timer behind", async () => {
  const time = new FakeTime();
  try {
    const pending = downloadImage(fakeStorage(1_000), "exam-scans", "a/b.png", 60_000);
    await time.tickAsync(1_000);
    assertEquals(Array.from(await pending), [1, 2, 3]);
  } finally {
    time.restore();
  }
});

Deno.test("without a limit (finalize's calls), a download waits as before", async () => {
  const time = new FakeTime();
  try {
    let settled = false;
    const pending = downloadImage(fakeStorage(null), "exam-scans", "a/b.png");
    pending.finally(() => (settled = true)).catch(() => {});
    await time.tickAsync(600_000);
    assertEquals(settled, false);
  } finally {
    time.restore();
  }
});

Deno.test("the cached form passes the limit through", async () => {
  const time = new FakeTime();
  try {
    const pending = downloadImageCached(fakeStorage(null), new Map(), "exam-scans", "a/b.png", 5_000);
    const rejected = assertRejects(() => pending, Error, "did not finish within 5000ms");
    await time.tickAsync(5_000);
    await rejected;
  } finally {
    time.restore();
  }
});
