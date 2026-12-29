/**
 * `readBoundedJsonBody` (../boundedJson.ts), behind HandlerUtils' `readBoundedJson`, which the
 * proctor-* functions call only after the JWT checks out.
 *
 * Run from supabase/functions:  deno test --no-check --allow-env --allow-net _shared/cbtf/boundedJson.test.ts
 */
import { assertEquals, assertInstanceOf, assertRejects } from "jsr:@std/assert@^1";
import {
  BoundedJsonError,
  DEFAULT_MAX_JSON_BODY_BYTES,
  readBoundedJsonBody as readBoundedJson
} from "../boundedJson.ts";

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request("http://localhost/fn", { method: "POST", body, headers });

async function status(req: Request, max?: number): Promise<number> {
  const e = await assertRejects(() => readBoundedJson(req, max));
  assertInstanceOf(e, BoundedJsonError);
  return e.status;
}

Deno.test("reads a JSON object", async () => {
  assertEquals(await readBoundedJson(post(JSON.stringify({ a: 1, b: "x" }))), { a: 1, b: "x" });
});

Deno.test("the default cap is 64 KB", () => {
  assertEquals(DEFAULT_MAX_JSON_BODY_BYTES, 65536);
});

Deno.test("a body exactly at the cap is read", async () => {
  const filler = "x".repeat(100 - '{"a":""}'.length);
  const body = JSON.stringify({ a: filler });
  assertEquals(body.length, 100);
  assertEquals(await readBoundedJson(post(body), 100), { a: filler });
});

Deno.test("an oversized body is 413, by Content-Length or by bytes actually sent", async () => {
  assertEquals(await status(post(JSON.stringify({ a: "x".repeat(200) })), 100), 413);
  // A declared length over the cap is refused before reading.
  assertEquals(await status(post("{}", { "Content-Length": "999999" }), 100), 413);
  // A stream with no Content-Length that keeps going.
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1024;
      controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
      if (sent > 1024 * 1024) controller.close();
    }
  });
  assertEquals(await status(post(stream), 4096), 413);
  assertEquals(sent < 64 * 1024, true, "stopped reading soon after the cap");
});

Deno.test("malformed JSON, non-objects, and empty bodies are 400", async () => {
  assertEquals(await status(post("{not json")), 400);
  assertEquals(await status(post("[1,2]")), 400);
  assertEquals(await status(post("null")), 400);
  assertEquals(await status(post('"str"')), 400);
  assertEquals(await status(post("")), 400);
  assertEquals(await status(post(null)), 400);
  assertEquals(await status(post(new Uint8Array([0x7b, 0xff, 0x7d]))), 400);
});
