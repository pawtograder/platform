/**
 * #1158: OCR and match read storage with a time limit (exam-async-worker/storage.ts). Their message
 * is on a lease that renews while the worker is alive, so a download that never returned would hold
 * the message until the isolate died; before the lease, the read's 120 s window handed it back.
 * With the limit the download throws and the message takes the worker's normal retry path, and the
 * request itself is aborted so an abandoned download does not stay open beside the retry.
 */
import { createClient } from "jsr:@supabase/supabase-js@2";
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { FakeTime } from "jsr:@std/testing@^1/time";
import { downloadImage, downloadImageCached } from "../exam-async-worker/storage.ts";

type Admin = Parameters<typeof downloadImage>[0];

/**
 * A storage client whose download resolves with `bytes` after `afterMs`, or never. `onAbort` is
 * what it does when the signal it was given aborts: reject (as storage-js does when the body read
 * is aborted) or answer { error } (as it does when the fetch itself is aborted). `calls` records
 * the arguments of every download call.
 */
function fakeStorage(
  afterMs: number | null,
  { onAbort = "reject" as "reject" | "error", bytes = new Uint8Array([1, 2, 3]) } = {}
) {
  const calls: unknown[][] = [];
  const admin = {
    storage: {
      from: () => ({
        download: (...args: unknown[]) => {
          calls.push(args);
          const signal = (args[2] as { signal?: AbortSignal } | undefined)?.signal;
          return new Promise((resolve, reject) => {
            signal?.addEventListener("abort", () =>
              onAbort === "reject"
                ? reject(new DOMException("The signal has been aborted", "AbortError"))
                : resolve({ data: null, error: new Error("aborted") })
            );
            if (afterMs !== null) setTimeout(() => resolve({ data: new Blob([bytes]), error: null }), afterMs);
          });
        }
      })
    }
  } as unknown as Admin;
  const signal = () => (calls[0]?.[2] as { signal?: AbortSignal } | undefined)?.signal;
  return { admin, calls, signal };
}

for (const onAbort of ["reject", "error"] as const) {
  Deno.test(`a download that never returns fails at the time limit and is aborted (abort ${onAbort}s)`, async () => {
    const time = new FakeTime();
    try {
      const fake = fakeStorage(null, { onAbort });
      const pending = downloadImage(fake.admin, "exam-scans", "a/b.png", 60_000);
      // The timeout's own error, not the abort's: the caller's retry path sees what it saw before.
      const rejected = assertRejects(() => pending, Error, "did not finish within 60000ms");
      await time.tickAsync(59_999);
      let settled = false;
      pending.catch(() => {}).finally(() => (settled = true));
      await time.runMicrotasks();
      assertEquals(settled, false, "not before the limit");
      assertEquals(fake.signal()?.aborted, false, "not aborted before the limit");
      await time.tickAsync(1);
      await rejected;
      assertEquals(fake.signal()?.aborted, true, "the request is aborted at the limit");
    } finally {
      time.restore();
    }
  });
}

Deno.test("a download that returns in time gives its bytes, is never aborted, and leaves no timer behind", async () => {
  const time = new FakeTime();
  try {
    const fake = fakeStorage(1_000);
    const pending = downloadImage(fake.admin, "exam-scans", "a/b.png", 60_000);
    await time.tickAsync(1_000);
    assertEquals(Array.from(await pending), [1, 2, 3]);
    await time.tickAsync(120_000);
    assertEquals(fake.signal()?.aborted, false);
  } finally {
    time.restore();
  }
});

Deno.test("without a limit (finalize's calls), download(path) is called as before and waits", async () => {
  const time = new FakeTime();
  try {
    const fake = fakeStorage(null);
    let settled = false;
    const pending = downloadImage(fake.admin, "exam-scans", "a/b.png");
    pending.finally(() => (settled = true)).catch(() => {});
    await time.tickAsync(600_000);
    assertEquals(settled, false);
    assertEquals(fake.calls, [["a/b.png"]], "the exact call it made before #1158");
  } finally {
    time.restore();
  }
});

Deno.test("the cached form passes the limit through", async () => {
  const time = new FakeTime();
  try {
    const fake = fakeStorage(null);
    const pending = downloadImageCached(fake.admin, new Map(), "exam-scans", "a/b.png", 5_000);
    const rejected = assertRejects(() => pending, Error, "did not finish within 5000ms");
    await time.tickAsync(5_000);
    await rejected;
    assertEquals(fake.signal()?.aborted, true);
  } finally {
    time.restore();
  }
});

Deno.test("with the real storage client, the limit aborts the HTTP request itself", async () => {
  // A fetch that never answers until its signal aborts, as in CoderWorkspace.test.ts.
  const signals: (AbortSignal | undefined)[] = [];
  const hang: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal ?? undefined;
      signals.push(signal);
      if (!signal) return;
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const admin = createClient("http://supabase.invalid", "service-key", {
    global: { fetch: hang },
    auth: { persistSession: false, autoRefreshToken: false }
  }) as unknown as Admin;
  await assertRejects(() => downloadImage(admin, "exam-scans", "a/b.png", 20), Error, "did not finish within 20ms");
  assertEquals(signals.length, 1, "one request");
  assert(signals[0], "the request carries a signal");
  assertEquals(signals[0].aborted, true, "and it was aborted");
});
