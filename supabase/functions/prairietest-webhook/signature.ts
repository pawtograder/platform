/**
 * PrairieTest webhook signatures (https://us.prairietest.com/pt/docs/api/exam-access).
 *
 * Every delivery carries `PrairieTest-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>...]`. Each v1
 * value is the lowercase hex HMAC-SHA256, keyed with the course's shared secret, of the timestamp,
 * a ".", and the raw request body. Schemes other than v1 are ignored. PrairieTest signs every retry
 * afresh, so a delivery older than the tolerance (5 minutes by default) is refused as a replay.
 */

export const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureHeader = { timestamp: number; signatures: string[] };

export type SignatureCheck =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "missing" | "malformed" | "expired" | "mismatch" };

/** The timestamp and every v1 signature in the header, or null when either is missing. */
export function parseSignatureHeader(header: string | null): SignatureHeader | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t" && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    else if (key === "v1" && value) signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/** 64 hex characters as 32 bytes, or null for anything else. */
function decodeSha256Hex(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function signedPayload(timestamp: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const prefix = new TextEncoder().encode(`${timestamp}.`);
  const out = new Uint8Array(prefix.length + body.length);
  out.set(prefix, 0);
  out.set(body, prefix.length);
  return out;
}

function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    usage
  ]);
}

/**
 * Checks the header against the raw body bytes, before anything parses them. crypto.subtle.verify
 * compares in constant time. A timestamp further than `toleranceSeconds` from `nowSeconds`, in
 * either direction, is refused even with a valid signature.
 */
export async function verifyPrairieTestSignature(params: {
  secret: string;
  body: Uint8Array;
  header: string | null;
  nowSeconds: number;
  toleranceSeconds?: number;
}): Promise<SignatureCheck> {
  const { secret, body, header, nowSeconds } = params;
  const tolerance = params.toleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_SECONDS;
  if (!header) return { ok: false, reason: "missing" };
  const parsed = parseSignatureHeader(header);
  if (!parsed || !secret) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) return { ok: false, reason: "expired" };

  const key = await hmacKey(secret, "verify");
  const payload = signedPayload(parsed.timestamp, body);
  for (const candidate of parsed.signatures) {
    const expected = decodeSha256Hex(candidate);
    if (expected && (await crypto.subtle.verify("HMAC", key, expected, payload))) {
      return { ok: true, timestamp: parsed.timestamp };
    }
  }
  return { ok: false, reason: "mismatch" };
}

/** The header PrairieTest would send for `body` at `timestamp` (used by tests and local tooling). */
export async function signPrairieTestPayload(secret: string, timestamp: number, body: Uint8Array): Promise<string> {
  const key = await hmacKey(secret, "sign");
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signedPayload(timestamp, body)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${hex}`;
}
