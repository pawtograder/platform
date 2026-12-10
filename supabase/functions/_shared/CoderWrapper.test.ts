/**
 * getOwnKey, which the metrics function reads CODER_API_TOKEN's expiry from (#1448).
 *
 * Run from supabase/functions:
 *   deno test --no-check --allow-read --allow-env _shared/CoderWrapper.test.ts
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { CoderApiError, type CoderConfig, getOwnKey } from "./CoderWrapper.ts";

const TOKEN = "abcdefghij-secretsecretsecret";

function config(status: number, body: unknown, seen: string[] = []): CoderConfig {
  return {
    url: "https://coder.example.com",
    token: TOKEN,
    ownerToken: TOKEN,
    fetch: (input, init) => {
      seen.push(`${String(input)} ${new Headers(init?.headers).get("Coder-Session-Token")}`);
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }
  };
}

Deno.test("getOwnKey looks the token up by its id", async () => {
  const seen: string[] = [];
  const key = {
    id: "abcdefghij",
    token_name: "pawtograder-edge-functions-20261208",
    expires_at: "2027-12-08T00:00:00Z"
  };
  assertEquals(await getOwnKey(config(200, key, seen)), key);
  assertEquals(seen, [`https://coder.example.com/api/v2/users/me/keys/abcdefghij ${TOKEN}`]);
});

Deno.test("getOwnKey answers null when Coder rejects the token", async () => {
  assertEquals(await getOwnKey(config(401, { message: "API key expired." })), null);
});

Deno.test("getOwnKey throws when Coder fails for another reason", async () => {
  await assertRejects(() => getOwnKey(config(500, { message: "database down" })), CoderApiError);
});
