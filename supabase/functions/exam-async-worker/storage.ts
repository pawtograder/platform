// Storage reads shared by the exam worker's handlers.

import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import type { Database } from "../_shared/SupabaseTypes.d.ts";

type Admin = SupabaseClient<Database>;

/**
 * With `timeoutMs`, a download that has not finished by then throws instead of waiting (#1158).
 * OCR and match pass it: they hold their message on a lease that renews while the worker is alive,
 * so a download that never returns would otherwise keep the message until the isolate dies, where
 * the read's own window used to hand it back after 120 s. The throw takes the worker's normal retry
 * path. The request is then aborted, so it does not stay open beside the retry; its late result or
 * abort error is ignored. Without `timeoutMs` the call is exactly the one made before.
 */
export async function downloadImage(
  admin: Admin,
  bucket: string,
  path: string,
  timeoutMs?: number
): Promise<Uint8Array> {
  const controller = timeoutMs === undefined ? undefined : new AbortController();
  const download = (async () => {
    const bucketApi = admin.storage.from(bucket);
    const { data, error } = await (controller
      ? bucketApi.download(path, undefined, { signal: controller.signal })
      : bucketApi.download(path));
    if (error || !data) throw new Error(`download ${bucket}/${path} failed: ${error?.message}`);
    return new Uint8Array(await data.arrayBuffer());
  })();
  if (timeoutMs === undefined) return await download;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject first, so the race settles with this error, not with the abort's.
      reject(new Error(`download ${bucket}/${path} did not finish within ${timeoutMs}ms`));
      controller!.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([download, timeout]);
  } finally {
    clearTimeout(timer);
    download.catch(() => {}); // a late failure of an abandoned download is not unhandled
  }
}

// Download an image at most once per cache. Lets a single doMatch group / finalize pass
// reuse the same page bytes (e.g. SIS-id and name regions on one page, or a page that is
// both copied to submission-files and read for answer structuring) instead of re-fetching.
// Caches the in-flight promise so even concurrent reads of one path share a single fetch.
export function downloadImageCached(
  admin: Admin,
  cache: Map<string, Promise<Uint8Array>>,
  bucket: string,
  path: string,
  timeoutMs?: number
): Promise<Uint8Array> {
  let pending = cache.get(path);
  if (!pending) {
    pending = downloadImage(admin, bucket, path, timeoutMs);
    cache.set(path, pending);
  }
  return pending;
}
