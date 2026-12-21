/**
 * Run from supabase/functions:  deno test --no-check _shared/cbtf/cardData.test.ts
 */
import { assertEquals } from "jsr:@std/assert@^1";
import { type CardDataNormalizationConfig, normalizeCardData, normalizeScannedSerial } from "./cardData.ts";

const cfg = (extra: Partial<CardDataNormalizationConfig> = {}): CardDataNormalizationConfig => ({
  min_length: 6,
  max_length: 64,
  strip_prefix: "",
  strip_suffix: "",
  ...extra
});

Deno.test("normalizeScannedSerial strips prefix, suffix and whitespace, and checks the length", () => {
  assertEquals(normalizeScannedSerial(";12345678?", cfg({ strip_prefix: ";", strip_suffix: "?" })), "12345678");
  assertEquals(normalizeScannedSerial("12345678", cfg({ strip_prefix: ";", strip_suffix: "?" })), "12345678");
  assertEquals(normalizeScannedSerial("  123456  ", cfg()), "123456");
  assertEquals(normalizeScannedSerial("12345", cfg()), null);
  assertEquals(normalizeScannedSerial("1234567890", cfg({ max_length: 9 })), null);
});

Deno.test("normalizeCardData removes a reader terminator before the suffix", () => {
  const c = cfg({ strip_prefix: "%", strip_suffix: "?" });
  assertEquals(normalizeCardData("%CARD-ACTIVE-001?\r\n", c), "CARD-ACTIVE-001");
  assertEquals(normalizeCardData("%CARD-ACTIVE-001?\n", c), "CARD-ACTIVE-001");
  assertEquals(normalizeCardData("%CARD-ACTIVE-001?\t", c), "CARD-ACTIVE-001");
  assertEquals(normalizeCardData("  CARD-ACTIVE-001  ", cfg()), "CARD-ACTIVE-001");
});

Deno.test("normalizeCardData agrees with the desk scanner on what the scanner sees", () => {
  for (const [raw, c] of [
    [";00123456?", cfg({ strip_prefix: ";", strip_suffix: "?" })],
    ["00123456", cfg()],
    ["abc", cfg()],
    ["x".repeat(70), cfg()]
  ] as const) {
    assertEquals(normalizeCardData(raw, c), normalizeScannedSerial(raw, c));
  }
});

Deno.test("normalizeCardData rejects control characters inside the data", () => {
  assertEquals(normalizeCardData("1234\u00005678", cfg()), null);
  assertEquals(normalizeCardData("1234\n5678", cfg()), null);
  assertEquals(normalizeCardData("1234\u001b5678", cfg()), null);
});
