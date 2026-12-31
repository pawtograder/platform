/** Run from supabase/functions: deno test --no-check --allow-all _shared/gitSync/redact.test.ts */
import { assertEquals } from "jsr:@std/assert@^1";
import { redactSecrets } from "./redact.ts";

Deno.test("an explicit secret of any non-empty length is removed", () => {
  for (const secret of ["pw", "x1!", "seven77", "a-long-enough-token"]) {
    assertEquals(redactSecrets(`before ${secret} after`, [secret]), "before [REDACTED] after");
  }
});

Deno.test("empty secrets are ignored", () => {
  assertEquals(redactSecrets("nothing here", ["", ""]), "nothing here");
});

Deno.test("a secret that contains another is removed whole, in either order", () => {
  for (const secrets of [
    ["abc", "abcdef"],
    ["abcdef", "abc"]
  ]) {
    assertEquals(redactSecrets("x abcdef y abc z", secrets), "x [REDACTED] y [REDACTED] z");
  }
});

Deno.test("a short secret can't corrupt the marker left by a longer one", () => {
  assertEquals(redactSecrets("long-secret E", ["long-secret", "E"]), "[REDACTED] [REDACTED]");
});

Deno.test("regex metacharacters in a secret are literal", () => {
  assertEquals(redactSecrets("p.w$(1)[a]\\ pXw", ["p.w$(1)[a]\\"]), "[REDACTED] pXw");
});

Deno.test("the raw credential, base64 payload and header are all removed", () => {
  const payload = btoa("bot:pw");
  const header = `AUTHORIZATION: basic ${payload}`;
  const out = redactSecrets(`${header}\n${payload}\npw`, ["pw", payload, header]);
  assertEquals(out.includes("pw"), false);
  assertEquals(out.includes(payload), false);
});
