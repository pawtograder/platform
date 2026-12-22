/**
 * A short, non-reversible fingerprint of a tapped card for `proctor_check_in_events.card_fingerprint`.
 *
 * `fp_` + the first 12 hex digits (48 bits) of HMAC-SHA256(key, "cbtf-card-fingerprint:v1:" + serial).
 * It lets an auditor see that two events came from the same card without storing the serial; it
 * cannot be turned back into a serial or replayed at a reader. The key is `EDGE_FUNCTION_SECRET`;
 * without it a random per-isolate key is used, so fingerprints still never reveal the serial but stop
 * matching across isolates.
 *
 * The separator is `_`, not `:`, because the column's CHECK allows only `[A-Za-z0-9_-]`.
 */

const DOMAIN = "cbtf-card-fingerprint:v1:";
export const CARD_FINGERPRINT_PATTERN = /^fp_[0-9a-f]{12}$/;

let ephemeralKey: Uint8Array | null = null;
const keyCache = new Map<string, Promise<CryptoKey>>();

function keyMaterial(): Uint8Array {
  const secret = Deno.env.get("EDGE_FUNCTION_SECRET");
  if (secret) return new TextEncoder().encode(secret);
  if (!ephemeralKey) ephemeralKey = crypto.getRandomValues(new Uint8Array(32));
  return ephemeralKey;
}

function importKey(raw: Uint8Array): Promise<CryptoKey> {
  const cacheKey = Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
  let key = keyCache.get(cacheKey);
  if (!key) {
    key = crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    keyCache.set(cacheKey, key);
  }
  return key;
}

/** The fingerprint of a card serial, or null for an empty serial. */
export async function cardFingerprint(cardSerial: string | null | undefined): Promise<string | null> {
  const serial = cardSerial?.trim();
  if (!serial) return null;
  const key = await importKey(keyMaterial());
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(DOMAIN + serial)));
  const hex = Array.from(mac.subarray(0, 6), (b) => b.toString(16).padStart(2, "0")).join("");
  return `fp_${hex}`;
}
