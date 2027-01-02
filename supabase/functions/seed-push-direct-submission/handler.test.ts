/** Run from supabase/functions:  deno test --no-check --allow-all seed-push-direct-submission/ */
import { assertEquals } from "jsr:@std/assert@^1";
import * as Sentry from "npm:@sentry/deno@10.10.0";

Deno.env.set("GITHUB_PRIVATE_KEY_STRING", Deno.env.get("GITHUB_PRIVATE_KEY_STRING") || "test-placeholder-key");
const { handleSeedPushDirectRequest, isServiceRequest } = await import("./handler.ts");
const { SeedSubmissionBusyError } = await import("../_shared/PushDirectSubmission.ts");

const ENV: Record<string, string> = { SUPABASE_SERVICE_ROLE_KEY: "service-role", EDGE_FUNCTION_SECRET: "shared" };
const env = (values: Record<string, string>) => ({ get: (name: string) => values[name] });

Deno.test("only the service role key or the shared secret is let in", () => {
  const allowed = (headers: Record<string, string>, values = ENV) =>
    isServiceRequest(new Headers(headers), env(values));
  assertEquals(allowed({ authorization: "Bearer service-role" }), true);
  assertEquals(allowed({ "x-edge-function-secret": "shared" }), true);
  for (const headers of [
    {},
    { authorization: "Bearer " },
    { authorization: "Bearer a-students-or-instructors-jwt" },
    { authorization: "service-role" },
    { authorization: "Bearer service-rol" },
    { authorization: "Bearer service-role2" },
    { authorization: "Bearer shared" },
    { apikey: "service-role" },
    { "x-edge-function-secret": "" },
    { "x-edge-function-secret": "service-role" }
  ] as Record<string, string>[])
    assertEquals(allowed(headers), false, JSON.stringify(headers));
  // A deployment without the settings lets nobody in.
  assertEquals(allowed({ authorization: "Bearer undefined", "x-edge-function-secret": "undefined" }, {}), false);
});

async function send(body: unknown, create: () => Promise<unknown>, headers = { authorization: "Bearer service-role" }) {
  for (const [name, value] of Object.entries(ENV)) Deno.env.set(name, value);
  const calls: unknown[] = [];
  const req = new Request("http://x/", { method: "POST", headers, body: JSON.stringify(body) });
  const res = await handleSeedPushDirectRequest(req, new Sentry.Scope(), (jobId, generation) => {
    calls.push([jobId, generation]);
    return create() as never;
  });
  return { status: res.status, body: await res.json(), calls };
}

Deno.test("answers with the result, and with a status that says whether anything was decided", async () => {
  const ids = { seed_job_id: 12, generation: 4 };
  const done = { status: "failed", activated: false, reason: "Too big" };
  assertEquals(await send(ids, () => Promise.resolve(done)), { status: 200, body: done, calls: [[12, 4]] });
  const busy = await send(ids, () => Promise.reject(new SeedSubmissionBusyError(9, "cs101/hw1", "abc")));
  assertEquals(busy.status, 409);
  assertEquals((await send(ids, () => Promise.reject({ message: "lock timeout" }))).body, { error: "lock timeout" });
  assertEquals((await send(ids, () => Promise.reject(new Error("down")))).status, 500);
});

Deno.test("an unauthorized or malformed request creates nothing", async () => {
  const never = () => Promise.reject(new Error("called"));
  const student = await send({ seed_job_id: 12, generation: 4 }, never, { authorization: "Bearer student" });
  assertEquals([student.status, student.calls], [401, []]);
  for (const body of [null, {}, { seed_job_id: "12", generation: 4 }, { seed_job_id: 12, generation: 0 }]) {
    const res = await send(body, never);
    assertEquals([res.status, res.calls], [400, []]);
  }
});
