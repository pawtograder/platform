/**
 * Read a JSON object request body of at most `maxBytes` bytes. No dependencies, so it can be unit
 * tested without the rest of HandlerUtils; HandlerUtils' `readBoundedJson` turns `BoundedJsonError`
 * into a `UserVisibleError`.
 *
 * Reads the stream itself and stops as soon as the cap is passed, so a missing or false
 * `Content-Length` cannot make it buffer more than `maxBytes`. A declared `Content-Length` over the
 * cap is refused without reading.
 */

/** Largest request body accepted by default (64 KB). */
export const DEFAULT_MAX_JSON_BODY_BYTES = 64 * 1024;

export class BoundedJsonError extends Error {
  readonly status: 400 | 413;
  constructor(status: 400 | 413, message: string) {
    super(message);
    this.name = "BoundedJsonError";
    this.status = status;
  }
}

export async function readBoundedJsonBody(
  req: Request,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES
): Promise<Record<string, unknown>> {
  const tooLarge = () => new BoundedJsonError(413, `Request body must be at most ${maxBytes} bytes`);
  const declared = req.headers.get("Content-Length")?.trim();
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await req.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (req.body) {
    const reader = req.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw tooLarge();
        }
        chunks.push(value);
      }
    } catch (e) {
      if (e instanceof BoundedJsonError) throw e;
      throw new BoundedJsonError(400, "Request body could not be read");
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new BoundedJsonError(400, "Request body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BoundedJsonError(400, "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}
